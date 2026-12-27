# 组织角色能力目录 v2

- 状态：已冻结，包含 ADR 0022 首版规则及 ADR 0043 对 `integration.manage` 的 Admin-only 限定
- 版本：`catalog_version = 2`
- 日期：2026-11-29
- 关联：[ADR 0022](../decisions/0022-configurable-organization-roles.md)、[ADR 0043](../decisions/0043-ozon-integration-admin-only.md)、[ADR 0003](../decisions/0003-platform-systemmanager-and-tenant-roles.md)
- 范围：组织内固定 Admin/Member 的能力映射；不包含平台级 `SystemManager` 能力，也不包含个人账号自身操作

## 1. 冻结规则

1. 角色固定为 `admin`/`member`，不新增自定义角色。
2. 能力编码只使用本目录中的稳定值；展示名称可改，编码不可复用。
3. Admin 始终拥有全部 `active` 能力；标注为“受保护”的能力不能被任何入口关闭。
4. Member 的 `active`、`assignable_to_member = true` 且 `member_configurable = true` 的能力由 Admin 逐项开关；`planned`、`retired` 或仅 Admin 的能力不能开启给 Member。
5. 系统新增能力时提升 `catalog_version`。新增能力默认不授予 Member；Admin 自动获得。
6. 能力被废弃时改为 `retired`，保留历史引用和审计，不物理删除。

## 2. 风险级别

| 级别 | 含义 | 示例 |
| --- | --- | --- |
| `low` | 只读、低敏感，披露范围限于当前组织 | 查看商品、查看库存 |
| `medium` | 只读，但包含成员或经营敏感信息 | 查看成员清单、查看库存流水 |
| `high` | 写操作或高敏感读取，错误使用会影响账实或隐私 | 修改组织资料、查看审计 |
| `critical` | 授权、成员管理或不可逆业务操作 | 配置角色能力、调整成员角色、库存调整 |

## 3. 首版能力清单

### 3.1 系统框架能力（active）

| 编码 | 模块 | 名称 | 风险 | Admin | Member 默认 | Member 可授予 | Member 可配置 | Admin 受保护 | 服务端落点 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `organization.profile_view` | 组织 | 查看组织资料 | low | 是 | 是 | 是 | 否 | 否 | 组织读取接口；仍要求活跃成员关系 |
| `organization.profile_edit` | 组织 | 修改组织资料 | high | 是 | 否 | 否 | 否 | 是 | `PATCH /api/organizations/:organizationId` |
| `organization.member_view` | 成员 | 查看成员清单 | medium | 是 | 否 | 是 | 是 | 否 | `GET /api/organizations/:organizationId/members` |
| `organization.member_manage` | 成员 | 调整角色与成员状态 | critical | 是 | 否 | 否 | 否 | 是 | `PATCH /api/organizations/:organizationId/members/:memberId` |
| `organization.role_configure` | 权限 | 配置 Member 能力 | critical | 是 | 否 | 否 | 否 | 是 | 角色能力读取与更新接口 |
| `organization.audit_view` | 审计 | 查看组织审计动态 | high | 是 | 否 | 是 | 是 | 否 | `GET /api/organizations/:organizationId/activity` |
| `organization.settings_manage` | 组织 | 维护组织基础设置 | high | 是 | 否 | 否 | 否 | 是 | 预留；组织设置模块上线后接入 |

受保护能力清单（Admin 不可关闭）：

- `organization.profile_edit`
- `organization.member_manage`
- `organization.role_configure`
- `organization.settings_manage`

### 3.2 业务模块能力

`catalog.view`、`catalog.edit`、采购、库存、销售履约、财务与 `integration.manage` 编码保持冻结。Item 92 激活 `sales.view` 供只读 Ozon 订单使用；新、已有组织的 Member 默认均关闭该能力，Admin 始终拥有该 active 能力，Member 只能由 Admin 在本目录内逐组织显式授权。迁移为已有组织补齐的关闭配置不会覆盖已经存在的组织能力行。`sales.manage` 仍为 planned，Item 92 不开放履约写操作。其他仍未上线的能力继续保持 planned。

| 编码 | 模块 | 名称 | 风险 | Member 默认（上线时） |
| --- | --- | --- | --- | --- |
| `catalog.view` | 主数据 | 查看商品、供应商、Listing | low | 是 |
| `catalog.edit` | 主数据 | 维护主数据与映射 | high | 否 |
| `purchase.view` | 采购 | 查看采购单据 | low | 是 |
| `purchase.edit` | 采购 | 建单、收货、采购退货 | high | 否 |
| `inventory.view` | 库存 | 查看库存与流水 | medium | 是 |
| `inventory.adjust` | 库存 | 调整、盘点差异、报损 | critical | 否 |
| `sales.manage` | 销售 | 处理订单异常与退货 | high | 否 |
| `finance.view` | 财务 | 查看结算、费用和毛利 | high | 否 |
| `integration.manage` | 集成 | 配置渠道凭证与同步（仅 Admin） | critical | 否 |

`integration.manage` 是 Admin-only 能力：目录字段为 `assignable_to_member=false`、`member_configurable=false`、`protected_for_admin=true`、`default_member_enabled=false`。它当前仍为 `planned`，在相应功能实现并通过 E2E 前不参与授权；后续激活时仍不得授予或配置给 Member。此限定不改变目录中其他能力或既有 Member 配置。

已激活的销售只读能力：`sales.view`（Admin 始终具备；Member 在新、已有组织默认均关闭，Admin 可按组织显式授权）。`sales.manage` 仍为 planned。

## 4. MCP scope 映射

MCP 请求必须同时满足 OAuth scope 与当前组织角色能力，scope 是权限上限，不是授权结果。

| MCP scope | 映射的组织能力 | 说明 |
| --- | --- | --- |
| `system:status` | 无 | 只返回服务状态，不读取组织业务数据 |
| `inventory:read`（预留） | `inventory.view` | 库存模块上线后启用 |
| `sales:read`（预留） | `sales.view` | 销售模块上线后启用 |

首版 `/mcp` 仍只开放 `system_status`，因此不会因本目录新增业务 scope。后续增加工具时，工具定义必须声明所需能力，并在服务端解析当前组织成员关系后再调用领域服务。

## 5. 配置与审计

- 组织级配置保存 `catalog_version` 和单调递增的 `config_version`。
- 每次能力变更记录操作者、角色、能力编码、前后值、原因、配置版本和时间。
- 变更事务提交后立即生效；服务端不缓存长期权限。
- Admin 受保护能力由服务端校验和数据库触发器双重保护，直接调用 API 或手工 SQL 都不能关闭。
- Member 能力只允许在 `active` 目录项中开关；`planned` 和 `retired` 项一律拒绝。

## 6. 待后续版本处理

- 其他进销存模块上线时，将对应 `planned` 能力改为 `active`，并补充模块级 E2E。
- 如新增“查看成本”“导出数据”“审批采购单”等能力，必须提升目录版本并说明默认策略。
- 邀请成员、成员主动离开、能力变更通知等流程仍按权限与成员生命周期提案另行实现。
