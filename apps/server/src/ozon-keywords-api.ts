import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { Hono, type Context } from 'hono'
import type { CapabilityService } from './capability-service.js'
import type { Database, Queryable } from './db.js'
import { normalizeRussianQuery, normalizeRussianTokenSet, requestSha256 } from './ozon-keywords-domain.js'

const CONTRACT_VERSION = '1.0.0'
const MAX_BODY_BYTES = 1024 * 1024
const FAILURES = new Set(['AUTH_EXPIRED', 'DOM_CHANGED', 'UPSTREAM_STALE', 'DATA_ANOMALY', 'RATE_LIMITED', 'CAPTCHA', 'NETWORK_ERROR'])
type Scope = { tokenId: string; organizationId: string; storeId: string; storeName: string | null }
type JsonRecord = Record<string, unknown>
type ApiVariables = { ozonKeywordScope: Scope }

/** 返回当前组织与店铺的监控 SKU 和最近 30 日优化 SKU 去重并集。 */
export async function readWatchedSkus(database: Queryable, organizationId: string, storeId: string) {
  const result = await database.query<{ sku: string }>(
    `select sku from sellyond.dim_skus where organization_id=$1 and store_id=$2 and is_watched
     union
     select sku from sellyond.optimization_batches where organization_id=$1 and store_id=$2 and effective_at >= now()-interval '30 days'
     order by sku`, [organizationId, storeId],
  )
  return result.rows.map((row) => row.sku)
}

/** 浏览器会话仍通过现有 capability service 验证组织成员权限，不接受客户端自报租户。 */
export class OzonKeywordAnalysisAuthorization {
  constructor(private readonly capabilities: CapabilityService) {}

  async requireView(userId: string, organizationId: string) {
    return this.capabilities.require(userId, organizationId, 'ozon.keyword-analysis.view')
  }

  async requireEdit(userId: string, organizationId: string) {
    return this.capabilities.require(userId, organizationId, 'ozon.keyword-analysis.edit')
  }

  async requireCollector(userId: string, organizationId: string) {
    return this.capabilities.require(userId, organizationId, 'ozon.keyword-analysis.collector')
  }
}

function hmac(secret: string, token: string) {
  return createHmac('sha256', secret).update(token, 'utf8').digest('hex')
}
function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function validDate(value: unknown) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}
function validIsoDate(value: unknown) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
}
function text(value: unknown) { return typeof value === 'string' ? value : '' }
function nullable(value: unknown) { return value === undefined ? null : value }

/** 采集器凭证按单个组织和店铺独立授权；调用方不可从请求字段扩展此范围。 */
export class OzonKeywordCollectorTokenService {
  private readonly keyVersion: number
  constructor(
    private readonly database: Database,
    private readonly capabilities: CapabilityService,
    private readonly secret: string,
    keyVersion = 1,
  ) { this.keyVersion = keyVersion }

  async issue(userId: string, organizationId: string, storeId: string, expiresAt: string | null = null) {
    await new OzonKeywordAnalysisAuthorization(this.capabilities).requireCollector(userId, organizationId)
    const raw = `ozkc_${randomBytes(32).toString('base64url')}`
    const result = await this.database.query<{ id: string }>(
      `insert into sellyond.ozon_keyword_collector_tokens(organization_id,store_id,token_hash,key_version,expires_at)
       values($1,$2,decode($3,'hex'),$5,$4) returning id`, [organizationId, storeId, hmac(this.secret, raw), expiresAt, this.keyVersion],
    )
    await this.audit(organizationId, userId, result.rows[0]!.id, storeId, 'issued')
    return { id: result.rows[0]!.id, token: raw, keyVersion: this.keyVersion, expiresAt }
  }

  async rotate(userId: string, organizationId: string, tokenId: string, expiresAt: string | null = null) {
    await new OzonKeywordAnalysisAuthorization(this.capabilities).requireCollector(userId, organizationId)
    return this.database.transaction(async (client) => {
      const old = await client.query<{ store_id: string }>(
        `update sellyond.ozon_keyword_collector_tokens set status='rotated',revoked_at=now()
         where id=$1 and organization_id=$2 and status='active' returning store_id`, [tokenId, organizationId],
      )
      if (!old.rowCount) throw new Error('collector_token_not_found')
      const raw = `ozkc_${randomBytes(32).toString('base64url')}`
      const fresh = await client.query<{ id: string }>(
        `insert into sellyond.ozon_keyword_collector_tokens(organization_id,store_id,token_hash,key_version,expires_at,rotated_from_id)
         values($1,$2,decode($3,'hex'),$6,$4,$5) returning id`, [organizationId, old.rows[0]!.store_id, hmac(this.secret, raw), expiresAt, tokenId, this.keyVersion],
      )
      await this.audit(organizationId, userId, fresh.rows[0]!.id, old.rows[0]!.store_id, 'rotated', client)
      return { id: fresh.rows[0]!.id, token: raw, keyVersion: this.keyVersion, expiresAt }
    })
  }

  async revoke(userId: string, organizationId: string, tokenId: string) {
    await new OzonKeywordAnalysisAuthorization(this.capabilities).requireCollector(userId, organizationId)
    const result = await this.database.query<{ store_id: string }>(
      `update sellyond.ozon_keyword_collector_tokens set status='revoked',revoked_at=now()
       where id=$1 and organization_id=$2 and status='active' returning store_id`, [tokenId, organizationId],
    )
    if (!result.rowCount) return false
    await this.audit(organizationId, userId, tokenId, result.rows[0]!.store_id, 'revoked')
    return true
  }

  async list(userId: string, organizationId: string) {
    await new OzonKeywordAnalysisAuthorization(this.capabilities).requireCollector(userId, organizationId)
    const result = await this.database.query(
      `select id,store_id,status,key_version,expires_at,created_at,last_used_at,revoked_at,rotated_from_id
       from sellyond.ozon_keyword_collector_tokens where organization_id=$1 order by created_at desc`, [organizationId],
    )
    return result.rows
  }

  private async audit(organizationId: string, actorUserId: string, tokenId: string, storeId: string, action: string, client: Queryable = this.database) {
    await client.query(
      `insert into sellyond.organization_audit_events(organization_id,actor_user_id,action,subject_type,subject_id,details)
       values($1,$2::uuid,$3,'ozon_keyword_collector_token',$4,$5::jsonb)`,
      [organizationId, actorUserId, `ozon.keyword.collector.${action}`, tokenId, JSON.stringify({ store_id: storeId })],
    )
  }
}

/** v1 路由独立验证 Bearer token 和请求体上限，不复用浏览器 Cookie 会话边界。 */
export function createOzonKeywordsRouter(database: Database, tokenSecret: string, tokenKeyVersion = 1) {
  const api = new Hono<{ Variables: ApiVariables }>()
  function logOperationalError(error: unknown, c: Context<{ Variables: ApiVariables }>) {
    const databaseError = error as Error & { code?: unknown }
    console.error('[ozon_keyword_api_error]', {
      method: c.req.method,
      route: c.req.path.replace(/^\/runs\/[^/]+(?=\/)/, '/runs/:run_id'),
      error_name: databaseError?.name ?? 'unknown',
      error_code: typeof databaseError?.code === 'string' ? databaseError.code : undefined,
    })
  }
  api.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    c.header('X-Contract-Version', CONTRACT_VERSION)
    await next()
  })
  api.onError((error, c) => {
    logOperationalError(error, c)
    return c.json({ error: 'internal_error' }, 500)
  })

  async function readJson(c: Context<{ Variables: ApiVariables }>) {
    const declared = Number(c.req.header('content-length') ?? 0)
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return { tooLarge: true }
    const reader = c.req.raw.body?.getReader()
    if (!reader) return null
    const chunks: Uint8Array[] = []
    let total = 0
    while (true) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.byteLength
      if (total > MAX_BODY_BYTES) {
        await reader.cancel()
        return { tooLarge: true }
      }
      chunks.push(part.value)
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    try { return JSON.parse(new TextDecoder().decode(bytes)) as unknown } catch { return null }
  }

  async function scopeFor(c: Context<{ Variables: ApiVariables }>): Promise<Scope | null> {
    const authorization = c.req.header('authorization') ?? ''
    const match = /^Bearer (ozkc_[A-Za-z0-9_-]{32,80})$/.exec(authorization)
    if (!match || !tokenSecret) return null
    const result = await database.query<{ id: string; organization_id: string; store_id: string; platform_account_name: string | null }>(
      `select t.id,t.organization_id,t.store_id,ca.platform_account_name from sellyond.ozon_keyword_collector_tokens t
       join sellyond.organizations o on o.id=t.organization_id
       join sellyond.channel_accounts ca on ca.id=t.store_id and ca.organization_id=t.organization_id
       where t.token_hash=decode($1,'hex') and t.key_version=$2 and t.status='active' and (t.expires_at is null or t.expires_at>now())
         and o.status='active' limit 1`, [hmac(tokenSecret, match[1]!), tokenKeyVersion],
    )
    const row = result.rows[0]
    if (!row) return null
    void database.query(`update sellyond.ozon_keyword_collector_tokens set last_used_at=now() where id=$1`, [row.id])
      .catch((error: unknown) => logOperationalError(error, c))
    return { tokenId: row.id, organizationId: row.organization_id, storeId: row.store_id, storeName: row.platform_account_name }
  }

  async function requireScope(c: Context<{ Variables: ApiVariables }>) {
    const scope = await scopeFor(c)
    if (!scope) return null
    c.set('ozonKeywordScope', scope)
    return scope
  }
  function getScope(c: Context<{ Variables: ApiVariables }>) { return c.get('ozonKeywordScope') }

  async function audit(scope: Scope, route: string, statusCode: number) {
    await database.query(
      `insert into sellyond.organization_audit_events(organization_id,actor_user_id,action,subject_type,subject_id,details)
       values($1,null,'ozon.keyword.collector.request','ozon_keyword_collector_token',$2,$3::jsonb)`,
      [scope.organizationId, scope.tokenId, JSON.stringify({ store_id: scope.storeId, route, status_code: statusCode })],
    )
  }

  api.get('/health', async (c) => {
    let status = 'ok'
    try { await database.ping() } catch (error) {
      status = 'degraded'
      logOperationalError(error, c)
    }
    return c.json({ status, contract_version: CONTRACT_VERSION, server_time: new Date().toISOString() }, status === 'ok' ? 200 : 503)
  })

  api.use('/jobs/pending', async (c, next) => {
    const scope = await requireScope(c)
    if (!scope) return c.json({ error: 'authentication_required' }, 401)
    await next()
  })
  api.get('/jobs/pending', async (c) => {
    const scope = getScope(c)
    const requested = Number(c.req.query('limit') ?? 20)
    const storeName = c.req.query('store_name')
    if (!Number.isInteger(requested) || requested < 1 || requested > 100
      || (storeName !== undefined && scope.storeName !== null && storeName !== scope.storeName)) return c.json({ error: 'invalid_input' }, 400)
    const jobs = await database.transaction(async (client) => {
      const picked = await client.query<{ job_id: string; sku: string; query_raw: string; region: string; priority: number }>(
        `select job_id,sku,query_raw,region,priority from sellyond.serp_check_jobs
         where organization_id=$1 and store_id=$2 and status='PENDING' and scheduled_for<=current_date
         order by priority desc,scheduled_for,created_at limit $3 for update skip locked`, [scope.organizationId, scope.storeId, requested],
      )
      if (picked.rowCount) await client.query(`update sellyond.serp_check_jobs set status='DISPATCHED' where organization_id=$1 and store_id=$2 and job_id=any($3::text[]) and status='PENDING'`, [scope.organizationId, scope.storeId, picked.rows.map((row) => row.job_id)])
      return picked
    })
    const watchSkus = await readWatchedSkus(database, scope.organizationId, scope.storeId)
    // store_name is accepted only as a legacy consistency hint and never determines scope.
    await audit(scope, c.req.path, 200)
    return c.json({ watch_skus: watchSkus, serp_jobs: jobs.rows })
  })

  async function post(route: string, handler: (scope: Scope, body: JsonRecord, client: Queryable, params: Record<string, string>) => Promise<{ status: number; body: JsonRecord; rawBody?: string }>) {
    api.post(route, async (c) => {
      const scope = await requireScope(c)
      if (!scope) return c.json({ error: 'authentication_required' }, 401)
      const body = await readJson(c)
      if (isRecord(body) && body.tooLarge === true) return c.json({ error: 'request_too_large' }, 413)
      if (!isRecord(body)) return c.json({ error: 'invalid_json' }, 400)
      const key = c.req.header('idempotency-key')
      if (!key || key.length < 8 || key.length > 128 || key !== body.idempotency_key) return c.json({ error: 'invalid_idempotency_key' }, 400)
      if (body.schema_version !== CONTRACT_VERSION) return c.json({ error: 'unsupported_schema_version' }, 400)
      const requestHash = requestSha256(body)
      const endpoint = c.req.path
      const result = await database.transaction(async (client) => {
        await client.query(`select pg_advisory_xact_lock(hashtextextended($1,0))`, [`${scope.organizationId}:${scope.storeId}:${endpoint}:${key}`])
        await client.query(`delete from sellyond.idempotency_keys where organization_id=$1 and store_id=$2 and endpoint=$3 and idempotency_key=$4 and expires_at<=now()`,
          [scope.organizationId, scope.storeId, endpoint, key])
        const prior = await client.query<{ request_sha256: string; status_code: number; response_body: string }>(
          `select request_sha256,status_code,response_body from sellyond.idempotency_keys
           where organization_id=$1 and store_id=$2 and endpoint=$3 and idempotency_key=$4 and expires_at>now() for update`,
          [scope.organizationId, scope.storeId, endpoint, key],
        )
        if (prior.rowCount) {
          if (prior.rows[0]!.request_sha256 !== requestHash) return { status: 409, body: { error: 'idempotency_conflict' } }
          return { status: prior.rows[0]!.status_code, body: JSON.parse(prior.rows[0]!.response_body) as JsonRecord, rawBody: prior.rows[0]!.response_body }
        }
        const response = await handler(scope, body, client, c.req.param())
        await client.query(
          `insert into sellyond.idempotency_keys(organization_id,store_id,endpoint,idempotency_key,request_sha256,status_code,response_body)
           values($1,$2,$3,$4,$5,$6,$7)`,
          [scope.organizationId, scope.storeId, endpoint, key, requestHash, response.status, JSON.stringify(response.body)],
        )
        return response
      })
      await audit(scope, endpoint, result.status)
      return c.body(result.rawBody ?? JSON.stringify(result.body), result.status as 200 | 207 | 400 | 404 | 409, { 'Content-Type': 'application/json; charset=UTF-8' })
    })
  }

  post('/runs', async (scope, body, client) => {
    if (!['daily_full', 'sku_only', 'serp_only'].includes(text(body.source_type)) || !validIsoDate(body.snapshot_date)
      || !validDate(body.started_at) || typeof body.collector_version !== 'string') return { status: 400, body: { error: 'invalid_input' } }
    if (scope.storeName !== null && body.store_name !== scope.storeName) return { status: 400, body: { error: 'store_name_mismatch' } }
    const runId = `run_${randomUUID().replaceAll('-', '')}`
    await client.query(
      `insert into sellyond.collection_runs(run_id,organization_id,store_id,source_type,snapshot_date,collector_version,started_at)
       values($1,$2,$3,$4,$5,$6,$7)`, [runId, scope.organizationId, scope.storeId, body.source_type, body.snapshot_date, body.collector_version, body.started_at],
    )
    return { status: 200, body: { run_id: runId, status: 'RUNNING', server_time: new Date().toISOString() } }
  })

  async function findRun(client: Queryable, scope: Scope, runId: string) {
    return client.query(`select 1 from sellyond.collection_runs where run_id=$1 and organization_id=$2 and store_id=$3`, [runId, scope.organizationId, scope.storeId])
  }
  async function upsertSku(client: Queryable, scope: Scope, row: JsonRecord) {
    await client.query(
      `insert into sellyond.dim_skus(organization_id,store_id,sku,offer_id,product_name,listing_status,updated_at)
       values($1,$2,$3,$4,$5,$6,now()) on conflict(organization_id,store_id,sku) do update
       set offer_id=excluded.offer_id,product_name=excluded.product_name,listing_status=excluded.listing_status,updated_at=now()`,
      [scope.organizationId, scope.storeId, row.sku, nullable(row.offer_id), row.product_name ?? '', row.listing_status ?? 'unknown'],
    )
  }
  post('/runs/:run_id/sku-snapshots', async (scope, body, client, params) => {
    const runId = params.run_id
    if (typeof runId !== 'string' || !(await findRun(client, scope, runId)).rowCount) return { status: 404, body: { error: 'run_not_found' } }
    if (!validIsoDate(body.window_start) || !validIsoDate(body.window_end) || !validDate(body.captured_at) || !Array.isArray(body.rows) || body.rows.length > 200) return { status: 400, body: { error: 'invalid_input' } }
    let accepted = 0; let deduped = 0; const errors: JsonRecord[] = []
    for (const [index, item] of body.rows.entries()) {
      if (!isRecord(item) || typeof item.sku !== 'string' || !Number.isInteger(item.buyers_searched) || !Number.isInteger(item.ordered_items)) {
        errors.push({ row_index: index, field: 'row', reason: 'required_fields' }); continue
      }
      const savepoint = `sku_row_${index}`
      await client.query(`savepoint ${savepoint}`)
      try {
        await upsertSku(client, scope, item)
        const inserted = await client.query(
          `insert into sellyond.fact_sku_window_snapshot(organization_id,store_id,run_id,sku,period_days,window_start,window_end,buyers_searched,buyers_seen,avg_position,search_to_card_cvr,search_to_order_cvr,ordered_items,ordered_items_wow_pct,ordered_amount_cny,ordered_amount_wow_pct,captured_at)
           values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) on conflict do nothing returning id`,
          [scope.organizationId,scope.storeId,runId,item.sku,body.period_days ?? 7,body.window_start,body.window_end,item.buyers_searched,nullable(item.buyers_seen),nullable(item.avg_position),nullable(item.search_to_card_cvr),nullable(item.search_to_order_cvr),item.ordered_items,nullable(item.ordered_items_wow_pct),nullable(item.ordered_amount_cny),nullable(item.ordered_amount_wow_pct),body.captured_at],
        )
        if (inserted.rowCount) accepted++; else deduped++
        await client.query(`release savepoint ${savepoint}`)
      } catch {
        await client.query(`rollback to savepoint ${savepoint}`)
        await client.query(`release savepoint ${savepoint}`)
        errors.push({ row_index: index, field: 'row', reason: 'constraint_violation' })
      }
    }
    return { status: errors.length ? 207 : 200, body: { accepted_count: accepted, deduped_count: deduped, rejected_count: errors.length, errors } }
  })

  post('/runs/:run_id/query-snapshots', async (scope, body, client, params) => {
    const runId = params.run_id ?? ''
    if (!runId || !(await findRun(client, scope, runId)).rowCount) return { status: 404, body: { error: 'run_not_found' } }
    if (typeof body.sku !== 'string' || !validIsoDate(body.window_start) || !validIsoDate(body.window_end) || !validDate(body.captured_at) || !Array.isArray(body.rows) || body.rows.length > 200) return { status: 400, body: { error: 'invalid_input' } }
    let accepted = 0; let deduped = 0; const errors: JsonRecord[] = []
    for (const [index, item] of body.rows.entries()) {
      if (!isRecord(item) || typeof item.query_raw !== 'string' || !Number.isInteger(item.buyers_searched) || !Number.isInteger(item.ordered_items) || !Number.isInteger(item.rank_in_table)) {
        errors.push({ row_index: index, field: 'row', reason: 'required_fields' }); continue
      }
      const savepoint = `query_row_${index}`
      await client.query(`savepoint ${savepoint}`)
      try {
        const queryNorm = normalizeRussianQuery(item.query_raw)
        const inserted = await client.query(
          `insert into sellyond.fact_query_window_snapshot(organization_id,store_id,run_id,sku,period_days,window_start,window_end,is_summary_row,rank_in_table,query_raw,query_norm,token_set_norm,buyers_searched,buyers_seen,avg_position,search_to_card_cvr,search_to_order_cvr,ordered_items,ordered_items_wow_pct,ordered_amount_cny,captured_at)
           values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) on conflict do nothing returning id`,
          [scope.organizationId,scope.storeId,runId,body.sku,body.period_days ?? 7,body.window_start,body.window_end,item.is_summary_row,item.rank_in_table,item.query_raw,queryNorm,normalizeRussianTokenSet(item.query_raw),item.buyers_searched,nullable(item.buyers_seen),nullable(item.avg_position),nullable(item.search_to_card_cvr),nullable(item.search_to_order_cvr),item.ordered_items,nullable(item.ordered_items_wow_pct),nullable(item.ordered_amount_cny),body.captured_at],
        )
        if (inserted.rowCount) accepted++; else deduped++
        await client.query(`release savepoint ${savepoint}`)
      } catch {
        await client.query(`rollback to savepoint ${savepoint}`)
        await client.query(`release savepoint ${savepoint}`)
        errors.push({ row_index: index, field: 'row', reason: 'constraint_violation' })
      }
    }
    return { status: errors.length ? 207 : 200, body: { accepted_count: accepted, deduped_count: deduped, rejected_count: errors.length, errors } }
  })

  post('/runs/:run_id/serp-checks', async (scope, body, client, params) => {
    const runId = params.run_id ?? ''; const own = body.own_result
    if (!runId || !(await findRun(client, scope, runId)).rowCount) return { status: 404, body: { error: 'run_not_found' } }
    if (!isRecord(own) || typeof body.target_sku !== 'string' || typeof body.query_raw !== 'string' || !validDate(body.checked_at)
      || (Array.isArray(body.competitors_top10) && body.competitors_top10.length > 10)) return { status: 400, body: { error: 'invalid_input' } }
    let insertedCount = 0
    try {
      const norm = normalizeRussianQuery(body.query_raw)
      const inserted = await client.query(
        `insert into sellyond.fact_serp_check(organization_id,store_id,run_id,job_id,target_sku,query_norm,query_raw,region,platform,checked_at,found_in_top_n,rank_pos,has_warning,warning_text,relevance_score,ad_status,cpc_bid_cny,price_cny,rating,review_count,competitors_json)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb) on conflict do nothing returning id`,
        [scope.organizationId,scope.storeId,runId,nullable(body.job_id),body.target_sku,norm,body.query_raw,body.region ?? 'Москва',body.platform ?? 'main',body.checked_at,own.found_in_top_n,nullable(own.rank_pos),own.has_warning ?? false,nullable(own.warning_text),nullable(own.relevance_score),nullable(own.ad_status),nullable(own.cpc_bid_cny),nullable(own.price_cny),nullable(own.rating),nullable(own.review_count),JSON.stringify(Array.isArray(body.competitors_top10) ? body.competitors_top10 : [])],
      )
      insertedCount = inserted.rowCount ?? 0
      if (typeof body.job_id === 'string') {
        await client.query(
          `update sellyond.serp_check_jobs set status='DONE' where job_id=$1 and organization_id=$2 and store_id=$3 and status in ('PENDING','DISPATCHED')`,
          [body.job_id, scope.organizationId, scope.storeId],
        )
      }
    } catch { return { status: 207, body: { accepted_count: 0, deduped_count: 0, rejected_count: 1, errors: [{ row_index: 0, field: 'row', reason: 'constraint_violation' }] } } }
    return { status: 200, body: { accepted_count: insertedCount ? 1 : 0, deduped_count: insertedCount ? 0 : 1, rejected_count: 0, errors: [] } }
  })

  post('/runs/:run_id/finish', async (scope, body, client, params) => {
    const runId = params.run_id ?? ''
    if (!runId || !['SUCCEEDED','PARTIAL','FAILED'].includes(text(body.status)) || !validDate(body.finished_at) || !isRecord(body.stats)) return { status: 400, body: { error: 'invalid_input' } }
    if (body.failure_code !== null && body.failure_code !== undefined && !FAILURES.has(text(body.failure_code))) return { status: 400, body: { error: 'invalid_failure_code' } }
    const result = await client.query(
      `update sellyond.collection_runs set status=$4,finished_at=$5,failure_code=$6,error_summary=$7,stats_json=$8::jsonb
       where run_id=$1 and organization_id=$2 and store_id=$3 and status='RUNNING' returning run_id`,
      [runId,scope.organizationId,scope.storeId,body.status,body.finished_at,nullable(body.failure_code),nullable(body.error_summary),JSON.stringify(body.stats)],
    )
    if (!result.rowCount) return { status: 404, body: { error: 'run_not_found' } }
    return { status: 200, body: { run_id: runId, status: body.status, views_refreshed: true } }
  })

  post('/translations/upsert', async (scope, body, client) => {
    if (!Array.isArray(body.items) || body.items.length > 200) return { status: 400, body: { error: 'invalid_input' } }
    let accepted = 0; let deduped = 0; const errors: JsonRecord[] = []
    for (const [index, item] of body.items.entries()) {
      if (!isRecord(item) || typeof item.query_sample_ru !== 'string' || typeof item.zh_translation !== 'string' || typeof item.query_norm !== 'string') { errors.push({ row_index:index,field:'item',reason:'required_fields' }); continue }
      const normalized = normalizeRussianQuery(item.query_sample_ru)
      if (normalized !== item.query_norm) { errors.push({ row_index:index,field:'query_norm',reason:'normalization_mismatch' }); continue }
      const savepoint = `translation_row_${index}`
      await client.query(`savepoint ${savepoint}`)
      try {
      const result = await client.query(
        `insert into sellyond.dim_term_translations(organization_id,store_id,query_norm,query_sample_ru,token_set_norm,zh_translation,zh_intent_note,human_verified)
         values($1,$2,$3,$4,$5,$6,$7,false) on conflict(organization_id,store_id,query_norm) do update
         set query_sample_ru=excluded.query_sample_ru,token_set_norm=excluded.token_set_norm,zh_translation=excluded.zh_translation,zh_intent_note=excluded.zh_intent_note,updated_at=now()
         where not sellyond.dim_term_translations.human_verified returning query_norm`,
        [scope.organizationId,scope.storeId,item.query_norm,item.query_sample_ru,normalizeRussianTokenSet(item.query_sample_ru),item.zh_translation,nullable(item.zh_intent_note)],
      )
      if (result.rowCount) accepted++; else deduped++
        await client.query(`release savepoint ${savepoint}`)
      } catch {
        await client.query(`rollback to savepoint ${savepoint}`)
        await client.query(`release savepoint ${savepoint}`)
        errors.push({ row_index: index, field: 'item', reason: 'constraint_violation' })
      }
    }
    return { status: errors.length ? 207 : 200, body: { accepted_count: accepted, deduped_count: deduped, rejected_count: errors.length, errors } }
  })

  post('/optimization-batches', async (scope, body, client) => {
    if (typeof body.sku !== 'string' || !validDate(body.effective_at) || !['title','tags','description','price_promo','mixed'].includes(text(body.batch_type)) || !Array.isArray(body.changed_fields)) return { status: 400, body: { error: 'invalid_input' } }
    const batchId = typeof body.batch_id === 'string' && body.batch_id ? body.batch_id : `batch_${randomUUID().replaceAll('-', '')}`
    await client.query(
      `insert into sellyond.optimization_batches(batch_id,organization_id,store_id,sku,effective_at,batch_type,changed_fields,target_keywords_json,removed_keywords_json,confounder_flags,hypothesis)
       values($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11)`,
      [batchId,scope.organizationId,scope.storeId,body.sku,body.effective_at,body.batch_type,body.changed_fields,JSON.stringify(body.target_keywords ?? []),JSON.stringify(body.removed_keywords ?? []),body.confounder_flags ?? [],nullable(body.hypothesis)],
    )
    return { status: 200, body: { batch_id: batchId, status: 'registered' } }
  })

  return api
}
