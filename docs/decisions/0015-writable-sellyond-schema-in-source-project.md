# ADR 0015：在来源 Supabase 项目中建立可写的 SellYond 应用表

- 状态：Superseded by [ADR 0054](0054-local-node-postgres-only-runtime.md); retained as historical schema-boundary decision
- 日期：2026-11-20
- 来源 Supabase 项目和其中的开发测试流程已退出当前运行路径；现行开发/测试数据库为 200 本机 PostgreSQL，详见 [ADR 0044](0044-local-postgres-development-and-test.md) 与 [ADR 0054](0054-local-node-postgres-only-runtime.md)。本文件中的来源项目标识和历史权限边界不构成当前访问授权。
- supersedes/clarifies：[ADR 0014](0014-use-source-project-as-readonly-dev-test-data.md) 中“来源项目只读”的全局限制。来源原有业务表保持只读。
- 实施修订：[ADR 0018](0018-postgres-only-application-owned-identity.md) 停止使用 Supabase Auth、PostgREST 与 RLS 作为应用身份和租户授权路径；数据边界继续有效，应用自有表迁入独立 `sellyond` schema。
- 当前 Supabase 项目：`epduqdgwnukykkxbxryh`
- 暂不使用的专用目标项目：`nrsbnrskigijmzreokhh`

## 背景

用户明确决定将现有来源 Supabase 项目作为 SellYond 可写开发库；既有 Ozon 等业务数据会留待后续功能使用。用户要求 Agent 准备建表脚本，由用户在 Supabase 侧手工执行；Agent 负责后续 HTTPS API 数据读写。

## 决策

1. 本轮使用来源项目的 HTTPS 项目 URL。用户手工执行并审阅新表建表脚本；Agent 不通过 API、SQL 连接或其他入口执行 DDL。
2. 数据写入仅限 `user_profiles`、`user_settings`、`organizations`、`organization_members`、`organization_settings`、`organization_audit_events`、`platform_system_managers` 等经用户手工创建的 SellYond 自有表。
3. 来源项目现有业务表（当前可见 `datasets`、`ozon_categories`、`ozon_category_stats`、`ozon_items`）保持只读；本轮不得修改、重命名、删除、迁移、脱敏或清理其中数据。
4. 不直接写入 Supabase `auth` 或 `storage` 托管 schema。用户身份通过 Supabase Auth HTTPS API 管理；个人与组织应用资料写入 SellYond 自有 public 表。
5. 所有租户 API 使用已验证的 Supabase 用户 access token 作为 PostgREST Authorization 身份，并由 RLS 与服务端权限检查共同约束。高权限 `SUPABASE_SERVICE_ROLE_KEY` 只留在服务端，用作受控 Auth 管理操作/项目 API key；不得把它当作用户身份或暴露给浏览器。
6. 用户创建第一个组织时，通过数据库触发器在同一事务内成为首位 Admin。组织始终保持 1–3 名活跃 Admin；数据库触发器加事务锁防止并发越界。
7. SystemManager 角色独立存放，不获得组织成员关系或租户业务数据访问。平台角色表不向 `anon`/`authenticated` 授权；后续由用户手工设置本人账号的 SystemManager 记录。
8. 当前成员功能先实现列表、角色调整和停用；成员邀请和主动离开暂缓。组织、成员关系和审计信息不提供物理删除操作。
9. MVP 身份实现暂用 Supabase Auth 邮箱和密码验证；这不等同于生产身份供应商最终决策。会话由服务端 HttpOnly cookie 管理，浏览器不持有 refresh token。

## 影响

- 新表 DDL 与 RLS 位于 [`supabase/manual/001-sellyond-core.sql`](../../supabase/manual/001-sellyond-core.sql)，必须由用户手工应用后才能运行数据库读写 E2E。
- 在脚本执行前，应用可完成静态检查和界面开发，但不能把数据库连接/持久化链路标为验收完成。
- 已有 Ozon 表将来可以按明确业务授权通过只读查询接入；不进入本轮组织权限数据模型，也不因使用 service-role key 而绕过既有数据访问边界。

## 依据

- [Supabase Auth sign in](https://supabase.com/docs/reference/javascript/auth-signinwithpassword)
- [Supabase Row Level Security](https://supabase.com/docs/guides/database/postgres/row-level-security)
- [Supabase API keys](https://supabase.com/docs/guides/getting-started/api-keys)
