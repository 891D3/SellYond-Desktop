import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-399-review-screenshots')

const orders = [
  {
    id: 'synthetic-order-a', orderCode: 'PO20261228-000001', orderNumber: 'EXT-SYNTH-1688-A', externalOrderId: 'EXT-SYNTH-1688-A',
    supplierName: 'Synthetic Supplier A', currency: 'CNY', totalAmountMinor: 12800, partialRefundSuspected: false,
    createdAt: '2026-12-28T03:30:00.000Z', updatedAt: '2026-12-28T03:30:00.000Z', sourceOrderStatus: '等待卖家发货', orderStatus: 'open',
    orderedAt: '2026-12-28T03:30:00.000Z', paidAt: null, goodsTotalMinor: 12000, shippingFeeMinor: 800, sellerAdjustmentMinor: 0,
    lines: [{ id: 'synthetic-line-a', lineNumber: 1, skuId: null, productName: 'Synthetic Product A', quantity: 2, unitAmountMinor: 6000, sourceLineMissing: false,
      externalLineId: 'synthetic-external-line-a', externalProductId: '900000001', externalSkuId: '900000011', specText: null, supplierSkuCode: null,
      model: null, unitCode: '件', unitPriceMinor: 6000, lineGoodsAmountRawMinor: 12000, lineGoodsAmountNetMinor: 12000, shippingFeeMinor: 800 }],
  },
  {
    id: 'synthetic-order-b', orderCode: 'PO20261228-000002', orderNumber: 'EXT-SYNTH-1688-B', externalOrderId: 'EXT-SYNTH-1688-B',
    supplierName: 'Synthetic Supplier B', currency: 'CNY', totalAmountMinor: 6400, partialRefundSuspected: false,
    createdAt: '2026-12-28T03:31:00.000Z', updatedAt: '2026-12-28T03:31:00.000Z', sourceOrderStatus: '等待卖家发货', orderStatus: 'open',
    orderedAt: '2026-12-28T03:31:00.000Z', paidAt: null, goodsTotalMinor: 6400, shippingFeeMinor: 0, sellerAdjustmentMinor: 0,
    lines: [{ id: 'synthetic-line-b', lineNumber: 1, skuId: null, productName: 'Synthetic Product B', quantity: 1, unitAmountMinor: 6400, sourceLineMissing: false,
      externalLineId: 'synthetic-external-line-b', externalProductId: '900000002', externalSkuId: '900000012', specText: null, supplierSkuCode: null,
      model: null, unitCode: '件', unitPriceMinor: 6400, lineGoodsAmountRawMinor: 6400, lineGoodsAmountNetMinor: 6400, shippingFeeMinor: 0 }],
  },
]

async function openPreview(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript((items) => {
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string, args?: { search?: string }) => {
      if (command === 'config_get_desktop_settings') return { stores: [], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test', updaterStatus: '尚未检查更新' }
      if (command === 'mcp_get_status') return { enabled: false, bindHost: '127.0.0.1', port: 17890, tokenConfigured: false }
      if (command === 'procurement_documents_list') {
        const search = String(args?.search ?? '').toLocaleLowerCase()
        return { items: (items as Array<Record<string, unknown>>).filter((order) => !search || `${order.orderCode} ${order.orderNumber} ${order.supplierName}`.toLocaleLowerCase().includes(search)) }
      }
      if (command === 'master_data_skus' || command === 'suppliers_list' || command === 'ozon_orders_list' || command === 'online_products_list' || command === 'sku_mappings_list' || command === 'keyword_translation_view') return { items: [] }
      if (command === 'products_list') return { products: [] }
      if (command === 'ozon_order_status_counts') return { total: 0 }
      return {}
    } } } })
  }, orders)
  await page.goto('/?desktop=1#procurement-orders')
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
  await expect(page.getByTestId('procurement-order-group')).toHaveCount(2)
  await expect(page.getByTestId('procurement-order-group').filter({ hasText: 'Synthetic Supplier A' }).locator('.order-group-code')).toHaveText('PO20261228-000001')
  await expect(page.getByTestId('procurement-order-group').filter({ hasText: 'Synthetic Supplier A' })).toContainText('EXT-SYNTH-1688-A')
}

test('Item 399 shows internal PO and external 1688 identifiers and searches both', async ({ page }) => {
  await mkdir(screenshots, { recursive: true })
  await openPreview(page)
  const keyword = page.getByRole('textbox', { name: '关键词' })
  await keyword.fill('PO20261228-000002')
  await expect(page.getByTestId('procurement-order-group')).toHaveCount(1)
  await expect(page.getByTestId('procurement-order-group').first().locator('.order-group-code')).toHaveText('PO20261228-000002')
  await keyword.fill('EXT-SYNTH-1688-A')
  await expect(page.getByTestId('procurement-order-group')).toHaveCount(1)
  await expect(page.getByTestId('procurement-order-group').first().locator('.order-group-code')).toHaveText('PO20261228-000001')
  await keyword.fill('')
  await expect(page.getByTestId('procurement-order-group')).toHaveCount(2)
  await page.getByTestId('procurement-order-group').first().scrollIntoViewIfNeeded()
  await page.screenshot({ path: resolve(screenshots, 'procurement-order-code-1440-light.png'), fullPage: true, animations: 'disabled' })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await page.screenshot({ path: resolve(screenshots, 'procurement-order-code-1440-dark.png'), fullPage: true, animations: 'disabled' })
})
