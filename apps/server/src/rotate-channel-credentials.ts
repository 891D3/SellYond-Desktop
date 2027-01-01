import { runtimeConfigFromEnvironment } from './config.js'
import { decryptCredential, encryptCredential } from './channel-credential-crypto.js'
import type { EncryptedCredential } from './channel-credential-crypto.js'
import { Database } from './db.js'

type CredentialRow = {
  organization_id: string
  channel_account_id: string
  client_id_ciphertext: Buffer
  client_id_nonce: Buffer
  client_id_auth_tag: Buffer
  client_id_algorithm: 'aes-256-gcm'
  client_id_key_version: number
  api_key_ciphertext: Buffer
  api_key_nonce: Buffer
  api_key_auth_tag: Buffer
  api_key_algorithm: 'aes-256-gcm'
  api_key_key_version: number
}

function field(row: CredentialRow, name: 'client_id' | 'api_key'): EncryptedCredential {
  return name === 'client_id'
    ? { ciphertext: row.client_id_ciphertext, nonce: row.client_id_nonce, authTag: row.client_id_auth_tag, algorithm: row.client_id_algorithm, keyVersion: row.client_id_key_version }
    : { ciphertext: row.api_key_ciphertext, nonce: row.api_key_nonce, authTag: row.api_key_auth_tag, algorithm: row.api_key_algorithm, keyVersion: row.api_key_key_version }
}

/** 由授权维护者在 Node.js API 环境受控运行；逐行事务使中断后重跑安全。 */
async function main() {
  const runtime = runtimeConfigFromEnvironment(process.env)
  const activeVersion = runtime.activeChannelCredentialKeyVersion
  if (!activeVersion) throw new Error('active_key_not_configured')
  const database = new Database(runtime)
  let migrated = 0
  let skipped = 0
  let failed = 0
  try {
    const candidates = await database.query<Pick<CredentialRow, 'organization_id' | 'channel_account_id'>>(
      `select organization_id, channel_account_id
       from sellyond.channel_account_credentials
       where client_id_key_version <> $1 or api_key_key_version <> $1
       order by organization_id, channel_account_id`,
      [activeVersion],
    )
    for (const candidate of candidates.rows) {
      try {
        const changed = await database.transaction(async (client) => {
          const result = await client.query<CredentialRow>(
            `select organization_id, channel_account_id,
                    client_id_ciphertext, client_id_nonce, client_id_auth_tag, client_id_algorithm, client_id_key_version,
                    api_key_ciphertext, api_key_nonce, api_key_auth_tag, api_key_algorithm, api_key_key_version
             from sellyond.channel_account_credentials
             where organization_id = $1 and channel_account_id = $2
             for update`,
            [candidate.organization_id, candidate.channel_account_id],
          )
          const row = result.rows[0]
          if (!row || (row.client_id_key_version === activeVersion && row.api_key_key_version === activeVersion)) return false
          const context = { organizationId: row.organization_id, accountId: row.channel_account_id }
          const clientId = decryptCredential(runtime, field(row, 'client_id'), { ...context, field: 'client_id' })
          const apiKey = decryptCredential(runtime, field(row, 'api_key'), { ...context, field: 'api_key' })
          const encryptedClientId = encryptCredential(runtime, clientId, { ...context, field: 'client_id' })
          const encryptedApiKey = encryptCredential(runtime, apiKey, { ...context, field: 'api_key' })
          await client.query(
            `update sellyond.channel_account_credentials
             set client_id_ciphertext = $3, client_id_nonce = $4, client_id_auth_tag = $5,
                 client_id_algorithm = $6, client_id_key_version = $7,
                 api_key_ciphertext = $8, api_key_nonce = $9, api_key_auth_tag = $10,
                 api_key_algorithm = $11, api_key_key_version = $12, updated_at = now()
             where organization_id = $1 and channel_account_id = $2`,
            [row.organization_id, row.channel_account_id,
              encryptedClientId.ciphertext, encryptedClientId.nonce, encryptedClientId.authTag, encryptedClientId.algorithm, encryptedClientId.keyVersion,
              encryptedApiKey.ciphertext, encryptedApiKey.nonce, encryptedApiKey.authTag, encryptedApiKey.algorithm, encryptedApiKey.keyVersion],
          )
          return true
        })
        if (changed) migrated += 1
        else skipped += 1
      } catch {
        // 不打印异常原文，数据库错误可能包含 SQL 上下文；留给受控运维日志记录非敏感分类。
        failed += 1
      }
    }
  } finally {
    await database.close()
  }
  console.log(JSON.stringify({ migrated, skipped, failed }))
  if (failed > 0) process.exitCode = 1
}

void main().catch(() => {
  console.error('channel_credential_rotation_failed')
  process.exitCode = 1
})
