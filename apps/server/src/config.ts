import { isIP } from 'node:net'

/**
 * 运行时配置集中解析环境变量，避免业务代码散落读取 process.env。
 * 本模块只做格式校验与默认值处理，不连接数据库，也不会记录任何敏感值。
 */
export type OAuthClientConfig = {
  id: string
  name: string
  redirectUris: string[]
}

/** OSS 凭据只存在于服务端运行时；缺少完整配置时应用仍可启动，但图片操作会返回 503。 */
export type ObjectStorageConfig = {
  endpoint: string
  region: string
  bucket: string
  accessKeyId: string
  accessKeySecret: string
}

/** 数据库只接受标准 PostgreSQL DATABASE_URL。 */
export type DatabaseConfig = { url: string }

export type RuntimeConfig = {
  database?: DatabaseConfig
  databaseSsl: boolean
  databaseSslVerify: boolean
  databaseSslCa?: string
  databaseIpFamily?: 4 | 6
  appOrigin?: string
  /** 可选 Node API 公网 origin；仅用于校验代理转发后的 Host，不作为 OAuth resource origin。 */
  apiOrigin?: string
  /** 仅信任这些直接连接到 Node API 的反向代理地址转发客户端 IP。 */
  trustedProxyAddresses: string[]
  environment: string
  secureCookies: boolean
  systemManagerEmails: string[]
  oauthClient?: OAuthClientConfig
  objectStorage?: ObjectStorageConfig
  /** Ozon API 地址仅在本地 E2E 可指向回环测试服务器；正常运行固定使用官方地址。 */
  ozonSellerApiOrigin: string
  ozonTestApiOrigin?: string
  channelCredentialKeys: Map<number, Buffer>
  activeChannelCredentialKeyVersion?: number
  inviteCodeEncryptionKey?: Buffer
  inviteCodeEncryptionKeyInvalid: boolean
  signupsDisabled: boolean
  emailVerificationDisabled: boolean
  inviteCodesDisabled: boolean
  captchaProvider: 'altcha' | 'hcaptcha' | 'honeypot' | 'aliyun_captcha'
  altchaSigningSecret?: string
  hcaptchaSecret?: string
  hcaptchaSiteKey?: string
  aliyunCaptchaAccessKeyId?: string
  aliyunCaptchaAccessKeySecret?: string
  aliyunCaptchaSceneId?: string
  aliyunCaptchaPrefix?: string
  aliyunCaptchaRegion: string
  resendApiKey?: string
  aliyunMailAccessKeyId?: string
  aliyunMailAccessKeySecret?: string
  aliyunMailAccountName?: string
  verificationEmailFrom?: string
  e2eVerificationEmailStub: boolean
  e2eCaptchaVerifierStub: boolean
  /** 后台真实自动同步的独立运维闸门，默认关闭。 */
  ozonOrderAutoSyncRuntimeEnabled: boolean
  /** 仅 development 且显式开启时注册 E2E 单次 tick 路由。 */
  ozonOrderAutoSyncTestHooksEnabled: boolean
}

type EnvironmentSource = Record<string, string | undefined>

const defaultOzonSellerApiOrigin = 'https://api-seller.ozon.ru'
const allowedOzonSellerApiOrigins = new Set([
  defaultOzonSellerApiOrigin,
  'https://api.seller.lotmi.cn',
])

/** Seller API origin 是部署级配置，只接受已批准的完整字面值。 */
function ozonSellerApiOrigin(source: EnvironmentSource) {
  const value = source.OZON_SELLER_API_ORIGIN ?? defaultOzonSellerApiOrigin
  if (!allowedOzonSellerApiOrigins.has(value)) {
    throw new Error('OZON_SELLER_API_ORIGIN 只能是已批准的 HTTPS Seller API origin')
  }
  return value
}

function nonEmpty(value: string | undefined) {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

function commaSeparated(value: string | undefined) {
  if (!value) return []
  return [...new Set(value.split(',').map((entry) => entry.trim()).filter(Boolean))]
}

/** 反向代理信任列表必须是明确配置的 IP 字面值，避免意外信任主机名或整个网段。 */
function trustedProxyAddresses(value: string | undefined) {
  const addresses = commaSeparated(value)
  for (const address of addresses) {
    const mappedIpv4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)?.[1]
    const ipv4 = mappedIpv4 ?? address
    const isLocalProxy = (isIP(ipv4) === 4 && ipv4.startsWith('127.'))
      || (!mappedIpv4 && address.toLowerCase() === '::1')
    if (!isLocalProxy) throw new Error('TRUSTED_PROXY_IPS 只能包含本机回环 Caddy 代理的 IP 地址')
  }
  return addresses
}

function normalizedOrigin(value: string | undefined) {
  const rawValue = nonEmpty(value)
  if (!rawValue) return undefined

  const url = new URL(rawValue)
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('APP_ORIGIN 必须使用 HTTP 或 HTTPS')
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('APP_ORIGIN 必须是不含路径、参数和结尾斜杠的 Origin')
  }
  return url.origin
}

/** API_ORIGIN 只接受严格的 bare origin；本机回环可用 HTTP，远程地址必须使用 HTTPS。 */
function normalizedApiOrigin(value: string | undefined) {
  const rawValue = nonEmpty(value)
  if (!rawValue) return undefined

  let url: URL
  try {
    url = new URL(rawValue)
  } catch {
    throw new Error('API_ORIGIN 必须是不含路径、凭据、参数、片段或结尾斜杠的 HTTPS bare origin')
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || url.origin !== rawValue) {
    throw new Error('API_ORIGIN 必须是不含路径、凭据、参数、片段或结尾斜杠的 HTTPS bare origin')
  }
  return url.origin
}

function normalizedRedirectUris(value: string | undefined) {
  return commaSeparated(value).map((entry) => {
    const url = new URL(entry)
    const local = ['127.0.0.1', 'localhost', '::1'].includes(url.hostname)
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
      throw new Error('MCP_OAUTH_REDIRECT_URIS 只能使用 HTTPS，localhost 可使用 HTTP')
    }
    if (url.username || url.password || url.hash) {
      throw new Error('MCP_OAUTH_REDIRECT_URIS 不得包含用户信息或 URL fragment')
    }
    return url.toString()
  })
}

function oauthClient(source: EnvironmentSource): OAuthClientConfig | undefined {
  const id = nonEmpty(source.MCP_OAUTH_CLIENT_ID)
  const redirectUris = normalizedRedirectUris(source.MCP_OAUTH_REDIRECT_URIS)
  if (!id && redirectUris.length === 0) return undefined
  if (!id || redirectUris.length === 0) {
    throw new Error('MCP OAuth 客户端必须同时配置 MCP_OAUTH_CLIENT_ID 和 MCP_OAUTH_REDIRECT_URIS')
  }
  return {
    id,
    name: nonEmpty(source.MCP_OAUTH_CLIENT_NAME) ?? 'SellYond Local Agent',
    redirectUris,
  }
}

/** 读取 OSS 环境变量；配置必须完整，禁止在部分配置时静默使用不安全默认值。 */
function objectStorage(source: EnvironmentSource): ObjectStorageConfig | undefined {
  const endpointValue = nonEmpty(source.OSS_ENDPOINT)
  const region = nonEmpty(source.OSS_REGION)
  const bucket = nonEmpty(source.OSS_BUCKET)
  const accessKeyId = nonEmpty(source.OSS_ACCESS_KEY_ID)
  const accessKeySecret = nonEmpty(source.OSS_ACCESS_KEY_SECRET)
  const configured = [endpointValue, region, bucket, accessKeyId, accessKeySecret]
  if (configured.every((value) => !value)) return undefined
  if (configured.some((value) => !value)) {
    throw new Error('OSS_ENDPOINT、OSS_REGION、OSS_BUCKET、OSS_ACCESS_KEY_ID 和 OSS_ACCESS_KEY_SECRET 必须同时配置')
  }

  const endpointUrl = new URL(endpointValue!)
  if (endpointUrl.protocol !== 'https:' || endpointUrl.username || endpointUrl.password
    || endpointUrl.pathname !== '/' || endpointUrl.search || endpointUrl.hash) {
    throw new Error('OSS_ENDPOINT 必须是不含路径、参数和凭据的 HTTPS endpoint')
  }
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket!)) {
    throw new Error('OSS_BUCKET 格式无效')
  }
  if (!/^[a-z0-9-]{2,32}$/.test(region!)) {
    throw new Error('OSS_REGION 格式无效')
  }
  return { endpoint: endpointUrl.origin, region: region!, bucket: bucket!, accessKeyId: accessKeyId!, accessKeySecret: accessKeySecret! }
}

function normalizedDatabase(source: EnvironmentSource): DatabaseConfig | undefined {
  const rawUrlValue = nonEmpty(source.DATABASE_URL)
  if (rawUrlValue) {
    let url: URL
    try {
      url = new URL(rawUrlValue)
    } catch {
      throw new Error('DATABASE_URL 不是有效的 PostgreSQL URL')
    }
    if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
      throw new Error('DATABASE_URL 必须使用 postgres:// 或 postgresql://')
    }
    return { url: url.toString() }
  }
  return undefined
}

function databaseHost(database: DatabaseConfig | undefined) {
  if (!database) return undefined
  return new URL(database.url).hostname
}

function isLocalDatabase(hostname: string | undefined) {
  if (!hostname) return false
  return ['127.0.0.1', 'localhost', '::1'].includes(hostname)
}

/**
 * Base64 形式便于在单行环境变量中传输，不会把证书内容写入日志。
 */
function databaseSslCa(source: EnvironmentSource) {
  const encoded = nonEmpty(source.DATABASE_SSL_CA_BASE64)
  if (!encoded) return undefined

  const certificate = Buffer.from(encoded, 'base64').toString('utf8')
  if (!certificate.includes('-----BEGIN CERTIFICATE-----')
    || !certificate.includes('-----END CERTIFICATE-----')) {
    throw new Error('数据库 CA Base64 内容不是有效的 PEM 证书')
  }
  return certificate
}

/**
 * 读取并规范化运行配置。生产环境的 Cookie 默认启用 Secure，
 * 只有显式配置 DATABASE_SSL=disable 时才会关闭远程数据库 TLS。
 */
export function runtimeConfigFromEnvironment(
  source: EnvironmentSource,
  options: { secureCookies?: boolean } = {},
): RuntimeConfig {
  const environment = nonEmpty(source.ENVIRONMENT) ?? nonEmpty(source.NODE_ENV) ?? 'development'
  const altchaSigningSecret = nonEmpty(source.ALTCHA_HMAC_SECRET)
  if (environment.toLowerCase() === 'production'
    && (!altchaSigningSecret || Buffer.byteLength(altchaSigningSecret, 'utf8') < 32)) {
    throw new Error('生产环境必须配置至少 32 字节的稳定 ALTCHA_HMAC_SECRET')
  }
  const database = normalizedDatabase(source)
  const databaseSslValue = nonEmpty(source.DATABASE_SSL)
  const databaseSslMode = databaseSslValue?.toLowerCase()
  const sslCa = databaseSslCa(source)
  const databaseSslEnabled = databaseSslMode
    ? !['disable', 'false', 'off'].includes(databaseSslMode)
    : Boolean(database && !isLocalDatabase(databaseHost(database)))
  const databaseSslVerify = databaseSslEnabled
    && (databaseSslMode === 'verify-full'
      || Boolean(sslCa)
      || !databaseSslMode
      || databaseSslMode === 'true')
  const databaseIpFamilyValue = nonEmpty(source.DATABASE_IP_FAMILY)
  if (databaseIpFamilyValue && databaseIpFamilyValue !== '4' && databaseIpFamilyValue !== '6') {
    throw new Error('DATABASE_IP_FAMILY 只能设置为 4 或 6')
  }

  // 渠道凭证密钥按版本读取；解析失败只报告变量名和格式要求，不回显任何值。
  const channelCredentialKeys = new Map<number, Buffer>()
  for (const [name, value] of Object.entries(source)) {
    const match = /^CHANNEL_CREDENTIALS_ENCRYPTION_KEY_V([1-9]\d*)$/.exec(name)
    if (!match || !value) continue
    const version = Number(match[1])
    const key = Buffer.from(value, 'base64')
    if (!Number.isSafeInteger(version) || key.length !== 32 || key.toString('base64') !== value.trim()) {
      throw new Error(`${name} 必须是恰好 32 字节密钥的标准 Base64 编码`)
    }
    channelCredentialKeys.set(version, key)
  }
  const activeKeyVersionValue = nonEmpty(source.CHANNEL_CREDENTIALS_ENCRYPTION_ACTIVE_VERSION)
  const activeChannelCredentialKeyVersion = activeKeyVersionValue ? Number(activeKeyVersionValue) : undefined
  if (activeKeyVersionValue
    && (!Number.isSafeInteger(activeChannelCredentialKeyVersion)
      || activeChannelCredentialKeyVersion! < 1
      || !channelCredentialKeys.has(activeChannelCredentialKeyVersion!))) {
    throw new Error('CHANNEL_CREDENTIALS_ENCRYPTION_ACTIVE_VERSION 必须指向已配置的 key version')
  }

  // 邀请码可恢复密钥缺失或格式错误不阻断注册；仅生成邀请码时由服务返回 503。
  const inviteCodeKeyInput = nonEmpty(source.INVITE_CODE_ENCRYPTION_KEY)
  let inviteCodeEncryptionKey: Buffer | undefined
  let inviteCodeEncryptionKeyInvalid = false
  if (inviteCodeKeyInput) {
    const explicitHex = inviteCodeKeyInput.startsWith('hex:')
    const explicitBase64 = inviteCodeKeyInput.startsWith('base64:')
    const encoded = explicitHex ? inviteCodeKeyInput.slice(4) : explicitBase64 ? inviteCodeKeyInput.slice(7) : inviteCodeKeyInput
    if ((explicitHex || (!explicitBase64 && /^[\da-f]{64}$/i.test(encoded))) && /^[\da-f]{64}$/i.test(encoded)) {
      inviteCodeEncryptionKey = Buffer.from(encoded, 'hex')
    } else if (!explicitHex) {
      const decoded = Buffer.from(encoded, 'base64')
      if (decoded.length === 32 && decoded.toString('base64') === encoded) inviteCodeEncryptionKey = decoded
    }
    inviteCodeEncryptionKeyInvalid = inviteCodeEncryptionKey === undefined
  }

  const e2eOzonOriginValue = nonEmpty(source.SELLYOND_E2E_OZON_API_ORIGIN)
  let ozonTestApiOrigin: string | undefined
  if (e2eOzonOriginValue) {
    if (environment !== 'development') throw new Error('Ozon 测试 adapter 仅允许 development 环境')
    const url = new URL(e2eOzonOriginValue)
    if (url.protocol !== 'http:'
      || !['127.0.0.1', 'localhost', '::1'].includes(url.hostname)
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('Ozon 测试 adapter 只能使用无路径的本机 HTTP origin')
    }
    ozonTestApiOrigin = url.origin
  }

  return {
    database,
    databaseSsl: databaseSslEnabled,
    databaseSslVerify,
    databaseSslCa: sslCa,
    databaseIpFamily: databaseIpFamilyValue
      ? Number(databaseIpFamilyValue) as 4 | 6
      : undefined,
    appOrigin: normalizedOrigin(source.APP_ORIGIN),
    apiOrigin: normalizedApiOrigin(source.API_ORIGIN),
    trustedProxyAddresses: trustedProxyAddresses(source.TRUSTED_PROXY_IPS),
    environment,
    secureCookies: options.secureCookies ?? environment === 'production',
    systemManagerEmails: commaSeparated(source.SYSTEM_MANAGER_EMAILS).map((email) => email.toLowerCase()),
    oauthClient: oauthClient(source),
    objectStorage: objectStorage(source),
    ozonSellerApiOrigin: ozonSellerApiOrigin(source),
    ozonTestApiOrigin,
    channelCredentialKeys,
    activeChannelCredentialKeyVersion,
    inviteCodeEncryptionKey,
    inviteCodeEncryptionKeyInvalid,
    signupsDisabled: ['1', 'true', 'yes', 'on'].includes((source.SIGNUPS_DISABLED ?? '').toLowerCase()),
    emailVerificationDisabled: ['1', 'true', 'yes', 'on'].includes((source.EMAIL_VERIFICATION_DISABLED ?? '').toLowerCase()),
    inviteCodesDisabled: ['1', 'true', 'yes', 'on'].includes((source.INVITE_CODES_DISABLED ?? '').toLowerCase()),
    captchaProvider: (() => {
      const provider = nonEmpty(source.CAPTCHA_PROVIDER)?.toLowerCase() ?? 'altcha'
      if (!['altcha', 'hcaptcha', 'honeypot', 'aliyun_captcha'].includes(provider)) {
        throw new Error('CAPTCHA_PROVIDER 必须为 altcha、hcaptcha、honeypot 或 aliyun_captcha')
      }
      return provider as RuntimeConfig['captchaProvider']
    })(),
    altchaSigningSecret,
    hcaptchaSecret: nonEmpty(source.HCAPTCHA_SECRET),
    hcaptchaSiteKey: nonEmpty(source.HCAPTCHA_SITE_KEY),
    aliyunCaptchaAccessKeyId: nonEmpty(source.ALIYUN_CAPTCHA_ACCESS_KEY_ID),
    aliyunCaptchaAccessKeySecret: nonEmpty(source.ALIYUN_CAPTCHA_ACCESS_KEY_SECRET),
    aliyunCaptchaSceneId: nonEmpty(source.ALIYUN_CAPTCHA_SCENE_ID),
    aliyunCaptchaPrefix: nonEmpty(source.ALIYUN_CAPTCHA_PREFIX),
    aliyunCaptchaRegion: nonEmpty(source.ALIYUN_CAPTCHA_REGION) ?? 'cn-hangzhou',
    resendApiKey: nonEmpty(source.RESEND_API_KEY),
    aliyunMailAccessKeyId: nonEmpty(source.ALIYUN_MAIL_ACCESS_KEY_ID),
    aliyunMailAccessKeySecret: nonEmpty(source.ALIYUN_MAIL_ACCESS_KEY_SECRET),
    aliyunMailAccountName: nonEmpty(source.ALIYUN_MAIL_ACCOUNT_NAME),
    verificationEmailFrom: nonEmpty(source.VERIFICATION_EMAIL_FROM),
    e2eVerificationEmailStub: environment === 'development'
      && ['1', 'true', 'yes', 'on'].includes((source.SELLYOND_E2E_EMAIL_STUB ?? '').toLowerCase()),
    e2eCaptchaVerifierStub: environment === 'development'
      && ['1', 'true', 'yes', 'on'].includes((source.SELLYOND_E2E_CAPTCHA_STUB ?? '').toLowerCase()),
    ozonOrderAutoSyncRuntimeEnabled: source.OZON_ORDER_AUTO_SYNC_RUNTIME_ENABLED === 'true',
    ozonOrderAutoSyncTestHooksEnabled: environment === 'development'
      && source.SELLYOND_E2E_OZON_AUTO_SYNC_TICK === '1',
  }
}
