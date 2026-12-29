import { Fragment, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Input } from '@/components/ui/input'
import { LoadingStatus } from '@/components/ui/loading-status'
import { Pagination, PaginationContent, PaginationEllipsis, PaginationItem, PaginationLink, PaginationNext, PaginationPrevious } from '@/components/ui/pagination'
import { PaginationBar } from '@/components/ui/pagination-bar'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsList, TabsTab } from '@/components/ui/tabs'
import { Tooltip, TooltipPopup, TooltipTrigger } from '@/components/ui/tooltip'
import { formatProcurementAmount, formatProcurementQuantity } from '../procurement-format.js'
import { missingExternalLineDetailNotice } from '../procurement-import/procurement-import-errors.js'
import { procurementReturnBadge } from './procurement-return-status.js'
import { formatProcurementOrderTime } from './procurement-date.js'
import { PROCUREMENT_PAGE_SIZE_OPTIONS, procurementOrderRangeText, procurementPaginationItems, procurementSyncMetaText, type ProcurementOrderSummary } from './procurement-pagination.js'
import { ProcurementSkuLinkModal } from './sku-link-modal.js'
import type { SkuCandidate } from './sku-link-helpers.js'
import { createClientId } from '@/lib/client-id'
import { TableScrollbar } from '../ozon-shared/table-scrollbar'
import { IconGlyph } from '@/components/ui/icon-glyph'
import { isDesktopRuntime } from '@/lib/ipc-client'
import '../ozon-shared/ozon-pages.css'
import './procurement-orders.css'

type Purpose = 'unclassified' | 'cross_border_stock' | 'gift' | 'consumable' | 'personal_use'
type Filter = 'all' | 'pending_sku' | 'in_transit' | 'unclassified' | 'received' | 'successful' | 'closed'
type Line = {
  id: string; orderCode: string; externalOrderId: string; supplierName: string; sourceOrderStatus: string; orderStatus: string;
  logisticsCompany: string | null; trackingNumber: string | null; orderedAt: string | null; orderLineCount: number; orderLineIds: string[];
  goodsTotalAmount: string; shippingFeeAmount: string; implicitDiscountAmount: string; paidTotalAmount: string;
  partialRefundSuspected: boolean; suspectedRefundDiffAmount: string | null; sourceLineMissing: boolean;
  productTitle: string; externalProductId: string; externalSkuId: string; externalSpecText: string | null; externalSupplierSkuCode: string | null; externalModel: string | null; sourcePlatform: string; unitCode: string | null;
  externalLineId: string; orderedQty: string; lineGoodsAmountRaw: string; lineGoodsAmountNet: string; lineTrackingNumber: string | null; purpose: Purpose; skuId: string | null;
  receivedGoodQty: string; sourceIsReceived: boolean | null; sourceIsReturned: boolean | null; sourceReturnedQty: string | null;
  sourceReceiptStatus: string | null; sourceReturnStatus: string | null; actualReceivedQty: string | null; receiptKnowledge: 'unknown' | 'received' | 'not_received';
  lifecycleStatus: 'closed' | 'successful' | 'received' | 'in_transit';
  fullyReturned: boolean | null; orderClosedBySource: boolean; lineUpdatedAt: string; unitPriceRaw: string; skuLinkStatus: string; skuLinkMethod: string | null; skuCode: string | null; linkedProductName: string | null;
  fulfillmentStatus: string; suggestedPurpose: Purpose | null; expenseType: 'marketing' | 'operations' | null
}
type SkuRecommendation = { level: number; candidates: SkuCandidate[] }

/** 轻量外部推荐存储：后台候选预取完成后仅通知对应待关联单元格刷新，不触发整张 50 行采购单据表同步重渲染。 */
class SkuRecommendationStore {
  private readonly values = new Map<string, SkuRecommendation>()
  private readonly listenersByLine = new Map<string, Set<() => void>>()

  subscribe(lineId: string, listener: () => void) {
    let listeners = this.listenersByLine.get(lineId)
    if (!listeners) {
      listeners = new Set()
      this.listenersByLine.set(lineId, listeners)
    }
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) this.listenersByLine.delete(lineId)
    }
  }

  get(lineId: string) {
    return this.values.get(lineId)
  }

  setOne(lineId: string, value: SkuRecommendation) {
    this.values.set(lineId, value)
    this.listenersByLine.get(lineId)?.forEach((listener) => listener())
  }

  replaceAll(next: Record<string, SkuRecommendation>) {
    const affected = new Set<string>(this.values.keys())
    this.values.clear()
    for (const [lineId, value] of Object.entries(next)) {
      this.values.set(lineId, value)
      affected.add(lineId)
    }
    for (const lineId of affected) {
      this.listenersByLine.get(lineId)?.forEach((listener) => listener())
    }
  }
}
type Result = { filter: Filter; counts: { all: number; unclassified: number; unclassifiedOrders: number; pendingSku: number; awaitingReceipt: number; giftConsumable: number; personalUse: number; received: number; successful: number; closed: number }; pagination: { page: number; pageSize: number; totalCount: number; totalPages: number }; orderSummary: ProcurementOrderSummary; sourcePlatforms: string[]; lines: Line[] }

const purposeLabels: Record<Purpose, string> = { unclassified: '待判定', cross_border_stock: '跨境备货', gift: '赠品', consumable: '耗材', personal_use: '自用' }
const bulkPurposeOptions = [
  { value: 'cross_border_stock' as const, label: '整单跨境备货' },
  { value: 'personal_use' as const, label: '整单自用' },
]
/** 采购单据顶部页签按业务维度分为两段：左段为总览与待办，右段为订单生命周期状态。 */
const filterSegments: Array<{
  key: 'overview' | 'lifecycle'
  label: string
  tabs: Array<{ value: Filter; label: string; count: keyof Result['counts'] }>
}> = [
  {
    key: 'overview',
    label: '订单总览与待办',
    tabs: [
      { value: 'all', label: '全部订单', count: 'all' },
      { value: 'pending_sku', label: '待关联 SKU', count: 'pendingSku' },
    ],
  },
  {
    key: 'lifecycle',
    label: '订单生命周期状态',
    tabs: [
      { value: 'in_transit', label: '在途', count: 'awaitingReceipt' },
      { value: 'received', label: '已收货', count: 'received' },
      { value: 'successful', label: '交易成功', count: 'successful' },
      { value: 'closed', label: '交易关闭', count: 'closed' },
    ],
  },
]
const maximumBulkSelection = 100
const ProcurementImportFeature = lazy(() => import('../procurement-import/index.js').then((module) => ({ default: module.ProcurementImportFeature })))

function initialDateRange() {
  const end = new Date()
  const start = new Date(end)
  start.setDate(start.getDate() - 90)
  return { dateFrom: start.toISOString().slice(0,10), dateTo: end.toISOString().slice(0,10) }
}

/** 采购页在页面层承载筛选与摘要，订单分组和明细共用唯一表格框。 */
export function ProcurementOrdersFeature({ organizationId, canEdit, canCreateCatalog, active }: { organizationId: string; canEdit: boolean; canCreateCatalog: boolean; active: boolean }) {
  const [filter, setFilter] = useState<Filter>('all')
  const [productAttribute, setProductAttribute] = useState('all')
  const [dialogMode, setDialogMode] = useState<'queue' | 'import'>('import')
  const [importSession, setImportSession] = useState(0)
  const [queueResult, setQueueResult] = useState<Result | null>(null)
  const [queueLoading, setQueueLoading] = useState(false)
  const [queueSelection, setQueueSelection] = useState<string[]>([])
  const [queuePage, setQueuePage] = useState(1)
  const [queueQuery, setQueueQuery] = useState('')
  const purposeQueueRequestRef = useRef(0)
  const [importFeedback, setImportFeedback] = useState<{ createdCount: number; updatedCount: number; skippedCount: number; skippedClosedCount?: number; failedCount: number; missingExternalLineDetailCount: number; supplierSummary?: { matchedSupplierCount: number; createdSuppliers: Array<{ id: string; supplierCode: string; name: string }>; unlinkedSupplierNames: string[]; supplierLinkAvailable: boolean } } | null>(null)
  const [result, setResult] = useState<Result | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [collapsedOrders, setCollapsedOrders] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [dialogBusy, setDialogBusy] = useState(false)
  const [dialogHasQueueContext, setDialogHasQueueContext] = useState(false)
  const [keyword, setKeyword] = useState('')
  const initialDates = initialDateRange()
  const [dateFrom, setDateFrom] = useState(initialDates.dateFrom)
  const [dateTo, setDateTo] = useState(initialDates.dateTo)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [activeLogisticsTooltip, setActiveLogisticsTooltip] = useState<string | null>(null)
  const logisticsTooltipSource = useRef<'pointer' | 'focus' | null>(null)
  const [tableHasHorizontalScroll, setTableHasHorizontalScroll] = useState(false)
  const [confirmingOrderCode, setConfirmingOrderCode] = useState<string | null>(null)
  const tableScrollRef = useRef<HTMLDivElement>(null)
  const memoryTableFrameRef = useRef<HTMLDivElement>(null)
  const tableHeaderStickyRef = useRef<HTMLDivElement>(null)
  const [skuLine, setSkuLine] = useState<Line | null>(null)
  const [skuCandidates, setSkuCandidates] = useState<SkuCandidate[]>([])
  const [skuCandidatesLoading, setSkuCandidatesLoading] = useState(false)
  const [skuCandidateLevel, setSkuCandidateLevel] = useState<number | null>(null)
  const [recommendationStore] = useState(() => new SkuRecommendationStore())
  const [memoryLoaded, setMemoryLoaded] = useState(false)
  const [remember, setRemember] = useState(true)
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [memories, setMemories] = useState<Array<{ id: string; source_platform: string; supplier_name_normalized: string; external_product_id: string; external_sku_id: string; sku_code: string; name_zh: string; hit_count: number; status: string }>>([])
  const [memoryQuery, setMemoryQuery] = useState('')
  const [quickCreateOpen, setQuickCreateOpen] = useState(false)
  const [quickName, setQuickName] = useState('')
  const [quickUnitCode, setQuickUnitCode] = useState('pcs')
  const [quickSpecText, setQuickSpecText] = useState('')
  const [quickCreateError, setQuickCreateError] = useState('')
  const [productCodePreview, setProductCodePreview] = useState('读取中…')

  const listUrl = useMemo(() => {
    const params = new URLSearchParams({ filter, page:String(page), pageSize:String(pageSize), q:keyword, productAttribute, dateFrom, dateTo })
    return `/api/organizations/${organizationId}/procurement/orders?${params.toString()}`
  }, [organizationId,filter,page,pageSize,keyword,productAttribute,dateFrom,dateTo])

  const load = useCallback(async () => {
    try {
      const response = await fetch(listUrl, { credentials: 'same-origin' })
      const body = await response.json() as Result & { error?: string }
      if (!response.ok) throw new Error(body.error || '采购单据暂时无法读取。')
      setError(''); setResult(body); setSelected([])
    } catch (cause) { setError(cause instanceof Error ? cause.message : '采购单据暂时无法读取。') }
    finally { setLoading(false) }
  }, [listUrl])

  useEffect(() => {
    if (!active) return
    let current = true
    setLoading(true)
    fetch(listUrl, { credentials: 'same-origin' })
      .then(async (response) => {
        const body = await response.json() as Result & { error?: string }
        if (!response.ok) throw new Error(body.error || '采购单据暂时无法读取。')
        if (current) { setError(''); setResult(body); setSelected([]) }
      }).catch((cause: unknown) => { if (current) setError(cause instanceof Error ? cause.message : '采购单据暂时无法读取。') })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [active,listUrl])

  useEffect(() => {
    if (!quickCreateOpen) return
    let current = true
    fetch(`/api/organizations/${organizationId}/products/code-preview`, { credentials: 'same-origin' })
      .then(async (response) => {
        const body = await response.json() as { productCode?: string; error?: string }
        if (!response.ok) throw new Error(body.error || '编码预览读取失败。')
        if (current) setProductCodePreview(`${body.productCode ?? 'PDYYYYMMxxxx'} / ${body.productCode ?? 'PDYYYYMMxxxx'}-1`)
      }).catch(() => { if (current) setProductCodePreview('保存时将由服务端分配 PD 编码及 -1 SKU 编码。') })
    return () => { current = false }
  }, [organizationId, quickCreateOpen])

  /** 订单分组折叠只影响本地行显示，不改变分页/筛选计数与选择集合；选择状态在折叠展开后保留。 */
  function toggleOrderCollapsed(orderCode: string) {
    setCollapsedOrders((current) => current.includes(orderCode) ? current.filter((code) => code !== orderCode) : [...current, orderCode])
  }

  async function mark(lineIds: string[], purpose: Purpose) {
    if (!lineIds.length) return
    setBusy(true); setError(''); setNotice('')
    try {
      const response = await fetch(`/api/organizations/${organizationId}/procurement/purpose`, { method: 'PATCH', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lineIds, purpose }) })
      const body = await response.json() as { changedCount?: number; error?: string }
      if (!response.ok) throw new Error(body.error || '用途判定未完成。')
      setNotice(`已确认 ${body.changedCount ?? 0} 行为“${purposeLabels[purpose]}”。用途只记录业务归属，不生成可售 SKU 或成本流水。`)
      await load()
      if (importOpen && dialogMode === 'queue') await loadPurposeQueue()
    } catch (cause) { setError(cause instanceof Error ? cause.message : '用途判定未完成。') }
    finally { setBusy(false) }
  }

  async function loadPurposeQueue(query = queueQuery, targetPage = queuePage) {
    const requestId = ++purposeQueueRequestRef.current
    const params = new URLSearchParams({ page: String(targetPage), pageSize: '100', q: query, dateFrom: '1900-01-01', dateTo: '9999-12-31' })
    setQueueLoading(true)
    try {
      const response = await fetch(`/api/organizations/${organizationId}/procurement/purpose-queue?${params}`, { credentials: 'same-origin' })
      const body = await response.json() as Result & { error?: string }
      if (requestId !== purposeQueueRequestRef.current) return
      if (!response.ok) throw new Error(body.error || '待判定用途队列读取失败。')
      setQueueResult(body)
      setQueueSelection((current) => current.filter((id) => body.lines.some((line) => line.id === id)))
    } finally {
      if (requestId === purposeQueueRequestRef.current) setQueueLoading(false)
    }
  }

  async function openProcurementDialog() {
    const hasPending = (result?.counts.unclassified ?? 0) > 0
    setImportOpen(true)
    setDialogHasQueueContext(hasPending)
    setQueueSelection([])
    setQueueResult(null)
    setQueueQuery('')
    setQueuePage(1)
    const mode = canEdit && !hasPending ? 'import' : 'queue'
    setDialogMode(mode)
    if (mode === 'import') setImportSession((current) => current + 1)
    if (hasPending) {
      try { await loadPurposeQueue('', 1) } catch (cause) { setError(cause instanceof Error ? cause.message : '待判定用途队列读取失败。') }
    }
  }

  function closeProcurementDialog() {
    setImportOpen(false)
  }

  async function openSku(line: Line) {
    setSkuLine(line); setRemember(true); setError(''); setSkuCandidates([]); setSkuCandidateLevel(null); setSkuCandidatesLoading(true)
    try {
      const response = await fetch(`/api/organizations/${organizationId}/procurement/lines/${line.id}/sku-candidates`, { credentials: 'same-origin' })
      const body = await response.json() as SkuRecommendation & { error?: string }
      if (!response.ok) throw new Error(body.error || 'SKU 候选读取失败。')
      setSkuCandidates(body.candidates ?? [])
      setSkuCandidateLevel(body.level)
      recommendationStore.setOne(line.id, body)
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'SKU 候选读取失败。') }
    finally { setSkuCandidatesLoading(false) }
  }

  async function confirmLinks(lines: Array<{ line: Line; skuId: string; method: string }>, options?: { noticeSuffix?: string; nextLineAfterConfirm?: Line | null }) {
    if (!lines.length) return null
    setBusy(true); setError(''); setNotice('')
    try {
      const response = await fetch(`/api/organizations/${organizationId}/procurement/sku-confirmations`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idempotencyKey: createClientId(), links: lines.map(({ line, skuId, method }) => ({ lineId: line.id, skuId, method, remember, expectedUpdatedAt: line.lineUpdatedAt })) }) })
      const body = await response.json() as { linkedCount?: number; error?: string }
      if (!response.ok) throw new Error(body.error || 'SKU 关联未完成。')
      setNotice(`已确认关联 ${body.linkedCount ?? 0} 行。系统只保存来源映射，不创建或更新供应商报价。${remember ? '后续同来源商品行将显示映射建议，仍需人工确认。' : ''}${options?.noticeSuffix ?? ''}`)
      const nextLine = options?.nextLineAfterConfirm ?? null
      if (nextLine) {
        // 确认并下一条：立即切换弹窗目标行并进入加载态，避免后台刷新列表期间短暂暴露旧行状态。
        setSkuLine(nextLine); setSkuCandidates([]); setSkuCandidateLevel(null); setSkuCandidatesLoading(true)
        await Promise.all([load(), openSku(nextLine)])
      } else {
        setSkuLine(null)
        await load()
      }
      return body.linkedCount ?? 0
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'SKU 关联未完成。'); return null }
    finally { setBusy(false) }
  }

  /** 订单头一键确认：仅对可关联行读取候选，取 L1 精确推荐后一次性事务确认；无推荐时明确提示，不静默跳过。 */
  async function confirmOrderRecommendations(orderCode: string, lines: Line[]) {
    const candidateLines = lines.filter((line) => line.purpose === 'cross_border_stock' && line.orderStatus !== 'closed' && !line.skuId && Number(line.receivedGoodQty) === 0).slice(0, maximumBulkSelection)
    if (!candidateLines.length) return
    setBusy(true); setConfirmingOrderCode(orderCode); setError(''); setNotice('')
    try {
      const links: Array<{ line: Line; skuId: string; method: string }> = []
      for (const line of candidateLines) {
        const response = await fetch(`/api/organizations/${organizationId}/procurement/lines/${line.id}/sku-candidates`, { credentials: 'same-origin' })
        const body = await response.json() as SkuRecommendation & { error?: string }
        if (!response.ok) throw new Error(body.error || `第 ${line.externalLineId} 行推荐 SKU 读取失败。`)
        const candidate = body.level === 1 ? body.candidates?.[0] : undefined
        if (candidate) links.push({ line, skuId: candidate.skuId, method: candidate.method })
      }
      if (!links.length) {
        setNotice(`订单 ${orderCode} 没有可确认的 L1 精确推荐 SKU（已跳过 ${candidateLines.length} 行）。请在明细行点击「待选」手动选择。`)
        return
      }
      const skippedCount = candidateLines.length - links.length
      await confirmLinks(links, { noticeSuffix: skippedCount > 0 ? `其余 ${skippedCount} 行没有 L1 精确推荐，已跳过。` : '' })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '本单推荐 SKU 确认失败。')
    } finally {
      setBusy(false); setConfirmingOrderCode(null)
    }
  }

  /** 主列表表头与表体分属两个横向滚动容器，滚动时同步偏移以保持列对齐和冻结列一致。 */
  const syncTableHeaderScroll = useCallback((scrollLeft: number) => {
    const headerScroller = tableHeaderStickyRef.current?.querySelector<HTMLElement>('[data-slot="table-container"]')
    if (headerScroller && headerScroller.scrollLeft !== scrollLeft) headerScroller.scrollLeft = scrollLeft
  }, [])

  useEffect(() => {
    function handleResize() {
      const bodyScroller = tableScrollRef.current?.querySelector<HTMLElement>('[data-slot="table-container"]')
      if (!bodyScroller) return
      syncTableHeaderScroll(bodyScroller.scrollLeft)
      setTableHasHorizontalScroll(bodyScroller.scrollLeft > 0)
    }
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [syncTableHeaderScroll])

  async function confirmRecommendation(line: Line) {
    const response = await fetch(`/api/organizations/${organizationId}/procurement/lines/${line.id}/sku-candidates`, { credentials: 'same-origin' })
    const body = await response.json() as SkuRecommendation & { error?: string }
    if (!response.ok) { setError(body.error || 'SKU 候选读取失败。'); return }
    const candidate = body.candidates?.[0]
    if (body.level !== 1 || !candidate) { await openSku(line); return }
    await confirmLinks([{ line, skuId: candidate.skuId, method: candidate.method }])
  }

  async function loadMemories() {
    const response = await fetch(`/api/organizations/${organizationId}/procurement/sku-memories?q=${encodeURIComponent(memoryQuery)}`, { credentials: 'same-origin' })
    const body = await response.json() as { memories?: typeof memories; error?: string }
    if (!response.ok) throw new Error(body.error || '映射记忆读取失败。')
    setMemories(body.memories ?? [])
    setMemoryLoaded(true)
  }

  const visibleLines = useMemo(() => result?.lines ?? [], [result])
  const groups = useMemo(() => {
    const grouped = new Map<string, Line[]>()
    for (const line of visibleLines) grouped.set(line.orderCode, [...(grouped.get(line.orderCode) ?? []), line])
    return [...grouped.entries()]
  }, [visibleLines])
  const purposeQueueGroups = useMemo(() => {
    const grouped = new Map<string, Line[]>()
    for (const line of queueResult?.lines ?? []) grouped.set(line.orderCode, [...(grouped.get(line.orderCode) ?? []), line])
    return [...grouped.entries()]
  }, [queueResult])
  useEffect(() => {
    const pendingLines = visibleLines.filter((line) => line.purpose === 'cross_border_stock' && !line.skuId && line.orderStatus !== 'closed')
    if (!active || pendingLines.length === 0) {
      recommendationStore.replaceAll({})
      return
    }
    let cancelled = false
    let nextIndex = 0
    const recommendations: Record<string, SkuRecommendation> = {}
    async function loadWorker() {
      while (!cancelled && nextIndex < pendingLines.length) {
        const line = pendingLines[nextIndex++]!
        try {
          const response = await fetch(`/api/organizations/${organizationId}/procurement/lines/${line.id}/sku-candidates`, { credentials: 'same-origin' })
          if (!response.ok) continue
          recommendations[line.id] = await response.json() as SkuRecommendation
        } catch {
          // 候选预取失败时仍保留手动选择入口，不阻断采购列表。
        }
      }
    }
    void Promise.all(Array.from({ length: Math.min(4, pendingLines.length) }, () => loadWorker())).then(() => {
      if (!cancelled) recommendationStore.replaceAll(recommendations)
    })
    return () => { cancelled = true }
  }, [active, organizationId, recommendationStore, visibleLines])
  useEffect(() => {
    if (!active) return
    let current = true
    fetch(`/api/organizations/${organizationId}/procurement/sku-memories`, { credentials: 'same-origin' })
      .then(async (response) => {
        const body = await response.json() as { memories?: typeof memories }
        if (response.ok && current) { setMemories(body.memories ?? []); setMemoryLoaded(true) }
      }).catch(() => { /* 预取失败不阻断采购列表；打开管理器时仍可重试。 */ })
    return () => { current = false }
  }, [active, organizationId])
  function beginQuickCreate(line: Line) {
    setSkuLine(line)
    setQuickName(line.productTitle.replace(/(?:规格型号|规格|颜色|尺码)[:：].*$/u, '').trim())
    setQuickUnitCode(line.unitCode || 'pcs')
    setQuickSpecText(line.externalSpecText ?? '')
    setQuickCreateError('')
    setQuickCreateOpen(true)
  }
  async function submitQuickCreate() {
    if (!skuLine) return
    if (!quickName.trim()) {
      setQuickCreateError('请填写商品中文名称后再创建。')
      return
    }
    setBusy(true)
    setQuickCreateError('')
    try {
      const response = await fetch('/api/organizations/' + organizationId + '/procurement/lines/' + skuLine.id + '/quick-create', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: quickName.trim(),
          unitCode: quickUnitCode.trim() || 'pcs',
          variantAttributes: quickSpecText.trim() ? { 规格: quickSpecText.trim() } : {},
          expectedUpdatedAt: skuLine.lineUpdatedAt,
          idempotencyKey: createClientId(),
          remember,
        }),
      })
      const body = await response.json() as { error?: string }
      if (!response.ok) throw new Error(body.error || '快捷建档失败。')
      setNotice('商品与 SKU 已创建并关联；商品当前为待补资料。' + (remember ? '后续同来源商品行将显示映射建议，仍需人工确认。' : ''))
      setQuickCreateOpen(false)
      setSkuLine(null)
      await load()
    } catch (cause) {
      setQuickCreateError(cause instanceof Error ? cause.message : '快捷建档失败。')
    } finally {
      setBusy(false)
    }
  }
  async function deactivateMemory(memoryId: string) {
    try {
      const response = await fetch('/api/organizations/' + organizationId + '/procurement/sku-memories/' + memoryId, {
        method: 'DELETE',
        credentials: 'same-origin',
      })
      const body = await response.json() as { error?: string }
      if (!response.ok) throw new Error(body.error || '停用映射记忆失败。')
      await loadMemories()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '停用映射记忆失败。')
    }
  }
  const queueSelectedSuggestionGroups = (queueResult?.lines ?? []).reduce<Record<string, string[]>>((groupsByPurpose, line) => {
    if (queueSelection.includes(line.id) && line.suggestedPurpose) (groupsByPurpose[line.suggestedPurpose] ??= []).push(line.id)
    return groupsByPurpose
  }, {})
  const queueHasRows = !queueLoading && (queueResult?.lines.length ?? 0) > 0
  const selectableVisibleLines = visibleLines.filter((line) => line.orderStatus !== 'closed')
  const allVisibleSelected = selectableVisibleLines.length > 0 && selectableVisibleLines.every((line) => selected.includes(line.id))
  const someVisibleSelected = selectableVisibleLines.some((line) => selected.includes(line.id))
  const nextPendingSkuLine = useMemo(() => {
    if (!skuLine) return null
    return visibleLines.find(
      (item) => item.id !== skuLine.id && item.purpose === 'cross_border_stock' && item.orderStatus !== 'closed' && !item.skuId && Number(item.receivedGoodQty) === 0,
    ) ?? null
  }, [skuLine, visibleLines])
  const defaultDates = initialDateRange()
  const hasActiveFilters = Boolean(keyword || productAttribute !== 'all' || dateFrom !== defaultDates.dateFrom || dateTo !== defaultDates.dateTo)

  return <section className="catalog-page procurement-orders-page grid grid-cols-[minmax(0,1fr)] gap-3.5 text-sm leading-[1.5]" data-testid="procurement-orders-workbench">
    <header className="procurement-orders-topbar" data-testid="procurement-page-heading">
      <h1 className="sr-only">采购单据</h1>
      {/* 单一 Tabs + 透明 tablist 包裹两段独立 32px 灰底分组容器，保证全页唯一选中态与跨段键盘导航。 */}
      <Tabs value={filter} onValueChange={(value) => { setFilter(value as Filter); setPage(1); setNotice('') }} className="procurement-order-tabs-root min-w-0 max-w-full">
        <div className="procurement-order-tabs-scroller min-w-0 max-w-full overflow-x-auto" data-testid="procurement-order-tabs"><TabsList size="compact" aria-label="采购单据状态" className="procurement-order-tabs-list h-8 flex-nowrap gap-[10px] bg-transparent p-0 whitespace-nowrap text-muted-foreground">
          {filterSegments.map((segment) => <div key={segment.key} role="group" aria-label={segment.label} className="procurement-order-tabs-segment" data-segment={segment.key}>
            {segment.tabs.map((tab) => <TabsTab key={tab.value} value={tab.value} size="compact"><span>{tab.label}</span><Badge variant="secondary" className="min-w-[2ch] justify-center tabular-nums">{result?.counts?.[tab.count] ?? '—'}</Badge></TabsTab>)}
          </div>)}
        </TabsList></div>
      </Tabs>
      <div className="flex max-w-full flex-wrap items-center gap-2" data-testid="procurement-actions">{(canEdit || (result?.counts?.unclassified ?? 0) > 0) && <Button type="button" className="rounded-md" variant={canEdit ? 'default' : 'outline'} disabled={loading} aria-label={canEdit ? `1688订单导入${(result?.counts?.unclassified ?? 0) > 0 ? `，当前有 ${result?.counts?.unclassified} 条待判定用途` : ''}` : `查看待判定，当前有 ${result?.counts?.unclassified} 条待判定用途`} onClick={() => void openProcurementDialog()} size="compact">{canEdit ? '1688订单导入' : '查看待判定'}</Button>}<Button type="button" className="rounded-md" variant="outline" onClick={async () => { try { await loadMemories(); setMemoryOpen(true) } catch (cause) { setError(cause instanceof Error ? cause.message : '映射记忆读取失败。') } }} size="compact">映射记忆管理{memoryLoaded ? ` (${memories.filter((memory) => memory.status === 'active').length})` : ''}</Button></div>
    </header>
    <div className="procurement-filter-row" data-testid="procurement-filter-row">
        <div data-testid="procurement-date-range"><label className="flex items-center gap-1">起<Input type="date" placeholder="YYYY/MM/DD" aria-label="下单日期起" value={dateFrom} onChange={(event) => { setDateFrom(event.target.value); setPage(1) }} size="compact"/></label><span aria-hidden="true">至</span><label className="sr-only" htmlFor="procurement-date-to">截止日期</label><Input id="procurement-date-to" type="date" placeholder="YYYY/MM/DD" aria-label="下单日期止" value={dateTo} onChange={(event) => { setDateTo(event.target.value); setPage(1) }} size="compact"/></div>
        <Input className="procurement-keyword-filter w-[410px] min-w-[280px] max-w-full shrink-0 rounded-md" aria-label="关键词" placeholder="搜索订单、供应商、商品、物流单号或内部 SKU" value={keyword} onChange={(event) => { setKeyword(event.target.value); setPage(1) }} size="compact"/>
        <FilterSelect className="procurement-attribute-select w-[96px] min-w-[96px] shrink-0" label="商品属性" value={productAttribute} options={[{value:'all',label:'全部属性'},{value:'cross_border_stock',label:'跨境备货'},{value:'gift',label:'赠品'},{value:'consumable',label:'耗材'},{value:'personal_use',label:'自用'}]} onChange={(value) => { setProductAttribute(value); setPage(1) }} placeholder="全部属性"/>
    </div>
    <p className="procurement-filter-hint" data-testid="procurement-filter-hint">可组合下单日期、关键词和商品属性筛选当前采购单据。</p>
    {notice && <p role="status" className="procurement-status-notice">{notice}</p>}{error && <p role="alert">{error}</p>}
    {loading ? <LoadingStatus>正在读取采购单据…</LoadingStatus> : <div className="procurement-orders-table-frame table-frame border" data-testid="procurement-orders-table-frame">
      {visibleLines.length ? <>
      <div className="procurement-orders-table-sticky-header w-full" data-testid="procurement-orders-table-sticky-header" ref={tableHeaderStickyRef}>
        <Table className="procurement-orders-table ozon-pages-table min-w-[1150px] table-fixed" data-testid="procurement-orders-table-header">
          <colgroup><col className="procurement-col-check"/><col className="procurement-col-product"/><col className="procurement-col-quantity"/><col className="procurement-col-amount"/><col className="procurement-col-purpose"/><col className="procurement-col-sku"/><col className="procurement-col-fulfillment"/></colgroup>
          <TableHeader><TableRow><TableHead className="sticky left-0 z-40 procurement-sticky-check-head"><Checkbox aria-label="全选当前视图（最多 100 行）" checked={allVisibleSelected} indeterminate={someVisibleSelected && !allVisibleSelected} disabled={busy || selectableVisibleLines.length === 0 || selectableVisibleLines.length > maximumBulkSelection} onCheckedChange={(checked) => setSelected(checked === true ? selectableVisibleLines.map((line) => line.id) : [])}/></TableHead><TableHead>商品与规格 / 来源留档</TableHead><TableHead className="num">数量</TableHead><TableHead className="num">单价 / 净额</TableHead><TableHead className="procurement-purpose-head text-center">用途判定</TableHead><TableHead className="procurement-sku-head text-center">内部 SKU 关联</TableHead><TableHead className="procurement-fulfillment-head text-center">履约 / 状态</TableHead></TableRow></TableHeader>
        </Table>
      </div>
      <div className="w-full" data-testid="procurement-orders-table-scroll" data-horizontal-scrolled={tableHasHorizontalScroll} ref={tableScrollRef} tabIndex={0} aria-label="采购单据表格横向滚动区" onScrollCapture={(event) => {
        const target = event.target as HTMLElement
        setTableHasHorizontalScroll(target.scrollLeft > 0)
        syncTableHeaderScroll(target.scrollLeft)
      }}><Table className="procurement-orders-table ozon-pages-table min-w-[1150px] table-fixed" data-testid="procurement-orders-table">
        <colgroup><col className="procurement-col-check"/><col className="procurement-col-product"/><col className="procurement-col-quantity"/><col className="procurement-col-amount"/><col className="procurement-col-purpose"/><col className="procurement-col-sku"/><col className="procurement-col-fulfillment"/></colgroup>
        <TableBody>{groups.map(([orderCode, lines]) => {
          const order = lines[0]!
          const eligible = lines.filter((line) => line.purpose === 'unclassified' && line.orderStatus !== 'closed' && !line.sourceLineMissing && Number(line.receivedGoodQty) === 0)
          const selectedOrderIds = lines.filter((line) => line.orderStatus !== 'closed' && !line.sourceLineMissing && Number(line.receivedGoodQty) === 0).map((line) => line.id)
          const orderAllSelected = selectedOrderIds.length > 0 && selectedOrderIds.every((id) => selected.includes(id))
          const orderSomeSelected = selectedOrderIds.some((id) => selected.includes(id))
          // 桌面导入只暴露卖家调整额；按实付头金额还原平台优惠，服务端已经提供该字段时直接采用。
          const implicitDiscountAmount = isDesktopRuntime()
            ? Math.max(0, Number(order.goodsTotalAmount) + Number(order.shippingFeeAmount) + Number(order.implicitDiscountAmount) - Number(order.paidTotalAmount)).toFixed(2)
            : order.implicitDiscountAmount
          const hasDiscount = Number(implicitDiscountAmount) > 0
          const hasShipping = Number(order.shippingFeeAmount) > 0
          const orderSummary = hasShipping || hasDiscount
            ? `货品 ${formatProcurementAmount(order.goodsTotalAmount)}${hasShipping ? ` + 运费 ${formatProcurementAmount(order.shippingFeeAmount)}` : ''}${hasDiscount ? ` · 平台优惠 −${formatProcurementAmount(implicitDiscountAmount)}` : ''}`
            : `同单 ${order.orderLineCount} 个规格 · 运费 ${formatProcurementAmount(order.shippingFeeAmount)}`
          const orderTimeLabel = formatProcurementOrderTime(order.orderedAt) ?? ''
          const carrierLabel = order.logisticsCompany?.trim() || ''
          const trackingLabel = order.trackingNumber?.trim() || ''
          const logisticsTooltipLabel = carrierLabel || trackingLabel
            ? `${carrierLabel || '物流待录'} · ${trackingLabel || '单号待录'} · ${orderTimeLabel || '时间未记录'}`
            : '物流待录'
          const sourceSupplierLabel = `${order.sourcePlatform}: ${order.externalOrderId} · ${order.supplierName}`
          const recommendationCandidateLines = lines.filter((line) => line.purpose === 'cross_border_stock' && line.orderStatus !== 'closed' && !line.skuId && Number(line.receivedGoodQty) === 0)
          const isOrderCollapsed = collapsedOrders.includes(orderCode)
          return <Fragment key={orderCode}>
            <TableRow className="order-group bg-muted/40" data-testid="procurement-order-group" data-order-status={order.orderStatus} data-order-code={orderCode} data-collapsed={isOrderCollapsed ? 'true' : 'false'}>
              <TableCell className="sticky left-0 z-20 bg-muted/40"><Checkbox aria-label={`选择订单 ${orderCode} 的可见行`} checked={orderAllSelected} indeterminate={orderSomeSelected && !orderAllSelected} disabled={busy || !canEdit || order.orderStatus === 'closed' || selectedOrderIds.length + selected.length - selectedOrderIds.filter((id) => selected.includes(id)).length > maximumBulkSelection} onCheckedChange={(checked) => setSelected((current) => checked === true ? [...new Set([...current, ...selectedOrderIds])] : current.filter((id) => !selectedOrderIds.includes(id)))}/></TableCell>
              <TableCell colSpan={6} className="order-group-cell bg-muted/40" data-order-header={orderCode}>
                <div className="order-group-content" data-testid="procurement-order-group-content">
                  <div className="order-group-info text-sm" data-testid="procurement-order-group-info">
                    <div className="order-group-meta-row order-group-primary-row">
                      <Button type="button" size="compact" variant="ghost" className="procurement-order-collapse-trigger" data-testid="procurement-order-collapse-trigger" data-order-code={orderCode} aria-expanded={!isOrderCollapsed} aria-label={isOrderCollapsed ? `展开订单 ${orderCode} 的 ${lines.length} 行` : `折叠订单 ${orderCode} 的 ${lines.length} 行`} onClick={() => toggleOrderCollapsed(orderCode)}><IconGlyph name="angle-down" className={`procurement-order-collapse-icon${isOrderCollapsed ? ' is-collapsed' : ''}`} /></Button>
                      <strong className="order-group-code">{order.orderCode}</strong>
                    </div>
                    <div className="order-group-meta-row order-group-secondary-row">
                    <Badge variant={lines[0]!.lifecycleStatus === 'closed' ? 'secondary' : lines[0]!.lifecycleStatus === 'received' || lines[0]!.lifecycleStatus === 'successful' ? 'success' : 'info'} className="order-group-status">{lines[0]!.lifecycleStatus === 'closed' ? '已关闭' : lines[0]!.lifecycleStatus === 'received' ? '已收货' : lines[0]!.lifecycleStatus === 'successful' ? '交易成功' : order.sourceOrderStatus}</Badge>
                    <span className="order-group-time text-xs text-muted-foreground tabular-nums" data-testid="procurement-order-time" data-order-time={order.orderedAt ?? ''} title={orderTimeLabel ? `订单创建时间：${orderTimeLabel}` : '订单创建时间未记录'}>{orderTimeLabel || '时间未记录'}</span>
                    <Tooltip open={activeLogisticsTooltip === orderCode} onOpenChange={(open) => {
                      if (open) {
                        if (logisticsTooltipSource.current === null) logisticsTooltipSource.current = 'pointer'
                        setActiveLogisticsTooltip(orderCode)
                      } else if (logisticsTooltipSource.current !== 'focus') {
                        logisticsTooltipSource.current = null
                        setActiveLogisticsTooltip((current) => current === orderCode ? null : current)
                      }
                    }}>
                      <TooltipTrigger render={<Button type="button" variant="ghost" size="icon-sm" className="procurement-logistics-trigger" aria-label={`物流信息：${logisticsTooltipLabel}`} data-testid="procurement-logistics-trigger" onFocus={(event) => {
                        if (event.currentTarget.matches(':focus-visible') || logisticsTooltipSource.current !== 'pointer') logisticsTooltipSource.current = 'focus'
                        setActiveLogisticsTooltip(orderCode)
                      }} onBlur={() => {
                        if (logisticsTooltipSource.current === 'focus') {
                          logisticsTooltipSource.current = null
                          setActiveLogisticsTooltip((current) => current === orderCode ? null : current)
                        }
                      }} onPointerEnter={(event) => {
                        if (document.activeElement !== event.currentTarget) logisticsTooltipSource.current = 'pointer'
                        setActiveLogisticsTooltip(orderCode)
                      }} onPointerLeave={() => {
                        if (logisticsTooltipSource.current === 'pointer') {
                          logisticsTooltipSource.current = null
                          setActiveLogisticsTooltip((current) => current === orderCode ? null : current)
                        }
                      }} onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          logisticsTooltipSource.current = null
                          setActiveLogisticsTooltip(null)
                        }
                      }}><IconGlyph name="truck" /></Button>} />
                      <TooltipPopup className="procurement-logistics-tooltip" data-testid="procurement-logistics-tooltip" side="top">{logisticsTooltipLabel}</TooltipPopup>
                    </Tooltip>
                    <span className="order-group-summary text-xs text-muted-foreground" data-testid="procurement-order-group-summary">{orderSummary}</span>
                    <Badge variant="secondary" className="order-group-paid font-semibold" data-testid="procurement-order-group-paid" title={`精确实付：${order.paidTotalAmount}`}>实付 {formatProcurementAmount(order.paidTotalAmount)}</Badge>
                    {order.partialRefundSuspected && <Badge variant="warning" title={`原货品总价 ${formatProcurementAmount(order.goodsTotalAmount)}；保留行合计 ${formatProcurementAmount((Number(order.goodsTotalAmount) - Number(order.suspectedRefundDiffAmount ?? '0')).toFixed(6))}；疑似差额 ${formatProcurementAmount(order.suspectedRefundDiffAmount ?? '0')}；原实付 ${formatProcurementAmount(order.paidTotalAmount)}`}>疑似部分退款</Badge>}
                    <span className="order-group-supplier text-muted-foreground" title={sourceSupplierLabel} data-testid="procurement-order-source-supplier">{sourceSupplierLabel}</span>
                    </div>
                  </div>
                  <div className="order-group-actions text-xs" data-testid="procurement-order-group-actions">
                    {canEdit && order.orderStatus !== 'closed' && eligible.length > 0 && <BulkOrderPurposeSelect orderCode={order.orderCode} lineIds={eligible.map((line) => line.id)} busy={busy} onChange={(lineIds, purpose) => void mark(lineIds, purpose)}/>}
                    {canEdit && order.orderStatus !== 'closed' && recommendationCandidateLines.length > 0 && <Button type="button" size="compact" variant="outline" disabled={busy} onClick={() => void confirmOrderRecommendations(orderCode, lines)}>{confirmingOrderCode === orderCode ? '正在确认推荐…' : '确认本单推荐 SKU'}</Button>}
                  </div>
                </div>
              </TableCell>
            </TableRow>
            {!isOrderCollapsed && lines.map((line) => <TableRow key={line.id} data-testid="procurement-order-line" data-order-status={line.orderStatus} data-state={selected.includes(line.id) ? 'selected' : undefined} data-line-id={line.id} data-order-code={line.orderCode}>
              <TableCell className="sticky left-0 z-10 bg-background"><Checkbox aria-label={`选择订单 ${orderCode} 的行`} checked={selected.includes(line.id)} disabled={!canEdit || busy || line.sourceLineMissing || line.orderStatus === 'closed' || Number(line.receivedGoodQty) > 0 || (!selected.includes(line.id) && selected.length >= maximumBulkSelection)} onCheckedChange={(checked) => setSelected((current) => checked === true ? [...current, line.id] : current.filter((id) => id !== line.id))}/></TableCell>
              <TableCell className="bg-background"><div className="procurement-product-content min-w-0" data-testid="procurement-product-row-content"><div className="flex min-w-0 items-center gap-2"><strong className="block min-w-0 truncate" title={line.productTitle}>{displayProcurementTitle(line.productTitle)}</strong>{line.sourcePlatform === '1688' && /^\d{6,20}$/.test(line.externalProductId) && <a href={`https://detail.1688.com/offer/${line.externalProductId}.html`} target="_blank" rel="noreferrer" className="inline-flex shrink-0 rounded-md border px-2 py-0.5 text-xs text-muted-foreground no-underline hover:bg-muted hover:text-foreground">1688 ↗</a>}</div><div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">{line.externalSpecText && <Badge className="procurement-spec-chip" variant="secondary">{procurementSpecLabel(line.externalSpecText)}</Badge>}<span className="procurement-source-trace tabular-nums" title={`${line.externalSupplierSkuCode ? `货号 ${line.externalSupplierSkuCode} · ` : ''}${line.externalModel ? `型号 ${line.externalModel} · ` : ''}${externalProductLabel(line.sourcePlatform)} ${line.externalProductId} · SKU ${line.externalSkuId}`}>{line.externalSupplierSkuCode ? `货号 ${line.externalSupplierSkuCode} · ` : ''}{line.externalModel ? `型号 ${line.externalModel} · ` : ''}{externalProductLabel(line.sourcePlatform)} {line.externalProductId} · SKU {line.externalSkuId}</span></div></div></TableCell>
              <TableCell className="text-right tabular-nums"><div className="procurement-quantity-content"><span data-testid="procurement-order-line-quantity" title={`精确数量：${line.orderedQty}`}>{formatProcurementQuantity(line.orderedQty)} {line.unitCode || '件'}</span>{sourceQuantityStatus(line) && <small className="procurement-quantity-subline" data-testid="procurement-source-quantity-status">{sourceQuantityStatus(line)}</small>}</div></TableCell>
              <TableCell className={`procurement-amount-cell text-right tabular-nums ${line.sourceLineMissing ? 'opacity-50' : ''}`}><span className="procurement-amt-main block" data-testid="procurement-order-line-amount" title={`精确净额：${line.lineGoodsAmountNet}`}>{formatProcurementAmount(line.lineGoodsAmountNet)}</span><span className="procurement-amt-subline block text-xs leading-5 text-muted-foreground">{line.sourceLineMissing ? '来源已缺失 · 保留历史' : Number(line.lineGoodsAmountRaw) > Number(line.lineGoodsAmountNet) ? `原价 ${formatProcurementAmount(line.lineGoodsAmountRaw)} · 含优惠` : `单价 ${formatProcurementAmount(line.unitPriceRaw)}`}</span></TableCell>
              <TableCell className="procurement-purpose-cell text-right"><div className="procurement-purpose-content">{line.sourceLineMissing ? <Badge variant="secondary">来源缺失 · 只读</Badge> : canEdit ? <PurposeSelect label={`第 ${line.externalLineId} 行用途`} value={line.purpose} disabled={busy || line.orderStatus === 'closed' || Number(line.receivedGoodQty) > 0} onChange={(purpose) => void mark([line.id], purpose)}/> : <Badge variant="secondary">{purposeLabels[line.purpose]}</Badge>}{line.suggestedPurpose && canEdit && !line.sourceLineMissing && line.orderStatus !== 'closed' && <Button type="button" size="compact" className="suggest-btn" disabled={busy} onClick={() => void mark([line.id], line.suggestedPurpose!)}>采纳：{purposeLabels[line.suggestedPurpose]} ✓</Button>}</div></TableCell>
              <TableCell className="procurement-sku-cell whitespace-normal text-center"><SkuAssociation line={line} recommendationStore={recommendationStore} canEdit={canEdit} busy={busy} onOpen={() => void openSku(line)} onConfirm={() => void confirmRecommendation(line)}/></TableCell>
              <TableCell className="procurement-fulfillment-cell text-right"><div className="procurement-fulfillment-content grid justify-items-end gap-1"><PurposeStatus line={line}/><FulfillmentStatusBadge line={line}/>{line.sourceReceiptStatus && <span className="procurement-source-status-subline" data-testid="procurement-source-status">来源收货：{line.sourceReceiptStatus}</span>}{line.sourceReturnStatus && <span className="procurement-source-status-subline" data-testid="procurement-source-status">来源退货：{line.sourceReturnStatus}</span>}</div></TableCell>
            </TableRow>)}
          </Fragment>
        })}</TableBody>
      </Table></div>
      </> : filter === 'received' && !hasActiveFilters ? <Empty data-testid="procurement-received-empty"><EmptyHeader><EmptyTitle>暂无已收货订单</EmptyTitle><EmptyDescription>当前没有符合条件的已收货采购订单。</EmptyDescription></EmptyHeader></Empty> : hasActiveFilters ? <Empty><EmptyHeader><EmptyTitle>筛选无匹配</EmptyTitle><EmptyDescription>当前筛选条件没有可展示的采购行，请调整条件或重置筛选。</EmptyDescription></EmptyHeader><EmptyContent><Button type="button" variant="outline" onClick={() => { const dates=initialDateRange();setKeyword('');setProductAttribute('all');setDateFrom(dates.dateFrom);setDateTo(dates.dateTo);setPage(1) }} size="compact">重置筛选</Button></EmptyContent></Empty> : <Empty><EmptyHeader><EmptyTitle>暂无采购单据</EmptyTitle><EmptyDescription>当前筛选条件下没有采购订单。</EmptyDescription></EmptyHeader>{canEdit && <EmptyContent data-testid="procurement-empty-actions"><Button type="button" onClick={() => void openProcurementDialog()} size="compact">1688订单导入</Button></EmptyContent>}</Empty>}
      {result && <ProcurementPaginationBar result={result} pageSize={pageSize} onPageChange={(nextPage) => setPage(nextPage)} onPageSizeChange={(nextPageSize) => { setPageSize(nextPageSize); setPage(1) }} />}
    </div>}
    <Dialog open={importOpen} disablePointerDismissal onOpenChange={(open, details) => { if (!open && (dialogBusy || !['close-press', 'escape-key'].includes(details.reason))) { details.cancel(); return }; setImportOpen(open); if (!open) { purposeQueueRequestRef.current += 1; setQueueLoading(false); setQueueSelection([]); setQueueQuery(''); setQueuePage(1); setImportFeedback(null) } }}>
      <DialogPopup data-dialog-mode={dialogMode} className="w-[min(1280px,calc(100vw-2rem))] max-sm:w-[calc(100vw-16px)] max-h-[min(86dvh,56rem)] max-w-none rounded-[14px] procurement-dialog-popup" closeProps={{ 'aria-label': '关闭 1688 订单导入与用途清单' }}>
        {dialogMode === 'queue' && <section className="flex min-h-0 flex-1 flex-col" data-testid="procurement-purpose-queue" data-loading={queueLoading} data-saving={busy}>
          <DialogHeader className="flex-row items-start justify-between gap-3 pr-16 max-sm:flex-wrap">
            <div className="min-w-0"><DialogTitle>待判定用途清单</DialogTitle><DialogDescription>共 {queueResult?.counts?.unclassifiedOrders ?? 0} 笔 1688 订单 · {queueResult?.counts?.unclassified ?? 0} 行待判定（完成用途判定后自动转入采购单据主列表）</DialogDescription></div>
            {canEdit && queueHasRows && <Button type="button" size="compact" variant="outline" className="shrink-0" disabled={busy} onClick={() => { setImportSession((current) => current + 1); setDialogMode('import'); setImportFeedback(null) }}>导入1688</Button>}
          </DialogHeader>
          <DialogPanel className="min-h-0 flex-1 overflow-auto" data-testid="procurement-purpose-queue-panel">
            {importFeedback && <Alert role="status" variant={importFeedback.failedCount > 0 ? 'warning' : 'success'} className="mb-3" data-testid="procurement-import-result-notice"><AlertDescription>{importFeedback.failedCount > 0
              ? `入库完成：新增 ${importFeedback.createdCount} 行、更新 ${importFeedback.updatedCount} 行、跳过 ${importFeedback.skippedCount} 行，另有 ${importFeedback.failedCount} 行校验失败已隔离（未入库）。`
              : `入库完成：新增 ${importFeedback.createdCount} 行、更新 ${importFeedback.updatedCount} 行、重复跳过 ${importFeedback.skippedCount} 行。`}{(importFeedback.skippedClosedCount ?? 0) > 0 && <span className="mt-1 block">另有 {importFeedback.skippedClosedCount} 笔交易关闭订单已跳过，未入库。</span>}{importFeedback.supplierSummary?.supplierLinkAvailable && <span className="mt-1 block">已关联 {importFeedback.supplierSummary.matchedSupplierCount} 家供应商；新建 {importFeedback.supplierSummary.createdSuppliers.length} 家；未关联 {importFeedback.supplierSummary.unlinkedSupplierNames.length} 家。</span>}{importFeedback.missingExternalLineDetailCount > 0 && <span className="mt-1 block font-medium" data-testid="procurement-import-missing-line-detail-result-notice">{missingExternalLineDetailNotice(importFeedback.missingExternalLineDetailCount)}</span>}</AlertDescription></Alert>}
            <Input className="mb-3 w-full" aria-label="筛选待判定用途" placeholder="搜索订单号、商品或供应商" value={queueQuery} onChange={(event) => { setQueueQuery(event.target.value); setQueuePage(1); void loadPurposeQueue(event.target.value, 1) }} size="compact"/>
            {queueLoading ? <LoadingStatus>正在读取待判定用途清单…</LoadingStatus> : queueResult?.lines.length ? <div id="procurement-purpose-queue-frame" className="table-frame procurement-purpose-queue-frame" data-testid="procurement-purpose-queue-frame"><Table className="procurement-purpose-queue-table ozon-pages-table min-w-[1040px] table-fixed" data-testid="procurement-purpose-queue-table">
              <colgroup><col className="procurement-queue-col-check"/><col className="procurement-queue-col-product"/><col className="procurement-queue-col-quantity"/><col className="procurement-queue-col-amount"/><col className="procurement-queue-col-purpose"/></colgroup>
              <TableHeader className="procurement-purpose-queue-header sticky top-0 z-30"><TableRow><TableHead className="sticky left-0 z-40 bg-background">{canEdit && <Checkbox aria-label="选择当前待判定页（最多 100 行）" checked={(queueResult?.lines.length ?? 0) > 0 && queueResult!.lines.every((line) => queueSelection.includes(line.id))} indeterminate={queueResult!.lines.some((line) => queueSelection.includes(line.id)) && !queueResult!.lines.every((line) => queueSelection.includes(line.id))} disabled={busy || (queueResult?.lines.length ?? 0) > maximumBulkSelection} onCheckedChange={(checked) => setQueueSelection(checked === true ? (queueResult?.lines ?? []).slice(0, maximumBulkSelection).map((line) => line.id) : [])}/>}</TableHead><TableHead>商品与规格 / 来源留档</TableHead><TableHead className="num">数量</TableHead><TableHead className="num">单价 / 净额</TableHead><TableHead className="text-right">用途判定</TableHead></TableRow></TableHeader>
              <TableBody>{purposeQueueGroups.map(([orderCode, lines]) => {
                const first = lines[0]!
                const selectedOrderLines = lines.filter((line) => queueSelection.includes(line.id)).length
                return <Fragment key={orderCode}>
                  <TableRow className="procurement-purpose-order-header" data-testid="procurement-purpose-queue-order" data-order-status={first.orderStatus} data-order-code={orderCode} data-state={selectedOrderLines === lines.length ? 'selected' : undefined}>
                    <TableCell className="sticky left-0 z-20">{canEdit && <Checkbox aria-label={`选择订单 ${orderCode} 的待判定行`} checked={lines.length > 0 && selectedOrderLines === lines.length} indeterminate={selectedOrderLines > 0 && selectedOrderLines < lines.length} disabled={busy || queueSelection.length + lines.length - selectedOrderLines > maximumBulkSelection} onCheckedChange={(checked) => setQueueSelection((current) => checked === true ? [...new Set([...current, ...lines.slice(0, maximumBulkSelection).map((line) => line.id)])].slice(0, maximumBulkSelection) : current.filter((id) => !lines.some((line) => line.id === id)))}/>}</TableCell>
                    <TableCell colSpan={4} className="procurement-purpose-order-cell"><div className="procurement-purpose-order-content"><div className="procurement-purpose-order-info"><strong className="procurement-purpose-order-code">{orderCode}</strong><span className="procurement-purpose-order-source">{first.sourcePlatform}单号 {first.externalOrderId}</span><span className="procurement-purpose-order-supplier" title={first.supplierName}>{first.supplierName}</span><Badge variant="info">{first.orderStatus === 'closed' ? '已关闭' : first.sourceOrderStatus}</Badge><Badge variant="secondary" className="tabular-nums">实付 {formatProcurementAmount(first.paidTotalAmount)}</Badge><span className="procurement-purpose-order-count">{lines.length} 条待判定</span></div>{canEdit && <div className="procurement-purpose-order-actions">{(['cross_border_stock','gift','consumable','personal_use'] as Purpose[]).map((purpose) => <Button key={purpose} type="button" size="compact" variant="outline" disabled={busy} onClick={() => void mark(lines.slice(0, maximumBulkSelection).map((line) => line.id), purpose)}>整单{purposeLabels[purpose]}</Button>)}</div>}</div></TableCell>
                  </TableRow>
                  {lines.map((line) => <TableRow key={line.id} className="procurement-purpose-queue-line" data-testid="procurement-purpose-queue-line" data-order-status={line.orderStatus} data-state={queueSelection.includes(line.id) ? 'selected' : undefined} data-order-code={line.orderCode} data-line-id={line.id}>
                    <TableCell className="sticky left-0 z-10">{canEdit && <Checkbox aria-label={`选择 ${line.productTitle}`} checked={queueSelection.includes(line.id)} disabled={busy || (!queueSelection.includes(line.id) && queueSelection.length >= maximumBulkSelection)} onCheckedChange={(checked) => setQueueSelection((current) => checked === true ? [...new Set([...current, line.id])].slice(-maximumBulkSelection) : current.filter((id) => id !== line.id))}/>}</TableCell>
                    <TableCell className="procurement-purpose-product-cell whitespace-normal"><div className="procurement-purpose-product-content"><strong className="block truncate" title={line.productTitle}>{line.productTitle}</strong><span className="procurement-purpose-product-source">{line.externalSpecText ? procurementSpecLabel(line.externalSpecText) : '未记录规格'} · {externalProductLabel(line.sourcePlatform)} {line.externalProductId} · SKU {line.externalSkuId}</span></div></TableCell>
                    <TableCell className="text-right tabular-nums" data-testid="queue-quantity">{formatProcurementQuantity(line.orderedQty)} {line.unitCode || '件'}</TableCell>
                    <TableCell className="procurement-purpose-amount-cell text-right tabular-nums" data-testid="queue-amount"><strong>{formatProcurementAmount(line.lineGoodsAmountNet)}</strong><small className="procurement-purpose-amount-subline">单价 {formatProcurementAmount(line.unitPriceRaw)}</small></TableCell>
                    <TableCell className="procurement-purpose-queue-purpose-cell text-right whitespace-normal"><div className="procurement-queue-purpose">{line.suggestedPurpose && canEdit && <Button type="button" size="compact" variant="outline" className="suggest-btn" disabled={busy} onClick={() => void mark([line.id], line.suggestedPurpose!)}>采纳：{purposeLabels[line.suggestedPurpose]}</Button>}{canEdit ? <PurposeSelect label={`第 ${line.externalLineId} 行用途`} value={line.purpose} disabled={busy} excludeUnclassified onChange={(purpose) => void mark([line.id], purpose)}/> : <Badge variant="warning">待判定</Badge>}</div></TableCell>
                  </TableRow>)}
                </Fragment>
              })}</TableBody>
            </Table><div className="procurement-purpose-queue-table-footer"><span>按明细行统计 · 每次批量判定最多 100 行</span><span>共 {queueResult?.pagination?.totalCount ?? 0} 行</span></div><TableScrollbar rootSelector="#procurement-purpose-queue-frame" label="待判定用途队列表横向滚动"/></div> : <Empty><EmptyHeader><EmptyTitle>{(queueResult?.counts?.unclassified ?? 0) > 0 ? '没有匹配的待判定用途订单' : '当前没有可展示的待判定用途订单'}</EmptyTitle><EmptyDescription>{(queueResult?.counts?.unclassified ?? 0) > 0 ? '请调整订单号、商品或供应商关键词。' : '已关闭订单的待判定行会从队列隐藏，相关记录仍保留在存储中用于历史审计。'}</EmptyDescription></EmptyHeader><EmptyContent>{canEdit && <Button type="button" onClick={() => { setImportSession((current) => current + 1); setDialogMode('import'); setImportFeedback(null) }} size="compact">导入1688</Button>}<Button type="button" variant="outline" onClick={closeProcurementDialog} size="compact">返回主列表</Button></EmptyContent></Empty>}
          </DialogPanel>
          {queueHasRows && <DialogFooter className="flex-wrap" data-testid="procurement-purpose-queue-footer">
            <span className="mr-auto text-xs text-muted-foreground">已选 {queueSelection.length} 行（跨 {new Set((queueResult?.lines ?? []).filter((line) => queueSelection.includes(line.id)).map((line) => line.orderCode)).size} 单 · 每次最多 100 行）</span>
            {canEdit && (['cross_border_stock','gift','consumable','personal_use'] as Purpose[]).map((purpose) => <Button key={purpose} type="button" size="compact" disabled={busy || queueSelection.length === 0} onClick={() => void mark(queueSelection, purpose)}>批量标{purposeLabels[purpose]}</Button>)}
            {canEdit && Object.keys(queueSelectedSuggestionGroups).length > 0 && <Button type="button" size="compact" variant="outline" disabled={busy} onClick={async () => { for (const [purpose, ids] of Object.entries(queueSelectedSuggestionGroups) as Array<[Purpose, string[]]>) await mark(ids, purpose) }}>采纳所选建议</Button>}
            <span className="text-xs text-muted-foreground">共 {queueResult?.pagination?.totalCount ?? 0} 行 · 第 {queueResult?.pagination?.page ?? 1} / {Math.max(1, queueResult?.pagination?.totalPages ?? 1)} 页</span>
            <Button type="button" size="compact" variant="outline" disabled={busy || (queueResult?.pagination?.page ?? 1) <= 1} onClick={() => { const next = Math.max(1, queuePage - 1); setQueuePage(next); void loadPurposeQueue(queueQuery, next) }}>上一页</Button>
            <Button type="button" size="compact" variant="outline" disabled={busy || queuePage >= (queueResult?.pagination?.totalPages ?? 1)} onClick={() => { const next = queuePage + 1; setQueuePage(next); void loadPurposeQueue(queueQuery, next) }}>下一页</Button>
            <Button type="button" size="compact" variant="outline" onClick={closeProcurementDialog}>关闭</Button>
          </DialogFooter>}
        </section>}
        {dialogMode === 'import' && <Suspense fallback={<LoadingStatus>正在加载采购导入工作台…</LoadingStatus>}><ProcurementImportFeature key={importSession} organizationId={organizationId} canCreateSupplier={canCreateCatalog} showQueueReturn={dialogHasQueueContext} onReturnToQueue={() => setDialogMode('queue')} onBusyChange={setDialogBusy} onImportCommitted={async (stats) => { setImportFeedback(stats); await load(); if (isDesktopRuntime()) return; setQueuePage(1); setQueueQuery(''); await loadPurposeQueue('', 1); setDialogHasQueueContext(true); setDialogMode('queue') }} onClose={closeProcurementDialog}/></Suspense>}
      </DialogPopup>
    </Dialog>
    <ProcurementSkuLinkModal
      open={Boolean(skuLine) && !quickCreateOpen}
      organizationId={organizationId}
      line={skuLine}
      initialCandidates={skuCandidates}
      initialLevel={skuCandidateLevel}
      initialLoading={skuCandidatesLoading}
      canEdit={canEdit}
      canCreateCatalog={canCreateCatalog}
      busy={busy}
      remember={remember}
      hasNextPendingLine={Boolean(nextPendingSkuLine)}
      onRememberChange={setRemember}
      onClose={() => setSkuLine(null)}
      onQuickCreate={() => { if (skuLine) beginQuickCreate(skuLine) }}
      onConfirm={(candidate, advanceToNext) => {
        if (!skuLine) return
        void confirmLinks([{ line: skuLine, skuId: candidate.skuId, method: candidate.method }], {
          nextLineAfterConfirm: advanceToNext ? nextPendingSkuLine : null,
        })
      }}
      onError={setError}
    />
    <Dialog open={quickCreateOpen} onOpenChange={setQuickCreateOpen}>
      <DialogPopup className="w-[min(680px,calc(100vw-2rem))] max-h-[min(90dvh,56rem)] max-w-none rounded-xl procurement-dialog-popup" closeProps={{ 'aria-label': '关闭快捷建档' }}>
        <DialogHeader>
          <DialogTitle>快捷建档商品/SKU</DialogTitle>
          <DialogDescription className="procurement-dialog-description">创建后商品状态为“待补资料”；单价与来源链接仅作为采购快照，不写入供应商报价。</DialogDescription>
        </DialogHeader>
        <DialogPanel className="procurement-dialog-panel" data-testid="procurement-quick-create">
          <div className="grid gap-4">
            <label className="quick-create-name" htmlFor="procurement-quick-name"><span>商品中文名称 <strong aria-hidden="true">*</strong></span><Input id="procurement-quick-name" required maxLength={200} aria-invalid={Boolean(quickCreateError && !quickName.trim())} aria-describedby={quickCreateError && !quickName.trim() ? 'procurement-quick-name-error' : undefined} value={quickName} onChange={(event) => { setQuickName(event.target.value); setQuickCreateError('') }} size="compact" /></label>
            <div className="quick-create-grid">
              <label htmlFor="procurement-quick-unit"><span>SKU 单位</span><Input id="procurement-quick-unit" maxLength={32} value={quickUnitCode} onChange={(event) => setQuickUnitCode(event.target.value)} size="compact" /></label>
              <label htmlFor="procurement-quick-spec"><span>外部规格快照</span><Input id="procurement-quick-spec" maxLength={300} value={quickSpecText} onChange={(event) => setQuickSpecText(event.target.value)} size="compact" /></label>
            </div>
            <section className="quick-create-code-preview" aria-label="编码预览">
              <div><strong>编码预览</strong><Badge variant="warning">待补资料</Badge></div>
              <span className="tabular-nums">{productCodePreview}</span>
            </section>
            {skuLine && <section className="quick-create-snapshot"><strong>来源价格仅作采购快照</strong><span>{externalProductLabel(skuLine.sourcePlatform)} {skuLine.externalProductId} · 下单 {formatProcurementAmount(skuLine.unitPriceRaw)}</span><span>不会修改供应商报价。</span></section>}
            {quickCreateError && <div className="alert-error-summary" id="procurement-quick-name-error" role="alert" tabIndex={-1}>{quickCreateError}</div>}
          </div>
        </DialogPanel>
        <DialogFooter className="procurement-dialog-footer">
          <Button type="button" variant="outline" onClick={() => setQuickCreateOpen(false)} size="compact">取消</Button>
          <Button type="button" disabled={!canCreateCatalog || !canEdit || busy || !skuLine} onClick={() => void submitQuickCreate()} size="compact">{busy ? '正在创建…' : '创建并关联'}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
    <Dialog open={memoryOpen} onOpenChange={setMemoryOpen}>
      <DialogPopup className="w-[min(1040px,calc(100vw-2rem))] max-h-[min(90dvh,56rem)] max-w-none rounded-xl procurement-dialog-popup" closeProps={{ 'aria-label': '关闭映射记忆管理' }}>
        <DialogHeader>
          <DialogTitle>映射记忆管理</DialogTitle>
          <DialogDescription className="procurement-dialog-description">停用仅影响后续推荐；既有关联与采购快照保留。</DialogDescription>
        </DialogHeader>
        <DialogPanel className="procurement-dialog-panel" data-testid="procurement-memory-manager">
          <div className="memory-search-row"><Input aria-label="搜索映射记忆" placeholder="搜索供应商、ID 或 SKU" value={memoryQuery} onChange={(event) => setMemoryQuery(event.target.value)} size="compact" /><Button type="button" variant="outline" onClick={() => void loadMemories().catch((cause) => setError(cause instanceof Error ? cause.message : '映射记忆读取失败。'))} size="compact">搜索</Button></div>
          <div className="table-frame memory-table-frame" data-testid="procurement-memory-table-frame" ref={memoryTableFrameRef}>
            <div className="memory-table-scroll"><Table className="memory-table" data-testid="procurement-memory-table">
              <colgroup><col className="memory-col-supplier" /><col className="memory-col-source" /><col className="memory-col-sku" /><col className="memory-col-hits" /><col className="memory-col-status" /><col className="memory-col-actions" /></colgroup>
              <TableHeader><TableRow><TableHead>供应商</TableHead><TableHead>平台商品 / SKU ID</TableHead><TableHead>内部 SKU</TableHead><TableHead className="text-right">命中次数</TableHead><TableHead>状态</TableHead><TableHead>操作</TableHead></TableRow></TableHeader>
              <TableBody>{memories.map((memory) => <TableRow key={memory.id}>
                <TableCell className="whitespace-normal">{memory.supplier_name_normalized}</TableCell>
                <TableCell className="memory-identity-cell"><span>{externalProductLabel(memory.source_platform)} {memory.external_product_id}</span><span>SKU ID {memory.external_sku_id}</span></TableCell>
                <TableCell className="memory-identity-cell"><strong>{memory.sku_code}</strong><span>{memory.name_zh}</span></TableCell>
                <TableCell className="text-right tabular-nums">{memory.hit_count}</TableCell>
                <TableCell>{memory.status === 'active' ? <Badge variant="success">生效中</Badge> : <Badge variant="secondary">已停用</Badge>}</TableCell>
                <TableCell><Button type="button" size="compact" variant="outline" disabled={!canEdit || memory.status !== 'active'} onClick={() => void deactivateMemory(memory.id)}>停用</Button></TableCell>
              </TableRow>)}</TableBody>
            </Table></div><TableScrollbar rootRef={memoryTableFrameRef} label="映射记忆管理表横向滚动" />
          </div>
        </DialogPanel>
        <DialogFooter className="procurement-dialog-footer" data-testid="procurement-memory-footer">
          <p className="procurement-dialog-footer-hint">停用需要 purchase.edit 权限并保留组织审计记录。</p>
          <Button type="button" onClick={() => setMemoryOpen(false)} size="compact">完成</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  </section>
}

/** 分页栏嵌入主列表表格框底部：左侧每页行数与订单总数，中间 COSS 页码，右侧同步时间与当前页订单区间。 */
function ProcurementPaginationBar({ result, pageSize, onPageChange, onPageSizeChange }: { result: Result; pageSize: number; onPageChange: (page: number) => void; onPageSizeChange: (size: number) => void }) {
  const currentPage = result.pagination.page
  const pageCount = Math.max(1, result.pagination.totalPages)
  const paginationItems = procurementPaginationItems(currentPage, pageCount)
  const orderSummary = result.orderSummary
  const pageSizeItems = PROCUREMENT_PAGE_SIZE_OPTIONS.map((value) => ({ value: String(value), label: `${value} 行` }))
  return <PaginationBar aria-label="采购单据分页" className="procurement-pagination-bar" data-testid="procurement-pagination-bar">
    <div className="procurement-pagination-start">
      <span className="procurement-page-size">
        <span>每页</span>
        <Select items={pageSizeItems} value={String(pageSize)} onValueChange={(value) => {
          const nextPageSize = Number(value)
          if ((PROCUREMENT_PAGE_SIZE_OPTIONS as readonly number[]).includes(nextPageSize)) onPageSizeChange(nextPageSize)
        }}>
          <SelectTrigger aria-label="每页行数" size="compact" className="procurement-page-size-select"><SelectValue /></SelectTrigger>
          <SelectContent>{pageSizeItems.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
        </Select>
      </span>
      <span className="procurement-total-count" data-testid="procurement-pagination-total">共 {orderSummary.totalOrders} 笔订单</span>
    </div>
    <Pagination className="procurement-pagination-controls" aria-label="采购单据分页">
      <PaginationContent>
        <PaginationItem>
          <PaginationPrevious href="#procurement-orders" size="compact" aria-label="上一页" aria-disabled={currentPage <= 1} tabIndex={currentPage <= 1 ? -1 : undefined} className={`procurement-pagination-arrow [&>span]:sr-only [&>svg]:m-0 ${currentPage <= 1 ? 'pointer-events-none opacity-50' : ''}`} onClick={(event) => { event.preventDefault(); if (currentPage > 1) onPageChange(currentPage - 1) }} />
        </PaginationItem>
        {paginationItems.map((item, index) => typeof item === 'number'
          ? <PaginationItem key={item}><PaginationLink href="#procurement-orders" size="compact" isActive={item === currentPage} aria-label={`第 ${item} 页`} aria-current={item === currentPage ? 'page' : undefined} aria-disabled={orderSummary.totalOrders === 0} tabIndex={orderSummary.totalOrders === 0 ? -1 : undefined} className={`procurement-pagination-page-link ${orderSummary.totalOrders === 0 ? 'pointer-events-none opacity-50' : ''}`} onClick={(event) => { event.preventDefault(); if (orderSummary.totalOrders > 0 && item !== currentPage) onPageChange(item) }}>{item}</PaginationLink></PaginationItem>
          : <PaginationItem key={`${item}-${index}`}><PaginationEllipsis /></PaginationItem>)}
        <PaginationItem>
          <PaginationNext href="#procurement-orders" size="compact" aria-label="下一页" aria-disabled={currentPage >= pageCount} tabIndex={currentPage >= pageCount ? -1 : undefined} className={`procurement-pagination-arrow [&>span]:sr-only [&>svg]:m-0 ${currentPage >= pageCount ? 'pointer-events-none opacity-50' : ''}`} onClick={(event) => { event.preventDefault(); if (currentPage < pageCount) onPageChange(currentPage + 1) }} />
        </PaginationItem>
      </PaginationContent>
    </Pagination>
    <div className="procurement-pagination-end">
      <p className="procurement-pagination-meta" data-testid="procurement-pagination-sync">{procurementSyncMetaText(orderSummary.latestImportAt)}</p>
      <span className="procurement-pagination-range" data-testid="procurement-pagination-range">{procurementOrderRangeText(orderSummary)}</span>
    </div>
  </PaginationBar>
}

function externalProductLabel(platform: string) { return platform === '1688' ? '1688 商品 ID' : platform === 'pdd' ? '拼多多商品 ID' : platform ? `${platform}商品 ID` : '外部商品 ID' }

/** 规格徽标与待判定队列统一带字段前缀，便于与来源编号区分；空规格保持显式占位。 */
function procurementSpecLabel(specText: string) { return `规格型号: ${specText}` }

function displayProcurementTitle(value: string) {
  return value.replace(/\s*(?:规格型号|规格|颜色|尺码)[:：].*$/u, '').trim() || value
}

function PurposeStatus({ line }: { line: Line }) {
  if (line.purpose === 'unclassified') return <Badge variant="warning">待确认用途</Badge>
  if (line.purpose === 'gift') return <Badge variant="warning">赠品 · 营销费用</Badge>
  if (line.purpose === 'consumable') return <Badge variant="purple">耗材 · 运营费用</Badge>
  if (line.purpose === 'personal_use') return <Badge variant="secondary">自用归档</Badge>
  return <Badge variant="info">跨境备货</Badge>
}

/** 仅当来源快照字段明确时显示来源实收或退货数量，未知状态不从内部账本推断。 */
function sourceQuantityStatus(line: Line) {
  const unit = line.unitCode || '件'
  const details: string[] = []
  if (line.sourceIsReceived === false) details.push('来源未收货')
  if (line.sourceIsReceived === true) details.push(line.actualReceivedQty === null
    ? '来源已收货，数量未知'
    : `来源实收 ${formatProcurementQuantity(line.actualReceivedQty)} ${unit}`)
  if (line.sourceIsReturned === true) details.push(line.sourceReturnedQty === null
    ? '来源退货数量未知'
    : `来源退货 ${formatProcurementQuantity(line.sourceReturnedQty)} ${unit}`)
  if (line.sourceIsReturned === false) details.push('来源未退货')
  return details.join(' · ')
}

function procurementReturnBadgeForLine(line: Line) {
  return procurementReturnBadge({ orderStatus: line.orderStatus, orderClosedBySource: line.orderClosedBySource, sourceIsReturned: line.sourceIsReturned, fullyReturned: line.fullyReturned })
}

function FulfillmentStatusBadge({ line }: { line: Line }) {
  if (line.lifecycleStatus === 'closed') return <Badge variant="secondary">已关闭</Badge>
  if (line.lifecycleStatus === 'successful') return <Badge variant="success">交易成功</Badge>
  if (line.lifecycleStatus === 'received') {
    if (line.purpose !== 'cross_border_stock') return <Badge variant="success">已收货</Badge>
    const received = Number(line.receivedGoodQty) || 0
    const ordered = Number(line.orderedQty)
    if (Number.isFinite(ordered) && ordered > 0 && received >= ordered) return <><Badge variant="success">已收货</Badge><small className="procurement-source-quantity-subline">实收 {formatProcurementQuantity(line.receivedGoodQty)}</small></>
    if (received > 0 && Number.isFinite(ordered)) return <><Badge variant="warning">部分收货</Badge><small className="procurement-source-quantity-subline">实收 {formatProcurementQuantity(line.receivedGoodQty)}/{formatProcurementQuantity(line.orderedQty)}</small></>
    return <><Badge variant="success">已收货</Badge><small className="procurement-source-quantity-subline">待录实收</small></>
  }
  const returnBadge = procurementReturnBadgeForLine(line)
  if (returnBadge) return <Badge variant={returnBadge.variant} data-testid={returnBadge.testId}>{returnBadge.label}</Badge>
  if (line.fulfillmentStatus === 'awaiting_receipt') return <Badge variant="outline">待收货 / 在途 · {formatProcurementQuantity(line.orderedQty)}</Badge>
  if (line.fulfillmentStatus === 'partially_received') return <Badge variant="outline">部分收货</Badge>
  if (line.fulfillmentStatus === 'received') return <Badge variant="success">已收货</Badge>
  return null
}

/** 内部 SKU 关联单元格：匹配态默认只显示紧凑入口，详情仅作只读预览，操作仍进入既有关联弹窗。 */
function SkuAssociation({ line, recommendationStore, canEdit, busy, onOpen, onConfirm }: { line: Line; recommendationStore: SkuRecommendationStore; canEdit: boolean; busy: boolean; onOpen: () => void; onConfirm: () => void }) {
  const needsRecommendation = line.orderStatus !== 'closed' && line.purpose === 'cross_border_stock' && !line.skuId
  const subscribeRecommendation = useCallback(
    (listener: () => void) => (needsRecommendation ? recommendationStore.subscribe(line.id, listener) : () => {}),
    [line.id, needsRecommendation, recommendationStore],
  )
  const recommendation = useSyncExternalStore(
    subscribeRecommendation,
    () => (needsRecommendation ? recommendationStore.get(line.id) : undefined),
  )
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewPosition, setPreviewPosition] = useState<{ top: number; left: number; maxHeight: number } | null>(null)
  const previewTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const previewTrigger = useRef<HTMLButtonElement | null>(null)
  const previewPopover = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!previewOpen) return
    const closePreview = () => setPreviewOpen(false)
    window.addEventListener('scroll', closePreview, true)
    window.addEventListener('resize', closePreview)
    return () => {
      window.removeEventListener('scroll', closePreview, true)
      window.removeEventListener('resize', closePreview)
    }
  }, [previewOpen])
  useLayoutEffect(() => {
    const trigger = previewTrigger.current
    const popover = previewPopover.current
    if (!previewOpen || !trigger || !popover) return
    const triggerRect = trigger.getBoundingClientRect()
    const tableRect = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-scroll"]')?.getBoundingClientRect()
    const footerTop = document.querySelector<HTMLElement>('[data-testid="procurement-pagination-bar"]')?.getBoundingClientRect().top ?? window.innerHeight
    const topBoundary = Math.max(8, tableRect?.top ?? 8)
    const bottomBoundary = Math.min(window.innerHeight - 8, tableRect?.bottom ?? window.innerHeight - 8, footerTop - 8)
    const gap = 6
    const height = popover.getBoundingClientRect().height
    const below = bottomBoundary - triggerRect.bottom - gap
    const above = triggerRect.top - topBoundary - gap
    let top: number
    let maxHeight: number
    if (below >= height) {
      top = triggerRect.bottom + gap
      maxHeight = height
    } else if (above >= height) {
      top = triggerRect.top - gap - height
      maxHeight = height
    } else if (below >= above) {
      maxHeight = Math.max(0, below)
      top = triggerRect.bottom + gap
    } else {
      maxHeight = Math.max(0, above)
      top = Math.max(topBoundary, triggerRect.top - gap - maxHeight)
    }
    const width = popover.getBoundingClientRect().width
    const center = triggerRect.left + triggerRect.width / 2
    const left = Math.max(8 + width / 2, Math.min(window.innerWidth - 8 - width / 2, center))
    setPreviewPosition((current) => current && Math.abs(current.top - top) < 1 && Math.abs(current.left - left) < 1 && Math.abs(current.maxHeight - maxHeight) < 1 ? current : { top, left, maxHeight })
  }, [previewOpen, previewPosition])
  const showPreview = () => {
    if (previewTimer.current) clearTimeout(previewTimer.current)
    previewTimer.current = setTimeout(() => {
      const rect = previewTrigger.current?.getBoundingClientRect()
      if (rect) {
        const tooltipWidth = Math.min(320, window.innerWidth - 16)
        const center = rect.left + rect.width / 2
        setPreviewPosition({ top: rect.bottom + 6, left: Math.max(8 + tooltipWidth / 2, Math.min(window.innerWidth - 8 - tooltipWidth / 2, center)), maxHeight: window.innerHeight - rect.bottom - 14 })
      }
      setPreviewOpen(true)
    }, 300)
  }
  const hidePreview = () => {
    if (previewTimer.current) clearTimeout(previewTimer.current)
    previewTimer.current = setTimeout(() => setPreviewOpen(false), 150)
  }
  if (line.orderStatus === 'closed') return <Badge variant="secondary">已关闭 · 只读</Badge>
  if (line.purpose === 'unclassified') return <Badge variant="secondary">请先判定用途</Badge>
  if (line.purpose !== 'cross_border_stock') return <Badge variant="neutral" className="procurement-unneeded-badge">无需关联</Badge>
  if (line.skuId) {
    const locked = Number(line.receivedGoodQty) > 0
    return <div className="sku-link-cell" data-tier="linked">
      <div className="sku-match-preview" data-open={previewOpen} onPointerEnter={showPreview} onPointerLeave={hidePreview}>
        <Badge variant="success" render={<button ref={previewTrigger} type="button" aria-label="已匹配，重新关联内部 SKU" disabled={busy || !canEdit || locked} onFocus={showPreview} onBlur={hidePreview} onKeyDown={(event) => { if (event.key === 'Escape') { if (previewTimer.current) clearTimeout(previewTimer.current); setPreviewOpen(false); event.currentTarget.blur() } }} onClick={() => { if (previewTimer.current) clearTimeout(previewTimer.current); setPreviewOpen(false); onOpen() }} />}>已匹配</Badge>
      </div>
      {previewOpen && previewPosition && createPortal(<div ref={previewPopover} className="sku-match-popover" role="tooltip" style={{ top: previewPosition.top, left: previewPosition.left, maxHeight: previewPosition.maxHeight }} onPointerEnter={showPreview} onPointerLeave={hidePreview}>
        {line.linkedProductName && <strong aria-label={line.linkedProductName}>{line.linkedProductName}</strong>}
        <span>SKU：{line.skuCode ?? line.skuId}</span>
      </div>, document.body)}
    </div>
  }
  const candidate = recommendation?.level === 1 ? recommendation.candidates[0] : undefined
  const hasSimilarCandidates = (recommendation?.level === 2 || recommendation?.level === 3) && recommendation.candidates.length > 0
  const tier = candidate ? 'l1' : hasSimilarCandidates ? 'l2' : 'unlinked'
  if (!candidate) return <div className="sku-link-cell" data-tier={tier}>
    <div className="sku-link-tier">
      <Badge variant="warning" render={<button type="button" disabled={busy || !canEdit} onClick={onOpen} />}>待选</Badge>
    </div>
  </div>
  return <div className="sku-link-cell" data-tier={tier}>
    <div className="sku-link-tier">
      <Badge variant="info">推荐：{candidate.skuCode}</Badge>
      <span className="sku-link-detail">{candidate.score}% · {candidate.profileIncomplete ? '待补资料' : candidate.productName}</span>
    </div>
    {canEdit && <div className="sku-link-actions">
      <Button type="button" size="compact" variant="outline" disabled={busy} onClick={onConfirm}>确认</Button>
      <Button type="button" size="compact" variant="outline" disabled={busy} onClick={onOpen}>查看候选</Button>
    </div>}
  </div>
}

function FilterSelect({ label, value, options, onChange, placeholder, className, size = 'compact' }: { label: string; value: string; options: Array<string | {value:string;label:string}>; onChange: (value: string) => void; placeholder: string; className?: string; size?: 'default' | 'lg' | 'sm' | 'compact' }) {
  const optionValues = options.map((item) => typeof item === 'string' ? { value: item, label: item } : item)
  const values = optionValues.some((item) => item.label === placeholder) ? optionValues : [{ value: '', label: placeholder }, ...optionValues]
  return <Select items={values} value={values.find((item) => item.value === value) ?? null} itemToStringValue={(item) => item?.label ?? ''} onValueChange={(item) => onChange(item?.value ?? '')}>
    <SelectTrigger aria-label={label} size={size} className={className ?? 'w-full sm:w-44'}><SelectValue placeholder={placeholder}/></SelectTrigger><SelectContent>{values.map((item) => <SelectItem key={item.value} value={item}>{item.label}</SelectItem>)}</SelectContent>
  </Select>
}

function PurposeSelect({ label, value, disabled, excludeUnclassified = false, onChange }: { label: string; value: Purpose; disabled: boolean; excludeUnclassified?: boolean; onChange: (purpose: Purpose) => void }) {
  const options = (Object.keys(purposeLabels) as Purpose[]).filter((purpose) => !excludeUnclassified || purpose !== 'unclassified').map((purpose) => ({ value: purpose, label: purposeLabels[purpose] }))
  return <Select items={options} value={options.find((option) => option.value === value) ?? null} itemToStringValue={(option) => option?.label ?? ''} onValueChange={(option) => { if (option) onChange(option.value) }} disabled={disabled}>
    <SelectTrigger aria-label={label} size="compact" className="procurement-purpose-select w-[88px] min-w-0"><SelectValue placeholder={purposeLabels.unclassified}/></SelectTrigger><SelectContent>{options.map((option) => <SelectItem key={option.value} value={option}>{option.label}</SelectItem>)}</SelectContent>
  </Select>
}

function BulkOrderPurposeSelect({ orderCode, lineIds, busy, onChange }: { orderCode: string; lineIds: string[]; busy: boolean; onChange: (lineIds: string[], purpose: 'cross_border_stock' | 'personal_use') => void }) {
  const [value, setValue] = useState('')
  const items = Object.fromEntries(bulkPurposeOptions.map((option) => [option.value, option.label]))
  return <Select items={items} value={value} disabled={busy} onValueChange={(purpose) => {
    if (purpose === 'cross_border_stock' || purpose === 'personal_use') {
      setValue(purpose)
      onChange(lineIds, purpose)
    }
  }}>
    <SelectTrigger size="compact" disabled={busy} className="procurement-order-purpose-trigger" aria-label={`整单用途：${orderCode}`} data-testid="procurement-order-purpose-trigger"><SelectValue placeholder="批量用途"/></SelectTrigger>
    <SelectContent>{bulkPurposeOptions.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
  </Select>
}
