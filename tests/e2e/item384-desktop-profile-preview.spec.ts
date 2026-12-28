import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-384-review-screenshots')

/** 提供最小桌面 IPC 外观，让预览只验证 UI，不连接服务端或数据库。 */
async function setupDesktop(page: import('@playwright/test').Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.addInitScript(() => {
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async () => ({}) } } })
  })
}

test('Item 384 removes the redundant desktop account menu in light and dark previews', async ({ page }) => {
  await mkdir(screenshots, { recursive: true })
  await setupDesktop(page)

  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme })
    await page.goto('/?desktop=1#workbench')
    await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), theme === 'dark')

    await expect(page.locator('#app-shell')).toBeVisible()
    await expect(page.getByTestId('profile-menu-trigger')).toHaveCount(0)
    await expect(page.locator('.top-actions [data-slot="avatar"]')).toHaveCount(0)
    await expect(page.locator('.top-actions')).not.toContainText('桌面用户')
    await expect(page.locator('.top-actions')).not.toContainText('桌面应用')
    await expect(page.locator('.top-actions .user-chevron')).toHaveCount(0)
    await expect(page.getByRole('menu', { name: '个人菜单' })).toHaveCount(0)

    await page.screenshot({ path: resolve(screenshots, `desktop-workbench-1440-${theme}.png`), fullPage: true, animations: 'disabled' })
  }
})
