import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { Database } from '../../apps/server/src/db.js'
import { runtimeConfigFromEnvironment } from '../../apps/server/src/config.js'
import { e2eResponseTimeout, waitForApiResponse } from './helpers.js'

type Fixture = {
  admin: { email: string; password: string }
  member: { email: string; password: string }
  organizationId: string
}

let fixture: Fixture

// 凭证输入会出现在用户提交请求中；关闭此文件的 trace，避免失败工件记录表单请求体。
test.use({ trace: 'off' })

test.beforeAll(async () => {
  fixture = JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
})

async function login(page: Page, account: Fixture['admin'] | Fixture['member']) {
  await page.goto('/')
  await page.getByLabel('邮箱').fill(account.email)
  await page.getByLabel('密码').fill(account.password)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
}

async function openChannels(page: Page) {
  const navigation = page.getByRole('navigation', { name: '主菜单' })
  const group = navigation.getByRole('button', { name: '主数据管理', exact: true })
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await navigation.getByRole('link', { name: '店铺主数据', exact: true }).click()
}

async function createAccount(page: Page, organizationId: string, accountName: string, clientId: string, apiKey: string) {
  const responsePromise = waitForApiResponse(page, 'POST', `/api/organizations/${organizationId}/channel-accounts/ozon`)
  await page.getByRole('button', { name: '新增店铺', exact: true }).click()
  await page.getByLabel('店铺显示名称').fill(accountName)
  await page.getByLabel('Client ID').fill(clientId)
  await page.getByLabel('API Key').fill(apiKey)
  await page.getByRole('button', { name: '验证并连接' }).click()
  return responsePromise
}

test('Admin provisions legacy Ozon accounts and replaces credentials; Member reads summaries only', async ({ page, browser }) => {
  // 多轮凭证验证、替换与跨成员读取都经过真实测试数据库，放宽总时限不减少任一断言。
  test.setTimeout(120_000)
  const suffix = randomBytes(8).toString('hex')
  const clientId = `synthetic-client-${suffix}`
  const apiKey = `synthetic-api-key-${suffix}`
  const nextClientId = `synthetic-client-next-${suffix}`
  const nextApiKey = `synthetic-api-key-next-${suffix}`
  const existingAccountId = randomUUID()
  const existingAccountName = `Existing Ozon ${suffix}`
  const consoleOutput: string[] = []
  page.on('console', (message) => consoleOutput.push(message.text()))

  const fixtureDatabase = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    await fixtureDatabase.query(
      `insert into sellyond.channel_accounts
         (id, organization_id, account_code, platform_type, account_name, marketplace_code,
          currency, timezone, fulfillment_mode, status, connection_status)
       values ($1, $2, $3, 'ozon', $4, 'RU', 'RUB', 'Asia/Shanghai',
               'seller_managed_with_platform_line', 'active', 'unconnected')`,
      [existingAccountId, fixture.organizationId, `OZ-E2E-${suffix}`, existingAccountName],
    )
  } finally {
    await fixtureDatabase.close()
  }

  await login(page, fixture.admin)
  await openChannels(page)
  await page.getByRole('listitem').filter({ hasText: existingAccountName }).click()
  await page.getByRole('tab', { name: '凭证管理' }).click()
  await expect(page.getByText('尚未配置凭证。')).toBeVisible()
  await page.getByRole('button', { name: '配置凭证' }).click()
  await page.getByLabel('Client ID').fill(`synthetic-existing-client-${suffix}`)
  const incompleteProvision = waitForApiResponse(page, 'PUT', `/api/organizations/${fixture.organizationId}/channel-accounts/${existingAccountId}/ozon-credentials`)
  await page.getByRole('button', { name: '验证并替换' }).click()
  expect((await incompleteProvision).status()).toBe(400)
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(page.getByLabel('API Key')).toBeVisible()
  await page.getByLabel('API Key').fill(`synthetic-existing-api-key-${suffix}`)
  const provisionExisting = waitForApiResponse(page, 'PUT', `/api/organizations/${fixture.organizationId}/channel-accounts/${existingAccountId}/ozon-credentials`)
  await page.getByRole('button', { name: '验证并替换' }).click()
  expect((await provisionExisting).status()).toBe(200)
  await page.getByRole('tab', { name: '连接概览' }).click()
  await expect(page.getByText('Synthetic Ozon Seller')).toBeVisible({ timeout: e2eResponseTimeout })
  const provisioningCheckDatabase = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const provisionedStored = await provisioningCheckDatabase.query<{
      client_id_ciphertext: Buffer
      client_id_nonce: Buffer
      api_key_ciphertext: Buffer
      api_key_nonce: Buffer
    }>(
      `select client_id_ciphertext, client_id_nonce, api_key_ciphertext, api_key_nonce
       from sellyond.channel_account_credentials
       where organization_id = $1 and channel_account_id = $2`,
      [fixture.organizationId, existingAccountId],
    )
    expect(provisionedStored.rows).toHaveLength(1)
    expect(provisionedStored.rows[0].client_id_ciphertext.toString('utf8')).not.toBe(`synthetic-existing-client-${suffix}`)
    expect(provisionedStored.rows[0].api_key_ciphertext.toString('utf8')).not.toBe(`synthetic-existing-api-key-${suffix}`)
    expect(provisionedStored.rows[0].client_id_nonce).toHaveLength(12)
    expect(provisionedStored.rows[0].api_key_nonce).toHaveLength(12)
  } finally {
    await provisioningCheckDatabase.close()
  }

  const createResponse = await createAccount(page, fixture.organizationId, `E2E Ozon ${suffix}`, clientId, apiKey)
  expect(createResponse.status()).toBe(201)
  const created = await createResponse.json() as { account: { id: string; connectionStatus: string } }
  expect(created.account.connectionStatus).toBe('connected')
  expect(JSON.stringify(created)).not.toContain(clientId)
  expect(JSON.stringify(created)).not.toContain(apiKey)
  await expect(page.getByText('Synthetic Ozon Seller')).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByText('2027年1月1日')).toBeVisible()

  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const stored = await database.query<{
      client_id_ciphertext: Buffer
      client_id_nonce: Buffer
      api_key_ciphertext: Buffer
      api_key_nonce: Buffer
    }>(
      `select client_id_ciphertext, client_id_nonce, api_key_ciphertext, api_key_nonce
       from sellyond.channel_account_credentials
       where organization_id = $1 and channel_account_id = $2`,
      [fixture.organizationId, created.account.id],
    )
    expect(stored.rows).toHaveLength(1)
    expect(stored.rows[0].client_id_ciphertext.toString('utf8')).not.toBe(clientId)
    expect(stored.rows[0].api_key_ciphertext.toString('utf8')).not.toBe(apiKey)
    expect(stored.rows[0].client_id_nonce).toHaveLength(12)
    expect(stored.rows[0].api_key_nonce).toHaveLength(12)
  } finally {
    await database.close()
  }

  const rejected = await page.evaluate(async ({ organizationId }) => {
    const response = await fetch(`/api/organizations/${organizationId}/channel-accounts/ozon`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountName: 'Rejected synthetic Ozon', clientId: 'synthetic-rejected-client', apiKey: 'synthetic-api-key' }),
    })
    return { status: response.status, body: await response.json() as { error?: string } }
  }, { organizationId: fixture.organizationId })
  expect(rejected.status).toBe(400)
  expect(rejected.body.error).toBe('channel_ozon_credentials_rejected')

  const missingExpiry = await page.evaluate(async ({ organizationId }) => {
    const response = await fetch(`/api/organizations/${organizationId}/channel-accounts/ozon`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountName: 'Synthetic account without expiry', clientId: 'synthetic-no-expiry', apiKey: 'synthetic-api-key' }),
    })
    return { status: response.status, body: await response.json() as { account?: { apiKeyExpiresAt?: string | null } } }
  }, { organizationId: fixture.organizationId })
  expect(missingExpiry.status).toBe(201)
  expect(missingExpiry.body.account?.apiKeyExpiresAt).toBeNull()

  await page.getByRole('tab', { name: '凭证管理' }).click()
  const replace = async (clientIdValue: string, apiKeyValue: string) => {
    const responsePromise = waitForApiResponse(page, 'PUT', `/api/organizations/${fixture.organizationId}/channel-accounts/${created.account.id}/ozon-credentials`)
    await page.getByRole('button', { name: '替换凭证' }).click()
    if (clientIdValue) await page.getByLabel('Client ID').fill(clientIdValue)
    if (apiKeyValue) await page.getByLabel('API Key').fill(apiKeyValue)
    await page.getByRole('button', { name: '验证并替换' }).click()
    const response = await responsePromise
    expect(response.status()).toBe(200)
    const result = await response.json() as { account: { connectionStatus: string } }
    expect(result.account.connectionStatus).toBe('connected')
  }
  await replace('', nextApiKey)
  await replace(nextClientId, '')
  await replace(clientId, apiKey)

  const credentialsBeforeRejectedReplacement = new Database(runtimeConfigFromEnvironment(process.env))
  let previousCredentialCiphertext: { clientId: Buffer; apiKey: Buffer }
  try {
    const stored = await credentialsBeforeRejectedReplacement.query<{
      client_id_ciphertext: Buffer
      api_key_ciphertext: Buffer
    }>(
      `select client_id_ciphertext, api_key_ciphertext
       from sellyond.channel_account_credentials
       where organization_id = $1 and channel_account_id = $2`,
      [fixture.organizationId, created.account.id],
    )
    expect(stored.rows).toHaveLength(1)
    previousCredentialCiphertext = {
      clientId: Buffer.from(stored.rows[0].client_id_ciphertext),
      apiKey: Buffer.from(stored.rows[0].api_key_ciphertext),
    }
  } finally {
    await credentialsBeforeRejectedReplacement.close()
  }

  const duplicateResponse = await createAccount(page, fixture.organizationId, `Duplicate ${suffix}`, clientId, apiKey)
  expect(duplicateResponse.status()).toBe(409)
  const duplicatePayload = await duplicateResponse.json() as { error: string }
  expect(duplicatePayload.error).toBe('channel_ozon_account_conflict')
  await page.getByRole('button', { name: '取消' }).click()

  const failedReplacement = waitForApiResponse(page, 'PUT', `/api/organizations/${fixture.organizationId}/channel-accounts/${created.account.id}/ozon-credentials`)
  await page.getByRole('button', { name: '替换凭证' }).click()
  await page.getByLabel('Client ID').fill('synthetic-seller-info-failure')
  await page.getByRole('button', { name: '验证并替换' }).click()
  expect((await failedReplacement).status()).toBe(503)
  await expect(page.locator('.channel-detail-card [data-slot="card-title"]')).toHaveText('E2E Ozon ' + suffix)
  const credentialsAfterRejectedReplacement = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const stored = await credentialsAfterRejectedReplacement.query<{
      client_id_ciphertext: Buffer
      api_key_ciphertext: Buffer
    }>(
      `select client_id_ciphertext, api_key_ciphertext
       from sellyond.channel_account_credentials
       where organization_id = $1 and channel_account_id = $2`,
      [fixture.organizationId, created.account.id],
    )
    expect(stored.rows).toHaveLength(1)
    expect(stored.rows[0].client_id_ciphertext).toEqual(previousCredentialCiphertext.clientId)
    expect(stored.rows[0].api_key_ciphertext).toEqual(previousCredentialCiphertext.apiKey)
  } finally {
    await credentialsAfterRejectedReplacement.close()
  }

  const responseBody = await page.locator('body').innerText()
  expect(responseBody).not.toContain(clientId)
  expect(responseBody).not.toContain(apiKey)
  expect(responseBody).not.toContain(nextClientId)
  expect(responseBody).not.toContain(nextApiKey)
  expect(consoleOutput.join('\n')).not.toContain(clientId)
  expect(consoleOutput.join('\n')).not.toContain(apiKey)

  const memberPage = await browser.newPage()
  try {
    await login(memberPage, fixture.member)
    const memberRead = await memberPage.evaluate(async ({ organizationId }) => {
      const response = await fetch(`/api/organizations/${organizationId}/channel-accounts`)
      return { status: response.status, body: await response.text() }
    }, { organizationId: fixture.organizationId })
    expect(memberRead.status).toBe(200)
    expect(memberRead.body).not.toContain(clientId)
    expect(memberRead.body).not.toContain(apiKey)
    const memberWrite = await memberPage.evaluate(async ({ organizationId, accountId, clientId, apiKey }) => {
      const response = await fetch(`/api/organizations/${organizationId}/channel-accounts/${accountId}/ozon-credentials`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientId, apiKey }),
      })
      return response.status
    }, { organizationId: fixture.organizationId, accountId: created.account.id, clientId: nextClientId, apiKey: nextApiKey })
    expect(memberWrite).toBe(403)
  } finally {
    await memberPage.close()
  }

  const otherOrganization = await page.evaluate(async () => {
    const response = await fetch('/api/organizations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `Ozon isolation ${Date.now()}` }),
    })
    return { status: response.status, body: await response.json() as { organization?: { id: string } } }
  })
  expect(otherOrganization.status).toBe(201)
  const foreignList = await page.evaluate(async ({ organizationId }) => {
    const response = await fetch(`/api/organizations/${organizationId}/channel-accounts`)
    return { status: response.status, body: await response.text() }
  }, { organizationId: otherOrganization.body.organization!.id })
  expect(foreignList.status).toBe(200)
  expect(foreignList.body).not.toContain(created.account.id)
  const foreignWrite = await page.evaluate(async ({ organizationId, accountId }) => {
    const response = await fetch(`/api/organizations/${organizationId}/channel-accounts/${accountId}/ozon-credentials`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientId: 'synthetic-other-client' }),
    })
    return { status: response.status, body: await response.json() as { error?: string } }
  }, { organizationId: otherOrganization.body.organization!.id, accountId: created.account.id })
  expect(foreignWrite.status).toBe(404)
  expect(foreignWrite.body.error).toBe('not_found')
  const legacyForeignWrite = await page.evaluate(async ({ organizationId, accountId }) => {
    const response = await fetch(`/api/organizations/${organizationId}/channel-accounts/${accountId}/ozon-credentials`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientId: 'synthetic-foreign-client', apiKey: 'synthetic-foreign-key' }),
    })
    return { status: response.status, body: await response.json() as { error?: string } }
  }, { organizationId: otherOrganization.body.organization!.id, accountId: existingAccountId })
  expect(legacyForeignWrite.status).toBe(404)
  expect(legacyForeignWrite.body.error).toBe('not_found')

  await page.setViewportSize({ width: 390, height: 844 })
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  expect(overflow).toBe(false)
})
