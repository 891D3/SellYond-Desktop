# ADR 0038：商品图片使用阿里云 OSS 标准本地冗余存储

- 状态：Accepted for the object-storage integration choice; Cloudflare Worker deployment notes are superseded by [ADR 0054](0054-local-node-postgres-only-runtime.md), production deployment remains undecided
- 日期：2026-11-26
- 当前开发/测试运行时仅有本机 Node.js API；本文提及的 Worker/WebCrypto 适配路径已退出运行范围。该 ADR 不确认生产地域、Bucket、网络或凭证注入方案；须待正式环境决策后另行制定。
- 关联：[ADR 0004](0004-development-test-and-production-environments.md)、[ADR 0010](0010-initial-application-stack.md)、[ADR 0018](0018-postgres-only-application-owned-identity.md)、[ADR 0037](0037-production-topology-japan-web-shanghai-data.md)

## 背景

商品主图与详情图需要持久保存。数据库仅保存受控媒体元数据和对象键，不保存图片二进制；开发与测试界面必须能上传、预览、查看和移除商品图片。用户选择了阿里云 OSS 标准存储、本地冗余，并使用其当前可用的免费资源。

## 选择

商品图片写入用户选择地域的阿里云 OSS 标准、本地冗余 Bucket。Bucket 保持私有；API 通过服务端 AccessKey 与 OSS V4 签名访问对象。前端先将图片提交给 SellYond API，API 校验会话、组织能力、商品归属、文件头和大小后再写 OSS。图片读取也通过 API 做租户授权，再以流式响应转发，不公开 Bucket 地址、对象键或凭据。

PostgreSQL 的 `sellyond.product_media` 保存组织、商品、对象键、MIME 类型、顺序、主图标记和操作者信息。现有表已经支持对象键，本次不增加数据库迁移。

## 考虑过的选项

1. 阿里云 OSS 标准本地冗余：符合用户已选规格，服务端 API 可通过私有 Bucket 保存图片，并由现有对象键字段承载引用。
2. 阿里云 OSS 标准同城冗余：提供更高可用性，但超出当前已选需求。
3. Supabase Storage 或公开 Bucket：不符合 Supabase 仅作 PostgreSQL、图片需受应用权限控制的既有边界。

## 影响与代价

- AccessKey 仅存为运行时密钥，不写入代码、日志或数据库。生产环境应使用最小权限 RAM 用户，权限限制到该 Bucket 的 `organizations/*` 对象前缀。
- Browser 不直连 OSS，因此不需要开放 Bucket 公共读取或跨域上传；API 承担图片流量和授权检查。
- 当前功能接受 JPEG、PNG、WebP、GIF，单张上限 10 MiB，每商品最多 7 张。OSS 的存储、请求及公网下行是否处于账户免费额度内由阿里云账户的资源包与账单决定，超额费用需在云侧监控。
- 为避免引入未批准的 SDK 依赖，Worker 与 Node API 通过 Web Crypto 执行 V4 签名；官方建议优先使用 OSS SDK，因此上线前必须用本项目目标地域的真实 Bucket 验证上传、读取、替换、删除与凭据轮换。
- 数据清理时先更新媒体元数据，再清理 OSS 对象；云端删除失败会保留不含凭据或对象键的分类日志，可能产生孤儿对象，需要后续按前缀执行受控核对。

## 安全与迁移

- 每次图片操作先验证应用会话与服务端组织能力，客户端传入的组织 ID 仅用于定位并会再次检查成员关系。
- 图片使用不缓存的 API URL，不返回 OSS 对象键；OSS Bucket 不设置公共读写 ACL。
- 当前与历史数据继续由 `product_media.source_url`（兼容旧 HTTPS 引用）或 `object_key` 表示；不改写已有来源链接。
- 当前 OSS 配置缺失时不影响应用启动，上传与私有对象读取明确返回未配置状态。

## 官方资料

- [OSS V4 Authorization 签名规范](https://help.aliyun.com/en/oss/developer-reference/recommend-to-use-signature-version-4)
- [OSS 地域与 Endpoint](https://help.aliyun.com/zh/oss/user-guide/regions-and-endpoints)
