import { expect, test, type Page } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

type Fixture = { admin: { email: string; password: string }; organizationId: string }

async function login(page: Page) {
  const fixture = JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
  await page.goto('/')
  await page.getByLabel('邮箱').fill(fixture.admin.email)
  await page.getByLabel('密码').fill(fixture.admin.password)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: 15_000 })
  return fixture.organizationId
}

async function screenshotPage(page: Page, name: string, width: number) {
  await page.screenshot({ path: resolve(process.cwd(), `test-results/item332-batch2/${name}.png`), fullPage: width > 640 })
}

async function screenshotViewport(page: Page, name: string) {
  await page.screenshot({ path: resolve(process.cwd(), `test-results/item332-batch2/${name}.png`), fullPage: false })
}

async function measure(page: Page, route: string, viewport: number) {
  return page.evaluate(({ route, viewport }) => {
    const bounds = (selector: string) => {
      const element = [...document.querySelectorAll<HTMLElement>(selector)].find((candidate) => candidate.getBoundingClientRect().height > 0)
      if (!element) return null
      const rect = element.getBoundingClientRect()
      return { height: rect.height, centerX: rect.left + rect.width / 2, centerY: rect.top + rect.height / 2 }
    }
    const visible = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].filter((element) => element.getBoundingClientRect().height > 0)
    const controls = visible('[data-slot="pagination-bar-controls"] [data-slot="pagination-link"], [data-slot="pagination-bar-controls"] [data-slot="pagination-previous"], [data-slot="pagination-bar-controls"] [data-slot="pagination-next"]')
    return {
      route,
      viewport,
      paginationBar: bounds('[data-slot="pagination-bar"]'),
      paginationControls: bounds('[data-slot="pagination-bar-controls"]'),
      paginationLinkHeights: [...new Set(controls.map((element) => Math.round(element.getBoundingClientRect().height * 100) / 100))],
      compactFieldShells: visible('[data-size="compact"][data-slot="input-group"], [data-size="compact"][data-slot="input-control"], [data-size="compact"][data-slot="select-trigger"]')
        .filter((element) => !(element.dataset.slot === 'input-control' && element.closest('[data-slot="input-group"]')))
        .map((element) => ({ slot: element.dataset.slot, height: Math.round(element.getBoundingClientRect().height * 100) / 100, centerY: Math.round((element.getBoundingClientRect().top + element.getBoundingClientRect().height / 2) * 100) / 100, innerInputHeight: element.querySelector<HTMLElement>('[data-slot="input"]')?.getBoundingClientRect().height ?? null })),
      compactFieldHeights: [...new Set(visible('[data-size="compact"][data-slot="input-group"], [data-size="compact"][data-slot="input-control"], [data-size="compact"][data-slot="select-trigger"]')
        .filter((element) => !(element.dataset.slot === 'input-control' && element.closest('[data-slot="input-group"]')))
        .map((element) => Math.round(element.getBoundingClientRect().height * 100) / 100))],
      compactInnerInputHeights: [...new Set(visible('[data-size="compact"][data-slot="input-group"], [data-size="compact"][data-slot="input-control"]')
        .filter((element) => !(element.dataset.slot === 'input-control' && element.closest('[data-slot="input-group"]')))
        .map((element) => element.querySelector<HTMLElement>('[data-slot="input"]')?.getBoundingClientRect().height)
        .filter((height): height is number => height !== undefined && height > 0).map((height) => Math.round(height * 100) / 100))],
      compactButtonHeights: [...new Set(visible('[data-slot="button"][data-size="compact"]').map((element) => Math.round(element.getBoundingClientRect().height * 100) / 100))],
      channelConnectButtons: visible('.channel-workspace [data-slot="button"][data-size="compact"]')
        .filter((element) => /连接|新增店铺/.test(element.textContent ?? '')).map((element) => ({ text: element.textContent?.trim(), height: Math.round(element.getBoundingClientRect().height * 100) / 100, centerY: Math.round((element.getBoundingClientRect().top + element.getBoundingClientRect().height / 2) * 100) / 100 })),
      channelRowNavigationHeights: visible('.channel-account-row').map((element) => Math.round(element.getBoundingClientRect().height * 100) / 100),
      workbenchQuickEntryLinks: visible('.workbench-complete-name [data-slot="button"]').map((element) => ({ text: element.textContent?.trim(), height: Math.round(element.getBoundingClientRect().height * 100) / 100, variant: element.getAttribute('data-variant'), size: element.getAttribute('data-size'), className: element.className })),
      appClass: document.querySelector('.app')?.className ?? null,
      sidebarVisibility: document.querySelector<HTMLElement>('.sidebar') ? getComputedStyle(document.querySelector<HTMLElement>('.sidebar')!).visibility : null,
      sidebarTransform: document.querySelector<HTMLElement>('.sidebar') ? getComputedStyle(document.querySelector<HTMLElement>('.sidebar')!).transform : null,
      innerWidth: window.innerWidth,
      viewportOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    }
  }, { route, viewport })
}

async function expectPaginationSlotsNotOverlapping(page: Page, selector: string) {
  const overlaps = await page.locator(selector).evaluate((bar) => {
    const slots = ['[data-slot="pagination-bar-start"]', '[data-slot="pagination-bar-end"]', '[data-slot="pagination-bar-controls"]']
      .map((slot) => bar.querySelector<HTMLElement>(slot))
      .filter((element): element is HTMLElement => Boolean(element))
      .map((element) => ({ slot: element.dataset.slot, rect: element.getBoundingClientRect() }))
      .filter(({ rect }) => rect.width > 0 && rect.height > 0)
    const overlaps: string[] = []
    for (let left = 0; left < slots.length; left += 1) {
      for (let right = left + 1; right < slots.length; right += 1) {
        const a = slots[left]!.rect
        const b = slots[right]!.rect
        if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) overlaps.push(`${slots[left]!.slot}/${slots[right]!.slot}`)
      }
    }
    return overlaps
  })
  expect(overlaps).toEqual([])
}

test('Item 332 Batch 2 pages use compact controls and capture requested visual states', async ({ page }) => {
  test.setTimeout(120_000)
  const organizationId = await login(page)
  const outputDirectory = resolve(process.cwd(), 'test-results/item332-batch2')
  await mkdir(outputDirectory, { recursive: true })

  // 真实应用 API 准备合成商品，确保商品分页栏及每页数量选择器进入截图。
  const suffix = randomBytes(6).toString('hex')
  const creation = await page.evaluate(async ({ organizationId, suffix }) => {
    const statuses: number[] = []
    for (let index = 0; index < 21; index += 1) {
      const response = await fetch(`/api/organizations/${organizationId}/products`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: `E2E Item332 Batch2 ${suffix} ${index + 1}`, sourceKey: `e2e-item332-batch2-${suffix}-${index + 1}`, skus: [{}] }),
      })
      statuses.push(response.status)
      if (!response.ok) break
    }
    return statuses
  }, { organizationId, suffix })
  expect(creation).toHaveLength(21)
  expect(creation.every((status) => status === 201)).toBe(true)

  const measurements: unknown[] = []
  const routes = [
    ['catalog', '商品主数据'],
    ['suppliers', '供应商主数据'],
    ['channels', '店铺主数据'],
    ['workbench', '工作台'],
  ] as const

  for (const [route, heading] of routes) {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`/#${route}`)
    await expect(page.getByRole('tabpanel', { name: heading })).toBeVisible()
    await expect(page.locator('[data-testid="loading-status"]')).toHaveCount(0)
    if (route === 'catalog') {
      const pageSize = page.getByRole('combobox', { name: '每页条数' })
      await pageSize.click()
      await page.getByRole('option', { name: '10 条' }).click()
      await expect(pageSize).toContainText('10 条')
    }
    await page.locator('.main-column').evaluate((element) => { (element as HTMLElement).scrollTop = 0 })
    await screenshotPage(page, `${route}-1440-light`, 1440)
    measurements.push(await measure(page, route, 1440))
    const compact = await measure(page, route, 1440)
    expect(compact.compactFieldHeights.every((height) => Math.abs(height - 28) <= 0.5), `${route} compact outer visible field shell height`).toBe(true)
    expect(compact.compactInnerInputHeights.every((height) => Math.abs(height - 26) <= 0.5), `${route} compact inner input height must stay inside the 28px outer shell`).toBe(true)
    expect(compact.compactButtonHeights.every((height) => Math.abs(height - 32) <= 0.5), `${route} compact button height`).toBe(true)
    if (route === 'channels') expect(compact.channelConnectButtons.every(({ height }) => Math.abs(height - 32) <= 0.5), 'channel text actions use 32px compact buttons').toBe(true)
    if (route === 'workbench' && compact.workbenchQuickEntryLinks.length > 0) expect(compact.workbenchQuickEntryLinks.every(({ className }) => className.includes('h-auto') && className.includes('p-0')), 'workbench text links remain card navigation, not action buttons').toBe(true)

    if (route === 'catalog') {
      await expect(page.getByRole('combobox', { name: '每页条数' })).toBeVisible()
      expect(await page.getByTestId('catalog-pagination').locator('[data-slot="pagination-link"]').count()).toBeGreaterThanOrEqual(4)
      const geometry = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-testid="catalog-pagination"]')!
        const controls = bar.querySelector<HTMLElement>('[data-slot="pagination-bar-controls"]')!
        const barRect = bar.getBoundingClientRect()
        const controlsRect = controls.getBoundingClientRect()
        return Math.abs((barRect.top + barRect.height / 2) - (controlsRect.top + controlsRect.height / 2))
      })
      expect(geometry).toBeLessThanOrEqual(1)
      await expectPaginationSlotsNotOverlapping(page, '[data-testid="catalog-pagination"]')
      await page.locator('.main-column').evaluate((element) => { (element as HTMLElement).scrollTop = (element as HTMLElement).scrollHeight })
      await screenshotViewport(page, 'catalog-pagination-1440-light')
    }

    await page.setViewportSize({ width: 375, height: 900 })
    await page.reload()
    await expect(page.getByRole('tabpanel', { name: heading })).toBeVisible()
    await expect(page.locator('[data-testid="loading-status"]')).toHaveCount(0)
    await expect.poll(() => page.locator('.sidebar').evaluate((sidebar) => getComputedStyle(sidebar).visibility)).toBe('hidden')
    await page.locator('.main-column').evaluate((element) => { (element as HTMLElement).scrollTop = 0 })
    await screenshotPage(page, `${route}-375-light`, 375)
    measurements.push(await measure(page, route, 375))
    if (route === 'catalog') {
      expect(await page.getByTestId('catalog-pagination').locator('[data-slot="pagination-link"]').count()).toBeGreaterThanOrEqual(4)
      const mobile = await page.getByTestId('catalog-pagination').evaluate((bar) => {
        const rect = bar.getBoundingClientRect()
        const controls = bar.querySelector<HTMLElement>('[data-slot="pagination-bar-controls"]')!.getBoundingClientRect()
        return { barHeight: rect.height, centered: Math.abs((controls.left + controls.width / 2) - (rect.left + rect.width / 2)) <= 1 }
      })
      expect(mobile.barHeight).toBeGreaterThan(48)
      expect(mobile.centered).toBe(true)
      await expectPaginationSlotsNotOverlapping(page, '[data-testid="catalog-pagination"]')
      await page.locator('.main-column').evaluate((element) => { (element as HTMLElement).scrollTop = (element as HTMLElement).scrollHeight })
      await screenshotViewport(page, 'catalog-pagination-375-light')
    }
  }

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/#channels')
  await page.reload()
  await expect(page.getByRole('tabpanel', { name: '店铺主数据' })).toBeVisible()
  await page.getByRole('button', { name: '新增店铺' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.waitForTimeout(250)
  const channelInputHeights = await page.getByRole('dialog').locator('[data-slot="input-control"]').evaluateAll((controls) => controls.map((control) => control.getBoundingClientRect().height))
  expect(channelInputHeights.length).toBe(3)
  expect(channelInputHeights.every((height) => Math.abs(height - 28) <= 0.5)).toBe(true)
  await screenshotPage(page, 'channels-dialog-1440-light', 1440)
  await page.getByRole('dialog').getByRole('button', { name: '取消' }).click()

  await page.goto('/#catalog')
  await page.getByRole('button', { name: '新建商品' }).click()
  const productDialog = page.getByRole('dialog')
  await expect(productDialog).toBeVisible()
  await page.waitForTimeout(250)
  const productInputHeights = await productDialog.locator('[data-slot="input-control"]').evaluateAll((controls) => controls.filter((control) => (control as HTMLElement).getBoundingClientRect().height > 0).map((control) => control.getBoundingClientRect().height))
  expect(productInputHeights.length).toBeGreaterThan(0)
  expect(productInputHeights.every((height) => Math.abs(height - 28) <= 0.5)).toBe(true)
  await productDialog.getByRole('button', { name: '关闭' }).click()

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/#suppliers')
  await page.reload()
  await page.getByRole('button', { name: '新建供应商' }).click()
  const supplierDialog = page.getByRole('dialog')
  await expect(supplierDialog).toBeVisible()
  await page.waitForTimeout(250)
  const supplierInputHeights = await supplierDialog.locator('[data-slot="input-control"], [data-slot="select-trigger"], [data-slot="input-group"]').evaluateAll((controls) => controls.filter((control) => (control as HTMLElement).getBoundingClientRect().height > 0).map((control) => control.getBoundingClientRect().height))
  expect(supplierInputHeights.length).toBeGreaterThan(0)
  expect(supplierInputHeights.every((height) => Math.abs(height - 28) <= 0.5), `supplier dialog heights: ${supplierInputHeights.join(',')}`).toBe(true)
  await supplierDialog.getByRole('button', { name: '关闭' }).click()
  await expect(supplierDialog).toHaveCount(0)
  await page.waitForTimeout(250)

  await page.goto('/#suppliers')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('tabpanel', { name: '供应商主数据' })).toBeVisible()
  await page.locator('html').evaluate((element) => element.classList.add('dark'))
  await page.waitForTimeout(100)
  await screenshotPage(page, 'suppliers-1440-dark', 1440)
  await page.locator('html').evaluate((element) => element.classList.remove('dark'))
  await page.setViewportSize({ width: 1280, height: 900 })
  await screenshotPage(page, 'suppliers-1280-light', 1280)

  await writeFile(resolve(outputDirectory, 'geometry.json'), `${JSON.stringify(measurements, null, 2)}\n`)
})
