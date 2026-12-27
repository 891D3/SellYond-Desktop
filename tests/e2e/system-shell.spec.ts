import { expect, test, type Locator, type Page } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import {
  e2eResponseTimeout,
  completeRegistration,
  expectSuccessAfterResponse,
  setE2eBucket,
  waitForApiResponse,
} from './helpers'

type Fixture = {
  admin: { email: string; password: string; userId: string }
  member: { email: string; password: string; userId: string }
  organizationId: string
  memberOrganizationId: string
  adminMembershipId: string
  memberMembershipId: string
  inviteCode: string
}

const apiOrigin = `http://127.0.0.1:${process.env.SELLYOND_E2E_API_PORT ?? '8790'}`

let fixture: Fixture

test.beforeEach(async ({ page }, testInfo) => {
  await setE2eBucket(page, `system-shell-${testInfo.testId}-${randomBytes(8).toString('hex')}`)
})

test.beforeAll(async () => {
  fixture = JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
})

// 将浏览器计算出的 RGB 颜色转换为 WCAG 相对亮度，用于验证真实渲染后的文字对比度。
function relativeLuminance(color: string) {
  const channels = color.match(/\d+(?:\.\d+)?/g)?.slice(0, 3).map(Number)
  if (!channels || channels.length !== 3) throw new Error(`无法解析颜色：${color}`)
  const [red, green, blue] = channels.map((channel) => {
    const normalized = channel / 255
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

// 校验普通文本是否达到 WCAG AA 的 4.5:1，并确认侧栏版本在目标状态下真实可见。
async function expectSidebarVersionContrast(version: Locator) {
  await expect(version).toBeVisible()
  const rendered = await version.evaluate((node) => {
    const sidebar = node.closest('.sidebar')
    if (!sidebar) throw new Error('侧栏版本文字不在侧栏内')
    const versionStyle = getComputedStyle(node)
    // COSS 主题使用 oklch 等现代色彩语法，先借助 1×1 画布把计算值归一为 sRGB 通道，再交给亮度计算。
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) throw new Error('无法创建颜色归一化画布')
    const toRgb = (color: string) => {
      context.clearRect(0, 0, 1, 1)
      context.fillStyle = color
      context.fillRect(0, 0, 1, 1)
      const [red, green, blue] = context.getImageData(0, 0, 1, 1).data
      return `rgb(${red}, ${green}, ${blue})`
    }
    return {
      color: toRgb(versionStyle.color),
      background: toRgb(getComputedStyle(sidebar).backgroundColor),
      fontSize: versionStyle.fontSize,
    }
  })
  const foreground = relativeLuminance(rendered.color)
  const background = relativeLuminance(rendered.background)
  const contrast = (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)

  expect(rendered.fontSize).toBe('11px')
  expect(contrast).toBeGreaterThanOrEqual(4.5)
}

// 计算文字与其实际渲染背景的 WCAG 对比度：从文字节点向上收集背景色，直到遇到完全不透明的背景，
// 再在 1×1 画布上自底向上叠加这些背景与文字颜色，得到真实合成后的 sRGB 值。
// COSS 主题的悬停/高亮背景是半透明黑（如 4%），颜色也可能以 oklch/color-mix 计算，
// 因此不能只取第一个非透明背景的 RGB 通道，否则半透明黑会被误当成纯黑、oklch 也无法解析。
async function measureTextContrast(text: Locator) {
  await expect(text).toBeVisible()
  const rendered = await text.evaluate((node) => {
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) throw new Error('无法创建颜色合成画布')
    // 收集从文字节点到根节点之间带透明度的背景色；遇到完全不透明的背景即停止向上查找。
    const layers: string[] = []
    let current: Element | null = node
    while (current) {
      const color = getComputedStyle(current).backgroundColor
      context.clearRect(0, 0, 1, 1)
      context.fillStyle = color
      context.fillRect(0, 0, 1, 1)
      const alpha = context.getImageData(0, 0, 1, 1).data[3]
      if (alpha > 0) layers.push(color)
      if (alpha === 255) break
      current = current.parentElement
    }
    // 先铺白色页面底，再从最外层背景依次叠加到最内层，模拟浏览器的真实合成结果。
    const composite = (colors: string[]) => {
      context.clearRect(0, 0, 1, 1)
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, 1, 1)
      for (const color of colors) {
        context.fillStyle = color
        context.fillRect(0, 0, 1, 1)
      }
      const [red, green, blue] = context.getImageData(0, 0, 1, 1).data
      return `rgb(${red}, ${green}, ${blue})`
    }
    const backgroundLayers = [...layers].reverse()
    return {
      background: composite(backgroundLayers),
      // 文字颜色同样可能带透明度，叠加在已合成的背景之上再取值。
      color: composite([...backgroundLayers, getComputedStyle(node).color]),
    }
  })
  const foreground = relativeLuminance(rendered.color)
  const background = relativeLuminance(rendered.background)
  return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)
}

// 断言菜单内次要文字在当前交互状态下达到 WCAG AA 普通文字的 4.5:1。
async function expectTextContrastAA(text: Locator, state: string) {
  const contrast = await measureTextContrast(text)
  expect(contrast, `${state} 对比度 ${contrast.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5)
}

async function login(page: Page, account: Fixture['admin'] | Fixture['member'], expectedHeading?: string) {
  await page.goto('/')
  await page.getByLabel('邮箱').fill(account.email)
  await page.getByLabel('密码').fill(account.password)
  await page.getByRole('button', { name: '登录' }).click()
  if (expectedHeading) await expect(page.getByRole('heading', { name: expectedHeading })).toBeVisible()
  else await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: 15_000 })
}

async function logout(page: Page) {
  await page.getByTestId('profile-menu-trigger').click()
  await page.getByRole('menuitem', { name: '退出登录' }).click()
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
}

/** 分组菜单默认收起；端到端用例先展开对应组，再通过真实菜单链接导航。 */
async function openNavigationPage(page: Page, label: string) {
  if (label === '工作台') {
    await page.getByRole('navigation', { name: '主菜单' }).getByRole('link', { name: label, exact: true }).click()
    return
  }
  const menuLabel = label === '成员' ? '成员设置' : label
  const group = ['商品主数据', '供应商主数据', '店铺主数据'].includes(menuLabel)
    ? '主数据管理'
    : menuLabel === '采购单据' ? '采购管理' : '设置'
  const groupButton = page.getByRole('button', { name: group, exact: true })
  if (await groupButton.getAttribute('aria-expanded') !== 'true') await groupButton.click()
  await page.getByRole('navigation', { name: '主菜单' }).getByRole('link', { name: menuLabel, exact: true }).click()
}

/** 新建组织提交后等待真实响应，并确认落到工作台引导。 */
async function submitNewOrganization(page: Page, name: string) {
  const responsePromise = waitForApiResponse(page, 'POST', '/api/organizations')
  await page.getByLabel('组织名称').fill(name)
  await page.getByRole('main').getByRole('button', { name: '创建组织', exact: true }).click()
  const response = await responsePromise
  expect(response.status()).toBe(201)
  const organization = (await response.json()) as { organization: { id: string } }
  await expect(page.getByTestId('workbench-setup')).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByTestId('breadcrumb')).toContainText(name)
  return organization.organization.id
}

/** 普通资料保存回归从已完成引导的组织开始，避免覆盖首次设置流程。 */
async function completeOrganizationSetup(page: Page, organizationId: string) {
  const path = `/api/organizations/${organizationId}/workbench-setup`
  for (const stepId of ['organization', 'business', 'members', 'roles']) {
    await page.evaluate(async ({ path, stepId }) => {
      const response = await fetch(path, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stepId }) })
      if (!response.ok) throw new Error(`初始化步骤 ${stepId} 保存失败：${response.status}`)
    }, { path, stepId })
  }
  await page.reload()
}

/** 已挂载面板使用可见的业务数据状态确认缓存可用，不伪造请求响应。 */
async function expectCachedMembersVisible(page: Page) {
  await expect(page.getByRole('heading', { name: '成员设置', exact: true })).toBeVisible()
  await expect(page.getByRole('cell', { name: /E2E Member/ })).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByText(/\d+ 位成员/)).toBeVisible()
  await expect(page.getByText('0 位成员')).toHaveCount(0)
  await expect(page.getByRole('main').getByText('正在读取成员…')).toHaveCount(0)
}

/** 首次进入成员页必须收到真实列表响应；已挂载面板直接验证缓存后的业务数据状态。 */
async function openMembersAndWaitForResponse(page: Page, organizationId: string, expectResponse = true) {
  const membersResponse = expectResponse
    ? waitForApiResponse(page, 'GET', `/api/organizations/${organizationId}/members`)
    : null
  await openNavigationPage(page, '成员设置')
  if (membersResponse) {
    expect((await membersResponse).status()).toBe(200)
  }
  await expectCachedMembersVisible(page)
}

/** 角色能力页以配置请求完成为加载门槛；慢数据库下不能用固定 5 秒判断页面是否就绪。 */
async function openRoleCapabilitiesAndWait(page: Page, organizationId: string) {
  const responsePromise = waitForApiResponse(page, 'GET', `/api/organizations/${organizationId}/role-capabilities`)
  await openNavigationPage(page, '角色与权限')
  expect((await responsePromise).status()).toBe(200)
  await expect(page.getByText(/能力目录 v2/)).toBeVisible({ timeout: e2eResponseTimeout })
}

/** 校验移动端控件不会触发 iOS 聚焦缩放，并确认整页没有横向溢出。 */
async function expectMobileFormControlsToPreventZoom(page: Page, controls: Locator[]) {
  for (const control of controls) {
    const fontSize = await control.evaluate((node) => Number.parseFloat(getComputedStyle(node).fontSize))
    expect(fontSize).toBeGreaterThanOrEqual(16)
  }
  const hasHorizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  expect(hasHorizontalOverflow).toBe(false)
}

// 校验移动端关键操作的命中区域同时达到最小触控宽高，避免视觉尺寸合格但实际易误触。
async function expectMinimumTouchSize(targets: Locator[]) {
  for (const target of targets) {
    const box = await target.boundingBox()
    expect(box).not.toBeNull()
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(44)
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44)
  }
}

// 提示条操作必须走 COSS AlertAction 插槽；检查桌面和移动端渲染时按钮仍是紧凑控件，
// 且作为 Alert 的同级子项存在，不会被 AlertDescription 的纵向内容布局拉伸。
async function expectAlertActionLayout(alert: Locator, buttonName: string) {
  const action = alert.locator(':scope > [data-slot="alert-action"]')
  const button = action.getByRole('button', { name: buttonName })
  await expect(action).toBeVisible()
  await expect(button).toBeVisible()
  const layout = await alert.evaluate((node) => {
    const actionNode = node.querySelector<HTMLElement>(':scope > [data-slot="alert-action"]')
    const description = node.querySelector<HTMLElement>('[data-slot="alert-description"]')
    const actionButton = actionNode?.querySelector('button')
    if (!actionNode || !description || !actionButton) throw new Error('提示条缺少 COSS AlertAction 组合')
    return {
      display: getComputedStyle(node).display,
      actionIsSibling: actionNode.parentElement === node,
      buttonIsOutsideDescription: !description.contains(actionButton),
      actionWidth: actionNode.getBoundingClientRect().width,
      alertWidth: node.getBoundingClientRect().width,
    }
  })
  expect(layout.display).toBe('grid')
  expect(layout.actionIsSibling).toBe(true)
  expect(layout.buttonIsOutsideDescription).toBe(true)
  expect(layout.actionWidth).toBeGreaterThan(0)
  expect(layout.actionWidth).toBeLessThan(layout.alertWidth / 2)
}

test('renders the four-step workbench guide responsively while navigation groups start collapsed', async ({ page }) => {
  await login(page, fixture.admin)
  const guide = page.getByTestId('workbench-setup')
  const setupPath = `/api/organizations/${fixture.organizationId}/workbench-setup`
  const setupState = await page.evaluate(async (path) => (await fetch(path)).json(), setupPath) as { setup: { completedSteps: string[] } }
  await expect(page.getByRole('heading', { name: '初始化引导', exact: true })).toBeVisible()
  await expect(page.getByText('状态一：', { exact: true })).toHaveCount(0)
  await expect(page.getByText('新注册组织', { exact: true })).toBeVisible()
  await expect(page.getByText('组织已创建，请先设置以下信息，完成后就可以开始使用系统了。', { exact: true })).toBeVisible()
  await expect(page.locator('.page-heading')).toHaveCount(0)
  await expect(guide.getByTestId('setup-progress-count')).toHaveText(`${setupState.setup.completedSteps.length} / 4 已完成`)
  // 回归 Issue #117：引导态只能有应用壳一个 main 地标，DOM 中也不能残留嵌套 main。
  await expect(page.getByRole('main')).toHaveCount(1)
  await expect(page.locator('main')).toHaveCount(1)
  await expect(page.locator('main main')).toHaveCount(0)
  await expect(guide.getByTestId('setup-step')).toHaveCount(4)
  const nav = page.getByRole('navigation', { name: '主菜单' })
  const workbenchLink = nav.getByRole('link', { name: '工作台', exact: true })
  const catalogToggle = nav.getByRole('button', { name: '主数据管理', exact: true })
  const settingsToggle = nav.getByRole('button', { name: '设置', exact: true })
  await expect(catalogToggle).toHaveAttribute('aria-expanded', 'false')
  await expect(settingsToggle).toHaveAttribute('aria-expanded', 'false')
  // 一级菜单共用 COSS 侧栏按钮后，行高和文字起点保持一致。
  const primaryGeometry = await Promise.all([workbenchLink, catalogToggle, settingsToggle].map((item) => item.evaluate((element) => {
    const label = element.querySelector<HTMLElement>(':scope > span')
    if (!label) throw new Error('一级菜单缺少可见标签')
    const rect = element.getBoundingClientRect()
    return { height: rect.height, labelLeft: label.getBoundingClientRect().left }
  })))
  expect(new Set(primaryGeometry.map(({ height }) => height)).size).toBe(1)
  expect(Math.max(...primaryGeometry.map(({ labelLeft }) => labelLeft)) - Math.min(...primaryGeometry.map(({ labelLeft }) => labelLeft))).toBeLessThanOrEqual(1)
  const brandCaption = page.locator('.brand-caption')
  await expect(brandCaption).toHaveText('跨境业务系统')
  await expect(brandCaption).toHaveCSS('text-align', 'center')
  await expect(brandCaption).toHaveCSS('font-size', '10px')
  await expect(brandCaption).toHaveCSS('margin-top', '-2px')
  await expect(page.locator('.sidebar-toggle')).toHaveCSS('width', '32px')
  await expect(page.locator('.sidebar-toggle')).toHaveCSS('height', '32px')
  await expect(page.locator('.sidebar-toggle')).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)')
  await catalogToggle.click()
  const submenu = page.locator('#catalog-submenu')
  await expect(submenu).toBeVisible()
  const hierarchy = await submenu.evaluate((element) => {
    const line = getComputedStyle(element)
    const label = element.querySelector<HTMLElement>('.nav-link-sub > span')
    const groupIcon = document.querySelector<HTMLElement>('.nav-group-toggle .nav-icon')
    if (!label || !groupIcon) throw new Error('导航层级对齐节点缺失')
    const lineX = element.getBoundingClientRect().left + Number.parseFloat(line.borderLeftWidth) / 2
    const icon = groupIcon.getBoundingClientRect()
    return { borderWidth: line.borderLeftWidth, lineCenter: lineX, labelLeft: label.getBoundingClientRect().left, groupIconCenter: icon.left + icon.width / 2, primaryLabelLeft: document.querySelector<HTMLElement>('.nav-link:not(.nav-link-sub) > span')?.getBoundingClientRect().left ?? 0 }
  })
  expect(hierarchy.borderWidth).toBe('1px')
  expect(Math.abs(hierarchy.lineCenter - hierarchy.groupIconCenter)).toBeLessThanOrEqual(1)
  expect(Math.abs(hierarchy.labelLeft - hierarchy.primaryLabelLeft)).toBeLessThanOrEqual(1)

  for (const width of [1440, 1024, 375]) {
    await page.setViewportSize({ width, height: 900 })
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
    expect(overflow, `${width}px 视口不应产生横向滚动`).toBe(false)
    const rows = await guide.getByTestId('setup-step').evaluateAll((elements) => elements.map((row) => Math.round(row.getBoundingClientRect().height)))
    expect(rows).toHaveLength(4)
    expect(rows.every((height) => height > 0)).toBe(true)
  }
  // 固定 1440×900 视口留存正式引导态截图，便于和评审原型逐项核对。
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.screenshot({ path: 'docs/prototypes/workbench-parity/implementation-setup-1440x900.png' })

  // 与独立评审原型在相同视口截取引导态，便于直接复核正式实现与原型的差异。
  await page.goto('/prototype.html#workbench')
  await page.locator('.prototype-workbench-section').first().scrollIntoViewIfNeeded()
  await page.screenshot({ path: 'docs/prototypes/workbench-parity/prototype-setup-1440x900.png' })
})

test('persists Admin workbench setup per organization and hides it from Members', async ({ page }) => {
  test.setTimeout(60_000)
  await login(page, fixture.admin)
  const guide = page.getByTestId('workbench-setup')
  const setupPath = `/api/organizations/${fixture.organizationId}/workbench-setup`
  const initialState = await page.evaluate(async (path) => (await fetch(path)).json(), setupPath) as { setup: { completed: boolean; completedSteps: string[]; visitedSteps: string[] } }
  const firstStep = guide.getByTestId('setup-step').filter({ hasText: '完善组织资料' })
  await firstStep.getByRole('button', { name: '去设置' }).click()
  await expect(page).toHaveURL(/#organization$/)
  const savedState = await page.evaluate(async (path) => (await fetch(path)).json(), setupPath) as { setup: { completed: boolean; completedSteps: string[]; visitedSteps: string[] } }
  expect(savedState.setup.visitedSteps).toEqual(initialState.setup.visitedSteps)
  expect(savedState.setup.completedSteps).toEqual(initialState.setup.completedSteps)
  expect(savedState.setup.completed).toBe(initialState.setup.completed)

  await page.reload()
  await openNavigationPage(page, '工作台')
  await expect(page.getByTestId('setup-progress-count')).toHaveText(`${initialState.setup.completedSteps.length} / 4 已完成`)

  const otherTenantStatus = await page.evaluate(async (organizationId) => (
    await fetch(`/api/organizations/${organizationId}/workbench-setup`)
  ).status, fixture.memberOrganizationId)
  // 未加入的组织统一返回 403；响应不区分该组织是否存在，避免泄漏租户信息。
  expect(otherTenantStatus).toBe(403)
  await logout(page)
  await login(page, fixture.member)
  await expect(page.getByTestId('workbench-setup')).toHaveCount(0)
  const memberStatus = await page.evaluate(async (organizationId) => (
    await fetch(`/api/organizations/${organizationId}/workbench-setup`)
  ).status, fixture.organizationId)
  expect(memberStatus).toBe(403)
})

test('keeps completed setup pages in maintenance mode while the overall setup is partial or complete', async ({ page }) => {
  test.setTimeout(60_000)
  // 该用例会完整推进初始化并修改编码前缀/角色能力；使用独立账号与组织，避免污染后续共享 fixture。
  const suffix = `${process.env.CI ? 'ci' : 'local'}-${Date.now()}-${randomBytes(6).toString('hex')}`
  const email = `sellyond-e2e-setup-maintenance-${suffix}@example.com`
  await completeRegistration(page, {
    email,
    password: `E2e-${randomBytes(18).toString('base64url')}!`,
    displayName: 'E2E Setup Maintenance Admin',
  })
  const organizationId = await submitNewOrganization(page, `E2E Setup Maintenance ${suffix}`)
  const setupPath = `/api/organizations/${organizationId}/workbench-setup`
  const completeStep = async (stepId: string) => {
    const status = await page.evaluate(async ({ path, stepId }) => (await fetch(path, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stepId }),
    })).status, { path: setupPath, stepId })
    expect(status).toBe(200)
    await page.reload()
  }

  // Business 已完成但引导整体未完成：编辑保存应持久化并留在当前页，不显示引导默认确认。
  await completeStep('business')
  await openNavigationPage(page, '业务参数')
  await expect(page.getByText('保存当前业务参数，或确认使用默认配置')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '确认使用默认配置并返回工作台' })).toHaveCount(0)
  // 编码前缀只接受大写字母；将随机十六进制中的数字映射为字母，确保保存值与回读值完全一致。
  const productPrefix = `QA${randomBytes(3).toString('hex').replace(/[0-9]/g, (digit) => String.fromCharCode(65 + Number(digit))).toUpperCase()}`
  await page.getByLabel('商品编码前缀').fill(productPrefix)
  await expectSuccessAfterResponse(page, 'PUT', `/api/organizations/${organizationId}/business-parameters/codes`,
    () => page.getByRole('button', { name: '保存配置' }).click(), '业务参数已保存。')
  await expect(page).toHaveURL(/#business$/)
  const savedCodes = await page.evaluate(async (organizationId) => (await fetch(`/api/organizations/${organizationId}/business-parameters/codes`)).json(), organizationId) as { config: { productPrefix: string } }
  expect(savedCodes.config.productPrefix).toBe(productPrefix)

  // Organization 已完成且整体仍未完成：普通组织资料保存不触发 onboarding 跳转。
  await completeStep('organization')
  await openNavigationPage(page, '组织资料')
  await expect(page.getByText('保存组织资料后将完成此初始化步骤')).toHaveCount(0)
  const description = `已完成步骤维护 ${Date.now()}`
  await page.getByLabel('组织说明').fill(description)
  await expectSuccessAfterResponse(page, 'PATCH', `/api/organizations/${organizationId}`,
    () => page.getByRole('button', { name: '保存资料' }).click(), '组织资料已保存。')
  await expect(page).toHaveURL(/#organization$/)
  const savedOrganization = await page.evaluate(async (organizationId) => (await fetch(`/api/organizations/${organizationId}`)).json(), organizationId) as { organization: { description: string } }
  expect(savedOrganization.organization.description).toBe(description)

  // Roles 已完成：引导确认控件隐藏；实际权限保存仍停留在角色页。
  await completeStep('roles')
  await openNavigationPage(page, '角色与权限')
  await expect(page.getByText('完成角色权限检查后，请点击页面底部的确认按钮返回工作台')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '确认默认权限并返回工作台' })).toHaveCount(0)
  const memberCapability = page.getByRole('switch', { name: '允许 Member：查看成员清单' })
  await memberCapability.click()
  await page.getByLabel('变更原因（必填）').fill('回归测试：调整已完成角色步骤的权限')
  await expectSuccessAfterResponse(page, 'PATCH', `/api/organizations/${organizationId}/role-capabilities/member`,
    () => page.getByRole('button', { name: '保存权限变更' }).click(), '权限已保存。Member 将在下一次请求时按新权限访问。')
  await expect(page).toHaveURL(/#roles$/)

  // 全部完成后业务维护仍隐藏所有 onboarding 提示/确认，并留在业务页。
  await completeStep('members')
  await openNavigationPage(page, '业务参数')
  await expect(page.getByText('保存当前业务参数，或确认使用默认配置')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '确认使用默认配置并返回工作台' })).toHaveCount(0)
  const supplierPrefix = `V${randomBytes(3).toString('hex').replace(/[0-9]/g, (digit) => String.fromCharCode(65 + Number(digit))).toUpperCase()}`
  await page.getByLabel('供应商编码前缀').fill(supplierPrefix)
  await expectSuccessAfterResponse(page, 'PUT', `/api/organizations/${organizationId}/business-parameters/codes`,
    () => page.getByRole('button', { name: '保存配置' }).click(), '业务参数已保存。')
  await expect(page).toHaveURL(/#business$/)
})

test('shows a branded animated loading graphic while catalog data is being read', async ({ page }) => {
  await login(page, fixture.admin)
  await page.route('**/api/organizations/*/suppliers', async (route) => {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 700))
    await route.continue()
  })
  await page.getByRole('button', { name: '主数据管理', exact: true }).click()
  await page.getByRole('link', { name: '商品主数据', exact: true }).click()

  // hash 切换后旧 tabpanel 可能仍保留在 DOM 中；只在当前商品主数据面板内查找加载反馈。
  const catalogPanel = page.getByRole('tabpanel', { name: '商品主数据' })
  const loadingStatus = catalogPanel.getByTestId('loading-status')
  const loadingGraphic = catalogPanel.getByTestId('loading-status-graphic')
  await expect(loadingStatus).toBeVisible()
  await expect(loadingStatus).toHaveAttribute('aria-live', 'polite')
  await expect(loadingStatus).toContainText('正在读取主数据…')
  await expect(loadingGraphic.locator('.loading-status-orbit-primary')).toHaveCSS('animation-name', 'spin')
  await expect(loadingGraphic.locator('.loading-status-orbit-secondary')).toHaveCSS('animation-name', 'spin')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(loadingGraphic.locator('.loading-status-orbit-primary')).toHaveCSS('animation-name', 'none')
  await expect(loadingGraphic.locator('.loading-status-orbit-secondary')).toHaveCSS('animation-name', 'none')
  await expect(page).toHaveURL(/#catalog$/)
})

test('authenticates, persists organization and personal settings, and enforces member permissions', async ({ page }) => {
  // 该用例覆盖完整管理流程并多次切换账号；为慢速局域网 VM 保留独立的总时限预算。
  test.setTimeout(90_000)
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
  await login(page, fixture.admin)
  await expect(page.getByTestId('organization-switcher')).toHaveCount(0)

  await expect(page.getByTestId('workbench-setup')).toBeVisible()
  const setupCard = page.getByTestId('workbench-setup')
  await expect(setupCard.getByTestId('setup-progress-count')).toHaveText(/\d+ \/ 4 已完成/)
  const toggleBox = await page.getByRole('button', { name: '收起侧边栏' }).boundingBox()
  const crumbBox = await page.getByTestId('breadcrumb').boundingBox()
  const sidebarBox = await page.getByTestId('app-sidebar').boundingBox()
  expect(toggleBox).not.toBeNull()
  expect(crumbBox).not.toBeNull()
  expect(sidebarBox).not.toBeNull()
  expect(Math.abs((toggleBox?.y ?? 0) + (toggleBox?.height ?? 0) / 2 - ((crumbBox?.y ?? 0) + (crumbBox?.height ?? 0) / 2))).toBeLessThan(3)
  expect(Math.abs((toggleBox?.x ?? 0) + (toggleBox?.width ?? 0) / 2 - (sidebarBox?.width ?? 0))).toBeLessThan(3)
  await page.screenshot({ path: 'test-results/e2e-workbench.png', fullPage: true })
  await openNavigationPage(page, '角色与权限')
  await expect(page.getByRole('tab', { name: /Member 权限配置/ })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('heading', { name: 'Member（组织成员）' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Admin（组织管理员）' })).toBeHidden()
  await expect(page.getByText('SystemManager', { exact: true })).toHaveCount(0)
  await openMembersAndWaitForResponse(page, fixture.organizationId, false)
  await expect(page.getByRole('cell', { name: /E2E Member/ })).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByText(/\d+ 位成员/)).toBeVisible()
  await expect(page.getByText('0 位成员')).toHaveCount(0)
  await page.screenshot({ path: 'test-results/e2e-members.png', fullPage: true })

  const memberRow = page.getByRole('row').filter({ hasText: 'E2E Member' })
  const memberRole = page.getByRole('combobox', { name: 'E2E Member角色' })
  await memberRole.click()
  await page.getByRole('option', { name: 'Admin', exact: true }).click()
  await expectSuccessAfterResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/members/${fixture.memberMembershipId}`,
    () => memberRow.getByRole('button', { name: '保存角色' }).click(), '成员信息已更新。')
  await expect(memberRole).toContainText('Admin')
  await memberRole.click()
  await page.getByRole('option', { name: 'Member', exact: true }).click()
  await expectSuccessAfterResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/members/${fixture.memberMembershipId}`,
    () => memberRow.getByRole('button', { name: '保存角色' }).click(), '成员信息已更新。')

  await expectSuccessAfterResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/members/${fixture.memberMembershipId}`,
    () => memberRow.getByRole('button', { name: '停用' }).click(), '成员信息已更新。')
  await expect(page.locator('tbody')).toContainText('已停用')
  await expectSuccessAfterResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/members/${fixture.memberMembershipId}`,
    () => memberRow.getByRole('button', { name: '恢复' }).click(), '成员信息已更新。')
  await expect(page.locator('tbody')).toContainText('活跃')

  const lastAdminAttempt = await page.evaluate(async ({ organizationId, membershipId }) => {
    const response = await fetch(`/api/organizations/${organizationId}/members/${membershipId}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'member' }),
    })
    return response.status
  }, { organizationId: fixture.organizationId, membershipId: fixture.adminMembershipId })
  expect(lastAdminAttempt).toBe(409)

  const otherTenantStatus = await page.evaluate(async (organizationId) => (await fetch(`/api/organizations/${organizationId}`)).status, fixture.memberOrganizationId)
  expect(otherTenantStatus).toBe(404)

  await completeOrganizationSetup(page, fixture.organizationId)
  await openNavigationPage(page, '组织资料')
  await page.getByLabel('组织名称').fill('SellYond E2E Updated Organization')
  await page.getByLabel('官方网站').fill('https://example.com/e2e')
  await page.getByLabel('组织说明').fill('仅用于 SellYond 自动化验证。')
  await expectSuccessAfterResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}`,
    () => page.getByRole('button', { name: '保存资料' }).click(), '组织资料已保存。')
  await page.screenshot({ path: 'test-results/e2e-organization.png', fullPage: true })
  await openNavigationPage(page, '工作台')
  await expect(page.getByTestId('workbench-dashboard')).toBeVisible()
  await page.reload()
  await openNavigationPage(page, '成员设置')
  await expect(page.getByRole('heading', { name: '成员设置' })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await openNavigationPage(page, '组织资料')
  await expect(page.getByText('组织资料已保存。')).toHaveCount(0)
  await page.reload()
  await openNavigationPage(page, '组织资料')
  await expect(page.getByLabel('组织名称')).toHaveValue('SellYond E2E Updated Organization')

  const profileButton = page.getByTestId('profile-menu-trigger')
  await profileButton.focus()
  await page.keyboard.press('ArrowDown')
  const profileMenu = page.getByRole('menu', { name: '个人菜单' })
  await expect(profileMenu).toBeVisible()
  await expect(profileButton).toHaveAttribute('aria-haspopup', 'menu')
  await expect(profileButton).toHaveAttribute('aria-expanded', 'true')
  await expect(profileMenu.getByRole('menuitem', { name: '个人设置' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(profileMenu).toHaveCount(0)
  await expect(profileButton).toBeFocused()
  await expect(profileButton).toHaveAttribute('aria-expanded', 'false')

  await profileButton.click()
  await expect(profileMenu).toBeVisible()
  await page.getByTestId('breadcrumb').click()
  await expect(profileMenu).toHaveCount(0)
  await expect(profileButton).toHaveAttribute('aria-expanded', 'false')

  await profileButton.click()
  await expect(profileMenu).toBeVisible()
  await page.screenshot({ path: 'test-results/e2e-user-menu.png', fullPage: true })
  await page.getByRole('menuitem', { name: '个人设置' }).click()
  await page.getByLabel('显示名称').fill('E2E Admin Updated')
  const startPageSelect = page.getByRole('combobox', { name: '登录后的默认页面' })
  await startPageSelect.click()
  await page.getByRole('option', { name: '组织资料', exact: true }).click()
  await expect(startPageSelect).toHaveText('组织资料')
  await expectSuccessAfterResponse(page, 'PATCH', '/api/me',
    () => page.getByRole('button', { name: '保存设置' }).click(), '个人设置已保存。')
  await page.screenshot({ path: 'test-results/e2e-settings.png', fullPage: true })
  await logout(page)
  await page.goto('/')
  await login(page, fixture.admin, '组织资料')
  await logout(page)
  await login(page, fixture.member)
  await expect(page.getByTestId('workbench-setup')).toHaveCount(0)
  await openNavigationPage(page, '成员设置')
  // 多标签页下工作台等面板也可能有嵌套 main；权限提示限定在应用外层内容区域。
  const memberMembersPage = page.locator('#main')
  await expect(memberMembersPage.getByText('无权限查看成员清单', { exact: true })).toBeVisible()
  await expect(memberMembersPage.getByText('你当前是 Member。成员清单和角色调整仅对组织 Admin 开放。')).toBeVisible()
  await expect(memberMembersPage).not.toContainText('0 位成员')
  const memberListStatus = await page.evaluate(async (organizationId) => (await fetch(`/api/organizations/${organizationId}/members`)).status, fixture.organizationId)
  expect(memberListStatus).toBe(403)
  const memberEditStatus = await page.evaluate(async (organizationId) => (await fetch(`/api/organizations/${organizationId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'forbidden update' }),
  })).status, fixture.organizationId)
  expect(memberEditStatus).toBe(403)
})

test('role configuration load 403 shows the permission-specific read-only state', async ({ page }) => {
  await page.route(`**/api/organizations/${fixture.organizationId}/role-capabilities`, (route) => route.fulfill({
    status: 403,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'not_authorized' }),
  }))
  await login(page, fixture.admin)
  const responsePromise = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/role-capabilities`)
  await openNavigationPage(page, '角色与权限')
  expect((await responsePromise).status()).toBe(403)
  await expect(page.getByRole('heading', { name: '仅组织 Admin 可配置 Member 能力' })).toBeVisible()
  await expect(page.getByText('你无法配置角色权限。只有本组织 Admin 可以调整 Member 能力；需要调整时请联系本组织 Admin。')).toBeVisible()
  await expect(page.getByRole('switch')).toHaveCount(0)
  await expect(page.locator('.capability-save')).toHaveCount(0)
  await expect(page.getByText('暂时无法读取角色权限配置，请检查连接后重试。')).toHaveCount(0)
})

test('logout confirms before discarding dirty role capability changes', async ({ page }) => {
  await login(page, fixture.admin)
  await openRoleCapabilitiesAndWait(page, fixture.organizationId)
  const memberView = page.getByRole('switch', { name: '允许 Member：查看成员清单' })
  const reasonField = page.getByLabel('变更原因（必填）')
  await memberView.click()
  await reasonField.fill('临时草稿，不应在取消确认后丢失。')

  await page.getByTestId('profile-menu-trigger').click()
  await page.getByRole('menuitem', { name: '退出登录' }).click()
  let confirm = page.getByRole('alertdialog')
  await expect(confirm.getByText('放弃未保存的更改？')).toBeVisible()
  await confirm.getByRole('button', { name: '继续编辑' }).click()
  await expect(page.getByRole('heading', { name: 'Member' })).toBeVisible()
  await expect(memberView).toBeChecked()
  await expect(reasonField).toHaveValue('临时草稿，不应在取消确认后丢失。')

  await page.getByTestId('profile-menu-trigger').click()
  await page.getByRole('menuitem', { name: '退出登录' }).click()
  confirm = page.getByRole('alertdialog')
  await confirm.getByRole('button', { name: '放弃更改' }).click()
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
  await login(page, fixture.admin)
  await openRoleCapabilitiesAndWait(page, fixture.organizationId)
  await expect(page.getByRole('switch', { name: '允许 Member：查看成员清单' })).not.toBeChecked()
  await expect(page.getByLabel('变更原因（必填）')).toHaveValue('')
})

test('configures member capabilities and applies revocation immediately', async ({ page }) => {
  test.setTimeout(90_000)
  await page.goto('/')
  await login(page, fixture.admin)
  await openRoleCapabilitiesAndWait(page, fixture.organizationId)

  const memberCard = page.locator('.role-card').first()
  await expect(memberCard.getByRole('heading', { name: 'Member（组织成员）' })).toBeVisible()
  await page.getByRole('tab', { name: /Admin 固定权限/ }).click()
  const adminCard = page.locator('.role-card').filter({ has: page.getByRole('heading', { name: /Admin（组织管理员）/ }) })
  await expect(adminCard.getByRole('heading', { name: 'Admin（组织管理员）' })).toBeVisible()
  await expect(adminCard.getByRole('switch')).toHaveCount(0)
  await expect(adminCard.getByText('始终可用 · 不可关闭').first()).toBeVisible()
  await page.getByRole('tab', { name: /Member 权限配置/ }).click()
  const memberView = page.getByRole('switch', { name: '允许 Member：查看成员清单' })
  await expect(memberView).not.toBeChecked()
  const switchThumb = memberView.locator('[data-slot="switch-thumb"]')
  expect(await switchThumb.evaluate((element) => element.matches('.capability-switch > span'))).toBe(false)
  expect(await switchThumb.evaluate((element) => getComputedStyle(element).minHeight)).not.toBe('44px')
  await expect(page.getByLabel('修改组织资料')).toHaveCount(0)
  await expect(page.getByText(/已授予 \d+ \/ \d+ 项可配置能力/)).toBeVisible()
  await expect(page.getByText('尚未修改任何能力。')).toBeVisible()
  await expect(page.getByRole('button', { name: '保存权限变更' })).toBeDisabled()

  await memberView.focus()
  await page.keyboard.press('Space')
  await expect(memberView).toBeChecked()

  await page.getByRole('navigation', { name: '主菜单' }).getByRole('link', { name: '工作台', exact: true }).click()
  const discardDialog = page.getByRole('alertdialog')
  await expect(discardDialog.getByText('放弃未保存的更改？')).toBeVisible()
  await discardDialog.getByRole('button', { name: '继续编辑' }).click()
  await expect(page.getByRole('heading', { name: 'Member' })).toBeVisible()
  await expect(memberView).toBeChecked()

  const reasonField = page.getByLabel('变更原因（必填）')
  const abandonButton = page.locator('.capability-save-actions').getByRole('button', { name: '放弃更改' })
  await expect(page.getByText(/填写 3–500 字/)).toBeVisible()
  await reasonField.fill('a')
  await abandonButton.focus()
  await expect(page.locator('#role-change-reason-error')).toHaveText('请填写至少 3 个字符的变更原因。')
  await expect(reasonField).toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByRole('button', { name: '保存权限变更' })).toBeDisabled()

  await abandonButton.click()
  const abandonDialog = page.getByRole('alertdialog')
  await abandonDialog.getByRole('button', { name: '放弃更改' }).click()
  await expect(memberView).not.toBeChecked()
  await expect(reasonField).toHaveValue('')
  await expect(page.getByRole('button', { name: '保存权限变更' })).toBeDisabled()

  await memberView.focus()
  await page.keyboard.press('Space')
  await expect(memberView).toBeChecked()
  await reasonField.fill('允许 Member 查看成员清单以协作排班。')
  await expect(page.getByRole('button', { name: '保存权限变更' })).toBeEnabled()
  await expectSuccessAfterResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/role-capabilities/member`,
    () => page.getByRole('button', { name: '保存权限变更' }).click(), '权限已保存。Member 将在下一次请求时按新权限访问。')

  await logout(page)
  const membersResponse = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/members`)
  await login(page, fixture.member)
  expect((await membersResponse).status()).toBe(200)
  await openMembersAndWaitForResponse(page, fixture.organizationId, false)
  await expect(page.getByRole('cell', { name: /E2E Admin/ })).toBeVisible({ timeout: e2eResponseTimeout })
  const allowedStatus = await page.evaluate(async (organizationId) => (
    await fetch(`/api/organizations/${organizationId}/members`)
  ).status, fixture.organizationId)
  expect(allowedStatus).toBe(200)
  const configDeniedStatus = await page.evaluate(async (organizationId) => (
    await fetch(`/api/organizations/${organizationId}/role-capabilities`)
  ).status, fixture.organizationId)
  expect(configDeniedStatus).toBe(403)

  await logout(page)
  await login(page, fixture.admin)
  await openRoleCapabilitiesAndWait(page, fixture.organizationId)
  const memberViewAgain = page.getByLabel('查看成员清单')
  await expect(memberViewAgain).toBeChecked()
  await memberViewAgain.uncheck()
  await page.getByLabel('变更原因').fill('撤销 Member 的成员清单查看权限。')
  await expectSuccessAfterResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/role-capabilities/member`,
    () => page.getByRole('button', { name: '保存权限变更' }).click(), '权限已保存。Member 将在下一次请求时按新权限访问。')

  await logout(page)
  await login(page, fixture.member)
  await openNavigationPage(page, '成员设置')
  await expect(page.getByText('无权限查看成员清单', { exact: true })).toBeVisible()
  await page.evaluate(() => { window.location.hash = 'roles' })
  await expect(page.getByRole('heading', { name: '仅组织 Admin 可配置 Member 能力' })).toBeVisible()
  await expect(page.getByRole('switch')).toHaveCount(0)
  const deniedStatus = await page.evaluate(async (organizationId) => (
    await fetch(`/api/organizations/${organizationId}/members`)
  ).status, fixture.organizationId)
  expect(deniedStatus).toBe(403)
})

test('keeps the organization panel loaded after organization and personal settings saves', async ({ page }) => {
  test.setTimeout(60_000)
  const membersResponse = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/members`)
  await login(page, fixture.admin)
  await completeOrganizationSetup(page, fixture.organizationId)
  expect((await membersResponse).status()).toBe(200)
  const membersPage = page.getByRole('main')

  await openMembersAndWaitForResponse(page, fixture.organizationId, false)
  await expect(page.getByRole('cell', { name: /E2E Member/ })).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(membersPage.getByText('正在读取成员…')).toHaveCount(0)

  await openNavigationPage(page, '组织资料')
  await page.getByLabel('组织说明').fill(`保存后保持成员面板 ${Date.now()}`)
  await expectSuccessAfterResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}`,
    () => page.getByRole('button', { name: '保存资料' }).click(), '组织资料已保存。')

  await openNavigationPage(page, '成员设置')
  await expect(page.getByRole('heading', { name: '成员设置', exact: true })).toBeVisible()
  await expect(page.getByText('正在读取成员…')).toHaveCount(0)
  await expectCachedMembersVisible(page)
  await expect(page.getByRole('cell', { name: /E2E Member/ })).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByText(/\d+ 位成员/)).toBeVisible()
  await expect(page.getByText('0 位成员')).toHaveCount(0)

  await openNavigationPage(page, '工作台')
  await expect(page.getByTestId('workbench-dashboard')).toBeVisible()

  await page.getByTestId('profile-menu-trigger').click()
  await page.getByRole('menuitem', { name: '个人设置' }).click()
  await page.getByLabel('显示名称').fill(`E2E Admin ${Date.now()}`)
  await expectSuccessAfterResponse(page, 'PATCH', '/api/me',
    () => page.getByRole('button', { name: '保存设置' }).click(), '个人设置已保存。')

  await openNavigationPage(page, '成员设置')
  await expect(page.getByText('正在读取成员…')).toHaveCount(0)
  await expectCachedMembersVisible(page)
  await expect(page.getByRole('cell', { name: /E2E Member/ })).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByText('0 位成员')).toHaveCount(0)

  await openNavigationPage(page, '工作台')
  await expect(page.getByTestId('workbench-dashboard')).toBeVisible()

  // 面板刷新失败时必须离开加载态并给出明确错误，恢复接口后可以原位重试。
  const membersRequest = `**/api/organizations/${fixture.organizationId}/members`
  await page.route(membersRequest, (route) => route.fulfill({
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'members_unavailable' }),
  }))
  await openNavigationPage(page, '组织资料')
  await expectSuccessAfterResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}`,
    () => page.getByRole('button', { name: '保存资料' }).click(), '组织资料已保存。')
  const successAlert = page.getByRole('alert')
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 })
    await expectAlertActionLayout(successAlert, '关闭提示')
  }
  await page.setViewportSize({ width: 1280, height: 844 })
  await successAlert.getByRole('button', { name: '关闭提示' }).focus()
  await expect(successAlert.getByRole('button', { name: '关闭提示' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(successAlert).toHaveCount(0)
  await openNavigationPage(page, '成员设置')
  const memberErrorAlert = page.getByRole('alert')
  await expect(memberErrorAlert).toHaveText(/成员数据暂时无法读取。/)
  await expect(page.getByText('正在读取成员…')).toHaveCount(0)
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 })
    await expectAlertActionLayout(memberErrorAlert, '重新读取')
  }

  await page.unroute(membersRequest)
  await page.setViewportSize({ width: 1280, height: 844 })
  await page.getByRole('button', { name: '重新读取' }).click()
  await expect(page.getByRole('cell', { name: /E2E Member/ })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('requires a signed-in user for tenant APIs', async ({ request, page }) => {
  const response = await request.get(`${apiOrigin}/api/organizations`)
  expect(response.status()).toBe(401)
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
})

test('requires sign-in before showing an Agent authorization request', async ({ page }) => {
  await page.goto('/oauth/consent?authorization_id=00000000-0000-4000-8000-000000000000')
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
  await page.getByLabel('邮箱').fill(fixture.admin.email)
  await page.getByLabel('密码').fill(fixture.admin.password)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByRole('heading', { name: '允许本地 Agent 连接' })).toBeVisible()
  await expect(page.locator('.consent-brand img.brand-mark')).toHaveAttribute('src', '/sellyond-globe-arrow.png')
  await expect(page.getByText(fixture.admin.email)).toBeVisible()
  await expect(page.getByRole('alert')).toHaveText(/授权请求/)
  await page.screenshot({ path: 'test-results/e2e-oauth-consent.png', fullPage: true })
})

test('moves focus and updates the title on desktop navigation and browser history', async ({ page }) => {
  await login(page, fixture.admin)
  const navigation = page.getByRole('navigation', { name: '主菜单' })

  await openNavigationPage(page, '成员设置')
  await expect(page.getByRole('heading', { name: '成员设置' })).toBeVisible()
  expect(new URL(page.url()).hash).toBe('#members')
  await expect(page).toHaveTitle('成员设置 · SellYond')
  await expect(page.locator('#main')).toBeFocused()

  await navigation.getByRole('link', { name: '角色与权限' }).click()
  await expect(page.getByRole('heading', { name: 'Member（组织成员）' })).toBeVisible()
  await expect(page.getByRole('tab', { name: /Admin 固定权限/ })).toBeVisible()
  expect(new URL(page.url()).hash).toBe('#roles')
  await expect(page).toHaveTitle('角色与权限 · SellYond')
  await expect(page.locator('#main')).toBeFocused()

  await page.goBack()
  await expect(page.getByRole('heading', { name: '成员设置' })).toBeVisible()
  expect(new URL(page.url()).hash).toBe('#members')
  await expect(page).toHaveTitle('成员设置 · SellYond')
  await expect(page.locator('#main')).toBeFocused()

  await page.goForward()
  await expect(page.getByRole('heading', { name: 'Member（组织成员）' })).toBeVisible()
  await expect(page.getByRole('tab', { name: /Admin 固定权限/ })).toBeVisible()
  expect(new URL(page.url()).hash).toBe('#roles')
  await expect(page).toHaveTitle('角色与权限 · SellYond')
  await expect(page.locator('#main')).toBeFocused()
})

test('preserves a direct page deep link without taking focus during initial login', async ({ page }) => {
  await page.goto('/#members')
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
  await page.getByLabel('邮箱').fill(fixture.admin.email)
  await page.getByLabel('密码').fill(fixture.admin.password)
  await page.getByRole('button', { name: '登录' }).click()

  await expect(page.getByRole('heading', { name: '成员设置' })).toBeVisible()
  await expect(page.getByRole('button', { name: '设置', exact: true })).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByRole('button', { name: '主数据管理', exact: true })).toHaveAttribute('aria-expanded', 'false')
  expect(new URL(page.url()).hash).toBe('#members')
  await expect(page).toHaveTitle('成员设置 · SellYond')
  // 首次打开深链属于初始页面恢复，不应模拟一次用户触发的页面切换。
  await expect(page.locator('#main')).not.toBeFocused()
})

test('keeps sidebar menu groups in their user-selected state when switching page tabs', async ({ page }) => {
  await login(page, fixture.admin)
  const navigation = page.getByRole('navigation', { name: '主菜单' })
  const tabs = page.getByRole('tablist', { name: '已打开的功能页面' })
  const catalogToggle = navigation.getByRole('button', { name: '主数据管理', exact: true })
  const procurementToggle = navigation.getByRole('button', { name: '采购管理', exact: true })
  const settingsToggle = navigation.getByRole('button', { name: '设置', exact: true })

  await expect(catalogToggle).toHaveAttribute('aria-expanded', 'false')
  await expect(procurementToggle).toHaveAttribute('aria-expanded', 'false')
  await expect(settingsToggle).toHaveAttribute('aria-expanded', 'false')

  await catalogToggle.click()
  await navigation.getByRole('link', { name: '商品主数据', exact: true }).click()
  await expect(tabs.getByRole('tab', { name: '商品主数据' })).toHaveAttribute('aria-selected', 'true')
  await tabs.getByRole('tab', { name: '工作台' }).click()
  await expect(catalogToggle).toHaveAttribute('aria-expanded', 'true')

  await catalogToggle.click()
  await tabs.getByRole('tab', { name: '商品主数据' }).click()
  await expect(catalogToggle).toHaveAttribute('aria-expanded', 'false')

  await settingsToggle.click()
  await navigation.getByRole('link', { name: '成员设置', exact: true }).click()
  await expect(tabs.getByRole('tab', { name: '成员设置' })).toHaveAttribute('aria-selected', 'true')
  await tabs.getByRole('tab', { name: '工作台' }).click()
  await expect(settingsToggle).toHaveAttribute('aria-expanded', 'true')

  await procurementToggle.click()
  const procurementSubmenu = navigation.locator('#procurement-submenu')
  await expect(procurementSubmenu).toBeVisible()
  await expect(procurementSubmenu.getByRole('link', { name: '采购单据', exact: true })).toBeVisible()
  await expect(procurementSubmenu.getByRole('link')).toHaveCount(1)
  const ordersResponse = waitForApiResponse(page, 'GET', `/api/organizations/${fixture.organizationId}/procurement/orders`)
  await procurementSubmenu.getByRole('link', { name: '采购单据', exact: true }).click()
  expect((await ordersResponse).status()).toBe(200)
  await expect(page).toHaveURL(/#procurement-orders$/)
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
  await tabs.getByRole('tab', { name: '工作台' }).click()
  await expect(procurementToggle).toHaveAttribute('aria-expanded', 'true')
})

test('corrects an invalid page route to the workbench', async ({ page }) => {
  await page.goto('/#this-page-does-not-exist')
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
  await page.getByLabel('邮箱').fill(fixture.admin.email)
  await page.getByLabel('密码').fill(fixture.admin.password)
  await page.getByRole('button', { name: '登录' }).click()
  // 登录后工作台还会异步读取组织设置；先等待真实工作台完成加载，再断言无效路由的规范化结果。
  await expect(page.locator('[data-testid="workbench-setup"], [data-testid="workbench-dashboard"]').first()).toBeVisible({ timeout: 15_000 })
  await expect(page).toHaveURL(/#workbench$/)
})

/**
 * Issue #38 回归：“跳转到主内容”只移动焦点，不能把非工作台页面切换为工作台。
 * 每个页面先制造一项未保存输入（角色页没有表单，只校验路由与焦点），
 * 激活快捷链接后确认标题、hash、焦点和输入值都保持不变，刷新后仍停留在原页面。
 */
test('keeps the current page and unsaved input when activating the skip link', async ({ page }) => {
  await login(page, fixture.admin)
  const navigation = page.getByRole('navigation', { name: '主菜单' })
  const skipLink = page.getByRole('link', { name: '跳转到主内容' })

  // 每个场景描述：如何进入页面、页面标题、hash，以及可选的未保存输入准备与校验。
  const scenarios: {
    label: string
    hash: string
    heading: string
    open: () => Promise<void>
    prepare?: () => Promise<void>
    verify?: () => Promise<void>
  }[] = [
    {
      label: '个人设置',
      hash: '#settings',
      heading: '个人设置',
      open: async () => {
        await page.getByRole('button', { name: '打开个人菜单' }).click()
        await page.getByRole('menuitem', { name: '个人设置' }).click()
      },
      prepare: async () => { await page.getByLabel('显示名称').fill('未保存的显示名称') },
      verify: async () => { await expect(page.getByLabel('显示名称')).toHaveValue('未保存的显示名称') },
    },
    {
      label: '组织资料',
      hash: '#organization',
      heading: '组织资料',
      open: async () => { await openNavigationPage(page, '组织资料') },
      prepare: async () => { await page.getByLabel('组织说明').fill('未保存的组织说明') },
      verify: async () => { await expect(page.getByLabel('组织说明')).toHaveValue('未保存的组织说明') },
    },
    {
      label: '成员设置',
      hash: '#members',
      heading: '成员设置',
      open: async () => { await openNavigationPage(page, '成员设置') },
      prepare: async () => {
        // 只在界面上暂存角色选择，不点击“保存角色”，不会改动服务端成员数据。
        await expect(page.getByRole('cell', { name: /E2E Member/ })).toBeVisible({ timeout: 15_000 })
        const memberRole = page.getByRole('combobox', { name: 'E2E Member角色' })
        await memberRole.click()
        await page.getByRole('option', { name: 'Admin' }).click()
        await expect(memberRole).toHaveText('Admin')
      },
      verify: async () => { await expect(page.getByRole('combobox', { name: 'E2E Member角色' })).toHaveText('Admin') },
    },
    {
      label: '角色与权限',
      hash: '#roles',
      heading: '角色与权限',
      open: async () => { await navigation.getByRole('link', { name: '角色与权限', exact: true }).click() },
    },
  ]

  for (const scenario of scenarios) {
    await test.step(scenario.label, async () => {
      await scenario.open()
      await expect(page.getByRole('heading', { name: scenario.heading, exact: true })).toBeVisible()
      expect(new URL(page.url()).hash).toBe(scenario.hash)
      // 页面切换会在下一帧把焦点移到 #main；先等待该焦点落定，避免它抢走随后聚焦的快捷链接。
      await expect(page.locator('#main')).toBeFocused()
      await scenario.prepare?.()

      // 用键盘聚焦并回车激活快捷链接，模拟键盘与读屏用户的真实操作路径。
      await skipLink.focus()
      await expect(skipLink).toBeFocused()
      await expect(skipLink).toBeInViewport()
      await page.keyboard.press('Enter')

      await expect(page.locator('#main')).toBeFocused()
      await expect(page).toHaveTitle(`${scenario.label} · SellYond`)
      await expect(page.getByRole('heading', { name: scenario.heading, exact: true })).toBeVisible()
      expect(new URL(page.url()).hash).toBe(scenario.hash)
      await scenario.verify?.()
    })
  }

  // 刷新后仍停留在激活快捷链接时所在的页面。
  await page.reload()
  await expect(page.getByRole('heading', { name: '角色与权限', exact: true })).toBeVisible()
  expect(new URL(page.url()).hash).toBe('#roles')
  await expect(page).toHaveTitle('角色与权限 · SellYond')

  // 任何非页面锚点（如直接改写为 #main）都不能被路由解释为切换到工作台，地址恢复为当前页面路由。
  await page.evaluate(() => { window.location.hash = 'main' })
  await expect.poll(() => new URL(page.url()).hash).toBe('#roles')
  await expect(page).toHaveTitle('角色与权限 · SellYond')
  await expect(page.getByRole('heading', { name: '角色与权限', exact: true })).toBeVisible()
})

test('keeps the login form clear when the initial session probe is unavailable', async ({ page }) => {
  await page.route('**/api/auth/session', (route) => route.abort())
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

// 登录与注册页面采用独立的大图形标和透明字标，并验证已确认的窄控件比例与品牌间距。
test('renders the reviewed auth layout with narrow controls and reduced desktop gap', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
  await expect(page.getByText('登录后管理组织资料与团队成员。')).toHaveCount(0)
  await expect(page.locator('.auth-tagline')).toHaveText('让跨境业务可以更高效、更AI')
  const authMark = page.locator('.auth-brand-mark')
  const wordmark = page.locator('.auth-brand-wordmark')
  await expect(authMark).toHaveAttribute('src', '/sellyond-globe-arrow.png')
  await expect(wordmark).toHaveAttribute('src', '/sellyond-wordmark-transparent.png')
  await expect(authMark).toBeVisible()
  await expect(wordmark).toBeVisible()
  const desktopControl = page.locator('.auth-form .auth-field [data-slot="input-control"]').first()
  // 登录与注册标题必须和首个字段左边缘一致，避免窄控件居中后标题仍贴左栏。
  const desktopTitleLeft = await page.locator('.auth-title').evaluate((title) => title.getBoundingClientRect().left)
  const desktopFieldLeft = await page.locator('.auth-form .auth-field').first().evaluate((field) => field.getBoundingClientRect().left)
  expect(Math.abs(desktopTitleLeft - desktopFieldLeft)).toBeLessThanOrEqual(1)
  const desktopMetrics = await page.locator('.auth-form').evaluate((form) => {
    const field = form.querySelector<HTMLElement>('.auth-field')
    const control = form.querySelector<HTMLElement>('.auth-field [data-slot="input-control"]')
    if (!field || !control) throw new Error('登录表单缺少字段或输入控件')
    const button = form.querySelector<HTMLElement>('.auth-submit')
    if (!button) throw new Error('登录表单缺少提交按钮')
    return { fieldWidth: field.getBoundingClientRect().width, formWidth: form.getBoundingClientRect().width, height: getComputedStyle(control).height, buttonHeight: getComputedStyle(button).height, inputSize: control.dataset.size }
  })
  expect(desktopMetrics.fieldWidth / desktopMetrics.formWidth).toBeCloseTo(0.5, 1)
  const brandRight = await page.locator('.auth-brand-panel').evaluate((panel) => {
    const boxes = ['.auth-brand-lockup', '.auth-tagline'].map((selector) => panel.querySelector<HTMLElement>(selector)?.getBoundingClientRect())
    return Math.max(...boxes.filter((box): box is DOMRect => box !== undefined).map((box) => box.right))
  })
  expect(desktopFieldLeft - brandRight).toBeGreaterThanOrEqual(0)
  expect(desktopFieldLeft - brandRight).toBeLessThanOrEqual(60)
  expect(desktopMetrics.height).toBe('32px')
  expect(desktopMetrics.buttonHeight).toBe('36px')
  expect(desktopMetrics.inputSize).toBe('sm')
  await expect(desktopControl).toBeVisible()

  await page.getByRole('button', { name: '创建账户', exact: true }).click()
  await expect(page.getByRole('heading', { name: '创建账户', exact: true })).toBeVisible()
  const signupTitleLeft = await page.locator('.auth-title').evaluate((title) => title.getBoundingClientRect().left)
  const signupFieldLeft = await page.locator('.auth-form .auth-field').first().evaluate((field) => field.getBoundingClientRect().left)
  expect(Math.abs(signupTitleLeft - signupFieldLeft)).toBeLessThanOrEqual(1)
  const signupHintMetrics = await page.locator('.auth-password-description').evaluate((hint) => {
    const hintRect = hint.getBoundingClientRect()
    const passwordField = document.querySelector<HTMLInputElement>('input[name="password"]')?.closest('[data-slot="field"]')
    if (!passwordField) throw new Error('注册表单缺少密码字段')
    const fieldRect = passwordField.getBoundingClientRect()
    return { hintLeft: hintRect.left, hintWidth: hintRect.width, fieldLeft: fieldRect.left, fieldWidth: fieldRect.width, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }
  })
  expect(Math.abs(signupHintMetrics.hintLeft - signupHintMetrics.fieldLeft)).toBeLessThanOrEqual(1)
  expect(Math.abs(signupHintMetrics.hintWidth - signupHintMetrics.fieldWidth)).toBeLessThanOrEqual(1)
  expect(signupHintMetrics.overflow).toBeLessThanOrEqual(0)
  await expect(page.locator('.auth-tagline')).toHaveText('让跨境业务可以更高效、更AI')
  await expect(page.locator('.auth-mail-icon')).toBeVisible()
  await expect(page.locator('.auth-field-label').filter({ hasText: '密码' }).locator('i')).toBeVisible()
  const mobileControl = page.locator('.auth-form .auth-field [data-slot="input-control"]').first()
  await page.setViewportSize({ width: 390, height: 844 })
  const mobileTitleLeft = await page.locator('.auth-title').evaluate((title) => title.getBoundingClientRect().left)
  const mobileFieldLeft = await page.locator('.auth-form .auth-field').first().evaluate((field) => field.getBoundingClientRect().left)
  expect(Math.abs(mobileTitleLeft - mobileFieldLeft)).toBeLessThanOrEqual(1)
  const mobileMetrics = await page.locator('.auth-form').evaluate((form) => {
    const field = form.querySelector<HTMLElement>('.auth-field')
    const control = form.querySelector<HTMLElement>('.auth-field [data-slot="input-control"]')
    if (!field || !control) throw new Error('注册表单缺少字段或输入控件')
    const button = form.querySelector<HTMLElement>('.auth-submit')
    if (!button) throw new Error('注册表单缺少提交按钮')
    return { fieldWidth: field.getBoundingClientRect().width, formWidth: form.getBoundingClientRect().width, height: getComputedStyle(control).height, buttonHeight: getComputedStyle(button).height, inputSize: control.dataset.size }
  })
  expect(mobileMetrics.fieldWidth / mobileMetrics.formWidth).toBeCloseTo(0.68, 1)
  expect(mobileMetrics.height).toBe('36px')
  expect(mobileMetrics.buttonHeight).toBe('40px')
  expect(mobileMetrics.inputSize).toBe('sm')
  await expect(mobileControl).toBeVisible()
  const mobileHintMetrics = await page.locator('.auth-password-description').evaluate((hint) => {
    const hintRect = hint.getBoundingClientRect()
    const passwordField = document.querySelector<HTMLInputElement>('input[name="password"]')?.closest('[data-slot="field"]')
    if (!passwordField) throw new Error('注册表单缺少密码字段')
    const fieldRect = passwordField.getBoundingClientRect()
    return { hintLeft: hintRect.left, hintWidth: hintRect.width, fieldLeft: fieldRect.left, fieldWidth: fieldRect.width, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }
  })
  expect(Math.abs(mobileHintMetrics.hintLeft - mobileHintMetrics.fieldLeft)).toBeLessThanOrEqual(1)
  expect(Math.abs(mobileHintMetrics.hintWidth - mobileHintMetrics.fieldWidth)).toBeLessThanOrEqual(1)
  expect(mobileHintMetrics.overflow).toBeLessThanOrEqual(0)

  const suffix = `${process.env.CI ? 'ci' : 'local'}-${Date.now()}-${randomBytes(6).toString('hex')}`
  const email = `sellyond-e2e-brand-${suffix}@example.com`
  await completeRegistration(page, { email, password: `E2e-${randomBytes(18).toString('base64url')}!`, displayName: 'E2E Brand Admin' })
  await expect(page.locator('.sidebar .brand-mark')).toHaveAttribute('src', '/sellyond-globe-arrow.png')
  await expect(page.locator('.sidebar .brand-wordmark')).toHaveAttribute('src', '/sellyond-wordmark-transparent.png')
})

test('gives a specific reason when sign-up fails', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: '创建账户' }).click()
  await page.getByLabel('姓名').fill('注册错误验证')
  await page.getByLabel('邮箱').fill(fixture.admin.email)
  await page.getByLabel('邀请码').fill(fixture.inviteCode)
  await page.getByLabel('密码').fill('Unsupported-email-test-2026')
  await page.getByRole('button', { name: '创建账户', exact: true }).click()
  const feedback = page.getByRole('alert')
  await expect(feedback).toHaveText('该邮箱已经注册，请直接返回登录。')
  await expect(feedback).not.toHaveText('注册暂时未成功，请检查邮箱是否已注册或稍后重试。')
})

test('creates the first organization for a newly registered account', async ({ page }) => {
  const suffix = `${process.env.CI ? 'ci' : 'local'}-${Date.now()}-${randomBytes(6).toString('hex')}`
  const email = `sellyond-e2e-first-org-${suffix}@example.com`
  const organizationName = `E2E First Organization ${suffix}`

  await completeRegistration(page, { email, password: `E2e-${randomBytes(18).toString('base64url')}!`, displayName: 'E2E First Organization Admin' })

  const createResponse = page.waitForResponse((response) => (
    response.url().endsWith('/api/organizations')
    && response.request().method() === 'POST'
  ))
  await page.getByLabel('组织名称').fill(organizationName)
  await page.getByRole('main').getByRole('button', { name: '创建组织', exact: true }).click()

  const response = await createResponse
  expect(response.status()).toBe(201)
  const payload = await response.json() as {
    organization: { id: string; name: string; created_by: string }
  }
  expect(payload.organization.name).toBe(organizationName)
  await expect(page.getByTestId('workbench-setup')).toBeVisible()
  await expect(page.getByTestId('breadcrumb')).toContainText(organizationName)
  await expect(page.getByTestId('breadcrumb').getByText(organizationName, { exact: true })).toBeVisible()

  // 复核持久化结果：当前用户是组织创建者，也是唯一首位 Admin。
  const persisted = await page.evaluate(async ({ organizationId }) => {
    const [organizationsResponse, membersResponse, activityResponse, meResponse] = await Promise.all([
      fetch('/api/organizations'),
      fetch(`/api/organizations/${organizationId}/members`),
      fetch(`/api/organizations/${organizationId}/activity`),
      fetch('/api/me'),
    ])
    return {
      organizationsStatus: organizationsResponse.status,
      organizations: await organizationsResponse.json(),
      membersStatus: membersResponse.status,
      members: await membersResponse.json(),
      activityStatus: activityResponse.status,
      activity: await activityResponse.json(),
      meStatus: meResponse.status,
      me: await meResponse.json(),
    }
  }, { organizationId: payload.organization.id })

  expect(persisted.organizationsStatus).toBe(200)
  expect(persisted.membersStatus).toBe(200)
  expect(persisted.activityStatus).toBe(200)
  expect(persisted.meStatus).toBe(200)
  expect(persisted.me.user.email).toBe(email)
  expect(payload.organization.created_by).toBe(persisted.me.user.id)
  // 审计原始动作码保持不变；中文只由 Web 展示层转换。
  expect(persisted.activity.events).toEqual(expect.arrayContaining([
    expect.objectContaining({ action: 'organization.created', subject_type: 'organization' }),
  ]))
  expect(persisted.organizations.organizations).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: payload.organization.id, name: organizationName, role: 'admin' }),
  ]))
  expect(persisted.members.members).toEqual([
    expect.objectContaining({
      organization_id: payload.organization.id,
      role: 'admin',
      status: 'active',
      user_id: persisted.me.user.id,
    }),
  ])

  await page.getByRole('link', { name: '工作台', exact: true }).click()
  await expect(page.getByTestId('workbench-setup')).toBeVisible()
  await expect(page.getByTestId('recent-activity')).toHaveCount(0)
  await openNavigationPage(page, '组织资料')
  await page.getByLabel('组织说明').fill('保存组织资料后完成首个初始化步骤。')
  await page.getByRole('button', { name: '保存资料' }).click()
  await expect(page.getByTestId('workbench-setup')).toBeVisible()
  await expect(page.getByTestId('setup-progress-count')).toHaveText('1 / 4 已完成')
})

test('keeps the top bar on one line with an 80-character display name', async ({ page }) => {
  test.setTimeout(90_000)
  // 使用独立的合成账号和组织，避免改动共享 Admin 夹具的显示名称而影响其他用例。
  const suffix = `${process.env.CI ? 'ci' : 'local'}-${Date.now()}-${randomBytes(6).toString('hex')}`
  const email = `sellyond-e2e-long-name-${suffix}@example.com`
  // 80 个中文字符正好是显示名称输入允许的最大长度，属于合法数据。
  const longDisplayName = '长'.repeat(40) + '显示名称'.repeat(10)
  expect([...longDisplayName]).toHaveLength(80)

  await page.setViewportSize({ width: 1280, height: 800 })
  await completeRegistration(page, { email, password: `E2e-${randomBytes(18).toString('base64url')}!`, displayName: 'E2E Long Name Admin' })
  await expect(page.getByRole('heading', { name: '创建你的组织' })).toBeVisible()
  await submitNewOrganization(page, `E2E Long Name Org ${suffix}`)

  // 通过真实个人设置表单保存 80 字符名称，并确认服务端持久化了完整值（数据本身不被截断）。
  await page.getByRole('button', { name: '打开个人菜单' }).click()
  await page.getByRole('menuitem', { name: '个人设置' }).click()
  await page.getByLabel('显示名称').fill(longDisplayName)
  await expectSuccessAfterResponse(page, 'PATCH', '/api/me',
    () => page.getByRole('button', { name: '保存设置' }).click(), '个人设置已保存。')
  const persistedName = await page.evaluate(async () => {
    const response = await fetch('/api/me')
    const payload = await response.json() as { profile: { display_name: string } | null }
    return payload.profile?.display_name
  })
  expect(persistedName).toBe(longDisplayName)

  const userName = page.locator('.topbar .user-name')
  await expect(userName).toHaveText(longDisplayName)
  // 截断只发生在视觉层，完整名称仍可通过 title 读取。
  await expect(userName).toHaveAttribute('title', longDisplayName)

  // 覆盖 Issue 验收的 375/768/1024/1280/1440，以及 561 与 851 这类紧邻断点的宽度。
  for (const width of [375, 561, 768, 851, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 800 })
    const layout = await page.evaluate(() => {
      // 读取元素包围盒；被媒体查询隐藏（自身或祖先 display:none）的元素返回 null。
      const box = (selector: string) => {
        const node = document.querySelector(selector)
        if (!node) return null
        const rect = node.getBoundingClientRect()
        if (rect.width === 0 && rect.height === 0) return null
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, height: rect.height }
      }
      const nameNode = document.querySelector('.topbar .user-name')
      return {
        topbar: box('.topbar'),
        userButton: box('.topbar .user-button'),
        userName: box('.topbar .user-name'),
        crumb: box('.topbar .crumb'),
        heading: box('#main [role="tabpanel"]:not([hidden]) h1'),
        nameLineHeight: nameNode ? Number.parseFloat(getComputedStyle(nameNode).lineHeight) : 0,
        nameTruncated: nameNode ? nameNode.scrollWidth > nameNode.clientWidth : false,
        documentScrollWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
      }
    })
    const context = `viewport ${width}px`
    expect(layout.topbar, context).not.toBeNull()
    expect(layout.userButton, context).not.toBeNull()
    // 主原型桌面顶栏为 3.5rem（56px）；移动/平板布局保持 52px。
    expect(layout.topbar?.height, context).toBe(width <= 850 ? 52 : 56)
    // 用户按钮不能被名称撑出顶栏上下边界。
    expect(layout.userButton?.top ?? -1, context).toBeGreaterThanOrEqual(layout.topbar?.top ?? 0)
    expect(layout.userButton?.bottom ?? Number.POSITIVE_INFINITY, context).toBeLessThanOrEqual(layout.topbar?.bottom ?? 0)
    // 页面没有横向溢出，主内容标题位于顶栏下方。
    expect(layout.documentScrollWidth, context).toBeLessThanOrEqual(layout.viewportWidth)
    expect(layout.heading, context).not.toBeNull()
    expect(layout.heading?.top ?? -1, context).toBeGreaterThanOrEqual(layout.topbar?.bottom ?? 0)
    if (layout.userName) {
      // 名称可见时只占一行，并且确实被省略截断。
      expect(layout.userName.height, context).toBeLessThanOrEqual(Math.ceil(layout.nameLineHeight) + 1)
      expect(layout.nameTruncated, context).toBe(true)
    } else {
      // 只有 560px 及以下的手机布局才允许隐藏身份文字（仅保留头像按钮）。
      expect(width, context).toBeLessThanOrEqual(560)
    }
    if (layout.crumb && layout.userButton) {
      // 面包屑与个人身份区的包围盒在水平方向上不重叠。
      expect(layout.crumb.right, context).toBeLessThanOrEqual(layout.userButton.left)
    }
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.screenshot({ path: 'test-results/e2e-long-display-name-1280.png' })
})

test('keeps the breadcrumb page name on one line with long display and organization names', async ({ page }) => {
  test.setTimeout(90_000)
  // 独立的合成账号与合成组织：只改动本用例自己创建的数据，不影响共享夹具和其他用例。
  const suffix = `${process.env.CI ? 'ci' : 'local'}-${Date.now()}-${randomBytes(6).toString('hex')}`
  const email = `sellyond-e2e-long-crumb-${suffix}@example.com`
  // 两个值都正好达到各自输入框允许的最大长度（显示名称 80、组织名称 120），属于合法数据。
  const longDisplayName = '长'.repeat(40) + '显示名称'.repeat(10)
  const longOrganizationName = '深圳前海跨境电子商务有限公司全球供应链管理事业部'.repeat(5)
  expect([...longDisplayName]).toHaveLength(80)
  expect([...longOrganizationName]).toHaveLength(120)

  await page.setViewportSize({ width: 1280, height: 800 })
  await completeRegistration(page, { email, password: `E2e-${randomBytes(18).toString('base64url')}!`, displayName: 'E2E Long Crumb Admin' })
  await expect(page.getByRole('heading', { name: '创建你的组织' })).toBeVisible()
  const organizationId = await submitNewOrganization(page, `E2E Long Crumb Org ${suffix}`)
  await completeOrganizationSetup(page, organizationId)
  await openNavigationPage(page, '组织资料')

  // 按 Issue 复现路径，通过真实“组织资料”表单把组织名称改为 120 字符，并确认服务端保存了完整值。
  await page.getByLabel('组织名称').fill(longOrganizationName)
  await expectSuccessAfterResponse(page, 'PATCH', `/api/organizations/${organizationId}`,
    () => page.getByRole('button', { name: '保存资料' }).click(), '组织资料已保存。')
  const persistedOrganizationNames = await page.evaluate(async () => {
    const response = await fetch('/api/organizations')
    const payload = await response.json() as { organizations: Array<{ name: string }> }
    return payload.organizations.map((organization) => organization.name)
  })
  expect(persistedOrganizationNames).toEqual([longOrganizationName])

  // 再通过真实“个人设置”表单保存 80 字符显示名称，形成长显示名称 + 长组织名称的组合。
  await page.getByRole('button', { name: '打开个人菜单' }).click()
  await page.getByRole('menuitem', { name: '个人设置' }).click()
  await page.getByLabel('显示名称').fill(longDisplayName)
  await expectSuccessAfterResponse(page, 'PATCH', '/api/me',
    () => page.getByRole('button', { name: '保存设置' }).click(), '个人设置已保存。')
  await expect(page.locator('.topbar .user-name')).toHaveText(longDisplayName)

  // 回到 Issue 报告的“组织资料”页；组织名段落保留完整文本，并通过 title 提供完整名称。
  await openNavigationPage(page, '组织资料')
  await expect(page.getByRole('heading', { name: '组织资料' })).toBeVisible()
  const crumbOrganization = page.locator('.topbar .crumb > span:first-child')
  await expect(crumbOrganization).toHaveText(longOrganizationName)
  await expect(crumbOrganization).toHaveAttribute('title', longOrganizationName)
  await expect(page.locator('.topbar .crumb strong')).toHaveText('组织资料')

  // 覆盖 Issue 中的平板与小桌面宽度；561 与 851 分别紧邻 560/850 两个断点。
  for (const width of [561, 600, 700, 768, 851, 900, 1024, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    const layout = await page.evaluate(() => {
      // 读取元素包围盒；被媒体查询隐藏的元素返回 null。
      const box = (selector: string) => {
        const node = document.querySelector(selector)
        if (!node) return null
        const rect = node.getBoundingClientRect()
        if (rect.width === 0 && rect.height === 0) return null
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, height: rect.height }
      }
      // 统计文字实际占用的行数：按文本片段包围盒的不同顶边去重，逐字竖排时会得到多行。
      const lineCount = (selector: string) => {
        const node = document.querySelector(selector)
        if (!node) return 0
        const range = document.createRange()
        range.selectNodeContents(node)
        const tops = new Set([...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => Math.round(rect.top)))
        return tops.size
      }
      const pageName = document.querySelector('.topbar .crumb strong')
      const organizationName = document.querySelector('.topbar .crumb > span:first-child')
      return {
        topbar: box('.topbar'),
        crumb: box('.topbar .crumb'),
        pageName: box('.topbar .crumb strong'),
        userButton: box('.topbar .user-button'),
        pageNameLines: lineCount('.topbar .crumb strong'),
        organizationNameLines: lineCount('.topbar .crumb > span:first-child'),
        // 页面名必须完整显示，不能被省略或裁剪。
        pageNameClipped: pageName ? pageName.scrollWidth > pageName.clientWidth : true,
        organizationNameTruncated: organizationName ? organizationName.scrollWidth > organizationName.clientWidth : false,
        documentScrollWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
      }
    })
    const context = `viewport ${width}px`
    expect(layout.topbar, context).not.toBeNull()
    expect(layout.crumb, context).not.toBeNull()
    expect(layout.pageName, context).not.toBeNull()
    expect(layout.userButton, context).not.toBeNull()
    const topbar = layout.topbar!
    const crumb = layout.crumb!
    const pageName = layout.pageName!
    const userButton = layout.userButton!
    // 主原型桌面顶栏为 3.5rem（56px）；移动/平板布局保持 52px。
    expect(topbar.height, context).toBe(width <= 850 ? 52 : 56)
    // 页面名与组织名都只占一行；页面名完整可见，组织名在空间不足时省略截断。
    expect(layout.pageNameLines, context).toBe(1)
    expect(layout.organizationNameLines, context).toBe(1)
    expect(layout.pageNameClipped, context).toBe(false)
    expect(layout.organizationNameTruncated, context).toBe(true)
    // 面包屑和页面名都不越出顶栏上下边界。
    for (const target of [crumb, pageName]) {
      expect(target.top, context).toBeGreaterThanOrEqual(topbar.top)
      expect(target.bottom, context).toBeLessThanOrEqual(topbar.bottom)
    }
    // 面包屑（含页面名）与个人身份按钮在水平方向上不重叠。
    expect(crumb.right, context).toBeLessThanOrEqual(userButton.left)
    expect(pageName.right, context).toBeLessThanOrEqual(userButton.left)
    // 页面没有横向溢出。
    expect(layout.documentScrollWidth, context).toBeLessThanOrEqual(layout.viewportWidth)
  }
  await page.setViewportSize({ width: 851, height: 800 })
  await page.screenshot({ path: 'test-results/e2e-long-crumb-851.png' })
})

test('maps known activity actions and safely hides unknown action codes', async ({ page }) => {
  // 本用例只测活动动作码的展示映射；工作台设置状态在独立真实 API 用例中覆盖，此处用完成态让活动卡进入展示分支。
  await page.route('**/api/organizations/*/workbench-setup', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ setup: { completed: true, completedSteps: ['organization', 'business', 'members', 'roles'], visitedSteps: ['organization', 'business', 'members', 'roles'] } }) })
  })
  await page.route('**/api/organizations/*/activity', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        events: [
          { id: 'known-created', action: 'organization.created', subject_type: 'organization', created_at: '2026-11-21T00:04:00.000Z' },
          { id: 'known-profile', action: 'organization.profile_updated', subject_type: 'organization', created_at: '2026-11-21T00:03:00.000Z' },
          { id: 'known-member', action: 'member.updated', subject_type: 'organization_member', created_at: '2026-11-21T00:02:00.000Z' },
          { id: 'unknown-action', action: 'future.audit.action', subject_type: 'organization', created_at: '2026-11-21T00:01:00.000Z' },
        ],
      }),
    })
  })

  await login(page, fixture.admin)
  await page.getByRole('link', { name: '工作台', exact: true }).click()
  const activityCard = page.getByTestId('recent-activity')
  await expect(activityCard.getByText('组织已创建', { exact: true })).toBeVisible()
  await expect(activityCard.getByText('组织资料已更新', { exact: true })).toBeVisible()
  await expect(activityCard.getByText('成员权限已更新', { exact: true })).toBeVisible()
  await expect(activityCard.getByText('组织有新的动态', { exact: true })).toBeVisible()
  await expect(activityCard).not.toContainText('organization.created')
  await expect(activityCard).not.toContainText('organization.profile_updated')
  await expect(activityCard).not.toContainText('member.updated')
  await expect(activityCard).not.toContainText('future.audit.action')
})

test('serves the API health endpoint', async ({ request }) => {
  const response = await request.get(`${apiOrigin}/health`)
  expect(response.ok()).toBeTruthy()
  await expect(response.json()).resolves.toMatchObject({ status: 'ok', service: 'sellyond-api' })
})

test('local runtime does not expose a remote source database inventory endpoint', async ({ request }) => {
  const response = await request.get(`${apiOrigin}/api/dev/source-inventory`)
  expect(response.status()).toBe(404)
})

test('collapses the desktop sidebar and supports the mobile drawer', async ({ page }) => {
  await login(page, fixture.admin)
  const sidebarVersion = page.locator('.sidebar-version')
  await expect(sidebarVersion.locator('.sidebar-version-full')).toContainText('v0.1　local')
  await expect(sidebarVersion).toHaveAttribute('data-deployment-sha', 'unknown')
  await expect(sidebarVersion).toHaveAttribute('title', '部署提交：local')
  await expectSidebarVersionContrast(page.locator('.sidebar-version-full'))
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(viewport)
    await page.getByRole('button', { name: '收起侧边栏' }).click()
    await expect(page.locator('#app-shell')).toHaveClass(/sidebar-collapsed/)
    await expect(sidebarVersion.locator('.sidebar-version-short')).toHaveText('local')
    await expect.poll(async () => (await page.locator('.sidebar').boundingBox())?.width ?? 0).toBeLessThanOrEqual(72)
    await expect(page.locator('.sidebar .brand-lockup')).toBeHidden()
    await expect(page.locator('.sidebar .brand-mark')).toBeVisible()
    const brandBounds = await page.locator('.sidebar .brand-mark').boundingBox()
    const toggleBounds = await page.getByRole('button', { name: '展开侧边栏' }).boundingBox()
    expect(brandBounds).not.toBeNull()
    expect(toggleBounds).not.toBeNull()
    expect(toggleBounds!.x).toBeGreaterThanOrEqual(brandBounds!.x + brandBounds!.width)
    const collapsedMetrics = await sidebarVersion.evaluate((node) => {
      const shortLabel = node.querySelector('.sidebar-version-short')
      if (!(shortLabel instanceof HTMLElement)) throw new Error('缺少折叠侧栏版本标记')
      return {
        scrollWidth: shortLabel.scrollWidth,
        clientWidth: shortLabel.clientWidth,
        sidebarWidth: node.closest('.sidebar')?.getBoundingClientRect().width ?? 0,
      }
    })
    expect(collapsedMetrics.scrollWidth).toBeLessThanOrEqual(collapsedMetrics.clientWidth)
    expect(collapsedMetrics.sidebarWidth).toBeLessThanOrEqual(72)
    await expectSidebarVersionContrast(page.locator('.sidebar-version-short'))
    await page.getByRole('button', { name: '展开侧边栏' }).click()
    await expect(page.locator('.sidebar .brand-lockup')).toBeVisible()
    await expect(page.getByRole('navigation', { name: '主菜单' }).getByRole('link', { name: '工作台' })).toBeVisible()
  }

  await page.setViewportSize({ width: 390, height: 844 })
  const mobileSidebar = page.getByTestId('app-sidebar')
  const mobileTrigger = page.getByRole('button', { name: '打开导航菜单' })
  await expect(mobileSidebar).toHaveAttribute('aria-hidden', 'true')
  await expect(mobileSidebar).toHaveAttribute('inert', '')
  await mobileTrigger.focus()
  await page.keyboard.press('Tab')
  await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid=app-sidebar]')))).toBe(false)

  await page.getByRole('button', { name: '打开导航菜单' }).click()
  await expect(mobileSidebar).not.toHaveAttribute('aria-hidden', 'true')
  await expect(mobileSidebar).not.toHaveAttribute('inert', '')
  await expect(page.getByRole('banner').getByRole('button', { name: '关闭导航菜单' })).toHaveAttribute('aria-expanded', 'true')
  // 品牌链接名称包含可见字标“SellYond”与副标题“跨境业务系统”，并补充“返回工作台”动作（Issue #39）。
  await expect(page.getByRole('link', { name: /SellYond.*跨境业务系统.*返回工作台/ })).toBeFocused()
  await expect(page.getByText('v0.1　local')).toBeVisible()
  await expectSidebarVersionContrast(page.locator('.sidebar-version-full'))
  for (let index = 0; index < 12; index += 1) {
    await page.keyboard.press('Tab')
    await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid=app-sidebar]')))).toBe(true)
  }

  await page.keyboard.press('Escape')
  await expect(page.getByRole('banner').getByRole('button', { name: '打开导航菜单' })).toBeVisible()
  await expect(page.getByRole('button', { name: '打开导航菜单' })).toBeFocused()
  await expect(mobileSidebar).toHaveAttribute('aria-hidden', 'true')
  await expect(mobileSidebar).toHaveAttribute('inert', '')

  await page.getByRole('button', { name: '打开导航菜单' }).click()
  await expect(page.getByRole('banner').getByRole('button', { name: '关闭导航菜单' })).toBeVisible()
  await openNavigationPage(page, '成员设置')
  await expect(page.getByRole('heading', { name: '成员设置' })).toBeVisible()
  await expect(page.getByRole('cell', { name: /E2E Member/ })).toBeVisible()
  await expect(page.getByRole('banner').getByRole('button', { name: '打开导航菜单' })).toBeVisible()
  await expect(page.locator('#main')).toBeFocused()
  await expect(page).toHaveTitle('成员设置 · SellYond')
})

/**
 * #56：移动端抽屉关闭时，侧栏必须真正离开视口（或不可见），不能只依赖 inert/aria-hidden。
 * inert 只阻止焦点和点击，不改变绘制；因此这里同时检查几何位置、计算样式和真实命中目标，
 * 确认汉堡按钮与主内容在视觉上未被遮挡，并且点击确实落在它们自己身上。
 */
test('hides the closed mobile drawer off-canvas so the menu button and main content stay usable', async ({ page }) => {
  // 每次运行使用唯一的合成账号与组织，避免本地、PR CI 和 main CI 之间互相覆盖测试状态。
  const suffix = `${process.env.CI ? 'ci' : 'local'}-${Date.now()}-${randomBytes(6).toString('hex')}`
  await page.setViewportSize({ width: 1280, height: 800 })
  await completeRegistration(page, { email: `sellyond-e2e-mobile-drawer-${suffix}@example.com`, password: `E2e-${randomBytes(18).toString('base64url')}!`, displayName: 'E2E Mobile Drawer Admin' })
  await submitNewOrganization(page, `E2E Mobile Drawer Organization ${suffix}`)
  await openNavigationPage(page, '组织资料')

  const shell = page.locator('#app-shell')
  const sidebar = page.getByTestId('app-sidebar')
  const openButton = page.getByRole('banner').getByRole('button', { name: '打开导航菜单' })
  const organizationNameInput = page.getByRole('main').getByLabel('组织名称')

  /** 读取侧栏的包围盒与计算样式；关闭态要求整个包围盒在视口左侧之外，或 visibility 为 hidden。 */
  async function sidebarGeometry() {
    return sidebar.evaluate((node) => {
      const rect = node.getBoundingClientRect()
      const style = getComputedStyle(node)
      return { left: rect.left, right: rect.right, visibility: style.visibility, viewportWidth: window.innerWidth }
    })
  }

  /** 在目标元素中心做真实命中测试，确认最上层元素属于目标本身，而不是覆盖其上的侧栏。 */
  async function expectHitTarget(target: Locator, context: string) {
    const hit = await target.evaluate((node) => {
      const rect = node.getBoundingClientRect()
      const topmost = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      return {
        ownsPoint: Boolean(topmost && node.contains(topmost)),
        insideSidebar: Boolean(topmost?.closest('[data-testid=app-sidebar]')),
      }
    })
    expect(hit.insideSidebar, `${context}：命中点被侧栏覆盖`).toBe(false)
    expect(hit.ownsPoint, `${context}：命中点不属于目标元素`).toBe(true)
  }

  for (const width of [375, 390, 561, 768, 850]) {
    const context = `viewport ${width}px`
    await page.setViewportSize({ width, height: 844 })
    await expect(shell, context).not.toHaveClass(/mobile-open/)
    // 关闭态：侧栏离开视口或不可见；过渡动画结束前可能处于中间位置，因此用 poll 等待稳定状态。
    await expect.poll(async () => {
      const geometry = await sidebarGeometry()
      return geometry.right <= 0 || geometry.visibility === 'hidden'
    }, { message: `${context}：关闭态侧栏仍覆盖视口` }).toBe(true)
    await expect(sidebar, context).toHaveAttribute('inert', '')
    await expectHitTarget(openButton, `${context} 汉堡按钮`)
    await expectHitTarget(organizationNameInput, `${context} 主内容表单`)

    // 打开态：真实点击汉堡按钮（Playwright 会校验按钮未被遮挡），侧栏作为视口内浮层出现。
    await openButton.click()
    await expect(shell, context).toHaveClass(/mobile-open/)
    await expect(page.locator('.backdrop'), context).toBeVisible()
    await expect.poll(async () => {
      const geometry = await sidebarGeometry()
      return geometry.visibility === 'visible' && geometry.left >= 0 && geometry.right <= geometry.viewportWidth && geometry.right > 0
    }, { message: `${context}：打开态侧栏未完整出现在视口内` }).toBe(true)
    await expect(page.getByRole('navigation', { name: '主菜单' }).getByRole('link', { name: '工作台' }), context).toBeVisible()

    // 点击侧栏右侧的 backdrop 区域关闭抽屉，之后恢复关闭态几何；先确认该点最上层确实是 backdrop。
    const { right } = await sidebarGeometry()
    const backdropPoint = { x: Math.min(width - 8, right + 24), y: 400 }
    const topmostAtBackdropPoint = await page.evaluate(({ x, y }) => {
      const topmost = document.elementFromPoint(x, y)
      return topmost?.closest('.backdrop') ? 'backdrop' : `${topmost?.tagName ?? 'none'}.${topmost?.className ?? ''}`
    }, backdropPoint)
    expect(topmostAtBackdropPoint, `${context}：抽屉外侧命中点不是 backdrop`).toBe('backdrop')
    await page.mouse.click(backdropPoint.x, backdropPoint.y)
    await expect(shell, context).not.toHaveClass(/mobile-open/)
    await expect.poll(async () => {
      const geometry = await sidebarGeometry()
      return geometry.right <= 0 || geometry.visibility === 'hidden'
    }, { message: `${context}：关闭后侧栏未离开视口` }).toBe(true)
  }

  // 抽屉关闭后主内容可以真实点击和输入。
  await organizationNameInput.click()
  await expect(organizationNameInput).toBeFocused()

  // 桌面宽度恢复常规侧栏：侧栏在视口内可见，且不出现抽屉态。
  await page.setViewportSize({ width: 851, height: 800 })
  await expect(shell).not.toHaveClass(/mobile-open/)
  await expect.poll(async () => {
    const geometry = await sidebarGeometry()
    return geometry.visibility === 'visible' && geometry.left === 0 && geometry.right > 0
  }, { message: '桌面侧栏未正常显示' }).toBe(true)
  await expect(page.getByRole('navigation', { name: '主菜单' }).getByRole('link', { name: '工作台' })).toBeVisible()
})

/**
 * #58：≤560px 时面包屑隐藏，顶栏“当前页”标签是移动端唯一的当前页文字指示。
 * 旧实现把标签塞进固定 40px 高的 COSS icon-lg 按钮并纵向堆叠，导致标签越过按钮底边框和 52px 顶栏。
 * 这里在多个窄屏宽度与各页面上读取真实渲染包围盒：标签必须完整落在按钮内，或完整位于按钮之外且不越出顶栏；
 * 同时确认标签文字与当前页面一致、汉堡按钮可访问名称与可点击性不变，561px 起标签隐藏、按钮回到纯图标。
 */
test('keeps the mobile current page label inside the 52px topbar without overflowing the menu button', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await login(page, fixture.admin)

  const menuButton = page.getByRole('banner').getByRole('button', { name: '打开导航菜单' })
  const label = page.locator('.topbar .mobile-current-page')

  /** 读取按钮、标签、顶栏的包围盒；标签不可见时返回 null，供 561px 以上断言隐藏。 */
  async function topbarGeometry() {
    return page.evaluate(() => {
      const box = (selector: string) => {
        const node = document.querySelector(selector)
        if (!(node instanceof HTMLElement) || getComputedStyle(node).display === 'none') return null
        const rect = node.getBoundingClientRect()
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height }
      }
      return { menu: box('.topbar .mobile-menu'), label: box('.topbar .mobile-current-page'), topbar: box('.topbar') }
    })
  }

  // 先在 390px 下逐页核对标签文字与实际页面一致（通过 hash 深链切换，等待页面标题确认已提交）。
  const pages: Array<[string, string]> = [
    ['workbench', '工作台'], ['organization', '组织资料'], ['members', '成员设置'], ['roles', '角色与权限'], ['settings', '个人设置'],
  ]
  for (const [hash, name] of pages) {
    await page.evaluate((next) => { window.location.hash = next }, hash)
    await expect(page).toHaveTitle(`${name} · SellYond`)
    await expect(label, `${hash} 页当前页标签`).toHaveText(name)
    await expect(label, `${hash} 页当前页标签`).toBeVisible()
  }

  // 用最长的页面名称做各窄屏宽度的几何检查，最容易暴露截断或溢出。
  await page.evaluate(() => { window.location.hash = 'roles' })
  await expect(page).toHaveTitle('角色与权限 · SellYond')
  for (const width of [320, 375, 390, 430, 559, 560]) {
    const context = `viewport ${width}px`
    await page.setViewportSize({ width, height: 844 })
    await expect(label, context).toBeVisible()
    const { menu, label: labelBox, topbar } = await topbarGeometry()
    expect(menu, context).not.toBeNull()
    expect(labelBox, context).not.toBeNull()
    expect(topbar, context).not.toBeNull()
    // 顶栏在 ≤850px 下固定为 52px 高。
    expect(topbar!.height, context).toBe(52)
    // 标签完整落在按钮内部，或与按钮在水平方向完全不重叠（独立元素）。
    const insideMenu = labelBox!.left >= menu!.left && labelBox!.right <= menu!.right && labelBox!.top >= menu!.top && labelBox!.bottom <= menu!.bottom
    const outsideMenu = labelBox!.left >= menu!.right || labelBox!.right <= menu!.left
    expect(insideMenu || outsideMenu, `${context}：标签压在汉堡按钮边框上`).toBe(true)
    // 标签与按钮都不得越出 52px 顶栏，标签底部不得低于按钮底部。
    expect(labelBox!.top, context).toBeGreaterThanOrEqual(topbar!.top)
    expect(labelBox!.bottom, context).toBeLessThanOrEqual(topbar!.bottom)
    expect(labelBox!.bottom, context).toBeLessThanOrEqual(menu!.bottom)
    expect(menu!.bottom, context).toBeLessThanOrEqual(topbar!.bottom)
    // 标签不得与右侧个人菜单按钮重叠，且整页没有横向溢出。
    const userButton = await page.getByTestId('profile-menu-trigger').boundingBox()
    expect(userButton, context).not.toBeNull()
    expect(labelBox!.right, context).toBeLessThanOrEqual(userButton!.x)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), context).toBe(true)
    // 汉堡按钮可访问名称不变，且按钮中心命中的是按钮本身。
    await expect(menuButton, context).toBeVisible()
    const ownsCenter = await menuButton.evaluate((node) => {
      const rect = node.getBoundingClientRect()
      const topmost = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      return Boolean(topmost && node.contains(topmost))
    })
    expect(ownsCenter, `${context}：汉堡按钮中心未命中按钮本身`).toBe(true)
  }

  // 真实点击汉堡按钮打开抽屉、Escape 关闭后焦点回到按钮，确认修复未影响 #1/#56 的交互。
  await page.setViewportSize({ width: 390, height: 844 })
  // 保留 390px 顶栏截图作为目视核对证据（随 trace 一起在失败时便于对照）。
  await page.locator('.topbar').screenshot({ path: 'test-results/e2e-mobile-current-page-390.png' })
  await menuButton.click()
  await expect(page.getByRole('banner').getByRole('button', { name: '关闭导航菜单' })).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Escape')
  await expect(menuButton).toBeFocused()

  // 561px 起标签隐藏、汉堡按钮回到纯图标；桌面宽度下汉堡按钮与标签均不显示。
  await page.setViewportSize({ width: 561, height: 844 })
  await expect(label).toBeHidden()
  await expect(menuButton).toBeVisible()
  const iconOnly = await topbarGeometry()
  expect(iconOnly.menu?.width).toBe(iconOnly.menu?.height)
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(label).toBeHidden()
  await expect(menuButton).toBeHidden()
  await expect(page.getByTestId('breadcrumb').getByText('角色与权限')).toBeVisible()
})

test('keeps Plan B role views and native switches inside desktop and mobile viewports', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await login(page, fixture.admin)
  await page.evaluate(() => { window.location.hash = 'roles' })
  await expect(page).toHaveTitle('角色与权限 · SellYond')
  await expect(page.getByText(/能力目录 v2/)).toBeVisible()
  const roleTabs = page.getByRole('tablist', { name: '角色权限视图' })
  const memberTab = roleTabs.getByRole('tab', { name: /Member 权限配置/ })
  const adminTab = roleTabs.getByRole('tab', { name: /Admin 固定权限/ })
  await expect(roleTabs.locator('[data-slot="tabs-tab"]')).toHaveCount(2)
  await expect(memberTab).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('heading', { name: 'Member（组织成员）' })).toBeVisible()
  await expect(page.locator('details')).toHaveCount(0)
  await expect(page.locator('[data-slot="collapsible"]')).toHaveCount(1)

  /** 收集视图内卡片、行、开关、滑块、状态标签和主列的实际几何。 */
  async function roleGeometry() {
    return page.evaluate(() => {
      const rectOf = (node: Element) => {
        const rect = node.getBoundingClientRect()
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height }
      }
      const visible = (selector: string) => Array.from(document.querySelectorAll(selector)).filter((node) => {
        const rect = node.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== 'hidden'
      })
      const switches = visible('[data-slot="switch"]')
      const main = document.querySelector('.main-column')
      return {
        innerWidth: window.innerWidth,
        cards: visibleRects('.role-card'),
        rows: visible('.capability-row').map((row) => ({ row: rectOf(row), copy: rectOf(row.querySelector('.capability-copy')!), state: rectOf(row.querySelector('.capability-switch, .capability-state')!) })),
        switches: switches.map((root) => {
          const thumb = root.querySelector('[data-slot="switch-thumb"]')!
          const label = root.closest('label')!
          const state = label.querySelector('.capability-switch-label')!
          const rootStyle = getComputedStyle(root)
          const thumbStyle = getComputedStyle(thumb)
          return {
            root: rectOf(root),
            thumb: rectOf(thumb),
            label: rectOf(label),
            state: rectOf(state),
            rootComputed: { width: Number.parseFloat(rootStyle.width), height: Number.parseFloat(rootStyle.height) },
            thumbComputed: { width: Number.parseFloat(thumbStyle.width), height: Number.parseFloat(thumbStyle.height) },
            rootMinHeight: rootStyle.minHeight,
            thumbAspect: thumbStyle.aspectRatio,
            stateScrollWidth: (state as HTMLElement).scrollWidth,
            stateClientWidth: (state as HTMLElement).clientWidth,
          }
        }),
        rowCollisions: visible('.capability-row').map((row) => {
          const copy = row.querySelector('.capability-copy')!.getBoundingClientRect()
          const state = row.querySelector('.capability-switch, .capability-state')!.getBoundingClientRect()
          return Math.max(0, Math.min(copy.right, state.right) - Math.max(copy.left, state.left)) * Math.max(0, Math.min(copy.bottom, state.bottom) - Math.max(copy.top, state.top))
        }),
        mainScrollWidth: main?.scrollWidth ?? -1,
        mainClientWidth: main?.clientWidth ?? -1,
      }
      function visibleRects(selector: string) {
        return visible(selector).map(rectOf)
      }
    })
  }

  /** 等待指示条完成位移/缩放，并精确比较它与当前选中角色页签的边界。 */
  async function waitForRoleIndicator(tab: Locator) {
    async function measure() {
      return tab.evaluate((selectedTab) => {
        const list = selectedTab.closest('[data-slot="tabs-list"]')
        const indicator = list?.querySelector('[data-slot="tab-indicator"]')
        if (!list || !indicator) throw new Error('角色页签或其指示条未挂载')
        const tabRect = selectedTab.getBoundingClientRect()
        const indicatorRect = indicator.getBoundingClientRect()
        return {
          selectedTab: { left: tabRect.left, right: tabRect.right, width: tabRect.width },
          indicator: { left: indicatorRect.left, right: indicatorRect.right, width: indicatorRect.width },
          errors: {
            left: Math.abs(indicatorRect.left - tabRect.left),
            right: Math.abs(indicatorRect.right - tabRect.right),
            width: Math.abs(indicatorRect.width - tabRect.width),
          },
        }
      })
    }
    await expect.poll(async () => {
      const metrics = await measure()
      return Math.max(metrics.errors.left, metrics.errors.right, metrics.errors.width)
    }, { timeout: 1_000 }).toBeLessThanOrEqual(1)
    const metrics = await measure()
    expect(metrics.errors.left, '角色页签指示条左边界与选中页签对齐').toBeLessThanOrEqual(1)
    expect(metrics.errors.right, '角色页签指示条右边界与选中页签对齐').toBeLessThanOrEqual(1)
    expect(metrics.errors.width, '角色页签指示条宽度与选中页签一致').toBeLessThanOrEqual(1)
    return metrics
  }

  /** 确认 375px 以上角色名称与计数保持同一行且都落在页签按钮内。 */
  async function expectRoleTabOnOneLine(tab: Locator, label: string) {
    const geometry = await tab.evaluate((button) => {
      const labelNode = Array.from(button.childNodes).find((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim())
      const count = button.querySelector('.role-tab-count')
      if (!labelNode || !count) throw new Error('角色页签标签或计数未渲染')
      const range = document.createRange()
      range.selectNodeContents(labelNode)
      const labelRect = range.getBoundingClientRect()
      const countRect = count.getBoundingClientRect()
      const buttonRect = button.getBoundingClientRect()
      const style = getComputedStyle(button)
      return {
        whiteSpace: style.whiteSpace,
        labelTop: labelRect.top,
        labelRight: labelRect.right,
        countTop: countRect.top,
        countLeft: countRect.left,
        countRight: countRect.right,
        buttonLeft: buttonRect.left,
        buttonRight: buttonRect.right,
        scrollWidth: button.scrollWidth,
        clientWidth: button.clientWidth,
      }
    })
    expect(geometry.whiteSpace, `${label} 不换行`).toBe('nowrap')
    expect(Math.abs(geometry.labelTop - geometry.countTop), `${label} 名称与计数处于同一行`).toBeLessThanOrEqual(1)
    expect(geometry.labelRight, `${label} 名称与计数不重叠`).toBeLessThanOrEqual(geometry.countLeft + 1)
    expect(geometry.countRight, `${label} 计数在按钮内`).toBeLessThanOrEqual(geometry.buttonRight + 1)
    expect(geometry.scrollWidth, `${label} 按钮不横向溢出`).toBeLessThanOrEqual(geometry.clientWidth + 1)
  }

  /** 等待受控 Switch 的滑块抵达 aria-checked 对应的静止端点。 */
  async function waitForSwitchToSettle(control: Locator) {
    await expect.poll(() => control.evaluate((root) => {
      const track = root.getBoundingClientRect()
      const thumb = root.querySelector('[data-slot="switch-thumb"]')!.getBoundingClientRect()
      const checked = root.getAttribute('aria-checked') === 'true'
      const expectedLeft = checked ? track.right - thumb.width - 1 : track.left + 1
      return Math.abs(thumb.left - expectedLeft)
    }), { timeout: 1_000 }).toBeLessThanOrEqual(1)
  }

  // GWT-1 / GWT-2 / GWT-3 / GWT-5：桌面与 375px 原生开关比例、滑块内边界、热区和标签间距。
  for (const width of [1440, 1280, 900, 390, 375, 320, 360, 560, 720]) {
    const context = `viewport ${width}px Member`
    await page.setViewportSize({ width, height: 900 })
    await expect(memberTab).toHaveAttribute('aria-selected', 'true')
    await waitForRoleIndicator(memberTab)
    if (width >= 375) {
      await expectRoleTabOnOneLine(memberTab, 'Member 权限配置')
      await expectRoleTabOnOneLine(adminTab, 'Admin 固定权限')
    }
    const geometry = await roleGeometry()
    expect(geometry.cards.length, context).toBe(1)
    expect(geometry.switches.length, context).toBeGreaterThan(0)
    expect(geometry.rowCollisions.every((area) => area === 0), `${context} 能力行说明与状态碰撞`).toBe(true)
    expect(geometry.mainScrollWidth, `${context} main 横向溢出`).toBeLessThanOrEqual(geometry.mainClientWidth)
    for (const card of geometry.cards) expect(card.right, `${context} 卡片超出视口`).toBeLessThanOrEqual(width + 0.5)
    for (const item of geometry.switches) {
      expect(item.rootMinHeight, `${context} Switch 不得继承 44px 热区高度`).not.toBe('44px')
      expect(item.label.height, `${context} 外部 label 热区`).toBeGreaterThanOrEqual(44)
      expect(item.root.width, `${context} 轨道宽`).toBeGreaterThanOrEqual(36)
      expect(item.root.width, `${context} 轨道宽`).toBeLessThanOrEqual(width < 640 ? 40 : 44)
      expect(item.root.height, `${context} 轨道高`).toBeGreaterThanOrEqual(20)
      expect(item.root.height, `${context} 轨道高`).toBeLessThanOrEqual(width < 640 ? 24 : 28)
      expect(item.root.width / item.root.height, `${context} 轨道宽高比`).toBeGreaterThanOrEqual(width < 640 ? 1.5 : 1.5)
      expect(item.root.width / item.root.height, `${context} 轨道宽高比`).toBeLessThanOrEqual(width < 640 ? 2 : 1.8)
      expect(Math.abs(item.root.width - item.rootComputed.width), `${context} 轨道计算宽度`).toBeLessThanOrEqual(1)
      expect(Math.abs(item.root.height - item.rootComputed.height), `${context} 轨道计算高度`).toBeLessThanOrEqual(1)
      expect(Math.abs(item.thumb.width - item.thumb.height), `${context} 滑块正圆`).toBeLessThanOrEqual(1)
      expect(item.thumb.width, `${context} 滑块尺寸`).toBeGreaterThanOrEqual(width < 640 ? 18 : 14)
      expect(item.thumb.width, `${context} 滑块尺寸`).toBeLessThanOrEqual(width < 640 ? 22 : 18)
      expect(Math.abs(item.thumb.width - item.thumbComputed.width), `${context} 滑块计算宽度`).toBeLessThanOrEqual(1)
      expect(Math.abs(item.thumb.height - item.thumbComputed.height), `${context} 滑块计算高度`).toBeLessThanOrEqual(1)
      expect(item.thumbAspect, `${context} 滑块 aspect-ratio`).toMatch(/1\s*\/\s*1/)
      expect(item.thumb.left, `${context} 滑块左边界`).toBeGreaterThanOrEqual(item.root.left - 0.5)
      expect(item.thumb.right, `${context} 滑块右边界`).toBeLessThanOrEqual(item.root.right + 0.5)
      expect(item.thumb.top, `${context} 滑块上边界`).toBeGreaterThanOrEqual(item.root.top - 0.5)
      expect(item.thumb.bottom, `${context} 滑块下边界`).toBeLessThanOrEqual(item.root.bottom + 0.5)
      expect(item.state.left - item.root.right, `${context} 状态文案水平间距`).toBeGreaterThanOrEqual(6)
      expect(item.state.left - item.thumb.right, `${context} 文案与滑块间距`).toBeGreaterThanOrEqual(6)
      expect(Math.abs((item.root.top + item.root.height / 2) - (item.state.top + item.state.height / 2)), `${context} 状态垂直居中`).toBeLessThanOrEqual(3)
      expect(item.stateScrollWidth, `${context} 状态文案截断`).toBeLessThanOrEqual(item.stateClientWidth + 1)
      expect(item.state.height, `${context} 状态文案换行`).toBeLessThanOrEqual(26)
    }
  }
  await expectTextContrastAA(page.locator('.capability-switch-label').first(), '角色开关状态文案')

  // 确认状态文字和控件本体都可操作，并在恢复后保持合成组织权限干净。
  const memberSwitch = page.getByRole('switch', { name: '允许 Member：查看成员清单' })
  const originalChecked = await memberSwitch.isChecked()
  const switchState = memberSwitch.locator('xpath=ancestor::label').locator('.capability-switch-label')
  for (const width of [1440, 1280, 390, 375]) {
    await page.setViewportSize({ width, height: 844 })
    await memberSwitch.scrollIntoViewIfNeeded()
    const before = await memberSwitch.evaluate((root) => {
      const track = root.getBoundingClientRect()
      const thumb = root.querySelector('[data-slot="switch-thumb"]')!.getBoundingClientRect()
      return { track: { left: track.left, right: track.right, top: track.top, bottom: track.bottom }, thumb: { left: thumb.left, right: thumb.right, top: thumb.top, bottom: thumb.bottom } }
    })
    await memberSwitch.click()
    const switchThumb = memberSwitch.locator('[data-slot="switch-thumb"]')
    await expect.poll(() => switchThumb.evaluate((thumb) => thumb.getBoundingClientRect().left), { timeout: 1_000 })
      .toBeGreaterThan(before.thumb.left + 8)
    const checkedLeft = await switchThumb.evaluate((thumb) => thumb.getBoundingClientRect().left)
    expect(checkedLeft, `viewport ${width}px 启用后滑块应明显右移`).toBeGreaterThan(before.thumb.left + 8)
    const checkedInside = await memberSwitch.evaluate((root) => {
      const track = root.getBoundingClientRect()
      const thumb = root.querySelector('[data-slot="switch-thumb"]')!.getBoundingClientRect()
      return thumb.left >= track.left - 1 && thumb.right <= track.right + 1 && thumb.top >= track.top - 1 && thumb.bottom <= track.bottom + 1
    })
    expect(checkedInside, `viewport ${width}px 启用后滑块应完全位于轨道内`).toBe(true)
    await memberSwitch.click()
    await expect.poll(() => switchThumb.evaluate((thumb) => thumb.getBoundingClientRect().left), { timeout: 1_000 })
      .toBeCloseTo(before.thumb.left, 0)
    expect(before.thumb.left).toBeGreaterThanOrEqual(before.track.left - 1)
    expect(before.thumb.right).toBeLessThanOrEqual(before.track.right + 1)
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await switchState.click()
  await expect(memberSwitch).toHaveAttribute('aria-checked', String(!originalChecked))
  await memberSwitch.click()
  await expect(memberSwitch).toHaveAttribute('aria-checked', String(originalChecked))

  // GWT-4 / GWT-5：语义、固定分组顺序、Admin 零开关和 planned 折叠零开关。
  const profileRow = page.getByRole('tabpanel', { name: /Member 权限配置/ }).locator('.capability-row').filter({ hasText: '查看组织资料' })
  await expect(profileRow.getByText('固定启用', { exact: true })).toBeVisible()
  await expect(profileRow.getByRole('switch')).toHaveCount(0)
  await expect(page.getByText('SystemManager')).toHaveCount(0)
  const memberModuleLabels = await page.locator('.capability-module-heading').allTextContents()
  expect(memberModuleLabels.slice(0, 5)).toEqual(['主数据', '成员', '审计', '组织', '集成'].filter((label) => memberModuleLabels.includes(label)))
  await page.getByRole('button', { name: /仅可配置/ }).click()
  await expect(page.locator('.capability-row').filter({ has: page.locator('[role="switch"]') })).toHaveCount(await page.getByRole('switch').count())
  await page.getByRole('button', { name: /全部能力/ }).click()
  await adminTab.click()
  await expect(adminTab).toHaveAttribute('aria-selected', 'true')
  await waitForRoleIndicator(adminTab)
  await expect(page.getByRole('switch')).toHaveCount(0)
  const adminPanel = page.locator('.roles-tabs').getByRole('tabpanel', { name: /Admin 固定权限/ })
  await expect(adminPanel.locator('.capability-save')).toHaveCount(0)
  await expect(adminPanel.getByText('始终可用 · 不可关闭').first()).toBeVisible()
  await expect(adminPanel.getByText('固定启用', { exact: true }).first()).toBeVisible()
  for (const width of [320, 360, 375, 390, 560, 720, 900, 1280, 1440]) {
    await page.setViewportSize({ width, height: 844 })
    await waitForRoleIndicator(adminTab)
    if (width >= 375) {
      await expectRoleTabOnOneLine(memberTab, 'Member 权限配置')
      await expectRoleTabOnOneLine(adminTab, 'Admin 固定权限')
    }
    const geometry = await roleGeometry()
    expect(geometry.cards.length, `viewport ${width}px Admin 卡片数`).toBe(1)
    expect(geometry.mainScrollWidth, `viewport ${width}px Admin 横向溢出`).toBeLessThanOrEqual(geometry.mainClientWidth)
    expect(geometry.rowCollisions.every((area) => area === 0), `viewport ${width}px Admin 能力行碰撞`).toBe(true)
    for (const card of geometry.cards) expect(card.right, `viewport ${width}px Admin 卡片超出视口`).toBeLessThanOrEqual(width + 0.5)
  }
  await page.locator('[data-slot="collapsible-trigger"]').click()
  await expect(page.getByText('待上线').first()).toBeVisible()
  await expect(page.locator('[data-slot="collapsible"] [role="switch"]')).toHaveCount(0)
  for (const width of [320, 375, 390, 900, 1440]) {
    await page.setViewportSize({ width, height: 844 })
    await waitForRoleIndicator(adminTab)
    const geometry = await roleGeometry()
    expect(geometry.mainScrollWidth, `viewport ${width}px planned 横向溢出`).toBeLessThanOrEqual(geometry.mainClientWidth)
    expect(geometry.rowCollisions.every((area) => area === 0), `viewport ${width}px planned 行碰撞`).toBe(true)
  }
  await page.locator('[data-slot="collapsible-trigger"]').click()
  await memberTab.click()
  await expect(memberTab).toHaveAttribute('aria-selected', 'true')
  const desktopIndicator = await waitForRoleIndicator(memberTab)
  if (page.viewportSize()!.width >= 375) {
    await expectRoleTabOnOneLine(memberTab, 'Member 权限配置')
    await expectRoleTabOnOneLine(adminTab, 'Admin 固定权限')
  }
  await waitForSwitchToSettle(memberSwitch)
  console.log('PLAN_B_TAB_GEOMETRY', JSON.stringify({ viewport: 1440, ...desktopIndicator }))
  await page.locator('.main-column').evaluate((element) => element.scrollTo(0, 0))
  await page.screenshot({ path: resolve(tmpdir(), 'sellyond-item11-plan-b-desktop.png'), fullPage: true })
  await page.setViewportSize({ width: 375, height: 812 })
  const mobileDrawerOpen = await page.locator('.app').evaluate((element) => element.classList.contains('mobile-open'))
  if (mobileDrawerOpen) await page.getByRole('button', { name: '关闭导航菜单' }).click()
  await expect(page.locator('.sidebar')).toBeHidden()
  const mobileIndicator = await waitForRoleIndicator(memberTab)
  await expectRoleTabOnOneLine(memberTab, 'Member 权限配置')
  await expectRoleTabOnOneLine(adminTab, 'Admin 固定权限')
  await waitForSwitchToSettle(memberSwitch)
  const mobileMain = await page.locator('.main-column').evaluate((element) => ({ scrollWidth: element.scrollWidth, clientWidth: element.clientWidth }))
  expect(mobileMain.scrollWidth).toBeLessThanOrEqual(mobileMain.clientWidth)
  console.log('PLAN_B_TAB_GEOMETRY', JSON.stringify({ viewport: 375, ...mobileIndicator, main: mobileMain }))
  await page.locator('.main-column').evaluate((element) => element.scrollTo(0, 0))
  await page.screenshot({ path: resolve(tmpdir(), 'sellyond-item11-plan-b-mobile-375.png'), fullPage: true })
})

test('retains role drafts across Plan B tabs, confirms Admin exit, focuses errors, and resets after save', async ({ page }) => {
  await login(page, fixture.admin)
  await openRoleCapabilitiesAndWait(page, fixture.organizationId)
  const memberTab = page.getByRole('tab', { name: /Member 权限配置/ })
  const adminTab = page.getByRole('tab', { name: /Admin 固定权限/ })
  const memberSwitch = page.getByRole('switch', { name: '允许 Member：查看成员清单' })
  const maintenanceSwitch = page.getByRole('switch', { name: '允许 Member：维护主数据' })
  const catalogViewSwitch = page.getByRole('switch', { name: '允许 Member：查看主数据' })
  const reason = page.locator('#role-change-reason')
  const beforeChecked = await memberSwitch.isChecked()
  await memberTab.focus()
  await page.keyboard.press('ArrowRight')
  await expect(adminTab).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(adminTab).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('ArrowLeft')
  await expect(memberTab).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(memberTab).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Tab')
  const memberPanel = page.getByRole('tabpanel', { name: /Member 权限配置/ })
  await expect(memberPanel).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: /全部能力/ })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: /仅可配置/ })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(maintenanceSwitch).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(catalogViewSwitch).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(memberSwitch).toBeFocused()
  await page.keyboard.press('Space')
  await reason.fill('保留跨页签的审计原因草稿。')
  await page.getByRole('button', { name: /仅可配置/ }).click()
  await expect(memberSwitch).toHaveCount(1)
  await expect(memberSwitch).toHaveAttribute('aria-checked', String(!beforeChecked))
  await expect(reason).toHaveValue('保留跨页签的审计原因草稿。')
  await page.getByRole('button', { name: /全部能力/ }).click()
  await adminTab.click()
  await expect(memberTab).toContainText('待保存 1')
  await expect(page.getByRole('status').filter({ hasText: 'Member 有 1 项权限变更尚未保存' })).toBeVisible()
  await expect(page.getByRole('button', { name: '返回 Member 并保存' })).toBeVisible()
  await expect(page.getByRole('switch')).toHaveCount(0)
  await openNavigationPage(page, '工作台')
  const confirm = page.getByRole('alertdialog')
  await expect(confirm.getByText('放弃未保存的更改？')).toBeVisible()
  await confirm.getByRole('button', { name: '继续编辑' }).click()
  await expect(adminTab).toHaveAttribute('aria-selected', 'true')
  await page.getByTestId('profile-menu-trigger').click()
  await page.getByRole('menuitem', { name: '退出登录' }).click()
  const logoutConfirm = page.getByRole('alertdialog')
  await expect(logoutConfirm.getByText('放弃未保存的更改？')).toBeVisible()
  await logoutConfirm.getByRole('button', { name: '继续编辑' }).click()
  await expect(adminTab).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('button', { name: '返回 Member 并保存' }).click()
  await expect(memberTab).toHaveAttribute('aria-selected', 'true')
  await expect(reason).toBeFocused()
  await expect(reason).toHaveValue('保留跨页签的审计原因草稿。')
  await expect(memberSwitch).toHaveAttribute('aria-checked', String(!beforeChecked))

  await reason.fill('x')
  await page.locator('.capability-save').evaluate((form) => (form as HTMLFormElement).requestSubmit())
  await expect(page.locator('#role-error-summary')).toBeFocused()
  await expect(reason).toHaveAttribute('aria-invalid', 'true')
  await expect(page.locator('#role-error-summary a[href="#role-change-reason"]')).toBeVisible()
  await expect(memberSwitch).toHaveAttribute('aria-checked', String(!beforeChecked))

  await page.route(`**/api/organizations/${fixture.organizationId}/role-capabilities/member`, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'request_failed' }) }))
  await reason.fill('本次保存模拟失败并保留草稿。')
  await page.getByRole('button', { name: '保存权限变更' }).click()
  await expect(page.locator('#role-error-summary')).toBeFocused()
  await expect(page.locator('#role-error-summary')).toContainText('本次选择和变更原因已保留')
  await expect(reason).toHaveValue('本次保存模拟失败并保留草稿。')
  await expect(memberSwitch).toHaveAttribute('aria-checked', String(!beforeChecked))
  await page.unroute(`**/api/organizations/${fixture.organizationId}/role-capabilities/member`)
  await reason.fill('允许 Member 查看成员清单并协作排班。')
  await expectSuccessAfterResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/role-capabilities/member`,
    () => page.getByRole('button', { name: '保存权限变更' }).click(), '权限已保存。Member 将在下一次请求时按新权限访问。')
  await expect(page.getByText('待保存 1', { exact: false })).toHaveCount(0)
  await expect(reason).toHaveValue('')
  await expect(page.locator('.role-sticky-reminder')).toHaveCount(0)

  // 恢复合成组织原权限，避免影响后续 E2E。
  await memberSwitch.click()
  await reason.fill('恢复 E2E 合成组织的初始权限配置。')
  await expectSuccessAfterResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/role-capabilities/member`,
    () => page.getByRole('button', { name: '保存权限变更' }).click(), '权限已保存。Member 将在下一次请求时按新权限访问。')
})

test('role configuration load failure offers a retry without fabricating capability data', async ({ page }) => {
  let requestCount = 0
  await page.route(`**/api/organizations/${fixture.organizationId}/role-capabilities`, async (route) => {
    requestCount += 1
    if (requestCount === 1) await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'request_failed' }) })
    else await route.continue()
  })
  await login(page, fixture.admin)
  await openNavigationPage(page, '角色与权限')
  await expect(page.getByText('暂时无法读取角色权限配置，请检查连接后重试。')).toBeVisible()
  await expect(page.locator('.roles-tabs')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '重新读取' })).toBeVisible()
  await page.getByRole('button', { name: '重新读取' }).click()
  await expect(page.getByText(/能力目录 v2/)).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByRole('tab', { name: /Member 权限配置/ })).toBeVisible()
})

test('opens functional routes as tabs and keeps the workbench tab pinned', async ({ page }) => {
  await login(page, fixture.admin)

  const tabs = page.getByRole('tablist', { name: '已打开的功能页面' })
  // 前置综合用例会修改此合成账号的默认起始页；先关闭额外页签以保证本用例独立。
  for (const closeButton of await tabs.getByRole('button', { name: /关闭.*页签/ }).all()) await closeButton.click()
  await page.getByRole('navigation', { name: '主菜单' }).getByRole('link', { name: '工作台', exact: true }).click()
  await expect(tabs.getByRole('tab', { name: '工作台' })).toHaveAttribute('aria-selected', 'true')
  await openNavigationPage(page, '成员设置')
  await expect(page).toHaveURL(/#members$/)
  await expect(tabs.getByRole('tab', { name: '成员设置' })).toHaveAttribute('aria-selected', 'true')

  await page.getByRole('navigation', { name: '主菜单' }).getByRole('link', { name: '角色与权限', exact: true }).click()
  await expect(tabs.getByRole('tab', { name: '角色与权限' })).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('button', { name: '关闭角色与权限页签' }).click()
  await expect(page).toHaveURL(/#members$/)
  await expect(tabs.getByRole('tab', { name: '成员设置' })).toHaveAttribute('aria-selected', 'true')

  await page.getByRole('button', { name: '关闭成员设置页签' }).click()
  await expect(page).toHaveURL(/#workbench$/)
  await expect(tabs.getByRole('tab', { name: '工作台' })).toHaveAttribute('aria-selected', 'true')
  await expect(tabs.getByRole('button', { name: /关闭工作台页签/ })).toHaveCount(0)
})

test('keeps mobile controls touchable and prevents iOS focus zoom', async ({ page }) => {
  for (const width of [1440, 1024, 375]) {
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/')
    await login(page, fixture.admin)
    const versionMetrics = await page.locator('.sidebar-version').evaluate((node) => ({
      scrollWidth: node.scrollWidth,
      clientWidth: node.clientWidth,
    }))
    expect(versionMetrics.scrollWidth).toBeLessThanOrEqual(versionMetrics.clientWidth)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    // 每次退出后等待登录页，避免下一次导航携带尚未失效的旧会话 Cookie。
    await logout(page)
  }
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()

  const emailInput = page.getByLabel('邮箱')
  const passwordInput = page.getByLabel('密码')
  await expectMobileFormControlsToPreventZoom(page, [emailInput, passwordInput])
  await emailInput.focus()
  await expectMobileFormControlsToPreventZoom(page, [emailInput, passwordInput])

  await login(page, fixture.admin)
  await expect(page.getByRole('button', { name: '打开导航菜单' })).toBeVisible()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible()

  await page.getByTestId('profile-menu-trigger').click()
  const profileItems = page.getByRole('menuitem')
  await expect(profileItems).toHaveCount(2)
  await expect(profileItems.nth(0)).toBeVisible()
  await expect(profileItems.nth(1)).toBeVisible()
  await page.getByRole('menuitem', { name: '个人设置' }).click()
  await expect(page.getByRole('heading', { name: '个人设置' })).toBeVisible()

  const settingsControls = [
    page.getByLabel('显示名称'),
    page.getByLabel('登录邮箱'),
    page.getByLabel('登录后的默认页面'),
  ]
  await expectMobileFormControlsToPreventZoom(page, settingsControls)
  await settingsControls[0].focus()
  await expectMobileFormControlsToPreventZoom(page, settingsControls)

  // 在窄屏下确认成员角色选择和管理操作仍可见、可访问。
  await page.getByRole('button', { name: '打开导航菜单' }).click()
  await openNavigationPage(page, '成员设置')
  await expect(page.getByRole('heading', { name: '成员设置' })).toBeVisible()
  await expectCachedMembersVisible(page)
  await expect(page.getByRole('cell', { name: /E2E Member/ })).toBeVisible({ timeout: e2eResponseTimeout })
  // 成员表格允许内部横向滚动，但读屏说明不能逃出滚动裁剪，把整个文档撑宽。
  const membersOverflow = await page.evaluate(() => ({
    documentScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    viewportWidth: window.innerWidth,
  }))
  await expect(page.getByRole('columnheader', { name: '成员操作' })).toBeAttached()
  expect(membersOverflow.documentScrollWidth).toBeLessThanOrEqual(membersOverflow.viewportWidth)
  expect(membersOverflow.bodyScrollWidth).toBeLessThanOrEqual(membersOverflow.viewportWidth)
  const memberRow = page.getByRole('row').filter({ hasText: 'E2E Member' })
  const memberRole = memberRow.getByLabel('E2E Member角色')
  const saveRoleButton = memberRow.getByRole('button', { name: '保存角色' })
  const statusButton = memberRow.getByRole('button', { name: '停用' })
  await expect(memberRole).toBeVisible()
  await expect(saveRoleButton).toBeVisible()
  await expect(statusButton).toBeVisible()
})

// 系统外壳按产品决策不提供组织切换器；个人菜单的可访问名称仍包含显示名称、角色和动作说明。
test('keeps the shell organization fixed and profile menu accessible on desktop and mobile', async ({ page }) => {
  test.setTimeout(60_000)
  await login(page, fixture.member)
  await expect(page.getByTestId('organization-switcher')).toHaveCount(0)
  const profileButton = page.locator('.user-button')
  const brandLink = page.locator('.sidebar .brand')
  await expect(brandLink).toHaveAccessibleName(/SellYond.*跨境业务系统.*返回工作台/)
  await expectProfileButtonName(page, fixture.member, '桌面端')
  await page.getByRole('button', { name: '打开个人菜单' }).click()
  await expect(page.getByRole('menu', { name: '个人菜单' })).toBeVisible()
  await expectProfileButtonName(page, fixture.member, '桌面端个人菜单展开态')
  await page.keyboard.press('Escape')
  await expect(profileButton).toHaveAttribute('aria-expanded', 'false')

  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.locator('.user-button .user-meta')).toBeHidden()
  await expectProfileButtonName(page, fixture.member, '移动端')
  await page.getByRole('button', { name: '打开导航菜单' }).click()
  await expect(page.getByRole('navigation', { name: '主菜单' })).toBeVisible()
  await expect(page.getByTestId('organization-switcher')).toHaveCount(0)
})

// 应用壳路由覆盖已确认的五个系统页面，并确认用户菜单可进入个人设置。
test('keeps shell titles and visible accessible names aligned across desktop pages', async ({ page }) => {
  test.setTimeout(60_000)
  await page.setViewportSize({ width: 1440, height: 900 })
  await login(page, fixture.admin)
  const profileButton = page.locator('.user-button')
  await expect(page.locator('.crumb')).toHaveCSS('font-size', '13px')
  await expect(page.locator('.crumb')).toHaveCSS('color', await page.locator('.user-role').evaluate((element) => getComputedStyle(element).color))
  await expect(page.locator('.crumb strong')).toHaveCSS('font-weight', '600')
  await expect(page.locator('.user-name')).toHaveCSS('font-size', '12px')
  await expect(page.locator('.user-name')).toHaveCSS('font-weight', '600')
  await expect(page.locator('.user-role')).toHaveCSS('font-size', '12px')
  const topbarTextFit = await page.locator('.user-meta').evaluate((element) => ({
    textHeight: element.getBoundingClientRect().height,
    avatarHeight: element.parentElement?.querySelector<HTMLElement>('[data-slot="avatar"]')?.getBoundingClientRect().height ?? 0,
  }))
  expect(topbarTextFit.textHeight).toBeLessThanOrEqual(topbarTextFit.avatarHeight)
  const sidebarTextFit = await page.locator('.sidebar-organization > span:last-child').evaluate((element) => ({
    textHeight: element.getBoundingClientRect().height,
    avatarHeight: element.parentElement?.querySelector<HTMLElement>('[data-slot="avatar"]')?.getBoundingClientRect().height ?? 0,
  }))
  expect(sidebarTextFit.textHeight).toBeLessThanOrEqual(sidebarTextFit.avatarHeight)
  await expect(page.locator('.topbar')).toHaveCSS('border-bottom-width', '1px')
  await expect(page.locator('.page-tabs-list')).toHaveCSS('padding-top', '4px')
  await expect(page.locator('.main-column')).toHaveCSS('scrollbar-width', 'none')
  const shellVerticalAlignment = await page.evaluate(() => ({
    navTop: document.querySelector('.nav')?.getBoundingClientRect().top ?? 0,
    tabsBottom: document.querySelector('.page-tabs-list')?.getBoundingClientRect().bottom ?? 0,
  }))
  // 桌面字体渲染在不同环境会带来最多约 6px 的首行偏移；这里只验证两段内容仍贴近对齐。
  expect(Math.abs(shellVerticalAlignment.navTop - shellVerticalAlignment.tabsBottom), JSON.stringify(shellVerticalAlignment)).toBeLessThanOrEqual(7)
  await expect(page.locator('.nav-group-toggle .nav-chevron').first()).toHaveCSS('font-size', '10px')
  await expect(page.locator('.user-chevron')).toHaveCSS('font-size', '10px')
  await expect(page.locator('.user-chevron')).toHaveCSS('width', '10px')
  await expect(page.locator('.user-chevron')).toHaveCSS('height', '10px')
  for (const label of ['工作台', '组织资料', '成员设置', '角色与权限']) {
    await openNavigationPage(page, label)
    await expect(page).toHaveTitle(`${label} · SellYond`)
    await expect(page.locator('.sidebar .brand')).toHaveAccessibleName(/SellYond.*跨境业务系统.*返回工作台/)
    await expectProfileButtonName(page, fixture.admin, `桌面端${label}页`)
  }
  await profileButton.click()
  await page.getByRole('menuitem', { name: '个人设置' }).click()
  await expect(page).toHaveTitle('个人设置 · SellYond')
  await expectProfileButtonName(page, fixture.admin, '个人设置页')
})

/** 断言个人菜单按钮名称包含显示名称、角色和与展开状态一致的动作，且不包含登录邮箱。 */
async function expectProfileButtonName(page: Page, account: Fixture['admin'], state: string) {
  const profileButton = page.locator('.user-button')
  const userName = ((await profileButton.locator('.user-name').textContent()) ?? '').trim()
  const userRole = ((await profileButton.locator('.user-role').textContent()) ?? '').trim()
  const action = (await profileButton.getAttribute('aria-expanded')) === 'true' ? '关闭个人菜单' : '打开个人菜单'
  expect(userName.length, `${state}：显示名称`).toBeGreaterThan(0)
  expect(userRole.length, `${state}：用户角色`).toBeGreaterThan(0)
  await expect(profileButton, `${state}：个人菜单按钮`).toHaveAccessibleName(new RegExp(`${escapeRegExp(userName)}.*${escapeRegExp(userRole)}.*${action}`))
  await expect(profileButton, `${state}：个人菜单按钮不含邮箱`).not.toHaveAccessibleName(new RegExp(escapeRegExp(account.email)))
}

/** 把任意可见文字转成正则字面量，避免组织名或显示名称中的特殊字符改变匹配含义。 */
function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// 最后完成工作台引导，避免影响同一 E2E 夹具中验证初始引导和 Member 权限的其他用例。
test('shows the workbench dashboard only after all four setup steps are explicitly confirmed', async ({ page }) => {
  test.setTimeout(90_000)
  await login(page, fixture.admin)
  await page.setViewportSize({ width: 1440, height: 900 })
  await openNavigationPage(page, '工作台')
  const guide = page.getByTestId('workbench-setup')
  const setupPath = `/api/organizations/${fixture.organizationId}/workbench-setup`
  const initialState = await page.evaluate(async (path) => (await fetch(path)).json(), setupPath) as { setup: { completedSteps: string[] } }
  const orderedSteps = [
    { id: 'organization', title: '完善组织资料' },
    { id: 'business', title: '设置业务参数' },
    { id: 'members', title: '成员设置' },
    { id: 'roles', title: '确认角色与权限' },
  ]
  for (const step of orderedSteps.filter(({ id }) => !initialState.setup.completedSteps.includes(id))) {
    await guide.getByTestId('setup-step').filter({ hasText: step.title }).getByRole('button').click()
    await expect(page).toHaveURL(new RegExp(`#${step.id === 'members' ? 'members' : step.id}`))
    const afterVisit = await page.evaluate(async (path) => (await fetch(path)).json(), setupPath) as { setup: { completedSteps: string[] } }
    expect(afterVisit.setup.completedSteps).not.toContain(step.id)
    const response = await page.evaluate(async ({ path, stepId }) => fetch(path, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stepId }) }).then((result) => result.json()), { path: setupPath, stepId: step.id }) as { setup: { completedSteps: string[] } }
    expect(response.setup.completedSteps).toContain(step.id)
    await openNavigationPage(page, '工作台')
  }
  const finalState = await page.evaluate(async (path) => (await fetch(path)).json(), setupPath) as { setup: { completed: boolean; completedSteps: string[] } }
  expect([...finalState.setup.completedSteps].sort()).toEqual(orderedSteps.map(({ id }) => id).sort())
  expect(finalState.setup.completed).toBe(true)
  await expect(page.getByTestId('workbench-setup')).toHaveCount(0)
  await expect(page.getByTestId('workbench-dashboard')).toBeVisible()
  await expect(page.getByRole('heading', { name: '看板模式', exact: true })).toBeVisible()
  await expect(page.getByText('状态二：', { exact: true })).toHaveCount(0)
  await expect(page.getByText('4 项设置已完成', { exact: true })).toBeVisible()
  await expect(page.getByTestId('workbench-dashboard').locator('.page-heading')).toHaveCount(0)
  // 回归 Issue #117：看板态只能有应用壳一个 main 地标，DOM 中也不能残留嵌套 main。
  await expect(page.getByRole('main')).toHaveCount(1)
  await expect(page.locator('main')).toHaveCount(1)
  await expect(page.locator('main main')).toHaveCount(0)
  await expect(page.getByText('模拟数据').first()).toBeVisible()
  await expect(page.getByTestId('recent-activity')).toBeVisible()
  // 回归 Issue #101：确认真实看板订单卡在桌面与移动视口都加载正确的白色购物车字形。
  const orderCard = page.locator('.workbench-kpi').filter({ hasText: '今日订单数' })
  const cartIcon = orderCard.locator('i.fi-rr-shopping-cart')
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 })
    await expect(cartIcon).toBeVisible()
    const glyph = await cartIcon.evaluate(async (element) => {
      await document.fonts.load('16px uicons-regular-rounded')
      const style = getComputedStyle(element, '::before')
      return {
        content: style.content,
        codepoint: style.content.codePointAt(1),
        font: style.fontFamily,
        color: getComputedStyle(element).color,
        loaded: document.fonts.check('16px uicons-regular-rounded'),
      }
    })
    expect(glyph.content, `${width}px 视口应显示购物车字形`).not.toBe('none')
    expect(glyph.codepoint).toBe(0xfbfc)
    expect(glyph.font).toContain('uicons-regular-rounded')
    expect(glyph.color).toBe('rgb(255, 255, 255)')
    expect(glyph.loaded).toBe(true)
    // 临时保留两种视口截图用于确认 glyph 本身是购物车；test-results 不进入版本控制。
    await page.screenshot({ path: `test-results/issue-101-dashboard-${width}.png` })
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  // 完成态也固定相同视口截图，作为第二种原型状态的实现证据。
  await page.screenshot({ path: 'docs/prototypes/workbench-parity/implementation-dashboard-1440x900.png' })

  // 在同一 1440×900 视口下截取原型看板态。
  await page.goto('/prototype.html#workbench')
  await page.locator('.prototype-workbench-section').nth(1).scrollIntoViewIfNeeded()
  await page.screenshot({ path: 'docs/prototypes/workbench-parity/prototype-dashboard-1440x900.png' })
})
