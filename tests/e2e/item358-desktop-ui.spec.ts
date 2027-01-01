import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-358-review-screenshots')
const followupScreenshots = resolve(process.cwd(), 'docs/system-framework/item-359-361-review-screenshots')
const item375Screenshots = resolve(process.cwd(), 'docs/system-framework/item-375-review-screenshots')

/** 用 Tauri IPC 合成返回值驱动本地桌面桥；此用例只启动 Vite preview，不启动 API 或数据库。 */
async function desktopPreview(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript(() => {
    const clipboard: string[] = []
    let hasMcpToken = false
    let mcpHttpEnabled = false
    const syntheticOrderCount = Number(new URL(window.location.href).searchParams.get('item358-orders') ?? '1')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { clipboard.push(value) } } })
    Object.defineProperty(window, '__item358Clipboard', { configurable: true, value: clipboard })
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string, payload?: { enabled?: boolean; orderId?: string }) => {
      const empty = window.location.search.includes('item358-empty')
      const many = window.location.search.includes('item358-multi')
      const agent1Queries = Array.from({ length: 170 }, (_, index) => ({ sku: `SKU-${String(index % 89).padStart(3, '0')}`, query_raw: `俄语关键词 ${index}`, query_norm: `俄语关键词 ${index}`, period_days: 7, window_start: '2026-12-22', window_end: '2026-12-28', ordered_items: index % 3, buyers_searched: 10 + index, captured_at: '2026-12-28T01:00:00Z' }))
      const agent1Translations = Array.from({ length: 339 }, (_, index) => ({ query_norm: index < 170 ? `俄语关键词 ${index}` : `其他翻译 ${index}`, query_sample_ru: index < 170 ? `俄语关键词 ${index}` : `Другой перевод ${index}`, zh_translation: `合成译文 ${index}`, zh_intent_note: 'Agent1-shaped synthetic note', human_verified: 0, updated_at: '2026-12-28T01:00:00Z' }))
      if (command === 'config_get_desktop_settings') return { stores: [{ id: 'ozon', name: 'Item 358 合成门店', clientId: '****8421', clientSecretMasked: '****7K2M', environment: 'testing' }], httpEnabled: mcpHttpEnabled, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test', updaterStatus: '合成预览' }
      if (command === 'mcp_get_status') return { enabled: mcpHttpEnabled, bindHost: '127.0.0.1', port: 17890, tokenConfigured: hasMcpToken, tokenSuffix: hasMcpToken ? 'C0DE' : null }
      if (command === 'mcp_rotate_http_token') { hasMcpToken = true; return { token: 'synthetic-mcp-token-359', port: 17890 } }
      if (command === 'mcp_set_http_enabled') { mcpHttpEnabled = Boolean(payload?.enabled); return { enabled: mcpHttpEnabled, port: 17890 } }
      if (command === 'online_products_list') {
        const row = { productId: 'synthetic-product-358', offerId: 'SYN-OFFER-358', name: 'Item 358 合成在线商品', status: 'on_sale', stock: 2, readyToSell: true, imagePath: null, priceMinor: 1299, currency: 'RUB', observedAt: '2026-12-27T08:00:00Z' }
        return { items: empty ? [] : many ? [row, { ...row, productId: 'synthetic-product-359', offerId: 'SYN-OFFER-359', name: 'Item 358 第二条合成在线商品' }] : [row] }
      }
      if (command === 'ozon_orders_list') return { items: empty ? [] : Array.from({ length: syntheticOrderCount }, (_, index) => ({ id: `synthetic-order-358-${index + 1}`, postingNumber: `SYN-POST-358-${index + 1}`, orderNumber: `SYN-ORDER-358-${index + 1}`, rawStatus: 'awaiting_deliver', status: 'awaiting_deliver', amountMinor: 1299, currency: 'RUB', observedAt: '2026-12-27T08:00:00Z' })) }
      if (command === 'ozon_order_detail') return { id: `synthetic-order-${payload?.orderId ?? '358-1'}`, postingNumber: payload?.orderId ?? 'SYN-POST-358-1', orderNumber: 'SYN-ORDER-358-1', rawStatus: 'awaiting_deliver', status: 'awaiting_deliver', amountMinor: 1299, currency: 'RUB', observedAt: '2026-12-27T08:00:00Z' }
      if (command === 'procurement_documents_list') return { items: empty ? [] : [{ id: 'synthetic-procurement-358', orderNumber: 'SYN-1688-358', supplierName: 'Item 358 合成供应商', currency: 'CNY', totalAmountMinor: 8890, partialRefundSuspected: false, createdAt: '2026-12-25T02:00:00Z', updatedAt: '2026-12-25T02:00:00Z' }] }
      if (command === 'suppliers_list') return { items: empty ? [] : [{ id: 'synthetic-supplier-358', name: 'Item 358 合成供应商', contact: '1688', notes: '合成记录', status: 'active' }] }
      if (command === 'products_list') return { products: empty ? [] : [{ id: 'synthetic-product-358', product_code: 'PD-SYN-358', name: 'Item 358 合成主数据商品', name_zh: null, brand: null, category_id: null, description: null, length_mm: null, width_mm: null, height_mm: null, net_weight_g: null, spec_source: null, status: 'active', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', sku_count: 1, supplier_count: 1, primary_image: null, image_count: 0, variants: ['{"颜色":"蓝色"}'], price_min: '12.99', price_max: '12.99', last_actor_id: null, last_actor_type: 'user', last_actor_name: '桌面用户' }] }
      if (command === 'keyword_sku_view') return { items: empty ? [] : Array.from({ length: 89 }, (_, index) => ({ sku: `SKU-${String(index).padStart(3, '0')}`, window_start: '2026-12-22', window_end: '2026-12-28', buyers_searched: 320, ordered_items: 12, captured_at: '2026-12-28T01:00:00Z' })) }
      if (command === 'keyword_query_view') return { items: empty ? [] : agent1Queries }
      if (command === 'keyword_order_view') return { items: empty ? [] : agent1Queries.filter((item) => item.ordered_items > 0) }
      if (command === 'keyword_translation_view') return { items: empty ? [] : agent1Translations }
      if (command === 'keyword_serp_view') return { items: empty ? [] : [{ target_sku: 'SKU-000', query_raw: '俄语关键词 0', query_norm: '俄语关键词 0', region: 'Москва', found_in_top_n: 1, rank_pos: 2, checked_at: '2026-12-28T02:00:00Z', has_warning: 0, competitors_json: '[]' }] }
      if (command === 'keyword_batch_view') return { items: empty ? [] : [{ batch_id: 'agent1-batch', sku: 'SKU-000', effective_at: '2026-12-27T00:00:00Z', batch_type: 'title', changed_fields_json: '["title"]', target_keywords_json: '["俄语关键词 0"]', hypothesis: '合成验证批次' }] }
      if (command === 'keyword_run_view') return { items: empty ? [] : [{ run_id: 'agent1-run', status: 'PARTIAL', source_type: 'daily_full', started_at: '2026-12-28T00:00:00Z', finished_at: '2026-12-28T03:00:00Z', stats_json: '{"sku_count":89,"query_count":171,"translation_count":339,"serp_count":1}' }] }
      if (command === 'keyword_job_view') return { items: [] }
      if (command.startsWith('keyword_')) throw new Error(`Unexpected keyword IPC command: ${command}`)
      if (command === 'sku_mappings_list' || command === 'master_data_skus') return { items: [] }
      if (command === 'ozon_order_status_counts') return empty ? {} : { awaiting_deliver: syntheticOrderCount }
      if (command === 'ozon_sync_state') return { status: 'idle' }
      return {}
    } } } })
  })
}

test('Items 359–361 desktop settings and desktop-only route behavior', async ({ page }) => {
  test.setTimeout(90_000)
  await mkdir(followupScreenshots, { recursive: true })
  await desktopPreview(page)
  await page.goto('/?desktop=1#channels')
  await expect(page.locator('#app-shell')).toBeVisible()
  await expect(page.locator('.page-tabs-list [aria-selected="true"]')).toHaveText('桌面设置')
  await expect(page.getByRole('link', { name: '门店主数据', exact: true })).toHaveCount(0)
  for (const groupName of ['主数据管理', '采购管理', 'OZON']) await page.getByRole('button', { name: groupName, exact: true }).click()
  const desktopIcons = await page.locator('nav[aria-label="主菜单"] svg[data-icon-name]:not(.nav-chevron)').evaluateAll((elements) => elements.filter((element) => element.getClientRects().length > 0).map((element) => element.getAttribute('data-icon-name')))
  expect(desktopIcons).toHaveLength(11)
  expect(new Set(desktopIcons).size).toBe(11)

  await page.goto('/?desktop=1#workbench')
  const supplierCompleteness = page.getByRole('button', { name: '供应商主数据' })
  if (await supplierCompleteness.count()) {
    await supplierCompleteness.click()
    await expect(page.locator('.page-tabs-list [aria-selected="true"]')).toHaveText('桌面设置')
  }

  await page.goto('/?desktop=1#desktop-settings')
  await expect(page.getByRole('button', { name: '生成 token' })).toBeEnabled()
  await expect(page.getByRole('switch', { name: '启用本地 MCP HTTP 服务' })).toBeDisabled()
  await expect(page.getByText('Client Secret')).toHaveCount(0)
  await expect(page.getByText(/API Key：/)).toBeVisible()
  await page.getByRole('button', { name: '编辑', exact: true }).click()
  const storeEditor = page.getByRole('dialog', { name: '编辑 Ozon 门店' })
  await expect(storeEditor).toBeVisible()
  await expect(storeEditor.getByLabel('API Key')).toBeVisible()
  await expect(storeEditor.getByText('Client Secret')).toHaveCount(0)
  await storeEditor.getByRole('button', { name: '取消' }).click()
  const tokenButton = page.getByRole('button', { name: '生成 token' })
  const buttonStyle = await tokenButton.evaluate((element) => ({ radius: getComputedStyle(element).borderRadius, beforeRadius: getComputedStyle(element, '::before').borderRadius, height: getComputedStyle(element).height }))
  expect(buttonStyle).toEqual({ radius: '8px', beforeRadius: '8px', height: '32px' })
  await page.screenshot({ path: resolve(followupScreenshots, 'desktop-settings-before-token-1440.png'), fullPage: true, animations: 'disabled' })

  await tokenButton.click()
  await expect(page.getByTestId('desktop-settings-token-dialog')).toBeVisible()
  await page.getByRole('button', { name: '复制MCP token' }).click()
  await expect.poll(() => page.evaluate(() => ((window as typeof window & { __item358Clipboard?: string[] }).__item358Clipboard ?? []).at(-1))).toBe('synthetic-mcp-token-359')
  await page.screenshot({ path: resolve(followupScreenshots, 'mcp-token-one-time-dialog-1440.png'), fullPage: true, animations: 'disabled' })
  await page.getByRole('button', { name: '我已保存' }).click()
  await expect(page.getByRole('button', { name: /轮换 token/ })).toContainText('…C0DE')
  const httpSwitch = page.getByRole('switch', { name: '启用本地 MCP HTTP 服务' })
  await expect(httpSwitch).toBeEnabled()
  await httpSwitch.click()
  await expect(httpSwitch).toHaveAttribute('aria-checked', 'true')

  await page.goto('/?desktop=1#procurement-orders')
  await page.setViewportSize({ width: 1280, height: 900 })
  const procurementTab = page.locator('[data-testid="procurement-order-tabs"] [data-slot="tabs-tab"]').first()
  await expect(procurementTab).toHaveCSS('border-radius', '8px')
  await expect(procurementTab).toHaveCSS('font-size', '12px')
  await expect(page.getByRole('button', { name: /1688订单导入/ })).toHaveCSS('border-radius', '8px')
  const procurementFrom = page.getByLabel('下单日期起')
  const procurementTo = page.getByLabel('下单日期止')
  await expect(procurementFrom).toHaveAttribute('type', 'date')
  await expect(procurementFrom).toHaveAttribute('placeholder', 'YYYY/MM/DD')
  await procurementFrom.fill('2026-09-29')
  await procurementTo.fill('2026-12-28')
  await expect(procurementFrom).toHaveValue('2026-09-29')
  await expect(procurementTo).toHaveValue('2026-12-28')
  await expect(procurementFrom.locator('xpath=..').getByTestId('date-input-display')).toHaveText('2026/09/29')
  await expect(procurementTo.locator('xpath=..').getByTestId('date-input-display')).toHaveText('2026/12/28')
  await page.locator('[data-testid="procurement-filter-hint"]').click()
  await page.screenshot({ path: resolve(followupScreenshots, 'procurement-orders-wide-1280.png'), fullPage: true, animations: 'disabled' })

  await page.goto('/?desktop=1#ozon-orders')
  const orderTab = page.locator('.ozon-orders-tabs-scroll [data-slot="tabs-tab"]').first()
  await expect(orderTab).toHaveCSS('border-radius', '8px')
  await expect(orderTab).toHaveCSS('font-size', '12px')
  const orderButton = page.getByRole('button', { name: '同步订单' })
  await expect(orderButton).toHaveCSS('border-radius', '8px')
  const checkOrdersGeometry = async () => {
    const geometry = await page.evaluate(() => {
      const frame = document.querySelector<HTMLElement>('.ozon-orders-table-frame')!
      const header = document.querySelector<HTMLElement>('[data-testid="ozon-orders-table-sticky-header"]')!
      const firstBodyRow = document.querySelector<HTMLElement>('[data-testid="ozon-orders-table-scroll"] tbody tr')!
      const frameRect = frame.getBoundingClientRect()
      const headerRect = header.getBoundingClientRect()
      const rowRect = firstBodyRow.getBoundingClientRect()
      return { frameContentTop: frameRect.top + frame.clientTop, headerTop: headerRect.top, headerBottom: headerRect.bottom, firstRowTop: rowRect.top, headerPosition: getComputedStyle(header).position }
    })
    expect(Math.abs(geometry.headerTop - geometry.frameContentTop), JSON.stringify(geometry)).toBeLessThanOrEqual(1)
    expect(geometry.headerBottom, JSON.stringify(geometry)).toBeLessThanOrEqual(geometry.firstRowTop + 1)
    expect(geometry.headerPosition).toBe('relative')
  }
  const orderRows = page.locator('[data-testid="ozon-orders-table-scroll"] tbody .ozon-order-row')
  const selectDeliverTab = async () => {
    const deliver = page.locator('.ozon-orders-tabs-scroll [data-slot="tabs-tab"]').filter({ hasText: '待发运' })
    if (await deliver.getAttribute('aria-selected') !== 'true') await deliver.click({ force: true })
    await expect(deliver).toHaveAttribute('aria-selected', 'true')
  }
  await selectDeliverTab()
  await expect(orderRows).toHaveCount(1)
  await checkOrdersGeometry()
  await page.goto('/?desktop=1&item358-orders=0#ozon-orders')
  await selectDeliverTab()
  await expect(orderRows).toHaveCount(0)
  await checkOrdersGeometry()
  await page.goto('/?desktop=1&item358-orders=3#ozon-orders')
  await selectDeliverTab()
  await expect(orderRows).toHaveCount(3)
  await checkOrdersGeometry()
  await page.getByRole('button', { name: '查看订单 SYN-POST-358-1 详情' }).click({ force: true })
  const orderDrawer = page.getByRole('dialog', { name: 'SYN-POST-358-1' })
  await expect(orderDrawer).toBeVisible()
  await expect(orderDrawer).toContainText('SYN-POST-358-1')
  await expect(orderDrawer.getByRole('button', { name: '打印物流标签' })).toBeVisible()
  await page.getByRole('button', { name: '关闭订单详情' }).click()
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.getByRole('button', { name: '查看详情', exact: true }).first().click({ force: true })
  await expect(orderDrawer.getByRole('button', { name: '打印物流标签' })).toBeVisible()
  await page.screenshot({ path: resolve(followupScreenshots, 'ozon-orders-print-label-action-1440.png'), fullPage: true, animations: 'disabled' })

  await mkdir(item375Screenshots, { recursive: true })
  await page.goto('/?desktop=1#ozon-keywords')
  await expect(page.getByTestId('ozon-keywords')).toBeVisible()
  await expect(page.locator('.ozon-keywords-kpi')).toHaveCount(4)
  await expect(page.locator('.ozon-keywords-kpi').nth(0)).toContainText('89')
  await expect(page.locator('.ozon-keywords-kpi').nth(1)).toContainText('170')
  await expect(page.getByRole('table', { name: 'SKU 排名' }).getByText('SKU-000')).toBeVisible()
  await page.getByRole('button', { name: '查看归因' }).first().click()
  await expect(page.getByRole('heading', { name: '单 SKU 改版归因' })).toBeVisible()
  await expect(page.getByText('合成译文 0')).toBeVisible()
  await page.getByRole('tab', { name: '关键词轨迹' }).click()
  await page.getByLabel('关键词轨迹查询').fill('俄语关键词 0')
  await expect(page.getByTestId('keyword-trajectory-chart')).toBeVisible()
  await expect(page.getByText('合成译文 0')).toBeVisible()

  await page.getByRole('tab', { name: '改版台账' }).click()
  await expect(page.getByTestId('ozon-keywords')).toBeVisible()
  await expect(page.getByRole('table', { name: '改版批次列表' }).getByText('俄语关键词 0')).toBeVisible()
  await page.screenshot({ path: resolve(item375Screenshots, 'keyword-batches-1440.png'), fullPage: true, animations: 'disabled' })
  const keywordFrom = page.getByLabel('批次开始日期')
  const keywordTo = page.getByLabel('批次结束日期')
  await expect(keywordFrom).toHaveAttribute('type', 'date')
  await expect(keywordFrom).toHaveAttribute('placeholder', 'YYYY/MM/DD')
  await expect(keywordFrom.locator('xpath=..').getByTestId('date-input-display')).toHaveText('YYYY/MM/DD')
  await keywordFrom.fill('2026-09-29')
  await keywordTo.fill('2026-12-28')
  await expect(keywordFrom).toHaveValue('2026-09-29')
  await expect(keywordTo).toHaveValue('2026-12-28')
  await expect(keywordFrom.locator('xpath=..').getByTestId('date-input-display')).toHaveText('2026/09/29')
  await expect(keywordTo.locator('xpath=..').getByTestId('date-input-display')).toHaveText('2026/12/28')
  await page.getByRole('heading', { name: '改版台账' }).click()
  await page.screenshot({ path: resolve(followupScreenshots, 'keyword-batch-dates-1440.png'), fullPage: true, animations: 'disabled' })
  await page.getByRole('tab', { name: '采集运维' }).click()
  await expect(page.getByRole('table', { name: '采集运行记录' }).getByText('agent1-run')).toBeVisible()
  await expect(page.getByRole('table', { name: '采集运行记录' }).getByText('PARTIAL')).toBeVisible()
  await page.screenshot({ path: resolve(item375Screenshots, 'keyword-ops-1440.png'), fullPage: true, animations: 'disabled' })
})

test('Web route keeps channel master data available without desktop runtime', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/?desktop=1#channels')
  await expect(page.locator('#app-shell')).toBeVisible()
  await expect(page.locator('.page-tabs-list [aria-selected="true"]')).toHaveText('门店主数据')
  const masterData = page.getByRole('button', { name: '主数据管理', exact: true })
  if (await masterData.getAttribute('aria-expanded') !== 'true') await masterData.click()
  await expect(page.getByRole('link', { name: '门店主数据', exact: true })).toBeVisible()
})

test('Item 358 desktop preview verifies empty tables, menus, Select, scrollbar, tabs and credentials', async ({ page }) => {
  test.setTimeout(90_000)
  await mkdir(screenshots, { recursive: true })
  await desktopPreview(page)
  await page.goto('/?desktop=1&item358-empty=1#ozon-online-products')
  await expect(page.getByTestId('ozon-products-workbench')).toBeVisible()
  await expect(page.getByTestId('ozon-products-empty-row')).toBeVisible()
  await expect(page.getByText('当前页没有符合条件的商品。首次使用请点击“同步商品”。')).toBeVisible()

  // 核对零行时表头贴合帧内容顶边，空态在可见表格区居中且无遮挡。
  const emptyGeometry = await page.evaluate(() => {
    const frame = document.querySelector<HTMLElement>('.ozon-table-frame')!
    const header = document.querySelector<HTMLElement>('.ozon-products-table-sticky-header thead')!
    const body = document.querySelector<HTMLElement>('.ozon-products-table-body-scroll [data-slot="table-container"]')!
    const copy = document.querySelector<HTMLElement>('.ozon-products-empty')!
    const frameRect = frame.getBoundingClientRect()
    const headerRect = header.getBoundingClientRect()
    const sticky = document.querySelector<HTMLElement>('.ozon-products-table-sticky-header')!
    const stickyRect = sticky.getBoundingClientRect()
    const regionRect = sticky.parentElement!.getBoundingClientRect()
    const topbarRect = document.querySelector<HTMLElement>('.topbar')!.getBoundingClientRect()
    const bodyRect = body.getBoundingClientRect()
    const copyRect = copy.getBoundingClientRect()
    const hit = document.elementFromPoint(copyRect.left + copyRect.width / 2, copyRect.top + copyRect.height / 2)
    return { frameTop: frameRect.top + frame.clientTop, headerTop: headerRect.top, stickyTop: stickyRect.top, stickyCssTop: getComputedStyle(sticky).top, regionTop: regionRect.top, topbarBottom: topbarRect.bottom, bodyTop: bodyRect.top, bodyBottom: bodyRect.bottom, copyTop: copyRect.top, copyBottom: copyRect.bottom, copyCenterX: copyRect.left + copyRect.width / 2, copyCenterY: copyRect.top + copyRect.height / 2, bodyCenterX: bodyRect.left + bodyRect.width / 2, bodyCenterY: bodyRect.top + bodyRect.height / 2, unobscured: Boolean(hit && (copy.contains(hit) || hit.contains(copy))) }
  })
  expect(Math.abs(emptyGeometry.headerTop - emptyGeometry.frameTop), JSON.stringify(emptyGeometry)).toBeLessThanOrEqual(1)
  expect(emptyGeometry.copyTop).toBeGreaterThanOrEqual(emptyGeometry.bodyTop)
  expect(emptyGeometry.copyBottom).toBeLessThanOrEqual(emptyGeometry.bodyBottom)
  expect(Math.abs(emptyGeometry.copyCenterX - emptyGeometry.bodyCenterX)).toBeLessThanOrEqual(1)
  expect(Math.abs(emptyGeometry.copyCenterY - emptyGeometry.bodyCenterY)).toBeLessThanOrEqual(1)
  expect(emptyGeometry.unobscured).toBe(true)

  // 记录共享横条的浅/深色渲染值，并保存真实桌面预览页面截图。
  const captureEmpty = async (theme: 'light' | 'dark') => {
    await page.locator('html').evaluate((element, dark) => element.classList.toggle('dark', dark), theme === 'dark')
    await page.screenshot({ path: resolve(screenshots, `online-products-empty-desktop-1440-${theme}.png`), fullPage: true, animations: 'disabled' })
    const scrollbar = page.locator('.table-horizontal-scrollbar').first()
    await expect(scrollbar).toBeVisible()
    return scrollbar.evaluate((element) => ({
      height: getComputedStyle(element).height,
      padding: getComputedStyle(element).padding,
      background: getComputedStyle(element).backgroundColor,
      trackBackground: getComputedStyle(element, '::before').backgroundColor,
      thumbBackground: getComputedStyle(element.querySelector<HTMLElement>('.table-horizontal-scrollbar-thumb')!).backgroundColor,
      borderTop: getComputedStyle(element).borderTop,
    }))
  }
  const lightScrollbar = await captureEmpty('light')
  const darkScrollbar = await captureEmpty('dark')
  expect(lightScrollbar).toMatchObject({ height: '16px', padding: '4px 12px', borderTop: expect.stringContaining('1px') })
  expect(darkScrollbar).toMatchObject({ height: '16px', padding: '4px 12px', borderTop: expect.stringContaining('1px') })
  expect(darkScrollbar.thumbBackground).not.toBe(lightScrollbar.thumbBackground)
  await writeFile(resolve(screenshots, 'online-products-scrollbar-colors.json'), `${JSON.stringify({ light: lightScrollbar, dark: darkScrollbar }, null, 2)}\n`)

  await page.locator('html').evaluate((element) => element.classList.remove('dark'))
  const statusTrigger = page.getByRole('combobox', { name: '商品状态' })
  await expect(statusTrigger).toHaveCSS('font-size', '12px')
  await statusTrigger.click()
  const highlighted = page.getByRole('option', { name: '归档', exact: true })
  await highlighted.focus()
  const selectStyle = await page.evaluate(() => {
    const popup = document.querySelector<HTMLElement>('[data-slot="select-popup"]')!
    const list = popup.querySelector<HTMLElement>('[data-slot="select-list"]')!
    const item = popup.querySelector<HTMLElement>('[data-slot="select-item"][data-highlighted]')!
    const reference = document.createElement('span')
    reference.style.borderColor = 'var(--hover-border)'
    document.body.append(reference)
    const expectedBorder = getComputedStyle(reference).borderColor
    reference.remove()
    return { popupRadius: getComputedStyle(popup).borderRadius, listPadding: getComputedStyle(list).padding, itemHeight: item.getBoundingClientRect().height, itemFontSize: getComputedStyle(item).fontSize, itemBackground: getComputedStyle(item).backgroundColor, itemBorder: getComputedStyle(item).borderColor, expectedBorder }
  })
  expect(selectStyle).toMatchObject({ popupRadius: '10px', listPadding: '2px', itemHeight: 28, itemFontSize: '12px', itemBackground: 'rgba(0, 0, 0, 0)' })
  expect(selectStyle.itemBorder).toBe(selectStyle.expectedBorder)
  const selectedStyle = await page.getByRole('option', { name: '在售', exact: true }).evaluate((item) => ({ fontWeight: getComputedStyle(item).fontWeight, background: getComputedStyle(item).backgroundColor, checkWidth: getComputedStyle(item.querySelector('svg')!).width }))
  expect(selectedStyle).toEqual({ fontWeight: '500', background: 'rgba(0, 0, 0, 0)', checkWidth: '12px' })
  await page.screenshot({ path: resolve(screenshots, 'online-products-select-expanded-1440-light.png'), fullPage: true, animations: 'disabled' })
  await statusTrigger.press('Escape')

  // 同时展开所有分组后用实际 SVG 映射断言侧栏十二个入口各自唯一。
  for (const groupName of ['主数据管理', '采购管理', 'OZON']) {
    const group = page.getByRole('button', { name: groupName, exact: true })
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  }
  const icons = await page.locator('nav[aria-label="主菜单"] svg[data-icon-name]:not(.nav-chevron)').evaluateAll((elements) => elements.filter((element) => element.getClientRects().length > 0).map((element) => element.getAttribute('data-icon-name')))
  expect(icons).toHaveLength(11)
  expect(new Set(icons).size).toBe(11)
  expect(icons).toEqual(['apps', 'database', 'package', 'building', 'shopping-cart', 'document', 'globe', 'shopping-bag', 'clipboard-list', 'chart-simple', 'settings'])
  await page.screenshot({ path: resolve(screenshots, 'sidebar-groups-expanded-1440-light.png'), fullPage: true, animations: 'disabled' })
  const channel = await page.locator('#app-shell').getAttribute('data-build-channel')
  if (channel === 'dev') {
    const buildCopy = page.getByTestId('desktop-build-copy')
    await expect(buildCopy).toContainText(/^SellYond Dev · v\d+\.\d+\.\d+ \([0-9a-f]{7}\)$/)
    const fullSha = (await buildCopy.getAttribute('title'))?.replace('完整提交：', '') ?? ''
    await buildCopy.click()
    await expect.poll(() => page.evaluate(() => ((window as typeof window & { __item358Clipboard?: string[] }).__item358Clipboard ?? []).at(-1))).toBe(fullSha)
    await page.screenshot({ path: resolve(screenshots, 'sidebar-dev-version-1440-light.png'), fullPage: true, animations: 'disabled' })
  } else {
    await expect(page.getByTestId('desktop-build-copy')).toHaveCount(0)
    await expect(page.locator('.sidebar-bottom')).toContainText('SellYond Desktop')
    await page.screenshot({ path: resolve(screenshots, 'sidebar-release-version-1440-light.png'), fullPage: true, animations: 'disabled' })
  }
  await page.getByRole('link', { name: '商品主数据', exact: true }).click()
  await expect(page.locator('.page-tabs-list')).toHaveCSS('height', '36px')
  await expect(page.locator('.page-tabs-list [data-slot="tabs-tab"]').first()).toHaveCSS('height', '32px')
  await page.getByRole('link', { name: '供应商主数据', exact: true }).click()
  await page.getByRole('link', { name: '采购单据', exact: true }).click()
  await page.getByRole('link', { name: '关键词分析', exact: true }).click()
  await expect(page.getByText('当前筛选条件下暂无关键词快照。')).toBeVisible()
  await expect(page.locator('.ozon-keywords-kpi-copy').filter({ hasText: '买家搜索量' }).locator('small')).toHaveCount(0)
  const embeddedFilterGap = await page.evaluate(() => {
    const embedded = document.querySelector<HTMLElement>('.ozon-keywords-check-embedded')!
    const period = [...document.querySelectorAll<HTMLElement>('.ozon-keywords-filters > label')].find((label) => label.textContent?.includes('周期'))!
    return period.getBoundingClientRect().left - embedded.getBoundingClientRect().right
  })
  expect(embeddedFilterGap).toBeGreaterThanOrEqual(8)
  await expect(page.locator('.page-tabs-list .page-tab-close').first()).toHaveCSS('width', '14px')
  await page.screenshot({ path: resolve(screenshots, 'workspace-tabs-multiple-1440-light.png'), fullPage: true, animations: 'disabled' })
  await page.getByRole('button', { name: '收起侧边栏' }).click()
  const sidebar = await page.locator('[data-testid="app-sidebar"]').evaluate((element) => ({ width: element.clientWidth, scrollWidth: element.scrollWidth }))
  expect(sidebar.scrollWidth).toBeLessThanOrEqual(sidebar.width + 1)
  await page.screenshot({ path: resolve(screenshots, 'sidebar-collapsed-1440-light.png'), fullPage: true, animations: 'disabled' })
  await page.getByRole('button', { name: '展开侧边栏' }).click()

  // 其他列表分别覆盖空状态视图，并保留 1440px 亮/暗主题评审截图。
  const emptyPages = [
    { page: 'ozon-orders', selector: '[data-testid="ozon-orders-workbench"]', name: 'ozon-orders' },
    { page: 'procurement-orders', selector: '[data-testid="procurement-orders-workbench"]', name: 'procurement' },
    { page: 'catalog', selector: '.catalog-product-master', name: 'product-master' },
    { page: 'suppliers', selector: '#supplier-search', name: 'supplier-master' },
    { page: 'ozon-keywords', selector: '[data-testid="ozon-keywords"]', name: 'keyword-list' },
  ] as const
  const listScrollbarColors: Record<string, unknown> = {}
  for (const emptyPage of emptyPages) {
    await page.goto(`/?desktop=1&item358-empty=1#${emptyPage.page}`)
    await expect(page.locator(emptyPage.selector)).toBeVisible()
    if (emptyPage.name === 'ozon-orders' || emptyPage.name === 'supplier-master') {
      const copySelector = emptyPage.name === 'ozon-orders' ? '.ozon-orders-table-frame .ozon-orders-empty' : '.prototype-supplier-empty-copy'
      const frameSelector = emptyPage.name === 'ozon-orders' ? '.ozon-orders-table-frame' : '.prototype-supplier-table-frame'
      await expect(page.locator(copySelector)).toBeVisible()
      const geometry = await page.evaluate(({ copySelector, frameSelector }) => {
        const frame = document.querySelector<HTMLElement>(frameSelector)!
        const copy = document.querySelector<HTMLElement>(copySelector)!
        const frameRect = frame.getBoundingClientRect()
        const copyRect = copy.getBoundingClientRect()
        const visible = document.querySelector<HTMLElement>(`${frameSelector} [data-slot="table-container"]`)!.getBoundingClientRect()
        const x = copyRect.left + copyRect.width / 2
        const y = copyRect.top + copyRect.height / 2
        const hit = document.elementFromPoint(x, y)
        return { centerX: x, visibleCenterX: visible.left + visible.width / 2, copyLeft: copyRect.left, copyRight: copyRect.right, visibleLeft: visible.left, visibleRight: visible.right, frameTop: frameRect.top, copyTop: copyRect.top, copyBottom: copyRect.bottom, visible: Boolean(hit && (copy.contains(hit) || hit.contains(copy))) }
      }, { copySelector, frameSelector })
      expect(Math.abs(geometry.centerX - geometry.visibleCenterX), JSON.stringify(geometry)).toBeLessThanOrEqual(1)
      expect(geometry.copyLeft).toBeGreaterThanOrEqual(geometry.visibleLeft - 1)
      expect(geometry.copyRight).toBeLessThanOrEqual(geometry.visibleRight + 1)
      expect(geometry.copyTop).toBeGreaterThan(geometry.frameTop)
      expect(geometry.visible).toBe(true)
    }
    const frame = page.locator('.prototype-supplier-table-frame').or(page.locator('.ozon-orders-table-frame')).or(page.locator('.procurement-orders-table-frame')).or(page.locator('.catalog-product-table-frame')).or(page.locator('.ozon-keywords-table-frame')).first()
    await page.screenshot({ path: resolve(screenshots, `${emptyPage.name}-empty-desktop-1440-light.png`), fullPage: true, animations: 'disabled' })
    await page.locator('html').evaluate((element) => element.classList.add('dark'))
    await page.screenshot({ path: resolve(screenshots, `${emptyPage.name}-empty-desktop-1440-dark.png`), fullPage: true, animations: 'disabled' })
    await page.locator('html').evaluate((element) => element.classList.remove('dark'))
    if (await frame.count()) {
      const scrollbar = page.locator('.table-horizontal-scrollbar').first()
      if (await scrollbar.count()) listScrollbarColors[emptyPage.name] = await scrollbar.evaluate((element) => ({
        height: getComputedStyle(element).height,
        padding: getComputedStyle(element).padding,
        background: getComputedStyle(element).backgroundColor,
        trackBackground: getComputedStyle(element, '::before').backgroundColor,
        thumbBackground: getComputedStyle(element.querySelector<HTMLElement>('.table-horizontal-scrollbar-thumb')!).backgroundColor,
      }))
    }
  }
  await writeFile(resolve(screenshots, 'affected-list-scrollbar-colors.json'), `${JSON.stringify(listScrollbarColors, null, 2)}\n`)

  // 有合成行的列表截取共享横条并记录两种主题下计算出的颜色值。
  const scrollablePages = [
    { page: 'ozon-online-products', marker: '[data-testid="ozon-products-workbench"]', name: 'online-products' },
    { page: 'ozon-orders', marker: '[data-testid="ozon-orders-workbench"]', name: 'ozon-orders' },
    { page: 'procurement-orders', marker: '[data-testid="procurement-orders-workbench"]', name: 'procurement' },
    { page: 'catalog', marker: '.catalog-product-master', name: 'product-master' },
    { page: 'suppliers', marker: '#supplier-search', name: 'supplier-master' },
    { page: 'ozon-keywords', marker: '[data-testid="ozon-keywords"]', name: 'keyword-list' },
  ] as const
  const populatedScrollbarColors: Record<string, unknown> = {}
  for (const listPage of scrollablePages) {
    await page.goto(`/?desktop=1#${listPage.page}`)
    await expect(page.locator(listPage.marker)).toBeVisible()
    if (listPage.name === 'online-products') {
      const geometry = async (expectedRows: number) => {
        const actual = await page.evaluate(() => {
          const frame = document.querySelector<HTMLElement>('.ozon-table-frame')!
          const header = document.querySelector<HTMLElement>('.ozon-products-table-sticky-header thead')!
          const firstRow = document.querySelector<HTMLElement>('.ozon-products-table-body-scroll .ozon-product-row')
          const frameTop = frame.getBoundingClientRect().top + frame.clientTop
          const headerRect = header.getBoundingClientRect()
          const rowRect = firstRow?.getBoundingClientRect()
          const hit = rowRect ? document.elementFromPoint(rowRect.left + Math.min(40, rowRect.width / 2), rowRect.top + Math.min(20, rowRect.height / 2)) : null
          return { frameTop, headerTop: headerRect.top, headerBottom: headerRect.bottom, rowTop: rowRect?.top ?? null, rowCount: document.querySelectorAll('.ozon-products-table-body-scroll .ozon-product-row').length, rowVisible: Boolean(firstRow && rowRect && rowRect.height > 0 && rowRect.bottom > 0 && rowRect.top < innerHeight), unobscured: Boolean(firstRow && hit && firstRow.contains(hit)) }
        })
        expect(actual.rowCount).toBe(expectedRows)
        expect(Math.abs(actual.headerTop - actual.frameTop), JSON.stringify(actual)).toBeLessThanOrEqual(1)
        if (expectedRows > 0) {
          expect(actual.rowTop, JSON.stringify(actual)).not.toBeNull()
          expect(actual.headerBottom, JSON.stringify(actual)).toBeLessThanOrEqual(actual.rowTop! + 1)
          expect(actual.rowVisible).toBe(true)
          expect(actual.unobscured).toBe(true)
        }
      }
      await geometry(1)
      await page.goto('/?desktop=1&item358-multi=1#ozon-online-products')
      await expect(page.locator(listPage.marker)).toBeVisible()
      await geometry(2)
      await page.goto('/?desktop=1#ozon-online-products')
      await expect(page.locator(listPage.marker)).toBeVisible()
      await geometry(1)
    }
    const scrollbar = page.locator('.table-horizontal-scrollbar').first()
    if (await scrollbar.count()) {
      await expect(scrollbar).toBeVisible()
      const readScrollbarColors = () => scrollbar.evaluate((element) => ({ height: getComputedStyle(element).height, padding: getComputedStyle(element).padding, background: getComputedStyle(element).backgroundColor, trackBackground: getComputedStyle(element, '::before').backgroundColor, thumbBackground: getComputedStyle(element.querySelector<HTMLElement>('.table-horizontal-scrollbar-thumb')!).backgroundColor }))
      const light = await readScrollbarColors()
      await page.screenshot({ path: resolve(screenshots, `${listPage.name}-table-scrollbar-1440-light.png`), fullPage: true, animations: 'disabled' })
      await page.locator('html').evaluate((element) => element.classList.add('dark'))
      const dark = await readScrollbarColors()
      await page.screenshot({ path: resolve(screenshots, `${listPage.name}-table-scrollbar-1440-dark.png`), fullPage: true, animations: 'disabled' })
      await page.locator('html').evaluate((element) => element.classList.remove('dark'))
      populatedScrollbarColors[listPage.name] = { light, dark }
    } else {
      await page.screenshot({ path: resolve(screenshots, `${listPage.name}-table-scrollbar-1440-light.png`), fullPage: true, animations: 'disabled' })
      await page.locator('html').evaluate((element) => element.classList.add('dark'))
      await page.screenshot({ path: resolve(screenshots, `${listPage.name}-table-scrollbar-1440-dark.png`), fullPage: true, animations: 'disabled' })
      await page.locator('html').evaluate((element) => element.classList.remove('dark'))
    }
  }
  await writeFile(resolve(screenshots, 'populated-list-scrollbar-colors.json'), `${JSON.stringify(populatedScrollbarColors, null, 2)}\n`)

  await page.goto('/?desktop=1#channels')
  await expect(page.locator('.page-tabs-list [aria-selected="true"]')).toHaveText('桌面设置')
  await expect(page.getByRole('link', { name: '门店主数据', exact: true })).toHaveCount(0)
})
