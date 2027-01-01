import assert from 'node:assert/strict'
import test from 'node:test'
import { runtimeConfigFromEnvironment } from './config.js'
import { extractRequestIp } from './request-ip.js'

test('只从配置的本机 Caddy 代理提取客户端 X-Forwarded-For', () => {
  const trusted = runtimeConfigFromEnvironment({ TRUSTED_PROXY_IPS: '127.0.0.1,::1' }).trustedProxyAddresses
  assert.equal(extractRequestIp('127.0.0.1', '198.51.100.24', trusted), '198.51.100.24')
  assert.equal(extractRequestIp('::ffff:127.0.0.1', '198.51.100.24', trusted), '198.51.100.24')
  assert.equal(extractRequestIp('::1', '2001:db8::9', trusted), '2001:db8::9')
})

test('不信任非代理对端提供的伪造 X-Forwarded-For', () => {
  const trusted = runtimeConfigFromEnvironment({ TRUSTED_PROXY_IPS: '127.0.0.1' }).trustedProxyAddresses
  assert.equal(extractRequestIp('203.0.113.8', '198.51.100.24', trusted), '203.0.113.8')
  assert.equal(extractRequestIp('203.0.113.8', 'invalid', trusted), '203.0.113.8')
  assert.equal(extractRequestIp('127.0.0.2', '198.51.100.24', trusted), '127.0.0.2')
})

test('代理信任配置只接受明确的本机回环 IP 字面值', () => {
  for (const TRUSTED_PROXY_IPS of ['proxy.local', '192.0.2.10', '127.0.0.1/8']) {
    assert.throws(() => runtimeConfigFromEnvironment({ TRUSTED_PROXY_IPS }), /本机回环 Caddy/)
  }
})
