# 供应商主数据 API v0.1

> 本文中的 `supabase/manual/` 仅是现存 PostgreSQL SQL 记录的历史目录名，不要求 Supabase 服务或凭证。当前开发/测试数据库为 200 本机 PostgreSQL，见 Accepted [ADR 0044](../decisions/0044-local-postgres-development-and-test.md) 与 [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md)；新增 schema 变更须按当前审阅流程处理。

- 日期：2026-11-26
- 关联开发交接：[供应商主数据开发交接 v0.1](./supplier-master-data-dev-handoff-v0.1.md)
- 数据库前置：[009 供应商档案字段迁移](../../supabase/manual/009-supplier-profile-fields.sql)，须由维护者审阅并手工执行

## 权限与数据边界

所有接口都要求有效 Web 会话。服务端从会话解析用户，再校验用户是否属于 URL 中的组织及是否具有对应能力；客户端传入的组织 ID 不构成授权依据。

- 读取列表和详情需要 `catalog.view`。
- 新建和更新需要 `catalog.edit`。
- 跨组织、非成员和权限不足统一返回 `403`，不暴露其他组织是否存在该供应商。
- 写入在同一事务内记录 `catalog.supplier_created`、`catalog.supplier_reused`、`catalog.supplier_updated` 或 `catalog.supplier_restored` 审计。
- 停用只设置 `archived` 状态并保留历史报价与商品关系，不物理删除供应商。

## GET 列表

`GET /api/organizations/:organizationId/suppliers`

| 查询参数 | 规则 |
| --- | --- |
| `q` | 可选，最长 120 字符；匹配供应商编码、名称、档案来源平台或历史主来源平台 |
| `status` | `all`（默认）、`active`、`archived` |
| `page` | 正整数，默认 1 |
| `pageSize` | 1–20，默认 20 |

```json
{
  "suppliers": [
    {
      "id": "uuid",
      "supplier_code": "SP20260001",
      "name": "示例供应商",
      "source_platform": "1688",
      "source_url": "https://example.com/",
      "invoice_tax_rate_percent": "13.0000",
      "lead_time_min_days": 4,
      "lead_time_max_days": 8,
      "status": "active",
      "linked_products": ["示例商品"],
      "linked_product_count": 1,
      "linked_sku_count": 2
    }
  ],
  "pagination": { "page": 1, "pageSize": 20, "total": 1, "skuTotal": 2 }
}
```

`skuTotal` 是当前筛选结果中所有供应商的有效关联 SKU 总数。关联统计只包含有效商品、SKU 和 supplier_skus 关系，列表响应一次完成聚合，不要求前端逐商品请求。

状态筛选在分页前执行：仅 `status=active` 返回合作中档案，`status=archived` 仅返回已停用档案，`all` 包含两者。来源平台搜索使用 EXISTS 半连接，一个供应商即使有多条 `supplier_sources` 记录也只在结果中出现一次，总数和 SKU 汇总不会重复计数。

## GET 商品建档建议

`GET /api/organizations/:organizationId/supplier-suggestions?q=关键词`

返回 `{ "suppliers": Supplier[] }`，只含合作中档案，`q` 匹配供应商编码或名称。此接口不分页，覆盖组织内全部匹配供应商，供商品建档的自动完成使用；停用档案不会出现在建议中。

## GET 详情

`GET /api/organizations/:organizationId/suppliers/:supplierId`

返回 `{ "supplier": SupplierListItem }`，字段与列表项相同。已停用供应商仍可读取，以便编辑和恢复。不存在或不属于当前组织时返回 `404`。

## POST 新建或复用

`POST /api/organizations/:organizationId/suppliers`

```json
{
  "name": "示例供应商",
  "sourcePlatform": "1688",
  "sourceUrl": "https://example.com/",
  "invoiceTaxRate": "13.5",
  "leadTimeMinDays": 4,
  "leadTimeMaxDays": 8,
  "status": "active"
}
```

保留已有 `{ "bundle": { "supplier": Supplier, "offers": SupplierOffer[] } }` 响应，兼容商品与导入服务。供应商页新建只读取 `bundle.supplier`。

- `name` 必填，去除首尾空格后 1–200 字符。
- `sourcePlatform` 可选，最长 120 字符。
- `sourceUrl` 可选，必须是完整 HTTP(S) URL，不能包含用户名或密码。
- `invoiceTaxRate` 可选，0–100，最多四位小数。
- 两个交期字段可选，均为非负整数；同时填写时最短值不得大于最长值。
- `status` 为 `active` 或 `archived`，缺省为 `active`。
- 同组织按 `lower(btrim(name))` 复用已有供应商，包括已停用档案；复用 active 档案或恢复 archived 档案不会生成第二条供应商。
- 并发同名创建由事务 advisory lock 和数据库唯一索引共同保证幂等。
- 自动建档只传名称，不把报价的税率或交期复制到档案默认字段。

## PATCH 编辑

`PATCH /api/organizations/:organizationId/suppliers/:supplierId`

请求字段和校验与 POST 相同，返回 `{ "supplier": SupplierListItem }`。PATCH 使用完整表单替换语义：未填写的可空档案字段会清空，名称必填不能省略。

更新只涉及供应商档案和最早创建的主来源记录，不修改 `supplier_offers` 的税率、交期或历史版本；其他来源关系保留。

## 稳定错误码

| 状态 | 错误码 |
| --- | --- |
| 400 | `catalog_required_field`、`catalog_invalid_field`、`catalog_field_too_long` |
| 400 | `catalog_invalid_url`、`catalog_invalid_decimal`、`catalog_invalid_integer` |
| 400 | `catalog_invalid_lead_time_range`、`catalog_invalid_supplier_status`、`catalog_invalid_pagination` |
| 409 | `catalog_supplier_name_conflict`、`catalog_code_failed` |

## 数据字段语义

- `source_platform`、`source_url` 是供应商档案维护的当前主来源快捷字段。
- `invoice_tax_rate_percent`、`lead_time_min_days`、`lead_time_max_days` 是档案级默认资料。
- `supplier_offers.tax_rate_percent`、`supplier_offers.lead_time_min_days/max_days` 仍是报价级数据，两类数据不互相覆盖。
- `supplier_code` 是内部供应商编码，不宣称是可直接扫描的条码。
