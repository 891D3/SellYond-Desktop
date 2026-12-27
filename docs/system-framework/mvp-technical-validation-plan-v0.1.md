# 技术验证 MVP 计划 v0.1（历史计划，已完成并被后续方案取代）

- 状态：Superseded by Accepted [ADR 0018](../decisions/0018-postgres-only-application-owned-identity.md), [ADR 0044](../decisions/0044-local-postgres-development-and-test.md) and [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md); retained as historical plan
- 日期：2026-11-20
- 依据：[ADR 0010：首版应用技术基线](../decisions/0010-initial-application-stack.md)
- 数据边界：[ADR 0015](../decisions/0015-writable-sellyond-schema-in-source-project.md)，历史背景见 [ADR 0011](../decisions/0011-supabase-development-and-source-data-boundary.md)–[ADR 0014](../decisions/0014-use-source-project-as-readonly-dev-test-data.md)
- 目标：验证首版技术栈、Supabase Auth、以用户 JWT 执行 RLS CRUD、租户授权架构、Cloudflare 与 Node.js 双运行时和 MCP endpoint 的可行性。

> 本计划中的 Supabase Auth、Worker 双运行时、Cloudflare 预览和远程源库任务均已退出当前方案；不应按原验收清单继续配置。当前开发/测试使用 200 本机 Node.js、Vite、PostgreSQL 与一次性 KVM VM，见 README 和 ADR 0054。

## 边界

此 MVP 用于技术验证，不对外发布。来源 Supabase 项目已有业务数据；用户现已授权新增 SellYond 自有应用表并供开发写入，既有业务表继续只读，严格遵循 [ADR 0015](../decisions/0015-writable-sellyond-schema-in-source-project.md)。

- 来源项目 `epduqdgwnukykkxbxryh` 直接提供开发/测试读取数据；专用目标项目 `nrsbnrskigijmzreokhh` 暂不使用。
- 互联网访问只通过来源项目 HTTPS URL；不使用 PostgreSQL URI。核心 DDL 已手工应用，服务端可对已列明的 SellYond 自有表读写；现有业务表继续只读。
- 最近一次只读盘点确认 Data API 暴露的 4 张 `public` 表，共 5,038 行；Auth schema/session/token 原始表不能通过 Data API 读取。Storage API 返回 0 buckets/objects。行数可能变化；不得把 API 可见范围视为 PostgreSQL 全库。最新报告在本机忽略文件 `data-import/inventory/http-inventory-20261120T091707.650Z.json`。
- API 高权限 key 只由服务端读取，不进入浏览器或响应。`.env.local` 只保留在本机并被 Git 忽略。
- 真实 E2E 夹具需要的最小服务角色表权限在 [002 脚本](../../supabase/manual/002-sellyond-e2e-fixture-grants.sql) 中，待用户手工应用；此前不宣称 Auth/RLS 持久化验收通过。
- Supabase Auth 邮箱密码已选为 MVP 身份方案；生产身份供应商仍通过 ADR 另行确认。
- MCP 只验证 Streamable HTTP endpoint、初始化与 `tools/list` 协议链路；在授权方案确定前不开放租户数据读取或写入工具。

## 最小实现切片

1. 通过来源项目 HTTPS URL 配合本地凭证，验证服务端只读访问；禁止尝试 PostgreSQL 主机或连接串。最新只读盘点见 ADR 0013 和本机忽略报告。
2. 建立 pnpm workspace：`apps/web` 为 React + Vite；`apps/server` 为 Hono；`packages/contracts` 和 `packages/core` 起初保持精简。
3. 将已定稿 UI 外壳迁到 Web，保留工作台空态、导航和侧栏收起行为。
4. [本地已实现] 用同一 Hono app 提供健康检查、最小身份/组织上下文接口和 `/mcp` endpoint；分别运行 Node.js adapter 与 Cloudflare Worker。
5. [已实现] Hono 服务端只读适配器仅对四张既有业务表发 HEAD 精确计数请求；不下载行内容。
6. [实现中] 通过 Supabase Auth 实现登录，用户 JWT 执行组织、成员、组织资料和个人设置 CRUD，现有业务表不在写入 allowlist。
7. 使用专用合成账号与组织验证 Auth、数据库 RLS、活跃 Admin 并发约束和跨租户拒绝。
8. 用户手工执行 002 测试夹具授权后，用 Playwright 从真实 Web 入口覆盖 Admin/Member、持久化、跨组织隔离和停用边界。
10. [已实现] 通过 MCP Streamable HTTP 客户端验证初始化、能力协商和工具列表；工具只提供无租户数据的连通性检查。
11. [待完成] 在 Cloudflare Free 预览环境验证同一来源 HTTPS 只读 API 路由；来源项目不通过 Hyperdrive 或 PostgreSQL 连接访问。

## 验收标准

- TypeScript 严格检查、lint、构建与迁移校验通过。
- Playwright E2E 从真实 Web 入口走通候选身份验证、组织上下文查询和应用导航。
- 合成组织之间的应用层数据不能跨租户访问；未登录、非成员和已停用成员按预期被拒绝。当前验证使用项目指定开发库中的专用合成组织，现有 Ozon 表仍只读。
- 来源 HTTPS 只读连接在 Node.js 和 Cloudflare Worker 两条应用运行路径均可重复验证；差异和免费配额影响有记录。
- MCP endpoint 可完成协议级连通性验证，但没有未经授权的租户数据工具。
- 有一份结果记录，分别说明：已验证、仍待验证、发现的限制、是否建议继续采用 Supabase Auth/Hyperdrive/数据库访问方案。
- 验收未通过或环境受限时，按 `AGENTS.md` 标记未完成并记录补测条件，不用架构说明替代 E2E 结果。

## 执行前需要的环境信息

来源项目 HTTPS URL 和本地 API key 配置在被忽略的 `.env.local`。当前限制下不需要也不读取数据库连接串。目标项目暂不使用。API key 不写入仓库、日志或聊天内容。

使用本机服务端凭证；读写调用必须采用已验证用户 JWT 承载的身份和 RLS 策略。高权限 key 只用于 Auth 管理/项目 API key，绝不将其作为数据库 Authorization 身份或暴露给客户端。
