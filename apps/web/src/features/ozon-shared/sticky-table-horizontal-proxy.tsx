import { useEffect, useRef, useState, type RefObject } from 'react'

/** 只绘制一条真实可拖动 DOM 横轨，并同步同一卡片内的 thead 与 tbody 表。 */
export function StickyTableHorizontalProxy({ rootRef, rootSelector, label, empty = false }: { rootRef?: RefObject<HTMLElement | null>; rootSelector?: string; label: string; empty?: boolean }) {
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
    const scrollport = root.querySelector<HTMLElement>('[data-slot="table-scroll"]') ?? root
    const nativeScrollport = scrollport !== root
    const isEmptyTable = () => empty
    const tables = [...scrollport.querySelectorAll<HTMLElement>('table')]
    if (tables.length === 0) return
    const setOffset = (next: number) => {
      const offset = Math.max(0, Math.min(rangeRef.current, next))
      valueRef.current = offset
      setValue(Math.round(offset))
      if (!nativeScrollport && Math.abs(track.scrollLeft - offset) > 0.5) track.scrollLeft = offset
      if (Math.abs(scrollport.scrollLeft - offset) > 0.5) scrollport.scrollLeft = offset
      if (!nativeScrollport) tables.forEach((table) => {
        table.style.transform = `translateX(${-offset}px)`
        table.style.setProperty('--table-horizontal-offset', `${offset}px`)
      })
      const trackWidth = track.clientWidth
      const content = isEmptyTable() ? scrollport.clientWidth : scrollport.scrollWidth
      const viewportWidth = nativeScrollport ? scrollport.clientWidth : root.clientWidth
      const thumbWidth = content ? Math.min(trackWidth, Math.max(32, trackWidth * viewportWidth / content)) : trackWidth
      const travel = Math.max(0, trackWidth - thumbWidth)
      const thumbLeft = rangeRef.current ? offset / rangeRef.current * travel : 0
      const thumbElement = track.querySelector<HTMLElement>('.table-frame-scroll-thumb')
      if (thumbElement) {
        thumbElement.style.width = `${thumbWidth}px`
        thumbElement.style.transform = `translateX(${thumbLeft}px)`
      }
      track.setAttribute('aria-valuenow', String(Math.round(offset)))
      setThumb({ width: thumbWidth, left: thumbLeft })
    }
    const update = () => {
      const content = isEmptyTable() ? scrollport.clientWidth : scrollport.scrollWidth
      rangeRef.current = Math.max(0, content - scrollport.clientWidth)
      const hasOverflow = rangeRef.current > 1
      track.dataset.overflow = hasOverflow ? 'true' : 'false'
      track.style.height = hasOverflow ? '8px' : '0px'
      track.style.display = hasOverflow ? 'block' : 'none'
      setRange(rangeRef.current)
      setVisible(hasOverflow)
      const spacer = track.firstElementChild as HTMLElement | null
      if (spacer) spacer.style.width = `${nativeScrollport ? track.clientWidth : Math.max(track.clientWidth, content)}px`
      setOffset(valueRef.current)
    }
    const observer = new ResizeObserver(update)
    observer.observe(scrollport)
    tables.forEach((table) => observer.observe(table))
    const contentObserver = nativeScrollport ? new MutationObserver(update) : null
    contentObserver?.observe(scrollport, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'width'] })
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
      const outer = scrollport.getBoundingClientRect()
      const focused = event.target.getBoundingClientRect()
      if (focused.left < outer.left) setOffset(valueRef.current - (outer.left - focused.left))
      else if (focused.right > outer.right) setOffset(valueRef.current + focused.right - outer.right)
    }
    const onScroll = () => setOffset(track.scrollLeft)
    const onNativeScroll = () => setOffset(scrollport.scrollLeft)
    if (!nativeScrollport) track.addEventListener('scroll', onScroll, { passive: true })
    scrollport.addEventListener('scroll', onNativeScroll, { passive: true })
    track.addEventListener('wheel', wheel, { passive: false })
    if (nativeScrollport) scrollport.addEventListener('wheel', wheel, { passive: false })
    else root.addEventListener('wheel', wheel, { passive: false })
    root.addEventListener('focusin', focus)
    update()
    return () => { observer.disconnect(); contentObserver?.disconnect(); track.removeEventListener('scroll', onScroll); track.removeEventListener('wheel', wheel); scrollport.removeEventListener('scroll', onNativeScroll); root.removeEventListener('wheel', wheel); scrollport.removeEventListener('wheel', wheel); root.removeEventListener('focusin', focus) }
  }, [rootRef, rootSelector, empty])

  const movePointer = (clientX: number, dragOffset: number) => {
    const track = trackRef.current
    if (!track || rangeRef.current <= 0) return
    const travel = Math.max(0, track.clientWidth - thumb.width)
    if (travel <= 0) return
    const left = Math.max(0, Math.min(travel, clientX - track.getBoundingClientRect().left - dragOffset))
    const next = left / travel * rangeRef.current
    const root = rootElementRef.current
    const scrollport = root?.querySelector<HTMLElement>('[data-slot="table-scroll"]') ?? root
    if (scrollport !== root) scrollport.scrollLeft = next
    else if (Math.abs(track.scrollLeft - next) > 0.5) track.scrollLeft = next
    if (scrollport === root) scrollport?.querySelectorAll<HTMLElement>('table').forEach((table) => {
      table.style.transform = `translateX(${-next}px)`
      table.style.setProperty('--table-horizontal-offset', `${next}px`)
    })
    valueRef.current = next
    setValue(Math.round(next))
    setThumb((current) => ({ ...current, left }))
  }

  return <div ref={trackRef} data-slot="hscroll-proxy" data-overflow={visible ? 'true' : 'false'} className={`sticky-table-horizontal-proxy${visible ? ' is-visible' : ''}`} role="scrollbar" aria-label={label} aria-orientation="horizontal" aria-valuemin={0} aria-valuemax={range} aria-valuenow={value} tabIndex={visible ? 0 : -1}
    onPointerDown={(event) => {
      const thumbElement = event.currentTarget.querySelector<HTMLElement>('.table-frame-scroll-thumb')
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
  ><span className="sticky-table-horizontal-spacer" /><span className="sticky-table-horizontal-thumb table-frame-scroll-thumb" style={{ width: `${thumb.width}px`, transform: `translateX(${thumb.left}px)` }} /></div>
}
