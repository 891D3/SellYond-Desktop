/**
 * Ozon 关键词归因的纯计算规则。
 * 所有金额和数量均来自明确的完整 7 日桶；函数不会把滚动窗口相加。
 */
export type KeywordBucket = {
  start: string
  end: string
  buyersSearched: number | null
  orderedItems: number | null
  orderedAmount: number | null
}

export type AttributionMetric = {
  buyersSearched: number | null
  buyerWeeks: number | null
  orderedItems: number | null
  orderedAmount: number | null
  s2oProxy: number | null
  status: 'ready' | 'pending'
  expectedDate: string | null
}

export type HitRate = { hits: number; total: number; rate: number | null }
export type Quadrant = 'new' | 'lost' | 'surge' | 'decline' | 'stable'

const DAY_MS = 86_400_000
const day = (date: string) => Date.parse(`${date}T00:00:00.000Z`)
const iso = (value: number) => new Date(value).toISOString().slice(0, 10)
const addDays = (date: string, days: number) => iso(day(date) + days * DAY_MS)
const completeSevenDay = (bucket: KeywordBucket) => day(bucket.end) - day(bucket.start) === 6 * DAY_MS
  && bucket.buyersSearched !== null && bucket.orderedItems !== null && bucket.orderedAmount !== null

/**
 * 只汇总边界完全匹配的 7 日桶，并拒绝互相重叠的输入。
 * null 表示数据不完整，不会被误当作零。
 */
export function aggregateCompleteBuckets(buckets: KeywordBucket[], start: string, end: string): AttributionMetric {
  const expectedCount = Math.floor((day(end) - day(start) + DAY_MS) / (7 * DAY_MS))
  if (expectedCount < 1 || day(end) - day(start) + DAY_MS !== expectedCount * 7 * DAY_MS) {
    return pendingMetric(end)
  }
  const selected: KeywordBucket[] = []
  let cursor = start
  let buyers = 0
  let ordered = 0
  let amount = 0
  for (let index = 0; index < expectedCount; index += 1) {
    const bucket = buckets.find((candidate) => candidate.start === cursor && candidate.end === addDays(cursor, 6) && completeSevenDay(candidate))
    if (!bucket) return pendingMetric(cursor)
    selected.push(bucket)
    buyers += bucket.buyersSearched!
    ordered += bucket.orderedItems!
    amount += bucket.orderedAmount!
    cursor = addDays(bucket.end, 1)
  }
  if (selected.length !== expectedCount || cursor !== addDays(end, 1)) return pendingMetric(cursor)
  return metric(selected.at(-1)!.buyersSearched!, buyers, ordered, amount)
}

/** 根据改版日生成 B0、过渡期与 T+7/14/28 的精确自然日窗口。 */
export function attributionWindows(effectiveAt: string) {
  const d0 = effectiveAt.slice(0, 10)
  const baselineEnd = addDays(d0, -1)
  return {
    d0,
    baselineEnd,
    transition: { start: d0, end: d0 },
    t7: { start: addDays(d0, 1), end: addDays(d0, 7) },
    t14: { start: addDays(d0, 8), end: addDays(d0, 14) },
    t21: { start: addDays(d0, 15), end: addDays(d0, 21) },
    t28: { start: addDays(d0, 22), end: addDays(d0, 28) },
    cumulative28: { start: addDays(d0, 1), end: addDays(d0, 28) },
  }
}

/** 选择 D0 前最近的一个完整、互不重叠的 7 日桶作为 B0。 */
export function baselineBucket(buckets: KeywordBucket[], effectiveAt: string): KeywordBucket | null {
  const end = addDays(effectiveAt.slice(0, 10), -1)
  return buckets.filter((bucket) => completeSevenDay(bucket) && bucket.end <= end)
    .sort((a, b) => day(b.end) - day(a.end))[0] ?? null
}

/** 窗口缺少完整数据时返回 pending，并给出该窗口的预期结束日。 */
export function periodMetric(buckets: KeywordBucket[], window: { start: string; end: string }): AttributionMetric {
  const value = aggregateCompleteBuckets(buckets, window.start, window.end)
  return value.status === 'pending' ? { ...value, expectedDate: addDays(window.end, 2) } : value
}

/** 找出超过阈值的目标集合命中率；空分母按 null 呈现。 */
export function targetHitRate(targets: string[], observed: Iterable<string>): HitRate {
  const distinct = [...new Set(targets)]
  const found = new Set(observed)
  const hits = distinct.filter((term) => found.has(term)).length
  return { hits, total: distinct.length, rate: distinct.length ? hits / distinct.length : null }
}

/** 把订单变化拆成可归因项与剩余项，始终保证分项之和等于总变化。 */
export function decomposeOrderDelta(before: number | null, after: number | null, attributedDelta: number | null) {
  if (before === null || after === null) return { total: null, attributed: null, unattributed: null }
  const total = after - before
  const attributed = attributedDelta ?? 0
  return { total, attributed, unattributed: total - attributed }
}

/** 新词/流失词优先于趋势象限；阈值默认每期至少 5 位买家。 */
export function classifyQuadrant(input: {
  beforeBuyers: number | null; afterBuyers: number | null
  beforeOrders: number | null; afterOrders: number | null
  minBuyers?: number
}): Quadrant {
  const minimum = input.minBuyers ?? 5
  if (input.beforeBuyers === null || input.afterBuyers === null) return 'stable'
  if (input.beforeBuyers < minimum && input.afterBuyers >= minimum) return 'new'
  if (input.beforeBuyers >= minimum && input.afterBuyers < minimum) return 'lost'
  if (input.beforeBuyers < minimum || input.afterBuyers < minimum) return 'stable'
  const buyerChange = input.afterBuyers - input.beforeBuyers
  const buyerRate = buyerChange / input.beforeBuyers
  const orderChange = (input.afterOrders ?? 0) - (input.beforeOrders ?? 0)
  if ((buyerChange >= 50 && buyerRate >= 0.3) || orderChange >= 1) return 'surge'
  if ((buyerChange <= -50 && buyerRate <= -0.3) || orderChange <= -1) return 'decline'
  return 'stable'
}

/** 人·周为互不重叠完整 7 日桶内 buyers_searched 的加总。 */
export function buyerWeeks(buckets: KeywordBucket[]) {
  const ordered = [...buckets].sort((a, b) => day(a.start) - day(b.start))
  let priorEnd = Number.NEGATIVE_INFINITY
  let total = 0
  for (const bucket of ordered) {
    if (!completeSevenDay(bucket) || day(bucket.start) <= priorEnd) continue
    total += bucket.buyersSearched!
    priorEnd = day(bucket.end)
  }
  return total
}

function pendingMetric(expectedDate: string): AttributionMetric {
  return { buyersSearched: null, buyerWeeks: null, orderedItems: null, orderedAmount: null, s2oProxy: null, status: 'pending', expectedDate }
}

function metric(rollingBuyers: number, buyerWeekSum: number, ordered: number, amount: number): AttributionMetric {
  return { buyersSearched: rollingBuyers, buyerWeeks: buyerWeekSum, orderedItems: ordered, orderedAmount: amount, s2oProxy: rollingBuyers === 0 ? null : ordered / rollingBuyers, status: 'ready', expectedDate: null }
}
