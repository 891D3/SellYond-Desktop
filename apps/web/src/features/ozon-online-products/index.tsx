import { useCallback, useEffect, useId, useRef, useState, type PointerEvent, type RefObject } from 'react'
import { ChevronLeftIcon, ChevronRightIcon, CopyIcon, TriangleAlertIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Drawer, DrawerDescription, DrawerFooter, DrawerHeader, DrawerPanel, DrawerPopup, DrawerTitle } from '@/components/ui/drawer'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { LoadingStatus } from '@/components/ui/loading-status'
import { Pagination, PaginationContent, PaginationEllipsis, PaginationItem, PaginationLink, PaginationNext, PaginationPrevious } from '@/components/ui/pagination'
import { PaginationBar } from '@/components/ui/pagination-bar'
import { Popover, PopoverDescription, PopoverPopup, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { toastManager } from '@/components/ui/toast'
import { createClientId } from '@/lib/client-id'
import { invoke, isDesktopMode, isDesktopRuntime } from '@/lib/ipc-client'
import { TableScrollbar } from '../ozon-shared/table-scrollbar'
import '../ozon-shared/ozon-pages.css'
import './ozon-online-products.css'

type Store = {
  id: string
  accountName: string
  credentialsConfigured: boolean
  lastSyncRunId: string | null
  lastSyncStatus: 'running' | 'succeeded' | 'partial' | 'failed' | null
  lastSyncedAt: string | null
  lastSyncItemCount: number | null
}

/** 为在线商品表格提供不遮挡行内容的 7px 可拖动纵向轨道。 */
function OzonProductsVerticalScrollbar({ rootRef }: { rootRef: RefObject<HTMLElement | null> }) {
  const [metrics, setMetrics] = useState({ client: 0, scroll: 0, top: 0 })
  const [dragOffset, setDragOffset] = useState<number | null>(null)
  const trackRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const scroller = rootRef.current?.querySelector<HTMLElement>('[data-slot="table-container"]')
    const table = scroller?.querySelector<HTMLElement>('table')
    if (!scroller) return
    const update = () => setMetrics({ client: scroller.clientHeight, scroll: scroller.scrollHeight, top: scroller.scrollTop })
    const observer = new ResizeObserver(update)
    observer.observe(scroller)
    if (table) observer.observe(table)
    scroller.addEventListener('scroll', update, { passive: true })
    update()
    return () => { observer.disconnect(); scroller.removeEventListener('scroll', update) }
  }, [rootRef])

  const range = Math.max(0, metrics.scroll - metrics.client)
  const trackHeight = metrics.client
  const thumbHeight = metrics.scroll ? Math.min(trackHeight, Math.max(32, trackHeight * metrics.client / metrics.scroll)) : trackHeight
  const travel = Math.max(0, trackHeight - thumbHeight)
  const thumbTop = range ? metrics.top / range * travel : 0
  const moveTo = (clientY: number, offset: number) => {
    const bounds = trackRef.current?.getBoundingClientRect()
    const scroller = rootRef.current?.querySelector<HTMLElement>('[data-slot="table-container"]')
    if (!bounds || !scroller || !travel) return
    scroller.scrollTop = Math.max(0, Math.min(travel, clientY - bounds.top - offset)) / travel * range
  }
  if (!range) return null
  return <div ref={trackRef} className="ozon-products-vertical-scrollbar" style={{ height: `${trackHeight}px` }} role="scrollbar" aria-label="在线商品表格纵向滚动" aria-orientation="vertical" aria-valuemin={0} aria-valuemax={range} aria-valuenow={Math.round(metrics.top)} tabIndex={0}
    onKeyDown={(event) => {
      const scroller = rootRef.current?.querySelector<HTMLElement>('[data-slot="table-container"]')
      if (!scroller) return
      if (event.key === 'ArrowUp') scroller.scrollTop -= 40
      else if (event.key === 'ArrowDown') scroller.scrollTop += 40
      else if (event.key === 'PageUp') scroller.scrollTop -= scroller.clientHeight
      else if (event.key === 'PageDown') scroller.scrollTop += scroller.clientHeight
      else if (event.key === 'Home') scroller.scrollTop = 0
      else if (event.key === 'End') scroller.scrollTop = range
      else return
      event.preventDefault()
    }}
    onPointerDown={(event) => {
      const thumb = event.currentTarget.querySelector<HTMLElement>('.ozon-products-vertical-scrollbar-thumb')
      const bounds = thumb?.getBoundingClientRect()
      const offset = bounds && event.target === thumb ? event.clientY - bounds.top : thumbHeight / 2
      setDragOffset(offset)
      event.currentTarget.setPointerCapture(event.pointerId)
      moveTo(event.clientY, offset)
    }}
    onPointerMove={(event) => { if (dragOffset !== null) moveTo(event.clientY, dragOffset) }}
    onPointerUp={() => setDragOffset(null)} onPointerCancel={() => setDragOffset(null)}
  ><span className="ozon-products-vertical-scrollbar-thumb" style={{ height: `${thumbHeight}px`, transform: `translateY(${thumbTop}px)` }} /></div>
}
type Product = {
  id: string
  productId: string | null
  offerId: string
  ozonSku: string | null
  title: string | null
  observedVisibility: string | null
  status: 'on_sale' | 'archived' | 'unknown'
  observedAt: string | null
  primaryImageUrl: string | null
  localImageProductId?: string | null
  imageUrls: string[]
  websitePrice: string | null
  currencyCode: string | null
  warehouseStock: string | null
  rfbsStock: string | null
  priceMetrics: {
    price: { amount: string | null; currencyCode: string | null }
    marketingSellerPrice: { amount: string | null; currencyCode: string | null }
    minPrice: { amount: string | null; currencyCode: string | null }
  }
  reviewCount: number | null
  rating: string | null
  contentRating: string | null
  volumeWeightValue: string | null
  volumeWeightUnit: string | null
  warehouseStockDetails: Record<string, unknown>
  metricSourceState: Record<string, { status: 'succeeded' | 'failed' | 'unknown' | 'partial' | 'paused'; checkedAt: string; succeededAt: string | null; errorCategory: string | null }>
  sourceCreatedAt: string | null
  linkedSku: { id: string; code: string; productName: string } | null
}
type ProductStatus = Product['status']
type Sku = { id: string; code: string; productCode: string; productName: string; variantAttributes: Record<string, unknown> }
type SyncRun = { id: string; status: 'running' | 'succeeded' | 'partial' | 'failed'; pageCount: number; itemCount: number; errorCategory: string | null }
// 筛选值与服务端可持久化并返回的规范状态保持一致。
const productStatusOptions: ReadonlyArray<{ value: 'all' | ProductStatus; label: string }> = [
  { value: 'all', label: '全部状态' },
  { value: 'on_sale', label: '在售' },
  { value: 'archived', label: '归档' },
  { value: 'unknown', label: '状态未知' },
]

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, credentials: 'same-origin', headers: { 'content-type': 'application/json', ...init?.headers } })
  const payload = await response.json().catch(() => ({})) as { error?: string; message?: string } & T
  if (!response.ok) throw new Error(payload.error === 'desktop_upstream_error' && typeof payload.message === 'string' ? `desktop_upstream_error:${payload.message}` : payload.error ?? 'request_failed')
  return payload
}

/** 主图优先，附图按 Ozon 顺序追加，并仅按完整 URL 去除重复项。 */
function uniqueProductImageUrls(product: Pick<Product, 'primaryImageUrl' | 'imageUrls'>) {
  return [...new Set([product.primaryImageUrl, ...product.imageUrls].filter((url): url is string => Boolean(url)))]
}

/** 桌面缓存图片改用 WebView 同源 Blob URL，规避 macOS WKWebView 的 asset:// 跨协议子资源限制。 */
function CachedProductImage({ productId, src, className, alt = '' }: { productId?: string | null; src: string | null; className?: string; alt?: string }) {
  const imageRef = useRef<HTMLImageElement | null>(null)
  const [resolvedSrc, setResolvedSrc] = useState(src)
  useEffect(() => {
    if (!productId || !isDesktopRuntime()) return
    let cancelled = false
    let objectUrl: string | null = null
    const loadCachedImage = async () => {
      const result = await invoke<{ contentType: string; bytes: number[] }>('online_product_image', { productId })
      if (!result.ok || !Array.isArray(result.data.bytes) || !result.data.contentType.startsWith('image/')) return
      const bytes = Uint8Array.from(result.data.bytes)
      if (cancelled) return
      objectUrl = URL.createObjectURL(new Blob([bytes], { type: result.data.contentType }))
      setResolvedSrc(objectUrl)
    }
    const element = imageRef.current
    if (!element || typeof IntersectionObserver === 'undefined') {
      void loadCachedImage()
      return () => { cancelled = true; if (objectUrl) URL.revokeObjectURL(objectUrl) }
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect()
        void loadCachedImage()
      }
    }, { rootMargin: '120px' })
    observer.observe(element)
    return () => { cancelled = true; observer.disconnect(); if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [productId])
  return <img ref={imageRef} className={className} src={resolvedSrc ?? undefined} alt={alt} loading="lazy" />
}

function notify(title: string, description: string, type: 'success' | 'error') {
  toastManager.add({ title, description, type, timeout: 3600, priority: type === 'error' ? 'high' : 'low' })
}

function errorText(error: unknown) {
  const code = error instanceof Error ? error.message : 'request_failed'
  if (code.startsWith('desktop_upstream_error:')) return code.slice('desktop_upstream_error:'.length)
  return ({
    not_found: isDesktopMode() ? '门店或商品不可用，请刷新当前门店数据。' : '门店或商品不可用，请刷新当前组织数据。',
    not_authorized: '当前组织成员无权访问该数据。',
    channel_credential_storage_unavailable: '门店凭证不可用，请由组织 Admin 检查连接状态。',
    channel_ozon_credentials_rejected: 'Ozon 未接受门店凭证，请由组织 Admin 更新凭证。',
    channel_ozon_rate_limited: 'Ozon 请求频率受限，请稍后重新同步。',
    ozon_products_timeout: 'Ozon 响应超时；已保存的分页数据仍可查看。',
    ozon_products_unavailable: '暂时无法连接 Ozon；已保存的分页数据仍可查看。',
    ozon_products_invalid_response: 'Ozon 返回结构不符合已核实的清单字段要求。',
    ozon_products_sync_in_progress: '这个同步请求仍在处理中，请刷新同步状态。',
    ozon_metrics_partial: '基础商品清单已完成，部分指标来源未完成；请查看指标状态。',
  } as Record<string, string>)[code] ?? '操作未完成，请稍后重试。'
}

function dateLabel(value: string | null) {
  if (!value) return '从未同步'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '时间不可用' : new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' }).format(date)
}

/** 只对十进制文本分组和去掉无意义尾零，不把货币或重量转成浮点数。 */
function exactDecimalLabel(value: string) {
  const [whole, fraction] = value.split('.')
  if (!whole || !/^-?\d+$/.test(whole) || (fraction !== undefined && !/^\d+$/.test(fraction))) return value
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const meaningfulFraction = fraction?.replace(/0+$/, '')
  return meaningfulFraction ? `${grouped}.${meaningfulFraction}` : grouped
}

/** 仓库可售数量以整数展示；接口返回的未知或无效文本保持原样，避免伪造数量。 */
function integerQuantityLabel(value: string) {
  const normalized = value.trim()
  const match = normalized.match(/^(-?)(\d+)(?:\.(\d+))?$/)
  if (!match) return value
  let whole = match[2]!
  if (match[3]?.[0] && match[3][0] >= '5') whole = (BigInt(whole) + 1n).toString()
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${match[1]}${grouped}`
}

type DisplayedMetricSource = 'productPrice' | 'marketingSellerPrice' | 'minPrice' | 'rfbsStock' | 'volumeWeight'

const displayedMetricLabels: Record<DisplayedMetricSource, string> = {
  productPrice: '商品价格',
  marketingSellerPrice: '卖家营销价',
  minPrice: '最低价',
  rfbsStock: 'rFBS库存',
  volumeWeight: '体积重量',
}

// 错误说明只使用服务端稳定类别的白名单文案，绝不把原始异常、响应或请求地址放入页面。
const metricErrorLabels: Record<string, string> = {
  channel_ozon_permission_insufficient: '门店权限不足',
  channel_ozon_rate_limited: '上游请求频率受限',
  channel_ozon_stock_duplicate_conflict: '库存来源记录冲突',
  channel_ozon_warehouse_duplicate_conflict: '仓库列表存在冲突记录',
  channel_ozon_warehouse_pagination_invalid: '仓库列表分页数据无效',
  channel_ozon_warehouse_pagination_limit: '仓库列表超过分页上限',
  channel_ozon_price_pagination_invalid: '商品价格分页数据无效',
  channel_ozon_price_pagination_limit: '商品价格超过分页上限',
  channel_ozon_price_duplicate_conflict: '商品价格来源存在冲突记录',
  ozon_price_field_missing: '价格接口未返回该字段',
  ozon_price_item_missing: '价格接口未返回该商品',
  ozon_price_currency_missing: '价格接口未返回币种',
  ozon_price_currency_unknown: '价格接口返回的币种代码尚未识别',
  ozon_rfbs_warehouse_missing: '当前没有可用的 rFBS 仓库',
  ozon_rfbs_stock_missing: '库存接口未返回该商品的 rFBS 库存记录',
  ozon_rfbs_warehouse_unclassified: '库存仓库未能与仓库列表匹配',
  ozon_rfbs_sku_missing: '商品缺少 Ozon SKU，未请求 rFBS 库存',
  ozon_volume_weight_missing: '商品详情未返回体积重量',
}

function metricErrorLabel(state: Product['metricSourceState'][string] | undefined) {
  return metricErrorLabels[state?.errorCategory ?? ''] ?? '数据来源暂时不可用'
}

function metricHasWarning(state: Product['metricSourceState'][string] | undefined): state is NonNullable<Product['metricSourceState'][string]> {
  return state?.status === 'failed' || state?.status === 'partial'
}

/** 将字段级失败整理为不包含原始响应、URL 或凭证的可复制说明。 */
function metricErrorDescription(product: Product, source: DisplayedMetricSource, hasValue: boolean) {
  const state = product.metricSourceState[source]
  if (!metricHasWarning(state)) return null

  if (source === 'rfbsStock') {
    const statusText = state.status === 'failed' ? 'rFBS 库存更新失败' : 'rFBS 库存来源部分失败或覆盖不完整'
    const valueText = hasValue
      ? '当前显示上次成功的 rFBS 可售数量；本次异常数据没有覆盖该值。'
      : '当前没有可确认的 rFBS 可售数量。'
    const successText = state.succeededAt
      ? `上次成功时间：${dateLabel(state.succeededAt)}。`
      : ''
    return `${statusText}。${metricErrorLabel(state)}。${valueText}${successText}请检查 rFBS 仓库配置或库存读取权限，稍后重试同步。`
  }

  if (state.errorCategory === 'ozon_price_currency_missing') {
    return `${displayedMetricLabels[source]}：本次金额已返回，但接口没有返回币种。系统未进行换算，也未沿用门店默认币种；请核对 Ozon 合同币种后重试同步。`
  }
  if (state.errorCategory === 'ozon_price_currency_unknown') {
    const metric = source === 'productPrice'
      ? product.priceMetrics.price
      : source === 'marketingSellerPrice'
        ? product.priceMetrics.marketingSellerPrice
        : product.priceMetrics.minPrice
    return `${displayedMetricLabels[source]}：接口返回币种代码 ${metric.currencyCode ?? '未知'} 尚未识别。系统未进行换算；请核对合同币种或联系管理员。`
  }

  const statusText = state.status === 'failed' ? '本次更新失败' : '本次结果不完整'
  const valueText = hasValue && state.succeededAt
    ? `保留上次成功值，最近成功时间：${dateLabel(state.succeededAt)}。`
    : hasValue
      ? '当前值来自已确认数据，整体来源仍异常。'
    : '当前没有可用值。'
  return `${displayedMetricLabels[source]}：${statusText}。${metricErrorLabel(state)}。${valueText}请检查 Ozon 门店连接或权限，稍后重试同步。`
}

/** 可用触屏、键盘或鼠标打开的异常 popover；说明可选择复制。 */
function MetricErrorPopover({ label, description }: { label: string; description: string }) {
  const [open, setOpen] = useState(false)
  const skipFocusOpen = useRef(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popupRef = useRef<HTMLDivElement | null>(null)
  const touchInteraction = useRef(false)
  const openedByHover = useRef(false)
  const lastDismissTimestamp = useRef(0)
  const copyPressInProgress = useRef(false)
  const copyPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pointerLeaveTimer = useRef<number | null>(null)
  const focusRestoreTimer = useRef<number | null>(null)
  const id = useId()
  const triggerId = `${id}-trigger`
  const popupId = `${id}-popup`
  const titleId = `${id}-title`
  const descriptionId = `${id}-description`

  const markTouchInteraction = () => {
    touchInteraction.current = true
  }

  const markTouchPointer = (event: PointerEvent<HTMLElement>) => {
    const sourceCapabilities = (event.nativeEvent as unknown as { sourceCapabilities?: { firesTouchEvents?: boolean } }).sourceCapabilities
    if (event.pointerType === 'touch' || sourceCapabilities?.firesTouchEvents) markTouchInteraction()
  }

  const clearPointerLeaveTimer = () => {
    if (pointerLeaveTimer.current !== null) window.clearTimeout(pointerLeaveTimer.current)
    pointerLeaveTimer.current = null
  }

  const handlePointerEnter = () => {
    clearPointerLeaveTimer()
  }

  // Base UI hover 负责开关触发器与弹层路径；此延迟也关闭鼠标按压打开但焦点仍留在触发器的弹层。
  const handlePointerLeave = (event: PointerEvent<HTMLElement>) => {
    if (!open || touchInteraction.current || openedByHover.current) return
    clearPointerLeaveTimer()
    pointerLeaveTimer.current = window.setTimeout(() => {
      pointerLeaveTimer.current = null
      const pointerInsideTrigger = triggerRef.current?.matches(':hover') ?? false
      const pointerInsidePopup = popupRef.current?.matches(':hover') ?? false
      if (touchInteraction.current || pointerInsideTrigger || pointerInsidePopup) return
      lastDismissTimestamp.current = event.timeStamp
      suppressFocusRestore()
      openedByHover.current = false
      setOpen(false)
    }, 220)
  }

  useEffect(() => () => {
    if (pointerLeaveTimer.current !== null) window.clearTimeout(pointerLeaveTimer.current)
    if (focusRestoreTimer.current !== null) window.clearTimeout(focusRestoreTimer.current)
  }, [])

  const markCopyPress = () => {
    copyPressInProgress.current = true
    if (copyPressTimer.current) clearTimeout(copyPressTimer.current)
    copyPressTimer.current = setTimeout(() => {
      copyPressInProgress.current = false
      copyPressTimer.current = null
    }, 1000)
  }

  const clearCopyPress = () => {
    copyPressInProgress.current = false
    if (copyPressTimer.current) clearTimeout(copyPressTimer.current)
    copyPressTimer.current = null
  }

  const handleFocusLeave = () => {
    window.setTimeout(() => {
      if (touchInteraction.current) return
      const activeElement = document.activeElement
      if (!triggerRef.current?.contains(activeElement) && !popupRef.current?.contains(activeElement)) {
        setOpen(false)
      }
    }, 0)
  }

  /** 在关闭时拦截 Base UI 焦点管理器回焦触发器，避免 onFocus 把关闭状态立即重开。 */
  const suppressFocusRestore = () => {
    if (focusRestoreTimer.current !== null) window.clearTimeout(focusRestoreTimer.current)
    skipFocusOpen.current = true
    focusRestoreTimer.current = window.setTimeout(() => {
      skipFocusOpen.current = false
      focusRestoreTimer.current = null
    }, 500)
  }

  const copyDescription = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard_unavailable')
      await navigator.clipboard.writeText(description)
      toastManager.add({
        title: '错误说明已复制',
        description: '',
        type: 'success',
        timeout: 3600,
        priority: 'low',
        data: { rootProps: { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' } },
      })
    } catch {
      toastManager.add({
        title: '复制失败，请检查剪贴板权限',
        description: '',
        type: 'error',
        timeout: 3600,
        priority: 'high',
        data: { rootProps: { role: 'alert', 'aria-live': 'assertive', 'aria-atomic': 'true' } },
      })
    } finally {
      clearCopyPress()
    }
  }

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen, eventDetails) => {
        // 丢弃比最近关闭事件更早排队的 Base UI 延迟 hover，避免按压/外部关闭后弹层回开。
        if (nextOpen && eventDetails.reason === 'trigger-hover' && eventDetails.event.timeStamp <= lastDismissTimestamp.current) return
        if (!nextOpen && copyPressInProgress.current) return
        const eventTarget = eventDetails.event.target
        const targetInsidePopup = eventTarget instanceof Node && popupRef.current?.contains(eventTarget)
        const targetInsideTrigger = eventTarget instanceof Node && triggerRef.current?.contains(eventTarget)
        const touchPressInsidePopover = touchInteraction.current && (targetInsidePopup || targetInsideTrigger)
        const touchPressClose = !nextOpen && touchInteraction.current && eventDetails.reason === 'trigger-press'
        if (!nextOpen && eventDetails.reason === 'outside-press' && touchPressInsidePopover) return
        if (touchPressClose) return
        if (!nextOpen && touchInteraction.current && ['trigger-hover', 'focus-out'].includes(eventDetails.reason)) return
        if (nextOpen) openedByHover.current = eventDetails.reason === 'trigger-hover'
        if (!nextOpen) {
          lastDismissTimestamp.current = eventDetails.event.timeStamp
          if (['outside-press', 'trigger-press', 'imperative-action'].includes(eventDetails.reason)) suppressFocusRestore()
          openedByHover.current = false
          touchInteraction.current = false
          clearPointerLeaveTimer()
        }
        setOpen(nextOpen)
      }}
      triggerId={triggerId}
    >
      {/* Base UI 统一管理触发器与 Portal 弹层的 hover 状态，避免组件计时器与受控 open 脱节。 */}
      <PopoverTrigger
        id={triggerId}
        ref={triggerRef}
        openOnHover
        delay={120}
        closeDelay={220}
        aria-label={`${label}来源异常，查看错误说明`}
        aria-expanded={open}
        aria-controls={popupId}
        aria-describedby={open ? descriptionId : undefined}
        onTouchStart={markTouchInteraction}
        onPointerDown={markTouchPointer}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onFocus={() => {
          if (skipFocusOpen.current) {
            skipFocusOpen.current = false
            if (focusRestoreTimer.current !== null) window.clearTimeout(focusRestoreTimer.current)
            focusRestoreTimer.current = null
            return
          }
          openedByHover.current = false
          setOpen(true)
        }}
        onBlur={handleFocusLeave}
        className="ozon-metric-warning-trigger"
      >
        <TriangleAlertIcon aria-hidden="true" className="size-[14px] text-warning-foreground" />
      </PopoverTrigger>
      <PopoverPopup
        id={popupId}
        ref={popupRef}
        data-testid="ozon-metric-error-popover"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        onKeyDownCapture={(event) => {
          if (event.key === 'Escape') skipFocusOpen.current = true
        }}
        onTouchStart={markTouchInteraction}
        onPointerDown={markTouchPointer}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onBlur={handleFocusLeave}
        side="top"
        align="center"
        className="ozon-metric-error-popover"
      >
        <div className="ozon-metric-error-content">
          <div className="ozon-metric-error-header">
            <PopoverTitle id={titleId} className="ozon-metric-error-title">{label}来源异常</PopoverTitle>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="复制错误说明"
              className="ozon-metric-error-copy"
              onTouchStart={markTouchInteraction}
              onPointerDown={markTouchPointer}
              onPointerDownCapture={markCopyPress}
              onTouchStartCapture={markCopyPress}
              onClick={() => void copyDescription()}
            >
              <CopyIcon aria-hidden="true" className="size-4" />
            </Button>
          </div>
          <PopoverDescription id={descriptionId} data-testid="ozon-metric-error-description" tabIndex={0} className="ozon-metric-error-description">{description}</PopoverDescription>
        </div>
      </PopoverPopup>
    </Popover>
  )
}

function OzonMetricCell({ product, source, value }: { product: Product; source: DisplayedMetricSource; value: string }) {
  const errorDescription = metricErrorDescription(product, source, value !== '—')
  return (
    <div className="ozon-metric-cell" data-metric-source={source}>
      <span className={`ozon-metric-value${source === 'rfbsStock' ? ' ozon-metric-stock-value' : ''}`}>{value}</span>
      {errorDescription && <MetricErrorPopover label={displayedMetricLabels[source]} description={errorDescription} />}
    </div>
  )
}

function priceMetricLabel(value: Product['priceMetrics'][keyof Product['priceMetrics']]) {
  if (value.amount === null) return '—'
  return `${exactPriceLabel(value.amount)} ${value.currencyCode ?? '币种缺失'}`
}

/** 用十进制文本和 BigInt 固定显示两位小数，不改变存储值或币种。 */
function exactPriceLabel(value: string) {
  const match = value.match(/^(-?)(\d+)(?:\.(\d+))?$/)
  if (!match) return exactDecimalLabel(value)

  const [, sign, wholeText, fraction = ''] = match
  let cents = BigInt(wholeText!) * 100n + BigInt(fraction.slice(0, 2).padEnd(2, '0') || '0')
  if ((fraction[2] ?? '0') >= '5') cents += 1n
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${sign}${whole}.${(cents % 100n).toString().padStart(2, '0')}`
}

function statusLabel(status: Product['status']) {
  return ({ on_sale: '在售', archived: '归档', unknown: '状态未知' })[status]
}

function statusVariant(status: Product['status']): 'success' | 'warning' | 'info' {
  return ({ on_sale: 'success', archived: 'warning', unknown: 'info' } as const)[status]
}

function skuVariantLabel(attributes: Record<string, unknown>) {
  const entries = Object.entries(attributes).filter(([, value]) => typeof value === 'string' || typeof value === 'number')
  return entries.map(([key, value]) => `${key}：${String(value)}`).join('；')
}

export function OzonOnlineProductsFeature({ organizationId, onOpenDesktopSettings }: { organizationId: string; onOpenDesktopSettings: () => void }) {
  const [stores, setStores] = useState<Store[]>([])
  const [storeId, setStoreId] = useState('')
  const [products, setProducts] = useState<Product[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [pageSize, setPageSize] = useState(10)
  const [totalCount, setTotalCount] = useState(0)
  const [linkedSkuCount, setLinkedSkuCount] = useState(0)
  const [loading, setLoading] = useState(true)
  // 单独记录读取失败，避免把接口错误解释成组织尚未配置门店。
  const [storesLoadFailed, setStoresLoadFailed] = useState(false)
  const [loadingProducts, setLoadingProducts] = useState(false)
  const [productsError, setProductsError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [mappingStatus, setMappingStatus] = useState('all')
  const [status, setStatus] = useState('on_sale')
  const [syncing, setSyncing] = useState(false)
  const [run, setRun] = useState<SyncRun | null>(null)
  const [syncStoreId, setSyncStoreId] = useState('')
  const [selected, setSelected] = useState<Product | null>(null)
  const [skuQuery, setSkuQuery] = useState('')
  const [skus, setSkus] = useState<Sku[]>([])
  const [loadingSkus, setLoadingSkus] = useState(false)
  const [skuQueryError, setSkuQueryError] = useState<string | null>(null)
  const productLoadRequestRef = useRef(0)
  const skuQueryRequestRef = useRef(0)
  const productsTableBodyScrollRef = useRef<HTMLDivElement>(null)
  const [skuId, setSkuId] = useState('')
  const [savingMap, setSavingMap] = useState(false)
  const [galleryProduct, setGalleryProduct] = useState<Product | null>(null)
  const [galleryIndex, setGalleryIndex] = useState(0)
  const store = stores.find((item) => item.id === storeId) ?? stores[0] ?? null

  const loadStores = useCallback(async () => {
    setLoading(true)
    try {
      const result = await api<{ stores: Store[] }>(`/api/ozon/stores?organizationId=${encodeURIComponent(organizationId)}`)
      setStores(result.stores)
      setStoresLoadFailed(false)
      setStoreId((current) => result.stores.some((item) => item.id === current) ? current : result.stores[0]?.id ?? '')
    } catch {
      setStoresLoadFailed(true)
    } finally {
      setLoading(false)
    }
  }, [organizationId])

  const loadProducts = useCallback(async (targetStoreId: string, offset: string | null = null) => {
    const requestId = ++productLoadRequestRef.current
    if (!targetStoreId) {
      setProducts([])
      setNextCursor(null)
      setTotalCount(0)
      setLinkedSkuCount(0)
      setProductsError(null)
      setLoadingProducts(false)
      return
    }
    setLoadingProducts(true)
    setProductsError(null)
    const params = new URLSearchParams({ organizationId, limit: String(pageSize) })
    if (offset) params.set('cursor', offset)
    if (search.trim()) params.set('q', search.trim())
    if (mappingStatus !== 'all') params.set('mappingStatus', mappingStatus)
    if (status !== 'all') params.set('status', status)
    try {
      const result = await api<{ products: Product[]; nextCursor: string | null; totalCount: number; linkedSkuCount: number }>(`/api/ozon/stores/${targetStoreId}/products?${params}`)
      // 同步进度刷新可能并发；只提交最后发出的列表请求，避免旧响应卸载或覆盖新行。
      if (requestId !== productLoadRequestRef.current) return
      setTotalCount(result.totalCount)
      setLinkedSkuCount(result.linkedSkuCount)
      const offsetValue = offset ? Number(offset) : 0
      if (!result.products.length && result.totalCount > 0 && offsetValue >= result.totalCount) {
        const lastOffset = Math.floor((result.totalCount - 1) / pageSize) * pageSize
        setCursor(lastOffset ? String(lastOffset) : null)
        return
      }
      setProducts(result.products)
      setNextCursor(result.nextCursor)
    } catch (error) {
      if (requestId !== productLoadRequestRef.current) return
      setNextCursor(null)
      setProductsError(errorText(error))
      notify('商品列表读取失败', errorText(error), 'error')
    } finally {
      if (requestId === productLoadRequestRef.current) setLoadingProducts(false)
    }
  }, [organizationId, search, mappingStatus, status, pageSize])

  useEffect(() => { void loadStores() }, [loadStores])
  useEffect(() => { setCursor(null); setStatus('on_sale'); setMappingStatus('all'); setSearch('') }, [storeId])
  useEffect(() => { void loadProducts(storeId, cursor) }, [loadProducts, storeId, cursor])

  // 重新打开页面时接回最近仍在运行的持久化同步任务。
  useEffect(() => {
    if (!store?.lastSyncRunId || store.lastSyncStatus !== 'running' || run?.id === store.lastSyncRunId) return
    let cancelled = false
    const params = new URLSearchParams({ organizationId })
    void api<{ run: SyncRun }>(`/api/ozon/sync-runs/${store.lastSyncRunId}?${params}`).then((result) => {
      if (!cancelled && result.run.status === 'running') {
        setSyncStoreId(store.id)
        setRun(result.run)
        setSyncing(true)
      }
    }).catch((error: unknown) => {
      if (!cancelled) notify('同步状态读取失败', errorText(error), 'error')
    })
    return () => { cancelled = true }
  }, [organizationId, run?.id, store])

  // 以递增间隔查询持久化 run；每有新分页就刷新列表，网络错误时退避后继续查询。
  useEffect(() => {
    if (!run || run.status !== 'running' || !syncStoreId) {
      if (run && run.status !== 'running') setSyncing(false)
      return
    }
    let cancelled = false
    let timer = 0
    let delayMs = 1_000
    let observedProgress = `${run.pageCount}:${run.itemCount}`
    const poll = () => {
      timer = window.setTimeout(async () => {
        try {
          const params = new URLSearchParams({ organizationId })
          const result = await api<{ run: SyncRun }>(`/api/ozon/sync-runs/${run.id}?${params}`)
          if (cancelled) return
          const current = result.run
          const nextProgress = `${current.pageCount}:${current.itemCount}`
          if (nextProgress !== observedProgress) {
            observedProgress = nextProgress
            delayMs = 1_000
            if (storeId === syncStoreId) void loadProducts(syncStoreId, cursor)
          } else delayMs = Math.min(Math.ceil(delayMs * 1.5), 10_000)
          setRun(current)
          if (current.status === 'running') { poll(); return }

          setSyncing(false)
          if (storeId === syncStoreId) {
            await loadProducts(syncStoreId, cursor)
            await loadStores()
            if (current.status === 'succeeded') notify('同步完成', `已完成 ${current.pageCount} 页、${current.itemCount} 条商品同步。`, 'success')
            else if (current.status === 'partial' && current.errorCategory === 'ozon_metrics_partial') notify('基础清单完成，指标部分失败', '商品清单与 SKU 关联已完成；部分价格、库存或体积重量来源不可用，请查看各指标来源状态。', 'error')
            else notify('同步未完整完成', current.status === 'partial' ? '已提交页面保留；请核对错误状态后发起新同步。' : errorText(current.errorCategory), 'error')
          }
        } catch {
          if (cancelled) return
          delayMs = Math.min(delayMs * 2, 15_000)
          poll()
        }
      }, delayMs)
    }
    poll()
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [cursor, loadProducts, loadStores, organizationId, run?.id, run?.status, run?.pageCount, run?.itemCount, storeId, syncStoreId])

  const loadSkus = useCallback(async () => {
    const requestId = ++skuQueryRequestRef.current
    const params = new URLSearchParams({ organizationId, q: skuQuery })
    setLoadingSkus(true)
    setSkuQueryError(null)
    try {
      const result = await api<{ skus: Sku[] }>(`/api/ozon/skus?${params}`)
      if (requestId !== skuQueryRequestRef.current) return
      setSkus(result.skus)
    } catch (error) {
      if (requestId !== skuQueryRequestRef.current) return
      setSkus([])
      const message = errorText(error)
      setSkuQueryError(message)
      notify('商品SKU 查询失败', message, 'error')
    } finally {
      if (requestId === skuQueryRequestRef.current) setLoadingSkus(false)
    }
  }, [organizationId, skuQuery])

  useEffect(() => { if (selected) void loadSkus() }, [selected, loadSkus])

  async function syncProducts() {
    if (!store || syncing) return
    setSyncing(true)
    setRun(null)
    setSyncStoreId(store.id)
    try {
      const result = await api<{ run: SyncRun }>(`/api/ozon/stores/${store.id}/sync?organizationId=${encodeURIComponent(organizationId)}`, {
        method: 'POST', headers: { 'Idempotency-Key': createClientId() },
      })
      setRun(result.run)
      if (result.run.status !== 'running') {
        setSyncing(false)
        await loadProducts(store.id, cursor)
        await loadStores()
        if (result.run.status === 'succeeded') notify('同步完成', `已完成 ${result.run.pageCount} 页、${result.run.itemCount} 条商品同步。`, 'success')
        else if (result.run.status === 'partial' && result.run.errorCategory === 'ozon_metrics_partial') notify('基础清单完成，指标部分失败', '商品清单与 SKU 关联已完成；部分价格、库存或体积重量来源不可用，请查看各指标来源状态。', 'error')
        else notify('同步未完整完成', result.run.status === 'partial' ? '已提交页面保留；请核对错误状态后发起新同步。' : errorText(result.run.errorCategory), 'error')
      }
    } catch (error) {
      setSyncing(false)
      notify('同步请求失败', errorText(error), 'error')
    }
  }

  async function saveMapping() {
    if (!store || !selected || !skuId || savingMap) return
    setSavingMap(true)
    try {
      await api(`/api/ozon/stores/${store.id}/products/${selected.id}/mapping?organizationId=${encodeURIComponent(organizationId)}`, {
        method: 'PUT', body: JSON.stringify({ skuId }),
      })
      setSelected(null)
      await loadProducts(store.id, cursor)
      notify('SKU 关联已保存', '该 Ozon 商品当前关联已更新。', 'success')
    } catch (error) {
      notify('SKU 关联未保存', errorText(error), 'error')
    } finally {
      setSavingMap(false)
    }
  }

  async function unlinkMapping() {
    if (!store || !selected || savingMap) return
    setSavingMap(true)
    try {
      await api(`/api/ozon/stores/${store.id}/products/${selected.id}/mapping?organizationId=${encodeURIComponent(organizationId)}`, { method: 'DELETE' })
      setSelected(null)
      await loadProducts(store.id, cursor)
      notify('SKU 关联已解除', '历史映射已保留。', 'success')
    } catch (error) {
      notify('SKU 关联未解除', errorText(error), 'error')
    } finally {
      setSavingMap(false)
    }
  }

  function openGallery(item: Product) {
    setGalleryProduct(item)
    setGalleryIndex(0)
  }

  // 关闭只修改受控 open 状态；焦点返还交给 Base UI Dialog 在退场动画结束并卸载后统一处理，
  // 避免提前聚焦触发器造成焦点在弹层未卸载时移出或与下一次打开竞态。
  function closeGallery() {
    setGalleryProduct(null)
    setGalleryIndex(0)
  }

  useEffect(() => {
    if (!galleryProduct) return
    const imageCount = uniqueProductImageUrls(galleryProduct).length
    if (imageCount < 2) return
    const handleGalleryKeys = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        event.stopPropagation()
        setGalleryIndex((current) => (current - 1 + imageCount) % imageCount)
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        event.stopPropagation()
        setGalleryIndex((current) => (current + 1) % imageCount)
      }
    }
    window.addEventListener('keydown', handleGalleryKeys, true)
    return () => window.removeEventListener('keydown', handleGalleryKeys, true)
  }, [galleryProduct])

  const pageCount = Math.max(1, Math.ceil(totalCount / pageSize))
  const page = Math.min(Math.floor((Number(cursor) || 0) / pageSize) + 1, pageCount)
  const galleryImages = galleryProduct ? uniqueProductImageUrls(galleryProduct) : []
  const visibleGalleryIndex = galleryImages.length ? Math.min(galleryIndex, galleryImages.length - 1) : 0
  const paginationItems = pageCount <= 5
    ? Array.from({ length: pageCount }, (_, index) => index + 1)
    : page <= 3
      ? [1, 2, 3, 4, 'end-ellipsis', pageCount] as const
      : page >= pageCount - 2
        ? [1, 'start-ellipsis', pageCount - 3, pageCount - 2, pageCount - 1, pageCount] as const
        : [1, 'start-ellipsis', page - 1, page, page + 1, 'end-ellipsis', pageCount] as const
  const rangeStart = products.length ? (Number(cursor) || 0) + 1 : 0
  const rangeEnd = products.length ? (Number(cursor) || 0) + products.length : 0
  const productTableColumns = <colgroup>
    <col className="ozon-column-name" /><col className="ozon-column-code" /><col className="ozon-column-status" />
    <col className="ozon-column-linked-sku" /><col className="ozon-column-price" /><col className="ozon-column-rfbs-stock" />
    <col className="ozon-column-reviews" /><col className="ozon-column-rating" /><col className="ozon-column-content-rating" />
    <col className="ozon-column-volume-weight" /><col className="ozon-column-created-at" /><col className="ozon-column-actions" />
  </colgroup>

  if (loading) return <section className="ozon-products-page ozon-page" data-testid="ozon-products-workbench" aria-label="Ozon 在线商品"><h1 className="sr-only">在线商品</h1><LoadingStatus>{isDesktopMode() ? '正在读取当前门店的 Ozon 数据…' : '正在读取当前组织的 Ozon 门店…'}</LoadingStatus></section>

  return <section className="ozon-products-page ozon-page" data-testid="ozon-products-workbench" aria-label="Ozon 在线商品">
    <header className="ozon-products-topbar" data-testid="ozon-products-page-heading">
      <h1 className="sr-only">在线商品</h1>
    {storesLoadFailed ? <div className="ozon-empty-state" role="alert">
      <h2>暂时无法读取 Ozon 门店列表</h2>
      <p>门店列表读取失败，请重试。{isDesktopMode() ? '当前门店' : '当前组织'}的门店配置状态暂不可用。</p>
      <Button type="button" variant="outline" onClick={() => void loadStores()} size="compact">重试</Button>
    </div> : !stores.length ? <div className="ozon-empty-state" role="alert"><h2>尚未添加 Ozon 门店</h2><p>请在桌面设置中添加门店凭据。</p><Button type="button" variant="outline" size="compact" onClick={onOpenDesktopSettings}>前往桌面设置</Button></div> : store && <div className="ozon-toolbar ozon-filter-row">
          <div className="ozon-toolbar-fields">
            <Field className="ozon-toolbar-field">
              <FieldLabel>门店</FieldLabel>
              <Select items={Object.fromEntries(stores.map((item) => [item.id, item.accountName]))} value={store.id} onValueChange={(value) => { if (!value) return; setStoreId(String(value)); setCursor(null); setRun(null) }}>
                <SelectTrigger aria-label="门店" size="compact"><SelectValue placeholder="选择门店" /></SelectTrigger>
                <SelectPopup>{stores.map((item) => <SelectItem key={item.id} value={item.id}>{item.accountName}</SelectItem>)}</SelectPopup>
              </Select>
            </Field>
            <Field className="ozon-toolbar-field">
              <FieldLabel>搜索商品</FieldLabel>
              <Input aria-label="搜索商品" placeholder="搜索商品名称、货号或 Ozon SKU" value={search} onChange={(event) => { setSearch(event.target.value); setCursor(null) }} size="compact"/>
            </Field>
            <Field className="ozon-toolbar-field">
              <FieldLabel>关联状态</FieldLabel>
              <Select value={mappingStatus} onValueChange={(value) => { setMappingStatus(String(value ?? 'all')); setCursor(null) }}>
                <SelectTrigger aria-label="关联状态" size="compact"><SelectValue placeholder="全部">{(value) => value === 'all' ? '全部' : value === 'linked' ? '已关联' : value === 'unlinked' ? '未关联' : '全部'}</SelectValue></SelectTrigger>
                <SelectPopup><SelectItem value="all">全部关联状态</SelectItem><SelectItem value="linked">已关联</SelectItem><SelectItem value="unlinked">未关联</SelectItem></SelectPopup>
              </Select>
            </Field>
            <Field className="ozon-toolbar-field">
              <FieldLabel>商品状态</FieldLabel>
              <Select items={Object.fromEntries(productStatusOptions.map((option) => [option.value, option.label]))} value={status} onValueChange={(value) => { setStatus(String(value ?? 'all')); setCursor(null) }}>
                <SelectTrigger aria-label="商品状态" size="compact"><SelectValue placeholder="全部状态" /></SelectTrigger>
                <SelectPopup>{productStatusOptions.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectPopup>
              </Select>
            </Field>
          </div>
          <div className="ozon-page-actions ozon-toolbar-actions">
            <Button variant="outline" type="button" onClick={() => { setSearch(''); setStatus('on_sale'); setMappingStatus('all'); setCursor(null) }} size="compact">清除筛选</Button>
            <Button type="button" loading={syncing} disabled={syncing || !store.credentialsConfigured} onClick={() => void syncProducts()} size="compact">{syncing ? '正在同步…' : '同步商品'}</Button>
          </div>
      </div>}
    </header>
    {!storesLoadFailed && stores.length > 0 ? <>
      {store && <>
        {run?.status === 'partial' && <p role="status" className="ozon-sync-note">{run.errorCategory === 'ozon_metrics_partial' ? '基础商品清单与 SKU 关联已完成，但部分指标来源失败或覆盖不完整；请查看每项指标的来源状态，已确认的数据继续保留。' : '同步为部分完成。已写入页面保留，未完成页未覆盖旧数据；请检查网络或凭证后重新同步。'}</p>}
        {run?.status === 'failed' && <p role="status" className="ozon-sync-note">同步未完成。已有商品和关联保持不变；错误类别：{run.errorCategory ?? '未知'}。</p>}
        {!store.credentialsConfigured && <p role="status" className="ozon-sync-note">此门店尚无可用凭据，请前往桌面设置添加连接信息。</p>}
        {productsError && <p role="alert" className="ozon-products-error">商品列表读取失败：{productsError} <Button variant="outline" size="compact" type="button" disabled={loadingProducts} onClick={() => void loadProducts(store.id, cursor)}>重新读取</Button></p>}
        <div className="ozon-table-frame ozon-pages-table-frame" aria-busy={loadingProducts}>
          {loadingProducts && <div className="ozon-table-loading-overlay"><LoadingStatus>正在读取商品清单…</LoadingStatus></div>}
          <div className="ozon-products-table-region">
            <div className="ozon-products-table-body-scroll" data-testid="ozon-products-table-scroll" ref={productsTableBodyScrollRef} tabIndex={0} aria-label="在线商品表格滚动区">
              <Table aria-label="Ozon 商品清单" className="ozon-products-table ozon-pages-table">
                {productTableColumns}
                <TableHeader><TableRow>
                  <TableHead className="ozon-sticky-name">商品名称</TableHead><TableHead className="ozon-sticky-code">商品编码</TableHead><TableHead className="ozon-sticky-status">商品状态</TableHead>
                  <TableHead>商品SKU</TableHead><TableHead>价格信息</TableHead><TableHead className="num">rFBS库存</TableHead><TableHead>评价</TableHead><TableHead>评级</TableHead><TableHead>内容评级</TableHead><TableHead>体积重量</TableHead><TableHead>创建日期</TableHead><TableHead>操作</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {products.map((item) => <TableRow className="ozon-product-row" key={item.id}>
                <TableCell className="ozon-sticky-name"><div className="ozon-product-name-cell">
                  {(item.primaryImageUrl ?? item.imageUrls[0] ?? item.localImageProductId) ? <button className="ozon-image-button" type="button" aria-label={`查看 ${item.title ?? item.offerId} 的商品图片`} onClick={() => openGallery(item)}><CachedProductImage productId={item.localImageProductId} src={item.primaryImageUrl ?? item.imageUrls[0] ?? null} /></button> : <div className="ozon-image-placeholder" aria-label="暂无商品主图">图</div>}
                  <button className="ozon-product-name-trigger" type="button" aria-label={`查看商品 ${item.title ?? item.offerId} 详情`} title={`查看商品 ${item.title ?? item.offerId} 详情`} onClick={() => openGallery(item)}><span className="ozon-product-name-trigger-label">{item.title || item.offerId || '—'}</span></button>
                </div></TableCell>
                <TableCell className="ozon-sticky-code"><div className="ozon-code-cell"><span>货号：{item.offerId}</span><span>SKU：{item.ozonSku ?? '—'}</span></div></TableCell>
                <TableCell className="ozon-sticky-status"><div className="ozon-status-cell"><Badge variant={statusVariant(item.status)}>{statusLabel(item.status)}</Badge></div></TableCell>
                <TableCell>{item.linkedSku ? <span>{item.linkedSku.productName}<small className="ozon-subline">{item.linkedSku.code}</small></span> : '未关联'}</TableCell>
                <TableCell><div className="ozon-price-metrics">
                  <div className="ozon-price-metric" data-testid="ozon-price-marketing-seller-price"><span>卖家营销价：</span><OzonMetricCell product={item} source="marketingSellerPrice" value={priceMetricLabel(item.priceMetrics.marketingSellerPrice)} /></div>
                  <div className="ozon-price-metric" data-testid="ozon-price-min-price"><span>最低价：</span><OzonMetricCell product={item} source="minPrice" value={priceMetricLabel(item.priceMetrics.minPrice)} /></div>
                  <div className="ozon-price-metric" data-testid="ozon-price-product-price"><span>商品价格：</span><OzonMetricCell product={item} source="productPrice" value={priceMetricLabel(item.priceMetrics.price)} /></div>
                </div></TableCell>
                <TableCell className="num"><OzonMetricCell product={item} source="rfbsStock" value={item.rfbsStock !== null ? integerQuantityLabel(item.rfbsStock) : '—'} /></TableCell>
                <TableCell><div className="ozon-metric-cell ozon-centered-metric-cell" data-testid="ozon-reviews-count"><span>{item.reviewCount !== null ? integerQuantityLabel(String(item.reviewCount)) : '—'}</span></div></TableCell>
                <TableCell><div className="ozon-metric-cell ozon-centered-metric-cell"><span>{item.rating ?? '—'}</span></div></TableCell>
                <TableCell><div className="ozon-metric-cell ozon-centered-metric-cell"><span>{item.contentRating ?? '—'}</span></div></TableCell>
                <TableCell><OzonMetricCell product={item} source="volumeWeight" value={item.volumeWeightValue !== null && item.volumeWeightUnit ? `${exactDecimalLabel(item.volumeWeightValue)} ${item.volumeWeightUnit}` : '—'} /></TableCell>
                <TableCell className="ozon-created-date-cell">{dateLabel(item.sourceCreatedAt)}</TableCell><TableCell><div className="ozon-action-cell"><Button type="button" variant="outline" size="compact" onClick={() => { setSelected(item); setSkuId(item.linkedSku?.id ?? ''); setSkuQuery('') }}>{item.linkedSku ? '查看/修改' : '关联 SKU'}</Button></div></TableCell>
                  </TableRow>)}
                  {!products.length && !loadingProducts && !productsError && <TableRow className="ozon-products-empty-row" data-testid="ozon-products-empty-row"><TableCell colSpan={12}><div className="ozon-products-empty">当前页没有符合条件的商品。首次使用请点击“同步商品”。</div></TableCell></TableRow>}
                </TableBody>
              </Table>
            </div>
            <TableScrollbar rootRef={productsTableBodyScrollRef} label="在线商品表格横向滚动" />
            <OzonProductsVerticalScrollbar rootRef={productsTableBodyScrollRef} />
          </div>
        <PaginationBar aria-label="在线商品列表分页" className="ozon-pagination ozon-pagination-bar">
          <div className="ozon-pagination-start">
            <div className="ozon-page-size-control">
              <span className="ozon-page-size-label">每页</span>
              <Select items={[10, 50, 100].map((value) => ({ value: String(value), label: `${value} 行` }))} value={String(pageSize)} onValueChange={(value) => { if (!value || loadingProducts) return; setPageSize(Number(value)); setCursor(null) }}>
                <SelectTrigger size="compact" aria-label="每页行数" className="ozon-page-size-select"><SelectValue /></SelectTrigger>
                <SelectPopup>{[10, 50, 100].map((value) => <SelectItem key={value} value={String(value)}>{value} 行</SelectItem>)}</SelectPopup>
              </Select>
            </div>
            <span className="ozon-pagination-summary">共 <strong>{totalCount} 个商品</strong> · <strong>{linkedSkuCount} 个关联 SKU</strong></span>
          </div>
          <Pagination aria-label="在线商品页码" className="ozon-pagination-controls">
            <PaginationContent>
              <PaginationItem><PaginationPrevious href="#ozon-products" size="compact" aria-label="上一页" aria-disabled={page <= 1 || loadingProducts || totalCount === 0} tabIndex={page <= 1 || loadingProducts || totalCount === 0 ? -1 : undefined} className={`[&>span]:sr-only ${page <= 1 || loadingProducts || totalCount === 0 ? 'pointer-events-none opacity-50' : ''}`} onClick={(event) => { event.preventDefault(); if (!loadingProducts && page > 1 && totalCount > 0) setCursor(page <= 2 ? null : String((page - 2) * pageSize)) }} /></PaginationItem>
              {paginationItems.map((item, index) => typeof item === 'number'
                ? <PaginationItem key={item}><PaginationLink href="#ozon-products" size="compact" isActive={item === page} aria-label={`第 ${item} 页`} aria-current={item === page ? 'page' : undefined} aria-disabled={loadingProducts || totalCount === 0} tabIndex={loadingProducts || totalCount === 0 ? -1 : undefined} className={loadingProducts || totalCount === 0 ? 'pointer-events-none opacity-50' : undefined} onClick={(event) => { event.preventDefault(); if (!loadingProducts && totalCount > 0) setCursor(item <= 1 ? null : String((item - 1) * pageSize)) }}>{item}</PaginationLink></PaginationItem>
                : <PaginationItem key={`${item}-${index}`}><PaginationEllipsis /></PaginationItem>)}
              <PaginationItem><PaginationNext href="#ozon-products" size="compact" aria-label="下一页" aria-disabled={!nextCursor || loadingProducts || totalCount === 0} tabIndex={!nextCursor || loadingProducts || totalCount === 0 ? -1 : undefined} className={`[&>span]:sr-only ${!nextCursor || loadingProducts || totalCount === 0 ? 'pointer-events-none opacity-50' : ''}`} onClick={(event) => { event.preventDefault(); if (!nextCursor || loadingProducts || totalCount === 0) return; setCursor(nextCursor); window.scrollTo({ top: 0, behavior: 'smooth' }) }} /></PaginationItem>
            </PaginationContent>
          </Pagination>
          <div className="ozon-pagination-end">
            <span className="ozon-sync-status">最近同步：{dateLabel(store.lastSyncedAt)}{store.lastSyncStatus ? ` · ${store.lastSyncStatus === 'succeeded' ? '完成' : store.lastSyncStatus === 'partial' ? '部分完成' : store.lastSyncStatus === 'failed' ? '失败' : '进行中'}` : ''}</span>
            {run?.status === 'running' && <p role="status" className="ozon-sync-note ozon-sync-progress">商品同步进行中：已处理 {run.pageCount} 页、{run.itemCount} 条商品。</p>}
            <span className="ozon-pagination-range">第 {rangeStart}–{rangeEnd} 条，共 {totalCount} 条</span>
          </div>
        </PaginationBar>
        </div>
      </>}
    </> : null}

    <Drawer open={Boolean(selected)} onOpenChange={(open) => { if (!open) { skuQueryRequestRef.current += 1; setLoadingSkus(false); setSelected(null) } }} position="right">
      <DrawerPopup className="ozon-mapping-drawer" showCloseButton>
        <DrawerHeader className="ozon-mapping-header"><DrawerTitle>关联商品SKU</DrawerTitle><DrawerDescription>一个 Ozon 商品最多关联一个当前有效的商品SKU。</DrawerDescription></DrawerHeader>
        <DrawerPanel className="ozon-mapping-panel">
          {selected && <div className="ozon-drawer-content">
            <div className="ozon-drawer-summary">
              <div className="ozon-drawer-summary-title"><span>Ozon 商品</span><strong>{selected.title ?? '商品名称待核验'}</strong></div>
              <dl className="ozon-drawer-summary-grid">
                <div><dt>Ozon 货号</dt><dd>{selected.offerId}</dd></div>
                <div><dt>Ozon 商品 SKU</dt><dd>{selected.ozonSku ?? '—'}</dd></div>
                <div className="ozon-drawer-summary-current"><dt>当前关联</dt><dd>{selected.linkedSku?.code ?? '未关联'}</dd></div>
              </dl>
            </div>
            <Field className="ozon-mapping-search-field"><FieldLabel htmlFor="ozon-sku-search">搜索有效 SKU</FieldLabel><Input id="ozon-sku-search" value={skuQuery} onChange={(event) => setSkuQuery(event.target.value)} placeholder="输入商品名称或 SKU 编码" size="compact" /></Field>
            <div className="ozon-sku-results" aria-busy={loadingSkus}>
              {loadingSkus && <p className="ozon-sku-results-status" role="status">正在加载 SKU…</p>}
              {!loadingSkus && skuQueryError && <div className="ozon-sku-results-error" role="alert"><p>{skuQueryError}</p><Button type="button" variant="outline" size="compact" onClick={() => void loadSkus()}>重试</Button></div>}
              {!loadingSkus && !skuQueryError && skus.length > 0 && <div className="ozon-sku-options" role="radiogroup" aria-label="商品SKU">
                {skus.map((sku) => <label className="ozon-sku-option" key={sku.id}><input type="radio" name="ozon-linked-sku" value={sku.id} checked={skuId === sku.id} onChange={() => setSkuId(sku.id)} /><span><strong>{sku.productName}</strong><small>{sku.productCode} · {sku.code}{skuVariantLabel(sku.variantAttributes) ? ` · ${skuVariantLabel(sku.variantAttributes)}` : ''}</small></span></label>)}
              </div>}
              {!loadingSkus && !skuQueryError && !skus.length && <div className="ozon-sku-results-empty"><strong>{skuQuery.trim() ? '没有找到匹配的 SKU' : '没有可关联的有效 SKU'}</strong><p>{skuQuery.trim() ? '试试商品名称、商品编码或 SKU 编码。' : '请先在商品主数据中创建有效 SKU。'}</p>{skuQuery.trim() && <Button type="button" variant="outline" size="compact" onClick={() => setSkuQuery('')}>清除搜索</Button>}</div>}
            </div>
          </div>}
        </DrawerPanel>
        <DrawerFooter className="ozon-mapping-footer">
          <Button type="button" variant="outline" disabled={savingMap} onClick={() => setSelected(null)} size="compact">取消</Button>
          {selected?.linkedSku && <Button type="button" variant="outline" disabled={savingMap} onClick={() => void unlinkMapping()} size="compact">解除关联</Button>}
          <Button type="button" disabled={!skuId || savingMap} loading={savingMap} onClick={() => void saveMapping()} size="compact">{savingMap ? '保存中…' : '保存关联'}</Button>
        </DrawerFooter>
      </DrawerPopup>
    </Drawer>

    <Dialog open={Boolean(galleryProduct)} onOpenChange={(open) => { if (!open) closeGallery() }}>
      <DialogPopup className="ozon-image-gallery">
        <DialogHeader className="ozon-gallery-header">
          <DialogTitle>{galleryProduct?.title || galleryProduct?.offerId || '商品图片'}</DialogTitle>
          <p className="ozon-gallery-meta">货号：{galleryProduct?.offerId ?? '—'} · Ozon SKU：{galleryProduct?.ozonSku ?? '—'} · 共 {galleryImages.length} 张</p>
        </DialogHeader>
        <DialogPanel className="ozon-gallery-panel">
          <div className="ozon-gallery-layout">
            <section className="ozon-gallery-viewer" aria-label="商品图片预览">
              <div className="ozon-gallery-stage">
                {galleryImages[visibleGalleryIndex]
                  ? <CachedProductImage productId={visibleGalleryIndex === 0 ? galleryProduct?.localImageProductId : null} src={galleryImages[visibleGalleryIndex] ?? null} alt={`商品图片 ${visibleGalleryIndex + 1}，共 ${galleryImages.length} 张`} />
                  : <div className="ozon-gallery-empty">暂无商品图片</div>}
                {galleryImages.length > 1 && <>
                  <Button type="button" variant="outline" size="icon" className="ozon-gallery-previous" aria-label="上一张图片" onClick={() => setGalleryIndex((current) => (current - 1 + galleryImages.length) % galleryImages.length)}><ChevronLeftIcon /></Button>
                  <Button type="button" variant="outline" size="icon" className="ozon-gallery-next" aria-label="下一张图片" onClick={() => setGalleryIndex((current) => (current + 1) % galleryImages.length)}><ChevronRightIcon /></Button>
                </>}
              </div>
              <p className="ozon-gallery-counter" aria-live="polite">第 {galleryImages.length ? visibleGalleryIndex + 1 : 0} / {galleryImages.length} 张</p>
            </section>
            {galleryImages.length > 0 && <div className={`ozon-gallery-thumbnails${galleryImages.length >= 7 ? ' has-many' : ''}`} aria-label="选择商品图片">
              {galleryImages.map((url, index) => {
                const isPrimary = Boolean(galleryProduct?.primaryImageUrl) && url === galleryProduct?.primaryImageUrl
                const imageLabel = isPrimary ? `主图，第 ${index + 1} 张` : `商品图 ${index + 1}，第 ${index + 1} 张`
                return <button key={`${url}-${index}`} type="button" className={`ozon-gallery-thumbnail${index === visibleGalleryIndex ? ' is-selected' : ''}`} aria-label={imageLabel} aria-pressed={index === visibleGalleryIndex} onClick={() => setGalleryIndex(index)}>
                <CachedProductImage productId={isPrimary ? galleryProduct?.localImageProductId : null} src={url} />
                {isPrimary && <span>主图</span>}
              </button>})}
            </div>}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  </section>
}
