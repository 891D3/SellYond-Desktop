# ADR 0014：直接使用来源 Supabase 作为只读开发/测试数据源

- 状态：Superseded by [ADR 0054](0054-local-node-postgres-only-runtime.md); retained as historical source-data decision
- 日期：2026-11-20
- 来源 Supabase 项目不再是开发/测试数据源；当前只使用 200 本机 PostgreSQL 和合成/脱敏数据。下文项目引用记录历史边界，不授权当前读取。现行方案见 [ADR 0044](0044-local-postgres-development-and-test.md) 与 [ADR 0054](0054-local-node-postgres-only-runtime.md)。
- 当前数据写入边界由后续 [ADR 0015](0015-writable-sellyond-schema-in-source-project.md) 修改：来源项目仍作为开发库，但允许访问新建且明确列出的 SellYond 自有表；既有业务表仍不写入。
- supersedes/clarifies：对当前 MVP，替代 [ADR 0011](0011-supabase-development-and-source-data-boundary.md) 中“专用项目为开发/测试库、来源项目只作迁移来源”的用途划分，以及 [ADR 0012](0012-full-supabase-data-copy-for-testing.md) 中复制到目标项目的当前执行意图。ADR 0013 的 HTTPS-only 技术边界继续有效。
- 来源/当前开发测试数据源：`epduqdgwnukykkxbxryh`
- 暂不使用的专用目标项目：`nrsbnrskigijmzreokhh`

## 背景

用户决定直接将原数据源项目用于 SellYond 开发/测试，并要求互联网访问仅通过项目 HTTPS URL。首次只读盘点发现来源 Data API 暴露 4 张 `public` 表，共 5,023 行；按用户更新的本机配置再次盘点时，4 张表共 5,038 行（类别/统计表的行数有变化）。Auth schema 未暴露，Storage API 未发现 bucket/object。两次盘点均未读取业务行内容，也未写入项目；最新报告为本机忽略文件 `data-import/inventory/http-inventory-20261120T091707.650Z.json`。

## 决策

1. 当前 MVP 将来源项目 `epduqdgwnukykkxbxryh` 直接作为开发/测试数据源；专用目标项目 `nrsbnrskigijmzreokhh` 暂不参与本轮验证，不对其执行操作。
2. 访问只通过来源项目的 HTTPS REST、Auth、Storage API。当前 MVP 对来源项目保持只读：仅允许所需的 GET、HEAD 和只读列表/查询操作；禁止对来源表、Auth、Storage 执行写入、DDL、删除、导入或清理。
3. 服务凭证只留在本机忽略的 `.env.local`，仅由可信服务端/本地脚本读取；绝不进入浏览器 bundle、仓库、日志、聊天或普通业务响应。不能为了开发便利向前端暴露高权限 key。
4. “直接使用原数据源”不等于通过 Data API 获得了 PostgreSQL 全库能力。当前可用范围以项目已暴露且凭证可访问的 API 为准。Auth 托管 schema、session/refresh-token 原始表不可通过当前 Data API 查询；Storage 当前 API 盘点为空。不得将这些限制误报成全库已空或全库可用。
5. 任何需要写入持久化数据的开发/测试功能，在当前只读边界下保持未接入/未完成；不得把读请求伪装成持久化测试，也不得把测试写入落入原有业务表。若后续确需在此项目验证写入，须先通过新 ADR 明确隔离 schema/表或测试租户、数据保留与清理边界，并获得 Supabase 支持的操作路径。
6. ADR 0011/0012 对用户要求的原始数据范围作为历史背景保留；当前不执行复制，因此不存在向专用目标项目导入数据的操作。

## 影响

- MVP 可直接对当前 REST 暴露的来源业务表做服务端只读连通性和数据读取验证，但不能验证数据库写入、schema 迁移、Auth 原始表恢复或 Storage 文件导入。
- 当前可见数据边界及盘点证据见 [ADR 0013](0013-http-only-supabase-access-and-data-scope.md) 与本机忽略的 inventory 报告；不在项目记忆中保存业务记录原文或凭证。
- 其他开发/测试环境仍遵循 ADR 0004 的合成或脱敏数据要求。本 ADR 是针对该来源项目的明确范围决策，不扩大到其他项目。

## 依据

- [Supabase Data REST API](https://supabase.com/docs/guides/api)：REST API 由数据库中已暴露的 schema 生成，访问范围受配置和权限控制。
- [Supabase Auth 用户管理](https://supabase.com/docs/guides/auth/managing-user-data)：Auth schema 不通过自动生成 Data API 暴露。
