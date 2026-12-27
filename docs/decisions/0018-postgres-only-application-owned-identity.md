# ADR 0018：PostgreSQL 只提供数据库能力，身份与应用授权由 Sellyond 实现

- 状态：Accepted
- 状态补充：部署入口及 Supabase/Cloudflare 开发测试约束已由 Accepted [ADR 0054](0054-local-node-postgres-only-runtime.md) 取代；应用自有身份、租户授权、审计与 MCP OAuth 决策继续有效。
- 日期：2026-11-21
- 关联：[ADR 0004](0004-development-test-and-production-environments.md)、[ADR 0010](0010-initial-application-stack.md)、[ADR 0015](0015-writable-sellyond-schema-in-source-project.md)、[ADR 0016](0016-single-origin-cloudflare-preview-worker.md)、[ADR 0017](0017-mcp-oauth-resource-server.md)
- 取代：ADR 0017 的 Supabase OAuth Server、Custom Access Token Hook 和 JWT 校验方案
- 收窄：ADR 0015 中 Supabase Auth、PostgREST、RLS 承担应用身份/租户授权的实现路径
- 补充：ADR 0016 的两层部署边界（运行时现由 ADR 0054 取代）

## 背景

原开发方案同时依赖 Supabase Auth、PostgREST、RLS、OAuth Server 和 Custom Access Token Hook，并尝试将 API/MCP 运行在 Cloudflare Worker。该方案验证了早期技术路径，却将身份、会话和 MCP 授权绑定到 Supabase 专有能力。

用户决定由应用自行实现登录、会话、组织权限、OAuth 授权、令牌撤销和审计。200 开发/测试只使用本机 Node.js 与 PostgreSQL；其余运行与部署边界见 ADR 0054。

## 决策

1. Sellyond 应用通过标准 PostgreSQL 连接访问独立 `sellyond` schema；领域与应用层不得依赖 Supabase Auth、PostgREST、Storage、RLS 函数或 JWT。
2. 邮箱密码身份由应用实现。密码使用 Node.js `scrypt` 加盐哈希；浏览器会话使用 HttpOnly Cookie，数据库只保存随机会话令牌的 SHA-256 摘要和有效期。
3. 组织、成员、角色、审计和 SystemManager 由应用服务和数据库约束共同管理。非成员或跨租户查询统一隐藏资源存在性；每个组织保持 1–3 名活跃 Admin；已有组织、成员、角色和审计不得物理删除。
4. `/mcp` 使用应用自行实现的 OAuth 2.1 authorization server 与 opaque Bearer token。首版只支持固定 public client、PKCE S256、`system:status` scope、授权码和轮换 refresh token。
5. OAuth 授权码、access token 和 refresh token 在数据库中只保存摘要。令牌支持过期、撤销、grant 撤销、用户停用和刷新轮换；普通 Web Cookie 不能作为 MCP token。
6. PostgreSQL 连接使用标准 `DATABASE_URL`。凭证只存在被忽略的本机 `.env.local` 或受控运行环境中，不进入仓库、日志或浏览器。
7. Web、API 与 MCP 在 200 开发/测试环境使用本地 Vite 与 Node.js 服务；运行边界见 ADR 0054。
8. 真实 E2E 使用 200 本机专用 PostgreSQL 中的合成用户、组织和成员关系。测试夹具复用历史记录，不删除数据，也不访问或修改现有 Ozon 业务表。
9. 以应用自有身份模型替代 ADR 0017 后，Supabase Custom Access Token Hook 和旧 public 表上的 RLS/PostgREST API 不再属于运行路径。旧脚本保留作历史记录，不再部署。

## 影响

- 本地与 CI 必须能访问专用 PostgreSQL 测试库；200 开发/测试使用本机 PostgreSQL。
- Node.js API 是 200 开发/测试运行组件；Cloudflare Worker 不属于当前运行路径。
- PostgreSQL 只提供数据库能力后，应用负责密码安全、会话失效、OAuth 规范、限流、审计和连接池治理。
- 阿里云生产迁移只需保持标准 PostgreSQL schema 与 Node.js 配置，不再迁移 Supabase Auth/OAuth 会话。
- 现有 Ozon 表保持不变。新应用 schema 不向 Data API 的公开角色授权，应用只通过可信服务端连接访问。

## 验证要求

- 类型检查、lint、Node/Web 构建通过。
- 在配置 PostgreSQL 后验证 `/health`。
- 真实 E2E 覆盖注册/登录、组织与成员权限、跨租户拒绝、1–3 名 Admin 约束、MCP OAuth 同意、令牌交换、令牌撤销和普通 Web 会话拒绝。
- 数据库连接失败时 API 不得伪装为可用；健康检查返回不可用状态。

## 后续

- 用户手工执行 [`004-postgres-only-schema.sql`](../../supabase/manual/004-postgres-only-schema.sql)。
- 在 200 本机 PostgreSQL 上完成真实 E2E；其他环境另行决策。
