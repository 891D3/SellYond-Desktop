# Ozon 关键词可见性 M3 API

M3 在 M1 migration 029 表结构上增加会话 API，不新增数据库迁移。每个方法先验证 `ozon.keyword-analysis.view`、`ozon.keyword-analysis.edit` 或 `ozon.keyword-analysis.collector` capability，并把查询限定到组织与 Ozon 店铺。

## 关键词与改版

- `GET /api/ozon/keyword-analysis/trajectory?organizationId=&storeId=&queryNorm=&sku=` 返回关键词快照七日窗口、翻译的 `humanVerified` 状态和最近 20 条 SERP 检查记录。窗口逐条返回，不合并可能重叠的滚动窗口；每条 SERP 记录带目标商品结果和最多 10 个竞品。
- `GET /api/ozon/keyword-analysis/batches` 支持 `page`、`pageSize`、`sku`、`type`、`from`、`to` 筛选。`POST` 插入既有 M1 的改版事件，不改变 append-only 表或既有枚举。
- 改版 `slotsJson` 接受最多 1 MiB 的 JSON 字符串数组或 `{ "slots": [...] }`，最多 2000 项、单项最多 500 字符。无效 JSON/数组返回 400，关键词修剪空白并去重后写入既有 `target_keywords_json`。

## 采集运维

- `GET /api/ozon/keyword-analysis/ops/runs` 返回所选组织/店铺最近 30 次运行及运行时长、结束延迟、统计和错误字段。超过两小时的 `RUNNING` 项才允许通过 `POST /ops/runs/:runId/timeout` 关闭；服务端再次检查租户、店铺、状态和起始时间，并写审计事件。
- `GET/POST/DELETE /api/ozon/keyword-analysis/ops/jobs` 查询、创建和取消仍为 `PENDING` 的 SERP 检查任务。采集器的 `GET /api/v1/jobs/pending` 在事务内锁定待执行任务并标记 `DISPATCHED`，响应仍按 token 的组织/店铺作用域返回。
- `GET/POST /api/ozon/keyword-analysis/ops/tokens` 与 `/ops/tokens/:tokenId/rotate`、`/ops/tokens/:tokenId/revoke` 复用 M1 token service。token hash 与审计继续使用 M1 机制；签发和轮换接口只在响应中返回一次明文 token，浏览器在内存状态中显示并可清除。

## 图片弱关联

`GET /api/ozon/keyword-analysis/sku-images?organizationId=&storeId=&skus=` 以一次批量查询将最多 200 个 Ozon SKU 与现有在线商品标识关联。匹配必须限制在 `organization_id`、`channel_account_id`（店铺）和有效 `channel_sku` 标识；匹配歧义或图片缺失时返回空图片地址。此关联没有外键，关键词数据不依赖在线商品详情存在。
