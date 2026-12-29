import { defineConfig } from '@playwright/test'

/** 仅启动 Vite 供 Desktop Preview UI/IPC mock 测试使用，不连接 Node API 或数据库。 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'item-408-procurement-supplier-import.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:5199',
    browserName: 'chromium',
    headless: true,
  },
  webServer: {
    command: 'pnpm --filter @sellyond/web exec vite --host 127.0.0.1 --port 5199 --strictPort',
    url: 'http://127.0.0.1:5199',
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
})
