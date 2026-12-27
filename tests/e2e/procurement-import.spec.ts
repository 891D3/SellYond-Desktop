import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { Database } from '../../apps/server/src/db.js'
import { runtimeConfigFromEnvironment } from '../../apps/server/src/config.js'
import { e2eResponseTimeout, waitForApiResponse } from './helpers.js'

type Fixture = { admin: { email: string; password: string }; organizationId: string; adminUserId: string }
const requireFromServer = createRequire(resolve(process.cwd(), 'apps/server/package.json'))
const ExcelJS = requireFromServer('exceljs') as typeof import('exceljs')
let fixture: Fixture

test.use({ trace: 'off' })

test.beforeAll(async () => {
  fixture = JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
})

async function login(page: Page) {
  await page.goto('/')
  await page.getByLabel('邮箱').fill(fixture.admin.email)
  await page.getByLabel('密码').fill(fixture.admin.password)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
  await page.goto('/#procurement-orders')
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible({ timeout: e2eResponseTimeout })
  const dialog = page.getByRole('dialog')
  await page.getByTestId('procurement-actions').getByRole('button', { name: /1688订单导入/ }).click()
  await expect(dialog).toBeVisible()
  const queue = page.getByTestId('procurement-purpose-queue')
  if (await queue.isVisible().catch(() => false)) {
    await expect(queue).toHaveAttribute('data-loading', 'false')
    await page.getByRole('button', { name: '导入1688', exact: true }).click()
  }
  await expect(page.getByTestId('procurement-import-workbench')).toBeVisible()
}

async function uniqueWorkbook(name: string, overrides: { quantities?: Record<number, number>; unitPrices?: Record<number, number> } = {}) {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await readFile(resolve(process.cwd(), 'tests/fixtures/procurement', name)))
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
  for (const [row, quantity] of Object.entries(overrides.quantities ?? {})) worksheet.getRow(Number(row)).getCell(21).value = quantity
  for (const [row, unitPrice] of Object.entries(overrides.unitPrices ?? {})) worksheet.getRow(Number(row)).getCell(20).value = unitPrice
  return { bytes: Buffer.from(await workbook.xlsx.writeBuffer()), orderIds: [...orderIds.values()] }
}

/** 创建单订单合成导出，允许第二份文件保留较少行但继续保留原表头总价。 */
async function partialRefundWorkbook(lineCount: number, options: { includeGuardPair?: boolean; includeGuardLine?: boolean; includeZeroCountOrder?: boolean } = {}) {
  const workbook = new ExcelJS.Workbook()
  const worksheet = workbook.addWorksheet('synthetic')
  const headers = Array.from({ length: 50 }, (_, index) => `Synthetic column ${index + 1}`)
  Object.assign(headers, { 0: '订单编号', 3: '卖家公司名', 5: '货品总价(元)', 6: '运费(元)', 7: '涨价或折扣(元)', 8: '实付款(元)', 9: '订单状态', 10: '订单创建时间', 18: '货品标题', 19: '单价(元)', 20: '数量', 24: 'Offer ID', 25: 'SKU ID', 28: '货品种类' })
  worksheet.addRow(headers)
  const runNonce = BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 10)}`)
  const orderId = String(9750000000000000000n + BigInt(Date.now()) * 1000n + runNonce)
  const addLine = (id: string, index: number, count: number, goods: number, price: number) => {
    const row = worksheet.addRow([])
    const cells: Record<number, string | number> = {
      1: id, 4: 'Synthetic Refund Supplier', 6: goods, 7: 0, 8: 0, 9: goods, 10: '等待买家确认收货',
      19: `Synthetic refund line ${index}`, 20: price, 21: 1, 22: '件',
      25: String(1044000036000 + index), 26: String(6288000070000 + index), 29: count,
    }
    for (const [column, value] of Object.entries(cells)) row.getCell(Number(column)).value = value
  }
  for (let index = 1; index <= lineCount; index += 1) addLine(orderId, index, lineCount, 151.2, lineCount === 20 ? 7.56 : 8.475)
  const guardOrderId = String(BigInt(orderId) + 1n)
  if (options.includeGuardPair) {
    addLine(guardOrderId, 101, 2, 10, 5)
    addLine(guardOrderId, 102, 2, 10, 5)
  } else if (options.includeGuardLine) addLine(guardOrderId, 101, 1, 5, 5)
  const zeroCountOrderId = String(BigInt(orderId) + 2n)
  if (options.includeZeroCountOrder) addLine(zeroCountOrderId, 90, 0, 0, 5)
  return { bytes: Buffer.from(await workbook.xlsx.writeBuffer()), orderId, guardOrderId, zeroCountOrderId }
}

async function selectFile(page: Page, filename: string, bytes: Buffer) {
  await page.getByLabel('1688 订单文件').setInputFiles({ name: filename, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: bytes })
}

/** 逐步确认预览、错误隔离与入库；每一步的按钮状态都从真实页面交互完成。 */
async function confirmImport(page: Page, options: { acceptUnmatchedSuppliers?: boolean } = {}) {
  await page.getByRole('button', { name: '继续校验确认' }).click()
  const supplierDialog = page.getByTestId('procurement-unmatched-suppliers-dialog')
  if (await supplierDialog.isVisible().catch(() => false)) {
    if (options.acceptUnmatchedSuppliers) await supplierDialog.getByRole('button', { name: /确认创建并关联所选/ }).click()
    else await supplierDialog.getByRole('button', { name: '暂不创建，仅保留名称快照' }).click()
  }
  await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
  await page.getByRole('button', { name: '进入入库' }).click()
  await page.getByRole('button', { name: '确认导入快照' }).click()
  await expect(page.getByTestId('procurement-import-result-notice')).toBeVisible()
}

/** 仅读取本组织已有收货/成本记录；batch 1 不创建这些表，也不写入这些账本。 */
async function readPostingCounts(database: Database) {
  const tables = ['sellyond.procurement_receipts', 'sellyond.purchase_cost_lots', 'sellyond.inventory_cost_ledger'] as const
  const counts: Record<string, string | null> = {}
  for (const table of tables) {
    const exists = await database.query<{ relation: string | null }>('select to_regclass($1)::text as relation', [table])
    if (!exists.rows[0]?.relation) {
      counts[table] = null
      continue
    }
    const result = await database.query<{ count: string }>(`select count(*)::text as count from ${table} where organization_id=$1`, [fixture.organizationId])
    counts[table] = result.rows[0]?.count ?? '0'
  }
  return counts
}

test('AC-1.1 Web→API→PostgreSQL keeps synthetic 49-row import and exact six-decimal paid allocation', async ({ page }) => {
  const upload = await uniqueWorkbook('1688-ac1-synthetic.xlsx')
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    await login(page)
    const postingCountsBefore = await readPostingCounts(database)
    await selectFile(page, 'ac1-synthetic.xlsx', upload.bytes)
    const preview = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
    await page.getByRole('button', { name: '校验并预览' }).click()
    expect((await preview).status()).toBe(200)
    await expect(page.getByTestId('procurement-import-summary')).toContainText('可导入 44 行')
    await expect(page.getByTestId('procurement-import-summary')).toContainText('已跳过 2 笔交易关闭订单')
    await expect(page.getByTestId('procurement-import-summary')).toContainText(upload.orderIds[8]!)
    await expect(page.getByTestId('procurement-import-summary')).toContainText(upload.orderIds[9]!)
    const resultResponse = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
    await confirmImport(page)
    const response = await resultResponse
    expect(response.status()).toBe(201)
    const result = await response.json() as { result: { createdCount: number; failedCount: number } }
    expect(result.result).toMatchObject({ createdCount: 44, skippedCount: 5, failedCount: 0 })
    const stored = await database.query<{ order_count: string; line_count: string; paid_total: string; shipping_fee: string; net_goods: string; closed_orders: string }>(
      `select count(distinct o.id)::text order_count,count(l.id)::text line_count,
         max(o.paid_total_amount) filter (where o.external_order_id=$2)::text paid_total,
         max(o.shipping_fee_amount) filter (where o.external_order_id=$2)::text shipping_fee,
         max(l.line_goods_amount_net) filter (where o.external_order_id=$2)::text net_goods,
         count(distinct o.id) filter (where o.status='closed')::text closed_orders
       from sellyond.procurement_orders o join sellyond.procurement_order_lines l
         on l.organization_id=o.organization_id and l.procurement_order_id=o.id
       where o.organization_id=$1 and o.external_order_id=any($3::text[])`,
      [fixture.organizationId, upload.orderIds[0], upload.orderIds],
    )
    expect(stored.rows[0]).toMatchObject({ order_count: '8', line_count: '44', paid_total: '11.000000', shipping_fee: '6.000000', net_goods: '5.000000', closed_orders: '0' })
    expect(await readPostingCounts(database)).toEqual(postingCountsBefore)
    await page.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
  } finally {
    await database.close()
  }
})

test('20 to 8 retained rows warn as partial refund, preserve header totals and protect missing received/mapped lines', async ({ page }) => {
  const full = await partialRefundWorkbook(20, { includeGuardPair: true })
  const retained = await partialRefundWorkbook(8, { includeGuardLine: true, includeZeroCountOrder: true })
  const firstImportEight = await partialRefundWorkbook(8)
  // Rebuild the 8-row upload with the first import order id and a distinct hard-error order.
  const makeWithIds = async () => {
    const workbook = new ExcelJS.Workbook()
    const worksheet = workbook.addWorksheet('synthetic')
    const source = new ExcelJS.Workbook()
    await source.xlsx.load(retained.bytes)
    const sourceSheet = source.worksheets[0]!
    for (let row = 1; row <= sourceSheet.rowCount; row += 1) worksheet.addRow(sourceSheet.getRow(row).values as ExcelJS.CellValue[])
    worksheet.getRow(2).getCell(1).value = full.orderId
    for (let row = 3; row <= 9; row += 1) worksheet.getRow(row).getCell(1).value = null
    worksheet.getRow(10).getCell(1).value = full.guardOrderId
    return Buffer.from(await workbook.xlsx.writeBuffer())
  }
  const retainedBytes = await makeWithIds()
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    await login(page)
    const syntheticSku = await page.evaluate(async (organizationId) => {
      const response = await fetch(`/api/organizations/${organizationId}/products`, {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Item 306 synthetic refund SKU', sourceKey: `item306-refund-${crypto.randomUUID()}`, skus: [{ variantAttributes: { 颜色: '合成蓝' }, unitCode: 'pcs' }], supplierOffers: [] }),
      })
      return { status: response.status, body: await response.json() as { bundle?: { skus?: Array<{ id: string }> } } }
    }, fixture.organizationId)
    expect(syntheticSku.status).toBe(201)
    const syntheticSkuId = syntheticSku.body.bundle?.skus?.[0]?.id
    expect(syntheticSkuId).toBeTruthy()
    await selectFile(page, 'synthetic-20-lines.xlsx', full.bytes)
    const firstPreview = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
    await page.getByRole('button', { name: '校验并预览' }).click()
    expect((await firstPreview).status()).toBe(200)
    await expect(page.getByTestId('procurement-import-summary')).toContainText('可导入 22 行')
    const firstCommit = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
    await confirmImport(page)
    const firstCommitResponse = await firstCommit
    expect(firstCommitResponse.status()).toBe(201)
    const firstCommitBody = await firstCommitResponse.json() as { result: { createdCount: number; failedCount: number } }
    expect(firstCommitBody.result).toMatchObject({ createdCount: 22, failedCount: 0 })

    await database.query(
      `update sellyond.procurement_order_lines set purpose='personal_use',sku_id=$3
       where organization_id=$1 and procurement_order_id=(select id from sellyond.procurement_orders where organization_id=$1 and external_order_id=$2)
         and source_row_number=16`, [fixture.organizationId, full.orderId, syntheticSkuId],
    )
    await database.query(
      `update sellyond.procurement_order_lines set purpose='cross_border_stock'
       where organization_id=$1 and procurement_order_id=(select id from sellyond.procurement_orders where organization_id=$1 and external_order_id=$2)
         and source_row_number<>16`, [fixture.organizationId, full.orderId],
    )
    await database.query(
      `update sellyond.procurement_order_lines set received_good_qty=1
       where organization_id=$1 and procurement_order_id=(select id from sellyond.procurement_orders where organization_id=$1 and external_order_id=$2)
         and external_line_id like '%1044000036102:%'`, [fixture.organizationId, full.guardOrderId],
    )

    await page.getByRole('button', { name: '导入1688', exact: true }).click()
    await selectFile(page, 'synthetic-8-lines-and-zero-count.xlsx', retainedBytes)
    const preview = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
    await page.getByRole('button', { name: '校验并预览' }).click()
    const previewResponse = await preview
    expect(previewResponse.status()).toBe(200)
    const previewBody = await previewResponse.json() as { preview: { errors: Array<{ rowNumber: number; code: string }> } }
    expect(previewBody.preview.errors.filter((issue) => issue.rowNumber === 11).map((issue) => issue.code).sort()).toEqual(['order_goods_total_mismatch', 'order_item_count_mismatch'])
    const summary = page.getByTestId('procurement-import-summary')
    await expect(summary).toContainText('可导入 9 行')
    await expect(summary).toContainText('疑似部分退款')
    await expect(summary).toContainText('83.40')
    await expect(page.getByRole('region', { name: '错误行隔离' })).toContainText('商品行数与订单商品数不一致')
    const committed = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
    await confirmImport(page)
    const commitResponse = await committed
    expect(commitResponse.status()).toBe(201)
    const body = await commitResponse.json() as { result: { createdCount: number; updatedCount: number; failedCount: number; warnings: Array<{ externalOrderId: string; diffAmount: string }>; errors: Array<{ rowNumber: number; code: string }> } }
    expect(body.result).toMatchObject({ createdCount: 0, updatedCount: 8, skippedCount: 1, failedCount: 1 })
    expect(body.result.errors.filter((issue) => issue.rowNumber === 11).map((issue) => issue.code).sort()).toEqual(['order_goods_total_mismatch', 'order_item_count_mismatch'])
    expect(body.result.warnings).toContainEqual({ externalOrderId: full.orderId, code: 'order_goods_total_partial_refund_suspected', diffAmount: '83.400000' })

    const state = await database.query<{ goods: string; paid: string; suspected: boolean; diff: string; rows: string; missing: string; active_goods: string; mapped_purpose: string; mapped_sku: string | null; guard_missing: boolean; zero_count_rows: string }>(
      `select o.goods_total_amount::text goods,o.paid_total_amount::text paid,o.partial_refund_suspected suspected,
         o.suspected_refund_diff_amount::text diff,count(l.id)::text rows,
         count(*) filter(where l.source_line_missing)::text missing,
         sum(l.line_goods_amount_net) filter(where not l.source_line_missing and l.source_row_number between 2 and 9)::text active_goods,
         max(l.purpose) filter(where l.source_row_number=16) mapped_purpose,
         max(l.sku_id::text) filter(where l.source_row_number=16) mapped_sku,
         (select bool_or(gl.received_good_qty::numeric>0 and not gl.source_line_missing) from sellyond.procurement_order_lines gl join sellyond.procurement_orders go on go.organization_id=gl.organization_id and go.id=gl.procurement_order_id where go.organization_id=$1 and go.external_order_id=$4) guard_missing,
         (select count(*)::text from sellyond.procurement_order_lines zl join sellyond.procurement_orders zo on zo.organization_id=zl.organization_id and zo.id=zl.procurement_order_id where zo.organization_id=$1 and zo.external_order_id=$3) zero_count_rows
       from sellyond.procurement_orders o join sellyond.procurement_order_lines l on l.organization_id=o.organization_id and l.procurement_order_id=o.id
       where o.organization_id=$1 and o.external_order_id=$2 group by o.goods_total_amount,o.paid_total_amount,o.partial_refund_suspected,o.suspected_refund_diff_amount`,
      [fixture.organizationId, full.orderId, retained.zeroCountOrderId, full.guardOrderId],
    )
    expect(state.rows[0]).toMatchObject({ goods: '151.200000', paid: '151.200000', suspected: true, diff: '83.400000', rows: '20', missing: '12', active_goods: '67.800000', mapped_purpose: 'personal_use', mapped_sku: syntheticSkuId, guard_missing: true, zero_count_rows: '0' })
    await page.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(page.getByRole('dialog')).toBeHidden()
    await page.getByLabel('关键词', { exact: true }).fill(full.orderId)
    await expect(page.getByText('疑似部分退款', { exact: true })).toBeVisible()
    await expect(page.getByText('来源缺失 · 只读', { exact: true })).toHaveCount(12)
    const missingLine = page.getByText('来源缺失 · 只读', { exact: true }).first()
    await expect(missingLine).toBeVisible()
    await expect(missingLine).toHaveAttribute('data-slot', 'badge')
    const missingRow = missingLine.locator('xpath=ancestor::tr')
    await expect(missingRow.locator('.procurement-amount-cell')).toHaveClass(/opacity-50/)
    await expect(missingRow.getByRole('checkbox')).toBeDisabled()
    await expect(page.getByTestId('procurement-order-group-paid').first()).toContainText('¥151.20')
    await expect(page.getByText('疑似部分退款', { exact: true })).toHaveAttribute('title', /原货品总价 ¥151\.20；保留行合计 ¥67\.80；疑似差额 ¥83\.40；原实付 ¥151\.20/)

    await page.getByRole('button', { name: /1688订单导入/ }).click()
    await page.getByTestId('procurement-purpose-queue').getByRole('button', { name: '导入1688', exact: true }).click()
    await selectFile(page, 'synthetic-first-eight.xlsx', firstImportEight.bytes)
    const firstEightPreview = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
    await page.getByRole('button', { name: '校验并预览' }).click()
    expect((await firstEightPreview).status()).toBe(200)
    await expect(page.getByTestId('procurement-import-summary')).toContainText('可导入 8 行')
    const firstEightCommit = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
    await confirmImport(page)
    const firstEightBody = await (await firstEightCommit).json() as { result: { createdCount: number; skippedCount: number; failedCount: number } }
    expect(firstEightBody.result).toMatchObject({ createdCount: 8, skippedCount: 0, failedCount: 0 })

    await page.getByRole('button', { name: '导入1688', exact: true }).click()
    await selectFile(page, 'synthetic-first-eight-replay.xlsx', firstImportEight.bytes)
    const replayPreview = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
    await page.getByRole('button', { name: '校验并预览' }).click()
    expect((await replayPreview).status()).toBe(200)
    const replayCommit = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
    await confirmImport(page)
    const replayBody = await (await replayCommit).json() as { result: { createdCount: number; skippedCount: number; failedCount: number } }
    expect(replayBody.result).toMatchObject({ createdCount: 0, skippedCount: 8, failedCount: 0 })
  } finally {
    await database.close()
  }
})

test('采购列表和导入预览格式化显示数量与金额，但 API 仍保留六位精度', async ({ page }) => {
  const upload = await uniqueWorkbook('1688-ac1-synthetic.xlsx', {
    quantities: { 2: 100, 3: 1.125 },
    unitPrices: { 2: 0.08, 3: 1.777778 },
  })
  await login(page)
  await selectFile(page, 'display-format-synthetic.xlsx', upload.bytes)
  const previewPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
  await page.getByRole('button', { name: '校验并预览' }).click()
  const response = await previewPromise
  expect(response.status()).toBe(200)
  const body = await response.json() as { preview: { lines: Array<{ orderedQty: string; lineGoodsAmountNet: string; shippingFeeAmount: string }> } }
  expect(body.preview.lines.slice(0, 2).map((line) => line.orderedQty)).toEqual(['100.000000', '1.125000'])
  expect(body.preview.lines[0]).toMatchObject({ lineGoodsAmountNet: '5.000000', shippingFeeAmount: '6.000000' })

  const tableRows = page.getByTestId('procurement-import-preview-table').locator('tbody tr')
  await expect(tableRows.nth(0).locator('td').nth(4)).toHaveText('100 件')
  await expect(tableRows.nth(0).locator('td').nth(5)).toHaveText('¥5.00')
  await expect(tableRows.nth(0).locator('td').nth(6)).toHaveText('¥6.00')
  await expect(tableRows.nth(1).locator('td').nth(4)).toHaveText('1.125 件')
})

test('AC-1.2 three imports of the same synthetic 50-row snapshot create no records on replay', async ({ page }) => {
  const upload = await uniqueWorkbook('1688-idempotency-50-synthetic.xlsx')
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    await login(page)
    const postingCountsBefore = await readPostingCounts(database)
    await selectFile(page, 'ac1.2-synthetic.xlsx', upload.bytes)
    const preview = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
    await page.getByRole('button', { name: '校验并预览' }).click()
    expect((await preview).status()).toBe(200)
    await expect(page.getByTestId('procurement-import-summary')).toContainText('50 行可导入')
    const counts: Array<{ createdCount: number; skippedCount: number; failedCount: number }> = []
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) {
        await page.getByRole('button', { name: '导入1688', exact: true }).click()
        await selectFile(page, 'ac1.2-synthetic.xlsx', upload.bytes)
        const nextPreview = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
        await page.getByRole('button', { name: '校验并预览' }).click()
        expect((await nextPreview).status()).toBe(200)
      }
      const responsePromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
      await confirmImport(page)
      const response = await responsePromise
      expect(response.status()).toBe(201)
      const body = await response.json() as { result: { createdCount: number; skippedCount: number; failedCount: number } }
      counts.push({
        createdCount: body.result.createdCount,
        skippedCount: body.result.skippedCount,
        failedCount: body.result.failedCount,
      })
    }
    expect(counts).toEqual([
      { createdCount: 50, skippedCount: 0, failedCount: 0 },
      { createdCount: 0, skippedCount: 50, failedCount: 0 },
      { createdCount: 0, skippedCount: 50, failedCount: 0 },
    ])
    const stored = await database.query<{ order_count: string; line_count: string; import_rows: string }>(
      `select count(distinct o.id)::text order_count,count(distinct l.id)::text line_count,
         (select count(*)::text from sellyond.procurement_import_rows r join sellyond.procurement_import_jobs j
           on j.organization_id=r.organization_id and j.id=r.import_job_id
           where j.organization_id=$1 and r.external_order_id=any($2::text[])) import_rows
       from sellyond.procurement_orders o left join sellyond.procurement_order_lines l
         on l.organization_id=o.organization_id and l.procurement_order_id=o.id
       where o.organization_id=$1 and o.external_order_id=any($2::text[])`,
      [fixture.organizationId, upload.orderIds],
    )
    expect(stored.rows[0]).toEqual({ order_count: '20', line_count: '50', import_rows: '150' })
    expect(await readPostingCounts(database)).toEqual(postingCountsBefore)
  } finally {
    await database.close()
  }
})
