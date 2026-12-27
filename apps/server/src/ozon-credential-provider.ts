import { timingSafeEqual } from 'node:crypto'
import { AppError } from './errors.js'
import { CapabilityService } from './capability-service.js'
import { decryptCredential, type CredentialField, type EncryptedCredential } from './channel-credential-crypto.js'
import type { RuntimeConfig } from './config.js'
import type { Database, Queryable } from './db.js'
import type { OzonCredentials } from './ozon-client.js'

type CredentialRow = {
  client_id_ciphertext: Buffer; client_id_nonce: Buffer; client_id_auth_tag: Buffer
  client_id_algorithm: 'aes-256-gcm'; client_id_key_version: number
  api_key_ciphertext: Buffer; api_key_nonce: Buffer; api_key_auth_tag: Buffer
  api_key_algorithm: 'aes-256-gcm'; api_key_key_version: number
}

type StoredRow = CredentialRow & { account_id: string; updated_at: Date | string | null; connection_status: string }

function encrypted(row: CredentialRow, field: CredentialField): EncryptedCredential {
  return field === 'client_id'
    ? { ciphertext: row.client_id_ciphertext, nonce: row.client_id_nonce, authTag: row.client_id_auth_tag, algorithm: row.client_id_algorithm, keyVersion: row.client_id_key_version }
    : { ciphertext: row.api_key_ciphertext, nonce: row.api_key_nonce, authTag: row.api_key_auth_tag, algorithm: row.api_key_algorithm, keyVersion: row.api_key_key_version }
}

function sameSecret(left: string, right: string) {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/** 唯一负责已保存 Ozon 凭证授权、租户范围读取和 ADR 0042 解密的服务端 provider。 */
export class OzonCredentialProvider {
  constructor(
    private readonly database: Database,
    private readonly runtime: RuntimeConfig,
    private readonly capabilities: CapabilityService,
  ) {}

  /** 返回组织内是否存在凭证的安全摘要，不读取或暴露任何凭证字段。 */
  async configuredAccountIds(userId: string, organizationId: string) {
    await this.capabilities.requireOrganizationMember(userId, organizationId)
    const result = await this.database.query<{ channel_account_id: string }>(
      `select credentials.channel_account_id
       from sellyond.channel_account_credentials credentials
       join sellyond.channel_accounts account
         on account.organization_id = credentials.organization_id
        and account.id = credentials.channel_account_id
       where credentials.organization_id = $1 and account.platform_type = 'ozon' and account.status = 'active'`,
      [organizationId],
    )
    return new Set(result.rows.map((row) => row.channel_account_id))
  }

  /** 明文仅在此回调期间交给调用方，不从 provider 返回或缓存。 */
  async withAccountCredentials<T>(
    userId: string,
    organizationId: string,
    accountId: string,
    operation: 'manage' | 'read',
    callback: (credentials: OzonCredentials | null, updatedAt: Date | string | null) => Promise<T>,
  ): Promise<T> {
    if (operation === 'manage') {
      const role = await this.capabilities.require(userId, organizationId, 'integration.manage')
      if (role !== 'admin') throw new AppError('not_authorized', 403)
    } else await this.capabilities.requireOrganizationMember(userId, organizationId)
    const result = await this.database.query<StoredRow>(
      `select account.id as account_id, account.connection_status, credentials.updated_at,
              credentials.client_id_ciphertext, credentials.client_id_nonce,
              credentials.client_id_auth_tag, credentials.client_id_algorithm, credentials.client_id_key_version,
              credentials.api_key_ciphertext, credentials.api_key_nonce,
              credentials.api_key_auth_tag, credentials.api_key_algorithm, credentials.api_key_key_version
       from sellyond.channel_accounts account
       left join sellyond.channel_account_credentials credentials
         on credentials.organization_id = account.organization_id
        and credentials.channel_account_id = account.id
       where account.organization_id = $1 and account.id = $2
         and account.platform_type = 'ozon' and account.status = 'active'`,
      [organizationId, accountId],
    )
    const row = result.rows[0]
    if (!row) throw new AppError('not_found', 404)
    if (operation === 'read' && row.connection_status !== 'connected') throw new AppError('channel_credential_storage_unavailable', 503)
    const fields = [row.updated_at, row.client_id_ciphertext, row.client_id_nonce, row.client_id_auth_tag,
      row.client_id_algorithm, row.client_id_key_version, row.api_key_ciphertext, row.api_key_nonce,
      row.api_key_auth_tag, row.api_key_algorithm, row.api_key_key_version]
    const hasCredentials = fields.some((value) => value !== null)
    if (hasCredentials && fields.some((value) => value === null)) throw new AppError('channel_credential_storage_unavailable', 503)
    if (!hasCredentials) return callback(null, null)
    const context = { organizationId, accountId }
    const credentials = {
      clientId: decryptCredential(this.runtime, encrypted(row, 'client_id'), { ...context, field: 'client_id' }),
      apiKey: decryptCredential(this.runtime, encrypted(row, 'api_key'), { ...context, field: 'api_key' }),
    }
    return callback(credentials, row.updated_at)
  }

  /** 只允许服务端自动调度执行路径使用，按租户和 connected 门店读取凭证，不接受会话参数。 */
  async withScheduledAccountCredentials<T>(organizationId: string, accountId: string, callback: (credentials: OzonCredentials | null, updatedAt: Date | string | null) => Promise<T>) {
    const result = await this.database.query<StoredRow>(
      `select account.id as account_id, account.connection_status, credentials.updated_at,
              credentials.client_id_ciphertext, credentials.client_id_nonce, credentials.client_id_auth_tag,
              credentials.client_id_algorithm, credentials.client_id_key_version, credentials.api_key_ciphertext,
              credentials.api_key_nonce, credentials.api_key_auth_tag, credentials.api_key_algorithm, credentials.api_key_key_version
       from sellyond.channel_accounts account left join sellyond.channel_account_credentials credentials
         on credentials.organization_id=account.organization_id and credentials.channel_account_id=account.id
       where account.organization_id=$1 and account.id=$2 and account.platform_type='ozon' and account.status='active'
         and account.connection_status='connected' and (account.api_key_expires_at is null or account.api_key_expires_at>now())`,
      [organizationId, accountId],
    )
    const row = result.rows[0]
    if (!row) return callback(null, null)
    const fields = [row.updated_at, row.client_id_ciphertext, row.client_id_nonce, row.client_id_auth_tag, row.client_id_algorithm, row.client_id_key_version, row.api_key_ciphertext, row.api_key_nonce, row.api_key_auth_tag, row.api_key_algorithm, row.api_key_key_version]
    if (fields.every((value) => value === null)) return callback(null, null)
    if (fields.some((value) => value === null)) throw new AppError('channel_credential_storage_unavailable', 503)
    const credentials = {
      clientId: decryptCredential(this.runtime, encrypted(row, 'client_id'), { organizationId, accountId, field: 'client_id' }),
      apiKey: decryptCredential(this.runtime, encrypted(row, 'api_key'), { organizationId, accountId, field: 'api_key' }),
    }
    return callback(credentials, row.updated_at)
  }

  /** 同一组织内按需解密比较由 provider 完成，避免 feature service 读取密文表。 */
  async assertClientIdAvailable(queryable: Queryable, organizationId: string, candidate: string, excludeAccountId?: string) {
    const result = await queryable.query<CredentialRow & { channel_account_id: string }>(
      `select credentials.channel_account_id, credentials.client_id_ciphertext, credentials.client_id_nonce,
              credentials.client_id_auth_tag, credentials.client_id_algorithm, credentials.client_id_key_version,
              credentials.api_key_ciphertext, credentials.api_key_nonce, credentials.api_key_auth_tag,
              credentials.api_key_algorithm, credentials.api_key_key_version
       from sellyond.channel_account_credentials credentials
       join sellyond.channel_accounts account
         on account.organization_id = credentials.organization_id and account.id = credentials.channel_account_id
       where credentials.organization_id = $1 and account.platform_type = 'ozon'
         and account.status = 'active' and ($2::uuid is null or account.id <> $2)`,
      [organizationId, excludeAccountId ?? null],
    )
    for (const row of result.rows) {
      const existing = decryptCredential(this.runtime, encrypted(row, 'client_id'), {
        organizationId, accountId: row.channel_account_id, field: 'client_id',
      })
      if (sameSecret(existing, candidate)) throw new AppError('channel_ozon_account_conflict', 409)
    }
  }

  /** 在保存事务中检测凭证快照是否被并发更新，查询仍留在 provider 边界内。 */
  async assertUnchanged(queryable: Queryable, organizationId: string, accountId: string, previousUpdatedAt: Date | string | null) {
    const current = await queryable.query<{ updated_at: Date | string }>(
      `select updated_at from sellyond.channel_account_credentials
       where organization_id = $1 and channel_account_id = $2 for update`,
      [organizationId, accountId],
    )
    const latest = current.rows[0]?.updated_at
    if (previousUpdatedAt === null) {
      if (latest) throw new AppError('channel_credential_changed', 409)
      return
    }
    if (!latest) throw new AppError('not_found', 404)
    if (new Date(latest).getTime() !== new Date(previousUpdatedAt).getTime()) {
      throw new AppError('channel_credential_changed', 409)
    }
  }
}
