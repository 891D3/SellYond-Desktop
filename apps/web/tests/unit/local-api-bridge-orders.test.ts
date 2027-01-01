import assert from 'node:assert/strict'
import test from 'node:test'
import { installLocalApiBridge } from '../../src/lib/local-api-bridge'

test('全部订单 bridge 将 all 序列化为 null 并保留负责人真实状态分布的总数与首屏', async () => {
  const previousWindow = globalThis.window
  const calls: Array<{ command: string; args: Record<string, unknown> | undefined }> = []
  const counts = { awaiting_deliver: 1, cancelled: 9, delivered: 30, delivering: 69, shipped: 2 }
  const fakeWindow = {
    fetch: globalThis.fetch,
    location: { href: 'tauri://localhost/' },
    __TAURI__: {
      core: {
        invoke: async (command: string, args?: Record<string, unknown>) => {
          calls.push({ command, args })
          if (command === 'config_get_desktop_settings') return { stores: [{ id: 'ozon', storeName: 'Synthetic', clientId: '', clientSecretMasked: '', environment: 'production' }] }
          if (command === 'ozon_order_status_counts') return counts
          if (command === 'ozon_orders_list') {
            const offset = Number(args?.offset ?? 0)
            const limit = Number(args?.limit ?? 0)
            const items = Array.from({ length: 111 }, (_, index) => ({ id: `synthetic-${index}`, postingNumber: `SYN-${index}`, status: 'delivering' })).slice(offset, offset + limit)
            return { items, totalCount: 111, offset, limit }
          }
          throw new Error(`unexpected command ${command}`)
        },
      },
    },
  } as unknown as Window
  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow })
  try {
    installLocalApiBridge()
    const response = await window.fetch('/api/ozon/stores/ozon/orders?organizationId=local&status=all&q=&cursor=0&limit=10')
    assert.equal(response.ok, true, await response.clone().text())
    const result = await response.json() as { orders: unknown[]; counts: Record<string, number>; totalCount: number; nextCursor: string | null }
    assert.equal(result.totalCount, 111)
    assert.equal(result.orders.length, 10)
    assert.equal(result.nextCursor, '10')
    assert.equal(Object.values(result.counts).reduce((sum, count) => sum + count, 0), 111)
    assert.deepEqual(calls, [
      { command: 'config_get_desktop_settings', args: undefined },
      { command: 'ozon_orders_list', args: { status: null, offset: 0, limit: 10 } },
      { command: 'ozon_order_status_counts', args: undefined },
    ])
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: previousWindow })
  }
})

test('商品和订单页面分别选择自己的持久错误来源', async () => {
  const previousWindow = globalThis.window
  const fakeWindow = {
    fetch: globalThis.fetch,
    location: { href: 'tauri://localhost/' },
    __TAURI__: {
      core: {
        invoke: async (command: string) => {
          if (command === 'config_get_desktop_settings') return { stores: [{
            id: 'ozon', storeName: 'Synthetic', clientId: '', clientSecretMasked: '', environment: 'production',
            syncStates: [
              { source: 'ozon_orders', status: 'failed', errorCode: 'sync_failed', error: 'phase=orders_list HTTP 503' },
              { source: 'ozon_products', status: 'succeeded', errorCode: null, error: null },
              { source: 'ozon', status: 'failed', errorCode: 'sync_failed', error: 'Ozon 订单同步未完成' },
            ],
          }] }
          throw new Error(`unexpected command ${command}`)
        },
      },
    },
  } as unknown as Window
  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow })
  try {
    installLocalApiBridge()
    const ordersResponse = await window.fetch('/api/ozon/orders/stores')
    const orders = await ordersResponse.json() as { stores: Array<{ lastSyncSource: string; lastSyncError: string | null }> }
    assert.equal(orders.stores[0]?.lastSyncSource, 'ozon_orders')
    assert.equal(orders.stores[0]?.lastSyncError, 'phase=orders_list HTTP 503')

    const productsResponse = await window.fetch('/api/ozon/stores')
    const products = await productsResponse.json() as { stores: Array<{ lastSyncSource: string; lastSyncError: string | null }> }
    assert.equal(products.stores[0]?.lastSyncSource, 'ozon_products')
    assert.equal(products.stores[0]?.lastSyncError, null)
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: previousWindow })
  }
})
