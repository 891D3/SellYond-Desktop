# ADR 0037：日本 Web 服务器 + 上海 RDS PostgreSQL/OSS 的生产拓扑

- 状态：Proposed; superseded as an operational proposal because the owner has deferred production topology; retained as historical discussion
- 日期：2026-11-26
- 本提案未获采纳，不能据此采购或配置日本 VPS、上海 RDS、OSS、网络或备份资源。项目所有者已明确预发/正式环境另行制定；当前没有确认生产地域、数据库托管方式、主机规格或发布拓扑。旧环境边界见已取代的 [ADR 0004](0004-development-test-and-production-environments.md)，200 开发/测试见 [ADR 0054](0054-local-node-postgres-only-runtime.md)。
- 关联：[ADR 0004](0004-development-test-and-production-environments.md)、[ADR 0010](0010-initial-application-stack.md)、[ADR 0016](0016-single-origin-cloudflare-preview-worker.md)、[ADR 0018](0018-postgres-only-application-owned-identity.md)、[ADR 0020](0020-cloudflare-worker-api-hyperdrive-validation.md)、[ADR 0038](0038-aliyun-oss-product-images.md)
- 拟修订：ADR 0004 第 4 条中“生产应用服务器使用阿里云轻量应用服务器”的部署位置；ADR 0016 第 7 条中“生产阶段在 Caddy 下同源部署”的具体承载位置。

## 背景

用户准备生产部署。方案经过两次调整：最初考虑阿里云香港，后因成本改为上海；最新版本改为把应用 Web 服务器放在一台日本 VPS，数据层仍使用阿里云上海的 RDS PostgreSQL 与 OSS，其中 OSS 用于商品图片和数据库备份。

这与 ADR 0004 已接受的“生产使用阿里云轻量应用服务器承载应用、数据库独立托管”不同，也与上一版“应用与 RDS 同地域、走内网互通”的上海方案不同。应用与数据库跨国家/地区后，网络、延迟、安全边界和合规责任都发生变化，必须在写入真实数据前形成新的部署决策。

本 ADR 先按以下假设编写：**日本 VPS 同时承载 React 静态产物、Node.js API 和 HTTPS 反向代理，浏览器仍只访问同一个 HTTPS Origin**。如果日本 VPS 只放静态 Web、Node API 另放他处，则现有 HttpOnly Cookie、Origin 校验、MCP OAuth redirect 与同源 `/api/*` 设计需要重新评估，不能直接套用本方案。

截至 2026-11-26，核对官方现行说明得到以下事实：

- RDS PostgreSQL 默认提供 VPC 内网端点；跨 VPC 或阿里云外部设备的场景需要手动申请公网端点。开启公网端点时系统默认把 `0.0.0.0/0` 加入白名单，必须立即替换为日本 VPS 的固定公网 IP，禁止长期保留 `0.0.0.0/0`。
- OSS 上海地域 ID 为 `cn-shanghai`，公网 Endpoint 为 `oss-cn-shanghai.aliyuncs.com`，内网 Endpoint 仅适用于阿里云内网。日本 VPS 不能直接使用 OSS 内网 Endpoint，必须使用公网 Endpoint，或另行验证传输加速的可行性与成本。
- OSS 存储本身不因“Web 服务器在日本、Bucket 在上海”而自动要求 ICP 备案；中国内地服务器对外提供 Web 服务才涉及 ICP 备案。当前 Web 服务器在日本，前一版上海轻量方案的备案前置条件在本拓扑中移除。若未来把 Web/API 移回内地，需重新纳入备案判断。
- ADR 0038 已接受商品图片写入私有 OSS Bucket：浏览器先上传给 SellYond API，服务端用 OSS V4 签名写入；读取也经服务端鉴权后流式转发，浏览器不直连 OSS，也不接触 AccessKey。当前工作区已有对应实现，但仍处于未提交/未完整验证状态，生产使用前必须完成真实 Bucket 的上传、读取、替换、删除与凭据轮换验证。

## 决策提案

1. 生产计算层使用一台日本 VPS，部署 Caddy（或等价 HTTPS 反向代理）、`apps/web/dist` 静态产物与 Node.js API。浏览器访问生产域名，所有 `/api/*`、`/health`、`/mcp` 与 OAuth discovery/token 路径保持同源；`APP_ORIGIN` 必须等于浏览器地址栏中的 HTTPS Origin。
2. 生产数据层使用阿里云华东2（上海）的 RDS PostgreSQL。应用只使用标准 PostgreSQL 连接；不启用 Supabase Auth、PostgREST、Storage 或 RDS Supabase 专有身份能力。独立 `sellyond` schema、应用自有身份、组织授权、审计与 MCP OAuth 边界继续遵循 ADR 0018。
3. 由于日本 VPS 不在阿里云 VPC 内，RDS 必须手动申请公网端点。开通后立即删除默认 `0.0.0.0/0` 白名单，只加入日本 VPS 的固定公网 IPv4；如果 VPS 没有固定 IP，先配置弹性/静态 IP 或安全的白名单更新流程，再开放数据库连接。连接强制 TLS，优先 `DATABASE_SSL=verify-full`。
4. 应用服务器不得在公网监听数据库端口或 OSS 凭证接口。VPS 防火墙只开放 80/443 与受控 SSH；SSH 限制来源 IP。RDS 安全组/白名单只接受日本 VPS 的出口 IP；OSS Bucket 保持私有且阻止公共访问。
5. 商品图片使用上海 OSS 私有 Bucket，按 ADR 0038 由服务端代理上传和读取。生产配置使用公网 Endpoint `https://oss-cn-shanghai.aliyuncs.com`、`OSS_REGION=cn-shanghai`。不得使用 `oss-cn-shanghai-internal.aliyuncs.com`，因为该 Endpoint 只在阿里云内网可达。RAM 身份仅授予该 Bucket 的 `organizations/*` 最小权限，AccessKey 只存在 VPS 的受保护运行时环境中。
6. 数据库备份分两层：RDS 内置自动备份与 PITR 用于时间点恢复，其底层 OSS 由阿里云托管且用户不能自选 Bucket；另建一个独立的上海 OSS 备份 Bucket，保存 `pg_dump` 逻辑备份、校验和与元数据清单。备份任务由受控运维身份执行，使用独立 RAM 账号，应用运行身份不得读取或删除备份对象。
7. 生产域名不需要因本拓扑单独完成 ICP 备案，因为 Web/API 不在中国内地服务器。但跨境访问质量、目标用户所在地、数据出境与个人信息合规要求需另行确认；这属于合规待核实项，不以本 ADR 替代法律判断。
8. 上线前必须完成跨地域链路验证：从日本 VPS 实测到上海 RDS 公网端点的延迟、TLS 握手、连接稳定性与断线重连；从日本 VPS 实测 OSS 上传、读取、替换、删除、备份上传与恢复下载。若延迟或稳定性不满足应用需求，应先调整部署地域或链路，而不是降低 E2E、租户隔离或备份验证门槛。
9. 生产发布以 commit SHA 为单位：CI 完成类型检查、lint、构建和 E2E；产物按固定版本上传到 VPS；VPS 以 systemd 或等价方式运行 Node API 与反向代理；每次发布记录 SHA、部署 run、时间和回滚版本。不得直接在生产数据库执行未经审阅的建表/迁移脚本。
10. 首次写入真实数据前必须完成：schema/索引/约束迁移演练；RDS PITR 恢复到临时实例；OSS 逻辑备份下载与干净数据库恢复；日本 VPS 到 RDS/OSS 的公网链路测试；跨租户、MCP OAuth、OSS 越权、公网端点白名单与凭证轮换测试。未通过则不进入生产。

## 理由

- 日本 VPS 可避免中国内地 Web 服务的 ICP 备案周期，并可能更接近目标用户或现有运维环境。
- 上海 RDS/OSS 由阿里云托管，数据库与对象存储不必与低规格 VPS 争抢内存和磁盘；与已经接受的“数据库只提供 PostgreSQL 能力”边界一致。
- Web/API 同源集中在一台 VPS，可复用现有会话 Cookie、Origin 校验与 OAuth redirect 设计，避免跨站 Cookie 和多 Origin 改造。
- ADR 0038 已确定图片采用服务端私有代理模型；跨地域场景仍需验证公网 Endpoint、权限和链路，不应因为已有代码而跳过真实 Bucket 验证。

## 影响与风险

- 日本 VPS 到上海 RDS/OSS 走公网，网络延迟和抖动高于同地域内网；数据库查询、图片上传和备份都会产生跨境公网流量与费用。正式采购前需实测并用账单校验，不把免费额度当作容量结论。
- RDS 公网端点扩大攻击面。开启时默认的 `0.0.0.0/0` 白名单必须立即移除；VPS IP 变化会导致数据库不可用或迫使放宽白名单，因此固定出口 IP 是上线前置条件。
- 当前代码使用 `pg.Pool`（生产 `max: 10`）。跨地域高延迟下连接池耗尽风险更高，需要在目标链路上做并发与超时测试；不预先引入缓存或队列。
- 如果日本 VPS 实际只负责静态 Web，而 API 放在另一个 Origin，现有同源 Cookie、Origin 校验、MCP OAuth 回调和前端 `/api/*` 请求都需要重新设计。这是本方案的最大范围风险。
- 数据跨境、个人信息与合规要求未在本 ADR 中定案；本 ADR 只描述技术拓扑，不构成合规结论。

## 验证清单

- [ ] 确认日本 VPS 是否同时承载 Web 与 Node API；若不是，先另立部署决策。
- [ ] VPS 具备固定公网 IPv4；SSH 与 80/443 防火墙规则收紧。
- [ ] RDS 公网端点已申请，默认 `0.0.0.0/0` 已移除，只保留 VPS IP；TLS `verify-full` 连接成功。
- [ ] 从 VPS 实测 RDS 连接延迟、重复连接、断线恢复与并发查询；记录 `/health` 状态。
- [ ] OSS Bucket 私有、阻止公共访问；VPS 上公网 Endpoint 的上传/读取/替换/删除/凭据轮换全部通过。
- [ ] 从临时库按 `004` → `005` → `006` → `007` → `008` 执行已审阅脚本并校验约束/索引/扩展。
- [ ] CI 通过 `pnpm typecheck`、`pnpm lint`、`pnpm build`、`pnpm test:e2e:locked`；生产部署记录 commit SHA 与 run ID。
- [ ] 未认证 `/mcp` 返回 401；普通 Web Cookie 不能调用 `/mcp`；跨租户访问与 OSS object key 越权失败。
- [ ] RDS PITR 与 OSS 逻辑备份分别完成恢复演练，记录 RPO/RTO 与失败处理。
- [ ] DSH 对实际部署 SHA 完成部署后回归后，才允许写入真实业务数据。

## 官方资料

- [RDS PostgreSQL 公网端点说明](https://www.alibabacloud.com/help/en/doc-detail/446166.html)
- [RDS PostgreSQL 备份与恢复](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/backup-and-restoration/)
- [OSS 地域与 Endpoint](https://help.aliyun.com/zh/oss/user-guide/regions-and-endpoints)
- [OSS V4 Authorization 签名规范](https://help.aliyun.com/en/oss/developer-reference/recommend-to-use-signature-version-4)
- [ADR 0004：开发、测试与生产环境边界](0004-development-test-and-production-environments.md)
- [ADR 0018：PostgreSQL 只提供数据库能力](0018-postgres-only-application-owned-identity.md)
