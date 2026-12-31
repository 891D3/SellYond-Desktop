import { expect, test } from '@playwright/test'

const routes = ['ozon-online-products', 'ozon-orders', 'ozon-keywords', 'catalog', 'procurement-orders', 'suppliers'] as const
const viewports = [
  { name: 'wide', width: 1440, height: 900 },
  { name: 'narrow', width: 390, height: 844 },
] as const

async function wheelTo(page: import('@playwright/test').Page, scrollport: import('@playwright/test').Locator, target: number) {
  const box = await scrollport.boundingBox()
  if (!box) throw new Error('AppShell 纵向滚动区不可见')
  await page.mouse.move(box.x + 8, box.y + Math.min(100, box.height / 2))
  for (let step = 0; step < 30; step += 1) {
    const current = await scrollport.evaluate((node) => (node as HTMLElement).scrollTop)
    if (Math.abs(current - target) <= 1) return current
    const delta = Math.max(-100, Math.min(100, target - current))
    await page.mouse.wheel(0, delta)
    await page.waitForTimeout(20)
  }
  return scrollport.evaluate((node) => (node as HTMLElement).scrollTop)
}

test('six TableFrame routes keep their headers pinned across vertical and horizontal scrolling', async ({ page }) => {
  test.setTimeout(120_000)
  const measurements: Array<Record<string, unknown>> = []
  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height })
    for (const route of routes) {
      await page.goto(`/previews/item410-ozon-orders/?page=${route}&rows=63&fixture=normal`, { waitUntil: 'domcontentloaded' })
      const frame = page.locator('.page-content-scroll > .page-tab-panel:not([hidden]) [data-slot="table-frame"]').first()
      await expect(frame).toBeVisible()
      const initialGap = await page.evaluate(() => {
        const tabs = document.querySelector<HTMLElement>('.page-tabs-list')!
        const scroll = document.querySelector<HTMLElement>('.page-content-scroll')!
        const panel = scroll.querySelector<HTMLElement>(':scope > .page-tab-panel:not([hidden])')!
        return (panel.firstElementChild as HTMLElement).getBoundingClientRect().top - tabs.getBoundingClientRect().bottom
      })
      expect(initialGap, `${route} ${viewport.name} initial in-flow gap`).toBeCloseTo(16, 0)
      const scrollport = page.locator('.page-content-scroll')
      for (const scrollTop of [400, 800]) {
        const measured = await frame.evaluate(async (element, requestedTop) => {
          const scroll = document.querySelector<HTMLElement>('.page-content-scroll')!
          const tableScroll = element.querySelector<HTMLElement>('[data-slot="table-scroll"]')!
          scroll.scrollTop = requestedTop
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          tableScroll.scrollLeft = Math.min(120, tableScroll.scrollWidth - tableScroll.clientWidth)
          await new Promise((resolve) => setTimeout(resolve, 30))
          const header = element.querySelector<HTMLElement>('thead th')!
          const body = element.querySelector<HTMLElement>('tbody td')!
          const edge = scroll.getBoundingClientRect()
          const head = header.getBoundingClientRect()
          const hit = document.elementFromPoint(Math.min(edge.right - 2, head.left + 20), edge.top + 1)
          // 从 th 向外逐层记录 WebKit sticky 可能遇到的滚动、裁切与包含祖先。
          const ancestors: Array<Record<string, string>> = []
          for (let ancestor: HTMLElement | null = header; ancestor && ancestor !== document.body; ancestor = ancestor.parentElement) {
            const style = getComputedStyle(ancestor)
            ancestors.push({
              node: `${ancestor.tagName.toLowerCase()}${ancestor.className ? `.${String(ancestor.className).trim().replaceAll(/\s+/g, '.')}` : ''}`,
              overflow: `${style.overflowX}/${style.overflowY}`,
              position: style.position,
              height: style.height,
              clientHeight: String(ancestor.clientHeight),
              scrollHeight: String(ancestor.scrollHeight),
              borderRadius: style.borderRadius,
              transform: style.transform,
              contain: style.contain,
              containerType: style.containerType,
            })
          }
          return {
            actualScrollTop: scroll.scrollTop,
            edgeTop: edge.top,
            headerTop: head.top,
            topDelta: head.top - edge.top,
            headerPosition: getComputedStyle(header).position,
            bodyTop: body.getBoundingClientRect().top,
            bodyTextCanHitAboveHeader: Boolean(hit?.closest('tbody')),
            horizontalScrollLeft: tableScroll.scrollLeft,
            horizontalScrollWidth: tableScroll.scrollWidth,
            horizontalClientWidth: tableScroll.clientWidth,
            ancestors: requestedTop === 400
              ? ancestors.filter(({ node }) => node.startsWith('th.') || node.startsWith('div.table-frame-scroll') || node.startsWith('div.table-frame.') || node.startsWith('div.page-content-scroll'))
              : [],
          }
        }, scrollTop)
        expect(measured.topDelta, `${route} ${viewport.name} header at scrollTop=${scrollTop}`).toBeCloseTo(0, 0)
        expect(measured.bodyTextCanHitAboveHeader, `${route} ${viewport.name} tbody edge hit at scrollTop=${scrollTop}`).toBe(false)
        expect(measured.horizontalScrollLeft, `${route} ${viewport.name} horizontal composite scroll`).toBe(120)
        measurements.push({ route, viewport: viewport.name, scrollTop, ...measured })
      }
      const footerMeasured = await frame.evaluate(async (element) => {
        const outer = document.querySelector<HTMLElement>('.page-content-scroll')!
        const footer = element.querySelector<HTMLElement>('[data-slot="table-footer"]')!
        const before = footer.getBoundingClientRect()
        outer.scrollTop = Math.min(outer.scrollHeight - outer.clientHeight, outer.scrollTop + before.bottom - outer.getBoundingClientRect().bottom)
        await new Promise((resolve) => setTimeout(resolve, 50))
        const edge = outer.getBoundingClientRect()
        const footerRect = footer.getBoundingClientRect()
        const hit = document.elementFromPoint(footerRect.left + footerRect.width / 2, Math.min(footerRect.bottom, edge.bottom) - 1)
        const headerRect = element.querySelector<HTMLElement>('thead th')!.getBoundingClientRect()
        return {
          scrollTop: outer.scrollTop,
          footerBottomDelta: footerRect.bottom - edge.bottom,
          headerFooterOverlap: headerRect.bottom > footerRect.top,
          bodyTextCanHitAboveFooter: Boolean(hit?.closest('tbody')),
        }
      })
      expect(Math.abs(footerMeasured.footerBottomDelta), `${route} ${viewport.name} footer edge`).toBeLessThanOrEqual(1)
      expect(footerMeasured.headerFooterOverlap, `${route} ${viewport.name} header/footer overlap`).toBe(false)
      expect(footerMeasured.bodyTextCanHitAboveFooter, `${route} ${viewport.name} tbody footer hit`).toBe(false)
      measurements.push({ route, viewport: viewport.name, footer: footerMeasured })
    }
  }
  console.log(`TABLEFRAME_STICKY_CROSS_BROWSER ${JSON.stringify(measurements)}`)
})

test('sticky header survives mouse wheel, keepMounted navigation, and procurement group resizing', async ({ page }) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/previews/item410-ozon-orders/?page=ozon-orders&rows=63&fixture=normal', { waitUntil: 'domcontentloaded' })
  const outer = page.locator('.page-content-scroll')
  const frame = page.locator('.page-content-scroll > .page-tab-panel:not([hidden]) [data-slot="table-frame"]').first()
  await expect(frame).toBeVisible()
  const initialGeometry = await frame.evaluate((element) => ({ headerTop: element.querySelector<HTMLElement>('thead th')!.getBoundingClientRect().top, frameTop: element.getBoundingClientRect().top }))
  expect(initialGeometry.headerTop).toBeGreaterThanOrEqual(initialGeometry.frameTop - 1)
  const wheelPosition = await wheelTo(page, outer, 400)
  expect(wheelPosition).toBeGreaterThanOrEqual(390)
  await outer.evaluate((node) => { (node as HTMLElement).scrollTop = 400 })
  await expect.poll(() => outer.evaluate((node) => (node as HTMLElement).scrollTop)).toBe(400)
  const ordersScroll = frame.locator('[data-slot="table-scroll"]')
  await ordersScroll.evaluate((node) => { (node as HTMLElement).scrollLeft = 120; node.dispatchEvent(new Event('scroll')) })
  const at400 = await frame.evaluate((element) => {
    const scroll = document.querySelector<HTMLElement>('.page-content-scroll')!
    const tableScroll = element.querySelector<HTMLElement>('[data-slot="table-scroll"]')!
    const header = element.querySelector<HTMLElement>('thead th')!
    const edge = scroll.getBoundingClientRect()
    const rect = header.getBoundingClientRect()
    const hit = document.elementFromPoint(tableScroll.getBoundingClientRect().left + 12, edge.top + 1)
    return { topDelta: rect.top - edge.top, hitHeader: hit === header || header.contains(hit), horizontalLeft: tableScroll.scrollLeft, inlineTop: header.style.top }
  })
  expect(at400.topDelta).toBeCloseTo(0, 0)
  expect(at400.hitHeader).toBe(true)
  expect(at400.horizontalLeft).toBe(120)
  await page.getByRole('link', { name: '工作台', exact: true }).click()
  await expect(page.locator('#main')).toContainText('工作台')
  await page.getByRole('link', { name: '订单管理', exact: true }).click()
  await expect(frame).toBeVisible()
  await expect(frame.locator('tbody tr')).toHaveCount(63)
  await expect.poll(() => outer.evaluate((node) => (node as HTMLElement).scrollHeight - (node as HTMLElement).clientHeight)).toBeGreaterThan(800)
  await outer.evaluate((node) => { (node as HTMLElement).scrollTop = 800 })
  await ordersScroll.evaluate((node) => { (node as HTMLElement).scrollLeft = 120; node.dispatchEvent(new Event('scroll')) })
  await expect.poll(() => outer.evaluate((node) => (node as HTMLElement).scrollTop)).toBe(800)
  const at800 = await frame.evaluate((element) => {
    const scroll = document.querySelector<HTMLElement>('.page-content-scroll')!
    const tableScroll = element.querySelector<HTMLElement>('[data-slot="table-scroll"]')!
    const header = element.querySelector<HTMLElement>('thead th')!
    const edge = scroll.getBoundingClientRect()
    const rect = header.getBoundingClientRect()
    const hit = document.elementFromPoint(tableScroll.getBoundingClientRect().left + 12, edge.top + 1)
    return { topDelta: rect.top - edge.top, hitHeader: hit === header || header.contains(hit), horizontalLeft: tableScroll.scrollLeft }
  })
  expect(at800.topDelta).toBeCloseTo(0, 0)
  expect(at800.hitHeader).toBe(true)
  expect(at800.horizontalLeft).toBe(120)
  const wheelBack = await wheelTo(page, outer, 0)
  expect(wheelBack).toBe(0)
  const returnedTop = await frame.locator('thead th').first().evaluate((node) => ({ top: node.getBoundingClientRect().top, inlineTop: (node as HTMLElement).style.top }))
  expect(returnedTop.top).toBeCloseTo(initialGeometry.headerTop, 0)
  expect(returnedTop.inlineTop).toBe('')

  // 采购预览提供可折叠的合成分组；独立入口仍使用同一共享 TableFrame 与 AppShell。
  await page.goto('http://127.0.0.1:4183/previews/item410-procurement/?desktop=1&rows=63&pageSize=20&theme=light#procurement', { waitUntil: 'domcontentloaded' })
  const procurementFrame = page.getByTestId('procurement-orders-table-frame')
  await expect(procurementFrame).toBeVisible()
  const procurementOuter = page.locator('.page-content-scroll')
  const groupButtons = await procurementFrame.getByTestId('procurement-order-collapse-trigger').all()
  let visibleGroup: typeof groupButtons[number] | undefined
  const groupDebug: Array<Record<string, number>> = []
  for (let attempt = 0; attempt < 12 && !visibleGroup; attempt += 1) {
    await procurementOuter.evaluate((node, top) => { (node as HTMLElement).scrollTop = top }, 400 + attempt * 80)
    await page.waitForTimeout(30)
    const port = await procurementOuter.boundingBox()
    if (!port) continue
    for (const button of groupButtons) {
      const box = await button.boundingBox()
      if (box) groupDebug.push({ scrollTop: 400 + attempt * 80, top: box.y, bottom: box.y + box.height, portTop: port.y, portBottom: port.y + port.height })
      if (box && box.y >= port.y + 48 && box.y + box.height <= port.y + port.height - 64) { visibleGroup = button; break }
    }
  }
  if (!visibleGroup) throw new Error(`采购表中没有位于表头和页脚之间的可见订单分组：${JSON.stringify({ count: groupButtons.length, samples: groupDebug.slice(0, 8) })}`)
  const groupScrollTop = await procurementOuter.evaluate((node) => (node as HTMLElement).scrollTop)
  expect(groupScrollTop).toBeGreaterThan(0)
  const expandedBefore = await visibleGroup.getAttribute('aria-expanded')
  const heightBefore = await procurementFrame.evaluate((node) => node.scrollHeight)
  await visibleGroup.click()
  await expect(visibleGroup).toHaveAttribute('aria-expanded', expandedBefore === 'true' ? 'false' : 'true')
  await expect.poll(() => procurementOuter.evaluate((node) => (node as HTMLElement).scrollTop)).toBe(groupScrollTop)
  await expect.poll(() => procurementFrame.evaluate((node) => node.scrollHeight)).not.toBe(heightBefore)
  const afterCollapse = await procurementFrame.evaluate((element) => {
    const outerScroll = document.querySelector<HTMLElement>('.page-content-scroll')!
    const innerScroll = element.querySelector<HTMLElement>('[data-slot="table-scroll"]')!
    const header = element.querySelector<HTMLElement>('thead th')!
    const needsOffset = getComputedStyle(innerScroll).overflowY === 'hidden'
    return { delta: header.getBoundingClientRect().top - outerScroll.getBoundingClientRect().top, offset: Number.parseFloat(header.style.top || '0'), expectedOffset: needsOffset ? Math.max(0, outerScroll.getBoundingClientRect().top - innerScroll.getBoundingClientRect().top) : 0, outerScrollTop: outerScroll.scrollTop, outerTop: outerScroll.getBoundingClientRect().top, innerTop: innerScroll.getBoundingClientRect().top, headerTop: header.getBoundingClientRect().top }
  })
  expect(afterCollapse.delta, JSON.stringify(afterCollapse)).toBeCloseTo(0, 0)
  expect(afterCollapse.offset).toBeCloseTo(afterCollapse.expectedOffset, 0)
  await visibleGroup.click()
  await expect(visibleGroup).toHaveAttribute('aria-expanded', expandedBefore ?? 'true')
  await expect.poll(() => procurementOuter.evaluate((node) => (node as HTMLElement).scrollTop)).toBe(groupScrollTop)
  await expect.poll(() => procurementFrame.evaluate((element) => {
    const outerScroll = document.querySelector<HTMLElement>('.page-content-scroll')!
    const header = element.querySelector<HTMLElement>('thead th')!
    return header.getBoundingClientRect().top - outerScroll.getBoundingClientRect().top
  })).toBeCloseTo(0, 0)
  const afterExpand = await procurementFrame.evaluate((element) => {
    const outerScroll = document.querySelector<HTMLElement>('.page-content-scroll')!
    const innerScroll = element.querySelector<HTMLElement>('[data-slot="table-scroll"]')!
    const header = element.querySelector<HTMLElement>('thead th')!
    const needsOffset = getComputedStyle(innerScroll).overflowY === 'hidden'
    return { delta: header.getBoundingClientRect().top - outerScroll.getBoundingClientRect().top, offset: Number.parseFloat(header.style.top || '0'), expectedOffset: needsOffset ? Math.max(0, outerScroll.getBoundingClientRect().top - innerScroll.getBoundingClientRect().top) : 0 }
  })
  expect(afterExpand.delta).toBeCloseTo(0, 0)
  expect(afterExpand.offset).toBeCloseTo(afterExpand.expectedOffset, 0)
})

test('six TableFrame routes keep one-pixel row dividers and whole-row hover colors', async ({ page }) => {
  test.setTimeout(120_000)
  const routes = [
    { key: 'online-products', url: 'http://127.0.0.1:4178/previews/item414-online-products/?rows=63&theme=', hash: '#ozon-online-products' },
    { key: 'orders', url: 'http://127.0.0.1:4179/previews/item410-ozon-orders/?rows=63&theme=', hash: '#ozon-orders' },
    { key: 'keywords', url: 'http://127.0.0.1:4185/previews/item410-keywords/?page=ozon-keywords&rows=63&fixture=normal&theme=', hash: '#ozon-keywords' },
    { key: 'product-master', url: 'http://127.0.0.1:4182/previews/item410-product-master/?rows=63&theme=', hash: '#catalog' },
    { key: 'procurement', url: 'http://127.0.0.1:4183/previews/item410-procurement/?desktop=1&rows=63&pageSize=20&theme=', hash: '#procurement' },
    { key: 'suppliers', url: 'http://127.0.0.1:4180/previews/item411-suppliers/?rows=63&theme=', hash: '#suppliers' },
  ] as const
  const measurements: Array<Record<string, unknown>> = []
  for (const route of routes) for (const theme of ['light', 'dark'] as const) {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${route.url}${theme}${route.hash}`, { waitUntil: 'domcontentloaded' })
    const frame = page.locator('[data-slot="table-frame"]:visible').first()
    await expect(frame).toBeVisible()
    const table = frame.locator('table').first()
    await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>('[data-slot="table-frame"]')].some((candidate) => candidate.offsetParent !== null && candidate.querySelectorAll('tbody tr:not([data-row-kind="group"])').length >= 2))
    const frameMetrics = await frame.evaluate((element) => {
      const rows = [...element.querySelectorAll<HTMLTableRowElement>('tbody tr:not([data-row-kind="group"])')]
      const firstCells = [...rows[0]!.querySelectorAll<HTMLTableCellElement>(':scope > td')]
      const secondCells = [...rows[1]!.querySelectorAll<HTMLTableCellElement>(':scope > td')]
      const lastCells = [...rows.at(-1)!.querySelectorAll<HTMLTableCellElement>(':scope > td')]
      const pagination = element.querySelector<HTMLElement>('[data-slot="pagination-bar"]')
      const footer = element.querySelector<HTMLElement>('[data-slot="table-footer"]')
      return {
        rows: rows.length,
        firstRowDividerWidth: getComputedStyle(firstCells[0]!).borderBottomWidth,
        firstRowDividerColor: getComputedStyle(firstCells[0]!).borderBottomColor,
        secondRowDividerWidth: getComputedStyle(secondCells[0]!).borderBottomWidth,
        lastRowDividerWidth: getComputedStyle(lastCells[0]!).borderBottomWidth,
        paginationTopWidth: pagination ? getComputedStyle(pagination).borderTopWidth : 'none',
        footerTopWidth: footer ? getComputedStyle(footer).borderTopWidth : 'none',
        footerTopStyle: footer ? getComputedStyle(footer).borderTopStyle : 'none',
        hasPagination: Boolean(pagination),
        cellCount: firstCells.length,
      }
    })
    expect(frameMetrics.rows, `${route.key} ${theme} data rows`).toBeGreaterThanOrEqual(2)
    expect(frameMetrics.firstRowDividerWidth, `${route.key} ${theme} first row border`).toBe('1px')
    expect(frameMetrics.secondRowDividerWidth, `${route.key} ${theme} adjacent row border`).toBe('1px')
    expect(frameMetrics.firstRowDividerColor, `${route.key} ${theme} divider must be visible`).not.toBe('rgba(0, 0, 0, 0)')
    expect(frameMetrics.lastRowDividerWidth, `${route.key} ${theme} final row/footer seam`).toBe(frameMetrics.hasPagination ? '0px' : '1px')
    if (frameMetrics.hasPagination) {
      expect(frameMetrics.footerTopWidth, `${route.key} ${theme} footer top border width`).toBe('1px')
      expect(frameMetrics.footerTopStyle, `${route.key} ${theme} footer top border style`).toBe('solid')
      expect(frameMetrics.paginationTopWidth, `${route.key} ${theme} footer child must not double the seam`).toBe('0px')
    }

    const secondRow = table.locator('tbody tr:not([data-row-kind="group"])').nth(1)
    const hoverCell = secondRow.locator('td:not([data-frozen-column]):not([data-frozen-first]):not([data-frozen-last])').first()
    const beforeHover = await secondRow.evaluate((row) => [...row.querySelectorAll<HTMLElement>(':scope > td')].map((cell) => getComputedStyle(cell).backgroundColor))
    await hoverCell.hover()
    const hovered = await secondRow.evaluate((row) => ({
      rowColor: getComputedStyle(row).backgroundColor,
      hoverToken: getComputedStyle(row).getPropertyValue('--table-hover-bg').trim(),
      cells: [...row.querySelectorAll<HTMLElement>(':scope > td')].map((cell) => getComputedStyle(cell).backgroundColor),
    }))
    const expectedToken = theme === 'light' ? 'rgba(0, 0, 0, 0.015)' : 'rgba(255, 255, 255, 0.03)'
    expect(hovered.hoverToken, `${route.key} ${theme} hover token`).toBe(expectedToken)
    expect(new Set(hovered.cells).size, `${route.key} ${theme} whole row uses one background ${JSON.stringify(hovered.cells)}`).toBe(1)
    for (const color of hovered.cells) {
      const match = color.match(/^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/)
      expect(match, `${route.key} ${theme} computed color syntax`).not.toBeNull()
      const [red, green, blue] = theme === 'light' ? [0, 0, 0] : [255, 255, 255]
      expect(match?.slice(1, 4).map(Number), `${route.key} ${theme} computed RGB`).toEqual([red, green, blue])
      const expectedAlpha = theme === 'light' ? 0.015 : 0.03
      expect(Math.abs(Number(match?.[4]) - expectedAlpha), `${route.key} ${theme} computed alpha quantization`).toBeLessThanOrEqual(1 / 255)
    }
    expect(hovered.cells[0], `${route.key} ${theme} frozen first cell follows hover`).toBe(hovered.cells[1])
    expect(hovered.cells.at(-1), `${route.key} ${theme} final cell follows hover`).toBe(hovered.cells[1])
    expect(hovered.cells[0]).not.toBe(beforeHover[0])
    expect(hovered.cells.at(-1)).not.toBe(beforeHover.at(-1))
    await secondRow.evaluate((row) => row.setAttribute('data-state', 'selected'))
    const selected = await secondRow.evaluate((row) => ({
      cells: [...row.querySelectorAll<HTMLElement>(':scope > td')].map((cell) => getComputedStyle(cell).backgroundColor),
      shadow: getComputedStyle(row).boxShadow,
    }))
    expect(new Set(selected.cells).size, `${route.key} ${theme} selected row remains neutral`).toBe(1)
    expect(selected.cells[0]).not.toBe(hovered.rowColor)
    expect(selected.shadow).toBe('none')
    if (route.key === 'keywords') {
      const ranking = page.locator('#keyword-ranking-table-frame')
      await expect(ranking).toBeVisible()
      const emptyFooter = ranking.locator('[data-slot="table-footer"]')
      await expect(emptyFooter).toHaveCount(1)
      await expect(emptyFooter).toBeHidden()
      const hiddenFooter = await emptyFooter.evaluate((element) => {
        const style = getComputedStyle(element)
        return { display: style.display, height: element.getBoundingClientRect().height, borderTopWidth: style.borderTopWidth }
      })
      expect(hiddenFooter).toEqual({ display: 'none', height: 0, borderTopWidth: '0px' })
      const rankingProxy = ranking.locator('[data-slot="hscroll-proxy"]')
      await expect(rankingProxy).toHaveCount(1)
      expect(await rankingProxy.evaluate((element) => ({ parent: element.parentElement?.dataset.slot, insideFooter: Boolean(element.closest('[data-slot="table-footer"]')) }))).toEqual({ parent: 'table-footer-proxy', insideFooter: false })
      const lastDivider = await ranking.locator('tbody tr').last().locator('td').first().evaluate((cell) => getComputedStyle(cell).borderBottomWidth)
      await expect(ranking.locator('[data-slot="pagination-bar"]')).toHaveCount(0)
      expect(lastDivider, 'keywords non-pagination table keeps a final row divider').toBe('1px')
      await page.setViewportSize({ width: 390, height: 844 })
      await ranking.scrollIntoViewIfNeeded()
      await expect.poll(() => rankingProxy.getAttribute('data-overflow')).toBe('true')
      const proxyBounds = await rankingProxy.boundingBox()
      expect(proxyBounds).not.toBeNull()
      await page.mouse.move(proxyBounds!.x + 8, proxyBounds!.y + 4)
      await page.mouse.down()
      await page.mouse.move(proxyBounds!.x + proxyBounds!.width - 8, proxyBounds!.y + 4, { steps: 5 })
      await page.mouse.up()
      await expect.poll(() => ranking.locator('[data-slot="table-scroll"]').evaluate((element) => (element as HTMLElement).scrollLeft)).toBeGreaterThan(0)
      await ranking.locator('[data-slot="table-scroll"]').evaluate((element) => { (element as HTMLElement).scrollLeft = 0 })
      await page.mouse.move(proxyBounds!.x + proxyBounds!.width / 2, proxyBounds!.y + 4)
      await page.mouse.wheel(180, 0)
      await expect.poll(() => ranking.locator('[data-slot="table-scroll"]').evaluate((element) => (element as HTMLElement).scrollLeft)).toBeGreaterThan(0)
      await ranking.locator('[data-slot="table-scroll"]').evaluate((element) => { (element as HTMLElement).scrollLeft = 0 })
      await rankingProxy.focus()
      await page.keyboard.press('End')
      await expect.poll(() => ranking.locator('[data-slot="table-scroll"]').evaluate((element) => (element as HTMLElement).scrollLeft)).toBeGreaterThan(0)
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.getByTestId('keyword-view-keyword').click()
      const serp = page.locator('#keyword-serp-table-frame-0')
      await expect(serp).toBeVisible()
      await expect(serp).toHaveAttribute('data-show-pagination', 'false')
      const summaryFooter = serp.locator('[data-slot="table-footer"]')
      await expect(summaryFooter).toBeVisible()
      await expect(summaryFooter.locator('[data-slot="pagination-bar"]')).toContainText('Top 10')
      await expect(summaryFooter.locator('[data-slot="pagination"]')).toHaveCount(0)
      expect(await serp.locator('[data-slot="hscroll-proxy"]').evaluate((element) => element.parentElement?.dataset.slot)).toBe('table-footer')
    }
    if (route.key === 'procurement') {
      const group = frame.locator('tbody tr[data-row-kind="group"]').first()
      await expect(group).toBeVisible()
      const groupBase = await group.evaluate((row) => ({
        cells: [...row.querySelectorAll<HTMLElement>(':scope > td')].map((cell) => getComputedStyle(cell).backgroundColor),
        borders: [...row.querySelectorAll<HTMLElement>(':scope > td')].map((cell) => ({ width: getComputedStyle(cell).borderBottomWidth, style: getComputedStyle(cell).borderBottomStyle })),
        expected: (() => {
          const probe = document.createElement('div')
          probe.style.backgroundColor = 'color-mix(in srgb, var(--background), var(--foreground) 1.6%)'
          row.append(probe)
          const color = getComputedStyle(probe).backgroundColor
          probe.remove()
          return color
        })(),
        info: getComputedStyle(row.querySelector<HTMLElement>('.order-group-frozen-info')!).backgroundColor,
      }))
      expect(new Set(groupBase.cells).size, 'procurement group base covers the row evenly').toBe(1)
      expect(groupBase.cells[0], 'procurement group keeps its 1.6% base token').toBe(groupBase.expected)
      const groupHoverTarget = group.locator('td.order-group-cell')
      await groupHoverTarget.hover()
      const groupHover = await group.evaluate((row) => ({
        cells: [...row.querySelectorAll<HTMLElement>(':scope > td')].map((cell) => getComputedStyle(cell).backgroundColor),
        borders: [...row.querySelectorAll<HTMLElement>(':scope > td')].map((cell) => ({ width: getComputedStyle(cell).borderBottomWidth, style: getComputedStyle(cell).borderBottomStyle })),
        info: getComputedStyle(row.querySelector<HTMLElement>('.order-group-frozen-info')!).backgroundColor,
        button: getComputedStyle(row.querySelector<HTMLElement>('[data-testid="procurement-order-collapse-trigger"]')!).backgroundColor,
        buttonShadow: getComputedStyle(row.querySelector<HTMLElement>('[data-testid="procurement-order-collapse-trigger"]')!).boxShadow,
      }))
      expect(new Set(groupHover.cells).size, `${theme} procurement group hover covers the full row`).toBe(1)
      for (const color of groupHover.cells) {
        const match = color.match(/^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/)
        expect(match, `${theme} procurement group computed color`).not.toBeNull()
        expect(match?.slice(1, 4).map(Number)).toEqual(theme === 'light' ? [0, 0, 0] : [255, 255, 255])
        expect(Math.abs(Number(match?.[4]) - (theme === 'light' ? 0.015 : 0.03))).toBeLessThanOrEqual(1 / 255)
      }
      for (const border of groupHover.borders) expect(border).toEqual({ width: '1px', style: 'solid' })
      expect(groupHover.info).toBe('rgba(0, 0, 0, 0)')
      expect(groupHover.button).toBe('rgba(0, 0, 0, 0)')
      expect(groupHover.buttonShadow).toBe('none')
      await page.mouse.move(4, 4)
    }
    measurements.push({ route: route.key, theme, ...frameMetrics, hover: hovered.cells[0], selected: selected.cells[0] })
    await page.mouse.move(4, 4)
  }
  console.log(`TABLEFRAME_ROW_VISUALS ${JSON.stringify(measurements)}`)
})
