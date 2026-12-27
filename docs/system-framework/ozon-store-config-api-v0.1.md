# Ozon 店铺配置 API v0.1

正式入口为 `#channels`。API 使用应用自有 HttpOnly Cookie 会话；路径中的组织 ID 只定位目标，服务端按会话身份检查活跃成员、组织状态与能力。所有响应均不包含 Client ID、API Key、密文、nonce、认证标签或密钥版本。

## 读取组织店铺

`GET /api/organizations/{organizationId}/channel-accounts`

活跃组织成员可读。仅返回 Ozon 活跃账户的安全摘要：店铺显示名、账户编码、市场/币种/时区/履约模式、Ozon 公司名称/国家（若接口返回）、连接状态、凭证是否已配置、最近验证时间与 API Key 到期时间。`Client-Id` 不写入 `external_account_id`，也不返回末位摘要。

## 新建 Ozon 连接

`POST /api/organizations/{organizationId}/channel-accounts/ozon`

需要活跃 Admin 的 `integration.manage`。

```json
{
  "accountName": "俄罗斯主店",
  "clientId": "<用户输入的 Client ID>",
  "apiKey": "<用户输入的 API Key>"
}
```

字段限制统一为：店铺名称去除首尾空格后 1–120 字符；Client ID 为 1–256 字符；API Key 为 1–2048 字符。凭证字段使用 password 输入，不写入浏览器存储。服务端使用唯一运行时配置 `RuntimeConfig.ozonSellerApiOrigin`，默认请求 `https://api-seller.ozon.ru/v1/roles` 与 `https://api-seller.ozon.ru/v1/seller/info`；如配置覆盖，仅允许精确设置为 `https://api.seller.lotmi.cn`。两端点都成功后，服务端在一个短数据库事务内建立账户、写入两项独立 AES-256-GCM 密文和安全审计摘要。

账户 defaults 明确为 `marketplace_code=RU`、`currency=RUB`、`timezone=Asia/Shanghai`、`fulfillment_mode=seller_managed_with_platform_line`（realFBS）。`account_code` 为 `OZ-` 加 UUID 去连字符的大写形式。

## 首次配置既有账户与替换凭证

`PUT /api/organizations/{organizationId}/channel-accounts/{accountId}/ozon-credentials`

需要活跃 Admin 的 `integration.manage`。此接口也用于迁移前已存在、但尚未保存凭证的活跃 Ozon 账户首次配置。该情况必须同时提供 Client ID 和 API Key；缺少任一项时返回 `400 channel_invalid_input`，不会调用 Ozon 或写入凭证。

```json
{
  "clientId": "<可选的新 Client ID>",
  "apiKey": "<可选的新 API Key>"
}
```

如果账户已有凭证，Client ID 或 API Key 至少一项非空，未提供的那一项由服务端解密后与新值组合验证；旧凭证不会回传浏览器。`accountName` 可选；只改名称而不换凭证不由此接口处理。

两种路径都会先在数据库事务外验证 Ozon，随后在短事务中更新账户连接元数据、密文和审计事件。首次配置会创建凭证行；替换会原子更新已有凭证。事务内通过组织级 PostgreSQL advisory transaction lock 检查重复 Client ID，并锁定目标账户行确认租户归属、账户仍活跃及凭证状态未被并发修改。任何外部验证、解密、加密或数据库失败都保留账户的已有凭证与连接状态。服务端逐条解密比较 Client ID，不建立可枚举的明文摘要索引；并发首次配置同一账户只允许一次成功，重复身份返回冲突。

## Ozon 验证与可选字段

- `/v1/roles` 与 `/v1/seller/info` 均以 POST 请求，仅使用这两个固定路径和 `Client-Id`、`Api-Key` 请求头；不接受任意 URL。
- `expires_at` 只有在存在且为有效时间时才保存和展示；缺失或格式无效时为“暂不可用”，不推算过期日。
- `company.name` 和 `company.country` 只有在响应提供有效字符串时保存；其他公司、评级、订阅字段不落库。
- 认证拒绝、429、超时、其他 HTTP 错误和无效/过大响应返回稳定错误码，不返回 Ozon 响应体、请求头或原始凭证。

## 权限与稳定错误

| HTTP | 错误码 | 含义 |
| --- | --- | --- |
| 400 | `channel_invalid_input` | 字段超出限制；首次配置既有账户时必须同时提供两项凭证 |
| 400 | `channel_ozon_credentials_rejected` | Ozon 认证拒绝 |
| 400 | `channel_ozon_request_rejected` | Ozon 拒绝请求 |
| 403 | `not_authorized` | 无活跃组织成员权限、Member 写入或能力不足 |
| 404 | `not_found` | 账户不属于此组织、组织不存在或已停用 |
| 409 | `channel_ozon_account_conflict` | 同一组织重复 Client ID |
| 409 | `channel_credential_changed` | 验证期间其他 Admin 已更新凭证 |
| 429 | `channel_ozon_rate_limited` | Ozon 在有限重试后仍限流 |
| 503 | `channel_credential_storage_unavailable` | 密钥/版本缺失、密文损坏或 AAD 校验失败 |
| 503 | `channel_ozon_timeout` | Ozon 请求超时 |
| 503 | `channel_ozon_unavailable` | Ozon 网络或服务不可用 |
| 503 | `channel_ozon_invalid_response` | Ozon 返回无效或超大响应 |

成员列表和写入都从服务端会话解析组织成员，不接受 body/query 自报租户。跨组织资源访问统一按未找到处理，错误不泄漏其他租户记录是否存在。

## 迁移与密钥配置

1. 先部署将新组织能力目录默认版本设为 v2 的服务端代码。
2. 项目所有者审阅并手工执行 [`013-ozon-channel-credentials.sql`](../../supabase/manual/013-ozon-channel-credentials.sql)。Agent 不连接数据库，也不执行迁移。已由 owner 报告手工完成的 SQL 012 不需重跑。
3. Node.js API runtime 配置专用密钥：`CHANNEL_CREDENTIALS_ENCRYPTION_KEY_V1` 为恰好 32 字节密钥的标准 Base64 值，`CHANNEL_CREDENTIALS_ENCRYPTION_ACTIVE_VERSION=1`。缺少活动密钥时连接/替换 fail closed。不得将密钥放到 Worker 或浏览器。
4. E2E 在 Node API 子进程中生成临时合成密钥，并将 Ozon 请求指向本机受控测试 server；这不是 Ozon 真实授权验收。

轮换前先在所有 Node.js API 实例部署新旧 key versions，确认所有仍可恢复的数据库备份、只读副本和 PITR 窗口都保有相应的受控恢复密钥材料，然后切换活动版本。受控维护身份执行：

```sh
pnpm --filter @sellyond/server credentials:rotate
```

该命令逐行读取和更新，单行使用事务，重跑会跳过已经使用活动版本的记录；输出只包含迁移、跳过、失败行数。失败时退出码非零，不能撤销旧密钥或覆盖无法解密的行。维护者需独立核验目标行版本与恢复演练后再决定旧密钥退役；恢复窗口未过期时，旧版本只能从在线活动 keyring 退役，必须保留受限恢复路径。不能确认任何一项时暂停销毁密钥并要求用户重新授权/录入。
