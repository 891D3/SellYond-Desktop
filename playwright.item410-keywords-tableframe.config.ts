import { defineConfig, devices } from '@playwright/test'

/** 独立预览端口运行关键词页面几何验证，不访问共享应用或测试数据库。 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'item410-keywords-tableframe.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4185', trace: 'retain-on-failure', ...devices['Desktop Chrome'] },
  webServer: {
    command: 'node apps/web/node_modules/vite/bin/vite.js preview --config apps/web/vite.item410-keywords-preview.config.ts --host 127.0.0.1 --port 4185',
    url: 'http://127.0.0.1:4185/previews/item410-keywords/',
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
})
