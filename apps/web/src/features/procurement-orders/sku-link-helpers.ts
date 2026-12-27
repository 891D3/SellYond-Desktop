/**
 * 采购单据「关联内部 SKU」弹窗的纯函数工具集：
 * 负责来源规格与 SKU 规格清洗、命中高亮判断、规格冲突检测以及按同款商品去重分组。
 */

export type SkuCandidate = {
  skuId: string
  productId: string
  skuCode: string
  productCode: string
  productName: string
  variantAttributes: Record<string, unknown>
  barcode: string | null
  primaryImageUrl: string | null
  productSkuCount: number
  profileIncomplete: boolean
  score: number
  reason: string
  method: string
  matchedSpecTokens: string[]
  matchedTitleTokens: string[]
}

export type SkuSpecChip = {
  key: string
  value: string
  label: string
  isDefault: boolean
  matched: boolean
}

export type SkuSpecConflict = {
  sourceSpecLabel: string
  skuSpecLabel: string
  message: string
}

export type SkuProductGroup = {
  productId: string
  productCode: string
  productName: string
  productSkuCount: number
  candidates: SkuCandidate[]
}

const GENERIC_SPEC_KEYS = new Set(['规格', '规格型号', '默认规格', '属性', 'spec', 'variant', 'default'])

/** 与服务端保持一致的分词规则：中文拆相邻双字词，单字与英文数字保留完整词。 */
export function tokenizeSpecText(value: string): Set<string> {
  const result = new Set<string>()
  for (const token of value.toLocaleLowerCase().normalize('NFKC').match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? []) {
    if (!/^[\p{Script=Han}]+$/u.test(token) || token.length < 2) {
      result.add(token)
    } else {
      for (let index = 0; index < token.length - 1; index += 1) {
        result.add(token.slice(index, index + 2))
      }
    }
  }
  return result
}

/** 提取两个词集是否存在任意交集。 */
function hasTokenOverlap(left: Set<string>, right: Set<string>): boolean {
  if (!left.size || !right.size) return false
  for (const token of left) {
    if (right.has(token)) return true
  }
  return false
}

/** 去除规格片段中的属性名前缀（如“颜色:”“颜色--”“规格型号：”），只保留真实规格值。 */
export function stripSpecKeyPrefixes(rawText: string): string {
  return rawText
    .split(/[;；,/，\n]+/u)
    .map((segment) => {
      const trimmed = segment.trim()
      const matched = trimmed.match(/^[\p{Script=Han}a-zA-Z0-9_\s]{1,10}(?:--|::|[:：])\s*(.+)$/u)
      return (matched?.[1] ?? trimmed).trim()
    })
    .filter(Boolean)
    .join(' ')
}

/** 清洗采购来源规格文案，去掉杂乱分隔符并保留紧凑可读格式（如“颜色--豆沙色”→“颜色：豆沙色”）。 */
export function cleanSourceSpecDisplay(specText: string | null | undefined): string {
  if (!specText) return ''
  const segments = specText
    .split(/[;；\n]+/u)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      let current = part
      for (let pass = 0; pass < 2; pass += 1) {
        const matched = current.match(/^([\p{Script=Han}a-zA-Z0-9_\s]{1,10})\s*(?:--|::|[:：])\s*(.+)$/u)
        if (!matched) break
        const key = matched[1]!.trim()
        const value = matched[2]!.trim()
        if (!value) return ''
        if (GENERIC_SPEC_KEYS.has(key.toLocaleLowerCase())) {
          current = value
          continue
        }
        return `${key}：${value}`
      }
      return current
    })
    .filter(Boolean)
  return segments.join(' / ')
}

/** 清洗 SKU 的 variantAttributes 为展示芯片，并标注哪些芯片命中了采购来源规格。 */
export function formatSkuSpecChips(
  variantAttributes: Record<string, unknown> | null | undefined,
  sourceSpecText: string | null | undefined,
): SkuSpecChip[] {
  const sourceTokens = tokenizeSpecText(stripSpecKeyPrefixes(sourceSpecText ?? ''))
  const entries = Object.entries(variantAttributes ?? {})
    .filter(([, rawValue]) => rawValue !== null && rawValue !== undefined && String(rawValue).trim() !== '')

  if (!entries.length) {
    return [{ key: '__default', value: '', label: '默认规格', isDefault: true, matched: false }]
  }

  const chips: SkuSpecChip[] = []
  for (const [rawKey, rawValue] of entries) {
    const key = rawKey.trim()
    const rawStr = String(rawValue).trim()
    const nested = rawStr.match(/^([\p{Script=Han}a-zA-Z0-9_\s]{1,10})\s*(?:--|::|[:：])\s*(.+)$/u)
    let displayKey = key
    let displayValue = rawStr
    if (nested) {
      const innerKey = nested[1]!.trim()
      const innerValue = nested[2]!.trim()
      if (innerValue) {
        displayValue = innerValue
        displayKey = GENERIC_SPEC_KEYS.has(key.toLocaleLowerCase()) || key === innerKey ? innerKey : key
      }
    }
    const label = !displayKey || GENERIC_SPEC_KEYS.has(displayKey.toLocaleLowerCase())
      ? displayValue
      : `${displayKey}：${displayValue}`
    const valueTokens = tokenizeSpecText(stripSpecKeyPrefixes(displayValue))
    const matched = sourceTokens.size > 0 && hasTokenOverlap(sourceTokens, valueTokens)
    chips.push({
      key: `${key}:${displayValue}`,
      value: displayValue,
      label,
      isDefault: false,
      matched,
    })
  }
  return chips.length ? chips : [{ key: '__default', value: '', label: '默认规格', isDefault: true, matched: false }]
}

/**
 * 规格冲突轻提示判定：
 * 仅当来源存在明确规格、所选 SKU 也存在明确规格且二者完全无词项重合时返回警告文案；
 * 任一侧为空规格（如“默认规格”）或存在部分命中时不触发误报。
 */
export function detectSpecConflict(
  sourceSpecText: string | null | undefined,
  variantAttributes: Record<string, unknown> | null | undefined,
): SkuSpecConflict | null {
  const sourceDisplay = cleanSourceSpecDisplay(sourceSpecText)
  const sourceValueText = stripSpecKeyPrefixes(sourceSpecText ?? '')
  const sourceTokens = tokenizeSpecText(sourceValueText)
  if (!sourceDisplay || !sourceTokens.size) return null

  const chips = formatSkuSpecChips(variantAttributes, sourceSpecText).filter((chip) => !chip.isDefault)
  if (!chips.length) return null

  const skuTokens = tokenizeSpecText(chips.map((chip) => stripSpecKeyPrefixes(chip.value)).join(' '))
  if (!skuTokens.size || hasTokenOverlap(sourceTokens, skuTokens)) return null

  const skuSpecLabel = chips.map((chip) => chip.label).join(' / ')
  return {
    sourceSpecLabel: sourceDisplay,
    skuSpecLabel,
    message: `来源规格为「${sourceDisplay}」，所选 SKU 为「${skuSpecLabel}」，请核对后再确认。`,
  }
}

/** 按同款商品（productId）聚合候选列表，保持原有推荐排序并确保同款只出现一个展开入口。 */
export function groupCandidatesByProduct(candidates: SkuCandidate[]): SkuProductGroup[] {
  const groups = new Map<string, SkuProductGroup>()
  for (const candidate of candidates) {
    const groupKey = candidate.productId || candidate.productCode || candidate.skuId
    const existing = groups.get(groupKey)
    if (existing) {
      if (!existing.candidates.some((item) => item.skuId === candidate.skuId)) {
        existing.candidates.push(candidate)
      }
      existing.productSkuCount = Math.max(existing.productSkuCount, candidate.productSkuCount)
    } else {
      groups.set(groupKey, {
        productId: candidate.productId,
        productCode: candidate.productCode,
        productName: candidate.productName,
        productSkuCount: Math.max(1, candidate.productSkuCount || 1),
        candidates: [candidate],
      })
    }
  }
  return [...groups.values()]
}

/** 生成搜索/展开变体时的补充业务说明，避免在同款展开或搜索列表中出现泛化或技术术语。 */
export function resolveCandidateReason(
  candidate: SkuCandidate,
  sourceSpecText: string | null | undefined,
  mode: 'recommend' | 'search' | 'expanded',
): string {
  if (mode === 'recommend' && candidate.reason) return candidate.reason
  const chips = formatSkuSpecChips(candidate.variantAttributes, sourceSpecText)
  const matchedLabels = chips.filter((chip) => chip.matched && !chip.isDefault).map((chip) => chip.value)
  if (mode === 'expanded') {
    if (candidate.score > 0 && candidate.reason) return candidate.reason
    if (matchedLabels.length > 0) return `同款规格命中：${matchedLabels.join('、')}`
    return '同款商品其他规格'
  }
  if (matchedLabels.length > 0) return `规格命中：${matchedLabels.join('、')}`
  if (candidate.barcode) return `条码 ${candidate.barcode}`
  return '搜索结果'
}
