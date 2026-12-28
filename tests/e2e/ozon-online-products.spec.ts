import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { Database } from '../../apps/server/src/db.js'
import { runtimeConfigFromEnvironment } from '../../apps/server/src/config.js'
import { e2eResponseTimeout, waitForApiResponse } from './helpers.js'

type Fixture = {
  admin: { email: string; password: string; userId: string }
  member: { email: string; password: string; userId: string }
  organizationId: string
  memberOrganizationId: string
}

let fixture: Fixture

// 测试值包含合成凭证；失败工件不得保留凭证输入和请求正文。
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

async function expect32pxTarget(locator: Locator) {
  await expect(locator).toHaveCSS('width', '32px')
  await expect(locator).toHaveCSS('height', '32px')
  await expect(locator).toHaveCSS('min-width', '32px')
  await expect(locator).toHaveCSS('min-height', '32px')
}

/** 等页面轮询显示目标终态、列表刷新完成后再操作动态商品行。 */
async function waitForOzonSyncSettled(page: Page, expectedStatus: 'succeeded' | 'partial' = 'partial') {
  if (expectedStatus === 'succeeded') {
    // 成功态用店铺最近同步状态呈现，不会渲染部分成功专用的 .ozon-sync-note。
    await expect(page.locator('.ozon-sync-status')).toContainText('· 完成', { timeout: e2eResponseTimeout })
  } else {
    await expect(page.locator('.ozon-sync-note')).toContainText('基础商品清单与 SKU 关联已完成', { timeout: e2eResponseTimeout })
    await expect(page.locator('.ozon-sync-status')).toContainText('· 部分完成', { timeout: e2eResponseTimeout })
  }
  await expect(page.locator('.ozon-sync-progress')).toHaveCount(0, { timeout: e2eResponseTimeout })
  await expect(page.locator('.ozon-table-frame')).toHaveAttribute('aria-busy', 'false', { timeout: e2eResponseTimeout })
}

/** 通过连续两帧验证目标仍挂载且几何稳定，给 Base UI 的原生 hover effect 留出挂载时序。 */
async function expectStableVisibleTarget(locator: Locator) {
  let lastBreakdown = { connected: false, rects: false, inViewport: false, stableRect: false }
  try {
    await expect.poll(async () => {
      try {
        lastBreakdown = await locator.evaluate(async (element) => {
          const rectSnapshot = () => {
            const rect = element.getBoundingClientRect()
            return [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)]
          }
          const connectedBefore = element.isConnected
          const rectsBefore = element.getClientRects().length > 0
          if (!connectedBefore || !rectsBefore) return { connected: connectedBefore, rects: rectsBefore, inViewport: false, stableRect: false }
          const before = rectSnapshot()
          await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
          const connected = element.isConnected
          const rects = element.getClientRects().length > 0
          if (!connected || !rects) return { connected, rects, inViewport: false, stableRect: false }
          const rect = element.getBoundingClientRect()
          const after = rectSnapshot()
          return {
            connected,
            rects,
            inViewport: rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight,
            stableRect: before.every((value, index) => value === after[index]),
          }
        })
        return Object.values(lastBreakdown).every(Boolean)
      } catch {
        lastBreakdown = { connected: false, rects: false, inViewport: false, stableRect: false }
        return false
      }
    }, { timeout: e2eResponseTimeout, intervals: [50, 100, 200] }).toBe(true)
  } catch (error) {
    // 仅失败时记录几何谓词的布尔拆解，不采集文案、请求或凭证信息。
    console.log(`[ozon-stable-target]${JSON.stringify(lastBreakdown)}`)
    throw error
  }
}

/** 校验映射按钮沿用 COSS outline 主题令牌和 32px compact 尺寸，不固定任何颜色值。 */
async function expectCossOutlineMappingButton(page: Page, locator: Locator) {
  const className = await locator.getAttribute('class') ?? ''
  for (const token of ['border-input', 'bg-popover', 'text-foreground', 'dark:bg-input/32', 'hover:bg-accent/50', 'focus-visible:ring-ring']) {
    expect(className.split(/\s+/)).toContain(token)
  }
  await expect.poll(() => locator.evaluate((element) => element.getBoundingClientRect().height)).toBe(32)

  const root = page.locator('html')
  const hadDarkTheme = await root.evaluate((element) => element.classList.contains('dark'))
  try {
    for (const darkTheme of [false, true]) {
      await root.evaluate((element, isDark) => element.classList.toggle('dark', isDark), darkTheme)
      const semanticStyles = await locator.evaluate((button) => {
        const reference = document.createElement('span')
        reference.style.cssText = 'position: absolute; visibility: hidden; border: 1px solid var(--input); color: var(--foreground); background-color: var(--popover);'
        document.body.append(reference)
        const inputOpacityReference = document.createElement('span')
        inputOpacityReference.style.cssText = 'position: absolute; visibility: hidden; background-color: color-mix(in oklab, var(--input) 32%, transparent);'
        document.body.append(inputOpacityReference)
        const buttonStyle = getComputedStyle(button)
        const referenceStyle = getComputedStyle(reference)
        const inputOpacityStyle = getComputedStyle(inputOpacityReference)
        const styles = {
          buttonBorder: buttonStyle.borderColor,
          inputTokenBorder: referenceStyle.borderColor,
          buttonText: buttonStyle.color,
          foregroundTokenText: referenceStyle.color,
          buttonBackground: buttonStyle.backgroundColor,
          popoverTokenBackground: referenceStyle.backgroundColor,
          inputOpacityBackground: inputOpacityStyle.backgroundColor,
        }
        reference.remove()
        inputOpacityReference.remove()
        return styles
      })
      expect(semanticStyles.buttonBorder).toBe(semanticStyles.inputTokenBorder)
      expect(semanticStyles.buttonText).toBe(semanticStyles.foregroundTokenText)
      if (darkTheme) expect(semanticStyles.buttonBackground).toBe(semanticStyles.inputOpacityBackground)
      else expect(semanticStyles.buttonBackground).toBe(semanticStyles.popoverTokenBackground)
    }
  } finally {
    await root.evaluate((element, isDark) => element.classList.toggle('dark', isDark), hadDarkTheme)
  }
}

/** 使用键盘 Tab 实际聚焦映射按钮，并检查浏览器计算出的 focus-visible ring。 */
async function expectKeyboardFocusRing(page: Page, locator: Locator) {
  await locator.focus()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(locator).toBeFocused()

  const focusStyles = await locator.evaluate((button) => {
    const style = getComputedStyle(button)
    return {
      focusVisible: button.matches(':focus-visible'),
      boxShadow: style.boxShadow,
      ringShadow: style.getPropertyValue('--tw-ring-shadow').trim(),
    }
  })
  expect(focusStyles.focusVisible).toBe(true)
  expect(focusStyles.ringShadow).toContain('2px')
  expect(focusStyles.boxShadow).not.toBe('none')
}

async function openChannels(page: Page) {
  const navigation = page.getByRole('navigation', { name: '主菜单' })
  const group = navigation.getByRole('button', { name: '主数据管理', exact: true })
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await navigation.getByRole('link', { name: '店铺主数据', exact: true }).click()
}

async function openOzonProducts(page: Page) {
  const navigation = page.getByRole('navigation', { name: '主菜单' })
  const group = navigation.getByRole('button', { name: 'OZON', exact: true })
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await navigation.getByRole('link', { name: '在线商品', exact: true }).click()
  await expect(page.getByRole('button', { name: '同步商品' })).toBeVisible({ timeout: e2eResponseTimeout })
}

async function selectOzonStore(page: Page, accountName: string) {
  await page.getByRole('combobox', { name: '门店' }).click()
  await page.getByRole('option', { name: accountName, exact: true }).click()
}

async function selectAllOzonStatuses(page: Page, storeId: string) {
  // 全部状态通过省略 status 查询参数请求，等待响应后再断言非在售商品。
  const responsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return response.request().method() === 'GET'
      && url.pathname.endsWith(`/stores/${storeId}/products`)
      && !url.searchParams.has('status')
  }, { timeout: e2eResponseTimeout })
  const statusFilter = page.getByRole('combobox', { name: '商品状态' })
  const allStatuses = page.getByRole('option', { name: '全部状态', exact: true })
  // Base UI 关闭动画结束后才卸载 popup；避免上一次刚选择完就反向关闭菜单。
  await expect(allStatuses).toBeHidden()
  await statusFilter.focus()
  await statusFilter.press('ArrowDown')
  await expect(statusFilter).toHaveAttribute('aria-expanded', 'true')
  await expect(allStatuses).toBeVisible()
  // 让目标选项获得焦点后用 Enter 激活，避免把按键发送给失焦的触发器或页面。
  await allStatuses.focus()
  await expect(allStatuses).toBeFocused()
  await allStatuses.press('Enter')
  await expect(statusFilter).toHaveText('全部状态')
  expect((await responsePromise).status()).toBe(200)
}

async function expectSyncRun(page: Page, organizationId: string, runId: string, expected: { status: string; pageCount?: number; itemCount?: number; errorCategory?: string }) {
  await expect.poll(async () => page.evaluate(async ({ organizationId, runId }) => {
    const response = await fetch(`/api/ozon/sync-runs/${runId}?organizationId=${encodeURIComponent(organizationId)}`)
    return { status: response.status, body: await response.json() as { run?: { status: string; pageCount: number; itemCount: number; errorCategory: string | null } } }
  }, { organizationId, runId }).then((snapshot) => {
    expect(snapshot.status).toBe(200)
    return snapshot.body.run
  }), { timeout: e2eResponseTimeout, intervals: [250, 500, 1_000] }).toMatchObject(expected)
}

async function ozonStubRequestCount(clientId: string, path: string) {
  const query = new URLSearchParams({ clientId, path })
  const response = await fetch(`http://127.0.0.1:8791/__requests?${query}`)
  expect(response.status).toBe(200)
  return (await response.json() as { count: number }).count
}

function waitForMappingResponse(page: Page, storeId: string) {
  const pathPrefix = `/api/ozon/stores/${storeId}/products/`
  return page.waitForResponse((response) => {
    const pathname = new URL(response.url()).pathname
    return response.request().method() === 'PUT' && pathname.startsWith(pathPrefix) && pathname.endsWith('/mapping')
  }, { timeout: e2eResponseTimeout })
}

async function createOzonStore(page: Page, suffix: string, clientId = `synthetic-products-client-${suffix}`) {
  await openChannels(page)
  await page.getByRole('button', { name: '新增店铺', exact: true }).click()
  await page.getByLabel('店铺显示名称').fill(`商品同步店铺 ${suffix}`)
  await page.getByLabel('Client ID').fill(clientId)
  await page.getByLabel('API Key').fill(`synthetic-products-key-${suffix}`)
  const response = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/channel-accounts/ozon`)
  await page.getByRole('button', { name: '验证并连接' }).click()
  const result = await response
  expect(result.status()).toBe(201)
  return (await result.json()) as { account: { id: string; accountName: string } }
}

async function createSkuFixture(
  suffix: string,
  organizationId = fixture.organizationId,
  actorId = fixture.admin.userId,
  productStatus: 'active' | 'archived' = 'active',
) {
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    return await database.transaction(async (client) => {
      const product = await client.query<{ id: string }>(
        `insert into sellyond.products
           (organization_id, product_code, name, name_zh, status, last_actor_id, last_actor_type)
         values ($1, $2, $3, $3, $4, $5, 'user') returning id`,
        [organizationId, `OZTEST-${suffix}`, `合成 Ozon 测试商品 ${suffix}`, productStatus, actorId],
      )
      const productId = product.rows[0]!.id
      const sku = await client.query<{ id: string; sku_code: string }>(
        `insert into sellyond.skus
           (organization_id, product_id, sku_code, last_actor_id, last_actor_type)
         values ($1, $2, $3, $4, 'user') returning id, sku_code`,
        [organizationId, productId, `OZTEST-${suffix}-SKU01`, actorId],
      )
      return sku.rows[0]!
    })
  } finally {
    await database.close()
  }
}

test('组织成员同步 Ozon 商品并保留单 SKU 关联与组织隔离', async ({ page, browser }) => {
  // 该真实链路包含多店分页、映射、第二组织拒绝和 DB 持久化；不缩短被测流程，仅放宽总预算。
  test.setTimeout(300_000)
  const suffix = randomBytes(6).toString('hex')
  const sku = await createSkuFixture(suffix)
  const replacementSku = await createSkuFixture(`${suffix}-second`)
  const archivedProductSku = await createSkuFixture(`${suffix}-archived-parent`, fixture.organizationId, fixture.admin.userId, 'archived')
  const foreignSku = await createSkuFixture(`${suffix}-foreign`, fixture.memberOrganizationId, fixture.member.userId)
  await login(page, fixture.admin)
  const progressClientId = `synthetic-products-progress-${suffix}`
  const store = await createOzonStore(page, suffix, progressClientId)
  await openOzonProducts(page)
  await selectOzonStore(page, store.account.accountName)
  // 新店默认只展示在售商品；本测试后续读取归档记录前显式切换为全部状态。
  await expect(page.getByRole('combobox', { name: '商品状态' })).toHaveText('在售')

  const syncResponsePromise = page.waitForResponse((response) =>
    response.request().method() === 'POST' && response.url().includes(`/api/ozon/stores/${store.account.id}/sync?`),
  { timeout: e2eResponseTimeout })
  await page.getByRole('button', { name: '同步商品' }).click()
  const syncResponse = await syncResponsePromise
  expect(syncResponse.status()).toBe(200)
  const syncPayload = await syncResponse.json() as { run: { id: string; status: string; pageCount: number; itemCount: number } }
  const syncProgress = page.locator('.ozon-pagination-end > .ozon-sync-status + .ozon-sync-progress[role="status"]')
  await expect(syncProgress).toHaveText(/商品同步进行中：已处理 \d+ 页、\d+ 条商品。/)
  await expect(page.locator('.ozon-toolbar ~ .ozon-sync-progress')).toHaveCount(0)
  await expectSyncRun(page, fixture.organizationId, syncPayload.run.id, { status: 'succeeded', pageCount: 4, itemCount: 6 })
  await waitForOzonSyncSettled(page, 'succeeded')
  const firstProductRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-1' })
  const secondProductRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-2' })
  await expect(firstProductRow).toHaveCount(1)
  await expect(secondProductRow).toHaveCount(1)
  // 服务端 run 状态先完成；等待两条商品行后再测普通行。合成商品没有 source_created_at，SQL 用随机 Listing UUID 打破并列，故不能假设指定货号不是末行。
  await expect(firstProductRow).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(secondProductRow).toBeVisible({ timeout: e2eResponseTimeout })
  const firstRenderedProductRow = page.locator('.ozon-products-table tbody tr').first()
  const firstRenderedProductRowGeometry = await firstRenderedProductRow.evaluate((row) => ({
    height: row.getBoundingClientRect().height,
    isLast: row === row.parentElement?.lastElementChild,
  }))
  expect(firstRenderedProductRowGeometry.isLast).toBe(false)
  expect(firstRenderedProductRowGeometry.height).toBeGreaterThanOrEqual(87)
  expect(firstRenderedProductRowGeometry.height).toBeLessThanOrEqual(89)
  await expect(firstRenderedProductRow).toHaveClass(/ozon-product-row/)
  const visualContract = await page.evaluate(() => {
    const table = document.querySelector<HTMLElement>('.ozon-products-table-body-scroll .ozon-products-table')!
    const headers = [...document.querySelectorAll<HTMLElement>('.ozon-products-table-header thead th')]
    const row = table.querySelector<HTMLElement>('.ozon-product-row')!
    const nameTrigger = row.querySelector<HTMLElement>('.ozon-product-name-trigger')!
    const imageFrame = row.querySelector<HTMLElement>('.ozon-image-button, .ozon-image-placeholder')!
    const nonStickyCell = row.querySelector<HTMLElement>('td:nth-child(4)')!
    return {
      headers: headers.map((header) => ({ fontSize: getComputedStyle(header).fontSize, fontWeight: getComputedStyle(header).fontWeight, verticalAlign: getComputedStyle(header).verticalAlign, width: header.clientWidth, scrollWidth: header.scrollWidth, background: getComputedStyle(header).backgroundColor })),
      cells: [...row.querySelectorAll<HTMLElement>('td')].map((cell) => ({ verticalAlign: getComputedStyle(cell).verticalAlign, fontSize: getComputedStyle(cell).fontSize })),
      trigger: { underlineOffset: getComputedStyle(nameTrigger).textUnderlineOffset, decoration: getComputedStyle(nameTrigger).textDecorationLine },
      image: { width: imageFrame.getBoundingClientRect().width, height: imageFrame.getBoundingClientRect().height, borderWidth: getComputedStyle(imageFrame).borderTopWidth, aspectRatio: imageFrame.getBoundingClientRect().width / imageFrame.getBoundingClientRect().height, gap: Number.parseFloat(getComputedStyle(row.querySelector<HTMLElement>('.ozon-product-name-cell')!).gap) },
      nonStickyBackground: getComputedStyle(nonStickyCell).backgroundColor,
      lastRowBorder: getComputedStyle(table.querySelector<HTMLElement>('.ozon-product-row:last-child td')!).borderBottomWidth,
    }
  })
  expect(visualContract.headers).toHaveLength(12)
  for (const header of visualContract.headers) {
    expect(header).toMatchObject({ fontSize: '12px', fontWeight: '500', verticalAlign: 'middle' })
    expect(header.scrollWidth).toBeLessThanOrEqual(header.width)
  }
  expect(visualContract.cells.every((cell) => cell.verticalAlign === 'middle' && cell.fontSize === '13px')).toBe(true)
  expect(visualContract.trigger).toMatchObject({ underlineOffset: 'auto', decoration: 'none' })
  expect(visualContract.image).toMatchObject({ width: 48, height: 64, borderWidth: '1px', aspectRatio: 0.75, gap: 8 })
  expect(visualContract.lastRowBorder).toBe('1px')
  expect(visualContract.nonStickyBackground).toBe('rgba(0, 0, 0, 0)')
  await expect(page.getByText(/已完成 \d+ 页、\d+ 条商品同步/)).toBeHidden({ timeout: 15_000 })
  await firstRenderedProductRow.hover()
  const hoverColors = await page.evaluate(() => {
    const row = document.querySelector<HTMLElement>('.ozon-product-row')!
    return ['td:nth-child(1)', 'td:nth-child(4)'].map((selector) => getComputedStyle(row.querySelector<HTMLElement>(selector)!).backgroundColor)
  })
  expect(hoverColors[0]).toBe(hoverColors[1])
  await page.mouse.move(0, 0)
  for (const width of [1920, 1440, 1280, 375]) {
    await page.setViewportSize({ width, height: 900 })
    if (width === 375) {
      const frameTopGeometry = await page.evaluate(() => {
        const frame = document.querySelector<HTMLElement>('.ozon-table-frame')!
        const header = frame.querySelector<HTMLElement>('thead th')!
        const pagination = frame.querySelector<HTMLElement>('.ozon-pagination')!
        const frameStyle = getComputedStyle(frame)
        return {
          paddingTop: frameStyle.paddingTop,
          headerOffsetFromFrameTop: header.getBoundingClientRect().top - frame.getBoundingClientRect().top - Number.parseFloat(frameStyle.borderTopWidth),
          paginationInsideFrame: frame.contains(pagination),
          outerScrollbarCount: document.querySelectorAll('.ozon-viewport-scrollbar').length,
        }
      })
      expect(frameTopGeometry.paddingTop).toBe('0px')
      expect(Math.abs(frameTopGeometry.headerOffsetFromFrameTop)).toBeLessThanOrEqual(1)
      expect(frameTopGeometry.paginationInsideFrame).toBe(true)
      expect(frameTopGeometry.outerScrollbarCount).toBe(0)
    }
    await page.screenshot({ path: resolve(process.cwd(), `test-results/ozon-online-products-list-${width}.png`), fullPage: true })
    if (width === 1440 || width === 375) {
      const root = page.locator('html')
      const hadDarkTheme = await root.evaluate((element) => element.classList.contains('dark'))
      for (const darkTheme of [false, true]) {
        await root.evaluate((element, isDark) => element.classList.toggle('dark', isDark), darkTheme)
        await page.evaluate(() => new Promise<void>((resolvePromise) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolvePromise()))
        }))
        await page.screenshot({
          path: resolve(process.cwd(), `test-results/ozon-online-products-synthetic-stub-${width}-${darkTheme ? 'dark' : 'light'}.png`),
          fullPage: true,
        })
      }
      await root.evaluate((element, isDark) => element.classList.toggle('dark', isDark), hadDarkTheme)
    }
  }
  await page.setViewportSize({ width: 1920, height: 1080 })
  await expect(firstProductRow).toBeVisible()
  await expectStableVisibleTarget(firstProductRow)
  const targetProductRowGeometry = await firstProductRow.evaluate((row) => ({
    width: row.getBoundingClientRect().width,
    height: row.getBoundingClientRect().height,
    isLast: row === row.parentElement?.lastElementChild,
  }))
  // 通过稳定的 offerId 定位目标行，并按其实际尾行位置校验边框高度。
  expect(targetProductRowGeometry.width).toBeGreaterThan(0)
  expect(targetProductRowGeometry.height).toBeGreaterThan(0)
  expect(targetProductRowGeometry.height).toBeGreaterThanOrEqual(87)
  expect(targetProductRowGeometry.height).toBeLessThanOrEqual(89)
  await expect(firstProductRow.getByTestId('ozon-price-marketing-seller-price').locator('.ozon-metric-value')).toHaveText('0.00 CNY')
  await expect(firstProductRow.getByTestId('ozon-price-min-price').locator('.ozon-metric-value')).toHaveText('0.00 CNY')
  await expect(firstProductRow.getByTestId('ozon-price-product-price').locator('.ozon-metric-value')).toHaveText('0.00 CNY')
  await expect(firstProductRow.locator('td').nth(5).locator('.ozon-metric-cell > span')).toHaveText('10')
  await expect(firstProductRow.locator('.ozon-metric-warning-trigger')).toHaveCount(0)
  for (const metricColumn of [6, 7, 8]) {
    const value = firstProductRow.locator('td').nth(metricColumn).locator('.ozon-metric-cell')
    await expect(value).toHaveText('—')
    await expect(value.locator('small')).toHaveCount(0)
    await expect(value.locator('.ozon-metric-warning-trigger')).toHaveCount(0)
  }
  await expect(firstProductRow.locator('td').nth(9).locator('.ozon-metric-cell > span')).toHaveText('0 kg')
  await expect(secondProductRow.getByTestId('ozon-price-marketing-seller-price').locator('.ozon-metric-value')).toHaveText('1,999.99 RUB')
  await expect(secondProductRow.getByTestId('ozon-price-min-price').locator('.ozon-metric-value')).toHaveText('1,500.00 RUB')
  await expect(secondProductRow.getByTestId('ozon-price-product-price').locator('.ozon-metric-value')).toHaveText('1,890.25 RUB')
  await expect(secondProductRow.locator('td').nth(9).locator('.ozon-metric-cell > span')).toHaveText('0.75 kg')
  expect(await ozonStubRequestCount(progressClientId, '/v1/report/products/create')).toBe(0)
  expect(await ozonStubRequestCount(progressClientId, '/v4/product/info/stocks')).toBe(0)
  expect(await ozonStubRequestCount(progressClientId, '/v1/analytics/stocks')).toBe(0)
  const metricDatabase = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const metric = await metricDatabase.query<{
      external_listing_id: string;
      website_price: string; currency_code: string; warehouse_stock: string; content_rating: string;
      review_count: string; volume_weight_value: string; volume_weight_unit: string; metric_source_state: Record<string, { status: string }>;
      warehouse_stock_details: { rfbsStock: { scope: string; value: string; warehouses: Array<{ warehouseId: string; freeStock: string; reserved: string }> }; productPrices: Record<string, { amount: string; currencyCode: string }> }
    }>(
      `select listing.external_listing_id, details.website_price, details.currency_code, details.warehouse_stock,
              details.content_rating, details.review_count, details.volume_weight_value, details.volume_weight_unit,
              details.metric_source_state, details.warehouse_stock_details
       from sellyond.channel_listing_current_details details
       join sellyond.channel_listings listing on listing.organization_id = details.organization_id and listing.id = details.channel_listing_id
       where listing.organization_id = $1 and listing.channel_account_id = $2
         and listing.external_listing_id in ('SYNTH-LIST-1', 'SYNTH-LIST-2')`,
      [fixture.organizationId, store.account.id],
    )
    expect(metric.rows).toHaveLength(2)
    const firstProductMetric = metric.rows.find((row) => row.external_listing_id === 'SYNTH-LIST-1')
    expect(firstProductMetric).toMatchObject({
      website_price: null, currency_code: null, warehouse_stock: null, content_rating: null, review_count: null,
      volume_weight_value: '0.000000', volume_weight_unit: 'kg',
      metric_source_state: { websitePrice: { status: 'paused' }, warehouseStock: { status: 'paused' }, productPrice: { status: 'succeeded' }, marketingSellerPrice: { status: 'succeeded' }, minPrice: { status: 'succeeded' }, rfbsStock: { status: 'succeeded' }, contentRating: { status: 'paused' }, reviewCount: { status: 'paused' } },
      warehouse_stock_details: {
        rfbsStock: { scope: 'rfbs', value: '10', warehouses: [
          { warehouseId: '7201', warehouseName: 'Synthetic rFBS A', freeStock: '6', reserved: '2' },
          { warehouseId: '7202', warehouseName: 'Synthetic rFBS B', freeStock: '4', reserved: '1' },
        ] },
      },
    })
    expect(metric.rows.find((row) => row.external_listing_id === 'SYNTH-LIST-2')).toMatchObject({
      website_price: null, currency_code: null, review_count: null, volume_weight_value: '0.750000',
      warehouse_stock_details: { productPrices: {
        price: { amount: '1890.25', currencyCode: 'RUB' },
        marketingSellerPrice: { amount: '1999.99', currencyCode: 'RUB' },
        minPrice: { amount: '1500', currencyCode: 'RUB' },
      } },
    })
  } finally {
    await metricDatabase.close()
  }

  // ALL pass repeats the same offer_id values; the listing identity key must update existing rows.
  const dedupeDatabase = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const dedupe = await dedupeDatabase.query<{ offer_id: string; listing_count: number; detail_count: number }>(
      `select listing.external_listing_id as offer_id, count(distinct listing.id)::int as listing_count,
              count(distinct details.channel_listing_id)::int as detail_count
       from sellyond.channel_listings listing
       left join sellyond.channel_listing_current_details details
         on details.organization_id = listing.organization_id and details.channel_account_id = listing.channel_account_id
        and details.channel_listing_id = listing.id
       where listing.organization_id = $1 and listing.channel_account_id = $2
         and listing.external_listing_id in ('SYNTH-LIST-1', 'SYNTH-LIST-2')
       group by listing.external_listing_id`,
      [fixture.organizationId, store.account.id],
    )
    expect(dedupe.rows).toHaveLength(2)
    expect(dedupe.rows.every((row) => row.listing_count === 1 && row.detail_count === 1)).toBe(true)
  } finally {
    await dedupeDatabase.close()
  }

  // 用第二次同步验证旧业务值保留、旧失败来源状态清理，且其他指标继续更新。
  const seedHistory = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    await seedHistory.query(
      `update sellyond.channel_listing_current_details details
       set website_price = 0, currency_code = 'RUB', warehouse_stock = 9,
           content_rating = 4.2500, review_count = 77,
           metric_source_state = metric_source_state || '{"websitePrice":{"status":"succeeded","checkedAt":"2026-12-01T00:00:00.000Z","succeededAt":"2026-12-01T00:00:00.000Z"},"warehouseStock":{"status":"succeeded","checkedAt":"2026-12-01T00:00:00.000Z","succeededAt":"2026-12-01T00:00:00.000Z"},"contentRating":{"status":"failed","checkedAt":"2026-12-08T00:00:00.000Z","succeededAt":"2026-12-01T00:00:00.000Z","errorCategory":"legacy_failure","sourceApi":"/v1/product/rating-by-sku","upstreamStatus":503},"reviewCount":{"status":"failed","checkedAt":"2026-12-08T00:00:00.000Z","succeededAt":"2026-12-01T00:00:00.000Z","errorCategory":"legacy_failure","sourceApi":"/v2/review/list","upstreamStatus":503}}'::jsonb
       from sellyond.channel_listings listing
       where listing.organization_id = $1 and listing.channel_account_id = $2
         and listing.id = details.channel_listing_id and listing.external_listing_id = 'SYNTH-LIST-1'`,
      [fixture.organizationId, store.account.id],
    )
  } finally {
    await seedHistory.close()
  }
  const repeatSyncResponsePromise = page.waitForResponse((response) =>
    response.request().method() === 'POST' && response.url().includes(`/api/ozon/stores/${store.account.id}/sync?`),
  { timeout: e2eResponseTimeout })
  await page.getByRole('button', { name: '同步商品' }).click()
  const repeatSyncResponse = await repeatSyncResponsePromise
  expect(repeatSyncResponse.status()).toBe(200)
  const repeatSyncPayload = await repeatSyncResponse.json() as { run: { id: string } }
  await expectSyncRun(page, fixture.organizationId, repeatSyncPayload.run.id, { status: 'succeeded' })
  expect(await ozonStubRequestCount(progressClientId, '/v2/review/list')).toBe(0)
  expect(await ozonStubRequestCount(progressClientId, '/v1/product/rating-by-sku')).toBe(0)
  const pausedMetrics = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const result = await pausedMetrics.query<{
      website_price: string | null; warehouse_stock: string | null; content_rating: string | null; review_count: string | null;
      volume_weight_value: string | null; metric_source_state: Record<string, { status: string; succeededAt?: string | null; errorCategory?: string | null; sourceApi?: string; upstreamStatus?: number | null }>;
    }>(
      `select details.website_price, details.warehouse_stock, details.content_rating, details.review_count,
              details.volume_weight_value, details.metric_source_state
       from sellyond.channel_listing_current_details details
       join sellyond.channel_listings listing on listing.organization_id = details.organization_id and listing.id = details.channel_listing_id
       where listing.organization_id = $1 and listing.channel_account_id = $2 and listing.external_listing_id = 'SYNTH-LIST-1'`,
      [fixture.organizationId, store.account.id],
    )
    expect(result.rows[0]).toMatchObject({
      website_price: '0.000000', warehouse_stock: '9.000000', content_rating: '4.2500', review_count: '77', volume_weight_value: '0.000000',
      metric_source_state: {
        websitePrice: { status: 'paused' }, warehouseStock: { status: 'paused' },
        contentRating: { status: 'paused', succeededAt: '2026-12-01T00:00:00.000Z', errorCategory: null },
        reviewCount: { status: 'paused', succeededAt: '2026-12-01T00:00:00.000Z', errorCategory: null },
      },
    })
    expect(result.rows[0]!.metric_source_state.contentRating.sourceApi).toBeUndefined()
    expect(result.rows[0]!.metric_source_state.contentRating.upstreamStatus).toBeUndefined()
    expect(result.rows[0]!.metric_source_state.reviewCount.sourceApi).toBeUndefined()
    expect(result.rows[0]!.metric_source_state.reviewCount.upstreamStatus).toBeUndefined()
  } finally {
    await pausedMetrics.close()
  }
  await expect(page.locator('.ozon-sync-progress')).toHaveCount(0)
  await expect(page.getByText('SYNTH-LIST-1')).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByText('SYNTH-ARCHIVE')).toHaveCount(0)
  await expect(page.getByText('状态未知')).toHaveCount(0)
  await selectAllOzonStatuses(page, store.account.id)
  await expect(page.getByText('SYNTH-ARCHIVE')).toBeVisible()
  const archivePrice = page.getByRole('row').filter({ hasText: 'SYNTH-ARCHIVE' })
  await expect(archivePrice.getByTestId('ozon-price-marketing-seller-price').locator('.ozon-metric-value')).toHaveText('320.00 CNY')
  await expect(archivePrice.getByTestId('ozon-price-min-price').locator('.ozon-metric-value')).toHaveText('250.00 CNY')
  await expect(archivePrice.getByTestId('ozon-price-product-price').locator('.ozon-metric-value')).toHaveText('333.00 CNY')
  await expect(archivePrice.locator('.ozon-metric-warning-trigger')).toHaveCount(0)
  // 列表接口已将该 Listing 返回在 IN_SALE 集合；即使详情状态字段缺失，归一化仍以清单可见性为准。
  const incompleteDetailRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-2' })
  await expect(incompleteDetailRow.locator('.ozon-sticky-status')).toHaveText('在售')
  await expect(page.getByText('评级', { exact: true })).toBeVisible()

  // 横向滚动与分页都收在表格帧内，页外不再创建固定辅助滚动条。
  const productTableScroller = page.locator('.ozon-products-table-body-scroll [data-slot="table-container"]')
  await expect.poll(() => productTableScroller.evaluate((element) => element.scrollWidth > element.clientWidth + 1)).toBe(true)
  const tableFrameGeometry = await page.evaluate(() => {
    const frame = document.querySelector<HTMLElement>('.ozon-table-frame')!
    const scroller = frame.querySelector<HTMLElement>('.ozon-products-table-body-scroll [data-slot="table-container"]')!
    const rail = frame.querySelector<HTMLElement>('.table-horizontal-scrollbar')
    const thumb = rail?.querySelector<HTMLElement>('.table-horizontal-scrollbar-thumb')
    const pagination = frame.querySelector<HTMLElement>('.ozon-pagination')!
    return { frameContainsPagination: frame.contains(pagination), frameContainsScroller: frame.contains(scroller), scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth, overflowX: getComputedStyle(scroller).overflowX, scrollbarWidth: getComputedStyle(scroller).scrollbarWidth, railPresent: Boolean(rail), railHeight: rail?.getBoundingClientRect().height ?? 0, thumbHeight: thumb?.getBoundingClientRect().height ?? 0, outerScrollbarCount: document.querySelectorAll('.ozon-viewport-scrollbar').length, paginationBottom: pagination.getBoundingClientRect().bottom, frameBottom: frame.getBoundingClientRect().bottom }
  })
  expect(tableFrameGeometry.frameContainsPagination).toBe(true)
  expect(tableFrameGeometry.frameContainsScroller).toBe(true)
  expect(tableFrameGeometry.scrollWidth).toBeGreaterThan(tableFrameGeometry.clientWidth + 1)
  expect(tableFrameGeometry.overflowX).toBe('auto')
  expect(tableFrameGeometry.scrollbarWidth).toBe('none')
  expect(tableFrameGeometry.railPresent).toBe(tableFrameGeometry.scrollWidth > tableFrameGeometry.clientWidth)
  expect(tableFrameGeometry.railHeight).toBeGreaterThanOrEqual(6)
  expect(tableFrameGeometry.railHeight).toBeLessThanOrEqual(10)
  expect(tableFrameGeometry.thumbHeight).toBe(tableFrameGeometry.railHeight)
  expect(tableFrameGeometry.outerScrollbarCount).toBe(0)
  expect(Math.abs(tableFrameGeometry.paginationBottom - tableFrameGeometry.frameBottom)).toBeLessThanOrEqual(1)
  const productScrollOffset = await productTableScroller.evaluate((element) => { element.scrollLeft = 120; return element.scrollLeft })
  expect(productScrollOffset).toBeGreaterThan(0)

  // 固定合成创建时间，覆盖倒序、空值置后以及并列时间使用 Listing ID 稳定排序。
  const sortFixtureDatabase = new Database(runtimeConfigFromEnvironment(process.env))
  const veryLongTitle = '超长商品名称用于验证两行截断和表格行高稳定'.repeat(20)
  try {
    await sortFixtureDatabase.query(
      `update sellyond.channel_listing_current_details details
       set source_created_at = case listing.external_listing_id
         when 'SYNTH-LIST-1' then '2024-01-01T00:00:00Z'::timestamptz
         when 'SYNTH-LIST-2' then '2025-01-01T00:00:00Z'::timestamptz
         when 'SYNTH-ARCHIVE' then '2025-01-01T00:00:00Z'::timestamptz
         else null end
       from sellyond.channel_listings listing
       where listing.organization_id = details.organization_id
         and listing.id = details.channel_listing_id
         and listing.channel_account_id = $1
         and listing.external_listing_id in ('SYNTH-LIST-1', 'SYNTH-LIST-2', 'SYNTH-ARCHIVE', 'SYNTH-LIST-3')`,
      [store.account.id],
    )
    await sortFixtureDatabase.query(
      `update sellyond.channel_listings set title = $2
       where channel_account_id = $1 and external_listing_id = 'SYNTH-LIST-1'`,
      [store.account.id, veryLongTitle],
    )
  } finally {
    await sortFixtureDatabase.close()
  }
  const sortedProducts = await page.evaluate(async ({ organizationId, storeId }) => {
    const response = await fetch(`/api/ozon/stores/${storeId}/products?organizationId=${organizationId}`)
    return { status: response.status, body: await response.json() as { products: { id: string; offerId: string; sourceCreatedAt: string | null }[] } }
  }, { organizationId: fixture.organizationId, storeId: store.account.id })
  expect(sortedProducts.status).toBe(200)
  const sortedRows = sortedProducts.body.products
  const expectedOrder = [...sortedRows].sort((left, right) => {
    if (left.sourceCreatedAt === null && right.sourceCreatedAt !== null) return 1
    if (left.sourceCreatedAt !== null && right.sourceCreatedAt === null) return -1
    const byCreatedAt = (right.sourceCreatedAt ?? '').localeCompare(left.sourceCreatedAt ?? '')
    return byCreatedAt || left.id.localeCompare(right.id)
  })
  expect(sortedRows.map((item) => item.id)).toEqual(expectedOrder.map((item) => item.id))
  expect(sortedRows.at(-1)?.sourceCreatedAt).toBeNull()
  expect(sortedRows[0]?.sourceCreatedAt).toBe('2025-01-01T00:00:00.000Z')

  const statusFilterResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return response.request().method() === 'GET'
      && url.pathname.endsWith(`/stores/${store.account.id}/products`)
      && url.searchParams.get('status') === 'on_sale'
  }, { timeout: e2eResponseTimeout })
  await page.getByRole('combobox', { name: '商品状态' }).click()
  await page.getByRole('option', { name: '在售', exact: true }).click()
  const filteredResponse = await statusFilterResponse
  expect(filteredResponse.status()).toBe(200)
  const filteredPayload = await filteredResponse.json() as { totalCount: number; products: { status: string }[] }
  expect(filteredPayload.totalCount).toBe(3)
  expect(filteredPayload.products.every((item) => item.status === 'on_sale')).toBe(true)
  const longTitleRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-1' })
  const nameLayout = await longTitleRow.locator('.ozon-product-name-trigger-label').evaluate((element) => {
    const style = getComputedStyle(element)
    return { lineClamp: style.webkitLineClamp, lineHeight: Number.parseFloat(style.lineHeight), height: element.getBoundingClientRect().height }
  })
  expect(nameLayout.lineClamp).toBe('2')
  expect(nameLayout.height).toBeLessThanOrEqual(nameLayout.lineHeight * 2 + 1)
  const dateCellStyle = await longTitleRow.locator('.ozon-created-date-cell').evaluate((element) => getComputedStyle(element).whiteSpace)
  expect(dateCellStyle).toBe('normal')
  await expect(longTitleRow.getByRole('button', { name: /Ozon 原始数据/ })).toHaveCount(0)
  await selectAllOzonStatuses(page, store.account.id)

  const sourceListingRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-2' })
  await expect(sourceListingRow.getByRole('button', { name: /Ozon 原始数据/ })).toHaveCount(0)
  const directSource = await page.evaluate(async ({ organizationId, storeId }) => {
    const productsResponse = await fetch(`/api/ozon/stores/${storeId}/products?organizationId=${encodeURIComponent(organizationId)}`)
    const productsPayload = await productsResponse.json() as { products: Array<{ id: string; offerId: string }> }
    const product = productsPayload.products.find((item) => item.offerId === 'SYNTH-LIST-2')
    if (!product) throw new Error('合成商品缺失')
    const response = await fetch(`/api/ozon/stores/${storeId}/products/${encodeURIComponent(product.id)}/source?organizationId=${encodeURIComponent(organizationId)}`)
    return { status: response.status, source: await response.json() as {
    sourceApi: string
    productId: string
    rawStatus: { has_price: boolean; has_stock: boolean; is_archived: boolean; is_autoarchived: boolean }
    rawResponse: unknown
    } }
  }, { organizationId: fixture.organizationId, storeId: store.account.id })
  expect(directSource.status).toBe(200)
  const source = directSource.source
  expect(source.sourceApi).toBe('/v3/product/info/list')
  expect(source.productId).toBe('991002')
  expect(source.rawStatus).toEqual({ has_price: null, has_stock: null, is_archived: null, is_autoarchived: null })
  const sourceText = JSON.stringify(source.rawResponse)
  expect(sourceText).toContain('991002')
  expect(sourceText).not.toContain('synthetic-products-key')
  expect(sourceText).not.toContain('api_key')

  const firstListingRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-1' })
  await firstListingRow.getByRole('button', { name: '关联 SKU' }).click()
  await page.getByLabel('搜索当前组织内的有效 SKU').fill(sku.sku_code)
  const selectedSkuOption = page.locator(`input[name="ozon-linked-sku"][value="${sku.id}"]`)
  await expect(selectedSkuOption).toBeVisible({ timeout: e2eResponseTimeout })
  await selectedSkuOption.check()
  const mappingResponsePromise = waitForMappingResponse(page, store.account.id)
  await page.getByRole('button', { name: '保存关联' }).click()
  expect((await mappingResponsePromise).status()).toBe(200)

  const verifyDatabase = new Database(runtimeConfigFromEnvironment(process.env))
  let mappedListingId = ''
  try {
    const persisted = await verifyDatabase.query<{ listing_id: string; count: number }>(
      `select listing.id as listing_id, count(component.id)::int as count
       from sellyond.channel_listings listing
       join sellyond.listing_components component
         on component.organization_id = listing.organization_id
        and component.channel_listing_id = listing.id and component.valid_to is null
       where listing.organization_id = $1 and listing.channel_account_id = $2
         and listing.external_listing_id = 'SYNTH-LIST-1' and component.sku_id = $3
       group by listing.id`,
      [fixture.organizationId, store.account.id, sku.id],
    )
    expect(persisted.rows).toHaveLength(1)
    expect(persisted.rows[0]!.count).toBe(1)
    mappedListingId = persisted.rows[0]!.listing_id
  } finally {
    await verifyDatabase.close()
  }

  const archivedProductMappingAttempt = await page.evaluate(async ({ organizationId, storeId, listingId, skuId }) => {
    const response = await fetch(`/api/ozon/stores/${storeId}/products/${listingId}/mapping?organizationId=${organizationId}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ skuId }),
    })
    return { status: response.status, body: await response.json() as { error?: string } }
  }, { organizationId: fixture.organizationId, storeId: store.account.id, listingId: mappedListingId, skuId: archivedProductSku.id })
  expect(archivedProductMappingAttempt).toMatchObject({ status: 404, body: { error: 'not_found' } })

  const mappingReplacement = await page.evaluate(async ({ organizationId, storeId, listingId, nextSkuId }) => {
    const response = await fetch(`/api/ozon/stores/${storeId}/products/${listingId}/mapping?organizationId=${organizationId}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ skuId: nextSkuId }),
    })
    return response.status
  }, { organizationId: fixture.organizationId, storeId: store.account.id, listingId: mappedListingId, nextSkuId: replacementSku.id })
  expect(mappingReplacement).toBe(200)
  const foreignSkuAttempt = await page.evaluate(async ({ organizationId, storeId, listingId, nextSkuId }) => {
    const response = await fetch(`/api/ozon/stores/${storeId}/products/${listingId}/mapping?organizationId=${organizationId}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ skuId: nextSkuId }),
    })
    return { status: response.status, body: await response.json() as { error?: string } }
  }, { organizationId: fixture.organizationId, storeId: store.account.id, listingId: mappedListingId, nextSkuId: foreignSku.id })
  expect(foreignSkuAttempt).toMatchObject({ status: 404, body: { error: 'not_found' } })
  const mappingHistory = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const links = await mappingHistory.query<{ sku_id: string; active: boolean }>(
      `select sku_id, (valid_to is null) as active
       from sellyond.listing_components
       where organization_id = $1 and channel_listing_id = $2 order by valid_from`,
      [fixture.organizationId, mappedListingId],
    )
    expect(links.rows.filter((link) => link.active)).toHaveLength(1)
    expect(links.rows.filter((link) => !link.active)).toHaveLength(1)
    expect(links.rows.find((link) => link.active)?.sku_id).toBe(replacementSku.id)
  } finally {
    await mappingHistory.close()
  }

  const memberPage = await browser.newPage()
  try {
    await login(memberPage, fixture.member)
    await openOzonProducts(memberPage)
    await selectOzonStore(memberPage, store.account.accountName)
    await expect(memberPage.getByText('SYNTH-LIST-1')).toBeVisible({ timeout: e2eResponseTimeout })
    const memberPageResponse = await memberPage.evaluate(async ({ organizationId, storeId }) => {
      const response = await fetch(`/api/ozon/stores/${storeId}/products?organizationId=${organizationId}`)
      return { status: response.status, body: await response.json() as { products?: { rating: string | null; title: string | null }[] } }
    }, { organizationId: fixture.organizationId, storeId: store.account.id })
    expect(memberPageResponse.status).toBe(200)
    expect(memberPageResponse.body.products?.some((item) => item.rating === null)).toBe(true)

    await memberPage.getByRole('button', { name: '查看/修改' }).first().click()
    await memberPage.getByLabel('搜索当前组织内的有效 SKU').fill(replacementSku.sku_code)
    const memberSkuOption = memberPage.locator(`input[name="ozon-linked-sku"][value="${replacementSku.id}"]`)
    await expect(memberSkuOption).toBeVisible({ timeout: e2eResponseTimeout })
    await memberSkuOption.check()
    const memberMappingPromise = waitForMappingResponse(memberPage, store.account.id)
    await memberPage.getByRole('button', { name: '保存关联' }).click()
    expect((await memberMappingPromise).status()).toBe(200)
    const memberSyncPromise = memberPage.waitForResponse((response) =>
      response.request().method() === 'POST' && response.url().includes(`/api/ozon/stores/${store.account.id}/sync?`),
    { timeout: e2eResponseTimeout })
    await memberPage.getByRole('button', { name: '同步商品' }).click()
    expect((await memberSyncPromise).status()).toBe(200)

    const foreignListing = await memberPage.evaluate(async ({ organizationId, storeId, listingId }) => {
      const response = await fetch(`/api/ozon/stores/${storeId}/products/${listingId}/mapping?organizationId=${organizationId}`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ skuId: crypto.randomUUID() }),
      })
      return { status: response.status, body: await response.json() as { error?: string } }
    }, { organizationId: fixture.organizationId, storeId: store.account.id, listingId: randomUUID() })
    expect(foreignListing).toMatchObject({ status: 404, body: { error: 'not_found' } })

    const foreignOrganization = await memberPage.evaluate(async ({ organizationId, storeId }) => {
      const response = await fetch(`/api/ozon/stores/${storeId}/products?organizationId=${organizationId}`)
      return response.status
    }, { organizationId: fixture.memberOrganizationId, storeId: store.account.id })
    expect([403, 404]).toContain(foreignOrganization)
  } finally {
    await memberPage.close()
  }

  // 增补合成 Listing 触发第二页，用真实 API 延迟验证分页期间的 loading 层和重复点击保护。
  const paginationDatabase = new Database(runtimeConfigFromEnvironment(process.env))
  const paginationPrefix = `OZTEST-PAGE-${suffix}-`
  try {
    await paginationDatabase.transaction(async (client) => {
      await client.query(
        `insert into sellyond.channel_listings
           (organization_id, channel_account_id, external_product_id, external_listing_id, status, last_actor_id, last_actor_type)
         select $1, $2, (800000 + item_number)::text, $3 || item_number::text, 'active', $4, 'user'
         from generate_series(1, 11) as numbers(item_number)`,
        [fixture.organizationId, store.account.id, paginationPrefix, fixture.admin.userId],
      )
      await client.query(
        `insert into sellyond.channel_listing_current_details
           (organization_id, channel_account_id, channel_listing_id, observed_visibility, normalized_status,
            source_api_version, observed_at, last_actor_id, last_actor_type)
         select listing.organization_id, listing.channel_account_id, listing.id, 'IN_SALE', 'on_sale',
                '/v3/product/info/list', now(), $3, 'user'
         from sellyond.channel_listings listing
         where listing.organization_id = $1 and listing.channel_account_id = $2
           and left(listing.external_listing_id, length($4)) = $4`,
        [fixture.organizationId, store.account.id, fixture.admin.userId, paginationPrefix],
      )
    })
  } finally {
    await paginationDatabase.close()
  }
  await page.reload()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
  await openOzonProducts(page)
  await selectOzonStore(page, store.account.accountName)
  // 重新进入后筛选仍默认为在售；分页总数覆盖全部状态前显式切换筛选。
  const statusFilter = page.getByRole('combobox', { name: '商品状态' })
  await expect(statusFilter).toHaveText('在售')
  await selectAllOzonStatuses(page, store.account.id)
  await expect(page.getByText('共 15 个商品')).toBeVisible({ timeout: e2eResponseTimeout })
  await page.route('**/api/ozon/stores/*/products?*', async (route) => {
    const url = new URL(route.request().url())
    if (url.searchParams.get('cursor') !== '10') { await route.continue(); return }
    const response = await route.fetch()
    await new Promise((resolve) => setTimeout(resolve, 800))
    await route.fulfill({ response })
  })
  const nextPageLink = page.getByRole('link', { name: '下一页' })
  const secondPageResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return url.pathname.endsWith(`/stores/${store.account.id}/products`) && url.searchParams.get('cursor') === '10'
  }, { timeout: e2eResponseTimeout })
  await nextPageLink.click()
  await expect(page.getByTestId('loading-status')).toBeVisible()
  await expect(page.locator('.ozon-table-frame')).toHaveAttribute('aria-busy', 'true')
  await expect(nextPageLink).toHaveAttribute('aria-disabled', 'true')
  expect((await secondPageResponse).status()).toBe(200)
  await expect(page.getByTestId('loading-status')).toBeHidden()
  await expect(page.locator('.ozon-table-frame')).toHaveAttribute('aria-busy', 'false')
  await page.unrouteAll()

  // 第二家合成店铺在第二分页返回 503；第一分页及同步前已有数据都必须保留。
  const failedStore = await createOzonStore(page, `${suffix}-failure`, `synthetic-products-fail-after-page-${suffix}`)
  const seedOldListing = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    await seedOldListing.query(
      `insert into sellyond.channel_listings
         (organization_id, channel_account_id, external_product_id, external_listing_id, seller_sku, status, last_actor_id)
       values ($1, $2, '991099', 'PRESERVE-OLD', '882099', 'active', $3)`,
      [fixture.organizationId, failedStore.account.id, fixture.admin.userId],
    )
  } finally {
    await seedOldListing.close()
  }
  // 第二家店是在已挂载 Ozon 页之后新建的；重载让页面重新读取最新组织店铺列表。
  await page.reload()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
  await openOzonProducts(page)
  await selectOzonStore(page, failedStore.account.accountName)
  await expect(page.getByRole('combobox', { name: '商品状态' })).toHaveText('在售')
  await selectAllOzonStatuses(page, failedStore.account.id)
  const partialSyncPromise = page.waitForResponse((response) =>
    response.request().method() === 'POST' && response.url().includes(`/api/ozon/stores/${failedStore.account.id}/sync?`),
  { timeout: e2eResponseTimeout })
  await page.getByRole('button', { name: '同步商品' }).click()
  const partialSync = await partialSyncPromise
  expect(partialSync.status()).toBe(200)
  const partialPayload = await partialSync.json() as { run: { id: string; status: string; pageCount: number; itemCount: number; errorCategory: string } }
  await expectSyncRun(page, fixture.organizationId, partialPayload.run.id, { status: 'partial', pageCount: 1, itemCount: 2 })
  const preservedDatabase = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const preserved = await preservedDatabase.query<{ external_listing_id: string; seller_sku: string | null; platform_sku: string | null }>(
      `select listing.external_listing_id, listing.seller_sku, platform_sku.identifier_value as platform_sku
       from sellyond.channel_listings listing
       left join sellyond.channel_listing_identifiers platform_sku
         on platform_sku.organization_id = listing.organization_id
        and platform_sku.channel_account_id = listing.channel_account_id
        and platform_sku.channel_listing_id = listing.id
        and platform_sku.identifier_type = 'channel_sku' and platform_sku.valid_to is null
       where listing.organization_id = $1 and listing.channel_account_id = $2
         and listing.external_listing_id in ('PRESERVE-OLD', 'SYNTH-LIST-1', 'SYNTH-LIST-2')
       order by listing.external_listing_id`,
      [fixture.organizationId, failedStore.account.id],
    )
    expect(preserved.rows).toEqual([
      { external_listing_id: 'PRESERVE-OLD', seller_sku: '882099', platform_sku: null },
      { external_listing_id: 'SYNTH-LIST-1', seller_sku: null, platform_sku: '882001' },
      { external_listing_id: 'SYNTH-LIST-2', seller_sku: null, platform_sku: '882002' },
    ])
  } finally {
    await preservedDatabase.close()
  }
  // 等待同步完成后触发的店铺摘要刷新，避免断言落在 loading 占位页中。
  await expect(page.getByRole('button', { name: '同步商品' })).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByText('PRESERVE-OLD')).toBeVisible({ timeout: e2eResponseTimeout })
  const partialRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-1' })
  await expect(partialRow).toContainText('SKU：882001', { timeout: e2eResponseTimeout })

  // 同一 Ozon Listing 在第一次同步时仅出现在归档清单，第二次转到在售清单并满足价格/库存映射条件。
  const transitionStore = await createOzonStore(page, `${suffix}-transition`, `synthetic-products-transition-${suffix}`)
  await page.reload()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
  await openOzonProducts(page)
  await selectOzonStore(page, transitionStore.account.accountName)
  const transitionFirstSync = page.waitForResponse((response) =>
    response.request().method() === 'POST' && response.url().includes(`/api/ozon/stores/${transitionStore.account.id}/sync?`),
  { timeout: e2eResponseTimeout })
  await page.getByRole('button', { name: '同步商品' }).click()
  const transitionFirstResponse = await transitionFirstSync
  expect(transitionFirstResponse.status()).toBe(200)
  const transitionFirstPayload = await transitionFirstResponse.json() as { run: { id: string } }
  await expectSyncRun(page, fixture.organizationId, transitionFirstPayload.run.id, { status: 'succeeded' })
  const transitionDatabase = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const archivedStatus = await transitionDatabase.query<{ normalized_status: string; observed_visibility: string }>(
      `select details.normalized_status, details.observed_visibility
       from sellyond.channel_listing_current_details details
       join sellyond.channel_listings listing
         on listing.organization_id = details.organization_id
        and listing.id = details.channel_listing_id
       where listing.organization_id = $1 and listing.channel_account_id = $2
         and listing.external_listing_id = 'SYNTH-TRANSITION'`,
      [fixture.organizationId, transitionStore.account.id],
    )
    expect(archivedStatus.rows).toEqual([{ normalized_status: 'archived', observed_visibility: 'ALL' }])
  } finally {
    await transitionDatabase.close()
  }
  const transitionSecondSync = page.waitForResponse((response) =>
    response.request().method() === 'POST' && response.url().includes(`/api/ozon/stores/${transitionStore.account.id}/sync?`),
  { timeout: e2eResponseTimeout })
  await page.getByRole('button', { name: '同步商品' }).click()
  const transitionSecondResponse = await transitionSecondSync
  expect(transitionSecondResponse.status()).toBe(200)
  const transitionSecondPayload = await transitionSecondResponse.json() as { run: { id: string } }
  await expectSyncRun(page, fixture.organizationId, transitionSecondPayload.run.id, { status: 'succeeded' })
  const transitionStatusAfterResync = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const activeStatus = await transitionStatusAfterResync.query<{ normalized_status: string; observed_visibility: string }>(
      `select details.normalized_status, details.observed_visibility
       from sellyond.channel_listing_current_details details
       join sellyond.channel_listings listing
         on listing.organization_id = details.organization_id
        and listing.id = details.channel_listing_id
       where listing.organization_id = $1 and listing.channel_account_id = $2
         and listing.external_listing_id = 'SYNTH-TRANSITION'`,
      [fixture.organizationId, transitionStore.account.id],
    )
    expect(activeStatus.rows).toEqual([{ normalized_status: 'on_sale', observed_visibility: 'ALL' }])
  } finally {
    await transitionStatusAfterResync.close()
  }

  const repeatSync = await page.evaluate(async ({ organizationId, storeId }) => {
    const response = await fetch(`/api/ozon/stores/${storeId}/sync?organizationId=${organizationId}`, {
      method: 'POST', headers: { 'Idempotency-Key': 'same-run-key-e2e-contract' },
    })
    return { status: response.status, body: await response.json() as { run?: { id: string; status: string } } }
  }, { organizationId: fixture.organizationId, storeId: store.account.id })
  expect(repeatSync.status).toBe(200)
  await expectSyncRun(page, fixture.organizationId, repeatSync.body.run!.id, { status: 'succeeded' })
  const repeatRequest = await page.evaluate(async ({ organizationId, storeId }) => {
    const response = await fetch(`/api/ozon/stores/${storeId}/sync?organizationId=${organizationId}`, {
      method: 'POST', headers: { 'Idempotency-Key': 'same-run-key-e2e-contract' },
    })
    return await response.json() as { run?: { id: string } }
  }, { organizationId: fixture.organizationId, storeId: store.account.id })
  expect(repeatRequest.run?.id).toBe(repeatSync.body.run?.id)
})

test('同一 Listing 的体积重量会从详情回退并刷新，回退失败保留上次成功值', async ({ page }) => {
  test.setTimeout(300_000)
  const suffix = randomBytes(6).toString('hex')
  await login(page, fixture.admin)
  const readWeight = async (storeId: string) => {
    const database = new Database(runtimeConfigFromEnvironment(process.env))
    try {
      const result = await database.query<{ volume_weight_value: string | null; metric_source_state: Record<string, { status: string; succeededAt: string | null }> }>(
        `select details.volume_weight_value, details.metric_source_state
         from sellyond.channel_listing_current_details details
         join sellyond.channel_listings listing on listing.organization_id = details.organization_id and listing.id = details.channel_listing_id
         where listing.organization_id = $1 and listing.channel_account_id = $2 and listing.external_listing_id = 'SYNTH-LIST-1'`,
        [fixture.organizationId, storeId],
      )
      return result.rows[0]
    } finally {
      await database.close()
    }
  }
  const createAndSync = async (clientId: string, storeSuffix: string) => {
    const store = await createOzonStore(page, storeSuffix, clientId)
    await page.reload()
    await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
    await openOzonProducts(page)
    await selectOzonStore(page, store.account.accountName)
    const runSync = async (expected: { status: string; errorCategory?: string } = { status: 'succeeded' }) => {
      const responsePromise = page.waitForResponse((response) =>
        response.request().method() === 'POST' && response.url().includes(`/api/ozon/stores/${store.account.id}/sync?`),
      { timeout: e2eResponseTimeout })
      await page.getByRole('button', { name: '同步商品' }).click()
      const response = await responsePromise
      expect(response.status()).toBe(200)
      const payload = await response.json() as { run: { id: string } }
      await expectSyncRun(page, fixture.organizationId, payload.run.id, expected)
    }
    await runSync()
    return { store, runSync }
  }

  const refresh = await createAndSync('synthetic-products-volume-refresh', `${suffix}-refresh`)
  expect(await readWeight(refresh.store.account.id)).toMatchObject({
    volume_weight_value: '1.250000', metric_source_state: { volumeWeight: { status: 'succeeded' } },
  })
  await refresh.runSync()
  expect(await readWeight(refresh.store.account.id)).toMatchObject({
    volume_weight_value: '2.750000', metric_source_state: { volumeWeight: { status: 'succeeded' } },
  })

  // 模拟支持触屏的桌面设备；实际鼠标仍须能悬停打开并在移出后关闭。
  await page.addInitScript(() => Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 1 }))
  const failure = await createAndSync('synthetic-products-volume-fallback-failure', `${suffix}-fallback-failure`)
  const previous = await readWeight(failure.store.account.id)
  expect(previous).toMatchObject({ volume_weight_value: '1.250000', metric_source_state: { volumeWeight: { status: 'succeeded' } } })
  await failure.runSync({ status: 'partial', errorCategory: 'ozon_metrics_partial' })
  // 外部 run 查询可能先于页面自己的 poll 和商品刷新结束；避免刷新卸载 hover 延时中的触发器。
  await waitForOzonSyncSettled(page)
  const afterFailure = await readWeight(failure.store.account.id)
  expect(afterFailure?.volume_weight_value).toBe('1.250000')
  expect(afterFailure?.metric_source_state.volumeWeight.status).toBe('failed')
  expect(afterFailure?.metric_source_state.volumeWeight.succeededAt).toBe(previous?.metric_source_state.volumeWeight.succeededAt)
  const failedWeightRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-1' })
  const failedWeightCell = failedWeightRow.locator('td').nth(9)
  await expect(failedWeightCell.locator('.ozon-metric-value')).toHaveText('1.25 kg')
  const weightWarning = failedWeightCell.getByRole('button', { name: '体积重量来源异常，查看错误说明' })
  await expect(weightWarning).toBeVisible()
  await weightWarning.scrollIntoViewIfNeeded()
  await expectStableVisibleTarget(weightWarning)
  const weightPopover = page.getByTestId('ozon-metric-error-popover')
  await weightWarning.hover()
  await expect(weightPopover).toBeVisible()
  await expect(weightPopover.getByTestId('ozon-metric-error-description')).toContainText('保留上次成功值')
  await expect(weightPopover.getByTestId('ozon-metric-error-description')).toContainText('最近成功时间：')
  // 鼠标直接离开触发器时关闭。
  await page.mouse.move(0, 0)
  await expect.poll(() => weightWarning.evaluate((element) => element.matches(':hover'))).toBe(false)
  await expect(weightPopover).toBeHidden()

  // 从触发器移动到 Portal 弹层时保持打开；离开弹层后关闭。
  await weightWarning.hover()
  await expect(weightPopover).toBeVisible()
  await weightPopover.hover()
  await expect(weightPopover).toBeVisible()
  await page.mouse.move(0, 0)
  await expect.poll(() => page.evaluate(() =>
    document.querySelector('[data-testid="ozon-metric-error-popover"]')?.matches(':hover') ?? false,
  )).toBe(false)
  await expect(weightPopover).toBeHidden()

  // 焦点打开和 Escape 关闭在桌面键盘路径中独立于鼠标悬停。
  await weightWarning.focus()
  await expect(weightPopover).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(weightPopover).toBeHidden()
  await expect(weightWarning).toBeFocused()

  // 混合设备上的实际鼠标按压仍按鼠标处理；离开时即使触发器保留焦点也关闭。
  await weightWarning.click()
  await expect(weightPopover).toBeVisible()
  await page.mouse.move(5, 5)
  await expect(weightPopover).toBeHidden()

  // Popover 仍由 Base UI 处理外部按压关闭。
  await weightWarning.click()
  await expect(weightPopover).toBeVisible()
  await page.mouse.click(5, 5)
  await expect(weightPopover).toBeHidden()

  const missing = await createAndSync('synthetic-products-volume-missing-refresh', `${suffix}-missing-refresh`)
  expect(await readWeight(missing.store.account.id)).toMatchObject({
    volume_weight_value: '1.250000', metric_source_state: { volumeWeight: { status: 'succeeded' } },
  })
  await missing.runSync({ status: 'partial', errorCategory: 'ozon_metrics_partial' })
  expect(await readWeight(missing.store.account.id)).toMatchObject({
    // Keep last-good in storage for recovery, but do not expose it as a current metric.
    volume_weight_value: '1.250000', metric_source_state: { volumeWeight: { status: 'unknown' } },
  })
  const unknownWeightCell = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-1' }).locator('td').nth(9)
  await expect(unknownWeightCell.locator('.ozon-metric-value')).toHaveText('—')
  await expect(unknownWeightCell.getByRole('button', { name: '体积重量来源异常，查看错误说明' })).toHaveCount(0)
})

test('DemoStore 合成全量同步只保存 rFBS 可售库存与三项价格', async ({ page }) => {
  test.setTimeout(300_000)
  const suffix = randomBytes(6).toString('hex')
  await login(page, fixture.admin)
  const store = await createOzonStore(page, `${suffix}-demostore`, 'synthetic-demostore-inventory')
  await page.reload()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
  await openOzonProducts(page)
  await selectOzonStore(page, store.account.accountName)

  const syncResponsePromise = page.waitForResponse((response) =>
    response.request().method() === 'POST' && response.url().includes(`/api/ozon/stores/${store.account.id}/sync?`),
  { timeout: e2eResponseTimeout })
  await page.getByRole('button', { name: '同步商品' }).click()
  const syncResponse = await syncResponsePromise
  expect(syncResponse.status()).toBe(200)
  const payload = await syncResponse.json() as { run: { id: string } }
  // page_count 统计三个 visibility pass 实际请求的 API 页；item_count 为各 pass 返回项合计。
  await expectSyncRun(page, fixture.organizationId, payload.run.id, { status: 'succeeded', pageCount: 5, itemCount: 360 })

  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const result = await database.query<{
      total: string; rfbsCovered: string; rfbsUnknown: string; rfbsAvailable: string;
      legacyStockWrites: string; volumeWeightCovered: string; pricesCovered: string
    }>(
      `select count(*)::text as total,
              count(*) filter (where warehouse_stock_details->'rfbsStock'->>'value' is not null)::text as "rfbsCovered",
              count(*) filter (where metric_source_state->'rfbsStock'->>'status' = 'unknown')::text as "rfbsUnknown",
              coalesce(sum((warehouse_stock_details->'rfbsStock'->>'value')::numeric), 0)::text as "rfbsAvailable",
              count(*) filter (where warehouse_stock is not null)::text as "legacyStockWrites",
              count(*) filter (where metric_source_state->'volumeWeight'->>'status' = 'succeeded')::text as "volumeWeightCovered",
              count(*) filter (where jsonb_typeof(warehouse_stock_details->'productPrices') = 'object')::text as "pricesCovered"
       from sellyond.channel_listing_current_details details
       join sellyond.channel_listings listing on listing.organization_id = details.organization_id and listing.id = details.channel_listing_id
       where listing.organization_id = $1 and listing.channel_account_id = $2`,
      [fixture.organizationId, store.account.id],
    )
    expect(result.rows).toEqual([{
      total: '180', rfbsCovered: '167', rfbsUnknown: '13', rfbsAvailable: '1336',
      legacyStockWrites: '0', volumeWeightCovered: '180', pricesCovered: '180',
    }])
    const missingRfbs = await database.query<{
      warehouse_stock: string | null; warehouse_stock_details: Record<string, unknown>;
      metric_source_state: Record<string, { status: string }>
    }>(
      `select details.warehouse_stock, details.warehouse_stock_details, details.metric_source_state
       from sellyond.channel_listing_current_details details
       join sellyond.channel_listings listing on listing.organization_id = details.organization_id and listing.id = details.channel_listing_id
       where listing.organization_id = $1 and listing.channel_account_id = $2 and listing.external_listing_id = $3`,
      [fixture.organizationId, store.account.id, 'SYNTH-FLENSURE-180'],
    )
    expect(missingRfbs.rows).toHaveLength(1)
    expect(missingRfbs.rows[0]).toMatchObject({
      warehouse_stock: null,
      warehouse_stock_details: { rfbsStock: { scope: 'rfbs', value: null } },
      metric_source_state: { rfbsStock: { status: 'unknown' } },
    })
  } finally {
    await database.close()
  }

  await page.getByLabel('搜索商品').fill('SYNTH-FLENSURE-180')
  const unknownRow = page.getByRole('row').filter({ hasText: 'SYNTH-FLENSURE-180' })
  await expect(unknownRow.locator('td').nth(5).locator('.ozon-metric-cell > span')).toHaveText('—')
  await expect(unknownRow.locator('td').nth(5).locator('.ozon-metric-warning-trigger')).toHaveCount(0)
  await expect(unknownRow.getByTestId('ozon-price-product-price').locator('.ozon-metric-value')).toHaveText('10.50 CNY')
})

test('rFBS 库存只汇总显式标记的 rFBS 仓库并隔离异常来源', async ({ page }) => {
  test.setTimeout(300_000)
  const suffix = randomBytes(6).toString('hex')
  await login(page, fixture.admin)

  const refreshClient = ['synthetic-products-rfbs-stock-refresh', suffix].join('-')
  const refreshStore = await createOzonStore(page, suffix + '-refresh', refreshClient)
  await page.reload()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
  await openOzonProducts(page)
  await selectOzonStore(page, refreshStore.account.accountName)
  const sync = async (storeId: string, expectedStatus: 'succeeded' | 'partial') => {
    const promise = page.waitForResponse((response) =>
      response.request().method() === 'POST' && response.url().includes('/api/ozon/stores/' + storeId + '/sync?'),
    { timeout: e2eResponseTimeout })
    await page.getByRole('button', { name: '同步商品' }).click()
    const response = await promise
    expect(response.status()).toBe(200)
    const payload = await response.json() as { run: { id: string } }
    await expectSyncRun(page, fixture.organizationId, payload.run.id, {
      status: expectedStatus,
      ...(expectedStatus === 'partial' ? { errorCategory: 'ozon_metrics_partial' } : {}),
    })
  }
  await sync(refreshStore.account.id, 'succeeded')
  const refreshRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-1' })
  const refreshStockCell = refreshRow.locator('td').nth(5)
  await expect(refreshStockCell.locator('.ozon-metric-value')).toHaveText('10')
  await sync(refreshStore.account.id, 'partial')
  await expect(refreshStockCell.locator('.ozon-metric-value')).toHaveText('10')
  await expect(refreshStockCell.getByRole('button', { name: 'rFBS库存来源异常，查看错误说明' })).toBeVisible()
  expect(await ozonStubRequestCount(refreshClient, '/v1/analytics/stocks')).toBe(0)
  expect(await ozonStubRequestCount(refreshClient, '/v4/product/info/stocks')).toBe(0)

  const scenarios = [
    { clientId: 'synthetic-products-rfbs-warehouse-unknown', status: 'partial' as const, stockStatus: 'partial', warning: true, error: 'ozon_rfbs_warehouse_unclassified' },
    { clientId: 'synthetic-products-rfbs-stock-failure', status: 'partial' as const, stockStatus: 'failed', warning: true, upstreamStatus: 403 },
    { clientId: 'synthetic-products-rfbs-warehouse-failure', status: 'partial' as const, stockStatus: 'failed', warning: true, upstreamStatus: 503 },
    { clientId: 'synthetic-products-rfbs-no-record', status: 'succeeded' as const, stockStatus: 'unknown', warning: false },
    { clientId: 'synthetic-products-metric-failure', status: 'partial' as const, stockStatus: 'failed', warning: true, upstreamStatus: 503, priceFailure: true },
  ]
  for (const [index, scenario] of scenarios.entries()) {
    const clientId = scenario.clientId + '-' + suffix + '-' + index
    const store = await createOzonStore(page, suffix + '-' + index, clientId)
    await page.reload()
    await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
    await openOzonProducts(page)
    await selectOzonStore(page, store.account.accountName)
    await sync(store.account.id, scenario.status)
    await expect(page.getByText('SYNTH-LIST-1')).toBeVisible({ timeout: e2eResponseTimeout })
    const productRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-1' })
    const stockCell = productRow.locator('td').nth(5)
    await expect(stockCell.locator('.ozon-metric-value')).toHaveText('—')
    const warning = stockCell.getByRole('button', { name: 'rFBS库存来源异常，查看错误说明' })
    if (scenario.warning) await expect(warning).toBeVisible()
    else await expect(warning).toHaveCount(0)
    if (scenario.priceFailure) {
      await expect(productRow.locator('td').nth(4).getByRole('button', { name: '商品价格来源异常，查看错误说明' })).toBeVisible()
    }

    if (index === 0) {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin })
      await warning.hover()
      const popover = page.getByTestId('ozon-metric-error-popover')
      const description = popover.getByTestId('ozon-metric-error-description')
      await expect(popover).toBeVisible()
      await expect(description).toContainText('rFBS')
      const visibleDescription = await description.innerText()
      expect(visibleDescription).not.toMatch(/https?:|synthetic|token|api.?key|FBO|普通 FBS/i)
      const copyButton = popover.getByRole('button', { name: '复制错误说明' })
      await expect(copyButton).toHaveText('')
      await expect32pxTarget(copyButton)
      await copyButton.click()
      await expect(page.getByRole('status').filter({ hasText: '错误说明已复制' })).toBeVisible()
      await expect(page.evaluate(() => navigator.clipboard.readText())).resolves.toBe(visibleDescription)
      await page.keyboard.press('Escape')
      await expect(popover).toBeHidden()
      await expect(warning).toBeFocused()

      for (const width of [320, 375]) {
        await page.setViewportSize({ width, height: 844 })
        await warning.scrollIntoViewIfNeeded()
        const bounds = await warning.boundingBox()
        expect(bounds?.width).toBeGreaterThanOrEqual(44)
        expect(bounds?.height).toBe(44)
        expect(await productRow.evaluate((row) => row.getBoundingClientRect().height)).toBeGreaterThanOrEqual(87)
        await warning.click()
        await expect(popover).toBeVisible()
        const popoverBounds = await popover.boundingBox()
        expect(popoverBounds?.x).toBeGreaterThanOrEqual(0)
        expect(popoverBounds!.x + popoverBounds!.width).toBeLessThanOrEqual(await page.evaluate(() => document.documentElement.clientWidth))
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
        await page.keyboard.press('Escape')
        await expect(popover).toBeHidden()
      }
      await page.setViewportSize({ width: 1280, height: 900 })
    }

    const database = new Database(runtimeConfigFromEnvironment(process.env))
    try {
      const result = await database.query<{
        warehouse_stock: string | null;
        metric_source_state: Record<string, { status: string; errorCategory: string | null; upstreamStatus?: number | null }>;
        warehouse_stock_details: Record<string, unknown>
      }>(
        `select details.warehouse_stock, details.metric_source_state, details.warehouse_stock_details
         from sellyond.channel_listing_current_details details
         join sellyond.channel_listings listing on listing.organization_id = details.organization_id and listing.id = details.channel_listing_id
         where listing.organization_id = $1 and listing.channel_account_id = $2 and listing.external_listing_id = 'SYNTH-LIST-1'`,
        [fixture.organizationId, store.account.id],
      )
      expect(result.rows).toHaveLength(1)
      expect(result.rows[0]!.warehouse_stock).toBeNull()
      expect(result.rows[0]!.metric_source_state.rfbsStock.status).toBe(scenario.stockStatus)
      if (scenario.error) expect(result.rows[0]!.metric_source_state.rfbsStock.errorCategory).toBe(scenario.error)
      if (scenario.upstreamStatus) expect(result.rows[0]!.metric_source_state.rfbsStock.upstreamStatus).toBe(scenario.upstreamStatus)
      if (scenario.stockStatus === 'unknown') expect(result.rows[0]!.warehouse_stock_details).toMatchObject({ rfbsStock: { value: null } })
      if (scenario.priceFailure) {
        expect(result.rows[0]!.metric_source_state.productPrice.status).toBe('failed')
        expect(result.rows[0]!.metric_source_state.marketingSellerPrice.status).toBe('failed')
        expect(result.rows[0]!.metric_source_state.minPrice.status).toBe('failed')
      }
      expect(result.rows[0]!.metric_source_state.contentRating.status).toBe('paused')
      expect(result.rows[0]!.metric_source_state.reviewCount.status).toBe('paused')
    } finally {
      await database.close()
    }
    expect(await ozonStubRequestCount(clientId, '/v1/analytics/stocks')).toBe(0)
    expect(await ozonStubRequestCount(clientId, '/v4/product/info/stocks')).toBe(0)
    expect(await ozonStubRequestCount(clientId, '/v1/report/products/create')).toBe(0)
  }
})

test('v5 三项价格逐字段展示原币种、缺值告警并在失败时保留旧值', async ({ page }) => {
  test.setTimeout(300_000)
  const suffix = randomBytes(6).toString('hex')
  await login(page, fixture.admin)

  const createAndSyncPrices = async (clientId: string, expectedStatus: 'succeeded' | 'partial') => {
    const store = await createOzonStore(page, suffix + '-' + clientId, clientId + '-' + suffix)
    await page.reload()
    await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
    await openOzonProducts(page)
    await selectOzonStore(page, store.account.accountName)
    const responsePromise = page.waitForResponse((response) =>
      response.request().method() === 'POST' && response.url().includes('/api/ozon/stores/' + store.account.id + '/sync?'),
    { timeout: e2eResponseTimeout })
    await page.getByRole('button', { name: '同步商品' }).click()
    const response = await responsePromise
    expect(response.status()).toBe(200)
    const payload = await response.json() as { run: { id: string } }
    await expectSyncRun(page, fixture.organizationId, payload.run.id, {
      status: expectedStatus,
      ...(expectedStatus === 'partial' ? { errorCategory: 'ozon_metrics_partial' } : {}),
    })
    return store
  }

  await createAndSyncPrices('synthetic-products-price-field-missing', 'partial')
  let row = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-1' })
  await expect(row.getByTestId('ozon-price-marketing-seller-price').locator('.ozon-metric-value')).toHaveText('0.00 CNY')
  await expect(row.getByTestId('ozon-price-product-price').locator('.ozon-metric-value')).toHaveText('0.00 CNY')
  await expect(row.getByTestId('ozon-price-min-price').locator('.ozon-metric-value')).toHaveText('—')
  await expect(row.getByTestId('ozon-price-marketing-seller-price').locator('.ozon-metric-warning-trigger')).toHaveCount(0)
  await expect(row.getByTestId('ozon-price-min-price').getByRole('button', { name: '最低价来源异常，查看错误说明' })).toBeVisible()

  await createAndSyncPrices('synthetic-products-price-currency-missing', 'partial')
  row = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-1' })
  await expect(row.getByTestId('ozon-price-marketing-seller-price').locator('.ozon-metric-value')).toHaveText('0.00 币种缺失')
  await expect(row.getByTestId('ozon-price-min-price').getByRole('button', { name: '最低价来源异常，查看错误说明' })).toBeVisible()

  await createAndSyncPrices('synthetic-products-price-unknown-currency', 'partial')
  row = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-1' })
  await expect(row.getByTestId('ozon-price-product-price').locator('.ozon-metric-value')).toHaveText('0.00 XYZ')
  await expect(row.getByTestId('ozon-price-product-price').getByRole('button', { name: '商品价格来源异常，查看错误说明' })).toBeVisible()

  const readPriceHistory = async (storeId: string) => {
    const database = new Database(runtimeConfigFromEnvironment(process.env))
    try {
      return await database.query<{
        warehouse_stock_details: Record<string, unknown>; metric_source_state: Record<string, { status: string; succeededAt: string | null }>
      }>(
        `select details.warehouse_stock_details, details.metric_source_state
         from sellyond.channel_listing_current_details details
         join sellyond.channel_listings listing on listing.organization_id = details.organization_id and listing.id = details.channel_listing_id
         where listing.organization_id = $1 and listing.channel_account_id = $2 and listing.external_listing_id = 'SYNTH-LIST-1'`,
        [fixture.organizationId, storeId],
      )
    } finally {
      await database.close()
    }
  }
  const refreshClient = 'synthetic-products-price-refresh-' + suffix
  const refreshStore = await createAndSyncPrices('synthetic-products-price-refresh', 'succeeded')
  const before = await readPriceHistory(refreshStore.account.id)
  expect(before.rows[0]!.warehouse_stock_details).toMatchObject({ productPrices: { price: { amount: '0', currencyCode: 'CNY' } } })
  const succeededAt = before.rows[0]!.metric_source_state.productPrice.succeededAt
  const secondResponsePromise = page.waitForResponse((response) =>
    response.request().method() === 'POST' && response.url().includes('/api/ozon/stores/' + refreshStore.account.id + '/sync?'),
  { timeout: e2eResponseTimeout })
  await page.getByRole('button', { name: '同步商品' }).click()
  const secondResponse = await secondResponsePromise
  const secondPayload = await secondResponse.json() as { run: { id: string } }
  await expectSyncRun(page, fixture.organizationId, secondPayload.run.id, { status: 'partial', errorCategory: 'ozon_metrics_partial' })
  row = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-1' })
  await expect(row.getByTestId('ozon-price-product-price').locator('.ozon-metric-value')).toHaveText('0.00 CNY')
  await expect(row.getByTestId('ozon-price-product-price').getByRole('button', { name: '商品价格来源异常，查看错误说明' })).toBeVisible()
  const after = await readPriceHistory(refreshStore.account.id)
  expect(after.rows[0]!.warehouse_stock_details).toMatchObject({ productPrices: { price: { amount: '0', currencyCode: 'CNY' } } })
  expect(after.rows[0]!.metric_source_state.productPrice).toMatchObject({ status: 'failed', succeededAt })
  expect(await ozonStubRequestCount(refreshClient, '/v1/report/products/create')).toBe(0)
})

test('触屏点击可打开库存异常说明', async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, viewport: { width: 1280, height: 900 } })
  const page = await context.newPage()
  try {
    const suffix = randomBytes(6).toString('hex')
    await login(page, fixture.admin)
    const store = await createOzonStore(page, suffix, `synthetic-products-rfbs-warehouse-unknown-${suffix}`)
    await page.reload()
    await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
    await openOzonProducts(page)
    await selectOzonStore(page, store.account.accountName)

    const syncResponsePromise = page.waitForResponse((response) =>
      response.request().method() === 'POST' && response.url().includes(`/api/ozon/stores/${store.account.id}/sync?`),
    { timeout: e2eResponseTimeout })
    await page.getByRole('button', { name: '同步商品' }).click()
    const syncResponse = await syncResponsePromise
    expect(syncResponse.status()).toBe(200)
    const payload = await syncResponse.json() as { run: { id: string } }
    await expectSyncRun(page, fixture.organizationId, payload.run.id, { status: 'partial', errorCategory: 'ozon_metrics_partial' })

    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin })
    // API run 查询会先于页面轮询完成；桌面视口下先等终态说明和列表刷新结束，再切换窄屏。
    await waitForOzonSyncSettled(page)
    await page.setViewportSize({ width: 375, height: 844 })
    // Resize 后让响应式布局稳定，再定位触屏目标，避免与同步刷新争用节点。
    await waitForOzonSyncSettled(page)
    const stockRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-1' })
    const stockWarning = stockRow.locator('td').nth(5).getByRole('button', { name: 'rFBS库存来源异常，查看错误说明' })
    const popover = page.getByTestId('ozon-metric-error-popover')
    await expect(stockRow).toBeVisible()
    await expect(stockWarning).toBeVisible()
    await stockWarning.scrollIntoViewIfNeeded()
    await expectStableVisibleTarget(stockWarning)
    await expect(stockWarning).toBeInViewport()
    const bounds = await stockWarning.boundingBox()
    expect(bounds).not.toBeNull()
    expect(bounds!.width).toBeGreaterThanOrEqual(44)
    await page.touchscreen.tap(bounds!.x + bounds!.width / 2, bounds!.y + bounds!.height / 2)

    await expect(popover).toBeVisible()
    await expect(popover.getByTestId('ozon-metric-error-description')).toContainText('rFBS')
    const copyButton = popover.getByRole('button', { name: '复制错误说明' })
    await expect(copyButton).toHaveText('')
    await expect32pxTarget(copyButton)
    await copyButton.tap()
    await expect(page.getByRole('status').filter({ hasText: '错误说明已复制' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
  } finally {
    try {
      await context.close()
    } catch (error) {
      // Playwright may close this dedicated context itself after a test timeout; keep the original failure visible.
      if (!(error instanceof Error) || !error.message.includes('Target page, context or browser has been closed')) throw error
    }
  }
})

test('Item 358 零行商品表头贴帧且空态居中可见，Select 与共享滚动条符合 V2 规格', async ({ page }) => {
  test.setTimeout(90_000)
  const suffix = randomBytes(6).toString('hex')
  const screenshotDirectory = resolve(process.cwd(), 'docs/system-framework/item-358-review-screenshots')
  await mkdir(screenshotDirectory, { recursive: true })
  await login(page, fixture.admin)
  await page.setViewportSize({ width: 1440, height: 900 })
  const store = await createOzonStore(page, `empty-${suffix}`, `synthetic-empty-client-${suffix}`)
  await openOzonProducts(page)
  await selectOzonStore(page, store.account.accountName)
  const emptyCopy = page.locator('.ozon-products-empty')
  await expect(emptyCopy).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByTestId('ozon-products-empty-row')).toBeVisible()

  const verifyEmptyGeometry = async (theme: 'light' | 'dark') => {
    await page.locator('html').evaluate((element, dark) => element.classList.toggle('dark', dark), theme === 'dark')
    const geometry = await page.evaluate(() => {
      const frame = document.querySelector<HTMLElement>('.ozon-table-frame')!
      const header = document.querySelector<HTMLElement>('.ozon-products-table-sticky-header thead')!
      const body = document.querySelector<HTMLElement>('.ozon-products-table-body-scroll [data-slot="table-container"]')!
      const copy = document.querySelector<HTMLElement>('.ozon-products-empty')!
      const frameRect = frame.getBoundingClientRect()
      const headerRect = header.getBoundingClientRect()
      const bodyRect = body.getBoundingClientRect()
      const copyRect = copy.getBoundingClientRect()
      const hit = document.elementFromPoint(copyRect.left + copyRect.width / 2, copyRect.top + copyRect.height / 2)
      const scrollbar = document.querySelector<HTMLElement>('.table-horizontal-scrollbar')
      return {
        frameTop: frameRect.top + frame.clientTop,
        headerTop: headerRect.top,
        body: { top: bodyRect.top, bottom: bodyRect.bottom, left: bodyRect.left, right: bodyRect.right },
        copy: { top: copyRect.top, bottom: copyRect.bottom, left: copyRect.left, right: copyRect.right, centerX: copyRect.left + copyRect.width / 2, centerY: copyRect.top + copyRect.height / 2 },
        bodyCenter: { x: bodyRect.left + bodyRect.width / 2, y: bodyRect.top + bodyRect.height / 2 },
        unobscured: Boolean(hit && (copy.contains(hit) || hit.contains(copy))),
        scrollbar: scrollbar ? {
          height: getComputedStyle(scrollbar).height,
          padding: getComputedStyle(scrollbar).padding,
          background: getComputedStyle(scrollbar).backgroundColor,
          trackBackground: getComputedStyle(scrollbar, '::before').backgroundColor,
          thumbBackground: getComputedStyle(scrollbar.querySelector<HTMLElement>('.table-horizontal-scrollbar-thumb')!).backgroundColor,
          borderTop: getComputedStyle(scrollbar).borderTop,
        } : null,
      }
    })
    expect(Math.abs(geometry.headerTop - geometry.frameTop), `${theme} 表头应从帧内容顶边开始`).toBeLessThanOrEqual(1)
    expect(geometry.copy.top).toBeGreaterThanOrEqual(geometry.body.top)
    expect(geometry.copy.bottom).toBeLessThanOrEqual(geometry.body.bottom)
    expect(Math.abs(geometry.copy.centerX - geometry.bodyCenter.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(geometry.copy.centerY - geometry.bodyCenter.y)).toBeLessThanOrEqual(1)
    expect(geometry.unobscured).toBe(true)
    expect(geometry.scrollbar).toMatchObject({ height: '16px', padding: '4px 12px', borderTop: expect.stringContaining('1px') })
    await page.screenshot({ path: resolve(screenshotDirectory, `online-products-empty-1440-${theme}.png`), fullPage: true, animations: 'disabled' })
    return geometry
  }
  const lightGeometry = await verifyEmptyGeometry('light')
  const darkGeometry = await verifyEmptyGeometry('dark')
  await writeFile(resolve(screenshotDirectory, 'online-products-empty-scrollbar-colors.json'), `${JSON.stringify({ light: lightGeometry.scrollbar, dark: darkGeometry.scrollbar }, null, 2)}\n`)

  await page.locator('html').evaluate((element) => element.classList.remove('dark'))
  const statusTrigger = page.getByRole('combobox', { name: '商品状态' })
  await expect(statusTrigger).toHaveCSS('font-size', '12px')
  await statusTrigger.click()
  const highlightedItem = page.getByRole('option', { name: '归档', exact: true })
  await highlightedItem.focus()
  const selectGeometry = await page.evaluate(() => {
    const popup = document.querySelector<HTMLElement>('[data-slot="select-popup"]')!
    const item = document.querySelector<HTMLElement>('[data-slot="select-item"][data-highlighted]')!
    const popupStyle = getComputedStyle(popup)
    const itemStyle = getComputedStyle(item)
    const hoverReference = document.createElement('span')
    hoverReference.style.borderColor = 'var(--hover-border)'
    document.body.append(hoverReference)
    const expectedBorder = getComputedStyle(hoverReference).borderColor
    hoverReference.remove()
    return { popupPadding: popupStyle.padding, popupRadius: popupStyle.borderRadius, popupBackground: popupStyle.backgroundColor, itemFontSize: itemStyle.fontSize, itemHeight: item.getBoundingClientRect().height, itemBackground: itemStyle.backgroundColor, itemBorder: itemStyle.borderColor, expectedBorder }
  })
  expect(selectGeometry).toMatchObject({ popupPadding: '0px', popupRadius: '10px', itemFontSize: '12px', itemHeight: 28, itemBackground: 'rgba(0, 0, 0, 0)' })
  expect(selectGeometry.itemBorder).toBe(selectGeometry.expectedBorder)
  await page.screenshot({ path: resolve(screenshotDirectory, 'online-products-select-expanded-1440-light.png'), fullPage: true, animations: 'disabled' })
  await statusTrigger.press('Escape')
})

test('店铺列表读取失败显示错误态，重试后加载真实店铺', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page, fixture.admin)
  const store = await createOzonStore(page, suffix)
  // 重试前的初始列表请求均短暂失败（React StrictMode 可能重复挂载）；点击重试后恢复真实 API。
  let retryRequested = false
  await page.route(/\/api\/ozon\/stores\?organizationId=/, async (route) => {
    if (!retryRequested) {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'temporary_unavailable' }) })
      return
    }
    await route.continue()
  })

  // 清掉登录和建店流程中已挂载的在线商品页，确保失败响应由本次导航触发。
  await page.reload()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
  const navigation = page.getByRole('navigation', { name: '主菜单' })
  const group = navigation.getByRole('button', { name: 'OZON', exact: true })
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  const firstFailure = page.waitForResponse((response) =>
    response.request().method() === 'GET'
      && new URL(response.url()).pathname === '/api/ozon/stores'
      && response.status() === 503,
  { timeout: e2eResponseTimeout })
  await navigation.getByRole('link', { name: '在线商品', exact: true }).click()
  await firstFailure

  await expect(page.getByRole('alert')).toContainText('暂时无法读取 Ozon 店铺列表')
  await expect(page.getByRole('heading', { name: '当前组织尚未配置 Ozon 店铺' })).toHaveCount(0)
  retryRequested = true
  const retryResponse = page.waitForResponse((response) =>
    response.request().method() === 'GET'
      && new URL(response.url()).pathname === '/api/ozon/stores'
      && response.status() === 200,
  { timeout: e2eResponseTimeout })
  const retryButton = page.getByRole('button', { name: '重试', exact: true })
  await expect(retryButton).toBeVisible()
  // loopback API 可能在鼠标动作完成前就返回，导致成功状态卸载按钮并使 click 等待重试；
  // DOM click 仍走真实 React 事件处理器，同时避免把响应延迟当作测试条件。
  await retryButton.evaluate((button) => (button as HTMLButtonElement).click())
  await retryResponse
  const storeSelect = page.getByRole('combobox', { name: '门店' })
  await storeSelect.click()
  await page.getByRole('option', { name: store.account.accountName, exact: true }).click()
  await expect(storeSelect).toContainText(store.account.accountName, { timeout: e2eResponseTimeout })
  await expect(page.getByRole('button', { name: '同步商品' })).toBeVisible({ timeout: e2eResponseTimeout })
})

test('SKU 关联抽屉在窄屏可用且价格/库存子行与列头对齐', async ({ page }) => {
  test.setTimeout(300_000)
  const suffix = randomBytes(6).toString('hex')
  const skus: Array<{ id: string; sku_code: string }> = []
  for (let index = 0; index < 10; index += 1) {
    skus.push(await createSkuFixture(`${suffix}-layout-${index}`))
  }

  await login(page, fixture.admin)
  const store = await createOzonStore(page, `${suffix}-layout`, `synthetic-products-mapping-layout-${suffix}`)
  await openOzonProducts(page)
  await selectOzonStore(page, store.account.accountName)
  await page.route(`**/api/ozon/stores/${store.account.id}/products?*`, async (route) => {
    const response = await route.fetch()
    const payload = await response.json() as {
      products?: Array<{
        id?: string
        offerId: string
        title?: string | null
        ozonSku?: string | null
        priceMetrics?: Record<string, { amount: string | null; currencyCode: string | null }>
        primaryImageUrl?: string | null
        imageUrls?: string[]
      }>
    }
    const galleryDataImage = (background: string, accent: string, label: string) => 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"><rect width="300" height="400" fill="' + background + '"/><circle cx="150" cy="155" r="82" fill="' + accent + '"/><text x="150" y="300" text-anchor="middle" font-family="sans-serif" font-size="28" fill="#ffffff">' + label + '</text></svg>')
    const target = payload.products?.find((product) => product.offerId === 'SYNTH-LIST-1')
    if (target) {
      target.priceMetrics = {
        marketingSellerPrice: { amount: '15', currencyCode: 'RUB' },
        minPrice: { amount: '38.5', currencyCode: 'CNY' },
        price: { amount: '0', currencyCode: 'USD' },
      }
      const galleryImage = (background: string, accent: string, label: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"><rect width="300" height="400" fill="${background}"/><circle cx="150" cy="155" r="82" fill="${accent}"/><text x="150" y="300" text-anchor="middle" font-family="sans-serif" font-size="28" fill="#ffffff">${label}</text></svg>`)}`
      target.imageUrls = [
        galleryImage('#355b72', '#e6ad68', 'ONE'), galleryImage('#55745e', '#e8d7b5', 'TWO'), galleryImage('#7c5061', '#efbd93', 'THREE'),
        galleryImage('#456b54', '#f0cb90', 'FOUR'), galleryImage('#6d5575', '#9fc4cf', 'FIVE'), galleryImage('#765a43', '#d5a38b', 'SIX'),
        galleryImage('#4a637e', '#d9c46a', 'SEVEN'), galleryImage('#6b4e4e', '#9dc294', 'EIGHT'), galleryImage('#486e6b', '#d7a9c2', 'NINE'),
      ]
      target.primaryImageUrl = target.imageUrls[0]!
    }
    const missingPriceTarget = payload.products?.find((product) => product.offerId === 'SYNTH-LIST-2')
    if (missingPriceTarget) {
      missingPriceTarget.priceMetrics = {
        marketingSellerPrice: { amount: null, currencyCode: null },
        minPrice: { amount: null, currencyCode: null },
        price: { amount: null, currencyCode: null },
      }
      missingPriceTarget.primaryImageUrl = null
      missingPriceTarget.imageUrls = []
    }
    const eightImageTarget = payload.products?.find((product) => product.offerId === 'SYNTH-LIST-3')
    if (eightImageTarget) {
      const main = galleryDataImage('#355b72', '#e6ad68', 'MAIN')
      const attached = [
        galleryDataImage('#55745e', '#e8d7b5', 'E1'), galleryDataImage('#7c5061', '#efbd93', 'E2'),
        galleryDataImage('#456b54', '#f0cb90', 'E3'), galleryDataImage('#6d5575', '#9fc4cf', 'E4'),
        galleryDataImage('#765a43', '#d5a38b', 'E5'), galleryDataImage('#4a637e', '#d9c46a', 'E6'),
        galleryDataImage('#6b4e4e', '#9dc294', 'E7'),
      ]
      eightImageTarget.primaryImageUrl = main
      eightImageTarget.imageUrls = [main, ...attached, main]
    }
    if (missingPriceTarget) {
      const main = galleryDataImage('#355b72', '#e6ad68', 'MAIN')
      const attached = galleryDataImage('#55745e', '#e8d7b5', 'E1')
      payload.products?.push({ ...missingPriceTarget, id: `${missingPriceTarget.id ?? 'synthetic'}-main-only`, offerId: 'SYNTH-GALLERY-MAIN-ONLY', title: 'Synthetic main only', ozonSku: '882101', primaryImageUrl: main, imageUrls: [] })
      payload.products?.push({ ...missingPriceTarget, id: `${missingPriceTarget.id ?? 'synthetic'}-attachments-only`, offerId: 'SYNTH-GALLERY-ATTACHMENTS-ONLY', title: 'Synthetic attachments only', ozonSku: '882102', primaryImageUrl: null, imageUrls: [attached, galleryDataImage('#7c5061', '#efbd93', 'E2')] })
    }
    const longPriceTarget = payload.products?.find((product) => product.offerId === 'SYNTH-LIST-3')
    if (longPriceTarget) {
      longPriceTarget.priceMetrics = {
        marketingSellerPrice: { amount: '1000.00', currencyCode: 'CNY' },
        minPrice: { amount: '99999999999999999999.99', currencyCode: 'CNY' },
        price: { amount: '123456789012345678901234.99', currencyCode: 'CNY' },
      }
    }
    const wrapTarget = payload.products?.find((product) => product.offerId === 'SYNTH-LIST-1')
    const longOfferId = `SYNTH-OFFER-WRAP-${'1234567890'.repeat(14)}`
    // 在真实商品列表响应中插入合成超长货号，验证完整换行而不改动数据库中的来源记录。
    if (wrapTarget) {
      payload.products?.splice(1, 0, {
        ...wrapTarget,
        id: `${wrapTarget.id ?? 'synthetic'}-long-offer-wrap`,
        offerId: longOfferId,
        title: 'Synthetic long offer ID wrapping fixture',
        ozonSku: '882199',
        primaryImageUrl: null,
        imageUrls: [],
      })
    }
    await route.fulfill({ response, json: payload })
  })
  const syncResponse = page.waitForResponse((response) =>
    response.request().method() === 'POST' && response.url().includes(`/api/ozon/stores/${store.account.id}/sync?`),
  { timeout: e2eResponseTimeout })
  await page.getByRole('button', { name: '同步商品' }).click()
  const sync = await syncResponse
  expect(sync.status()).toBe(200)
  const syncPayload = await sync.json() as { run: { id: string } }
  await expectSyncRun(page, fixture.organizationId, syncPayload.run.id, { status: 'succeeded' })
  const syncToast = page.locator('[data-slot="toast-title"]').filter({ hasText: '同步完成' })
  await expect(syncToast).toBeVisible({ timeout: 5_000 })
  await expect(page.locator('[data-slot="toast-title"]')).toHaveCount(0, { timeout: 8_000 })
  const firstRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-1' })
  await expect(firstRow).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(firstRow.getByTestId('ozon-price-marketing-seller-price').locator('.ozon-metric-value')).toHaveText('15.00 RUB')
  await expect(firstRow.getByTestId('ozon-price-min-price').locator('.ozon-metric-value')).toHaveText('38.50 CNY')
  await expect(firstRow.getByTestId('ozon-price-product-price').locator('.ozon-metric-value')).toHaveText('0.00 USD')
  const sidebarToggle = page.locator('.sidebar-toggle')
  if (await sidebarToggle.getAttribute('aria-label') === '收起侧边栏') await sidebarToggle.click()
  await page.setViewportSize({ width: 1920, height: 1080 })
  await expect(firstRow.locator('.ozon-image-button')).toBeVisible()
  await expect(firstRow.getByRole('button', { name: /Ozon 原始数据/ })).toHaveCount(0)
  const wideGeometry = await page.evaluate(() => {
    const frame = document.querySelector<HTMLElement>('.ozon-table-frame')!
    const table = document.querySelector<HTMLElement>('.ozon-products-table-body-scroll .ozon-products-table')!
    const headerTable = document.querySelector<HTMLElement>('.ozon-products-table-header')!
    const name = headerTable.querySelector<HTMLElement>('thead th:nth-child(1)')!
    const code = headerTable.querySelector<HTMLElement>('thead th:nth-child(2)')!
    const status = table.querySelector<HTMLElement>('tbody tr td:nth-child(3)')!
    const statusHeader = headerTable.querySelector<HTMLElement>('thead th:nth-child(3)')!
    return { frameWidth: frame.clientWidth, tableWidth: table.getBoundingClientRect().width, nameWidth: name.getBoundingClientRect().width, codeWidth: code.getBoundingClientRect().width, statusWidth: status.getBoundingClientRect().width, statusLeft: Number.parseFloat(getComputedStyle(statusHeader).left) }
  })
  expect(wideGeometry.tableWidth).toBe(wideGeometry.frameWidth)
  expect(wideGeometry.nameWidth).toBe(280)
  expect(wideGeometry.codeWidth).toBe(185)
  expect(wideGeometry.statusWidth).toBe(84)
  expect(wideGeometry.statusLeft).toBe(465)
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/item129-ozon-products-list-1920.png') })
  const singleNormalRowGeometry = await firstRow.evaluate((row) => ({
    rowHeight: row.getBoundingClientRect().height,
    isLast: row === row.parentElement?.lastElementChild,
    warningCount: row.querySelectorAll('.ozon-metric-warning-trigger').length,
    priceLines: row.querySelectorAll('.ozon-price-metric .ozon-metric-value').length,
  }))
  expect(singleNormalRowGeometry.warningCount).toBe(0)
  expect(singleNormalRowGeometry.priceLines).toBe(3)
  expect(singleNormalRowGeometry.rowHeight).toBeGreaterThanOrEqual(87)
  expect(singleNormalRowGeometry.rowHeight).toBeLessThanOrEqual(89)

  const nameTrigger = firstRow.getByRole('button', { name: /查看商品 .+ 详情/ })
  await page.setViewportSize({ width: 1440, height: 900 })
  await nameTrigger.click()
  const galleryDialog = page.locator('[data-slot="dialog-popup"]')
  await expect(galleryDialog).toBeVisible()
  await expect.poll(() => galleryDialog.evaluate((element) => Number(getComputedStyle(element).opacity))).toBe(1)
  await expect(galleryDialog.getByText('货号：SYNTH-LIST-1 · Ozon SKU：882001 · 共 9 张')).toBeVisible()
  await expect(galleryDialog.getByRole('button', { name: '下一张图片' })).toBeVisible()
  await expect(galleryDialog.locator('.ozon-gallery-thumbnail')).toHaveCount(9)
  await expect(galleryDialog.getByText('第 1 / 9 张')).toBeVisible()
  const desktopGalleryGeometry = async () => galleryDialog.evaluate((element) => {
    const stage = element.querySelector<HTMLElement>('.ozon-gallery-stage')!
    const thumbnails = element.querySelector<HTMLElement>('.ozon-gallery-thumbnails')!
    const layout = element.querySelector<HTMLElement>('.ozon-gallery-layout')!
    const thumbnailButtons = [...thumbnails.querySelectorAll<HTMLElement>('.ozon-gallery-thumbnail')]
    const stageRect = stage.getBoundingClientRect()
    const thumbnailRect = thumbnails.getBoundingClientRect()
    return {
      panel: element.getBoundingClientRect().toJSON(),
      layout: layout.getBoundingClientRect().toJSON(),
      panelOverflowY: getComputedStyle(element).overflowY,
      thumbnailOverflowY: getComputedStyle(thumbnails).overflowY,
      thumbnailScrollHeight: thumbnails.scrollHeight,
      thumbnailClientHeight: thumbnails.clientHeight,
      thumbnailCount: thumbnailButtons.length,
      visibleThumbnailCount: thumbnailButtons.filter((button) => {
        const rect = button.getBoundingClientRect()
        return rect.top >= thumbnailRect.top && rect.bottom <= thumbnailRect.bottom
      }).length,
      stageAspectError: Math.abs(stageRect.width / stageRect.height - 3 / 4),
      counterVisible: (() => {
        const rect = element.querySelector<HTMLElement>('.ozon-gallery-counter')!.getBoundingClientRect()
        return rect.top >= 0 && rect.bottom <= window.innerHeight
      })(),
      controlsVisible: [...element.querySelectorAll<HTMLElement>('.ozon-gallery-previous, .ozon-gallery-next')].every((control) => {
        const rect = control.getBoundingClientRect()
        return rect.top >= 0 && rect.bottom <= window.innerHeight
      }),
    }
  })
  const gallery1440 = await desktopGalleryGeometry()
  expect(gallery1440.panel.width).toBeLessThanOrEqual(1120)
  expect(gallery1440.panel.height).toBeLessThanOrEqual(810)
  expect(gallery1440.panelOverflowY).toBe('hidden')
  expect(gallery1440.panel.bottom - gallery1440.layout.bottom).toBeLessThanOrEqual(48)
  expect(gallery1440.layout.height).toBeGreaterThan(gallery1440.panel.height * 0.65)
  expect(gallery1440.thumbnailClientHeight).toBeGreaterThan(gallery1440.layout.height * 0.9)
  expect(gallery1440.thumbnailScrollHeight).toBeLessThanOrEqual(gallery1440.thumbnailClientHeight + 1)
  expect(gallery1440.visibleThumbnailCount).toBe(9)
  expect(gallery1440.stageAspectError).toBeLessThanOrEqual(0.04)
  expect(gallery1440.counterVisible).toBe(true)
  expect(gallery1440.controlsVisible).toBe(true)
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/item116-ozon-products-gallery-1440.png') })
  await page.setViewportSize({ width: 1920, height: 1080 })
  const gallery1920 = await desktopGalleryGeometry()
  expect(gallery1920.panel.width).toBeLessThanOrEqual(1120)
  expect(gallery1920.panel.height).toBeLessThanOrEqual(880)
  expect(gallery1920.panel.bottom - gallery1920.layout.bottom).toBeLessThanOrEqual(48)
  expect(gallery1920.layout.height).toBeGreaterThan(gallery1920.panel.height * 0.65)
  expect(gallery1920.thumbnailClientHeight).toBeGreaterThan(gallery1920.layout.height * 0.9)
  expect(gallery1920.thumbnailScrollHeight).toBeLessThanOrEqual(gallery1920.thumbnailClientHeight + 1)
  expect(gallery1920.visibleThumbnailCount).toBe(9)
  expect(gallery1920.stageAspectError).toBeLessThanOrEqual(0.04)
  expect(gallery1920.counterVisible).toBe(true)
  expect(gallery1920.controlsVisible).toBe(true)
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/item116-ozon-products-gallery-1920.png') })
  await page.keyboard.press('ArrowRight')
  await expect(galleryDialog.getByText('第 2 / 9 张')).toBeVisible()
  await expect(galleryDialog.getByRole('button', { name: /第 2 张/ })).toHaveAttribute('aria-pressed', 'true')
  await galleryDialog.getByRole('button', { name: /第 3 张/ }).click()
  await expect(galleryDialog.getByText('第 3 / 9 张')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(galleryDialog).toBeHidden()
  await expect(nameTrigger).toBeFocused()

  const imageTrigger = firstRow.locator('.ozon-image-button')
  await expect(imageTrigger).toHaveAccessibleName(/查看 .+ 的商品图片/)
  await page.setViewportSize({ width: 375, height: 812 })
  // 视口切换会调整主区布局与滚动范围；命中测试前先把首行图片按钮稳定带入视口。
  await imageTrigger.scrollIntoViewIfNeeded()
  await expect(imageTrigger).toBeInViewport()
  const imageHitTest = await imageTrigger.evaluate((button) => {
    const imageBounds = button.getBoundingClientRect()
    const nameTrigger = button.closest('.ozon-product-name-cell')?.querySelector<HTMLElement>('.ozon-product-name-trigger')
    if (!nameTrigger) throw new Error('商品图片按钮缺少对应的商品名详情按钮')
    const nameBounds = nameTrigger.getBoundingClientRect()
    const hitTarget = document.elementFromPoint(imageBounds.left + imageBounds.width / 2, imageBounds.top + imageBounds.height / 2)
    return {
      accessibleName: button.getAttribute('aria-label'),
      hitTargetIsImageButton: hitTarget === button || button.contains(hitTarget),
      nameButtonHitGap: nameBounds.left - imageBounds.right,
    }
  })
  expect(imageHitTest.accessibleName).toMatch(/^查看 .+ 的商品图片$/)
  expect(imageHitTest.hitTargetIsImageButton).toBe(true)
  expect(imageHitTest.nameButtonHitGap).toBeGreaterThanOrEqual(0)
  await imageTrigger.click()
  await expect(galleryDialog).toBeVisible()
  await expect.poll(() => galleryDialog.evaluate((element) => Number(getComputedStyle(element).opacity))).toBe(1)
  const mobileGalleryGeometry = await galleryDialog.evaluate((element) => ({
    width: element.getBoundingClientRect().width,
    viewport: window.innerWidth,
    bottom: element.getBoundingClientRect().bottom,
    columns: getComputedStyle(element.querySelector('.ozon-gallery-layout')).gridTemplateColumns,
    thumbnailDisplay: getComputedStyle(element.querySelector('.ozon-gallery-thumbnails')).display,
    thumbnailScrollWidth: (element.querySelector('.ozon-gallery-thumbnails') as HTMLElement).scrollWidth,
    thumbnailClientWidth: (element.querySelector('.ozon-gallery-thumbnails') as HTMLElement).clientWidth,
    thumbnailCount: element.querySelectorAll('.ozon-gallery-thumbnail').length,
  }))
  expect(mobileGalleryGeometry.width).toBe(375)
  expect(mobileGalleryGeometry.bottom).toBe(812)
  expect(mobileGalleryGeometry.columns.split(' ').length).toBe(1)
  expect(mobileGalleryGeometry.thumbnailDisplay).toBe('flex')
  expect(mobileGalleryGeometry.thumbnailScrollWidth).toBeGreaterThan(mobileGalleryGeometry.thumbnailClientWidth)
  expect(mobileGalleryGeometry.thumbnailCount).toBe(9)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/item116-ozon-products-gallery-375.png') })
  await page.keyboard.press('ArrowRight')
  await expect(galleryDialog.getByText('第 2 / 9 张')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(galleryDialog).toBeHidden()
  await expect(imageTrigger).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(galleryDialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(galleryDialog).toBeHidden()
  await expect(imageTrigger).toBeFocused()

  const noImageRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-2' })
  const noImageNameTrigger = noImageRow.getByRole('button', { name: /查看商品 .+ 详情/ })
  await noImageNameTrigger.click()
  await expect(galleryDialog.getByText('暂无商品图片', { exact: true })).toBeVisible()
  await expect(galleryDialog.getByText('第 0 / 0 张')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(galleryDialog).toBeHidden()
  await expect(noImageNameTrigger).toBeFocused()

  const deduplicatedGalleryRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-3' })
  const deduplicatedGalleryTrigger = deduplicatedGalleryRow.locator('.ozon-image-button')
  const primaryThumbnailUrl = await deduplicatedGalleryTrigger.locator('img').getAttribute('src')
  await deduplicatedGalleryTrigger.click()
  await expect(galleryDialog).toBeVisible()
  await expect(galleryDialog.getByText(/共 8 张/)).toBeVisible()
  await expect(galleryDialog.locator('.ozon-gallery-thumbnail')).toHaveCount(8)
  await expect(galleryDialog.locator('.ozon-gallery-thumbnails')).toHaveClass(/has-many/)
  await expect(galleryDialog.getByRole('button', { name: '主图，第 1 张', exact: true })).toHaveCount(1)
  await expect(galleryDialog.locator('.ozon-gallery-thumbnail span', { hasText: '主图' })).toHaveCount(1)
  await expect(galleryDialog.getByText('第 1 / 8 张')).toBeVisible()
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect.poll(() => galleryDialog.evaluate((element) => Number(getComputedStyle(element).opacity))).toBe(1)
  const eightImageGeometry = await galleryDialog.evaluate((element) => ({
    stageImage: element.querySelector<HTMLImageElement>('.ozon-gallery-stage > img')?.src,
    thumbnailGridColumns: getComputedStyle(element.querySelector<HTMLElement>('.ozon-gallery-thumbnails')!).gridTemplateColumns.split(' ').length,
  }))
  expect(eightImageGeometry.stageImage).toBe(primaryThumbnailUrl)
  expect(eightImageGeometry.thumbnailGridColumns).toBe(3)
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/item135-ozon-products-primary-deduplicated-8.png') })
  await page.keyboard.press('ArrowRight')
  await expect(galleryDialog.getByText('第 2 / 8 张')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(galleryDialog).toBeHidden()

  const mainOnlyRow = page.getByRole('row').filter({ hasText: 'SYNTH-GALLERY-MAIN-ONLY' })
  await mainOnlyRow.locator('.ozon-image-button').click()
  await expect(galleryDialog.getByText(/共 1 张/)).toBeVisible()
  await expect(galleryDialog.locator('.ozon-gallery-thumbnail')).toHaveCount(1)
  await expect(galleryDialog.getByRole('button', { name: '主图，第 1 张', exact: true })).toHaveCount(1)
  await expect(galleryDialog.getByRole('button', { name: '上一张图片' })).toHaveCount(0)
  await expect(galleryDialog.getByRole('button', { name: '下一张图片' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(galleryDialog).toBeHidden()

  const attachmentsOnlyRow = page.getByRole('row').filter({ hasText: 'SYNTH-GALLERY-ATTACHMENTS-ONLY' })
  await attachmentsOnlyRow.locator('.ozon-image-button').click()
  await expect(galleryDialog.getByText(/共 2 张/)).toBeVisible()
  await expect(galleryDialog.locator('.ozon-gallery-thumbnail')).toHaveCount(2)
  await expect(galleryDialog.locator('.ozon-gallery-thumbnail span')).toHaveCount(0)
  await expect(galleryDialog.getByRole('button', { name: '商品图 1，第 1 张', exact: true })).toHaveCount(1)
  await expect(galleryDialog.getByRole('button', { name: '商品图 2，第 2 张', exact: true })).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(galleryDialog).toBeHidden()

  await page.setViewportSize({ width: 375, height: 812 })
  await deduplicatedGalleryTrigger.click()
  const mobileEightImageThumbnails = galleryDialog.locator('.ozon-gallery-thumbnails')
  await expect(mobileEightImageThumbnails).toBeVisible()
  const mobileEightImageScroll = await mobileEightImageThumbnails.evaluate((element) => ({ scrollWidth: element.scrollWidth, clientWidth: element.clientWidth }))
  expect(mobileEightImageScroll.scrollWidth).toBeGreaterThan(mobileEightImageScroll.clientWidth)
  await page.keyboard.press('ArrowRight')
  await expect(galleryDialog.getByText('第 2 / 8 张')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(galleryDialog).toBeHidden()

  const missingPriceRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-2' })
  await expect(missingPriceRow.getByTestId('ozon-price-marketing-seller-price').locator('.ozon-metric-value')).toHaveText('—')
  await expect(missingPriceRow.getByTestId('ozon-price-min-price').locator('.ozon-metric-value')).toHaveText('—')
  await expect(missingPriceRow.getByTestId('ozon-price-product-price').locator('.ozon-metric-value')).toHaveText('—')
  await expect(firstRow.getByTestId('ozon-price-marketing-seller-price').locator('span').first()).toHaveText('卖家营销价：')
  await expect(firstRow.getByTestId('ozon-price-min-price').locator('span').first()).toHaveText('最低价：')
  await expect(firstRow.getByTestId('ozon-price-product-price').locator('span').first()).toHaveText('商品价格：')
  const longPriceRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-3' })
  await expect(longPriceRow.getByTestId('ozon-price-marketing-seller-price').locator('.ozon-metric-value')).toHaveText('1,000.00 CNY')

  const viewportSizes = [
    { width: 1920, height: 1080 },
    { width: 1440, height: 900 },
    { width: 1280, height: 800 },
    { width: 375, height: 812 },
    { width: 320, height: 720 },
  ]
  for (const viewport of viewportSizes) {
    await page.setViewportSize(viewport)
    // 同时检查货号文本、第二列内容边界、相邻冻结列、行高和页面边界。
    const longOfferGeometry = await page.evaluate((longOfferId) => {
      const rows = [...document.querySelectorAll<HTMLElement>('.ozon-products-table tbody tr')]
      const row = rows.find((candidate) => candidate.querySelector('.ozon-code-cell')?.textContent?.includes(longOfferId))
      const codeCell = row?.querySelector<HTMLElement>(':scope > td:nth-child(2)')
      const statusCell = row?.querySelector<HTMLElement>(':scope > td:nth-child(3)')
      const offerText = codeCell?.querySelector<HTMLElement>('.ozon-code-cell > span:first-child')
      if (!row || !codeCell || !statusCell || !offerText) return null
      const range = document.createRange()
      range.selectNodeContents(offerText)
      const lineRects = [...range.getClientRects()].map((rect) => ({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }))
      const codeRect = codeCell.getBoundingClientRect()
      const statusRect = statusCell.getBoundingClientRect()
      const style = getComputedStyle(codeCell)
      const contentBounds = {
        left: codeRect.left + Number.parseFloat(style.paddingLeft),
        right: codeRect.right - Number.parseFloat(style.paddingRight),
        top: codeRect.top + Number.parseFloat(style.paddingTop),
        bottom: codeRect.bottom - Number.parseFloat(style.paddingBottom),
      }
      return {
        visibleText: offerText.textContent,
        lineRects,
        contentBounds,
        statusLeft: statusRect.left,
        codeWidth: codeRect.width,
        rowHeight: row.getBoundingClientRect().height,
        pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        cellFits: codeCell.scrollWidth <= codeCell.clientWidth + 1 && codeCell.scrollHeight <= codeCell.clientHeight + 1,
        frameContainsPagination: Boolean(document.querySelector('.ozon-table-frame')?.contains(document.querySelector('.ozon-pagination'))),
      }
    }, `SYNTH-OFFER-WRAP-${'1234567890'.repeat(14)}`)
    expect(longOfferGeometry).not.toBeNull()
    expect(longOfferGeometry!.visibleText).toBe(`货号：SYNTH-OFFER-WRAP-${'1234567890'.repeat(14)}`)
    expect(longOfferGeometry!.codeWidth).toBe(185)
    expect(longOfferGeometry!.rowHeight).toBeGreaterThanOrEqual(88)
    expect(longOfferGeometry!.lineRects.length).toBeGreaterThan(1)
    expect(longOfferGeometry!.cellFits).toBe(true)
    expect(longOfferGeometry!.lineRects.every((rect) =>
      rect.left >= longOfferGeometry!.contentBounds.left - 1
      && rect.right <= longOfferGeometry!.contentBounds.right + 1
      && rect.top >= longOfferGeometry!.contentBounds.top - 1
      && rect.bottom <= longOfferGeometry!.contentBounds.bottom + 1
      && rect.right <= longOfferGeometry!.statusLeft + 1,
    )).toBe(true)
    expect(longOfferGeometry!.pageFits).toBe(true)
    expect(longOfferGeometry!.frameContainsPagination).toBe(true)
    const columnGeometry = await page.evaluate(() => {
      const table = document.querySelector('.ozon-products-table-body-scroll .ozon-products-table')
      const headers = document.querySelectorAll('.ozon-products-table-header thead th')
      const rows = [...(table?.querySelectorAll('tbody tr') ?? [])]
      const row = rows
        .find((candidate) => candidate.textContent?.includes('SYNTH-LIST-3'))
      const cells = row?.children
      if (!headers || !row || !cells || cells.length < 9) return null
      const statusCell = cells[2] as HTMLElement
      const nameHeader = headers[0] as HTMLElement
      const codeHeader = headers[1] as HTMLElement
      const statusHeader = headers[2] as HTMLElement
      const imageRow = [...table!.querySelectorAll<HTMLElement>('tbody tr')].find((candidate) => candidate.textContent?.includes('SYNTH-LIST-1'))!
      const regularRowBounds = imageRow.getBoundingClientRect()
      const regularRowCells = [...imageRow.querySelectorAll<HTMLElement>(':scope > td')]
      const regularCellStyle = getComputedStyle(regularRowCells[0]!)
      const sharedCellStyle = getComputedStyle(cells[4] as HTMLElement)
      const lastRow = rows.at(-1) as HTMLElement | undefined
      const lastRowPriceValues = [...(lastRow?.querySelectorAll<HTMLElement>('.ozon-price-metric .ozon-metric-value') ?? [])]
      const lastRowPriceLineCounts = lastRowPriceValues.map((value) => {
        const range = document.createRange()
        range.selectNodeContents(value)
        return range.getClientRects().length
      })
      const firstNameCell = imageRow.querySelector<HTMLElement>('.ozon-sticky-name')!
      const thumbnail = firstNameCell.querySelector<HTMLElement>('.ozon-image-button')!
      const thumbnailImage = thumbnail.querySelector<HTMLElement>('img')!
      const nameTrigger = firstNameCell.querySelector<HTMLElement>('.ozon-product-name-trigger')!
      const nameTriggerLabel = nameTrigger.querySelector<HTMLElement>('.ozon-product-name-trigger-label')!
      const thumbnailRect = thumbnail.getBoundingClientRect()
      const thumbnailImageRect = thumbnailImage.getBoundingClientRect()
      const nameCellRect = firstNameCell.getBoundingClientRect()
      const placeholder = [...table!.querySelectorAll<HTMLElement>('tbody .ozon-image-placeholder')].find((candidate) => candidate.closest('tr')?.textContent?.includes('SYNTH-LIST-2'))!
      const placeholderRect = placeholder.getBoundingClientRect()
      const placeholderCellRect = placeholder.closest('.ozon-sticky-name')!.getBoundingClientRect()
      const nameTriggerRect = nameTrigger.getBoundingClientRect()
      const rangeBounds = (element: Element) => {
        const range = document.createRange()
        range.selectNodeContents(element)
        const rect = range.getBoundingClientRect()
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
      }
      const priceCell = cells[4] as HTMLElement
      const priceGroup = priceCell.querySelector<HTMLElement>('.ozon-price-metrics')!
      const priceCellRect = priceCell.getBoundingClientRect()
      const priceCellStyle = getComputedStyle(priceCell)
      const pricePadding = Number.parseFloat(getComputedStyle(priceCell).paddingLeft)
      const priceRightPadding = Number.parseFloat(getComputedStyle(priceCell).paddingRight)
      const priceCellTop = priceCellRect.top + Number.parseFloat(priceCellStyle.paddingTop)
      const priceCellBottom = priceCellRect.bottom - Number.parseFloat(priceCellStyle.paddingBottom)
      const priceLines = [...priceCell.querySelectorAll<HTMLElement>('.ozon-price-metric')]
      const priceLineRects = priceLines.map((line) => {
        const rect = line.getBoundingClientRect()
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, center: (rect.left + rect.right) / 2 }
      })
      const priceLabels = priceLines.map((line) => rangeBounds(line.querySelector('span')!))
      const priceValueElements = priceLines.map((line) => line.querySelector<HTMLElement>('.ozon-metric-value')!)
      const priceValues = priceValueElements.map((value) => rangeBounds(value))
      const priceValueLineCounts = priceValueElements.map((value) => {
        const range = document.createRange()
        range.selectNodeContents(value)
        return range.getClientRects().length
      })
      const metricColumns = [5, 6, 7, 8].map((index) => {
        const cell = cells[index] as HTMLElement
        const rect = cell.getBoundingClientRect()
        const style = getComputedStyle(cell)
        const left = rect.left + Number.parseFloat(style.paddingLeft)
        const right = rect.right - Number.parseFloat(style.paddingRight)
        const top = rect.top + Number.parseFloat(style.paddingTop)
        const bottom = rect.bottom - Number.parseFloat(style.paddingBottom)
        const metricCell = cell.querySelector<HTMLElement>('.ozon-metric-cell')!
        const itemRects = [...metricCell.children].map((child) => child.getBoundingClientRect())
        const contentLeft = Math.min(...itemRects.map((item) => item.left))
        const contentRight = Math.max(...itemRects.map((item) => item.right))
        const contentTop = Math.min(...itemRects.map((item) => item.top))
        const contentBottom = Math.max(...itemRects.map((item) => item.bottom))
        const header = rangeBounds(headers[index]!)
        const headerCell = headers[index]!.getBoundingClientRect()
        const headerStyle = getComputedStyle(headers[index]!)
        return {
          cellCenter: (left + right) / 2,
          headerCenter: (header.left + header.right) / 2,
          valueCenter: (contentLeft + contentRight) / 2,
          cellCenterY: (top + bottom) / 2,
          headerCellCenterY: (headerCell.top + Number.parseFloat(headerStyle.paddingTop) + headerCell.bottom - Number.parseFloat(headerStyle.paddingBottom)) / 2,
          headerTextCenterY: (header.top + header.bottom) / 2,
          valueCenterY: (contentTop + contentBottom) / 2,
        }
      })
      const priceCellBounds = { left: priceCellRect.left + pricePadding, right: priceCellRect.right - priceRightPadding }
      const priceGroupRect = priceGroup.getBoundingClientRect()
      const priceGroupCenterOffset = Math.abs((priceGroupRect.left + priceGroupRect.right) / 2 - (priceCellBounds.left + priceCellBounds.right) / 2)
      const priceGroupCenterYOffset = Math.abs((priceGroupRect.top + priceGroupRect.bottom) / 2 - (priceCellTop + priceCellBottom) / 2)
      const labelValueGaps = priceLabels.map((label, index) => priceValues[index]!.left - label.right)
      const priceTitle = rangeBounds(headers[4]!)
      return {
        pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        tableWidth: table!.getBoundingClientRect().width,
        columnCount: headers.length,
        rowCellCount: cells.length,
        columnWidths: [...headers].map((header) => header.getBoundingClientRect().width),
        regularRowHeight: regularRowBounds.height,
        regularRowIsLast: imageRow === rows.at(-1),
        longPriceRowHeight: row.getBoundingClientRect().height,
        regularCellPadding: [regularCellStyle.paddingTop, regularCellStyle.paddingRight, regularCellStyle.paddingBottom, regularCellStyle.paddingLeft],
        regularCellFontSize: regularCellStyle.fontSize,
        regularCellLineHeight: regularCellStyle.lineHeight,
        sharedCellPadding: [sharedCellStyle.paddingTop, sharedCellStyle.paddingRight, sharedCellStyle.paddingBottom, sharedCellStyle.paddingLeft],
        sharedCellFontSize: sharedCellStyle.fontSize,
        sharedCellLineHeight: sharedCellStyle.lineHeight,
        lastRowHeight: lastRow?.getBoundingClientRect().height ?? 0,
        lastRowIsNormal: Boolean(lastRow)
          && !lastRow!.querySelector('.ozon-metric-warning-trigger')
          && lastRowPriceLineCounts.length === 3
          && lastRowPriceLineCounts.every((lineCount) => lineCount <= 1),
        statusWidth: statusCell.getBoundingClientRect().width,
        nameWidth: nameHeader.getBoundingClientRect().width,
        codeWidth: codeHeader.getBoundingClientRect().width,
        statusPosition: getComputedStyle(statusHeader).position,
        statusLeft: getComputedStyle(statusHeader).left,
        nameStickyLeft: getComputedStyle(headers[0]!).left,
        codeStickyLeft: getComputedStyle(headers[1]!).left,
        frozenWidth: statusHeader.getBoundingClientRect().right - headers[0]!.getBoundingClientRect().left,
        thumbnailWidth: thumbnailRect.width,
        thumbnailHeight: thumbnailRect.height,
        thumbnailAspectRatio: thumbnailRect.width / thumbnailRect.height,
        thumbnailOuterInset: { left: thumbnailRect.left - nameCellRect.left, top: thumbnailRect.top - nameCellRect.top, bottom: nameCellRect.bottom - thumbnailRect.bottom },
        thumbnailInnerInset: { left: thumbnailImageRect.left - thumbnailRect.left, right: thumbnailRect.right - thumbnailImageRect.right, top: thumbnailImageRect.top - thumbnailRect.top, bottom: thumbnailRect.bottom - thumbnailImageRect.bottom },
        placeholderWidth: placeholderRect.width,
        placeholderHeight: placeholderRect.height,
        placeholderOuterInset: { left: placeholderRect.left - placeholderCellRect.left, top: placeholderRect.top - placeholderCellRect.top, bottom: placeholderCellRect.bottom - placeholderRect.bottom },
        imageNameHitTargetGap: nameTriggerRect.left - thumbnailRect.right,
        imageNameGap: nameTriggerLabel.getBoundingClientRect().left - thumbnailRect.right,
        imageObjectFit: getComputedStyle(thumbnailImage).objectFit,
        priceColumnWidth: priceCellRect.width,
        priceValueFits: priceValueElements.every((value) => value.scrollWidth <= value.clientWidth),
        priceValueLineCounts,
        priceCellBounds,
        priceGroupBounds: { top: priceGroupRect.top, bottom: priceGroupRect.bottom },
        priceCellVerticalBounds: { top: priceCellTop, bottom: priceCellBottom },
        priceGroupCenterOffset,
        priceGroupCenterYOffset,
        priceCellLeft: priceCell.getBoundingClientRect().left + pricePadding,
        priceCellRight: priceCellBounds.right,
        priceTitle,
        priceTitleCenterOffset: Math.abs((priceTitle.left + priceTitle.right) / 2 - (priceCellBounds.left + priceCellBounds.right) / 2),
        priceLabels,
        priceValues,
        priceLineRects,
        labelValueGaps,
        metricColumns,
      }
    })
    expect(columnGeometry).not.toBeNull()
    expect(columnGeometry!.pageFits).toBe(true)
    expect(columnGeometry!.statusWidth).toBe(84)
    expect(columnGeometry!.nameWidth).toBe(280)
    expect(columnGeometry!.codeWidth).toBe(185)
    expect(columnGeometry!.columnCount).toBe(12)
    expect(columnGeometry!.rowCellCount).toBe(12)
    expect(columnGeometry!.columnWidths.slice(0, 11)).toEqual([280, 185, 84, 180, 240, 120, 80, 80, 100, 110, 127])
    expect(columnGeometry!.columnWidths[11]).toBeGreaterThanOrEqual(120)
    expect(Math.abs(columnGeometry!.columnWidths.reduce((total, width) => total + width, 0) - columnGeometry!.tableWidth)).toBeLessThanOrEqual(1)
    expect(columnGeometry!.regularRowHeight).toBeGreaterThanOrEqual(87)
    expect(columnGeometry!.regularRowHeight).toBeLessThanOrEqual(89)
    expect(columnGeometry!.longPriceRowHeight).toBeGreaterThanOrEqual(88)
    expect(columnGeometry!.regularCellPadding).toEqual(['6px', '12px', '6px', '12px'])
    expect(columnGeometry!.regularCellFontSize).toBe('13px')
    expect(columnGeometry!.regularCellLineHeight).toBe('17.55px')
    expect(columnGeometry!.sharedCellPadding).toEqual(['6px', '12px', '6px', '12px'])
    expect(columnGeometry!.sharedCellFontSize).toBe('13px')
    expect(columnGeometry!.sharedCellLineHeight).toBe('17.55px')
    if (columnGeometry!.lastRowIsNormal) {
      expect(columnGeometry!.lastRowHeight).toBeGreaterThanOrEqual(87)
      expect(columnGeometry!.lastRowHeight).toBeLessThanOrEqual(89)
    }
    expect(columnGeometry!.thumbnailWidth).toBe(48)
    expect(columnGeometry!.thumbnailHeight).toBe(64)
    expect(columnGeometry!.thumbnailAspectRatio).toBeCloseTo(0.75, 3)
    expect(Math.abs(columnGeometry!.thumbnailOuterInset.left - 12)).toBeLessThanOrEqual(1)
    expect(Math.abs(columnGeometry!.thumbnailOuterInset.top - columnGeometry!.thumbnailOuterInset.bottom)).toBeLessThanOrEqual(1)
    for (const inset of Object.values(columnGeometry!.thumbnailInnerInset)) expect(Math.abs(inset)).toBeLessThanOrEqual(1.5)
    expect(columnGeometry!.placeholderWidth).toBe(48)
    expect(columnGeometry!.placeholderHeight).toBe(64)
    expect(Math.abs(columnGeometry!.placeholderOuterInset.left - 12)).toBeLessThanOrEqual(1)
    expect(Math.abs(columnGeometry!.placeholderOuterInset.top - columnGeometry!.placeholderOuterInset.bottom)).toBeLessThanOrEqual(1)
    expect(columnGeometry!.imageNameHitTargetGap).toBeGreaterThanOrEqual(0)
    expect(columnGeometry!.imageNameGap).toBeCloseTo(8, 0)
    expect(columnGeometry!.imageObjectFit).toBe('contain')
    if (viewport.width > 640) {
      expect(columnGeometry!.statusPosition).toBe('sticky')
      expect(columnGeometry!.statusLeft).toBe('465px')
      expect(columnGeometry!.nameStickyLeft).toBe('0px')
      expect(columnGeometry!.codeStickyLeft).toBe('280px')
      expect(columnGeometry!.frozenWidth).toBe(549)
    } else {
      expect(columnGeometry!.statusPosition).toBe('static')
    }
    expect(columnGeometry!.priceColumnWidth).toBeGreaterThanOrEqual(238)
    expect(columnGeometry!.priceColumnWidth).toBeLessThanOrEqual(242)
    expect(columnGeometry!.priceValueFits).toBe(true)
    expect(columnGeometry!.priceValueLineCounts[0]).toBe(1)
    expect(columnGeometry!.priceValueLineCounts.slice(1).every((count) => count > 1)).toBe(true)
    expect(columnGeometry!.priceGroupCenterOffset).toBeLessThanOrEqual(2)
    expect(columnGeometry!.priceGroupCenterYOffset).toBeLessThanOrEqual(2)
    expect(columnGeometry!.priceGroupBounds.top).toBeGreaterThanOrEqual(columnGeometry!.priceCellVerticalBounds.top - 2)
    expect(columnGeometry!.priceGroupBounds.bottom).toBeLessThanOrEqual(columnGeometry!.priceCellVerticalBounds.bottom + 2)
    expect(columnGeometry!.priceLabels).toHaveLength(3)
    expect(columnGeometry!.priceValues).toHaveLength(3)
    expect(columnGeometry!.priceLineRects).toHaveLength(3)
    expect(columnGeometry!.priceTitleCenterOffset).toBeLessThanOrEqual(2)
    for (let index = 1; index < columnGeometry!.priceLabels.length; index += 1) {
      expect(Math.abs(columnGeometry!.priceLabels[index]!.right - columnGeometry!.priceLabels[0]!.right)).toBeLessThanOrEqual(2)
      expect(Math.abs(columnGeometry!.priceValues[index]!.left - columnGeometry!.priceValues[0]!.left)).toBeLessThanOrEqual(2)
    }
    for (const gap of columnGeometry!.labelValueGaps) {
      expect(Math.abs(gap - 6)).toBeLessThanOrEqual(2)
    }
    for (const row of columnGeometry!.priceLineRects) {
      expect(Math.abs(row.center - (columnGeometry!.priceCellBounds.left + columnGeometry!.priceCellBounds.right) / 2)).toBeLessThanOrEqual(2)
      expect(row.left).toBeGreaterThanOrEqual(columnGeometry!.priceCellBounds.left - 2)
      expect(row.right).toBeLessThanOrEqual(columnGeometry!.priceCellBounds.right + 2)
    }
    expect(columnGeometry!.priceValues.every((value) => value.left >= columnGeometry!.priceCellBounds.left - 2 && value.right <= columnGeometry!.priceCellBounds.right + 2)).toBe(true)
    for (const column of columnGeometry!.metricColumns) {
      expect(Math.abs(column.headerCenter - column.cellCenter)).toBeLessThanOrEqual(2)
      expect(Math.abs(column.valueCenter - column.cellCenter)).toBeLessThanOrEqual(2)
      expect(Math.abs(column.headerTextCenterY - column.headerCellCenterY)).toBeLessThanOrEqual(2)
      expect(Math.abs(column.valueCenterY - column.cellCenterY)).toBeLessThanOrEqual(2)
    }
  }

  // 调整侧栏和视口宽度时，表格帧保持在主内容边界内，分页仍是帧的最后一项。
  const sidebarToggleForTable = page.locator('.sidebar-toggle')
  for (const width of [1280, 900]) {
    await page.setViewportSize({ width, height: 900 })
    for (const expanded of [true, false]) {
      const currentlyExpanded = await sidebarToggleForTable.getAttribute('aria-label') === '收起侧边栏'
      if (currentlyExpanded !== expanded) await sidebarToggleForTable.click()
      const geometry = await page.evaluate(() => {
        const frame = document.querySelector<HTMLElement>('.ozon-table-frame')!
        const scroller = frame.querySelector<HTMLElement>('.ozon-products-table-body-scroll [data-slot="table-container"]')!
        const pagination = frame.querySelector<HTMLElement>('.ozon-pagination')!
        const main = document.querySelector<HTMLElement>('.main-column')!
        const frameRect = frame.getBoundingClientRect()
        const mainRect = main.getBoundingClientRect()
        const rail = frame.querySelector<HTMLElement>('.table-horizontal-scrollbar')
        const thumb = rail?.querySelector<HTMLElement>('.table-horizontal-scrollbar-thumb')
        return { frameLeft: frameRect.left, frameRight: frameRect.right, mainLeft: mainRect.left, mainRight: mainRect.right, scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth, railPresent: Boolean(rail), railHeight: rail?.getBoundingClientRect().height ?? 0, thumbHeight: thumb?.getBoundingClientRect().height ?? 0, paginationIsFinalChild: frame.lastElementChild === pagination, paginationInsideFrame: frame.contains(pagination), outerScrollbarCount: document.querySelectorAll('.ozon-viewport-scrollbar').length }
      })
      expect(geometry.frameLeft).toBeGreaterThanOrEqual(geometry.mainLeft - 1)
      expect(geometry.frameRight).toBeLessThanOrEqual(geometry.mainRight + 1)
      expect(geometry.scrollWidth).toBeGreaterThan(geometry.clientWidth + 1)
      expect(geometry.railPresent).toBe(geometry.scrollWidth > geometry.clientWidth)
      expect(geometry.railHeight).toBeGreaterThanOrEqual(6)
      expect(geometry.railHeight).toBeLessThanOrEqual(10)
      expect(geometry.thumbHeight).toBe(geometry.railHeight)
      expect(geometry.paginationIsFinalChild).toBe(true)
      expect(geometry.paginationInsideFrame).toBe(true)
      expect(geometry.outerScrollbarCount).toBe(0)
    }
  }
  await page.setViewportSize({ width: 375, height: 812 })
  const mobileMenu = page.locator('.mobile-menu')
  await expect(mobileMenu).toBeVisible()
  if (await mobileMenu.getAttribute('aria-expanded') === 'true') await mobileMenu.click()
  await expect(page.locator('#sidebar')).toHaveAttribute('aria-hidden', 'true')
  const mobileFrameGeometry = await page.evaluate(() => {
    const frame = document.querySelector<HTMLElement>('.ozon-table-frame')!
    const scroller = frame.querySelector<HTMLElement>('.ozon-products-table-body-scroll [data-slot="table-container"]')!
    const pagination = frame.querySelector<HTMLElement>('.ozon-pagination')!
    return { overflow: scroller.scrollWidth > scroller.clientWidth + 1, paginationInsideFrame: frame.contains(pagination), paginationIsFinalChild: frame.lastElementChild === pagination, outerScrollbarCount: document.querySelectorAll('.ozon-viewport-scrollbar').length, documentFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth }
  })
  expect(mobileFrameGeometry.overflow).toBe(true)
  expect(mobileFrameGeometry.paginationInsideFrame).toBe(true)
  expect(mobileFrameGeometry.paginationIsFinalChild).toBe(true)
  expect(mobileFrameGeometry.outerScrollbarCount).toBe(0)
  expect(mobileFrameGeometry.documentFits).toBe(true)

  let skuSearchCalls = 0
  let forceNoEffectiveSkus = false
  await page.route('**/api/ozon/skus?*', async (route) => {
    skuSearchCalls += 1
    const query = new URL(route.request().url()).searchParams.get('q') ?? ''
    if (query === `no-match-${suffix}` || (forceNoEffectiveSkus && query === '')) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ skus: [] }) })
      return
    }
    if (skuSearchCalls === 1) {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'synthetic_sku_search_failure' }) })
      return
    }
    if (skuSearchCalls === 2) await new Promise((resolve) => setTimeout(resolve, 600))
    await route.continue()
  })
  const waitForSkuSearch = (query: string) => page.waitForResponse((response) => {
    const url = new URL(response.url())
    return response.request().method() === 'GET'
      && url.pathname === '/api/ozon/skus'
      && url.searchParams.get('q') === query
  }, { timeout: e2eResponseTimeout })

  const linkButton = firstRow.getByRole('button', { name: '关联 SKU' })
  await expectCossOutlineMappingButton(page, linkButton)
  await expectKeyboardFocusRing(page, linkButton)
  await expect(firstRow.getByRole('button', { name: /Ozon 原始数据/ })).toHaveCount(0)
  await linkButton.click()
  const drawer = page.locator('.ozon-mapping-drawer')
  await expect(drawer).toBeVisible()
  await expect(drawer.getByRole('heading', { name: '关联商品SKU' })).toBeVisible()
  await expect(drawer.getByText('一个 Ozon 商品最多关联一个当前有效的商品SKU。')).toBeVisible()
  await expect(drawer.locator('.ozon-sku-results-error')).toBeVisible()
  await expect(drawer.locator('.ozon-sku-results-error')).toContainText('重试')
  await expect.poll(() => drawer.evaluate((element) => element.contains(document.activeElement))).toBe(true)

  const retry = drawer.locator('.ozon-sku-results-error').getByRole('button', { name: '重试' })
  await retry.evaluate((button) => (button as HTMLButtonElement).click())
  await expect(drawer.getByRole('status')).toContainText('正在加载 SKU…')
  const resultsList = drawer.locator('.ozon-sku-options')
  await expect(resultsList).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(drawer.getByRole('radiogroup', { name: '商品SKU' })).toBeVisible()
  await expect.poll(() => resultsList.evaluate((element) => (element as HTMLElement).scrollHeight > (element as HTMLElement).clientHeight)).toBe(true)
  expect(await drawer.getByRole('radiogroup', { name: '商品SKU' }).locator('label').count()).toBeGreaterThanOrEqual(10)

  const skuSearch = drawer.getByLabel('搜索当前组织内的有效 SKU')
  const noMatchSearch = waitForSkuSearch(`no-match-${suffix}`)
  await skuSearch.fill(`no-match-${suffix}`)
  expect((await noMatchSearch).status()).toBe(200)
  await expect(drawer.locator('.ozon-sku-results-empty')).toContainText('没有找到匹配的 SKU')
  const clearedSearch = waitForSkuSearch('')
  await skuSearch.fill('')
  expect((await clearedSearch).status()).toBe(200)
  await expect(drawer.getByRole('radiogroup')).toBeVisible()

  // 共享合成组织可能积累超过后端默认 50 条 SKU，不能依赖新建夹具恰好出现在首屏；
  // 用唯一 SKU 编码过滤出目标项完成选择，再清空搜索恢复完整列表供后续抽屉视口滚动断言。
  const skuOption = page.locator(`input[name="ozon-linked-sku"][value="${skus[0]!.id}"]`)
  const targetSearch = waitForSkuSearch(skus[0]!.sku_code)
  await skuSearch.fill(skus[0]!.sku_code)
  expect((await targetSearch).status()).toBe(200)
  await expect(drawer.getByRole('radiogroup').locator('label')).toHaveCount(1, { timeout: e2eResponseTimeout })
  await expect(skuOption).toBeVisible({ timeout: e2eResponseTimeout })
  await skuOption.check()
  const resetAfterSelect = waitForSkuSearch('')
  await skuSearch.fill('')
  expect((await resetAfterSelect).status()).toBe(200)
  await expect(drawer.getByRole('radiogroup')).toBeVisible()
  const saveButton = drawer.getByRole('button', { name: '保存关联' })
  await saveButton.focus()
  await page.keyboard.press('Tab')
  const afterTab = await drawer.evaluate((element) => ({
    inside: element.contains(document.activeElement),
    focusVisible: document.activeElement instanceof HTMLElement && document.activeElement.matches(':focus-visible'),
  }))
  expect(afterTab.inside).toBe(true)
  expect(afterTab.focusVisible).toBe(true)
  await page.keyboard.press('Shift+Tab')
  await expect(saveButton).toBeFocused()

  for (const viewport of viewportSizes) {
    await page.setViewportSize(viewport)
    const drawerGeometry = await drawer.evaluate((element) => {
      const bounds = element.getBoundingClientRect()
      const header = element.querySelector<HTMLElement>('[data-slot="drawer-header"]')!.getBoundingClientRect()
      const panel = element.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!.getBoundingClientRect()
      const footer = element.querySelector<HTMLElement>('[data-slot="drawer-footer"]')!.getBoundingClientRect()
      const list = element.querySelector<HTMLElement>('.ozon-sku-options')!
      return {
        left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom,
        headerTop: header.top, panelBottom: panel.bottom, footerTop: footer.top, footerBottom: footer.bottom,
        listScrolls: list.scrollHeight > list.clientHeight,
        pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        viewportWidth: document.documentElement.clientWidth,
        viewportHeight: document.documentElement.clientHeight,
      }
    })
    expect(drawerGeometry.left).toBeGreaterThanOrEqual(-1)
    expect(drawerGeometry.right).toBeLessThanOrEqual(viewport.width + 1)
    expect(drawerGeometry.top).toBeGreaterThanOrEqual(-1)
    expect(drawerGeometry.bottom).toBeLessThanOrEqual(viewport.height + 1)
    expect(drawerGeometry.headerTop).toBeGreaterThanOrEqual(-1)
    expect(drawerGeometry.panelBottom).toBeLessThanOrEqual(drawerGeometry.footerTop + 1)
    expect(drawerGeometry.footerBottom).toBeLessThanOrEqual(drawerGeometry.viewportHeight + 1)
    expect(drawerGeometry.viewportWidth).toBeLessThanOrEqual(viewport.width)
    expect(drawerGeometry.pageFits).toBe(true)
    expect(drawerGeometry.listScrolls).toBe(true)
  }

  await page.setViewportSize({ width: 1440, height: 900 })
  const saveTargetSearch = waitForSkuSearch(skus[0]!.sku_code)
  await skuSearch.fill(skus[0]!.sku_code)
  expect((await saveTargetSearch).status()).toBe(200)
  await expect(drawer.getByRole('radiogroup').locator('label')).toHaveCount(1, { timeout: e2eResponseTimeout })
  await expect(skuOption).toBeVisible({ timeout: e2eResponseTimeout })
  await skuOption.check()
  const mappingResponse = waitForMappingResponse(page, store.account.id)
  await drawer.getByRole('button', { name: '保存关联' }).click()
  expect((await mappingResponse).status()).toBe(200)
  await expect(drawer).toBeHidden()
  const editButton = firstRow.getByRole('button', { name: '查看/修改' })
  await expect(editButton).toBeVisible()
  await expectCossOutlineMappingButton(page, editButton)
  await expectKeyboardFocusRing(page, editButton)
  await editButton.click()
  await expect(drawer).toBeVisible()
  await expect(drawer.locator('.ozon-drawer-summary-grid')).toContainText(skus[0]!.sku_code)
  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()
  await expect(editButton).toBeFocused()

  const secondRow = page.getByRole('row').filter({ hasText: 'SYNTH-LIST-2' })
  const secondLinkButton = secondRow.getByRole('button', { name: '关联 SKU' })
  await expect(secondLinkButton).toBeVisible()
  forceNoEffectiveSkus = true
  await secondLinkButton.click()
  await expect(drawer.locator('.ozon-sku-results-empty')).toContainText('没有可关联的有效 SKU')
  await expect(drawer.getByRole('radiogroup')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()
  await expect(secondLinkButton).toBeFocused()
})
