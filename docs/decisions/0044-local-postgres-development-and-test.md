# ADR 0044：200 本机 PostgreSQL 开发与测试

- 状态：Accepted
- 日期：2026-12-06
- 状态补充：Worker、Wrangler 与 Hyperdrive 本地模拟条款由 Accepted [ADR 0054](0054-local-node-postgres-only-runtime.md) 取代；本 ADR 继续约束本机 PostgreSQL 与测试数据边界。
- 关联：[ADR 0004](0004-development-test-and-production-environments.md)、[ADR 0011](0011-supabase-development-and-source-data-boundary.md)、[ADR 0015](0015-writable-sellyond-schema-in-source-project.md)、[ADR 0018](0018-postgres-only-application-owned-identity.md)、[ADR 0045](0045-local-ci-and-local-main-integration.md)

## 背景与问题

项目所有者决定 200（`127.0.0.1`）是开发/测试服务器，放弃在开发和测试路径中使用 Supabase，直接使用该服务器上的 PostgreSQL。预发与正式环境由项目所有者另行准备，本 ADR 不连接、不配置这些环境。

此前 ADR 0004、0011、0015 将 Supabase 作为开发/测试数据库；这与当前环境决定冲突，需要明确替代，避免应用、E2E 和 LAN CI 仍依赖远端 Supabase 凭证或源项目数据。

## 考虑过的选项

1. 继续使用 Supabase Free：不符合项目所有者当前决定，并使开发/测试依赖外部项目和网络。
2. 开发/测试直接使用 200 本机 PostgreSQL：数据与执行环境集中在已指定的开发测试主机，避免 Supabase 凭证和外网依赖。
3. 另行部署开发/测试数据库服务：增加当前阶段没有必要的运维组件。

## 决策

1. 200 本机 PostgreSQL 是该主机日常开发、集成测试和 E2E 的唯一数据库；连接配置使用本机忽略文件中的 `DATABASE_URL`，禁止记录或输出连接串。
2. 测试只使用合成数据，并只允许作用于专用开发/测试数据库和明确的合成成员/组织；不得连接预发或正式数据库。
3. Node API、E2E 和本机 CI 共享应用代码及测试数据库契约；本机 CI 的执行隔离由 Accepted [ADR 0046](0046-isolated-vm-for-local-ci.md) 规定，guest 仅经 QEMU `guestfwd` 访问宿主专用测试库，不经过 GitHub Secrets 或远端调度通道。数据库凭证不得写入仓库或普通日志。
4. 开发/测试流程不要求 Supabase 项目、Supabase 连接变量、Hyperdrive 资源或远程来源表诊断；应用仅使用标准 `DATABASE_URL` 连接 200 本机 PostgreSQL。ADR 0011、0015 的 Supabase 开发/测试数据路径不再适用于 200；历史决策保留作为历史记录。
5. 本 ADR 替代 ADR 0004 中“开发/测试使用 Supabase Free”的决定，以及 ADR 0011、0015 中将 Supabase 用作本项目开发/测试数据库的部分。预发与正式环境拓扑暂不由本 ADR 决定；旧的 RDS Supabase 生产方案须待项目所有者确认具体线上环境后再使用。

## 理由

- 200 已被确定为开发/测试服务器，使用其本机 PostgreSQL 可减少远程依赖，并让开发与测试共享同一环境边界。
- 不把本地开发凭证复制到 GitHub 或 VM 模板，降低凭证扩散；CI 的跨 VM 数据库通道须单独进行权限和网络审查。
- 保留标准 PostgreSQL 和应用自有身份/授权实现，不引入 Supabase 专有运行时依赖。

## 影响、迁移与待办

- `.env.local` 中只保留指向 200 本机测试库的 `DATABASE_URL`；不得把其内容复制到日志或文档。
- 移除 CI 对 `SUPABASE_PRISMA_DATABASE_URL`、`SUPABASE_DATABASE_PWD` 和 `DATABASE_SSL=require` 的依赖。
- 本机 CI VM 仅通过受控 guestfwd 访问专用测试库；连接边界和验证结果见 Accepted [ADR 0046](0046-isolated-vm-for-local-ci.md) 与 200 迁移 runbook。
- 宿主开发服务、本地 CI guest 和源库/远程环境 smoke 分别记录结果；未运行的步骤不得标记通过。源库/远程环境 smoke 不属于 200 本机 CI。
- ADR 0046 接受后，CI VM E2E 是当前本地开发测试门禁的一部分；`pnpm ci:local` 通过后仍需项目所有者在固定 main 服务人工验收。
- 预发和正式环境的数据库、备份恢复、网络和部署边界由项目所有者后续另行决策。
