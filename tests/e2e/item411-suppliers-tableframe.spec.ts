import { expect, test, type Page } from '@playwright/test'

const widths = [1280, 1600, 2200, 2560]

async function openPreview(page: Page, width: number, rows: number, theme: 'light' | 'dark') {
  await page.setViewportSize({ width, height: 900 })
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
  await page.goto(`/previews/item411-suppliers/?rows=${rows}&theme=${theme}#suppliers`)
  await expect(page.getByRole('heading', { name: '供应商主数据' })).toBeVisible()
}

test('Item 411 supplier TableFrame column widths, semantic alignment and frozen edge', async ({ page }) => {
  test.setTimeout(120_000)
  let maxDeliveryRightDelta = 0
  let maxMetricGap = 0
  for (const width of widths) {
    for (const theme of ['light', 'dark'] as const) {
      for (const rows of [4, 63]) {
        await openPreview(page, width, rows, theme)
        const frame = page.getByTestId('supplier-master-data-table-frame')
        const table = page.getByTestId('supplier-master-data-table')
        const structure = await frame.evaluate((element) => {
          const scrollport = element.querySelector<HTMLElement>('[data-slot="table-scroll"]')!
          const tableElement = element.querySelector<HTMLTableElement>('table')!
          const footer = element.querySelector<HTMLElement>('[data-slot="table-footer"]')!
          return {
            directTable: tableElement.parentElement === scrollport,
            footerSibling: scrollport.nextElementSibling === footer && footer.parentElement === element,
            overflowX: getComputedStyle(scrollport).overflowX,
            widths: [...tableElement.querySelectorAll<HTMLElement>('thead th')].map((cell) => cell.getBoundingClientRect().width),
            tableWidth: tableElement.getBoundingClientRect().width,
            scrollWidth: scrollport.clientWidth,
            columnKeys: [...tableElement.querySelectorAll<HTMLElement>('thead th')].map((cell) => cell.dataset.columnKey),
            aligns: [...tableElement.querySelectorAll<HTMLElement>('thead th')].map((cell) => getComputedStyle(cell).textAlign),
          }
        })
        expect(structure.directTable).toBe(true)
        expect(structure.footerSibling).toBe(true)
        expect(structure.overflowX).toBe('auto')
        expect(structure.widths).toHaveLength(7)
        expect(structure.widths.slice(0, 1)).toEqual([144])
        expect(structure.widths[1]).toBeCloseTo(Math.max(288, structure.tableWidth - 1216), 0)
        expect(structure.widths.slice(2)).toEqual([352, 160, 176, 144, 240])
        expect(structure.tableWidth).toBe(Math.max(1504, structure.scrollWidth))
        expect(structure.columnKeys).toEqual(['supplier-code', 'supplier-name', 'linked-products', 'invoice-tax-rate', 'lead-time', 'status', 'operation-info'])
        expect(structure.aligns).toEqual(['left', 'left', 'left', 'right', 'right', 'center', 'left'])

        const row = table.locator('tbody tr').first()
        await expect(row.locator('td').first()).toContainText(/^SP\d{2}(0[1-9]|1[0-2])\d{4,}$/)
        await expect(row).toContainText('2–5 天')
        await expect(row).toContainText('13%')
        await expect(row).toContainText('最后操作人：林泽（合成）')
        await expect(table.locator('tbody tr').nth(1)).toContainText('已停用')
        const rangeAlignment = await frame.locator('.prototype-pagination-range').evaluate((node) => {
          const text = document.createRange()
          text.selectNodeContents(node)
          const textRight = text.getBoundingClientRect().right
          const endSlot = node.closest<HTMLElement>('[data-slot="pagination-bar-end"]')!
          return Math.abs(textRight - endSlot.getBoundingClientRect().right)
        })
        expect(rangeAlignment).toBeLessThanOrEqual(1)
        const rowAlignment = await table.evaluate((element) => {
          const header = element.querySelector<HTMLElement>('thead th:nth-child(5)')!
          const range = document.createRange()
          range.selectNodeContents(header)
          const headerRight = range.getBoundingClientRect().right
          const deltas: number[] = []
          const values: string[] = []
          const pairGaps: number[] = []
          for (const row of element.querySelectorAll<HTMLElement>('tbody tr:not([data-testid="supplier-empty-row"])')) {
            const lead = row.querySelector<HTMLElement>('td:nth-child(5) .supplier-lead-time')!
            const textRange = document.createRange()
            textRange.selectNodeContents(lead)
            deltas.push(Math.abs(textRange.getBoundingClientRect().right - headerRight))
            values.push(lead.textContent?.trim() ?? '')
            for (const pair of row.querySelectorAll<HTMLElement>('.supplier-linked-metric')) {
              const label = pair.querySelector<HTMLElement>('span')!
              const quantity = pair.querySelector<HTMLElement>('strong')!
              pairGaps.push(quantity.getBoundingClientRect().left - label.getBoundingClientRect().right)
            }
          }
          return { maxDeliveryRightDelta: Math.max(...deltas), values, maxMetricGap: Math.max(...pairGaps), aligns: getComputedStyle(header).textAlign }
        })
        expect(rowAlignment.aligns).toBe('right')
        expect(rowAlignment.values).toContain('2–5 天')
        expect(rowAlignment.values).toContain('3–5 天')
        expect(rowAlignment.values).toContain('待补充')
        expect(rowAlignment.maxDeliveryRightDelta).toBeLessThanOrEqual(1)
        expect(rowAlignment.maxMetricGap).toBeLessThanOrEqual(4)
        maxDeliveryRightDelta = Math.max(maxDeliveryRightDelta, rowAlignment.maxDeliveryRightDelta)
        maxMetricGap = Math.max(maxMetricGap, rowAlignment.maxMetricGap)
        const semantic = await row.evaluate((element) => {
          const cells = [...element.querySelectorAll<HTMLElement>(':scope > td')]
          const textRect = (node: Element) => {
            const range = document.createRange()
            range.selectNodeContents(node)
            return range.getBoundingClientRect()
          }
          const headers = [...element.closest('table')!.querySelectorAll<HTMLElement>('thead th')]
          const tax = cells[3]!
          const lead = cells[4]!.querySelector<HTMLElement>('.supplier-lead-time')!
          const badge = cells[5]!.querySelector<HTMLElement>('[data-slot="badge"]')!
          const operationLines = [...cells[6]!.querySelectorAll<HTMLElement>(':scope > div > span')]
          const leftText = (node: Element) => textRect(node).left
          return {
            nameHeaderLeft: leftText(headers[1]!), nameCellLeft: leftText(cells[1]!.querySelector('strong')!),
            linksHeaderLeft: leftText(headers[2]!), linksLabelLeft: leftText(cells[2]!.querySelector('span')!),
            taxHeaderRight: textRect(headers[3]!).right, taxRight: textRect(tax).right,
            leadRight: lead.getBoundingClientRect().right, leadCellRight: cells[4]!.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(cells[4]!).paddingRight),
            statusHeaderCenter: textRect(headers[5]!).left + textRect(headers[5]!).width / 2,
            statusCenter: badge.getBoundingClientRect().left + badge.getBoundingClientRect().width / 2,
            operationLineCount: operationLines.length, operationClipped: cells[6]!.scrollWidth > cells[6]!.clientWidth + 1,
          }
        })
        expect(Math.abs(semantic.nameHeaderLeft - semantic.nameCellLeft)).toBeLessThanOrEqual(1)
        expect(Math.abs(semantic.linksHeaderLeft - semantic.linksLabelLeft)).toBeLessThanOrEqual(1)
        expect(Math.abs(semantic.taxHeaderRight - semantic.taxRight)).toBeLessThanOrEqual(1)
        expect(Math.abs(semantic.leadRight - semantic.leadCellRight)).toBeLessThanOrEqual(1)
        expect(Math.abs(semantic.statusHeaderCenter - semantic.statusCenter)).toBeLessThanOrEqual(1)
        expect(semantic.operationLineCount).toBe(2)
        expect(semantic.operationClipped).toBe(false)

        const scroll = frame.locator('[data-slot="table-scroll"]')
        const frozen = await table.evaluate((element) => {
          const first = element.querySelector<HTMLElement>('tbody td[data-frozen-column="0"]')!
          const second = element.querySelector<HTMLElement>('tbody td[data-frozen-column="1"]')!
          return { firstLeft: first.getBoundingClientRect().left, secondLeft: second.getBoundingClientRect().left, firstRight: first.getBoundingClientRect().right, firstWidth: first.getBoundingClientRect().width, dividerContent: getComputedStyle(second, '::after').content, frozenLast: second.dataset.frozenLast }
        })
        expect(Math.abs(frozen.firstLeft - (await scroll.boundingBox())!.x)).toBeLessThanOrEqual(1)
        expect(Math.abs(frozen.secondLeft - frozen.firstRight)).toBeLessThanOrEqual(1)
        expect(frozen.firstWidth).toBeCloseTo(144, 0)
        expect(frozen.dividerContent).toBe('none')
        expect(frozen.frozenLast).toBe('true')
        await scroll.evaluate((node) => { (node as HTMLElement).scrollLeft = 120; node.dispatchEvent(new Event('scroll')) })
        const scrollMetrics = await scroll.evaluate((node) => ({ left: (node as HTMLElement).scrollLeft, width: node.scrollWidth, client: node.clientWidth }))
        if (scrollMetrics.width > scrollMetrics.client) {
          await expect(frame).toHaveAttribute('data-x-scrolled', 'true')
        } else {
          await expect(frame).toHaveAttribute('data-x-scrolled', 'false')
          continue
        }
        const scrolled = await table.evaluate((element) => {
          const first = element.querySelector<HTMLElement>('tbody td[data-frozen-column="0"]')!
          const second = element.querySelector<HTMLElement>('tbody td[data-frozen-column="1"]')!
          return { firstLeft: first.getBoundingClientRect().left, secondLeft: second.getBoundingClientRect().left, firstRight: first.getBoundingClientRect().right, divider: getComputedStyle(second, '::after').width }
        })
        expect(Math.abs(scrolled.firstLeft - (await scroll.boundingBox())!.x)).toBeLessThanOrEqual(1)
        expect(Math.abs(scrolled.secondLeft - scrolled.firstRight)).toBeLessThanOrEqual(1)
        expect(scrolled.divider).toBe('1px')
      }
    }
  }
  console.log(`Item 411 measured across ${widths.join('/')}px, Light/Dark and rows=4/63: max delivery Range right-edge delta=${maxDeliveryRightDelta.toFixed(2)}px; max linked label-to-quantity gap=${maxMetricGap.toFixed(2)}px.`)
})

test('Item 411 empty state hides the proxy and inactive keepMounted panels do not change scroll geometry', async ({ page }) => {
  await openPreview(page, 1280, 0, 'light')
  const frame = page.getByTestId('supplier-master-data-table-frame')
  const empty = page.getByTestId('supplier-empty-row').locator('td')
  await expect(page.getByTestId('supplier-empty-row')).toBeVisible()
  const proxy = frame.locator('[data-slot="hscroll-proxy"]')
  await expect(proxy).toBeHidden()
  expect(await proxy.evaluate((node) => (node as HTMLElement).getBoundingClientRect().height)).toBe(0)
  const centered = await empty.evaluate((cell) => {
    const text = cell.querySelector<HTMLElement>('.supplier-empty-copy')!.getBoundingClientRect()
    const scroll = cell.closest('[data-slot="table-scroll"]')!.getBoundingClientRect()
    return { height: cell.getBoundingClientRect().height, delta: Math.abs(text.left + text.width / 2 - (scroll.left + scroll.width / 2)) }
  })
  expect(centered.height).toBeGreaterThanOrEqual(180)
  expect(centered.delta).toBeLessThanOrEqual(1)

  const navigation = page.getByRole('navigation', { name: '主菜单' })
  const mainDataGroup = navigation.getByRole('button', { name: '主数据管理', exact: true })
  if (await mainDataGroup.getAttribute('aria-expanded') !== 'true') await mainDataGroup.click()
  const scrollport = frame.locator('[data-slot="table-scroll"]')
  const pageScroll = page.locator('[data-slot="page-content-scroll"]')
  await scrollport.evaluate((node) => { (node as HTMLElement).scrollLeft = 64; node.dispatchEvent(new Event('scroll')) })
  await navigation.getByRole('link', { name: '商品主数据', exact: true }).click()
  await expect(page.getByRole('heading', { name: '商品主数据' })).toBeVisible()
  const hiddenPanel = await frame.evaluate((element) => ({ hidden: element.closest('[hidden]') !== null, scrollWidth: element.scrollWidth }))
  const activePanel = await pageScroll.evaluate((node) => ({ width: node.clientWidth, scrollWidth: node.scrollWidth }))
  expect(hiddenPanel.hidden).toBe(true)
  expect(hiddenPanel.scrollWidth).toBe(0)
  expect(activePanel.scrollWidth).toBe(activePanel.width)
})

test('Item 411 supplier headers stay hittable above frozen and body cells during combined scrolling', async ({ page }) => {
  await openPreview(page, 1280, 63, 'light')
  const frame = page.getByTestId('supplier-master-data-table-frame')
  const pageScroll = page.locator('[data-slot="page-content-scroll"]')
  const tableScroll = frame.locator('[data-slot="table-scroll"]')
  await pageScroll.evaluate((node) => { (node as HTMLElement).scrollTop = 240 })
  await tableScroll.evaluate((node) => { (node as HTMLElement).scrollLeft = 120; node.dispatchEvent(new Event('scroll')) })
  await expect.poll(() => pageScroll.evaluate((node) => (node as HTMLElement).scrollTop)).toBe(240)
  await expect.poll(() => tableScroll.evaluate((node) => (node as HTMLElement).scrollLeft)).toBe(120)

  const stacking = await frame.evaluate((element) => {
    const table = element.querySelector<HTMLTableElement>('table')!
    const headers = [0, 1, 3].map((index) => table.querySelectorAll<HTMLElement>('thead th')[index]!)
    const firstRow = table.querySelector<HTMLElement>('tbody tr.supplier-row')!
    const cells = [0, 1, 3].map((index) => firstRow.querySelectorAll<HTMLElement>(':scope > td')[index]!)
    return {
      scrollTop: document.querySelector<HTMLElement>('[data-slot="page-content-scroll"]')!.scrollTop,
      scrollLeft: element.querySelector<HTMLElement>('[data-slot="table-scroll"]')!.scrollLeft,
      hits: headers.map((header) => {
        const rect = header.getBoundingClientRect()
        return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)?.closest('th') === header
      }),
      zPairs: headers.map((header, index) => [getComputedStyle(header).zIndex, getComputedStyle(cells[index]!).zIndex]),
    }
  })
  expect(stacking.scrollTop).toBe(240)
  expect(stacking.scrollLeft).toBe(120)
  expect(stacking.hits).toEqual([true, true, true])
  expect(stacking.zPairs).toEqual([['23', '12'], ['23', '11'], ['21', '1']])
})
