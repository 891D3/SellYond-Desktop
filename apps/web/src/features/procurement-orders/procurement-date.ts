const procurementOrderDateFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

/** 将 ISO 时间或旧 SQLite 中的 Excel 序列统一解析为毫秒时间戳。 */
export function parseProcurementOrderTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const text = String(value).trim()
  if (!text) return null
  const serial = /^\d{5}(?:\.\d+)?$/.test(text) ? Number(text) : null
  const date = serial !== null && Number.isFinite(serial) && serial > 0 && serial < 2958466
    ? new Date(Date.UTC(1899, 11, 30) + Math.round(serial * 86_400_000) - 8 * 60 * 60_000)
    : new Date(text)
  return Number.isFinite(date.getTime()) ? date.getTime() : null
}

/** 桌面采购读路径按下单时间倒序；同一时刻按来源/内部订单号倒序并保留输入稳定序。 */
export function sortProcurementOrdersByDate<T extends { orderedAt?: unknown; orderNumber?: unknown; orderCode?: unknown }>(orders: T[]): T[] {
  return orders.map((order, index) => ({ order, index, timestamp: parseProcurementOrderTimestamp(order.orderedAt) }))
    .sort((left, right) => {
      if (left.timestamp !== null && right.timestamp === null) return -1
      if (left.timestamp === null && right.timestamp !== null) return 1
      if (left.timestamp !== null && right.timestamp !== null && left.timestamp !== right.timestamp) return right.timestamp - left.timestamp
      const leftCode = String(left.order.orderNumber ?? left.order.orderCode ?? '')
      const rightCode = String(right.order.orderNumber ?? right.order.orderCode ?? '')
      const orderCodeOrder = rightCode.localeCompare(leftCode, 'en')
      return orderCodeOrder || left.index - right.index
    })
    .map(({ order }) => order)
}

/** 不让来源中的非标准或损坏时间抛出 RangeError 并中断整张采购单据表。 */
export function formatProcurementOrderTime(value: string | null | undefined): string | null {
  if (!value) return null
  // 早期桌面导入把 Excel 日期序列留在 ordered_at；与新导入解析器一致，按上海本地时间还原。
  const timestamp = parseProcurementOrderTimestamp(value)
  if (timestamp === null) return null
  return procurementOrderDateFormatter.format(new Date(timestamp)).replaceAll('-', '/')
}
