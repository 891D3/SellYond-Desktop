import { useEffect, useRef, useState, type RefObject } from 'react'

/** 为同屏宽表格提供仅在发生溢出时呈现的 8px 横向拖动轨道。 */
/** rootRef 用于常规页面；rootSelector 供同一视图内多个关键词表格选择独立滚动容器。 */
export function TableScrollbar({ rootRef, rootSelector, label }: { rootRef?: RefObject<HTMLElement | null>; rootSelector?: string; label: string }) {
  const [metrics, setMetrics] = useState({ client: 0, scroll: 0, left: 0 })
  const [dragOffset, setDragOffset] = useState<number | null>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const root = rootRef?.current ?? (rootSelector ? document.querySelector<HTMLElement>(rootSelector) : null)
    const scroller = root?.querySelector<HTMLElement>('[data-slot="table-container"]')
    const table = scroller?.querySelector<HTMLElement>('table')
    if (!scroller) return
    const update = () => setMetrics({ client: scroller.clientWidth, scroll: scroller.scrollWidth, left: scroller.scrollLeft })
    const observer = new ResizeObserver(update)
    observer.observe(scroller)
    if (table) observer.observe(table)
    scroller.addEventListener('scroll', update, { passive: true })
    update()
    return () => { observer.disconnect(); scroller.removeEventListener('scroll', update) }
  }, [rootRef, rootSelector])
  const range = Math.max(0, metrics.scroll - metrics.client)
  const trackWidth = Math.max(0, metrics.client - 24)
  const thumbWidth = metrics.scroll ? Math.min(trackWidth, Math.max(32, trackWidth * metrics.client / metrics.scroll)) : trackWidth
  const travel = Math.max(0, trackWidth - thumbWidth)
  const thumbLeft = range ? metrics.left / range * travel : 0
  if (!range) return null
  const moveTo = (clientX: number, offset: number) => {
    const bounds = trackRef.current?.getBoundingClientRect()
    const root = rootRef?.current ?? (rootSelector ? document.querySelector<HTMLElement>(rootSelector) : null)
    const scroller = root?.querySelector<HTMLElement>('[data-slot="table-container"]')
    if (!bounds || !scroller || !travel) return
    scroller.scrollLeft = Math.max(0, Math.min(travel, clientX - bounds.left - 12 - offset)) / travel * range
  }
  return <div ref={trackRef} className="table-horizontal-scrollbar" role="scrollbar" aria-label={label} aria-orientation="horizontal" aria-valuemin={0} aria-valuemax={range} aria-valuenow={Math.round(metrics.left)} tabIndex={0}
    onKeyDown={(event) => {
      const root = rootRef?.current ?? (rootSelector ? document.querySelector<HTMLElement>(rootSelector) : null)
      const scroller = root?.querySelector<HTMLElement>('[data-slot="table-container"]')
      if (!scroller) return
      if (event.key === 'ArrowLeft') scroller.scrollLeft -= 40
      else if (event.key === 'ArrowRight') scroller.scrollLeft += 40
      else if (event.key === 'Home') scroller.scrollLeft = 0
      else if (event.key === 'End') scroller.scrollLeft = range
      else return
      event.preventDefault()
    }}
    onPointerDown={(event) => {
      const thumb = event.currentTarget.querySelector<HTMLElement>('.table-horizontal-scrollbar-thumb')
      const bounds = thumb?.getBoundingClientRect()
      const offset = bounds && event.target === thumb ? event.clientX - bounds.left : thumbWidth / 2
      setDragOffset(offset)
      event.currentTarget.setPointerCapture(event.pointerId)
      moveTo(event.clientX, offset)
    }}
    onPointerMove={(event) => { if (dragOffset !== null) moveTo(event.clientX, dragOffset) }}
    onPointerUp={() => setDragOffset(null)} onPointerCancel={() => setDragOffset(null)}
  ><span className="table-horizontal-scrollbar-thumb" style={{ width: `${thumbWidth}px`, transform: `translateX(${thumbLeft}px)` }} /></div>
}
