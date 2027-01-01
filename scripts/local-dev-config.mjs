import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 从 Git worktree 元数据中定位本地 main checkout，供分支共用同一私有数据库配置。 */
export function findMainCheckout(cwd = repositoryRoot) {
  const worktrees = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const entries = worktrees.trim().split(/\n\s*\n/)
  for (const entry of entries) {
    const checkout = entry.match(/^worktree (.+)$/m)?.[1]
    const branch = entry.match(/^branch refs\/heads\/main$/m)
    if (checkout && branch) return path.resolve(checkout)
  }
  throw new Error('找不到本地 main checkout；请先确认 main 分支已在该服务器检出')
}

/** 校验本地数据库 URL 的协议、地址、端口、用户名和数据库名。 */
export function validateLocalDevelopmentDatabaseUrl(rawUrl) {
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error('本机 DATABASE_URL 不是有效的 PostgreSQL URL')
  }

  let username
  let database
  try {
    username = decodeURIComponent(url.username)
    database = decodeURIComponent(url.pathname.slice(1))
  } catch {
    throw new Error('本机 DATABASE_URL 的用户名或数据库名编码无效')
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !['127.0.0.1', 'localhost'].includes(url.hostname)
    || (url.port && url.port !== '5432')
    || username !== 'sellyond_dev_test'
    || database !== 'sellyond_dev_test'
    || !url.password) {
    throw new Error('本地开发和 CI 仅允许连接 loopback 上的 sellyond_dev_test 测试库')
  }
  return url
}

/** 从本地 main 的忽略文件加载数据库配置，并严格限制连接只指向 loopback 测试库。 */
export function loadLocalDevelopmentEnvironment(cwd = repositoryRoot) {
  const mainCheckout = findMainCheckout(cwd)
  const environmentFile = path.join(mainCheckout, '.env.local')
  if (!process.env.DATABASE_URL && existsSync(environmentFile)) {
    process.loadEnvFile(environmentFile)
  }

  const rawUrl = process.env.DATABASE_URL?.trim()
  if (!rawUrl) throw new Error('缺少本机 DATABASE_URL；请在本地 main 的 .env.local 配置测试库')
  validateLocalDevelopmentDatabaseUrl(rawUrl)

  return { mainCheckout, repositoryRoot }
}

/** 让内核挑选临时 loopback 端口，避免分支服务占用本地 main 和 E2E 固定端口。 */
export async function findAvailablePort(excludedPorts = new Set()) {
  while (true) {
    const server = await new Promise((resolve, reject) => {
      const candidate = createServer()
      candidate.once('error', reject)
      candidate.listen(0, '127.0.0.1', () => resolve(candidate))
    })
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    if (port > 0 && !excludedPorts.has(port)) return port
  }
}
