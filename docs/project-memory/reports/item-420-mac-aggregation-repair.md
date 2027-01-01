# Item 420 Mac 聚合后的商品与订单筛选修复

- 状态：代码修复与本地回归完成；修复 SHA 待 Mac 诊断构建和负责人手动重同步核验。
- 分支：`fix/item420-procurement-summary-alignment`
- 父候选：`68ecc88fb3452f3e623d1d164876fb7f5be9b561`
- 真实数据依据：负责人只读聚合，Mac app data DB 的 org=`local`，未读取明细行、凭证或直接连接该库。

## 负责人提供的聚合

- 商品 `status × ready_to_sell` 唯一组合只有 `on_sale × 1 = 112`。负责人确认店铺并非全部在售；实际数据排除了 `off_sale + ready_to_sell=1` 冲突假设。本修复没有以该假设为依据改查询。
- 订单 `normalized_status` 为 `awaiting_deliver=1, cancelled=9, delivered=30, delivering=69, shipped=2`，合计 111；实机“全部订单”tab 计数 111、列表 0。
- 采购用途没有新增 Mac 实机复测，保持原验证边界。

## 商品根因与修复

- `OzonClient::product_pages` 原来只请求 `/v3/product/list` 且 `visibility=ALL`。Ozon 官方 Seller API 定义 `ALL` 为排除 archived 商品，并要求通过 `visibility=ARCHIVED` 单独读取归档商品；因此先前同步永远不会把归档行写入本地表，归档筛选只能为 0。[官方 API 文档](https://docs.ozon.ru/api/seller/en/?__rr=1)；[Ozon for dev 的 archived 列表说明](https://dev.ozon.ru/community/1696-Kakim-metodom-mozhno-poluchit-spisok-tovarov-v-arkhive/)
- 原可售映射还把 `visibility_details.has_price=true` 单独视为 ready；价格存在不足以证明可售。现在移除该隐式条件，只承认明确 `IN_SALE`、`TO_SUPPLY`、`ready_to_sell`，保留库存为 0 的 TO_SUPPLY/ready-to-sell 状态；归档请求或 `is_archived` / `is_autoarchived` 会优先分类 off_sale。`pending` / `unknown` 不伪装为在售或归档。
- 同步对 ALL 和 ARCHIVED 两种 visibility 分别使用不透明 `last_id` 分页，按 product_id 去重。价格单独存在、REMOVED_FROM_SALE 不再触发在售。筛选 SQL 由规范状态字段区分 on_sale/off_sale/unknown。

## 订单路径与未定原因

- 页面 `loadOrders` 将 tab 状态 `all` 写到 URL query；页面 `api()` 调 `fetch`，`main.tsx` 安装的 local API bridge 接管 `/api/*`。bridge 读取本地设置后调用注册的 `ozon_orders_list`，参数为 `{status:null, offset:0, limit:10}`，另调用 `ozon_order_status_counts`。
- Rust handler 已在 `generate_handler!` 注册。`order_list` 的 count 与 rows 查询都只使用 `channel_order_postings WHERE organization_id='local' AND (?1 IS NULL OR normalized_status=?1)`；列表无额外 JOIN、store、映射或产品筛选。源码路径没有找到可解释 111/0 的额外条件。
- 使用负责人真实状态分布的 synthetic SQLite fixture，Rust list 返回 111 行/total 111，status counts 之和为 111；前端 bridge unit test 确认 `all` 被传为 null 并保留 111 total/10 行首屏。这些不是 Tauri runtime 证据。
- 真实 Mac 的 0 行根因仍未定；新 SHA 必须由负责人 Mac 诊断构建按 Option+Command+I 采集实际 command args/返回聚合。若实参不是 null，或实际 bundle 与 Rust SHA 不一致，再依该证据修复。负责人尚未提供诊断 IPC 或修复后手动同步的聚合结果。

## 验证

- `cargo test --locked`：79 passed。
- `local-api-bridge-orders.test.ts`：1 passed；验证 mock WebView bridge 参数，不模拟成真实 Tauri。
- `pnpm typecheck`：通过。
- `pnpm --filter @sellyond/web lint`：退出成功，仓库已有 lint warnings。
- `v15-pagination-sync.spec.ts`：1 passed，使用独立端口 4198；端口 4189 原已占用，未干扰。
- 不访问负责人个人 DB、不触发商品/订单同步、不构建发行包、不部署、不 push/PR/merge。

## 修改与证据

- `apps/desktop/src/ozon.rs`：归档 list 获取、状态映射、API mock pagination/status fixture。
- `apps/desktop/src/business.rs`：精确 status 查询、真实订单分布 list/count fixture。
- `apps/web/src/lib/local-api-bridge.ts`：按后端规范状态映射，unknown 不伪作 archived。
- `apps/web/tests/unit/local-api-bridge-orders.test.ts`：mock fetch/IPC bridge 参数与分页总数断言。
- Mac 使用步骤继续见 [`evidence/item-420-v17/mac-read-only-diagnostics.md`](../evidence/item-420-v17/mac-read-only-diagnostics.md)。

## 后续

- 项目经理安排 Mac 诊断构建重编译后收集真实商品/订单 invoke arguments、返回 counts、status histogram。
- 负责人亲自在修复版本中执行商品/订单同步并提供只读聚合；据此确认归档是否补入及订单列表是否仍为 0。
- 真实 Tauri runtime、Mac 数据重同步、Ozon 实际响应字段样本与采购用途实机路径仍未验证。
