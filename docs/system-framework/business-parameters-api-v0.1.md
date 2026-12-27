# 业务参数 API v0.1：主数据编码规则

> 本文中的 `supabase/manual/` 仅是现存 PostgreSQL SQL 记录的历史目录名，不要求 Supabase 服务或凭证。当前开发/测试数据库为 200 本机 PostgreSQL，见 Accepted [ADR 0044](../decisions/0044-local-postgres-development-and-test.md) 与 [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md)；新增 schema 变更须按当前审阅流程处理。

API 实现在 `apps/server/src/business-parameters-service.ts`，由普通会话 API 提供。路径中的组织 ID 仅用于定位目标，服务端仍验证会话用户的活跃组织成员关系和能力。

## 读取当前规则

`GET /api/organizations/{organizationId}/business-parameters/codes`

活跃组织成员可读。首次保存前返回 `PD`/`SP` 默认前缀、`version: 0`。成功响应：

```json
{
  "config": {
    "productPrefix": "PD",
    "supplierPrefix": "SP",
    "version": 0,
    "updatedAt": null,
    "editable": true,
    "yearMonth": "202611",
    "year": "2026"
  }
}
```

`editable` 表示当前成员是否拥有 `organization.settings_manage`。日期示例由数据库会话时区生成，与既有商品 `to_char(now(), ...)` 和供应商 `next_inventory_code` 的时区口径保持一致。

## 更新规则

`PUT /api/organizations/{organizationId}/business-parameters/codes`

需要 `organization.settings_manage`。请求体只允许以下三个键：

```json
{
  "productPrefix": "PD",
  "supplierPrefix": "SP",
  "version": 0
}
```

两个前缀都必须是 2–8 位大写英文字母；`version` 必须是非负安全整数。成功更新会将版本加一，并在同一数据库事务中写当前配置、不可变版本历史和 `organization.master_data_code_rules_updated` 组织审计事件。重复版本返回 `409 business_parameters_version_conflict`；无变化返回 `400 business_parameters_no_changes`。

## 编码分配

- 商品编码：服务端使用当前商品前缀、数据库会话年月及组织/月范围 4 位序号；序号按“组织 + 服务端年月”跨前缀连续递增，不包含前缀。预览不会占号。客户端 `prefix` 字段不作为规则输入。
- SKU 编码：商品编码加 `-` 和商品内序号，不提供可配置前缀。
- 供应商编码：当前供应商前缀由既有 `sellyond.next_inventory_code` 函数消费组织/年计数器，生成 6 位序号；序号按“组织 + 服务端年度”跨前缀连续递增，不包含前缀。独立创建、商品新建报价和商品编辑新增报价路径均使用同一服务端配置；客户端 `prefix` 字段不作为规则输入。
- 前缀变更不会改写已分配编码，也不会重置、回收或复用任一期间已发放的序号；换前缀后新编码接续同一组织同一期间已用的最大序号。

## 数据变更

由维护者审阅并手工执行 `supabase/manual/010-business-master-data-code-rules.sql` 和 `supabase/manual/011-code-sequence-continuity.sql`。应用不会连接数据库执行迁移。脚本 010 仅添加当前规则和历史表；脚本 011 将 `organization_code_configs` 计数作用域从“组织 + 实体 + 前缀 + 年度”收敛为“组织 + 实体 + 年度”并重定义 `next_inventory_code`，合并计数器时保留各期间最大 `next_sequence`，不重置既有序号。回滚说明位于各脚本末尾；存在编码历史依赖时不得回滚。
