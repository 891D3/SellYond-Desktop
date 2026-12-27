import assert from 'node:assert/strict'
import test from 'node:test'
import {
  aggregateCompleteBuckets, attributionWindows, baselineBucket, buyerWeeks,
  classifyQuadrant, decomposeOrderDelta, periodMetric, targetHitRate, type KeywordBucket,
} from './ozon-keyword-attribution.js'

const bucket = (start: string, buyersSearched: number | null = 10, orderedItems: number | null = 2, orderedAmount: number | null = 20): KeywordBucket => ({
  start, end: new Date(Date.parse(`${start}T00:00:00Z`) + 6 * 86_400_000).toISOString().slice(0, 10), buyersSearched, orderedItems, orderedAmount,
})

test('attribution windows use exact natural-day boundaries and keep transition outside deltas', () => {
  assert.deepEqual(attributionWindows('2026-12-10T15:00:00Z'), {
    d0: '2026-12-10', baselineEnd: '2026-12-09', transition: { start: '2026-12-10', end: '2026-12-10' },
    t7: { start: '2026-12-11', end: '2026-12-17' }, t14: { start: '2026-12-18', end: '2026-12-24' },
    t21: { start: '2026-12-25', end: '2026-12-31' }, t28: { start: '2027-01-01', end: '2027-01-07' },
    cumulative28: { start: '2026-12-11', end: '2027-01-07' },
  })
})

test('B0 uses the latest complete 7-day bucket ending before D0', () => {
  const old = bucket('2026-12-01')
  const latest = bucket('2026-12-03')
  const transitionOverlapping = { ...bucket('2026-12-08'), end: '2026-12-14' }
  assert.equal(baselineBucket([old, latest, transitionOverlapping], '2026-12-10T00:00:00Z')?.start, '2026-12-03')
})

test('complete buckets aggregate without double counting, and rolling overlap is excluded', () => {
  const b1 = bucket('2026-12-01', 8, 1, 10)
  const b2 = bucket('2026-12-08', 12, 3, 30)
  const overlap = { ...bucket('2026-12-04'), end: '2026-12-10' }
  const value = aggregateCompleteBuckets([b1, b2, overlap], '2026-12-01', '2026-12-14')
  assert.equal(value.status, 'ready')
  assert.equal(value.buyersSearched, 12)
  assert.equal(value.buyerWeeks, 20)
  assert.equal(value.orderedItems, 4)
  assert.equal(value.orderedAmount, 40)
  assert.equal(value.s2oProxy, 4 / 12)
})

test('incomplete period is pending with expected date, and zero buyers masks S2O', () => {
  const window = { start: '2026-12-11', end: '2026-12-17' }
  assert.deepEqual(periodMetric([], window), {
    buyersSearched: null, buyerWeeks: null, orderedItems: null, orderedAmount: null,
    s2oProxy: null, status: 'pending', expectedDate: '2026-12-19',
  })
  const zero = periodMetric([bucket(window.start, 0, 0, 0)], window)
  assert.equal(zero.status, 'ready')
  assert.equal(zero.s2oProxy, null)
})

test('buyer-weeks skips overlapping or incomplete windows', () => {
  const values = [bucket('2026-12-01', 5), bucket('2026-12-08', 7), { ...bucket('2026-12-15', 11), orderedItems: null }, { ...bucket('2026-12-05', 20), end: '2026-12-11' }]
  assert.equal(buyerWeeks(values), 12)
})

test('target hit rates are distinct and return null for empty denominator', () => {
  assert.deepEqual(targetHitRate(['a', 'a', 'b'], ['b']), { hits: 1, total: 2, rate: 0.5 })
  assert.deepEqual(targetHitRate([], ['b']), { hits: 0, total: 0, rate: null })
})

test('order delta decomposition retains unattributed remainder and pending nulls', () => {
  assert.deepEqual(decomposeOrderDelta(10, 15, 2), { total: 5, attributed: 2, unattributed: 3 })
  assert.deepEqual(decomposeOrderDelta(null, 15, 2), { total: null, attributed: null, unattributed: null })
})

test('quadrants apply default buyer floor and high-risk lost precedence', () => {
  assert.equal(classifyQuadrant({ beforeBuyers: 0, afterBuyers: 5, beforeOrders: 0, afterOrders: 0 }), 'new')
  assert.equal(classifyQuadrant({ beforeBuyers: 8, afterBuyers: 2, beforeOrders: 4, afterOrders: 4 }), 'lost')
  assert.equal(classifyQuadrant({ beforeBuyers: 100, afterBuyers: 150, beforeOrders: 0, afterOrders: 0 }), 'surge')
  assert.equal(classifyQuadrant({ beforeBuyers: 100, afterBuyers: 50, beforeOrders: 2, afterOrders: 2 }), 'decline')
  assert.equal(classifyQuadrant({ beforeBuyers: 6, afterBuyers: 6, beforeOrders: 1, afterOrders: 2 }), 'surge')
  assert.equal(classifyQuadrant({ beforeBuyers: null, afterBuyers: 6, beforeOrders: 1, afterOrders: 2 }), 'stable')
  assert.equal(classifyQuadrant({ beforeBuyers: 3, afterBuyers: 4, beforeOrders: 0, afterOrders: 0, minBuyers: 4 }), 'new')
})
