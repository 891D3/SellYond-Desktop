import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

type Fixture = { admin: { email: string; password: string }; organizationId: string }
const evidenceDirectory = resolve(process.cwd(), 'test-results/item333')

async function fixture() {
  return JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
}

/** 用项目每轮真实 E2E 合成账号登录，保证布局检查走正式页面与 API。 */
async function login(page: Page, state: Fixture) {
  await page.goto('/')
  await page.getByLabel('邮箱').fill(state.admin.email)
  await page.getByLabel('密码').fill(state.admin.password)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: 15_000 })
}

/** 为目录和 Ozon 页面建立最小合成记录，以显示真实列表及分页栏。 */
async function seedCatalogAndStore(page: Page, state: Fixture) {
  const suffix = randomBytes(8).toString('hex')
  const productStatus = await page.evaluate(async ({ organizationId, sourceKey }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `Item 333 ${sourceKey}`, nameZh: `Item 333 商品 ${sourceKey}`, sourceKey, skus: [{ variantAttributes: {}, unitCode: 'pcs' }] }),
    })
    return response.status
  }, { organizationId: state.organizationId, sourceKey: `item333-${suffix}` })
  expect(productStatus).toBe(201)

  await page.goto('/#channels')
  await expect(page.getByRole('tabpanel', { name: '店铺主数据' })).toBeVisible({ timeout: 15_000 })
  await page.getByRole('button', { name: '新增店铺', exact: true }).click()
  await page.getByLabel('店铺显示名称').fill(`Item 333 店铺 ${suffix}`)
  await page.getByLabel('Client ID').fill(`synthetic-item333-${suffix}`)
  await page.getByLabel('API Key').fill(`synthetic-item333-key-${suffix}`)
  const responsePromise = page.waitForResponse((response) => (
    response.request().method() === 'POST'
    && response.url().endsWith(`/api/organizations/${state.organizationId}/channel-accounts/ozon`)
  ))
  await page.getByRole('button', { name: '验证并连接' }).click()
  expect((await responsePromise).status()).toBe(201)
  await expect(page.getByRole('dialog')).toHaveCount(0)
}

test('Item 333 catalog pagination aligns to the table frame and compact controls', async ({ page }) => {
  test.setTimeout(120_000)
  await mkdir(evidenceDirectory, { recursive: true })
  const state = await fixture()
  await page.setViewportSize({ width: 1440, height: 900 })
  await login(page, state)
  await seedCatalogAndStore(page, state)

  const workspacePages = [
    ['catalog', '商品主数据'],
    ['suppliers', '供应商主数据'],
    ['workbench', '工作台'],
    ['organization', '组织资料'],
    ['procurement-orders', '采购单据'],
    ['ozon-online-products', '在线商品'],
    ['ozon-orders', '订单管理'],
  ] as const
  const pageTabMeasurements = [] as Array<{ page: string; listHeight: number; tabHeights: number[] }>
  for (const [route, name] of workspacePages) {
    await page.goto(`/#${route}`)
    await expect(page.getByRole('tabpanel', { name })).toBeVisible({ timeout: 15_000 })
    const measurement = await page.locator('.page-tabs-list').evaluate((list) => ({
      listHeight: Math.round(list.getBoundingClientRect().height * 100) / 100,
      tabHeights: [...new Set([...list.querySelectorAll<HTMLElement>('[data-slot="tabs-tab"]')]
        .map((tab) => Math.round(tab.getBoundingClientRect().height * 100) / 100))].sort((left, right) => left - right),
    }))
    expect(measurement.listHeight, `${name} page tab strip stays 32px`).toBeCloseTo(32, 0)
    expect(measurement.tabHeights, `${name} internal tabs stay 28px`).toEqual([28])
    pageTabMeasurements.push({ page: name, ...measurement })
  }
  expect(pageTabMeasurements.map(({ listHeight, tabHeights }) => ({ listHeight, tabHeights })))
    .toEqual(workspacePages.map(() => ({ listHeight: 32, tabHeights: [28] })))

  await page.goto('/#catalog')
  const catalogPanel = page.getByRole('tabpanel', { name: '商品主数据' })
  await expect(catalogPanel).toBeVisible({ timeout: 15_000 })
  await expect(page.locator('.catalog-product-table')).toBeVisible({ timeout: 15_000 })
  await expect(catalogPanel.locator('[data-testid="loading-status"]')).toHaveCount(0, { timeout: 15_000 })
  const pagination = page.getByTestId('catalog-pagination')
  await expect(pagination).toBeVisible()
  const catalogGeometry = await page.evaluate(() => {
    const rect = (element: Element | null) => {
      if (!element) throw new Error('目录布局缺少被测元素')
      const box = element.getBoundingClientRect()
      return { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom }
    }
    const frame = document.querySelector<HTMLElement>('.catalog-product-table')?.closest<HTMLElement>('.prototype-table-frame')
    const table = frame?.querySelector<HTMLElement>('[data-slot="table-container"]')
    const bar = document.querySelector<HTMLElement>('[data-testid="catalog-pagination"]')
    const pageSize = bar?.querySelector<HTMLElement>('.catalog-page-size')
    const summary = bar?.querySelector<HTMLElement>('.catalog-pagination-summary')
    const controls = bar?.querySelector<HTMLElement>('.catalog-pagination-controls')
    const range = bar?.querySelector<HTMLElement>('.catalog-pagination-range')
    const search = document.querySelector<HTMLElement>('#product-search')
    const searchShell = search?.closest<HTMLElement>('[data-slot="input-group"], [data-slot="input-control"]')
    const completeness = document.querySelector<HTMLElement>('#product-completeness')
    const completenessTrigger = completeness?.closest<HTMLElement>('[data-slot="select-trigger"]')
    const pageSizeTrigger = bar?.querySelector<HTMLElement>('[data-slot="select-trigger"]')
    const buttons = [...document.querySelectorAll<HTMLElement>('.catalog-toolbar [data-slot="button"]')]
    if (!frame || !table || !bar || !pageSize || !summary || !controls || !range || !search || !searchShell || !completeness || !completenessTrigger || !pageSizeTrigger) {
      throw new Error('目录列表或分页控件尚未挂载')
    }
    const barStyle = getComputedStyle(bar)
    return {
      paginationInsideFrame: frame.contains(bar),
      paginationIsFinalChild: frame.lastElementChild === bar,
      tableBottom: table.getBoundingClientRect().bottom,
      paginationTop: bar.getBoundingClientRect().top,
      frameBottom: frame.getBoundingClientRect().bottom,
      frameRight: frame.getBoundingClientRect().right,
      searchShell: rect(searchShell),
      searchInput: rect(search),
      completenessSelect: rect(completenessTrigger),
      pageSizeSelect: rect(pageSizeTrigger),
      buttons: buttons.map((button) => ({ text: button.textContent?.trim(), ...rect(button) })),
      pageSize: rect(pageSize),
      summary: rect(summary),
      controls: rect(controls),
      range: rect(range),
      root: rect(bar),
      paginationStyle: {
        backgroundColor: barStyle.backgroundColor,
        padding: barStyle.padding,
        borderTopWidth: barStyle.borderTopWidth,
        borderTopStyle: barStyle.borderTopStyle,
        borderTopColor: barStyle.borderTopColor,
        borderRightWidth: barStyle.borderRightWidth,
        borderBottomWidth: barStyle.borderBottomWidth,
        borderLeftWidth: barStyle.borderLeftWidth,
        borderRadius: barStyle.borderRadius,
        color: barStyle.color,
        fontSize: barStyle.fontSize,
        lineHeight: barStyle.lineHeight,
        fontVariantNumeric: barStyle.fontVariantNumeric,
      },
    }
  })
  expect(catalogGeometry.paginationInsideFrame).toBe(true)
  expect(catalogGeometry.paginationIsFinalChild).toBe(true)
  expect(Math.abs(catalogGeometry.paginationTop - catalogGeometry.tableBottom)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(catalogGeometry.frameBottom - (catalogGeometry.paginationTop + 50))).toBeLessThanOrEqual(1)
  expect(catalogGeometry.searchShell.height).toBeCloseTo(28, 0)
  expect(catalogGeometry.searchShell.width).toBeCloseTo(384, 0)
  expect(catalogGeometry.searchInput.height).toBeCloseTo(26, 0)
  expect(catalogGeometry.completenessSelect.height).toBeCloseTo(28, 0)
  expect(catalogGeometry.pageSizeSelect.height).toBeCloseTo(28, 0)
  expect(catalogGeometry.pageSizeSelect.width).toBeCloseTo(100, 0)
  expect(catalogGeometry.buttons.length).toBe(2)
  expect(catalogGeometry.buttons.every((button) => Math.abs(button.height - 32) <= 0.5)).toBe(true)
  expect(catalogGeometry.pageSize.x).toBeLessThan(catalogGeometry.summary.x)
  expect(Math.abs(catalogGeometry.controls.x + catalogGeometry.controls.width / 2 - (catalogGeometry.root.x + catalogGeometry.root.width / 2))).toBeLessThan(1)
  expect(Math.abs(catalogGeometry.range.right - (catalogGeometry.root.right - 12))).toBeLessThanOrEqual(1)
  expect(catalogGeometry.paginationStyle).toMatchObject({
    padding: '8px 12px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderRightWidth: '0px',
    borderBottomWidth: '0px',
    borderLeftWidth: '0px',
    borderRadius: '0px',
    fontSize: '12px',
    lineHeight: '16.2px',
    fontVariantNumeric: 'tabular-nums',
  })

  const catalogFrame = page.locator('.prototype-table-frame:not(.prototype-supplier-table-frame)')
  const operationInfo = await catalogFrame.evaluate((frame) => {
    const scrollport = frame.querySelector<HTMLElement>('[data-slot="table-container"]')
    const heading = frame.querySelector<HTMLElement>('thead th:last-child')
    const cell = frame.querySelector<HTMLElement>('tbody tr:first-child td:last-child')
    if (!scrollport || !heading || !cell) throw new Error('目录操作信息列或滚动容器不存在')
    scrollport.scrollLeft = scrollport.scrollWidth
    const scrollBounds = scrollport.getBoundingClientRect()
    const headingBounds = heading.getBoundingClientRect()
    const cellBounds = cell.getBoundingClientRect()
    return {
      reachedScrollEnd: scrollport.scrollLeft + scrollport.clientWidth >= scrollport.scrollWidth - 1,
      headingInsideScrollport: headingBounds.left >= scrollBounds.left - 1 && headingBounds.right <= scrollBounds.right + 1,
      cellInsideScrollport: cellBounds.left >= scrollBounds.left - 1 && cellBounds.right <= scrollBounds.right + 1,
      width: cellBounds.width,
      textOverflow: getComputedStyle(cell).textOverflow,
      scrollLeft: scrollport.scrollLeft,
    }
  })
  expect(operationInfo.reachedScrollEnd).toBe(true)
  expect(operationInfo.headingInsideScrollport).toBe(true)
  expect(operationInfo.cellInsideScrollport).toBe(true)

  await page.screenshot({ path: resolve(evidenceDirectory, 'catalog-1440-light.png'), fullPage: true, animations: 'disabled' })
  await catalogFrame.screenshot({ path: resolve(evidenceDirectory, 'catalog-operation-info-1440-light.png'), animations: 'disabled' })

  await page.goto('/#ozon-orders')
  await expect(page.getByRole('tabpanel', { name: '订单管理' })).toBeVisible({ timeout: 15_000 })
  const ordersBar = page.locator('.ozon-orders-pagination')
  await expect(ordersBar).toBeVisible({ timeout: 15_000 })
  const ordersReference = await ordersBar.evaluate((bar) => {
    const style = getComputedStyle(bar)
    const select = bar.querySelector<HTMLElement>('[data-slot="select-trigger"]')
    if (!select) throw new Error('Ozon 订单分页每页 Select 未挂载')
    const box = select.getBoundingClientRect()
    return {
      backgroundColor: style.backgroundColor,
      padding: style.padding,
      borderTopWidth: style.borderTopWidth,
      borderTopStyle: style.borderTopStyle,
      borderTopColor: style.borderTopColor,
      borderRightWidth: style.borderRightWidth,
      borderBottomWidth: style.borderBottomWidth,
      borderLeftWidth: style.borderLeftWidth,
      borderRadius: style.borderRadius,
      color: style.color,
      fontSize: style.fontSize,
      lineHeight: style.lineHeight,
      fontVariantNumeric: style.fontVariantNumeric,
      select: { width: box.width, height: box.height },
    }
  })
  expect(ordersReference.select.height).toBeCloseTo(28, 0)
  expect(ordersReference.select.width).toBeCloseTo(100, 0)
  expect(catalogGeometry.paginationStyle).toMatchObject({
    backgroundColor: ordersReference.backgroundColor,
    padding: ordersReference.padding,
    borderTopWidth: ordersReference.borderTopWidth,
    borderTopStyle: ordersReference.borderTopStyle,
    borderTopColor: ordersReference.borderTopColor,
    borderRightWidth: ordersReference.borderRightWidth,
    borderBottomWidth: ordersReference.borderBottomWidth,
    borderLeftWidth: ordersReference.borderLeftWidth,
    borderRadius: ordersReference.borderRadius,
    color: ordersReference.color,
    fontSize: ordersReference.fontSize,
    lineHeight: ordersReference.lineHeight,
    fontVariantNumeric: ordersReference.fontVariantNumeric,
  })
  await page.screenshot({ path: resolve(evidenceDirectory, 'ozon-orders-1440-light.png'), fullPage: true, animations: 'disabled' })

  await page.goto('/#ozon-online-products')
  await expect(page.getByRole('tabpanel', { name: '在线商品' })).toBeVisible({ timeout: 15_000 })
  await expect(page.locator('.ozon-pagination')).toBeVisible({ timeout: 15_000 })
  const onlineProductsFrame = await page.locator('.ozon-table-frame').evaluate((frame) => {
    const pagination = frame.querySelector<HTMLElement>('.ozon-pagination')
    const select = pagination?.querySelector<HTMLElement>('[data-slot="select-trigger"]')
    return { containsPagination: Boolean(pagination && frame.contains(pagination)), isLastChild: frame.lastElementChild === pagination, selectWidth: select?.getBoundingClientRect().width }
  })
  expect(onlineProductsFrame.containsPagination).toBe(true)
  expect(onlineProductsFrame.isLastChild).toBe(true)
  expect(onlineProductsFrame.selectWidth).toBeCloseTo(100, 0)

  await page.goto('/#procurement-orders')
  await expect(page.getByRole('tabpanel', { name: '采购单据' })).toBeVisible({ timeout: 15_000 })
  const procurementPagination = page.getByTestId('procurement-pagination-bar')
  await expect(procurementPagination).toBeVisible({ timeout: 15_000 })
  const procurementFrame = await page.locator('[data-testid="procurement-orders-table-frame"]').evaluate((frame) => {
    const pagination = frame.querySelector<HTMLElement>('[data-testid="procurement-pagination-bar"]')
    const select = pagination?.querySelector<HTMLElement>('[data-slot="select-trigger"]')
    return { containsPagination: Boolean(pagination && frame.contains(pagination)), isLastChild: frame.lastElementChild === pagination, selectWidth: select?.getBoundingClientRect().width }
  })
  expect(procurementFrame.containsPagination).toBe(true)
  expect(procurementFrame.isLastChild).toBe(true)
  expect(procurementFrame.selectWidth).toBeCloseTo(100, 0)

  await page.goto('/#suppliers')
  await expect(page.getByRole('tabpanel', { name: '供应商主数据' })).toBeVisible({ timeout: 15_000 })
  const supplierPagination = page.locator('.prototype-supplier-pagination')
  await expect(supplierPagination).toBeVisible({ timeout: 15_000 })
  const supplierFrame = await page.locator('.prototype-supplier-table-frame').evaluate((frame) => {
    const pagination = frame.querySelector<HTMLElement>('.prototype-supplier-pagination')
    return { containsPagination: Boolean(pagination && frame.contains(pagination)), isLastChild: frame.lastElementChild === pagination }
  })
  expect(supplierFrame.containsPagination).toBe(true)
  expect(supplierFrame.isLastChild).toBe(true)

  await writeFile(resolve(evidenceDirectory, 'geometry.json'), `${JSON.stringify({ catalog: catalogGeometry, operationInfo, ordersReference, onlineProductsFrame, procurementFrame, supplierFrame, pageTabMeasurements }, null, 2)}\n`)
})
