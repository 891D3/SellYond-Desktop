import { defineConfig, devices } from '@playwright/test'

/** Item 402 使用 Vite preview 和合成桌面 IPC 检查 Ozon 表格滚动。 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'item402-online-products-scroll-preview.spec.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4202', trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'pnpm --filter @sellyond/web preview --host 127.0.0.1 --port 4202 --strictPort',
    url: 'http://127.0.0.1:4202',
    reuseExistingServer: false,
    timeout: 30_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 2_000 },
  },
})
