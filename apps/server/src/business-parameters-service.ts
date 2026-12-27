import type { Database, Queryable } from './db.js'
import { AppError } from './errors.js'
import { CapabilityService } from './capability-service.js'

/** 当前组织编码规则的数据库行；首次读取时尚未创建配置记录。 */
type CodeRuleRow = {
  product_prefix: string
  supplier_prefix: string
  version: number
  updated_at: Date | string
}

export type MasterDataCodePrefixes = { product: string; supplier: string }

/**
 * 返回组织已保存前缀；尚未保存时使用产品确认的 PD/SP 默认值。
 * 商品、供应商编码生成和设置页面共用此函数，避免客户端值成为编码权威。
 */
export async function readMasterDataCodePrefixes(client: Queryable, organizationId: string): Promise<MasterDataCodePrefixes> {
  const result = await client.query<CodeRuleRow>(
    `select product_prefix, supplier_prefix, version, updated_at
     from sellyond.organization_master_data_code_rules
     where organization_id = $1`,
    [organizationId],
  )
  const row = result.rows[0]
  return { product: row?.product_prefix ?? 'PD', supplier: row?.supplier_prefix ?? 'SP' }
}

/** 组织设置页面及写接口统一复用服务端能力目录授权。 */
export class BusinessParametersService {
  constructor(private readonly database: Database, private readonly capabilities: CapabilityService) {}

  /** 活跃组织成员可读取当前规则；路径中的组织 ID 仍需在服务端验证成员关系。 */
  async getCodeRules(userId: string, organizationId: string) {
    await this.requireActiveMember(userId, organizationId)
    const [result, dateResult, editable] = await Promise.all([
      this.database.query<CodeRuleRow>(
        `select product_prefix, supplier_prefix, version, updated_at
         from sellyond.organization_master_data_code_rules
         where organization_id = $1`,
        [organizationId],
      ),
      this.database.query<{ year_month: string; year: string }>(
        `select to_char(now(), 'YYYYMM') as year_month, to_char(now(), 'YYYY') as year`,
      ),
      this.hasEditCapability(userId, organizationId),
    ])
    const row = result.rows[0]
    return {
      productPrefix: row?.product_prefix ?? 'PD',
      supplierPrefix: row?.supplier_prefix ?? 'SP',
      version: row?.version ?? 0,
      updatedAt: row?.updated_at ?? null,
      editable,
      yearMonth: dateResult.rows[0]?.year_month ?? '',
      year: dateResult.rows[0]?.year ?? '',
    }
  }

  /** 乐观版本检查、历史快照和审计事件在同一事务内提交。 */
  async updateCodeRules(userId: string, organizationId: string, input: { productPrefix: string; supplierPrefix: string; version: number }) {
    await this.capabilities.require(userId, organizationId, 'organization.settings_manage')
    return this.database.transaction(async (client) => {
      await this.capabilities.require(userId, organizationId, 'organization.settings_manage', client)
      const currentResult = await client.query<CodeRuleRow>(
        `select product_prefix, supplier_prefix, version, updated_at
         from sellyond.organization_master_data_code_rules
         where organization_id = $1
         for update`,
        [organizationId],
      )
      const current = currentResult.rows[0]
      const currentVersion = current?.version ?? 0
      if (input.version !== currentVersion) throw new AppError('business_parameters_version_conflict', 409)
      if (current?.product_prefix === input.productPrefix && current.supplier_prefix === input.supplierPrefix) {
        throw new AppError('business_parameters_no_changes', 400)
      }

      const nextVersion = currentVersion + 1
      const updated = await client.query<CodeRuleRow>(
        `insert into sellyond.organization_master_data_code_rules
           (organization_id, product_prefix, supplier_prefix, version, updated_by)
         values ($1, $2, $3, $4, $5)
         on conflict (organization_id) do update set
           product_prefix = excluded.product_prefix,
           supplier_prefix = excluded.supplier_prefix,
           version = excluded.version,
           updated_by = excluded.updated_by,
           updated_at = now()
         where sellyond.organization_master_data_code_rules.version = $6
         returning product_prefix, supplier_prefix, version, updated_at`,
        [organizationId, input.productPrefix, input.supplierPrefix, nextVersion, userId, currentVersion],
      )
      const saved = updated.rows[0]
      if (!saved) throw new AppError('business_parameters_version_conflict', 409)

      await client.query(
        `insert into sellyond.organization_master_data_code_rule_history
           (organization_id, version, product_prefix, supplier_prefix, actor_user_id)
         values ($1, $2, $3, $4, $5)`,
        [organizationId, nextVersion, input.productPrefix, input.supplierPrefix, userId],
      )
      await client.query(
        `insert into sellyond.organization_audit_events
           (organization_id, actor_user_id, action, subject_type, subject_id, details)
         values ($1, $2, 'organization.master_data_code_rules_updated', 'organization', $1, $3)`,
        [organizationId, userId, {
          before: { productPrefix: current?.product_prefix ?? 'PD', supplierPrefix: current?.supplier_prefix ?? 'SP' },
          after: { productPrefix: input.productPrefix, supplierPrefix: input.supplierPrefix },
          version: nextVersion,
        }],
      )
      return {
        productPrefix: saved.product_prefix,
        supplierPrefix: saved.supplier_prefix,
        version: saved.version,
        updatedAt: saved.updated_at,
      }
    })
  }

  private async requireActiveMember(userId: string, organizationId: string) {
    const result = await this.database.query(
      `select 1
       from sellyond.organization_members member
       join sellyond.organizations organization on organization.id = member.organization_id
       where member.organization_id = $1 and member.user_id = $2
         and member.status = 'active' and organization.status = 'active'
       limit 1`,
      [organizationId, userId],
    )
    if (result.rowCount !== 1) throw new AppError('not_authorized', 403)
  }

  private async hasEditCapability(userId: string, organizationId: string) {
    try {
      await this.capabilities.require(userId, organizationId, 'organization.settings_manage')
      return true
    } catch (error) {
      if (error instanceof AppError && error.code === 'not_authorized') return false
      throw error
    }
  }
}
