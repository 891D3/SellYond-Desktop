import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { expectedDeliveryLabel, formatExpectedDelivery, formatMoney, moneyRows, nonEmptyText, rawSubstatusNames, truncateProductName } from '../apps/web/src/features/ozon-orders/display.ts'

const ui = await readFile(new URL('../apps/web/src/features/ozon-orders/index.tsx', import.meta.url), 'utf8')
const styles = await readFile(new URL('../apps/web/src/features/ozon-orders/ozon-orders.css', import.meta.url), 'utf8')

test('Ozon shipped-stage substatus labels use the requested Chinese wording', () => {
  assert.equal(rawSubstatusNames.posting_on_way_to_city, '运往目的城市')
  assert.equal(rawSubstatusNames.posting_transferring_to_delivery, '移交承运配送中')
  assert.equal(rawSubstatusNames.posting_created, '货件已创建')
  assert.equal(rawSubstatusNames.posting_received, '订单已接收')
  assert.equal(rawSubstatusNames.posting_in_carriage, '发往集运仓')
  assert.equal(rawSubstatusNames.posting_acceptance_in_progress, '交接验收中')
})

test('estimated delivery always includes the calendar year', () => {
  assert.equal(formatExpectedDelivery('2026-04-09T08:00:00Z', '2026-04-09T10:00:00Z'), '2026-04-09')
  assert.equal(formatExpectedDelivery('2026-04-09T12:00:00Z', null), '2026-04-09')
  assert.equal(formatExpectedDelivery(null, '2026-04-09T12:00:00Z'), '2026-04-09')
  assert.equal(formatExpectedDelivery('2026-04-09T12:00:00Z', '2026-04-11T12:00:00Z'), '2026-04-09 ~ 2026-04-11')
  assert.equal(formatExpectedDelivery('2026-12-31T12:00:00Z', '2027-01-02T12:00:00Z'), '2026-12-31 ~ 2027-01-02')
  assert.equal(formatExpectedDelivery(null, null), '—')
  assert.equal(formatExpectedDelivery('invalid', null), '—')
})

test('active order states keep an explicit missing expected-delivery value and cancellations hide it', () => {
  for (const normalizedStatus of ['awaiting_packaging', 'awaiting_deliver', 'shipped', 'delivering', 'exception']) {
    assert.equal(expectedDeliveryLabel({ normalizedStatus }), '预计送达 —')
  }
  assert.equal(expectedDeliveryLabel({ normalizedStatus: 'cancelled', estimatedDeliveryFrom: '2026-04-09' }), null)
  assert.equal(expectedDeliveryLabel({ normalizedStatus: 'delivered' }), null)
  assert.equal(expectedDeliveryLabel({ normalizedStatus: 'delivered', estimatedDeliveryFrom: '2026-04-09T12:00:00Z' }), '预计送达 2026-04-09')
})

test('Ozon order tabs use COSS default pills and the shipped status count badge', () => {
  assert.match(ui, /<TabsList(?: size="compact")? aria-label="订单状态">/)
  assert.match(ui, /<Badge variant="secondary" className="ml-1 min-w-\[2ch\] justify-center tabular-nums">/)
  assert.match(ui, /\['shipped', '已发运'\]/)
  assert.doesNotMatch(styles, /max-width:\s*105px/)
  assert.doesNotMatch(styles, /\.ozon-orders-count/)
})

test('product names truncate at 65 graphemes without splitting user-perceived characters', () => {
  assert.equal(truncateProductName(null), '—')
  assert.equal(truncateProductName(''), '—')
  assert.equal(truncateProductName('   '), '—')
  for (const sample of ['a'.repeat(65), '中'.repeat(65), 'Я'.repeat(65)]) {
    assert.equal(truncateProductName(sample), sample)
  }
  assert.equal(truncateProductName('a'.repeat(66)), `${'a'.repeat(65)}…`)
  const clusters = ['😀', '👨‍👩‍👧‍👦', 'и\u0306', 'e\u0301']
  const exact = clusters.join('').repeat(16) + 'x'
  assert.equal(truncateProductName(exact), exact)
  const tooLong = `${exact}y`
  const truncated = truncateProductName(tooLong)
  assert.equal(truncated, `${exact}…`)
  assert.equal([...new Intl.Segmenter('zh-CN', { granularity: 'grapheme' }).segment(truncated)].length, 66)
})

test('optional order text trims whitespace and treats empty strings as missing', () => {
  assert.equal(nonEmptyText('  order-123  '), 'order-123')
  for (const value of [null, undefined, '', '  \t  ']) assert.equal(nonEmptyText(value), null)
})

test('money output preserves zero and formats every currency on a separate line', () => {
  assert.equal(formatMoney('0', 'RUB'), '0.00 RUB')
  assert.equal(formatMoney('1234.5', 'USD'), '1,234.50 USD')
  assert.equal(moneyRows([{ currencyCode: 'RUB', amount: '0' }, { currencyCode: 'USD', amount: '125.3' }], null, null), '0.00 RUB\n125.30 USD')
})

test('thumbnail failures retain the placeholder, list counts overlay thumbnails and drawer copy row contains only the icon control', () => {
  assert.match(ui, /onError=\{\(\) => setFailedImageUrl\(item\.imageUrl \?\? null\)\}/)
  assert.match(ui, /className="ozon-order-thumbnail ozon-order-thumbnail-placeholder"/)
  assert.match(ui, /className="ozon-order-thumbnail-count"[^>]*>\+\{additionalCount\}/)
  assert.match(styles, /\.ozon-order-thumbnail-wrap[\s\S]*?width: 48px;[\s\S]*?height: 64px;/)
  assert.match(styles, /\.ozon-order-thumbnail \{[\s\S]*?object-fit: contain;/)
  assert.match(styles, /\.ozon-order-thumbnail-count \{[\s\S]*?position: absolute;[\s\S]*?bottom: 0;/)
  assert.doesNotMatch(ui, /<div className="ozon-order-copy-row"><strong>/)
  assert.match(ui, /<div className="ozon-order-copy-row"><Tooltip>/)
})
