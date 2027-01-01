import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

test('029 Ozon keyword migration is transactional and declares tenant-scoped M1 schema without connecting to a database', async () => {
  const sql = await readFile(new URL('../../../database/migrations/029-ozon-keyword-visibility.sql', import.meta.url), 'utf8')
  const capabilitySchema = await readFile(new URL('../../../supabase/manual/005-role-capabilities.sql', import.meta.url), 'utf8')
  assert.match(sql, /^-- 029[：:][\s\S]*?begin;/)
  assert.match(sql.trimEnd(), /commit;$/)
  const expectedKeys: Record<string, string> = {
    idempotency_keys: 'primary key(organization_id,store_id,endpoint,idempotency_key)',
    collection_runs: 'primary key(organization_id,store_id,run_id)',
    dim_skus: 'primary key(organization_id,store_id,sku)',
    fact_sku_window_snapshot: 'primary key(organization_id,store_id,id)',
    fact_query_window_snapshot: 'primary key(organization_id,store_id,id)',
    fact_serp_check: 'primary key(organization_id,store_id,id)',
    dim_term_translations: 'primary key(organization_id,store_id,query_norm)',
    optimization_batches: 'primary key(organization_id,store_id,batch_id)',
    serp_check_jobs: 'primary key(organization_id,store_id,job_id)',
    ozon_keyword_collector_tokens: 'primary key (organization_id,store_id,id)',
  }
  for (const [table, primaryKey] of Object.entries(expectedKeys)) {
    const start = sql.indexOf('create table if not exists sellyond.' + table + ' (')
    assert.notEqual(start, -1, 'missing table ' + table)
    const end = sql.indexOf('\n);', start)
    assert.notEqual(end, -1, 'unterminated table ' + table)
    const definition = sql.slice(start, end)
    assert.ok(definition.toLowerCase().includes(primaryKey), `tenant-prefixed primary key missing on ${table}`)
    for (const match of definition.matchAll(/unique\s*\(([^)]+)\)/gi)) {
      assert.match(match[1]!.replaceAll(' ', ''), /^organization_id,store_id,/, `non-tenant unique constraint on ${table}`)
    }
  }
  assert.match(sql, /foreign key\s*\(organization_id,store_id\)\s*references sellyond\.channel_accounts/i)
  assert.equal([...sql.matchAll(/foreign key\s*\(run_id,organization_id,store_id\)/gi)].length, 0)
  assert.equal([...sql.matchAll(/foreign key\s*\(organization_id,store_id,run_id\)\s*references sellyond\.collection_runs\(organization_id,store_id,run_id\)/gi)].length, 3)
  for (const index of sql.matchAll(/create index if not exists [^\n]+ on sellyond\.([a-z_]+)\(([^)]+)\)/gi)) {
    assert.match(index[2]!.replaceAll(' ', ''), /^organization_id,store_id,/, `index on ${index[1]} must start with tenant scope`)
  }
  assert.match(sql, /create or replace view sellyond\.v_latest_sku_window/i)
  assert.match(sql, /create or replace view sellyond\.v_latest_query_window/i)
  const skuView = sql.slice(sql.indexOf('create or replace view sellyond.v_latest_sku_window'), sql.indexOf('create or replace view sellyond.v_latest_query_window'))
  const queryView = sql.slice(sql.indexOf('create or replace view sellyond.v_latest_query_window'), sql.indexOf('create or replace function'))
  assert.equal([...skuView.matchAll(/partition by organization_id,store_id,/gi)].length, 2)
  assert.equal([...queryView.matchAll(/partition by organization_id,store_id,/gi)].length, 1)
  assert.match(sql, /before update or delete on sellyond\.%I/)
  assert.match(sql, /human_verified boolean not null default false/i)
  const capabilityDefinition = capabilitySchema.match(/create table if not exists sellyond\.capability_catalog \(([\s\S]*?)\n\);/i)?.[1]
  assert.ok(capabilityDefinition, 'capability_catalog schema definition must be present')
  const capabilityRequired = [...capabilityDefinition.matchAll(/^\s*(\w+)\s+[^,\n]*(?:primary key|not null)\b[^,\n]*,?$/gim)].map((match) => match[1]!)
  const capabilityInsert = sql.match(/insert into sellyond\.capability_catalog\s*\(([^)]+)\)/i)
  assert.ok(capabilityInsert, 'migration must declare capability_catalog insert columns')
  const capabilityInsertColumns = capabilityInsert[1]!.split(',').map((column) => column.trim().toLowerCase())
  for (const field of capabilityRequired) {
    assert.ok(capabilityInsertColumns.includes(field.toLowerCase()), `capability_catalog insert must provide required field ${field}`)
  }
  const legalRiskMatch = capabilityDefinition.match(/check\s*\(\s*risk_level\s+in\s*\(([^)]+)\)\s*\)/i)
  assert.ok(legalRiskMatch, 'capability_catalog risk_level check must be present')
  const legalRiskValues = [...legalRiskMatch[1]!.matchAll(/'([^']+)'/g)].map((match) => match[1]!)
  assert.deepEqual(legalRiskValues, ['low', 'medium', 'high', 'critical'])
  const migrationRiskValues = [...sql.matchAll(/\('ozon\.keyword-analysis\.(?:view|edit|collector)'\s*,\s*'integration'\s*,\s*'[^']*'\s*,\s*'[^']*'\s*,\s*'([^']+)'/g)].map((match) => match[1]!)
  assert.deepEqual(migrationRiskValues, ['low', 'medium', 'high'])
  for (const risk of migrationRiskValues) assert.ok(legalRiskValues.includes(risk), `illegal capability_catalog risk_level ${risk}`)
  const roleCapabilityDefinition = capabilitySchema.match(/create table if not exists sellyond\.organization_role_capabilities \(([\s\S]*?)\n\);/i)?.[1]
  assert.ok(roleCapabilityDefinition, 'organization_role_capabilities schema definition must be present')
  const roleCapabilityRequired = [...roleCapabilityDefinition.matchAll(/^\s*(\w+)\s+([^,\n]*(?:primary key|not null)[^,\n]*),?$/gim)]
    .filter((match) => !/\bdefault\b/i.test(match[2]!))
    .map((match) => match[1]!)
  const roleCapabilityInsert = sql.match(/insert into sellyond\.organization_role_capabilities\s*\(([^)]+)\)/i)
  assert.ok(roleCapabilityInsert, 'migration must declare organization_role_capabilities insert columns')
  const roleCapabilityInsertColumns = roleCapabilityInsert[1]!.split(',').map((column) => column.trim().toLowerCase())
  for (const field of roleCapabilityRequired) {
    assert.ok(roleCapabilityInsertColumns.includes(field.toLowerCase()), `organization_role_capabilities insert must provide required field ${field}`)
  }
  const api = await readFile(new URL('./ozon-keywords-api.ts', import.meta.url), 'utf8')
  assert.match(api, /where not sellyond\.dim_term_translations\.human_verified/i)
  assert.match(api, /on conflict\(organization_id,store_id,sku\)/i)
  assert.match(api, /on conflict\(organization_id,store_id,query_norm\)/i)
  assert.match(api, /where run_id=\$1 and organization_id=\$2 and store_id=\$3/i)
  assert.match(api, /where job_id=\$1 and organization_id=\$2 and store_id=\$3/i)
  assert.match(sql, /ozon\.keyword-analysis\.collector/)
})
