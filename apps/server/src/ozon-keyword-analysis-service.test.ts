import assert from 'node:assert/strict'
import test from 'node:test'
import type { CapabilityService } from './capability-service.js'
import type { Database } from './db.js'
import { OzonKeywordAnalysisService } from './ozon-keyword-analysis-service.js'
import { parseKeywordSlots } from './ozon-keyword-slots.js'

function harness(options: { canView?: boolean; canEdit?: boolean } = {}) {
  const statements: Array<{ sql: string; values: readonly unknown[] }> = []
  const database = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      statements.push({ sql, values })
      if (sql.includes('from sellyond.channel_accounts')) return { rows: [{ id: 'store-a', account_name: 'Store A' }], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    },
  } as unknown as Database
  const capabilities = {
    require: async (_userId: string, _organizationId: string, capability: string) => {
      if (capability === 'ozon.keyword-analysis.edit' && !options.canEdit) throw new Error('not_authorized')
      if (capability === 'ozon.keyword-analysis.view' && options.canView === false) throw new Error('not_authorized')
      return 'member'
    },
  } as unknown as CapabilityService
  return { service: new OzonKeywordAnalysisService(database, capabilities), statements }
}

test('store discovery requires view capability and is explicitly organization scoped', async () => {
  const { service, statements } = harness({ canView: true })
  assert.deepEqual(await service.stores('user-a', 'org-a'), [{ id: 'store-a', accountName: 'Store A' }])
  assert.match(statements[0]!.sql, /organization_id=\$1 and platform_type='ozon' and status='active'/)
  assert.deepEqual(statements[0]!.values, ['org-a'])
})

test('translation edits require edit capability and persist the human-verified flag within tenant/store scope', async () => {
  const { service, statements } = harness({ canEdit: true })
  assert.deepEqual(await service.saveTranslation('user-a', 'org-a', 'store-a', {
    queryNorm: 'купить чехол', queryRu: 'купить чехол', translation: '购买手机壳', intent: '购买意图',
  }), { ok: true, humanVerified: true })
  const storeLookup = statements[0]!
  const upsert = statements[1]!
  assert.deepEqual(storeLookup.values, ['org-a', 'store-a'])
  assert.match(upsert.sql, /human_verified,updated_at/)
  assert.match(upsert.sql, /human_verified=true/)
  assert.deepEqual(upsert.values.slice(0, 2), ['org-a', 'store-a'])
})

test('slots JSON validation trims and deduplicates values and rejects invalid or oversized input', () => {
  assert.deepEqual(parseKeywordSlots('{"slots":[" слово ","слово","другое"]}'), { values: ['слово', 'другое'], duplicates: 1, count: 2 })
  assert.throws(() => parseKeywordSlots('{'), /invalid_json/)
  assert.throws(() => parseKeywordSlots('{"slots":"not-an-array"}'), /invalid_slots/)
  assert.throws(() => parseKeywordSlots(' '.repeat(1_048_577)), /file_too_large/)
})

test('SKU image lookup is one batched query and returns null for missing or imageless scoped associations', async () => {
  const statements: Array<{ sql: string; values: readonly unknown[] }> = []
  const database = { query: async (sql: string, values: readonly unknown[] = []) => {
    statements.push({ sql, values })
    if (sql.includes('from sellyond.channel_accounts')) return { rows: [{ id: 'store-a', account_name: 'Store A' }], rowCount: 1 }
    if (sql.includes('with requested as')) return { rows: [
      { ozon_sku: 'matched', product_image_url: 'https://images.test/a.png', product_name: '商品 A', offer_id: 'offer-a' },
      { ozon_sku: 'no-image', product_image_url: null, product_name: '商品 B', offer_id: 'offer-b' },
      { ozon_sku: 'other-tenant', product_image_url: null, product_name: null, offer_id: null },
    ], rowCount: 3 }
    return { rows: [], rowCount: 1 }
  } } as unknown as Database
  const capabilities = { require: async () => 'member' } as unknown as CapabilityService
  const service = new OzonKeywordAnalysisService(database, capabilities)
  const result = await service.skuImages('user-a', 'org-a', 'store-a', ['matched', 'no-image', 'other-tenant', 'matched'])
  assert.equal(result.matched?.productImageUrl, 'https://images.test/a.png')
  assert.equal(result['no-image']?.productImageUrl, null)
  assert.equal(result['other-tenant']?.productImageUrl, null)
  assert.match(statements[1]!.sql, /identifier\.organization_id=\$1 and identifier\.channel_account_id=\$2/)
  assert.deepEqual(statements[1]!.values, ['org-a', 'store-a', ['matched', 'no-image', 'other-tenant']])
})

test('trajectory and batch query are scoped to the selected organization and store with deterministic ordered windows', async () => {
  const { service, statements } = harness({ canView: true, canEdit: true })
  await service.trajectory('user-a', 'org-a', 'store-a', 'слово', 'SKU-A')
  await service.batches('user-a', 'org-a', 'store-a', { page: 2, pageSize: 10, sku: 'SKU-A', type: 'title' })
  assert.match(statements.find((item) => item.sql.includes('v_latest_query_window'))!.sql, /organization_id=\$1 and store_id=\$2 and query_norm=\$3/)
  assert.deepEqual(statements.find((item) => item.sql.includes('v_latest_query_window'))!.values, ['org-a', 'store-a', 'слово', 'SKU-A'])
  const batchQuery = statements.find((item) => item.sql.includes('from sellyond.optimization_batches') && item.sql.includes('limit'))!
  assert.match(batchQuery.sql, /organization_id=\$1 and store_id=\$2/)
  assert.equal(batchQuery.values[6], 10)
  assert.equal(batchQuery.values[7], 10)
})

test('keyword detail orders highest search volume first and applies ordered item count as tie-breaker', async () => {
  const { service, statements } = harness({ canView: true })
  await service.overview('user-a', 'org-a', 'store-a', {})
  const detail = statements.find((item) => item.sql.includes('v_latest_query_window'))!
  assert.match(detail.sql, /order by keyword\.ordered_items desc,keyword\.buyers_searched desc,keyword\.query_raw asc/)
  assert.match(detail.sql, /left join sellyond\.dim_term_translations translation on translation\.organization_id=keyword\.organization_id and translation\.store_id=keyword\.store_id and translation\.query_norm=keyword\.query_norm/)
  assert.match(detail.sql, /translation\.zh_translation/)
  assert.match(detail.sql, /translation\.zh_intent_note/)
  assert.match(detail.sql, /keyword\.organization_id=\$1 and keyword\.store_id=\$2/)
})

test('batch create requires edit capability and persists M1 batch fields inside tenant and store scope', async () => {
  const { service, statements } = harness({ canEdit: true })
  await service.createBatch('user-a', 'org-a', 'store-a', {
    batchId: 'batch-a', sku: 'SKU-A', effectiveAt: '2026-12-01T00:00:00Z', type: 'title', changedFields: ['title'],
    targetKeywords: ['слово'], removedKeywords: [], confounders: [], hypothesis: null, reviewNote: null,
  })
  const insert = statements.find((item) => item.sql.includes('insert into sellyond.optimization_batches'))!
  assert.deepEqual(insert.values.slice(0, 4), ['batch-a', 'org-a', 'store-a', 'SKU-A'])
  const denied = harness()
  await assert.rejects(() => denied.service.createBatch('user-a', 'org-a', 'store-a', {
    batchId: 'batch-a', sku: 'SKU-A', effectiveAt: '2026-12-01T00:00:00Z', type: 'title', changedFields: [], targetKeywords: [], removedKeywords: [], confounders: [], hypothesis: null, reviewNote: null,
  }), /not_authorized/)
})

test('translation writes fail closed when edit capability is absent', async () => {
  const { service, statements } = harness({ canEdit: false })
  await assert.rejects(service.saveTranslation('user-a', 'org-a', 'store-a', {
    queryNorm: 'купить чехол', queryRu: 'купить чехол', translation: '购买手机壳', intent: null,
  }), /not_authorized/)
  assert.equal(statements.length, 0)
})
