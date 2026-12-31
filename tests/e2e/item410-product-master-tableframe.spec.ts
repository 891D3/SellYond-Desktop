import { expect, test, type Page } from '@playwright/test'

const widths = [1280, 1440, 1728, 1920, 2200, 2560]

/** 每轮都显式设置桌面视口、主题和合成行数，避免用已有浏览器状态推断结果。 */
async function openPreview(page: Page, width: number, rows: number, theme: 'light' | 'dark') {
  await page.setViewportSize({ width, height: 900 })
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
  await page.goto(`/previews/item410-product-master/?rows=${rows}&theme=${theme}#catalog`)
  await expect(page.getByRole('heading', { name: '商品主数据' })).toBeVisible()
  await expect(page.getByTestId('product-master-data-table')).toBeVisible()
}

// 真实 Range/BBox 检查以列头文本为基准，覆盖固定列、价格组和宽屏弹性列。
test('Item 410 product master TableFrame widths, cell geometry and elastic frozen name column', async ({ page }) => {
  test.setTimeout(180_000)
  let maxPriceEdgeDelta = 0
  let maxPriceGroupGap = 0
  for (const width of widths) {
    for (const theme of ['light', 'dark'] as const) {
      for (const rows of [4, 63]) {
        await openPreview(page, width, rows, theme)
        const frame = page.getByTestId('product-master-data-table-frame')
        const table = page.getByTestId('product-master-data-table')
        const shape = await frame.evaluate((element) => {
          const scrollport = element.querySelector<HTMLElement>('[data-slot="table-scroll"]')!
          const tableElement = element.querySelector<HTMLTableElement>('table')!
          const footer = element.querySelector<HTMLElement>('[data-slot="table-footer"]')!
          return {
            directTable: tableElement.parentElement === scrollport,
            footerSibling: scrollport.nextElementSibling === footer && footer.parentElement === element,
            widths: [...tableElement.querySelectorAll<HTMLElement>('thead th')].map((cell) => cell.getBoundingClientRect().width),
            tableWidth: tableElement.getBoundingClientRect().width,
            scrollWidth: scrollport.clientWidth,
            keys: [...tableElement.querySelectorAll<HTMLElement>('thead th')].map((cell) => cell.dataset.columnKey),
            aligns: [...tableElement.querySelectorAll<HTMLElement>('thead th')].map((cell) => getComputedStyle(cell).textAlign),
          }
        })
        expect(shape.directTable).toBe(true)
        expect(shape.footerSibling).toBe(true)
        expect(shape.widths).toHaveLength(9)
        expect(shape.widths[0]).toBeCloseTo(Math.max(288, shape.tableWidth - 1424), 0)
        expect(shape.widths.slice(1)).toEqual([176, 160, 160, 160, 160, 160, 160, 288])
        expect(shape.tableWidth).toBe(Math.max(1712, shape.scrollWidth))
        expect(shape.keys).toEqual(['product-name', 'product-code', 'sku-variants', 'specification', 'supplier-count', 'supplier-reference-price', 'channel-mapping', 'data-status', 'operation-info'])
        expect(shape.aligns).toEqual(['left', 'left', 'left', 'right', 'right', 'right', 'center', 'center', 'left'])

        const firstRow = table.locator('tbody tr').first()
        await expect(firstRow).toContainText('PD261200001')
        await expect(firstRow).toContainText('折叠收纳箱')
        expect(await firstRow.locator('.product-master-image').first().evaluate((image) => ({ width: image.getBoundingClientRect().width, height: image.getBoundingClientRect().height }))).toEqual({ width: 64, height: 64 })
        await expect(table.locator('tbody tr').nth(1)).toContainText('OZON')
        const geometry = await firstRow.evaluate((row) => {
          const cells = [...row.querySelectorAll<HTMLElement>(':scope > td')]
          const headers = [...row.closest('table')!.querySelectorAll<HTMLElement>('thead th')]
          const range = (node: Element) => { const text = document.createRange(); text.selectNodeContents(node); return text.getBoundingClientRect() }
          const price = cells[5]!.querySelector<HTMLElement>('.product-master-price')!
          const priceParts = [...price.children].map((node) => node.getBoundingClientRect())
          const operationLines = [...cells[8]!.querySelectorAll<HTMLElement>('.product-master-operation > span')]
          const badge = cells[7]!.querySelector<HTMLElement>('[data-slot="badge"]')!
          const enumControl = cells[6]!.querySelector<HTMLElement>('.product-channel-enum')!
          const specLines = [...cells[3]!.querySelectorAll<HTMLElement>(':scope > .product-master-specification > *')]
          const specRight = specLines.map((line) => range(line).right)
          const supplierRight = range(cells[4]!.querySelector('span')!).right
          const priceHeaderRight = range(headers[5]!).right
          return {
            priceHeaderRight,
            priceRight: price.getBoundingClientRect().right,
            priceGroupGaps: priceParts.slice(1).map((part, index) => part.left - priceParts[index]!.right),
            specHeaderRight: range(headers[3]!).right,
            specRight,
            supplierHeaderRight: range(headers[4]!).right,
            supplierRight,
            statusHeaderCenter: range(headers[7]!).left + range(headers[7]!).width / 2,
            statusCenter: badge.getBoundingClientRect().left + badge.getBoundingClientRect().width / 2,
            enumCenter: enumControl.getBoundingClientRect().left + enumControl.getBoundingClientRect().width / 2,
            enumCellCenter: cells[6]!.getBoundingClientRect().left + cells[6]!.getBoundingClientRect().width / 2,
            operationLineCount: operationLines.length,
            operationText: operationLines.map((line) => line.textContent?.trim()),
            operationClipped: cells[8]!.scrollWidth > cells[8]!.clientWidth + 1,
          }
        })
        expect(Math.abs(geometry.priceHeaderRight - geometry.priceRight)).toBeLessThanOrEqual(1)
        expect(geometry.priceGroupGaps.every((gap) => gap <= 4 && gap >= 0)).toBe(true)
        expect(geometry.specRight.every((right) => Math.abs(geometry.specHeaderRight - right) <= 1)).toBe(true)
        expect(Math.abs(geometry.supplierHeaderRight - geometry.supplierRight)).toBeLessThanOrEqual(1)
        expect(Math.abs(geometry.statusHeaderCenter - geometry.statusCenter)).toBeLessThanOrEqual(1)
        expect(Math.abs(geometry.enumCenter - geometry.enumCellCenter)).toBeLessThanOrEqual(1)
        expect(geometry.operationLineCount).toBe(2)
        expect(geometry.operationText[0]).toMatch(/(?:创建时间|更新时间)：/)
        expect(geometry.operationText[1]).toContain('最后操作人：')
        expect(geometry.operationClipped).toBe(false)
        maxPriceEdgeDelta = Math.max(maxPriceEdgeDelta, Math.abs(geometry.priceHeaderRight - geometry.priceRight))
        maxPriceGroupGap = Math.max(maxPriceGroupGap, ...geometry.priceGroupGaps)

        const scroll = frame.locator('[data-slot="table-scroll"]')
        const before = await table.evaluate((element) => {
          const first = element.querySelector<HTMLElement>('tbody td[data-frozen-column="0"]')!
          const second = element.querySelector<HTMLElement>('tbody td[data-frozen-column="1"]')!
          return { firstWidth: first.getBoundingClientRect().width, firstLeft: first.getBoundingClientRect().left, firstRight: first.getBoundingClientRect().right, secondLeft: second.getBoundingClientRect().left, divider: getComputedStyle(second, '::after').content }
        })
        const scrollBox = await scroll.boundingBox()
        expect(scrollBox).not.toBeNull()
        expect(Math.abs(before.firstLeft - scrollBox!.x)).toBeLessThanOrEqual(1)
        expect(Math.abs(before.secondLeft - before.firstRight)).toBeLessThanOrEqual(1)
        expect(before.firstWidth).toBeCloseTo(Math.max(288, (await table.boundingBox())!.width - 1424), 0)
        expect(before.divider).toBe('none')
        const scrollLimit = await scroll.evaluate((node) => node.scrollWidth - node.clientWidth)
        if (scrollLimit <= 1) continue
        const horizontalTarget = Math.min(120, scrollLimit)
        await scroll.evaluate((node, target) => { (node as HTMLElement).scrollLeft = target; node.dispatchEvent(new Event('scroll')) }, horizontalTarget)
        await expect.poll(() => scroll.evaluate((node) => (node as HTMLElement).scrollLeft)).toBe(horizontalTarget)
        await expect(frame).toHaveAttribute('data-x-scrolled', 'true')
        const after = await table.evaluate((element) => {
          const first = element.querySelector<HTMLElement>('tbody td[data-frozen-column="0"]')!
          const second = element.querySelector<HTMLElement>('tbody td[data-frozen-column="1"]')!
          return { firstLeft: first.getBoundingClientRect().left, firstRight: first.getBoundingClientRect().right, secondLeft: second.getBoundingClientRect().left, divider: getComputedStyle(second, '::after').width }
        })
        expect(Math.abs(after.firstLeft - scrollBox!.x)).toBeLessThanOrEqual(1)
        expect(Math.abs(after.secondLeft - after.firstRight)).toBeLessThanOrEqual(1)
        expect(after.divider).toBe('1px')
      }
    }
  }
  console.log(`Item 410 measured ${widths.join('/')}px, Light/Dark and rows=4/63: max price edge delta=${maxPriceEdgeDelta.toFixed(2)}px; max price label/value gap=${maxPriceGroupGap.toFixed(2)}px.`)
})

// 空态保持原生表格和 sibling footer，分别核验初次无资料、筛选无匹配与隐藏页签隔离。
test('Item 410 zero rows retain frame and footer, distinguish empty variants, and preserve keepMounted isolation', async ({ page }) => {
  await openPreview(page, 1440, 0, 'light')
  const frame = page.getByTestId('product-master-data-table-frame')
  await expect(frame).toBeVisible()
  await expect(page.getByTestId('product-master-empty-row')).toContainText('暂无商品档案')
  await expect(page.getByTestId('product-master-empty-row')).toContainText('新建商品')
  await expect(page.getByTestId('product-master-empty-row')).toContainText('表格导入')
  await expect(frame.locator('[data-slot="table-footer"]')).toContainText('0 个商品')
  await expect(frame.locator('[data-slot="table-footer"]')).toContainText('0–0 条')
  await expect(frame.getByRole('link', { name: '第 1 页' })).toHaveAttribute('aria-disabled', 'true')
  const proxy = frame.locator('[data-slot="hscroll-proxy"]')
  await expect(proxy).toBeHidden()
  expect(await proxy.evaluate((node) => (node as HTMLElement).getBoundingClientRect().height)).toBe(0)
  const emptyGeometry = await frame.evaluate((element) => {
    const scroll = element.querySelector<HTMLElement>('[data-slot="table-scroll"]')!
    const copy = element.querySelector<HTMLElement>('.product-master-empty-copy')!.getBoundingClientRect()
    const scrollBox = scroll.getBoundingClientRect()
    return { height: element.querySelector<HTMLElement>('[data-testid="product-master-empty-row"] td')!.getBoundingClientRect().height, copyLeft: copy.left, copyWidth: copy.width, scrollLeft: scrollBox.left, scrollWidth: scrollBox.width, centerDelta: Math.abs(copy.left + copy.width / 2 - (scrollBox.left + scrollBox.width / 2)) }
  })
  expect(emptyGeometry.height).toBeGreaterThanOrEqual(180)
  expect(emptyGeometry.centerDelta).toBeLessThanOrEqual(1)
  await expect(frame.getByRole('link', { name: '下一页' })).toHaveAttribute('aria-disabled', 'true')

  await openPreview(page, 1440, 4, 'dark')
  await page.getByLabel('搜索商品').fill('no synthetic product matches')
  await expect(page.getByTestId('product-master-empty-row')).toContainText('没有符合条件的商品')
  await expect(page.getByTestId('product-master-empty-row')).toContainText('清除筛选')
  await expect(page.getByTestId('product-master-empty-row')).not.toContainText('新建商品')
  await page.getByRole('button', { name: '清除筛选' }).click()
  await expect(page.getByTestId('product-master-data-table').locator('tbody tr')).toHaveCount(4)

  const navigation = page.getByRole('navigation', { name: '主菜单' })
  const dataGroup = navigation.getByRole('button', { name: '主数据管理', exact: true })
  if (await dataGroup.getAttribute('aria-expanded') !== 'true') await dataGroup.click()
  const scrollport = frame.locator('[data-slot="table-scroll"]')
  const shellScroll = page.locator('[data-slot="page-content-scroll"]')
  await scrollport.evaluate((node) => { (node as HTMLElement).scrollLeft = 120; node.dispatchEvent(new Event('scroll')) })
  await navigation.getByRole('link', { name: '供应商主数据', exact: true }).click()
  await expect(page.getByRole('heading', { name: '供应商主数据' })).toBeVisible()
  expect(await frame.evaluate((element) => ({ hidden: element.closest('[hidden]') !== null, scrollWidth: element.scrollWidth }))).toMatchObject({ hidden: true, scrollWidth: 0 })
  const activeMetrics = await shellScroll.evaluate((node) => ({ width: node.clientWidth, scrollWidth: node.scrollWidth }))
  expect(activeMetrics.scrollWidth).toBe(activeMetrics.width)

  await openPreview(page, 1440, 0, 'dark')
  await expect(page.getByTestId('product-master-empty-row')).toContainText('暂无商品档案')
  await expect(page.getByTestId('product-master-data-table-frame').locator('[data-slot="hscroll-proxy"]')).toBeHidden()
})

// 同时滚动 AppShell 纵向视口和 TableFrame 横向视口，确认每个可见表头仍可命中。
test('Item 410 all visible headers remain hit-testable during combined scroll', async ({ page }) => {
  await openPreview(page, 1440, 63, 'light')
  const frame = page.getByTestId('product-master-data-table-frame')
  const shellScroll = page.locator('[data-slot="page-content-scroll"]')
  const tableScroll = frame.locator('[data-slot="table-scroll"]')
  await shellScroll.evaluate((node) => { (node as HTMLElement).scrollTop = 240 })
  await tableScroll.evaluate((node) => { (node as HTMLElement).scrollLeft = 120; node.dispatchEvent(new Event('scroll')) })
  await expect.poll(() => shellScroll.evaluate((node) => (node as HTMLElement).scrollTop)).toBe(240)
  await expect.poll(() => tableScroll.evaluate((node) => (node as HTMLElement).scrollLeft)).toBe(120)
  const result = await frame.evaluate((element) => {
    const table = element.querySelector<HTMLTableElement>('table')!
    const scroll = element.querySelector<HTMLElement>('[data-slot="table-scroll"]')!.getBoundingClientRect()
    const visibleHeaders = [...table.querySelectorAll<HTMLElement>('thead th')].filter((header) => {
      const rect = header.getBoundingClientRect()
      return rect.right > scroll.left && rect.left < scroll.right
    })
    const secondFrozenRight = table.querySelector<HTMLElement>('thead th[data-frozen-column="1"]')!.getBoundingClientRect().right
    return {
      scrollTop: document.querySelector<HTMLElement>('[data-slot="page-content-scroll"]')!.scrollTop,
      scrollLeft: element.querySelector<HTMLElement>('[data-slot="table-scroll"]')!.scrollLeft,
      headerCount: visibleHeaders.length,
      hits: visibleHeaders.map((header) => {
        const rect = header.getBoundingClientRect()
        const textRange = document.createRange()
        textRange.selectNodeContents(header)
        const textRect = textRange.getBoundingClientRect()
        const pointX = header.dataset.columnKey === 'sku-variants' ? Math.max(textRect.left + textRect.width / 2, secondFrozenRight + 1) : textRect.left + textRect.width / 2
        const x = Math.min(scroll.right - 1, Math.max(scroll.left + 1, pointX))
        const y = Math.max(rect.top + 1, textRect.top + textRect.height / 2)
        const hit = document.elementFromPoint(x, y)
        return hit?.closest('th') === header
      }),
    }
  })
  expect(result.scrollTop).toBe(240)
  expect(result.scrollLeft).toBe(120)
  expect(result.headerCount).toBeGreaterThan(0)
  expect(result.hits).toEqual(Array(result.headerCount).fill(true))
})

test('渠道映射表头与单元格内容中心对齐', async ({ page }) => {
  await openPreview(page, 1440, 63, 'light')
  const frame = page.getByTestId('product-master-data-table-frame')
  const centers = await frame.evaluate((element) => {
    const table = element.querySelector<HTMLTableElement>('table')!
    const header = table.querySelector<HTMLElement>('thead th[data-column-key="channel-mapping"]')!
    const cell = table.querySelector<HTMLElement>('tbody tr.product-master-row td:nth-child(7)')!
    const center = (node: HTMLElement) => { const box = node.getBoundingClientRect(); return box.left + box.width / 2 }
    return { header: center(header), cell: center(cell), delta: Math.abs(center(header) - center(cell)) }
  })
  expect(centers.delta).toBeLessThanOrEqual(1)
})
