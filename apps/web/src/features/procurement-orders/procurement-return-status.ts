export type ProcurementReturnBadge = { label: string; variant: 'secondary' | 'warning'; testId?: 'procurement-partial-return-badge' }

/** 按来源退货知识与订单状态生成状态栏徽标；未知或无退货不显示退货徽标。 */
export function procurementReturnBadge(state: {
  orderStatus: string
  orderClosedBySource: boolean
  sourceIsReturned: boolean | null
  fullyReturned: boolean | null
}): ProcurementReturnBadge | null {
  if (state.orderStatus === 'closed' || state.orderClosedBySource) return { label: '已关闭', variant: 'secondary' }
  if (state.fullyReturned === true) return { label: '来源全退', variant: 'warning' }
  if (state.sourceIsReturned === true && state.fullyReturned === false) return { label: '部分退货', variant: 'warning', testId: 'procurement-partial-return-badge' }
  return null
}
