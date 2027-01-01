import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-397-review-screenshots')

const syntheticOrder = {
  id: 'item397-order-1', postingNumber: 'SYNTH-397-ORDER', orderNumber: 'SYNTH-397-EXTERNAL',
  rawStatus: 'delivering', status: 'delivering', amountMinor: 2498, currency: 'RUB', observedAt: '2026-12-28T00:00:00Z',
  deliveryMethodName: 'Synthetic courier', trackingNumber: 'SYNTH-397-TRACKING', warehouseName: 'Synthetic warehouse',
  tplProviderId: '397', tplProviderName: 'Synthetic carrier', inProcessAt: '2026-12-27T18:30:00Z',
  shipmentDate: '2026-12-29T18:30:00Z', deliveringDate: '2026-12-30T08:00:00Z',
  items: [{ id: 'item397-line-1', offerId: 'SYNTH-397-OFFER', ozonSku: 'SYNTH-397-SKU', name: 'Synthetic order product', quantity: 2, price: '12.49', currencyCode: 'RUB' }],
}

async function installSyntheticDesktop(page: Page) {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript((order) => {
    const target = window as Window & { __TAURI__?: { core: { invoke: (command: string) => Promise<unknown> } } }
    target.__TAURI__ = { core: { invoke: async (command: string) => {
      if (command === 'config_get_desktop_settings') return { stores: [{ id: 'synthetic-store-397', name: 'Synthetic store 397' }], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: 'synthetic' }
      if (command === 'ozon_orders_list') return { items: [order] }
      if (command === 'ozon_order_detail') return { ...order, deliveryMethod: order.deliveryMethodName }
      if (command === 'ozon_order_status_counts') return { awaiting_deliver: 1 }
      if (command === 'online_products_list') return { items: [{ productId: 'SYNTH-397-PRODUCT', offerId: 'SYNTH-397-OFFER', name: 'Synthetic online product', status: 'on_sale', readyToSell: true, stock: 3, priceMinor: 1299, currency: 'RUB', observedAt: '2026-12-28T00:00:00Z' }] }
      if (command === 'sku_mappings_list' || command === 'master_data_skus') return { items: [] }
      if (command === 'keyword_translation_view') return { items: [] }
      if (command === 'ozon_sync_state') return { status: 'idle' }
      return {}
    } } }
  }, syntheticOrder)
}

async function assertStoreWidth(page: Page, route: string, label: string) {
  await page.goto(`/?desktop=1#${route}`)
  const name = route === 'ozon-keywords' ? '选择 Ozon 门店' : '门店'
  const rootTestId = route === 'ozon-online-products' ? 'ozon-products-workbench' : route === 'ozon-orders' ? 'ozon-orders-workbench' : 'ozon-keywords'
  const select = page.getByTestId(rootTestId).getByRole('combobox', { name })
  await expect(select).toBeVisible()
  const bounds = await select.boundingBox()
  expect(bounds, `${route} store control has measurable geometry`).not.toBeNull()
  expect(bounds!.width, `${route} store control width`).toBeCloseTo(160, 0)
  expect(Math.abs(bounds!.width - 160), `${route} store control width error`).toBeLessThanOrEqual(1)
  await page.screenshot({ path: resolve(screenshots, `${label}-${route}.png`), fullPage: true, animations: 'disabled' })
}

test('Item 397 Ozon order projection, sticky status, scrollbar and store selectors render synthetic data', async ({ page }) => {
  await mkdir(screenshots, { recursive: true })
  await installSyntheticDesktop(page)

  for (const width of [1440, 1280, 1024]) {
    await page.setViewportSize({ width, height: 900 })
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
    await assertStoreWidth(page, 'ozon-online-products', `${width}-light`)
    await assertStoreWidth(page, 'ozon-orders', `${width}-light`)
    await assertStoreWidth(page, 'ozon-keywords', `${width}-light`)

    await page.goto('/?desktop=1#ozon-orders')
    const row = page.getByRole('row').filter({ hasText: 'SYNTH-397-ORDER' })
    await expect(row).toBeVisible()
    await expect(row.locator('td').nth(1)).toContainText('Synthetic order product')
    await expect(row.locator('td').nth(4)).toContainText('Synthetic courier')
    await expect(row.locator('td').nth(4)).toContainText('Synthetic warehouse')
    await expect(row.locator('td').nth(4)).toContainText('SYNTH-397-TRACKING')
    await expect(row.locator('td').nth(5)).toContainText('进入处理 12/28')
    await expect(row.locator('td').nth(2).locator('[data-slot="badge"]')).toHaveText('运输中')

    const layout = await row.evaluate((element) => {
      const status = element.querySelector<HTMLElement>('td:nth-child(3) [data-slot="badge"]')
      const stickyProduct = element.querySelector<HTMLElement>('.ozon-order-sticky-product')
      const badgeStyle = status ? getComputedStyle(status) : null
      return {
        badgeHeight: status?.getBoundingClientRect().height ?? 0,
        badgeWhiteSpace: badgeStyle?.whiteSpace ?? '',
        badgeLeft: status?.getBoundingClientRect().left ?? 0,
        stickyProductRight: stickyProduct?.getBoundingClientRect().right ?? 0,
      }
    })
    expect(layout.badgeWhiteSpace).toBe('nowrap')
    expect(layout.badgeHeight).toBeLessThanOrEqual(22)
    expect(layout.badgeLeft).toBeGreaterThanOrEqual(layout.stickyProductRight - 1)

    const scroller = page.locator('[data-testid="ozon-orders-table-scroll"] [data-slot="table-container"]').last()
    const overflow = await scroller.evaluate((element) => ({ client: element.clientWidth, scroll: element.scrollWidth, left: element.scrollLeft }))
    expect(overflow.scroll).toBeGreaterThan(overflow.client)
    const scrollbar = page.getByRole('scrollbar', { name: '订单表格横向滚动' })
    await expect(scrollbar).toBeVisible()
    const track = await scrollbar.boundingBox()
    expect(track).not.toBeNull()
    await page.mouse.move(track!.x + 8, track!.y + track!.height / 2)
    await page.mouse.down()
    await page.mouse.move(track!.x + track!.width - 8, track!.y + track!.height / 2)
    await page.mouse.up()
    await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBeGreaterThan(overflow.left)
    await scroller.evaluate((element) => { element.scrollLeft = 0 })
    if (width === 1440) await page.screenshot({ path: resolve(screenshots, 'orders-1440-light.png'), fullPage: true, animations: 'disabled' })
  }

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.goto('/?desktop=1#ozon-orders')
  await expect(page.getByRole('row').filter({ hasText: 'SYNTH-397-ORDER' })).toBeVisible()
  await page.screenshot({ path: resolve(screenshots, 'orders-1440-dark.png'), fullPage: true, animations: 'disabled' })
})
