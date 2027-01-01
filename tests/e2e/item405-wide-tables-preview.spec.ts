import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-405-review-screenshots')
const syntheticOrders = Array.from({ length: 109 }, (_, index) => ({
  id: `synthetic-item405-order-${index + 1}`,
  postingNumber: `SYNTH-405-${String(index + 1).padStart(3, '0')}`,
  orderNumber: `SYNTH-405-EXT-${String(index + 1).padStart(3, '0')}`,
  rawStatus: 'awaiting_deliver', status: 'awaiting_deliver', amountMinor: 2498 + index,
  currency: 'RUB', observedAt: '2026-12-29T00:00:00Z',
  deliveryMethodName: 'Synthetic courier service', trackingNumber: `TRACK-SYNTH-405-${index + 1}`,
  warehouseName: 'Synthetic warehouse, North zone', tplProviderId: '405', tplProviderName: 'Synthetic carrier',
  inProcessAt: '2026-12-28T18:30:00Z', shipmentDate: '2026-12-29T18:30:00Z',
  items: [{ id: `synthetic-item405-line-${index + 1}`, offerId: `SYNTH-OFFER-${index + 1}`, ozonSku: `SYNTH-SKU-${index + 1}`, name: `Synthetic product ${index + 1}`, quantity: 2, price: '12.49', currencyCode: 'RUB' }],
}))
const syntheticProducts = Array.from({ length: 109 }, (_, index) => ({
  productId: `synthetic-item405-product-${index + 1}`,
  offerId: `SYN-405-${String(index + 1).padStart(3, '0')}`,
  name: `Item 405 合成商品 ${String(index + 1).padStart(3, '0')}`,
  status: 'on_sale', readyToSell: true, stock: index + 1, priceMinor: 1299 + index,
  currency: 'RUB', observedAt: '2026-12-29T00:00:00Z', createdAt: '2026-12-01T00:00:00Z',
}))

/** 仅注入合成桌面设置与列表响应，不访问真实 Ozon 门店或数据库。 */
async function setupPreview(page: Page, view: 'orders' | 'products') {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript(({ orders, products }) => {
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
      if (command === 'config_get_desktop_settings') return { stores: [{ id: 'synthetic-store-405', name: 'Item 405 合成门店', clientId: 'synthetic-client', clientSecretMasked: '****', environment: 'testing' }], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: 'synthetic' }
      if (command === 'ozon_orders_list') return { items: orders, total: (orders as unknown[]).length }
      if (command === 'ozon_order_status_counts') return { awaiting_deliver: (orders as unknown[]).length }
      if (command === 'ozon_order_detail') return (orders as Array<Record<string, unknown>>)[0]
      if (command === 'online_products_list') return { items: products, total: (products as unknown[]).length }
      if (command === 'sku_mappings_list' || command === 'master_data_skus' || command === 'keyword_translation_view') return { items: [] }
      if (command === 'ozon_sync_state') return { status: 'idle' }
      return {}
    } } } })
  }, { orders: syntheticOrders, products: syntheticProducts })
  await page.goto(`/?desktop=1#ozon-${view === 'orders' ? 'orders' : 'online-products'}`)
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.emulateMedia({ colorScheme: theme })
  await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), theme === 'dark')
  expect(await page.locator('html').evaluate((element) => element.classList.contains('dark'))).toBe(theme === 'dark')
}

test('Item 405 checks wide order geometry, custom scrollbars, frozen product headers and review screenshots', async ({ page }) => {
  await mkdir(screenshots, { recursive: true })

  for (const viewport of [{ width: 1440, height: 900 }, { width: 1728, height: 1000 }, { width: 1920, height: 1000 }]) {
    await page.setViewportSize(viewport)
    await setupPreview(page, 'orders')
    await setTheme(page, 'light')
    await expect(page.getByTestId('ozon-orders-workbench')).toBeVisible()
    await expect(page.locator('.ozon-order-row')).toHaveCount(109)
    const scroller = page.locator('[data-testid="ozon-orders-table-scroll"] [data-slot="table-container"]')
    const geometry = await scroller.evaluate((element) => {
      const table = element.querySelector('table')!
      const frame = element.closest('.ozon-orders-table-frame')!
      const widths = [...table.querySelectorAll<HTMLElement>('thead th')].map((cell) => cell.getBoundingClientRect().width)
      return { widths, tableWidth: table.getBoundingClientRect().width, tableRight: table.getBoundingClientRect().right, frameRight: frame.getBoundingClientRect().right, scrollerHeight: element.clientHeight, scrollHeight: element.scrollHeight }
    })
    expect(geometry.widths[0]).toBeCloseTo(170, 0)
    expect(geometry.widths[2]).toBeCloseTo(100, 0)
    expect(geometry.widths[3]).toBeCloseTo(85, 0)
    expect(geometry.widths[4]).toBeCloseTo(200, 0)
    expect(geometry.widths[5]).toBeCloseTo(160, 0)
    expect(geometry.widths[6]).toBeCloseTo(120, 0)
    expect(geometry.widths[1]).toBeGreaterThanOrEqual(260)
    expect(Math.abs(geometry.tableRight - geometry.frameRight)).toBeLessThanOrEqual(2)
    expect(geometry.scrollHeight).toBeGreaterThan(geometry.scrollerHeight)
    const orderVerticalTrack = page.getByRole('scrollbar', { name: '订单表格纵向滚动' })
    await expect(orderVerticalTrack).toBeVisible()
    expect((await orderVerticalTrack.boundingBox())!.width).toBe(7)
    const orderActions = await scroller.locator('tbody tr.ozon-order-row:first-child td:last-child button').evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().right))
    expect(orderActions).toHaveLength(2)
    expect(Math.max(...orderActions)).toBeLessThanOrEqual((await orderVerticalTrack.boundingBox())!.x)
    await expect(page.locator('.ozon-label-unavailable-note')).toHaveCount(0)
    const print = page.getByRole('button', { name: /暂不可用：Ozon 接口会创建标签生成任务/ }).first()
    await expect(print).toBeDisabled()
    await expect(print).toHaveAttribute('title', /只读下载接口尚未提供/)
    await scroller.getByRole('button', { name: '查看详情' }).first().click()
    const drawerPrint = page.getByRole('button', { name: /暂不可用：Ozon 接口会创建标签生成任务/ }).last()
    await expect(drawerPrint).toBeDisabled()
    await expect(drawerPrint).toHaveAttribute('title', /只读下载接口尚未提供/)
    await page.getByRole('button', { name: '关闭订单详情' }).click()
    await scroller.evaluate((element) => { element.scrollTop = 300 })
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(300)
    if (viewport.width === 1440 || viewport.width === 1728) {
      await page.screenshot({ path: resolve(screenshots, `orders-${viewport.width}-light.png`), animations: 'disabled' })
    }
    console.log(`[Item 405 orders ${viewport.width}] table=${geometry.tableWidth.toFixed(1)}px frameRightDelta=${(geometry.tableRight - geometry.frameRight).toFixed(1)}px columns=${geometry.widths.map((width) => width.toFixed(1)).join(',')}px`)
  }

  for (const viewport of [{ width: 1440, height: 900 }, { width: 1728, height: 1000 }]) {
    for (const theme of (viewport.width === 1440 ? ['light', 'dark'] as const : ['light'] as const)) {
      await page.setViewportSize(viewport)
      await setupPreview(page, 'products')
      await setTheme(page, theme)
      await expect(page.locator('.ozon-product-row')).toHaveCount(109)
      const root = page.locator('[data-testid="ozon-products-table-scroll"]')
      const scroller = root.locator('[data-slot="table-container"]')
      await scroller.evaluate((element) => { element.scrollTop = 0; element.scrollLeft = 0 })
      await expect(scroller).toHaveCount(1)
      const initial = await scroller.evaluate((element) => {
        const table = element.querySelector('table')!
        const frame = element.closest('.ozon-table-frame')!
        const sticky = [...table.querySelectorAll<HTMLElement>('thead .ozon-sticky-name, thead .ozon-sticky-code, thead .ozon-sticky-status')]
        const columns = [...table.querySelectorAll<HTMLElement>('thead th')]
        return {
          clientWidth: element.clientWidth, scrollWidth: element.scrollWidth, clientHeight: element.clientHeight, scrollHeight: element.scrollHeight,
          tableWidth: table.getBoundingClientRect().width, frameWidth: frame.getBoundingClientRect().width,
          frameRightDelta: table.getBoundingClientRect().right - frame.getBoundingClientRect().right,
          columnWidths: columns.map((cell) => cell.getBoundingClientRect().width), createdAtLeft: columns[10]!.getBoundingClientRect().left,
          nativeScrollbarWidth: getComputedStyle(element).scrollbarWidth,
          webkitScrollbarWidth: getComputedStyle(element, '::-webkit-scrollbar').width,
          stickyLeft: sticky.map((cell) => cell.getBoundingClientRect().left),
          stickyWidths: sticky.map((cell) => cell.getBoundingClientRect().width),
        }
      })
      expect(initial.scrollWidth).toBeGreaterThan(initial.clientWidth)
      expect(initial.scrollHeight).toBeGreaterThan(initial.clientHeight)
      expect(initial.nativeScrollbarWidth).toBe('none')
      expect(initial.webkitScrollbarWidth).toBe('0px')
      expect(initial.stickyLeft[1] - initial.stickyLeft[0]).toBeCloseTo(initial.stickyWidths[0], 0)
      expect(initial.stickyLeft[2] - initial.stickyLeft[1]).toBeCloseTo(initial.stickyWidths[1], 0)
      expect(initial.columnWidths).toEqual([280, 185, 84, 180, 240, 120, 80, 80, 100, 110, 127, 120])
      const vertical = page.getByRole('scrollbar', { name: '在线商品表格纵向滚动' })
      await expect(vertical).toBeVisible()
      expect((await vertical.boundingBox())!.width).toBe(7)
      const horizontal = page.getByRole('scrollbar', { name: '在线商品表格横向滚动' })
      await expect(horizontal).toBeVisible()
      expect((await horizontal.boundingBox())!.height).toBe(7)
      await scroller.evaluate((element) => { element.scrollTop = 300 })
      await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(300)
      const stickyDelta = await scroller.evaluate((element) => element.querySelector('thead th')!.getBoundingClientRect().top - element.getBoundingClientRect().top)
      expect(Math.abs(stickyDelta)).toBeLessThanOrEqual(2)
      const trackBounds = await vertical.boundingBox()
      expect(trackBounds).not.toBeNull()
      const beforeDrag = await scroller.evaluate((element) => element.scrollTop)
      await page.mouse.move(trackBounds!.x + 3.5, trackBounds!.y + 15)
      await page.mouse.down()
      await page.mouse.move(trackBounds!.x + 3.5, trackBounds!.y + trackBounds!.height - 15, { steps: 5 })
      await page.mouse.up()
      await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(beforeDrag)

      // 横滚及斜向滚动后，冻结表头仍须位于正文冻结格和普通表头之上。
      await scroller.evaluate((element) => { element.scrollTop = 0; element.scrollLeft = 0 })
      const sampleFrozenHeaders = async () => scroller.evaluate((element) => {
        const headers = [...element.querySelectorAll<HTMLElement>('thead .ozon-sticky-name, thead .ozon-sticky-code, thead .ozon-sticky-status')]
        return headers.map((header) => {
          const rect = header.getBoundingClientRect()
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)?.closest('th')
          return { text: hit?.textContent?.trim().replace(/\s+/g, ' '), left: rect.left, own: header.textContent?.trim(), width: rect.width, position: getComputedStyle(header).position, z: getComputedStyle(header).zIndex, hitZ: hit ? getComputedStyle(hit).zIndex : null }
        })
      })
      const expectedHeaderTexts = ['商品名称', '商品编码', '商品状态']
      const initialHits = await sampleFrozenHeaders()
      expect(initialHits.map((hit) => hit.text)).toEqual(expectedHeaderTexts)
      await scroller.evaluate((element) => { element.scrollLeft = 200 })
      await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBe(200)
      const createdAtLeftAfterHorizontalScroll = await scroller.locator('thead th:nth-child(11)').evaluate((cell) => cell.getBoundingClientRect().left)
      expect(createdAtLeftAfterHorizontalScroll).toBeCloseTo(initial.createdAtLeft - 200, 0)
      const horizontalHits = await sampleFrozenHeaders()
      expect(horizontalHits.map((hit) => hit.text)).toEqual(expectedHeaderTexts)
      expect(horizontalHits.map((hit) => hit.left)).toEqual(initialHits.map((hit) => hit.left))
      await scroller.evaluate((element) => { element.scrollTop = 200 })
      await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(200)
      const diagonalHits = await sampleFrozenHeaders()
      expect(diagonalHits.map((hit) => hit.text)).toEqual(expectedHeaderTexts)
      expect(diagonalHits.map((hit) => hit.left)).toEqual(initialHits.map((hit) => hit.left))
      await scroller.evaluate((element) => { element.scrollLeft = element.scrollWidth - element.clientWidth })
      const actionRights = await scroller.locator('tbody tr.ozon-product-row:last-child td:last-child button').evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().right))
      expect(actionRights.length).toBeGreaterThan(0)
      expect(Math.max(...actionRights)).toBeLessThanOrEqual((await vertical.boundingBox())!.x)
      console.log(`[Item 405 products ${viewport.width} ${theme}] table=${initial.tableWidth.toFixed(1)}px frame=${initial.frameWidth.toFixed(1)}px frameRightDelta=${initial.frameRightDelta.toFixed(1)}px scroll=${initial.scrollWidth}x${initial.scrollHeight}/${initial.clientWidth}x${initial.clientHeight} columns=${initial.stickyWidths.map((width) => width.toFixed(1)).join(',')}px native=${initial.nativeScrollbarWidth}/${initial.webkitScrollbarWidth} track=7px stickyDelta=${stickyDelta.toFixed(1)}px hits=${diagonalHits.map((hit) => hit.text).join('|')}`)

      if (viewport.width === 1440) {
        await scroller.evaluate((element) => { element.scrollTop = 320; element.scrollLeft = 0 })
        await page.screenshot({ path: resolve(screenshots, `products-1440-${theme}.png`), animations: 'disabled' })
        if (theme === 'light') {
          await scroller.evaluate((element) => { element.scrollLeft = 200; element.scrollTop = 200 })
          await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBe(200)
          await page.screenshot({ path: resolve(screenshots, 'products-scrolled-right-1440-light.png'), animations: 'disabled' })
        }
      } else {
        await scroller.evaluate((element) => { element.scrollTop = 320; element.scrollLeft = 0 })
        await page.screenshot({ path: resolve(screenshots, 'products-1728-light.png'), animations: 'disabled' })
      }
    }
  }
})
