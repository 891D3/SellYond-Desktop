import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-365-review-screenshots')

test('Item 365 empty desktop preview stays honest across every local menu page', async ({ page }) => {
  await mkdir(screenshots, { recursive: true })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
  const apiFailures: string[] = []
  page.on('response', (response) => {
    if (new URL(response.url()).pathname.startsWith('/api/') && response.status() >= 400) apiFailures.push(`${response.status()} ${response.url()}`)
  })
  await page.addInitScript(() => {
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
      ;(window as Window & { __item365Calls?: string[] }).__item365Calls ??= []
      ;(window as Window & { __item365Calls?: string[] }).__item365Calls!.push(command)
      const hasStore = (window as Window & { __item365HasStore?: boolean }).__item365HasStore === true
      if (command === 'config_get_desktop_settings') return { stores: hasStore ? [{ id: 'synthetic-store', name: '合成门店', clientId: '****0001', clientSecretMasked: '****0002', environment: 'testing' }] : [], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test', updaterStatus: '尚未检查更新' }
      if (command === 'mcp_get_status') return { enabled: false, bindHost: '127.0.0.1', port: 17890, tokenConfigured: false }
      if (command === 'products_list') return { products: [] }
      if (command === 'master_data_skus' || command === 'suppliers_list' || command === 'procurement_documents_list' || command === 'ozon_orders_list' || command === 'online_products_list' || command === 'sku_mappings_list' || command === 'keyword_translation_view') return { items: [] }
      if (command === 'ozon_order_status_counts') return { total: 0 }
      return {}
    } } } })
  })

  await page.goto('/?desktop=1#workbench')
  await expect(page.getByTestId('workbench-setup')).toBeVisible()
  await expect(page.getByText('尚无本地业务数据')).toBeVisible()
  await expect(page.getByTestId('desktop-setup-step')).toHaveCount(6)
  await expect(page.getByTestId('desktop-setup-step').nth(3).getByRole('button', { name: '去查看' })).toBeVisible()
  await expect(page.getByTestId('desktop-setup-step').nth(4).getByRole('button', { name: '去查看' })).toBeVisible()
  await expect(page.getByTestId('desktop-setup-step').nth(5).getByRole('button', { name: '去查看' })).toBeVisible()
  const stepIconClasses = await page.locator('.workbench-setup-node svg').evaluateAll((icons) => icons.map((icon) => icon.getAttribute('class')))
  for (const icon of ['lucide-store', 'lucide-package', 'lucide-building-2', 'lucide-file-text', 'lucide-shopping-bag', 'lucide-clipboard-list']) expect(stepIconClasses.join(' ')).toContain(icon)
  await expect(page.getByText('今日订单数', { exact: true })).toHaveCount(0)
  await expect(page.getByText('模拟数据', { exact: true })).toHaveCount(0)
  await page.screenshot({ path: resolve(screenshots, 'workbench-empty-1440-light.png'), fullPage: true, animations: 'disabled' })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await page.screenshot({ path: resolve(screenshots, 'workbench-empty-1440-dark.png'), fullPage: true, animations: 'disabled' })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))

  const pages = [
    { route: 'catalog', heading: '商品主数据', readyText: '暂无商品档案' },
    { route: 'suppliers', heading: '供应商主数据' },
    { route: 'procurement-orders', heading: '采购单据' },
    { route: 'ozon-online-products', heading: '在线商品', readyText: '前往桌面设置' },
    { route: 'ozon-orders', heading: '订单管理', readyText: '前往桌面设置' },
    { route: 'ozon-keywords', heading: '关键词分析', tabpanel: true, readyText: '没有可用的 Ozon 门店' },
    { route: 'desktop-settings', heading: '桌面应用设置' },
  ]
  for (const item of pages) {
    await page.goto(`/?desktop=1#${item.route}`)
    if ('tabpanel' in item && item.tabpanel) await expect(page.getByRole('tabpanel', { name: item.heading, exact: true })).toBeVisible()
    else await expect(page.getByRole('heading', { name: item.heading, exact: true }).first()).toBeVisible()
    if (item.route === 'ozon-online-products') await expect(page.getByTestId('ozon-products-workbench').getByRole('button', { name: '前往桌面设置' })).toBeVisible()
    else if (item.route === 'ozon-orders') await expect(page.getByTestId('ozon-orders-workbench').getByRole('button', { name: '前往桌面设置' })).toBeVisible()
    else if ('readyText' in item) await expect(page.getByText(item.readyText, { exact: true })).toBeVisible()
    await expect(page.getByTestId('loading-status')).toHaveCount(0)
    await expect(page.getByText(/加载失败|请求失败|无法读取本机状态|桌面 IPC 请求失败/)).toHaveCount(0)
    await expect(page.locator('#main')).not.toBeEmpty()
    await page.screenshot({ path: resolve(screenshots, `${item.route}-empty-1440-light.png`), fullPage: true, animations: 'disabled' })
  }

  for (const route of ['ozon-online-products', 'ozon-orders']) {
    await page.goto(`/?desktop=1#${route}`)
    const root = route === 'ozon-online-products' ? page.getByTestId('ozon-products-workbench') : page.getByTestId('ozon-orders-workbench')
    await root.getByRole('button', { name: '前往桌面设置' }).click()
    await expect(page).toHaveURL(/#desktop-settings$/)
  }

  await page.goto('/?desktop=1#workbench')
  await expect(page.getByTestId('workbench-setup')).toBeVisible()
  await page.getByRole('button', { name: '去设置' }).first().click()
  await expect(page).toHaveURL(/#desktop-settings$/)
  await expect(page.getByRole('heading', { name: '桌面应用设置', exact: true })).toBeVisible()
  const ipcCalls = await page.evaluate(() => (window as Window & { __item365Calls?: string[] }).__item365Calls ?? [])
  expect(apiFailures).toEqual([])
  expect(ipcCalls).toContain('config_get_desktop_settings')

  await page.evaluate(() => { (window as Window & { __item365HasStore?: boolean }).__item365HasStore = true })
  await page.goto('/?desktop=1#workbench')
  await expect(page.getByTestId('workbench-dashboard')).toBeVisible()
  await expect(page.getByText('真实本地记录')).toBeVisible()
  await expect(page.getByTestId('desktop-workbench-kpis')).toContainText('1')
  await expect(page.getByText('今日订单数', { exact: true })).toHaveCount(0)
  await expect(page.getByText('模拟数据', { exact: true })).toHaveCount(0)
  const kpiColumns = await page.getByTestId('desktop-workbench-kpis').evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(' ').length)
  expect(kpiColumns).toBe(3)
  await page.screenshot({ path: resolve(screenshots, 'workbench-real-store-1440-light.png'), fullPage: true, animations: 'disabled' })
})
