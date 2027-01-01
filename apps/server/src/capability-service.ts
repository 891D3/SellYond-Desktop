import type { Database, Queryable } from './db.js'
import { AppError, isCheckViolation } from './errors.js'
import type {
  CapabilityDefinition,
  CapabilityModule,
  CapabilityRiskLevel,
  CapabilityStatus,
  EffectiveCapabilities,
  OrganizationRole,
  RoleCapability,
  RoleCapabilityConfig,
} from './types.js'

type CatalogRow = {
  code: string
  module: CapabilityModule
  name: string
  description: string
  risk_level: CapabilityRiskLevel
  default_member_enabled: boolean
  assignable_to_member: boolean
  member_configurable: boolean
  protected_for_admin: boolean
  status: CapabilityStatus
}

type ConfigRow = {
  catalog_version: number
  config_version: number
}

type ResolvedCapabilities = {
  role: OrganizationRole
  codes: Set<string>
  catalogVersion: number
  configVersion: number
}

const DEFAULT_CATALOG_VERSION = 2

function toDefinition(row: CatalogRow): CapabilityDefinition {
  return {
    code: row.code,
    module: row.module,
    name: row.name,
    description: row.description,
    riskLevel: row.risk_level,
    defaultMemberEnabled: row.default_member_enabled,
    assignableToMember: row.assignable_to_member,
    memberConfigurable: row.member_configurable,
    protectedForAdmin: row.protected_for_admin,
    status: row.status,
  }
}

/**
 * 能力服务是组织授权的唯一解析入口。
 * 角色集合固定为 admin/member；Admin 始终拥有全部 active 能力，
 * Member 只按组织配置和目录默认值取得能力。
 */
export class CapabilityService {
  constructor(private readonly database: Database) {}

  /** 返回当前有效成员的角色；用于只读安全摘要，仍统一经过组织解析与停用检查。 */
  async requireOrganizationMember(userId: string, organizationId: string): Promise<OrganizationRole> {
    return (await this.resolve(this.database, userId, organizationId)).role
  }

  /** 新组织在同一事务内初始化配置头和目录快照。 */
  async initialize(client: Queryable, organizationId: string) {
    await client.query(
      `insert into sellyond.organization_role_capability_configs
         (organization_id, catalog_version, config_version)
       values ($1, $2, 1)
       on conflict (organization_id) do nothing`,
      [organizationId, DEFAULT_CATALOG_VERSION],
    )
    await client.query(
      `insert into sellyond.organization_role_capabilities
         (organization_id, role, capability_code, enabled, config_version)
       select $1,
              roles.role,
              c.code,
              case when roles.role = 'admin' then true else c.default_member_enabled end,
              1
       from (values ('admin'), ('member')) as roles(role)
       join sellyond.capability_catalog c on c.status = 'active'
       on conflict (organization_id, role, capability_code) do nothing`,
      [organizationId],
    )
  }

  /** 返回当前成员在该组织实际拥有的能力，用于页面和 API 自助查询。 */
  async listEffective(userId: string, organizationId: string): Promise<EffectiveCapabilities> {
    const resolved = await this.resolve(this.database, userId, organizationId)
    return {
      role: resolved.role,
      catalogVersion: resolved.catalogVersion,
      configVersion: resolved.configVersion,
      capabilities: [...resolved.codes].sort(),
    }
  }

  /** 服务端授权检查；失败统一 403，不向调用方泄漏组织是否存在。 */
  async require(
    userId: string,
    organizationId: string,
    capabilityCode: string,
    client: Queryable = this.database,
  ): Promise<OrganizationRole> {
    const resolved = await this.resolve(client, userId, organizationId)
    if (!resolved.codes.has(capabilityCode)) throw new AppError('not_authorized', 403)
    return resolved.role
  }

  /** 仅具备角色配置能力的 Admin 可以读取完整配置。 */
  async getConfiguration(userId: string, organizationId: string): Promise<RoleCapabilityConfig> {
    await this.require(userId, organizationId, 'organization.role_configure')
    return this.database.transaction(async (client) => {
      await this.initialize(client, organizationId)
      return this.readConfiguration(client, organizationId)
    })
  }

  /**
   * 更新 Member 能力。服务端在单一事务内锁定配置头、写入变更事件并递增配置版本；
   * 只允许修改 active 且 assignable_to_member 的能力。
   */
  async updateMemberCapabilities(
    userId: string,
    organizationId: string,
    changes: { capabilityCode: string; enabled: boolean }[],
    reason: string,
  ): Promise<RoleCapabilityConfig> {
    const normalizedReason = reason.trim()
    if (normalizedReason.length < 3 || normalizedReason.length > 500) {
      throw new AppError('invalid_capability_reason', 400)
    }
    if (changes.length === 0 || changes.length > 100) {
      throw new AppError('invalid_capability_input', 400)
    }
    const uniqueCodes = new Set(changes.map((change) => change.capabilityCode))
    if (uniqueCodes.size !== changes.length) throw new AppError('invalid_capability_input', 400)

    try {
      await this.database.transaction(async (client) => {
        await this.require(userId, organizationId, 'organization.role_configure', client)
        await this.initialize(client, organizationId)

        const headerResult = await client.query<ConfigRow>(
          `select catalog_version, config_version
           from sellyond.organization_role_capability_configs
           where organization_id = $1
           for update`,
          [organizationId],
        )
        const header = headerResult.rows[0]
        if (!header) throw new AppError('not_found', 404)

        const catalogResult = await client.query<CatalogRow>(
          `select code, module, name, description, risk_level, default_member_enabled,
                  assignable_to_member, member_configurable, protected_for_admin, status
           from sellyond.capability_catalog
           where code = any($1::text[])`,
          [[...uniqueCodes]],
        )
        const catalog = new Map(catalogResult.rows.map((row) => [row.code, row]))
        for (const code of uniqueCodes) {
          const item = catalog.get(code)
          if (!item) throw new AppError('capability_not_found', 400)
          if (item.status !== 'active') throw new AppError('capability_not_configurable', 400)
          if (!item.assignable_to_member || !item.member_configurable) {
            throw new AppError('capability_not_assignable', 400)
          }
        }

        const existingResult = await client.query<{ capability_code: string; enabled: boolean }>(
          `select capability_code, enabled
           from sellyond.organization_role_capabilities
           where organization_id = $1
             and role = 'member'
             and capability_code = any($2::text[])`,
          [organizationId, [...uniqueCodes]],
        )
        const existing = new Map(existingResult.rows.map((row) => [row.capability_code, row.enabled]))

        const changed: { capabilityCode: string; before: boolean; after: boolean }[] = []
        for (const change of changes) {
          const item = catalog.get(change.capabilityCode)
          if (!item) throw new AppError('capability_not_found', 400)
          const before = existing.get(change.capabilityCode) ?? item.default_member_enabled
          if (before !== change.enabled) {
            changed.push({
              capabilityCode: change.capabilityCode,
              before,
              after: change.enabled,
            })
          }
        }
        if (changed.length === 0) return

        const nextConfigVersion = header.config_version + 1
        await client.query(
          `update sellyond.organization_role_capability_configs
           set catalog_version = $2,
               config_version = $3,
               updated_by = $4,
               updated_at = now()
           where organization_id = $1`,
          [organizationId, header.catalog_version, nextConfigVersion, userId],
        )

        for (const change of changed) {
          await client.query(
            `insert into sellyond.organization_role_capabilities
               (organization_id, role, capability_code, enabled, config_version, updated_by)
             values ($1, 'member', $2, $3, $4, $5)
             on conflict (organization_id, role, capability_code) do update set
               enabled = excluded.enabled,
               config_version = excluded.config_version,
               updated_by = excluded.updated_by,
               updated_at = now()`,
            [organizationId, change.capabilityCode, change.after, nextConfigVersion, userId],
          )
          await client.query(
            `insert into sellyond.role_capability_change_events
               (organization_id, actor_user_id, role, capability_code, before_enabled,
                after_enabled, reason, catalog_version, config_version)
             values ($1, $2, 'member', $3, $4, $5, $6, $7, $8)`,
            [
              organizationId,
              userId,
              change.capabilityCode,
              change.before,
              change.after,
              normalizedReason,
              header.catalog_version,
              nextConfigVersion,
            ],
          )
        }

        await client.query(
          `insert into sellyond.organization_audit_events
             (organization_id, actor_user_id, action, subject_type, subject_id, details)
           values ($1, $2, 'organization.role_capabilities_updated', 'organization', $1, $3)`,
          [
            organizationId,
            userId,
            {
              role: 'member',
              changed,
              reason: normalizedReason,
              config_version: nextConfigVersion,
            },
          ],
        )
      })
    } catch (error) {
      if (isCheckViolation(error)) throw new AppError('protected_capability', 409)
      throw error
    }

    return this.getConfiguration(userId, organizationId)
  }

  private async resolve(
    client: Queryable,
    userId: string,
    organizationId: string,
  ): Promise<ResolvedCapabilities> {
    const membershipResult = await client.query<{ role: OrganizationRole }>(
      `select om.role
       from sellyond.organization_members om
       join sellyond.organizations o on o.id = om.organization_id
       where om.organization_id = $1
         and om.user_id = $2
         and om.status = 'active'
         and o.status = 'active'
       limit 1`,
      [organizationId, userId],
    )
    const role = membershipResult.rows[0]?.role
    if (!role) throw new AppError('not_authorized', 403)

    const configResult = await client.query<ConfigRow>(
      `select catalog_version, config_version
       from sellyond.organization_role_capability_configs
       where organization_id = $1`,
      [organizationId],
    )
    const config = configResult.rows[0]
    const catalogVersion = config?.catalog_version ?? DEFAULT_CATALOG_VERSION
    const configVersion = config?.config_version ?? 0

    if (role === 'admin') {
      const result = await client.query<{ code: string }>(
        `select code from sellyond.capability_catalog where status = 'active'`,
      )
      return {
        role,
        codes: new Set(result.rows.map((row) => row.code)),
        catalogVersion,
        configVersion,
      }
    }

    const result = await client.query<{ code: string; enabled: boolean }>(
      `select c.code,
              coalesce(orc.enabled, c.default_member_enabled) as enabled
       from sellyond.capability_catalog c
       left join sellyond.organization_role_capabilities orc
         on orc.organization_id = $1
        and orc.role = 'member'
        and orc.capability_code = c.code
       where c.status = 'active'
         and c.assignable_to_member = true`,
      [organizationId],
    )
    return {
      role,
      codes: new Set(result.rows.filter((row) => row.enabled).map((row) => row.code)),
      catalogVersion,
      configVersion,
    }
  }

  private async readConfiguration(
    client: Queryable,
    organizationId: string,
  ): Promise<RoleCapabilityConfig> {
    const configResult = await client.query<ConfigRow>(
      `select catalog_version, config_version
       from sellyond.organization_role_capability_configs
       where organization_id = $1`,
      [organizationId],
    )
    const config = configResult.rows[0]
    if (!config) throw new AppError('not_found', 404)

    const catalogResult = await client.query<CatalogRow>(
      `select code, module, name, description, risk_level, default_member_enabled,
              assignable_to_member, member_configurable, protected_for_admin, status
       from sellyond.capability_catalog
       where status in ('active', 'planned')
       order by module, code`,
    )
    const storedResult = await client.query<{
      role: OrganizationRole
      capability_code: string
      enabled: boolean
    }>(
      `select role, capability_code, enabled
       from sellyond.organization_role_capabilities
       where organization_id = $1`,
      [organizationId],
    )
    const stored = new Map(
      storedResult.rows.map((row) => [`${row.role}:${row.capability_code}`, row.enabled]),
    )

    const capabilitiesFor = (role: OrganizationRole): RoleCapability[] => catalogResult.rows.map((row) => {
      const definition = toDefinition(row)
      if (role === 'admin') {
        return {
          ...definition,
          enabled: definition.status === 'active',
          configurable: false,
        }
      }
      const storedEnabled = stored.get(`${role}:${row.code}`)
      const enabled = definition.status === 'active'
        && definition.assignableToMember
        && (storedEnabled ?? definition.defaultMemberEnabled)
      return {
        ...definition,
        enabled,
        configurable: definition.status === 'active'
          && definition.assignableToMember
          && definition.memberConfigurable,
      }
    })

    return {
      catalogVersion: config.catalog_version,
      configVersion: config.config_version,
      roles: [
        { role: 'admin', capabilities: capabilitiesFor('admin') },
        { role: 'member', capabilities: capabilitiesFor('member') },
      ],
    }
  }
}
