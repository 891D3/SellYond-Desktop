# 权限与成员生命周期提案 v0.2

- 状态：角色分层、数据隔离、Admin 数量、固定角色与 Member 能力映射已接受；成员邀请/离开流程仍为 Proposed
- 依据：[ADR 0001](../decisions/0001-tenant-model-and-primary-language.md)、[ADR 0002](../decisions/0002-framework-roles-navigation-and-data-lifecycle.md)、[ADR 0003](../decisions/0003-platform-systemmanager-and-tenant-roles.md)、[ADR 0022](../decisions/0022-configurable-organization-roles.md)、[能力目录 v1](role-capability-catalog-v0.1.md)
- 范围：SystemManager 平台角色、组织 Admin/Member、组织停用恢复、邀请、成员状态及 E2E 场景

第一版不设组织级 Owner，采用平台级 SystemManager 和组织级 Admin/Member。SystemManager 数据隔离、每组织 1–3 名 Admin、固定角色和 Member 能力映射已由 ADR 0003/0022 确认；成员邀请/离开等生命周期流程仍为提案。

## 1. 角色分层

### SystemManager（平台级）

- SystemManager 是最高平台角色，不属于组织成员角色，不因某用户是某组织 Admin 而自动获得。
- 只授予项目所有者本人，由受保护的初始化/运维配置绑定账号；普通 UI、邀请、Agent 和组织 Admin 均不能授予或转移此角色。
- 负责全局组织停用、恢复和必要的平台级恢复操作。
- SystemManager 不读取或修改租户业务数据；仅访问完成组织停用/恢复所需的最小平台组织元数据。

### 组织级角色

| 能力 | Admin | Member | 说明 |
| --- | --- | --- | --- |
| 查看本组织基本资料 | 是 | 是 | 必须具有当前组织的活跃成员关系 |
| 修改组织资料/基础配置 | 是 | 否 | 不含系统级设置 |
| 查看成员列表 | 是 | 可配置 | 需要 `organization.member_view`，默认不对 Member 开放 |
| 邀请成员 | 是 | 否 | 可分配 Admin 或 Member；活跃 Admin 最多 3 名 |
| 调整普通成员角色 | 是 | 否 | 具体是否允许 Admin 相互提升/降级待确认 |
| 停用普通成员关系 | 是 | 否 | 每个组织必须保留 1–3 名活跃 Admin |
| 查看角色说明 | 是 | 是 | 只读；Member 能力由 Admin 配置 |
| 配置 Member 能力 | 是 | 否 | 仅 Admin；`organization.role_configure` 受保护 |
| 管理自己的个人资料/偏好 | 本人 | 本人 | 只能修改本人数据 |
| 停用/恢复组织 | 否 | 否 | 仅 SystemManager 可做 |

建议使用服务端权限编码：

- 组织能力：`organization.profile_view`、`organization.profile_edit`、`organization.settings_manage`
- 成员能力：`organization.member_view`、`organization.member_manage`
- 角色能力：`organization.role_configure`
- 审计能力：`organization.audit_view`
- 个人账号：`personal_profile:read`、`personal_profile:update`、`personal_config:read`、`personal_config:update`
- 平台角色：SystemManager 的 `platform_org:suspend`、`platform_org:reactivate`，不得映射到组织角色菜单。

首版组织能力编码以[能力目录 v1](role-capability-catalog-v0.1.md)为准；个人账号能力和平台级能力不进入组织角色映射。组织停用并不通过 `organization:delete` 表达；组织停用和恢复需要单独的平台级能力。所有 Web/API/MCP 服务端均需验证授权，菜单隐藏不构成安全边界。

## 2. 组织生命周期

组织状态建议为 `active` / `suspended`：

1. SystemManager 发起停用，必须选择/填写原因并二次确认。
2. 服务端阻止组织新会话、Web/API/MCP 访问和写入；撤销或失效化该组织下的 Agent 授权及缓存。
3. 组织、成员关系和业务记录不物理删除；现有业务数据保留原组织归属。
4. 恢复由 SystemManager 单独发起并审计；恢复后重新校验成员与 Agent 凭证状态，不复用已撤销凭证。
5. SystemManager 无可用会话时的紧急恢复渠道、复核要求和通知机制待实现前确定。

SystemManager E2E 必须使用测试环境内的合成平台管理员身份，禁止使用真实 SystemManager 账号或真实租户数据。

## 3. 成员邀请与状态

建议将邀请与成员关系分开建模：

- 邀请状态：`pending`、`accepted`、`revoked`、`expired`。
- 成员关系状态：`active`、`inactive`。待接受邀请不获得组织访问。
- 创建组织的用户成为第一位 Admin。用户已确认每个组织必须保持 1–3 名活跃 Admin。

邀请流程提案：

1. Admin 在成员页填写邮箱并选择角色，默认 Member。
2. 服务端规范化邮箱、检查组织和邀请权限，生成不可预测的一次性 token，仅保存安全摘要。
3. 邀请者登录/注册后需完成邮箱匹配；接受前不能访问组织数据。
4. 接受时原子化创建或激活成员关系、分配角色并把邀请标记为 accepted；分配 Admin 时必须检查并锁定组织活跃 Admin 数，不能超过 3；重复接受保持幂等。
5. 重发邀请先撤销旧 token；已撤销/过期邀请不能使用。已是活跃成员时明确提示，不创建重复关系。

若 Admin 名额已满，接受 Admin 邀请时不得激活成员关系；提示邀请人调整现有 Admin 或以 Member 角色重新邀请。服务端在接受事务中重新检查人数，不能只依赖界面预检。

邀请有效期建议 7 天，尚待确认。邀请重复、邮箱不匹配、邀请人权限撤销、组织暂停和接受请求重试都需明确错误状态。

## 4. 成员角色调整、停用与离开

- Admin 可把成员设为 Admin 或 Member；活跃 Admin 数量必须保持在 1–3 之间，具体是否允许 Admin 相互提升/降级待确认。
- 更改角色前展示成员、旧角色、新角色与影响；事务内完成变更和审计。立即使相关会话及 Agent 权限缓存失效或重新校验。
- Admin 可停用普通成员关系；停用后立即拒绝该成员对该组织的 Web/API/MCP 访问。停用 Admin 前必须保证仍至少有一名活跃 Admin。
- 停用成员只改变成员关系状态，不删除账号、业务数据、历史操作人身份或审计记录。
- 恢复成员走重新邀请/接受流程，并显式选择角色；不得因旧角色自动恢复权限。
- 是否允许成员主动离开组织待确认。建议允许 Member 离开；若组织只剩一名 Admin，应先由另一名成员成为 Admin 后再离开/停用。
- 对已有业务数据引用的成员关系不得物理删除或级联删除。

## 5. 角色记录

- 首版仅有系统内置 Admin 和 Member，不提供自定义角色、物理删除或停用内置角色。
- Admin 可在[能力目录 v1](role-capability-catalog-v0.1.md)范围内配置 Member 能力；Admin 的核心管理能力不可撤销，角色配置权限不能委派给 Member。
- 能力变更在事务提交后立即生效，并记录操作者、前后值、原因和配置版本；MCP 请求同时受 OAuth scope 与当前能力约束。
- 历史业务/审计记录中的成员和当时角色归属必须可追溯，不随当前角色变更或能力配置重写。

## 6. 最低 E2E 场景

按 `AGENTS.md` 质量门槛，首批实现至少覆盖：

1. 新组织创建者成为 Admin；Admin 邀请用户、用户接受后获得指定组织访问。
2. 未接受、撤销、过期、邮箱不匹配邀请不能创建活跃成员关系；重复接受不产生重复关系。
3. 非成员、其他组织成员和已停用成员通过深链接/API/MCP 访问被拒绝，且不泄漏资源是否存在。
4. 成员角色改变后授权即时更新；旧会话或 Agent 授权不能继续保留旧权限；审计记录正确。
5. 成员停用后组织访问被拒绝；原业务记录及操作者归属仍可查。
6. 最后一名 Admin 不能因离开、降级或停用导致组织失去管理入口；活跃 Admin 增至 4 人也必须失败。SystemManager 不得直接修改成员权限来恢复管理权。
7. 只有 SystemManager 可以停用/恢复组织；Admin/Member 不能通过 UI、API 或 MCP 执行该操作。
8. SystemManager 不能读取或修改任何租户业务数据；平台管理入口只暴露停用/恢复所需的组织元数据。
9. 组织停用后 Web/API/MCP 均拒绝组织访问；恢复后按策略重新启用有效成员访问，旧凭证状态正确。
10. SystemManager 操作有确认和审计；组织 Admin 身份不能升级为 SystemManager。
11. 并发邀请/角色提升不能绕过 3 名 Admin 上限；并发停用/退出不能导致活跃 Admin 少于 1 名。

## 7. 待确认

1. Admin 是否可以邀请/提升另一个 Admin？提案建议可以，但须遵守 1–3 人上限。
2. Member 是否可主动离开组织？
3. 邀请有效期是否为 7 天？
4. 若组织所有 Admin 都暂时无法登录，采用什么账号恢复流程？SystemManager 不修改成员权限。

### 建议回复（待用户确认）

1. 允许 Admin 邀请或调整其他成员为 Admin；每次变更都在事务中检查 1–3 人边界，并要求二次确认角色提升/降级。
2. 允许 Member 主动离开；Admin 也可离开，但离开/停用/降级后仍须至少保留一名活跃 Admin。唯一 Admin 不能退出，需先由另一名成员成为 Admin。
3. 邀请有效期设为 7 天；仅保存 token 摘要，重发时撤销旧 token；接受操作幂等，且必须重新验证邮箱匹配、组织状态和 Admin 名额。
4. 首版依赖身份供应商的账号恢复来恢复同一 Admin 账号；SystemManager 不直接新增成员、不变更角色、不接触租户业务数据。若所有 Admin 账号永久失去访问能力，平台支持无法越权恢复成员关系。正式面向外部用户前，需要另行决策一个可验证、可审计且不让 SystemManager 任意改写租户权限的恢复协议。
