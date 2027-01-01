import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { runtimeConfigFromEnvironment } from './config.js'
import type { Database } from './db.js'
import { AppError } from './errors.js'
import { hasProofOfWork } from './registration-domain.js'
import { RegistrationService } from './registration-service.js'

type StoredChallenge = { nonceHash: string; challenge: Record<string, unknown>; consumed: boolean }

/** 只模拟验证码表与限流表的参数化 SQL 行为，不创建或连接数据库。 */
function captchaHarness(initialSetting: unknown = false) {
  const rows: StoredChallenge[] = []
  const rateCounts = new Map<string, number>()
  const rateLimitRows: Array<{ ageDays: number; locked: boolean }> = []
  const settings = { aliyunCaptchaEnabled: initialSetting }
  let expiredDeleted = 0
  let consumedDeleted = 0
  const database = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      if (sql.includes('delete from sellyond.auth_rate_limits where ctid in')) {
        assert.match(sql, /window_started_at < now\(\) - interval '31 days'/)
        assert.match(sql, /locked_until is null or locked_until <= now\(\)/)
        assert.match(sql, /order by window_started_at asc limit 500 for update skip locked/)
        const expired = rateLimitRows.filter((row) => row.ageDays > 31 && !row.locked).slice(0, 500)
        for (const row of expired) rateLimitRows.splice(rateLimitRows.indexOf(row), 1)
        return { rows: [], rowCount: expired.length }
      }
      if (sql.includes('insert into sellyond.auth_rate_limits')) {
        const subject = Buffer.isBuffer(values[1]) ? values[1].toString('hex') : String(values[1])
        const key = `${String(values[0])}:${subject}`
        const count = (rateCounts.get(key) ?? 0) + 1
        rateCounts.set(key, count)
        return { rows: [{ attempt_count: count, locked_until: null }], rowCount: 1 }
      }
      if (sql.includes("from sellyond.platform_settings where key = 'aliyun_captcha_enabled'")) {
        return { rows: [{ value: settings.aliyunCaptchaEnabled }], rowCount: 1 }
      }
      if (sql.includes('delete from sellyond.captcha_challenges')) {
        if (sql.includes('consumed_at is null')) {
          const indices = rows.map((row, index) => ({ row, index }))
            .filter(({ row }) => !row.consumed && Number(row.challenge.expiresAt) < Date.now())
            .slice(0, 100).map(({ index }) => index).reverse()
          for (const index of indices) rows.splice(index, 1)
          expiredDeleted += indices.length
          return { rows: [], rowCount: indices.length }
        }
        const indices = rows.map((row, index) => ({ row, index })).filter(({ row }) => row.consumed)
          .slice(0, 100).map(({ index }) => index).reverse()
        for (const index of indices) rows.splice(index, 1)
        consumedDeleted += indices.length
        return { rows: [], rowCount: indices.length }
      }
      if (sql.includes('insert into sellyond.captcha_challenges')) {
        rows.push({
          nonceHash: Buffer.isBuffer(values[0]) ? values[0].toString('hex') : String(values[0]),
          challenge: values[1] as Record<string, unknown>,
          consumed: false,
        })
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('select challenge, expires_at from sellyond.captcha_challenges')) {
        const key = Buffer.isBuffer(values[0]) ? values[0].toString('hex') : String(values[0])
        const row = rows.find((item) => item.nonceHash === key && !item.consumed && Number(item.challenge.expiresAt) > Date.now())
        return { rows: row ? [{ challenge: row.challenge, expires_at: new Date(Number(row.challenge.expiresAt)) }] : [], rowCount: row ? 1 : 0 }
      }
      if (sql.includes('update sellyond.captcha_challenges set consumed_at')) {
        const key = Buffer.isBuffer(values[0]) ? values[0].toString('hex') : String(values[0])
        const row = rows.find((item) => item.nonceHash === key && !item.consumed && Number(item.challenge.expiresAt) > Date.now())
        if (!row) return { rows: [], rowCount: 0 }
        row.consumed = true
        return { rows: [], rowCount: 1 }
      }
      throw new Error(`Unexpected captcha test query: ${sql.slice(0, 64)}`)
    },
  } as unknown as Database
  return { database, rows, settings, rateCounts, rateLimitRows, get expiredDeleted() { return expiredDeleted }, get consumedDeleted() { return consumedDeleted } }
}

function solve(ticket: { nonce: string; difficulty: number }) {
  let proof = 0
  while (!hasProofOfWork(createHash('sha256').update(`${ticket.nonce}:${proof}`).digest('hex'), ticket.difficulty)) proof += 1
  return String(proof)
}

test('signed ALTCHA ticket binds provider and purpose; client fields cannot switch to a weaker provider', async () => {
  const harness = captchaHarness(false)
  const service = new RegistrationService(harness.database, runtimeConfigFromEnvironment({ ALTCHA_HMAC_SECRET: 'synthetic-ticket-test-secret' }))
  const issued = await service.createCaptchaChallenge('203.0.113.10', 'registration') as {
    provider: string
    ticket: { nonce: string; provider: string; purpose: string; expiresAt: number; difficulty: number; signature: string }
  }
  assert.equal(issued.provider, 'altcha')
  const proof = solve(issued.ticket)
  assert.equal(await service.verifyCaptcha({ captchaTicket: issued.ticket, captchaProof: proof, captchaProvider: 'honeypot', website: '', formStartedAt: 1 }, 'registration'), true)
  assert.equal(await service.verifyCaptcha({ captchaProvider: 'honeypot', website: '', formStartedAt: 1 }, 'registration'), false)
  assert.equal(await service.verifyCaptcha({ captchaProvider: 'hcaptcha', hcaptchaToken: 'forged' }, 'registration'), false)
  assert.equal(await service.verifyCaptcha({ captchaTicket: issued.ticket, captchaProof: proof }, 'email'), false)

  // 数据库开关变化不切换已经签发的 challenge；其 ticket 始终固定在 ALTCHA 通道。
  const oldTicket = (await service.createCaptchaChallenge('203.0.113.10', 'registration') as { ticket: { nonce: string; difficulty: number } }).ticket
  const oldProof = solve(oldTicket)
  harness.settings.aliyunCaptchaEnabled = true
  assert.equal(await service.verifyCaptcha({ captchaTicket: oldTicket, captchaProof: oldProof }, 'registration'), true)
  const duringTransition = await service.createCaptchaChallenge('203.0.113.10', 'registration') as { provider: string }
  assert.equal(duringTransition.provider, 'aliyun_captcha')
})

test('challenge issuance is IP limited and cleanup deletes at most 100 rows per state per request', async () => {
  const harness = captchaHarness(false)
  const service = new RegistrationService(harness.database, runtimeConfigFromEnvironment({ ALTCHA_HMAC_SECRET: 'synthetic-ticket-test-secret' }))
  for (let index = 0; index < 125; index += 1) {
    harness.rows.push({ nonceHash: `expired-${index}`, challenge: { expiresAt: Date.now() - 1000 }, consumed: false })
    harness.rows.push({ nonceHash: `consumed-${index}`, challenge: { expiresAt: Date.now() + 60_000 }, consumed: true })
  }
  await service.createCaptchaChallenge('198.51.100.5', 'login')
  assert.equal(harness.expiredDeleted, 100)
  assert.equal(harness.consumedDeleted, 100)
  for (let attempt = 1; attempt <= 60; attempt += 1) await service.createCaptchaChallenge('198.51.100.6', 'login')
  await assert.rejects(() => service.createCaptchaChallenge('198.51.100.6', 'login'), (error: unknown) => error instanceof AppError && error.code === 'auth_rate_limited')
})

test('auth rate-limit cleanup is bounded and preserves recent or active-lock counters', async () => {
  const harness = captchaHarness(false)
  const service = new RegistrationService(harness.database, runtimeConfigFromEnvironment({ ALTCHA_HMAC_SECRET: 'synthetic-ticket-test-secret' }))
  for (let index = 0; index < 505; index += 1) harness.rateLimitRows.push({ ageDays: 40, locked: false })
  harness.rateLimitRows.push({ ageDays: 30, locked: false }, { ageDays: 40, locked: true })
  await service.createCaptchaChallenge('198.51.100.77', 'login')
  assert.equal(harness.rateLimitRows.length, 7)
  assert.deepEqual(harness.rateLimitRows, [
    ...Array.from({ length: 5 }, () => ({ ageDays: 40, locked: false })),
    { ageDays: 30, locked: false },
    { ageDays: 40, locked: true },
  ])
})

test('hCaptcha and honeypot use the server ticket provider rather than a caller selector', async () => {
  const hcaptchaHarness = captchaHarness(false)
  const hcaptcha = new RegistrationService(hcaptchaHarness.database, runtimeConfigFromEnvironment({ CAPTCHA_PROVIDER: 'hcaptcha', HCAPTCHA_SECRET: 'synthetic-hcaptcha-secret' }))
  const issued = await hcaptcha.createCaptchaChallenge('203.0.113.2', 'registration') as { provider: string; ticket: Record<string, unknown> }
  assert.equal(issued.provider, 'hcaptcha')
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ success: true }), { status: 200 })
  try {
    assert.equal(await hcaptcha.verifyCaptcha({ captchaTicket: issued.ticket, hcaptchaToken: 'synthetic-hcaptcha-response', captchaProvider: 'honeypot', website: '' }, 'registration'), true)
  } finally {
    globalThis.fetch = previousFetch
  }

  const honeypotHarness = captchaHarness(false)
  const honeypot = new RegistrationService(honeypotHarness.database, runtimeConfigFromEnvironment({ CAPTCHA_PROVIDER: 'honeypot' }))
  const honeypotIssued = await honeypot.createCaptchaChallenge('203.0.113.3', 'registration') as { provider: string; ticket: { issuedAt: number } }
  assert.equal(honeypotIssued.provider, 'honeypot')
  const realNow = Date.now
  Date.now = () => honeypotIssued.ticket.issuedAt + 1300
  try {
    assert.equal(await honeypot.verifyCaptcha({ captchaTicket: honeypotIssued.ticket, website: '' }, 'registration'), true)
    assert.equal(await honeypot.verifyCaptcha({ captchaTicket: honeypotIssued.ticket, captchaProvider: 'altcha', captchaProof: '0' }, 'registration'), false)
  } finally {
    Date.now = realNow
  }
})

test('Aliyun verification distinguishes valid negative, positive, and unavailable responses', async () => {
  const harness = captchaHarness(true)
  const runtime = runtimeConfigFromEnvironment({
    ALTCHA_HMAC_SECRET: 'synthetic-ticket-test-secret',
    ALIYUN_CAPTCHA_ACCESS_KEY_ID: 'synthetic-access-id',
    ALIYUN_CAPTCHA_ACCESS_KEY_SECRET: 'synthetic-access-secret',
    ALIYUN_CAPTCHA_SCENE_ID: 'synthetic-scene',
    ALIYUN_CAPTCHA_PREFIX: 'synthetic-prefix',
  })
  const service = new RegistrationService(harness.database, runtime)
  const previousFetch = globalThis.fetch
  const previousWarn = console.warn
  console.warn = () => undefined
  try {
    const newTicket = async () => (await service.createCaptchaChallenge('203.0.113.4', 'login') as { ticket: Record<string, unknown> }).ticket
    const aliyunTicket = await newTicket()
    assert.equal(await service.verifyCaptcha({ captchaTicket: aliyunTicket, captchaProvider: 'honeypot', website: '' }, 'login'), false)
    assert.equal(await service.verifyCaptcha({ captchaTicket: { ...aliyunTicket, provider: 'honeypot' }, captchaProvider: 'honeypot', website: '', formStartedAt: 0 }, 'login'), false)
    const forgedProviderTicket = await newTicket()
    assert.equal(await service.verifyCaptcha({ captchaTicket: forgedProviderTicket, captchaProvider: 'honeypot', website: '' }, 'login'), false)
    globalThis.fetch = async () => new Response(JSON.stringify({ Success: true, Code: 'Success', Result: { VerifyResult: true, VerifyCode: 'T001' } }), { status: 200 })
    assert.equal(await service.verifyCaptcha({ captchaTicket: await newTicket(), aliyunCaptchaToken: 'synthetic-aliyun-param' }, 'login'), true)
    globalThis.fetch = async () => new Response(JSON.stringify({ Success: true, Code: 'Success', Result: { VerifyResult: false, VerifyCode: 'F001' } }), { status: 200 })
    assert.equal(await service.verifyCaptcha({ captchaTicket: await newTicket(), aliyunCaptchaToken: 'synthetic-aliyun-param' }, 'login'), false)
    globalThis.fetch = async () => new Response('upstream unavailable', { status: 503 })
    assert.equal(await service.verifyCaptcha({ captchaTicket: await newTicket(), aliyunCaptchaToken: 'synthetic-aliyun-param' }, 'registration'), false)
    assert.equal(await service.verifyCaptcha({ captchaTicket: await newTicket(), aliyunCaptchaToken: 'synthetic-aliyun-param' }, 'login'), true)
    globalThis.fetch = async () => new Response('invalid client request', { status: 400 })
    assert.equal(await service.verifyCaptcha({ captchaTicket: await newTicket(), aliyunCaptchaToken: 'synthetic-aliyun-param' }, 'login'), false)
    globalThis.fetch = async () => new Response('not-json', { status: 200 })
    assert.equal(await service.verifyCaptcha({ captchaTicket: await newTicket(), aliyunCaptchaToken: 'synthetic-aliyun-param' }, 'registration'), false)
    globalThis.fetch = async () => { throw new Error('synthetic transport error') }
    assert.equal(await service.verifyCaptcha({ captchaTicket: await newTicket(), aliyunCaptchaToken: 'synthetic-aliyun-param' }, 'login'), true)
  } finally {
    globalThis.fetch = previousFetch
    console.warn = previousWarn
  }
})

test('Aliyun verification signs the exact form body and rejects an invalid success envelope', async () => {
  const harness = captchaHarness(true)
  const runtime = runtimeConfigFromEnvironment({
    ALTCHA_HMAC_SECRET: 'synthetic-ticket-test-secret',
    ALIYUN_CAPTCHA_ACCESS_KEY_ID: 'synthetic-access-id',
    ALIYUN_CAPTCHA_ACCESS_KEY_SECRET: 'synthetic-access-secret',
    ALIYUN_CAPTCHA_SCENE_ID: 'synthetic-scene',
    ALIYUN_CAPTCHA_PREFIX: 'synthetic-prefix',
  })
  const service = new RegistrationService(harness.database, runtime)
  const previousFetch = globalThis.fetch
  const previousWarn = console.warn
  let requestUrl = ''
  let requestInit: RequestInit | undefined
  console.warn = () => undefined
  try {
    globalThis.fetch = async (input, init) => {
      requestUrl = String(input)
      requestInit = init
      return new Response(JSON.stringify({ Success: true, Code: 'Success', Result: { VerifyResult: true, VerifyCode: 'T001' } }), { status: 200 })
    }
    const ticket = (await service.createCaptchaChallenge('203.0.113.5', 'login') as { ticket: Record<string, unknown> }).ticket
    assert.equal(await service.verifyCaptcha({ captchaTicket: ticket, aliyunCaptchaToken: 'token+&=✓' }, 'login'), true)
    assert.equal(requestUrl, 'https://captcha.cn-shanghai.aliyuncs.com/')
    assert.ok(requestInit)
    assert.equal(requestInit?.method, 'POST')
    const body = String(requestInit?.body)
    assert.equal(body, 'CaptchaVerifyParam=token%2B%26%3D%E2%9C%93&SceneId=synthetic-scene')
    const headers = requestInit?.headers as Record<string, string>
    const bodyHash = createHash('sha256').update(body).digest('hex')
    assert.equal(headers['content-type'], 'application/x-www-form-urlencoded')
    assert.equal(headers['x-acs-content-sha256'], bodyHash)
    const signedHeaders = 'content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version'
    assert.match(headers.authorization ?? '', new RegExp(`SignedHeaders=${signedHeaders.replaceAll(';', '\\;')},Signature=[0-9a-f]{64}`))
    const canonicalHeaders = [
      `content-type:${headers['content-type']}`,
      'host:captcha.cn-shanghai.aliyuncs.com',
      `x-acs-action:${headers['x-acs-action']}`,
      `x-acs-content-sha256:${headers['x-acs-content-sha256']}`,
      `x-acs-date:${headers['x-acs-date']}`,
      `x-acs-signature-nonce:${headers['x-acs-signature-nonce']}`,
      `x-acs-version:${headers['x-acs-version']}`,
    ].map((line) => `${line}\n`).join('')
    const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${bodyHash}`
    const stringToSign = `ACS3-HMAC-SHA256\n${createHash('sha256').update(canonicalRequest).digest('hex')}`
    const expectedSignature = createHmac('sha256', 'synthetic-access-secret').update(stringToSign).digest('hex')
    assert.match(headers.authorization ?? '', new RegExp(`Signature=${expectedSignature}$`))

    const invalidEnvelopeTicket = (await service.createCaptchaChallenge('203.0.113.5', 'login') as { ticket: Record<string, unknown> }).ticket
    globalThis.fetch = async () => new Response(JSON.stringify({ Success: false, Code: 'InvalidParameter', Result: { VerifyResult: true } }), { status: 200 })
    assert.equal(await service.verifyCaptcha({ captchaTicket: invalidEnvelopeTicket, aliyunCaptchaToken: 'synthetic-token' }, 'login'), false)
  } finally {
    globalThis.fetch = previousFetch
    console.warn = previousWarn
  }
})

test('Aliyun rejects every malformed 200 envelope and redacts structured rejection diagnostics', async () => {
  const harness = captchaHarness(true)
  const runtime = runtimeConfigFromEnvironment({
    ALTCHA_HMAC_SECRET: 'synthetic-ticket-test-secret',
    ALIYUN_CAPTCHA_ACCESS_KEY_ID: 'synthetic-access-id',
    ALIYUN_CAPTCHA_ACCESS_KEY_SECRET: 'synthetic-access-secret',
    ALIYUN_CAPTCHA_SCENE_ID: 'synthetic-scene',
    ALIYUN_CAPTCHA_PREFIX: 'synthetic-prefix',
  })
  const service = new RegistrationService(harness.database, runtime)
  const previousFetch = globalThis.fetch
  const previousWarn = console.warn
  const logs: unknown[][] = []
  const token = 'super-secret-token-123'
  console.warn = (...args: unknown[]) => { logs.push(args) }
  try {
    const malformedEnvelopes: unknown[] = [
      null,
      [],
      {},
      { Success: true, Code: 'Success' },
      { Success: false, Code: 'InvalidParameter', Result: { VerifyResult: true } },
      { Success: true, Code: 'InvalidParameter', Result: { VerifyResult: true } },
      { Success: true, Code: 'Success', Result: null },
      { Success: true, Code: 'Success', Result: [] },
      { Success: true, Code: 'Success', Result: { VerifyResult: 'true' } },
    ]
    for (const envelope of malformedEnvelopes) {
      globalThis.fetch = async () => new Response(JSON.stringify(envelope), { status: 200 })
      const ticket = (await service.createCaptchaChallenge('203.0.113.6', 'login') as { ticket: Record<string, unknown> }).ticket
      assert.equal(await service.verifyCaptcha({ captchaTicket: ticket, aliyunCaptchaToken: token }, 'login'), false)
    }
    globalThis.fetch = async () => new Response('not-json', { status: 200 })
    const invalidJsonTicket = (await service.createCaptchaChallenge('203.0.113.6', 'login') as { ticket: Record<string, unknown> }).ticket
    assert.equal(await service.verifyCaptcha({ captchaTicket: invalidJsonTicket, aliyunCaptchaToken: token }, 'login'), false)

    globalThis.fetch = async () => new Response(JSON.stringify({
      RequestId: 'request-id-1',
      Code: 'RiskRejected',
      Message: `CaptchaVerifyParam=${token} SceneId=synthetic-scene Authorization=synthetic-access-id ticket=ticket-secret email=user@example.com password=password-secret`,
      Success: true,
      Result: { VerifyResult: false, VerifyCode: 'F001' },
    }), { status: 200 })
    const rejectedTicket = (await service.createCaptchaChallenge('203.0.113.6', 'login') as { ticket: Record<string, unknown> }).ticket
    assert.equal(await service.verifyCaptcha({ captchaTicket: rejectedTicket, aliyunCaptchaToken: token }, 'login'), false)

    const diagnostics = JSON.stringify(logs)
    assert.match(diagnostics, /captcha_aliyun_rejected/)
    assert.match(diagnostics, /"purpose":"login"/)
    assert.match(diagnostics, /"verifyResult":false/)
    assert.doesNotMatch(diagnostics, /super-secret-token-123|synthetic-access-id|synthetic-access-secret|synthetic-scene|ticket-secret|user@example\.com|password-secret|Authorization=/)
  } finally {
    globalThis.fetch = previousFetch
    console.warn = previousWarn
  }
})

test('forced Aliyun CAPTCHA fails closed when server credentials are incomplete', async () => {
  const harness = captchaHarness(false)
  const runtime = runtimeConfigFromEnvironment({ CAPTCHA_PROVIDER: 'aliyun_captcha' })
  const service = new RegistrationService(harness.database, runtime)
  const challenge = await service.createCaptchaChallenge('203.0.113.20', 'registration') as {
    provider: string; envConfigured: boolean; ticket: Record<string, unknown>
  }
  assert.equal(challenge.provider, 'aliyun_captcha')
  assert.equal(challenge.envConfigured, false)
  assert.equal(await service.verifyCaptcha({ captchaTicket: challenge.ticket, aliyunCaptchaToken: 'synthetic-response' }, 'registration'), false)
})

test('025 security tables enable RLS and revoke direct Data API role access', async () => {
  const migration = await readFile(fileURLToPath(new URL('../../../database/migrations/025-registration-security-invites.sql', import.meta.url)), 'utf8')
  const tables = [
    'invite_codes', 'invite_code_redemptions', 'email_verification_tokens',
    'auth_rate_limits', 'captcha_challenges', 'platform_settings', 'platform_audit_events',
  ]
  for (const table of tables) {
    assert.match(migration, new RegExp(`alter table sellyond\\.${table} enable row level security`, 'i'), `${table} must enable RLS`)
  }
  assert.match(migration, /revoke all on[\s\S]*?from public, anon, authenticated/i)
  assert.match(migration, /auth_rate_limits_window_expiry_idx[\s\S]*?on sellyond\.auth_rate_limits \(window_started_at, locked_until\)/i)
})
