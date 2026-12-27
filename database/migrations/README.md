# PostgreSQL schema migrations

ADR 0054 后的新 PostgreSQL schema 迁移统一放在此通用目录，文件使用连续零填充编号。现有序列为：

- `015-ozon-online-product-metrics.sql`
- `016-ozon-orders.sql`
- `017-ozon-order-estimated-delivery.sql`
- `018-procurement-orders.sql`
- `020-ozon-shipped-status-backfill.sql`
- `021-procurement-sku-mapping.sql`
- `022-procurement-source-receipt-return-snapshot.sql`
- `023-procurement-supplier-link.sql`
- `024-ozon-label-print-audit.sql`
- `025-registration-security-invites.sql`
- `026-ozon-order-auto-sync.sql`
- `027-invite-code-ciphertext.sql`
- `028-procurement-partial-refund-state.sql`
- `029-ozon-keyword-visibility.sql`

历史 `supabase/manual/` 文件用于现有数据库 schema 初始化/历史变更，不表示当前使用 Supabase。

## 执行边界

- 唯一批准的执行目标是 200 本机 loopback `127.0.0.1:5432/sellyond_dev_test`，其中仅有合成开发/测试数据。
- 每份 SQL 先由项目所有者审阅，再由 owner 手工应用到这个**既有数据库**。不得创建数据库；Agent 不连接数据库或执行迁移。
- 预发/生产目标尚未决定，禁止把这些迁移应用到其他数据库。
- CI、Playwright、E2E、`pnpm ci:local` 均不自动应用 SQL。`scripts/local-ci.mjs` 只验证已配置数据库目标，然后运行测试、类型检查、lint、构建和 E2E。
- `020-ozon-shipped-status-backfill.sql` 随功能分支提交但本轮不应用；订单服务会在迁移前按原始状态投影已发运档位。经项目所有者审阅后，部署收口时由运维按数据库授权执行。
- `021-procurement-sku-mapping.sql` 随采购 Phase 1 Batch 3 提交但不应用。该前向迁移增加采购行关联状态、租户作用域映射记忆及确认幂等记录；包含事务、可重复检查、RLS 与 REVOKE，不触碰 `supplier_offers`、采购价格快照或业务数据。应用前需由项目所有者审阅，并先确认基础表及 019 用途约束已存在。
- `022-procurement-source-receipt-return-snapshot.sql` 仅作为待审阅草案提交且本轮不应用。它为采购行增加可空的来源收货/退货快照字段，不回填历史、不写入 `received_good_qty`；已检查的真实 1688 导出只有订单状态列，没有独立收货/退货字段，字段映射仍待新增样本确认。
- `023-procurement-supplier-link.sql` 仅作为待审阅草案提交且本轮不应用。它为采购订单增加可空 `supplier_id`、组织范围复合外键 `ON DELETE RESTRICT` 与部分索引，不回填历史订单；应用前采购导入仍按 schema 检测跳过关联写入，新建并关联供应商需要该迁移已应用。
- `024-ozon-label-print-audit.sql` 仅作为待审阅草案提交且本轮不应用。它新建 Ozon 标签打印最小审计表，仅保存组织、店铺、操作者、货件号、批次、结果、错误类别和时间，不保存 PDF、文件 URL 或买家字段。
- `025-registration-security-invites.sql` 随注册安全功能提交但不应用。它增加邀请码、邮箱验证码、平台设置/审计、验证码挑战与持久化限流表，并扩展用户注册状态及审核字段；新表启用 RLS 并撤销 `PUBLIC`、`anon`、`authenticated` 的直接访问，服务端应用 owner 仍按 PostgreSQL owner 规则访问。项目所有者审阅后由运维仅应用到既有合成 `sellyond_dev_test` 数据库；本任务不连接数据库或执行迁移。
- `026-ozon-order-auto-sync.sql` 随系统级 Ozon 自动同步功能提交但不应用。它增加平台总开关/频率键、租户范围调度状态及自动 run 来源/租约字段，新增调度表启用 RLS 并撤销 `PUBLIC`、`anon`、`authenticated` 的直接访问。项目所有者审阅后由运维按授权对既有测试库手工应用；Agent 不连接数据库或执行迁移。
- `027-invite-code-ciphertext.sql` 随邀请码可恢复展示功能提交但不应用。它幂等地为 `sellyond.invite_codes` 增加可空 `code_ciphertext bytea`，不回填历史邀请码、不更改 `code_hash` 校验、RLS 或表权限。项目所有者审阅后由运维按授权对既有测试库手工应用；Agent 不连接数据库或执行迁移。
- `028-procurement-partial-refund-state.sql` 随 1688 疑似部分退款与来源缺失标记功能提交但不应用。只增加采购订单和订单行字段，并以 `procurement_import_jobs(id, organization_id)` 复合键限制来源缺失任务引用；不回填、删除或改写已有数据。项目所有者审阅后由运维按授权手工应用；Agent 不连接数据库或执行迁移。
- `029-ozon-keyword-visibility.sql` 为 Ozon 搜索可见性 M1 新建九张租户/店铺范围业务表、collector token 表及两个 latest snapshot view；事实快照与改版事件 append-only，已人工确认的译文由导入查询跳过。迁移仅做 SQL 静态审阅，本 PR 不对任何数据库执行它。所有者批准前，运维先只读核验 `organizations`、`channel_accounts`、`organization_audit_events`、`capability_catalog`、`organization_role_capability_configs` 和 `channel_accounts(organization_id,id)` 唯一键，再审阅完整 SQL 并确认备份/恢复点。仅在所有者明确批准后，才对获准的既有合成开发/测试库手工应用；不得在 preprod/production 执行。执行后由 owner 核验表/RLS/权限、两个 view、三项 capability 与租户复合 FK，再决定后续启用。

## `016-ozon-orders.sql` 前置条件与 preflight

目标库须已包含现有身份/组织、能力目录、Ozon 渠道账户和商品 Listing/SKU schema（当前初始化材料见 `supabase/manual/004-postgres-only-schema.sql`、`005-role-capabilities.sql`、`006-inventory-master-data.sql`、`013-ozon-channel-credentials.sql`、`014-ozon-online-products.sql`）。执行前，owner 可重复运行只读检查；所有条件均为 `true` 才继续人工审阅：

```sql
select
  current_database() = 'sellyond_dev_test' as expected_database,
  inet_server_addr() = '127.0.0.1'::inet as expected_loopback,
  to_regclass('sellyond.channel_accounts') is not null as channel_accounts_present,
  to_regclass('sellyond.channel_listings') is not null as channel_listings_present,
  to_regclass('sellyond.listing_components') is not null as listing_components_present,
  to_regclass('sellyond.skus') is not null as skus_present,
  to_regclass('sellyond.organization_role_capabilities') is not null as capability_configs_present,
  exists (select 1 from sellyond.capability_catalog where code = 'sales.view') as sales_view_present;
```

迁移含事务和可重复检查/插入逻辑；重跑前仍须确认数据库身份与目标状态，并由 owner 审阅。
