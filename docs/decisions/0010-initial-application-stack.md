# ADR 0010：首版应用技术基线

- 状态：部分 Superseded；Cloudflare Workers 适配及部署方式由 [ADR 0054](0054-local-node-postgres-only-runtime.md) 取代；React、Hono、Node.js、PostgreSQL 和 MCP 基线继续有效
- 日期：2026-11-20
- 依据：用户采纳[框架实现准备与待决项 v0.1](../system-framework/implementation-readiness-v0.1.md)
- 约束来源：[ADR 0001](0001-tenant-model-and-primary-language.md)、[ADR 0004](0004-development-test-and-production-environments.md) 和 [ADR 0009](0009-system-shell-ui-baseline.md)

## 背景

系统外壳已定稿，下一步是建立 Web、API、MCP 和数据访问的首版应用骨架。需要选用个人可维护、能在 Cloudflare 免费服务和阿里云生产主机之间验证的 TypeScript 基线，并保留租户授权的一致性。

## 决策

1. 使用严格 TypeScript 和 pnpm workspace 单仓。
2. 管理端采用 React + Vite 单页应用。
3. HTTP API 与远程 MCP endpoint 使用 Hono；200 开发/测试只采用 Node.js 运行适配，Cloudflare Workers 适配已由 ADR 0054 取代。
4. MCP 采用官方 MCP TypeScript SDK v2 与 Hono adapter，远程传输使用 Streamable HTTP。真实租户数据工具须在授权、令牌撤销、租户绑定和审计设计通过验证后开放。
5. 关系数据使用 PostgreSQL；开发/测试与生产的服务边界遵循 ADR 0004。所有租户查询由服务端解析可信组织上下文并显式限制租户；RLS 仅在连接池上下文和数据库角色经验证后作为纵深防护启用。
6. 浏览器 E2E 使用 Playwright Test，从真实 Web/API/MCP 入口验证实际应用链路；具体测试数据隔离、命令和 CI 接入在首个功能实现前确定。
7. 身份供应商、ORM/查询层、迁移工具、Supabase Auth 是否用于生产、MCP OAuth 细节和 CI 发布拓扑暂不由本 ADR 决定，须在相应实现前验证并记录。
8. 数据库服务边界遵循 ADR 0004。此前 Supabase 双项目隔离与复制设计记录在 [ADR 0011](0011-supabase-development-and-source-data-boundary.md) 与 [ADR 0012](0012-full-supabase-data-copy-for-testing.md)；当前 MVP 的项目用途和只读路径由后续 [ADR 0014](0014-use-source-project-as-readonly-dev-test-data.md) 调整。

## 影响

- 首版保持一个服务端部署单元和一个管理端，不提前拆分微服务。
- Web、HTTP API 和 MCP 复用应用服务与授权规则；协议入口不得直接实现租户业务规则或直连数据库绕过应用层。
- 当前开发/测试运行时仅为 Node.js；Cloudflare Workers 历史适配不再作为验收目标。
- React + Vite、Hono 和 MCP SDK v2 的当前官方集成资料已复核；具体依赖版本在建仓时锁定并再核对官方支持范围。

## 后续

- 按[技术验证 MVP 计划](../system-framework/mvp-technical-validation-plan-v0.1.md)验证现有 Supabase 环境、Supabase Auth 候选、PostgreSQL 迁移与租户隔离、Cloudflare Hyperdrive、Node.js adapter、MCP 和 E2E 路径。
- 完成验证后，再决定身份供应商、数据访问/迁移工具及 Cloudflare/阿里云细部拓扑。
