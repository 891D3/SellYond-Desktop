/** Ozon 已知子状态中文名称；未收录的值在列表隐藏并由详情原始码区展示。 */
export const rawSubstatusNames: Record<string, string> = {
  posting_created: '货件已创建', posting_received: '订单已接收', posting_awaiting_packaging: '等待备货',
  posting_awaiting_registration: '等待登记', posting_acceptance_in_progress: '交接验收中', posting_registered: '已登记',
  posting_on_way_to_city: '运往目的城市', posting_transferring_to_delivery: '移交承运配送中', posting_in_carriage: '发往集运仓',
  posting_in_pickup_point: '已到自提点', posting_delivered: '已送达', posting_canceled: '已取消',
  posting_not_in_pickup_point: '未在自提点领取', posting_returned: '已退回', posting_lost: '已丢失',
  in_transit: '运输中', delivered: '已送达', arbitration_started: '已发起仲裁',
  cancelled_by_client: '买家取消', cancelled_by_seller: '卖家取消', cancelled_by_ozon: 'Ozon 取消',
  cancellation_initiated_by_client: '买家发起取消', cancellation_initiated_by_seller: '卖家发起取消',
  awaiting_packaging: '等待备货', awaiting_deliver: '等待发运', not_accepted: '未接收',
}

/** 将可选文本归一化，避免空字符串绕过界面上的缺失值占位。 */
export function nonEmptyText(value: string | null | undefined) {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

/** 按用户感知的字素簇截断商品名，避免切开组合字符或 emoji。 */
export function truncateProductName(value: string | null | undefined, maxGraphemes = 65) {
  const text = nonEmptyText(value)
  if (!text) return '—'
  const segmenter = typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh-CN', { granularity: 'grapheme' })
    : null
  const graphemes = segmenter ? [...segmenter.segment(text)].map((part) => part.segment) : Array.from(text)
  if (graphemes.length <= maxGraphemes) return text
  return `${graphemes.slice(0, maxGraphemes).join('')}…`
}

/** 预计送达使用完整日历日期，方便跨月、跨年及历史订单核对。 */
export function formatExpectedDelivery(from: string | null | undefined, to: string | null | undefined) {
  const parse = (value: string | null | undefined) => {
    if (!value) return null
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : {
      year: date.getFullYear(), month: String(date.getMonth() + 1).padStart(2, '0'), day: String(date.getDate()).padStart(2, '0'),
    }
  }
  const start = parse(from), end = parse(to)
  const formatFullDate = (date: NonNullable<typeof start>) => `${date.year}-${date.month}-${date.day}`
  if (!start && !end) return '—'
  if (!start || !end) return formatFullDate(start ?? end!)
  if (start.year === end.year && start.month === end.month && start.day === end.day) return formatFullDate(start)
  return `${formatFullDate(start)} ~ ${formatFullDate(end)}`
}

/** 四个活跃处理状态固定显示预计送达字段，不将缺失日期改写成发运时间。 */
export function expectedDeliveryLabel(order: { normalizedStatus: string; estimatedDeliveryFrom?: string | null; estimatedDeliveryTo?: string | null }) {
  if (order.normalizedStatus === 'cancelled') return null
  const expectedStatus = ['awaiting_packaging', 'awaiting_deliver', 'shipped', 'delivering', 'exception'].includes(order.normalizedStatus)
  if (!expectedStatus && !order.estimatedDeliveryFrom && !order.estimatedDeliveryTo) return null
  return `预计送达 ${formatExpectedDelivery(order.estimatedDeliveryFrom, order.estimatedDeliveryTo)}`
}

/** 直接按分进行 BigInt 四舍五入，确保大额金额不受 Number 精度影响。 */
export function formatMoney(value: string | null | undefined, currency: string | null | undefined) {
  if (value === null || value === undefined || !currency || !/^-?\d{1,14}(?:\.\d{1,6})?$/.test(value)) return '—'
  const negative = value.startsWith('-')
  const [whole, fraction = ''] = (negative ? value.slice(1) : value).split('.')
  const cents = BigInt(whole!) * 100n + BigInt((fraction + '0000').slice(0, 2)) + (Number((fraction + '0000')[2]) >= 5 ? 1n : 0n)
  const major = cents / 100n
  const minor = String(cents % 100n).padStart(2, '0')
  return `${negative ? '-' : ''}${major.toLocaleString('en-US')}.${minor} ${currency}`
}

/** 币种拆分金额用换行展示，始终将每种币种独立成行。 */
export function moneyRows(productsAmounts: Array<{ currencyCode: string; amount: string }> | undefined, productsAmount: string | null, currencyCode: string | null) {
  if (productsAmounts?.length) return productsAmounts.map((item) => formatMoney(item.amount, item.currencyCode)).join('\n')
  return formatMoney(productsAmount, currencyCode)
}
