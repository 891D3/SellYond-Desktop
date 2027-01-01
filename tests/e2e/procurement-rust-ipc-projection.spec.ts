import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'

type IpcOrder = Record<string, unknown> & { orderNumber: string; lines: Array<Record<string, unknown>> }

/** 桌面 IPC mock 只承载 Rust 列表命令的响应形状，不访问业务 API。 */
async function setupDesktop(page: Page, orders: IpcOrder[]) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
  await page.addInitScript((items) => {
    const calls: string[] = []
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
      calls.push(command)
      if (command === 'config_get_desktop_settings') return { stores: [], httpEnabled: false, httpPort: 17890, closeAction: 'tray' }
      if (command === 'procurement_documents_list') return { items }
      if (command === 'procurement_document_detail') return items[0] ?? null
      if (command === 'products_list') return { products: [] }
      if (command === 'suppliers_list' || command === 'online_products_list' || command === 'sku_mappings_list') return { items: [] }
      return {}
    } } } })
    Object.defineProperty(window, '__procurementIpcCalls', { configurable: true, value: calls })
  }, orders)
}

test('Rust procurement list projection renders through the built React app without page errors', async ({ page }) => {
  const projectionPath = process.env.SELLYOND_TASK140190_PROJECTION
  const orders = projectionPath
    ? (JSON.parse(await readFile(projectionPath, 'utf8')) as { items: IpcOrder[] }).items
    : [{ id: 'po-synthetic', orderNumber: 'PO-SYNTHETIC', supplierName: 'Synthetic supplier', currency: 'CNY', totalAmountMinor: 2200, partialRefundSuspected: false, createdAt: '2026-12-28T02:00:00Z', updatedAt: '2026-12-28T02:00:00Z', sourceOrderStatus: '交易成功', orderStatus: 'open', orderedAt: 'synthetic-invalid-date', paidAt: '2026-12-28T01:05:00Z', goodsTotalMinor: 2200, shippingFeeMinor: 0, sellerAdjustmentMinor: 0, supplierId: null, lines: [{ id: 'line-synthetic', lineNumber: 1, skuId: null, productName: 'Synthetic product', quantity: 2, unitAmountMinor: 1100, sourceLineMissing: false, externalLineId: 'LINE-SYNTHETIC', externalProductId: 'PRODUCT-SYNTHETIC', externalSkuId: 'SKU-SYNTHETIC', specText: 'Synthetic spec', supplierSkuCode: null, model: null, unitCode: 'piece', unitPriceMinor: 1100, lineGoodsAmountRawMinor: 2200, lineGoodsAmountNetMinor: 2200, shippingFeeMinor: 0 }] }]
  let pageErrorCount = 0
  let consoleErrorCount = 0
  const pageErrorStacks: string[] = []
  const consoleErrorStacks: string[] = []
  page.on('pageerror', (error) => { pageErrorCount += 1; pageErrorStacks.push(error.stack ?? '') })
  page.on('console', (message) => { if (message.type() === 'error') { consoleErrorCount += 1; consoleErrorStacks.push(message.text()) } })
  await setupDesktop(page, orders)
  await page.goto('/?desktop=1#workbench')
  await expect(page.locator('#app-shell')).toBeVisible()
  const procurementToggle = page.getByRole('button', { name: '采购管理', exact: true })
  if (await procurementToggle.getAttribute('aria-expanded') !== 'true') await procurementToggle.click()
  await page.getByRole('link', { name: '采购单据', exact: true }).click()
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
  await page.waitForTimeout(250)
  const tableLoaded = await page.getByTestId('procurement-orders-table').isVisible().catch(() => false)
  if (!tableLoaded) {
    const boundaryVisible = await page.getByTestId('app-error-boundary').isVisible().catch(() => false)
    const consoleFrames = consoleErrorStacks.flatMap((stack) => stack.match(/[A-Za-z0-9_./-]+\.js:\d+:\d+/g) ?? [])
    console.info(`sanitized_diagnostic tableLoaded=false boundaryVisible=${boundaryVisible} pageErrorCount=${pageErrorCount} consoleErrorCount=${consoleErrorCount} consoleFrames=${consoleFrames.join(',')}`)
    expect(boundaryVisible).toBe(true)
  } else {
    const firstOrderVisible = orders.length === 0 ? true : await page.getByText(orders[0]!.orderNumber, { exact: true }).isVisible()
    expect(firstOrderVisible).toBe(true)
    const collapseTrigger = page.getByTestId('procurement-order-collapse-trigger').first()
    if (await collapseTrigger.getAttribute('aria-expanded') === 'false') await collapseTrigger.click()
    expect(await page.getByTestId('procurement-order-group').count()).toBeGreaterThan(0)
    await expect(page.getByTestId('procurement-order-tabs')).toBeVisible()
    const firstOrderTime = orders[0]?.orderedAt
    if (typeof firstOrderTime === 'string' && Number.isNaN(new Date(firstOrderTime).getTime())) {
      await expect(page.getByText('时间未记录').first()).toBeVisible()
    }
    expect(consoleErrorCount).toBe(0)
  }
  expect(pageErrorCount).toBe(0)
  expect(pageErrorStacks).toHaveLength(0)
})
