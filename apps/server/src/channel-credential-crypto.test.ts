import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { runtimeConfigFromEnvironment } from './config.js'
import { decryptCredential, encryptCredential, rotateCredential } from './channel-credential-crypto.js'
import { AppError } from './errors.js'

// 只用运行时生成的合成密钥和凭证验证 AEAD、AAD 绑定、轮换及 Ozon adapter 合约。
const keyV1 = randomBytes(32)
const keyV2 = randomBytes(32)
const config = runtimeConfigFromEnvironment({
  CHANNEL_CREDENTIALS_ENCRYPTION_KEY_V1: keyV1.toString('base64'),
  CHANNEL_CREDENTIALS_ENCRYPTION_KEY_V2: keyV2.toString('base64'),
  CHANNEL_CREDENTIALS_ENCRYPTION_ACTIVE_VERSION: '1',
})
const context = { organizationId: 'org-test', accountId: 'account-test' }

test('AES-GCM credentials round-trip with unique nonces and tenant-bound AAD', () => {
  const first = encryptCredential(config, 'synthetic-client-id', { ...context, field: 'client_id' })
  const second = encryptCredential(config, 'synthetic-client-id', { ...context, field: 'client_id' })
  assert.equal(first.nonce.length, 12)
  assert.equal(first.authTag.length, 16)
  assert.notDeepEqual(first.nonce, second.nonce)
  assert.equal(decryptCredential(config, first, { ...context, field: 'client_id' }), 'synthetic-client-id')
  assert.throws(() => decryptCredential(config, first, { ...context, organizationId: 'other-org', field: 'client_id' }),
    (error: unknown) => error instanceof AppError && error.code === 'channel_credential_storage_unavailable')
  assert.throws(() => decryptCredential(config, first, { ...context, field: 'api_key' }),
    (error: unknown) => error instanceof AppError && error.code === 'channel_credential_storage_unavailable')
})

test('credential decryption fails closed for missing key versions and modified tags', () => {
  const encrypted = encryptCredential(config, 'synthetic-api-key', { ...context, field: 'api_key' })
  assert.throws(() => decryptCredential({ ...config, channelCredentialKeys: new Map() }, encrypted, { ...context, field: 'api_key' }),
    (error: unknown) => error instanceof AppError && error.status === 503)
  const modified = { ...encrypted, authTag: Buffer.from(encrypted.authTag) }
  modified.authTag[0] ^= 0xff
  assert.throws(() => decryptCredential(config, modified, { ...context, field: 'api_key' }),
    (error: unknown) => error instanceof AppError && error.status === 503)
})

test('credential rotation re-encrypts with the active version and a new nonce', () => {
  const old = encryptCredential(config, 'synthetic-api-key', { ...context, field: 'api_key' })
  const nextRuntime = runtimeConfigFromEnvironment({
    CHANNEL_CREDENTIALS_ENCRYPTION_KEY_V1: keyV1.toString('base64'),
    CHANNEL_CREDENTIALS_ENCRYPTION_KEY_V2: keyV2.toString('base64'),
    CHANNEL_CREDENTIALS_ENCRYPTION_ACTIVE_VERSION: '2',
  })
  const rotated = rotateCredential(nextRuntime, old, { ...context, field: 'api_key' })
  assert.equal(rotated.keyVersion, 2)
  assert.notDeepEqual(rotated.nonce, old.nonce)
  assert.equal(decryptCredential(nextRuntime, rotated, { ...context, field: 'api_key' }), 'synthetic-api-key')
})
