import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { FullConfig } from '@playwright/test'
import { runtimeConfigFromEnvironment } from '../../apps/server/src/config.js'
import { Database } from '../../apps/server/src/db.js'
import { encryptInviteCode } from '../../apps/server/src/invite-code-crypto.js'
import { hashPassword } from '../../apps/server/src/password.js'

type FixtureUser = {
  email: string
  password: string
  userId: string
}

/**
 * 每次测试运行创建唯一合成账号，避免本地、PR CI 和 main CI
 * 同时改同一密码或成员关系。历史记录仍按既有规则保留。
 */
function fixtureUsers() {
  const runId = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
  return [
    {
      email: `sellyond-e2e-admin-${runId}@example.com`,
      displayName: 'E2E Admin',
    },
    {
      email: `sellyond-e2e-member-${runId}@example.com`,
      displayName: 'E2E Member',
    },
    {
      email: `sellyond-e2e-system-manager-${runId}@example.com`,
      displayName: 'E2E System Manager',
    },
  ] as const
}

/** 创建一个直接访问远程 PostgreSQL 的应用数据访问对象。 */
function createDatabase() {
  const config = runtimeConfigFromEnvironment(process.env)
  if (!config.database) {
    throw new Error('E2E 需要在本机忽略环境文件中配置 DATABASE_URL，连接 200 服务器的开发/测试 PostgreSQL。')
  }
  return new Database(config)
}

/** 按邮箱复用测试用户，并重置密码、显示名称和活动状态。 */
async function ensureUser(
  database: Database,
  input: ReturnType<typeof fixtureUsers>[number],
  password: string,
) {
  const passwordHash = await hashPassword(password)
  return database.transaction(async (client) => {
    const existing = await client.query<{ id: string }>(
      `select id
       from sellyond.users
       where lower(email) = $1
       limit 1`,
      [input.email],
    )
    const row = existing.rows[0]
      ? await client.query<{ id: string }>(
        `update sellyond.users
         set email = $2,
             display_name = $3,
             password_hash = $4,
             status = 'active',
             updated_at = now()
         where id = $1
         returning id`,
        [existing.rows[0].id, input.email, input.displayName, passwordHash],
      )
      : await client.query<{ id: string }>(
        `insert into sellyond.users (email, display_name, password_hash)
         values ($1, $2, $3)
         returning id`,
        [input.email, input.displayName, passwordHash],
      )

    const user = row.rows[0]
    if (!user) throw new Error(`无法建立 E2E 用户 ${input.email}`)
    // 测试夹具每次都要回到工作台；避免前一轮持久化的个人默认页影响后续用例。
    await client.query(
      `insert into sellyond.user_settings (user_id, preferences)
       values ($1, '{}'::jsonb)
       on conflict (user_id)
       do update set
         preferences = '{}'::jsonb,
         updated_at = now()`,
      [user.id],
    )
    return user.id
  })
}

/**
 * 每个合成账户只使用自己的历史组织作为夹具容器。
 * 更新采用停用以外的普通字段重置，不删除旧组织或旧审计记录。
 */
async function ensureOrganization(
  database: Database,
  input: {
    userId: string
    name: string
    description: string
  },
) {
  return database.transaction(async (client) => {
    const existing = await client.query<{ id: string }>(
      `select id
       from sellyond.organizations
       where created_by = $1
       order by created_at asc
       limit 1
       for update`,
      [input.userId],
    )
    const row = existing.rows[0]
      ? await client.query<{ id: string }>(
        `update sellyond.organizations
         set name = $2,
             website = null,
             description = $3,
             status = 'active',
             updated_at = now()
         where id = $1
         returning id`,
        [existing.rows[0].id, input.name, input.description],
      )
      : await client.query<{ id: string }>(
        `insert into sellyond.organizations (name, description, created_by)
         values ($1, $2, $3)
         returning id`,
        [input.name, input.description, input.userId],
      )

    const organization = row.rows[0]
    if (!organization) throw new Error(`无法建立 E2E 组织 ${input.name}`)
    await client.query(
      `insert into sellyond.organization_settings (organization_id)
       values ($1)
       on conflict (organization_id) do nothing`,
      [organization.id],
    )
    return organization.id
  })
}

/** 成员关系按组织与用户唯一键复用；重复运行只恢复测试所需状态。 */
async function ensureMembership(
  database: Database,
  organizationId: string,
  userId: string,
  role: 'admin' | 'member',
) {
  const result = await database.query<{ id: string }>(
    `insert into sellyond.organization_members
       (organization_id, user_id, role, status)
     values ($1, $2, $3, 'active')
     on conflict (organization_id, user_id)
     do update set
       role = excluded.role,
       status = 'active',
       updated_at = now()
     returning id`,
    [organizationId, userId, role],
  )
  const membership = result.rows[0]
  if (!membership) throw new Error('无法建立 E2E 成员关系')
  return membership.id
}

export default async function globalSetup(_config: FullConfig) {
  const database = createDatabase()
  try {
    const users = fixtureUsers()
    const adminPassword = `E2e-${randomBytes(18).toString('base64url')}!`
    const memberPassword = `E2e-${randomBytes(18).toString('base64url')}!`
    const systemManagerPassword = `E2e-${randomBytes(18).toString('base64url')}!`
    const adminUserId = await ensureUser(database, users[0], adminPassword)
    const memberUserId = await ensureUser(database, users[1], memberPassword)
    const systemManagerUserId = await ensureUser(database, users[2], systemManagerPassword)
    await database.query(
      `insert into sellyond.platform_system_managers (user_id) values ($1) on conflict (user_id) do nothing`,
      [systemManagerUserId],
    )
    const inviteCode = `E2E-${randomBytes(12).toString('hex').toUpperCase()}`
    const inviteCodeHash = createHash('sha256').update(inviteCode).digest()
    const inviteCodeCiphertext = encryptInviteCode(runtimeConfigFromEnvironment(process.env), inviteCode, inviteCodeHash)
    await database.query(
      `insert into sellyond.invite_codes (code_hash, code_hint, code_ciphertext, max_uses, note, created_by)
       values ($1, $2, $3, 100, 'Synthetic E2E invite', $4)`,
      [inviteCodeHash, inviteCode.slice(-4), inviteCodeCiphertext, systemManagerUserId],
    )
    await database.query(
      `insert into sellyond.platform_settings (key, value, updated_by)
       values ('invite_codes_required', 'true'::jsonb, $1), ('aliyun_captcha_enabled', 'false'::jsonb, $1)
       on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`,
      [systemManagerUserId],
    )

    const organizationId = await ensureOrganization(database, {
      userId: adminUserId,
      name: 'SellYond E2E Test Organization',
      description: '仅供自动化验证使用。',
    })
    const memberOrganizationId = await ensureOrganization(database, {
      userId: memberUserId,
      name: 'SellYond E2E Member Organization',
      description: '仅供成员隔离自动化验证使用。',
    })

    const adminMembershipId = await ensureMembership(
      database,
      organizationId,
      adminUserId,
      'admin',
    )
    const memberMembershipId = await ensureMembership(
      database,
      organizationId,
      memberUserId,
      'member',
    )
    await ensureMembership(database, memberOrganizationId, memberUserId, 'admin')

    const state = {
      admin: {
        email: users[0].email,
        password: adminPassword,
        userId: adminUserId,
      } satisfies FixtureUser,
      member: {
        email: users[1].email,
        password: memberPassword,
        userId: memberUserId,
      } satisfies FixtureUser,
      systemManager: {
        email: users[2].email,
        password: systemManagerPassword,
        userId: systemManagerUserId,
      } satisfies FixtureUser,
      inviteCode,
      organizationId,
      memberOrganizationId,
      adminMembershipId,
      memberMembershipId,
    }
    const stateDirectory = resolve(process.cwd(), 'test-results')
    await mkdir(stateDirectory, { recursive: true, mode: 0o700 })
    const statePath = resolve(stateDirectory, 'e2e-state.json')
    await writeFile(statePath, `${JSON.stringify(state)}\n`, { mode: 0o600 })
    await chmod(statePath, 0o600)
  } finally {
    await database.close()
  }
}
