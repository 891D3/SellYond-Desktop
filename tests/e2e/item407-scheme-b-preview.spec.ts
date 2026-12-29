import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-407-review-screenshots')
const productRows = Array.from({ length: 150 }, (_, index) => ({
  productId: `synthetic-407-product-${index + 1}`, offerId: `SYN-407-${String(index + 1).padStart(3, '0')}`,
  name: `Item407 合成商品 ${index + 1}`, status: 'on_sale', readyToSell: true, stock: index + 1,
  priceMinor: 1299 + index, currency: 'RUB', observedAt: '2026-12-29T00:00:00Z', createdAt: '2026-12-01T00:00:00Z',
}))
const orderRows = Array.from({ length: 150 }, (_, index) => ({
  id: `synthetic-407-order-${index + 1}`, postingNumber: `SYN-407-${String(index + 1).padStart(3, '0')}`,
  orderNumber: `SYN-407-EXT-${index + 1}`, fulfillmentScheme: 'fbs', fulfillmentSubtype: 'ozon', deliveryMethod: 'Synthetic courier',
  trackingNumber: `TRACK-407-${index + 1}`, destinationCity: 'Synthetic City', warehouseName: 'Synthetic Warehouse',
  rawStatus: 'awaiting_deliver', rawSubstatus: null, normalizedStatus: 'awaiting_deliver', observedAt: '2026-12-29T00:00:00Z',
  shipmentDate: '2026-12-30T00:00:00Z', inProcessAt: '2026-12-29T00:00:00Z', currencyCode: 'RUB', productsAmount: '12.49',
  productsAmounts: [], items: [{ id: `synthetic-407-line-${index + 1}`, offerId: `SYN-OFFER-${index + 1}`, ozonSku: `SYN-SKU-${index + 1}`, name: `Synthetic item ${index + 1}`, quantity: 1, price: '12.49', currencyCode: 'RUB' }],
  requirements: null, barcodes: null, availableActions: [], cancellationStage: null, cancelReasonId: null,
  cancellationInitiator: 'unknown', affectCancellationRating: null, wasRegressed: false,
}))
const procurementRows = Array.from({ length: 150 }, (_, index) => ({
  id: `synthetic-407-procurement-${index + 1}`, orderCode: `PO202612-${String(index + 1).padStart(6, '0')}`,
  orderNumber: `SYN-407-PO-${index + 1}`, supplierName: `Item407 合成供应商 ${index + 1}`, currency: 'CNY', totalAmountMinor: 1299,
  partialRefundSuspected: false, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  sourceOrderStatus: '等待卖家发货', orderStatus: 'open', orderedAt: '2026-12-01T00:00:00Z', paidAt: null,
  goodsTotalMinor: 1299, shippingFeeMinor: 0, sellerAdjustmentMinor: 0,
  lines: [{ id: `synthetic-407-procurement-line-${index + 1}`, lineNumber: 1, skuId: null, purpose: 'unclassified', productName: `Item407 合成采购商品 ${index + 1}`, quantity: 1, unitAmountMinor: 1299, sourceLineMissing: false, externalLineId: `SYN-407-EXT-${index + 1}`, externalProductId: `SYN-407-P-${index + 1}`, externalSkuId: `SYN-407-S-${index + 1}`, specText: '合成规格', supplierSkuCode: `SYN-407-SKU-${index + 1}`, model: null, unitCode: '件', unitPriceMinor: 1299, lineGoodsAmountRawMinor: 1299, lineGoodsAmountNetMinor: 1299, shippingFeeMinor: 0 }],
}))
const supplierRows = Array.from({ length: 30 }, (_, index) => ({
  id: `synthetic-407-supplier-${index + 1}`, supplier_code: `SYN-407-SUP-${String(index + 1).padStart(3, '0')}`,
  name: `Item407 合成供应商 ${index + 1}`, status: 'active', source_platform: 'synthetic', source_url: null,
  invoice_tax_rate_percent: '0', lead_time_min_days: 2, lead_time_max_days: 5, linked_products: [],
  linked_product_count: 0, linked_sku_count: 0, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  last_actor_type: 'system', last_actor_name: null,
}))

/** 用合成桌面 IPC 数据驱动正式 React 组件，不访问本机数据库或真实门店。 */
async function setup(page: Page, route: string, count: number, theme: 'light' | 'dark', viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport)
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme })
  await page.addInitScript(({ count: rowCount, products, orders, procurement }) => {
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
      if (command === 'config_get_desktop_settings') return { stores: [{ id: 'synthetic-store-407', name: 'Item407 合成门店', clientId: 'synthetic-client', clientSecretMasked: '****', environment: 'testing' }], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: 'synthetic' }
      if (command === 'mcp_get_status') return { enabled: false, bindHost: '127.0.0.1', port: 17890, tokenConfigured: false }
      if (command === 'procurement_documents_list' || command === 'procurement_purpose_queue') return { items: procurement.slice(0, rowCount) }
      if (command === 'online_products_list') return { items: products.slice(0, rowCount) }
      if (command === 'ozon_orders_list') return { items: orders.slice(0, rowCount), total: rowCount }
      if (command === 'ozon_order_status_counts') return { awaiting_deliver: rowCount, total: rowCount }
      if (command === 'sku_mappings_list' || command === 'master_data_skus' || command.startsWith('keyword_')) return { items: [] }
      if (command === 'products_list') return { products: [] }
      if (command === 'suppliers_list') return { items: [] }
      if (command === 'ozon_sync_state') return { status: 'idle' }
      return {}
    } } } })
  }, { count, products: productRows, orders: orderRows, procurement: procurementRows })
  await page.goto(`/?desktop=1&schemeB=${route}-${count}-${theme}-${viewport.width}#${route}`)
  await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), theme === 'dark')
  expect(await page.locator('html').evaluate((element) => element.classList.contains('dark'))).toBe(theme === 'dark')
  if (theme === 'dark') {
    const backgrounds = await page.evaluate(() => {
      const root = document.documentElement
      const dark = getComputedStyle(root).getPropertyValue('--background').trim()
      root.classList.remove('dark')
      const light = getComputedStyle(root).getPropertyValue('--background').trim()
      root.classList.add('dark')
      return { dark, light }
    })
    expect(backgrounds.dark).not.toBe(backgrounds.light)
  }
}

function pageSelectors(route: string) {
  if (route === 'procurement-orders') return { frame: '[data-testid="procurement-orders-table-frame"]', scroller: '[data-testid="procurement-orders-table-scroll"] [data-slot="table-container"]', rows: '[data-testid="procurement-order-line"]', header: '[data-testid="procurement-orders-table-sticky-header"]', pager: '.procurement-pagination-bar', rail: '采购单据表格横向滚动' }
  if (route === 'ozon-online-products') return { frame: '.ozon-table-frame', scroller: '[data-testid="ozon-products-table-scroll"] [data-slot="table-container"]', rows: '.ozon-product-row', header: '[data-testid="ozon-products-sticky-header"]', pager: '[data-slot="pagination-bar"]', rail: '在线商品表格横向滚动' }
  return { frame: '.ozon-orders-table-frame', scroller: '[data-testid="ozon-orders-table-scroll"] [data-slot="table-container"]', rows: '.ozon-order-row', header: '[data-testid="ozon-orders-sticky-header"]', pager: '[data-slot="pagination-bar"]', rail: '订单表格横向滚动' }
}

async function dragHorizontal(page: Page, rail: Locator, scroller: Locator, header: Locator) {
  const before = await scroller.evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth, x: element.scrollLeft }))
  if (before.scroll <= before.client + 1) return before
  const box = await rail.boundingBox()
  const thumb = await rail.locator('.sticky-table-horizontal-thumb').boundingBox()
  expect(box).not.toBeNull()
  expect(thumb).not.toBeNull()
  await page.mouse.move(thumb!.x + thumb!.width / 2, thumb!.y + thumb!.height / 2)
  await page.mouse.down()
  await page.mouse.move(box!.x + box!.width - 3, box!.y + box!.height / 2, { steps: 6 })
  await page.mouse.up()
  await expect.poll(() => rail.evaluate((element) => (element as HTMLElement).scrollLeft)).toBeGreaterThan(before.x)
  await rail.focus()
  await page.keyboard.press('Home')
  const tableBox = await header.boundingBox()
  const viewport = page.viewportSize()!
  const wheelY = Math.max(1, Math.min(viewport.height - 1, tableBox!.y + tableBox!.height / 2))
  await page.mouse.move(tableBox!.x + Math.min(tableBox!.width / 2, viewport.width - tableBox!.x - 1), wheelY)
  await page.mouse.wheel(120, 0)
  await expect.poll(() => rail.evaluate((element) => (element as HTMLElement).scrollLeft)).toBeGreaterThan(0)
  await rail.focus()
  await page.keyboard.press('Home')
  await page.keyboard.down('Shift')
  await page.mouse.wheel(0, 80)
  await page.keyboard.up('Shift')
  await expect.poll(() => rail.evaluate((element) => (element as HTMLElement).scrollLeft)).toBeGreaterThan(0)
  await page.keyboard.press('End')
  await expect.poll(() => rail.evaluate((element) => (element as HTMLElement).scrollLeft)).toBeGreaterThan(0)
  return before
}

test('Item 407 scheme B keeps one main vertical scroller, sticky headers/pagers and one synced proxy track', async ({ page }) => {
  await mkdir(screenshots, { recursive: true })
  for (const viewport of [{ width: 1024, height: 900 }, { width: 1280, height: 900 }, { width: 1440, height: 900 }, { width: 1728, height: 1000 }]) {
    for (const route of ['procurement-orders', 'ozon-online-products', 'ozon-orders']) {
      for (const color of ['light', 'dark'] as const) {
        await setup(page, route, 150, color, viewport)
        const selectors = pageSelectors(route)
        const mainScroll = page.getByTestId('main-content-scroll')
        await expect(page.locator(selectors.rows)).toHaveCount(150)
        const shell = await page.evaluate(() => ({ top: document.querySelector('.topbar')!.getBoundingClientRect().toJSON(), tabs: document.querySelector('.page-tabs-list')!.getBoundingClientRect().toJSON(), main: document.querySelector('.page-content-scroll')!.getBoundingClientRect().toJSON(), bodyOverflow: document.documentElement.scrollHeight - innerHeight }))
        expect(shell.top.top).toBe(0)
        expect(shell.tabs.top).toBeCloseTo(56, 0)
        expect(shell.bodyOverflow).toBeLessThanOrEqual(1)
        const beforeTop = shell.top.top; const beforeTabs = shell.tabs.top
        const mainBounds = await mainScroll.boundingBox()
        await page.mouse.move(mainBounds!.x + mainBounds!.width - 24, mainBounds!.y + mainBounds!.height / 2)
        await page.mouse.wheel(0, 600)
        await expect.poll(() => mainScroll.evaluate((element) => element.scrollTop)).toBeGreaterThanOrEqual(600)
        const afterScroll = await page.evaluate(() => ({ top: document.querySelector('.topbar')!.getBoundingClientRect().top, tabs: document.querySelector('.page-tabs-list')!.getBoundingClientRect().top, main: document.querySelector('.page-content-scroll')!.getBoundingClientRect().top, vertical: [...document.querySelectorAll<HTMLElement>('*')].filter((element) => ['auto', 'scroll'].includes(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight + 1).map((element) => element.className || element.tagName) }))
        expect(afterScroll.top).toBe(beforeTop)
        expect(afterScroll.tabs).toBe(beforeTabs)
        expect(afterScroll.vertical).toEqual(['page-content-scroll'])
        const mainScrollbarStyle = await mainScroll.evaluate((element) => ({ width: getComputedStyle(element, '::-webkit-scrollbar').width, buttons: getComputedStyle(element, '::-webkit-scrollbar-button').display, trackRadius: getComputedStyle(element, '::-webkit-scrollbar-track').borderRadius }))
        expect(mainScrollbarStyle.width).toBe('8px'); expect(mainScrollbarStyle.buttons).toBe('none'); expect(mainScrollbarStyle.trackRadius).toBe('0px')
        const header = page.locator(selectors.header)
        const pager = page.locator(selectors.pager).last()
        const rail = page.getByRole('scrollbar', { name: selectors.rail }).last()
        const scroller = page.locator(selectors.scroller).first()
        const rangeBefore = await scroller.evaluate((element) => element.scrollWidth - element.clientWidth)
        if (rangeBefore > 1) await expect(rail).toBeVisible()
        else await expect(rail).toBeHidden()
        const headerBox = await header.boundingBox(); const theadBox = await header.locator('thead').boundingBox(); const tabsBox = await page.locator('.page-tabs-list').boundingBox(); const mainBox = await mainScroll.boundingBox(); const pagerBox = await pager.boundingBox(); const railBox = rangeBefore > 1 ? await rail.boundingBox() : null
        expect(headerBox).not.toBeNull(); expect(theadBox).not.toBeNull(); expect(tabsBox).not.toBeNull(); expect(mainBox).not.toBeNull(); expect(pagerBox).not.toBeNull()
        const pagerBottomGap = viewport.height - (pagerBox!.y + pagerBox!.height)
        const tabsBottomGap = theadBox!.y - (tabsBox!.y + tabsBox!.height)
        const railPagerGap = railBox ? pagerBox!.y - (railBox.y + railBox.height) : null
        console.log(`[Scheme B ${route} ${viewport.width} ${color}] scroll=${await mainScroll.evaluate((element) => element.scrollTop)} topbarDrift=${afterScroll.top - beforeTop}px tabsDrift=${afterScroll.tabs - beforeTabs}px theadToTabsBottom=${tabsBottomGap}px pagerBottomGap=${pagerBottomGap}px railToPager=${railPagerGap}px`)
        expect(Math.abs(headerBox!.y - theadBox!.y)).toBeLessThanOrEqual(1)
        expect(Math.abs(tabsBottomGap)).toBeLessThanOrEqual(2)
        const firstHeaderHit = await header.locator('th:first-child').evaluate((element) => { const rect = element.getBoundingClientRect(); const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2); return Boolean(hit?.closest('thead') && hit.closest('thead') === element.closest('thead')) })
        expect(firstHeaderHit).toBe(true)
        expect(pagerBox!.y + pagerBox!.height).toBeLessThanOrEqual(viewport.height + 1)
        expect(await pager.evaluate((element) => getComputedStyle(element).borderRadius)).toContain('9px')
        if (rangeBefore > 1) {
          expect(railBox).not.toBeNull()
          expect(Math.abs(railBox!.y + railBox!.height - pagerBox!.y)).toBeLessThanOrEqual(1)
          const track = await rail.evaluate((element) => ({ height: element.getBoundingClientRect().height, trackToken: getComputedStyle(element).getPropertyValue('--app-scrollbar-track-color'), thumbToken: getComputedStyle(element).getPropertyValue('--app-scrollbar-thumb-color'), hoverToken: getComputedStyle(element).getPropertyValue('--app-scrollbar-thumb-hover-color'), scrollbarWidth: getComputedStyle(element).scrollbarWidth, thumbHeight: element.querySelector<HTMLElement>('.sticky-table-horizontal-thumb')!.getBoundingClientRect().height, thumbRadius: getComputedStyle(element.querySelector<HTMLElement>('.sticky-table-horizontal-thumb')!).borderRadius, trackRadius: getComputedStyle(element).borderRadius, buttons: getComputedStyle(element, '::-webkit-scrollbar-button').display, nativeDisplay: getComputedStyle(element, '::-webkit-scrollbar').display }))
          expect(track.height).toBe(8); expect(track.trackToken).toContain('72%'); expect(track.thumbToken).toContain('52%'); expect(track.hoverToken).toContain('68%'); expect(track.scrollbarWidth).toBe('none')
          expect(track.thumbHeight).toBe(8); expect(track.thumbRadius).toBe('9999px'); expect(track.trackRadius).toBe('0px')
          expect(track.nativeDisplay).toBe('none')
          const thumb = rail.locator('.sticky-table-horizontal-thumb')
          const thumbBox = await thumb.boundingBox()
          const beforeHover = await thumb.evaluate((element) => getComputedStyle(element).backgroundColor)
          await page.mouse.move(thumbBox!.x + thumbBox!.width / 2, thumbBox!.y + thumbBox!.height / 2)
          const duringHover = await thumb.evaluate((element) => getComputedStyle(element).backgroundColor)
          expect(duringHover).not.toBe(beforeHover)
          await dragHorizontal(page, rail, scroller, header)
        }
        if (route === 'procurement-orders' && [1024, 1280, 1440].includes(viewport.width)) {
          expect(rangeBefore).toBeGreaterThan(1)
          const frozen = await page.evaluate(() => {
            const head = document.querySelector<HTMLElement>('.procurement-orders-table-sticky-header')!
            const body = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-scroll"]')!
            return [...head.querySelectorAll<HTMLElement>('th')].filter((cell) => getComputedStyle(cell).position === 'sticky' && getComputedStyle(cell).left !== 'auto').map((cell) => {
              const rect = cell.getBoundingClientRect()
              const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
              const bodyCell = body.querySelector<HTMLElement>('tbody tr:first-child td:first-child')!
              return { text: cell.textContent?.trim(), own: hit?.closest('th') === cell, rect: rect.toJSON(), hit: hit?.outerHTML.slice(0, 180), z: getComputedStyle(cell).zIndex, headOffset: getComputedStyle(cell).getPropertyValue('--table-horizontal-offset').trim(), bodyOffset: getComputedStyle(bodyCell).getPropertyValue('--table-horizontal-offset').trim(), headTransform: cell.closest('table')?.style.transform, bodyTransform: bodyCell.closest('table')?.style.transform }
            })
          })
          console.log(`[Procurement frozen checkbox ${viewport.width} ${color}] ${JSON.stringify(frozen)}`)
          expect(frozen.length).toBeGreaterThan(0)
          expect(frozen.every((cell) => cell.own)).toBe(true)
          expect(frozen.every((cell) => cell.headOffset === cell.bodyOffset && cell.headTransform === cell.bodyTransform)).toBe(true)
        }
        const tableMeasure = await scroller.evaluate((element) => {
          const table = element.querySelector('table')!
          const rowCells = [...table.querySelectorAll<HTMLElement>('tbody tr:first-child td')]
          return { tableWidth: table.getBoundingClientRect().width, viewport: element.clientWidth, scrollWidth: element.scrollWidth, body: rowCells.map((cell) => cell.getBoundingClientRect().left) }
        })
        const headerCells = await header.locator('th').evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().left))
        const operationGap = await page.evaluate((headerSelector) => {
          const header = document.querySelector<HTMLElement>(headerSelector)!
          const walker = document.createTreeWalker(header, NodeFilter.SHOW_TEXT)
          let right = -Infinity
          while (walker.nextNode()) {
            const node = walker.currentNode
            if (!node.textContent?.trim()) continue
            const range = document.createRange(); range.selectNodeContents(node)
            for (const rect of range.getClientRects()) right = Math.max(right, rect.right)
          }
          const main = document.querySelector<HTMLElement>('.page-content-scroll')!
          return { gap: main.getBoundingClientRect().left + main.clientWidth - right, mainClientRight: main.getBoundingClientRect().left + main.clientWidth }
        }, `${selectors.header} th:last-child`)
        expect(operationGap.gap).toBeGreaterThanOrEqual(10)
        const edgePadding = await page.evaluate(({ headerSelector, scrollerSelector }) => {
          const headerCell = document.querySelector<HTMLElement>(`${headerSelector} th:last-child`)!
          const bodyCell = document.querySelector<HTMLElement>(`${scrollerSelector} tbody tr:last-child td:last-child`)
          return { header: Number.parseFloat(getComputedStyle(headerCell).paddingRight), body: bodyCell ? Number.parseFloat(getComputedStyle(bodyCell).paddingRight) : 0 }
        }, { headerSelector: selectors.header, scrollerSelector: selectors.scroller })
        expect(edgePadding.header).toBeGreaterThanOrEqual(16)
        expect(edgePadding.body).toBeGreaterThanOrEqual(16)
        if (route !== 'procurement-orders') {
          const maxButtonRight = await scroller.locator('tbody tr:first-child td:last-child button').evaluateAll((buttons) => Math.max(...buttons.map((button) => button.getBoundingClientRect().right)))
          expect(maxButtonRight).toBeLessThanOrEqual(operationGap.mainClientRight)
        }
        console.log(`[Geometry ${route} ${viewport.width} ${color}] terminalTextGap=${operationGap.gap.toFixed(1)}px rightPadding=${edgePadding.header}/${edgePadding.body}px`)
        if (route === 'ozon-online-products') {
          expect(tableMeasure.tableWidth).toBeGreaterThanOrEqual(tableMeasure.viewport)
          if (tableMeasure.scrollWidth > tableMeasure.viewport) {
            for (let index = 0; index < 3; index++) expect(Math.abs(headerCells[index]! - tableMeasure.body[index]!)).toBeLessThanOrEqual(2)
            const hit = await page.evaluate(() => { const header = document.querySelector<HTMLElement>('.ozon-products-table-sticky-header th:first-child')!; const rect = header.getBoundingClientRect(); const point = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2); return { ok: point?.closest('th') === header, header: rect.toJSON(), hit: point?.outerHTML.slice(0, 160), transform: header.closest('table')?.style.transform, offset: getComputedStyle(header).getPropertyValue('--table-horizontal-offset') } })
            console.log(`[Frozen hit ${route} ${viewport.width} ${color}] ${JSON.stringify(hit)}`)
            expect(hit.ok).toBe(true)
          }
        }
        if (route === 'ozon-orders' && tableMeasure.scrollWidth > tableMeasure.viewport) {
          for (let index = 0; index < 2; index++) expect(Math.abs(headerCells[index]! - tableMeasure.body[index]!)).toBeLessThanOrEqual(2)
          const hit = await page.evaluate(() => { const header = document.querySelector<HTMLElement>('.ozon-orders-table-sticky-header th:first-child')!; const rect = header.getBoundingClientRect(); return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest('th') === header })
          expect(hit).toBe(true)
        }
        await page.screenshot({ path: resolve(screenshots, `scheme-b-${route}-${viewport.width}-${color}-scroll600.png`), animations: 'disabled' })
        if (viewport.width === 1024) {
          await page.mouse.move(mainBounds!.x + mainBounds!.width - 24, mainBounds!.y + mainBounds!.height / 2)
          await page.mouse.wheel(0, 900)
          await expect.poll(() => mainScroll.evaluate((element) => element.scrollTop)).toBeGreaterThanOrEqual(1200)
          const deepHeader = await header.boundingBox(); const deepThead = await header.locator('thead').boundingBox(); const deepTabs = await page.locator('.page-tabs-list').boundingBox(); const deepPager = await pager.boundingBox(); const deepRail = rangeBefore > 1 ? await rail.boundingBox() : null
          expect(deepHeader).not.toBeNull(); expect(deepThead).not.toBeNull(); expect(deepTabs).not.toBeNull(); expect(deepPager).not.toBeNull(); expect(Math.abs(deepHeader!.y - deepThead!.y)).toBeLessThanOrEqual(1)
          expect(Math.abs(deepThead!.y - (deepTabs!.y + deepTabs!.height))).toBeLessThanOrEqual(2)
          const deepHeaderHit = await header.locator('th:first-child').evaluate((element) => { const rect = element.getBoundingClientRect(); const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2); return Boolean(hit?.closest('thead') && hit.closest('thead') === element.closest('thead')) })
          expect(deepHeaderHit).toBe(true)
          if (deepRail) expect(Math.abs(deepRail.y + deepRail.height - deepPager!.y)).toBeLessThanOrEqual(1)
          expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(1)
          await page.screenshot({ path: resolve(screenshots, `scheme-b-${route}-1024-${color}-scroll1200.png`), animations: 'disabled' })
        }
      }
    }
  }
  for (const route of ['procurement-orders', 'ozon-online-products', 'ozon-orders']) {
    for (const color of ['light', 'dark'] as const) {
      await setup(page, route, 4, color, { width: 1440, height: 900 })
      await expect(page.locator(pageSelectors(route).rows)).toHaveCount(4)
      const footer = page.locator(pageSelectors(route).pager).last()
      const table = page.locator(pageSelectors(route).scroller).locator('table')
      const border = await table.evaluate((element) => { const row = element.querySelector('tbody tr:last-child')!; const cell = row.querySelector('td:last-child')!; return { width: getComputedStyle(cell).borderBottomWidth, color: getComputedStyle(cell).borderBottomColor, pagerTop: getComputedStyle(document.querySelector('[data-short-list="true"] [data-slot="pagination-bar"]')!).borderTopWidth } })
      expect(border.width).toBe('1px')
      expect(border.pagerTop).toBe('0px')
      const lastRowBox = await page.locator(pageSelectors(route).rows).last().boundingBox(); const pagerBox = await footer.boundingBox()
      expect(lastRowBox).not.toBeNull(); expect(pagerBox).not.toBeNull(); expect(pagerBox!.y).toBeGreaterThanOrEqual(lastRowBox!.y + lastRowBox!.height - 1)
      await page.screenshot({ path: resolve(screenshots, `scheme-b-${route}-1440-${color}-short.png`), animations: 'disabled' })
    }
  }
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1728, height: 1000 }]) {
    for (const color of ['light', 'dark'] as const) {
      await setup(page, 'procurement-orders', 30, color, viewport)
      await page.getByTestId('procurement-actions').getByRole('button', { name: /1688订单导入/ }).click()
      await expect(page.getByTestId('procurement-purpose-queue')).toBeVisible()
      await page.getByRole('button', { name: '导入1688', exact: true }).click()
      await expect(page.getByTestId('procurement-import-workbench')).toBeVisible()
      const back = page.getByRole('button', { name: '返回待判定清单' })
      const close = page.getByRole('button', { name: '关闭 1688 订单导入与用途清单' })
      const backBox = await back.boundingBox(); const closeBox = await close.boundingBox(); const headerBox = await page.locator('[data-testid="procurement-import-workbench"] [data-slot="dialog-header"]').boundingBox()
      expect(backBox).not.toBeNull(); expect(closeBox).not.toBeNull(); expect(headerBox).not.toBeNull()
      expect(backBox!.x + backBox!.width).toBeLessThanOrEqual(closeBox!.x - 12)
      const centerDelta = Math.abs((backBox!.y + backBox!.height / 2) - (headerBox!.y + headerBox!.height / 2))
      expect(centerDelta).toBeLessThanOrEqual(3)
      console.log(`[Import header ${viewport.width} ${color}] buttonGap=${(closeBox!.x - (backBox!.x + backBox!.width)).toFixed(1)}px centerDelta=${centerDelta.toFixed(1)}px`)
      await page.screenshot({ path: resolve(screenshots, `scheme-b-procurement-import-header-${viewport.width}-${color}.png`), animations: 'disabled' })
    }
  }
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1728, height: 1000 }, { width: 2048, height: 1080 }]) {
    await setup(page, 'ozon-online-products', 150, 'light', viewport)
    await expect(page.locator('.ozon-product-row')).toHaveCount(150)
    const frame = page.locator('.ozon-table-frame')
    const header = page.getByTestId('ozon-products-sticky-header')
    const tableScroller = page.locator('[data-testid="ozon-products-table-scroll"] [data-slot="table-container"]')
    const rail = page.getByRole('scrollbar', { name: '在线商品表格横向滚动' })
    const measure = await page.evaluate(() => {
      const frame = document.querySelector<HTMLElement>('.ozon-table-frame')!
      const table = document.querySelector<HTMLElement>('.ozon-products-table-body-scroll table')!
      const container = document.querySelector<HTMLElement>('[data-testid="ozon-products-table-scroll"] [data-slot="table-container"]')!
      return { frameWidth: frame.clientWidth, tableWidth: table.getBoundingClientRect().width, scrollWidth: container.scrollWidth, clientWidth: container.clientWidth }
    })
    expect(measure.tableWidth).toBeGreaterThanOrEqual(measure.frameWidth)
    if (viewport.width <= 1728) {
      expect(measure.scrollWidth).toBeGreaterThan(measure.clientWidth + 1)
      await expect(rail).toBeVisible()
      await dragHorizontal(page, rail, tableScroller, header)
    } else {
      expect(measure.scrollWidth).toBeLessThanOrEqual(measure.clientWidth + 1)
      await expect(rail).toBeHidden()
    }
    console.log(`[Online product width ${viewport.width}] frame=${measure.frameWidth}px table=${measure.tableWidth}px overflow=${measure.scrollWidth - measure.clientWidth}px proxy=${viewport.width <= 1728}`)
  }
})

test('Item 407 scheme B keeps supplier sticky header on the workspace tab edge', async ({ page }) => {
  for (const color of ['light', 'dark'] as const) {
    await setup(page, 'suppliers', 30, color, { width: 1440, height: 900 })
    await expect(page.getByTestId('supplier-sticky-header')).toBeVisible({ timeout: 15_000 })
    const syntheticRowCount = await page.evaluate((rows) => {
      const tables = document.querySelectorAll<HTMLTableElement>('table.prototype-supplier-table')
      const body = tables.item(tables.length - 1)?.querySelector<HTMLElement>('tbody')
      if (!body) return 0
      body.replaceChildren()
      for (const supplier of rows) {
        const row = document.createElement('tr')
        row.className = 'prototype-supplier-row'
        for (const value of [supplier.supplier_code, supplier.name, '合成商品 / SKU', '0%', '2–5 天', '正常', '合成测试']) {
          const cell = document.createElement('td')
          cell.textContent = value
          row.append(cell)
        }
        body.append(row)
      }
      const frame = document.querySelector<HTMLElement>('.prototype-supplier-table-frame')!
      const spacer = document.createElement('div')
      spacer.setAttribute('aria-hidden', 'true')
      spacer.style.height = '1200px'
      frame.append(spacer)
      return body.querySelectorAll('tr').length
    }, supplierRows)
    expect(syntheticRowCount).toBe(30)
    const main = page.getByTestId('main-content-scroll')
    const mainBox = await main.boundingBox()
    console.log(`[Supplier scroll geometry ${color}] ${JSON.stringify(await main.evaluate((element) => ({ scrollHeight: element.scrollHeight, clientHeight: element.clientHeight })))} rows=${syntheticRowCount}`)
    await page.mouse.move(mainBox!.x + mainBox!.width / 2, mainBox!.y + mainBox!.height / 2)
    await page.mouse.wheel(0, 600)
    await expect.poll(() => main.evaluate((element) => element.scrollTop)).toBeGreaterThanOrEqual(600)
    const tabs = await page.locator('.page-tabs-list').boundingBox()
    const header = page.getByTestId('supplier-sticky-header')
    const thead = await header.locator('thead').boundingBox()
    expect(tabs).not.toBeNull(); expect(thead).not.toBeNull()
    expect(Math.abs(thead!.y - (tabs!.y + tabs!.height))).toBeLessThanOrEqual(2)
    const hit = await header.locator('th:first-child').evaluate((cell) => { const rect = cell.getBoundingClientRect(); return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest('thead') === cell.closest('thead') })
    expect(hit).toBe(true)
    console.log(`[Supplier sticky ${color}] theadToTabs=${(thead!.y - tabs!.y - tabs!.height).toFixed(1)}px`)
  }
})
