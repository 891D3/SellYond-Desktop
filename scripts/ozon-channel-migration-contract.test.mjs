import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const migration = await readFile(new URL('../supabase/manual/013-ozon-channel-credentials.sql', import.meta.url), 'utf8')

test('Ozon credential migration is transactional, tenant-scoped, and does not touch source/Auth schemas', () => {
  assert.match(migration, /begin;[\s\S]*commit;/i)
  assert.match(migration, /foreign key \(organization_id, channel_account_id\)[\s\S]*references sellyond\.channel_accounts \(organization_id, id\) on delete restrict/i)
  assert.match(migration, /alter table sellyond\.channel_account_credentials enable row level security/i)
  assert.match(migration, /revoke all on sellyond\.channel_account_credentials from public, anon, authenticated/i)
  assert.doesNotMatch(migration, /\b(drop|truncate)\s+(table|schema)|\b(auth|public)\s*\./i)
  assert.match(migration, /set status = 'active'[\s\S]*where code = 'integration\.manage'/i)
})

test('Ozon credential migration enforces AES-GCM metadata and preserves unrelated role mappings', () => {
  assert.match(migration, /octet_length\(client_id_nonce\) = 12/)
  assert.match(migration, /octet_length\(client_id_auth_tag\) = 16/)
  assert.match(migration, /octet_length\(api_key_nonce\) = 12/)
  assert.match(migration, /octet_length\(api_key_auth_tag\) = 16/)
  assert.match(migration, /add column if not exists connection_status/)
  assert.match(migration, /select organizations\.id, 2, 1\s+from sellyond\.organizations as organizations/i)
  assert.doesNotMatch(migration, /delete\s+from\s+sellyond\.organization_role_capabilities/i)
})
