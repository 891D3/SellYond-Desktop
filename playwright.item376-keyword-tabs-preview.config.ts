import { defineConfig, devices } from '@playwright/test'

/** Item 376 的隔离静态预览只运行关键词页签视觉 E2E。 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'item376-keyword-tabs-preview.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4180', ...devices['Desktop Chrome'] },
  webServer: [{
    command: 'pnpm --filter @sellyond/web preview --host 127.0.0.1 --port 4180 --strictPort',
    url: 'http://127.0.0.1:4180',
    reuseExistingServer: false,
    timeout: 30_000,
  }],
})
