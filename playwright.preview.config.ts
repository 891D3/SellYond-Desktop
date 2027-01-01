import { defineConfig, devices } from '@playwright/test'

/** 运行已构建的静态预览，只验证本地 IPC mock 与 React 页面。 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'procurement-rust-ipc-projection.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: process.env.SELLYOND_PREVIEW_ORIGIN ?? 'http://127.0.0.1:4179',
    trace: 'off',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
})
