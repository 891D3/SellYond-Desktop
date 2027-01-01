# 1688 采购导入 API v0.1

## 范围

首批 API 仅提供订单来源快照校验和入库。导入不会创建收货、采购成本批次或库存成本流水。身份取自 SellYond Web session；组织从路径解析，服务端要求当前成员具备 `purchase.edit`。

当前实现接受 `.xlsx` 与 `.csv`，文件上限 10 MiB、工作表上限 2,000 行。XLSX 使用 1688 标准列布局与合并单元格；CSV 使用同一列顺序，支持 UTF-8、UTF-8 BOM 与 GB18030。错误结果只包含行号和稳定错误码，不回显原始文件单元格。

## 预览

`POST /api/organizations/{organizationId}/procurement/import-preview`

请求为 `multipart/form-data`，字段 `file` 必填。响应返回 `rowCount`、`validCount`、`failedCount`、`errors` 和有限的采购行预览字段。预览不写入采购业务记录。

标识列必须以文本保存；数值型 16 位及以上 ID 返回 `numeric_identifier_precision_loss`。同订单重复的 `Offer ID + SKU ID` 组合将成对返回 `duplicate_external_line_identity`，相关两行都不会进入可导入集合。带订单编号但 `Offer ID`、`SKU ID`、数量与货品标题四列全空的 1688 导出残行返回 `missing_external_line_detail`，单独隔离并跳过，不自动关闭订单也不推断为退货；预览错误区与入库结果反馈会单独提示此类行数供人工复核。

金额使用 6 位小数。订单折后货款与有效运费以实付款为上限；行折后净额使用原行货款权重分配，舍入尾差归入货款金额最大行。`交易关闭` 在订单快照中标记为关闭。

## 提交

`POST /api/organizations/{organizationId}/procurement/import`

请求格式与预览相同。合法行在同一事务中逐行保存，数据库错误回滚到当前行保存点并记录稳定错误码；其他订单继续处理。若同一订单缺行造成货品总额或订单明细数量无法核对，该订单中可安全确认金额的边界无法成立，因此该订单其他行也会得到订单级校验错误。响应包含 `jobId`、`createdCount`、`updatedCount`、`skippedCount`、`failedCount` 和行错误。

订单行幂等键固定为 `${external_order_id}:${offer_id}:${sku_id}`，数据库在组织与订单范围内强制唯一。重放只允许更新来源状态、运单和外部订单金额快照；`purpose`、预期 SKU 与实收数量不被导入覆盖。重复快照计为跳过，且任何导入重放均不触发收货或成本过账。

## 错误语义

未认证返回 `401`；无 `purchase.edit` 返回 `403`；组织不存在或无权访问返回 `404`；超大上传返回 `413`；不支持的格式、表头或文件结构返回 `400`。行级错误保留在预览结果或导入历史中，不导致其他有效行自动丢弃。

## 数据库迁移

批次 1 新增 `database/migrations/018-procurement-orders-import.sql`。批次 2 新增前向迁移 `database/migrations/019-procurement-purpose-gift-consumable.sql`，仅扩展用途约束并保持既有 `NUMERIC(20,6)` 精度；迁移待负责人审阅后手动应用。此次实现没有连接数据库或应用迁移。

## Phase 1 Batch 2：采购单据和用途判定

采购单据页操作区的“导入 1688 快照”按钮打开四步导入弹层：选择 XLSX/CSV、解析预览（无效行单独列出，不进入可导入集合）、核验确认、提交入库。待判定用途空状态提供同一入口；只有 `purchase.edit` 可见，成员只读空状态不会显示导入操作。预览和提交仍分别调用批次 1 的两个 API；提交时服务端重新解析文件，不信任浏览器预览结果。页面仍使用 `#procurement-orders` 路由，本批没有独立导入页面路由。

### 采购单据列表

`GET /api/organizations/{organizationId}/procurement/orders?filter=unclassified`

`filter` 接受 `all`、`unclassified`、`awaiting_receipt`、`gift_consumable`、`personal_use`、`closed`；未知值回退到 `unclassified`。响应包含六类计数及最多 500 条采购行，行 DTO 同时提供订单级物流、时间、行数、货品总额、运费、平台优惠、实付以及明细规格、单位、实收数量、内部 SKU 和用途建议。默认待判定用途列表不展示外部已关闭订单。只有 `cross_border_stock` 行会投影为 `fulfillmentStatus: awaiting_receipt`；其他用途不会进入在途。

建议仅查询同一组织内相同供应商快照、1688 `Offer ID` 和 `SKU ID` 的已确认用途；历史用途存在冲突时不返回建议。建议随列表返回 `suggestedPurpose`，不会由服务端自动更新当前行；页面须由用户手动采纳后再写入。

身份来自当前 Web session。列表要求组织成员具备 `purchase.view`，所有采购查询均带服务端解析的 `organizationId`，不接受客户端指定的其他租户范围。

### 分页与订单摘要

`GET /api/organizations/{organizationId}/procurement/orders` 的 `pageSize` 接受 `10`、`20`、`50`、`100`，默认 `50`；列表仍按采购明细行分页，`pagination.totalCount` 为当前筛选下明细行总数，`pagination.totalPages` 对应明细行页数。

响应新增 `orderSummary` 字段，供嵌入表格框底部分页栏展示与后端一致的统计口径：

- `totalOrders`：当前筛选下去重订单总数（仅统计符合筛选条件的明细行所属订单）。
- 日期筛选对 `ordered_at IS NULL` 的订单始终保留（不受 `dateFrom`/`dateTo` 区间限制），并以「时间未记录」展示，确保排序的 `NULLS LAST` 分支可达；列表、`pagination.totalCount`、`orderSummary`、页签计数与搜索结果共用同一条件。
- 列表整体按订单创建时间 `procurement_orders.ordered_at` 倒序（缺失时间排最后），同时间以 `external_order_id` 倒序稳定打破平局；同一订单的明细行保持连续分组，组内沿用既有明细 `updated_at` 倒序与 `external_line_id` 顺序。分页仍按明细行切片，因此同一订单的明细可能跨相邻两页，但不会回到非相邻页。
- `pageOrderRanks`：当前页实际出现的订单在当前筛选订单顺序中的 1-based 序号数组，去重升序；当前页无匹配行时为空数组，只返回当前页可见订单，不返回 min/max 区间。
- `latestImportAt`：组织最新一次采购导入/同步任务 `procurement_import_jobs.created_at` 的 ISO 时间；从未导入时为 `null`。

页面据此展示“共 X 笔订单”，订单序号连续时使用 Ozon 区间格式“第 a–b 笔，共 N 笔”，非连续时逐笔列出当前页实际订单序号“第 a、b、c 笔，共 N 笔”，不会夹带页外订单；右侧同步摘要缺失时间时显示“上次同步：尚未同步”，有导入记录时显示“上次同步：MM/DD HH:mm · 已同步”。分页栏作为 `.procurement-orders-table-frame` 的内部底栏渲染，旧表外分页行不再存在。

### 用途判定

`PATCH /api/organizations/{organizationId}/procurement/purpose`

请求 JSON：

```json
{
  "lineIds": ["11111111-1111-4111-8111-111111111111"],
  "purpose": "cross_border_stock"
}
```

`purpose` 允许 `unclassified`、`cross_border_stock`、`gift`、`consumable`、`personal_use`。`gift` 与 `consumable` 是两种独立的业务费用口径，分别表示营销费用与运营费用；都与 `personal_use` 区分。每次请求为 1–100 个唯一采购行 ID；服务端校验 `purchase.edit`，在一个事务中锁定并验证全部行均属于当前组织、订单未关闭且尚无实收数量，然后更新用途状态并逐行写入 `procurement.purpose_marked` 审计事件。同一用途的行不产生重复审计。任一 ID 不存在或跨组织时统一返回 `404`；关闭订单或已收货行返回 `409`；请求结构或用途枚举错误返回 `400`。

用途标记与收货履约、库存和成本账本分离。此批次不提供 SKU 关联、收货确认、误标成本冲减或成本账本写入 API；用途变更不会写入 `procurement_receipts`、`procurement_receipt_lines`、`purchase_cost_lots`、`inventory_cost_ledger` 或 `sku_cost_balances`。混采订单的运费快照与批次 1 分摊数据保持原样。

## 供应商精确匹配与新建确认（Item 213）

导入预览和提交会按 `卖家公司名` 与当前组织内 `status = 'active'` 的供应商主数据进行匹配：仅去除首尾空白后做大小写敏感的完全相等比较，不做模糊匹配、大小写或全半角归一化。命中时返回匹配的供应商 ID、编码与名称，并在提交入库时写入 `procurement_orders.supplier_id`（保持 `supplier_name_snapshot` 原样）；已停用（archived）供应商不参与自动匹配。

预览响应新增：

- 每行 `matchedSupplierId`、`matchedSupplierCode`、`matchedSupplierName`（未命中为 `null`）。
- `supplierSummary.matched[]`：去重后的已匹配名称、供应商 ID/编码、订单数与行数。
- `supplierSummary.unmatched[]`：去重后的未匹配名称、订单数与行数。

提交 `POST /api/organizations/{organizationId}/procurement/import` 在 multipart 中新增可选字段 `createSupplierNames`（JSON 字符串数组，元素为当前文件中未匹配且去重后的精确名称）。省略、空数组或未勾选名称只保留名称快照，不创建也不关联供应商。选中的名称在同一导入事务内按现有供应商名称校验与自动编码规则创建档案（来源平台记为 1688，并写入 `catalog.supplier_created` 审计），随后关联本次导入订单。若名称与既有档案发生归一化唯一冲突（含已停用或不同大小写同名记录），返回 `409 catalog_supplier_name_conflict`，不静默恢复或重命名。重复导入同一文件时已存在供应商会直接命中，不重复创建，已关联订单保持不变。

权限：预览、提交和既有供应商自动关联要求 `purchase.edit`；提交时若 `createSupplierNames` 非空，服务端额外要求 `catalog.edit`，否则返回 `403 not_authorized`。导入选择格式错误返回 `400 invalid_procurement_supplier_selection`；023 迁移未应用且尝试新建供应商时返回 `409 procurement_supplier_migration_required`。

响应 `result.supplierSummary` 返回 `matchedSupplierCount`、`createdSuppliers`（ID、编码、名称）、`unlinkedSupplierNames` 与 `supplierLinkAvailable`。迁移草案见 `database/migrations/023-procurement-supplier-link.sql`（待负责人审阅后手工应用，不回填历史订单）。

导入工作台预览步骤展示「已匹配供应商 X」与未匹配汇总；校验确认步骤列出未匹配名称并弹出确认对话（去重名称、订单数、行数、批量勾选），确认后创建并关联，取消或未勾选只保留快照。缺少 `catalog.edit` 时隐藏创建操作并提示权限不足，已匹配供应商仍可自动关联。
# 1688 关闭订单与疑似部分退款（Item 306）

数据库字段预留见 `database/migrations/028-procurement-partial-refund-state.sql`。该脚本只对 `procurement_orders`、`procurement_order_lines` 增加列，不执行数据回填；导入任务实际表名为 `procurement_import_jobs`，行级软缺失任务引用使用组织范围复合外键并限制删除。迁移随代码提交但不得由 Agent 应用到共享数据库。

本次功能的目标规则：新导入的 `交易关闭` 订单在预览和结果中单独计为跳过；已存在订单只有所有行 `received_good_qty=0` 才能自动关闭，有实收时保留原状态并提示人工核查。疑似部分退款保留来源表头原始货品总价与实付金额，额外保存判断标记和差额，不覆盖采购成本原始证据；普通订单成本分摊沿用既有算法。重导出缺少的行仅可在 `received_good_qty=0` 时软标记，不物理删除或清除用途/SKU；已有实收的缺失行必须保留活动状态并提示人工处理。重新出现的行清除软缺失标记。
