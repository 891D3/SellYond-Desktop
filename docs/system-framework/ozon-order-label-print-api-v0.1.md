# Ozon FBS 物流便签 API v0.1

- 状态：实现草案；数据库迁移 024 随功能分支提交，尚未应用。
- 权限：所有路由要求当前组织成员拥有 `sales.view`。
- 租户范围：服务端校验会话组织、Ozon 店铺和本组织当前处于 FBS `awaiting_deliver` 的货件；任何货件不匹配时整批拒绝且不调用 Ozon。

## 读取批量候选

`GET /api/ozon/stores/:storeId/orders/label-candidates?organizationId=<uuid>` 返回当前店铺全部可打印货件的 `postingNumber`、首件商品摘要和备货截止时间，以及 `totalCount`。响应不包含买家、地址、电话或 Ozon 原始订单响应。

## 获取物流便签

`POST /api/ozon/stores/:storeId/orders/labels?organizationId=<uuid>` 接受最多 20 个唯一货件号：

```json
{
  "postingNumbers": ["48173252-0034-4"]
}
```

成功响应为 `application/pdf`。API 只将 PDF 以不缓存的二进制响应传给当前调用者；Ozon `file_url`、源文件名和 PDF 不进入数据库、审计、日志或 JSON 响应。浏览器只在内存创建 Blob URL，无法打开弹出页时改为下载通用文件名。

## Ozon 调用与错误

Seller API 流程使用固定的官方端点 `/v3/posting/fbs/package-label/create`，请求 `posting_numbers`；然后用 `/v2/posting/fbs/package-label/get` 查询任务并读取 Ozon 返回的 `file_url`。文件下载不带 Seller API 凭证，文件主机仅允许精确 HTTPS hosts `ozon.ru`、`ozone.ru` 和负责人特别批准的 `ir-21.ozonstatic.cn`；该例外来源为 `api-seller.ozon.ru` TLS 认证响应指定链接，负责人确认其证书链对应 INTERNET SOLUTIONS LLC / `*.ozon.ru`。下载采用 `redirect: manual`，任何 3xx 均拒绝，不跟随重定向。

PDF 在服务端内存校验 `%PDF` 魔数及 15 MiB 上限后转发并清零原 Buffer。Ozon 的 not-ready 错误最多等待 15 秒后重试一次；429 按 `Retry-After` 有界退避重试一次。应用错误仅返回固定错误码，不返回请求、凭证、Ozon 原始响应或 `file_url`。

## 最小审计

迁移 `database/migrations/024-ozon-label-print-audit.sql` 增加 `sellyond.channel_order_label_print_logs`。每个货件一行，只包含组织、店铺、操作者、货件号、批次、成功/失败结果、固定错误类别和创建时间；批次共用 `batch_id`。不保存 PDF、文件 URL、文件名或买家/配送信息。审计写入故障使用不含货件号的固定错误日志，不改变已成功的 PDF 响应。
