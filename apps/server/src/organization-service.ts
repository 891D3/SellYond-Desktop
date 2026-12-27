import type { Database, Queryable } from './db.js'
import { CapabilityService } from './capability-service.js'
import { AppError, isCheckViolation } from './errors.js'
import type {
  ActivityEvent,
  Membership,
  Organization,
  OrganizationWithRole,
  Profile,
} from './types.js'

type MembershipWithProfile = Membership & {
  profile: Profile | null
}

const workbenchSetupStepIds = ['organization', 'business', 'members', 'roles'] as const
type WorkbenchSetupStepId = typeof workbenchSetupStepIds[number]
type WorkbenchSetupState = { completed: boolean; completedSteps: WorkbenchSetupStepId[]; visitedSteps: WorkbenchSetupStepId[] }

function isoString(value: unknown) {
  return value instanceof Date ? value.toISOString() : String(value)
}

/**
 * 组织服务承担租户边界与角色规则。
 * 路由层只处理输入格式，MCP 后续也调用同一服务，避免出现另一套授权逻辑。
 */
export class OrganizationService {
  constructor(
    private readonly database: Database,
    private readonly capabilities = new CapabilityService(database),
  ) {}

  /** 查询当前用户可见的活动组织，并附带该用户在该组织的角色。 */
  async list(userId: string): Promise<OrganizationWithRole[]> {
    const result = await this.database.query<Organization & { role: 'admin' | 'member'; membership_id: string }>(
      `select o.id, o.name, o.website, o.description, o.status, o.created_by,
              om.role, om.id as membership_id
       from sellyond.organization_members om
       join sellyond.organizations o on o.id = om.organization_id
       where om.user_id = $1
         and om.status = 'active'
         and o.status = 'active'
       order by om.joined_at asc`,
      [userId],
    )
    return Promise.all(result.rows.map(async (row) => ({
      id: row.id,
      name: row.name,
      website: row.website,
      description: row.description,
      status: row.status,
      created_by: row.created_by,
      role: row.role,
      membershipId: row.membership_id,
      capabilities: (await this.capabilities.listEffective(userId, row.id)).capabilities,
    })))
  }

  /** 创建组织、首位 Admin、默认设置和审计记录必须原子完成。 */
  async create(userId: string, input: {
    name: string
    website: string | null
    description: string | null
  }): Promise<Organization> {
    return this.database.transaction(async (client) => {
      const organizationResult = await client.query<Organization>(
        `insert into sellyond.organizations (name, website, description, created_by)
         values ($1, $2, $3, $4)
         returning id, name, website, description, status, created_by`,
        // created_by 必须与 SQL 的第四个占位符一一对应；遗漏会导致驱动拒绝执行整条语句。
        [input.name.trim(), input.website, input.description, userId],
      )
      const organization = organizationResult.rows[0]
      if (!organization) throw new AppError('organization_create_failed', 400)

      await client.query(
        `insert into sellyond.organization_members (organization_id, user_id, role, status)
         values ($1, $2, 'admin', 'active')`,
        [organization.id, userId],
      )
      await client.query(
        `insert into sellyond.organization_settings (organization_id)
         values ($1)`,
        [organization.id],
      )
      await this.capabilities.initialize(client, organization.id)
      await this.audit(client, organization.id, userId, 'organization.created', 'organization', organization.id, {})
      return organization
    }).catch((error: unknown) => {
      if (isCheckViolation(error)) throw new AppError('organization_admin_limit', 409)
      throw error
    })
  }

  /** 获取单个组织；非成员和其他租户统一返回 404，避免泄漏资源存在性。 */
  async get(userId: string, organizationId: string): Promise<Organization> {
    const result = await this.database.query<Organization>(
      `select o.id, o.name, o.website, o.description, o.status, o.created_by
       from sellyond.organizations o
       join sellyond.organization_members om
         on om.organization_id = o.id
        and om.user_id = $2
        and om.status = 'active'
       where o.id = $1 and o.status = 'active'
       limit 1`,
      [organizationId, userId],
    )
    const organization = result.rows[0]
    if (!organization) throw new AppError('not_found', 404)
    return organization
  }

  /** 工作台引导状态属于组织配置；只有具备组织资料管理能力的 Admin 可以读取。 */
  async getWorkbenchSetup(userId: string, organizationId: string): Promise<WorkbenchSetupState> {
    await this.capabilities.require(userId, organizationId, 'organization.profile_edit')
    const result = await this.database.query<{ preferences: Record<string, unknown> }>(
      `select preferences from sellyond.organization_settings where organization_id = $1`,
      [organizationId],
    )
    const preferences = result.rows[0]?.preferences ?? {}
    const saved = preferences.workbenchSetup
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      return { completed: false, completedSteps: [], visitedSteps: [] }
    }
    const state = saved as Record<string, unknown>
    const visitedSteps = Array.isArray(state.visitedSteps)
      ? state.visitedSteps.filter((step): step is WorkbenchSetupStepId => workbenchSetupStepIds.includes(step as WorkbenchSetupStepId))
      : []
    const completedSteps = Array.isArray(state.completedSteps)
      ? state.completedSteps.filter((step): step is WorkbenchSetupStepId => workbenchSetupStepIds.includes(step as WorkbenchSetupStepId))
      : []
    return {
      completed: state.completed === true || workbenchSetupStepIds.every((step) => completedSteps.includes(step)),
      completedSteps,
      visitedSteps,
    }
  }

  /** 将 Admin 的四项初始化进度写进组织设置，并在四项全部完成后持久化完成状态。 */
  async visitWorkbenchSetupStep(userId: string, organizationId: string, stepId: WorkbenchSetupStepId): Promise<WorkbenchSetupState> {
    return this.database.transaction(async (client) => {
      await this.capabilities.require(userId, organizationId, 'organization.profile_edit', client)
      // 先确保设置行存在，再通过行锁串行化不同 Admin 的并发步骤更新，避免空行首次创建时互相覆盖。
      await client.query(
        `insert into sellyond.organization_settings (organization_id, preferences)
         values ($1, '{}'::jsonb)
         on conflict (organization_id) do nothing`,
        [organizationId],
      )
      const result = await client.query<{ preferences: Record<string, unknown> }>(
        `select preferences from sellyond.organization_settings where organization_id = $1 for update`,
        [organizationId],
      )
      const preferences = result.rows[0]?.preferences ?? {}
      const previous = preferences.workbenchSetup
      const previousState = previous && typeof previous === 'object' && !Array.isArray(previous)
        ? previous as Record<string, unknown>
        : {}
      const previousVisitedSteps = Array.isArray(previousState.visitedSteps)
        ? previousState.visitedSteps.filter((step): step is WorkbenchSetupStepId => workbenchSetupStepIds.includes(step as WorkbenchSetupStepId))
        : []
      const priorCompletedSteps = Array.isArray(previousState.completedSteps)
        ? previousState.completedSteps.filter((step): step is WorkbenchSetupStepId => workbenchSetupStepIds.includes(step as WorkbenchSetupStepId))
        : []
      const completedSteps = [...new Set<WorkbenchSetupStepId>([...priorCompletedSteps, stepId])]
      const visitedSteps = [...new Set<WorkbenchSetupStepId>([...previousVisitedSteps, stepId])]
      const state: WorkbenchSetupState = {
        completed: previousState.completed === true || workbenchSetupStepIds.every((step) => completedSteps.includes(step)),
        completedSteps,
        visitedSteps,
      }
      const nextPreferences = { ...preferences, workbenchSetup: state }
      await client.query(
        `insert into sellyond.organization_settings (organization_id, preferences)
         values ($1, $2::jsonb)
         on conflict (organization_id) do update
           set preferences = excluded.preferences, updated_at = now()`,
        [organizationId, JSON.stringify(nextPreferences)],
      )
      await this.audit(client, organizationId, userId, 'organization.workbench_setup_updated', 'organization_settings', organizationId, { step_id: stepId })
      return state
    })
  }

  /** 只有活动 Admin 可以修改组织资料，写入与审计在同一事务内。 */
  async update(userId: string, organizationId: string, patch: {
    name?: string
    website?: string | null
    description?: string | null
  }): Promise<Organization> {
    return this.database.transaction(async (client) => {
      await this.capabilities.require(userId, organizationId, 'organization.profile_edit', client)

      const assignments: string[] = []
      const values: unknown[] = [organizationId]
      const changedFields: string[] = []
      if (patch.name !== undefined) {
        values.push(patch.name.trim())
        assignments.push(`name = $${values.length}`)
        changedFields.push('name')
      }
      if (patch.website !== undefined) {
        values.push(patch.website)
        assignments.push(`website = $${values.length}`)
        changedFields.push('website')
      }
      if (patch.description !== undefined) {
        values.push(patch.description)
        assignments.push(`description = $${values.length}`)
        changedFields.push('description')
      }
      if (assignments.length === 0) throw new AppError('empty_update', 400)

      const result = await client.query<Organization>(
        `update sellyond.organizations
         set ${assignments.join(', ')}, updated_at = now()
         where id = $1 and status = 'active'
         returning id, name, website, description, status, created_by`,
        values,
      )
      const organization = result.rows[0]
      if (!organization) throw new AppError('not_found', 404)
      await this.audit(
        client,
        organizationId,
        userId,
        'organization.profile_updated',
        'organization',
        organizationId,
        { changed_fields: changedFields },
      )
      return organization
    })
  }

  /** 需要 organization.member_view；Admin 默认拥有，Member 可由 Admin 授权。 */
  async listMembers(userId: string, organizationId: string): Promise<MembershipWithProfile[]> {
    await this.capabilities.require(userId, organizationId, 'organization.member_view')
    const result = await this.database.query<Membership & {
      profile_email: string
      profile_display_name: string
    }>(
      `select om.id, om.organization_id, om.user_id, om.role, om.status, om.joined_at,
              u.email as profile_email, u.display_name as profile_display_name
       from sellyond.organization_members om
       join sellyond.users u on u.id = om.user_id
       where om.organization_id = $1
       order by om.joined_at asc`,
      [organizationId],
    )
    return result.rows.map((row) => ({
      id: row.id,
      organization_id: row.organization_id,
      user_id: row.user_id,
      role: row.role,
      status: row.status,
      joined_at: isoString(row.joined_at),
      profile: {
        user_id: row.user_id,
        email: row.profile_email,
        display_name: row.profile_display_name,
      },
    }))
  }

  /** 读取最近审计事件；需要 organization.audit_view。 */
  async activity(userId: string, organizationId: string): Promise<ActivityEvent[]> {
    await this.capabilities.require(userId, organizationId, 'organization.audit_view')
    const result = await this.database.query<ActivityEvent>(
      `select id, action, subject_type, created_at::text
       from sellyond.organization_audit_events
       where organization_id = $1
       order by created_at desc
       limit 8`,
      [organizationId],
    )
    return result.rows.map((row) => ({ ...row, created_at: isoString(row.created_at) }))
  }

  /**
   * 调整成员角色或状态。数据库触发器负责并发下的 1–3 名 Admin 约束，
   * 应用事务同时记录旧值、新值和操作者。
   */
  async updateMember(userId: string, organizationId: string, memberId: string, patch: {
    role?: 'admin' | 'member'
    status?: 'active' | 'inactive'
  }): Promise<Membership> {
    try {
      return await this.database.transaction(async (client) => {
        await this.capabilities.require(userId, organizationId, 'organization.member_manage', client)
        const currentResult = await client.query<Membership>(
          `select id, organization_id, user_id, role, status, joined_at
           from sellyond.organization_members
           where id = $1 and organization_id = $2
           for update`,
          [memberId, organizationId],
        )
        const current = currentResult.rows[0]
        if (!current) throw new AppError('not_found', 404)

        const result = await client.query<Membership>(
          `update sellyond.organization_members
           set role = $3, status = $4, updated_at = now()
           where id = $1 and organization_id = $2
           returning id, organization_id, user_id, role, status, joined_at`,
          [memberId, organizationId, patch.role ?? current.role, patch.status ?? current.status],
        )
        const membership = result.rows[0]
        if (!membership) throw new AppError('not_found', 404)
        await this.audit(
          client,
          organizationId,
          userId,
          'member.updated',
          'organization_member',
          memberId,
          {
            old_role: current.role,
            new_role: membership.role,
            old_status: current.status,
            new_status: membership.status,
          },
        )
        return { ...membership, joined_at: isoString(membership.joined_at) }
      })
    } catch (error) {
      if (isCheckViolation(error)) throw new AppError('organization_admin_limit', 409)
      throw error
    }
  }

  /** 统一插入组织审计记录，details 中只保存协作所需的非敏感元数据。 */
  private async audit(
    client: Queryable,
    organizationId: string,
    actorUserId: string,
    action: string,
    subjectType: string,
    subjectId: string,
    details: Record<string, unknown>,
  ) {
    await client.query(
      `insert into sellyond.organization_audit_events
         (organization_id, actor_user_id, action, subject_type, subject_id, details)
       values ($1, $2, $3, $4, $5, $6)`,
      [organizationId, actorUserId, action, subjectType, subjectId, details],
    )
  }
}
