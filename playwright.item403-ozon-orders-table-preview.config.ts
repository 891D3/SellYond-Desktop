import { defineConfig, devices } from '@playwright/test'

/** Item 403 的桌面合成订单预览，独立于共享 E2E 端口运行。 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'item403-ozon-orders-table-preview.spec.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4203', trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'pnpm --filter @sellyond/web preview --host 127.0.0.1 --port 4203 --strictPort',
    url: 'http://127.0.0.1:4203',
    reuseExistingServer: false,
    timeout: 30_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 2_000 },
  },
})
