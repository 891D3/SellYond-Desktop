import { createPrivateKey, sign as signBytes } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'

/** GitHub App installation token 仅用于宿主协调程序；这些权限按应用职责收敛。 */
export const GITHUB_APP_ROLES = Object.freeze({
  ci: Object.freeze({
    contents: 'read',
    pull_requests: 'read',
    checks: 'write',
  }),
  qa: Object.freeze({
    contents: 'read',
    pull_requests: 'read',
    issues: 'write',
    checks: 'write',
  }),
  mergeGate: Object.freeze({
    pull_requests: 'write',
    checks: 'read',
  }),
})

const API_ORIGIN = 'https://api.github.com'
const API_VERSION = '2026-03-10'
const APP_JWT_MAX_LIFETIME_SECONDS = 10 * 60
const APP_JWT_CLOCK_SKEW_SECONDS = 60
const INSTALLATION_TOKEN_MAX_AGE_MS = 65 * 60 * 1000
const TOKEN_PERMISSION_LEVEL = Object.freeze({ read: 1, write: 2 })

/** 不带响应正文或凭证内容的 GitHub App API 错误。 */
export class GitHubAppAuthError extends Error {
  constructor(message, { status, route } = {}) {
    super(message)
    this.name = 'GitHubAppAuthError'
    this.status = status
    this.route = route
  }
}

/**
 * 生成短时 App JWT。Client ID 是 iss；私钥只参与本地签名，不返回或记录。
 */
export function createGitHubAppJwt({ clientId, privateKey, now = Date.now } = {}) {
  if (typeof clientId !== 'string' || !clientId.trim()) {
    throw new GitHubAppAuthError('GitHub App Client ID 未配置')
  }
  if (typeof privateKey !== 'string' || !privateKey.includes('PRIVATE KEY')) {
    throw new GitHubAppAuthError('GitHub App 私钥内容无效')
  }

  let key
  try {
    key = createPrivateKey(privateKey)
  } catch {
    throw new GitHubAppAuthError('GitHub App 私钥无法解析')
  }
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new GitHubAppAuthError('GitHub App 私钥必须是至少 2048 位的 RSA 密钥')
  }

  const nowSeconds = Math.floor(now() / 1000)
  const issuedAt = nowSeconds - APP_JWT_CLOCK_SKEW_SECONDS
  const expiresAt = Math.min(
    nowSeconds + APP_JWT_MAX_LIFETIME_SECONDS - APP_JWT_CLOCK_SKEW_SECONDS,
    issuedAt + APP_JWT_MAX_LIFETIME_SECONDS,
  )
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const signingInput = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iat: issuedAt,
    exp: expiresAt,
    iss: clientId.trim(),
  })}`
  const signature = signBytes('RSA-SHA256', Buffer.from(signingInput), key).toString('base64url')
  return `${signingInput}.${signature}`
}

/**
 * 从 0600 的常规文件读取 GitHub App 私钥；拒绝链接、宽权限和其他属主。
 */
export async function loadGitHubAppPrivateKey(filePath, { uid = process.getuid?.() } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new GitHubAppAuthError('GitHub App 私钥文件路径未配置')
  }

  let metadata
  try {
    metadata = await lstat(filePath)
  } catch {
    throw new GitHubAppAuthError('GitHub App 私钥文件不可用')
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new GitHubAppAuthError('GitHub App 私钥必须是常规文件')
  }
  if ((metadata.mode & 0o077) !== 0) {
    throw new GitHubAppAuthError('GitHub App 私钥文件权限必须为 0600 或更严格')
  }
  if (Number.isInteger(uid) && metadata.uid !== uid) {
    throw new GitHubAppAuthError('GitHub App 私钥文件必须由当前运行用户拥有')
  }

  let privateKey
  try {
    privateKey = await readFile(filePath, 'utf8')
  } catch {
    throw new GitHubAppAuthError('GitHub App 私钥文件不可读')
  }
  // 在读取边界验证 PEM，确保错误消息不包含密钥内容。
  createGitHubAppJwt({ clientId: 'validation-only', privateKey })
  return privateKey
}

/**
 * 按 GitHub App 权限下限检查短期 token，避免配置漂移扩大访问能力。
 */
function validateIssuedPermissions(actual, expected) {
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) {
    throw new GitHubAppAuthError('GitHub App 安装 token 未返回权限信息')
  }
  const allowed = new Set([...Object.keys(expected), 'metadata'])
  for (const [permission, level] of Object.entries(actual)) {
    if (!allowed.has(permission) || !Object.hasOwn(TOKEN_PERMISSION_LEVEL, level)) {
      throw new GitHubAppAuthError('GitHub App 安装 token 返回了未请求的权限')
    }
    const requestedLevel = permission === 'metadata' ? 'read' : expected[permission]
    if (!requestedLevel || TOKEN_PERMISSION_LEVEL[level] > TOKEN_PERMISSION_LEVEL[requestedLevel]) {
      throw new GitHubAppAuthError('GitHub App 安装 token 权限超出角色范围')
    }
  }
  for (const [permission, level] of Object.entries(expected)) {
    const actualLevel = TOKEN_PERMISSION_LEVEL[actual[permission]]
    if (!actualLevel || actualLevel < TOKEN_PERMISSION_LEVEL[level]) {
      throw new GitHubAppAuthError('GitHub App 安装 token 缺少角色所需权限')
    }
  }
}

/** 解析并校验 GitHub 返回的 JSON；错误不携带响应正文。 */
async function readJsonResponse(response, route) {
  let body
  try {
    body = await response.json()
  } catch {
    throw new GitHubAppAuthError('GitHub API 返回了无效 JSON', { status: response.status, route })
  }
  if (!response.ok) {
    throw new GitHubAppAuthError(`GitHub API 请求失败（HTTP ${response.status}）`, {
      status: response.status,
      route,
    })
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new GitHubAppAuthError('GitHub API 返回的数据结构无效', { status: response.status, route })
  }
  return body
}

/**
 * 查询目标仓库的安装并签发角色最小权限、单仓库范围的一小时 token。
 */
export async function createGitHubInstallationToken({
  role,
  clientId,
  privateKey,
  owner = '891D3',
  repo = 'SellYond',
  fetchImpl = globalThis.fetch,
  now = Date.now,
  timeoutMs = 10_000,
} = {}) {
  const permissions = GITHUB_APP_ROLES[role]
  if (!permissions) throw new GitHubAppAuthError('GitHub App 角色无效')
  if (typeof fetchImpl !== 'function') throw new GitHubAppAuthError('当前运行时没有 fetch 实现')
  if (!/^[A-Za-z0-9-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) {
    throw new GitHubAppAuthError('GitHub 仓库标识无效')
  }

  const jwt = createGitHubAppJwt({ clientId, privateKey, now })
  const request = async (method, route, body) => {
    let response
    try {
      response = await fetchImpl(`${API_ORIGIN}${route}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${jwt}`,
          'X-GitHub-Api-Version': API_VERSION,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
    } catch {
      throw new GitHubAppAuthError('连接 GitHub API 失败', { route })
    }
    return readJsonResponse(response, route)
  }

  const installationRoute = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`
  const installation = await request('GET', installationRoute)
  if (!Number.isSafeInteger(installation.id) || installation.id <= 0) {
    throw new GitHubAppAuthError('GitHub 未返回有效的 Installation ID', { route: installationRoute })
  }
  if (installation.account?.login?.toLowerCase() !== owner.toLowerCase()) {
    throw new GitHubAppAuthError('GitHub App 安装账户与预期仓库所有者不一致', {
      route: installationRoute,
    })
  }

  const tokenRoute = `/app/installations/${installation.id}/access_tokens`
  const tokenResponse = await request('POST', tokenRoute, {
    repositories: [repo],
    permissions,
  })
  if (typeof tokenResponse.token !== 'string' || !tokenResponse.token.startsWith('ghs_')) {
    throw new GitHubAppAuthError('GitHub 未返回有效的安装 token', { route: tokenRoute })
  }
  const expiresAtMs = Date.parse(tokenResponse.expires_at)
  const nowMs = now()
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs || expiresAtMs > nowMs + INSTALLATION_TOKEN_MAX_AGE_MS) {
    throw new GitHubAppAuthError('GitHub 安装 token 过期时间无效', { route: tokenRoute })
  }
  validateIssuedPermissions(tokenResponse.permissions, permissions)
  if (!Array.isArray(tokenResponse.repositories) || tokenResponse.repositories.length !== 1 ||
      tokenResponse.repositories[0]?.full_name?.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
    throw new GitHubAppAuthError('GitHub 安装 token 仓库范围未能验证为目标仓库', { route: tokenRoute })
  }

  // token 只交给调用者内存使用；模块本身不写日志、不写文件。
  return Object.freeze({
    token: tokenResponse.token,
    expiresAt: tokenResponse.expires_at,
    installationId: installation.id,
    repository: `${owner}/${repo}`,
    permissions: Object.freeze({ ...tokenResponse.permissions }),
  })
}
