# 采购管理 Phase 1 Batch 3：验收与视觉勾稽

## Item 191 工作流修订（待本地验证）

- 采购主列表使用三个可重叠视图：全部订单（包含已关闭），待关联 SKU（跨境备货、无 SKU、未关闭），在途（跨境备货、未关闭且确认收货未完成/仍有应收数量）。如果同一订单仍有任一未分类行，该订单暂不进入主列表；`unclassified` 明细改由 `/api/organizations/:organizationId/procurement/purpose-queue` 返回并在独立队列中按明细计数。队列支持行级、整单和最多 100 行批量判定；更新后行立即离开队列，订单在最后一行分类后进入主列表。
- 主列表日期筛选使用 `ordered_at`；关键词包括订单/供应商/商品/物流单号及关联内部 SKU 编码和名称。商品属性仅 `all`、`cross_border_stock`、`gift`、`consumable`。
- `database/migrations/022-procurement-source-receipt-return-snapshot.sql` 是未执行的前向草案，增加可空来源快照字段且无回填；`received_good_qty` 不变。只有来源明确给出的状态才投影为实际收货数量；未知保留为 null，已确认未收货投影为 0，完整退货/来源关闭投影为 0，订单仅在来源关闭或所有行完整退货时派生关闭。
- 负责人提供的真实 1688 样本已只读检查：存在“订单状态”列，但没有独立可确认的收货标记、退货标记、退货数量或收货/退货状态列。因此不将“订单状态”、物流字段或其他列推断为收货/退货，不新增猜测的外部字段名；导入预览明确提示缺字段且导入不清空已有来源状态。当前真实 1688 收货/退货字段映射仍待后续样本确认。
- 源字段投影单元测试覆盖未映射/未知、确认收货、部分/完整退货和来源关闭。XLSX 测试仍使用纯合成 fixture；真实工作簿及其行值未复制进仓库、测试 fixture 或数据库。

## 交付范围

- SKU 映射记忆按组织、平台、规范化供应商名、外部商品 ID、外部 SKU ID 识别；仅 active 记忆唯一。`supplier_id` 仅作可空引用。映射命中计数从 1 开始，确认时递增，幂等重放不重复计数。
- 候选按记忆、供应商货号、历史同商品同规格和 L2 模糊分数分层；L2 权重为历史 40、标题 Jaccard 30、规格 Jaccard 20、型号/货号 10，并按可用字段归一；等级阈值为 >=95、60–94、<60。
- 确认需要 `purchase.edit`，按组织 SKU、用途/关闭/收货状态、更新时间版本、100 行上限逐行加锁并同事务提交；幂等请求返回已保存结果。记忆管理受 `purchase.view`/`purchase.edit` 控制。
- 快捷建档需要 `purchase.edit` 与 `catalog.edit`，走 `CatalogService` 生成 PD/SKU 编码；不接收报价数据，商品资料完整度由目录服务从缺失字段推导。任何实现路径均不写 `supplier_offers`。
- 采购页提供 7 个状态页签、7 列表格（独立选择框 + 6 数据列）、L1 行/订单建议确认、L2 COSS 右抽屉 Top 3、全组织 SKU 搜索、快捷建档、记忆管理和映射建议通知。保留原 5 个用途值；待收货/在途保留未关联跨境行，关闭/已收货行锁定。
- 采购查询从客户端 500 行截断改为服务端 20/50/100 行分页，并支持来源、下单日期（默认最近 90 天）、供应商、物流、SKU 状态与关键词筛选；关键词覆盖物流单号、规格及供应商货号。

## 同批 P0 细项

| 差异 | 落实位置 | 证据 |
| --- | --- | --- |
| 单一 table/thead、分组头行、固定 7 列、关键识别列冻结、独立选择框 | `apps/web/src/features/procurement-orders/index.tsx` | `tests/e2e/procurement-review-screenshots.spec.ts` 断言 7 列；新截图 `list-*`、`05-unclassified-bulk-actions-*` |
| 订单头摘要/实付、非零优惠、明细默认完整展开、单一状态徽标、整单仅作用于未判定未锁定行 | 同上 | `09-order-group-expanded-*`、`06-one-order-mixed-purpose-*`；AC-2.2 E2E |
| 标题剥离规格后缀、单行截断/title、1688 无下划线胶囊、货号/型号/平台 ID/SKU 同行、净额副行 | 同上 | `10-quantity-amount-detail-*`、`computed-style-populated-1920.json`；断言无 Offer 标签 |
| 用途 Select 与采纳建议同行；费用/归档语义在状态列；筛选空态可重置 | 同上 | `07-purpose-suggestion-confirmation-*`、`06-one-order-mixed-purpose-*`；`procurement-purpose.spec.ts` |
| 仅 6 个批量动作，精确计数文案，无批量“待判定” | 同上 | `05-unclassified-bulk-actions-1920x1080.png`；批量用途 E2E |
| `采购管理` 面包屑、COSS 无权限 Alert、tracking number/规格/货号关键词、搜索框宽度和移动端导入顺序 | `AppShell.tsx`、`App.tsx`、采购列表/导入组件 | `computed-style-1920.json`；`mobile-import-step1-footer-375.json`；导入 E2E |
| workbench 动态采购审计文案、`PAGE_VALUES` 采用 `procurement-orders` | `workbench/index.tsx`、`apps/server/src/app.ts` | 源码核对；工作台与权限回归 |

## 迁移说明

`database/migrations/021-procurement-sku-mapping.sql` 采用 `BEGIN/COMMIT`，可重复添加字段/索引/表并重建具名约束；这是前向迁移，不提供自动回滚。它为采购行增加关联状态和审计元数据，建立租户映射记忆与确认幂等表，设置组织/SKU/供应商/操作者外键、RLS 与 `REVOKE`。active 唯一键只包含映射身份字段；初始 `hit_count=1`。迁移不更改 `supplier_offers`、采购金额或原始来源快照。

原批次 3 实现轮没有应用 021、创建数据库或写入真实 49 行数据；当时的截图轮次因缺少迁移而跳过 AC-3.1–3.4。2026-12-16 样式复测使用时，批准的本地开发/测试库已具备 021 所需 schema；该复测没有应用迁移或修改真实采购数据。

## 计算样式实测与裁定（原批次 3 提测截图）

证据来自本分支锁定 Playwright Chromium；采购页桌面视口 1920×1080，文件 `test-results/private-procurement-batch3-screenshots/computed-style-1920.json` 和 `computed-style-populated-1920.json`；窄屏 Footer 使用 375×812，文件 `mobile-import-step1-footer-375.json`。实测组织为 `SellYond E2E Test Organization`，用户 `E2E Admin`；该组织只有合成 E2E 数据。整组回归期间有 585 行合成数据；本截图场景上传 49 行合成样本，无真实 49 行。

| 项目 | 原型/裁定基线 | 实测值 | 结论 |
| --- | --- | --- | --- |
| 页面容器 | ADR 0036 Onest；14px | `Onest, "PingFang SC", "Microsoft YaHei", sans-serif`，14px/400/21px | 达标 |
| h1 | 18px/600 | 18px/600/25.2px | 达标 |
| 副标题 | 原稿 13px；本轮按 COSS `text-sm` | 14px/400/21px，`text-muted-foreground`（computed srgb 0.406311/0.40639/0.406398） | 采用 PM/QA 13→14 豁免 |
| 页头导入 Button | ADR 0029，36px；圆角取 COSS token | 14px/500/20px，36px 高，8px 圆角 | 达标；使用 `rounded-md` |
| 7 页签轨 | muted token；轨圆角 COSS `rounded-md` | 背景 black/4%，`rgb(104,104,104)` 前景，34px 高、8px 圆角；无 `/72` class | 达标；COSS muted-foreground 对 #f5f5f5 对比度 5.11:1 |
| 单项页签 | COSS 默认 | 14px/500/20px，30px 高、8px 圆角；未选中 muted-foreground | 采用 COSS 默认；无页面级字号覆盖 |
| 摘要 | 12px | 12px/400/16.2px，muted-foreground | 达标 |
| 搜索 Input | COSS Input 34px、`rounded-md` | 318×34px（1920 viewport），8px 圆角；placeholder 含“物流单号” | 达标；逻辑覆盖 trackingNumber |
| 采购来源 Select | COSS Select；标准宽度邻近 `w-44` | `sm:w-44`；桌面高 36px | 达标 |
| Step 1 上传标题/说明 | 16px/600；12px muted | 16px/600；说明 12px、muted-foreground | 达标 |
| 375px Step 1 Footer | 主按钮在说明上方 | Chromium 375×812：主按钮 top=684px，步骤说明 top=780px | 达标；截图 `01-import-step-1-upload-375x812.png` |
| 表格/用途列 | min-width 1140px；用途列至少 196px | 1648px 渲染宽（可用空间），用途列 269.17px；表头 14px/500/14px | 达标；样式取证来自本地合成 49 行视图 |
| 明细行与 hover | COSS 2% black hover | 14px/400/20px；hover computed `rgb(250,250,250)`；明细高度 85px | 达标 |
| Step 1 Dialog | `rounded-xl` | 页面组件应用 `rounded-xl`；焦点继续 COSS ring | 类名核对；Dialog token computed 值未单独记录 |
| 1688 外链 / 规格徽标 / 用途 / 状态徽标 | COSS tokens；不用硬编码颜色 | 1688 link 12px、8px 圆角、无下划线、muted token；规格 Badge 12px/500、6px 圆角；行用途 Select 32px 高/10px 圆角；状态 Badge 12px/500、`bg-warning/8` | 本地合成明细行实测；行内 Select/Badge 采用 COSS 默认/compact 例外 |
| 搜索 placeholder | 应含 tracking number | 文案含“物流单号”；测试 `placeholderIncludesTrackingNumber=true` | 达标；不是把英文 `trackingNumber` 字面展示给用户 |
| 面包屑 | `采购管理` | DOM 导航采集包含 `采购管理` | 达标 |

规格字面尺寸与 token 冲突时，以 COSS 最近标准 token 为准；本批已记录的豁免是副标题 13→14px。全局字号 token 统一列为跨页待办，不在采购页另加字号规则。按钮/Select 的行内紧凑尺寸按 ADR 0029 表格密度例外；线上 QA 账号及外部 computed-style 取证未提供，不冒充线上实测。

## 截图对照

同框对比 HTML：`test-results/private-procurement-batch3-screenshots/comparison-board.html`。它将批准线框与本分支新生成截图按列表、抽屉、待关联池、快捷建档、映射管理和 1920/1440/1280/375 四种视口成对展示。合成预览截图位于同目录 `list-*`、`drawer-*`、`pending-pool-*`、`quick-create-*`、`memory-manager-*`；线框图对应 `wireframe-{list,drawer,pool,create,memory}-*`。导入和状态差异截图也在该目录。图像均是当前分支近期 E2E 新生成，并非旧草图充当实测。

持久化本地预览：`http://localhost:39023/#procurement-orders`（Web）；API health：`http://127.0.0.1:39777/health`。仅使用 `pnpm dev:branch` 的临时端口，不占用 5173/8787/37895。

## 门禁结果

- `pnpm typecheck`：通过。
- `pnpm lint`：通过；输出只有已有组件 lint warning。
- `pnpm --filter @sellyond/server test:unit`：86/86 通过。
- `pnpm test:automation`：213/213 通过，含 021 迁移契约。
- `node --env-file=/home/developer/workspace/SellYond/.local-ci/SellYond/.env.local scripts/run-e2e-locked.mjs pnpm test:e2e --grep procurement`：14 通过、3 跳过、0 失败；AC-2.2、权限、导入、建议、列表分页/来源/日期过滤和五视图截图通过。命令通过项目授权的开发根配置向子进程提供连接环境，连接值未打印。
- Web 构建随 E2E 通过；bundle 501 kB 提示仍存在。
- 原批次 3 提测轮未触发 KVM CI；当时若无 021，候选记忆/快捷建档会因缺少 `sellyond.external_sku_mapping_memory` 返回 service unavailable。2026-12-16 使用已配置 schema 的本地测试库补跑 AC-3.1–3.4，结果见后续复测记录。

## 待 QA 与自审偏差

- 当前仅使用本地 Chromium + `E2E Admin` 合成账号；QA 线上账号 computed-style 取证和 QA Manager 提供的含 49 行预览 URL 尚未收到。外部 token/颜色取证、跨账号差异及 QA 最终验收待复核。
- 原批次 3 截图在未应用 021 的测试状态下只证明 Dialog 外框、未证明有记忆行或 L1/L2 候选；2026-12-16 本地锁定 E2E 已通过 AC-3.1–3.4 持久化断言，并生成带合成映射行的 `memory-manager-1920x1080.png`。此结果不代表 QA 账号或线上环境已验收。
- 构建 bundle 超过 500 kB 的 warning 仍在；本次未扩展到 bundle 拆分。

## 采购样式基线修订

- 依据 Accepted [ADR 0056](../decisions/0056-procurement-workbench-style-baseline.md)，采购页使用作用域基准样式；筛选和日期范围同处首行，批量条独立常驻，同单明细保持展开，行悬停和选中状态覆盖冻结列。Button/Select 新增的紧凑变体不改变其他页面的现有尺寸。
- E2E 截图用例新增导入、列表、悬停/选中、批量条、SKU 抽屉、快捷建档和映射记忆的 1920×1080 输出；本地锁定 E2E 已使用合成账号和采购数据生成，路径见后续复测记录。

## 2026-12-16 样式复建复测

- `node` 经 `loadLocalDevelopmentEnvironment()` 加载并验证本地 main worktree 私有数据库配置，只将 URL 传给 `scripts/run-e2e-locked.mjs` 子进程；未输出或复制连接凭据。未创建数据库、运行迁移、触碰真实 49 行或使用 5173/8787、预览服务。
- 锁定采购 E2E：17/17 通过、0 失败、0 跳过。AC-3.1/3.2 同一用例、AC-3.3、AC-3.4 均通过持久化断言；AC-3.5 租户隔离、导入、用途、分页/筛选和截图用例也通过。
- 1920×1080 截图在 `test-results/private-procurement-batch3-screenshots/`：`list-all-1920x1080.png`、`list-row-hover-1920x1080.png`、`list-row-selected-1920x1080.png`、`05-unclassified-bulk-actions-1920x1080.png`、`01-import-step-1-upload-1920x1080.png`、`sku-drawer-1920x1080.png`、`mapping-memory-1920x1080.png`、`quick-create-1920x1080.png`、`pending-pool-1920x1080.png`。完整视口矩阵另含 `list-*`、`pending-pool-*`、`drawer-*`、`quick-create-*`、`memory-manager-*`（1920/1440/1280/375）。
- `layout-evidence-1920.json` 记录筛选行 1650×36px（无横向溢出）、独立批量条 1650×44px；商品列 560.31px、内部 SKU 列 230.72px、履约列 181.27px 且右对齐。`drawer-evidence-1920.json` 记录右抽屉 540px 宽并在视口内；`computed-style-1920.json` 与 `computed-style-populated-1920.json` 核对 Onest、18px H1、30px Tabs、12px 表头、13px 表体和 28px 行用途 Select。
- `comparison-board-2560x960.png` 同框比较 Batch 2 原型截图、Batch 3 批准布局截图和当前实现。未触发 KVM CI 或独立 QA；线上外观差异仍由后续 QA 复核。

## 2026-12-16 筛选几何与 Tab 字号复核

- 移除关键词输入框与 16.8rem 固定桌面宽度的冲突。1920×1080 下关键词控制为 `left=611.41/right=855.20`，供应商筛选从 `left=864.20` 开始，间隔约 9px；`controlsDoNotOverlap=true`。
- 样式探针现在选择采购状态页签而不是应用壳的首个 Tab；采购页签实测 13px/500/17.55px、30px 高，Onest；基线断言覆盖 H1 18px。
- 锁定采购 E2E 最终 17/17 通过、0 失败、0 跳过，AC-3.1–3.4 包含在本轮；截图与 JSON 由同一完整运行生成，位于忽略目录 `test-results/private-procurement-batch3-screenshots/`。
