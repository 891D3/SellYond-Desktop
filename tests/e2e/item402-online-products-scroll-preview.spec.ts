import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-402-review-screenshots')
const products = Array.from({ length: 20 }, (_, index) => ({
  productId: `synthetic-402-${String(index + 1).padStart(2, '0')}`,
  offerId: `SYN-402-${String(index + 1).padStart(2, '0')}`,
  name: `Item 402 合成商品 ${String(index + 1).padStart(2, '0')}`,
  status: 'on_sale',
  readyToSell: true,
  stock: index + 1,
  priceMinor: 1299 + index,
  currency: 'RUB',
  observedAt: '2026-12-29T00:00:00Z',
}))

/** 仅提供合成桌面 IPC 数据，预览不访问真实门店或数据库。 */
async function setupPreview(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
  await page.addInitScript((items) => {
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
      if (command === 'config_get_desktop_settings') return { stores: [{ id: 'synthetic-store-402', name: 'Item 402 合成门店', clientId: 'synthetic-client', clientSecretMasked: '****', environment: 'testing' }], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test', updaterStatus: '合成预览' }
      if (command === 'mcp_get_status') return { enabled: false, bindHost: '127.0.0.1', port: 17890, tokenConfigured: false }
      if (command === 'online_products_list') return { items }
      if (command === 'sku_mappings_list' || command === 'master_data_skus') return { items: [] }
      return {}
    } } } })
  }, products)
}

test('Item 402 Ozon online products use one visible vertical and horizontal scroll area with a sticky header', async ({ page }) => {
  await mkdir(screenshots, { recursive: true })
  await setupPreview(page)

  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme })
    await page.goto('/?desktop=1#ozon-online-products')
    await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), theme === 'dark')

    const rows = page.locator('.ozon-products-table tbody tr.ozon-product-row')
    await expect(rows).toHaveCount(20)
    const scroller = page.locator('[data-testid="ozon-products-table-scroll"] [data-slot="table-container"]')
    await expect(scroller).toBeVisible()
    await expect(page.locator('[data-testid="ozon-products-table-scroll"] [data-slot="table-container"]')).toHaveCount(1)

    const before = await scroller.evaluate((element) => {
      const style = getComputedStyle(element)
      return {
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        overflowY: style.overflowY,
        scrollbarWidth: style.scrollbarWidth,
        scrollbarDisplay: getComputedStyle(element, '::-webkit-scrollbar').display,
        webkitScrollbarWidth: getComputedStyle(element, '::-webkit-scrollbar').width,
      }
    })
    expect(before.scrollHeight).toBeGreaterThan(before.clientHeight)
    expect(before.scrollWidth).toBeGreaterThan(before.clientWidth)
    expect(before.overflowY).toBe('auto')
    expect(before.scrollbarWidth).not.toBe('none')
    expect(before.scrollbarDisplay).not.toBe('none')
    expect(before.webkitScrollbarWidth).toBe('7px')

    await scroller.evaluate((element) => { element.scrollTop = 300 })
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(300)
    const sticky = await scroller.evaluate((element) => {
      const table = element.querySelector('table')!
      const head = table.querySelector('thead')!
      const header = head.getBoundingClientRect()
      const container = element.getBoundingClientRect()
      const first = table.querySelector<HTMLElement>('.ozon-sticky-status')!.getBoundingClientRect()
      const next = table.querySelector<HTMLElement>('tbody tr:first-child td:nth-child(4)')!.getBoundingClientRect()
      return {
        headerTop: header.top,
        containerTop: container.top,
        headerPosition: getComputedStyle(head.querySelector('th')!).position,
        headerBackground: getComputedStyle(head.querySelector('th')!).backgroundColor,
        headerBorder: getComputedStyle(head.querySelector('th')!).borderBottomWidth,
        stickyStatusRight: first.right,
        nextColumnLeft: next.left,
      }
    })
    expect(Math.abs(sticky.headerTop - sticky.containerTop)).toBeLessThanOrEqual(2)
    expect(sticky.headerPosition).toBe('sticky')
    expect(sticky.headerBackground).not.toBe('rgba(0, 0, 0, 0)')
    expect(sticky.headerBorder).not.toBe('0px')
    console.log(`[Item 402 ${theme}] rows=${products.length} scrollHeight=${before.scrollHeight} clientHeight=${before.clientHeight} scrollWidth=${before.scrollWidth} clientWidth=${before.clientWidth} stickyDelta=${(sticky.headerTop - sticky.containerTop).toFixed(2)} scrollbarWidth=${before.scrollbarWidth} webkitScrollbarWidth=${before.webkitScrollbarWidth} scrollbarDisplay=${before.scrollbarDisplay}`)

    await scroller.evaluate((element) => { element.scrollLeft = 360 })
    await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBeGreaterThan(300)
    const columnGeometry = await scroller.evaluate((element) => {
      const frozen = element.querySelector<HTMLElement>('thead .ozon-sticky-status')!.getBoundingClientRect()
      const next = element.querySelector<HTMLElement>('tbody tr:first-child td:nth-child(4)')!.getBoundingClientRect()
      const pointX = Math.max(frozen.left + 12, next.left + 12)
      const pointY = next.top + next.height / 2
      const topElement = document.elementFromPoint(pointX, pointY)
      return {
        frozenLeft: frozen.left,
        frozenRight: frozen.right,
        nextLeft: next.left,
        nextRight: next.right,
        topElementIsFrozen: topElement?.closest('.ozon-sticky-status') !== null,
        frozenBackground: getComputedStyle(element.querySelector<HTMLElement>('tbody .ozon-sticky-status')!).backgroundColor,
      }
    })
    expect(columnGeometry.frozenRight).toBeGreaterThan(columnGeometry.frozenLeft)
    expect(columnGeometry.frozenBackground).not.toBe('rgba(0, 0, 0, 0)')
    if (columnGeometry.nextLeft < columnGeometry.frozenRight) expect(columnGeometry.topElementIsFrozen).toBe(true)

    await scroller.evaluate((element) => { element.scrollTop = 0 })
    const beforeWheel = await scroller.evaluate((element) => element.scrollTop)
    await page.mouse.move(900, 430)
    await page.mouse.wheel(0, 240)
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(beforeWheel)
    const horizontalScrollbar = page.getByRole('scrollbar', { name: '在线商品表格横向滚动' })
    const thumb = horizontalScrollbar.locator('.table-horizontal-scrollbar-thumb')
    const thumbBounds = await thumb.boundingBox()
    const trackBounds = await horizontalScrollbar.boundingBox()
    expect(thumbBounds).not.toBeNull()
    expect(trackBounds).not.toBeNull()
    await page.mouse.move(thumbBounds!.x + thumbBounds!.width / 2, thumbBounds!.y + thumbBounds!.height / 2)
    await page.mouse.down()
    await page.mouse.move(trackBounds!.x + trackBounds!.width - 8, thumbBounds!.y + thumbBounds!.height / 2, { steps: 5 })
    await page.mouse.up()
    await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBeGreaterThan(500)
    await scroller.evaluate((element) => { element.scrollLeft = 0; element.scrollTop = 300 })
    await page.evaluate(() => window.getSelection()?.removeAllRanges())

    await page.screenshot({ path: resolve(screenshots, `ozon-online-products-scroll-1440-${theme}.png`), animations: 'disabled' })
  }
})
