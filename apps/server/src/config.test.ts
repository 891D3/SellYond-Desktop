import assert from 'node:assert/strict'
import test from 'node:test'
import { runtimeConfigFromEnvironment } from './config.js'

test('API_ORIGIN 可选，缺省时保留本机 Node API 配置', () => {
  const runtime = runtimeConfigFromEnvironment({})
  assert.equal(runtime.apiOrigin, undefined)
  assert.equal(runtime.appOrigin, undefined)
})

test('Ozon Seller API 默认使用已批准的新生产 origin，且只接受两个精确 HTTPS origin', () => {
  assert.equal(runtimeConfigFromEnvironment({}).ozonSellerApiOrigin, 'https://api-seller.ozon.ru')
  for (const origin of ['https://api-seller.ozon.ru', 'https://api.seller.lotmi.cn']) {
    assert.equal(runtimeConfigFromEnvironment({ OZON_SELLER_API_ORIGIN: origin }).ozonSellerApiOrigin, origin)
  }
})

test('Ozon Seller API origin 在配置加载时拒绝非 allowlist 与非精确 URL', () => {
  for (const OZON_SELLER_API_ORIGIN of [
    '', ' https://api-seller.ozon.ru', 'https://API-SELLER.ozon.ru',
    'http://api-seller.ozon.ru', 'https://api-seller.ozon.ru:443',
    'https://user:pass@api-seller.ozon.ru', 'https://api-seller.ozon.ru/path',
    'https://api-seller.ozon.ru?query=1', 'https://api-seller.ozon.ru#fragment',
    'https://api.seller.ozon.ru', 'https://api-seller.ozon.ru.',
  ]) {
    assert.throws(() => runtimeConfigFromEnvironment({ OZON_SELLER_API_ORIGIN }), /OZON_SELLER_API_ORIGIN/)
  }
})

test('数据库配置只接受标准 PostgreSQL DATABASE_URL', () => {
  const databaseUrl = new URL('postgresql://')
  databaseUrl.username = 'sellyond_dev_test'
  databaseUrl.password = 'synthetic'
  databaseUrl.hostname = '127.0.0.1'
  databaseUrl.port = '5432'
  databaseUrl.pathname = '/sellyond_dev_test'
  const runtime = runtimeConfigFromEnvironment({
    DATABASE_URL: databaseUrl.toString(),
  })
  assert.deepEqual(runtime.database, {
    url: databaseUrl.toString(),
  })
  const legacy = runtimeConfigFromEnvironment({
    SUPABASE_PRISMA_DATABASE_URL: 'ignored legacy configuration',
  })
  assert.equal(legacy.database, undefined)
})

test('API_ORIGIN 可配置为严格 HTTPS bare origin', () => {
  const runtime = runtimeConfigFromEnvironment({ API_ORIGIN: 'https://auth-test.example.invalid' })
  assert.equal(runtime.apiOrigin, 'https://auth-test.example.invalid')
})

test('API_ORIGIN 拒绝非 HTTPS 远程地址和非 bare origin', () => {
  for (const API_ORIGIN of [
    'http://auth-test.example.invalid',
    'https://auth-test.example.invalid/',
    'https://auth-test.example.invalid/path',
    'https://user:pass@auth-test.example.invalid',
    'https://auth-test.example.invalid?query=1',
    'https://auth-test.example.invalid#fragment',
    '*.example.invalid',
  ]) {
    assert.throws(
      () => runtimeConfigFromEnvironment({ API_ORIGIN }),
      /API_ORIGIN 必须是不含路径/,
      API_ORIGIN,
    )
  }
})

test('API_ORIGIN 允许本机回环 HTTP 作为开发与测试 origin', () => {
  const runtime = runtimeConfigFromEnvironment({ API_ORIGIN: 'http://127.0.0.1:8787' })
  assert.equal(runtime.apiOrigin, 'http://127.0.0.1:8787')
})

test('反向代理信任默认关闭，并只接受明确的回环代理地址', () => {
  assert.deepEqual(runtimeConfigFromEnvironment({}).trustedProxyAddresses, [])
  assert.deepEqual(runtimeConfigFromEnvironment({ TRUSTED_PROXY_IPS: '127.0.0.1,::1' }).trustedProxyAddresses, ['127.0.0.1', '::1'])
  assert.throws(() => runtimeConfigFromEnvironment({ TRUSTED_PROXY_IPS: '192.0.2.10' }), /本机回环 Caddy/)
})

test('生产运行必须配置稳定 ALTCHA ticket 签名密钥，development 可用进程密钥', () => {
  assert.throws(() => runtimeConfigFromEnvironment({ NODE_ENV: 'production' }), /ALTCHA_HMAC_SECRET/)
  assert.throws(() => runtimeConfigFromEnvironment({ NODE_ENV: 'production', ALTCHA_HMAC_SECRET: 'short' }), /32 字节/)
  assert.equal(runtimeConfigFromEnvironment({ NODE_ENV: 'production', ALTCHA_HMAC_SECRET: 'synthetic-production-test-secret' }).altchaSigningSecret, 'synthetic-production-test-secret')
  assert.equal(runtimeConfigFromEnvironment({ NODE_ENV: 'development' }).altchaSigningSecret, undefined)
})

test('EMAIL_VERIFICATION_DISABLED defaults off and accepts documented truthy values', () => {
  assert.equal(runtimeConfigFromEnvironment({}).emailVerificationDisabled, false)
  for (const value of ['1', 'true', 'yes', 'on', 'TRUE']) assert.equal(runtimeConfigFromEnvironment({ EMAIL_VERIFICATION_DISABLED: value }).emailVerificationDisabled, true)
  for (const value of ['0', 'false', 'no', '']) assert.equal(runtimeConfigFromEnvironment({ EMAIL_VERIFICATION_DISABLED: value }).emailVerificationDisabled, false)
})

test('Ozon order auto sync runtime stays off by default and E2E tick hook is development-only', () => {
  assert.equal(runtimeConfigFromEnvironment({}).ozonOrderAutoSyncRuntimeEnabled, false)
  assert.equal(runtimeConfigFromEnvironment({ OZON_ORDER_AUTO_SYNC_RUNTIME_ENABLED: 'true' }).ozonOrderAutoSyncRuntimeEnabled, true)
  assert.equal(runtimeConfigFromEnvironment({ NODE_ENV: 'production', ALTCHA_HMAC_SECRET: 'synthetic-secret-long-enough-for-production-test', SELLYOND_E2E_OZON_AUTO_SYNC_TICK: '1' }).ozonOrderAutoSyncTestHooksEnabled, false)
  assert.equal(runtimeConfigFromEnvironment({ NODE_ENV: 'development', SELLYOND_E2E_OZON_AUTO_SYNC_TICK: '1' }).ozonOrderAutoSyncTestHooksEnabled, true)
})

test('invite code encryption accepts 32-byte hexadecimal and Base64 keys without blocking startup on invalid values', () => {
  const key = Buffer.alloc(32, 0x5a)
  assert.deepEqual(runtimeConfigFromEnvironment({ INVITE_CODE_ENCRYPTION_KEY: key.toString('hex') }).inviteCodeEncryptionKey, key)
  assert.deepEqual(runtimeConfigFromEnvironment({ INVITE_CODE_ENCRYPTION_KEY: `base64:${key.toString('base64')}` }).inviteCodeEncryptionKey, key)
  assert.equal(runtimeConfigFromEnvironment({}).inviteCodeEncryptionKey, undefined)
  const invalid = runtimeConfigFromEnvironment({ INVITE_CODE_ENCRYPTION_KEY: 'not-a-valid-key' })
  assert.equal(invalid.inviteCodeEncryptionKey, undefined)
  assert.equal(invalid.inviteCodeEncryptionKeyInvalid, true)
})
