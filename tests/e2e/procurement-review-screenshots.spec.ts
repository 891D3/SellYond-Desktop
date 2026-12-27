import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { Database } from '../../apps/server/src/db.js'
import { runtimeConfigFromEnvironment } from '../../apps/server/src/config.js'
import { e2eResponseTimeout, waitForApiResponse } from './helpers.js'

type Fixture = { admin: { email: string; password: string }; organizationId: string }
const requireFromServer = createRequire(resolve(process.cwd(), 'apps/server/package.json'))
const ExcelJS = requireFromServer('exceljs') as typeof import('exceljs')
// 采购数据截图只写入被 Git 忽略的本机测试输出目录。
const screenshotDirectory = resolve(process.cwd(), 'test-results/private-procurement-batch3-screenshots')
const item332ScreenshotDirectory = resolve(process.cwd(), 'test-results/item332-batch1')
const item332Batch2ScreenshotDirectory = resolve(process.cwd(), 'test-results/item332-batch2')

/** 保存采购列表分页栏的实际高度和中心线，用于 Batch 1 桌面/移动证据。 */
async function captureItem332Pagination(page: Page, width: 375 | 1440) {
  const bar = page.getByTestId('procurement-pagination-bar')
  await expect(bar).toBeVisible({ timeout: e2eResponseTimeout })
  const geometry = await bar.evaluate((element) => {
    const nav = element.querySelector<HTMLElement>('[data-slot="pagination"]')
    const pageSize = element.querySelector<HTMLElement>('[data-slot="select-trigger"]')
    const links = [...element.querySelectorAll<HTMLElement>('[data-slot="pagination-link"]')]
    const box = element.getBoundingClientRect()
    const navBox = nav?.getBoundingClientRect()
    const controls = [
      ['summary', element.querySelector<HTMLElement>('.procurement-total-count')],
      ['pageSize', pageSize],
      ['meta', element.querySelector<HTMLElement>('.procurement-pagination-meta')],
      ['range', element.querySelector<HTMLElement>('.procurement-pagination-range')],
      ['nav', nav],
    ].map(([name, node]) => ({ name: String(name), rect: (node as HTMLElement | null)?.getBoundingClientRect() ?? null }))
      .filter((item): item is { name: string; rect: DOMRect } => Boolean(item.rect && item.rect.width > 0 && item.rect.height > 0))
    const overlaps: string[] = []
    for (let left = 0; left < controls.length; left += 1) for (let right = left + 1; right < controls.length; right += 1) {
      const a = controls[left]!.rect
      const b = controls[right]!.rect
      if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) overlaps.push(`${controls[left]!.name}/${controls[right]!.name}`)
    }
    const singleLineHeights = [...element.closest<HTMLElement>('.procurement-orders-page')!.querySelectorAll<HTMLElement>('[data-testid="procurement-date-range"] [data-slot="input-control"], [data-testid="procurement-filter-row"] input[aria-label="关键词"]')]
      .map((control) => control.matches('input') ? control.closest<HTMLElement>('[data-slot="input-control"]')?.getBoundingClientRect().height ?? 0 : control.getBoundingClientRect().height)
    return {
      barHeight: box.height,
      barCenterX: (box.left + box.right) / 2,
      barCenterY: (box.top + box.bottom) / 2,
      pageSizeHeight: pageSize?.getBoundingClientRect().height ?? 0,
      controlHeights: links.map((link) => link.getBoundingClientRect().height),
      currentPageCount: element.querySelectorAll('[data-slot="pagination-link"][aria-current="page"]').length,
      navLabel: nav?.getAttribute('aria-label') ?? null,
      controlsCenterX: navBox ? (navBox.left + navBox.right) / 2 : 0,
      controlsCenterY: navBox ? (navBox.top + navBox.bottom) / 2 : 0,
      controlRowTop: navBox?.top ?? 0,
      mobileSlotOverlaps: overlaps,
      singleLineHeights,
    }
  })
  expect(geometry.barHeight).toBeGreaterThanOrEqual(48)
  expect(geometry.pageSizeHeight).toBe(28)
  expect(geometry.controlHeights.every((height) => height === 32)).toBe(true)
  expect(geometry.currentPageCount).toBe(1)
  expect(geometry.singleLineHeights.length).toBe(3)
  expect(geometry.singleLineHeights.every((height) => Math.abs(height - 28) <= 0.5)).toBe(true)
  if (width === 375) expect(geometry.mobileSlotOverlaps).toEqual([])
  expect(geometry.navLabel).toBe('采购单据分页')
  expect(Math.abs(geometry.controlsCenterX - geometry.barCenterX)).toBeLessThanOrEqual(1)
  if (width === 375) expect(geometry.controlsCenterY).toBeGreaterThan(geometry.barCenterY)
  await mkdir(item332ScreenshotDirectory, { recursive: true })
  await mkdir(item332Batch2ScreenshotDirectory, { recursive: true })
  await writeFile(resolve(item332ScreenshotDirectory, `procurement-${width}-light.json`), `${JSON.stringify({ viewport: width, ...geometry }, null, 2)}\n`)
  await page.screenshot({ path: resolve(item332ScreenshotDirectory, `procurement-${width}-light.png`), fullPage: true, animations: 'disabled' })
  await bar.screenshot({ path: resolve(item332ScreenshotDirectory, `procurement-${width}-pagination-light.png`), animations: 'disabled' })
  if (width === 375) {
    await page.screenshot({ path: resolve(item332Batch2ScreenshotDirectory, 'procurement-375-light.png'), fullPage: true, animations: 'disabled' })
    await bar.screenshot({ path: resolve(item332Batch2ScreenshotDirectory, 'procurement-375-pagination-light.png'), animations: 'disabled' })
    await writeFile(resolve(item332Batch2ScreenshotDirectory, 'procurement-375-geometry.json'), `${JSON.stringify({
      viewport: width,
      barHeight: geometry.barHeight,
      pageSizeHeight: geometry.pageSizeHeight,
      controlHeights: geometry.controlHeights,
      barCenterY: geometry.barCenterY,
      controlsCenterY: geometry.controlsCenterY,
      singleLineHeights: geometry.singleLineHeights,
      mobileSlotOverlaps: geometry.mobileSlotOverlaps,
    }, null, 2)}\n`)
  }
}
let fixture: Fixture

test.use({ trace: 'off' })
// 本用例串联多次 49 行工作簿导入、跨四视口几何读取与 26 张截图；本地实测约 18–22 秒，
// 慢速 VM/软件渲染下会超过 Playwright 默认 30 秒整例预算；在文件加载阶段设置整例预算，不放宽任何断言。
test.describe.configure({ timeout: 180_000 })

test.beforeAll(async () => {
  fixture = JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
  await mkdir(screenshotDirectory, { recursive: true })
})

/** 仅使用批次 1 的合成工作簿，并给每次运行分配高熵订单编号。 */
async function workbook(name: string) {
  const parsed = new ExcelJS.Workbook()
  await parsed.xlsx.load(await readFile(resolve(process.cwd(), 'tests/fixtures/procurement', name)))
  const worksheet = parsed.worksheets[0]
  if (!worksheet) throw new Error('synthetic fixture worksheet missing')
  const orderIds = new Map<string, string>()
  const randomSuffix = BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 10)}`)
  const firstId = 9700000000000000000n + BigInt(Date.now()) * 1000n + randomSuffix
  for (let row = 2; row <= worksheet.rowCount; row += 1) {
    const cell = worksheet.getRow(row).getCell(1)
    if (cell.isMerged && cell.master.address !== cell.address) continue
    const original = String(cell.value ?? '')
    if (!original) continue
    if (!orderIds.has(original)) orderIds.set(original, String(firstId + BigInt(orderIds.size)))
    cell.value = orderIds.get(original)!
  }
  return { bytes: Buffer.from(await parsed.xlsx.writeBuffer()), orderIds: [...orderIds.values()] }
}

async function login(page: Page) {
  await page.goto('/')
  await page.getByLabel('邮箱').fill(fixture.admin.email)
  await page.getByLabel('密码').fill(fixture.admin.password)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
  await page.goto('/#procurement-orders')
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
  const procurementToggle = page.getByRole('button', { name: '采购管理', exact: true })
  if (await procurementToggle.getAttribute('aria-expanded') !== 'true') await procurementToggle.click()
  await expect(procurementToggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('link', { name: '采购单据', exact: true })).toBeVisible()
  await openImportFlow(page)
  const importDialogRadii = await page.getByTestId('procurement-import-workbench').evaluate((workbench) => {
    const dialog = workbench.closest('.procurement-dialog-popup')
    if (!dialog) throw new Error('采购导入弹窗容器缺失')
    return { radius: getComputedStyle(dialog).borderRadius, insetStrokeRadius: getComputedStyle(dialog, '::before').borderRadius }
  })
  expect(importDialogRadii.radius).toBe('14px')
  expect(importDialogRadii.insetStrokeRadius).toBe('13px')
}

async function openImportFlow(page: Page) {
  const dialog = page.getByRole('dialog')
  const queue = page.getByTestId('procurement-purpose-queue')
  const workbench = page.getByTestId('procurement-import-workbench')
  if (await workbench.isVisible().catch(() => false)) return
  if (!await queue.isVisible().catch(() => false)) {
    await expect(dialog).toBeHidden()
    await page.getByTestId('procurement-actions').getByRole('button', { name: /1688订单导入/ }).click()
  }
  await expect(dialog).toBeVisible()
  if (await queue.isVisible().catch(() => false)) {
    await expect(page.getByTestId('procurement-purpose-queue')).toHaveAttribute('data-loading', 'false')
    await page.getByRole('button', { name: '导入1688', exact: true }).click()
  }
  await expect(page.locator('.procurement-dialog-popup')).toHaveAttribute('data-dialog-mode', 'import')
  await expect(workbench).toBeVisible()
}

async function selectFile(page: Page, name: string, bytes: Buffer) {
  await page.getByLabel('1688 订单文件').setInputFiles({ name, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: bytes })
}

async function previewFile(page: Page, name: string, bytes: Buffer) {
  await selectFile(page, name, bytes)
  const response = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
  await page.getByRole('button', { name: '校验并预览' }).click({ force: true })
  expect((await response).status()).toBe(200)
}

async function commitPreview(page: Page) {
  await page.getByRole('button', { name: '继续校验确认' }).click()
  const supplierDialog = page.getByTestId('procurement-unmatched-suppliers-dialog')
  if (await supplierDialog.isVisible().catch(() => false)) {
    await supplierDialog.getByRole('button', { name: '暂不创建，仅保留名称快照' }).click()
  }
  await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
  await page.getByRole('button', { name: '进入入库' }).click()
  const response = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
  await page.getByRole('button', { name: '确认导入快照' }).click()
  expect((await response).status()).toBe(201)
  await expect(page.getByTestId('procurement-import-result-notice')).toBeVisible()
}

/** 产出负责人实机过目所需视口截图，所有数据来自合成采购夹具。 */
test('导入、待判定、混标和人工确认建议截图', async ({ page }) => {
  await login(page)
  await page.getByRole('button', { name: '关闭 1688 订单导入与用途清单' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.setViewportSize({ width: 375, height: 812 })
  const selectedWorkspaceTab = page.locator('.page-tabs-list [data-slot="tabs-tab"][aria-selected="true"]')
  await expect(selectedWorkspaceTab).toHaveText('采购单据')
  await captureItem332Pagination(page, 375)
  await expect.poll(async () => selectedWorkspaceTab.evaluate((tab) => {
    const strip = tab.closest<HTMLElement>('.page-tabs-list')!
    const tabRect = tab.getBoundingClientRect()
    const stripRect = strip.getBoundingClientRect()
    return tabRect.left >= stripRect.left - 1 && tabRect.right <= stripRect.right + 1
  })).toBe(true)
  const topControlsDoNotOverlap = await page.evaluate(() => {
    const tabs = document.querySelector<HTMLElement>('[data-testid="procurement-order-tabs"]')!.getBoundingClientRect()
    const actions = document.querySelector<HTMLElement>('[data-testid="procurement-actions"]')!.getBoundingClientRect()
    return tabs.bottom <= actions.top + 1 || actions.bottom <= tabs.top + 1 || tabs.right <= actions.left + 1 || actions.right <= tabs.left + 1
  })
  expect(topControlsDoNotOverlap).toBe(true)
  await page.screenshot({ path: resolve(screenshotDirectory, 'item332-workspace-tab-375-light.png'), fullPage: true, animations: 'disabled' })
  const filterHintGeometry = await page.getByTestId('procurement-filter-hint').evaluate((element) => {
    const style = getComputedStyle(element)
    const rect = element.getBoundingClientRect()
    const controls = document.querySelector<HTMLElement>('[data-testid="procurement-filter-row"]')!.getBoundingClientRect()
    const table = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-frame"]')?.getBoundingClientRect()
    return { text: element.textContent, fontSize: style.fontSize, fontWeight: style.fontWeight, lineHeight: style.lineHeight, color: style.color, background: style.backgroundColor, border: style.border, marginTop: style.marginTop, marginBottom: style.marginBottom, width: rect.width, height: rect.height, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, gapFromControls: rect.top - controls.bottom, gapToTable: table ? table.top - rect.bottom : null }
  })
  expect(filterHintGeometry).toMatchObject({ fontSize: '12px', fontWeight: '400', lineHeight: '18px', marginTop: '-6px', marginBottom: '-2px', gapFromControls: 8, gapToTable: 12 })
  expect(filterHintGeometry.scrollWidth).toBeLessThanOrEqual(filterHintGeometry.clientWidth)
  expect(filterHintGeometry.background).toBe('rgba(0, 0, 0, 0)')
  expect(filterHintGeometry.border).toMatch(/^0px /)
  await writeFile(resolve(screenshotDirectory, 'item318-filter-hint-375-light.json'), `${JSON.stringify(filterHintGeometry, null, 2)}\n`)
  await page.screenshot({ path: resolve(screenshotDirectory, 'item318-filter-hint-375-light.png'), fullPage: true, animations: 'disabled' })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await page.screenshot({ path: resolve(screenshotDirectory, 'item332-workspace-tab-375-dark.png'), fullPage: true, animations: 'disabled' })
  await page.screenshot({ path: resolve(screenshotDirectory, 'item318-filter-hint-375-dark.png'), fullPage: true, animations: 'disabled' })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
  await page.setViewportSize({ width: 1440, height: 900 })
  await captureItem332Pagination(page, 1440)
  const desktopFilterHint = await page.getByTestId('procurement-filter-hint').evaluate((element) => ({ width: element.getBoundingClientRect().width, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, color: getComputedStyle(element).color }))
  expect(desktopFilterHint.scrollWidth).toBeLessThanOrEqual(desktopFilterHint.clientWidth)
  await writeFile(resolve(screenshotDirectory, 'item318-filter-hint-1440-light.json'), `${JSON.stringify(desktopFilterHint, null, 2)}\n`)
  await page.screenshot({ path: resolve(screenshotDirectory, 'item318-filter-hint-1440-light.png'), fullPage: true, animations: 'disabled' })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await page.screenshot({ path: resolve(screenshotDirectory, 'item318-filter-hint-1440-dark.png'), fullPage: true, animations: 'disabled' })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
  await page.screenshot({ path: resolve(screenshotDirectory, 'item310-import-preview-1440-light.png'), fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 375, height: 812 })
  await openImportFlow(page)
  await page.setViewportSize({ width: 1920, height: 1080 })
  await page.setViewportSize({ width: 1920, height: 1080 })
  await expect(page.getByTestId('procurement-orders-workbench').locator('[data-slot="card"]')).toHaveCount(0)
  const orderTabs = page.getByTestId('procurement-order-tabs').locator('[data-slot="tabs-tab"]')
  await expect(orderTabs).toHaveCount(6)
  for (const [index, label] of ['全部订单', '待关联 SKU', '在途', '已收货', '交易成功', '交易关闭'].entries()) {
    await expect(orderTabs.nth(index)).toContainText(label)
  }
  const computedStyle = await page.evaluate(() => {
    const style = (element: Element | null) => {
      if (!(element instanceof HTMLElement)) return null
      const computed = getComputedStyle(element)
      const bounds = element.getBoundingClientRect()
      return { selector: element.tagName.toLowerCase() + (element.className && typeof element.className === 'string' ? `.${element.className.trim().replaceAll(/\s+/g, '.')}` : ''), fontFamily: computed.fontFamily, fontSize: computed.fontSize, fontWeight: computed.fontWeight, lineHeight: computed.lineHeight, color: computed.color, backgroundColor: computed.backgroundColor, borderRadius: computed.borderRadius, textAlign: computed.textAlign, height: bounds.height, width: bounds.width, className: element.className }
    }
    const search = document.querySelector<HTMLInputElement>('input[aria-label="关键词"]')
    const tabList = document.querySelector('[aria-label="采购单据状态"]')
    const shell = document.querySelector('[data-testid="procurement-orders-workbench"]')
    const firstTab = document.querySelector('[data-testid="procurement-order-tabs"] [data-slot="tabs-tab"]')
    const importButton = [...document.querySelectorAll('button')].find((button) => button.textContent?.includes('1688订单导入')) ?? null
    const breadcrumb = [...document.querySelectorAll('nav a,nav span,[aria-label="breadcrumb"] *')].map((element) => element.textContent?.trim()).filter(Boolean)
    const heading = shell?.querySelector<HTMLElement>('h1') ?? null
    const headingBounds = heading?.getBoundingClientRect()
    return { viewport: `${innerWidth}x${innerHeight}`, shell: style(shell), h1: style(heading), h1Bounds: headingBounds ? { width: headingBounds.width, height: headingBounds.height } : null, headingDescriptionCount: shell?.querySelectorAll('[data-testid="procurement-page-heading"] p').length ?? 0, subtitle: style(shell?.querySelector('h1 + p') ?? null), importButton: style(importButton ?? null), tabList: style(tabList), firstTab: style(firstTab), dateRange: style(document.querySelector('[data-testid="procurement-date-range"]')), filterRow: style(document.querySelector('[data-testid="procurement-filter-row"]')), bulkBar: style(document.querySelector('[data-testid="procurement-bulk-actions"]')), toolbarSummary: style(document.querySelector('[data-testid="procurement-toolbar-summary"]')), search: search ? { ...style(search), placeholder: search.placeholder, placeholderIncludesTrackingNumber: /物流单号|trackingNumber/i.test(search.placeholder) } : null, breadcrumb, table: style(document.querySelector('[data-testid="procurement-orders-table"]')), purposeColumn: style(document.querySelector('[data-testid="procurement-orders-table-header"] thead th:nth-child(5)')) }
  })
  expect(computedStyle.bulkBar).toBeNull()
  expect(computedStyle.h1?.fontFamily).toContain('Onest')
  expect(computedStyle.h1Bounds?.width).toBeLessThanOrEqual(1)
  expect(computedStyle.h1Bounds?.height).toBeLessThanOrEqual(1)
  expect(computedStyle.headingDescriptionCount).toBe(0)
  expect(computedStyle.firstTab?.fontSize).toBe('13px')
  expect(computedStyle.firstTab?.height).toBe(28)
  await writeFile(resolve(screenshotDirectory, 'computed-style-1920.json'), `${JSON.stringify(computedStyle, null, 2)}\n`)
  await page.screenshot({ path: resolve(screenshotDirectory, '01-import-step-1-upload-1920x1080.png'), fullPage: true })
  await page.setViewportSize({ width: 375, height: 812 })
  const mobileStep1 = await page.evaluate(() => {
    const footer = document.querySelector<HTMLElement>('[data-testid="procurement-import-dialog-footer"]')
    const primary = [...(footer?.querySelectorAll('button') ?? [])].find((button) => button.textContent?.includes('校验并预览'))
    const hint = footer?.querySelector('span')
    const heading = document.querySelector<HTMLElement>('[data-testid="procurement-import-dropzone"] strong')
    const description = document.querySelector<HTMLElement>('[data-testid="procurement-import-workbench"] [data-slot="dialog-description"]')
    if (!primary || !hint || !heading || !description) throw new Error('移动端 Step1 标题、说明或页脚控件缺失')
    const headingStyle = getComputedStyle(heading)
    const descriptionStyle = getComputedStyle(description)
    return { primaryTop: primary.getBoundingClientRect().top, hintTop: hint.getBoundingClientRect().top, primaryAboveHint: primary.getBoundingClientRect().top < hint.getBoundingClientRect().top, headingFontSize: headingStyle.fontSize, headingFontWeight: headingStyle.fontWeight, descriptionFontSize: descriptionStyle.fontSize, descriptionColor: descriptionStyle.color }
  })
  expect(mobileStep1.primaryAboveHint).toBe(true)
  expect(mobileStep1.headingFontSize).toBe('16px')
  expect(mobileStep1.headingFontWeight).toBe('600')
  expect(mobileStep1.descriptionFontSize).toBe('12px')
  await writeFile(resolve(screenshotDirectory, 'mobile-import-step1-footer-375.json'), `${JSON.stringify({ viewport: '375x812', ...mobileStep1 }, null, 2)}\n`)
  await page.screenshot({ path: resolve(screenshotDirectory, '01-import-step-1-upload-375x812.png'), fullPage: true })
  await page.setViewportSize({ width: 1920, height: 1080 })

  const duplicate = await workbook('1688-duplicate-row-key-synthetic.xlsx')
  await page.setViewportSize({ width: 1440, height: 900 })
  await previewFile(page, 'synthetic-duplicate.xlsx', duplicate.bytes)
  const summary = page.getByTestId('procurement-import-summary')
  await expect(summary.getByText('共 49 行', { exact: true })).toBeVisible()
  await expect(summary.getByText('可导入 42 行', { exact: true })).toBeVisible()
  await expect(summary.getByText('异常隔离 2 行', { exact: true })).toBeVisible()
  await expect(page.getByTestId('procurement-import-dialog-footer')).toBeInViewport()
  await expect(page.getByRole('dialog').locator('[data-slot="card"]')).toHaveCount(0)
  await page.screenshot({ path: resolve(screenshotDirectory, '02-import-step-2-preview-1440x900.png'), fullPage: true })
  const lightSurfaces = await page.evaluate(() => {
    const footer = document.querySelector<HTMLElement>('[data-testid="procurement-import-dialog-footer"]')
    const header = document.querySelector<HTMLElement>('[data-testid="procurement-import-preview-table"] th')
    if (!footer || !header) throw new Error('采购导入预览页脚或表头缺失')
    return { footer: getComputedStyle(footer).backgroundColor, header: getComputedStyle(header).backgroundColor }
  })
  await page.screenshot({ path: resolve(screenshotDirectory, 'item310-import-preview-1440-light.png'), fullPage: true, animations: 'disabled' })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const darkSurfaces = await page.evaluate(() => {
    const footer = document.querySelector<HTMLElement>('[data-testid="procurement-import-dialog-footer"]')
    const header = document.querySelector<HTMLElement>('[data-testid="procurement-import-preview-table"] th')
    if (!footer || !header) throw new Error('采购导入预览页脚或表头缺失')
    return { footer: getComputedStyle(footer).backgroundColor, header: getComputedStyle(header).backgroundColor }
  })
  for (const [lightColor, darkColor] of [[lightSurfaces.footer, darkSurfaces.footer], [lightSurfaces.header, darkSurfaces.header]]) {
    expect(darkColor).not.toBe(lightColor)
    expect(darkColor).not.toMatch(/^(rgb\(255, 255, 255\)|rgb\(250, 250, 250\)|#fff(?:fff)?|#fafafa)$/i)
  }
  await page.screenshot({ path: resolve(screenshotDirectory, 'item310-import-preview-1440-dark.png'), fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 375, height: 812 })
  const previewTable = page.getByTestId('procurement-import-preview-table')
  const previewPanel = page.getByTestId('procurement-import-panel')
  await expect(previewTable).toBeAttached()
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const previewHeader = previewTable.locator('thead')
  const firstPreviewRow = previewTable.locator('tbody tr').first()
  await expect(previewTable).toBeAttached()
  await previewHeader.scrollIntoViewIfNeeded()
  await previewHeader.evaluate((header) => header.scrollIntoView({ block: 'center' }))
  const mobileScrollState = await previewPanel.evaluate((panel) => {
    const panelElement = panel as HTMLElement
    const tableElement = panelElement.querySelector<HTMLElement>('[data-testid="procurement-import-preview-table"]')
    const header = tableElement?.querySelector<HTMLElement>('thead')
    if (!tableElement || !header) throw new Error('采购导入预览表格表头缺失')
    let tableWrapper: HTMLElement | null = tableElement.parentElement
    while (tableWrapper && Number.parseFloat(getComputedStyle(tableWrapper).maxHeight) !== 290) tableWrapper = tableWrapper.parentElement
    const tableScroller = tableElement.parentElement
    return {
      headerTopOffsetFromPanel: header.getBoundingClientRect().top - panelElement.getBoundingClientRect().top,
      panelScrollHeight: panelElement.scrollHeight,
      panelClientHeight: panelElement.clientHeight,
      tableWrapperClientHeight: tableWrapper?.clientHeight ?? null,
      tableScrollerScrollLeft: tableScroller?.scrollLeft ?? null,
      documentScrollTop: document.scrollingElement?.scrollTop ?? null,
    }
  })
  const visiblePreviewRegion = await previewTable.evaluate((table) => {
    const rect = table.getBoundingClientRect()
    const visibleWidth = Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0))
    const visibleHeight = Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0))
    return { visibleWidth, visibleHeight }
  })
  await writeFile(resolve(screenshotDirectory, 'item310-preview-surfaces-1440-dark.json'), `${JSON.stringify({ light: lightSurfaces, dark: darkSurfaces, mobileScrollState, visiblePreviewRegion }, null, 2)}\n`)
  expect(mobileScrollState.tableScrollerScrollLeft).toBe(0)
  await expect(previewHeader).toBeInViewport({ ratio: 0.1 })
  await expect(firstPreviewRow).toBeInViewport({ ratio: 0.1 })
  expect(visiblePreviewRegion.visibleWidth).toBeGreaterThanOrEqual(300)
  expect(visiblePreviewRegion.visibleHeight).toBeGreaterThanOrEqual(40)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375)
  await page.screenshot({ path: resolve(screenshotDirectory, 'item310-import-preview-375-dark.png'), fullPage: false, animations: 'disabled' })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
  await page.screenshot({ path: resolve(screenshotDirectory, 'item310-import-preview-375-light.png'), fullPage: false, animations: 'disabled' })
  await page.setViewportSize({ width: 1440, height: 900 })

  await page.setViewportSize({ width: 1280, height: 900 })
  await page.getByRole('button', { name: '继续校验确认' }).click()
  const supplierDialog = page.getByTestId('procurement-unmatched-suppliers-dialog')
  if (await supplierDialog.isVisible().catch(() => false)) {
    await supplierDialog.getByRole('button', { name: '暂不创建，仅保留名称快照' }).click()
  }
  await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
  await page.screenshot({ path: resolve(screenshotDirectory, '03-import-step-3-confirm-1280x900.png'), fullPage: true })
  await page.getByRole('button', { name: '进入入库' }).click()
  await page.setViewportSize({ width: 375, height: 812 })
  await expect(page.getByTestId('procurement-import-workbench')).toBeVisible()
  await expect(page.getByTestId('procurement-import-commit')).toBeVisible()
  const duplicateCommit = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
  await page.getByRole('button', { name: '确认导入快照' }).click()
  expect((await duplicateCommit).status()).toBe(201)
  await expect(page.getByTestId('procurement-import-result-notice')).toBeVisible()
  await page.screenshot({ path: resolve(screenshotDirectory, 'item310-import-result-375-light.png'), fullPage: true, animations: 'disabled' })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await page.screenshot({ path: resolve(screenshotDirectory, 'item310-import-result-375-dark.png'), fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.screenshot({ path: resolve(screenshotDirectory, 'item310-import-result-1440-dark.png'), fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 375, height: 812 })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.screenshot({ path: resolve(screenshotDirectory, 'item310-import-result-1440-light.png'), fullPage: true, animations: 'disabled' })
  await page.setViewportSize({ width: 375, height: 812 })
  const returnedQueueGeometry = await page.evaluate(() => ({ viewport: `${innerWidth}x${innerHeight}`, dialog: document.querySelector<HTMLElement>('.procurement-dialog-popup')?.getBoundingClientRect().toJSON(), documentWidth: document.documentElement.scrollWidth }))
  expect(returnedQueueGeometry.documentWidth).toBeLessThanOrEqual(375)
  await writeFile(resolve(screenshotDirectory, 'import-returned-queue-375.json'), `${JSON.stringify(returnedQueueGeometry, null, 2)}\n`)
  await page.screenshot({ path: resolve(screenshotDirectory, '04-import-returned-to-queue-375x812.png'), fullPage: true })

  const upload = await workbook('1688-ac1-synthetic.xlsx')
  await openImportFlow(page)
  await previewFile(page, 'synthetic-ac1.xlsx', upload.bytes)
  await expect(page.getByTestId('procurement-import-summary')).toContainText('可导入 44 行')
  await commitPreview(page)

  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const grouped = await database.query<{ order_code: string; external_order_id: string; line_ids: string[] }>(
      `select o.order_code,o.external_order_id,array_agg(l.id order by l.source_row_number,l.id) line_ids
       from sellyond.procurement_orders o join sellyond.procurement_order_lines l
         on l.organization_id=o.organization_id and l.procurement_order_id=o.id
       where o.organization_id=$1 and o.external_order_id=any($2::text[]) and o.status<>'closed'
       group by o.order_code,o.external_order_id having count(*)>5 order by count(*) desc limit 1`,
      [fixture.organizationId, upload.orderIds],
    )
    const mixedOrder = grouped.rows[0]
    expect(mixedOrder?.line_ids.length).toBeGreaterThan(1)

    await page.goto('/#procurement-orders')
    await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
    const pendingDialog = page.getByRole('dialog')
    if (!await pendingDialog.isVisible()) await page.getByTestId('procurement-actions').getByRole('button', { name: /1688订单导入/ }).click()
    await expect(pendingDialog).toBeVisible()
    const pendingQueue = page.getByTestId('procurement-purpose-queue')
    await expect(pendingQueue).toHaveAttribute('data-loading', 'false')
    const pendingQueueSearch = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/procurement/purpose-queue`)
    await page.getByLabel('筛选待判定用途').fill(mixedOrder!.external_order_id)
    expect((await pendingQueueSearch).status()).toBe(200)
    await expect(pendingQueue).toHaveAttribute('data-loading', 'false')
    const pendingGroup = page.locator(`[data-testid="procurement-purpose-queue-order"][data-order-code="${mixedOrder!.order_code}"]`)
    await expect(pendingGroup).toBeVisible()
    const pendingLines = page.locator(`[data-testid="procurement-purpose-queue-line"][data-order-code="${mixedOrder!.order_code}"]`)
    await pendingLines.first().scrollIntoViewIfNeeded()
    await pendingLines.first().getByRole('checkbox').click()
    for (const width of [1920, 1440, 1280, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
      await page.evaluate(() => {
        window.scrollTo(0, 0)
        const dialog = document.querySelector<HTMLElement>('.procurement-dialog-popup')
        for (const element of dialog?.querySelectorAll<HTMLElement>('*') ?? []) {
          if (element.scrollHeight > element.clientHeight + 1) element.scrollTop = 0
        }
      })
      const queueGeometry = await page.evaluate(() => {
        const dialog = document.querySelector<HTMLElement>('.procurement-dialog-popup')
        const header = dialog?.querySelector<HTMLElement>('[data-slot="dialog-header"]')
        const importAction = [...(header?.querySelectorAll<HTMLElement>('[data-slot="button"]') ?? [])].find((button) => button.textContent?.includes('导入1688'))
        const closeAction = dialog?.querySelector<HTMLElement>('[aria-label="关闭 1688 订单导入与用途清单"]')
        const table = dialog?.querySelector<HTMLElement>('[data-testid="procurement-purpose-queue-table"]')
        const frame = dialog?.querySelector<HTMLElement>('[data-testid="procurement-purpose-queue-frame"]')
        const firstOrderHeader = dialog?.querySelector<HTMLElement>('[data-testid="procurement-purpose-queue-order"]')
        const firstQueueLine = dialog?.querySelector<HTMLElement>('[data-testid="procurement-purpose-queue-line"]')
        const selectedQueueLine = dialog?.querySelector<HTMLElement>('[data-testid="procurement-purpose-queue-line"][data-state="selected"]')
        const queueLine = selectedQueueLine ?? dialog?.querySelector<HTMLElement>('[data-testid="procurement-purpose-queue-line"]')
        const orderInfo = dialog?.querySelector<HTMLElement>('.procurement-purpose-order-info')
        const orderActions = dialog?.querySelector<HTMLElement>('.procurement-purpose-order-actions')
        const productTitle = queueLine?.querySelector<HTMLElement>('.procurement-purpose-product-content > strong')
        const productSource = queueLine?.querySelector<HTMLElement>('.procurement-purpose-product-source')?.textContent?.trim() ?? ''
        const purposeCell = queueLine?.querySelector<HTMLElement>('.procurement-purpose-queue-purpose-cell')
        const purposeSelect = purposeCell?.querySelector<HTMLElement>('.procurement-purpose-select')
        const purposeSelectValue = purposeSelect?.querySelector<HTMLElement>('[data-slot="select-value"]')
        const suggestionButton = purposeCell?.querySelector<HTMLElement>('.suggest-btn')
        const queueCells = [...(queueLine?.querySelectorAll<HTMLElement>(':scope > td') ?? [])]
        const headerCells = [...(table?.querySelectorAll<HTMLElement>('thead th') ?? [])]
        const headerCheckCell = headerCells[0]
        const headerCheckbox = headerCheckCell?.querySelector<HTMLElement>('[data-slot="checkbox"]')
        const orderCheckCell = firstOrderHeader?.querySelector<HTMLElement>(':scope > td:first-child')
        const orderCheckbox = orderCheckCell?.querySelector<HTMLElement>('[data-slot="checkbox"]')
        const lineCheckCell = queueCells[0]
        const lineCheckbox = lineCheckCell?.querySelector<HTMLElement>('[data-slot="checkbox"]')
        const boundsOf = (element: HTMLElement | null | undefined) => element?.getBoundingClientRect()
        const bounds = (element: HTMLElement | null | undefined) => {
          if (!element) return null
          const rect = element.getBoundingClientRect()
          return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height }
        }
        const action = importAction?.getBoundingClientRect(), close = closeAction?.getBoundingClientRect()
        const orderHeaderRect = boundsOf(firstOrderHeader), firstQueueLineRect = boundsOf(firstQueueLine)
        const info = boundsOf(orderInfo), actions = boundsOf(orderActions), title = boundsOf(productTitle)
        const selectRect = boundsOf(purposeSelect), selectValueRect = boundsOf(purposeSelectValue), suggestionRect = boundsOf(suggestionButton)
        const headerCheckRect = boundsOf(headerCheckbox), orderCheckRect = boundsOf(orderCheckbox), lineCheckRect = boundsOf(lineCheckbox)
        const lineCheckCellRect = boundsOf(lineCheckCell), productCellRect = boundsOf(queueCells[1])
        const purposeGap = selectRect && suggestionRect
          ? Math.max(selectRect.left - suggestionRect.right, suggestionRect.left - selectRect.right, selectRect.top - suggestionRect.bottom, suggestionRect.top - selectRect.bottom)
          : null
        const mobileStacked = innerWidth > 560 || Boolean(queueCells.length === 5 && boundsOf(queueCells[2])!.top >= boundsOf(queueCells[1])!.bottom - 1 && boundsOf(queueCells[3])!.top >= boundsOf(queueCells[2])!.bottom - 1 && boundsOf(queueCells[4])!.top >= boundsOf(queueCells[3])!.bottom - 1)
        const headerStyle = headerCells[1] ? getComputedStyle(headerCells[1]) : null
        const tableWidth = table?.getBoundingClientRect().width ?? 0
        const checkboxesAligned = Boolean(
          orderCheckRect && lineCheckRect
          && Math.abs(orderCheckRect.left - lineCheckRect.left) <= 0.5
          && (innerWidth <= 560 || (headerCheckRect && Math.abs(headerCheckRect.left - lineCheckRect.left) <= 0.5)),
        )
        const checkboxRightShifted = Boolean(
          lineCheckRect && lineCheckCellRect && productCellRect
          && lineCheckRect.right <= lineCheckCellRect.right + 0.5
          && lineCheckCellRect.right - lineCheckRect.right <= 6
          && (innerWidth <= 560 || lineCheckRect.left - lineCheckCellRect.left >= 20)
          && lineCheckRect.right <= productCellRect.left + 0.5,
        )
        const checkboxStickyOffset = lineCheckCell ? { position: getComputedStyle(lineCheckCell).position, left: getComputedStyle(lineCheckCell).left } : null
        const purposeTextNotClipped = Boolean(
          purposeSelectValue && selectRect && selectValueRect
          && purposeSelectValue.textContent?.trim() === '待判定'
          && purposeSelectValue.scrollWidth <= purposeSelectValue.clientWidth + 0.5
          && selectValueRect.right <= selectRect.right - 0.5,
        )
        return { viewport: `${innerWidth}x${innerHeight}`, dialog: bounds(dialog), header: bounds(header), importAction: bounds(importAction), closeAction: bounds(closeAction), headerActionsPresent: Boolean(importAction && closeAction), headerActionsDoNotOverlap: Boolean(!action || !close || action.right <= close.left || close.right <= action.left || action.bottom <= close.top || close.bottom <= action.top), productSource, table: bounds(table), tableScrollWidth: table?.scrollWidth ?? null, tableClientWidth: table?.clientWidth ?? null, tableFillsFrame: Boolean(table && Math.abs(tableWidth - table.clientWidth) <= 1), tableFrameRadius: frame ? getComputedStyle(frame).borderRadius : null, tableHeaderFontSize: headerStyle?.fontSize ?? null, tableHeaderFontWeight: headerStyle?.fontWeight ?? null, columnWidths: headerCells.map((cell) => Math.round(cell.getBoundingClientRect().width)), fixedColumnsMatch: innerWidth < 561 || Boolean(headerCells.length === 5 && Math.abs(headerCells[0]!.getBoundingClientRect().width - 44) <= 1 && Math.abs(headerCells[2]!.getBoundingClientRect().width - 96) <= 1 && Math.abs(headerCells[3]!.getBoundingClientRect().width - 150) <= 1 && Math.abs(headerCells[4]!.getBoundingClientRect().width - 96) <= 1), dataCellsDoNotOverlap: innerWidth < 561 || queueCells.every((cell, index) => index === 0 || boundsOf(queueCells[index - 1])!.right <= cell.getBoundingClientRect().left + 1), productIndent: info && title ? Math.round(title.left - info.left) : null, productIndentVisible: Boolean(info && title && title.left - info.left >= 12 && title.left - info.left <= 24), headerCheckbox: bounds(headerCheckbox), orderCheckbox: bounds(orderCheckbox), lineCheckbox: bounds(lineCheckbox), checkboxesAligned, checkboxRightShifted, checkboxStickyOffset, purposeSelect: bounds(purposeSelect), purposeSelectWidthIs88: Boolean(selectRect && Math.abs(selectRect.width - 88) <= 0.5), purposeSelectRightAligned: Boolean(selectRect && purposeCell && Math.abs(selectRect.right - purposeCell.getBoundingClientRect().right) <= 0.5), purposeSelectHeightIs28: Boolean(selectRect && Math.abs(selectRect.height - 28) <= 0.5), purposeText: purposeSelectValue?.textContent?.trim() ?? null, purposeTextScrollWidth: purposeSelectValue?.scrollWidth ?? null, purposeTextClientWidth: purposeSelectValue?.clientWidth ?? null, purposeTextNotClipped, suggestionButton: bounds(suggestionButton), suggestionButtonHeightIs32: Boolean(!suggestionRect || Math.abs(suggestionRect.height - 32) <= 0.5), suggestionHasCompactGap: Boolean(!suggestionRect || (purposeGap !== null && purposeGap >= 3.5 && purposeGap <= 4.5)), firstOrderHeader: bounds(firstOrderHeader), firstQueueLine: bounds(firstQueueLine), groupAndFirstLineDoNotOverlap: Boolean(orderHeaderRect && firstQueueLineRect && Math.abs(orderHeaderRect.left - firstQueueLineRect.left) <= 0.5 && orderHeaderRect.bottom <= firstQueueLineRect.top + 1), orderHeaderActionsSeparate: Boolean(info && actions && (innerWidth < 561 ? info.bottom <= actions.top + 2 : info.right <= actions.left + 2)), selectedLineVisible: Boolean(selectedQueueLine), queueLine: bounds(queueLine), queueCellWidths: queueCells.map((cell) => ({scrollWidth:cell.scrollWidth,clientWidth:cell.clientWidth,className:cell.className})), queueLineWidthFits: Boolean(queueLine && queueLine.scrollWidth <= queueLine.clientWidth + 1 && queueCells.every((cell) => cell.scrollWidth <= cell.clientWidth + 1)), mobileStacked, documentWidth: document.documentElement.scrollWidth }
      })
      expect(queueGeometry.documentWidth).toBeLessThanOrEqual(width)
      expect(queueGeometry.headerActionsPresent).toBe(true)
      expect(queueGeometry.queueLineWidthFits, JSON.stringify(queueGeometry)).toBe(true)
      expect(queueGeometry.headerActionsDoNotOverlap).toBe(true)
      expect(queueGeometry.fixedColumnsMatch).toBe(true)
      expect(queueGeometry.tableFillsFrame).toBe(true)
      expect(queueGeometry.tableFrameRadius).toBe('10px')
      expect(queueGeometry.tableHeaderFontSize).toBe('12px')
      expect(queueGeometry.tableHeaderFontWeight).toBe('500')
      expect(queueGeometry.productIndentVisible).toBe(true)
      expect(queueGeometry.productSource).toMatch(/^规格型号: \S/u)
      expect(queueGeometry.checkboxesAligned, JSON.stringify(queueGeometry)).toBe(true)
      expect(queueGeometry.checkboxRightShifted, JSON.stringify(queueGeometry)).toBe(true)
      expect(queueGeometry.checkboxStickyOffset?.left).toBe('0px')
      expect(queueGeometry.groupAndFirstLineDoNotOverlap).toBe(true)
      expect(queueGeometry.orderHeaderActionsSeparate).toBe(true)
      expect(queueGeometry.mobileStacked).toBe(true)
      expect(queueGeometry.dataCellsDoNotOverlap).toBe(true)
      expect(queueGeometry.selectedLineVisible).toBe(true)
      expect(queueGeometry.purposeSelectWidthIs88).toBe(true)
      expect(queueGeometry.purposeSelectRightAligned, JSON.stringify(queueGeometry)).toBe(true)
      expect(queueGeometry.purposeSelectHeightIs28).toBe(true)
      expect(queueGeometry.purposeTextNotClipped, JSON.stringify(queueGeometry)).toBe(true)
      expect(queueGeometry.suggestionButtonHeightIs32).toBe(true)
      expect(queueGeometry.suggestionHasCompactGap).toBe(true)
      expect(await page.locator('[data-testid="procurement-purpose-queue-order"][data-order-status="closed"]').count()).toBe(0)
      expect(await page.locator('[data-testid="procurement-purpose-queue-line"][data-order-status="closed"]').count()).toBe(0)
      await expect(page.getByTestId('procurement-purpose-queue-footer')).toBeVisible()
      await expect(page.getByTestId('procurement-purpose-queue-footer')).toContainText(/共 \d+ 行 · 第 \d+ \/ \d+ 页/)
      await writeFile(resolve(screenshotDirectory, `purpose-queue-geometry-${width}.json`), `${JSON.stringify(queueGeometry, null, 2)}\n`)
      await page.screenshot({ path: resolve(screenshotDirectory, `purpose-queue-${width}x${width === 375 ? 812 : 900}.png`), fullPage: true, animations: 'disabled' })
    }
    const noMatchFilter = `__queue-filter-no-match-${randomUUID()}__`
    const purposeQueueFilter = page.getByLabel('筛选待判定用途')
    const filteredQueueResponse = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/procurement/purpose-queue`)
    await purposeQueueFilter.fill(noMatchFilter)
    expect((await filteredQueueResponse).status()).toBe(200)
    await expect(page.getByTestId('procurement-purpose-queue')).toHaveAttribute('data-loading', 'false')
    await expect(page.getByTestId('procurement-purpose-queue-table')).toHaveCount(0)
    await expect(page.getByTestId('procurement-purpose-queue-footer')).toHaveCount(0)
    await expect(page.getByText('没有匹配的待判定用途订单', { exact: true })).toBeVisible()
    await expect(page.locator('.procurement-dialog-popup [data-slot="dialog-header"]').getByRole('button', { name: '导入1688', exact: true })).toHaveCount(0)
    await expect(page.locator('.procurement-dialog-popup').getByRole('button', { name: /批量标|上一页|下一页/ })).toHaveCount(0)
    await expect(page.locator('.procurement-dialog-popup')).not.toContainText(/已选 \d+ 行|共 \d+ 行 · 第/)
    await expect(page.getByRole('button', { name: '导入1688', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '返回主列表', exact: true })).toBeVisible()
    for (const width of [1920, 1440, 1280, 375]) {
      const height = width === 375 ? 812 : 900
      await page.setViewportSize({ width, height })
      const emptyGeometry = await page.evaluate(() => ({
        viewport: `${innerWidth}x${innerHeight}`,
        documentWidth: document.documentElement.scrollWidth,
        tableCount: document.querySelectorAll('[data-testid="procurement-purpose-queue-table"]').length,
        footerCount: document.querySelectorAll('[data-testid="procurement-purpose-queue-footer"]').length,
        importAction: document.querySelector('.procurement-dialog-popup [data-testid="procurement-purpose-queue-panel"] [data-slot="button"]')?.getBoundingClientRect().toJSON() ?? null,
      }))
      expect(emptyGeometry.documentWidth).toBeLessThanOrEqual(width)
      expect(emptyGeometry.tableCount).toBe(0)
      expect(emptyGeometry.footerCount).toBe(0)
      await writeFile(resolve(screenshotDirectory, `purpose-queue-filter-empty-geometry-${width}.json`), `${JSON.stringify(emptyGeometry, null, 2)}\n`)
      await page.screenshot({ path: resolve(screenshotDirectory, `purpose-queue-filter-empty-${width}x${height}.png`), fullPage: true, animations: 'disabled' })
    }
    const resetQueueResponse = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/procurement/purpose-queue`)
    await purposeQueueFilter.fill('')
    expect((await resetQueueResponse).status()).toBe(200)
    await expect(page.getByTestId('procurement-purpose-queue-footer')).toBeVisible()
    const refilterQueueResponse = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/procurement/purpose-queue`)
    await purposeQueueFilter.fill(mixedOrder!.external_order_id)
    expect((await refilterQueueResponse).status()).toBe(200)
    await expect(pendingQueue).toHaveAttribute('data-loading', 'false')
    await expect(pendingGroup).toBeVisible()
    await page.setViewportSize({ width: 1920, height: 1080 })
    const classifyOrder = waitForApiResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/procurement/purpose`)
    await pendingGroup.getByRole('button', { name: '整单跨境备货' }).click()
    expect((await classifyOrder).status()).toBe(200)
    await expect(pendingGroup).toHaveCount(0)
    await page.getByRole('button', { name: '关闭 1688 订单导入与用途清单' }).click()
    await expect(page.getByTestId('procurement-order-line').first()).toBeVisible({ timeout: e2eResponseTimeout })
    const firstPurposeSelect = page.getByTestId('procurement-order-line').first().locator('.procurement-purpose-select')
    const purposeUpdate = waitForApiResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/procurement/purpose`)
    await firstPurposeSelect.click()
    await page.getByRole('option', { name: '赠品', exact: true }).click()
    expect((await purposeUpdate).status()).toBe(200)
    const statusNotice = page.getByRole('status').filter({ hasText: '已确认' })
    await expect(statusNotice).toBeVisible()
    for (const width of [1440, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
      const noticeGeometry = await statusNotice.evaluate((element) => {
        const style = getComputedStyle(element)
        const rect = element.getBoundingClientRect()
        const controls = document.querySelector<HTMLElement>('[data-testid="procurement-filter-row"]')!.getBoundingClientRect()
        const helper = document.querySelector<HTMLElement>('[data-testid="procurement-filter-hint"]')!.getBoundingClientRect()
        const tokenProbe = document.createElement('span')
        tokenProbe.style.color = 'var(--muted-foreground)'
        document.body.append(tokenProbe)
        const tokenColor = getComputedStyle(tokenProbe).color
        tokenProbe.remove()
        return { text: element.textContent, fontSize: style.fontSize, fontWeight: style.fontWeight, lineHeight: style.lineHeight, color: style.color, tokenColor, marginTop: style.marginTop, marginBottom: style.marginBottom, width: rect.width, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, gapFromControls: rect.top - controls.bottom, gapFromHelper: rect.top - helper.bottom }
      })
      expect(noticeGeometry.fontSize).toBe('12px')
      expect(noticeGeometry.fontWeight).toBe('400')
      expect(noticeGeometry.lineHeight).toBe('18px')
      expect(noticeGeometry.color).toBe(noticeGeometry.tokenColor)
      expect(noticeGeometry.gapFromHelper).toBe(8)
      expect(noticeGeometry.scrollWidth).toBeLessThanOrEqual(noticeGeometry.clientWidth)
      expect(noticeGeometry.text).toContain('已确认')
      await writeFile(resolve(screenshotDirectory, `item318-status-notice-${width}-light.json`), `${JSON.stringify(noticeGeometry, null, 2)}\n`)
      await page.screenshot({ path: resolve(screenshotDirectory, `item318-status-notice-${width}-light.png`), fullPage: true, animations: 'disabled' })
      await page.evaluate(() => document.documentElement.classList.add('dark'))
      const darkColor = await statusNotice.evaluate((element) => getComputedStyle(element).color)
      await expect.poll(() => statusNotice.evaluate((element) => getComputedStyle(element).color)).not.toBe(noticeGeometry.color)
      expect(darkColor).not.toBe(noticeGeometry.color)
      await page.screenshot({ path: resolve(screenshotDirectory, `item318-status-notice-${width}-dark.png`), fullPage: true, animations: 'disabled' })
      await page.evaluate(() => document.documentElement.classList.remove('dark'))
    }
    const procurementTabs = page.getByTestId('procurement-order-tabs').getByRole('tab')
    await expect(procurementTabs).toHaveCount(6)
    for (const label of ['全部订单', '待关联 SKU', '在途', '已收货', '交易成功', '交易关闭']) await expect(page.getByRole('tab', { name: new RegExp(label) })).toBeVisible()
    await page.getByRole('combobox', { name: '商品属性' }).click()
    for (const label of ['全部属性', '跨境备货', '赠品', '耗材', '自用']) await expect(page.getByRole('option', { name: label, exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.goto('/#procurement-orders')
    await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
    await page.setViewportSize({ width: 1920, height: 1080 })
    await expect(page.getByTestId('procurement-bulk-actions')).toHaveCount(0)
    await expect(page.getByTestId('procurement-orders-table-header').locator('thead tr').first().locator('th')).toHaveCount(7)
    await expect(page.getByTestId('procurement-orders-table')).not.toContainText('Offer ')
    await expect(page.getByTestId('procurement-orders-table')).not.toContainText('收货状态未知')
    await page.screenshot({ path: resolve(screenshotDirectory, 'list-all-1920x1080.png'), fullPage: true })
    await page.getByTestId('procurement-order-line').first().hover()
    await page.screenshot({ path: resolve(screenshotDirectory, 'list-row-hover-1920x1080.png'), fullPage: true })
    const populatedComputedStyle = await page.evaluate(() => {
      const style = (element: Element | null) => {
        if (!(element instanceof HTMLElement)) return null
        const computed = getComputedStyle(element)
        const bounds = element.getBoundingClientRect()
        return { selector: element.tagName.toLowerCase() + (typeof element.className === 'string' && element.className ? `.${element.className.trim().replaceAll(/\s+/g, '.')}` : ''), fontSize: computed.fontSize, fontWeight: computed.fontWeight, lineHeight: computed.lineHeight, color: computed.color, backgroundColor: computed.backgroundColor, borderColor: computed.borderColor, borderRadius: computed.borderRadius, textAlign: computed.textAlign, height: bounds.height, width: bounds.width, text: element.textContent?.trim().slice(0, 220) }
      }
      const table = document.querySelector('[data-testid="procurement-orders-table"]')
      const headerTable = document.querySelector('[data-testid="procurement-orders-table-header"]')
      const stickyHeader = document.querySelector('[data-testid="procurement-orders-table-sticky-header"]')
      const row = document.querySelector('[data-testid="procurement-order-line"]')
      const amount = row?.querySelector('[data-testid="procurement-order-line-amount"]')
      const group = document.querySelector('[data-testid="procurement-order-group"]')
      const trace = row?.querySelector('td:nth-child(2) span.tabular-nums')
      const topbar = document.querySelector<HTMLElement>('.topbar')
      const page = document.querySelector<HTMLElement>('.procurement-orders-page')
      const purposeSelect = row?.querySelector<HTMLElement>('[role="combobox"]')
      const purposeValue = purposeSelect?.querySelector<HTMLElement>('[data-slot="select-value"]')
      const scroller = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-scroll"] [data-slot="table-container"]')
      const rail = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-frame"] .table-horizontal-scrollbar')
      const thumb = rail?.querySelector<HTMLElement>('.table-horizontal-scrollbar-thumb')
      return { viewport: `${innerWidth}x${innerHeight}`, tableScroll: { scrollWidth: scroller?.scrollWidth ?? 0, clientWidth: scroller?.clientWidth ?? 0, overflow: Boolean(scroller && scroller.scrollWidth > scroller.clientWidth), railPresent: Boolean(rail), railHeight: rail?.getBoundingClientRect().height ?? 0, thumbHeight: thumb?.getBoundingClientRect().height ?? 0, maxDrag: Math.max(0, (scroller?.scrollWidth ?? 0) - (scroller?.clientWidth ?? 0)) }, table: style(table), header: style(headerTable?.querySelector('thead th:nth-child(2)') ?? null), purposeColumn: style(headerTable?.querySelector('thead th:nth-child(5)') ?? null), skuHeader: style(headerTable?.querySelector('thead th:nth-child(6)') ?? null), fulfillmentHeader: style(headerTable?.querySelector('thead th:nth-child(7)') ?? null), orderGroup: style(group), orderBadges: [...(group?.querySelectorAll('[data-slot="badge"]') ?? [])].map((badge) => style(badge)), line: style(row), stickyCheckCell: style(row?.querySelector('td:first-child') ?? null), productCell: style(row?.querySelector('td:nth-child(2)') ?? null), ordinaryCell: style(row?.querySelector('td:nth-child(3)') ?? null), sourceLink: style(row?.querySelector('a') ?? null), specBadge: style(row?.querySelector('[data-slot="badge"]') ?? null), trace: style(trace ?? null), amount: style(amount ?? null), amountSubline: style(amount?.parentElement?.querySelector('span:nth-of-type(2)') ?? null), purposeSelect: style(purposeSelect ?? null), purposeValueNotClipped: Boolean(purposeValue && purposeValue.scrollWidth <= purposeValue.clientWidth + 0.5), purposeCell: style(row?.querySelector('td:nth-child(5)') ?? null), purposeSuggestion: style(row?.querySelector('td:nth-child(5) button') ?? null), skuCell: style(row?.querySelector('td:nth-child(6)') ?? null), fulfillment: style(row?.querySelector('td:nth-child(7)') ?? null), fulfillmentBadge: style(row?.querySelector('td:nth-child(7) [data-slot="badge"]') ?? null), stickyHeaderZIndex: getComputedStyle(stickyHeader ?? document.body).zIndex, stickyHeaderBackground: stickyHeader ? getComputedStyle(stickyHeader).backgroundColor : null, stickyHeaderPosition: stickyHeader ? getComputedStyle(stickyHeader).position : null, stickyHeaderTop: stickyHeader ? getComputedStyle(stickyHeader).top : null, stickyCellZIndex: getComputedStyle(row?.querySelector('td.sticky') ?? document.body).zIndex, pageIsolation: page ? getComputedStyle(page).isolation : null, topbarZIndex: topbar ? getComputedStyle(topbar).zIndex : null, offerLabelPresent: document.body.innerText.includes('Offer '), tabsListHas72Class: /(?:^|\s)[^\s]*muted-foreground\/72(?:\s|$)/.test(document.querySelector('[aria-label="采购单据状态"]')?.className ?? '') }
    })
    expect(populatedComputedStyle.header?.fontSize).toBe('12px')
    expect(populatedComputedStyle.line?.fontSize).toBe('13px')
    expect(populatedComputedStyle.purposeColumn?.width).toBe(96)
    expect(populatedComputedStyle.purposeSelect?.fontSize).toBe('12px')
    expect(populatedComputedStyle.purposeSelect?.width).toBe(88)
    expect(populatedComputedStyle.purposeSelect?.height).toBe(28)
    expect(populatedComputedStyle.purposeValueNotClipped).toBe(true)
    expect(populatedComputedStyle.amount?.fontWeight).toBe('600')
    expect(populatedComputedStyle.stickyHeaderZIndex).toBe('30')
    expect(populatedComputedStyle.stickyHeaderBackground).toBe('oklch(0.985 0 none)')
    expect(populatedComputedStyle.stickyHeaderPosition).toBe('sticky')
    expect(populatedComputedStyle.stickyHeaderTop).toBe('56px')
    expect(populatedComputedStyle.purposeColumn?.textAlign).toBe('center')
    expect(populatedComputedStyle.skuHeader?.textAlign).toBe('center')
    expect(populatedComputedStyle.fulfillmentHeader?.textAlign).toBe('center')
    expect(populatedComputedStyle.purposeCell?.textAlign).toBe('right')
    expect(populatedComputedStyle.skuCell?.textAlign).toBe('center')
    expect(populatedComputedStyle.fulfillment?.textAlign).toBe('right')
    expect(populatedComputedStyle.stickyCellZIndex).toBe('10')
    expect(populatedComputedStyle.stickyCheckCell?.backgroundColor).toBe(populatedComputedStyle.productCell?.backgroundColor)
    expect(populatedComputedStyle.stickyCheckCell?.backgroundColor).toBe(populatedComputedStyle.ordinaryCell?.backgroundColor)
    expect(populatedComputedStyle.pageIsolation).toBe('isolate')
    expect(populatedComputedStyle.topbarZIndex).toBe('5')
    await writeFile(resolve(screenshotDirectory, 'computed-style-populated-1920.json'), `${JSON.stringify(populatedComputedStyle, null, 2)}\n`)
    await page.getByRole('tab', { name: /全部/ }).click()
    await expect(page.getByRole('tab', { name: /全部/ })).toHaveAttribute('aria-selected', 'true')
    await page.getByLabel('关键词', { exact: true }).fill(mixedOrder!.external_order_id)
    const groupHeaders = page.getByTestId('procurement-order-group')
    const headerCodes = await groupHeaders.evaluateAll((groups) => groups.map((group) => group.querySelector('[data-order-header]')?.getAttribute('data-order-header') ?? ''))
    expect(new Set(headerCodes).size).toBe(headerCodes.length)
    const largeOrderGroup = page.locator(`[data-order-header="${mixedOrder!.order_code}"]`)
    const alwaysExpandedLines = page.locator(`[data-testid="procurement-order-line"][data-order-code="${mixedOrder!.order_code}"]`)
    await expect(alwaysExpandedLines).toHaveCount(mixedOrder!.line_ids.length)
    await expect(largeOrderGroup.getByText(/展开\/收起/)).toHaveCount(0)
    await expect(largeOrderGroup.getByTestId('procurement-order-collapse-trigger')).toBeVisible()
    await page.setViewportSize({ width: 1280, height: 900 })
    await largeOrderGroup.scrollIntoViewIfNeeded()
    await page.screenshot({ path: resolve(screenshotDirectory, '09-order-group-expanded-1280x900.png'), fullPage: true })
    for (const width of [1920, 1440, 1280, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
      const tabRows = await page.getByTestId('procurement-order-tabs').getByRole('tab').evaluateAll((tabs) => tabs.map((tab) => Math.round(tab.getBoundingClientRect().top)))
      expect(new Set(tabRows).size).toBe(1)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    }
    await page.setViewportSize({ width: 1280, height: 900 })
    const detailRow = page.locator('[data-testid="procurement-order-line"]').first()
    await detailRow.evaluate((row) => row.scrollIntoView({ block: 'center', inline: 'nearest' }))
    await expect(detailRow).toBeInViewport()
    await detailRow.screenshot({ path: resolve(screenshotDirectory, '10-quantity-amount-detail-1280x900.png') })
    await page.setViewportSize({ width: 1920, height: 1080 })
    await expect(page.getByTestId('procurement-bulk-actions')).toHaveCount(0)
    const allVisibleRows = page.getByTestId('procurement-order-line')
    await allVisibleRows.nth(0).getByRole('checkbox').click()
    await allVisibleRows.nth(1).getByRole('checkbox').click()
    await expect(allVisibleRows.nth(0)).toHaveAttribute('data-state', 'selected')
    await expect(allVisibleRows.nth(1)).toHaveAttribute('data-state', 'selected')
    const selectedStickyColors = await allVisibleRows.nth(0).evaluate((row) => [...row.querySelectorAll<HTMLElement>('td.sticky')].map((cell) => getComputedStyle(cell).backgroundColor))
    expect(new Set(selectedStickyColors).size).toBe(1)
    expect(selectedStickyColors.every((color) => !color.startsWith('rgba('))).toBe(true)
    await allVisibleRows.nth(0).screenshot({ path: resolve(screenshotDirectory, 'list-row-selected-1920x1080.png') })
    const headerSelectAll = page.getByRole('checkbox', { name: '全选当前视图（最多 100 行）' })
    await expect(headerSelectAll).toBeVisible()
    await headerSelectAll.click()
    await expect(headerSelectAll).toHaveAttribute('aria-checked', 'true')
    await headerSelectAll.click()
    await expect(allVisibleRows.nth(0)).not.toHaveAttribute('data-state', 'selected')
    const mixedOrderCheckbox = page.getByRole('checkbox', { name: `选择订单 ${mixedOrder!.order_code} 的可见行` })
    await mixedOrderCheckbox.click()
    await expect(mixedOrderCheckbox).toHaveAttribute('aria-checked', 'true')
    await mixedOrderCheckbox.click()
    await expect(mixedOrderCheckbox).toHaveAttribute('aria-checked', 'false')

    const crossBorderRow = page.locator(`[data-line-id="${mixedOrder!.line_ids[0]}"]`)
    const crossBorder = waitForApiResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/procurement/purpose`)
    await crossBorderRow.getByRole('combobox').click()
    await page.getByRole('option', { name: '跨境备货' }).click()
    expect((await crossBorder).status()).toBe(200)
    const personalRow = page.locator(`[data-line-id="${mixedOrder!.line_ids[1]}"]`)
    const personalUse = waitForApiResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/procurement/purpose`)
    await personalRow.getByRole('combobox').click()
    await page.getByRole('option', { name: '自用' }).click()
    expect((await personalUse).status()).toBe(200)
    await page.getByRole('tab', { name: /全部/ }).click()
    await expect(page.locator(`[data-line-id="${mixedOrder!.line_ids[0]}"]`)).toContainText('跨境备货')
    await expect(page.locator(`[data-line-id="${mixedOrder!.line_ids[1]}"]`)).toContainText('自用')
    // 无需关联徽标使用中性蓝灰语义色，四视口均可见、有色、与规格次级徽标区分且不引起横向溢出。
    for (const width of [1920, 1440, 1280, 375]) {
      const height = width === 375 ? 812 : 900
      await page.setViewportSize({ width, height })
      const unneededBadge = page.locator(`[data-line-id="${mixedOrder!.line_ids[1]}"] .procurement-unneeded-badge`)
      await expect(unneededBadge).toHaveText('无需关联')
      const badgeGeometry = await unneededBadge.evaluate((element) => {
        const style = getComputedStyle(element)
        const spec = document.querySelector<HTMLElement>('[data-testid="procurement-order-line"] .procurement-spec-chip')
        const rect = element.getBoundingClientRect()
        return {
          viewport: `${innerWidth}x${innerHeight}`,
          backgroundColor: style.backgroundColor,
          color: style.color,
          fontWeight: style.fontWeight,
          fontSize: style.fontSize,
          height: rect.height,
          width: rect.width,
          specBackgroundColor: spec ? getComputedStyle(spec).backgroundColor : null,
          documentWidth: document.documentElement.scrollWidth,
        }
      })
      expect(badgeGeometry.backgroundColor).not.toBe('rgba(0, 0, 0, 0)')
      expect(badgeGeometry.backgroundColor).not.toBe(badgeGeometry.specBackgroundColor)
      expect(badgeGeometry.color).not.toBe(badgeGeometry.backgroundColor)
      expect(badgeGeometry.fontWeight).toBe('500')
      expect(badgeGeometry.fontSize).toBe('11px')
      expect(badgeGeometry.height).toBeGreaterThanOrEqual(20)
      expect(badgeGeometry.height).toBeLessThanOrEqual(22)
      expect(badgeGeometry.documentWidth).toBeLessThanOrEqual(width)
      await writeFile(resolve(screenshotDirectory, `unneeded-badge-geometry-${width}.json`), `${JSON.stringify(badgeGeometry, null, 2)}\n`)
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.screenshot({ path: resolve(screenshotDirectory, '06-one-order-mixed-purpose-1440x900.png'), fullPage: true })

    await page.setViewportSize({ width: 1920, height: 1080 })
    const skuDrawerRow = page.locator(`[data-line-id="${mixedOrder!.line_ids[0]}"]`)
    await expect(skuDrawerRow.getByRole('button', { name: '选 SKU', exact: true })).toHaveCount(0)
    await expect(skuDrawerRow.getByRole('button', { name: '快捷建档', exact: true })).toHaveCount(0)
    await expect(skuDrawerRow.getByRole('button', { name: '匹配SKU', exact: true })).toHaveCount(0)
    await expect(skuDrawerRow.getByRole('button', { name: '待选', exact: true })).toBeVisible()
    await skuDrawerRow.getByRole('button', { name: '待选', exact: true }).click()
    await expect(page.getByTestId('procurement-sku-drawer')).toBeVisible()
    await expect(page.getByTestId('procurement-sku-drawer')).toHaveAttribute('data-loading', 'false')
    await expect.poll(() => page.locator('.procurement-sku-popup').evaluate((element) => element.getBoundingClientRect().right)).toBeLessThanOrEqual(1921)
    await page.screenshot({ path: resolve(screenshotDirectory, 'sku-drawer-1920x1080.png'), fullPage: true, animations: 'disabled' })
    const quickCreate = page.getByTestId('procurement-quick-create')
    const topQuickCreate = page.getByTestId('procurement-drawer-top-quick-create')
    if (await topQuickCreate.isVisible()) {
      await topQuickCreate.getByRole('button', { name: '快捷建档', exact: true }).click()
      await expect(quickCreate).toBeVisible()
      await page.screenshot({ path: resolve(screenshotDirectory, 'quick-create-1920x1080.png'), fullPage: true })
      await page.getByRole('button', { name: '取消', exact: true }).click()
    }
    await page.getByRole('button', { name: '关闭关联内部 SKU 弹窗' }).click()
    await page.getByRole('button', { name: /映射记忆管理/ }).click()
    await expect(page.getByTestId('procurement-memory-manager')).toBeVisible()
    await page.screenshot({ path: resolve(screenshotDirectory, 'mapping-memory-1920x1080.png'), fullPage: true, animations: 'disabled' })
    await page.getByRole('button', { name: '关闭映射记忆管理' }).click()

    const suggestionUpload = await workbook('1688-ac1-synthetic.xlsx')
    await openImportFlow(page)
    await previewFile(page, 'synthetic-suggestion.xlsx', suggestionUpload.bytes)
    await commitPreview(page)
    await page.goto('/#procurement-orders')
    await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
    let suggested: { id: string; externalOrderId: string; externalProductId: string; suggestedPurpose: string | null } | undefined
    for (const orderId of suggestionUpload.orderIds) {
      const response = await page.evaluate(async (url) => {
        const result = await fetch(url)
        return await result.json() as { lines: Array<{ id: string; externalProductId: string; externalOrderId: string; suggestedPurpose: string | null }> }
      }, `/api/organizations/${fixture.organizationId}/procurement/orders?filter=unclassified&q=${orderId}`)
      suggested = response.lines.find((line) => line.suggestedPurpose)
      if (suggested) break
    }
    expect(suggested).toBeTruthy()
    if (!await page.getByTestId('procurement-purpose-queue').isVisible().catch(() => false)) {
      await page.getByRole('button', { name: /待判定用途/ }).click()
    }
    const suggestedQueue = page.getByTestId('procurement-purpose-queue')
    await expect(suggestedQueue).toHaveAttribute('data-loading', 'false')
    const suggestedQueueSearch = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/procurement/purpose-queue`)
    await page.getByLabel('筛选待判定用途').fill(suggested!.externalOrderId)
    expect((await suggestedQueueSearch).status()).toBe(200)
    await expect(suggestedQueue).toHaveAttribute('data-loading', 'false')
    const suggestedRow = page.locator(`[data-testid="procurement-purpose-queue-line"][data-line-id="${suggested!.id}"]`)
    await expect(suggestedRow).toContainText(/采纳：/)
    const suggestionButton = suggestedRow.locator('.suggest-btn')
    await expect(suggestionButton).toHaveCSS('height', '32px')
    await expect(suggestionButton).toHaveCSS('border-radius', '6px')
    await expect(suggestionButton).toHaveCSS('border-top-style', 'dashed')
    await expect(suggestionButton).toHaveCSS('font-size', '11px')
    for (const width of [1920, 1440, 1280, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
      const purposeGeometry = await suggestedRow.evaluate((row) => {
        const cell = row
        const suggestion = cell?.querySelector<HTMLElement>('.suggest-btn')
        const bounds = (element: HTMLElement | null | undefined) => {
          if (!element) return null
          const rect = element.getBoundingClientRect()
          return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height }
        }
        return {
          viewport: `${innerWidth}x${innerHeight}`,
          purpose: bounds(cell), suggestion: bounds(suggestion),
          suggestionInsidePurpose: Boolean(!suggestion || suggestion.getBoundingClientRect().left >= cell.getBoundingClientRect().left - 0.5 && suggestion.getBoundingClientRect().right <= cell.getBoundingClientRect().right + 0.5),
          dialogWidth: document.querySelector<HTMLElement>('.procurement-dialog-popup')?.getBoundingClientRect().width,
          documentWidth: document.documentElement.scrollWidth,
        }
      })
      expect(purposeGeometry.suggestionInsidePurpose).toBe(true)
      expect(purposeGeometry.documentWidth).toBeLessThanOrEqual(width)
      await writeFile(resolve(screenshotDirectory, `purpose-geometry-${width}.json`), `${JSON.stringify(purposeGeometry, null, 2)}\n`)
      await page.screenshot({ path: resolve(screenshotDirectory, `07-purpose-suggestion-confirmation-${width}.png`), fullPage: true })
    }
  } finally {
    await database.close()
  }
})
