import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { RuntimeConfig } from './config.js'
import { AppError } from './errors.js'

const envelopeVersion = 1
const nonceLength = 12
const authTagLength = 16
const envelopeHeaderLength = 1 + nonceLength + authTagLength
const aadPrefix = Buffer.from('sellyond:invite-code:aes-256-gcm:v1\0', 'utf8')

function encryptionKey(runtime: RuntimeConfig) {
  const key = runtime.inviteCodeEncryptionKey
  if (runtime.inviteCodeEncryptionKeyInvalid || !key || key.length !== 32) {
    throw new AppError('invite_code_encryption_unavailable', 503)
  }
  return key
}

/** 使用独立用途 AAD 和随机 GCM nonce；envelope 只存版本、nonce、tag 与密文。 */
export function encryptInviteCode(runtime: RuntimeConfig, code: string, codeHash: Buffer) {
  if (codeHash.length !== 32) throw new AppError('invite_code_encryption_unavailable', 503)
  const key = encryptionKey(runtime)
  const nonce = randomBytes(nonceLength)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength })
  cipher.setAAD(Buffer.concat([aadPrefix, codeHash]))
  const ciphertext = Buffer.concat([cipher.update(code, 'utf8'), cipher.final()])
  return Buffer.concat([Buffer.from([envelopeVersion]), nonce, cipher.getAuthTag(), ciphertext])
}

/** 列表解密失败统一映射为服务不可用；调用方可将单行降级为不可恢复提示。 */
export function decryptInviteCode(runtime: RuntimeConfig, envelope: Buffer, codeHash: Buffer) {
  if (codeHash.length !== 32) throw new AppError('invite_code_encryption_unavailable', 503)
  const key = encryptionKey(runtime)
  if (envelope.length <= envelopeHeaderLength || envelope[0] !== envelopeVersion) {
    throw new AppError('invite_code_encryption_unavailable', 503)
  }
  try {
    const nonce = envelope.subarray(1, 1 + nonceLength)
    const authTag = envelope.subarray(1 + nonceLength, envelopeHeaderLength)
    const ciphertext = envelope.subarray(envelopeHeaderLength)
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength })
    decipher.setAAD(Buffer.concat([aadPrefix, codeHash]))
    decipher.setAuthTag(authTag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  } catch {
    throw new AppError('invite_code_encryption_unavailable', 503)
  }
}
