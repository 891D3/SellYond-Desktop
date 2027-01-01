import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { Database } from '../../apps/server/src/db.js'
import { runtimeConfigFromEnvironment } from '../../apps/server/src/config.js'
import { e2eResponseTimeout, waitForApiResponse } from './helpers.js'

type Fixture = { admin: { email: string; password: string }; organizationId: string; memberOrganizationId: string }
const requireFromServer = createRequire(resolve(process.cwd(), 'apps/server/package.json'))
const ExcelJS = requireFromServer('exceljs') as typeof import('exceljs')
let fixture: Fixture

test.use({ trace: 'off' })

test.beforeAll(async () => {
  fixture = JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
})

/** 测试账号由批次 1 的 E2E 准备过程提供，所有导入订单编号在当前运行中唯一。 */
async function login(page: Page) {
  await page.goto('/')
  await page.getByLabel('邮箱').fill(fixture.admin.email)
  await page.getByLabel('密码').fill(fixture.admin.password)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
  await page.goto('/#procurement-orders')
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible({ timeout: e2eResponseTimeout })
}

async function openImportFlow(page: Page) {
  const dialog = page.getByRole('dialog')
  if (!await dialog.isVisible()) await page.getByTestId('procurement-actions').getByRole('button', { name: /1688订单导入/ }).click()
  await expect(dialog).toBeVisible()
  const queue = page.getByTestId('procurement-purpose-queue')
  if (await queue.isVisible().catch(() => false)) {
    await expect(queue).toHaveAttribute('data-loading', 'false')
    await page.getByRole('button', { name: '导入1688', exact: true }).click()
    await expect(dialog).toBeVisible()
    await expect(page.locator('.procurement-dialog-popup')).toHaveAttribute('data-dialog-mode', 'import')
  }
  await expect(page.getByTestId('procurement-import-workbench')).toBeVisible()
}

type WorkbookCellOverride = { row: number; column: number; value: string | number }

async function uniqueWorkbook(fixtureName = '1688-ac1-synthetic.xlsx', overrides: { cells?: WorkbookCellOverride[] } = {}) {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await readFile(resolve(process.cwd(), 'tests/fixtures/procurement', fixtureName)))
  const worksheet = workbook.worksheets[0]
  if (!worksheet) throw new Error('synthetic fixture worksheet missing')
  const orderIds = new Map<string, string>()
  const runNonce = BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 10)}`)
  const firstId = 9700000000000000000n + BigInt(Date.now()) * 1000n + runNonce
  for (let row = 2; row <= worksheet.rowCount; row += 1) {
    const cell = worksheet.getRow(row).getCell(1)
    if (cell.isMerged && cell.master.address !== cell.address) continue
    const original = String(cell.value ?? '')
    if (!original) continue
    if (!orderIds.has(original)) orderIds.set(original, String(firstId + BigInt(orderIds.size)))
    cell.value = orderIds.get(original)!
  }
  for (const override of overrides.cells ?? []) worksheet.getRow(override.row).getCell(override.column).value = override.value
  return { bytes: Buffer.from(await workbook.xlsx.writeBuffer()), orderIds: [...orderIds.values()] }
}

async function selectFile(page: Page, bytes: Buffer, fileName = 'ac2-synthetic.xlsx', mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
  await page.getByLabel('1688 订单文件').setInputFiles({ name: fileName, mimeType, buffer: bytes })
}

async function importFile(page: Page, bytes: Buffer) {
  const existingDialog = page.getByRole('dialog')
  if (await existingDialog.isVisible().catch(() => false)) {
    const close = page.getByRole('button', { name: '关闭', exact: true })
    if (await close.isVisible().catch(() => false)) await close.click()
    await expect(existingDialog).toBeHidden()
  }
  await page.goto('/#procurement-orders')
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
  await openImportFlow(page)
  await selectFile(page, bytes)
  const preview = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
  await page.getByRole('button', { name: '校验并预览' }).click({ force: true })
  expect((await preview).status()).toBe(200)
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(page.locator('.procurement-dialog-popup')).toHaveAttribute('data-dialog-mode', 'import')
  await expect(page.getByTestId('procurement-import-summary')).toContainText('可导入 44 行')
  await expect(page.getByTestId('procurement-source-fields-warning')).toContainText('未提供可确认的来源收货/退货字段')
  await page.getByRole('button', { name: '继续校验确认' }).click()
  const supplierDialog = page.getByTestId('procurement-unmatched-suppliers-dialog')
  if (await supplierDialog.isVisible().catch(() => false)) {
    await supplierDialog.getByRole('button', { name: '暂不创建，仅保留名称快照' }).click()
  }
  await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
  await page.getByRole('button', { name: '进入入库' }).click()
  const committed = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
  await page.getByRole('button', { name: '确认导入快照' }).click()
  const response = await committed
  expect(response.status()).toBe(201)
  await expect(page.getByTestId('procurement-import-result-notice')).toBeVisible()
  await page.getByRole('button', { name: '关闭', exact: true }).click()
}

async function organizationPostingCounts(database: Database) {
  const tables = ['sellyond.procurement_receipts', 'sellyond.procurement_receipt_lines', 'sellyond.purchase_cost_lots', 'sellyond.inventory_cost_ledger', 'sellyond.sku_cost_balances'] as const
  const counts: Record<string, string | null> = {}
  for (const table of tables) {
    const relation = await database.query<{ relation: string | null }>('select to_regclass($1)::text as relation', [table])
    if (!relation.rows[0]?.relation) { counts[table] = null; continue }
    const result = await database.query<{ count: string }>(`select count(*)::text count from ${table} where organization_id=$1`, [fixture.organizationId])
    counts[table] = result.rows[0]?.count ?? '0'
  }
  return counts
}

test('AC-2.2 人工判定跨境用途后进入待收货页签，同订单可按行混标且成本表零变化', async ({ page }) => {
  const upload = await uniqueWorkbook()
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    await login(page)
    const before = await organizationPostingCounts(database)
    await importFile(page, upload.bytes)
    const firstOrder = await database.query<{ id: string; order_code: string; external_order_id: string; line_ids: string[] }>(
      `select o.id,o.order_code,o.external_order_id,array_agg(l.id order by l.source_row_number,l.id) line_ids
       from sellyond.procurement_orders o join sellyond.procurement_order_lines l
         on l.organization_id=o.organization_id and l.procurement_order_id=o.id
       where o.organization_id=$1 and o.external_order_id=any($2::text[]) and o.status<>'closed'
       group by o.id,o.order_code,o.external_order_id having count(*)>1 order by min(l.source_row_number) limit 1`,
      [fixture.organizationId, upload.orderIds],
    )
    const order = firstOrder.rows[0]
    expect(order?.line_ids.length).toBeGreaterThan(1)
    await page.goto('/#procurement-orders')
    await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
    // 新排序按订单创建时间与外部订单号排列，不再保证新导入订单位于第一页；显式按外部订单号筛选主力表与待判定队列。
    const gatedListResponse = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/procurement/orders`)
    await page.getByLabel('关键词', { exact: true }).fill(order!.external_order_id)
    expect((await gatedListResponse).status()).toBe(200)
    await expect(page.locator(`[data-order-header="${order!.order_code}"]`)).toHaveCount(0)
    const queueResponse = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/procurement/purpose-queue`)
    await page.getByRole('button', { name: /待判定用途/ }).click()
    const queueResponseData = await queueResponse
    expect(queueResponseData.status()).toBe(200)
    const queueData = await queueResponseData.json() as { pagination: { totalCount: number }; lines: Array<{ id: string }> }
    const queueUrl = new URL(queueResponseData.url())
    const pendingCount = await database.query<{ count: string }>(
      `select count(*)::text count from sellyond.procurement_order_lines l join sellyond.procurement_orders o
         on o.organization_id=l.organization_id and o.id=l.procurement_order_id
       where l.organization_id=$1 and l.purpose='unclassified' and o.status<>'closed' and not l.source_line_missing and (o.ordered_at is null or o.ordered_at::date between $2::date and $3::date)`,
      [fixture.organizationId, queueUrl.searchParams.get('dateFrom'), queueUrl.searchParams.get('dateTo')],
    )
    expect(queueData.pagination.totalCount).toBe(Number(pendingCount.rows[0]?.count ?? 0))
    expect(queueData.lines.length).toBeLessThanOrEqual(queueData.pagination.totalCount)
    const queuePanel = page.getByTestId('procurement-purpose-queue')
    await expect(queuePanel).toHaveAttribute('data-loading', 'false')
    await expect(queuePanel).toHaveAttribute('data-saving', 'false')
    const queueSearch = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/procurement/purpose-queue`)
    await page.getByLabel('筛选待判定用途').fill(order!.external_order_id)
    expect((await queueSearch).status()).toBe(200)
    await expect(queuePanel).toHaveAttribute('data-loading', 'false')
    const queueOrder = page.locator(`[data-testid="procurement-purpose-queue-order"][data-order-code="${order!.order_code}"]`)
    await expect(page.locator(`[data-testid="procurement-purpose-queue-line"][data-order-code="${order!.order_code}"]`)).toHaveCount(order!.line_ids.length)
    await expect(page.getByRole('dialog')).toContainText('待判定用途清单')
    const firstLineRaw = await database.query<{ ordered_qty: string; line_goods_amount_net: string }>(
      `select ordered_qty::text,line_goods_amount_net::text from sellyond.procurement_order_lines where organization_id=$1 and id=$2`,
      [fixture.organizationId, order!.line_ids[0]],
    )
    expect(firstLineRaw.rows[0]).toMatchObject({ ordered_qty: '1.000000', line_goods_amount_net: '1.666666' })
    const queueFirstLine = page.locator(`[data-testid="procurement-purpose-queue-line"][data-line-id="${order!.line_ids[0]}"]`)
    // 待判定队列与主列表使用同一规格前缀，避免把规格文本误认为来源编号。
    await expect(queueFirstLine.locator('.procurement-purpose-product-source')).toContainText(/^规格型号: \S/u)
    await queueFirstLine.getByRole('combobox', { name: /^第 .* 行用途$/ }).click()
    await expect(page.getByRole('option')).toHaveCount(4)
    for (const label of ['跨境备货', '赠品', '耗材', '自用']) await expect(page.getByRole('option', { name: label, exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    const crossBorderResponse = waitForApiResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/procurement/purpose`)
    await queueOrder.getByRole('button', { name: '整单跨境备货' }).click()
    expect((await crossBorderResponse).status()).toBe(200)
    await expect(queueOrder).toHaveCount(0)
    // 搜索筛选下整单判定后队列进入空结果态，底部“关闭”按钮会随分页栏隐藏，使用始终存在的弹窗关闭按钮返回主列表。
    await page.getByRole('button', { name: '关闭 1688 订单导入与用途清单' }).click()
    await expect(page.getByTestId('dialog')).toBeHidden()
    await expect(page.locator(`[data-order-header="${order!.order_code}"]`)).toBeVisible()
    const firstLineRow = page.getByTestId('procurement-orders-table').locator(`[data-line-id="${order!.line_ids[0]}"]`)
    await expect(firstLineRow.locator('.procurement-spec-chip')).toHaveText(/^规格型号: \S/u)
    await expect(firstLineRow.getByTestId('procurement-order-line-quantity')).toHaveText('1 件')
    await expect(firstLineRow.getByTestId('procurement-order-line-amount')).toHaveText('¥1.67')
    await expect(page.locator('body')).not.toContainText('.000000')

    const personalResponse = waitForApiResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/procurement/purpose`)
    const personalRow = page.getByTestId('procurement-orders-table').locator(`[data-line-id="${order!.line_ids[1]}"]`)
    await personalRow.getByRole('combobox', { name: /^第 .* 行用途$/ }).click()
    await page.getByRole('option', { name: '自用' }).click()
    expect((await personalResponse).status()).toBe(200)
    const saved = await database.query<{ purpose: string; sku_id: string | null; received_good_qty: string; ordered_qty: string }>(
      `select purpose,sku_id,received_good_qty::text,ordered_qty::text from sellyond.procurement_order_lines
       where organization_id=$1 and id=any($2::uuid[]) order by source_row_number,id`,
      [fixture.organizationId, order!.line_ids.slice(0, 2)],
    )
    expect(saved.rows.map((line) => line.purpose)).toEqual(['cross_border_stock', 'personal_use'])
    expect(saved.rows[0]).toMatchObject({ sku_id: null, received_good_qty: '0.000000' })
    const after = await organizationPostingCounts(database)
    expect(after).toEqual(before)
    console.log(JSON.stringify({ ac: '2.2', awaitingReceipt: true, orderedQty: saved.rows[0]?.ordered_qty, receivedGoodQty: saved.rows[0]?.received_good_qty, postingTablesBefore: before, postingTablesAfter: after }))

    await page.getByRole('tab', { name: /在途/ }).click()
    await expect(page.locator(`[data-order-header="${order!.order_code}"]`)).toHaveCount(1)
    const inTransitLine = page.locator(`[data-testid="procurement-order-line"][data-order-code="${order!.order_code}"]`).first()
    await expect(inTransitLine).toBeVisible()
    await expect(inTransitLine).toContainText('跨境备货')
    await expect(inTransitLine).not.toContainText('收货状态未知')
  } finally {
    await database.close()
  }
})

test('采购列表以通用 403 拒绝无成员关系的跨组织读取', async ({ page }) => {
  await login(page)
  const status = await page.evaluate(async (url) => (await fetch(url, { credentials: 'same-origin' })).status, `/api/organizations/${fixture.memberOrganizationId}/procurement/orders`)
  expect(status).toBe(403)
})

test('导入四步工作台隔离重复行并允许有效行继续提交', async ({ page }) => {
  await login(page)
  await openImportFlow(page)
  const duplicateWorkbook = await uniqueWorkbook('1688-duplicate-row-key-synthetic.xlsx')
  await selectFile(page, duplicateWorkbook.bytes)
  const preview = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
  await page.getByRole('button', { name: '校验并预览' }).click()
  expect((await preview).status()).toBe(200)
  const summary = page.getByTestId('procurement-import-summary')
  await expect(summary.getByText('共 49 行', { exact: true })).toBeVisible()
  await expect(summary.getByText('可导入 42 行', { exact: true })).toBeVisible()
  await expect(summary).toContainText('已跳过 2 笔交易关闭订单')
  await expect(summary.getByText('异常隔离 2 行', { exact: true })).toBeVisible()
  await expect(page.getByRole('region', { name: '错误行隔离' })).toContainText('第 3 行：订单行标识重复')
  await expect(page.getByRole('region', { name: '错误行隔离' })).toContainText('第 4 行：订单行标识重复')
  await page.getByRole('button', { name: '继续校验确认' }).click()
  const supplierDialog = page.getByTestId('procurement-unmatched-suppliers-dialog')
  if (await supplierDialog.isVisible().catch(() => false)) {
    await supplierDialog.getByRole('button', { name: '暂不创建，仅保留名称快照' }).click()
  }
    await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
  await page.getByRole('button', { name: '进入入库' }).click()
  const commit = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
  await page.getByRole('button', { name: '确认导入快照' }).click()
  const response = await commit
  expect(response.status()).toBe(201)
  const body = await response.json() as { result: { createdCount: number; failedCount: number } }
  expect(body.result).toMatchObject({ createdCount: 42, skippedCount: 5, failedCount: 2 })
  await expect(page.getByTestId('procurement-import-result-notice')).toBeVisible()
  await expect(page.locator('.procurement-dialog-popup')).toHaveAttribute('data-dialog-mode', 'queue')
  await expect(page.getByTestId('procurement-purpose-queue')).toHaveAttribute('data-loading', 'false')

  // 扩展：常见行级校验码显示可读中文，并继续使用包含表头的 Excel 真实行号。
  const labelScenarios: Array<{ cells: WorkbookCellOverride[]; labels: string[] }> = [
    {
      cells: [
        { row: 2, column: 21, value: '' },
        { row: 42, column: 20, value: -1 },
        { row: 43, column: 25, value: '' },
        { row: 44, column: 25, value: '12345' },
        { row: 45, column: 19, value: '' },
        { row: 46, column: 1, value: 1234567890123456 },
      ],
      labels: [
        '第 2 行：数量列为空或非法',
        '第 42 行：单价列为空或非法',
        '第 43 行：缺少 Offer ID / SKU ID',
        '第 44 行：Offer ID / SKU ID 格式非法',
        '第 45 行：货品标题缺失或超长',
        '第 46 行：订单号/Offer ID/SKU ID 为超长纯数字，请将单元格设为文本后重试',
      ],
    },
    {
      cells: [
        { row: 2, column: 1, value: '' },
        { row: 42, column: 4, value: '' },
        { row: 43, column: 11, value: '不是日期' },
        { row: 44, column: 6, value: '' },
        { row: 45, column: 7, value: '非法' },
        { row: 46, column: 8, value: '非法' },
      ],
      labels: [
        '第 2 行：缺少订单编号',
        '第 42 行：供应商名称缺失或超长',
        '第 43 行：日期格式非法',
        '第 44 行：货品总价列为空或非法',
        '第 45 行：运费列格式非法',
        '第 46 行：涨价或折扣列格式非法',
      ],
    },
    {
      cells: [{ row: 42, column: 9, value: '' }],
      labels: ['第 42 行：实付款列为空或非法'],
    },
  ]
  await openImportFlow(page)
  for (const [index, scenario] of labelScenarios.entries()) {
    if (index > 0) {
      await page.getByRole('button', { name: '上一步' }).click()
      await expect(page.getByRole('button', { name: '校验并预览' })).toBeVisible()
    }
    const workbook = await uniqueWorkbook('1688-ac1-synthetic.xlsx', { cells: scenario.cells })
    await selectFile(page, workbook.bytes, `labels-${index + 1}-synthetic.xlsx`)
    const previewPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
    await page.getByRole('button', { name: '校验并预览' }).click()
    expect((await previewPromise).status()).toBe(200)
    const errorRegion = page.getByRole('region', { name: '错误行隔离' })
    for (const label of scenario.labels) await expect(errorRegion).toContainText(label)
  }

  // 文件级错误码同样转换为中文，避免把原始错误码直接暴露给操作人员。
  await page.getByRole('button', { name: '上一步' }).click()
  await expect(page.getByRole('button', { name: '校验并预览' })).toBeVisible()
  await selectFile(page, Buffer.from('synthetic'), 'unsupported.txt', 'text/plain')
  const unsupportedPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
  await page.getByRole('button', { name: '校验并预览' }).click()
  expect((await unsupportedPromise).status()).toBe(400)
  await expect(page.getByText('仅支持 .xlsx 或 .csv 文件')).toBeVisible()
})

test('无商品明细残行单独隔离并提示复核，空数量行仍报数量列为空或非法', async ({ page }) => {
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    await login(page)
    await openImportFlow(page)
    // 有订单编号且商品明细四列全空：按无商品明细残行隔离，不自动关闭订单也不推断退货。
    const residueWorkbook = await uniqueWorkbook('1688-ac1-synthetic.xlsx', {
      cells: [
        { row: 42, column: 25, value: '' },
        { row: 42, column: 26, value: '' },
        { row: 42, column: 21, value: '' },
        { row: 42, column: 19, value: '' },
      ],
    })
    await selectFile(page, residueWorkbook.bytes, 'missing-detail-synthetic.xlsx')
    const previewPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
    await page.getByRole('button', { name: '校验并预览' }).click()
    expect((await previewPromise).status()).toBe(200)
    const summary = page.getByTestId('procurement-import-summary')
    await expect(summary.getByText('共 49 行', { exact: true })).toBeVisible()
    await expect(summary.getByText('可导入 43 行', { exact: true })).toBeVisible()
    await expect(summary).toContainText('已跳过 2 笔交易关闭订单')
    await expect(summary.getByText('异常隔离 1 行', { exact: true })).toBeVisible()
    const errorRegion = page.getByRole('region', { name: '错误行隔离' })
    await expect(errorRegion).toContainText('第 42 行：无商品明细（可能为退货/退款订单或导出残行），已跳过')
    await expect(errorRegion).toContainText('检测到 1 行无商品明细，已跳过（可能为退货/退款订单或导出残行），请复核')

    await page.getByRole('button', { name: '继续校验确认' }).click()
    // PR #289 新增未匹配供应商确认步骤；本用例选择保留来源名称快照，不创建供应商。
    await page.getByRole('button', { name: '暂不创建，仅保留名称快照' }).click()
    await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
    await page.getByRole('button', { name: '进入入库' }).click()
    const commit = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
    await page.getByRole('button', { name: '确认导入快照' }).click()
    const response = await commit
    expect(response.status()).toBe(201)
    const body = await response.json() as { result: { jobId: string; createdCount: number; failedCount: number; errors: Array<{ rowNumber: number; code: string }> } }
    expect(body.result).toMatchObject({ createdCount: 43, skippedCount: 5, failedCount: 1 })
    expect(body.result.errors).toEqual([{ rowNumber: 42, code: 'missing_external_line_detail' }])
    const resultNotice = page.getByTestId('procurement-import-result-notice')
    await expect(resultNotice).toBeVisible()
    await expect(resultNotice).toContainText('检测到 1 行无商品明细，已跳过（可能为退货/退款订单或导出残行），请复核')
    const recorded = await database.query<{ row_number: number }>(
      `select row_number from sellyond.procurement_import_rows
       where organization_id=$1 and import_job_id=$2 and outcome='failed' and error_code='missing_external_line_detail'`,
      [fixture.organizationId, body.result.jobId],
    )
    expect(recorded.rows.map((row) => row.row_number)).toEqual([42])
    const residueOrder = await database.query<{ id: string }>(
      `select id from sellyond.procurement_orders where organization_id=$1 and external_order_id=$2`,
      [fixture.organizationId, residueWorkbook.orderIds[4]],
    )
    expect(residueOrder.rows).toEqual([])

    // 商品明细列存在但数量为空时仍归类为数量列为空或非法。
    await openImportFlow(page)
    const emptyQuantityWorkbook = await uniqueWorkbook('1688-ac1-synthetic.xlsx', { cells: [{ row: 42, column: 21, value: '' }] })
    await selectFile(page, emptyQuantityWorkbook.bytes, 'empty-quantity-synthetic.xlsx')
    const quantityPreview = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
    await page.getByRole('button', { name: '校验并预览' }).click()
    expect((await quantityPreview).status()).toBe(200)
    await expect(page.getByRole('region', { name: '错误行隔离' })).toContainText('第 42 行：数量列为空或非法')
  } finally {
    await database.close()
  }
})

test('用途建议只能通过明确确认采纳，且批量判定经同一用途接口', async ({ page }) => {
  const previousUpload = await uniqueWorkbook()
  const suggestedUpload = await uniqueWorkbook()
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    await login(page)
    await importFile(page, previousUpload.bytes)
    const prior = await database.query<{ id: string }>(
      `select l.id from sellyond.procurement_order_lines l join sellyond.procurement_orders o
         on o.organization_id=l.organization_id and o.id=l.procurement_order_id
       where l.organization_id=$1 and o.external_order_id=$2 order by l.source_row_number,l.id limit 1`,
      [fixture.organizationId, previousUpload.orderIds[0]],
    )
    expect(prior.rows[0]?.id).toBeTruthy()
    await page.goto('/#procurement-orders')
    await page.getByRole('button', { name: /待判定用途/ }).click()
    const queuePanel = page.getByTestId('procurement-purpose-queue')
    await expect(queuePanel).toHaveAttribute('data-loading', 'false')
    const priorQueueSearch = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/procurement/purpose-queue`)
    await page.getByLabel('筛选待判定用途').fill(previousUpload.orderIds[0])
    expect((await priorQueueSearch).status()).toBe(200)
    await expect(queuePanel).toHaveAttribute('data-loading', 'false')
    const priorRow = page.locator(`[data-testid="procurement-purpose-queue-line"][data-line-id="${prior.rows[0]!.id}"]`)
    const priorMark = waitForApiResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/procurement/purpose`)
    await priorRow.getByRole('combobox', { name: /^第 .* 行用途$/ }).click()
    await page.getByRole('option', { name: '自用' }).click()
    expect((await priorMark).status()).toBe(200)
    await page.getByRole('button', { name: '关闭 1688 订单导入与用途清单' }).click()
    await expect(page.getByRole('dialog')).toBeHidden()

    await importFile(page, suggestedUpload.bytes)
    await page.goto('/#procurement-orders')
    await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
    const responseBody = await page.evaluate(async (url) => {
      const response = await fetch(url)
      return await response.json() as { lines: Array<{ id: string; externalOrderId: string; externalProductId: string; suggestedPurpose: string | null }> }
    }, `/api/organizations/${fixture.organizationId}/procurement/orders?filter=unclassified&q=${suggestedUpload.orderIds[0]}`)
    const suggestedLine = responseBody.lines.find((line) => line.externalOrderId === suggestedUpload.orderIds[0])
    expect(suggestedLine?.suggestedPurpose).toBe('personal_use')
    await page.getByRole('button', { name: /待判定用途/ }).click()
    const suggestedQueuePanel = page.getByTestId('procurement-purpose-queue')
    await expect(suggestedQueuePanel).toHaveAttribute('data-loading', 'false')
    const suggestedQueueSearch = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/procurement/purpose-queue`)
    await page.getByLabel('筛选待判定用途').fill(suggestedUpload.orderIds[0])
    expect((await suggestedQueueSearch).status()).toBe(200)
    await expect(suggestedQueuePanel).toHaveAttribute('data-loading', 'false')
    const suggestedRow = page.locator(`[data-testid="procurement-purpose-queue-line"][data-line-id="${suggestedLine!.id}"]`)
    await expect(suggestedRow).toContainText('采纳：自用')
    const manualConfirmation = waitForApiResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/procurement/purpose`)
    await suggestedRow.getByRole('button', { name: /采纳：自用/ }).click()
    expect((await manualConfirmation).status()).toBe(200)
    await expect(suggestedRow).toHaveCount(0)
    await page.getByRole('button', { name: '关闭 1688 订单导入与用途清单' }).click()
    await page.getByRole('tab', { name: /全部订单/ }).click()
    await page.getByLabel('关键词', { exact: true }).fill(suggestedUpload.orderIds[0])
    await expect(page.getByTestId('procurement-orders-table').locator(`[data-line-id="${suggestedLine!.id}"]`).getByRole('combobox', { name: /^第 .* 行用途$/ })).toContainText('自用')

    const reopenedQueueRequest = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/procurement/purpose-queue`)
    await page.getByRole('button', { name: /待判定用途/ }).click()
    expect((await reopenedQueueRequest).status()).toBe(200)
    await expect(queuePanel).toHaveAttribute('data-loading', 'false')
    await expect(queuePanel).toHaveAttribute('data-saving', 'false')
    const queueLines = queuePanel.getByTestId('procurement-purpose-queue-line')
    await expect.poll(() => queueLines.count()).toBeGreaterThanOrEqual(2)
    const firstTwo = queueLines.nth(0)
    const anotherRow = queueLines.nth(1)
    const firstCheckbox = firstTwo.getByRole('checkbox')
    const secondCheckbox = anotherRow.getByRole('checkbox')
    await firstCheckbox.click()
    await expect(firstCheckbox).toHaveAttribute('aria-checked', 'true')
    await secondCheckbox.click()
    await expect(secondCheckbox).toHaveAttribute('aria-checked', 'true')
    await expect(page.getByText('已选 2 行', { exact: false })).toBeVisible()
    await expect(page.getByRole('button', { name: '批量标跨境备货' })).toBeEnabled()
    const bulkResponse = waitForApiResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/procurement/purpose`)
    await page.getByRole('button', { name: '批量标跨境备货' }).click()
    const response = await bulkResponse
    expect(response.status()).toBe(200)
    expect(await response.json()).toMatchObject({ changedCount: 2, purpose: 'cross_border_stock' })
    await expect(queuePanel).toHaveAttribute('data-saving', 'false')
  } finally {
    await database.close()
  }
})

test('AC-UI-2 同一订单四行分别标记五值用途中的四种并保持成本五表不变', async ({ page }) => {
  const upload = await uniqueWorkbook()
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const purposeConstraint = await database.query<{ definition: string }>(
      `select pg_get_constraintdef(oid) definition from pg_constraint
       where conrelid='sellyond.procurement_order_lines'::regclass
         and conname='procurement_order_lines_purpose_check'`,
    )
    test.skip(!purposeConstraint.rows[0]?.definition.includes('gift') || !purposeConstraint.rows[0]?.definition.includes('consumable'), '前向迁移 019 尚未由负责人应用；按任务要求不由 Agent 执行迁移')
    await login(page)
    const before = await organizationPostingCounts(database)
    await importFile(page, upload.bytes)
    const order = await database.query<{ order_code: string; external_order_id: string; line_ids: string[] }>(
      `select o.order_code,o.external_order_id,array_agg(l.id order by l.source_row_number,l.id) line_ids
       from sellyond.procurement_orders o join sellyond.procurement_order_lines l
         on l.organization_id=o.organization_id and l.procurement_order_id=o.id
       where o.organization_id=$1 and o.external_order_id=any($2::text[]) and o.status<>'closed'
       group by o.id,o.order_code,o.external_order_id having count(*)>=4 order by min(l.source_row_number) limit 1`,
      [fixture.organizationId, upload.orderIds],
    )
    expect(order.rows[0]?.line_ids.length ?? 0).toBeGreaterThanOrEqual(4)
    const allLineIds = order.rows[0]!.line_ids
    const lineIds = allLineIds.slice(0, 4)
    const choices = ['跨境备货', '赠品', '耗材', '自用'] as const
    const openedQueue = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/procurement/purpose-queue`)
    await page.getByRole('button', { name: /待判定用途/ }).click()
    expect((await openedQueue).status()).toBe(200)
    const queuePanel = page.getByTestId('procurement-purpose-queue')
    await expect(queuePanel).toHaveAttribute('data-loading', 'false')
    await expect(queuePanel).toHaveAttribute('data-saving', 'false')
    const queueSearch = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/procurement/purpose-queue`)
    await page.getByLabel('筛选待判定用途').fill(order.rows[0]!.external_order_id)
    expect((await queueSearch).status()).toBe(200)
    await expect(queuePanel).toHaveAttribute('data-loading', 'false')
    for (const [index, label] of choices.entries()) {
      const line = page.locator(`[data-testid="procurement-purpose-queue-line"][data-line-id="${lineIds[index]}"]`)
      const responsePromise = waitForApiResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/procurement/purpose`)
      await line.getByRole('combobox', { name: /^第 .* 行用途$/ }).click()
      await page.getByRole('option', { name: label, exact: true }).click()
      expect((await responsePromise).status()).toBe(200)
      await expect(line).toHaveCount(0)
      await expect(queuePanel).toHaveAttribute('data-loading', 'false')
      await expect(queuePanel).toHaveAttribute('data-saving', 'false')
    }
    const remainingLineIds = allLineIds.slice(4)
    for (const id of remainingLineIds) {
      const checkbox = page.locator(`[data-testid="procurement-purpose-queue-line"][data-line-id="${id}"]`).getByRole('checkbox')
      await checkbox.click()
      await expect(checkbox).toHaveAttribute('aria-checked', 'true')
    }
    if (remainingLineIds.length) {
      await expect(page.getByText(`已选 ${remainingLineIds.length} 行`, { exact: false })).toBeVisible()
      await expect(queuePanel).toHaveAttribute('data-loading', 'false')
      await expect(page.getByRole('button', { name: '批量标跨境备货' })).toBeEnabled()
      const remainingMarked = waitForApiResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/procurement/purpose`)
      await page.getByRole('button', { name: '批量标跨境备货' }).click()
      expect((await remainingMarked).status()).toBe(200)
      await expect(queuePanel.getByTestId('procurement-purpose-queue-line')).toHaveCount(0)
      await expect(queuePanel).toHaveAttribute('data-loading', 'false')
    }
    const saved = await database.query<{ purpose: string; received_good_qty: string; sku_id: string | null }>(
      `select purpose,received_good_qty::text,sku_id from sellyond.procurement_order_lines
       where organization_id=$1 and id=any($2::uuid[]) order by source_row_number,id`,
      [fixture.organizationId, allLineIds],
    )
    expect(saved.rows.slice(0,4).map((row) => row.purpose)).toEqual(['cross_border_stock', 'gift', 'consumable', 'personal_use'])
    expect(saved.rows.slice(4).every((row) => row.purpose === 'cross_border_stock')).toBe(true)
    expect(saved.rows.every((row) => row.received_good_qty === '0.000000' && row.sku_id === null)).toBe(true)
    const after = await organizationPostingCounts(database)
    expect(after).toEqual(before)
    await expect(queuePanel).toHaveAttribute('data-saving', 'false')
    await page.getByRole('button', { name: '关闭 1688 订单导入与用途清单' }).click()
    await page.getByRole('tab', { name: /全部订单/ }).click()
    await page.getByLabel('关键词', { exact: true }).fill(order.rows[0]!.external_order_id)
    await expect(page.locator(`[data-testid="procurement-order-line"][data-order-code="${order.rows[0]!.order_code}"]`)).toHaveCount(allLineIds.length)
  } finally {
    await database.close()
  }
})
