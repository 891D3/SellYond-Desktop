import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { Database } from '../../apps/server/src/db.js'
import { runtimeConfigFromEnvironment } from '../../apps/server/src/config.js'
import { e2eResponseTimeout, waitForApiResponse } from './helpers.js'

type Fixture = {
  admin: { email: string; password: string; userId: string }
  member: { email: string; password: string }
  organizationId: string
  memberOrganizationId: string
}

let fixture: Fixture

// 店铺创建表单包含合成 Ozon 凭证；关闭 trace，避免失败工件保留表单请求内容。
test.use({ trace: 'off' })
// 本文件多个用例包含多视口截图与抽屉 450ms 退场后焦点返还；本地实测最长用例约 21.5 秒，
// 慢速 VM 下会逼近并越过 Playwright 默认 30 秒整例预算，因此在加载阶段统一设置整文件预算（不放宽断言）。
test.describe.configure({ timeout: 180_000 })

test.beforeAll(async () => {
  fixture = JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
})

async function login(page: Page, account: Fixture['admin'] | Fixture['member'] = fixture.admin) {
  await page.goto('/')
  await page.getByLabel('邮箱').fill(account.email)
  await page.getByLabel('密码').fill(account.password)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
}

async function logout(page: Page) {
  await page.getByTestId('profile-menu-trigger').click()
  await page.getByRole('menuitem', { name: '退出登录' }).click()
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
}

/** 焦点断言失败时附带当刻焦点 DOM，便于区分没恢复与随后被其他控件抢焦点。 */
async function expectFocusedWithPageState(page: Page, target: Locator) {
  try {
    await expect(target).toBeFocused()
  } catch (error) {
    const activeElement = await page.evaluate(() => document.activeElement?.outerHTML ?? null)
    throw new Error(`焦点返还失败，document.activeElement=${activeElement ?? '<none>'}；原始断言：${error instanceof Error ? error.message : String(error)}`)
  }
}

async function openOzonOrders(page: Page) {
  const navigation = page.getByRole('navigation', { name: '主菜单' })
  const group = navigation.getByRole('button', { name: 'OZON', exact: true })
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await navigation.getByRole('link', { name: '订单管理', exact: true }).click()
  await expect(page.getByRole('button', { name: '同步订单' })).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByRole('status', { name: '自动同步：平台已关闭' })).toBeVisible()
  const organizationAutoSyncSwitch = page.getByRole('switch', { name: '本组织自动同步' })
  await expect(organizationAutoSyncSwitch).toBeVisible()
  await expect(organizationAutoSyncSwitch).toBeDisabled()
  await expect(page).toHaveURL(/#ozon-orders$/)
  await expect(page).toHaveTitle('订单管理 · SellYond')
  await expect(page.getByTestId('breadcrumb')).toContainText(/OZON\s*\/\s*订单管理/)
}

async function openOzonOnlineProducts(page: Page) {
  const navigation = page.getByRole('navigation', { name: '主菜单' })
  const group = navigation.getByRole('button', { name: 'OZON', exact: true })
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await navigation.getByRole('link', { name: '在线商品', exact: true }).click()
  await expect(page.getByTestId('ozon-products-table-scroll').locator('.ozon-products-table')).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByTestId('ozon-products-table-sticky-header').locator('.ozon-products-table-header')).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page).toHaveURL(/#ozon-online-products$/)
}

async function openStoreMasterData(page: Page) {
  const navigation = page.getByRole('navigation', { name: '主菜单' })
  const group = navigation.getByRole('button', { name: '主数据管理', exact: true })
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await navigation.getByRole('link', { name: '店铺主数据', exact: true }).click()
  await expect(page.getByRole('button', { name: '新增店铺', exact: true })).toBeVisible()
}

async function createOzonStore(page: Page, suffix: string, clientId: string) {
  const navigation = page.getByRole('navigation', { name: '主菜单' })
  const group = navigation.getByRole('button', { name: '主数据管理', exact: true })
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await navigation.getByRole('link', { name: '店铺主数据', exact: true }).click()
  await page.getByRole('button', { name: '新增店铺', exact: true }).click()
  await page.getByLabel('店铺显示名称').fill(`订单合成店铺 ${suffix}`)
  await page.getByLabel('Client ID').fill(clientId)
  await page.getByLabel('API Key').fill(`synthetic-orders-key-${suffix}`)
  const responsePromise = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/channel-accounts/ozon`)
  await page.getByRole('button', { name: '验证并连接' }).click()
  const response = await responsePromise
  expect(response.status()).toBe(201)
  const result = await response.json() as { account: { id: string; accountName: string } }
  return result.account
}

async function ozonStubRequestCount(page: Page, clientId: string, path: string) {
  const query = new URLSearchParams({ clientId, path })
  const response = await page.request.get(`http://127.0.0.1:8791/__requests?${query}`)
  return (await response.json() as { count: number }).count
}

/** 为合成 posting 创建唯一的本地 Listing→SKU 关联，验证订单同步保存可解析的外键。 */
async function createLinkedOrderSkuFixture(accountId: string, suffix: string) {
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    return await database.transaction(async (client) => {
      const product = await client.query<{ id: string }>(
        `insert into sellyond.products
           (organization_id, product_code, name, name_zh, status, last_actor_id, last_actor_type)
         values ($1, $2, $3, $3, 'active', $4, 'user') returning id`,
        [fixture.organizationId, `OZORDER-${suffix}`, `合成订单商品 ${suffix}`, fixture.admin.userId],
      )
      const productId = product.rows[0]!.id
      const sku = await client.query<{ id: string; sku_code: string }>(
        `insert into sellyond.skus
           (organization_id, product_id, sku_code, last_actor_id, last_actor_type)
         values ($1, $2, $3, $4, 'user') returning id, sku_code`,
        [fixture.organizationId, productId, `OZORDER-${suffix}-SKU01`, fixture.admin.userId],
      )
      const listing = await client.query<{ id: string }>(
        `insert into sellyond.channel_listings
           (organization_id, channel_account_id, external_product_id, external_listing_id, status, last_actor_id, last_actor_type)
         values ($1, $2, '93001', 'SYNTH-OFFER-93001', 'active', $3, 'user') returning id`,
        [fixture.organizationId, accountId, fixture.admin.userId],
      )
      const imageUrl = 'http://127.0.0.1:8791/synthetic-order-main-image.svg'
      await client.query(
        `insert into sellyond.channel_listing_current_details
           (organization_id, channel_account_id, channel_listing_id, primary_image_url, image_urls, observed_visibility, normalized_status,
            source_api_version, observed_at, last_actor_id, last_actor_type)
         values ($1, $2, $3, $4, $5, 'IN_SALE', 'on_sale', 'synthetic-e2e', now(), $6, 'user')`,
        [fixture.organizationId, accountId, listing.rows[0]!.id, imageUrl, JSON.stringify([imageUrl]), fixture.admin.userId],
      )
      await client.query(
        `insert into sellyond.listing_components
           (organization_id, channel_listing_id, sku_id, last_actor_id, last_actor_type)
         values ($1, $2, $3, $4, 'user')`,
        [fixture.organizationId, listing.rows[0]!.id, sku.rows[0]!.id, fixture.admin.userId],
      )
      return { skuCode: sku.rows[0]!.sku_code }
    })
  } finally {
    await database.close()
  }
}

async function selectStore(page: Page, accountName: string) {
  const selector = page.getByRole('combobox', { name: '门店' })
  await selector.click()
  await page.getByRole('option', { name: accountName, exact: true }).click()
}

async function assertSwitchGeometry(locator: Locator, context: string) {
  for (const checked of [false, true]) {
    const geometry = await locator.evaluate((track, desired) => {
      const initial = track.hasAttribute('data-checked')
      track.toggleAttribute('data-checked', desired)
      const trackRect = track.getBoundingClientRect()
      const thumb = track.querySelector<HTMLElement>('[data-slot="switch-thumb"]')!
      const thumbRect = thumb.getBoundingClientRect()
      const color = getComputedStyle(track).backgroundColor
      const alpha = Number(color.match(/\/\s*([\d.]+)\s*\)/)?.[1] ?? 1)
      track.toggleAttribute('data-checked', initial)
      return { width: trackRect.width, height: trackRect.height, thumb: { left: thumbRect.left, right: thumbRect.right, top: thumbRect.top, bottom: thumbRect.bottom }, track: { left: trackRect.left, right: trackRect.right, top: trackRect.top, bottom: trackRect.bottom }, alpha, color }
    }, checked)
    expect(geometry.width, `${context} track width checked=${checked}`).toBeGreaterThanOrEqual(32)
    expect(geometry.width, `${context} track width checked=${checked}`).toBeLessThanOrEqual(52)
    expect(geometry.height, `${context} track height checked=${checked}`).toBeGreaterThanOrEqual(18)
    expect(geometry.height, `${context} track height checked=${checked}`).toBeLessThanOrEqual(28)
    expect(geometry.alpha, `${context} track opacity checked=${checked}`).toBe(1)
    expect(geometry.thumb.left, context).toBeGreaterThanOrEqual(geometry.track.left - 0.5)
    expect(geometry.thumb.right, context).toBeLessThanOrEqual(geometry.track.right + 0.5)
    expect(geometry.thumb.top, context).toBeGreaterThanOrEqual(geometry.track.top - 0.5)
    expect(geometry.thumb.bottom, context).toBeLessThanOrEqual(geometry.track.bottom + 0.5)
  }
}

test('组织自动同步开关服从平台总闸、组织权限，并显示当前店铺停用原因', async ({ page }) => {
  await login(page)
  const storeId = randomUUID()
  let state: { globalEnabled: boolean; orgEnabled: boolean; canManage: boolean; credentialsConfigured: boolean; pausedReason: string | null } = { globalEnabled: false, orgEnabled: true, canManage: true, credentialsConfigured: true, pausedReason: null }
  await page.route('**/api/ozon/orders/stores?*', async (route) => route.fulfill({ json: { stores: [{
    id: storeId, accountName: '只读状态合成门店', credentialsConfigured: state.credentialsConfigured,
    latestRunId: null, lastSyncedAt: null, lastSyncStatus: null, lastSyncPageCount: null, lastSyncItemCount: null,
    globalAutoSyncEnabled: state.globalEnabled, orgAutoSyncEnabled: state.orgEnabled, effectiveAutoSyncEnabled: state.globalEnabled && state.orgEnabled,
    canManageAutoSync: state.canManage, autoSyncEnabled: state.globalEnabled && state.orgEnabled, autoSyncIntervalHours: 4, autoSyncWindowDays: 30,
    autoSyncNextDueAt: state.globalEnabled && state.orgEnabled && state.credentialsConfigured && !state.pausedReason ? '2026-12-22T14:00:00.000Z' : null,
    autoSyncPausedReason: state.pausedReason, lastAutoSyncAt: null,
  }] } }))
  await page.route('**/api/organizations/*/ozon-order-sync-settings', async (route) => {
    state.orgEnabled = Boolean((route.request().postDataJSON() as { enabled?: boolean }).enabled)
    await route.fulfill({ json: { enabled: state.orgEnabled } })
  })
  await page.route(`**/api/ozon/stores/${storeId}/orders?*`, async (route) => route.fulfill({ json: { orders: [], counts: {}, totalCount: 0, nextCursor: null } }))
  await page.goto('/#ozon-orders')
  const autoSyncSwitch = page.getByRole('switch', { name: '本组织自动同步' })
  await assertSwitchGeometry(autoSyncSwitch, 'organization auto-sync')
  await expect(page.getByRole('status', { name: '自动同步：平台已关闭' })).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(autoSyncSwitch).toBeChecked()
  await expect(autoSyncSwitch).toBeDisabled()
  await expect(page.locator('.ozon-auto-sync-control')).toHaveAttribute('title', /本组织设置（已开启）已保留/)

  state = { globalEnabled: true, orgEnabled: false, canManage: true, credentialsConfigured: true, pausedReason: null }
  await page.reload()
  await expect(page.getByRole('status', { name: '自动同步：已关闭' })).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(autoSyncSwitch).toBeEnabled()
  await autoSyncSwitch.click()
  await assertSwitchGeometry(autoSyncSwitch, 'organization auto-sync enabled')
  await expect(page.getByRole('status', { name: '自动同步：已开启 · 每 4 小时' })).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByText(/本组织全部活跃且有有效凭证的 Ozon 门店将在后续调度中同步；不影响其他组织/)).toBeVisible()

  state.canManage = false
  await page.reload()
  await expect(autoSyncSwitch).toBeChecked()
  await expect(autoSyncSwitch).toBeDisabled()
  await expect(page.locator('.ozon-auto-sync-control')).toHaveAttribute('title', '需组织管理员操作')

  state = { globalEnabled: true, orgEnabled: true, canManage: true, credentialsConfigured: false, pausedReason: null }
  await page.reload()
  await expect(page.getByRole('status', { name: '自动同步：未生效（无凭证）' })).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(autoSyncSwitch).toBeEnabled()
  await expect(page.getByText(/当前店铺未配置有效凭证/)).toBeVisible()

  state = { globalEnabled: true, orgEnabled: true, canManage: true, credentialsConfigured: true, pausedReason: 'credentials_rejected' }
  await page.reload()
  await expect(page.getByRole('status', { name: '自动同步：已暂停（凭证失效）' })).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByText(/更新凭证或手动同步成功后自动恢复/)).toBeVisible()
  await expect(autoSyncSwitch).toBeEnabled()

  state = { globalEnabled: true, orgEnabled: true, canManage: true, credentialsConfigured: true, pausedReason: 'repeated_temporary_failure' }
  await page.reload()
  await expect(page.getByRole('status', { name: '自动同步：已暂停（连续失败）' })).toBeVisible({ timeout: e2eResponseTimeout })

  state = { globalEnabled: true, orgEnabled: true, canManage: true, credentialsConfigured: true, pausedReason: null }
  await page.reload()
  await expect(page.getByRole('status', { name: '自动同步：已开启 · 每 4 小时' })).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByText(/^下次预计自动同步：/)).toBeVisible()
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 812 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  }
})

async function syncOrders(page: Page, expectedToast = '订单同步完成') {
  await page.getByRole('button', { name: '同步订单' }).click()
  await expect(page.getByRole('heading', { name: expectedToast, exact: true }).last()).toBeVisible({ timeout: e2eResponseTimeout })
}

async function replaceStoreCredentials(page: Page, accountName: string, accountId: string, clientId: string, apiKey: string) {
  await openStoreMasterData(page)
  await page.getByRole('listitem').filter({ hasText: accountName }).click()
  await page.getByRole('tab', { name: '凭证管理' }).click()
  const responsePromise = waitForApiResponse(page, 'PUT', `/api/organizations/${fixture.organizationId}/channel-accounts/${accountId}/ozon-credentials`)
  await page.getByRole('button', { name: '替换凭证' }).click()
  await page.getByLabel('Client ID').fill(clientId)
  await page.getByLabel('API Key').fill(apiKey)
  await page.getByRole('button', { name: '验证并替换' }).click()
  expect((await responsePromise).status()).toBe(200)
}

async function expectNoTextOverlap(scope: Locator, label = 'scoped text') {
  const overlapCount = await scope.evaluate((root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const rectangles: Array<{ rect: DOMRect; text: string; element: string }> = []
    let node = walker.nextNode()
    while (node) {
      if (node.textContent?.trim() && !node.parentElement?.closest('[aria-hidden="true"]')) {
        const element = node.parentElement
        const style = element ? getComputedStyle(element) : null
        if (style && style.display !== 'none' && style.visibility !== 'hidden') {
          const range = document.createRange()
          range.selectNodeContents(node)
          for (const rect of range.getClientRects()) if (rect.width > 1 && rect.height > 1) rectangles.push({ rect, text: (node.textContent ?? '').trim().slice(0, 48), element: element?.tagName ?? '' })
        }
      }
      node = walker.nextNode()
    }
    const overlaps: Array<{ left: string; right: string }> = []
    for (let left = 0; left < rectangles.length; left += 1) {
      for (let right = left + 1; right < rectangles.length; right += 1) {
        const a = rectangles[left]!.rect
        const b = rectangles[right]!.rect
        const exactDuplicate = rectangles[left]!.text === rectangles[right]!.text
          && Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5
          && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5
        if (!exactDuplicate && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) overlaps.push({ left: `${rectangles[left]!.element}:${rectangles[left]!.text}@${a.x},${a.y},${a.width},${a.height}`, right: `${rectangles[right]!.element}:${rectangles[right]!.text}@${b.x},${b.y},${b.width},${b.height}` })
      }
    }
    return overlaps.slice(0, 4)
  })
  expect(overlapCount, `${label} text overlaps`).toEqual([])
}

function relativeLuminance(color: string) {
  const channels = color.match(/\d+(?:\.\d+)?/g)?.slice(0, 3).map(Number)
  if (!channels || channels.length !== 3) throw new Error(`无法解析颜色：${color}`)
  const [red, green, blue] = channels.map((channel) => {
    const normalized = channel / 255
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!
}

/** 按渲染后的文字和半透明背景计算 WCAG 对比度，兼容 COSS 的现代颜色语法。 */
async function expectTextContrastAA(text: Locator, label: string) {
  await expect(text).toBeVisible()
  const rendered = await text.evaluate((node) => {
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) throw new Error('无法创建颜色合成画布')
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
    const backgrounds = [...layers].reverse()
    return {
      background: composite(backgrounds),
      foreground: composite([...backgrounds, getComputedStyle(node).color]),
    }
  })
  const foreground = relativeLuminance(rendered.foreground)
  const background = relativeLuminance(rendered.background)
  const contrast = (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)
  expect(contrast, `${label} 对比度 ${contrast.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5)
}

async function expectEachPostingOnce(page: Page, postingNumbers: string[]) {
  for (const postingNumber of postingNumbers) {
    await expect(page.getByRole('button', { name: `查看订单 ${postingNumber} 详情`, exact: true })).toHaveCount(1)
  }
}

test('默认未获 sales.view 的 Member 无法读取 Ozon 店铺或直接请求订单', async ({ page }) => {
  await login(page, fixture.member)
  const result = await page.evaluate(async ({ organizationId, storeId }) => {
    const requests = await Promise.all([
      fetch(`/api/ozon/orders/stores?organizationId=${encodeURIComponent(organizationId)}`),
      fetch(`/api/ozon/stores/${storeId}/orders?organizationId=${encodeURIComponent(organizationId)}&status=all`),
      fetch(`/api/ozon/stores/${storeId}/orders/SYNTH-DENIED-ORDER?organizationId=${encodeURIComponent(organizationId)}`),
      fetch(`/api/ozon/stores/${storeId}/orders/labels?organizationId=${encodeURIComponent(organizationId)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ postingNumbers: ['SYNTH-DENIED-ORDER'] }),
      }),
    ])
    const payloads = await Promise.all(requests.map((response) => response.json() as Promise<Record<string, unknown>>))
    return requests.map((response, index) => ({ status: response.status, body: payloads[index] }))
  }, { organizationId: fixture.organizationId, storeId: randomUUID() })

  expect(result).toEqual([
    { status: 403, body: { error: 'not_authorized' } },
    { status: 403, body: { error: 'not_authorized' } },
    { status: 403, body: { error: 'not_authorized' } },
    { status: 403, body: { error: 'not_authorized' } },
  ])
})

test('Org A Admin cannot use an Ozon store owned by Org B', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page, fixture.member)
  const createResponse = await page.request.post(`/api/organizations/${fixture.memberOrganizationId}/channel-accounts/ozon`, {
    headers: { origin: new URL(page.url()).origin },
    data: {
      accountName: `跨组织隔离合成店铺 ${suffix}`,
      clientId: `synthetic-cross-tenant-orders-${suffix}`,
      apiKey: `synthetic-cross-tenant-orders-key-${suffix}`,
    },
  })
  expect(createResponse.status()).toBe(201)
  const created = await createResponse.json() as { account: { id: string } }

  await logout(page)
  await login(page, fixture.admin)
  const results = await page.evaluate(async ({ organizationId, foreignStoreId, idempotencyKey }) => {
    const responses = await Promise.all([
      fetch(`/api/ozon/stores/${foreignStoreId}/orders?organizationId=${encodeURIComponent(organizationId)}&status=all`),
      fetch(`/api/ozon/stores/${foreignStoreId}/orders/SYNTH-CROSS-TENANT-ORDER?organizationId=${encodeURIComponent(organizationId)}`),
      fetch(`/api/ozon/stores/${foreignStoreId}/orders/labels?organizationId=${encodeURIComponent(organizationId)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ postingNumbers: ['SYNTH-CROSS-TENANT-ORDER'] }),
      }),
      fetch(`/api/ozon/stores/${foreignStoreId}/orders/sync?organizationId=${encodeURIComponent(organizationId)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({ windowDays: 30 }),
      }),
    ])
    const payloads = await Promise.all(responses.map((response) => response.json() as Promise<Record<string, unknown>>))
    return responses.map((response, index) => ({ status: response.status, body: payloads[index] }))
  }, { organizationId: fixture.organizationId, foreignStoreId: created.account.id, idempotencyKey: randomUUID() })

  expect(results).toEqual([
    { status: 404, body: { error: 'not_found' } },
    { status: 404, body: { error: 'not_found' } },
    { status: 404, body: { error: 'not_found' } },
    { status: 404, body: { error: 'not_found' } },
  ])
})

test('订单状态回退到交接中后仍在列表和详情保留平台实际交运时间', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-state-regression-${suffix}`)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)

  // 首次建立运输中快照及实际交运时间，再次同步后替身只返回较早的交接中状态。
  await syncOrders(page)
  await page.getByRole('tab', { name: /运输中/ }).click()
  const posting = page.getByRole('button', { name: '查看订单 SYNTH-REGRESSION-001 详情', exact: true })
  await expect(posting).toBeVisible({ timeout: e2eResponseTimeout })
  const initialWasRegressed = await page.evaluate(async ({ organizationId, storeId }) => {
    const response = await fetch(`/api/ozon/stores/${storeId}/orders?organizationId=${encodeURIComponent(organizationId)}&status=delivering`)
    const payload = await response.json() as { orders: Array<{ postingNumber: string; wasRegressed: boolean }> }
    return payload.orders.find((item) => item.postingNumber === 'SYNTH-REGRESSION-001')?.wasRegressed
  }, { organizationId: fixture.organizationId, storeId: account.id })
  expect(initialWasRegressed).toBe(false)
  await expect(posting.locator('xpath=..')).not.toHaveClass(/has-regression/)
  await expect(posting.locator('xpath=following-sibling::*[1]')).toHaveCount(0)
  await syncOrders(page)
  await page.getByRole('tab', { name: /全部订单/ }).click()
  await expect(posting.locator('xpath=following-sibling::*[1]')).toHaveCount(0)
  await page.getByRole('tab', { name: /已发运/ }).click()
  await expect(page.locator('.ozon-orders-total-count')).toHaveText('共 1 笔订单')
  await expect(posting).toBeVisible({ timeout: e2eResponseTimeout })
  const regressionBadge = posting.locator('xpath=following-sibling::*[1]')
  await expect(regressionBadge).toHaveText('已回退')
  await expect(regressionBadge).toHaveAttribute('title', '该订单曾发生状态回退，详情时间线可查看回退前后的状态与时间')
  const row = posting.locator('xpath=ancestor::tr')
  await expect(row).toContainText('FBS · Ozon')
  await expect(row).toContainText('平台实际交运时间')

  const responseContract = await page.evaluate(async ({ organizationId, storeId }) => {
    const response = await fetch(`/api/ozon/stores/${storeId}/orders?organizationId=${encodeURIComponent(organizationId)}&status=shipped`)
    const payload = await response.json() as { orders: Array<Record<string, unknown>> }
    return { status: response.status, hasRegressionOnlyParameter: new URL(response.url).searchParams.has('regressionOnly'), order: payload.orders.find((item) => item.postingNumber === 'SYNTH-REGRESSION-001') }
  }, { organizationId: fixture.organizationId, storeId: account.id })
  expect(responseContract.status).toBe(200)
  expect(responseContract.hasRegressionOnlyParameter).toBe(false)
  expect(responseContract.order?.wasRegressed).toBe(true)
  expect(responseContract.order).not.toHaveProperty('regressionCount')
  expect(responseContract.order).not.toHaveProperty('lastRegressionAt')
  expect(responseContract.order).not.toHaveProperty('lastRegression')
  expect(responseContract.order).not.toHaveProperty('regressionCounts')

  for (const width of [1920, 1440, 1280, 375]) {
    await page.setViewportSize({ width, height: 900 })
    await expect(regressionBadge).toBeVisible()
    const geometry = await page.evaluate(() => {
      const table = document.querySelector<HTMLElement>('.ozon-orders-table-header')!
      const cell = document.querySelector<HTMLElement>('.ozon-order-row .ozon-order-sticky-id')!
      const button = cell.querySelector<HTMLElement>('.ozon-order-id-trigger')!
      const badge = cell.querySelector<HTMLElement>('.ozon-order-regression-badge')!
      return {
        columnWidth: table.querySelector<HTMLElement>('thead th:first-child')!.getBoundingClientRect().width,
        tableMinWidth: getComputedStyle(table).minWidth,
        badgeWidth: badge.getBoundingClientRect().width,
        badgeHeight: badge.getBoundingClientRect().height,
        badgeGap: getComputedStyle(cell.querySelector<HTMLElement>('.ozon-order-id')!).gap,
        badgeFlexShrink: getComputedStyle(badge).flexShrink,
        badgeWhiteSpace: getComputedStyle(badge).whiteSpace,
      }
    })
    expect(geometry.columnWidth).toBe(250)
    expect(geometry.tableMinWidth).toBe('1634px')
    expect(geometry.badgeGap).toBe('6px')
    expect(geometry.badgeHeight).toBe(20)
    expect(geometry.badgeFlexShrink).toBe('0')
    expect(geometry.badgeWhiteSpace).toBe('nowrap')
    expect(geometry.badgeWidth).toBeGreaterThan(0)
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await posting.click()

  const drawer = page.locator('[data-slot="drawer-popup"]')
  await expect(drawer).toBeVisible()
  await expect(drawer.getByRole('heading', { name: '状态时间线' })).toBeVisible()
  await expect(drawer).toContainText('FBS · Ozon')
  await expect(drawer).toContainText('平台实际交运时间')
  await expect(drawer.getByText(/状态回退/)).toBeVisible()
  await expect(drawer.getByText(/运输中 · 运输中 → 交接中 · 交接验收中/)).toBeVisible()
})

test('订单详情展示发运前、发运后与未知取消阶段', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  const scenarios = [
    { key: 'before', client: `synthetic-orders-cancel-before-${suffix}`, posting: 'SYNTH-CANCEL-BEFORE', stage: '发运前取消' },
    { key: 'after', client: `synthetic-orders-cancel-after-${suffix}`, posting: 'SYNTH-CANCEL-AFTER', stage: '发运后取消' },
    { key: 'unknown', client: `synthetic-orders-cancel-unknown-${suffix}`, posting: 'SYNTH-CANCEL-UNKNOWN', stage: '未知（Ozon 未返回阶段标记）' },
  ]
  await login(page)
  const accounts: Array<{ accountName: string; storeId: string; posting: string; stage: string }> = []
  for (const scenario of scenarios) {
    const account = await createOzonStore(page, `${suffix}-${scenario.key}`, scenario.client)
    accounts.push({ accountName: account.accountName, storeId: account.id, posting: scenario.posting, stage: scenario.stage })
  }

  await openOzonOrders(page)
  for (const account of accounts) {
    await selectStore(page, account.accountName)
    await syncOrders(page)
    await syncOrders(page)
    await page.getByRole('tab', { name: /已取消/ }).click()
    const posting = page.getByRole('button', { name: `查看订单 ${account.posting} 详情`, exact: true })
    await expect(posting).toBeVisible({ timeout: e2eResponseTimeout })
    await posting.click()
    const drawer = page.locator('[data-slot="drawer-popup"]')
    await expect(drawer).toBeVisible()
    await expect(drawer.getByRole('heading', { name: '取消信息' })).toBeVisible()
    await expect(drawer).toContainText('FBS · Ozon')
    await expect(drawer.getByText('未关联 SKU（可前往「在线商品」关联）', { exact: true })).toBeVisible()
    await expect(drawer.getByText(account.stage, { exact: false })).toBeVisible()
    const detail = await page.evaluate(async ({ organizationId, storeId, postingNumber }) => {
      const response = await fetch(`/api/ozon/stores/${encodeURIComponent(storeId)}/orders/${encodeURIComponent(postingNumber)}?organizationId=${encodeURIComponent(organizationId)}`)
      return response.json() as Promise<{ order: Record<string, unknown> }>
    }, { organizationId: fixture.organizationId, storeId: account.storeId, postingNumber: account.posting })
    const safeOrderJson = JSON.stringify(detail.order)
    expect(detail.order).not.toHaveProperty('cancelReason')
    expect(detail.order).toHaveProperty('cancelReasonId')
    expect(safeOrderJson).not.toMatch(/Alice Example|Synthetic Buyer|5551234567|123 Test Street|Nested Synthetic Buyer/)
    expect(detail.order.requirements).toEqual({ products_requiring_mandatory_mark: [], products_requiring_gtd: [], products_requiring_rnpt: [] })
    expect(detail.order.packages).toEqual([{ posting_number: `SYNTH-PACKAGE-${account.posting}`, products: [{ product_id: '93001', offer_id: 'SYNTH-OFFER-93001', sku: '9300001', quantity: 1 }] }])
    expect(detail.order.barcodes).toEqual({ upper_barcode: 'SYNTH-UPPER-93001', lower_barcode: 'SYNTH-LOWER-93001' })
    if (account.posting === 'SYNTH-CANCEL-UNKNOWN') {
      await expect(drawer.getByText(/请结合上方状态时间线核对/)).toBeVisible()
    }
    if (account.posting === 'SYNTH-CANCEL-AFTER') {
      await expect(page.getByRole('region', { name: 'Notifications' }).getByRole('heading', { name: '订单同步完成', exact: true })).toHaveCount(0, { timeout: 12_000 })
      await page.setViewportSize({ width: 375, height: 900 })
      const closeButton = drawer.getByRole('button', { name: '关闭订单详情', exact: true })
      await expect(closeButton).toBeVisible()
      await expect(closeButton).toHaveAttribute('type', 'button')
      const closeButtonBox = await closeButton.boundingBox()
      expect(closeButtonBox?.height ?? 0).toBeGreaterThanOrEqual(44)
      await page.screenshot({ path: resolve(process.cwd(), 'test-results/ozon-order-detail-cancellation-375.png'), fullPage: true })
      await closeButton.click()
      await expect(drawer).toHaveCount(0)
      await expectFocusedWithPageState(page, posting)
      await page.setViewportSize({ width: 1440, height: 900 })
    } else {
      await page.keyboard.press('Escape')
      await expect(drawer).toHaveCount(0)
      await expectFocusedWithPageState(page, posting)
    }
  }
})

test('订单列表与详情区分 rFBS 混合履约和 Ozon FBS', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-rfbs-hybrid-${suffix}`)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)
  await syncOrders(page)

  const posting = page.getByRole('button', { name: '查看订单 SYNTH-RFBS-HYBRID 详情', exact: true })
  await expect(posting).toBeVisible({ timeout: e2eResponseTimeout })
  const hybridRow = posting.locator('xpath=ancestor::tr')
  await expect(hybridRow.locator('.ozon-order-fulfillment')).toHaveText('rFBS · 混合履约')
  await expect(hybridRow.locator('.ozon-order-number')).toHaveText('订单：SYNTH-RFBS-HYBRID')
  await posting.click()
  const drawer = page.locator('[data-slot="drawer-popup"]')
  await expect(drawer).toBeVisible()
  await expect(drawer).toContainText('rFBS · 混合履约')
})

test('同步第二页失败时保留第一页订单并标记部分完成', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-page-failure-${suffix}`)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)
  await syncOrders(page, '订单同步部分完成')

  await expect(page.locator('.ozon-orders-meta').first()).toContainText('部分失败')
  await page.getByRole('tab', { name: /全部订单/ }).click()
  await expect(page.locator('.ozon-orders-total-count')).toHaveText('共 1 笔订单')
  await page.getByRole('tab', { name: /运输中/ }).click()
  await expect(page.getByRole('button', { name: '查看订单 SYNTH-ORDERS-PARTIAL-001 详情', exact: true })).toBeVisible({ timeout: e2eResponseTimeout })
})

test('订单同步显示安全挑战错误的友好提示且未知代码只展示安全后缀', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-challenge-${suffix}`)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)

  const syncPath = `**/api/ozon/stores/${account.id}/orders/sync?*`
  await page.route(syncPath, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'channel_ozon_challenge_redirect_rejected' }) }))
  await page.getByRole('button', { name: '同步订单' }).click()
  await expect(page.getByText('Ozon 安全校验未能完成，请稍后重试；若问题持续，请联系管理员。', { exact: true })).toBeVisible()
  await page.unroute(syncPath)

  await page.route(syncPath, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'service_unavailable' }) }))
  await page.getByRole('button', { name: '同步订单' }).click()
  await expect(page.getByText('服务暂时不可用，请稍后重试。', { exact: true })).toBeVisible()
  await page.unroute(syncPath)

  await page.route(syncPath, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'channel_ozon_future_safe_code' }) }))
  await page.getByRole('button', { name: '同步订单' }).click()
  await expect(page.getByText('读取或同步订单失败，请稍后重试。（错误码：channel_ozon_future_safe_code）', { exact: true })).toBeVisible()
  await expect(page.getByText(/Upstream|token|secret/i)).toHaveCount(0)
})

test('凭证失效时保留历史订单并显示已脱敏错误', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-state-regression-${suffix}`)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)
  await syncOrders(page)
  await page.getByRole('tab', { name: /全部订单/ }).click()
  await expect(page.locator('.ozon-orders-total-count')).toHaveText('共 1 笔订单')

  await replaceStoreCredentials(page, account.accountName, account.id, `synthetic-orders-invalid-credentials-${suffix}`, `synthetic-invalid-orders-key-${suffix}`)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)
  await page.getByRole('tab', { name: /运输中/ }).click()
  const historicalPosting = page.getByRole('button', { name: '查看订单 SYNTH-REGRESSION-001 详情', exact: true })
  await expect(historicalPosting).toBeVisible({ timeout: e2eResponseTimeout })

  await syncOrders(page, '订单同步失败')
  await expect(page.getByText('Ozon 凭证无效，请联系组织 Admin 检查店铺连接。', { exact: true })).toBeVisible()
  await expect(page.locator('.ozon-orders-meta').first()).toContainText('同步失败')
  await page.getByRole('tab', { name: /全部订单/ }).click()
  await expect(page.locator('.ozon-orders-total-count')).toHaveText('共 1 笔订单')
  await expect(historicalPosting).toBeVisible()
  const summary = await page.evaluate(async ({ organizationId, storeId }) => {
    const response = await fetch(`/api/ozon/orders/stores?organizationId=${encodeURIComponent(organizationId)}`)
    const payload = await response.json() as { stores: Array<{ id: string; lastSyncStatus: string; lastSyncItemCount: number }> }
    return payload.stores.find((store) => store.id === storeId)
  }, { organizationId: fixture.organizationId, storeId: account.id })
  expect(summary).toMatchObject({ lastSyncStatus: 'failed', lastSyncItemCount: 0 })
})

test('关闭订单详情后迟到的详情响应不会重新打开抽屉', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-state-regression-${suffix}`)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)
  await syncOrders(page)
  await page.getByRole('tab', { name: /全部订单/ }).click()
  const posting = page.getByRole('button', { name: '查看订单 SYNTH-REGRESSION-001 详情', exact: true })
  await expect(posting).toBeVisible({ timeout: e2eResponseTimeout })
  const drawer = page.locator('[data-slot="drawer-popup"]')

  // 人为挂起详情请求，复现慢数据库/慢网络下先关闭抽屉、后收到详情响应的竞态。
  let markDetailRequested: (() => void) | undefined
  let releaseDetail: (() => void) | undefined
  const detailRequested = new Promise<void>((resolve) => { markDetailRequested = resolve })
  const detailGate = new Promise<void>((resolve) => { releaseDetail = resolve })
  const detailPath = `/api/ozon/stores/${account.id}/orders/SYNTH-REGRESSION-001`
  const routeMatcher = (url: URL) => url.pathname === detailPath
  await page.route(routeMatcher, async (route) => {
    markDetailRequested?.()
    await detailGate
    await route.continue()
  })

  await posting.click()
  await expect(drawer).toBeVisible()
  await detailRequested
  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()
  await expectFocusedWithPageState(page, posting)
  const detailResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return response.request().method() === 'GET' && url.pathname === detailPath && response.status() === 200
  }, { timeout: e2eResponseTimeout })
  releaseDetail?.()
  await detailResponse
  // 等待页面消费已返回的详情 JSON；旧实现会在此处把已关闭抽屉重新设为选中订单。
  await page.waitForTimeout(200)
  await expect(drawer).toHaveCount(0)
  await expect(posting).toBeFocused()
  await page.unroute(routeMatcher)
})

test('订单详情打开期间列表刷新后关闭仍将焦点返还到当前触发按钮', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-state-regression-${suffix}`)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)
  await syncOrders(page)
  await page.getByRole('tab', { name: /全部订单/ }).click()
  const posting = page.getByRole('button', { name: '查看订单 SYNTH-REGRESSION-001 详情', exact: true })
  await expect(posting).toBeVisible({ timeout: e2eResponseTimeout })
  const drawer = page.locator('[data-slot="drawer-popup"]')

  // 标记当前触发按钮，随后在抽屉打开期间完成一次后台同步，触发列表 loading 重挂载该按钮。
  await posting.evaluate((button) => button.setAttribute('data-stale-order-trigger', 'true'))
  const syncResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return response.request().method() === 'POST'
      && url.pathname === `/api/ozon/stores/${account.id}/orders/sync`
  }, { timeout: e2eResponseTimeout })
  await page.getByRole('button', { name: '同步订单' }).click()
  expect((await syncResponse).status()).toBe(202)
  await posting.click()
  await expect(drawer).toBeVisible()
  // 等待同步完成后的订单列表刷新真正替换掉旧 DOM 按钮，并保持抽屉仍处于打开状态。
  await expect.poll(() => page.evaluate(() => {
    const current = document.querySelector('button[aria-label="查看订单 SYNTH-REGRESSION-001 详情"]')
    return Boolean(current && !current.hasAttribute('data-stale-order-trigger'))
  }), { timeout: e2eResponseTimeout }).toBe(true)
  await expect(drawer).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()
  await expect(posting).toBeFocused()
})

test('同店铺多状态计数、筛选和混合 SKU 明细符合 GWT-92-3/4', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-gwt92-multistate-${suffix}`)
  const linkedSku = await createLinkedOrderSkuFixture(account.id, `multistate-${suffix}`)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)
  await syncOrders(page)

  const postingNumbers = [
    'SYNTH-92-AWAITING-PACKAGING-1', 'SYNTH-92-AWAITING-DELIVER', 'SYNTH-92-SHIPPED-CARRIAGE',
    'SYNTH-92-SHIPPED-ACCEPTANCE', 'SYNTH-92-DELIVERING',
    'SYNTH-92-DELIVERED', 'SYNTH-92-EXCEPTION', 'SYNTH-92-CANCELLED', 'SYNTH-92-UNKNOWN',
  ]
  await page.getByRole('tab', { name: /全部订单/ }).click()
  await expect(page.locator('.ozon-orders-total-count')).toHaveText('共 9 笔订单')
  await expectEachPostingOnce(page, postingNumbers)
  await page.setViewportSize({ width: 1440, height: 1800 })
  await expect(page.getByRole('region', { name: 'Notifications' }).getByRole('heading', { name: '订单同步完成', exact: true })).toHaveCount(0, { timeout: 12_000 })
  await page.getByRole('button', { name: '清除筛选' }).click()
  await expect(page.getByRole('tab', { name: /全部订单/ }).first()).toContainText('全部订单')
  await expect(page.getByRole('tab', { name: /待备货/ })).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('tab', { name: /全部订单/ }).click()
  await expect(page.locator('.ozon-order-row')).toHaveCount(9)
  for (const width of [1440, 1920, 1280, 375]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1800 : 900 })
    await expect.poll(() => page.locator('.ozon-orders-scrollbar').count()).toBe(width === 1920 ? 0 : 1)
    const geometry = await page.evaluate(() => {
      const ranges = (element: Element) => {
        const range = document.createRange()
        range.selectNodeContents(element)
        return [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0).map((rect) => ({ left: rect.left, right: rect.right }))
      }
      const frame = document.querySelector<HTMLElement>('.ozon-orders-table-frame')!
      const headerTable = frame.querySelector<HTMLElement>('.ozon-orders-table-header')!
      const table = frame.querySelector<HTMLElement>('.ozon-orders-table-body-scroll .ozon-orders-table')!
      const tableScroller = frame.querySelector<HTMLElement>('.ozon-orders-table-body-scroll [data-slot="table-container"]')!
      const firstHeader = headerTable.querySelector<HTMLElement>('thead th:first-child')!
      const secondHeader = headerTable.querySelector<HTMLElement>('thead th:nth-child(2)')!
      const productHeader = headerTable.querySelector<HTMLElement>('thead th:nth-child(2)')!
      const statusHeader = headerTable.querySelector<HTMLElement>('thead th:nth-child(3)')!
      const posting = table.querySelector<HTMLElement>('.ozon-order-row .ozon-order-id-trigger')!
      const orderNumber = table.querySelector<HTMLElement>('.ozon-order-row .ozon-order-number')!
      const fulfillment = table.querySelector<HTMLElement>('.ozon-order-row .ozon-order-fulfillment')!
      const deliveryHeader = headerTable.querySelector<HTMLElement>('thead th:nth-child(5)')!
      const keyTimeHeader = headerTable.querySelector<HTMLElement>('thead th:nth-child(6)')!
      const moneyHeader = headerTable.querySelector<HTMLElement>('thead th:nth-child(4)')!
      const headerMoneyText = ranges(moneyHeader).at(-1)!
      const rows = [...table.querySelectorAll<HTMLElement>('.ozon-order-row')]
      const moneyRows = rows.map((row) => {
        const cell = row.querySelector<HTMLElement>('td:nth-child(4)')!
        const amount = cell.querySelector<HTMLElement>('.ozon-order-money-lines')!
        return { width: cell.getBoundingClientRect().width, textRects: ranges(amount) }
      })
      const multiCurrencyAmount = rows[0]!.querySelector<HTMLElement>('.ozon-order-money-lines')!
      multiCurrencyAmount.textContent = '283.00 RUB\n18.43 USD'
      moneyRows[0]!.textRects = ranges(multiCurrencyAmount)
      const lastRow = rows.at(-1)!
      const offerLine = table.querySelector<HTMLElement>('.ozon-order-product-line-offer')!
      const quantity = offerLine.querySelector<HTMLElement>('.ozon-order-product-qty')!
      const name = table.querySelector<HTMLElement>('.ozon-order-product-name')!
      name.textContent = '超长商品名称用于验证长标题按 65 个用户感知字素截断且不会挤压数量部分的布局效果 Long synthetic product name repeated for a stable grapheme truncation check'
      const productTitle = {
        quantity: quantity.textContent,
        quantityWidth: quantity.getBoundingClientRect().width,
        quantityWhiteSpace: getComputedStyle(quantity).whiteSpace,
        quantityFlexShrink: getComputedStyle(quantity).flexShrink,
        nameHeight: name.getBoundingClientRect().height,
        nameLineHeight: Number.parseFloat(getComputedStyle(name).lineHeight),
        lineClamp: getComputedStyle(name).webkitLineClamp,
        sku: table.querySelector<HTMLElement>('.ozon-order-product-sku')?.textContent,
        offer: table.querySelector<HTMLElement>('.ozon-order-product-offer')?.textContent,
      }
      const headerRect = ranges(firstHeader)[0]!
      const postingRect = ranges(posting)[0]!
      const orderNumberRect = orderNumber.getBoundingClientRect()
      const fulfillmentRect = fulfillment.getBoundingClientRect()
      const frameRect = frame.getBoundingClientRect()
      const cellAlignments = rows.flatMap((row) => [...row.querySelectorAll<HTMLElement>('td')].map((cell) => getComputedStyle(cell).verticalAlign))
      return {
        firstColumnLefts: [headerRect.left, postingRect.left, orderNumberRect.left, fulfillmentRect.left],
        firstColumnWidth: firstHeader.getBoundingClientRect().width,
        secondColumnWidth: secondHeader.getBoundingClientRect().width,
        productColumnWidth: productHeader.getBoundingClientRect().width,
        firstColumnRight: firstHeader.getBoundingClientRect().right,
        secondColumnRight: secondHeader.getBoundingClientRect().right,
        productColumnRight: productHeader.getBoundingClientRect().right,
        tableMinWidth: Number.parseFloat(getComputedStyle(table).minWidth),
        tableScrollWidth: tableScroller.scrollWidth,
        firstLines: { postingBottom: posting.getBoundingClientRect().bottom, orderNumberTop: orderNumberRect.top, orderNumberBottom: orderNumberRect.bottom, fulfillmentTop: fulfillmentRect.top, orderNumberText: orderNumber.textContent, fulfillmentText: fulfillment.textContent },
        fourthColumnWidth: moneyHeader.getBoundingClientRect().width,
        fifthColumnWidth: deliveryHeader.getBoundingClientRect().width,
        sixthColumnWidth: keyTimeHeader.getBoundingClientRect().width,
        statusColumnWidth: statusHeader.getBoundingClientRect().width,
        actionColumnWidth: headerTable.querySelector<HTMLElement>('thead th:nth-child(7)')!.getBoundingClientRect().width,
        headers: [...headerTable.querySelectorAll<HTMLElement>('thead th')].map((header) => header.textContent?.trim()),
        firstColumnPadding: getComputedStyle(firstHeader).paddingInlineStart,
        headerMoneyRight: headerMoneyText.right,
        moneyRows,
        productTitle,
        citySmallTexts: [...rows[0]!.querySelectorAll<HTMLElement>('td:nth-child(5) small')].map((small) => small.textContent?.trim() ?? ''),
        trackingValue: rows[0]!.querySelector<HTMLElement>('.ozon-order-id-value')?.textContent?.trim(),
        cellAlignments,
        lastRowBorderBottomWidth: Number.parseFloat(getComputedStyle(lastRow).borderBottomWidth),
        framePaddingBottom: Number.parseFloat(getComputedStyle(frame).paddingBottom),
        frameToLastRowBottom: frameRect.bottom - lastRow.getBoundingClientRect().bottom,
        paginationTop: frame.querySelector<HTMLElement>('.ozon-orders-pagination')!.getBoundingClientRect().top,
        lastRowBottom: lastRow.getBoundingClientRect().bottom,
        paginationInsideFrame: frame.contains(frame.querySelector<HTMLElement>('.ozon-orders-pagination')),
        paginationIsFinalChild: frame.lastElementChild === frame.querySelector<HTMLElement>('.ozon-orders-pagination'),
        tableScroll: tableScroller.scrollWidth > tableScroller.clientWidth,
        tableOverflowX: getComputedStyle(tableScroller).overflowX,
        tableScrollbarWidth: getComputedStyle(tableScroller).scrollbarWidth,
        scrollbarRail: frame.querySelector<HTMLElement>('.ozon-orders-scrollbar') !== null,
      }
    })
    expect(Math.max(...geometry.firstColumnLefts) - Math.min(...geometry.firstColumnLefts), `first-column text alignment at ${width}px`).toBeLessThanOrEqual(1)
    expect(Math.abs(geometry.firstColumnWidth - 250), `first column width at ${width}px`).toBeLessThanOrEqual(1)
    expect(Math.abs(geometry.secondColumnWidth - 400), `product column width at ${width}px`).toBeLessThanOrEqual(1)
    expect(Math.abs(geometry.productColumnRight - geometry.firstColumnRight - 400), `product column offset at ${width}px`).toBeLessThanOrEqual(1)
    expect(Math.abs(geometry.statusColumnWidth - 250), `status column width at ${width}px`).toBeLessThanOrEqual(1)
    expect(geometry.tableMinWidth).toBe(1634)
    expect(geometry.tableScrollWidth).toBeGreaterThanOrEqual(1634)
    expect(geometry.headers).toEqual(['货件号 / 订单号', '商品与 SKU', '状态与时效', '订单金额', '配送与仓库', '关键时间', '操作'])
    expect(geometry.firstColumnPadding).toBe('12px')
    expect(Math.abs(geometry.fourthColumnWidth - 108), `fourth column width at ${width}px`).toBeLessThanOrEqual(1)
    expect(Math.abs(geometry.fifthColumnWidth - 180), `fifth column width at ${width}px`).toBeLessThanOrEqual(1)
    expect(Math.abs(geometry.sixthColumnWidth - 250), `sixth column width at ${width}px`).toBeLessThanOrEqual(1)
    expect(geometry.actionColumnWidth).toBeGreaterThanOrEqual(196)
    expect(geometry.cellAlignments.every((alignment) => alignment === 'middle')).toBe(true)
    expect(Math.abs(geometry.firstLines.postingBottom - geometry.firstLines.orderNumberTop)).toBeLessThanOrEqual(5)
    expect(Math.abs(geometry.firstLines.orderNumberBottom - geometry.firstLines.fulfillmentTop)).toBeLessThanOrEqual(4)
    expect(geometry.firstLines.orderNumberText).toBe('订单：SYNTH-92-AWAITING-PACKAGING-1')
    expect(geometry.firstLines.orderNumberText).not.toContain('·')
    expect(geometry.firstLines.fulfillmentText).toMatch(/^(?:r?FBS)(?: · .+)?$/)
    expect(geometry.firstLines.fulfillmentText).not.toMatch(/^[·•]/)
    expect(geometry.moneyRows).toHaveLength(9)
    for (const [index, money] of geometry.moneyRows.entries()) {
      expect(Math.abs(money.width - 108), `money cell ${index} width at ${width}px`).toBeLessThanOrEqual(1)
      expect(money.textRects.length, `money line count at ${width}px row ${index}`).toBe(index === 0 ? 2 : 1)
      for (const rect of money.textRects) expect(Math.abs(rect.right - geometry.headerMoneyRight), `money right edge at ${width}px row ${index}`).toBeLessThanOrEqual(1)
    }
    expect(geometry.productTitle.quantity).toBe('2 *')
    expect(geometry.productTitle.quantityWhiteSpace).toBe('nowrap')
    expect(geometry.productTitle.quantityFlexShrink).toBe('0')
    expect(geometry.productTitle.quantityWidth).toBeGreaterThan(0)
    expect(geometry.productTitle.lineClamp).toBe('2')
    expect(geometry.productTitle.offer).toBe('SYNTH-OFFER-93001')
    expect(geometry.productTitle.sku).toBe('Ozon SKU 9300001')
    expect(geometry.productTitle.nameHeight).toBeGreaterThan(0)
    expect(geometry.citySmallTexts.every((text) => text.length > 0)).toBe(true)
    expect(geometry.trackingValue?.length).toBeGreaterThan(0)
    expect(geometry.lastRowBorderBottomWidth).toBe(1)
    expect(geometry.framePaddingBottom).toBe(0)
    expect(geometry.paginationInsideFrame).toBe(true)
    expect(geometry.paginationIsFinalChild).toBe(true)
    expect(geometry.paginationTop).toBeGreaterThanOrEqual(geometry.lastRowBottom)
    if (width === 1920) expect(geometry.tableScroll).toBe(false)
    if ([1440, 1280, 375].includes(width)) expect(geometry.tableScroll).toBe(true)
    expect(geometry.tableOverflowX).toBe('auto')
    expect(geometry.tableScrollbarWidth).toBe('none')
    expect(geometry.scrollbarRail).toBe(geometry.tableScroll)
    await page.screenshot({ path: resolve(process.cwd(), `test-results/ozon-orders-list-${width}.png`), fullPage: true })
  }
  await mkdir(resolve(process.cwd(), 'test-results/item158-ozon-orders-ui'), { recursive: true })
  for (const width of [1440, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    const scroller = page.locator('.ozon-orders-table-body-scroll [data-slot="table-container"]')
    const headerScroller = page.locator('.ozon-orders-table-sticky-header [data-slot="table-container"]')
    await scroller.evaluate((element) => { element.scrollLeft = 0 })
    const initial = await page.evaluate(() => {
      const headerTable = document.querySelector<HTMLElement>('.ozon-orders-table-header')!
      const bodyTable = document.querySelector<HTMLElement>('.ozon-orders-table-body-scroll .ozon-orders-table')!
      const firstHeader = headerTable.querySelector<HTMLElement>('thead .ozon-order-sticky-id')!
      const productHeader = headerTable.querySelector<HTMLElement>('thead .ozon-order-sticky-product')!
      const regularCells = [...bodyTable.querySelectorAll<HTMLElement>('.ozon-order-row:first-child > td:nth-child(n + 3)')]
      const firstCell = bodyTable.querySelector<HTMLElement>('tbody .ozon-order-row > .ozon-order-sticky-id')!
      const productCell = bodyTable.querySelector<HTMLElement>('tbody .ozon-order-row > .ozon-order-sticky-product')!
      return {
        first: { position: getComputedStyle(firstHeader).position, left: getComputedStyle(firstHeader).left, x: firstHeader.getBoundingClientRect().left },
        product: { position: getComputedStyle(productHeader).position, left: getComputedStyle(productHeader).left, x: productHeader.getBoundingClientRect().left },
        body: [
          { position: getComputedStyle(firstCell).position, left: getComputedStyle(firstCell).left },
          { position: getComputedStyle(productCell).position, left: getComputedStyle(productCell).left },
        ],
        zIndices: [getComputedStyle(firstHeader).zIndex, getComputedStyle(productHeader).zIndex, getComputedStyle(firstCell).zIndex, getComputedStyle(productCell).zIndex],
        frozenWidth: productHeader.getBoundingClientRect().right - firstHeader.getBoundingClientRect().left,
        regularX: regularCells.map((cell) => cell.getBoundingClientRect().left),
      }
    })
    expect(initial.first).toMatchObject({ position: 'sticky', left: '0px' })
    expect(initial.product).toMatchObject({ position: 'sticky', left: '250px' })
    expect(initial.body).toEqual([{ position: 'sticky', left: '0px' }, { position: 'sticky', left: '250px' }])
    expect(initial.zIndices).toEqual(['4', '4', '2', '2'])
    expect(Math.abs(initial.frozenWidth - 650)).toBeLessThanOrEqual(1)
    const moved = await page.evaluate(() => {
      const headerTable = document.querySelector<HTMLElement>('.ozon-orders-table-header')!
      const bodyTable = document.querySelector<HTMLElement>('.ozon-orders-table-body-scroll .ozon-orders-table')!
      const scroller = document.querySelector<HTMLElement>('.ozon-orders-table-body-scroll [data-slot="table-container"]')!
      const headerScroller = document.querySelector<HTMLElement>('.ozon-orders-table-sticky-header [data-slot="table-container"]')!
      scroller.scrollLeft = 200
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
      const firstHeader = headerTable.querySelector<HTMLElement>('thead .ozon-order-sticky-id')!
      const productHeader = headerTable.querySelector<HTMLElement>('thead .ozon-order-sticky-product')!
      const regularCells = [...bodyTable.querySelectorAll<HTMLElement>('.ozon-order-row:first-child > td:nth-child(n + 3)')]
      return { firstX: firstHeader.getBoundingClientRect().left, productX: productHeader.getBoundingClientRect().left, regularX: regularCells.map((cell) => cell.getBoundingClientRect().left), scrollLeft: scroller.scrollLeft, headerScrollLeft: headerScroller.scrollLeft }
    })
    expect(moved.scrollLeft).toBe(200)
    expect(moved.headerScrollLeft).toBe(200)
    expect(Math.abs(moved.firstX - initial.first.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(moved.productX - initial.product.x)).toBeLessThanOrEqual(1)
    expect(moved.regularX).toHaveLength(5)
    for (const [index, x] of moved.regularX.entries()) expect(x, `column ${index + 3} should move with table scroll`).toBeLessThan(initial.regularX[index]! - 190)
    const verticalSticky = await page.evaluate(async (mobileTop) => {
      const mainColumn = document.querySelector<HTMLElement>('.main-column')!
      const sticky = document.querySelector<HTMLElement>('.ozon-orders-table-sticky-header')!
      const appTopbar = document.querySelector<HTMLElement>('.topbar')!
      mainColumn.scrollTop = 600
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      const style = getComputedStyle(sticky)
      return { top: sticky.getBoundingClientRect().top, topbarBottom: appTopbar.getBoundingClientRect().bottom, position: style.position, topOffset: style.top, expectedTop: mobileTop ? '52px' : '56px', zIndex: style.zIndex, background: style.backgroundColor, borderBottom: getComputedStyle(sticky.querySelector('th')!).borderBottom }
    }, width <= 850)
    expect(verticalSticky.position).toBe('sticky')
    expect(verticalSticky.topOffset).toBe(verticalSticky.expectedTop)
    expect(verticalSticky.zIndex).toBe('20')
    expect(Math.abs(verticalSticky.top - verticalSticky.topbarBottom)).toBeLessThanOrEqual(1)
    expect(verticalSticky.borderBottom).toMatch(/^1px solid /)
    await page.screenshot({ path: resolve(process.cwd(), `test-results/item158-ozon-orders-ui/orders-${width}-sticky-scrolled.png`), fullPage: true })

    const firstRow = page.locator('.ozon-order-row').first()
    await firstRow.hover()
    const hover = await page.evaluate(() => {
      const row = document.querySelector<HTMLElement>('.ozon-order-row')!
      const cells = [...row.querySelectorAll<HTMLElement>(':scope > td')]
      const opaque = (color: string) => {
        const canvas = document.createElement('canvas')
        canvas.width = 1
        canvas.height = 1
        const context = canvas.getContext('2d')!
        context.fillStyle = color
        context.fillRect(0, 0, 1, 1)
        return context.getImageData(0, 0, 1, 1).data[3] === 255
      }
      return { colors: [cells[0]!, cells[1]!, cells[2]!].map((cell) => getComputedStyle(cell).backgroundColor), opaque: [cells[0]!, cells[1]!, cells[2]!].map((cell) => opaque(getComputedStyle(cell).backgroundColor)) }
    })
    expect(hover.colors[0]).toBe(hover.colors[1])
    expect(hover.colors[1]).toBe(hover.colors[2])
    expect(hover.opaque).toEqual([true, true, true])
    await page.mouse.move(0, 0)
  }
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.locator('.ozon-orders-table-frame').evaluate((element) => { (element as HTMLElement).style.maxWidth = '700px' })
  const narrowContainerSticky = await page.locator('.ozon-orders-table-header thead .ozon-order-sticky-id').evaluate((element) => getComputedStyle(element).position)
  expect(narrowContainerSticky).toBe('static')
  await page.locator('.ozon-orders-table-frame').evaluate((element) => { (element as HTMLElement).style.maxWidth = '' })
  await page.setViewportSize({ width: 375, height: 900 })
  await page.reload()
  await expect(page.getByRole('button', { name: '同步订单' })).toBeVisible({ timeout: e2eResponseTimeout })
  await selectStore(page, account.accountName)
  await expect(page.getByRole('tab', { name: /全部订单/ }).first()).toContainText('全部订单')
  await expect(page.getByRole('tab', { name: /待备货/ })).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('tab', { name: /全部订单/ }).click()
  await expect(page.locator('.ozon-order-row')).toHaveCount(9)
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/ozon-orders-list-375.png'), fullPage: true })
  await page.setViewportSize({ width: 1440, height: 1800 })
  await page.getByRole('tab', { name: /全部订单/ }).click()

  // 第二次点击会生成新的 Idempotency-Key；posting upsert 仍应保持每个订单唯一。
  await syncOrders(page)
  await expect(page.locator('.ozon-orders-total-count')).toHaveText('共 9 笔订单')
  await expectEachPostingOnce(page, postingNumbers)

  await expect(page.locator('.ozon-orders-total-count')).toHaveText('共 9 笔订单')
  const groups = [
    { label: /待备货/, badge: '待备货', postings: ['SYNTH-92-AWAITING-PACKAGING-1'], count: 1 },
    { label: /待发运/, badge: '待发运', postings: ['SYNTH-92-AWAITING-DELIVER'], count: 1 },
    { label: /已发运/, badge: '已发运', postings: ['SYNTH-92-SHIPPED-CARRIAGE', 'SYNTH-92-SHIPPED-ACCEPTANCE'], count: 2 },
    { label: /运输中/, badge: '运输中', postings: ['SYNTH-92-DELIVERING'], count: 1 },
    { label: /已送达/, badge: '已送达', postings: ['SYNTH-92-DELIVERED'], count: 1 },
    { label: /争议\/异常/, badge: '争议/异常', postings: ['SYNTH-92-EXCEPTION'], count: 1 },
    { label: /已取消/, badge: '已取消', postings: ['SYNTH-92-CANCELLED'], count: 1 },
    { label: /未知状态/, badge: '未知状态', postings: ['SYNTH-92-UNKNOWN'], count: 1 },
  ]
  for (const group of groups) await expect(page.getByRole('tab', { name: group.label })).toContainText(String(group.count))
  await expect(page.getByRole('tab', { name: /待发运/ })).toContainText('1')
  await expect(page.getByRole('tab', { name: /运输中/ })).toContainText('1')
  await expect(page.getByRole('tab', { name: /全部订单/ })).toContainText('9')

  for (const group of groups) {
    await page.getByRole('tab', { name: group.label }).click()
    const rows = page.locator('[data-slot="table"] tbody tr')
    await expect(rows).toHaveCount(group.count)
    for (const posting of group.postings) {
      const row = rows.filter({ hasText: posting })
      await expect(row).toHaveCount(1)
      await expect(row.locator('[data-slot="badge"]')).toHaveText(group.badge)
    }
  }
  await page.getByRole('tab', { name: /已发运/ }).click()
  const carriageRow = page.locator('.ozon-order-row').filter({ hasText: 'SYNTH-92-SHIPPED-CARRIAGE' })
  const acceptanceRow = page.locator('.ozon-order-row').filter({ hasText: 'SYNTH-92-SHIPPED-ACCEPTANCE' })
  await expect(carriageRow.locator('td:nth-child(3) small')).toHaveText('已发运 · 发往集运仓')
  await expect(acceptanceRow.locator('td:nth-child(3) small')).toHaveText('交接验收中')
  await expect(carriageRow.locator('td:nth-child(6)')).toContainText('预计送达 2026-12-15 ~ 2026-12-16')
  await expect(carriageRow.locator('td:nth-child(6)')).toContainText('系统观测时间')
  await expect(acceptanceRow.locator('td:nth-child(6)')).toContainText('系统观测时间')
  await carriageRow.getByRole('button', { name: '查看订单 SYNTH-92-SHIPPED-CARRIAGE 详情' }).click()
  const shippedDrawer = page.locator('[data-slot="drawer-popup"]')
  await expect(shippedDrawer).toContainText('发往集运仓')
  await expect(shippedDrawer).toContainText('系统观测时间')
  await expect(shippedDrawer).not.toContainText('未知状态')
  await page.keyboard.press('Escape')

  await page.getByRole('tab', { name: /待备货/ }).click()
  const posting = page.getByRole('button', { name: '查看订单 SYNTH-92-AWAITING-PACKAGING-1 详情', exact: true })
  const selectedRow = posting.locator('xpath=ancestor::tr')
  await expect(selectedRow).toContainText('FBS · Ozon')
  await expect(selectedRow).toContainText('待备货 · 货件已创建')
  await expect(selectedRow.locator('td').nth(5)).toContainText('预计送达 2026-12-15 ~ 2026-12-16')
  await expect(selectedRow.locator('.ozon-order-thumbnail-count')).toHaveText('+1')
  await expect(selectedRow).not.toContainText('未关联内部 SKU')
  await expect(selectedRow.locator('.ozon-order-thumbnail')).toHaveCount(1)
  await expect(selectedRow.locator('td:nth-child(3) small')).toHaveCount(1)
  await expect(selectedRow.locator('td:nth-child(3) small')).toHaveText('待备货 · 货件已创建')
  const statusBadge = selectedRow.locator('[data-slot="badge"]')
  await expect(statusBadge).toHaveText('待备货')
  const badgeBackground = await statusBadge.evaluate((element) => getComputedStyle(element).backgroundColor)
  expect(badgeBackground).not.toBe('rgba(0, 0, 0, 0)')
  await posting.click()
  const drawer = page.locator('[data-slot="drawer-popup"]')
  await expect(drawer).toBeVisible()
  await expect(drawer.getByRole('heading', { name: 'SYNTH-92-AWAITING-PACKAGING-1' })).toBeVisible()
  await expect(drawer).toContainText('订单号 SYNTH-ORDER-930001 · 待备货 · 系统同步观测时间')
  await expect(drawer).toContainText('预计送达 2026-12-15 ~ 2026-12-16')
  await expect(drawer.locator('.ozon-order-item')).toHaveCount(2)
  await expect(drawer.locator('.ozon-order-copy-row')).toHaveCount(1)
  await expect(drawer.locator('.ozon-order-copy-row strong')).toHaveCount(0)
  await expect(drawer.locator('.ozon-order-copy-row button')).toHaveCount(1)
  await expect(drawer.getByText(`内部 SKU ${linkedSku.skuCode}`, { exact: false })).toBeVisible()
  await expect(drawer.getByText('未关联 SKU（可前往「在线商品」关联）', { exact: true })).toBeVisible()
  await expect(drawer.getByText('单价 120.50 RUB', { exact: true })).toBeVisible()
  await expect(drawer.getByText('单价 42.00 RUB', { exact: true })).toBeVisible()
  const orderMoney = drawer.locator('section').filter({ hasText: '商品金额' }).locator('.ozon-order-money-lines')
  await expect(orderMoney).toHaveText('283.00 RUB')
  await expect(orderMoney).not.toHaveText('—')
  await expect(drawer.getByRole('button', { name: '复制货件号' })).toBeVisible()
  await expect(drawer.locator('.ozon-order-thumbnail')).toHaveCount(2)
  expect(await drawer.locator('.ozon-order-thumbnail').first().evaluate((element) => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  const thumbnails = drawer.locator('.ozon-order-thumbnail-wrap')
  for (let index = 0; index < await thumbnails.count(); index += 1) {
    const size = await thumbnails.nth(index).evaluate((element) => ({ width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height }))
    expect(size).toEqual({ width: 48, height: 64 })
  }
  await expect(drawer.getByRole('heading', { name: '履约前置要求摘要（只读）' })).toBeVisible()
  await expect(drawer.getByRole('button', { name: /备货|发运/ })).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Notifications' }).getByRole('heading', { name: '订单同步完成', exact: true })).toHaveCount(0, { timeout: 15_000 })
  await page.setViewportSize({ width: 1440, height: 900 })
  const copyButton = drawer.getByRole('button', { name: '复制货件号' })
  await expect(copyButton.locator('.sr-only')).toHaveText('复制货件号')
  await copyButton.hover()
  await expect(page.locator('[data-slot="tooltip-popup"]')).toHaveText('复制货件号')
  const drawerItems = await drawer.locator('.ozon-order-item').evaluateAll((rows) => rows.map((row) => {
    const quantity = row.querySelector<HTMLElement>('.ozon-order-item-quantity')!
    const name = row.querySelector<HTMLElement>('.ozon-order-item-name')!
    return { quantity: quantity.textContent, quantityWhiteSpace: getComputedStyle(quantity).whiteSpace, quantityFontVariant: getComputedStyle(quantity).fontVariantNumeric, nameText: name.textContent, nameLineClamp: getComputedStyle(name).webkitLineClamp }
  }))
  expect(drawerItems[0]).toMatchObject({ quantity: '2 *', quantityWhiteSpace: 'nowrap', quantityFontVariant: 'tabular-nums', nameText: 'Synthetic order item', nameLineClamp: 'none' })
  expect(drawerItems[1]).toMatchObject({ quantity: '1 *', quantityWhiteSpace: 'nowrap', quantityFontVariant: 'tabular-nums', nameText: 'Synthetic unlinked order item', nameLineClamp: 'none' })
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/ozon-orders-drawer-1440.png'), fullPage: true })
  await page.mouse.move(0, 0)
  await expect(page.locator('[data-slot="tooltip-popup"]')).toBeHidden()
  for (const [width, height, file] of [
    [1920, 1080, 'ozon-orders-drawer-1920.png'],
    [1280, 900, 'ozon-orders-drawer-1280.png'],
    [375, 900, 'ozon-orders-drawer-375.png'],
  ] as const) {
    await page.setViewportSize({ width, height })
    await expect(drawer).toBeVisible()
    await expectNoTextOverlap(drawer, `Ozon 订单详情抽屉 ${width}px`)
    await page.screenshot({ path: resolve(process.cwd(), `test-results/${file}`), fullPage: true })
  }
  await page.keyboard.press('Escape')
  await expect(posting).toBeFocused()
})

test('已发运三单预览在多视口显示“已发运 3”', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-shipped-preview-${suffix}`)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)
  await syncOrders(page)
  await page.getByRole('tab', { name: /全部订单/ }).click()
  await expect(page.locator('.ozon-orders-total-count')).toHaveText('共 3 笔订单')
  await expectEachPostingOnce(page, [
    'SYNTH-SHIPPED-PREVIEW-CARRIAGE',
    'SYNTH-SHIPPED-PREVIEW-ACCEPTANCE',
    'SYNTH-SHIPPED-PREVIEW-SELLER',
  ])
  const shippedTab = page.getByRole('tab', { name: /已发运/ })
  await expect(shippedTab).toContainText('3')
  await shippedTab.click()
  await expect(page.locator('.ozon-orders-total-count')).toHaveText('共 3 笔订单')
  await expect(page.locator('.ozon-order-row')).toHaveCount(3)
  await page.setViewportSize({ width: 1440, height: 900 })
  await shippedTab.scrollIntoViewIfNeeded()
  await expect(shippedTab).toBeVisible()
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/ozon-orders-shipped-preview-1440x900.png') })
  for (const [width, height] of [[1920, 1080], [1440, 900], [1280, 900], [375, 812]] as const) {
    await page.setViewportSize({ width, height })
    await shippedTab.scrollIntoViewIfNeeded()
    await expect(shippedTab).toContainText('3')
    await page.screenshot({ path: resolve(process.cwd(), `test-results/ozon-orders-shipped-preview-${width}x${height}.png`), fullPage: true })
  }
})

test('订单列表和详情在指定视口内无主区溢出或文字重叠', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-gwt92-multistate-${suffix}`)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)
  await syncOrders(page)
  const posting = page.locator('.ozon-orders-table tbody tr button').filter({ hasText: 'SYNTH-92-AWAITING-PACKAGING-1' })
  await page.setViewportSize({ width: 1440, height: 900 })
  await expectTextContrastAA(page.locator('.ozon-orders-table tbody tr [data-slot="badge"]'), '订单状态默认行')
  await posting.click()
  const selectedRow = posting.locator('xpath=ancestor::tr')
  const drawer = page.locator('[data-slot="drawer-popup"]')
  await expect(drawer).toBeVisible()
  const syncButton = page.locator('.ozon-orders-actions [data-slot="button"]').last()
  const statusText = page.locator('.ozon-orders-table tbody tr [data-slot="badge"]')

  for (const width of [1440, 1280, 900, 390, 375]) {
    await page.setViewportSize({ width, height: 900 })
    const main = page.locator('#main')
    const mainSize = await main.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      pageChildren: [...element.querySelector('.ozon-orders-page')?.children ?? []].map((child) => ({
        className: typeof child.className === 'string' ? child.className : '', rect: Math.round(child.getBoundingClientRect().width),
        scrollWidth: child.scrollWidth, clientWidth: child.clientWidth,
      })),
      overflowers: [...element.querySelectorAll('*')].filter((child) => child.scrollWidth > child.clientWidth + 1).map((child) => ({
        tag: child.tagName, className: typeof child.className === 'string' ? child.className : '', scrollWidth: child.scrollWidth,
        clientWidth: child.clientWidth, rect: Math.round(child.getBoundingClientRect().width),
      })).slice(0, 5),
    }))
    expect(mainSize.scrollWidth <= mainSize.clientWidth, `主内容区 ${width}px ${JSON.stringify(mainSize)}`).toBe(true)
    const expectedControlHeight = 32
    const actualControlHeight = await syncButton.evaluate((button) => Math.round(button.getBoundingClientRect().height))
    expect(actualControlHeight, `同步按钮高度 ${width}px`).toBe(expectedControlHeight)
    await expect(drawer).toBeVisible()
    await expectTextContrastAA(posting, `主文字 ${width}px`)
    await expect(selectedRow).toHaveClass(/is-selected/)
    const selectedBackgrounds = await selectedRow.evaluate((row) => [...row.querySelectorAll<HTMLElement>(':scope > td:nth-child(-n + 3)')].map((cell) => getComputedStyle(cell).backgroundColor))
    expect(selectedBackgrounds.every((background) => background === selectedBackgrounds[0])).toBe(true)
    await expect(statusText.first()).toBeVisible()
    await expectNoTextOverlap(page.locator('.ozon-orders-page'), `订单页 ${width}px`)
    await expectNoTextOverlap(drawer, `Drawer ${width}px`)
    if (width === 375) {
      const frameTopGeometry = await page.evaluate(() => {
        const frame = document.querySelector<HTMLElement>('.ozon-orders-table-frame')!
        const header = frame.querySelector<HTMLElement>('.ozon-orders-table-header thead th')!
        const pagination = frame.querySelector<HTMLElement>('.ozon-orders-pagination')!
        const scroller = frame.querySelector<HTMLElement>('.ozon-orders-table-body-scroll [data-slot="table-container"]')!
        const frameStyle = getComputedStyle(frame)
        return {
          paddingTop: frameStyle.paddingTop,
          headerOffsetFromFrameTop: header.getBoundingClientRect().top - frame.getBoundingClientRect().top - Number.parseFloat(frameStyle.borderTopWidth),
          paginationInsideFrame: frame.contains(pagination),
          paginationIsFinalChild: frame.lastElementChild === pagination,
          horizontalOverflow: scroller.scrollWidth > scroller.clientWidth + 1,
          outerScrollbarCount: document.querySelectorAll('.ozon-viewport-scrollbar').length,
        }
      })
      expect(frameTopGeometry.paddingTop).toBe('0px')
      expect(Math.abs(frameTopGeometry.headerOffsetFromFrameTop)).toBeLessThanOrEqual(1)
      expect(frameTopGeometry.paginationInsideFrame).toBe(true)
      expect(frameTopGeometry.paginationIsFinalChild).toBe(true)
      expect(frameTopGeometry.horizontalOverflow).toBe(true)
      expect(frameTopGeometry.outerScrollbarCount).toBe(0)
    }
  }

  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()
  await page.setViewportSize({ width: 375, height: 812 })
  const sidebarToggle = page.locator('.sidebar-toggle')
  const tableScroller = page.locator('.ozon-orders-table-body-scroll [data-slot="table-container"]')
  const verifyFrameGeometry = async () => page.evaluate(() => {
    const frame = document.querySelector<HTMLElement>('.ozon-orders-table-frame')!
    const scroller = frame.querySelector<HTMLElement>('.ozon-orders-table-body-scroll [data-slot="table-container"]')!
    const pagination = frame.querySelector<HTMLElement>('.ozon-orders-pagination')!
    const main = document.querySelector<HTMLElement>('.main-column')!
    const frameRect = frame.getBoundingClientRect()
    const mainRect = main.getBoundingClientRect()
    return {
      frameLeft: frameRect.left, frameRight: frameRect.right, mainLeft: mainRect.left, mainRight: mainRect.right,
      scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth,
      overflowX: getComputedStyle(scroller).overflowX, scrollbarWidth: getComputedStyle(scroller).scrollbarWidth,
      scrollbarRail: frame.querySelector<HTMLElement>('.ozon-orders-scrollbar') !== null,
      paginationInsideFrame: frame.contains(pagination), paginationIsFinalChild: frame.lastElementChild === pagination,
      paginationBottom: pagination.getBoundingClientRect().bottom, frameBottom: frameRect.bottom,
      outerScrollbarCount: document.querySelectorAll('.ozon-viewport-scrollbar').length,
      documentFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    }
  })
  const mobileGeometry = await verifyFrameGeometry()
  expect(mobileGeometry.scrollWidth).toBeGreaterThan(mobileGeometry.clientWidth + 1)
  expect(mobileGeometry.overflowX).toBe('auto')
  expect(mobileGeometry.scrollbarWidth).toBe('none')
  expect(mobileGeometry.scrollbarRail).toBe(true)
  expect(mobileGeometry.paginationInsideFrame).toBe(true)
  expect(mobileGeometry.paginationIsFinalChild).toBe(true)
  expect(Math.abs(mobileGeometry.paginationBottom - mobileGeometry.frameBottom)).toBeLessThanOrEqual(1)
  expect(mobileGeometry.outerScrollbarCount).toBe(0)
  expect(mobileGeometry.documentFits).toBe(true)
  const mobileScrollOffset = await tableScroller.evaluate((element) => { element.scrollLeft = 120; return element.scrollLeft })
  expect(mobileScrollOffset).toBeGreaterThan(0)

  for (const width of [1280, 900]) {
    await page.setViewportSize({ width, height: 900 })
    for (const expanded of [true, false]) {
      const currentlyExpanded = await sidebarToggle.getAttribute('aria-label') === '收起侧边栏'
      if (currentlyExpanded !== expanded) await sidebarToggle.click()
      const geometry = await verifyFrameGeometry()
      expect(geometry.frameLeft).toBeGreaterThanOrEqual(geometry.mainLeft - 1)
      expect(geometry.frameRight).toBeLessThanOrEqual(geometry.mainRight + 1)
      expect(geometry.scrollWidth).toBeGreaterThan(geometry.clientWidth + 1)
      expect(geometry.paginationInsideFrame).toBe(true)
      expect(geometry.paginationIsFinalChild).toBe(true)
      expect(geometry.outerScrollbarCount).toBe(0)
      const layoutName = expanded ? 'expanded' : 'collapsed'
      await page.screenshot({ path: resolve(process.cwd(), 'test-results/item224-ozon-orders-' + width + '-' + layoutName + '.png'), fullPage: true })
    }
  }

})

test('GWT-102-1 店铺选项显示 accountName，触发器在桌面与窄屏可用', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-gwt102-1-${suffix}`)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)

  const selector = page.getByRole('combobox', { name: '门店' })
  await expect(selector).toContainText(account.accountName)
  await expect(selector).not.toContainText(account.id)
  for (const width of [1440, 1280, 375]) {
    await page.setViewportSize({ width, height: 900 })
    const box = await selector.boundingBox()
    expect(box, `门店触发器应在 ${width}px 可见`).not.toBeNull()
    expect(box!.width).toBeGreaterThan(100)
    expect(box!.width).toBeLessThanOrEqual(192)
    expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1)
    await selector.click()
    const option = page.getByRole('option', { name: account.accountName, exact: true })
    await expect(option).toBeVisible()
    await expect(option).not.toContainText(account.id)
    await page.keyboard.press('Escape')
  }
})

test('Item 226 待发运行内、抽屉与批量打印共用受限 PDF 流程', async ({ page }) => {
  await page.addInitScript(() => {
    const revoked: string[] = []
    const original = URL.revokeObjectURL.bind(URL)
    URL.revokeObjectURL = (url: string) => { revoked.push(url); original(url) }
    Object.defineProperty(window, '__revokedOzonPdfUrls', { value: revoked })
  })
  const suffix = randomBytes(6).toString('hex')
  const clientId = `synthetic-orders-label-batch-${suffix}`
  await login(page)
  const account = await createOzonStore(page, suffix, clientId)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)

  await expect(page.getByRole('button', { name: '批量打印便签', exact: true })).toHaveCount(0)
  const tooManyLabels = await page.evaluate(async ({ storeId, organizationId }) => {
    const response = await fetch(`/api/ozon/stores/${storeId}/orders/labels?organizationId=${encodeURIComponent(organizationId)}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ postingNumbers: Array.from({ length: 21 }, (_, index) => `SYNTH-OVER-LIMIT-${index}`) }),
    })
    return { status: response.status, body: await response.json() }
  }, { storeId: account.id, organizationId: fixture.organizationId })
  expect(tooManyLabels).toEqual({ status: 400, body: { error: 'ozon_package_label_invalid_input' } })
  await syncOrders(page)
  await page.getByRole('tab', { name: /待发运/ }).click()
  const search = page.getByRole('textbox', { name: '搜索订单' })
  await search.fill('SYNTH-LABEL-BATCH-001')
  const posting = page.getByRole('button', { name: '查看订单 SYNTH-LABEL-BATCH-001 详情', exact: true })
  await expect(posting).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByRole('button', { name: '批量打印便签', exact: true })).toBeVisible()
  const controlGeometry = await page.evaluate(() => {
    const rect = (selector: string) => document.querySelector<HTMLElement>(selector)!.getBoundingClientRect()
    const style = (selector: string) => getComputedStyle(document.querySelector<HTMLElement>(selector)!)
    const buttons = [
      '.ozon-orders-actions [data-slot="button"]:first-of-type',
      '.ozon-orders-actions [data-slot="button"]:last-of-type',
      '.ozon-orders-period-controls [data-slot="button"]',
      '.ozon-order-actions-cell .ozon-label-print-button',
      '.ozon-order-actions-cell .ozon-order-action-button',
      '.ozon-orders-pagination-controls [aria-label="上一页"]',
      '.ozon-orders-pagination-controls [aria-current="page"]',
      '.ozon-orders-pagination-controls [aria-label="下一页"]',
    ]
    return {
      listHeight: rect('.ozon-orders-tabs-scroll [data-slot="tabs-list"]').height,
      listPaddingTop: Number.parseFloat(style('.ozon-orders-tabs-scroll [data-slot="tabs-list"]').paddingTop),
      listPaddingBottom: Number.parseFloat(style('.ozon-orders-tabs-scroll [data-slot="tabs-list"]').paddingBottom),
      tabHeight: rect('.ozon-orders-tabs-scroll [data-slot="tabs-tab"]').height,
      selectedBackground: style('.ozon-orders-tabs-scroll [data-slot="tabs-tab"][aria-selected="true"]').backgroundColor,
      selectedText: style('.ozon-orders-tabs-scroll [data-slot="tabs-tab"][aria-selected="true"]').color,
      selectHeights: [...document.querySelectorAll<HTMLElement>('.ozon-orders-fields [data-slot="select-trigger"], .ozon-orders-page-size [data-slot="select-trigger"]')].map((el) => el.getBoundingClientRect().height),
      inputHeights: [...document.querySelectorAll<HTMLElement>('.ozon-orders-fields [data-slot="input-control"]')].map((el) => el.getBoundingClientRect().height),
      buttonHeights: buttons.map((selector) => rect(selector).height),
      periodControlCenter: rect('.ozon-orders-period-controls [data-slot="select-trigger"]').top + rect('.ozon-orders-period-controls [data-slot="select-trigger"]').height / 2,
      clearButtonCenter: rect('.ozon-orders-period-controls [data-slot="button"]').top + rect('.ozon-orders-period-controls [data-slot="button"]').height / 2,
    }
  })
  expect(controlGeometry.listHeight).toBe(32)
  expect(controlGeometry.listPaddingTop).toBe(2)
  expect(controlGeometry.listPaddingBottom).toBe(2)
  expect(controlGeometry.tabHeight).toBe(28)
  expect(controlGeometry.selectedBackground).not.toBe(controlGeometry.selectedText)
  expect(controlGeometry.selectHeights).toEqual([28, 28, 28])
  expect(controlGeometry.inputHeights.length).toBeGreaterThan(0)
  expect(controlGeometry.inputHeights.every((height) => height === 28)).toBe(true)
  expect(controlGeometry.buttonHeights).toEqual([32, 32, 32, 32, 32, 32, 32, 32])
  expect(Math.abs(controlGeometry.periodControlCenter - controlGeometry.clearButtonCenter)).toBeLessThanOrEqual(0.5)
  const row = posting.locator('xpath=ancestor::tr')
  const rowPrint = row.getByRole('button', { name: '打印便签', exact: true })
  const detailButton = row.getByRole('button', { name: '查看详情', exact: true })
  await expect(rowPrint).toBeVisible()
  const rowPrintAction = row.locator('.ozon-label-print-action')
  await expect(rowPrintAction).toHaveAttribute('data-state', 'not-printed')

  for (const width of [1920, 1440, 1280, 375]) {
    await page.setViewportSize({ width, height: 900 })
    const geometry = await rowPrint.evaluate((button) => {
      const action = button.parentElement!
      const indicator = action.querySelector<HTMLElement>('.ozon-label-print-indicator')!
      const marker = indicator.firstElementChild as HTMLElement
      const buttonRect = button.getBoundingClientRect()
      const indicatorRect = indicator.getBoundingClientRect()
      const markerRect = marker.getBoundingClientRect()
      const detail = button.closest('.ozon-order-actions-cell')!.querySelector<HTMLButtonElement>('.ozon-order-action-button')!
      const detailRect = detail.getBoundingClientRect()
      const detailStyle = getComputedStyle(detail)
      return {
        pageWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
        actionWidth: document.querySelector<HTMLElement>('.ozon-orders-table-header th:nth-child(7)')!.getBoundingClientRect().width,
        minWidth: getComputedStyle(document.querySelector<HTMLElement>('.ozon-orders-table')!).minWidth,
        buttonWidth: buttonRect.width,
        buttonHeight: buttonRect.height,
        border: getComputedStyle(button).border,
        radius: getComputedStyle(button).borderRadius,
        padding: getComputedStyle(button).padding,
        detailWidth: detailRect.width,
        detailHeight: detailRect.height,
        detailBorder: detailStyle.border,
        detailRadius: detailStyle.borderRadius,
        detailPadding: detailStyle.padding,
        buttonOverflow: button.scrollWidth > button.clientWidth,
        markerCenterX: markerRect.left + markerRect.width / 2,
        markerCenterY: markerRect.top + markerRect.height / 2,
        indicatorCenterX: indicatorRect.left + indicatorRect.width / 2,
        indicatorCenterY: indicatorRect.top + indicatorRect.height / 2,
      }
    })
    expect(geometry.pageWidth).toBeLessThanOrEqual(geometry.viewportWidth)
    expect(geometry.minWidth).toBe('1634px')
    expect(geometry.actionWidth).toBeGreaterThanOrEqual(196)
    // 打印便签复用 compact outline，不再沿用旧固定宽度 58px；窄屏查看详情会随列拉伸，
    // 因此仅在桌面端比较二者自然宽度，样式一致性通过高度、内边距、描边和圆角核对。
    if (width > 640) {
      expect(
        Math.abs(geometry.buttonWidth - geometry.detailWidth),
        `打印便签宽度 ${geometry.buttonWidth} 应与查看详情宽度 ${geometry.detailWidth} 一致`,
      ).toBeLessThanOrEqual(0.5)
    }
    expect(geometry.buttonHeight).toBe(32)
    expect(geometry.buttonHeight).toBe(geometry.detailHeight)
    expect(geometry.padding).toBe(geometry.detailPadding)
    expect(geometry.border).toBe(geometry.detailBorder)
    expect(geometry.radius).toBe(geometry.detailRadius)
    expect(geometry.buttonOverflow).toBe(false)
    expect(Math.abs(geometry.markerCenterX - geometry.indicatorCenterX)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(geometry.markerCenterY - geometry.indicatorCenterY)).toBeLessThanOrEqual(0.5)
  }

  // 失败响应不得写入会话打印状态，也不改变原有错误提示/重试行为。
  await page.setViewportSize({ width: 1440, height: 900 })
  const failedLabelPath = `**/api/ozon/stores/${account.id}/orders/labels*`
  let labelAttempt = 0
  await page.route(failedLabelPath, (route) => {
    labelAttempt += 1
    if (labelAttempt === 1) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'service_unavailable' }) })
    return route.fulfill({ status: 200, contentType: 'application/pdf', headers: { 'content-disposition': 'attachment; filename="mock-label.pdf"' }, body: '%PDF-mocked-label' })
  })
  await rowPrint.click()
  const errorPreview = page.getByRole('dialog', { name: '物流便签预览' })
  await expect(errorPreview.getByRole('alert')).toContainText('服务暂时不可用')
  // item 312：预览弹窗与批量打印弹窗共用同一几何与告警样式，失败只在弹窗内提示一次。
  const errorPreviewGeometry = await errorPreview.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    const alert = element.querySelector<HTMLElement>('[data-slot="alert"]')
    const style = getComputedStyle(element)
    return {
      width: Math.round(rect.width),
      radius: style.borderRadius,
      centerOffset: Math.round(rect.left + rect.width / 2 - window.innerWidth / 2) || 0,
      alertIcon: Boolean(alert?.querySelector('svg')),
      alertWidth: alert ? Math.round(alert.getBoundingClientRect().width) : 0,
      closeLabel: element.querySelector('[aria-label="关闭物流便签预览"]') ? '关闭物流便签预览' : '',
    }
  })
  expect(errorPreviewGeometry.width).toBeLessThanOrEqual(720)
  expect(errorPreviewGeometry.width).toBeGreaterThan(600)
  expect(errorPreviewGeometry.radius).toBe('14px')
  expect(errorPreviewGeometry.centerOffset).toBe(0)
  expect(errorPreviewGeometry.alertIcon).toBe(true)
  expect(errorPreviewGeometry.alertWidth).toBeGreaterThan(600)
  expect(errorPreviewGeometry.closeLabel).toBe('关闭物流便签预览')
  // 单张打印失败不再重复弹出 toast，错误只保留在弹窗内。
  await expect(page.getByText('无法打印便签')).toHaveCount(0)
  await errorPreview.getByRole('button', { name: '重试' }).click()
  await expect(errorPreview.locator('iframe')).toHaveAttribute('src', /^blob:/)
  await errorPreview.locator('iframe').evaluate((element) => {
    const frame = element as HTMLIFrameElement
    if (frame.contentWindow) frame.contentWindow.print = () => { (window.top as Window & { __ozonPrintClicked?: boolean }).__ozonPrintClicked = true }
  })
  await errorPreview.getByRole('button', { name: '打印', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as Window & { __ozonPrintClicked?: boolean }).__ozonPrintClicked)).toBe(true)
  const pdfDownloadPromise = page.waitForEvent('download')
  await errorPreview.getByRole('button', { name: '下载 PDF' }).click()
  expect((await pdfDownloadPromise).suggestedFilename()).toBe('mock-label.pdf')
  await errorPreview.getByRole('button', { name: '新标签页打开' }).click()
  const mockedBlobUrl = await errorPreview.locator('iframe').getAttribute('src')
  await errorPreview.getByRole('button', { name: '关闭', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as Window & { __revokedOzonPdfUrls?: string[] }).__revokedOzonPdfUrls ?? [])).toContain(mockedBlobUrl)
  await expect(rowPrintAction).toHaveAttribute('data-state', 'printed')
  await page.unroute(failedLabelPath)

  await page.setViewportSize({ width: 1440, height: 900 })
  await rowPrint.evaluate((element) => {
    const button = element as HTMLButtonElement
    button.click()
    button.click()
  })
  const previewDialog = page.getByRole('dialog', { name: '物流便签预览' })
  await expect(previewDialog.locator('iframe')).toHaveAttribute('src', /^blob:/)
  await previewDialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(rowPrintAction).toHaveAttribute('data-state', 'printed')
  await expect(rowPrint).toHaveText('打印便签')
  expect(await ozonStubRequestCount(page, clientId, '/v3/posting/fbs/package-label/create')).toBe(1)
  expect(await ozonStubRequestCount(page, clientId, '/v2/posting/fbs/package-label/get')).toBe(1)

  // sessionStorage 保留当前标签页已成功生成的状态，重新载入后行内与详情抽屉保持同步。
  await page.reload()
  await openOzonOrders(page)
  await selectStore(page, account.accountName)
  await page.getByRole('tab', { name: /待发运/ }).click()
  await page.getByRole('textbox', { name: '搜索订单' }).fill('SYNTH-LABEL-BATCH-001')
  const restoredRow = page.getByRole('button', { name: '查看订单 SYNTH-LABEL-BATCH-001 详情', exact: true }).locator('xpath=ancestor::tr')
  await expect(restoredRow.locator('.ozon-label-print-action')).toHaveAttribute('data-state', 'printed')
  const restoredPrint = restoredRow.getByRole('button', { name: '打印便签', exact: true })
  for (const width of [1920, 1440, 1280, 375]) {
    await page.setViewportSize({ width, height: 900 })
    const geometry = await restoredPrint.evaluate((button) => {
      const indicator = button.parentElement!.querySelector<HTMLElement>('.ozon-label-print-indicator')!
      const check = indicator.querySelector<SVGElement>('.ozon-label-print-check')!
      const detail = button.closest('.ozon-order-actions-cell')!.querySelector<HTMLButtonElement>('.ozon-order-action-button')!
      const buttonRect = button.getBoundingClientRect()
      const detailRect = detail.getBoundingClientRect()
      const indicatorRect = indicator.getBoundingClientRect()
      const checkRect = check.getBoundingClientRect()
      return {
        pageWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
        buttonWidth: buttonRect.width,
        detailWidth: detailRect.width,
        buttonHeight: buttonRect.height,
        buttonOverflow: button.scrollWidth > button.clientWidth,
        checkCenterX: checkRect.left + checkRect.width / 2,
        checkCenterY: checkRect.top + checkRect.height / 2,
        indicatorCenterX: indicatorRect.left + indicatorRect.width / 2,
        indicatorCenterY: indicatorRect.top + indicatorRect.height / 2,
      }
    })
    expect(geometry.pageWidth).toBeLessThanOrEqual(geometry.viewportWidth)
    // 窄屏查看详情随列拉伸而打印便签保持自然宽度，桌面端二者应等宽。
    if (width > 640) {
      expect(
        Math.abs(geometry.buttonWidth - geometry.detailWidth),
        `恢复状态打印便签宽度 ${geometry.buttonWidth} 应与查看详情宽度 ${geometry.detailWidth} 一致`,
      ).toBeLessThanOrEqual(0.5)
    }
    expect(geometry.buttonHeight).toBe(32)
    expect(geometry.buttonOverflow).toBe(false)
    expect(Math.abs(geometry.checkCenterX - geometry.indicatorCenterX)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(geometry.checkCenterY - geometry.indicatorCenterY)).toBeLessThanOrEqual(0.5)
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await restoredRow.getByRole('button', { name: '查看订单 SYNTH-LABEL-BATCH-001 详情', exact: true }).click()
  await expect(page.locator('.ozon-order-drawer .ozon-label-print-action')).toHaveAttribute('data-state', 'printed')
  await page.locator('.ozon-order-drawer').getByRole('button', { name: '关闭订单详情', exact: true }).click()

  await posting.click()
  const drawer = page.locator('.ozon-order-drawer')
  await expect(drawer).toBeVisible()
  await drawer.getByRole('button', { name: '打印便签', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '物流便签预览' }).locator('iframe')).toHaveAttribute('src', /^blob:/)
  await page.getByRole('dialog', { name: '物流便签预览' }).getByRole('button', { name: '关闭', exact: true }).click()
  await expect(drawer.getByRole('heading', { name: 'SYNTH-LABEL-BATCH-001' })).toBeVisible()
  await expect(drawer).toBeVisible()

  expect(await ozonStubRequestCount(page, clientId, '/v3/posting/fbs/package-label/create')).toBe(2)
  await drawer.getByRole('button', { name: '关闭订单详情', exact: true }).click()

  await search.fill('')
  const currentSearchResponsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return response.request().method() === 'GET'
      && url.pathname === `/api/ozon/stores/${account.id}/orders`
      && url.searchParams.get('q') === 'SYNTH-LABEL-BATCH-021'
  }, { timeout: e2eResponseTimeout })
  await search.fill('SYNTH-LABEL-BATCH-021')
  const currentSearchResponse = await currentSearchResponsePromise
  expect(currentSearchResponse.status()).toBe(200)
  await expect(page.locator('.ozon-orders-pagination-range')).toHaveText('第 1–1 笔，共 1 笔')
  await expect(page.getByRole('button', { name: '查看订单 SYNTH-LABEL-BATCH-021 详情', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '批量打印便签', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '批量打印物流便签' })
  await expect(dialog.getByRole('heading', { name: '批量打印物流便签' })).toBeVisible()
  await expect(dialog).toContainText(`店铺：${account.accountName} · 当前待发运 25 张`)
  await expect(dialog.getByText('单次最多打印 20 张，已为您选中前 20 张；可取消勾选后选择其他货件。')).toBeVisible()
  await expect(dialog.getByText('已选 20 张 / 共 25 张')).toBeVisible()
  await page.setViewportSize({ width: 375, height: 812 })
  const mobileDialogGeometry = await dialog.evaluate((element) => ({
    pageWidth: document.documentElement.scrollWidth,
    viewportWidth: window.innerWidth,
    dialogWidth: element.getBoundingClientRect().width,
    cardListDisplay: getComputedStyle(element.querySelector('.ozon-label-candidates-mobile')!).display,
    tableDisplay: getComputedStyle(element.querySelector('.ozon-label-candidates-table')!).display,
  }))
  expect(mobileDialogGeometry.pageWidth).toBeLessThanOrEqual(mobileDialogGeometry.viewportWidth)
  expect(mobileDialogGeometry.dialogWidth).toBeLessThanOrEqual(359)
  expect(mobileDialogGeometry.cardListDisplay).toBe('grid')
  expect(mobileDialogGeometry.tableDisplay).toBe('none')
  await page.setViewportSize({ width: 1440, height: 900 })
  const choices = dialog.getByRole('checkbox')
  const initialSelection = await choices.evaluateAll((elements) => ({
    total: elements.length,
    selected: elements.filter((element) => element.getAttribute('aria-checked') === 'true').length,
    firstSelected: elements.find((element) => element.getAttribute('aria-checked') === 'true')?.getAttribute('aria-label') ?? '',
    firstUnselected: elements.find((element) => element.getAttribute('aria-checked') === 'false')?.getAttribute('aria-label') ?? '',
  }))
  expect(initialSelection).toMatchObject({ total: 25, selected: 20 })
  expect(initialSelection.firstSelected).toMatch(/^选择货件 SYNTH-LABEL-BATCH-\d{3}$/)
  expect(initialSelection.firstUnselected).toMatch(/^选择货件 SYNTH-LABEL-BATCH-\d{3}$/)
  const selectedPostingNumber = initialSelection.firstSelected.replace('选择货件 ', '')
  const replacementPostingNumber = initialSelection.firstUnselected.replace('选择货件 ', '')
  await dialog.getByRole('checkbox', { name: initialSelection.firstSelected, exact: true }).click()
  await dialog.getByRole('checkbox', { name: initialSelection.firstUnselected, exact: true }).click()
  await expect(dialog.getByText('已选 20 张 / 共 25 张')).toBeVisible()

  const batchRequestPromise = page.waitForRequest((request) => request.method() === 'POST'
    && request.url().includes(`/api/ozon/stores/${account.id}/orders/labels`))
  // 预览弹窗要与批量弹窗同宽、同圆角、水平居中；先记下批量弹窗几何供后面比对。
  const batchDialogGeometry = await dialog.evaluate((element) => ({
    width: Math.round(element.getBoundingClientRect().width),
    radius: getComputedStyle(element).borderRadius,
  }))

  await dialog.getByRole('button', { name: '打印 20 张便签' }).click()
  const batchRequest = await batchRequestPromise
  const body = batchRequest.postDataJSON() as { postingNumbers: string[] }
  expect(body.postingNumbers).toHaveLength(20)
  expect(body.postingNumbers).not.toContain(selectedPostingNumber)
  expect(body.postingNumbers).toContain(replacementPostingNumber)
  const batchPreview = page.getByRole('dialog', { name: '物流便签预览' })
  await expect(batchPreview.locator('iframe')).toHaveAttribute('src', /^blob:/)
  await expect.poll(() => batchPreview.evaluate((element) => Math.round(element.getBoundingClientRect().width))).toBe(batchDialogGeometry.width)
  const batchPreviewGeometry = await batchPreview.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return {
      width: Math.round(rect.width),
      radius: getComputedStyle(element).borderRadius,
      centerOffset: Math.round(rect.left + rect.width / 2 - window.innerWidth / 2),
    }
  })
  expect(Math.abs(batchPreviewGeometry.width - batchDialogGeometry.width)).toBeLessThanOrEqual(1)
  expect(batchPreviewGeometry.radius).toBe(batchDialogGeometry.radius)
  expect(Math.abs(batchPreviewGeometry.centerOffset)).toBe(0)
  await batchPreview.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('tab', { name: /待发运/ })).toHaveAttribute('aria-selected', 'true')
  await expect(search).toHaveValue('SYNTH-LABEL-BATCH-021')
  await expect(page.locator('.ozon-orders-pagination-range')).toHaveText('第 1–1 笔，共 1 笔')
  expect(await ozonStubRequestCount(page, clientId, '/v3/posting/fbs/package-label/create')).toBe(3)
  expect(await ozonStubRequestCount(page, clientId, '/v2/posting/fbs/package-label/get')).toBe(3)

  await page.setViewportSize({ width: 375, height: 812 })
  const tableFrame = page.locator('.ozon-orders-table-frame')
  await tableFrame.evaluate((element) => { element.scrollLeft = element.scrollWidth })
  const mobilePrint = page.getByRole('button', { name: '打印便签', exact: true }).first()
  const downloadPromise = page.waitForEvent('download')
  await mobilePrint.click()
  const mobilePreview = page.getByRole('dialog', { name: '物流便签预览' })
  await expect(mobilePreview.locator('iframe')).toHaveAttribute('src', /^blob:/)
  await mobilePreview.getByRole('button', { name: '下载 PDF' }).click()
  const mobilePreviewGeometry = await mobilePreview.evaluate((element) => ({
    width: Math.round(element.getBoundingClientRect().width),
    radius: getComputedStyle(element).borderRadius,
  }))
  // 移动端与批量弹窗一样是左右各留 16px 的底部弹层，不做拖动定位。
  expect(mobilePreviewGeometry.width).toBeLessThanOrEqual(359)
  expect(mobilePreviewGeometry.radius).toBe('0px')
  const download = await downloadPromise
  expect(download.suggestedFilename()).toMatch(/^[\w-]+\.pdf$/)
  expect(await ozonStubRequestCount(page, clientId, '/v3/posting/fbs/package-label/create')).toBe(4)
  expect(await ozonStubRequestCount(page, clientId, '/v2/posting/fbs/package-label/get')).toBe(4)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test('GWT-102-2 同步周期和每页数量展示明确单位', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-gwt102-2-${suffix}`)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)

  const period = page.getByRole('combobox', { name: '同步周期' })
  await period.click()
  for (const days of [7, 30, 90, 180, 365]) await expect(page.getByRole('option', { name: `${days} 天`, exact: true })).toBeVisible()
  await page.getByRole('option', { name: '7 天', exact: true }).click()
  const syncResponse = waitForApiResponse(page, 'POST', `/api/ozon/stores/${account.id}/orders/sync`)
  await page.getByRole('button', { name: '同步订单' }).click()
  const response = await syncResponse
  expect(response.request().postDataJSON()).toMatchObject({ windowDays: 7 })
  await expect(page.getByRole('heading', { name: /订单同步/ })).toBeVisible({ timeout: e2eResponseTimeout })

  await page.getByRole('combobox', { name: '每页行数' }).click()
  for (const size of [10, 50, 100]) await expect(page.getByRole('option', { name: `${size} 行`, exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
})

test('已送达订单只按所选窗口读取，长窗口分段仍包含范围内货件并省略范围外货件', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  // 每个周期使用独立店铺，避免上一个同步窗口已经保存的历史货件影响本次省略断言。
  const scenarios = [
    { days: 30, expectedAges: [10] },
    { days: 90, expectedAges: [10, 45] },
    { days: 180, expectedAges: [10, 45, 100] },
  ]
  const accounts: Array<{ scenario: typeof scenarios[number]; account: Awaited<ReturnType<typeof createOzonStore>> }> = []
  for (const scenario of scenarios) {
    accounts.push({ scenario, account: await createOzonStore(page, `${suffix}-${scenario.days}`, `synthetic-orders-window-${suffix}-${scenario.days}`) })
  }
  await openOzonOrders(page)

  for (const { scenario, account } of accounts) {
    await selectStore(page, account.accountName)
    const period = page.getByRole('combobox', { name: '同步周期' })
    await period.click()
    await page.getByRole('option', { name: `${scenario.days} 天`, exact: true }).click()
    // 每轮按自己的 runId 等待持久化完成，避免上一轮仍可见的完成提示让本轮读取提前返回。
    const syncResponsePromise = waitForApiResponse(page, 'POST', `/api/ozon/stores/${account.id}/orders/sync`)
    await page.getByRole('button', { name: '同步订单' }).click()
    const syncResponse = await syncResponsePromise
    expect(syncResponse.status()).toBe(202)
    expect(syncResponse.request().postDataJSON()).toMatchObject({ windowDays: scenario.days })
    const syncPayload = await syncResponse.json() as { run: { runId: string } }
    await expect.poll(async () => page.evaluate(async ({ organizationId, runId }) => {
      const result = await fetch(`/api/ozon/order-sync-runs/${runId}?organizationId=${encodeURIComponent(organizationId)}`)
      const body = await result.json() as { run: { status: string } }
      return { httpStatus: result.status, status: body.run.status }
    }, { organizationId: fixture.organizationId, runId: syncPayload.run.runId }), {
      timeout: e2eResponseTimeout,
      intervals: [250, 500, 1_000],
    }).toEqual({ httpStatus: 200, status: 'succeeded' })

    const response = await page.evaluate(async ({ organizationId, storeId }) => {
      const result = await fetch(`/api/ozon/stores/${storeId}/orders?organizationId=${encodeURIComponent(organizationId)}&status=delivered`)
      return { status: result.status, body: await result.json() as { orders: Array<{ postingNumber: string }> } }
    }, { organizationId: fixture.organizationId, storeId: account.id })
    expect(response.status).toBe(200)
    expect(response.body.orders.map((order) => order.postingNumber).sort()).toEqual(scenario.expectedAges.map((age) => `SYNTH-WINDOW-DELIVERED-${age}`).sort())
    expect(response.body.orders.some((order) => order.postingNumber === 'SYNTH-WINDOW-DELIVERED-400')).toBe(false)
  }
})

test('GWT-102-3 桌面和窄屏字段标签均位于控件左侧', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-gwt102-3-${suffix}`)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)

  for (const width of [1440, 1280, 375]) {
    await page.setViewportSize({ width, height: 900 })
    const layout = await page.locator('.ozon-orders-fields').evaluate((root) => ({
      columns: getComputedStyle(root).gridTemplateColumns,
      fields: [...root.querySelectorAll('[data-slot="field"]')].map((field) => {
        const label = field.querySelector('[data-slot="field-label"]')!.getBoundingClientRect()
        const control = field.querySelector('[data-slot="select-trigger"], input')!.getBoundingClientRect()
        const style = getComputedStyle(field)
        return { labelRight: label.right, controlLeft: control.left, fieldRight: field.getBoundingClientRect().right, display: style.display, flexDirection: style.flexDirection, gap: style.gap, gridTemplateColumns: style.gridTemplateColumns, controlMinWidth: getComputedStyle(field.querySelector('[data-slot="select-trigger"], input')!).minWidth }
      }),
    }))
    if (width === 375) expect(layout.columns.trim().split(/\s+/)).toHaveLength(1)
    for (const field of layout.fields) {
      expect(field.labelRight).toBeLessThanOrEqual(field.controlLeft + 1)
      expect(field.controlMinWidth).toBe('0px')
      expect(field.fieldRight).toBeLessThanOrEqual(width + 1)
      if (width > 640) expect(field).toMatchObject({ display: 'flex', flexDirection: 'row', gap: '8px' })
      else expect(field.gridTemplateColumns.startsWith('72px ')).toBe(true)
    }
  }
})

test('GWT-102-4 全部订单置首，默认和清除筛选仍为待备货', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-gwt102-4-${suffix}`)
  await openOzonOrders(page)

  const list = page.getByRole('tablist', { name: '订单状态' })
  await expect(list.getByRole('tab').first()).toContainText('全部订单')
  await expect(list.getByRole('tab', { name: /待备货/ })).toHaveAttribute('aria-selected', 'true')
  await selectStore(page, account.accountName)
  await page.getByRole('tab', { name: /全部订单/ }).click()
  await page.getByRole('button', { name: '清除筛选' }).click()
  await expect(list.getByRole('tab', { name: /待备货/ })).toHaveAttribute('aria-selected', 'true')
})

test('GWT-102-5 状态页签沿用紧凑胶囊样式且不拉伸，分页三栏且原生横向滚动条保留', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-gwt102-5-${suffix}`)
  await openOzonOrders(page)
  await selectStore(page, account.accountName)

  const tabsList = page.getByRole('tablist', { name: '订单状态' })
  await expect(tabsList).toHaveAttribute('data-size', 'compact')
  const tabGeometry = await tabsList.evaluate((element) => ({
    width: element.getBoundingClientRect().width,
    childrenWidth: [...element.querySelectorAll('[data-slot="tabs-tab"]')].reduce((sum, tab) => sum + tab.getBoundingClientRect().width, 0),
    flexWrap: getComputedStyle(element).flexWrap,
  }))
  expect(tabGeometry.width).toBeGreaterThan(0)
  expect(tabGeometry.flexWrap).toBe('nowrap')
  expect(tabGeometry.width).toBeLessThanOrEqual(tabGeometry.childrenWidth + 20)

  const footer = page.locator('.ozon-orders-pagination')
  await expect(page.getByRole('link', { name: '第 1 页' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Notifications' }).getByRole('heading', { name: 'Ozon 店铺已连接', exact: true })).toHaveCount(0, { timeout: 12_000 })
  await expect(page.locator('.ozon-orders-empty')).toBeVisible()
  await expect(page.getByRole('link', { name: '上一页' })).toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByRole('link', { name: '下一页' })).toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByRole('link', { name: '第 1 页' })).toHaveAttribute('aria-disabled', 'true')
  const emptyRows = await page.locator('.ozon-orders-table [data-slot="table-body"] [data-slot="table-row"]').evaluateAll((rows) => rows.map((row) => ({ isOrderRow: row.classList.contains('ozon-order-row'), matchesOrderLastRowRule: row.matches('.ozon-orders-table-frame .ozon-orders-table [data-slot="table-body"] [data-slot="table-row"].ozon-order-row:last-child') })))
  expect(emptyRows.length).toBeGreaterThan(0)
  expect(emptyRows.every((row) => !row.isOrderRow && !row.matchesOrderLastRowRule)).toBe(true)
  for (const [width, height] of [[1440, 1800], [1280, 800]] as const) {
    await page.setViewportSize({ width, height })
    const layout = await footer.evaluate((element) => {
      const box = (selector: string) => {
        const rect = element.querySelector<HTMLElement>(selector)!.getBoundingClientRect()
        const style = getComputedStyle(element.querySelector<HTMLElement>(selector)!)
        return { left: rect.left, right: rect.right, top: rect.top, height: rect.height, centerY: rect.top + rect.height / 2, fontSize: style.fontSize, fontWeight: style.fontWeight, color: style.color, fontVariantNumeric: style.fontVariantNumeric, whiteSpace: style.whiteSpace }
      }
      return {
        columnCount: getComputedStyle(element).gridTemplateColumns.split(' ').length,
        gridTemplateColumns: getComputedStyle(element).gridTemplateColumns,
        footerColor: getComputedStyle(element).color,
        pageSize: box('.ozon-orders-page-size'),
        pageSizeLabel: box('.ozon-orders-page-size > span'),
        select: box('.ozon-orders-page-size [data-slot="select-trigger"]'),
        total: box('.ozon-orders-total-count'),
        controls: box('.ozon-orders-pagination-controls'),
        meta: box('.ozon-orders-meta'),
        range: box('.ozon-orders-pagination-range'),
        end: box('.ozon-orders-pagination-end'),
        endJustify: getComputedStyle(element.querySelector('.ozon-orders-pagination-end')!).justifyContent,
        endTextAlign: getComputedStyle(element.querySelector('.ozon-orders-pagination-end')!).textAlign,
      }
    })
    expect(layout.columnCount).toBe(3)
    expect(layout.gridTemplateColumns.split(' ').slice(0, 1)[0]).not.toBe('0px')
    expect(layout.pageSize.height).toBeLessThanOrEqual(40)
    expect(layout.pageSizeLabel.right).toBeLessThanOrEqual(layout.select.left + 1)
    expect(layout.select.right).toBeLessThanOrEqual(layout.total.left + 1)
    expect(Math.abs(layout.pageSizeLabel.centerY - layout.select.centerY)).toBeLessThanOrEqual(4)
    expect(Math.abs(layout.select.centerY - layout.total.centerY)).toBeLessThanOrEqual(4)
    expect(layout.total).toMatchObject({ fontSize: '12px', fontWeight: '600', fontVariantNumeric: 'tabular-nums' })
    expect(layout.range).toMatchObject({ fontSize: '12px', fontWeight: '600', fontVariantNumeric: 'tabular-nums' })
    expect(layout.meta).toMatchObject({ fontSize: '12px', fontWeight: '400', whiteSpace: 'normal' })
    expect(layout.meta.color).toBe(layout.footerColor)
    expect(['flex-end', 'flow-end']).toContain(layout.endJustify)
    expect(layout.endTextAlign).toBe('right')
    expect(layout.meta.height).toBeLessThanOrEqual(20)
    expect(layout.range.left).toBeGreaterThanOrEqual(layout.meta.right)
    const footerBox = (await footer.boundingBox())!
    const controlsBox = await footer.locator('.ozon-orders-pagination-controls').boundingBox()
    const endBox = await footer.locator('.ozon-orders-pagination-end').boundingBox()
    expect(Math.abs(layout.range.right - endBox!.x - endBox!.width)).toBeLessThanOrEqual(2)
    expect(Math.abs(controlsBox!.x + controlsBox!.width / 2 - (footerBox.x + footerBox.width / 2))).toBeLessThanOrEqual(2)
    await expect(page.locator('.ozon-orders-meta').first()).toHaveText(/^上次同步：.+ · (已同步|部分失败|同步失败|同步中)$/)
    expect(await footer.locator('.ozon-orders-pagination-end').locator(':scope > *').evaluateAll((children) => children.map((child) => child.className))).toEqual(['ozon-orders-meta', 'ozon-orders-meta', 'ozon-orders-pagination-range'])
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    if (width === 1280) {
      await footer.scrollIntoViewIfNeeded()
      await page.screenshot({ path: resolve(process.cwd(), 'test-results/ozon-orders-list-empty-desktop-1280.png') })
    }
  }
  await page.setViewportSize({ width: 900, height: 900 })
  const tabletLayout = await footer.evaluate((element) => ({ columns: getComputedStyle(element).gridTemplateColumns.split(' ').length, rows: getComputedStyle(element).gridTemplateRows.split(' ').length }))
  expect(tabletLayout).toEqual({ columns: 3, rows: 1 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  const tabsScroll = page.locator('.ozon-orders-tabs-scroll')
  const scrollStyle = await tabsScroll.evaluate((element) => ({
    overflowY: getComputedStyle(element).overflowY,
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
    scrollbarWidth: getComputedStyle(element).scrollbarWidth,
    webkitScrollbarDisplay: getComputedStyle(element, '::-webkit-scrollbar').display,
    horizontalOverflow: getComputedStyle(element).overflowX,
    paddingBottom: getComputedStyle(element).paddingBottom,
  }))
  expect(scrollStyle).toMatchObject({ overflowY: 'hidden', scrollbarWidth: 'none', webkitScrollbarDisplay: 'none', horizontalOverflow: 'auto', paddingBottom: '0px' })
  expect(scrollStyle.scrollHeight).toBeLessThanOrEqual(scrollStyle.clientHeight)

  const tabs = tabsList.getByRole('tab')
  for (let index = 0; index < await tabs.count(); index += 1) {
    const tab = tabs.nth(index)
    await expect(tab).toHaveCSS('flex', '0 0 auto')
    const geometry = await tab.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      return { width: rect.width, clientWidth: element.clientWidth, scrollWidth: element.scrollWidth, clientHeight: element.clientHeight, scrollHeight: element.scrollHeight, whiteSpace: style.whiteSpace, overflow: style.overflow, textOverflow: style.textOverflow }
    })
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth)
    expect(geometry.scrollHeight).toBeLessThanOrEqual(geometry.clientHeight)
    expect(geometry.whiteSpace).toBe('nowrap')
    expect(geometry.overflow).toBe('visible')
    expect(geometry.textOverflow).toBe('clip')
  }

  const start = footer.locator('.ozon-orders-pagination-start')
  expect(await start.locator(':scope > *').evaluateAll((children) => children.map((child) => (child as HTMLElement).className))).toEqual(['ozon-orders-page-size', 'ozon-orders-total-count'])
  await expect(start.locator('.ozon-orders-page-size')).toContainText('每页')
  await expect(start.locator('.ozon-orders-page-size')).toContainText('10 行')
  await expect(start.locator('.ozon-orders-total-count')).toHaveText('共 0 笔订单')
  await expect(footer.locator('.ozon-orders-pagination-range')).toHaveText('第 0–0 笔，共 0 笔')

  const previous = footer.getByRole('link', { name: '上一页' })
  const next = footer.getByRole('link', { name: '下一页' })
  await expect(previous).toHaveAttribute('aria-disabled', 'true')
  await expect(next).toHaveAttribute('aria-disabled', 'true')
  for (const button of [previous, next]) {
    await expect(button).toHaveClass(/\[&>span\]:sr-only/)
    await expect(button).toHaveClass(/\[&>svg\]:m-0/)
    const size = await button.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      const label = getComputedStyle(element.querySelector(':scope > span')!)
      return {
        width: rect.width,
        height: rect.height,
        iconMargin: getComputedStyle(element.querySelector('svg')!).margin,
        labelPosition: label.position,
        labelWidth: label.width,
        labelHeight: label.height,
      }
    })
    expect(size.width).toBe(size.height)
    expect(size.iconMargin).toBe('0px')
    expect(size).toMatchObject({ labelPosition: 'absolute', labelWidth: '1px', labelHeight: '1px' })
  }
  expect(await previous.evaluate((element) => element.getAttribute('aria-label'))).toBe('上一页')
  expect(await next.evaluate((element) => element.getAttribute('aria-label'))).toBe('下一页')

  await page.setViewportSize({ width: 375, height: 900 })
  const mobileLayout = await footer.evaluate((element) => ({ columns: getComputedStyle(element).gridTemplateColumns.split(' ').length, rows: getComputedStyle(element).gridTemplateRows.split(' ').length, endDirection: getComputedStyle(element.querySelector('.ozon-orders-pagination-end')!).flexDirection, endAlign: getComputedStyle(element.querySelector('.ozon-orders-pagination-end')!).alignItems, endTextAlign: getComputedStyle(element.querySelector('.ozon-orders-pagination-end')!).textAlign }))
  expect(mobileLayout.columns).toBe(1)
  expect(mobileLayout.rows).toBe(2)
  expect(mobileLayout.endDirection).toBe('column')
  expect(['flex-end', 'flow-end']).toContain(mobileLayout.endAlign)
  expect(mobileLayout.endTextAlign).toBe('right')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  expect(await footer.locator('.ozon-orders-meta').first().evaluate((meta) => meta.compareDocumentPosition(meta.parentElement!.querySelector('.ozon-orders-pagination-range')!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBeTruthy()
  await expect(page.getByRole('link', { name: '第 1 页' })).toBeVisible()
})

test('Item 158 订单冻结列、横向滚动条与在线商品视觉截图证据', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const account = await createOzonStore(page, suffix, `synthetic-orders-gwt92-multistate-${suffix}`)
  await createLinkedOrderSkuFixture(account.id, `item154-${suffix}`)
  const screenshotDirectory = resolve(process.cwd(), 'test-results/item158-ozon-orders-ui')
  await mkdir(screenshotDirectory, { recursive: true })

  await openOzonOrders(page)
  await selectStore(page, account.accountName)
  await syncOrders(page)
  await page.getByRole('tab', { name: /全部订单/ }).click()
  await expect(page.locator('.ozon-order-id-trigger').first()).toBeVisible()
  await expect(page.getByRole('region', { name: 'Notifications' }).getByRole('heading', { name: '订单同步完成', exact: true })).toHaveCount(0, { timeout: 12_000 })
  for (const width of [1920, 1280, 768, 375]) {
    await page.setViewportSize({ width, height: 1080 })
    await page.mouse.move(0, 0)
    await page.screenshot({ path: resolve(screenshotDirectory, `orders-${width}-default.png`), fullPage: true })
    const trigger = page.locator('.ozon-order-id-trigger').first()
    await trigger.hover()
    await page.screenshot({ path: resolve(screenshotDirectory, `orders-${width}-hover.png`), fullPage: true })
  }

  await page.setViewportSize({ width: 1440, height: 1080 })
  const desktopTable = page.locator('.ozon-orders-table-body-scroll [data-slot="table-container"]')
  await desktopTable.evaluate((element) => { element.scrollLeft = 200 })
  await page.screenshot({ path: resolve(screenshotDirectory, 'orders-1440-sticky-scrolled.png'), fullPage: true })
  await page.setViewportSize({ width: 1280, height: 1080 })
  await desktopTable.evaluate((element) => { element.scrollLeft = 200 })
  await page.screenshot({ path: resolve(screenshotDirectory, 'orders-1280-sticky-scrolled.png'), fullPage: true })

  await page.setViewportSize({ width: 375, height: 900 })
  const table = page.locator('.ozon-orders-table-body-scroll [data-slot="table-container"]')
  await expect(page.locator('.ozon-viewport-scrollbar')).toHaveCount(0)
  await page.screenshot({ path: resolve(screenshotDirectory, 'orders-375-default.png'), fullPage: true })
  const before = await table.evaluate((element) => element.scrollLeft)
  const tableEnd = await table.evaluate((element) => { element.scrollLeft = element.scrollWidth; return element.scrollLeft })
  expect(tableEnd).toBeGreaterThan(before)
  await page.screenshot({ path: resolve(screenshotDirectory, 'orders-375-internal-scrollbar-end.png'), fullPage: true })
  const narrowTableEnd = await table.evaluate((element) => {
    const scroller = element.getBoundingClientRect()
    const tableElement = element.querySelector<HTMLElement>('.ozon-orders-table')!
      const headerTable = element.closest<HTMLElement>('.ozon-orders-table-frame')!.querySelector<HTMLElement>('.ozon-orders-table-header')!
      const keyHeader = headerTable.querySelector<HTMLElement>('thead th:nth-child(6)')!.getBoundingClientRect()
      const actionHeader = headerTable.querySelector<HTMLElement>('thead th:nth-child(7)')!.getBoundingClientRect()
    const actionButton = tableElement.querySelector<HTMLElement>('.ozon-order-row td:nth-child(7) button')!.getBoundingClientRect()
    return {
        firstPosition: getComputedStyle(headerTable.querySelector<HTMLElement>('thead .ozon-order-sticky-id')!).position,
        productPosition: getComputedStyle(headerTable.querySelector<HTMLElement>('thead .ozon-order-sticky-product')!).position,
      tableContentWidth: element.scrollWidth,
      keyHeaderVisible: Math.min(keyHeader.right, scroller.right) - Math.max(keyHeader.left, scroller.left) > 1,
      actionHeaderVisible: Math.min(actionHeader.right, scroller.right) - Math.max(actionHeader.left, scroller.left) > 1,
      actionButtonVisible: Math.min(actionButton.right, scroller.right) - Math.max(actionButton.left, scroller.left) > 1,
      paginationInsideFrame: Boolean(element.closest('.ozon-orders-table-frame')?.contains(element.closest('.ozon-orders-table-frame')?.querySelector('.ozon-orders-pagination') ?? null)),
    }
  })
  expect(narrowTableEnd).toMatchObject({ firstPosition: 'static', productPosition: 'static', keyHeaderVisible: true, actionHeaderVisible: true, actionButtonVisible: true, paginationInsideFrame: true })
  expect(narrowTableEnd.tableContentWidth).toBeGreaterThanOrEqual(1634)
  await page.screenshot({ path: resolve(screenshotDirectory, 'orders-375-scrolled-end.png'), fullPage: true })

  await page.setViewportSize({ width: 1440, height: 1080 })
  await openOzonOnlineProducts(page)
  await selectStore(page, account.accountName)
  await expect(page.locator('.ozon-product-name-trigger').first()).toBeVisible({ timeout: e2eResponseTimeout })
  for (const width of [1920, 1440]) {
    await page.setViewportSize({ width, height: 1080 })
    await page.mouse.move(0, 0)
    await page.screenshot({ path: resolve(screenshotDirectory, width === 1920 ? 'online-products-1920-full-page-default.png' : `online-products-${width}-default.png`), fullPage: true })
    const trigger = page.locator('.ozon-product-name-trigger').first()
    await trigger.hover()
    await page.screenshot({ path: resolve(screenshotDirectory, `online-products-${width}-hover.png`), fullPage: true })
  }
  for (const width of [1920, 1280, 768, 375]) {
    await page.setViewportSize({ width, height: 900 })
    const productFrame = page.locator('.ozon-table-frame')
    const productHeader = productFrame.getByTestId('ozon-products-table-sticky-header')
    const productBody = productFrame.getByTestId('ozon-products-table-scroll')
    const headerScroller = productHeader.locator('[data-slot="table-container"]')
    const productScroller = productBody.locator('[data-slot="table-container"]')
    const productPagination = productFrame.locator('.ozon-pagination')
    await expect(productHeader.locator('.ozon-products-table-header')).toHaveCount(1)
    await expect(productBody.locator('.ozon-products-table')).toHaveCount(1)
    await expect(productPagination).toHaveCount(1)
    await expect(page.locator('.ozon-viewport-scrollbar')).toHaveCount(0)
    expect(await productFrame.evaluate((element) => element.lastElementChild === element.querySelector('.ozon-pagination'))).toBe(true)
    expect(await headerScroller.evaluate((element) => getComputedStyle(element).overflowX)).toBe('hidden')
    expect(await productScroller.evaluate((element) => element.scrollWidth > element.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: resolve(screenshotDirectory, 'online-products-' + width + '-embedded-pagination.png'), fullPage: true })
  }
})
