# Item 420：v16 桌面筛选与采购汇总行修复

- 基线：`44c69b0afef0dbfa998a59e8d905c730719551a1`（与 `origin/main` 一致，PR #411）
- 修复分支：`fix/v16-filters-summary`
- 归档证据：[`evidence/item-420-v16/`](../evidence/item-420-v16/)，包含按编号提供的 1、2、3、4a、4b 五张原始截图副本。

## 四项结果与归因

1. **在线商品状态筛选：历史语义不一致，PR #411 未引入。** `apps/desktop/src/ozon.rs` 的状态分类自 `e900c5ce6` 起持久化 `on_sale`、`off_sale`、`pending`；桌面展示层在 `local-api-bridge.ts` 将 `readyToSell || status === 'on_sale'` 映射为在售，其余映射为归档。旧 SQLite 查询却把 UI 选项 `archived` 直接与持久化 `status` 比较。PR #411 扩展了 `online_products_query` 的统计与映射筛选，但保留了该直接比较。现查询在计数与分页两处使用同一个 UI 状态谓词，`all` 归一为空筛选，并为在售/归档/未知分别筛选；Rust 测试验证正反结果，桌面 E2E 走页面和 IPC bridge。
2. **订单“全部”空列表：根因在 PR #411 之前，#411 让计数与列表分歧更明显。** `967036a7` 和 `44c69b0` 中 bridge 都把 `status=all` 原样交给 SQLite；`order_list` 的 `normalized_status=?1` 遂排除所有数据。#411 新增真实总数，故页签计数与空列表同时出现；其变更没有新增 `all` 处理。现 bridge 将 `all` 转成空筛选，回归同时断言全部页签非空且列表计数一致。
3. **采购用途筛选：历史桥接遗漏，PR #411 未引入。** `productAttribute` 一直由页面写入 URL；`967036a7` 和 `44c69b0` 的本地 bridge 都只传关键词且未应用用途。现用途进入 Tauri IPC 参数、SQLite 明细查询；未命中订单头不生成来源缺失占位行。bridge 在筛选后计算行数、页数和分页范围，E2E 断言非匹配行被排除且 `totalCount` 为筛选后数量。
4. **采购汇总行靠左：#411 前已存在，截图问题与其无关。** 在 `967036a7` 中，汇总行布局已经采用 `space-between`，供应商片段 `flex: 1 1 160px` 且左对齐，操作区也可扩展，因此来源文本留在实付金额之后而按钮漂向右侧。现供应商文本右对齐并贴近右侧操作区，操作区收缩到内容宽度；组行单元格承担底色，`.order-group-info` 与 `.order-group-frozen-info` 保持透明，让 TableFrame 的 hover 底色连续显示。item410 原 selected/group 测试中过时的“冻结子 div 与单元格计算底色相同”断言已改为验证分组 td 背景统一且子 div 透明；新增 800px/1440px、明暗主题的默认/hover 与水平/垂直滚动检查。

## 基线负控

以下负控在临时、隔离的 `44c69b0afef0dbfa998a59e8d905c730719551a1` worktree 中运行；只把合成 fixture/断言临时带入 baseline 以触发旧实现，未改目标分支的历史代码：

- **商品状态**：用真实持久化值 `off_sale` 作为 UI“归档”数据，baseline SQLite 查询返回 `totalCount=0` 而回归期望 5，见 [`baseline-product-status-negative-control.log`](../evidence/item-420-v16/baseline-product-status-negative-control.log)。目标 Rust 测试 77/77 通过；在售结果只含 `on_sale`，归档结果只含 `off_sale`。
- **订单全部**：桌面回归显式点击“全部订单”；baseline bridge 令列表与总数为 0，回归期望 111，见 [`baseline-orders-all-negative-control.log`](../evidence/item-420-v16/baseline-orders-all-negative-control.log)。为到达该断言，隔离测试仅将不相关的“全部商品”直接路由预期改为 baseline 的 0。
- **采购用途**：隔离测试将订单状态 mock 设为返回全部行以越过订单 baseline 缺陷；baseline bridge 忽略 productAttribute，结果为 55 行/2 页而回归期望 1 行/1 页，见 [`baseline-procurement-purpose-negative-control.log`](../evidence/item-420-v16/baseline-procurement-purpose-negative-control.log)。
- **汇总行**：隔离测试同样 neutralize 了前序订单缺陷，并接受 baseline 未筛用途时的 55 行结果以到达布局检查；baseline `text-align` 为 left、回归期望 right，见 [`baseline-summary-alignment-negative-control.log`](../evidence/item-420-v16/baseline-summary-alignment-negative-control.log)。

## 验证

- `cargo test --locked`：77 passed。
- `pnpm lint`：通过，保留仓库既有 lint warnings。
- `pnpm typecheck`：通过。
- `pnpm build`：通过；Vite 报告既有大 chunk warning。
- `playwright.v15-pagination-sync.config.ts`：1 passed；首页在售行 10/10 均为“在售”且不含归档记录，归档查询只返回归档项，全部状态返回 112 条；显式切换“全部订单”后断言首屏 10 行且 totalCount 111；同时覆盖采购用途筛选分页 total、采购汇总行两种视口和桌面 IPC bridge 路径。
- `pnpm preview:item410-procurement:test`：7 passed；覆盖采购冻结列、横纵滚动、TableFrame、选中行与分组背景。明暗/窄宽 E2E 实测默认组底色分别为 light `color(srgb 0.98639 0.98639 0.98639)`、dark `color(srgb 0.101377 0.101395 0.101396)`；hover 分别为 `rgba(0,0,0,0.016)` 和 `rgba(255,255,255,0.03)`；冻结 child 为透明 `rgba(0,0,0,0)`，横向滚动后再纵向滚动时，冻结 left 相对 scrollport 分别稳定在 800px 的 40px 与 1440px 的 52px，测量日志见 [`frozen-hover-scroll-diagnostic.log`](../evidence/item-420-v16/frozen-hover-scroll-diagnostic.log)。
- `playwright.item394-procurement-order-header-preview.config.ts`：同一 1 项几何断言在修复分支与隔离基线均失败。最终目标日志 [`item394-target-final.log`](../evidence/item-420-v16/item394-target-final.log) 测得金额列右缘 1307px、用途选择器左缘 954px（断言要求右缘不高于左缘减 8px）；基线日志 [`item394-baseline-44c69b0.log`](../evidence/item-420-v16/item394-baseline-44c69b0.log) 测得 1302px 与 949px。两轮以同一 E2E 用例、1440px viewport 和同一合成 fixture 运行，在相同第 118 行断言失败；几何差均约 350px，可确认此失败已存在于 44c69b0。
- SellYond 私有 LAN CI：实现提交 `eca3ba36d98c643a0d39cc752277df473c0e728f` 的 `pnpm ci:local` 在 VM 准备阶段退出（exit 1）。脚本 [`ops/ci/prepare-local-ci-template.sh`](../../../ops/ci/prepare-local-ci-template.sh) 下载源为 `https://mirrors.huaweicloud.com/ubuntu-cloud-images/noble/current/noble-server-cloudimg-amd64.img`，仓库期望 SHA256 为 `04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94`；只读重取的实际值为 `8b30889c4dd7210ebb9a875fb57ea0a678064afcbeea2c73fc921352dacf8757`，详情见 [`ci-image-checksum-diagnostic.log`](../evidence/item-420-v16/ci-image-checksum-diagnostic.log)。失败记录存于 [`ci-image-checksum-diagnostic.log`](../evidence/item-420-v16/ci-image-checksum-diagnostic.log)。失败阶段为 `prepare-local-ci-template.sh` 的下载后 sha256 check、VM 创建前；当前 worktree 的 `.local-ci/images` 只有空目录和锁文件，没有已校验 base image 或 template，无法恢复可信资产。未修改 pin、未绕过校验、未使用历史 waiver；公开 GitHub Actions 未启用、未触发。

## 文件

- `apps/desktop/src/business.rs`：商品状态谓词、采购用途 IPC/SQL 筛选和 Rust 回归。
- `apps/web/src/lib/local-api-bridge.ts`：订单 `all` 归一、商品 `all` 归一、采购用途传递与过滤后分页。
- `apps/web/src/features/procurement-orders/procurement-orders.css`：汇总来源文本和操作区右对齐；分组冻结子内容透明，由组行单元格承载默认及 hover 背景。
- `tests/e2e/v15-pagination-sync.spec.ts` 与 `tests/e2e/item410-procurement-tableframe.spec.ts`：桌面 bridge 筛选、列表计数、透明 hover 子内容及跨主题/视口滚动回归。
- `docs/project-memory/evidence/item-420-v16/`：原始截图副本。

## QA 交接

请 QA 在精确修复 SHA 上复核四项；重点确认桌面安装版真实 Tauri IPC 对商品状态与采购用途的请求参数/SQL 结果、订单“全部”标签计数与非空首屏一致，以及采购汇总行在宽窄视口右对齐且 item410 冻结列/背景门禁通过。另记录 item394 旧金额列几何断言的失败，不以历史 waiver 代替当前 SHA 门禁。私有 LAN CI 当前被镜像 SHA256 阻断，须由运维核验并恢复可信的 CI guest image 校验资产，再对最终分支 SHA 重新运行权威 CI；本次没有 CI 成功结论。
