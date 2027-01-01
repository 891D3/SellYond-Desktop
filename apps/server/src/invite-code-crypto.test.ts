import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { runtimeConfigFromEnvironment } from './config.js'
import { decryptInviteCode, encryptInviteCode } from './invite-code-crypto.js'
import { AppError } from './errors.js'

const key = Buffer.alloc(32, 0x31)
const runtime = runtimeConfigFromEnvironment({ INVITE_CODE_ENCRYPTION_KEY: key.toString('hex') })

test('邀请码 AES-256-GCM envelope round-trips with distinct nonces', () => {
  const code = 'SYNTHETIC-CODE-1'
  const codeHash = createHash('sha256').update(code).digest()
  const first = encryptInviteCode(runtime, code, codeHash)
  const second = encryptInviteCode(runtime, code, codeHash)
  assert.equal(first[0], 1)
  assert.notDeepEqual(first.subarray(1, 13), second.subarray(1, 13))
  assert.equal(decryptInviteCode(runtime, first, codeHash), code)
})

test('篡改、错误版本和错误密钥的密文 fail closed', () => {
  const code = 'SYNTHETIC-CODE-2'
  const codeHash = createHash('sha256').update(code).digest()
  const encrypted = encryptInviteCode(runtime, code, codeHash)
  const modified = Buffer.from(encrypted)
  modified[modified.length - 1] ^= 0xff
  const wrongKeyRuntime = runtimeConfigFromEnvironment({ INVITE_CODE_ENCRYPTION_KEY: Buffer.alloc(32, 0x32).toString('base64') })
  for (const candidate of [modified, Buffer.from([2, ...encrypted.subarray(1)])]) {
    assert.throws(() => decryptInviteCode(runtime, candidate, codeHash), (error: unknown) => error instanceof AppError && error.status === 503)
  }
  assert.throws(() => decryptInviteCode(wrongKeyRuntime, encrypted, codeHash), (error: unknown) => error instanceof AppError && error.status === 503)
  assert.throws(() => decryptInviteCode(runtime, encrypted, Buffer.alloc(32)), (error: unknown) => error instanceof AppError && error.status === 503)
})

test('缺失或格式错误的恢复密钥不阻断注册配置，但不可加解密邀请码', () => {
  const missing = runtimeConfigFromEnvironment({})
  const invalid = runtimeConfigFromEnvironment({ INVITE_CODE_ENCRYPTION_KEY: 'invalid' })
  for (const candidate of [missing, invalid]) {
    assert.throws(() => encryptInviteCode(candidate, 'SYNTHETIC-CODE', Buffer.alloc(32)), (error: unknown) => error instanceof AppError && error.code === 'invite_code_encryption_unavailable')
  }
})
