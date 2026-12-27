# Ozon 在线商品 API v0.1

- 状态：商品清单、详情与在线指标来源已接入；更新后的完整 E2E 需在维护者审阅并应用 PostgreSQL 015 后验收
- 日期：2026-12-09
- 入口：`#ozon-online-products`，导航路径为 **OZON → 在线商品**
- 数据：组织私有 SellYond 表；原清单 schema 见 `supabase/manual/014-ozon-online-products.sql`，指标来源状态与仓库明细增量见 [`database/migrations/015-ozon-online-product-metrics.sql`](../../database/migrations/015-ozon-online-product-metrics.sql)。此处仅引用 PostgreSQL SQL 文件，不依赖 Supabase 服务；当前开发/测试边界见 Accepted [ADR 0044](../decisions/0044-local-postgres-development-and-test.md) 与 [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md)

## 授权与租户

所有路由通过应用自有 HttpOnly Cookie 会话认证。`organizationId` 用于定位当前页面组织；服务端仍逐请求检查活跃组织成员并对每个店铺/商品/SKU/run 限定组织范围。请求体不接受租户 ID。活跃 Admin 和 Member 均可读取清单、触发同步、查询 SKU、关联和解除关联。API 不返回 Ozon 凭证明文、密文、nonce、标签或密钥版本。

店铺凭证读取仅在服务器端通过 ADR 0042 的 AES-256-GCM 解密服务完成。没有已配置的活动密钥、凭证密文损坏、店铺未连接或凭证失效时均 fail closed。

## 端点

| 方法与路径 | 参数 | 返回/语义 |
| --- | --- | --- |
| `GET /api/ozon/stores?organizationId={uuid}` | 当前页面组织定位值 | 当前组织活跃 Ozon 店铺安全摘要与最近同步结果 |
| `GET /api/ozon/stores/{storeId}/products?organizationId={uuid}` | `q`、`status=unknown\|archived`、`mappingStatus=linked\|unlinked`、`cursor`（十进制 offset）、`limit`（1–100） | 当前存储清单页、下一页 cursor 与有效 SKU 摘要 |
| `GET /api/ozon/skus?organizationId={uuid}&q=...` | 当前组织内 SKU 搜索，最多 50 条 | 仅活跃商品和活跃 SKU |
| `POST /api/ozon/stores/{storeId}/sync?organizationId={uuid}` | 必填 `Idempotency-Key`（1–200 ASCII 可见字符） | 同步 run；相同幂等键不重复创建 run；不同请求键可发起新同步 |
| `GET /api/ozon/sync-runs/{runId}?organizationId={uuid}` | 当前组织与 run ID | 运行状态、页数/商品数、时间及安全错误类别 |
| `PUT /api/ozon/stores/{storeId}/products/{listingId}/mapping?organizationId={uuid}` | `{ "skuId": "<uuid>" }` | 事务内结束旧关联并建立唯一有效 SKU 关联，写组织审计 |
| `DELETE /api/ozon/stores/{storeId}/products/{listingId}/mapping?organizationId={uuid}` | 无 | 幂等结束有效关联并保留历史，实际变更写审计 |

跨组织、跨店铺、无效或已归档 SKU 统一返回 `404 not_found`。成员角色由当前会话对应的服务端 membership 检查，不信任 URL 或 query 自报权限。

## Ozon Seller API 已核验范围

每个分页批次调用 `POST /v3/product/list` 后，再将该页最多 100 个 `product_id` 传给 `POST /v3/product/info/list`。清单请求固定使用 `Client-Id`、`Api-Key`、`Content-Type: application/json`，每页 `limit=100` 并按 `last_id` 继续；在售与归档分别查询。清单的 `product_id`、`offer_id`、`sku` 以及详情的 `name`、`primary_image[]`、`images[]`、`created_at` 和已核实状态字段被窄化解析并持久化。主图取 `primary_image` 首项；该数组为空时取 `images` 首项。仅保存无 userinfo 的 HTTPS 图片 URL；格式无效日期不写入。

Ozon 官方 `/v3/product/info/list` schema 已通过文档 UI 核实：`items[]` 提供 `id`、`name`、`offer_id`、`images[]`、`primary_image[]`、`created_at`、`is_archived`、`is_autoarchived`、`visibility_details.has_price/has_stock`、`statuses` 和可选 `volume_weight`。详情批量上限为 1000。当前每页 100，因此按页请求详情低于上限。详情缺少体积重量时请求 `/v5/product/info/prices` 的明确 `volume_weight` 字段；在线商品列表口径按 Ozon 商品列表以 kg 展示，不从实重或尺寸估算。若详情与成功的 v5 回退都未返回重量，存储中的 last-good 值可保留用于恢复，但当前 API/UI 按 unknown 返回并显示“—”，该次同步标为 partial；不能将旧重量伪装成本次确认值。

在线指标来源均在现有后台同步 run 内按独立来源处理，源失败不阻断商品列表 `last_id` 分页。来源尝试时间、最近成功时间、脱敏失败类别和相关上游 HTTP 状态写入 `metric_source_state`；失败时保留旧值。基础清单成功而指标来源失败或部分覆盖时，run 标记为部分完成，页面明确说明清单已完成、指标不完整；没有指标值但没有上游失败的未知状态单独展示，不当作请求失败。

- **价格**：在线商品页在价格信息区域分行展示 `/v5/product/info/prices` 的 `items[].price.marketing_seller_price`、`min_price` 和 `price`，分别标为“卖家营销价”“最低价”“商品价格”。三者均按自己的原始金额和嵌套 `currency_code` 显示，不换算、不补默认币种；0 是有效值。字段缺失只影响该行并保留该字段上次成功值及告警状态；不把卖家营销价或最低价称作买家网站价。该同步不再请求商品网站价报告。
- **rFBS 库存**：先按 `/v2/warehouse/list` 完整 cursor 分页，只有 `is_rfbs === true` 且 `status === 'created'` 的仓库视为当前有效 rFBS；仓库目录在服务端按组织/店铺缓存 60 秒。再按 SKU 和 `warehouse_id` join `/v2/product/info/stocks-by-warehouse/fbs` 的完整分页，只汇总这些仓库的 `free_stock`，不合并普通 FBS 或 FBO，不再读取 `/v4/product/info/stocks` 与 `/v1/analytics/stocks`。无 rFBS 库存记录显示“—”，不解释为 0；明确返回 rFBS `free_stock=0` 才显示 0。库存接口失败时仅保留此前明确 scoped 为 rFBS 的值；旧混合 `warehouse_stock` 不作为 rFBS 历史值。
- **部分状态与未知**：价格字段状态分别保存在 `metric_source_state`；rFBS 库存状态独立保存。字段缺失/币种未返回、未知仓库 ID、重复记录冲突会显示字段级黄色告警；完整 API 请求没有该商品的 rFBS 库存记录属于未知，不显示 0 或异常图标。失败时不覆盖字段上次成功值。存储复用迁移 015 的 JSONB，不扩展现有 `website_price` 或旧混合 `warehouse_stock` 列。
- **平台 SKU**：只接受规范正 int64 十进制值；0、缺失、前导零和溢出值留在基础清单但不进入指标批次，不覆盖已有关联或指标值。
- **内容评级**：当前暂停同步，不调用 `/v1/product/rating-by-sku`；在线商品页显示“暂不接入”，既有值保留，旧来源失败状态在下一次同步时改为暂停状态。
- **单品评价数**：当前暂停同步，不调用 `/v2/review/list`；在线商品页显示“暂不接入”，既有值保留，旧来源失败状态在下一次同步时改为暂停状态。
- **消费者星级**：Seller API 没有已核验的单品消费者星级来源，继续保持未知；不使用评论中的单条 rating、店铺总数、抓取均值或内容评级替代。

用于确定以上子集的 Ozon 官方资料：

- 商品列表方法与版本替换：[Seller API 商品方法更新公告](https://dev.ozon.ru/news/497-Novye-metody-dlia-raboty-s-tovarami-tsenami-i-kontentom-Seller-API/)。
- 列表分页请求示例包含 `last_id`、`limit: 100`，并说明 ID 筛选可选：[Ozon 开发者社区：获取商品列表](https://dev.ozon.ru/community/1250-Spisok-vsekh-tovarov/)。
- `IN_SALE` 和 `ARCHIVED` 是官方示例筛选值：[在售商品示例](https://dev.ozon.ru/community/1250-Spisok-vsekh-tovarov/)、[归档商品列表说明](https://dev.ozon.ru/community/1696-Kakim-metodom-mozhno-poluchit-spisok-tovarov-v-arkhive/)。
- Ozon Sandbox 指南列出商品清单返回的标识 `product_id`、`offer_id` 和 `sku`；真实店铺 API 的完整当前响应 schema 仍需复核：[Seller API Sandbox 指南](https://dev.ozon.ru/start/562-Zapusk-Sandbox-v-Seller-API-novye-vozmozhnosti-dlia-integratsii/)。
- 官方角色表将清单、图片、内容评级、库存与价格读取归入 `Product read-only`；归档恢复 `/v1/product/unarchive` 属于写权限 `Product` 角色：[Seller API 角色映射](https://dev.ozon.ru/start/300-Mapping-rolei-i-metodov-Seller-API/)。
- Ozon 官方 FAQ 明确 Seller API 只能获取商品内容评级，没有单品用户星级；本页面“评级”列固定显示“—”，不使用网页抓取：[Seller API FAQ](https://dev.ozon.ru/start/257-Seller-API-FAQ-spravochnik-oshibok-i-sposobov-ikh-resheniia)。
- v5 价格对象将卖家营销价、最低价、商品价格和币种置于 `items[].price`；CNY 是按账号合同选择的支持币种，不能根据站点猜测或换算：[商品价格方法公告](https://dev.ozon.ru/news/787-Vazhnye-izmeneniia-v-metodakh-otchetov-Seller-API/)、[多币种合同说明](https://docs.ozon.com/global/en/accounting/receiving-payments/multicurrency/)。
- FBS/rFBS 仓库库存使用新版 `/v2/product/info/stocks-by-warehouse/fbs`，仓库分类使用新版 `/v2/warehouse/list`：[官方方法切换公告](https://dev.ozon.ru/news/688-Izmeneniia-v-metodakh-dlia-raboty-so-skladami-i-ostatkami-FBS-i-rFBS/)、[仓库分页公告](https://dev.ozon.ru/news/641-Izmeneniia-v-metodakh-Seller-API-rasshirenie-limita-na-sozdanie-skladov-FBS-rFBS/)。rFBS 依据 `is_rfbs`，只聚合 `free_stock`；普通 FBS/FBO 不进入当前列表数值。
- 单品评价数用 `/v2/review/list` 的 SKU 批量过滤和完整 `has_next` 分页取数，按 `review.id` 去重；该接口受“管理评价”或 Premium Pro 订阅限制，失败时保留旧值：[评论接口更新公告](https://dev.ozon.ru/news/695-Obnovleniia-v-metodakh-dlia-raboty-s-otzyvami-i-voprosami-v-Seller-API/)、[Ozon 评论接口权限说明](https://dev.ozon.ru/start/367-Metody-upravleniia-otzyvami-v-Seller-API)。
- volume weight 仅接受详情或 `/v5/product/info/prices` 的 `volume_weight`；Seller API 官方商品报告/接口 schema 仍是单位核验依据：[商品接口文档](https://docs.ozon.ru/api/seller/)。

商品列表响应仍按当前已实现的 `result.items` 与 `result.last_id` envelope 窄化 fail-closed 解析。当前 Ozon `product/info/list` 字段依据官方文档 UI schema；真实店铺样本未在此变更中用于字段扩展，因此解析只接受已确认字段，不对价格、库存或其他详情字段做猜测。

## 目前留空的字段与状态

`channel_listing_current_details` 持久化详情端点确认的主图、图片数组、创建时间及状态快照；`channel_listings.title` 保存商品名称。三项 v5 卖家价格、scoped rFBS 可售数和体积重量按上方来源写入 JSONB/当前字段；单品评价数与内容评级暂停同步且保留既有值，状态标记为 paused，不参与同步部分完成判定；消费者星级保持 NULL/未知。归一化状态以 `/v3/product/list` 的 visibility 为准：`IN_SALE` 清单记录标为 `on_sale`，`ARCHIVED` 清单记录标为 `archived`。详情中的 `visibility_details.has_price/has_stock` 与顶层归档 flags 独立保存；详情字段缺失或 `has_stock=false`（包括 0 库存）不覆盖清单状态，也不推断为下架。原始完整详情仅在用户打开诊断窗口时按需读取并脱敏，不落库或记入日志。

`/v2/product/pictures/info` 与消费者星级来源仍不调用；列表没有从 Ozon 网页或第三方服务取数的后门。Ozon 官方已公告 `total` 将在 2026-12-07 弃用并由 `total_items` 替代；本实现不依赖该计数，而按 cursor/`last_id` 迭代。[官方公告](https://dev.ozon.ru/news/801-Otkaz-ot-polia-total-v-metodakh-Seller-API/)

## 同步语义

`channel_sync_runs` 为组织、店铺和 `Idempotency-Key` 唯一。每个成功商品页在事务内幂等 upsert Listing/identifier/current detail，并递增 run 计数、刷新 `updated_at`；每个外部页请求前也刷新运行心跳。详情/指标来源失败不停止商品清单分页；不会因页面失败删除既有商品或 SKU 映射。一个完整 run 从头重同步，每个来源分别写入成功值与时间、失败类别及 stale 状态。错误记录仅保存稳定类别，不写原始 Ozon 响应或凭证。

店铺列表读取或下一次同步开始时，会把 `updated_at` 超过 5 分钟的 `running` 标记为 `partial` 并追加审计。下一次同步可用新幂等键重新从第一页同步，既有页面通过 Upsert 保留/更新；`next_cursor` 目前只用于诊断，服务不会从中断游标续传。超过心跳窗口的页面耗时尚未在真实数据库压测，需合成数据 E2E 核实。

`POST /sync` 在持久化 `running` run 后立即返回；现有 Node.js API 进程通过后台任务执行分页清单、详情读取和逐页数据库事务，不引入外部队列。页面以 1–15 秒递增间隔轮询 `GET /sync-runs/{runId}`，在每页进度变化后刷新列表，完成后刷新店铺摘要。一个店铺仍由数据库唯一索引限制为最多一个 `running` run；相同幂等键不会重复启动后台执行。API 进程退出后没有自动续跑：run 心跳超过 5 分钟时，下一次店铺读取、状态轮询或新同步请求会将其标为 `partial` 并审计；用户以新幂等键从头重试，已提交页通过 Upsert 保留。该实现不保证进程退出期间自动恢复，也未做大店长时运行压测。

## 归档恢复

没有启用恢复路由或 UI 按钮。虽然 Ozon 官方公开资料说明 `/v1/product/unarchive` 可恢复商品、自动归档商品每日上限为 10，并提供 429 响应头 `Item-Rate-Limit-Remaining` / `Item-Retry-After`，实际账户的 Product 写角色、当前接口请求/响应 schema 和成功后的结果语义仍未验证。恢复需待这些内容与使用角色核验后实现，且必须再次读取真实商品状态，不能直接把 UI 标成在售。[归档说明](https://dev.ozon.ru/start/293-Seller-API-arkhivatsiia-i-razarkhivatsiia-tovarov/)、[429 更新](https://dev.ozon.ru/news/742-Vazhnoe-obnovlenie-metoda-v1-product-unarchive/)

## PostgreSQL schema 与 E2E

[`014-ozon-online-products.sql`](../../supabase/manual/014-ozon-online-products.sql) 是历史路径下的 PostgreSQL schema SQL 记录，新增指标列由项目维护者审阅并应用通用迁移 [`015-ozon-online-product-metrics.sql`](../../database/migrations/015-ozon-online-product-metrics.sql)。此 API 说明不授权数据库变更；开发 Agent 不创建数据库、不运行未经授权的手工迁移。开发/测试使用 200 本机 PostgreSQL，符合 Accepted ADR 0054，不依赖 Supabase/Worker 运行时。

E2E 可用现有本机 Ozon adapter 测试入口提供受控 Seller API 响应；认证会话、组织授权、数据库写入、审计、SKU 归属和映射仍须走真实应用/数据库。该桩不能证明真实 Ozon 响应 schema、Seller API 角色或字段语义。
