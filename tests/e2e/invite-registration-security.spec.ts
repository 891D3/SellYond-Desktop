import { expect, request, test, type Locator, type Page } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Database } from '../../apps/server/src/db.js'
import { runtimeConfigFromEnvironment } from '../../apps/server/src/config.js'
import { completeRegistration, setE2eBucket } from './helpers'

type Fixture = {
  systemManager: { email: string; password: string }
}

test.beforeEach(async ({ page }, testInfo) => {
  await setE2eBucket(page, `invite-registration-${testInfo.testId}-${randomBytes(8).toString('hex')}`)
})

async function clickPlatformNav(page: Page, navigation: Locator, label: string) {
  const mobileMenuButton = page.getByRole('button', { name: /打开导航菜单|关闭导航菜单/ })
  if (await mobileMenuButton.isVisible() && (await mobileMenuButton.getAttribute('aria-expanded')) !== 'true') await mobileMenuButton.click()
  await navigation.getByRole('link', { name: label, exact: true }).click()
}

async function assertPlatformPageLayout(page: Page, pageName: string) {
  for (const [width, height] of [[1920, 1080], [1440, 900], [1280, 800], [375, 812]]) {
    await page.setViewportSize({ width, height })
    const minimumMainWidth = width >= 1920 ? 1200 : width >= 1280 ? 900 : width >= 1000 ? 700 : width - 50
    await expect.poll(() => page.locator('.registration-admin-screen').evaluate((node) => node.clientWidth), { message: `${pageName} main content did not settle after resizing to ${width}px` }).toBeGreaterThan(minimumMainWidth)
    for (const dark of [false, true]) {
      await page.evaluate((enabled) => document.documentElement.classList.toggle('dark', enabled), dark)
      const metrics = await page.evaluate(() => {
        const screen = document.querySelector<HTMLElement>('.registration-admin-screen')!
        const tableFrame = document.querySelector<HTMLElement>('.registration-admin-table-frame')
        const inputControl = document.querySelector<HTMLElement>('.registration-admin-toolbar [data-slot="input-control"]')
        const refresh = document.querySelector<HTMLElement>('.registration-admin-refresh')
        const verified = document.querySelector<HTMLElement>('.registration-admin-verified-column')
        const created = document.querySelector<HTMLElement>('.registration-admin-created-column')
        const action = document.querySelector<HTMLElement>('.registration-admin-actions-column')
        const flatPanel = document.querySelector<HTMLElement>('.platform-flat-panel, .registration-admin-invite-create')
        const syncNotice = document.querySelector<HTMLElement>('.platform-sync-notice')
        const topbar = document.querySelector<HTMLElement>('#platform-app-shell .topbar')
        const firstControl = document.querySelector<HTMLElement>('.registration-admin-topbar, .registration-admin-invite-create, .platform-flat-panel')
        const tabClip = document.querySelector<HTMLElement>('.registration-admin-tabs-scroll')
        const tabButtons = [...(tabClip?.querySelectorAll<HTMLElement>('[data-slot="tabs-tab"]') ?? [])]
        const clipRect = tabClip?.getBoundingClientRect()
        const tabRectsInsideClip = clipRect ? tabButtons.every((button) => {
          const rect = button.getBoundingClientRect()
          return rect.top >= clipRect.top - 0.5 && rect.bottom <= clipRect.bottom + 0.5
        }) : true
        const tableHead = document.querySelector<HTMLElement>('.registration-admin-table th')
        const tableFooter = document.querySelector<HTMLElement>('.registration-admin-table-footer td')
        return {
          viewport: document.documentElement.clientWidth,
          documentWidth: document.documentElement.scrollWidth,
          screenWidth: screen.clientWidth,
          screenScrollWidth: screen.scrollWidth,
          topGap: topbar && firstControl ? firstControl.getBoundingClientRect().top - topbar.getBoundingClientRect().bottom : null,
          tabRectsInsideClip,
          tableFrameWidth: tableFrame?.getBoundingClientRect().width ?? null,
          flatPanelWidth: flatPanel?.getBoundingClientRect().width ?? null,
          syncNotice: syncNotice && flatPanel ? (() => {
            const noticeRect = syncNotice.getBoundingClientRect()
            const panelRect = flatPanel.getBoundingClientRect()
            const toggleLabel = document.querySelector<HTMLElement>('.registration-admin-settings > label span')
            const intervalLabel = document.querySelector<HTMLElement>('.platform-sync-setting-row > span')
            const toggleLabelLeft = toggleLabel?.getBoundingClientRect().left ?? null
            const intervalLabelLeft = intervalLabel?.getBoundingClientRect().left ?? null
            const backgroundColor = getComputedStyle(syncNotice).backgroundColor
            const panelBackground = getComputedStyle(flatPanel).backgroundColor
            const perceptualLightness = (color: string) => {
              const okl = /okl(?:ch|ab)\(\s*([\d.]+)/.exec(color)
              if (okl) return Number(okl[1])
              const rgb = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(color)
              return rgb ? (Number(rgb[1]) * 299 + Number(rgb[2]) * 587 + Number(rgb[3]) * 114) / 1000 / 255 : null
            }
            const noticeLightness = perceptualLightness(backgroundColor)
            const panelLightness = perceptualLightness(panelBackground)
            const alpha = /\/\s*([\d.]+)\s*\)/.exec(backgroundColor)?.[1]
            const compositedLightness = noticeLightness !== null && panelLightness !== null
              ? noticeLightness * Number(alpha ?? 1) + panelLightness * (1 - Number(alpha ?? 1))
              : null
            return {
              left: noticeRect.left,
              right: noticeRect.right,
              panelLeft: panelRect.left,
              panelRight: panelRect.right,
              leftInset: noticeRect.left - panelRect.left,
              rightInset: panelRect.right - noticeRect.right,
              alignmentDelta: toggleLabelLeft !== null && intervalLabelLeft !== null ? Math.abs(toggleLabelLeft - intervalLabelLeft) : null,
              backgroundColor,
              panelBackground,
              compositedLightness,
              isDark: compositedLightness !== null && compositedLightness < 0.5,
            }
          })() : null,
          inputWidth: inputControl?.getBoundingClientRect().width ?? null,
          inputMaxWidth: inputControl ? getComputedStyle(inputControl).maxWidth : null,
          refreshRight: refresh ? Math.round(refresh.getBoundingClientRect().right) : null,
          verifiedWidth: verified ? getComputedStyle(verified).width : null,
          verifiedAlign: verified ? getComputedStyle(verified).textAlign : null,
          createdWidth: created ? getComputedStyle(created).width : null,
          createdAlign: created ? getComputedStyle(created).textAlign : null,
          actionWidth: action ? getComputedStyle(action).width : null,
          actionAlign: action ? getComputedStyle(action).textAlign : null,
          tableLayout: tableFrame ? getComputedStyle(tableFrame.querySelector('table')!).tableLayout : null,
          tableHeadBackground: tableHead ? getComputedStyle(tableHead).backgroundColor : null,
          tableFooterBackground: tableFooter ? getComputedStyle(tableFooter).backgroundColor : null,
          tableHeadAlpha: tableHead ? (getComputedStyle(tableHead).backgroundColor.match(/rgba\([^,]+,[^,]+,[^,]+,\s*([^)]+)\)/)?.[1] ?? '1') : null,
          tableFooterAlpha: tableFooter ? (getComputedStyle(tableFooter).backgroundColor.match(/rgba\([^,]+,[^,]+,[^,]+,\s*([^)]+)\)/)?.[1] ?? '1') : null,
        }
      })
      if (pageName === '订单自动同步' && width === 1440) console.log(`PLATFORM_SYNC_LAYOUT ${dark ? 'dark' : 'light'} ${JSON.stringify(metrics.syncNotice)}`)
      expect(metrics.screenScrollWidth, `${pageName} screen overflow in ${width}px ${dark ? 'dark' : 'light'} mode`).toBeLessThanOrEqual(metrics.screenWidth)
      expect(metrics.documentWidth, `${pageName} document overflow in ${width}px ${dark ? 'dark' : 'light'} mode`).toBeLessThanOrEqual(metrics.viewport)
      if (width === 1440 || width === 375) expect(metrics.topGap, `${pageName} top gap at ${width}px`).toBeGreaterThanOrEqual(14)
      if (pageName === '注册审核') expect(metrics.tabRectsInsideClip, `registration tabs clipped at ${width}px`).toBe(true)
      if (width === 1440 && !dark) console.log(`PLATFORM_LAYOUT ${pageName} ${JSON.stringify(metrics)}`)
      if (pageName === '注册审核' && width === 1440 && !dark) {
        expect(Number(metrics.inputWidth)).toBeCloseTo(Number(metrics.screenWidth) / 2, 0)
        expect(metrics.verifiedAlign).toBe('right')
        expect(metrics.createdAlign).toBe('right')
        expect(metrics.actionAlign).toBe('right')
        expect(metrics.tableLayout).toBe('fixed')
        expect(metrics.tableHeadAlpha).toBe('1')
        expect(metrics.tableFooterAlpha).toBe('1')
      }
      if (pageName === '注册审核' && width === 375) expect(metrics.inputWidth).toBeLessThanOrEqual(375)
      if (pageName === '订单自动同步') {
        expect(metrics.syncNotice).not.toBeNull()
        expect(metrics.syncNotice!.left).toBeGreaterThanOrEqual(metrics.syncNotice!.panelLeft - 0.5)
        expect(metrics.syncNotice!.right).toBeLessThanOrEqual(metrics.syncNotice!.panelRight + 0.5)
        expect(Math.abs(metrics.syncNotice!.leftInset - metrics.syncNotice!.rightInset)).toBeLessThanOrEqual(1)
        expect(metrics.syncNotice!.alignmentDelta).toBeLessThanOrEqual(0.5)
        if (dark) expect(metrics.syncNotice!.isDark, '深色主题说明框必须使用深色背景').toBe(true)
      }
    }
  }
  if (pageName === '注册设置' || pageName === '订单自动同步') {
    const switches = page.getByRole('switch')
    await expect(switches).toHaveCount(pageName === '注册设置' ? 2 : 1)
    for (let index = 0; index < await switches.count(); index += 1) {
      for (const checked of [false, true]) {
        const geometry = await switches.nth(index).evaluate((track, desired) => {
          const initial = track.hasAttribute('data-checked')
          track.toggleAttribute('data-checked', desired)
          const trackRect = track.getBoundingClientRect()
          const thumb = track.querySelector<HTMLElement>('[data-slot="switch-thumb"]')!
          const thumbRect = thumb.getBoundingClientRect()
          const color = getComputedStyle(track).backgroundColor
          const alpha = Number(color.match(/\/\s*([\d.]+)\s*\)/)?.[1] ?? 1)
          track.toggleAttribute('data-checked', initial)
          return { track: { width: trackRect.width, height: trackRect.height }, thumb: { left: thumbRect.left, right: thumbRect.right, top: thumbRect.top, bottom: thumbRect.bottom }, trackRect: { left: trackRect.left, right: trackRect.right, top: trackRect.top, bottom: trackRect.bottom }, alpha, color }
        }, checked)
        expect(geometry.track.width, `${pageName} switch width checked=${checked}`).toBeGreaterThanOrEqual(32)
        expect(geometry.track.width, `${pageName} switch width checked=${checked}`).toBeLessThanOrEqual(52)
        expect(geometry.track.height, `${pageName} switch height checked=${checked}`).toBeGreaterThanOrEqual(18)
        expect(geometry.track.height, `${pageName} switch height checked=${checked}`).toBeLessThanOrEqual(28)
        expect(geometry.alpha, `${pageName} switch track opacity checked=${checked}`).toBe(1)
        expect(geometry.thumb.left).toBeGreaterThanOrEqual(geometry.trackRect.left - 0.5)
        expect(geometry.thumb.right).toBeLessThanOrEqual(geometry.trackRect.right + 0.5)
        expect(geometry.thumb.top).toBeGreaterThanOrEqual(geometry.trackRect.top - 0.5)
        expect(geometry.thumb.bottom).toBeLessThanOrEqual(geometry.trackRect.bottom + 0.5)
        console.log(`PLATFORM_SWITCH ${pageName} index=${index} checked=${checked} ${JSON.stringify(geometry)}`)
      }
    }
  }
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
}

async function assertRegistrationRowTextFits(row: Locator, context: string) {
  const metrics = await row.locator('td').evaluateAll((cells) => {
    const rects = cells.map((cell) => {
      const range = document.createRange()
      range.selectNodeContents(cell)
      const cellRect = cell.getBoundingClientRect()
      const style = getComputedStyle(cell)
      const paddingLeft = Number.parseFloat(style.paddingLeft)
      const paddingRight = Number.parseFloat(style.paddingRight)
      const textRects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0)
      return {
        clientWidth: cell.clientWidth,
        scrollWidth: cell.scrollWidth,
        contentLeft: cellRect.left + paddingLeft,
        contentRight: cellRect.right - paddingRight,
        textRects: textRects.map((rect) => ({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom })),
      }
    })
    const outOfBounds = rects.flatMap((cell, index) => cell.textRects
      .filter((rect) => rect.left < cell.contentLeft - 0.5 || rect.right > cell.contentRight + 0.5)
      .map(() => index))
    const adjacentOverlap: Array<[number, number]> = []
    for (let index = 0; index < rects.length - 1; index += 1) {
      for (const left of rects[index]!.textRects) for (const right of rects[index + 1]!.textRects) {
        const horizontalOverlap = Math.min(left.right, right.right) - Math.max(left.left, right.left)
        const verticalOverlap = Math.min(left.bottom, right.bottom) - Math.max(left.top, right.top)
        if (horizontalOverlap > 0.5 && verticalOverlap > 0.5) adjacentOverlap.push([index, index + 1])
      }
    }
    return { cells: rects.map(({ clientWidth, scrollWidth }) => ({ clientWidth, scrollWidth })), outOfBounds, adjacentOverlap }
  })
  console.log(`LONG_EMAIL_CELLS ${context} ${JSON.stringify(metrics)}`)
  for (const [index, cell] of metrics.cells.entries()) expect(cell.scrollWidth, `${context} cell ${index} scroll width`).toBeLessThanOrEqual(cell.clientWidth + 1)
  expect(metrics.outOfBounds, `${context} cell text must remain inside its padded cell`).toEqual([])
  expect(metrics.adjacentOverlap, `${context} adjacent cell text must not overlap`).toEqual([])
}

test('registration verifies email before approval, then isolates the SystemManager shell', async ({ page }) => {
  test.setTimeout(90_000)
  const suffix = `${Date.now()}-${randomBytes(6).toString('hex')}`
  const email = `sellyond-e2e-registration-${suffix}-${'x'.repeat(96)}@example.com`
  const password = `E2e-${randomBytes(18).toString('base64url')}!`
  const fixture = JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
  const apiOrigin = `http://127.0.0.1:${process.env.SELLYOND_E2E_API_PORT ?? '8790'}`
  const appOrigin = `http://127.0.0.1:${process.env.SELLYOND_E2E_WEB_PORT ?? '4174'}`
  const admin = await request.newContext()
  expect((await admin.post(`${apiOrigin}/api/auth/sign-in`, { headers: { origin: appOrigin }, data: fixture.systemManager })).status()).toBe(200)

  try {
  const baseline = await admin.put(`${apiOrigin}/api/system/registration-settings`, { headers: { origin: appOrigin }, data: { aliyunCaptchaEnabled: false } })
  expect(baseline.status()).toBe(200)
  expect((await admin.get(`${apiOrigin}/api/system/registration-settings`).then((response) => response.json()))).toMatchObject({ aliyunCaptchaEnabled: false, aliyunCaptchaEnvConfigured: true })
  expect((await admin.put(`${apiOrigin}/api/system/registration-settings`, { headers: { origin: appOrigin }, data: { aliyunCaptchaEnabled: true } })).status()).toBe(200)
  await page.goto('/')
  await page.getByRole('button', { name: '创建账户', exact: true }).click()
  for (const [width, height] of [[1920, 1080], [1440, 900], [1280, 800], [375, 812]]) {
    await page.setViewportSize({ width, height })
    const layout = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth }))
    expect(layout.width, `auth overflow at ${width}px`).toBeLessThanOrEqual(layout.viewport)
    await expect(page.getByLabel('邀请码')).toBeVisible()
    await expect(page.getByLabel('邮箱')).toBeVisible()
  }

  await completeRegistration(page, { email, password, displayName: 'E2E Approved Registration' })
  await expect(page.locator('#app-shell')).toBeVisible()
  const organizationPage = await page.evaluate(async () => {
    const response = await fetch('/api/organizations')
    return response.status
  })
  expect(organizationPage).toBe(200)

  const disabled = await admin.put(`${apiOrigin}/api/system/registration-settings`, { headers: { origin: appOrigin }, data: { aliyunCaptchaEnabled: false } })
  expect(disabled.status()).toBe(200)
  const fallbackOptions = await page.evaluate(async () => fetch('/api/auth/registration-options').then((response) => response.json())) as { captchaProvider: string }
  expect(fallbackOptions.captchaProvider).toBe('altcha')

  const normalUser = await request.newContext()
  const userLogin = await normalUser.post(`${apiOrigin}/api/auth/sign-in`, {
    headers: { origin: appOrigin }, data: { email, password },
  })
  expect(userLogin.status()).toBe(200)
  const denied = await normalUser.get(`${apiOrigin}/api/system/registration-settings`)
  expect(denied.status()).toBe(403)
  expect((await normalUser.get(`${apiOrigin}/api/system/invite-codes`)).status()).toBe(403)
  expect((await normalUser.get(`${apiOrigin}/api/system/ozon-order-sync-settings`)).status()).toBe(403)
  expect((await normalUser.put(`${apiOrigin}/api/system/ozon-order-sync-settings`, { headers: { origin: appOrigin }, data: { enabled: true, intervalHours: 4 } })).status()).toBe(403)
  expect((await normalUser.get(`${apiOrigin}/api/system/registration-settings/audit`)).status()).toBe(403)
  await normalUser.dispose()

  await page.evaluate(async () => { await fetch('/api/auth/sign-out', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }) })
  await page.reload()
  let managerOrganizationRequests = 0
  page.on('request', (request) => { if (new URL(request.url()).pathname === '/api/organizations') managerOrganizationRequests += 1 })
  await page.getByLabel('邮箱').fill(fixture.systemManager.email)
  await page.getByLabel('密码').fill(fixture.systemManager.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.locator('#platform-app-shell')).toBeVisible()
  await expect(page.locator('#app-shell')).toHaveCount(0)
  await expect(page.locator('.page-tabs-list')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '注册审核', exact: true })).toBeVisible()
  // 注册表单的最后一个尺寸是 375px，平台侧栏此时以关闭抽屉形式 inert；先打开后检查受限菜单。
  await page.getByRole('button', { name: '打开导航菜单' }).click()
  const platformNavigation = page.getByRole('navigation', { name: '主菜单' })
  await expect(page).toHaveURL(/#system\/registrations$/)
  await expect(platformNavigation.getByRole('link', { name: '注册审核', exact: true })).toHaveAttribute('aria-current', 'page')
  await expect(platformNavigation.getByRole('link', { name: '订单管理', exact: true })).toHaveCount(0)
  await expect(platformNavigation.getByRole('link', { name: '工作台', exact: true })).toHaveCount(0)
  await expect(platformNavigation.getByRole('link')).toHaveText(['注册审核', '邀请码', '注册设置', '订单自动同步'])
  expect(managerOrganizationRequests).toBe(0)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('button', { name: '打开导航菜单' })).toBeVisible()
  await page.getByRole('tab', { name: /已通过/ }).click()
  const longEmailRow = page.getByRole('row').filter({ hasText: email })
  await expect(longEmailRow).toBeVisible()
  for (const [width, height] of [[1440, 900], [375, 812]]) {
    for (const dark of [false, true]) {
      await page.setViewportSize({ width, height })
      await page.evaluate((enabled) => document.documentElement.classList.toggle('dark', enabled), dark)
      await assertRegistrationRowTextFits(longEmailRow, `long email registration row ${width}px ${dark ? 'dark' : 'light'}`)
    }
  }
  await page.evaluate(() => document.documentElement.classList.remove('dark'))

  await assertPlatformPageLayout(page, '注册审核')
  await clickPlatformNav(page, platformNavigation, '注册设置')
  await assertPlatformPageLayout(page, '注册设置')
  const settingsResponse = await page.evaluate(async () => {
    const response = await fetch('/api/system/registration-settings')
    const body = await response.json()
    return { status: response.status, body }
  })
  expect(settingsResponse.status).toBe(200)
  expect(settingsResponse.body).toMatchObject({ inviteCodesRequired: true, aliyunCaptchaEnabled: false, aliyunCaptchaEnvConfigured: true })
  const aliyunSwitch = page.getByRole('switch').nth(1)
  await aliyunSwitch.click()
  await expect.poll(async () => page.evaluate(async () => fetch('/api/system/registration-settings').then((response) => response.json()).then((body) => body.aliyunCaptchaEnabled))).toBe(true)
  await expect.poll(async () => page.evaluate(async () => fetch('/api/auth/registration-options').then((response) => response.json()).then((body) => body.captchaProvider))).toBe('aliyun_captcha')
  const audit = await page.evaluate(async () => fetch('/api/system/registration-settings/audit').then((response) => response.json()) as Promise<{ events: Array<{ details: { key?: string; oldValue?: boolean; newValue?: boolean } }> }>)
  expect(audit.events.some((event) => event.details.key === 'aliyun_captcha_enabled' && event.details.oldValue === false && event.details.newValue === true)).toBe(true)
  await aliyunSwitch.click()
  await expect.poll(async () => page.evaluate(async () => fetch('/api/system/registration-settings').then((response) => response.json()).then((body) => body.aliyunCaptchaEnabled))).toBe(false)
  const fallbackAudit = await page.evaluate(async () => fetch('/api/system/registration-settings/audit').then((response) => response.json()) as Promise<{ events: Array<{ details: { key?: string; oldValue?: boolean; newValue?: boolean } }> }>)
  expect(fallbackAudit.events.some((event) => event.details.key === 'aliyun_captcha_enabled' && event.details.oldValue === true && event.details.newValue === false)).toBe(true)
  await clickPlatformNav(page, platformNavigation, '订单自动同步')
  await assertPlatformPageLayout(page, '订单自动同步')
  await expect(page.getByRole('region', { name: '订单自动同步设置' }).getByRole('heading', { name: '订单自动同步', exact: true })).toBeVisible()
  const originalOrderSync = await page.evaluate(async () => fetch('/api/system/ozon-order-sync-settings').then((response) => response.json())) as { enabled: boolean; intervalHours: 1 | 2 | 4; windowDays: number }
  expect(originalOrderSync.windowDays).toBe(30)
  expect(Object.keys(originalOrderSync).sort()).toEqual(['enabled', 'intervalHours', 'windowDays'])
  const targetEnabled = !originalOrderSync.enabled
  const targetInterval: 1 | 2 | 4 = originalOrderSync.intervalHours === 4 ? 1 : 4
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
  // 使用 PostgreSQL 自身的时钟作审计下界，避免 E2E VM 与测试库宿主时钟偏差。
  const auditClock = await database.query<{ audit_start: Date }>(`select clock_timestamp() as audit_start`)
  const auditStart = auditClock.rows[0]!.audit_start
  const targetIntervalRadio = page.getByRole('radio', { name: `${targetInterval} 小时` })
  await targetIntervalRadio.click()
  await expect(targetIntervalRadio).toHaveAttribute('aria-checked', 'true')
  const keyboardNextInterval: 1 | 2 | 4 = targetInterval === 4 ? 1 : targetInterval === 1 ? 2 : 4
  await targetIntervalRadio.press('ArrowRight')
  await expect(page.getByRole('radio', { name: `${keyboardNextInterval} 小时` })).toHaveAttribute('aria-checked', 'true')
  await targetIntervalRadio.click()
  const autoSyncSwitch = page.getByRole('switch', { name: '启用全局自动同步' })
  if ((await autoSyncSwitch.getAttribute('aria-checked')) !== String(targetEnabled)) await autoSyncSwitch.click()
  const saveResponse = page.waitForResponse((response) => response.url().endsWith('/api/system/ozon-order-sync-settings') && response.request().method() === 'PUT')
  await page.getByRole('button', { name: '保存设置' }).click()
  expect((await saveResponse).status()).toBe(200)
  await expect.poll(async () => page.evaluate(async () => fetch('/api/system/ozon-order-sync-settings').then((response) => response.json()))).toMatchObject({ enabled: targetEnabled, intervalHours: targetInterval, windowDays: 30 })
  await expect(page.getByText('设置已保存', { exact: false })).toBeVisible()
  const tenantLeak = await page.evaluate(async () => fetch('/api/system/ozon-order-sync-settings').then((response) => response.json()))
  expect(JSON.stringify(tenantLeak)).not.toMatch(/organization|store|order/i)
  const audit = await database.query<{ key: string; old_value: string; new_value: string }>(
    `select details->>'key' as key,details->>'oldValue' as old_value,details->>'newValue' as new_value
     from sellyond.platform_audit_events where action='ozon_order_sync_setting.updated' and created_at >= $1`, [auditStart],
  )
  expect(audit.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: 'ozon_order_sync_enabled' }),
    expect.objectContaining({ key: 'ozon_order_sync_interval_hours' }),
  ]))
  if ((await autoSyncSwitch.getAttribute('aria-checked')) !== String(originalOrderSync.enabled)) await autoSyncSwitch.click()
  const originalIntervalRadio = page.getByRole('radio', { name: `${originalOrderSync.intervalHours} 小时` })
  await originalIntervalRadio.click()
  await expect(originalIntervalRadio).toHaveAttribute('aria-checked', 'true')
  await page.getByRole('button', { name: '保存设置' }).click()
  await expect.poll(async () => page.evaluate(async () => fetch('/api/system/ozon-order-sync-settings').then((response) => response.json()))).toMatchObject({ enabled: originalOrderSync.enabled, intervalHours: originalOrderSync.intervalHours })
  } finally {
    await database.close()
    await admin.put(`${apiOrigin}/api/system/ozon-order-sync-settings`, { headers: { origin: appOrigin }, data: { enabled: originalOrderSync.enabled, intervalHours: originalOrderSync.intervalHours } })
  }
  await clickPlatformNav(page, platformNavigation, '邀请码')
  await assertPlatformPageLayout(page, '邀请码')
  await expect(page).toHaveURL(/#system\/invites$/)
  await expect(page.getByRole('heading', { name: '邀请码', exact: true })).toBeVisible()
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  const freshInviteResponse = await admin.post(`${apiOrigin}/api/system/invite-codes`, {
    headers: { origin: appOrigin }, data: { maxUses: 2, expiresInDays: 7, note: 'Synthetic E2E copy invite' },
  })
  expect(freshInviteResponse.status()).toBe(201)
  const freshInvite = await freshInviteResponse.json() as { inviteCode: { id: string; code: string; code_hint: string } }
  const legacyInviteResponse = await admin.post(`${apiOrigin}/api/system/invite-codes`, {
    headers: { origin: appOrigin }, data: { maxUses: 1, expiresInDays: 7, note: 'Synthetic E2E legacy fallback invite' },
  })
  expect(legacyInviteResponse.status()).toBe(201)
  const legacyInvite = await legacyInviteResponse.json() as { inviteCode: { id: string; code_hint: string } }
  const legacyDatabase = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    await legacyDatabase.query(`update sellyond.invite_codes set code_ciphertext = null where id = $1`, [legacyInvite.inviteCode.id])
  } finally { await legacyDatabase.close() }
  await page.reload()
  const freshInviteRow = page.getByRole('row').filter({ hasText: freshInvite.inviteCode.code })
  await expect(freshInviteRow).toBeVisible()
  const copyInviteButton = freshInviteRow.getByRole('button', { name: `复制邀请码 ${freshInvite.inviteCode.code}` })
  await copyInviteButton.click()
  await expect(copyInviteButton).toHaveText('已复制')
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(freshInvite.inviteCode.code)
  const legacyInviteRow = page.getByRole('row').filter({ hasText: `••••${legacyInvite.inviteCode.code_hint}` })
  await expect(legacyInviteRow).toBeVisible()
  await expect(legacyInviteRow.locator('.registration-admin-legacy-invite')).toHaveAttribute('title', '历史邀请码仅存不可逆摘要，如需完整查看请作废并重新生成')
  await page.goBack()
  await expect(page).toHaveURL(/#system\/order-sync$/)
  await expect(page.getByRole('region', { name: '订单自动同步设置' }).getByRole('heading', { name: '订单自动同步', exact: true })).toBeVisible()
  const businessApi = await page.evaluate(async () => (await fetch('/api/organizations')).status)
  expect(businessApi).toBe(403)
  } finally {
    try {
      const restored = await admin.put(`${apiOrigin}/api/system/registration-settings`, { headers: { origin: appOrigin }, data: { aliyunCaptchaEnabled: false } })
      expect(restored.status()).toBe(200)
    } finally {
      await admin.dispose()
    }
  }
})

test('completes ALTCHA registration, resend, and login retry without crypto.subtle', async ({ page }) => {
  test.setTimeout(90_000)
  const suffix = `${Date.now()}-${randomBytes(6).toString('hex')}`
  const email = `sellyond-e2e-altcha-fallback-${suffix}@example.com`
  const password = `E2e-${randomBytes(18).toString('base64url')}!`
  const wrongPassword = `Wrong-${randomBytes(12).toString('base64url')}!`
  const fixture = JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as {
    inviteCode: string
    systemManager: { email: string; password: string }
  }
  const apiOrigin = `http://127.0.0.1:${process.env.SELLYOND_E2E_API_PORT ?? '8790'}`
  const appOrigin = `http://127.0.0.1:${process.env.SELLYOND_E2E_WEB_PORT ?? '4174'}`

  // LAN HTTP 可能保留 globalThis.crypto 但没有 subtle；验证前端纯 JS SHA-256 兼容路径。
  await setE2eBucket(page, email)
  await page.addInitScript(() => {
    if (!globalThis.crypto) return
    Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: undefined })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '创建账户', exact: true }).click()
  await page.getByLabel('邀请码').fill(fixture.inviteCode)
  await page.getByLabel('姓名').fill('E2E ALTCHA Fallback')
  await page.getByLabel('邮箱').fill(email)
  await page.getByLabel('密码').fill(password)
  const signup = page.waitForResponse((response) => response.url().endsWith('/api/auth/sign-up') && response.request().method() === 'POST')
  await page.getByRole('button', { name: '创建账户', exact: true }).click()
  expect((await signup).status()).toBe(201)

  // 等待 submitAuth 将 verificationEmail 写入状态并渲染重发区域，避免响应事件早于 React 提交。
  await expect(page.getByText(`验证邮件已发送至 ${email}。`)).toBeVisible({ timeout: 30_000 })
  // 首封邮件刚发送时，服务端和页面都保持 60 秒冷却；断言按钮存在但禁用，不能等待或绕过生产冷却。
  const resendButton = page.getByRole('button', { name: /^\d+ 秒后可重发$/ })
  await expect(resendButton).toBeVisible()
  await expect(resendButton).toBeDisabled()
  // 用不存在的合成邮箱验证 email-purpose CAPTCHA fallback；服务端会在找不到账号时安全返回 sent=true，
  // 避免为测试等待真实 60 秒，同时仍经浏览器纯 JS SHA-256、签名 ticket 和 resend API 完整链路。
  const fallbackResend = await page.evaluate(async (resendEmail) => {
    const { sha256Utf8 } = await import('/src/lib/sha256.ts')
    const challengeResponse = await fetch('/api/auth/captcha/challenge?purpose=email')
    const challenge = await challengeResponse.json() as { provider: string; ticket: Record<string, unknown>; challenge?: { nonce: string; difficulty: number } }
    if (challenge.provider !== 'altcha' || !challenge.challenge) throw new Error('email captcha challenge missing')
    let captchaProof = ''
    for (let proof = 0; proof < 2_000_000; proof += 1) {
      const bytes = await sha256Utf8(`${challenge.challenge.nonce}:${proof}`)
      let zeroBits = 0
      for (const byte of bytes) {
        if (byte === 0) zeroBits += 8
        else { zeroBits += Math.clz32(byte) - 24; break }
      }
      if (zeroBits >= challenge.challenge.difficulty) { captchaProof = String(proof); break }
    }
    if (!captchaProof) throw new Error('email captcha proof missing')
    const response = await fetch('/api/auth/resend-verification', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: resendEmail, captchaTicket: challenge.ticket, captchaProof }),
    })
    return { status: response.status, body: await response.json() }
  }, `sellyond-e2e-email-fallback-${suffix}@example.com`)
  expect(fallbackResend).toEqual({ status: 200, body: { sent: true } })

  const codeResponse = await request.newContext()
  const code = await codeResponse.get(`${apiOrigin}/api/auth/e2e/verification-code?email=${encodeURIComponent(email)}`)
    .then((response) => response.json()) as { code: string }
  await codeResponse.dispose()
  for (let index = 0; index < 6; index += 1) await page.getByTestId(`email-code-digit-${index}`).fill(code.code[index]!)
  const verify = page.waitForResponse((response) => response.url().endsWith('/api/auth/verify-email'))
  await page.getByRole('button', { name: '验证邮箱', exact: true }).click()
  expect((await verify).status()).toBe(200)

  const manager = await request.newContext()
  expect((await manager.post(`${apiOrigin}/api/auth/sign-in`, { headers: { origin: appOrigin }, data: fixture.systemManager })).status()).toBe(200)
  const pending = await page.evaluate(async ({ email, password }) => {
    const response = await fetch('/api/auth/sign-in', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) })
    return { status: response.status, body: await response.json() }
  }, { email, password })
  expect(pending).toEqual({ status: 403, body: { error: 'account_pending_approval' } })
  const rows = await manager.get(`${apiOrigin}/api/system/registrations?status=pending_approval`).then((response) => response.json()) as { registrations: Array<{ id: string; email: string }> }
  const registration = rows.registrations.find((row) => row.email === email)
  expect(registration).toBeDefined()
  expect((await manager.post(`${apiOrigin}/api/system/registrations/${registration!.id}/approve`, { headers: { origin: appOrigin }, data: {} })).status()).toBe(200)
  await manager.dispose()

  await page.getByLabel('邮箱').fill(email)
  await page.getByLabel('密码').fill(wrongPassword)
  const failedLogin = page.waitForResponse((response) => response.url().endsWith('/api/auth/sign-in') && response.request().method() === 'POST')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  expect((await failedLogin).status()).toBe(401)
  await page.getByLabel('密码').fill(password)
  // 第一个 400 是服务端要求 CAPTCHA 的预期响应；等待客户端自动求解后真正重试的 200。
  const retriedLogin = page.waitForResponse((response) => response.url().endsWith('/api/auth/sign-in') && response.request().method() === 'POST' && response.status() === 200)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  expect((await retriedLogin).status()).toBe(200)
})

test('rejection refunds one invite use and allows the same email to re-register', async ({ page }) => {
  test.setTimeout(90_000)
  const suffix = `${Date.now()}-${randomBytes(6).toString('hex')}`
  const email = `sellyond-e2e-reregistration-${suffix}@example.com`
  const password = `E2e-${randomBytes(18).toString('base64url')}!`
  const fixture = JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as {
    inviteCode: string
    systemManager: { email: string; password: string }
  }
  const apiOrigin = `http://127.0.0.1:${process.env.SELLYOND_E2E_API_PORT ?? '8790'}`
  const appOrigin = `http://127.0.0.1:${process.env.SELLYOND_E2E_WEB_PORT ?? '4174'}`
  const admin = await request.newContext()
  expect((await admin.post(`${apiOrigin}/api/auth/sign-in`, { headers: { origin: appOrigin }, data: fixture.systemManager })).status()).toBe(200)
  const listInvites = async () => (await admin.get(`${apiOrigin}/api/system/invite-codes`)).json() as Promise<{ inviteCodes: Array<{ codeHint: string; used_count: number }> }>
  const hint = fixture.inviteCode.slice(-4)
  const before = (await listInvites()).inviteCodes.find((invite) => invite.codeHint === hint)?.used_count
  expect(before).toBeDefined()

  async function submitForVerification(displayName: string, inviteCode: string) {
    await page.goto('/')
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await page.getByLabel('邀请码').fill(inviteCode)
    await page.getByLabel('姓名').fill(displayName)
    await page.getByLabel('邮箱').fill(email)
    await page.getByLabel('密码').fill(password)
    const options = await page.evaluate(async () => fetch('/api/auth/registration-options').then((response) => response.json())) as { captchaProvider: string; captchaWidgetStub?: boolean }
    if (options.captchaProvider === 'aliyun_captcha' && options.captchaWidgetStub) {
      await page.getByRole('button', { name: '完成模拟阿里云安全验证' }).click()
    }
    const signup = page.waitForResponse((response) => response.url().endsWith('/api/auth/sign-up'))
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    const response = await signup
    expect(response.status()).toBe(201)
    const body = await response.json() as { user: { id: string } }
    const codeResponse = await request.newContext()
    const codePayload = await codeResponse.get(`${apiOrigin}/api/auth/e2e/verification-code?email=${encodeURIComponent(email)}`)
      .then((result) => result.json()) as { code: string }
    await codeResponse.dispose()
    for (let index = 0; index < 6; index += 1) await page.getByTestId(`email-code-digit-${index}`).fill(codePayload.code[index]!)
    const verify = page.waitForResponse((result) => result.url().endsWith('/api/auth/verify-email'))
    await page.getByRole('button', { name: '验证邮箱' }).click()
    expect((await verify).status()).toBe(200)
    return body.user.id
  }

  const firstUserId = await submitForVerification('E2E Rejected Applicant', fixture.inviteCode)
  const reject = await admin.post(`${apiOrigin}/api/system/registrations/${firstUserId}/reject`, { headers: { origin: appOrigin }, data: { reason: '合成用例拒绝' } })
  expect(reject.status()).toBe(200)
  const afterRefund = (await listInvites()).inviteCodes.find((invite) => invite.codeHint === hint)?.used_count
  expect(afterRefund).toBe(before)
  const rejectedRows = await admin.get(`${apiOrigin}/api/system/registrations?status=rejected`).then((result) => result.json()) as { registrations: Array<{ id: string; rejection_reason: string }> }
  expect(rejectedRows.registrations.find((row) => row.id === firstUserId)?.rejection_reason).toBe('合成用例拒绝')
  const rejectedLogin = await page.evaluate(async ({ email, password }) => {
    const response = await fetch('/api/auth/sign-in', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) })
    return { status: response.status, body: await response.json() }
  }, { email, password })
  expect(rejectedLogin).toEqual({ status: 403, body: { error: 'account_rejected' } })

  const newInviteResponse = await admin.post(`${apiOrigin}/api/system/invite-codes`, {
    headers: { origin: appOrigin }, data: { maxUses: 1, expiresInDays: 7, note: 'Synthetic E2E re-registration invite' },
  })
  expect(newInviteResponse.status()).toBe(201)
  const newInvite = await newInviteResponse.json() as { inviteCode: { code: string; code_hint: string } }
  const reusedUserId = await submitForVerification('E2E Re-registered Applicant', newInvite.inviteCode.code)
  expect(reusedUserId).toBe(firstUserId)
  expect((await admin.post(`${apiOrigin}/api/system/registrations/${reusedUserId}/approve`, { headers: { origin: appOrigin }, data: {} })).status()).toBe(200)
  const newInviteCount = (await listInvites()).inviteCodes.find((invite) => invite.codeHint === newInvite.inviteCode.code_hint)?.used_count
  expect(newInviteCount).toBe(1)
  await page.getByLabel('邮箱').fill(email)
  await page.getByLabel('密码').fill(password)
  const login = page.waitForResponse((response) => response.url().endsWith('/api/auth/sign-in'))
  await page.getByRole('button', { name: '登录', exact: true }).click()
  expect((await login).status()).toBe(200)
  await admin.dispose()
})
