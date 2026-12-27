# ADR 0017：MCP 使用 Supabase OAuth 2.1 与资源服务器认证

- 状态：Superseded
- 日期：2026-11-21
- 被取代：[ADR 0018](0018-postgres-only-application-owned-identity.md) 将 Supabase OAuth Server、Custom Access Token Hook 和 Supabase JWT 校验替换为应用自有 OAuth 2.1 Server 与 opaque token。
- 关联：[ADR 0010](0010-initial-application-stack.md)、[ADR 0015](0015-writable-sellyond-schema-in-source-project.md)、[ADR 0016](0016-single-origin-cloudflare-preview-worker.md)

## 背景

现有 `/mcp` 只提供不读取租户数据的 `system_status`，但入口尚未认证。开放本地 Agent 前，必须避免普通网页 Cookie 或任意请求冒充 Agent，并让客户端能够发现授权服务器、让用户查看并同意请求、让失效身份及时被拒绝。生产身份供应商仍未最终确定，因此开发/测试阶段需要先使用已配置的 Supabase Auth 验证完整边界。

## 决策

1. 开发/测试阶段以 Supabase Auth 的 OAuth 2.1 Server 作为授权服务器，Sellyond Worker 作为 MCP protected resource server。该选择不提前决定生产身份供应商。
2. MCP resource identifier 固定为 `${APP_ORIGIN}/mcp`，最后一段路径和 Origin 必须完全一致；其他环境不得仅通过修改 `tenant_id`、`user_id` 或请求头切换身份。
3. `/mcp` 默认拒绝无 Bearer token 的请求，并返回带 `WWW-Authenticate` 和 RFC 9728 `resource_metadata` 的 401。OAuth discovery 文档保持公开。
4. OAuth access token 必须同时满足：由当前 Supabase 项目签发并可经 Auth 服务复核、`client_id` 在服务端 allowlist、自定义 `mcp_resource` 精确匹配 resource、包含 `system:status` capability、未过期，且 `sub` 与 Auth 返回用户一致。
5. Supabase Custom Access Token Hook 只为 OAuth access token 增加 Sellyond 的 `mcp_resource` 与 `mcp_scopes` claims；普通邮箱密码 Web session 不加这些 claims，因此不能直接用于 MCP。
6. 首版关闭动态客户端注册，使用人工登记的固定 OAuth client。服务端另以 `MCP_OAUTH_CLIENT_IDS` allowlist 校验 `client_id`；任一配置缺失时 MCP 必须 fail closed。
7. 授权路径使用同源 `/oauth/consent`。页面要求现有 Sellyond 用户登录，展示客户端、返回地址和 capability 后，由服务端携带当前用户 JWT 调用 Supabase 的 authorization details/consent API。浏览器不持有 service role key、refresh token 或额外长期凭证。
8. 当前 OAuth capability 只开放 `system:status`。租户工具还需要组织绑定、工具级授权、幂等、审计、撤销和组织/成员停用后的即时失效验证，不能因为 transport 已完成认证就直接开放。
9. 每个 MCP 请求仍由 Auth 服务复核 token；撤销、过期、用户停用及错误资源都会被拒绝。后续若性能需要缓存，必须使用有上限的短 TTL，并补充撤销失效 E2E。
10. Cloudflare 预览与本地 Node/Worker 继续共用同一应用代码和认证规则；不能为某个运行时设置后门或关闭 Host/Origin 校验。

## 影响

- 部署前需完成 Supabase OAuth Server、固定 client、Site URL、Custom Access Token Hook 与 `MCP_OAUTH_CLIENT_IDS` 配置。
- 未完成这些配置时 `/mcp` 返回 `mcp_auth_not_configured` 503，而不是退回匿名访问。
- 网页登录与普通 API 的会话模型不变；只有 MCP 需要 OAuth Bearer token。
- 现有远程冒烟检查验证 discovery 与 fail-closed 行为，不再假设匿名 `system_status` 可调用。
- 生产身份供应商迁移到阿里云 RDS Supabase 或替代 OAuth server 时，需要另立 ADR，并保持 resource、client allowlist、scope、consent、撤销和审计语义。

## 后续

- 按[配置手册](../runbooks/mcp-oauth-setup.md)完成真实 OAuth client 配置并补一次完整 approve/redirect/token/call E2E。
- 第一项租户工具开放前，确定“OAuth client → 用户 → 组织 → 工具 capability”绑定和用户可查看/撤销的授权记录。
- 用真实撤销和组织/成员停用场景验证 access token 立即失效。
