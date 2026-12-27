import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { runtimeConfigFromEnvironment } from './config.js'
import type { Database, Queryable } from './db.js'
import { AppError } from './errors.js'
import { decryptInviteCode, encryptInviteCode } from './invite-code-crypto.js'
import { RegistrationService } from './registration-service.js'

function harness(rows: Array<Record<string, unknown>> = []) {
  let insertValues: readonly unknown[] | undefined
  let auditValues: readonly unknown[] | undefined
  let transactionCount = 0
  const transactionClient = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      if (sql.includes('insert into sellyond.invite_codes')) {
        insertValues = values
        return { rows: [{ id: 'invite-id', code_hint: values[1], expires_at: null, max_uses: values[3] }], rowCount: 1 }
      }
      if (sql.includes("insert into sellyond.platform_audit_events")) {
        auditValues = values
        assert.equal(values.length, 3)
        assert.equal(values.some(Buffer.isBuffer), false)
        return { rows: [], rowCount: 1 }
      }
      throw new Error(`Unexpected invitation transaction SQL: ${sql.slice(0, 80)}`)
    },
  } as unknown as Queryable
  const database = {
    query: async (sql: string) => {
      if (sql.includes('from sellyond.invite_codes')) return { rows, rowCount: rows.length }
      throw new Error(`Unexpected invitation query: ${sql.slice(0, 80)}`)
    },
    transaction: async <T>(callback: (client: Queryable) => Promise<T>) => {
      transactionCount += 1
      return callback(transactionClient)
    },
  } as unknown as Database
  return { database, get insertValues() { return insertValues }, get auditValues() { return auditValues }, get transactionCount() { return transactionCount } }
}

test('new invite stores hash and AEAD ciphertext while audit parameters omit the code and ciphertext', async () => {
  const key = Buffer.alloc(32, 0x41)
  const runtime = runtimeConfigFromEnvironment({ INVITE_CODE_ENCRYPTION_KEY: key.toString('base64') })
  const store = harness()
  const service = new RegistrationService(store.database, runtime)
  const created = await service.createInviteCode('system-manager', 3, 7, 'synthetic test')
  const values = store.insertValues!
  assert.deepEqual(values[0], createHash('sha256').update(created.code).digest())
  assert.equal(typeof values[1], 'string')
  assert.equal(decryptInviteCode(runtime, values[2] as Buffer, values[0] as Buffer), created.code)
  assert.equal(values[3], 3)
  assert.equal(JSON.stringify(store.auditValues).includes(created.code), false)
})

test('invite listing decrypts valid rows and degrades legacy or corrupt ciphertext per row', async () => {
  const runtime = runtimeConfigFromEnvironment({ INVITE_CODE_ENCRYPTION_KEY: Buffer.alloc(32, 0x51).toString('hex') })
  const code = 'SYNTHETIC-INVITE-CODE'
  const codeHash = createHash('sha256').update(code).digest()
  const envelope = encryptInviteCode(runtime, code, codeHash)
  const rows = [
    { id: 'new', code_hash: codeHash, code_hint: code.slice(-4), code_ciphertext: envelope, status: 'active', max_uses: 1, used_count: 0, expires_at: null, note: '', created_at: new Date(0) },
    { id: 'legacy', code_hash: Buffer.alloc(32, 1), code_hint: 'OLD7', code_ciphertext: null, status: 'active', max_uses: 1, used_count: 0, expires_at: null, note: '', created_at: new Date(0) },
    { id: 'corrupt', code_hash: Buffer.alloc(32, 2), code_hint: 'BAD9', code_ciphertext: Buffer.from([1]), status: 'active', max_uses: 1, used_count: 0, expires_at: null, note: '', created_at: new Date(0) },
  ]
  const service = new RegistrationService(harness(rows).database, runtime)
  const listed = await service.listInviteCodes()
  assert.deepEqual(listed.map((row) => ({ id: row.id, code: row.code, codeHint: row.codeHint, recoverable: row.recoverable })), [
    { id: 'new', code, codeHint: code.slice(-4), recoverable: true },
    { id: 'legacy', code: null, codeHint: 'OLD7', recoverable: false },
    { id: 'corrupt', code: null, codeHint: 'BAD9', recoverable: false },
  ])
})

test('invite generation returns a stable 503 when encryption key is missing or invalid', async () => {
  for (const runtime of [runtimeConfigFromEnvironment({}), runtimeConfigFromEnvironment({ INVITE_CODE_ENCRYPTION_KEY: 'bad-key' })]) {
    const store = harness()
    const service = new RegistrationService(store.database, runtime)
    await assert.rejects(() => service.createInviteCode('system-manager', 1, 7, ''), (error: unknown) => error instanceof AppError && error.status === 503 && error.code === 'invite_code_encryption_unavailable')
    assert.equal(store.transactionCount, 0)
  }
})
