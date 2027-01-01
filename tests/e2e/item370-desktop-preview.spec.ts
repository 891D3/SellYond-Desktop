import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-370-review-screenshots')

/** 合成桌面 IPC 只返回空数据或指定的本地计数，不接触 API、数据库或真实 Ozon。 */
async function setupDesktop(page: import('@playwright/test').Page, hasStore: boolean) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
  await page.addInitScript((connected) => {
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
      ;(window as Window & { __item370IpcCalls?: string[] }).__item370IpcCalls ??= []
      ;(window as Window & { __item370IpcCalls?: string[] }).__item370IpcCalls!.push(command)
      const globals = window as Window & { __item370DelayKeyword?: boolean }
      if (command.startsWith('keyword_') && globals.__item370DelayKeyword) { globals.__item370DelayKeyword = false; await new Promise((done) => window.setTimeout(done, 350)) }
      if (command === 'ozon_sync_now') {
        const syncGlobals = window as Window & { __item370SyncErrors?: number[] }
        const status = syncGlobals.__item370SyncErrors?.shift() ?? 401
        throw new Error(`Ozon API HTTP ${status} · code AUTH_DENIED · 凭证已隐藏`)
      }
      if (command === 'config_get_desktop_settings') return { stores: connected ? [{ id: 'ozon', name: '合成 Ozon 门店', clientId: '****0001', clientSecretMasked: '****0002', environment: 'production' }] : [], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test', updaterStatus: '尚未检查更新' }
      if (command === 'mcp_get_status') return { enabled: false, bindHost: '127.0.0.1', port: 17890, tokenConfigured: false }
      if (command === 'products_list') return { products: [] }
      if (command.startsWith('keyword_') || ['suppliers_list', 'procurement_documents_list', 'online_products_list', 'ozon_orders_list', 'sku_mappings_list'].includes(command)) return { items: [] }
      if (command === 'ozon_order_status_counts') return {}
      return {}
    } } } })
  }, hasStore)
}

test('Item 370 keeps honest first-run and MVP dashboard, and aligns dialog and keyword borders', async ({ page }) => {
  await mkdir(screenshots, { recursive: true })
  await setupDesktop(page, false)
  await page.goto('/?desktop=1#workbench')
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
  await expect(page.getByTestId('desktop-setup-step')).toHaveCount(1)
  await expect(page.getByText('连接本地 Ozon 店铺')).toBeVisible()
  await expect(page.getByText('尚无本地业务数据')).toBeVisible()
  await page.screenshot({ path: resolve(screenshots, 'workbench-first-run-1440-light.png'), fullPage: true, animations: 'disabled' })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await page.screenshot({ path: resolve(screenshots, 'workbench-first-run-1440-dark.png'), fullPage: true, animations: 'disabled' })

  await page.goto('/?desktop=1#desktop-settings')
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
  await expect(page.getByTestId('desktop-settings').locator('.desktop-settings-store')).toHaveCount(0)
  await page.getByRole('button', { name: '添加门店' }).click()
  const dialog = page.getByRole('dialog')
  const footer = dialog.locator('.desktop-settings-store-dialog-footer')
  await expect(footer).toBeVisible()
  const geometry = await footer.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    const dialogRect = element.closest('[data-slot="dialog-popup"]')!.getBoundingClientRect()
    const style = getComputedStyle(element)
    return { leftInset: rect.left - dialogRect.left, rightInset: dialogRect.right - rect.right, marginLeft: style.marginLeft, marginRight: style.marginRight, radius: style.borderBottomLeftRadius, border: style.borderTopWidth }
  })
  expect(Math.abs(geometry.leftInset)).toBeLessThanOrEqual(1)
  expect(Math.abs(geometry.rightInset)).toBeLessThanOrEqual(1)
  expect(geometry.marginLeft).toBe('-24px')
  expect(geometry.marginRight).toBe('-24px')
  expect(geometry.radius).toBe('14px')
  expect(geometry.border).toBe('1px')
  await page.screenshot({ path: resolve(screenshots, 'desktop-settings-store-dialog-1440-light.png'), fullPage: true, animations: 'disabled' })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await page.screenshot({ path: resolve(screenshots, 'desktop-settings-store-dialog-1440-dark.png'), fullPage: true, animations: 'disabled' })
  await page.getByRole('button', { name: '取消' }).click()

  const dashboard = await page.context().newPage()
  await setupDesktop(dashboard, true)
  await dashboard.goto('/?desktop=1#workbench')
  await dashboard.evaluate(() => document.documentElement.classList.remove('dark'))
  await expect(dashboard.getByTestId('workbench-dashboard')).toBeVisible()
  await expect(dashboard.getByTestId('desktop-workbench-kpis').locator('[data-slot="card"]')).toHaveCount(4)
  await expect(dashboard.getByText('暂无趋势数据')).toBeVisible()
  const columns = await dashboard.getByTestId('desktop-workbench-kpis').evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(' ').length)
  expect(columns).toBe(4)
  for (const theme of ['light', 'dark'] as const) {
    await dashboard.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme })
    await dashboard.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), theme === 'dark')
    await dashboard.screenshot({ path: resolve(screenshots, `workbench-store-1440-${theme}.png`), fullPage: true, animations: 'disabled' })
  }

  await dashboard.goto('/?desktop=1#ozon-keywords')
  await dashboard.evaluate(() => document.documentElement.classList.remove('dark'))
  await expect(dashboard.getByText(/Cannot read properties|读取失败/)).toHaveCount(0)
  const refresh = dashboard.getByRole('button', { name: '刷新数据' })
  await expect(refresh).toBeVisible()
  await expect(refresh).toHaveCSS('border-radius', '8px')
  await expect(refresh).toHaveCSS('height', '32px')
  await dashboard.getByLabel('按 SKU、Offer ID 或商品名筛选').fill('SKU-370')
  await dashboard.getByRole('combobox', { name: '选择历史周期' }).click()
  await dashboard.getByRole('option', { name: '14 天' }).click()
  await dashboard.evaluate(() => { (window as Window & { __item370DelayKeyword?: boolean }).__item370DelayKeyword = true })
  await refresh.click()
  await expect(refresh).toBeDisabled()
  await expect(refresh.locator('svg')).toHaveClass(/is-loading/)
  await expect(refresh).toBeEnabled()
  await expect(dashboard.getByLabel('按 SKU、Offer ID 或商品名筛选')).toHaveValue('SKU-370')
  await expect(dashboard.getByRole('combobox', { name: '选择历史周期' })).toContainText('14 天')
  const border = await dashboard.locator('#keyword-ranking-table-frame [aria-label="SKU 排名"] thead tr').evaluate((row) => ({ width: getComputedStyle(row).borderBottomWidth, color: getComputedStyle(row).borderBottomColor, head: getComputedStyle(row.querySelector('th')!).borderBottomWidth, bodyGap: row.getBoundingClientRect().bottom - row.closest('table')!.querySelector('tbody')!.getBoundingClientRect().top }))
  expect(border.width).toBe('1px')
  expect(border.head).toBe('0px')
  expect(border.bodyGap).toBe(0)
  const keywordTableBorders = await dashboard.locator('#keyword-overview-table-frame [aria-label="关键词表现表"] thead tr').evaluate((row) => ({ width: getComputedStyle(row).borderBottomWidth, head: getComputedStyle(row.querySelector('th')!).borderBottomWidth, bodyGap: row.getBoundingClientRect().bottom - row.closest('table')!.querySelector('tbody')!.getBoundingClientRect().top }))
  expect(keywordTableBorders).toEqual({ width: '1px', head: '0px', bodyGap: 0 })
  await dashboard.screenshot({ path: resolve(screenshots, 'keyword-ranking-empty-1440-light.png'), fullPage: true, animations: 'disabled' })
  await dashboard.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' })
  await dashboard.evaluate(() => document.documentElement.classList.add('dark'))
  await dashboard.screenshot({ path: resolve(screenshots, 'keyword-ranking-empty-1440-dark.png'), fullPage: true, animations: 'disabled' })
  for (const [view, commandPrefix] of [['单品归因', 'keyword_'], ['关键词轨迹', 'keyword_query_view'], ['改版台账', 'keyword_batch_view'], ['采集运维', 'keyword_run_view']] as const) {
    const previousCalls = await dashboard.evaluate(() => (window as Window & { __item370IpcCalls?: string[] }).__item370IpcCalls?.length ?? 0)
    await dashboard.getByRole('tab', { name: view }).click()
    if (view === '关键词轨迹') await dashboard.getByLabel('关键词轨迹查询').fill('fixture term')
    await dashboard.getByRole('button', { name: '刷新数据' }).click()
    await expect.poll(() => dashboard.evaluate(() => (window as Window & { __item370IpcCalls?: string[] }).__item370IpcCalls?.length ?? 0)).toBeGreaterThan(previousCalls)
    const calls = await dashboard.evaluate(() => (window as Window & { __item370IpcCalls?: string[] }).__item370IpcCalls ?? [])
    expect(calls.slice(previousCalls).some((command) => command.startsWith(commandPrefix))).toBe(true)
  }

  const syncPage = await page.context().newPage()
  await setupDesktop(syncPage, true)
  await syncPage.goto('/?desktop=1#ozon-online-products')
  await syncPage.evaluate(() => { (window as Window & { __item370SyncErrors?: number[] }).__item370SyncErrors = [401, 500, 403] })
  const productSync = syncPage.getByRole('button', { name: '同步商品' })
  await expect(productSync).toBeEnabled()
  await productSync.click()
  await expect(syncPage.locator('[data-slot="toast-description"]').filter({ hasText: 'Ozon API HTTP 401 · code AUTH_DENIED · 凭证已隐藏' })).toBeVisible()
  await expect(syncPage.locator('body')).not.toContainText('synthetic-secret-370')
  await productSync.click()
  await expect(syncPage.locator('[data-slot="toast-description"]').filter({ hasText: 'Ozon API HTTP 500 · code AUTH_DENIED · 凭证已隐藏' })).toBeVisible()
  await syncPage.goto('/?desktop=1#ozon-orders')
  await syncPage.getByRole('button', { name: '同步订单' }).click()
  await expect(syncPage.locator('[data-slot="toast-description"]').filter({ hasText: 'Ozon API HTTP 403 · code AUTH_DENIED · 凭证已隐藏' })).toBeVisible()
  await expect(syncPage.locator('body')).not.toContainText('synthetic-secret-370')
})
