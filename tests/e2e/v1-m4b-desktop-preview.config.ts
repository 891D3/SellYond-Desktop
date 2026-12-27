import { defineConfig, devices } from '@playwright/test'
import { resolve } from 'node:path'

const webPort = '4184'
const origin = `http://127.0.0.1:${webPort}`

export default defineConfig({
  testDir: '.',
  testMatch: 'v1-m4b-desktop-preview.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: { baseURL: origin, ...devices['Desktop Chrome'] },
  webServer: {
    command: `node ./node_modules/vite/bin/vite.js --host 127.0.0.1 --port ${webPort}`,
    cwd: resolve(process.cwd(), 'apps/web'),
    url: origin,
    reuseExistingServer: false,
    timeout: 30_000,
  },
})
