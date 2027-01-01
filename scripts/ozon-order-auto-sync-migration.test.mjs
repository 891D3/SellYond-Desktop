import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'

const migration = await readFile(new URL('../database/migrations/026-ozon-order-auto-sync.sql', import.meta.url), 'utf8')
const orders = await readFile(new URL('../apps/server/src/ozon-orders-service.ts', import.meta.url), 'utf8')
const app = await readFile(new URL('../apps/server/src/app.ts', import.meta.url), 'utf8')

test('migration defaults closed at two hours and constrains platform values', () => {
  assert.match(migration, /ozon_order_sync_enabled', 'false'::jsonb/)
  assert.match(migration, /ozon_order_sync_interval_hours', '2'::jsonb/)
  assert.match(migration, /value in \('1'::jsonb, '2'::jsonb, '4'::jsonb\)/)
  assert.match(migration, /foreign key \(channel_account_id, organization_id\)/)
  assert.doesNotMatch(migration, /channel_order_sync_schedules[\s\S]{0,500}enabled boolean/i)
  assert.match(migration, /trigger_source text not null default 'manual'/)
  assert.match(migration, /lease_owner text/)
  assert.match(migration, /lease_expires_at timestamptz/)
})

test('business order store status is read only and SystemManager settings expose no tenant query', () => {
  assert.match(orders, /autoSyncWindowDays: 30/)
  assert.match(orders, /last_auto_sync_at/)
  assert.match(orders, /trigger_source='automatic' and r\.status='succeeded'/)
  assert.doesNotMatch(app, /app\.patch\('\/api\/ozon\/.*auto-sync/i)
  const route = app.slice(app.indexOf("app.get('/api/system/ozon-order-sync-settings'"), app.indexOf("app.put('/api/system/ozon-order-sync-settings'"))
  assert.match(route, /requireSystemManager/)
  assert.doesNotMatch(route, /organizations|channel_accounts|orders/i)
})

test('scheduler claims are process-global, per-store exclusive, and expired leases become eligible again', () => {
  assert.match(orders, /pg_try_advisory_xact_lock\(hashtextextended\('ozon-order-auto-sync-global'/)
  assert.match(orders, /not exists \(select 1 from sellyond\.channel_order_sync_runs running where running\.organization_id=account\.organization_id and running\.channel_account_id=account\.id and running\.status='running'\)/)
  assert.match(orders, /lease_expires_at<=\$1/)
  assert.match(orders, /next_due_at=case when schedule\.consecutive_failures\+1>=3 then null else \$1\+interval '5 minutes' end/)
  assert.match(orders, /lease_owner=\$2 and lease_expires_at>now\(\)/)
  assert.match(orders, /ozon_orders_lease_lost/)
})

test('automatic writes and pause recovery are bound to the claimed credential version', () => {
  assert.match(orders, /schedule\.credential_version::text=\$3 and credentials\.updated_at::text=\$3/)
  assert.match(orders, /set next_due_at=\$3,credential_version=\$4,updated_at=now\(\)[\s\S]*?\[store\.organization_id, store\.channel_account_id, new Date\(testNow\.getTime\(\) \+ intervalHours \* 3600000 \+ \(stableJitter\(store\.channel_account_id\) \* 1000\)\), store\.credential_version\]/)
  assert.match(orders, /ozon_orders_credential_version_changed/)
  assert.match(orders, /String\(run\.rows\[0\]\?\.credential_version \?\? ''\) !== String\(expectedCredentialVersion \?\? ''\)/)
  assert.match(orders, /hardCredentialFailure = errorCategory === 'channel_ozon_credentials_rejected' \|\| errorCategory === 'channel_credential_storage_unavailable'/)
  assert.match(orders, /nextFailures >= 3 \? 'repeated_temporary_failure'/)
  assert.match(orders, /consecutive_failures=0,backoff_until=null,paused_reason=null/)
})

test('settings endpoint validates SystemManager access and writes settings with audit in one transaction', () => {
  const start = app.indexOf("app.put('/api/system/ozon-order-sync-settings'")
  const end = app.indexOf("if (runtime.ozonOrderAutoSyncTestHooksEnabled)", start)
  const route = app.slice(start, end)
  assert.match(route, /requireSystemManager/)
  assert.match(route, /return c\.json\(\{ error: 'invalid_ozon_order_sync_settings' \}, 400\)/)
  assert.match(route, /database\.transaction\(async \(client\)/)
  assert.match(route, /platform_audit_events/)
  assert.match(route, /if \(oldValue !== next\)/)
})
