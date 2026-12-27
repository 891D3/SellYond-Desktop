/** 表格底部固定辅助横向滚动条的同步参数。 */
export type OzonViewportScrollbarSyncOptions = {
  frame: HTMLElement
  tableScroller: HTMLElement
  table?: HTMLTableElement | null
  mainColumn: HTMLElement
  dock: HTMLElement
  helperScroller: HTMLElement
  content: HTMLElement
  pagination: HTMLElement | null
  setShowViewportScrollbar: (visible: boolean) => void
}

/**
 * 把手势/布局变化同步到表格、底部辅助滚动条与分页避让位置。
 * 程序化写入 scrollLeft 会异步触发该容器自身的 scroll 事件；记录同步逻辑最后一次写入的实际偏移，
 * 当对应事件到达时若容器仍停在该偏移，说明这是同步回声而非用户/测试的新滚动，必须忽略，
 * 否则延迟到达的旧回声会把另一侧刚更新的位置覆盖回去，形成双向同步死锁。
 */
export function attachOzonViewportScrollbarSync({
  frame,
  tableScroller,
  table,
  mainColumn,
  dock,
  helperScroller,
  content,
  pagination,
  setShowViewportScrollbar,
}: OzonViewportScrollbarSyncOptions) {
  let pendingViewportSync: number | null = null
  let pendingTableSync: number | null = null
  const setViewportOffset = (value: number) => {
    if (Math.abs(helperScroller.scrollLeft - value) <= 1) return
    const previous = helperScroller.scrollLeft
    helperScroller.scrollLeft = value
    const actual = helperScroller.scrollLeft
    // 仅在偏移实际变化（会产生 scroll 事件）时登记回声；隐藏或夹紧导致未移动时保留原登记。
    if (actual !== previous) pendingViewportSync = actual
  }
  const setTableOffset = (value: number) => {
    if (Math.abs(tableScroller.scrollLeft - value) <= 1) return
    const previous = tableScroller.scrollLeft
    tableScroller.scrollLeft = value
    const actual = tableScroller.scrollLeft
    if (actual !== previous) pendingTableSync = actual
  }
  const refresh = () => {
    const rect = frame.getBoundingClientRect()
    const overflow = tableScroller.scrollWidth > tableScroller.clientWidth + 1
    const intersects = rect.right > 0 && rect.left < window.innerWidth && rect.bottom > 0 && rect.top < window.innerHeight
    setShowViewportScrollbar(overflow && intersects)
    dock.style.left = `${Math.max(0, rect.left)}px`
    dock.style.width = `${rect.width}px`
    dock.style.right = 'auto'
    // 胶囊两侧留有 10px 内边距；扣除表格与胶囊视口差值，使两者滚动终点一致。
    content.style.width = `${tableScroller.scrollWidth - tableScroller.clientWidth + helperScroller.clientWidth}px`
    const paginationRect = pagination?.getBoundingClientRect()
    const paginationVisible = paginationRect && paginationRect.top < window.innerHeight && paginationRect.bottom > 0
    if (paginationVisible && paginationRect) {
      dock.style.top = 'auto'
      dock.style.bottom = `${window.innerHeight - paginationRect.top + 8}px`
    } else {
      dock.style.top = 'auto'
      dock.style.bottom = '8px'
    }
    setViewportOffset(tableScroller.scrollLeft)
  }
  const fromTable = () => {
    const isProgrammaticEcho = pendingTableSync !== null && Math.abs(tableScroller.scrollLeft - pendingTableSync) <= 1
    pendingTableSync = null
    if (isProgrammaticEcho) return
    setViewportOffset(tableScroller.scrollLeft)
  }
  const fromViewport = () => {
    const isProgrammaticEcho = pendingViewportSync !== null && Math.abs(helperScroller.scrollLeft - pendingViewportSync) <= 1
    pendingViewportSync = null
    if (isProgrammaticEcho) return
    setTableOffset(helperScroller.scrollLeft)
  }
  const observer = new ResizeObserver(refresh)
  const intersectionObserver = new IntersectionObserver(refresh)
  observer.observe(frame)
  observer.observe(tableScroller)
  if (table) observer.observe(table)
  observer.observe(mainColumn)
  if (pagination) observer.observe(pagination)
  intersectionObserver.observe(frame)
  if (pagination) intersectionObserver.observe(pagination)
  mainColumn.addEventListener('scroll', refresh, { passive: true })
  window.addEventListener('resize', refresh)
  tableScroller.addEventListener('scroll', fromTable, { passive: true })
  helperScroller.addEventListener('scroll', fromViewport, { passive: true })
  refresh()
  return () => {
    observer.disconnect()
    intersectionObserver.disconnect()
    mainColumn.removeEventListener('scroll', refresh)
    window.removeEventListener('resize', refresh)
    tableScroller.removeEventListener('scroll', fromTable)
    helperScroller.removeEventListener('scroll', fromViewport)
  }
}
