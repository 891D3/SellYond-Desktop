/** 采购列表分页栏的纯展示辅助，供页面与自动化测试共用，避免摘要语义分散在组件里。 */
export const PROCUREMENT_PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const

export type ProcurementOrderSummary = {
  totalOrders: number
  /** 当前页实际出现的订单序号（1-based、去重升序），跨页拆单时可能不连续或无相邻关系。 */
  pageOrderRanks: number[]
  latestImportAt: string | null
}

/** 将无效或缺失的上次导入时间统一显示为“尚未同步”，避免显示占位破折号被误读为同步过。 */
export function formatProcurementSyncTime(value: string | null | undefined): string {
  if (!value) return '尚未同步'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '尚未同步'
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date).replaceAll('-', '/')
}

/** 组合右侧同步摘要：有导入记录时展示时间与“已同步”，从未导入时使用明确的空态文案。 */
export function procurementSyncMetaText(value: string | null | undefined): string {
  const formatted = formatProcurementSyncTime(value)
  return formatted === '尚未同步' ? '上次同步：尚未同步' : `上次同步：${formatted} · 已同步`
}

/** 当前页实际订单序号与当前筛选下的订单总数；连续时保持 Ozon 区间格式，跨页拆单不连续时逐笔列出，避免夹带页外订单。 */
export function procurementOrderRangeText(summary: Pick<ProcurementOrderSummary, 'totalOrders' | 'pageOrderRanks'>): string {
  const ranks = [...new Set(summary.pageOrderRanks)].filter((rank) => Number.isInteger(rank) && rank > 0).sort((left, right) => left - right)
  if (!ranks.length) return `第 0–0 笔，共 ${summary.totalOrders} 笔`
  const contiguous = ranks.every((rank, index) => index === 0 || rank === ranks[index - 1]! + 1)
  if (contiguous) return `第 ${ranks[0]}–${ranks[ranks.length - 1]} 笔，共 ${summary.totalOrders} 笔`
  return `第 ${ranks.join('、')} 笔，共 ${summary.totalOrders} 笔`
}

/** 与 Ozon 订单分页一致：最多显示五个连续页码，远处页码折叠为省略号。 */
export function procurementPaginationItems(currentPage: number, pageCount: number): Array<number | 'ellipsis'> {
  if (pageCount <= 5) return Array.from({ length: pageCount }, (_, index) => index + 1)
  if (currentPage <= 3) return [1, 2, 3, 4, 'ellipsis', pageCount]
  if (currentPage >= pageCount - 2) return [1, 'ellipsis', pageCount - 3, pageCount - 2, pageCount - 1, pageCount]
  return [1, 'ellipsis', currentPage - 1, currentPage, currentPage + 1, 'ellipsis', pageCount]
}
