import { createHash, randomBytes } from 'node:crypto'
import type { RuntimeConfig } from './config.js'
import type { Database, Queryable } from './db.js'
import { AppError } from './errors.js'
import type { OAuthGrantSummary } from './types.js'

const REQUIRED_MCP_SCOPE = 'system:status'
const ACCESS_TOKEN_SECONDS = 60 * 60
const REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60
const AUTHORIZATION_SECONDS = 10 * 60
const AUTHORIZATION_CODE_SECONDS = 5 * 60

type AuthorizationInput = {
  responseType: string
  clientId: string
  redirectUri: string
  scope: string
  state?: string
  codeChallenge: string
  codeChallengeMethod: string
}

type AuthorizationRow = {
  authorization_id: string
  client_id: string
  redirect_uri: string
  scopes: string[]
  state: string | null
  code_challenge: string
  code_challenge_method: string
  user_id: string | null
  status: 'pending' | 'approved' | 'denied' | 'expired'
  expires_at: Date
}

type AuthorizationCodeRow = {
  code_hash: Buffer
  authorization_id: string
  user_id: string
  client_id: string
  redirect_uri: string
  scopes: string[]
  code_challenge: string
  expires_at: Date
  consumed_at: Date | null
}

type TokenRow = {
  token_hash: Buffer
  grant_id: string
  user_id: string
  client_id: string
  token_type: 'access' | 'refresh'
  scopes: string[]
  expires_at: Date
  revoked_at: Date | null
}

type TokenExchange = {
  grantType: string
  clientId: string
  code?: string
  redirectUri?: string
  codeVerifier?: string
  refreshToken?: string
}

export type OAuthTokenResponse = {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token: string
  scope: string
}

function randomToken() {
  return randomBytes(32).toString('base64url')
}

/** 数据库只保存 OAuth 令牌和授权码摘要。 */
function digest(value: string) {
  return createHash('sha256').update(value).digest()
}

function normalizedScopes(value: string) {
  return [...new Set(value.split(/\s+/).filter(Boolean))]
}

function redirectWith(redirectUri: string, parameters: Record<string, string>) {
  const url = new URL(redirectUri)
  for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value)
  return url.toString()
}

function invalidGrant() {
  return new AppError('invalid_grant', 400)
}

/**
 * 应用自有 OAuth 2.1 Authorization Server。
 * 首版只支持一个由服务端配置的 public client，并要求 PKCE S256。
 */
export class OAuthService {
  constructor(
    private readonly database: Database,
    private readonly config: RuntimeConfig,
  ) {}

  /** OAuth 未配置时 fail closed，MCP 和授权路由都返回明确的配置错误。 */
  isConfigured() {
    return Boolean(this.config.oauthClient)
  }

  issuer(requestUrl: string) {
    return new URL(requestUrl).origin === this.config.appOrigin
      ? new URL(requestUrl).origin
      : this.config.appOrigin ?? new URL(requestUrl).origin
  }

  mcpResource(requestUrl: string) {
    return new URL('/mcp', this.issuer(requestUrl)).toString()
  }

  /** RFC 8414 Authorization Server metadata；首版不开放动态客户端注册。 */
  authorizationServerMetadata(requestUrl: string) {
    const issuer = this.issuer(requestUrl)
    return {
      issuer,
      authorization_endpoint: new URL('/oauth/authorize', issuer).toString(),
      token_endpoint: new URL('/oauth/token', issuer).toString(),
      revocation_endpoint: new URL('/oauth/revoke', issuer).toString(),
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [REQUIRED_MCP_SCOPE],
    }
  }

  /**
   * 校验授权请求并保存为一次性请求。
   * callback、client、scope、PKCE 任一不匹配都会在创建浏览器会话前失败。
   */
  async createAuthorizationRequest(input: AuthorizationInput) {
    const client = this.config.oauthClient
    if (!client) throw new AppError('oauth_not_configured', 503)
    if (input.responseType !== 'code') throw new AppError('unsupported_response_type', 400)
    if (input.clientId !== client.id) throw new AppError('invalid_client', 400)
    if (!client.redirectUris.includes(input.redirectUri)) throw new AppError('invalid_redirect_uri', 400)
    if (input.codeChallengeMethod !== 'S256') throw new AppError('invalid_code_challenge', 400)
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(input.codeChallenge)) {
      throw new AppError('invalid_code_challenge', 400)
    }
    if (input.state && input.state.length > 1024) throw new AppError('invalid_state', 400)

    const scopes = normalizedScopes(input.scope || REQUIRED_MCP_SCOPE)
    if (scopes.length !== 1 || scopes[0] !== REQUIRED_MCP_SCOPE) {
      throw new AppError('invalid_scope', 400)
    }

    const result = await this.database.query<{ authorization_id: string }>(
      `insert into sellyond.oauth_authorization_requests
         (client_id, redirect_uri, scopes, state, code_challenge, code_challenge_method, expires_at)
       values ($1, $2, $3, $4, $5, $6, now() + ($7 * interval '1 second'))
       returning authorization_id`,
      [
        client.id,
        input.redirectUri,
        scopes,
        input.state ?? null,
        input.codeChallenge,
        input.codeChallengeMethod,
        AUTHORIZATION_SECONDS,
      ],
    )
    const row = result.rows[0]
    if (!row) throw new AppError('oauth_authorization_unavailable', 503)
    return row.authorization_id
  }

  /**
   * 返回 consent 页面需要展示的客户端、请求范围和 callback。
   * 只有正在等待用户决定且未过期的授权请求可以读取。
   */
  async authorizationDetails(authorizationId: string, userId: string, email: string) {
    const result = await this.database.query<AuthorizationRow>(
      `select authorization_id, client_id, redirect_uri, scopes, state,
              code_challenge, code_challenge_method, user_id, status, expires_at
       from sellyond.oauth_authorization_requests
       where authorization_id = $1 and status = 'pending' and expires_at > now()
       limit 1`,
      [authorizationId],
    )
    const request = result.rows[0]
    const client = this.config.oauthClient
    if (!request || !client || request.client_id !== client.id) {
      throw new AppError('not_found', 404)
    }
    return {
      authorization_id: request.authorization_id,
      redirect_uri: request.redirect_uri,
      client: {
        client_id: client.id,
        name: client.name,
      },
      user: { id: userId, email },
      scope: request.scopes.join(' '),
    }
  }

  /**
   * 用户同意后生成五分钟有效的授权码；拒绝时按 OAuth 规范返回 access_denied。
   * 授权请求行使用 FOR UPDATE，防止双击或多个标签页重复生成授权码。
   */
  async decideAuthorization(
    authorizationId: string,
    userId: string,
    action: 'approve' | 'deny',
  ) {
    return this.database.transaction(async (client) => {
      const result = await client.query<AuthorizationRow>(
        `select authorization_id, client_id, redirect_uri, scopes, state,
                code_challenge, code_challenge_method, user_id, status, expires_at
         from sellyond.oauth_authorization_requests
         where authorization_id = $1
         for update`,
        [authorizationId],
      )
      const request = result.rows[0]
      const oauthClient = this.config.oauthClient
      if (!request || !oauthClient || request.client_id !== oauthClient.id) {
        throw new AppError('not_found', 404)
      }
      if (request.status !== 'pending' || request.expires_at.getTime() <= Date.now()) {
        throw new AppError('not_found', 404)
      }

      if (action === 'deny') {
        await client.query(
          `update sellyond.oauth_authorization_requests
           set status = 'denied', user_id = $2, completed_at = now()
           where authorization_id = $1`,
          [authorizationId, userId],
        )
        return {
          redirect_url: redirectWith(request.redirect_uri, {
            error: 'access_denied',
            ...(request.state ? { state: request.state } : {}),
          }),
        }
      }

      const code = randomToken()
      await client.query(
        `insert into sellyond.oauth_authorization_codes
           (code_hash, authorization_id, user_id, client_id, redirect_uri,
            scopes, code_challenge, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7, now() + ($8 * interval '1 second'))`,
        [
          digest(code),
          request.authorization_id,
          userId,
          request.client_id,
          request.redirect_uri,
          request.scopes,
          request.code_challenge,
          AUTHORIZATION_CODE_SECONDS,
        ],
      )
      await client.query(
        `update sellyond.oauth_authorization_requests
         set status = 'approved', user_id = $2, completed_at = now()
         where authorization_id = $1`,
        [authorizationId, userId],
      )
      return {
        redirect_url: redirectWith(request.redirect_uri, {
          code,
          ...(request.state ? { state: request.state } : {}),
        }),
      }
    })
  }

  /**
   * Agent 使用 authorization_code 或 refresh_token 换取令牌。
   * 授权码和刷新令牌都只保存摘要，兑换成功后在事务内立即标记已消费或已撤销。
   */
  async exchangeToken(input: TokenExchange): Promise<OAuthTokenResponse> {
    const oauthClient = this.config.oauthClient
    if (!oauthClient) throw new AppError('oauth_not_configured', 503)
    if (input.clientId !== oauthClient.id) throw new AppError('invalid_client', 400)

    if (input.grantType === 'authorization_code') {
      if (!input.code || !input.redirectUri || !input.codeVerifier) throw invalidGrant()
      const authorizationCode = input.code
      const redirectUri = input.redirectUri
      const codeVerifier = input.codeVerifier
      return this.database.transaction(async (client) => {
        const result = await client.query<AuthorizationCodeRow>(
          `select code_hash, authorization_id, user_id, client_id, redirect_uri,
                  scopes, code_challenge, expires_at, consumed_at
           from sellyond.oauth_authorization_codes
           where code_hash = $1
           for update`,
          [digest(authorizationCode)],
        )
        const code = result.rows[0]
        if (!code || code.consumed_at || code.expires_at.getTime() <= Date.now()) throw invalidGrant()
        if (code.client_id !== oauthClient.id || code.redirect_uri !== redirectUri) throw invalidGrant()
        const challenge = createHash('sha256').update(codeVerifier).digest('base64url')
        if (challenge !== code.code_challenge) throw invalidGrant()

        const userResult = await client.query(
          `select 1 from sellyond.users where id = $1 and status = 'active'`,
          [code.user_id],
        )
        if (userResult.rowCount !== 1) throw invalidGrant()

        await client.query(
          `update sellyond.oauth_authorization_codes
           set consumed_at = now()
           where code_hash = $1`,
          [code.code_hash],
        )
        const grantId = await this.ensureGrant(client, code.user_id, code.client_id, code.scopes)
        return this.issueTokenPair(client, grantId, code.user_id, code.client_id, code.scopes)
      })
    }

    if (input.grantType === 'refresh_token') {
      if (!input.refreshToken) throw invalidGrant()
      const refreshToken = input.refreshToken
      return this.database.transaction(async (client) => {
        const result = await client.query<TokenRow>(
          `select t.token_hash, t.grant_id, t.user_id, t.client_id, t.token_type,
                  t.scopes, t.expires_at, t.revoked_at
           from sellyond.oauth_tokens t
           join sellyond.oauth_grants g on g.id = t.grant_id
           join sellyond.users u on u.id = t.user_id
           where t.token_hash = $1
             and t.token_type = 'refresh'
             and g.revoked_at is null
             and u.status = 'active'
           for update of t, g`,
          [digest(refreshToken)],
        )
        const token = result.rows[0]
        if (!token || token.revoked_at || token.expires_at.getTime() <= Date.now()) throw invalidGrant()
        if (token.client_id !== oauthClient.id) throw invalidGrant()

        await client.query(
          `update sellyond.oauth_tokens set revoked_at = now() where token_hash = $1`,
          [token.token_hash],
        )
        return this.issueTokenPair(client, token.grant_id, token.user_id, token.client_id, token.scopes)
      })
    }

    throw new AppError('unsupported_grant_type', 400)
  }

  /**
   * 按 RFC 7009 接受撤销请求。无论 token 是否存在都返回成功，
   * 防止调用方枚举有效令牌；撤销一个 token 会撤销整组 Agent grant。
   */
  async revokeToken(clientId: string, rawToken: string) {
    if (this.config.oauthClient?.id !== clientId) throw new AppError('invalid_client', 400)
    await this.database.transaction(async (client) => {
      const result = await client.query<{ grant_id: string }>(
        `select grant_id
         from sellyond.oauth_tokens
         where token_hash = $1 and client_id = $2
         limit 1`,
        [digest(rawToken), clientId],
      )
      const grant = result.rows[0]
      if (!grant) return
      await client.query(
        `update sellyond.oauth_tokens set revoked_at = now()
         where grant_id = $1 and revoked_at is null`,
        [grant.grant_id],
      )
      await client.query(
        `update sellyond.oauth_grants set revoked_at = now()
         where id = $1 and revoked_at is null`,
        [grant.grant_id],
      )
    })
  }

  /** 个人设置页读取当前用户的 Agent 授权。 */
  async listGrants(userId: string): Promise<OAuthGrantSummary[]> {
    const client = this.config.oauthClient
    if (!client) return []
    const result = await this.database.query<{
      client_id: string
      scopes: string[]
      granted_at: Date
    }>(
      `select client_id, scopes, granted_at
       from sellyond.oauth_grants
       where user_id = $1 and client_id = $2 and revoked_at is null
       order by granted_at desc`,
      [userId, client.id],
    )
    return result.rows.map((row) => ({
      clientId: row.client_id,
      clientName: client.name,
      scopes: row.scopes,
      grantedAt: row.granted_at.toISOString(),
    }))
  }

  /** 用户可以撤销一个客户端连接；撤销立即阻止后续 MCP 调用。 */
  async revokeGrant(userId: string, clientId: string) {
    if (this.config.oauthClient?.id !== clientId) throw new AppError('not_found', 404)
    await this.database.transaction(async (client) => {
      const result = await client.query<{ id: string }>(
        `select id
         from sellyond.oauth_grants
         where user_id = $1 and client_id = $2 and revoked_at is null
         for update`,
        [userId, clientId],
      )
      const grant = result.rows[0]
      if (!grant) throw new AppError('not_found', 404)
      await client.query(
        `update sellyond.oauth_tokens set revoked_at = now()
         where grant_id = $1 and revoked_at is null`,
        [grant.id],
      )
      await client.query(
        `update sellyond.oauth_grants set revoked_at = now()
         where id = $1`,
        [grant.id],
      )
    })
  }

  /**
   * MCP Bearer 校验查询 opaque token、grant、用户状态和 scope。
   * 这个路径不读取浏览器 Cookie，也不接受普通 Web session token。
   */
  async verifyAccessToken(rawToken: string) {
    const result = await this.database.query<{
      user_id: string
      client_id: string
      scopes: string[]
      expires_at: Date
    }>(
      `select t.user_id, t.client_id, t.scopes, t.expires_at
       from sellyond.oauth_tokens t
       join sellyond.oauth_grants g on g.id = t.grant_id
       join sellyond.users u on u.id = t.user_id
       where t.token_hash = $1
         and t.token_type = 'access'
         and t.revoked_at is null
         and t.expires_at > now()
         and g.revoked_at is null
         and u.status = 'active'
       limit 1`,
      [digest(rawToken)],
    )
    const token = result.rows[0]
    if (!token || !token.scopes.includes(REQUIRED_MCP_SCOPE)) return null
    return token
  }

  /** 若同一用户和客户端已有活动 grant，则复用；否则创建新 grant。 */
  private async ensureGrant(
    client: Queryable,
    userId: string,
    clientId: string,
    scopes: string[],
  ) {
    const existing = await client.query<{ id: string }>(
      `select id
       from sellyond.oauth_grants
       where user_id = $1 and client_id = $2 and revoked_at is null
       for update`,
      [userId, clientId],
    )
    const grant = existing.rows[0]
    if (grant) {
      await client.query(
        `update sellyond.oauth_grants
         set scopes = $2, granted_at = now()
         where id = $1`,
        [grant.id, scopes],
      )
      return grant.id
    }

    const created = await client.query<{ id: string }>(
      `insert into sellyond.oauth_grants (user_id, client_id, scopes)
       values ($1, $2, $3)
       returning id`,
      [userId, clientId, scopes],
    )
    const row = created.rows[0]
    if (!row) throw new AppError('oauth_token_failed', 503)
    return row.id
  }

  /** 同时签发 access token 和可轮换的 refresh token。 */
  private async issueTokenPair(
    client: Queryable,
    grantId: string,
    userId: string,
    clientId: string,
    scopes: string[],
  ): Promise<OAuthTokenResponse> {
    const accessToken = randomToken()
    const refreshToken = randomToken()
    await client.query(
      `insert into sellyond.oauth_tokens
         (token_hash, grant_id, user_id, client_id, token_type, scopes, expires_at)
       values
         ($1, $3, $4, $5, 'access', $6, now() + ($7 * interval '1 second')),
         ($2, $3, $4, $5, 'refresh', $6, now() + ($8 * interval '1 second'))`,
      [
        digest(accessToken),
        digest(refreshToken),
        grantId,
        userId,
        clientId,
        scopes,
        ACCESS_TOKEN_SECONDS,
        REFRESH_TOKEN_SECONDS,
      ],
    )
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_SECONDS,
      refresh_token: refreshToken,
      scope: scopes.join(' '),
    }
  }
}

export { REQUIRED_MCP_SCOPE }
