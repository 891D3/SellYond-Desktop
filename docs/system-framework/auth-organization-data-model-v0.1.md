# 登录、组织与成员数据模型 v0.1（历史实现基线）

- 状态：Superseded by [ADR 0018](../decisions/0018-postgres-only-application-owned-identity.md) and [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md); retained as historical schema proposal
- 决策依据：[ADR 0003](../decisions/0003-platform-systemmanager-and-tenant-roles.md)、[ADR 0015](../decisions/0015-writable-sellyond-schema-in-source-project.md)
- DDL：[`supabase/manual/001-sellyond-core.sql`](../../supabase/manual/001-sellyond-core.sql)

> 本文的 Supabase Auth、旧 `public` schema 与 RLS 执行步骤不再适用。当前身份与会话由 SellYond Node.js 服务实现，数据库为 200 本机 PostgreSQL；当前表结构和手工 SQL 以仓库中的 PostgreSQL-only 脚本及 Accepted ADR 0018/0054 为准。下文保留当时模型设计，不得作为部署步骤。

## 职责分层

| 数据 | 存储 | 说明 |
| --- | --- | --- |
| 登录身份、密码、验证状态 | Supabase Auth | 只通过 Auth HTTPS API 使用，不直接读写 `auth` schema |
| 个人资料 | `public.user_profiles` | 登录用户 ID、邮箱副本、显示名称；邮箱由 Auth 同步 |
| 个人偏好 | `public.user_settings` | 仅本人读写，JSON 对象；不包含密码或 token |
| 组织资料 | `public.organizations` | 名称、网站、简介、平台状态和创建者 |
| 成员关系 | `public.organization_members` | 固定角色 Admin/Member、active/inactive 状态 |
| 组织基础偏好 | `public.organization_settings` | JSON 对象；不设置组织默认语言或时区 |
| 组织审计 | `public.organization_audit_events` | 成员角色/状态及组织资料变更的必要摘要，不保存密钥或原文业务数据 |
| 平台最高角色 | `public.platform_system_managers` | 受保护清单，不向普通 Auth 用户开放 |

## 关键约束

- 创建组织必须由已登录用户发起；触发器原子创建首位 Admin 成员关系和组织偏好行。
- 所有应用表启用 RLS。组织和成员查询由活跃成员/管理员策略限定；SystemManager 不满足任何租户数据策略。
- organization profile 字段权限只开放给 Admin；Member 只读查看基本资料。
- 成员角色和状态可由 Admin 调整；并发数据库触发器锁定组织计数并保证活跃 Admin 数维持 1–3。
- 成员及组织关系无物理删除 API；Auth 用户删除受外键限制，保留历史关联。
- 个人资料仅本人可修改；Admin 可在成员管理中查看本组织成员的有限身份资料。
- `organization_settings.preferences` 和 `user_settings.preferences` 目前只接收 JSON object；API 层需逐步为实际设置键建立白名单和类型校验。
- DDL 是 additive only，不对已有 Ozon 表执行 ALTER/DROP/TRUNCATE。

## 手工执行顺序

1. 审阅并手工执行 `supabase/manual/001-sellyond-core.sql`。
2. 为运行可重复的真实 E2E 夹具，手工执行 `supabase/manual/002-sellyond-e2e-fixture-grants.sql`。只授权服务端 `service_role` 访问两张 SellYond 组织表；普通应用仍使用用户 JWT 和 RLS。
3. 在 Supabase Auth 建立首个登录账号，或使用应用注册流程；确认 Auth 用户触发器成功生成 `user_profiles` 和 `user_settings`。
4. 登录后通过应用创建组织，数据库触发器应生成首位 Admin。
5. 用户确认本人 Auth UUID 后，单独执行脚本末尾说明的 SystemManager 初始化 SQL；不得把 SystemManager 加为租户成员。
6. 完成上述步骤后运行真实数据库读写 E2E，再逐步开发成员变更与个人/组织设置。

## 当前不包含

- 邀请、邀请接受、邮件发送、成员主动离开。
- 自定义角色、权限编辑器、组织停用/恢复 UI。
- 现有 Ozon 业务数据读写。
- 默认语言/时区、文件上传和 Agent/MCP 授权。
