import type { Context } from 'hono'

/** 判断 JSON 根节点是否为普通对象，数组和 null 都会被拒绝。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 安全读取 JSON 请求体；解析失败或根节点异常时返回 null。 */
export async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = await c.req.json()
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

/** 使用长度和基础格式校验邮箱；最终以数据库小写唯一索引作为权威约束。 */
export function validEmail(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

/** 校验可选的 HTTP(S) 网址字段。 */
export function validWebsite(value: unknown) {
  if (value === null || value === undefined || value === '') return true
  if (typeof value !== 'string' || value.length > 2048) return false
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && Boolean(url.hostname)
  } catch {
    return false
  }
}

/** 数据库 UUID 校验用于尽早拒绝无效路由参数。 */
export function validUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

/**
 * 只允许当前应用 Origin 发起浏览器写操作。
 * 这是 Cookie 会话的 CSRF 防线，OAuth token/revoke 端点由 Agent 调用，不经过这里。
 */
export function validOrigin(origin: string | undefined, appOrigin?: string, developmentHost?: string) {
  if (!origin) return false
  if (appOrigin) {
    if (origin === appOrigin) return true
  } else if (['http://127.0.0.1:4174', 'http://localhost:4174', 'http://127.0.0.1:5173', 'http://localhost:5173'].includes(origin)) {
    return true
  }
  if (!developmentHost) return false

  try {
    const parsedOrigin = new URL(origin)
    // 本地 API 仅绑定 loopback 并由 Vite 代理；开发时允许客户端 IP/端口与转发的 Host 精确一致。
    return parsedOrigin.origin === origin
      && parsedOrigin.protocol === 'http:'
      && parsedOrigin.host.toLowerCase() === developmentHost.toLowerCase()
  } catch {
    return false
  }
}
