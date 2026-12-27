import { Hono, type Context } from 'hono'
import { AuthService } from './auth-service.js'
import { RegistrationService, type VerificationEmailSender } from './registration-service.js'
import { extractRequestIp } from './request-ip.js'
import { ConfiguredVerificationEmailSender } from './verification-email.js'
import { meetsRegistrationPasswordPolicy } from './registration-domain.js'
import { BusinessParametersService } from './business-parameters-service.js'
import { CapabilityService } from './capability-service.js'
import { CatalogService } from './catalog-service.js'
import { ChannelAccountService } from './channel-account-service.js'
import type { RuntimeConfig } from './config.js'
import { Database } from './db.js'
import { AppError, publicError } from './errors.js'
import { mountMcp } from './mcp.js'
import { OAuthService } from './oauth-service.js'
import { OrganizationService } from './organization-service.js'
import { ProcurementService } from './procurement-service.js'
import { OzonClient } from './ozon-client.js'
import { OzonCredentialProvider } from './ozon-credential-provider.js'
import { OzonProductsService } from './ozon-products-service.js'
import { OzonOrdersService } from './ozon-orders-service.js'
import { OzonKeywordAnalysisService } from './ozon-keyword-analysis-service.js'
import { parseKeywordSlots } from './ozon-keyword-slots.js'
import { createOzonKeywordsRouter, OzonKeywordCollectorTokenService } from './ozon-keywords-api.js'
import { OssObjectStorage } from './object-storage.js'
import type { AuthUser } from './types.js'
import {
  isRecord,
  readJson,
  validEmail,
  validOrigin,
  validUuid,
  validWebsite,
} from './validation.js'

const PAGE_VALUES = new Set(['workbench', 'organization', 'members', 'roles', 'catalog', 'suppliers', 'channels', 'procurement-orders', 'ozon-online-products', 'ozon-orders', 'business', 'settings'])
const WORKBENCH_SETUP_STEPS = new Set(['organization', 'business', 'members', 'roles'])

type AppOptions = {
  /** 单元测试可注入查询替身，避免触碰真实数据库。 */
  database?: Database
  /** 请求级数据库连通性诊断使用单个短生命周期客户端。 */
  ephemeralDatabase?: boolean
  /** 仅供 E2E 在 OSS 边界替换外部服务；认证、租户授权与媒体数据库链路仍使用真实实现。 */
  objectStorage?: Pick<OssObjectStorage, 'put' | 'get' | 'delete'>
  /** E2E 可注入受控邮件 stub，不替换注册状态机或数据库链路。 */
  emailSender?: VerificationEmailSender
  /** 仅 development + 显式 E2E 开关读取进程内 stub，不暴露真实邮件验证码。 */
  readE2eVerificationCode?: (email: string) => string | undefined
}

/** 把经过配置校验的 Seller API origin 和仅开发环境可用的测试 transport 交给共享 client。 */
export function ozonClientOptionsFromRuntime(runtime: Pick<RuntimeConfig, 'ozonSellerApiOrigin' | 'ozonTestApiOrigin'>) {
  return {
    sellerApiOrigin: runtime.ozonSellerApiOrigin,
    testApiOrigin: runtime.ozonTestApiOrigin,
  }
}

function stringFormValue(value: unknown) {
  return typeof value === 'string' ? value : ''
}

function authorizationPath(authorizationId: string, requestUrl: string, appOrigin?: string) {
  return new URL(`/oauth/consent?authorization_id=${encodeURIComponent(authorizationId)}`, appOrigin ?? new URL(requestUrl).origin)
}

function validatePersonalPreferences(value: unknown) {
  return isRecord(value)
    && Object.keys(value).every((key) => key === 'startPage')
    && (value.startPage === undefined || PAGE_VALUES.has(String(value.startPage)))
    && JSON.stringify(value).length <= 2048
}

function validateOrganizationPatch(input: Record<string, unknown>) {
  return (input.name === undefined || (typeof input.name === 'string' && input.name.trim().length >= 1 && input.name.trim().length <= 120))
    && validWebsite(input.website)
    && (input.description === undefined || input.description === null || (typeof input.description === 'string' && input.description.length <= 2000))
}

/** 检查文件头与声明 MIME 一致，避免仅凭浏览器传入的 Content-Type 接受伪装文件。 */
async function imageContentType(file: File) {
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer())
  const startsWith = (...signature: number[]) => signature.every((byte, index) => bytes[index] === byte)
  if (startsWith(0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  if (startsWith(0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif'
  if (startsWith(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  return null
}

/** 流式累加并限制 multipart 字节数，即使客户端省略 Content-Length 也不会无限缓冲。 */
async function readBoundedFormData(request: Request, maximumBytes: number) {
  if (!request.body) return null
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  while (true) {
    const chunk = await reader.read()
    if (chunk.done) break
    totalBytes += chunk.value.byteLength
    if (totalBytes > maximumBytes) {
      await reader.cancel()
      return null
    }
    chunks.push(chunk.value)
  }
  const bytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new Request(request.url, { method: 'POST', headers: request.headers, body: bytes }).formData()
}

/** 能力变更只接受明确的编码与布尔值；重复编码直接拒绝，避免同一请求产生歧义。 */
function parseCapabilityChanges(value: unknown) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) return null
  const seen = new Set<string>()
  const changes: { capabilityCode: string; enabled: boolean }[] = []
  for (const item of value) {
    if (!isRecord(item)
      || typeof item.capabilityCode !== 'string'
      || item.capabilityCode.length < 3
      || item.capabilityCode.length > 120
      || typeof item.enabled !== 'boolean'
      || seen.has(item.capabilityCode)) {
      return null
    }
    seen.add(item.capabilityCode)
    changes.push({ capabilityCode: item.capabilityCode, enabled: item.enabled })
  }
  return changes
}

/**
 * 组装 HTTP、OAuth 与 MCP 路由。
 * 所有租户操作都经过同一 OrganizationService，Cookie 会话和 Agent token 不共享授权捷径。
 */
export function createApp(runtime: RuntimeConfig, options: AppOptions = {}) {
  const database = options.database ?? new Database(runtime, { ephemeral: options.ephemeralDatabase })
  const auth = new AuthService(database, runtime)
  const defaultEmailSender = (runtime.resendApiKey && runtime.verificationEmailFrom)
    || (runtime.aliyunMailAccessKeyId && runtime.aliyunMailAccessKeySecret && runtime.aliyunMailAccountName && runtime.verificationEmailFrom)
    ? new ConfiguredVerificationEmailSender(runtime)
    : undefined
  const registrations = new RegistrationService(database, runtime, options.emailSender ?? defaultEmailSender)
  const capabilities = new CapabilityService(database)
  const organizations = new OrganizationService(database, capabilities)
  const businessParameters = new BusinessParametersService(database, capabilities)
  const catalog = new CatalogService(database)
  const procurement = new ProcurementService(database, capabilities, catalog)
  const ozon = new OzonClient(ozonClientOptionsFromRuntime(runtime))
  const ozonCredentials = new OzonCredentialProvider(database, runtime, capabilities)
  const channelAccounts = new ChannelAccountService(database, runtime, capabilities, ozonCredentials, ozon)
  const ozonProducts = new OzonProductsService(database, capabilities, ozonCredentials, ozon)
  const ozonOrders = new OzonOrdersService(database, capabilities, ozonCredentials, ozon)
  const ozonKeywordAnalysis = new OzonKeywordAnalysisService(database, capabilities)
  const ozonKeywordTokens = new OzonKeywordCollectorTokenService(database, capabilities,
    process.env.OZON_KEYWORD_TOKEN_HMAC_SECRET ?? '', Number(process.env.OZON_KEYWORD_TOKEN_HMAC_KEY_VERSION ?? 1))
  const objectStorage = options.objectStorage ?? (runtime.objectStorage ? new OssObjectStorage(runtime.objectStorage) : null)
  const oauth = new OAuthService(database, runtime)
  const app = new Hono()

  if (options.ephemeralDatabase) {
    app.use('*', async (_c, next) => {
      try {
        await next()
      } finally {
        await database.close()
      }
    })
  }

  app.onError((error, c) => {
    const publicFailure = publicError(error)
    // 开发环境向本地 UI 暴露白名单 OSS 状态和错误码，避免诊断信息包含响应原文、对象键或凭证。
    const ossDiagnostic = runtime.environment === 'development' && error instanceof Error
      ? /^(oss_(?:put|get|delete)_failed):(\d{3}):([A-Za-z0-9._-]{1,80})$/.exec(error.message)
      : null
    if (runtime.environment === 'development') {
      console.error(`[${publicFailure.code}]`, error instanceof Error ? error.message : 'unknown error')
    }
    return c.json({
      error: publicFailure.code,
      ...(publicFailure.code === 'email_not_verified' ? { canResend: true } : {}),
      ...(ossDiagnostic ? { diagnostic: `${ossDiagnostic[1]}:${ossDiagnostic[2]}:${ossDiagnostic[3]}` } : {}),
    }, publicFailure.status)
  })

  /** 浏览器 API 统一禁止缓存、限制请求体，并对写请求执行同源检查。 */
  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const contentLength = Number(c.req.header('content-length') ?? 0)
    const imageUpload = c.req.method === 'POST' && /\/products\/[^/]+\/media$/.test(c.req.path)
    const procurementImport = c.req.method === 'POST' && /\/procurement\/(?:import-preview|import)$/.test(c.req.path)
    const collectorRequest = c.req.path.startsWith('/api/v1/')
    const maximumRequestSize = imageUpload || procurementImport ? 10 * 1024 * 1024 + 65_536 : collectorRequest ? 1024 * 1024 : 32_768
    if (Number.isFinite(contentLength) && contentLength > maximumRequestSize) {
      return c.json({ error: 'request_too_large' }, 413)
    }
    if (!collectorRequest && !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)
      && !validOrigin(
        c.req.header('origin'),
        runtime.appOrigin,
        runtime.environment === 'development'
          ? c.req.header('x-forwarded-host') ?? c.req.header('host')
          : undefined,
      )) {
      return c.json({ error: 'origin_not_allowed' }, 403)
    }
    if (!collectorRequest && c.req.path.startsWith('/api/')
      && !c.req.path.startsWith('/api/auth/')
      && !c.req.path.startsWith('/api/system/')
      && c.req.path !== '/api/me') {
      const user = await auth.currentUser(c)
      if (user?.isSystemManager) return c.json({ error: 'business_access_forbidden' }, 403)
    }
    await next()
  })

  async function requireUser(c: Context): Promise<AuthUser> {
    const user = await auth.currentUser(c)
    if (!user) throw new AppError('authentication_required', 401)
    return user
  }

  async function requireSystemManager(c: Context): Promise<AuthUser> {
    const user = await requireUser(c)
    const result = await database.query(
      `select 1 from sellyond.platform_system_managers where user_id = $1 limit 1`, [user.id],
    )
    if (!result.rowCount) throw new AppError('system_manager_required', 403)
    return user
  }

  // 默认只使用 Node socket；只有直连对端在显式信任列表时才接受 Caddy 的 XFF。
  // 仅显式启用的开发 E2E stub 接受合成地址，以隔离测试限流桶。
  const requestIp = (c: Context) => {
    if (runtime.e2eVerificationEmailStub) {
      const syntheticBucket = c.req.header('x-sellyond-e2e-bucket')?.trim() ?? ''
      if (/^[A-Za-z0-9_-]{1,80}$/.test(syntheticBucket)) return `e2e-${syntheticBucket}`
      return `e2e-${process.pid}`
    }
    const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming
    return extractRequestIp(
      incoming?.socket?.remoteAddress,
      c.req.header('x-forwarded-for'),
      runtime.trustedProxyAddresses,
    )
  }

  app.get('/health', async (c) => {
    try {
      await database.ping()
      return c.json({ status: 'ok', service: 'sellyond-api', database: 'ok' })
    } catch {
      return c.json({ status: 'unavailable', service: 'sellyond-api', database: 'unavailable' }, 503)
    }
  })

  app.get('/api/system', (c) => c.json({
    name: 'SellYond',
    version: '0.2.0',
    phase: 'framework',
    database: 'postgresql',
  }))

  app.post('/api/auth/sign-up', async (c) => {
    if (runtime.signupsDisabled) return c.json({ error: 'signups_disabled' }, 403)
    const input = await readJson(c)
    if (!input || !validEmail(input.email)
      || typeof input.password !== 'string'
      || (input.displayName !== undefined
        && (typeof input.displayName !== 'string' || input.displayName.trim().length > 80))) {
      return c.json({ error: 'invalid_signup_input' }, 400)
    }
    if (!meetsRegistrationPasswordPolicy(input.password)) {
      return c.json({ error: 'invalid_signup_input', reason: 'password_policy' }, 400)
    }
    if (!await registrations.verifyCaptcha(input, 'registration')) return c.json({ error: 'captcha_verification_failed' }, 400)
    const user = await registrations.register({
      email: input.email,
      password: input.password,
      displayName: typeof input.displayName === 'string' ? input.displayName : '',
      inviteCode: typeof input.inviteCode === 'string' ? input.inviteCode : undefined,
      ip: requestIp(c),
    })
    return c.json({ status: runtime.emailVerificationDisabled ? 'pending_approval' : 'pending_email_verification', user }, 201)
  })

  app.get('/api/auth/captcha/challenge', async (c) => {
    const purpose = c.req.query('purpose')
    if (purpose !== 'registration' && purpose !== 'login' && purpose !== 'email') {
      return c.json({ error: 'invalid_captcha_purpose' }, 400)
    }
    return c.json(await registrations.createCaptchaChallenge(requestIp(c), purpose))
  })

  app.get('/api/auth/registration-options', async (c) => c.json(await registrations.registrationOptions()))

  app.get('/api/auth/e2e/verification-code', (c) => {
    if (!runtime.e2eVerificationEmailStub || !options.readE2eVerificationCode) {
      return c.json({ error: 'not_found' }, 404)
    }
    const email = c.req.query('email')?.trim().toLowerCase() ?? ''
    if (!validEmail(email)) return c.json({ error: 'invalid_signup_input' }, 400)
    const code = options.readE2eVerificationCode(email)
    return code ? c.json({ code }) : c.json({ error: 'not_found' }, 404)
  })

  app.post('/api/auth/verify-email', async (c) => {
    if (runtime.emailVerificationDisabled) return c.json({ error: 'email_verification_paused' }, 409)
    const input = await readJson(c)
    if (!input || !validEmail(input.email) || typeof input.code !== 'string' || !/^\d{6}$/.test(input.code)) {
      return c.json({ error: 'invalid_verification_code' }, 400)
    }
    return c.json(await registrations.verifyEmail(input.email, input.code))
  })

  app.post('/api/auth/resend-verification', async (c) => {
    if (runtime.emailVerificationDisabled) return c.json({ error: 'email_verification_paused' }, 409)
    const input = await readJson(c)
    if (!input || !validEmail(input.email)) return c.json({ error: 'invalid_signup_input' }, 400)
    if (!await registrations.verifyCaptcha(input, 'email')) return c.json({ error: 'captcha_verification_failed' }, 400)
    return c.json(await registrations.resendVerification(input.email, requestIp(c)))
  })

  app.post('/api/auth/sign-in', async (c) => {
    const input = await readJson(c)
    if (!input || !validEmail(input.email)
      || typeof input.password !== 'string'
      || input.password.length < 1
      || input.password.length > 128) {
      return c.json({ error: 'invalid_credentials' }, 401)
    }
    const ip = requestIp(c)
    const rate = await registrations.checkLoginRate(input.email, ip)
    if (rate.accountFailures >= 1 || rate.ipFailures >= 20) {
      if (!await registrations.verifyCaptcha(input, 'login')) return c.json({ error: 'captcha_verification_failed' }, 400)
    }
    let user: AuthUser
    try {
      user = await auth.signIn(input.email, input.password)
    } catch (error) {
      if (error instanceof AppError && error.code === 'invalid_credentials') {
        await registrations.recordLoginFailure(input.email, ip)
      }
      throw error
    }
    await registrations.clearLoginFailures(input.email)
    await auth.createSession(c, user.id)
    return c.json({ authenticated: true, user })
  })

  app.get('/api/system/registration-settings', async (c) => {
    await requireSystemManager(c)
    const result = await database.query<{ key: string; value: unknown }>(
      `select key, value from sellyond.platform_settings where key in ('invite_codes_required', 'aliyun_captcha_enabled')`,
    )
    const settings = new Map(result.rows.map((row) => [row.key, row.value]))
    const aliyunCaptchaEnvConfigured = Boolean(runtime.aliyunCaptchaAccessKeyId
      && runtime.aliyunCaptchaAccessKeySecret && runtime.aliyunCaptchaSceneId && runtime.aliyunCaptchaPrefix)
    return c.json({
      inviteCodesRequired: runtime.inviteCodesDisabled ? false : settings.get('invite_codes_required') !== false,
      inviteCodesOverriddenByEnv: runtime.inviteCodesDisabled,
      aliyunCaptchaEnabled: runtime.captchaProvider === 'aliyun_captcha' || settings.get('aliyun_captcha_enabled') === true,
      aliyunCaptchaEnvConfigured,
    })
  })

  app.get('/api/system/registration-settings/audit', async (c) => {
    await requireSystemManager(c)
    return c.json({ events: await registrations.listRegistrationSettingAudits() })
  })

  app.put('/api/system/registration-settings', async (c) => {
    const actor = await requireSystemManager(c)
    const input = await readJson(c)
    if (!input || Object.keys(input).some((key) => !['inviteCodesRequired', 'aliyunCaptchaEnabled'].includes(key))
      || (input.inviteCodesRequired !== undefined && typeof input.inviteCodesRequired !== 'boolean')
      || (input.aliyunCaptchaEnabled !== undefined && typeof input.aliyunCaptchaEnabled !== 'boolean')
      || Object.keys(input).length === 0) return c.json({ error: 'invalid_registration_settings' }, 400)
    if (input.inviteCodesRequired !== undefined && runtime.inviteCodesDisabled) {
      return c.json({ error: 'env_overridden' }, 409)
    }
    if (input.aliyunCaptchaEnabled === true && !(runtime.aliyunCaptchaAccessKeyId
      && runtime.aliyunCaptchaAccessKeySecret && runtime.aliyunCaptchaSceneId && runtime.aliyunCaptchaPrefix)) {
      return c.json({ error: 'captcha_env_missing' }, 409)
    }
    await database.transaction(async (client) => {
      for (const [field, key] of [['inviteCodesRequired', 'invite_codes_required'], ['aliyunCaptchaEnabled', 'aliyun_captcha_enabled']] as const) {
        if (input[field] === undefined) continue
        const oldResult = await client.query<{ value: unknown }>(`select value from sellyond.platform_settings where key = $1 for update`, [key])
        const oldValue = oldResult.rows[0]?.value ?? (key === 'invite_codes_required')
        await client.query(
          `insert into sellyond.platform_settings (key, value, updated_by) values ($1, $2, $3)
           on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`,
          [key, input[field], actor.id],
        )
        await client.query(
          `insert into sellyond.platform_audit_events (actor_user_id, action, subject_type, details)
           values ($1, 'registration_setting.updated', 'platform_setting',
             jsonb_build_object('key', $2::text, 'oldValue', $3::jsonb, 'newValue', $4::jsonb))`,
          [actor.id, key, oldValue, input[field]],
        )
      }
    })
    return c.json({ saved: true })
  })

  app.get('/api/system/ozon-order-sync-settings', async (c) => {
    await requireSystemManager(c)
    const result = await database.query<{ key: string; value: unknown }>(
      `select key, value from sellyond.platform_settings where key in ('ozon_order_sync_enabled', 'ozon_order_sync_interval_hours')`,
    )
    const settings = new Map(result.rows.map((row) => [row.key, row.value]))
    const interval = Number(settings.get('ozon_order_sync_interval_hours') ?? 2)
    return c.json({ enabled: settings.get('ozon_order_sync_enabled') === true, intervalHours: ([1, 2, 4] as const).includes(interval as 1 | 2 | 4) ? interval : 2, windowDays: 30 })
  })

  app.put('/api/system/ozon-order-sync-settings', async (c) => {
    const actor = await requireSystemManager(c)
    const input = await readJson(c)
    if (!input || Object.keys(input).length !== 2
      || typeof input.enabled !== 'boolean'
      || typeof input.intervalHours !== 'number'
      || ![1, 2, 4].includes(input.intervalHours)) {
      return c.json({ error: 'invalid_ozon_order_sync_settings' }, 400)
    }
    await database.transaction(async (client) => {
      for (const [key, next] of [
        ['ozon_order_sync_enabled', input.enabled],
        ['ozon_order_sync_interval_hours', input.intervalHours],
      ] as const) {
        const current = await client.query<{ value: unknown }>(
          `select value from sellyond.platform_settings where key=$1 for update`, [key],
        )
        const oldValue = current.rows[0]?.value ?? (key === 'ozon_order_sync_enabled' ? false : 2)
        await client.query(
          `insert into sellyond.platform_settings (key, value, updated_by) values ($1, $2, $3)
           on conflict (key) do update set value=excluded.value, updated_by=excluded.updated_by, updated_at=now()`,
          [key, next, actor.id],
        )
        if (oldValue !== next) {
          await client.query(
            `insert into sellyond.platform_audit_events (actor_user_id, action, subject_type, details)
             values ($1, 'ozon_order_sync_setting.updated', 'platform_setting',
               jsonb_build_object('key', $2::text, 'oldValue', $3::jsonb, 'newValue', $4::jsonb))`,
            [actor.id, key, oldValue, next],
          )
        }
      }
      if (!input.enabled) {
        await client.query(`update sellyond.channel_order_sync_schedules set next_due_at=null,updated_at=now()`)
      }
    })
    return c.json({ saved: true })
  })

  if (runtime.ozonOrderAutoSyncTestHooksEnabled) {
    app.post('/api/e2e/ozon-order-auto-sync/tick', async (c) => c.json(await ozonOrders.tickAutoSync(true)))
  }

  app.get('/api/system/registrations', async (c) => {
    await requireSystemManager(c)
    return c.json({ registrations: await registrations.listRegistrations(c.req.query('status') ?? 'pending_approval') })
  })

  app.post('/api/system/registrations/:userId/approve', async (c) => {
    const actor = await requireSystemManager(c)
    if (!validUuid(c.req.param('userId'))) return c.json({ error: 'invalid_registration_id' }, 400)
    await registrations.reviewRegistration(actor.id, c.req.param('userId'), 'approve')
    return c.json({ saved: true })
  })

  app.post('/api/system/registrations/:userId/reject', async (c) => {
    const actor = await requireSystemManager(c)
    if (!validUuid(c.req.param('userId'))) return c.json({ error: 'invalid_registration_id' }, 400)
    const input = await readJson(c)
    if (input?.reason !== undefined && (typeof input.reason !== 'string' || input.reason.length > 200)) {
      return c.json({ error: 'invalid_rejection_reason' }, 400)
    }
    await registrations.reviewRegistration(actor.id, c.req.param('userId'), 'reject', typeof input?.reason === 'string' ? input.reason : undefined)
    return c.json({ saved: true })
  })

  app.get('/api/system/invite-codes', async (c) => {
    await requireSystemManager(c)
    return c.json({ inviteCodes: await registrations.listInviteCodes() })
  })

  app.post('/api/system/invite-codes', async (c) => {
    const actor = await requireSystemManager(c)
    const input = await readJson(c)
    if (!input || !Number.isInteger(input.maxUses) || Number(input.maxUses) < 1 || Number(input.maxUses) > 100
      || (input.expiresInDays !== null && input.expiresInDays !== undefined && ![1, 7, 30].includes(Number(input.expiresInDays)))
      || (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 200))) {
      return c.json({ error: 'invalid_invite_code_input' }, 400)
    }
    return c.json({ inviteCode: await registrations.createInviteCode(actor.id, Number(input.maxUses), input.expiresInDays == null ? null : Number(input.expiresInDays), typeof input.note === 'string' ? input.note : '') }, 201)
  })

  app.post('/api/system/invite-codes/:id/revoke', async (c) => {
    const actor = await requireSystemManager(c)
    if (!validUuid(c.req.param('id'))) return c.json({ error: 'invalid_invite_code_id' }, 400)
    await registrations.revokeInviteCode(actor.id, c.req.param('id'))
    return c.json({ saved: true })
  })

  app.get('/api/auth/session', async (c) => {
    const user = await auth.currentUser(c)
    return c.json({ authenticated: Boolean(user), user })
  })

  app.post('/api/auth/sign-out', async (c) => {
    await auth.signOut(c)
    return c.json({ authenticated: false })
  })

  app.get('/api/me', async (c) => {
    const user = await requireUser(c)
    return c.json(await auth.me(user.id))
  })

  app.patch('/api/me', async (c) => {
    const user = await requireUser(c)
    const input = await readJson(c)
    if (!input
      || (input.displayName !== undefined
        && (typeof input.displayName !== 'string'
          || input.displayName.trim().length < 1
          || input.displayName.trim().length > 80))
      || (input.preferences !== undefined && !validatePersonalPreferences(input.preferences))) {
      return c.json({ error: 'invalid_profile_input' }, 400)
    }
    await auth.updateMe(
      user.id,
      typeof input.displayName === 'string' ? input.displayName : undefined,
      isRecord(input.preferences) ? input.preferences : undefined,
    )
    return c.json({ saved: true })
  })

  app.get('/api/organizations', async (c) => {
    const user = await requireUser(c)
    return c.json({ organizations: await organizations.list(user.id) })
  })

  app.post('/api/organizations', async (c) => {
    const user = await requireUser(c)
    const input = await readJson(c)
    if (!input
      || typeof input.name !== 'string'
      || input.name.trim().length < 1
      || input.name.trim().length > 120
      || !validWebsite(input.website)
      || (input.description !== undefined
        && input.description !== null
        && (typeof input.description !== 'string' || input.description.length > 2000))) {
      return c.json({ error: 'invalid_organization_input' }, 400)
    }
    const organization = await organizations.create(user.id, {
      name: input.name,
      website: typeof input.website === 'string' && input.website ? input.website : null,
      description: typeof input.description === 'string' && input.description ? input.description : null,
    })
    return c.json({ organization }, 201)
  })

  app.get('/api/organizations/:organizationId', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ organization: await organizations.get(user.id, organizationId) })
  })

  app.patch('/api/organizations/:organizationId', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    if (!input || !validateOrganizationPatch(input)) {
      return c.json({ error: 'invalid_organization_input' }, 400)
    }
    const patch: { name?: string; website?: string | null; description?: string | null } = {}
    if (typeof input.name === 'string') patch.name = input.name
    if (input.website === null || typeof input.website === 'string') patch.website = input.website || null
    if (input.description === null || typeof input.description === 'string') patch.description = input.description || null
    if (Object.keys(patch).length === 0) return c.json({ error: 'empty_update' }, 400)
    return c.json({ organization: await organizations.update(user.id, organizationId, patch) })
  })

  app.put('/api/organizations/:organizationId/ozon-order-sync-settings', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    if (!input || Object.keys(input).length !== 1 || typeof input.enabled !== 'boolean') {
      return c.json({ error: 'invalid_ozon_order_sync_settings' }, 400)
    }
    return c.json(await ozonOrders.setOrganizationAutoSync(user.id, organizationId, input.enabled))
  })

  /** 工作台引导状态沿用现有 organization_settings 表，读写均由 OrganizationService 校验组织权限。 */
  app.get('/api/organizations/:organizationId/workbench-setup', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ setup: await organizations.getWorkbenchSetup(user.id, organizationId) })
  })

  app.patch('/api/organizations/:organizationId/workbench-setup', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    if (!input || typeof input.stepId !== 'string' || !WORKBENCH_SETUP_STEPS.has(input.stepId)) {
      return c.json({ error: 'invalid_workbench_setup_step' }, 400)
    }
    return c.json({ setup: await organizations.visitWorkbenchSetupStep(user.id, organizationId, input.stepId as 'organization' | 'business' | 'members' | 'roles') })
  })

  app.get('/api/organizations/:organizationId/members', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ members: await organizations.listMembers(user.id, organizationId) })
  })

  app.get('/api/organizations/:organizationId/activity', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ events: await organizations.activity(user.id, organizationId) })
  })

  /** 当前成员的实际能力快照；只返回编码，不泄漏其他成员或组织配置。 */
  app.get('/api/organizations/:organizationId/capabilities', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ capabilities: await capabilities.listEffective(user.id, organizationId) })
  })

  /** 主数据编码规则只在组织上下文内读取；服务层确认活跃成员关系。 */
  app.get('/api/organizations/:organizationId/business-parameters/codes', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ config: await businessParameters.getCodeRules(user.id, organizationId) })
  })

  /** 设置更新仅接受前缀和版本号，任何未知字段都拒绝，身份与组织始终由会话和路径解析。 */
  app.put('/api/organizations/:organizationId/business-parameters/codes', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    const expectedKeys = ['productPrefix', 'supplierPrefix', 'version']
    if (!input
      || Object.keys(input).length !== expectedKeys.length
      || Object.keys(input).some((key) => !expectedKeys.includes(key))
      || typeof input.productPrefix !== 'string'
      || !/^[A-Z]{2,8}$/.test(input.productPrefix)
      || typeof input.supplierPrefix !== 'string'
      || !/^[A-Z]{2,8}$/.test(input.supplierPrefix)
      || !Number.isSafeInteger(input.version)
      || Number(input.version) < 0) {
      return c.json({ error: 'business_parameters_invalid_input' }, 400)
    }
    return c.json({ config: await businessParameters.updateCodeRules(user.id, organizationId, {
      productPrefix: input.productPrefix,
      supplierPrefix: input.supplierPrefix,
      version: Number(input.version),
    }) })
  })

  /** 角色能力配置仅对具备 organization.role_configure 的 Admin 开放。 */
  app.get('/api/organizations/:organizationId/role-capabilities', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ config: await capabilities.getConfiguration(user.id, organizationId) })
  })

  app.patch('/api/organizations/:organizationId/role-capabilities/member', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    const changes = input ? parseCapabilityChanges(input.changes) : null
    const reason = typeof input?.reason === 'string' ? input.reason.trim() : ''
    if (!changes || reason.length < 3 || reason.length > 500) {
      return c.json({ error: 'invalid_capability_input' }, 400)
    }
    return c.json({
      config: await capabilities.updateMemberCapabilities(
        user.id,
        organizationId,
        changes,
        reason,
      ),
    })
  })

  app.patch('/api/organizations/:organizationId/members/:memberId', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    const memberId = c.req.param('memberId')
    if (!validUuid(organizationId) || !validUuid(memberId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    if (!input
      || (input.role !== undefined && input.role !== 'admin' && input.role !== 'member')
      || (input.status !== undefined && input.status !== 'active' && input.status !== 'inactive')
      || (input.role === undefined && input.status === undefined)) {
      return c.json({ error: 'invalid_member_input' }, 400)
    }
    const membership = await organizations.updateMember(user.id, organizationId, memberId, {
      ...(input.role === 'admin' || input.role === 'member' ? { role: input.role } : {}),
      ...(input.status === 'active' || input.status === 'inactive' ? { status: input.status } : {}),
    })
    return c.json({ membership })
  })

  /** 店铺安全摘要只供活跃组织成员读取；服务层不读取或返回凭证内容。 */
  app.get('/api/organizations/:organizationId/channel-accounts', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ accounts: await channelAccounts.list(user.id, organizationId) })
  })

  /** Ozon 店铺仅在两个固定 Seller API 端点验证成功后才创建。 */
  app.post('/api/organizations/:organizationId/channel-accounts/ozon', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    const allowed = ['accountName', 'clientId', 'apiKey']
    if (!input
      || Object.keys(input).some((key) => !allowed.includes(key))
      || typeof input.accountName !== 'string'
      || typeof input.clientId !== 'string'
      || typeof input.apiKey !== 'string') {
      return c.json({ error: 'channel_invalid_input' }, 400)
    }
    return c.json({ account: await channelAccounts.create(user.id, organizationId, {
      accountName: input.accountName,
      clientId: input.clientId,
      apiKey: input.apiKey,
    }) }, 201)
  })

  /** 替换凭证必须携带至少一项新秘密；其余字段只在服务端解密后组合验证。 */
  app.put('/api/organizations/:organizationId/channel-accounts/:accountId/ozon-credentials', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    const accountId = c.req.param('accountId')
    if (!validUuid(organizationId) || !validUuid(accountId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    const allowed = ['accountName', 'clientId', 'apiKey']
    if (!input
      || Object.keys(input).some((key) => !allowed.includes(key))
      || (input.accountName !== undefined && typeof input.accountName !== 'string')
      || (input.clientId !== undefined && typeof input.clientId !== 'string')
      || (input.apiKey !== undefined && typeof input.apiKey !== 'string')) {
      return c.json({ error: 'channel_invalid_input' }, 400)
    }
    return c.json({ account: await channelAccounts.replaceCredentials(user.id, organizationId, accountId, {
      accountName: typeof input.accountName === 'string' ? input.accountName : undefined,
      clientId: typeof input.clientId === 'string' ? input.clientId : undefined,
      apiKey: typeof input.apiKey === 'string' ? input.apiKey : undefined,
    }) })
  })

  /** Ozon 在线商品仅使用组织私有店铺商品表与统一的凭证 provider/client。 */
  app.get('/api/ozon/stores', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.query('organizationId') ?? ''
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ stores: await ozonProducts.stores(user.id, organizationId) })
  })

  app.get('/api/ozon/stores/:storeId/orders', async (c) => {
    const user = await requireUser(c), organizationId = c.req.query('organizationId') ?? '', accountId = c.req.param('storeId')
    if (!validUuid(organizationId) || !validUuid(accountId)) return c.json({ error: 'not_found' }, 404)
    return c.json(await ozonOrders.list(user.id, organizationId, accountId, { status:c.req.query('status'), q:c.req.query('q') ?? '', cursor:c.req.query('cursor'), limit:c.req.query('limit') === undefined ? 10 : Number(c.req.query('limit')) }))
  })
  app.get('/api/ozon/orders/stores', async (c) => {
    const user = await requireUser(c), organizationId = c.req.query('organizationId') ?? ''
    if (!validUuid(organizationId)) return c.json({ error:'not_found' },404)
    return c.json({ stores:await ozonOrders.stores(user.id,organizationId) })
  })
  app.get('/api/ozon/stores/:storeId/orders/label-candidates', async (c) => {
    const user = await requireUser(c), organizationId = c.req.query('organizationId') ?? '', accountId = c.req.param('storeId')
    if (!validUuid(organizationId) || !validUuid(accountId)) return c.json({ error: 'not_found' }, 404)
    return c.json(await ozonOrders.labelCandidates(user.id, organizationId, accountId))
  })
  app.post('/api/ozon/stores/:storeId/orders/labels', async (c) => {
    const user = await requireUser(c), organizationId = c.req.query('organizationId') ?? '', accountId = c.req.param('storeId')
    if (!validUuid(organizationId) || !validUuid(accountId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    if (!input || Object.keys(input).some((key) => key !== 'postingNumbers')
      || !Array.isArray(input.postingNumbers) || input.postingNumbers.length < 1 || input.postingNumbers.length > 20) {
      return c.json({ error: 'ozon_package_label_invalid_input' }, 400)
    }
    const labels = await ozonOrders.printLabels(user.id, organizationId, accountId, input.postingNumbers as string[])
    const pdf = new Uint8Array(labels.pdf)
    labels.pdf.fill(0)
    return c.body(pdf, 200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'inline; filename="ozon-labels.pdf"',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
  })
  app.get('/api/ozon/stores/:storeId/orders/:postingNumber', async (c) => {
    const user = await requireUser(c), organizationId = c.req.query('organizationId') ?? '', accountId = c.req.param('storeId'), postingNumber = c.req.param('postingNumber')
    if (!validUuid(organizationId) || !validUuid(accountId) || postingNumber.length > 120) return c.json({ error:'not_found' },404)
    return c.json(await ozonOrders.detail(user.id,organizationId,accountId,postingNumber))
  })
  app.post('/api/ozon/stores/:storeId/orders/sync', async (c) => {
    const user = await requireUser(c), organizationId = c.req.query('organizationId') ?? '', accountId = c.req.param('storeId'), input = await readJson(c)
    if (!validUuid(organizationId) || !validUuid(accountId)) return c.json({ error:'not_found' },404)
    return c.json({ run:await ozonOrders.sync(user.id,organizationId,accountId,c.req.header('Idempotency-Key') ?? '',typeof input?.windowDays === 'number' ? input.windowDays : 30) },202)
  })
  app.get('/api/ozon/order-sync-runs/:runId', async (c) => {
    const user = await requireUser(c), organizationId = c.req.query('organizationId') ?? '', runId = c.req.param('runId')
    if (!validUuid(organizationId) || !validUuid(runId)) return c.json({ error:'not_found' },404)
    return c.json(await ozonOrders.run(user.id,organizationId,runId))
  })

  app.get('/api/ozon/stores/:storeId/products', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.query('organizationId') ?? ''
    const accountId = c.req.param('storeId')
    if (!validUuid(organizationId) || !validUuid(accountId)) return c.json({ error: 'not_found' }, 404)
    const rawLimit = c.req.query('limit')
    return c.json(await ozonProducts.listProducts(user.id, organizationId, accountId, {
      status: c.req.query('status'), mappingStatus: c.req.query('mappingStatus'),
      q: c.req.query('q') ?? '', cursor: c.req.query('cursor'), limit: rawLimit === undefined ? 10 : Number(rawLimit),
    }))
  })

  app.get('/api/ozon/stores/:storeId/products/:listingId/source', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.query('organizationId') ?? ''
    const accountId = c.req.param('storeId')
    const listingId = c.req.param('listingId')
    if (!validUuid(organizationId) || !validUuid(accountId) || !validUuid(listingId)) return c.json({ error: 'not_found' }, 404)
    return c.json(await ozonProducts.sourceProduct(user.id, organizationId, accountId, listingId))
  })

  app.get('/api/ozon/skus', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.query('organizationId') ?? ''
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ skus: await ozonProducts.listSkus(user.id, organizationId, c.req.query('q') ?? '') })
  })

  app.post('/api/ozon/stores/:storeId/sync', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.query('organizationId') ?? ''
    const accountId = c.req.param('storeId')
    if (!validUuid(organizationId) || !validUuid(accountId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ run: await ozonProducts.sync(user.id, organizationId, accountId, c.req.header('Idempotency-Key') ?? '') })
  })

  app.get('/api/ozon/sync-runs/:runId', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.query('organizationId') ?? ''
    const runId = c.req.param('runId')
    if (!validUuid(organizationId) || !validUuid(runId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ run: await ozonProducts.getRun(user.id, organizationId, runId) })
  })

  /** 关键词分析浏览器路由由 Cookie 会话解析用户，再校验 capability 与组织/店铺范围。 */
  app.get('/api/ozon/keyword-analysis/stores', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.query('organizationId') ?? ''
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ stores: await ozonKeywordAnalysis.stores(user.id, organizationId) })
  })
  app.get('/api/ozon/keyword-analysis/overview', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.query('organizationId') ?? ''
    const storeId = c.req.query('storeId') ?? ''
    const from = c.req.query('from')
    const to = c.req.query('to')
    const sku = c.req.query('sku')
    const term = c.req.query('term')
    const onlyOrderTerms = c.req.query('onlyOrderTerms') === 'true'
    const onlyEmbeddedTerms = c.req.query('onlyEmbeddedTerms') === 'true'
    const validDay = (value: string | undefined) => value === undefined || (/^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)))
    if (!validUuid(organizationId) || !validUuid(storeId)) return c.json({ error: 'not_found' }, 404)
    if (!validDay(from) || !validDay(to) || (sku !== undefined && sku.length > 160) || (term !== undefined && term.length > 500)) return c.json({ error: 'invalid_filter' }, 400)
    if (onlyEmbeddedTerms && !sku?.trim()) return c.json({ error: 'embedded_filter_requires_sku' }, 400)
    return c.json(await ozonKeywordAnalysis.overview(user.id, organizationId, storeId, {
      from, to, sku, term, onlyOrderTerms, onlyEmbeddedTerms,
    }))
  })
  app.get('/api/ozon/keyword-analysis/attribution', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.query('organizationId') ?? ''
    const storeId = c.req.query('storeId') ?? ''
    const sku = c.req.query('sku') ?? ''
    const batchId = c.req.query('batchId')
    if (!validUuid(organizationId) || !validUuid(storeId) || !sku || sku.length > 160 || (batchId !== undefined && batchId.length > 160)) return c.json({ error: 'not_found' }, 404)
    return c.json(await ozonKeywordAnalysis.attribution(user.id, organizationId, storeId, sku, batchId))
  })
  app.put('/api/ozon/keyword-analysis/translations', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.query('organizationId') ?? ''
    const storeId = c.req.query('storeId') ?? ''
    const input = await readJson(c)
    if (!validUuid(organizationId) || !validUuid(storeId) || !input
      || Object.keys(input).some((key) => !['queryNorm', 'queryRu', 'translation', 'intent'].includes(key))
      || typeof input.queryNorm !== 'string' || input.queryNorm.length < 1 || input.queryNorm.length > 500
      || typeof input.queryRu !== 'string' || input.queryRu.length < 1 || input.queryRu.length > 500
      || typeof input.translation !== 'string' || input.translation.length > 500
      || (input.intent !== null && typeof input.intent !== 'string')
      || (typeof input.intent === 'string' && input.intent.length > 1000)) return c.json({ error: 'invalid_translation' }, 400)
    return c.json(await ozonKeywordAnalysis.saveTranslation(user.id, organizationId, storeId, {
      queryNorm: input.queryNorm, queryRu: input.queryRu, translation: input.translation, intent: input.intent as string | null,
    }))
  })

  app.get('/api/ozon/keyword-analysis/trajectory', async (c) => {
    const user = await requireUser(c); const organizationId = c.req.query('organizationId') ?? ''; const storeId = c.req.query('storeId') ?? ''; const queryNorm = c.req.query('queryNorm') ?? ''; const sku = c.req.query('sku')
    if (!validUuid(organizationId) || !validUuid(storeId) || !queryNorm || queryNorm.length > 500 || (sku && sku.length > 160)) return c.json({ error: 'invalid_filter' }, 400)
    return c.json(await ozonKeywordAnalysis.trajectory(user.id, organizationId, storeId, queryNorm, sku))
  })
  app.get('/api/ozon/keyword-analysis/sku-images', async (c) => {
    const user = await requireUser(c); const organizationId = c.req.query('organizationId') ?? ''; const storeId = c.req.query('storeId') ?? ''; const skus = (c.req.query('skus') ?? '').split(',')
    if (!validUuid(organizationId) || !validUuid(storeId) || skus.length > 200 || skus.some((sku) => sku.length > 160)) return c.json({ error: 'invalid_filter' }, 400)
    return c.json({ items: await ozonKeywordAnalysis.skuImages(user.id, organizationId, storeId, skus) })
  })
  app.get('/api/ozon/keyword-analysis/batches', async (c) => {
    const user = await requireUser(c); const organizationId = c.req.query('organizationId') ?? ''; const storeId = c.req.query('storeId') ?? ''
    const page = Number(c.req.query('page') ?? 1); const pageSize = Number(c.req.query('pageSize') ?? 10); const type = c.req.query('type'); const from = c.req.query('from'); const to = c.req.query('to')
    const validDay = (value: string | undefined) => value === undefined || (/^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)))
    if (!validUuid(organizationId) || !validUuid(storeId) || !Number.isInteger(page) || page < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100 || (type && !['title','tags','description','price_promo','mixed'].includes(type)) || !validDay(from) || !validDay(to)) return c.json({ error: 'invalid_filter' }, 400)
    return c.json(await ozonKeywordAnalysis.batches(user.id, organizationId, storeId, { page, pageSize, sku: c.req.query('sku'), type, from, to }))
  })
  app.post('/api/ozon/keyword-analysis/batches', async (c) => {
    const user = await requireUser(c); const organizationId = c.req.query('organizationId') ?? ''; const storeId = c.req.query('storeId') ?? ''; const input = await readJson(c)
    if (!validUuid(organizationId) || !validUuid(storeId) || !input || typeof input.batchId !== 'string' || input.batchId.length < 1 || input.batchId.length > 160 || typeof input.sku !== 'string' || !input.sku || input.sku.length > 160 || typeof input.effectiveAt !== 'string' || Number.isNaN(Date.parse(input.effectiveAt)) || !['title','tags','description','price_promo','mixed'].includes(String(input.type)) || !Array.isArray(input.changedFields) || !Array.isArray(input.removedKeywords) || !Array.isArray(input.confounders) || (input.slotsJson !== undefined && typeof input.slotsJson !== 'string') || [...input.changedFields, ...input.removedKeywords, ...input.confounders].some((item) => typeof item !== 'string' || item.length > 500)) return c.json({ error: 'invalid_batch' }, 400)
    let targetKeywords: string[]
    try { targetKeywords = typeof input.slotsJson === 'string' ? parseKeywordSlots(input.slotsJson).values : Array.isArray(input.targetKeywords) && input.targetKeywords.every((item) => typeof item === 'string' && item.length <= 500) ? input.targetKeywords as string[] : [] } catch { return c.json({ error: 'invalid_slots' }, 400) }
    if (!targetKeywords.length && input.slotsJson === undefined && !Array.isArray(input.targetKeywords)) return c.json({ error: 'invalid_slots' }, 400)
    return c.json(await ozonKeywordAnalysis.createBatch(user.id, organizationId, storeId, { batchId: input.batchId as string, sku: input.sku as string, effectiveAt: input.effectiveAt as string, type: String(input.type), changedFields: input.changedFields as string[], targetKeywords, removedKeywords: input.removedKeywords as string[], confounders: input.confounders as string[], hypothesis: typeof input.hypothesis === 'string' ? input.hypothesis : null, reviewNote: typeof input.reviewNote === 'string' ? input.reviewNote : null }), 201)
  })
  app.get('/api/ozon/keyword-analysis/ops/runs', async (c) => {
    const user = await requireUser(c); const organizationId = c.req.query('organizationId') ?? ''; const storeId = c.req.query('storeId') ?? ''; const page = Number(c.req.query('page') ?? 1); const pageSize = Number(c.req.query('pageSize') ?? 10)
    if (!validUuid(organizationId) || !validUuid(storeId) || !Number.isInteger(page) || page < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 30) return c.json({ error: 'invalid_filter' }, 400)
    return c.json(await ozonKeywordAnalysis.ops(user.id, organizationId, storeId, page, pageSize))
  })
  app.post('/api/ozon/keyword-analysis/ops/runs/:runId/timeout', async (c) => {
    const user = await requireUser(c); const organizationId = c.req.query('organizationId') ?? ''; const storeId = c.req.query('storeId') ?? ''; const runId = c.req.param('runId')
    if (!validUuid(organizationId) || !validUuid(storeId) || runId.length > 160) return c.json({ error: 'not_found' }, 404)
    return c.json(await ozonKeywordAnalysis.timeOutRun(user.id, organizationId, storeId, runId))
  })
  app.get('/api/ozon/keyword-analysis/ops/jobs', async (c) => {
    const user = await requireUser(c); const organizationId = c.req.query('organizationId') ?? ''; const storeId = c.req.query('storeId') ?? ''; const page = Number(c.req.query('page') ?? 1); const pageSize = Number(c.req.query('pageSize') ?? 10)
    if (!validUuid(organizationId) || !validUuid(storeId) || !Number.isInteger(page) || page < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) return c.json({ error: 'invalid_filter' }, 400)
    return c.json(await ozonKeywordAnalysis.jobs(user.id, organizationId, storeId, page, pageSize))
  })
  app.post('/api/ozon/keyword-analysis/ops/jobs', async (c) => {
    const user = await requireUser(c); const organizationId = c.req.query('organizationId') ?? ''; const storeId = c.req.query('storeId') ?? ''; const input = await readJson(c)
    if (!validUuid(organizationId) || !validUuid(storeId) || !input || typeof input.jobId !== 'string' || input.jobId.length > 160 || typeof input.sku !== 'string' || !input.sku || typeof input.queryRaw !== 'string' || !input.queryRaw || input.queryRaw.length > 500 || typeof input.region !== 'string' || !input.region || input.region.length > 100 || !Number.isInteger(input.priority) || !Number.isInteger(Date.parse(String(input.scheduledFor)))) return c.json({ error: 'invalid_job' }, 400)
    return c.json(await ozonKeywordAnalysis.createJob(user.id, organizationId, storeId, { jobId: input.jobId as string, sku: input.sku as string, queryRaw: input.queryRaw as string, region: input.region as string, priority: input.priority as number, scheduledFor: input.scheduledFor as string }), 201)
  })
  app.delete('/api/ozon/keyword-analysis/ops/jobs/:jobId', async (c) => {
    const user = await requireUser(c); const organizationId = c.req.query('organizationId') ?? ''; const storeId = c.req.query('storeId') ?? ''; const jobId = c.req.param('jobId')
    if (!validUuid(organizationId) || !validUuid(storeId) || jobId.length > 160) return c.json({ error: 'not_found' }, 404)
    return c.json(await ozonKeywordAnalysis.cancelJob(user.id, organizationId, storeId, jobId))
  })
  app.get('/api/ozon/keyword-analysis/ops/tokens', async (c) => {
    const user = await requireUser(c); const organizationId = c.req.query('organizationId') ?? ''
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ tokens: await ozonKeywordTokens.list(user.id, organizationId) })
  })
  app.post('/api/ozon/keyword-analysis/ops/tokens', async (c) => {
    const user = await requireUser(c); const organizationId = c.req.query('organizationId') ?? ''; const input = await readJson(c)
    if (!validUuid(organizationId) || !input || typeof input.storeId !== 'string' || !validUuid(input.storeId)) return c.json({ error: 'invalid_token_request' }, 400)
    return c.json(await ozonKeywordTokens.issue(user.id, organizationId, input.storeId), 201)
  })
  app.post('/api/ozon/keyword-analysis/ops/tokens/:tokenId/rotate', async (c) => {
    const user = await requireUser(c); const organizationId = c.req.query('organizationId') ?? ''; const input = await readJson(c)
    if (!validUuid(organizationId) || !input || (input.expiresAt !== undefined && input.expiresAt !== null && typeof input.expiresAt !== 'string')) return c.json({ error: 'invalid_token_request' }, 400)
    return c.json(await ozonKeywordTokens.rotate(user.id, organizationId, c.req.param('tokenId'), (input.expiresAt as string | null) ?? null))
  })
  app.post('/api/ozon/keyword-analysis/ops/tokens/:tokenId/revoke', async (c) => {
    const user = await requireUser(c); const organizationId = c.req.query('organizationId') ?? ''
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ revoked: await ozonKeywordTokens.revoke(user.id, organizationId, c.req.param('tokenId')) })
  })

  app.put('/api/ozon/stores/:storeId/products/:listingId/mapping', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.query('organizationId') ?? ''
    const accountId = c.req.param('storeId')
    const listingId = c.req.param('listingId')
    if (!validUuid(organizationId) || !validUuid(accountId) || !validUuid(listingId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    if (!input || Object.keys(input).length !== 1 || typeof input.skuId !== 'string' || !validUuid(input.skuId)) {
      return c.json({ error: 'ozon_products_invalid_input' }, 400)
    }
    await ozonProducts.mapSku(user.id, organizationId, accountId, listingId, input.skuId)
    return c.json({ ok: true })
  })

  app.delete('/api/ozon/stores/:storeId/products/:listingId/mapping', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.query('organizationId') ?? ''
    const accountId = c.req.param('storeId')
    const listingId = c.req.param('listingId')
    if (!validUuid(organizationId) || !validUuid(accountId) || !validUuid(listingId)) return c.json({ error: 'not_found' }, 404)
    await ozonProducts.unmapSku(user.id, organizationId, accountId, listingId)
    return c.json({ ok: true })
  })

  app.get('/api/organizations/:organizationId/products', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ products: await catalog.listProducts(user.id, organizationId, c.req.query('q') ?? '') })
  })

  app.get('/api/organizations/:organizationId/products/code-preview', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ productCode: await catalog.previewProductCode(user.id, organizationId) })
  })

  app.get('/api/organizations/:organizationId/products/:productId', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    const productId = c.req.param('productId')
    if (!validUuid(organizationId) || !validUuid(productId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ bundle: await catalog.getProduct(user.id, organizationId, productId) })
  })

  /** 商品图片使用私有 OSS Bucket；上传、显示与清理全部经过会话和组织权限校验。 */
  app.post('/api/organizations/:organizationId/products/:productId/media', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    const productId = c.req.param('productId')
    if (!validUuid(organizationId) || !validUuid(productId)) return c.json({ error: 'not_found' }, 404)
    if (!objectStorage) return c.json({ error: 'object_storage_not_configured' }, 503)
    const contentLength = Number(c.req.header('content-length') ?? 0)
    if (Number.isFinite(contentLength) && contentLength > 10 * 1024 * 1024 + 65_536) {
      return c.json({ error: 'request_too_large' }, 413)
    }
    let data: FormData | null
    try {
      data = await readBoundedFormData(c.req.raw, 10 * 1024 * 1024 + 65_536)
    } catch {
      return c.json({ error: 'catalog_invalid_media' }, 400)
    }
    if (!data) return c.json({ error: 'request_too_large' }, 413)
    const file = data.get('file')
    const sortOrder = Number(data.get('sortOrder'))
    if (!(file instanceof File) || !Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 6 || file.size < 1 || file.size > 10 * 1024 * 1024) {
      return c.json({ error: 'catalog_invalid_media' }, 400)
    }
    const contentType = await imageContentType(file)
    if (!contentType || contentType !== file.type.toLowerCase()) return c.json({ error: 'catalog_invalid_media' }, 400)
    await catalog.authorizeProductMediaWrite(user.id, organizationId, productId)
    const mediaId = crypto.randomUUID()
    const extension = contentType === 'image/jpeg' ? 'jpg' : contentType.split('/')[1]
    const objectKey = `organizations/${organizationId}/products/${productId}/${mediaId}.${extension}`
    await objectStorage.put(objectKey, file, contentType)
    try {
      const media = await catalog.addProductMedia(user.id, organizationId, productId, {
        id: mediaId,
        objectKey,
        contentType,
        altText: sortOrder === 0 ? '商品主图' : `商品详情图 ${sortOrder}`,
        sortOrder,
      })
      for (const oldObjectKey of media.removedObjectKeys) {
        try {
          await objectStorage.delete(oldObjectKey)
        } catch {
          console.warn('[oss_replaced_object_cleanup_failed]')
        }
      }
      return c.json({ media: { id: media.id, sort_order: media.sort_order } }, 201)
    } catch (error) {
      try {
        await objectStorage.delete(objectKey)
      } catch {
        console.warn('[oss_upload_orphan_cleanup_failed]')
      }
      throw error
    }
  })

  /** 把当前排序保存为主图顺序；未保留的旧媒体从数据库移除并清理对应 OSS 对象。 */
  app.put('/api/organizations/:organizationId/products/:productId/media/order', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    const productId = c.req.param('productId')
    if (!validUuid(organizationId) || !validUuid(productId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    if (!input || !Array.isArray(input.mediaIds) || input.mediaIds.some((id) => typeof id !== 'string' || !validUuid(id))) {
      return c.json({ error: 'catalog_invalid_media' }, 400)
    }
    const result = await catalog.arrangeProductMedia(user.id, organizationId, productId, input.mediaIds as string[], Boolean(objectStorage))
    if (objectStorage) {
      for (const objectKey of result.removedObjectKeys) {
        try {
          await objectStorage.delete(objectKey)
        } catch {
          console.warn('[oss_removed_object_cleanup_failed]')
        }
      }
    }
    return c.json({ saved: true })
  })

  /** 私有图片经已登录会话与 catalog.view 或 purchase.view 权限读取，不向浏览器暴露 OSS 对象键。 */
  app.get('/api/organizations/:organizationId/products/:productId/media/:mediaId', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    const productId = c.req.param('productId')
    const mediaId = c.req.param('mediaId')
    if (!validUuid(organizationId) || !validUuid(productId) || !validUuid(mediaId)) return c.json({ error: 'not_found' }, 404)
    if (!objectStorage) return c.json({ error: 'object_storage_not_configured' }, 503)
    const media = await catalog.getProductMedia(user.id, organizationId, productId, mediaId)
    if (!media.object_key) return c.json({ error: 'not_found' }, 404)
    const response = await objectStorage.get(media.object_key)
    const allowedTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
    const contentType = allowedTypes.has(media.media_type) ? media.media_type : 'application/octet-stream'
    return new Response(response.body, {
      headers: {
        'Cache-Control': 'private, no-store',
        'Content-Type': contentType,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    })
  })

  app.get('/api/organizations/:organizationId/suppliers', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    const page = Number(c.req.query('page') ?? 1)
    const pageSize = Number(c.req.query('pageSize') ?? 20)
    const status = c.req.query('status') ?? 'all'
    if (status !== 'all' && status !== 'active' && status !== 'archived') return c.json({ error: 'catalog_invalid_supplier_status' }, 400)
    return c.json(await catalog.listSuppliers(user.id, organizationId, {
      query: c.req.query('q') ?? '',
      status,
      page,
      pageSize,
    }))
  })

  /** 商品建档建议走独立查询，覆盖组织内全部合作中供应商，不占用列表分页额度。 */
  app.get('/api/organizations/:organizationId/supplier-suggestions', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ suppliers: await catalog.listSupplierSuggestions(user.id, organizationId, c.req.query('q') ?? '') })
  })

  app.get('/api/organizations/:organizationId/suppliers/:supplierId', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    const supplierId = c.req.param('supplierId')
    if (!validUuid(organizationId) || !validUuid(supplierId)) return c.json({ error: 'not_found' }, 404)
    return c.json({ supplier: await catalog.getSupplier(user.id, organizationId, supplierId) })
  })

  app.post('/api/organizations/:organizationId/products', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    if (!input) return c.json({ error: 'catalog_invalid_input' }, 400)
    return c.json({ bundle: await catalog.createProduct(user.id, organizationId, input) }, 201)
  })

  app.patch('/api/organizations/:organizationId/products/:productId', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    const productId = c.req.param('productId')
    if (!validUuid(organizationId) || !validUuid(productId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    if (!input) return c.json({ error: 'catalog_invalid_input' }, 400)
    return c.json({ bundle: await catalog.updateProduct(user.id, organizationId, productId, input) })
  })

  app.post('/api/organizations/:organizationId/suppliers', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    if (!input) return c.json({ error: 'catalog_invalid_input' }, 400)
    return c.json({ bundle: await catalog.createSupplier(user.id, organizationId, input) }, 201)
  })

  app.patch('/api/organizations/:organizationId/suppliers/:supplierId', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    const supplierId = c.req.param('supplierId')
    if (!validUuid(organizationId) || !validUuid(supplierId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    if (!input) return c.json({ error: 'catalog_invalid_input' }, 400)
    return c.json({ supplier: await catalog.updateSupplier(user.id, organizationId, supplierId, input) })
  })

  app.post('/api/organizations/:organizationId/catalog/import', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    if (!input
      || (input.dataDomain !== 'products' && input.dataDomain !== 'suppliers')
      || typeof input.content !== 'string'
      || input.content.length > 1_000_000
      || (input.fileName !== undefined && typeof input.fileName !== 'string')) {
      return c.json({ error: 'catalog_invalid_input' }, 400)
    }
    return c.json({
      result: await catalog.importCsv(
        user.id,
        organizationId,
        input.dataDomain,
        typeof input.fileName === 'string' ? input.fileName : 'import.csv',
        input.content,
      ),
    }, 201)
  })

  /**
   * 浏览器 Agent 授权流程：
   * 1. Agent 带 PKCE 参数访问 /oauth/authorize；
   * 2. 服务端创建一次性请求并跳转供应商无关的 /oauth/consent；
   * 3. 已登录用户审批后收到授权码；
   * 4. Agent 使用 code_verifier 在 /oauth/token 换取 opaque tokens。
   */
  app.get('/oauth/authorize', async (c) => {
    const authorizationId = await oauth.createAuthorizationRequest({
      responseType: c.req.query('response_type') ?? '',
      clientId: c.req.query('client_id') ?? '',
      redirectUri: c.req.query('redirect_uri') ?? '',
      scope: c.req.query('scope') ?? '',
      state: c.req.query('state'),
      codeChallenge: c.req.query('code_challenge') ?? '',
      codeChallengeMethod: c.req.query('code_challenge_method') ?? '',
    })
    return c.redirect(authorizationPath(authorizationId, c.req.url, runtime.appOrigin).toString(), 302)
  })

  app.get('/api/oauth/authorizations/:authorizationId', async (c) => {
    const user = await requireUser(c)
    const authorizationId = c.req.param('authorizationId')
    if (!validUuid(authorizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json(await oauth.authorizationDetails(authorizationId, user.id, user.email))
  })

  app.post('/api/oauth/authorizations/:authorizationId/consent', async (c) => {
    const user = await requireUser(c)
    const authorizationId = c.req.param('authorizationId')
    if (!validUuid(authorizationId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    if (!input || (input.action !== 'approve' && input.action !== 'deny')) {
      return c.json({ error: 'invalid_oauth_consent_action' }, 400)
    }
    return c.json(await oauth.decideAuthorization(authorizationId, user.id, input.action))
  })

  app.get('/api/oauth/grants', async (c) => {
    const user = await requireUser(c)
    return c.json({ grants: await oauth.listGrants(user.id) })
  })

  app.delete('/api/oauth/grants/:clientId', async (c) => {
    const user = await requireUser(c)
    await oauth.revokeGrant(user.id, c.req.param('clientId'))
    return c.json({ revoked: true })
  })

  /** 1688 文件先在内存中限长解析；用户确认后才提交快照，不产生收货或成本流水。 */
  async function readProcurementUpload(c: Context) {
    let form: FormData | null
    try {
      form = await readBoundedFormData(c.req.raw, 10 * 1024 * 1024 + 65_536)
    } catch {
      throw new AppError('procurement_import_invalid_form', 400)
    }
    if (!form) throw new AppError('procurement_import_too_large', 413)
    const file = form.get('file')
    if (!(file instanceof File) || !file.name || file.name.length > 200) {
      throw new AppError('procurement_import_file_required', 400)
    }
    const supplierSelection = form.get('createSupplierNames')
    let createSupplierNames: unknown = []
    if (supplierSelection !== null && supplierSelection !== '') {
      if (typeof supplierSelection !== 'string' || supplierSelection.length > 500_000) {
        throw new AppError('invalid_procurement_supplier_selection', 400)
      }
      try {
        createSupplierNames = JSON.parse(supplierSelection)
      } catch {
        throw new AppError('invalid_procurement_supplier_selection', 400)
      }
    }
    return { fileName: file.name, bytes: new Uint8Array(await file.arrayBuffer()), createSupplierNames }
  }

  app.post('/api/organizations/:organizationId/procurement/import-preview', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    const upload = await readProcurementUpload(c)
    return c.json({ preview: await procurement.preview(user.id, organizationId, upload.fileName, upload.bytes) })
  })

  app.post('/api/organizations/:organizationId/procurement/import', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    const upload = await readProcurementUpload(c)
    return c.json({ result: await procurement.importSnapshot(user.id, organizationId, upload.fileName, upload.bytes, upload.createSupplierNames) }, 201)
  })

  /** 采购主清单由服务端验证组织查看权；未分类队列有独立端点，建议仅作人工参考。 */
  app.get('/api/organizations/:organizationId/procurement/orders', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json(await procurement.listOrders(user.id, organizationId, {
      filter:c.req.query('filter') ?? 'all', page:Number(c.req.query('page') ?? 1), pageSize:Number(c.req.query('pageSize') ?? 50),
      query:c.req.query('q') ?? '', dateFrom:c.req.query('dateFrom'), dateTo:c.req.query('dateTo'), productAttribute:c.req.query('productAttribute') ?? 'all',
    }))
  })

  app.get('/api/organizations/:organizationId/procurement/purpose-queue', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json(await procurement.listOrders(user.id, organizationId, {
      filter:'unclassified', page:Number(c.req.query('page') ?? 1), pageSize:Number(c.req.query('pageSize') ?? 100),
      query:c.req.query('q') ?? '', dateFrom:c.req.query('dateFrom'), dateTo:c.req.query('dateTo'), productAttribute:'all',
    }))
  })

  /** 用途批量操作上限由服务层复核；每一行均经过组织范围锁定、状态校验和审计。 */
  app.patch('/api/organizations/:organizationId/procurement/purpose', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    if (!input || !Array.isArray(input.lineIds) || typeof input.purpose !== 'string') {
      throw new AppError('invalid_procurement_purpose_request', 400)
    }
    return c.json(await procurement.markPurpose(user.id, organizationId, input.lineIds as string[], input.purpose))
  })

  app.get('/api/organizations/:organizationId/procurement/lines/:lineId/sku-candidates', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId) || !validUuid(c.req.param('lineId'))) return c.json({ error: 'not_found' }, 404)
    return c.json(await procurement.skuCandidates(user.id, organizationId, c.req.param('lineId')))
  })

  app.post('/api/organizations/:organizationId/procurement/sku-confirmations', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    const input = await readJson(c)
    if (!input || !Array.isArray(input.links) || typeof input.idempotencyKey !== 'string') throw new AppError('invalid_sku_confirmation', 400)
    return c.json(await procurement.confirmSkuLinks(user.id, organizationId, input.links as Array<{ lineId: string; skuId: string; expectedUpdatedAt: string; method?: string; remember?: boolean }>, input.idempotencyKey))
  })

  app.get('/api/organizations/:organizationId/procurement/sku-memories', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    return c.json(await procurement.listMappingMemory(user.id, organizationId, c.req.query('q') ?? ''))
  })

  app.get('/api/organizations/:organizationId/procurement/sku-search', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    if (!validUuid(organizationId)) return c.json({ error: 'not_found' }, 404)
    const productId = c.req.query('productId')
    if (productId !== undefined && productId !== '' && !validUuid(productId)) {
      return c.json({ error: 'invalid_product_id' }, 400)
    }
    return c.json(await procurement.searchSkus(user.id, organizationId, c.req.query('q') ?? '', {
      productId: productId || undefined,
    }))
  })

  app.delete('/api/organizations/:organizationId/procurement/sku-memories/:memoryId', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    const memoryId = c.req.param('memoryId')
    if (!validUuid(organizationId) || !validUuid(memoryId)) return c.json({ error: 'not_found' }, 404)
    return c.json(await procurement.deactivateMappingMemory(user.id, organizationId, memoryId))
  })

  app.post('/api/organizations/:organizationId/procurement/lines/:lineId/quick-create', async (c) => {
    const user = await requireUser(c)
    const organizationId = c.req.param('organizationId')
    const lineId = c.req.param('lineId')
    if (!validUuid(organizationId) || !validUuid(lineId)) return c.json({ error: 'not_found' }, 404)
    await capabilities.require(user.id, organizationId, 'purchase.edit')
    await capabilities.require(user.id, organizationId, 'catalog.edit')
    const input = await readJson(c)
    if (!input || typeof input.name !== 'string' || typeof input.idempotencyKey !== 'string'
      || !input.variantAttributes || typeof input.variantAttributes !== 'object' || Array.isArray(input.variantAttributes)) throw new AppError('invalid_quick_create', 400)
    await procurement.assertQuickCreateAllowed(user.id, organizationId, lineId, String(input.expectedUpdatedAt ?? ''), input.idempotencyKey)
    const bundle = await catalog.createProduct(user.id, organizationId, {
      name: input.name,
      sourceKey: `procurement-sku:${input.idempotencyKey}`,
      skus: [{ variantAttributes: input.variantAttributes, unitCode: input.unitCode, sourceKey: `procurement-sku:${input.idempotencyKey}:1` }],
      supplierOffers: [],
    }, 'manual', `procurement-sku:${input.idempotencyKey}`)
    const sku = bundle.skus[0]
    if (!sku) throw new AppError('catalog_create_failed', 503)
    await procurement.assertQuickCreateAllowed(user.id, organizationId, lineId, String(input.expectedUpdatedAt ?? ''), input.idempotencyKey, sku.id)
    const result = await procurement.confirmSkuLinks(user.id, organizationId, [{
      lineId, skuId: sku.id, expectedUpdatedAt: String(input.expectedUpdatedAt ?? ''), method: 'quick_create', remember: input.remember !== false,
    }], `quick-create:${input.idempotencyKey}`)
    const linked = result as { linkedCount: number; lineIds: string[] }
    return c.json({ ...linked, productCode: bundle.product.product_code, skuCode: sku.sku_code }, 201)
  })

  app.get('/.well-known/oauth-authorization-server', (c) => {
    c.header('Cache-Control', 'public, max-age=300')
    return c.json(oauth.authorizationServerMetadata(c.req.url))
  })

  app.post('/oauth/token', async (c) => {
    c.header('Cache-Control', 'no-store')
    const form = await c.req.parseBody()
    const response = await oauth.exchangeToken({
      grantType: stringFormValue(form.grant_type),
      clientId: stringFormValue(form.client_id),
      code: stringFormValue(form.code) || undefined,
      redirectUri: stringFormValue(form.redirect_uri) || undefined,
      codeVerifier: stringFormValue(form.code_verifier) || undefined,
      refreshToken: stringFormValue(form.refresh_token) || undefined,
    })
    return c.json(response)
  })

  app.post('/oauth/revoke', async (c) => {
    c.header('Cache-Control', 'no-store')
    const form = await c.req.parseBody()
    await oauth.revokeToken(
      stringFormValue(form.client_id),
      stringFormValue(form.token),
    )
    return c.json({ revoked: true })
  })

  mountMcp(app, runtime, oauth)

  // 采集器 v1 使用独立 Bearer 边界，不经过浏览器 Origin/Cookie 鉴权。
  const keywordTokenKeyVersion = Number(process.env.OZON_KEYWORD_TOKEN_HMAC_KEY_VERSION ?? 1)
  app.route('/api/v1', createOzonKeywordsRouter(
    database,
    process.env.OZON_KEYWORD_TOKEN_HMAC_SECRET ?? '',
    Number.isInteger(keywordTokenKeyVersion) && keywordTokenKeyVersion > 0 ? keywordTokenKeyVersion : 1,
  ))

  app.notFound((c) => c.json({ error: 'not_found' }, 404))
  return app
}
