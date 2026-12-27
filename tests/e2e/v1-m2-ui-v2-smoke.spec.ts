import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'

const screenshotDirectory = resolve(process.cwd(), 'test-results/v1-m2-ui-v2')

test('V1 M2 UI tokens load self-hosted Onest offline and render both themes at desktop and mobile sizes', async ({ page }) => {
  await mkdir(screenshotDirectory, { recursive: true })
  const externalRequests: string[] = []
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== 'http://127.0.0.1:4175') {
      externalRequests.push(url.href)
      await route.abort()
      return
    }
    if (url.pathname.startsWith('/api/')) {
      await route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"unauthenticated"}' })
      return
    }
    await route.continue()
  })

  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/')
  await expect(page.getByLabel('邮箱')).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  const fontAndTokens = await page.evaluate(() => ({
    onest400: document.fonts.check('400 14px Onest'),
    onest700: document.fonts.check('700 14px Onest'),
    fontStack: getComputedStyle(document.documentElement).fontFamily,
    hoverBorder: getComputedStyle(document.documentElement).getPropertyValue('--hover-border').trim(),
    fieldHeight: getComputedStyle(document.documentElement).getPropertyValue('--control-field-height').trim(),
    buttonHeight: getComputedStyle(document.documentElement).getPropertyValue('--control-button-height').trim(),
    emailHeight: document.querySelector<HTMLElement>('[data-slot="input-control"]')?.getBoundingClientRect().height,
    buttonBoxHeight: document.querySelector<HTMLElement>('[data-slot="button"]')?.getBoundingClientRect().height,
  }))
  expect(fontAndTokens.onest400).toBe(true)
  expect(fontAndTokens.onest700).toBe(true)
  expect(fontAndTokens.fontStack).toContain('Onest')
  expect(fontAndTokens.hoverBorder).toContain('color-mix')
  expect(fontAndTokens.fieldHeight).toBe('32px')
  expect(fontAndTokens.buttonHeight).toBe('32px')
  expect(fontAndTokens.emailHeight).toBe(32)
  expect(fontAndTokens.buttonBoxHeight).toBe(32)
  expect(externalRequests).toEqual([])
  console.info(`[UI V2] document.fonts Onest 400/700 loaded: ${fontAndTokens.onest400}/${fontAndTokens.onest700}; no external font requests`)

  await page.addStyleTag({ url: '/src/features/ozon-shared/ozon-pages.css' })
  await page.evaluate(() => {
    const fixture = document.createElement('section')
    fixture.className = 'ozon-page'
    fixture.innerHTML = '<div class="ozon-pages-table-frame"><table class="ozon-pages-table"><thead><tr><th>表头</th></tr></thead></table><div class="ozon-pagination-bar">分页</div></div>'
    document.body.append(fixture)
  })
  const lightTableColors = await page.evaluate(() => {
    const header = document.querySelector<HTMLElement>('.ozon-pages-table thead th')!
    const pagination = document.querySelector<HTMLElement>('.ozon-pagination-bar')!
    return {
      position: getComputedStyle(header).position,
      zIndex: getComputedStyle(header).zIndex,
      top: getComputedStyle(header).top,
      headerBackground: getComputedStyle(header).backgroundColor,
      paginationBackground: getComputedStyle(pagination).backgroundColor,
      headerColor: getComputedStyle(header).color,
    }
  })
  expect(lightTableColors.position).toBe('sticky')
  expect(lightTableColors.zIndex).toBe('4')
  expect(lightTableColors.top).toBe('0px')
  expect(lightTableColors.headerBackground).toBe(lightTableColors.paginationBackground)

  await page.screenshot({ path: resolve(screenshotDirectory, '1440-light.png'), fullPage: true })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  const darkTokens = await page.evaluate(() => ({
    subtle: getComputedStyle(document.documentElement).getPropertyValue('--surface-subtle').trim(),
    secondary: getComputedStyle(document.documentElement).getPropertyValue('--foreground-secondary').trim(),
    muted: getComputedStyle(document.documentElement).getPropertyValue('--foreground-muted').trim(),
    successBg: getComputedStyle(document.documentElement).getPropertyValue('--success-bg').trim(),
    dangerBg: getComputedStyle(document.documentElement).getPropertyValue('--danger-bg').trim(),
  }))
  expect(darkTokens.subtle).not.toBe('')
  expect(darkTokens.secondary).not.toBe('')
  expect(darkTokens.muted).not.toBe('')
  expect(darkTokens.successBg).not.toBe('')
  expect(darkTokens.dangerBg).not.toBe('')
  const darkTableColors = await page.evaluate(() => ({
    headerBackground: getComputedStyle(document.querySelector<HTMLElement>('.ozon-pages-table thead th')!).backgroundColor,
    paginationBackground: getComputedStyle(document.querySelector<HTMLElement>('.ozon-pagination-bar')!).backgroundColor,
    headerColor: getComputedStyle(document.querySelector<HTMLElement>('.ozon-pages-table thead th')!).color,
  }))
  expect(darkTableColors.headerBackground).toBe(darkTableColors.paginationBackground)
  expect(darkTableColors.headerBackground).not.toBe(lightTableColors.headerBackground)
  expect(darkTableColors.headerColor).not.toBe(lightTableColors.headerColor)
  await page.screenshot({ path: resolve(screenshotDirectory, '1440-dark.png'), fullPage: true })

  await page.setViewportSize({ width: 375, height: 812 })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
  await page.screenshot({ path: resolve(screenshotDirectory, '375-light.png'), fullPage: true })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await page.screenshot({ path: resolve(screenshotDirectory, '375-dark.png'), fullPage: true })
})

test('desktop runtime opens workbench and hides platform administration and sign out', async ({ page }) => {
  await page.addInitScript(() => {
    window.__TAURI__ = { core: { invoke: async () => ({}) } }
  })
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/auth/session') {
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ authenticated: true, user: { id: 'desktop-smoke-user' } }) })
      return
    }
    if (path === '/api/auth/registration-options') {
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signupsEnabled: true, inviteCodesRequired: false, emailVerificationRequired: true, captchaProvider: 'none', captchaSiteKey: '', captchaPrefix: '', captchaRegion: '', captchaWidgetStub: false }) })
      return
    }
    if (path === '/api/me') {
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        user: { id: 'desktop-smoke-user', email: 'desktop@example.com', isSystemManager: true },
        profile: { user_id: 'desktop-smoke-user', email: 'desktop@example.com', display_name: '桌面测试' },
        settings: { preferences: {} },
      }) })
      return
    }
    await route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not_found"}' })
  })

  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/#system/registrations')
  await expect(page.locator('#app-shell')).toBeVisible()
  await expect(page.getByTestId('breadcrumb')).toContainText('工作台')
  await expect(page.locator('.page-tabs-list')).toHaveCSS('height', '32px')
  await expect(page.locator('.page-tabs-list [data-slot="tabs-tab"]')).toHaveCSS('height', '28px')
  await expect(page.getByRole('link', { name: '注册审核' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '设置' })).toHaveCount(0)
  await expect(page.getByText('退出登录', { exact: true })).toHaveCount(0)
  await expect(page.getByText('切换组织', { exact: true })).toHaveCount(0)
  await expect(page.getByText('Uicons by Flaticon', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '创建你的组织' })).toBeVisible()
  const expanded = await page.locator('[data-testid="app-sidebar"]').evaluate((sidebar) => sidebar.getBoundingClientRect().width)
  expect(expanded).toBe(222)
  await page.screenshot({ path: resolve(screenshotDirectory, 'desktop-appshell-expanded-1440-light.png'), fullPage: true })
  await page.getByRole('button', { name: '收起侧边栏' }).click()
  const collapsedLayout = await page.locator('[data-testid="app-sidebar"]').evaluate((sidebar) => {
    const rect = sidebar.getBoundingClientRect()
    const mark = sidebar.querySelector<HTMLElement>('.brand-mark')!.getBoundingClientRect()
    const icon = sidebar.querySelector<HTMLElement>('.nav-link .nav-icon')!.getBoundingClientRect()
    const footer = sidebar.querySelector<HTMLElement>('.sidebar-version')!.getBoundingClientRect()
    return { width: rect.width, center: rect.left + rect.width / 2, markCenter: mark.left + mark.width / 2, iconCenter: icon.left + icon.width / 2, footerCenter: footer.left + footer.width / 2 }
  })
  expect(collapsedLayout.width).toBe(72)
  await expect(page.locator('.sidebar-version-short')).not.toContainText('local')
  expect(Math.abs(collapsedLayout.center - collapsedLayout.markCenter)).toBeLessThanOrEqual(1)
  expect(Math.abs(collapsedLayout.center - collapsedLayout.iconCenter)).toBeLessThanOrEqual(1)
  expect(Math.abs(collapsedLayout.center - collapsedLayout.footerCenter)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: resolve(screenshotDirectory, 'desktop-appshell-collapsed-1440-light.png'), fullPage: true })
  await page.getByTestId('profile-menu-trigger').click()
  await expect(page.getByRole('menuitem', { name: '退出登录' })).toHaveCount(0)
})

test('desktop settings browser preview renders without IPC exceptions and captures light, dark and mobile states', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/auth/session') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ authenticated: true, user: { id: 'settings-preview-user' } }) })
    if (path === '/api/auth/registration-options') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signupsEnabled: true, inviteCodesRequired: false, emailVerificationRequired: true, captchaProvider: 'none', captchaSiteKey: '', captchaPrefix: '', captchaRegion: '', captchaWidgetStub: false }) })
    if (path === '/api/me') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ user: { id: 'settings-preview-user', email: 'preview@example.com' }, profile: { user_id: 'settings-preview-user', email: 'preview@example.com', display_name: '设置预览' }, settings: { preferences: {} } }) })
    if (path === '/api/organizations') return route.fulfill({ contentType: 'application/json', body: '{"organizations":[]}' })
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not_found"}' })
  })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/#desktop-settings')
  await expect(page.getByTestId('desktop-settings')).toBeVisible()
  await expect(page.getByTestId('desktop-settings-preview')).toContainText('浏览器模拟预览')
  await expect(page.getByText('Client Secret：****7K2M')).toBeVisible()
  await expect(page.getByRole('checkbox', { name: /备份中包含凭据和 token/ })).not.toBeChecked()
  await page.screenshot({ path: resolve(screenshotDirectory, 'desktop-settings-light-1440.png'), fullPage: true })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  const darkWordmark = await page.locator('.brand-wordmark').evaluate((wordmark) => ({ color: getComputedStyle(wordmark).backgroundColor, mask: getComputedStyle(wordmark).maskImage }))
  expect(darkWordmark.color).not.toBe('rgba(0, 0, 0, 0)')
  expect(darkWordmark.mask).toContain('sellyond-wordmark-transparent.png')
  await page.screenshot({ path: resolve(screenshotDirectory, 'desktop-settings-dark-1440.png'), fullPage: true })
  await page.setViewportSize({ width: 375, height: 812 })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
  await expect(page.locator('[data-testid="app-sidebar"]')).toHaveCSS('visibility', 'hidden')
  const mobileShell = await page.evaluate(() => {
    const app = document.querySelector<HTMLElement>('#app-shell')!
    const sidebar = document.querySelector<HTMLElement>('[data-testid="app-sidebar"]')!
    const main = document.querySelector<HTMLElement>('.main-column')!
    const content = document.querySelector<HTMLElement>('.desktop-settings')!
    return { viewport: window.innerWidth, document: document.documentElement.scrollWidth, appClass: app.className, sidebarVisibility: getComputedStyle(sidebar).visibility, mainLeft: main.getBoundingClientRect().left, mainWidth: main.getBoundingClientRect().width, contentRight: content.getBoundingClientRect().right }
  })
  expect(mobileShell.document).toBeLessThanOrEqual(375)
  expect(mobileShell.appClass).not.toContain('mobile-open')
  expect(mobileShell.sidebarVisibility).toBe('hidden')
  expect(mobileShell.mainLeft).toBe(0)
  expect(mobileShell.mainWidth).toBe(375)
  expect(mobileShell.contentRight).toBeLessThanOrEqual(375)
  await page.screenshot({ path: resolve(screenshotDirectory, 'desktop-settings-mobile-375.png'), fullPage: true })
  expect(pageErrors).toEqual([])
})

test('keywords sticky header and one-time token use the shared desktop UI surfaces', async ({ page }) => {
  await page.addInitScript(() => { window.__TAURI__ = { core: { invoke: async () => ({}) } } })
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/api/auth/session') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ authenticated: true, user: { id: 'keyword-smoke-user' } }) })
    if (url.pathname === '/api/auth/registration-options') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signupsEnabled: true, inviteCodesRequired: false, emailVerificationRequired: true, captchaProvider: 'none', captchaSiteKey: '', captchaPrefix: '', captchaRegion: '', captchaWidgetStub: false }) })
    if (url.pathname === '/api/me') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ user: { id: 'keyword-smoke-user', email: 'keyword@example.com' }, profile: { user_id: 'keyword-smoke-user', email: 'keyword@example.com', display_name: '关键词预览' }, settings: { preferences: {} } }) })
    if (url.pathname === '/api/organizations') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ organizations: [{ id: 'keyword-smoke-org', name: '关键词合成组织', website: null, description: null, status: 'active', created_by: 'keyword-smoke-user', role: 'admin', membershipId: 'keyword-smoke-member', capabilities: ['catalog.view', 'catalog.edit', 'ozon.keyword-analysis.view', 'ozon.keyword-analysis.edit'] }] }) })
    if (url.pathname.endsWith('/keyword-analysis/stores')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ stores: [{ id: 'keyword-smoke-store', accountName: '演示 Ozon 门店' }] }) })
    if (url.pathname.endsWith('/keyword-analysis/overview')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ store: { id: 'keyword-smoke-store', name: '演示 Ozon 门店' }, alert: null, kpis: { watchedSkus: 4, queryCount: 12, buyersSearched: 580, orderedItems: 26, s2oProxy: 0.0448 }, rows: [], trend: [], optimizationMarkers: [], skuRanking: [] }) })
    if (url.pathname.endsWith('/ops/runs') || url.pathname.endsWith('/ops/jobs')) return route.fulfill({ contentType: 'application/json', body: '{"rows":[],"total":0,"page":1,"pageSize":10}' })
    if (url.pathname.endsWith('/ops/tokens') && route.request().method() === 'POST') return route.fulfill({ contentType: 'application/json', body: '{"token":"synthetic-token-once"}' })
    if (url.pathname.endsWith('/ops/tokens')) return route.fulfill({ contentType: 'application/json', body: '{"tokens":[]}' })
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not_found"}' })
  })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/')
  await expect(page.locator('#app-shell')).toBeVisible()
  await page.getByRole('button', { name: 'OZON' }).click()
  await page.getByRole('link', { name: '关键词分析' }).click()
  await expect(page.getByTestId('keyword-tabs-primary')).toBeVisible()
  await expect(page.getByLabel('选择 Ozon 门店')).toContainText('演示 Ozon 门店')
  await expect(page.locator('.ozon-keywords-kpi')).toHaveCount(4)
  const desktopKpi = await page.locator('.ozon-keywords-kpi').first().evaluate((card) => ({ valueSize: getComputedStyle(card.querySelector('strong')!).fontSize, valueWeight: getComputedStyle(card.querySelector('strong')!).fontWeight, cardAlign: getComputedStyle(card).textAlign, rightPadding: getComputedStyle(card).paddingRight }))
  expect(desktopKpi).toEqual({ valueSize: '32px', valueWeight: '700', cardAlign: 'left', rightPadding: '16px' })
  for (const tableName of ['关键词表现表', 'SKU 排名']) {
    const head = page.locator(`table[aria-label="${tableName}"] th`).first()
    await expect(head).toHaveCSS('vertical-align', 'middle')
    await expect(head).toHaveCSS('height', '40px')
  }
  await page.screenshot({ path: resolve(screenshotDirectory, 'keyword-header-light-1440.png'), fullPage: true })
  await page.setViewportSize({ width: 375, height: 812 })
  await expect(page.locator('.ozon-keywords-kpi strong').first()).toHaveCSS('font-size', '24px')
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.getByRole('tab', { name: '采集运维' }).click()
  await page.getByRole('button', { name: '签发令牌' }).click()
  await expect(page.getByTestId('keyword-token-dialog')).toBeVisible()
  await expect(page.getByLabel('新令牌')).toHaveValue('synthetic-token-once')
  await page.evaluate(async () => { await Promise.all(document.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => undefined))) })
  await expect(page.getByRole('heading', { name: '采集器令牌' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Close' })).toBeVisible()
  await expect(page.getByRole('button', { name: '我已保存' })).toBeVisible()
  const tokenCopySize = await page.getByRole('button', { name: '复制令牌' }).evaluate((button) => {
    const rect = button.getBoundingClientRect()
    return { width: rect.width, height: rect.height }
  })
  expect(tokenCopySize).toEqual({ width: 32, height: 32 })
  const tokenRowGap = await page.locator('.ozon-keywords-token-row').evaluate((row) => getComputedStyle(row).gap)
  expect(tokenRowGap).toBe('8px')
  await page.screenshot({ path: resolve(screenshotDirectory, 'keyword-token-dialog-light-1440.png'), fullPage: true })
})

test('desktop AppShell keeps workbench pinned and places other tab close controls at top right', async ({ page }) => {
  await page.addInitScript(() => { window.__TAURI__ = { core: { invoke: async () => ({}) } } })
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/auth/session') {
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ authenticated: true, user: { id: 'desktop-member' } }) })
    } else if (path === '/api/auth/registration-options') {
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signupsEnabled: true, inviteCodesRequired: false, emailVerificationRequired: true, captchaProvider: 'none', captchaSiteKey: '', captchaPrefix: '', captchaRegion: '', captchaWidgetStub: false }) })
    } else if (path === '/api/me') {
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ user: { id: 'desktop-member', email: 'member@example.com' }, profile: { user_id: 'desktop-member', email: 'member@example.com', display_name: '桌面成员' }, settings: { preferences: {} } }) })
    } else if (path === '/api/organizations') {
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ organizations: [{ id: 'desktop-org', name: '桌面合成组织', website: null, description: null, status: 'active', created_by: 'desktop-member', role: 'admin', membershipId: 'desktop-membership', capabilities: ['catalog.view', 'catalog.edit'] }] }) })
    } else {
      await route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not_found"}' })
    }
  })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/#system/registrations')
  await expect(page.locator('#app-shell')).toBeVisible()
  await expect(page.getByTestId('breadcrumb')).toContainText('工作台')
  await page.getByRole('button', { name: '主数据管理' }).click()
  await page.getByRole('link', { name: '商品主数据' }).click()
  const closeButton = page.getByRole('button', { name: '关闭商品主数据页签' })
  await expect(closeButton).toBeVisible()
  await expect(page.getByRole('button', { name: '关闭工作台页签' })).toHaveCount(0)
  const closeGeometry = await closeButton.evaluate((button) => {
    const rect = button.getBoundingClientRect()
    const parent = button.parentElement!.getBoundingClientRect()
    return { topInset: rect.top - parent.top, rightInset: parent.right - rect.right, width: rect.width, height: rect.height }
  })
  expect(closeGeometry.topInset).toBe(4)
  expect(closeGeometry.rightInset).toBe(2)
  expect(closeGeometry.width).toBe(16)
  expect(closeGeometry.height).toBe(16)
  await page.getByRole('button', { name: '收起侧边栏' }).click()
  const avatarCenter = await page.locator('[data-testid="sidebar-organization"] [data-slot="avatar"]').evaluate((avatar) => {
    const sidebar = document.querySelector<HTMLElement>('[data-testid="app-sidebar"]')!.getBoundingClientRect()
    const rect = avatar.getBoundingClientRect()
    return Math.abs(sidebar.left + sidebar.width / 2 - (rect.left + rect.width / 2))
  })
  expect(avatarCenter).toBeLessThanOrEqual(1)
  await page.screenshot({ path: resolve(screenshotDirectory, 'desktop-appshell-collapsed-avatar-1440-light.png'), fullPage: true })
})

test('dark authentication copy keeps 4.5:1 contrast at desktop and mobile sizes', async ({ page }) => {
  await page.route('**/api/**', (route) => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"unauthenticated"}' }))
  await page.goto('/')
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: width === 375 ? 812 : 1000 })
    for (const mode of ['sign-in', 'sign-up'] as const) {
      const currentMode = await page.locator('#auth-title').innerText()
      if ((mode === 'sign-up') !== currentMode.includes('创建账户')) {
        await page.getByRole('button', { name: mode === 'sign-up' ? '创建账户' : '返回登录' }).last().click()
      }
      const contrast = await page.evaluate(() => {
        function luminance(color: string) {
          const canvas = document.createElement('canvas')
          canvas.width = 1
          canvas.height = 1
          const context = canvas.getContext('2d')
          if (!context) throw new Error('无法建立颜色对比检查画布')
          context.fillStyle = color
          context.fillRect(0, 0, 1, 1)
          const channels = Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3)
          const linear = channels.map((channel) => {
            const value = channel / 255
            return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
          })
          return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!
        }
        function ratio(foreground: string, background: string) {
          const first = luminance(foreground)
          const second = luminance(background)
          return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
        }
        const bodyBackground = getComputedStyle(document.body).backgroundColor
        const selectors = ['.auth-title', '.auth-tagline', '.auth-switch', '.auth-field [data-slot="field-label"]']
        const text = Object.fromEntries(selectors.map((selector) => {
          const element = document.querySelector<HTMLElement>(selector)
          if (!element) throw new Error(`缺少认证文字 ${selector}`)
          return [selector, ratio(getComputedStyle(element).color, bodyBackground)]
        }))
        const brandWordmark = document.querySelector<HTMLElement>('.auth-brand-wordmark')!
        const brandFilter = getComputedStyle(brandWordmark).filter
        text['.auth-brand-wordmark'] = ratio('rgb(255 255 255)', bodyBackground)
        const button = document.querySelector<HTMLElement>('.auth-submit')!
        const buttonRatio = ratio(getComputedStyle(button).color, getComputedStyle(button).backgroundColor)
        return { text, buttonRatio, brandFilter, background: bodyBackground, pseudo: getComputedStyle(document.querySelector('.auth-screen')!, '::before').backgroundImage }
      })
      for (const [selector, value] of Object.entries(contrast.text)) expect(value, `${width}px ${mode} ${selector}`).toBeGreaterThanOrEqual(4.5)
      expect(contrast.buttonRatio, `${width}px ${mode} submit`).toBeGreaterThanOrEqual(4.5)
      expect(contrast.brandFilter).toContain('invert(1)')
      expect(contrast.pseudo).not.toContain('0.94')
      if (mode === 'sign-up') await page.screenshot({ path: resolve(screenshotDirectory, `auth-dark-${width}-signup.png`), fullPage: true })
    }
  }
})

test('real primitive demos verify Select geometry, KPI layout, toast placement and dark table surface', async ({ page }) => {
  test.setTimeout(60_000)
  await mkdir(screenshotDirectory, { recursive: true })
  await page.route('**/api/**', (route) => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"unauthenticated"}' }))
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/')
  await expect(page.getByLabel('邮箱')).toBeVisible()
  await page.addStyleTag({ url: '/src/features/ozon-shared/ozon-pages.css' })
  await page.evaluate(async () => {
    const ReactModule = await import('/node_modules/.vite/deps/react.js')
    const React = ReactModule.default
    const ReactDOM = await import('/node_modules/.vite/deps/react-dom_client.js')
    const createRoot = ReactDOM.createRoot ?? ReactDOM.default.createRoot
    const { Input } = await import('/src/components/ui/input.tsx')
    const { Button } = await import('/src/components/ui/button.tsx')
    const { Select, SelectTrigger, SelectValue, SelectPopup, SelectItem } = await import('/src/components/ui/select.tsx')
    const { PaginationLink } = await import('/src/components/ui/pagination.tsx')
    const { ToastProvider } = await import('/src/components/ui/toast.tsx')
    const h = React.createElement
    const rootElement = document.createElement('div')
    rootElement.id = 'v1-m2-real-component-demo'
    document.body.append(rootElement)
    document.querySelector<HTMLElement>('#root')!.style.display = 'none'
    const demoContent = h('main', { className: 'm2-demo-surface' },
      h('h1', null, 'V2 基础组件预览'),
      h('div', { className: 'm2-demo-controls' },
        h('label', { className: 'm2-demo-field' }, h('span', null, '输入框'), h(Input, { 'aria-label': '组件演示输入框', defaultValue: 'Onest 组件' })),
        h('label', { className: 'm2-demo-field' }, h('span', null, '选项菜单'), h(Select, { defaultValue: 'all' },
          h(SelectTrigger, { 'aria-label': '组件演示选择器' }, h(SelectValue)),
          h(SelectPopup, null, h(SelectItem, { value: 'all' }, '全部资料'), h(SelectItem, { value: 'complete' }, '资料完整'), h(SelectItem, { value: 'incomplete' }, '待补资料')),
        )),
        h(Button, { 'aria-label': '组件演示按钮' }, '应用筛选'),
        h(PaginationLink, { href: '#demo', 'aria-label': '演示分页按钮' }, '2'),
      ),
      h('div', { className: 'kpi-card m2-demo-kpi' }, h('div', { className: 'kpi-card-copy' }, h('span', { className: 'kpi-card-title' }, '订单总量'), h('span', { className: 'kpi-card-subcopy' }, '本月累计')), h('strong', { className: 'kpi-card-value' }, '12,480')),
      h('section', { className: 'ozon-page m2-demo-table' }, h('div', { className: 'ozon-pages-table-frame' }, h('table', { className: 'ozon-pages-table' }, h('thead', null, h('tr', null, h('th', null, '商品名称'), h('th', null, '状态'))), h('tbody', null, h('tr', null, h('td', null, '演示商品'), h('td', null, '已同步')))), h('div', { className: 'ozon-pagination-bar' }, '共 1 条'))),
    )
    createRoot(rootElement).render(h(ToastProvider, { position: 'top-center' }, demoContent))
  })
  await page.addStyleTag({ content: `
    #v1-m2-real-component-demo .m2-demo-surface { position: fixed; z-index: 20; inset: 0; display: flex; flex-direction: column; gap: 22px; overflow: auto; padding: 54px 72px; background: var(--background); color: var(--foreground); }
    #v1-m2-real-component-demo .m2-demo-surface h1 { margin: 0; font-size: 22px; }
    #v1-m2-real-component-demo .m2-demo-controls { display: flex; align-items: end; gap: 14px; max-width: 900px; }
    #v1-m2-real-component-demo .m2-demo-field { display: grid; min-width: 220px; gap: 7px; color: var(--foreground-secondary); font-size: 13px; }
    #v1-m2-real-component-demo .m2-demo-kpi { width: 500px; min-height: 90px; padding: 18px 20px; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--card); }
    #v1-m2-real-component-demo .m2-demo-table { width: 700px; margin-top: 8px; }
  ` })
  await expect(page.getByLabel('组件演示选择器')).toBeVisible()
  console.info('[UI V2 demo] React Input, Select, Button, Pagination and KPI mounted')
  const geometry = await page.evaluate(() => ({
    inputHeight: document.querySelector<HTMLElement>('[aria-label="组件演示输入框"]')!.parentElement!.getBoundingClientRect().height,
    buttonHeight: document.querySelector<HTMLElement>('[aria-label="组件演示按钮"]')!.getBoundingClientRect().height,
    kpiFontSize: getComputedStyle(document.querySelector<HTMLElement>('.kpi-card-value')!).fontSize,
    kpiFontWeight: getComputedStyle(document.querySelector<HTMLElement>('.kpi-card-value')!).fontWeight,
    kpiNumberRight: document.querySelector<HTMLElement>('.kpi-card-value')!.getBoundingClientRect().right,
    kpiCopyLeft: document.querySelector<HTMLElement>('.kpi-card-copy')!.getBoundingClientRect().left,
    kpiCardRight: document.querySelector<HTMLElement>('.kpi-card')!.getBoundingClientRect().right,
  }))
  expect(geometry.inputHeight).toBe(32)
  expect(geometry.buttonHeight).toBe(32)
  expect(geometry.kpiFontSize).toBe('32px')
  expect(geometry.kpiFontWeight).toBe('700')
  expect(geometry.kpiNumberRight).toBeGreaterThan(geometry.kpiCopyLeft)
  expect(Math.abs(geometry.kpiNumberRight - (geometry.kpiCardRight - 20))).toBeLessThanOrEqual(1)

  const input = page.getByLabel('组件演示输入框')
  const inputSurfaceBefore = await input.evaluate((element) => getComputedStyle(element.parentElement!).backgroundColor)
  await input.hover()
  const inputHover = await input.evaluate((element) => ({ border: getComputedStyle(element.parentElement!).borderTopColor, surface: getComputedStyle(element.parentElement!).backgroundColor }))
  expect(inputHover.border).not.toBe('')
  expect(inputHover.surface).toBe(inputSurfaceBefore)
  const demoButton = page.getByLabel('组件演示按钮')
  const buttonSurfaceBefore = await demoButton.evaluate((element) => getComputedStyle(element).backgroundColor)
  await demoButton.hover()
  const buttonHover = await demoButton.evaluate((element) => ({ border: getComputedStyle(element).borderTopColor, surface: getComputedStyle(element).backgroundColor }))
  expect(buttonHover.border).toBe(inputHover.border)
  expect(buttonHover.surface).toBe(buttonSurfaceBefore)
  const selectTrigger = page.getByLabel('组件演示选择器')
  const selectSurfaceBefore = await selectTrigger.evaluate((element) => getComputedStyle(element).backgroundColor)
  await selectTrigger.hover()
  const selectHover = await selectTrigger.evaluate((element) => ({ border: getComputedStyle(element).borderTopColor, surface: getComputedStyle(element).backgroundColor }))
  expect(selectHover.border).toBe(inputHover.border)
  expect(selectHover.surface).toBe(selectSurfaceBefore)
  const pagination = page.getByRole('link', { name: '演示分页按钮' })
  const paginationSurfaceBefore = await pagination.evaluate((element) => getComputedStyle(element).backgroundColor)
  await pagination.hover()
  const paginationHover = await pagination.evaluate((element) => ({ border: getComputedStyle(element).borderTopColor, surface: getComputedStyle(element).backgroundColor }))
  expect(paginationHover.border).toBe(inputHover.border)
  expect(paginationHover.surface).toBe(paginationSurfaceBefore)
  await page.getByLabel('组件演示选择器').click()
  const popup = page.locator('[data-slot="select-positioner"]')
  await expect(popup).toBeVisible()
  console.info('[UI V2 demo] Select popup opened')
  const popupGeometry = await page.evaluate(() => {
    const trigger = document.querySelector<HTMLElement>('[aria-label="组件演示选择器"]')!.getBoundingClientRect()
    const positioner = document.querySelector<HTMLElement>('[data-slot="select-positioner"]')!.getBoundingClientRect()
    const items = Array.from(document.querySelectorAll<HTMLElement>('[data-slot="select-item"]'))
    const boxes = items.map((item) => item.getBoundingClientRect())
    return { triggerBottom: trigger.bottom, triggerLeft: trigger.left, popupTop: positioner.top, popupLeft: positioner.left, itemHeights: boxes.map((box) => box.height), rowRhythm: boxes.slice(1).map((box, index) => box.top - boxes[index]!.top) }
  })
  expect(Math.abs(popupGeometry.popupTop - popupGeometry.triggerBottom - 4)).toBeLessThanOrEqual(1)
  expect(Math.abs(popupGeometry.popupLeft - popupGeometry.triggerLeft)).toBeLessThanOrEqual(1)
  expect(popupGeometry.itemHeights).toEqual([28, 28, 28])
  expect(popupGeometry.rowRhythm).toEqual([32, 32])
  console.info('[UI V2 demo] popup geometry verified')
  const menuItem = page.getByRole('option', { name: '全部资料' })
  await menuItem.hover()
  console.info('[UI V2 demo] dropdown option hovered')
  const itemHover = await menuItem.evaluate((element) => ({ border: getComputedStyle(element).borderTopColor, surface: getComputedStyle(element).backgroundColor }))
  expect(itemHover.border).toBe(inputHover.border)
  expect(itemHover.surface).toBe('rgba(0, 0, 0, 0)')
  await page.screenshot({ path: resolve(screenshotDirectory, 'v2-primitives-select-open-1440-light.png'), fullPage: false, animations: 'disabled' })
  console.info('[UI V2 demo] light popup screenshot captured')

  const toastViewport = page.locator('[data-slot="toast-viewport"]').last()
  const toastLayout = await toastViewport.evaluate((element) => {
    const style = getComputedStyle(element)
    return { top: style.top, left: style.left, position: element.getAttribute('data-position'), className: element.className }
  })
  expect(toastLayout.top).toBe('18px')
  expect(toastLayout.left).toBe('720px')
  expect(toastLayout.position).toBe('top-center')
  expect(toastLayout.className).toContain('-translate-x-1/2')
  await page.getByRole('combobox', { name: '组件演示选择器' }).press('Escape')
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  const darkHeader = await page.locator('.ozon-pages-table thead th').first().evaluate((element) => getComputedStyle(element).backgroundColor)
  const darkHeaderChannels = darkHeader.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? []
  expect(darkHeaderChannels.length).toBe(3)
  expect(Math.max(...darkHeaderChannels)).toBeLessThan(100)
  expect(await page.locator('.kpi-card-value').evaluate((element) => getComputedStyle(element).fontSize)).toBe('32px')
  await page.screenshot({ path: resolve(screenshotDirectory, 'v2-primitives-1440-dark.png'), fullPage: true })
})
