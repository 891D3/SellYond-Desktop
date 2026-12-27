# 登录与组织管理 API v0.1

- 状态：Superseded by Accepted [ADR 0018](../decisions/0018-postgres-only-application-owned-identity.md) and [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md); retained as historical API design
- 日期：2026-11-20
- 数据模型：[认证与组织数据模型 v0.1](auth-organization-data-model-v0.1.md)
- Supabase/RLS 边界：[ADR 0015](../decisions/0015-writable-sellyond-schema-in-source-project.md)

> 本文的 Supabase Auth、JWT/RLS 和旧服务端实现描述均为历史设计，不代表当前 API 行为或配置方式。当前身份、会话与组织授权由 SellYond 应用服务实现，运行于 200 本机 Node.js API 和 PostgreSQL；请以 Accepted ADR 0018/0054 与当前代码为准。

## 会话与认证

Web 通过同源 Hono API 登录和注册。Supabase Auth access/refresh tokens 仅由 HttpOnly、SameSite=Lax Cookie 保存；客户端不读取 token。写请求校验 Origin。服务端 Supabase key 只作为项目 API key，登录后的用户 access token 单独放在 `Authorization`，使 PostgreSQL 请求按当前用户执行 RLS。密钥不能进入浏览器 bundle 或 API 响应。

| Method | Path | 用途 |
|---|---|---|
| POST | `/api/auth/sign-up` | 建立邮箱密码账户；服从 Supabase 邮箱确认设置 |
| POST | `/api/auth/sign-in` | 登录并设置 HttpOnly 会话 Cookie |
| GET | `/api/auth/session` | 恢复/刷新会话状态 |
| POST | `/api/auth/sign-out` | 注销并清除当前客户端 Cookie |
| GET/PATCH | `/api/me` | 读取个人资料/偏好，修改显示名称和偏好 |

## 组织与成员

| Method | Path | 规则 |
|---|---|---|
| GET/POST | `/api/organizations` | 只列出当前用户活跃成员关系；创建时身份取自 Auth session |
| GET/PATCH | `/api/organizations/:organizationId` | 活跃成员可读；只有 Admin 可修改名称、官网和说明 |
| GET | `/api/organizations/:organizationId/members` | 仅 Admin 可见全部成员和有限个人资料 |
| PATCH | `/api/organizations/:organizationId/members/:memberId` | Admin 调整 Admin/Member 角色或 active/inactive 状态，不提供物理删除 |
| GET | `/api/organizations/:organizationId/activity` | Admin 读取最近的组织资料和成员审计事件 |
| GET | `/api/organizations/:organizationId/workbench-setup` | Admin 读取组织级首次设置进度 |
| PATCH | `/api/organizations/:organizationId/workbench-setup` | Admin 标记已查看的设置步骤；所有步骤完成后切换到工作台指标 |

工作台设置进度存放在 `organization_settings.preferences.workbenchSetup`，包含 `visitedSteps` 与 `completed`，不使用浏览器本地存储。步骤 ID 固定为 `organization`、`business`、`members`、`roles`、`products`。只有具有 `organization.profile_edit` 能力的 Admin 可以读取或更新；无权成员和未加入组织的用户均收到 403。每次更新写入组织审计事件，不需新增数据库表。

服务器从 Supabase Auth 验证用户身份，不信任请求传入的 `user_id` 或 `created_by`。组织 ID 只作为查询条件，PostgreSQL RLS 决定行是否可见/可改。活跃 Admin 1–3 人约束由数据库触发器在并发写入时强制执行。

## 本地真实 E2E

`pnpm test:e2e` 会从被忽略的 `.env.local` 读取服务端配置；Playwright `global-setup.ts` 通过 Supabase Auth Admin API 创建或重置固定的合成 E2E 账户，并只在 SellYond 表中维护一个固定测试组织、一个测试成员和一个隔离组织。账号状态文件写入被忽略的 `test-results/supabase-e2e-state.json`，文件权限为仅当前用户可读写。

测试不会清理或删除 Auth 用户、组织、成员、审计历史；重复运行复用同一组专用账号/组织。它不访问现有 Ozon 表的行数据。测试夹具如需初始化组织/成员，须先手工执行 [002 E2E fixture 授权脚本](../../supabase/manual/002-sellyond-e2e-fixture-grants.sql)。常规应用 CRUD 仍通过用户 JWT 和 RLS 验证。
