import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto'
import type { RuntimeConfig } from './config.js'
import type { Database, Queryable } from './db.js'
import { AppError, isUniqueViolation } from './errors.js'
import { hashPassword } from './password.js'
import { AUTH_LIMITS, meetsRegistrationPasswordPolicy } from './registration-domain.js'
import { decryptInviteCode, encryptInviteCode } from './invite-code-crypto.js'

export type VerificationEmailSender = {
  sendVerification(email: string, code: string): Promise<void>
}

type RegistrationRow = { id: string; email: string; display_name: string }
type CaptchaProvider = 'altcha' | 'hcaptcha' | 'honeypot' | 'aliyun_captcha'
type CaptchaPurpose = 'registration' | 'login' | 'email'
type CaptchaChallenge = {
  nonce: string
  provider: CaptchaProvider
  purpose: CaptchaPurpose
  issuedAt: number
  expiresAt: number
  difficulty: number
  signature: string
}

type AliyunCaptchaVerifyResponse = {
  RequestId?: unknown
  Code?: unknown
  Message?: unknown
  Success?: unknown
  Result?: {
    VerifyResult?: unknown
    VerifyCode?: unknown
  }
}

const sha256 = (value: string) => createHash('sha256').update(value).digest()
const emailHash = (email: string) => sha256(email.trim().toLowerCase())
const nonceHash = (nonce: string) => sha256(nonce)
const localCaptchaSigningKey = randomBytes(32).toString('base64url')

/** 认证注册流程、邮件验证码、邀请码和共享限流的应用服务。 */
export class RegistrationService {
  constructor(
    private readonly database: Database,
    private readonly runtime: RuntimeConfig,
    private readonly emailSender?: VerificationEmailSender,
  ) {}

  private signingSecret() {
    // 生产启动时由运行配置强制要求稳定密钥；仅 development 使用随机进程密钥。
    return this.runtime.altchaSigningSecret ?? localCaptchaSigningKey
  }

  private signCaptchaChallenge(challenge: Omit<CaptchaChallenge, 'signature'>) {
    return createHmac('sha256', this.signingSecret())
      .update(`${challenge.nonce}.${challenge.provider}.${challenge.purpose}.${challenge.issuedAt}.${challenge.expiresAt}.${challenge.difficulty}`)
      .digest('base64url')
  }

  /** 读取有效注册验证码通道；Aliyun 部署覆盖优先于平台设置。 */
  async captchaConfiguration() {
    if (this.runtime.captchaProvider !== 'altcha') return this.runtime.captchaProvider
    const result = await this.database.query<{ value: unknown }>(
      `select value from sellyond.platform_settings where key = 'aliyun_captcha_enabled'`,
    )
    return result.rows[0]?.value === true ? 'aliyun_captcha' : 'altcha'
  }

  /** 每个来源 10 分钟至多创建 60 个 challenge，并分批清除过期/已消费记录。 */
  async createCaptchaChallenge(ip: string, purpose: CaptchaPurpose) {
    const rate = await this.incrementLimit('captcha_challenge_ip', sha256(ip), 10 * 60_000, 0)
    if (rate.count > 60) throw new AppError('auth_rate_limited', 429)
    await this.database.query(
      `delete from sellyond.captcha_challenges where nonce_hash in (
         select nonce_hash from sellyond.captcha_challenges
         where consumed_at is null and expires_at <= now()
         order by expires_at asc limit 100
       )`,
    )
    await this.database.query(
      `delete from sellyond.captcha_challenges where nonce_hash in (
         select nonce_hash from sellyond.captcha_challenges
         where consumed_at is not null
         order by consumed_at asc limit 100
       )`,
    )
    const provider = await this.captchaConfiguration()
    const nonce = randomBytes(24).toString('base64url')
    const issuedAt = Date.now()
    const expiresAt = Date.now() + 5 * 60_000
    const difficulty = provider === 'altcha' ? 12 : 0
    const unsigned = { nonce, provider: provider as CaptchaProvider, purpose, issuedAt, expiresAt, difficulty }
    const challenge: CaptchaChallenge = { ...unsigned, signature: this.signCaptchaChallenge(unsigned) }
    await this.database.query(
      `insert into sellyond.captcha_challenges (nonce_hash, challenge, expires_at)
       values ($1, $2, to_timestamp($3 / 1000.0))`,
      [nonceHash(nonce), challenge, expiresAt],
    )
    return {
      provider,
      ticket: challenge,
      ...(provider === 'altcha' ? { challenge: { nonce, expiresAt, difficulty } } : {}),
      ...(provider === 'aliyun_captcha' ? {
        siteKey: this.runtime.aliyunCaptchaSceneId,
        prefix: this.runtime.aliyunCaptchaPrefix,
        region: this.runtime.aliyunCaptchaRegion === 'cn-hangzhou' ? 'cn' : 'sgp',
        envConfigured: this.aliyunCaptchaConfigured(),
        clientWidgetStub: this.runtime.e2eCaptchaVerifierStub,
      } : {}),
      ...(provider === 'hcaptcha' ? { siteKey: this.runtime.hcaptchaSiteKey } : {}),
    }
  }

  private aliyunCaptchaConfigured() {
    return Boolean(this.runtime.aliyunCaptchaAccessKeyId && this.runtime.aliyunCaptchaAccessKeySecret
      && this.runtime.aliyunCaptchaSceneId && this.runtime.aliyunCaptchaPrefix)
  }

  /**
   * 记录阿里云协议失败的可操作字段；Message 可能回显请求片段，先做有界脱敏再写日志。
   * token 只在本方法调用栈内参与替换，绝不作为日志字段输出。
   */
  private logAliyunCaptchaFailure(event: string, host: string, status: number | undefined, purpose: CaptchaPurpose, token: string, result?: AliyunCaptchaVerifyResponse) {
    const text = (value: unknown) => {
      if (typeof value !== 'string') return undefined
      let message = value.slice(0, 256)
      const fragments = [
        token,
        token.length >= 8 ? token.slice(0, 8) : '',
        token.length >= 8 ? token.slice(-8) : '',
        this.runtime.aliyunCaptchaAccessKeyId,
        this.runtime.aliyunCaptchaAccessKeySecret,
        this.runtime.aliyunCaptchaSceneId,
      ].filter((fragment): fragment is string => Boolean(fragment && fragment.length >= 4))
      for (const fragment of fragments) {
        message = message.split(fragment).join('[REDACTED]')
        try { message = message.split(encodeURIComponent(fragment)).join('[REDACTED]') } catch { /* 字符串编码失败时保留已完成的基础替换。 */ }
      }
      return message.replace(/(?:captchaverifyparam|token|authorization|accesskey(?:id|secret)?|sceneid|ticket|email|password)\s*[:=]\s*[^,;\s}]+/gi, '[REDACTED]')
    }
    console.warn(`[captcha_aliyun_${event}]`, {
      status: status ?? 'network_error',
      provider: 'aliyun_captcha',
      purpose,
      region: this.runtime.aliyunCaptchaRegion,
      endpoint: host,
      requestId: text(result?.RequestId),
      code: text(result?.Code),
      message: text(result?.Message),
      success: typeof result?.Success === 'boolean' ? result.Success : undefined,
      verifyResult: typeof result?.Result?.VerifyResult === 'boolean' ? result.Result.VerifyResult : undefined,
      verifyCode: text(result?.Result?.VerifyCode),
    })
  }

  /** VerifyIntelligentCaptcha 经服务端请求，凭证和验证原文不会写入日志；null 只表示上游不可用。 */
  private async verifyAliyunCaptcha(token: string, purpose: CaptchaPurpose): Promise<boolean | null> {
    if (!this.aliyunCaptchaConfigured()) return false
    if (this.runtime.e2eCaptchaVerifierStub) return token.length > 0
    const region = this.runtime.aliyunCaptchaRegion === 'cn-hangzhou' ? 'cn-shanghai' : 'ap-southeast-1'
    const host = `captcha.${region}.aliyuncs.com`
    const endpoint = `https://${host}/`
    const date = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    const nonce = randomBytes(16).toString('hex')
    // VerifyIntelligentCaptcha 的 RPC body 是表单编码；签名必须对发送出去的精确字节计算。
    const body = new URLSearchParams({
      CaptchaVerifyParam: token,
      SceneId: this.runtime.aliyunCaptchaSceneId!,
    }).toString()
    const bodyHash = sha256(body).toString('hex')
    const headers: Record<string, string> = {
      host,
      'x-acs-action': 'VerifyIntelligentCaptcha',
      'x-acs-content-sha256': bodyHash,
      'x-acs-date': date,
      'x-acs-signature-nonce': nonce,
      'x-acs-version': '2023-03-05',
      'content-type': 'application/x-www-form-urlencoded',
    }
    const signedHeaders = Object.keys(headers).map((key) => key.toLowerCase()).sort().join(';')
    const canonicalHeaders = Object.keys(headers).map((key) => key.toLowerCase()).sort()
      .map((key) => `${key}:${headers[key]!.trim()}\n`).join('')
    const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${bodyHash}`
    const stringToSign = `ACS3-HMAC-SHA256\n${sha256(canonicalRequest).toString('hex')}`
    const signature = createHmac('sha256', this.runtime.aliyunCaptchaAccessKeySecret!)
      .update(stringToSign).digest('hex')
    headers.authorization = `ACS3-HMAC-SHA256 Credential=${this.runtime.aliyunCaptchaAccessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`
    delete headers.host
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers, body, signal: AbortSignal.timeout(3500),
      })
      let result: AliyunCaptchaVerifyResponse | undefined
      try {
        const parsed: unknown = await response.json()
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          result = parsed as AliyunCaptchaVerifyResponse
        }
      } catch {
        // 只有 HTTP 5xx 属于上游不可用；200/4xx 的 JSON 解析失败必须拒绝，不能触发登录降级。
        this.logAliyunCaptchaFailure('invalid_response', host, response.status, purpose, token)
        return response.status >= 500 ? null : false
      }
      // 4xx 说明客户端参数或协议请求无效，应拒绝；仅上游 5xx 可触发受控登录降级。
      if (response.status >= 400 && response.status < 500) {
        this.logAliyunCaptchaFailure('rejected', host, response.status, purpose, token, result)
        return false
      }
      if (response.status >= 500) {
        this.logAliyunCaptchaFailure('unavailable', host, response.status, purpose, token, result)
        return null
      }
      if (!response.ok) {
        this.logAliyunCaptchaFailure('rejected', host, response.status, purpose, token, result)
        return false
      }
      if (!result || result.Success !== true || result.Code !== 'Success' || !result.Result
        || typeof result.Result !== 'object' || Array.isArray(result.Result)
        || typeof result.Result.VerifyResult !== 'boolean') {
        this.logAliyunCaptchaFailure('rejected', host, response.status, purpose, token, result)
        return false
      }
      if (!result.Result.VerifyResult) this.logAliyunCaptchaFailure('rejected', host, response.status, purpose, token, result)
      return result.Result.VerifyResult
    } catch {
      // 网络故障、超时、无效 JSON 均为上游不可用；不得吞掉正常 VerifyResult=false。
      this.logAliyunCaptchaFailure('exception', host, undefined, purpose, token)
      return null
    }
  }

  /** 读取数据库中签发的 provider/purpose/expiry ticket，客户端字段不能选择弱验证通道。 */
  private async loadCaptchaTicket(value: unknown, purpose: CaptchaPurpose) {
    if (typeof value !== 'object' || value === null) return null
    const supplied = value as Partial<CaptchaChallenge>
    if (typeof supplied.nonce !== 'string' || typeof supplied.signature !== 'string'
      || supplied.purpose !== purpose || !['altcha', 'hcaptcha', 'honeypot', 'aliyun_captcha'].includes(String(supplied.provider))) return null
    const result = await this.database.query<{ challenge: CaptchaChallenge; expires_at: Date }>(
      `select challenge, expires_at from sellyond.captcha_challenges
       where nonce_hash = $1 and consumed_at is null and expires_at > now()`,
      [nonceHash(supplied.nonce)],
    )
    const stored = result.rows[0]?.challenge
    const dbExpiresAt = result.rows[0]?.expires_at ? new Date(result.rows[0].expires_at).getTime() : 0
    if (!stored || stored.provider !== supplied.provider || stored.purpose !== purpose
      || stored.expiresAt !== supplied.expiresAt || stored.issuedAt !== supplied.issuedAt
      || stored.difficulty !== supplied.difficulty || stored.signature !== supplied.signature
      || stored.expiresAt !== dbExpiresAt || stored.expiresAt <= Date.now()) return null
    const unsigned = {
      nonce: stored.nonce,
      provider: stored.provider,
      purpose: stored.purpose,
      issuedAt: stored.issuedAt,
      expiresAt: stored.expiresAt,
      difficulty: stored.difficulty,
    }
    if (this.signCaptchaChallenge(unsigned) !== stored.signature) return null
    return stored
  }

  /** 原子消费 challenge ticket，避免并发重放到不同 provider。 */
  private async consumeCaptchaTicket(ticket: CaptchaChallenge) {
    const consumed = await this.database.query(
      `update sellyond.captcha_challenges set consumed_at = now()
       where nonce_hash = $1 and consumed_at is null and expires_at > now()`,
      [nonceHash(ticket.nonce)],
    )
    return consumed.rowCount === 1
  }

  /** 验证 challenge 的签发用途、服务端 provider 与一次性状态，再处理对应 provider。 */
  async verifyCaptcha(input: Record<string, unknown>, purpose: 'registration' | 'login' | 'email') {
    const ticket = await this.loadCaptchaTicket(input.captchaTicket, purpose)
    if (!ticket) return false
    // CAPTCHA_PROVIDER 是部署级强制覆盖；仅数据库开关允许原 ticket 在切换窗口内完成。
    if (this.runtime.captchaProvider !== 'altcha' && ticket.provider !== this.runtime.captchaProvider) return false
    if (ticket.provider === 'aliyun_captcha') {
      const token = typeof input.aliyunCaptchaToken === 'string' ? input.aliyunCaptchaToken : ''
      if (!token) return false
      if (!await this.consumeCaptchaTicket(ticket)) return false
      const verified = await this.verifyAliyunCaptcha(token, purpose)
      if (verified !== null) return verified
      if (purpose === 'login') {
        // 登录仅在阿里服务网络异常时受控放行；本地失败锁仍然生效且会产生脱敏告警。
        console.warn('[captcha_aliyun_login_fallback]')
        return true
      }
      return false
    }
    if (ticket.provider === 'hcaptcha') {
      if (!this.runtime.hcaptchaSecret || typeof input.hcaptchaToken !== 'string') return false
      if (!await this.consumeCaptchaTicket(ticket)) return false
      try {
        const response = await fetch('https://hcaptcha.com/siteverify', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ secret: this.runtime.hcaptchaSecret, response: input.hcaptchaToken }),
          signal: AbortSignal.timeout(3500),
        })
        if (!response.ok) return false
        const result = await response.json() as { success?: unknown }
        return result.success === true
      } catch {
        return false
      }
    }
    if (ticket.provider === 'honeypot') {
      if (input.website !== '' || Date.now() - ticket.issuedAt < 1200) return false
      return this.consumeCaptchaTicket(ticket)
    }
    if (typeof input.captchaProof !== 'string'
      || !/^\d{1,12}$/.test(input.captchaProof)) return false
    const digest = createHash('sha256').update(`${ticket.nonce}:${input.captchaProof}`).digest('hex')
    let zeroBits = 0
    for (const char of digest) {
      if (char === '0') zeroBits += 4
      else {
        const nibble = Number.parseInt(char, 16)
        zeroBits += nibble === 0 ? 4 : Math.clz32(nibble) - 28
        break
      }
    }
    if (zeroBits < ticket.difficulty) return false
    return this.consumeCaptchaTicket(ticket)
  }

  private async incrementLimit(bucket: string, subject: Buffer, windowMs: number, threshold: number, lockMs = 0) {
    // 所有认证窗口最长 24 小时；保留 31 天，并跳过仍有效的锁定记录。
    // 每次最多删除 500 条，且只触及远超任一活动窗口的记录，不会与活动计数竞争。
    await this.database.query(
      `delete from sellyond.auth_rate_limits where ctid in (
         select ctid from sellyond.auth_rate_limits
         where window_started_at < now() - interval '31 days'
           and (locked_until is null or locked_until <= now())
         order by window_started_at asc limit 500 for update skip locked
       )`,
    )
    const result = await this.database.query<{ attempt_count: number; locked_until: Date | null }>(
      `insert into sellyond.auth_rate_limits (bucket, subject_hash, window_started_at, attempt_count)
       values ($1, $2, to_timestamp(floor(extract(epoch from now()) * 1000 / $3) * $3 / 1000.0), 1)
       on conflict (bucket, subject_hash, window_started_at) do update
       set attempt_count = sellyond.auth_rate_limits.attempt_count + 1,
           locked_until = case when $4 > 0 and sellyond.auth_rate_limits.attempt_count + 1 >= $4
             then now() + ($5 * interval '1 millisecond') else sellyond.auth_rate_limits.locked_until end,
           updated_at = now()
       returning attempt_count, locked_until`,
      [bucket, subject, windowMs, lockMs ? threshold : 0, lockMs],
    )
    const row = result.rows[0]
    return { count: Number(row?.attempt_count ?? 0), lockedUntil: row?.locked_until ?? null }
  }

  async checkRegistrationAllowed(email: string, ip: string) {
    if (this.runtime.signupsDisabled) throw new AppError('signups_disabled', 403)
    const limits = AUTH_LIMITS.registrationPerIp
    const current = await this.incrementLimit('registration_ip', sha256(ip), limits.windowMs, 0)
    if (current.count > limits.count) throw new AppError('auth_rate_limited', 429)
    if (!this.emailSender) throw new AppError('verification_email_unavailable', 503)
    void email
  }

  async checkLoginRate(email: string, ip: string) {
    const account = await this.database.query<{ attempt_count: number; locked_until: Date | null }>(
      `select attempt_count, locked_until from sellyond.auth_rate_limits
       where bucket = 'password_account' and subject_hash = $1 and window_started_at > now() - interval '15 minutes'
       order by window_started_at desc limit 1`, [emailHash(email)],
    )
    if (account.rows[0]?.locked_until && new Date(account.rows[0].locked_until).getTime() > Date.now()) {
      throw new AppError('auth_rate_limited', 429)
    }
    const byIp = await this.database.query<{ attempt_count: number; locked_until: Date | null }>(
      `select attempt_count, locked_until from sellyond.auth_rate_limits
       where bucket = 'password_ip' and subject_hash = $1 and window_started_at > now() - interval '10 minutes'
       order by window_started_at desc limit 1`, [sha256(ip)],
    )
    if (byIp.rows[0]?.locked_until && new Date(byIp.rows[0].locked_until).getTime() > Date.now()) {
      throw new AppError('auth_rate_limited', 429)
    }
    return { accountFailures: Number(account.rows[0]?.attempt_count ?? 0), ipFailures: Number(byIp.rows[0]?.attempt_count ?? 0) }
  }

  async recordLoginFailure(email: string, ip: string) {
    const account = AUTH_LIMITS.accountPasswordFailures
    const ipLimits = AUTH_LIMITS.ipLockThreshold
    const [accountResult, ipResult] = await Promise.all([
      this.incrementLimit('password_account', emailHash(email), account.windowMs, account.count, account.lockMs),
      this.incrementLimit('password_ip', sha256(ip), ipLimits.windowMs, ipLimits.count, ipLimits.lockMs),
    ])
    return { accountFailures: accountResult.count, ipFailures: ipResult.count }
  }

  async clearLoginFailures(email: string) {
    await this.database.query(
      `delete from sellyond.auth_rate_limits where bucket = 'password_account' and subject_hash = $1`,
      [emailHash(email)],
    )
  }

  private async consumeInvite(client: Queryable, code: string, userId: string) {
    const result = await client.query<{ id: string }>(
      `update sellyond.invite_codes set used_count = used_count + 1
       where code_hash = $1 and status = 'active' and used_count < max_uses
         and (expires_at is null or expires_at > now())
       returning id`, [sha256(code.trim().toUpperCase())],
    )
    const invite = result.rows[0]
    if (!invite) throw new AppError('invalid_invite_code', 400)
    await client.query(
      `insert into sellyond.invite_code_redemptions (invite_code_id, user_id) values ($1, $2)`,
      [invite.id, userId],
    )
    return invite.id
  }

  private async inviteCodesRequired() {
    if (this.runtime.inviteCodesDisabled) return false
    const result = await this.database.query<{ value: unknown }>(
      `select value from sellyond.platform_settings where key = 'invite_codes_required'`,
    )
    return result.rows[0]?.value !== false
  }

  async registrationOptions() {
    const captchaProvider = await this.captchaConfiguration()
    return {
      signupsEnabled: !this.runtime.signupsDisabled,
      emailVerificationRequired: !this.runtime.emailVerificationDisabled,
      inviteCodesRequired: await this.inviteCodesRequired(),
      captchaProvider,
      captchaSiteKey: captchaProvider === 'aliyun_captcha' ? this.runtime.aliyunCaptchaSceneId : this.runtime.hcaptchaSiteKey,
      captchaPrefix: captchaProvider === 'aliyun_captcha' ? this.runtime.aliyunCaptchaPrefix : undefined,
      captchaRegion: this.runtime.aliyunCaptchaRegion === 'cn-hangzhou' ? 'cn' : 'sgp',
      captchaWidgetStub: captchaProvider === 'aliyun_captcha' && this.runtime.e2eCaptchaVerifierStub,
    }
  }

  private async createEmailCode(client: Queryable, userId: string) {
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0')
    await client.query(
      `update sellyond.email_verification_tokens set consumed_at = coalesce(consumed_at, now())
       where user_id = $1 and consumed_at is null`, [userId],
    )
    await client.query(
      `insert into sellyond.email_verification_tokens (user_id, code_hash, expires_at)
       values ($1, $2, now() + interval '15 minutes')`, [userId, sha256(code)],
    )
    return code
  }

  async register(input: { email: string; password: string; displayName: string; inviteCode?: string; ip: string }) {
    if (!meetsRegistrationPasswordPolicy(input.password)) {
      throw new AppError('invalid_signup_input', 400)
    }
    const email = input.email.trim().toLowerCase()
    await this.checkRegistrationAllowed(email, input.ip)
    const passwordHash = await hashPassword(input.password)
    const codeRequired = await this.inviteCodesRequired()
    let created: RegistrationRow
    let verificationCode = ''
    try {
      const result = await this.database.transaction(async (client) => {
        const existing = await client.query<{ id: string; status: string }>(
          `select id, status from sellyond.users where lower(email) = $1 for update`, [email],
        )
        const prior = existing.rows[0]
        let user: RegistrationRow
        if (prior && prior.status !== 'rejected') throw new AppError('email_already_registered', 409)
        if (prior) {
          if (codeRequired && !input.inviteCode) throw new AppError('invalid_invite_code', 400)
          const userId = prior.id
          const inviteId = codeRequired ? await this.consumeInvite(client, input.inviteCode!, userId) : null
          const updated = await client.query<RegistrationRow>(
            `update sellyond.users set display_name = $2, password_hash = $3, status = $4,
              email_verified_at = null, invite_code_id = $5, reviewed_by = null, reviewed_at = null,
              rejection_reason = null, updated_at = now() where id = $1
             returning id, email, display_name`, [userId, input.displayName.trim() || email.split('@')[0], passwordHash, this.runtime.emailVerificationDisabled ? 'pending_approval' : 'pending_email_verification', inviteId],
          )
          user = updated.rows[0]!
          await client.query(`update sellyond.email_verification_tokens set consumed_at = coalesce(consumed_at, now()) where user_id = $1`, [userId])
          await client.query(
            `insert into sellyond.platform_audit_events (actor_user_id, action, subject_type, subject_id, details)
             values (null, 'registration.resubmitted', 'user', $1, jsonb_build_object('previous_status', 'rejected'))`, [userId],
          )
        } else {
          const inserted = await client.query<RegistrationRow>(
            `insert into sellyond.users (email, display_name, password_hash, status, invite_code_id)
             values ($1, $2, $3, $4, null) returning id, email, display_name`,
            [email, input.displayName.trim() || email.split('@')[0], passwordHash, this.runtime.emailVerificationDisabled ? 'pending_approval' : 'pending_email_verification'],
          )
          user = inserted.rows[0]!
          await client.query(`insert into sellyond.user_settings (user_id) values ($1)`, [user.id])
          if (this.runtime.systemManagerEmails.includes(email)) {
            await client.query(`insert into sellyond.platform_system_managers (user_id) values ($1) on conflict do nothing`, [user.id])
          }
          if (codeRequired) {
            const inviteId = await this.consumeInvite(client, input.inviteCode ?? '', user.id)
            await client.query(`update sellyond.users set invite_code_id = $2 where id = $1`, [user.id, inviteId])
          }
        }
        if (this.runtime.emailVerificationDisabled) {
          await client.query(`insert into sellyond.platform_audit_events (actor_user_id, action, subject_type, subject_id, details) values (null, 'email_verification_skipped', 'user', $1, '{}'::jsonb)`, [user.id])
        } else {
          verificationCode = await this.createEmailCode(client, user.id)
        }
        await client.query(
          `insert into sellyond.platform_audit_events (actor_user_id, action, subject_type, subject_id, details)
           values ($1, 'registration.submitted', 'user', $1, '{}'::jsonb)`, [user.id],
        )
        return user
      })
      created = result
    } catch (error) {
      if (isUniqueViolation(error)) throw new AppError('email_already_registered', 409)
      throw error
    }
    if (!this.runtime.emailVerificationDisabled) await this.emailSender!.sendVerification(email, verificationCode)
    return { id: created.id, email: created.email, displayName: created.display_name }
  }

  async verifyEmail(emailInput: string, code: string) {
    if (this.runtime.emailVerificationDisabled) throw new AppError('email_verification_paused', 409)
    const email = emailInput.trim().toLowerCase()
    const result = await this.database.transaction(async (client) => {
      const userResult = await client.query<{ id: string; status: string }>(
        `select id, status from sellyond.users where lower(email) = $1 for update`, [email],
      )
      const user = userResult.rows[0]
      if (!user || user.status !== 'pending_email_verification') throw new AppError('invalid_verification_code', 400)
      const tokenResult = await client.query<{ id: string; code_hash: Buffer; failed_attempts: number }>(
        `select id, code_hash, failed_attempts from sellyond.email_verification_tokens
         where user_id = $1 and consumed_at is null and expires_at > now()
         order by created_at desc limit 1 for update`, [user.id],
      )
      const token = tokenResult.rows[0]
      if (!token) throw new AppError('verification_code_expired', 400)
      if (!sha256(code).equals(token.code_hash)) {
        await client.query(
          `update sellyond.email_verification_tokens set failed_attempts = failed_attempts + 1,
           consumed_at = case when failed_attempts + 1 >= 5 then now() else consumed_at end where id = $1`, [token.id],
        )
        return { invalid: true as const }
      }
      await client.query(`update sellyond.email_verification_tokens set consumed_at = now() where id = $1`, [token.id])
      await client.query(`update sellyond.users set status = 'pending_approval', email_verified_at = now(), updated_at = now() where id = $1`, [user.id])
      await client.query(
        `insert into sellyond.platform_audit_events (action, subject_type, subject_id, details)
         values ('registration.email_verified', 'user', $1, '{}'::jsonb)`, [user.id],
      )
      return { invalid: false as const, status: 'pending_approval' as const }
    })
    if (result.invalid) throw new AppError('invalid_verification_code', 400)
    return { status: result.status }
  }

  async resendVerification(emailInput: string, ip: string) {
    if (this.runtime.emailVerificationDisabled) throw new AppError('email_verification_paused', 409)
    if (!this.emailSender) throw new AppError('verification_email_unavailable', 503)
    const email = emailInput.trim().toLowerCase()
    const user = await this.database.query<{ id: string }>(
      `select id from sellyond.users where lower(email) = $1 and status = 'pending_email_verification'`, [email],
    )
    if (!user.rows[0]) return { sent: true }
    const addressHash = emailHash(email)
    const ipHash = sha256(ip)
    const emailLimit = await this.incrementLimit('verification_email', addressHash, AUTH_LIMITS.emailSendPerAddress.windowMs, 0)
    const ipLimit = await this.incrementLimit('verification_ip', ipHash, AUTH_LIMITS.emailSendPerIp.windowMs, 0)
    const recent = await this.database.query<{ created_at: Date }>(
      `select created_at from sellyond.email_verification_tokens where user_id = $1
       order by created_at desc limit 1`, [user.rows[0].id],
    )
    if (emailLimit.count > AUTH_LIMITS.emailSendPerAddress.count
      || ipLimit.count > AUTH_LIMITS.emailSendPerIp.count
      || (recent.rows[0] && Date.now() - new Date(recent.rows[0].created_at).getTime() < 60_000)) {
      throw new AppError('auth_rate_limited', 429)
    }
    const code = await this.database.transaction((client) => this.createEmailCode(client, user.rows[0]!.id))
    await this.emailSender.sendVerification(email, code)
    return { sent: true }
  }

  async reviewRegistration(actorId: string, userId: string, action: 'approve' | 'reject', reason?: string) {
    await this.database.transaction(async (client) => {
      const userResult = await client.query<{ id: string; invite_code_id: string | null }>(
        `select id, invite_code_id from sellyond.users where id = $1 and status = 'pending_approval' for update`, [userId],
      )
      const user = userResult.rows[0]
      if (!user) throw new AppError('registration_not_pending', 409)
      let inviteRefunded = false
      if (action === 'approve') {
        await client.query(`update sellyond.users set status = 'active', reviewed_by = $2, reviewed_at = now(), updated_at = now() where id = $1`, [userId, actorId])
      } else {
        await client.query(`update sellyond.users set status = 'rejected', reviewed_by = $2, reviewed_at = now(), rejection_reason = $3, updated_at = now() where id = $1`, [userId, actorId, reason ?? null])
        const redemption = await client.query<{ id: string; invite_code_id: string }>(
          `update sellyond.invite_code_redemptions set refunded_at = now(), refunded_by = $2, refund_reason = 'registration_rejected'
           where user_id = $1 and refunded_at is null returning id, invite_code_id`, [userId, actorId],
        )
        if (redemption.rows[0]) {
          inviteRefunded = true
          await client.query(`update sellyond.invite_codes set used_count = greatest(used_count - 1, 0) where id = $1`, [redemption.rows[0].invite_code_id])
        }
      }
      await client.query(
        `insert into sellyond.platform_audit_events (actor_user_id, action, subject_type, subject_id, details)
         values ($1, $2, 'user', $3, $4)`,
        [actorId, action === 'reject' ? 'registration.rejected' : 'registration.approved', userId, action === 'reject' ? { reason: reason ?? null, inviteRefunded } : {}],
      )
    })
  }

  async createInviteCode(actorId: string, maxUses: number, expiresInDays: number | null, note: string) {
    const code = randomBytes(9).toString('base64url').toUpperCase()
    const codeHash = sha256(code)
    const codeCiphertext = encryptInviteCode(this.runtime, code, codeHash)
    return this.database.transaction(async (client) => {
      const result = await client.query<{ id: string; code_hint: string; expires_at: Date | null; max_uses: number }>(
      `insert into sellyond.invite_codes (code_hash, code_hint, code_ciphertext, max_uses, expires_at, note, created_by)
       values ($1, $2, $3, $4, case when $5::integer is null then null else now() + ($5 * interval '1 day') end, $6, $7)
       returning id, code_hint, expires_at, max_uses`,
      [codeHash, code.slice(-4), codeCiphertext, maxUses, expiresInDays, note, actorId],
      )
      const row = result.rows[0]!
      await client.query(
        `insert into sellyond.platform_audit_events (actor_user_id, action, subject_type, subject_id, details)
         values ($1, 'invite_code.created', 'invite_code', $2, $3)`, [actorId, row.id, { maxUses, expiresInDays, note }],
      )
      return { ...row, code }
    })
  }

  async listInviteCodes() {
    const result = await this.database.query<{ id: string; code_hash: Buffer; code_hint: string; code_ciphertext: Buffer | null; status: string; max_uses: number; used_count: number; expires_at: Date | null; note: string; created_at: Date }>(
      `select id, code_hash, code_hint, code_ciphertext, status, max_uses, used_count, expires_at, note, created_at
       from sellyond.invite_codes order by created_at desc limit 500`,
    )
    return result.rows.map(({ code_hash, code_ciphertext, code_hint, ...row }) => {
      let code: string | null = null
      if (code_ciphertext) {
        try { code = decryptInviteCode(this.runtime, code_ciphertext, code_hash) } catch { /* 单行不可解密时安全降级，不影响整张列表。 */ }
      }
      return { ...row, code, codeHint: code_hint, recoverable: code !== null }
    })
  }

  async listRegistrations(status: string) {
    const allowed = ['pending_email_verification', 'pending_approval', 'active', 'rejected']
    if (!allowed.includes(status)) throw new AppError('invalid_registration_status', 400)
    const result = await this.database.query(
      `select id, email, display_name, status, email_verified_at, created_at, reviewed_at, rejection_reason
       from sellyond.users where status = $1 order by created_at desc limit 500`, [status],
    )
    return result.rows
  }

  /** SystemManager 可读取注册配置变更摘要；详情仅包含设置键和布尔值前后状态。 */
  async listRegistrationSettingAudits() {
    const result = await this.database.query(
      `select id, actor_user_id, details, created_at
       from sellyond.platform_audit_events
       where action = 'registration_setting.updated'
       order by created_at desc limit 100`,
    )
    return result.rows
  }

  async revokeInviteCode(actorId: string, codeId: string) {
    await this.database.transaction(async (client) => {
      const result = await client.query(
        `update sellyond.invite_codes set status = 'revoked', revoked_by = $2, revoked_at = now()
         where id = $1 and status = 'active' returning id`, [codeId, actorId],
      )
      if (!result.rowCount) throw new AppError('invite_code_not_found', 404)
      await client.query(
        `insert into sellyond.platform_audit_events (actor_user_id, action, subject_type, subject_id, details)
         values ($1, 'invite_code.revoked', 'invite_code', $2, '{}'::jsonb)`, [actorId, codeId],
      )
    })
  }

}
