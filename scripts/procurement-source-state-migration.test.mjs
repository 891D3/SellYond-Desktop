import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const migration = await readFile(new URL('../database/migrations/022-procurement-source-receipt-return-snapshot.sql', import.meta.url), 'utf8')

test('采购来源收退货快照迁移保持可空、幂等、无回填且不写入收货账本', () => {
  assert.match(migration, /^begin;/i)
  assert.match(migration, /commit;\s*$/i)
  for (const column of ['source_is_received boolean', 'source_is_returned boolean', 'source_returned_qty numeric\\(18,6\\)', 'source_receipt_status text', 'source_return_status text']) {
    assert.match(migration, new RegExp(`add column if not exists ${column}`, 'i'))
  }
  assert.match(migration, /source_returned_qty is null or \(source_returned_qty >= 0 and source_returned_qty <= ordered_qty\)/i)
  assert.match(migration, /create index if not exists procurement_order_lines_source_receipt_state_idx/i)
  assert.doesNotMatch(migration, /update sellyond\.procurement_order_lines|received_good_qty\s*=|drop table|delete from sellyond\./i)
})
