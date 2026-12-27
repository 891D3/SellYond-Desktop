import { randomUUID } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { Database } from '../../apps/server/src/db.js'
import { runtimeConfigFromEnvironment } from '../../apps/server/src/config.js'
import { e2eResponseTimeout } from './helpers.js'

type Fixture = { admin: { email: string; password: string }; organizationId: string; memberOrganizationId: string }
const requireFromServer = createRequire(resolve(process.cwd(), 'apps/server/package.json'))
const ExcelJS = requireFromServer('exceljs') as typeof import('exceljs')
const screenshotDirectory = resolve(process.cwd(), 'test-results/private-procurement-batch3-screenshots')
let fixture: Fixture
let schemaReady = false

test.use({ trace: 'off' })
// 本文件包含多视口截图与长链路采购映射用例；Batch 3 四视口截图用例在慢速 VM 下约 26–30 秒，
// 会逼近并越过 Playwright 默认 30 秒整例预算；在文件加载阶段统一设置整文件预算（不放宽任何断言或单步等待）。
test.describe.configure({ timeout: 180_000 })

type OrderSummaryShape = { totalOrders: number; pageOrderRanks: number[]; latestImportAt: string | null }
type ListingShape = { pagination: { page: number; pageSize: number; totalCount: number; totalPages: number }; orderSummary: OrderSummaryShape; lines: Array<{ id: string; orderCode: string; externalOrderId: string; orderedAt: string | null }> }

/** E2E 独立计算期望文案：连续序号用 Ozon 区间，跨页拆单不连续时逐笔列出当前页实际订单。 */
function expectedOrderRangeText(summary: Pick<OrderSummaryShape, 'totalOrders' | 'pageOrderRanks'>) {
  const ranks = [...new Set(summary.pageOrderRanks)].filter((rank) => Number.isInteger(rank) && rank > 0).sort((left, right) => left - right)
  if (!ranks.length) return `第 0–0 笔，共 ${summary.totalOrders} 笔`
  const contiguous = ranks.every((rank, index) => index === 0 || rank === ranks[index - 1]! + 1)
  return contiguous ? `第 ${ranks[0]}–${ranks[ranks.length - 1]} 笔，共 ${summary.totalOrders} 笔` : `第 ${ranks.join('、')} 笔，共 ${summary.totalOrders} 笔`
}

/** 与页面订单分组头一致：按浏览器本地时间显示 MM-DD HH:mm。 */
function expectedOrderTime(value: string | null) {
  if (!value) return '时间未记录'
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(new Date(value))
    .replace('/', '-')
}

test.beforeAll(async () => {
  fixture = JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
  await mkdir(screenshotDirectory, { recursive: true })
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const result = await database.query<{ present: boolean }>(`select to_regclass('sellyond.external_sku_mapping_memory') is not null and exists (select 1 from information_schema.columns where table_schema='sellyond' and table_name='procurement_order_lines' and column_name='sku_link_status') present`)
    schemaReady = result.rows[0]?.present === true
  } finally { await database.close() }
})

async function login(page: Page) {
  await page.goto('/')
  await page.getByLabel('邮箱').fill(fixture.admin.email)
  await page.getByLabel('密码').fill(fixture.admin.password)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
  await page.goto('/#procurement-orders')
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible({ timeout: e2eResponseTimeout })
}

async function syntheticOrderWorkbook() {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await readFile(resolve(process.cwd(), 'tests/fixtures/procurement/1688-ac1-synthetic.xlsx')))
  const worksheet = workbook.worksheets[0]
  if (!worksheet) throw new Error('synthetic procurement workbook is missing')
  const orderIds = new Map<string, string>()
  const productIds = new Map<string, string>()
  const skuIds = new Map<string, string>()
  const base = 9700000000000000000n + BigInt(Date.now()) * 1000n + BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 8)}`)
  for (let row = 2; row <= worksheet.rowCount; row += 1) {
    const rowData = worksheet.getRow(row)
    const cell = worksheet.getRow(row).getCell(1)
    if (cell.isMerged && cell.master.address !== cell.address) continue
    const original = String(cell.value ?? '')
    if (!original) continue
    if (!orderIds.has(original)) orderIds.set(original, String(base + BigInt(orderIds.size)))
    cell.value = orderIds.get(original)!
    const externalProductCell = rowData.getCell(25)
    const externalSkuCell = rowData.getCell(26)
    const originalProduct = String(externalProductCell.value ?? '')
    const originalSku = String(externalSkuCell.value ?? '')
    if (!productIds.has(originalProduct)) productIds.set(originalProduct, String(base + 1000n + BigInt(productIds.size)))
    const identity = `${originalProduct}:${originalSku}`
    if (!skuIds.has(identity)) skuIds.set(identity, String(base + 2000n + BigInt(skuIds.size)))
    externalProductCell.value = productIds.get(originalProduct)!
    externalSkuCell.value = skuIds.get(identity)!
  }
  return { bytes: Buffer.from(await workbook.xlsx.writeBuffer()), orderIds: [...orderIds.values()] }
}

async function importSyntheticOrders(page: Page, bytes: Buffer) {
  const dialog = page.getByRole('dialog')
  if (!await dialog.isVisible()) await page.getByTestId('procurement-actions').getByRole('button', { name: /1688订单导入/ }).click()
  await expect(dialog).toBeVisible()
  const queue = page.getByTestId('procurement-purpose-queue')
  if (await queue.isVisible().catch(() => false)) {
    await expect(queue).toHaveAttribute('data-loading', 'false')
    await page.getByRole('button', { name: '导入1688', exact: true }).click()
  }
  await expect(page.getByTestId('procurement-import-workbench')).toBeVisible()
  await page.getByLabel('1688 订单文件').setInputFiles({ name: 'procurement-sku-synthetic.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: bytes })
  await page.getByRole('button', { name: '校验并预览' }).click()
  await expect(page.getByTestId('procurement-import-summary')).toContainText('可导入 44 行')
  await page.getByRole('button', { name: '继续校验确认' }).click()
  const supplierDialog = page.getByTestId('procurement-unmatched-suppliers-dialog')
  if (await supplierDialog.isVisible().catch(() => false)) {
    await supplierDialog.getByRole('button', { name: '暂不创建，仅保留名称快照' }).click()
  }
  await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
  await page.getByRole('button', { name: '进入入库' }).click()
  const response = page.waitForResponse((request) => request.request().method() === 'POST' && request.url().includes('/procurement/import'))
  await page.getByRole('button', { name: '确认导入快照' }).click()
  expect((await response).status()).toBe(201)
  await expect(page.getByTestId('procurement-import-result-notice')).toBeVisible()
  await page.getByRole('button', { name: '关闭', exact: true }).click()
}

async function fetchJson<T>(page: Page, path: string, method = 'GET', body?: unknown) {
  return page.evaluate(async ({ url, verb, data }) => {
    const response = await fetch(url, { method: verb, credentials: 'same-origin', headers: data === undefined ? undefined : { 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) })
    return { status: response.status, body: await response.json() as T }
  }, { url: `/api/organizations/${fixture.organizationId}${path}`, verb: method, data: body })
}

test('AC-3.1 / AC-3.2 mapped row uses delayed accessible preview and direct relink on touch', async ({ page }) => {
  test.skip(!schemaReady, '021 migration is intentionally not applied in this task; run after owner review/application.')
  await login(page)
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const upload = await syntheticOrderWorkbook()
    await importSyntheticOrders(page, upload.bytes)
    const line = await database.query<{ id: string; updated_at: Date; external_product_id: string; external_sku_id: string; supplier_name_snapshot: string; source_platform: string; external_spec_text: string | null; unit_price_raw: string }>(
      `select l.id,l.updated_at,l.external_product_id,l.external_sku_id,o.supplier_name_snapshot,o.source_platform,l.external_spec_text,l.unit_price_raw::text
       from sellyond.procurement_order_lines l join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id
       where l.organization_id=$1 and o.external_order_id=any($2::text[]) order by l.source_row_number limit 1`, [fixture.organizationId,upload.orderIds],
    )
    expect(line.rows[0]).toBeTruthy()
    const item = line.rows[0]!
    await fetchJson(page, '/procurement/purpose', 'PATCH', { lineIds:[item.id],purpose:'cross_border_stock' })
    const version = await database.query<{updated_at:Date}>(`select updated_at from sellyond.procurement_order_lines where organization_id=$1 and id=$2`,[fixture.organizationId,item.id])
    const offersBefore = await database.query<{ count:string }>(`select count(*)::text count from sellyond.supplier_offers where organization_id=$1`,[fixture.organizationId])
    const created = await fetchJson<{ bundle:{ skus:Array<{id:string}> } }>(page, '/products', 'POST', { name:'合成映射 SKU 样品', sourceKey:`e2e-map-${randomUUID()}`, skus:[{variantAttributes:{颜色:'蓝色'},unitCode:'pcs'}], supplierOffers:[] })
    expect(created.status).toBe(201)
    const skuId = created.body.bundle.skus[0]!.id
    const key = `ac31-${randomUUID()}`
    const confirmation = { idempotencyKey:key,links:[{lineId:item.id,skuId,expectedUpdatedAt:version.rows[0]!.updated_at.toISOString(),method:'manual',remember:true}] }
    expect((await fetchJson(page, '/procurement/sku-confirmations','POST',confirmation)).status).toBe(200)
    expect((await fetchJson(page, '/procurement/sku-confirmations','POST',confirmation)).status).toBe(200)
    const memory = await database.query<{ hit_count:number }>(`select hit_count from sellyond.external_sku_mapping_memory where organization_id=$1 and external_product_id=$2 and external_sku_id=$3 and status='active'`,[fixture.organizationId,item.external_product_id,item.external_sku_id])
    expect(memory.rows[0]?.hit_count).toBe(1)
    expect((await database.query(`select id from sellyond.procurement_order_lines where organization_id=$1 and id=$2 and sku_id=$3 and unit_price_raw=$4`,[fixture.organizationId,item.id,skuId,item.unit_price_raw])).rows).toHaveLength(1)
    expect((await database.query<{count:string}>(`select count(*)::text count from sellyond.supplier_offers where organization_id=$1`,[fixture.organizationId])).rows[0]?.count).toBe(offersBefore.rows[0]?.count)
    expect((await fetchJson(page, `/procurement/lines/${item.id}/sku-candidates`)).body).toMatchObject({ level:1,candidates:[{method:'memory_exact',score:100}] })
    const linked = await database.query<{ sku_code: string; product_name: string }>(`select s.sku_code,p.name_zh product_name from sellyond.skus s join sellyond.products p on p.organization_id=s.organization_id and p.id=s.product_id where s.organization_id=$1 and s.id=$2`, [fixture.organizationId, skuId])
    const skuCode = linked.rows[0]!.sku_code
    const productName = linked.rows[0]!.product_name
    await page.reload()
    const linkedRow = page.locator(`[data-line-id="${item.id}"]`)
    const match = linkedRow.getByRole('button', { name: '已匹配，重新关联内部 SKU' })
    await expect(match).toBeVisible({ timeout: e2eResponseTimeout })
    const cell = linkedRow.locator('.procurement-sku-cell')
    await expect(page.getByRole('tooltip')).toBeHidden()
    await page.setViewportSize({ width: 1440, height: 900 })
    const measureGeometry = (lineId: string) => page.evaluate((id) => {
      const row = document.querySelector<HTMLElement>(`[data-line-id="${id}"]`)
      const cell = row?.querySelector<HTMLElement>('.procurement-sku-cell')
      const link = cell?.querySelector<HTMLElement>('.sku-link-cell')
      const badge = link?.querySelector<HTMLElement>('[data-slot="badge"]')
      const table = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-scroll"]')
      const cellRect = cell?.getBoundingClientRect()
      const badgeRect = badge?.getBoundingClientRect()
      const linked = link?.dataset.tier === 'linked'
      return { cellClient: cell?.clientWidth ?? 0, cellScroll: cell?.scrollWidth ?? 0, linkClient: link?.clientWidth ?? 0, linkScroll: link?.scrollWidth ?? 0, tableClient: table?.clientWidth ?? 0, tableScroll: table?.scrollWidth ?? 0, isLinkedRow: linked, badgeInside: Boolean(linked && cellRect && badgeRect && badgeRect.left >= cellRect.left - 0.5 && badgeRect.right <= cellRect.right + 0.5) }
    }, lineId)
    const desktopClosed = await measureGeometry(item.id)
    expect(desktopClosed.cellScroll).toBeLessThanOrEqual(desktopClosed.cellClient + 0.5)
    expect(desktopClosed.linkScroll).toBeLessThanOrEqual(desktopClosed.linkClient + 0.5)
    expect(desktopClosed.badgeInside).toBe(true)
    await page.evaluate(() => {
      const preview = document.querySelector<HTMLElement>('.sku-match-preview')!
      const state = { enterAt: 0, leaveAt: 0, shownAfterMs: -1, hiddenAfterMs: -1 }
      const timingWindow = window as Window & { __item319Timing?: typeof state }
      timingWindow.__item319Timing = state
      preview.addEventListener('pointerenter', () => { state.enterAt = performance.now() })
      document.addEventListener('pointermove', (event) => {
        const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]')
        if (!tooltip) return
        const inside = (element: HTMLElement) => {
          const rect = element.getBoundingClientRect()
          return event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom
        }
        if (!inside(preview) && !inside(tooltip)) state.leaveAt = performance.now()
      })
      new MutationObserver(() => {
        const open = preview.dataset.open === 'true'
        if (open && state.enterAt) state.shownAfterMs = performance.now() - state.enterAt
        if (!open && state.leaveAt) state.hiddenAfterMs = performance.now() - state.leaveAt
      }).observe(preview, { attributes: true, attributeFilter: ['data-open'] })
    })
    await match.hover()
    await expect(page.getByRole('tooltip')).toBeHidden()
    await page.waitForTimeout(320)
    const desktopOpen = await measureGeometry(item.id)
    expect(desktopOpen.cellScroll).toBeLessThanOrEqual(desktopOpen.cellClient + 0.5)
    expect(desktopOpen.linkScroll).toBeLessThanOrEqual(desktopOpen.linkClient + 0.5)
    expect(desktopOpen.badgeInside).toBe(true)
    expect(desktopOpen.tableScroll).toBe(desktopClosed.tableScroll)
    await expect(match).toBeVisible()
    const assertTooltipDoesNotOverlapFooter = async () => page.evaluate(() => {
      const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]')?.getBoundingClientRect()
      const footer = document.querySelector<HTMLElement>('[data-testid="procurement-pagination-bar"]')?.getBoundingClientRect()
      if (!tooltip || !footer) throw new Error('Tooltip/footer geometry is unavailable')
      const width = Math.max(0, Math.min(tooltip.right, footer.right) - Math.max(tooltip.left, footer.left))
      const height = Math.max(0, Math.min(tooltip.bottom, footer.bottom) - Math.max(tooltip.top, footer.top))
      return width * height
    })
    expect(await assertTooltipDoesNotOverlapFooter()).toBe(0)
    await expect(page.getByRole('tooltip')).toContainText(productName)
    await expect(page.getByRole('tooltip')).toContainText(skuCode)
    await expect(page.getByRole('tooltip').locator('button, a, input')).toHaveCount(0)
    await page.getByRole('tooltip').hover()
    await expect(page.getByRole('tooltip')).toBeVisible()
    await page.mouse.move(4, 4)
    await expect(page.getByRole('tooltip')).toBeHidden()
    const timingSamples = await page.evaluate(() => (window as Window & { __item319Timing?: { shownAfterMs: number; hiddenAfterMs: number } }).__item319Timing)
    console.info(`[Item319 timing] hover show ${timingSamples?.shownAfterMs}ms; leave close ${timingSamples?.hiddenAfterMs}ms`)
    expect(timingSamples?.shownAfterMs).toBeGreaterThanOrEqual(260)
    expect(timingSamples?.shownAfterMs).toBeLessThanOrEqual(340)
    expect(timingSamples?.hiddenAfterMs).toBeGreaterThanOrEqual(110)
    expect(timingSamples?.hiddenAfterMs).toBeLessThanOrEqual(190)
    const geometry = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: innerWidth, row: document.querySelector('[data-testid="procurement-order-line"]')?.getBoundingClientRect().height }))
    expect(geometry.width).toBeLessThanOrEqual(geometry.viewport)
    expect(geometry.row).toBeGreaterThan(0)
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((value) => document.documentElement.classList.toggle('dark', value === 'dark'), theme)
      await match.focus()
      if (theme === 'dark') {
        await expect(page.locator('html')).toHaveClass(/dark/)
        const darkSurfaces = await page.evaluate(() => ['.procurement-orders-table-sticky-header', '.procurement-pagination-bar'].map((selector) => getComputedStyle(document.querySelector(selector)!).backgroundColor))
        expect(darkSurfaces.every((color) => color !== 'rgb(250, 250, 250)')).toBe(true)
      }
      await page.waitForTimeout(700)
      await expect(page.getByRole('tooltip')).toBeVisible()
      const popoverTypography = await page.getByRole('tooltip').evaluate((element) => {
        const title = element.querySelector('strong')!
        const sku = element.querySelector('span')!
        const titleStyle = getComputedStyle(title)
        const skuStyle = getComputedStyle(sku)
        const reference = document.createElement('span')
        reference.style.color = 'var(--muted-foreground)'
        document.body.append(reference)
        const mutedForeground = getComputedStyle(reference).color
        reference.remove()
        const foregroundReference = document.createElement('span')
        foregroundReference.style.color = 'var(--foreground)'
        document.body.append(foregroundReference)
        const foreground = getComputedStyle(foregroundReference).color
        foregroundReference.remove()
        return { title: { fontSize: titleStyle.fontSize, fontWeight: titleStyle.fontWeight, lineHeight: titleStyle.lineHeight, color: titleStyle.color }, sku: { fontSize: skuStyle.fontSize, fontWeight: skuStyle.fontWeight, lineHeight: skuStyle.lineHeight, color: skuStyle.color }, foreground, mutedForeground }
      })
      expect(popoverTypography.title).toMatchObject({ fontSize: '13px', fontWeight: '600', lineHeight: '18px' })
      expect(popoverTypography.sku).toMatchObject({ fontSize: '12px', fontWeight: '400', lineHeight: '18px' })
      expect(popoverTypography.sku.color).toBe(popoverTypography.mutedForeground)
      expect(popoverTypography.title.color).toBe(popoverTypography.foreground)
      await page.screenshot({ path: resolve(screenshotDirectory, `item319-preview-1440-${theme}.png`), fullPage: true, animations: 'disabled' })
    }
    await match.focus()
    await expect(match).toBeFocused()
    await expect(page.getByRole('tooltip')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('tooltip')).toBeHidden()
    await match.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('dialog')).toBeVisible()
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((value) => document.documentElement.classList.toggle('dark', value === 'dark'), theme)
      if (theme === 'dark') await expect(page.locator('html')).toHaveClass(/dark/)
      await page.waitForTimeout(700)
      await page.screenshot({ path: resolve(screenshotDirectory, `item319-dialog-1440-${theme}.png`), fullPage: true, animations: 'disabled' })
    }
    await page.getByRole('button', { name: '关闭关联内部 SKU 弹窗' }).click()
    await expect(match).toBeVisible()
    await expect(page.getByRole('tooltip')).toBeHidden()
    await page.setViewportSize({ width: 375, height: 812 })
    const mobileClosed = await measureGeometry(item.id)
    expect(mobileClosed.cellScroll).toBeLessThanOrEqual(mobileClosed.cellClient + 0.5)
    expect(mobileClosed.linkScroll).toBeLessThanOrEqual(mobileClosed.linkClient + 0.5)
    expect(mobileClosed.badgeInside).toBe(true)
    await match.focus()
    await expect(page.getByRole('tooltip')).toBeVisible()
    const mobileOpen = await measureGeometry(item.id)
    expect(mobileOpen.cellScroll).toBeLessThanOrEqual(mobileOpen.cellClient + 0.5)
    expect(mobileOpen.linkScroll).toBeLessThanOrEqual(mobileOpen.linkClient + 0.5)
    expect(mobileOpen.badgeInside).toBe(true)
    expect(mobileOpen.tableScroll).toBe(mobileClosed.tableScroll)
    await expect(match).toBeVisible()
    const tooltipRect = await page.getByRole('tooltip').evaluate((tooltip) => { const rect = tooltip.getBoundingClientRect(); return { left: rect.left, right: rect.right } })
    expect(tooltipRect.left).toBeGreaterThanOrEqual(0)
    expect(tooltipRect.right).toBeLessThanOrEqual(375)
    expect(await assertTooltipDoesNotOverlapFooter()).toBe(0)
    const tableScroller = page.getByTestId('procurement-orders-table-scroll')
    await tableScroller.evaluate((element) => { element.scrollLeft = 24; element.dispatchEvent(new Event('scroll', { bubbles: true })) })
    await expect(page.getByRole('tooltip')).toBeHidden()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('tooltip')).toBeHidden()
    const mobileGeometry = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: innerWidth, row: document.querySelector('[data-testid="procurement-order-line"]')?.getBoundingClientRect().height }))
    expect(mobileGeometry.width).toBeLessThanOrEqual(375)
    expect(mobileGeometry.row).toBeGreaterThan(0)
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((value) => document.documentElement.classList.toggle('dark', value === 'dark'), theme)
      await match.focus()
      if (theme === 'dark') {
        await expect(page.locator('html')).toHaveClass(/dark/)
        const darkSurfaces = await page.evaluate(() => ['.procurement-orders-table-sticky-header', '.procurement-pagination-bar'].map((selector) => getComputedStyle(document.querySelector(selector)!).backgroundColor))
        expect(darkSurfaces.every((color) => color !== 'rgb(250, 250, 250)')).toBe(true)
      }
      await page.waitForTimeout(700)
      await expect(page.getByRole('tooltip')).toBeVisible()
      await page.screenshot({ path: resolve(screenshotDirectory, `item319-preview-375-${theme}.png`), fullPage: true, animations: 'disabled' })
      await match.click()
      await expect(page.getByRole('dialog')).toBeVisible()
      const openRowHeight = await linkedRow.evaluate((row) => row.getBoundingClientRect().height)
      expect(openRowHeight).toBe(mobileGeometry.row)
      await page.screenshot({ path: resolve(screenshotDirectory, `item319-dialog-375-${theme}.png`), fullPage: true, animations: 'disabled' })
      await page.getByRole('button', { name: '关闭关联内部 SKU 弹窗' }).click()
    }
    const touchContext = await page.context().browser()!.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true })
    const touchPage = await touchContext.newPage()
    await login(touchPage)
    const touchTrigger = touchPage.locator(`[data-line-id="${item.id}"]`).getByRole('button', { name: '已匹配，重新关联内部 SKU' })
    await expect(touchTrigger).toBeVisible({ timeout: e2eResponseTimeout })
    await touchTrigger.scrollIntoViewIfNeeded()
    const touchBox = await touchTrigger.boundingBox()
    if (!touchBox) throw new Error('Touch matched badge is outside the mobile viewport')
    expect(touchBox.x).toBeGreaterThanOrEqual(0)
    expect(touchBox.x + touchBox.width).toBeLessThanOrEqual(375)
    await touchPage.touchscreen.tap(touchBox.x + touchBox.width / 2, touchBox.y + touchBox.height / 2)
    await expect(touchPage.getByRole('dialog')).toBeVisible()
    await expect(touchPage.locator(`[data-line-id="${item.id}"] .sku-match-preview`)).toHaveAttribute('data-open', 'false')
    await touchContext.close()
    await match.focus()
    await page.keyboard.press('Space')
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.getByRole('radio').first().check()
    await page.getByRole('button', { name: '确认关联', exact: true }).click()
    await expect(page.getByRole('dialog')).toBeHidden()
    await expect(match).toBeVisible()
    await match.hover()
    await expect(page.getByRole('tooltip')).toContainText(skuCode)
  } finally { await database.close() }
})

test('Item 335 long SKU recommendation keeps recommendation, status and actions in separate rows', async ({ page }) => {
  test.skip(!schemaReady, '021 migration is intentionally not applied in this task; run after owner review/application.')
  await login(page)
  const upload = await syntheticOrderWorkbook()
  await importSyntheticOrders(page, upload.bytes)
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  let lineId = ''
  let externalOrderId = ''
  try {
    const line = await database.query<{
      id: string
      external_order_id: string
      source_platform: string
      supplier_name_snapshot: string
      external_product_id: string
      external_sku_id: string
    }>(
      `select l.id,o.external_order_id,o.source_platform,o.supplier_name_snapshot,l.external_product_id,l.external_sku_id
       from sellyond.procurement_order_lines l
       join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id
       where l.organization_id=$1 and o.external_order_id=any($2::text[]) and o.status<>'closed'
       order by l.source_row_number limit 1`,
      [fixture.organizationId, upload.orderIds],
    )
    expect(line.rows[0]).toBeTruthy()
    const item = line.rows[0]!
    lineId = item.id
    externalOrderId = item.external_order_id
    expect((await fetchJson(page, '/procurement/purpose', 'PATCH', { lineIds: [lineId], purpose: 'cross_border_stock' })).status).toBe(200)
    const product = await fetchJson<{ bundle: { skus: Array<{ id: string }> } }>(page, '/products', 'POST', {
      name: 'Item 335 长编码推荐合成商品',
      sourceKey: `item335-${randomUUID()}`,
      skus: [{ variantAttributes: { 颜色: '蓝' }, unitCode: 'pcs' }],
      supplierOffers: [],
    })
    expect(product.status).toBe(201)
    const skuId = product.body.bundle.skus[0]!.id
    await database.query(`update sellyond.skus set sku_code='FLPD2026120002-7' where organization_id=$1 and id=$2`, [fixture.organizationId, skuId])
    const admin = await database.query<{ id: string }>(`select id from sellyond.users where email=$1`, [fixture.admin.email])
    expect(admin.rows[0]).toBeTruthy()
    await database.query(
      `insert into sellyond.external_sku_mapping_memory
         (organization_id,source_platform,supplier_name_normalized,external_product_id,external_sku_id,sku_id,created_by,updated_by)
       values ($1,$2,btrim($3),$4,$5,$6,$7,$7)`,
      [fixture.organizationId, item.source_platform, item.supplier_name_snapshot, item.external_product_id, item.external_sku_id, skuId, admin.rows[0]!.id],
    )
  } finally { await database.close() }

  await page.reload()
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible({ timeout: e2eResponseTimeout })
  await page.getByLabel('下单日期起').fill('1900-01-01')
  await page.getByLabel('下单日期止').fill('9999-12-31')
  await page.getByLabel('关键词', { exact: true }).fill(externalOrderId)
  const row = page.locator(`[data-line-id="${lineId}"]`)
  const skuCell = row.locator('.procurement-sku-cell')
  await expect(skuCell).toContainText('FLPD2026120002-7', { timeout: e2eResponseTimeout })
  await expect(skuCell.getByText(/100%.*待补资料/)).toBeVisible()
  await expect(skuCell.getByRole('button', { name: '确认', exact: true })).toBeVisible()
  await expect(skuCell.getByRole('button', { name: '查看候选', exact: true })).toBeVisible()

  const assertRecommendationGeometry = async (viewport: number) => {
    const geometry = await skuCell.evaluate((cell) => {
      const badge = cell.querySelector<HTMLElement>('.sku-link-tier [data-slot="badge"]')
      const detail = cell.querySelector<HTMLElement>('.sku-link-detail')
      const actions = cell.querySelector<HTMLElement>('.sku-link-actions')
      const rect = (element: HTMLElement | null) => {
        if (!element) return null
        const box = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, height: box.height, scrollHeight: element.scrollHeight, maxHeight: style.maxHeight, lineHeight: style.lineHeight }
      }
      return { badge: rect(badge), detail: rect(detail), actions: rect(actions), cell: rect(cell) }
    })
    expect(geometry.badge, `recommendation badge missing at ${viewport}px`).not.toBeNull()
    expect(geometry.detail, `recommendation status missing at ${viewport}px`).not.toBeNull()
    expect(geometry.actions, `recommendation actions missing at ${viewport}px`).not.toBeNull()
    expect(geometry.badge!.bottom).toBeLessThanOrEqual(geometry.detail!.top + 0.5)
    expect(geometry.detail!.bottom).toBeLessThanOrEqual(geometry.actions!.top + 0.5)
    expect(geometry.badge!.height).toBeGreaterThan(0)
    expect(geometry.detail!.height).toBeGreaterThan(0)
    expect(geometry.actions!.height).toBeGreaterThan(0)
    expect(geometry.badge!.maxHeight).toBe('none')
    expect(geometry.detail!.maxHeight).toBe('none')
    expect(geometry.actions!.maxHeight).toBe('none')
    expect(geometry.badge!.scrollHeight).toBeLessThanOrEqual(geometry.badge!.height + 1)
    return geometry
  }

  const screenshotDir = resolve(process.cwd(), 'test-results/item335-sku-recommendation-screenshots')
  await mkdir(screenshotDir, { recursive: true })
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1280, height: 900 }, { width: 375, height: 812 }]) {
    await page.setViewportSize(viewport)
    await page.evaluate(() => document.documentElement.classList.remove('dark'))
    await page.evaluate(() => {
      const table = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-scroll"] [data-slot="table-container"]')
      if (table) table.scrollLeft = table.scrollWidth
    })
    await expect(skuCell).toBeVisible()
    const geometry = await assertRecommendationGeometry(viewport.width)
    const visibleBox = await skuCell.boundingBox()
    expect(visibleBox, `recommendation cell missing from ${viewport.width}px screenshot`).not.toBeNull()
    expect(visibleBox!.x).toBeGreaterThanOrEqual(0)
    expect(visibleBox!.x + visibleBox!.width).toBeLessThanOrEqual(viewport.width)
    console.info(`[Item335 geometry ${viewport.width}] ${JSON.stringify(geometry)}`)
    await page.screenshot({ path: resolve(screenshotDir, `recommendation-${viewport.width}-light.png`), fullPage: true, animations: 'disabled' })
    if (viewport.width === 1440) {
      await page.evaluate(() => document.documentElement.classList.add('dark'))
      await expect(skuCell).toContainText('FLPD2026120002-7')
      await assertRecommendationGeometry(viewport.width)
      await page.screenshot({ path: resolve(screenshotDir, 'recommendation-1440-dark.png'), fullPage: true, animations: 'disabled' })
      await page.evaluate(() => document.documentElement.classList.remove('dark'))
    }
  }
})

test('AC-3.3 quick-create uses CatalogService and retains incomplete profile state', async ({ page }) => {
  test.skip(!schemaReady, '021 migration is intentionally not applied in this task; run after owner review/application.')
  await login(page)
  const upload = await syntheticOrderWorkbook()
  await importSyntheticOrders(page, upload.bytes)
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const line = await database.query<{id:string;updated_at:Date}>(`select l.id,l.updated_at from sellyond.procurement_order_lines l join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id where l.organization_id=$1 and o.external_order_id=any($2::text[]) order by l.source_row_number limit 1`,[fixture.organizationId,upload.orderIds])
    await fetchJson(page, '/procurement/purpose', 'PATCH', { lineIds:[line.rows[0]!.id],purpose:'cross_border_stock' })
    const version = await database.query<{updated_at:Date}>(`select updated_at from sellyond.procurement_order_lines where organization_id=$1 and id=$2`,[fixture.organizationId,line.rows[0]!.id])
    const request = {name:'批次三快捷建档合成商品',unitCode:'pcs',variantAttributes:{颜色:'绿'},expectedUpdatedAt:version.rows[0]!.updated_at.toISOString(),idempotencyKey:`ac33-${randomUUID()}`,remember:true}
    const created = await fetchJson<{productCode:string;skuCode:string}>(page, `/procurement/lines/${line.rows[0]!.id}/quick-create`, 'POST', request)
    const replay = await fetchJson<{productCode:string;skuCode:string}>(page, `/procurement/lines/${line.rows[0]!.id}/quick-create`, 'POST', request)
    expect(created.status).toBe(201)
    expect(replay.body).toMatchObject(created.body)
    expect(created.body.productCode).toMatch(/^PD\d{10,}$/)
    expect(created.body.skuCode).toBe(`${created.body.productCode}-1`)
    expect((await database.query(`select 1 from sellyond.products p join sellyond.skus s on s.organization_id=p.organization_id and s.product_id=p.id join sellyond.procurement_order_lines l on l.organization_id=s.organization_id and l.sku_id=s.id where p.organization_id=$1 and l.id=$2 and p.brand is null and p.category_id is null and p.length_mm is null and p.net_weight_g is null and not exists(select 1 from sellyond.product_media pm where pm.organization_id=p.organization_id and pm.product_id=p.id)`,[fixture.organizationId,line.rows[0]!.id])).rows).toHaveLength(1)
  } finally { await database.close() }
})

test('AC-3.4 deactivated mapping stops future memory-exact recommendations and disallowed rows reject linking', async ({ page }) => {
  test.skip(!schemaReady, '021 migration is intentionally not applied in this task; run after owner review/application.')
  await login(page)
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const source = await database.query<{id:string;sku_id:string;updated_at:Date;external_product_id:string;external_sku_id:string}>(`select l.id,l.sku_id,l.updated_at,l.external_product_id,l.external_sku_id from sellyond.procurement_order_lines l where l.organization_id=$1 and l.sku_id is not null order by l.created_at desc limit 1`,[fixture.organizationId])
    expect(source.rows[0]).toBeTruthy()
    const line = source.rows[0]!
    const memories = await fetchJson<{memories:Array<{id:string;external_product_id:string;external_sku_id:string}>}>(page, '/procurement/sku-memories')
    const memory = memories.body.memories.find((item) => item.external_product_id === line.external_product_id && item.external_sku_id === line.external_sku_id)
    expect(memory).toBeTruthy()
    expect((await fetchJson(page, `/procurement/sku-memories/${memory!.id}`,'DELETE')).status).toBe(200)
    await page.evaluate(async ({ organizationId, lineId }) => fetch(`/api/organizations/${organizationId}/procurement/purpose`, { method:'PATCH',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({lineIds:[lineId],purpose:'gift'}) }),{organizationId:fixture.organizationId,lineId:line.id})
    const version = await database.query<{updated_at:Date}>(`select updated_at from sellyond.procurement_order_lines where organization_id=$1 and id=$2`,[fixture.organizationId,line.id])
    const disallowed = await fetchJson(page, '/procurement/sku-confirmations','POST',{idempotencyKey:`ac34-${randomUUID()}`,links:[{lineId:line.id,skuId:line.sku_id,expectedUpdatedAt:version.rows[0]!.updated_at.toISOString()}]})
    expect(disallowed.status).toBe(409)
    expect((await fetchJson(page, `/procurement/lines/${line.id}/sku-candidates`)).status).toBe(409)
  } finally { await database.close() }
})

test('AC-3.5 cross-organization procurement mapping data is denied', async ({ page }) => {
  await login(page)
  const status = await page.evaluate(async (url) => (await fetch(url,{credentials:'same-origin'})).status, `/api/organizations/${fixture.memberOrganizationId}/procurement/sku-memories`)
  expect(status).toBe(403)
})

test('procurement list gates unclassified orders and applies the approved tabs, attributes, date and search', async ({ page }) => {
  await login(page)
  const upload = await syntheticOrderWorkbook()
  await importSyntheticOrders(page, upload.bytes)
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  const imported = await database.query<{ id: string }>(`select l.id from sellyond.procurement_order_lines l join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id where l.organization_id=$1 and o.external_order_id=any($2::text[])`,[fixture.organizationId,upload.orderIds])
  expect(imported.rows.length).toBe(44)
  const keywordPrefix = upload.orderIds.reduce((prefix, id) => {
    let index = 0
    while (index < prefix.length && prefix[index] === id[index]) index += 1
    return prefix.slice(0, index)
  }, upload.orderIds[0]!)
  expect(keywordPrefix.length).toBeGreaterThanOrEqual(12)
  expect((await fetchJson<{lines:Array<{id:string}>}>(page, `/procurement/orders?filter=all&dateFrom=1900-01-01&dateTo=9999-12-31&q=${upload.orderIds[0]}`)).body.lines).toHaveLength(0)
  const openPendingOrder = await database.query<{ external_order_id: string; line_count: string }>(`select o.external_order_id,count(l.id)::text line_count from sellyond.procurement_order_lines l join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id where l.organization_id=$1 and o.external_order_id=any($2::text[]) and o.status<>'closed' and l.purpose='unclassified' group by o.external_order_id order by o.external_order_id limit 1`,[fixture.organizationId,upload.orderIds])
  expect(openPendingOrder.rows[0]).toBeTruthy()
  const pendingQueue = await fetchJson<{pagination:{totalCount:number};counts:{unclassified:number};lines:Array<{orderStatus:string}>}>(page, `/procurement/purpose-queue?dateFrom=1900-01-01&dateTo=9999-12-31&q=${openPendingOrder.rows[0]!.external_order_id}`)
  expect(pendingQueue.body.pagination.totalCount).toBe(Number(openPendingOrder.rows[0]!.line_count))
  expect(pendingQueue.body.counts.unclassified).toBeGreaterThanOrEqual(pendingQueue.body.pagination.totalCount)
  expect(pendingQueue.body.lines.every((line) => line.orderStatus !== 'closed')).toBe(true)
  expect((await fetchJson(page, '/procurement/purpose','PATCH',{lineIds:imported.rows.map((row) => row.id),purpose:'cross_border_stock'})).status).toBe(200)
  const personalOnlyIds = imported.rows.slice(0, 3).map((row) => row.id)
  expect((await fetchJson(page, '/procurement/purpose','PATCH',{lineIds:personalOnlyIds,purpose:'personal_use'})).status).toBe(200)
  const personalOnly = await fetchJson<{lines:Array<{id:string;purpose:string;orderCode:string}>;pagination:{totalCount:number};counts:{all:number;personalUse:number};orderSummary:{totalOrders:number}}>(page, `/procurement/orders?filter=all&productAttribute=personal_use&dateFrom=1900-01-01&dateTo=9999-12-31&q=${keywordPrefix}`)
  expect(personalOnly.body.lines.length).toBeGreaterThan(0)
  expect(personalOnly.body.lines.every((line) => line.purpose === 'personal_use')).toBe(true)
  expect(personalOnly.body.pagination.totalCount).toBe(personalOnly.body.lines.length)
  expect(personalOnly.body.counts.all).toBe(personalOnly.body.pagination.totalCount)
  expect(personalOnly.body.counts.personalUse).toBe(personalOnly.body.pagination.totalCount)
  expect(personalOnly.body.orderSummary.totalOrders).toBe(new Set(personalOnly.body.lines.map((line) => line.orderCode)).size)
  const pendingSku = await fetchJson<{pagination:{totalCount:number};counts:{pendingSku:number};lines:Array<{id:string;orderStatus:string}>}>(page, `/procurement/orders?filter=pending_sku&dateFrom=1900-01-01&dateTo=9999-12-31&q=${keywordPrefix}`)
  expect(pendingSku.body.lines.length).toBeGreaterThan(0)
  expect(pendingSku.body.pagination.totalCount).toBe(pendingSku.body.counts.pendingSku)
  expect(pendingSku.body.lines.every((line) => line.orderStatus !== 'closed')).toBe(true)
  const base = `/procurement/orders?filter=all&dateFrom=1900-01-01&dateTo=9999-12-31&q=${keywordPrefix}`
  const first = await fetchJson<{pagination:{page:number;pageSize:number;totalCount:number};lines:Array<{id:string;orderStatus:string;sourcePlatform:string;externalProductId:string;orderedAt:string|null;sourceIsReceived:boolean|null;sourceIsReturned:boolean|null;sourceReturnedQty:string|null;sourceReceiptStatus:string|null;sourceReturnStatus:string|null;actualReceivedQty:string|null;receiptKnowledge:'unknown'|'received'|'not_received';fullyReturned:boolean|null;orderClosedBySource:boolean}>;counts:{all:number;unclassified:number;pendingSku:number;awaitingReceipt:number}}>(page, `${base}&page=1&pageSize=20`)
  expect(first.status).toBe(200)
  expect(first.body.pagination).toMatchObject({page:1,pageSize:20})
  expect(first.body.lines.length).toBeLessThanOrEqual(20)
  expect(first.body.pagination.totalCount).toBe(first.body.counts.all)
  expect(first.body.lines.every((line) => line.orderStatus !== 'closed')).toBe(true)
  expect(first.body.lines[0]).toMatchObject({sourceIsReceived:null,sourceIsReturned:null,sourceReturnedQty:null,sourceReceiptStatus:null,sourceReturnStatus:null,actualReceivedQty:null,receiptKnowledge:'unknown',fullyReturned:null})
  const closedOrder = await database.query<{ external_order_id: string }>(`select external_order_id from sellyond.procurement_orders where organization_id=$1 and external_order_id=any($2::text[]) and status='closed' limit 1`,[fixture.organizationId,upload.orderIds])
  const closedList = await fetchJson<{pagination:{totalCount:number};lines:Array<{orderStatus:string}>}>(page, `/procurement/orders?filter=all&dateFrom=1900-01-01&dateTo=9999-12-31&q=${closedOrder.rows[0]?.external_order_id}`)
  expect(closedList.body.lines).toHaveLength(0)
  expect(closedList.body.pagination.totalCount).toBe(0)
  const second = await fetchJson<{pagination:{page:number;pageSize:number};lines:Array<{id:string}>}>(page, `${base}&page=2&pageSize=20`)
  expect(second.body.pagination).toMatchObject({page:2,pageSize:20})
  expect(second.body.lines.map((line) => line.id).some((id) => first.body.lines.some((prior) => prior.id === id))).toBe(false)
  const attribute = await fetchJson<{lines:Array<{id:string}>}>(page, `${base}&page=1&pageSize=100&productAttribute=cross_border_stock`)
  expect(attribute.body.lines.length).toBeGreaterThan(0)
  const inTransit = await fetchJson<{pagination:{totalCount:number};orderSummary:OrderSummaryShape;counts:{awaitingReceipt:number};lines:Array<{id:string;orderCode:string;orderStatus:string}>}>(page, `/procurement/orders?filter=in_transit&dateFrom=1900-01-01&dateTo=9999-12-31&q=${keywordPrefix}`)
  expect(inTransit.body.lines.length).toBeGreaterThan(0)
  expect(inTransit.body.orderSummary.totalOrders).toBe(new Set(inTransit.body.lines.map((line) => line.orderCode)).size)
  expect(inTransit.body.counts.awaitingReceipt).toBe(inTransit.body.orderSummary.totalOrders)
  expect(inTransit.body.pagination.totalCount).toBe(inTransit.body.lines.length)
  expect(inTransit.body.lines.every((line) => line.orderStatus !== 'closed')).toBe(true)
  // 022 路径回归：来源收货/退货字段全为未知的新导入行仍必须出现在在途筛选与分页结果中。
  const sourceSchemaPresent = (await database.query<{present:boolean}>(`select count(*)=5 present from information_schema.columns where table_schema='sellyond' and table_name='procurement_order_lines' and column_name in ('source_is_received','source_is_returned','source_returned_qty','source_receipt_status','source_return_status')`)).rows[0]?.present === true
  if (sourceSchemaPresent) {
    const openOrder = await database.query<{ external_order_id: string; line_count: string }>(`select o.external_order_id,count(l.id)::text line_count from sellyond.procurement_order_lines l join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id where l.organization_id=$1 and o.external_order_id=any($2::text[]) and o.status<>'closed' and l.purpose='cross_border_stock' and l.source_is_received is null and l.source_is_returned is null and l.source_returned_qty is null group by o.external_order_id order by o.external_order_id limit 1`,[fixture.organizationId,upload.orderIds])
    expect(openOrder.rows[0]).toBeTruthy()
    const unknownInTransit = await fetchJson<{pagination:{totalCount:number};orderSummary:OrderSummaryShape;counts:{awaitingReceipt:number};lines:Array<{actualReceivedQty:string|null;fulfillmentStatus:string}>}>(page, `/procurement/orders?filter=in_transit&dateFrom=1900-01-01&dateTo=9999-12-31&page=1&pageSize=100&q=${openOrder.rows[0]!.external_order_id}`)
    expect(unknownInTransit.body.pagination.totalCount).toBe(Number(openOrder.rows[0]!.line_count))
    expect(unknownInTransit.body.lines).toHaveLength(Number(openOrder.rows[0]!.line_count))
    expect(unknownInTransit.body.counts.awaitingReceipt).toBe(1)
    expect(unknownInTransit.body.orderSummary.totalOrders).toBe(1)
    expect(unknownInTransit.body.lines.every((line) => line.actualReceivedQty === null && line.fulfillmentStatus === 'unknown')).toBe(true)
  }
  const searched = await fetchJson<{lines:Array<{id:string}>}>(page, `${base}&q=${upload.orderIds[0]}`)
  expect(searched.body.lines.length).toBeGreaterThan(0)
  const selected = first.body.lines[0]
  if (selected?.orderedAt) {
    const exactDate = selected.orderedAt.slice(0,10)
    const dated = await fetchJson<{lines:Array<{orderedAt:string|null}>}>(page, `${base}&page=1&pageSize=100&dateFrom=${exactDate}&dateTo=${exactDate}`)
    expect(dated.body.lines.every((line) => line.orderedAt?.slice(0,10) === exactDate)).toBe(true)
  }
  await database.close()
})

test('采购分页栏内嵌表格框，支持翻页、每页行数切换、同步摘要与移动端可读布局', async ({ page }) => {
  await login(page)
  await page.getByLabel('下单日期起').fill('1900-01-01')
  await page.getByLabel('下单日期止').fill('9999-12-31')
  const upload = await syntheticOrderWorkbook()
  await importSyntheticOrders(page, upload.bytes)
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const lines = await database.query<{ id: string }>(`select l.id from sellyond.procurement_order_lines l join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id where l.organization_id=$1 and o.external_order_id=any($2::text[])`, [fixture.organizationId, upload.orderIds])
    expect(lines.rows.length).toBe(44)
    expect((await fetchJson(page, '/procurement/purpose', 'PATCH', { lineIds: lines.rows.map((row) => row.id), purpose: 'cross_border_stock' })).status).toBe(200)
  } finally { await database.close() }
  await page.reload()
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
  await page.getByLabel('下单日期起').fill('1900-01-01')
  await page.getByLabel('下单日期止').fill('9999-12-31')
  await page.getByRole('tab', { name: /全部/ }).click()
  await expect(page.getByTestId('procurement-order-line').first()).toBeVisible({ timeout: e2eResponseTimeout })
  const ordersPath = `/api/organizations/${fixture.organizationId}/procurement/orders`
  const ordersResponse = (criteria: (params: URLSearchParams) => boolean) => page.waitForResponse((response) => {
    if (response.request().method() !== 'GET' || new URL(response.url()).pathname !== ordersPath) return false
    return criteria(new URL(response.url()).searchParams)
  }, { timeout: e2eResponseTimeout })


  const pageSizeSelect = page.getByRole('combobox', { name: '每页行数' })
  await expect(pageSizeSelect).toContainText('50 行')
  await pageSizeSelect.click()
  for (const size of [10, 20, 50, 100]) await expect(page.getByRole('option', { name: `${size} 行`, exact: true })).toBeVisible()
  const firstPageResponsePromise = ordersResponse((params) => params.get('page') === '1' && params.get('pageSize') === '10')
  await page.getByRole('option', { name: '10 行', exact: true }).click()
  const firstPageResponse = await firstPageResponsePromise
  expect(firstPageResponse.status()).toBe(200)
  const firstPage = await firstPageResponse.json() as ListingShape
  expect(firstPage.pagination).toMatchObject({ page: 1, pageSize: 10 })
  expect(firstPage.pagination.totalPages).toBeGreaterThan(1)
  await expect(pageSizeSelect).toContainText('10 行')
  await expect(page.getByTestId('procurement-pagination-total')).toHaveText(`共 ${firstPage.orderSummary.totalOrders} 笔订单`)
  await expect(page.getByTestId('procurement-pagination-range')).toHaveText(expectedOrderRangeText(firstPage.orderSummary))
  await expect(page.getByTestId('procurement-pagination-sync')).toHaveText(/^上次同步：\d{2}\/\d{2} \d{2}:\d{2} · 已同步$/)
  const placement = await page.evaluate(() => {
    const frame = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-frame"]')
    const bar = document.querySelector<HTMLElement>('[data-testid="procurement-pagination-bar"]')
    if (!frame || !bar) return null
    const frameRect = frame.getBoundingClientRect()
    const barRect = bar.getBoundingClientRect()
    const style = getComputedStyle(bar)
    return {
      insideFrame: frame.contains(bar),
      parentIsFrame: bar.parentElement === frame,
      bottomAligned: Math.abs(barRect.bottom - frameRect.bottom) <= 1,
      frameRadius: getComputedStyle(frame).borderRadius,
      bottomLeftRadius: style.borderBottomLeftRadius,
      bottomRightRadius: style.borderBottomRightRadius,
      backgroundColor: style.backgroundColor,
      borderTopWidth: style.borderTopWidth,
      borderTopStyle: style.borderTopStyle,
      height: barRect.height,
      oldOutsidePaginationCount: document.querySelectorAll('[data-testid="procurement-pagination"]').length,
      oldFooterCount: document.querySelectorAll('[data-testid="procurement-table-footer"]').length,
    }
  })
  expect(placement, JSON.stringify(placement)).not.toBeNull()
  expect(placement!.insideFrame).toBe(true)
  expect(placement!.parentIsFrame).toBe(true)
  expect(placement!.bottomAligned).toBe(true)
  expect(placement!.frameRadius).toBe('10px')
  expect(placement!.bottomLeftRadius).toBe('10px')
  expect(placement!.bottomRightRadius).toBe('10px')
  expect(placement!.backgroundColor).toBe('oklch(0.985 0 none)')
  expect(placement!.borderTopWidth).toBe('1px')
  expect(placement!.borderTopStyle).toBe('solid')
  expect(placement!.height).toBeGreaterThanOrEqual(44)
  expect(placement!.height).toBeLessThanOrEqual(52)
  expect(placement!.oldOutsidePaginationCount).toBe(0)
  expect(placement!.oldFooterCount).toBe(0)

  const previous = page.getByRole('link', { name: '上一页' })
  const next = page.getByRole('link', { name: '下一页' })
  await expect(previous).toHaveAttribute('aria-disabled', 'true')
  await expect(next).not.toHaveAttribute('aria-disabled', 'true')
  const secondPageResponsePromise = ordersResponse((params) => params.get('page') === '2' && params.get('pageSize') === '10')
  await next.click()
  const secondPageResponse = await secondPageResponsePromise
  expect(secondPageResponse.status()).toBe(200)
  const secondPage = await secondPageResponse.json() as ListingShape
  expect(secondPage.pagination.page).toBe(2)
  await expect(page.getByTestId('procurement-pagination-range')).toHaveText(expectedOrderRangeText(secondPage.orderSummary))
  await expect(page.getByRole('link', { name: '第 2 页' })).toHaveAttribute('aria-current', 'page')
  await expect(previous).not.toHaveAttribute('aria-disabled', 'true')
  const backResponsePromise = ordersResponse((params) => params.get('page') === '1' && params.get('pageSize') === '10')
  await page.getByRole('link', { name: '第 1 页' }).click()
  expect((await backResponsePromise).status()).toBe(200)
  await expect(page.getByRole('link', { name: '第 1 页' })).toHaveAttribute('aria-current', 'page')
  await expect(previous).toHaveAttribute('aria-disabled', 'true')

  await pageSizeSelect.click()
  const size20Promise = ordersResponse((params) => params.get('page') === '1' && params.get('pageSize') === '20')
  await page.getByRole('option', { name: '20 行', exact: true }).click()
  const size20Response = await size20Promise
  expect(size20Response.status()).toBe(200)
  const size20 = await size20Response.json() as ListingShape
  expect(size20.pagination).toMatchObject({ page: 1, pageSize: 20 })
  await expect(pageSizeSelect).toContainText('20 行')
  await expect(page.getByTestId('procurement-pagination-range')).toHaveText(expectedOrderRangeText(size20.orderSummary))

  const pageTwoLink = page.getByRole('link', { name: '第 2 页' })
  await expect(pageTwoLink).toBeVisible()
  await page.getByRole('link', { name: '第 1 页' }).focus()
  await page.keyboard.press('Tab')
  await expect(pageTwoLink).toBeFocused()
  const focusState = await pageTwoLink.evaluate((element) => {
    const style = getComputedStyle(element)
    return { focusVisible: element.matches(':focus-visible'), boxShadow: style.boxShadow, outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth }
  })
  expect(focusState.focusVisible).toBe(true)
  expect(focusState.boxShadow !== 'none' || (focusState.outlineStyle !== 'none' && focusState.outlineWidth !== '0px')).toBe(true)
  const hoverBefore = await pageTwoLink.evaluate((element) => getComputedStyle(element).backgroundColor)
  await pageTwoLink.hover()
  await expect.poll(() => pageTwoLink.evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe(hoverBefore)

  await page.setViewportSize({ width: 375, height: 812 })
  const mobileLayout = await page.evaluate(() => {
    const frame = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-frame"]')
    const bar = document.querySelector<HTMLElement>('[data-testid="procurement-pagination-bar"]')
    if (!frame || !bar) return null
    const barRect = bar.getBoundingClientRect()
    const textBounds = [...bar.querySelectorAll<HTMLElement>('.procurement-total-count, .procurement-pagination-meta, .procurement-pagination-range, [data-slot="pagination-link"], [data-slot="select-trigger"]')].map((element) => {
      const rect = element.getBoundingClientRect()
      return { text: element.textContent?.trim() ?? '', left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height }
    })
    return {
      insideFrame: frame.contains(bar),
      documentWidth: document.documentElement.scrollWidth,
      barWidth: barRect.width,
      barHeight: barRect.height,
      scrollWidth: bar.scrollWidth,
      clientWidth: bar.clientWidth,
      columns: getComputedStyle(bar).gridTemplateColumns.split(' ').length,
      textBounds,
      oldOutsidePaginationCount: document.querySelectorAll('[data-testid="procurement-pagination"]').length,
    }
  })
  expect(mobileLayout, JSON.stringify(mobileLayout)).not.toBeNull()
  expect(mobileLayout!.insideFrame).toBe(true)
  expect(mobileLayout!.documentWidth).toBeLessThanOrEqual(375)
  expect(mobileLayout!.scrollWidth).toBeLessThanOrEqual(mobileLayout!.clientWidth + 0.5)
  expect(mobileLayout!.columns).toBe(1)
  expect(mobileLayout!.barHeight).toBeGreaterThanOrEqual(44)
  expect(mobileLayout!.oldOutsidePaginationCount).toBe(0)
  expect(mobileLayout!.textBounds.every((item) => item.width > 0 && item.height > 0 && item.left >= 0 && item.right <= 375.5)).toBe(true)
  await page.screenshot({ path: resolve(screenshotDirectory, 'pagination-navigation-375x812.png'), fullPage: true, animations: 'disabled' })
})

test('采购列表按订单创建时间倒序跨页，订单序号、组内行序与分组头时间保持一致', async ({ page }) => {
  await login(page)
  await page.getByLabel('下单日期起').fill('1900-01-01')
  await page.getByLabel('下单日期止').fill('9999-12-31')
  const upload = await syntheticOrderWorkbook()
  await importSyntheticOrders(page, upload.bytes)
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  let targetOrderCode = ''
  let targetOrderExternalId = ''
  let movedLineId = ''
  try {
    const imported = await database.query<{ id: string }>(`select l.id from sellyond.procurement_order_lines l join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id where l.organization_id=$1 and o.external_order_id=any($2::text[])`, [fixture.organizationId, upload.orderIds])
    expect(imported.rows.length).toBe(44)
    expect((await fetchJson(page, '/procurement/purpose', 'PATCH', { lineIds: imported.rows.map((row) => row.id), purpose: 'cross_border_stock' })).status).toBe(200)
    // 独立日期隔离本用例导入的 49 行，避免同组织累计历史数据干扰分页序号断言。
    const uploadedOrders = await database.query<{ id: string; order_code: string; external_order_id: string }>(
      `select id,order_code,external_order_id from sellyond.procurement_orders
       where organization_id=$1 and external_order_id=any($2::text[])
       order by external_order_id asc`,
      [fixture.organizationId, upload.orderIds],
    )
    expect(uploadedOrders.rows).toHaveLength(8)
    // 将创建时间按外部订单号升序递减，使排序主要依据 ordered_at 而非外部订单号或 updated_at。
    const baseTime = new Date('2001-02-03T12:00:00.000Z').getTime()
    for (const [index, order] of uploadedOrders.rows.entries()) {
      const orderedAt = new Date(baseTime - index * 60_000).toISOString()
      await database.query(`update sellyond.procurement_orders set ordered_at=$3::timestamptz, updated_at=now() where organization_id=$1 and id=$2`, [fixture.organizationId, order.id, orderedAt])
    }
    const targetOrder = await database.query<{ id: string; order_code: string; external_order_id: string }>(
      `select o.id,o.order_code,o.external_order_id from sellyond.procurement_orders o
       join sellyond.procurement_order_lines l on l.organization_id=o.organization_id and l.procurement_order_id=o.id
       where o.organization_id=$1 and o.external_order_id=any($2::text[]) and o.status<>'closed'
       group by o.id,o.order_code,o.external_order_id having count(l.id)>1
       order by count(l.id) desc, o.order_code limit 1`,
      [fixture.organizationId, upload.orderIds],
    )
    expect(targetOrder.rows[0]).toBeTruthy()
    targetOrderCode = targetOrder.rows[0]!.order_code
    targetOrderExternalId = targetOrder.rows[0]!.external_order_id
    // 将目标订单原本靠前的一条明细更新时间改早，验证组内仍按既有 updated_at 倒序排到组尾，但订单整体排序不回到旧全局行序。
    const movedLine = await database.query<{ id: string }>(
      `select l.id from sellyond.procurement_order_lines l
       where l.organization_id=$1 and l.procurement_order_id=$2
       order by l.source_row_number asc limit 1`,
      [fixture.organizationId, targetOrder.rows[0]!.id],
    )
    expect(movedLine.rows[0]).toBeTruthy()
    movedLineId = movedLine.rows[0]!.id
    await database.query(`update sellyond.procurement_order_lines set updated_at=now()-interval '3 days' where organization_id=$1 and id=$2`, [fixture.organizationId, movedLineId])
  } finally { await database.close() }
  await page.reload()
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible({ timeout: e2eResponseTimeout })
  await page.getByLabel('下单日期起').fill('2001-02-03')
  await page.getByLabel('下单日期止').fill('2001-02-03')
  await page.getByRole('tab', { name: /全部/ }).click()
  const ordersPath = `/api/organizations/${fixture.organizationId}/procurement/orders`
  const baseQuery = 'filter=all&dateFrom=2001-02-03&dateTo=2001-02-03'
  const ordersResponse = (criteria: (params: URLSearchParams) => boolean) => page.waitForResponse((response) => {
    if (response.request().method() !== 'GET' || new URL(response.url()).pathname !== ordersPath) return false
    return criteria(new URL(response.url()).searchParams)
  }, { timeout: e2eResponseTimeout })
  const pageSizeSelect = page.getByRole('combobox', { name: '每页行数' })
  await pageSizeSelect.click()
  const page1Promise = ordersResponse((params) => params.get('page') === '1' && params.get('pageSize') === '10')
  await page.getByRole('option', { name: '10 行', exact: true }).click()
  const page1Response = await page1Promise
  expect(page1Response.status()).toBe(200)
  const page1Body = await page1Response.json() as ListingShape
  expect(page1Body.pagination.totalPages).toBeGreaterThan(1)
  const allPages: ListingShape[] = [page1Body]
  for (let pageNumber = 2; pageNumber <= page1Body.pagination.totalPages; pageNumber += 1) {
    const result = await fetchJson<ListingShape>(page, `/procurement/orders?${baseQuery}&page=${pageNumber}&pageSize=10`)
    expect(result.status).toBe(200)
    allPages.push(result.body)
  }
  const rankByOrderCode = new Map<string, number>()
  for (const pageBody of allPages) for (const line of pageBody.lines) if (!rankByOrderCode.has(line.orderCode)) rankByOrderCode.set(line.orderCode, rankByOrderCode.size + 1)
  expect(rankByOrderCode.get(targetOrderCode)).toBeTruthy()
  const targetPages = allPages.filter((pageBody) => pageBody.lines.some((line) => line.orderCode === targetOrderCode)).length
  expect(targetPages).toBeGreaterThan(1)
  // 首屏可见订单按创建时间严格递减，且同订单明细按既有组内行序聚合为连续分组。
  const firstPageOrderSequence = [...new Set(page1Body.lines.map((line) => line.orderCode))]
  const firstPageOrderTimes = firstPageOrderSequence.map((orderCode) => page1Body.lines.find((line) => line.orderCode === orderCode)!.orderedAt)
  expect(firstPageOrderTimes.every((value): value is string => Boolean(value))).toBe(true)
  expect(firstPageOrderTimes.every((value, index) => index === 0 || value! < firstPageOrderTimes[index - 1]!)).toBe(true)
  const expectedFirstPageExternalOrderIds = firstPageOrderSequence.map((orderCode) => {
    const line = page1Body.lines.find((item) => item.orderCode === orderCode)!
    return line.externalOrderId
  })
  expect(expectedFirstPageExternalOrderIds[0]).toBeTruthy()
  const targetOrderLines = allPages.flatMap((pageBody) => pageBody.lines).filter((line) => line.orderCode === targetOrderCode)
  expect(targetOrderLines.at(-1)?.id).toBe(movedLineId)
  expect(targetOrderLines.every((line) => line.externalOrderId === targetOrderExternalId)).toBe(true)
  // 每个订单在所有页中只形成连续分组，不出现跨非相邻页的重复组。
  const pagesByOrderCode = new Map<string, number[]>()
  allPages.forEach((pageBody, index) => {
    const uniqueOrderCodes = [...new Set(pageBody.lines.map((line) => line.orderCode))]
    for (const orderCode of uniqueOrderCodes) pagesByOrderCode.set(orderCode, [...(pagesByOrderCode.get(orderCode) ?? []), index + 1])
  })
  for (const pages of pagesByOrderCode.values()) {
    expect(pages.every((pageNumber, index) => index === 0 || pageNumber === pages[index - 1]! + 1)).toBe(true)
  }
  for (let pageNumber = 1; pageNumber <= allPages.length; pageNumber += 1) {
    if (pageNumber > 1) {
      const nextPagePromise = ordersResponse((params) => params.get('page') === String(pageNumber) && params.get('pageSize') === '10')
      await page.getByRole('link', { name: '下一页' }).click()
      expect((await nextPagePromise).status()).toBe(200)
    }
    await expect(page.getByRole('link', { name: `第 ${pageNumber} 页` })).toHaveAttribute('aria-current', 'page')
    await expect(page.getByTestId('procurement-order-line').first()).toBeVisible()
    const domState = await page.evaluate(() => ({
      groups: [...new Set([...document.querySelectorAll<HTMLElement>('[data-testid="procurement-order-group"]')].map((group) => group.dataset.orderCode ?? ''))],
      rangeText: document.querySelector<HTMLElement>('[data-testid="procurement-pagination-range"]')?.textContent?.trim() ?? '',
      totalText: document.querySelector<HTMLElement>('[data-testid="procurement-pagination-total"]')?.textContent?.trim() ?? '',
      headers: [...document.querySelectorAll<HTMLElement>('[data-testid="procurement-order-group"]')].map((group) => {
        const info = group.querySelector<HTMLElement>('[data-testid="procurement-order-group-info"]')
        const status = group.querySelector<HTMLElement>('.order-group-status')
        const time = group.querySelector<HTMLElement>('[data-testid="procurement-order-time"]')
        const logistics = group.querySelector<HTMLElement>('[data-testid="procurement-logistics-trigger"]')
        const infoRect = info?.getBoundingClientRect()
        const statusRect = status?.getBoundingClientRect()
        const timeRect = time?.getBoundingClientRect()
        const logisticsRect = logistics?.getBoundingClientRect()
        const timeStyle = time ? getComputedStyle(time) : null
        const centerY = (rect?: DOMRect) => rect ? rect.top + rect.height / 2 : null
        return {
          orderCode: group.dataset.orderCode ?? '',
          timeText: time?.textContent?.trim() ?? '',
          timeValue: time?.dataset.orderTime ?? '',
          hasTimeBeforeLogistics: Boolean(timeRect && logisticsRect && statusRect && timeRect.left >= statusRect.right - 0.5 && timeRect.right <= logisticsRect.left + 0.5),
          timeStatusToLogisticsAdjacent: Boolean(timeRect && logisticsRect && logisticsRect.left - timeRect.right >= 0 && logisticsRect.left - timeRect.right <= 6),
          timeSingleLine: Boolean(info && infoRect && timeRect && logisticsRect && infoRect.height <= 32 && info.scrollWidth <= info.clientWidth && timeRect.height > 0 && Math.abs((centerY(timeRect) ?? 0) - (centerY(logisticsRect) ?? 0)) <= 2),
          timeStyle: timeStyle ? { fontSize: timeStyle.fontSize, fontVariantNumeric: timeStyle.fontVariantNumeric, whiteSpace: timeStyle.whiteSpace, textOverflow: timeStyle.textOverflow, overflow: timeStyle.overflow, scrollWidth: time?.scrollWidth ?? 0, clientWidth: time?.clientWidth ?? 0 } : null,
        }
      }),
    }))
    const pageBody = allPages[pageNumber - 1]!
    const apiOrderSequence = [...new Set(pageBody.lines.map((line) => line.orderCode))]
    expect(domState.groups).toEqual(apiOrderSequence)
    expect(domState.groups.length).toBeGreaterThan(0)
    const visibleRanks = domState.groups.map((orderCode) => rankByOrderCode.get(orderCode)!).sort((left, right) => left - right)
    expect(visibleRanks.every((rank) => Number.isInteger(rank) && rank >= 1 && rank <= pageBody.orderSummary.totalOrders)).toBe(true)
    const contiguous = visibleRanks.every((rank, index) => index === 0 || rank === visibleRanks[index - 1]! + 1)
    expect(contiguous, `第 ${pageNumber} 页订单序号应连续：${visibleRanks.join(',')}`).toBe(true)
    expect(pageBody.orderSummary.totalOrders).toBe(rankByOrderCode.size)
    expect(pageBody.orderSummary.pageOrderRanks).toEqual(visibleRanks)
    expect(domState.totalText).toBe(`共 ${rankByOrderCode.size} 笔订单`)
    expect(domState.rangeText).toBe(expectedOrderRangeText({ totalOrders: rankByOrderCode.size, pageOrderRanks: visibleRanks }))
    for (const header of domState.headers) {
      const line = pageBody.lines.find((item) => item.orderCode === header.orderCode)!
      expect(header.timeValue).toBe(line.orderedAt ?? '')
      expect(header.timeText).toBe(expectedOrderTime(line.orderedAt))
      expect(header.hasTimeBeforeLogistics, JSON.stringify(header)).toBe(true)
      expect(header.timeStatusToLogisticsAdjacent, JSON.stringify(header)).toBe(true)
      expect(header.timeSingleLine, JSON.stringify(header)).toBe(true)
      expect(header.timeStyle).toMatchObject({ fontSize: '12px', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', overflow: 'visible' })
      expect(header.timeStyle?.textOverflow).not.toBe('ellipsis')
      expect(header.timeStyle?.scrollWidth).toBeLessThanOrEqual((header.timeStyle?.clientWidth ?? 0) + 0.5)
    }
  }
})

test('NULL 订单创建时间在默认与自定义日期筛选下始终保留并排在末尾，计数与序号一致', async ({ page }) => {
  await login(page)
  const upload = await syntheticOrderWorkbook()
  await importSyntheticOrders(page, upload.bytes)
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const importedLines = await database.query<{ id: string }>(`select l.id from sellyond.procurement_order_lines l join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id where l.organization_id=$1 and o.external_order_id=any($2::text[])`, [fixture.organizationId, upload.orderIds])
    expect(importedLines.rows).toHaveLength(44)
    expect((await fetchJson(page, '/procurement/purpose', 'PATCH', { lineIds: importedLines.rows.map((row) => row.id), purpose: 'cross_border_stock' })).status).toBe(200)
    const openOrders = await database.query<{ id: string; order_code: string; external_order_id: string; line_count: string }>(
      `select o.id,o.order_code,o.external_order_id,count(l.id)::text line_count
       from sellyond.procurement_orders o join sellyond.procurement_order_lines l
         on l.organization_id=o.organization_id and l.procurement_order_id=o.id
       where o.organization_id=$1 and o.external_order_id=any($2::text[]) and o.status<>'closed'
       group by o.id,o.order_code,o.external_order_id
       order by o.external_order_id`,
      [fixture.organizationId, upload.orderIds],
    )
    expect(openOrders.rows).toHaveLength(8)
    const nullOrder = openOrders.rows.reduce((largest, current) => Number(current.line_count) > Number(largest.line_count) ? current : largest)
    const customOrder = openOrders.rows.find((order) => order.id !== nullOrder.id && Number(order.line_count) === 1)
    expect(customOrder).toBeTruthy()
    const expectedOpenOrderCount = openOrders.rows.length
    const expectedOpenLineCount = openOrders.rows.reduce((sum, order) => sum + Number(order.line_count), 0)
    expect(expectedOpenLineCount).toBe(44)
    const expectedOpenRanks = Array.from({ length: expectedOpenOrderCount }, (_, index) => index + 1)
    // 使用相对当前时间两天前的固定时间，确保落在浏览器默认 90 天范围（UTC 日期）与数据库会话时区日期之内。
    await database.query(`update sellyond.procurement_orders set ordered_at=now()-interval '2 days' where organization_id=$1 and external_order_id=any($2::text[])`, [fixture.organizationId, upload.orderIds])
    await database.query(`update sellyond.procurement_orders set ordered_at=null where organization_id=$1 and id=$2`, [fixture.organizationId, nullOrder.id])
    const keywordPrefix = upload.orderIds.reduce((prefix, id) => {
      let index = 0
      while (index < prefix.length && prefix[index] === id[index]) index += 1
      return prefix.slice(0, index)
    }, upload.orderIds[0]!)
    expect(keywordPrefix.length).toBeGreaterThanOrEqual(12)

    // 默认日期范围（最近 90 天）：空创建时间订单虽然不落在区间内，仍须显示在末尾并计入全部计数与序号。
    await page.reload()
    await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible({ timeout: e2eResponseTimeout })
    await page.getByLabel('关键词', { exact: true }).fill(keywordPrefix)
    await expect(page.getByTestId('procurement-order-group')).toHaveCount(expectedOpenOrderCount, { timeout: e2eResponseTimeout })
    const defaultBody = await fetchJson<{
      pagination: { totalCount: number; totalPages: number };
      counts: { all: number; pendingSku: number; awaitingReceipt: number };
      orderSummary: OrderSummaryShape;
      lines: Array<{ id: string; orderCode: string; orderedAt: string | null }>;
    }>(page, `/procurement/orders?filter=all&page=1&pageSize=50&q=${keywordPrefix}`)
    expect(defaultBody.status).toBe(200)
    expect(defaultBody.body.pagination.totalCount).toBe(expectedOpenLineCount)
    expect(defaultBody.body.counts).toMatchObject({ all: expectedOpenLineCount, pendingSku: expectedOpenLineCount, awaitingReceipt: expectedOpenOrderCount })
    expect(defaultBody.body.orderSummary).toMatchObject({ totalOrders: expectedOpenOrderCount, pageOrderRanks: expectedOpenRanks })
    const defaultOrderSequence = [...new Set(defaultBody.body.lines.map((line) => line.orderCode))]
    expect(defaultOrderSequence).toHaveLength(expectedOpenOrderCount)
    expect(defaultOrderSequence.at(-1)).toBe(nullOrder.order_code)
    const nullOrderLines = defaultBody.body.lines.filter((line) => line.orderCode === nullOrder.order_code)
    expect(nullOrderLines).toHaveLength(Number(nullOrder.line_count))
    expect(nullOrderLines.every((line) => line.orderedAt === null)).toBe(true)
    expect(defaultBody.body.lines.slice(-nullOrderLines.length).every((line) => line.orderCode === nullOrder.order_code)).toBe(true)
    expect(defaultBody.body.lines[0]?.orderedAt).not.toBeNull()
    await expect(page.getByTestId('procurement-pagination-total')).toHaveText(`共 ${expectedOpenOrderCount} 笔订单`)
    await expect(page.getByTestId('procurement-pagination-range')).toHaveText(expectedOrderRangeText(defaultBody.body.orderSummary))
    const defaultGroupCodes = await page.locator('[data-testid="procurement-order-group"]').evaluateAll((groups) => groups.map((group) => (group as HTMLElement).dataset.orderCode ?? ''))
    expect(defaultGroupCodes).toEqual(defaultOrderSequence)
    await expect(page.locator('[data-testid="procurement-order-group"]').first().getByTestId('procurement-order-time')).toHaveText(expectedOrderTime(defaultBody.body.lines[0]!.orderedAt))
    const defaultLastGroup = page.locator('[data-testid="procurement-order-group"]').last()
    await expect(defaultLastGroup.getByTestId('procurement-order-time')).toHaveText('时间未记录')
    await expect(defaultLastGroup.getByTestId('procurement-order-time')).toHaveAttribute('data-order-time', '')
    const procurementTabs = page.getByTestId('procurement-order-tabs')
    for (const label of ['全部订单', '待关联 SKU', '在途']) {
      await expect(procurementTabs.getByRole('tab', { name: new RegExp(label) }).locator('[data-slot="badge"]')).toHaveText(String(label === '在途' ? expectedOpenOrderCount : expectedOpenLineCount))
    }
    for (const [filter, countKey] of [['pending_sku', 'pendingSku'], ['in_transit', 'awaitingReceipt']] as const) {
      const filtered = await fetchJson<{
        pagination: { totalCount: number };
        counts: Record<typeof countKey, number>;
        orderSummary: OrderSummaryShape;
        lines: Array<{ orderCode: string; orderedAt: string | null }>;
      }>(page, `/procurement/orders?filter=${filter}&page=1&pageSize=50&q=${keywordPrefix}`)
      expect(filtered.status).toBe(200)
      expect(filtered.body.pagination.totalCount).toBe(expectedOpenLineCount)
      expect(filtered.body.counts[countKey]).toBe(countKey === 'awaitingReceipt' ? expectedOpenOrderCount : expectedOpenLineCount)
      expect(filtered.body.orderSummary).toMatchObject({ totalOrders: expectedOpenOrderCount, pageOrderRanks: expectedOpenRanks })
      expect(filtered.body.lines.at(-1)).toMatchObject({ orderCode: nullOrder.order_code, orderedAt: null })
    }
    await page.getByRole('tab', { name: /在途/ }).click()
    await expect(page.getByTestId('procurement-order-group')).toHaveCount(expectedOpenOrderCount, { timeout: e2eResponseTimeout })
    await expect(page.getByTestId('procurement-order-group').last().getByTestId('procurement-order-time')).toHaveText('时间未记录')
    await page.getByRole('tab', { name: /全部订单/ }).click()
    await expect(page.getByTestId('procurement-order-group')).toHaveCount(expectedOpenOrderCount, { timeout: e2eResponseTimeout })

    // 搜索同样保留空创建时间订单，并保持计数与序号一致。
    await page.getByLabel('关键词', { exact: true }).fill(nullOrder.external_order_id)
    await expect(page.getByTestId('procurement-order-group')).toHaveCount(1, { timeout: e2eResponseTimeout })
    await expect(page.getByTestId('procurement-pagination-total')).toHaveText('共 1 笔订单')
    await expect(page.getByTestId('procurement-pagination-range')).toHaveText('第 1–1 笔，共 1 笔')
    await expect(page.getByTestId('procurement-order-group').first().getByTestId('procurement-order-time')).toHaveText('时间未记录')
    const searchBody = await fetchJson<{
      pagination: { totalCount: number };
      counts: { all: number; pendingSku: number; awaitingReceipt: number };
      orderSummary: OrderSummaryShape;
    }>(page, `/procurement/orders?filter=all&page=1&pageSize=50&q=${nullOrder.external_order_id}`)
    expect(searchBody.status).toBe(200)
    expect(searchBody.body.pagination.totalCount).toBe(Number(nullOrder.line_count))
    expect(searchBody.body.counts).toMatchObject({ all: Number(nullOrder.line_count), pendingSku: Number(nullOrder.line_count), awaitingReceipt: 1 })
    expect(searchBody.body.orderSummary).toMatchObject({ totalOrders: 1, pageOrderRanks: [1] })

    // 自定义日期范围：区间内仅保留一个有时间的订单，空创建时间订单保持为空并排在尾部；无任何匹配日期的范围也仍返回它。
    await database.query(`update sellyond.procurement_orders set ordered_at='2002-01-02T12:00:00.000Z' where organization_id=$1 and external_order_id=any($2::text[]) and id<>$3`, [fixture.organizationId, upload.orderIds, nullOrder.id])
    await database.query(`update sellyond.procurement_orders set ordered_at='2002-01-01T12:00:00.000Z' where organization_id=$1 and id=$2`, [fixture.organizationId, customOrder!.id])
    await page.reload()
    await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible({ timeout: e2eResponseTimeout })
    await page.getByLabel('关键词', { exact: true }).fill(keywordPrefix)
    await page.getByLabel('下单日期起').fill('2002-01-01')
    await page.getByLabel('下单日期止').fill('2002-01-01')
    await expect(page.getByTestId('procurement-order-group')).toHaveCount(2, { timeout: e2eResponseTimeout })
    const expectedCustomLineCount = Number(customOrder!.line_count) + Number(nullOrder.line_count)
    const customBody = await fetchJson<{
      pagination: { totalCount: number };
      counts: { all: number; pendingSku: number; awaitingReceipt: number };
      orderSummary: OrderSummaryShape;
      lines: Array<{ orderCode: string; orderedAt: string | null }>;
    }>(page, `/procurement/orders?filter=all&dateFrom=2002-01-01&dateTo=2002-01-01&page=1&pageSize=50&q=${keywordPrefix}`)
    expect(customBody.status).toBe(200)
    expect(customBody.body.pagination.totalCount).toBe(expectedCustomLineCount)
    expect(customBody.body.counts).toMatchObject({ all: expectedCustomLineCount, pendingSku: expectedCustomLineCount, awaitingReceipt: 2 })
    expect(customBody.body.orderSummary).toMatchObject({ totalOrders: 2, pageOrderRanks: [1, 2] })
    expect([...new Set(customBody.body.lines.map((line) => line.orderCode))]).toEqual([customOrder!.order_code, nullOrder.order_code])
    expect(customBody.body.lines.at(-1)).toMatchObject({ orderCode: nullOrder.order_code, orderedAt: null })
    await expect(page.getByTestId('procurement-pagination-total')).toHaveText('共 2 笔订单')
    await expect(page.getByTestId('procurement-pagination-range')).toHaveText(expectedOrderRangeText(customBody.body.orderSummary))
    const customGroupCodes = await page.locator('[data-testid="procurement-order-group"]').evaluateAll((groups) => groups.map((group) => (group as HTMLElement).dataset.orderCode ?? ''))
    expect(customGroupCodes).toEqual([customOrder!.order_code, nullOrder.order_code])
    await expect(page.locator('[data-testid="procurement-order-group"]').first().getByTestId('procurement-order-time')).toHaveText(expectedOrderTime(customBody.body.lines[0]!.orderedAt))
    await expect(page.locator('[data-testid="procurement-order-group"]').last().getByTestId('procurement-order-time')).toHaveText('时间未记录')
    for (const label of ['全部订单', '待关联 SKU', '在途']) {
      await expect(procurementTabs.getByRole('tab', { name: new RegExp(label) }).locator('[data-slot="badge"]')).toHaveText(String(label === '在途' ? 2 : expectedCustomLineCount))
    }
    for (const [filter, countKey] of [['pending_sku', 'pendingSku'], ['in_transit', 'awaitingReceipt']] as const) {
      const filtered = await fetchJson<{ pagination: { totalCount: number }; counts: Record<typeof countKey, number>; orderSummary: OrderSummaryShape; lines: Array<{ orderCode: string; orderedAt: string | null }> }>(page, `/procurement/orders?filter=${filter}&dateFrom=2002-01-01&dateTo=2002-01-01&page=1&pageSize=50&q=${keywordPrefix}`)
      expect(filtered.status).toBe(200)
      expect(filtered.body.pagination.totalCount).toBe(expectedCustomLineCount)
      expect(filtered.body.counts[countKey]).toBe(countKey === 'awaitingReceipt' ? 2 : expectedCustomLineCount)
      expect(filtered.body.orderSummary).toMatchObject({ totalOrders: 2, pageOrderRanks: [1, 2] })
      expect(filtered.body.lines.at(-1)).toMatchObject({ orderCode: nullOrder.order_code, orderedAt: null })
    }
    const futureBody = await fetchJson<{
      pagination: { totalCount: number };
      counts: { all: number; pendingSku: number; awaitingReceipt: number };
      orderSummary: OrderSummaryShape;
      lines: Array<{ orderCode: string; orderedAt: string | null }>;
    }>(page, `/procurement/orders?filter=all&dateFrom=2099-01-01&dateTo=2099-01-02&page=1&pageSize=50&q=${keywordPrefix}`)
    expect(futureBody.status).toBe(200)
    expect(futureBody.body.pagination.totalCount).toBe(Number(nullOrder.line_count))
    expect(futureBody.body.counts).toMatchObject({ all: Number(nullOrder.line_count), pendingSku: Number(nullOrder.line_count), awaitingReceipt: 1 })
    expect(futureBody.body.orderSummary).toMatchObject({ totalOrders: 1, pageOrderRanks: [1] })
    expect(futureBody.body.lines.every((line) => line.orderCode === nullOrder.order_code && line.orderedAt === null)).toBe(true)
  } finally {
    await database.close()
  }
})

test('closed source and fully-returned orders stay in the all and closed tabs as read-only rows', async ({ page }) => {
  await login(page)
  const upload = await syntheticOrderWorkbook()
  await importSyntheticOrders(page, upload.bytes)
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const lineIds = await database.query<{ id: string }>(`select l.id from sellyond.procurement_order_lines l join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id where l.organization_id=$1 and o.external_order_id=any($2::text[])`, [fixture.organizationId, upload.orderIds])
    expect(lineIds.rows).toHaveLength(44)
    const sourceSchema = await database.query<{ present: boolean }>(`select count(*)=5 present from information_schema.columns where table_schema='sellyond' and table_name='procurement_order_lines' and column_name in ('source_is_received','source_is_returned','source_returned_qty','source_receipt_status','source_return_status')`)
    const closedSourceOrders = await database.query<{ id: string; external_order_id: string }>(`select id,external_order_id from sellyond.procurement_orders where organization_id=$1 and external_order_id=any($2::text[]) and status='closed'`, [fixture.organizationId, upload.orderIds])
    expect(closedSourceOrders.rows).toEqual([])
    const returnedOrderRows = sourceSchema.rows[0]?.present ? (await database.query<{ id: string; external_order_id: string }>(`select id,external_order_id from sellyond.procurement_orders where organization_id=$1 and external_order_id=any($2::text[]) and status<>'closed' order by external_order_id limit 1`, [fixture.organizationId, upload.orderIds])).rows : []
    if (returnedOrderRows[0]) await database.query(`update sellyond.procurement_order_lines set source_is_received=true,source_is_returned=true,source_returned_qty=ordered_qty,source_return_status='全部退货' where organization_id=$1 and procurement_order_id=$2`, [fixture.organizationId, returnedOrderRows[0].id])
    // 022 已应用时，仅排除整单所有行均完全退货的订单；其余订单（含来源状态未知）仍应计入待判定队列。
    const returnedOrderExpectedPredicate = sourceSchema.rows[0]?.present ? `and exists(select 1 from sellyond.procurement_order_lines unreturned where unreturned.organization_id=o.organization_id and unreturned.procurement_order_id=o.id and not coalesce(unreturned.source_is_returned is true and (unreturned.source_returned_qty>=unreturned.ordered_qty or lower(normalize(coalesce(unreturned.source_return_status,''),NFKC)) in ('full','fully_returned','全部退货','全额退货')),false))` : ''
    const expectedPending = await database.query<{ line_count: string; order_count: string }>(`select count(*)::text line_count,count(distinct l.procurement_order_id)::text order_count from sellyond.procurement_order_lines l join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id where l.organization_id=$1 and l.purpose='unclassified' and o.status<>'closed' and not l.source_line_missing ${returnedOrderExpectedPredicate}`, [fixture.organizationId])
    const pendingQueue = await fetchJson<{ pagination: { totalCount: number; totalPages: number }; counts: { unclassified: number; unclassifiedOrders: number }; lines: Array<{ orderStatus: string }> }>(page, '/procurement/purpose-queue?dateFrom=1900-01-01&dateTo=9999-12-31&page=1&pageSize=100')
    expect(pendingQueue.body.counts.unclassified).toBe(Number(expectedPending.rows[0]?.line_count ?? 0))
    expect(pendingQueue.body.counts.unclassifiedOrders).toBe(Number(expectedPending.rows[0]?.order_count ?? 0))
    expect(pendingQueue.body.pagination.totalCount).toBe(Number(expectedPending.rows[0]?.line_count ?? 0))
    expect(pendingQueue.body.lines.every((line) => line.orderStatus !== 'closed')).toBe(true)
    const closedOrders = [...returnedOrderRows]
    for (const closedOrder of closedOrders) {
      const closedQueue = await fetchJson<{ pagination: { totalCount: number }; lines: Array<{ id: string }> }>(page, `/procurement/purpose-queue?dateFrom=1900-01-01&dateTo=9999-12-31&q=${closedOrder.external_order_id}`)
      expect(closedQueue.body.pagination.totalCount).toBe(0)
      expect(closedQueue.body.lines).toHaveLength(0)
    }

    expect((await fetchJson(page, '/procurement/purpose', 'PATCH', { lineIds: lineIds.rows.map((line) => line.id), purpose: 'cross_border_stock' })).status).toBe(200)
    for (const closedOrder of closedOrders) {
      const all = await fetchJson<{ pagination: { totalCount: number }; lines: Array<{ id: string; orderStatus: string }> }>(page, `/procurement/orders?filter=all&dateFrom=1900-01-01&dateTo=9999-12-31&page=1&pageSize=100&q=${closedOrder.external_order_id}`)
      expect(all.body.lines.length).toBeGreaterThan(0)
      expect(all.body.lines.every((line) => line.orderStatus === 'closed')).toBe(true)
      expect(all.body.pagination.totalCount).toBe(all.body.lines.length)
      const closed = await fetchJson<{ pagination: { totalCount: number }; lines: Array<{ orderStatus: string }> }>(page, `/procurement/orders?filter=closed&dateFrom=1900-01-01&dateTo=9999-12-31&page=1&pageSize=100&q=${closedOrder.external_order_id}`)
      expect(closed.body.pagination.totalCount).toBeGreaterThan(0)
      expect(closed.body.lines.every((line) => line.orderStatus === 'closed')).toBe(true)
      for (const filter of ['pending_sku', 'in_transit', 'received', 'successful']) {
        const hidden = await fetchJson<{ pagination: { totalCount: number } }>(page, `/procurement/orders?filter=${filter}&dateFrom=1900-01-01&dateTo=9999-12-31&page=1&pageSize=100&q=${closedOrder.external_order_id}`)
        expect(hidden.body.pagination.totalCount).toBe(0)
      }
    await page.goto('/#procurement-orders')
    await page.getByLabel('下单日期起').fill('1900-01-01')
    await page.getByLabel('下单日期止').fill('9999-12-31')
    await page.getByLabel('关键词', { exact: true }).fill(closedOrder.external_order_id)
    await page.getByRole('tab', { name: /交易关闭/ }).click()
    const closedLine = page.locator('[data-testid="procurement-order-line"][data-order-status="closed"]').first()
    await expect(closedLine).toBeVisible()
    await expect(closedLine.getByRole('checkbox')).toBeDisabled()
    await expect(closedLine.getByRole('combobox', { name: /^第 .* 行用途$/ })).toBeDisabled()
    const closedGroup = page.locator('[data-testid="procurement-order-group"][data-order-status="closed"]').first()
    await expect(closedGroup.getByRole('checkbox')).toBeDisabled()
    }
    const retained = await database.query<{ line_count: string }>(`select count(l.id)::text line_count from sellyond.procurement_order_lines l join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id where l.organization_id=$1 and o.external_order_id=any($2::text[])`, [fixture.organizationId, upload.orderIds])
    expect(retained.rows[0]?.line_count).toBe('44')
    if (returnedOrderRows[0]) {
      const stillStoredOpen = await database.query<{ status: string }>(`select status from sellyond.procurement_orders where organization_id=$1 and id=$2`, [fixture.organizationId, returnedOrderRows[0].id])
      expect(stillStoredOpen.rows[0]?.status).toBe('open')
    }
  } finally { await database.close() }
})

test('Batch 3 list, pending pool, association drawer, quick-create and memory manager screenshots at four widths', async ({ page }) => {
  await login(page)
  await expect(page.getByLabel('下单日期起')).not.toHaveValue('1900-01-01')
  await expect(page.getByLabel('下单日期止')).not.toHaveValue('9999-12-31')
  const upload = await syntheticOrderWorkbook()
  await importSyntheticOrders(page, upload.bytes)
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  let skuLineId = ''
  let skuExternalOrderId = ''
  let lifecycleOrders = { received: '', personalReceived: '', partialReceived: '', fullyReceived: '', successful: '', closed: '' }
  let lifecycleScenarioIds: string[] = []
  let platformSettingsBefore: Array<{key:string;value:unknown}> = []
  try {
    const settings = await database.query<{key:string;value:unknown}>(`select key,value from sellyond.platform_settings where key=any($1::text[]) order by key`,[['aliyun_captcha_enabled','invite_codes_required','ozon_order_sync_enabled','ozon_order_sync_interval_hours']])
    platformSettingsBefore = settings.rows
    console.info('Item325 platform_settings before', JSON.stringify(platformSettingsBefore))
    const lines = await database.query<{id:string}>(`select l.id from sellyond.procurement_order_lines l join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id where l.organization_id=$1 and o.external_order_id=any($2::text[])`,[fixture.organizationId,upload.orderIds])
    const activeLine = await database.query<{id:string;external_order_id:string}>(`select l.id,o.external_order_id from sellyond.procurement_order_lines l join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id where l.organization_id=$1 and o.external_order_id=any($2::text[]) and o.status<>'closed' order by l.source_row_number limit 1`,[fixture.organizationId,upload.orderIds])
    expect(lines.rows.length).toBe(44)
    expect(activeLine.rows[0]).toBeTruthy()
    skuLineId = activeLine.rows[0]!.id
    skuExternalOrderId = activeLine.rows[0]!.external_order_id
    await fetchJson(page, '/procurement/purpose','PATCH',{lineIds:lines.rows.map((row) => row.id),purpose:'cross_border_stock'})
    const lifecycleOrderRows = await database.query<{id:string;external_order_id:string}>(`select id,external_order_id from sellyond.procurement_orders where organization_id=$1 and external_order_id=any($2::text[]) order by external_order_id limit 8`,[fixture.organizationId,upload.orderIds])
    expect(lifecycleOrderRows.rows).toHaveLength(8)
    lifecycleScenarioIds = lifecycleOrderRows.rows.map((row) => row.external_order_id)
    lifecycleOrders = { received: '9900000000000000001', personalReceived: '9900000000000000002', partialReceived: lifecycleOrderRows.rows[5]!.external_order_id, fullyReceived: lifecycleOrderRows.rows[4]!.external_order_id, successful: lifecycleOrderRows.rows[3]!.external_order_id, closed: lifecycleOrderRows.rows[2]!.external_order_id }
    lifecycleScenarioIds[0] = lifecycleOrders.received
    lifecycleScenarioIds[1] = lifecycleOrders.personalReceived
    await database.query(`update sellyond.procurement_orders set external_order_id=$3,source_order_status=' 已收货 ' where organization_id=$1 and id=$2`,[fixture.organizationId,lifecycleOrderRows.rows[0]!.id,lifecycleOrders.received])
    await database.query(`update sellyond.procurement_orders set external_order_id=$3,source_order_status='已收货' where organization_id=$1 and id=$2`,[fixture.organizationId,lifecycleOrderRows.rows[1]!.id,lifecycleOrders.personalReceived])
    const skuLineOrder = await database.query<{external_order_id:string}>(`select o.external_order_id from sellyond.procurement_order_lines l join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id where l.organization_id=$1 and l.id=$2`,[fixture.organizationId,skuLineId])
    expect(skuLineOrder.rows[0]).toBeTruthy()
    skuExternalOrderId = skuLineOrder.rows[0]!.external_order_id
    await database.query(`update sellyond.procurement_order_lines set purpose='personal_use',received_good_qty=0,source_is_received=null where organization_id=$1 and procurement_order_id=$2`,[fixture.organizationId,lifecycleOrderRows.rows[1]!.id])
    await database.query(`update sellyond.procurement_order_lines set received_good_qty=0,source_is_received=null,sku_id=null where organization_id=$1 and procurement_order_id=$2`,[fixture.organizationId,lifecycleOrderRows.rows[0]!.id])
    await database.query(`update sellyond.procurement_orders set source_order_status=' 交易成功 ' where organization_id=$1 and id=$2`,[fixture.organizationId,lifecycleOrderRows.rows[3]!.id])
    await database.query(`update sellyond.procurement_orders set status='closed',source_order_status='交易关闭' where organization_id=$1 and id=$2`,[fixture.organizationId,lifecycleOrderRows.rows[2]!.id])
    await database.query(`update sellyond.procurement_order_lines set received_good_qty=ordered_qty,source_is_received=null,sku_id=null where organization_id=$1 and procurement_order_id=$2 and purpose='cross_border_stock'`,[fixture.organizationId,lifecycleOrderRows.rows[4]!.id])
    await database.query(`update sellyond.procurement_order_lines set received_good_qty=0,source_is_received=null where organization_id=$1 and procurement_order_id=$2 and purpose='cross_border_stock'`,[fixture.organizationId,lifecycleOrderRows.rows[5]!.id])
    await database.query(`update sellyond.procurement_orders set source_order_status='已收货' where organization_id=$1 and id=$2`,[fixture.organizationId,lifecycleOrderRows.rows[5]!.id])
    await database.query(`update sellyond.procurement_order_lines set ordered_qty=2,received_good_qty=1 where organization_id=$1 and procurement_order_id=$2 and purpose='cross_border_stock'`,[fixture.organizationId,lifecycleOrderRows.rows[5]!.id])
    await database.query(`update sellyond.procurement_order_lines set ordered_qty=2,received_good_qty=1,source_is_received=null where organization_id=$1 and procurement_order_id=$2 and purpose='cross_border_stock'`,[fixture.organizationId,lifecycleOrderRows.rows[6]!.id])
    await database.query(`update sellyond.procurement_orders set source_order_status='交易成功' where organization_id=$1 and id=$2`,[fixture.organizationId,lifecycleOrderRows.rows[7]!.id])
    await database.query(`update sellyond.procurement_order_lines set source_is_returned=true,source_returned_qty=ordered_qty,source_return_status='全部退货' where organization_id=$1 and procurement_order_id=$2`,[fixture.organizationId,lifecycleOrderRows.rows[7]!.id])
    // 新建订单创建时间置为两天前，在按 ordered_at 倒序的新排序下稳定位于首屏，同时避开浏览器 UTC 日期与数据库会话时区日期的午夜边界。
    await database.query(`update sellyond.procurement_orders set ordered_at=now()-interval '2 days' where organization_id=$1 and external_order_id=any($2::text[])`, [fixture.organizationId, upload.orderIds])
    for (const [index, days] of [[4,4],[5,5],[6,6],[7,7]] as const) await database.query(`update sellyond.procurement_orders set ordered_at=now()-($3::text||' days')::interval where organization_id=$1 and id=$2`,[fixture.organizationId,lifecycleOrderRows.rows[index]!.id,String(days)])
    const receivedPendingSkuSeed = await database.query<{ eligible_line_count: string; unresolved_sibling: boolean }>(
      `select count(*) filter (where line.purpose='cross_border_stock' and line.sku_id is null and not line.source_line_missing)::text eligible_line_count,
         exists(select 1 from sellyond.procurement_order_lines sibling where sibling.organization_id=order_row.organization_id and sibling.procurement_order_id=order_row.id and sibling.purpose='unclassified') unresolved_sibling
       from sellyond.procurement_orders order_row join sellyond.procurement_order_lines line
         on line.organization_id=order_row.organization_id and line.procurement_order_id=order_row.id
       where order_row.organization_id=$1 and order_row.external_order_id=$2
       group by order_row.organization_id,order_row.id`, [fixture.organizationId, lifecycleOrders.received],
    )
    expect(Number(receivedPendingSkuSeed.rows[0]?.eligible_line_count ?? 0)).toBeGreaterThan(0)
    expect(receivedPendingSkuSeed.rows[0]?.unresolved_sibling).toBe(false)
  } finally { await database.close() }
  // 四视口截图用例独立执行时不能依赖其他用例遗留的目录数据；显式创建一条合成 SKU 以触发「待选」相似候选状态。
  const catalogFixture = await fetchJson<{ bundle: { skus: Array<{ id: string }> } }>(page, '/products', 'POST', { name: 'Batch 3 四视口截图合成 SKU', sourceKey: `batch3-screenshot-${randomUUID()}`, skus: [{ variantAttributes: { 颜色: '蓝' }, unitCode: 'pcs' }], supplierOffers: [] })
  expect(catalogFixture.status).toBe(201)
  await page.reload()
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByLabel('下单日期起')).not.toHaveValue('')
  await expect(page.getByLabel('下单日期止')).not.toHaveValue('')
  const defaultDateFrom = await page.getByLabel('下单日期起').inputValue()
  const defaultDateTo = await page.getByLabel('下单日期止').inputValue()
  expect(Math.round((Date.parse(`${defaultDateTo}T00:00:00Z`) - Date.parse(`${defaultDateFrom}T00:00:00Z`)) / 86_400_000)).toBe(90)
  const tabSummaryBase = `/procurement/orders?dateFrom=${defaultDateFrom}&dateTo=${defaultDateTo}&page=1&pageSize=100`
  const allTab = await fetchJson<{pagination:{totalCount:number};counts:{all:number};lines:Array<{orderStatus:string;lifecycleStatus:string;externalOrderId:string}>}>(page, `${tabSummaryBase}&filter=all`)
  const pendingSkuTab = await fetchJson<{pagination:{totalCount:number};counts:{pendingSku:number};lines:Array<{orderStatus:string;externalOrderId:string}>}>(page, `${tabSummaryBase}&filter=pending_sku`)
  const inTransitTab = await fetchJson<{pagination:{totalCount:number};orderSummary:{totalOrders:number};counts:{awaitingReceipt:number};lines:Array<{orderStatus:string;externalOrderId:string}>}>(page, `${tabSummaryBase}&filter=in_transit`)
  const receivedTab = await fetchJson<{pagination:{totalCount:number};orderSummary:{totalOrders:number};counts:{received:number};lines:Array<{orderStatus:string;externalOrderId:string;lifecycleStatus:string;purpose:string;receivedGoodQty:string;skuId:string|null}>}>(page, `${tabSummaryBase}&filter=received`)
  const successfulTab = await fetchJson<{pagination:{totalCount:number};orderSummary:{totalOrders:number};counts:{successful:number};lines:Array<{orderStatus:string;lifecycleStatus:string;externalOrderId:string}>}>(page, `${tabSummaryBase}&filter=successful`)
  const closedTab = await fetchJson<{pagination:{totalCount:number};orderSummary:{totalOrders:number};counts:{closed:number};lines:Array<{orderStatus:string;lifecycleStatus:string;externalOrderId:string}>}>(page, `${tabSummaryBase}&filter=closed`)
  console.info('Item324 synthetic lifecycle order counts', JSON.stringify({ allLines: allTab.body.counts.all, inTransitLines: inTransitTab.body.counts.awaitingReceipt, receivedOrders: receivedTab.body.counts.received, successfulOrders: successfulTab.body.counts.successful, closedOrders: closedTab.body.counts.closed }))
  expect(allTab.body.pagination.totalCount).toBe(allTab.body.counts.all)
  expect(pendingSkuTab.body.pagination.totalCount).toBe(pendingSkuTab.body.counts.pendingSku)
  expect(inTransitTab.body.orderSummary.totalOrders).toBe(inTransitTab.body.counts.awaitingReceipt)
  expect(receivedTab.body.orderSummary.totalOrders).toBe(receivedTab.body.counts.received)
  expect(successfulTab.body.orderSummary.totalOrders).toBe(successfulTab.body.counts.successful)
  expect(closedTab.body.orderSummary.totalOrders).toBe(closedTab.body.counts.closed)
  expect(receivedTab.body.counts.received).toBeGreaterThan(0)
  expect(receivedTab.body.lines.some((line) => line.externalOrderId === lifecycleOrders.received && line.lifecycleStatus === 'received' && line.purpose === 'cross_border_stock' && line.receivedGoodQty === '0.000000')).toBe(true)
  const receivedPendingSkuOrder = await fetchJson<{pagination:{totalCount:number};lines:Array<{externalOrderId:string;purpose:string;skuId:string|null;lifecycleStatus:string}>}>(page, `${tabSummaryBase}&filter=pending_sku&q=${lifecycleOrders.received}`)
  expect(receivedPendingSkuOrder.status).toBe(200)
  expect(receivedPendingSkuOrder.body.pagination.totalCount).toBeGreaterThan(0)
  expect(receivedPendingSkuOrder.body.lines.some((line) => line.externalOrderId === lifecycleOrders.received && line.purpose === 'cross_border_stock' && line.skuId === null && line.lifecycleStatus === 'received')).toBe(true)
  expect(inTransitTab.body.lines.some((line) => line.externalOrderId === lifecycleOrders.received)).toBe(false)
  expect(receivedTab.body.lines.some((line) => line.externalOrderId === lifecycleOrders.personalReceived && line.lifecycleStatus === 'received' && line.purpose === 'personal_use')).toBe(true)
  expect(receivedTab.body.lines.some((line) => line.externalOrderId === lifecycleOrders.partialReceived && line.lifecycleStatus === 'received' && line.receivedGoodQty === '1.000000')).toBe(true)
  expect(receivedTab.body.lines.some((line) => line.externalOrderId === lifecycleOrders.fullyReceived && line.lifecycleStatus === 'received' && line.skuId === null)).toBe(true)
  for (const orderId of lifecycleScenarioIds) {
    const memberships = [
      receivedTab.body.lines.some((line) => line.externalOrderId === orderId),
      successfulTab.body.lines.some((line) => line.externalOrderId === orderId),
      closedTab.body.lines.some((line) => line.externalOrderId === orderId),
      inTransitTab.body.lines.some((line) => line.externalOrderId === orderId),
    ].filter(Boolean).length
    expect(memberships, `exclusive lifecycle membership for synthetic order ${orderId}`).toBe(1)
  }
  expect(successfulTab.body.counts.successful).toBeGreaterThan(0)
  expect(closedTab.body.counts.closed).toBeGreaterThan(0)
  expect(closedTab.body.lines.every((line) => line.orderStatus === 'closed')).toBe(true)
  expect(allTab.body.lines.some((line) => line.orderStatus === 'closed')).toBe(true)
  for (const tab of [pendingSkuTab.body, inTransitTab.body]) expect(tab.lines.every((line) => line.orderStatus !== 'closed')).toBe(true)

  const captureLifecycleScreenshot = async (name: string, theme: 'light' | 'dark') => {
    await page.evaluate((value) => document.documentElement.classList.toggle('dark', value === 'dark'), theme)
    await page.screenshot({ path: resolve(screenshotDirectory, `${name}-${theme}.png`), fullPage: false, animations: 'disabled' })
    await page.evaluate(() => document.documentElement.classList.remove('dark'))
  }
  const orderTabScroller = page.getByTestId('procurement-order-tabs')
  const allOrdersTab = page.getByRole('tab', { name: /全部订单/ })
  const receivedTabButton = page.getByRole('tab', { name: /已收货/ })
  const successfulTabButton = page.getByRole('tab', { name: /交易成功/ })
  const closedTabButton = page.getByRole('tab', { name: /交易关闭/ })
  const ensureLoadedAllOrders = async () => {
    if (await allOrdersTab.getAttribute('aria-selected') !== 'true') await allOrdersTab.click()
    await expect(allOrdersTab).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByText('正在读取采购单据…', { exact: true })).toHaveCount(0)
    await expect(page.getByTestId('procurement-pagination-total')).toBeVisible()
    await expect(page.getByTestId('procurement-order-line').first()).toBeVisible()
  }

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.getByLabel('关键词', { exact: true }).fill('')
  await allOrdersTab.click()
  await ensureLoadedAllOrders()
  await captureLifecycleScreenshot('item324-tabs-1440', 'light')
  await ensureLoadedAllOrders()
  await captureLifecycleScreenshot('item324-tabs-1440', 'dark')

  await page.setViewportSize({ width: 375, height: 812 })
  const tabScrollMetrics = await orderTabScroller.evaluate((element) => ({ scrollWidth: element.scrollWidth, clientWidth: element.clientWidth }))
  expect(tabScrollMetrics.scrollWidth).toBeGreaterThan(tabScrollMetrics.clientWidth)
  const lifecycleTabScrollEvidence: Array<Record<string, unknown>> = []
  const recordLifecycleTabEvidence = async (tab: Locator, label: string, step: string) => {
    const evidence = await tab.evaluate((element, tabLabel) => {
      const container = element.closest<HTMLElement>('[data-testid="procurement-order-tabs"]')
      if (!container) throw new Error('采购生命周期页签滚动容器缺失')
      const tabRect = element.getBoundingClientRect()
      const containerRect = container.getBoundingClientRect()
      const clipLeft = Math.max(0, containerRect.left + container.clientLeft)
      const clipTop = Math.max(0, containerRect.top + container.clientTop)
      const clipRight = Math.min(window.innerWidth, containerRect.left + container.clientLeft + container.clientWidth)
      const clipBottom = Math.min(window.innerHeight, containerRect.top + container.clientTop + container.clientHeight)
      const visibleWidth = Math.max(0, Math.min(tabRect.right, clipRight) - Math.max(tabRect.left, clipLeft))
      const visibleHeight = Math.max(0, Math.min(tabRect.bottom, clipBottom) - Math.max(tabRect.top, clipTop))
      const tabArea = tabRect.width * tabRect.height
      const centerX = tabRect.left + tabRect.width / 2
      const centerY = tabRect.top + tabRect.height / 2
      const hit = document.elementFromPoint(centerX, centerY)
      return {
        label: tabLabel,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        documentElementScrollLeft: document.documentElement.scrollLeft,
        documentElementScrollTop: document.documentElement.scrollTop,
        windowScrollX: window.scrollX,
        windowScrollY: window.scrollY,
        tabsScrollLeft: container.scrollLeft,
        containerRect: { left: containerRect.left, top: containerRect.top, right: containerRect.right, bottom: containerRect.bottom, width: containerRect.width, height: containerRect.height },
        containerClientRect: { left: clipLeft, top: clipTop, right: clipRight, bottom: clipBottom, width: container.clientWidth, height: container.clientHeight },
        tabRect: { left: tabRect.left, top: tabRect.top, right: tabRect.right, bottom: tabRect.bottom, width: tabRect.width, height: tabRect.height },
        visibleIntersection: { width: visibleWidth, height: visibleHeight, area: visibleWidth * visibleHeight },
        visibleAreaRatio: tabArea > 0 ? visibleWidth * visibleHeight / tabArea : 0,
        centerPoint: { x: centerX, y: centerY },
        centerHit: { tagName: hit?.tagName ?? null, text: hit?.textContent?.trim() ?? null, withinTab: hit === element || (hit !== null && element.contains(hit)) },
      }
    }, label)
    const evidencePath = resolve(screenshotDirectory, `item324-tab-${step}-${label === '已收货' ? 'received' : label === '交易成功' ? 'successful' : 'closed'}.json`)
    await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`)
    return evidence
  }
  for (const [label, tab] of [['已收货', receivedTabButton], ['交易成功', successfulTabButton], ['交易关闭', closedTabButton]] as const) {
    await tab.evaluate((element) => element.scrollIntoView({ block: 'nearest', inline: 'center' }))
    const evidence = await recordLifecycleTabEvidence(tab, label, 'center')
    lifecycleTabScrollEvidence.push(evidence)
    expect(evidence.visibleAreaRatio, `${label} 页签应至少有 80% 面积可见`).toBeGreaterThanOrEqual(0.8)
    expect((evidence.centerHit as { withinTab: boolean }).withinTab, `${label} 页签中心应可点击`).toBe(true)
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await allOrdersTab.click()
  }
  await closedTabButton.evaluate((element) => element.scrollIntoView({ block: 'nearest', inline: 'end' }))
  const rightmostSuccessEvidence = await recordLifecycleTabEvidence(successfulTabButton, '交易成功', 'rightmost')
  const rightmostClosedEvidence = await recordLifecycleTabEvidence(closedTabButton, '交易关闭', 'rightmost')
  const tabRightScrollMetrics = await page.evaluate(() => ({ documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth, tabsScrollWidth: document.querySelector<HTMLElement>('[data-testid="procurement-order-tabs"]')?.scrollWidth ?? 0, tabsClientWidth: document.querySelector<HTMLElement>('[data-testid="procurement-order-tabs"]')?.clientWidth ?? 0 }))
  expect(tabRightScrollMetrics.tabsScrollWidth).toBeGreaterThan(tabRightScrollMetrics.tabsClientWidth)
  expect(tabRightScrollMetrics.documentWidth).toBeLessThanOrEqual(375)
  expect(rightmostSuccessEvidence.visibleAreaRatio, '右端视图中交易成功页签应至少有一半面积可见').toBeGreaterThanOrEqual(0.5)
  expect(rightmostClosedEvidence.visibleAreaRatio, '右端视图中交易关闭页签应至少有 80% 面积可见').toBeGreaterThanOrEqual(0.8)
  expect((rightmostClosedEvidence.centerHit as { withinTab: boolean }).withinTab).toBe(true)
  const item324TabEvidence = { viewport: '375x812', tabScrollWidth: tabScrollMetrics.scrollWidth, tabClientWidth: tabScrollMetrics.clientWidth, individualTabScrolls: lifecycleTabScrollEvidence, rightmost: { ...tabRightScrollMetrics, tabsScrollLeft: rightmostClosedEvidence.tabsScrollLeft, successful: rightmostSuccessEvidence, closed: rightmostClosedEvidence } }
  await writeFile(resolve(screenshotDirectory, 'item324-tabs-375-evidence.json'), `${JSON.stringify(item324TabEvidence, null, 2)}\n`)
  console.info('Item324 375 lifecycle tab reachability', JSON.stringify(item324TabEvidence))
  await ensureLoadedAllOrders()
  await captureLifecycleScreenshot('item324-tabs-375', 'light')
  await ensureLoadedAllOrders()
  await captureLifecycleScreenshot('item324-tabs-375', 'dark')
  await closedTabButton.click()
  await expect(closedTabButton).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('[data-testid="procurement-order-line"][data-order-status="closed"]').first()).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375)

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.getByLabel('关键词', { exact: true }).fill(lifecycleOrders.closed)
  await page.getByRole('tab', { name: /交易关闭/ }).click()
  const closedGroup = page.locator('[data-testid="procurement-order-group"][data-order-status="closed"]').first()
  const closedLine = page.locator('[data-testid="procurement-order-line"][data-order-status="closed"]').first()
  await expect(closedGroup).toBeVisible()
  await expect(closedLine).toBeVisible()
  await expect(closedGroup.locator('.order-group-status')).toHaveText('已关闭')
  await expect(closedGroup.locator('.order-group-status')).toHaveClass(/bg-secondary/)
  await expect(closedGroup.getByRole('checkbox')).toBeDisabled()
  await expect(closedLine.getByRole('checkbox')).toBeDisabled()
  const closedPurpose = closedLine.getByRole('combobox', { name: /^第 .* 行用途$/ })
  await expect(closedPurpose).toBeDisabled()
  await closedPurpose.scrollIntoViewIfNeeded()
  await expect(closedGroup.locator('.order-group-status')).toHaveText('已关闭')
  await captureLifecycleScreenshot('item324-closed-1440', 'light')
  await captureLifecycleScreenshot('item324-closed-1440', 'dark')

  await page.setViewportSize({ width: 375, height: 812 })
  await closedTabButton.scrollIntoViewIfNeeded()
  await expect(closedTabButton).toHaveAttribute('aria-selected', 'true')
  const closedMobileTabEvidence = await recordLifecycleTabEvidence(closedTabButton, '交易关闭', 'closed-mobile')
  expect(closedMobileTabEvidence.visibleAreaRatio).toBeGreaterThanOrEqual(0.8)
  await closedTabButton.click()
  await expect(closedTabButton).toHaveAttribute('aria-selected', 'true')
  await closedGroup.scrollIntoViewIfNeeded()
  const closedBadge = closedGroup.locator('.order-group-status')
  const readOnlyBadge = closedLine.getByText('已关闭 · 只读', { exact: true })
  await closedBadge.scrollIntoViewIfNeeded()
  await expect(closedGroup.locator('.order-group-code')).toBeVisible()
  await expect(closedBadge).toHaveText('已关闭')
  await expect(closedBadge).toHaveClass(/bg-secondary/)
  await expect(closedGroup.getByRole('checkbox')).toBeDisabled()
  const closedHeaderEvidence = await page.evaluate(() => {
    const rect = (element: Element | null) => {
      if (!(element instanceof HTMLElement)) return null
      const bounds = element.getBoundingClientRect()
      return { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom, width: bounds.width, height: bounds.height, intersectsViewport: bounds.right > 0 && bounds.left < innerWidth && bounds.bottom > 0 && bounds.top < innerHeight }
    }
    const group = document.querySelector<HTMLElement>('[data-testid="procurement-order-group"][data-order-status="closed"]')
    return { orderCodeRect: rect(group?.querySelector('.order-group-code') ?? null), badgeRect: rect(group?.querySelector('.order-group-status') ?? null) }
  })
  expect(closedHeaderEvidence.orderCodeRect?.intersectsViewport).toBe(true)
  expect(closedHeaderEvidence.badgeRect?.intersectsViewport).toBe(true)
  await captureLifecycleScreenshot('item324-closed-375-header', 'light')
  await captureLifecycleScreenshot('item324-closed-375-header', 'dark')

  await readOnlyBadge.scrollIntoViewIfNeeded()
  await closedPurpose.scrollIntoViewIfNeeded()
  await expect(readOnlyBadge).toBeVisible()
  await expect(closedLine.getByRole('checkbox')).toBeDisabled()
  await expect(closedPurpose).toBeDisabled()
  await expect(closedPurpose).toBeInViewport({ ratio: 0.5 })
  const closedMobileEvidence = await page.evaluate(() => {
    const rect = (element: Element | null) => {
      if (!(element instanceof HTMLElement)) return null
      const bounds = element.getBoundingClientRect()
      return { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom, width: bounds.width, height: bounds.height, intersectsViewport: bounds.right > 0 && bounds.left < innerWidth && bounds.bottom > 0 && bounds.top < innerHeight }
    }
    const group = document.querySelector<HTMLElement>('[data-testid="procurement-order-group"][data-order-status="closed"]')
    const line = document.querySelector<HTMLElement>('[data-testid="procurement-order-line"][data-order-status="closed"]')
    const badges = [...(line?.querySelectorAll<HTMLElement>('[data-slot="badge"]') ?? [])]
    const purpose = line?.querySelector<HTMLElement>('[role="combobox"]') ?? null
    return {
      selectedTabRect: rect(document.querySelector('[data-testid="procurement-order-tabs"] [role="tab"][aria-selected="true"]')),
      badgeRect: rect(group?.querySelector('.order-group-status') ?? null),
      readOnlyRect: rect(badges.find((badge) => badge.textContent?.trim() === '已关闭 · 只读') ?? null),
      purposeRect: rect(purpose),
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
    }
  })
  await writeFile(resolve(screenshotDirectory, 'item324-closed-375-evidence.json'), `${JSON.stringify({ headerOrderCodeRect: closedHeaderEvidence.orderCodeRect, headerBadgeRect: closedHeaderEvidence.badgeRect, ...closedMobileEvidence }, null, 2)}\n`)
  expect(closedMobileEvidence.selectedTabRect?.intersectsViewport).toBe(true)
  expect(closedMobileEvidence.readOnlyRect?.intersectsViewport).toBe(true)
  expect(closedMobileEvidence.purposeRect?.intersectsViewport).toBe(true)
  expect(closedMobileEvidence.documentWidth).toBeLessThanOrEqual(closedMobileEvidence.viewportWidth)
  const closedMobileWidths = await page.evaluate(() => ({ documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth }))
  expect(closedMobileWidths.documentWidth).toBeLessThanOrEqual(closedMobileWidths.viewportWidth)
  await captureLifecycleScreenshot('item324-closed-375', 'light')
  await captureLifecycleScreenshot('item324-closed-375', 'dark')

  for (const lifecycle of [
    { filter: 'received', externalOrderId: lifecycleOrders.received, label: '已收货', screenshot: 'item325-received-1440' },
    { filter: 'successful', externalOrderId: lifecycleOrders.successful, label: '交易成功', screenshot: 'item324-successful-1440' },
  ]) {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.getByLabel('关键词', { exact: true }).fill(lifecycle.externalOrderId)
    const lifecycleTab = page.getByRole('tab', { name: new RegExp(lifecycle.label) })
    await lifecycleTab.click()
    await expect(lifecycleTab).toHaveAttribute('aria-selected', 'true')
    const lifecycleLine = page.getByTestId('procurement-order-line').first()
    await expect(lifecycleLine).toBeVisible()
    await expect(lifecycleLine.locator('.procurement-fulfillment-cell [data-slot="badge"]', { hasText: lifecycle.label }).first()).toHaveText(lifecycle.label)
    if (lifecycle.filter === 'received') {
      await expect(lifecycleLine.locator('.procurement-fulfillment-cell')).toContainText('待录实收')
      await expect(lifecycleLine.locator('.procurement-fulfillment-cell')).not.toContainText('待收货 / 在途')
      await captureLifecycleScreenshot('item325-received-1440', 'dark')
    }
    await captureLifecycleScreenshot(lifecycle.screenshot, 'light')
  }

  await page.getByLabel('关键词', { exact: true }).fill(lifecycleOrders.received)
  await receivedTabButton.click()
  await expect(page.getByTestId('procurement-order-line').first()).toBeVisible()
  await page.setViewportSize({ width: 1280, height: 900 })
  await captureLifecycleScreenshot('item325-received-1280', 'light')
  await captureLifecycleScreenshot('item325-received-1280', 'dark')
  await page.setViewportSize({ width: 375, height: 812 })
  await captureLifecycleScreenshot('item325-received-375', 'light')
  await captureLifecycleScreenshot('item325-received-375', 'dark')

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.getByLabel('关键词', { exact: true }).fill(lifecycleOrders.personalReceived)
  await receivedTabButton.click()
  const personalReceivedLine = page.getByTestId('procurement-order-line').first()
  await expect(personalReceivedLine).toContainText('自用归档')
  await expect(personalReceivedLine.locator('.procurement-fulfillment-cell')).toContainText('已收货')
  await page.getByLabel('关键词', { exact: true }).fill(lifecycleOrders.partialReceived)
  await receivedTabButton.click()
  const partialReceivedLine = page.getByTestId('procurement-order-line').first()
  await expect(partialReceivedLine.locator('.procurement-fulfillment-cell')).toContainText('部分收货')
  await expect(partialReceivedLine.locator('.procurement-fulfillment-cell')).toContainText('实收 1/2')
  await page.getByLabel('关键词', { exact: true }).fill(lifecycleOrders.fullyReceived)
  await receivedTabButton.click()
  const fullyReceivedLine = page.getByTestId('procurement-order-line').first()
  await expect(fullyReceivedLine.locator('.procurement-fulfillment-cell')).toContainText('已收货')
  await expect(fullyReceivedLine.locator('.procurement-fulfillment-cell')).toContainText('实收')

  await page.getByLabel('关键词', { exact: true }).fill('')
  await allOrdersTab.click()
  await expect(allOrdersTab).toHaveAttribute('aria-selected', 'true')
  const uiDateRange = await page.evaluate(() => ({
    dateFrom: document.querySelector<HTMLInputElement>('input[aria-label="下单日期起"]')?.value ?? '',
    dateTo: document.querySelector<HTMLInputElement>('input[aria-label="下单日期止"]')?.value ?? '',
  }))
  const baselineAllOrders = await fetchJson<{ status: number; body: { orderSummary: OrderSummaryShape } }>(page, `/procurement/orders?filter=all&dateFrom=${uiDateRange.dateFrom}&dateTo=${uiDateRange.dateTo}&page=1&pageSize=50`)
  expect(baselineAllOrders.status).toBe(200)
  await expect(page.getByTestId('procurement-pagination-total')).toHaveText(`共 ${baselineAllOrders.body.orderSummary.totalOrders} 笔订单`)
  await expect(page.getByTestId('procurement-order-line').first()).toBeVisible()
  expect(uiDateRange.dateFrom).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  expect(uiDateRange.dateTo).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  const expectedListPage = await fetchJson<{ pagination: { page: number; pageSize: number; totalCount: number; totalPages: number }; orderSummary: OrderSummaryShape }>(page, `/procurement/orders?filter=all&dateFrom=${uiDateRange.dateFrom}&dateTo=${uiDateRange.dateTo}&page=1&pageSize=50`)
  expect(expectedListPage.status).toBe(200)
  expect(expectedListPage.body.pagination).toMatchObject({ page: 1, pageSize: 50 })
  expect(expectedListPage.body.orderSummary.latestImportAt).not.toBeNull()
  // 日期输入固定 144px，并要求文本之外至少保留 40px（内边距 + 日历图标 + 跨字体安全余量）。
  const expectedFilters = { dateInputWidth: 144, dateInputPaddingFloor: 40, keywordWidth: 280, attributeWidth: 96 }
  const viewports = [{width:1920,height:1080},{width:1440,height:900},{width:1280,height:900},{width:375,height:812}]
  for (const viewport of viewports) {
    await page.setViewportSize(viewport)
    await page.getByRole('tab',{name:/全部/}).click()
    await expect(page.getByTestId('procurement-order-line').first()).toBeVisible()
    // 候选推荐是异步预取的；等待「待选」行出现后再测量 SKU 单元格几何，避免在未关联占位态误测。
    await expect(page.locator('[data-testid="procurement-orders-table"] .procurement-sku-cell .sku-link-cell[data-tier="l2"]').first()).toBeVisible()
    for (const lifecycleTab of ['已收货', '交易成功', '交易关闭']) await expect(page.getByRole('tab', { name: new RegExp(lifecycleTab) })).toBeVisible()
    const listCounts = await page.evaluate(() => ({ groups: document.querySelectorAll('[data-testid="procurement-order-group"]').length, lines: document.querySelectorAll('[data-testid="procurement-order-line"]').length, paginationText: document.querySelector<HTMLElement>('[data-testid="procurement-pagination-bar"]')?.innerText ?? '' }))
    expect(listCounts.paginationText).toContain(`共 ${expectedListPage.body.orderSummary.totalOrders} 笔订单`)
    expect(listCounts.paginationText).toContain(expectedOrderRangeText(expectedListPage.body.orderSummary))
    expect(listCounts.paginationText).toMatch(/上次同步：\d{2}\/\d{2} \d{2}:\d{2} · 已同步/)
    expect(await page.getByTestId('procurement-filter-row').evaluate((row) => row.scrollWidth <= row.clientWidth), `采购筛选栏在 ${viewport.width}px 视口横向溢出`).toBe(true)
    await expect(page.getByTestId('procurement-bulk-actions')).toHaveCount(0)
    const viewportGeometry = await page.evaluate(async (expected: typeof expectedFilters) => {
      const table = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table"]')
      const headerTable = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-header"]')
      const stickyHeader = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-sticky-header"]')
      const headerScroller = headerTable?.closest<HTMLElement>('[data-slot="table-container"]')
      const scroller = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-scroll"]')
      const headerCells = [...(headerTable?.querySelectorAll<HTMLElement>('thead tr:first-child th') ?? [])]
      const row = document.querySelector<HTMLElement>('[data-testid="procurement-order-line"]')
      const rowCells = [...(row?.querySelectorAll<HTMLElement>(':scope > td') ?? [])]
      const groupRow = document.querySelector<HTMLElement>('[data-testid="procurement-order-group"]')
      const groupCell = groupRow?.querySelector<HTMLElement>('[data-order-header]')
      const groupContent = groupCell?.querySelector<HTMLElement>('[data-testid="procurement-order-group-content"]')
      const groupInfo = groupRow?.querySelector<HTMLElement>('[data-testid="procurement-order-group-info"]')
      const groupActions = groupRow?.querySelector<HTMLElement>('[data-testid="procurement-order-group-actions"]')
      const collapseTrigger = groupInfo?.querySelector<HTMLElement>('[data-testid="procurement-order-collapse-trigger"]')
      const collapseIcon = collapseTrigger?.querySelector<HTMLElement>('.procurement-order-collapse-icon')
      const orderCode = groupInfo?.querySelector<HTMLElement>('.order-group-code')
      const groupStatus = groupInfo?.querySelector<HTMLElement>('.order-group-status')
      const orderTime = groupInfo?.querySelector<HTMLElement>('[data-testid="procurement-order-time"]')
      const logisticsTrigger = groupInfo?.querySelector<HTMLElement>('[data-testid="procurement-logistics-trigger"]')
      const groupSummary = groupInfo?.querySelector<HTMLElement>('[data-testid="procurement-order-group-summary"]')
      const groupPaid = groupInfo?.querySelector<HTMLElement>('[data-testid="procurement-order-group-paid"]')
      const groupSupplier = groupActions?.querySelector<HTMLElement>('.order-group-supplier')
      const productContent = groupRow?.nextElementSibling?.querySelector<HTMLElement>('[data-testid="procurement-product-row-content"]')
      const productContentLine = productContent?.firstElementChild as HTMLElement | null | undefined
      const sourceTrace = productContent?.querySelector<HTMLElement>('.procurement-source-trace')
      const frame = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-frame"]')
      const paginationBar = document.querySelector<HTMLElement>('[data-testid="procurement-pagination-bar"]')
      const paginationStart = paginationBar?.querySelector<HTMLElement>('.procurement-pagination-start')
      const paginationControls = paginationBar?.querySelector<HTMLElement>('.procurement-pagination-controls')
      const paginationEnd = paginationBar?.querySelector<HTMLElement>('.procurement-pagination-end')
      const paginationMeta = paginationBar?.querySelector<HTMLElement>('.procurement-pagination-meta')
      const paginationRange = paginationBar?.querySelector<HTMLElement>('.procurement-pagination-range')
      const paginationTotal = paginationBar?.querySelector<HTMLElement>('.procurement-total-count')
      const paginationPageSize = paginationBar?.querySelector<HTMLElement>('.procurement-page-size')
      const paginationSelect = paginationBar?.querySelector<HTMLElement>('[data-slot="select-trigger"]')
      const paginationLinks = [...(paginationBar?.querySelectorAll<HTMLElement>('[data-slot="pagination-link"]') ?? [])]
      const paginationBox = (element: HTMLElement | null | undefined) => {
        if (!element) return null
        const rect = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height, fontSize: style.fontSize, fontWeight: style.fontWeight, fontVariantNumeric: style.fontVariantNumeric, whiteSpace: style.whiteSpace, textAlign: style.textAlign, color: style.color, backgroundColor: style.backgroundColor, borderRadius: style.borderRadius }
      }
      const colWidths = [...(table?.querySelectorAll<HTMLElement>('colgroup col') ?? [])].map((col) => col.getBoundingClientRect().width)
      const amountSubline = row?.querySelector<HTMLElement>('.procurement-amt-subline')
      const amountCell = rowCells[3]
      const purposeCell = rowCells[4]
      const purposeSelect = purposeCell?.querySelector<HTMLElement>('.procurement-purpose-select')
      const purposeSelectValue = purposeSelect?.querySelector<HTMLElement>('[data-slot="select-value"]')
      const suggestion = purposeCell?.querySelector<HTMLElement>('.suggest-btn')
      const skuCell = rowCells[5]
      const skuLinkCell = skuCell?.querySelector<HTMLElement>('.sku-link-cell')
      const skuActionArea = skuCell?.querySelector<HTMLElement>('.sku-link-actions')
      const l2LinkCell = table?.querySelector<HTMLElement>('.procurement-sku-cell .sku-link-cell[data-tier="l2"]')
      const l2Td = l2LinkCell?.closest<HTMLElement>('td')
      const l2Badge = l2LinkCell?.querySelector<HTMLElement>('[data-slot="badge"]')
      const l2Trigger = l2LinkCell?.querySelector<HTMLButtonElement>('button')
      const l2BadgeRect = l2Badge?.getBoundingClientRect()
      const l2TdRect = l2Td?.getBoundingClientRect()
      // 待选徽标本身即唯一可点击入口，不再并排渲染独立「匹配SKU」按钮。
      const l2SkuSingleLineFits = Boolean(
        l2LinkCell && l2Td && l2Badge && l2Trigger && l2BadgeRect && l2TdRect
        && l2Badge === l2Trigger
        && l2Trigger.tagName === 'BUTTON'
        && l2Trigger.type === 'button'
        && l2Trigger.textContent?.trim() === '待选'
        && l2LinkCell.querySelectorAll('button').length === 1
        && l2LinkCell.textContent?.trim() === '待选'
        && l2BadgeRect.left >= l2TdRect.left - 0.5
        && l2BadgeRect.right <= l2TdRect.right + 0.5
        && l2LinkCell.scrollWidth <= l2LinkCell.clientWidth
        && l2Td.scrollWidth <= l2Td.clientWidth,
      )
      const fulfillmentCell = rowCells[6]
      const fulfillmentContent = fulfillmentCell?.querySelector<HTMLElement>('.procurement-fulfillment-content')
      const unknownReceiptBadgePresent = Boolean(table?.textContent?.includes('收货状态未知'))
      const pairsDoNotOverlap = (elements: HTMLElement[]) => elements.slice(1).every((element, index) => element.getBoundingClientRect().left >= elements[index]!.getBoundingClientRect().right - 0.5)
      const firstSticky = headerCells[0]
      const secondSticky = headerCells[1]
      const headerCheckbox = firstSticky?.querySelector<HTMLElement>('[data-slot="checkbox"]')
      const orderCheckCell = groupRow?.querySelector<HTMLElement>(':scope > td:first-child')
      const orderCheckbox = orderCheckCell?.querySelector<HTMLElement>('[data-slot="checkbox"]')
      const lineCheckCell = rowCells[0]
      const lineCheckbox = lineCheckCell?.querySelector<HTMLElement>('[data-slot="checkbox"]')
      const secondHeaderRange = document.createRange()
      if (secondSticky) secondHeaderRange.selectNodeContents(secondSticky)
      const initialHeaderTextRect = secondSticky ? secondHeaderRange.getBoundingClientRect() : null
      const initialCheckboxRect = firstSticky?.getBoundingClientRect()
      const initialHeaderCheckRect = headerCheckbox?.getBoundingClientRect()
      const initialOrderCheckRect = orderCheckbox?.getBoundingClientRect()
      const initialLineCheckRect = lineCheckbox?.getBoundingClientRect()
      const initialLineCheckCellRect = lineCheckCell?.getBoundingClientRect()
      const initialProductCellRect = rowCells[1]?.getBoundingClientRect()
      const initialGroupInfoRect = groupInfo?.getBoundingClientRect()
      const initialProductContentRect = productContentLine?.getBoundingClientRect()
      const initialProductContentBoxRect = productContent?.getBoundingClientRect()
      const orderCheckCellRect = orderCheckCell?.getBoundingClientRect()
      const initialProductContentIndent = initialProductContentRect && initialProductContentBoxRect ? initialProductContentRect.left - initialProductContentBoxRect.left : null
      const initialItemProductContentOffset = initialProductContentBoxRect && orderCheckCellRect ? initialProductContentBoxRect.left - orderCheckCellRect.left : null
      const initialGroupInfoGap = initialGroupInfoRect && initialCheckboxRect ? initialGroupInfoRect.left - initialCheckboxRect.right : null
      const initialProductHeaderGap = initialHeaderTextRect && initialCheckboxRect ? initialHeaderTextRect.left - initialCheckboxRect.right : null
      const headerAndOrderCheckboxesAligned = Boolean(
        initialHeaderCheckRect && initialOrderCheckRect
        && Math.abs(initialHeaderCheckRect.left - initialOrderCheckRect.left) <= 0.5,
      )
      const itemCheckboxIndentedRight = Boolean(
        initialOrderCheckRect && initialLineCheckRect && initialLineCheckCellRect && initialProductCellRect
        && initialLineCheckRect.left - initialOrderCheckRect.left >= 8
        && initialLineCheckRect.right <= initialLineCheckCellRect.right + 0.5
        && initialLineCheckCellRect.right - initialLineCheckRect.right <= 6
        && initialLineCheckRect.right <= initialProductCellRect.left + 0.5,
      )
      const orderCodeText = orderCode?.textContent?.trim() ?? ''
      const orderLineCount = table?.querySelectorAll(`[data-testid="procurement-order-line"][data-order-code="${orderCodeText}"]`).length ?? 0
      const collapseTriggerRect = collapseTrigger?.getBoundingClientRect()
      const collapseIconRect = collapseIcon?.getBoundingClientRect()
      const orderCodeRect = orderCode?.getBoundingClientRect()
      const collapseLeftGap = collapseTriggerRect && initialOrderCheckRect ? collapseTriggerRect.left - initialOrderCheckRect.right : null
      const collapseRightGap = collapseTriggerRect && orderCodeRect ? orderCodeRect.left - collapseTriggerRect.right : null
      const initialHeaderContentGap = collapseLeftGap
      const initialCollapseRowRect = groupRow?.getBoundingClientRect()
      const collapseIconCenterOffsetX = collapseIconRect && collapseTriggerRect ? collapseIconRect.left + collapseIconRect.width / 2 - (collapseTriggerRect.left + collapseTriggerRect.width / 2) : null
      const collapseIconCenterOffsetY = collapseIconRect && collapseTriggerRect ? collapseIconRect.top + collapseIconRect.height / 2 - (collapseTriggerRect.top + collapseTriggerRect.height / 2) : null
      const triggerHitTargets = collapseTriggerRect && collapseIconRect ? [
        [collapseTriggerRect.left + 0.5, collapseTriggerRect.top + collapseTriggerRect.height / 2],
        [collapseTriggerRect.left + collapseTriggerRect.width / 2, collapseTriggerRect.top + collapseTriggerRect.height / 2],
        [collapseTriggerRect.right - 0.5, collapseTriggerRect.top + collapseTriggerRect.height / 2],
        [collapseIconRect.left + collapseIconRect.width / 2, collapseIconRect.top + collapseIconRect.height / 2],
      ].map(([x, y]) => collapseTrigger!.contains(document.elementFromPoint(x!, y!))) : []
      const collapseTriggerCenterAfterCheckbox = Boolean(initialOrderCheckRect && collapseTriggerRect
        && initialOrderCheckRect.left + initialOrderCheckRect.width / 2 < collapseTriggerRect.left + collapseTriggerRect.width / 2)
      const collapseTriggerCenterBeforeOrderText = Boolean(collapseTriggerRect && orderCode
        && collapseTriggerRect.left + collapseTriggerRect.width / 2 < orderCode.getBoundingClientRect().left + orderCode.getBoundingClientRect().width / 2)
      const chevronToOrderCodeGap = collapseIconRect && orderCode ? orderCode.getBoundingClientRect().left - collapseIconRect.right : null
      const groupInfoBeforeContent = groupInfo ? getComputedStyle(groupInfo, '::before').content : null
      const collapseTriggerFits = Boolean(
        collapseTrigger && collapseIcon && collapseTriggerRect && collapseIconRect && initialGroupInfoRect && initialOrderCheckRect && orderCode && orderCheckCellRect
        && collapseTriggerRect.width >= 24 && collapseTriggerRect.width <= 28
        && collapseTriggerRect.height >= 24 && collapseTriggerRect.height <= 28
        && collapseIconRect.width > 0 && collapseIconRect.height > 0
        && collapseIconCenterOffsetX !== null && Math.abs(collapseIconCenterOffsetX) <= 0.5
        && collapseIconCenterOffsetY !== null && Math.abs(collapseIconCenterOffsetY) <= 0.5
        && collapseIconRect.right <= collapseTriggerRect.right + 0.5
        && collapseIconRect.top >= collapseTriggerRect.top - 0.5 && collapseIconRect.bottom <= collapseTriggerRect.bottom + 0.5
        && collapseTriggerCenterAfterCheckbox && collapseTriggerCenterBeforeOrderText
        && triggerHitTargets.length === 4 && triggerHitTargets.every(Boolean)
        && collapseLeftGap !== null && collapseRightGap !== null && Math.abs(collapseLeftGap - collapseRightGap) <= 1
        && collapseRightGap >= 0
        && collapseTriggerRect.top + collapseTriggerRect.height / 2 >= initialGroupInfoRect.top - 2
        && collapseTriggerRect.top + collapseTriggerRect.height / 2 <= initialGroupInfoRect.bottom + 2
        && initialCollapseRowRect !== undefined && Math.abs(collapseTriggerRect.top + collapseTriggerRect.height / 2 - (initialCollapseRowRect.top + initialCollapseRowRect.height / 2)) <= 2
        && collapseTrigger.getAttribute('aria-expanded') === 'true'
        && collapseTrigger.getAttribute('aria-label') === `折叠订单 ${orderCodeText} 的 ${orderLineCount} 行`
        && collapseTriggerRect.left >= initialOrderCheckRect.right - 0.5
        && initialHeaderContentGap === (innerWidth < 761 ? 7 : 8)
        && collapseTriggerRect.right <= orderCode.getBoundingClientRect().left + 0.5
        && orderCode.getBoundingClientRect().left >= collapseTriggerRect.right - 0.5
        && !collapseIcon.classList.contains('is-collapsed'),
      )
      const initialActionButtons = [...(groupActions?.querySelectorAll<HTMLElement>('[data-slot="button"]') ?? [])]
      const orderGroupRect = groupRow?.getBoundingClientRect()
      const groupContentRect = groupContent?.getBoundingClientRect()
      const itemRowRect = row?.getBoundingClientRect()
      const centerDelta = (rect?: DOMRect | null, reference?: DOMRect | null) => rect && reference ? (rect.top + rect.height / 2) - (reference.top + reference.height / 2) : null
      const orderGroupCenterDeltas = {
        checkbox: centerDelta(initialOrderCheckRect, orderGroupRect),
        collapseTrigger: centerDelta(collapseTriggerRect, orderGroupRect),
        collapseGlyph: centerDelta(collapseIconRect, orderGroupRect),
        orderCode: centerDelta(orderCode?.getBoundingClientRect(), orderGroupRect),
        status: centerDelta(groupStatus?.getBoundingClientRect(), orderGroupRect),
        orderTime: centerDelta(orderTime?.getBoundingClientRect(), orderGroupRect),
        logistics: centerDelta(logisticsTrigger?.getBoundingClientRect(), orderGroupRect),
        summary: centerDelta(groupSummary?.getBoundingClientRect(), orderGroupRect),
        paid: centerDelta(groupPaid?.getBoundingClientRect(), orderGroupRect),
        supplier: centerDelta(groupSupplier?.getBoundingClientRect(), orderGroupRect),
        ...Object.fromEntries(initialActionButtons.map((button, index) => [`action${index}`, centerDelta(button.getBoundingClientRect(), orderGroupRect)])),
      }
      const orderGroupCenterMaxDeviation = Math.max(...Object.values(orderGroupCenterDeltas).filter((value): value is number => value !== null).map((value) => Math.abs(value)))
      const orderGroupContentCenterDelta = centerDelta(groupContentRect, orderGroupRect)
      const itemRowCenterDeltas = {
        checkbox: centerDelta(initialLineCheckRect, itemRowRect),
        product: centerDelta(productContent?.getBoundingClientRect(), itemRowRect),
        purposeSelect: centerDelta(purposeSelect?.getBoundingClientRect(), itemRowRect),
        skuCell: centerDelta(skuCell?.getBoundingClientRect(), itemRowRect),
        fulfillment: centerDelta(fulfillmentContent?.getBoundingClientRect(), itemRowRect),
      }
      const itemRowCenterMaxDeviation = Math.max(...Object.values(itemRowCenterDeltas).filter((value): value is number => value !== null).map((value) => Math.abs(value)))
      const itemRowProductCell = rowCells[1]
      const itemRowPaddingTop = itemRowProductCell ? getComputedStyle(itemRowProductCell).paddingTop : null
      const itemRowPaddingBottom = itemRowProductCell ? getComputedStyle(itemRowProductCell).paddingBottom : null
      const initialHeaderItems = [collapseTrigger, orderCode, groupStatus, orderTime, logisticsTrigger, groupSummary, groupPaid, groupSupplier, ...initialActionButtons].filter((item): item is HTMLElement => Boolean(item))
      const statusToTimeGap = groupStatus && orderTime ? orderTime.getBoundingClientRect().left - groupStatus.getBoundingClientRect().right : null
      const timeToLogisticsGap = orderTime && logisticsTrigger ? logisticsTrigger.getBoundingClientRect().left - orderTime.getBoundingClientRect().right : null
      const orderTimeStyle = orderTime ? getComputedStyle(orderTime) : null
      const orderTimeRect = orderTime?.getBoundingClientRect()
      const orderHeaderOrderValid = Boolean(
        collapseTrigger && orderCode && groupStatus && orderTime && logisticsTrigger && groupSummary && groupPaid && groupSupplier
        && pairsDoNotOverlap(initialHeaderItems)
        && groupStatus.getBoundingClientRect().left - orderCode.getBoundingClientRect().right >= 2
        && statusToTimeGap !== null && statusToTimeGap >= 2 && statusToTimeGap <= 6
        && timeToLogisticsGap !== null && timeToLogisticsGap >= 2 && timeToLogisticsGap <= 6
        && orderTimeStyle?.fontSize === '12px'
        && orderTimeStyle.fontVariantNumeric === 'tabular-nums'
        && orderTimeStyle.whiteSpace === 'nowrap'
        && orderTimeStyle.textOverflow !== 'ellipsis'
        && orderTimeStyle.overflow !== 'hidden'
        && Math.max(...initialHeaderItems.map((item) => item.getBoundingClientRect().top + item.getBoundingClientRect().height / 2))
          - Math.min(...initialHeaderItems.map((item) => item.getBoundingClientRect().top + item.getBoundingClientRect().height / 2)) <= 3,
      )
      const supplierStyle = groupSupplier ? getComputedStyle(groupSupplier) : null
      const supplierFullDisplayRightAligned = Boolean(
        groupSupplier && supplierStyle
        && groupSupplier.scrollWidth <= groupSupplier.clientWidth + 0.5
        && Math.abs(groupSupplier.getBoundingClientRect().width - groupSupplier.scrollWidth) <= 1
        && supplierStyle.textAlign === 'right'
        && supplierStyle.textOverflow !== 'ellipsis'
        && supplierStyle.overflow !== 'hidden'
        && supplierStyle.whiteSpace === 'nowrap',
      )
      const supplierClearsOrderInfoInitially = Boolean(initialGroupInfoRect && groupSupplier && groupSupplier.getBoundingClientRect().left >= initialGroupInfoRect.right - 0.5)
      const supplierClearsActionButtons = Boolean(groupSupplier && initialActionButtons[0] && initialActionButtons[0].getBoundingClientRect().left >= groupSupplier.getBoundingClientRect().right - 0.5)
      const headerCellsAlignWithRows = headerCells.length === rowCells.length && headerCells.every((cell, index) => {
        const headerRect = cell.getBoundingClientRect()
        const rowRect = rowCells[index]?.getBoundingClientRect()
        return Boolean(rowRect && Math.abs(headerRect.left - rowRect.left) <= 1 && Math.abs(headerRect.right - rowRect.right) <= 1)
      })
      const skuHeader = headerCells[5]
      const skuHeaderCentered = Boolean(skuHeader && getComputedStyle(skuHeader).textAlign === 'center')
      const skuCellCentered = Boolean(skuCell && getComputedStyle(skuCell).textAlign === 'center')
      const l2SkuGroupCentered = Boolean(
        l2TdRect && l2BadgeRect
        && Math.abs((l2BadgeRect.left + l2BadgeRect.right) / 2 - (l2TdRect.left + l2TdRect.right) / 2) <= 1,
      )
      const netAmountOutsideActions = Boolean(
        groupInfo && groupActions && groupSummary && groupPaid
        && groupInfo.contains(groupSummary) && groupInfo.contains(groupPaid)
        && !groupActions.contains(groupSummary) && !groupActions.contains(groupPaid),
      )
      const purposeTextNotClipped = Boolean(
        purposeSelect && purposeSelectValue
        && purposeSelectValue.textContent?.trim() === '跨境备货'
        && purposeSelectValue.scrollWidth <= purposeSelectValue.clientWidth + 0.5
        && purposeSelectValue.getBoundingClientRect().right <= purposeSelect.getBoundingClientRect().right - 0.5,
      )
      const innerScroller = scroller?.querySelector<HTMLElement>('[data-slot="table-container"]')
      const headersDoNotOverlapInitially = pairsDoNotOverlap(headerCells)
      if (innerScroller) innerScroller.scrollLeft = innerScroller.scrollWidth
      await new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())))
      const scrollRect = innerScroller?.getBoundingClientRect()
      const finalHeaderRect = headerCells.at(-1)?.getBoundingClientRect()
      const lastColumnFullyReachable = Boolean(scrollRect && finalHeaderRect && finalHeaderRect.left >= scrollRect.left - 0.5 && finalHeaderRect.right <= scrollRect.right + 0.5)
      const productColumnSticky = Boolean(secondSticky && getComputedStyle(secondSticky).position === 'sticky')
      const frozenColumnsEnd = productColumnSticky ? secondSticky?.getBoundingClientRect().right : firstSticky?.getBoundingClientRect().right
      const lastColumnClearsFrozenCheckbox = Boolean(finalHeaderRect && frozenColumnsEnd !== undefined && finalHeaderRect.left >= frozenColumnsEnd - 0.5)
      const scrolledGroupInfoRect = groupInfo?.getBoundingClientRect()
      const scrolledOrderCodeRect = orderCode?.getBoundingClientRect()
      const scrolledCollapseTriggerRect = collapseTrigger?.getBoundingClientRect()
      const scrolledCollapseIconRect = collapseIcon?.getBoundingClientRect()
      const collapseTriggerVisibleScrolled = Boolean(
        scrolledCollapseTriggerRect && scrolledCollapseIconRect && scrolledGroupInfoRect && scrollRect
        && Math.abs(scrolledCollapseTriggerRect.left - (scrollRect.left + (innerWidth < 761 ? 37 : 36))) <= 2
        && scrolledCollapseTriggerRect.left >= (orderCheckbox?.getBoundingClientRect().right ?? 0) - 0.5
        && Math.abs((scrolledCollapseIconRect.left + scrolledCollapseIconRect.width / 2) - (scrolledCollapseTriggerRect.left + scrolledCollapseTriggerRect.width / 2)) <= 0.5
        && Math.abs((scrolledCollapseIconRect.top + scrolledCollapseIconRect.height / 2) - (scrolledCollapseTriggerRect.top + scrolledCollapseTriggerRect.height / 2)) <= 0.5
        && scrolledCollapseTriggerRect.right <= scrollRect.right + 0.5
        && scrolledCollapseTriggerRect.left >= scrolledGroupInfoRect.left - 8.5
        && scrolledCollapseTriggerRect.right <= scrolledGroupInfoRect.right + 0.5
        && scrolledCollapseIconRect.width > 0 && scrolledCollapseIconRect.height > 0
        && scrolledCollapseIconRect.left >= scrolledCollapseTriggerRect.left - 0.5
        && scrolledCollapseIconRect.right <= scrolledCollapseTriggerRect.right + 0.5,
      )
      const scrolledTriggerHitTargets = scrolledCollapseTriggerRect && scrolledCollapseIconRect ? [
        [scrolledCollapseTriggerRect.left + 0.5, scrolledCollapseTriggerRect.top + scrolledCollapseTriggerRect.height / 2],
        [scrolledCollapseTriggerRect.left + scrolledCollapseTriggerRect.width / 2, scrolledCollapseTriggerRect.top + scrolledCollapseTriggerRect.height / 2],
        [scrolledCollapseTriggerRect.right - 0.5, scrolledCollapseTriggerRect.top + scrolledCollapseTriggerRect.height / 2],
        [scrolledCollapseIconRect.left + scrolledCollapseIconRect.width / 2, scrolledCollapseIconRect.top + scrolledCollapseIconRect.height / 2],
      ].map(([x, y]) => collapseTrigger?.contains(document.elementFromPoint(x!, y!)) ?? false) : []
      const scrolledCheckboxRect = firstSticky?.getBoundingClientRect()
      const scrolledCheckboxCenter = scrolledCheckboxRect ? { x: scrolledCheckboxRect.left + scrolledCheckboxRect.width / 2, y: scrolledCheckboxRect.top + scrolledCheckboxRect.height / 2 } : null
      const scrolledCheckboxReceivesPointer = Boolean(scrolledCheckboxCenter && firstSticky?.contains(document.elementFromPoint(scrolledCheckboxCenter.x, scrolledCheckboxCenter.y)))
      const headerScrollLeftAtEnd = headerScroller?.scrollLeft
      const bodyScrollLeftAtEnd = innerScroller?.scrollLeft
      const finalBodyCellRect = row?.lastElementChild?.getBoundingClientRect() ?? null
      const scrolledActionsRect = groupActions?.getBoundingClientRect()
      const scrolledSupplierRect = groupSupplier?.getBoundingClientRect()
      const actionButtons = [...(groupActions?.querySelectorAll<HTMLElement>('[data-slot="button"]') ?? [])]
      const scrolledActionButtonRects = actionButtons.map((button) => button.getBoundingClientRect())
      const lastActionButtonRect = scrolledActionButtonRects.at(-1)
      const orderCodeFullyVisible = Boolean(groupInfo && orderCode && scrolledGroupInfoRect && scrolledOrderCodeRect && orderCode.scrollWidth <= orderCode.clientWidth && scrolledOrderCodeRect.left >= scrolledGroupInfoRect.left - 0.5 && scrolledOrderCodeRect.right <= scrolledGroupInfoRect.right + 0.5)
      const orderGroupInfoClearsCheckbox = Boolean(scrolledGroupInfoRect && scrolledCheckboxRect && scrolledGroupInfoRect.left >= scrolledCheckboxRect.right - 0.5)
      const scrolledGroupInfoGap = scrolledGroupInfoRect && scrolledCheckboxRect ? scrolledGroupInfoRect.left - scrolledCheckboxRect.right : null
      const scrolledGroupInfoPinned = Boolean(scrollRect && scrolledGroupInfoRect && Math.abs(scrolledGroupInfoRect.left - (scrollRect.left + 44)) <= 2)
      const lastGroupActionReachable = Boolean(lastActionButtonRect && scrollRect && lastActionButtonRect.left >= scrollRect.left - 0.5 && lastActionButtonRect.right <= scrollRect.right + 0.5)
      const supplierClearsPinnedInfo = Boolean(scrolledSupplierRect && scrolledGroupInfoRect && scrolledSupplierRect.left >= scrolledGroupInfoRect.right - 0.5)
      const lastGroupActionClearsPinnedInfo = Boolean(lastActionButtonRect && scrolledGroupInfoRect && lastActionButtonRect.left >= scrolledGroupInfoRect.right - 0.5)
      const lastGroupActionClearance = lastActionButtonRect && scrolledGroupInfoRect ? lastActionButtonRect.left - scrolledGroupInfoRect.right : null
      const tableHasHorizontalScroll = scroller?.dataset.horizontalScrolled === 'true'
      const groupInfoMobileCompact = Boolean(
        innerWidth <= 760 && tableHasHorizontalScroll && groupStatus && orderTime && groupSummary && groupPaid
        && getComputedStyle(groupStatus).display === 'none'
        && getComputedStyle(orderTime).display === 'none'
        && getComputedStyle(groupSummary).display === 'none'
        && getComputedStyle(groupPaid).display === 'none',
      )
      const scrolledGroupSummaryDisplay = groupSummary ? getComputedStyle(groupSummary).display : null
      const scrolledGroupPaidDisplay = groupPaid ? getComputedStyle(groupPaid).display : null
      const lastActionCenter = lastActionButtonRect ? { x: lastActionButtonRect.left + lastActionButtonRect.width / 2, y: lastActionButtonRect.top + lastActionButtonRect.height / 2 } : null
      const lastActionHit = lastActionCenter ? document.elementFromPoint(lastActionCenter.x, lastActionCenter.y) : null
      const lastGroupActionReceivesPointer = Boolean(actionButtons.at(-1) && lastActionHit?.closest('[data-slot="button"]') === actionButtons.at(-1))
      const groupActionChildGeometry = [...(groupActions?.children ?? [])].map((child) => {
        const rect = child.getBoundingClientRect()
        const style = getComputedStyle(child)
        return { text: child.textContent?.trim(), left: rect.left, right: rect.right, width: rect.width, flex: style.flex, marginLeft: style.marginLeft, position: style.position, whiteSpace: style.whiteSpace }
      })
      const firstStickyLeftAtEnd = firstSticky?.getBoundingClientRect().left
      const scrollLeftAtEnd = innerScroller?.scrollLeft
      if (innerScroller) innerScroller.scrollLeft = 0
      if (headerScroller) headerScroller.scrollLeft = 0
      await new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())))
      const restoredGroupSummaryDisplay = groupSummary ? getComputedStyle(groupSummary).display : null
      const restoredGroupPaidDisplay = groupPaid ? getComputedStyle(groupPaid).display : null
      const scrolledStateRestoredAtTop = Boolean(scroller?.dataset.horizontalScrolled === 'false' && innerScroller?.scrollLeft === 0)
      // 筛选行固定尺寸与规格前缀的四视口几何：日期输入同宽 144px 且保留 40px 文本外余量，关键词 280px，属性下拉 96px。
      const filterRow = document.querySelector<HTMLElement>('[data-testid="procurement-filter-row"]')
      const dateFromInput = document.querySelector<HTMLInputElement>('input[aria-label="下单日期起"]')
      const dateToInput = document.querySelector<HTMLInputElement>('input[aria-label="下单日期止"]')
      const dateFromControl = dateFromInput?.closest<HTMLElement>('[data-slot="input-control"]')
      const dateToControl = dateToInput?.closest<HTMLElement>('[data-slot="input-control"]')
      const keywordInput = document.querySelector<HTMLInputElement>('input[aria-label="关键词"]')
      const keywordControl = keywordInput?.closest<HTMLElement>('[data-slot="input-control"]')
      const attributeSelect = filterRow?.querySelector<HTMLElement>('[role="combobox"][aria-label="商品属性"]')
      const attributeValue = attributeSelect?.querySelector<HTMLElement>('[data-slot="select-value"]')
      const specChip = row?.querySelector<HTMLElement>('.procurement-spec-chip')
      const specChipStyle = specChip ? getComputedStyle(specChip) : null
      const dateFromRect = dateFromControl?.getBoundingClientRect()
      const dateToRect = dateToControl?.getBoundingClientRect()
      const keywordRect = keywordControl?.getBoundingClientRect()
      const attributeRect = attributeSelect?.getBoundingClientRect()
      const filterRowRect = filterRow?.getBoundingClientRect()
      const filterControlRects = [dateFromRect, dateToRect, keywordRect, attributeRect].filter((rect): rect is DOMRect => Boolean(rect))
      const rectsOverlap = (left: DOMRect, right: DOMRect) => left.left < right.right - 0.5 && right.left < left.right - 0.5 && left.top < right.bottom - 0.5 && right.top < left.bottom - 0.5
      const filterControlsDoNotOverlap = filterControlRects.every((rect, index) => filterControlRects.slice(index + 1).every((other) => !rectsOverlap(rect, other)))
      const filterControlsInsideRow = Boolean(filterRowRect && filterControlRects.every((rect) => rect.left >= filterRowRect.left - 0.5 && rect.right <= filterRowRect.right + 0.5 && rect.top >= filterRowRect.top - 0.5 && rect.bottom <= filterRowRect.bottom + 0.5))
      const dateFont = dateFromInput ? getComputedStyle(dateFromInput) : null
      const dateTextCanvas = document.createElement('canvas')
      const dateTextContext = dateTextCanvas.getContext('2d')
      if (dateTextContext && dateFont) dateTextContext.font = `${dateFont.fontWeight} ${dateFont.fontSize} ${dateFont.fontFamily}`
      const dateTextWidth = dateTextContext?.measureText('2026/09/18').width ?? 0
      const dateInputsEqualWidth = Boolean(dateFromRect && dateToRect && Math.abs(dateFromRect.width - dateToRect.width) <= 0.5)
      const dateInputsFixedWidth = Boolean(dateFromRect && dateToRect && Math.abs(dateFromRect.width - expected.dateInputWidth) <= 0.5 && Math.abs(dateToRect.width - expected.dateInputWidth) <= 0.5)
      const dateInputClientWidths = [dateFromInput?.clientWidth ?? null, dateToInput?.clientWidth ?? null]
      const dateInputTextPadding = dateFromInput && dateToInput ? Math.min(dateFromInput.clientWidth, dateToInput.clientWidth) - dateTextWidth : null
      // 最终判据：起止输入控件均为 144px，且输入可用宽度减 10 位日期实测文本宽度至少 40px。
      const dateTextFits = Boolean(
        dateFromControl && dateToControl && dateInputTextPadding !== null
        && Math.abs(dateFromControl.getBoundingClientRect().width - expected.dateInputWidth) <= 0.5
        && Math.abs(dateToControl.getBoundingClientRect().width - expected.dateInputWidth) <= 0.5
        && dateInputTextPadding >= expected.dateInputPaddingFloor,
      )
      const keywordWidthFixed = Boolean(keywordRect && Math.abs(keywordRect.width - expected.keywordWidth) <= 0.5)
      const attributeWidthFixed = Boolean(attributeRect && Math.abs(attributeRect.width - expected.attributeWidth) <= 0.5)
      const attributeValueNotClipped = Boolean(attributeValue && attributeSelect && attributeValue.scrollWidth <= attributeValue.clientWidth + 0.5 && attributeValue.getBoundingClientRect().right <= attributeSelect.getBoundingClientRect().right - 0.5)
      const rectBox = (rect: DOMRect | undefined) => rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height } : null
      return {
        viewport: `${innerWidth}x${innerHeight}`,
        colWidths,
        tableWidth: table?.getBoundingClientRect().width,
        colgroupWidthTotal: colWidths.reduce((total, width) => total + width, 0),
        dataColumnWidthTotal: colWidths.slice(1).reduce((total, width) => total + width, 0),
        filterRow: filterRow && filterRowRect ? { ...rectBox(filterRowRect), scrollWidth: filterRow.scrollWidth, clientWidth: filterRow.clientWidth, flexWrap: getComputedStyle(filterRow).flexWrap } : null,
        filterControlsDoNotOverlap,
        filterControlsInsideRow,
        dateFromControl: rectBox(dateFromRect),
        dateToControl: rectBox(dateToRect),
        dateInputsEqualWidth,
        dateInputsFixedWidth,
        dateTextWidth,
        dateInputClientWidths,
        dateInputTextPadding,
        dateTextFits,
        keywordControl: rectBox(keywordRect),
        keywordWidthFixed,
        attributeSelect: attributeRect ? { ...rectBox(attributeRect), valueText: attributeValue?.textContent?.trim() ?? '', valueScrollWidth: attributeValue?.scrollWidth ?? null, valueClientWidth: attributeValue?.clientWidth ?? null } : null,
        attributeWidthFixed,
        attributeValueNotClipped,
        specChip: specChip && specChipStyle ? { text: specChip.textContent?.trim() ?? '', width: specChip.getBoundingClientRect().width, height: specChip.getBoundingClientRect().height, fontSize: specChipStyle.fontSize, borderRadius: specChipStyle.borderRadius, overflow: specChipStyle.overflow, textOverflow: specChipStyle.textOverflow, whiteSpace: specChipStyle.whiteSpace } : null,
        checkboxHeaderWidth: firstSticky?.getBoundingClientRect().width,
        productColumnWidth: colWidths[1],
        stickyColumnsFitViewport: colWidths[0]! <= (innerScroller?.clientWidth ?? 0) + 0.5,
        productColumnSticky,
        productColumnPosition: secondSticky ? getComputedStyle(secondSticky).position : null,
        productHeaderGap: initialProductHeaderGap,
        groupInfoGap: initialGroupInfoGap,
        orderGroupInfoWidth: initialGroupInfoRect?.width ?? null,
        orderGroupInfoLeft: initialGroupInfoRect?.left ?? null,
        orderGroupInfoCssGap: groupInfo ? getComputedStyle(groupInfo).gap : null,
        collapseTriggerMarginStart: collapseTrigger ? getComputedStyle(collapseTrigger).marginInlineStart : null,
        checkboxRight: initialOrderCheckRect?.right ?? null,
        collapseTriggerLeft: collapseTriggerRect?.left ?? null,
        collapseTriggerRight: collapseTriggerRect?.right ?? null,
        headerCheckbox: initialHeaderCheckRect ? { left: initialHeaderCheckRect.left, right: initialHeaderCheckRect.right, width: initialHeaderCheckRect.width } : null,
        orderCheckbox: initialOrderCheckRect ? { left: initialOrderCheckRect.left, right: initialOrderCheckRect.right, width: initialOrderCheckRect.width } : null,
        lineCheckbox: initialLineCheckRect ? { left: initialLineCheckRect.left, right: initialLineCheckRect.right, width: initialLineCheckRect.width } : null,
        headerAndOrderCheckboxesAligned,
        itemCheckboxIndentedRight,
        checkboxStickyOffset: lineCheckCell ? { position: getComputedStyle(lineCheckCell).position, left: getComputedStyle(lineCheckCell).left } : null,
        fixedWidthsMatch: colWidths.length === 7 && Math.abs(colWidths[0]! - 44) < 0.5 && Math.abs(colWidths[2]! - 96) < 0.5 && Math.abs(colWidths[3]! - 150) < 0.5 && Math.abs(colWidths[4]! - 96) < 0.5 && Math.abs(colWidths[5]! - 120) < 0.5 && Math.abs(colWidths[6]! - 120) < 0.5,
        productColumnIsOnlyFlexibleWidth: Math.abs(colWidths[1]! - ((table?.getBoundingClientRect().width ?? 0) - 626)) < 1,
        headersDoNotOverlap: headersDoNotOverlapInitially,
        rightAlignedHeaders: [2, 3].every((index) => getComputedStyle(headerCells[index]!).textAlign === 'right'),
        centeredHeaders: [4, 5, 6].every((index) => getComputedStyle(headerCells[index]!).textAlign === 'center'),
        rowCellsDoNotOverlap: pairsDoNotOverlap(rowCells),
        rightAlignedCells: [2, 3, 4, 6].every((index) => getComputedStyle(rowCells[index]!).textAlign === 'right'),
        rowCellWidthTotal: rowCells.reduce((total, cell) => total + cell.getBoundingClientRect().width, 0),
        orderGroup: groupRow ? { left: groupRow.getBoundingClientRect().left, right: groupRow.getBoundingClientRect().right, height: groupRow.getBoundingClientRect().height } : null,
        orderGroupCell: groupCell ? { left: groupCell.getBoundingClientRect().left, right: groupCell.getBoundingClientRect().right, width: groupCell.clientWidth } : null,
        orderGroupContent: groupContent ? { left: groupContent.getBoundingClientRect().left, right: groupContent.getBoundingClientRect().right, width: groupContent.clientWidth, scrollWidth: groupContent.scrollWidth, height: groupContent.clientHeight, whiteSpace: getComputedStyle(groupContent).whiteSpace } : null,
        orderGroupContentFitsCell: Boolean(groupContent && groupCell && groupContent.getBoundingClientRect().left >= groupCell.getBoundingClientRect().left - 0.5 && groupContent.getBoundingClientRect().right <= groupCell.getBoundingClientRect().right + 0.5 && groupContent.scrollWidth <= groupContent.clientWidth),
        orderGroupInfo: groupInfo ? { left: groupInfo.getBoundingClientRect().left, top: groupInfo.getBoundingClientRect().top, width: groupInfo.clientWidth, height: groupInfo.clientHeight, scrollWidth: groupInfo.scrollWidth, whiteSpace: getComputedStyle(groupInfo).whiteSpace } : null,
        orderHeaderOrderValid,
        statusToTimeGap,
        timeToLogisticsGap,
        orderTime: orderTime && orderTimeRect && orderTimeStyle ? {
          left: orderTimeRect.left,
          right: orderTimeRect.right,
          top: orderTimeRect.top,
          bottom: orderTimeRect.bottom,
          width: orderTimeRect.width,
          height: orderTimeRect.height,
          text: orderTime.textContent?.trim() ?? '',
          dateTime: orderTime.dataset.orderTime ?? '',
          fontSize: orderTimeStyle.fontSize,
          fontVariantNumeric: orderTimeStyle.fontVariantNumeric,
          whiteSpace: orderTimeStyle.whiteSpace,
          textOverflow: orderTimeStyle.textOverflow,
          overflow: orderTimeStyle.overflow,
          scrollWidth: orderTime.scrollWidth,
          clientWidth: orderTime.clientWidth,
        } : null,
        collapseTriggerFits,
        triggerHitTargets,
        collapseTriggerVisibleScrolled,
        scrolledTriggerHitTargets,
        headerContentGapFromCheckbox: initialHeaderContentGap,
        collapseLeftGap,
        collapseRightGap,
        orderCodeLeft: orderCodeRect?.left ?? null,
        collapseIconCenterOffsetX,
        collapseIconCenterOffsetY,
        collapseTriggerCenterAfterCheckbox,
        collapseTriggerCenterBeforeOrderText,
        chevronToOrderCodeGap,
        groupInfoBeforeContent,
        orderGroupCenterDeltas,
        orderGroupCenterMaxDeviation,
        orderGroupContentCenterDelta,
        orderGroupTdVerticalAlign: groupCell ? getComputedStyle(groupCell).verticalAlign : null,
        orderGroupContentAlignItems: groupContent ? getComputedStyle(groupContent).alignItems : null,
        itemRowHeight: itemRowRect?.height ?? null,
        itemRowCenterDeltas,
        itemRowCenterMaxDeviation,
        itemRowPaddingTop,
        itemRowPaddingBottom,
        itemRowVerticalAlign: itemRowProductCell ? getComputedStyle(itemRowProductCell).verticalAlign : null,
        productContentIndent: initialProductContentIndent,
        itemProductContentOffsetFromCheckbox: initialItemProductContentOffset,
        collapseTrigger: collapseTrigger && collapseTriggerRect && collapseIconRect ? { left: collapseTriggerRect.left, right: collapseTriggerRect.right, width: collapseTriggerRect.width, height: collapseTriggerRect.height, iconLeft: collapseIconRect.left, iconRight: collapseIconRect.right, iconWidth: collapseIconRect.width, iconHeight: collapseIconRect.height, ariaExpanded: collapseTrigger.getAttribute('aria-expanded'), ariaLabel: collapseTrigger.getAttribute('aria-label'), iconClass: collapseIcon?.className ?? '' } : null,
        supplierFullDisplayRightAligned,
        supplierClearsOrderInfoInitially,
        supplierClearsActionButtons,
        headerCellsAlignWithRows,
        skuHeaderCentered,
        skuCellCentered,
        l2SkuGroupCentered,
        headerScrollLeftAtEnd,
        bodyScrollLeftAtEnd,
        finalHeaderRight: finalHeaderRect?.right,
        finalBodyCellRight: finalBodyCellRect?.right,
        headerTableWidth: headerTable?.getBoundingClientRect().width,
        stickyHeaderStyle: stickyHeader ? { position: getComputedStyle(stickyHeader).position, top: getComputedStyle(stickyHeader).top, zIndex: getComputedStyle(stickyHeader).zIndex, backgroundColor: getComputedStyle(stickyHeader).backgroundColor } : null,
        netAmountOutsideActions,
        tableHasHorizontalScroll,
        groupInfoMobileCompact,
        orderGroupActions: groupActions ? { left: groupActions.getBoundingClientRect().left, top: groupActions.getBoundingClientRect().top, width: groupActions.clientWidth, height: groupActions.clientHeight, scrollWidth: groupActions.scrollWidth, whiteSpace: getComputedStyle(groupActions).whiteSpace } : null,
        orderGroupIsSingleLine: Boolean(groupInfo && groupActions && groupInfo.scrollWidth <= groupInfo.clientWidth && groupActions.scrollWidth <= groupActions.clientWidth && groupInfo.clientHeight <= 32 && groupActions.clientHeight <= 32 && Math.abs((groupInfo.getBoundingClientRect().top + groupInfo.getBoundingClientRect().height / 2) - (groupActions.getBoundingClientRect().top + groupActions.getBoundingClientRect().height / 2)) <= 1),
        productCellLeft: rowCells[1]?.getBoundingClientRect().left,
        productContent: productContent ? { left: productContent.getBoundingClientRect().left, textLeft: productContentLine?.getBoundingClientRect().left, right: productContent.getBoundingClientRect().right, width: productContent.clientWidth, scrollWidth: productContent.scrollWidth, paddingInlineStart: getComputedStyle(productContent).paddingInlineStart } : null,
        productContentFitsCell: Boolean(productContent && rowCells[1] && productContent.getBoundingClientRect().left >= rowCells[1].getBoundingClientRect().left - 0.5 && productContent.getBoundingClientRect().right <= rowCells[1].getBoundingClientRect().right + 0.5 && productContent.scrollWidth <= productContent.clientWidth),
        sourceTrace: sourceTrace ? { left: sourceTrace.getBoundingClientRect().left, right: sourceTrace.getBoundingClientRect().right, width: sourceTrace.clientWidth, scrollWidth: sourceTrace.scrollWidth, height: sourceTrace.clientHeight, scrollHeight: sourceTrace.scrollHeight, whiteSpace: getComputedStyle(sourceTrace).whiteSpace, includesSkuTail: sourceTrace.textContent?.includes(`SKU ${sourceTrace.title.match(/SKU (.+)$/u)?.[1] ?? ''}`) ?? false, title: sourceTrace.title } : null,
        sourceTraceFitsCell: Boolean(sourceTrace && rowCells[1] && sourceTrace.getBoundingClientRect().left >= rowCells[1].getBoundingClientRect().left - 0.5 && sourceTrace.getBoundingClientRect().right <= rowCells[1].getBoundingClientRect().right + 0.5 && sourceTrace.scrollWidth <= sourceTrace.clientWidth),
        amountCell: amountCell ? { left: amountCell.getBoundingClientRect().left, right: amountCell.getBoundingClientRect().right } : null,
        amountSubline: amountSubline ? { left: amountSubline.getBoundingClientRect().left, right: amountSubline.getBoundingClientRect().right, scrollWidth: amountSubline.scrollWidth, clientWidth: amountSubline.clientWidth } : null,
        amountTextFits: Boolean(amountCell && amountSubline && amountSubline.getBoundingClientRect().left >= amountCell.getBoundingClientRect().left - 0.5 && amountSubline.getBoundingClientRect().right <= amountCell.getBoundingClientRect().right + 0.5 && amountSubline.scrollWidth <= amountSubline.clientWidth),
        amountLinesRightAligned: Boolean(amountCell && getComputedStyle(amountCell).textAlign === 'right' && amountSubline && getComputedStyle(amountSubline).textAlign === 'right'),
        purposeCell: purposeCell ? { left: purposeCell.getBoundingClientRect().left, right: purposeCell.getBoundingClientRect().right } : null,
        purposeSelect: purposeSelect ? { left: purposeSelect.getBoundingClientRect().left, right: purposeSelect.getBoundingClientRect().right, width: purposeSelect.getBoundingClientRect().width, flexShrink: getComputedStyle(purposeSelect).flexShrink } : null,
        purposeText: purposeSelectValue?.textContent?.trim() ?? null,
        purposeTextScrollWidth: purposeSelectValue?.scrollWidth ?? null,
        purposeTextClientWidth: purposeSelectValue?.clientWidth ?? null,
        purposeTextNotClipped,
        purposeControlRightAligned: Boolean(!purposeSelect || (purposeCell && Math.abs(purposeCell.getBoundingClientRect().right - purposeSelect.getBoundingClientRect().right) < 0.5)),
        purposeControlFitsCell: Boolean(!purposeSelect || (purposeCell && Math.abs(purposeSelect.getBoundingClientRect().width - 88) < 0.5 && Math.abs(purposeCell.getBoundingClientRect().right - purposeSelect.getBoundingClientRect().right) < 0.5 && purposeSelect.getBoundingClientRect().left >= purposeCell.getBoundingClientRect().left - 0.5 && purposeSelect.getBoundingClientRect().right <= purposeCell.getBoundingClientRect().right + 0.5)),
        suggestion: suggestion ? { left: suggestion.getBoundingClientRect().left, right: suggestion.getBoundingClientRect().right, top: suggestion.getBoundingClientRect().top, width: suggestion.getBoundingClientRect().width } : null,
        suggestionFitsPurpose: Boolean(!suggestion || (purposeCell && suggestion.getBoundingClientRect().left >= purposeCell.getBoundingClientRect().left - 0.5 && suggestion.getBoundingClientRect().right <= purposeCell.getBoundingClientRect().right + 0.5)),
        suggestionWrapsUnderSelect: Boolean(!suggestion || (purposeSelect && suggestion.getBoundingClientRect().top >= purposeSelect.getBoundingClientRect().bottom - 0.5)),
        suggestionDoesNotOverlapSelect: Boolean(!suggestion || !purposeSelect || suggestion.getBoundingClientRect().top >= purposeSelect.getBoundingClientRect().bottom - 0.5 || suggestion.getBoundingClientRect().left >= purposeSelect.getBoundingClientRect().right - 0.5),
        skuCell: skuCell ? { left: skuCell.getBoundingClientRect().left, right: skuCell.getBoundingClientRect().right, width: skuCell.getBoundingClientRect().width, clientWidth: skuCell.clientWidth, scrollWidth: skuCell.scrollWidth } : null,
        skuLinkCell: skuLinkCell ? { left: skuLinkCell.getBoundingClientRect().left, right: skuLinkCell.getBoundingClientRect().right, width: skuLinkCell.clientWidth, scrollWidth: skuLinkCell.scrollWidth } : null,
        skuActionArea: skuActionArea ? { left: skuActionArea.getBoundingClientRect().left, right: skuActionArea.getBoundingClientRect().right, width: skuActionArea.clientWidth, scrollWidth: skuActionArea.scrollWidth } : null,
        l2SkuBadge: l2BadgeRect ? { left: l2BadgeRect.left, right: l2BadgeRect.right, top: l2BadgeRect.top, bottom: l2BadgeRect.bottom, width: l2BadgeRect.width, height: l2BadgeRect.height } : null,
        l2SkuSingleLineFits,
        skuControlsFitCell: Boolean(skuCell && skuLinkCell && skuLinkCell.getBoundingClientRect().left >= skuCell.getBoundingClientRect().left - 0.5 && skuLinkCell.getBoundingClientRect().right <= skuCell.getBoundingClientRect().right + 0.5 && skuLinkCell.scrollWidth <= skuLinkCell.clientWidth && (!skuActionArea || skuActionArea.scrollWidth <= skuActionArea.clientWidth)),
        fulfillmentCell: fulfillmentCell ? { left: fulfillmentCell.getBoundingClientRect().left, right: fulfillmentCell.getBoundingClientRect().right, width: fulfillmentCell.getBoundingClientRect().width } : null,
        fulfillmentContent: fulfillmentContent ? { left: fulfillmentContent.getBoundingClientRect().left, right: fulfillmentContent.getBoundingClientRect().right, width: fulfillmentContent.clientWidth, scrollWidth: fulfillmentContent.scrollWidth, text: fulfillmentContent.textContent?.trim() } : null,
        fulfillmentContentFitsCell: Boolean(fulfillmentCell && fulfillmentContent && fulfillmentContent.getBoundingClientRect().left >= fulfillmentCell.getBoundingClientRect().left - 0.5 && fulfillmentContent.getBoundingClientRect().right <= fulfillmentCell.getBoundingClientRect().right + 0.5 && fulfillmentContent.scrollWidth <= fulfillmentContent.clientWidth),
        unknownReceiptBadgePresent,
        documentWidth: document.documentElement.scrollWidth,
        tableScrollClientWidth: scroller?.querySelector<HTMLElement>('[data-slot="table-container"]')?.clientWidth,
        tableScrollWidth: scroller?.querySelector<HTMLElement>('[data-slot="table-container"]')?.scrollWidth,
        tableScrollbar: (() => { const rail = frame?.querySelector<HTMLElement>('.table-horizontal-scrollbar'); const thumb = rail?.querySelector<HTMLElement>('.table-horizontal-scrollbar-thumb'); return { present: Boolean(rail), railHeight: rail?.getBoundingClientRect().height ?? 0, thumbHeight: thumb?.getBoundingClientRect().height ?? 0, thumbWidth: thumb?.getBoundingClientRect().width ?? 0, maxDrag: Math.max(0, (scroller?.querySelector<HTMLElement>('[data-slot="table-container"]')?.scrollWidth ?? 0) - (scroller?.querySelector<HTMLElement>('[data-slot="table-container"]')?.clientWidth ?? 0)) } })(),
        tableScrollLeft: scroller?.querySelector<HTMLElement>('[data-slot="table-container"]')?.getBoundingClientRect().left,
        finalHeaderWidth: headerCells.at(-1)?.getBoundingClientRect().width,
        lastColumnFullyReachable,
        lastColumnClearsFrozenCheckbox,
        scrolledGroupInfo: scrolledGroupInfoRect ? { left: scrolledGroupInfoRect.left, right: scrolledGroupInfoRect.right, width: scrolledGroupInfoRect.width, scrollWidth: groupInfo?.scrollWidth } : null,
        scrolledOrderCode: scrolledOrderCodeRect ? { left: scrolledOrderCodeRect.left, right: scrolledOrderCodeRect.right, width: scrolledOrderCodeRect.width, scrollWidth: orderCode?.scrollWidth, clientWidth: orderCode?.clientWidth } : null,
        scrolledCheckboxRight: scrolledCheckboxRect?.right,
        scrolledCheckboxReceivesPointer,
        scrolledGroupInfoGap,
        orderGroupInfoClearsCheckbox,
        scrolledGroupInfoPinned,
        orderCodeFullyVisible,
        scrolledGroupSummaryDisplay,
        scrolledGroupPaidDisplay,
        restoredGroupSummaryDisplay,
        restoredGroupPaidDisplay,
        scrolledStateRestoredAtTop,
        scrolledOrderGroupActions: scrolledActionsRect ? { left: scrolledActionsRect.left, right: scrolledActionsRect.right, width: scrolledActionsRect.width } : null,
        scrolledOrderGroupActionChildren: groupActionChildGeometry,
        scrolledSupplier: scrolledSupplierRect ? { left: scrolledSupplierRect.left, right: scrolledSupplierRect.right, width: scrolledSupplierRect.width, scrollWidth: groupSupplier?.scrollWidth, clientWidth: groupSupplier?.clientWidth, textOverflow: groupSupplier ? getComputedStyle(groupSupplier).textOverflow : null, overflow: groupSupplier ? getComputedStyle(groupSupplier).overflow : null } : null,
        scrolledGroupActionButtons: scrolledActionButtonRects.map((rect) => ({ left: rect.left, right: rect.right, width: rect.width })),
        lastGroupActionReachable,
        supplierClearsPinnedInfo,
        lastGroupActionClearsPinnedInfo,
        lastGroupActionClearance,
        lastGroupActionReceivesPointer,
        firstStickyLeftAtEnd,
        scrollLeftAtEnd,
        scrollViewportLeft: scrollRect?.left,
        tableFrame: frame ? { left: frame.getBoundingClientRect().left, right: frame.getBoundingClientRect().right, top: frame.getBoundingClientRect().top, bottom: frame.getBoundingClientRect().bottom, overflowX: getComputedStyle(frame).overflowX, borderRadius: getComputedStyle(frame).borderRadius } : null,
        pagination: paginationBar ? {
          insideFrame: Boolean(frame && frame.contains(paginationBar)),
          parentIsFrame: paginationBar.parentElement === frame,
          bar: paginationBox(paginationBar),
          frame: frame ? { left: frame.getBoundingClientRect().left, right: frame.getBoundingClientRect().right, top: frame.getBoundingClientRect().top, bottom: frame.getBoundingClientRect().bottom } : null,
          start: paginationBox(paginationStart),
          controls: paginationBox(paginationControls),
          end: paginationBox(paginationEnd),
          meta: paginationBox(paginationMeta),
          range: paginationBox(paginationRange),
          total: paginationBox(paginationTotal),
          pageSize: paginationBox(paginationPageSize),
          select: paginationBox(paginationSelect),
          links: paginationLinks.map((link) => ({ ...paginationBox(link), text: link.textContent?.trim() ?? '', ariaLabel: link.getAttribute('aria-label'), ariaCurrent: link.getAttribute('aria-current'), ariaDisabled: link.getAttribute('aria-disabled') })),
          computed: { backgroundColor: getComputedStyle(paginationBar).backgroundColor, borderTopWidth: getComputedStyle(paginationBar).borderTopWidth, borderTopStyle: getComputedStyle(paginationBar).borderTopStyle, borderBottomLeftRadius: getComputedStyle(paginationBar).borderBottomLeftRadius, borderBottomRightRadius: getComputedStyle(paginationBar).borderBottomRightRadius, fontSize: getComputedStyle(paginationBar).fontSize, fontVariantNumeric: getComputedStyle(paginationBar).fontVariantNumeric, gridTemplateColumns: getComputedStyle(paginationBar).gridTemplateColumns, scrollWidth: paginationBar.scrollWidth, clientWidth: paginationBar.clientWidth },
          text: { all: paginationBar.innerText, total: paginationTotal?.textContent?.trim() ?? '', meta: paginationMeta?.textContent?.trim() ?? '', range: paginationRange?.textContent?.trim() ?? '', pageSize: paginationPageSize?.textContent?.trim() ?? '', select: paginationSelect?.textContent?.trim() ?? '' },
          oldOutsidePaginationCount: document.querySelectorAll('[data-testid="procurement-pagination"]').length,
          oldFooterCount: document.querySelectorAll('[data-testid="procurement-table-footer"]').length,
          visiblePageLinkCount: paginationLinks.length,
          disabledArrowCount: paginationLinks.filter((link) => link.getAttribute('aria-disabled') === 'true').length,
        } : null,
      }
    }, expectedFilters)
    await writeFile(resolve(screenshotDirectory, `layout-evidence-${viewport.width}.json`), `${JSON.stringify(viewportGeometry, null, 2)}\n`)
    await writeFile(resolve(screenshotDirectory, `column-geometry-${viewport.width}.json`), `${JSON.stringify(viewportGeometry, null, 2)}\n`)
    await writeFile(resolve(screenshotDirectory, `pagination-geometry-${viewport.width}.json`), `${JSON.stringify({ viewport: `${viewport.width}x${viewport.height}`, ...viewportGeometry.pagination }, null, 2)}\n`)
    expect(viewportGeometry.colWidths[0]).toBe(44)
    expect(Math.abs(viewportGeometry.colgroupWidthTotal - (viewportGeometry.tableWidth ?? 0))).toBeLessThan(1)
    expect(viewportGeometry.checkboxHeaderWidth).toBe(44)
    expect(viewportGeometry.fixedWidthsMatch).toBe(true)
    expect(viewportGeometry.filterRow, JSON.stringify(viewportGeometry)).not.toBeNull()
    expect(viewportGeometry.filterRow!.flexWrap).toBe('wrap')
    expect(viewportGeometry.filterRow!.scrollWidth).toBeLessThanOrEqual((viewportGeometry.filterRow!.clientWidth ?? 0) + 0.5)
    expect(viewportGeometry.filterControlsDoNotOverlap, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.filterControlsInsideRow, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.dateInputsEqualWidth, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.dateInputsFixedWidth, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.dateTextFits, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.dateInputTextPadding, JSON.stringify(viewportGeometry)).toBeGreaterThanOrEqual(expectedFilters.dateInputPaddingFloor)
    expect(viewportGeometry.keywordWidthFixed, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.attributeWidthFixed, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.attributeValueNotClipped, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.attributeSelect?.valueText).toBe('全部属性')
    expect(viewportGeometry.specChip?.text).toMatch(/^规格型号: \S/u)
    expect(viewportGeometry.specChip?.height).toBe(20)
    expect(viewportGeometry.specChip?.fontSize).toBe('11px')
    expect(viewportGeometry.specChip?.whiteSpace).toBe('nowrap')
    expect(viewportGeometry.specChip?.overflow).toBe('hidden')
    expect(viewportGeometry.specChip?.textOverflow).toBe('ellipsis')
    expect(viewportGeometry.productColumnIsOnlyFlexibleWidth).toBe(true)
    expect(viewportGeometry.productHeaderGap).toBeGreaterThanOrEqual(2)
    expect(viewportGeometry.productHeaderGap).toBeLessThanOrEqual(6)
    expect(viewportGeometry.groupInfoGap).toBeGreaterThanOrEqual(-0.5)
    expect(viewportGeometry.groupInfoGap).toBeLessThanOrEqual(1)
    expect(viewportGeometry.headerContentGapFromCheckbox).toBe(viewport.width < 761 ? 7 : 8)
    expect(viewportGeometry.collapseTrigger.width).toBe(24)
    expect(viewportGeometry.collapseTrigger.height).toBe(24)
    if (viewport.width === 375) {
      expect(viewportGeometry.orderCodeLeft).toBe(85)
      expect(viewportGeometry.checkboxRight).toBe(47)
      expect(viewportGeometry.collapseTriggerLeft).toBe(54)
      expect(viewportGeometry.collapseTriggerRight).toBe(78)
    }
    if ([1280, 1440, 1920].includes(viewport.width)) expect(viewportGeometry.orderCodeLeft).toBe(315)
    if (viewport.width === 1440) expect(Math.abs((viewportGeometry.orderCodeLeft ?? 0) - (viewportGeometry.orderGroupInfoLeft ?? 0) - 24)).toBeLessThanOrEqual(1)
    expect(Math.abs((viewportGeometry.collapseLeftGap ?? 0) - (viewportGeometry.collapseRightGap ?? 0))).toBeLessThanOrEqual(1)
    expect(viewportGeometry.collapseLeftGap).toBe(viewport.width < 761 ? 7 : 8)
    expect(viewportGeometry.collapseRightGap).toBe(viewport.width < 761 ? 7 : 8)
    expect(viewportGeometry.collapseRightGap).toBeGreaterThanOrEqual(0)
    expect(Math.abs(viewportGeometry.collapseIconCenterOffsetX ?? Number.POSITIVE_INFINITY), JSON.stringify(viewportGeometry)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(viewportGeometry.collapseIconCenterOffsetY ?? Number.POSITIVE_INFINITY), JSON.stringify(viewportGeometry)).toBeLessThanOrEqual(0.5)
    expect(viewportGeometry.collapseTriggerCenterAfterCheckbox, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.collapseTriggerCenterBeforeOrderText, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.chevronToOrderCodeGap).toBe(viewport.width < 761 ? 13 : 14)
    expect(viewportGeometry.triggerHitTargets.every(Boolean)).toBe(true)
    expect(viewportGeometry.scrolledTriggerHitTargets.every(Boolean)).toBe(true)
    expect(viewportGeometry.groupInfoBeforeContent).toBe('none')
    expect(viewportGeometry.headerAndOrderCheckboxesAligned, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.itemCheckboxIndentedRight, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.checkboxStickyOffset?.position).toBe('sticky')
    expect(viewportGeometry.checkboxStickyOffset?.left).toBe('0px')
    expect(viewportGeometry.productColumnPosition).toBe('static')
    expect(viewportGeometry.productColumnSticky).toBe(false)
    expect(viewportGeometry.headersDoNotOverlap).toBe(true)
    expect(viewportGeometry.rightAlignedHeaders).toBe(true)
    expect(viewportGeometry.centeredHeaders).toBe(true)
    expect(viewportGeometry.rowCellsDoNotOverlap).toBe(true)
    expect(viewportGeometry.rightAlignedCells).toBe(true)
    expect(Math.abs(viewportGeometry.rowCellWidthTotal - (viewportGeometry.tableWidth ?? 0))).toBeLessThan(1)
    expect(viewportGeometry.orderGroupIsSingleLine).toBe(true)
    expect(viewportGeometry.orderGroupContentFitsCell).toBe(true)
    expect(viewportGeometry.orderGroupContent?.whiteSpace).toBe('nowrap')
    expect(viewportGeometry.orderGroupInfo?.whiteSpace).toBe('nowrap')
    expect(viewportGeometry.orderGroupActions?.whiteSpace).toBe('nowrap')
    expect(viewportGeometry.orderHeaderOrderValid, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.orderTime, JSON.stringify(viewportGeometry)).not.toBeNull()
    expect(viewportGeometry.orderTime!.text).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/)
    expect(viewportGeometry.orderTime!.dateTime).not.toBe('')
    expect(viewportGeometry.orderTime!.width).toBeGreaterThan(0)
    expect(viewportGeometry.orderTime!.height).toBeGreaterThan(0)
    expect(viewportGeometry.orderTime!.scrollWidth).toBeLessThanOrEqual(viewportGeometry.orderTime!.clientWidth + 0.5)
    expect(viewportGeometry.orderTime!.fontSize).toBe('12px')
    expect(viewportGeometry.orderTime!.fontVariantNumeric).toBe('tabular-nums')
    expect(viewportGeometry.orderTime!.whiteSpace).toBe('nowrap')
    expect(viewportGeometry.orderTime!.textOverflow).not.toBe('ellipsis')
    expect(viewportGeometry.orderTime!.overflow).not.toBe('hidden')
    expect(viewportGeometry.statusToTimeGap, JSON.stringify(viewportGeometry)).toBeGreaterThanOrEqual(2)
    expect(viewportGeometry.statusToTimeGap, JSON.stringify(viewportGeometry)).toBeLessThanOrEqual(6)
    expect(viewportGeometry.timeToLogisticsGap, JSON.stringify(viewportGeometry)).toBeGreaterThanOrEqual(2)
    expect(viewportGeometry.timeToLogisticsGap, JSON.stringify(viewportGeometry)).toBeLessThanOrEqual(6)
    expect(viewportGeometry.collapseTriggerFits, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.collapseTriggerVisibleScrolled, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.collapseTrigger?.ariaExpanded).toBe('true')
    expect(viewportGeometry.supplierFullDisplayRightAligned, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.supplierClearsOrderInfoInitially, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.supplierClearsActionButtons, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.headerCellsAlignWithRows, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.skuHeaderCentered).toBe(true)
    expect(viewportGeometry.skuCellCentered).toBe(true)
    expect(viewportGeometry.l2SkuGroupCentered, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.headerScrollLeftAtEnd).toBe(viewportGeometry.bodyScrollLeftAtEnd)
    expect(Math.abs((viewportGeometry.finalHeaderRight ?? 0) - (viewportGeometry.finalBodyCellRight ?? 0))).toBeLessThanOrEqual(1)
    expect(Math.abs((viewportGeometry.headerTableWidth ?? 0) - (viewportGeometry.tableWidth ?? 0))).toBeLessThanOrEqual(1)
    expect(viewportGeometry.stickyHeaderStyle?.position).toBe('sticky')
    expect(viewportGeometry.stickyHeaderStyle?.top).toBe(viewport.width <= 850 ? '52px' : '56px')
    expect(viewportGeometry.stickyHeaderStyle?.zIndex).toBe('30')
    expect(viewportGeometry.stickyHeaderStyle?.backgroundColor).toBe('oklch(0.985 0 none)')
    expect(viewportGeometry.netAmountOutsideActions).toBe(true)
    expect(viewportGeometry.productContentIndent).toBe(16)
    expect(Math.abs((viewportGeometry.itemProductContentOffsetFromCheckbox ?? Number.POSITIVE_INFINITY) - 48)).toBeLessThanOrEqual(1)
    expect(viewportGeometry.productContentFitsCell).toBe(true)
    expect(viewportGeometry.orderGroupTdVerticalAlign).toBe('middle')
    expect(viewportGeometry.orderGroupContentAlignItems).toBe('center')
    expect(Math.abs(viewportGeometry.orderGroupContentCenterDelta ?? Number.POSITIVE_INFINITY), JSON.stringify(viewportGeometry)).toBeLessThanOrEqual(1)
    expect(viewportGeometry.orderGroupCenterMaxDeviation, JSON.stringify(viewportGeometry)).toBeLessThanOrEqual(1)
    expect(viewportGeometry.itemRowVerticalAlign).toBe('middle')
    expect(viewportGeometry.itemRowPaddingTop, JSON.stringify(viewportGeometry)).toBe(viewportGeometry.itemRowPaddingBottom)
    expect(viewportGeometry.itemRowHeight ?? 0).toBeGreaterThan(0)
    expect(viewportGeometry.itemRowCenterMaxDeviation, JSON.stringify(viewportGeometry)).toBeLessThanOrEqual(1)
    expect(viewportGeometry.lastColumnFullyReachable).toBe(true)
    expect(viewportGeometry.lastColumnClearsFrozenCheckbox).toBe(true)
    expect(viewportGeometry.firstStickyLeftAtEnd).toBe(viewportGeometry.scrollViewportLeft)
    expect(viewportGeometry.orderGroupInfoClearsCheckbox).toBe(true)
    expect(viewportGeometry.scrolledGroupInfoGap).toBe(0)
    expect(viewportGeometry.scrolledGroupInfoPinned).toBe(true)
    expect(viewportGeometry.scrolledCheckboxReceivesPointer).toBe(true)
    expect(viewportGeometry.orderCodeFullyVisible).toBe(true)
    if (viewport.width === 1920) expect(viewportGeometry.tableHasHorizontalScroll).toBe(false)
    else expect(viewportGeometry.tableHasHorizontalScroll).toBe(true)
    if (viewportGeometry.tableHasHorizontalScroll) expect(viewportGeometry.scrolledGroupSummaryDisplay).toBe('none')
    else expect(viewportGeometry.scrolledGroupSummaryDisplay).not.toBe('none')
    if (viewport.width <= 1280) expect(viewportGeometry.scrolledGroupPaidDisplay).toBe('none')
    else expect(viewportGeometry.scrolledGroupPaidDisplay).not.toBe('none')
    expect(viewportGeometry.restoredGroupSummaryDisplay).not.toBe('none')
    expect(viewportGeometry.restoredGroupPaidDisplay).not.toBe('none')
    expect(viewportGeometry.scrolledStateRestoredAtTop).toBe(true)
    expect(viewportGeometry.lastGroupActionReachable).toBe(true)
    expect(viewportGeometry.scrolledSupplier?.scrollWidth).toBeLessThanOrEqual((viewportGeometry.scrolledSupplier?.clientWidth ?? 0) + 0.5)
    expect(viewportGeometry.scrolledSupplier?.textOverflow).not.toBe('ellipsis')
    expect(viewportGeometry.scrolledSupplier?.overflow).not.toBe('hidden')
    if (viewport.width >= 1280) expect(viewportGeometry.supplierClearsPinnedInfo, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.lastGroupActionClearsPinnedInfo, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.lastGroupActionClearance, JSON.stringify(viewportGeometry)).not.toBeNull()
    expect(viewportGeometry.lastGroupActionClearance, JSON.stringify(viewportGeometry)).toBeGreaterThanOrEqual(4)
    expect(viewportGeometry.lastGroupActionReceivesPointer).toBe(true)
    if (viewport.width === 375) {
      expect(viewportGeometry.tableHasHorizontalScroll).toBe(true)
      expect(viewportGeometry.groupInfoMobileCompact).toBe(true)
    }
    expect(viewportGeometry.sourceTraceFitsCell).toBe(true)
    expect(viewportGeometry.sourceTrace?.includesSkuTail).toBe(true)
    expect(viewportGeometry.sourceTrace?.whiteSpace).not.toBe('nowrap')
    expect(viewportGeometry.tableFrame?.overflowX).toBe('clip')
    expect(viewportGeometry.tableFrame?.borderRadius).toBe('10px')
    const paginationGeometry = viewportGeometry.pagination
    expect(paginationGeometry, JSON.stringify(viewportGeometry)).not.toBeNull()
    expect(paginationGeometry!.insideFrame).toBe(true)
    expect(paginationGeometry!.parentIsFrame).toBe(true)
    expect(paginationGeometry!.oldOutsidePaginationCount).toBe(0)
    expect(paginationGeometry!.oldFooterCount).toBe(0)
    expect(paginationGeometry!.computed.backgroundColor).toBe('oklch(0.985 0 none)')
    expect(paginationGeometry!.computed.borderTopWidth).toBe('1px')
    expect(paginationGeometry!.computed.borderTopStyle).toBe('solid')
    expect(paginationGeometry!.computed.borderBottomLeftRadius).toBe('10px')
    expect(paginationGeometry!.computed.borderBottomRightRadius).toBe('10px')
    expect(paginationGeometry!.computed.fontSize).toBe('12px')
    expect(paginationGeometry!.computed.fontVariantNumeric).toBe('tabular-nums')
    expect(Math.abs((paginationGeometry!.bar!.bottom ?? 0) - (paginationGeometry!.frame!.bottom ?? 0)), JSON.stringify(paginationGeometry)).toBeLessThanOrEqual(1)
    expect(paginationGeometry!.bar!.height).toBeGreaterThanOrEqual(44)
    if (viewport.width >= 1280) {
      expect(paginationGeometry!.bar!.height).toBeLessThanOrEqual(52)
      expect(paginationGeometry!.computed.gridTemplateColumns.split(' ').length).toBe(3)
      expect(paginationGeometry!.controls!.left).toBeGreaterThan(paginationGeometry!.start!.left)
      expect(paginationGeometry!.end!.left).toBeGreaterThan(paginationGeometry!.controls!.right)
      expect(Math.abs((paginationGeometry!.controls!.left + paginationGeometry!.controls!.width / 2) - (paginationGeometry!.bar!.left + paginationGeometry!.bar!.width / 2))).toBeLessThanOrEqual(2)
      expect(Math.abs(paginationGeometry!.end!.right - (paginationGeometry!.bar!.right - 12))).toBeLessThanOrEqual(2)
      expect(paginationGeometry!.start!.left).toBeGreaterThanOrEqual(paginationGeometry!.bar!.left + 10)
    } else if (viewport.width === 375) {
      expect(paginationGeometry!.computed.gridTemplateColumns.split(' ').length).toBe(1)
      expect(paginationGeometry!.controls!.left).toBeGreaterThanOrEqual(paginationGeometry!.bar!.left - 0.5)
      expect(paginationGeometry!.end!.right).toBeLessThanOrEqual(paginationGeometry!.bar!.right + 0.5)
      expect(paginationGeometry!.meta!.whiteSpace).toBe('normal')
      expect(paginationGeometry!.meta!.height ?? 0).toBeGreaterThan(0)
    }
    expect(paginationGeometry!.computed.scrollWidth).toBeLessThanOrEqual((paginationGeometry!.computed.clientWidth ?? 0) + 0.5)
    expect(paginationGeometry!.select!.width).toBeGreaterThanOrEqual(90)
    expect(paginationGeometry!.select!.height).toBe(28)
    expect(paginationGeometry!.select!.fontSize).toBe('12px')
    expect(paginationGeometry!.total!.fontSize).toBe('12px')
    expect(paginationGeometry!.total!.fontWeight).toBe('600')
    expect(paginationGeometry!.range!.fontSize).toBe('12px')
    expect(paginationGeometry!.range!.fontWeight).toBe('600')
    expect(paginationGeometry!.meta!.fontSize).toBe('12px')
    expect(paginationGeometry!.meta!.fontWeight).toBe('400')
    expect(paginationGeometry!.text.total).toBe(`共 ${expectedListPage.body.orderSummary.totalOrders} 笔订单`)
    expect(paginationGeometry!.text.meta).toMatch(/^上次同步：\d{2}\/\d{2} \d{2}:\d{2} · 已同步$/)
    expect(paginationGeometry!.text.range).toBe(expectedOrderRangeText(expectedListPage.body.orderSummary))
    expect(paginationGeometry!.text.pageSize).toContain('每页')
    expect(paginationGeometry!.text.select).toBe('50 行')
    expect(paginationGeometry!.links.length).toBeGreaterThanOrEqual(3)
    expect(paginationGeometry!.links.every((link) => link.fontSize === '12px' && link.height === 32 && link.borderRadius === '6px')).toBe(true)
    expect(paginationGeometry!.links.some((link) => link.ariaLabel === '上一页' && link.ariaDisabled === 'true')).toBe(true)
    expect(paginationGeometry!.links.filter((link) => link.text === '1')[0]).toMatchObject({ ariaLabel: '第 1 页', ariaCurrent: 'page' })
    expect(viewportGeometry.stickyColumnsFitViewport).toBe(true)
    expect(viewportGeometry.amountTextFits).toBe(true)
    expect(viewportGeometry.amountLinesRightAligned).toBe(true)
    expect(viewportGeometry.purposeControlRightAligned).toBe(true)
    expect(viewportGeometry.purposeSelect?.width).toBe(88)
    expect(viewportGeometry.purposeTextNotClipped, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.purposeControlFitsCell).toBe(true)
    expect(viewportGeometry.purposeSelect?.flexShrink).toBe('0')
    expect(viewportGeometry.skuControlsFitCell).toBe(true)
    expect(viewportGeometry.l2SkuSingleLineFits, JSON.stringify(viewportGeometry)).toBe(true)
    expect(viewportGeometry.fulfillmentContentFitsCell).toBe(true)
    expect(viewportGeometry.unknownReceiptBadgePresent).toBe(false)
    expect(viewportGeometry.fulfillmentContent?.text).toContain('跨境备货')
    expect(viewportGeometry.suggestionFitsPurpose).toBe(true)
    expect(viewportGeometry.documentWidth).toBeLessThanOrEqual(viewport.width)
    await page.getByRole('combobox', { name: '商品属性' }).click()
    await expect(page.getByRole('option')).toHaveCount(5)
    const attributeOptions = await page.getByRole('option').evaluateAll((options) => options.map((option) => {
      const rect = option.getBoundingClientRect()
      const itemText = option.querySelector<HTMLElement>('.wrap-anywhere') ?? option
      const textRect = itemText.getBoundingClientRect()
      return { text: option.textContent?.trim() ?? '', width: rect.width, height: rect.height, left: rect.left, right: rect.right, scrollWidth: option.scrollWidth, clientWidth: option.clientWidth, textScrollWidth: itemText.scrollWidth, textClientWidth: itemText.clientWidth, textLeft: textRect.left, textRight: textRect.right, textTop: textRect.top, textBottom: textRect.bottom, textHeight: textRect.height }
    }))
    for (const label of ['全部属性', '跨境备货', '赠品', '耗材', '自用']) {
      const option = attributeOptions.find((item) => item.text === label)
      expect(option, `缺少商品属性选项 ${label}`).toBeTruthy()
      expect(option!.width).toBeGreaterThan(0)
      expect(option!.height).toBeGreaterThan(0)
      expect(option!.left, JSON.stringify(option)).toBeGreaterThanOrEqual(-0.5)
      expect(option!.right, JSON.stringify(option)).toBeLessThanOrEqual(viewport.width + 0.5)
      expect(option!.scrollWidth, JSON.stringify(option)).toBeLessThanOrEqual(option!.clientWidth + 0.5)
      expect(option!.textScrollWidth, JSON.stringify(option)).toBeLessThanOrEqual(option!.textClientWidth + 0.5)
      expect(option!.textLeft).toBeGreaterThanOrEqual(option!.left - 0.5)
      expect(option!.textRight).toBeLessThanOrEqual(option!.right + 0.5)
    }
    await writeFile(resolve(screenshotDirectory, `attribute-options-${viewport.width}.json`), `${JSON.stringify({ viewport: `${viewport.width}x${viewport.height}`, options: attributeOptions }, null, 2)}\n`)
    if (viewport.width === 1440 || viewport.width === 375) {
      for (const theme of ['light', 'dark'] as const) {
        await page.keyboard.press('Escape')
        await page.evaluate((value) => document.documentElement.classList.toggle('dark', value === 'dark'), theme)
        await page.getByRole('combobox', { name: '商品属性' }).click()
        await expect(page.getByRole('option')).toHaveCount(5)
        const liveBounds = await page.getByRole('option').evaluateAll((options) => options.map((option) => {
          const rect = option.getBoundingClientRect()
          return { left: rect.left, right: rect.right }
        }))
        expect(Math.min(...liveBounds.map((option) => option.left)), JSON.stringify({ viewport, theme, liveBounds })).toBeGreaterThanOrEqual(-0.5)
        expect(Math.max(...liveBounds.map((option) => option.right)), JSON.stringify({ viewport, theme, liveBounds })).toBeLessThanOrEqual(viewport.width + 0.5)
        await page.screenshot({ path: resolve(screenshotDirectory, `attribute-dropdown-${viewport.width}-${theme}.png`), fullPage: true, animations: 'disabled' })
      }
      await page.keyboard.press('Escape')
      await page.evaluate(() => document.documentElement.classList.remove('dark'))
    }
    await page.screenshot({ path: resolve(screenshotDirectory, `attribute-options-${viewport.width}x${viewport.height}.png`), animations: 'disabled' })
    await page.keyboard.press('Escape')
    await expect(page.getByRole('option')).toHaveCount(0)
    await page.getByTestId('procurement-filter-row').screenshot({ path: resolve(screenshotDirectory, `filter-row-${viewport.width}x${viewport.height}.png`), animations: 'disabled' })
    if (viewport.width >= 1280) {
      expect(viewportGeometry.suggestionDoesNotOverlapSelect).toBe(true)
      expect(viewportGeometry.tableWidth).toBe(viewportGeometry.tableScrollWidth)
      expect(Math.abs(viewportGeometry.dataColumnWidthTotal - ((viewportGeometry.tableWidth ?? 0) - 44))).toBeLessThan(1)
      if (viewport.width <= 1440) {
        expect(viewportGeometry.tableWidth).toBe(1400)
        expect(viewportGeometry.tableScrollWidth).toBeGreaterThan(viewportGeometry.tableScrollClientWidth ?? 0)
      } else expect(viewportGeometry.tableScrollWidth).toBe(viewportGeometry.tableScrollClientWidth)
    } else {
      expect(viewportGeometry.tableWidth).toBeGreaterThan(viewportGeometry.tableScrollClientWidth ?? 0)
      expect(viewportGeometry.tableWidth).toBe(1400)
      expect(viewportGeometry.tableScrollWidth).toBe(viewportGeometry.tableWidth)
    }
    expect(viewportGeometry.tableScrollbar.present).toBe((viewportGeometry.tableScrollWidth ?? 0) > (viewportGeometry.tableScrollClientWidth ?? 0))
    if (viewportGeometry.tableScrollbar.present) {
      expect(viewportGeometry.tableScrollbar.railHeight).toBe(8)
      expect(viewportGeometry.tableScrollbar.thumbHeight).toBe(8)
      expect(viewportGeometry.tableScrollbar.maxDrag).toBe((viewportGeometry.tableScrollWidth ?? 0) - (viewportGeometry.tableScrollClientWidth ?? 0))
    }
    if (viewport.width === 1440) {
      const rail = page.locator('[data-testid="procurement-orders-table-frame"] .table-horizontal-scrollbar')
      const tableViewport = page.locator('[data-testid="procurement-orders-table-scroll"] [data-slot="table-container"]')
      const maxScroll = await tableViewport.evaluate((element) => element.scrollWidth - element.clientWidth)
      await rail.focus()
      await page.keyboard.press('End')
      await expect.poll(() => tableViewport.evaluate((element) => element.scrollLeft)).toBe(maxScroll)
      await page.keyboard.press('Home')
      await expect.poll(() => tableViewport.evaluate((element) => element.scrollLeft)).toBe(0)
      const railBox = await rail.boundingBox()
      if (!railBox) throw new Error('采购表格横向 rail 缺失几何边界')
      await page.mouse.move(railBox.x + 8, railBox.y + 4)
      await page.mouse.down()
      await page.mouse.move(railBox.x + railBox.width - 1, railBox.y + 4, { steps: 5 })
      await page.mouse.up()
      await expect.poll(() => tableViewport.evaluate((element) => element.scrollLeft)).toBe(maxScroll)
      await tableViewport.evaluate((element) => { element.scrollLeft = 0 })
    }
    const viewportTableScroller = page.locator('[data-testid="procurement-orders-table-scroll"] [data-slot="table-container"]')
    await viewportTableScroller.evaluate((scroller) => { scroller.scrollLeft = scroller.scrollWidth })
    await page.evaluate(() => new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))))
    await page.screenshot({ path: resolve(screenshotDirectory, `order-group-scrolled-right-${viewport.width}x${viewport.height}.png`), animations: 'disabled' })
    if ([1440, 1280, 375, 1920].includes(viewport.width)) {
      await page.screenshot({ path: resolve(screenshotDirectory, `item316-procurement-${viewport.width}-light.png`), fullPage: true, animations: 'disabled' })
      if (viewport.width === 1440 || viewport.width === 375) {
        await page.evaluate(() => document.documentElement.classList.add('dark'))
        await page.screenshot({ path: resolve(screenshotDirectory, `item316-procurement-${viewport.width}-dark.png`), fullPage: true, animations: 'disabled' })
        await page.evaluate(() => document.documentElement.classList.remove('dark'))
      }
    }
    await viewportTableScroller.evaluate((scroller) => { scroller.scrollLeft = 0 })
    await page.evaluate(() => new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))))
    if (viewport.width === 1920) {
      const layoutEvidence = await page.evaluate(() => {
        const bounds = (element: Element | null) => {
          if (!(element instanceof HTMLElement)) return null
          const rect = element.getBoundingClientRect()
          const style = getComputedStyle(element)
          return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height, textAlign: style.textAlign }
        }
        const filterRow = document.querySelector('[data-testid="procurement-filter-row"]')
        const bulkBar = document.querySelector('[data-testid="procurement-bulk-actions"]')
        const headerTable = document.querySelector('[data-testid="procurement-orders-table-header"]')
        const filterControls = [...(filterRow?.querySelectorAll('input, [role="combobox"]') ?? [])].filter((element) => {
          const rect = element.getBoundingClientRect()
          return rect.width > 2 && rect.height > 2
        })
        const columns = [...(headerTable?.querySelectorAll('thead tr:first-child th') ?? [])]
        return {
          viewport: `${innerWidth}x${innerHeight}`,
          filterControls: filterControls.map((element) => bounds(element)),
          controlsDoNotOverlap: filterControls.slice(1).every((element, index) => element.getBoundingClientRect().left >= filterControls[index]!.getBoundingClientRect().right - 0.5),
          controlOrder: filterControls.map((element) => element.getAttribute('aria-label') ?? ''),
          controlTops: filterControls.map((element) => element.getBoundingClientRect().top),
          filterRow: { ...bounds(filterRow), scrollWidth: filterRow?.scrollWidth, clientWidth: filterRow?.clientWidth }, bulkBar: bounds(bulkBar),
          columns: { check: bounds(columns[0] ?? null), product: bounds(columns[1] ?? null), purpose: bounds(columns[4] ?? null), sku: bounds(columns[5] ?? null), fulfillment: bounds(columns[6] ?? null) },
          purposeSelect: bounds(document.querySelector('[data-testid="procurement-order-line"] [role="combobox"]')),
          purposeSuggestion: bounds(document.querySelector('[data-testid="procurement-order-line"] .suggest-btn')),
          purposeControlsDoNotOverlap: (() => {
            const selector = document.querySelector('[data-testid="procurement-order-line"] [role="combobox"]')
            const suggestion = document.querySelector('[data-testid="procurement-order-line"] .suggest-btn')
            if (!(selector instanceof HTMLElement) || !(suggestion instanceof HTMLElement)) return true
            const selectorRect = selector.getBoundingClientRect()
            const suggestionRect = suggestion.getBoundingClientRect()
            return selectorRect.bottom <= suggestionRect.top || selectorRect.right <= suggestionRect.left
          })(),
        }
      })
      await writeFile(resolve(screenshotDirectory, 'layout-evidence-1920.json'), `${JSON.stringify(layoutEvidence, null, 2)}\n`)
      expect(layoutEvidence.controlsDoNotOverlap).toBe(true)
      expect(layoutEvidence.filterRow!.height).toBeLessThanOrEqual(40)
      expect(layoutEvidence.controlOrder).toEqual(['下单日期起', '下单日期止', '关键词', '商品属性'])
      expect(Math.max(...layoutEvidence.controlTops) - Math.min(...layoutEvidence.controlTops)).toBeLessThanOrEqual(2)
      expect(layoutEvidence.bulkBar).toBeNull()
      expect(layoutEvidence.columns.check!.width).toBe(44)
      expect(layoutEvidence.columns.product!.width).toBeGreaterThan(layoutEvidence.columns.sku!.width)
      expect(layoutEvidence.columns.product!.width).toBeGreaterThan(layoutEvidence.columns.fulfillment!.width)
      expect(layoutEvidence.columns.purpose!.textAlign).toBe('center')
      expect(layoutEvidence.columns.sku!.textAlign).toBe('center')
      expect(layoutEvidence.columns.fulfillment!.textAlign).toBe('center')
      expect(layoutEvidence.columns.purpose!.width).toBe(96)
      expect(layoutEvidence.columns.sku!.width).toBe(120)
      expect(layoutEvidence.columns.fulfillment!.width).toBe(120)
      expect(layoutEvidence.purposeSelect!.width).toBe(88)
      expect(layoutEvidence.purposeControlsDoNotOverlap).toBe(true)
      const purposeTrigger = page.getByTestId('procurement-order-line').first().getByRole('combobox')
      await purposeTrigger.click()
      // 等待下拉选项全部挂载后再采集尺寸，避免菜单打开瞬间的渲染时序导致漏采首项。
      await expect(page.getByRole('option')).toHaveCount(5)
      const purposeOptions = await page.getByRole('option').evaluateAll((options) => options.map((option) => {
        const rect = option.getBoundingClientRect()
        return { text: option.textContent?.trim() ?? '', scrollWidth: option.scrollWidth, clientWidth: option.clientWidth, width: rect.width, height: rect.height }
      }))
      for (const expectedText of ['待判定', '跨境备货', '赠品', '耗材', '自用']) {
        const option = purposeOptions.find((item) => item.text === expectedText)
        expect(option, `缺少用途选项 ${expectedText}`).toBeTruthy()
        expect(option!.width).toBeGreaterThan(0)
        expect(option!.height).toBeGreaterThan(0)
        expect(option!.scrollWidth).toBeLessThanOrEqual(option!.clientWidth + 0.5)
      }
      await writeFile(resolve(screenshotDirectory, 'purpose-options-evidence-1920.json'), `${JSON.stringify({ viewport: '1920x1080', options: purposeOptions }, null, 2)}\n`)
      await page.screenshot({ path: resolve(screenshotDirectory, 'purpose-options-1920x1080.png'), animations: 'disabled' })
      await page.keyboard.press('Escape')
      await expect(page.getByRole('option')).toHaveCount(0)
      const logisticsTrigger = page.getByTestId('procurement-logistics-trigger').first()
      const logisticsTooltip = page.getByTestId('procurement-logistics-tooltip').first()
      await expect(logisticsTooltip).toBeHidden()
      await logisticsTrigger.hover()
      await expect(logisticsTooltip).toBeVisible()
      const logisticsAriaLabel = await logisticsTrigger.getAttribute('aria-label')
      expect(logisticsAriaLabel).toMatch(/^物流信息：.+/u)
      await expect(logisticsTooltip).toHaveText(logisticsAriaLabel!.replace(/^物流信息：/u, ''))
      const logisticsTooltipEvidence = await logisticsTooltip.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        const positioner = element.closest<HTMLElement>('[data-slot="tooltip-positioner"]')
        return { viewport: `${innerWidth}x${innerHeight}`, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, positionerZIndex: positioner ? getComputedStyle(positioner).zIndex : null }
      })
      expect(logisticsTooltipEvidence.positionerZIndex).toBe('50')
      expect(logisticsTooltipEvidence.left).toBeGreaterThanOrEqual(0)
      expect(logisticsTooltipEvidence.right).toBeLessThanOrEqual(1920)
      expect(logisticsTooltipEvidence.top).toBeGreaterThanOrEqual(0)
      expect(logisticsTooltipEvidence.bottom).toBeLessThanOrEqual(1080)
      await writeFile(resolve(screenshotDirectory, 'logistics-tooltip-evidence-1920.json'), `${JSON.stringify(logisticsTooltipEvidence, null, 2)}\n`)
      await page.screenshot({ path: resolve(screenshotDirectory, 'logistics-tooltip-1920x1080.png'), animations: 'disabled' })
      await page.mouse.move(10, 10)
      await expect(logisticsTooltip).toBeHidden()
      await logisticsTrigger.focus()
      await expect(logisticsTooltip).toBeVisible()
      const logisticsTriggerBox = await logisticsTrigger.boundingBox()
      expect(logisticsTriggerBox).not.toBeNull()
      await page.mouse.move(logisticsTriggerBox!.x + logisticsTriggerBox!.width / 2, logisticsTriggerBox!.y + logisticsTriggerBox!.height / 2)
      await page.mouse.move(10, 10)
      await expect(logisticsTooltip).toBeVisible()
      const focusTooltipEvidence = await logisticsTooltip.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        const trigger = document.querySelector<HTMLElement>('[data-testid="procurement-logistics-trigger"]')
        return { viewport: `${innerWidth}x${innerHeight}`, tooltipVisible: rect.width > 0 && rect.height > 0, triggerFocused: document.activeElement === trigger, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
      })
      await writeFile(resolve(screenshotDirectory, 'logistics-tooltip-focus-pointer-1920.json'), `${JSON.stringify(focusTooltipEvidence, null, 2)}\n`)
      await page.screenshot({ path: resolve(screenshotDirectory, 'logistics-tooltip-focus-pointer-1920x1080.png'), animations: 'disabled' })
      await page.keyboard.press('Escape')
      await expect(logisticsTooltip).toBeHidden()
    }
    await page.screenshot({path:resolve(screenshotDirectory,`list-${viewport.width}x${viewport.height}.png`),animations:'disabled'})
    const paginationBarLocator = page.getByTestId('procurement-pagination-bar')
    await paginationBarLocator.scrollIntoViewIfNeeded()
    await page.evaluate(() => new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))))
    await paginationBarLocator.screenshot({ path: resolve(screenshotDirectory, `pagination-bar-${viewport.width}x${viewport.height}.png`), animations: 'disabled' })
    await page.screenshot({ path: resolve(screenshotDirectory, `list-with-pagination-${viewport.width}x${viewport.height}.png`), fullPage: true, animations: 'disabled' })
    await page.evaluate(async () => {
      const main = document.querySelector<HTMLElement>('.main-column')
      if (main) main.scrollTop = 0
      await new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())))
    })
    if (viewport.width === 1280) {
      const tableGeometry = await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-scroll"]')
        const table = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table"]')
        const headerTable = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-header"]')
        const finalHeader = headerTable?.querySelector('thead th:last-child')
        const purpose = document.querySelector<HTMLElement>('[data-testid="procurement-order-line"] .procurement-purpose-select')
        const innerTableContainer = scroller?.querySelector<HTMLElement>('[data-slot="table-container"]')
        return { scrollerWidth: scroller?.clientWidth, scrollWidth: scroller?.scrollWidth, scrollerLeft: scroller?.getBoundingClientRect().left, viewportRight: scroller?.getBoundingClientRect().right, finalColumnRight: finalHeader?.getBoundingClientRect().right, tableLeft: table?.getBoundingClientRect().left, tableRight: table?.getBoundingClientRect().right, innerTableContainerWidth: innerTableContainer?.clientWidth, innerTableContainerScrollWidth: innerTableContainer?.scrollWidth, colWidths: [...(table?.querySelectorAll('colgroup col') ?? [])].map((col) => col.getBoundingClientRect().width), purposeWidth: purpose?.getBoundingClientRect().width, purposeText: purpose?.innerText.trim() }
      })
      await writeFile(resolve(screenshotDirectory, 'layout-evidence-1280.json'), `${JSON.stringify({ viewport: '1280x900', ...tableGeometry }, null, 2)}\n`)
      expect(tableGeometry.innerTableContainerScrollWidth).toBeGreaterThan(tableGeometry.innerTableContainerWidth ?? 0)
      expect(tableGeometry.purposeWidth).toBe(88)
      expect(tableGeometry.purposeText).toContain('跨境备货')
      const bodyTableScroller = page.locator('[data-testid="procurement-orders-table-scroll"] [data-slot="table-container"]')
      await bodyTableScroller.evaluate((scroller) => { scroller.scrollLeft = scroller.scrollWidth })
      await page.evaluate(() => new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))))
      const reachedFulfillment = await page.locator('[data-testid="procurement-orders-table-header"] thead th:last-child').evaluate((header) => {
        const bodyScroller = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-scroll"] [data-slot="table-container"]')!
        const headerScroller = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-header"]')?.closest<HTMLElement>('[data-slot="table-container"]')!
        const rect = header.getBoundingClientRect()
        const scrollRect = bodyScroller.getBoundingClientRect()
        return { left: rect.left, right: rect.right, scrollerLeft: scrollRect.left, scrollerRight: scrollRect.right, bodyScrollLeft: bodyScroller.scrollLeft, headerScrollLeft: headerScroller.scrollLeft }
      })
      expect(reachedFulfillment.left).toBeGreaterThanOrEqual(reachedFulfillment.scrollerLeft - 0.5)
      expect(reachedFulfillment.right).toBeLessThanOrEqual(reachedFulfillment.scrollerRight + 0.5)
      expect(reachedFulfillment.headerScrollLeft).toBe(reachedFulfillment.bodyScrollLeft)
      await page.locator('[data-testid="procurement-orders-table-scroll"] [data-slot="table-container"]').evaluate((scroller) => { scroller.scrollLeft = 0 })
    }
    // 纵向滚动页面 1100px 后主列表表头应冻结在顶栏下方并保持不透明，不被行内容透出。
    const stickyHeaderGeometry = await page.evaluate(async () => {
      const main = document.querySelector<HTMLElement>('.main-column')
      if (!main) throw new Error('缺少主内容滚动容器')
      main.scrollTop = 0
      await new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())))
      main.scrollTop = 1100
      await new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())))
      const header = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-sticky-header"]')
      const headerCell = header?.querySelector<HTMLElement>('thead th:nth-child(2)')
      const topbar = document.querySelector<HTMLElement>('.topbar')
      const frame = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-frame"]')
      const headerRect = header?.getBoundingClientRect()
      const topbarRect = topbar?.getBoundingClientRect()
      const frameRect = frame?.getBoundingClientRect()
      const headerStyle = header ? getComputedStyle(header) : null
      return {
        viewport: `${innerWidth}x${innerHeight}`,
        scrollTop: main.scrollTop,
        header: headerRect ? { left: headerRect.left, right: headerRect.right, top: headerRect.top, bottom: headerRect.bottom, height: headerRect.height } : null,
        topbar: topbarRect ? { top: topbarRect.top, bottom: topbarRect.bottom, height: topbarRect.height } : null,
        frame: frameRect ? { top: frameRect.top, bottom: frameRect.bottom } : null,
        headerCellBackground: headerCell ? getComputedStyle(headerCell).backgroundColor : null,
        headerBackground: headerStyle?.backgroundColor,
        headerPosition: headerStyle?.position,
        headerZIndex: headerStyle?.zIndex,
        expectedTop: innerWidth <= 850 ? 52 : 56,
      }
    })
    expect(stickyHeaderGeometry.scrollTop).toBeGreaterThanOrEqual(1000)
    expect(stickyHeaderGeometry.header).not.toBeNull()
    expect(stickyHeaderGeometry.topbar).not.toBeNull()
    expect(Math.abs((stickyHeaderGeometry.header?.top ?? 0) - stickyHeaderGeometry.expectedTop)).toBeLessThanOrEqual(1)
    expect(Math.abs((stickyHeaderGeometry.header?.top ?? 0) - (stickyHeaderGeometry.topbar?.bottom ?? 0))).toBeLessThanOrEqual(1)
    expect(stickyHeaderGeometry.headerPosition).toBe('sticky')
    expect(stickyHeaderGeometry.headerZIndex).toBe('30')
    expect(stickyHeaderGeometry.headerBackground).toBe('oklch(0.985 0 none)')
    expect(stickyHeaderGeometry.headerCellBackground).toBe('oklch(0.985 0 none)')
    expect(stickyHeaderGeometry.header?.bottom).toBeLessThanOrEqual((stickyHeaderGeometry.frame?.bottom ?? Number.POSITIVE_INFINITY) + 1)
    await writeFile(resolve(screenshotDirectory, `sticky-header-geometry-${viewport.width}.json`), `${JSON.stringify(stickyHeaderGeometry, null, 2)}\n`)
    await page.screenshot({ path: resolve(screenshotDirectory, `list-sticky-header-${viewport.width}x${viewport.height}.png`), animations: 'disabled' })
    await page.evaluate(async () => {
      const main = document.querySelector<HTMLElement>('.main-column')
      if (main) main.scrollTop = 0
      await new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())))
    })
    // 四视口覆盖默认展开、连续折叠两个订单、行隐藏与恢复，以及折叠不改变页脚/标签计数。
    const footerBeforeCollapse = await page.getByTestId('procurement-pagination-bar').innerText()
    const tabsBeforeCollapse = await page.getByTestId('procurement-order-tabs').innerText()
    const firstGroup = page.locator('[data-testid="procurement-order-group"]').first()
    const secondGroup = page.locator('[data-testid="procurement-order-group"]').nth(1)
    const firstCode = await firstGroup.getAttribute('data-order-code') ?? ''
    const secondCode = await secondGroup.getAttribute('data-order-code') ?? ''
    const firstOrderRows = page.locator(`[data-testid="procurement-order-line"][data-order-code="${firstCode}"]`)
    const secondOrderRows = page.locator(`[data-testid="procurement-order-line"][data-order-code="${secondCode}"]`)
    const firstOrderRowCount = await firstOrderRows.count()
    const secondOrderRowCount = await secondOrderRows.count()
    expect(firstOrderRowCount).toBeGreaterThan(0)
    expect(secondOrderRowCount).toBeGreaterThan(0)
    const firstToggle = firstGroup.getByTestId('procurement-order-collapse-trigger')
    const secondToggle = secondGroup.getByTestId('procurement-order-collapse-trigger')
    await expect(firstToggle).toHaveAttribute('aria-expanded', 'true')
    await expect(firstToggle).toHaveAttribute('aria-label', `折叠订单 ${firstCode} 的 ${firstOrderRowCount} 行`)
    await expect(secondToggle).toHaveAttribute('aria-expanded', 'true')
    await firstToggle.click()
    await expect(firstToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(firstToggle).toHaveAttribute('aria-label', `展开订单 ${firstCode} 的 ${firstOrderRowCount} 行`)
    await expect(firstOrderRows).toHaveCount(0)
    await expect(secondOrderRows).toHaveCount(secondOrderRowCount)
    await expect(firstGroup).toBeVisible()
    expect(await page.getByTestId('procurement-pagination-bar').innerText()).toBe(footerBeforeCollapse)
    expect(await page.getByTestId('procurement-order-tabs').innerText()).toBe(tabsBeforeCollapse)
    await firstToggle.focus()
    await page.keyboard.press('Enter')
    await expect(firstToggle).toHaveAttribute('aria-expanded', 'true')
    await expect(firstOrderRows).toHaveCount(firstOrderRowCount)
    await firstToggle.click()
    await expect(firstToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(firstOrderRows).toHaveCount(0)
    await secondToggle.click()
    await expect(secondToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(secondOrderRows).toHaveCount(0)
    await expect.poll(() => firstToggle.locator('.procurement-order-collapse-icon').evaluate((icon) => getComputedStyle(icon).transform)).not.toBe('none')
    const collapsedGeometry = await page.evaluate(() => {
      const groups = [...document.querySelectorAll<HTMLElement>('[data-testid="procurement-order-group"]')].slice(0, 2)
      const measure = (group: HTMLElement) => {
        const info = group.querySelector<HTMLElement>('[data-testid="procurement-order-group-info"]')
        const trigger = group.querySelector<HTMLElement>('[data-testid="procurement-order-collapse-trigger"]')
        const icon = trigger?.querySelector<HTMLElement>('.procurement-order-collapse-icon')
        const code = info?.querySelector<HTMLElement>('.order-group-code')
        const status = info?.querySelector<HTMLElement>('.order-group-status')
        const checkbox = group.querySelector<HTMLElement>(':scope > td:first-child [data-slot="checkbox"]')
        const groupRect = group.getBoundingClientRect()
        const triggerRect = trigger?.getBoundingClientRect()
        const infoRect = info?.getBoundingClientRect()
        const iconRect = icon?.getBoundingClientRect()
        const codeRect = code?.getBoundingClientRect()
        const statusRect = status?.getBoundingClientRect()
        const checkboxRect = checkbox?.getBoundingClientRect()
        const centerY = (rect: DOMRect | undefined) => rect ? rect.top + rect.height / 2 : null
        const headerCenterY = groupRect.top + groupRect.height / 2
        return {
          orderCode: group.dataset.orderCode ?? '',
          collapsed: group.dataset.collapsed ?? '',
          ariaExpanded: trigger?.getAttribute('aria-expanded') ?? '',
          ariaLabel: trigger?.getAttribute('aria-label') ?? '',
          triggerWidth: triggerRect?.width ?? 0,
          triggerHeight: triggerRect?.height ?? 0,
          triggerInsideInfo: Boolean(triggerRect && infoRect && triggerRect.left >= infoRect.left - 8.5 && triggerRect.right <= infoRect.right + 0.5 && triggerRect.top >= infoRect.top - 0.5 && triggerRect.bottom <= infoRect.bottom + 0.5),
          iconVisible: Boolean(iconRect && iconRect.width > 0 && iconRect.height > 0),
          iconClass: icon?.className ?? '',
          iconTransform: icon ? getComputedStyle(icon).transform : null,
          headerSingleLine: Boolean(info && code && codeRect && infoRect && infoRect.height <= 32 && Math.abs((codeRect.top + codeRect.height / 2) - (infoRect.top + infoRect.height / 2)) <= 2 && info.scrollWidth <= info.clientWidth),
          infoHeight: infoRect?.height ?? 0,
          centerlineDeltas: {
            chevron: centerY(triggerRect ?? undefined) === null ? null : Math.abs(centerY(triggerRect ?? undefined)! - headerCenterY),
            checkbox: centerY(checkboxRect ?? undefined) === null ? null : Math.abs(centerY(checkboxRect ?? undefined)! - headerCenterY),
            orderCode: centerY(codeRect ?? undefined) === null ? null : Math.abs(centerY(codeRect ?? undefined)! - headerCenterY),
            status: centerY(statusRect ?? undefined) === null ? null : Math.abs(centerY(statusRect ?? undefined)! - headerCenterY),
          },
        }
      }
      const firstRect = groups[0]?.getBoundingClientRect()
      const secondRect = groups[1]?.getBoundingClientRect()
      return {
        viewport: `${innerWidth}x${innerHeight}`,
        groups: groups.map(measure),
        consecutiveGap: firstRect && secondRect ? secondRect.top - firstRect.bottom : null,
        footer: document.querySelector<HTMLElement>('[data-testid="procurement-pagination-bar"]')?.innerText ?? '',
      }
    })
    expect(collapsedGeometry.groups).toHaveLength(2)
    expect(collapsedGeometry.groups.every((group) => group.collapsed === 'true' && group.ariaExpanded === 'false' && group.triggerInsideInfo && group.iconVisible && group.headerSingleLine)).toBe(true)
    expect(collapsedGeometry.groups.every((group) => group.triggerWidth >= 24 && group.triggerWidth <= 28 && group.triggerHeight >= 24 && group.triggerHeight <= 28)).toBe(true)
    expect(collapsedGeometry.groups.every((group) => Object.values(group.centerlineDeltas).every((delta) => delta !== null && delta <= 2))).toBe(true)
    expect(collapsedGeometry.groups.every((group) => group.iconClass.includes('is-collapsed') && group.iconTransform !== null && group.iconTransform !== 'none')).toBe(true)
    expect(collapsedGeometry.groups[0]!.ariaLabel).toBe(`展开订单 ${firstCode} 的 ${firstOrderRowCount} 行`)
    expect(collapsedGeometry.groups[1]!.ariaLabel).toBe(`展开订单 ${secondCode} 的 ${secondOrderRowCount} 行`)
    expect(Math.abs(collapsedGeometry.consecutiveGap ?? Number.POSITIVE_INFINITY)).toBeLessThanOrEqual(1)
    expect(Math.abs(collapsedGeometry.groups[0]!.infoHeight - collapsedGeometry.groups[1]!.infoHeight)).toBeLessThanOrEqual(1)
    expect(collapsedGeometry.footer).toBe(footerBeforeCollapse)
    await writeFile(resolve(screenshotDirectory, `collapsed-orders-geometry-${viewport.width}.json`), `${JSON.stringify(collapsedGeometry, null, 2)}\n`)
    await page.screenshot({ path: resolve(screenshotDirectory, `list-collapsed-${viewport.width}x${viewport.height}.png`), animations: 'disabled' })
    if (viewport.width === 1440 || viewport.width === 375) {
      await page.evaluate(() => document.documentElement.classList.add('dark'))
      await page.screenshot({ path: resolve(screenshotDirectory, `item317-collapsed-${viewport.width}-dark.png`), animations: 'disabled' })
      await page.evaluate(() => document.documentElement.classList.remove('dark'))
    }
    await firstToggle.click()
    await secondToggle.click()
    await expect(firstToggle).toHaveAttribute('aria-expanded', 'true')
    await expect(secondToggle).toHaveAttribute('aria-expanded', 'true')
    if (viewport.width === 1440 || viewport.width === 375) {
      await page.screenshot({ path: resolve(screenshotDirectory, `item317-expanded-${viewport.width}-light.png`), animations: 'disabled' })
      await page.evaluate(() => document.documentElement.classList.add('dark'))
      await page.screenshot({ path: resolve(screenshotDirectory, `item317-expanded-${viewport.width}-dark.png`), animations: 'disabled' })
      await page.evaluate(() => document.documentElement.classList.remove('dark'))
    }
    await expect(firstOrderRows).toHaveCount(firstOrderRowCount)
    await expect(secondOrderRows).toHaveCount(secondOrderRowCount)
    expect(await page.getByTestId('procurement-pagination-bar').innerText()).toBe(footerBeforeCollapse)
    await page.getByRole('tab',{name:/待关联 SKU/}).click()
    await expect(page.getByTestId('procurement-order-line').first()).toBeVisible()
    await page.screenshot({path:resolve(screenshotDirectory,`pending-pool-${viewport.width}x${viewport.height}.png`),animations:'disabled'})
  }
  await page.setViewportSize({width:1920,height:1080})
  await page.getByLabel('关键词', { exact: true }).fill(skuExternalOrderId)
  await expect(page.getByTestId('procurement-order-line').first()).toBeVisible()
  const firstRow = page.locator(`[data-line-id="${skuLineId}"]`)
  await expect(firstRow).toBeVisible()
  await expect(firstRow.getByRole('button', { name: '选 SKU', exact: true })).toHaveCount(0)
  await expect(firstRow.getByRole('button', { name: '快捷建档', exact: true })).toHaveCount(0)
  await expect(firstRow.getByRole('button', { name: '匹配SKU', exact: true })).toHaveCount(0)
  await expect(firstRow.getByRole('button', { name: '待选', exact: true })).toHaveCount(1)
  await firstRow.getByRole('button',{name:'待选', exact: true}).dispatchEvent('click')
  await expect(page.getByTestId('procurement-sku-drawer')).toBeVisible()
  await expect(page.getByTestId('procurement-sku-drawer')).toHaveAttribute('data-loading', 'false')
  await expect.poll(() => page.locator('.procurement-sku-popup').evaluate((element) => element.getBoundingClientRect().right)).toBeLessThanOrEqual(1921)
  const drawerEvidence = await page.evaluate(() => {
    const measure = (element: HTMLElement | null) => {
      if (!element) return null
      const rect = element.getBoundingClientRect()
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height }
    }
    const popup = document.querySelector<HTMLElement>('.procurement-sku-popup')
    const panel = document.querySelector<HTMLElement>('[data-testid="procurement-sku-drawer"]')
    const topQuickCreate = document.querySelector<HTMLElement>('[data-testid="procurement-drawer-top-quick-create"]')
    const snapshotBox = document.querySelector<HTMLElement>('[data-testid="procurement-snapshot-box"]')
    const popupStyle = popup ? getComputedStyle(popup) : null
    const containerStyle = popup?.parentElement ? getComputedStyle(popup.parentElement) : null
    return { viewport: `${innerWidth}x${innerHeight}`, documentWidth: document.documentElement.scrollWidth, viewportContainer: measure(popup?.parentElement ?? null), viewportDisplay: containerStyle?.display, viewportJustify: containerStyle?.justifyContent, popup: measure(popup), popupPosition: popupStyle?.position, popupLeft: popupStyle?.left, popupRight: popupStyle?.right, panel: measure(panel), topQuickCreate: measure(topQuickCreate), snapshotBox: measure(snapshotBox), topQuickCreateAboveSnapshot: Boolean(topQuickCreate && snapshotBox && topQuickCreate.getBoundingClientRect().bottom <= snapshotBox.getBoundingClientRect().top + 1) }
  })
  await writeFile(resolve(screenshotDirectory, 'drawer-evidence-1920.json'), `${JSON.stringify(drawerEvidence, null, 2)}\n`)
  expect(drawerEvidence.popup?.left).toBeGreaterThanOrEqual(0)
  expect(drawerEvidence.popup?.right).toBeLessThanOrEqual(1921)
  await expect(page.getByRole('button', { name: '关闭关联内部 SKU 弹窗' })).toHaveCSS('height', '28px')
  await expect(page.getByTestId('procurement-snapshot-box')).toBeVisible()
  await expect(page.getByTestId('procurement-sku-drawer')).toContainText('1688 ↗')
  await expect(page.locator('.procurement-sku-popup .remember-box label span')).toHaveCSS('font-size', '11px')
  const candidateCards = page.getByTestId('procurement-sku-candidates').locator('.sku-candidate-card')
  const hasCandidates = await candidateCards.count() > 0
  if (hasCandidates) {
    await candidateCards.first().locator('input[type="radio"]').check({ force: true })
    await expect(candidateCards.first()).toHaveAttribute('data-selected', 'true')
  } else {
    await expect(page.getByTestId('procurement-sku-empty-state')).toBeVisible()
  }
  for (const viewport of viewports) {
    await page.setViewportSize(viewport)
    if (viewport.width === 375) {
      const footerButtons = page.locator('.procurement-sku-popup .sku-modal-actions button')
      await expect(footerButtons).toHaveCount(4)
      const buttonGeometry = await footerButtons.evaluateAll((buttons) => buttons.map((button) => { const rect = button.getBoundingClientRect(); return { left: rect.left, right: rect.right, top: rect.top, width: rect.width } }))
      expect(Math.abs(buttonGeometry[0]!.width - buttonGeometry[1]!.width)).toBeLessThanOrEqual(1)
      expect(Math.abs(buttonGeometry[2]!.width - buttonGeometry[3]!.width)).toBeLessThanOrEqual(1)
      await writeFile(resolve(screenshotDirectory, 'drawer-footer-375.json'), `${JSON.stringify({ viewport: '375x812', buttons: buttonGeometry }, null, 2)}\n`)
    }
    await page.screenshot({path:resolve(screenshotDirectory,`drawer-${viewport.width}x${viewport.height}.png`),animations:'disabled'})
  }
  await page.setViewportSize({ width: 1920, height: 1080 })
  if (hasCandidates) {
    // 即使已有候选，也触发一次无匹配搜索以验证无匹配空态的「清空搜索」与「快捷建档」引导并打开建档弹窗。
    await page.getByLabel('全组织 SKU 搜索').fill(`__no-match-sku-${randomUUID()}__`)
    const emptySearch = page.waitForResponse((response) => response.request().method() === 'GET' && response.url().includes('/procurement/sku-search'))
    await page.getByTestId('procurement-sku-drawer').getByRole('button', { name: '搜索', exact: true }).click()
    expect((await emptySearch).status()).toBe(200)
    await expect(page.getByTestId('procurement-sku-drawer')).toHaveAttribute('data-loading', 'false')
  }
  await expect(page.getByTestId('procurement-sku-empty-state')).toBeVisible()
  await page.screenshot({ path: resolve(screenshotDirectory, 'drawer-no-match-1920x1080.png'), animations: 'disabled' })
  await page.getByTestId('procurement-sku-empty-state').getByRole('button', { name: '快捷建档', exact: true }).click()
  await expect(page.getByTestId('procurement-quick-create')).toBeVisible()
  await expect(page.getByTestId('procurement-quick-create')).toContainText('待补资料')
  await expect(page.getByTestId('procurement-quick-create')).not.toContainText('supplier_offers')
  await expect(page.getByLabel('商品中文名称')).toHaveAttribute('required', '')
  await page.getByLabel('商品中文名称').fill('')
  await page.getByRole('button', { name: '创建并关联' }).click()
  await expect(page.getByRole('alert')).toContainText('请填写商品中文名称')
  for (const viewport of viewports) {
    await page.setViewportSize(viewport)
    await page.screenshot({path:resolve(screenshotDirectory,`quick-create-${viewport.width}x${viewport.height}.png`),animations:'disabled'})
  }
  await page.getByRole('button',{name:'取消'}).click()
  await page.getByRole('button',{name:'关闭关联内部 SKU 弹窗'}).click()
  const memoryButton = page.getByTestId('procurement-actions').getByRole('button',{name:/映射记忆管理/})
  await memoryButton.scrollIntoViewIfNeeded()
  await memoryButton.click()
  await expect(page.getByTestId('procurement-memory-manager')).toBeVisible()
  await expect(page.getByTestId('procurement-memory-table-frame')).toBeVisible()
  await expect(page.getByTestId('procurement-memory-manager')).not.toContainText(/\b(active|inactive)\b/)
  expect(await page.locator('.memory-table-scroll').evaluate((element) => element.scrollWidth === element.clientWidth)).toBe(true)
  await expect(page.getByTestId('procurement-memory-footer')).toHaveCSS('background-color', 'oklch(0.985 0 none)')
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await expect(page.locator('html')).toHaveClass(/dark/)
  const darkProcurementSurfaces = await page.evaluate(() => {
    const background = (selector: string) => {
      const element = document.querySelector<HTMLElement>(selector)
      if (!element) throw new Error(`Missing dark-mode surface: ${selector}`)
      return getComputedStyle(element).backgroundColor
    }
    return {
      stickyHeader: background('.procurement-orders-table-sticky-header'),
      pagination: background('.procurement-pagination-bar'),
      dialogFooter: background('[data-testid="procurement-memory-footer"]'),
    }
  })
  expect(darkProcurementSurfaces.stickyHeader).not.toBe('rgb(250, 250, 250)')
  expect(darkProcurementSurfaces.pagination).not.toBe('rgb(250, 250, 250)')
  expect(darkProcurementSurfaces.dialogFooter).not.toBe('rgb(250, 250, 250)')
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
  for (const viewport of viewports) {
    await page.setViewportSize(viewport)
    await page.screenshot({path:resolve(screenshotDirectory,`memory-manager-${viewport.width}x${viewport.height}.png`),animations:'disabled'})
  }
  const comparisonBoardPath = resolve(screenshotDirectory, 'comparison-board.html')
  const batch2Image = pathToFileURL(resolve(process.cwd(), 'docs/system-framework/procurement-batch2-screenshots/05-unclassified-bulk-actions-1920x1080.png')).href
  const batch3Image = pathToFileURL(resolve(process.cwd(), 'docs/system-framework/procurement-batch3-approved-layout-1920x1080.png')).href
  const afterImage = pathToFileURL(resolve(screenshotDirectory, 'list-1920x1080.png')).href
  await writeFile(comparisonBoardPath, `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Item 176 采购样式基线与布局对照</title><style>*{box-sizing:border-box}body{margin:20px;font:14px/1.4 sans-serif;color:#262626}h1{font-size:20px;margin:0 0 4px}.note{margin:0 0 12px;color:#555}.comparison{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}figure{margin:0;border:1px solid #ddd;border-radius:8px;padding:8px}figcaption{font-weight:600;margin:0 0 6px}img{display:block;width:100%;height:auto;border:1px solid #eee}.evidence{display:flex;gap:12px;flex-wrap:wrap;margin:0 0 12px;padding:0;list-style:none}.evidence li{padding:4px 8px;border:1px solid #ddd;border-radius:6px;background:#fafafa}</style><h1>Item 176：采购筛选与表格布局对照</h1><p class="note">合成 E2E 数据实现与 Batch 2 参考及 Batch 3 批准布局同框核对。</p><ul class="evidence"><li>日期范围位于查询行首，全部筛选器无溢出</li><li>批量条零选择时仍独立可见，左侧计数、右侧操作</li><li>订单明细完整展开，冻结首两列保持悬停/选中底色</li><li>商品列加宽，SKU 与履约列收窄，履约列右对齐</li><li>Onest 字体阶梯、紧凑控件与无外层卡片按批准基线复核</li></ul><div class="comparison"><figure><figcaption>Batch 2 原型参考</figcaption><img src="${batch2Image}" alt="采购 Batch 2 原型参考"></figure><figure><figcaption>Batch 3 批准布局</figcaption><img src="${batch3Image}" alt="采购 Batch 3 批准布局"></figure><figure><figcaption>PR #280 当前分支</figcaption><img src="${afterImage}" alt="采购单页面新预览"></figure></div></html>`)
  await page.setViewportSize({width:2560,height:960})
  await page.goto(pathToFileURL(comparisonBoardPath).href)
  await page.screenshot({path:resolve(screenshotDirectory, 'comparison-board-2560x960.png'), animations:'disabled'})
  const settingsDatabase = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const settings = await settingsDatabase.query<{key:string;value:unknown}>(`select key,value from sellyond.platform_settings where key=any($1::text[]) order by key`,[['aliyun_captcha_enabled','invite_codes_required','ozon_order_sync_enabled','ozon_order_sync_interval_hours']])
    console.info('Item325 platform_settings after', JSON.stringify(settings.rows))
    expect(settings.rows).toEqual(platformSettingsBefore)
  } finally { await settingsDatabase.close() }
})

test('订单分组头「确认本单推荐 SKU」只批量确认 L1 精确推荐并持久化，无推荐时给出明确提示', async ({ page }) => {
  test.skip(!schemaReady, '021 migration is intentionally not applied in this task; run after owner review/application.')
  await login(page)
  await page.getByLabel('下单日期起').fill('1900-01-01')
  await page.getByLabel('下单日期止').fill('9999-12-31')
  const upload = await syntheticOrderWorkbook()
  await importSyntheticOrders(page, upload.bytes)
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  let orderCode = ''
  let externalOrderId = ''
  let expectedSkippedCount = 0
  const lineIds = { recommendedA: '', recommendedB: '', skipped: '', donor: '' }
  let targetSkuId = ''
  let targetSkuCode = ''
  try {
    const orderRows = await database.query<{ id: string; order_code: string; external_order_id: string; line_ids: string[] }>(
      `select o.id,o.order_code,o.external_order_id,array_agg(l.id order by l.source_row_number,l.id) line_ids
       from sellyond.procurement_orders o join sellyond.procurement_order_lines l
         on l.organization_id=o.organization_id and l.procurement_order_id=o.id
       where o.organization_id=$1 and o.external_order_id=any($2::text[]) and o.status<>'closed'
       group by o.id,o.order_code,o.external_order_id having count(*)>5 order by count(*) desc limit 1`,
      [fixture.organizationId, upload.orderIds],
    )
    const chosen = orderRows.rows[0]
    expect(chosen?.line_ids.length).toBeGreaterThanOrEqual(4)
    orderCode = chosen!.order_code
    externalOrderId = chosen!.external_order_id
    lineIds.recommendedA = chosen!.line_ids[0]!
    lineIds.recommendedB = chosen!.line_ids[1]!
    lineIds.skipped = chosen!.line_ids[2]!
    lineIds.donor = chosen!.line_ids[3]!
    expectedSkippedCount = chosen!.line_ids.length - 3
    expect((await fetchJson(page, '/procurement/purpose', 'PATCH', { lineIds: chosen!.line_ids, purpose: 'cross_border_stock' })).status).toBe(200)
    const created = await fetchJson<{ bundle: { skus: Array<{ id: string }> } }>(page, '/products', 'POST', { name: '订单头批量推荐确认合成 SKU', sourceKey: `order-confirm-${randomUUID()}`, skus: [{ variantAttributes: { 颜色: '橙' }, unitCode: 'pcs' }], supplierOffers: [] })
    expect(created.status).toBe(201)
    targetSkuId = created.body.bundle.skus[0]!.id
    const skuRows = await database.query<{ sku_code: string }>(`select sku_code from sellyond.skus where organization_id=$1 and id=$2`, [fixture.organizationId, targetSkuId])
    targetSkuCode = skuRows.rows[0]!.sku_code
    const donor = await database.query<{ updated_at: Date; external_product_id: string; external_sku_id: string }>(
      `select updated_at,external_product_id,external_sku_id from sellyond.procurement_order_lines where organization_id=$1 and id=$2`,
      [fixture.organizationId, lineIds.donor],
    )
    expect((await fetchJson(page, '/procurement/sku-confirmations', 'POST', {
      idempotencyKey: `order-confirm-donor-${randomUUID()}`,
      links: [{ lineId: lineIds.donor, skuId: targetSkuId, expectedUpdatedAt: donor.rows[0]!.updated_at.toISOString(), method: 'manual', remember: true }],
    })).status).toBe(200)
    // 让两条待确认行共享 donor 的来源身份以获得 memory_exact L1 推荐，第三条保留独立身份作为无推荐跳过行。
    await database.query(
      `update sellyond.procurement_order_lines set external_product_id=$3,external_sku_id=$4
       where organization_id=$1 and id=any($2::uuid[])`,
      [fixture.organizationId, [lineIds.recommendedA, lineIds.recommendedB], donor.rows[0]!.external_product_id, donor.rows[0]!.external_sku_id],
    )
  } finally { await database.close() }
  const candidateA = await fetchJson<{ level: number; candidates: Array<{ skuId: string; method: string }> }>(page, `/procurement/lines/${lineIds.recommendedA}/sku-candidates`)
  const candidateB = await fetchJson<{ level: number; candidates: Array<{ skuId: string; method: string }> }>(page, `/procurement/lines/${lineIds.recommendedB}/sku-candidates`)
  const candidateSkipped = await fetchJson<{ level: number; candidates: Array<{ skuId: string }> }>(page, `/procurement/lines/${lineIds.skipped}/sku-candidates`)
  expect(candidateA.body).toMatchObject({ level: 1, candidates: [{ skuId: targetSkuId, method: 'memory_exact' }] })
  expect(candidateB.body).toMatchObject({ level: 1, candidates: [{ skuId: targetSkuId, method: 'memory_exact' }] })
  expect(candidateSkipped.body.level).not.toBe(1)

  const openFilteredOrder = async () => {
    await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
    await page.getByLabel('下单日期起').fill('1900-01-01')
    await page.getByLabel('下单日期止').fill('9999-12-31')
    await page.getByLabel('关键词', { exact: true }).fill(externalOrderId)
    const group = page.locator(`[data-testid="procurement-order-group"]:has([data-order-header="${orderCode}"])`)
    await expect(group).toBeVisible({ timeout: e2eResponseTimeout })
    return group
  }
  await page.reload()
  let orderGroup = await openFilteredOrder()
  const confirmButton = orderGroup.getByRole('button', { name: '确认本单推荐 SKU', exact: true })
  await expect(confirmButton).toBeVisible()
  let releaseConfirmation = () => {}
  const confirmationGate = new Promise<void>((resolve) => { releaseConfirmation = resolve })
  let confirmationHeld = false
  const confirmUrlPattern = `**/api/organizations/${fixture.organizationId}/procurement/sku-confirmations`
  await page.route(confirmUrlPattern, async (route) => {
    if (route.request().method() === 'POST' && !confirmationHeld) {
      confirmationHeld = true
      await confirmationGate
    }
    await route.continue()
  })
  let confirmationResponse
  try {
    confirmationResponse = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/procurement/sku-confirmations'))
    await confirmButton.click()
    await expect.poll(() => confirmationHeld).toBe(true)
    await expect(orderGroup.getByRole('button', { name: '正在确认推荐…', exact: true })).toBeDisabled()
    releaseConfirmation()
    expect((await confirmationResponse).status()).toBe(200)
  } finally {
    releaseConfirmation()
    await page.unroute(confirmUrlPattern)
  }
  await expect(page.getByRole('status')).toContainText('已确认关联 2 行')
  await expect(page.getByRole('status')).toContainText(`其余 ${expectedSkippedCount} 行没有 L1 精确推荐，已跳过`)
  const linkedRowA = page.locator(`[data-line-id="${lineIds.recommendedA}"]`)
  const linkedRowB = page.locator(`[data-line-id="${lineIds.recommendedB}"]`)
  const compactCellA = linkedRowA.locator('.procurement-sku-cell')
  const compactCellB = linkedRowB.locator('.procurement-sku-cell')
  const compactTriggerA = compactCellA.getByRole('button', { name: '已匹配，重新关联内部 SKU' })
  const compactTriggerB = compactCellB.getByRole('button', { name: '已匹配，重新关联内部 SKU' })
  await expect(compactTriggerA).toBeVisible()
  await expect(compactTriggerA).toHaveText('已匹配')
  await expect(compactTriggerB).toBeVisible()
  await expect.poll(() => compactCellA.evaluate((cell) => cell.innerText.trim())).toBe('已匹配')
  await expect.poll(() => compactCellB.evaluate((cell) => cell.innerText.trim())).toBe('已匹配')
  await expect(page.getByRole('tooltip')).toBeHidden()
  await expect(page.getByRole('tooltip')).toBeHidden()
  await compactTriggerA.hover()
  await expect(page.getByRole('tooltip')).toBeVisible()
  await expect(page.getByRole('tooltip')).toContainText('订单头批量推荐确认合成 SKU')
  await expect(page.getByRole('tooltip')).toContainText(targetSkuCode)
  await compactTriggerA.focus()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('tooltip')).toBeHidden()
  await expect(page.locator(`[data-line-id="${lineIds.skipped}"]`)).not.toContainText('已关联')

  await page.reload()
  orderGroup = await openFilteredOrder()
  const linkedRow = page.locator(`[data-line-id="${lineIds.recommendedA}"]`)
  const matchTrigger = linkedRow.getByRole('button', { name: '已匹配，重新关联内部 SKU' })
  const matchPopover = page.getByRole('tooltip')
  await expect.poll(() => linkedRow.locator('.procurement-sku-cell').evaluate((cell) => cell.innerText.trim())).toBe('已匹配')
  await expect(matchTrigger).toBeVisible()
  await expect(matchPopover).toBeHidden()
  await expect(linkedRow.getByRole('button', { name: '更换', exact: true })).toHaveCount(0)
  await matchTrigger.focus()
  await expect(matchPopover).toBeVisible()
  await expect(matchPopover).toContainText(targetSkuCode)
  await page.keyboard.press('Escape')
  await expect(matchPopover).toBeHidden()
  // 已匹配徽标保留可点击行为，点击后继续打开关联内部 SKU 弹窗以更换绑定。
  await matchTrigger.click()
  await expect(page.getByTestId('procurement-sku-drawer')).toBeVisible()
  await expect(page.getByTestId('procurement-sku-drawer')).toHaveAttribute('data-loading', 'false')
  await page.getByRole('button', { name: '关闭关联内部 SKU 弹窗' }).click()
  await expect(page.getByTestId('procurement-sku-drawer')).toBeHidden()
  await linkedRowB.getByRole('button', { name: '已匹配，重新关联内部 SKU' }).focus()
  await expect(page.getByRole('tooltip')).toBeVisible()
  await expect(page.getByRole('tooltip')).toContainText('订单头批量推荐确认合成 SKU')
  await expect(page.getByRole('tooltip')).toContainText(targetSkuCode)
  await expect(page.locator(`[data-line-id="${lineIds.skipped}"]`)).toContainText('待选')
  await expect(page.locator(`[data-line-id="${lineIds.skipped}"]`).getByRole('button', { name: '待选', exact: true })).toBeVisible()
  const linkedSkuGeometry = await page.evaluate((lineId) => {
    const row = document.querySelector<HTMLElement>(`[data-line-id="${lineId}"]`)
    const cell = row?.querySelector<HTMLElement>('.procurement-sku-cell')
    const header = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-header"] thead th:nth-child(6)')
    const linkCell = cell?.querySelector<HTMLElement>('.sku-link-cell[data-tier="linked"]')
    const tier = cell?.querySelector<HTMLElement>('.sku-match-preview')
    const cellRect = cell?.getBoundingClientRect()
    const tierRect = tier?.getBoundingClientRect()
    const center = (rect: DOMRect | undefined) => rect ? (rect.left + rect.right) / 2 : null
    const centerY = (rect: DOMRect | undefined) => rect ? (rect.top + rect.bottom) / 2 : null
    return {
      headerAlign: header ? getComputedStyle(header).textAlign : null,
      cellAlign: cell ? getComputedStyle(cell).textAlign : null,
      linkFits: Boolean(linkCell && linkCell.scrollWidth <= linkCell.clientWidth + 0.5 && cell && cell.scrollWidth <= cell.clientWidth + 0.5),
      tierCentered: Boolean(cellRect && tierRect && Math.abs(center(tierRect)! - center(cellRect)!) <= 1 && Math.abs(centerY(tierRect)! - centerY(cellRect)!) <= 1),
      linkInsideCell: Boolean(cellRect && tierRect && tierRect.left >= cellRect.left - 0.5 && tierRect.right <= cellRect.right + 0.5),
    }
  }, lineIds.recommendedA)
  expect(linkedSkuGeometry.headerAlign).toBe('center')
  expect(linkedSkuGeometry.cellAlign).toBe('center')
  expect(linkedSkuGeometry.linkFits).toBe(true)
  expect(linkedSkuGeometry.tierCentered).toBe(true)
  expect(linkedSkuGeometry.linkInsideCell).toBe(true)

  let confirmationRequestCount = 0
  const countConfirmationRequests = (request: import('@playwright/test').Request) => {
    if (request.method() === 'POST' && request.url().includes('/procurement/sku-confirmations')) confirmationRequestCount += 1
  }
  page.on('request', countConfirmationRequests)
  try {
    await orderGroup.getByRole('button', { name: '确认本单推荐 SKU', exact: true }).click()
    await expect(page.getByRole('status')).toContainText(`订单 ${orderCode} 没有可确认的 L1 精确推荐 SKU（已跳过 ${expectedSkippedCount} 行）`)
    await expect(page.getByRole('status')).toContainText('请在明细行点击「待选」手动选择')
    await expect(page.locator(`[data-line-id="${lineIds.skipped}"]`)).toContainText('待选')
    expect(confirmationRequestCount).toBe(0)
  } finally {
    page.off('request', countConfirmationRequests)
  }
})

test('订单分组折叠支持键盘、单行订单与选择保持，且不改变页脚和页签计数', async ({ page }) => {
  await login(page)
  await page.getByLabel('下单日期起').fill('1900-01-01')
  await page.getByLabel('下单日期止').fill('9999-12-31')
  const upload = await syntheticOrderWorkbook()
  await importSyntheticOrders(page, upload.bytes)
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  let multiExternalId = ''
  let multiLineCount = 0
  let singleExternalId = ''
  try {
    const orderRows = await database.query<{ external_order_id: string; line_count: string }>(
      `select o.external_order_id,count(l.id)::text line_count
       from sellyond.procurement_orders o join sellyond.procurement_order_lines l
         on l.organization_id=o.organization_id and l.procurement_order_id=o.id
       where o.organization_id=$1 and o.external_order_id=any($2::text[]) and o.status<>'closed'
       group by o.external_order_id order by count(l.id) desc`,
      [fixture.organizationId, upload.orderIds],
    )
    const multi = orderRows.rows.find((row) => Number(row.line_count) >= 2)
    const single = orderRows.rows.find((row) => Number(row.line_count) === 1)
    expect(multi).toBeTruthy()
    expect(single).toBeTruthy()
    multiExternalId = multi!.external_order_id
    multiLineCount = Number(multi!.line_count)
    singleExternalId = single!.external_order_id
    const importedLines = await database.query<{ id: string }>(
      `select l.id from sellyond.procurement_order_lines l join sellyond.procurement_orders o
         on o.organization_id=l.organization_id and o.id=l.procurement_order_id
       where l.organization_id=$1 and o.external_order_id=any($2::text[])`,
      [fixture.organizationId, upload.orderIds],
    )
    expect(importedLines.rows.length).toBeGreaterThan(0)
    expect((await fetchJson(page, '/procurement/purpose', 'PATCH', { lineIds: importedLines.rows.map((row) => row.id), purpose: 'cross_border_stock' })).status).toBe(200)
  } finally { await database.close() }
  await page.reload()
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
  await page.getByLabel('下单日期起').fill('1900-01-01')
  await page.getByLabel('下单日期止').fill('9999-12-31')
  await page.getByLabel('关键词', { exact: true }).fill(multiExternalId)
  const orderGroup = page.locator('[data-testid="procurement-order-group"]').first()
  await expect(orderGroup).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByTestId('procurement-order-line')).toHaveCount(multiLineCount)
  const orderCode = await orderGroup.getAttribute('data-order-code') ?? ''
  const toggle = orderGroup.getByTestId('procurement-order-collapse-trigger')
  await expect(page.getByText(/展开\/收起/)).toHaveCount(0)
  const footerBefore = await page.getByTestId('procurement-pagination-bar').innerText()
  const tabsBefore = await page.getByTestId('procurement-order-tabs').innerText()

  const headerSelectAll = page.getByRole('checkbox', { name: '全选当前视图（最多 100 行）' })
  await headerSelectAll.focus()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(toggle).toBeFocused()
  const focusRing = await toggle.evaluate((element) => {
    const style = getComputedStyle(element)
    return { boxShadow: style.boxShadow, outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth }
  })
  expect(focusRing.boxShadow !== 'none' || (focusRing.outlineStyle !== 'none' && focusRing.outlineWidth !== '0px')).toBe(true)
  await page.keyboard.press('Enter')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(toggle).toHaveAttribute('aria-label', `展开订单 ${orderCode} 的 ${multiLineCount} 行`)
  await expect(page.getByTestId('procurement-order-line')).toHaveCount(0)
  expect(await page.getByTestId('procurement-pagination-bar').innerText()).toBe(footerBefore)
  expect(await page.getByTestId('procurement-order-tabs').innerText()).toBe(tabsBefore)
  await page.keyboard.press('Space')
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(toggle).toHaveAttribute('aria-label', `折叠订单 ${orderCode} 的 ${multiLineCount} 行`)
  await expect(page.getByTestId('procurement-order-line')).toHaveCount(multiLineCount)

  const orderCheckbox = orderGroup.getByRole('checkbox', { name: `选择订单 ${orderCode} 的可见行` })
  await toggle.click()
  await expect(page.getByTestId('procurement-order-line')).toHaveCount(0)
  await orderCheckbox.click()
  await expect(orderCheckbox).toHaveAttribute('aria-checked', 'true')
  await toggle.click()
  await expect(page.getByTestId('procurement-order-line')).toHaveCount(multiLineCount)
  for (const row of await page.getByTestId('procurement-order-line').all()) await expect(row).toHaveAttribute('data-state', 'selected')
  await toggle.click()
  await expect(page.getByTestId('procurement-order-line')).toHaveCount(0)
  await toggle.click()
  await expect(page.getByTestId('procurement-order-line')).toHaveCount(multiLineCount)
  for (const row of await page.getByTestId('procurement-order-line').all()) await expect(row).toHaveAttribute('data-state', 'selected')
  await orderCheckbox.click()
  await expect(orderCheckbox).toHaveAttribute('aria-checked', 'false')

  await toggle.click()
  await expect(page.getByTestId('procurement-order-line')).toHaveCount(0)
  await headerSelectAll.click()
  await expect(headerSelectAll).toHaveAttribute('aria-checked', 'true')
  await toggle.click()
  await expect(page.getByTestId('procurement-order-line')).toHaveCount(multiLineCount)
  for (const row of await page.getByTestId('procurement-order-line').all()) await expect(row).toHaveAttribute('data-state', 'selected')
  await headerSelectAll.click()
  await expect(headerSelectAll).toHaveAttribute('aria-checked', 'false')
  for (const row of await page.getByTestId('procurement-order-line').all()) await expect(row).not.toHaveAttribute('data-state', 'selected')

  await page.getByLabel('关键词', { exact: true }).fill(singleExternalId)
  const singleGroup = page.locator('[data-testid="procurement-order-group"]').first()
  await expect(singleGroup).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByTestId('procurement-order-line')).toHaveCount(1)
  const singleCode = await singleGroup.getAttribute('data-order-code') ?? ''
  const singleToggle = singleGroup.getByTestId('procurement-order-collapse-trigger')
  await expect(singleToggle).toHaveAttribute('aria-expanded', 'true')
  await expect(singleToggle).toHaveAttribute('aria-label', `折叠订单 ${singleCode} 的 1 行`)
  await singleToggle.click()
  await expect(singleToggle).toHaveAttribute('aria-expanded', 'false')
  await expect(singleToggle).toHaveAttribute('aria-label', `展开订单 ${singleCode} 的 1 行`)
  await expect(singleGroup).toBeVisible()
  await expect(page.getByTestId('procurement-order-line')).toHaveCount(0)
  await singleToggle.click()
  await expect(singleToggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByTestId('procurement-order-line')).toHaveCount(1)
  expect(await page.getByTestId('procurement-pagination-bar').innerText()).toContain('共 1 笔订单')
  expect(await page.getByTestId('procurement-pagination-bar').innerText()).toContain('第 1–1 笔，共 1 笔')

})

test('Item 326 采购单据两段独立 32px 页签满足几何、ARIA、键盘切换与三视口主题验收', async ({ page }) => {
  const item326ScreenshotDir = resolve(process.cwd(), 'test-results/item326-procurement-tabs-screenshots')
  await mkdir(item326ScreenshotDir, { recursive: true })
  await login(page)
  await expect(page.getByText('正在读取采购单据…', { exact: true })).toHaveCount(0, { timeout: e2eResponseTimeout })

  const scroller = page.getByTestId('procurement-order-tabs')
  const tablist = scroller.getByRole('tablist', { name: '采购单据状态' })
  await expect(tablist).toHaveCount(1)

  const overviewGroup = tablist.getByRole('group', { name: '订单总览与待办' })
  const lifecycleGroup = tablist.getByRole('group', { name: '订单生命周期状态' })
  await expect(overviewGroup).toHaveCount(1)
  await expect(lifecycleGroup).toHaveCount(1)
  await expect(overviewGroup.getByRole('tab')).toHaveCount(2)
  await expect(lifecycleGroup.getByRole('tab')).toHaveCount(4)

  const expectedOrder = ['全部订单', '待关联 SKU', '在途', '已收货', '交易成功', '交易关闭'] as const
  const allTabs = tablist.getByRole('tab')
  await expect(allTabs).toHaveCount(6)
  for (const [index, label] of expectedOrder.entries()) {
    await expect(allTabs.nth(index)).toContainText(label)
  }

  // 不加竖线、不加「待办：」「状态：」等前缀标签文字。
  const tablistText = await tablist.innerText()
  expect(tablistText).not.toMatch(/待办[:：]|状态[:：]|\|/)
  expect(await tablist.locator('> :not([data-slot="tab-indicator"])').count()).toBe(2)

  // 测量指定视口下的两段槽几何、页签高度、间距、按钮换行与文档溢出。
  const measureTabsGeometry = async () => page.evaluate(() => {
    const container = document.querySelector<HTMLElement>('[data-testid="procurement-order-tabs"]')!
    const list = container.querySelector<HTMLElement>('[role="tablist"]')!
    const groups = [...list.querySelectorAll<HTMLElement>('[role="group"]')]
    const tabs = [...list.querySelectorAll<HTMLElement>('[role="tab"]')]
    const activeTabs = tabs.filter((tab) => tab.getAttribute('aria-selected') === 'true')
    const actions = document.querySelector<HTMLElement>('[data-testid="procurement-actions"]')!
    const actionButtons = [...actions.querySelectorAll<HTMLElement>('button')]
    const leftRect = groups[0]!.getBoundingClientRect()
    const rightRect = groups[1]!.getBoundingClientRect()
    const containerRect = container.getBoundingClientRect()
    const actionsRect = actions.getBoundingClientRect()
    const listStyle = getComputedStyle(list)
    const leftStyle = getComputedStyle(groups[0]!)
    const rightStyle = getComputedStyle(groups[1]!)
    const firstTabStyle = getComputedStyle(tabs[0]!)
    const firstBadge = tabs[0]!.querySelector<HTMLElement>('[data-slot="badge"]')
    const firstBadgeStyle = firstBadge ? getComputedStyle(firstBadge) : null
    const closedTab = tabs[tabs.length - 1]!
    const closedRect = closedTab.getBoundingClientRect()
    const closedBadge = closedTab.querySelector<HTMLElement>('[data-slot="badge"]')
    const closedBadgeRect = closedBadge?.getBoundingClientRect()
    return {
      viewport: `${window.innerWidth}x${window.innerHeight}`,
      documentScrollWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
      scrollerScrollWidth: container.scrollWidth,
      scrollerClientWidth: container.clientWidth,
      scrollerScrollLeft: container.scrollLeft,
      scrollerRect: { left: containerRect.left, right: containerRect.right, top: containerRect.top, bottom: containerRect.bottom, width: containerRect.width, height: containerRect.height },
      actionsRect: { left: actionsRect.left, right: actionsRect.right, top: actionsRect.top, bottom: actionsRect.bottom, width: actionsRect.width, height: actionsRect.height },
      actionsButtonHeights: actionButtons.map((button) => Number(button.getBoundingClientRect().height.toFixed(2))),
      actionsButtonNoOverflow: actionButtons.every((button) => button.scrollWidth <= button.clientWidth + 0.5),
      tablistStyle: { display: listStyle.display, alignItems: listStyle.alignItems, gap: listStyle.gap, padding: listStyle.padding, backgroundColor: listStyle.backgroundColor, height: Number(list.getBoundingClientRect().height.toFixed(2)) },
      segmentCount: groups.length,
      segmentLabels: groups.map((group) => group.getAttribute('aria-label')),
      leftSegmentHeight: Number(leftRect.height.toFixed(2)),
      rightSegmentHeight: Number(rightRect.height.toFixed(2)),
      segmentGap: Number((rightRect.left - leftRect.right).toFixed(2)),
      leftSegmentBg: leftStyle.backgroundColor,
      rightSegmentBg: rightStyle.backgroundColor,
      leftSegmentRadius: leftStyle.borderRadius,
      rightSegmentRadius: rightStyle.borderRadius,
      leftSegmentPadding: leftStyle.padding,
      tabHeights: tabs.map((tab) => Number(tab.getBoundingClientRect().height.toFixed(2))),
      tabTops: tabs.map((tab) => Math.round(tab.getBoundingClientRect().top)),
      activeTabCount: activeTabs.length,
      activeTabHeight: activeTabs[0] ? Number(activeTabs[0].getBoundingClientRect().height.toFixed(2)) : null,
      activeTabBg: activeTabs[0] ? getComputedStyle(activeTabs[0]).backgroundColor : null,
      activeTabText: activeTabs[0]?.textContent?.trim() ?? null,
      firstTabStyle: { paddingLeft: firstTabStyle.paddingLeft, paddingRight: firstTabStyle.paddingRight, gap: firstTabStyle.gap, whiteSpace: firstTabStyle.whiteSpace, flexShrink: firstTabStyle.flexShrink, borderRadius: firstTabStyle.borderRadius },
      firstBadgeTabularNums: firstBadgeStyle?.fontVariantNumeric ?? null,
      closedTabText: closedTab.textContent?.trim() ?? '',
      closedTabFullyVisibleInScroller: closedRect.left >= containerRect.left - 0.5 && closedRect.right <= Math.min(containerRect.right, window.innerWidth) + 0.5,
      closedBadgeFullyVisibleInScroller: Boolean(closedBadgeRect && closedBadgeRect.left >= containerRect.left - 0.5 && closedBadgeRect.right <= Math.min(containerRect.right, window.innerWidth) + 0.5),
    }
  })

  // 1) 1440px Light 默认「全部订单」选中与几何验收 + 截图 1
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
  await expect(tablist.getByRole('tab', { name: /全部订单/ })).toHaveAttribute('aria-selected', 'true')
  const metrics1440Light = await measureTabsGeometry()
  expect(metrics1440Light.segmentCount).toBe(2)
  expect(metrics1440Light.segmentLabels).toEqual(['订单总览与待办', '订单生命周期状态'])
  expect(metrics1440Light.tablistStyle.backgroundColor).toBe('rgba(0, 0, 0, 0)')
  expect(metrics1440Light.tablistStyle.gap).toBe('10px')
  expect(metrics1440Light.segmentGap).toBeGreaterThanOrEqual(9.5)
  expect(metrics1440Light.segmentGap).toBeLessThanOrEqual(10.5)
  expect(metrics1440Light.leftSegmentHeight).toBeGreaterThanOrEqual(31.5)
  expect(metrics1440Light.leftSegmentHeight).toBeLessThanOrEqual(32.5)
  expect(metrics1440Light.rightSegmentHeight).toBeGreaterThanOrEqual(31.5)
  expect(metrics1440Light.rightSegmentHeight).toBeLessThanOrEqual(32.5)
  expect(metrics1440Light.leftSegmentRadius).toBe('8px')
  expect(metrics1440Light.rightSegmentRadius).toBe('8px')
  expect(metrics1440Light.leftSegmentBg).not.toBe('rgba(0, 0, 0, 0)')
  expect(metrics1440Light.rightSegmentBg).toBe(metrics1440Light.leftSegmentBg)
  expect(metrics1440Light.activeTabCount).toBe(1)
  expect(metrics1440Light.activeTabHeight).toBeGreaterThanOrEqual(27.5)
  expect(metrics1440Light.activeTabHeight).toBeLessThanOrEqual(28.5)
  expect(metrics1440Light.tabHeights.every((height) => height >= 27.5 && height <= 28.5)).toBe(true)
  expect(new Set(metrics1440Light.tabTops).size).toBe(1)
  expect(metrics1440Light.firstTabStyle).toMatchObject({ paddingLeft: '10px', paddingRight: '10px', gap: '6px', whiteSpace: 'nowrap', flexShrink: '0', borderRadius: '6px' })
  expect(metrics1440Light.firstBadgeTabularNums).toBe('tabular-nums')
  expect(metrics1440Light.scrollerScrollWidth).toBeLessThanOrEqual(metrics1440Light.scrollerClientWidth + 0.5)
  expect(metrics1440Light.scrollerRect.right).toBeLessThanOrEqual(metrics1440Light.actionsRect.left + 0.5)
  expect(Math.abs((metrics1440Light.scrollerRect.top + metrics1440Light.scrollerRect.height / 2) - (metrics1440Light.actionsRect.top + metrics1440Light.actionsRect.height / 2))).toBeLessThanOrEqual(2)
  expect(metrics1440Light.actionsButtonHeights.every((height) => height >= 31.5 && height <= 32.5)).toBe(true)
  expect(metrics1440Light.actionsButtonNoOverflow).toBe(true)
  expect(metrics1440Light.documentScrollWidth).toBeLessThanOrEqual(1440)
  await page.screenshot({ path: resolve(item326ScreenshotDir, 'item326-tabs-1440-light.png'), fullPage: false, animations: 'disabled' })

  // 2) 跨段单选互斥 + 请求与计数不变验证
  const ordersApiPath = `/api/organizations/${fixture.organizationId}/procurement/orders`
  const readBadgeCounts = async () => allTabs.evaluateAll((tabs) => tabs.map((tab) => tab.querySelector('[data-slot="badge"]')?.textContent?.trim() ?? ''))
  const initialBadgeCounts = await readBadgeCounts()
  const filterSequence: Array<{ label: string; filter: string }> = [
    { label: '待关联 SKU', filter: 'pending_sku' },
    { label: '在途', filter: 'in_transit' },
    { label: '已收货', filter: 'received' },
    { label: '交易成功', filter: 'successful' },
    { label: '交易关闭', filter: 'closed' },
    { label: '已收货', filter: 'received' },
  ]
  for (const step of filterSequence) {
    const responsePromise = page.waitForResponse((response) => response.request().method() === 'GET' && new URL(response.url()).pathname === ordersApiPath && new URL(response.url()).searchParams.get('filter') === step.filter, { timeout: e2eResponseTimeout })
    const targetTab = tablist.getByRole('tab', { name: new RegExp(step.label) })
    await targetTab.click()
    const response = await responsePromise
    expect(response.status()).toBe(200)
    await expect(page.getByText('正在读取采购单据…', { exact: true })).toHaveCount(0, { timeout: e2eResponseTimeout })
    await expect(targetTab).toHaveAttribute('aria-selected', 'true')
    await expect(tablist.locator('[role="tab"][aria-selected="true"]')).toHaveCount(1)
    expect(await readBadgeCounts()).toEqual(initialBadgeCounts)
  }

  // 3) 1440px Dark 右段「已收货」选中 + 截图 2
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await expect(page.locator('html')).toHaveClass(/dark/)
  await expect(tablist.getByRole('tab', { name: /已收货/ })).toHaveAttribute('aria-selected', 'true')
  const metrics1440Dark = await measureTabsGeometry()
  expect(metrics1440Dark.activeTabCount).toBe(1)
  expect(metrics1440Dark.activeTabBg).not.toBe(metrics1440Light.activeTabBg)
  expect(metrics1440Dark.leftSegmentHeight).toBeGreaterThanOrEqual(31.5)
  expect(metrics1440Dark.leftSegmentHeight).toBeLessThanOrEqual(32.5)
  expect(metrics1440Dark.rightSegmentHeight).toBeGreaterThanOrEqual(31.5)
  expect(metrics1440Dark.rightSegmentHeight).toBeLessThanOrEqual(32.5)
  await page.screenshot({ path: resolve(item326ScreenshotDir, 'item326-tabs-1440-dark.png'), fullPage: false, animations: 'disabled' })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))

  // 4) 键盘焦点流（从左到右）+ 可见焦点环 + 键盘跨段切换
  const allOrdersTab = tablist.getByRole('tab', { name: /全部订单/ })
  const resetAllPromise = page.waitForResponse((response) => response.request().method() === 'GET' && new URL(response.url()).pathname === ordersApiPath && new URL(response.url()).searchParams.get('filter') === 'all', { timeout: e2eResponseTimeout })
  await allOrdersTab.click()
  expect((await resetAllPromise).status()).toBe(200)
  await expect(page.getByText('正在读取采购单据…', { exact: true })).toHaveCount(0, { timeout: e2eResponseTimeout })

  // 通过 Tab 键进入 tablist 以激活 :focus-visible 样式，再用方向键从左到右跨段遍历。
  await page.locator('.page-tabs-list [role="tab"][aria-selected="true"]').focus()
  for (let presses = 0; presses < 12; presses += 1) {
    if (await allOrdersTab.evaluate((element) => document.activeElement === element)) break
    await page.keyboard.press('Tab')
  }
  await expect(allOrdersTab).toBeFocused()
  const keyboardOrderVisited: string[] = []
  const keyboardFocusRingsVisible: boolean[] = []
  for (let index = 0; index < expectedOrder.length; index += 1) {
    if (index > 0) await page.keyboard.press('ArrowRight')
    const expectedTab = allTabs.nth(index)
    await expect(expectedTab).toBeFocused()
    const focusInfo = await expectedTab.evaluate((element) => {
      const style = getComputedStyle(element)
      return {
        text: element.textContent?.trim() ?? '',
        hasRing: style.boxShadow !== 'none' || (style.outlineStyle !== 'none' && style.outlineWidth !== '0px'),
      }
    })
    keyboardOrderVisited.push(focusInfo.text)
    keyboardFocusRingsVisible.push(focusInfo.hasRing)
    expect(focusInfo.hasRing, `${expectedOrder[index]} 应显示可见焦点环`).toBe(true)
  }
  // 在最右端「交易关闭」上按 Enter 跨段切换，再按 ArrowLeft + Enter 回到「全部订单」。
  const keyboardClosedPromise = page.waitForResponse((response) => response.request().method() === 'GET' && new URL(response.url()).pathname === ordersApiPath && new URL(response.url()).searchParams.get('filter') === 'closed', { timeout: e2eResponseTimeout })
  await page.keyboard.press('Enter')
  expect((await keyboardClosedPromise).status()).toBe(200)
  await expect(tablist.getByRole('tab', { name: /交易关闭/ })).toHaveAttribute('aria-selected', 'true')
  await expect(tablist.locator('[role="tab"][aria-selected="true"]')).toHaveCount(1)
  await page.keyboard.press('Home')
  await expect(allOrdersTab).toBeFocused()
  const keyboardAllPromise = page.waitForResponse((response) => response.request().method() === 'GET' && new URL(response.url()).pathname === ordersApiPath && new URL(response.url()).searchParams.get('filter') === 'all', { timeout: e2eResponseTimeout })
  await page.keyboard.press('Space')
  expect((await keyboardAllPromise).status()).toBe(200)
  await expect(allOrdersTab).toHaveAttribute('aria-selected', 'true')
  await expect(tablist.locator('[role="tab"][aria-selected="true"]')).toHaveCount(1)
  await expect(page.getByText('正在读取采购单据…', { exact: true })).toHaveCount(0, { timeout: e2eResponseTimeout })
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())

  // 5) 1280px Light 窄桌面同行/无折行 + 截图 3
  await page.setViewportSize({ width: 1280, height: 900 })
  const metrics1280Light = await measureTabsGeometry()
  expect(metrics1280Light.leftSegmentHeight).toBeGreaterThanOrEqual(31.5)
  expect(metrics1280Light.leftSegmentHeight).toBeLessThanOrEqual(32.5)
  expect(metrics1280Light.rightSegmentHeight).toBeGreaterThanOrEqual(31.5)
  expect(metrics1280Light.rightSegmentHeight).toBeLessThanOrEqual(32.5)
  expect(metrics1280Light.activeTabHeight).toBeGreaterThanOrEqual(27.5)
  expect(metrics1280Light.activeTabHeight).toBeLessThanOrEqual(28.5)
  expect(metrics1280Light.segmentGap).toBeGreaterThanOrEqual(9.5)
  expect(metrics1280Light.segmentGap).toBeLessThanOrEqual(10.5)
  expect(metrics1280Light.scrollerRect.right).toBeLessThanOrEqual(metrics1280Light.actionsRect.left + 0.5)
  expect(Math.abs((metrics1280Light.scrollerRect.top + metrics1280Light.scrollerRect.height / 2) - (metrics1280Light.actionsRect.top + metrics1280Light.actionsRect.height / 2))).toBeLessThanOrEqual(2)
  expect(metrics1280Light.actionsButtonHeights.every((height) => height >= 31.5 && height <= 32.5)).toBe(true)
  expect(metrics1280Light.actionsButtonNoOverflow).toBe(true)
  expect(metrics1280Light.documentScrollWidth).toBeLessThanOrEqual(1280)
  await page.screenshot({ path: resolve(item326ScreenshotDir, 'item326-tabs-1280-light.png'), fullPage: false, animations: 'disabled' })

  // 6) 375px Light 起点 / 终点 + Dark 起点（截图 4、5、6）
  await page.setViewportSize({ width: 375, height: 812 })
  await scroller.evaluate((element) => { element.scrollLeft = 0 })
  const metrics375Start = await measureTabsGeometry()
  expect(metrics375Start.leftSegmentHeight).toBeGreaterThanOrEqual(31.5)
  expect(metrics375Start.leftSegmentHeight).toBeLessThanOrEqual(32.5)
  expect(metrics375Start.rightSegmentHeight).toBeGreaterThanOrEqual(31.5)
  expect(metrics375Start.rightSegmentHeight).toBeLessThanOrEqual(32.5)
  expect(metrics375Start.activeTabHeight).toBeGreaterThanOrEqual(27.5)
  expect(metrics375Start.activeTabHeight).toBeLessThanOrEqual(28.5)
  expect(metrics375Start.segmentGap).toBeGreaterThanOrEqual(9.5)
  expect(metrics375Start.segmentGap).toBeLessThanOrEqual(10.5)
  expect(new Set(metrics375Start.tabTops).size).toBe(1)
  expect(metrics375Start.scrollerRect.bottom).toBeLessThanOrEqual(metrics375Start.actionsRect.top + 1)
  expect(metrics375Start.scrollerScrollWidth).toBeGreaterThan(metrics375Start.scrollerClientWidth)
  expect(metrics375Start.documentScrollWidth).toBeLessThanOrEqual(375)
  await page.screenshot({ path: resolve(item326ScreenshotDir, 'item326-tabs-375-light-start.png'), fullPage: false, animations: 'disabled' })

  await scroller.evaluate((element) => { element.scrollLeft = element.scrollWidth })
  const metrics375End = await measureTabsGeometry()
  expect(metrics375End.scrollerScrollLeft).toBeGreaterThan(0)
  expect(metrics375End.documentScrollWidth).toBeLessThanOrEqual(375)
  expect(metrics375End.closedTabFullyVisibleInScroller).toBe(true)
  expect(metrics375End.closedBadgeFullyVisibleInScroller).toBe(true)
  expect(metrics375End.closedTabText).toMatch(/^交易关闭\s*\d+$/)
  await page.screenshot({ path: resolve(item326ScreenshotDir, 'item326-tabs-375-light-end.png'), fullPage: false, animations: 'disabled' })

  await scroller.evaluate((element) => { element.scrollLeft = 0 })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await expect(page.locator('html')).toHaveClass(/dark/)
  const metrics375DarkStart = await measureTabsGeometry()
  expect(metrics375DarkStart.documentScrollWidth).toBeLessThanOrEqual(375)
  await page.screenshot({ path: resolve(item326ScreenshotDir, 'item326-tabs-375-dark-start.png'), fullPage: false, animations: 'disabled' })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))

  const summary = {
    keyboardOrderVisited,
    keyboardFocusRingsVisible,
    metrics1440Light,
    metrics1440Dark,
    metrics1280Light,
    metrics375Start,
    metrics375End,
    metrics375DarkStart,
  }
  await writeFile(resolve(item326ScreenshotDir, 'item326-tabs-metrics.json'), `${JSON.stringify(summary, null, 2)}\n`)
  console.info('Item326 two-segment tabs metrics', JSON.stringify(summary))
})

/** 生成最小合法实色 PNG 字节（含标准 CRC32），用于在 E2E 内存对象存储中验证真实商品主图加载与 CSP 合规性。 */
function buildSyntheticPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = (buffer: Buffer) => {
    let c = 0xffffffff
    for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length, 0)
    const typeBuf = Buffer.from(type, 'ascii')
    const crcBuf = Buffer.alloc(4)
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
    return Buffer.concat([length, typeBuf, data, crcBuf])
  }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const raw = Buffer.alloc(height * (1 + width * 3))
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 3)
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3
      const border = x < 3 || y < 3 || x >= width - 3 || y >= height - 3
      const knitStripe = ((x + y) % 8) < 2
      raw[px] = border ? 156 : knitStripe ? Math.min(255, rgb[0] + 18) : rgb[0]
      raw[px + 1] = border ? 104 : knitStripe ? Math.min(255, rgb[1] + 14) : rgb[1]
      raw[px + 2] = border ? 108 : knitStripe ? Math.min(255, rgb[2] + 14) : rgb[2]
    }
  }
  const idat = deflateSync(raw)
  return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))])
}

test('Item328: 关联内部 SKU 三段式居中弹窗、真实缩略图、规格清洗、同款 7 SKU 展开、冲突提示与多视口截图', async ({ page }) => {
  test.skip(!schemaReady, '021 migration is intentionally not applied in this task; run after owner review/application.')
  const item328ScreenshotDir = resolve(process.cwd(), 'test-results/item328-sku-modal-screenshots')
  await mkdir(item328ScreenshotDir, { recursive: true })
  await login(page)

  // 1) 创建 1 个含 7 个颜色变体的秋冬针织帽商品（上传真实 PNG 主图）+ 1 个无图默认规格商品（用于验证降级占位与无裸字“图”）
  const uniqueTag = randomUUID().slice(0, 6).toUpperCase()
  const hatName = `秋冬保暖针织帽 ${uniqueTag}`
  const noImageHatName = `秋冬保暖针织帽基础款 ${uniqueTag}`
  const createdHat = await fetchJson<{ bundle: { product: { id: string; product_code: string }; skus: Array<{ id: string; sku_code: string }> } }>(
    page,
    '/products',
    'POST',
    {
      name: hatName,
      sourceKey: `item328-hat-${uniqueTag}`,
      skus: [
        { variantAttributes: { 颜色: '黑色' }, unitCode: '顶', barcode: `6932801${uniqueTag}` },
        { variantAttributes: { 颜色: '藏青色' }, unitCode: '顶', barcode: `6932802${uniqueTag}` },
        { variantAttributes: { 颜色: '米白色' }, unitCode: '顶', barcode: `6932803${uniqueTag}` },
        { variantAttributes: { 颜色: '浅灰色' }, unitCode: '顶', barcode: `6932804${uniqueTag}` },
        { variantAttributes: { 颜色: '卡其色' }, unitCode: '顶', barcode: `6932805${uniqueTag}` },
        { variantAttributes: { 颜色: '焦糖色' }, unitCode: '顶', barcode: `6932806${uniqueTag}` },
        // 刻意写入带杂乱分隔符的“颜色--豆沙色”，验证弹窗规格芯片清洗为“颜色：豆沙色”
        { variantAttributes: { 规格: '颜色--豆沙色' }, unitCode: '顶', barcode: `6932807${uniqueTag}` },
      ],
      supplierOffers: [],
    },
  )
  expect(createdHat.status).toBe(201)
  const hatProductId = createdHat.body.bundle.product.id
  expect(createdHat.body.bundle.skus).toHaveLength(7)

  const pngBytes = buildSyntheticPng(48, 48, [198, 134, 140])
  const uploadResult = await page.evaluate(async ({ orgId, prodId, bytes }) => {
    const form = new FormData()
    form.append('file', new File([new Uint8Array(bytes)], 'hat-primary.png', { type: 'image/png' }))
    form.append('sortOrder', '0')
    const response = await fetch(`/api/organizations/${orgId}/products/${prodId}/media`, {
      method: 'POST',
      credentials: 'same-origin',
      body: form,
    })
    return { status: response.status, body: await response.json() }
  }, { orgId: fixture.organizationId, prodId: hatProductId, bytes: [...pngBytes] })
  expect(uploadResult.status).toBe(201)

  const createdFallback = await fetchJson<{ bundle: { product: { id: string }; skus: Array<{ id: string }> } }>(
    page,
    '/products',
    'POST',
    {
      name: noImageHatName,
      sourceKey: `item328-fallback-${uniqueTag}`,
      skus: [{ variantAttributes: {}, unitCode: '顶' }],
      supplierOffers: [],
    },
  )
  expect(createdFallback.status).toBe(201)

  // 2) 导入合成采购单，并把其中两行设置为本测试针织帽（豆沙色）+ 跨境备货，供默认打开、同款展开与“确认并下一条”验证
  const upload = await syntheticOrderWorkbook()
  await importSyntheticOrders(page, upload.bytes)
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  let primaryLineId = ''
  let nextLineId = ''
  let targetExternalOrderId = ''
  try {
    const orderRows = await database.query<{ external_order_id: string; line_ids: string[] }>(
      `select o.external_order_id, array_agg(l.id order by l.source_row_number, l.id) line_ids
       from sellyond.procurement_order_lines l
       join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id
       where l.organization_id=$1 and o.external_order_id=any($2::text[]) and o.status<>'closed'
       group by o.id, o.external_order_id
       having count(*) >= 2
       order by o.external_order_id limit 1`,
      [fixture.organizationId, upload.orderIds],
    )
    expect(orderRows.rows[0]?.line_ids.length).toBeGreaterThanOrEqual(2)
    const chosenLines = orderRows.rows[0]!.line_ids
    primaryLineId = chosenLines[0]!
    nextLineId = chosenLines[1]!
    targetExternalOrderId = orderRows.rows[0]!.external_order_id
    expect((await fetchJson(page, '/procurement/purpose', 'PATCH', {
      lineIds: chosenLines,
      purpose: 'cross_border_stock',
    })).status).toBe(200)
    await database.query(
      `update sellyond.procurement_order_lines
       set external_product_title=$3, external_spec_text=$4, updated_at=now()
       where organization_id=$1 and id=any($2::uuid[])`,
      [fixture.organizationId, [primaryLineId, nextLineId], `${hatName} 冬季加厚`, '颜色:豆沙色'],
    )
  } finally { await database.close() }

  // 3) 1440px Light 默认打开态校验 + 截图 1
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.reload()
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible({ timeout: e2eResponseTimeout })
  await page.getByLabel('下单日期起').fill('1900-01-01')
  await page.getByLabel('下单日期止').fill('9999-12-31')
  await page.getByLabel('关键词', { exact: true }).fill(targetExternalOrderId)
  const targetRow = page.locator(`[data-line-id="${primaryLineId}"]`)
  await expect(targetRow).toBeVisible({ timeout: e2eResponseTimeout })
  await targetRow.getByRole('button', { name: '待选', exact: true }).click()

  const modal = page.locator('.procurement-sku-popup')
  await expect(modal).toBeVisible()
  await expect(page.getByTestId('procurement-sku-drawer')).toHaveAttribute('data-loading', 'false')
  await expect(page.getByTestId('procurement-snapshot-spec')).toContainText('豆沙色')
  await expect(page.getByTestId('procurement-sku-list-heading')).toHaveText('相似推荐')
  await expect(page.getByPlaceholder('搜索 SKU 编码、商品名称、规格或条码')).toBeVisible()

  // 文案去技术化：全弹窗不得出现内部术语或裸字“图”
  const modalText = await modal.innerText()
  expect(modalText).not.toMatch(/supplier_offers|sku_id|product_id|\bL1\b|\bL2\b|\bL3\b/)
  expect(modalText).toContain('记住来源规格映射')
  expect(modalText).toContain('下次导入相同来源规格时自动匹配此 SKU，不会修改供应商报价。')
  expect(modalText).toContain('颜色：豆沙色')
  expect(modalText).toContain('规格命中：豆沙色')
  expect(modalText).toContain('默认规格')
  expect(await modal.locator('.sku-candidate-thumbnail').evaluateAll((nodes) => nodes.some((node) => node.textContent?.trim() === '图'))).toBe(false)

  // 验证真实主图加载成功（naturalWidth > 0）以及无图商品降级为中性图标占位框
  const primaryImg = modal.locator('.sku-candidate-thumb-img').first()
  await expect(primaryImg).toBeVisible()
  await expect.poll(() => primaryImg.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)
  await expect(modal.getByTestId('sku-thumb-fallback').first()).toBeVisible()
  await expect(modal.getByTestId('sku-thumb-fallback').first().locator('svg')).toHaveCount(1)

  // 确认未选中时确认按钮禁用，且弹窗尺寸/搜索位置/无底部大空白符合三段式规范
  await expect(modal.getByRole('button', { name: '确认关联', exact: true })).toBeDisabled()
  await expect(modal.getByRole('button', { name: '确认并下一条', exact: true })).toBeDisabled()
  const layout1440 = await page.evaluate(() => {
    const popup = document.querySelector<HTMLElement>('.procurement-sku-popup')!
    const closeBtn = popup.querySelector<HTMLElement>('.procurement-sku-close')!
    const snapshot = document.querySelector<HTMLElement>('[data-testid="procurement-snapshot-box"]')!
    const search = document.querySelector<HTMLElement>('[data-testid="procurement-sku-search-bar"]')!
    const list = document.querySelector<HTMLElement>('[data-testid="procurement-sku-list-scroll"]')!
    const footer = document.querySelector<HTMLElement>('[data-testid="procurement-sku-footer"]')!
    const popupRect = popup.getBoundingClientRect()
    const closeRect = closeBtn.getBoundingClientRect()
    const snapshotRect = snapshot.getBoundingClientRect()
    const searchRect = search.getBoundingClientRect()
    const listRect = list.getBoundingClientRect()
    const footerRect = footer.getBoundingClientRect()
    return {
      width: popupRect.width,
      height: popupRect.height,
      closeInTopRight: closeRect.top >= popupRect.top && closeRect.bottom <= snapshotRect.top + 4 && closeRect.left > popupRect.left + popupRect.width / 2,
      searchBelowSnapshot: searchRect.top >= snapshotRect.bottom - 1 && searchRect.bottom <= listRect.top + 1,
      footerInsidePopup: footerRect.bottom <= popupRect.bottom + 1,
      documentOverflow: document.documentElement.scrollWidth > window.innerWidth,
      popupOverflow: popup.scrollWidth > popup.clientWidth + 1,
    }
  })
  expect(layout1440.width).toBeGreaterThanOrEqual(720)
  expect(layout1440.width).toBeLessThanOrEqual(820)
  expect(layout1440.height).toBeLessThanOrEqual(720)
  expect(layout1440.closeInTopRight).toBe(true)
  expect(layout1440.searchBelowSnapshot).toBe(true)
  expect(layout1440.footerInsidePopup).toBe(true)
  expect(layout1440.documentOverflow).toBe(false)
  expect(layout1440.popupOverflow).toBe(false)
  await page.screenshot({ path: resolve(item328ScreenshotDir, 'item328-1440-light-default.png'), fullPage: false, animations: 'disabled' })

  // 4) 1280px Light 默认打开态校验 + 截图 5
  await page.setViewportSize({ width: 1280, height: 800 })
  const overflow1280 = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth > window.innerWidth,
    popup: (document.querySelector<HTMLElement>('.procurement-sku-popup')?.scrollWidth ?? 0) > (document.querySelector<HTMLElement>('.procurement-sku-popup')?.clientWidth ?? 0) + 1,
  }))
  expect(overflow1280.doc).toBe(false)
  expect(overflow1280.popup).toBe(false)
  await page.screenshot({ path: resolve(item328ScreenshotDir, 'item328-1280-light-default.png'), fullPage: false, animations: 'disabled' })

  // 5) 375px Light 移动端打开态校验 + 截图 6
  await page.setViewportSize({ width: 375, height: 812 })
  const layout375 = await page.evaluate(() => {
    const popup = document.querySelector<HTMLElement>('.procurement-sku-popup')!
    const rect = popup.getBoundingClientRect()
    return {
      docOverflow: document.documentElement.scrollWidth > 375,
      popupOverflow: popup.scrollWidth > popup.clientWidth + 1,
      left: rect.left,
      right: rect.right,
      height: rect.height,
    }
  })
  expect(layout375.docOverflow).toBe(false)
  expect(layout375.popupOverflow).toBe(false)
  expect(layout375.left).toBeGreaterThanOrEqual(0)
  expect(layout375.right).toBeLessThanOrEqual(376)
  expect(layout375.height).toBeLessThanOrEqual(Math.ceil(812 * 0.92) + 2)
  await page.screenshot({ path: resolve(item328ScreenshotDir, 'item328-375-light-default.png'), fullPage: false, animations: 'disabled' })

  // 6) 回到 1440px Light：一键展开同款全部 7 个 SKU（仅 1 个展开入口）+ 截图 2
  await page.setViewportSize({ width: 1440, height: 900 })
  const expandButton = modal.getByRole('button', { name: /展开同款全部 7 个 SKU/ })
  await expect(expandButton).toHaveCount(1)
  await expect(expandButton).toHaveAttribute('aria-expanded', 'false')
  const expandResponse = page.waitForResponse((response) => response.request().method() === 'GET' && response.url().includes(`/procurement/sku-search?productId=${hatProductId}`))
  await expandButton.click()
  expect((await expandResponse).status()).toBe(200)
  await expect(modal.getByRole('button', { name: /收起同款全部 7 个 SKU/ })).toHaveAttribute('aria-expanded', 'true')
  const expandedCards = modal.getByTestId('procurement-spu-variants').locator('.sku-candidate-card')
  await expect(expandedCards).toHaveCount(7)
  await page.screenshot({ path: resolve(item328ScreenshotDir, 'item328-1440-light-expanded.png'), fullPage: false, animations: 'disabled' })

  // 7) 选中规格冲突 SKU（黑色）触发非阻断警告提示，确认按钮保持可点击 + 截图 3
  const blackCard = modal.getByTestId('procurement-spu-variants').locator('.sku-candidate-card', { hasText: '黑色' }).first()
  await blackCard.click()
  await expect(blackCard).toHaveAttribute('data-selected', 'true')
  const conflictWarning = modal.getByTestId('procurement-sku-conflict-warning')
  await expect(conflictWarning).toBeVisible()
  await expect(conflictWarning).toContainText('来源规格为「颜色：豆沙色」，所选 SKU 为「颜色：黑色」，请核对后再确认。')
  await expect(modal.getByRole('button', { name: '确认关联', exact: true })).toBeEnabled()
  await page.screenshot({ path: resolve(item328ScreenshotDir, 'item328-1440-light-conflict.png'), fullPage: false, animations: 'disabled' })

  // 8) 1440px Dark：搜索规格关键词“豆沙”命中并选中（清除冲突警告）+ 截图 4
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await expect(page.locator('html')).toHaveClass(/dark/)
  const searchInput = modal.getByLabel('全组织 SKU 搜索')
  const specSearchResponse = page.waitForResponse((response) => response.request().method() === 'GET' && response.url().includes('/procurement/sku-search') && decodeURIComponent(response.url()).includes(`豆沙`))
  await searchInput.fill(`${uniqueTag} 豆沙`)
  await searchInput.press('Enter')
  expect((await specSearchResponse).status()).toBe(200)
  await expect(modal.getByTestId('procurement-sku-list-heading')).toHaveText('搜索结果')
  await expect(modal.getByTestId('procurement-sku-candidates').locator('.sku-candidate-card')).toHaveCount(1)
  const dustyRoseCard = modal.getByTestId('procurement-sku-candidates').locator('.sku-candidate-card', { hasText: '颜色：豆沙色' }).first()
  await expect(dustyRoseCard).toBeVisible()
  await dustyRoseCard.click()
  await expect(dustyRoseCard).toHaveAttribute('data-selected', 'true')
  await expect(modal.getByTestId('procurement-sku-conflict-warning')).toBeHidden()
  await page.screenshot({ path: resolve(item328ScreenshotDir, 'item328-1440-dark-search.png'), fullPage: false, animations: 'disabled' })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))

  // 9) 验证清空搜索按钮 ×、键盘单选与“确认并下一条” / “确认关联”
  await modal.getByRole('button', { name: '清空搜索' }).click()
  await expect(searchInput).toHaveValue('')
  await expect(modal.getByTestId('procurement-sku-list-heading')).toHaveText('相似推荐')
  const firstRadio = modal.getByRole('radio').first()
  await firstRadio.focus()
  await page.keyboard.press('Space')
  await expect(firstRadio).toBeChecked()
  const confirmNextResponse = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/procurement/sku-confirmations'))
  await modal.getByRole('button', { name: '确认并下一条', exact: true }).click()
  expect((await confirmNextResponse).status()).toBe(200)
  // 确认并下一条自动切换到同一订单第二条待关联行（仍在弹窗内）
  await expect(modal).toBeVisible()
  await expect(page.getByTestId('procurement-sku-drawer')).toHaveAttribute('data-target-line-id', nextLineId)
  await expect(page.getByTestId('procurement-sku-drawer')).toHaveAttribute('data-loading', 'false')
  await modal.getByRole('radio').first().check()
  await expect(modal.getByRole('button', { name: '确认关联', exact: true })).toBeEnabled()
  const confirmFinalResponse = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/procurement/sku-confirmations'))
  await modal.getByRole('button', { name: '确认关联', exact: true }).click()
  expect((await confirmFinalResponse).status()).toBe(200)
  await expect(modal).toBeHidden()
})

test('Item330: 相似推荐过滤 0 分无关商品，全 0 分时展示无推荐空态且不影响全库搜索', async ({ page }) => {
  test.skip(!schemaReady, '021 migration is intentionally not applied in this task; run after owner review/application.')
  const item330ScreenshotDir = resolve(process.cwd(), 'test-results/item330-filter-zero-score')
  await mkdir(item330ScreenshotDir, { recursive: true })
  await login(page)

  // 1) 创建正分相关商品（针织帽 + 真实 PNG 主图）与完全无关的 0 分商品（使用独立标签避免词项重合）
  const hatTag = `HAT${randomUUID().slice(0, 6).toUpperCase()}`
  const unrelatedTag = `UNREL${randomUUID().slice(0, 6).toUpperCase()}`
  const zeroLineTag = `ZERO${randomUUID().slice(0, 6).toUpperCase()}`
  const hatName = `美利奴羊绒保暖针织帽 ${hatTag}`
  const unrelatedName = `厨房硅胶烘焙刮刀 ${unrelatedTag}`

  const createdHat = await fetchJson<{ bundle: { product: { id: string }; skus: Array<{ id: string; sku_code: string }> } }>(
    page,
    '/products',
    'POST',
    {
      name: hatName,
      sourceKey: `item330-hat-${hatTag}`,
      skus: [
        { variantAttributes: { 颜色: '豆沙色' }, unitCode: '顶', barcode: `6933001${hatTag}` },
        { variantAttributes: { 颜色: '黑色' }, unitCode: '顶', barcode: `6933002${hatTag}` },
      ],
      supplierOffers: [],
    },
  )
  expect(createdHat.status).toBe(201)
  const hatProductId = createdHat.body.bundle.product.id
  const hatDustyRoseSkuId = createdHat.body.bundle.skus[0]!.id

  const pngBytes = buildSyntheticPng(48, 48, [186, 128, 138])
  const uploadMedia = await page.evaluate(async ({ orgId, prodId, bytes }) => {
    const form = new FormData()
    form.append('file', new File([new Uint8Array(bytes)], 'item330-hat.png', { type: 'image/png' }))
    form.append('sortOrder', '0')
    const response = await fetch(`/api/organizations/${orgId}/products/${prodId}/media`, {
      method: 'POST',
      credentials: 'same-origin',
      body: form,
    })
    return { status: response.status }
  }, { orgId: fixture.organizationId, prodId: hatProductId, bytes: [...pngBytes] })
  expect(uploadMedia.status).toBe(201)

  const createdUnrelated = await fetchJson<{ bundle: { product: { id: string }; skus: Array<{ id: string; sku_code: string }> } }>(
    page,
    '/products',
    'POST',
    {
      name: unrelatedName,
      sourceKey: `item330-unrelated-${unrelatedTag}`,
      skus: [{ variantAttributes: { 颜色: '墨绿色' }, unitCode: '把', barcode: `6933099${unrelatedTag}` }],
      supplierOffers: [],
    },
  )
  expect(createdUnrelated.status).toBe(201)
  const unrelatedSkuId = createdUnrelated.body.bundle.skus[0]!.id

  // 2) 导入合成采购单，取同订单两行：行 1 有正分相似推荐，行 2 与库存全 0 分无推荐
  const upload = await syntheticOrderWorkbook()
  await importSyntheticOrders(page, upload.bytes)
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  let matchedLineId = ''
  let zeroMatchLineId = ''
  let targetExternalOrderId = ''
  try {
    const orderRows = await database.query<{ external_order_id: string; line_ids: string[] }>(
      `select o.external_order_id, array_agg(l.id order by l.source_row_number, l.id) line_ids
       from sellyond.procurement_order_lines l
       join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id
       where l.organization_id=$1 and o.external_order_id=any($2::text[]) and o.status<>'closed'
       group by o.id, o.external_order_id
       having count(*) >= 2
       order by o.external_order_id limit 1`,
      [fixture.organizationId, upload.orderIds],
    )
    expect(orderRows.rows[0]?.line_ids.length).toBeGreaterThanOrEqual(2)
    const chosenLines = orderRows.rows[0]!.line_ids
    matchedLineId = chosenLines[0]!
    zeroMatchLineId = chosenLines[1]!
    targetExternalOrderId = orderRows.rows[0]!.external_order_id

    expect((await fetchJson(page, '/procurement/purpose', 'PATCH', {
      lineIds: chosenLines,
      purpose: 'cross_border_stock',
    })).status).toBe(200)

    const extBase = 980000000000000000n + BigInt(Date.now()) * 100n
    await database.query(
      `update sellyond.procurement_order_lines
       set external_product_id=$3, external_sku_id=$4, external_product_title=$5, external_spec_text=$6,
           external_supplier_sku_code=null, external_model=null, updated_at=now()
       where organization_id=$1 and id=$2`,
      [fixture.organizationId, matchedLineId, String(extBase + 1n), String(extBase + 2n), `${hatName} 冬季款`, '颜色:豆沙色'],
    )
    await database.query(
      `update sellyond.procurement_order_lines
       set external_product_id=$3, external_sku_id=$4, external_product_title=$5, external_spec_text=$6,
           external_supplier_sku_code=null, external_model=null, updated_at=now()
       where organization_id=$1 and id=$2`,
      [fixture.organizationId, zeroMatchLineId, String(extBase + 3n), String(extBase + 4n), `钛合金便携折叠帐篷钉 ${zeroLineTag}`, '规格:加长款'],
    )
  } finally { await database.close() }

  // 3) 接口校验：正分行只返 score > 0 且不含 0 分无关商品；全 0 分行返回 candidates: [] 与 level: 3
  const matchedApi = await fetchJson<{ level: number; candidates: Array<{ skuId: string; score: number }> }>(
    page,
    `/procurement/lines/${matchedLineId}/sku-candidates`,
  )
  expect(matchedApi.status).toBe(200)
  expect(matchedApi.body.candidates.length).toBeGreaterThan(0)
  expect(matchedApi.body.candidates.every((item) => item.score > 0)).toBe(true)
  expect(matchedApi.body.candidates.some((item) => item.skuId === hatDustyRoseSkuId)).toBe(true)
  expect(matchedApi.body.candidates.some((item) => item.skuId === unrelatedSkuId)).toBe(false)

  const zeroApi = await fetchJson<{ level: number; candidates: Array<{ skuId: string; score: number }> }>(
    page,
    `/procurement/lines/${zeroMatchLineId}/sku-candidates`,
  )
  expect(zeroApi.status).toBe(200)
  expect(zeroApi.body).toEqual({ level: 3, candidates: [] })

  // 4) 1440px Light 界面校验：行 1 默认推荐态只展示正分相关商品、无 0 分无关商品，并留存截图
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.reload()
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible({ timeout: e2eResponseTimeout })
  await page.getByLabel('下单日期起').fill('1900-01-01')
  await page.getByLabel('下单日期止').fill('9999-12-31')
  await page.getByLabel('关键词', { exact: true }).fill(targetExternalOrderId)

  const matchedRow = page.locator(`[data-line-id="${matchedLineId}"]`)
  const zeroRow = page.locator(`[data-line-id="${zeroMatchLineId}"]`)
  await expect(matchedRow).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(zeroRow).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(zeroRow.locator('.sku-link-cell')).toHaveAttribute('data-tier', 'unlinked')

  await matchedRow.getByRole('button', { name: '待选', exact: true }).click()
  const modal = page.locator('.procurement-sku-popup')
  await expect(modal).toBeVisible()
  await expect(page.getByTestId('procurement-sku-drawer')).toHaveAttribute('data-loading', 'false')
  await expect(modal.getByTestId('procurement-sku-list-heading')).toHaveText('相似推荐')

  const matchedCards = modal.getByTestId('procurement-sku-candidates').locator('.sku-candidate-card')
  const matchedCardCount = await matchedCards.count()
  expect(matchedCardCount).toBe(matchedApi.body.candidates.length)
  const cardRates = await matchedCards.evaluateAll((cards) => cards.map((card) => {
    const rate = card.querySelector('.sku-match-rate')?.textContent?.trim() ?? ''
    return Number.parseInt(rate.replace('%', ''), 10)
  }))
  expect(cardRates.every((rate) => Number.isFinite(rate) && rate > 0)).toBe(true)

  const matchedModalText = await modal.innerText()
  expect(matchedModalText).toContain(hatName)
  expect(matchedModalText).not.toContain(unrelatedName)
  expect(matchedModalText).not.toMatch(/supplier_offers|sku_id|product_id|\bL1\b|\bL2\b|\bL3\b/)

  const primaryImg = modal.locator('.sku-candidate-thumb-img').first()
  await expect(primaryImg).toBeVisible()
  await expect.poll(() => primaryImg.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)
  await page.screenshot({
    path: resolve(item330ScreenshotDir, 'item330-1440-light-default.png'),
    fullPage: false,
    animations: 'disabled',
  })

  await modal.getByRole('button', { name: '关闭关联内部 SKU 弹窗' }).click()
  await expect(modal).toBeHidden()

  // 5) 行 2（全 0 分无推荐）空态校验：不渲染空「相似推荐」列表头，展示清晰空态与快捷建档入口，且全库搜索仍可用
  await zeroRow.getByRole('button', { name: '待选', exact: true }).click()
  await expect(modal).toBeVisible()
  await expect(page.getByTestId('procurement-sku-drawer')).toHaveAttribute('data-loading', 'false')
  await expect(modal.getByTestId('procurement-sku-list-heading')).toHaveCount(0)
  await expect(modal.getByTestId('procurement-sku-candidates')).toHaveCount(0)

  const emptyState = modal.getByTestId('procurement-sku-empty-state')
  await expect(emptyState).toBeVisible()
  await expect(emptyState).toContainText('暂无相似推荐 SKU')
  await expect(emptyState).toContainText('请使用上方搜索框按编码、商品名、规格或条码查找，或快捷建档。')
  await expect(emptyState.getByRole('button', { name: '快捷建档', exact: true })).toBeVisible()
  const emptyModalText = await modal.innerText()
  expect(emptyModalText).not.toMatch(/supplier_offers|sku_id|product_id|\bL1\b|\bL2\b|\bL3\b/)

  // 验证全库搜索不受推荐过滤影响，仍可搜出 0 分商品，清空后回到干净空态
  const searchInput = modal.getByLabel('全组织 SKU 搜索')
  const searchResponse = page.waitForResponse((response) => response.request().method() === 'GET' && response.url().includes('/procurement/sku-search'))
  await searchInput.fill(unrelatedTag)
  await searchInput.press('Enter')
  expect((await searchResponse).status()).toBe(200)
  await expect(modal.getByTestId('procurement-sku-list-heading')).toHaveText('搜索结果')
  await expect(modal.getByTestId('procurement-sku-candidates').locator('.sku-candidate-card')).toHaveCount(1)
  await expect(modal.getByTestId('procurement-sku-candidates')).toContainText(unrelatedName)

  await modal.getByRole('button', { name: '清空搜索' }).click()
  await expect(modal.getByTestId('procurement-sku-list-heading')).toHaveCount(0)
  await expect(emptyState).toBeVisible()
  await modal.getByRole('button', { name: '关闭关联内部 SKU 弹窗' }).click()
  await expect(modal).toBeHidden()
})
