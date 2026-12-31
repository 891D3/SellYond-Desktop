import { defineConfig, devices } from '@playwright/test'

/** 实际 AppShell 关键词归因页在 Chromium/WebKit 中验证单页与多页 footer 契约。 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'item410-keyword-attribution-pagination.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4185', trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: {
    command: 'node apps/web/node_modules/vite/bin/vite.js preview --config apps/web/vite.item410-keywords-preview.config.ts --host 127.0.0.1 --port 4185',
    url: 'http://127.0.0.1:4185/previews/item410-keywords/',
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
})
