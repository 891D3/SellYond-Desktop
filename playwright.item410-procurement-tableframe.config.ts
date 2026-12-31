import { defineConfig, devices } from '@playwright/test'

/** 使用独立 preview 端口，不连接共享主服务或测试数据库。 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'item410-procurement-tableframe.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4183', trace: 'retain-on-failure', ...devices['Desktop Chrome'] },
  webServer: {
    command: 'node apps/web/node_modules/vite/bin/vite.js preview --config apps/web/vite.item410-procurement-preview.config.ts --host 127.0.0.1 --port 4183',
    url: 'http://127.0.0.1:4183/previews/item410-procurement/',
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
})
