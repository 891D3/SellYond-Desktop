import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AppError } from './errors.js'
import type { Database } from './db.js'
import type { CapabilityService } from './capability-service.js'
import type { OzonCredentialProvider } from './ozon-credential-provider.js'
import { OzonOrdersService } from './ozon-orders-service.js'
import type { OzonClient } from './ozon-client.js'

test('label candidate list is sales.view protected and only selects tenant/store scoped awaiting-deliver fields', async () => {
  const statements: Array<{ sql: string; values: readonly unknown[] }> = []
  const database = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      statements.push({ sql, values })
      if (sql.includes('from sellyond.channel_accounts')) return { rows: [{ id: 'store-a' }], rowCount: 1 }
      if (sql.includes('count(*)::int count')) return { rows: [{ count: 1 }], rowCount: 1 }
      return { rows: [{ posting_number: 'SYNTH-LABEL-1', first_product_name: 'Synthetic item', shipment_date: '2026-12-20T12:00:00.000Z' }], rowCount: 1 }
    },
  } as unknown as Database
  const required: unknown[][] = []
  const capabilities = { require: async (...args: unknown[]) => { required.push(args); return 'admin' } } as unknown as CapabilityService
  const service = new OzonOrdersService(database, capabilities, {} as OzonCredentialProvider, {} as OzonClient)
  const result = await service.labelCandidates('user-a', 'tenant-a', 'store-a')

  assert.deepEqual(result.candidates, [{ postingNumber: 'SYNTH-LABEL-1', firstProductSummary: 'Synthetic item', shipmentDate: '2026-12-20T12:00:00.000Z' }])
  assert.equal(result.totalCount, 1)
  assert.ok(required.some((args) => args[0] === 'user-a' && args[1] === 'tenant-a' && args[2] === 'sales.view'))
  const candidatesQuery = statements.find(({ sql }) => sql.includes('from sellyond.channel_order_postings p'))
  assert.ok(candidatesQuery)
  assert.match(candidatesQuery.sql, /p\.organization_id=\$1 and p\.channel_account_id=\$2/)
  assert.match(candidatesQuery.sql, /p\.fulfillment_scheme='fbs'/)
  assert.match(candidatesQuery.sql, /awaiting_deliver/)
  assert.doesNotMatch(candidatesQuery.sql, /buyer|address|phone|p\.\*/i)
})

test('single or batch label request is validated before Ozon and writes only minimal per-posting audit rows', async () => {
  const statements: Array<{ sql: string; values: readonly unknown[] }> = []
  const database = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      statements.push({ sql, values })
      if (sql.includes('from sellyond.channel_accounts')) return { rows: [{ id: 'store-a' }], rowCount: 1 }
      if (sql.includes('from sellyond.channel_order_postings p')) return { rows: [{ posting_number: 'SYNTH-LABEL-1' }, { posting_number: 'SYNTH-LABEL-2' }], rowCount: 2 }
      return { rows: [], rowCount: 2 }
    },
  } as unknown as Database
  let requestedNumbers: string[] = []
  let requestCount = 0
  const credentials = {
    withAccountCredentials: async (_user: string, _org: string, _account: string, _permission: string, run: (value: { clientId: string; apiKey: string }) => Promise<unknown>) => run({ clientId: 'synthetic', apiKey: 'synthetic' }),
  } as unknown as OzonCredentialProvider
  const pdf = Buffer.from('%PDF-synthetic')
  let labelOptions: { onDiagnostic?: (value: import('./ozon-client.js').OzonPackageLabelDiagnostic) => void } | undefined
  const ozon = {
    packageLabels: async (_credentials: unknown, postingNumbers: string[], options?: typeof labelOptions) => {
      requestCount += 1
      requestedNumbers = postingNumbers
      labelOptions = options
      return { contentType: 'application/pdf', pdf, upstreamStatus: 200 }
    },
  } as unknown as OzonClient
  const service = new OzonOrdersService(database, { require: async () => 'admin' } as unknown as CapabilityService, credentials, ozon)
  const result = await service.printLabels('user-a', 'tenant-a', 'store-a', ['SYNTH-LABEL-1', 'SYNTH-LABEL-2'])
  assert.deepEqual(result.pdf, pdf)
  assert.equal(requestCount, 1)
  assert.deepEqual(requestedNumbers, ['SYNTH-LABEL-1', 'SYNTH-LABEL-2'])
  const audit = statements.find(({ sql }) => sql.includes('insert into sellyond.channel_order_label_print_logs'))
  assert.ok(audit)
  assert.match(audit.sql, /organization_id, channel_account_id, actor_id, posting_number, batch_id, outcome, error_category/)
  assert.deepEqual(audit.values.slice(0, 4), ['tenant-a', 'store-a', 'user-a', ['SYNTH-LABEL-1', 'SYNTH-LABEL-2']])
  assert.equal(audit.values[5], 'success')
  assert.equal(audit.values[6], null)
  assert.doesNotMatch(audit.sql, /pdf|address|phone|file_url|buyer/i)

  // 打印链路必须转交脱敏诊断，便于复盘“HTTP 200 但结构/状态异常”的上游响应。
  assert.ok(labelOptions?.onDiagnostic)
  const logged: unknown[][] = []
  const originalInfo = console.info
  console.info = (...args: unknown[]) => { logged.push(args) }
  try {
    labelOptions.onDiagnostic({
      endpoint: '/v2/posting/fbs/package-label/get',
      httpStatus: 200,
      contentType: 'application/json',
      jsonTopLevelKeys: ['file_url', 'status'],
      statusCode: 'pending',
      fileUrlPresent: false,
      errorCode: null,
    })
  } finally {
    console.info = originalInfo
  }
  assert.deepEqual(logged, [['[ozon_label_diagnostic]', {
    endpoint: '/v2/posting/fbs/package-label/get',
    httpStatus: 200,
    contentType: 'application/json',
    jsonTopLevelKeys: ['file_url', 'status'],
    statusCode: 'pending',
    fileUrlPresent: false,
    errorCode: null,
  }]])
  assert.doesNotMatch(JSON.stringify(logged), /https?:|signature|buyer|address/i)
})

test('cross-scope or no-longer-awaiting postings fail closed without Ozon calls or audit rows', async () => {
  let ozonCalls = 0
  let auditCalls = 0
  const database = {
    query: async (sql: string) => {
      if (sql.includes('from sellyond.channel_accounts')) return { rows: [{ id: 'store-a' }], rowCount: 1 }
      if (sql.includes('from sellyond.channel_order_postings p')) return { rows: [], rowCount: 0 }
      if (sql.includes('insert into sellyond.channel_order_label_print_logs')) auditCalls += 1
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Database
  const credentials = { withAccountCredentials: async () => { throw new Error('must not reach credentials') } } as unknown as OzonCredentialProvider
  const ozon = { packageLabels: async () => { ozonCalls += 1; throw new Error('must not call Ozon') } } as unknown as OzonClient
  const service = new OzonOrdersService(database, { require: async () => 'admin' } as unknown as CapabilityService, credentials, ozon)
  await assert.rejects(service.printLabels('user-a', 'tenant-a', 'store-a', ['FOREIGN-POSTING']), (error: unknown) =>
    error instanceof AppError && error.code === 'not_found' && error.status === 404)
  assert.equal(ozonCalls, 0)
  assert.equal(auditCalls, 0)
})

test('failed Ozon label requests write one failed audit row per posting with a fixed error category', async () => {
  const statements: Array<{ sql: string; values: readonly unknown[] }> = []
  const database = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      statements.push({ sql, values })
      if (sql.includes('from sellyond.channel_accounts')) return { rows: [{ id: 'store-a' }], rowCount: 1 }
      if (sql.includes('from sellyond.channel_order_postings p')) return { rows: [{ posting_number: 'SYNTH-LABEL-1' }], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    },
  } as unknown as Database
  const credentials = {
    withAccountCredentials: async (_user: string, _org: string, _account: string, _permission: string, run: (value: { clientId: string; apiKey: string }) => Promise<unknown>) => run({ clientId: 'synthetic', apiKey: 'synthetic' }),
  } as unknown as OzonCredentialProvider
  const ozon = { packageLabels: async () => { throw new AppError('channel_ozon_rate_limited', 429, 429) } } as unknown as OzonClient
  const service = new OzonOrdersService(database, { require: async () => 'admin' } as unknown as CapabilityService, credentials, ozon)

  await assert.rejects(service.printLabels('user-a', 'tenant-a', 'store-a', ['SYNTH-LABEL-1']), (error: unknown) =>
    error instanceof AppError && error.code === 'channel_ozon_rate_limited' && error.status === 429)
  const audit = statements.find(({ sql }) => sql.includes('insert into sellyond.channel_order_label_print_logs'))
  assert.ok(audit)
  assert.deepEqual(audit.values.slice(0, 4), ['tenant-a', 'store-a', 'user-a', ['SYNTH-LABEL-1']])
  assert.equal(audit.values[5], 'failed')
  assert.equal(audit.values[6], 'rate_limited')
})

test('order search includes internal SKU codes through tenant and account scoped active listing components', async () => {
  const queries: Array<{ sql: string; values: readonly unknown[] }> = []
  const database = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      queries.push({ sql, values })
      if (sql.includes('from sellyond.channel_accounts')) return { rows: [{ id: 'store' }], rowCount: 1 }
      if (sql.includes('group by normalized_status')) return { rows: [], rowCount: 0 }
      if (sql.includes('count(*)::int count')) return { rows: [{ count: 0 }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Database
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const service = new OzonOrdersService(database, capabilities, {} as OzonCredentialProvider, {} as OzonClient)

  await service.list('user', 'tenant-a', 'store-a', { status: 'all', q: 'SKU-Internal-7' })
  const listingQuery = queries.find(query => query.sql.includes('from sellyond.channel_order_postings p') && query.sql.includes('group by p.id'))
  assert.ok(listingQuery)
  assert.match(listingQuery.sql, /order_item\.organization_id=p\.organization_id/)
  assert.match(listingQuery.sql, /order_item\.channel_account_id=p\.channel_account_id/)
  assert.match(listingQuery.sql, /sku\.organization_id=order_item\.organization_id and sku\.id=order_item\.sku_id/)
  assert.match(listingQuery.sql, /order_item\.sku_id is not null/)
  assert.doesNotMatch(listingQuery.sql, /join sellyond\.listing_components component/)
  assert.match(listingQuery.sql, /sku\.sku_code ilike/)
  assert.match(listingQuery.sql, /coalesce\(p\.tracking_number,''\) ilike/)
  assert.doesNotMatch(listingQuery.sql, /select\s+p\.\*/i)
  assert.doesNotMatch(listingQuery.sql, /\bcancel_reason\b/i)
  assert.ok(listingQuery.values.includes('SKU-Internal-7'))
})

test('sync sends the ten legal unfulfilled status enums across its two request families', async () => {
  const requests: string[][] = []
  const database = {
    query: async () => ({ rows: [], rowCount: 0 }),
    transaction: async () => { throw new Error('unexpected transaction') },
  } as unknown as Database
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const credentials = { withAccountCredentials: async (_userId: string, _organizationId: string, _accountId: string, _permission: string, run: (value: { clientId: string; apiKey: string }) => Promise<void>) => run({ clientId: 'synthetic', apiKey: 'synthetic' }) } as unknown as OzonCredentialProvider
  const ozon = {
    listFbsPostings: async () => ({ postings: [], has_next: false, cursor: '' }),
    listFbsUnfulfilled: async (_credentials: unknown, request: { filter: { statuses: string[] } }) => {
      requests.push(request.filter.statuses)
      return { postings: [], has_next: false, cursor: '' }
    },
  } as unknown as OzonClient
  const service = new OzonOrdersService(database, capabilities, credentials, ozon)
  const executeSync = (service as unknown as { executeSync: (...args: string[]) => Promise<void> }).executeSync
  await executeSync.call(service, 'user', 'tenant', 'account', 'run', '2026-12-01T00:00:00.000Z', '2026-12-14T00:00:00.000Z')

  const legalStatuses = [
    'awaiting_packaging', 'awaiting_registration', 'acceptance_in_progress', 'awaiting_approve',
    'awaiting_deliver', 'arbitration', 'client_arbitration', 'not_accepted', 'delivering', 'driver_pickup',
  ]
  assert.deepEqual(requests.flat(), legalStatuses)
  assert.equal(requests.length, 2)
  assert.ok(requests.every(statuses => statuses.every(status => legalStatuses.includes(status))))
})

test('long selected sync windows split FBS list queries and deduplicate repeated posting candidates', async () => {
  const requests: Array<{ since: string; to: string }> = []
  let detailReads = 0
  const database = {
    query: async () => ({ rows: [], rowCount: 0 }),
    transaction: async () => { throw new Error('posting detail failure must prevent persistence') },
  } as unknown as Database
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const credentials = { withAccountCredentials: async (_userId: string, _organizationId: string, _accountId: string, _permission: string, run: (value: { clientId: string; apiKey: string }) => Promise<void>) => run({ clientId: 'synthetic', apiKey: 'synthetic' }) } as unknown as OzonCredentialProvider
  const ozon = {
    listFbsPostings: async (_credentials: unknown, request: { filter: { since: string; to: string } }) => {
      requests.push(request.filter)
      return { postings: [{ posting_number: 'SYNTH-REPEATED-DELIVERED', status: 'delivered' }], has_next: false, cursor: '' }
    },
    listFbsUnfulfilled: async () => ({ postings: [], has_next: false, cursor: '' }),
    getFbsPosting: async () => { detailReads += 1; throw new Error('synthetic detail failure') },
  } as unknown as OzonClient
  const service = new OzonOrdersService(database, capabilities, credentials, ozon)
  const executeSync = (service as unknown as { executeSync: (...args: string[]) => Promise<void> }).executeSync
  await executeSync.call(service, 'user', 'tenant-a', 'store-a', 'run', '2026-06-17T00:00:00.000Z', '2026-12-14T00:00:00.000Z')

  assert.equal(requests.length, 2)
  assert.deepEqual(requests, [
    { since: '2026-06-17T00:00:00.000Z', to: '2026-09-15T00:00:00.000Z' },
    { since: '2026-09-15T00:00:00.000Z', to: '2026-12-14T00:00:00.000Z' },
  ])
  assert.equal(detailReads, 1)
})

test('order detail keeps local SKU foreign keys and resolves images with tenant-scoped unique listing matches', async () => {
  const queries: string[] = []
  const database = {
    query: async (sql: string) => {
      queries.push(sql)
      if (sql.includes('from sellyond.channel_accounts')) return { rows: [{ id: 'store' }], rowCount: 1 }
      if (sql.includes('from sellyond.channel_order_postings p where')) return { rows: [{ id:'posting',posting_number:'SYNTH-1',raw_status:'delivering',normalized_status:'delivering',fulfillment_scheme:'fbs',fulfillment_subtype:'ozon',available_actions:[] }],rowCount:1 }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Database
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const service = new OzonOrdersService(database,capabilities,{} as OzonCredentialProvider,{} as OzonClient)
  await service.detail('user','tenant-a','store-a','SYNTH-1')
  const postingQuery=queries.find(sql=>sql.includes('from sellyond.channel_order_postings p where'))
  assert.ok(postingQuery)
  assert.doesNotMatch(postingQuery,/select\s+p\.\*/i)
  assert.doesNotMatch(postingQuery,/\bcancel_reason\b/i)
  const itemQuery=queries.find(sql=>sql.includes('from sellyond.channel_order_items i'))
  assert.ok(itemQuery)
  assert.match(itemQuery,/s\.id=i\.sku_id/)
  assert.match(itemQuery,/p\.id=i\.product_id/)
  assert.match(itemQuery,/s\.product_id=i\.product_id/)
  // 保留 PR #271 对本地 SKU 与商品外键的约束，并验证 Item 143 的安全图片回填。
  assert.match(itemQuery,/join lateral/)
  assert.match(itemQuery,/image_listing\.organization_id=details\.organization_id/)
  assert.match(itemQuery,/details\.channel_account_id=i\.channel_account_id/)
  assert.match(itemQuery,/image_listing\.external_listing_id=i\.offer_id/)
  assert.match(itemQuery,/identifier_type='channel_sku'/)
  assert.match(itemQuery,/count\(distinct candidate\.id\)/)
  assert.match(itemQuery,/image_urls->>0/)
})

test('order DTO calculates missing products amount without merging currencies and sanitizes JSON number commissions', () => {
  const service = new OzonOrdersService({ query:async()=>({rows:[],rowCount:0}) } as unknown as Database,{} as CapabilityService,{} as OzonCredentialProvider,{} as OzonClient)
  const dto=(service as unknown as {dto:(row:Record<string,unknown>)=>Record<string,unknown>}).dto
  const result=dto.call(service,{id:'posting-1',posting_number:'SYNTH-1',raw_status:'delivering',normalized_status:'delivering',currency_code:null,products_amount:null,items:[
    {price:0.1,quantity:3,currencyCode:'RUB'},
    {price:'1.005000',quantity:2,currencyCode:'RUB'},
    {price:'5.00',quantity:2,currencyCode:'USD'},
  ],financial_data:{products:[{commissionAmount:6.2,currencyCode:'RUB'}]}})
  assert.equal(result.productsAmount,null)
  assert.deepEqual(result.productsAmounts,[{currencyCode:'RUB',amount:'2.310000'},{currencyCode:'USD',amount:'10.000000'}])
  assert.equal((result.items as Array<{price:string|null}>)[0]!.price,'0.1')
  assert.deepEqual(result.financialData,{products:[{commissionAmount:'6.2',currencyCode:'RUB'}]})
})

test('unresolved detail conflict only marks reconciliation and preserves last known posting status', async () => {
  const statements: string[] = []
  const client = {
    query: async (sql: string) => {
      statements.push(sql)
      if (sql.startsWith('select id,raw_status')) return { rows:[{id:'posting-1',raw_status:'delivering',raw_substatus:'in_transit',normalized_status:'delivering',source_updated_at:'2026-12-13T10:00:00Z'}],rowCount:1 }
      return { rows:[],rowCount:1 }
    },
  }
  const service = new OzonOrdersService({query:async()=>({rows:[],rowCount:0})} as unknown as Database,{} as CapabilityService,{} as OzonCredentialProvider,{} as OzonClient)
  const persist = (service as unknown as { persistPosting: (...args: unknown[])=>Promise<void> }).persistPosting
  await persist.call(service,client,'tenant-a','store-a','user-1','run-1',{posting_number:'SYNTH-1',status:'awaiting_packaging',substatus:'created',products:[]},'detail_conflict_retained','2026-12-13T10:00:00Z',true)
  assert.equal(statements.length,2)
  assert.match(statements[1]!,/set status_reconciliation='detail_conflict_retained'/)
  assert.doesNotMatch(statements[1]!,/raw_status\s*=|raw_substatus\s*=/)
  assert.equal(statements.some(sql=>sql.includes('channel_order_status_events')),false)
})

test('list/detail disagreement triggers a detail reread and accepts a repeated detail state', async () => {
  const reads=[
    {result:{posting_number:'SYNTH-1',status:'delivering',substatus:'in_transit',status_updated_at:'2026-12-13T10:00:00Z'}},
    {result:{posting_number:'SYNTH-1',status:'delivering',substatus:'in_transit',status_updated_at:'2026-12-13T10:00:00Z'}},
  ]
  const database={query:async()=>({rows:[],rowCount:0})} as unknown as Database
  const capabilities={require:async()=> 'admin'} as unknown as CapabilityService
  const ozon={getFbsPosting:async()=>reads.shift()} as unknown as OzonClient
  const service=new OzonOrdersService(database,capabilities,{} as OzonCredentialProvider,ozon)
  const confirm=(service as unknown as {confirmPosting:(...args:unknown[])=>Promise<{value:Record<string,unknown>;reconciliation:string;statusConflict:boolean}>}).confirmPosting
  const result=await confirm.call(service,{clientId:'synthetic',apiKey:'synthetic'},'tenant-a','store-a','SYNTH-1',{posting_number:'SYNTH-1',status:'awaiting_packaging',substatus:'created'})
  assert.equal(result.value.status,'delivering')
  assert.equal(result.reconciliation,'detail_reread_confirmed')
  assert.equal(result.statusConflict,false)
})

test('order detail never returns cancel_reason and re-sanitizes persisted nested JSON before DTO output', async () => {
  const queries: string[] = []
  const database = {
    query: async (sql: string) => {
      queries.push(sql)
      if (sql.includes('from sellyond.channel_accounts')) return { rows: [{ id:'store' }], rowCount:1 }
      if (sql.includes('from sellyond.channel_order_postings p where')) return { rows:[{
        id:'posting-1', posting_number:'SYNTH-PII-1', raw_status:'cancelled', normalized_status:'cancelled',
        fulfillment_scheme:'fbs', fulfillment_subtype:'ozon', cancellation_initiator:'client', cancellation_type:'client',
        cancelled_after_ship:false, cancel_reason_id:'44', cancel_reason:'Alice Example lives at 123 Test Street', affect_cancellation_rating:false,
        requirements:{products_requiring_gtd:['SKU-1'],buyer_name:'Synthetic Buyer',phone:'5551234567',address:'123 Test Street'},
        packages:[{posting_number:'SYNTH-PACKAGE-1',products:[{product_id:93001,offer_id:'SYNTH-OFFER-1',sku:9300001,quantity:1,phone:'5551234567'}],buyer_name:'Synthetic Buyer'}],
        barcodes:{lower_barcode:'LOWER-1',upper_barcode:'UPPER-1',address:'123 Test Street'}, available_actions:[], items:[], financial_data:{},
      }],rowCount:1 }
      return { rows:[],rowCount:0 }
    },
  } as unknown as Database
  const capabilities = { require: async () => 'admin' } as unknown as CapabilityService
  const service = new OzonOrdersService(database,capabilities,{} as OzonCredentialProvider,{} as OzonClient)
  const result = await service.detail('user','tenant-a','store-a','SYNTH-PII-1') as { order: Record<string, unknown> }
  assert.equal('cancelReason' in result.order,false)
  assert.equal(result.order.cancelReasonId,'44')
  assert.deepEqual(result.order.requirements,{products_requiring_gtd:['SKU-1']})
  assert.deepEqual(result.order.packages,[{posting_number:'SYNTH-PACKAGE-1',products:[{product_id:'93001',offer_id:'SYNTH-OFFER-1',sku:'9300001',quantity:1}]}])
  assert.deepEqual(result.order.barcodes,{lower_barcode:'LOWER-1',upper_barcode:'UPPER-1'})
  assert.doesNotMatch(JSON.stringify(result),/Alice Example|Synthetic Buyer|5551234567|123 Test Street/)
  assert.equal(queries.length,4)
})

test('posting persistence discards cancellation free text and allowlists nested PII-bearing JSON', async () => {
  const calls: Array<{sql:string;values:readonly unknown[]}> = []
  const client = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      calls.push({sql,values})
      if (sql.startsWith('select id,raw_status')) return {rows:[],rowCount:0}
      if (sql.startsWith('insert into sellyond.channel_order_postings')) return {rows:[{id:'posting-1'}],rowCount:1}
      if (sql.startsWith('select distinct l.id')) return {rows:[],rowCount:0}
      if (sql.startsWith('select coalesce(details.primary_image_url')) return {rows:[{image_url:'https://synthetic.example/image.webp'}],rowCount:1}
      return {rows:[],rowCount:1}
    },
  }
  const service = new OzonOrdersService({query:async()=>({rows:[],rowCount:0})} as unknown as Database,{} as CapabilityService,{} as OzonCredentialProvider,{} as OzonClient)
  const persist = (service as unknown as {persistPosting:(...args:unknown[])=>Promise<void>}).persistPosting
  await persist.call(service,client,'tenant-a','store-a','user-1','run-1',{
    posting_number:'SYNTH-PII-1',status:'cancelled',substatus:'cancelled_by_client',order_id:9001,order_number:'SYNTH-ORDER-1',
    cancellation:{cancelled_after_ship:false,cancel_reason_id:44,cancel_reason:'Alice Example lives at 123 Test Street',cancellation_type:'client',cancellation_initiator:'client',affect_cancellation_rating:false},
    requirements:{products_requiring_gtd:['SKU-1'],buyer_name:'Synthetic Buyer',phone:'5551234567',address:'123 Test Street'},
    packages:[{posting_number:'SYNTH-PACKAGE-1',products:[{product_id:93001,offer_id:'SYNTH-OFFER-1',sku:9300001,quantity:1,phone:'5551234567'}],buyer_name:'Synthetic Buyer'}],
    barcodes:{lower_barcode:'LOWER-1',upper_barcode:'UPPER-1',address:'123 Test Street'},
    in_process_at:'2026-12-13T09:30:00Z',
    products:[{product_id:93001,offer_id:'SYNTH-OFFER-1',sku:9300001,name:'Synthetic item',quantity:1,price:{amount:'10.00',currency:'RUB'}}],
  })
  const insert = calls.find((call) => call.sql.startsWith('insert into sellyond.channel_order_postings'))
  assert.ok(insert)
  assert.doesNotMatch(insert.sql,/\bcancel_reason\b/i)
  assert.equal(insert.sql.includes('cancel_reason_id'),true)
  assert.equal(insert.values.length,40)
  assert.equal(insert.values[32],'user-1')
  assert.equal(insert.values[36],'fbs')
  assert.equal(insert.values[37],'unknown')
  assert.equal(insert.values[38],null)
  assert.equal(insert.values[39],null)
  assert.equal(insert.values[20],'RUB')
  assert.equal(insert.values[21],'10.000000')
  assert.equal(insert.values[30],null, 'in_process_at must not be used as a platform status timestamp')
  assert.match(insert.sql,/status_reconciliation=\$36,source_updated_at=\$31::timestamptz,observed_at=\$32::timestamptz,last_actor_id=\$33/)
  assert.match(insert.sql,/tracking_number=\$34,destination_city=\$35/)
  assert.deepEqual(JSON.parse(String(insert.values[27])),{products_requiring_gtd:['SKU-1']})
  assert.deepEqual(JSON.parse(String(insert.values[28])),[{posting_number:'SYNTH-PACKAGE-1',products:[{product_id:'93001',offer_id:'SYNTH-OFFER-1',sku:'9300001',quantity:1}]}])
  assert.deepEqual(JSON.parse(String(insert.values[29])),{lower_barcode:'LOWER-1',upper_barcode:'UPPER-1'})
  assert.doesNotMatch(JSON.stringify(insert.values),/Alice Example|Synthetic Buyer|5551234567|123 Test Street/)
  const imageLookup=calls.find(call=>call.sql.startsWith('select coalesce(details.primary_image_url'))
  assert.ok(imageLookup)
  assert.match(imageLookup.sql,/identifier_type='channel_sku'/)
  const itemInsert=calls.find(call=>call.sql.startsWith('insert into sellyond.channel_order_items'))
  assert.ok(itemInsert)
  assert.equal(itemInsert.values[12],'https://synthetic.example/image.webp')
})

test('legacy shipped raw states are projected as shipped before migration backfill', async () => {
  const queries: Array<{sql:string;values:readonly unknown[]}> = []
  const database = { query: async (sql:string, values:readonly unknown[] = []) => {
    queries.push({sql,values})
    if (sql.includes('from sellyond.channel_accounts')) return {rows:[{id:'store'}],rowCount:1}
    if (sql.startsWith('select case when (p.raw_status=')) return {rows:[{normalized_status:'shipped',count:3}],rowCount:1}
    if (sql.startsWith('select count(*)::int count')) return {rows:[{count:3}],rowCount:1}
    if (sql.startsWith('select p.id')) return {rows:[{id:'posting-1',posting_number:'SYNTH-SHIPPED',raw_status:'awaiting_deliver',raw_substatus:'posting_in_carriage',normalized_status:'awaiting_deliver',items:[]}],rowCount:1}
    return {rows:[],rowCount:0}
  }} as unknown as Database
  const service = new OzonOrdersService(database,{require:async()=> 'admin'} as unknown as CapabilityService,{} as OzonCredentialProvider,{} as OzonClient)
  const result = await service.list('user','tenant-a','store',{status:'shipped'})
  assert.equal(result.orders[0]?.normalizedStatus,'shipped')
  assert.deepEqual(result.counts,{shipped:3})
  assert.match(queries.find((query) => query.sql.startsWith('select count(*)::int count'))!.sql,/p\.raw_substatus='posting_in_carriage'/)
  assert.equal(queries.at(-1)?.values[2],'shipped')
})

test('order list scopes historical-regression EXISTS to organization, store, and posting in one query', async () => {
  const statements: Array<{ sql: string; values: readonly unknown[] }> = []
  const database = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      statements.push({ sql, values })
      if (sql.includes('from sellyond.channel_accounts')) return { rows: [{ id: 'store-a' }], rowCount: 1 }
      if (sql.startsWith('select case when (p.raw_status=')) return { rows: [{ normalized_status: 'shipped', count: 2 }], rowCount: 1 }
      if (sql.startsWith('select count(*)::int count')) return { rows: [{ count: 2 }], rowCount: 1 }
      if (sql.startsWith('select p.id')) return { rows: [
        { id: 'posting-regressed', posting_number: 'SYNTH-REGRESSED', raw_status: 'acceptance_in_progress', raw_substatus: 'posting_acceptance_in_progress', normalized_status: 'shipped', was_regressed: true, items: [] },
        { id: 'posting-normal', posting_number: 'SYNTH-NORMAL', raw_status: 'sent_by_seller', raw_substatus: null, normalized_status: 'shipped', was_regressed: false, items: [] },
      ], rowCount: 2 }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Database
  const service = new OzonOrdersService(database, { require: async () => 'admin' } as unknown as CapabilityService, {} as OzonCredentialProvider, {} as OzonClient)

  const result = await service.list('user-a', 'tenant-a', 'store-a', { status: 'shipped' })
  assert.deepEqual(result.orders.map((order) => order.wasRegressed), [true, false])
  for (const order of result.orders) {
    assert.equal('regressionCount' in order, false)
    assert.equal('lastRegressionAt' in order, false)
    assert.equal('lastRegression' in order, false)
    assert.equal('regressionCounts' in result, false)
  }
  const listQueries = statements.filter(({ sql }) => sql.startsWith('select p.id'))
  assert.equal(listQueries.length, 1)
  assert.match(listQueries[0]!.sql, /exists\(select 1 from sellyond\.channel_order_status_events regression_event/)
  assert.match(listQueries[0]!.sql, /regression_event\.organization_id=p\.organization_id and regression_event\.channel_account_id=p\.channel_account_id and regression_event\.posting_id=p\.id and regression_event\.is_regression=true/)
  assert.doesNotMatch(listQueries[0]!.sql, /regressionOnly|regression_count|last_regression/i)
  assert.equal(statements.filter(({ sql }) => sql.includes('channel_order_status_events')).length, 1)
})

async function persistDeliveringDate(existingDate: string | null, incomingDate: string | null) {
  const state = { deliveringDate: existingDate }
  let conflictSql = ''
  const client = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      if (sql.startsWith('select id,raw_status')) return { rows:[{ id:'posting-1',raw_status:'delivering',raw_substatus:'in_transit',normalized_status:'delivering',source_updated_at:'2026-12-13T10:00:00Z' }],rowCount:1 }
      if (sql.startsWith('insert into sellyond.channel_order_postings')) {
        conflictSql = sql
        state.deliveringDate = state.deliveringDate ?? values[26] as string | null
        return { rows:[{ id:'posting-1' }],rowCount:1 }
      }
      return { rows:[],rowCount:1 }
    },
  }
  const service = new OzonOrdersService({query:async()=>({rows:[],rowCount:0})} as unknown as Database,{} as CapabilityService,{} as OzonCredentialProvider,{} as OzonClient)
  const persist = (service as unknown as {persistPosting:(...args:unknown[])=>Promise<void>}).persistPosting
  await persist.call(service,client,'tenant-a','store-a','user-1','run-1',{
    posting_number:'SYNTH-HANDOFF-001',status:'delivering',substatus:'in_transit',status_updated_at:'2026-12-13T10:00:00Z',
    delivering_date:incomingDate,products:[],
  })
  assert.match(conflictSql,/delivering_date=coalesce\(channel_order_postings\.delivering_date,excluded\.delivering_date\)/)
  return state.deliveringDate
}

test('posting conflict does not clear a previously known delivering date with null', async () => {
  assert.equal(await persistDeliveringDate('2026-12-13T09:45:00Z',null),'2026-12-13T09:45:00Z')
})

test('posting conflict fills a null delivering date with the first known value', async () => {
  assert.equal(await persistDeliveringDate(null,'2026-12-13T09:45:00Z'),'2026-12-13T09:45:00.000Z')
})

test('posting conflict does not replace the first known delivering date with a later different value', async () => {
  assert.equal(await persistDeliveringDate('2026-12-13T09:45:00Z','2026-12-13T10:15:00Z'),'2026-12-13T09:45:00Z')
})
