import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-403-review-screenshots')
const syntheticOrders = Array.from({ length: 15 }, (_, index) => ({
  id: `synthetic-item403-${index + 1}`,
  postingNumber: `SYNTH-403-${String(index + 1).padStart(3, '0')}`,
  orderNumber: `SYNTH-403-EXT-${String(index + 1).padStart(3, '0')}`,
  rawStatus: 'awaiting_deliver', status: 'awaiting_deliver', amountMinor: 2498 + index,
  currency: 'RUB', observedAt: '2026-12-28T00:00:00Z',
  deliveryMethodName: 'Synthetic courier service', trackingNumber: `TRACK-SYNTH-403-${index + 1}`,
  warehouseName: 'Synthetic warehouse, North zone', tplProviderId: '403', tplProviderName: 'Synthetic carrier',
  inProcessAt: `2026-12-${String(20 + index % 8).padStart(2, '0')}T18:30:00Z`,
  shipmentDate: `2026-12-${String(21 + index % 8).padStart(2, '0')}T18:30:00Z`,
  items: [{ id: `synthetic-item403-line-${index + 1}`, offerId: `SYNTH-OFFER-${index + 1}`, ozonSku: `SYNTH-SKU-${index + 1}`, name: `Synthetic product ${index + 1}`, quantity: 2, price: '12.49', currencyCode: 'RUB' }],
}))

async function openSyntheticOrders(page: Page, theme: 'light' | 'dark') {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
  await page.addInitScript((orders) => {
    const windowWithTauri = window as Window & { __TAURI__?: { core: { invoke: (command: string) => Promise<unknown> } } }
    windowWithTauri.__TAURI__ = { core: { invoke: async (command: string) => {
      if (command === 'config_get_desktop_settings') return { stores: [{ id: 'synthetic-store-403', name: 'Synthetic store 403' }], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: 'synthetic' }
      if (command === 'ozon_orders_list') return { items: orders }
      if (command === 'ozon_order_status_counts') return { awaiting_deliver: (orders as unknown[]).length }
      if (command === 'ozon_order_detail') return (orders as Array<Record<string, unknown>>)[0]
      if (command === 'online_products_list' || command === 'sku_mappings_list' || command === 'master_data_skus' || command === 'keyword_translation_view') return { items: [] }
      if (command === 'ozon_sync_state') return { status: 'idle' }
      return {}
    } } }
  }, syntheticOrders)
  await page.goto('/?desktop=1#ozon-orders')
  await expect(page.getByTestId('ozon-orders-workbench')).toBeVisible()
  await expect(page.getByRole('row').filter({ hasText: 'SYNTH-403-001' })).toBeVisible()
  await expect(page.getByRole('row').filter({ hasText: 'SYNTH-403-015' })).toBeVisible()
}

test('Item 403 measures order table layout, sticky header and draggable vertical scrollbar in light and dark', async ({ page }) => {
  await mkdir(screenshots, { recursive: true })
  for (const theme of ['light', 'dark'] as const) {
    await openSyntheticOrders(page, theme)
    if (theme === 'dark') {
      await page.evaluate(() => document.documentElement.classList.add('dark'))
      expect(await page.locator('html').evaluate((element) => element.classList.contains('dark'))).toBe(true)
    }

    const scroller = page.locator('[data-testid="ozon-orders-table-scroll"] [data-slot="table-container"]')
    const firstRow = page.getByRole('row').filter({ hasText: 'SYNTH-403-001' })
    const metrics = await firstRow.evaluate((row) => {
      const table = row.closest('table')!
      const cell = (selector: string) => table.querySelector<HTMLElement>(`thead th:nth-child(${selector})`)!
      const actionCell = row.querySelector<HTMLElement>('td:nth-child(7)')!
      const buttons = [...actionCell.querySelectorAll<HTMLButtonElement>('button')]
      const statusBadge = row.querySelector<HTMLElement>('td:nth-child(3) [data-slot="badge"]')!
      const statusHeader = table.querySelector<HTMLElement>('thead th:nth-child(3)')!
      return {
        statusWidth: cell('3').getBoundingClientRect().width,
        deliveryWidth: cell('5').getBoundingClientRect().width,
        actionsWidth: cell('7').getBoundingClientRect().width,
        statusHeaderWhiteSpace: getComputedStyle(statusHeader).whiteSpace,
        actionsHeaderTextAlign: getComputedStyle(table.querySelector<HTMLElement>('thead th:nth-child(7)')!).textAlign,
        statusBadgeWhiteSpace: getComputedStyle(statusBadge).whiteSpace,
        statusBadgeClipped: statusBadge.scrollWidth > statusBadge.clientWidth,
        headerBackground: getComputedStyle(statusHeader).backgroundColor,
        headerBorderBottom: getComputedStyle(statusHeader).borderBottomWidth,
        headerZIndex: getComputedStyle(statusHeader).zIndex,
        frozenHeaderZIndex: getComputedStyle(table.querySelector<HTMLElement>('thead th:first-child')!).zIndex,
        buttonHeights: buttons.map((button) => button.getBoundingClientRect().height),
        actionRight: actionCell.getBoundingClientRect().right,
        buttonRights: buttons.map((button) => button.getBoundingClientRect().right),
        actionOverflow: actionCell.scrollWidth > actionCell.clientWidth,
        printDisabled: buttons[0]?.disabled,
      }
    })
    expect(metrics.statusWidth).toBeGreaterThanOrEqual(96)
    expect(metrics.statusWidth).toBeLessThanOrEqual(104)
    expect(metrics.deliveryWidth).toBeCloseTo(200, 0)
    expect(metrics.actionsWidth).toBeCloseTo(120, 0)
    expect(metrics.statusHeaderWhiteSpace).toBe('nowrap')
    expect(metrics.actionsHeaderTextAlign).toBe('right')
    expect(metrics.statusBadgeWhiteSpace).toBe('nowrap')
    expect(metrics.statusBadgeClipped).toBe(false)
    expect(metrics.headerBackground).not.toBe('rgba(0, 0, 0, 0)')
    expect(metrics.headerBorderBottom).toBe('1px')
    expect(Number(metrics.headerZIndex)).toBeGreaterThanOrEqual(3)
    expect(Number(metrics.frozenHeaderZIndex)).toBeGreaterThan(Number(metrics.headerZIndex))
    expect(metrics.buttonHeights).toEqual([32, 32])
    expect(metrics.buttonRights[0]).toBeLessThanOrEqual(metrics.actionRight)
    expect(metrics.buttonRights[1]).toBeLessThanOrEqual(metrics.actionRight)
    expect(metrics.actionOverflow).toBe(false)
    expect(metrics.printDisabled).toBe(true)
    await expect(page.getByRole('status').filter({ hasText: 'Ozon 接口会创建标签生成任务' })).toBeVisible()
    await page.getByRole('tab', { name: /待发运/ }).click()
    await expect(page.getByRole('button', { name: '批量打印便签' })).toBeDisabled()

    const initial = await scroller.evaluate((element) => ({
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      maxHeight: getComputedStyle(element).maxHeight,
      bounds: element.getBoundingClientRect().toJSON(),
      top: element.getBoundingClientRect().top,
      headerTop: element.querySelector('thead th')!.getBoundingClientRect().top,
    }))
    expect(initial.scrollHeight).toBeGreaterThan(initial.clientHeight)
    await scroller.evaluate((element) => { element.scrollTop = Math.floor(element.scrollHeight / 2) })
    await expect.poll(() => scroller.evaluate((element) => Math.abs(element.querySelector('thead th')!.getBoundingClientRect().top - element.getBoundingClientRect().top))).toBeLessThanOrEqual(2)
    await scroller.evaluate((element) => { element.scrollTop = 0 })
    const beforeDrag = await scroller.evaluate((element) => element.scrollTop)
    const scrollbar = page.getByRole('scrollbar', { name: '订单表格纵向滚动' })
    await expect(scrollbar).toBeVisible()
    const bounds = await scrollbar.boundingBox()
    expect(bounds).not.toBeNull()
    expect(bounds!.width).toBe(7)
    await page.mouse.move(bounds!.x + bounds!.width / 2, bounds!.y + 20)
    await page.mouse.down()
    await page.mouse.move(bounds!.x + bounds!.width / 2, bounds!.y + bounds!.height - 20, { steps: 5 })
    await page.mouse.up()
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(beforeDrag)

    await scroller.evaluate((element) => { element.scrollTop = 0; element.scrollLeft = 0 })
    await expect.poll(() => scroller.evaluate((element) => Math.abs(element.querySelector('thead th')!.getBoundingClientRect().top - element.getBoundingClientRect().top))).toBeLessThanOrEqual(2)
    await page.screenshot({ path: resolve(screenshots, `ozon-orders-table-1440x900-${theme}.png`), fullPage: false, animations: 'disabled' })
  }
})
