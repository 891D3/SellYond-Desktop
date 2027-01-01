/** 将可选来源快照投影为展示状态；缺少字段时明确保留未知，不回写业务收货账本。 */
export type ProcurementSourceState = {
  sourceIsReceived: boolean | null
  sourceIsReturned: boolean | null
  sourceReturnedQty: string | null
  sourceReceiptStatus: string | null
  sourceReturnStatus: string | null
}

const DECIMAL_SCALE = 1_000_000n

function decimalMicros(value: string | null) {
  if (value === null || !/^-?\d+(?:\.\d{1,6})?$/.test(value)) return null
  const negative = value.startsWith('-')
  const [whole, fraction = ''] = value.replace(/^-/, '').split('.')
  const result = BigInt(whole!) * DECIMAL_SCALE + BigInt((fraction + '000000').slice(0, 6))
  return negative ? -result : result
}

function formatMicros(value: bigint) {
  const negative = value < 0n
  const absolute = negative ? -value : value
  const whole = absolute / DECIMAL_SCALE
  const fraction = String(absolute % DECIMAL_SCALE).padStart(6, '0').replace(/0+$/, '')
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`
}

export function projectProcurementSourceState(
  state: ProcurementSourceState,
  orderedQty: string,
  sourceOrderClosed: boolean,
) {
  const ordered = decimalMicros(orderedQty)
  const returned = decimalMicros(state.sourceReturnedQty)
  const returnStatus = state.sourceReturnStatus?.normalize('NFKC').toLocaleLowerCase() ?? ''
  const allReturned = state.sourceIsReturned === true && ((returned !== null && ordered !== null && returned >= ordered)
    || ['full', 'fully_returned', '全部退货', '全额退货'].includes(returnStatus))
  const hasReturnKnowledge = state.sourceIsReturned !== null || returned !== null || returnStatus !== ''
  const actualReceivedQty = sourceOrderClosed || allReturned
    ? '0'
    : state.sourceIsReceived === false
      ? '0'
      : state.sourceIsReceived === true && returned === null && state.sourceIsReturned !== false
        ? null
        : state.sourceIsReceived === true && ordered !== null
        ? formatMicros(ordered - (returned ?? 0n) > 0n ? ordered - (returned ?? 0n) : 0n)
        : null

  return {
    actualReceivedQty,
    receiptKnowledge: state.sourceIsReceived === null ? 'unknown' as const : state.sourceIsReceived ? 'received' as const : 'not_received' as const,
    fullyReturned: hasReturnKnowledge ? allReturned : null,
    orderClosedBySource: sourceOrderClosed,
  }
}

/** 来源订单关闭状态或整单所有行完全退货时，订单状态才派生为关闭。 */
export function projectProcurementOrderStatus(sourceOrderClosed: boolean, lineStates: ProcurementSourceState[], quantities: string[]) {
  const allLinesFullyReturned = lineStates.length > 0 && lineStates.every((state, index) =>
    projectProcurementSourceState(state, quantities[index] ?? '0', false).fullyReturned)
  return sourceOrderClosed || allLinesFullyReturned ? 'closed' as const : 'open' as const
}
