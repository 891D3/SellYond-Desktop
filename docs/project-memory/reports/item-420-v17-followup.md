# Item 420 v17 采购汇总行与实机筛选追踪

- 状态：本地 UI 修复已提交；Mac 实际 Tauri/个人库复核阻塞，未宣称完成实机验证。
- 分支：`fix/item420-procurement-summary-alignment`
- 基线：已 fetch 的 `origin/main`，SHA `8ac2eaaf31545f089e2b25dc8de0b6c5380ff291`，其历史包含 item420 merge commit `48c52c421ede644460977641b591284d0df44fb8`。
- 目标：修正 v17 截图中采购主行 1688 来源信息与批量用途/推荐 SKU 控件分离；追踪 v17 商品和订单筛选真实 Tauri command 路径。

## 结果

- v17 screenshot 5 及原 4a/4b、截图 6/7/8 已复制到本目录 `evidence/item-420-v17/`，原始证据不作修改。
- 448887 的布局改动只把 `.order-group-supplier` 文本设为右对齐并让按钮操作区独立 flex 布局；来源 span 仍位于 `.order-group-info`，控件在其外部的 `.order-group-actions`。因 span 仍是左侧 info 的子项，文本对齐规则不会把其 DOM 盒移动到按钮旁；此前自动化只检查内部 text-align，没检查 supplier/action 盒边界。
- 本分支把来源 span 和按钮放入同一 `.order-group-source-actions` 盒，作为组行 `colspan=6` 单元格内的第二个 Grid track；组信息允许换行，来源/按钮组保持相邻。修前 E2E 明确失败：800px group cell 右缘 521px，action 组右缘 740–759px，溢出 219–238px。修后同一 E2E 在 800/1440px、明暗主题均通过；source 宽 220px、控件间距 12px、组盒距实际 colspan cell 右缘 12px，且在两个视口均处于冻结列右侧。测试会打开“批量用途”下拉并检查选项可见，横向滚动到末端后复测。
- 核心历史 item410 冻结 hover/分隔线回归在完整 suite 中重新执行；本次未修改冻结层、默认/hover 背景或 sticky 规则。

## v17 筛选追踪与边界

- 页面 → URL：商品 `ozon-online-products/index.tsx:555–586` 的 `loadProducts` 把状态写入 `status` query；订单 `ozon-orders/index.tsx:458–486` 的 `loadOrders` 把 tab state 写入 query。
- URL → Tauri：`local-api-bridge.ts` 商品路由把 `status` 原值传到 `online_products_list`；订单把 `status=all` 转为 `status:null` 后传 `ozon_orders_list`。`ipc-client.ts` 使用 `window.__TAURI__.core.invoke`。命令在 `apps/desktop/src/business.rs` 定义并于 `apps/desktop/src/lib.rs` 的 `generate_handler!` 注册。
- Rust 数据路径：`online_products_list` 接受 status/search/mapping_status/offset/limit；count 与 page 共用 `online_products_query` 条件。在售为 `status='on_sale' OR ready_to_sell=1`，归档为 `status<>'on_sale' AND ready_to_sell=0`。冲突 fixture `off_sale + ready_to_sell=1` 当前会归到在售、不会归到归档；这只是已读到的 SQL 行为，Mac 聚合缺席，不能认定为实机根因。
- 订单 `ozon_orders_list` count 与 list 共用 `organization_id='local' AND (?1 IS NULL OR normalized_status=?1)`；理论上 null 应返回全部记录。尚未核实 v17 安装版是否加载此 bundle、实际 invoke 是否传 null、serde 参数接收值、Rust 与 Web bundle build SHA 是否一致，或该安装版是否连到同一库。
- 当前机器只有 Linux，没有已授权 Mac 会话、Mac 安装版或个人库通道。没有运行真实 Mac Tauri runtime，也没有读/写个人库。合成 bridge 与 SQLite fixture 不能替代这项验证。负责人 Mac 本机需按 [`evidence/item-420-v17/mac-read-only-diagnostics.md`](../evidence/item-420-v17/mac-read-only-diagnostics.md) 执行只读调用计数/状态聚合后，才能裁定后续修复。

## 验证

- 修前失败及修后通过同测量见 [`summary-alignment-before.log`](../evidence/item-420-v17/summary-alignment-before.log) 与 [`summary-alignment-after.log`](../evidence/item-420-v17/summary-alignment-after.log)。
- `pnpm preview:item410-procurement:test`：结果见 [`item410-regression.log`](../evidence/item-420-v17/item410-regression.log)；新布局定点回归见修后日志。
- `pnpm lint`：结果见 [`lint.log`](../evidence/item-420-v17/lint.log)。
- `pnpm typecheck`：结果见 [`typecheck.log`](../evidence/item-420-v17/typecheck.log)。
- 预览测试生成的 800/1440 明暗截图与几何输出位于本目录。
- 未构建发行版、未部署、未 push、未开 PR、未运行公开 Actions；预览 build 属于局部 UI E2E 所需的开发预览构建。

## 修改文件

- `apps/web/src/features/procurement-orders/index.tsx`
- `apps/web/src/features/procurement-orders/procurement-orders.css`
- `tests/e2e/item410-procurement-tableframe.spec.ts`
- `docs/project-memory/evidence/item-420-v17/`
- `docs/project-memory/reports/item-420-v17-followup.md`

## 后续

- 等负责人在 Mac 本机回传 build SHA、install/dev 入口、脱敏 IPC 计数和 SQLite 状态聚合；随后才能核对真实筛选语义和订单 all 失败路径。
- 800px 测试通过后仍需由独立 QA 复核；本地截图和 synthetic preview 不替代 Mac 安装版验证。
