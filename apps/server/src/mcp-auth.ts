import {
  OAuthError,
  OAuthErrorCode,
  getOAuthProtectedResourceMetadataUrl,
  requireBearerAuth,
  type AuthInfo,
} from '@modelcontextprotocol/server'
import type { OAuthService } from './oauth-service.js'

/**
 * 发布 RFC 9728 protected-resource metadata。
 * SellYond 同时承担 MCP resource server 和自研 OAuth authorization server，
 * 因此 authorization_servers 指向当前应用 Origin。
 * resource_name 是面向用户和 Agent 展示的可读名称，品牌名统一写作 SellYond（Issue #42）；
 * resource、authorization_servers 与 scopes_supported 等机器字段保持不变。
 */
export function protectedResourceMetadata(oauth: OAuthService, requestUrl: string) {
  return {
    resource: oauth.mcpResource(requestUrl),
    authorization_servers: [oauth.issuer(requestUrl)],
    bearer_methods_supported: ['header'],
    resource_name: 'SellYond MCP',
    scopes_supported: ['system:status'],
  }
}

/**
 * 创建 MCP Bearer 校验器。
 * 令牌是应用自研的 opaque token，只通过 PostgreSQL 查询验证；
 * 普通浏览器 Cookie 与 MCP 授权完全隔离。
 */
export function createMcpBearerAuth(oauth: OAuthService, requestUrl: string) {
  const expectedResource = new URL(oauth.mcpResource(requestUrl))
  const verifier = {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      const record = await oauth.verifyAccessToken(token)
      if (!record) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'MCP access token 无效、已撤销或已过期')
      }
      return {
        token,
        clientId: record.client_id,
        scopes: record.scopes,
        expiresAt: Math.floor(record.expires_at.getTime() / 1000),
        resource: expectedResource,
        extra: { userId: record.user_id },
      }
    },
  }

  return requireBearerAuth({
    verifier,
    expectedResource,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(expectedResource),
  })
}
