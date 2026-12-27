import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

// 手工迁移不能在自动化契约测试中执行；这里只固定 SQL 011 的审阅关键语义。
test('SQL 011 合并计数器时保留序号、状态和有意义元数据', async () => {
  const migration = await readFile('supabase/manual/011-code-sequence-continuity.sql', 'utf8')
  const merge = migration.slice(0, migration.indexOf('-- 2)'))

  assert.match(merge, /order by next_sequence desc, updated_at desc, id asc/)
  assert.match(merge, /bool_or\(status = 'active'\)/)
  assert.match(merge, /case when sequence_row\.has_active then 'active' else 'retired' end/)
  assert.match(merge, /max\(group_row\.version\)/)
  assert.match(merge, /latest_row\.last_actor_id as last_actor_id/)
  assert.match(merge, /max\(group_row\.updated_at\)/)
  assert.match(merge, /sequence_row\.prefix as prefix/)
  assert.match(merge, /sequence_row\.sequence_width as sequence_width/)
  assert.match(merge, /set next_sequence = merged\.next_sequence[\s\S]*?prefix = merged\.prefix[\s\S]*?sequence_width = merged\.sequence_width[\s\S]*?version = merged\.version[\s\S]*?status = merged\.status[\s\S]*?last_actor_id = merged\.last_actor_id[\s\S]*?updated_at = merged\.updated_at/)
  assert.match(migration, /on conflict \(organization_id, entity_type, sequence_year\) do nothing/)
})
