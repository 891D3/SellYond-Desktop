/** 采购数量只收起无意义的尾随零，保留来源数值中有效的小数精度。 */
export function formatProcurementQuantity(value: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value.trim())
  if (!match) return value

  const whole = match[2]!.replace(/^0+(?=\d)/, '')
  const fraction = (match[3] ?? '').replace(/0+$/, '')
  const negative = match[1] === '-' && (whole !== '0' || fraction.length > 0)
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`
}

/** 以十进制字符串和 BigInt 精确四舍五入到分，避免展示层浮点误差。 */
export function formatProcurementAmount(value: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value.trim())
  if (!match) return `¥${value}`

  const fraction = (match[3] ?? '').padEnd(3, '0')
  let cents = BigInt(match[2]!) * 100n + BigInt(fraction.slice(0, 2))
  if (fraction[2]! >= '5') cents += 1n

  const negative = match[1] === '-' && cents > 0n
  return `¥${negative ? '-' : ''}${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`
}
