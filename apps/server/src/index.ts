import { serve } from '@hono/node-server'
import { createApp, ozonClientOptionsFromRuntime } from './app.js'
import { runtimeConfigFromEnvironment } from './config.js'
import { Database } from './db.js'
import { CapabilityService } from './capability-service.js'
import { OzonClient } from './ozon-client.js'
import { OzonCredentialProvider } from './ozon-credential-provider.js'
import { OzonOrdersService } from './ozon-orders-service.js'
import { installGracefulShutdown } from './graceful-shutdown.js'

const runtime = runtimeConfigFromEnvironment(process.env)
const database = new Database(runtime)
// CI 与本机 E2E 只替换阿里云 OSS 远程依赖；该开关仅允许在开发模式启用。
const useE2EObjectStorage = process.env.SELLYOND_E2E_OBJECT_STORAGE === 'memory'
if (useE2EObjectStorage && runtime.environment !== 'development') {
  throw new Error('内存对象存储仅允许在 development 环境用于 E2E')
}
const objectStorage = useE2EObjectStorage
  ? new (await import('./e2e-object-storage.js')).E2EObjectStorage()
  : undefined
const verificationCodes = new Map<string, string>()
const emailSender = runtime.e2eVerificationEmailStub
  ? { sendVerification: async (email: string, code: string) => { verificationCodes.set(email.trim().toLowerCase(), code) } }
  : undefined
const app = createApp(runtime, {
  database,
  objectStorage,
  emailSender,
  readE2eVerificationCode: runtime.e2eVerificationEmailStub
    ? (email) => verificationCodes.get(email.trim().toLowerCase())
    : undefined,
})

let scheduleTimer: ReturnType<typeof setInterval> | null = null
if (runtime.ozonOrderAutoSyncRuntimeEnabled) {
  const capabilities = new CapabilityService(database)
  const credentials = new OzonCredentialProvider(database, runtime, capabilities)
  const orders = new OzonOrdersService(database, capabilities, credentials, new OzonClient(ozonClientOptionsFromRuntime(runtime)))
  scheduleTimer = setInterval(() => {
    void orders.tickAutoSync(true).catch((error: unknown) => {
      console.error('[ozon_order_auto_sync_tick_failed]', error instanceof Error ? error.name : 'unknown')
    })
  }, 30_000)
  scheduleTimer.unref()
}
const port = Number(process.env.PORT ?? 8787)
const hostname = process.env.HOST ?? '127.0.0.1'

const server = serve({ fetch: app.fetch, hostname, port }, (info) => {
  // 启动日志只输出端口，不包含任何环境变量或凭证；品牌名与产品统一为 SellYond。
  console.log(`SellYond API listening on http://localhost:${info.port}`)
})
installGracefulShutdown(server, () => {
  if (scheduleTimer) clearInterval(scheduleTimer)
}, () => database.close())
