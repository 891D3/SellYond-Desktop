import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyFulfillmentIntegration, classifyOrderTransition, normalizeCancellationStage, normalizeOrderStatus, resolvePostingDetailReads, safeOrderDecimal, safeOrderIdentifier, safeOrderText, sanitizeOrderBarcodes, sanitizeOrderPackages, sanitizeOrderRequirements, splitOzonOrderDateWindow, sumOrderProductsByCurrency, uniqueLocalOrderListingMatch } from './ozon-orders-domain.js'

test('selected order windows stay whole through 90 days and split longer windows into bounded intervals', () => {
  // 30 天和 90 天不拆分；180 天、365 天按连续子区间分段且边界首尾完整覆盖用户窗口。
  const to = '2026-12-18T00:00:00.000Z'
  const since30 = new Date(Date.parse(to) - 30 * 86400000).toISOString()
  const since90 = new Date(Date.parse(to) - 90 * 86400000).toISOString()
  const since180 = new Date(Date.parse(to) - 180 * 86400000).toISOString()
  const since365 = new Date(Date.parse(to) - 365 * 86400000).toISOString()
  assert.deepEqual(splitOzonOrderDateWindow(since30, to), [{ since: since30, to }])
  assert.deepEqual(splitOzonOrderDateWindow(since90, to), [{ since: since90, to }])
  assert.deepEqual(splitOzonOrderDateWindow(since180, to), [
    { since: since180, to: new Date(Date.parse(since180) + 90 * 86400000).toISOString() },
    { since: new Date(Date.parse(since180) + 90 * 86400000).toISOString(), to },
  ])
  const yearWindows = splitOzonOrderDateWindow(since365, to)
  assert.equal(yearWindows.length, 5)
  assert.equal(yearWindows[0]!.since, since365)
  assert.equal(yearWindows.at(-1)!.to, to)
  assert.ok(yearWindows.every(window => Date.parse(window.to) - Date.parse(window.since) <= 90 * 86400000))
  assert.ok(yearWindows.every((window, index) => index === 0 || window.since === yearWindows[index - 1]!.to))
  assert.throws(() => splitOzonOrderDateWindow('invalid', to), /Invalid Ozon order date window/)
})

test('posting groups split shipped sub-states and classify forward, internal, and backward transitions', () => {
  assert.equal(normalizeOrderStatus('awaiting_packaging'), 'awaiting_packaging')
  assert.equal(normalizeOrderStatus('awaiting_deliver', 'posting_in_carriage'), 'shipped')
  assert.equal(normalizeOrderStatus('awaiting_deliver', 'posting_received'), 'awaiting_deliver')
  assert.equal(normalizeOrderStatus('sent_by_seller'), 'shipped')
  assert.equal(normalizeOrderStatus('driver_pickup'), 'shipped')
  assert.equal(normalizeOrderStatus('acceptance_in_progress'), 'shipped')
  assert.equal(normalizeOrderStatus('cancelled'), 'cancelled')
  assert.equal(normalizeOrderStatus('future_platform_state'), 'unknown')
  assert.deepEqual(classifyOrderTransition(null,{rawStatus:'delivering',rawSubstatus:null,normalizedStatus:'delivering'}),{transitionKind:'initial',isRegression:false})
  assert.deepEqual(classifyOrderTransition({rawStatus:'awaiting_deliver',rawSubstatus:'posting_received',normalizedStatus:'awaiting_deliver'},{rawStatus:'awaiting_deliver',rawSubstatus:'posting_in_carriage',normalizedStatus:'shipped'}),{transitionKind:'forward',isRegression:false})
  assert.deepEqual(classifyOrderTransition({rawStatus:'awaiting_deliver',rawSubstatus:'posting_in_carriage',normalizedStatus:'shipped'},{rawStatus:'acceptance_in_progress',rawSubstatus:'posting_acceptance_in_progress',normalizedStatus:'shipped'}),{transitionKind:'other',isRegression:false})
  assert.deepEqual(classifyOrderTransition({rawStatus:'awaiting_deliver',rawSubstatus:'posting_in_carriage',normalizedStatus:'shipped'},{rawStatus:'delivering',rawSubstatus:'in_transit',normalizedStatus:'delivering'}),{transitionKind:'forward',isRegression:false})
  assert.deepEqual(classifyOrderTransition({rawStatus:'delivering',rawSubstatus:'in_transit',normalizedStatus:'delivering'},{rawStatus:'awaiting_packaging',rawSubstatus:'posting_created',normalizedStatus:'awaiting_packaging'}),{transitionKind:'backward_regression',isRegression:true})
  assert.deepEqual(classifyOrderTransition({rawStatus:'delivering',rawSubstatus:null,normalizedStatus:'delivering'},{rawStatus:'cancelled',rawSubstatus:null,normalizedStatus:'cancelled'}),{transitionKind:'forward',isRegression:false})
  assert.deepEqual(classifyOrderTransition({rawStatus:'awaiting_packaging',rawSubstatus:'posting_created',normalizedStatus:'awaiting_packaging'},{rawStatus:'awaiting_packaging',rawSubstatus:'posting_awaiting_packaging',normalizedStatus:'awaiting_packaging'}),{transitionKind:'other',isRegression:false})
  assert.deepEqual(classifyOrderTransition({rawStatus:'delivering',rawSubstatus:'in_transit',normalizedStatus:'delivering'},{rawStatus:'driver_pickup',rawSubstatus:'pickup',normalizedStatus:'delivering'}),{transitionKind:'other',isRegression:false})
  assert.deepEqual(classifyOrderTransition({rawStatus:'arbitration',rawSubstatus:null,normalizedStatus:'exception'},{rawStatus:'delivering',rawSubstatus:null,normalizedStatus:'delivering'}),{transitionKind:'other',isRegression:false})
  assert.deepEqual(classifyOrderTransition({rawStatus:'future_status_a',rawSubstatus:null,normalizedStatus:'unknown'},{rawStatus:'future_status_b',rawSubstatus:null,normalizedStatus:'unknown'}),{transitionKind:'other',isRegression:false})
  assert.equal(classifyOrderTransition({rawStatus:'delivering',rawSubstatus:null,normalizedStatus:'delivering'},{rawStatus:'delivering',rawSubstatus:null,normalizedStatus:'delivering'}),null)
})

test('order primitives bound text and preserve exact decimals', () => {
  assert.equal(safeOrderText('x'.repeat(4),3),null)
  assert.equal(safeOrderText('a\u0000b'),null)
  assert.equal(safeOrderIdentifier('Alice Example, 123 Test Street'),null)
  assert.equal(safeOrderIdentifier('SYNTH-ORDER-42'),'SYNTH-ORDER-42')
  assert.equal(safeOrderDecimal('123.4500'),'123.4500')
  assert.equal(safeOrderDecimal('1.2345678'),null)
})

test('order amount fallback sums exact decimal line totals independently by currency', () => {
  assert.deepEqual(sumOrderProductsByCurrency([
    { price: '0.10', quantity: 3, currencyCode: 'RUB' },
    { price: '1.005000', quantity: 2, currencyCode: 'RUB' },
    { price: '5.00', quantity: 2, currencyCode: 'USD' },
    { price: 'invalid', quantity: 1, currencyCode: 'RUB' },
  ]), [
    { currencyCode: 'RUB', amount: '2.310000' },
    { currencyCode: 'USD', amount: '10.000000' },
  ])
})

test('nested requirements, packages and barcodes retain only closed safe field allowlists', () => {
  assert.deepEqual(sanitizeOrderRequirements({
    products_requiring_gtd: [93001, 'SKU-93002', { phone: '5551234567' }],
    products_requiring_country: ['RU'],
    products_requiring_weight: [93003],
    buyer_name: 'Synthetic Buyer', phone: '5551234567', address: '123 Test Street',
    unexpected: { nested: 'Synthetic Buyer' },
  }), {
    products_requiring_gtd: ['93001', 'SKU-93002'],
    products_requiring_country: ['RU'],
    products_requiring_weight: ['93003'],
  })
  assert.deepEqual(sanitizeOrderPackages([{
    posting_number: 'SYNTH-PACKAGE-1',
    products: [{ product_id: 93001, offer_id: 'SYNTH-OFFER-1', sku: 9300001, quantity: 2, buyer_phone: '5551234567', address: '123 Test Street' }],
    buyer_name: 'Synthetic Buyer', phone: '5551234567', address: '123 Test Street',
  }]), [{
    posting_number: 'SYNTH-PACKAGE-1',
    products: [{ product_id: '93001', offer_id: 'SYNTH-OFFER-1', sku: '9300001', quantity: 2 }],
  }])
  assert.deepEqual(sanitizeOrderBarcodes({
    lower_barcode: 'LOWER-93001', upper_barcode: 'UPPER-93001',
    buyer_name: 'Synthetic Buyer', phone: '5551234567', address: '123 Test Street',
  }), { lower_barcode: 'LOWER-93001', upper_barcode: 'UPPER-93001' })
})

test('cancellation stage comes only from native cancelled_after_ship and stays unknown when absent', () => {
  // 即使状态时间线曾经过 awaiting_deliver，也不会据此覆盖 Ozon 明确的 false。
  assert.equal(normalizeCancellationStage('cancelled', false), 'before_ship')
  // delivering → cancelled 的历史事件不代替 Ozon 原生 true 标记。
  assert.equal(normalizeCancellationStage('cancelled', true), 'after_ship')
  assert.equal(normalizeCancellationStage('cancelled', null), 'unknown')
  assert.equal(normalizeCancellationStage('delivering', true), null)
})

test('local order SKU mapping persists only exactly one trusted listing and component match', () => {
  const match={channelListingId:'listing-1',productId:'product-1',skuId:'sku-1'}
  assert.deepEqual(uniqueLocalOrderListingMatch([match]),match)
  assert.equal(uniqueLocalOrderListingMatch([]),null)
  assert.equal(uniqueLocalOrderListingMatch([match,{channelListingId:'listing-2',productId:'product-2',skuId:'sku-2'}]),null)
  assert.equal(uniqueLocalOrderListingMatch([match,match]),match)
})

test('FBS integration type recognizes rFBS allowlist and keeps unrecognized raw types on safe unknown subtype', () => {
  assert.deepEqual(classifyFulfillmentIntegration('hybrid'),{scheme:'rfbs',subtype:'hybrid'})
  assert.deepEqual(classifyFulfillmentIntegration('ozon'),{scheme:'fbs',subtype:'ozon'})
  assert.deepEqual(classifyFulfillmentIntegration('future_provider'),{scheme:'fbs',subtype:'unknown'})
  assert.deepEqual(classifyFulfillmentIntegration(null),{scheme:'fbs',subtype:'unknown'})
})

test('detail reconciliation accepts repeated state after list/detail disagreement', () => {
  const first={rawStatus:'delivering',rawSubstatus:'in_transit',sourceUpdatedAt:'2026-12-13T10:00:00.000Z'}
  const second={...first}
  assert.deepEqual(resolvePostingDetailReads(first,second),{selected:'first',conflict:false})
})

test('detail reconciliation rejects bouncing states with equal timestamps', () => {
  assert.deepEqual(resolvePostingDetailReads(
    {rawStatus:'awaiting_packaging',rawSubstatus:'created',sourceUpdatedAt:'2026-12-13T10:00:00.000Z'},
    {rawStatus:'delivering',rawSubstatus:'in_transit',sourceUpdatedAt:'2026-12-13T10:00:00.000Z'},
  ),{selected:null,conflict:true})
})

test('detail reconciliation selects only the strictly newer conflicting read', () => {
  assert.deepEqual(resolvePostingDetailReads(
    {rawStatus:'delivering',rawSubstatus:'in_transit',sourceUpdatedAt:'2026-12-13T10:00:00.000Z'},
    {rawStatus:'awaiting_packaging',rawSubstatus:'created',sourceUpdatedAt:'2026-12-13T10:01:00.000Z'},
  ),{selected:'second',conflict:false})
})
