# MCP 接入基线 v0.1

- 状态：MCP transport 与应用自有 OAuth 2.1 已实现；现行运行边界为 200 本机 Node.js/PostgreSQL
- 日期：2026-11-21
- 依据：[ADR 0010](../decisions/0010-initial-application-stack.md)、[ADR 0018](../decisions/0018-postgres-only-application-owned-identity.md)
- 目标：通过 Node.js API 提供 MCP Streamable HTTP 入口，同时把租户数据访问保持在关闭状态。

## 当前能力

- 入口：`/mcp`
- 传输：MCP Streamable HTTP
- SDK：`@modelcontextprotocol/server` 2.4.0
- Hono adapter：`@modelcontextprotocol/hono` 2.0.2
- 运行时：200 本机 Node.js API；不经过 Worker 或云端代理
- 当前工具：`system_status`
- 认证：`/mcp` 默认要求应用自有 OAuth opaque Bearer token；普通 Web session token 被拒绝

`system_status` 只返回服务名称、框架阶段和 `dataAccess: none`。它不读取用户、组织、成员、配置、Ozon 业务表或任何租户数据，也不接受任意 SQL、表名、URL 或文件路径。

## 安全边界

- OAuth 基线见 [ADR 0018](../decisions/0018-postgres-only-application-owned-identity.md)，配置步骤见 [MCP OAuth 配置手册](../runbooks/mcp-oauth-setup.md)。
- 在组织绑定、工具级授权、撤销、审计和停用失效完成前，不注册租户数据工具。
- MCP endpoint 与普通 API 共用应用代码，但当前没有绕过 API 授权规则的存储通道。
- Hono MCP adapter 启用 Host 与 Origin 校验；本地默认只允许 localhost 类主机。
- 当前开发/测试只通过本机 Node.js API 提供 MCP；不得配置 Worker 代理或云端 Origin。预发/正式环境若需要远程 MCP，须先确定环境方案并单独定义 Origin、回调和凭证边界，不能套用历史 Worker 配置。
- 请求体上限为 32 KiB。工具只提供 JSON 结果，不返回凭据、客户、店铺或业务原文。

## 本地运行

在仓库根目录被忽略的 `.env.local` 中配置本地 OAuth client：

```dotenv
MCP_OAUTH_CLIENT_ID=<configured-client-id>
MCP_OAUTH_CLIENT_NAME=<client-name>
MCP_OAUTH_REDIRECT_URIS=http://127.0.0.1:3333/callback
APP_ORIGIN=http://127.0.0.1:5173
API_ORIGIN=http://127.0.0.1:8787
```

启动固定 Web 与 Node.js API：

```sh
pnpm dev:main
```

Web 固定端口为 `5173`，Node.js API 与 MCP 入口为 `http://127.0.0.1:8787/mcp`。不得运行旧的 Worker 构建或冒烟命令。

## 验证

`tests/e2e/mcp.spec.ts` 通过真实 Web 和本机 Node.js API 入口验证：

- OAuth protected-resource metadata 公开可达，并绑定 `${APP_ORIGIN}/mcp`；
- 无 token 的 initialize 返回 401 和 `WWW-Authenticate` 资源发现地址；
- 普通 SellYond 网页会话 Cookie 不能冒充 OAuth MCP token；
- Web 路由与 `/oauth/consent` 在本机 Vite 入口可达；
- 登录前不能查看 consent 详情。

完整质量门槛还包括既有登录、组织、成员、Admin/Member 权限、桌面与移动端外壳 E2E。

## 仍待完成

1. 按配置手册完成固定 OAuth client 与 callback allowlist。
2. 补完整 approve → callback → PKCE code exchange → Bearer call → 撤销失效 E2E。
3. 定义用户与组织的绑定、工具级 scope 和授权审计。
4. 为 Agent 写入定义幂等键、来源、审计、限流和失败语义。
5. 完成这些安全门槛后，才增加第一项租户数据读取或提交工具。

本机 Node.js/PostgreSQL CI 与 fail-closed MCP 检查已运行。完整 OAuth 用户授权与租户工具仍按本文件安全边界另行验收；Cloudflare 部署不是当前或待办验收项。
