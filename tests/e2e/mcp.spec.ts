import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { expect, test } from '@playwright/test'
import { createHash, randomBytes } from 'node:crypto'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const webOrigin = `http://127.0.0.1:${process.env.SELLYOND_E2E_WEB_PORT ?? '4174'}`
const apiOrigin = `http://127.0.0.1:${process.env.SELLYOND_E2E_API_PORT ?? '8790'}`

type Fixture = {
  admin: { email: string; password: string }
}

async function fixture() {
  return JSON.parse(
    await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8'),
  ) as Fixture
}

function initializeRequest(endpoint: string) {
  return new Request(endpoint, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'sellyond-e2e', version: '1.0.0' },
      },
    }),
  })
}

/** 通过真实 Node API TCP 监听端口发送请求，同时指定经过代理后的 Host。 */
function postMcpWithHost(host: string, token?: string) {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'sellyond-host-regression', version: '1.0.0' },
    },
  })
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const request = httpRequest({
      hostname: '127.0.0.1',
      port: Number(process.env.SELLYOND_E2E_API_PORT ?? '8790'),
      path: '/mcp',
      method: 'POST',
      headers: {
        host,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        origin: webOrigin,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        'content-length': Buffer.byteLength(body),
      },
    }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    request.on('error', reject)
    request.end(body)
  })
}

/** 从一次登录响应中提取后续浏览器 API 请求所需的会话 Cookie。 */
function sessionCookie(response: Response) {
  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith('sellyond_session='))
  if (!cookie) throw new Error('登录响应没有返回 SellYond 会话 Cookie')
  return cookie.split(';', 1)[0]!
}

/**
 * 完成一次真实的 MCP OAuth 授权：
 * PKCE 授权请求 → 用户登录 → consent → code exchange。
 */
async function authorizeMcp(account: Fixture['admin']) {
  const verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const state = randomBytes(12).toString('base64url')
  const callback = 'http://127.0.0.1:3333/callback'
  const authorizeUrl = new URL(`${apiOrigin}/oauth/authorize`)
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: 'sellyond-e2e-client',
    redirect_uri: callback,
    scope: 'system:status',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString()

  const authorizeResponse = await fetch(authorizeUrl, { redirect: 'manual' })
  expect(authorizeResponse.status).toBe(302)
  const consentUrl = new URL(authorizeResponse.headers.get('location') ?? '')
  const authorizationId = consentUrl.searchParams.get('authorization_id')
  expect(authorizationId).toBeTruthy()

  const signInResponse = await fetch(`${apiOrigin}/api/auth/sign-in`, {
    method: 'POST',
    headers: {
      origin: `${webOrigin}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      email: account.email,
      password: account.password,
    }),
  })
  expect(signInResponse.status).toBe(200)
  const cookie = sessionCookie(signInResponse)

  const detailsResponse = await fetch(
    `${apiOrigin}/api/oauth/authorizations/${authorizationId}`,
    { headers: { cookie } },
  )
  expect(detailsResponse.status).toBe(200)
  await expect(detailsResponse.json()).resolves.toMatchObject({
    redirect_uri: callback,
    scope: 'system:status',
  })

  const consentResponse = await fetch(
    `${apiOrigin}/api/oauth/authorizations/${authorizationId}/consent`,
    {
      method: 'POST',
      headers: {
        cookie,
        origin: `${webOrigin}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action: 'approve' }),
    },
  )
  expect(consentResponse.status).toBe(200)
  const consent = await consentResponse.json() as { redirect_url?: string }
  const redirectUrl = new URL(consent.redirect_url ?? '')
  expect(redirectUrl.searchParams.get('state')).toBe(state)
  const code = redirectUrl.searchParams.get('code')
  expect(code).toBeTruthy()

  const tokenResponse = await fetch(`${apiOrigin}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: 'sellyond-e2e-client',
      code: code!,
      redirect_uri: callback,
      code_verifier: verifier,
    }),
  })
  expect(tokenResponse.status).toBe(200)
  return {
    tokens: await tokenResponse.json() as {
      access_token: string
      refresh_token: string
      token_type: string
      expires_in: number
      scope: string
    },
    cookie,
  }
}

test('protects MCP and advertises OAuth discovery from the local Node.js API', async () => {
  const metadataResponse = await fetch(`${apiOrigin}/.well-known/oauth-protected-resource/mcp`)
  expect(metadataResponse.status).toBe(200)
  await expect(metadataResponse.json()).resolves.toMatchObject({
    resource: `${webOrigin}/mcp`,
    authorization_servers: [`${webOrigin}`],
    bearer_methods_supported: ['header'],
    // resource_name 是对外展示名称，品牌名必须为 SellYond（Issue #42）。
    resource_name: 'SellYond MCP',
  })

  const request = initializeRequest(`${apiOrigin}/mcp`)
  const mcpResponse = await fetch(request, {
    headers: {
      ...Object.fromEntries(request.headers),
      origin: `${webOrigin}`,
    },
  })
  expect(mcpResponse.status).toBe(401)
  expect(mcpResponse.headers.get('www-authenticate')).toContain('Bearer')
  expect(mcpResponse.headers.get('www-authenticate')).toContain(
    `resource_metadata="${webOrigin}/.well-known/oauth-protected-resource/mcp"`,
  )
  await expect(mcpResponse.json()).resolves.toMatchObject({ error: 'invalid_token' })
})

test('Node API allows only configured API and APP hosts before returning MCP auth challenge', async () => {
  for (const token of [undefined, 'invalid-host-regression-token']) {
    const apiHost = await postMcpWithHost('auth-test.example.invalid', token)
    expect(apiHost.status).toBe(401)
    expect(apiHost.headers['www-authenticate']).toContain('Bearer')
    expect(apiHost.headers['www-authenticate']).toContain(
      `${webOrigin}/.well-known/oauth-protected-resource/mcp`,
    )
    expect(JSON.parse(apiHost.body)).toMatchObject({ error: 'invalid_token' })
  }

  const appHost = await postMcpWithHost(new URL(webOrigin).host)
  expect(appHost.status).toBe(401)
  expect(appHost.headers['www-authenticate']).toContain('Bearer')

  const arbitraryHost = await postMcpWithHost('attacker.invalid')
  expect(arbitraryHost.status).toBe(403)
  expect(arbitraryHost.body).toContain('Invalid Host')
})

test('returns an actionable sign-up error from the local Node.js API', async () => {
  const response = await fetch(`${apiOrigin}/api/auth/sign-up`, {
    method: 'POST',
    headers: { origin: `${webOrigin}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      displayName: 'Local API sign-up validation',
      email: 'not-an-email',
      password: 'Unsupported-email-test-2026',
    }),
  })
  const payload = await response.json() as { error?: string }
  expect(response.status).toBe(400)
  expect(payload.error).toBe('invalid_signup_input')
})

test('signs in through the local Node.js API', async () => {
  const { admin } = await fixture()
  const response = await fetch(`${apiOrigin}/api/auth/sign-in`, {
    method: 'POST',
    headers: { origin: `${webOrigin}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      email: admin.email,
      password: admin.password,
    }),
  })
  expect(response.status).toBe(200)
  await expect(response.json()).resolves.toMatchObject({
    authenticated: true,
    user: { email: admin.email },
  })
  expect(response.headers.get('set-cookie')).toMatch(/sellyond_session=/)
})

test('rejects an ordinary browser access token at the local Node.js MCP endpoint', async () => {
  const { admin } = await fixture()
  const signInResponse = await fetch(`${apiOrigin}/api/auth/sign-in`, {
    method: 'POST',
    headers: { origin: `${webOrigin}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      email: admin.email,
      password: admin.password,
    }),
  })
  expect(signInResponse.status).toBe(200)
  const cookies = signInResponse.headers.getSetCookie()
  const sessionCookie = cookies.find((cookie) => cookie.startsWith('sellyond_session='))
  expect(sessionCookie).toBeTruthy()
  const sessionToken = sessionCookie!.split(';', 1)[0]!.slice('sellyond_session='.length)

  const request = initializeRequest(`${apiOrigin}/mcp`)
  const mcpResponse = await fetch(`${apiOrigin}/mcp`, {
    method: 'POST',
    headers: {
      ...request.headers,
      origin: `${webOrigin}`,
      authorization: `Bearer ${sessionToken}`,
    },
    body: await request.text(),
  })
  expect(mcpResponse.status).toBe(401)
  await expect(mcpResponse.json()).resolves.toMatchObject({ error: 'invalid_token' })
})

test('completes OAuth, refreshes tokens, and rejects access after grant revocation', async () => {
  const { admin } = await fixture()
  const { tokens, cookie } = await authorizeMcp(admin)
  expect(tokens.token_type).toBe('Bearer')
  expect(tokens.scope).toBe('system:status')
  expect(tokens.expires_in).toBe(3600)

  const authorizedRequest = initializeRequest(`${apiOrigin}/mcp`)
  const authorizedResponse = await fetch(`${apiOrigin}/mcp`, {
    method: 'POST',
    headers: {
      ...Object.fromEntries(authorizedRequest.headers),
      origin: `${webOrigin}`,
      authorization: `Bearer ${tokens.access_token}`,
    },
    body: await authorizedRequest.text(),
  })
  expect(authorizedResponse.status).toBe(200)

  const refreshResponse = await fetch(`${apiOrigin}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: 'sellyond-e2e-client',
      refresh_token: tokens.refresh_token,
    }),
  })
  expect(refreshResponse.status).toBe(200)
  const refreshed = await refreshResponse.json() as {
    access_token: string
    refresh_token: string
  }
  expect(refreshed.access_token).not.toBe(tokens.access_token)
  expect(refreshed.refresh_token).not.toBe(tokens.refresh_token)

  const reusedRefreshResponse = await fetch(`${apiOrigin}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: 'sellyond-e2e-client',
      refresh_token: tokens.refresh_token,
    }),
  })
  expect(reusedRefreshResponse.status).toBe(400)
  await expect(reusedRefreshResponse.json()).resolves.toMatchObject({
    error: 'invalid_grant',
  })

  const grantsResponse = await fetch(`${apiOrigin}/api/oauth/grants`, {
    headers: { cookie },
  })
  expect(grantsResponse.status).toBe(200)
  await expect(grantsResponse.json()).resolves.toMatchObject({
    grants: [{
      clientId: 'sellyond-e2e-client',
      scopes: ['system:status'],
    }],
  })

  const revokeResponse = await fetch(
    `${apiOrigin}/api/oauth/grants/sellyond-e2e-client`,
    {
      method: 'DELETE',
      headers: {
        cookie,
        origin: `${webOrigin}`,
      },
    },
  )
  expect(revokeResponse.status).toBe(200)
  await expect(revokeResponse.json()).resolves.toEqual({ revoked: true })

  const request = initializeRequest(`${apiOrigin}/mcp`)
  const rejectedResponse = await fetch(`${apiOrigin}/mcp`, {
    method: 'POST',
    headers: {
      ...Object.fromEntries(request.headers),
      origin: `${webOrigin}`,
      authorization: `Bearer ${refreshed.access_token}`,
    },
    body: await request.text(),
  })
  expect(rejectedResponse.status).toBe(401)
})

test('serves the Web application and consent route from the local Vite server', async () => {
  const response = await fetch(`${webOrigin}/`)
  expect(response.ok).toBe(true)
  expect(response.headers.get('content-type')).toContain('text/html')
  expect(await response.text()).toContain('<div id="root"></div>')

  const consentResponse = await fetch(`${webOrigin}/oauth/consent?authorization_id=00000000-0000-4000-8000-000000000000`)
  expect(consentResponse.ok).toBe(true)
  expect(consentResponse.headers.get('content-type')).toContain('text/html')
  expect(await consentResponse.text()).toContain('<div id="root"></div>')
})

/**
 * Issue #42：通过真实浏览器走一次 OAuth 授权请求，进入授权确认页后检查可见文案。
 * 授权请求由 Node API 的 /oauth/authorize 创建并 302 到 Web 的 /oauth/consent，
 * 用户在同一页面用合成 Admin 账号登录后看到确认页；本用例只读取文案，不提交授权。
 */
test('shows the SellYond brand on the OAuth consent page', async ({ page }) => {
  const { admin } = await fixture()
  const verifier = randomBytes(48).toString('base64url')
  const authorizeUrl = new URL(`${apiOrigin}/oauth/authorize`)
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: 'sellyond-e2e-client',
    redirect_uri: 'http://127.0.0.1:3333/callback',
    scope: 'system:status',
    state: randomBytes(12).toString('base64url'),
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString()

  // 授权端点会跳转到应用 Origin 下的确认页，未登录时先显示登录表单。
  await page.goto(authorizeUrl.toString())
  await expect.poll(() => new URL(page.url()).origin).toBe(webOrigin)
  await expect.poll(() => new URL(page.url()).pathname).toBe('/oauth/consent')
  await expect.poll(() => new URL(page.url()).searchParams.has('authorization_id')).toBe(true)
  await page.getByLabel('邮箱').fill(admin.email)
  await page.getByLabel('密码').fill(admin.password)
  await page.getByRole('button', { name: '登录' }).click()

  // 登录后仍停留在确认页，正文品牌名必须是 SellYond，整页不得出现错误拼写 Sellyond。
  await expect(page.getByRole('heading', { name: '允许本地 Agent 连接' })).toBeVisible()
  await expect(page.locator('.auth-copy')).toContainText('授权本地工具访问 SellYond 的受限 MCP 服务')
  await expect(page.getByText('SellYond E2E Agent')).toBeVisible()
  await expect(page.locator('body')).not.toContainText('Sellyond')
})

/**
 * Issue #42：用官方 MCP TypeScript 客户端和真实 OAuth access token 调用 tools/list，
 * 断言 Agent 实际读到的 system_status 描述使用 SellYond 品牌名。
 * 用例结束时撤销本次授权，避免影响其他用例对授权列表的断言。
 */
test('lists the system_status tool with the SellYond brand through a real MCP client', async () => {
  const { admin } = await fixture()
  const { tokens, cookie } = await authorizeMcp(admin)
  const client = new Client({ name: 'sellyond-e2e', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(`${apiOrigin}/mcp`), {
    // 只提供本次授权得到的 Bearer token；Origin 与应用 Origin 一致以通过 DNS rebinding 校验。
    authProvider: { token: async () => tokens.access_token },
    requestInit: { headers: { origin: `${webOrigin}` } },
  })

  try {
    await client.connect(transport)
    const { tools } = await client.listTools()
    const systemStatus = tools.find((tool) => tool.name === 'system_status')
    expect(systemStatus).toBeTruthy()
    expect(systemStatus!.description).toContain('检查 SellYond MCP 服务是否可用')
    expect(systemStatus!.description).not.toContain('Sellyond')
  } finally {
    await client.close()
    // 撤销本次授权，保证 refresh/revoke 用例看到的授权列表只有它自己创建的记录。
    const revokeResponse = await fetch(`${apiOrigin}/api/oauth/grants/sellyond-e2e-client`, {
      method: 'DELETE',
      headers: { cookie, origin: `${webOrigin}` },
    })
    expect(revokeResponse.status).toBe(200)
  }
})
