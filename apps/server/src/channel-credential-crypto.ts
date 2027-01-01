import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { AppError } from './errors.js'
import type { RuntimeConfig } from './config.js'

export type CredentialField = 'client_id' | 'api_key'
export type EncryptedCredential = {
  ciphertext: Buffer
  nonce: Buffer
  authTag: Buffer
  algorithm: 'aes-256-gcm'
  keyVersion: number
}

/** 将凭证记录绑定到用途、租户、账户、字段和密钥版本，阻止跨列或跨租户搬移密文。 */
function aad(context: { organizationId: string; accountId: string; field: CredentialField; keyVersion: number }) {
  return Buffer.from(JSON.stringify([
    'sellyond:channel-credential:v1',
    context.organizationId,
    context.accountId,
    context.field,
    context.keyVersion,
  ]), 'utf8')
}

function activeKey(runtime: RuntimeConfig) {
  const version = runtime.activeChannelCredentialKeyVersion
  const key = version ? runtime.channelCredentialKeys.get(version) : undefined
  if (!version || !key || key.length !== 32) throw new AppError('channel_credential_storage_unavailable', 503)
  return { version, key }
}

/** 供服务层在对外调用前验证密钥配置，不生成或持久化探测密文。 */
export function assertActiveCredentialKey(runtime: RuntimeConfig) {
  activeKey(runtime)
}

/** 每次加密使用 Node.js CSPRNG nonce；密文和标签分列保存。 */
export function encryptCredential(
  runtime: RuntimeConfig,
  value: string,
  context: { organizationId: string; accountId: string; field: CredentialField },
): EncryptedCredential {
  const { version, key } = activeKey(runtime)
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
  cipher.setAAD(aad({ ...context, keyVersion: version }))
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return { ciphertext, nonce, authTag: cipher.getAuthTag(), algorithm: 'aes-256-gcm', keyVersion: version }
}

/** 缺版本密钥、元数据异常和 GCM 校验失败统一 fail closed，不泄漏解密细节。 */
export function decryptCredential(
  runtime: RuntimeConfig,
  record: EncryptedCredential,
  context: { organizationId: string; accountId: string; field: CredentialField },
) {
  const key = runtime.channelCredentialKeys.get(record.keyVersion)
  if (!key || key.length !== 32 || record.algorithm !== 'aes-256-gcm'
    || record.nonce.length !== 12 || record.authTag.length !== 16) {
    throw new AppError('channel_credential_storage_unavailable', 503)
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, record.nonce, { authTagLength: 16 })
    decipher.setAAD(aad({ ...context, keyVersion: record.keyVersion }))
    decipher.setAuthTag(record.authTag)
    return Buffer.concat([decipher.update(record.ciphertext), decipher.final()]).toString('utf8')
  } catch {
    throw new AppError('channel_credential_storage_unavailable', 503)
  }
}

/** 轮换逐行重加密可重试：只返回新的完整记录，调用方事务成功后再替换旧值。 */
export function rotateCredential(
  runtime: RuntimeConfig,
  record: EncryptedCredential,
  context: { organizationId: string; accountId: string; field: CredentialField },
) {
  return encryptCredential(runtime, decryptCredential(runtime, record, context), context)
}
