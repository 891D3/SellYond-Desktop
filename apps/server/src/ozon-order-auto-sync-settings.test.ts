import assert from 'node:assert/strict'
import test from 'node:test'
import { SESSION_COOKIE } from './auth-service.js'
import { createApp } from './app.js'
import { runtimeConfigFromEnvironment } from './config.js'
import type { Database, Queryable } from './db.js'

function harness(systemManager = true) {
  const settings = new Map<string, unknown>([['ozon_order_sync_enabled', false], ['ozon_order_sync_interval_hours', 2]])
  const audits: Array<{ key: string; oldValue: unknown; newValue: unknown }> = []
  const scheduleWrites: string[] = []
  const client = { query: async (sql: string, values: readonly unknown[] = []) => {
    if (sql.includes('select value from sellyond.platform_settings')) return { rows: [{ value: settings.get(String(values[0])) }], rowCount: 1 }
    if (sql.includes('insert into sellyond.platform_settings')) { settings.set(String(values[0]), values[1]); return { rows: [], rowCount: 1 } }
    if (sql.includes('insert into sellyond.platform_audit_events')) { audits.push({ key: String(values[1]), oldValue: values[2], newValue: values[3] }); return { rows: [], rowCount: 1 } }
    if (sql.includes('update sellyond.channel_order_sync_schedules')) { scheduleWrites.push(sql); return { rows: [], rowCount: 1 } }
    throw new Error(`Unexpected transaction query ${sql.slice(0, 80)}`)
  } } as unknown as Queryable
  const database = {
    query: async (sql: string) => {
      if (sql.includes('from sellyond.sessions s')) return { rows: [{ id: 'manager', email: 'manager@test.invalid', display_name: 'Manager', is_system_manager: systemManager }], rowCount: 1 }
      if (sql.includes('from sellyond.platform_system_managers')) return { rows: systemManager ? [{ '?column?': 1 }] : [], rowCount: systemManager ? 1 : 0 }
      if (sql.includes('select key, value from sellyond.platform_settings')) return { rows: [...settings].map(([key, value]) => ({ key, value })), rowCount: settings.size }
      throw new Error(`Unexpected query ${sql.slice(0, 80)}`)
    },
    transaction: async <T>(callback: (queryable: Queryable) => Promise<T>) => callback(client),
  } as unknown as Database
  const runtime = runtimeConfigFromEnvironment({ NODE_ENV: 'development', DATABASE_URL: 'postgresql://synthetic@127.0.0.1/sellyond_test', APP_ORIGIN: 'http://localhost:3000' })
  return { app: createApp(runtime, { database }), settings, audits, scheduleWrites }
}

function request(path: string, method: string, body?: unknown) {
  return new Request(`http://localhost:3000${path}`, {
    method,
    headers: { origin: 'http://localhost:3000', cookie: `${SESSION_COOKIE}=synthetic-session`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

test('SystemManager order sync settings default closed and return no tenant data', async () => {
  const state = harness()
  const response = await state.app.fetch(request('/api/system/ozon-order-sync-settings', 'GET'))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { enabled: false, intervalHours: 2, windowDays: 30 })
})

test('SystemManager order sync settings atomically save both values and audit each changed key', async () => {
  const state = harness()
  const response = await state.app.fetch(request('/api/system/ozon-order-sync-settings', 'PUT', { enabled: true, intervalHours: 4 }))
  assert.equal(response.status, 200)
  assert.deepEqual(state.audits, [
    { key: 'ozon_order_sync_enabled', oldValue: false, newValue: true },
    { key: 'ozon_order_sync_interval_hours', oldValue: 2, newValue: 4 },
  ])
})

test('order sync settings reject malformed values and non-SystemManager callers', async () => {
  const state = harness()
  assert.equal((await state.app.fetch(request('/api/system/ozon-order-sync-settings', 'PUT', { enabled: true, intervalHours: 3 }))).status, 400)
  assert.equal((await harness(false).app.fetch(request('/api/system/ozon-order-sync-settings', 'GET'))).status, 403)
})

test('platform total gate off nulls due times while leaving organization preferences outside the update', async () => {
  const state = harness()
  await state.app.fetch(request('/api/system/ozon-order-sync-settings', 'PUT', { enabled: true, intervalHours: 2 }))
  await state.app.fetch(request('/api/system/ozon-order-sync-settings', 'PUT', { enabled: false, intervalHours: 2 }))
  assert.equal(state.settings.get('ozon_order_sync_enabled'), false)
  assert.equal(state.scheduleWrites.length, 1)
  assert.match(state.scheduleWrites[0] ?? '', /set next_due_at=null/)
})
