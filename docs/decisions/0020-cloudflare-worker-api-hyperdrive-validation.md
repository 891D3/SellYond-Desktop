# ADR 0020：验证 Cloudflare Worker API 与 Hyperdrive 运行方式（历史方案）

- 状态：Deprecated by [ADR 0054](0054-local-node-postgres-only-runtime.md); Worker and Hyperdrive are no longer runtime candidates
- 日期：2026-11-21
- 关联：[ADR 0004](0004-development-test-and-production-environments.md)、[ADR 0018](0018-postgres-only-application-owned-identity.md)、[ADR 0019](0019-github-dsh-agent-quality-loop.md)
- 拟修订：ADR 0018 第 7 条和“Node.js API 成为必要运行组件”

> 本文记录已放弃的候选架构，不构成当前依赖或待办。当前开发/测试运行边界见 ADR 0054。

## 背景

ADR 0018 接受 Postgres-only 数据边界时，把 API 放在独立 Node.js 服务，Cloudflare Worker
只提供静态 Web 和反向代理。该结构运行明确，但免费测试环境还需要额外提供并维护一个公网
Node.js API Origin。

Cloudflare Workers Free 现已提供 Hyperdrive Free。API 可以在 Worker `fetch` 入口中运行，
通过 Hyperdrive 连接 Supabase PostgreSQL，从而只部署一个 Worker。该方式可能减少免费环境中
一台常驻服务器的需要，但受每次请求 CPU 时间、请求量、数据库查询量和运行时兼容性约束。

## 拟议决策

1. 保留 Hono 应用、标准 PostgreSQL schema 和应用自有身份/OAuth 逻辑，新增 Worker 原生 API 入口。
2. Worker 通过 Hyperdrive binding 取得 PostgreSQL 连接串；数据库凭证由 Cloudflare
   Hyperdrive 配置保存，不进入浏览器、Worker bundle、Agent 提示词或 Git。
3. Worker 每次请求创建一个短生命周期 `pg.Client`，响应生成后关闭；不在请求之间保留
   `pg.Pool`。Hyperdrive 负责到数据库的连接池和事务池兼容。
4. Web、API、MCP 与 OAuth 在同一个 `sellyond-test` Worker Origin 下运行。部署不再要求
   独立 `API_ORIGIN`。本地 Node.js 和 Proxy fallback 保留用于调试与回退验证。
5. DSH 仍通过公网 Worker 执行真实部署后 E2E；自动化闭环和租户隔离要求不得降低。
6. 该 ADR 在远程 E2E、密码哈希 CPU 和免费额度验证完成前保持 Proposed。验证失败时，
   ADR 0018 的独立 Node.js API 路径仍是正式基线。

## 安全与数据边界

- Hyperdrive 缓存关闭，避免身份、权限和写后读场景读到旧结果。
- origin 连接上限初始为 5，减少免费 Supabase 数据库连接压力。
- Worker 只能获得 Hyperdrive binding 生成的连接串，不保存用户密码、会话或业务数据。
- 登录、组织权限、MCP OAuth 和审计继续复用同一领域服务，不因运行位置改变授权边界。
- 数据库所有者密码不得写入 Wrangler 配置、Actions 日志、URL、Issue、PR 或项目记忆。

## 验证门槛

- `pnpm check:ephemeral-api` 在真实 PostgreSQL 上连续创建和释放请求级客户端。
- 部署 Worker 后 `/health`、登录、组织列表、权限拒绝、MCP OAuth 和移动端 E2E 全部通过。
- 注册、登录和会话校验不因 Workers Free 的 CPU 限制稳定失败。
- DSH 能对当前部署 SHA 完成独立测试并产生可解析结果。
- 记录请求数、数据库查询数和实际免费额度余量，不把估算当成容量结论。
- Worker 部署包能够使用 `nodejs_compat` 完成 `pg`、密码和 MCP SDK 的构建与运行。

## 影响

- 验证成功时可以省去开发/测试阶段的公网 Node.js 主机，并降低部署复杂度。
- API 与 Cloudflare Workers 运行时、Hyperdrive 和账户资源产生耦合；生产迁移和容量边界需要另行确认。
- Workers Free 的 10 ms CPU 时间是主要风险，当前 `scrypt` 登录是否满足要求必须以真实部署结果判断。
- Worker 请求级连接模型需要使用异步数据库 API；本地 Node 模式继续使用连接池。

## 后续

- 完成 Hyperdrive 创建、Worker 部署和远程 E2E。
- 测量登录 CPU、数据库查询和请求额度。
- 验证成功后将本 ADR 改为 Accepted，并新增或修订正式决策取代 ADR 0018 的部署运行条款。
