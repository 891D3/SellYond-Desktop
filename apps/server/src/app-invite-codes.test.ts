import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { SESSION_COOKIE } from './auth-service.js'
import { createApp } from './app.js'
import { runtimeConfigFromEnvironment } from './config.js'
import type { Database } from './db.js'
import { encryptInviteCode } from './invite-code-crypto.js'

test('only SystemManager can read decrypted invite codes; legacy rows remain a null-code hint', async () => {
  const runtime = runtimeConfigFromEnvironment({ INVITE_CODE_ENCRYPTION_KEY: Buffer.alloc(32, 0x62).toString('hex') })
  const code = 'SYNTHETIC-INVITE-ACCESS'
  const codeHash = createHash('sha256').update(code).digest()
  let isManager = false
  const database = {
    query: async (sql: string) => {
      if (sql.includes('from sellyond.sessions s')) {
        return { rows: [{ id: 'manager-id', email: 'fixture+efc4c38ccddedcbf@example.invalid', display_name: 'Manager', is_system_manager: isManager }], rowCount: 1 }
      }
      if (sql.includes('from sellyond.platform_system_managers')) return { rows: isManager ? [{ '?column?': 1 }] : [], rowCount: isManager ? 1 : 0 }
      if (sql.includes('from sellyond.invite_codes')) return { rows: [
        { id: 'new-code', code_hash: codeHash, code_hint: code.slice(-4), code_ciphertext: encryptInviteCode(runtime, code, codeHash), status: 'active', max_uses: 1, used_count: 0, expires_at: null, note: '', created_at: new Date(0) },
        { id: 'legacy-code', code_hint: 'OLD7', code_ciphertext: null, status: 'active', max_uses: 1, used_count: 0, expires_at: null, note: '', created_at: new Date(0) },
      ], rowCount: 2 }
      throw new Error(`Unexpected invite API query: ${sql.slice(0, 80)}`)
    },
  } as unknown as Database
  const app = createApp(runtime, { database })
  const headers = { cookie: `${SESSION_COOKIE}=synthetic-session` }
  const denied = await app.fetch(new Request('http://localhost/api/system/invite-codes', { headers }))
  assert.equal(denied.status, 403)

  isManager = true
  const allowed = await app.fetch(new Request('http://localhost/api/system/invite-codes', { headers }))
  assert.equal(allowed.status, 200)
  assert.deepEqual((await allowed.json()).inviteCodes.map((row: { id: string; code: string | null; codeHint: string; recoverable: boolean }) => ({
    id: row.id, code: row.code, codeHint: row.codeHint, recoverable: row.recoverable,
  })), [
    { id: 'new-code', code, codeHint: code.slice(-4), recoverable: true },
    { id: 'legacy-code', code: null, codeHint: 'OLD7', recoverable: false },
  ])
})
