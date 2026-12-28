import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-376-review-screenshots')

/** 用最小合成桌面 IPC 数据渲染关键词页；预览只通过 Vite 静态构建，不连接 API 或数据库。 */
async function setupDesktopPreview(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
  await page.addInitScript(() => {
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
      if (command === 'config_get_desktop_settings') return { stores: [{ id: 'synthetic-item-376-store', name: 'Item 376 合成门店', clientId: '****3761', clientSecretMasked: '****3762', environment: 'testing' }], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test', updaterStatus: '合成预览' }
      if (command === 'keyword_sku_view' || command === 'keyword_query_view' || command === 'keyword_order_view' || command === 'keyword_translation_view' || command === 'keyword_serp_view' || command === 'keyword_batch_view' || command === 'keyword_run_view' || command === 'keyword_job_view') return { items: [] }
      if (command === 'keyword_store_list') return { items: [{ id: 'synthetic-item-376-store', name: 'Item 376 合成门店' }] }
      return {}
    } } } })
  })
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme })
  await page.evaluate((isDark) => document.documentElement.classList.toggle('dark', isDark), theme === 'dark')
}

test('Item 376 keyword segmented tabs keep a visible selected pill in light and dark desktop previews', async ({ page }) => {
  test.setTimeout(60_000)
  await mkdir(screenshots, { recursive: true })
  await setupDesktopPreview(page)
  const measuredStyles: Array<Record<string, string | number>> = []

  for (const theme of ['light', 'dark'] as const) {
    await page.goto('/?desktop=1#ozon-keywords')
    await expect(page.getByTestId('ozon-keywords')).toBeVisible()
    await setTheme(page, theme)

    for (const view of ['overview', 'attribution', 'keyword'] as const) {
      const tab = page.getByTestId(`keyword-view-${view}`)
      await tab.click()
      await expect(tab).toHaveAttribute('aria-selected', 'true')
      await expect.poll(() => tab.evaluate((element) => {
        const probe = document.createElement('span')
        probe.style.color = 'var(--foreground)'
        element.append(probe)
        const foreground = getComputedStyle(probe).color
        probe.remove()
        return getComputedStyle(element).color === foreground
      }), `${theme} ${view} selected text transition`).toBe(true)
      const measurements = await tab.evaluate((element) => {
        const list = element.closest<HTMLElement>('[data-slot="tabs-list"]')!
        const tabStyle = getComputedStyle(element)
        const listStyle = getComputedStyle(list)
        const foregroundProbe = document.createElement('span')
        foregroundProbe.style.color = 'var(--foreground)'
        element.append(foregroundProbe)
        const foreground = getComputedStyle(foregroundProbe).color
        foregroundProbe.remove()
        return {
          listHeight: list.getBoundingClientRect().height,
          listPadding: listStyle.padding,
          listRadius: listStyle.borderTopLeftRadius,
          listBackground: listStyle.backgroundColor,
          tabHeight: element.getBoundingClientRect().height,
          tabRadius: tabStyle.borderTopLeftRadius,
          tabFontSize: tabStyle.fontSize,
          tabFontWeight: tabStyle.fontWeight,
          tabBackground: tabStyle.backgroundColor,
          tabColor: tabStyle.color,
          foreground,
          tabBorder: tabStyle.borderTopColor,
        }
      })
      expect(measurements.listHeight, `${theme} ${view} outer height`).toBe(32)
      expect(measurements.listPadding, `${theme} ${view} outer padding`).toBe('2px')
      expect(measurements.listRadius, `${theme} ${view} outer radius`).toBe('8px')
      expect(measurements.tabHeight, `${theme} ${view} selected height`).toBe(28)
      expect(measurements.tabRadius, `${theme} ${view} selected radius`).toBe('6px')
      expect(measurements.tabFontSize, `${theme} ${view} selected font size`).toBe('12px')
      expect(measurements.tabFontWeight, `${theme} ${view} selected font weight`).toBe('500')
      expect(measurements.tabBackground, `${theme} ${view} selected background`).not.toBe(measurements.listBackground)
      expect(measurements.tabColor, `${theme} ${view} selected text`).toBe(measurements.foreground)
      if (theme === 'light') expect(measurements.tabBackground, `${view} selected surface is white`).toBe('rgb(255, 255, 255)')
      if (theme === 'dark') expect(measurements.tabBorder, `${view} selected border is visible against its surface`).not.toBe(measurements.tabBackground)
      measuredStyles.push({ theme, view, listBackground: measurements.listBackground, selectedBackground: measurements.tabBackground, selectedColor: measurements.tabColor, selectedBorder: measurements.tabBorder, listHeight: measurements.listHeight, selectedHeight: measurements.tabHeight })

      if (theme === 'light' && view === 'overview') await page.screenshot({ path: resolve(screenshots, 'keyword-tabs-overview-1440-light.png'), fullPage: true, animations: 'disabled' })
      if (theme === 'light' && view === 'attribution') await page.screenshot({ path: resolve(screenshots, 'keyword-tabs-attribution-1440-light.png'), fullPage: true, animations: 'disabled' })
      if (theme === 'dark' && view === 'keyword') await page.screenshot({ path: resolve(screenshots, 'keyword-tabs-trajectory-1440-dark.png'), fullPage: true, animations: 'disabled' })
    }
  }
  await writeFile(resolve(screenshots, 'computed-tab-styles.json'), `${JSON.stringify({ viewport: '1440x900', measurements: measuredStyles }, null, 2)}\n`)
})
