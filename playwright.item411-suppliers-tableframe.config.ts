import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'item411-suppliers-tableframe.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4180', trace: 'retain-on-failure', ...devices['Desktop Chrome'] },
  webServer: {
    command: 'node apps/web/node_modules/vite/bin/vite.js preview --config apps/web/vite.item411-preview.config.ts --host 127.0.0.1 --port 4180',
    url: 'http://127.0.0.1:4180/previews/item411-suppliers/',
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
})
