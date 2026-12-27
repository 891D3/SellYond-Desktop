# SellYond 采购管理模块 PRD v0.2

- **文档状态**：Reviewed Baseline（已落实项目负责人五项答复与 1688 真实样例验证，可进入开发经理技术评审与批次排期）
- **关联立项**：Item 159（采购管理需求梳理、1688 样例验证与方案定稿）
- **基线仓库**：`/home/developer/workspace/SellYond`（基线 `main`）
- **需求提出人与审核人**：项目负责人
- **编写人**：产品经理
- **编写日期**：2026-12-15
- **产品定型**：可演进多租户 SaaS · 业务型管理软件 · 模块级迭代需求（不涉及 AI 功能）

### 版本变更记录

| 版本 | 日期 | 修改人 | 变更内容 | 变更原因 | 审核人 |
| --- | --- | --- | --- | --- | --- |
| v0.1 | 2026-12-15 | 产品经理 | 初稿产出：覆盖 1688 导入、用途区分、主数据混合关联、MWAC 成本记账、交互规范与自动化验收标准 | Item 159 立项启动采购管理模块 | 项目负责人（已复核并给出 5 项决策） |
| v0.2 | 2026-12-15 | 产品经理 | 1. **完成 1688 真实样例（`1688-orders-sample.xlsx`）6 项核对与格式修正**：锁定 50 列结构、38 列纵向合并单元格订单头、`Offer ID + SKU ID` 行级唯一键、Excel 1900 日期序列值、`H` 列外平台隐含优惠（`实付款 < 货品总价 + 运费 + 涨价折扣`）与 `交易关闭` 自动归档规则；<br>2. **移除写供应商参考报价**：关联 SKU 仅记 `external_sku_mapping_memory` 映射，绝不写入或覆盖 `supplier_offers`；<br>3. **确认混采运费口径**：默认按折后净货款金额比例分摊，收货前可切按数量；<br>4. **调整实施分期**：Phase 1 聚焦 1688 闭环；Phase 2 **仅包含厂家直采手工建单**；PDD 适配与库存/财务深水区放 Phase 3 暂不考虑；<br>5. **新增完整「收货确认」环节**：设计实收数量与实收规格人工二次录入交互、少到/多到/错规格/破损差异处理规则、分批资本化与 MWAC 批次联动、以及在途/待收货三维度状态模型；<br>6. **强化验收标准**：新增「重复导入零重复入账」、样例合并/隐含优惠解析、只记映射不写报价及收货差异量化 AC。 | 落实负责人五项答复与真实样例实测结果 | 待开发经理技术评审与排期 |

### 术语与缩略语表

| 术语/缩略语 | 定义与在 SellYond 中的口径 |
| --- | --- |
| **MWAC（移动加权平均成本）** | Moving Weighted Average Cost；每次确认收货入库或成本调整后重算 SKU 单位成本：`新单位成本 = (入库前总成本 + 本次入库可资本化成本) / (入库前可计成本数量 + 本次入库良品数量)`。 |
| **Lot（采购成本批次）** | 单次确认收货行对应的物理采购来源记录（含供应商、1688 链接、实收 SKU、入库单价与剩余参考量），用于退货原批次溯源与单价波动分析。 |
| **Ledger（不可变成本流水）** | `inventory_cost_ledger`；只追加（Append-Only）的成本账本记录，禁止更新和删除，支持任意时间点余额重建与审计对账。 |
| **COGS（已售商品成本）** | Cost of Goods Sold；未来 Phase 3 销售出库过账瞬间按当时 MWAC 锁定的单品成本。 |
| **Offer ID / SKU ID** | 1688 导出表 `Y` 列与 `Z` 列直接给出的平台商品 ID（12 位数字文本）与规格变体 ID（13 位数字文本）；组合 `(Offer ID, SKU ID)` 在实测样例同一订单内 100% 唯一。 |
| **`unclassified`（待判定）** | 采购明细行导入/建单后的默认初始用途状态；**仅用于判定采购单业务归属正确与否（跨境备货 vs 自用）**，系统阻止该状态进入收货确认与成本记账，且判定为跨境备货后仍需后续人工输入实际到货数量与规格方可入账。 |
| **在途 / 待收货（`pending_receipt`）** | 已确认为 `cross_border_stock` 且已关联内部预期 SKU、但尚未完成全部实物收货确认的状态；包含待卖家发货与物流在途阶段，不进入 `sku_cost_balances`。 |
| **隐含平台优惠（`implicit_discount`）** | 实测发现 1688 平台红包/跨店满减/立减等买家侧优惠不写入 `涨价或折扣(元)`（`H` 列），而是体现为 `(货品总价 + 运费 + 涨价折扣) - 实付款 > 0` 的差额。 |
| **`unabsorbed_variance`（未吸收成本差异）** | 已入库商品部分或全部售出后，发生仅退款/成本补差且剩余在库成本余额不足以全额冲减时，超出部分进入该差异科目，供后续财务模块核销。 |

- **前置参考**：
  - [SellYond 项目约定 (`AGENTS.md`)](../../AGENTS.md)
  - [跨境电商进销存领域模型与数据库设计 v0.1](../requirements/cross-border-inventory-domain-model-v0.1.md)
  - [组织角色能力目录 v2](../system-framework/role-capability-catalog-v0.1.md)
  - [SellYond UI 设计标准 v1.0](../system-framework/ui-design-standard-v1.0.md)
  - 现存实现参考：`apps/server/src/catalog-service.ts`、`apps/server/src/ozon-products-service.ts`、`apps/web/src/features/product-master-data/`、`supabase/manual/005-role-capabilities.sql`、`supabase/manual/006-inventory-master-data.sql`

---

## 0. 结论先行：核心方案决策一览（已确认定稿）

| 决策议题 | 最终方案结论（含 v0.2 变更标注） | 核心依据 |
| --- | --- | --- |
| **1. 采购来源与交付节奏** | **Phase 1 聚焦 1688 导出（`.xlsx`/`.csv`）解析导入至成本记账闭环**；**Phase 2 仅包含厂家直采手工建单**；**PDD 适配与库存/财务深水区放 Phase 3、暂不考虑**。（已按负责人答复 #4 调整） | 先跑通最高频的 1688 导入与精确成本记账闭环；Phase 2 收敛为单一“厂家直采手工建单”降低并行复杂度。 |
| **2. 用途区分与收货分离** | 用途区分「待判定 (`unclassified`)」**仅判定该采购单业务归属正确（跨境备货 vs 自用）**；判定为跨境备货且关联 SKU 后进入「待收货/在途」，**实际到货数量与规格必须由收货确认环节再次人工输入并核验**。（已按负责人答复 #5 新增） | 1688 订单存在卖家未发货/在途、少发/多发、错发规格等实物差异，不可用“用途确认”代替“实物验收”。 |
| **3. 1688 样例格式锁定** | 基于真实样例 `1688-orders-sample.xlsx` 完成核对：采用 **38 列纵向合并单元格订单头 + 12 列明细行**、`Offer ID + SKU ID` 唯一行键、Excel 1900 序列日期解析、以及**按实付款核算隐含平台优惠**。（v0.2 实测修正） | 修复了原假设“每行重复订单头、无 OfferID、优惠全在 H 列”的 4 项偏差，防止金额倍增或虚高入账。 |
| **4. 商品主数据关联** | **「三级自动候选匹配 + 人工确认」混合模式**，基于 `(supplier_id, Offer ID, SKU ID)` 精确记忆；**仅记映射（`external_sku_mapping_memory`），绝不写入或覆盖供应商档案参考报价（`supplier_offers`）**。（已按负责人答复 #3 移除报价回写） | 复购精确匹配率高且防串货；不自动写 `supplier_offers` 避免污染手工维护的标准供应商报价库。 |
| **5. 混采运费与优惠分摊** | 采购运费默认纳入库存成本，多行混采默认**按折后净货款金额比例分摊**（收货确认前可切换为按数量分摊）；同单含自用行时自用份额隔离；分批到货按实收比例资本化；短装关闭余量时未退运费由实收良品吸收。（已按负责人答复 #2 确认） | 防止低价配件与高价主货同单分摊失真，并确保平台隐含优惠不被虚高计入库存成本。 |
| **6. 重复导入幂等保障** | 两层硬幂等：**导入层**跳过未变更快照、更新外部状态时不覆盖人工已判用途/关联/收货数据；**入账层**永不因重复导入触发二次收货或成本流水，实现**重复导入零重复入账**。（已按负责人答复 #1 强化） | 应对高频导出时间窗重叠与重复导入同一文件的日常操作。 |
| **7. 权限与多租户边界** | 复用已冻结的 `purchase.view` / `purchase.edit` 能力编码（新迁移脚本升级至 `catalog_version = 3` 激活）及全表 `organization_id` 复合外键租户隔离。 | 严格符合 `AGENTS.md` 与 `ADR 0022`、`006-inventory-master-data.sql`（`v2` 已被 `catalog.*` 占用）。 |

---

## 1. 业务背景、产品定位与范围边界

### 1.1 业务背景与痛点
当前 SellYond 已完成组织权限、商品主数据、供应商主数据、店铺主数据及 Ozon 在线商品同步的基础框架，但尚未打通上游采购与成本链路。实际业务中存在以下核心痛点：
1. **数据散落、重复导出频繁**：采购主要在 1688.com 发生，业务人员常按时间窗口反复导出订单 Excel，文件间订单大概率重叠，必须具备可靠的幂等去重能力，避免重复导入导致重复建单或重复入账。
2. **个人自用与跨境采购混杂**：同一 1688 账号同时包含自用与跨境备货采购，需先人工甄别用途，将自用彻底隔离于跨境库存与成本之外。
3. **下单明细与实物到货存在偏差**：1688 导出表只反映下单快照，不反映实际签收时是否少发、多发、错发规格或运输破损。必须将“确认订单正确（用途判定）”与“实物到货核验（实收数量与规格人工录入）”解耦。
4. **平台优惠隐含在实付款与单品映射断层**：1688 平台红包/立减不会出现在 `涨价或折扣(元)` 列，直接按单价×数量记账会虚高成本；且需要借助导出自带的 `Offer ID` 与 `SKU ID` 稳定映射至内部 `PD...` 商品与 SKU，形成可对账的移动加权成本（MWAC）账本。

### 1.2 产品定位
> **一句话定位**：为使用 SellYond 的跨境电商负责人及团队（当前以负责人单人全权操作为主，底层原生支持多租户组织协作），提供**1688 采购单幂等导入、自用/跨境用途人为甄别、SKU 混合匹配（只记映射不写报价）、到货实收数量与规格二次人工核验、以及基于移动加权平均的可对账成本记账**工作台，打通“采购源头 → 实物验收 → 商品 SKU → 成本账本”的关键闭环。

### 1.3 模块范围与上下游边界

```mermaid
flowchart LR
  subgraph 上游来源
    A1["1688 导出文件 XLSX/CSV (Phase 1)"]
    A2["厂家直采手工建单 (Phase 2)"]
    A3["PDD 导出适配 (Phase 3 暂不考虑)"]
  end

  subgraph 本模块：采购管理
    B1["解析导入与两层幂等校验"]
    B2["用途人工区分: 判定单据正确"]
    B3["SKU 关联 (只记映射不写报价)"]
    B4["待收货/在途池"]
    B5["收货确认: 人工输入实收数与规格 + 差异处置"]
    B6["分摊计算 + MWAC 批次与不可变账本"]
  end

  subgraph 现有与下游模块
    C1["商品主数据 / 供应商主数据 (已有)"]
    C2["Ozon 在线商品 / 订单履约 (已有/后续)"]
    C3["库存内核模块 (Phase 3)"]
    C4["财务与毛利核算模块 (Phase 3)"]
  end

  A1 --> B1
  A2 -.-> B1
  A3 -.-> B1
  B1 --> B2 --> B3 --> B4 --> B5 --> B6
  B3 <-->|"只读查 SKU; 沉淀映射/新建待补商品 (不写报价)"| C1
  B6 -->|"输出 SKU 当前单位成本"| C2
  B5 -.->|"Phase 3 对接 goods_receipt / movement"| C3
  B6 -.->|"Phase 3 提供流水/批次/COGS/差异明细"| C4
```

| 边界归属 | 包含内容 | 明确不包含 / 交接给上下游 |
| --- | --- | --- |
| **本模块负责（Phase 1）** | 1688 导出解析（支持纵向合并单元格与隐含优惠拆算）及预览；两层幂等去重；采购单/明细行与在途状态管理；用途区分（待判定/跨境备货/自用）；SKU 映射记忆（不写供应商报价）与快捷新建待补资料商品；**收货确认（逐行手工录入实收数量与规格、少到/多到/错规格/破损差异处理）**；混采运费按折后金额/数量分摊；已入库退货/仅退款冲减；MWAC 计算、批次表与不可变成本流水账本。 | **不自动写入或覆盖 `supplier_offers` 供应商参考报价**；不重复维护商品物理规格、图片库、包装方案；Phase 1 不包含厂家直采手工建单（Phase 2）与 PDD 适配（Phase 3）；不实现多仓库调拨/库位盘点/销售 COGS 结转（Phase 3 由库存与财务模块承接）。 |

### 1.4 用户角色与页面级权限矩阵
- **当前实际使用形态**：负责人单人操作（作为组织 `Admin`，拥有全部能力）。
- **权限模型兼容性**：遵循 `role-capability-catalog-v0.1.md` 与 `supabase/manual/005-role-capabilities.sql`、`006-inventory-master-data.sql`：
  - 因 `catalog_version = 2` 已用于激活 `catalog.view` 与 `catalog.edit`，本模块新迁移脚本须将 `catalog_version` 升级至 **`3`**，激活 `purchase.view`（risk: `low`，Member 上线默认 `true`）与 `purchase.edit`（risk: `high`，Member 上线默认 `false`），并为已有组织按默认策略补齐映射。
  - **租户授权原则**：所有 API 均从服务端认证会话解析 `organization_id` 与能力集合，绝不信任客户端参数自报的 `organization_id`。平台级 `SystemManager` 严禁读取或修改任何租户的采购单据与成本账本数据。

#### 角色-页面-操作元素权限矩阵

| 页面 / 功能区域 | 页面元素 / 操作动作 | 组织 `Admin` | `Member`（含 `purchase.view` + `purchase.edit`） | `Member`（仅 `purchase.view`） | `Member`（无 `purchase.*`） |
| --- | --- | --- | --- | --- | --- |
| **导航与入口** | 侧栏「采购管理」菜单分组 | 可见 | 可见 | 可见 | 隐藏（直接 URL 访问提示无权限） |
| **采购单据** | 查看采购单列表、明细、在途余量、1688 拼装链接与自用归档 | 允许 | 允许 | 允许 | 拒绝（403） |
| **采购单据** | 标记/批量修改「用途」（未入账行） | 允许 | 允许 | 隐藏/禁用（403） | 拒绝（403） |
| **采购单据** | 关联 SKU 抽屉绑定 / 记住映射 / 新建主数据草稿 | 允许（新建商品需同时校验 `catalog.edit`） | 允许（新建商品需同时校验 `catalog.edit`） | 隐藏/禁用（403） | 拒绝（403） |
| **采购单据** | **收货确认**（录入实收数量与规格、处置差异、切换运费分摊、过账入库） | 允许 | 允许 | 隐藏/禁用（403） | 拒绝（403） |
| **采购单据** | 已入账单据改标冲减 / 退货冲减 / 退款补差 | 允许 | 允许 | 隐藏/禁用（403） | 拒绝（403） |
| **采购导入** | 上传 1688 文件、调整列映射、确认入库 | 允许 | 允许 | 隐藏/禁用（403） | 拒绝（403） |
| **采购导入** | 查看历史导入批次与下载错误报告 | 允许 | 允许 | 允许 | 拒绝（403） |
| **成本账本** | 查看 SKU 移动加权成本、批次及不可变流水、导出 CSV | 允许 | 允许 | 允许 | 拒绝（403） |

### 1.5 功能架构与端覆盖清单

```mermaid
flowchart TB
  NAV["侧栏一级分组：采购管理"]
  NAV --> P1["页面 1：采购单据 (#procurement-orders)"]
  NAV --> P2["页面 2：采购导入 (#procurement-import)"]
  NAV --> P3["页面 3：成本账本 (#procurement-cost-ledger)"]

  P1 --> P1A["快捷状态 Tabs (待判定/待关联/待收货在途/部分收货/已完成/已关闭/自用)"]
  P1 --> P1B["多选批量处理 (批量标用途/批量确认推荐SKU)"]
  P1 --> P1C["SKU 关联抽屉 (OfferID+SKUID精确记忆/搜索/新建待补商品)"]
  P1 --> P1D["收货确认工作台 (实收数量与规格人工录入/差异处置/分摊预览)"]
  P1 --> P1E["售后冲减弹窗 (退货/仅退款/改标红字冲减)"]

  P2 --> P2A["1688 四步导入向导 (上传/映射/校验预览/幂等入库)"]
  P2 --> P2B["导入批次历史与失败行报告下载"]

  P3 --> P3A["SKU 当前移动加权成本总览与批次抽屉"]
  P3 --> P3B["不可变成本流水明细与对账导出"]
```

| 子模块 | 页面名称 | 桌面 Web | 移动 Web（响应式） | MCP 适配规划 | 交付批次 |
| --- | --- | --- | --- | --- | --- |
| 采购单据 | `#procurement-orders` | 完整工作台（冻结列表格 + 抽屉 + 收货核验工作台） | 支持查看列表、切换用途、抽屉关联；复杂批量收货提示桌面端 | Phase 2+ 可按需开放只读查询 | Phase 1 |
| 采购导入 | `#procurement-import` | 四步导入向导与失败报告下载 | 支持查看导入历史，文件上传推荐桌面端 | 不通过 MCP 传大文件 | Phase 1 |
| 成本账本 | `#procurement-cost-ledger` | 总览 Tab + 流水 Tab + CSV 导出 | 响应式横向滚动查看与只读核对 | Phase 3 按财务/库存权限开放 | Phase 1 |

---

## 2. 核心业务流程与数据建模

### 2.1 端到端主业务流程

```mermaid
flowchart TD
  S["开始：获取 1688 导出文件 (.xlsx/.csv)"] --> U["上传文件并解析预览（含合并单元格展开与隐含优惠拆算）"]
  U --> V{"校验与幂等检查"}
  V -->|"文件格式错/缺必选列"| E1["阻断并聚焦错误汇总提示"]
  V -->|"合法行 / 状态更新行 / 重复跳过 / 失败行"| P1["预览页标注各行处理状态"]
  P1 --> C1["用户确认导入（可选在预览快捷标记用途）"]
  C1 --> DB["写入/更新采购单头与明细行：<br/>交易关闭单自动归入「已关闭」；其余默认用途 = 待判定 unclassified"]
  DB --> D1{"步骤 1：人工区分用途（仅判定采购单正确）"}
  D1 -->|"设为 自用 personal_use"| PU["归入「自用归档」<br/>不关联 SKU、不入库存、不计跨境成本"]
  D1 -->|"设为 跨境备货 cross_border_stock"| M1{"步骤 2：SKU 关联检查"}
  M1 -->|"Level 1 精确命中"| M2["一键/批量确认绑定 expected_sku_id<br/>（只记映射记忆，不写供应商报价）"]
  M1 -->|"Level 2/3 需确认或未匹配"| M3["关联抽屉：选已有 SKU 或「新建待补资料商品」并回绑"]
  M2 --> R0["进入「待收货 / 在途」池（未入账，in_transit_qty = ordered_qty）"]
  M3 --> R0
  R0 --> R1["步骤 3：货物到达后打开「收货确认工作台」"]
  R1 --> R2["逐行人工核对并输入：<br/>1. 实收良品数 + 破损数<br/>2. 实收规格/actual_sku_id"]
  R2 --> R3{"是否与订单一致？"}
  R3 -->|"一致"| R4["确认运费分摊方式并预览入库后 MWAC"]
  R3 -->|"少到 / 多到 / 错规格 / 破损"| R5["选择差异处置规则：<br/>分批待补发 / 短装关闭余量 / 超收免费摊薄或补差或拒收 / 错规格改收actual_sku或拒收"]
  R4 --> L1["同一数据库事务（带 Idempotency-Key + 行锁）：<br/>写收货单 + 写分摊明细 + 写批次 Lot + 写不可变流水 Ledger + 重算 MWAC"]
  R5 --> L1
  L1 --> F["结束：成本实时更新；未关闭余量保留在「部分收货（在途）」"]
```

### 2.2 核心实体 ER 模型（v0.2 移除 `SUPPLIER_OFFER` 回写并补充在途与实收差异字段）

```mermaid
erDiagram
  ORGANIZATION ||--o{ PROCUREMENT_IMPORT_JOB : owns
  PROCUREMENT_IMPORT_JOB ||--o{ PROCUREMENT_IMPORT_ROW : records
  ORGANIZATION ||--o{ PROCUREMENT_ORDER : owns
  SUPPLIER ||--o{ PROCUREMENT_ORDER : supplies
  PROCUREMENT_ORDER ||--o{ PROCUREMENT_ORDER_LINE : contains
  SKU ||--o{ PROCUREMENT_ORDER_LINE : expects_sku
  PROCUREMENT_ORDER ||--o{ PROCUREMENT_FEE : incurs
  PROCUREMENT_FEE ||--o{ PROCUREMENT_FEE_ALLOCATION : allocates
  PROCUREMENT_ORDER_LINE ||--o{ PROCUREMENT_FEE_ALLOCATION : receives
  PROCUREMENT_ORDER ||--o{ PROCUREMENT_RECEIPT : receives
  PROCUREMENT_RECEIPT ||--o{ PROCUREMENT_RECEIPT_LINE : contains
  PROCUREMENT_ORDER_LINE ||--o{ PROCUREMENT_RECEIPT_LINE : fulfills
  SKU ||--o{ PROCUREMENT_RECEIPT_LINE : actually_receives_sku
  PROCUREMENT_RECEIPT_LINE ||--o{ PURCHASE_COST_LOT : creates
  SKU ||--o{ INVENTORY_COST_LEDGER : posts
  PURCHASE_COST_LOT ||--o{ INVENTORY_COST_LEDGER : backs
  SKU ||--|| SKU_COST_BALANCE : projects
  ORGANIZATION ||--o{ EXTERNAL_SKU_MAPPING_MEMORY : remembers
```

> 说明：所有业务表均强制包含 `organization_id UUID NOT NULL`，父子表采用 `(organization_id, parent_id)` 复合外键防止跨租户引用，保留 `last_actor_id`、`last_actor_type`、`created_at`、`updated_at`，并禁止物理删除已产生业务流水的单据（仅支持状态作废/归档）。

### 2.3 在途 / 待收货状态在数据模型中的表达（重点设计）

为避免将“外部平台物流态”、“内部用途判定态”和“实物收货履约态”混为一谈，数据模型在 **`procurement_order_lines`** 与 **`procurement_orders`** 上采用**三维度正交表达**：

1. **维度一：外部平台阶段（`source_order_status` + `external_logistics_stage`）**——仅反映 1688 导出快照，不可替代内部收货：
   - `source_order_status`：保留 1688 原文（`等待卖家发货`、`等待买家确认收货`、`交易关闭`、`交易成功`）。
   - `external_logistics_stage`：枚举 `pending_shipment`（待卖家发货）/ `in_transit`（卖家已发、物流在途）/ `closed`（外部交易关闭）/ `completed`（外部确认收货）。
   - **重要约束**：即使外部状态变为 `交易成功`（例如 1688 超时自动确认收货），**也不自动改变内部收货入账态**，必须等待仓管/负责人人工录入实收数量与规格！
2. **维度二：用途与 SKU 关联态（`purpose` + `sku_link_status`）**：
   - `purpose`：`unclassified`（待判定） / `cross_border_stock`（跨境备货） / `personal_use`（自用）。
   - `sku_link_status`：`unmatched` / `suggested` / `linked` / `not_required`。
3. **维度三：内部收货/在途履约状态（`fulfillment_status`）与量化在途余量**：
   - 明细行状态 `fulfillment_status` 枚举：
     - `not_applicable`：用途为 `unclassified`、`personal_use`，或未入库前外部已 `closed`；
     - `awaiting_receipt`：**待收货（含未发货与在途）**——只要 `purpose = 'cross_border_stock'` 且 `sku_link_status = 'linked'` 且 `received_total_qty = 0` 且未关闭，即处于本状态；列表端结合 `external_logistics_stage` 展示辅助角标（`待发货` / `物流在途`）；
     - `partially_received`：**部分收货（余量仍在途）**——已至少完成 1 次收货确认且选择了“继续等待补发（`wait_backorder`）”，当前仍有待收余量；
     - `received_completed`：**已收齐入账**——实收良品数已满足订购或正常收齐结案；
     - `closed_with_variance`：**差异完结**——包含“短装关闭余量（`close_shortage`）”、“超收免费/补差结案”、“错规格改收结案”或“错规格/破损全部退回关闭”；
     - `post_receipt_adjusted`：**存在售后冲减**——入账后发生退货或仅退款或误标改自用回冲。
   - **量化在途数量公式（服务端计算/投影字段）**：
     - `pending_receipt_qty = max(0, ordered_qty - received_good_qty - rejected_qty - closed_shortage_qty)`
     - 只要 `purpose = 'cross_border_stock'` 且 `fulfillment_status IN ('awaiting_receipt', 'partially_received')`，`pending_receipt_qty` 即为当前**在途/待收货数量**，可在“待收货”工作台按 SKU 汇总展示“在途待收总件数”，**严格隔离于 `sku_cost_balances.qty_on_hand_costable`（可计成本在库量）之外**。

### 2.4 核心实体关键字段定义（v0.2 修订版）

| 实体表名（`sellyond.*`） | 关键字段与约束 | 说明与 v0.2 变更 |
| --- | --- | --- |
| `procurement_orders` | `id`, `organization_id`, `order_code` (`PO+YYYYMM+4位`), `source_platform` (`1688`, Phase 2 新增 `factory_direct`), `external_order_id`, `supplier_id`, `supplier_name_snapshot`, `source_order_status`, `external_logistics_stage`, `status`, `currency` (`CNY`), `goods_total_amount` (`numeric(20,6)`), `shipping_fee_amount`, `seller_adjustment_amount` (`H` 列卖家涨价或折扣), `implicit_discount_amount` (**v0.2 新增**：`(goods+ship+adj) - paid_total`), `paid_total_amount`, `ordered_at`, `paid_at`, `logistics_company`, `tracking_no`, `item_kind_count` (`AC` 列), `import_job_id` | 唯一索引：`(organization_id, source_platform, external_order_id) WHERE external_order_id IS NOT NULL` |
| `procurement_order_lines` | `id`, `organization_id`, `procurement_order_id`, `line_no`, `external_line_id`, `purpose` (`unclassified`/`cross_border_stock`/`personal_use`), `purpose_confirmed_by`, `purpose_confirmed_at`, `external_product_id` (`Offer ID`), `external_sku_id` (**v0.2 新增**：`Z` 列 `SKU ID`), `external_product_url` (系统按 `Offer ID` 安全拼装), `external_product_title`, `external_spec_text`, `external_supplier_sku_code` (`AB` 单品货号 / `W` 货号), `external_model` (`X` 型号), `unit_code` (`V` 单位), `sku_id` (预期关联 SKU), `sku_link_status`, `sku_link_method`, `fulfillment_status` (**v0.2 新增**), `ordered_qty` (`numeric(18,6)`), `received_good_qty`, `damaged_qty`, `overage_qty`, `rejected_qty`, `closed_shortage_qty`, `returned_qty`, `unit_price_raw` (`T` 列原单价), `line_goods_amount_raw`, `line_goods_amount_net` (**v0.2 新增**：摊薄隐含优惠后净货款), `allocated_fee_planned`, `allocated_fee_capitalized`, `refund_amount`, `refund_status`, `tracking_no` (支持行级运单号快照) | 唯一索引：`(organization_id, source_platform, external_order_id, external_line_id)`；**v0.2 移除 `supplier_offer_id`** |
| `procurement_fees` & `procurement_fee_allocations` | 费用头：`fee_type` (`shipping`/`packaging`/`tax`/`other`), `allocation_method` (`by_amount`/`by_quantity`), `include_in_cost` (`boolean`), `total_amount` (`numeric(20,6)`); 分摊行：`procurement_order_line_id`, `basis_value`, `planned_amount`, `capitalized_amount`, `rounding_diff` | 强校验：`sum(planned_amount) + rounding_diff = total_amount`；默认 `by_amount` 使用 `line_goods_amount_net`（折后净货款） |
| `procurement_receipts` & `procurement_receipt_lines` | 收货头：`receipt_code` (`RC+YYYYMM+4位`), `idempotency_key`, `received_at`, `actor_id`, `status` (`posted`/`reversed`), `note`; <br>收货行：**v0.2 扩展**：`procurement_order_line_id`, `ordered_qty_snapshot`, `pending_qty_before`, `actual_good_qty`, `damaged_qty`, `expected_sku_id`, `actual_sku_id` (实际入账 SKU，正常等于 `expected_sku_id`，错规格改收时不同), `actual_spec_text`, `variance_type` (`exact_match`/`short_shipped`/`over_shipped`/`spec_mismatch`/`damaged`/`mixed`), `variance_disposition` (`none`/`wait_backorder`/`close_shortage`/`accept_overage_free`/`accept_overage_paid`/`reject_overage_return`/`accept_as_actual_sku`/`reject_mismatch_return`), `variance_reason`, `shortage_refund_amount`, `overage_extra_payment_amount`, `capitalized_goods_amount`, `capitalized_fee_amount`, `total_capitalized_cost`, `unit_landed_cost` | 唯一索引：`(organization_id, idempotency_key)`；支持多次部分收货并永久审计每次人工实收输入 |
| `purchase_cost_lots` | `id`, `organization_id`, `sku_id` (写入 **`actual_sku_id`**), `receipt_line_id`, `procurement_order_line_id`, `supplier_id`, `external_product_url`, `initial_qty`, `remaining_qty`, `unit_goods_cost`, `unit_fee_cost`, `unit_landed_cost`, `total_cost`, `currency`, `received_at`, `status` (`open`/`exhausted`/`reversed`) | 批次 `sku_id` 对应实际入库实物 SKU，避免错规格串号 |
| `inventory_cost_ledger` | `id`, `organization_id`, `sku_id` (写入 **`actual_sku_id`**), `tx_type` (`purchase_in`/`purchase_return_out`/`cost_adjustment`/`purpose_reversal_out`/`opening`), `idempotency_key`, `source_doc_type`, `source_doc_id`, `lot_id`, `qty_before`, `qty_change`, `qty_after`, `amount_before`, `amount_change`, `amount_after`, `unit_cost_before`, `unit_cost_after`, `unabsorbed_variance`, `currency`, `occurred_at`, `actor_id`, `note` | **只追加（Append-Only），禁止 UPDATE/DELETE**；`unique (organization_id, idempotency_key)` |
| `sku_cost_balances` | `organization_id`, `sku_id`, `cost_currency` (`CNY`), `qty_on_hand_costable`, `total_cost_amount`, `moving_avg_unit_cost`, `version`, `last_ledger_id`, `updated_at` | 主键 `(organization_id, sku_id, cost_currency)`；每次写流水在同一事务 `SELECT ... FOR UPDATE` 串行更新 |
| `external_sku_mapping_memory` | `id`, `organization_id`, `source_platform`, `supplier_id`, `external_product_id` (`Offer ID`), `external_sku_id` (**v0.2 新增**), `external_spec_normalized`, `external_supplier_sku_code`, `sku_id`, `hit_count`, `last_confirmed_at`, `status` (`active`/`disabled`) | 人工确认关联且勾选“记住映射”后写入；**仅存映射，绝不存储或同步参考报价**；错规格改收不写入此表 |

### 2.5 状态机设计（v0.2 修订版）

#### A. 采购单头状态机（`procurement_orders.status`）

```mermaid
stateDiagram-v2
  [*] --> 待处理: 导入有效订单 (waiting shipment / in transit)
  [*] --> 已关闭取消: 导入即识别 交易关闭 (未入库)
  待处理 --> 部分收货入账: 至少一行完成部分或单行收货且仍有待收跨境行
  待处理 --> 全部完成: 所有跨境行均收货/差异完结，或全部标为自用
  待处理 --> 已关闭取消: 外部状态更新为交易关闭或人工关闭未入账订单
  部分收货入账 --> 全部完成: 剩余跨境行收货补齐或短装/拒收完结
  部分收货入账 --> 存在售后冲减: 已入库行发生退货、仅退款或改标冲减
  全部完成 --> 存在售后冲减: 已入库行发生退货、仅退款或误标改自用回冲
  存在售后冲减 --> 全部完成: 冲减处置完结且无剩余待收
```

#### B. 采购明细行状态机（`purpose` + `sku_link_status` + `fulfillment_status` 联动视图）

```mermaid
stateDiagram-v2
  [*] --> 已关闭取消: 外部状态 = 交易关闭
  [*] --> 待判定用途: 其余订单导入 (purpose=unclassified)
  待判定用途 --> 自用归档: 人工判定「自用」
  自用归档 --> 待判定用途: 未入账误标改回
  待判定用途 --> 待关联SKU: 人工判定「跨境备货」(未匹配)
  待判定用途 --> 待收货_在途: 人工判定「跨境备货」且已关联预期SKU
  待关联SKU --> 待收货_在途: 完成SKU关联（只记映射不写报价）
  待关联SKU --> 自用归档: 改标为「自用」
  待收货_在途 --> 已关闭取消: 外部状态变为交易关闭或拒收退回关闭余量
  待收货_在途 --> 部分收货_在途: 少到货选择「分批到货，余量待补发」
  待收货_在途 --> 已收齐入账: 实收良品 = 订购数且规格一致
  待收货_在途 --> 差异完结: 短装关闭余量 / 超收免费或补差 / 错规格改收actual_sku
  部分收货_在途 --> 已收齐入账: 后续批次补齐余量
  部分收货_在途 --> 差异完结: 后续批次短装关闭或超收结案
  已收齐入账 --> 售后冲减中: 入库后实物退货 / 仅退款补差
  差异完结 --> 售后冲减中: 入库后实物退货 / 仅退款补差
  已收齐入账 --> 自用归档: 误标改标 (可用量足够红字冲减)
```

> 状态规则约束：不存在“死状态”。未完成收货确认前，系统禁止任何自动入账；任何已入账单据不可直接编辑数量、单价或物理删除，必须通过显式退货冲减、成本调整或改标红字冲减动作生成反向流水。

---

## 3. 1688 真实样例验证与数据解析规范（v0.2 锁定）

### 3.1 真实样例验证报告（对照 PRD v0.1 §3.3 六项核对）

**验证样本**：`<local-sample-path>/1688-orders-sample.xlsx`（12 KB，Apache POI 导出，工作表 `sheet1`，共 50 行：第 1 行为 50 列中文表头 `A1:AX1`，第 2–50 行为 **10 笔独立订单、49 条商品明细**）。

| §3.3 核对项 | v0.1 原假设 | 真实样例实测结果 | 冲突判定与 v0.2 修正措施 |
| --- | --- | --- | --- |
| **1. 文件物理形态与编码** | 假设需处理 CSV GBK/UTF-8 BOM 及可能有表头前汇总行；时间可能为字符串。 | 实测为 `.xlsx`（OOXML `inlineStr` UTF-8，`sharedStrings=0`），**无表头前汇总行**，第 1 行为表头。**核心差异**：① 日期列 `K`/`L` 底层是 **Excel 1900 序列浮点值**（`date1904="false"`, 格式 `yyyy-MM-dd HH:mm:ss`）；② 19 位订单号、`Offer ID`、`SKU ID`、`运单号` 均为文本 `inlineStr`；③ 货号 `W` 列实测出现 `-9.24` 等非规范字符串。 | **直接修正**：解析器必须兼容 Excel 序列日期转北京时间（`Asia/Shanghai` +08:00）及文本日期；所有 ID、编码、货号、运单号强制按**字符串**读取，严禁经过 JS `number` 导致 19 位订单号精度丢失或 `-9.24` 误判。 |
| **2. 一单多品数据结构** | 待确认“每行重复整单头”还是“仅首行有值”。 | 实测存在 4 笔多品订单（分别含 3、20、16、4 行）：**采用「首行存值 + 38 列纵向合并单元格（`mergeCells`）」**！`A:R`, `AC`, `AD`, `AG:AX` 在第 2..N 行 XML 中为空，仅首行保存 `货品总价`、`运费`、`涨价或折扣`、`实付款`；而 `AE`（物流公司）仅首行填值（未合并），`AF`（运单号）每行重复填值（未合并）。 | **重大修正**：解析器按**订单块前向填充（Forward-Fill）**处理：遇非空 `订单编号` 开启新订单，后续 `订单编号` 为空的行归属同一订单直至下一非空 `订单编号`；同时核验每单明细行数 == `AC`（货品种类）值，**严禁重复累加 `F/G/H/I`**。 |
| **3. 行级唯一标识** | 假设可能有 `子订单号`，无则用标题+规格+序号。 | **50 列中无独立「子订单号」列**；但 **49/49 行均直接导出 `Y`（`Offer ID`）与 `Z`（`SKU ID`）**，且经校验 10 笔订单内 **`(Offer ID, SKU ID)` 100% 唯一**（含 20 行与 16 行同款多色码内裤订单）。 | **优化锁定**：行级唯一业务键优先取 **`${external_order_id}:${offer_id}:${sku_id}`**；仅在同一订单偶发相同 `(Offer ID, SKU ID)` 多行（如正装+赠品同 SKU_ID）或 `SKU ID` 为空时追加行内出现序号 `:${occurrence_index}` 兜底。 |
| **4. 商品 ID 与链接列** | 假设可能自带商品链接列并从中正则提取 OfferID。 | **直接导出 `Y`（`Offer ID`）与 `Z`（`SKU ID`），但 50 列中无 URL 商品链接列**；规格信息直接拼接在 `S`（货品标题）末尾（如 `... 规格型号: 黑色;28*10*5` 或 `... 颜色: 6260深咖 尺码: 165/L【中文标国内尺码】`）。 | **直接修正**：直接读取 `Y` 列作 `external_product_id`、`Z` 列作 `external_sku_id`；`external_product_url` 由服务端校验 `Offer ID` 为纯数字 `^[0-9]{6,20}$` 后按标准安全模板拼装 `https://detail.1688.com/offer/${offerId}.html`；同时从 `S` 末尾正则提取规格展示文本。 |
| **5. 折扣 / 满减 / 改价体现方式（重要冲突）** | v0.1 假设所有优惠都在 `涨价或折扣(元)`（`H` 列）体现，即 `F + G + H ≈ I`。 | **实测冲突**：10 笔订单 `H` 列全为 `0.0`，但 **6 笔订单存在 `I(实付款) < F(货品总价) + G(运费)`**（差额 `1.00`、`2.59`、`3.00` 元，即平台红包/立减/跨店满减不写入 `H` 列，直接从 `实付款` 扣减！）。如订单 `9900000000000000001`：`F=8.0, G=6.0, H=0.0, I=11.0`（隐含优惠 `3.00` 元）。 | **直接修正并标注**：引入 **`implicit_discount_amount = max(0, (F + G + H) - I)`**。可资本化成本严格以**实付款 `I`**为总支付上限，将 `H` 改价与隐含平台优惠合并按规则扣减净货款后再分摊运费（详见 §3.3 与 §6.3），**绝不按原价虚高入账**。 |
| **6. 部分退款与部分发货表现** | 假设可能存在独立 `退款状态`/`退款金额` 列。 | **50 列中不包含任何「退款金额」「退款状态」或「实收数量」列**。仅有整单级 `J`（订单状态），实测出现 `等待卖家发货`(1单)、`等待买家确认收货`(7单)、`交易关闭`(2单，含“未付款关闭”与“已付款后全退关闭”两种)；`U`（数量）恒为下单数量。 | **直接修正**：将 `退款状态`/`退款金额` 降级为可选扩展列；`交易关闭` 订单导入即自动标为 `已关闭取消`（不阻塞不积压）；**行级实收数量、破损、短装与错规格统一交由 §6「收货确认」环节人工录入闭环**。 |

#### 附：真实样例 10 笔订单金额与状态实测对账表

| 订单编号 (`A`) | 行范围 (`AC`) | 订单状态 (`J`) | 付款时间 (`L`) | `F` 货品总价 | `sum(T*U)` | `G` 运费 | `H` 涨价折扣 | `I` 实付款 | 隐含优惠 `(F+G+H)-I` | 实测结论 |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `9900000000000000003` | R2 (1) | 等待买家确认收货 | 2026-12-13 11:27:45 | 29.80 | 29.80 | 0.00 | 0.00 | 28.80 | **1.00** | 存在 1 元隐含优惠 |
| `9900000000000000004` | R3–R5 (3) | 等待买家确认收货 | 2026-12-13 11:04:15 | 58.00 | 58.00 | 0.00 | 0.00 | 58.00 | 0.00 | 1单3品纵向合并；`AC=3` |
| `9900000000000000005` | R6–R25 (20) | 等待买家确认收货 | 2026-12-13 08:34:07 | 151.20 | 151.20 | 0.00 | 0.00 | 151.20 | 0.00 | 1单20品纵向合并；`AC=20` |
| `9900000000000000006` | R26–R41 (16) | **交易关闭** | 2026-12-12 17:50:04 | 111.60 | 111.60 | 0.00 | 0.00 | 111.60 | 0.00 | 已付款后交易关闭；自动归已关闭 |
| `9900000000000000007` | R42 (1) | 等待卖家发货 | 2026-12-12 15:48:15 | 70.00 | 70.00 | 4.00 | 0.00 | 74.00 | 0.00 | 含运费；`W` 货号=`-9.24` |
| `9900000000000000008` | R43 (1) | **交易关闭** | *空（未付款）* | 70.00 | 70.00 | 0.00 | 0.00 | 69.00 | 1.00 | 未付款关闭；`L` 列可空 |
| `9900000000000000009` | R44 (1) | 等待买家确认收货 | 2026-12-10 12:30:24 | 15.20 | 15.20 | 0.00 | 0.00 | 12.61 | **2.59** | 存在 2.59 元隐含优惠 |
| `9900000000000000010` | R45 (1) | 等待买家确认收货 | 2026-12-09 14:40:50 | 5.10 | 5.10 | 0.00 | 0.00 | 4.10 | **1.00** | 存在 1.00 元隐含优惠 |
| `9900000000000000001` | R46 (1) | 等待买家确认收货 | 2026-12-08 16:27:24 | 8.00 | 8.00 | 6.00 | 0.00 | 11.00 | **3.00** | 含运费 6 元 + 隐含优惠 3 元 |
| `9900000000000000011` | R47–R50 (4) | 等待买家确认收货 | 2026-12-07 18:22:34 | 19.80 | 19.80 | 0.00 | 0.00 | 18.80 | **1.00** | 1单4品 + 1.00 元隐含优惠 |

---

### 3.2 最终 1688 字段映射表（含样例实测值）

1688 标准买家导出共 50 列（`A`–`AX`）。下表锁定进入业务处理的核心字段与其余留档/忽略列：

| Excel 列 | 1688 官方表头 | 样例实测值示例 | 级别 & 合并特征 | 目标业务字段 | 必填 | 校验与转换规则 |
| --- | --- | --- | --- | --- | --- | --- |
| `A` | `订单编号` | `'9900000000000000003'` | 订单（合并） | `external_order_id` | 是 | **强制纯字符串读取**；`trim` 后长度 1–64；非空行开启新订单块，空行继承当前订单头 |
| `D` | `卖家公司名` | `'示例服饰有限公司'` | 订单（合并） | `supplier_name_snapshot` / 匹配 `suppliers.name` | 是 | `trim` 后长度 1–200；精确/归一化匹配 `sellyond.suppliers`，无匹配则建候选供应商 |
| `E` | `卖家会员名` | `'示例服饰公司'` | 订单（合并） | `supplier_external_account` | 否 | 辅助供应商识别与匹配日志 |
| `F` | `货品总价(元)` | `151.2`（数值 `n`） | 订单（合并） | `goods_total_amount` | 是 | 转 `numeric(20,6)`，`>= 0`；校验 `|F - sum(T*U)| <= 0.05`（允许 1688 极少分位舍入差） |
| `G` | `运费(元)` | `6.0` | 订单（合并） | `shipping_fee_amount` | 否 | 默认 `0.000000`，`>= 0` |
| `H` | `涨价或折扣(元)` | `0.0` | 订单（合并） | `seller_adjustment_amount` | 否 | 默认 `0.000000`，允许正负（正=加价，负=卖家减价） |
| `I` | `实付款(元)` | `11.0` | 订单（合并） | `paid_total_amount` | 是 | 转 `numeric(20,6)`，`>= 0`；用于推导 `implicit_discount_amount` 与最终可资本化总额 |
| `J` | `订单状态` | `'等待买家确认收货'` / `'交易关闭'` | 订单（合并） | `source_order_status` + `external_logistics_stage` | 是 | 原文保留；`交易关闭` 自动置订单头为 `已关闭取消` |
| `K` | `订单创建时间` | `46369.47746527778`（→ `2026-12-13 11:27:33`） | 订单（合并） | `ordered_at` | 是 | 支持 Excel 1900 序列浮点及标准文本日期；按 `Asia/Shanghai (+08:00)` 转 UTC `timestamptz` |
| `L` | `订单付款时间` | `46369.47760416667` / 空 | 订单（合并） | `paid_at` | 否 | 允许为空（如未付款交易关闭）；转换规则同 `K` |
| `S` | `货品标题` | `'跨境爆款... 规格型号: 黑色;28*10*5'` | 明细（非合并） | `external_product_title` + 提取 `external_spec_text` | 是 | 完整原文存 `external_product_title`（1–500）；末尾提取 `规格型号:/颜色:/尺码:` 段写入 `external_spec_text` |
| `T` | `单价(元)` | `4.95` | 明细（非合并） | `unit_price_raw` | 是 | 转 `numeric(20,6)`，`>= 0`（允许 0 元赠品行） |
| `U` | `数量` | `100.0` | 明细（非合并） | `ordered_qty` | 是 | 转 `numeric(18,6)`，`> 0` |
| `V` | `单位` | `'PCS'` / `'个'` / `'件'` | 明细（非合并） | `unit_code` | 否 | `trim` 后留档；用于提示同单按数量分摊时的计量单位差异 |
| `W` | `货号` | `'006'` / `'6260'` / `'-9.24'` | 明细（非合并） | `external_supplier_sku_code`（备用） | 否 | **强制字符串读取**，保留原样，不参与数值计算 |
| `X` | `型号` | `'不干胶'` / 空 | 明细（非合并） | `external_model` | 否 | 辅助规格与检索展示 |
| `Y` | `Offer ID` | `'1044000036419'` | 明细（非合并） | `external_product_id` + 拼装 `external_product_url` | 否* | **强制字符串读取**；1688 导出必带；校验 `^[0-9]{6,20}$` 后生成 `https://detail.1688.com/offer/<id>.html` |
| `Z` | `SKU ID` | `'6288000070012'` | 明细（非合并） | `external_sku_id` & 构成 `external_line_id` | 否* | **强制字符串读取**；与 `Offer ID` 共同组成行级幂等键 |
| `AB` | `单品货号` | `'62601756'` / `'黑色小包'` | 明细（非合并） | `external_supplier_sku_code`（优先） | 否 | 若 `AB` 非空优先作为供应商单品货号，否则回退 `W`（货号） |
| `AC` | `货品种类` | `20` | 订单（合并） | `item_kind_count` | 否 | 校验值等于同一订单内解析出的明细行数，不一致时预览警告提示 |
| `AE` | `物流公司` | `'圆通速递(YTO)'` / 空 | 首行填值 | `logistics_company` | 否 | 非空时记录订单级物流公司 |
| `AF` | `运单号` | `'YT0000000000000'` / 空 | 明细重复填值 | `tracking_no` | 否 | **强制字符串读取**；同时更新订单头默认运单号与明细行运单号快照 |
| `AD` / `AX` | `买家留言` / `订单备注` | `''` | 订单（合并） | `buyer_note` / `order_remark` | 否 | 文本留档展示（禁止转义为可执行公式） |
| 其余 26 列 | `B,C,M..R,AA,AG..AW` | 买家名/收货地址/发票/代发标记等 | 订单/明细 | 不入核心业务表（可存 `raw_row_json` 脱敏摘要或忽略） | 否 | **安全最小化原则**：收货人手机号 `Q`/`R`、详细地址 `O`、发票税号账号 `AG..AK` 默认**不导入持久化**，遵循 `AGENTS.md §1` 最小化收集个人与敏感数据 |

### 3.3 解析规则结论（编码 / 日期 / 金额 / 优惠拆分）

1. **文件格式与编码**：
   - 支持 `.xlsx` / `.xls`（推荐服务端流式/DOM 解析单元格值与 `mergeCells`，不强制依赖前端渲染）与 `.csv`（自动探测 `UTF-8 BOM` / `UTF-8` / `GB18030`）。单文件上限 `10 MB`、最多 `2,000` 行，表头默认第 1 行（可手动指定）。
   - **合并单元格与大数字防护**：解析 `.xlsx` 时必须强制以**文本型格式读取 ID 列**（`A`、`Y`、`Z`、`AF`、`W`、`AB`），禁止经过 IEEE-754 双精度浮点数；遇到字符串以 `=`, `+`, `-`, `@` 开头时仅作纯文本字面量保存，导出错误报告或 CSV 时前置单引号/空格防公式注入（但注意 `W` 货号允许 `-9.24` 这类负号开头的字符串合法入库）。
2. **日期与时区规则**：
   - `.xlsx` 中的日期时间单元格若为数字类型（如 `46369.47746527778`），按 Excel 1900 日期体系（`date1904=false`，基准 `1899-12-30 00:00:00` 加天数，四舍五入至秒）还原为本地北京时间字符串；若为文本，兼容 `yyyy-MM-dd HH:mm:ss` 与 `yyyy/MM/dd HH:mm:ss`。
   - 所有 1688 导出时间均按 `Asia/Shanghai`（`UTC+8`）解释，转换为 UTC `timestamptz` 存储。
3. **金额、隐含优惠与净货款拆算规则（核心修正）**：
   - 定义每行原始货款：`line_raw_i = unit_price_raw_i * ordered_qty_i`。
   - 订单隐含净调整额：`order_net_adjustment = paid_total_amount - (goods_total_amount + shipping_fee_amount)`（若 `paid_total_amount < goods_total_amount + shipping_fee_amount`，则 `implicit_discount_amount = (goods_total_amount + shipping_fee_amount + seller_adjustment_amount) - paid_total_amount > 0`；实际以 `paid_total_amount` 为全单总实付基准）。
   - 拆分全单**有效实付货款总额（`effective_goods_total`）**与**有效运费（`effective_shipping_fee`）**：
     - 常规情况（`paid_total_amount >= shipping_fee_amount`）：`effective_shipping_fee = shipping_fee_amount`，`effective_goods_total = paid_total_amount - shipping_fee_amount`；
     - 极端红包超抵情况（`paid_total_amount < shipping_fee_amount`）：按原金额比例同步缩减货款与运费：`ratio = paid_total_amount / (goods_total_amount + shipping_fee_amount)`（分母为 0 时全 0）。
   - 按各行原始货款占 `goods_total_amount` 比例分摊 `effective_goods_total`，得到每行**折后净货款 `line_goods_amount_net_i`**（分摊尾差归入金额最大行），**强校验：`sum(line_goods_amount_net_i) + effective_shipping_fee == paid_total_amount` 误差严格为 `0`**！
   - 例：样例订单 `9900000000000000001`（货品 `8.00` + 运费 `6.00`，实付 `11.00`）→ `effective_shipping_fee = 6.00`，`line_goods_amount_net = 5.00`，可资本化总成本精确为 **`11.000000`**（而非 `14.00`）。

### 3.4 导入四步向导与重复导入两层幂等保障

1. **四步向导交互**：
   - Step 1 上传文件（校验魔数/大小/行数，计算 `file_sha256`；若 24h 内已导入同一哈希文件则提示已有任务编号，仍允许继续做增量状态比对）；
   - Step 2 字段映射（加载「1688 买家订单导出（50 列实测预设）」，支持保存组织默认映射）；
   - Step 3 校验预览（按 `全部` / `待处理异常` / `新增` / `状态更新` / `重复跳过` 分 Tab；支持行内快捷切换用途与预览建议 SKU）；
   - Step 4 确认入库（事务内写入合法行，失败行剥离到 `procurement_import_rows` 供下载修正）。
2. **两层严格幂等（保证“重复导入零重复入账”）**：
   - **第一层：导入快照幂等**：
     - 行幂等键：`external_line_id = "${offer_id}:${sku_id}"`（若同单内相同 `(offer_id, sku_id)` 出现多次则追加 `:${occurrence_index}`，保证 100% 稳定确定）。
     - 若库中已存在 `(organization_id, '1688', external_order_id, external_line_id)`：
       - **完全未变** → `skipped_unchanged`，零写库；
       - **外部推进**（如状态从 `等待卖家发货` → `等待买家确认收货` / `交易成功` / `交易关闭`，或补录运单号/物流公司） → `updated_status`，**只更新外部状态快照、物流公司、运单号、付款时间**，**绝不覆盖用户已判定的 `purpose`、已绑定的 `sku_id`、已录入的实收数量/规格及任何成本数据**；若未入库前外部变为 `交易关闭`，自动置行状态为 `已关闭取消`；若**已入库**后外部变为 `交易关闭`，挂起异常提醒人工核查冲减。
   - **第二层：入账记账硬隔离**：
     - 导入向导无论执行多少次（同文件重导、重叠时间窗口导出重导、外部状态变“交易成功”后重导），**绝不自动创建 `procurement_receipts`、`purchase_cost_lots` 或 `inventory_cost_ledger`**。
     - 即使某笔订单在系统内已完成部分或全部收货入账，再次重导包含该订单的 1688 导出文件，其新增收货记录数与成本流水变更额恒为 **`0`**。

---

## 4. 用途区分流程设计（自用 vs 跨境备货）

### 4.1 业务规则与核心语义澄清
- **三种用途枚举**：
  1. `unclassified`（**待判定**，所有非 `交易关闭` 新导入采购行的默认初始值）
  2. `cross_border_stock`（**跨境备货**，需关联 SKU 并进入「待收货/在途」池）
  3. `personal_use`（**自用**，无需关联 SKU，归档至自用台账，100% 隔离于跨境库存与成本）
- **核心语义（落实负责人答复 #5）**：
  - **用途确认仅代表“确认这张采购单的业务归属正确”**；
  - 将行判定为 `cross_border_stock` 后，即使该单外部状态已是 `等待买家确认收货` 或 `交易成功`，也**绝对不会直接入库记账**，而是进入「待关联 SKU」或「待收货/在途」阶段，等待货物物理到达后在 **§6 收货确认环节** 由人工再次输入实际到货数量与规格。
- **辅助建议但禁止静默升级**：系统若命中同供应商 + 同 `Offer ID` + 同 `SKU ID` 历史已确认用途，可在「待判定」旁显示弱建议徽标（`建议：自用` / `建议：跨境`），允许一键批量采纳，但必须经过人工显式点击确认。

### 4.2 交互流程与防误标机制
- **协同入口**：主力工作流在「采购单据 -> 待判定用途 (N)」Tab（支持行内分段选择、整单快捷标用途、多选 Bulk Bar 批量标记）；辅助工作流在导入预览第 3 步顺手标记。
- **同单混采拆行支持**：用途字段落在明细行 `procurement_order_lines` 上，支持同单部分行标 `跨境备货`、部分行标 `自用`（例如凑单包邮场景），各自独立分摊运费且自用运费不转嫁给跨境行。
- **误标改标规则**：
  - 未入账前：`待判定` / `跨境备货` / `自用` 自由切换并写审计事件；
  - 已入账后 `跨境备货` → `自用`：必须通过 COSS `AlertDialog` 二次确认，校验 `sku_cost_balances.qty_on_hand_costable >= 需回冲数量` 后同一事务写 `purpose_reversal_out` 负向流水并重算 MWAC；余额不足时阻断返回 `insufficient_costable_qty_for_reversal`。

### 4.3 统计隔离口径
- 跨境可计成本库存、MWAC、批次与后续 COGS 仅计入 `purpose = 'cross_border_stock'` 且已完成**收货确认**入账的实收良品流水；自用行仅在「自用归档」Tab 汇总对账。

---

## 5. 商品主数据关联方案（只记映射，不写参考报价）

### 5.1 方案结论：基于 `Offer ID + SKU ID` 的三级混合匹配 + 人工确认
借助实测 1688 导出表自带 `Offer ID`（`Y` 列）与 `SKU ID`（`Z` 列），v0.2 将精确匹配能力从“模糊标题比对”升级为**结构化外部规格 ID 匹配**：

| 匹配层级 | 匹配条件（严格在当前 `organization_id` 内检索） | 置信度与样式 | 人工确认交互 |
| --- | --- | --- | --- |
| **Level 1 精确命中** | 满足以下任一且命中**唯一**内部 SKU：<br>1. `external_sku_mapping_memory` 精确命中 `(supplier_id, external_product_id, external_sku_id)`；<br>2. `external_supplier_sku_code`（优先取 `AB` 单品货号，否则 `W` 货号）精确匹配生效中 `sku_identifiers (type='supplier')` 或 `supplier_skus.supplier_sku_code`；<br>3. 历史已关联同 `(Offer ID, normalized_spec)` 且命中唯一 SKU。 | `>= 95%`<br>Badge（`success`/`info`）：`已匹配推荐：<SKU编码>` | 允许在列表页多选后点击**「批量确认推荐关联」**；也可打开抽屉核对或更换。 |
| **Level 2 模糊候选** | 基于同供应商历史已关联 SKU + 标题分词相似度 + `external_spec_text` 关键词重合度综合评分（**仅作只读推荐，不自动写入供应商报价**）。 | `60% – 94%`<br>Badge（`warning`）：`待确认（N 个候选）` | 必须点开**关联抽屉（Drawer）**查看 Top 3 候选卡片并人工单选确认。 |
| **Level 3 未匹配** | 综合评分 `< 60%` 或首次采购该外部商品/规格。 | `< 60%`<br>Badge（`secondary`）：`未关联 SKU` | 阻断进入收货确认；引导在抽屉中手动搜索已有 SKU 或「基于本行新建商品/SKU」。 |

### 5.2 明确约束：只记映射，绝不写供应商参考报价（落实答复 #3）
- **移除原 v0.1 “同步补充供应商报价”设计**：
  - 在关联抽屉中，仅保留唯一勾选框：**「记住该 1688 商品规格映射到此内部 SKU（写入 `external_sku_mapping_memory`）」**（默认勾选）。
  - 确认关联时，系统**只持久化外部 `(supplier_id, Offer ID, SKU ID, external_supplier_sku_code) -> sku_id` 的映射记忆**（可选补充 `sku_identifiers` 的供应商货号或 `supplier_skus` 纯编码关系，视需要不强绑），**严禁自动向 `sellyond.supplier_offers` 插入或覆盖任何参考报价、税率或物流报价记录**。
  - 在「基于本行新建商品/SKU」快捷建档流程中（复用 `CatalogService.createProduct` 生成 `PD...` 与 `PD...-1` 并沿用 `待补资料` 徽标），也**仅自动关联回当前采购行并记映射记忆，不向 `supplier_offers` 写入参考报价**（本次成交单价留存在采购订单行、收货批次 `purchase_cost_lots` 与成本流水中）。

### 5.3 关联后的追溯留档
- 每条采购行永久留存 `external_product_id`（Offer ID）、`external_sku_id`（SKU ID）、系统安全拼装的 `external_product_url`（`https://detail.1688.com/offer/<OfferID>.html`）、`external_product_title`、`external_spec_text`、`unit_price_raw`、`line_goods_amount_net` 及绑定操作人/时间。

---

## 6. 收货确认环节完整设计（v0.2 新增核心章节）

> **设计原则**：用途确认只代表采购单归属正确；实物到仓后，必须经人工打开收货确认工作台**再次输入实际到货数量与核验实际到货规格**，确保账实 100% 一致后才可生成批次与移动加权平均成本流水。

### 6.1 单据/行级实收数量与规格的录入交互

1. **触发入口**：
   - 在「采购单据」列表的 **`待收货 / 在途 (N)`** 或 **`部分收货 (N)`** Tab：
     - 整单操作按钮：**「收货确认」**（打开该订单下所有处于 `awaiting_receipt` / `partially_received` 的跨境行）；
     - 单行操作按钮：**「单行收货」**；
     - 多单跨页连续作业：支持勾选多个订单点击「顺序收货核验」进入连续工作台。
   - **安全防呆禁令**：列表页**不提供**跳过明细输入框的“一键直接过账入库”按钮，防止误将“在途未到”当成“已全额入库”。
2. **收货确认工作台（宽幅 COSS `Drawer` / 全宽表格弹窗）布局**：
   - **顶部订单上下文条**：采购单号、1688 订单号、供应商、物流公司与运单号、当前运费分摊方式选择器（`按折后净货款比例 [默认]` / `按数量`；**仅该单首次产生任何收货流水前允许切换**，已有部分入账后锁定不可变）。
   - **明细核验表格（每行必填人工核对输入）**：

| 列区 | 展示 / 交互控件 | 默认值与防呆校验规则 |
| --- | --- | --- |
| **1. 下单商品与预期 SKU** | 1688 标题、提取规格、预期内部 SKU（`PD...-1`）及商品缩略图 | 只读对照展示 |
| **2. 订购与待收余量** | `订购数量` / `已收良品` / **`当前待收（在途）余量`** | 只读；例如 `订购 100 / 已收 0 / 待收 100` |
| **3. 实收良品数**（人工输入） | Numeric `Input` + 行末微按钮「填入待收数」 | **初始为空（强制人工输入或显式点击微按钮填入并逐行确认）**；校验 `>= 0`；`onBlur` 校验与差异侦测 |
| **4. 破损/次品数**（人工输入） | Numeric `Input` | 默认 `0`；校验 `>= 0`；大于 0 时标注 `含破损` 并展开损耗处理选项 |
| **5. 实收规格核验**（人工确认） | 切换控件：`同订单规格`（默认待勾选/确认态） / **`实收规格不符（错规格）`** | 选「同订单规格」时入账至 `expected_sku_id`；切为「实收规格不符」时，行内展开 `actual_sku_id`（COSS `Autocomplete` 检索或快捷新建 SKU）与 `actual_spec_text` 文本输入（必填） |
| **6. 差异侦测与处置** | 当 `实收总数 != 待收余量` 或 `错规格` 或 `破损 > 0` 时，自动亮出差异 `Badge`（如 `少到 -2` / `多到 +1` / `错规格`）并展开 **`差异处置方式` Select** 与 **`差异备注` Input** | 无差异时隐藏；有差异时**必填处置方式**方可提交 |
| **7. 实时成本试算预览** | 实时显示：`本次资本化货款` + `本次资本化运费` = `本次入库总成本` / `入库单价`，以及该 SKU **`入库前 MWAC → 入库后 MWAC`** 变化对照 | 只读试算；确保用户在点击过账前一眼看清对单位成本的影响 |

   - **底部汇总与提交**：汇总本次待入账行数、实收良品总件数、异常差异行数、本次资本化总金额（CNY）；主按钮「确认收货并记账」（提交携带前端生成的 `Idempotency-Key` 并在提交期禁用防双击）。

---

### 6.2 实收与订单不一致的差异处理规则矩阵

设单行本次人工录入：`G = actual_good_qty`（实收良品数），`D = damaged_qty`（破损数），`R = pending_qty_before`（本次收货前待收余量），`T = G + D`（本次实收物理总件数）。

#### 1) 少到货（`T < R`，如订购 10 件仅到 8 件）
必须二选一：
- **选项 A：`wait_backorder`（分批到货，余量继续在途等待补发）**——推荐默认：
  - 本次仅将 `G` 件良品写入 `purchase_cost_lots` 与 `inventory_cost_ledger`；
  - 剩余未到 `R - T` 保留在在途池，订单行 `fulfillment_status` 更新为 `partially_received`；
  - 货款与计划运费严格按 `G / ordered_qty` 比例资本化（见 §6.3）。
- **选项 B：`close_shortage`（短装完结，放弃余量不再补发）**：
  - 本次仅将 `G` 件良品入库，未到余量记入 `closed_shortage_qty`，订单行状态推为 `closed_with_variance`（待收余量归 `0`）；
  - 允许在弹窗内可选填写 `shortage_refund_amount`（对应未发商品的平台/卖家退款金额，默认等于未发部分对应净货款，可人工修正；并可标注是否退回运费）；
  - **关键成本与运费归集**：已实付且未退回的剩余计划运费，**由本次（及历史累计）实收良品全额吸收**（不留悬空运费余额），防止成本漏记（详见 §6.3 例 2）。若 `G = 0`（全额未收到且关闭，如丢件全退），则不写成本流水，直接关闭余量。

#### 2) 多到货（`T > R`，如订购 10 件实到 11 件）
必须三选一：
- **选项 A：`accept_overage_free`（超收留用/免费赠品，实付款不变）**：
  - 全部 `G` 件良品（如 11 件）入库；
  - 本次资本化总货款与运费**仍严格受限于该行剩余未入账净货款与剩余计划运费**（即不虚增金额），单位入库成本自然摊薄；记录 `overage_qty = T - R`，行状态结案。
- **选项 B：`accept_overage_paid`（超收留用且需向卖家补差价）**：
  - 人工录入 `overage_extra_payment_amount > 0`；
  - 全部 `G` 件良品入库，资本化货款 = 剩余净货款 + `overage_extra_payment_amount`，按总金额计入新批次与 MWAC，并在订单行留存补差总额快照。
- **选项 C：`reject_overage_return`（拒收多余件，仅按订购余量入库）**：
  - 系统自动锁定本次入账上限为 `R` 件（若 `R` 件中无破损，入库良品 = `R`），多余 `T - R` 件记入 `rejected_qty`（待退还卖家，不入库、不入账）。

#### 3) 错规格（`actual_sku_id != expected_sku_id`，如买黑色 L 码实发白色 M 码）
必须二选一：
- **选项 A：`accept_as_actual_sku`（将错就错：按实收规格对应的 `actual_sku_id` 入库）**：
  - 操作人在行内通过 SKU 检索或「快捷新建 SKU」指定 `actual_sku_id`（必须与 `expected_sku_id` 所属同一 `organization_id`）及 `actual_spec_text`；
  - **账务隔离铁律**：`purchase_cost_lots.sku_id` 与 `inventory_cost_ledger.sku_id` **写入 `actual_sku_id`，严禁污染原 `expected_sku_id` 的库存与 MWAC**；
  - **映射隔离铁律**：本次错规格绑定**绝不写入 `external_sku_mapping_memory`**（防止污染下一次正常采购时的自动匹配推荐）；
  - 订单行记录 `spec_mismatch` 标记，待收余量扣减本次核销数（支持同一行拆为正常批+错发批，若部分错发也可余量继续等待补发）。
- **选项 B：`reject_mismatch_return`（拒收/退换货，暂不入库）**：
  - 本次可入账良品数强制为 `0`，不写 `purchase_cost_lots` 与 `inventory_cost_ledger`；
  - 记录本次拒收审计事件与 `actual_spec_text` 证据；若等待卖家换发正确商品，余量保留在 `awaiting_receipt`（在途换货中）；若直接退款不再重发，选关闭余量转 `closed_with_variance`。

#### 4) 破损/次品（`damaged_qty > 0`）
- 破损件**绝不计入 `sku_cost_balances.qty_on_hand_costable`（可售良品库存）**；
- 破损件对应处置：
  - 若 `actual_good_qty > 0` 且卖家不赔付：该行剩余应付成本默认由 `actual_good_qty` 良品全额吸收（即损耗摊入良品真实采购成本），并在批次备注中记录破损数；
  - 若商家赔付退款：同时在 `shortage_refund_amount` 中扣除赔付金额后再计算良品入账成本；
  - 若整批全损（`actual_good_qty = 0` 且 `damaged_qty > 0`）：不产生可售良品入账流水，状态关闭或等待补发。

---

### 6.3 与「分批到货按实收比例资本化」及 MWAC 批次记账的联动公式

设采购行总订购量 $Q_{\text{ord}}$，折后净货款 $A_{\text{net}}$，计划应摊运费 $F_{\text{plan}}$。累计已入账货款 $A_{\text{cap\_prev}}$，累计已入账运费 $F_{\text{cap\_prev}}$，累计已确认核销订购份额 $Q_{\text{settled\_prev}}$。

1. **标准分批收货（`wait_backorder` 且无错规格/无超收，含最后一批常规收齐）**：
   - 若本次后仍有余量待收（`pending_after > 0`）：
     - 本次资本化货款 $A_{\text{cap}} = \text{round}_6(A_{\text{net}} \times \frac{G}{Q_{\text{ord}}})$
     - 本次资本化运费 $F_{\text{cap}} = \text{round}_6(F_{\text{plan}} \times \frac{G}{Q_{\text{ord}}})$
   - 若本次收齐全部剩余订购量（`pending_after == 0` 且无短装退款）：
     - 自动轧差消尾差：$A_{\text{cap}} = A_{\text{net}} - A_{\text{cap\_prev}}$，$F_{\text{cap}} = F_{\text{plan}} - F_{\text{cap\_prev}}$。
2. **短装完结（`close_shortage`）**：
   - 存在未到退款 $R_{\text{refund}}$（默认按未到数量对应净货款，运费未退时为 $0$ 运费退款）：
   - 本次资本化货款 $A_{\text{cap}} = \max(0, A_{\text{net}} - A_{\text{cap\_prev}} - R_{\text{refund\_goods}})$
   - 本次资本化运费 $F_{\text{cap}} = \max(0, F_{\text{plan}} - F_{\text{cap\_prev}} - R_{\text{refund\_ship}})$（未退运费由实收良品吸收，计划运费余量彻底清零）。
   - **数值验算**：买 10 件 @ ¥10（$A_{\text{net}} = 100$），运费 $F_{\text{plan}} = 20$，实付 $120$。实到 8 件且选择短装关闭、卖家退回 2 件货款 ¥20（运费 ¥20 未退）：
     - $A_{\text{cap}} = 100 - 0 - 20 = 80.000000$；$F_{\text{cap}} = 20 - 0 - 0 = 20.000000$；
     - 8 件入账总成本 = **$100.000000$**，单位落地成本 = **$12.500000$**，精确等于真实净支出（$120 - 20 = 100$），无悬空运费。
3. **超收留用（`accept_overage_free` / `accept_overage_paid`）**：
   - 免费超收：$A_{\text{cap}} = A_{\text{net}} - A_{\text{cap\_prev}}$，$F_{\text{cap}} = F_{\text{plan}} - F_{\text{cap\_prev}}$，除以实收总数 $G$（含多出件）自然摊薄单位成本。
   - 补差超收：$A_{\text{cap}} = (A_{\text{net}} - A_{\text{cap\_prev}}) + \text{overage\_extra\_payment\_amount}$。
4. **MWAC 与批次写入事务**：
   - 在同一数据库事务内，按 **`(organization_id, actual_sku_id, 'CNY')`** 对 `sku_cost_balances` 执行 `SELECT ... FOR UPDATE` 行锁；
   - 写入 `procurement_receipts` / `procurement_receipt_lines` → 写入 `purchase_cost_lots (sku_id = actual_sku_id)` → 追加 `inventory_cost_ledger (sku_id = actual_sku_id, tx_type = 'purchase_in')` → 更新 `sku_cost_balances`。

---

## 7. 成本记账模型与财务数据基础

### 7.1 成本记账口径：移动加权平均法（MWAC）+ 批次与流水留底
- **主记账方法**：按 **`(organization_id, sku_id, currency='CNY')`** 维度维护移动加权平均单位成本（定点数 `NUMERIC(20,6)`）。
- **核心公式**：
  - `qty_after = qty_before + actual_good_qty`
  - `amount_after = amount_before + (capitalized_goods_amount + capitalized_fee_amount)`
  - `moving_avg_unit_cost = amount_after / qty_after`（当 `qty_before == 0` 时即等于本次单位落地成本）。
- **混采运费分摊基数（已确认）**：
  - 默认按**各行折后净货款 `line_goods_amount_net` 比例分摊**（允许首次收货前切换为按数量分摊），尾差归入金额最大行。
  - 若同订单同时含 `cross_border_stock` 与 `personal_use` 行，**全单所有行均参与分摊权重计算**，自用行分摊到的运费独立记入自用支出，**绝不转嫁给跨境行**。

### 7.2 退货/退款冲减与不可变账本保障
1. **未入库前退款/取消**：直接核减行有效订购量/货款，不产生 `inventory_cost_ledger` 流水；整单全退关闭为 `已关闭取消`。
2. **已入库后实物退货**：优先扣减对应 `purchase_cost_lots.remaining_qty` 并按该批次 `unit_landed_cost` 计算回冲金额；写 `purchase_return_out` 负向流水并重算 MWAC（校验 `qty_before >= return_qty`）。
3. **已入库后仅退款（补差/赔付）**：生成 `cost_adjustment` 流水（`qty_change = 0`，`amount_change = -min(refund_amount, amount_before)`）；成本余额不足吸收部分记录到 `unabsorbed_variance`，严禁修改历史流水或已结转 COGS。
4. **投影可重建校验**：任意时刻 `sum(inventory_cost_ledger.qty_change) == sku_cost_balances.qty_on_hand_costable` 且 `sum(inventory_cost_ledger.amount_change) == sku_cost_balances.total_cost_amount`，误差恒为 `0`。

---

## 8. 界面信息架构与组件级交互规范

> 视觉与组件严格遵守 [SellYond UI 设计标准 v1.0](../system-framework/ui-design-standard-v1.0.md)：全部采用 **COSS UI** 组件、**Onest 字体栈**与 **Flaticon UIcons Rounded Regular** 图标，遵循 `ui-ux-pro-max` 在高密度 B 端表格、防内容抖动（`Content Jumping`）、可聚焦错误汇总及键盘焦点的交互准则。

### 8.1 采购单据列表页（`#procurement-orders`）

> **采购单据「已收货」状态口径（item 325 修订）**
> 采购单据生命周期页签按 `交易关闭 > 交易成功 > 已收货 > 在途` 互斥归类（均按订单去重，且页签计数与列表订单总数一致）。
> - **交易关闭**：`status = 'closed'` 或 `source_order_status = '交易关闭'`。
> - **交易成功**：非关闭，且 `source_order_status = '交易成功'`（不依赖行级收货字段）。
> - **已收货**：非关闭且非交易成功，满足以下任一条件即可：① 订单头 `source_order_status = '已收货'`（不限商品用途，含仅自用/赠品/耗材订单）；② 订单至少含 1 条 `cross_border_stock` 行且全部 `cross_border_stock` 行均已录满实收（`received_good_qty >= ordered_qty`，`ordered_qty` 非空，未关联 SKU 跨境行参与判定）。
> - **在途**：非关闭、非交易成功、非已收货，且至少含 1 条未录满或数量未知的 `cross_border_stock` 行。
> - **待关联 SKU**：独立待办维度，允许与「已收货」「交易成功」交叉。
> - **展示约束**：订单头已收货但 `received_good_qty = 0` 的跨境行显示 `已收货` + 副注 `待录实收`（部分实收显示 `部分收货` + `实收 X/Y`），非跨境行保留用途徽标并跟随订单头显示 `已收货`，严禁在「已收货」页签内误显 `待收货 / 在途`。

- **顶部快捷状态 Tabs**：`全部` / `待判定用途 (N)` / `待关联 SKU (N)` / `待收货 / 在途 (N)` / `部分收货 (N)` / `已完成` / `已关闭` / `自用归档`。计数胶囊预留固定最小宽度（`min-w-[2ch]` tabular-nums）。
- **筛选工具栏**：来源平台（Phase 1 仅 `1688`，Phase 2 扩展 `厂家直采`）、供应商、外部物流阶段（待发货/在途/已完成/已关闭）、下单时间范围（默认最近 90 天）、关键词搜索（采购单号 / 1688 订单号 / 商品标题 / 内部 SKU 编码 / 供应商名）。
- **表格关键列**：复选框 | 采购单号 / 1688 单号 / 外部物流状态（冻结列） | 供应商 | 1688 商品标题 & 规格（附安全拼装的 `detail.1688.com` 外链图标） | 用途（内联 `Select`） | 预期 SKU（匹配态 `Badge` + 关联入口） | 数量（订购 / 在途待收 / 已收良品） & 金额（折后行额 / 分摊运费 / 隐含优惠提示） | 履约状态 `Badge` | 操作（收货确认 / 售后冲减 / 详情）。
- **结构化查询与字段约束**：

| 区域 | 字段名 | 控件 | 默认值 | 修改约束 |
| --- | --- | --- | --- | --- |
| 查询 | 状态页签 Tab | COSS Tabs | `全部` | 枚举：`all`/`unclassified`/`unlinked_sku`/`pending_receipt`/`partially_received`/`completed`/`closed`/`personal_use` |
| 查询 | 采购来源 | Select | `全部来源` | Phase 1 枚举：`all`/`1688`（Phase 2 扩展 `factory_direct`） |
| 列表 | 用途（行内） | Inline Select | `待判定` | 已入账行改为 `自用` 触发 `AlertDialog` + 余额校验 |
| 列表 | 预期 SKU | Badge + 抽屉按钮 | 自用=无需关联；跨境=匹配态 | 未入账前可改；已入账禁用直接换绑；**仅记映射，不写报价** |
| 列表 | 实收数量 & 实收规格 | 仅通过「收货确认工作台」提交 | `received = 0` | 禁止列表盲点过账；有差异必选处置方式 |

### 8.2 其他关键页面与组件
- **1688 导入向导（`#procurement-import`）**：Step 1 `Empty` Dropzone → Step 2 列映射对照 → Step 3 校验预览（顶部挂载可聚焦错误汇总 `role="alert"` + 行内快捷标用途）→ Step 4 幂等提交与导入历史/失败 CSV 下载。
- **SKU 关联抽屉（COSS `Drawer`）**：顶部展示 1688 原信息 + Offer ID/SKU ID；智能推荐 Top 3 卡片；全局检索；默认勾选「记住该外部商品与规格映射」（**无任何写入报价开关**）；底部「基于本行新建商品/SKU」跳转新建并保留主数据 `待补资料` 状态；支持「保存并下一条」。
- **成本账本页（`#procurement-cost-ledger`）**：`SKU 当前成本总览` Tab（含点击打开历史 `purchase_cost_lots` 抽屉，可清晰看到因错规格改收、短装吸收或超收摊薄产生的每批单价）+ `成本流水明细` Tab（不可变流水 + CSV 导出）。

---

## 9. 异常场景、边界条件与健壮性设计

| 异常/边界分类 | 具体场景 | 系统预期处理与降级策略 |
| --- | --- | --- |
| **1688 Excel 格式边界** | 纵向合并单元格订单跨 20+ 行；19 位订单号/OfferID/SKU_ID 精度风险；`W` 货号为 `-9.24` 负数样字符串；日期为 Excel 1900 序列浮点 | 基于 `A` 列非空边界向前填充订单头并核对 `AC` 行数；所有 ID/货号/运单号强制按字符串解析；防公式注入转义仅用于导出 CSV，入库原样存纯值；兼容 Excel 1900 序列浮点转 `+08:00` |
| **平台优惠与对账边界** | `H` 列为 0 但实付款小于 `F + G`；极端小额红包导致实付款小于运费；0 元赠品行 | 自动计算 `implicit_discount_amount`，以 `paid_total_amount` 为基准倒推折后净货款（极端情况按比例缩减），保证分摊之和精确等于 `paid_total_amount` |
| **重复导入与并发冲突** | 同文件连导多次、跨天导出时间窗口重叠、外部状态变“交易成功”后重导、双击“确认收货” | 导入严格按 `(org, '1688', order_id, line_id)` 幂等，绝不触发收货与账本写操作；收货接口强制校验 `Idempotency-Key` + `sku_cost_balances` 行锁 `SELECT ... FOR UPDATE` |
| **实物验收与串号防护** | 少到、多到、错规格（发来另一个颜色/尺码）、运输破损 | 少到分批继续在途或短装关闭吸收余费；多到摊薄不虚增总额；错规格写入人工指定的 `actual_sku_id` 且**禁止写入映射记忆表**；破损不入可售良品库存 |
| **多租户与权限越界** | 跨组织绑定 SKU 或 `actual_sku_id`、仅 `purchase.view` 调用导入或收货接口 | 复合外键 `(organization_id, sku_id)` 强约束；所有写接口校验 `purchase.edit`，越权统一返回 `403/404` |

---

## 10. 可量化、可自动化测试的验收标准（Acceptance Criteria）

所有验收标准均须可在 Playwright E2E（真实 Web → API → PostgreSQL）与服务端单元/集成测试中直接断言验证：

### 10.1 1688 导入解析与「重复导入零重复入账」幂等验收
- **AC-1.1（真实样例结构与隐含优惠解析正确性）**：使用还原真实 1688 样例结构（含 38 列纵向合并单元格多品订单、Excel 1900 序列日期、`Offer ID + SKU ID`、`-9.24` 字符串货号、`交易关闭`（含已付/未付）、及 `F=8.0, G=6.0, H=0.0, I=11.0` 隐含优惠）的测试文件导入：
  - 解析耗时 `< 3,000 ms`，10 笔订单 49 行 `100%` 还原；
  - 19 位订单编号与 13 位 SKU ID 无精度截断；
  - 2 笔 `交易关闭` 订单自动归入 `已关闭` 状态，不进入 `待判定用途` 积压；
  - `9900000000000000001` 的折后净货款解析为 `5.000000`、运费 `6.000000`，合计可资本化基准精确为 `11.000000`。
- **AC-1.2（重复导入零重复入账——核心强化）**：
  1. **同文件多次重复导入**：将包含 20 笔订单（50 行）的文件连续导入 **3 次**：第 2、3 次导入结果断言 `created_count = 0`、`skipped_count = 50`，`procurement_orders` 与 `procurement_order_lines` 行数无增长。
  2. **跨时间窗口重叠 + 已收货订单重导**：对其中的订单 O1 完成用途判定、SKU 关联及全额收货入账（`SKU-1` 余额 `qty = 10, total_cost = 110.000000`）后，再导入一份与首批**重叠 15 笔订单（含 O1，且将 O1 的外部状态改为 `交易成功`）+ 新增 5 笔订单**的文件：
     - 断言仅新增 5 笔订单，`O1` 的 `purpose`、`sku_id`、已收数量保持不变（仅更新 `source_order_status = '交易成功'`）；
     - 断言全过程 **`procurement_receipts` 新增行数为 `0`、`purchase_cost_lots` 新增行数为 `0`、`inventory_cost_ledger` 新增流水数为 `0`**；
     - 断言 `SKU-1` 的 `qty_on_hand_costable` 仍精确为 `10.000000`、`total_cost_amount` 仍精确为 `110.000000`（重复导入造成的重复入账误差严格为 `0`）。
- **AC-1.3（增量快照更新与人工保护）**：导入后将行标记为 `personal_use` 且绑定 SKU 后，修改外部文件订单状态与运单号再次导入：仅更新外部状态与运单号，人工已标记的 `purpose` 与 `sku_id` 零覆盖。
- **AC-1.4（部分失败隔离）**：含 98 合法行 + 2 非法行（数量 `0`、单价 `-5`）的文件，顶部错误汇总可聚焦并定位行号，确认导入后 `98` 行入库、`2` 行记录在错误表并可下载 CSV。

### 10.2 用途区分与数据隔离验收
- **AC-2.1（未判定阻断收货）**：`unclassified` 行调用收货确认接口必须返回 HTTP `400/422`（`procurement_purpose_unclassified`），流水新增为 `0`。
- **AC-2.2（用途判定不触发入账）**：将 `cross_border_stock` 行绑定预期 SKU 后（尚未执行收货确认），断言 `fulfillment_status = 'awaiting_receipt'`、`pending_receipt_qty = ordered_qty`，且 `inventory_cost_ledger` 与 `sku_cost_balances` 变动严格为 `0`。
- **AC-2.3（自用隔离与误标回冲防负）**：自用行归档后零流水、零余额变化；已入库 `10` 件/`¥110.00` 行误标改自用，可用量足够时写 `purpose_reversal_out (-10, -110.000000)`，可用量不足（如剩余 `4 < 10`）时服务端拒绝并返回错误码。

### 10.3 商品主数据关联验收（只记映射不写报价）
- **AC-3.1（`Offer ID + SKU ID` 精确记忆闭环）**：手工将 `(supplier, OfferID=1044000036419, SKUID=6288000070012)` 关联至 `SKU-1` 并勾选“记住映射”；随后导入同供应商同 `(OfferID, SKUID)` 的新订单，100% 命中 Level 1 推荐 `SKU-1`（`>= 95%`）。
- **AC-3.2（只记映射不写参考报价——新增）**：完成 AC-3.1 关联并保存后，查询数据库断言：`external_sku_mapping_memory` 新增 `1` 条有效映射，而 **`sellyond.supplier_offers` 表新增记录数为 `0`、既有报价记录 `updated_at` 与 `unit_price` 零变更**。
- **AC-3.3（新品快捷建档与安全链接）**：基于采购行新建商品后生成合法 `PD` / `PD...-1` 编码，主数据列表显示 `待补资料` 且不写入 `supplier_offers`；含 `javascript:alert(1)` 非法链接或非法 Offer ID 必须被拒绝。

### 10.4 收货确认、差异处置与 MWAC 成本计算验收（数值基准）
- **AC-4.1（混采折后金额分摊 + 自用隔离 + 多次 MWAC）**：
  - 第 1 单含 3 行（`SKU-A` 10 件折后净货款 `100.00`、`SKU-B` 5 件折后净货款 `100.00`、自用 2 件折后 `50.00`），整单运费 `25.00`：按折后金额分摊，`SKU-A` 摊 `10.00`、`SKU-B` 摊 `10.00`、自用摊 `5.00`（不入跨境成本）。收货确认输入各自实收良品等于订购数后：`SKU-A` `qty = 10, total_cost = 110.000000, unit_cost = 11.000000`；`SKU-B` `qty = 5, total_cost = 110.000000, unit_cost = 22.000000`。
  - 第 2 单再购 `SKU-A` 10 件 @ `¥14.00`（运费 `0`）并全额收货：`SKU-A` `qty = 20, total_cost = 250.000000, moving_avg_unit_cost = 12.500000`。
- **AC-4.2（少到货：分批继续在途 vs 短装关闭余量吸收运费）**：
  - **用例 A（分批继续在途 `wait_backorder`）**：采购 `SKU-C` 10 件 @ `¥10.00`，运费 `20.00`。第 1 次收货人工输入 `good_qty = 6` 并选 `wait_backorder`：入账 `60.00 + 12.00 = 72.000000`，`SKU-C` `qty = 6, unit_cost = 12.000000`，`pending_receipt_qty = 4`，待分摊运费余额 `8.000000`；第 2 次收货输入 `good_qty = 4`：入账 `40.00 + 8.00 = 48.000000`，`SKU-C` `qty = 10, total_cost = 120.000000`，`pending_receipt_qty = 0`。
  - **用例 B（短装关闭 `close_shortage`）**：采购 `SKU-D` 10 件 @ `¥10.00`，运费 `20.00`（实付 `120.00`）。实到 `good_qty = 8` 并选 `close_shortage`（录入 2 件货款退款 `20.00`，运费未退 `0`）：`SKU-D` 入账 `80.00 + 20.00 = 100.000000`（`unit_cost = 12.500000`），`pending_receipt_qty = 0`，`allocated_fee_planned` 剩余 `0`，状态 `closed_with_variance`。
- **AC-4.3（多到货免费摊薄 vs 拒收多余件）**：
  - 采购 `SKU-E` 10 件 @ `¥10.00`，运费 `20.00`（总净支付 `120.00`）。
  - 人工录入实收 `good_qty = 11` 并选 `accept_overage_free`：断言 `SKU-E` `qty = 11`、`total_cost = 120.000000`、`moving_avg_unit_cost = 10.909091`（不虚增总成本）。
  - 若另一相同订单录入实收 `11` 并选 `reject_overage_return`：断言仅入库 `10` 件/`120.000000`，`rejected_qty = 1`。
- **AC-4.4（错规格按实收 SKU 入账且不污染映射记忆）**：
  - 采购行预期 SKU 为 `SKU-X`（原成本余额 `qty = 0, total_cost = 0`），净支付总成本 `100.00`。
  - 收货确认时人工切换「实收规格不符」并选择 `SKU-Y`（`accept_as_actual_sku`）录入 `good_qty = 5`：
    - 断言 `SKU-X` 余额仍为 `qty = 0, total_cost = 0`（零串号污染）；
    - 断言 `SKU-Y` 写入批次与流水：`qty = 5, total_cost = 100.000000, unit_cost = 20.000000`；
    - 断言 `external_sku_mapping_memory` 中该 `(Offer ID, SKU ID)` **未新增指向 `SKU-Y` 的映射**。
- **AC-4.5（破损件不入可售库存 & 售后冲减 & 账实零差）**：
  - 采购 `10` 件总成本 `100.00`，人工录入 `good_qty = 9, damaged_qty = 1`（选良品吸收）：`qty_on_hand_costable = 9, total_cost = 100.000000`。
  - 已入库仅退款与退货冲减：接 AC-4.1 `SKU-A`（`20 件 / 250.00`），仅退款 `10.00` → `qty=20, total_cost=240.00, unit_cost=12.000000`；退货 `5` 件（原批 `14.00`）→ `qty=15, total_cost=170.000000, unit_cost=11.333333`。
  - 任意操作后，`sum(inventory_cost_ledger.qty_change) == sku_cost_balances.qty_on_hand_costable` 与 `amount` 对账差严格为 `0`。
- **AC-4.6（收货并发与重复点击幂等）**：携带相同 `Idempotency-Key` 并发 POST 两次收货确认请求，仅产生 `1` 张 `procurement_receipts` 与 `1` 条 `inventory_cost_ledger`。

### 10.5 租户隔离与权限验收
- **AC-5.1（跨租户拒绝）**：组织 A 创建的采购单、导入任务、收货单与成本流水，组织 B 访问或绑定组织 B 的 `actual_sku_id` 均返回 `403/404`。
- **AC-5.2（能力控制）**：仅 `purchase.view` 的 Member 无法执行导入、改用途、关联或收货确认（API 返回 `403`）。

---

## 11. 实施分期路线图（Roadmap — 按答复 #4 调整）

| 阶段 | 目标范围 | 关键交付物 | 退出/上线条件 |
| --- | --- | --- | --- |
| **Phase 1（首批 MVP：1688 采购、实物验收与 MWAC 成本闭环）** | 1688 导出（XLSX/CSV）解析导入 + 两层幂等（零重复入账） + 用途区分（仅判定单据正确） + `Offer ID + SKU ID` 主数据关联（只记映射不写报价） + **收货确认工作台（实收数量与规格人工录入 + 少到/多到/错规格/破损差异处置）** + 混采运费按折后金额/数量分摊 + MWAC 批次与不可变账本 + 激活 `purchase.view`/`purchase.edit`（`catalog_version = 3`） | 新增 PostgreSQL 迁移脚本（由负责人审阅手工执行）；服务端 `ProcurementService`；前端 3 个新页面与 COSS 组件；全套单测与 Playwright E2E | AC-1.1 至 AC-5.2 全部 E2E 通过并经 LAN CI/QA 门禁 |
| **Phase 2（厂家直采手工建单）** | **仅包含厂家直采手工建单**：支持无 1688 导出文件的线下/工厂直采手工建单表单（供应商选择/新建、商品行录入、运费与税点/付款条件记录、合同/送货单凭证附件上传至受控存储），建单后直接复用 Phase 1 的用途区分、SKU 关联、在途待收货、收货确认与 MWAC 成本账本 | 厂家直采手工建单表单与接口、凭证附件上传校验、复用链路 E2E | 不重写成本账本内核，直采单完整跑通在途 → 收货确认 → MWAC 记账 |
| **Phase 3（远期扩展，当前暂不考虑）** | 1. 拼多多（PDD）订单导入适配；<br>2. 对接库存内核模块（物理库位 `inventory_movement` 与库存预留）；<br>3. 对接财务模块（Ozon 销售 COGS 结转、`unabsorbed_variance` 核销与单品全链路毛利报表） | 后续按专项需求另行立项评审 | 当前不纳入 Phase 1 / Phase 2 排期与设计约束 |

---

## 12. 风险、埋点与确认状态总表

### 12.1 关键风险与对策
1. **1688 导出未来新增/改名列风险（低-中）**：已通过真实 50 列样本完成锁定，同时保留导入向导第 2 步手工列映射保存预设兜底。
2. **漏做收货核验或错绑 SKU 污染 MWAC（中）**：列表禁止跳过实收输入一键入账；错规格强制入账到人工指定的 `actual_sku_id` 且不写入自动映射记忆；支持不可变红字冲减纠偏。

### 12.2 核心数据埋点事件（服务端审计）

| 事件编码 | 触发条件 | 记录关键参数（不含敏感隐私） |
| --- | --- | --- |
| `procurement.import_previewed` | 上传 1688 文件完成预检 | `organization_id`, `file_format`, `row_count`, `valid_count`, `failed_count`, `duration_ms` |
| `procurement.import_committed` | 确认导入任务提交完成 | `organization_id`, `job_id`, `created_count`, `updated_count`, `skipped_count`, `failed_count` |
| `procurement.purpose_marked` | 修改采购行用途 | `organization_id`, `line_count`, `from_purpose`, `to_purpose`, `actor_id` |
| `procurement.sku_linked` | 确认预期 SKU 关联（不写报价） | `organization_id`, `sku_link_method`, `confidence_level`, `remembered`, `created_new_product` |
| `procurement.receipt_posted` | 收货确认过账并生成成本流水 | `organization_id`, `receipt_id`, `line_count`, `variance_line_count`, `spec_mismatch_count`, `capitalized_cost_total`, `fee_allocation_method` |
| `procurement.ledger_reconciled` | 成本流水与余额对账完成 | `organization_id`, `checked_sku_count`, `mismatch_count` |

### 12.3 负责人决策闭环清单（全部已落地）

| 原编号 | 议题 | 负责人答复 | v0.2 落地情况 |
| --- | --- | --- | --- |
| **OPEN-01** | 1688 真实样例核对 & 重复导入幂等 | 提供 `1688-orders-sample.xlsx`；要求强化重复导入零重复入账 | **已闭环**：§3 完成 6 项实测锁定；§10.1 强化 AC-1.2 零重复入账用例。 |
| **OPEN-02** | 混采运费分摊默认口径 | 确认按折后货款金额比例分摊，收货前可切按数量 | **已闭环**：§0、§6.1、§7.1、AC-4.1 已定稿。 |
| **OPEN-03** | 供应商参考报价处理 | 只记映射，不写参考报价 | **已闭环**：已全面移除写 `supplier_offers` 设计，新增 AC-3.2 断言零写入。 |
| **OPEN-04** | 分期交付范围调整 | Phase 1 确认；Phase 2 仅厂家直采手工建单；PDD 等放 Phase 3 暂不考虑 | **已闭环**：已更新 §0、§1.3、§8.1、§11 路线图。 |
| **NEW-05** | 新增「收货确认」环节设计 | 待判定仅判单据正确；实收数量与规格需再次人工输入 | **已闭环**：新增 §2.3 三维在途模型、§6 收货确认与差异处理完整设计、§10.4 AC-4.2~4.6。 |
