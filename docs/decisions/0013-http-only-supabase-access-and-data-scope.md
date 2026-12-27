# ADR 0013：Supabase HTTPS-only 访问与全量复制边界

- 状态：Superseded by [ADR 0054](0054-local-node-postgres-only-runtime.md); retained as historical access record
- 日期：2026-11-20
- Supabase HTTPS API 已退出当前运行路径；本 ADR 的访问与盘点规则只适用于当时的历史验证，不得作为当前开发/测试依赖。现行方案见 [ADR 0044](0044-local-postgres-development-and-test.md) 与 [ADR 0054](0054-local-node-postgres-only-runtime.md)。
- 当前数据源使用方式由后续 [ADR 0014](0014-use-source-project-as-readonly-dev-test-data.md) 调整为直接只读使用来源项目；本 ADR 对 HTTPS API 能力与盘点结果的说明继续有效。
- 补充：[ADR 0004](0004-development-test-and-production-environments.md) 的测试数据约束，以及 [ADR 0012](0012-full-supabase-data-copy-for-testing.md) 的复制实施边界。
- 来源项目：`epduqdgwnukykkxbxryh`
- 目标项目：`nrsbnrskigijmzreokhh`

## 背景

用户明确要求将来源项目的所有表和数据原样复制到专用测试项目，范围包括 Auth/Storage 托管表和 token；同时确认当前互联网访问只能通过两个项目的 HTTPS URL，不能使用 PostgreSQL 直连地址。

这与 ADR 0004 对免费开发/测试环境“只使用合成或明确脱敏数据”的通用规则冲突。HTTP 项目 API 还存在 schema 暴露范围，不能假设它等价于 PostgreSQL 全库访问。

## 决策

1. 按用户对这两个指定项目的明确要求，允许将该来源快照未经脱敏复制到该专用开发/测试目标；此例外仅适用于 ADR 0011/0012 指定的数据集，不改变其他开发测试数据规则。
2. 来源/目标访问仅使用各自 `https://example.invalid` 的 REST、Auth、Storage HTTPS API。禁止尝试 PostgreSQL URI、其它网络入口或通过任意 SQL/RPC 执行 DDL。盘点阶段仅使用 GET/HEAD 或只读列表接口。
3. `service_role`/secret key 只保存在本机忽略的 `.env.local`；请求不得输出密钥或完整响应中的用户记录。导出文件保存在被忽略的本地 `data-import/`，使用受限文件权限。
4. HTTP Data API 只覆盖项目已暴露且当前 key 有权访问的 schema/table。此 API 边界不等于 PostgreSQL 全库；未暴露的 managed schema 不能视作空库，也不能通过猜测路由或任意 RPC 绕过。
5. 当前 HTTPS 盘点结果：来源公开 Data API 暴露 `public` 中 4 张表，共 5,023 行；目标公开 Data API 暴露 0 张表。两端 Auth Admin 用户列表均返回 0 个用户；Auth schema 本身未暴露。两端 Storage 均返回 0 个 bucket/对象。来源/目标可见表、Storage 名称和 Auth 用户 ID 均无冲突。
6. 当前不执行目标写入。目标没有公开表路由，尚无可用方式通过项目 REST URL 创建表。Auth schema/session/refresh-token 原始数据也无法通过 Data API 读取/写回。完整复刻要等到有受支持的 schema 应用/恢复通道；不得把公开 REST 可见表的部分复制说成全量完成。
7. 继续方案应优先选择 Supabase 支持的数据库备份/恢复或迁移能力，并先验证其能否写入已存在的目标项目。Supabase 官方项目 clone 会创建新项目、要求付费计划与源端物理备份，且不复制 Storage；不视作当前免费 HTTPS-only 约束下的现成方案。

## 影响

- “全量原样复制”仍是用户要求的目标；当前技术路径只能盘点并读取可见 REST 数据，不能完成 Auth/Storage 数据库表、session/token 或目标 schema 恢复。
- `SUPABASE_SOURCE_DATABASE_URL` / `SUPABASE_TARGET_DATABASE_URL` 不属于当前 HTTPS-only 运行路径；当前盘点脚本不读取它们。
- 若用户之后允许额外的受支持恢复入口，需先比较其实际网络权限、收费要求、目标覆盖风险及 Auth/Storage 支持，再更新本 ADR 和迁移计划。

## 依据

- [Supabase Data REST API](https://supabase.com/docs/guides/api)：PostgREST 暴露由数据库 schema 生成的 API。
- [Supabase 用户管理](https://supabase.com/docs/guides/auth/managing-user-data)：Auth schema 不暴露于自动生成 API。
- [Supabase 项目克隆](https://supabase.com/docs/guides/platform/clone-project)：克隆创建新项目，并要求付费计划和源项目物理备份；Storage 对象不随克隆复制。
