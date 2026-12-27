# 跨境电商进销存 PostgreSQL Schema 草案 v0.1

> 本文的 Supabase Auth/Storage 边界及 ADR 0015 数据来源仅为历史背景，已由应用自有身份与 200 本机 PostgreSQL 开发/测试路径取代；见 Accepted [ADR 0018](../decisions/0018-postgres-only-application-owned-identity.md)、[ADR 0044](../decisions/0044-local-postgres-development-and-test.md) 与 [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md)。本文件仍是草案，不是可执行迁移。

- 状态：Draft，供评审；不是可执行迁移脚本
- 日期：2026-11-22
- 依据：[需求 v0.2](cross-border-inventory-v0.2.md)、[领域模型 v0.1](cross-border-inventory-domain-model-v0.1.md)
- 数据边界：[ADR 0015](../decisions/0015-writable-sellyond-schema-in-source-project.md)、[ADR 0018](../decisions/0018-postgres-only-application-owned-identity.md)
- 目标 schema：`sellyond`；只添加 SellYond 自有表，不修改既有只读业务表、Supabase Auth 或 Storage 表。

## 1. 评审范围

本稿定义首版核心实体的 PostgreSQL 字段、类型、租户键、约束、索引和迁移次序。运行前需将它转成独立、审阅过的手工迁移 SQL；本稿本身不能直接执行。

技术约定：

- 主键使用 `uuid`；时间使用 `timestamptz`；金额、数量、尺寸、重量、汇率和百分比使用 `numeric`，不使用浮点数。
- 金额存原币金额、币种、汇率快照及基准币金额；基准币为 CNY。数量/重量/尺寸均有规范单位。
- 业务表统一包含 `organization_id NOT NULL`、`created_at`、`updated_at`、`last_actor_id uuid NULL` 和 `last_actor_type text NOT NULL`。由服务端从认证成员关系解析组织，不能信任客户端传入的组织 ID；`last_actor_id` 指最近一次创建/修改/确认该业务记录的 SellYond 用户。
- 引用同组织对象优先使用 `(organization_id, id)` 复合外键；跨店铺对象同时用复合 FK 保证 `channel_account_id` 属于同一组织。
- 本阶段建议所有业务访问经 Node.js 服务端 `pg` 连接及领域服务完成。ADR 0018 已将 Supabase 限定为 PostgreSQL；不要把新业务暴露给 Supabase Data API 角色，也不依赖 RLS 作为唯一授权。
- 有历史引用的数据用归档/停用字段，不物理删除；外键默认 `ON DELETE RESTRICT`，严禁业务级联删除。

### 1.1 最后操作人字段

每张业务表都增加：

| 字段 | 类型 | 规则 |
| --- | --- | --- |
| `last_actor_id` | `uuid NULL REFERENCES sellyond.users(id) ON DELETE RESTRICT` | 每次成功写入、状态变化、人工确认、导入落库或同步状态更新时，由服务端写入当前操作者的用户 ID；禁止接受客户端自报 ID |
| `last_actor_type` | `text NOT NULL` | `user`、`system`、`integration`，用于标识操作来源；为 `user` 时必须同时有 `last_actor_id` |

业务表中使用 `last_actor_id` 方便列表和详情显示“最后操作人”。不可变事件表（如库存流水、审计事件、导入行结果）在插入时写入造成该事件的操作者，此后不更新事件；系统任务或无用户上下文的集成操作允许 `last_actor_id` 为空，但必须由 `last_actor_type` 及对应任务/同步记录说明来源。应用服务的用户写入必须校验该用户当前有权访问该组织。审计事件仍单独记录完整动作历史，不能用最后操作人字段取代审计日志。用户被停用后仍保留其 ID 和历史记录，不删除或改写。

## 2. Schema 对象目录

### 2.1 组织配置与主数据

| 表 | 关键列 | 关键约束 |
| --- | --- | --- |
| `organization_code_configs` | `id uuid`、`organization_id uuid`、`entity_type text`、`format_template text`、`prefix text`、`sequence_width int`、`sequence_year int`、`next_sequence bigint`、`version int`、`effective_at timestamptz`、`is_active bool` | 按组织 + 实体类型 + 前缀 + 年度维护序列；年度序列并发安全；模板限定安全子集 |
| `products` | `id`、`organization_id`、`product_code text`、`name text`、`name_zh text`、`name_ru text`、`brand text`、`category_id text`、`description text`、`length_mm/width_mm/height_mm numeric(12,3)`、`net_weight_g numeric(12,3)`、`spec_unit/source/measured_at`、`status text`、`archived_at`、`last_actor_id uuid` | `(organization_id, id)`、`(organization_id, product_code)` 唯一；编码创建后不可改；SPU 默认存产品净尺寸/净重；来源作为当前列存储，不建历史 source_spec 表 |
| `product_media` | `id`、`organization_id`、`product_id uuid`、`object_key text`、`media_type text`、`alt_text text`、`sort_order int`、`is_primary bool`、`source_url text` | 复合 FK 到 product；对象存储 key 不公开；每个 product 最多一个有效主图（部分唯一索引） |
| `skus` | `id`、`organization_id`、`product_id uuid`、`sku_code text`、`variant_attributes jsonb`、`barcode text`、`unit_code text`、`status text`、`archived_at` | `(organization_id, id)`、`(organization_id, sku_code)` 唯一；product 复合 FK；属性 JSON 限制大小且只存规格值 |
| `sku_physical_overrides` | `organization_id`、`sku_id uuid`、可空尺寸/重量覆盖字段、`unit/source/measured_at` | 仅在 SKU 变体物理规格与 SPU 默认不同时保存；字段为空表示继承 SPU；不建 source_spec 历史表 |
| `sku_packaging_specs` | `id`、`organization_id`、`sku_id uuid`、`packaging_code text`、`length_mm`、`width_mm`、`height_mm`、`gross_weight_g`、`units_per_package numeric(18,6)`、`packaging_method text`、`source_type text`、`valid_from/valid_to` | 复合 FK 到 sku；数量、重量、尺寸非负且包装数量大于零 |
| `sku_identifiers` | `id`、`organization_id`、`sku_id uuid`、`identifier_type text`、`identifier_value text`、`source_type text`、`valid_from/valid_to` | 复合 FK 到 sku；按组织、类型、值和有效状态唯一 |

`variant_attributes` 只保存例如颜色、型号、尺寸名等 SKU 属性；所有参与采购、库存、销售的变体必须是独立 SKU。产品净尺寸/净重默认存在 SPU，SKU 可选覆盖；包装尺寸/毛重单独存包装规格。首版不建 `source_spec` 历史表，来源/测量时间存当前主数据字段，订单或包裹保留发生时快照。图片文件放对象存储，数据库存受控 key、来源 URL 与元数据。

商品创建与更新 API 保存 `skus[].packaging` 时，缺少 `unitsPerPackage` 则使用 1 件/包。商品 CSV 导入同样适用，支持 `packagingCode`、`packagingLengthMm`、`packagingWidthMm`、`packagingHeightMm`、`grossWeightG` 和 `unitsPerPackage`。数量列缺失或单元格为空均使用默认值；显式数量须是大于零且最多六位小数的十进制字符串。CSV 无效值按行号报告。

### 2.2 供应商、1688 来源与报价

| 表 | 关键列 | 关键约束 |
| --- | --- | --- |
| `suppliers` | `id`、`organization_id`、`supplier_code text`、`name text`、`source_platform text`、`source_url text`、`invoice_tax_rate_percent numeric(7,4)`、`lead_time_min_days int`、`lead_time_max_days int`、`status text`、`archived_at`（009 新增档案级字段） | `(organization_id, id)`、`(organization_id, supplier_code)`、`(organization_id, lower(btrim(name)))` 唯一 |
| `supplier_sources` | `id`、`organization_id`、`supplier_id uuid`、`platform_code text`、`external_shop_id text`、`homepage_url text`、`source_status text`、`verified_at timestamptz` | 复合 FK 到 supplier；URL scheme 限定 HTTP(S)；不得含凭证；来源可多条 |
| `supplier_skus` | `id`、`organization_id`、`supplier_id uuid`、`sku_id uuid`、`supplier_sku_code text`、`status text` | supplier、sku 复合 FK；`(organization_id, supplier_id, supplier_sku_code)` 唯一；一个 SKU 可关联多供应商 |
| `supplier_offers` | `id`、`organization_id`、`supplier_sku_id uuid`、`offer_version int`、`product_url text`、`external_product_id text`、`product_title text`、`unit_price numeric(20,6)`、`currency char(3)`、`price_tax_mode text`、`moq numeric(18,6)`、`lead_time_min_days int`、`lead_time_max_days int`、`logistics_charge_mode text`、`logistics_charge numeric(20,6)`、`logistics_currency char(3)`、`packaging_charge_mode text`、`packaging_charge numeric(20,6)`、`tax_rate_percent numeric(9,4)`（007 脚本新增；`price_tax_mode` 为 `exclusive` 时必填）、`invoice_type_code`/`invoice_surcharge_percent`/`invoice_surcharge_basis`（006 已建，首版不再读写，保留待后续清理）、`valid_from/valid_to`、`evidence_ref text`、`source_type text`、`status text` | 复合 FK 到 supplier_skus；`(organization_id, supplier_sku_id, offer_version)` 唯一；金额、MOQ、天数、百分比校验非负；时间区间有效 |

`product_url` 属于报价版本，`homepage_url` 属于供应商来源；链接失效不删除报价。页面仅允许安全 HTTP(S) URL，禁止嵌入凭证。不因保存 URL 就默认抓取 1688。

发票加点示例 `3.0000` 表示 3%；另存 `invoice_surcharge_basis`，如 `goods_subtotal` 或 `goods_plus_packaging`。取值由组织配置/供应商条件确定，不能硬编码一个税务假设。报价层金额是估算；采购单冻结规则及计算结果，实际发票/费用单独记录。估算和实际不能各自再次资本化。

报价中的发票加点只用于成本预估，不生成已入账的采购费用。实际发票/开票费用只作为一笔实际费用录入和对账，再按已确认规则分摊/资本化，避免估算值与实际票据重复记账。

### 2.3 渠道账户与外部编码

| 表 | 关键列 | 关键约束 |
| --- | --- | --- |
| `channel_accounts` | `id`、`organization_id`、`platform_type text`、`account_name text`、`external_account_id text`、`marketplace_code text`、`currency char(3)`、`timezone text`、`fulfillment_mode text`、`credential_ref text`、`status text` | `(organization_id, id)` 唯一；允许同一组织有多行 `platform_type='ozon'`；外部账户 ID 可按平台+组织部分唯一 |
| `channel_listings` | `id`、`organization_id`、`channel_account_id uuid`、`external_product_id text`、`external_listing_id text`、`external_variant_id text`、`title text`、`status text`、`observed_at timestamptz` | 账户复合 FK；外部身份按账户唯一，不允许组织跨账户冲突误绑 |
| `channel_listing_identifiers` | `id`、`organization_id`、`channel_account_id uuid`、`channel_listing_id uuid`、`identifier_type text`、`identifier_value text`、`is_primary bool`、`valid_from/valid_to` | `(organization_id, channel_account_id, identifier_type, identifier_value)` 有效范围内唯一；复合 FK 保障 Listing 与账户/组织一致 |
| `listing_components` | `id`、`organization_id`、`channel_listing_id uuid`、`sku_id uuid`、`quantity numeric(18,6)`、`valid_from/valid_to` | Listing 和 SKU 属于同组织；数量大于零；禁止循环套装 |

外部编码作用域是组织 + 渠道账户 + 标识类型。不同 Ozon 店铺可使用相同外部值；同一个内部 SKU 可分别映射到多家店铺的 Listing。改绑时关闭旧有效期并新增映射历史，不覆盖历史订单快照。

### 2.4 采购、费用与收货

| 表 | 关键列 | 关键约束 |
| --- | --- | --- |
| `purchase_orders` | `id`、`organization_id`、`supplier_id uuid`、`order_number text`、`currency char(3)`、`status text`、`ordered_at timestamptz`、`expected_at timestamptz`、`created_by uuid` | `(organization_id, order_number)` 唯一；supplier 复合 FK |
| `purchase_order_lines` | `id`、`organization_id`、`purchase_order_id uuid`、`sku_id uuid`、`supplier_sku_id uuid`、`supplier_offer_id uuid`、`supplier_offer_snapshot jsonb`、`ordered_quantity numeric(18,6)`、`unit_code text`、`unit_price numeric(20,6)`、`currency char(3)`、`received_quantity numeric(18,6)`、`status text` | 订单、SKU、supplier offer 复合 FK；数量非负；快照限制大小，历史报价不随 offer 更新改变 |
| `goods_receipts` | `id`、`organization_id`、`receipt_number text`、`purchase_order_id uuid`、`stock_location_id uuid`、`received_at timestamptz`、`status text`、`received_by uuid`、`idempotency_key text` | 组织内收货单号和幂等键唯一；采购单/地点复合 FK |
| `goods_receipt_lines` | `id`、`organization_id`、`goods_receipt_id uuid`、`purchase_order_line_id uuid`、`received_quantity numeric(18,6)`、`good_quantity numeric(18,6)`、`damaged_quantity numeric(18,6)`、`short_quantity numeric(18,6)`、`reason text` | 收货数量关系校验；收货确认后不可原位修改 |
| `purchase_fees` | `id`、`organization_id`、`purchase_order_id uuid`、`fee_type text`、`charge_mode text`、`amount numeric(20,6)`、`currency char(3)`、`fx_rate numeric(20,10)`、`base_amount_cny numeric(20,6)`、`estimated_or_actual text`、`capitalizable bool`、`external_bill_id text`、`external_line_id text`、`evidence_ref text`、`idempotency_key text` | 费用来源和状态必填；外部账单行或幂等键唯一；金额非负 |
| `purchase_fee_allocations` | `id`、`organization_id`、`purchase_fee_id uuid`、`purchase_order_line_id uuid`、`planned_quantity numeric(18,6)`、`planned_amount numeric(20,6)`、`capitalized_quantity numeric(18,6)`、`capitalized_amount numeric(20,6)`、`pending_amount numeric(20,6)`、`currency char(3)`、`amount_cny numeric(20,6)`、`rounding_delta numeric(20,6)` | 建单时按采购订单总订购数量形成计划份额；收货时仅资本化已收数量对应部分，余量留在 pending；同费用+采购行唯一 |
| `purchase_fee_receipt_allocations` | `id`、`organization_id`、`purchase_fee_allocation_id uuid`、`goods_receipt_line_id uuid`、`received_quantity numeric(18,6)`、`capitalized_amount numeric(20,6)`、`currency char(3)`、`amount_cny numeric(20,6)`、`idempotency_key text` | 每次收货一条费用资本化分摊；幂等；累计资本化数量不超过采购计划或实收量 |
| `purchase_lots` | `id`、`organization_id`、`goods_receipt_line_id uuid`、`sku_id uuid`、`quantity numeric(18,6)`、`unit_cost_cny numeric(20,8)`、`source_snapshot jsonb` | 收货行/SKU 复合 FK；保存批次实际成本分析快照 |

固定采购物流/包装费用在采购单确认时按所含采购行的总订购数量形成初始分摊计划；如果单位不同且没有可信换算，提交前要求人工选择/换算。分摊计划保留原币与 CNY 折算。部分收货时只资本化实收数量对应的费用份额，未收货对应部分留在待分摊余额，后续每次收货按幂等收货行释放对应份额。

报价中的物流、包装和税点估算只供采购决策与对比，不直接形成已入账费用。`purchase_fees` 中用于资本化/入账的实际费用必须关联实际账单或票据；同一实际账单行只能入库一次。若保留估算费用记录，应与实际费用通过来源/匹配关系连接，不能重复生成费用流水或 landed cost。

### 2.5 库存、成本和仓库

| 表 | 关键列 | 关键约束 |
| --- | --- | --- |
| `stock_locations` | `id`、`organization_id`、`location_code text`、`name text`、`location_type text`、`country_code char(2)`、`timezone text`、`status text` | `(organization_id, location_code)` 唯一 |
| `inventory_movements` | `id`、`organization_id`、`sku_id uuid`、`stock_location_id uuid`、`stock_status text`、`movement_type text`、`direction smallint`、`quantity numeric(18,6)`、`unit_code text`、`unit_cost_cny numeric(20,8)`、`source_type text`、`source_id uuid`、`idempotency_key text`、`occurred_at timestamptz`、`created_by uuid`、`reversal_of uuid` | `(organization_id, idempotency_key)` 唯一；数量大于零，方向为 -1/+1；复合 FK 到 SKU/地点；不可删除/更新，纠错用反向流水 |
| `inventory_reservations` | `id`、`organization_id`、`sku_id uuid`、`stock_location_id uuid`、`source_type text`、`source_id uuid`、`quantity numeric(18,6)`、`status text`、`expires_at timestamptz`、`released_at timestamptz` | 组织/ SKU/地点复合 FK；状态机约束；来源幂等 |
| `inventory_cost_positions` | `organization_id`、`sku_id uuid`、`on_hand_quantity numeric(18,6)`、`inventory_value_cny numeric(20,6)`、`moving_average_unit_cost_cny numeric(20,8)`、`version bigint`、`updated_at timestamptz` | `(organization_id, sku_id)` 主键；作为可重建投影，事务锁定更新；禁止直接业务编辑 |
| `stocktakes` / `stocktake_lines` | 盘点单头和 SKU 行：地点、冻结时间、账面数量、实盘数量、差异、审核人、差异流水 ID | 同组织 FK；审核后只能经冲销/重盘更正 |

库存位置转移须事务性产生方向相反的 movement 行，共用来源单据。余额投影可从流水重建。并发出库与成本位置更新需按 SKU 加锁或等价串行化，避免负库存、丢失平均成本更新或双重 COGS。

### 2.6 订单、履约、包裹和费用

| 表 | 关键列 | 关键约束 |
| --- | --- | --- |
| `channel_orders` | `id`、`organization_id`、`channel_account_id uuid`、`external_order_id text`、`ordered_at timestamptz`、`currency char(3)`、`raw_status text`、`normalized_status text`、`observed_at timestamptz`、`last_actor_id uuid` | `(organization_id, channel_account_id, external_order_id)` 唯一；账户复合 FK；最后操作人引用用户 |
| `channel_order_lines` | `id`、`organization_id`、`channel_order_id uuid`、`external_identifier_snapshot jsonb`、`channel_listing_id uuid`、`sku_id uuid`、`quantity numeric(18,6)`、`unit_price numeric(20,6)`、`currency char(3)`、`mapping_snapshot jsonb` | 订单、Listing、SKU 同组织；数量正数；保存映射快照 |
| `order_supply_allocations` | `id`、`organization_id`、`channel_order_line_id uuid`、`purchase_order_line_id uuid`、`requested_quantity numeric(18,6)`、`allocated_quantity numeric(18,6)`、`received_quantity numeric(18,6)`、`status text`、`source_type text`、`idempotency_key text` | 订单行可拆分关联多个采购行，采购行也可满足多个订单需求；组织复合 FK；关联不等于库存预留；数量不可超出订单需求/采购数量 |
| `fulfillment_units` | `id`、`organization_id`、`channel_account_id uuid`、`channel_order_id uuid`、`external_fulfillment_id text`、`status text` | 订单 + 店铺复合 FK；账户+外部履约 ID 唯一 |
| `fulfillment_lines` | `id`、`organization_id`、`fulfillment_unit_id uuid`、`sku_id uuid`、`channel_listing_id uuid`、`quantity numeric(18,6)`、`unit_cost_cny numeric(20,8)`、`snapshot jsonb` | 数量正数；快照绑定订单过账时的映射/成本 |
| `shipments` | `id`、`organization_id`、`fulfillment_unit_id uuid`、`status text`、`handed_over_at timestamptz`、`completed_at timestamptz` | 履约单元复合 FK；状态变化写事件 |
| `shipment_packages` | `id`、`organization_id`、`shipment_id uuid`、`external_package_id text`、`tracking_number text`、`estimated_weight_g numeric(12,3)`、`estimated_weight_source text`、`platform_weight_g numeric(12,3)`、`platform_weight_source text`、`label_object_key text`、`label_version int`、`label_created_at timestamptz`、`ogl_received_at timestamptz`、`receipt_time_source text`、`receipt_time_confidence text`、`receipt_observed_at timestamptz` | 外部包裹 ID 或账户+跟踪号幂等；两类重量分列；平台接收时间可空 |
| `shipment_legs` | `id`、`organization_id`、`shipment_package_id uuid`、`sequence int`、`from_location_id uuid`、`to_location_id uuid`、`carrier text`、`external_tracking_id text`、`status text`、`event_at timestamptz`、`source_type text`、`observed_at timestamptz`、`evidence_ref text` | `(organization_id, shipment_package_id, sequence)` 唯一；按顺序状态迁移 |
| `channel_fees` | `id`、`organization_id`、`channel_account_id uuid`、`channel_order_id uuid`、`fee_type text`、`charge_scope text`、`estimated_amount numeric(20,6)`、`actual_amount numeric(20,6)`、`currency char(3)`、`fx_rate numeric(20,10)`、`amount_cny numeric(20,6)`、`external_bill_id text`、`external_line_id text`、`status text`、`idempotency_key text` | 销售物流 `charge_scope='order'` 且必须关联原订单；订单+账单行幂等；包裹关联只作细节 |
| `fee_allocations` | `id`、`organization_id`、`channel_fee_id uuid`、`fulfillment_line_id uuid`、`allocation_method text`、`weight_snapshot jsonb`、`allocated_amount numeric(20,6)`、`currency char(3)`、`amount_cny numeric(20,6)`、`rounding_delta numeric(20,6)` | 每个费用+履约行最多一条有效分摊；合计校验；保存方法与权重快照 |
| `return_cases` | `id`、`organization_id`、`fulfillment_unit_id uuid`、`external_return_id text`、`reason_code text`、`disposition text`、`destroyed_at timestamptz`、`evidence_ref text`、`status text` | realFBS 默认销毁且不产生 `return_to_stock`；组织/店铺幂等 |

订单级物流费归集在 `channel_orders` 关联的费用行上。无论订单行数或拆包数，订单总费用只入一次；随后按已确认的回退顺序生成 SKU 分摊：估算重量 → 商品金额 → 数量。无法计算时进入待分摊状态，不能静默均分。实际重量更新不重写已冻结的历史分摊。

当 `channel_order_lines` 没有足够可用库存时，订单行标准状态可为 `awaiting_stock`。通过 `order_supply_allocations` 追踪其采购需求和供给采购行；只有采购到货产生真实库存后，库存服务才可创建对应预留。该关联表不创建库存流水，也不意味着对订单专属锁定实物批次。

### 2.7 导入、结算、审计

| 表 | 关键列 | 关键约束 |
| --- | --- | --- |
| `settlements` | `id`、`organization_id`、`channel_account_id uuid`、`period_start/period_end date`、`currency char(3)`、`source_type text`、`status text`、`file_ref text` | 店铺复合 FK；期间有效 |
| `settlement_lines` | `id`、`organization_id`、`settlement_id uuid`、`external_line_id text`、`line_type text`、`channel_order_id uuid`、`amount numeric(20,6)`、`currency char(3)`、`occurred_at timestamptz`、`source_snapshot jsonb` | 账期内外部行幂等；原始金额和引用保留 |
| `import_jobs` | `id`、`organization_id`、`data_domain text`、`file_ref text`、`file_sha256 text`、`status text`、`row_count int`、`created_by uuid` | 文件引用/摘要；限制大小和行数 |
| `import_row_results` | `id`、`organization_id`、`import_job_id uuid`、`row_number int`、`external_id text`、`status text`、`error_code text`、`target_id uuid`、`idempotency_key text` | `(organization_id, import_job_id, row_number)` 唯一 |
| `audit_events` | 复用应用现有审计表或扩展：`organization_id`、操作者、动作、对象类型/ID、结果、时间、摘要 | 不存 secret、完整买家资料或文件原文 |

### 2.8 组织角色与能力

角色集合固定为 `admin`/`member`，成员唯一角色继续存放在应用现有 `organization_members.role`，不新增角色主数据表。这里只新增系统能力目录与组织级能力映射：

| 表 | 关键列 | 关键约束 |
| --- | --- | --- |
| `capability_catalog` | `code text`、`module text`、`name text`、`description text`、`risk_level text`、`default_admin_enabled bool`、`default_member_enabled bool`、`assignable_to_member bool`、`member_configurable bool`、`protected_for_admin bool`、`catalog_version int`、`status text`、`introduced_at timestamptz` | 系统级受控目录，不由组织自定义；`code` 稳定不复用；废弃只停用，保留历史引用；新增能力不能静默扩大 Member 权限；`assignable_to_member=false` 的能力只能由 Admin 使用，`member_configurable=false` 的能力不能由 Admin 开关 |
| `organization_role_capability_configs` | `organization_id uuid`、`catalog_version int`、`config_version int`、`updated_by uuid`、`updated_at timestamptz` | 每组织一行；配置版本单调递增；与组织同生命周期，不物理删除 |
| `organization_role_capabilities` | `id uuid`、`organization_id uuid`、`role text`、`capability_code text`、`enabled bool`、`config_version int`、`updated_by uuid`、`updated_at timestamptz` | `(organization_id, role, capability_code)` 唯一；`role IN ('admin','member')`；组织 FK 到配置头；能力 FK 到目录；按组织隔离；`protected_for_admin` 的能力在 `role='admin'` 时必须是 `enabled=true`，由服务端事务与触发器共同保证 |
| `role_capability_change_events` | `id uuid`、`organization_id uuid`、`actor_id uuid`、`role text`、`capability_code text`、`before_enabled bool`、`after_enabled bool`、`reason text`、`config_version int`、`created_at timestamptz` | 只追加不更新；记录操作者、前后值、原因和组织；用于回放与审计 |

成员角色分配仍更新 `organization_members.role`，历史审计继续引用原成员、角色值与时间，不迁移到新角色 ID。角色变更、能力变更须在同一事务中提升组织配置版本并写入 `role_capability_change_events`；事务提交后下一次请求即按新配置授权。

## 3. 状态值与数据库表达

状态字段首版可采用 `text` + `CHECK`，避免 PostgreSQL ENUM 变更困难；稳定性验证后再决定是否使用枚举类型。建议值集中于领域层，并对迁移兼容性负责。

必须有数据库 `CHECK` 的基础条件：

- 数量、重量、尺寸、MOQ、税点不得为负；实体业务要求正值时必须大于零。
- `direction IN (-1, 1)`；`currency` 三位大写代码；时间有效期 `valid_to IS NULL OR valid_to > valid_from`。
- `estimated_or_actual` 限于 `estimated` / `actual`；状态值符合单据状态机允许集合。
- 订单级销售物流费用必须关联 `channel_order_id`；realFBS 销毁退货不得以触发器或默认值生成回库流水。

跨行分摊合计、库存不为负、订单/预留/库存流水的共同状态转换属于事务业务约束，单靠普通 CHECK 无法完成，应由领域服务事务执行并在唯一约束/锁上兜底。

## 4. 关键索引建议

| 查询/去重场景 | 索引 |
| --- | --- |
| 内部商品/SKU 搜索 | `(organization_id, product_code)`、`(organization_id, sku_code)` 唯一索引；名称可后续评估 trigram |
| 多店铺外部商品映射 | `(organization_id, channel_account_id, identifier_type, identifier_value)` 唯一索引 |
| 订单导入去重 | `(organization_id, channel_account_id, external_order_id)` 唯一索引 |
| SKU/地点库存查询 | `inventory_movements (organization_id, sku_id, stock_location_id, occurred_at)`；余额投影主键覆盖当前余额 |
| SKU 供应商报价 | `(organization_id, sku_id, status)`、`(organization_id, supplier_id, supplier_sku_code)` |
| 供应商名称去重 | `(organization_id, lower(btrim(name)))` 唯一，见 009 迁移 |
| 订单详情费用 | `(organization_id, channel_order_id, fee_type)` |
| 待处理任务/对账 | `(organization_id, status, created_at)`，按实际页面查询调整 |
| 大型历史流水 | 先用普通 B-tree；只有数据量与查询计划证明需要时，再评估按时间分区 |

不应过早对一百万行假设做复杂分区或创建泛化 JSON 索引。索引需通过代表性查询 `EXPLAIN` 与写入成本验证。

## 5. 迁移顺序与回滚策略

迁移文件按项目现有手工审阅流程另行生成，命名和执行说明在正式 SQL 中确定；每个脚本须具备对象存在性检查，并清楚区分可重复执行和一次性数据迁移。

| 阶段 | 建表内容 | 依赖/退出条件 |
| --- | --- | --- |
| M0 角色能力 | 能力目录、组织角色能力映射、角色能力变更事件；为已有组织初始化默认 Member 能力和 Admin 受保护能力 | 不改写 `organization_members.role` 与历史审计；1–3 名活跃 Admin 不变量可验证 |
| M1 主数据基础 | 编码配置、SPU 规格/图片引用、SKU（规格覆盖）、包装规格、供应商、1688 来源、供货关系和报价 | 复合租户 FK、按前缀/年度的唯一编码、并发序列设计通过评审 |
| M2 店铺映射 | 渠道账户、Listing、外部标识、Listing 组件 | 多 Ozon 店铺可重复外部值但账户内唯一 |
| M3 采购成本 | 采购单/行、供应商报价快照、收货、采购费用、数量分摊、采购批次 | 费用预估与实际区分；落地移动平均成本更新 |
| M4 库存内核 | 库存地点、流水、预留、余额投影、盘点 | 并发出库保护及流水重建验证通过 |
| M5 Ozon 销售履约 | 订单、订单行、订单驱动采购关联、履约单元/行、shipment、包裹、面单、物流段、退货 | API 同步与辅助 CSV/XLSX 幂等；缺货订单不产生负库存/超量预留；订单拆包不重复费用 |
| M6 费用对账 | 渠道费用、费用分摊、结算批次/行、导入任务/行结果 | 订单级物流按重量→金额→数量分摊，差额可追溯 |

前向迁移使用新增表和索引，不改旧的只读 Ozon 数据。若失败且尚无业务记录，可按迁移事务回滚新对象；一旦有业务记录，不执行删除/清空式回滚，改用向前兼容迁移修正。用户需在 Supabase Dashboard 手工执行经过审阅的正式 SQL；Agent 不通过数据库连接直接执行 DDL。

## 6. 安全与部署约束

- 建表脚本只作用于 `sellyond` 自有 schema；不得 `DROP`、重命名、修改或迁移 `public` 下原有 Ozon 选品表，也不得操作 `auth`/`storage`。
- 不给 `anon`、`authenticated`、`service_role` 授予业务 schema 的 Data API 访问；应用使用服务端标准 PostgreSQL 连接。
- 组织隔离依赖服务端认证成员关系、领域服务过滤、复合外键与测试验证；不能仅靠页面隐藏或不可猜测 UUID。
- 敏感来源链接不允许带 token/cookie；上传文件只存对象存储引用，不能将客户地址、API 凭证或供应商合同原文塞入审计日志。
- 全部写事务校验当前成员权限、组织归属、幂等键和单据状态；角色能力从服务端解析，不接受客户端传入的能力或角色作为授权依据。
- 能力变更事务提交后立即失效相关权限缓存；MCP 请求必须同时满足 OAuth scope 与当前组织角色能力。

## 7. 待评审事项

- 组织共同库存的店铺超卖策略及预留过期时间当前暂不实现；不启用自动预留过期，后续有实际运营数据再设计。
- 字段长度、数值精度和订单/文件数据保留期限的最终值已同意在实施前结合真实样本确定。
- 能力目录的首版编码清单、风险分级和 Admin 新能力的默认启用策略，需在实现前与 ADR 0022 对齐后冻结版本。

已确认的设计决策：产品净尺寸/净重默认落在 SPU，SKU 只保存实际变体差异覆盖，不建立 `source_spec` 历史表；编码按组织配置的前缀 + 年度 + 序列生成；报价税点只作为估算，实际费用录入一次；固定采购费用按采购订单总订购数量形成计划份额，分批收货时只将已收数量对应部分资本化，其余保持待分摊。

完成本稿评审后，才生成具体迁移 SQL。首个迁移阶段要由用户手工审阅并执行；之后针对真实 CSV/XLSX 样本形成 E2E，不把本设计稿视为实现或测试通过。
