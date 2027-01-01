import { defineConfig, devices } from '@playwright/test'

/** PR #381 只启动静态 Web 预览并用合成 IPC 验证桌面 Ozon 商品/订单桥接。 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'pr381-desktop-ozon-bridge.spec.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4179', trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'pnpm --filter @sellyond/web preview --host 127.0.0.1 --port 4179 --strictPort',
    url: 'http://127.0.0.1:4179',
    reuseExistingServer: false,
    timeout: 30_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 2_000 },
  },
})
