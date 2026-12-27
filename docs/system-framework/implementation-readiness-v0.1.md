# 框架实现准备与待决项 v0.1（历史准备清单）

- 状态：Superseded by Accepted [ADR 0010](../decisions/0010-initial-application-stack.md), [ADR 0018](../decisions/0018-postgres-only-application-owned-identity.md), [ADR 0044](../decisions/0044-local-postgres-development-and-test.md) and [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md); retained as historical preparation record
- 日期：2026-11-20
- 依据：已接受的 ADR 0001–0009、基础选型提案 v0.1、Cloudflare/Supabase 服务映射提案 v0.1、权限与成员生命周期提案 v0.2
- 目标：在创建应用代码前，把已确定约束、推荐技术基线、验证前提和阻塞决策集中成一份可审阅清单。

> 本清单中的 Supabase/Cloudflare 开发测试运行时和生产服务目标已经过时；只保留历史背景，不作为实施待办或采购依据。当前开发/测试基线见 README 与 ADR 0054；预发/正式环境待另行决策。

## 已确定的约束

- SaaS 第一阶段支持组织和成员；每个业务数据对象有组织归属并执行服务端租户授权。
- Web、API、MCP 使用 TypeScript；MCP 不能绕过应用服务或直接访问数据库。
- 组织使用 Admin / Member；每组织保持 1–3 名活跃 Admin。SystemManager 只负责平台组织停用/恢复，不能读取或修改租户业务数据。
- 开发/测试使用 Supabase 与 Cloudflare 免费服务；生产使用阿里云 RDS Supabase 和一台 2 vCPU / 2 GiB 轻量应用服务器。
- UI 外壳已按 ADR 0009 定稿；先实现框架、权限、菜单与配置，不先建设跨境业务流程。
- 功能实现和提交须通过真实入口的 E2E；静态原型不算应用功能实现。

## 已采纳的首版技术基线

| 范围 | 建议 | 原因与限制 |
| --- | --- | --- |
| 仓库 | TypeScript 严格模式 + pnpm workspace 单仓 | 已采纳；避免一开始引入复杂 monorepo 编排工具。 |
| 管理端 | React + Vite SPA | 已采纳；登录后管理端当前不需要 SEO/SSR。 |
| HTTP API | Hono，同一应用提供 Workers 与 Node.js 适配 | 已采纳；两个运行时必须分别验证。 |
| MCP | 官方 MCP TypeScript SDK v2 + Hono adapter，远程 Streamable HTTP | 已采纳技术骨架；真实租户工具仍须等待授权、令牌撤销、租户绑定与审计验证。 |
| 关系数据 | PostgreSQL；开发/测试 Supabase Free，生产阿里云 RDS Supabase | 数据库和环境边界已接受；租户范围在应用查询与数据库约束中共同落实。 |
| E2E | Playwright Test | 已采纳；从 Web/API/MCP 真实入口验证授权、隔离、持久化和失败边界。 |

推荐的初始仓库边界：

```text
apps/
  web/                 React + Vite 管理端
  server/              Hono API/MCP，Cloudflare Worker 与 Node.js 运行适配
packages/
  contracts/           API/MCP 契约和校验 schema
  core/                领域与应用用例，按目录划分模块
  database/            PostgreSQL 查询、迁移和租户上下文
```

先维持一个服务端部署单元；只有出现独立扩缩容或部署需求时才拆服务。若复用组件和类型还没有实际需求，允许暂不拆出额外 workspace package。

## 建议的实施顺序

1. 采纳或调整上表技术基线；记录 Accepted ADR。
2. 创建 pnpm workspace、严格 TypeScript 配置、环境变量样例、静态检查与本地启动说明。
3. 将已定稿的系统外壳迁入 Web 应用；补充 React 组件及桌面/移动布局。
4. 先确定 E2E 浏览器入口、合成身份、数据隔离/清理方式，再实现首条端到端用户路径。
5. 建立 Hono API 和 MCP endpoint 骨架、统一错误格式、健康检查和请求 ID；MCP 暂无租户数据工具。
6. 通过最小垂直验证选定数据库驱动、迁移方式、连接池/RLS 方案，并验证 Supabase Free 与 RDS Supabase 兼容点。
7. 决定认证方式及身份恢复，再实现组织成员、Admin 数量约束、组织资料和个人设置。
8. 完成 OAuth/令牌撤销、组织绑定、审计与权限测试后，才开放 MCP 数据访问工具。

每个功能按根目录 `AGENTS.md` 完成 E2E 后才能标记为完成。首个功能实现前需定下 E2E 的本地命令、CI 命令、测试用户和安全清理方案。

## 仍需决策或验证

### 实现前技术验证

1. 用户已有 Supabase 数据库的用途、数据敏感性、权限、地域和可隔离方式；先确认是否可用于 MVP 测试，不在确认前写入。
2. 身份供应商与登录/找回方式。建议先定义内部 `IdentityProvider` 边界，再比较 Supabase Auth 在 Supabase Free 与阿里云 RDS Supabase 的回调、令牌验证、账号恢复与迁移行为；验证前不锁定供应商。
3. 数据访问层、ORM 和迁移工具。建议先做小型兼容性验证，确保查询可显式带租户范围、迁移可审阅，且 Cloudflare Hyperdrive、Node.js 和 RDS Supabase 均可运行。
4. Worker 预览环境与 Cloudflare 免费配额如何接入 CI；本地 Node.js E2E 与 Worker 运行时验证需要分开执行。
5. 阿里云地域、RDS 规格/备份、轻量机到 RDS 的内网连通和部署进程管理。

### 权限与成员流程建议回复（仍待采纳）

- Admin 可邀请或调整其他成员成为 Admin；提升/降级二次确认，并在事务中校验活跃 Admin 数 1–3。
- Member 可主动离开；唯一 Admin 不能离开、降级或停用，须先将另一成员提升为 Admin。
- 邀请有效期 7 天；令牌只存安全摘要，重发撤销旧令牌，接受需重新校验邮箱、组织状态和 Admin 名额。
- 所有 Admin 暂时无法登录时，首版仅通过原 Admin 账号的身份恢复找回访问；SystemManager 不新增成员或改写租户角色。永久无法恢复时的外部支持协议留待正式对外服务前另行决策。

## 当前官方文档复核

截至 2026-11-20，官方资料支持这组技术组合；项目基线由 ADR 0010 接受，部署细节仍需在 MVP 中实际验证：

- Cloudflare 文档提供 [Hono + React SPA + Vite](https://developers.cloudflare.com/workers/framework-guides/web-apps/more-web-frameworks/hono/) 的全栈模板与 Workers Assets 集成。
- MCP 官方 [TypeScript SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/) 将 v2 标为稳定版本；其 [Hono adapter](https://ts.sdk.modelcontextprotocol.io/v2/serving/hono) 支持以同一 Hono app 接收 MCP Streamable HTTP 请求，并说明可部署到 Workers 与 Node.js。
- [pnpm workspace 文档](https://pnpm.io/workspaces/)说明 workspace 目录与本地依赖机制；[Playwright Test 文档](https://playwright.dev/docs/intro)覆盖浏览器 E2E 测试能力。
- [Cloudflare Hyperdrive PostgreSQL 文档](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/)支持连接现有 PostgreSQL 兼容数据库，但本项目的驱动、网络、Supabase Free 与 RDS Supabase 配置仍须实际验证。
