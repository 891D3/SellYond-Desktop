import assert from 'node:assert/strict'
import test from 'node:test'
import { OrganizationService } from './organization-service.js'
import type { Database, Queryable } from './db.js'

/** 仅用内存设置行验证引导状态迁移，不连接共享测试数据库。 */
function setupHarness(initial: Record<string, unknown> = {}) {
  let preferences: Record<string, unknown> = { ...initial }
  const queryable = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      if (sql.includes('select preferences from sellyond.organization_settings')) return { rows: [{ preferences }], rowCount: 1 }
      if (sql.includes('insert into sellyond.organization_audit_events')) return { rows: [], rowCount: 1 }
      if (sql.includes('insert into sellyond.organization_settings')) {
        if (values[1]) preferences = JSON.parse(String(values[1])) as Record<string, unknown>
        return { rows: [], rowCount: 1 }
      }
      throw new Error(`Unexpected setup query: ${sql.slice(0, 80)}`)
    },
  } as unknown as Queryable
  const database = {
    query: queryable.query,
    transaction: async <T>(callback: (client: Queryable) => Promise<T>) => callback(queryable),
  } as unknown as Database
  const capabilities = { require: async () => undefined } as never
  return { service: new OrganizationService(database, capabilities), getPreferences: () => preferences }
}

test('workbench setup preserves old page visits without inferring completion', async () => {
  const migrated = setupHarness({ workbenchSetup: { completed: false, visitedSteps: ['organization', 'business'] } })
  assert.deepEqual(await migrated.service.getWorkbenchSetup('user', 'organization'), {
    completed: false,
    completedSteps: [],
    visitedSteps: ['organization', 'business'],
  })
})

test('workbench setup completes only explicitly confirmed steps', async () => {
  const harness = setupHarness()
  const result = await harness.service.visitWorkbenchSetupStep('user', 'organization', 'organization')
  assert.deepEqual(result, { completed: false, completedSteps: ['organization'], visitedSteps: ['organization'] })
  // A saved setup entry with no explicit completion list must not infer completion from prior page visits.
  const read = await harness.service.getWorkbenchSetup('user', 'organization')
  assert.equal(read.completed, false)
  for (const step of ['business', 'members', 'roles'] as const) await harness.service.visitWorkbenchSetupStep('user', 'organization', step)
  const finished = await harness.service.getWorkbenchSetup('user', 'organization')
  assert.equal(finished.completed, true)
  assert.deepEqual(finished.completedSteps, ['organization', 'business', 'members', 'roles'])
})
