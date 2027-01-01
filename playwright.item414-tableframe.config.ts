import { defineConfig, devices } from '@playwright/test'

const origin = 'http://127.0.0.1:4178'

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'item414-tableframe-v2.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: { baseURL: origin, ...devices['Desktop Chrome'], trace: 'retain-on-failure' },
  webServer: {
    command: 'node apps/web/node_modules/vite/bin/vite.js preview --config apps/web/vite.item414-preview.config.ts --host 127.0.0.1 --port 4178',
    url: `${origin}/previews/item414-online-products/`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
})
