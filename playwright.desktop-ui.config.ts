import { defineConfig, devices } from '@playwright/test'

/** 不依赖数据库的桌面 UI 合成预览；业务/API 端到端继续使用 playwright.config.ts。 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: ['item358-desktop-ui.spec.ts', 'item368-desktop-preview.spec.ts'],
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4175', trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'pnpm --filter @sellyond/web preview --host 127.0.0.1 --port 4175 --strictPort',
    url: 'http://127.0.0.1:4175',
    reuseExistingServer: false,
    timeout: 30_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 2_000 },
  },
})
