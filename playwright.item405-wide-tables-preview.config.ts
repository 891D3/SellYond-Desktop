import { defineConfig, devices } from '@playwright/test'

/** Item 405 使用 Vite preview 与纯合成桌面 IPC 数据核对两张宽表。 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'item405-wide-tables-preview.spec.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4205', trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'pnpm --filter @sellyond/web preview --host 127.0.0.1 --port 4205 --strictPort',
    url: 'http://127.0.0.1:4205',
    reuseExistingServer: false,
    timeout: 30_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 2_000 },
  },
})
