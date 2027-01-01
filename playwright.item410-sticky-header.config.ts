import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'item410-sticky-header-cross-browser.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4174', trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: [
    {
      command: 'node apps/web/node_modules/vite/bin/vite.js preview --config apps/web/vite.item414-preview.config.ts --host 127.0.0.1 --port 4178',
      url: 'http://127.0.0.1:4178/previews/item414-online-products/',
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    {
      command: 'node apps/web/node_modules/vite/bin/vite.js preview --config apps/web/vite.item410-preview.config.ts --host 127.0.0.1 --port 4179',
      url: 'http://127.0.0.1:4179/previews/item410-ozon-orders/',
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    {
      command: 'node apps/web/node_modules/vite/bin/vite.js preview --config apps/web/vite.item411-preview.config.ts --host 127.0.0.1 --port 4180',
      url: 'http://127.0.0.1:4180/previews/item411-suppliers/',
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    {
      command: 'node apps/web/node_modules/vite/bin/vite.js preview --config apps/web/vite.item410-product-master-preview.config.ts --host 127.0.0.1 --port 4182',
      url: 'http://127.0.0.1:4182/previews/item410-product-master/',
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    {
      command: 'node apps/web/node_modules/vite/bin/vite.js preview --config apps/web/vite.item410-preview.config.ts --host 127.0.0.1 --port 4174',
      url: 'http://127.0.0.1:4174/previews/item410-ozon-orders/',
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    {
      command: 'node apps/web/node_modules/vite/bin/vite.js preview --config apps/web/vite.item410-procurement-preview.config.ts --host 127.0.0.1 --port 4183',
      url: 'http://127.0.0.1:4183/previews/item410-procurement/',
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    {
      command: 'node apps/web/node_modules/vite/bin/vite.js preview --config apps/web/vite.item410-keywords-preview.config.ts --host 127.0.0.1 --port 4185',
      url: 'http://127.0.0.1:4185/previews/item410-keywords/',
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
  ],
})
