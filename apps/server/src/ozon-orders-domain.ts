/** Ozon posting 状态映射；未知平台状态保留原码并单独计数。 */
export type OrderStatusGroup = 'awaiting_packaging' | 'awaiting_deliver' | 'shipped' | 'delivering' | 'delivered' | 'exception' | 'cancelled' | 'unknown'
const statusGroups: Record<string, OrderStatusGroup> = {
  awaiting_packaging: 'awaiting_packaging', awaiting_deliver: 'awaiting_deliver',
  delivering: 'delivering', driver_pickup: 'shipped', sent_by_seller: 'shipped',
  acceptance_in_progress: 'shipped', awaiting_registration: 'delivering', awaiting_approve: 'delivering',
  delivered: 'delivered', arbitration: 'exception', client_arbitration: 'exception', not_accepted: 'exception', cancelled: 'cancelled',
}
const stage: Record<OrderStatusGroup, number> = { awaiting_packaging: 0, awaiting_deliver: 1, shipped: 2, delivering: 3, delivered: 4, exception: 3, cancelled: 5, unknown: -1 }
export function normalizeOrderStatus(rawStatus: unknown, rawSubstatus?: unknown): OrderStatusGroup {
  if (rawStatus === 'awaiting_deliver' && rawSubstatus === 'posting_in_carriage') return 'shipped'
  return typeof rawStatus === 'string' ? statusGroups[rawStatus] ?? 'unknown' : 'unknown'
}
export function classifyOrderTransition(from: { rawStatus: string; rawSubstatus: string | null; normalizedStatus: string } | null, to: { rawStatus: string; rawSubstatus: string | null; normalizedStatus: string }) {
  if (!from) return { transitionKind: 'initial' as const, isRegression: false }
  if (from.rawStatus === to.rawStatus && from.rawSubstatus === to.rawSubstatus && from.normalizedStatus === to.normalizedStatus) return null
  const before = stage[from.normalizedStatus as OrderStatusGroup] ?? -1
  const after = stage[to.normalizedStatus as OrderStatusGroup] ?? -1
  const isRegression = before >= 0 && after >= 0 && after < before
  const isForward = before >= 0 && after >= 0 && after > before
  return { transitionKind: isRegression ? 'backward_regression' as const : isForward ? 'forward' as const : 'other' as const, isRegression }
}
export type PostingStatusSnapshot={rawStatus:string;rawSubstatus:string|null;sourceUpdatedAt:string|null}
/** 双读详情若状态冲突，只按严格较新的可信 source timestamp 选择；相同/缺失时间戳无法消解冲突。 */
export function resolvePostingDetailReads(first:PostingStatusSnapshot,second:PostingStatusSnapshot):{selected:'first'|'second';conflict:false}|{selected:null;conflict:true} {
  const sameState=first.rawStatus===second.rawStatus&&first.rawSubstatus===second.rawSubstatus
  if(sameState){
    if(second.sourceUpdatedAt&&(!first.sourceUpdatedAt||Date.parse(second.sourceUpdatedAt)>Date.parse(first.sourceUpdatedAt)))return {selected:'second',conflict:false}
    return {selected:'first',conflict:false}
  }
  if(first.sourceUpdatedAt&&second.sourceUpdatedAt){
    const firstTime=Date.parse(first.sourceUpdatedAt),secondTime=Date.parse(second.sourceUpdatedAt)
    if(Number.isFinite(firstTime)&&Number.isFinite(secondTime)&&firstTime>secondTime)return {selected:'first',conflict:false}
    if(Number.isFinite(firstTime)&&Number.isFinite(secondTime)&&secondTime>firstTime)return {selected:'second',conflict:false}
  }
  return {selected:null,conflict:true}
}
/** 将用户选定的订单同步区间切成 Ozon 安全读取的至多 90 天子区间。 */
export function splitOzonOrderDateWindow(since:string,to:string,maximumDays=90) {
  const start=Date.parse(since),end=Date.parse(to),maximumMilliseconds=maximumDays*86400000
  if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start||!Number.isInteger(maximumDays)||maximumDays<1||maximumDays>365)throw new Error('Invalid Ozon order date window')
  const windows:Array<{since:string;to:string}>=[]
  for(let cursor=start;cursor<end;){
    const next=Math.min(cursor+maximumMilliseconds,end)
    windows.push({since:new Date(cursor).toISOString(),to:new Date(next).toISOString()})
    cursor=next
  }
  return windows
}
/** 冲突未能以时间戳消解时，已有 posting 继续显示最后一次可信状态。 */
export function statusSnapshotForPersistence(prior:PostingStatusSnapshot|null,candidate:PostingStatusSnapshot,preservePrior:boolean):PostingStatusSnapshot|null {
  return preservePrior?prior:candidate
}
export function safeOrderText(value: unknown, max = 500): string | null { return typeof value === 'string' && value.length <= max && !value.includes('\u0000') ? value : null }
export function safeOrderDecimal(value: unknown): string | null {
  const raw = typeof value === 'number' && Number.isFinite(value) ? String(value) : typeof value === 'string' ? value : ''
  return /^-?\d{1,14}(?:\.\d{1,6})?$/.test(raw) ? raw : null
}

/** 按十进制定点数汇总商品行，避免用二进制浮点累加订单金额。 */
export function sumOrderProductsByCurrency(items: Array<{ price: unknown; quantity: unknown; currencyCode: unknown }>) {
  const totals = new Map<string, bigint>()
  for (const item of items) {
    const price = safeOrderDecimal(item.price)
    const currency = safeOrderText(item.currencyCode, 3)
    if (price === null || !currency || !Number.isSafeInteger(item.quantity) || Number(item.quantity) < 1) continue
    const [whole, fraction = ''] = price.split('.')
    const scaled = BigInt(whole!) * 1_000_000n + BigInt(fraction.padEnd(6, '0'))
    totals.set(currency, (totals.get(currency) ?? 0n) + scaled * BigInt(Number(item.quantity)))
  }
  return [...totals].map(([currencyCode, total]) => {
    const negative = total < 0n
    const absolute = negative ? -total : total
    const formatted = `${negative ? '-' : ''}${absolute / 1_000_000n}.${String(absolute % 1_000_000n).padStart(6, '0')}`
    return { currencyCode, amount: formatted }
  })
}

/** Closed identifiers used inside approved Ozon order JSON fields. */
export function safeOrderIdentifier(value: unknown, maximum = 120): string | null {
  const candidate = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : value
  return typeof candidate === 'string' && candidate.length <= maximum && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(candidate)
    ? candidate
    : null
}

const requirementArrayFields = [
  'products_requiring_gtd',
  'products_requiring_country',
  'products_requiring_mandatory_mark',
  'products_requiring_rnpt',
  'products_requiring_jw_uin',
  'products_requiring_weight',
] as const

/** Extract only known product identifier arrays; never persist arbitrary requirement keys. */
export function sanitizeOrderRequirements(value: unknown): Record<string, string[]> {
  const source = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const safe: Record<string, string[]> = {}
  for (const key of requirementArrayFields) {
    const entries = source[key]
    if (!Array.isArray(entries)) continue
    safe[key] = [...new Set(entries.slice(0, 100).flatMap((entry) => {
      const identifier = safeOrderIdentifier(entry, 80)
      return identifier ? [identifier] : []
    }))]
  }
  return safe
}

/** Keep only package/posting identifiers and a fixed set of product identifiers/counts. */
export function sanitizeOrderPackages(value: unknown): Array<Record<string, string | number | Array<Record<string, string | number>>>> {
  if (!Array.isArray(value)) return []
  return value.slice(0, 100).flatMap((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return []
    const source = entry as Record<string, unknown>
    const result: Record<string, string | number | Array<Record<string, string | number>>> = {}
    const postingNumber = safeOrderIdentifier(source.posting_number)
    if (postingNumber) result.posting_number = postingNumber
    if (Array.isArray(source.products)) {
      result.products = source.products.slice(0, 100).flatMap((product) => {
        if (product === null || typeof product !== 'object' || Array.isArray(product)) return []
        const candidate = product as Record<string, unknown>
        const safe: Record<string, string | number> = {}
        for (const key of ['product_id', 'offer_id', 'sku'] as const) {
          const identifier = safeOrderIdentifier(candidate[key])
          if (identifier) safe[key] = identifier
        }
        if (Number.isSafeInteger(candidate.quantity) && Number(candidate.quantity) > 0 && Number(candidate.quantity) <= 1_000_000) {
          safe.quantity = Number(candidate.quantity)
        }
        return Object.keys(safe).length ? [safe] : []
      })
    }
    return Object.keys(result).length ? [result] : []
  })
}

/** Keep the two known barcode strings and discard all other upstream keys. */
export function sanitizeOrderBarcodes(value: unknown): Record<string, string> {
  const source = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const safe: Record<string, string> = {}
  for (const key of ['lower_barcode', 'upper_barcode'] as const) {
    const barcode = safeOrderIdentifier(source[key], 128)
    if (barcode) safe[key] = barcode
  }
  return safe
}
/** 取消阶段只能来自 Ozon cancelled_after_ship；过往状态事件不得推导阶段。 */
export function normalizeCancellationStage(normalizedStatus: string, cancelledAfterShip: unknown): 'before_ship' | 'after_ship' | 'unknown' | null {
  if (normalizedStatus !== 'cancelled') return null
  if (cancelledAfterShip === false) return 'before_ship'
  if (cancelledAfterShip === true) return 'after_ship'
  return 'unknown'
}
export type LocalOrderListingMatch = { channelListingId: string; productId: string; skuId: string }
/** 外部 offer/SKU/barcode 可能同时指向多个 Listing；仅单一有效本地组合可写入外键。 */
export function uniqueLocalOrderListingMatch(matches: LocalOrderListingMatch[]): LocalOrderListingMatch | null {
  const unique = new Map(matches.map((match) => [`${match.channelListingId}:${match.productId}:${match.skuId}`, match]))
  return unique.size === 1 ? [...unique.values()][0]! : null
}
const rfbsIntegrationTypes = new Set(['non_integrated','3pl_tracking','aggregator','hybrid'])
export function classifyFulfillmentIntegration(value: unknown): { scheme: 'fbs'|'rfbs'; subtype: 'ozon'|'non_integrated'|'3pl_tracking'|'aggregator'|'hybrid'|'unknown' } {
  const key=typeof value==='string'?value.toLowerCase():''
  if(key==='ozon')return {scheme:'fbs',subtype:'ozon'}
  if(rfbsIntegrationTypes.has(key))return {scheme:'rfbs',subtype:key as 'non_integrated'|'3pl_tracking'|'aggregator'|'hybrid'}
  return {scheme:'fbs',subtype:'unknown'}
}
