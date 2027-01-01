# Item 420 v17 商品同步失败追踪

- 状态：本地防护修复完成；具体 Mac 上游错误仍需负责人一次真实 IPC capture 确认。
- 分支：`fix/item420-procurement-summary-alignment`
- 基线：`151bb0116ee1eedd7f596be67ab1ea53b4ab71ff`
- 输入证据：负责人提供的 [`v17 失败截图`](../evidence/item-420-v17/v17-diagnostic-product-sync-request-failed.png)，未读取其个人库、未执行同步、未调用 Ozon API。

## 初步定位

- 截图明确显示 generic toast“同步请求失败 / 操作未完成，请稍后重试”，不能从 toast 得知具体 API/字段失败。
- 实际入口为商品页 `POST /api/ozon/stores/{storeId}/sync`，本地 fetch bridge 调无参数 `ozon_products_sync_now`，Tauri command 在 blocking task 调 `ozon::sync_products`。被拒绝后，bridge 转为 `desktop_upstream_error`，页面捕获异常显示 toast；源码没有假定会有 `console.error`。
- 已存 Rust 记录不含细节：`sync_events.details_json` 仅 `{"ok":false}`，`sync_state.error_code` 仅 `sync_failed`。`OzonClient::post` 对非成功 HTTP 响应从受限 JSON 字段提取 method/path/status/code/message，并过滤凭证；命令 rejection 是当前能拿到的实际 error 详情路径。采集 wrapper 与一次手动操作说明见 [`Mac 诊断文档`](../evidence/item-420-v17/mac-read-only-diagnostics.md)。

## SKU/价格/写入证据

- 新 offer `mz-20270101-kfmy-001` 的 0 SKU / marketing/min 0 / 商品价 99.99 只来自截图。SKU `0` 会被 `positive_sku` 排除出 rFBS/评级批量查询，但不让商品同步失败；商品 ID 与 SKU 是不同字段，列表中的原样 SKU 仍展示。没有实际 API status 证明 0 是哨兵或脏数据，代码保留明确 0 值语义。
- v5 price 未给商品记录时，旧写法会把 `price_minor` / `currency` 写 NULL，且 `raw_json.price` 会被 null 覆盖。修复使 absent price object 保留已持久化的数值、币种及原价格快照；API 明确返回 `0.00` 仍写为数值 0，不当作缺字段。
- 同步先取得 ALL/ARCHIVED list 与 info/prices/stocks/rFBS/rating 批次，之后逐商品执行 SQLite 单条 upsert，没有整批 transaction。批量请求失败时商品 loop 尚未开始；若逐商品解析或写入中途失败，前面商品已持久化。重试以 `UNIQUE(organization_id, store_id, product_id)` 冲突更新，是同商品重复覆盖而非重复插入。
- ARCHIVED list 上的商品可能不在使用 visibility=ALL 的 v4 stock/price 映射中。现在明确 archive 且缺 stock 时按 0 库存分类为 off-sale；缺 price 时保留原有价格快照；非归档商品仍要求可解析 stock，缺失会返回具体错误。

## 回归

- 本地 mock HTTP sync fixture 模拟 ARCHIVED 商品缺少 stock 与 price、重复同步，以及已持久化价格 9999；验证归档按 0 库存落库、旧 price 和 marketing/min 快照保留、显式 API `0.00` 更新为 0、重复同步不重复插入。
- 该 mock 不证明负责人这次失败确实由 archive stock map 缺失造成。具体上游错误仍需用当前 Mac DevTools wrapper 捕获。

## 后续

- 负责人按文档只包装 `ozon_products_sync_now` command，手动点一次同步并回传受限 error object；不要自动触发或贴请求/响应整行。
- SKU/0 价格业务语义需要最小脱敏字段样本：masked product id、list visibility、info 的 `is_archived`/`is_autoarchived`/`statuses`/`visibility_details.has_price/has_stock`、prices 返回的 `price/marketing_seller_price/min_price/currency_code` 字段及类型；不得附 Client-Id/API Key、名称、offer、整条产品 JSON。
- 明确错误若不是 missing archived stock/price，再依实机证据调整，不扩大修复假设。
