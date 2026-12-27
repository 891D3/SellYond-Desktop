# 邀请注册与注册审核 API v0.1

状态：Proposed implementation contract（随 `feat/invite-registration-security` 实现）

本文件记录注册安全整改新增的应用 API。数据库变更见 `database/migrations/025-registration-security-invites.sql` 与 `database/migrations/027-invite-code-ciphertext.sql`；迁移必须由项目所有者审阅后交由运维手工应用。

## 公共认证 API

| 方法与路径 | 行为 | 关键边界 |
| --- | --- | --- |
| `GET /api/auth/registration-options` | 返回注册是否开放、是否要求邀请码及公用验证码通道信息 | 不返回验证码密钥；`SIGNUPS_DISABLED` 与 `INVITE_CODES_DISABLED` 由服务端强制 |
| `GET /api/auth/captcha/challenge?purpose=registration%7Clogin%7Cemail` | 创建 5 分钟有效的 provider challenge/ticket | 服务端签名并绑定 provider、purpose、签发/过期时间；每 IP 10 分钟最多 60 次，过期/已消费行分别按每请求最多 100 条分批清理 |
| `POST /api/auth/sign-up` | 提交邮箱、密码、昵称、邀请码和验证码 | 默认进入 `pending_email_verification`；设置 `EMAIL_VERIFICATION_DISABLED=1/true/yes/on` 后直接进入 `pending_approval`，不发送邮件且邮箱验证时间为空。密码、邀请码、验证码、限流和邮箱唯一性规则不变。 |
| `POST /api/auth/verify-email` | 校验 6 位邮箱验证码 | 15 分钟过期；单次使用；失败 5 次后作废；成功后进入 `pending_approval`；暂停时返回 409 `email_verification_paused` |
| `POST /api/auth/resend-verification` | 为待验证账号重新发码 | 要求人机验证；单邮箱 60 秒冷却、5 次/日；单 IP 20 次/日；暂停时返回 409 `email_verification_paused` |
| `POST /api/auth/sign-in` | 登录 active 用户 | 其他状态返回分支 403；pending/rejected/disabled 不计密码失败；登录不检查注册复杂度 |

邀请码关闭只绕过邀请码校验，仍保留邮箱验证、人机验证、发信限流和管理员审核。`SIGNUPS_DISABLED=true` 只关闭新注册，不影响登录和验证码重发。

## SystemManager API

所有 `/api/system/registration-settings`、`/api/system/registrations` 与 `/api/system/invite-codes` 路由均独立检查 `platform_system_managers`，非平台管理员返回 403。敏感变更写入 `platform_audit_events`。

`GET /api/system/registration-settings` 固定返回：

```json
{
  "inviteCodesRequired": true,
  "inviteCodesOverriddenByEnv": false,
  "aliyunCaptchaEnabled": false,
  "aliyunCaptchaEnvConfigured": false
}
```

`PUT /api/system/registration-settings` 接受 `{ "inviteCodesRequired"?: boolean, "aliyunCaptchaEnabled"?: boolean }`。邀请码设置被 `INVITE_CODES_DISABLED=true` 覆盖时返回 409 `env_overridden`。打开阿里云 Captcha 时服务端 AK、密钥、场景 ID、前缀未齐全则返回 409 `captcha_env_missing`，数据库开关保持关闭。

`GET /api/system/registration-settings/audit` 返回最近 100 条注册设置变更审计，仅包含操作者、设置键、旧/新布尔值和时间。

- `GET /api/system/registrations?status=pending_approval|active|rejected|pending_email_verification`
- `POST /api/system/registrations/:userId/approve`
- `POST /api/system/registrations/:userId/reject`，可选 `{ "reason": "..." }`，最多 200 字
- `GET /api/system/invite-codes`
- `POST /api/system/invite-codes`，次数 1–100、有效期 1/7/30 天或永久；生成响应返回明文，列表仅在配置有效加密密钥且密文校验成功时返回明文
- `POST /api/system/invite-codes/:id/revoke`

邀请码列表只允许 SystemManager 读取，返回 `code`、`codeHint`、`recoverable` 等字段。新码以 AES-256-GCM envelope 保存在 `code_ciphertext`，验证仍只比较 `code_hash`；列表解密失败或历史行无密文时返回 `code: null`、`recoverable: false`，保留后四位提示，不会因单条坏密文导致整表失败。UI 对新码提供复制按钮；旧码显示 `••••<codeHint>` 与「旧码不可恢复」，应作废并重新生成。

生成新邀请码需要有效的 `INVITE_CODE_ENCRYPTION_KEY`，缺失或格式错误时创建接口返回 503 `invite_code_encryption_unavailable`；该设置不影响注册请求，注册校验仍使用 hash。密钥支持 `hex:<64 个十六进制字符>` 或 `base64:<标准 Base64>`，也可直接使用未加前缀的 64 位 hex 或标准 Base64。可在受控终端生成 32 字节随机值（例如 `openssl rand -hex 32`），并立即写入部署密钥管理器；不得把值写入仓库、工单、日志或聊天。

Envelope 格式版本为 1，包含随机 12 字节 nonce、16 字节 GCM tag 和 ciphertext；AEAD associated data 绑定该行的 `code_hash`，阻止密文跨邀请码行调换。当前配置使用单个稳定 key；**不能直接替换 key**，否则已保存邀请码无法解密。轮换时需先保留旧 key，并通过受控、支持双 key 的维护流程逐行解密和重新加密所有非空密文，再切换并移除旧 key；在该轮换工具上线前，密钥轮换需要单独设计与审批。`code_hash` 不随密钥轮换改变。

拒绝申请与邀请码退款在同一事务中完成。退款更新只作用于仍未退款的兑换记录；同一邮箱再次注册复用 rejected 用户行，清空当前拒绝字段并在平台审计表保留历史。

## 验证 provider 与服务端环境

默认 ALTCHA 自托管 PoW。`CAPTCHA_PROVIDER` 部署覆盖可为 `altcha`、`hcaptcha`、`honeypot` 或 `aliyun_captcha`；强制阿里云时忽略数据库开关，缺配置 fail closed。平台开关只在未设置部署覆盖时选择阿里云/ALTCHA。

ALTCHA 的浏览器 PoW 对 `${nonce}:${proof}` 的 UTF-8 字节执行 SHA-256。安全上下文优先调用 `globalThis.crypto.subtle.digest`；局域网 HTTP 或受限 WebView 没有 `subtle` 时使用内置零依赖纯 JavaScript SHA-256，输出与 WebCrypto 字节一致，不改变难度、nonce、proof、ticket 签名或服务端校验。HTTPS 能让浏览器提供标准 WebCrypto 并应作为生产部署推荐，但不是当前 HTTP 开发页面完成 ALTCHA 的必要条件；无法使用两种实现时前端返回 `captcha_crypto_unavailable`。

| 环境变量 | 用途 | 是否返回给浏览器 |
| --- | --- | --- |
| `ALTCHA_HMAC_SECRET` | 多实例共享 challenge/ticket 签名密钥；生产环境必填，缺失时 API 启动失败；development/E2E 可用进程级随机密钥 | 否 |
| `INVITE_CODE_ENCRYPTION_KEY` | 新邀请码列表展示用 AES-256-GCM 32 字节密钥（hex 或 Base64）；缺失/无效时仅创建邀请码返回 503，不影响注册校验 | 否 |
| `TRUSTED_PROXY_IPS` | 允许转发客户端 IP 的本机 Caddy socket 对端，逗号分隔，默认不信任任何代理；生产同机部署通常配置 `127.0.0.1` | 否 |
| `HCAPTCHA_SITE_KEY` | hCaptcha 网页组件公用 key | 是 |
| `HCAPTCHA_SECRET` | hCaptcha siteverify 服务端密钥 | 否 |
| `ALIYUN_CAPTCHA_ACCESS_KEY_ID` | Captcha 2.0 VerifyIntelligentCaptcha 身份 | 否 |
| `ALIYUN_CAPTCHA_ACCESS_KEY_SECRET` | Captcha 2.0 请求签名密钥 | 否 |
| `ALIYUN_CAPTCHA_SCENE_ID` | Captcha 2.0 场景 ID | 是 |
| `ALIYUN_CAPTCHA_PREFIX` | Captcha 2.0 Web SDK 公用实例前缀 | 是 |
| `ALIYUN_CAPTCHA_REGION` | `cn-hangzhou`（默认）或 `ap-southeast-1` | 公用 region 映射 | 
| `RESEND_API_KEY` | Resend Direct Email provider | 否 |
| `ALIYUN_MAIL_ACCESS_KEY_ID` / `ALIYUN_MAIL_ACCESS_KEY_SECRET` | 阿里云 DirectMail provider 凭证 | 否 |
| `ALIYUN_MAIL_ACCOUNT_NAME` / `VERIFICATION_EMAIL_FROM` | DirectMail 发件地址 | 否 |

客户端不能指定 provider。服务端验证数据库中保存且签名有效的 ticket，必须与本次 registration/login/email purpose 一致；设置切换后，未过期 ticket 只能继续使用签发时绑定的 provider。阿里云 captcha 请求失败时新注册 fail closed；登录仅在 API 网络异常、超时、5xx 或无法解析的响应时记录无敏感字段的告警并走受控降级，4xx 和有效 `VerifyResult=false` 均拒绝。hCaptcha 与 honeypot 也使用相同签名 ticket 和单次消费规则。

请求限流 IP 默认来自 Node socket 的直接对端。只有直接对端匹配 `TRUSTED_PROXY_IPS` 中明确配置的本机回环地址时，服务端才读取 `X-Forwarded-For` 的首个 IP；生产 Caddy 必须覆盖该头并与 Node API 同机运行，Node API 只监听回环地址。其他请求即使带有伪造转发头也按 socket 对端限流。

## E2E 邮件 stub

Playwright 仅在 `NODE_ENV=development` 且显式 `SELLYOND_E2E_EMAIL_STUB=true` / `SELLYOND_E2E_CAPTCHA_STUB=true` 时注入进程内邮件 stub 和 fake Aliyun verifier。Fake Aliyun 环境值由 Playwright 进程注入，不进入服务器日志，也不会发起云请求。邮件 stub 下 `GET /api/auth/e2e/verification-code?email=...` 返回最近一次合成验证码；其余运行环境统一返回 404。stub 不记录邮件正文或验证码日志，E2E 仍调用真实注册、验证、审核、会话和 PostgreSQL 服务链路。


### 暂停邮箱验证

运行时环境变量 `EMAIL_VERIFICATION_DISABLED` 接受 `1`、`true`、`yes`、`on`（不区分大小写），默认关闭。暂停后注册仍执行密码、邀请码、人机验证、限流和邮箱唯一性检查；新申请及被拒绝后重新提交的申请直接进入 `pending_approval`，`email_verified_at` 保持 NULL，并记录 `registration.submitted` 与 `email_verification_skipped` 审计事件。既有 `pending_email_verification` 账号不自动升级，管理员审核仍只接受 `pending_approval`。旧未验证账号登录提示联系管理员；验证与重发 API 均返回 409，不发送邮件。
