import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { classifyAuthError } from '../../src/lib/auth-errors.js'
import { sha256Pure, sha256Utf8 } from '../../src/lib/sha256.js'

const samples = ['', 'ASCII nonce:proof', '中文 nonce:proof', 'a'.repeat(128)]

function hex(bytes: Uint8Array) {
  return Buffer.from(bytes).toString('hex')
}

test('pure JavaScript SHA-256 matches Node/WebCrypto for UTF-8 and ALTCHA samples', async () => {
  for (const value of samples) {
    const expected = createHash('sha256').update(value).digest('hex')
    const pure = sha256Pure(new TextEncoder().encode(value))
    const preferred = await sha256Utf8(value)
    assert.equal(hex(pure), expected)
    assert.equal(hex(preferred), expected)
  }
})

test('SHA-256 silently falls back when crypto.subtle is unavailable', async () => {
  const cryptoApi = globalThis.crypto
  assert.ok(cryptoApi)
  const originalSubtle = cryptoApi.subtle
  Object.defineProperty(cryptoApi, 'subtle', { configurable: true, value: undefined })
  try {
    const value = 'ALTCHA nonce:42'
    assert.deepEqual(await sha256Utf8(value), sha256Pure(new TextEncoder().encode(value)))
  } finally {
    Object.defineProperty(cryptoApi, 'subtle', { configurable: true, value: originalSubtle })
  }
})

test('SHA-256 prefers WebCrypto when subtle.digest is available', async () => {
  const cryptoApi = globalThis.crypto
  assert.ok(cryptoApi)
  const subtle = cryptoApi.subtle
  assert.ok(subtle)
  const originalDigest = subtle.digest
  let calls = 0
  Object.defineProperty(subtle, 'digest', {
    configurable: true,
    value: (...args: Parameters<SubtleCrypto['digest']>) => {
      calls += 1
      return originalDigest.apply(subtle, args)
    },
  })
  try {
    await sha256Utf8('secure context sample')
    assert.equal(calls, 1)
  } finally {
    Object.defineProperty(subtle, 'digest', { configurable: true, value: originalDigest })
  }
})

test('auth error classification gives stable network and captcha messages', () => {
  assert.equal(classifyAuthError(new TypeError('Failed to fetch')), 'network_error')
  assert.equal(classifyAuthError(new Error('NetworkError')), 'network_error')
  assert.equal(classifyAuthError(new Error('captcha_crypto_unavailable')), 'captcha_crypto_unavailable')
  assert.equal(classifyAuthError(new Error('unexpected_browser_error')), 'unexpected_browser_error')
  assert.equal(classifyAuthError(null), 'request_failed')
})
