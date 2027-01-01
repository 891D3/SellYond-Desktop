import { useEffect, useRef, useState } from 'react'
import { measureVariantSummary, type VariantSummaryLayout } from '@/lib/product-variant-summary'

/**
 * 商品表格变体摘要的响应式测量 hook。
 * 行高和单元格宽度会随视口、字体加载和横向滚动变化，因此用 ResizeObserver 与字体就绪事件重算。
 */
export function useTwoLineVariantSummary(source: string, separator: string) {
  const cellRef = useRef<HTMLSpanElement | null>(null)
  const [layout, setLayout] = useState<VariantSummaryLayout>({ visibleText: source, omittedCount: 0 })

  useEffect(() => {
    const element = cellRef.current
    if (!element) return
    let frame = 0
    const recalculate = () => {
      const variants = source.split(separator).map((value) => value.trim()).filter((value) => value && !/^\+\s*\d+\s*个变体$/.test(value))
      setLayout(measureVariantSummary(element, variants))
    }
    const schedule = () => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(recalculate)
    }
    schedule()
    const observer = new ResizeObserver(schedule)
    observer.observe(element)
    document.fonts?.ready.then(schedule).catch(() => undefined)
    return () => {
      window.cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [separator, source])

  return { cellRef, layout }
}
