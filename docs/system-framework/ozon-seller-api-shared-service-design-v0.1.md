# Ozon Seller API 共享服务设计 v0.1

> 本设计中的旧 Supabase SQL 目录或 Worker/WebCrypto 运行时引用均为历史实现背景，不代表当前运行依赖。当前开发/测试运行于 200 本机 Node.js/Vite 与 PostgreSQL；边界见 Accepted [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md)。

- 状态：技术设计实施基线（供后续开发直接执行；无需额外产品确认）
- 日期：2026-12-01
- 基线：本地 `origin/main`，`ded4c37dff02c38364ba5d589f7df60c220d2265`
- 相关决策：Accepted ADR 0042（渠道凭证的应用层加密与密钥轮换）、Accepted ADR 0043（Ozon 店铺配置仅限组织 Admin）
- 相关实现与交接：[Ozon HTTP client](../../apps/server/src/ozon-client.ts)、[Ozon 店铺配置 API v0.1](./ozon-store-config-api-v0.1.md)、[Ozon 店铺配置开发交接 v0.1](./ozon-store-config-dev-handoff-v0.1.md)

## 1. 目标与非目标

目标是让 SellYond 服务端的所有 Ozon 功能复用同一套凭证授权/解密入口和 Ozon Seller API transport。店铺连接验证、商品读取，以及后续分别定义的库存和订单读取，都通过窄范围、带类型的 endpoint 方法发起；各业务模块只负责业务输入校验、调用相应方法和将经过校验的响应映射为业务结果，不自行拼 URL、发 HTTP、设置认证头或解析 Ozon 原始响应。

本稿不实现代码、数据库变更、SQL、真实 Ozon 调用或业务同步任务；不决定尚未确认的组织业务读取角色；不新增浏览器/MCP API；不定义当前未核实的 Ozon endpoint、字段或业务语义。未来库存、订单等接口必须先用 Ozon 官方 schema 核实，再作为单独的 typed endpoint 加入。

## 2. 当前实现与缺口

PR [#167](https://github.com/891D3/SellYond/pull/167) 的合并提交 `a7d2f1a` 引入 `ChannelAccountService`、`channel-credential-crypto.ts` 和 `OzonSellerApi`。当前 `OzonSellerApi.verify()` 顺序调用 `/v1/roles`、`/v1/seller/info`；HTTP `post()` 是类私有方法，路径类型仅允许这两个 endpoint。现有代码已固定官方 origin、发送 `Client-Id`/`Api-Key`/JSON headers、设置 8 秒超时、拒绝 redirect、限制响应体 64 KiB，并对部分网络/429/5xx 情况有限重试及归一化错误。

凭证的读取、解密和 Ozon client 的创建目前都由 `ChannelAccountService` 管理。它是当前唯一调用者，但其凭证访问接口不是可供多个业务 service 复用的独立边界。若商品、库存、订单各自复制解密或请求逻辑，会导致授权、租户边界、密钥版本、响应限制、重试和日志规则分叉。应把共享能力内聚在服务端 provider/client 层，同时让 domain service 保留业务权限和输出映射职责。

API 文档约定的两个验证端点、凭证存储和稳定错误码沿用现状。当前测试运行时尚缺少 ADR 0042 所需的 v1 key version 配置，这是已知运行前置阻塞；诊断不得输出密钥值、账户标识或凭证内容。它不改变“key version 不可用即 fail closed”的要求。

## 3. 建议模块边界

```text
HTTP / MCP adapters (未来需要时，仍各自授权；本稿不新增)
  └─ feature/domain service（店铺验证、商品、库存、订单）
       ├─ OzonCredentialProvider
       │    ├─ active member + capability + account/organization ownership checks
       │    ├─ credential row read (tenant-scoped DB query)
       │    └─ ADR 0042 decrypt, scoped callback; never return/store plaintext
       └─ typed Ozon endpoint method
            └─ OzonClient / transport（固定 origin、受限路径、HTTP、限时、限量、错误归一）
```

### 3.1 凭证 Provider

- 只在 Node.js API 的服务端模块中调用。输入为已认证用户 ID、组织 ID、渠道账户 ID 和本次业务操作所需的明确 capability；provider 重新校验活跃组织、成员、角色/能力、账户活跃状态、平台类型及账户的组织归属。客户端传入的组织或账户 ID 仅用于定位，绝不作为授权证明。
- 在 provider 内执行组织范围 DB 查询，读取该账户的凭证密文元数据；使用 ADR 0042 的 AEAD/AAD 与 runtime keyring 解密。调用方不得直接 SQL 读取凭证表、调用 `decryptCredential`、读取 runtime keyring 或请求密钥配置。
- 采用窄的 `withOzonCredentials(context, callback)` 语义：明文只在 provider 的一次同步/异步调用期间传给 Ozon endpoint 执行，不作为返回值离开 provider，不缓存，不持久化，不形成通用凭证读取接口。JavaScript 字符串无法可靠原地清零；实现应尽量缩短引用生命周期并避免复制/闭包留存，不得声称内存已被安全擦除。
- `integration.manage` 是 ADR 0043 定义的 Admin-only 店铺凭证管理权限。不能把它自动当作所有未来商品/订单/库存读取的授权。每个 feature service 必须使用已批准的具体能力/权限，缺少对应能力定义时先停止 endpoint 功能实现；provider 仍统一执行此授权检查。
- 缺少活动或记录所需 key version、密文格式错误、AAD 不匹配、认证失败、凭证记录缺失时均 fail closed；不回退到旧明文、其他租户或匿名模式。

### 3.2 Shared Ozon Client 与 transport

- 面向 Node.js 服务端内部模块；不注册浏览器/API 通用代理路由，不暴露给 MCP。调用只能经代码内显式列出的 typed method/endpoint descriptor。
- `RuntimeConfig.ozonSellerApiOrigin` 是唯一正式 origin 来源，缺省为 `https://api-seller.ozon.ru`；部署配置仅可精确选择 `https://api-seller.ozon.ru` 或 `https://api.seller.lotmi.cn`。配置加载拒绝凭据、端口、路径、参数、fragment、协议或规范化变体。origin 不从请求或租户数据推导；现有受限 E2E harness 的 `SELLYOND_E2E_OZON_API_ORIGIN` loopback 规则保持不变。
- Endpoint descriptor 固定 method、path、请求/响应解析器、语义分类和最大响应字节。路径不可来自用户输入；禁止任意 URL、任意 method、任意 path、通用 `request(path, body)` 或任意 header 入口。初始 allowlist 仅有当前两个验证 endpoint 和本设计的商品列表 pilot。每增加 endpoint 都要添加一个有类型的方法及对应解析器。
- transport 统一生成 `Client-Id`、`Api-Key`、`Content-Type: application/json` 请求头；认证值只来自 credential provider，不接受 feature service 自己提供的认证头。保留 redirect denial；每跳 8 秒 timeout 保持适用：已提供的新 origin 直连 TLS hop 约 2.2 秒，仍有充足余量。读响应流前后均检查长度，以防缺失/伪造 `Content-Length` 绕过上限。按 endpoint 设置有限响应上限，且 transport 设定硬上限 8 MiB；超过上限直接拒绝并取消读取。
- transport 统一做 JSON 内容解析、基础对象校验、稳定错误码映射和安全日志。允许记录 endpoint 名称、状态类别、耗时、重试次数、结果类别与 request correlation ID；不得记录认证头、请求/响应原文、响应 headers、query/body 中的凭证、密文、nonce、标签或解密后的 Client ID。错误对象不得携带原始 body。
- 重定向一律拒绝，避免认证 headers 被转发到其他主机。TLS 仅接受上述 HTTPS 正式 origin；测试 origin 仅能在 development 测试 server 下使用 loopback HTTP。

### 3.3 Domain service 与 typed endpoint registry

Feature/domain service 负责调用前的业务校验、所需 capability、业务事务/状态变更和把 typed endpoint 结果映射为最小业务 DTO；不触碰 Ozon HTTP 或凭证存储。Endpoint 方法负责把已核实的业务参数映射到对应 Ozon 请求 schema，并把不可信响应解析为窄的、可空的 typed DTO。不得让通用 Ozon 原始对象进入数据库、浏览器响应或日志。

Registry 是服务端代码中的静态 allowlist，不是数据库配置，也不接受运行时用户添加。命名表达用途，例如 `verifyCredentials()` 内部调用 `verifyRoles()`、`getSellerInfo()`，以及 `listProducts(input)`。它不需要实现可动态注册的插件系统；新增 API 就新增显式类型、method 和 schema 解析器。

## 4. 调用与数据流

```mermaid
sequenceDiagram
    participant C as Web/API caller
    participant S as Feature service
    participant P as OzonCredentialProvider
    participant DB as PostgreSQL
    participant K as Node runtime keyring
    participant O as Typed Ozon client/transport
    participant Z as Ozon Seller API

    C->>S: authenticated actor + org/account locator + typed input
    S->>P: explicit operation capability + actor/org/account
    P->>P: verify active membership, capability, account ownership/status
    P->>DB: tenant-scoped credential ciphertext read
    DB-->>P: ciphertext metadata + key version
    P->>K: resolve exact required key version
    K-->>P: key available or fail closed
    P->>P: ADR 0042 decrypt with org/account/field AAD
    P->>O: invoke one allowlisted typed method with scoped credentials
    O->>Z: fixed origin + fixed method/path + bounded request
    Z-->>O: bounded status/body
    O->>O: normalize errors; parse endpoint DTO
    O-->>S: safe typed endpoint result
    S->>S: map minimal business result; discard credential references
    S-->>C: safe business DTO only
```

在店铺新建/换钥验证中，API 的 Admin 授权与输入校验后，验证 service 直接将本次提交的短暂输入交给两个 typed verification 方法，不先写数据库；仅当两者成功时才按 ADR 0042 加密并在短事务写入凭证和审计。换钥时旧密文也只由 provider 解密，至少一项新值和另一项旧值在 provider 作用域内组合验证。失败不覆盖原密文或状态。此流程使用同一 transport，但不要求 provider 为尚未保存的新凭证执行数据库读取。

读取已存凭证的商品时，商品 service 先校验具体读取 capability 和组织/账户状态，再请求 provider 运行 `listActiveProducts`。provider 取该账户凭证并解密后执行 typed endpoint；service 仅接收 schema 校验后的商品字段并按业务需求映射。后续订单/库存读取采用相同授权和凭证读取链，但分别调用独立 typed endpoint 与映射器，不共享一个无类型响应解析入口。

完成后不把凭证放进结果、状态对象、缓存、任务消息或日志。释放局部变量引用；运行时/HTTP 栈的内存回收由 Node.js 管理，不承诺可验证的物理内存擦除。

## 5. Endpoint 增加策略

| 方法 | Endpoint | 用途/策略 | 状态 |
|---|---|---|---|
| `verifyRoles()` | `POST /v1/roles` | 只读凭证验证；窄化 `expires_at` | 已有，纳入 shared client |
| `getSellerInfo()` | `POST /v1/seller/info` | 只读凭证验证；仅映射已约定的公司名/国家 | 已有，纳入 shared client |
| `listProducts({ visibility, lastId, limit })` | `POST /v3/product/list` | Ozon 官方社区问答给出 `filter.visibility=IN_SALE`、`last_id` 与 `limit` 示例；归档列表问答给出 `visibility=ARCHIVED`；项目所有者提供的接口文档截图给出 `limit <= 1000`。Ozon 官方 Seller API sandbox 指南列出响应 `product_id`、`offer_id`、`sku`。仅将平台 `sku` 映射为 Ozon 商品 SKU，不与 Seller `offer_id` 或本地 SKU 关联混用。查阅日期：2026-12-01。 | Pilot；具体字段类型在运行时严格校验；不读取未核实的标题、图片、价格、库存、评级或创建日期字段 |
| 未来库存读取 | 待核实 | 单独 endpoint 方法及 DTO | 不在本稿定义 path/schema；官方 schema 核实后才能增加 |
| 未来订单读取 | 待核实 | 单独 endpoint 方法及 DTO | 不在本稿定义 path/schema；官方 schema 核实后才能增加 |

Pilot 表示仅实现此处已核实的端点字段与行为，不推断额外字段或排序。依据为 [Ozon 官方在售商品列表示例](https://dev.ozon.ru/community/1250-Spisok-vsekh-tovarov/)、[Ozon 官方归档列表说明](https://dev.ozon.ru/community/1696-Kakim-metodom-mozhno-poluchit-spisok-tovarov-v-arkhive/) 和 [Ozon Seller API sandbox 指南](https://dev.ozon.ru/start/562-Sandbox-v-Seller-API-novye-vozmozhnosti-dlia-integratsii/)，查阅日期均为 2026-12-01。项目所有者提供的截图补充当前账户使用的每页上限 1000。官方 OpenAPI 参考页此次只返回文档壳，未用于推断未呈现的字段。

Ozon 在 2026-09-24 发布公告，称 `/v3/product/list` 等响应中的 `total` 将于 2026-12-07 弃用并由 `total_items` 替换；截至本设计查阅日该日期尚未到。当前 pilot 不读取总数，因此不依赖该未来生效变更。

新增读取 endpoint 必须确认其为可重试的无副作用读取。HTTP 方法是 POST 并不自动等于不可重试或可重试；按 endpoint 的官方语义分类，不得仅按 HTTP method 猜测。任何未来写操作须采用独立 typed method、明确幂等键/重放语义，默认不自动重试。

## 6. 凭证所有权与安全边界

- ADR 0042 是加密与密钥生命周期的来源：AES-256-GCM、每字段随机 nonce、AAD 绑定组织/账户/字段/key version、密钥由专用 Node.js API runtime secret 注入、缺版本即 fail closed、轮换和备份恢复按 ADR 执行。共享 provider 复用现有 `decryptCredential` 语义，不改 schema 或密钥格式。
- ADR 0043 是店铺管理权限来源：新建/验证/替换凭证 Admin-only，活跃 Member 仅能读安全摘要；其直接 API 写入仍为 403。商品、订单、库存的查询权限尚不能从 ADR 0043 推导，须有各自经批准的权限定义。
- DB 只有凭证 provider/店铺凭证管理 service 的受控 repository 能访问密文行。SystemManager、浏览器、MCP、Worker 静态资源及 feature service 不获得 DB 凭证行或 keyring 访问。
- key version 来自 Node API runtime 配置（如 `CHANNEL_CREDENTIALS_ENCRYPTION_KEY_V1` 与活动版本指针）；不配置在 Worker、前端、URL、数据库或日志。缺少活动/旧版本 key 时立即返回稳定存储错误，不向 Ozon 发请求，也不覆盖旧记录。
- 严格按组织和账户做 DB 条件；查询凭证时联合确认 `organization_id + channel_account_id + platform_type=ozon + status=active`。任何跨组织 locator 失败都按未找到/未授权的既有安全语义处理，不透露另一组织账户是否存在。
- 认证失败、审计失败、业务结果都只记录账户内部 UUID（如果现有审计规则需要）、组织、操作者、操作类型、结果类别和时间；禁止凭证明文/密文材料和 Ozon 原始响应。
- 当前 test runtime 缺少 v1 key version 的配置是一个环境阻塞，须由受权运维/开发环境按 ADR 0042 配置合成或专用 runtime key 后才能运行连接凭证的真实 E2E；本设计不读取、不记录或转述具体 key、店铺 ID 或其他敏感配置。

## 7. 错误与 HTTP 状态契约

Domain/API 层复用已发布的稳定错误码，transport 仅输出分类后的内部 Ozon 错误，不返回 provider 原始 body。当前凭证写 API 对错误的外部 HTTP 映射以店铺配置 API 文档为准；下表描述 shared client 的语义，不要求所有业务 API 原样采用同一 HTTP 状态。

| 情况 | shared client 分类 | 当前店铺 API 映射/处理 |
|---|---|---|
| Ozon `401` | `channel_ozon_credentials_rejected` | 当前外部映射为 400；不把 Ozon body 传回客户端 |
| Ozon `403` | 默认同上；仅当官方稳定结构可识别权限范围时，内部可映射 `channel_ozon_permission_insufficient` | 不凭 status 单独判断凭证错误或权限不足；不泄露响应内容 |
| Ozon `429` | `channel_ozon_rate_limited` | 有限重试后传出 429；保留安全的 retryable 语义 |
| timeout / 网络错误 | `channel_ozon_timeout` / `channel_ozon_unavailable` | 503；不记录凭证或完整 URL/请求 |
| Ozon `5xx` | `channel_ozon_unavailable` | 有限重试后 503 |
| 其他非成功状态 | `channel_ozon_request_rejected` | 400 或由 endpoint 明确映射的稳定业务错误；不返原始错误 |
| 非 JSON、schema 不符、响应超限 | `channel_ozon_invalid_response` | 503；取消读取，安全记录状态类别与 endpoint 名 |
| key version 缺失、AAD/GCM/密文元数据失败 | `channel_credential_storage_unavailable` | 503；不发外部请求，不覆盖旧数据 |
| 租户/账户归属失败 | 本地 `not_found` / `not_authorized` | 沿用现有 404/403 防枚举语义，不调用 Ozon |

只对 endpoint registry 明确标记为 read-only/idempotent 的调用最多尝试两次（一次初次加一次重试），仅针对有限的网络失败、429 或 5xx；重试等待使用严格上限的 `Retry-After`，超出上限则拒绝等待并返回限流/暂不可用。请求超时可对已确认无副作用的读取做一次重试；总耗时仍有上限。非幂等或写 endpoint 不重试，除非其单独定义并通过验证的幂等键契约。重复提交凭证写入由应用层请求流和事务/冲突控制，不通过重放 Ozon API 请求解决。

`401`/`403` 归类需依照官方稳定语义；在 schema 未证实时，将 `403` 保守处理为认证/请求拒绝类别，不能编造“权限不足”结论。对外响应只包含稳定 code 与安全提示。

## 8. 类型、响应处理与扩展规则

- Endpoint 方法输入和输出为各自独立的 TypeScript 类型。读取 JSON 后必须先检查对象结构、字段类型、长度/枚举/数量边界，再映射 DTO；不使用 `as SomeResponse` 把未经验证的原始 JSON 当作已可信数据。
- 可选/缺失字段显式为 `null` 或省略，并保留 API 文档既有语义；日期只接受可解析值并统一输出 ISO 字符串。金额、币种、数量和单位按官方字段保留精确类型/单位，不从账户默认值推断 API 响应单位，不作隐式汇率换算。
- 对不需落库或返回的原始字段直接丢弃。若将来业务需要留存原始响应证据，须另立设计明确来源、采集时间、市场/币种/单位、可信状态、租户归属、保存范围与删除策略；不能由 shared transport 自动保存。
- 不把 endpoint 列表做成系统配置、租户配置或 MCP 参数；新增 endpoint 只经代码审查、官方 schema 核验及相应测试加入 allowlist。
- transport 的 E2E 注入只允许现有 development loopback 测试 server；不得引入任意 host 测试 override 或生产降级路径。

## 9. 验证要求

实现阶段至少覆盖以下测试；本设计任务没有执行测试：

1. **Transport 单元测试**：正式 origin/固定 path 与 method、认证 header 不出现在日志、redirect 拒绝、timeout、有限重试、429/5xx 分类、非法 JSON、schema 错误、声明长度和流式读取超限、连接取消。
2. **Endpoint schema 测试**：`/v1/roles`、`/v1/seller/info` 响应映射回归；`/v3/product/list` 只有在官方 schema 核实后才测试完整请求/响应映射，验证 `IN_SALE` 与 `limit <= 1000`，无分页探测。未来库存/订单分别加 schema fixture，不复用宽松的任意对象断言。
3. **Provider/domain 合成 E2E**：活跃 Admin 店铺创建/凭证替换走现有验证；Member 凭证写入 403；无权限商品读取拒绝；两个合成组织之间账户隔离；无账户/停用组织/账户拒绝且不请求 stub。
4. **密钥与脱敏 E2E**：缺少 active/record key version、AAD/密文异常 fail closed；断言 DB 仅存密文材料，API/DOM/audit/server log 均不含合成 Client ID/API Key、密文、nonce、tag 或原始响应内容。
5. **调用失败 E2E**：stub 注入 timeout、429、5xx、401/403、非 JSON 和超大 body；检查错误码、重试次数、旧凭证不变、无凭证泄漏。对只读 GET-like 业务 endpoint 检查最多一次重试；对未来非幂等调用检查零自动重试。
6. **端到端操作**：已有店铺验证成功后商品列表 pilot 可通过 typed 方法返回最小 DTO；测试使用合成数据、专用 loopback Ozon stub、唯一账号和组织，不访问真实 Ozon API。

以上必须和既有 `pnpm test:e2e:locked` 串行约定结合。当前文档任务不运行测试/build，后续功能 PR 按 AGENTS.md 完成真实应用入口到服务端授权/持久化的 E2E。

## 10. 迁移步骤

1. 新建 `OzonCredentialProvider`（或同等明确命名）和 tenant-scoped credential repository，把当前密文行读取及解密集中到 provider；管理服务的新增凭证加密/事务职责仍保留在店铺配置 service，避免 provider 变成通用 CRUD。
2. 将当前 `OzonSellerApi` 的固定 origin、POST、headers、timeout、redirect denial、bounded response、retry/error normalization 提取为 shared transport。原 `verify()` 改为调用两个具名 typed 方法；删除旧私有 `post()`，不保留兼容 wrapper。
3. 把 typed endpoint 方法及 schema 校验纳入 shared client；首先迁移 `/v1/roles`、`/v1/seller/info` 并保持当前 API DTO/error contract。
4. 依次实现一个 feature service consumer 和商品列表 pilot。先在实现任务中核实 `/v3/product/list` 官方 schema，再把 endpoint 加入静态 allowlist；其余业务模块只消费方法，不自建 HTTP 或解密代码。
5. 为未来订单、库存读取各自建立 schema validation、权限边界和测试后再增加独立 typed method。禁止先加入占位 endpoint、通用 path handler 或伪造字段。
6. 做全仓调用方搜索，确认 Ozon host/header/path 与 credential decrypt 使用仅落在 shared client/provider 与店铺凭证管理代码；移除旧调用重复实现及未使用代码。

预计无需数据库 schema/SQL 变更：继续使用 ADR 0042/PR #167 已引入的密文行和 key version。若实现发现必须调整 schema，应另行说明确切需求、保留/回滚行为并按 ADR 提交可审阅脚本；当前设计不授权执行 SQL，也不连接数据库。

## 11. 后续技术事项

- 商品、订单、库存读操作各自需要哪项组织 capability，以及该 capability 是否可授 Member，须在对应业务实现前按现有能力目录流程明确；ADR 0043 的 Admin-only 只针对 `integration.manage` 和店铺凭证管理。
- `/v3/product/list` 的完整官方 schema、响应上限估算及是否确实无需分页，须在 endpoint implementation 前留存官方文档核验记录；当前只采用用户给出的截图信息作为 probe 边界。
- 8 秒请求 timeout 和 endpoint 级响应上限需要用合成 E2E 与已核实 schema 复核；hard cap 8 MiB 不可突破。若业务 response 不适配，先修订 endpoint 的上限决策，不取消流式大小限制。
- 当前测试 runtime 的 v1 key version 配置应由负责环境的人按 ADR 0042 补齐后再执行凭证 E2E；不得通过关闭加密、匿名调用或跳过测试化解。
