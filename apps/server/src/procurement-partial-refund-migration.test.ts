import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const migrationPath = resolve(fileURLToPath(new URL('../../../database/migrations/028-procurement-partial-refund-state.sql', import.meta.url)))

test('028 migration only adds partial refund and source missing state with tenant scoped job reference', async () => {
  const sql = await readFile(migrationPath, 'utf8')
  assert.match(sql, /add column if not exists partial_refund_suspected boolean not null default false/i)
  assert.match(sql, /add column if not exists suspected_refund_diff_amount numeric\(20,6\)/i)
  assert.match(sql, /add column if not exists source_line_missing boolean not null default false/i)
  assert.match(sql, /source_missing_at timestamptz/i)
  assert.match(sql, /source_missing_import_job_id uuid/i)
  assert.match(sql, /references sellyond\.procurement_import_jobs \(id, organization_id\) on delete restrict/i)
  assert.doesNotMatch(sql, /\bdrop\s+(?:table|column)|\bdelete\s+from|\bupdate\s+sellyond\./i)
})
