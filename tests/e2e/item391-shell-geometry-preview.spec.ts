import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-391-review-screenshots')

/** 通过桌面预览入口加载外壳，避免依赖认证、API 和数据库。 */
async function setupDesktop(page: import('@playwright/test').Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript(() => {
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
      if (command === 'config_get_desktop_settings') return { stores: [], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test', updaterStatus: '尚未检查更新' }
      if (command === 'mcp_get_status') return { enabled: false, bindHost: '127.0.0.1', port: 17890, tokenConfigured: false }
      if (command === 'products_list') return { products: [] }
      if (command === 'master_data_skus' || command === 'suppliers_list' || command === 'procurement_documents_list' || command === 'ozon_orders_list' || command === 'online_products_list' || command === 'sku_mappings_list' || command === 'keyword_translation_view') return { items: [] }
      if (command === 'ozon_order_status_counts') return { total: 0 }
      return {}
    } } } })
  })
}

test('Item 391 shell geometry matches the desktop reference in light and dark previews', async ({ page }) => {
  await mkdir(screenshots, { recursive: true })
  await setupDesktop(page)

  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme })
    await page.goto('/?desktop=1#workbench')
    await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), theme === 'dark')
    await expect(page.locator('.topbar')).toBeVisible()

    // 依次经应用的 hash 导航打开两个额外页签，保留工作台并展示多个可关闭标签。
    await page.evaluate(() => { window.location.hash = 'catalog' })
    await expect(page.getByRole('heading', { name: '商品主数据', exact: true }).first()).toBeVisible()
    await page.evaluate(() => { window.location.hash = 'suppliers' })
    await expect(page.getByRole('heading', { name: '供应商主数据', exact: true }).first()).toBeVisible()

    const businessPages = ['catalog', 'suppliers', 'channels', 'procurement-orders', 'ozon-online-products', 'ozon-orders', 'ozon-keywords'] as const
    const pageContentGeometry: Array<{ route: typeof businessPages[number]; panelTop: number; panelLeft: number; pagePaddingTop: number; pagePaddingLeft: number }> = []
    for (const route of businessPages) {
      await page.evaluate((nextRoute) => { window.location.hash = nextRoute }, route)
      await expect(page.locator('.page-tabs-list [data-slot="tabs-tab"][aria-selected="true"]')).toHaveAttribute('title', route === 'catalog' ? '商品主数据' : route === 'suppliers' ? '供应商主数据' : route === 'channels' ? '桌面设置' : route === 'procurement-orders' ? '采购单据' : route === 'ozon-online-products' ? '在线商品' : route === 'ozon-orders' ? '订单管理' : '关键词分析')
      const geometry = await page.locator('.page-tab-panel:not([hidden])').evaluate((panel) => {
        const rect = panel.getBoundingClientRect()
        const style = getComputedStyle(panel.closest('.page')!)
        return { panelTop: rect.top, panelLeft: rect.left, pagePaddingTop: Number.parseFloat(style.paddingTop), pagePaddingLeft: Number.parseFloat(style.paddingLeft) }
      })
      pageContentGeometry.push({ route, ...geometry })
    }
    await page.evaluate(() => { window.location.hash = 'suppliers' })
    await expect(page.locator('.page-tabs-list [data-slot="tabs-tab"][aria-selected="true"]')).toHaveAttribute('title', '供应商主数据')

    const measurements = await page.evaluate(() => {
      const box = (selector: string) => {
        const element = document.querySelector<HTMLElement>(selector)
        if (!element) throw new Error(`找不到外壳几何元素：${selector}`)
        const rect = element.getBoundingClientRect()
        return { top: rect.top, bottom: rect.bottom, height: rect.height, left: rect.left, right: rect.right, width: rect.width }
      }
      const topbar = box('.topbar')
      const strip = box('.page-tabs-list')
      const mainArea = box('.main-column')
      const activeTab = box('.page-tabs-list [data-slot="tabs-tab"][aria-selected="true"]')
      const closeButton = box('.page-tabs-list .page-tab-item.is-closable .page-tab-close')
      const stripElement = document.querySelector<HTMLElement>('.page-tabs-list')!
      const activeElement = document.querySelector<HTMLElement>('.page-tabs-list [data-slot="tabs-tab"][aria-selected="true"]')!
      const closeElement = document.querySelector<HTMLElement>('.page-tabs-list .page-tab-item.is-closable .page-tab-close')!
      const closeTab = closeElement.closest<HTMLElement>('.page-tab-item')?.querySelector<HTMLElement>('[data-slot="tabs-tab"]')
      if (!closeTab) throw new Error('找不到关闭按钮所属页签文字')
      const text = closeTab.firstElementChild?.getBoundingClientRect() ?? closeTab.getBoundingClientRect()
      const stripStyle = getComputedStyle(stripElement)
      const activeStyle = getComputedStyle(activeElement)
      return {
        topbar,
        strip,
        mainArea,
        activeTab,
        closeButton,
        labelCenterY: text.top + text.height / 2,
        closeCenterY: closeButton.top + closeButton.height / 2,
        activeBorderBottom: activeStyle.borderBottomWidth,
        stripBorderBottom: stripStyle.borderBottomWidth,
        stripPaddingLeft: stripStyle.paddingLeft,
        stripOverflowY: stripStyle.overflowY,
        visibleTabs: document.querySelectorAll('.page-tabs-list [data-slot="tabs-tab"]').length,
        contentFirstRowTop: document.querySelector<HTMLElement>('.page-tab-panel:not([hidden])')?.getBoundingClientRect().top ?? null,
      }
    })
    console.info(`Item 391 ${theme} desktop geometry: ${JSON.stringify({ ...measurements, pageContentGeometry })}`)

    expect(measurements.visibleTabs, `${theme}: multiple page tabs`).toBeGreaterThanOrEqual(3)
    expect(measurements.topbar.height, `${theme}: topbar height`).toBe(56)
    expect(measurements.strip.height, `${theme}: workspace strip height`).toBe(36)
    expect(Math.abs(measurements.strip.top - measurements.topbar.bottom), `${theme}: tabs bar meets topbar`).toBeLessThanOrEqual(1)
    expect(Math.abs(measurements.strip.left - measurements.mainArea.left), `${theme}: tabs bar starts at main area edge`).toBeLessThanOrEqual(1)
    expect(Math.abs(measurements.strip.width - measurements.mainArea.width), `${theme}: tabs bar spans main area`).toBeLessThanOrEqual(1)
    expect(measurements.stripBorderBottom, `${theme}: full-width divider`).toBe('1px')
    expect(measurements.stripPaddingLeft, `${theme}: tab inner gutter`).toBe('20px')
    expect(measurements.activeTab.height, `${theme}: active tab height`).toBe(32)
    expect(measurements.closeButton.height, `${theme}: close button height`).toBe(14)
    expect(Math.abs(measurements.closeCenterY - measurements.labelCenterY), `${theme}: close center aligns with tab label`).toBeLessThanOrEqual(2)
    expect(Math.abs(measurements.activeTab.bottom - measurements.strip.bottom), `${theme}: active underline meets strip bottom`).toBeLessThanOrEqual(1)
    expect(measurements.contentFirstRowTop, `${theme}: page content follows the tab strip`).not.toBeNull()
    for (const geometry of pageContentGeometry) {
      expect(geometry.pagePaddingTop, `${theme} ${geometry.route}: 16px top page gutter`).toBe(16)
      expect(geometry.pagePaddingLeft, `${theme} ${geometry.route}: 20px horizontal page gutter`).toBe(20)
      expect(geometry.panelTop, `${theme} ${geometry.route}: first content row top remains fixed`).toBe(116)
      expect(geometry.panelLeft, `${theme} ${geometry.route}: first content row keeps 20px horizontal gutter`).toBe(measurements.mainArea.left + 20)
    }

    await page.screenshot({ path: resolve(screenshots, `shell-geometry-1440-${theme}.png`), fullPage: true, animations: 'disabled' })
  }
})
