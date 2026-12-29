const procurementOrderDateFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

/** 不让来源中的非标准或损坏时间抛出 RangeError 并中断整张采购单据表。 */
export function formatProcurementOrderTime(value: string | null | undefined): string | null {
  if (!value) return null
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  return procurementOrderDateFormatter.format(date).replaceAll('-', '/')
}
