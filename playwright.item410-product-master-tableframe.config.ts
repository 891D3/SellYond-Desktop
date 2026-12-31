import { defineConfig, devices } from '@playwright/test'

/** 独立预览使用独立端口，避免触碰运行中的主应用与其他 Item 410 预览。 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'item410-product-master-tableframe.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4182', trace: 'retain-on-failure', ...devices['Desktop Chrome'] },
  webServer: {
    command: 'node apps/web/node_modules/vite/bin/vite.js preview --config apps/web/vite.item410-product-master-preview.config.ts --host 127.0.0.1 --port 4182',
    url: 'http://127.0.0.1:4182/previews/item410-product-master/',
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
})
