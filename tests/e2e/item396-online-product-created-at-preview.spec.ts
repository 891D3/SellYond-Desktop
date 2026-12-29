import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-396-review-screenshots')

/** 使用合成 IPC 记录复核桌面在线商品日期展示，不连接真实门店或数据库。 */
async function setupDesktopPreview(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
  await page.addInitScript(() => {
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
      if (command === 'config_get_desktop_settings') return { stores: [{ id: 'synthetic-store-396', name: 'Item 396 合成门店', clientId: 'synthetic-client', clientSecretMasked: '****', environment: 'testing' }], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test', updaterStatus: '合成预览' }
      if (command === 'mcp_get_status') return { enabled: false, bindHost: '127.0.0.1', port: 17890, tokenConfigured: false }
      if (command === 'online_products_list') return { items: [
        { productId: 'synthetic-newest-396', offerId: 'SYN-NEWEST', name: 'Item 396 合成最新创建', status: 'on_sale', stock: 1, readyToSell: true, observedAt: '2026-12-29T00:00:00Z', sourceCreatedAt: '2025-03-03T08:00:00.000Z' },
        { productId: 'synthetic-middle-396', offerId: 'SYN-MIDDLE', name: 'Item 396 合成中间创建', status: 'on_sale', stock: 1, readyToSell: true, observedAt: '2026-12-29T00:00:00Z', sourceCreatedAt: '2025-02-02T08:00:00.000Z' },
        { productId: 'synthetic-oldest-396', offerId: 'SYN-OLDEST', name: 'Item 396 合成最早创建', status: 'on_sale', stock: 1, readyToSell: true, observedAt: '2026-12-29T00:00:00Z', sourceCreatedAt: '2025-01-01T08:00:00.000Z' },
        { productId: 'synthetic-no-date-396', offerId: 'SYN-NO-DATE', name: 'Item 396 合成缺失日期', status: 'on_sale', stock: 1, readyToSell: true, observedAt: '2026-12-29T00:00:00Z', sourceCreatedAt: null },
      ] }
      if (command === 'sku_mappings_list') return { items: [] }
      return {}
    } } } })
  })
}

test('Item 396 desktop online products show creation dates in descending order with missing dates last', async ({ page }) => {
  test.setTimeout(90_000)
  await mkdir(screenshots, { recursive: true })
  await setupDesktopPreview(page)

  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme })
    await page.goto('/?desktop=1#ozon-online-products')
    await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), theme === 'dark')

    const rows = page.locator('.ozon-products-table-body-scroll tbody tr.ozon-product-row')
    await expect(rows).toHaveCount(4)
    await expect(rows.nth(0)).toContainText('Item 396 合成最新创建')
    await expect(rows.nth(1)).toContainText('Item 396 合成中间创建')
    await expect(rows.nth(2)).toContainText('Item 396 合成最早创建')
    await expect(rows.nth(3)).toContainText('Item 396 合成缺失日期')

    const creationDates = rows.locator('.ozon-created-date-cell')
    await expect(creationDates.nth(0)).toContainText('2025年3月3日')
    await expect(creationDates.nth(1)).toContainText('2025年2月2日')
    await expect(creationDates.nth(2)).toContainText('2025年1月1日')
    await expect(creationDates.nth(3)).toHaveText('从未同步')
    await expect(creationDates.nth(0)).not.toHaveText('从未同步')
    await page.screenshot({ path: resolve(screenshots, `online-products-created-at-1440-${theme}.png`), fullPage: true, animations: 'disabled' })
  }
})
