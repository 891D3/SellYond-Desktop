import assert from 'node:assert/strict'
import test from 'node:test'
import { AppError } from './errors.js'
import type { Database, Queryable } from './db.js'
import type { CapabilityService } from './capability-service.js'
import type { OzonCredentialProvider } from './ozon-credential-provider.js'
import type { OzonClient } from './ozon-client.js'
import { OzonOrdersService } from './ozon-orders-service.js'

function settingsHarness(globalEnabled: boolean) {
  let preferences: Record<string, unknown> = { workbenchSetup: { completed: true } }
  const statements: Array<{ sql: string; values: readonly unknown[] }> = []
  const client = { query: async (sql: string, values: readonly unknown[] = []) => {
    statements.push({ sql, values })
    if (sql.includes('select preferences from sellyond.organization_settings')) return { rows: [{ preferences }], rowCount: 1 }
    if (sql.includes('update sellyond.organization_settings set preferences')) { preferences = JSON.parse(String(values[1])) as Record<string, unknown>; return { rows: [], rowCount: 1 } }
    if (sql.includes('select key,value from sellyond.platform_settings')) return { rows: [{ key: 'ozon_order_sync_enabled', value: globalEnabled }, { key: 'ozon_order_sync_interval_hours', value: 2 }], rowCount: 2 }
    return { rows: [], rowCount: 1 }
  } } as unknown as Queryable
  const database = { query: async () => ({ rows: [], rowCount: 0 }), transaction: async <T>(run: (queryable: Queryable) => Promise<T>) => run(client) } as unknown as Database
  return { database, statements, get preferences() { return preferences } }
}

test('organization auto-sync setting preserves other preferences and writes one transactional audit event', async () => {
  const state = settingsHarness(false)
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const service = new OzonOrdersService(state.database, capabilities, {} as OzonCredentialProvider, {} as OzonClient)
  await service.setOrganizationAutoSync('admin', 'org-a', true)
  assert.deepEqual(state.preferences, { workbenchSetup: { completed: true }, ozonOrderSyncEnabled: true })
  const audit = state.statements.find(({ sql }) => sql.includes('insert into sellyond.organization_audit_events'))
  assert.ok(audit)
  assert.match(audit.sql, /organization_id,actor_user_id,action/)
  assert.deepEqual(audit.values, ['org-a', 'admin', false, true])
  assert.equal(state.statements.some(({ sql }) => sql.includes('update sellyond.channel_order_sync_schedules')), false)
})

test('organization auto-sync disable nulls schedules without clearing pause fields', async () => {
  const state = settingsHarness(true)
  const service = new OzonOrdersService(state.database, { require: async () => 'admin' } as unknown as CapabilityService, {} as OzonCredentialProvider, {} as OzonClient)
  await service.setOrganizationAutoSync('admin', 'org-a', false)
  const schedule = state.statements.find(({ sql }) => sql.includes('update sellyond.channel_order_sync_schedules'))
  assert.ok(schedule)
  assert.match(schedule.sql, /set next_due_at=null/)
  assert.doesNotMatch(schedule.sql, /paused_reason\s*=/)
  assert.doesNotMatch(schedule.sql, /consecutive_failures\s*=/)
})

test('organization off/on toggle sequence preserves its preference and writes each change audit', async () => {
  const state = settingsHarness(true)
  const service = new OzonOrdersService(state.database, { require: async () => 'admin' } as unknown as CapabilityService, {} as OzonCredentialProvider, {} as OzonClient)
  await service.setOrganizationAutoSync('admin', 'org-a', true)
  await service.setOrganizationAutoSync('admin', 'org-a', false)
  await service.setOrganizationAutoSync('admin', 'org-a', true)
  assert.equal(state.preferences.ozonOrderSyncEnabled, true)
  assert.deepEqual(state.statements.filter(({ sql }) => sql.includes('insert into sellyond.organization_audit_events')).map(({ values }) => values.slice(-2)), [[false, true], [true, false], [false, true]])
})

test('organization auto-sync permission failure aborts before preferences or audit writes', async () => {
  const state = settingsHarness(true)
  const service = new OzonOrdersService(state.database, { require: async () => { throw new AppError('not_authorized', 403) } } as unknown as CapabilityService, {} as OzonCredentialProvider, {} as OzonClient)
  await assert.rejects(service.setOrganizationAutoSync('member', 'foreign-org', true), (error: unknown) => error instanceof AppError && error.status === 403)
  assert.equal(state.statements.length, 0)
})

test('automatic tick uses the global and organization switches before due claims', async () => {
  const queries: string[] = []
  const client = { query: async (sql: string) => {
    queries.push(sql)
    if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked: true }], rowCount: 1 }
    if (sql.includes("select 1 from sellyond.channel_order_sync_runs where trigger_source='automatic'")) return { rows: [], rowCount: 0 }
    if (sql.includes('select key,value from sellyond.platform_settings')) return { rows: [{ key: 'ozon_order_sync_enabled', value: true }, { key: 'ozon_order_sync_interval_hours', value: 2 }], rowCount: 2 }
    return { rows: [], rowCount: 0 }
  } } as unknown as Queryable
  const database = { query: async (sql: string) => sql.includes('platform_settings') ? { rows: [{ key: 'ozon_order_sync_enabled', value: true }, { key: 'ozon_order_sync_interval_hours', value: 2 }], rowCount: 2 } : { rows: [], rowCount: 0 }, transaction: async <T>(run: (queryable: Queryable) => Promise<T>) => run(client) } as unknown as Database
  const service = new OzonOrdersService(database, {} as CapabilityService, {} as OzonCredentialProvider, {} as OzonClient)
  assert.deepEqual(await service.tickAutoSync(true, new Date('2026-12-22T00:00:00.000Z')), { claimed: false })
  const seed = queries.find((sql) => sql.includes('insert into sellyond.channel_order_sync_schedules'))
  const due = queries.find((sql) => sql.includes('select account.organization_id, account.id as channel_account_id'))
  assert.ok(seed?.includes("org_settings.preferences->>'ozonOrderSyncEnabled'='true'"))
  assert.ok(due?.includes("org_settings.preferences->>'ozonOrderSyncEnabled'='true'"))
  assert.ok(due?.includes('schedule.paused_reason is null'))
})

test('store DTO exposes all global/organization combinations and limits nextDueAt to effective runnable state', async () => {
  for (const globalEnabled of [false, true]) for (const orgEnabled of [false, true]) {
    const database = { query: async (sql: string) => {
      if (sql.includes('platform_settings')) return { rows: [{ key: 'ozon_order_sync_enabled', value: globalEnabled }, { key: 'ozon_order_sync_interval_hours', value: 4 }], rowCount: 2 }
      return { rows: [{ id: 'store-a', account_name: 'Store', credentials_configured: true, connection_status: 'connected', api_key_expires_at: null,
        auto_sync_next_due_at: '2026-12-22T04:00:00.000Z', auto_sync_paused_reason: null, org_auto_sync_enabled: orgEnabled,
        latest_run_id: null, last_synced_at: null, last_sync_status: null, last_sync_page_count: null, last_sync_item_count: null, last_auto_sync_at: null }], rowCount: 1 }
    } } as unknown as Database
    const capabilities = { require: async () => 'admin', listEffective: async () => ({ capabilities: ['sales.view', 'integration.manage'] }) } as unknown as CapabilityService
    const service = new OzonOrdersService(database, capabilities, {} as OzonCredentialProvider, {} as OzonClient)
    const [store] = await service.stores('admin', 'org-a')
    const effective = globalEnabled && orgEnabled
    assert.equal(store?.globalAutoSyncEnabled, globalEnabled)
    assert.equal(store?.orgAutoSyncEnabled, orgEnabled)
    assert.equal(store?.effectiveAutoSyncEnabled, effective)
    assert.equal(store?.autoSyncEnabled, effective)
    assert.equal(store?.canManageAutoSync, true)
    assert.equal(store?.autoSyncNextDueAt, effective ? '2026-12-22T04:00:00.000Z' : null)
  }
})

test('Member store DTO reports the organization switch read-only', async () => {
  const database = { query: async (sql: string) => sql.includes('platform_settings')
    ? { rows: [{ key: 'ozon_order_sync_enabled', value: true }, { key: 'ozon_order_sync_interval_hours', value: 2 }], rowCount: 2 }
    : { rows: [{ id: 'store-a', account_name: 'Store', credentials_configured: true, connection_status: 'connected', api_key_expires_at: null,
      auto_sync_next_due_at: '2026-12-22T04:00:00.000Z', auto_sync_paused_reason: null, org_auto_sync_enabled: true,
      latest_run_id: null, last_synced_at: null, last_sync_status: null, last_sync_page_count: null, last_sync_item_count: null, last_auto_sync_at: null }], rowCount: 1 } } as unknown as Database
  const capabilities = { require: async () => 'member', listEffective: async () => ({ capabilities: ['sales.view'] }) } as unknown as CapabilityService
  const service = new OzonOrdersService(database, capabilities, {} as OzonCredentialProvider, {} as OzonClient)
  const [store] = await service.stores('member', 'org-a')
  assert.equal(store?.effectiveAutoSyncEnabled, true)
  assert.equal(store?.canManageAutoSync, false)
})
