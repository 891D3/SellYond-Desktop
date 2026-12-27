# 系统基础选型提案 v0.1（历史提案）

- 状态：Superseded by Accepted [ADR 0010](../decisions/0010-initial-application-stack.md), [ADR 0018](../decisions/0018-postgres-only-application-owned-identity.md), [ADR 0044](../decisions/0044-local-postgres-development-and-test.md) and [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md); retained as historical proposal
- 日期：2026-11-20
- 依据：已接受的 [ADR 0001](../decisions/0001-tenant-model-and-primary-language.md)、[ADR 0002](../decisions/0002-framework-roles-navigation-and-data-lifecycle.md)、[ADR 0003](../decisions/0003-platform-systemmanager-and-tenant-roles.md)
- 范围：首批系统框架的 Web、API、MCP、数据访问、测试和实施顺序；不选定身份供应商或云厂商

> 本提案里的 Supabase/Cloudflare 开发测试与生产部署建议已被后续 ADR 取代，只保留选型历史。当前 200 运行路径见 README 和 ADR 0054；预发/正式环境尚未确定，不得按本文表格配置云资源。

## 1. 目标与约束

- 个人可维护，先完成 SaaS 基础框架，不建设跨境业务工作流。
- Web、API、MCP 使用 TypeScript；Web 与 MCP 共享领域规则、身份解析和授权逻辑。
- 组织数据必须隔离；SystemManager 与租户业务数据访问隔离。
- 早期只运行必要服务，按真实需求再增加队列、缓存和其他基础设施。
- 首批功能以真实应用入口通过 E2E 验证，包括授权、租户隔离和持久化。

## 2. 建议基线

| 层 | 建议 | 状态/说明 |
| --- | --- | --- |
| 代码仓库 | TypeScript 严格模式、pnpm workspace 单仓 | 建议；避免一开始引入复杂 monorepo 编排工具 |
| 管理端 | React + Vite SPA | 当前建议；适合登录后管理端，构建静态资源供 Cloudflare Workers 和生产 Caddy 使用；待用户采纳 |
| HTTP API | Hono，同一应用分别使用 Cloudflare Workers 和 Node.js adapter | 建议；承担会话后的 API 与健康检查等 HTTP 路由；减少重复服务实现 |
| MCP | 与 HTTP API 同一 Hono 服务，使用官方 MCP TypeScript SDK v2 及 Hono 适配器 | 建议；先提供远程 Streamable HTTP；本地 Agent 授权完成前不开放真实租户写入工具 |
| 领域与应用逻辑 | 从 Web、HTTP API、MCP 入口调用同一应用服务层 | 必须遵守；入口负责协议适配，不复制权限或业务规则 |
| 关系数据 | PostgreSQL；开发/测试 Supabase Free，生产阿里云 RDS Supabase | 服务边界已接受；租户范围要在应用查询和数据库约束中共同落实 |
| E2E | Playwright Test | 建议；真实启动 Web/API 和可重复的测试数据库，不 mock 被测主链路 |
| ORM/查询层 | 暂不选定 | 首次 schema 实现前比较；迁移必须可审阅，并保留显式租户范围 |
| 身份认证 | 暂不选定身份供应商；定义内部身份适配边界 | 供应商负责证明用户身份；组织成员关系、角色和租户授权由 SellYond 决定 |
| 开发/测试云服务 | Supabase Free + Cloudflare Free | 已接受环境约束；具体服务映射和配置见 [ADR 0004](../decisions/0004-development-test-and-production-environments.md) |
| 生产数据服务 | 阿里云 RDS Supabase | 已接受；上线前验证所用 Auth、Storage、PostgreSQL 扩展和迁移行为 |
| 生产应用服务器 | 一台阿里云轻量应用服务器，2 vCPU / 2 GiB RAM | 已接受；只承载应用运行时，不自建生产数据库或完整 Supabase；上线前做资源验证 |

## 3. 建议仓库边界

首批可以从少量应用与包开始，避免过早拆成大量微包：

```text
apps/
  web/                 React + Vite 管理端
  api/                 Hono HTTP API 与 MCP 入口（Workers/Node adapter）
packages/
  application/         用例、租户上下文和权限校验
  domain/              组织、成员、配置和审计规则
  contracts/           HTTP/MCP 输入输出 schema 与共享类型
  database/            PostgreSQL schema、查询和迁移
  ui/                  管理端共享组件与设计 token
```

只有在代码和依赖边界明确后再创建独立 package；目录拆分不能取代模块边界检查。

## 4. 安全边界

1. 身份认证只回答当前调用者是谁；租户、活跃成员关系和权限由服务端结合已验证身份解析，绝不信任请求参数自报的 `tenant_id`。
2. Web、API、MCP 入口都调用相同的应用用例和授权策略；MCP 工具不得直连数据库或绕过应用授权。
3. SystemManager 使用独立的平台级能力，只提供组织停用/恢复必需的最小平台元数据接口；不创建“可查看全部租户”的通用管理员查询。
4. 每个租户查询都显式绑定组织上下文；跨租户操作只允许经过独立的最小平台服务，并有审计记录。
5. PostgreSQL RLS 可作为第二道防线，但上线前必须验证连接池的会话上下文设置、应用数据库角色及策略行为。不能假设 RLS 自动约束表所有者或特权数据库角色。
6. MCP 初期只先完成服务结构、身份适配和授权测试接缝；在用户授权、令牌撤销、租户绑定与审计方案确定前，不发布可读取或写入真实租户业务数据的工具。

## 5. 实施顺序建议

1. 建立 pnpm workspace、格式/静态检查、环境变量样例和本地启动说明。
2. 建立 React + Vite 应用壳、响应式导航、空态、组织切换外观和基础组件；数据功能以明确的空状态呈现。
3. 建立可运行在 Cloudflare Workers 与 Node.js 的 Hono API、契约校验、统一错误形状、请求关联 ID 与健康检查。
4. 选定 PostgreSQL schema 与迁移方案，先建用户、组织、成员关系、内置角色、组织配置和审计基础。
5. 确定认证供应商与会话/身份映射；实现活跃组织上下文和 API 授权。
6. 实现 Admin/Member 成员流程与 1–3 Admin 事务约束；再实现 SystemManager 组织停用/恢复窄接口。
7. 实现组织资料和基础配置页面，确保停用只改变状态，不物理删除历史记录。
8. 建立 MCP SDK v2 的 Hono endpoint 和合成凭证 E2E；只在授权方案 Accepted 后开放真实数据工具。

每个功能按照 `AGENTS.md` 的 E2E 质量门槛提交。测试运行器、隔离数据库和本地/CI 命令需在第一个功能实现前具体确定。

## 6. 暂不决策

- 认证供应商、邮箱验证/登录方式、MFA 和用户找回流程。
- Cloudflare 免费服务的具体映射；RDS Supabase 区域、网络和备份恢复目标。
- React + Vite、Cloudflare Workers/Hyperdrive 与 Hono 双运行时方案仍需用户采纳，详见[服务映射提案](cloud-service-mapping-proposal-v0.1.md)。
- ORM/查询构建器、迁移工具及 RLS 是否进入首版实现。
- MCP OAuth/令牌签发与撤销方案、授权范围和本地 Agent 配对流程。
- 精确运行时版本、包版本、UI 组件库及 2 vCPU / 2 GiB 主机上的最终部署拓扑。

这些选择应在实现相关功能前形成 ADR，不得因本提案的技术建议自动视为已批准。

## 7. 官方资料核对

- [Next.js App Router 文档](https://nextjs.org/docs/app)：支持以文件系统路由组织页面，使用 React Server Components、Suspense 和 Server Functions。
- [Next.js 认证指南](https://nextjs.org/docs/app/guides/authentication)：建议使用认证库处理认证、会话和授权相关机制；项目仍需自行定义租户授权边界。
- [Hono RPC 文档](https://hono.dev/docs/guides/rpc)：说明可以从 Hono 路由类型推导客户端输入与输出类型。
- [MCP TypeScript SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/) 与 [Hono 适配器](https://ts.sdk.modelcontextprotocol.io/v2/serving/hono)：官方文档列出 Hono 集成及 Streamable HTTP 接入方式。
- [PostgreSQL 行级安全文档](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)：说明 RLS 策略的启用和表所有者绕过等行为，实施时须显式验证。
- [pnpm workspace 文档](https://pnpm.io/workspaces/)：支持通过 workspace 管理同仓多个项目及本地依赖。
- [Playwright Test 文档](https://playwright.dev/docs/intro)：提供面向现代 Web 应用的端到端测试框架。
- [阿里云 RDS Supabase 文档](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/supabase/)：说明托管 Supabase 服务基于 RDS PostgreSQL，含数据库、认证、对象存储和实时等能力。
- [阿里云 Supabase 迁移工具](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/supabase-migration-tool)：列出 Supabase Cloud 到 RDS Supabase 的迁移路径和数据资产范围。
- [Cloudflare Next.js 部署指南](https://developers.cloudflare.com/workers/framework-guides/web-apps/nextjs/)：当前推荐 vinext 在 Workers 上运行 Next.js，同时标记 vinext 为 beta；部署时须重新做兼容性验证。
- [Cloudflare Hono + React SPA + Vite 指南](https://developers.cloudflare.com/workers/framework-guides/web-apps/more-web-frameworks/hono/)：官方提供静态 React SPA 与 Hono Worker 的集成路径。
