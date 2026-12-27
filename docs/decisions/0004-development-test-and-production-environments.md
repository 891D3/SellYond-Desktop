# ADR 0004: 开发、测试与生产环境边界

- 状态：Superseded；本地开发/测试由 [ADR 0044](0044-local-postgres-development-and-test.md) 和 [ADR 0054](0054-local-node-postgres-only-runtime.md) 取代，预发/正式环境方案待定
- 日期：2026-11-20
- 关联：[ADR 0001](0001-tenant-model-and-primary-language.md)、[ADR 0003](0003-platform-systemmanager-and-tenant-roles.md)、[系统基础选型提案 v0.1](../system-framework/foundation-choices-proposal-v0.1.md)

> 本 ADR 的 Supabase/Cloudflare 开发测试方案及 RDS Supabase/轻量服务器生产目标均为历史决策，已不再是当前部署依据。开发/测试见 Accepted [ADR 0044](0044-local-postgres-development-and-test.md) 和 [ADR 0054](0054-local-node-postgres-only-runtime.md)；预发/正式环境尚无获批准的目标方案。

## 背景

项目要求个人成本可控，同时保证开发、测试和正式上线都有真实服务环境。用户已指定开发/测试阶段使用 Supabase 与 Cloudflare 免费服务；生产使用阿里云 RDS Supabase 和一台 2 vCPU / 2 GiB RAM 的轻量应用服务器。

阿里云官方将 RDS Supabase 定义为基于 RDS PostgreSQL 的托管 Supabase 服务，并提供从 Supabase Cloud 迁移的工具。本项目选择它作为生产数据服务；实际使用的 Auth、Storage、扩展、网络和迁移能力仍须在上线前逐项验证。

## 决策

1. 开发和测试阶段使用 Supabase Free 与 Cloudflare Free 服务实现、集成和验证功能；不得未经新的决策引入付费云服务。
2. Cloudflare 的具体免费产品（例如 Pages、Workers 等）须依据最终 Web/API 部署方式、兼容性和免费配额单独形成部署说明。测试应保留本地/CI 可重复执行的路径，不把 Cloudflare 账号状态作为唯一验证方式。
3. 免费 Supabase/Cloudflare 环境只使用合成或明确脱敏数据；不得存储真实用户、店铺、凭证或生产业务数据。开发、集成测试数据须隔离，可重复创建和清理。
4. 生产数据服务使用阿里云 RDS Supabase。生产应用服务器使用一台阿里云轻量应用服务器，规格为 2 vCPU、2 GiB RAM，由其承载 SellYond 应用运行时。
5. 生产轻量服务器不自建生产 PostgreSQL、完整 Supabase 或其他有状态数据服务。队列、缓存、搜索等组件按已验证需求另行决策，不默认部署。
6. 云厂商 SDK/API 仅可存在于基础设施适配层；领域模型、应用用例及权限规则须保持与 Supabase Free、Cloudflare 和阿里云产品解耦。
7. 首次正式上线前，必须完成 Supabase Free 到 RDS Supabase 的代表性迁移演练，并核对 schema、索引、RLS、数据库扩展、认证用户、文件、凭证轮换和恢复步骤。迁移工具支持不等于应用配置及行为已完全兼容。
8. 首次正式上线前，必须在目标 2 vCPU / 2 GiB 配置上验证应用启动、关键 E2E、并发与内存余量、日志/密钥配置及故障恢复。若验证不通过，停止上线并复审容量或部署方式，不降低租户隔离与 E2E 质量门槛。
9. 生产备份、保留期限、恢复点目标、恢复时间目标、域名/HTTPS、监控告警和跨境访问网络路径尚未定案，须在正式上线前形成运行手册或 ADR。

## 理由

- 免费云计划降低开发和验证阶段成本，并让应用尽早对真实托管 Postgres、认证/存储 API 及边缘运行时进行兼容性验证。
- 生产使用 RDS Supabase 与独立轻量应用服务器，数据库服务不与低内存应用主机争抢资源。
- 预先要求迁移和目标规格验证，能在正式业务数据进入系统前发现免费计划限制、供应商差异及 2 GiB 内存容量问题。

## 影响与待办

- 当前公开的 Supabase Free 配额包含每项目 500 MB 数据库、500 MB RAM、1 GB 文件存储和 5 GB 出站流量，并会在一周无活动后暂停项目；配额可能变化，实施时重新核对。
- 若使用 Cloudflare Workers Free，官方文档当前列出每天 100,000 次请求、每请求 CPU 10 ms 和 128 MB 内存等限制；CI/集成测试需按实际平台约束安排。
- 轻量服务器为单机部署；不具备应用节点高可用。正式上线前需接受该可用性边界或补充恢复/升级方案。
- 尚未决定 Cloudflare 服务如何分配给预览站点、静态资源、代理或 Worker，也未决定 RDS Supabase 所用区域和网络连接方式。
- [系统基础选型提案 v0.1](../system-framework/foundation-choices-proposal-v0.1.md) 中的框架及服务组织仍为 Proposed，只有本 ADR 明确列出的环境和预算约束为 Accepted。

## 官方资料

- [阿里云 RDS Supabase 产品说明](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/supabase/)
- [阿里云 Supabase 迁移工具](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/supabase-migration-tool)
- [阿里云轻量应用服务器实例规格](https://help.aliyun.com/zh/simple-application-server/product-overview/instance-families/)
- [Supabase 定价与 Free 配额](https://supabase.com/pricing)
- [Cloudflare Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)
- [Cloudflare Pages 限制](https://developers.cloudflare.com/pages/platform/limits/)
