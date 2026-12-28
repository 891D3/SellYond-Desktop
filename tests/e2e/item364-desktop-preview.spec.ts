import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-364-review-screenshots')

test('Item 364 store environment badges render in both themes', async ({ page }) => {
  await mkdir(screenshots, { recursive: true })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
  const apiRequests: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/')) apiRequests.push(request.url())
  })
  await page.addInitScript(() => {
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
      if (command === 'config_get_desktop_settings') return { stores: [
        { id: 'synthetic-production', name: 'Item 364 合成正式门店', clientId: 'synthetic-prod-8421', clientSecretMasked: '****7K2M', environment: 'production' },
        { id: 'synthetic-testing', name: 'Item 364 合成测试门店', clientId: 'synthetic-test-7635', clientSecretMasked: '****4P9Q', environment: 'testing' },
      ], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test', updaterStatus: '合成预览' }
      if (command === 'mcp_get_status') return { enabled: false, bindHost: '127.0.0.1', port: 17890, tokenConfigured: false }
      return {}
    } } } })
  })

  await page.goto('/?desktop=1#desktop-settings')
  await expect(page.getByRole('heading', { name: '桌面应用设置', exact: true })).toBeVisible()
  const cards = page.locator('.desktop-settings-store')
  await expect(cards).toHaveCount(2)
  let lightBackgrounds: string[] = []

  for (const [theme, screenshot] of [
    ['light', 'desktop-settings-stores-1440-light.png'],
    ['dark', 'desktop-settings-stores-1440-dark.png'],
  ] as const) {
    if (theme === 'dark') {
      await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' })
      await page.evaluate(() => document.documentElement.classList.add('dark'))
    }
    const production = cards.filter({ hasText: 'Item 364 合成正式门店' })
    const testing = cards.filter({ hasText: 'Item 364 合成测试门店' })
    const productionBadge = production.locator('.desktop-settings-environment-badge')
    const testingBadge = testing.locator('.desktop-settings-environment-badge')
    await expect(productionBadge).toHaveText('正式环境')
    await expect(productionBadge).toHaveClass(/bg-success\/8/)
    await expect(testingBadge).toHaveText('测试环境')
    await expect(testingBadge).toHaveClass(/bg-warning\/8/)

    const backgrounds: string[] = []
    for (const badge of [productionBadge, testingBadge]) {
      const style = await badge.evaluate((element) => {
        const computed = getComputedStyle(element)
        return { height: computed.height, paddingLeft: computed.paddingLeft, paddingRight: computed.paddingRight, radius: computed.borderRadius, fontSize: computed.fontSize, fontWeight: computed.fontWeight, borderWidth: computed.borderWidth, backgroundColor: computed.backgroundColor, color: computed.color }
      })
      expect(style).toMatchObject({ height: '20px', paddingLeft: '7px', paddingRight: '7px', radius: '5px', fontSize: '11px', fontWeight: '500', borderWidth: '0px' })
      expect(style.backgroundColor).not.toBe('rgba(0, 0, 0, 0)')
      expect(style.color).not.toBe('')
      backgrounds.push(style.backgroundColor)
      const order = await badge.evaluate((element) => {
        const siblings = [...element.parentElement!.children]
        return siblings.indexOf(element) < siblings.findIndex((sibling) => sibling instanceof HTMLElement && sibling.innerText.includes('编辑'))
      })
      expect(order).toBe(true)
    }
    if (theme === 'light') lightBackgrounds = backgrounds
    else expect(backgrounds).not.toEqual(lightBackgrounds)
    await page.screenshot({ path: resolve(screenshots, screenshot), fullPage: true, animations: 'disabled' })
  }
  expect(apiRequests).toEqual([])
})
