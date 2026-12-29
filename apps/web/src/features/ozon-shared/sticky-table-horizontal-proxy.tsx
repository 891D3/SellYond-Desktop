import { useEffect, useRef, useState, type RefObject } from 'react'

/** 只绘制一条真实可拖动 DOM 横轨，并同步同一卡片内的 thead 与 tbody 表。 */
export function StickyTableHorizontalProxy({ rootRef, rootSelector, label }: { rootRef?: RefObject<HTMLElement | null>; rootSelector?: string; label: string }) {
  const [visible, setVisible] = useState(false)
  const [range, setRange] = useState(0)
  const [value, setValue] = useState(0)
  const [thumb, setThumb] = useState({ width: 0, left: 0 })
  const rootElementRef = useRef<HTMLElement | null>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const rangeRef = useRef(0)
  const valueRef = useRef(0)
  const dragOffsetRef = useRef<number | null>(null)

  useEffect(() => {
    const root = rootRef?.current ?? (rootSelector ? document.querySelector<HTMLElement>(rootSelector) : null)
    const track = trackRef.current
    if (!root || !track) return
    rootElementRef.current = root
    const tables = [...root.querySelectorAll<HTMLElement>('table')]
    if (tables.length === 0) return
    const setOffset = (next: number) => {
      const offset = Math.max(0, Math.min(rangeRef.current, next))
      valueRef.current = offset
      setValue(Math.round(offset))
      if (Math.abs(track.scrollLeft - offset) > 0.5) track.scrollLeft = offset
      tables.forEach((table) => {
        table.style.transform = `translateX(${-offset}px)`
        table.style.setProperty('--table-horizontal-offset', `${offset}px`)
      })
      const trackWidth = track.clientWidth
      const content = Math.max(...tables.map((table) => Math.max(table.scrollWidth, table.offsetWidth)))
      const thumbWidth = content ? Math.min(trackWidth, Math.max(32, trackWidth * root.clientWidth / content)) : trackWidth
      const travel = Math.max(0, trackWidth - thumbWidth)
      setThumb({ width: thumbWidth, left: rangeRef.current ? offset / rangeRef.current * travel : 0 })
    }
    const update = () => {
      const content = Math.max(...tables.map((table) => Math.max(table.scrollWidth, table.offsetWidth)))
      rangeRef.current = Math.max(0, content - root.clientWidth)
      setRange(rangeRef.current)
      setVisible(rangeRef.current > 1)
      const spacer = track.firstElementChild as HTMLElement | null
      if (spacer) spacer.style.width = `${Math.max(root.clientWidth, content)}px`
      const pager = root.querySelector<HTMLElement>('[data-slot="pagination-bar"]') ?? root.parentElement?.querySelector<HTMLElement>('.sticky-list-footer [data-slot="pagination-bar"]')
      track.style.bottom = pager ? `${Math.max(0, pager.getBoundingClientRect().height - 18)}px` : '-18px'
      setOffset(valueRef.current)
    }
    const observer = new ResizeObserver(update)
    observer.observe(root)
    tables.forEach((table) => observer.observe(table))
    const wheel = (event: WheelEvent) => {
      if (rangeRef.current <= 0) return
      const delta = Math.abs(event.deltaX) > 0 ? event.deltaX : event.shiftKey ? event.deltaY : 0
      if (delta === 0) return
      const next = Math.max(0, Math.min(rangeRef.current, valueRef.current + delta))
      if (next === valueRef.current) return
      event.preventDefault()
      setOffset(next)
    }
    const focus = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLElement) || !root.contains(event.target)) return
      const outer = root.getBoundingClientRect()
      const focused = event.target.getBoundingClientRect()
      if (focused.left < outer.left) setOffset(valueRef.current - (outer.left - focused.left))
      else if (focused.right > outer.right) setOffset(valueRef.current + focused.right - outer.right)
    }
    const onScroll = () => setOffset(track.scrollLeft)
    track.addEventListener('scroll', onScroll, { passive: true })
    root.addEventListener('wheel', wheel, { passive: false })
    root.addEventListener('focusin', focus)
    update()
    return () => { observer.disconnect(); track.removeEventListener('scroll', onScroll); root.removeEventListener('wheel', wheel); root.removeEventListener('focusin', focus) }
  }, [rootRef, rootSelector])

  const movePointer = (clientX: number, dragOffset: number) => {
    const track = trackRef.current
    if (!track || rangeRef.current <= 0) return
    const travel = Math.max(0, track.clientWidth - thumb.width)
    if (travel <= 0) return
    const left = Math.max(0, Math.min(travel, clientX - track.getBoundingClientRect().left - dragOffset))
    const next = left / travel * rangeRef.current
    const root = rootElementRef.current
    if (Math.abs(track.scrollLeft - next) > 0.5) track.scrollLeft = next
    root?.querySelectorAll<HTMLElement>('table').forEach((table) => {
      table.style.transform = `translateX(${-next}px)`
      table.style.setProperty('--table-horizontal-offset', `${next}px`)
    })
    valueRef.current = next
    setValue(Math.round(next))
    setThumb((current) => ({ ...current, left }))
  }

  return <div ref={trackRef} className={`sticky-table-horizontal-proxy${visible ? ' is-visible' : ''}`} role="scrollbar" aria-label={label} aria-orientation="horizontal" aria-valuemin={0} aria-valuemax={range} aria-valuenow={value} tabIndex={visible ? 0 : -1}
    onPointerDown={(event) => {
      const thumbElement = event.currentTarget.querySelector<HTMLElement>('.sticky-table-horizontal-thumb')
      const bounds = thumbElement?.getBoundingClientRect()
      const dragOffset = bounds && event.target === thumbElement ? event.clientX - bounds.left : thumb.width / 2
      dragOffsetRef.current = dragOffset
      event.currentTarget.setPointerCapture(event.pointerId)
      movePointer(event.clientX, dragOffset)
    }}
    onPointerMove={(event) => { if (dragOffsetRef.current !== null) movePointer(event.clientX, dragOffsetRef.current) }}
    onPointerUp={() => { dragOffsetRef.current = null }} onPointerCancel={() => { dragOffsetRef.current = null }}
    onKeyDown={(event) => {
      const next = event.key === 'ArrowLeft' ? valueRef.current - 48 : event.key === 'ArrowRight' ? valueRef.current + 48 : event.key === 'Home' ? 0 : event.key === 'End' ? rangeRef.current : null
      if (next === null) return
      event.preventDefault()
      const clamped = Math.max(0, Math.min(rangeRef.current, next))
      const track = trackRef.current
      if (track) movePointer(track.getBoundingClientRect().left + (track.clientWidth - thumb.width) * clamped / Math.max(1, rangeRef.current) + thumb.width / 2, thumb.width / 2)
    }}
  ><span className="sticky-table-horizontal-spacer" /><span className="sticky-table-horizontal-thumb" style={{ width: `${thumb.width}px`, transform: `translateX(${thumb.left}px)` }} /></div>
}
