import { createServer } from 'node:http'

// 本机受控 Seller API 替身只接受合成凭证，不打印请求头、请求体或响应原文。
const port = Number(process.env.SELLYOND_E2E_OZON_STUB_PORT ?? 8791)
const transitionSyncCounts = new Map()
const volumeFallbackCalls = new Map()
const rfbsStockCalls = new Map()
const priceCalls = new Map()
const requestCounts = new Map()
const gwt92MultiStateOrders = [
  { postingNumber: 'SYNTH-92-AWAITING-PACKAGING-1', status: 'awaiting_packaging', substatus: 'posting_created' },
  { postingNumber: 'SYNTH-92-AWAITING-DELIVER', status: 'awaiting_deliver', substatus: 'posting_received' },
  { postingNumber: 'SYNTH-92-SHIPPED-CARRIAGE', status: 'awaiting_deliver', substatus: 'posting_in_carriage' },
  { postingNumber: 'SYNTH-92-SHIPPED-ACCEPTANCE', status: 'acceptance_in_progress', substatus: 'posting_acceptance_in_progress' },
  { postingNumber: 'SYNTH-92-DELIVERING', status: 'delivering', substatus: 'in_transit' },
  { postingNumber: 'SYNTH-92-DELIVERED', status: 'delivered', substatus: 'delivered' },
  { postingNumber: 'SYNTH-92-EXCEPTION', status: 'arbitration', substatus: 'arbitration_started' },
  { postingNumber: 'SYNTH-92-CANCELLED', status: 'cancelled', substatus: 'cancelled_by_client' },
  { postingNumber: 'SYNTH-92-UNKNOWN', status: 'future_status_92', substatus: 'future_substatus_92' },
]
const shippedPreviewOrders = [
  { postingNumber: 'SYNTH-SHIPPED-PREVIEW-CARRIAGE', status: 'awaiting_deliver', substatus: 'posting_in_carriage' },
  { postingNumber: 'SYNTH-SHIPPED-PREVIEW-ACCEPTANCE', status: 'acceptance_in_progress', substatus: 'posting_acceptance_in_progress' },
  { postingNumber: 'SYNTH-SHIPPED-PREVIEW-SELLER', status: 'sent_by_seller', substatus: 'posting_awaiting_registration' },
]
function syntheticOrder(postingNumber, status, substatus, revision, tplIntegrationType = 'ozon') {
  return {
    posting_number: postingNumber, order_id: 930001, order_number: 'SYNTH-ORDER-930001', status, substatus,
    ...(status !== 'acceptance_in_progress' && substatus !== 'posting_in_carriage' ? { status_updated_at: revision > 1 ? '2026-12-13T12:00:00Z' : '2026-12-13T10:00:00Z' } : {}),
    delivering_date: status === 'delivering' ? '2026-12-13T09:45:00Z' : null,
    tracking_number: 'SYNTH-TRACKING-93001',
    created_at: '2026-12-13T09:00:00Z', in_process_at: '2026-12-13T09:30:00Z', shipment_date: '2026-12-14T12:00:00Z',
    delivery_method: { id: 7001, name: 'Synthetic delivery', warehouse_id: 7001, warehouse: 'Synthetic warehouse', tpl_provider_id: 24, tpl_provider: 'Synthetic carrier' },
    tpl_integration_type: tplIntegrationType, cancellation: {}, products: [{ product_id: 93001, offer_id: 'SYNTH-OFFER-93001', sku: 9300001, name: 'Synthetic order item', quantity: 2, price: { amount: '120.50', currency: 'RUB' }, currency_code: 'RUB' }],
    requirements: { products_requiring_mandatory_mark: [], products_requiring_gtd: [], products_requiring_rnpt: [], buyer_name: 'Synthetic Buyer', phone: '5551234567', address: '123 Test Street', unknown_contact: { name: 'Nested Synthetic Buyer' } },
    packages: [{ posting_number: `SYNTH-PACKAGE-${postingNumber}`, products: [{ product_id: 93001, offer_id: 'SYNTH-OFFER-93001', sku: 9300001, quantity: 1, buyer_phone: '5551234567' }], buyer_name: 'Synthetic Buyer', address: '123 Test Street' }],
    barcodes: { upper_barcode: 'SYNTH-UPPER-93001', lower_barcode: 'SYNTH-LOWER-93001', buyer_name: 'Synthetic Buyer', phone: '5551234567', address: '123 Test Street' },
    analytics_data: { city: 'Synthetic City', tpl_provider_id: 24, tpl_provider: 'Synthetic carrier', delivery_date_begin: '2026-12-15T00:00:00Z', delivery_date_end: '2026-12-16T12:00:00Z' },
    available_actions: ['ship', 'cancel'], financial_data: { products: [{ product_id: 93001, quantity: 2, price: '120.50', currency_code: 'RUB', commission_amount: '6.20' }] },
  }
}
// 订单窗口 E2E 用相对当前时间生成合成已送达货件，验证窗口外货件不会被同步。
function syntheticWindowOrders() {
  return [10, 45, 100, 400].map((ageDays) => {
    const eventAt = new Date(Date.now() - ageDays * 86400000).toISOString()
    return { postingNumber: `SYNTH-WINDOW-DELIVERED-${ageDays}`, status: 'delivered', substatus: 'delivered', eventAt }
  })
}
// DemoStore 合成场景固定生成 180 个分页商品，供在线同步端到端检查使用。
const demostoreInventoryProduct = (index) => ({
  product_id: 992000 + index,
  offer_id: `SYNTH-FLENSURE-${String(index).padStart(3, '0')}`,
  sku: 993000 + index,
})
const isDemoStoreInventoryClient = (clientId) => typeof clientId === 'string'
  && (clientId === 'synthetic-demostore-inventory' || clientId.startsWith('synthetic-demostore-inventory-'))
const server = createServer((request, response) => {
  if (request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}')
    return
  }

  // 订单 E2E 的商品主图由本地合成 SVG 提供，避免截图依赖外网资源。
  if (request.method === 'GET' && request.url === '/synthetic-order-main-image.svg') {
    response.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8' }).end('<svg xmlns="http://www.w3.org/2000/svg" width="48" height="64" viewBox="0 0 48 64"><rect width="48" height="64" rx="4" fill="#dbeafe"/><path d="M10 18h28v30H10z" fill="#2563eb"/><path d="m10 25 14 8 14-8M24 33v15" fill="none" stroke="#fff" stroke-width="2"/></svg>')
    return
  }

  // 商品报告文件模拟为仅在 loopback 暴露的 CSV 下载；拒绝任何 Seller 凭证头。
  if (request.method === 'GET' && request.url === '/report.csv') {
    if (request.headers['client-id'] || request.headers['api-key'] || request.headers.authorization) {
      response.writeHead(400, { 'content-type': 'text/plain' }).end('unexpected_auth_header')
      return
    }
    response.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' }).end([
      'Ozon Product ID;Артикул;FBO Ozon SKU ID;FBS Ozon SKU ID;CrossBorder Ozon SKU;Цена на сайте, руб.',
      '991001;SYNTH-LIST-1;882101;882001;882201;0,00',
      '991003',
      '991002;SYNTH-LIST-2;882102;882002;882202;1 890,25',
      '991004;SYNTH-LIST-3;882104;882004;882204;333,00',
      '991005;SYNTH-TRANSITION;882105;882005;882205;444,00',
    ].join('\n'))
    return
  }

  if (request.method === 'GET' && request.url === '/synthetic-package-label.pdf') {
    if (request.headers['client-id'] || request.headers['api-key'] || request.headers.authorization) {
      response.writeHead(400, { 'content-type': 'text/plain' }).end('unexpected_auth_header')
      return
    }
    response.writeHead(200, { 'content-type': 'application/pdf' }).end('%PDF-1.4 synthetic package label')
    return
  }

  if (request.method === 'GET' && request.url?.startsWith('/__requests?')) {
    const query = new URL(request.url, `http://127.0.0.1:${port}`).searchParams
    const key = `${query.get('clientId') ?? ''}:${query.get('path') ?? ''}`
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ count: requestCounts.get(key) ?? 0 }))
    return
  }

  const chunks = []
  let size = 0
  request.on('data', (chunk) => {
    size += chunk.length
    if (size <= 16_384) chunks.push(chunk)
    else request.destroy()
  })
  request.on('end', () => {
    const clientId = request.headers['client-id']
    const apiKey = request.headers['api-key']
    if (typeof clientId === 'string') {
      const key = `${clientId}:${request.url ?? ''}`
      requestCounts.set(key, (requestCounts.get(key) ?? 0) + 1)
    }
    const send = (status, payload) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload))
    const allowedMethods = new Set(['/v1/roles', '/v1/seller/info', '/v3/product/list', '/v3/product/info/list',
      '/v1/report/products/create', '/v1/report/info', '/v2/warehouse/list', '/v4/product/info/stocks',
      '/v2/product/info/stocks-by-warehouse/fbs', '/v1/analytics/stocks', '/v1/product/rating-by-sku', '/v5/product/info/prices', '/v2/review/list',
      '/v4/posting/fbs/list','/v4/posting/fbs/unfulfilled/list','/v3/posting/fbs/get',
      '/v3/posting/fbs/package-label/create','/v2/posting/fbs/package-label/get'])
    if (request.method !== 'POST' || !allowedMethods.has(request.url)) {
      send(404, { error: 'not_found' })
      return
    }
    if (typeof clientId !== 'string' || typeof apiKey !== 'string' || !chunks.length) {
      send(400, { error: 'invalid_test_request' })
      return
    }
    if (clientId === 'synthetic-rejected-client') {
      send(401, { error: 'rejected' })
      return
    }
    if (request.url === '/v4/posting/fbs/list' || request.url === '/v4/posting/fbs/unfulfilled/list') {
      let input
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { send(400, { error: 'invalid_test_request' }); return }
      const orderList = request.url === '/v4/posting/fbs/list'
      const filter = input?.filter
      const hasCutoffWindow = Boolean(filter?.cutoff_from && filter?.cutoff_to)
      const hasDeliveryWindow = Boolean(filter?.delivering_date_from && filter?.delivering_date_to)
      if (!filter || typeof input.cursor !== 'string' || input.limit < 1 || input.limit > 100
        || (orderList && (!filter.since || !filter.to || 'since' in input || !input.with || input.with.legal_info !== false))
        || (!orderList && (hasCutoffWindow === hasDeliveryWindow || 'offset' in input || !Array.isArray(filter.statuses) || input.with?.legal_info !== false))) {
        send(400, { error: 'invalid_test_order_request' }); return
      }
      if (!orderList) { send(200, { postings: [], count: 0, cursor: '', has_next: false }); return }
      if (clientId.startsWith('synthetic-orders-invalid-credentials-')) {
        send(401, { error: 'synthetic_orders_credentials_rejected' }); return
      }
      if (clientId.startsWith('synthetic-orders-page-failure-')) {
        if (input.cursor === '') send(200, { postings: [{ posting_number: 'SYNTH-ORDERS-PARTIAL-001', status: 'delivering', substatus: 'in_transit' }], count: 1, cursor: 'synthetic-orders-page-2', has_next: true })
        else send(503, { error: 'synthetic_orders_second_page_unavailable' })
        return
      }
      if (clientId.startsWith('synthetic-orders-label-batch-') && input.cursor === '') {
        const postings = Array.from({ length: 25 }, (_, index) => ({
          posting_number: `SYNTH-LABEL-BATCH-${String(index + 1).padStart(3, '0')}`,
          status: 'awaiting_deliver', substatus: 'posting_received',
        }))
        send(200, { postings, count: postings.length, cursor: '', has_next: false }); return
      }
      if (clientId.startsWith('synthetic-orders-label-') && input.cursor === '') {
        const postings = [{ posting_number: 'SYNTH-LABEL-ORDER-001', status: 'awaiting_deliver', substatus: 'posting_received' }]
        send(200, { postings, count: postings.length, cursor: '', has_next: false }); return
      }
      if (clientId.startsWith('synthetic-orders-gwt92-multistate-')) {
        const postings = gwt92MultiStateOrders.map(({ postingNumber, status, substatus }) => ({ posting_number: postingNumber, status, substatus }))
        send(200, { postings, count: postings.length, cursor: '', has_next: false }); return
      }
      if (clientId.startsWith('synthetic-orders-window-')) {
        const start = Date.parse(filter.since), end = Date.parse(filter.to)
        const postings = syntheticWindowOrders().filter((item) => Date.parse(item.eventAt) >= start && Date.parse(item.eventAt) <= end)
          .map(({ postingNumber, status, substatus, eventAt }) => ({ posting_number: postingNumber, status, substatus, status_updated_at: eventAt }))
        send(200, { postings, count: postings.length, cursor: '', has_next: false }); return
      }
      if (clientId.startsWith('synthetic-orders-shipped-preview-')) {
        const postings = shippedPreviewOrders.map(({ postingNumber, status, substatus }) => ({ posting_number: postingNumber, status, substatus }))
        send(200, { postings, count: postings.length, cursor: '', has_next: false }); return
      }
      if (clientId.startsWith('synthetic-orders-state-regression-')) {
        const posting = 'SYNTH-REGRESSION-001'
        const isSecond = (requestCounts.get(`${clientId}:/v4/posting/fbs/list`) ?? 0) > 1
        send(200, { postings: [{ posting_number: posting, status: isSecond ? 'acceptance_in_progress' : 'delivering', substatus: isSecond ? 'posting_acceptance_in_progress' : 'in_transit' }], count: 1, cursor: '', has_next: false })
        return
      }
      if (clientId.startsWith('synthetic-orders-rfbs-hybrid-')) {
        send(200,{postings:[{posting_number:'SYNTH-RFBS-HYBRID',status:'awaiting_packaging',substatus:'posting_created'}],count:1,cursor:'',has_next:false});return
      }
      if (clientId.startsWith('synthetic-orders-cancel-before-')) {
        const cancelled=(requestCounts.get(`${clientId}:/v4/posting/fbs/list`)??0)>1
        send(200, { postings: [{ posting_number:'SYNTH-CANCEL-BEFORE',status:cancelled?'cancelled':'awaiting_deliver',substatus:cancelled?'cancelled_by_client':'posting_received' }],count:1,cursor:'',has_next:false }); return
      }
      if (clientId.startsWith('synthetic-orders-cancel-after-')) {
        const cancelled=(requestCounts.get(`${clientId}:/v4/posting/fbs/list`)??0)>1
        send(200, { postings: [{ posting_number:'SYNTH-CANCEL-AFTER',status:cancelled?'cancelled':'delivering',substatus:cancelled?'cancelled_by_seller':'in_transit' }],count:1,cursor:'',has_next:false }); return
      }
      if (clientId.startsWith('synthetic-orders-cancel-unknown-')) {
        const cancelled=(requestCounts.get(`${clientId}:/v4/posting/fbs/list`)??0)>1
        send(200, { postings: [{ posting_number:'SYNTH-CANCEL-UNKNOWN',status:cancelled?'cancelled':'awaiting_packaging',substatus:cancelled?'cancelled':'posting_created' }],count:1,cursor:'',has_next:false }); return
      }
      send(200, { postings: [], count: 0, cursor: '', has_next: false }); return
    }
    if (request.url === '/v3/posting/fbs/get') {
      let input
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { send(400, { error: 'invalid_test_request' }); return }
      if (typeof input.posting_number !== 'string' || input.with?.legal_info !== false) { send(400,{error:'invalid_test_posting_detail'}); return }
      const postingNumber = input.posting_number
      if (clientId.startsWith('synthetic-orders-label-batch-') && /^SYNTH-LABEL-BATCH-\d{3}$/.test(postingNumber)) {
        send(200, { result: syntheticOrder(postingNumber, 'awaiting_deliver', 'posting_received', 1) }); return
      }
      if (clientId.startsWith('synthetic-orders-label-') && postingNumber === 'SYNTH-LABEL-ORDER-001') {
        send(200, { result: syntheticOrder(postingNumber, 'awaiting_deliver', 'posting_received', 1) }); return
      }
      if (clientId.startsWith('synthetic-orders-page-failure-') && postingNumber === 'SYNTH-ORDERS-PARTIAL-001') {
        send(200, { result: syntheticOrder(postingNumber, 'delivering', 'in_transit', 1) }); return
      }
      if (clientId.startsWith('synthetic-orders-gwt92-multistate-')) {
        const fixture = gwt92MultiStateOrders.find((item) => item.postingNumber === postingNumber)
        if (!fixture) { send(404, { error: 'synthetic_posting_not_found' }); return }
        const result = syntheticOrder(fixture.postingNumber, fixture.status, fixture.substatus, 1)
        if (fixture.status === 'awaiting_packaging') {
          result.products.push({ product_id: 93002, offer_id: 'SYNTH-OFFER-93002', sku: 9300002, name: 'Synthetic unlinked order item', quantity: 1, price: { amount: '42.00', currency: 'RUB' }, currency_code: 'RUB' })
        }
        send(200, { result }); return
      }
      if (clientId.startsWith('synthetic-orders-window-')) {
        const fixture = syntheticWindowOrders().find((item) => item.postingNumber === postingNumber)
        if (!fixture) { send(404, { error: 'synthetic_posting_not_found' }); return }
        send(200, { result: { ...syntheticOrder(fixture.postingNumber, fixture.status, fixture.substatus, 1), status_updated_at: fixture.eventAt } }); return
      }
      if (clientId.startsWith('synthetic-orders-shipped-preview-')) {
        const fixture = shippedPreviewOrders.find((item) => item.postingNumber === postingNumber)
        if (!fixture) { send(404, { error: 'synthetic_posting_not_found' }); return }
        const result = syntheticOrder(fixture.postingNumber, fixture.status, fixture.substatus, 1)
        if (fixture.status === 'awaiting_deliver' || fixture.status === 'acceptance_in_progress') delete result.status_updated_at
        send(200, { result }); return
      }
      if (clientId.startsWith('synthetic-orders-state-regression-') && postingNumber === 'SYNTH-REGRESSION-001') {
        const isSecondSync = (requestCounts.get(`${clientId}:/v4/posting/fbs/list`) ?? 0) > 1
        const revision=requestCounts.get(`${clientId}:/v3/posting/fbs/get`)??1
        send(200, { result: syntheticOrder(postingNumber, isSecondSync ? 'acceptance_in_progress' : 'delivering', isSecondSync ? 'posting_acceptance_in_progress' : 'in_transit', revision) }); return
      }
      if(clientId.startsWith('synthetic-orders-rfbs-hybrid-')&&postingNumber==='SYNTH-RFBS-HYBRID'){
        send(200,{result:syntheticOrder(postingNumber,'awaiting_packaging','posting_created',1,'hybrid')});return
      }
      if (postingNumber.startsWith('SYNTH-CANCEL-')) {
        const after=postingNumber==='SYNTH-CANCEL-AFTER',unknown=postingNumber==='SYNTH-CANCEL-UNKNOWN',before=postingNumber==='SYNTH-CANCEL-BEFORE'
        const cancelled=(requestCounts.get(`${clientId}:/v4/posting/fbs/list`)??0)>1
        const status=cancelled?'cancelled':before?'awaiting_deliver':after?'delivering':'awaiting_packaging'
        const cancellation={cancel_reason_id:after?44:12,cancel_reason:'Alice Example lives at 123 Test Street',cancellation_type:after?'seller':'client',...(unknown||!cancelled?{}:{cancelled_after_ship:after}),affect_cancellation_rating:cancelled?after:null,cancellation_initiator:after?'seller':'client'}
        send(200,{result:{...syntheticOrder(postingNumber,status,cancelled?'cancelled':after?'in_transit':before?'posting_received':'posting_created',cancelled?2:1),cancellation}});return
      }
      send(404, { error:'synthetic_posting_not_found' }); return
    }
    if (request.url === '/v3/posting/fbs/package-label/create') {
      let input
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { send(400, { error: 'invalid_test_request' }); return }
      if (!clientId.startsWith('synthetic-orders-label-') || !Array.isArray(input?.posting_numbers)
        || input.posting_numbers.length < 1 || input.posting_numbers.length > 20
        || input.posting_numbers.some((number) => typeof number !== 'string')) {
        send(400, { error: 'invalid_test_package_label_request' }); return
      }
      if (clientId.startsWith('synthetic-orders-label-not-ready-')) {
        send(400, { error: { code: 'POSTINGS_NOT_READY', message: "The next postings aren't ready." } }); return
      }
      setTimeout(() => send(200, { tasks: [{ task_id: 5819327210249, task_type: 'small_label' }] }), 200); return
    }
    if (request.url === '/v2/posting/fbs/package-label/get') {
      let input
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { send(400, { error: 'invalid_test_request' }); return }
      if (!clientId.startsWith('synthetic-orders-label-') || input?.task_id !== 5819327210249) {
        send(400, { error: 'invalid_test_package_label_task' }); return
      }
      if (clientId.startsWith('synthetic-orders-label-get-failure-')) {
        send(400, { error: { code: 'LABEL_TASK_FAILED', message: 'synthetic safe failure' }, status: { code: 'error' } }); return
      }
      send(200, { status: { code: 'completed', postings_count: input.posting_numbers?.length ?? 1, printed_postings_count: 1, unprinted_postings: [] }, file_url: `http://127.0.0.1:${port}/synthetic-package-label.pdf` }); return
    }
    if (clientId === 'synthetic-seller-info-failure' && request.url === '/v1/seller/info') {
      send(503, { error: 'temporarily_unavailable' })
      return
    }
    if (request.url === '/v1/roles') {
      send(200, { roles: [], expires_at: clientId === 'synthetic-no-expiry' ? undefined : '2027-01-01T00:00:00Z' })
      return
    }
    if (request.url === '/v3/product/list') {
      let input
      try {
        input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        send(400, { error: 'invalid_test_request' })
        return
      }
      const visibility = input?.filter?.visibility
      const cursor = input?.last_id
      if (!['IN_SALE', 'ARCHIVED', 'ALL'].includes(visibility) || typeof cursor !== 'string' || input?.limit !== 100) {
        send(400, { error: 'invalid_test_list_request' })
        return
      }
      if (isDemoStoreInventoryClient(clientId)) {
        const start = cursor === '' ? 1 : cursor === 'demostore-page-2' ? 101 : 181
        const end = visibility === 'ARCHIVED' ? start : Math.min(start + 99, 180)
        const items = visibility !== 'ARCHIVED' && start <= 180
          ? Array.from({ length: end - start + 1 }, (_, offset) => demostoreInventoryProduct(start + offset))
          : []
        send(200, { result: { items, last_id: visibility !== 'ARCHIVED' && start === 1 ? 'demostore-page-2' : '' } })
        return
      }
      if (clientId.startsWith('synthetic-products-fail-after-page-') && visibility === 'IN_SALE' && cursor === 'next-page') {
        send(503, { error: 'synthetic_temporary_failure' })
        return
      }
      let transitionSyncCount = transitionSyncCounts.get(clientId) ?? 0
      if (clientId.startsWith('synthetic-products-transition-') && visibility === 'IN_SALE' && cursor === '') {
        transitionSyncCount += 1
        transitionSyncCounts.set(clientId, transitionSyncCount)
      }
      const transitionItem = { product_id: 991005, offer_id: 'SYNTH-TRANSITION', sku: 882005 }
      const items = visibility === 'ARCHIVED'
        ? [
          { product_id: 991003, offer_id: 'SYNTH-ARCHIVE', sku: 882003 },
          ...(clientId.startsWith('synthetic-products-transition-') && transitionSyncCount === 1 ? [transitionItem] : []),
        ]
        : visibility === 'ALL'
          ? [
            { product_id: 991001, offer_id: 'SYNTH-LIST-1', sku: 882001 },
            { product_id: 991002, offer_id: 'SYNTH-LIST-2', sku: 882002 },
            ...(clientId.startsWith('synthetic-products-transition-') ? [transitionItem] : []),
          ]
        : cursor === ''
          ? [
            { product_id: 991001, offer_id: 'SYNTH-LIST-1', sku: 882001 },
            { product_id: 991002, offer_id: 'SYNTH-LIST-2', sku: 882002 },
            ...(clientId.startsWith('synthetic-products-transition-') && transitionSyncCount >= 2 ? [transitionItem] : []),
          ]
          : [{ product_id: 991004, offer_id: 'SYNTH-LIST-3', sku: 882004 }]
      const payload = { result: { items, last_id: visibility === 'IN_SALE' && cursor === '' ? 'next-page' : '' } }
      if (clientId.startsWith('synthetic-products-progress-')) setTimeout(() => send(200, payload), 800)
      else send(200, payload)
      return
    }
    if (request.url === '/v3/product/info/list') {
      let input
      try {
        input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        send(400, { error: 'invalid_test_request' })
        return
      }
      if (!Array.isArray(input?.product_id) || !input.product_id.length || input.product_id.length > 1000
        || input.product_id.some((id) => !/^\d+$/.test(String(id)))) {
        send(400, { error: 'invalid_test_info_request' })
        return
      }
      const items = input.product_id.flatMap((rawId) => {
        const id = String(rawId)
        if (isDemoStoreInventoryClient(clientId) && /^992\d{3}$/.test(id)) {
          return [{ id: Number(id), name: `Synthetic DemoStore item ${id}`, volume_weight: 1,
            visibility_details: { has_price: true, has_stock: true }, is_archived: false, is_autoarchived: false }]
        }
        if (id === '991002') return [{ id: Number(id), name: 'Synthetic item with incomplete status' }]
        if (id === '991003') return [{
          id: Number(id), name: 'Synthetic archived item', visibility_details: { has_price: false, has_stock: false },
          is_archived: true, is_autoarchived: false,
        }]
        if (!['991001', '991004', '991005'].includes(id)) return []
        const volumeWeightMissing = ['synthetic-products-volume-refresh', 'synthetic-products-volume-fallback-failure', 'synthetic-products-volume-missing-refresh'].includes(clientId) && id === '991001'
        const stocklessTransition = id === '991005'
        return [{
          id: Number(id), name: `Synthetic item ${id}`,
          visibility_details: { has_price: !stocklessTransition, has_stock: !stocklessTransition },
          is_archived: false, is_autoarchived: false,
          ...(volumeWeightMissing ? {} : { volume_weight: id === '991001' ? 0 : 1.25 }),
          api_key: 'synthetic-value-must-be-redacted',
        }]
      })
      send(200, { items })
      return
    }
    const metricMethods = new Set([
      '/v1/report/products/create', '/v1/report/info', '/v2/warehouse/list', '/v4/product/info/stocks',
      '/v2/product/info/stocks-by-warehouse/fbs', '/v1/analytics/stocks',
      '/v1/product/rating-by-sku', '/v5/product/info/prices', '/v2/review/list',
    ])
    if (clientId.startsWith('synthetic-products-metric-failure') && metricMethods.has(request.url)) {
      send(503, { error: 'synthetic_metric_failure' })
      return
    }
    if (request.url === '/v2/warehouse/list') {
      if (clientId.startsWith('synthetic-products-rfbs-warehouse-failure')) {
        send(503, { error: 'synthetic_warehouse_list_failure' })
        return
      }
      let input
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { send(400, { error: 'invalid_test_request' }); return }
      if (input.limit !== 100 || typeof input.cursor !== 'string') {
        send(400, { error: 'invalid_test_warehouse_request' })
        return
      }
      if (isDemoStoreInventoryClient(clientId)) {
        send(200, { warehouses: [
          { warehouse_id: 7001, is_rfbs: false, status: 'created' },
          { warehouse_id: 7201, is_rfbs: true, status: 'created' },
        ], cursor: '', has_next: false })
        return
      }
      if (input.cursor === '') {
        send(200, { warehouses: [
          { warehouse_id: 7001, is_rfbs: false, status: 'created' },
          { warehouse_id: 7201, is_rfbs: true, status: 'created' },
        ], cursor: 'warehouse-page-2', has_next: true })
      } else if (input.cursor === 'warehouse-page-2') {
        send(200, { warehouses: [{ warehouse_id: 7202, is_rfbs: true, status: 'created' }], cursor: '', has_next: false })
      } else send(400, { error: 'invalid_test_warehouse_cursor' })
      return
    }
    if (clientId.startsWith('synthetic-products-fbo-only') && request.url === '/v2/product/info/stocks-by-warehouse/fbs') {
      send(403, { error: 'synthetic_fbs_role_missing' })
      return
    }
    if (clientId.startsWith('synthetic-products-rfbs-stock-failure') && request.url === '/v2/product/info/stocks-by-warehouse/fbs') {
      send(403, { error: 'synthetic_rfbs_stock_role_missing' })
      return
    }
    if (clientId.startsWith('synthetic-products-fbs-only') && request.url === '/v1/analytics/stocks') {
      send(403, { error: 'synthetic_fbo_role_missing' })
      return
    }
    if (clientId === 'synthetic-products-review-subscription-failure' && request.url === '/v2/review/list') {
      send(403, { message: 'not available with existing subscription' })
      return
    }
    if (request.url === '/v1/report/products/create') {
      send(200, { result: { code: 'synthetic-product-report' } })
      return
    }
    if (request.url === '/v1/report/info') {
      send(200, { result: { status: 'success', file: `http://127.0.0.1:${port}/report.csv` } })
      return
    }
    if (request.url === '/v4/product/info/stocks') {
      let input
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { send(400, { error: 'invalid_test_request' }); return }
      const items = (input?.filter?.product_id ?? []).map((rawId) => {
        const id = String(rawId)
        if (isDemoStoreInventoryClient(clientId)) {
          const index = Number(id) - 992000
          return { product_id: Number(id), stocks: [{ sku: 993000 + index, type: 'fbs', present: 12, reserved: 4 }] }
        }
        const sku = id === '991001' ? 882001 : id === '991002' ? 882002 : id === '991003' ? 882003 : id === '991005' ? 882005 : 882004
        return { product_id: Number(id), stocks: [{ sku, type: 'fbs', present: id === '991001' ? 0 : 5, reserved: id === '991001' ? 2 : 1 }] }
      })
      send(200, { items, cursor: '', total_items: items.length })
      return
    }
    if (request.url === '/v2/product/info/stocks-by-warehouse/fbs') {
      let input
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { send(400, { error: 'invalid_test_request' }); return }
      if (clientId.startsWith('synthetic-products-rfbs-stock-refresh')) {
        const calls = (rfbsStockCalls.get(clientId) ?? 0) + 1
        rfbsStockCalls.set(clientId, calls)
        if (calls > 1) {
          send(403, { error: 'synthetic_rfbs_stock_refresh_failure' })
          return
        }
      }
      if (clientId.startsWith('synthetic-products-rfbs-no-record')) {
        send(200, { products: [], cursor: '', has_next: false })
        return
      }
      if (clientId.startsWith('synthetic-products-rfbs-warehouse-unknown')) {
        send(200, { products: (input?.sku ?? []).map((sku) => ({
          sku: Number(sku), warehouse_id: 7999, warehouse_name: 'Unlisted synthetic warehouse', present: 8, reserved: 2, free_stock: 6,
        })), cursor: '', has_next: false })
        return
      }
      const products = (input?.sku ?? [])
        .filter((sku) => !isDemoStoreInventoryClient(clientId) || Number(sku) <= 993167)
        .flatMap((sku) => {
          if (isDemoStoreInventoryClient(clientId)) return [
            { sku: Number(sku), warehouse_id: 7201, warehouse_name: 'Synthetic rFBS', present: 12, reserved: 4, free_stock: 8 },
          ]
          if (Number(sku) === 882001) return [
            { sku: Number(sku), warehouse_id: 7001, warehouse_name: 'Synthetic FBS', present: 20, reserved: 3, free_stock: 17 },
            { sku: Number(sku), warehouse_id: 7201, warehouse_name: 'Synthetic rFBS A', present: 8, reserved: 2, free_stock: 6 },
            { sku: Number(sku), warehouse_id: 7202, warehouse_name: 'Synthetic rFBS B', present: 5, reserved: 1, free_stock: 4 },
          ]
          return [
            { sku: Number(sku), warehouse_id: 7001, warehouse_name: 'Synthetic FBS', present: 99, reserved: 0, free_stock: 99 },
            { sku: Number(sku), warehouse_id: 7201, warehouse_name: 'Synthetic rFBS A', present: 2, reserved: 0, free_stock: 2 },
          ]
        })
      send(200, { products, cursor: '', has_next: false })
      return
    }
    if (request.url === '/v1/analytics/stocks') {
      let input
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { send(400, { error: 'invalid_test_request' }); return }
      send(200, { items: isDemoStoreInventoryClient(clientId) ? [] : (input?.skus ?? []).flatMap((sku) => Number(sku) === 882001
        ? [
          { sku: Number(sku), warehouse_id: 8101, warehouse_name: 'Synthetic FBO A', cluster_id: 1, available_stock_count: 3, valid_stock_count: 4 },
          { sku: Number(sku), warehouse_id: 8102, warehouse_name: 'Synthetic FBO B', cluster_id: 2, available_stock_count: 5, valid_stock_count: 6 },
        ]
        : [{ sku: Number(sku), warehouse_id: 8101, warehouse_name: 'Synthetic FBO A', cluster_id: 1, available_stock_count: 3, valid_stock_count: 4 }]) })
      return
    }
    if (request.url === '/v1/product/rating-by-sku') {
      let input
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { send(400, { error: 'invalid_test_request' }); return }
      send(200, { products: (input?.skus ?? []).map((sku) => ({ sku: Number(sku), rating: 0 })) })
      return
    }
    if (request.url === '/v5/product/info/prices') {
      let input
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { send(400, { error: 'invalid_test_request' }); return }
      if (clientId.startsWith('synthetic-products-price-refresh')) {
        const calls = (priceCalls.get(clientId) ?? 0) + 1
        priceCalls.set(clientId, calls)
        if (calls > 1) {
          send(503, { error: 'synthetic_price_refresh_failure' })
          return
        }
      }
      if (clientId === 'synthetic-products-volume-refresh' || clientId === 'synthetic-products-volume-fallback-failure' || clientId === 'synthetic-products-volume-missing-refresh') {
        const calls = (volumeFallbackCalls.get(clientId) ?? 0) + 1
        volumeFallbackCalls.set(clientId, calls)
        if (clientId === 'synthetic-products-volume-fallback-failure' && calls === 2) {
          send(403, { error: 'synthetic_v5_permission_failure' })
          return
        }
      }
      const requestedIds = input?.filter?.product_id ?? []
      const volumeCall = volumeFallbackCalls.get(clientId) ?? 0
      const items = requestedIds.map((productId) => {
        const id = String(productId)
        const isDemoStore = isDemoStoreInventoryClient(clientId)
        const isVolumeScenario = ['synthetic-products-volume-refresh', 'synthetic-products-volume-fallback-failure', 'synthetic-products-volume-missing-refresh'].includes(clientId)
        const price = id === '991001'
          ? { price: 0, marketing_seller_price: 0, min_price: 0, currency_code: clientId.startsWith('synthetic-products-price-currency-missing') ? undefined : clientId.startsWith('synthetic-products-price-unknown-currency') ? 'XYZ' : 'CNY' }
          : id === '991002'
            ? { price: 1890.25, marketing_seller_price: 1999.99, min_price: 1500, currency_code: 'RUB' }
            : { price: 333, marketing_seller_price: 320, min_price: 250, currency_code: 'CNY' }
        if (clientId.startsWith('synthetic-products-price-field-missing') && id === '991001') delete price.min_price
        if (clientId.startsWith('synthetic-products-price-currency-missing') && id === '991001') delete price.currency_code
        const volumeWeight = isDemoStore
          ? 1
          : isVolumeScenario && id === '991001'
            ? clientId === 'synthetic-products-volume-missing-refresh' && volumeCall > 1
              ? undefined
              : clientId === 'synthetic-products-volume-refresh' && volumeCall > 1 ? '2.75' : '1.25'
            : '0.75'
        return {
          product_id: Number(productId), offer_id: `SYNTH-V5-${id}`, volume_weight: volumeWeight,
          price: isDemoStore
            ? { price: 10.5, marketing_seller_price: 9.5, min_price: 8.5, currency_code: 'CNY' }
            : price,
        }
      })
      send(200, { items, cursor: '', total_items: requestedIds.length })
      return
    }
    if (request.url === '/v2/review/list') {
      let input
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { send(400, { error: 'invalid_test_request' }); return }
      if (!Array.isArray(input?.filters?.skus) || input.limit !== 100) {
        send(400, { error: 'invalid_test_review_request' })
        return
      }
      if (input.last_id === '') {
        send(200, { reviews: [
          { id: 'synthetic-review-1', sku: '882001' },
          { id: 'synthetic-review-4', sku: '882004' },
        ], has_next: true, last_id: 'synthetic-review-cursor' })
      } else {
        send(200, { reviews: [
          { id: 'synthetic-review-1', sku: '882001' },
          { id: 'synthetic-review-2', sku: '882001' },
        ], has_next: false, last_id: 'synthetic-review-cursor' })
      }
      return
    }
    send(200, { company: { name: 'Synthetic Ozon Seller', country: 'RU', currency: 'RUB' } })
  })
})

server.listen(port, '127.0.0.1')
