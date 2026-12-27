# ADR 0054：开发与测试仅使用本地 Node.js 和 PostgreSQL

- 状态：Accepted
- 日期：2026-12-07
- 取代：ADR 0004 的 Supabase/Cloudflare 开发服务；ADR 0010 的 Cloudflare Workers 运行适配；ADR 0016/0018 的 Cloudflare Worker 单来源入口；ADR 0045/0046 中的 Worker 构建与 E2E 步骤。
- 保留：ADR 0018 的应用自有身份、组织授权、审计与 MCP OAuth；ADR 0044/0046 的本机 PostgreSQL、专用合成测试库和一次性 KVM VM 隔离。

## 背景

项目所有者决定丢弃 Cloudflare Worker、Supabase 托管服务及其相关开发/测试路径。200 服务器是开发和测试的唯一执行环境，使用本机 PostgreSQL；不依赖 Cloudflare、Supabase、Hyperdrive 或远端服务完成日常开发、构建和 E2E。

## 决策

1. Web 使用 React + Vite；应用 API 与 MCP 使用 Hono Node.js adapter。开发时由本机 Web 服务连接本机 Node API，固定 main 端口和分支临时端口继续遵循 ADR 0045。
2. 数据库使用 200 本机 PostgreSQL。运行时只接受标准 `DATABASE_URL`；开发与 E2E 仅允许 loopback 上专用 `sellyond_dev_test` 数据库/角色。测试数据为合成数据。
3. `pnpm ci:local` 与 PR SHA CI 在一次性 KVM VM 中运行依赖安装、自动化契约和 Server 单元测试、类型检查、lint、Node/Web 构建、PostgreSQL 请求检查、Chromium 安装和 Playwright E2E。不得构建、启动或测试 Cloudflare Worker/Hyperdrive。
4. E2E 只从本地 Web 和 Node API 真实入口验证页面、API、身份、租户授权及 MCP；不启动 Worker 模拟运行时。
5. Supabase Auth、PostgREST、Storage、RLS 扩展服务、Supabase 数据库托管和 Cloudflare Pages/Workers/Hyperdrive 不属于开发/测试运行依赖。既有部署、适配和验证文档保留作历史记录，不得被当前脚本调用。
6. 预发和生产环境尚未确定；本 ADR 不指定托管商或部署方式。以后如需远端服务，必须另行提出决策并复核凭证、数据边界和迁移路径。

## 理由

- 单一的本地 Node/PostgreSQL 路径与 200 开发环境一致，减少外部服务配置、凭证和运行时差异。
- 一次性 VM 继续隔离 PR 代码与浏览器测试进程；数据库连接仍由宿主严格校验并通过 guestfwd 限定到合成测试库。
- Supabase 和 Cloudflare 的旧路径不再造成隐性网络访问或额外凭证需求。

## 影响与迁移

- 移除 Worker/Hyperdrive 的 CI、E2E 和开发命令；将应用数据库配置收敛到 `DATABASE_URL`。
- 200 本机 PostgreSQL schema 和数据须保持现状；本 ADR 不要求删除或重建数据库，也不清理现有业务数据。
- 历史 Supabase SQL 迁移文件是 PostgreSQL schema 变更记录，不再表示需要 Supabase 服务；后续 schema 文件应使用通用 PostgreSQL 文档与路径。
- README、AGENTS、项目当前状态、CI runbook 和开发脚本需同步到本决策。历史 ADR 不静默改写架构背景，引用本 ADR 标明替代关系。
- 旧 Cloudflare/Supabase 凭证、部署 workflow 或云资源的撤销与清理只在确认其不再被其他用途依赖后进行；本次代码变更不读取这些凭证。

## 验证要求

- E2E 启动时只出现本机 Vite 与 Node API 服务，不出现 Wrangler/Worker。
- CI VM 只使用宿主校验后的本机 PostgreSQL `DATABASE_URL`，完成数据库请求和真实 Playwright E2E。
- 自动化测试、类型检查、lint 和构建通过；若测试库 schema 或旧 SHA 测试失败，分别记录为环境/产品失败，不跳过断言。
