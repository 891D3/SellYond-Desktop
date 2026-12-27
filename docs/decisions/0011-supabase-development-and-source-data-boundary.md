# ADR 0011：Supabase 开发测试库与业务数据来源边界

- 状态：Superseded by [ADR 0054](0054-local-node-postgres-only-runtime.md); retained as historical data-boundary decision
- 日期：2026-11-20
- 现行开发/测试运行环境改为 200 本机 PostgreSQL + Node.js，见 [ADR 0044](0044-local-postgres-development-and-test.md) 与 [ADR 0054](0054-local-node-postgres-only-runtime.md)。本文件中的 Supabase 项目及数据用途只描述当时决策，不得作为当前服务入口或凭证配置依据。
- 当前 MVP 项目用途已由 [ADR 0014](0014-use-source-project-as-readonly-dev-test-data.md) 调整：来源库直接作为只读开发/测试数据源，专用目标库暂不使用。本 ADR 保留为此前决策记录。
- 数据完整复制范围由后续 [ADR 0012](0012-full-supabase-data-copy-for-testing.md) 明确。
- 背景确认：用户将为 SellYond 新建专用 Supabase 开发/测试项目；另有一个 Supabase 项目保存部分业务数据，后续需要从中提取样本供测试。
- 目标项目：[nrsbnrskigijmzreokhh](https://example.invalid)
- 来源项目：[epduqdgwnukykkxbxryh](https://example.invalid)

## 决策

1. SellYond 专用 Supabase 项目是应用开发、自动化测试和 MVP 验证的目标数据库。
2. 另一个 Supabase 项目是业务样本来源。SellYond 的 Web/API/MCP 运行时不直接连接该来源项目。
3. 用户明确要求将来源项目的所有表和数据原样带入测试环境，包括 auth/storage 等托管 schema 中的数据表及凭证/token 记录；数据迁移来源连接采用只读权限，导入目标为 SellYond 开发/测试项目。
4. 迁移前盘点所有 schema、表、行数、存储对象和目标冲突；保留所有可迁移表数据原值，不做脱敏。PostgreSQL 系统目录、平台项目级 API/service keys 等非数据库表对象不属于表数据转储；迁移兼容性限制需逐项报告。
5. 数据导入须可重复且幂等，记录来源项目标识、导入时间、字段映射、转换规则、记录范围和结果摘要；不记录密码、token 或原始敏感数据。
6. 禁止对来源库执行写入、DDL、删除或迁移；禁止把来源项目连接凭证放入浏览器、应用运行环境或仓库。

## 影响

- 两个 Supabase 项目用途分离：一个承载应用测试，一个只作为受控数据来源。
- MVP 的目标库连接和源数据抽取可分别配置/撤销；源数据抽取权限与应用运行凭证互相隔离。
- 用户已批准复制来源项目所有表和数据；实际迁移前仍须只读盘点目标兼容性，并避免覆盖目标项目已存在的对象。
- 来源认证记录、密码哈希、session/refresh token 等按用户要求原样迁入隔离测试环境；迁移过程与副本访问需限制在项目授权人员范围内，完成后清理本地产生的转储文件。

## 后续

- 执行前按[技术验证 MVP 计划](../system-framework/mvp-technical-validation-plan-v0.1.md)确认项目、权限、字段白名单和去标识化方式。
