import { createApp } from '../apps/server/src/app.ts'
import { runtimeConfigFromEnvironment } from '../apps/server/src/config.ts'
import { Database } from '../apps/server/src/db.ts'

const runtime = runtimeConfigFromEnvironment(process.env, { secureCookies: false })

/**
 * 请求级数据库连通性诊断使用短生命周期数据库客户端。
 * 本检查复用真实 PostgreSQL，验证该请求级生命周期能够连续完成两个请求。
 */
async function request(path) {
  return createApp(runtime, { ephemeralDatabase: true }).request(`http://127.0.0.1${path}`)
}

const health = await request('/health')
if (!health.ok) {
  const diagnostic = new Database(runtime, { ephemeral: true })
  let databaseCode = 'unknown'
  try {
    await diagnostic.ping()
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error
      && typeof error.code === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(error.code)) {
      databaseCode = error.code
    }
  } finally {
    await diagnostic.close()
  }
  throw new Error(`短生命周期 API health 检查失败：HTTP ${health.status}；PostgreSQL 错误码 ${databaseCode}`)
}
const healthBody = await health.json()
if (healthBody.status !== 'ok' || healthBody.database !== 'ok') {
  throw new Error('短生命周期 API 无法连接 PostgreSQL')
}

const system = await request('/api/system')
if (!system.ok) throw new Error(`短生命周期 API system 检查失败：HTTP ${system.status}`)

console.log('短生命周期 API 检查通过：连续请求可以连接并释放 PostgreSQL 客户端。')
