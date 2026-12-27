# 跨境电商进销存领域模型与数据库设计 v0.1

> 本文中历史 Supabase/Auth 数据边界不适用于当前开发/测试运行时；200 使用本机 Node.js/Vite 与 PostgreSQL，见 Accepted [ADR 0044](../decisions/0044-local-postgres-development-and-test.md)、[ADR 0018](../decisions/0018-postgres-only-application-owned-identity.md) 与 [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md)。

- 状态：Draft，供业务与架构评审
- 日期：2026-11-22
- 基于：[跨境电商进销存系统需求 v0.2](cross-border-inventory-v0.2.md)
- 表级约束草案：[跨境电商进销存 PostgreSQL Schema 草案 v0.1](cross-border-inventory-postgres-schema-v0.1.md)
- 角色模型：固定 Admin/Member，成员单角色，Member 能力映射可配置；见 Accepted [ADR 0022](../decisions/0022-configurable-organization-roles.md)。
- 项目边界：[AGENTS.md](../../AGENTS.md)、[ADR 0015](../decisions/0015-writable-sellyond-schema-in-source-project.md)、[ADR 0018](../decisions/0018-postgres-only-application-owned-identity.md)
- 说明：这是领域和逻辑数据库设计，不是已批准 DDL；不代表已创建表或实现业务 API。

## 1. 设计目标与边界

本设计把组织主数据、店铺编码映射、采购、库存、销售履约、物流证据和费用结算落到一个可扩展的 PostgreSQL 关系模型。首期服务当前 Ozon realFBS，后续可增加同组织下的多家 Ozon 店铺以及 Amazon、TikTok Shop。

所有业务表都保存最近操作人 `last_actor_id`（关联 SellYond 用户）；系统/集成操作可为空，但必须保存操作来源并写审计记录。不可变库存流水等事件在创建时写入操作者 ID，后续不改写。

设计目标：

- 内部商品和 SKU 编码由 SellYond 按组织配置规则生成；平台编码保留原值并按店铺账户映射。
- 每个业务数据对象都有 `organization_id`；订单、Listing、外部编码和凭证均绑定具体 `channel_account`。
- 库存余额可以从不可变库存流水重建；预留、物流状态、销售确认和结算费用保持不同事实边界。
- 采购物流按采购数量分摊进入采购成本；销售物流按原始平台订单归集，不因拆单或包裹数量重复计费。
- 内部主数据支持网页维护；Ozon 官方 API 只读同步是渠道数据常用入口；CSV/XLSX 作为辅助的初始化/批量/异常处理入口。所有入口共用领域校验、授权、审计和幂等服务。
- 订单可先于采购存在。缺货订单进入待库存状态并关联采购需求；收货入库后才创建对应可用库存预留。
- 组合装/套装属于首版 P0，Listing 映射多个 SKU 组件并按组件数量履约扣减；不实现生产 BOM。
- 组织角色固定为 Admin/Member，一个成员只有一个角色；Admin 为不可停用的受保护角色，仅 Admin 可在系统能力目录内调整 Member 能力。角色、能力目录版本、配置版本和变更事件须按组织隔离并可审计。

本设计暂不定义最终 SQL 类型、索引的物理调优、具体 Ozon API 端点、会计科目或税务处理。实施前应先基于本稿评审，再拆分为可审阅的迁移脚本、领域服务和 E2E 场景。

## 2. 关系总览

```mermaid
erDiagram
  ORGANIZATION ||--|| ORGANIZATION_CODE_CONFIG : configures
  ORGANIZATION ||--o{ PRODUCT : owns
  PRODUCT ||--o{ SKU : has
  ORGANIZATION ||--o{ CHANNEL_ACCOUNT : operates
  CHANNEL_ACCOUNT ||--o{ CHANNEL_LISTING : publishes
  CHANNEL_LISTING ||--o{ LISTING_COMPONENT : maps
  SKU ||--o{ LISTING_COMPONENT : included_in
  ORGANIZATION ||--o{ SUPPLIER : owns
  SUPPLIER ||--o{ SUPPLIER_SKU : offers
  SKU ||--o{ SUPPLIER_SKU : sourced_as
  PURCHASE_ORDER ||--o{ PURCHASE_ORDER_LINE : contains
  CHANNEL_ORDER_LINE ||--o{ ORDER_SUPPLY_ALLOCATION : demand
  PURCHASE_ORDER_LINE ||--o{ ORDER_SUPPLY_ALLOCATION : supplies
  PURCHASE_ORDER ||--o{ PURCHASE_FEE : incurs
  PURCHASE_ORDER_LINE ||--o{ GOODS_RECEIPT_LINE : received
  GOODS_RECEIPT ||--o{ GOODS_RECEIPT_LINE : contains
  GOODS_RECEIPT_LINE ||--o{ PURCHASE_LOT : creates
  PURCHASE_FEE ||--o{ PURCHASE_FEE_ALLOCATION : allocated
  PURCHASE_ORDER_LINE ||--o{ PURCHASE_FEE_ALLOCATION : receives
  SKU ||--o{ INVENTORY_MOVEMENT : changes
  STOCK_LOCATION ||--o{ INVENTORY_MOVEMENT : located_at
  CHANNEL_ACCOUNT ||--o{ CHANNEL_ORDER : receives
  CHANNEL_ORDER ||--o{ CHANNEL_ORDER_LINE : contains
  CHANNEL_ORDER ||--o{ FULFILLMENT_UNIT : fulfills
  FULFILLMENT_UNIT ||--o{ FULFILLMENT_LINE : contains
  FULFILLMENT_LINE }o--|| SKU : maps_to
  FULFILLMENT_UNIT ||--o{ SHIPMENT : ships
  SHIPMENT ||--o{ SHIPMENT_PACKAGE : packages
  SHIPMENT_PACKAGE ||--o{ SHIPMENT_LEG : moves
  CHANNEL_ORDER ||--o{ CHANNEL_FEE : incurs
  CHANNEL_FEE ||--o{ FEE_ALLOCATION : allocated
  FULFILLMENT_LINE ||--o{ FEE_ALLOCATION : receives
  FULFILLMENT_UNIT ||--o{ RETURN_CASE : may_return
  SETTLEMENT ||--o{ SETTLEMENT_LINE : contains
```

## 3. 组织、内部编码与商品主数据

### 3.1 组织编码规则

`organization_code_config` 保存组织当前及历史编码规则版本，不承担商品主数据职责。商品编码直接从数据库当前日期生成年月片段，并从本组织已有商品编码计算下一个序号；不为商品年月序号单独维护编码表或月份配置列。

| 字段 | 逻辑含义 | 约束 |
| --- | --- | --- |
| `organization_id` | 所属组织 | 必填；一个组织一个当前生效版本 |
| `entity_type` | 供应商等使用配置表的编码实体 | 必填；商品编码不从该表读取或分配 |
| `format_template` | 配置表所管理编码的格式模板 | 不允许执行任意代码或表达式 |
| `prefix` | 配置表所管理编码的前缀 | 可为空；规则版本化 |
| `sequence_scope` | 配置表所管理编码的序号范围 | 按实体的配置规则递增 |
| `sequence_year` | 配置表所管理编码的年份 | 按服务端当前年份确定 |
| `next_sequence` | 下一个序号 | 通过事务/原子序列分配，防并发重复 |
| `sequence_width` | 序列补零宽度 | 正整数；变更仅影响后续编码 |
| `version` / `effective_at` | 规则版本与生效时间 | 历史版本保留 |
| `updated_by` / `updated_at` | 修改审计信息 | 必填 |

SKU 编码默认使用所属商品编码加连字符和商品内序号，例如商品编码为 `PD2026110001` 时，SKU 编码为 `PD2026110001-1`、`PD2026110001-2`。序号按商品独立从 1 递增，历史 SKU 编码保留；不另行消耗组织级商品编码序列。

商品编码默认采用 `PD + to_char(now(), 'YYYYMM') + 4 位序号`，例如 `PD2026110001`。保存时按组织和年月加事务锁，再从现有商品编码计算最大序号并加一；预览读取相同范围但不占用序号，若期间有其他商品保存，预览值可能随之变化。

编码生成和商品创建在同一事务内完成。并发创建时序列分配必须原子化；如果后续校验失败造成序号空缺可以接受，不能为了连续编号降低并发正确性。编码一旦分配就不可修改、不可复用；规则变更只影响新建记录。

### 3.2 商品与 SKU

| 实体 | 关键字段 | 唯一性/关系 |
| --- | --- | --- |
| `product` | `id`、`organization_id`、`product_code`、商品中文名称、品牌、类目、商品描述、产品长宽高、净重、规格单位/来源、状态、归档时间 | `(organization_id, product_code)` 唯一；系统按组织规则生成编码；产品物理尺寸/重量默认维护在 SPU；不采集多语言名称 |
| `product_media` | 商品、受控对象存储引用、媒体类型、顺序、替代文本、主图标记 | 商品可有多张图；不把图片二进制放入关系数据库 |
| `sku` | `id`、`organization_id`、`product_id`、`sku_code`、变体属性、条码、采购/库存单位、可选物理规格覆盖、状态、归档时间 | `(organization_id, sku_code)` 唯一；`product_id` 必须属于同一组织；默认继承 SPU 尺寸/净重 |
| `sku_packaging_spec` | SKU、包装方案、包装尺寸/毛重、包装数量、包装方式、有效时间 | SKU 可有多种包装方案；订单打包时保存采用方案快照 |
| `sku_identifier` | SKU、标识类型、标识值、来源、有效期 | 保存内部条码、供应商条码等辅助标识；按组织和类型约束冲突 |
| `supplier` | 组织、供应商编码、名称、币种偏好、交期说明、状态 | `(organization_id, supplier_code)` 唯一；供应商可供应多个 SKU |
| `supplier_source` | 供应商、来源平台、店铺/商家 ID、供应商主页链接、来源状态、核验时间 | 保存 1688 店铺等供应商来源；供应商可有多个外部来源 |
| `supplier_sku` | 供应商、内部 SKU、供应商货号、状态 | 表达供应关系；同一 SKU 可关联多家供应商，一个供应商也可供应多个 SKU |
| `supplier_offer` | `supplier_sku`、报价单价/币种、MOQ、报价有效期、物流费用模型/金额、物流时长、包装费、是否含税/税点、商品链接、来源凭据 | 每次报价形成独立版本；具体商品页链接绑定对应报价；不能覆盖已用于采购单的报价快照 |

商品 SPU 与 SKU 编码是 SellYond 内部标识，不复用 Ozon `offer_id`、`product_id`、平台卖家 SKU 或其他外部标识。名称、品牌等描述字段可维护；编码不因描述变化而变更。

### 3.3 商品属性归属

商品属性需要区分“商品共性”“可采购/销售变体”和“实际包装”。产品尺寸/净重默认放在 SPU，只有 SKU 变体实际规格不同才在 SKU 上填覆盖值；首版不建 `source_spec` 历史表，来源和测量时间与当前规格同存，订单/采购记录通过快照保留当时值。

| 信息 | 建议归属 | 示例/口径 |
| --- | --- | --- |
| 商品名称、俄文/中文名称、品牌、类目、描述 | `product` | 同一商品系列或基本商品的公共描述 |
| 主图、详情图 | `product_media` | 对象存储引用；可排序、设主图；Listing 图片另由渠道侧维护 |
| 颜色、尺寸款式、型号、销售变体 | `sku` 的结构化属性/受控属性值 | 只有影响采购、库存或售价的属性才拆为独立 SKU |
| 产品尺寸、产品净重 | `product`；必要时由 `sku` 覆盖 | 不含销售包装；SPU 保存默认值，变体确有不同才在 SKU 覆盖；记录单位、来源/实测时间 |
| 包装尺寸、包装毛重、包装数量/方式 | `sku_packaging_spec` | 包含包装材料；一个 SKU 可配置多种包装方案，打包单保存实际选用方案 |
| 供应商采购货号、供货价、MOQ | `supplier_sku` / `supplier_offer` | 供应商维度，可多家报价并保留历史有效期 |
| 物流费用、物流方式、预计物流天数 | `supplier_offer` | 报价时的供应商物流条件；实际采购物流账单仍记在采购费用单据 |
| 包装费用 | `supplier_offer` 或采购费用明细 | 报价中的单件包装报价与实际采购发生额分开保存 |
| 是否含税、税点 | `supplier_offer` | 每份报价记录是否含税；不含税时记录税点百分比；采购单冻结实际选择 |

物理尺寸/重量的值必须分别表示净产品与含包装规格，不使用含义模糊的单一 `weight` 或 `size`。默认单位建议长度使用 mm、重量使用 g；系统可展示换算值，但库存/物流计算统一使用规范单位并保留原值。

### 3.4 组织角色与能力

角色集合固定为 `admin`/`member`，不建立可编辑的角色主数据。成员唯一角色继续存放在应用现有 `organization_members.role`，服务端从已认证成员关系解析，不接受客户端自报。

| 信息 | 建议归属 | 口径 |
| --- | --- | --- |
| 成员角色 | `organization_members.role` | 每人一个角色；历史审计继续引用原成员、角色值与时间 |
| 系统能力目录 | `capability_catalog` | 系统级版本化；能力编码稳定，新增能力默认不扩大 Member 权限；`assignable_to_member=false` 只能由 Admin 使用，`member_configurable=false` 不能由 Admin 开关 |
| 组织能力配置头 | `organization_role_capability_configs` | 每组织一行，保存目录版本、单调递增的配置版本和最后操作者 |
| 组织能力映射 | `organization_role_capabilities` | 按组织 + 角色 + 能力保存启用状态和配置版本；Admin 受保护能力不可关闭 |
| 能力变更事件 | `role_capability_change_events` | 只追加；记录操作者、前后值、原因、配置版本和时间 |

Admin 的核心管理能力（成员管理、角色能力配置、组织基础设置）不可撤销；每个组织保持 1–3 名活跃 Admin，唯一 Admin 不能被降级、停用或退出。能力变更在事务提交后立即生效，服务端不得长期缓存旧权限；MCP 请求同时受 OAuth scope 与当前角色能力约束。

## 4. 渠道账户与外部编码映射

### 4.1 多店铺账户

`channel_account` 表示一个组织运营的一个平台店铺/站点账户。一个组织可以拥有多条 Ozon 账户记录；`platform_type` 不参与组织范围唯一约束。

| 字段 | 逻辑含义 | 约束 |
| --- | --- | --- |
| `id`、`organization_id` | 内部账户与租户 | 租户必填；所有关联对象核对相同组织 |
| `platform_type` | `ozon`、`amazon`、`tiktok_shop` 等 | 适配器枚举，不作为唯一键 |
| `account_name` | 用户可识别的店铺名称 | 组织内可重复与否由产品规则确定，建议要求清晰可区分 |
| `external_account_id` | 平台账户标识 | 可空；按平台/组织校验唯一性，不跨平台混比 |
| `marketplace` / `site_code` | 站点、市场或国家 | 适配器维度；可空，明确币种和时区 |
| `fulfillment_mode` | realFBS 等履约配置 | 配置值；不是渠道主表分叉 |
| `credential_ref` | 服务端密钥管理引用 | 不保存明文凭证 |
| `status` | `active`、`disabled` 等 | 禁用后禁止同步和新操作，历史记录保留 |

店铺停用不删除其 Listing、订单、费用、同步和审计历史。渠道账户只允许当前组织成员在服务端授权后访问；请求中的 `organization_id` 或 `channel_account_id` 不能自行证明访问权。

### 4.2 外部编码映射

推荐使用 `channel_listing` 保存平台商品身份，并以 `listing_component` 表示其内部 SKU 组成。外部标识类型可包括 `offer_id`、`product_id`、`variant_id`、`seller_sku`、`barcode` 等，但具体类型由适配器映射；不要把不同语义压成单一 `external_sku` 字段。

唯一性作用域：

```text
(organization_id, channel_account_id, identifier_type, identifier_value)
```

相同编码在两个 Ozon 店铺中允许各自映射；它们是两个不同外部身份。同一内部 SKU 可以在多个店铺各有不同 Listing 和外部编码。一个 Listing 可通过多个 `listing_component` 映射成套装；每个组件保留 SKU 与数量快照。

建议实体：

| 实体 | 作用 | 关键约束 |
| --- | --- | --- |
| `channel_listing` | 一个店铺中的平台商品/Listing | 组织、账户、外部商品/变体标识、标题、状态、原始来源；外部身份按账户唯一 |
| `channel_listing_identifier` | 存放多类型外部编码 | Listing、标识类型、原值、是否主标识、有效区间；不能跨账户误关联 |
| `listing_component` | Listing 到内部 SKU 的组成映射 | `(channel_listing_id, sku_id)` 有效期内唯一；数量大于零；校验两者属同一组织 |
| `listing_mapping_history` | 换绑或编码变更审计 | 旧/新 SKU、外部标识快照、操作者、时间、原因；历史订单不随之改变 |

如实施阶段使用单表存标识，应以 `(organization_id, channel_account_id, identifier_type, identifier_value)` 建唯一约束，并阻止一个 Listing 的标识被错误绑定到另一组织或店铺。

## 5. 采购与采购成本

### 5.1 采购单据

| 实体 | 作用 | 核心字段 |
| --- | --- | --- |
| `purchase_order` | 供应商采购单 | 组织、供应商、单号、币种、状态、日期、总额、创建人 |
| `purchase_order_line` | SKU 采购行 | 采购单、SKU、供应商 SKU、供应商报价版本、订购数量、采购单价、币种、已收数量、取消数量、单位、报价快照 |
| `goods_receipt` | 一次实际到货 | 采购单、地点、收货时间、状态、收货人、证据引用 |
| `goods_receipt_line` | 到货 SKU 数量和质量 | 收货行、采购行、实收/良品/破损/短装数量、差异原因 |
| `purchase_fee` | 采购物流、包装、开票等费用 | 采购单、费用类型、计价模式、原币金额、币种、汇率快照、是否纳入库存成本、证据与状态 |
| `purchase_fee_allocation` | 采购费用按数量分摊 | 费用、采购行、分摊数量快照、分摊金额、舍入差异 |
| `purchase_lot` | 实际采购批次分析 | 收货行、数量、货价与分摊成本快照、供应商、日期 |

### 5.2 供应商关系、报价和采购条件

供应商不直接作为 SKU 的单值字段。建议采用：

```text
supplier 1 ── N supplier_sku N ── 1 sku
supplier_sku 1 ── N supplier_offer
purchase_order_line ──引用──> supplier_offer（可选）
```

同一个 SKU 可由多家供应商供货，同一个供应商也能供应多个 SKU。`supplier_sku` 表示长期供货关系；`supplier_offer` 表示某个有效期内的一次具体报价/条件版本。采购单引用报价时复制价格条件快照，后续供应商改价不能改变历史采购订单。

`supplier_offer` 推荐至少保存：

| 字段组 | 字段/口径 |
| --- | --- |
| 货品价格 | 币种、含税/未税标记（若供应商提供）、采购单位单价、MOQ、阶梯价/最小起订量、有效起止时间 |
| 物流条件 | 物流方式、物流费用模型（免运/固定费用/按数量单价/按重量或体积报价/待核价）、报价金额和币种、预计工作日/自然日、起算节点、来源说明 |
| 包装条件 | 包装类型、是否含在单价、单件包装费及币种、包装数量/规格；不得与 SKU 的包装物理规格混为一项 |
| 税务条件 | 是否含税（含税/不含税）、税点（不含税时必填，百分比定点数）、报价方说明 |
| 来源与治理 | 报价来源/附件引用、录入人、录入时间、有效状态、版本号、备注 |

1688 链接分为供应商主页链接与具体商品链接：前者放 `supplier_source`，后者放 `supplier_offer`。必要时可在 `supplier_sku` 增加当前商品链接作为快捷入口，但历史报价必须保留各自链接。链接旁可保存页面/商品标题、1688 商品标识、人工录入或核验时间、来源方式和报价凭证引用，链接失效后仍可识别历史报价来源。

链接按外部不可信输入处理：仅允许 `http`/`https`；展示前验证协议和主机，拒绝 `javascript:`、`file:` 等协议；不得在链接中保存 API 凭证、登录 Cookie 或其他 secret。首版保存并允许授权用户打开来源链接，不默认抓取 1688 页面。

首版按原型采用“是否含税 + 税点”口径，不使用发票类型和开票加点（2026-11-23 用户确认）。是否含税保存在 `price_tax_mode`（`inclusive`/`exclusive`），税点保存在 `tax_rate_percent`，按百分数保存，例如 `3.00` 表示 3%，不能用字符串“三个点”参与计算。

报价层的税点只用于采购成本估算。采购单确认时必须记录采用的是否含税、税点、计算基数、计算金额以及供应商实际确认；已发生的采购发票金额和结算凭证作为实际费用单独录入。不得把税点估算和实际发票费用重复计入库存成本。

### 5.3 采购费用规则

- 采购物流费用按所选采购行的采购数量分摊。需明确一个费用覆盖多个采购单时，先由用户选择归属采购单/采购行，再在这些行间按数量分配。
- 报价中的供应商物流报价、单件包装费和税点估算是下单前的估算/采购条件，不直接形成已入账费用；实际发生额以采购费用明细或票据为准，只录入一次并保存与估算的差额。
- 若包装费/开票费按采购数量产生，按对应采购数量分摊到采购行；固定采购费用先按采购单总订购数量形成计划份额，分批收货时只将已收数量对应份额资本化，未收部分留在待分摊余额。计费口径不适用或计量单位不可比时必须明确选行/换算，不能静默平均。
- 分摊数量、计量单位、单价换算、费用币种和汇率在确认时冻结；单位不兼容或数量为零时阻止确认并进入差异处理。
- 采购物流的 SKU 级金额进入对应收货批次的 landed cost，再按移动加权平均更新 SKU 库存单位成本。
- 同一费用在导入重试时不得重复资本化；若实际账单晚于暂估，保留差异调整记录，不覆盖原始费用。
- 对已销售部分发生的采购成本补差，按明确成本调整流程计算影响；不得直接改历史库存流水或已结转 COGS。

采购数量分摊示例：同一采购费用 300 CNY，采购行 A 数量 20、B 数量 10，则在同一计量单位前提下分别分配 200 和 100 CNY。若不同商品计量单位不可比较，应要求统一换算或人工分配，不默认为一件等价。

## 6. 库存流水与成本层

### 6.1 账务实体

| 实体 | 作用 | 要点 |
| --- | --- | --- |
| `stock_location` | 办公室、在途、交接点、配送点等地点 | 组织内唯一编码；类型与国家/时区 |
| `inventory_movement` | 不可变库存事实 | 组织、SKU、地点、状态、数量、单位、方向、来源、幂等键、发生时间、操作者 |
| `inventory_balance` | 查询优化的余额投影 | 可重建，不可作为独立事实手工改写 |
| `inventory_reservation` | 订单/调拨预留 | SKU、地点、数量、来源订单、状态、过期/释放信息；不改物理库存 |
| `inventory_cost_layer` | 移动平均成本快照/余额 | SKU、成本币种、可计成本数量、单位成本、更新时间、版本 |
| `stocktake` / `stocktake_line` | 盘点快照和实盘 | 地点、SKU、账面数量、实盘数量、差异、审核和生成的调整流水 |

### 6.2 流水规则

- 库存数量使用定点数和明确单位；金额用定点数，禁止浮点金额。
- 内部地点间移动用成对的转出/转入记录并共用 transfer ID；总量保持不变。销售、损坏、销毁、丢失等明确减少数量。
- 订单预留影响可用量，不直接影响物理量。确认 OGL 交接时从办公室地点转到卖家控制的在途地点。
- 物流到达节点只更新物流事件。客户提货/妥投后确认销售出库和 COGS；平台打款是后续结算事实。
- 已售 realFBS 退货销毁不做库存回补；未售但仍在出库在途的商品确认销毁时用 `transit_writeoff` 核销在途数量。
- 每次库存写入在一个数据库事务中写入来源单据状态和流水；幂等冲突返回已有结果或清晰重复响应，不产生第二次库存影响。
- 流水不可物理删除和原位改写；更正使用反向流水和新的更正来源，并保留审计关系。

### 6.3 移动加权平均

首版按组织 + SKU 维护平均成本，不因店铺或销售渠道拆分库存单位成本。采购入库的加权成本计算概念为：

```text
新平均单位成本 = (入库前库存成本金额 + 本次入库可资本化成本金额)
                 / (入库前可计成本数量 + 本次入库数量)
```

执行要求：

- 入库前已有库存数量为零时，首批入库的可资本化成本作为新平均成本；数量与成本金额均需校验。
- 采购币种先按交易汇率折算为组织基准币 CNY，并保存原币金额、汇率、来源和折算金额快照。
- 销售出库按过账时移动平均单位成本结转 COGS，并保存单位成本快照；之后入库或费用补差不能静默重写已过账销售成本。
- 采购物流费用按采购数量分摊后进入本次可资本化入库成本；销售物流费用不进入平均库存成本。
- 期初库存使用人工审核的数量、单位成本和截止时间生成 opening movement；数据将在上线准备阶段录入。
- 并发收货/出库按 SKU 成本记录加锁或采用等价的串行化更新，确保不丢失成本更新且不产生负库存。

成本方法已由用户确认作为首版口径；精度、舍入位数、字段长度和历史数据/文件保留期限在实施前结合真实样本定值。组织级店铺共享库存的超卖策略和预留过期策略当前暂不实现。

## 7. 订单、履约、包裹与物流证据

| 实体 | 作用 | 核心关系 |
| --- | --- | --- |
| `channel_order` | 一个店铺收到的平台订单 | `channel_account_id` + 外部订单 ID 唯一；含币种、订单时间、原始/标准状态 |
| `channel_order_line` | 平台原始商品行 | 外部 Listing 标识快照、外部 SKU、数量、成交价格、币种 |
| `order_supply_allocation` | 订单需求与采购行关联 | 订单行、采购行、采购需求数量、已关联采购数量、已收数量和状态；关联不代表可用库存或已预留库存 |
| `fulfillment_unit` | 订单下的配送/履约单元 | 订单可以有一个或多个单元；外部履约号按账户唯一 |
| `fulfillment_line` | 履约单元中的 SKU 行 | 内部 SKU、Listing/SKU 映射快照、数量、价格和成本快照 |
| `shipment` | 卖家出库与履约上下文 | 履约单元、履约模板、状态、交接和完成时间 |
| `shipment_package` | 物理包裹及面单 | 外部包裹号、面单引用/版本、跟踪号、估算与平台重量、交接/接收时间 |
| `shipment_leg` | 单个物流段 | 起终地点、承运商、外部单号、状态、事件时间和来源 |
| `evidence_reference` | 对象存储文件或来源证据元数据 | 文件摘要、受控存储 key、来源类型、采集人/时间；禁止存 secret |

订单 ID、配送单/履约 ID、包裹 ID 含义不同，字段分别存储。一个订单拆成多个履约单元或物理包裹时，关系保留在同一个原始订单下。OGL 面单可更新版本，但重打面单不能新增订单、重复交接库存流水或重复物流费用。

重量应分别保存：

- `estimated_weight`、估算方法、记录来源、记录时间/操作者；这是我方估算值。
- `platform_weight`、平台原始单位、抓取批次、采集时间；字段可空，禁止用估算值填充。
- 订单或费用分摊引用使用确认时的重量快照；后续修正只用于差异分析，不自动重写已确认分摊。

OGL 接收事件至少保存事件时间（可为空）、时间精度、`source_type`（官方 API、卖家后台、人工证据）、`observed_at`、可信状态和证据引用。事件时间未知时状态为 pending confirmation；后续国际运输状态不能推断并回写接收时间。

## 8. 销售费用、采购费用与结算

### 8.1 销售物流费用按原始订单

`channel_fee` 对销售物流费用保存 `channel_order_id` 为主要计费归属；可选关联 fulfillment unit/package 仅用于说明账单细节，不能替代或复制订单归属。

- 一个原始 Ozon 订单无论商品数量、履约拆分和包裹数，销售物流费用只按订单聚合。
- 暂估费用、账单实际费用和差异作为独立版本/调整记录，保留来源和幂等键。
- 每个实际账单行关联原始订单 ID；若无法匹配则进入未匹配费用队列，不猜测分配到包裹。
- 订单有一个 SKU 时费用 100% 分配该 SKU；多 SKU 时使用可配置方法。需求当前建议按估算重量，缺失时按商品金额、再按数量；此顺序需产品最终确认。
- `fee_allocation` 保存每条 SKU 行的分摊权重快照、金额、币种和舍入差异；分摊合计必须与费用金额平衡。
- 同一个订单关联多个包裹时，不允许每个包裹都把整笔订单物流费作为费用重复录入。

### 8.2 平台结算

| 实体 | 作用 | 要点 |
| --- | --- | --- |
| `settlement` | 某店铺的结算周期或导入批次 | 必有 `channel_account_id`、币种、期间、来源和处理状态 |
| `settlement_line` | 平台结算原始行 | 原币金额、发生日期、类型、外部行 ID、订单/退款匹配关系和原始证据 |
| `channel_fee` | 经识别的经营费用/退款/赔付 | 可由结算行匹配产生，也可暂估；保留来源关联，不能丢弃原始行 |
| `fx_rate_snapshot` | 交易汇率快照 | 汇率值、币种、日期、来源；历史交易不随汇率表更新 |

同一外部结算行通过 `(organization_id, channel_account_id, external_line_id)` 幂等。无外部行 ID 时使用账期、原始文件摘要、行号和类型等组合键，记录其幂等策略。

## 9. 导入与同步元数据

| 实体 | 作用 | 核心字段 |
| --- | --- | --- |
| `import_job` | CSV/XLSX 导入任务 | 组织、数据域、文件引用/摘要、操作者、状态、统计、错误报告引用 |
| `import_row_result` | 每行校验与处理结果 | 文件行号、外部 ID、校验状态、错误码、目标记录、幂等键 |
| `integration_sync_run` | Ozon API 同步批次 | 店铺账户、数据域、版本、游标、水位线、成功/失败/部分状态 |
| `external_record`（可选） | 去重保存外部原始记录索引 | 店铺账户、数据域、外部 ID、observed/imported 时间、原始证据引用 |
| `audit_event` | 关键操作审计 | 组织、操作者/客户端、动作、对象、结果、时间、摘要；不得包含凭证原文 |

导入应遵循“上传 → 预览/映射 → 校验 → 用户确认 → 事务化提交 → 行级结果”。同文件重试须命中幂等键。大批量导入采用后台任务，限制文件大小、行数、并发和重试次数。原始文件保存在受控对象存储，业务库保存摘要及受控引用。

网页维护内部主数据，Ozon 只读 API 作为常用渠道同步；CSV/XLSX 导入用于初始化、批量维护和异常补录。网页、导入/API 适配器均复用相同领域服务和幂等规则；外部适配器不得直接写库存表或绕过授权服务。

## 10. 多租户与数据库约束

### 10.1 租户关联

- 所有业务表包含 `organization_id NOT NULL`，包括明细表、导入结果、费用分摊、状态事件和证据元数据。
- 所有父子关系使用复合外键思路校验 `(organization_id, parent_id)`，防止跨组织引用；实现时需确认 PostgreSQL 复合唯一约束与 FK 的一致性。
- 关联店铺的对象同时保存 `channel_account_id`；服务端从会话成员关系解析组织并校验店铺归属。
- 系统级管理身份不能读取租户商品、采购、订单、库存或费用业务数据。
- RLS/数据库角色和服务层授权须共同验证；应用级查询仍须显式组织过滤，不能把租户隔离只交给 UI。

### 10.2 唯一约束、索引与删除策略

建议的逻辑唯一键：

| 对象 | 唯一键 |
| --- | --- |
| 商品 | `(organization_id, product_code)` |
| SKU | `(organization_id, sku_code)` |
| 店铺账户 | `(organization_id, id)`；允许同组织多个相同平台账户 |
| Listing 外部标识 | `(organization_id, channel_account_id, identifier_type, identifier_value)` |
| 订单 | `(organization_id, channel_account_id, external_order_id)` |
| 履约单元 | `(organization_id, channel_account_id, external_fulfillment_id)` |
| 库存流水 | `(organization_id, idempotency_key)` |
| 费用账单行 | `(organization_id, channel_account_id, external_bill_id, external_line_id)` |
| 库存余额投影 | `(organization_id, sku_id, location_id, stock_status, unit)` |

主要查询索引覆盖组织范围、SKU、店铺、状态和时间范围；复合索引次序以实际查询计划和容量测试确认。任何唯一约束必须包含组织边界或由数据库关系证明父子组织相同。

被业务或审计引用的组织、成员、角色、商品、SKU、渠道账户、库存地点和单据均不得物理删除/级联删除。采用 `status`、`archived_at`、`disabled_at` 停用，并保留历史外键。

## 11. 关键事务与状态转换

### 11.1 创建商品/SKU

1. 服务端授权并解析当前 `organization_id`。
2. 在同一数据库事务读取/原子递增按组织、实体类型、前缀和年度拆分的编码序列。
3. 按当前有效规则生成 `product_code` 或 `sku_code`。
4. 插入商品或 SKU、编码规则版本快照和审计事件。
5. 唯一约束冲突时回滚并返回可重试错误，不能静默改成外部编码。

### 11.2 订单导入与订单预留

1. 外部订单按店铺账户和外部订单 ID 幂等 upsert 原始快照。
2. 按 `(channel_account_id, external_listing_identifier)` 查找映射，并锁定该次订单行内部 SKU/套装组成快照。
3. 映射缺失、冲突或跨组织时保存为异常待处理，不生成库存预留。
4. 对每条订单行检查可用库存；可用数量建立 reservation，缺货部分保持 `awaiting_stock`，不创建超出可用库存的预留。
5. 缺货行可创建订单需求并通过 `order_supply_allocation` 关联采购单行；采购单和订单行可多对多关联并保留数量快照。
6. 收货事务生成实际库存后，再按库存可用量对待库存订单建立 reservation；采购到货不能自动生成发货流水。
7. 重试同一外部订单不得再扣可用库存或生成第二份预留/采购关联。

### 11.3 OGL 交接与销售

1. 面单、包裹和实际打包数量通过验证后才能确认交接。
2. 事务内确认 reservation、生成办公室转出和在途转入流水，并保存交接来源/操作者。
3. 国内/国际物流事件更新 shipment leg；OGL 接收时间缺失仍待确认。
4. 客户提货/妥投事件使在途转出，生成销售出库流水和过账时 COGS 快照。
5. 平台结算稍后匹配收入、佣金、订单销售物流、退款和赔付；不回写库存数量。

### 11.4 采购收货及费用分摊

1. 校验收货数量、采购行余量、单位、仓库和授权。
2. 采购物流费用按采购数量分摊到指定采购行；校验费用总额、币种、计量单位、分摊总和及幂等键。
3. 同一事务写收货单、库存入库流水、采购 lot、费用分摊及移动平均成本变更。
4. 事务失败时不允许只写库存或只写成本；重试不得重复入库或资本化。

## 12. 错误语义与领域服务边界

建议服务层错误码（HTTP 映射由 API 层定义）：

| 错误码 | 语义 |
| --- | --- |
| `organization_access_denied` | 当前用户不能访问目标组织；不透露跨组织对象是否存在 |
| `channel_account_not_accessible` | 店铺不属于当前组织或已禁用 |
| `external_identifier_conflict` | 店铺内外部编码已绑定其他有效映射 |
| `sku_mapping_missing` / `sku_mapping_ambiguous` | Listing 未映射或匹配冲突 |
| `insufficient_available_stock` | 库存不足，未创建部分流水 |
| `idempotency_conflict` | 幂等键对应不同请求内容；同内容重试返回既有结果 |
| `invalid_state_transition` | 单据状态不能执行目标动作 |
| `allocation_basis_invalid` | 分摊数量/重量/金额无效或单位不兼容 |
| `evidence_required` | 当前动作缺少业务要求的证据 |

领域服务负责库存、成本和状态机规则。HTTP、CSV/XLSX 适配器与后续 MCP 只负责类型校验、认证上下文、请求去重和服务调用；都调用相同的领域服务，不能各自重写记账逻辑。

## 13. API 契约草案

以下是资源语义草案，不绑定最终 URL 或 REST/内部命令格式：

| 用例 | 输入重点 | 输出重点 | 权限 |
| --- | --- | --- | --- |
| 创建商品/SKU | 名称、属性、父商品、请求幂等键 | 内部编码、规则版本、状态 | `master_data.manage` |
| 更新编码规则 | 商品/SKU 规则模板、序列配置、预览样例 | 新版本号、生效时间、冲突检查 | `settings.manage` |
| 创建店铺账户 | 平台类型、账户名称、市场、履约配置、凭证安全引用 | 内部账户 ID、脱敏状态 | `channel_account.manage` |
| 建立 Listing 映射 | 店铺、外部标识类型和值、内部 SKU 组件及数量 | 映射 ID、校验摘要 | `master_data.manage` |
| 导入订单 | 店铺、外部订单数据、幂等键 | 创建/重复/异常数量及错误行 | `sales.import` |
| 确认采购收货 | 采购单、实收行、采购费用项、幂等键 | 库存流水、费用分摊、成本快照 | `purchase.manage` |
| 确认 OGL 交接 | 订单、包裹、面单引用、数量、证据 | 交接流水、待确认时间状态 | `sales.manage` |
| 导入订单物流费 | 店铺、原始订单 ID、实际/暂估金额、账单行 ID | 费用与 SKU 分摊/异常状态 | `settlement.manage` |

所有请求不接收可信的 `organization_id` 来决定权限；租户从认证会话和成员关系取得。写入支持 `Idempotency-Key` 或等效业务键，服务端验证作用域和请求摘要。

## 14. 迁移与实施分段

0. **角色能力基础**：能力目录、组织角色能力映射和能力变更事件；保持 `organization_members.role` 与历史审计不变。
1. **表结构基础**：组织编码配置、商品/SKU、渠道账户、外部标识映射、供应商/仓库；为所有表加租户键、唯一键和审计字段。
2. **采购与库存内核**：采购单、收货、数量分摊、库存流水、余额投影、移动平均成本和期初余额导入。
3. **Ozon 渠道同步与履约**：网页主数据管理、Ozon 只读 API 同步、Listing 映射审阅、订单/履约/包裹/面单、预留与 OGL 交接；CSV/XLSX 为辅助入口。
4. **费用与退货**：订单级销售物流、按 SKU 的费用分摊、结算导入、平台销毁退货、退款/赔付对账。
5. **自动同步**：基于当前模型增加 Ozon 只读 API 适配器；通过用户指定的官方文档和账户权限验证字段与版本。

每一步先执行本地隔离和历史数据边界复核；数据库迁移只作用于 SellYond 自有 schema/表，不修改既有只读 Ozon 业务表或 Supabase Auth 数据。每项功能实施前需补充真实入口 E2E，覆盖租户边界、幂等和关键状态转换。

## 15. 尚待确认

- Ozon 账单是否稳定提供原始订单 ID 和明细行号；暂估与实际费用如何自动匹配。
- OGL 接收时间的 API/后台来源、精度和可信等级。
- 移动平均成本补差对已售 COGS 的处理。
- 多店铺共同库存的超卖策略和预留过期时间已明确暂不实现；需要实际运营数据后再设计。
- 角色能力目录的首版编码清单、Admin 受保护能力的最终范围，以及能力目录升级时 Admin 新能力的默认策略，需在实施前细化（ADR 0022 已固定角色集合与生效规则）。

已确认的补充口径：多 SKU 销售物流费按估算重量 → 商品金额 → 数量分摊；不含税报价按税点估算开票费用，实际费用录入一次且报价估算不直接入账；固定采购费用先按采购订单总订购数量分摊，部分收货时只资本化已收数量对应份额，未收份额留在待分摊余额。

本稿完成业务对象和逻辑约束，不再新增角色模型 ADR（已由 ADR 0022 定案），也不实施数据库迁移。评审通过后，再据此形成具体 schema、迁移计划、API 契约和首批 E2E 测试清单。
