# ADR 0051：LAN 开发访问的同源校验

- 状态：Accepted
- 日期：2026-12-06
- 相关决策：[ADR 0018：应用自有身份与授权边界](./0018-postgres-only-application-owned-identity.md)、[ADR 0044：本地 PostgreSQL 开发与测试](./0044-local-postgres-development-and-test.md)

## 背景与问题

200 的开发 Web 通过 Vite 绑定 `0.0.0.0`，供同一 LAN 的浏览器访问。浏览器会以 `http://<服务器 LAN 地址>:5173` 作为 POST 请求的 Origin；API 只监听 loopback 并由 Vite 代理，但原有开发 Origin 白名单仅包括 localhost，导致 LAN 注册和登录请求被 CSRF 校验拒绝。

## 决策

- 非开发环境配置固定 `APP_ORIGIN` 时，Origin 只接受与该配置完全相同的值。
- 开发环境的 Vite API 代理会转发客户端 Host；在原有 localhost 允许列表之外，只接受与该转发 Host 完全匹配的规范化 HTTP Origin。
- 动态 Host 匹配只在 `development` 环境启用；API 继续只监听 loopback，外部浏览器只能通过本地 Web 代理到达 API。

## 考虑过的选项

- 要求开发者只能使用 localhost：无法从其他 LAN 设备访问 200 上的开发界面。
- 接受任意局域网或任意 HTTP Origin：会削弱 Cookie 会话的 CSRF 防护。
- 放宽生产 Origin 校验：没有必要，生产继续依赖固定 `APP_ORIGIN` 精确匹配。

## 影响与代价

- LAN 客户端可以使用 200 提供的开发 Web 完成注册和登录。
- 动态开发 Origin 依赖 Vite 代理写入转发 Host；若代理拓扑变化，应重新验证该边界。

## 安全和迁移影响

- 不改变会话 Cookie、认证、数据库或租户授权。
- 不新增生产来源；生产仍必须精确匹配固定 Origin。
