# ADR 0043：Ozon 店铺配置仅限组织 Admin

- 状态：Accepted
- 日期：2026-11-29
- 关联：[ADR 0003](0003-platform-systemmanager-and-tenant-roles.md)、[ADR 0022](0022-configurable-organization-roles.md)、[组织角色能力目录 v2](../system-framework/role-capability-catalog-v0.1.md)、[Ozon 店铺配置开发交接 v0.1](../system-framework/ozon-store-config-dev-handoff-v0.1.md)

## 背景与问题

项目所有者已明确：Ozon 店铺连接配置、验证和凭证替换只能由组织 Admin 执行；活跃 Member 可以查看店铺安全摘要，但不能创建、验证、修改账户或读取凭证明文。

Accepted ADR 0022 规定 Member 业务能力可以在受控目录内由 Admin 配置。冻结目录中的 `integration.manage` 当前为 `planned`，注释为上线后允许授予 Member 并由 Admin 配置。若直接把该能力激活，通用授权规则可能允许组织 Admin 授予 Member，与本功能的 Admin-only 要求冲突。

## 决策

1. 对 Ozon 店铺连接和凭证管理，保持组织 Admin-only：服务端只允许活跃 Admin 新增店铺、验证或替换凭证；Member 的直接写请求必须拒绝。Member 可读取经租户授权的非敏感店铺摘要。
2. `integration.manage` 在能力目录中保持 Admin-only：Member 不得获得、配置或被授予该能力。Admin 仍可执行该能力覆盖的渠道配置操作。
3. 此为针对 `integration.manage` 的窄范围例外，不改变 ADR 0022 对其他现有或未来业务能力的 Member 配置规则，不改变 Admin/Member 固定角色、SystemManager 边界、能力目录其余默认值或组织成员当前有效权限。
4. 能力目录 v2 将 `integration.manage` 标记为不可授予 Member、不可由 Admin 配置 Member 值，并将其 Admin 策略设为受保护。服务端能力解析和每个渠道凭证写 API 必须共同 enforce；前端隐藏控件不能代替后端授权。
5. 配套迁移只允许修改 `integration.manage` 目录项及与该编码直接关联的组织映射；不得重置或覆盖其他 Member capability rows。若发现该能力已有 Member grant，迁移须定向撤销该 grant 并写审计，其他能力行保持原值。迁移 SQL 作为可审阅手工脚本，由所有者审阅并手工执行。
6. 本 ADR 已接受 Admin-only 权限边界。Ozon 功能可在其他实现前置项满足后继续开发；目录迁移由手工 SQL 提供并须经所有者审阅、执行，相关服务端授权仍须实现并通过 E2E。

## 与既有决策的关系

- 本 ADR 补充并在 `integration.manage` 范围内细化 ADR 0022 的“Member 业务能力可配置”规则；不废止或普遍修改 ADR 0022。
- 本 ADR 不修改组织角色集合、角色分配流程、既有其他业务 capability 的能力映射，也不把配置权限扩展给 Member。
- 目录更新和迁移须严格限于 `integration.manage` 及其必要的组织配置映射，不得重建或覆盖其他能力配置；迁移仍需由所有者审阅并手工执行。

## 安全与影响

- Member 即使直接调用 API、重放旧请求或修改客户端组织/账户标识，也必须由服务端成员状态、角色、能力和组织归属共同校验并拒绝未授权写入。
- 对 Member 的读取仅返回安全摘要，不返回凭证明文、密文、nonce、密钥版本或凭证片段。
- 能力目录迁移应保留历史事件和组织中其他业务能力的当前配置；不得通过全量重建 Member permissions 扩大或收回无关权限。

## 验证要求

- Active Admin 能新增/验证/替换 Ozon 店铺凭证；Active Member 对所有对应写 API 均收到 403，并可读取仅含安全摘要的列表/详情。
- 通过直接 API 请求验证 Member 无法自授 `integration.manage`；能力设置页面不显示可授予该能力的 Member 开关。
- 两个合成组织之间的读取和写入均隔离。
- 目录升级和迁移前后对比其他 Member capability 映射，确认除 `integration.manage` 外无配置变化；定向撤销若有历史该能力授权时写入审计。
- 提权、撤权和旧会话复用路径均按 ADR 0022 的即时服务端授权规则验证。
