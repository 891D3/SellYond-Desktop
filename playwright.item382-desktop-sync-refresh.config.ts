import { defineConfig, devices } from '@playwright/test'

/** item 382 只启动静态 Web 预览，用合成 IPC 验证同步成功后列表/计数/最近同步自动刷新。 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'item382-desktop-sync-refresh.spec.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4181', trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'pnpm --filter @sellyond/web preview --host 127.0.0.1 --port 4181 --strictPort',
    url: 'http://127.0.0.1:4181',
    reuseExistingServer: false,
    timeout: 30_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 2_000 },
  },
})
