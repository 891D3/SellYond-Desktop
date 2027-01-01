import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronUp, Image as ImageIcon, Search, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { LoadingStatus } from '@/components/ui/loading-status'
import { formatProcurementAmount, formatProcurementQuantity } from '../procurement-format.js'
import {
  cleanSourceSpecDisplay,
  detectSpecConflict,
  formatSkuSpecChips,
  groupCandidatesByProduct,
  resolveCandidateReason,
  type SkuCandidate,
} from './sku-link-helpers.js'

export type SkuLinkLineSummary = {
  id: string
  productTitle: string
  sourcePlatform: string
  externalProductId: string
  externalSkuId: string
  externalSpecText: string | null
  externalSupplierSkuCode: string | null
  externalModel: string | null
  unitCode: string | null
  orderedQty: string
  unitPriceRaw: string
  lineGoodsAmountNet: string
}

type SkuLinkModalProps = {
  open: boolean
  organizationId: string
  line: SkuLinkLineSummary | null
  initialCandidates: SkuCandidate[]
  initialLevel: number | null
  initialLoading: boolean
  canEdit: boolean
  canCreateCatalog: boolean
  busy: boolean
  remember: boolean
  hasNextPendingLine: boolean
  onRememberChange: (remember: boolean) => void
  onClose: () => void
  onQuickCreate: () => void
  onConfirm: (candidate: SkuCandidate, advanceToNext: boolean) => void
  onError: (message: string) => void
}

/**
 * 采购单据「关联内部 SKU」居中三段式弹窗：
 * 顶部固定来源快照与搜索栏，中部仅候选列表独立滚动，底部吸底展示规格冲突轻提示与操作按钮。
 */
export function ProcurementSkuLinkModal(props: SkuLinkModalProps) {
  return (
    <Dialog open={props.open} onOpenChange={(nextOpen) => { if (!nextOpen) props.onClose() }}>
      {props.open && <ProcurementSkuLinkModalContent key={props.line?.id ?? 'none'} {...props} />}
    </Dialog>
  )
}

function ProcurementSkuLinkModalContent({
  organizationId,
  line,
  initialCandidates,
  initialLevel,
  initialLoading,
  canEdit,
  canCreateCatalog,
  busy,
  remember,
  hasNextPendingLine,
  onRememberChange,
  onClose,
  onQuickCreate,
  onConfirm,
  onError,
}: SkuLinkModalProps) {
  const [searchQuery, setSearchQuery] = useState('')
  const [activeSearchTerm, setActiveSearchTerm] = useState('')
  const [searchResults, setSearchResults] = useState<SkuCandidate[]>([])
  const [searching, setSearching] = useState(false)
  const [selectedSkuId, setSelectedSkuId] = useState('')
  const [expandedProductIds, setExpandedProductIds] = useState<string[]>([])
  const [expandedSkusByProduct, setExpandedSkusByProduct] = useState<Record<string, SkuCandidate[]>>({})
  const [expandingProductId, setExpandingProductId] = useState<string | null>(null)
  const searchRequestRef = useRef(0)
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => {
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current)
  }, [])

  /** 执行全组织 SKU 检索（支持编码、名称、规格与条码多词组合），使用请求序号丢弃过期响应。 */
  const executeSearch = useCallback(async (rawTerm: string) => {
    const trimmed = rawTerm.trim()
    if (!trimmed) {
      searchRequestRef.current += 1
      setActiveSearchTerm('')
      setSearchResults([])
      setSearching(false)
      return
    }
    const requestId = ++searchRequestRef.current
    setSearching(true)
    setActiveSearchTerm(trimmed)
    // 执行新搜索时收起此前展开的同款列表，避免已缓存的全部变体遮挡当前关键词命中的精确结果。
    setExpandedProductIds([])
    try {
      const response = await fetch(
        `/api/organizations/${organizationId}/procurement/sku-search?q=${encodeURIComponent(trimmed)}`,
        { credentials: 'same-origin' },
      )
      const body = await response.json() as { candidates?: SkuCandidate[]; error?: string }
      if (requestId !== searchRequestRef.current) return
      if (!response.ok) throw new Error(body.error || 'SKU 搜索失败。')
      setSearchResults(body.candidates ?? [])
    } catch (cause) {
      if (requestId === searchRequestRef.current) {
        onError(cause instanceof Error ? cause.message : 'SKU 搜索失败。')
      }
    } finally {
      if (requestId === searchRequestRef.current) setSearching(false)
    }
  }, [onError, organizationId])

  /** 输入防抖（约 250ms）；清空输入时立即恢复初始推荐列表。 */
  function handleSearchChange(nextValue: string) {
    setSearchQuery(nextValue)
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    if (!nextValue.trim()) {
      searchRequestRef.current += 1
      setActiveSearchTerm('')
      setSearchResults([])
      setSearching(false)
      return
    }
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null
      void executeSearch(nextValue)
    }, 250)
  }

  function handleSearchImmediate() {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    void executeSearch(searchQuery)
  }

  function handleClearSearch() {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    searchRequestRef.current += 1
    setSearchQuery('')
    setActiveSearchTerm('')
    setSearchResults([])
    setSearching(false)
  }

  /** 按同款商品 ID 拉取并平铺该 SPU 下全部活跃 SKU；已缓存则直接展开/收起。 */
  async function toggleExpandProduct(productId: string) {
    if (!productId) return
    if (expandedProductIds.includes(productId)) {
      setExpandedProductIds((current) => current.filter((id) => id !== productId))
      return
    }
    if (expandedSkusByProduct[productId]) {
      setExpandedProductIds((current) => [...current, productId])
      return
    }
    setExpandingProductId(productId)
    try {
      const response = await fetch(
        `/api/organizations/${organizationId}/procurement/sku-search?productId=${encodeURIComponent(productId)}`,
        { credentials: 'same-origin' },
      )
      const body = await response.json() as { candidates?: SkuCandidate[]; error?: string }
      if (!response.ok) throw new Error(body.error || '同款 SKU 列表读取失败。')
      setExpandedSkusByProduct((current) => ({ ...current, [productId]: body.candidates ?? [] }))
      setExpandedProductIds((current) => (current.includes(productId) ? current : [...current, productId]))
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : '同款 SKU 列表读取失败。')
    } finally {
      setExpandingProductId((current) => (current === productId ? null : current))
    }
  }

  const isSearchingMode = activeSearchTerm.length > 0
  // 推荐态仅保留正分候选，防止 0 分无关商品混入推荐列表；全库搜索结果不受分数限制。
  const recommendedCandidates = useMemo(
    () => initialCandidates.filter((item) => item.score > 0),
    [initialCandidates],
  )
  const displayedCandidates = isSearchingMode ? searchResults : recommendedCandidates
  const listLoading = isSearchingMode ? searching : initialLoading
  const productGroups = useMemo(() => groupCandidatesByProduct(displayedCandidates), [displayedCandidates])
  const recommendedBySkuId = useMemo(
    () => new Map(recommendedCandidates.map((item) => [item.skuId, item])),
    [recommendedCandidates],
  )

  // 从当前列表与已展开同款变体中解析已选 SKU，保证展开变体选中后能正确触发冲突检测和确认提交。
  const selectedCandidate = useMemo(() => {
    if (!selectedSkuId) return null
    const direct = displayedCandidates.find((item) => item.skuId === selectedSkuId)
    if (direct) return direct
    for (const variants of Object.values(expandedSkusByProduct)) {
      const hit = variants.find((item) => item.skuId === selectedSkuId)
      if (hit) return hit
    }
    return initialCandidates.find((item) => item.skuId === selectedSkuId) ?? null
  }, [displayedCandidates, expandedSkusByProduct, initialCandidates, selectedSkuId])

  const sourceSpecDisplay = cleanSourceSpecDisplay(line?.externalSpecText)
  const specConflict = useMemo(
    () => (selectedCandidate ? detectSpecConflict(line?.externalSpecText, selectedCandidate.variantAttributes) : null),
    [line?.externalSpecText, selectedCandidate],
  )
  const listHeading = isSearchingMode
    ? '搜索结果'
    : initialLevel === 1
      ? '精确推荐'
      : '相似推荐'
  // 无搜索词且无相似推荐时不渲染空的「相似推荐」列表头，直接展示空态引导。
  const showListHeader = isSearchingMode || (!listLoading && productGroups.length > 0)

  const totalVisibleOptions = useMemo(() => productGroups.reduce((sum, group) => {
    const expanded = expandedProductIds.includes(group.productId) ? expandedSkusByProduct[group.productId] : undefined
    return sum + (expanded ? expanded.length : group.candidates.length)
  }, 0), [expandedProductIds, expandedSkusByProduct, productGroups])

  const cleanLineTitle = line
    ? line.productTitle.replace(/\s*(?:规格型号|规格|颜色|尺码)[:：].*$/u, '').trim() || line.productTitle
    : '采购商品'

  const platformLabel = line?.sourcePlatform === '1688'
    ? '1688 商品'
    : line?.sourcePlatform === 'pdd'
      ? '拼多多商品'
      : line?.sourcePlatform
        ? `${line.sourcePlatform} 商品`
        : '来源商品'

  return (
      <DialogPopup
        bottomStickOnMobile={false}
        className="procurement-sku-popup"
        closeProps={{ 'aria-label': '关闭关联内部 SKU 弹窗', className: 'absolute end-3 top-3 procurement-sku-close' }}
      >
        <DialogHeader className="sku-modal-header">
          <DialogTitle className="sku-modal-title">关联内部 SKU</DialogTitle>
          <DialogDescription className="sku-modal-description">
            核对采购来源规格并选择对应的内部 SKU，原始采购快照会完整保留。
          </DialogDescription>
        </DialogHeader>

        <div className="sku-modal-body" data-testid="procurement-sku-drawer" data-target-line-id={line?.id ?? ''} data-loading={listLoading}>
          {/* 顶部固定区 1：来源快照卡，突出待匹配规格徽标与紧凑数字摘要 */}
          <section className="snapshot-box" data-testid="procurement-snapshot-box" aria-label="采购来源快照">
            <div className="snapshot-top-row">
              <div className="snapshot-title-group">
                <strong className="snapshot-product-title" title={line?.productTitle ?? ''}>{cleanLineTitle}</strong>
                {sourceSpecDisplay ? (
                  <Badge variant="info" className="snapshot-spec-badge" data-testid="procurement-snapshot-spec">
                    待匹配规格：{sourceSpecDisplay}
                  </Badge>
                ) : (
                  <Badge variant="secondary" className="snapshot-spec-badge" data-testid="procurement-snapshot-spec">
                    未记录来源规格
                  </Badge>
                )}
              </div>
              {line?.sourcePlatform === '1688' && /^\d{6,20}$/.test(line.externalProductId) && (
                <a
                  className="procurement-platform-link"
                  href={`https://detail.1688.com/offer/${line.externalProductId}.html`}
                  target="_blank"
                  rel="noreferrer"
                >
                  1688 ↗
                </a>
              )}
            </div>
            <div className="snapshot-meta-row tabular-nums">
              <span>{line ? `${platformLabel} ${line.externalProductId}` : '来源商品未记录'}</span>
              <span aria-hidden="true">·</span>
              <span>{line ? `来源规格号 ${line.externalSkuId}` : '来源规格号未记录'}</span>
              {line?.externalSupplierSkuCode && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>货号 {line.externalSupplierSkuCode}</span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span>单价 {line ? formatProcurementAmount(line.unitPriceRaw) : '—'}</span>
              <span aria-hidden="true">·</span>
              <span>数量 {line ? `${formatProcurementQuantity(line.orderedQty)} ${line.unitCode || '件'}` : '—'}</span>
              <span aria-hidden="true">·</span>
              <strong className="snapshot-net-amount">行净额 {line ? formatProcurementAmount(line.lineGoodsAmountNet) : '—'}</strong>
            </div>
          </section>

          {/* 顶部固定区 2：上移至来源快照正下方的搜索栏 */}
          <div className="sku-search-bar" data-testid="procurement-sku-search-bar">
            <div className="sku-search-input-wrap">
              <Search className="sku-search-icon" aria-hidden="true" />
              <Input
                aria-label="全组织 SKU 搜索"
                className="sku-search-input"
                placeholder="搜索 SKU 编码、商品名称、规格或条码"
                value={searchQuery}
                onChange={(event) => handleSearchChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    handleSearchImmediate()
                  }
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="sku-search-clear-btn"
                  aria-label="清空搜索"
                  onClick={handleClearSearch}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
            <Button type="button" variant="outline" onClick={handleSearchImmediate}>
              搜索
            </Button>
          </div>

          {/* 中部唯一滚动区：候选与同款展开列表 */}
          <div className="sku-list-scroll" data-testid="procurement-sku-list-scroll">
            {showListHeader && (
              <div className="sku-list-header">
                <span className="sku-list-heading" data-testid="procurement-sku-list-heading">{listHeading}</span>
                {!listLoading && totalVisibleOptions > 0 && (
                  <span className="sku-list-count tabular-nums">共 {totalVisibleOptions} 项可选</span>
                )}
              </div>
            )}

            {listLoading ? (
              <div className="sku-list-loading">
                <LoadingStatus>正在查找匹配的内部 SKU…</LoadingStatus>
              </div>
            ) : productGroups.length === 0 ? (
              <div className="sku-empty-state" data-testid="procurement-sku-empty-state">
                <p className="sku-empty-title">
                  {isSearchingMode
                    ? `未找到匹配「${activeSearchTerm}」的内部 SKU`
                    : '暂无相似推荐 SKU'}
                </p>
                <p className="sku-empty-desc">
                  {isSearchingMode
                    ? '可尝试更换编码、商品名称、规格或条码关键词，或快捷建档。'
                    : '请使用上方搜索框按编码、商品名、规格或条码查找，或快捷建档。'}
                </p>
                {(isSearchingMode || canCreateCatalog) && (
                  <div className="sku-empty-actions">
                    {isSearchingMode && (
                      <Button type="button" size="compact" variant="outline" onClick={handleClearSearch}>
                        清空搜索
                      </Button>
                    )}
                    {canCreateCatalog && (
                      <Button type="button" size="compact" variant="outline" onClick={onQuickCreate}>
                        快捷建档
                      </Button>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div
                role="radiogroup"
                aria-label={listHeading}
                className="sku-candidate-list"
                data-testid="procurement-sku-candidates"
              >
                {productGroups.map((group) => {
                  const isExpanded = Boolean(group.productId) && expandedProductIds.includes(group.productId)
                  const expandedList = isExpanded ? (expandedSkusByProduct[group.productId] ?? []) : []
                  const canExpandSameProduct = Boolean(group.productId) && group.productSkuCount > 1 && (
                    isExpanded || group.productSkuCount > group.candidates.length
                  )
                  const cardsToRender = isExpanded && expandedList.length > 0
                    ? expandedList.map((variant) => {
                      const recommended = recommendedBySkuId.get(variant.skuId)
                      return recommended
                        ? { ...variant, score: recommended.score, reason: recommended.reason, method: recommended.method, matchedSpecTokens: recommended.matchedSpecTokens, matchedTitleTokens: recommended.matchedTitleTokens }
                        : variant
                    })
                    : group.candidates

                  return (
                    <div
                      key={group.productId || group.productCode || group.candidates[0]!.skuId}
                      className={`sku-product-group${isExpanded ? ' is-expanded' : ''}`}
                      data-testid="procurement-sku-product-group"
                      data-product-id={group.productId}
                    >
                      {isExpanded && (
                        <div className="sku-spu-expanded-header">
                          <div className="sku-spu-expanded-info">
                            <strong title={group.productName}>{group.productName}</strong>
                            <span className="tabular-nums">{group.productCode} · 共 {group.productSkuCount} 个规格</span>
                          </div>
                          <button
                            type="button"
                            className="sku-spu-expand-btn is-expanded"
                            aria-expanded="true"
                            onClick={() => void toggleExpandProduct(group.productId)}
                          >
                            <span>收起同款全部 {group.productSkuCount} 个 SKU</span>
                            <ChevronUp className="size-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      )}

                      <div className={isExpanded ? 'sku-spu-variants-list' : 'sku-group-cards'} data-testid={isExpanded ? 'procurement-spu-variants' : undefined}>
                        {cardsToRender.map((candidate) => {
                          const isSelected = selectedSkuId === candidate.skuId
                          const specChips = formatSkuSpecChips(candidate.variantAttributes, line?.externalSpecText)
                          const mode = isExpanded ? 'expanded' : isSearchingMode ? 'search' : 'recommend'
                          const reasonText = resolveCandidateReason(candidate, line?.externalSpecText, mode)
                          const specAria = specChips.map((chip) => chip.label).join(' ')
                          return (
                            <label
                              key={candidate.skuId}
                              className="sku-candidate-card"
                              data-selected={isSelected ? 'true' : undefined}
                              data-sku-id={candidate.skuId}
                            >
                              <input
                                className="sku-candidate-radio"
                                type="radio"
                                name="procurement-sku-candidate"
                                value={candidate.skuId}
                                aria-label={`选择 ${candidate.skuCode} ${specAria} ${candidate.productName}`}
                                checked={isSelected}
                                onChange={() => setSelectedSkuId(candidate.skuId)}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter') {
                                    event.preventDefault()
                                    setSelectedSkuId(candidate.skuId)
                                  }
                                }}
                              />
                              <span className="sku-radio-dot" aria-hidden="true" />
                              <SkuThumbnail imageUrl={candidate.primaryImageUrl} productName={candidate.productName} />
                              <span className="sku-candidate-copy">
                                <span className="sku-candidate-primary-row">
                                  <span className="sku-spec-chips">
                                    {specChips.map((chip) => (
                                      <Badge
                                        key={chip.key}
                                        variant={chip.matched ? 'success' : 'secondary'}
                                        className={`sku-spec-chip${chip.matched ? ' is-matched' : ''}${chip.isDefault ? ' is-default' : ''}`}
                                      >
                                        {chip.label}
                                      </Badge>
                                    ))}
                                  </span>
                                  <strong className="sku-candidate-name" title={candidate.productName}>
                                    {candidate.productName}
                                  </strong>
                                </span>
                                <span className="sku-candidate-meta-row">
                                  <span className="sku-code-text tabular-nums">{candidate.skuCode}</span>
                                  <span className="sku-meta-sep" aria-hidden="true">·</span>
                                  <span className="sku-reason-text">{reasonText}</span>
                                </span>
                              </span>
                              <span className="sku-candidate-signal">
                                {candidate.score > 0 && (
                                  <span className="sku-match-rate tabular-nums">{candidate.score}%</span>
                                )}
                                {candidate.profileIncomplete && <Badge variant="warning">待补资料</Badge>}
                              </span>
                            </label>
                          )
                        })}
                      </div>

                      {!isExpanded && canExpandSameProduct && (
                        <div className="sku-spu-expand-row">
                          <button
                            type="button"
                            className="sku-spu-expand-btn"
                            aria-expanded="false"
                            disabled={expandingProductId === group.productId}
                            onClick={() => void toggleExpandProduct(group.productId)}
                          >
                            <span>
                              {expandingProductId === group.productId
                                ? `正在加载同款全部 ${group.productSkuCount} 个 SKU…`
                                : `展开同款全部 ${group.productSkuCount} 个 SKU`}
                            </span>
                            <ChevronDown className="size-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>

        {/* 底部吸底操作栏：规格冲突轻提示 + 记住映射复选框 + 动作按钮 */}
        <div className="sku-modal-footer" data-testid="procurement-sku-footer">
          {specConflict && (
            <div className="sku-conflict-warning" role="status" data-testid="procurement-sku-conflict-warning">
              <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{specConflict.message}</span>
            </div>
          )}
          <div className="sku-modal-footer-bar">
            <div className="remember-box">
              <Checkbox
                id="procurement-remember-mapping"
                checked={remember}
                onCheckedChange={(checked) => onRememberChange(checked === true)}
              />
              <label htmlFor="procurement-remember-mapping">
                <strong>记住来源规格映射</strong>
                <span>下次导入相同来源规格时自动匹配此 SKU，不会修改供应商报价。</span>
              </label>
            </div>
            <div className="sku-modal-actions">
              {canCreateCatalog && (
                <Button type="button" variant="outline" onClick={onQuickCreate}>
                  快捷建档
                </Button>
              )}
              <Button type="button" variant="outline" onClick={onClose}>
                取消
              </Button>
              <Button
                type="button"
                disabled={!canEdit || busy || !line || !selectedCandidate}
                onClick={() => selectedCandidate && onConfirm(selectedCandidate, false)}
              >
                确认关联
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={!canEdit || busy || !line || !selectedCandidate}
                title={hasNextPendingLine ? '确认当前关联并自动打开下一条待关联采购行' : '确认当前关联'}
                onClick={() => selectedCandidate && onConfirm(selectedCandidate, true)}
              >
                确认并下一条
              </Button>
            </div>
          </div>
        </div>
      </DialogPopup>
  )
}

/** 44×44 商品缩略图：优先渲染真实主图，缺图或加载失败时降级为中性图标占位框。 */
function SkuThumbnail({ imageUrl, productName }: { imageUrl: string | null; productName: string }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)

  if (!imageUrl || failedUrl === imageUrl) {
    return (
      <span className="sku-candidate-thumbnail is-fallback" data-testid="sku-thumb-fallback" aria-hidden="true">
        <ImageIcon className="size-4" />
      </span>
    )
  }

  return (
    <span className="sku-candidate-thumbnail">
      <img
        src={imageUrl}
        alt={`${productName} 主图`}
        loading="lazy"
        className="sku-candidate-thumb-img"
        onError={() => setFailedUrl(imageUrl)}
      />
    </span>
  )
}
