import { createHash, randomBytes } from 'node:crypto'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { Context } from 'hono'
import type { RuntimeConfig } from './config.js'
import type { Database, Queryable } from './db.js'
import { AppError } from './errors.js'
import { verifyPassword } from './password.js'
import { loginStatusError } from './registration-domain.js'
import type { AuthUser, Profile, UserSettings } from './types.js'

const SESSION_COOKIE = 'sellyond_session'
const SESSION_DAYS = 30

type UserRow = {
  id: string
  email: string
  display_name: string
  is_system_manager?: boolean
}

type LoginRow = UserRow & {
  password_hash: string
  status: 'active' | 'disabled' | 'pending_email_verification' | 'pending_approval' | 'rejected'
}

/**
 * 将随机会话令牌转换为数据库索引值。数据库只保存摘要，
 * 即使数据库意外泄露也无法直接还原浏览器 Cookie。
 */
function tokenHash(token: string) {
  return createHash('sha256').update(token).digest()
}

function sessionCookieOptions(config: RuntimeConfig) {
  return {
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: 'Lax' as const,
    path: '/',
    maxAge: SESSION_DAYS * 24 * 60 * 60,
  }
}

/**
 * 应用自有身份与会话服务。
 * 它不依赖 Supabase Auth、OAuth 供应商或数据库 RLS 函数。
 */
export class AuthService {
  constructor(
    private readonly database: Database,
    private readonly config: RuntimeConfig,
  ) {}

  /** 创建新的随机会话，并把摘要和过期时间写入数据库。 */
  async createSession(c: Context, userId: string) {
    const token = randomBytes(32).toString('base64url')
    const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60_000)
    await this.database.query(
      `insert into sellyond.sessions (token_hash, user_id, expires_at)
       values ($1, $2, $3)`,
      [tokenHash(token), userId, expiresAt],
    )
    setCookie(c, SESSION_COOKIE, token, sessionCookieOptions(this.config))
  }

  /** 使用大小写不敏感邮箱登录，并校验 scrypt 密码摘要和账号状态。 */
  async signIn(emailInput: string, password: string) {
    const email = emailInput.trim().toLowerCase()
    const result = await this.database.query<LoginRow>(
      `select id, email, display_name, password_hash, status
             , exists (select 1 from sellyond.platform_system_managers psm where psm.user_id = users.id) as is_system_manager
       from sellyond.users
       where lower(email) = $1
       limit 1`,
      [email],
    )
    const row = result.rows[0]
    if (row && row.status !== 'active') {
      const statusError = loginStatusError(row.status)
      if (statusError) throw new AppError(statusError.code, statusError.status as 400 | 401 | 403 | 404 | 409 | 413 | 429 | 503)
    }
    if (!row || !await verifyPassword(password, row.password_hash)) {
      throw new AppError('invalid_credentials', 401)
    }
    return this.toAuthUser(row)
  }

  /**
   * 从 HttpOnly Cookie 读取会话。
   * 每次请求都查询 PostgreSQL，因此注销、过期和账号停用可立即生效。
   */
  async currentUser(c: Context): Promise<AuthUser | null> {
    const token = getCookie(c, SESSION_COOKIE)
    if (!token) return null

    const result = await this.database.query<UserRow>(
      `select u.id, u.email, u.display_name,
              exists (select 1 from sellyond.platform_system_managers psm where psm.user_id = u.id) as is_system_manager
       from sellyond.sessions s
       join sellyond.users u on u.id = s.user_id
       where s.token_hash = $1
         and s.revoked_at is null
         and s.expires_at > now()
         and u.status = 'active'
       limit 1`,
      [tokenHash(token)],
    )
    const row = result.rows[0]
    if (!row) {
      deleteCookie(c, SESSION_COOKIE, { path: '/' })
      return null
    }
    return this.toAuthUser(row)
  }

  /** 注销时同时撤销数据库会话并清除浏览器 Cookie。 */
  async signOut(c: Context) {
    const token = getCookie(c, SESSION_COOKIE)
    if (token) {
      await this.database.query(
        `update sellyond.sessions
         set revoked_at = now()
         where token_hash = $1 and revoked_at is null`,
        [tokenHash(token)],
      )
    }
    deleteCookie(c, SESSION_COOKIE, { path: '/' })
  }

  /** 返回当前用户的个人资料和设置；查询失败按服务不可用处理。 */
  async me(userId: string) {
    const result = await this.database.query<
      UserRow & { preferences: Record<string, unknown> }
    >(
      `select u.id, u.email, u.display_name, s.preferences,
              exists (select 1 from sellyond.platform_system_managers psm where psm.user_id = u.id) as is_system_manager
       from sellyond.users u
       join sellyond.user_settings s on s.user_id = u.id
       where u.id = $1 and u.status = 'active'
       limit 1`,
      [userId],
    )
    const row = result.rows[0]
    if (!row) throw new AppError('authentication_required', 401)

    const profile: Profile = {
      user_id: row.id,
      email: row.email,
      display_name: row.display_name,
    }
    const settings: UserSettings = {
      user_id: row.id,
      preferences: row.preferences,
    }
    return { user: this.toAuthUser(row), profile, settings }
  }

  /** 在单一事务中更新显示名称和允许的个人偏好键。 */
  async updateMe(userId: string, displayName: string | undefined, preferences: Record<string, unknown> | undefined) {
    await this.database.transaction(async (client) => {
      if (displayName !== undefined) {
        const result = await client.query(
          `update sellyond.users
           set display_name = $2, updated_at = now()
           where id = $1 and status = 'active'`,
          [userId, displayName.trim()],
        )
        if (result.rowCount !== 1) throw new AppError('authentication_required', 401)
      }
      if (preferences !== undefined) {
        await client.query(
          `update sellyond.user_settings
           set preferences = $2, updated_at = now()
           where user_id = $1`,
          [userId, preferences],
        )
      }
    })
  }

  /** 清除指定用户全部会话，供后续账号停用流程调用。 */
  async revokeUserSessions(client: Queryable, userId: string) {
    await client.query(
      `update sellyond.sessions
       set revoked_at = now()
       where user_id = $1 and revoked_at is null`,
      [userId],
    )
  }

  private toAuthUser(row: UserRow): AuthUser {
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      isSystemManager: row.is_system_manager ?? false,
    }
  }
}

export { SESSION_COOKIE }
