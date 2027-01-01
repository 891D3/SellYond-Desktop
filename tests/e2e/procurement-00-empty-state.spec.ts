import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { e2eResponseTimeout } from './helpers.js'

const requireFromServer = createRequire(resolve(process.cwd(), 'apps/server/package.json'))
const ExcelJS = requireFromServer('exceljs') as typeof import('exceljs')

type Fixture = {
  admin: { email: string; password: string }
  member: { email: string; password: string }
  organizationId: string
}
let fixture: Fixture
// 截图只写入被 Git 忽略的本机目录，避免将采购样本带入 PR。
const screenshotDirectory = resolve(process.cwd(), 'test-results/private-procurement-batch2-screenshots')
const batch3ScreenshotDirectory = resolve(process.cwd(), 'test-results/private-procurement-batch3-screenshots')

test.use({ trace: 'off' })

test.beforeAll(async () => {
  fixture = JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
  await mkdir(screenshotDirectory, { recursive: true })
  await mkdir(batch3ScreenshotDirectory, { recursive: true })
})

/** 空状态导航验收只读取批次 1 准备的合成组织，不创建采购单据或调用提交 API。 */
async function loginToProcurement(page: Page, account: Fixture['admin'] | Fixture['member']) {
  await page.goto('/')
  await page.getByLabel('邮箱').fill(account.email)
  await page.getByLabel('密码').fill(account.password)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
  await page.goto('/#procurement-orders')
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible({ timeout: e2eResponseTimeout })
  const procurementToggle = page.getByRole('button', { name: '采购管理', exact: true })
  if (await procurementToggle.getAttribute('aria-expanded') !== 'true') await procurementToggle.click()
  await expect(procurementToggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('link', { name: '采购单据', exact: true })).toBeVisible()
}

test('Admin 可从空状态 CTA 或采购操作区打开内嵌导入工作台', async ({ page }) => {
  await loginToProcurement(page, fixture.admin)
  await expect(page.getByText('暂无采购单据')).toBeVisible({ timeout: e2eResponseTimeout })
  await page.setViewportSize({ width: 1920, height: 1080 })

  const operations = page.getByTestId('procurement-actions')
  await expect(operations.getByRole('button', { name: /1688订单导入/ })).toBeEnabled()
  await expect(operations.getByRole('button', { name: /1688订单导入/ })).toHaveCount(1)
  const toolbarLayout = await page.evaluate(() => {
    const topbar = document.querySelector<HTMLElement>('[data-testid="procurement-page-heading"]')
    const tabs = document.querySelector<HTMLElement>('[data-testid="procurement-order-tabs"]')
    const toolbar = document.querySelector<HTMLElement>('[data-testid="procurement-filter-row"]')
    const actions = document.querySelector<HTMLElement>('[data-testid="procurement-actions"]')
    if (!topbar || !tabs || !toolbar || !actions) throw new Error('采购工具栏布局节点缺失')
    const tabsRect = tabs.getBoundingClientRect()
    const actionsRect = actions.getBoundingClientRect()
    return {
      topbarBottom: topbar.getBoundingClientRect().bottom,
      tabsCenter: tabsRect.top + tabsRect.height / 2,
      actionsCenter: actionsRect.top + actionsRect.height / 2,
      tabsRight: tabsRect.right,
      actionsLeft: actionsRect.left,
      actionsRight: actionsRect.right,
      toolbarTop: toolbar.getBoundingClientRect().top,
      toolbarBottom: toolbar.getBoundingClientRect().bottom,
    }
  })
  expect(Math.abs(toolbarLayout.tabsCenter - toolbarLayout.actionsCenter)).toBeLessThanOrEqual(2)
  expect(toolbarLayout.tabsRight).toBeLessThanOrEqual(toolbarLayout.actionsLeft)
  expect(toolbarLayout.actionsRight).toBeLessThanOrEqual(await page.evaluate(() => document.documentElement.clientWidth + 1))
  expect(toolbarLayout.toolbarTop).toBeGreaterThan(toolbarLayout.topbarBottom)
  for (const width of [1920, 1440, 1280, 375, 320]) {
    const height = width <= 375 ? 812 : 900
    await page.setViewportSize({ width, height })
    const paginationBar = page.getByTestId('procurement-pagination-bar')
    const mergedHeader = await page.evaluate(() => {
      const topbar = document.querySelector<HTMLElement>('[data-testid="procurement-page-heading"]')!
      const tabs = document.querySelector<HTMLElement>('[data-testid="procurement-order-tabs"]')!
      const actions = document.querySelector<HTMLElement>('[data-testid="procurement-actions"]')!
      const filters = document.querySelector<HTMLElement>('[data-testid="procurement-filter-row"]')!
      const tabsRect = tabs.getBoundingClientRect()
      const actionsRect = actions.getBoundingClientRect()
      return {
        documentWidth: document.documentElement.scrollWidth,
        viewportWidth: document.documentElement.clientWidth,
        tabsRect: { left: tabsRect.left, top: tabsRect.top, right: tabsRect.right, bottom: tabsRect.bottom, width: tabsRect.width, height: tabsRect.height },
        actionsRect: { left: actionsRect.left, top: actionsRect.top, right: actionsRect.right, bottom: actionsRect.bottom, width: actionsRect.width, height: actionsRect.height },
        tabsWidth: tabsRect.width,
        tabsBottom: tabsRect.bottom,
        tabsRight: tabsRect.right,
        actionsLeft: actionsRect.left,
        actionsTop: actionsRect.top,
        actionsBottom: actionsRect.bottom,
        verticalOverlap: tabsRect.bottom > actionsRect.top + 1 && tabsRect.top < actionsRect.bottom - 1,
        horizontalOverlap: tabsRect.right > actionsRect.left + 1 && tabsRect.left < actionsRect.right - 1,
        centerlineDeviation: Math.abs((tabsRect.top + tabsRect.height / 2) - (actionsRect.top + actionsRect.height / 2)),
        overlaps: tabsRect.bottom > actionsRect.top + 1 && tabsRect.top < actionsRect.bottom - 1 && tabsRect.right > actionsRect.left + 1 && tabsRect.left < actionsRect.right - 1,
        actionsWithinViewport: actionsRect.right <= document.documentElement.clientWidth + 1,
        filtersBelowHeader: filters.getBoundingClientRect().top >= topbar.getBoundingClientRect().bottom,
      }
    })
    expect(mergedHeader.documentWidth, `采购页在 ${width}px 不应横向溢出`).toBeLessThanOrEqual(mergedHeader.viewportWidth)
    expect(mergedHeader.actionsWithinViewport, `采购操作应位于视口内 ${width}px`).toBe(true)
    expect(mergedHeader.filtersBelowHeader, `采购筛选应位于合并工具栏下方 ${width}px`).toBe(true)
    if (width <= 760) {
      expect(mergedHeader.tabsBottom, `移动端页签应位于操作区上方 ${width}px`).toBeLessThanOrEqual(mergedHeader.actionsTop + 1)
      expect(mergedHeader.verticalOverlap && mergedHeader.horizontalOverlap, `移动端页签与操作不应重叠 ${width}px：${JSON.stringify({ tabsRect: mergedHeader.tabsRect, actionsRect: mergedHeader.actionsRect, verticalOverlap: mergedHeader.verticalOverlap, horizontalOverlap: mergedHeader.horizontalOverlap })}`).toBe(false)
      expect(mergedHeader.tabsWidth, `移动端页签宽度至少为视口的 80% ${width}px`).toBeGreaterThanOrEqual(width * 0.8)
    } else {
      expect(mergedHeader.centerlineDeviation, `采购页签与操作应垂直居中 ${width}px`).toBeLessThanOrEqual(2)
      expect(mergedHeader.overlaps, `采购页签与操作不应重叠 ${width}px`).toBe(false)
      expect(mergedHeader.tabsRight).toBeLessThanOrEqual(mergedHeader.actionsLeft)
    }
    const emptyPagination = await page.evaluate(() => {
      const frame = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-frame"]')
      const bar = document.querySelector<HTMLElement>('[data-testid="procurement-pagination-bar"]')
      const select = bar?.querySelector<HTMLElement>('[data-slot="select-trigger"]')
      const pageLink = bar?.querySelector<HTMLElement>('[data-slot="pagination-link"][aria-current="page"]')
      const links = [...(bar?.querySelectorAll<HTMLElement>('[data-slot="pagination-link"]') ?? [])]
      const rect = bar?.getBoundingClientRect()
      const style = bar ? getComputedStyle(bar) : null
      return {
        viewport: `${innerWidth}x${innerHeight}`,
        documentWidth: document.documentElement.scrollWidth,
        insideFrame: Boolean(frame && bar && frame.contains(bar)),
        parentIsFrame: Boolean(frame && bar && bar.parentElement === frame),
        frameRadius: frame ? getComputedStyle(frame).borderRadius : null,
        surfaceToken: document.querySelector<HTMLElement>('.procurement-orders-page') ? getComputedStyle(document.querySelector<HTMLElement>('.procurement-orders-page')!).getPropertyValue('--procurement-surface').trim() : null,
        bottomLeftRadius: style?.borderBottomLeftRadius ?? null,
        bottomRightRadius: style?.borderBottomRightRadius ?? null,
        backgroundColor: style?.backgroundColor ?? null,
        borderTopWidth: style?.borderTopWidth ?? null,
        borderTopStyle: style?.borderTopStyle ?? null,
        borderLeftWidth: style?.borderLeftWidth ?? null,
        borderRightWidth: style?.borderRightWidth ?? null,
        borderBottomWidth: style?.borderBottomWidth ?? null,
        height: rect?.height ?? 0,
        scrollWidth: bar?.scrollWidth ?? 0,
        clientWidth: bar?.clientWidth ?? 0,
        totalText: bar?.querySelector<HTMLElement>('[data-testid="procurement-pagination-total"]')?.textContent?.trim() ?? '',
        rangeText: bar?.querySelector<HTMLElement>('[data-testid="procurement-pagination-range"]')?.textContent?.trim() ?? '',
        syncText: bar?.querySelector<HTMLElement>('[data-testid="procurement-pagination-sync"]')?.textContent?.trim() ?? '',
        pageSizeText: bar?.querySelector<HTMLElement>('.procurement-page-size')?.textContent?.trim() ?? '',
        selectText: select?.textContent?.trim() ?? '',
        pageLinkText: pageLink?.textContent?.trim() ?? '',
        pageLinkCurrent: pageLink?.getAttribute('aria-current') ?? null,
        previousDisabled: links.find((link) => link.getAttribute('aria-label') === '上一页')?.getAttribute('aria-disabled') ?? null,
        nextDisabled: links.find((link) => link.getAttribute('aria-label') === '下一页')?.getAttribute('aria-disabled') ?? null,
        oldOutsidePaginationCount: document.querySelectorAll('[data-testid="procurement-pagination"]').length,
        oldFooterCount: document.querySelectorAll('[data-testid="procurement-table-footer"]').length,
      }
    })
    expect(emptyPagination.insideFrame).toBe(true)
    expect(emptyPagination.parentIsFrame).toBe(true)
    expect(emptyPagination.frameRadius).toBe('10px')
    expect(emptyPagination.bottomLeftRadius).toBe('10px')
    expect(emptyPagination.bottomRightRadius).toBe('10px')
    expect(emptyPagination.surfaceToken).not.toBe('')
    const normalizeSurfaceColor = (value: string) => value.replace(/oklch\(([\d.]+)%/, (_, percentage: string) => `oklch(${Number(percentage) / 100}`)
    expect(normalizeSurfaceColor(emptyPagination.backgroundColor)).toBe(normalizeSurfaceColor(emptyPagination.surfaceToken))
    expect(emptyPagination.backgroundColor).not.toBe('rgb(17, 17, 17)')
    expect(emptyPagination.borderTopWidth).toBe('1px')
    expect(emptyPagination.borderTopStyle).toBe('solid')
    expect(emptyPagination.borderLeftWidth).toBe('0px')
    expect(emptyPagination.borderRightWidth).toBe('0px')
    expect(emptyPagination.borderBottomWidth).toBe('0px')
    expect(emptyPagination.height).toBeGreaterThanOrEqual(48)
    if (width >= 1280) expect(emptyPagination.height).toBeLessThanOrEqual(52)
    expect(emptyPagination.scrollWidth).toBeLessThanOrEqual(emptyPagination.clientWidth + 0.5)
    expect(emptyPagination.totalText).toBe('共 0 笔订单')
    expect(emptyPagination.rangeText).toBe('第 0–0 笔，共 0 笔')
    expect(emptyPagination.syncText).toBe('上次同步：尚未同步')
    expect(emptyPagination.pageSizeText).toContain('每页')
    expect(emptyPagination.selectText).toBe('50 行')
    expect(emptyPagination.pageLinkText).toBe('1')
    expect(emptyPagination.pageLinkCurrent).toBe('page')
    expect(emptyPagination.previousDisabled).toBe('true')
    expect(emptyPagination.nextDisabled).toBe('true')
    expect(emptyPagination.oldOutsidePaginationCount).toBe(0)
    expect(emptyPagination.oldFooterCount).toBe(0)
    expect(emptyPagination.documentWidth).toBeLessThanOrEqual(width)
    await writeFile(resolve(batch3ScreenshotDirectory, `empty-pagination-geometry-${width}.json`), `${JSON.stringify(emptyPagination, null, 2)}\n`)
    if (width === 1440) {
      await paginationBar.screenshot({ path: resolve(batch3ScreenshotDirectory, 'item334-procurement-pagination-1440-light.png'), animations: 'disabled' })
    }
    await page.screenshot({ path: resolve(batch3ScreenshotDirectory, `empty-pagination-bar-${width}x${height}.png`), fullPage: true, animations: 'disabled' })
  }
  await page.setViewportSize({ width: 1920, height: 1080 })
  const emptyStateAction = page.getByTestId('procurement-empty-actions').getByRole('button', { name: '1688订单导入' })
  await expect(emptyStateAction).toBeVisible()
  await page.screenshot({ path: resolve(screenshotDirectory, '08-procurement-empty-state-import-cta-1920x1080.png'), fullPage: true })

  await emptyStateAction.click()
  const importDialog = page.getByRole('dialog', { name: '导入 1688 订单' })
  await expect(importDialog).toBeVisible()
  await expect(page.getByTestId('procurement-import-steps')).toBeVisible()
  await expect(page).toHaveURL(/#procurement-orders$/)
  await page.getByRole('button', { name: '关闭 1688 订单导入与用途清单' }).click()

  await operations.getByRole('button', { name: /1688订单导入/ }).click()
  await expect(importDialog).toBeVisible()
  await expect(page).toHaveURL(/#procurement-orders$/)
})

test('无 purchase.edit 的成员可读空状态，但没有导入 CTA 或预留操作', async ({ page }) => {
  await loginToProcurement(page, fixture.member)
  await expect(page.getByText('暂无采购单据')).toBeVisible()
  await expect(page.getByTestId('procurement-actions')).toBeVisible()
  await expect(page.getByTestId('procurement-actions').getByRole('button', { name: /映射记忆管理/ })).toBeVisible()
  await expect(page.getByTestId('procurement-actions').getByRole('button', { name: /1688订单导入|查看待判定/ })).toHaveCount(0)
  await expect(page.getByTestId('procurement-empty-actions')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '厂家直采建单（即将上线）' })).toHaveCount(0)
})

test('列表加载态显示读取反馈且无表外旧分页，完成后空态分页显示尚未同步', async ({ page }) => {
  const ordersPath = `/api/organizations/${fixture.organizationId}/procurement/orders`
  await page.route('**/api/organizations/*/procurement/orders?*', async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 800))
    return route.continue()
  })
  await page.goto('/')
  await page.getByLabel('邮箱').fill(fixture.admin.email)
  await page.getByLabel('密码').fill(fixture.admin.password)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
  const loadingResponsePromise = page.waitForResponse((response) => response.request().method() === 'GET' && new URL(response.url()).pathname === ordersPath, { timeout: e2eResponseTimeout })
  await page.goto('/#procurement-orders')
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
  await expect(page.getByText('正在读取采购单据…', { exact: true })).toBeVisible()
  await expect(page.getByTestId('procurement-orders-table-frame')).toHaveCount(0)
  await expect(page.getByTestId('procurement-pagination-bar')).toHaveCount(0)
  await expect(page.locator('[data-testid="procurement-pagination"]')).toHaveCount(0)
  const loadingResponse = await loadingResponsePromise
  expect(loadingResponse.status()).toBe(200)
  const loadingBody = await loadingResponse.json() as { pagination: { totalCount: number }; orderSummary: { totalOrders: number; pageOrderRanks: number[]; latestImportAt: string | null } }
  expect(loadingBody.pagination.totalCount).toBe(0)
  expect(loadingBody.orderSummary.totalOrders).toBe(0)
  expect(loadingBody.orderSummary.pageOrderRanks).toEqual([])
  expect(loadingBody.orderSummary.latestImportAt).toBeNull()
  await expect(page.getByTestId('procurement-pagination-bar')).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByTestId('procurement-pagination-total')).toHaveText('共 0 笔订单')
  await expect(page.getByTestId('procurement-pagination-range')).toHaveText('第 0–0 笔，共 0 笔')
  await expect(page.getByTestId('procurement-pagination-sync')).toHaveText('上次同步：尚未同步')
  const emptyBarPlacement = await page.evaluate(() => {
    const frame = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-frame"]')
    const bar = document.querySelector<HTMLElement>('[data-testid="procurement-pagination-bar"]')
    return { insideFrame: Boolean(frame && bar && frame.contains(bar)), oldOutsidePaginationCount: document.querySelectorAll('[data-testid="procurement-pagination"]').length }
  })
  expect(emptyBarPlacement.insideFrame).toBe(true)
  expect(emptyBarPlacement.oldOutsidePaginationCount).toBe(0)
  await page.unroute('**/api/organizations/*/procurement/orders?*')
})

test('只读成员可以打开合并入口查看待判定清单，但看不到导入和判定控件', async ({ page, browser }) => {
  await loginToProcurement(page, fixture.admin)
  await page.getByTestId('procurement-actions').getByRole('button', { name: /1688订单导入/ }).click()
  await expect(page.getByRole('dialog', { name: '导入 1688 订单' })).toBeVisible()
  // 为本用例分配独立的外部订单、商品与 SKU 编号，避免清空队列后影响后续用途建议历史用例。
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await readFile(resolve(process.cwd(), 'tests/fixtures/procurement/1688-ac1-synthetic.xlsx')))
  const worksheet = workbook.worksheets[0]
  if (!worksheet) throw new Error('synthetic fixture worksheet missing')
  const orderIds = new Map<string, string>()
  const productIds = new Map<string, string>()
  const skuIds = new Map<string, string>()
  const base = 9600000000000000000n + BigInt(Date.now()) * 1000n + BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 8)}`)
  for (let row = 2; row <= worksheet.rowCount; row += 1) {
    const rowData = worksheet.getRow(row)
    const orderCell = rowData.getCell(1)
    if (!(orderCell.isMerged && orderCell.master.address !== orderCell.address)) {
      const originalOrder = String(orderCell.value ?? '')
      if (originalOrder) {
        if (!orderIds.has(originalOrder)) orderIds.set(originalOrder, String(base + BigInt(orderIds.size)))
        orderCell.value = orderIds.get(originalOrder)!
      }
    }
    const productCell = rowData.getCell(25)
    const skuCell = rowData.getCell(26)
    const originalProduct = String(productCell.value ?? '')
    const originalSku = String(skuCell.value ?? '')
    if (originalProduct) {
      if (!productIds.has(originalProduct)) productIds.set(originalProduct, String(base + 1000n + BigInt(productIds.size)))
      productCell.value = productIds.get(originalProduct)!
    }
    if (originalSku) {
      const key = `${originalProduct}:${originalSku}`
      if (!skuIds.has(key)) skuIds.set(key, String(base + 2000n + BigInt(skuIds.size)))
      skuCell.value = skuIds.get(key)!
    }
  }
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer())
  await page.getByLabel('1688 订单文件').setInputFiles({ name: 'read-only-queue-synthetic.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: bytes })
  const preview = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/procurement/import-preview'))
  await page.getByRole('button', { name: '校验并预览' }).click()
  expect((await preview).status()).toBe(200)
  await page.getByRole('button', { name: '继续校验确认' }).click()
  const supplierDialog = page.getByTestId('procurement-unmatched-suppliers-dialog')
  if (await supplierDialog.isVisible().catch(() => false)) {
    await supplierDialog.getByRole('button', { name: '暂不创建，仅保留名称快照' }).click()
  }
  await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
  await page.getByRole('button', { name: '进入入库' }).click()
  const committed = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/procurement/import'))
  await page.getByRole('button', { name: '确认导入快照' }).click()
  expect((await committed).status()).toBe(201)
  await expect(page.getByTestId('procurement-import-result-notice')).toBeVisible()
  await page.getByRole('button', { name: '关闭', exact: true }).click()

  const readerContext = await browser.newContext()
  try {
    const readerPage = await readerContext.newPage()
    await loginToProcurement(readerPage, fixture.member)
    const readOnlyEntry = readerPage.getByTestId('procurement-actions').getByRole('button', { name: /查看待判定/ })
    await expect(readOnlyEntry).toBeVisible()
    const pendingSummary = await readerPage.evaluate(async (organizationId) => {
      const response = await fetch(`/api/organizations/${organizationId}/procurement/purpose-queue?page=1&pageSize=100&dateFrom=1900-01-01&dateTo=9999-12-31`, { credentials: 'same-origin' })
      return await response.json() as { counts: { unclassified: number }; pagination: { totalCount: number }; lines: Array<{ orderStatus: string }> }
    }, fixture.organizationId)
    expect(pendingSummary.counts.unclassified).toBeGreaterThan(0)
    expect(pendingSummary.pagination.totalCount).toBeGreaterThan(0)
    expect(pendingSummary.lines.every((line) => line.orderStatus !== 'closed')).toBe(true)
    await expect(readOnlyEntry).toContainText(String(pendingSummary.counts.unclassified))
    await readOnlyEntry.click()
    await expect(readerPage.getByRole('dialog')).toBeVisible()
    await expect(readerPage.getByTestId('procurement-purpose-queue-line').first()).toBeVisible()
    await expect(readerPage.getByRole('button', { name: '导入1688', exact: true })).toHaveCount(0)
    await expect(readerPage.getByRole('combobox', { name: /用途/ })).toHaveCount(0)
    await expect(readerPage.getByRole('button', { name: /批量标/ })).toHaveCount(0)
    await expect(readerPage.getByTestId('procurement-purpose-queue-line').getByRole('checkbox')).toHaveCount(0)
    await expect(readerPage.getByTestId('procurement-purpose-queue-footer')).toBeVisible()
  } finally {
    await readerContext.close()
  }

  // 全部判定完成后队列进入真正空态：隐藏底部批量操作栏与分页，仅保留空态说明、导入1688 与返回主列表入口。
  await page.getByTestId('procurement-actions').getByRole('button', { name: /1688订单导入/ }).click()
  await expect(page.getByTestId('procurement-purpose-queue')).toBeVisible()
  await expect(page.getByTestId('procurement-purpose-queue')).toHaveAttribute('data-loading', 'false')
  await expect(page.getByTestId('procurement-purpose-queue-footer')).toBeVisible()
  for (let round = 0; round < 5; round += 1) {
    if (await page.getByTestId('procurement-purpose-queue-line').count() === 0) break
    await page.getByRole('checkbox', { name: '选择当前待判定页（最多 100 行）' }).click()
    const batchMark = page.waitForResponse((response) => response.request().method() === 'PATCH' && response.url().includes('/procurement/purpose'))
    const queueReload = page.waitForResponse((response) => response.request().method() === 'GET' && response.url().includes('/procurement/purpose-queue'))
    await page.getByTestId('procurement-purpose-queue-footer').getByRole('button', { name: '批量标跨境备货', exact: true }).click()
    expect((await batchMark).status()).toBe(200)
    expect((await queueReload).status()).toBe(200)
    await expect(page.getByTestId('procurement-purpose-queue')).toHaveAttribute('data-loading', 'false')
  }
  await expect(page.getByTestId('procurement-purpose-queue-table')).toHaveCount(0)
  await expect(page.getByTestId('procurement-purpose-queue-footer')).toHaveCount(0)
  await expect(page.getByText('当前没有可展示的待判定用途订单', { exact: true })).toBeVisible()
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
    }))
    expect(emptyGeometry.documentWidth).toBeLessThanOrEqual(width)
    expect(emptyGeometry.tableCount).toBe(0)
    expect(emptyGeometry.footerCount).toBe(0)
    await writeFile(resolve(batch3ScreenshotDirectory, `purpose-queue-truly-empty-geometry-${width}.json`), `${JSON.stringify(emptyGeometry, null, 2)}\n`)
    await page.screenshot({ path: resolve(batch3ScreenshotDirectory, `purpose-queue-truly-empty-${width}x${height}.png`), fullPage: true, animations: 'disabled' })
  }
  await page.getByRole('button', { name: '返回主列表', exact: true }).click()
  await expect(page.getByRole('dialog')).toBeHidden()
})
