import { pathToFileURL } from 'node:url'
import { writeFileSync } from 'node:fs'

const guestDatabaseHost = process.env.SELLYOND_GUEST_DB_HOST || '127.0.0.1'

/** 校验宿主 DATABASE_URL 并改写为 JIT guestfwd 专用地址；只允许本机专用测试角色/数据库。 */
export function buildGuestDatabaseUrl(rawValue) {
  let url
  try {
    url = new URL(rawValue)
  } catch {
    throw new Error('本机 DATABASE_URL 不是有效的 PostgreSQL URL')
  }

  const username = decodeURIComponent(url.username)
  const database = decodeURIComponent(url.pathname.slice(1))
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !['127.0.0.1', 'localhost'].includes(url.hostname)
    || (url.port && url.port !== '5432')
    || username !== 'sellyond_dev_test'
    || database !== 'sellyond_dev_test'
    || !url.password) {
    throw new Error('CI 仅允许访问 200 本机 sellyond_dev_test 测试数据库')
  }

  url.hostname = guestDatabaseHost
  url.port = '5432'
  return url.toString()
}

/** 校验 VM 中只经 guestfwd 访问宿主专用测试库，拒绝其他地址、角色或数据库。 */
export function validateGuestDatabaseUrl(rawValue) {
  let url
  try {
    url = new URL(rawValue)
  } catch {
    throw new Error('VM 中的 DATABASE_URL 不是有效的 PostgreSQL URL')
  }

  let username
  let database
  try {
    username = decodeURIComponent(url.username)
    database = decodeURIComponent(url.pathname.slice(1))
  } catch {
    throw new Error('VM 中的数据库用户名或数据库名编码无效')
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || url.hostname !== guestDatabaseHost
    || url.port !== '5432'
    || username !== 'sellyond_dev_test'
    || database !== 'sellyond_dev_test'
    || !url.password) {
    throw new Error('VM 仅允许经 guestfwd 访问 200 的 sellyond_dev_test 测试库')
  }
  return url
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rawValue = process.env.DATABASE_URL
  if (!rawValue) throw new Error('JIT 调度器未提供本机 DATABASE_URL')
  const outputPath = process.argv[2]
  if (!outputPath) throw new Error('缺少 JIT 临时数据库配置文件路径')
  writeFileSync(outputPath, buildGuestDatabaseUrl(rawValue), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
}
