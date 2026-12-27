# 采购管理 Phase 1 Batch 2 提测说明

## 交付状态

- 基线：`main@fbfd8cb0600fee781f690312d67d0b973e078ce7`。
- 分支：`891D3/item159-batch2-purpose-workbench`。
- 规划依据：仓库内未找到独立的 Batch 2 计划文件；实现边界依照本任务书、PRD AC-2.x、批次 1 开发交接和批次 1 API 契约核对。
- 范围：采购单据页内的四步导入弹层、采购列表和状态页签、逐行/批量用途判定、历史用途建议及人工确认、同单拆行混标、状态审计。
- 导航与页面结构反馈：侧栏一级“采购管理”仅保留二级“采购单据”；导入按钮在单据页操作区与待判定空状态中打开四步弹层，不再有独立导入菜单或路由。厂家直采建单以禁用的 Phase 2 状态预留，不实现表单；关联、收货、成本页后续可挂在同一采购组中。
- 用途页签显示“自用”，筛选枚举仍是 `personal_use`，历史用途和归档语义不变。批次 4 规划：收货功能上线后，在“待收货 / 在途”与“自用”之间新增“已收货”，纳入全部收货和部分收货采购单；批次 4 提测规格需覆盖，不属于本批实现。
- 数量显示收起无意义的小数尾零并保留有效精度（如 `100.000000` 显示为 `100`、`1.125000` 显示为 `1.125`）；金额在采购列表和导入解析预览中显示为两位小数并带 `¥`（如 `5.000000` 显示为 `¥5.00`）。格式化仅作用于 UI，API 与 `NUMERIC(20,6)` 存储保持六位精度，金额分摊和导入/成本语义不变。
- 持久化：无需新增迁移。批次 1 已有的 `purpose`、`sku_id`、`ordered_qty` 和 `received_good_qty` 支撑本批状态层；批次 1 导入 API 继续负责预览和来源快照提交。
- 成本边界：用途变更不会调用收货、成本批次或库存成本流水写入。跨境备货行以 `fulfillmentStatus = awaiting_receipt` 投影进待收货/在途页签，`pending_receipt_qty = ordered_qty - received_good_qty`；本批未启用 SKU 关联和到货过账。
- 数据范围：E2E 只用唯一合成订单和批次 1 合成工作簿；真实 1688 XLSX 仅执行预览 API，未调用导入 API，数据库计数前后不变。

## 实测 AC 证据

| 项目 | 实测值 | 结果与范围 |
| --- | --- | --- |
| AC-2.1 UI 边界 | 初始待判定 Tab 显示未判定行；待收货/在途计数 `0`；未判定行没有收货确认操作 | UI 定向 E2E 通过。收货 API 属于后续批次，本批没有可调用的收货接口，因此 HTTP `400/422 procurement_purpose_unclassified` 及流水计数断言留待收货批次。 |
| AC-2.2 用途进入在途 | 同一订单两行分别写入 `cross_border_stock` / `personal_use`；跨境行 `sku_id = null`、`received_good_qty = 0.000000`；导入夹具中订购数量 `1.000000`，待收数量仍为 `1.000000` | UI E2E 通过，跨境行进入待收货/在途页签。当前批次按任务要求在用途确认后进入 `awaiting_receipt` 投影；SKU 关联将在后续批次处理。 |
| 成本与余额隔离 | `procurement_receipts`、`purchase_cost_lots`、`inventory_cost_ledger`、`sku_cost_balances` 在判定前后均为 `null`（schema 不存在） | E2E 对四表逐一检查存在性与计数。由于批次 1 未建立这些表，本次以“表不存在且请求路径未写账本”作证，不伪报为已存在账本的零行数。 |
| AC-2.3 自用隔离 | 自用状态在同单拆行后仅作用于所选采购行；用途 API 不包含收货、成本流水或余额 SQL | 当前实现覆盖未收货标记和零成本隔离。已收货误标红字冲减、余额校验及 `purpose_reversal_out` 明确留待成本/收货批次，不纳入本批实现或通过声明。 |
| 导入错误行隔离 | 合成 49 行预览中 47 行可导入、2 行因重复外部行身份隔离；确认后写入 47 行、失败 2 行 | 四步导入 UI 定向 E2E 通过；真实 XLSX 预览另测 49/49 有效、0 错误。 |
| 真实 XLSX 只读预览 | 文件大小 `11,312` bytes；49 行；49 行有效；0 错误；10 单；解析器调用 `37.349 ms`；浏览器预览 API 往返 `81.597 ms` | 预览完成后 `procurement_import_jobs`、`procurement_orders`、`procurement_order_lines` 与导入审计计数前后相同。样例文件和样例行内容均未加入仓库。 |

## 测试与检查

以下命令均在目标 worktree 上运行；E2E 通过锁定入口连接已核验的既有 loopback `sellyond_dev_test`，未建库、未执行迁移，未触发 KVM CI，也未接触 `dev:main`。

- `pnpm typecheck`：通过，退出码 0（follow-up 实测）。
- `pnpm lint`：通过，退出码 0；全仓现有 53 条 warning，无 lint error；采购实现及新增 E2E 文件无新增 lint warning。
- `pnpm --filter @sellyond/server test:unit`：84/84 通过。
- `pnpm test:automation`：210/210 通过。
- `node --env-file=/home/developer/workspace/SellYond/.env.local scripts/run-e2e-locked.mjs pnpm test:e2e --grep 'procurement|keeps sidebar menu groups in their user-selected state'`：11/11 通过（单 worker，合成 fixture）。覆盖批次 1 导入回归、AC-2.2 状态/成本隔离、跨组织拒绝、四步内嵌导入和错误行隔离、空状态 CTA 与权限可见性、建议确认/批量判定、数量金额格式断言、采购组导航以及截图生成。
- 导航 E2E：1/1 通过；覆盖一级“采购管理”、唯一二级“采购单据”、既有 `#procurement-orders` 路由及跨页签保留展开状态。
- 数量/金额显示 E2E：读取预览 API 的六位原值 `100.000000`、`1.125000`、`5.000000`、`6.000000`，同时断言 UI 分别显示 `100`、`1.125`、`¥5.00`、`¥6.00`；采购列表 E2E 同时验证数据库六位值仍为 `1.000000` / `5.000000`，UI 显示 `1` / `¥5.00`。
- 真实 XLSX 只读预览 E2E（一次性执行的本地手工用例，未提交）：1/1 通过，采购任务/单据/明细/导入审计计数前后相同；`49` 行、`10` 单、`0` 错误；API 往返 `81.597 ms`。一次性测试文件与样例截图已移除。

## 截图

截图由 `tests/e2e/procurement-review-screenshots.spec.ts` 与空状态 E2E 生成，均为合成数据，四步流程显示在采购单据页弹层中，采购组展开且不含页内“采购单据”h1。路径为 `docs/system-framework/procurement-batch2-screenshots/`：

| 页面 | 视口 | 文件 |
| --- | ---: | --- |
| 导入第 1 步：选择文件 | 1920×1080 | `01-import-step-1-upload-1920x1080.png` |
| 导入第 2 步：解析预览与错误行隔离（数量精度保留、金额两位小数） | 1440×900 | `02-import-step-2-preview-1440x900.png` |
| 导入第 3 步：校验确认 | 1280×900 | `03-import-step-3-confirm-1280x900.png` |
| 导入第 4 步：入库前确认 | 375×812 | `04-import-step-4-commit-375x812.png` |
| 待判定用途与批量操作条 | 1920×1080 | `05-unclassified-bulk-actions-1920x1080.png` |
| 同单拆行混标 | 1440×900 | `06-one-order-mixed-purpose-1440x900.png` |
| 同商品历史建议与人工确认 | 1280×900 | `07-purpose-suggestion-confirmation-1280x900.png` |
| 待判定空状态与导入 CTA | 1920×1080 | `08-procurement-empty-state-import-cta-1920x1080.png` |

所有截图均为本地合成 E2E 生成，采购组保持展开；工具栏布局断言实测操作组位于页签下方同一行、与摘要留有间隔并贴齐右侧，状态页签与操作行间以分隔线区分。页内不再显示重复的“采购单据”H1。

## 提测前置与后续门禁

- 负责人先实机查看采购列表、四步导入、同单拆行混标和建议确认截图及分支预览。
- 项目经理安排独立 QA 与适用 CI 后，才进入后续门禁；当前 Draft PR 不合并、不部署、不触发 KVM CI。
- AC-2.1 的收货接口错误语义及 AC-2.3 已收货误标红字成本回冲需要后续收货/成本批次完成后再做完整验收。
- 批次 4 规格须在“待收货 / 在途”与“自用”之间加入“已收货”页签，并纳入全部收货与部分收货采购单；仅作为后续规格，不在批次 2 实现。

## 2026-12-15 第六至十项实现轮更新

本节记录较早提测快照之后的批次 2 总实现轮，只覆盖下述增补；前文截图目录仍保留负责人此前核对的文件。本轮不改批次 1 的导入、用途或金额计算语义。

- 页面改为无外层 Card 的采购单据页：六个不可换行 COSS 状态页签、关键词/供应商/物流筛选和视图摘要位于页面层；唯一 `.procurement-orders-table-frame` 包含批量栏、按订单分组的头部、可横向滚动的五列明细、底栏。订单头显示 1688 来源号、供应商、状态、物流、下单日期、完整行数与货品/运费/平台优惠/实付，并能折叠及按整单标记跨境或自用。
- 导入弹层按四步工作台实现：DialogHeader、COSS DialogPanel/ScrollArea 和 DialogFooter 固定在各自区域；Step 1 拖放区保留 sr-only 文件输入，Step 2 有摘要、限高错误列表和吸顶预览表，Step 3 为整行可点的确认项，提交成功后显示 COSS Alert。界面无嵌套 Card。
- 批次 2 用途五值为 `unclassified`、`cross_border_stock`、`gift`、`consumable`、`personal_use`；`gift_consumable` 页签只汇总未关闭的赠品/耗材。用途建议仍须人工采纳，历史用途冲突时为空。费用口径分别为营销与运营费用；只有跨境备货投影到在途。用途更新不触及收货或成本五表，原采购行金额和运费分摊快照不变。
- 新增前向迁移 `database/migrations/019-procurement-purpose-gift-consumable.sql`，仅扩展用途约束，保留 `NUMERIC(20,6)`。迁移 018 未修改，019 未应用。测试库当前仍处于旧约束，因此 AC-UI-2 四行混用途持久化 E2E 检查约束前置后跳过；不得将此项标成已通过，负责人审阅并应用 019 后需重跑该 E2E。
- 采购列表/预览数量去尾零并带单位，金额显示人民币两位小数；title 保留六位原值。AC-UI 页面断言检查无可见 `.000000`，E2E 读取的 API/数据库值继续保留六位。
- 本轮检查：`pnpm typecheck` 通过；`pnpm lint` 通过（无新增采购文件 lint error，仓库仍有已有 warning）；server unit `85/85`；automation contract `210/210`；四份采购 E2E 与导航 E2E 共 `11 passed, 1 skipped`（12 项，单 worker，唯一合成账号/组织；跳过项即待 019 的四用途持久化用例）。没有运行 KVM CI。
- 最新截图输出为 `test-results/private-procurement-batch2-screenshots/`，该目录被 Git 忽略，包含四步导入、待判定与混标、建议确认、折叠订单、空状态及数量/金额特写。本地预览由分支 Vite `http://127.0.0.1:37895/` 提供，并代理当前分支 API `127.0.0.1:34437`；两者健康检查均通过。
- 当前分支 PR #278 仍 Draft/Open；未合并、部署、应用迁移、运行 KVM CI 或触碰 `dev:main`。状态：待负责人审阅/应用 019 后补跑被跳过的 E2E，再按 PR 门禁继续。
