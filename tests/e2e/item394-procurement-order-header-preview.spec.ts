import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-394-review-screenshots')

function syntheticOrders() {
  const excelSerial = (Date.UTC(2026, 10, 3, 11, 30) - Date.UTC(1899, 11, 30)) / 86_400_000
  return Array.from({ length: 18 }, (_, index) => {
    const orderNumber = `EXT-SYNTH-${String(index + 1).padStart(3, '0')}`
    const lineCount = index === 1 ? 2 : 1
    return {
      id: `synthetic-order-${index + 1}`,
      orderNumber,
      supplierName: index === 1 ? 'Synthetic Supplier with a deliberately very long title for truncation and clipping regression coverage' : `Synthetic Supplier ${index + 1}`,
      currency: 'CNY',
      totalAmountMinor: 12_800,
      partialRefundSuspected: false,
      createdAt: '2026-11-02T03:30:00.000Z',
      updatedAt: index === 0 ? '2026-12-28T03:30:00.000Z' : '2026-01-02T03:30:00.000Z',
      sourceOrderStatus: '等待卖家发货',
      orderStatus: 'open',
      orderedAt: index === 0 ? '2026-11-01T03:30:00.000Z' : index === 1 ? String(excelSerial) : index === 2 ? '2026-11-02T03:30:00.000Z' : null,
      paidAt: null,
      goodsTotalMinor: 12_000,
      shippingFeeMinor: 1_000,
      sellerAdjustmentMinor: 0,
      lines: Array.from({ length: lineCount }, (_, lineIndex) => ({
        id: `synthetic-line-${index + 1}-${lineIndex + 1}`,
        lineNumber: lineIndex + 1,
        skuId: null,
        productName: `Synthetic product ${index + 1}-${lineIndex + 1}`,
        quantity: lineIndex + 1,
        unitAmountMinor: 6_000,
        sourceLineMissing: false,
        externalLineId: `synthetic-external-line-${index + 1}-${lineIndex + 1}`,
        externalProductId: `synthetic-product-${index + 1}`,
        externalSkuId: `synthetic-sku-${index + 1}-${lineIndex + 1}`,
        specText: lineCount > 1 ? `Synthetic spec ${lineIndex + 1}` : null,
        supplierSkuCode: null,
        model: null,
        unitCode: '件',
        unitPriceMinor: 6_000,
        lineGoodsAmountRawMinor: 6_000,
        lineGoodsAmountNetMinor: 6_000,
        shippingFeeMinor: lineIndex === 0 ? 1_000 : 0,
      })),
    }
  })
}

async function openSyntheticProcurement(page: Page) {
  const orders = syntheticOrders()
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript((items) => {
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
      if (command === 'config_get_desktop_settings') return { stores: [], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test', updaterStatus: '尚未检查更新' }
      if (command === 'mcp_get_status') return { enabled: false, bindHost: '127.0.0.1', port: 17890, tokenConfigured: false }
      if (command === 'procurement_documents_list') return { items }
      if (command === 'master_data_skus' || command === 'suppliers_list' || command === 'ozon_orders_list' || command === 'online_products_list' || command === 'sku_mappings_list' || command === 'keyword_translation_view') return { items: [] }
      if (command === 'products_list') return { products: [] }
      if (command === 'ozon_order_status_counts') return { total: 0 }
      return {}
    } } } })
  }, orders)
  await page.goto('/?desktop=1#procurement-orders')
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
  await expect(page.getByTestId('procurement-order-group')).toHaveCount(18)
  await expect(page.getByTestId('procurement-order-group').nth(0)).toHaveAttribute('data-order-code', 'EXT-SYNTH-002')
  await expect(page.getByTestId('procurement-order-group').nth(1)).toHaveAttribute('data-order-code', 'EXT-SYNTH-003')
  await expect(page.getByTestId('procurement-order-group').nth(2)).toHaveAttribute('data-order-code', 'EXT-SYNTH-001')
  await expect(page.getByTestId('procurement-order-line').filter({ has: page.getByText('Synthetic spec 2') })).toHaveCount(1)
  await expect(page.getByTestId('procurement-order-group-summary').first()).toContainText('平台优惠')
  const purposeSelect = page.getByTestId('procurement-order-purpose-trigger').first()
  await expect(purposeSelect).toBeVisible()
  expect((await purposeSelect.boundingBox())?.height).toBe(28)
  await purposeSelect.click()
  await expect(page.getByRole('option', { name: '跨境备货', exact: true })).toBeVisible()
  await expect(page.getByRole('option', { name: '自用', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
}

test('Item 394 procurement order headers stay in one line and table scrolling remains usable', async ({ page }) => {
  await mkdir(screenshots, { recursive: true })
  await openSyntheticProcurement(page)
  const group = page.getByTestId('procurement-order-group').first()

  for (const width of [1440, 1280, 1100, 1024]) {
    await page.setViewportSize({ width, height: 900 })
    const geometry = await group.evaluate((row) => {
      const box = (element: Element | null) => {
        if (!(element instanceof HTMLElement)) return null
        const rect = element.getBoundingClientRect()
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, height: rect.height, centerY: rect.top + rect.height / 2 }
      }
      const info = row.querySelector<HTMLElement>('[data-testid="procurement-order-group-info"]')
      const supplier = row.querySelector<HTMLElement>('[data-testid="procurement-order-source-supplier"]')
      const tabs = document.querySelector<HTMLElement>('[data-testid="procurement-order-tabs"]')
      const actions = document.querySelector<HTMLElement>('[data-testid="procurement-actions"]')
      const items = [
        row.querySelector('[data-testid="procurement-order-collapse-trigger"]'),
        row.querySelector('.order-group-code'),
        row.querySelector('.order-group-status'),
        row.querySelector('[data-testid="procurement-order-time"]'),
        row.querySelector('[data-testid="procurement-logistics-trigger"]'),
        row.querySelector('[data-testid="procurement-order-group-summary"]'),
        row.querySelector('[data-testid="procurement-order-group-paid"]'),
        supplier,
      ].map(box)
      const finiteCenters = items.filter((item): item is NonNullable<typeof item> => item !== null).map((item) => item.centerY)
      const container = row.closest('[data-slot="table-container"]')
      const ancestors: string[] = []
      for (let current = container?.parentElement; current; current = current.parentElement) {
        const overflowX = getComputedStyle(current).overflowX
        if (overflowX === 'hidden') ancestors.push(current.className || current.tagName.toLowerCase())
        if (current.classList.contains('procurement-orders-page')) break
      }
      return {
        items,
        centerDelta: Math.max(...finiteCenters) - Math.min(...finiteCenters),
        infoHeight: info?.getBoundingClientRect().height ?? null,
        supplierTextOverflow: Boolean(supplier && supplier.scrollWidth > supplier.clientWidth),
        rowBottom: row.getBoundingClientRect().bottom,
        sourceRight: supplier?.getBoundingClientRect().right ?? null,
        cellRight: row.querySelector<HTMLElement>('.order-group-cell')?.getBoundingClientRect().right ?? null,
        tableContainerWidth: container instanceof HTMLElement ? container.clientWidth : null,
        tableScrollWidth: container instanceof HTMLElement ? container.scrollWidth : null,
        pageScrollWidth: document.documentElement.scrollWidth,
        tabs: box(tabs),
        actions: box(actions),
        hiddenOverflowAncestors: ancestors,
      }
    })
    expect(geometry.items.every(Boolean), `${width}px order header contains all requested fields`).toBe(true)
    expect(geometry.centerDelta, `${width}px header children share one horizontal baseline`).toBeLessThanOrEqual(2)
    expect(geometry.infoHeight, `${width}px header metadata stays one line`).toBeLessThanOrEqual(32)
    expect(geometry.sourceRight, `${width}px source title is measurable`).not.toBeNull()
    expect(geometry.sourceRight!, `${width}px source title stays inside its cell`).toBeLessThanOrEqual(geometry.cellRight! + 0.5)
    expect(geometry.hiddenOverflowAncestors, `${width}px scroll is not swallowed by a hidden overflow ancestor`).toEqual([])
    expect(geometry.pageScrollWidth, `${width}px page has no horizontal overflow`).toBeLessThanOrEqual(width)
    expect(geometry.tabs && geometry.actions, `${width}px tabs and actions are both measurable`).toBeTruthy()
    const toolbarOverlaps = Boolean(geometry.tabs && geometry.actions
      && geometry.tabs.left < geometry.actions.right && geometry.tabs.right > geometry.actions.left
      && geometry.tabs.top < geometry.actions.bottom && geometry.tabs.bottom > geometry.actions.top)
    expect(toolbarOverlaps, `${width}px tabs are not covered by import actions`).toBe(false)
    if (width <= 1100) {
      const tableContainer = page.locator('[data-testid="procurement-orders-table-scroll"] [data-slot="table-container"]').last()
      const overflow = await tableContainer.evaluate((element) => ({ client: element.clientWidth, scroll: element.scrollWidth, start: element.scrollLeft }))
      expect(overflow.scroll).toBeGreaterThan(overflow.client)
      await tableContainer.evaluate((element) => { element.scrollLeft = element.scrollWidth })
      expect(await tableContainer.evaluate((element) => element.scrollLeft)).toBeGreaterThan(overflow.start)
      await tableContainer.evaluate((element) => { element.scrollLeft = 0 })
    }
    if (width === 1440 || width === 1024) {
      expect(geometry.supplierTextOverflow).toBe(true)
      const vertical = page.locator('[data-testid="procurement-orders-table-scroll"] [data-slot="table-container"]').last()
      const verticalGeometry = await vertical.evaluate((element) => ({
        client: element.clientHeight,
        scroll: element.scrollHeight,
        scrollbarWidth: getComputedStyle(element).scrollbarWidth,
        webkitWidth: getComputedStyle(element, '::-webkit-scrollbar').width,
        thumbColor: getComputedStyle(element, '::-webkit-scrollbar-thumb').backgroundColor,
      }))
      expect(verticalGeometry.scroll).toBeGreaterThan(verticalGeometry.client)
      expect(verticalGeometry.scrollbarWidth).toBe('thin')
      expect(verticalGeometry.webkitWidth).toBe('7px')
      expect(verticalGeometry.thumbColor).not.toBe('rgba(0, 0, 0, 0)')
      const pagination = page.getByTestId('procurement-pagination-bar')
      const paginationGeometry = await pagination.evaluate((element) => {
        const range = element.querySelector<HTMLElement>('[data-testid="procurement-pagination-range"]')!
        const footer = element.getBoundingClientRect()
        const count = range.getBoundingClientRect()
        return { whiteSpace: getComputedStyle(range).whiteSpace, bottomGap: footer.bottom - count.bottom }
      })
      expect(paginationGeometry.whiteSpace).toBe('nowrap')
      expect(paginationGeometry.bottomGap).toBeGreaterThanOrEqual(8)
      const lightScrollbarColor = await vertical.evaluate((element) => getComputedStyle(element).scrollbarColor)
      await vertical.evaluate((element) => { element.scrollTop = element.scrollHeight })
      expect(await vertical.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
      await vertical.evaluate((element) => { element.scrollTop = 0 })
      await page.evaluate(() => document.documentElement.classList.add('dark'))
      const darkScrollbarColor = await vertical.evaluate((element) => getComputedStyle(element).scrollbarColor)
      expect(darkScrollbarColor).not.toBe(lightScrollbarColor)
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
      const verticalBox = await vertical.boundingBox()
      if (verticalBox) await page.mouse.move(verticalBox.x + verticalBox.width - 3, verticalBox.y + verticalBox.height / 2)
      await page.evaluate(() => document.documentElement.classList.remove('dark'))
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
      await page.evaluate(() => document.documentElement.classList.remove('dark'))
      await page.screenshot({ path: resolve(screenshots, 'procurement-order-header-1440-light.png'), fullPage: true, animations: 'disabled' })
      await page.evaluate(() => document.documentElement.classList.add('dark'))
      await page.screenshot({ path: resolve(screenshots, 'procurement-order-header-1440-dark.png'), fullPage: true, animations: 'disabled' })
      await page.evaluate(() => document.documentElement.classList.remove('dark'))
    }
    if (width === 1024) {
      await page.screenshot({ path: resolve(screenshots, 'procurement-order-header-1024-horizontal-scroll.png'), fullPage: true, animations: 'disabled' })
    }
  }
})
