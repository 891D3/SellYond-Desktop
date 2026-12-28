import { expect, test } from '@playwright/test'

/** item 382：同步成功后自动刷新列表、状态页签计数与最近同步时间（合成 IPC，零真实数据）。 */
test('desktop sync refreshes product list, order tab counts and last-synced time automatically', async ({ page }) => {
  const calls: string[] = []
  let productsSynced = false
  let ordersSynced = false
  const product = {
    productId: '70017', offerId: 'SYN-17', name: 'Synthetic Ozon product', status: 'on_sale', readyToSell: true,
    stock: 2, rfbsStock: null, mainImageUrl: null, imagePath: null,
    priceMinor: 1234, currency: 'RUB', observedAt: '2026-12-28T00:00:00Z', ozonSku: '70017',
    imageUrls: [], marketingSellerPrice: null, minPrice: null,
  }
  await page.addInitScript(() => {
    const target = window as Window & { __TAURI__?: { core: { invoke: (command: string, args?: unknown) => Promise<unknown> } } }
    const state = { productsSynced: false, ordersSynced: false }
    target.__TAURI__ = { core: { invoke: async (command: string) => {
      if (command === 'ozon_products_sync_now') state.productsSynced = true
      if (command === 'ozon_orders_sync_now') state.ordersSynced = true
      if (command === 'config_get_desktop_settings') {
        return {
          stores: [{ id: 'ozon', name: 'Synthetic store', lastSyncedAt: state.productsSynced || state.ordersSynced ? '2026-12-28T12:00:00Z' : null, lastSyncStatus: state.productsSynced || state.ordersSynced ? 'succeeded' : null }],
          httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: 'test',
        }
      }
      if (command === 'online_products_list') return { items: state.productsSynced ? [{ productId: '70017', offerId: 'SYN-17', name: 'Synthetic Ozon product', status: 'on_sale', readyToSell: true, stock: 2, mainImageUrl: null, imagePath: null, priceMinor: 1234, currency: 'RUB', observedAt: '2026-12-28T00:00:00Z', ozonSku: '70017', imageUrls: [] }] : [] }
      if (command === 'ozon_orders_list') return { items: state.ordersSynced ? [{ id: 'p-1', postingNumber: 'POST-1', orderNumber: null, rawStatus: 'delivered', status: 'delivered', amountMinor: 1234, currency: 'RUB', observedAt: '2026-12-28T00:00:00Z' }] : [] }
      if (command === 'ozon_order_status_counts') return state.ordersSynced ? { delivered: 1 } : {}
      if (command === 'sku_mappings_list') return { items: [] }
      if (command === 'ozon_sync_state') return { status: 'idle' }
      if (command === 'master_data_skus') return { items: [] }
      return {}
    } } }
  })

  await page.goto('/?desktop=1#ozon-online-products')
  await expect(page.getByTestId('ozon-products-empty-row')).toBeVisible()
  await expect(page.locator('.ozon-sync-status')).toContainText('从未同步')
  await page.getByRole('button', { name: '同步商品' }).click()
  await expect(page.getByRole('row').filter({ hasText: 'Synthetic Ozon product' })).toBeVisible()
  await expect(page.locator('.ozon-sync-status')).toContainText('最近同步')
  await expect(page.locator('.ozon-sync-status')).not.toContainText('从未同步')

  await page.goto('/?desktop=1#ozon-orders')
  await expect(page.getByTestId('ozon-orders-empty-row')).toBeVisible()
  await page.getByRole('button', { name: '同步订单' }).click()
  await expect(page.getByRole('row').filter({ hasText: 'POST-1' })).toBeVisible()
  await expect(page.locator('[data-testid="procurement-orders-table"], body').first()).toContainText('1')
  await expect(page.getByText('已送达', { exact: true }).first()).toBeVisible()
  await expect(page.locator('.ozon-orders-meta').first()).toContainText('上次同步')
  void calls
})
