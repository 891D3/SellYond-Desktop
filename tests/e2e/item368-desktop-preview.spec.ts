import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-368-review-screenshots')

async function setupDesktop(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
  await page.addInitScript(() => {
    const calls: string[] = []
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
      calls.push(command)
      if (command === 'config_get_desktop_settings') return { stores: [{ id: 'ozon', name: '合成门店', clientId: '', clientSecretMasked: '', environment: 'testing' }], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test', updaterStatus: '合成预览' }
      if (command === 'mcp_get_status') return { enabled: false, bindHost: '127.0.0.1', port: 17890, tokenConfigured: false }
      if (command === 'ozon_orders_list') return { items: [{ id: 'order-368', postingNumber: 'POST-368', orderNumber: 'ORDER-368', rawStatus: 'awaiting_packaging', status: 'awaiting_packaging', amountMinor: 2598, currency: 'RUB', observedAt: '2026-12-28T02:00:00Z' }] }
      if (command === 'ozon_order_status_counts') return { awaiting_packaging: 1 }
      if (command === 'ozon_order_detail') return { id: 'order-368', postingNumber: 'POST-368', orderNumber: 'ORDER-368', rawStatus: 'awaiting_packaging', status: 'awaiting_packaging', amountMinor: 2598, currency: 'RUB', observedAt: '2026-12-28T02:00:00Z', items: [{ id: 'order-line-368', offerId: 'OFFER-368', ozonSku: 'SKU-368', name: '合成咖啡杯', quantity: 2, price: '12.99', currencyCode: 'RUB', internalSkuCode: 'LOCAL-368' }] }
      if (command === 'procurement_documents_list') return { items: [{ id: 'po-368', orderNumber: 'PO-368', supplierName: '合成供应商', currency: 'CNY', totalAmountMinor: 2200, partialRefundSuspected: false, createdAt: '2026-12-28T02:00:00Z', updatedAt: '2026-12-28T02:00:00Z', lines: [{ id: 'po-line-1', lineNumber: 1, skuId: null, productName: '合成纸盒', quantity: 2, unitAmountMinor: 700, sourceLineMissing: false }, { id: 'po-line-2', lineNumber: 2, skuId: null, productName: '合成杯套', quantity: 1, unitAmountMinor: 800, sourceLineMissing: false }] }] }
      if (command === 'keyword_run_view') return { items: [{ run_id: 'run-368', status: 'PARTIAL', source_type: 'daily_full', started_at: '2026-12-28T02:00:00Z', finished_at: '2026-12-28T02:02:00Z', stats_json: '{"skus_scraped":2}' }, { run_id: 'run-368-success', status: 'SUCCEEDED', source_type: 'serp_only', started_at: '2026-12-28T01:00:00Z', finished_at: '2026-12-28T01:01:00Z', stats_json: '{}' }, { run_id: 'run-368-failed', status: 'FAILED', source_type: 'serp_only', started_at: '2026-12-28T01:00:00Z', finished_at: '2026-12-28T01:01:00Z', stats_json: '{}' }, { run_id: 'run-368-running', status: 'RUNNING', source_type: 'sku_only', started_at: new Date().toISOString(), finished_at: null, stats_json: '{}' }] }
      if (command === 'keyword_job_view') return { items: [{ job_id: 'job-368-dispatched', sku: 'SKU-368', query_raw: 'fixture term', region: 'Москва', status: 'DISPATCHED', priority: 1, scheduled_for: '2026-12-28' }] }
      if (command.startsWith('keyword_')) return { items: [] }
      if (command === 'products_list') return { products: [] }
      if (command === 'suppliers_list' || command === 'online_products_list' || command === 'sku_mappings_list') return { items: [] }
      return {}
    } } } })
    Object.defineProperty(window, '__item368IpcCalls', { configurable: true, value: calls })
  })
}

test('Item 368 desktop preview shows order items, procurement line totals, and localized keyword ops without collector token controls', async ({ page }) => {
  test.setTimeout(90_000)
  await mkdir(screenshots, { recursive: true })
  await setupDesktop(page)

  await page.goto('/?desktop=1#ozon-orders')
  await expect(page.getByRole('button', { name: '查看订单 POST-368 详情' })).toBeVisible()
  await page.getByRole('button', { name: '查看详情', exact: true }).first().click()
  await expect(page.getByText('合成咖啡杯')).toBeVisible()
  await expect(page.getByText('2 *', { exact: true })).toBeVisible()
  await expect(page.getByText('单价 12.99 RUB')).toBeVisible()
  await page.screenshot({ path: resolve(screenshots, 'order-drawer-items-1440-light.png'), fullPage: true, animations: 'disabled' })
  await page.getByRole('button', { name: '关闭订单详情' }).click()

  await page.goto('/?desktop=1#procurement-orders')
  await expect(page.getByText('PO-368', { exact: true })).toBeVisible()
  await expect(page.getByText('合成纸盒')).toBeVisible()
  await expect(page.getByText('合成杯套')).toBeVisible()
  await expect(page.getByTestId('procurement-order-line-quantity').nth(0)).toContainText('2')
  await expect(page.getByTestId('procurement-order-line-quantity').nth(1)).toContainText('1')
  await expect(page.getByTestId('procurement-order-line-amount').nth(0)).toHaveAttribute('title', '精确净额：14.00')
  await expect(page.getByTestId('procurement-order-line-amount').nth(1)).toHaveAttribute('title', '精确净额：8.00')
  await expect(page.getByTestId('procurement-order-group-paid')).toContainText('22')
  await page.screenshot({ path: resolve(screenshots, 'procurement-expanded-lines-1440-light.png'), fullPage: true, animations: 'disabled' })

  await page.goto('/?desktop=1#ozon-keywords?view=ops')
  await expect(page.getByText('部分完成')).toBeVisible()
  await expect(page.locator('#keyword-ops-runs-table-frame td').filter({ hasText: '成功' })).toBeVisible()
  await expect(page.getByText('全量日采集')).toBeVisible()
  await expect(page.locator('#keyword-ops-runs-table-frame td').filter({ hasText: '失败' })).toBeVisible()
  await expect(page.locator('#keyword-ops-runs-table-frame td').filter({ hasText: '仅搜索结果页' })).toHaveCount(2)
  await expect(page.locator('#keyword-ops-runs-table-frame td').filter({ hasText: '运行中' })).toBeVisible()
  await expect(page.getByText('仅 SKU')).toBeVisible()
  await expect(page.locator('#keyword-ops-jobs-table-frame td').filter({ hasText: '已派发' })).toBeVisible()
  await expect(page.getByText('SUCCEEDED', { exact: true })).toHaveCount(0)
  await expect(page.getByText('DISPATCHED', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '采集器令牌' })).toHaveCount(0)
  await expect(page.getByText('设置”→“双 MCP”配置。')).toBeVisible()
  const calls = await page.evaluate(() => (window as Window & { __item368IpcCalls?: string[] }).__item368IpcCalls ?? [])
  expect(calls).not.toContain('keyword_token_list')
  await page.screenshot({ path: resolve(screenshots, 'keyword-ops-localized-no-token-1440-light.png'), fullPage: true, animations: 'disabled' })
})
