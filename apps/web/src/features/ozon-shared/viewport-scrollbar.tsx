import type { RefObject } from 'react'
import './viewport-scrollbar.css'

/** Ozon 两页共用的固定底部横向辅助滚动条结构。 */
export function OzonViewportScrollbar({
  rootRef,
  scrollerRef,
  contentRef,
  visible,
  label,
  scrollLabel,
}: {
  rootRef: RefObject<HTMLDivElement | null>
  scrollerRef: RefObject<HTMLDivElement | null>
  contentRef: RefObject<HTMLDivElement | null>
  visible: boolean
  label: string
  scrollLabel: string
}) {
  return (
    <div ref={rootRef} className={`ozon-viewport-scrollbar${visible ? ' is-visible' : ''}`} aria-label={label} aria-hidden={!visible}>
      <div ref={scrollerRef} className="ozon-viewport-scrollbar-scroll" tabIndex={visible ? 0 : -1} role="region" aria-label={scrollLabel}>
        <div ref={contentRef} className="ozon-viewport-scrollbar-content" />
      </div>
    </div>
  )
}
