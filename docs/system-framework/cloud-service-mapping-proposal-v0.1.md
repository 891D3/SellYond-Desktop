# Cloudflare 与 Supabase 服务映射提案 v0.1（已废弃的历史提案）

- 状态：Superseded by Accepted [ADR 0044](../decisions/0044-local-postgres-development-and-test.md) and [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md); retained as historical proposal
- 日期：2026-11-20
- 范围：将已确定的免费开发/测试服务和阿里云生产环境映射到应用部署边界；不构成技术栈 Accepted ADR

> 本提案的 Cloudflare、Supabase 开发/测试服务映射和阿里云/RDS Supabase 生产假设均不再是当前决策。200 当前使用本机 Node.js、Vite 和 PostgreSQL；预发/正式部署方案尚未确定。下文内容仅用于追溯选型，不得作为资源配置或发布步骤。

## 1. 建议的服务映射

| 环境 | Web | API / MCP | PostgreSQL / 文件 | 用途 |
| --- | --- | --- | --- | --- |
| 本地开发 | Vite dev server | Hono 本地开发服务器 | Supabase Free 开发项目 | 日常开发、快速调试；使用合成数据 |
| Cloudflare 集成测试/预览 | Cloudflare Workers Static Assets 托管 Vite 构建产物 | Cloudflare Workers 运行 Hono 与 MCP endpoint，通过 Hyperdrive 访问 Supabase Free 测试项目 | Supabase Free 测试项目 | 真实 Cloudflare 免费环境上的集成与浏览器 E2E |
| 生产 | 轻量服务器上的 Caddy 提供静态 Web 资源 | 同一代码库的 Hono Node.js 进程提供 API / MCP | 阿里云 RDS Supabase；需要文件时使用其 Storage/OSS 集成 | 生产租户数据和服务 |

Cloudflare 的 Workers 官方指南提供 Hono + React SPA + Vite 的组合路径，Hono 可部署到 Workers，也可运行在 Node.js。建议用同一 Hono 路由与应用用例分别接入 Workers 和 Node.js adapter，并用 E2E 覆盖两个运行时。

## 2. Web 框架建议调整

当前系统是登录后的管理端，主要内容是菜单、表格、配置表单和成员管理，不依赖搜索引擎页面。基于该范围，建议把[系统基础选型提案 v0.1](foundation-choices-proposal-v0.1.md)中的 Web 建议从 Next.js 调整为 **React + Vite 单页管理端**：

- Cloudflare Workers Static Assets 可以托管静态 UI，不需要把 SSR 框架绑到边缘运行时。
- 阿里云生产服务器用 Caddy 提供同一份构建产物，减少 2 GiB 服务器常驻进程和内存占用。
- 当前 Cloudflare 官方 Next.js Workers 路径推荐 beta 阶段的 vinext；在系统没有 SSR 需求时，采用纯静态 UI 可降低 beta 运行时与生产 Node.js 部署间的差异。
- 如果后续出现公开 SEO 页面、服务端渲染等明确需求，再重新评估 Next.js 并记录 ADR。

## 3. Supabase 与数据库连接

- Supabase Free 开发项目用于基础 schema、迁移脚本开发和功能调试；测试项目单独存放自动化 E2E 数据。两者都不得包含真实客户、店铺或业务凭证。
- API 由 Hono 服务端访问 PostgreSQL。Cloudflare Workers 环境通过 Hyperdrive 使用 PostgreSQL 驱动；Cloudflare 的 Supabase 配置指南要求使用 Supabase 直接连接串，由 Hyperdrive 承担连接池化。该连接方案需在建立项目时验证免费计划下的 IPv6/网络可达性和数据库角色权限。
- 生产 Hono Node.js 进程通过 RDS Supabase 提供的连接端点访问同一应用数据库接口。数据库 schema、迁移、应用仓储不得依赖 Hyperdrive 专有行为。
- Supabase Auth 和 Storage 暂列为候选能力。首版实现前验证 Supabase Free 与阿里云 RDS Supabase 两端的账号身份、回调域名、令牌验证、文件上传/下载、凭证轮换及迁移行为；通过后再决定是否使用对应能力。组织成员关系、角色和授权仍由 SellYond 应用控制。
- Worker 不持有 `service_role` 级别的全库凭证。Cloudflare Hyperdrive 使用专用最小权限数据库角色；迁移使用单独的受控凭证，不进入浏览器代码、普通 Worker 配置日志或测试报告。

## 4. 测试矩阵

1. 单元/应用服务测试：本地运行，检查角色规则、租户上下文、Admin 1–3 人约束和组织停用边界。
2. Node API E2E：启动 Hono Node.js adapter 与本地/隔离测试应用，验证生产运行时路径、授权、数据库写入和审计。
3. Cloudflare 集成 E2E：部署 Worker 预览版本，对接 Supabase Free 测试项目，以 Playwright 从实际 Web/API/MCP 入口验证关键用户流程。
4. 所有测试数据使用专用测试组织和合成用户；清理使用 `run_id` 或同等隔离键，只清理本轮建立的数据。
5. Cloudflare Free 配额不足时，说明受限场景与补测步骤；不得降低 E2E 质量门槛。Cloudflare Workers Free 当前 Hyperdrive 数据库查询上限为每天 100,000 条，Workers 单请求 CPU 上限当前为 10 ms；运行前重新核对。

## 5. 阿里云生产网络与主机

- 轻量服务器与 RDS Supabase 建议选择相同阿里云账号和地域，并在创建 RDS Supabase 时选择适配的 VPC/交换机。
- 轻量应用服务器默认不与 RDS 等其他 VPC 产品内网互通。阿里云支持同账号、同地域设置轻量服务器 VPC 内网互通；实施时仍须验证 RDS Supabase 项目 VPC、内网端点、IP 白名单和 TLS 实际可达性。
- 若项目条件不允许内网互通，临时网络方案只能通过明确的公网端点、固定来源 IP 白名单、TLS 和强凭证实现；不开放数据库到任意来源。
- 应用服务器仅运行 Caddy、Hono Node.js API/MCP 及必要的系统服务，不运行 PostgreSQL、Redis、构建任务或完整 Supabase。静态构建在本地/CI 完成后发布，减少 2 GiB 运行内存压力。
- 单台应用服务器不提供应用节点高可用；上线前需要完成备份恢复、故障重启和容量验证。

## 6. 成本与限制提示

- Supabase Free 有数据库、内存、存储、出站和空闲暂停限制；适合开发/测试，不承载生产数据。按当前公开说明，项目一周无活动会暂停。
- Cloudflare Workers Free 当前含每日请求、CPU、内存、出站连接与 Hyperdrive 查询配额。浏览器 E2E 若对每条操作发出多个 SQL 查询，必须观察 Hyperdrive 配额并控制并发。
- 阿里云 RDS Supabase 模块本身免费，但其下的 RDS PostgreSQL 实例按规格和存储收费；预算应按数据库实例另行核算。阿里云文档当前还说明，Supabase 控制台 Logs & Analytics 在低于 4 核的 RDS PostgreSQL 规格上不可用，需准备应用侧日志与监控方案。
- Cloudflare 与阿里云产品配额、区域、网络连通规则和价格均可能变化。实施/上线前复核官方信息并记录核对日期。

## 7. 尚未定案

- 是否接受 React + Vite 替代 Next.js，及 Worker/Node 双 adapter 的服务边界。
- Supabase Auth、Supabase Storage 是否同时用于生产 RDS Supabase。
- Cloudflare Preview 与测试项目的 Git/部署流水线、密钥存储方式和测试并发控制。
- 阿里云地域、RDS PostgreSQL 规格、VPC/交换机、内网互通和备份保留策略。
- Node.js 进程管理方式、Caddy 配置和 2 GiB 内存预算。

## 官方资料

- [Cloudflare Hono + React SPA + Vite 指南](https://developers.cloudflare.com/workers/framework-guides/web-apps/more-web-frameworks/hono/)
- [Cloudflare Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/)
- [Cloudflare Hyperdrive 概览](https://developers.cloudflare.com/hyperdrive/)
- [Hyperdrive Free 计划限额](https://developers.cloudflare.com/hyperdrive/platform/pricing/)
- [Cloudflare Hyperdrive 连接 Supabase](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/supabase/)
- [Supabase 数据库连接方式](https://supabase.com/docs/guides/database/connecting-to-postgres)
- [Supabase Free 定价与限制](https://supabase.com/pricing)
- [阿里云 RDS Supabase 产品与网络说明](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/supabase/)
- [阿里云轻量应用服务器内网互通](https://help.aliyun.com/zh/simple-application-server/user-guide/manage-service-interconnection)
- [Cloudflare Next.js Workers 部署指南](https://developers.cloudflare.com/workers/framework-guides/web-apps/nextjs/)
