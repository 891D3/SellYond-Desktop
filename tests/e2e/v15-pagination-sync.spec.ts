import { expect, test } from '@playwright/test'

/** 使用真机核实的 112 商品 / 111 订单 / 48 供应商基准验证桌面分页、尾页禁用逻辑与同步事件自动刷新。 */
test('online products, orders, suppliers, and procurement paginate with real benchmarks and refresh on sync event', async ({ page }) => {
  await page.addInitScript(() => {
    const listeners = new Map<string, Array<(event: { event: string; payload: unknown }) => void>>()
    const products = Array.from({ length: 112 }, (_, index) => ({
      productId: `p-${String(index + 1).padStart(3, '0')}`,
      offerId: `OFF-${String(index + 1).padStart(3, '0')}`,
      name: `Synthetic Product ${String(index + 1).padStart(3, '0')}`,
      status: 'on_sale',
      stock: 5,
      readyToSell: true,
      priceMinor: 1299,
      currency: 'RUB',
      observedAt: '2026-12-31T06:00:00Z',
      ozonSku: String(900000 + index),
      imageUrls: [],
      sourceCreatedAt: `2026-12-${String((index % 28) + 1).padStart(2, '0')}T00:00:00Z`,
    }))
    const orders = Array.from({ length: 111 }, (_, index) => ({
      id: `post-${String(index + 1).padStart(3, '0')}`,
      postingNumber: `POST-${String(index + 1).padStart(3, '0')}`,
      orderNumber: `ORD-${String(index + 1).padStart(3, '0')}`,
      rawStatus: 'awaiting_packaging',
      status: 'awaiting_packaging',
      amountMinor: 1999,
      currency: 'RUB',
      observedAt: '2026-12-31T06:00:00Z',
      items: [],
    }))
    const suppliers = Array.from({ length: 48 }, (_, index) => ({
      id: `sup-${String(index + 1).padStart(3, '0')}`,
      supplier_code: `SP2612${String(index + 1).padStart(4, '0')}`,
      name: `Synthetic Supplier ${String(index + 1).padStart(3, '0')}`,
      status: 'active',
      created_at: '2026-12-31T06:00:00Z',
      updated_at: '2026-12-31T06:00:00Z',
      last_actor_type: 'user',
      last_actor_name: 'tester',
    }))
    const procurementDocs = Array.from({ length: 55 }, (_, index) => ({
      id: `po-${String(index + 1).padStart(3, '0')}`,
      orderCode: `PO20261231-${String(index + 1).padStart(6, '0')}`,
      orderNumber: `EXT-${String(index + 1).padStart(3, '0')}`,
      supplierName: 'Synthetic Supplier 001',
      sourceOrderStatus: '交易成功',
      orderStatus: 'successful',
      currency: 'CNY',
      totalAmountMinor: 1000,
      goodsTotalMinor: 1000,
      partialRefundSuspected: false,
      orderedAt: '2026-12-31T06:00:00Z',
      updatedAt: '2026-12-31T06:00:00Z',
      lines: [{
        id: `po-line-${index + 1}`,
        lineNumber: 1,
        skuId: null,
        purpose: 'unclassified',
        productName: `Synthetic PO Item ${index + 1}`,
        quantity: 1,
        unitAmountMinor: 1000,
        unitPriceMinor: 1000,
        lineGoodsAmountRawMinor: 1000,
        lineGoodsAmountNetMinor: 1000,
        shippingFeeMinor: 0,
        sourceLineMissing: false,
      }],
    }))
    const state = {
      productSyncStatus: 'running',
      productLastSuccess: '2026-12-31T06:58:00Z',
      productStartedAt: '2026-12-31T07:05:00Z',
    }
    ;(window as unknown as { __emitDesktopEvent: (name: string, payload?: unknown) => void }).__emitDesktopEvent = (name, payload = {}) => {
      for (const cb of listeners.get(name) ?? []) cb({ event: name, payload })
    }
    ;(window as unknown as { __TAURI__: unknown }).__TAURI__ = {
      event: {
        listen: async (name: string, handler: (event: { event: string; payload: unknown }) => void) => {
          const list = listeners.get(name) ?? []
          list.push(handler)
          listeners.set(name, list)
          return () => {
            const next = (listeners.get(name) ?? []).filter((item) => item !== handler)
            listeners.set(name, next)
          }
        },
      },
      core: {
        invoke: async (command: string, args?: Record<string, unknown>) => {
          if (command === 'config_get_desktop_settings') {
            return {
              stores: [{
                id: 'ozon',
                name: '合成门店',
                clientId: '****1234',
                clientSecretMasked: '****5678',
                environment: 'production',
                lastSyncedAt: state.productLastSuccess,
                lastSyncStatus: state.productSyncStatus,
                lastSyncSource: 'ozon_products',
                lastSyncStartedAt: state.productStartedAt,
                lastSyncFinishedAt: state.productSyncStatus === 'running' ? null : '2026-12-31T07:06:00Z',
                syncStates: [
                  {
                    source: 'ozon_products',
                    status: state.productSyncStatus,
                    startedAt: state.productStartedAt,
                    finishedAt: state.productSyncStatus === 'running' ? null : '2026-12-31T07:06:00Z',
                    lastSuccessAt: state.productLastSuccess,
                    errorCode: null,
                  },
                  {
                    source: 'ozon_orders',
                    status: 'succeeded',
                    startedAt: '2026-12-31T06:00:00Z',
                    finishedAt: '2026-12-31T06:01:00Z',
                    lastSuccessAt: '2026-12-31T06:01:00Z',
                    errorCode: null,
                  },
                ],
              }],
              httpEnabled: false,
              httpPort: 17891,
              closeAction: 'tray',
              version: '1.0.0',
              updaterStatus: '尚未检查更新',
            }
          }
          if (command === 'online_products_list') {
            const offset = Number(args?.offset ?? 0)
            const limit = Number(args?.limit ?? 50)
            return { items: products.slice(offset, offset + limit), totalCount: products.length, linkedSkuCount: 12, offset, limit }
          }
          if (command === 'ozon_orders_list') {
            const offset = Number(args?.offset ?? 0)
            const limit = Number(args?.limit ?? 50)
            return { items: orders.slice(offset, offset + limit), totalCount: orders.length, offset, limit }
          }
          if (command === 'ozon_order_status_counts') return { awaiting_packaging: 111 }
          if (command === 'suppliers_list') return { items: suppliers }
          if (command === 'procurement_documents_list') return { items: procurementDocs }
          if (command === 'sku_mappings_list' || command === 'master_data_skus' || command === 'keyword_translation_view') return { items: [] }
          if (command === 'products_list') return { products: [] }
          if (command === 'complete_mock_sync') {
            state.productSyncStatus = 'succeeded'
            state.productLastSuccess = '2026-12-31T07:06:00Z'
            return true
          }
          return {}
        },
      },
    }
  })

  // 1) 在线商品：112 条（@10 共 12 页，尾页 2 条；@50 共 3 页，尾页 12 条）
  await page.goto('/?desktop=1#ozon-online-products')
  const productsPage = page.getByTestId('ozon-products-workbench')
  await expect(productsPage.locator('.ozon-pagination-summary')).toContainText('共 112 个商品')
  await expect(productsPage.locator('.ozon-pagination-summary')).toContainText('12 个关联 SKU')
  await expect(productsPage.locator('.ozon-pagination-range')).toContainText('第 1–10 条，共 112 条')
  await expect(productsPage.getByLabel('上一页')).toHaveAttribute('aria-disabled', 'true')
  await expect(productsPage.getByLabel('下一页')).toHaveAttribute('aria-disabled', 'false')
  await expect(productsPage.locator('.ozon-sync-status')).toContainText('进行中')
  await expect(productsPage.locator('.ozon-sync-status')).toContainText('同步开始')

  await productsPage.getByLabel('第 12 页').click()
  await expect(productsPage.locator('.ozon-pagination-range')).toContainText('第 111–112 条，共 112 条')
  await expect(productsPage.getByLabel('下一页')).toHaveAttribute('aria-disabled', 'true')
  await expect(productsPage.locator('.ozon-product-row')).toHaveCount(2)

  // 切换每页 50 行 -> 共 3 页，尾页 12 条
  await productsPage.getByLabel('每页行数').click()
  await page.getByRole('option', { name: '50 行' }).click()
  await expect(productsPage.locator('.ozon-pagination-range')).toContainText('第 1–50 条，共 112 条')
  await productsPage.getByLabel('第 3 页').click()
  await expect(productsPage.locator('.ozon-pagination-range')).toContainText('第 101–112 条，共 112 条')
  await expect(productsPage.getByLabel('下一页')).toHaveAttribute('aria-disabled', 'true')
  await expect(productsPage.locator('.ozon-product-row')).toHaveCount(12)

  // 模拟后台同步完成事件，UI 应无需手动刷新自动从「进行中」切为「完成」
  await page.evaluate(async () => {
    await (window as unknown as { __TAURI__: { core: { invoke: (cmd: string) => Promise<unknown> } } }).__TAURI__.core.invoke('complete_mock_sync')
    ;(window as unknown as { __emitDesktopEvent: (name: string, payload?: unknown) => void }).__emitDesktopEvent('sync-completed', { source: 'ozon_products' })
  })
  await expect(productsPage.locator('.ozon-sync-status')).toContainText('完成')

  // 2) Ozon 订单：111 笔（@10 共 12 页，尾页 1 笔；@50 共 3 页，尾页 11 笔）
  await page.goto('/?desktop=1#ozon-orders')
  const ordersPage = page.getByTestId('ozon-orders-workbench')
  await expect(ordersPage.locator('.ozon-orders-total-count')).toContainText('共 111 笔订单')
  await expect(ordersPage.locator('.ozon-orders-pagination-range')).toContainText('第 1–10 笔，共 111 笔')
  await expect(ordersPage.locator('.ozon-orders-meta').first()).toContainText('已同步')
  await ordersPage.getByLabel('第 12 页').click()
  await expect(ordersPage.locator('.ozon-orders-pagination-range')).toContainText('第 111–111 笔，共 111 笔')
  await expect(ordersPage.getByLabel('下一页')).toHaveAttribute('aria-disabled', 'true')
  await expect(ordersPage.locator('.ozon-order-row')).toHaveCount(1)

  await ordersPage.getByLabel('每页行数').click()
  await page.getByRole('option', { name: '50 行' }).click()
  await expect(ordersPage.locator('.ozon-orders-pagination-range')).toContainText('第 1–50 笔，共 111 笔')
  await ordersPage.getByLabel('第 3 页').click()
  await expect(ordersPage.locator('.ozon-orders-pagination-range')).toContainText('第 101–111 笔，共 111 笔')
  await expect(ordersPage.getByLabel('下一页')).toHaveAttribute('aria-disabled', 'true')
  await expect(ordersPage.locator('.ozon-order-row')).toHaveCount(11)

  // 3) 供应商：48 家（@20 共 3 页，尾页 8 家）
  const supplierPage3 = await page.evaluate(async () => {
    const response = await fetch('/api/organizations/local/suppliers?page=3&pageSize=20')
    return await response.json() as { suppliers: unknown[]; pagination: { page: number; pageSize: number; total: number } }
  })
  expect(supplierPage3.suppliers).toHaveLength(8)
  expect(supplierPage3.pagination).toEqual({ page: 3, pageSize: 20, total: 48, skuTotal: 0 })

  // 4) 采购单据：55 笔（@50 共 2 页，尾页 5 笔）
  const poPage2 = await page.evaluate(async () => {
    const response = await fetch('/api/organizations/local/procurement/orders?page=2&pageSize=50')
    return await response.json() as { lines: unknown[]; pagination: { page: number; pageSize: number; totalCount: number; totalPages: number }; orderSummary: { totalOrders: number; pageOrderRanks: number[] } }
  })
  expect(poPage2.lines).toHaveLength(5)
  expect(poPage2.pagination).toEqual({ page: 2, pageSize: 50, totalCount: 55, totalPages: 2 })
  expect(poPage2.orderSummary.totalOrders).toBe(55)
  expect(poPage2.orderSummary.pageOrderRanks).toEqual([51, 52, 53, 54, 55])
})
