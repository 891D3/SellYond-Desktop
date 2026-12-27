import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const organizationId = '33600000-0000-4000-8000-000000000001'
const storeId = '33600000-0000-4000-8000-000000000002'
const emptyStoreId = '33600000-0000-4000-8000-000000000003'
const targetRussian = 'купить защитный чехол для телефона samsung galaxy ultra прочный противоударный прозрачный'
const screenshotDir = resolve(process.cwd(), 'test-results/item337-p0')
let savedTranslation = false
let translationSaveCalls = 0
let submittedSlotsJson = ''
let overviewRequests: URL[] = []

const metric = (overrides: Partial<{ buyersSearched: number | null; buyerWeeks: number | null; orderedItems: number | null; orderedAmount: number | null; s2oProxy: number | null; status: 'ready' | 'pending'; expectedDate: string | null }> = {}) => ({
  buyersSearched: 12, buyerWeeks: 12, orderedItems: 2, orderedAmount: 399, s2oProxy: 2 / 12, status: 'ready' as const, expectedDate: null, ...overrides,
})

function overview(store: string) {
  if (store === emptyStoreId) return {
    store: { id: store, name: 'Empty E2E Store' }, alert: 'UPSTREAM_STALE',
    kpis: { watchedSkus: 0, queryCount: 0, buyersSearched: 0, orderedItems: 0, s2oProxy: null }, rows: [], trend: [], optimizationMarkers: [], skuRanking: [],
  }
  const rows = Array.from({ length: 23 }, (_, index) => ({
    sku: `SKU-${String(index + 1).padStart(4, '0')}`,
    query_norm: index === 0 ? targetRussian : `запрос ${index + 1} чехол телефона`,
    query_raw: index === 0 ? targetRussian : `запрос ${index + 1} чехол телефона`,
    zhTranslation: index === 0 ? '三星 Galaxy 防摔透明手机壳' : '', zhIntentNote: index === 0 ? '用户正在寻找适配三星手机的透明防摔壳。' : null,
    start: '2026-12-01', end: '2026-12-07', buyersSearched: index === 0 ? 98542 : 100 - index,
    orderedItems: index % 3, orderedAmount: 799 + index * 20, avg_position: index + 1, productImageUrl: null,
  }))
  return {
    store: { id: store, name: 'Synthetic Main Store' }, alert: 'AUTH_EXPIRED',
    kpis: { watchedSkus: 23, queryCount: 23, buyersSearched: 98542, orderedItems: 420, s2oProxy: 420 / 98542 },
    rows,
    trend: [
      { start: '2026-12-01', end: '2026-12-07', buyersSearched: 1120, orderedItems: 37 },
      { start: '2026-12-08', end: '2026-12-14', buyersSearched: 1280, orderedItems: 49 },
      { start: '2026-12-15', end: '2026-12-21', buyersSearched: 1210, orderedItems: 44 },
      { start: '2026-12-22', end: '2026-12-28', buyersSearched: 1450, orderedItems: 61 },
    ],
    optimizationMarkers: [{ sku: 'SKU-0001', batch_id: 'BATCH-336-E2E', effective_at: '2026-12-16T09:00:00.000Z' }],
    skuRanking: rows.map((row) => ({ sku: row.sku, productImageUrl: null, buyersSearched: row.buyersSearched, orderedItems: row.orderedItems, s2oProxy: row.orderedItems / row.buyersSearched })),
  }
}

function attribution() {
  const isVerified = savedTranslation
  return {
    batch: { batch_id: 'BATCH-336-E2E', sku: 'SKU-0001', effective_at: '2026-12-10T09:00:00Z', changed_fields: ['title'], confounder_flags: ['促销价格同步调整'] },
    windows: {
      d0: '2026-12-10', baselineEnd: '2026-12-09',
      t7: { start: '2026-12-11', end: '2026-12-17' }, t14: { start: '2026-12-18', end: '2026-12-24' },
      t28: { start: '2027-01-01', end: '2027-01-07' },
    },
    transition: metric({ buyersSearched: null, buyerWeeks: null, orderedItems: null, orderedAmount: null, s2oProxy: null, status: 'pending', expectedDate: '2026-12-12' }),
    hitRates: {
      exposure: { hits: 2, total: 3, rate: 2 / 3 }, serpTop36: { hits: 1, total: 3, rate: 1 / 3 }, ordered: { hits: 1, total: 3, rate: 1 / 3 },
    },
    orderDelta: { total: 3, attributed: 2, unattributed: 1 },
    terms: [
      { queryNorm: targetRussian, queryRu: targetRussian, translation: isVerified ? 'Samsung Galaxy 超强透明防摔手机壳' : '', intent: null,
        humanVerified: isVerified, baseline: metric({ buyersSearched: 80, buyerWeeks: 80, orderedItems: 4 }),
        t7: metric(), t14: metric({ buyersSearched: null, buyerWeeks: null, orderedItems: null, status: 'pending', expectedDate: '2026-12-26' }),
        t28: metric({ buyersSearched: 0, buyerWeeks: 0, orderedItems: 0, s2oProxy: null }), cumulative28: metric({ buyersSearched: 10, buyerWeeks: 40, orderedItems: 9 }), quadrant: 'lost' },
      { queryNorm: 'чехол самсунг прозрачный', queryRu: 'чехол самсунг прозрачный', translation: '透明三星手机壳', intent: '保护手机',
        humanVerified: true, baseline: metric(), t7: metric(), t14: metric(), t28: metric(), cumulative28: metric({ buyerWeeks: 48 }), quadrant: 'surge' },
    ],
  }
}

/** Replace every app API response so this UI-only acceptance never requires M1's absent schema. */
async function installFixtureRoutes(page: Page) {
  savedTranslation = false
  overviewRequests = []
  translationSaveCalls = 0
  submittedSlotsJson = ''
  await page.route('**/api/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    let payload: unknown = {}
    if (url.pathname === '/api/auth/session') {
      payload = { authenticated: true, user: { id: 'm2-synthetic-user', email: 'm2-synthetic@example.com' } }
    } else if (url.pathname === '/api/me') {
      payload = { user: { id: 'm2-synthetic-user', email: 'm2-synthetic@example.com' }, profile: { user_id: 'm2-synthetic-user', email: 'm2-synthetic@example.com', display_name: 'M2 合成用户' }, settings: { preferences: {} } }
    } else if (url.pathname === '/api/organizations') {
      payload = { organizations: [{ id: organizationId, name: 'M2 合成组织', website: null, description: null, status: 'active', created_by: 'm2-synthetic-user', role: 'admin', membershipId: 'm2-synthetic-membership', capabilities: ['ozon.keyword-analysis.view', 'ozon.keyword-analysis.edit'] }] }
    } else if (url.pathname.endsWith('/workbench-setup')) {
      payload = { setup: { completed: true, completedSteps: ['organization', 'business', 'members', 'roles'], visitedSteps: [] } }
    } else if (url.pathname === '/api/ozon/keyword-analysis/stores') {
      payload = { stores: [{ id: storeId, accountName: 'Synthetic Main Store' }, { id: emptyStoreId, accountName: 'Empty E2E Store' }] }
    } else if (url.pathname === '/api/ozon/keyword-analysis/overview') {
      overviewRequests.push(url)
      payload = overview(url.searchParams.get('storeId') ?? storeId)
    } else if (url.pathname === '/api/ozon/keyword-analysis/attribution') {
      payload = attribution()
    } else if (url.pathname === '/api/ozon/keyword-analysis/translations' && request.method() === 'PUT') {
      translationSaveCalls += 1
      savedTranslation = true
      payload = { ok: true, humanVerified: true }
    } else if (url.pathname.endsWith('/trajectory')) {
      payload = { queryNorm: targetRussian, translation: { translation: 'Samsung Galaxy 防摔手机壳', humanVerified: true }, series: url.searchParams.get('queryNorm') === 'no-data' ? [] : [{ sku: 'SKU-0001', start: '2026-12-01', end: '2026-12-07', buyersSearched: 98542, orderedItems: 420 }], serp: [{ checkedAt: '2026-12-27T03:00:00Z', sku: 'SKU-0001', foundInTopN: true, rankPos: 3, hasWarning: false, competitors: Array.from({ length: 10 }, (_, index) => ({ rank_pos: index + 1, sku: `COMP-${index + 1}`, title: `竞品 ${index + 1}` })) }] }
    } else if (url.pathname.endsWith('/batches') && request.method() === 'GET') {
      payload = { rows: [{ batchId: 'BATCH-336-E2E', sku: 'SKU-0001', effectiveAt: '2026-12-10T09:00:00Z', type: 'title', changedFields: ['title'], targetKeywords: [targetRussian], productImageUrl: null }], total: 1, page: 1, pageSize: 10 }
    } else if (url.pathname.endsWith('/batches') && request.method() === 'POST') {
      submittedSlotsJson = String((request.postDataJSON() as { slotsJson?: string }).slotsJson ?? '')
      payload = { batchId: 'BATCH-336-E2E' }
    } else if (url.pathname.endsWith('/ops/runs')) {
      payload = { rows: [{ runId: 'RUN-336-E2E', status: 'RUNNING', sourceType: 'daily_full', startedAt: '2026-12-26T01:00:00Z', finishedAt: null, failureCode: null, stats: { skus_scraped: 92, queries_scraped: 180 }, timedOut: true }, { runId: 'RUN-336-EMPTY', status: 'FAILED', sourceType: 'serp_only', startedAt: '2026-12-25T01:00:00Z', finishedAt: '2026-12-25T01:01:00Z', failureCode: null, stats: {}, timedOut: false }], total: 2, page: 1, pageSize: 10 }
    } else if (url.pathname.endsWith('/ops/jobs')) {
      payload = { rows: [{ jobId: 'JOB-336-E2E', sku: 'SKU-0001', queryRaw: targetRussian, region: 'Москва', status: 'PENDING', priority: 0, scheduledFor: '2026-12-27' }], total: 1, page: 1, pageSize: 10 }
    } else if (url.pathname.endsWith('/ops/tokens') && request.method() === 'GET') {
      payload = { tokens: [{ id: 'TOKEN-336-E2E', store_id: storeId, status: 'active', created_at: '2026-12-27T03:00:00Z', expires_at: null }] }
    } else if (url.pathname.includes('/ops/')) {
      payload = { ok: true, jobId: 'JOB-336-E2E', token: 'ozkc_synthetic_token_once' }
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) })
  })
}

async function openKeywordPage(page: Page) {
  const nav = page.getByRole('navigation', { name: '主菜单' })
  const ozonGroup = nav.getByRole('button', { name: 'OZON', exact: true })
  if (await ozonGroup.getAttribute('aria-expanded') !== 'true') await ozonGroup.click()
  await nav.getByRole('link', { name: '关键词分析', exact: true }).click()
  await expect(page.getByTestId('ozon-keywords')).toBeVisible()
  await expect(page.getByRole('combobox', { name: '选择 Ozon 店铺' })).toBeVisible()
  await expect(page.getByTestId('keyword-tabs-primary')).toBeVisible()
  await expect(page.getByTestId('keyword-tabs-secondary')).toBeVisible()
}

async function capture(page: Page, name: string) {
  if (name.includes('1440')) await page.setViewportSize({ width: 1440, height: 900 })
  await page.screenshot({ path: resolve(screenshotDir, name), fullPage: true, animations: 'disabled' })
}

async function expectFlushFrame(frame: ReturnType<Page["locator"]>) {
  const geometry = await frame.evaluate((element) => {
    const frame = element.getBoundingClientRect()
    const header = element.querySelector('thead')?.getBoundingClientRect()
    const pagination = element.querySelector("[data-slot='pagination-bar']")?.getBoundingClientRect()
    return { frame: { x: frame.x, y: frame.y, right: frame.right, bottom: frame.bottom }, header: header ? { x: header.x, y: header.y, right: header.right } : null, pagination: pagination ? { x: pagination.x, right: pagination.right, bottom: pagination.bottom } : null }
  })
  expect(geometry.header).not.toBeNull()
  expect(Math.abs(geometry.header!.x - geometry.frame.x - 1)).toBeLessThanOrEqual(1)
  expect(Math.abs(geometry.header!.right - geometry.frame.right + 1)).toBeLessThanOrEqual(1)
  expect(Math.abs(geometry.header!.y - geometry.frame.y - 1)).toBeLessThanOrEqual(1)
  if (geometry.pagination) {
    expect(Math.abs(geometry.pagination.x - geometry.frame.x - 1)).toBeLessThanOrEqual(1)
    expect(Math.abs(geometry.pagination.right - geometry.frame.right + 1)).toBeLessThanOrEqual(1)
    expect(Math.abs(geometry.pagination.bottom - geometry.frame.bottom + 1)).toBeLessThanOrEqual(1)
  }
}

async function captureExpandedOverview(page: Page, name: string) {
  const originalStyles = await page.evaluate(() => {
    const app = document.querySelector<HTMLElement>(".app")!
    const main = document.querySelector<HTMLElement>(".main-column")!
    const styles = { appHeight: app.style.height, appMinHeight: app.style.minHeight, appOverflow: app.style.overflow, mainHeight: main.style.height, mainMinHeight: main.style.minHeight, mainOverflow: main.style.overflow }
    app.style.height = "auto"; app.style.minHeight = "100vh"; app.style.overflow = "visible"
    main.style.height = "auto"; main.style.minHeight = "100vh"; main.style.overflow = "visible"
    main.scrollTop = 0
    return styles
  })
  await page.screenshot({ path: resolve(screenshotDir, name), fullPage: true, animations: 'disabled' })
  await page.evaluate((styles) => {
    const app = document.querySelector<HTMLElement>(".app")!
    const main = document.querySelector<HTMLElement>(".main-column")!
    app.style.height = styles.appHeight; app.style.minHeight = styles.appMinHeight; app.style.overflow = styles.appOverflow
    main.style.height = styles.mainHeight; main.style.minHeight = styles.mainMinHeight; main.style.overflow = styles.mainOverflow
  }, originalStyles)
}

async function captureOverviewBottom(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  const mainColumn = page.locator('.main-column')
  await mainColumn.evaluate((element) => { element.scrollTop = element.scrollHeight })
  await expect(page.getByText('第 1-10 条，共 23 条').first()).toBeVisible()
  await expect(page.getByRole('img', { name: 'SKU-0001 暂无商品图片' }).first()).toBeVisible()
  await expect(page.locator('.ozon-keywords-intent-note')).toHaveCount(1)
  const noTranslationRow = page.getByRole('row').filter({ hasText: 'SKU-0002' }).first()
  await expect(noTranslationRow.getByRole('cell').nth(1)).toContainText('—')
  await expect(noTranslationRow.locator('.ozon-keywords-intent-note')).toHaveCount(0)
  const intentTrigger = page.locator('.ozon-keywords-intent-note').first()
  await intentTrigger.hover()
  await expect(page.getByText('用户正在寻找适配三星手机的透明防摔壳。')).toBeVisible()
  await capture(page, 'overview-p0-1440-tooltip.png')
  await intentTrigger.focus()
  await expect(page.getByText('用户正在寻找适配三星手机的透明防摔壳。')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByText('三星 Galaxy 防摔透明手机壳').first()).toBeVisible()
  await capture(page, 'overview-p0-1440-light.png')
  await expect(page.getByLabel('仅显示订单关键词')).not.toBeChecked()
  await page.getByLabel('仅显示订单关键词').check()
  await expect.poll(() => overviewRequests.at(-1)?.searchParams.get('onlyOrderTerms')).toBe('true')
  await page.getByLabel('仅显示订单关键词').uncheck()
  await expect(page.getByLabel('仅显示优化批次内嵌词')).toBeDisabled()
  await page.getByLabel('按 SKU、Offer ID 或商品名筛选').fill('SKU-0001')
  await expect.poll(() => overviewRequests.at(-1)?.searchParams.get('sku')).toBe('SKU-0001')
  await expect(page.getByLabel('仅显示优化批次内嵌词')).toBeEnabled()
  await page.getByLabel('仅显示优化批次内嵌词').check()
  await expect.poll(() => overviewRequests.at(-1)?.searchParams.get('onlyEmbeddedTerms')).toBe('true')
  await page.getByLabel('按 SKU、Offer ID 或商品名筛选').fill('')
  await page.getByLabel('筛选俄语关键词').fill('')
  const resetPeriod = page.getByRole('combobox', { name: '选择历史周期' })
  await resetPeriod.click()
  await page.getByRole('option', { name: '7 天' }).click()
  await expect(resetPeriod).toContainText('7 天')
  await expect(page.locator('.ozon-keywords-table-frame [data-slot="pagination-bar"]').first()).toBeVisible()
  await page.locator('.ozon-keywords-table-frame').first().screenshot({ path: resolve(screenshotDir, 'overview-p0-1440-bottom.png'), animations: 'disabled' })
  await mainColumn.evaluate((element) => { element.scrollTop = 0 })
}

test('Item337 P0 keyword overview, filters, table frames and screenshot coverage', async ({ page }) => {
  await mkdir(screenshotDir, { recursive: true })
  const consoleErrors: string[] = []
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()) })
  page.on('pageerror', (error) => consoleErrors.push(error.message))
  await installFixtureRoutes(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/#workbench')
  await openKeywordPage(page)
  await expect(page).toHaveURL(/#ozon-keywords$/)
  await expect(page.getByTestId('keyword-alert')).toContainText('Ozon 授权已过期')
  await expect(page.getByRole('combobox', { name: '选择 Ozon 店铺' })).toContainText('Synthetic Main Store')
  await expect(page.getByRole('combobox', { name: '选择历史周期' })).toContainText('7 天')
  await expect(page.getByRole('region', { name: '关键词指标' }).getByText('98,542')).toBeVisible()
  await expect(page.getByRole('img', { name: 'SKU-0001 暂无商品图片' }).first()).toBeVisible()

  const tabLists = page.locator('.ozon-keywords-tabs [data-slot="tabs-list"]')
  const tabs = page.locator('.ozon-keywords-tabs [data-slot="tabs-tab"]')
  await expect(tabLists).toHaveCount(2)
  for (const list of await tabLists.all()) await expect.poll(() => list.evaluate((element) => element.getBoundingClientRect().height)).toBe(32)
  await expect.poll(() => tabs.first().evaluate((element) => element.getBoundingClientRect().height)).toBe(28)
  await expect.poll(() => page.getByLabel('筛选俄语关键词').locator('..').evaluate((element) => element.getBoundingClientRect().height)).toBe(28)
  await expect.poll(() => page.getByLabel('选择历史周期').evaluate((element) => element.getBoundingClientRect().height)).toBe(28)
  await expect.poll(() => page.getByRole('button', { name: '清除筛选' }).evaluate((element) => element.getBoundingClientRect().height)).toBe(32)
  await expect.poll(() => page.getByLabel('按 SKU、Offer ID 或商品名筛选').locator('..').evaluate((element) => element.getBoundingClientRect().height)).toBe(28)
  const filterControlBoxes = await Promise.all([page.getByLabel('按 SKU、Offer ID 或商品名筛选').locator('..').boundingBox(), page.getByLabel('筛选俄语关键词').locator('..').boundingBox(), page.getByRole('combobox', { name: '选择历史周期' }).boundingBox(), page.getByRole('button', { name: '清除筛选' }).boundingBox()])
  for (const box of filterControlBoxes.slice(1)) expect(Math.abs(box!.y + box!.height / 2 - filterControlBoxes[0]!.y - filterControlBoxes[0]!.height / 2)).toBeLessThanOrEqual(1)
  const desktopTopbarBoxes = await Promise.all([page.getByRole('combobox', { name: '选择 Ozon 店铺' }).boundingBox(), page.getByTestId('keyword-tabs-primary').boundingBox(), page.getByTestId('keyword-tabs-secondary').boundingBox()])
  expect(Math.abs(desktopTopbarBoxes[0]!.y + desktopTopbarBoxes[0]!.height / 2 - desktopTopbarBoxes[1]!.y - desktopTopbarBoxes[1]!.height / 2)).toBeLessThanOrEqual(1)
  expect(Math.abs(desktopTopbarBoxes[1]!.y + desktopTopbarBoxes[1]!.height / 2 - desktopTopbarBoxes[2]!.y - desktopTopbarBoxes[2]!.height / 2)).toBeLessThanOrEqual(1)
  const period = page.getByRole('combobox', { name: '选择历史周期' })
  await period.click()
  await page.getByRole('option', { name: '14 天' }).click()
  await expect(period).toContainText('14 天')
  await period.click()
  await page.getByRole('option', { name: '28 天' }).click()
  await expect(page.getByRole('img', { name: '关键词七日窗口趋势' })).toBeVisible()
  await expect(page.locator('.ozon-keywords-chart path[stroke-dasharray="7 5"]')).toBeVisible()
  await expect(page.locator('.ozon-keywords-chart-marker')).toHaveCount(1)
  await page.locator('.ozon-keywords-chart-marker').focus()
  await expect(page.locator('.ozon-keywords-chart-marker')).toHaveAttribute('aria-label', /SKU-0001 改版批次 BATCH-336-E2E/)
  await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeVisible()
  await expect(page.getByRole('combobox', { name: '每页行数', exact: true })).toHaveText('10')
  for (const frame of await page.locator('.ozon-keywords-table-frame').all()) await expectFlushFrame(frame)
  await expect.poll(() => page.getByRole('combobox', { name: '每页行数', exact: true }).evaluate((element) => element.getBoundingClientRect().width)).toBe(100)
  await page.getByRole('combobox', { name: '每页行数', exact: true }).click()
  await page.getByRole('option', { name: '20 行' }).click()
  await expect(page.getByText('第 1-20 条，共 23 条').first()).toBeVisible()
  await page.getByRole('combobox', { name: '每页行数', exact: true }).click()
  await page.getByRole('option', { name: '10 行' }).click()
  await expect(page.getByText('第 1-10 条，共 23 条').first()).toBeVisible()
  const longRussian = page.getByText(targetRussian, { exact: true }).first()
  await expect.poll(() => longRussian.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThan(20)
  await expect.poll(() => longRussian.evaluate((element) => { const range = document.createRange(); range.selectNodeContents(element); return range.getClientRects().length })).toBeGreaterThan(1)
  await page.getByLabel('筛选俄语关键词').fill('samsung')
  await expect(page).toHaveURL(/term=samsung/)
  await page.getByLabel('筛选俄语关键词').fill('')
  await page.getByRole('button', { name: '下一页', exact: true }).click()
  await expect(page.getByText('запрос 11 чехол телефона', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '上一页', exact: true }).click()
  for (const futureTab of ['keyword', 'batches', 'ops']) {
    await page.getByTestId(`keyword-view-${futureTab}`).click()
    await expect(page.getByRole('heading', { name: new RegExp(({ keyword: '关键词轨迹', batches: '改版台账', ops: '采集运行记录' } as const)[futureTab]) })).toBeVisible()
    const keywordStore = page.getByRole('combobox', { name: '选择 Ozon 店铺' }).boundingBox()
    const primaryTabs = page.getByTestId('keyword-tabs-primary').boundingBox()
    const secondaryTabs = page.getByTestId('keyword-tabs-secondary').boundingBox()
    const [storeBox, primaryBox, secondaryBox] = await Promise.all([keywordStore, primaryTabs, secondaryTabs])
    expect(Math.abs(storeBox!.y + storeBox!.height / 2 - primaryBox!.y - primaryBox!.height / 2)).toBeLessThanOrEqual(1)
    expect(Math.abs(primaryBox!.y + primaryBox!.height / 2 - secondaryBox!.y - secondaryBox!.height / 2)).toBeLessThanOrEqual(1)
  }
  await page.getByTestId('keyword-view-keyword').click()
  await page.getByLabel('关键词轨迹查询').fill(targetRussian)
  await expect(page.getByRole('heading', { name: new RegExp(targetRussian) })).toBeVisible()
  await expect(page.getByText('Samsung Galaxy 防摔手机壳')).toBeVisible()
  await expect(page.getByText('98,542').first()).toBeVisible()
  await expect(page.getByText('COMP-10')).toBeVisible()
  const trajectoryChart = page.getByTestId('keyword-trajectory-chart')
  const trajectoryTicks = await trajectoryChart.locator('text').allTextContents()
  expect(trajectoryTicks).toContain('98,542')
  expect(trajectoryTicks).toContain('420')
  expect(trajectoryTicks).toContain('12/01')
  await expect(trajectoryChart.locator('circle').first()).toHaveAttribute('cx', '350')
  for (const frame of await page.locator('.ozon-keywords-table-frame').all()) await expectFlushFrame(frame)
  await capture(page, 'keyword-trajectory-1440-light.png')
  await page.locator('html').evaluate((root) => root.classList.add('dark'))
  await capture(page, 'keyword-trajectory-1440-dark.png')
  await page.locator('html').evaluate((root) => root.classList.remove('dark'))
  await page.getByLabel('关键词轨迹查询').fill('no-data')
  await expect(page.getByText('当前关键词暂无趋势快照。')).toBeVisible()
  await expect(page.getByTestId('keyword-trajectory-chart')).toHaveCount(0)
  await page.getByLabel('关键词轨迹查询').fill(targetRussian)

  await page.getByTestId('keyword-view-batches').click()
  await expect(page.getByRole('heading', { name: '改版台账' })).toBeVisible()
  await expect(page.getByRole('img', { name: 'SKU-0001 暂无商品图片' })).toBeVisible()
  const batchFrame = page.locator('.ozon-keywords-m3-table-frame').first()
  await expect(batchFrame).toHaveClass(/table-frame/)
  expect(await batchFrame.evaluate((element) => { const style = getComputedStyle(element); return { padding: style.padding, gap: style.gap, overflow: style.overflow, radius: style.borderRadius } })).toEqual({ padding: '0px', gap: '0px', overflow: 'hidden', radius: '10px' })
  await expect(batchFrame.locator(':scope > [data-slot="pagination-bar"]')).toHaveCount(1)
  await expectFlushFrame(batchFrame)
  const batchTargetCell = page.getByRole('row').filter({ hasText: 'SKU-0001' }).first().getByRole('cell').nth(4)
  const batchTargetLayout = await batchTargetCell.evaluate((element) => { const range = document.createRange(); range.selectNodeContents(element); return { whiteSpace: getComputedStyle(element).whiteSpace, clientWidth: element.clientWidth, scrollWidth: element.scrollWidth, lineCount: range.getClientRects().length } })
  expect(batchTargetLayout.whiteSpace).toBe('normal')
  expect(batchTargetLayout.scrollWidth).toBeLessThanOrEqual(batchTargetLayout.clientWidth)
  expect(batchTargetLayout.lineCount).toBeGreaterThan(1)
  await capture(page, 'batches-list-1440-light.png')
  await page.getByRole('button', { name: '新增改版' }).click()
  await page.getByLabel('slots.json 内容').fill(JSON.stringify({ slots: ['词一', '词一', '词二'] }))
  await page.getByRole('button', { name: '预览去重' }).click()
  await expect(page.getByText('预览 2 个关键词，去重 1 项')).toBeVisible()
  await capture(page, 'batches-create-slots-modal-1440-light.png')
  await page.getByRole('button', { name: '保存批次' }).click()
  await expect.poll(() => submittedSlotsJson).toBe(JSON.stringify({ slots: ['词一', '词一', '词二'] }))
  await expect(page.getByRole('dialog', { name: '新增改版批次' })).toHaveCount(0)
  await page.getByTestId('keyword-view-ops').click()
  await expect(page.getByRole('heading', { name: '采集运行记录' })).toBeVisible()
  await expect(page.getByText('SKU 92 / 词 180')).toBeVisible()
  const emptyRun = page.getByRole('row').filter({ hasText: 'RUN-336-EMPTY' })
  await expect(emptyRun.getByRole('cell').nth(6)).toHaveText('—')
  await expect(page.getByRole('combobox', { name: '令牌店铺' })).toHaveText('Synthetic Main Store')
  const opsFrames = page.locator('.ozon-keywords-m3-table-frame')
  await expect(opsFrames).toHaveCount(2)
  for (const frame of await opsFrames.all()) {
    await expectFlushFrame(frame)
    await expect(frame.locator(':scope > [data-slot="pagination-bar"]')).toHaveCount(1)
    expect(await frame.evaluate((element) => { const style = getComputedStyle(element); return [style.padding, style.gap, style.overflow, style.borderRadius] })).toEqual(['0px', '0px', 'hidden', '10px'])
  }
  const firstRunRow = page.getByRole('row').filter({ hasText: 'RUN-336-E2E' }).first()
  await expect(firstRunRow.getByRole('cell').nth(3)).toHaveText('2026/12/26 09:00')
  const runStartBox = await firstRunRow.getByRole('cell').nth(3).boundingBox()
  const runDurationBox = await firstRunRow.getByRole('cell').nth(4).boundingBox()
  expect(runStartBox!.x + runStartBox!.width).toBeLessThanOrEqual(runDurationBox!.x + 1)
  const timeoutButton = page.getByRole('button', { name: '标记超时' })
  const runTable = page.getByRole('table', { name: '采集运行记录' })
  const [timeoutBox, runTableBox] = await Promise.all([timeoutButton.boundingBox(), runTable.boundingBox()])
  expect(timeoutBox!.x + timeoutBox!.width).toBeLessThanOrEqual(runTableBox!.x + runTableBox!.width)
  await capture(page, 'ops-runs-and-queue-1440-light.png')
  await page.locator('html').evaluate((root) => root.classList.add('dark'))
  await capture(page, 'ops-1440-dark.png')
  await page.locator('html').evaluate((root) => root.classList.remove('dark'))
  await page.getByRole('button', { name: '标记超时' }).click()
  await page.getByRole('button', { name: '加入队列' }).click()
  await page.getByRole('button', { name: '签发令牌' }).click()
  await expect(page.getByText('令牌仅显示一次')).toBeVisible()
  await capture(page, 'token-issued-once-modal-1440-light.png')
  await page.getByRole('button', { name: '关闭并清除' }).click()
  await page.setViewportSize({ width: 1440, height: 900 })
  await expectFlushFrame(page.locator('.ozon-keywords-table-frame').last())
  await capture(page, 'tokens-list-1440-light.png')
  await page.setViewportSize({ width: 375, height: 812 })
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).resolves.toBe(true)
  await page.locator('.main-column').evaluate((element) => { element.scrollTop = 0 })
  const mobileTabScroll = page.locator('.ozon-keywords-tabs-scroll')
  const mobileScrollMetrics = await mobileTabScroll.evaluate((element) => ({ client: element.clientWidth, scroll: element.scrollWidth }))
  expect(mobileScrollMetrics.scroll).toBeGreaterThan(mobileScrollMetrics.client)
  await mobileTabScroll.evaluate((element) => { element.scrollLeft = element.scrollWidth })
  await page.getByTestId('keyword-view-ops').click()
  await expect(page.getByTestId('keyword-view-ops')).toHaveAttribute('aria-selected', 'true')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await capture(page, 'ops-375-light.png')
  await page.getByTestId('keyword-view-overview').click()
  await page.getByRole('button', { name: '清除筛选' }).click()
  await expect(page.getByRole('combobox', { name: '选择历史周期' })).toContainText('7 天')
  await capture(page, 'overview-p0-375-light.png')
  await captureOverviewBottom(page)
  await page.getByRole('combobox', { name: '每页行数', exact: true }).click()
  await page.getByRole('option', { name: '50 行' }).click()
  await page.getByRole('combobox', { name: 'SKU 排名每页行数' }).click()
  await page.getByRole('option', { name: '50 行' }).click()
  await captureExpandedOverview(page, 'overview-p0-1440-keyword-detail.png')
  await captureExpandedOverview(page, 'overview-p0-1440-sku-ranking.png')
  await captureExpandedOverview(page, 'overview-p0-1440-light.png')

  await page.locator('html').evaluate((root) => root.classList.add('dark'))
  await captureExpandedOverview(page, 'overview-p0-1440-dark.png')
  await page.locator('html').evaluate((root) => root.classList.remove('dark'))
  await page.setViewportSize({ width: 1280, height: 900 })
  await capture(page, 'overview-1280-light.png')

  await page.setViewportSize({ width: 375, height: 812 })
  await expect(page.getByTestId('ozon-keywords')).toBeVisible()
  for (const view of ['overview', 'attribution', 'keyword', 'batches', 'ops']) {
    await page.getByTestId(`keyword-view-${view}`).click()
    const positions = await Promise.all([page.getByRole('combobox', { name: '选择 Ozon 店铺' }).boundingBox(), page.locator('.ozon-keywords-tabs-scroll').boundingBox()])
    expect(positions[0]!.y + positions[0]!.height).toBeLessThanOrEqual(positions[1]!.y + 1)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  }
  await page.getByTestId('keyword-view-overview').click()
  const hasMobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  expect(hasMobileOverflow, 'mobile page should not overlap or force document-level horizontal scrolling').toBe(false)
  await capture(page, 'overview-375-light.png')

  const storeSelect = page.getByRole('combobox', { name: '选择 Ozon 店铺' })
  await storeSelect.click()
  await page.getByRole('option', { name: 'Empty E2E Store' }).click()
  await expect(page.getByTestId('keyword-alert')).toContainText('上游数据暂未更新')
  await expect(page.getByText('当前筛选条件下暂无关键词快照。')).toBeVisible()
  await storeSelect.click()
  await page.getByRole('option', { name: 'Synthetic Main Store' }).click()

  await page.getByRole('button', { name: '查看归因' }).first().click()
  await expect(page.getByTestId('keyword-view-attribution')).toHaveAttribute('aria-selected', 'true')
  await expect(page).toHaveURL(/#ozon-keywords\?.*view=attribution/)
  await expect(page.getByText('存在共同影响因素')).toBeVisible()
  const attributionTargetRow = page.getByRole('row').filter({ hasText: 'чехол самсунг прозрачный' }).first()
  await expect(attributionTargetRow.locator('.ozon-keywords-russian')).not.toContainText('透明三星手机壳')
  await expect(attributionTargetRow.getByRole('cell').nth(1)).toContainText('透明三星手机壳')
  await expect(attributionTargetRow.locator('.ozon-keywords-translation .ozon-keywords-lock')).toHaveCount(1)
  await page.setViewportSize({ width: 1440, height: 900 })
  for (const frame of await page.locator('.ozon-keywords-table-frame').all()) await expectFlushFrame(frame)
  await expect(page.getByText('待采集（2026-12-12）')).toBeVisible()
  await expect(page.getByText('订单变化：总计 3 单')).toBeVisible()
  const lostQuadrant = page.getByTestId('keyword-quadrant-lost')
  await expect(lostQuadrant).toContainText('高风险 1')
  await lostQuadrant.click()
  await expect(lostQuadrant).toHaveAttribute('aria-selected', 'true')
  await page.getByTestId('keyword-quadrant-all').click()
  await page.setViewportSize({ width: 1440, height: 900 })
  await capture(page, 'attribution-1440-light.png')
  await page.locator('html').evaluate((root) => root.classList.add('dark'))
  await capture(page, 'attribution-1440-dark.png')
  await page.locator('html').evaluate((root) => root.classList.remove('dark'))

  const editButton = page.getByRole('button', { name: `编辑 ${targetRussian} 的翻译` })
  await editButton.scrollIntoViewIfNeeded()
  await editButton.click()
  await page.getByLabel('中文翻译').fill('Samsung Galaxy 超强透明防摔手机壳')
  await expect(page.getByLabel('意图说明')).toBeVisible()
  const translationInput = page.getByLabel('中文翻译')
  await expect.poll(() => translationInput.evaluate((element) => (element as HTMLInputElement).value.startsWith('Samsung'))).toBe(true)
  await expect.poll(() => translationInput.evaluate((element) => (element as HTMLInputElement).scrollLeft)).toBe(0)
  await expect.poll(() => page.getByRole('button', { name: '保存并锁定' }).evaluate((element) => element.getBoundingClientRect().height)).toBe(32)
  const saveButtonBox = await page.getByRole('button', { name: '保存并锁定' }).boundingBox()
  const cancelButtonBox = await page.getByRole('button', { name: '取消', exact: true }).boundingBox()
  expect(saveButtonBox && cancelButtonBox && cancelButtonBox.x > saveButtonBox.x + saveButtonBox.width).toBe(true)
  await expect.poll(() => page.getByRole('button', { name: '取消', exact: true }).evaluate((element) => element.getBoundingClientRect().height)).toBe(32)
  await capture(page, 'translation-edit-1440-light.png')
  await page.getByRole('button', { name: '保存并锁定' }).click()
  await expect(page.getByLabel('翻译已人工确认').first()).toBeVisible()
  await page.getByLabel('翻译已人工确认').first().hover()
  await expect(page.getByText('人工确认翻译不会被机器结果覆盖。')).toBeVisible()
  expect(translationSaveCalls).toBe(1)

  await page.mouse.move(0, 0)
  await page.keyboard.press('Escape')
  await expect(page.getByText('人工确认翻译不会被机器结果覆盖。')).toBeHidden()
  await page.setViewportSize({ width: 375, height: 812 })
  const mobileOverflow = await page.evaluate(() => ({
    width: window.innerWidth,
    documentWidth: document.documentElement.scrollWidth,
    tableAncestors: (() => {
      const table = document.querySelector<HTMLElement>('.ozon-keywords-attribution table')
      const result: Array<Record<string, unknown>> = []
      let element = table
      while (element && result.length < 10) {
        const rect = element.getBoundingClientRect()
        result.push({ tag: element.tagName.toLowerCase(), className: typeof element.className === 'string' ? element.className : '', left: Math.round(rect.left), right: Math.round(rect.right), width: Math.round(rect.width), clientWidth: element.clientWidth, scrollWidth: element.scrollWidth, overflowX: getComputedStyle(element).overflowX })
        element = element.parentElement
      }
      return result
    })(),
    offenders: [...document.querySelectorAll<HTMLElement>('body *')].map((element) => ({
      element: element.tagName.toLowerCase(), className: typeof element.className === 'string' ? element.className : '',
      right: Math.round(element.getBoundingClientRect().right), width: Math.round(element.getBoundingClientRect().width),
      position: getComputedStyle(element).position,
      insideScrollableTable: Boolean(element.closest('[data-slot="table-container"]')),
    })).filter((item) => item.right > window.innerWidth + 1 && item.position !== 'fixed' && !item.insideScrollableTable).slice(0, 20),
  }))
  expect(mobileOverflow.documentWidth <= mobileOverflow.width, JSON.stringify(mobileOverflow)).toBe(true)
  await capture(page, 'attribution-375-light.png')
  await expect(page.getByLabel('翻译已人工确认').first()).toBeVisible()
  expect(consoleErrors, `unexpected browser console errors: ${consoleErrors.join('\n')}`).toEqual([])
})
