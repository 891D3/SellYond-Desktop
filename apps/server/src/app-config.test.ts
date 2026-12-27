import assert from 'node:assert/strict'
import test from 'node:test'
import { ozonClientOptionsFromRuntime } from './app.js'
import { runtimeConfigFromEnvironment } from './config.js'

test('app passes the validated production origin and development loopback origin to the shared Ozon client', () => {
  const runtime = runtimeConfigFromEnvironment({
    OZON_SELLER_API_ORIGIN: 'https://api.seller.lotmi.cn',
    SELLYOND_E2E_OZON_API_ORIGIN: 'http://127.0.0.1:8791',
  })
  assert.deepEqual(ozonClientOptionsFromRuntime(runtime), {
    sellerApiOrigin: 'https://api.seller.lotmi.cn',
    testApiOrigin: 'http://127.0.0.1:8791',
  })
  assert.deepEqual(ozonClientOptionsFromRuntime(runtimeConfigFromEnvironment({})), {
    sellerApiOrigin: 'https://api-seller.ozon.ru',
    testApiOrigin: undefined,
  })
})
