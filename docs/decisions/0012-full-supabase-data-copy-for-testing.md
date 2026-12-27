# ADR 0012：来源 Supabase 全量数据复制到测试项目

- 状态：Superseded by [ADR 0054](0054-local-node-postgres-only-runtime.md); retained as historical migration proposal
- 日期：2026-11-20
- 当前开发/测试不使用 Supabase 项目，也不执行本文的数据复制计划；200 使用本机 PostgreSQL 与合成数据。见 [ADR 0044](0044-local-postgres-development-and-test.md) 和 [ADR 0054](0054-local-node-postgres-only-runtime.md)。
- 当前 MVP 暂停执行复制并改为直接只读使用来源项目，见 [ADR 0014](0014-use-source-project-as-readonly-dev-test-data.md)。本 ADR 保留全量复制这一历史用户要求，不代表当前正在复制。
- supersedes/clarifies：补充 [ADR 0011](0011-supabase-development-and-source-data-boundary.md) 的数据范围
- 实施访问边界补充见 [ADR 0013](0013-http-only-supabase-access-and-data-scope.md)
- 来源项目：`epduqdgwnukykkxbxryh`
- 目标项目：`nrsbnrskigijmzreokhh`

## 背景

用户明确要求把来源 Supabase 项目的所有表和数据原样取回，用于 SellYond 后续开发与业务测试；并确认 auth/storage schema 中的表记录、认证凭证和 token 也在范围内。

## 决策

1. 迁移范围覆盖来源项目中全部可迁移 schema、table definitions 和 table rows，包括 Supabase `auth`、`storage` 等托管 schema；保留源字段值，不脱敏。
2. Supabase Storage bucket/object 内容也纳入核对和复制范围，不能只复制 `storage` 元数据表。
3. PostgreSQL system catalogs、项目级 API/service-role keys、Auth signing secret、回调设置等项目控制面配置不属于数据库 table dump；不能伪称已随表复制。导入报告列出这些未迁移对象和依赖目标端配置的凭证/会话限制。
4. 来源项目只使用只读数据库连接；Storage 源访问只执行读取。目标仅写入专用开发/测试项目。不得对来源项目执行 DDL、写入、删除或迁移。
5. 先只读盘点来源 schema/表/行数和 Storage bucket/object 清单，再盘点目标冲突。导入前形成可审阅迁移清单；不能静默覆盖目标项目已有对象。
6. 迁移执行后核对 schema、表、行数、Storage 清单和关键数据摘要；转储/临时文件完成后安全删除。日志不得写入行内容、密码、token、service-role key 或数据库连接串。
7. 来源/目标数据库连接凭证、Storage 凭证和应用运行凭证分别配置在本地忽略的 `.env.local` 或专用 secret store；不得放进聊天、仓库、浏览器端或普通日志。

## 后续

- 按[技术验证 MVP 计划](../system-framework/mvp-technical-validation-plan-v0.1.md)执行只读盘点、兼容性评估和复制验证。
- 若 Supabase 托管 schema 无法被目标项目安全恢复，停止该 schema 的写入，记录阻塞对象与差异，不用绕过托管限制的方式强行写库。
