/**
 * 商品表格的变体摘要行高测量器：把以“|”分隔的规格值按单元格实际宽度排入两行，
 * 放不下的组合折算为“+ x 个变体”。两页共用同一算法，避免桌面与窄屏使用不同截断规则。
 */
export type VariantSummaryLayout = {
  visibleText: string
  omittedCount: number
}

const HIDDEN_VARIANT = '未命名变体'

/** 测量单行文本宽度：使用隐藏的 inline-block 继承真实字体，不改变表格布局。 */
function measuredWidth(text: string, probe: HTMLElement, context: CanvasRenderingContext2D | null, font: string) {
  if (context) {
    context.font = font
    return context.measureText(text).width
  }
  probe.textContent = text
  return probe.getBoundingClientRect().width
}

/**
 * 计算最多两行的变体摘要。
 * 每个变体先作为独立片段排版；单行能容纳多个片段时用空格分隔，超过两行的片段不再显示。
 */
export function layoutVariantSummary(
  variants: string[],
  availableWidth: number,
  probe: HTMLElement,
  context: CanvasRenderingContext2D | null,
  font: string,
): VariantSummaryLayout {
  const parts = variants.map((variant) => variant.trim()).filter(Boolean)
  if (parts.length === 0) return { visibleText: '默认', omittedCount: 0 }
  const separatorWidth = measuredWidth(' ', probe, context, font)

  // 只保留真实规格值参与排版；服务端未返回正文的 SKU 直接计入省略数量。
  const visibleParts = parts.filter((part) => part !== HIDDEN_VARIANT)
  let omittedCount = parts.length - visibleParts.length
  const lines: string[][] = [[], []]
  const lineWidths = [0, 0]

  /** 一行只有在累计片段与分隔空格都不超过列宽时才能继续追加。 */
  const fits = (lineIndex: number, part: string) => {
    const partWidth = measuredWidth(part, probe, context, font)
    const separator = lines[lineIndex].length ? separatorWidth : 0
    return lineWidths[lineIndex] + separator + partWidth <= availableWidth
  }

  let activeLine = 0
  visibleParts.forEach((part) => {
    while (activeLine < lines.length - 1 && !fits(activeLine, part)) activeLine += 1
    if (!fits(activeLine, part)) {
      omittedCount += 1
      return
    }

    const separator = lines[activeLine].length ? separatorWidth : 0
    lines[activeLine].push(part)
    lineWidths[activeLine] += separator + measuredWidth(part, probe, context, font)
  })

  if (omittedCount > 0) {
    // 省略提示必须留在第二行；必要时让出末尾片段，提示数量随让位同步增加。
    let ellipsisLabel = `+ ${omittedCount} 个变体`
    while (lines[1].length > 0) {
      const ellipsisWidth = measuredWidth(ellipsisLabel, probe, context, font)
      const candidateWidth = lineWidths[1] + separatorWidth + ellipsisWidth
      if (candidateWidth <= availableWidth) break
      lines[1].pop()
      omittedCount += 1
      lineWidths[1] = lines[1].length
        ? lines[1].reduce((width, linePart, index) => width + (index ? separatorWidth : 0) + measuredWidth(linePart, probe, context, font), 0)
        : 0
      ellipsisLabel = `+ ${omittedCount} 个变体`
    }
    lines[1].push(ellipsisLabel)
  }

  return { visibleText: lines.map((line) => line.join(' ')).filter(Boolean).join('\n'), omittedCount }
}

/** 创建离线测量节点；React 组件卸载时由调用方从 DOM 移除。 */
export function createVariantSummaryProbe(): HTMLElement {
  const probe = document.createElement('span')
  probe.setAttribute('aria-hidden', 'true')
  probe.style.position = 'absolute'
  probe.style.visibility = 'hidden'
  probe.style.whiteSpace = 'nowrap'
  probe.style.width = 'max-content'
  probe.style.font = 'inherit'
  probe.style.fontFamily = 'inherit'
  probe.style.fontSize = 'inherit'
  probe.style.fontWeight = 'inherit'
  probe.style.letterSpacing = 'inherit'
  document.body.appendChild(probe)
  return probe
}

/** 用真实元素字体和可用宽度执行测量，返回可渲染的两行文本。 */
export function measureVariantSummary(element: HTMLElement | null, variants: string[]): VariantSummaryLayout {
  if (!element) return { visibleText: variants.slice(0, 2).join(' '), omittedCount: Math.max(0, variants.length - 2) }
  const probe = createVariantSummaryProbe()
  try {
    const styles = window.getComputedStyle(element)
    probe.style.font = styles.font
    probe.style.fontFamily = styles.fontFamily
    probe.style.fontSize = styles.fontSize
    probe.style.fontWeight = styles.fontWeight
    probe.style.letterSpacing = styles.letterSpacing
    const width = element.clientWidth
    const context = document.createElement('canvas').getContext('2d')
    const font = `${styles.fontWeight} ${styles.fontSize} ${styles.fontFamily}`
    return layoutVariantSummary(variants, width, probe, context, font)
  } finally {
    probe.remove()
  }
}
