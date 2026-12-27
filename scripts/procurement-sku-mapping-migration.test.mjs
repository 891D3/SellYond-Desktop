import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const migration = await readFile(new URL('../database/migrations/021-procurement-sku-mapping.sql', import.meta.url), 'utf8')

test('采购 SKU 映射迁移保持事务、幂等、前向兼容并拒绝直接访问', () => {
  assert.match(migration, /^begin;/i)
  assert.match(migration, /commit;\s*$/i)
  assert.match(migration, /add column if not exists sku_link_status/i)
  assert.match(migration, /create table if not exists sellyond\.external_sku_mapping_memory/i)
  assert.match(migration, /where status = 'active'/i)
  assert.match(migration, /enable row level security/i)
  assert.match(migration, /revoke all[\s\S]+from public, anon, authenticated/i)
  assert.match(migration, /hit_count integer not null default 1/i)
  assert.doesNotMatch(migration, /drop table|delete from sellyond\./i)
  assert.doesNotMatch(migration, /supplier_offers/i)
})
