import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const migrationPath = new URL('../database/migrations/024-ozon-label-print-audit.sql', import.meta.url)

test('Ozon label audit migration stores only approved metadata and keeps tenant references restrictive', async () => {
  const sql = await readFile(migrationPath, 'utf8')
  assert.match(sql, /create table if not exists sellyond\.channel_order_label_print_logs/i)
  for (const column of ['organization_id', 'channel_account_id', 'actor_id', 'posting_number', 'batch_id', 'outcome', 'error_category', 'created_at']) {
    assert.match(sql, new RegExp(`\\b${column}\\b`, 'i'))
  }
  assert.match(sql, /foreign key \(channel_account_id, organization_id\)[\s\S]*on delete restrict/i)
  assert.match(sql, /foreign key \(actor_id\)|actor_id uuid not null references sellyond\.users\(id\) on delete restrict/i)
  assert.match(sql, /alter table sellyond\.channel_order_label_print_logs enable row level security/i)
  assert.match(sql, /revoke all on sellyond\.channel_order_label_print_logs from public, anon, authenticated/i)
  assert.doesNotMatch(sql, /file_url|file_content|pdf|address|phone|buyer_name/i)
  assert.match(sql, /outcome = 'failed' and error_category in \('not_ready', 'forbidden', 'rate_limited', 'timeout', 'invalid_posting', 'unavailable'\)/i)
})
