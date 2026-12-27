import { defineConfig } from '@playwright/test'
import baseConfig from './playwright.config.js'

const webPort = process.env.SELLYOND_E2E_WEB_PORT ?? '4174'
const webOrigin = `http://127.0.0.1:${webPort}`

/** M2 UI-only verification deliberately skips the database-writing shared globalSetup. */
export default defineConfig({
  ...baseConfig,
  globalSetup: undefined,
  testMatch: ['item336-ozon-keywords-m2.spec.ts', 'item336-ozon-keywords-m2-real-db.spec.ts'],
  outputDir: './test-results/item336-m3-playwright-output',
  reporter: 'list',
  use: { ...baseConfig.use, trace: 'off' },
  webServer: [{
    command: `cd apps/web && node ./node_modules/vite/bin/vite.js --host 127.0.0.1 --port ${webPort}`,
    url: webOrigin,
    reuseExistingServer: false,
    timeout: 30_000,
    env: { SELLYOND_E2E_API_PORT: process.env.SELLYOND_E2E_API_PORT ?? '8790' },
  }],
})
