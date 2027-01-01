import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SESSION_COOKIE } from './auth-service.js'
import { createApp } from './app.js'
import { runtimeConfigFromEnvironment } from './config.js'
import type { Database, Queryable } from './db.js'
import type { CapabilityService } from './capability-service.js'
import type { CatalogService } from './catalog-service.js'
import { AppError } from './errors.js'
import { ProcurementService } from './procurement-service.js'

test('purchase listing requires tenant view capability and uses the approved tab/date/attribute filters', async () => {
  const queries: Array<{ sql: string; values: readonly unknown[] }> = []
  const database = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      queries.push({ sql, values })
      if (sql.includes('information_schema.columns') && sql.includes('sku_link_status')) return { rows: [{ present: false }], rowCount: 1 }
      if (sql.includes('information_schema.columns')) return { rows: [{ present: false }], rowCount: 1 }
      if (sql.includes('count(*) filter')) return { rows: [{ all_count: '6', unclassified_count: '3', unclassified_order_count: '1', pending_sku_count: '2', in_transit_count: '2', total_count: '1', order_count: '1', latest_import_at: new Date('2026-12-15T10:30:00.000Z') }], rowCount: 1 }
      return { rows: [{
        id: 'line-a', order_code: 'PO20261215-000001', external_order_id: 'external-order-a', supplier_name_snapshot: 'synthetic supplier',
        source_order_status: '等待卖家发货', source_order_closed: false, status: 'open', logistics_company: null, tracking_number: null, ordered_at: null, line_count: '1', order_line_ids: ['line-a'],
        goods_total_amount: '5.000000', shipping_fee_amount: '0.000000', implicit_discount_amount: '0.000000', paid_total_amount: '5.000000',
        product_title: 'synthetic product', external_product_id: '100000001', external_sku_id: '200000001', external_line_id: 'line-a',
        external_spec_text: 'synthetic spec', unit_code: '件', ordered_qty: '4.000000', line_goods_amount_net: '5.000000',
        purpose: 'cross_border_stock', sku_id: null, received_good_qty: '0.000000', suggested_purpose: null,
        updated_at: new Date('2026-12-15T00:00:00.000Z'), order_rank: '1',
      }], rowCount: 1 }
    },
  } as unknown as Database
  const required: string[] = []
  const capabilities = { require: async (_userId: string, _organizationId: string, capability: string) => { required.push(capability); return 'admin' } } as unknown as CapabilityService
  const service = new ProcurementService(database, capabilities)

  const result = await service.listOrders('user-a', 'tenant-a', { filter: 'in_transit', dateFrom:'2026-12-01', dateTo:'2026-12-31', productAttribute:'cross_border_stock' })

  assert.deepEqual(required, ['purchase.view'])
  assert.equal(result.filter, 'in_transit')
  assert.deepEqual(result.counts, { all: 6, unclassified: 3, unclassifiedOrders: 1, pendingSku: 2, awaitingReceipt: 2, received: 0, successful: 0, giftConsumable: 0, personalUse: 0, closed: 0 })
  assert.deepEqual(result.pagination, { page: 1, pageSize: 50, totalCount: 1, totalPages: 1 })
  assert.deepEqual(result.orderSummary, { totalOrders: 1, pageOrderRanks: [1], latestImportAt: '2026-12-15T10:30:00.000Z' })
  assert.deepEqual(result.sourcePlatforms, [])
  assert.equal(result.lines[0]?.fulfillmentStatus, 'unknown')
  assert.equal(result.lines[0]?.sourceIsReceived, null)
  assert.equal(result.lines[0]?.sourceIsReturned, null)
  assert.equal(result.lines[0]?.sourceReturnedQty, null)
  assert.equal(result.lines[0]?.sourceReceiptStatus, null)
  assert.equal(result.lines[0]?.sourceReturnStatus, null)
  assert.equal(result.lines[0]?.actualReceivedQty, null)
  assert.equal(result.lines[0]?.receiptKnowledge, 'unknown')
  assert.equal(result.lines[0]?.fullyReturned, null)
  assert.equal(result.lines[0]?.orderClosedBySource, false)
  assert.equal(result.lines[0]?.purpose, 'cross_border_stock')
  assert.equal(result.lines[0]?.orderLineCount, 1)
  assert.deepEqual(result.lines[0]?.orderLineIds, ['line-a'])
  assert.equal(result.lines[0]?.unitCode, '件')
  assert.match(queries[2]?.sql ?? '', /where l\.organization_id=\$1/)
  assert.match(queries[2]?.sql ?? '', /\(ordered_at is null or ordered_at::date between \$4::date and \$5::date\)/)
  assert.match(queries[3]?.sql ?? '', /\(ordered_at is null or ordered_at::date between \$4::date and \$5::date\)/)
  assert.match(queries[2]?.sql ?? '', /limit \$7 offset \$8/)
  assert.match(queries[2]?.sql ?? '', /prior_order\.supplier_name_snapshot=o\.supplier_name_snapshot/)
  assert.match(queries[2]?.sql ?? '', /prior\.external_product_id=l\.external_product_id and prior\.external_sku_id=l\.external_sku_id/)
  assert.match(queries[2]?.sql ?? '', /count\(distinct prior\.purpose\)=1/)
  assert.match(queries[2]?.sql ?? '', /not exists \(select 1 from sellyond\.procurement_order_lines pending/)
  assert.match(queries[2]?.sql ?? '', /sku_code,linked_product_name\) ilike/)
  assert.match(queries[2]?.sql ?? '', /\$2::text in \('all','closed'\) or status<>'closed'/)
  assert.match(queries[2]?.sql ?? '', /when 'closed' then status='closed' or btrim\(source_order_status\)='交易关闭'/)
  assert.match(queries[2]?.sql ?? '', /when 'received' then lifecycle_status='received'/)
  const lifecycleSql = queries[2]?.sql ?? ''
  const closedPriority = lifecycleSql.indexOf("when (case when o.status='closed'")
  const successfulPriority = lifecycleSql.indexOf("when btrim(o.source_order_status)='交易成功' then 'successful'")
  const receivedPriority = lifecycleSql.indexOf("then 'received'\n      else 'in_transit'")
  assert.ok(closedPriority >= 0 && successfulPriority > closedPriority && receivedPriority > successfulPriority)
  assert.match(lifecycleSql, /when 'in_transit' then purpose='cross_border_stock' and lifecycle_status='in_transit'/)
  assert.match(lifecycleSql, /btrim\(o\.source_order_status\)='已收货'/)
  assert.match(lifecycleSql, /candidate\.ordered_qty is null or coalesce\(candidate\.received_good_qty::numeric,0\)<candidate\.ordered_qty::numeric/)
  assert.match(lifecycleSql, /candidate\.purpose='cross_border_stock'/)
  assert.match(queries[3]?.sql ?? '', /status<>'closed'/)
  assert.match(queries[3]?.sql ?? '', /lifecycle_visible as \(select \* from filtered/)
  assert.match(queries[3]?.sql ?? '', /count\(distinct procurement_order_id\)::text from lifecycle_visible where lifecycle_status='in_transit' and purpose='cross_border_stock'/)
  assert.match(queries[3]?.sql ?? '', /scoped pending_count where pending_count\.purpose='unclassified' and pending_count\.status<>'closed'/)
  assert.match(queries[2]?.sql ?? '', /row_number\(\) over \(order by ordered_at desc nulls last, order_code desc, updated_at desc, external_line_id\) line_rank/)
  assert.match(queries[2]?.sql ?? '', /row_number\(\) over \(order by first_line_rank\)::int order_rank/)
  assert.match(queries[3]?.sql ?? '', /select count\(distinct procurement_order_id\)::text from matching\) order_count/)
  assert.match(queries[3]?.sql ?? '', /count\(distinct procurement_order_id\)::text from lifecycle_visible where lifecycle_status='closed'/)
  assert.match(queries[3]?.sql ?? '', /count\(distinct procurement_order_id\)::text from lifecycle_visible where lifecycle_status='received'/)
  assert.match(queries[3]?.sql ?? '', /count\(distinct procurement_order_id\)::text from lifecycle_visible where lifecycle_status='successful'/)
  assert.match(queries[3]?.sql ?? '', /select max\(created_at\) from sellyond\.procurement_import_jobs where organization_id=\$1\) latest_import_at/)
  assert.equal(queries[2]?.values[5], 'cross_border_stock')
})

test('lifecycle truth table uses trimmed header states and treats NULL source flags or ordered quantities defensively', async () => {
  const statements: string[] = []
  const database = {
    query: async (sql: string) => {
      statements.push(sql)
      if (sql.includes('information_schema.columns') && sql.includes('sku_link_status')) return { rows: [{ present: true }], rowCount: 1 }
      if (sql.includes('information_schema.columns')) return { rows: [{ present: true }], rowCount: 1 }
      if (sql.includes('count(*) filter')) return { rows: [{ all_count: '0', unclassified_count: '0', unclassified_order_count: '0', pending_sku_count: '0', in_transit_count: '0', received_order_count: '0', successful_order_count: '0', closed_order_count: '0', total_count: '0', order_count: '0', latest_import_at: null }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Database
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  await new ProcurementService(database, capabilities).listOrders('user', 'tenant', { filter: 'received', dateFrom: '2026-12-01', dateTo: '2026-12-31' })
  const listSql = statements[2] ?? ''
  const summarySql = statements[3] ?? ''
  assert.match(listSql, /btrim\(o\.source_order_status\)='交易关闭'/)
  assert.match(listSql, /btrim\(o\.source_order_status\)='交易成功'/)
  assert.match(listSql, /btrim\(o\.source_order_status\)='已收货'/)
  assert.match(listSql, /candidate\.ordered_qty is null or coalesce\(candidate\.received_good_qty::numeric,0\)<candidate\.ordered_qty::numeric/)
  assert.doesNotMatch(listSql.slice(listSql.indexOf("when 'received'"), listSql.indexOf("when 'unclassified'")), /source_is_received/)
  assert.match(listSql, /when 'in_transit' then purpose='cross_border_stock' and lifecycle_status='in_transit'/)
  assert.match(summarySql, /lifecycle_visible as \(select \* from filtered where not source_line_missing/)
  assert.match(summarySql, /where lifecycle_status='in_transit' and purpose='cross_border_stock'/)
})

test('personal-use attribute filter scopes list, count and order summary to the same rows', async () => {
  const queries: Array<{ sql: string; values: readonly unknown[] }> = []
  const database = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      queries.push({ sql, values })
      if (sql.includes('information_schema.columns') && sql.includes('sku_link_status')) return { rows: [{ present: false }], rowCount: 1 }
      if (sql.includes('information_schema.columns')) return { rows: [{ present: false }], rowCount: 1 }
      if (sql.includes('count(*) filter')) return { rows: [{ all_count: '1', unclassified_count: '0', unclassified_order_count: '0', pending_sku_count: '0', in_transit_count: '0', personal_use_count: '1', total_count: '1', order_count: '1', latest_import_at: null }], rowCount: 1 }
      return { rows: [{
        id: 'personal-line', order_id: 'personal-order', order_code: 'PO-PERSONAL', external_order_id: 'ext-personal', supplier_name_snapshot: 'synthetic supplier',
        source_order_status: '已关闭', source_order_closed: true, status: 'closed', logistics_company: null, tracking_number: null, ordered_at: null, line_count: '1', order_line_ids: ['personal-line'],
        goods_total_amount: '2', shipping_fee_amount: '0', implicit_discount_amount: '0', paid_total_amount: '2', product_title: 'synthetic personal item', external_product_id: '100000021', external_sku_id: '200000021', external_line_id: 'personal-line',
        external_spec_text: 'synthetic', unit_code: '件', ordered_qty: '1', line_goods_amount_net: '2', purpose: 'personal_use', sku_id: null, received_good_qty: '0', suggested_purpose: null, updated_at: new Date(), order_rank: '1',
      }], rowCount: 1 }
    },
  } as unknown as Database
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const result = await new ProcurementService(database, capabilities).listOrders('user', 'tenant', { dateFrom: '2026-12-01', dateTo: '2026-12-31', productAttribute: 'personal_use' })
  assert.deepEqual(result.lines.map((line) => line.purpose), ['personal_use'])
  assert.equal(result.pagination.totalCount, 1)
  assert.equal(result.orderSummary.totalOrders, 1)
  assert.equal(queries[2]?.values[5], 'personal_use')
  assert.equal(queries[3]?.values[5], 'personal_use')
  assert.match(queries[2]?.sql ?? '', /and \(\$6::text='all' or purpose=\$6::text\)/)
  assert.match(queries[3]?.sql ?? '', /and \(\$6::text='all' or purpose=\$6::text\)/)
})

test('purchase listing accepts page size 10 and returns 0–0 range with 尚未同步 timestamp when no import job exists', async () => {
  const queries: Array<{ sql: string; values: readonly unknown[] }> = []
  const database = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      queries.push({ sql, values })
      if (sql.includes('information_schema.columns')) return { rows: [{ present: false }], rowCount: 1 }
      if (sql.includes('count(*) filter')) return { rows: [{ all_count: '0', unclassified_count: '0', unclassified_order_count: '0', pending_sku_count: '0', in_transit_count: '0', total_count: '0', order_count: '0', latest_import_at: null }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Database
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const result = await new ProcurementService(database, capabilities).listOrders('user', 'tenant', { page: 1, pageSize: 10, dateFrom: '2026-12-01', dateTo: '2026-12-31' })
  assert.deepEqual(result.pagination, { page: 1, pageSize: 10, totalCount: 0, totalPages: 0 })
  assert.deepEqual(result.orderSummary, { totalOrders: 0, pageOrderRanks: [], latestImportAt: null })
  assert.equal(queries[2]?.values[6], 10)
})

test('purchase listing reports only distinct order ranks visible on the current page when one order splits across pages', async () => {
  const database = {
    query: async (sql: string) => {
      if (sql.includes('information_schema.columns')) return { rows: [{ present: false }], rowCount: 1 }
      if (sql.includes('count(*) filter')) return { rows: [{ all_count: '4', unclassified_count: '0', unclassified_order_count: '0', pending_sku_count: '0', in_transit_count: '0', total_count: '4', order_count: '8', latest_import_at: new Date('2026-12-15T10:30:00.000Z') }], rowCount: 1 }
      return {
        rows: [
          { id: 'line-a', order_id: 'order-8', order_code: 'PO-000008', external_order_id: 'ext-8', supplier_name_snapshot: 's', source_order_status: '等待卖家发货', source_order_closed: false, status: 'open', ordered_at: null, line_count: '1', order_line_ids: ['line-a'], goods_total_amount: '1', shipping_fee_amount: '0', implicit_discount_amount: '0', paid_total_amount: '1', product_title: 'p', external_product_id: '100000001', external_sku_id: '200000001', external_line_id: 'a', unit_code: '件', ordered_qty: '1', line_goods_amount_net: '1', purpose: 'cross_border_stock', sku_id: null, received_good_qty: '0', suggested_purpose: null, updated_at: new Date(), order_rank: '8' },
          { id: 'line-b', order_id: 'order-3', order_code: 'PO-000003', external_order_id: 'ext-3', supplier_name_snapshot: 's', source_order_status: '等待卖家发货', source_order_closed: false, status: 'open', ordered_at: null, line_count: '2', order_line_ids: ['line-b', 'line-c'], goods_total_amount: '1', shipping_fee_amount: '0', implicit_discount_amount: '0', paid_total_amount: '1', product_title: 'p', external_product_id: '100000002', external_sku_id: '200000002', external_line_id: 'b', unit_code: '件', ordered_qty: '1', line_goods_amount_net: '1', purpose: 'cross_border_stock', sku_id: null, received_good_qty: '0', suggested_purpose: null, updated_at: new Date(), order_rank: '3' },
          { id: 'line-c', order_id: 'order-7', order_code: 'PO-000007', external_order_id: 'ext-7', supplier_name_snapshot: 's', source_order_status: '等待卖家发货', source_order_closed: false, status: 'open', ordered_at: null, line_count: '1', order_line_ids: ['line-c'], goods_total_amount: '1', shipping_fee_amount: '0', implicit_discount_amount: '0', paid_total_amount: '1', product_title: 'p', external_product_id: '100000003', external_sku_id: '200000003', external_line_id: 'c', unit_code: '件', ordered_qty: '1', line_goods_amount_net: '1', purpose: 'cross_border_stock', sku_id: null, received_good_qty: '0', suggested_purpose: null, updated_at: new Date(), order_rank: '7' },
          { id: 'line-d', order_id: 'order-3', order_code: 'PO-000003', external_order_id: 'ext-3', supplier_name_snapshot: 's', source_order_status: '等待卖家发货', source_order_closed: false, status: 'open', ordered_at: null, line_count: '2', order_line_ids: ['line-b', 'line-d'], goods_total_amount: '1', shipping_fee_amount: '0', implicit_discount_amount: '0', paid_total_amount: '1', product_title: 'p', external_product_id: '100000002', external_sku_id: '200000003', external_line_id: 'd', unit_code: '件', ordered_qty: '1', line_goods_amount_net: '1', purpose: 'cross_border_stock', sku_id: null, received_good_qty: '0', suggested_purpose: null, updated_at: new Date(), order_rank: '3' },
        ], rowCount: 4,
      }
    },
  } as unknown as Database
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const result = await new ProcurementService(database, capabilities).listOrders('user', 'tenant', { dateFrom: '2026-12-01', dateTo: '2026-12-31' })
  assert.deepEqual(result.orderSummary.pageOrderRanks, [3, 7, 8])
  assert.equal(result.orderSummary.totalOrders, 8)
})

test('purchase listing exposes nullable source fields and derived quantities for normalized receipt and return states', async () => {
  const sourceStates = [
    { sourceIsReceived: true, sourceIsReturned: true, sourceReturnedQty: '2.000000', sourceReceiptStatus: '已收货', sourceReturnStatus: '部分退货', sourceOrderClosed: false, status: 'open', expectedReceived: '2', expectedFullyReturned: false, expectedClosedBySource: false, expectedFulfillment: 'partially_received' },
    { sourceIsReceived: true, sourceIsReturned: true, sourceReturnedQty: '4.000000', sourceReceiptStatus: '已收货', sourceReturnStatus: '全部退货', sourceOrderClosed: false, status: 'closed', expectedReceived: '0', expectedFullyReturned: true, expectedClosedBySource: false, expectedFulfillment: 'not_applicable' },
    { sourceIsReceived: null, sourceIsReturned: null, sourceReturnedQty: null, sourceReceiptStatus: null, sourceReturnStatus: null, sourceOrderClosed: true, status: 'closed', expectedReceived: '0', expectedFullyReturned: null, expectedClosedBySource: true, expectedFulfillment: 'not_applicable' },
  ] as const

  for (const state of sourceStates) {
    const statements: string[] = []
    const database = {
      query: async (sql: string) => {
        statements.push(sql)
        if (sql.includes('information_schema.columns') && sql.includes('sku_link_status')) return { rows: [{ present: false }], rowCount: 1 }
        if (sql.includes('information_schema.columns')) return { rows: [{ present: true }], rowCount: 1 }
        if (sql.includes('count(*) filter')) return { rows: [{ all_count: '1', unclassified_count: '0', unclassified_order_count: '0', pending_sku_count: '1', in_transit_count: '1', total_count: '1' }], rowCount: 1 }
        return { rows: [{
          id: 'line-known', order_id: 'order-known', order_code: 'PO-SYNTHETIC', external_order_id: 'external-synthetic', supplier_name_snapshot: 'synthetic supplier',
          source_order_status: state.sourceOrderClosed ? '交易关闭' : '等待卖家发货', source_order_closed: state.sourceOrderClosed, status: state.status,
          source_platform: '1688', logistics_company: null, tracking_number: null, ordered_at: null, paid_at: null,
          seller_adjustment_amount: '0', last_import_job_id: 'job', last_actor_type: 'user', order_created_at: new Date(), order_updated_at: new Date(),
          line_count: '1', order_line_ids: ['line-known'], goods_total_amount: '4', shipping_fee_amount: '0', implicit_discount_amount: '0', paid_total_amount: '4',
          product_title: 'synthetic product', external_product_id: '100000001', external_sku_id: '200000001', external_line_id: 'line-known', source_row_number: 1,
          line_source_order_status: '等待卖家发货', external_spec_text: null, external_supplier_sku_code: null, external_model: null, tracking_number_line: null,
          unit_code: '件', unit_price_raw: '1', line_goods_amount_raw: '4', ordered_qty: '4.000000', line_goods_amount_net: '4',
          line_last_import_job_id: 'job', line_created_at: new Date(), line_updated_at: new Date(), purpose: 'cross_border_stock', sku_id: null,
          received_good_qty: '0', sku_link_status: 'unlinked', sku_link_method: null, sku_code: null, linked_product_name: null, suggested_purpose: null, updated_at: new Date(),
          source_is_received: state.sourceIsReceived, source_is_returned: state.sourceIsReturned, source_returned_qty: state.sourceReturnedQty,
          source_receipt_status: state.sourceReceiptStatus, source_return_status: state.sourceReturnStatus,
        }], rowCount: 1 }
      },
    } as unknown as Database
    const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
    const result = await new ProcurementService(database, capabilities).listOrders('user', 'tenant', { dateFrom: '2026-12-01', dateTo: '2026-12-31' })
    const line = result.lines[0]!
    assert.match(statements[2] ?? '', /\$2::text in \('all','closed'\) or status<>'closed'/)
    assert.match(statements[3] ?? '', /\$2::text in \('all','closed'\) or status<>'closed'/)
    assert.match(statements[2] ?? '', /not coalesce\(open_return\.source_is_returned is true/)
    assert.match(statements[2] ?? '', /lower\(normalize\(coalesce\(open_return\.source_return_status/)
    // 022 已应用时，列表与摘要都必须把未知来源实收（NULL）视为在途而非排除。
    assert.match(statements[2] ?? '', /candidate\.ordered_qty is null or coalesce\(candidate\.received_good_qty::numeric,0\)<candidate\.ordered_qty::numeric/)
    assert.ok((statements[3] ?? '').includes("when 'closed' then status='closed' or btrim(source_order_status)='交易关闭'"))
    assert.ok((statements[3] ?? '').includes("when 'successful' then status<>'closed' and btrim(source_order_status)='交易成功'"))
    assert.ok((statements[3] ?? '').includes("when 'received' then lifecycle_status='received'"))
    assert.match(statements[3] ?? '', /count\(distinct procurement_order_id\)::text from matching\) order_count/)
    assert.equal(line.sourceIsReceived, state.sourceIsReceived)
    assert.equal(line.sourceIsReturned, state.sourceIsReturned)
    assert.equal(line.sourceReturnedQty, state.sourceReturnedQty)
    assert.equal(line.sourceReceiptStatus, state.sourceReceiptStatus)
    assert.equal(line.sourceReturnStatus, state.sourceReturnStatus)
    assert.equal(line.actualReceivedQty, state.expectedReceived)
    assert.equal(line.fullyReturned, state.expectedFullyReturned)
    assert.equal(line.orderClosedBySource, state.expectedClosedBySource)
    assert.equal(line.fulfillmentStatus, state.expectedFulfillment)
  }
})

test('purpose changes are tenant scoped, audited, and never call receipt or cost posting paths', async () => {
  const statements: Array<{ sql: string; values: readonly unknown[] }> = []
  const database = {
    transaction: async (run: (client: Queryable) => Promise<unknown>) => run({
      query: async (sql: string, values: readonly unknown[] = []) => {
        statements.push({ sql, values })
        if (sql.includes('information_schema.columns')) return { rows: [{ present: true }], rowCount: 1 }
        if (sql.includes('select l.id, l.purpose')) return { rows: [{ id: '11111111-1111-4111-8111-111111111111', purpose: 'unclassified', status: 'open', received_good_qty: '0.000000' }], rowCount: 1 }
        return { rows: [], rowCount: 1 }
      },
    } as Queryable),
  } as unknown as Database
  const required: string[] = []
  const capabilities = { require: async (_userId: string, _organizationId: string, capability: string) => { required.push(capability); return 'admin' } } as unknown as CapabilityService
  const service = new ProcurementService(database, capabilities)
  const lineId = '11111111-1111-4111-8111-111111111111'

  const result = await service.markPurpose('user-a', 'tenant-a', [lineId], 'cross_border_stock')

  assert.deepEqual(required, ['purchase.edit'])
  assert.deepEqual(result, { changedCount: 1, purpose: 'cross_border_stock' })
  assert.match(statements[1]?.sql ?? '', /where l\.organization_id=\$1 and l\.id=any\(\$2::uuid\[\]\)/)
  assert.match(statements[2]?.sql ?? '', /set purpose=\$3::text,[\s\S]+sku_id=case[\s\S]+sku_link_status=case[\s\S]+updated_at=now\(\)/)
  assert.match(statements[3]?.sql ?? '', /procurement\.purpose_marked/)
  assert.equal(statements.some(({ sql }) => /procurement_receipts|inventory_cost_ledger|purchase_cost_lots/.test(sql)), false)
})

test('purpose changes reject invalid, closed, and already received rows', async () => {
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  let transactionCount = 0
  const makeService = (status: string, receivedGoodQty: string, purpose = 'unclassified') => new ProcurementService({
    transaction: async (run: (client: Queryable) => Promise<unknown>) => {
      transactionCount += 1
      return run({ query: async () => ({ rows: [{ id: '11111111-1111-4111-8111-111111111111', purpose, status, received_good_qty: receivedGoodQty }], rowCount: 1 }) } as unknown as Queryable)
    },
  } as unknown as Database, capabilities)
  const id = '11111111-1111-4111-8111-111111111111'

  await assert.rejects(makeService('open', '0.000000').markPurpose('user', 'tenant', [id], 'unknown'), (error) => error instanceof AppError && error.code === 'invalid_procurement_purpose')
  await assert.rejects(makeService('closed', '0.000000', 'cross_border_stock').markPurpose('user', 'tenant', [id], 'personal_use'), (error) => error instanceof AppError && error.code === 'procurement_order_closed')
  await assert.rejects(makeService('open', '2.000000', 'cross_border_stock').markPurpose('user', 'tenant', [id], 'personal_use'), (error) => error instanceof AppError && error.code === 'procurement_line_already_received')
  await makeService('closed', '0.000000').markPurpose('user', 'tenant', [id], 'cross_border_stock')
  assert.equal(transactionCount, 3)
})

test('five persisted purpose values are accepted while fulfillment remains exclusive to cross-border stock', async () => {
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const accepted: string[] = []
  const database = {
    transaction: async (run: (client: Queryable) => Promise<unknown>) => run({
      query: async (sql: string, values: readonly unknown[] = []) => {
        if (sql.includes('select l.id, l.purpose')) return { rows: [{ id: values[1], purpose: 'unclassified', status: 'open', received_good_qty: '0.000000' }], rowCount: 1 }
        if (sql.includes('set purpose=$3::text')) accepted.push(String(values[2]))
        return { rows: [], rowCount: 1 }
      },
    } as Queryable),
  } as unknown as Database
  const service = new ProcurementService(database, capabilities)
  const id = '11111111-1111-4111-8111-111111111111'

  for (const purpose of ['unclassified', 'cross_border_stock', 'gift', 'consumable', 'personal_use']) {
    await service.markPurpose('user', 'tenant', [id], purpose)
  }

  assert.deepEqual(accepted, ['cross_border_stock', 'gift', 'consumable', 'personal_use'])
})

function skuConfirmationHarness(initialSkuId: string, initialHits = 1) {
  const lineId = '11111111-1111-4111-8111-111111111111'
  const skuA = '22222222-2222-4222-8222-222222222222'
  const skuB = '33333333-3333-4333-8333-333333333333'
  const oldMemoryId = '44444444-4444-4444-8444-444444444444'
  const freshMemoryId = '55555555-5555-4555-8555-555555555555'
  const audit: Array<{ action: string; values: readonly unknown[] }> = []
  const statements: string[] = []
  const history = [{ id: oldMemoryId, sku_id: initialSkuId, hit_count: initialHits, status: 'active' }]
  let updatedAt = new Date('2026-12-16T00:00:00.000Z')
  const requests = new Map<string, { request_hash: string; result: unknown }>()
  let generatedId = freshMemoryId
  const database = {
    transaction: async (run: (client: Queryable) => Promise<unknown>) => run({
      query: async (sql: string, values: readonly unknown[] = []) => {
        statements.push(sql)
        if (sql.includes('select request_hash,result')) {
          const saved = requests.get(String(values[1]))
          return { rows: saved ? [saved] : [], rowCount: saved ? 1 : 0 }
        }
        if (sql.includes('select l.id,l.updated_at')) return { rows: [{
          id: lineId, updated_at: updatedAt, purpose: 'cross_border_stock', order_status: 'open',
          received_good_qty: '0', source_platform: '1688', supplier_name_snapshot: 'Synthetic Supplier',
          external_product_id: '100000001', external_sku_id: '200000001', sku_id: null,
        }], rowCount: 1 }
        if (sql.includes('select id from sellyond.skus')) return { rows: [{ id: values[1] }], rowCount: 1 }
        if (sql.includes('from sellyond.external_sku_mapping_memory') && sql.includes('for update')) {
          const active = history.find((entry) => entry.status === 'active')
          return { rows: active ? [{ id: active.id, sku_id: active.sku_id, hit_count: active.hit_count }] : [], rowCount: active ? 1 : 0 }
        }
        if (sql.includes("set status='inactive'")) {
          const old = history.find((entry) => entry.id === values[1])!
          old.status = 'inactive'
          return { rows: [{ id: old.id }], rowCount: 1 }
        }
        if (sql.includes('insert into sellyond.external_sku_mapping_memory')) {
          history.push({ id: generatedId, sku_id: String(values[5]), hit_count: 1, status: 'active' })
          return { rows: sql.includes('returning id') ? [{ id: generatedId }] : [], rowCount: 1 }
        }
        if (sql.includes('set hit_count=hit_count+1')) {
          history.find((entry) => entry.id === values[1])!.hit_count += 1
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('update sellyond.procurement_order_lines')) {
          updatedAt = new Date(updatedAt.getTime() + 1000)
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('organization_audit_events')) {
          audit.push({ action: sql.includes('procurement.sku_mapping_rebound') ? 'procurement.sku_mapping_rebound' : 'procurement.sku_linked', values })
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('insert into sellyond.procurement_sku_confirmation_requests')) {
          requests.set(String(values[1]), { request_hash: String(values[2]), result: JSON.parse(String(values[3])) })
          return { rows: [], rowCount: 1 }
        }
        return { rows: [], rowCount: 1 }
      },
    } as Queryable),
  } as unknown as Database
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const service = new ProcurementService(database, capabilities)
  const confirm = (key: string, skuId = initialSkuId, expectedUpdatedAt = updatedAt.toISOString()) => service.confirmSkuLinks('user-a', 'tenant-a', [{
    lineId, skuId, expectedUpdatedAt, method: 'manual', remember: true,
  }], key)
  return { audit, statements, history, requests, confirm, getVersion: () => updatedAt.toISOString(), lineId, skuA, skuB, oldMemoryId, freshMemoryId }
}

test('same-SKU mapping confirmations increment hit count once per non-replayed request', async () => {
  const harness = skuConfirmationHarness('22222222-2222-4222-8222-222222222222')

  await harness.confirm('same-sku-first')
  const secondVersion = harness.getVersion()
  await harness.confirm('same-sku-second', harness.skuA, secondVersion)
  await harness.confirm('same-sku-second', harness.skuA, secondVersion)

  assert.equal(harness.history[0]?.hit_count, 3)
  assert.equal(harness.statements.filter((sql) => sql.includes('set hit_count=hit_count+1')).length, 2)
  assert.equal(harness.audit.filter(({ action }) => action === 'procurement.sku_mapping_rebound').length, 0)
})

test('rebind deactivates the prior memory and retains a new active row with both IDs audited', async () => {
  const harness = skuConfirmationHarness('22222222-2222-4222-8222-222222222222', 4)

  await harness.confirm('rebind-request', '33333333-3333-4333-8333-333333333333')

  assert.deepEqual(harness.history, [
    { id: harness.oldMemoryId, sku_id: harness.skuA, hit_count: 4, status: 'inactive' },
    { id: harness.freshMemoryId, sku_id: harness.skuB, hit_count: 1, status: 'active' },
  ])
  assert.equal(harness.statements.some((sql) => sql.includes("set status='inactive'")), true)
  const rebound = harness.audit.find(({ action }) => action === 'procurement.sku_mapping_rebound')
  assert.ok(rebound)
  assert.deepEqual(rebound.values.slice(3), [harness.oldMemoryId, harness.skuA, harness.skuB])
  assert.match(harness.statements.find((sql) => sql.includes('procurement.sku_mapping_rebound')) ?? '', /old_memory_id.*new_memory_id/)
})

test('idempotent replay returns the saved confirmation without repeating memory or audit writes', async () => {
  const harness = skuConfirmationHarness('22222222-2222-4222-8222-222222222222')

  const originalVersion = '2026-12-16T00:00:00.000Z'
  const first = await harness.confirm('replay-request', harness.skuA, originalVersion)
  const writesAfterFirst = harness.statements.filter((sql) => sql.includes('external_sku_mapping_memory') || sql.includes('organization_audit_events')).length
  const replay = await harness.confirm('replay-request', harness.skuA, originalVersion)

  assert.deepEqual(replay, first)
  assert.equal(harness.history[0]?.hit_count, 2)
  assert.equal(harness.statements.filter((sql) => sql.includes('external_sku_mapping_memory') || sql.includes('organization_audit_events')).length, writesAfterFirst)
})

test('batch SKU confirmation requires purchase.edit and rejects version drift before writing any line', async () => {
  const lineA = '11111111-1111-4111-8111-111111111111'
  const lineB = '66666666-6666-4666-8666-666666666666'
  const skuId = '22222222-2222-4222-8222-222222222222'
  const statements: string[] = []
  const required: string[] = []
  const capabilities = {
    require: async (_userId: string, _organizationId: string, capability: string) => { required.push(capability); return 'admin' },
  } as unknown as CapabilityService
  const database = {
    transaction: async (run: (client: Queryable) => Promise<unknown>) => run({
      query: async (sql: string) => {
        statements.push(sql)
        if (sql.includes('select request_hash,result')) return { rows: [], rowCount: 0 }
        if (sql.includes('select l.id,l.updated_at')) return {
          rows: [
            { id: lineA, updated_at: new Date('2026-12-16T00:00:00.000Z'), purpose: 'cross_border_stock', order_status: 'open', received_good_qty: '0', source_platform: '1688', supplier_name_snapshot: 'Synthetic Supplier', external_product_id: '100000001', external_sku_id: '200000001', sku_id: null },
            { id: lineB, updated_at: new Date('2026-12-16T00:00:01.000Z'), purpose: 'cross_border_stock', order_status: 'open', received_good_qty: '0', source_platform: '1688', supplier_name_snapshot: 'Synthetic Supplier', external_product_id: '100000002', external_sku_id: '200000002', sku_id: null },
          ],
          rowCount: 2,
        }
        return { rows: [], rowCount: 1 }
      },
    } as Queryable),
  } as unknown as Database
  const service = new ProcurementService(database, capabilities)

  await assert.rejects(service.confirmSkuLinks('user-a', 'tenant-a', [
    { lineId: lineA, skuId, expectedUpdatedAt: '2026-12-16T00:00:00.000Z', method: 'memory_exact', remember: true },
    { lineId: lineB, skuId, expectedUpdatedAt: '2026-12-16T00:00:02.000Z', method: 'memory_exact', remember: true },
  ], 'order-batch-key-1'), (error) => error instanceof AppError && error.code === 'procurement_line_version_conflict')
  assert.deepEqual(required, ['purchase.edit'])
  assert.equal(statements.some((sql) => sql.includes('update sellyond.procurement_order_lines')), false)
  assert.equal(statements.some((sql) => sql.includes('select id from sellyond.skus')), false)
})

/** 生成最小合法 1688 CSV 夹具，仅用于验证供应商匹配与导入权限单测。 */
function procurementSupplierCsv(rows: Array<{ order: string; supplier: string; offer: string; sku: string; quantity?: string; unitPrice?: string }>) {
  const headers = Array(32).fill('')
  headers[0] = '订单编号'; headers[3] = '卖家公司名'; headers[5] = '货品总价(元)'; headers[6] = '运费(元)'
  headers[7] = '涨价或折扣(元)'; headers[8] = '实付款(元)'; headers[9] = '订单状态'; headers[10] = '订单创建时间'
  headers[18] = '货品标题'; headers[19] = '单价(元)'; headers[20] = '数量'; headers[24] = 'Offer ID'
  headers[25] = 'SKU ID'; headers[28] = '货品种类'
  const lines = [headers]
  for (const row of rows) {
    const quantity = row.quantity ?? '1'
    const unitPrice = row.unitPrice ?? '10'
    const total = String(Number(quantity) * Number(unitPrice))
    const values = Array(32).fill('')
    values[0] = row.order; values[3] = row.supplier; values[5] = total; values[6] = '0'; values[7] = '0'
    values[8] = total; values[9] = '等待卖家发货'; values[10] = '2026-12-16 10:00:00'
    values[18] = '合成测试商品'; values[19] = unitPrice; values[20] = quantity
    values[24] = row.offer; values[25] = row.sku; values[28] = '1'
    lines.push(values)
  }
  return Buffer.from(lines.map((cells) => cells.map((cell) => `"${String(cell).replaceAll('"', '""')}"`).join(',')).join('\n'), 'utf8')
}

test('procurement preview reports exact trimmed active supplier matches and deduplicated unmatched counts', async () => {
  const queries: Array<{ sql: string; values: readonly unknown[] }> = []
  const database = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      queries.push({ sql, values })
      if (sql.includes('from sellyond.suppliers')) {
        // 仅返回精确同名活跃档案；大小写不同的名称不应被视为匹配。
        return { rows: [{ id: 'supplier-a', supplier_code: 'SUP2026000001', name: '合成供应商A' }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Database
  const required: string[] = []
  const capabilities = { require: async (_userId: string, _organizationId: string, capability: string) => { required.push(capability); return 'admin' } } as unknown as CapabilityService
  const service = new ProcurementService(database, capabilities)
  const csv = procurementSupplierCsv([
    { order: '900000000000000001', supplier: ' 合成供应商A ', offer: '100000001', sku: '200000001' },
    { order: '900000000000000002', supplier: '合成供应商A', offer: '100000002', sku: '200000002' },
    { order: '900000000000000003', supplier: '合成供应商a', offer: '100000003', sku: '200000003' },
  ])

  const preview = await service.preview('user-a', 'tenant-a', 'supplier-preview.csv', csv)

  assert.deepEqual(required, ['purchase.edit'])
  const supplierQuery = queries.find((query) => query.sql.includes('from sellyond.suppliers'))
  assert.ok(supplierQuery)
  assert.match(supplierQuery.sql, /status = 'active' and btrim\(name\) = any\(\$2::text\[\]\)/)
  assert.equal(supplierQuery.sql.includes('ilike'), false)
  assert.deepEqual(supplierQuery.values, ['tenant-a', ['合成供应商A', '合成供应商a']])
  assert.deepEqual(preview.supplierSummary, {
    matched: [{ name: '合成供应商A', supplierId: 'supplier-a', supplierCode: 'SUP2026000001', orderCount: 2, lineCount: 2 }],
    unmatched: [{ name: '合成供应商a', orderCount: 1, lineCount: 1 }],
  })
  assert.equal(preview.lines[0]?.matchedSupplierId, 'supplier-a')
  assert.equal(preview.lines[1]?.matchedSupplierName, '合成供应商A')
  assert.equal(preview.lines[2]?.matchedSupplierId, null)
})

test('procurement import requires catalog.edit when creating selected suppliers and rejects selection outside the file', async () => {
  const csv = procurementSupplierCsv([{ order: '900000000000000011', supplier: '新供应商', offer: '100000011', sku: '200000011' }])
  const required: string[] = []
  let jobInserted = false
  const database = {
    query: async (sql: string) => {
      if (sql.includes('procurement_import_jobs')) jobInserted = true
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Database
  const capabilities = {
    require: async (_userId: string, _organizationId: string, capability: string) => {
      required.push(capability)
      if (capability === 'catalog.edit') throw new AppError('not_authorized', 403)
      return 'member'
    },
  } as unknown as CapabilityService
  const service = new ProcurementService(database, capabilities)

  await assert.rejects(service.importSnapshot('user-a', 'tenant-a', 'import.csv', csv, ['不存在的供应商']),
    (error) => error instanceof AppError && error.code === 'invalid_procurement_supplier_selection')
  assert.deepEqual(required, ['purchase.edit'])
  assert.equal(jobInserted, false)

  required.length = 0
  await assert.rejects(service.importSnapshot('user-a', 'tenant-a', 'import.csv', csv, ['新供应商']),
    (error) => error instanceof AppError && error.code === 'not_authorized')
  assert.deepEqual(required, ['purchase.edit', 'catalog.edit'])
  assert.equal(jobInserted, false)
})

test('procurement import creates selected suppliers once and links new and previously unmatched orders idempotently', async () => {
  const csv = procurementSupplierCsv([{ order: '900000000000000021', supplier: '新供应商', offer: '100000021', sku: '200000021' }])
  const statements: Array<{ sql: string; values: readonly unknown[] }> = []
  let existingOrderId: string | null = null
  let lineExists = false
  let orderLinkId: string | null = null
  let supplierRows: Array<{ id: string; supplier_code: string; name: string }> = []
  let createdSupplierCalls = 0
  const client = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      statements.push({ sql, values })
      if (sql.includes('information_schema.columns')) return { rows: [{ present: true }], rowCount: 1 }
      if (sql.includes("status = 'active' and btrim(name) = any")) return { rows: supplierRows, rowCount: supplierRows.length }
      if (sql.includes('select id from sellyond.procurement_orders')) return { rows: existingOrderId ? [{ id: existingOrderId }] : [], rowCount: existingOrderId ? 1 : 0 }
      if (sql.includes('next_procurement_document_code')) return { rows: [{ code: 'PO20261216-000001' }], rowCount: 1 }
      if (sql.includes('insert into sellyond.procurement_orders')) {
        const supplierValue = values.find((value) => value === 'supplier-created')
        if (supplierValue) orderLinkId = String(supplierValue)
        return { rows: [{ id: 'order-new' }], rowCount: 1 }
      }
      if (sql.includes('update sellyond.procurement_orders') && sql.includes('supplier_id=$3')) {
        if (sql.includes('supplier_id is null')) orderLinkId = String(values[2])
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('select id, source_order_status')) return lineExists
        ? { rows: [{ id: 'line-1', source_order_status: '等待卖家发货', external_product_title: '合成测试商品', external_spec_text: null, external_supplier_sku_code: null, external_model: null, unit_code: null, tracking_number: null, ordered_qty: '1.000000', unit_price_raw: '10.000000', line_goods_amount_raw: '10.000000', line_goods_amount_net: '10.000000' }], rowCount: 1 }
        : { rows: [], rowCount: 0 }
      if (sql.includes('insert into sellyond.procurement_order_lines')) { lineExists = true; return { rows: [], rowCount: 1 } }
      return { rows: [], rowCount: 1 }
    },
  } as unknown as Queryable
  const database = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      statements.push({ sql, values })
      if (sql.includes('procurement_import_jobs')) return { rows: [{ id: 'job-1' }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    },
    transaction: async (run: (client: Queryable) => Promise<unknown>) => run(client),
  } as unknown as Database
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const catalog = {
    createSupplierForProcurementImport: async () => {
      createdSupplierCalls += 1
      supplierRows = [{ id: 'supplier-created', supplier_code: 'SUP2026000099', name: '新供应商' }]
      return { id: 'supplier-created', supplierCode: 'SUP2026000099', name: '新供应商', created: true }
    },
  } as unknown as CatalogService
  supplierRows = []
  const service = new ProcurementService(database, capabilities, catalog)

  const first = await service.importSnapshot('user-a', 'tenant-a', 'import.csv', csv, ['新供应商'])
  assert.equal(first.createdCount, 1)
  assert.equal(first.supplierSummary.matchedSupplierCount, 1)
  assert.deepEqual(first.supplierSummary.createdSuppliers, [{ id: 'supplier-created', supplierCode: 'SUP2026000099', name: '新供应商' }])
  assert.equal(createdSupplierCalls, 1)
  assert.equal(orderLinkId, 'supplier-created')
  const insertOrder = statements.find((statement) => statement.sql.includes('insert into sellyond.procurement_orders'))
  assert.ok(insertOrder)
  assert.match(insertOrder.sql, /supplier_id/)
  assert.equal(insertOrder.values.includes('supplier-created'), true)

  // 重复导入：供应商已存在，不再调用创建；既有未关联订单通过补写 SQL 关联。
  existingOrderId = 'order-existing'
  orderLinkId = null
  const second = await service.importSnapshot('user-a', 'tenant-a', 'import.csv', csv, ['新供应商'])
  assert.equal(second.createdCount, 0)
  assert.equal(second.skippedCount, 1)
  assert.equal(createdSupplierCalls, 1)
  assert.equal(second.supplierSummary.createdSuppliers.length, 0)
  assert.equal(orderLinkId, 'supplier-created')
  assert.ok(supplierRows.length === 1)
})

test('skuCandidates scores without product_media in 5000-row scan, batch-enriches winners once, and returns concrete match reasons', async () => {
  const queries: Array<{ sql: string; values: readonly unknown[] }> = []
  const prodHat = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
  const prodScarf = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
  const database = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      queries.push({ sql, values })
      if (sql.includes('from sellyond.procurement_order_lines l join sellyond.procurement_orders o')) {
        return {
          rows: [{
            source_platform: '1688',
            supplier_name_snapshot: '义乌毛线厂',
            external_product_id: '700001',
            external_sku_id: '800001',
            external_product_title: '秋冬保暖针织帽',
            external_spec_text: '颜色:豆沙色',
            external_supplier_sku_code: null,
            external_model: null,
            purpose: 'cross_border_stock',
            status: 'open',
          }],
          rowCount: 1,
        }
      }
      if (sql.includes('from sellyond.external_sku_mapping_memory')) return { rows: [], rowCount: 0 }
      if (sql.includes('from sellyond.procurement_order_lines prior')) return { rows: [], rowCount: 0 }
      if (sql.includes('limit 5000')) {
        return {
          rows: [
            {
              sku_id: '11111111-1111-4111-8111-111111111101',
              product_id: prodHat,
              sku_code: 'FLPD2026120002-1',
              product_code: 'FLPD2026120002',
              name_zh: '秋冬保暖针织帽',
              variant_attributes: { 颜色: '黑色' },
              barcode: '690000000001',
              supplier_sku_code: null,
              fields_complete: true,
            },
            {
              sku_id: '11111111-1111-4111-8111-111111111102',
              product_id: prodHat,
              sku_code: 'FLPD2026120002-2',
              product_code: 'FLPD2026120002',
              name_zh: '秋冬保暖针织帽',
              variant_attributes: { 颜色: '豆沙色' },
              barcode: '690000000002',
              supplier_sku_code: null,
              fields_complete: true,
            },
            {
              sku_id: '11111111-1111-4111-8111-111111111103',
              product_id: prodScarf,
              sku_code: 'FLPD2026120003-1',
              product_code: 'FLPD2026120003',
              name_zh: '秋冬保暖羊绒围巾',
              variant_attributes: { 颜色: '藏青色' },
              barcode: null,
              supplier_sku_code: null,
              fields_complete: false,
            },
          ],
          rowCount: 3,
        }
      }
      if (sql.includes('with target_products as')) {
        return {
          rows: [
            { product_id: prodHat, primary_image_url: `/api/organizations/tenant-a/products/${prodHat}/media/m1`, product_sku_count: 7 },
            { product_id: prodScarf, primary_image_url: null, product_sku_count: 2 },
          ],
          rowCount: 2,
        }
      }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Database
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const service = new ProcurementService(database, capabilities)

  const result = await service.skuCandidates('user-a', 'tenant-a', '11111111-1111-4111-8111-111111111111')

  const scanQuery = queries.find((query) => query.sql.includes('limit 5000'))
  assert.ok(scanQuery)
  // 5000 行全量扫描禁止包含 product_media 子查询，确保性能边界。
  assert.equal(scanQuery.sql.includes('product_media'), false)
  const batchMetaQueries = queries.filter((query) => query.sql.includes('with target_products as'))
  assert.equal(batchMetaQueries.length, 1)
  assert.deepEqual(batchMetaQueries[0]?.values[1], [prodHat, prodScarf])

  assert.equal(result.level, 2)
  assert.equal(result.candidates.length, 2)
  const top = result.candidates[0]!
  assert.equal(top.skuCode, 'FLPD2026120002-2')
  assert.equal(top.productId, prodHat)
  assert.equal(top.productSkuCount, 7)
  assert.equal(top.barcode, '690000000002')
  assert.equal(top.primaryImageUrl, `/api/organizations/tenant-a/products/${prodHat}/media/m1`)
  assert.equal(top.profileIncomplete, false)
  assert.deepEqual(top.matchedSpecTokens, ['豆沙', '沙色'])
  assert.ok(top.matchedTitleTokens.length > 0)
  assert.equal(top.reason, '商品名称重合 + 规格命中：豆沙色')

  const second = result.candidates[1]!
  assert.equal(second.productId, prodScarf)
  assert.equal(second.productSkuCount, 2)
  assert.equal(second.primaryImageUrl, null)
  assert.equal(second.profileIncomplete, true)
  assert.deepEqual(second.matchedSpecTokens, [])
  assert.equal(second.reason, '仅名称重合（规格未命中）')
})

test('skuCandidates guards against division by zero when all source similarity signals are empty and filters out zero-score candidates', async () => {
  const queries: string[] = []
  const prodId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
  const database = {
    query: async (sql: string) => {
      queries.push(sql)
      if (sql.includes('from sellyond.procurement_order_lines l join sellyond.procurement_orders o')) {
        return {
          rows: [{
            source_platform: '1688',
            supplier_name_snapshot: '测试供应商',
            external_product_id: '700002',
            external_sku_id: '800002',
            external_product_title: '---',
            external_spec_text: null,
            external_supplier_sku_code: null,
            external_model: null,
            purpose: 'cross_border_stock',
            status: 'open',
          }],
          rowCount: 1,
        }
      }
      if (sql.includes('from sellyond.external_sku_mapping_memory')) return { rows: [], rowCount: 0 }
      if (sql.includes('from sellyond.procurement_order_lines prior')) return { rows: [], rowCount: 0 }
      if (sql.includes('limit 5000')) {
        return {
          rows: [{
            sku_id: '11111111-1111-4111-8111-111111111199',
            product_id: prodId,
            sku_code: 'PD2026120001-1',
            product_code: 'PD2026120001',
            name_zh: '普通商品',
            variant_attributes: {},
            barcode: null,
            supplier_sku_code: null,
            fields_complete: false,
          }],
          rowCount: 1,
        }
      }
      if (sql.includes('with target_products as')) {
        return { rows: [{ product_id: prodId, primary_image_url: null, product_sku_count: 1 }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Database
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const result = await new ProcurementService(database, capabilities).skuCandidates('user-a', 'tenant-a', '11111111-1111-4111-8111-111111111111')
  assert.deepEqual(result.candidates, [])
  assert.equal(result.level, 3)
  assert.equal(queries.some((sql) => sql.includes('with target_products as')), false)
})

test('skuCandidates filters out zero-score unrelated SKUs when positive matches exist and returns empty when all SKUs score zero', async () => {
  const prodHat = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
  const prodUnrelated = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2'
  let sourceTitle = '秋冬保暖针织帽'
  let sourceSpec: string | null = '颜色:豆沙色'
  const queries: Array<{ sql: string; values: readonly unknown[] }> = []

  const database = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      queries.push({ sql, values })
      if (sql.includes('from sellyond.procurement_order_lines l join sellyond.procurement_orders o')) {
        return {
          rows: [{
            source_platform: '1688',
            supplier_name_snapshot: '义乌供应商',
            external_product_id: '700330',
            external_sku_id: '800330',
            external_product_title: sourceTitle,
            external_spec_text: sourceSpec,
            external_supplier_sku_code: null,
            external_model: null,
            purpose: 'cross_border_stock',
            status: 'open',
          }],
          rowCount: 1,
        }
      }
      if (sql.includes('from sellyond.external_sku_mapping_memory')) return { rows: [], rowCount: 0 }
      if (sql.includes('from sellyond.procurement_order_lines prior')) return { rows: [], rowCount: 0 }
      if (sql.includes('limit 5000')) {
        return {
          rows: [
            {
              sku_id: '11111111-1111-4111-8111-111111113301',
              product_id: prodHat,
              sku_code: 'PD2026123301-1',
              product_code: 'PD2026123301',
              name_zh: '秋冬保暖针织帽',
              variant_attributes: { 颜色: '豆沙色' },
              barcode: null,
              supplier_sku_code: null,
              fields_complete: true,
            },
            {
              sku_id: '11111111-1111-4111-8111-111111113302',
              product_id: prodUnrelated,
              sku_code: 'PD2026123302-1',
              product_code: 'PD2026123302',
              name_zh: '厨房硅胶烘焙刮刀',
              variant_attributes: { 颜色: '墨绿色' },
              barcode: null,
              supplier_sku_code: null,
              fields_complete: true,
            },
          ],
          rowCount: 2,
        }
      }
      if (sql.includes('with target_products as')) {
        return {
          rows: [{ product_id: prodHat, primary_image_url: null, product_sku_count: 1 }],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Database
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const service = new ProcurementService(database, capabilities)

  // 1) 存在正分命中时，只返回 score > 0 的商品，0 分无关商品被过滤且不参与主图批量回填。
  const matched = await service.skuCandidates('user-a', 'tenant-a', '11111111-1111-4111-8111-111111111111')
  assert.equal(matched.candidates.length, 1)
  assert.equal(matched.candidates[0]?.skuCode, 'PD2026123301-1')
  assert.ok((matched.candidates[0]?.score ?? 0) > 0)
  assert.equal(matched.candidates.every((item) => item.score > 0), true)
  const metaQuery = queries.find((query) => query.sql.includes('with target_products as'))
  assert.deepEqual(metaQuery?.values[1], [prodHat])

  // 2) 全部候选为 0 分时返回空数组 candidates: [] 与 level: 3，且不查 enrichProductMeta。
  queries.length = 0
  sourceTitle = '钛合金便携折叠帐篷钉'
  sourceSpec = '规格:加长款'
  const allZero = await service.skuCandidates('user-a', 'tenant-a', '11111111-1111-4111-8111-111111111111')
  assert.deepEqual(allZero.candidates, [])
  assert.equal(allZero.level, 3)
  assert.equal(queries.some((query) => query.sql.includes('with target_products as')), false)
})

test('skuCandidates L1 exact branches (memory_exact/supplier_code/history_exact) and searchSkus full-catalog search remain unaffected', async () => {
  const prodId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1'
  const skuId = '11111111-1111-4111-8111-111111113310'
  const skuDetailRow = {
    sku_id: skuId,
    product_id: prodId,
    sku_code: 'PD2026123310-1',
    product_code: 'PD2026123310',
    name_zh: '完全不同名称的精密零件',
    variant_attributes: { 规格: '标准' },
    barcode: '6933100001',
    fields_complete: true,
  }
  const makeService = (mode: 'memory_exact' | 'supplier_code' | 'history_exact') => new ProcurementService({
    query: async (sql: string) => {
      if (sql.includes('from sellyond.procurement_order_lines l join sellyond.procurement_orders o')) {
        return {
          rows: [{
            source_platform: '1688',
            supplier_name_snapshot: '精密厂',
            external_product_id: '700331',
            external_sku_id: '800331',
            external_product_title: '源标题无重合',
            external_spec_text: '规格:特制',
            external_supplier_sku_code: mode === 'supplier_code' ? 'SUP-EXACT-330' : null,
            external_model: null,
            purpose: 'cross_border_stock',
            status: 'open',
          }],
          rowCount: 1,
        }
      }
      if (sql.includes('from sellyond.external_sku_mapping_memory')) {
        return mode === 'memory_exact' ? { rows: [{ id: 'mem-1', sku_id: skuId, hit_count: 3 }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (sql.includes('select distinct matches.sku_id')) {
        return mode === 'supplier_code' ? { rows: [{ sku_id: skuId }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (sql.includes('from sellyond.procurement_order_lines prior') && sql.includes('limit 2')) {
        return mode === 'history_exact' ? { rows: [{ sku_id: skuId }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (sql.includes('where s.organization_id=$1 and s.id=any($2::uuid[])')) {
        return { rows: [skuDetailRow], rowCount: 1 }
      }
      if (sql.includes('with target_products as')) {
        return { rows: [{ product_id: prodId, primary_image_url: null, product_sku_count: 1 }], rowCount: 1 }
      }
      if (sql.includes('order by s.sku_code limit')) {
        return { rows: [skuDetailRow], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Database, { require: async () => 'admin' } as unknown as CapabilityService)

  const memResult = await makeService('memory_exact').skuCandidates('user-a', 'tenant-a', '11111111-1111-4111-8111-111111111111')
  assert.equal(memResult.level, 1)
  assert.equal(memResult.candidates.length, 1)
  assert.equal(memResult.candidates[0]?.score, 100)
  assert.equal(memResult.candidates[0]?.method, 'memory_exact')

  const supResult = await makeService('supplier_code').skuCandidates('user-a', 'tenant-a', '11111111-1111-4111-8111-111111111111')
  assert.equal(supResult.level, 1)
  assert.equal(supResult.candidates.length, 1)
  assert.equal(supResult.candidates[0]?.score, 98)
  assert.equal(supResult.candidates[0]?.method, 'supplier_code')

  const histResult = await makeService('history_exact').skuCandidates('user-a', 'tenant-a', '11111111-1111-4111-8111-111111111111')
  assert.equal(histResult.level, 1)
  assert.equal(histResult.candidates.length, 1)
  assert.equal(histResult.candidates[0]?.score, 95)
  assert.equal(histResult.candidates[0]?.method, 'history_exact')

  // sku-search 全库搜索仍返回 score=0 的匹配结果，不被推荐过滤影响。
  const searched = await makeService('memory_exact').searchSkus('user-a', 'tenant-a', '精密零件')
  assert.equal(searched.candidates.length, 1)
  assert.equal(searched.candidates[0]?.skuCode, 'PD2026123310-1')
  assert.equal(searched.candidates[0]?.score, 0)
})

test('searchSkus supports multi-term cross-field AND matching with variant_attributes, non-shadowed barcode, exists supplier_skus, and productId expansion', async () => {
  const queries: Array<{ sql: string; values: readonly unknown[] }> = []
  const prodId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
  const database = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      queries.push({ sql, values })
      if (sql.includes('with target_products as')) {
        return { rows: [{ product_id: prodId, primary_image_url: 'https://cdn.example.test/hat.png', product_sku_count: 7 }], rowCount: 1 }
      }
      return {
        rows: [{
          sku_id: '11111111-1111-4111-8111-111111111201',
          product_id: prodId,
          sku_code: 'FLPD2026120002-1',
          product_code: 'FLPD2026120002',
          name_zh: '秋冬针织帽',
          variant_attributes: { 颜色: '豆沙色' },
          barcode: '6901234567890',
          fields_complete: true,
        }],
        rowCount: 1,
      }
    },
  } as unknown as Database
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const service = new ProcurementService(database, capabilities)

  // 多词跨字段搜索（超过 5 词自动截断到 5 词）
  const searched = await service.searchSkus('user-a', 'tenant-a', '针织帽 豆沙色 FLPD2026120002 条码1 词5 词6')
  assert.equal(searched.candidates.length, 1)
  assert.equal(searched.candidates[0]?.primaryImageUrl, 'https://cdn.example.test/hat.png')
  assert.equal(searched.candidates[0]?.productSkuCount, 7)
  assert.equal(searched.candidates[0]?.barcode, '6901234567890')
  const searchSql = queries[0]!.sql
  // 验证无 LEFT JOIN 笛卡尔膨胀、使用独立 barcode/sku_identifiers 与 jsonb_each_text 搜规格。
  assert.equal(searchSql.includes('left join'), false)
  assert.match(searchSql, /coalesce\(s\.barcode,''\) ilike \$2 or exists \(select 1 from sellyond\.sku_identifiers si/)
  assert.match(searchSql, /exists \(select 1 from sellyond\.supplier_skus ss/)
  assert.match(searchSql, /exists \(select 1 from jsonb_each_text\(s\.variant_attributes\) kv where kv\.value ilike \$2 or kv\.key ilike \$2\)/)
  assert.equal(queries[0]!.values.length, 6) // organizationId + 最多 5 个关键词

  // 传入 productId 且 q 为空时展开同款全部活跃 SKU（limit 200）
  queries.length = 0
  const expanded = await service.searchSkus('user-a', 'tenant-a', '', { productId: prodId })
  assert.equal(expanded.candidates.length, 1)
  assert.equal(expanded.candidates[0]?.reason, '同款商品规格')
  assert.match(queries[0]!.sql, /s\.product_id=\$2/)
  assert.match(queries[0]!.sql, /order by s\.sku_code limit 200/)
  assert.deepEqual(queries[0]!.values, ['tenant-a', prodId])

  // 同时传入 productId 与 q 时在同款内叠加过滤
  queries.length = 0
  await service.searchSkus('user-a', 'tenant-a', '豆沙色', { productId: prodId })
  assert.match(queries[0]!.sql, /s\.product_id=\$2/)
  assert.match(queries[0]!.sql, /jsonb_each_text\(s\.variant_attributes\)/)
  assert.deepEqual(queries[0]!.values, ['tenant-a', prodId, '%豆沙色%'])

  // 非法 productId 必须返回 400
  await assert.rejects(
    service.searchSkus('user-a', 'tenant-a', '', { productId: 'not-a-uuid' }),
    (error) => error instanceof AppError && error.status === 400 && error.code === 'invalid_product_id',
  )
})

test('HTTP routes: sku-search rejects invalid productId with 400 and product media allows purchase.view without catalog.view', async () => {
  const orgId = '11111111-1111-4111-8111-111111111111'
  const productId = '22222222-2222-4222-8222-222222222222'
  const mediaId = '33333333-3333-4333-8333-333333333333'
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  let memberCapabilities = new Set<string>(['purchase.view'])
  let isMember = true

  const queryHandler = async (sql: string, values: readonly unknown[] = []) => {
    if (sql.includes('from sellyond.sessions s')) {
      return { rows: [{ id: 'member-user', email: 'fixture+f979a1713bf697bb@example.invalid', display_name: 'Buyer', is_system_manager: false }], rowCount: 1 }
    }
    if (sql.includes('from sellyond.organization_members om') && sql.includes('join sellyond.organizations o')) {
      return { rows: isMember ? [{ '?column?': 1 }] : [], rowCount: isMember ? 1 : 0 }
    }
    if (sql.includes('select role from sellyond.organization_members')) {
      return { rows: [{ role: 'member' }], rowCount: 1 }
    }
    if (sql.includes('from unnest($2::text[]) as req(code)')) {
      const requested = values[1] as string[]
      const enabled = requested.some((code) => memberCapabilities.has(code))
      return { rows: [{ enabled }], rowCount: 1 }
    }
    if (sql.includes('from sellyond.product_media media')) {
      return { rows: [{ object_key: 'org/p/m.png', source_url: null, media_type: 'image/png' }], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  }
  const database = {
    query: queryHandler,
    transaction: async (run: (client: Queryable) => Promise<unknown>) => run({ query: queryHandler } as Queryable),
  } as unknown as Database

  const app = createApp(runtimeConfigFromEnvironment({}), {
    database,
    objectStorage: {
      put: async () => {},
      get: async () => new Response(pngBytes, { headers: { 'Content-Type': 'image/png' } }),
      delete: async () => {},
    },
  })
  const headers = { cookie: `${SESSION_COOKIE}=synthetic-session` }

  // 1. sku-search 非法 productId 返回 400
  const invalidSearch = await app.fetch(new Request(`http://localhost/api/organizations/${orgId}/procurement/sku-search?productId=bad-id`, { headers }))
  assert.equal(invalidSearch.status, 400)

  // 2. 仅拥有 purchase.view（无 catalog.view）的成员可读取商品主图，返回 200
  const purchaseOnlyMedia = await app.fetch(new Request(`http://localhost/api/organizations/${orgId}/products/${productId}/media/${mediaId}`, { headers }))
  assert.equal(purchaseOnlyMedia.status, 200)
  assert.equal(purchaseOnlyMedia.headers.get('content-type'), 'image/png')

  // 3. 既无 catalog.view 也无 purchase.view 时返回 403
  memberCapabilities = new Set<string>()
  const noCapabilityMedia = await app.fetch(new Request(`http://localhost/api/organizations/${orgId}/products/${productId}/media/${mediaId}`, { headers }))
  assert.equal(noCapabilityMedia.status, 403)

  // 4. 跨组织非成员仍然返回 403
  memberCapabilities = new Set<string>(['purchase.view'])
  isMember = false
  const crossOrgMedia = await app.fetch(new Request(`http://localhost/api/organizations/${orgId}/products/${productId}/media/${mediaId}`, { headers }))
  assert.equal(crossOrgMedia.status, 403)
})
