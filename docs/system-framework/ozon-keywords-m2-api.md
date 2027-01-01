# Ozon 关键词分析 M2 API

M2 的浏览器接口使用 SellYond 同源 Cookie 会话。服务端从会话解析用户，并在每次操作中核验 `ozon.keyword-analysis.view` 或 `ozon.keyword-analysis.edit`；组织和店铺 ID 仅作请求选择器，所有查询同时按组织和店铺过滤。

## 店铺选择

`GET /api/ozon/keyword-analysis/stores?organizationId=<uuid>` 返回当前组织中活跃的 Ozon 店铺。请求要求关键词分析查看权限，不触发订单或商品同步。

## 总览

`GET /api/ozon/keyword-analysis/overview?organizationId=<uuid>&storeId=<uuid>` 可选 `from`、`to`、`sku`、`term`、`onlyOrderTerms=true`、`onlyEmbeddedTerms=true` 筛选。`sku` 是单 SKU 模糊输入，按 Ozon SKU、当前商品 Offer ID 或商品名匹配；查询始终限定当前组织和店铺。内嵌词筛选要求填写 SKU，且该 SKU 在所选周期内有已生效优化批次，否则响应为空；页面对无匹配批次的状态禁用该选项并提示原因。周期默认最近 7 日；只聚合完整 7 日窗口，重叠窗口按时间顺序去重，不相加。响应包含最近完整 SKU 窗口的四项 KPI、关键词窗口行、店铺状态提示及 SKU 排名；关键词行的 `zhTranslation` 和 `zhIntentNote` 来自同组织、同店铺词条字典，缺失翻译时为空，界面显示长横线。S2O 代理值使用 `ordered_items / buyers_searched`；分母为零时返回 `null`，页面必须把它标为非官方曝光转化代理值。

## 单 SKU 归因

`GET /api/ozon/keyword-analysis/attribution?organizationId=<uuid>&storeId=<uuid>&sku=<sku>&batchId=<optional>` 返回 B0、D0 过渡日、T+7/T+14/T+28 及 28 日累计指标、象限、目标词曝光/SERP 前 36/订单命中率与订单变化拆解。只有边界精确匹配的连续完整 7 日桶进入累加；重叠滚动窗口不会相加。缺失窗口返回 `pending` 和预期日期，空分母与未采集值均用 `null` 表达。

## 人工翻译

`PUT /api/ozon/keyword-analysis/translations?organizationId=<uuid>&storeId=<uuid>` 接受 `{ "queryNorm": "…", "queryRu": "…", "translation": "…", "intent": null }`。服务端确认 `queryNorm` 与俄语原词规范化结果一致，写入后标记 `human_verified=true`。此接口只由显式人工编辑调用；自动采集路径不更新翻译表。

## 版本与数据边界

采集器 `GET /api/v1/jobs/pending` 的 `watch_skus` 是当前组织与店铺内 `dim_skus.is_watched=true` 和最近 30 日优化批次 SKU 的去重并集；更早批次和其他组织/店铺的数据不返回。M2 不改变 `/api/v1` 采集合同，也不执行或修改 migration 029。关键词分析能力依赖已批准并单独管理的 M1 schema/capability migration；若部署环境尚未执行该 migration，页面 API 应按现有错误处理显示失败状态，不得退回到无授权访问。
