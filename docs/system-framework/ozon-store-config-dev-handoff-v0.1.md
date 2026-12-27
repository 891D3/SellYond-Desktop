# Ozon 店铺配置开发交接 v0.1

> 本交接里的 Worker/WebCrypto 与 Supabase/PostgreSQL 部署/迁移描述是旧方案信息。当前开发/测试使用 200 本机 Node.js/Vite 与 PostgreSQL；`supabase/manual/` 是现存 PostgreSQL SQL 记录的历史目录名，不要求 Supabase 服务或凭证。当前边界见 Accepted [ADR 0044](../decisions/0044-local-postgres-development-and-test.md) 与 [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md)，实际实现以当前代码为准。

- 状态：原型已确认，交接给开发总监安排开发
- 日期：2026-11-29
- 功能：Ozon Seller API 店铺连接与凭证配置
- 已确认原型：[`docs/prototypes/ozon-store-config/index.html`](../prototypes/ozon-store-config/index.html)
- 桌面截图：[`index-desktop.png`](../prototypes/ozon-store-config/index-desktop.png)
- 移动截图：[`index-mobile.png`](../prototypes/ozon-store-config/index-mobile.png)
- 凭证弹窗截图：[`index-credentials-desktop.png`](../prototypes/ozon-store-config/index-credentials-desktop.png)
- 现有入口：正式应用 `#channels`（店铺主数据）；原型路由 `#channels`
- 相关原型源码：`apps/web/src/prototype/features/channel-master-data/index.tsx`
- 正式入口：`apps/web/src/App.tsx` 当前 `#channels` 显示框架占位页
- 组件与外壳：`apps/web/src/shell/AppShell.tsx`、`apps/web/src/components/ui/`、`apps/web/src/prototype/PrototypeApp.tsx`
- 落地指引：[原型落地开发指引 v0.1](./prototype-implementation-guide-v0.1.md)

本文只交接连接配置、验证和状态展示，不授权直接开始代码工作。开发任务仍按项目 Issue/Agent 流程安排；`/v1/roles` 与 `/v1/seller/info` 的脱敏官方 schema 已按官方中文文档核实并记录于 §6.1.1。用户已确认 `Client-Id` 是 Ozon 卖家身份的唯一标识；`/v1/seller/info` 返回的公司资料用于店铺资料展示或核对，不承担身份键作用。字段 required/nullable、必要账户字段、专用运行时密钥配置仍须在实现前处理。权限边界已由 Accepted ADR 0043 定案。不得连接或写入生产数据库，也不得由开发 Agent 执行手工 SQL。

## 1. 功能概述与范围

在现有店铺主数据中，允许组织 Admin 使用 Ozon Seller API 的 `Client-Id` 与 `Api-Key` 建立或更新店铺连接。`Client-Id` 是 Ozon 卖家身份的唯一标识；服务端通过 Ozon 只读接口验证凭证，`/v1/seller/info` 的公司资料作为店铺资料供展示或核对。连接成功后按 Accepted ADR 0042 安全保存凭证/标识字段，页面显示连接状态、最近验证时间及 Ozon 返回的 API Key 到期时间。

本阶段完成条件：

1. Ozon 凭证经服务端验证成功。
2. 将凭证中的 `Client-Id` 作为 Ozon 卖家身份键，与组织内店铺账户关联；`/v1/seller/info` 公司资料可用于展示或核对。
3. Client ID 和 API Key 在数据库中加密保存；页面/API 不回传明文。
4. 页面显示连接状态。验证失败不得覆盖现有凭证或身份。

首版只实现 Ozon 连接配置。商品、订单、库存、Listing、财务同步、后台定时任务、同步重试和 OAuth 应用授权均不在本交接范围。使用人工输入的 Client ID + API Key，供未来服务端自动任务使用。

目标角色：

- 组织 Admin：查看状态、新增 Ozon 店铺、验证并保存凭证、替换凭证。
- 组织 Member：可查看店铺名称、Ozon 账户身份和脱敏连接状态；不能创建、修改、验证或读取凭证明文。
- 所有权限都由服务端检查。只隐藏按钮不构成授权。

## 2. 模块与功能清单

| 模块 | 功能点 | 优先级 | 验收要点 |
| --- | --- | --- | --- |
| 店铺主数据 | 复用现有 `channels` 页面入口；组织店铺列表和选中店铺详情 | P0 | 不新增菜单或第二套应用壳；按当前组织隔离 |
| Ozon 连接 | Admin 输入店铺显示名称、Client ID、API Key；调用服务端验证 | P0 | 新建要求 Client ID 和 API Key 成对填写；仅验证成功后建档 |
| 平台身份 | 以 `Client-Id` 作为 Ozon 卖家身份键并与渠道账户关联 | P0 | 按组织和平台租户边界识别；公司资料仅用于店铺资料展示或核对 |
| 凭证验证 | 调用 `/v1/roles` 验证 API Key 可用性并读取角色、`expires_at` | P0 | 显示 Ozon 返回的到期时间；未返回时显示“暂不可用”，不能自行推算 |
| 安全存储 | 对 Client ID 与 API Key 分别加密，保存密钥版本 | P0 | 数据库、日志、审计、响应、浏览器存储均无明文 |
| Admin/Member 权限 | Admin 写；活跃 Member 只能读安全摘要 | P0 | 直接请求 API 也须拒绝越权和跨组织访问 |
| 凭证替换 | 输入一个或两个新值，组合另一项现存凭证做验证；成功原子替换 | P0 | 失败时保留当前凭证、状态和身份；未填写字段保留原值 |
| 连接状态 | 显示未连接、已连接、需要重新授权/已过期等状态 | P0 | 状态不能与渠道账户 `active/archived` 生命周期混为一谈 |
| 自动同步 | 商品、订单等 API 同步和任务编排 | 范围外 | 后续另立需求与授权角色，不随本功能实现 |

## 3. 原型和现有框架的落地关系

### 3.1 已确认页面结构

最终 C 方案位于 `docs/prototypes/ozon-store-config/index.html`。开发时应复刻其中的**业务内容区**，并遵循这些已确认反馈：

- 不加内容区页面标题/描述行；不加第二个顶部“新增店铺”按钮。
- 横向使用内容区可用宽度，保留必要内边距；桌面端为左侧店铺列表 + 右侧详情，窄屏改为上下堆叠，不产生页面级横向溢出。
- “新增店铺”只出现在左侧店铺列表区域。
- 右侧详情含“连接概览 / 凭证管理”页签。
- 连接概览不显示“管理凭证”按钮或阶段说明；在“凭证管理”页签提供“替换凭证”操作。
- 凭证弹层字段顺序为店铺显示名称、Client ID、API Key，每项各占一行。
- 新建流程语义为连接 Ozon；已有店铺更新凭证时，提示用户重新验证。当前稿上的 CTA 文案为“新增店铺”“替换凭证”，弹层标题为“连接 Ozon 店铺”或“编辑 Ozon 店铺配置”。
- 所有成功、失败、权限和网络反馈使用应用全局顶部居中 Toast；输入/保存时有明确的加载反馈。

### 3.2 必须复用正式应用和 COSS 资源

当前独立 HTML 为方便浏览器评审，手工模拟了侧栏和顶栏，也使用静态 CSS 模拟 COSS 外观；它**不是**可直接迁移的 React 页面，也没有复用现有 AppShell/COSS 组件。开发实现不得复制该 HTML 的侧栏、顶栏、面包屑、Toast 或自制控件样式。

正式实现应：

1. 在 `apps/web/src/App.tsx` 当前 `panelPage === 'channels'` 占位入口接入新页面；保留既有 `AppShell`、菜单、页签、组织切换和深链行为。
2. 在 `apps/web/src/features/channel-master-data/`（或开发总监按现有模块边界确认的同功能目录）实现正式页面；不能添加新侧栏菜单或功能重复的页面入口。
3. 使用仓库已有 COSS 源码组件及组合：`Button`、`Input`/`Field`、`Tabs`、`Dialog`、`Badge`、`Spinner`。页面 CSS 只负责两栏工作区和窄屏流向，不复制 COSS 的颜色、字号、边框、圆角、阴影、按钮/输入框状态。
4. 复用 `apps/web/src/components/ui/toast` 的全局 Toast。若复用原型结构，先从 `apps/web/src/prototype/features/channel-master-data/index.tsx` 迁移业务工作区，再将演示数据换成 API 数据。
5. 使用 Onest → 苹方 → 微软雅黑字体栈及项目控件尺寸：按钮桌面 36px / 移动 40px；输入类控件使用共享组件统一尺寸。参考 Accepted ADR 0025、0029、0036 与 `docs/system-framework/ui-design-standard-v1.0.md`。

原型中“Client ID 已配置”是演示占位。正式实现以 `Client-Id` 作为 Ozon 卖家身份键；`/v1/seller/info` 返回的公司资料用于店铺资料展示或核对。用户的身份键决策属于产品事实，不是 Ozon 官方 schema 字段或官方承诺。

## 4. 页面与交互规范

### 4.1 店铺列表与详情

| 状态 | 行为 |
| --- | --- |
| 初次加载 | 使用 COSS Spinner + 可读状态文字；避免空白闪烁 |
| 有数据 | 店铺行显示平台/店铺显示名称、市场及履约模式（已有可靠数据时）、连接状态；默认选中当前或首个可见账户 |
| 切换店铺 | 更新选中行及右侧详情；不得把不同店铺的连接状态/凭证混用 |
| 无店铺 | Admin 显示空状态和唯一“新增店铺”入口；Member 显示说明性空状态，不显示写操作 |
| 读取失败 | 保留应用壳；显示全局错误 Toast 和可重试入口，不展示上一次组织的数据 |
| 无权限/无组织 | 服务端拒绝；UI 使用应用既有无组织/无权限页面状态，不以空列表伪装成功 |

### 4.2 新增连接

1. Admin 点击店铺列表内“新增店铺”。
2. 弹层展示店铺显示名称、Client ID、API Key，三个字段各占一行。
3. Client ID 与 API Key 均为 `password` 输入；不提供显示明文按钮；不得预填、回显或写入 localStorage/sessionStorage。
4. 客户端校验必填、去除店铺名首尾空格；长度限制须在 API、数据库与 UI 使用同一规则。当前产品尚未确认店铺名称/密钥长度上限，开发前选定并写入 API 文档，不得只做前端限制。
5. 点击“验证并保存”后进入 loading，禁用重复提交。前端把凭证仅发送到 SellYond 自有 API；浏览器不直接请求 Ozon。
6. 服务端调用 `/v1/roles` 和 `/v1/seller/info`。两个 endpoint 均成功后，读取 `Client-Id` 作为卖家身份键；`/v1/seller/info` 公司资料用于店铺资料展示或核对，身份键不依赖该接口返回 `seller_id` 或公司字段。随后在一个数据库事务内创建 `channel_accounts`、按 ADR 0042 安全保存凭证/标识并写审计事件。
7. 成功后关闭弹层，刷新组织店铺列表并选中新账户；显示已连接状态、最近验证时间和 API Key 到期日（若 Ozon 返回）。
8. 任何失败都不创建半成品账户；显示可操作错误，不向浏览器暴露 API Key、响应头或 Ozon 原始响应。

### 4.3 替换凭证

- 只在“凭证管理”页签出现“替换凭证”入口。
- 已保存的 Client ID/API Key 两个输入框均为空；占位/辅助文字明确“输入新值以替换，留空保留”；页面任何位置都不返回旧值。
- 至少填写一项新凭证时，服务端把新值与解密后的另一项旧值配对验证。两项都填写则一起替换。任何 API 调用不得将旧值传回浏览器。
- 验证成功后只替换提交的新字段，同时刷新身份/角色/有效期信息并写审计；旧、新身份不同则拒绝原地改绑，提示 Admin 为另一卖家账户新建连接。
- 验证失败时保留旧密钥、旧身份、旧连接状态和旧有效期；不得先删旧值再测试新值。
- 若只改店铺显示名称且没有提交凭证，可不调用 Ozon；但需使用单独的安全更新语义或在服务端用已有凭证做验证。开发前明确一种行为并与已批准的“验证并保存”交互一致。

### 4.4 校验、异常及边界状态

| 场景 | UI 行为 | 服务端结果 |
| --- | --- | --- |
| 缺店铺名称 | 保持弹层，顶部 Toast 提示补齐 | 400 `invalid_channel_account_input` |
| 新建缺 Client ID 或 API Key | 不调用 Ozon，不保存 | 400 `invalid_ozon_credentials_input` |
| Ozon 凭证无效/已撤销 | 显示“验证未通过，请检查 Client ID、API Key” | 401/400 经分类为 `ozon_credentials_invalid`；旧凭证不动 |
| 凭证权限不足 | 显示需要的 Ozon Seller API 权限提示 | `ozon_permission_insufficient`；不回传原始响应 |
| `/v1/seller/info` 请求失败 | 按现有双 endpoint 成功门槛，不完成连接；公司资料展示/核对时的提示与保留策略待实现前确认 | 不创建或更新账户；具体错误提示与资料处理策略待实现前确认 |
| Ozon 超时/5xx/429 | 显示暂时无法验证与重试提示 | `ozon_provider_unavailable` / `ozon_rate_limited`；不写入 |
| 同一 Ozon 身份已属于组织内另一个账户 | 提示转到现有店铺或由 Admin 处理冲突 | 409 `ozon_account_already_linked` |
| 更新凭证验证失败 | 当前已连接状态继续显示；Toast 表明未替换 | 409/422 按错误类别返回；事务不落库 |
| 会话失效/成员已停用 | 要求重新登录或提示无权限 | 401/403；无敏感对象存在性泄露 |
| 保存阶段 DB/加密服务失败 | 弹层保留输入直到离开页面（内存态），提示可重试；不可跳过加密 | 503 `credential_storage_unavailable`；事务回滚 |
| API Key 到期日缺失 | 显示“暂不可用”或“未知”，仍按其他验证结果决定连接状态 | `keyExpiresAt: null`，禁止用固定 90 天推算具体日期 |

## 5. 数据结构与字段字典

### 5.1 现有 `sellyond.channel_accounts`

表已在 `supabase/manual/006-inventory-master-data.sql` 创建，支持 `platform_type='ozon'`，但当前没有渠道账户 API/服务实现。复用该实体，不另造 Ozon 专用账户主表。

| 字段 | 类型/来源 | 必填 | 约束与用途 |
| --- | --- | --- | --- |
| `id` | UUID | 是 | 渠道账户主键 |
| `organization_id` | UUID | 是 | 由会话上下文核验；组合外键确保租户归属 |
| `account_code` | text | 是 | 用户不输入；当前 schema 无生成器。建议由服务端用 `OZ-` + 新建账户 UUID 生成，并以既有唯一约束保护；实施时确认编码约定 |
| `platform_type` | text | 是 | 固定 `ozon` |
| `account_name` | text | 是 | Admin 填写的 SellYond 店铺显示名称，不等于 Ozon 返回的卖家名称 |
| `external_account_id` | text | 是 | 表示 Ozon 卖家身份键；产品口径为 `Client-Id`。若实现需要持久化/索引该键，唯一性范围限于组织与平台边界；具体存储方式由实现设计确定，不在此预设密文索引或修改 schema |
| `marketplace_code` | text | 新增时需有值 | 页面原型样例为 RU；账户默认值及校验规则需复用已确认业务资料 |
| `currency` | `char(3)` | 是 | 页面原型样例为 RUB；不得依赖当前表的 CNY 默认值创建 Ozon 账户 |
| `timezone` | text | 是 | 本项目所有者已确认 Ozon 店铺默认使用 `Asia/Shanghai`；写入时显式赋值，不依赖数据库默认值 |
| `fulfillment_mode` | text | 是 | 当前表无默认值。已有业务资料为 Ozon realFBS；建议映射 `seller_managed_with_platform_line`，实现前确认并记录映射 |
| `credential_ref` | text | 否 | 仅可保存不含秘密的 opaque 引用；不得写入明文密钥或密钥片段 |
| `status` | text | 是 | `active/archived` 是账户生命周期，不代表 API 凭证连接健康 |
| `last_actor_id/type` | UUID/text | 是 | 操作者及来源类型，写入已验证会话身份 |

### 5.2 新增的凭证持久化结构（建议）

建议新增 `sellyond.channel_account_credentials`，一账户一行，使用 `(organization_id, channel_account_id)` 作为唯一键，并以 `(organization_id, channel_account_id)` 复合外键引用 `channel_accounts`（删除限制 `ON DELETE RESTRICT`）。SQL 只提交到 `supabase/manual/` 供审阅，不能连接数据库或代用户执行。

| 字段 | 类型建议 | 必填 | 约束与用途 |
| --- | --- | --- | --- |
| `organization_id` | UUID | 是 | 与账户保持同租户 |
| `channel_account_id` | UUID | 是 | 主键/FK；不暴露跨租户对象 |
| `client_id_ciphertext` | `bytea` | 是 | AEAD 加密后的 Client ID 密文，不存明文 |
| `client_id_nonce` | `bytea` | 是 | 每次加密随机 nonce，不可复用 |
| `client_id_auth_tag` | `bytea` | 是 | AES-256-GCM 认证标签；校验失败必须拒绝解密 |
| `client_id_algorithm` | text | 是 | 算法标识；当前固定为 `AES-256-GCM` |
| `client_id_key_version` | text | 是 | 对应密钥版本，用于逐字段轮换与重加密 |
| `api_key_ciphertext` | `bytea` | 是 | AEAD 加密后的 API Key 密文，不存明文 |
| `api_key_nonce` | `bytea` | 是 | 每次加密随机 nonce，不可复用 |
| `api_key_auth_tag` | `bytea` | 是 | AES-256-GCM 认证标签；校验失败必须拒绝解密 |
| `api_key_algorithm` | text | 是 | 算法标识；当前固定为 `AES-256-GCM` |
| `api_key_key_version` | text | 是 | 对应密钥版本，用于逐字段轮换与重加密 |
| `last_verified_at` | `timestamptz` | 否 | 最近一次完整验证成功时间 |
| `api_key_expires_at` | `timestamptz` | 否 | 仅存 `/v1/roles` 实际返回值；缺失时为空 |
| `updated_by` | UUID | 是 | 最近更新凭证的活跃组织 Admin |
| `created_at/updated_at` | `timestamptz` | 是 | UTC 数据库时间 |

按 Accepted [ADR 0042](../decisions/0042-channel-credential-encryption.md)，凭证加解密在 Node.js API 中实现，使用 Node.js `crypto` 的 AES-256-GCM；Worker/WebCrypto 为已退出的历史路径，当前开发/测试运行边界见 Accepted [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md)。Client ID 和 API Key 各自独立加密，分别保存密文、12 字节随机 nonce、16 字节认证标签、算法标识和密钥版本。AES 密钥由专用、版本化的 Node.js API runtime secret 注入；缺少密钥、密钥格式错误、版本不可用、认证失败或密文损坏时必须 fail closed，不得明文回退或覆盖旧凭证。轮换与恢复要求遵循 ADR 0042；数据库不得保存密钥材料。

不建议保存完整 Ozon 原始响应。只存最小化的 `external_account_id`、确有 UI 需要且可确认来源的非敏感身份字段、角色摘要和到期时间。审计只记录操作者、组织、操作类型、账户 ID、时间与结果分类，不记录凭证、请求体、响应头或完整原文。

### 5.3 安全响应样例

```json
{
  "account": {
    "id": "00000000-0000-4000-8000-000000000123",
    "platformType": "ozon",
    "accountName": "俄罗斯主店（合成示例）",
    "externalAccountId": "seller-account-id-from-ozon",
    "marketplaceCode": "RU",
    "currency": "RUB",
    "fulfillmentMode": "seller_managed_with_platform_line",
    "accountStatus": "active",
    "connectionStatus": "connected",
    "credentialsConfigured": true,
    "lastVerifiedAt": "2026-11-29T00:00:00.000Z",
    "apiKeyExpiresAt": null
  }
}
```

响应不包含 `clientId`、`apiKey`、密文、nonce、解密材料或“末四位”。`apiKeyExpiresAt: null` 只代表 Ozon 本次没有提供可用日期，不代表永不过期。

## 6. API 与状态流转

以下是与现有 `/api/organizations/:organizationId/...` 风格一致的建议接口，不代表现有代码已实现；路径和 body 由开发总监结合现有路由最终定稿并更新 API 文档。

| 方法与路径 | 权限 | 入参 | 成功出参 |
| --- | --- | --- | --- |
| `GET /api/organizations/:organizationId/channel-accounts` | 活跃组织成员；仅返回安全摘要 | 无 | `accounts[]`，不含密文或任何凭证片段 |
| `POST /api/organizations/:organizationId/channel-accounts/ozon` | 组织 Admin | `{ accountName, clientId, apiKey }` | 新建后的安全账户摘要 |
| `PUT /api/organizations/:organizationId/channel-accounts/:accountId/ozon-credentials` | 组织 Admin | `{ accountName?, clientId?, apiKey? }`；凭证字段可留空保留旧值，但至少一项新凭证时才轮换 | 更新后的安全账户摘要 |

更新接口须对新值与保留值组成的凭证对重新验证。若用户只改店铺名称且没有新凭证，按 §4.3 单独确定是否走名称更新路径；不得要求浏览器读取旧密钥。

所有接口使用当前应用自有 Cookie 会话和服务端身份授权；不得接受 body/query 中的 `tenant_id` 作为租户依据。输入大小限制、UUID 检查、组织成员状态、对象租户范围和 Admin 权限在服务端验证。写操作记录组织审计事件。错误响应采用稳定错误码且不泄漏其他组织是否存在该账户。

### 6.1 Ozon 端点

- 正式 Base URL 来自唯一运行时配置 `RuntimeConfig.ozonSellerApiOrigin`，默认 `https://api-seller.ozon.ru`；仅允许部署配置精确选择 `https://api-seller.ozon.ru` 或 `https://api.seller.lotmi.cn`，不得允许调用方传任意 URL。每跳 8 秒 timeout 保持适用，已提供的新 origin 直连 TLS hop 约 2.2 秒。
- 每次请求同时带 `Client-Id` 与 `Api-Key`，`Content-Type: application/json`。
- `POST /v1/roles`：验证 API Key 可用性、读取角色摘要和 `expires_at`。
- `POST /v1/seller/info`：读取公司资料、评级与订阅信息，用作店铺资料展示或核对；此端点不提供本交接采用的身份键。
- 已核实内容限于下列官方脱敏 schema。两个接口均无 request body 描述；响应字段在官方表格中均未明确标记 required 或 nullable，因此不得推断字段必填性或空值语义。开发 Agent 应据此建立契约测试，并在 PR/API 文档记录核验日期。
- Ozon 官方公告确认：2026-09-03 起新建 Seller API Key 有效期为 3 个月，并可通过 `/v1/roles` 的 `expires_at` 查询。显示 API 实际返回值，不能以验证时间 + 90 天推算旧钥匙到期日。

### 6.1.1 已核实官方脱敏 schema

官方中文文档的请求定义列出 `Client-Id` 与 `Api-Key` 两个必需请求头，类型均为 string；两接口均未描述 request body。下列 response 字段类型、枚举和默认值按官方文档记录，所有 response 字段的 required/nullable 状态均为“官方文档未标注”。此处不保存官方示例中的具体响应值或账号资料。

#### `POST /v1/roles`，HTTP 200

| 字段 | 类型/结构 | 备注 |
| --- | --- | --- |
| `expires_at` | string (`date-time`) | API Key 到期时间 |
| `roles` | array<object> | 每项含 `name: string`、`methods: array<string>` |

#### `POST /v1/seller/info`，HTTP 200

| 字段 | 类型/结构 | 备注 |
| --- | --- | --- |
| `company` | object | 见下表；其中 `currency` 枚举为 `RUB`、`EUR`、`USD`、`CNY`、`BYN`、`KZT`、`KGS` |
| `ratings` | array<object> | 每项含 `current_value`、`name: string`、`past_value`、`rating: string`、`status: string`、`value_type: string`；两个 value 对象结构相同，见下表 |
| `subscription` | object | 含 `is_premium: boolean`、`type: string`；`type` 默认 `UNKNOWN`，枚举 `UNKNOWN`、`UNSPECIFIED`、`PREMIUM`、`PREMIUM_LITE`、`PREMIUM_PLUS`、`PREMIUM_PRO` |

`company` 对象字段：`country: string`、`currency: string`、`inn: string`、`legal_name: string`、`name: string`、`ogrn: string`、`ownership_form: string`、`tax_system: string`。`tax_system` 默认 `UNKNOWN`，枚举为 `UNKNOWN`、`UNSPECIFIED`、`OSNO`、`USN`、`NPD`、`AUSN`、`PSN`。

`ratings.current_value` 与 `ratings.past_value` 均为 object，含 `date_from: string (date-time)`、`date_to: string (date-time)`、`formatted: string`、`status: object`、`value: number (double)`。其中 `status` 含 `danger: boolean`、`premium: boolean`、`warning: boolean`。`ratings.status` 默认 `UNKNOWN`，枚举为 `UNKNOWN`、`OK`、`WARNING`、`CRITICAL`；`ratings.value_type` 默认 `UNKNOWN`，枚举为 `UNKNOWN`、`INDEX`、`PERCENT`、`TIME`、`RATIO`、`REVIEW_SCORE`、`COUNT`。

官方 schema 中没有 `seller_id` 字段；`company.name`、`legal_name`、`inn`、`ogrn` 均为公司资料字段，官方文档未承诺其唯一性或稳定身份语义。产品身份口径由用户确认：`Client-Id` 是 Ozon 卖家身份唯一标识；这不是 Ozon 官方 response 字段或官方文档承诺。`company.currency` 包含 `CNY` 仅说明账户货币字段的枚举值，不证明价格 API 返回金额使用该币种；价格/财务接口的币种边界仍按 §6.1.2 执行。

### 6.1.2 价格读取与币种边界（不扩展本交接范围）

- Ozon [2026-09-08 官方更新](https://dev.ozon.ru/news/787-Vazhnye-izmeneniia-v-metodakh-otchetov-Seller-API/)指出，查看商品促销价格应使用读取端点 `POST /v5/product/info/prices`。本交接不实现价格或财务同步，因此该接口的币种语义和 schema 不阻塞当前连接配置开发；将来接入该接口并取得实际样本后，由用户判断金额是否为人民币。
- Ozon 官方开发者社区的 [`/v1/product/import/prices` CNY 示例](https://dev.ozon.ru/community/1987-import-by-sku-same-SKU-sometimes-imports-sometimes-updating_with-seller_sku/)是向 Ozon 写入商品价格的示例，不证明价格读取端点返回人民币，也不证明 Ozon 提供人民币换算或汇率接口。
- 官方开发者社区曾提出“seller/info 返回非卢布时，其他 Seller API/Performance API 是否也沿用该币种”的[问题](https://dev.ozon.ru/community/2116-Rabota-s-raznoi-valiutoi/)；页面当前没有答复。将来价格/财务接口接入时，应保存原始金额及响应提供的 `currency_code`，不得自行假定币种或换算成人民币；是否为人民币由用户在看到实际接口样本后判断。此事项不阻塞本次店铺连接配置。
- 当前 RU Ozon 店铺账户默认币种仍按已确认业务口径显式设为 `RUB`。这与组织经营分析基准币种 `CNY` 是不同概念；本功能不转换价格或财务金额。

### 6.2 端到端状态机

```mermaid
stateDiagram-v2
  [*] --> unconnected
  unconnected --> verifying: Admin 提交新店铺与成对凭证
  verifying --> connected: roles 与 seller/info 均成功、Client-Id 身份键已关联、凭证安全保存
  verifying --> unconnected: 验证或保存失败
  connected --> verifying_replacement: Admin 提交替换凭证
  verifying_replacement --> connected: 新凭证验证通过并原子替换
  verifying_replacement --> connected: 验证失败，继续使用旧凭证
  connected --> reauthorization_required: 已知 API Key 到期或后续调用明确判定撤销
  reauthorization_required --> verifying_replacement: Admin 提交新凭证
  reauthorization_required --> connected: 新凭证验证通过并保存
```

`verifying` 是请求态，不写为长期 DB 状态。凭证替换失败不能把有效旧连接转为失败。若没有到期时间，状态保持由最后一次完整成功验证决定并显示到期未知。`channel_accounts.status` 的 archived/active 状态单独处理，不在本次新增归档操作。

## 7. 权限冲突与实现前决策

用户已确认“只有组织 Admin 能配置”。Accepted [ADR 0043](../decisions/0043-ozon-integration-admin-only.md) 已将 `integration.manage` 定为 Admin-only；Member 不能获得、配置或被授予该能力，只能读取店铺安全摘要。Accepted ADR 0022 对其他业务能力的 Member 可配置规则保持不变。能力目录 v2 已记录该限定；手工迁移见 `supabase/manual/012-integration-manage-admin-only.sql`。项目所有者已报告此前已在目标库手工成功执行 SQL 012；本任务及本 Agent 未连接数据库、未执行 SQL，也未独立核验数据库状态。除非后续发现具体失败证据，不要求所有者重跑该脚本。实现发布顺序仍是先部署将新组织初始化版本升级为 v2 的服务端代码，再由实现方基于应用行为确认新旧组织目录版本一致性；不得通过 Agent 直接操作数据库。

实施任务仍须：

1. SQL 012 的执行状态以上述 owner 报告为准；本任务/本 Agent 不执行或核验数据库，也不要求重跑。后续新增迁移须先由所有者审阅，再由所有者手工执行；Agent 不得连接数据库执行 SQL。
2. 在服务端 enforce Admin 写权限；Member 仅可读取店铺安全摘要，任何 Member 的 create/update/verify 请求均拒绝。

## 8. 验收与测试

### 8.1 必须覆盖

- Admin 经 `#channels` 新增店铺，`/v1/roles` 与 `/v1/seller/info` 均成功，数据库关联 `Client-Id` 身份键并按 ADR 0042 安全保存凭证，刷新后列表仍显示连接状态；公司资料用于展示或核对。
- 数据库凭证列确为密文；GET/API response、前端 DOM、console、日志和审计均搜索不到 Client ID/API Key 原文。
- Admin 替换只填 Client ID、只填 API Key、同时填写两项；服务端组合凭证后验证，旧值不会返回浏览器；成功仅替换新值。
- 新建凭证错误、角色不足、`/v1/roles` 或 `/v1/seller/info` 请求失败、429、timeout、5xx、加密密钥不可用及 DB 事务失败均不创建半成品；已有连接失败时旧值与状态保留。身份关联只依赖 `Client-Id`；公司资料读取失败不改变其身份语义，连接门槛仍要求两个 endpoint 均成功。
- Member 可读取安全摘要，但所有直接写 API 请求返回 403；另一个组织对 account id 的读写失败且不泄漏记录存在性。
- `/v1/roles` 无 expiry 时显示未知；expiry 到达或后续调用确认撤销时的状态展示；同平台账户重复连接/账户 ID 冲突行为正确。
- 组织切换后不得短暂显示上个组织的账户列表；空状态、加载状态、API 错误和窄屏布局均覆盖。

### 8.2 测试和环境约束

- 使用唯一合成账号、合成组织与真实 SellYond API/数据库链路执行 `pnpm test:e2e:locked`；核心授权、租户隔离和加密持久化不得被 mock 替代。
- Ozon 是外部依赖，E2E 可使用受控的 Ozon HTTP adapter/test server 替身验证错误分支；同时为实际接口 adapter 编写按官方 schema 的契约测试。不能把替身描述为真实 Ozon 授权通过。
- 不在 200 本机开发/测试环境保存真实店铺密钥；开发/测试仅使用合成或明确脱敏数据。若上线前需真实连通验证，须在项目所有者明确授权且符合当时确认的环境数据边界后另行执行；禁止将真实凭证写入测试快照、PR、工单或工作日志。
- 实现 PR 还须按仓库要求执行 `pnpm typecheck`、`pnpm lint`、`pnpm build`、`pnpm test:e2e:locked`，附原型与正式页 1440×900 对照图和移动布局结果。不得删除测试、改弱断言或在未完成验证时宣称通过。

## 9. 开发注意事项与待办

1. **密钥管理**：方案见 Accepted [ADR 0042](../decisions/0042-channel-credential-encryption.md)。实现前须配置专用 runtime secret，并完成轮换和恢复演练；不得保存真实凭证。没有密钥时必须 fail closed。密钥配置与演练仍是实现/真实凭证验收前置项。
2. **身份键**：按用户已确认的产品口径，`Client-Id` 是 Ozon 卖家身份唯一标识；若实现需要身份唯一性约束，范围限定在组织和平台租户边界内。此处仅记录身份键，不指定密文索引方案或要求修改 schema。`/v1/seller/info` 公司资料用于店铺资料展示或核对。官方 schema 未定义 `seller_id` 字段；response required/nullable 仍未标注。
3. **字段与账户要求**：官方 response 字段的 required/nullable 均未标注，需确认实现所需字段的缺失/空值处理；现有 `channel_accounts` 对 `fulfillment_mode` 有 NOT NULL 要求，currency/timezone 有默认值，而当前 C 原型不采集这些字段。RU Ozon 账户显式赋值 `currency=RUB`、`timezone=Asia/Shanghai`，并按已确认 realFBS 事实映射履约模式；不得依赖 CNY 的数据库默认值。
4. **账户编码**：现有 `account_code` 必填但没有已实现的生成器。建议服务端以账户 UUID 派生稳定唯一编码；在实现/API 文档中确定格式并覆盖并发创建。
5. **权限目录**：权限边界已由 Accepted ADR 0043 和能力目录 v2 定案。项目所有者已报告 `supabase/manual/012-integration-manage-admin-only.sql` 此前在目标库手工执行成功；本任务/本 Agent 未连接或核验数据库，也不要求重跑该脚本。若后续有新增迁移，仍须由所有者审阅并手工执行；服务端授权和 E2E 仍是实现要求。
6. **目录版本初始化**：当前 `CapabilityService` 新组织初始化常量仍为 `1`；启用 catalog v2 时，需在功能代码中同步升级初始化逻辑，并覆盖新旧组织目录版本一致性。该实现变更不属于本次文档/迁移交付。
7. **事务边界**：Ozon 远程调用不放在 DB 事务内。先完成超时受控的只读验证，再以短事务加密并提交账户/凭证/审计；并发重复连接通过唯一约束与冲突处理保证幂等。
8. **请求与日志**：对 Ozon 设定有限超时、尊重 `Retry-After`、只对可重试网络错误进行有限重试；认证失败不重试。日志记录 endpoint、耗时、分类状态码和 correlation ID，不记录请求 body、headers、密文或平台原始身份 payload。
9. **平台访问边界**：只请求已固定的 Ozon Seller API hosts；不接受用户 URL，不做代理抓取。角色/未来任务的最小权限要求应在对应同步功能定义时再补充。
10. **文档/迁移**：新增的 SQL 只放 `supabase/manual/`，建议编号接续当时最高文件号；更新 API 文档、示例结构和 capability catalog。新增脚本须经用户审阅并手动执行；Agent 不得连接数据库运行。SQL 012 已由用户报告此前手工执行成功，本任务不执行或核验该数据库状态。
11. **组件与原型**：先读当前正式壳和相关 COSS 源码，再实现页面；不能把独立 HTML 里的仿制 shell/CSS 作为正式组件，不能为该功能添加竞品样式或外部依赖。

## 10. 官方来源与项目依据

- Ozon Seller API 官方文档入口：[Seller API](https://docs.ozon.ru/api/seller/)
- Seller API 认证 FAQ（`Client-Id` + `Api-Key`）：[Ozon FAQ](https://dev.ozon.ru/start/257-FAQ-spravochnik-oshibok-i-sposobov-ikh-resheniia)
- Ozon API Key 有效期及 `/v1/roles.expires_at`：[Ozon 2026-08-27 公告](https://dev.ozon.ru/news/784-Izmeneniia-v-srokakh-deistviia-kliuchei-Seller-API/)
- Ozon 官方中文接口文档：[AccessAPI_RolesByToken](https://docs.ozon.ru/api/seller/zh/#operation/AccessAPI_RolesByToken)、[SellerAPI_SellerInfo](https://docs.ozon.ru/api/seller/zh/#operation/SellerAPI_SellerInfo)。页面 DOM 已核实请求头、无 request body 描述及 §6.1.1 所列 response schema；required/nullable 未标注。
- 项目权限/界面基线：Accepted [ADR 0022](../decisions/0022-configurable-organization-roles.md)、[ADR 0025](../decisions/0025-coss-default-visual-system.md)、[ADR 0029](../decisions/0029-global-control-sizing-and-loading-feedback.md)、[ADR 0036](../decisions/0036-unified-onest-font-family.md)。
- 渠道账户领域表与 Ozon realFBS 要求：[进销存 PostgreSQL schema](../requirements/cross-border-inventory-postgres-schema-v0.1.md)、[跨境进销存需求 v0.2](../requirements/cross-border-inventory-v0.2.md)。
