# ADR 0016：Cloudflare 预览采用单来源全栈 Worker

- 状态：Superseded for development and testing by [ADR 0054](0054-local-node-postgres-only-runtime.md); retained as deployment history
- 日期：2026-11-20
- 关联：[ADR 0004](0004-development-test-and-production-environments.md)、[ADR 0010](0010-initial-application-stack.md)
- 修订：[ADR 0018](0018-postgres-only-application-owned-identity.md) 将 Worker 收窄为静态 Web 和 Node.js API 反向代理；Worker 不直接运行数据库身份或 MCP 认证。

## 背景

当前应用使用同源 `/api/*` 请求、HttpOnly Cookie 会话和 `/mcp` Streamable HTTP 入口。需要确定 Cloudflare 预览阶段如何同时发布 React Web 与 Hono API/MCP，并保证浏览器登录和 Origin 校验不依赖额外跨域配置。

## 决策

1. Cloudflare 免费预览使用一个名为 `sellyond-test` 的 Worker 同时承载 Web、API 和 MCP。
2. Worker 根路径 `/` 提供 `apps/web/dist` 中的 React 构建产物。
3. `/api/*`、`/health` 和 `/mcp` 始终交给 Hono Worker；其余未命中静态文件的路径回退到 Web 单页入口。
4. 预览公开 Origin 为 `https://sellyond-test.<Cloudflare Workers 账户子域>.example.invalid`。
5. `APP_ORIGIN` 使用该完整 HTTPS Origin，不带路径或结尾斜杠；它既是 Web 来源，也是浏览器请求 API 时的授权 Origin。
6. CI 部署前必须重新构建 Web，部署后的冒烟测试必须同时验证 Web 首页、健康检查和 MCP 最小工具面。
7. 该决定只约束 Cloudflare 开发/测试预览。生产阶段仍按 ADR 0004 使用阿里云轻量服务器承载应用，并可在 Caddy 下采用同源静态资源与 API。

## 影响

- Web 登录 Cookie、API 请求和 MCP 不需要跨域处理。
- GitHub Actions 必须先执行 `pnpm build`，否则 Wrangler 找不到 `apps/web/dist`。
- Worker 名称从 `sellyond-api` 调整为 `sellyond-test`；后续部署地址必须与 `APP_ORIGIN` 一致。
- 修改前端构建或 Worker 路由时，E2E 必须验证 Worker 根路径没有退回 API-only 状态。

## 后续

- 配置真实 Workers 账户子域后，在 GitHub Environment 中写入对应 `APP_ORIGIN`。
- 首次远程部署后执行完整冒烟检查，并按需补充从远程 HTTPS Web 入口运行的 Playwright E2E。
