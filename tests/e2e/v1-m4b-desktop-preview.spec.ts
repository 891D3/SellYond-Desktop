import { expect, test } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

const screenshots = resolve(process.cwd(), 'test-results/v1-m4b-e2e')

async function captureScreenshot(page: import('@playwright/test').Page, file: string) {
  await expect.poll(() => page.evaluate(() => document.getAnimations().every((animation) => animation.playState === 'finished')), { timeout: 8000 }).toBe(true)
  await page.screenshot({ path: resolve(screenshots, file), fullPage: true })
}

test('default single-user mode and desktop preview stay local and render core pages', async ({ page }) => {
  await mkdir(screenshots, { recursive: true })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript(() => {
    const calls: string[] = []
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
      calls.push(command)
      if (command === 'config_get_desktop_settings') return { stores: [{ id: 'synthetic-store', name: '合成 Ozon 门店', clientId: '****8421', clientSecretMasked: '****7K2M', environment: 'testing' }], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test', updaterStatus: '合成预览' }
      if (command === 'ozon_orders_list') return { items: [{ id: 'synthetic-order-1', postingNumber: 'SYN-POST-1', orderNumber: 'SYN-ORDER-1', rawStatus: 'awaiting_packaging', status: 'awaiting_packaging', amountMinor: 1299, currency: 'RUB', observedAt: '2026-12-27T08:00:00Z' }] }
      if (command === 'online_products_list') return { items: [{ productId: 'synthetic-product-1', offerId: 'SYN-OFFER-1', name: '合成在线商品', status: 'on_sale', stock: 0, readyToSell: true, imagePath: null, priceMinor: 1299, currency: 'RUB', observedAt: '2026-12-27T08:00:00Z' }] }
      if (command === 'products_list') return { products: [{ id: 'synthetic-product-1', product_code: 'PD-SYN-1', name: '合成主数据商品', name_zh: null, brand: null, category_id: null, description: null, length_mm: null, width_mm: null, height_mm: null, net_weight_g: null, spec_source: null, status: 'active', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', sku_count: 1, supplier_count: 1, primary_image: null, image_count: 0, variants: ['{"颜色":"蓝色"}'], price_min: '12.99', price_max: '12.99', last_actor_id: null, last_actor_type: 'user', last_actor_name: '桌面用户' }] }
      if (command === 'master_data_skus') return { items: [{ id: 'synthetic-sku-1', productId: 'synthetic-product-1', code: 'SYN-SKU-1', name: '合成规格 SKU' }] }
      if (command === 'sku_mappings_list') return { items: [] }
      if (command === 'procurement_documents_list') return { items: [{ id: 'synthetic-procurement-1', orderNumber: 'SYN-1688-1', supplierName: '合成供应商', currency: 'CNY', totalAmountMinor: 8890, partialRefundSuspected: true, createdAt: '2026-12-25T02:00:00Z', updatedAt: '2026-12-25T02:00:00Z' }] }
      if (command === 'suppliers_list') return { items: [{ id: 'synthetic-supplier-1', name: '合成供应商', contact: '1688', notes: '合成记录', status: 'active' }] }
      if (command === 'keyword_sku_view') return { items: [{ sku: 'SYN-SKU-1', buyers_searched: 32, ordered_items: 4, captured_at: '2026-12-27T08:00:00Z' }] }
      if (command === 'keyword_query_view' || command === 'keyword_order_view') return { items: [{ sku: 'SYN-SKU-1', query_raw: 'синтетический товар', ordered_items: 4, buyers_searched: 32, captured_at: '2026-12-27T08:00:00Z' }] }
      if (command === 'keyword_translation_view') return { items: [{ query_norm: 'синтетический товар', query_sample_ru: 'синтетический товар', zh_translation: '合成产品', zh_intent_note: '合成搜索词', human_verified: 1 }] }
      if (command === 'keyword_serp_view') return { items: [{ target_sku: 'SYN-SKU-1', query_raw: 'синтетический товар', found_in_top_n: 1, rank_pos: 4, checked_at: '2026-12-27T08:00:00Z', has_warning: 0 }] }
      if (command.startsWith('keyword_')) return { items: [] }
      if (command === 'ozon_order_status_counts') return { awaiting_packaging: 1 }
      if (command === 'ozon_sync_state') return { status: 'idle' }
      if (command === 'ozon_sync_now') throw new Error('synthetic sync disabled in preview')
      return {}
    } } } })
    Object.defineProperty(window, '__m4bInvokeCalls', { configurable: true, value: calls })
  })
  const apiRequests: string[] = []
  const consoleErrors: string[] = []
  const notFoundResponses: string[] = []
  page.on('request', (request) => { if (new URL(request.url()).pathname.startsWith('/api/')) apiRequests.push(request.url()) })
  page.on('response', (res) => { if (res.status() === 404) notFoundResponses.push(res.url()) })
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()) })
  page.on('pageerror', (error) => consoleErrors.push(error.message))

  await page.goto('/')
  await expect(page.getByRole('region', { name: '看板模式' })).toBeVisible()
  await expect(page.getByText('登录 SellYond', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('link', { name: '成员设置', exact: true })).toHaveCount(0)
  await expect(page.getByText('组织管理员', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('link', { name: '桌面设置', exact: true })).toBeVisible()
  await expect(page.getByText('本地工作区', { exact: true })).toHaveCount(0)
  await expect(page.locator('link[href*="uicons"]')).toHaveCount(0)
  const kpiColumnCount = await page.locator('.workbench-kpi-grid').evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(' ').length)
  expect(kpiColumnCount).toBeGreaterThanOrEqual(2)
  const kpiAlignment = await page.locator('.workbench-kpi').first().evaluate((element) => {
    const label = element.querySelector('.workbench-kpi-label-group')!.getBoundingClientRect()
    const number = element.querySelector('.workbench-kpi-number')!.getBoundingClientRect()
    const card = element.getBoundingClientRect()
    return { labelLeft: label.left < number.left, numberRight: Math.abs(card.right - number.right) < 22, numberFontSize: getComputedStyle(element.querySelector('.workbench-kpi-number')!).fontSize, numberWeight: getComputedStyle(element.querySelector('.workbench-kpi-number')!).fontWeight }
  })
  expect(kpiAlignment).toEqual({ labelLeft: true, numberRight: true, numberFontSize: '32px', numberWeight: '700' })
  await expect(page.getByText('今日销售额', { exact: true })).toBeVisible()
  await expect(page.locator('.workbench-kpi').nth(3).locator('.workbench-kpi-delta')).toContainText('5 项任务')
  await expect(page.getByText('门店 SKU 映射', { exact: true })).toBeVisible()
  await expect(page.locator('.sidebar-bottom')).toContainText('SellYond Desktop')
  await expect(page.locator('.sidebar-bottom')).not.toContainText('SellYond DesktopSellYond Desktop')
  await captureScreenshot(page, 'workbench-1440-light.png')

  for (const blockedRoute of ['/#roles', '/#members', '/#invites', '/#system/registrations', '/login', '/register', '/forgot-password', '/captcha', '/oauth/consent?authorization_id=synthetic']) {
    await page.goto(blockedRoute)
    await expect(page.getByRole('region', { name: '看板模式' })).toBeVisible()
    await expect(page.getByText('登录 SellYond', { exact: true })).toHaveCount(0)
    await expect(page.getByRole('heading', { name: '角色与权限', exact: true })).toHaveCount(0)
  }

  await page.goto('/?desktop=1#desktop-settings')
  await page.getByRole('link', { name: '桌面设置', exact: true }).click()
  await expect(page.getByRole('heading', { name: '桌面应用设置', exact: true })).toBeVisible()
  await expect(page.getByText('Ozon 门店凭据', { exact: true })).toBeVisible()
  const centeredSettingsHeading = await page.locator('.desktop-settings-heading > div:first-child').evaluate((element) => {
    const heading = element.getBoundingClientRect()
    const container = element.parentElement!.getBoundingClientRect()
    return Math.abs((heading.left + heading.width / 2) - (container.left + container.width / 2)) < 2
  })
  expect(centeredSettingsHeading).toBe(true)
  const addStoreHeight = await page.getByRole('button', { name: '添加门店', exact: true }).evaluate((element) => element.getBoundingClientRect().height)
  expect(addStoreHeight).toBe(32)
  await captureScreenshot(page, 'desktop-settings-1440-light.png')
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await captureScreenshot(page, 'desktop-settings-1440-dark.png')
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
  await page.setViewportSize({ width: 375, height: 812 })
  await captureScreenshot(page, 'desktop-settings-375-light.png')
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

  await page.setViewportSize({ width: 1440, height: 1000 })
  const mainPageLabels: Record<string, string> = { '#ozon-orders': '订单管理', '#ozon-online-products': '在线商品', '#procurement-orders': '采购单据', '#ozon-keywords': '关键词分析' }
  for (const [hash, marker, imageName] of [
    ['#ozon-orders', 'ozon-orders-workbench', 'ozon-orders-1440.png'],
    ['#ozon-online-products', 'ozon-products-workbench', 'online-products-1440.png'],
    ['#procurement-orders', 'procurement-orders-workbench', 'procurement-1440.png'],
    ['#ozon-keywords', 'ozon-keywords', 'keyword-overview-1440.png'],
  ] as const) {
    await page.goto(`/?desktop=1${hash}`)
    await expect(page.getByTestId(marker)).toBeVisible()
    await expect(page.locator('.page-tabs-list [data-slot="tabs-tab"][aria-selected="true"]')).toHaveText(mainPageLabels[hash]!)
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await captureScreenshot(page, imageName)
    await expect(page.getByText('组织管理员', { exact: true })).toHaveCount(0)
    if (hash === '#ozon-online-products') {
      await expect(page.getByText('合成在线商品', { exact: true })).toBeVisible()
      await expect(page.getByTestId('ozon-products-table-scroll').getByText('在售', { exact: true })).toBeVisible()
      await expect(page.locator('[data-slot="select-trigger"][aria-label="关联状态"]')).toContainText('全部')
      await page.getByRole('button', { name: '关联 SKU', exact: true }).click()
      await expect(page.getByRole('heading', { name: '关联商品SKU', exact: true })).toBeVisible()
      await expect(page.getByText('合成规格 SKU', { exact: true })).toBeVisible()
      const skuSearch = page.locator('#ozon-sku-search')
      await expect(page.getByText('搜索有效 SKU', { exact: true })).toBeVisible()
      const skuSearchSizing = await skuSearch.evaluate((element) => {
        const input = element as HTMLInputElement
        const control = input.closest<HTMLElement>('[data-slot="input-control"]')!
        return { inputWithinField: input.getBoundingClientRect().width <= control.getBoundingClientRect().width, minWidth: getComputedStyle(input).minWidth, boxSizing: getComputedStyle(input).boxSizing }
      })
      expect(skuSearchSizing).toEqual({ inputWithinField: true, minWidth: '0px', boxSizing: 'border-box' })
      await captureScreenshot(page, 'sku-mapping-1440-light.png')
      await page.keyboard.press('Escape')
    }
    if (hash === '#ozon-orders' || hash === '#ozon-online-products' || hash === '#procurement-orders') {
      const tableHeader = page.locator('[data-slot="table-head"]:visible').first()
      await expect(tableHeader).toBeVisible()
      const headerStyle = await tableHeader.evaluate((element) => ({ position: getComputedStyle(element).position, textAlign: getComputedStyle(element).textAlign }))
      expect(headerStyle).toEqual({ position: 'sticky', textAlign: 'center' })
    }
    if (hash === '#procurement-orders') {
      await expect(page.getByTestId('procurement-order-time')).toContainText('2026/12/25 10:00')
      await expect(page.getByTestId('procurement-pagination-sync')).toContainText('2026/12/25 10:00')
    }
    if (hash === '#ozon-orders') {
      const storeSelect = page.locator('.ozon-orders-store-trigger')
      const controlHeights = await page.evaluate(() => ({
        tabs: Math.round(document.querySelector<HTMLElement>('[data-slot="tabs-list"]')!.getBoundingClientRect().height),
        tab: Math.round(document.querySelector<HTMLElement>('[data-slot="tabs-tab"]')!.getBoundingClientRect().height),
      }))
      const inputHeight = await page.getByRole('textbox').first().evaluate((element) => Math.round(element.parentElement!.getBoundingClientRect().height))
      const selectHeight = await storeSelect.evaluate((element) => Math.round(element.getBoundingClientRect().height))
      const buttonHeight = await page.getByRole('button', { name: '同步订单', exact: true }).evaluate((element) => Math.round(element.getBoundingClientRect().height))
      expect({ ...controlHeights, input: inputHeight, select: selectHeight, button: buttonHeight }).toEqual({ tabs: 32, tab: 28, input: 32, select: 32, button: 32 })
      await storeSelect.click()
      const popupMetrics = await page.locator('[data-slot="select-positioner"]').evaluate((positioner) => {
        const trigger = document.querySelector<HTMLElement>('.ozon-orders-store-trigger')!
        const list = positioner.querySelector<HTMLElement>('[data-slot="select-list"]')!
        return { offset: Math.round(positioner.getBoundingClientRect().top - trigger.getBoundingClientRect().bottom), padding: getComputedStyle(list).paddingTop, firstItem: Math.round(list.querySelector<HTMLElement>('[data-slot="select-item"]')!.getBoundingClientRect().height) }
      })
      expect(popupMetrics).toEqual({ offset: 4, padding: '2px', firstItem: 28 })
      await page.keyboard.press('Escape')
      await page.getByRole('button', { name: '同步订单', exact: true }).click()
      await expect(page.getByText('无法启动订单同步', { exact: true })).toBeVisible()
      const centeredToast = await page.locator('[data-slot="toast-viewport"]').evaluate((element) => {
        const rect = element.getBoundingClientRect()
        return Math.abs((rect.left + rect.width / 2) - window.innerWidth / 2) < 1
      })
      expect(centeredToast).toBe(true)
      await expect(page.getByText('无法启动订单同步', { exact: true })).toBeHidden({ timeout: 7000 })
    }
  }

  await page.goto('/?desktop=1#procurement-orders')
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
  const importAction = page.locator('[data-testid="procurement-actions"] button').first()
  await expect(importAction).toBeEnabled()
  await importAction.click()
  await expect(page.getByTestId('procurement-import-workbench')).toBeVisible()
  await captureScreenshot(page, 'procurement-1688-1440.png')
  await page.keyboard.press('Escape')

  await page.goto('/?desktop=1#catalog')
  await expect(page.getByText('合成主数据商品', { exact: true })).toBeVisible()
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await expect.poll(() => page.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
  await expect(page.getByRole('scrollbar', { name: '商品主数据表格横向滚动' })).toBeVisible()
  await captureScreenshot(page, 'master-data-1440-light.png')
  await page.goto('/?desktop=1#suppliers')
  await expect(page.getByText('合成供应商', { exact: true }).first()).toBeVisible()
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await expect.poll(() => page.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
  await expect(page.getByRole('scrollbar', { name: '供应商主数据表格横向滚动' })).toBeVisible()
  await captureScreenshot(page, 'suppliers-1440-light.png')

  await page.goto('/?desktop=1#ozon-keywords')
  await expect(page.getByTestId('ozon-keywords')).toBeVisible()
  await expect(page.locator('.page-tabs-list [data-slot="tabs-tab"][aria-selected="true"]')).toHaveText('关键词分析')
  await expect(page.getByTestId('keyword-view-overview')).toHaveAttribute('aria-selected', 'true')
  await captureScreenshot(page, 'keyword-overview-1440-light.png')
  await page.getByRole('button', { name: 'SYN-SKU-1', exact: true }).click()
  await expect(page.getByTestId('keyword-view-attribution')).toHaveAttribute('aria-selected', 'true')
  await captureScreenshot(page, 'keyword-attribution-1440-light.png')
  for (const [view, file] of [['keyword', 'keyword-trace'], ['batches', 'keyword-batches'], ['ops', 'keyword-ops']] as const) {
    await page.getByTestId(`keyword-view-${view}`).click()
    await expect(page.getByTestId(`keyword-view-${view}`)).toHaveAttribute('aria-selected', 'true')
    await expect(page.locator('.page-tabs-list [data-slot="tabs-tab"][aria-selected="true"]')).toHaveText('关键词分析')
    if (view === 'batches') await expect(page.locator('[data-slot="select-trigger"][aria-label="批次筛选类型"]')).toContainText('全部')
    const headers = page.locator('.ozon-keywords-table-frame [data-slot="table-head"]:visible, .ozon-keywords-m3-table-frame [data-slot="table-head"]:visible')
    await expect(headers.first()).toBeVisible()
    const headerHeights = await headers.evaluateAll((elements) => elements.map((element) => Math.round(element.getBoundingClientRect().height)))
    expect(headerHeights.length).toBeGreaterThan(0)
    expect(headerHeights.every((height) => height === 40)).toBe(true)
    await captureScreenshot(page, `${file}-1440-light.png`)
  }

  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  for (const [hash, name] of [['#workbench', 'workbench'], ['#ozon-orders', 'ozon-orders'], ['#ozon-online-products', 'online-products'], ['#procurement-orders', 'procurement'], ['#ozon-keywords', 'keyword-overview']] as const) {
    await page.goto(`/?desktop=1${hash}`)
    await expect(page.locator('.page-tabs-list [data-slot="tabs-tab"][aria-selected="true"]')).toHaveText(hash === '#workbench' ? '工作台' : mainPageLabels[hash]!)
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await captureScreenshot(page, `${name}-1440-dark.png`)
  }

  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
  await page.setViewportSize({ width: 375, height: 812 })
  for (const [hash, name] of [['#workbench', 'workbench'], ['#desktop-settings', 'desktop-settings'], ['#ozon-orders', 'ozon-orders'], ['#ozon-online-products', 'online-products'], ['#procurement-orders', 'procurement'], ['#ozon-keywords', 'keyword-overview']] as const) {
    await page.goto(`/?desktop=1${hash}`)
    await expect(page.locator('.page-tabs-list [data-slot="tabs-tab"][aria-selected="true"]')).toHaveText(hash === '#workbench' ? '工作台' : hash === '#desktop-settings' ? '桌面设置' : mainPageLabels[hash]!)
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await captureScreenshot(page, `${name}-375-light.png`)
  }

  expect(apiRequests).toEqual([])
  expect(notFoundResponses).toEqual([])
  expect(consoleErrors).toEqual([])
  const invokedCommands = await page.evaluate(() => (window as Window & { __m4bInvokeCalls: string[] }).__m4bInvokeCalls)
  expect(invokedCommands).toContain('ozon_orders_list')
  expect(invokedCommands).toContain('online_products_list')
  expect(invokedCommands).toContain('procurement_documents_list')
  expect(invokedCommands).toContain('keyword_query_view')
})

test('browser preview without Tauri remains read-only at the root entry', async ({ page }) => {
  const apiRequests: string[] = []
  const consoleErrors: string[] = []
  page.on('request', (request) => { if (new URL(request.url()).pathname.startsWith('/api/')) apiRequests.push(request.url()) })
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()) })
  page.on('pageerror', (error) => consoleErrors.push(error.message))
  await page.goto('/?desktop=1')
  await expect(page.getByRole('region', { name: '看板模式' })).toBeVisible()
  await page.getByRole('link', { name: '桌面设置', exact: true }).click()
  await expect(page.getByRole('heading', { name: '桌面应用设置', exact: true })).toBeVisible()
  expect(apiRequests).toEqual([])
  expect(consoleErrors).toEqual([])
})
