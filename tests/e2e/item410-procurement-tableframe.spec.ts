import { expect, test, type Page } from '@playwright/test'

const widths = [1280, 1440, 2200, 2560]

async function openPreview(page: Page, width: number, rows: number, theme: 'light' | 'dark', expectRows = true) {
  await page.setViewportSize({ width, height: 900 })
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
  await page.goto(`/previews/item410-procurement/?desktop=1&rows=${rows}&pageSize=20&theme=${theme}#procurement`)
  await expect(page.getByRole('heading', { name: '采购单据' })).toBeAttached()
  if (expectRows) await expect(page.getByTestId('procurement-orders-table')).toBeVisible({ timeout: 15_000 })
}

test('采购订单七列尺寸、金额右缘和冻结列在桌面明暗主题一致', async ({ page }) => {
  test.setTimeout(180_000)
  const failedRequests: string[] = []
  const consoleErrors: string[] = []
  page.on('requestfailed', (request) => failedRequests.push(request.url()))
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()) })
  for (const width of widths) for (const theme of ['light', 'dark'] as const) {
    await openPreview(page, width, 63, theme)
    const frame = page.getByTestId('procurement-orders-table-frame')
    const table = page.getByTestId('procurement-orders-table')
    const metrics = await table.evaluate((element) => {
      const headers = [...element.querySelectorAll<HTMLElement>('thead th')]
      const row = element.querySelector<HTMLElement>('tbody tr[data-testid="procurement-order-line"]')!
      const cells = [...row.querySelectorAll<HTMLElement>(':scope > td')]
      const textBox = (node: Element) => { const range = document.createRange(); range.selectNodeContents(node); return range.getBoundingClientRect() }
      const scroll = element.closest('[data-slot="table-scroll"]')!
      const frozen = [...element.querySelectorAll<HTMLElement>('tbody tr[data-testid="procurement-order-line"] td[data-frozen-column]')].slice(0, 2)
      return {
        widths: headers.map((cell) => cell.getBoundingClientRect().width),
        keys: headers.map((cell) => cell.dataset.columnKey),
        aligns: headers.map((cell) => getComputedStyle(cell).textAlign),
        tableWidth: element.getBoundingClientRect().width,
        viewportWidth: scroll.clientWidth,
        firstFrozen: frozen[0]!.getBoundingClientRect().left,
        secondFrozen: frozen[1]!.getBoundingClientRect().left,
        firstFrozenRight: frozen[0]!.getBoundingClientRect().right,
        amountHeaderRight: textBox(headers[5]!).right,
        amountValueRight: textBox(cells[5]!.querySelector('.procurement-amt-main')!).right,
        amountLabelGap: cells[5]!.querySelector('.procurement-amt-main')!.getBoundingClientRect().left - cells[5]!.querySelector('.procurement-amount-primary > small')!.getBoundingClientRect().right,
      }
    })
    expect(metrics.keys).toEqual(['select', 'product', 'sku', 'attributes', 'quantity', 'amount', 'fulfillment'])
    expect(metrics.widths[0]).toBeCloseTo(40, 0)
    expect(metrics.widths.slice(2)).toEqual([136, 112, 84, 165, 112])
    expect(metrics.widths[1]).toBeGreaterThanOrEqual(280)
    expect(metrics.tableWidth).toBeGreaterThanOrEqual(929)
    expect(metrics.aligns).toEqual(['center', 'left', 'center', 'left', 'right', 'right', 'center'])
    expect(Math.abs(metrics.firstFrozen - (await frame.locator('[data-slot="table-scroll"]').boundingBox())!.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(metrics.secondFrozen - metrics.firstFrozenRight)).toBeLessThanOrEqual(1)
    expect(Math.abs(metrics.amountHeaderRight - metrics.amountValueRight)).toBeLessThanOrEqual(1)
    expect(metrics.amountLabelGap).toBeLessThanOrEqual(4)
    const logo = await page.locator('.brand-mark').evaluate((image: HTMLImageElement) => ({ loaded: image.complete, naturalWidth: image.naturalWidth, source: new URL(image.src).pathname }))
    expect(logo.loaded).toBe(true)
    expect(logo.naturalWidth).toBeGreaterThan(0)
    expect(logo.source).toBe('/previews/item410-procurement/sellyond-globe-arrow.png')
    const imageWidths = await page.locator('img').evaluateAll((images) => images.map((image) => (image as HTMLImageElement).naturalWidth))
    expect(imageWidths.every((naturalWidth) => naturalWidth > 0)).toBe(true)
  }
  expect(failedRequests).toEqual([])
  expect(consoleErrors).toEqual([])
})

test('采购主行将 1688 供应商文本与操作控件紧邻并整体贴右', async ({ page }) => {
  test.setTimeout(120_000)
  for (const width of [800, 1440]) for (const theme of ['light', 'dark'] as const) {
    await openPreview(page, width, 63, theme)
    if (width < 1000) {
      const scroll = page.getByTestId('procurement-orders-table-frame').locator('[data-slot="table-scroll"]')
      await scroll.evaluate((node) => { const element = node as HTMLElement; element.scrollLeft = element.scrollWidth - element.clientWidth; element.dispatchEvent(new Event('scroll')) })
    }
    const geometry = await page.getByTestId('procurement-orders-table').evaluate((table) => {
      const groups = [...table.querySelectorAll<HTMLElement>('tbody tr[data-testid="procurement-order-group"]')]
      return groups.map((row) => {
        const supplier = row.querySelector<HTMLElement>('[data-testid="procurement-order-source-supplier"]')
        const cluster = row.querySelector<HTMLElement>('[data-testid="procurement-order-source-actions"]')
        const actions = row.querySelector<HTMLElement>('[data-testid="procurement-order-group-actions"]')
        const controls = actions?.querySelectorAll('button,[role="combobox"]').length ?? 0
        if (!supplier || !cluster || !actions || controls === 0) return null
        const supplierBox = supplier.getBoundingClientRect()
        const actionBox = actions.getBoundingClientRect()
        const clusterBox = cluster.getBoundingClientRect()
        const cell = row.querySelector<HTMLTableCellElement>(':scope > td[data-order-header]')!
        const cellBox = cell.getBoundingClientRect()
        const contentBox = row.querySelector<HTMLElement>('[data-testid="procurement-order-group-content"]')!.getBoundingClientRect()
        const frozenRight = row.querySelector<HTMLElement>(':scope > td[data-frozen-column]')?.getBoundingClientRect().right ?? -Infinity
        return { code: row.dataset.orderCode, gap: actionBox.left - supplierBox.right, rightInset: cellBox.right - clusterBox.right, controls, supplierWidth: supplierBox.width, sourceInsideColspan: cell.colSpan === 6 && cell.contains(cluster), beyondFrozenBoundary: supplierBox.left >= frozenRight, cell: [cellBox.left, cellBox.right, cellBox.width], content: [contentBox.left, contentBox.right, contentBox.width], cluster: [clusterBox.left, clusterBox.right, clusterBox.width] }
      }).filter((item): item is NonNullable<typeof item> => item !== null)
    })
    expect(geometry.length).toBeGreaterThan(0)
    console.log(JSON.stringify({ width, theme, geometry }))
    expect(geometry.every((item) => item.sourceInsideColspan && item.beyondFrozenBoundary && item.supplierWidth >= 120 && item.gap >= 0 && item.gap <= 16 && item.rightInset >= 0 && item.rightInset <= 18)).toBe(true)
    const actions = page.getByTestId('procurement-order-group-actions').first()
    await actions.getByRole('combobox').first().click()
    await expect(page.getByRole('option').first()).toBeVisible()
    await page.keyboard.press('Escape')
    await page.screenshot({ path: `docs/project-memory/evidence/item-420-v17/summary-${width}-${theme}.png`, fullPage: true })
  }
})

test('复合滚动时表头命中 TH，订单编号在分组展开收起后保持原位', async ({ page }) => {
  await openPreview(page, 1024, 63, 'light')
  const frame = page.getByTestId('procurement-orders-table-frame')
  const table = page.getByTestId('procurement-orders-table')
  const scroll = frame.locator('[data-slot="table-scroll"]')
  await page.getByTestId('main-content-scroll').evaluate((node) => { (node as HTMLElement).scrollTop = 240 })
  await scroll.evaluate((node) => { (node as HTMLElement).scrollLeft = 120; node.dispatchEvent(new Event('scroll')) })
  await expect(frame).toHaveAttribute('data-x-scrolled', 'true')
  const hitResults = await table.evaluate((element) => {
    const headers = [...element.querySelectorAll<HTMLElement>('thead th')]
    const scrollport = element.closest<HTMLElement>('[data-slot="table-scroll"]')!
    const viewport = scrollport.getBoundingClientRect()
    const secondFrozenRight = headers[1]!.getBoundingClientRect().right
    return headers.map((header, index) => {
      const rect = header.getBoundingClientRect()
      const visibleLeft = Math.max(rect.left, viewport.left, index > 1 ? secondFrozenRight : viewport.left)
      const visibleRight = Math.min(rect.right, viewport.right)
      if (visibleRight - visibleLeft < 2 || rect.bottom <= viewport.top || rect.top >= viewport.bottom) return null
      const hit = document.elementFromPoint(visibleLeft + Math.min(8, (visibleRight - visibleLeft) / 2), Math.max(0, Math.min(innerHeight - 1, rect.top + rect.height / 2)))
      return { index, text: header.textContent, tag: hit?.tagName, header: hit === header || header.contains(hit) }
    }).filter((result) => result !== null)
  })
  expect(hitResults.length).toBeGreaterThan(3)
  expect(hitResults.every((result) => result?.header)).toBe(true)
  const visibleGroupIndex = await table.locator('tbody tr[data-testid="procurement-order-group"]').evaluateAll((rows) => rows.findIndex((row) => {
    const button = row.querySelector<HTMLElement>('[data-testid="procurement-order-collapse-trigger"]')
    if (!button) return false
    const rect = button.getBoundingClientRect()
    if (rect.top < 42 || rect.bottom > innerHeight) return false
    const code = row.querySelector<HTMLElement>('[data-testid="procurement-order-code"]')!
    const codeRect = code.getBoundingClientRect()
    const buttonHit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    const codeHit = document.elementFromPoint(codeRect.left + codeRect.width / 2, codeRect.top + codeRect.height / 2)
    return (buttonHit === button || button.contains(buttonHit)) && (codeHit === code || code.contains(codeHit))
  }))
  expect(visibleGroupIndex).toBeGreaterThanOrEqual(0)
  const visibleGroup = table.locator('tbody tr[data-testid="procurement-order-group"]').nth(visibleGroupIndex)
  const toggle = visibleGroup.getByTestId('procurement-order-collapse-trigger')
  const orderNumber = visibleGroup.getByTestId('procurement-order-code')
  const before = (await orderNumber.boundingBox())!.x
  const groupGeometry = await toggle.evaluate((button) => {
    const row = button.closest('tr')!
    const selectRight = row.querySelector<HTMLElement>(':scope > td:first-child')!.getBoundingClientRect().right
    const buttonRect = button.getBoundingClientRect()
    const code = row.querySelector<HTMLElement>('[data-testid="procurement-order-code"]')!
    const codeRect = code.getBoundingClientRect()
    const hitButton = document.elementFromPoint(buttonRect.left + buttonRect.width / 2, buttonRect.top + buttonRect.height / 2)
    const hitCode = document.elementFromPoint(codeRect.left + codeRect.width / 2, codeRect.top + codeRect.height / 2)
    const groupCell = row.querySelector<HTMLElement>(':scope > td[data-order-header]')!
    return { selectRight, buttonLeft: buttonRect.left, buttonRight: buttonRect.right, codeLeft: codeRect.left, buttonHit: hitButton === button || button.contains(hitButton), codeHit: hitCode === code || code.contains(hitCode) }
  })
  expect(groupGeometry.buttonLeft).toBeGreaterThanOrEqual(groupGeometry.selectRight - 1)
  expect(groupGeometry.codeLeft).toBeGreaterThan(groupGeometry.buttonRight - 1)
  expect(groupGeometry.buttonHit).toBe(true)
  expect(groupGeometry.codeHit).toBe(true)
  const groupScrollStates = []
  for (const target of [120, await scroll.evaluate((node) => (node as HTMLElement).scrollWidth - (node as HTMLElement).clientWidth)]) {
    await scroll.evaluate((node, value) => { (node as HTMLElement).scrollLeft = value; node.dispatchEvent(new Event('scroll')) }, target)
    groupScrollStates.push(await table.evaluate((element) => [...element.querySelectorAll<HTMLElement>('tbody tr[data-testid="procurement-order-group"]')].map((row) => {
      const button = row.querySelector<HTMLElement>('[data-testid="procurement-order-collapse-trigger"]')!
      const code = row.querySelector<HTMLElement>('[data-testid="procurement-order-code"]')!
      const firstCell = row.querySelector<HTMLElement>(':scope > td[data-column-key="select"]')!
      const buttonBox = button.getBoundingClientRect()
      const codeBox = code.getBoundingClientRect()
      const stickyHeaderBottom = Math.max(...[...element.querySelectorAll<HTMLElement>('thead th')].map((header) => header.getBoundingClientRect().bottom))
      const footerTop = element.closest<HTMLElement>('[data-slot="table-frame"]')!.querySelector<HTMLElement>('[data-slot="table-footer"]')!.getBoundingClientRect().top
      if (buttonBox.top < stickyHeaderBottom + 1 || buttonBox.bottom > innerHeight || buttonBox.bottom > footerTop) return null
      const visible = buttonBox.bottom > 42 && buttonBox.top < innerHeight
      const hitButton = document.elementFromPoint(buttonBox.left + buttonBox.width / 2, buttonBox.top + buttonBox.height / 2)
      const hitCode = document.elementFromPoint(codeBox.left + codeBox.width / 2, codeBox.top + codeBox.height / 2)
      return { code: code.textContent?.trim(), visible, left: buttonBox.left, codeLeft: codeBox.left, frozenRight: firstCell.getBoundingClientRect().right, buttonHit: hitButton === button || button.contains(hitButton), codeHit: hitCode === code || code.contains(hitCode) }
    }).filter((group): group is NonNullable<typeof group> => group !== null && group.visible)))
  }
  expect(groupScrollStates.flat().some((group) => group.code === 'CG20261200002')).toBe(true)
  expect(groupScrollStates.flat().every((group) => group.left >= group.frozenRight - 1 && group.codeLeft >= group.frozenRight - 1 && group.buttonHit && group.codeHit)).toBe(true)
  await toggle.click()
  const after = (await orderNumber.boundingBox())!.x
  expect(Math.abs(before - after)).toBeLessThanOrEqual(1)
  await expect(frame).toHaveAttribute('data-x-scrolled', 'true')
  const frozenDivider = await table.locator('tbody tr[data-testid="procurement-order-line"] td[data-frozen-last="true"]').first().evaluate((cell) => getComputedStyle(cell, '::after').width)
  expect(frozenDivider).toBe('1px')
})

test('主表 20 行分页、用途队列与映射记忆均使用 TableFrame，空态代理无高度', async ({ page }) => {
  await openPreview(page, 1440, 63, 'dark')
  await expect(page.getByTestId('procurement-order-line')).toHaveCount(20)
  const quantityOverflow = await page.getByTestId('procurement-orders-table').evaluate((table) => [...table.querySelectorAll<HTMLElement>('tbody tr[data-testid="procurement-order-line"] td:nth-child(5)')].map((cell) => [...cell.querySelectorAll<HTMLElement>('*'), cell].map((node) => ({ scroll: node.scrollWidth, client: node.clientWidth, right: node.getBoundingClientRect().right, cellRight: cell.getBoundingClientRect().right }))))
  const quantityFailures = quantityOverflow.flat().filter((item) => item.scroll > item.client + 1 || item.right > item.cellRight + 1)
  expect(quantityFailures).toEqual([])
  await expect(page.getByTestId('procurement-pagination-bar')).toContainText('第 1–10 笔')
  await page.getByRole('button', { name: /1688订单导入/ }).click()
  await expect(page.getByTestId('procurement-purpose-queue-frame')).toBeVisible()
  await expect(page.getByTestId('procurement-purpose-queue-table')).toBeVisible()
  await expect(page.getByTestId('procurement-purpose-queue-frame').locator('[data-slot="table-footer"]')).toBeVisible()
  await page.getByRole('button', { name: '关闭 1688 订单导入与用途清单' }).click()
  await page.getByRole('button', { name: /映射记忆管理/ }).click()
  await expect(page.getByTestId('procurement-memory-table-frame')).toBeVisible()
  await expect(page.getByTestId('procurement-memory-table-frame').locator('[data-slot="table-scroll"] table')).toBeVisible()
  await page.getByRole('button', { name: '关闭映射记忆管理' }).click()
  await openPreview(page, 1440, 0, 'light', false)
  const empty = await page.getByTestId('procurement-orders-table-frame').evaluate((frame) => ({ table: Boolean(frame.querySelector('table')), proxyHeight: frame.querySelector<HTMLElement>('[data-slot="hscroll-proxy"]')?.getBoundingClientRect().height ?? 0, emptyVisible: Boolean(frame.querySelector('[data-testid="procurement-empty-actions"]')) }))
  expect(empty).toEqual({ table: false, proxyHeight: 0, emptyVisible: true })
})

test('筛选空态和 keepMounted 页面切换保留各自滚动位置', async ({ page }) => {
  await openPreview(page, 1280, 36, 'light')
  const procurementFrame = page.getByTestId('procurement-orders-table-frame')
  const procurementScroll = procurementFrame.locator('[data-slot="table-scroll"]')
  await procurementScroll.evaluate((node) => { (node as HTMLElement).scrollLeft = 120; node.dispatchEvent(new Event('scroll')) })
  await page.getByRole('button', { name: '主数据管理' }).click()
  await page.getByRole('link', { name: '供应商主数据' }).click()
  await expect(page.getByRole('heading', { name: '供应商主数据' })).toBeAttached()
  const supplierFrame = page.getByTestId('supplier-master-data-table-frame')
  await expect(supplierFrame).toBeVisible()
  const activeOuter = page.getByTestId('main-content-scroll')
  const outerBefore = await activeOuter.evaluate((node) => { const box = node.getBoundingClientRect(); const style = getComputedStyle(node); return { width: box.width, height: box.height, padding: [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft], overflowX: style.overflowX, overflowY: style.overflowY } })
  const activeScrollTop = await activeOuter.evaluate((node) => (node as HTMLElement).scrollTop)
  await expect(procurementFrame).toBeHidden()
  expect(await procurementScroll.evaluate((node) => (node as HTMLElement).scrollLeft)).toBe(0)
  const outerAfter = await activeOuter.evaluate((node) => { const box = node.getBoundingClientRect(); const style = getComputedStyle(node); return { width: box.width, height: box.height, padding: [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft], overflowX: style.overflowX, overflowY: style.overflowY, scrollTop: (node as HTMLElement).scrollTop } })
  expect(outerAfter).toMatchObject({ ...outerBefore, scrollTop: activeScrollTop })
  await page.getByRole('tab', { name: '采购单据' }).click()
  await expect(procurementFrame).toBeVisible()
  expect(await procurementScroll.evaluate((node) => (node as HTMLElement).scrollLeft)).toBe(0)

  await openPreview(page, 1280, 36, 'light')
  await page.getByRole('textbox', { name: '关键词' }).fill('no-such-synthetic-row')
  await expect(page.getByText('筛选无匹配')).toBeVisible()
  const proxyHeight = await page.getByTestId('procurement-orders-table-frame').evaluate((frame) => frame.querySelector<HTMLElement>('[data-slot="hscroll-proxy"]')?.getBoundingClientRect().height ?? 0)
  expect(proxyHeight).toBe(0)
})

test('采购预览裸路径默认进入采购单据页', async ({ page }) => {
  await page.goto('/previews/item410-procurement/')
  await expect(page).toHaveURL(/#procurement-orders$/)
  await expect(page.getByRole('tab', { name: '采购单据' })).toHaveAttribute('aria-selected', 'true')
})

test('采购行选中不拼接灰底且分组冻结内容保持透明', async ({ page }) => {
  await openPreview(page, 1440, 63, 'light')
  const line = page.getByTestId('procurement-order-line').first()
  await expect(line).toBeVisible()
  await expect(line.getByText(/^采纳：/)).toHaveCount(0)
  await expect(line.getByTestId('procurement-source-quantity-status')).toHaveCount(0)
  const checkbox = line.getByRole('checkbox').first()
  await checkbox.check()
  const cellBackgrounds = await line.locator('td').evaluateAll((cells) => cells.map((cell) => ({ className: cell.className, background: getComputedStyle(cell).backgroundColor })))
  const lineBackgrounds = [...new Set(cellBackgrounds.map((cell) => cell.background))]
  expect(lineBackgrounds).toHaveLength(1)
  const group = page.getByTestId('procurement-order-group').first()
  const groupBackgrounds = await group.evaluate((row) => {
    const cells = [...row.querySelectorAll<HTMLElement>('td')]
    const frozenInfo = row.querySelector<HTMLElement>('[data-testid="procurement-order-group-frozen-info"]')!
    return [...cells, frozenInfo].map((cell) => ({ className: cell.className, background: getComputedStyle(cell).backgroundColor, shadow: getComputedStyle(cell).boxShadow }))
  })
  expect(new Set(groupBackgrounds.slice(0, -1).map((cell) => cell.background)).size).toBe(1)
  expect(groupBackgrounds.at(-1)?.background).toBe('rgba(0, 0, 0, 0)')
  await page.screenshot({ path: 'test-results/item410-procurement-selected-and-group-backgrounds.png', fullPage: true })
})

test('采购分组默认与 hover 背景跨主题视口一致，冻结信息随横纵滚动保持连续', async ({ page }) => {
  for (const width of [800, 1440]) for (const theme of ['light', 'dark'] as const) {
    await openPreview(page, width, 63, theme)
    const frame = page.getByTestId('procurement-orders-table-frame')
    const table = page.getByTestId('procurement-orders-table')
    const row = page.getByTestId('procurement-order-group').first()
    const frozenInfo = row.getByTestId('procurement-order-group-frozen-info')
    const scrollport = frame.locator('[data-slot="table-scroll"]')
    const outerScrollport = page.getByTestId('main-content-scroll')

    const initial = await row.evaluate((element) => {
      const cells = [...element.querySelectorAll<HTMLElement>(':scope > td')]
      const frozen = element.querySelector<HTMLElement>('[data-testid="procurement-order-group-frozen-info"]')!
      return { backgrounds: cells.map((cell) => getComputedStyle(cell).backgroundColor), frozenBackground: getComputedStyle(frozen).backgroundColor }
    })
    expect(new Set(initial.backgrounds).size, `${theme} ${width}px default group cells share one background`).toBe(1)
    expect(initial.frozenBackground).toBe('rgba(0, 0, 0, 0)')

    await row.hover({ position: { x: Math.min(width - 80, 360), y: 18 } })
    const hovered = await row.evaluate((element) => {
      const cells = [...element.querySelectorAll<HTMLElement>(':scope > td')]
      const frozen = element.querySelector<HTMLElement>('[data-testid="procurement-order-group-frozen-info"]')!
      return { backgrounds: cells.map((cell) => getComputedStyle(cell).backgroundColor), frozenBackground: getComputedStyle(frozen).backgroundColor }
    })
    expect(new Set(hovered.backgrounds).size, `${theme} ${width}px hover covers all group cells`).toBe(1)
    expect(hovered.backgrounds[0]).not.toBe(initial.backgrounds[0])
    expect(hovered.frozenBackground).toBe('rgba(0, 0, 0, 0)')

    const readFrozenPosition = () => frozenInfo.evaluate((element) => {
      const scrollportBox = element.closest<HTMLElement>('[data-slot="table-scroll"]')!.getBoundingClientRect()
      const firstFrozenCell = element.closest('table')!.querySelector<HTMLElement>('[data-frozen-column="0"]')!
      const frozenRight = element.getBoundingClientRect().right
      const secondFrozenRight = element.closest('table')!.querySelector<HTMLElement>('thead th:nth-child(2)')!.getBoundingClientRect().right
      return { frozenLeft: element.getBoundingClientRect().left, relativeLeft: element.getBoundingClientRect().left - scrollportBox.left, frozenRight, computedLeft: getComputedStyle(element).left, firstFrozenWidth: firstFrozenCell.getBoundingClientRect().width, firstFrozenRight: firstFrozenCell.getBoundingClientRect().right, secondFrozenRight, scrollportLeft: scrollportBox.left, scrollportWidth: scrollportBox.width }
    })
    const hasHorizontalOverflow = await scrollport.evaluate((element) => element.scrollWidth > element.clientWidth + 1)
    if (hasHorizontalOverflow) {
      await scrollport.evaluate((element) => { (element as HTMLElement).scrollLeft = 160; element.dispatchEvent(new Event('scroll')) })
      await expect(frame).toHaveAttribute('data-x-scrolled', 'true')
    }
    const frozenAfterHorizontalScroll = await readFrozenPosition()
    if (hasHorizontalOverflow) expect(Math.abs(frozenAfterHorizontalScroll.relativeLeft - Number.parseFloat(frozenAfterHorizontalScroll.computedLeft))).toBeLessThanOrEqual(1)
    await outerScrollport.evaluate((element) => { (element as HTMLElement).scrollTop = 180 })
    const frozenAfterVerticalScroll = await readFrozenPosition()
    expect(Math.abs(frozenAfterVerticalScroll.relativeLeft - frozenAfterHorizontalScroll.relativeLeft), JSON.stringify({ theme, width, frozenAfterHorizontalScroll, frozenAfterVerticalScroll })).toBeLessThanOrEqual(1)
    expect(await table.locator('thead th').first().evaluate((element) => getComputedStyle(element).position)).toBe('sticky')
    console.log(`${theme} ${width}px group: default=${initial.backgrounds[0]}, hover=${hovered.backgrounds[0]}, frozen-child=${hovered.frozenBackground}, sticky-left=${frozenAfterVerticalScroll.relativeLeft}px`)
  }
})
