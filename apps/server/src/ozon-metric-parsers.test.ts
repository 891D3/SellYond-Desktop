import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseOzonWebsitePriceReport } from './ozon-metric-parsers.js'

const expected = new Map([['5001', { offerId: 'seller-1', sku: '7001' }]])

test('report parser accepts localized website price headers, locale decimals and explicit zero', () => {
  const parsed = parseOzonWebsitePriceReport('Ozon Product ID;Артикул;FBS Ozon SKU ID;Цена на сайте, руб.\n5001;seller-1;7001;0,00', expected)
  assert.deepEqual([...parsed.prices.values()], [{ productId: '5001', offerId: 'seller-1', skus: ['7001'], amount: '0.00', currencyCode: 'RUB' }])
})

test('report parser detects comma-delimited English exports and ISO currency labels', () => {
  const parsed = parseOzonWebsitePriceReport('Ozon Product ID,Offer ID,Website price (USD)\n5001,seller-1,12.50', expected)
  assert.deepEqual(parsed.prices.get('5001'), {
    productId: '5001', offerId: 'seller-1', skus: [], amount: '12.50', currencyCode: 'USD',
  })
})

test('report parser keeps unsupported currency unknown and never maps seller price', () => {
  const noCurrency = parseOzonWebsitePriceReport('Ozon Product ID;Артикул;Цена на сайте\n5001;seller-1;10', expected)
  assert.equal(noCurrency.prices.size, 0)
  assert.equal(noCurrency.unknownProductIds.has('5001'), true)
  assert.throws(() => parseOzonWebsitePriceReport('Ozon Product ID;Артикул;Цена продавца, руб.\n5001;seller-1;10', expected), /schema_unknown/)
})

test('report parser ignores rows belonging to another shop product identity', () => {
  const parsed = parseOzonWebsitePriceReport('Ozon Product ID;Артикул;Цена на сайте, RUB\n5001;other-offer;42', expected)
  assert.equal(parsed.prices.size, 0)
})

test('report parser allows multiple fulfillment SKUs and isolates missing price rows', () => {
  const parsed = parseOzonWebsitePriceReport([
    'Ozon Product ID;Артикул;FBO Ozon SKU ID;FBS Ozon SKU ID;CrossBorder Ozon SKU;Цена на сайте, руб.',
    '5001;seller-1;7001;7002;7003;12,50',
    '5002;seller-2;8001;;8003;',
    '5003;seller-3;9001;;9003;55,00',
  ].join('\n'), new Map([
    ['5001', { offerId: 'seller-1', sku: '7002' }],
    ['5002', { offerId: 'seller-2', sku: '8001' }],
    ['5003', { offerId: 'seller-3', sku: '9001' }],
  ]))
  assert.deepEqual(parsed.prices.get('5001'), {
    productId: '5001', offerId: 'seller-1', skus: ['7001', '7002', '7003'], amount: '12.50', currencyCode: 'RUB',
  })
  assert.equal(parsed.prices.has('5002'), false)
  assert.equal(parsed.unknownProductIds.has('5002'), true)
  assert.equal(parsed.prices.get('5003')?.amount, '55.00')
})

test('report parser keeps currency unknown when the website price column has no currency evidence', () => {
  const parsed = parseOzonWebsitePriceReport('Ozon Product ID;Артикул;Website price\n5001;seller-1;10', expected)
  assert.equal(parsed.prices.size, 0)
  assert.equal(parsed.unknownProductIds.has('5001'), true)
})

test('report parser rejects an unknown price source and isolates malformed price amounts', () => {
  assert.throws(() => parseOzonWebsitePriceReport('Ozon Product ID;Артикул;Цена продавца, руб.\n5001;seller-1;10', expected), /schema_unknown/)
  const parsed = parseOzonWebsitePriceReport([
    'Ozon Product ID;Артикул;Цена на сайте, руб.',
    '5001;seller-1;NaN',
    '5002;seller-2;10,00',
  ].join('\n'), new Map([
    ['5001', { offerId: 'seller-1', sku: '7001' }],
    ['5002', { offerId: 'seller-2', sku: '7002' }],
  ]))
  assert.equal(parsed.unknownProductIds.has('5001'), true)
  assert.equal(parsed.prices.get('5002')?.amount, '10.00')
})

test('report parser isolates truncated rows and keeps neighboring website prices', () => {
  const parsed = parseOzonWebsitePriceReport([
    'Ozon Product ID;Артикул;Цена на сайте, RUB',
    '5001;seller-1;12.25',
    '5003;seller-3;42.00',
    '5003',
    '5003;seller-3;42.00',
    '5002;seller-2;5.50',
  ].join('\n'), new Map([
    ['5001', { offerId: 'seller-1', sku: '7001' }],
    ['5002', { offerId: 'seller-2', sku: '7002' }],
    ['5003', { offerId: 'seller-3', sku: '7003' }],
  ]))

  assert.deepEqual([...parsed.prices.values()].map(({ productId, amount }) => [productId, amount]), [
    ['5001', '12.25'], ['5002', '5.50'],
  ])
  assert.deepEqual([...parsed.unknownProductIds], ['5003'])
})
