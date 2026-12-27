import type { RuntimeConfig } from './config.js'
import type { Database, Queryable } from './db.js'
import { AppError, isUniqueViolation } from './errors.js'
import { CapabilityService } from './capability-service.js'
import { assertActiveCredentialKey, encryptCredential } from './channel-credential-crypto.js'
import { OzonClient } from './ozon-client.js'
import { OzonCredentialProvider } from './ozon-credential-provider.js'

export type ChannelAccountSummary = {
  id: string
  platformType: 'ozon'
  accountName: string
  accountCode: string
  marketplaceCode: string
  currency: string
  timezone: string
  fulfillmentMode: string
  platformAccountName: string | null
  platformCountry: string | null
  accountStatus: 'active' | 'archived'
  connectionStatus: 'unconnected' | 'connected' | 'reauthorization_required'
  credentialsConfigured: boolean
  lastVerifiedAt: string | null
  apiKeyExpiresAt: string | null
}

type AccountRow = {
  id: string
  account_code: string
  account_name: string
  marketplace_code: string | null
  currency: string
  timezone: string
  fulfillment_mode: string
  platform_account_name: string | null
  platform_country: string | null
  status: 'active' | 'archived'
  connection_status: ChannelAccountSummary['connectionStatus']
  credentials_configured: boolean
  last_verified_at: Date | string | null
  api_key_expires_at: Date | string | null
}

type OzonDraft = { accountName?: string; clientId?: string; apiKey?: string }

function iso(value: Date | string | null) {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

function summary(row: AccountRow): ChannelAccountSummary {
  return {
    id: row.id,
    platformType: 'ozon',
    accountName: row.account_name,
    accountCode: row.account_code,
    marketplaceCode: row.marketplace_code ?? 'RU',
    currency: row.currency,
    timezone: row.timezone,
    fulfillmentMode: row.fulfillment_mode,
    platformAccountName: row.platform_account_name,
    platformCountry: row.platform_country,
    accountStatus: row.status,
    connectionStatus: row.connection_status,
    credentialsConfigured: row.credentials_configured,
    lastVerifiedAt: iso(row.last_verified_at),
    apiKeyExpiresAt: iso(row.api_key_expires_at),
  }
}

function validExpiry(value: string | null) {
  return value ? new Date(value) : null
}

/** Ozon 店铺服务集中执行租户授权、平台验证、密文写入与审计，不向调用方返回凭证材料。 */
export class ChannelAccountService {
  constructor(
    private readonly database: Database,
    private readonly runtime: RuntimeConfig,
    private readonly capabilities: CapabilityService,
    private readonly credentials: OzonCredentialProvider,
    private readonly ozon: OzonClient,
  ) {}

  async list(userId: string, organizationId: string) {
    await this.capabilities.requireOrganizationMember(userId, organizationId)
    const configuredIds = await this.credentials.configuredAccountIds(userId, organizationId)
    const result = await this.database.query<AccountRow>(
      `select account.id, account.account_code, account.account_name, account.marketplace_code,
              account.currency, account.timezone, account.fulfillment_mode,
              account.platform_account_name, account.platform_country, account.status,
              case when account.connection_status = 'connected'
                          and account.api_key_expires_at <= now()
                   then 'reauthorization_required' else account.connection_status end as connection_status,
              account.last_verified_at, account.api_key_expires_at,
              false as credentials_configured
       from sellyond.channel_accounts account
       where account.organization_id = $1
         and account.platform_type = 'ozon'
         and account.status = 'active'
       order by account.created_at, account.id`,
      [organizationId],
    )
    return result.rows.map((row) => summary({ ...row, credentials_configured: configuredIds.has(row.id) }))
  }

  async create(userId: string, organizationId: string, input: OzonDraft) {
    await this.requireAdmin(userId, organizationId)
    const accountName = input.accountName?.trim() ?? ''
    const clientId = input.clientId?.trim() ?? ''
    const apiKey = input.apiKey ?? ''
    if (!accountName || accountName.length > 120 || !clientId || clientId.length > 256 || !apiKey || apiKey.length > 2048) {
      throw new AppError('channel_invalid_input', 400)
    }
    // 在外部网络调用前检查活动密钥，避免缺少密钥时仍发送凭证到 Ozon。
    assertActiveCredentialKey(this.runtime)
    const verified = await this.ozon.verifyCredentials({ clientId, apiKey })
    const accountId = crypto.randomUUID()
    const credentials = this.encryptPair(organizationId, accountId, clientId, apiKey)
    try {
      return await this.database.transaction(async (client) => {
        await this.lockOrganizationIdentity(client, organizationId)
        await this.credentials.assertClientIdAvailable(client, organizationId, clientId)
        const accountCode = `OZ-${accountId.replaceAll('-', '').toUpperCase()}`
        await client.query(
          `insert into sellyond.channel_accounts
             (id, organization_id, account_code, platform_type, account_name, marketplace_code,
              currency, timezone, fulfillment_mode, connection_status, last_verified_at,
              api_key_expires_at, platform_account_name, platform_country, last_actor_id, last_actor_type)
           values ($1, $2, $3, 'ozon', $4, 'RU', 'RUB', 'Asia/Shanghai',
                   'seller_managed_with_platform_line', 'connected', now(), $5, $6, $7, $8, 'user')`,
          [accountId, organizationId, accountCode, accountName, validExpiry(verified.expiresAt), verified.companyName, verified.country, userId],
        )
        await this.insertCredentials(client, organizationId, accountId, credentials)
        await this.audit(client, organizationId, userId, 'channel.ozon_connected', accountId, 'connected')
        return this.getById(client, organizationId, accountId)
      })
    } catch (error) {
      if (isUniqueViolation(error)) throw new AppError('channel_ozon_account_conflict', 409)
      throw error
    }
  }

  async replaceCredentials(userId: string, organizationId: string, accountId: string, input: OzonDraft) {
    await this.requireAdmin(userId, organizationId)
    const accountName = input.accountName?.trim() ?? ''
    const clientIdInput = input.clientId?.trim() ?? ''
    const apiKeyInput = input.apiKey ?? ''
    if ((input.accountName !== undefined && (!accountName || accountName.length > 120))
      || clientIdInput.length > 256 || apiKeyInput.length > 2048
      || (!clientIdInput && !apiKeyInput)) {
      throw new AppError('channel_invalid_input', 400)
    }
    assertActiveCredentialKey(this.runtime)
    try {
      return await this.credentials.withAccountCredentials(userId, organizationId, accountId, 'manage', async (stored, credentialUpdatedAt) => {
        if (!stored && (!clientIdInput || !apiKeyInput)) throw new AppError('channel_invalid_input', 400)
        const nextClientId = clientIdInput || stored?.clientId || ''
        const nextApiKey = apiKeyInput || stored?.apiKey || ''
        const verified = await this.ozon.verifyCredentials({ clientId: nextClientId, apiKey: nextApiKey })
        const encrypted = this.encryptPair(organizationId, accountId, nextClientId, nextApiKey)
        return this.database.transaction(async (client) => {
          await this.lockOrganizationIdentity(client, organizationId)
          await this.credentials.assertClientIdAvailable(client, organizationId, nextClientId, accountId)
          const account = await client.query<{ id: string }>(
            `select id from sellyond.channel_accounts
             where organization_id = $1 and id = $2 and platform_type = 'ozon' and status = 'active' for update`,
            [organizationId, accountId],
          )
          if (account.rowCount !== 1) throw new AppError('not_found', 404)
          await this.credentials.assertUnchanged(client, organizationId, accountId, credentialUpdatedAt)
          const updated = await client.query(
            `update sellyond.channel_accounts
             set account_name = coalesce($3, account_name), platform_account_name = $4, platform_country = $5,
                 connection_status = 'connected', last_verified_at = now(), api_key_expires_at = $6,
                 last_actor_id = $7, updated_at = now()
             where organization_id = $1 and id = $2 and platform_type = 'ozon' and status = 'active'`,
            [organizationId, accountId, input.accountName === undefined ? null : accountName, verified.companyName, verified.country, validExpiry(verified.expiresAt), userId],
          )
          if (updated.rowCount !== 1) throw new AppError('not_found', 404)
          await this.insertCredentials(client, organizationId, accountId, encrypted)
          await client.query(
            `insert into sellyond.channel_order_sync_schedules(organization_id,channel_account_id,next_due_at,consecutive_failures,backoff_until,paused_reason,credential_version)
             values($1,$2,now()+(coalesce((select (value #>> '{}')::int from sellyond.platform_settings where key='ozon_order_sync_interval_hours'),2)*interval '1 hour'),0,null,null,
               (select updated_at from sellyond.channel_account_credentials where organization_id=$1 and channel_account_id=$2))
             on conflict (organization_id,channel_account_id) do update set consecutive_failures=0,backoff_until=null,paused_reason=null,
               next_due_at=now()+(coalesce((select (value #>> '{}')::int from sellyond.platform_settings where key='ozon_order_sync_interval_hours'),2)*interval '1 hour'),
               credential_version=(select updated_at from sellyond.channel_account_credentials where organization_id=$1 and channel_account_id=$2),updated_at=now()`,
            [organizationId, accountId],
          )
          await this.audit(client, organizationId, userId,
            stored ? 'channel.ozon_credentials_replaced' : 'channel.ozon_credentials_provisioned', accountId, 'connected')
          return this.getById(client, organizationId, accountId)
        })
      })
    } catch (error) {
      if (isUniqueViolation(error)) throw new AppError('channel_ozon_account_conflict', 409)
      throw error
    }
  }

  private async requireAdmin(userId: string, organizationId: string) {
    const role = await this.capabilities.require(userId, organizationId, 'integration.manage')
    if (role !== 'admin') throw new AppError('not_authorized', 403)
  }

  private encryptPair(organizationId: string, accountId: string, clientId: string, apiKey: string) {
    return {
      clientId: encryptCredential(this.runtime, clientId, { organizationId, accountId, field: 'client_id' }),
      apiKey: encryptCredential(this.runtime, apiKey, { organizationId, accountId, field: 'api_key' }),
    }
  }

  /** 同一组织的 Ozon 身份操作串行化后逐条解密比较，避免明文索引和并发重复连接。 */
  private async lockOrganizationIdentity(client: Queryable, organizationId: string) {
    await client.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`ozon-client-id:${organizationId}`])
  }

  private async insertCredentials(client: Queryable, organizationId: string, accountId: string, pair: ReturnType<ChannelAccountService['encryptPair']>) {
    await client.query(
      `insert into sellyond.channel_account_credentials
         (organization_id, channel_account_id,
          client_id_ciphertext, client_id_nonce, client_id_auth_tag, client_id_algorithm, client_id_key_version,
          api_key_ciphertext, api_key_nonce, api_key_auth_tag, api_key_algorithm, api_key_key_version)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       on conflict (organization_id, channel_account_id) do update set
         client_id_ciphertext = excluded.client_id_ciphertext,
         client_id_nonce = excluded.client_id_nonce,
         client_id_auth_tag = excluded.client_id_auth_tag,
         client_id_algorithm = excluded.client_id_algorithm,
         client_id_key_version = excluded.client_id_key_version,
         api_key_ciphertext = excluded.api_key_ciphertext,
         api_key_nonce = excluded.api_key_nonce,
         api_key_auth_tag = excluded.api_key_auth_tag,
         api_key_algorithm = excluded.api_key_algorithm,
         api_key_key_version = excluded.api_key_key_version,
         updated_at = now()`,
      [organizationId, accountId,
        pair.clientId.ciphertext, pair.clientId.nonce, pair.clientId.authTag, pair.clientId.algorithm, pair.clientId.keyVersion,
        pair.apiKey.ciphertext, pair.apiKey.nonce, pair.apiKey.authTag, pair.apiKey.algorithm, pair.apiKey.keyVersion],
    )
  }

  private async getById(client: Queryable, organizationId: string, accountId: string) {
    const result = await client.query<AccountRow>(
      `select account.id, account.account_code, account.account_name, account.marketplace_code,
              account.currency, account.timezone, account.fulfillment_mode,
              account.platform_account_name, account.platform_country, account.status,
              case when account.connection_status = 'connected'
                          and account.api_key_expires_at <= now()
                   then 'reauthorization_required' else account.connection_status end as connection_status,
              account.last_verified_at, account.api_key_expires_at,
              true as credentials_configured
       from sellyond.channel_accounts account
       where account.organization_id = $1 and account.id = $2 and account.platform_type = 'ozon'`,
      [organizationId, accountId],
    )
    const row = result.rows[0]
    if (!row) throw new AppError('not_found', 404)
    return summary(row)
  }

  private async audit(client: Queryable, organizationId: string, actorId: string, action: string, accountId: string, result: string) {
    await client.query(
      `insert into sellyond.organization_audit_events
         (organization_id, actor_user_id, action, subject_type, subject_id, details)
       values ($1, $2, $3, 'channel_account', $4, $5)`,
      [organizationId, actorId, action, accountId, { platform: 'ozon', result }],
    )
  }
}
