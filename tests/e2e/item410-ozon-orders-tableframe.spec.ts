import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const widths = [1280, 1440, 1728, 1920, 2200, 2560]
const screenshotDirectory = resolve('docs/system-framework/item-410-review-screenshots')

async function openPreview(page: Page, width: number, rows: number, theme: 'light' | 'dark', delay = 0) {
  await page.setViewportSize({ width, height: 900 })
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
  await page.goto(`/previews/item410-ozon-orders/?rows=${rows}&theme=${theme}&delay=${delay}#ozon-online-products`)
  await expect(page.getByRole('link', { name: '在线商品', exact: true })).toBeVisible()
}

test('Item 410 orders TableFrame geometry, semantic alignment and frozen edge across widths', async ({ page }) => {
  test.setTimeout(120_000)
  await mkdir(screenshotDirectory, { recursive: true })
  for (const width of widths) {
    for (const theme of ['light', 'dark'] as const) {
      for (const rows of [4, 63]) {
      await openPreview(page, width, rows, theme)
      const navigation = page.getByRole('navigation', { name: '主菜单' })
      const ozonGroup = navigation.getByRole('button', { name: 'OZON', exact: true })
      if (await ozonGroup.getAttribute('aria-expanded') !== 'true') await ozonGroup.click()
      await navigation.getByRole('link', { name: '订单管理', exact: true }).click()
      const frame = page.getByTestId('ozon-orders-table-frame')
      const scroll = frame.locator('[data-slot="table-scroll"]')
      const table = page.getByTestId('ozon-orders-table')
      await expect(table.getByRole('row')).toHaveCount(rows + 1)
      const structure = await frame.evaluate((element) => {
        const scrollport = element.querySelector<HTMLElement>('[data-slot="table-scroll"]')!
        const tableElement = element.querySelector<HTMLTableElement>('table')!
        const footer = element.querySelector<HTMLElement>('[data-slot="table-footer"]')!
        const proxy = footer.querySelector<HTMLElement>('[data-slot="hscroll-proxy"]')!
        const pager = footer.querySelector<HTMLElement>('[data-slot="pagination-bar"]')!
        return {
          directTable: tableElement.parentElement === scrollport,
          footerSibling: scrollport.nextElementSibling === footer && footer.parentElement === element,
          footerContents: footer.contains(proxy) && footer.contains(pager),
          overflowX: getComputedStyle(scrollport).overflowX,
          overflowY: getComputedStyle(scrollport).overflowY,
          width: tableElement.getBoundingClientRect().width,
          viewport: scrollport.clientWidth,
          columns: [...tableElement.querySelectorAll<HTMLElement>('col')].map((column) => column.getBoundingClientRect().width),
          columnKeys: [...tableElement.querySelectorAll<HTMLElement>('thead th')].map((cell) => cell.dataset.columnKey),
          headerAlignments: [...tableElement.querySelectorAll<HTMLElement>('thead th')].map((cell) => getComputedStyle(cell).textAlign),
          storeWidth: document.querySelector<HTMLElement>('.ozon-orders-store-trigger')!.getBoundingClientRect().width,
          rowHeight: tableElement.querySelector<HTMLElement>('tbody tr.ozon-order-row')!.getBoundingClientRect().height,
          cellPadding: { top: getComputedStyle(tableElement.querySelector<HTMLElement>('tbody tr.ozon-order-row td')!).paddingTop, bottom: getComputedStyle(tableElement.querySelector<HTMLElement>('tbody tr.ozon-order-row td')!).paddingBottom },
        }
      })
      expect(structure.directTable).toBe(true)
      expect(structure.footerSibling).toBe(true)
      expect(structure.footerContents).toBe(true)
      expect(structure.overflowX).toBe('auto')
      expect(structure.overflowY).toBe('clip')
      expect(structure.width).toBeCloseTo(Math.max(structure.viewport, 1300), 0)
      expect(structure.columns).toHaveLength(7)
      expect(structure.columnKeys).toEqual(['shipment-order-id', 'product-sku', 'status-timing', 'order-amount', 'delivery-warehouse', 'key-times', 'actions'])
      const expectedProductWidth = Math.max(280, structure.width - 1020)
      for (const [index, expected] of [200, expectedProductWidth, 150, 110, 180, 210, 170].entries()) expect(structure.columns[index]).toBeCloseTo(expected, 0)
      expect(structure.headerAlignments).toEqual(['left', 'left', 'center', 'right', 'left', 'left', 'center'])
      expect(Math.abs(structure.storeWidth - 160)).toBeLessThanOrEqual(1)
      expect(Math.abs(structure.rowHeight - 88)).toBeLessThanOrEqual(1)
      expect(structure.cellPadding).toEqual({ top: '6px', bottom: '6px' })

      const geometry = await table.evaluate((element) => {
        const headers = [...element.querySelectorAll<HTMLElement>('thead th')]
        const cells = [...element.querySelectorAll<HTMLElement>('tbody tr.ozon-order-row:first-child td')]
        const textBounds = (node: Element) => {
          const range = document.createRange()
          range.selectNodeContents(node)
          const rect = range.getBoundingClientRect()
          return { left: rect.left, right: rect.right, center: rect.left + rect.width / 2 }
        }
        const status = cells[2]!.querySelector<HTMLElement>('[data-slot="badge"]')!.getBoundingClientRect()
        const amountElement = cells[3]!.querySelector<HTMLElement>('.ozon-order-money-lines')!
        const amountStyle = getComputedStyle(amountElement)
        const actions = cells[6]!.querySelector<HTMLElement>('.ozon-order-actions-cell')!.getBoundingClientRect()
        return {
          headerText: headers.map(textBounds),
          leftTexts: [textBounds(headers[0]!), textBounds(cells[0]!), textBounds(headers[1]!), textBounds(cells[1]!), textBounds(headers[4]!), textBounds(cells[4]!), textBounds(headers[5]!), textBounds(cells[5]!)],
          statusHeaderCenter: textBounds(headers[2]!).center,
          statusCenter: status.left + status.width / 2,
          amountHeaderRight: textBounds(headers[3]!).right,
          amountTextRight: textBounds(amountElement).right,
          amountWhiteSpace: amountStyle.whiteSpace,
          amountNumeric: amountStyle.fontVariantNumeric,
          actionHeaderCenter: textBounds(headers[6]!).center,
          actionGroupCenter: actions.left + actions.width / 2,
          actionButtons: [...cells[6]!.querySelectorAll<HTMLElement>('button')].map((button) => getComputedStyle(button).whiteSpace),
        }
      })
      expect(geometry.leftTexts.every((entry, index) => index % 2 === 0 ? Math.abs(entry.left - geometry.leftTexts[index + 1]!.left) <= 1 : true)).toBe(true)
      expect(Math.abs(geometry.statusHeaderCenter - geometry.statusCenter)).toBeLessThanOrEqual(1)
      expect(Math.abs(geometry.amountHeaderRight - geometry.amountTextRight)).toBeLessThanOrEqual(1)
      expect(['pre', 'nowrap']).toContain(geometry.amountWhiteSpace)
      expect(geometry.amountNumeric).toContain('tabular-nums')
      expect(Math.abs(geometry.actionHeaderCenter - geometry.actionGroupCenter)).toBeLessThanOrEqual(1)
      expect(geometry.actionButtons.every((value) => value === 'nowrap')).toBe(true)

      const rowSamples = await table.evaluate((element) => {
        const header = element.querySelector<HTMLElement>('thead th:nth-child(4)')!
        const headerRange = document.createRange()
        headerRange.selectNodeContents(header)
        const headerRight = headerRange.getBoundingClientRect().right
        return [...element.querySelectorAll<HTMLElement>('tbody tr.ozon-order-row')].map((row) => {
          const amount = row.querySelector<HTMLElement>('.ozon-order-money-lines')!
          const statusCell = row.querySelector<HTMLElement>('td:nth-child(3)')!
          const badge = statusCell.querySelector<HTMLElement>('[data-slot="badge"]')!
          const amountRange = document.createRange()
          amountRange.selectNodeContents(amount)
          const amountText = amountRange.getBoundingClientRect()
          const badgeRect = badge.getBoundingClientRect()
          const cellRect = statusCell.getBoundingClientRect()
          return {
            amountText: amount.textContent ?? '',
            amountRightDelta: Math.abs(amountText.right - headerRight),
            amountWhiteSpace: getComputedStyle(amount).whiteSpace,
            amountNumeric: getComputedStyle(amount).fontVariantNumeric,
            amountFontSize: getComputedStyle(amount).fontSize,
            amountScrollWidth: amount.scrollWidth,
            amountClientWidth: amount.clientWidth,
            status: badge.textContent?.trim() ?? '',
            statusCenterDelta: Math.abs((badgeRect.left + badgeRect.right) / 2 - (cellRect.left + cellRect.right) / 2),
          }
        })
      })
      expect(rowSamples.some((row) => row.amountText.includes('188.00 RUB')), JSON.stringify(rowSamples.map((row) => row.amountText))).toBe(true)
      expect(rowSamples.some((row) => row.amountText.includes('1,234.56 RUB')), JSON.stringify(rowSamples.map((row) => row.amountText))).toBe(true)
      expect(rowSamples.some((row) => row.amountText.includes('¥ 356.00'))).toBe(true)
      expect(rowSamples.every((row) => row.amountFontSize === '12px')).toBe(true)
      expect(rowSamples.every((row) => row.amountWhiteSpace === 'pre' && row.amountNumeric.includes('tabular-nums'))).toBe(true)
      expect(rowSamples.every((row) => row.amountScrollWidth <= row.amountClientWidth), JSON.stringify(rowSamples.map((row) => ({ text: row.amountText, scroll: row.amountScrollWidth, client: row.amountClientWidth })))).toBe(true)
      expect(rowSamples.every((row) => row.amountRightDelta <= 1)).toBe(true)
      expect(new Set(rowSamples.map((row) => row.status))).toEqual(new Set(['待备货', '待发运', '运输中', '已送达']))
      expect(rowSamples.every((row) => row.statusCenterDelta <= 1)).toBe(true)
      console.log(`[Item410 amount ${width} ${theme} rows=${rows}] ${JSON.stringify({ scrollWidthMax: Math.max(...rowSamples.map((row) => row.amountScrollWidth)), clientWidthMin: Math.min(...rowSamples.map((row) => row.amountClientWidth)), rightEdgeErrorMax: Math.max(...rowSamples.map((row) => row.amountRightDelta)), statuses: [...new Set(rowSamples.map((row) => row.status))] })}`)

      const scrollMetrics = await scroll.evaluate((node) => {
        const scrollport = node as HTMLElement
        const tableElement = scrollport.querySelector<HTMLTableElement>('table')!
        const frameElement = scrollport.closest<HTMLElement>('[data-slot="table-frame"]')!
        const first = tableElement.querySelector<HTMLElement>('thead th:nth-child(1)')!
        const second = tableElement.querySelector<HTMLElement>('thead th:nth-child(2)')!
        const marker = second.getAttribute('data-frozen-last')
        const max = scrollport.scrollWidth - scrollport.clientWidth
        const initialDivider = getComputedStyle(second, '::after').content
        scrollport.scrollLeft = Math.min(120, max)
        scrollport.dispatchEvent(new Event('scroll'))
        return { max, left: scrollport.scrollLeft, firstPosition: getComputedStyle(first).position, secondPosition: getComputedStyle(second).position, firstWidth: first.getBoundingClientRect().width, secondCssLeft: getComputedStyle(second).left, firstLeft: first.getBoundingClientRect().left, secondLeft: second.getBoundingClientRect().left, firstRight: first.getBoundingClientRect().right, marker, frameScrolled: frameElement.dataset.xScrolled, initialDivider, pseudoWidth: getComputedStyle(second, '::after').width, pseudoContent: getComputedStyle(second, '::after').content, pseudoColor: getComputedStyle(second, '::after').backgroundColor, borderColor: getComputedStyle(second).borderRightColor }
      })
      expect(scrollMetrics.firstPosition).toBe('sticky')
      expect(scrollMetrics.secondPosition).toBe('sticky')
      expect(scrollMetrics.marker).toBe('true')
      expect(Math.abs(scrollMetrics.firstWidth - 200)).toBeLessThanOrEqual(1)
      expect(Math.abs(Number.parseFloat(scrollMetrics.secondCssLeft) - scrollMetrics.firstWidth)).toBeLessThanOrEqual(1)
      expect(scrollMetrics.initialDivider).toBe('none')
      if (scrollMetrics.max > 0) {
        await expect(frame).toHaveAttribute('data-x-scrolled', 'true')
        expect(Math.abs(scrollMetrics.secondLeft - scrollMetrics.firstRight)).toBeLessThanOrEqual(1)
        expect(scrollMetrics.pseudoWidth).toBe('1px')
        expect(scrollMetrics.pseudoContent).not.toBe('none')
        expect(scrollMetrics.pseudoColor).toBe(scrollMetrics.borderColor)
      }
      if (width === 1920 && theme === 'light' && rows === 4) await page.screenshot({ path: resolve(screenshotDirectory, '1920-light-orders.png'), fullPage: true, animations: 'disabled' })
      }
    }
  }
})

test('Item 410 hides the horizontal proxy for empty results and preserves keepMounted scroll shells', async ({ page }) => {
  await openPreview(page, 1280, 0, 'light', 500)
  const navigation = page.getByRole('navigation', { name: '主菜单' })
  const ozonGroup = navigation.getByRole('button', { name: 'OZON', exact: true })
  if (await ozonGroup.getAttribute('aria-expanded') !== 'true') await ozonGroup.click()
  const productsLink = navigation.getByRole('link', { name: '在线商品', exact: true })
  const ordersLink = navigation.getByRole('link', { name: '订单管理', exact: true })
  await ordersLink.click()
  await expect(page.getByText('正在读取订单…')).toBeVisible()
  await expect(page.getByTestId('ozon-orders-empty-row')).toBeVisible()
  const frame = page.getByTestId('ozon-orders-table-frame')
  const proxy = frame.locator('[data-slot="hscroll-proxy"]')
  await expect(proxy).toBeHidden()
  expect(await proxy.evaluate((node) => (node as HTMLElement).getBoundingClientRect().height)).toBe(0)
  const tableScroll = frame.locator('[data-slot="table-scroll"]')
  const pageScroll = page.locator('[data-slot="page-content-scroll"]')
  await tableScroll.evaluate((node) => { (node as HTMLElement).scrollLeft = 60; node.dispatchEvent(new Event('scroll')) })
  const tableOffset = await tableScroll.evaluate((node) => (node as HTMLElement).scrollLeft)
  const before = await pageScroll.evaluate((node) => ({ left: (node as HTMLElement).scrollLeft, width: node.scrollWidth, height: node.scrollHeight }))
  await productsLink.click()
  await expect(page.getByTestId('ozon-products-workbench')).toBeVisible()
  const hiddenPageState = await pageScroll.evaluate((node) => ({ left: (node as HTMLElement).scrollLeft, width: node.scrollWidth, height: node.scrollHeight }))
  await ordersLink.click()
  await expect(page.getByTestId('ozon-orders-table-frame')).toBeVisible()
  expect(await tableScroll.evaluate((node) => (node as HTMLElement).scrollLeft)).toBe(tableOffset)
  const after = await pageScroll.evaluate((node) => ({ left: (node as HTMLElement).scrollLeft, width: node.scrollWidth, height: node.scrollHeight }))
  expect(hiddenPageState).toEqual(before)
  expect(after).toEqual(before)
  expect(after.left).toBe(0)
})

test('bare Item 410 orders preview path selects the orders route without a hash', async ({ page }) => {
  await page.goto('/previews/item410-ozon-orders/')
  await expect(page).toHaveURL(/#ozon-orders$/)
  await expect(page.getByRole('tab', { name: '订单管理' })).toHaveAttribute('aria-selected', 'true')
})

test('订单状态徽标不重复输出相同状态文字', async ({ page }) => {
  await openPreview(page, 1440, 63, 'light')
  await page.getByRole('navigation', { name: '主菜单' }).getByRole('link', { name: '订单管理', exact: true }).click()
  const rows = page.locator('.ozon-order-status-cell')
  await expect(rows.first()).toBeVisible()
  const result = await rows.evaluateAll((cells) => cells.map((cell) => {
    const badge = cell.querySelector<HTMLElement>('[data-slot="badge"]')?.innerText.trim() ?? ''
    const detail = cell.querySelector('small')?.innerText.trim() ?? ''
    return { badge, detail }
  }))
  expect(result.length).toBeGreaterThan(0)
  expect(result.every(({ badge, detail }) => !detail.includes(badge))).toBe(true)
})
