import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-373-review-screenshots')

/** 合成桌面 IPC 只返回本测试所需内容；静态预览不访问服务端或数据库。 */
async function setupDesktop(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
  await page.addInitScript(() => {
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
      if (command === 'config_get_desktop_settings') return { stores: [
        { id: 'synthetic-prod-373', name: 'Item 373 合成正式门店', clientId: '****3731', clientSecretMasked: '****3732', environment: 'production' },
        { id: 'synthetic-test-373', name: 'Item 373 合成测试门店', clientId: '****3733', clientSecretMasked: '****3734', environment: 'testing' },
      ], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test', updaterStatus: '合成预览' }
      if (command === 'mcp_get_status') return { enabled: false, bindHost: '127.0.0.1', port: 17890, tokenConfigured: false }
      if (command === 'products_list') return { products: [{ id: 'synthetic-product-373', product_code: 'PD-SYN-373', name: 'Item 373 合成商品', name_zh: null, brand: null, category_id: null, description: null, length_mm: null, width_mm: null, height_mm: null, net_weight_g: null, spec_source: null, status: 'active', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', sku_count: 1, supplier_count: 1, primary_image: null, image_count: 0, variants: [], price_min: '12.99', price_max: '12.99', last_actor_id: null, last_actor_type: 'user', last_actor_name: '桌面用户' }] }
      if (command === 'suppliers_list') return { items: [{ id: 'synthetic-supplier-373', name: 'Item 373 合成供应商', contact: '合成来源', notes: '预览数据', status: 'active', sourcePlatform: '1688', productCount: 1, skuCount: 1 }] }
      if (command === 'procurement_documents_list' || command === 'online_products_list' || command === 'ozon_orders_list' || command === 'sku_mappings_list') return { items: [] }
      return {}
    } } } })
  })
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme })
  await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), theme === 'dark')
}

test('Item 373 asserts all nine desktop CSS values in light and dark previews', async ({ page }) => {
  test.setTimeout(120_000)
  await mkdir(screenshots, { recursive: true })
  await setupDesktop(page)
  const computedStyles: Record<string, Record<string, unknown>> = {}

  for (const theme of ['light', 'dark'] as const) {
    await page.goto('/?desktop=1#catalog')
    await setTheme(page, theme)
    const productTable = page.locator('.catalog-product-table')
    await expect(productTable).toBeVisible()
    const header = productTable.locator('thead tr')
    const headerBorder = await header.evaluate((element) => getComputedStyle(element).borderBottomColor)
    expect(headerBorder, `${theme} table header border`).toBe(theme === 'dark' ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.1)')
    const productCell = productTable.locator('tbody td').first()
    const productBorder = await productCell.evaluate((element) => getComputedStyle(element).borderBottomColor)
    expect(productBorder, `${theme} product row border`).toBe(theme === 'dark' ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.06)')
    await productTable.locator('tbody tr').first().hover()
    const productHover = await productCell.evaluate((element) => getComputedStyle(element).backgroundColor)
    const expectedProductHover = await productCell.evaluate((element, dark) => {
      const probe = document.createElement('span')
      probe.style.backgroundColor = dark ? 'color-mix(in srgb, var(--card), var(--color-white) 3%)' : 'color-mix(in srgb, var(--card), var(--color-black) 1.5%)'
      element.append(probe)
      const value = getComputedStyle(probe).backgroundColor
      probe.remove()
      return value
    }, theme === 'dark')
    expect(productHover, `${theme} product hover`).toBe(expectedProductHover)
    computedStyles[theme] = { theadBorder: headerBorder, productTbodyBorder: productBorder, productHover }
    await page.screenshot({ path: resolve(screenshots, `product-hover-1440-${theme}.png`), fullPage: true, animations: 'disabled' })

    await page.goto('/?desktop=1#suppliers')
    await setTheme(page, theme)
    const supplierFrame = page.locator('.prototype-supplier-table-frame')
    await expect(supplierFrame).toBeVisible()
    const supplierRadius = await supplierFrame.evaluate((element) => getComputedStyle(element).borderTopLeftRadius)
    expect(supplierRadius, `${theme} supplier table frame radius`).toBe('10px')
    computedStyles[theme]!.supplierTableFrameRadius = supplierRadius
    await page.screenshot({ path: resolve(screenshots, `supplier-frame-1440-${theme}.png`), fullPage: true, animations: 'disabled' })

    await page.goto('/?desktop=1#desktop-settings')
    await setTheme(page, theme)
    const card = page.locator('.desktop-settings [data-slot="card"]').first()
    await expect(card).toBeVisible()
    const cardRadius = await card.evaluate((element) => getComputedStyle(element).borderTopLeftRadius)
    expect(cardRadius, `${theme} card radius`).toBe('12px')
    const globalBadge = page.locator('.desktop-settings-heading [data-slot="badge"]')
    const globalBadgeStyle = await globalBadge.evaluate((element) => {
      const style = getComputedStyle(element)
      return { height: style.height, paddingLeft: style.paddingLeft, paddingRight: style.paddingRight, fontSize: style.fontSize, radius: style.borderTopLeftRadius }
    })
    expect(globalBadgeStyle, `${theme} shared Badge defaults`).toEqual({ height: '20px', paddingLeft: '7px', paddingRight: '7px', fontSize: '11px', radius: '5px' })
    const environmentBadges = page.locator('.desktop-settings-store .desktop-settings-environment-badge')
    await expect(environmentBadges).toHaveCount(2)
    const badge = environmentBadges.first()
    const badgeStyle = await badge.evaluate((element) => {
      const style = getComputedStyle(element)
      return { height: style.height, paddingLeft: style.paddingLeft, paddingRight: style.paddingRight, fontSize: style.fontSize, radius: style.borderTopLeftRadius, background: style.backgroundColor, color: style.color }
    })
    expect(badgeStyle).toMatchObject({ height: '20px', paddingLeft: '7px', paddingRight: '7px', fontSize: '11px', radius: '5px' })
    expect(badgeStyle.background, `${theme} production environment badge keeps scheme C success background`).not.toBe('rgba(0, 0, 0, 0)')
    expect(await environmentBadges.nth(1).evaluate((element) => getComputedStyle(element).backgroundColor), `${theme} testing environment badge keeps warning color`).not.toBe(badgeStyle.background)
    computedStyles[theme]!.cardRadius = cardRadius
    computedStyles[theme]!.globalBadge = globalBadgeStyle
    computedStyles[theme]!.environmentBadge = badgeStyle
    await page.screenshot({ path: resolve(screenshots, `card-badge-1440-${theme}.png`), fullPage: true, animations: 'disabled' })

    await page.getByRole('button', { name: '添加门店' }).click()
    const dialog = page.locator('[data-slot="dialog-popup"]')
    await expect(dialog).toBeVisible()
    const dialogRadius = await dialog.evaluate((element) => getComputedStyle(element).borderTopLeftRadius)
    expect(dialogRadius, `${theme} dialog radius`).toBe('14px')
    computedStyles[theme]!.dialogRadius = dialogRadius
    await page.screenshot({ path: resolve(screenshots, `dialog-1440-${theme}.png`), fullPage: true, animations: 'disabled' })
    await page.getByRole('button', { name: '取消' }).click()

    const topbar = page.locator('.topbar')
    const navItem = page.locator('.nav-link').first()
    const topbarStyle = await topbar.evaluate((element) => ({ left: getComputedStyle(element).paddingLeft, right: getComputedStyle(element).paddingRight }))
    const navHeight = await navItem.evaluate((element) => getComputedStyle(element).height)
    expect(topbarStyle, `${theme} desktop topbar horizontal padding`).toEqual({ left: '16px', right: '16px' })
    expect(navHeight, `${theme} sidebar menu item height`).toBe('34px')
    computedStyles[theme]!.topbarPadding = topbarStyle
    computedStyles[theme]!.sidebarMenuItemHeight = navHeight
    await page.screenshot({ path: resolve(screenshots, `shell-topbar-sidebar-1440-${theme}.png`), fullPage: true, animations: 'disabled' })
  }
  await writeFile(resolve(screenshots, 'computed-style-values.json'), `${JSON.stringify({ viewport: '1440x900', themes: computedStyles }, null, 2)}\n`)
})
