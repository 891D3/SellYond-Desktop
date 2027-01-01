import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { loadLocalDevelopmentEnvironment, validateLocalDevelopmentDatabaseUrl } from './local-dev-config.mjs'

const { Client } = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg')
const settingsKeys = ['aliyun_captcha_enabled', 'invite_codes_required', 'ozon_order_sync_enabled', 'ozon_order_sync_interval_hours']
loadLocalDevelopmentEnvironment(process.cwd())

/** 只输出已授权的测试库身份字段；DATABASE_URL 与凭证不会进入日志。 */
async function connectAndVerify() {
  const rawUrl = process.env.DATABASE_URL?.trim()
  if (!rawUrl) throw new Error('缺少项目根目录 .env.local 中的本机测试 DATABASE_URL')
  const url = validateLocalDevelopmentDatabaseUrl(rawUrl)
  const client = new Client({ connectionString: rawUrl })
  await client.connect()
  const identity = await client.query(
    'select current_database() as database,current_user as username,inet_server_addr()::text as address,inet_server_port() as port',
  )
  const row = identity.rows[0]
  console.info('Item336 M2 connection identity probe', JSON.stringify(row ?? null))
  if (!row || row.database !== 'sellyond_dev_test' || row.username !== 'sellyond_dev_test'
    || !['127.0.0.1', '127.0.0.1/32', '::1', '::1/128'].includes(row.address ?? '') || row.port !== 5432
    || url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
    await client.end()
    throw new Error('数据库连接身份不是 loopback sellyond_dev_test，停止 M2 E2E')
  }
  const result = await client.query(
    'select key,value from sellyond.platform_settings where key=any($1::text[]) order by key', [settingsKeys],
  )
  if (result.rows.length !== settingsKeys.length) {
    await client.end()
    throw new Error('测试库没有返回完整的四项 platform_settings 基线，停止 M2 E2E')
  }
  return { client, identity: { database: row.database, username: row.username, address: row.address, port: row.port }, settings: result.rows }
}

const before = await connectAndVerify()
console.info('Item336 M2 mocked E2E database identity', JSON.stringify(before.identity))
console.info('Item336 M2 platform_settings before', JSON.stringify(before.settings))
const [configPath = 'playwright.item336-m2.config.ts', ...testFiles] = process.argv.slice(2)
const selectedTests = testFiles.length ? testFiles : [
  'tests/e2e/item336-ozon-keywords-m2.spec.ts',
  'tests/e2e/item336-ozon-keywords-m2-real-db.spec.ts',
]
const run = spawnSync('pnpm', [
  'exec', 'playwright', 'test', '--config', configPath,
  ...selectedTests,
], { stdio: 'inherit', env: process.env })
let status = run.status ?? 1
if (run.error) {
  console.error(`Playwright process failed: ${run.error.message}`)
  status = 1
}
try {
  const after = await before.client.query(
    'select key,value from sellyond.platform_settings where key=any($1::text[]) order by key', [settingsKeys],
  )
  console.info('Item336 M2 platform_settings after', JSON.stringify(after.rows))
  if (JSON.stringify(after.rows) !== JSON.stringify(before.settings)) {
    console.error('platform_settings changed during mocked E2E')
    status = 1
  }
} finally {
  await before.client.end()
}
process.exitCode = status
