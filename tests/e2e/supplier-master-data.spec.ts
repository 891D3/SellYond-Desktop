import { expect, test, type Page } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { runtimeConfigFromEnvironment } from '../../apps/server/src/config.js'
import { Database } from '../../apps/server/src/db.js'

type Fixture = {
  admin: { email: string; password: string; userId: string }
  member: { email: string; password: string; userId: string }
  organizationId: string
  memberOrganizationId: string
}

async function readFixture() {
  return JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
}

async function login(page: Page, account: Fixture['admin']) {
  await page.goto('/')
  await page.getByLabel('邮箱').fill(account.email)
  await page.getByLabel('密码').fill(account.password)
  await page.getByRole('button', { name: '登录' }).click()
  // 工作台出现代表会话与组织读取完成，避免只等待可能尚未挂载的头像按钮。
  await expect(page.getByTestId('workbench-setup').or(page.getByTestId('workbench-dashboard'))).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: 15_000 })
}

/** Playwright 的独立 request context 不共享浏览器 Cookie；这里通过页面 fetch 携带真实会话。 */
async function supplierRequest(page: Page, path: string, body?: unknown) {
  return page.evaluate(async ({ path, body }) => {
    const response = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.json().catch(() => ({}))
    return { status: response.status, payload }
  }, { path, body })
}

/** 页面接口固定使用 POST，PATCH 场景通过真实浏览器 fetch 保持会话并显式指定方法。 */
async function supplierMutation(page: Page, path: string, method: 'POST' | 'PATCH', body: unknown) {
  return page.evaluate(async ({ path, method, body }) => {
    const response = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const payload = await response.json().catch(() => ({}))
    return { status: response.status, payload }
  }, { path, method, body })
}

/**
 * 夹具补充历史来源：应用没有新增重复来源的用户入口，这里只在合成组织的测试供应商上写两条来源关系。
 * 真正被验证的列表、总计与界面全部通过真实应用接口读取。
 */
async function addFixtureSupplierSources(fixture: Fixture, supplierId: string, suffix: string) {
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    for (const [index, platformCode] of [`source-a-${suffix}`, `source-b-${suffix}`].entries()) {
      await database.query(
        `insert into sellyond.supplier_sources
           (organization_id, supplier_id, platform_code, homepage_url, source_status, verified_at, last_actor_id, last_actor_type)
         values ($1, $2, $3, $4, 'candidate', null, $5, 'user')`,
        [fixture.organizationId, supplierId, platformCode, `https://example.com/multi-source-${index}-${suffix}`, fixture.admin.userId],
      )
    }
  } finally {
    await database.close()
  }
}

async function openSuppliers(page: Page) {
  const group = page.getByRole('button', { name: '主数据管理', exact: true })
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await page.getByRole('navigation', { name: '主菜单' }).getByRole('link', { name: '供应商主数据', exact: true }).click()
  await expect(page.getByRole('heading', { name: '供应商主数据' })).toBeVisible()
}

test('供应商列表支持搜索、分页、编辑停用恢复和服务端持久化', async ({ page }) => {
  test.setTimeout(90_000)
  const fixture = await readFixture()
  const suffix = randomBytes(5).toString('hex')
  const supplierName = `E2E 供应商档案 ${suffix}`
  await login(page, fixture.admin)
  await page.setViewportSize({ width: 1440, height: 900 })
  await openSuppliers(page)

  await page.getByRole('button', { name: '新建供应商' }).click()
  let dialog = page.locator('[data-slot="dialog-popup"]')
  await expect(dialog.locator('[data-slot="dialog-title"]')).toHaveCSS('font-size', '20px')
  await expect(dialog.locator('[data-slot="dialog-description"]')).toHaveCSS('font-size', '12px')
  await expect(dialog.getByLabel('供应商名称')).toHaveCSS('font-family', /Onest/)
  await expect(dialog.getByLabel('供应商名称')).toHaveCSS('font-size', '12px')
  await dialog.getByLabel('供应商名称').fill(supplierName)
  await dialog.getByLabel('来源平台').fill('1688')
  await dialog.getByLabel('来源链接').fill('https://example.com/supplier')
  await dialog.getByLabel('开票税率').fill('13.5')
  await dialog.locator('#supplier-lead-time-min').fill('4')
  await dialog.locator('input[aria-label="最长交货天数"]').fill('8')
  const createResponse = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/suppliers'))
  await dialog.getByRole('button', { name: '保存供应商' }).click()
  const createdResponse = await createResponse
  expect(createdResponse.status()).toBe(201)
  const created = await createdResponse.json() as { bundle: { supplier: { id: string; supplier_code: string; status: string; invoice_tax_rate_percent: string } } }
  expect(created.bundle.supplier.status).toBe('active')
  expect(Number(created.bundle.supplier.invoice_tax_rate_percent)).toBe(13.5)
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('供应商已创建，可点击右上角 × 关闭。')).toBeVisible()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '关闭' }).click()

  await page.getByLabel('搜索供应商').fill(supplierName)
  const createdSupplierRow = page.getByRole('row').filter({ hasText: supplierName })
  await expect(createdSupplierRow).toContainText('13.5%')
  await expect(createdSupplierRow).not.toContainText('时间未知')
  await expect(createdSupplierRow).not.toContainText('未知操作人')
  const supplierFrame = page.locator('.prototype-supplier-table-frame')
  await expect(supplierFrame.locator('table')).toHaveCount(1)
  await expect(supplierFrame.locator('[data-slot="pagination-bar"]')).toHaveCount(1)
  await supplierFrame.locator('[data-slot="table-container"]').evaluate((scroller) => { scroller.scrollLeft = scroller.scrollWidth })
  const supplierGeometry = await supplierFrame.evaluate((frame) => {
    const table = frame.querySelector('table')
    const footer = frame.querySelector<HTMLElement>('[data-slot="pagination-bar"]')
    const headers = [...(table?.querySelectorAll('thead th') ?? [])]
    const firstRow = table?.querySelector('tbody tr:not([data-testid="supplier-empty-row"])')
    const cells = [...(firstRow?.querySelectorAll('td') ?? [])]
    const contentRight = frame.getBoundingClientRect().right - 1
    const lastCell = cells.at(-1)
    return { containsFooter: Boolean(footer && frame.contains(footer)), columnsAligned: headers.length === cells.length && headers.every((head, index) => Math.abs(head.getBoundingClientRect().left - cells[index]!.getBoundingClientRect().left) <= 1), lastCellInside: Boolean(lastCell && lastCell.getBoundingClientRect().right <= contentRight) }
  })
  expect(supplierGeometry).toEqual({ containsFooter: true, columnsAligned: true, lastCellInside: true })
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/supplier-master-list-1440.png'), fullPage: true })

  const row = page.getByRole('row').filter({ hasText: supplierName })
  await row.focus()
  await row.press('Enter')
  dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: '编辑供应商' })).toBeVisible()
  await dialog.getByLabel('状态').click()
  await page.getByRole('option', { name: '已停用' }).click()
  const updateResponse = page.waitForResponse((response) => response.request().method() === 'PATCH' && response.url().includes(`/suppliers/${created.bundle.supplier.id}`))
  await dialog.getByRole('button', { name: '保存供应商' }).click()
  expect((await updateResponse).status()).toBe(200)
  await dialog.getByRole('button', { name: '关闭' }).click()
  await expect(row).toContainText('已停用')

  await page.reload()
  await openSuppliers(page)
  await page.getByLabel('搜索供应商').fill(supplierName)
  await expect(page.getByRole('row').filter({ hasText: supplierName })).toContainText('已停用')
  await page.getByRole('row').filter({ hasText: supplierName }).click()
  dialog = page.getByRole('dialog')
  await dialog.getByLabel('状态').click()
  await page.getByRole('option', { name: '合作中' }).click()
  await dialog.getByRole('button', { name: '保存供应商' }).click()
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('供应商资料已保存。')).toBeVisible()
  await dialog.getByRole('button', { name: '关闭' }).click()
  await expect(page.getByRole('row').filter({ hasText: supplierName })).toContainText('合作中')
})

test('供应商分页冻结列、校验、权限与跨租户访问符合要求', async ({ page }) => {
  test.setTimeout(150_000)
  const fixture = await readFixture()
  await login(page, fixture.admin)
  await page.evaluate(async () => { localStorage.removeItem('sellyond.prototype.supplier-master-data.v1') })
  const suffix = randomBytes(5).toString('hex')
  const names = Array.from({ length: 21 }, (_, index) => `E2E 分页供应商 ${suffix} ${String(index).padStart(2, '0')}`)
  await openSuppliers(page)
  for (const name of names) {
    const response = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/suppliers`, { name })
    expect(response.status).toBe(201)
  }
  await page.getByLabel('搜索供应商').fill(`E2E 分页供应商 ${suffix}`)
  await expect(page.getByText(`共 ${names.length} 家供应商`)).toBeVisible()
  await expect(page.locator('.prototype-supplier-table tbody tr')).toHaveCount(20)
  await expect(page.getByRole('link', { name: '上一页' })).toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByRole('link', { name: '第 2 页' })).toBeVisible()
  await page.getByRole('link', { name: '第 2 页' }).click()
  await expect(page.locator('.prototype-supplier-table tbody tr')).toHaveCount(1)
  await expect(page.getByRole('link', { name: '下一页' })).toHaveAttribute('aria-disabled', 'true')
  await page.getByRole('link', { name: '第 1 页' }).click()
  const firstRow = page.locator('.prototype-supplier-table tbody tr').first()
  await expect(firstRow).toBeVisible()
  // 等待分页请求提交后旧列表完成替换，避免在加载瞬间对已卸载行做几何测量。
  await expect(page.locator('.prototype-supplier-table tbody tr')).toHaveCount(20)
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible()
  await page.waitForFunction(() => {
    const row = document.querySelector('.prototype-supplier-table tbody tr')
    return row instanceof HTMLElement && row.isConnected
  })
  const firstColumn = firstRow.locator('td').first()
  const secondColumn = firstRow.locator('td').nth(1)
  const tableContainer = page.locator('.prototype-supplier-table-frame [data-slot="table-container"]')
  await tableContainer.scrollIntoViewIfNeeded()
  const containerLeft = await tableContainer.evaluate((element) => element.getBoundingClientRect().left)
  const firstColumnWidth = await firstColumn.evaluate((element) => element.getBoundingClientRect().width)
  const frozenOffsets = () => Promise.all([
    firstColumn.evaluate((element) => element.getBoundingClientRect().left),
    secondColumn.evaluate((element) => element.getBoundingClientRect().left),
  ])
  const initialOffsets = (await frozenOffsets()).map((left) => left - containerLeft)
  expect(initialOffsets[0]).toBe(0)
  expect(initialOffsets[1]).toBe(firstColumnWidth)
  await tableContainer.evaluate((element) => { element.scrollLeft = 400 })
  await expect.poll(async () => (await frozenOffsets()).map((left) => left - containerLeft)).toEqual(initialOffsets)
  expect(await tableContainer.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
  const frozenStyle = await firstColumn.evaluate((element) => ({ position: getComputedStyle(element).position, background: getComputedStyle(element).backgroundColor }))
  expect(frozenStyle.position).toBe('sticky')
  expect(frozenStyle.background).not.toBe('rgba(0, 0, 0, 0)')

  await page.getByRole('button', { name: '新建供应商' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('供应商名称').fill('   ')
  await dialog.getByRole('button', { name: '保存供应商' }).click()
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('请输入供应商名称。')).toBeVisible()
  await dialog.getByRole('button', { name: '关闭' }).click()

  const supplier = await page.evaluate(async ({ organizationId, query }) => {
    const response = await fetch(`/api/organizations/${organizationId}/suppliers?q=${encodeURIComponent(query)}`)
    return (await response.json() as { suppliers: Array<{ id: string }> }).suppliers[0]
  }, { organizationId: fixture.organizationId, query: `E2E 分页供应商 ${suffix}` })
  const crossTenant = await page.evaluate(async ({ organizationId, supplierId }) => {
    const readResponse = await fetch(`/api/organizations/${organizationId}/suppliers/${supplierId}`)
    const writeResponse = await fetch(`/api/organizations/${organizationId}/suppliers/${supplierId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '跨租户修改' }) })
    return { read: readResponse.status, write: writeResponse.status }
  }, { organizationId: fixture.memberOrganizationId, supplierId: supplier.id })
  expect(crossTenant).toEqual({ read: 403, write: 403 })

  const invalidPayloads = [
    { name: `E2E 无效税率 ${suffix}`, invoiceTaxRate: '101' },
    { name: `E2E 无效链接 ${suffix}`, sourceUrl: 'ftp://example.com' },
    { name: `E2E 无效交期 ${suffix}`, leadTimeMinDays: '9', leadTimeMaxDays: '2' },
    { name: `E2E 无效整数 ${suffix}`, leadTimeMinDays: '1.5' },
  ]
  for (const payload of invalidPayloads) {
    const response = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/suppliers`, payload)
    expect(response.status).toBe(400)
  }

  const cleared = await supplierMutation(page, `/api/organizations/${fixture.organizationId}/suppliers/${supplier.id}`, 'PATCH', {
    name: names[0], sourcePlatform: '', sourceUrl: '', invoiceTaxRate: '', leadTimeMinDays: '', leadTimeMaxDays: '', status: 'active',
  })
  expect(cleared.status).toBe(200)
  expect(cleared.payload).toMatchObject({ supplier: { source_platform: null, source_url: null, invoice_tax_rate_percent: null, lead_time_min_days: null, lead_time_max_days: null } })

  const conflict = await supplierMutation(page, `/api/organizations/${fixture.organizationId}/suppliers/${supplier.id}`, 'PATCH', { name: names[1] })
  expect(conflict.status).toBe(409)

  await page.getByTestId('profile-menu-trigger').click()
  await page.getByRole('menuitem', { name: '退出登录' }).click()
  await login(page, fixture.member)
  await openSuppliers(page)
  await expect(page.getByRole('button', { name: '新建供应商' })).toHaveCount(0)
  const memberWrite = await page.evaluate(async ({ organizationId }) => (
    await fetch(`/api/organizations/${organizationId}/suppliers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Member 不应创建' }) })
  ).status, { organizationId: fixture.organizationId })
  expect(memberWrite).toBe(403)
})

test('商品自动建档复用供应商且不把报价税率交期写入供应商档案', async ({ page }) => {
  test.setTimeout(120_000)
  const fixture = await readFixture()
  const suffix = randomBytes(5).toString('hex')
  const supplierName = `E2E 自动建档供应商 ${suffix}`
  await login(page, fixture.admin)
  const createProduct = async (sourceKey: string, productName: string) => supplierRequest(page, `/api/organizations/${fixture.organizationId}/products`, {
      sourceKey,
      name: productName,
      skus: [{ variantAttributes: { 颜色: '黑色' } }],
      supplierOffers: [{ supplierName, skuIndex: 0, supplierSkuCode: '', unitPrice: '18.50', freight: '0', taxIncluded: false, taxRatePercent: '13', deliveryDays: 7 }],
  })
  const responses = await Promise.all([
    createProduct(`supplier-concurrency-a-${suffix}`, `E2E 自动建档商品 A ${suffix}`),
    createProduct(`supplier-concurrency-b-${suffix}`, `E2E 自动建档商品 B ${suffix}`),
  ])
  expect(responses.map((response) => response.status)).toEqual([201, 201])
  const list = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/suppliers?q=${encodeURIComponent(supplierName)}`)
  const payload = list.payload as { suppliers: Array<{ id: string; name: string; invoice_tax_rate_percent: string | null; lead_time_min_days: number | null; linked_product_count: number; linked_sku_count: number }> }
  expect(payload.suppliers).toHaveLength(1)
  expect(payload.suppliers[0]).toMatchObject({ name: supplierName, invoice_tax_rate_percent: null, lead_time_min_days: null, linked_product_count: 2, linked_sku_count: 2 })

  await openSuppliers(page)
  await page.getByLabel('搜索供应商').fill(supplierName)
  await expect(page.getByRole('row').filter({ hasText: supplierName })).toContainText('2 个商品 · 2 个 SKU')

  const archived = await supplierMutation(page, `/api/organizations/${fixture.organizationId}/suppliers/${payload.suppliers[0].id}`, 'PATCH', { name: supplierName, status: 'archived' })
  expect(archived.status).toBe(200)
  const restored = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/products`, {
    sourceKey: `supplier-restore-${suffix}`,
    name: `E2E 停用供应商恢复商品 ${suffix}`,
    skus: [{ variantAttributes: { 颜色: '白色' } }],
    supplierOffers: [{ supplierName, skuIndex: 0, supplierSkuCode: '', unitPrice: '19', freight: '0', taxIncluded: true, deliveryDays: 5 }],
  })
  expect(restored.status).toBe(201)
  const afterRestore = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/suppliers?q=${encodeURIComponent(supplierName)}`)
  const restoredSuppliers = afterRestore.payload as { suppliers: Array<{ id: string; status: string; linked_sku_count: number }> }
  expect(restoredSuppliers.suppliers).toHaveLength(1)
  expect(restoredSuppliers.suppliers[0]).toMatchObject({ id: payload.suppliers[0].id, status: 'active', linked_sku_count: 3 })
})

test('合作中筛选在分页前生效，商品建档建议覆盖第二页供应商', async ({ page }) => {
  test.setTimeout(180_000)
  const fixture = await readFixture()
  const suffix = randomBytes(5).toString('hex')
  const namePrefix = `E2E 状态分页供应商 ${suffix}`
  const names = Array.from({ length: 25 }, (_, index) => `${namePrefix} ${String(index).padStart(2, '0')}`)
  const archivedName = names[1]
  const lastName = names[24]
  await login(page, fixture.admin)

  for (const name of names) {
    // 供应商名称在组织内唯一，逐条新建可得到按编码排序的 25 条档案。
    const created = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/suppliers`, { name })
    expect(created.status).toBe(201)
  }
  const allFirst = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/suppliers?q=${encodeURIComponent(namePrefix)}&status=all&page=1&pageSize=20`)
  expect(allFirst.status).toBe(200)
  const allPayload = allFirst.payload as { suppliers: Array<{ id: string; name: string; status: string }>; pagination: { total: number } }
  expect(allPayload.pagination.total).toBe(25)
  expect(allPayload.suppliers).toHaveLength(20)
  const archivedTarget = allPayload.suppliers.find((supplier) => supplier.name === archivedName)
  expect(archivedTarget).toBeDefined()
  const archived = await supplierMutation(page, `/api/organizations/${fixture.organizationId}/suppliers/${archivedTarget!.id}`, 'PATCH', { name: archivedName, status: 'archived' })
  expect(archived.status).toBe(200)

  // 停用档案不应占用合作中的第一页额度；总数也必须排除停用档案。
  const activeFirst = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/suppliers?q=${encodeURIComponent(namePrefix)}&status=active&page=1&pageSize=20`)
  expect(activeFirst.status).toBe(200)
  const activePayload = activeFirst.payload as { suppliers: Array<{ name: string; status: string }>; pagination: { total: number } }
  expect(activePayload.pagination.total).toBe(24)
  expect(activePayload.suppliers).toHaveLength(20)
  expect(activePayload.suppliers.map((supplier) => supplier.name)).not.toContain(archivedName)
  expect(activePayload.suppliers.every((supplier) => supplier.status === 'active')).toBe(true)

  const activeSecond = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/suppliers?q=${encodeURIComponent(namePrefix)}&status=active&page=2&pageSize=20`)
  expect(activeSecond.status).toBe(200)
  const secondPayload = activeSecond.payload as { suppliers: Array<{ name: string }>; pagination: { page: number; total: number } }
  expect(secondPayload.pagination).toMatchObject({ page: 2, total: 24 })
  expect(secondPayload.suppliers).toHaveLength(4)
  expect(secondPayload.suppliers.map((supplier) => supplier.name)).toContain(lastName)
  expect(secondPayload.suppliers.map((supplier) => supplier.name)).not.toContain(archivedName)

  const archivedOnly = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/suppliers?q=${encodeURIComponent(namePrefix)}&status=archived&page=1&pageSize=20`)
  const archivedPayload = archivedOnly.payload as { suppliers: Array<{ name: string }>; pagination: { total: number } }
  expect(archivedPayload.pagination.total).toBe(1)
  expect(archivedPayload.suppliers.map((supplier) => supplier.name)).toEqual([archivedName])

  const allSecond = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/suppliers?q=${encodeURIComponent(namePrefix)}&status=all&page=2&pageSize=20`)
  const allSecondPayload = allSecond.payload as { suppliers: Array<{ name: string }>; pagination: { total: number } }
  expect(allSecondPayload.pagination.total).toBe(25)
  expect(allSecondPayload.suppliers).toHaveLength(5)
  expect(allSecondPayload.suppliers.map((supplier) => supplier.name)).toContain(lastName)

  // 建议接口不受列表分页限制，也不返回停用档案。
  const suggestions = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/supplier-suggestions?q=${encodeURIComponent(namePrefix)}`)
  expect(suggestions.status).toBe(200)
  const suggestionPayload = suggestions.payload as { suppliers: Array<{ name: string; status: string }> }
  expect(suggestionPayload.suppliers).toHaveLength(24)
  expect(suggestionPayload.suppliers.every((supplier) => supplier.status === 'active')).toBe(true)
  expect(suggestionPayload.suppliers.map((supplier) => supplier.name)).toContain(lastName)
  expect(suggestionPayload.suppliers.map((supplier) => supplier.name)).not.toContain(archivedName)

  // 真实商品建档界面在第 21 条之后的供应商中仍能找到匹配建议。
  const group = page.getByRole('button', { name: '主数据管理', exact: true })
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await page.getByRole('link', { name: '商品主数据', exact: true }).click()
  await expect(page.getByRole('heading', { name: '商品主数据' })).toBeVisible()
  await page.getByRole('button', { name: '新建商品' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('商品名称').fill(`E2E 建议验证商品 ${suffix}`)
  // 编码预览是异步请求，未返回前向导会拒绝进入下一步。
  await expect.poll(() => dialog.getByLabel('商品编码').inputValue(), { timeout: 30_000 }).not.toBe('')
  await dialog.getByRole('button', { name: '保存并下一步' }).click()
  await expect(dialog.locator('.product-spec-heading-note')).toBeVisible()
  await dialog.getByRole('button', { name: '保存并下一步' }).click()
  await expect(dialog.getByRole('heading', { name: '供应商供货信息' })).toBeVisible()
  await dialog.getByRole('button', { name: '添加供应商' }).click()
  await dialog.getByLabel('供应商', { exact: true }).fill(`${namePrefix} 24`)
  // 自动完成弹层挂载在 Dialog 之外，使用页面级选择器断言第 21 条之后的建议可见。
  await expect(page.getByRole('option').filter({ hasText: lastName })).toBeVisible()
})

test('多来源供应商在列表只出现一次且关联 SKU 统计不重复', async ({ page }) => {
  test.setTimeout(120_000)
  const fixture = await readFixture()
  const suffix = randomBytes(5).toString('hex')
  const supplierName = `E2E 多来源供应商 ${suffix}`
  await login(page, fixture.admin)

  const created = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/suppliers`, {
    name: supplierName,
    sourcePlatform: '1688',
    sourceUrl: `https://example.com/multi-source-primary-${suffix}`,
  })
  expect(created.status).toBe(201)
  const createdPayload = created.payload as { bundle: { supplier: { id: string } } }
  const supplierId = createdPayload.bundle.supplier.id
  // 模拟同一供应商保留两条历史来源，验证半连接搜索与汇总去重。
  await addFixtureSupplierSources(fixture, supplierId, suffix)

  for (const index of [1, 2]) {
    const product = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/products`, {
      sourceKey: `multi-source-product-${index}-${suffix}`,
      name: `E2E 多来源商品 ${index} ${suffix}`,
      skus: [{ variantAttributes: { 颜色: index === 1 ? '黑色' : '白色' } }],
      supplierOffers: [{ supplierName, skuIndex: 0, supplierSkuCode: '', unitPrice: '18.50', freight: '0', taxIncluded: false, taxRatePercent: '13', deliveryDays: 7 }],
    })
    expect(product.status).toBe(201)
  }

  const bySource = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/suppliers?q=${encodeURIComponent(`source-a-${suffix}`)}`)
  const sourcePayload = bySource.payload as { suppliers: Array<{ id: string; name: string }>; pagination: { total: number } }
  expect(sourcePayload.pagination.total).toBe(1)
  expect(sourcePayload.suppliers.map((supplier) => supplier.id)).toEqual([supplierId])

  const list = await supplierRequest(page, `/api/organizations/${fixture.organizationId}/suppliers?q=${encodeURIComponent(supplierName)}`)
  const payload = list.payload as {
    suppliers: Array<{ id: string; name: string; linked_product_count: number; linked_sku_count: number }>
    pagination: { total: number; skuTotal: number }
  }
  expect(payload.pagination).toMatchObject({ total: 1, skuTotal: 2 })
  expect(payload.suppliers).toHaveLength(1)
  expect(payload.suppliers[0]).toMatchObject({ id: supplierId, name: supplierName, linked_product_count: 2, linked_sku_count: 2 })

  await openSuppliers(page)
  await page.getByLabel('搜索供应商').fill(supplierName)
  const row = page.locator('.prototype-supplier-table tbody tr').filter({ hasText: supplierName })
  await expect(page.locator('.prototype-supplier-table tbody tr')).toHaveCount(1)
  await expect(row).toContainText('2 个商品 · 2 个 SKU')
})
