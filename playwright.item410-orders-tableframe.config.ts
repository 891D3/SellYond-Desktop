import { defineConfig, devices } from '@playwright/test'

const origin = 'http://127.0.0.1:4179'

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'item410-ozon-orders-tableframe.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: { baseURL: origin, ...devices['Desktop Chrome'], trace: 'retain-on-failure' },
  webServer: {
    command: 'node apps/web/node_modules/vite/bin/vite.js preview --config apps/web/vite.item410-preview.config.ts --host 127.0.0.1 --port 4179',
    url: `${origin}/previews/item410-ozon-orders/`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
})
