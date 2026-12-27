# Ozon 在线商品与商品SKU关联开发交接 v0.1

- 状态：原型已确认，交接开发
- 日期：2026-12-01
- 原型：`docs/prototypes/ozon-online-products/index.html`（目标文件在当前版本中缺失）。
- 在线预览：`http://127.0.0.1:3425/a/xjgvmtg3uyavwbhmgkfh7fri4y/`（版本 6）
- 既有店铺配置交接：[Ozon 店铺配置开发交接 v0.1](./ozon-store-config-dev-handoff-v0.1.md)
- 相关决策：[ADR 0010](../decisions/0010-initial-application-stack.md)、[ADR 0025](../decisions/0025-coss-default-visual-system.md)、[ADR 0042](../decisions/0042-channel-credential-encryption.md)、[ADR 0043](../decisions/0043-ozon-integration-admin-only.md)

## 1. 功能概述

在现有 SellYond 应用壳中新增一级导航 **OZON** 和二级页面 **在线商品**。用户选择一个已配置的 Ozon 店铺，查看该店铺的商品清单，手动同步 Ozon 商品数据，并把单个 Ozon 商品关联到一个 SellYond 商品主数据 SKU。

同步数据、映射和店铺属于组织私有业务数据，必须按当前已认证组织和选定店铺隔离。此功能不属于 AGENTS.md 中 Ozon 公共市场数据例外，不得存入公共 `ozon_*` 数据表。

### 用户与权限

| 角色 | 权限 |
| --- | --- |
| 组织 Admin | 查看商品、手动同步、关联/解除关联商品 SKU、执行原型提供的归档恢复操作；另按 ADR 0043 管理店铺连接凭证 |
| 组织 Member | 查看商品、手动同步、关联/解除关联商品 SKU、执行归档恢复操作；不得读取或管理店铺凭证明文 |
| 未加入当前组织或已停用成员 | 无访问权限 |

页面/API 的组织上下文必须来自服务端认证会话。任何请求不得信任 URL、body 或查询参数中自报的 `organization_id`。UI 隐藏按钮不能代替 API 鉴权。

### 范围

- 店铺选项卡按组织内已配置的 Ozon 店铺切换；列表与同步状态按店铺隔离。
- 按状态筛选、按关联状态筛选、搜索、手动同步、商品主图及图片浏览。
- 一条 Ozon listing 最多关联一个 SellYond 商品主数据 SKU。首版不支持套装、多件装或一个平台 listing 关联多个 SKU。
- 读取店铺商品信息，不编辑 Ozon 商品标题、价格、库存或内容；归档恢复的可用性与写接口见 §6。

## 2. 功能清单与优先级

| 模块 | 功能点 | 优先级 | 验收要点 |
| --- | --- | --- | --- |
| 导航与页面 | 在既有应用壳新增 OZON 一级菜单、在线商品二级菜单 | P0 | 使用正式应用菜单与路由，不复制原型侧栏/顶栏；按组织访问控制 |
| 店铺切换 | 读取当前组织已配置的 Ozon 店铺并以下拉框切换；下拉框与商品搜索框位于同一行 | P0 | 不同店铺的列表、同步时间、关联均不串用；无店铺时提供明确空状态 |
| 商品同步 | 当前店铺触发手动全量同步，支持分页、幂等 upsert 与部分失败反馈 | P0 | 同步失败不删除既有商品或关联；重复同步不生成重复记录 |
| 商品列表 | 按确认原型展示状态、商品编码、商品 SKU、三项 Ozon 价格、rFBS 库存、评价、评级、内容评级、体积重量和创建日期 | P0 | 价格值逐行显示原币种；库存只计当前有效 rFBS 仓库；缺值/未知显示“—”，不得推算或伪造；原始响应不持久化 |
| 筛选与搜索 | 商品状态、关联状态、商品名称/货号/Ozon SKU 搜索 | P0 | 更换店铺后筛选值可复位；清除筛选恢复默认列表 |
| SKU 关联 | 从当前组织商品主数据中自助选择一个 SKU，保存/解除关联 | P0 | 服务端检查 SKU 属于当前组织；同一 listing 同时最多一个有效 SKU |
| 商品图片 | 列表展示 Ozon 主图，点击打开全部图片横向浏览层 | P0 | 仅使用所选店铺同步得到的图片 URL；图片缺失/加载失败有占位态 |
| 状态映射 | 把 Ozon 原始状态与库存映射成在售、准备销售、已下架、归档 | P0 | 保留原始状态；映射依赖 Ozon 当前 schema 和实测样本，未确认前不得硬编码猜测 |
| 归档恢复 | 对归档商品提供恢复操作 | P0* | 只在确认当前 Ozon API 方法、权限、限流和结果状态后启用；恢复不代表立即在售 |

\* 用户已确认归档商品可恢复，因此属于首版范围；当前 Ozon API 提供 `/v1/product/unarchive` 相关官方资料，但实际可用范围、所需角色与恢复后的原始状态必须在开发前核对。不得把应用内筛选状态直接改成“在售”。

## 3. 原型与正式应用落地

### 页面布局与交互

1. 保留应用壳、面包屑和页签导航；页面内容区不显示额外“在线商品”标题或描述。
2. 店铺下拉框与商品搜索框位于同一工具栏行；店铺切换后重新加载所选店铺数据，不沿用另一店铺的同步状态或关联状态。
3. 工具栏左侧依次为店铺下拉框、搜索框和“关联状态”下拉框；右侧依次为“清除筛选”“同步商品”。
4. 商品状态筛选与右侧最近同步时间、商品数量位于同一行。**不显示“连接正常”**。
5. 列表前三列固定：商品名称、商品编码、商品状态。商品编码单元格分两行显示货号（`offer_id`）和 Ozon SKU。状态列同时提供“原始数据”操作；点击后按需读取状态字段和当前商品详情响应，以 Dialog 展示来源接口、原始状态字段及格式化 JSON。JSON 展示需过滤凭证/密钥字段，完整响应不写数据库或日志。右侧其余列可横向滚动。
6. 商品名称左侧显示主图。点击主图打开图片浏览层，所有商品图片按横向顺序排列；支持滚动、关闭按钮、遮罩点击关闭、Esc 关闭及键盘焦点管理。
7. 点击商品的关联操作后打开右侧 Drawer，展示 Ozon 商品信息和当前组织商品主数据 SKU 搜索/单选；保存后即时更新行内商品SKU；解除关联需有明确反馈。
8. 归档恢复操作只对原始状态确认为归档的记录显示；执行后重新同步或刷新该商品状态。

### 正式代码落点建议

- Web：在 `apps/web/src/App.tsx` 增加对应页面路由/页面访问控制；用正式 `AppShell` 和 COSS 源码组件实现 Select、输入、表格、Drawer/Dialog、Spinner、Toast。
- API：在 `apps/server/src/` 按 `app.ts` 的路由组装方式增加 Ozon 在线商品服务；业务授权、外部 API 调用和数据库访问分别放入服务/适配层，不堆在路由处理器。
- 数据：当前 `supabase/manual/006-inventory-master-data.sql` 定义了 `channel_accounts`、`channel_listings`、`channel_listing_identifiers`、`listing_components`。本地服务端当前未发现这些 listing 的应用服务实现；SQL 存在不代表它已在目标数据库执行。不得连接数据库核查或执行 SQL，迁移只能以可审阅手工 SQL 交付。
- 复用现有组织商品主数据查询能力获取可选 SKU；只能返回当前组织内可操作的 SKU。

原型为离线 HTML，手工复现 COSS 形态；正式实现不能复制原型的自制通用控件 CSS。图片演示使用公开 Ozon 页面样例，正式实现必须使用当前店铺 API 返回的图片 URL。

### 状态/数据页面行为

| 区域/操作 | 正常态 | 加载态 | 空/边界态 | 异常态 |
| --- | --- | --- | --- | --- |
| 店铺 Tabs | 只显示当前组织 Ozon 店铺 | Skeleton/Spinner，避免串显旧店铺商品 | 无已配置店铺时提示先由 Admin 配置连接 | 店铺读取失败显示可重试错误，不暴露其他组织店铺是否存在 |
| 商品列表 | 分页显示该店铺最新同步结果 | 行 Skeleton 或 Spinner；同步运行时明确显示进度/时间 | 首次无商品、筛选无结果、从未同步分开表达 | API/数据库错误显示稳定错误码与重试入口，保留旧列表 |
| 手动同步 | 当前店铺可触发同步并显示最后同步结果 | 按钮禁用并显示“正在同步”；防止重复启动同店铺重复任务 | 尚无商品时仍可同步；切换店铺后只能对当前店铺触发 | 鉴权失败、Ozon 限流、凭证失效、超时、部分成功分别分类；不清空旧数据 |
| 搜索/筛选 | 即时筛选当前已同步数据 | 可继续使用现有列表并给出加载反馈 | 空结果提示清除筛选；长查询限制长度 | 校验非法筛选值并返回 400 |
| 关联 SKU Drawer | 选中单个有效 SKU 后保存启用 | 搜索 SKU 有独立加载态；保存中防重复提交 | 无候选 SKU 显示去商品主数据创建的提示；不支持多选 | SKU 不存在/跨组织/停用/写冲突时拒绝并保留原映射 |
| 图片浏览层 | 横向展示全部图片，主图先显示 | 单图懒加载 | 图片列表为空显示“暂无商品图片” | URL 不可用时单图占位，其余图片仍可浏览 |
| 归档恢复 | 显示原始归档类型和恢复结果 | 恢复中按钮禁用 | 自动归档恢复可能受 Ozon 限额限制 | API 拒绝/429 时保留归档状态、展示等待时间（若响应提供） |

## 4. Ozon Seller API 与数据映射

以下汇总 Ozon Seller API schema 与负责人已确认的 2026-12-09 商品页口径。商品清单、详情、三项价格及 rFBS 仓库库存按窄化映射实现；评价/评级接口仍暂停。

| 页面数据/行为 | API 方法建议 | 已知依据 | 开发前需验证 |
| --- | --- | --- | --- |
| 商品分页清单/在售筛选 | `POST /v3/product/list` | Ozon 官方文档确认 `visibility=IN_SALE`、`ARCHIVED`，分页使用 `last_id` 和 `limit`；项目实现每页 100 条 | 其余 visibility 值不在本功能范围内 |
| 商品标题、创建时间、主图和详情图 | `POST /v3/product/info/list` | 官方文档确认 `items[]` 含 `id`、`name`、`created_at`、`primary_image[]`、`images[]`；批量 `product_id` 最多 1000 个。`primary_image` 为空时按 `images` 首项作为主图 | `created_at` 的实际值为空时保持空；图片 URL 仅接受 HTTP(S) |
| 商品原始状态 | `POST /v3/product/info/list` | 官方文档确认顶层 `is_archived`、`is_autoarchived` 与 `visibility_details.has_price/has_stock`；`statuses` 原值保留供诊断 | 只按本文件已列规则归一化，不推断未知枚举 |
| rFBS 库存 | `POST /v2/warehouse/list` 与 `POST /v2/product/info/stocks-by-warehouse/fbs` | Warehouse v2 以 `warehouse_id` 和 `is_rfbs` 显式区分 rFBS；库存 v2 按仓库返回 `free_stock` 并使用 cursor 分页；方法版本迁移见 [Ozon 公告](https://dev.ozon.ru/news/688-Izmeneniia-v-metakh-dlia-raboty-so-skladami-i-ostatkami-FBS-i-rFBS/) | 只计 `is_rfbs=true` 且 `status=created` 的仓库；按 SKU+仓库 ID join 后汇总 `free_stock`；普通 FBS/FBO 不参与，无记录显示“—”而非 0 |
| 商品价格字段 | `POST /v5/product/info/prices` | `items[].price` 包含 `price`、`marketing_seller_price`、`min_price` 和 `currency_code`；价格请求与响应按 cursor 完整分页；方法迁移见 [Ozon 公告](https://dev.ozon.ru/news/787-Vazhnye-izmeneniia-v-metodakh-otchetov-Seller-API/) | 价格区显示“卖家营销价”“最低价”“商品价格”三行；逐商品保留金额与原币种，不换算、不把卖家字段标成买家网站价 |
| 主图和详情图 | `POST /v2/product/pictures/info` | 官方公告确认图片信息方法由 `/v1/product/pictures/info` 升级 | `primary_photo`/`photo` 等当前响应字段、顺序、最多图片数量、图片 URL 有效期及主图判定规则；正式读取以 current schema 为准 |
| 内容评级 | `POST /v1/product/rating-by-sku`（候选） | Ozon 官方 FAQ 指向该方法，并称 API 可获取商品内容评级 | 请求 SKU 类型、分数范围/单位、权限、批量上限及是否可与列表批量合并 |
| 用户评价总数 | `/v2/review/count`（候选） | Ozon 2026 年官方公告更新 `/v2/review/count`、`/v2/review/info`、`/v2/review/list` 等评价 API | `review/count` 是否按商品 SKU 返回列表展示所需总数、订阅/角色限制、分页和限流 |
| 商品星级“评级” | 未确认 | Ozon 官方 FAQ 对“单品用户评分”明确答复只有内容评级 API 可用 | 若 Seller API 不提供星级评分，显示“—”并保留列；不得绕过 Seller API 抓取 Ozon 页面数据。若要另引数据来源，需另行产品确认 |
| 体积重量 | 未确认 | 商品详情可能含重量和尺寸字段，但其与“体积重量”不是同一语义 | 核对 Seller API 是否直接返回体积重量与单位；不把实重、尺寸或自算值冒充体积重量 |
| 手动恢复归档 | `POST /v1/product/unarchive`（候选） | Ozon 官方 2024 说明该方法恢复可用；2026-06 更新说明 429 通过 `Item-Rate-Limit-Remaining`、`Item-Retry-After` 提供限流信息 | 当前接口可用状态、所需权限、自动归档恢复规则/额度以及成功后的原始商品状态 |

### 状态分类

界面筛选值是 SellYond 的归一化状态；当前保守映射只确认归档与在售，其余显示未知。持久化保留 Ozon 原始状态/归档标记和同步时库存，以便审计和后续重映射。

| SellYond 状态 | 目标判定 | 边界 |
| --- | --- | --- |
| 在售 | 商品来自 `/v3/product/list` 的 `visibility=IN_SALE` 清单 | Ozon 已明确将该筛选定义为在售；详情里的 `has_price`/`has_stock` 单独保存，不改变列表可见性状态；0 库存不推断为下架 |
| 准备销售 | 当前不自动映射 | 只有后续取得能明确区分准备销售的官方原始字段和样本后再启用 |
| 已下架 | 当前不自动映射 | 不从库存缺失/为 0 或价格缺失推断下架 |
| 归档 | `is_archived` 或 `is_autoarchived` 为 true，或归档 visibility 清单结果 | 保留两个原始标记的区别；恢复后重新读取 Ozon 原始状态，不直接改写成在售 |

“已下架”与“归档”不得合并。进入 `IN_SALE` 清单的商品显示“在售”，包括详情中缺少状态标志或 `has_stock=false` 的商品；状态 flag 仍原样保留，0 库存不推断为下架。归档状态由 `ARCHIVED` 清单确认。用户可从列表状态列的“原始数据”操作按需查看当前 `/v3/product/info/list` 匹配商品对象、状态字段及接口来源；完整响应不持久化、不写日志，显示时过滤凭证/密钥字段。

## 5. 数据结构与字段字典

以下是交接建议模型，不代表目标数据库中已有这些列或服务。迁移 SQL 由开发 Agent 生成后放入 `supabase/manual/` 供项目所有者审阅并手工执行；开发 Agent 不连数据库执行。

### 实体关系

```text
organizations
  └── channel_accounts (platform_type = ozon)
        └── channel_listings (店铺内稳定 listing 身份)
              ├── channel_listing_identifiers (offer_id / product_id / Ozon SKU)
              ├── channel_listing_current_details (最新一次 Ozon 商品详情/图片/价格/库存等)
              └── listing_components (0 或 1 个有效 sku_id，quantity = 1)
        └── channel_sync_runs (手动同步记录)
```

优先复用 `channel_listings` 的 `(organization_id, channel_account_id, external_listing_id, external_variant_id)` 身份和 `listing_components` 的有效期映射。当前 `channel_listing_identifiers.identifier_type` 只允许 `external_product`、`external_variant`、`seller_sku`、`barcode`；若 Ozon SKU 不能无歧义映射至现有类型，需经评审扩展枚举而不是混存在货号中。

首版可新增租户私有的 `channel_listing_current_details`（一 listing 当前快照）和 `channel_sync_runs`；字段按当前确认的 Ozon response 精简，不存完整原始响应。`listing_components` 当前唯一约束并未单独禁止同一个 listing 同时有多个有效 SKU，需增加数据库单活跃映射约束，并在服务层事务内关闭旧映射/新增新映射。历史映射通过 `valid_to` 保留，不物理删除。

### 字段字典

| 字段 | 类型建议 | 必填 | 约束/说明 |
| --- | --- | --- | --- |
| `organization_id` | UUID | 是 | 所有业务表必填；由会话授权服务决定，不信任客户端 |
| `channel_account_id` | UUID | 是 | 外键指向当前组织 Ozon 店铺；复合 FK 保证租户一致 |
| `channel_listing_id` | UUID | 是 | 指向渠道 listing 身份；不可级联删除 |
| `external_listing_id` | text | 是 | 候选映射为 Ozon `offer_id`；开发前核对字段语义和唯一范围 |
| `external_product_id` | text | 是/待确认 | 候选映射为 Ozon `product_id`，保留字符串避免整数精度/格式损失 |
| `external_sku` | text | 是/待确认 | Ozon SKU 独立保存；不能与内部 `sku_id` 或 seller offer_id 混用 |
| `title` | text | 是 | Ozon 当前商品名称；长度上限按响应和数据库约束确定 |
| `raw_status` | text | 可空 | Ozon 原始状态；未知值保留以支持重新映射 |
| `normalized_status` | enum/text | 是 | `on_sale`、`preparing_sale`、`delisted`、`archived`、`unknown` |
| `primary_image_url` | text | 可空 | Ozon 主图 URL；仅 HTTPS；图片失败时不影响商品数据 |
| `image_urls` | JSONB string[] | 可空 | 只存图片 URL 数组及有序性；不存二进制，不请求任意外部 URL |
| `website_price` | numeric/decimal string | 可空 | 精确十进制，不用 JS 浮点写库；字段语义经 API schema 核实 |
| `currency_code` | char(3) | 可空 | 必须来源于 Ozon 返回值或账户明确币种；不得默认换算或猜测 |
| `warehouse_stock` | integer/numeric | 可空 | 先定义库存汇总口径；必要时另存仓库分项，不能把预留库存混成可售库存 |
| `review_count` | integer/bigint | 可空 | 只存 API 明确返回的商品评价数；不可用页面爬取补齐 |
| `rating` | numeric | 可空 | Seller API 若不提供单品星级，则为 NULL，UI 显示“—” |
| `content_rating` | numeric | 可空 | 保留 API 原始分值和单位/范围，未确认前不改成百分比 |
| `volume_weight_value` | numeric | 可空 | API 原字段存在并确认单位后再写；不以实重/尺寸推算 |
| `volume_weight_unit` | text | 可空 | 必须与数值字段成对；采用 API 实际单位 |
| `source_created_at` | timestamptz | 可空 | 仅存 Ozon 提供的创建时间；显示时按店铺/组织已确认时区格式化 |
| `observed_at` | timestamptz | 是 | SellYond 从 Ozon API 采集该当前快照的 UTC 时间 |
| `source_api_version` | text | 是 | 保存相关端点/版本标识，至少可追溯字段来源 |
| `last_actor_id/type` | UUID/text | 是 | 同步请求的已认证组织成员及 actor 类型；调度任务使用系统 actor |

当前实现复用迁移 015 的 `warehouse_stock_details` 与 `metric_source_state` JSONB 保存 `productPrices` 和 scoped `rfbsStock`，不新增迁移。已有 `website_price` 与混合 `warehouse_stock` 只保留历史值，不重新解释为 v5 价格或 rFBS 值。

映射记录使用既有 `listing_components`：`sku_id` 必须属于同组织，`quantity=1`，一个 listing 同时只允许一条 `valid_to IS NULL` 记录。选择另一个 SKU 时在单个事务中结束旧映射、创建新映射；映射审计包含操作者、时间和来源，不写凭证或 Ozon 完整请求/响应。

### Mock JSON（字段值均为虚构）

```json
{
  "store": {
    "id": "00000000-0000-4000-8000-000000000101",
    "accountName": "俄罗斯主店（合成）",
    "connectionStatus": "connected",
    "lastSyncedAt": "2026-12-01T02:42:00Z"
  },
  "product": {
    "id": "00000000-0000-4000-8000-000000000201",
    "channelAccountId": "00000000-0000-4000-8000-000000000101",
    "offerId": "DEMO-BOX-35",
    "productId": "284731506",
    "ozonSku": "1590348112",
    "title": "折叠收纳箱（合成样例）",
    "rawStatus": "IN_SALE",
    "status": "on_sale",
    "primaryImageUrl": "https://cdn.example.invalid/ozon-demo/main.jpg",
    "imageUrls": [
      "https://cdn.example.invalid/ozon-demo/main.jpg",
      "https://cdn.example.invalid/ozon-demo/detail-1.jpg"
    ],
    "priceMetrics": {
      "marketingSellerPrice": { "amount": "1800.00", "currencyCode": "CNY" },
      "minPrice": { "amount": "1700.00", "currencyCode": "CNY" },
      "price": { "amount": "1890.00", "currencyCode": "CNY" }
    },
    "rfbsStock": "7",
    "reviewCount": null,
    "rating": null,
    "contentRating": null,
    "volumeWeightValue": null,
    "volumeWeightUnit": null,
    "sourceCreatedAt": null,
    "observedAt": "2026-12-01T02:42:00Z",
    "linkedSku": null
  }
}
```

`cdn.example.invalid` 是保留的虚构域名，不可作为实际可访问图片。正式 API 响应不得把凭证、密文、请求头或密钥返回给浏览器。

## 6. 内部 API 建议与状态流转

### 内部 API

路径是功能契约建议；应按现有 Hono route、错误信封、会话和分页约定统一，不另造认证/组织上下文。

| 方法/路径 | 权限 | 用途与关键参数 |
| --- | --- | --- |
| `GET /api/ozon/stores` | 活跃组织 Admin/Member | 返回当前组织已授权 Ozon 店铺摘要（id、显示名、连接状态摘要、最近同步时间）；不返回凭证明文/密文/密钥版本 |
| `GET /api/ozon/stores/:storeId/products` | 活跃组织 Admin/Member | `status`、`mappingStatus`、`q`、`cursor`、`limit`；服务端校验店铺属于当前组织；返回列表字段和下一页 cursor |
| `GET /api/ozon/stores/:storeId/products/:listingId/source` | 活跃组织 Admin/Member | 用户点击商品行“原始数据”时按需读取；返回 `{ sourceApi, productId, rawStatus, rawResponse }`；服务端校验店铺及 listing 属于当前组织；不持久化完整响应、不返回凭证/密钥 |
| `POST /api/ozon/stores/:storeId/sync` | 活跃组织 Admin/Member | 触发当前店铺商品同步；传入 `Idempotency-Key`；重复键返回同一同步 run，不并发重复全量导入 |
| `GET /api/ozon/sync-runs/:runId` | 活跃组织 Admin/Member | 查询同步状态、计数、结束时间和安全错误类别；检查 run 与当前组织/店铺归属 |
| `PUT /api/ozon/stores/:storeId/products/:listingId/mapping` | 活跃组织 Admin/Member | `{ "skuId": "<organization SKU UUID>" }`；一次只接受一个 SKU；原子替换有效映射 |
| `DELETE /api/ozon/stores/:storeId/products/:listingId/mapping` | 活跃组织 Admin/Member | 结束当前有效映射并留下操作者与时间；幂等解除 |
| `POST /api/ozon/stores/:storeId/products/:listingId/restore` | 活跃组织 Admin/Member（待接口授权核实） | 调用 Ozon 恢复归档方法；若 API role/额度不可用则隐藏/禁用操作并显示说明；成功后重新同步确认状态 |

Ozon API 调用仅由服务端完成，凭证通过 ADR 0042 定义的安全服务解密并添加请求头；网络超时、响应体大小、重试和 Ozon 速率限制均有限定。不得把任意用户传入 URL 作为服务端抓取地址。

### 同步状态机

```text
idle -> running -> succeeded
                 -> partial
                 -> failed
```

| 状态 | 含义 |
| --- | --- |
| `idle` | 没有进行中的同步 |
| `running` | 正在读取分页商品清单和所需详情数据；POST 已返回 run，页面以有间隔的 GET 轮询状态 |
| `succeeded` | 商品页全部处理完成 |
| `partial` | 部分 API 分批/商品失败；已成功 upsert 的商品保留，可按幂等键重试失败部分 |
| `failed` | 请求级失败，既有商品及映射不变 |

同步至少记录 `started_at`、`completed_at`、`status`、页数/商品数、成功/失败数、操作者、错误类别和重试标识。不要把原始 API 请求/响应写进日志。全量分页流水线在 run 事务提交后由现有 Node.js API 进程的后台任务执行；本阶段不引入外部队列。进程中断时，后续店铺读取、run 状态轮询或新的同步请求会在心跳超过 5 分钟后将 run 标记为 `partial` 并写审计，再由用户用新幂等键从第一页重跑；成功页面和 SKU 关联保留。

### Ozon API 版本与限流注意

- Ozon 官方公告要求旧商品信息、图片、价格、库存方法升级到当前版本，见[方法更新公告](https://dev.ozon.ru/news/497-Novye-metody-dlia-raboty-s-tovarami-tsenami-i-kontentom-Seller-API/)。不得照搬旧 `/v2/product/list` 或 `/v2/product/info/list` 示例到生产实现。
- 官方公告说明 `/v3/product/list`、`/v4/product/info/stocks`、`/v5/product/info/prices` 的响应 `total` 将于 **2026-12-07** 弃用，调用方需使用 `total_items`。实现上线时应直接使用 `total_items`，并覆盖缺失/旧字段的响应边界。[字段弃用公告](https://dev.ozon.ru/news/801-Otkaz-ot-polia-total-v-metodakh-Seller-API/)
- 按 Ozon 当前限流头/错误指导处理 429，使用有限退避；不得高频轮询或无上限重试。归档恢复方法的 `Item-Retry-After` 需要保留到可安全显示的等待信息中。[恢复接口限流更新](https://dev.ozon.ru/news/742-Vazhnoe-obnovlenie-metoda-v1-product-unarchive/)

### Ozon 官方依据

- [商品列表 API：`IN_SALE` 筛选示例](https://dev.ozon.ru/community/1250-Spisok-vsekh-tovarov/)；[归档列表：`ARCHIVED` visibility 示例](https://dev.ozon.ru/community/1696-Kakim-metodom-mozhno-poluchit-spisok-tovarov-v-arkhive/)。
- [商品、图片、库存、价格方法版本迁移公告](https://dev.ozon.ru/news/497-Novye-metody-dlia-raboty-s-tovarami-tsenami-i-kontentom-Seller-API/)；[库存读取建议](https://dev.ozon.ru/start/299-Rekomendatsii-po-upravleniiu-ostatkami-v-Seller-API/)。
- [Seller API 角色与方法清单](https://dev.ozon.ru/start/300-Mapping-rolei-i-metodov-Seller-API/)；[评论/评价 API 更新](https://dev.ozon.ru/news/695-Obnovleniia-v-metodakh-dlia-raboty-s-otzyvami-i-voprosami-v-Seller-API/)；[商品评级 FAQ](https://dev.ozon.ru/start/257-Seller-API-FAQ-spravochnik-oshibok-i-sposobov-ikh-resheniia/)。
- [商品手动/自动归档及还原说明](https://dev.ozon.ru/start/293-Seller-API-arkhivatsiia-i-razarkhivatsiia-tovarov/)；[`/v1/product/unarchive` 限流更新](https://dev.ozon.ru/news/742-Vazhnoe-obnovlenie-metoda-v1-product-unarchive/)。
- [2026-12-07 起 `total_items` 取代 `total` 的变更公告](https://dev.ozon.ru/news/801-Otkaz-ot-polia-total-v-metodakh-Seller-API/)。

## 7. 开发注意事项与验收

### 安全、隔离与数据生命周期

- Ozon API 凭证按 ADR 0042 加密存储，只有可信服务端可解密；UI 与上述 API 只返回安全摘要。
- 所有查询/写入均使用服务端推导的组织 ID；`storeId`、`runId`、`listingId`、`skuId` 逐项验证同组织归属，跨组织对象统一返回不泄露存在性的 404/403。
- Ozon 公开商品图片 URL 当作不可信输入：只允许 HTTPS，拒绝 userinfo/非预期协议；服务端不得跟随任意主机地址做图片代理。核对 Ozon 当前 CDN 域名规则后再决定安全展示策略。断链不删除商品。
- 同步覆盖字段按最新成功来源更新；字段缺失时保留“源字段缺失/未返回”语义，不把缺失值默认为零，不因部分详情 API 失败清空上一份有效值。
- 只保留完成页面和映射所需的数据、来源端点、采集时间和审计记录；如需保存历史快照、保留期和删除策略，在数据库变更前写明并由产品/开发总监确认。
- 日期保存 UTC `timestamptz`，UI 根据 Ozon 店铺时区显示。价格保存准确十进制与平台实际币种，不转换为 CNY。

### E2E/交付门槛

按项目 AGENTS.md，开发提交前须真实 E2E 贯通页面、API、数据库授权和持久化，不用 mock 替代核心 Ozon/数据库链路；可用受控 Ozon 测试替身隔离平台外部依赖。通过 `pnpm test:e2e:locked` 串行运行，并使用唯一合成组织/账号。至少覆盖：

1. Admin/Member 可读取各自组织店铺商品；跨组织店铺/商品/同步 run/SKU 访问失败。
2. 手动同步分页成功；同一商品重复同步不重复创建，商品刷新不破坏 SKU 映射。
3. Ozon 限流、凭证失效、超时和部分商品错误时旧列表及映射保留，状态和重试结果正确。
4. Member 和 Admin 都可按产品授权同步/关联；Member 无法读取或替换凭证。
5. 同一 Listing 单 SKU 约束、替换/解除关联历史、无候选/停用 SKU/跨组织 SKU 校验。
6. `IN_SALE`、0 库存、下架 raw status、手工/自动归档分别映射；未知枚举不误判；图片缺失与失效不影响页面。
7. 若上线归档恢复，覆盖 API 无权限、恢复限额、429 等待和恢复后重新读取真实状态。
8. 商品星级/评价数等无 API 值字段显示空值，不使用模拟值或抓取替代。

本交接只整理产品规格和 API 预研，不表示功能已实现，也未运行任何测试或 Ozon 凭证请求。实际功能提交仍须通过 lint、类型检查、构建、手工 SQL 审阅和规定的真实 E2E。

## 8. 开发前阻塞核对清单

1. 使用当前 Ozon Seller API schema 与合成授权账号核对上述各端点字段、批量上限、角色权限、限流及 429 头；尤其 `created_at`、价格口径、库存口径、图片主图顺序和归档恢复。
2. 和产品负责人确认：Ozon API 不提供商品星级时，是否接受“评级”列显示“—”；评价数按商品计数是否能从 `/v2/review/count` 获得。
3. 核对体积重量是否为独立 API 字段；若没有则显示“—”，不可用重量/尺寸计算冒充。
4. 核对“准备销售”与“已下架”的 raw status 映射和库存阈值；Ozon 未知状态必须进入未知态并保留原值。
5. 根据实测全店商品量、端点分页和 Node.js 请求预算，确定同步 run 是否需要持久后台执行；不引入外部队列，除非另有明确架构决策。
6. 由开发 Agent 复核手工 SQL 对现有自有表的增量、幂等检查、索引、单活跃映射约束及组织隔离策略；由项目所有者审阅并手工执行，不覆盖来源只读表。
