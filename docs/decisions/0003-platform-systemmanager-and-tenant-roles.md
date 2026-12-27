# ADR 0003: 平台 SystemManager 与组织角色分离

- 状态：Accepted
- 日期：2026-11-20
- 关联：替代 [ADR 0002](0002-framework-roles-navigation-and-data-lifecycle.md) 中 Owner/Admin/Member 的组织角色决策及 Owner 专属操作规则；其他不冲突的框架决策继续有效。

## 背景

ADR 0002 曾确定组织级 Owner/Admin/Member，并规定 Owner 可转移组织所有权。后续确认组织停用和恢复由平台 SystemManager 操作，且 SystemManager 仅授予项目所有者本人。结合当前没有独立的组织所有权转移需求，本 ADR 移除组织级 Owner，明确平台管理与租户管理的边界。

## 决策

1. 第一版不设组织级 Owner；组织内只设 Admin 和 Member，不实现组织所有权转移。
2. 创建组织的用户成为该组织第一位 Admin。每个组织必须保持 1–3 名活跃 Admin。
3. SystemManager 是平台级最高角色，与组织成员角色体系分离，只绑定到项目所有者本人的受保护账号，不可由组织用户邀请、授予或转移。
4. 组织停用、恢复和必要的平台级组织恢复操作由 SystemManager 执行并留审计记录；组织 Admin 不能停用或恢复整个组织。
5. SystemManager 不读取或修改租户业务数据；仅可读取/修改执行组织停用和恢复必需的最小平台级组织元数据。
6. Admin 管理本组织成员、角色分配、组织资料和基础配置；Member 使用获授权的组织功能并管理自己的偏好。
7. 邀请接受、角色调整、成员停用或退出都须原子地保证组织活跃 Admin 数在 1–3 之间。
8. 有业务数据或历史引用的组织、成员关系和角色继续遵守“停用保留，不物理删除”的已接受规则。
9. 若未来出现计费、法律责任或组织资产所有权等独立需求，为这些领域单独建模，不复用 Owner 角色表达。

## 理由

- SystemManager 已负责平台层的组织停用与恢复；Owner 当前唯一专属功能“组织所有权转移”尚无对应的产品需求。
- 删除没有独立职责的 Owner，可避免权限表、邀请、成员管理和组织恢复出现两套组织管理员语义。
- Admin/Member 足以表达当前的组织内日常管理与普通使用；SystemManager 处理平台级组织生命周期。

## 影响

- 组织级权限编码不再包含 `organization:transfer`；平台停用/恢复使用独立的 SystemManager 能力。
- 普通组织界面不能显示或修改 SystemManager 身份，也不能跨组织管理组织生命周期。
- SystemManager 只能接触平台停用/恢复所需的最小组织元数据，不得读取或修改租户业务内容。
- 每个组织活跃 Admin 的数量要在服务端和数据变更事务中强制限制为 1–3 人。
- 本 ADR 接受后，Admin/Member + SystemManager 成为已批准角色模型；ADR 0002 中未冲突的菜单、UI、生命周期等决策继续有效。

## 安全与审计

- SystemManager 权限采用受保护的初始化/运维配置，不提供普通 SaaS 页面上的角色授予入口。
- 每次停用/恢复组织需二次确认并记录操作者、组织、原因、时间和结果；停用必须及时撤销组织 Web/API/MCP 访问。
- E2E 使用隔离的合成 SystemManager 测试身份，不使用真实所有者账号或真实租户数据。

## 后续

- SystemManager 无租户业务数据权限时，若组织失去所有可用 Admin，恢复 Admin 权限的流程是什么？
- 固定 Admin/Member 下的能力目录、Admin 保护与配置生效规则由 [ADR 0022](0022-configurable-organization-roles.md) 细化；本 ADR 的角色集合决策不变。
