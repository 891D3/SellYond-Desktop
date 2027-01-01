import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const migration = await readFile(new URL('../database/migrations/027-invite-code-ciphertext.sql', import.meta.url), 'utf8')

test('027 invite ciphertext migration is additive, repeatable, and transactional', () => {
  assert.match(migration, /\nbegin;/i)
  assert.match(migration, /alter table sellyond\.invite_codes\s+add column if not exists code_ciphertext bytea;/i)
  assert.match(migration, /comment on column sellyond\.invite_codes\.code_ciphertext/i)
  assert.match(migration, /commit;\s*$/i)
  assert.doesNotMatch(migration, /\b(drop|update|delete|truncate)\b/i)
  assert.doesNotMatch(migration, /code_hash\s*=/i)
})
