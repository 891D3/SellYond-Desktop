import { readdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const previewPath = '/previews/item410-keywords/'
async function expectTabsGap(page: Page) {
  const gap = await page.evaluate(() => { const tabs = document.querySelector<HTMLElement>('.page-tabs-list')!; const scroll = document.querySelector<HTMLElement>('.page-content-scroll')!; scroll.scrollTop = 0; const panel = scroll.querySelector<HTMLElement>(':scope > .page-tab-panel:not([hidden])')!; const firstContent = panel.firstElementChild as HTMLElement | null; if (!firstContent) throw new Error('当前页面没有首内容节点'); return firstContent.getBoundingClientRect().top - tabs.getBoundingClientRect().bottom })
  expect(gap).toBeCloseTo(16, 0)
  return gap
}
async function openPreview(page: Page, query = '') {
  await page.goto(`${previewPath}${query}`)
  await expect(page.locator('#keyword-overview-table-frame [data-slot="table-scroll"] table')).toBeVisible()
}
async function openView(page: Page, view: string) {
  await page.getByTestId(`keyword-view-${view}`).click()
}


test('root and subpath preview routes serve the nested entry and static assets without root asset references', async ({ page, request }) => {
  const root = await request.get('/')
  expect(root.ok()).toBe(true)
  const rootHtml = await root.text()
  expect(rootHtml).toContain(`${previewPath}assets/`)
  const route = await request.get(previewPath.slice(0, -1), { maxRedirects: 0 })
  expect(route.status()).toBe(302)
  expect(route.headers().location).toBe(previewPath)
  const pageResponse = await request.get(previewPath)
  expect(pageResponse.ok()).toBe(true)
  const asset = await request.get(`${previewPath}sellyond-globe-arrow.png`)
  expect(asset.ok()).toBe(true)
  const assetNames = await readdir(resolve(process.cwd(), 'apps/web/dist-item410-keywords-preview/assets'))
  const bundleText = (await Promise.all(assetNames.filter((name) => /\.(js|css)$/.test(name)).map((name) => readFile(resolve(process.cwd(), 'apps/web/dist-item410-keywords-preview/assets', name), 'utf8')))).join('\n')
  const rootAssetRefs = bundleText.match(/(?<!\/previews\/item410-keywords)\/(?:sellyond-[\w.-]+|brand-mark\.svg|favicon\.svg|icons\.svg)/g) ?? []
  expect(rootAssetRefs).toHaveLength(0)
  await openPreview(page)
  await expect(page.locator('#app-shell').first()).toBeVisible()
})

test('nine keyword tables use one shared frame with the expected pagination and frozen SKU columns', async ({ page }) => {
  await openPreview(page)
  const emptyGap = await expectTabsGap(page)
  expect(emptyGap).toBeCloseTo(16, 0)
  const overview = page.locator('#keyword-overview-table-frame')
  await expect(overview.locator('[data-slot="table-scroll"]')).toHaveCount(1)
  await expect(overview.locator('table thead th')).toHaveCount(6)
  await expect(overview).toHaveAttribute('data-show-pagination', 'true')
  await expect(overview.locator('table thead th').first()).toHaveAttribute('data-frozen-first', 'true')
  await expect(overview.locator('[data-slot="pagination-bar"]')).toBeVisible()

  await page.getByRole('button', { name: '查看归因' }).first().click()
  await expect(page.locator('#keyword-attribution-table-frame table thead th')).toHaveCount(7)
  const attribution = page.locator('#keyword-attribution-table-frame')
  await expect(attribution).toHaveAttribute('data-show-pagination', 'false')
  await expect(attribution.locator('[data-slot="table-footer"]')).toBeHidden()
  await expect(attribution.locator('[data-slot="table-footer"]')).toHaveCSS('border-top-width', '0px')
  await expect(attribution.locator('[data-slot="pagination-bar"]')).toHaveCount(0)
  await expect(attribution.locator('[data-slot="hscroll-proxy"]')).toHaveCount(1)
  expect(await attribution.evaluate((frame) => !frame.querySelector('[data-slot="table-footer"]')!.contains(frame.querySelector('[data-slot="hscroll-proxy"]')!))).toBe(true)

  await openView(page, 'keyword')
  await page.getByRole('textbox', { name: '关键词轨迹查询' }).fill('кухонная полка')
  await expect(page.locator('#keyword-trajectory-table-frame table thead th')).toHaveCount(4)
  await expect(page.locator('#keyword-trajectory-table-frame table thead th').first()).toHaveAttribute('data-frozen-first', 'true')
  await expect(page.locator('#keyword-trajectory-table-frame')).toHaveAttribute('data-show-pagination', 'false')
  await expect(page.locator('[id^="keyword-serp-table-frame-"] table thead th')).toHaveCount(2)
  await expect(page.locator('[id^="keyword-serp-table-frame-"]')).toHaveAttribute('data-show-pagination', 'false')
  await expect(page.locator('[id^="keyword-serp-table-frame-"] [data-slot="pagination-bar"]')).toContainText('Top 10')

  await openView(page, 'batches')
  await expect(page.locator('#keyword-batches-table-frame table thead th')).toHaveCount(5)
  await expect(page.locator('#keyword-batches-table-frame')).toHaveAttribute('data-show-pagination', 'true')
  await expect(page.locator('#keyword-batches-table-frame table thead th').first()).toHaveAttribute('data-frozen-first', 'true')

  await openView(page, 'ops')
  await expect(page.locator('#keyword-ops-runs-table-frame table thead th')).toHaveCount(9)
  await expect(page.locator('#keyword-ops-jobs-table-frame table thead th')).toHaveCount(5)
  await expect(page.locator('#keyword-ops-tokens-table-frame table thead th')).toHaveCount(5)
  await expect(page.locator('#keyword-ops-runs-table-frame')).toHaveAttribute('data-show-pagination', 'true')
  await expect(page.locator('#keyword-ops-jobs-table-frame')).toHaveAttribute('data-show-pagination', 'true')
  await expect(page.locator('#keyword-ops-tokens-table-frame')).toHaveAttribute('data-show-pagination', 'false')
})

test('empty tables hide their proxy and real AppShell navigation preserves table layout', async ({ page }) => {
  await openPreview(page, '?empty=1')
  await expect(page.locator('#keyword-overview-table-frame .ozon-keywords-empty-cell')).toContainText('暂无数据')
  await expect(page.locator('#keyword-overview-table-frame [data-slot="hscroll-proxy"]')).toHaveAttribute('data-overflow', 'false')
  await expect(page.locator('#keyword-ranking-table-frame [data-slot="hscroll-proxy"]')).toHaveCSS('height', '0px')
  const active = page.locator('#keyword-overview-table-frame')
  const before = await active.boundingBox()
  await page.getByRole('link', { name: '工作台', exact: true }).click()
  await expect(page.locator('#main')).toContainText('工作台')
  await page.getByRole('link', { name: '关键词分析' }).click()
  await expect(active).toBeVisible()
  const after = await active.boundingBox()
  expect(before?.width).toBeGreaterThan(0)
  expect(after?.width).toBeCloseTo(before?.width ?? 0, 0)
})

test('desktop width and theme matrix keeps table edges and semantic alignment together', async ({ page }) => {
  for (const theme of ['light', 'dark']) {
    for (const width of [1280, 1440, 2200, 2560]) {
      await page.setViewportSize({ width, height: 1000 })
      await openPreview(page, `?theme=${theme}`)
      const measuredGap = await expectTabsGap(page)
      expect(measuredGap).toBeCloseTo(16, 0)
      const frame = page.locator('#keyword-overview-table-frame')
      const geometry = await frame.evaluate((root) => {
        const viewport = root.querySelector<HTMLElement>('[data-slot="table-scroll"]')!
        const table = root.querySelector('table')!
        const headers = [...table.querySelectorAll('thead th')]
        const cells = [...table.querySelectorAll('tbody tr:first-child td')]
        const numbers = [headers[3]!, cells[0]!.parentElement!.children[3] as HTMLElement]
        return {
          frame: root.getBoundingClientRect().toJSON(), scroll: viewport.getBoundingClientRect().toJSON(), table: table.getBoundingClientRect().toJSON(),
          lastHeader: headers.at(-1)!.getBoundingClientRect().toJSON(), frozenWidth: headers[0]!.getBoundingClientRect().width,
          textAlign: [getComputedStyle(headers[0]!).textAlign, getComputedStyle(numbers[0]!).textAlign, getComputedStyle(numbers[1]!).textAlign],
          firstLeft: headers[0]!.getBoundingClientRect().left, firstRight: headers[0]!.getBoundingClientRect().right, secondLeft: headers[1]!.getBoundingClientRect().left, scrollLeft: viewport.getBoundingClientRect().left,
          theme: document.documentElement.classList.contains('dark'),
        }
      })
      expect(geometry.theme).toBe(theme === 'dark')
      expect(geometry.frozenWidth).toBeCloseTo(160, 0)
      expect(geometry.firstLeft).toBeCloseTo(geometry.scrollLeft, 0)
      expect(geometry.secondLeft - geometry.firstRight).toBeGreaterThanOrEqual(-1)
      expect(geometry.textAlign).toEqual(['left', 'right', 'right'])
      expect(Math.abs(geometry.table.right - geometry.lastHeader.right)).toBeLessThan(2)
      expect(geometry.frame.right).toBeGreaterThanOrEqual(geometry.scroll.right - 1)
      expect(geometry.frame.width).toBeGreaterThan(400)
      if (width >= 1440) expect(geometry.table.width).toBeLessThanOrEqual(geometry.scroll.width + 1)
      if ((width === 1280 && theme === 'light') || (width === 1440 && theme === 'light') || (width === 2200 && theme === 'dark')) {
        await page.screenshot({ path: `test-results/keywords-${width}-${theme}.png`, fullPage: true })
      }
    }
  }
})

test('combined vertical and horizontal scrolling leaves the sticky header hit-testable above body cells', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await openPreview(page)
  const result = await page.locator('#keyword-overview-table-frame').evaluate(async (root) => {
    const outer = document.querySelector<HTMLElement>('.page-content-scroll')!
    const scroll = root.querySelector<HTMLElement>('[data-slot="table-scroll"]')!
    outer.scrollTop = 240
    scroll.scrollLeft = 120
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const header = root.querySelector<HTMLElement>('thead th')!
    const body = root.querySelector<HTMLElement>('tbody td')!
    const rect = header.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.left + Math.min(24, rect.width / 2), rect.top + rect.height / 2)
    return {
      scrollTop: outer.scrollTop, scrollLeft: scroll.scrollLeft,
      headerPosition: getComputedStyle(header).position,
      headerZ: Number(getComputedStyle(header).zIndex), bodyZ: Number(getComputedStyle(body).zIndex),
      hit: hit?.closest('th') === header,
      headerRect: rect.toJSON(), frameRect: root.getBoundingClientRect().toJSON(),
    }
  })
  expect(result.scrollTop).toBe(240)
  expect(result.scrollLeft).toBeGreaterThanOrEqual(120)
  expect(result.headerPosition).toBe('sticky')
  expect(result.headerZ).toBeGreaterThan(result.bodyZ)
  expect(result.hit).toBe(true)
  expect(result.headerRect.top).toBeGreaterThanOrEqual(result.frameRect.top)
  const divider = await page.locator('#keyword-overview-table-frame thead th').first().evaluate((cell) => { const style = getComputedStyle(cell, '::after'); return { width: style.width, background: style.backgroundColor, border: getComputedStyle(cell.closest('[data-slot="table-frame"]')!).borderTopColor, scrolled: cell.closest('[data-x-scrolled]')?.getAttribute('data-x-scrolled') } })
  expect(divider.scrolled).toBe('true')
  expect(divider.width).toBe('1px')
  expect(divider.background).toBe(divider.border)
  await page.getByTestId('keyword-view-attribution').click()
  await expect(page.locator('#keyword-attribution-table-frame')).toBeVisible()
  await page.getByTestId('keyword-view-overview').click()
  await expect(page.locator('#keyword-overview-table-frame')).toBeVisible()
  await expect.poll(() => page.locator('#keyword-overview-table-frame [data-slot="table-scroll"]').evaluate((node) => (node as HTMLElement).scrollLeft)).toBeGreaterThanOrEqual(120)
})


test('no-match keyword input returns zero rows and hides its horizontal proxy', async ({ page }) => {
  await openPreview(page)
  await page.getByRole('textbox', { name: '筛选俄语关键词' }).fill('NO_MATCH_SYNTHETIC_410')
  await expect(page.locator('#keyword-overview-table-frame .ozon-keywords-empty-cell')).toContainText('暂无数据')
  const proxy = page.locator('#keyword-overview-table-frame [data-slot="hscroll-proxy"]')
  await expect(proxy).toHaveAttribute('data-overflow', 'false')
  await expect(proxy).toHaveCSS('height', '0px')
})

test('real AppShell error routes show one readable alert on each of six pages', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  const routes = [
    ['ozon-orders', '订单管理'],
    ['suppliers', '供应商主数据'],
    ['catalog', '商品主数据'],
    ['procurement-orders', '采购单据'],
    ['ozon-keywords', '关键词分析'],
    ['ozon-online-products', '在线商品'],
  ] as const
  for (const [route, label] of routes) {
    await page.goto(`${previewPath}?error=1&page=${route}`)
    await expect(page.locator('#app-shell')).toBeVisible()
    await expect(page.locator('#main')).toBeVisible()
    await expect(page.getByRole('alert').first()).toBeVisible()
    const text = await page.locator('body').innerText()
    expect(text).not.toContain('desktop_upstream_error')
    expect(text).not.toContain('RAW_BACKEND_SENTINEL_410')
    const alert = page.getByRole('alert').first()
    const alertText = await alert.innerText()
    const alertTexts = await page.getByRole('alert').allInnerTexts()
    expect(alertTexts, `${route} should render one complete alert`).toHaveLength(1)
    await expect(alert).toHaveCSS('border-top-width', '1px')
    expect(Number.parseFloat(await alert.evaluate((node) => getComputedStyle(node).borderTopLeftRadius))).toBeGreaterThan(0)
    expect(await alert.evaluate((node) => getComputedStyle(node).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)')
    await expect(alert.locator('button').first()).toBeVisible()
    if (text.includes('操作暂时未完成')) {
      expect(alertText).toContain('操作暂时未完成')
      expect(text.split('操作暂时未完成').length - 1).toBe(1)
    }
    await page.screenshot({ path: `test-results/item410-${route}-error-light.png`, fullPage: true, animations: 'disabled' })
  }
})

test('six real AppShell pages expose normal, empty and error fixtures with 16px first-control spacing', async ({ page }) => {
  const routes = [
    ['ozon-online-products', '在线商品'],
    ['ozon-orders', '订单管理'],
    ['ozon-keywords', '关键词分析'],
    ['catalog', '商品主数据'],
    ['procurement-orders', '采购单据'],
    ['suppliers', '供应商主数据'],
  ] as const
  const normalMarkers = ['合成在线商品', 'PREVIEW-POST-001', 'кухонная полка 1', '合成主数据商品', 'PREVIEW-1688-001', '合成供应商']
  const measurements: Array<{ route: string; state: 'normal' | 'empty' | 'error'; gap: number }> = []
  for (const [index, [route, label]] of routes.entries()) {
    await page.goto(`${previewPath}?page=${route}&fixture=normal`)
    await expect(page.locator('#app-shell')).toBeVisible()
    await expect(page.locator('[data-testid=breadcrumb]')).toContainText(label)
    await expect(page.getByText(normalMarkers[index]!, { exact: false }).first()).toBeVisible()
    const normalGap = await expectTabsGap(page)
    expect(normalGap, `${route} normal`).toBeCloseTo(16, 0)
    measurements.push({ route, state: 'normal', gap: normalGap })

    await page.goto(`${previewPath}?page=${route}&fixture=empty`)
    await expect(page.locator('[data-testid=breadcrumb]')).toContainText(label)
    await expect.poll(() => page.locator('#main').innerText()).not.toContain(normalMarkers[index]!)
    const emptyGap = await expectTabsGap(page)
    expect(emptyGap, `${route} empty`).toBeCloseTo(16, 0)
    measurements.push({ route, state: 'empty', gap: emptyGap })

    await page.goto(`${previewPath}?error=1&page=${route}`)
    await expect(page.locator('[data-testid=breadcrumb]')).toContainText(label)
    await expect(page.getByRole('alert')).toHaveCount(1)
    const errorGap = await expectTabsGap(page)
    expect(errorGap, `${route} error`).toBeCloseTo(16, 0)
    measurements.push({ route, state: 'error', gap: errorGap })
  }
  console.log(`SIX_PAGE_CONTENT_GAP_MATRIX ${JSON.stringify(measurements)}`)
})

test('six visible AppShell TableFrame headers pin to scrollport top at vertical scrollTop 400', async ({ page }) => {
  const routes = ['ozon-online-products', 'ozon-orders', 'ozon-keywords', 'catalog', 'procurement-orders', 'suppliers']
  const measurements: Array<{ route: string; scrollTop: number; topDelta: number; bodyLeak: boolean }> = []
  for (const route of routes) {
    await page.goto(`${previewPath}?page=${route}&rows=63&fixture=normal`)
    if (route === 'ozon-keywords') await page.getByTestId('keyword-view-batches').click()
    const outer = page.locator('.page-content-scroll')
    const frame = page.locator('.page-content-scroll > .page-tab-panel:not([hidden]) [data-slot="table-frame"]').first()
    await expect(frame).toBeVisible()
    await outer.evaluate((node) => { (node as HTMLElement).scrollTop = 400 })
    await expect.poll(() => outer.evaluate((node) => (node as HTMLElement).scrollTop)).toBe(400)
    const measured = await frame.evaluate((element) => {
      const port = document.querySelector<HTMLElement>('.page-content-scroll')!
      const header = element.querySelector<HTMLElement>('thead th')!
      const portBox = port.getBoundingClientRect()
      const headBox = header.getBoundingClientRect()
      const hit = document.elementFromPoint(headBox.left + Math.min(20, headBox.width / 2), portBox.top + 1)
      return { topDelta: headBox.top - portBox.top, bodyLeak: hit?.closest('tbody') !== null }
    })
    measurements.push({ route, scrollTop: await outer.evaluate((node) => (node as HTMLElement).scrollTop), ...measured })
    expect(measured.topDelta, `${route} thead top`).toBeCloseTo(0, 0)
    expect(measured.bodyLeak, `${route} tbody leaked above the header`).toBe(false)
  }
  console.log(`SIX_PAGE_STICKY_TOP_MATRIX ${JSON.stringify(measurements)}`)
})

test('six-page unified AppShell Toast appears above the shell without changing list layout and auto-dismisses', async ({ page }) => {
  const routes = ['ozon-online-products', 'ozon-orders', 'ozon-keywords', 'catalog', 'procurement-orders', 'suppliers']
  let finalToastShownAt = 0
  for (const route of routes) {
    await page.goto(`${previewPath}?page=${route}&rows=63&toast-fixture=1`)
    const frame = page.locator('.page-content-scroll > .page-tab-panel:not([hidden]) [data-slot="table-frame"]').first()
    await expect(frame).toBeVisible()
    const before = await page.evaluate(() => ({ scrollHeight: document.querySelector<HTMLElement>('.page-content-scroll')!.scrollHeight, frameTop: document.querySelector<HTMLElement>('.page-content-scroll > .page-tab-panel:not([hidden]) [data-slot="table-frame"]')!.getBoundingClientRect().top }))
    const viewport = page.locator('[data-slot="toast-viewport"]')
    await expect(viewport).toHaveCount(1)
    await expect(viewport.locator('[data-slot="toast-title"]')).toHaveText('预览操作已完成')
    await expect(viewport).toHaveCSS('top', '18px')
    await expect(viewport).toHaveCSS('z-index', '300')
    await expect(viewport).toHaveCSS('width', '380px')
    if (route === 'suppliers') finalToastShownAt = Date.now()
    const after = await page.evaluate(() => ({ scrollHeight: document.querySelector<HTMLElement>('.page-content-scroll')!.scrollHeight, frameTop: document.querySelector<HTMLElement>('.page-content-scroll > .page-tab-panel:not([hidden]) [data-slot="table-frame"]')!.getBoundingClientRect().top }))
    expect(after).toEqual(before)
  }
  await expect(page.locator('[data-slot="toast-viewport"] [data-slot="toast-title"]')).toBeHidden({ timeout: 5000 })
  expect(Date.now() - finalToastShownAt).toBeGreaterThanOrEqual(3000)
  expect(Date.now() - finalToastShownAt).toBeLessThan(5000)
})


test('bare orders and procurement preview paths select their matching AppShell page', async ({ page }) => {
  await page.goto(`${previewPath}ozon-orders?error=1`)
  await expect(page).toHaveURL(/#ozon-orders$/)
  await expect(page.locator('[data-testid=breadcrumb]')).toContainText('订单管理')
  await page.goto(`${previewPath}procurement-orders?error=1`)
  await expect(page).toHaveURL(/#procurement-orders$/)
  await expect(page.locator('[data-testid=breadcrumb]')).toContainText('采购单据')
  await page.goto(`${previewPath}item410-ozon-orders?error=1`)
  await expect(page).toHaveURL(/#ozon-orders$/)
  await expect(page.locator('[data-testid=breadcrumb]')).toContainText('订单管理')
  await page.goto(`${previewPath}item410-procurement?error=1`)
  await expect(page).toHaveURL(/#procurement-orders$/)
  await expect(page.locator('[data-testid=breadcrumb]')).toContainText('采购单据')
})

test('six-page rows=63 fixture pins every visible sticky footer and prevents tbody hits beneath it', async ({ page }) => {
  const routes = ['online-products', 'orders', 'keywords', 'catalog', 'procurement', 'suppliers'] as const
  const pageKeys = ['ozon-online-products', 'ozon-orders', 'ozon-keywords', 'catalog', 'procurement-orders', 'suppliers'] as const
  const measurements: Array<{ route: string; delta: number; rows: number }> = []
  for (let index = 0; index < routes.length; index += 1) {
    const route = routes[index]!
    const pageKey = pageKeys[index]!
    await page.goto(`${previewPath}?page=${pageKey}&rows=63`)
    const frame = page.locator('[data-slot="table-frame"]').first()
    await expect(frame).toBeVisible()
    if (pageKey === 'ozon-keywords') {
      await page.getByRole('combobox', { name: '每页行数' }).click()
      await page.getByRole('option', { name: '50 行' }).click()
    }
    await expect.poll(() => frame.locator('tbody tr').count()).toBeGreaterThan(6)
    const scrollport = page.locator('.page-content-scroll')
    const metrics = await frame.evaluate(async (node) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const frame = node as HTMLElement
      const scrollport = document.querySelector<HTMLElement>('.page-content-scroll')!
      const outerStart = scrollport.getBoundingClientRect()
      const footerBefore = frame.querySelector<HTMLElement>('[data-slot="table-footer"]')!
      scrollport.scrollTop = Math.max(0, scrollport.scrollTop + footerBefore.getBoundingClientRect().bottom - outerStart.bottom)
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const footer = frame.querySelector<HTMLElement>('[data-slot="table-footer"]')!
      const rect = footer.getBoundingClientRect()
      const outer = scrollport.getBoundingClientRect()
      const hit = document.elementFromPoint(rect.left + rect.width / 2, Math.min(rect.bottom, outer.bottom) - 1)
      return { delta: rect.bottom - outer.bottom, rows: frame.querySelectorAll('tbody tr').length, hitBody: Boolean(hit?.closest('tbody')) }
    })
    expect(Math.abs(metrics.delta), `${route} footer-to-scrollport`).toBeLessThanOrEqual(1)
    expect(metrics.hitBody, `${route} body row under footer`).toBe(false)
    measurements.push({ route, delta: metrics.delta, rows: metrics.rows })
  }
  console.log(`SIX_PAGE_FOOTER_MATRIX ${JSON.stringify(measurements)}`)
})
