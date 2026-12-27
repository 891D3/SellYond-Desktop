import { createMcpHonoApp } from '@modelcontextprotocol/hono'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { RuntimeConfig } from './config.js'
import { createMcpBearerAuth, protectedResourceMetadata } from './mcp-auth.js'
import type { OAuthService } from './oauth-service.js'

const SYSTEM_STATUS = {
  status: 'ok' as const,
  service: 'sellyond-mcp',
  phase: 'framework' as const,
  dataAccess: 'none' as const,
}

const systemStatusOutput = z.object({
  status: z.literal('ok'),
  service: z.literal('sellyond-mcp'),
  phase: z.literal('framework'),
  dataAccess: z.literal('none'),
})

type McpHonoEnv = {
  Variables: {
    parsedBody?: unknown
  }
}

/** 只注册无租户数据的状态工具，租户工具必须经过独立授权设计后再开放。 */
function createServer() {
  const server = new McpServer({ name: 'sellyond', version: '0.1.0' })

  server.registerTool(
    'system_status',
    {
      title: '系统连通状态',
      // 工具描述会原样展示给 Agent 和用户，品牌名统一写作 SellYond（Issue #42）。
      // 上方 McpServer 的 name 'sellyond' 与 service 'sellyond-mcp' 是机器标识，保持小写不变。
      description: '检查 SellYond MCP 服务是否可用。该工具不读取组织、成员或任何业务数据。',
      inputSchema: z.object({}),
      outputSchema: systemStatusOutput,
    },
    async () => ({
      content: [{ type: 'text', text: JSON.stringify(SYSTEM_STATUS) }],
      structuredContent: SYSTEM_STATUS,
    }),
  )

  return server
}

/**
 * 挂载受应用自研 OAuth 保护的 MCP endpoint。
 * 未配置 client 时返回 503；无有效 Bearer token 时由 SDK 返回标准 401。
 */
export function mountMcp(app: Hono, runtime: RuntimeConfig, oauth: OAuthService) {
  const origin = runtime.appOrigin ? new URL(runtime.appOrigin) : null
  const apiOrigin = runtime.apiOrigin ? new URL(runtime.apiOrigin) : null
  const allowedHosts = [...new Set([origin?.hostname, apiOrigin?.hostname].filter((host): host is string => Boolean(host)))]
  const mcpApp = createMcpHonoApp(origin
    ? {
      allowedHosts,
      // OAuth/resource/callback origin remains APP_ORIGIN; API_ORIGIN only authorizes proxy Host.
      allowedOrigins: [origin.hostname],
      maxRequestBodySize: 32_768,
    }
    : { host: '127.0.0.1', maxRequestBodySize: 32_768 }) as unknown as Hono<McpHonoEnv>
  const handler = createMcpHandler(createServer, {
    legacy: 'stateless',
    maxRequestBodySize: 32_768,
  })

  mcpApp.all('*', async (c) => {
    if (!oauth.isConfigured()) return c.json({ error: 'mcp_auth_not_configured' }, 503)
    const auth = await createMcpBearerAuth(oauth, c.req.url)(c.req.raw)
    if (!('token' in auth)) return auth
    const parsedBody = c.get('parsedBody')
    return handler.fetch(c.req.raw, {
      ...(parsedBody === undefined ? {} : { parsedBody }),
      authInfo: auth,
    })
  })

  app.get('/.well-known/oauth-protected-resource', (c) => c.json(protectedResourceMetadata(oauth, c.req.url)))
  app.get('/.well-known/oauth-protected-resource/mcp', (c) => c.json(protectedResourceMetadata(oauth, c.req.url)))
  app.route('/mcp', mcpApp)
}
