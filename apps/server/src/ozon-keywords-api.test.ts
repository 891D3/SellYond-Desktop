import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { createOzonKeywordsRouter, OzonKeywordCollectorTokenService } from './ozon-keywords-api.js'
import { canonicalJson, normalizeRussianQuery, normalizeRussianTokenSet, requestSha256 } from './ozon-keywords-domain.js'

type FakeResponse = { rows: Record<string, unknown>[]; rowCount: number }

function fakeDatabase() {
  const replay = new Map<string, { request_sha256: string; status_code: number; response_body: string }>()
  const runRows = new Map<string, boolean>()
  const runInsertScopes: unknown[][] = []
  const statements: { sql: string; values: readonly unknown[] }[] = []
  const duplicateFacts = new Set<string>()
  let factInsertCount = 0
  const query = async (sql: string, values: readonly unknown[] = []): Promise<FakeResponse> => {
    statements.push({ sql, values })
    if (sql.includes('from sellyond.ozon_keyword_collector_tokens t')) return { rows: [{ id: 'token-id', organization_id: 'org-id', store_id: 'store-id', platform_account_name: 'DemoStore' }], rowCount: 1 }
    if (sql.includes('select request_sha256,status_code,response_body')) {
      const key = `${values[0]}:${values[1]}:${values[2]}:${values[3]}`
      const found = replay.get(key)
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 }
    }
    if (sql.includes('insert into sellyond.idempotency_keys')) {
      replay.set(`${values[0]}:${values[1]}:${values[2]}:${values[3]}`, {
        request_sha256: String(values[4]), status_code: Number(values[5]), response_body: String(values[6]),
      })
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('from sellyond.collection_runs where')) return { rows: [{ '?column?': 1 }], rowCount: 1 }
    if (sql.includes('insert into sellyond.collection_runs')) { runInsertScopes.push([...values]); return { rows: [], rowCount: 1 } }
    if (sql.includes('update sellyond.collection_runs set')) return { rows: [{ run_id: values[0] }], rowCount: 1 }
    if (sql.includes('insert into sellyond.dim_skus')) return { rows: [], rowCount: 1 }
    if (sql.includes('insert into sellyond.fact_sku_window_snapshot')) { factInsertCount++; return { rows: [{ id: factInsertCount }], rowCount: 1 } }
    if ([...duplicateFacts].some((table) => sql.includes(`insert into sellyond.${table}`))) return { rows: [], rowCount: 0 }
    return { rows: [], rowCount: 1 }
  }
  const database = {
    query,
    ping: async () => undefined,
    transaction: async <T>(callback: (client: { query: typeof query }) => Promise<T>) => callback({ query }),
  }
  return { database, runRows, replay, runInsertScopes, statements, duplicateFacts }
}

function fixture(file: string) {
  return readFile(new URL(`../../../contract/fixtures/${file}`, import.meta.url), 'utf8').then((source) => JSON.parse(source) as Record<string, unknown>)
}

test('Russian query normalizer implements version 1 NFC, ё mapping, whitespace, and token set rules', () => {
  assert.equal(normalizeRussianQuery('  Ёлка\tНА   улице  '), 'елка на улице')
  assert.equal(normalizeRussianTokenSet('На столе стол на'), 'стол столе')
  assert.equal(requestSha256({ b: 2, a: 1 }), requestSha256({ a: 1, b: 2 }))
  assert.equal(canonicalJson({ z: 'я', a: [2, 1] }), '{"a":[2,1],"z":"я"}')
})

test('six authoritative golden fixtures are valid JSON and match the OpenAPI route set', async () => {
  const files = ['01_run_start.json', '02_sku_snapshots.json', '03_query_snapshots_ru_utf8.json', '04_serp_check.json', '05_run_finish_partial.json', '06_run_finish_auth_expired.json']
  const fixtures = await Promise.all(files.map(fixture))
  assert.equal(fixtures.length, 6)
  assert.equal(fixtures[2]!.schema_version, '1.0.0')
  assert.equal((fixtures[2]!.rows as Record<string, unknown>[])[1]!.query_raw, 'скатерть на стол')
  assert.equal(fixtures[5]!.failure_code, 'AUTH_EXPIRED')
  const openapi = await readFile(new URL('../../../contract/openapi.yaml', import.meta.url), 'utf8')
  for (const path of ['/health:', '/jobs/pending:', '/runs:', '/runs/{run_id}/sku-snapshots:', '/runs/{run_id}/query-snapshots:', '/runs/{run_id}/serp-checks:', '/runs/{run_id}/finish:', '/translations/upsert:', '/optimization-batches:']) assert.ok(openapi.includes(path), `missing ${path}`)
})

test('collector router returns 409 for an idempotency key reused with a changed canonical request', async () => {
  const { database } = fakeDatabase()
  const app = createOzonKeywordsRouter(database as never, 'test-secret')
  const body = await fixture('01_run_start.json')
  const headers = { authorization: 'Bearer ozkc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'content-type': 'application/json', 'idempotency-key': String(body.idempotency_key) }
  const first = await app.request('/runs', { method: 'POST', headers, body: JSON.stringify(body) })
  assert.equal(first.status, 200)
  const firstBody = await first.text()
  const repeated = await app.request('/runs', { method: 'POST', headers, body: JSON.stringify(body) })
  assert.equal(repeated.status, 200)
  assert.equal(await repeated.text(), firstBody)
  const changed = { ...body, snapshot_date: '2026-12-28' }
  const replay = await app.request('/runs', { method: 'POST', headers, body: JSON.stringify(changed) })
  assert.equal(replay.status, 409)
  assert.equal((await replay.json() as { error: string }).error, 'idempotency_conflict')
})

test('run tenant and store scope come from the Bearer token even when body sends foreign identifiers', async () => {
  const { database, runInsertScopes } = fakeDatabase()
  const app = createOzonKeywordsRouter(database as never, 'test-secret')
  const body: Record<string, unknown> = { ...(await fixture('01_run_start.json')), organization_id: 'foreign-org', store_id: 'foreign-store' }
  const response = await app.request('/runs', {
    method: 'POST', headers: { authorization: 'Bearer ozkc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'content-type': 'application/json', 'idempotency-key': String(body.idempotency_key) }, body: JSON.stringify(body),
  })
  assert.equal(response.status, 200)
  assert.equal(runInsertScopes[0]![1], 'org-id')
  assert.equal(runInsertScopes[0]![2], 'store-id')
})

test('collector router returns 207 when one SKU row fails validation while valid rows are accepted', async () => {
  const { database } = fakeDatabase()
  const app = createOzonKeywordsRouter(database as never, 'test-secret')
  const body = await fixture('02_sku_snapshots.json')
  const partial = { ...body, idempotency_key: 'chunk_partial_123', rows: [{ sku: 'valid-1', buyers_searched: 2, ordered_items: 0 }, { sku: 'invalid-2', ordered_items: -1 }] }
  const response = await app.request('/runs/run_example/sku-snapshots', {
    method: 'POST', headers: { authorization: 'Bearer ozkc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'content-type': 'application/json', 'idempotency-key': String(partial.idempotency_key) }, body: JSON.stringify(partial),
  })
  assert.equal(response.status, 207)
  assert.deepEqual(await response.json(), { accepted_count: 1, deduped_count: 0, rejected_count: 1, errors: [{ row_index: 1, field: 'row', reason: 'required_fields' }] })
})

test('all authenticated v1 route shapes write redacted JSONB request audits; health stays unscoped', async () => {
  const { database, statements } = fakeDatabase()
  const app = createOzonKeywordsRouter(database as never, 'test-secret')
  const health = await app.request('/health')
  assert.equal(health.status, 200)

  const pending = await app.request('/jobs/pending', { headers: { authorization: 'Bearer ozkc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } })
  assert.equal(pending.status, 200)
  const watchQuery = statements.find((item) => item.sql.includes('from sellyond.dim_skus') && item.sql.includes('optimization_batches'))!
  assert.match(watchQuery.sql, /union\s+select sku from sellyond\.optimization_batches/)
  assert.match(watchQuery.sql, /organization_id=\$1 and store_id=\$2 and effective_at >= now\(\)-interval '30 days'/)
  assert.deepEqual(watchQuery.values, ['org-id', 'store-id'])
  const common = { schema_version: '1.0.0', idempotency_key: '', }
  const postJson = async (path: string, body: Record<string, unknown>) => {
    const requestBody = { ...common, ...body }
    requestBody.idempotency_key = `route_test_${path.replace(/[^a-z]+/gi, '').slice(-10).padEnd(10, 'x')}`
    return app.request(path, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ozkc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        'content-type': 'application/json',
        'idempotency-key': requestBody.idempotency_key,
      },
      body: JSON.stringify(requestBody),
    })
  }
  const start = await postJson('/runs', { source_type: 'sku_only', snapshot_date: '2026-12-27', collector_version: 'test', started_at: '2026-12-27T00:00:00Z', store_name: 'DemoStore' })
  assert.equal(start.status, 200)
  const sku = await postJson('/runs/run_example/sku-snapshots', { window_start: '2026-12-20', window_end: '2026-12-27', captured_at: '2026-12-27T00:00:00Z', rows: [] })
  assert.equal(sku.status, 200)
  const query = await postJson('/runs/run_example/query-snapshots', { sku: 'sku-1', window_start: '2026-12-20', window_end: '2026-12-27', captured_at: '2026-12-27T00:00:00Z', rows: [] })
  assert.equal(query.status, 200)
  const serp = await postJson('/runs/run_example/serp-checks', { target_sku: 'sku-1', query_raw: 'тест', checked_at: '2026-12-27T00:00:00Z', own_result: { found_in_top_n: true }, competitors_top10: [] })
  assert.equal(serp.status, 200)
  const finish = await postJson('/runs/run_example/finish', { status: 'SUCCEEDED', finished_at: '2026-12-27T00:00:00Z', stats: {} })
  assert.equal(finish.status, 200)
  const translations = await postJson('/translations/upsert', { items: [] })
  assert.equal(translations.status, 200)
  const optimization = await postJson('/optimization-batches', { sku: 'sku-1', effective_at: '2026-12-27T00:00:00Z', batch_type: 'title', changed_fields: [] })
  assert.equal(optimization.status, 200)

  const requestAudits = statements.filter(({ sql }) => sql.includes("'ozon.keyword.collector.request'"))
  assert.equal(requestAudits.length, 8)
  const auditedRoutes: string[] = []
  for (const { sql, values } of requestAudits) {
    assert.match(sql, /actor_user_id/)
    assert.match(sql, /\$3::jsonb/)
    assert.doesNotMatch(sql, /jsonb_build_object/)
    const details = JSON.parse(String(values[2])) as Record<string, unknown>
    assert.deepEqual(details.store_id, 'store-id')
    assert.deepEqual(details.status_code, 200)
    assert.equal(typeof details.route, 'string')
    auditedRoutes.push(details.route as string)
  }
  assert.deepEqual(auditedRoutes.sort(), [
    '/jobs/pending', '/runs', '/runs/run_example/finish', '/runs/run_example/query-snapshots',
    '/runs/run_example/serp-checks', '/runs/run_example/sku-snapshots', '/translations/upsert', '/optimization-batches',
  ].sort())
})

test('token lifecycle audit binds the authenticated actor and typed JSONB details', async () => {
  const statements: { sql: string; values: readonly unknown[] }[] = []
  let issuedId = 'token-issued'
  const query = async (sql: string, values: readonly unknown[] = []): Promise<FakeResponse> => {
    statements.push({ sql, values })
    if (sql.includes('insert into sellyond.ozon_keyword_collector_tokens')) return { rows: [{ id: issuedId }], rowCount: 1 }
    if (sql.includes('update sellyond.ozon_keyword_collector_tokens') && sql.includes('returning store_id')) return { rows: [{ store_id: 'store-id' }], rowCount: 1 }
    return { rows: [], rowCount: 1 }
  }
  const database = { query, transaction: async <T>(callback: (client: { query: typeof query }) => Promise<T>) => callback({ query }) }
  const capabilities = { require: async () => undefined }
  const service = new OzonKeywordCollectorTokenService(database as never, capabilities as never, 'unit-secret')
  await service.issue('actor-id', 'org-id', 'store-id')
  issuedId = 'token-rotated'
  await service.rotate('actor-id', 'org-id', 'token-issued')
  await service.revoke('actor-id', 'org-id', 'token-rotated')
  await service.list('actor-id', 'org-id')
  const audits = statements.filter(({ sql }) => sql.includes('insert into sellyond.organization_audit_events'))
  assert.equal(audits.length, 3)
  for (const { sql, values } of audits) {
    assert.match(sql, /actor_user_id/)
    assert.match(sql, /\$2::uuid/)
    assert.match(sql, /\$5::jsonb/)
    assert.equal(values[1], 'actor-id')
    assert.deepEqual(JSON.parse(String(values[4])), { store_id: 'store-id' })
  }
})

test('v1 operational error log includes route and PostgreSQL code without request secrets or error text', async () => {
  const operationalError = Object.assign(new Error('request credential secret must never be logged'), { code: '42P18' })
  const database = {
    query: async (sql: string) => {
      if (sql.includes('from sellyond.ozon_keyword_collector_tokens t')) return { rows: [{ id: 'token-id', organization_id: 'org-id', store_id: 'store-id', platform_account_name: 'DemoStore' }], rowCount: 1 }
      if (sql.includes('set last_used_at=now()')) return { rows: [], rowCount: 1 }
      if (sql.includes('from sellyond.serp_check_jobs')) throw operationalError
      throw operationalError
    },
    ping: async () => undefined,
    transaction: async () => { throw operationalError },
  }
  const app = createOzonKeywordsRouter(database as never, 'test-secret')
  const messages: unknown[] = []
  const originalError = console.error
  console.error = (...args: unknown[]) => messages.push(args)
  try {
    const response = await app.request('/jobs/pending', { headers: { authorization: 'Bearer ozkc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } })
    assert.equal(response.status, 500)
  } finally {
    console.error = originalError
  }
  const logged = JSON.stringify(messages)
  assert.match(logged, /ozon_keyword_api_error/)
  assert.match(logged, /42P18/)
  assert.match(logged, /jobs\/pending/)
  assert.doesNotMatch(logged, /request credential secret|ozkc_[A-Za-z0-9_-]+|test-secret/)
})

test('query and SERP natural-key conflicts return 200 deduped responses', async () => {
  const { database, duplicateFacts } = fakeDatabase()
  duplicateFacts.add('fact_query_window_snapshot')
  duplicateFacts.add('fact_serp_check')
  const app = createOzonKeywordsRouter(database as never, 'test-secret')
  const send = (path: string, idempotencyKey: string, body: Record<string, unknown>) => app.request(path, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ozkc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify({ schema_version: '1.0.0', idempotency_key: idempotencyKey, ...body }),
  })
  const query = await send('/runs/run_example/query-snapshots', 'query_duplicate_1', {
    sku: 'sku-1', window_start: '2026-12-20', window_end: '2026-12-27', captured_at: '2026-12-27T00:00:00Z',
    rows: [{ query_raw: 'Ёлка', buyers_searched: 1, ordered_items: 0, rank_in_table: 1, is_summary_row: false }],
  })
  assert.equal(query.status, 200)
  assert.deepEqual(await query.json(), { accepted_count: 0, deduped_count: 1, rejected_count: 0, errors: [] })
  const serp = await send('/runs/run_example/serp-checks', 'serp_duplicate_1', {
    target_sku: 'sku-1', query_raw: 'Ёлка', checked_at: '2026-12-27T00:00:00Z', own_result: { found_in_top_n: true }, competitors_top10: [],
  })
  assert.equal(serp.status, 200)
  assert.deepEqual(await serp.json(), { accepted_count: 0, deduped_count: 1, rejected_count: 0, errors: [] })
})
