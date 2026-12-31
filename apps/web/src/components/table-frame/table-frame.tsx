import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, type ComponentProps, type ReactNode } from 'react'
import './table-frame.css'

const preservedScrollLeft = new Map<string, number>()

/** 以列元数据统一表头、单元格对齐和冻结列宽。 */
export type TableFrameColumn = { key?: string; align: 'left' | 'center' | 'right'; role?: 'text' | 'numeric' | 'price' | 'actions'; frozen?: boolean; frozenLast?: boolean; width?: number }

/** 给单张原生表格提供固定卡片、横滚视口和独立全宽页脚。 */
/** 页面只传最小表宽和列定义，横向视口与页脚仍由框架统一承载。 */
type TableFrameProps = Omit<ComponentProps<'div'>, 'children'> & { children: ReactNode; footer: ReactNode; columns: readonly TableFrameColumn[]; showPagination?: boolean; minTableWidth?: number | { belowViewportWidth: number; width: number } }

export const TableFrame = forwardRef<HTMLDivElement, TableFrameProps>(function TableFrame({
  children,
  footer,
  columns,
  showPagination = true,
  minTableWidth,
  className = '',
  ...props
}, ref) {
  const frameRef = useRef<HTMLDivElement>(null)
  useImperativeHandle(ref, () => frameRef.current as HTMLDivElement)
  useLayoutEffect(() => {
    const frame = frameRef.current
    const table = frame?.querySelector('table')
    if (!frame || !table) return
    if (minTableWidth !== undefined) {
      const minimum = typeof minTableWidth === 'number' ? minTableWidth : window.innerWidth < minTableWidth.belowViewportWidth ? minTableWidth.width : frame.clientWidth
      table.style.width = '100%'
      table.style.minWidth = `${minimum}px`
      table.style.tableLayout = 'fixed'
    }
    for (const row of table.querySelectorAll('tr')) {
      let column = 0
      for (const cell of row.querySelectorAll<HTMLTableCellElement>(':scope > th, :scope > td')) {
        const metadata = columns[column]
        const key = metadata?.key
        const align = metadata?.align
        const role = metadata?.role
        const frozen = metadata?.frozen
        const frozenLast = metadata?.frozenLast
        const width = metadata?.width
        if (align) cell.style.setProperty('text-align', align, 'important')
        if (key) cell.dataset.columnKey = key
        else delete cell.dataset.columnKey
        if (role) cell.dataset.columnRole = role
        else delete cell.dataset.columnRole
        if (frozen) cell.dataset.frozenColumn = String(column)
        else delete cell.dataset.frozenColumn
        if (frozen && column === 0) cell.dataset.frozenFirst = 'true'
        else delete cell.dataset.frozenFirst
        if (frozenLast) cell.dataset.frozenLast = 'true'
        else delete cell.dataset.frozenLast
        if (width !== undefined) {
          cell.style.boxSizing = 'border-box'
          cell.style.width = `${width}px`
          cell.style.minWidth = `${width}px`
          cell.style.maxWidth = `${width}px`
        }
        column += cell.colSpan > 1 ? cell.colSpan : 1
      }
    }
    // 第二冻结列以首列实际外宽为偏移，避免字体、缩放和列边框令常量偏移错位。
    const firstFrozenCell = table.querySelector<HTMLElement>('[data-frozen-column="0"]')
    const updateFrozenOffset = () => {
      if (firstFrozenCell) frame.style.setProperty('--table-frozen-second-left', `${firstFrozenCell.getBoundingClientRect().width}px`)
    }
    updateFrozenOffset()
    const frozenObserver = firstFrozenCell ? new ResizeObserver(updateFrozenOffset) : null
    if (firstFrozenCell) frozenObserver?.observe(firstFrozenCell)
    const scrollport = frameRef.current?.querySelector<HTMLElement>('[data-slot="table-scroll"]')
    if (!scrollport) return () => frozenObserver?.disconnect()
    const updateScrolledState = () => {
      const scrolled = scrollport.scrollLeft > 0 && scrollport.scrollWidth > scrollport.clientWidth
      const next = String(scrolled)
      if (frameRef.current?.dataset.xScrolled !== next) frameRef.current!.dataset.xScrolled = next
    }
    const storageKey = `table-frame-scroll:${frame.id}`
    const persistedScrollLeft = Number(window.sessionStorage.getItem(storageKey))
    const savedScrollLeft = preservedScrollLeft.get(frame.id) ?? (Number.isFinite(persistedScrollLeft) ? persistedScrollLeft : undefined)
    if (savedScrollLeft !== undefined) scrollport.scrollLeft = savedScrollLeft
    updateScrolledState()
    const saveScrollPosition = () => { preservedScrollLeft.set(frame.id, scrollport.scrollLeft); window.sessionStorage.setItem(storageKey, String(scrollport.scrollLeft)); updateScrolledState() }
    scrollport.addEventListener('scroll', saveScrollPosition, { passive: true })
    return () => {
      scrollport.removeEventListener('scroll', saveScrollPosition)
      frozenObserver?.disconnect()
    }
  }, [children, columns, minTableWidth])

  return <div {...props} ref={frameRef} className={`table-frame ${className}`.trim()} data-slot="table-frame" data-show-pagination={showPagination}>
    <div className="table-frame-scroll" data-slot="table-scroll" tabIndex={0} aria-label="表格横向滚动区">
      {children}
    </div>
    <div className="table-frame-footer" data-slot="table-footer">{footer}</div>
  </div>
})
