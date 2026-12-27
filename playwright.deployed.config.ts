import { defineConfig, devices } from '@playwright/test'

const baseURL = process.env.DSH_DEPLOYMENT_URL?.trim()
if (!baseURL) throw new Error('DSH_DEPLOYMENT_URL 未配置')

const url = new URL(baseURL)
if (url.protocol !== 'https:' || url.origin !== baseURL) {
  throw new Error('DSH_DEPLOYMENT_URL 必须是不含路径的 HTTPS Origin')
}

/**
 * 部署后检查直接访问已发布环境，不启动本地 Web、API 或 Worker。
 * DSH Agent 会在工作流中执行该配置，并自行判断失败是否需要创建 Issue。
 */
export default defineConfig({
  testDir: './tests/deployed',
  // DSH 的事件流和冒烟日志位于 test-results/dsh。部署测试使用独立目录，
  // 避免 Playwright 在启动时清理整个 test-results 并删除本轮审计证据。
  outputDir: './test-results/playwright-deployed',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  // 冷启动期间注册请求实测可超过 6 秒，Playwright 默认断言超时仅 5 秒；
  // 15 秒为部署后断言留出网络抖动余量，同时真实故障仍会在有限窗口内失败。
  expect: { timeout: 15_000 },
  reporter: [
    ['line'],
    ['html', { outputFolder: 'playwright-report/dsh', open: 'never' }],
  ],
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
})
