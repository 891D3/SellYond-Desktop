import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { Database } from '../../apps/server/src/db.js'
import { runtimeConfigFromEnvironment } from '../../apps/server/src/config.js'
import { e2eResponseTimeout, waitForApiResponse } from './helpers.js'

type Fixture = { admin: { email: string; password: string }; member: { email: string; password: string }; organizationId: string; memberOrganizationId: string }
type SupplierSummary = {
  matchedSupplierCount: number
  createdSuppliers: Array<{ id: string; supplierCode: string; name: string }>
  unlinkedSupplierNames: string[]
  supplierLinkAvailable: boolean
}
type PreviewBody = {
  preview: {
    validCount: number
    failedCount: number
    supplierSummary: {
      matched: Array<{ name: string; supplierId: string; supplierCode: string; orderCount: number; lineCount: number }>
      unmatched: Array<{ name: string; orderCount: number; lineCount: number }>
    }
  }
}
type ImportBody = { result: { createdCount: number; updatedCount: number; skippedCount: number; failedCount: number; supplierSummary: SupplierSummary } }

const requireFromServer = createRequire(resolve(process.cwd(), 'apps/server/package.json'))
const ExcelJS = requireFromServer('exceljs') as typeof import('exceljs')
const screenshotDirectory = resolve(process.cwd(), 'test-results/private-procurement-batch3-screenshots')
const item338ScreenshotDirectory = resolve(process.cwd(), 'test-results/item338-import-supplier-badge')
let fixture: Fixture

test.use({ trace: 'off' })
test.describe.configure({ timeout: 180_000 })

test.beforeAll(async () => {
  fixture = JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
  await mkdir(screenshotDirectory, { recursive: true })
})

async function login(page: Page, user: { email: string; password: string } = fixture.admin) {
  await page.goto('/')
  await page.getByLabel('邮箱').fill(user.email)
  await page.getByLabel('密码').fill(user.password)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
  await page.goto('/#procurement-orders')
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible({ timeout: e2eResponseTimeout })
}

async function openImportFlow(page: Page) {
  const dialog = page.getByRole('dialog')
  const workbench = page.getByTestId('procurement-import-workbench')
  if (await workbench.isVisible().catch(() => false)) return
  if (!await dialog.isVisible().catch(() => false)) {
    await page.getByTestId('procurement-actions').getByRole('button', { name: /1688订单导入/ }).click()
  }
  await expect(dialog).toBeVisible()
  const queue = page.getByTestId('procurement-purpose-queue')
  if (await queue.isVisible().catch(() => false)) {
    await expect(queue).toHaveAttribute('data-loading', 'false')
    await page.getByRole('button', { name: '导入1688', exact: true }).click()
  }
  await expect(workbench).toBeVisible()
}

async function api<T>(page: Page, path: string, method = 'GET', body?: unknown, organizationId = fixture.organizationId) {
  return page.evaluate(async ({ url, verb, data }) => {
    const response = await fetch(url, {
      method: verb,
      credentials: 'same-origin',
      headers: data === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    })
    return { status: response.status, body: await response.json() as T }
  }, { url: `/api/organizations/${organizationId}${path}`, verb: method, data: body })
}

async function createSupplier(page: Page, name: string, organizationId = fixture.organizationId) {
  const response = await api<{ bundle: { supplier: { id: string; supplier_code: string; name: string } }; error?: string }>(page, '/suppliers', 'POST', { name }, organizationId)
  expect(response.status, JSON.stringify(response.body)).toBe(201)
  return response.body.bundle.supplier
}

/** 读取合成 49 行夹具并替换订单号与卖家公司名，避免不同用例共享业务状态。 */
async function uniqueSupplierWorkbook(supplierForOrder: (orderIndex: number, orderCount: number) => string) {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await readFile(resolve(process.cwd(), 'tests/fixtures/procurement/1688-ac1-synthetic.xlsx')))
  const worksheet = workbook.worksheets[0]
  if (!worksheet) throw new Error('synthetic procurement workbook is missing')
  const orderIds = new Map<string, string>()
  const orderRows = new Map<string, number[]>()
  let firstId = 9700000000000000000n + BigInt(Date.now()) * 1000n + BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 10)}`)
  let currentOriginal = ''
  for (let row = 2; row <= worksheet.rowCount; row += 1) {
    const cell = worksheet.getRow(row).getCell(1)
    if (cell.isMerged && cell.master.address !== cell.address) {
      orderRows.get(currentOriginal)!.push(row)
      continue
    }
    const original = String(cell.value ?? '')
    if (!original) continue
    currentOriginal = original
    if (!orderIds.has(original)) {
      orderIds.set(original, String(firstId))
      firstId += 1n
    }
    cell.value = orderIds.get(original)!
    const rows = orderRows.get(original) ?? []
    rows.push(row)
    orderRows.set(original, rows)
  }
  const ids = [...orderIds.values()]
  // 按订单顺序统一卖家公司名，保持同一订单内所有行一致。
  let orderIndex = 0
  for (const original of orderIds.keys()) {
    const supplierName = supplierForOrder(orderIndex, ids.length)
    for (const row of orderRows.get(original) ?? []) worksheet.getRow(row).getCell(4).value = supplierName
    orderIndex += 1
  }
  return { bytes: Buffer.from(await workbook.xlsx.writeBuffer()), orderIds: ids }
}

async function selectFile(page: Page, name: string, bytes: Buffer) {
  await page.getByLabel('1688 订单文件').setInputFiles({
    name,
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: bytes,
  })
}

function shortSuffix() {
  return randomUUID().replaceAll('-', '').slice(0, 8)
}

test('导入名精确匹配组织内活跃供应商时自动关联并保留名称快照', async ({ page }) => {
  const name = `合成匹配供应商-${shortSuffix()}`
  const upload = await uniqueSupplierWorkbook(() => name)
  await login(page)
  const supplier = await createSupplier(page, name)
  await openImportFlow(page)
  await selectFile(page, 'supplier-auto-link.xlsx', upload.bytes)
  const previewPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
  await page.getByRole('button', { name: '校验并预览' }).click()
  const previewResponse = await previewPromise
  expect(previewResponse.status()).toBe(200)
  const previewBody = await previewResponse.json() as PreviewBody
  expect(previewBody.preview.supplierSummary.matched).toEqual([{
    name, supplierId: supplier.id, supplierCode: supplier.supplier_code, orderCount: 8, lineCount: 44,
  }])
  expect(previewBody.preview.supplierSummary.unmatched).toEqual([])
  await expect(page.getByTestId('procurement-supplier-match-summary')).toContainText(`已匹配供应商 ${name}`)
  const matchedBadge = page.getByTestId('procurement-import-preview-table').locator('[data-supplier-matched="true"] [data-testid="procurement-preview-supplier-cell"] [data-slot="badge"]').first()
  await expect(matchedBadge).toHaveText('已匹配')
  await expect(matchedBadge).toHaveClass(/bg-success/)
  await page.getByRole('button', { name: '继续校验确认' }).click()
  await expect(page.getByTestId('procurement-unmatched-suppliers-dialog')).toHaveCount(0)
  await expect(page.getByTestId('procurement-supplier-confirm-section')).toContainText('全部供应商已精确匹配')
  await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
  await page.getByRole('button', { name: '进入入库' }).click()
  const importPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
  await page.getByRole('button', { name: '确认导入快照' }).click()
  const importResponse = await importPromise
  expect(importResponse.status()).toBe(201)
  const importBody = await importResponse.json() as ImportBody
  expect(importBody.result).toMatchObject({ createdCount: 44, skippedCount: 5, failedCount: 0 })
  expect(importBody.result.supplierSummary).toMatchObject({
    matchedSupplierCount: 1, createdSuppliers: [], unlinkedSupplierNames: [], supplierLinkAvailable: true,
  })

  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const linked = await database.query<{ total: string; linked: string }>(
      `select count(*)::text total,
         count(*) filter (where supplier_id=$3 and supplier_name_snapshot=$4)::text linked
       from sellyond.procurement_orders
       where organization_id=$1 and external_order_id=any($2::text[])`,
      [fixture.organizationId, upload.orderIds, supplier.id, name],
    )
    expect(linked.rows[0]).toEqual({ total: '8', linked: '8' })
  } finally {
    await database.close()
  }
})

test('未匹配供应商弹层确认新建并关联，重复导入同一文件保持幂等', async ({ page }) => {
  const suffix = shortSuffix()
  const supplierA = `合成新建供应商A-${suffix}`
  const supplierB = `合成新建供应商B-${suffix}`
  const upload = await uniqueSupplierWorkbook((index, count) => index < Math.ceil(count / 2) ? supplierA : supplierB)
  await login(page)
  await openImportFlow(page)
  await selectFile(page, 'supplier-create-link.xlsx', upload.bytes)
  const previewPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
  await page.getByRole('button', { name: '校验并预览' }).click()
  const previewResponse = await previewPromise
  expect(previewResponse.status()).toBe(200)
  const previewBody = await previewResponse.json() as PreviewBody
  expect(previewBody.preview.supplierSummary.matched).toEqual([])
  const unmatchedByName = new Map(previewBody.preview.supplierSummary.unmatched.map((item) => [item.name, item]))
  expect([...unmatchedByName.keys()].sort()).toEqual([supplierA, supplierB].sort())
  const unmatchedBadge = page.getByTestId('procurement-import-preview-table').locator('[data-supplier-matched="false"] [data-testid="procurement-preview-supplier-cell"] [data-slot="badge"]').first()
  await expect(unmatchedBadge).toHaveText('未匹配')
  await expect(unmatchedBadge).toHaveClass(/bg-warning/)

  await page.getByRole('button', { name: '继续校验确认' }).click()
  const dialog = page.getByTestId('procurement-unmatched-suppliers-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('未匹配供应商确认')
  const rows = dialog.getByTestId('procurement-unmatched-supplier-row')
  await expect(rows).toHaveCount(2)
  for (const name of [supplierA, supplierB]) {
    const row = dialog.locator(`[data-supplier-name="${name}"]`)
    await expect(row).toContainText(name)
    const stats = unmatchedByName.get(name)!
    await expect(row.locator('td').nth(2)).toHaveText(String(stats.orderCount))
    await expect(row.locator('td').nth(3)).toHaveText(String(stats.lineCount))
    await expect(dialog.getByRole('checkbox', { name: `新建供应商 ${name}` })).toBeChecked()
  }
  await expect(dialog.getByRole('checkbox', { name: '全选未匹配供应商' })).toBeChecked()
  await dialog.getByRole('button', { name: '确认创建并关联所选（2）' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('procurement-supplier-confirm-section')).toContainText('将新建 2 家并关联')
  await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
  await page.getByRole('button', { name: '进入入库' }).click()
  const importPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
  await page.getByRole('button', { name: '确认导入快照' }).click()
  const importResponse = await importPromise
  expect(importResponse.status()).toBe(201)
  const importBody = await importResponse.json() as ImportBody
  expect(importBody.result).toMatchObject({ createdCount: 44, skippedCount: 5, failedCount: 0 })
  expect(importBody.result.supplierSummary.createdSuppliers.map((item) => item.name).sort()).toEqual([supplierA, supplierB].sort())
  expect(importBody.result.supplierSummary.createdSuppliers.every((item) => /^[A-Z]{2,8}\d{10}$/.test(item.supplierCode))).toBe(true)
  expect(importBody.result.supplierSummary.unlinkedSupplierNames).toEqual([])

  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const created = await database.query<{ id: string; supplier_code: string; name: string }>(
      `select id, supplier_code, name from sellyond.suppliers
       where organization_id=$1 and name=any($2::text[]) and status='active' order by name`,
      [fixture.organizationId, [supplierA, supplierB]],
    )
    expect(created.rows).toHaveLength(2)
    const supplierByName = new Map(created.rows.map((row) => [row.name, row]))
    const linked = await database.query<{ snapshot: string; total: string; linked: string }>(
      `select o.supplier_name_snapshot snapshot, count(*)::text total,
         count(*) filter (where s.id is not null and s.name=o.supplier_name_snapshot and s.status='active')::text linked
       from sellyond.procurement_orders o
       left join sellyond.suppliers s on s.organization_id=o.organization_id and s.id=o.supplier_id
       where o.organization_id=$1 and o.external_order_id=any($2::text[])
       group by o.supplier_name_snapshot order by o.supplier_name_snapshot`,
      [fixture.organizationId, upload.orderIds],
    )
    expect(linked.rows).toHaveLength(2)
    for (const row of linked.rows) {
      expect(row.total).toBe(row.linked)
      expect(supplierByName.get(row.snapshot)?.id).toBeTruthy()
    }
    const linkedSupplierIds = await database.query<{ snapshot: string; supplier_id: string }>(
      `select supplier_name_snapshot snapshot, supplier_id::text from sellyond.procurement_orders
       where organization_id=$1 and external_order_id=any($2::text[])`,
      [fixture.organizationId, upload.orderIds],
    )
    for (const row of linkedSupplierIds.rows) expect(row.supplier_id).toBe(supplierByName.get(row.snapshot)?.id)

    // 第二次导入同一文件：预览直接全部匹配，不弹新建弹层，不重复创建供应商或重复关联。
    await expect(page.getByTestId('procurement-import-result-notice')).toBeVisible()
    await page.getByRole('button', { name: '导入1688', exact: true }).click()
    await selectFile(page, 'supplier-create-link.xlsx', upload.bytes)
    const secondPreviewPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
    await page.getByRole('button', { name: '校验并预览' }).click()
    const secondPreviewResponse = await secondPreviewPromise
    expect(secondPreviewResponse.status()).toBe(200)
    const secondPreviewBody = await secondPreviewResponse.json() as PreviewBody
    expect(secondPreviewBody.preview.supplierSummary.unmatched).toEqual([])
    expect(secondPreviewBody.preview.supplierSummary.matched.map((item) => item.name).sort()).toEqual([supplierA, supplierB].sort())
    await page.getByRole('button', { name: '继续校验确认' }).click()
    await expect(page.getByTestId('procurement-unmatched-suppliers-dialog')).toHaveCount(0)
    await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
    await page.getByRole('button', { name: '进入入库' }).click()
    const secondImportPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
    await page.getByRole('button', { name: '确认导入快照' }).click()
    const secondImportResponse = await secondImportPromise
    expect(secondImportResponse.status()).toBe(201)
    const secondImportBody = await secondImportResponse.json() as ImportBody
    expect(secondImportBody.result).toMatchObject({ createdCount: 0, skippedCount: 49, failedCount: 0 })
    expect(secondImportBody.result.supplierSummary.createdSuppliers).toEqual([])
    expect(secondImportBody.result.supplierSummary.unlinkedSupplierNames).toEqual([])
    const countsAfterReplay = await database.query<{ supplier_count: string; linked_count: string; order_count: string }>(
      `select
         (select count(*)::text from sellyond.suppliers where organization_id=$1 and name=any($2::text[]) and status='active') supplier_count,
         (select count(*)::text from sellyond.procurement_orders o join sellyond.suppliers s on s.organization_id=o.organization_id and s.id=o.supplier_id
           where o.organization_id=$1 and o.external_order_id=any($3::text[]) and s.name=o.supplier_name_snapshot) linked_count,
         (select count(*)::text from sellyond.procurement_orders where organization_id=$1 and external_order_id=any($3::text[])) order_count`,
      [fixture.organizationId, [supplierA, supplierB], upload.orderIds],
    )
    expect(countsAfterReplay.rows[0]).toEqual({ supplier_count: '2', linked_count: '8', order_count: '8' })
  } finally {
    await database.close()
  }
})

test('未勾选和取消未匹配供应商弹层时仅保留名称快照，不创建也不关联', async ({ page }) => {
  const suffix = shortSuffix()
  const supplierA = `合成保留供应商A-${suffix}`
  const supplierB = `合成保留供应商B-${suffix}`
  const supplierC = `合成取消供应商C-${suffix}`
  const partialUpload = await uniqueSupplierWorkbook((index, count) => index < Math.ceil(count / 2) ? supplierA : supplierB)
  const cancelledUpload = await uniqueSupplierWorkbook(() => supplierC)
  await login(page)
  await openImportFlow(page)
  await selectFile(page, 'supplier-partial-selection.xlsx', partialUpload.bytes)
  const previewPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
  await page.getByRole('button', { name: '校验并预览' }).click()
  expect((await previewPromise).status()).toBe(200)
  await page.getByRole('button', { name: '继续校验确认' }).click()
  const dialog = page.getByTestId('procurement-unmatched-suppliers-dialog')
  await expect(dialog).toBeVisible()
  await dialog.getByRole('checkbox', { name: `新建供应商 ${supplierB}` }).click()
  await expect(dialog.getByRole('checkbox', { name: `新建供应商 ${supplierA}` })).toBeChecked()
  await expect(dialog.getByRole('checkbox', { name: `新建供应商 ${supplierB}` })).not.toBeChecked()
  await dialog.getByRole('button', { name: '确认创建并关联所选（1）' }).click()
  await expect(page.getByTestId('procurement-supplier-confirm-section')).toContainText('将新建 1 家并关联')
  await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
  await page.getByRole('button', { name: '进入入库' }).click()
  const importPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
  await page.getByRole('button', { name: '确认导入快照' }).click()
  const importResponse = await importPromise
  expect(importResponse.status()).toBe(201)
  const importBody = await importResponse.json() as ImportBody
  expect(importBody.result.createdCount).toBe(44)
  expect(importBody.result.supplierSummary.createdSuppliers.map((item) => item.name)).toEqual([supplierA])
  expect(importBody.result.supplierSummary.unlinkedSupplierNames).toEqual([supplierB])

  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const suppliers = await database.query<{ name: string; id: string }>(
      `select name, id from sellyond.suppliers where organization_id=$1 and name=any($2::text[]) and status='active'`,
      [fixture.organizationId, [supplierA, supplierB]],
    )
    expect(suppliers.rows.map((row) => row.name)).toEqual([supplierA])
    const orders = await database.query<{ snapshot: string; total: string; linked: string }>(
      `select o.supplier_name_snapshot snapshot, count(*)::text total,
         count(*) filter (where o.supplier_id is not null)::text linked
       from sellyond.procurement_orders o
       where o.organization_id=$1 and o.external_order_id=any($2::text[])
       group by o.supplier_name_snapshot order by o.supplier_name_snapshot`,
      [fixture.organizationId, partialUpload.orderIds],
    )
    const bySnapshot = new Map(orders.rows.map((row) => [row.snapshot, row]))
    expect(bySnapshot.get(supplierA)?.linked).toBe(bySnapshot.get(supplierA)?.total)
    expect(bySnapshot.get(supplierB)?.linked).toBe('0')
    expect(Number(bySnapshot.get(supplierB)?.total ?? '0')).toBeGreaterThan(0)

    // 第二个文件：取消弹层，不创建供应商，也不写 supplier_id，只保留快照。
    await expect(page.getByTestId('procurement-import-result-notice')).toBeVisible()
    await page.getByRole('button', { name: '导入1688', exact: true }).click()
    await selectFile(page, 'supplier-cancel-selection.xlsx', cancelledUpload.bytes)
    const cancelPreviewPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
    await page.getByRole('button', { name: '校验并预览' }).click()
    expect((await cancelPreviewPromise).status()).toBe(200)
    await page.getByRole('button', { name: '继续校验确认' }).click()
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: '暂不创建，仅保留名称快照' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.getByTestId('procurement-supplier-confirm-section')).toContainText('仅保留名称快照')
    await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
    await page.getByRole('button', { name: '进入入库' }).click()
    const cancelImportPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
    await page.getByRole('button', { name: '确认导入快照' }).click()
    const cancelImportResponse = await cancelImportPromise
    expect(cancelImportResponse.status()).toBe(201)
    const cancelImportBody = await cancelImportResponse.json() as ImportBody
    expect(cancelImportBody.result.createdCount).toBe(44)
    expect(cancelImportBody.result.supplierSummary.createdSuppliers).toEqual([])
    expect(cancelImportBody.result.supplierSummary.unlinkedSupplierNames).toEqual([supplierC])
    const cancelledSuppliers = await database.query<{ count: string }>(
      `select count(*)::text count from sellyond.suppliers where organization_id=$1 and name=$2`,
      [fixture.organizationId, supplierC],
    )
    expect(cancelledSuppliers.rows[0]?.count).toBe('0')
    const cancelledOrders = await database.query<{ snapshot: string; total: string; linked: string }>(
      `select supplier_name_snapshot snapshot, count(*)::text total,
         count(*) filter (where supplier_id is not null)::text linked
       from sellyond.procurement_orders
       where organization_id=$1 and external_order_id=any($2::text[])
       group by supplier_name_snapshot`,
      [fixture.organizationId, cancelledUpload.orderIds],
    )
    expect(cancelledOrders.rows).toEqual([{ snapshot: supplierC, total: '8', linked: '0' }])
  } finally {
    await database.close()
  }
})

test('供应商匹配预览与未匹配确认弹层四视口截图和几何验证', async ({ page }) => {
  const suffix = shortSuffix()
  const matchedName = `合成四视口超长匹配供应商名称用于检查单元格不会侵入商品规格列-${suffix}-用于校验省略号和边界`
  const unmatchedName = `合成四视口未匹配-${suffix}`
  const upload = await uniqueSupplierWorkbook((index, count) => index < Math.ceil(count / 2) ? matchedName : unmatchedName)
  await login(page)
  const supplier = await createSupplier(page, matchedName)
  await openImportFlow(page)
  await selectFile(page, 'supplier-viewport.xlsx', upload.bytes)
  const previewPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
  await page.getByRole('button', { name: '校验并预览' }).click()
  expect((await previewPromise).status()).toBe(200)
  await expect(page.getByTestId('procurement-supplier-match-summary')).toContainText(`已匹配供应商 ${matchedName}`)
  await expect(page.getByTestId('procurement-supplier-match-summary')).toContainText(`未匹配：${unmatchedName}`)
  expect(supplier.id).toBeTruthy()

  const viewports = [
    { width: 1920, height: 1080 },
    { width: 1440, height: 900 },
    { width: 1280, height: 900 },
    { width: 375, height: 812 },
  ]
  for (const viewport of viewports) {
    const label = `${viewport.width}x${viewport.height}`
    await page.setViewportSize(viewport)
    await expect(page.getByTestId('procurement-import-summary')).toBeVisible()
    await page.waitForTimeout(250)
    const cellGeometry = await page.evaluate(() => {
      const row = document.querySelector<HTMLElement>('[data-testid="procurement-import-preview-table"] [data-supplier-matched="true"]')
      const supplierCell = row?.querySelector<HTMLElement>('[data-testid="procurement-preview-supplier-cell"]')
      const productCell = row?.querySelector<HTMLElement>('[data-testid="procurement-preview-product-cell"]')
      const badge = supplierCell?.querySelector<HTMLElement>('[data-slot="badge"]')
      const supplierName = supplierCell?.querySelector<HTMLElement>('span[title]')
      if (!supplierCell || !productCell || !badge || !supplierName) throw new Error('供应商匹配预览单元格缺失')
      const supplier = supplierCell.getBoundingClientRect()
      const product = productCell.getBoundingClientRect()
      const badgeRect = badge.getBoundingClientRect()
      return {
        badgeRight: badgeRect.right,
        supplierRight: supplier.right,
        supplierLeft: supplier.left,
        productLeft: product.left,
        supplierCellWidth: supplier.width,
        supplierNameScrollWidth: supplierName.scrollWidth,
        supplierNameClientWidth: supplierName.clientWidth,
        badgeScrollWidth: badge.scrollWidth,
        badgeClientWidth: badge.clientWidth,
      }
    })
    expect(cellGeometry.badgeRight).toBeLessThanOrEqual(cellGeometry.supplierRight + 0.5)
    expect(cellGeometry.supplierRight).toBeLessThanOrEqual(cellGeometry.productLeft + 0.5)
    expect(cellGeometry.badgeScrollWidth).toBeGreaterThanOrEqual(cellGeometry.badgeClientWidth)
    expect(cellGeometry.supplierCellWidth).toBeLessThanOrEqual(181)
    expect(cellGeometry.supplierNameScrollWidth).toBeGreaterThan(cellGeometry.supplierNameClientWidth)
    const previewGeometry = await page.evaluate(() => {
      const summary = document.querySelector<HTMLElement>('[data-testid="procurement-supplier-match-summary"]')?.getBoundingClientRect()
      const footer = document.querySelector<HTMLElement>('[data-testid="procurement-import-dialog-footer"]')?.getBoundingClientRect()
      const popup = document.querySelector<HTMLElement>('.procurement-dialog-popup')?.getBoundingClientRect()
      return {
        viewport: `${innerWidth}x${innerHeight}`,
        documentWidth: document.documentElement.scrollWidth,
        innerWidth,
        summary: summary?.toJSON() ?? null,
        footer: footer?.toJSON() ?? null,
        popup: popup?.toJSON() ?? null,
      }
    })
    expect(previewGeometry.documentWidth, JSON.stringify(previewGeometry)).toBeLessThanOrEqual(previewGeometry.innerWidth)
    expect(previewGeometry.summary).toBeTruthy()
    expect(previewGeometry.summary!.left).toBeGreaterThanOrEqual(-0.5)
    expect(previewGeometry.summary!.right).toBeLessThanOrEqual(previewGeometry.innerWidth + 0.5)
    expect(previewGeometry.footer).toBeTruthy()
    expect(previewGeometry.footer!.top).toBeGreaterThanOrEqual(0)
    await writeFile(resolve(screenshotDirectory, `procurement-supplier-match-preview-geometry-${label}.json`), `${JSON.stringify(previewGeometry, null, 2)}\n`)
    await page.screenshot({ path: resolve(screenshotDirectory, `procurement-supplier-match-preview-${label}.png`), fullPage: true, animations: 'disabled' })
    if (viewport.width === 1440 || viewport.width === 1280 || viewport.width === 375) {
      await mkdir(item338ScreenshotDirectory, { recursive: true })
      const tableFrame = page.getByTestId('procurement-import-preview-table').locator('xpath=..')
      if (viewport.width === 375) await tableFrame.evaluate((element) => { element.scrollLeft = 180 })
      await tableFrame.screenshot({ path: resolve(item338ScreenshotDirectory, `supplier-preview-${viewport.width}-light.png`), animations: 'disabled' })
      if (viewport.width === 1440) {
        await page.evaluate(() => document.documentElement.classList.add('dark'))
        await tableFrame.screenshot({ path: resolve(item338ScreenshotDirectory, 'supplier-preview-1440-dark.png'), animations: 'disabled' })
        await page.evaluate(() => document.documentElement.classList.remove('dark'))
      }
    }

    await page.getByRole('button', { name: '继续校验确认' }).click()
    const dialog = page.getByTestId('procurement-unmatched-suppliers-dialog')
    await expect(dialog).toBeVisible()
    await page.waitForTimeout(250)
    const dialogGeometry = await page.evaluate(() => {
      const popup = document.querySelector<HTMLElement>('[data-testid="procurement-unmatched-suppliers-dialog"]')?.getBoundingClientRect()
      const tableFrame = document.querySelector<HTMLElement>('[data-testid="procurement-unmatched-suppliers-table"]')?.parentElement
      const cancelButton = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="procurement-unmatched-suppliers-dialog"] button')].find((button) => button.textContent?.includes('暂不创建'))
      const confirmButton = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="procurement-unmatched-suppliers-dialog"] button')].find((button) => button.textContent?.includes('确认创建并关联所选'))
      return {
        viewport: `${innerWidth}x${innerHeight}`,
        documentWidth: document.documentElement.scrollWidth,
        innerWidth,
        innerHeight,
        popup: popup?.toJSON() ?? null,
        tableFrameScrolls: Boolean(tableFrame && tableFrame.scrollWidth >= tableFrame.clientWidth),
        cancelButton: cancelButton?.getBoundingClientRect().toJSON() ?? null,
        confirmButton: confirmButton?.getBoundingClientRect().toJSON() ?? null,
      }
    })
    expect(dialogGeometry.documentWidth, JSON.stringify(dialogGeometry)).toBeLessThanOrEqual(dialogGeometry.innerWidth)
    expect(dialogGeometry.popup).toBeTruthy()
    expect(dialogGeometry.popup!.left).toBeGreaterThanOrEqual(-0.5)
    expect(dialogGeometry.popup!.right).toBeLessThanOrEqual(dialogGeometry.innerWidth + 0.5)
    expect(dialogGeometry.popup!.top).toBeGreaterThanOrEqual(-0.5)
    expect(dialogGeometry.popup!.bottom).toBeLessThanOrEqual(dialogGeometry.innerHeight + 0.5)
    expect(dialogGeometry.cancelButton).toBeTruthy()
    expect(dialogGeometry.cancelButton!.left).toBeGreaterThanOrEqual(-0.5)
    expect(dialogGeometry.cancelButton!.right).toBeLessThanOrEqual(dialogGeometry.innerWidth + 0.5)
    expect(dialogGeometry.confirmButton).toBeTruthy()
    expect(dialogGeometry.confirmButton!.right).toBeLessThanOrEqual(dialogGeometry.innerWidth + 0.5)
    await writeFile(resolve(screenshotDirectory, `procurement-supplier-match-dialog-geometry-${label}.json`), `${JSON.stringify(dialogGeometry, null, 2)}\n`)
    await page.screenshot({ path: resolve(screenshotDirectory, `procurement-supplier-match-dialog-${label}.png`), fullPage: true, animations: 'disabled' })
    await dialog.getByRole('button', { name: '暂不创建，仅保留名称快照' }).click()
    await expect(dialog).toHaveCount(0)
    await page.getByRole('button', { name: '上一步' }).click()
    await expect(page.getByTestId('procurement-import-summary')).toBeVisible()
  }
})

test('供应商新建需要 catalog.edit；仅有 purchase.edit 时隐藏创建入口并保留快照', async ({ page, browser }) => {
  const suffix = shortSuffix()
  const blockedName = `合成权限受限供应商-${suffix}`
  const forbiddenName = `合成权限拒绝供应商-${suffix}`
  const blockedUpload = await uniqueSupplierWorkbook(() => blockedName)
  const forbiddenUpload = await uniqueSupplierWorkbook(() => forbiddenName)
  await login(page)
  const grant = await api(page, '/role-capabilities/member', 'PATCH', {
    changes: [{ capabilityCode: 'purchase.edit', enabled: true }],
    reason: 'E2E temporary grant for procurement import permission boundary',
  })
  expect(grant.status).toBe(200)
  const memberContext = await browser.newContext()
  const memberPage = await memberContext.newPage()
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    await login(memberPage, fixture.member)
    await openImportFlow(memberPage)
    await selectFile(memberPage, 'supplier-permission-boundary.xlsx', blockedUpload.bytes)
    const previewPromise = waitForApiResponse(memberPage, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
    await memberPage.getByRole('button', { name: '校验并预览' }).click()
    const previewResponse = await previewPromise
    expect(previewResponse.status()).toBe(200)
    const previewBody = await previewResponse.json() as PreviewBody
    expect(previewBody.preview.supplierSummary.matched).toEqual([])
    expect(previewBody.preview.supplierSummary.unmatched.map((item) => item.name)).toEqual([blockedName])
    await memberPage.getByRole('button', { name: '继续校验确认' }).click()
    const dialog = memberPage.getByTestId('procurement-unmatched-suppliers-dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('当前组织未向你开放 catalog.edit 能力')
    await expect(dialog.getByRole('checkbox')).toHaveCount(0)
    await expect(dialog.getByRole('button', { name: /确认创建并关联所选/ })).toHaveCount(0)
    await dialog.getByRole('button', { name: '暂不创建，仅保留名称快照' }).click()
    await expect(dialog).toHaveCount(0)
    const confirmSection = memberPage.getByTestId('procurement-supplier-confirm-section')
    await expect(confirmSection).toContainText('当前组织未向你开放 catalog.edit 能力')
    await expect(confirmSection.getByRole('button', { name: /未匹配供应商/ })).toHaveCount(0)
    await memberPage.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
    await memberPage.getByRole('button', { name: '进入入库' }).click()
    const importPromise = waitForApiResponse(memberPage, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
    await memberPage.getByRole('button', { name: '确认导入快照' }).click()
    const importResponse = await importPromise
    expect(importResponse.status()).toBe(201)
    const importBody = await importResponse.json() as ImportBody
    expect(importBody.result.createdCount).toBe(44)
    expect(importBody.result.supplierSummary.createdSuppliers).toEqual([])
    expect(importBody.result.supplierSummary.unlinkedSupplierNames).toEqual([blockedName])

    // 服务端必须独立拒绝仅有 purchase.edit 的成员提交 createSupplierNames。
    const denied = await memberPage.evaluate(async ({ organizationId, bytesBase64, supplierName }) => {
      const binary = Uint8Array.from(atob(bytesBase64), (character) => character.charCodeAt(0))
      const form = new FormData()
      form.set('file', new File([binary], 'supplier-permission-denied.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }))
      form.set('createSupplierNames', JSON.stringify([supplierName]))
      const response = await fetch(`/api/organizations/${organizationId}/procurement/import`, {
        method: 'POST', credentials: 'same-origin', body: form,
      })
      return { status: response.status, body: await response.json() as { error?: string } }
    }, { organizationId: fixture.organizationId, bytesBase64: forbiddenUpload.bytes.toString('base64'), supplierName: forbiddenName })
    expect(denied.status).toBe(403)
    expect(denied.body.error).toBe('not_authorized')

    const stored = await database.query<{ suppliers: string; orders: string; blocked_linked: string }>(
      `select
         (select count(*)::text from sellyond.suppliers where organization_id=$1 and name=any($2::text[])) suppliers,
         (select count(*)::text from sellyond.procurement_orders where organization_id=$1 and external_order_id=any($3::text[])) orders,
         (select count(*)::text from sellyond.procurement_orders where organization_id=$1 and external_order_id=any($4::text[]) and supplier_id is not null) blocked_linked`,
      [fixture.organizationId, [blockedName, forbiddenName], forbiddenUpload.orderIds, blockedUpload.orderIds],
    )
    expect(stored.rows[0]).toEqual({ suppliers: '0', orders: '0', blocked_linked: '0' })
  } finally {
    await database.close()
    await memberContext.close()
    await api(page, '/role-capabilities/member', 'PATCH', {
      changes: [{ capabilityCode: 'purchase.edit', enabled: false }],
      reason: 'E2E revoke temporary procurement import permission grant',
    })
  }
})

test('供应商精确匹配与新建按组织隔离，不匹配或复用其他组织档案', async ({ page, browser }) => {
  const suffix = shortSuffix()
  const sharedName = `合成跨组织供应商-${suffix}`
  const upload = await uniqueSupplierWorkbook(() => sharedName)
  await login(page)
  const otherContext = await browser.newContext()
  const otherPage = await otherContext.newPage()
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    await login(otherPage, fixture.member)
    const otherSupplier = await createSupplier(otherPage, sharedName, fixture.memberOrganizationId)
    expect(otherSupplier.id).toBeTruthy()
    await openImportFlow(page)
    await selectFile(page, 'supplier-org-isolation.xlsx', upload.bytes)
    const previewPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import-preview`)
    await page.getByRole('button', { name: '校验并预览' }).click()
    const previewResponse = await previewPromise
    expect(previewResponse.status()).toBe(200)
    const previewBody = await previewResponse.json() as PreviewBody
    expect(previewBody.preview.supplierSummary.matched).toEqual([])
    expect(previewBody.preview.supplierSummary.unmatched.map((item) => item.name)).toEqual([sharedName])
    await page.getByRole('button', { name: '继续校验确认' }).click()
    const dialog = page.getByTestId('procurement-unmatched-suppliers-dialog')
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: '确认创建并关联所选（1）' }).click()
    await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
    await page.getByRole('button', { name: '进入入库' }).click()
    const importPromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/procurement/import`)
    await page.getByRole('button', { name: '确认导入快照' }).click()
    const importResponse = await importPromise
    expect(importResponse.status()).toBe(201)
    const importBody = await importResponse.json() as ImportBody
    expect(importBody.result.supplierSummary.createdSuppliers).toHaveLength(1)
    const createdInCurrentOrg = importBody.result.supplierSummary.createdSuppliers[0]!
    expect(createdInCurrentOrg.name).toBe(sharedName)
    expect(createdInCurrentOrg.id).not.toBe(otherSupplier.id)

    const stored = await database.query<{ org_count: string; other_org_count: string; linked_current: string; total: string }>(
      `select
         (select count(*)::text from sellyond.suppliers where organization_id=$1 and name=$2) org_count,
         (select count(*)::text from sellyond.suppliers where organization_id=$3 and name=$2) other_org_count,
         (select count(*)::text from sellyond.procurement_orders o
           where o.organization_id=$1 and o.external_order_id=any($4::text[]) and o.supplier_id=$5) linked_current,
         (select count(*)::text from sellyond.procurement_orders
           where organization_id=$1 and external_order_id=any($4::text[])) total`,
      [fixture.organizationId, sharedName, fixture.memberOrganizationId, upload.orderIds, createdInCurrentOrg.id],
    )
    expect(stored.rows[0]).toEqual({ org_count: '1', other_org_count: '1', linked_current: '8', total: '8' })
  } finally {
    await database.close()
    await otherContext.close()
  }
})
