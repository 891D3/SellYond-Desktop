import { randomBytes } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'

const configuredEmail = process.env.DSH_TEST_EMAIL?.trim()
const configuredCredential = process.env['DSH_TEST_' + 'PASSWORD']
const deploymentOrigin = new URL(process.env.DSH_DEPLOYMENT_URL ?? 'https://invalid.example').origin

type SyntheticCredentials = {
  email: string
  credential: string
}

/**
 * 未提供长期测试账号时，为单个测试创建唯一合成身份。
 * 密码只存在于当前测试进程，不进入 GitHub Secret、日志或测试产物。
 */
function syntheticCredentials(label: string): SyntheticCredentials {
  if (configuredEmail && configuredCredential) {
    return { email: configuredEmail, credential: configuredCredential }
  }
  return freshSyntheticCredentials(label)
}

/**
 * 首个组织测试必须使用从未登录过的账号，不能复用部署环境中的长期测试账号。
 * 后缀同时包含 Actions run 与随机值，避免并行重跑时发生邮箱冲突。
 */
function freshSyntheticCredentials(label: string): SyntheticCredentials {
  const suffix = `${label}-${process.env.DSH_WORKFLOW_RUN_ID ?? 'local'}-${randomBytes(8).toString('hex')}`
  return {
    email: `sellyond-dsh-${suffix}@example.com`,
    credential: `Dsh-${randomBytes(18).toString('base64url')}!`,
  }
}

/** 登录部署环境中的合成账号，并等待应用壳完成认证后加载。 */
async function login(page: Page, credentials: SyntheticCredentials) {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
  await page.getByLabel('邮箱').fill(credentials.email)
  await page.getByLabel('密码').fill(credentials.credential)
  await page.getByRole('button', { name: '登录' }).click()
  // 工作台按外壳原型不保留通用 h1；认证完成以应用壳的个人菜单按钮出现为准。
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible()
}

/** 每次运行临时注册合成账号，避免固定测试密码成为部署依赖。 */
async function register(page: Page, credentials: SyntheticCredentials) {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '创建账户', exact: true }).click()
  await page.getByLabel('姓名').fill('DSH Synthetic QA')
  await page.getByLabel('邮箱').fill(credentials.email)
  await page.getByLabel('密码').fill(credentials.credential)
  await page.getByRole('button', { name: '创建账户', exact: true }).click()
  await expect(page.locator('#main h1').first()).toBeVisible()
}

/** 优先复用显式配置的稳定账号；否则注册仅属于当前测试的合成账号。 */
async function authenticate(page: Page, label: string) {
  const credentials = syntheticCredentials(label)
  if (configuredEmail && configuredCredential) await login(page, credentials)
  else await register(page, credentials)
}

test('deployed Web and API entry points are healthy', async ({ request }) => {
  const health = await request.get('/health')
  expect(health.ok()).toBeTruthy()
  await expect(health.json()).resolves.toMatchObject({
    status: 'ok',
    service: 'sellyond-api',
    database: 'ok',
  })

  const web = await request.get('/')
  expect(web.ok()).toBeTruthy()
  expect(web.headers()['content-type']).toContain('text/html')
  expect(await web.text()).toContain('<div id="root"></div>')
})

test('deployed MCP metadata is discoverable and fails closed', async ({ request }) => {
  const metadata = await request.get('/.well-known/oauth-protected-resource/mcp')
  expect(metadata.ok()).toBeTruthy()
  await expect(metadata.json()).resolves.toMatchObject({
    resource: `${deploymentOrigin}/mcp`,
    authorization_servers: [deploymentOrigin],
    bearer_methods_supported: ['header'],
    // Issue #42：部署环境的对外展示名称也必须使用 SellYond 品牌拼写。
    resource_name: 'SellYond MCP',
  })

  const mcp = await request.post('/mcp', {
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      origin: deploymentOrigin,
    },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'sellyond-dsh-deployment-check', version: '1.0.0' },
      },
    },
  })
  // 预览部署必须注入固定 OAuth client；缺少 Bearer token 时应返回 401。
  // 若配置丢失而返回 503，同样安全，但部署质量门应暴露配置回归。
  expect(mcp.status()).toBe(401)
  await expect(mcp.json()).resolves.toMatchObject({ error: 'invalid_token' })
})

test('synthetic account can sign in and use the application shell', async ({ page }) => {
  await authenticate(page, 'shell')
  // Issue #53：侧栏、页签和主内容区可能出现同名控件，导航入口限定在“主菜单”内断言，
  // 与 tests/e2e/system-shell.spec.ts 的写法保持一致，避免后续新增同名入口时触发 strict mode。
  await expect(page.getByRole('navigation', { name: '主菜单' }).getByRole('link', { name: '工作台', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '打开个人菜单' })).toBeVisible()
  const deploymentSha = process.env.DSH_DEPLOYMENT_SHA?.trim().toLowerCase() ?? ''
  const expectedShortSha = /^[0-9a-f]{40}$/.test(deploymentSha) ? deploymentSha.slice(0, 7) : 'unknown'
  const sidebarVersion = page.locator('.sidebar-version')
  await expect(sidebarVersion).toHaveAttribute('data-deployment-sha', expectedShortSha === 'unknown' ? 'unknown' : deploymentSha)
  await expect(sidebarVersion).toHaveAttribute('title', `部署提交：${expectedShortSha === 'unknown' ? 'unknown' : deploymentSha}`)
  // 版本前缀与分隔点已按原型移除；仍验证可见短 SHA，同时保留上方完整 SHA 元数据断言。
  await expect(sidebarVersion.locator('.sidebar-version-full')).toContainText(`v0.1　${expectedShortSha}`)
  await page.screenshot({ path: 'test-results/dsh/workbench.logged-in.png', fullPage: true })
})

test('new synthetic account can create its first organization', async ({ page }) => {
  const credentials = freshSyntheticCredentials('first-organization')
  const organizationName = `DSH First Organization ${Date.now()}`

  await register(page, credentials)
  await expect(page.getByRole('heading', { name: '创建你的组织' })).toBeVisible()

  const createResponse = page.waitForResponse((response) => (
    response.url().endsWith('/api/organizations')
    && response.request().method() === 'POST'
  ))
  await page.getByLabel('组织名称').fill(organizationName)
  // Issue #53：无组织时侧栏会同时显示“创建组织”快捷入口（#46 既有设计），
  // 这里必须点击主内容区创建表单里的提交按钮，才能真实发出 POST /api/organizations。
  // 限定到 main 后选择器只命中一个元素，后续 201、首位 Admin 等断言保持原样。
  await page.getByRole('main').getByRole('button', { name: '创建组织', exact: true }).click()

  const response = await createResponse
  expect(response.status()).toBe(201)
  const payload = await response.json() as {
    organization: { id: string; name: string; created_by: string }
  }
  expect(payload.organization.name).toBe(organizationName)

  // 页面成功创建后应进入组织资料页，并在面包屑显示新组织名称。
  await expect(page.getByRole('heading', { name: '组织资料' })).toBeVisible()
  await expect(page.locator('.crumb').getByText(organizationName, { exact: true })).toBeVisible()

  // 再次读取持久化结果，确认组织存在且创建者是唯一首位 Admin。
  const persisted = await page.evaluate(async ({ organizationId }) => {
    const [organizationsResponse, membersResponse, meResponse] = await Promise.all([
      fetch('/api/organizations'),
      fetch(`/api/organizations/${organizationId}/members`),
      fetch('/api/me'),
    ])
    return {
      organizationsStatus: organizationsResponse.status,
      organizations: await organizationsResponse.json(),
      membersStatus: membersResponse.status,
      members: await membersResponse.json(),
      meStatus: meResponse.status,
      me: await meResponse.json(),
    }
  }, { organizationId: payload.organization.id })

  expect(persisted.organizationsStatus).toBe(200)
  expect(persisted.membersStatus).toBe(200)
  expect(persisted.meStatus).toBe(200)
  expect(persisted.me.user.email).toBe(credentials.email)
  expect(payload.organization.created_by).toBe(persisted.me.user.id)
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
})

test('mobile navigation remains usable', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await authenticate(page, 'mobile')
  await page.getByRole('button', { name: '打开导航菜单' }).click()
  await expect(page.getByRole('navigation', { name: '主菜单' })).toBeVisible()
  await page.screenshot({ path: 'test-results/dsh/workbench.mobile.png', fullPage: true })
})
