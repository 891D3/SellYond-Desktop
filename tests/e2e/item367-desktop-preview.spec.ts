import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-367-review-screenshots')
const paths = [
  { name: '商品主数据', route: 'catalog', table: '.catalog-product-table' },
  { name: '供应商主数据', route: 'suppliers', table: '.prototype-supplier-table' },
  { name: '采购单据', route: 'procurement-orders', table: '[data-testid="procurement-orders-table-header"]' },
  { name: '在线商品', route: 'ozon-online-products', table: '.ozon-products-table-header' },
  { name: 'Ozon 订单', route: 'ozon-orders', table: '.ozon-orders-table-header' },
  { name: '关键词分析', route: 'ozon-keywords', table: '#keyword-overview-table-frame table' },
] as const

/** 合成桌面桥避免本预览触碰 API、数据库或真实门店。 */
async function setupDesktop(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
  await page.addInitScript(() => {
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
      if (command === 'config_get_desktop_settings') return { stores: [{ id: 'synthetic-store-367', name: 'Item 367 合成门店', clientId: 'synthetic-client-367', clientSecretMasked: '****367X', environment: 'testing' }], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test', updaterStatus: '合成预览' }
      if (command === 'mcp_get_status') return { enabled: false, bindHost: '127.0.0.1', port: 17890, tokenConfigured: false }
      if (command === 'products_list') return { products: [{ id: 'synthetic-product-367', product_code: 'PD-SYN-367', name: 'Item 367 合成商品', name_zh: null, brand: null, category_id: null, description: null, length_mm: null, width_mm: null, height_mm: null, net_weight_g: null, spec_source: null, status: 'active', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', sku_count: 1, supplier_count: 1, primary_image: null, image_count: 0, variants: [], price_min: '12.99', price_max: '12.99', last_actor_id: null, last_actor_type: 'user', last_actor_name: '桌面用户' }] }
      if (command === 'suppliers_list') return { items: [{ id: 'synthetic-supplier-367', name: 'Item 367 合成供应商', contact: '合成来源', notes: '预览数据', status: 'active', sourcePlatform: '1688', productCount: 1, skuCount: 1 }] }
      if (command === 'procurement_documents_list') return { items: [{ id: 'synthetic-procurement-367', orderNumber: 'SYN-1688-367', supplierName: 'Item 367 合成供应商', currency: 'CNY', totalAmountMinor: 8890, partialRefundSuspected: false, createdAt: '2026-12-25T02:00:00Z', updatedAt: '2026-12-25T02:00:00Z' }] }
      if (command === 'online_products_list') return { items: [{ productId: 'synthetic-online-367', offerId: 'SYN-OFFER-367', name: 'Item 367 合成在线商品', status: 'on_sale', stock: 2, readyToSell: true, imagePath: null, priceMinor: 1299, currency: 'RUB', observedAt: '2026-12-27T08:00:00Z' }] }
      if (command === 'ozon_orders_list') return { items: [{ id: 'synthetic-order-367', postingNumber: 'SYN-POST-367', orderNumber: 'SYN-ORDER-367', rawStatus: 'awaiting_deliver', status: 'awaiting_deliver', amountMinor: 1299, currency: 'RUB', observedAt: '2026-12-27T08:00:00Z' }] }
      if (command.startsWith('keyword_')) return { items: [] }
      return {}
    } } } })
  })
  await page.route('**/api/ozon/keyword-analysis/stores?*', (route) => route.fulfill({ json: { stores: [{ id: 'synthetic-store-367', accountName: 'Item 367 合成门店' }] } }))
  await page.route('**/api/ozon/keyword-analysis/overview?*', (route) => route.fulfill({ json: { store: { id: 'synthetic-store-367', name: 'Item 367 合成门店' }, alert: null, kpis: { watchedSkus: 0, queryCount: 0, buyersSearched: 0, orderedItems: 0, s2oProxy: null }, rows: [], trend: [], optimizationMarkers: [], skuRanking: [] } }))
  await page.route('**/api/ozon/keyword-analysis/batches?*', (route) => route.fulfill({ json: { rows: [], total: 0, page: 1, pageSize: 10 } }))
}

async function firstHeaderStyle(page: Page, table: string) {
  const head = page.locator(`${table} thead th`).first()
  await expect(head).toBeVisible()
  return head.evaluate((element) => {
    const style = getComputedStyle(element)
    return {
      height: element.getBoundingClientRect().height,
      paddingTop: style.paddingTop,
      paddingRight: style.paddingRight,
      paddingBottom: style.paddingBottom,
      paddingLeft: style.paddingLeft,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      lineHeight: style.lineHeight,
      backgroundColor: style.backgroundColor,
      color: style.color,
      textAlign: style.textAlign,
      verticalAlign: style.verticalAlign,
      whiteSpace: style.whiteSpace,
      borderBottomWidth: style.borderBottomWidth,
      borderBottomStyle: style.borderBottomStyle,
      borderBottomColor: style.borderBottomColor,
      borderTopWidth: style.borderTopWidth,
      borderLeftWidth: style.borderLeftWidth,
      borderRightWidth: style.borderRightWidth,
    }
  })
}

test('Item 367 compares the shared header and six page gutters in light and dark desktop previews', async ({ page }) => {
  test.setTimeout(120_000)
  await mkdir(screenshots, { recursive: true })
  await setupDesktop(page)
  const stylesByTheme: Record<string, Record<string, unknown>> = {}
  const guttersByTheme: Record<string, Record<string, number>> = {}
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme })
    if (theme === 'dark') await page.evaluate(() => document.documentElement.classList.add('dark'))
    else await page.evaluate(() => document.documentElement.classList.remove('dark'))
    const cells: string[] = []
    stylesByTheme[theme] = {}
    guttersByTheme[theme] = {}
    for (const item of paths) {
      await page.goto(`/?desktop=1&item367-preview=${theme}-${item.route}#${item.route}`)
      // 路由完整导航会重建 document，因此在每次导航后设置主题类再读取 computed style。
      await page.evaluate((isDark) => document.documentElement.classList.toggle('dark', isDark), theme === 'dark')
      const hasDarkClass = await page.evaluate(() => document.documentElement.classList.contains('dark'))
      expect(hasDarkClass, `${item.name} documentElement dark theme`).toBe(theme === 'dark')
      const table = page.locator(item.table).first()
      await expect(table).toBeVisible({ timeout: 15_000 })
      const style = await firstHeaderStyle(page, item.table)
      stylesByTheme[theme]![item.name] = style
      expect(style.color, `${item.name} 深色主题文字应与背景保持对比`).not.toBe(style.backgroundColor)
      const gutter = await table.evaluate(() => {
        const shell = document.querySelector<HTMLElement>('.page') ?? document.querySelector<HTMLElement>('#app-shell')
        if (!shell) throw new Error('当前预览缺少应用内容壳')
        const style = getComputedStyle(shell)
        return { left: Number.parseFloat(style.paddingLeft), right: Number.parseFloat(style.paddingRight) }
      })
      guttersByTheme[theme]![item.name] = gutter.left
      expect(Math.abs(gutter.left - gutter.right), `${item.name}: equal page gutters`).toBeLessThanOrEqual(1)
      const head = page.locator(`${item.table} thead th`).first()
      cells.push(await head.evaluate((element, title) => {
        const clone = element.cloneNode(true) as HTMLElement
        const style = getComputedStyle(element)
        clone.style.cssText = `display:table-cell;background:${style.backgroundColor};color:${style.color};padding:${style.padding};font:${style.font};line-height:${style.lineHeight};text-align:${style.textAlign};vertical-align:${style.verticalAlign};white-space:${style.whiteSpace};border-bottom:${style.borderBottomWidth} ${style.borderBottomStyle} ${style.borderBottomColor}`
        const board = document.createElement('div')
        board.className = 'item367-comparison-cell'
        board.innerHTML = `<strong>${title}</strong>`
        const table = document.createElement('table')
        table.className = element.closest('table')?.className ?? 'ozon-pages-table'
        const row = table.createTHead()!.insertRow()
        row.append(clone)
        board.append(table)
        return board.outerHTML
      }, item.name))
      const numeric = page.locator(`${item.table} thead th.num`).first()
      if (await numeric.count()) {
        expect(await numeric.evaluate((element) => getComputedStyle(element).textAlign), `${item.name} 数字表头对齐`).toBe('right')
        expect(await numeric.evaluate((element) => getComputedStyle(element).fontVariantNumeric), `${item.name} 数字列字形`).toContain('tabular-nums')
      }
      if (item.route === 'ozon-keywords') {
        const numeric = page.locator('#keyword-overview-table-frame thead th.num').first()
        expect(await numeric.evaluate((element) => getComputedStyle(element).textAlign)).toBe('right')
        expect(await numeric.evaluate((element) => getComputedStyle(element).fontVariantNumeric)).toContain('tabular-nums')
      }
    }
    const values = Object.values(stylesByTheme[theme]!)
    for (const [index, current] of values.slice(1).entries()) expect(current, `${theme} ${paths[index + 1]!.name}`).toEqual(values[0])
    const lefts = Object.values(guttersByTheme[theme]!)
    for (const current of lefts.slice(1)) expect(current).toBeCloseTo(lefts[0]!, 0)
    await page.setContent(`<style>body{margin:0;background:#f7f7f7;font:14px sans-serif}.board{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;padding:20px}.item367-comparison-cell{min-width:0;border:1px solid #d0d0d0;border-radius:8px;background:white;padding:12px}.item367-comparison-cell strong{display:block;margin-bottom:8px}.item367-comparison-cell table{width:100%;border-collapse:collapse}</style><div class="board">${cells.join('')}</div>`)
    await page.screenshot({ path: resolve(screenshots, `six-page-comparison-1440-${theme}.png`), fullPage: true, animations: 'disabled' })
  }
  expect(stylesByTheme.dark!['商品主数据']!.backgroundColor).not.toBe(stylesByTheme.light!['商品主数据']!.backgroundColor)
  await writeFile(resolve(screenshots, 'header-style-comparison.json'), JSON.stringify({ reference: 'SellYond_V2.0_UI设计规范与标杆页面模板.html .sy-table thead th', stylesByTheme, guttersByTheme }, null, 2) + '\n')
  await page.goto('/?desktop=1&item367-preview=keyword-empty#ozon-keywords')
  await expect(page.locator('#keyword-overview-table-frame .ozon-keywords-empty-cell')).toHaveText('暂无数据')
  await expect(page.locator('#keyword-ranking-table-frame .ozon-keywords-empty-cell')).toHaveText('暂无 SKU 排名数据。')
  const emptyCell = await page.locator('#keyword-overview-table-frame .ozon-keywords-empty-cell').evaluate((element) => ({ padding: getComputedStyle(element).padding, top: element.getBoundingClientRect().top, bottom: element.getBoundingClientRect().bottom, headerBottom: element.closest('table')!.querySelector('thead')!.getBoundingClientRect().bottom }))
  expect(emptyCell.padding).toBe('40px 16px')
  expect(emptyCell.top).toBeGreaterThanOrEqual(emptyCell.headerBottom)
  await page.screenshot({ path: resolve(screenshots, 'keyword-empty-state-1440-light.png'), fullPage: true, animations: 'disabled' })
})
