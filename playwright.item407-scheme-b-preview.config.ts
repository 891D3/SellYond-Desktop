import { defineConfig, devices } from '@playwright/test'

/** Item 407 使用 Vite preview 与合成桌面数据检查全局表格滚动条。 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'item407-scheme-b-preview.spec.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4207', trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'pnpm --filter @sellyond/web preview --host 127.0.0.1 --port 4207 --strictPort',
    url: 'http://127.0.0.1:4207',
    reuseExistingServer: false,
    timeout: 30_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 2_000 },
  },
})
