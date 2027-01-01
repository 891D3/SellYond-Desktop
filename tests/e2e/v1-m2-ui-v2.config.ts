import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: '.',
  testMatch: 'v1-m2-ui-v2-smoke.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4175', ...devices['Desktop Chrome'] },
  webServer: {
    command: 'cd ../../apps/web && node ./node_modules/vite/bin/vite.js --host 127.0.0.1 --port 4175',
    url: 'http://127.0.0.1:4175',
    reuseExistingServer: false,
    timeout: 30_000,
    env: { SELLYOND_E2E_API_PORT: '8792' },
  },
})
