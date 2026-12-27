import { randomBytes } from 'node:crypto'
import { expect, test, type Locator, type Page } from '@playwright/test'

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

test.use({ trace: 'off' })

type Fixture = { admin: { email: string; password: string }; systemManager: { email: string; password: string }; organizationId: string }
const outputDirectory = resolve(process.cwd(), 'test-results/item332-batch3')

async function fixture() {
  return JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
}

async function login(page: Page, identity: 'admin' | 'systemManager' = 'admin') {
  const state = await fixture()
  const credentials = state[identity]
  await page.goto('/')
  await page.getByLabel('邮箱').fill(credentials.email)
  await page.getByLabel('密码').fill(credentials.password)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: 15_000 })
  return state.organizationId
}

async function capture(page: Page, name: string, fullPage: boolean) {
  await page.screenshot({ path: resolve(outputDirectory, `${name}.png`), fullPage })
}


async function measureOuterField(locator: Locator) {
  return locator.evaluate((control) => {
    const group = control.closest<HTMLElement>('[data-slot="input-group"]')
    const shell = group ?? control.closest<HTMLElement>('[data-slot="input-control"], [data-slot="select-trigger"]')
    if (!shell) throw new Error('visible field is missing its outer COSS control shell')
    const rect = shell.getBoundingClientRect()
    const inner = control.getBoundingClientRect()
    return {
      outerSlot: shell.dataset.slot,
      outerSize: shell.dataset.size,
      outerHeight: Math.round(rect.height * 100) / 100,
      outerCenterY: Math.round((rect.top + rect.height / 2) * 100) / 100,
      innerHeight: Math.round(inner.height * 100) / 100,
      innerFontSize: getComputedStyle(control).fontSize,
    }
  })
}

async function geometry(page: Page, route: string, width: number) {
  return page.evaluate(({ route, width }) => {
    const rect = (element: Element) => {
      const box = element.getBoundingClientRect()
      return { height: Math.round(box.height * 100) / 100, centerY: Math.round((box.top + box.height / 2) * 100) / 100 }
    }
    const visible = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].filter((element) => element.getBoundingClientRect().height > 0)
    const fields = visible('[data-size="compact"][data-slot="input-group"], [data-size="compact"][data-slot="input-control"], [data-size="compact"][data-slot="select-trigger"]')
      .filter((element) => !(element.dataset.slot === 'input-control' && element.closest('[data-slot="input-group"]')))
    const inputShells = fields.filter((element) => element.dataset.slot === 'input-control' || element.dataset.slot === 'input-group')
    const innerInputs = inputShells.map((element) => element.querySelector<HTMLElement>('[data-slot="input"]')).filter((element): element is HTMLElement => Boolean(element))
    const buttons = visible('[data-size="compact"][data-slot="button"]')
    const tabs = visible('[data-size="compact"][data-slot="tabs-list"], [data-size="compact"][data-slot="tabs-tab"]')
    return {
      route, width,
      fields: fields.map((element) => ({ slot: element.dataset.slot, ...rect(element), innerInput: element.querySelector<HTMLElement>('[data-slot="input"]') ? rect(element.querySelector<HTMLElement>('[data-slot="input"]')!) : null })), buttons: buttons.map(rect), tabs: tabs.map((element) => ({ slot: element.dataset.slot, ...rect(element) })),
      innerInputHeights: [...new Set(innerInputs.map((element) => Math.round(element.getBoundingClientRect().height * 100) / 100))],
      fieldHeights: [...new Set(fields.map((element) => Math.round(element.getBoundingClientRect().height * 100) / 100))],
      buttonHeights: [...new Set(buttons.map((element) => Math.round(element.getBoundingClientRect().height * 100) / 100))],
      tabsListHeights: [...new Set(tabs.filter((element) => element.dataset.slot === 'tabs-list').map((element) => Math.round(element.getBoundingClientRect().height * 100) / 100))],
      tabHeights: [...new Set(tabs.filter((element) => element.dataset.slot === 'tabs-tab').map((element) => Math.round(element.getBoundingClientRect().height * 100) / 100))],
      switches: visible('[role="switch"]').map(rect),
      viewportWidth: document.documentElement.clientWidth,
      documentWidth: document.documentElement.scrollWidth,
    }
  }, { route, width })
}

test('Item 332 Batch 3 routes use compact shared controls and preserve auth sizing', async ({ page }) => {
  test.setTimeout(180_000)
  await mkdir(outputDirectory, { recursive: true })
  await page.setViewportSize({ width: 1440, height: 900 })

  await page.goto('/')
  await expect(page.getByRole('button', { name: '登录' })).toBeVisible()
  const authGeometry = await page.evaluate(() => {
    const rect = (selector: string) => {
      const element = document.querySelector<HTMLElement>(selector)!
      return element.getBoundingClientRect().height
    }
    return { input: rect('[data-slot="input-control"]'), button: rect('[data-slot="button"]') }
  })
  expect(authGeometry.input).toBeGreaterThanOrEqual(31.5)
  expect(authGeometry.input).toBeLessThanOrEqual(32.5)
  expect(authGeometry.button).toBeGreaterThanOrEqual(35.5)
  expect(authGeometry.button).toBeLessThanOrEqual(40.5)
  await capture(page, 'auth-login-1440-light', false)

  const organizationId = await login(page)
  const setupStepResponses = await page.evaluate(async (orgId) => Promise.all(
    ['organization', 'business', 'members', 'roles'].map(async (stepId) => fetch(`/api/organizations/${orgId}/workbench-setup`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stepId }),
    }).then((response) => response.status)),
  ), organizationId)
  expect(setupStepResponses.every((status) => status === 200)).toBe(true)
  const syntheticSuffix = randomBytes(6).toString('hex')
  await page.goto('/#channels')
  await expect(page.getByRole('tabpanel', { name: '店铺主数据' })).toBeVisible({ timeout: 15_000 })
  await page.getByRole('button', { name: '新增店铺', exact: true }).click()
  await page.getByLabel('店铺显示名称').fill(`Item332 geometry ${syntheticSuffix}`)
  await page.getByLabel('Client ID').fill(`synthetic-client-${syntheticSuffix}`)
  await page.getByLabel('API Key').fill(`synthetic-api-key-${syntheticSuffix}`)
  const channelResponsePromise = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith(`/api/organizations/${organizationId}/channel-accounts/ozon`))
  await page.getByRole('button', { name: '验证并连接' }).click()
  const channelResponse = await channelResponsePromise
  expect(channelResponse.status()).toBe(201)
  const channelPayload = await channelResponse.json() as { account: { id: string } }
  expect(channelPayload.account.id).toMatch(/^[0-9a-f-]{36}$/i)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const routes = [
    ['organization', '组织资料'], ['members', '成员设置'], ['roles', '角色与权限'],
    ['business', '业务参数'], ['settings', '个人设置'],
    ['system/registrations', '注册审核'], ['system/invites', '邀请码'],
    ['system/registration-settings', '注册设置'], ['system/order-sync', '订单自动同步'],
  ] as const
  const measurements: unknown[] = [{ route: 'auth-login', width: 1440, auth: authGeometry }]

  let systemManagerLoggedIn = false
  for (const [route, title] of routes) {
    const needsSystemManager = route.startsWith('system/')
    if (needsSystemManager !== systemManagerLoggedIn) {
      await page.context().clearCookies()
      await login(page, needsSystemManager ? 'systemManager' : 'admin')
      systemManagerLoggedIn = needsSystemManager
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`/#${route}`)
    if (route === 'business') await expect(page.getByTestId('business-parameters-page')).toBeVisible({ timeout: 15_000 })
    else if (route.startsWith('system/')) await expect(page.locator('.registration-admin-screen')).toHaveAttribute('aria-label', title, { timeout: 15_000 })
    else await expect(page.getByRole('heading', { name: title, exact: true }).first()).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-testid="loading-status"]')).toHaveCount(0)
    const desktop = await geometry(page, route, 1440)
    expect(desktop.documentWidth).toBeLessThanOrEqual(desktop.viewportWidth)
    expect(desktop.fieldHeights.every((height) => Math.abs(height - 28) <= 0.5), `${route} compact outer field shell heights`).toBe(true)
    expect(desktop.innerInputHeights.every((height) => Math.abs(height - 26) <= 0.5), `${route} compact inner input heights`).toBe(true)
    expect(desktop.buttonHeights.every((height) => Math.abs(height - 32) <= 0.5), `${route} compact button heights`).toBe(true)
    expect(desktop.tabsListHeights.every((height) => Math.abs(height - 32) <= 0.5), `${route} compact tabs list heights`).toBe(true)
    expect(desktop.tabHeights.every((height) => Math.abs(height - 28) <= 0.5), `${route} compact tab heights`).toBe(true)
    // 直接读取这三个目标 SelectTrigger 的浏览器布局边界，防止共享封装或页面回归到较大尺寸。
    const targetSelect = route === 'members'
      ? page.getByRole('combobox').first()
      : route === 'settings'
        ? page.getByRole('combobox', { name: '登录后的默认页面' })
        : route === 'system/invites'
          ? page.locator('.registration-admin-invite-create [data-slot="select-trigger"]')
          : null
    let targetSelectHeight: number | undefined
    if (targetSelect) {
      await expect(targetSelect).toBeVisible()
      targetSelectHeight = await targetSelect.evaluate((element) => element.getBoundingClientRect().height)
      expect(targetSelectHeight, `${route} target SelectTrigger height`).toBeGreaterThanOrEqual(27.5)
      expect(targetSelectHeight, `${route} target SelectTrigger height`).toBeLessThanOrEqual(28.5)
    }
    measurements.push({ ...desktop, ...(targetSelectHeight === undefined ? {} : { targetSelectHeight }) })
    await capture(page, `${route.replaceAll('/', '-')}-1440-light`, true)

    await page.setViewportSize({ width: 375, height: 900 })
    await page.reload()
    if (route === 'business') await expect(page.getByTestId('business-parameters-page')).toBeVisible({ timeout: 15_000 })
    else if (route.startsWith('system/')) await expect(page.locator('.registration-admin-screen')).toHaveAttribute('aria-label', title, { timeout: 15_000 })
    else await expect(page.getByRole('heading', { name: title, exact: true }).first()).toBeVisible({ timeout: 15_000 })
    const mobile = await geometry(page, route, 375)
    expect(mobile.documentWidth).toBeLessThanOrEqual(mobile.viewportWidth)
    expect(mobile.fieldHeights.every((height) => Math.abs(height - 28) <= 0.5), `${route} mobile compact outer field shells`).toBe(true)
    expect(mobile.innerInputHeights.every((height) => Math.abs(height - 26) <= 0.5), `${route} mobile compact inner inputs`).toBe(true)
    expect(mobile.buttonHeights.every((height) => Math.abs(height - 32) <= 0.5), `${route} mobile compact buttons`).toBe(true)
    measurements.push(mobile)
    await capture(page, `${route.replaceAll('/', '-')}-375-light`, true)
  }


  if (systemManagerLoggedIn) {
    await page.context().clearCookies()
    await login(page, 'admin')
    systemManagerLoggedIn = false
  }

  // Batch 1/2 回归：同时量到可见边框 shell 和内部 input，防止 sm 断点把 26px 内层重新撑到 34px。
  const previousRoutes = [
    ['ozon-orders', '订单管理'], ['ozon-online-products', '在线商品'], ['procurement-orders', '采购单据'],
    ['catalog', '商品主数据'], ['suppliers', '供应商主数据'],
  ] as const
  for (const [route, title] of previousRoutes) {
    for (const width of [1440, 375]) {
      await page.setViewportSize({ width, height: 900 })
      await page.goto(`/#${route}`)
      await expect(page.getByRole('tabpanel', { name: title })).toBeVisible({ timeout: 15_000 })
      await expect(page.locator('[data-testid="loading-status"]')).toHaveCount(0)
      const controls: Locator[] = route === 'ozon-orders'
        ? [page.getByRole('textbox', { name: '搜索订单' }), page.getByRole('combobox', { name: '门店' }), page.getByRole('combobox', { name: '同步周期' })]
        : route === 'ozon-online-products'
          ? [page.getByRole('textbox', { name: '搜索商品' }), page.getByRole('combobox', { name: '门店' }), page.getByRole('combobox', { name: '关联状态' }), page.getByRole('combobox', { name: '商品状态' })]
          : route === 'procurement-orders'
            ? [page.getByLabel('下单日期起'), page.getByLabel('下单日期止'), page.getByLabel('关键词', { exact: true })]
            : route === 'catalog'
              ? [page.getByPlaceholder('搜索商品编码、名称、条码或外部商品编码')]
              : [page.getByPlaceholder('搜索供应商编码、名称或来源平台')]
      const fieldGeometry = []
      for (const control of controls) {
        await expect(control).toBeVisible()
        const measured = await measureOuterField(control)
        expect(measured.outerHeight, `${route} ${width}px ${measured.outerSlot} outer shell`).toBeCloseTo(28, 0)
        expect(Math.abs(measured.outerHeight - 28)).toBeLessThanOrEqual(0.5)
        if (measured.outerSlot !== 'select-trigger') {
          expect(Math.abs(measured.innerHeight - 26), `${route} ${width}px inner input stays inside its shell`).toBeLessThanOrEqual(0.5)
        }
        fieldGeometry.push(measured)
      }
      const result = await geometry(page, `regression-${route}`, width)
      expect(result.documentWidth).toBeLessThanOrEqual(result.viewportWidth)
      measurements.push({ ...result, accessibleOuterFields: fieldGeometry })
    }
  }

  // 文字型主操作是 32px；渠道账号整行和工作台资料链接是卡片导航，不按操作按钮压缩。
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/#channels')
  await expect(page.getByRole('tabpanel', { name: '店铺主数据' })).toBeVisible({ timeout: 15_000 })
  await expect(page.locator('[data-testid="loading-status"]')).toHaveCount(0)
  const channelActions = await page.locator('[data-size="compact"][data-slot="button"]').evaluateAll((elements) => elements.filter((element) => /连接|新增店铺/.test(element.textContent ?? '')).map((element) => ({ text: element.textContent?.trim(), height: element.getBoundingClientRect().height })))
  expect(channelActions.length).toBeGreaterThan(0)
  expect(channelActions.every(({ height }) => Math.abs(height - 32) <= 0.5)).toBe(true)
  const accountRows = await page.locator('.channel-account-row').evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height))
  expect(accountRows.every((height) => height >= 60)).toBe(true)
  await page.goto('/#workbench')
  await expect(page.getByRole('tabpanel', { name: '工作台' })).toBeVisible()
  // setupStepResponses 完成后等待服务端进度反映为看板模式，再检查异步渲染的资料链接。
  await expect(page.getByTestId('workbench-dashboard')).toBeVisible()
  const workbenchLinkLocator = page.locator('.workbench-complete-name [data-slot="button"]')
  await expect(workbenchLinkLocator.first()).toBeVisible()
  const workbenchLinks = await workbenchLinkLocator.evaluateAll((elements) => elements.map((element) => ({ height: element.getBoundingClientRect().height, variant: element.getAttribute('data-variant'), className: element.className })))
  expect(workbenchLinks.length).toBeGreaterThan(0)
  expect(workbenchLinks.every(({ className }) => className.includes('h-auto') && className.includes('p-0'))).toBe(true)
  measurements.push({ route: 'channel-action-and-card-navigation', width: 1440, channelActions, accountRows, workbenchLinks })

  await page.context().clearCookies()
  await login(page, 'systemManager')
  systemManagerLoggedIn = true
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/#system/registration-settings')
  await expect(page.locator('.registration-admin-screen')).toHaveAttribute('aria-label', '注册设置')
  await page.locator('html').evaluate((element) => element.classList.add('dark'))
  await capture(page, 'system-registration-settings-1440-dark', true)
  await page.locator('html').evaluate((element) => element.classList.remove('dark'))
  await page.context().clearCookies()
  await login(page, 'admin')
  systemManagerLoggedIn = false
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/#business')
  await expect(page.getByTestId('business-parameters-page')).toBeVisible()
  await capture(page, 'business-1280-light', true)

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/#roles')
  await expect(page.getByRole('heading', { name: '角色与权限' })).toBeVisible()
  await page.getByLabel('变更原因（必填）').fill('几何验证后放弃此草稿')
  await page.getByRole('button', { name: '放弃更改' }).first().click()
  const discardDialog = page.getByRole('alertdialog')
  await expect(discardDialog).toBeVisible()
  await capture(page, 'roles-discard-dialog-1440-light', true)
  await discardDialog.getByRole('button', { name: '放弃更改' }).click()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)

  await writeFile(resolve(outputDirectory, 'geometry.json'), `${JSON.stringify({ measurements }, null, 2)}\n`)
})
