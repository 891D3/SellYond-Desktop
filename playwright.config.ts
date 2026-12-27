import { defineConfig, devices } from '@playwright/test'
import { randomBytes } from 'node:crypto'

// 允许本地已有开发服务占用默认端口时，为 E2E 启动一组隔离服务。
const webPort = process.env.SELLYOND_E2E_WEB_PORT ?? '4174'
const apiPort = process.env.SELLYOND_E2E_API_PORT ?? '8790'
const webOrigin = `http://127.0.0.1:${webPort}`
const apiOrigin = `http://127.0.0.1:${apiPort}`
// 局域网 VM 没有 GPU，软件渲染和远程数据库请求更慢；仅该环境放宽等待，不放宽断言。
const configuredAssertionTimeout = process.env.SELLYOND_E2E_ASSERTION_TIMEOUT_MS
  ? Number(process.env.SELLYOND_E2E_ASSERTION_TIMEOUT_MS)
  : undefined
// 每次 E2E 运行临时生成测试密钥，只传入本机 Node API 子进程，不写入文件或输出日志。
const e2eCredentialKey = randomBytes(32).toString('base64')
const e2eAltchaSigningSecret = randomBytes(32).toString('base64url')
const e2eInviteCodeEncryptionKey = randomBytes(32).toString('hex')
// globalSetup 与隔离 API 共用本轮合成密钥；密钥不写文件、不输出日志。
process.env.INVITE_CODE_ENCRYPTION_KEY = e2eInviteCodeEncryptionKey

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  globalSetup: './tests/e2e/global-setup.ts',
  reporter: 'list',
  use: {
    baseURL: webOrigin,
    // 未配置时保留 Playwright 原生 action/navigation 行为，避免改变托管 CI 语义。
    ...(configuredAssertionTimeout ? {
      actionTimeout: configuredAssertionTimeout,
      navigationTimeout: configuredAssertionTimeout,
    } : {}),
    trace: 'retain-on-failure',
  },
  ...(configuredAssertionTimeout ? { expect: { timeout: configuredAssertionTimeout } } : {}),
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'node scripts/e2e-ozon-stub.mjs',
      url: 'http://127.0.0.1:8791/health',
      reuseExistingServer: false,
      timeout: 30_000,
      name: 'Ozon E2E adapter',
      env: { SELLYOND_E2E_OZON_STUB_PORT: '8791' },
    },
    {
      command: `cd apps/web && node ./node_modules/vite/bin/vite.js --host 127.0.0.1 --port ${webPort}`,
      url: webOrigin,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { SELLYOND_E2E_API_PORT: apiPort },
    },
    {
      command: 'pnpm --filter @sellyond/server start',
      url: `${apiOrigin}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 2_000 },
      name: 'Node API',
      env: {
        NODE_ENV: 'development',
        SELLYOND_E2E_OBJECT_STORAGE: 'memory',
        PORT: apiPort,
        APP_ORIGIN: webOrigin,
        API_ORIGIN: 'https://auth-test.example.invalid',
        ENABLE_SOURCE_DIAGNOSTICS: 'false',
        MCP_OAUTH_CLIENT_ID: 'sellyond-e2e-client',
        MCP_OAUTH_CLIENT_NAME: 'SellYond E2E Agent',
        MCP_OAUTH_REDIRECT_URIS: 'http://127.0.0.1:3333/callback',
        SYSTEM_MANAGER_EMAILS: 'sellyond-e2e-admin@example.com',
        SELLYOND_E2E_OZON_API_ORIGIN: 'http://127.0.0.1:8791',
        SELLYOND_E2E_EMAIL_STUB: 'true',
        EMAIL_VERIFICATION_DISABLED: process.env.SELLYOND_E2E_EMAIL_VERIFICATION_DISABLED ?? 'false',
        SELLYOND_E2E_CAPTCHA_STUB: 'true',
        ALTCHA_HMAC_SECRET: e2eAltchaSigningSecret,
        ALIYUN_CAPTCHA_ACCESS_KEY_ID: 'synthetic-e2e-access-id',
        ALIYUN_CAPTCHA_ACCESS_KEY_SECRET: 'synthetic-e2e-access-secret-not-valid-for-cloud',
        ALIYUN_CAPTCHA_SCENE_ID: 'synthetic-e2e-scene',
        ALIYUN_CAPTCHA_PREFIX: 'synthetic-e2e-prefix',
        CHANNEL_CREDENTIALS_ENCRYPTION_KEY_V1: e2eCredentialKey,
        CHANNEL_CREDENTIALS_ENCRYPTION_ACTIVE_VERSION: '1',
        INVITE_CODE_ENCRYPTION_KEY: e2eInviteCodeEncryptionKey,
      },
    },
  ],
})
