import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { CheckIcon, CircleAlertIcon, CopyIcon } from 'lucide-react'
import { Alert, AlertAction, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Drawer, DrawerClose, DrawerDescription, DrawerHeader, DrawerPanel, DrawerPopup, DrawerTitle } from '@/components/ui/drawer'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { LoadingStatus } from '@/components/ui/loading-status'
import { Pagination, PaginationContent, PaginationEllipsis, PaginationItem, PaginationLink, PaginationNext, PaginationPrevious } from '@/components/ui/pagination'
import { PaginationBar } from '@/components/ui/pagination-bar'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsList, TabsTab } from '@/components/ui/tabs'
import { toastManager } from '@/components/ui/toast'
import { Tooltip, TooltipPopup, TooltipTrigger } from '@/components/ui/tooltip'
import { createClientId } from '@/lib/client-id'
import { isDesktopMode } from '@/lib/ipc-client'
import { LatestOrdersRequestGuard } from './latest-orders-request-guard'
import { expectedDeliveryLabel, formatMoney, moneyRows, nonEmptyText, rawSubstatusNames, truncateProductName } from './display'
import '../ozon-shared/ozon-pages.css'
import './ozon-orders.css'

/** 以独立可见轨道映射订单表格的原生横向偏移，避免系统覆盖式滚动条不可见。 */
function OrdersHorizontalScrollbar({ scrollerRef }: { scrollerRef: RefObject<HTMLDivElement | null> }) {
  const [metrics, setMetrics] = useState({ client: 0, scroll: 0, left: 0 })
  const [drag, setDrag] = useState<{ pointer: number } | null>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const scroller = scrollerRef.current?.querySelector<HTMLElement>('[data-slot="table-container"]')
    if (!scroller) return
    const update = () => setMetrics((current) => {
      const next = { client: scroller.clientWidth, scroll: scroller.scrollWidth, left: scroller.scrollLeft }
      return current.client === next.client && current.scroll === next.scroll && current.left === next.left ? current : next
    })
    const observer = new ResizeObserver(update)
    observer.observe(scroller)
    const table = scroller.querySelector<HTMLElement>('table')
    if (table) observer.observe(table)
    scroller.addEventListener('scroll', update, { passive: true })
    update()
    return () => { observer.disconnect(); scroller.removeEventListener('scroll', update) }
  }, [scrollerRef])
  const range = Math.max(0, metrics.scroll - metrics.client)
  const thumbWidth = metrics.scroll > 0 ? Math.max(32, metrics.client * metrics.client / metrics.scroll) : metrics.client
  const travel = Math.max(0, metrics.client - thumbWidth)
  const thumbLeft = range > 0 ? metrics.left / range * travel : 0
  const setOffsetFromPointer = (clientX: number, pointerOffset: number) => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || travel <= 0) return
    const position = Math.max(0, Math.min(travel, clientX - rect.left - pointerOffset))
    const scroller = scrollerRef.current?.querySelector<HTMLElement>('[data-slot="table-container"]')
    if (scroller) scroller.scrollLeft = position / travel * range
  }
  if (range <= 0) return null
  return <div
    ref={trackRef}
    className="ozon-orders-scrollbar"
    role="scrollbar"
    aria-label="订单表格横向滚动"
    aria-orientation="horizontal"
    aria-valuemin={0}
    aria-valuemax={range}
    aria-valuenow={Math.round(metrics.left)}
    tabIndex={0}
    onKeyDown={(event) => {
      const scroller = scrollerRef.current?.querySelector<HTMLElement>('[data-slot="table-container"]')
      if (!scroller) return
      if (event.key === 'ArrowLeft') scroller.scrollLeft -= 40
      else if (event.key === 'ArrowRight') scroller.scrollLeft += 40
      else if (event.key === 'PageUp') scroller.scrollLeft -= metrics.client * 0.9
      else if (event.key === 'PageDown') scroller.scrollLeft += metrics.client * 0.9
      else if (event.key === 'Home') scroller.scrollLeft = 0
      else if (event.key === 'End') scroller.scrollLeft = range
      else return
      event.preventDefault()
    }}
    onPointerDown={(event) => {
      const thumb = event.currentTarget.querySelector<HTMLElement>('.ozon-orders-scrollbar-thumb')
      const thumbRect = thumb?.getBoundingClientRect()
      const pointerOffset = thumbRect && event.target === thumb ? event.clientX - thumbRect.left : thumbWidth / 2
      setDrag({ pointer: pointerOffset })
      event.currentTarget.setPointerCapture(event.pointerId)
      setOffsetFromPointer(event.clientX, pointerOffset)
    }}
    onPointerMove={(event) => { if (drag) setOffsetFromPointer(event.clientX, drag.pointer) }}
    onPointerUp={() => setDrag(null)}
    onPointerCancel={() => setDrag(null)}
  ><span className="ozon-orders-scrollbar-thumb" style={{ width: `${thumbWidth}px`, transform: `translateX(${thumbLeft}px)` }} /></div>
}

type StatusEvent = {
  id: string
  fromRawStatus: string | null
  fromRawSubstatus: string | null
  fromNormalizedStatus: string | null
  toRawStatus: string
  toRawSubstatus: string | null
  toNormalizedStatus: string
  transitionKind?: string
  isRegression: boolean
  observedAt: string
  syncRunId: string
}

type OrderItem = {
  id: string
  offerId: string | null
  ozonSku: string | null
  name: string | null
  quantity: number
  price: string | null
  currencyCode: string | null
  imageUrl?: string | null
  internalSkuCode?: string | null
  internalSku?: { code: string; productName: string } | null
}

type Order = {
  id: string
  postingNumber: string
  orderNumber: string | null
  fulfillmentScheme: 'fbs' | 'rfbs'
  fulfillmentSubtype: 'ozon' | 'non_integrated' | '3pl_tracking' | 'aggregator' | 'hybrid' | 'unknown'
  deliveryMethod: string | null
  trackingNumber: string | null
  destinationCity: string | null
  tplIntegrationType: string | null
  tplProviderId: string | null
  tplProviderName: string | null
  warehouseName: string | null
  rawStatus: string
  rawSubstatus: string | null
  normalizedStatus: string
  observedAt: string
  shipmentDate: string | null
  inProcessAt: string | null
  deliveringDate?: string | null
  estimatedDeliveryFrom?: string | null
  estimatedDeliveryTo?: string | null
  currencyCode: string | null
  productsAmount: string | null
  productsAmounts?: Array<{ currencyCode: string; amount: string }>
  items: OrderItem[]
  requirements: Record<string, unknown> | null
  barcodes: Record<string, unknown> | null
  availableActions: string[]
  cancellationStage: 'before_ship' | 'after_ship' | 'unknown' | null
  cancelReasonId: string | null
  cancellationInitiator: string
  affectCancellationRating: boolean | null
  wasRegressed: boolean
  statusEvents?: StatusEvent[]
  financialData?: { products?: Array<{ commissionAmount?: string | null; currencyCode?: string | null }> }
}

type Store = {
  id: string
  accountName: string
  credentialsConfigured: boolean
  latestRunId: string | null
  lastSyncedAt: string | null
  lastSyncStatus: string | null
  lastSyncPageCount: number | null
  lastSyncItemCount: number | null
  autoSyncEnabled?: boolean
  globalAutoSyncEnabled?: boolean
  orgAutoSyncEnabled?: boolean
  effectiveAutoSyncEnabled?: boolean
  canManageAutoSync?: boolean
  autoSyncIntervalHours?: 1 | 2 | 4
  autoSyncWindowDays?: number
  autoSyncNextDueAt?: string | null
  autoSyncPausedReason?: string | null
  lastAutoSyncAt?: string | null
}
type Run = { runId: string; status: string; pageCount: number; itemCount: number; errorCategory?: string | null }
type LabelCandidate = { postingNumber: string; firstProductSummary: string | null; shipmentDate: string | null }
type OrderTriggerKind = 'posting' | 'detail'
type ActiveOrderTrigger = { postingNumber: string; kind: OrderTriggerKind; element: HTMLButtonElement }

const printedLabelSessionKey = 'ozon-order-printed-labels:v1'

/** 读取当前浏览器标签页的已成功生成货件集合；存储不可用时退化为当前组件内记忆。 */
function readPrintedLabelKeys() {
  try {
    const saved = sessionStorage.getItem(printedLabelSessionKey)
    const parsed: unknown = saved ? JSON.parse(saved) : []
    return new Set(Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : [])
  } catch {
    return new Set<string>()
  }
}

/** 仅保存门店与货件的本地状态标识，不保存标签内容或订单详情。 */
function persistPrintedLabelKeys(keys: Set<string>) {
  try {
    sessionStorage.setItem(printedLabelSessionKey, JSON.stringify([...keys]))
    return true
  } catch {
    return false
  }
}

function printedLabelKey(storeId: string, postingNumber: string) {
  return `${storeId}:${postingNumber}`
}

const tabs = [
  ['all', '全部订单'], ['awaiting_packaging', '待备货'], ['awaiting_deliver', '待发运'], ['shipped', '已发运'], ['delivering', '运输中'],
  ['delivered', '已送达'], ['exception', '争议/异常'], ['cancelled', '已取消'],
] as const
const names: Record<string, string> = {
  awaiting_packaging: '待备货', awaiting_deliver: '待发运', shipped: '已发运', delivering: '运输中', driver_pickup: '揽收中',
  sent_by_seller: '卖家自发货', acceptance_in_progress: '交接中', awaiting_registration: '待登记',
  awaiting_approve: '待确认', delivered: '已送达', arbitration: '仲裁中', client_arbitration: '配送争议',
  not_accepted: '未接收', exception: '争议/异常', cancelled: '已取消', unknown: '未知状态',
}
const variants: Record<string, 'warning' | 'info' | 'secondary' | 'success' | 'error' | 'outline'> = {
  awaiting_packaging: 'warning', awaiting_deliver: 'info', shipped: 'info', delivering: 'info', delivered: 'success',
  exception: 'error', cancelled: 'secondary', unknown: 'outline',
}
const partyName: Record<string, string> = { client: '买家', seller: '卖家', ozon: 'Ozon', unknown: '未知' }
const fulfillmentSubtypeNames: Record<Order['fulfillmentSubtype'], string> = {
  ozon: 'Ozon', non_integrated: '非集成', '3pl_tracking': '3PL 跟踪', aggregator: '聚合履约', hybrid: '混合履约', unknown: '履约类型未知',
}
const requirementNames: Record<string, string> = {
  products_requiring_mandatory_mark: '强制标识（Chestny ZNAK）', products_requiring_gtd: '报关单号（GTD）',
  products_requiring_rnpt: 'RNPT', products_requiring_jw_uin: 'JW UIN',
  products_requiring_country: '原产国', products_requiring_weight: '称重信息',
}

function formatDate(value: string | null | undefined) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(date)
}

/** 单据时间始终按来源标注，系统首次观测时间不会伪装成平台发生时间。 */
function actualHandoffLabel(order: Pick<Order, 'normalizedStatus' | 'observedAt' | 'deliveringDate'>) {
  if (order.deliveringDate) return `平台实际交运时间 ${formatDate(order.deliveringDate)}`
  if (order.normalizedStatus === 'shipped' || order.normalizedStatus === 'delivering') return `系统观测时间 ${formatDate(order.observedAt)}`
  return null
}

/** 预计送达区间逐个包住日期，允许在区间符号处换行但不拆散年月日。 */
function ExpectedDeliveryLabel({ order }: { order: Pick<Order, 'normalizedStatus' | 'estimatedDeliveryFrom' | 'estimatedDeliveryTo'> }) {
  const label = expectedDeliveryLabel(order)
  if (!label) return null
  const [start, end] = label.slice('预计送达 '.length).split(' ~ ')
  return <>{'预计送达 '}<span className="ozon-order-date-token">{start}</span>{end ? <> ~ <span className="ozon-order-date-token">{end}</span></> : null}</>
}

/** 订单表格只展示首件商品摘要；完整名称和内部 SKU 映射仍在详情抽屉。 */
function OrderProductCopy({ item }: { item: OrderItem }) {
  const fullName = nonEmptyText(item.name)
  const displayedName = truncateProductName(fullName)
  return <div className="ozon-order-product-copy">
    <div className="ozon-order-product-line-offer"><span className="ozon-order-product-qty">{item.quantity ?? 0} *</span><span className="ozon-order-product-offer">{nonEmptyText(item.offerId) ?? '—'}</span></div>
    <div className="ozon-order-product-name" title={fullName && displayedName !== fullName ? fullName : undefined}>{displayedName}</div>
    <small className="ozon-order-product-sku">Ozon SKU {nonEmptyText(item.ozonSku) ?? '—'}</small>
  </div>
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin', ...init, headers: { 'Content-Type': 'application/json', ...init?.headers } })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : `http_${response.status}`)
  return body as T
}

const friendlyErrors: Record<string, string> = {
  not_authorized: '当前组织未向你开放订单查看权限。',
  channel_credential_storage_unavailable: '该门店没有可用凭证，请联系组织 Admin 检查门店连接。',
  channel_ozon_credentials_rejected: 'Ozon 凭证无效，请联系组织 Admin 检查门店连接。',
  channel_ozon_permission_insufficient: '当前 Ozon API Key 缺少订单读取权限，请联系组织 Admin 检查门店授权。',
  channel_ozon_subscription_unavailable: '当前 Ozon 订阅暂不支持此订单接口，请联系组织 Admin 检查门店权限。',
  channel_ozon_access_restricted: 'Ozon 限制了此 API Key 的访问，请联系组织 Admin 检查授权设置。',
  channel_ozon_rate_limited: 'Ozon 请求频率受限，请稍后重试。',
  channel_ozon_challenge_redirect_rejected: 'Ozon 安全校验未能完成，请稍后重试；若问题持续，请联系管理员。',
  channel_ozon_redirect_rejected: 'Ozon 返回了无法安全处理的跳转，请稍后重试；若问题持续，请联系管理员。',
  channel_ozon_unavailable: '暂时无法连接 Ozon，请稍后重试。',
  channel_ozon_timeout: '连接 Ozon 超时，请稍后重试。',
  channel_ozon_request_rejected: 'Ozon 暂时无法处理此请求，请检查门店权限后重试。',
  channel_ozon_invalid_response: 'Ozon 返回的数据暂时无法读取，请稍后重试。',
  ozon_package_label_not_ready: '该订单标签尚未生成；Ozon 通常在备货后约 1 分钟内生成，请稍后再试。',
  ozon_package_label_pending: 'Ozon 正在生成标签，请稍后重试。',
  ozon_package_label_task_failed: 'Ozon 暂时无法生成物流便签，请稍后重试。',
  ozon_package_label_status_invalid: '订单当前状态不可打印便签，请同步最新状态后重试。',
  ozon_package_label_candidate_limit: '待发运订单过多，暂时无法一次加载完整清单，请缩小范围后重试。',
  ozon_package_label_invalid_input: '打印选择无效，请刷新页面后重试。',
  ozon_package_label_invalid_response: 'Ozon 返回的标签暂时无法读取，请稍后重试。',
  ozon_package_label_task_invalid_response: 'Ozon 返回了无法对应的标签任务，请稍后重试。',
  ozon_package_label_download_failed: '标签文件下载失败，请稍后重试。',
  ozon_package_label_size_limit_exceeded: '标签文件超过安全大小限制，请联系管理员。',
  ozon_package_label_redirect_rejected: 'Ozon 标签文件返回了不安全的跳转，已停止下载。',
  ozon_package_label_download_url_rejected: 'Ozon 标签文件来源未获授权，已停止下载。',
  ozon_orders_sync_in_progress: '该门店已有订单同步任务正在进行。',
  ozon_orders_interrupted: '订单同步中断，已保留此前读取的订单；请稍后重新同步。',
  ozon_orders_sync_failed: '订单同步未能完成，请稍后重试。',
  ozon_orders_detail_unavailable: '部分订单详情暂时无法读取；已保留此前保存的数据。',
  ozon_orders_status_conflict: 'Ozon 返回的订单状态暂不一致，请稍后重试。',
  ozon_orders_invalid_response: 'Ozon 返回的订单数据无法读取，请稍后重试。',
  ozon_orders_pagination_invalid: '订单分页结果异常，请稍后重试。',
  ozon_orders_invalid_input: '订单同步参数无效，请刷新页面后重试。',
  service_unavailable: '服务暂时不可用，请稍后重试。',
}
function errorText(error: unknown) {
  const code = error instanceof Error ? error.message : ''
  if (friendlyErrors[code]) return friendlyErrors[code]!
  const safeCode = /^(?:channel_ozon|ozon_orders|ozon_package_label)_[a-z0-9_]{1,80}$/.test(code) ? code : null
  return `读取或同步订单失败，请稍后重试。${safeCode ? `（错误码：${safeCode}）` : ''}`
}
function rawStatusLabel(status: string, substatus: string | null) {
  return `${names[status] ?? '未知状态'}${substatus && rawSubstatusNames[substatus] ? ` · ${rawSubstatusNames[substatus]}` : ''}`
}
/** 已发运列表优先呈现用户能理解的交接阶段，避免原码重复或误标为运输中。 */
function orderStatusSubline(order: Pick<Order, 'rawStatus' | 'rawSubstatus'>) {
  if (order.rawStatus === 'awaiting_deliver' && order.rawSubstatus === 'posting_in_carriage') return '已发运 · 发往集运仓'
  if (order.rawStatus === 'acceptance_in_progress' && order.rawSubstatus === 'posting_acceptance_in_progress') return '交接验收中'
  return rawStatusLabel(order.rawStatus, order.rawSubstatus)
}
function fulfillmentLabel(order: Pick<Order, 'fulfillmentScheme' | 'fulfillmentSubtype'>) {
  const subtype = fulfillmentSubtypeNames[order.fulfillmentSubtype]
  return subtype && order.fulfillmentSubtype !== 'unknown'
    ? `${order.fulfillmentScheme === 'rfbs' ? 'rFBS' : 'FBS'} · ${subtype}`
    : order.fulfillmentScheme === 'rfbs' ? 'rFBS' : 'FBS'
}
function cancellationStageLabel(stage: Order['cancellationStage']) {
  if (stage === 'before_ship') return '发运前取消'
  if (stage === 'after_ship') return '发运后取消'
  return '未知（Ozon 未返回阶段标记）'
}
function destinationCityLabel(value: string | null) {
  return value && !/[\u0400-\u04ff]/u.test(value) ? value : null
}
/** 图片缺失或加载失败时仍占用固定 48×64 布局；列表额外商品数叠在缩略图角落。 */
function ProductThumbnail({ item, additionalCount = 0 }: { item: OrderItem; additionalCount?: number }) {
  const [failedImageUrl, setFailedImageUrl] = useState<string | null>(null)
  const imageFailed = item.imageUrl !== null && item.imageUrl !== undefined && failedImageUrl === item.imageUrl
  return <span className="ozon-order-thumbnail-wrap">
    {item.imageUrl && !imageFailed
      ? <img className="ozon-order-thumbnail" src={item.imageUrl} alt="" onError={() => setFailedImageUrl(item.imageUrl ?? null)} />
      : <span className="ozon-order-thumbnail ozon-order-thumbnail-placeholder" aria-hidden="true" />}
    {additionalCount > 0 && <span className="ozon-order-thumbnail-count" aria-label={`另有 ${additionalCount} 种商品`}>+{additionalCount}</span>}
  </span>
}
function requirementRows(requirements: Record<string, unknown>) {
  return Object.entries(requirements).flatMap(([key, value]) => {
    if (Array.isArray(value)) {
      return value.length ? [{ label: requirementNames[key] ?? key, skus: value.map(String).join('、') }] : []
    }
    if (typeof value === 'boolean' && value) return [{ label: requirementNames[key] ?? key, skus: '适用于此货件' }]
    return []
  })
}

export function OzonOrdersFeature({ organizationId }: { organizationId: string }) {
  const desktopMode = isDesktopMode()
  const [stores, setStores] = useState<Store[]>([])
  const [storeId, setStoreId] = useState('')
  const [status, setStatus] = useState('awaiting_packaging')
  const [query, setQuery] = useState('')
  const [days, setDays] = useState(30)
  const [limit, setLimit] = useState(10)
  const [cursor, setCursor] = useState('0')
  const [orders, setOrders] = useState<Order[]>([])
  const [counts, setCounts] = useState<Record<string, number>>({})
  const [total, setTotal] = useState(0)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [selected, setSelected] = useState<Order | null>(null)
  const [loading, setLoading] = useState(true)
  const [storesLoaded, setStoresLoaded] = useState(false)
  const [error, setError] = useState('')
  const [detailError, setDetailError] = useState('')
  const [run, setRun] = useState<Run | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [autoSyncSaving, setAutoSyncSaving] = useState(false)
  const [copiedPosting, setCopiedPosting] = useState(false)
  const [labelDialogOpen, setLabelDialogOpen] = useState(false)
  const [labelCandidates, setLabelCandidates] = useState<LabelCandidate[]>([])
  const [labelTotalCount, setLabelTotalCount] = useState(0)
  const [selectedLabelNumbers, setSelectedLabelNumbers] = useState<string[]>([])
  const [labelCandidatesLoading, setLabelCandidatesLoading] = useState(false)
  const [labelCandidatesError, setLabelCandidatesError] = useState('')
  const [labelSelectionNotice, setLabelSelectionNotice] = useState('')
  const [labelBusy, setLabelBusy] = useState(false)
  const [labelPreviewUrl, setLabelPreviewUrl] = useState<string | null>(null)
  const [labelPreviewName, setLabelPreviewName] = useState('ozon-labels.pdf')
  const [labelPreviewError, setLabelPreviewError] = useState('')
  const [labelPreviewOpen, setLabelPreviewOpen] = useState(false)
  const [labelPreviewLoading, setLabelPreviewLoading] = useState(false)
  const lastLabelRequest = useRef<{ postingNumbers: string[]; batch: boolean; postingNumberForBusy?: string } | null>(null)
  const [activeLabelPosting, setActiveLabelPosting] = useState<string | null>(null)
  const [printedLabelKeys, setPrintedLabelKeys] = useState(readPrintedLabelKeys)
  const labelBusyRef = useRef(false)
  const copyTimer = useRef<number | null>(null)
  const storeIdRef = useRef(storeId)
  // 详情请求带递增序号：抽屉关闭或切换订单后，迟到的响应不得把已关闭的抽屉重新打开，也不得覆盖新订单。
  const detailRequestRef = useRef(0)
  // 查询键变化时立即使旧请求与旧回调失效，刷新请求只能提交当前门店和筛选条件的结果。
  const ordersRequestGuard = useRef<LatestOrdersRequestGuard | null>(null)
  if (!ordersRequestGuard.current) ordersRequestGuard.current = new LatestOrdersRequestGuard()
  // Keep the current trigger identity so focus can follow a row button recreated by a list refresh.
  const orderTriggerRefs = useRef(new Map<string, HTMLButtonElement>())
  const orderTriggerCallbacks = useRef(new Map<string, (element: HTMLButtonElement | null) => void>())
  const activeOrderTriggerRef = useRef<ActiveOrderTrigger | null>(null)
  const wasSelectedOpenRef = useRef(false)
  const orderDetailPopupRef = useRef<HTMLDivElement | null>(null)
  const ordersTableRegionRef = useRef<HTMLDivElement>(null)
  const ordersTableBodyScrollRef = useRef<HTMLDivElement>(null)
  const orgQuery = `organizationId=${encodeURIComponent(organizationId)}`
  const ordersRequestKey = JSON.stringify([organizationId, storeId, status, query, cursor, limit])
  ordersRequestGuard.current.setCurrentKey(ordersRequestKey)
  const store = stores.find((item) => item.id === storeId)
  const totalOrders = useMemo(() => Object.values(counts).reduce((sum, count) => sum + count, 0), [counts])
  const currentPage = Math.floor(Number(cursor) / limit) + 1
  const pageCount = Math.max(1, Math.ceil(total / limit))
  // 与在线商品列表保持一致：最多展示五个连续页码，并用省略号收起远端页码。
  const paginationItems = useMemo(() => {
    if (pageCount <= 5) return Array.from({ length: pageCount }, (_, index) => index + 1)
    if (currentPage <= 3) return [1, 2, 3, 4, 'ellipsis', pageCount] as const
    if (currentPage >= pageCount - 2) return [1, 'ellipsis', pageCount - 3, pageCount - 2, pageCount - 1, pageCount] as const
    return [1, 'ellipsis', currentPage - 1, currentPage, currentPage + 1, 'ellipsis', pageCount] as const
  }, [currentPage, pageCount])

  useEffect(() => { storeIdRef.current = storeId }, [storeId])
  useEffect(() => () => { if (copyTimer.current !== null) window.clearTimeout(copyTimer.current) }, [])

  /** 表头与正文各自拥有横向滚动容器；滚动及尺寸变化时保持相同横向偏移。 */
  const syncOrdersHeaderScroll = useCallback(() => {
    const region = ordersTableRegionRef.current
    const bodyScroller = ordersTableBodyScrollRef.current?.querySelector<HTMLElement>('[data-slot="table-container"]')
    const headerScroller = region?.querySelector<HTMLElement>('.ozon-orders-table-sticky-header [data-slot="table-container"]')
    if (!bodyScroller || !headerScroller) return
    headerScroller.scrollLeft = bodyScroller.scrollLeft
  }, [])

  useEffect(() => {
    const region = ordersTableRegionRef.current
    const bodyScroller = ordersTableBodyScrollRef.current?.querySelector<HTMLElement>('[data-slot="table-container"]')
    const headerScroller = region?.querySelector<HTMLElement>('.ozon-orders-table-sticky-header [data-slot="table-container"]')
    if (!region || !bodyScroller || !headerScroller) return
    const resizeObserver = new ResizeObserver(syncOrdersHeaderScroll)
    resizeObserver.observe(region)
    resizeObserver.observe(bodyScroller)
    resizeObserver.observe(headerScroller)
    window.addEventListener('resize', syncOrdersHeaderScroll)
    syncOrdersHeaderScroll()
    return () => {
      resizeObserver.disconnect()
      window.removeEventListener('resize', syncOrdersHeaderScroll)
    }
  }, [orders, syncOrdersHeaderScroll])

  function reconnectRun(activeStore: Store | undefined) {
    if (activeStore?.latestRunId && activeStore.lastSyncStatus === 'running') {
      setRun({ runId: activeStore.latestRunId, status: 'running', pageCount: activeStore.lastSyncPageCount ?? 0, itemCount: activeStore.lastSyncItemCount ?? 0 })
      setSyncing(true)
    } else {
      setRun(null)
      setSyncing(false)
    }
  }

  const loadStores = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const response = await api<{ stores: Store[] }>(`/api/ozon/orders/stores?${orgQuery}`)
      setStores(response.stores)
      const activeStore = response.stores.find((item) => item.id === storeIdRef.current)
        ?? response.stores.find((item) => item.latestRunId && item.lastSyncStatus === 'running')
        ?? response.stores[0]
      setStoreId(activeStore?.id ?? '')
      reconnectRun(activeStore)
    } catch (loadError) {
      setError(errorText(loadError))
    } finally {
      setStoresLoaded(true)
      setLoading(false)
    }
  }, [orgQuery])

  const updateOrganizationAutoSync = useCallback(async (enabled: boolean) => {
    setAutoSyncSaving(true)
    try {
      await api(`/api/organizations/${organizationId}/ozon-order-sync-settings`, { method: 'PUT', body: JSON.stringify({ enabled }) })
      await loadStores()
      toastManager.add({
        title: enabled ? '本组织自动同步已开启' : '本组织自动同步已关闭',
        description: `${enabled ? '本组织全部活跃且有有效凭证的 Ozon 门店将在后续调度中同步' : '本组织门店将不再启动自动同步'}；不影响其他组织。`,
        type: 'success',
      })
    } catch {
      toastManager.add({ title: '无法更新本组织自动同步设置', description: '请检查组织权限或稍后重试。', type: 'error' })
    } finally {
      setAutoSyncSaving(false)
    }
  }, [loadStores, organizationId])

  const loadOrders = useCallback(async () => {
    const guard = ordersRequestGuard.current!
    const requestId = guard.begin(ordersRequestKey)
    if (requestId === null) return
    if (!storeId) {
      setOrders([])
      setCounts({})
      setTotal(0)
      setNextCursor(null)
      setLoading(false)
      return
    }
    setLoading(true)
    setError('')
    try {
      const params = new URLSearchParams({ organizationId, status, q: query, cursor, limit: String(limit) })
      const response = await api<{ orders: Order[]; counts: Record<string, number>; totalCount: number; nextCursor: string | null }>(`/api/ozon/stores/${storeId}/orders?${params}`)
      if (!guard.isCurrent(ordersRequestKey, requestId)) return
      setOrders(response.orders)
      setCounts(response.counts)
      setTotal(response.totalCount)
      setNextCursor(response.nextCursor)
    } catch (loadError) {
      if (!guard.isCurrent(ordersRequestKey, requestId)) return
      setError(errorText(loadError))
    } finally {
      if (guard.isCurrent(ordersRequestKey, requestId)) setLoading(false)
    }
  }, [ordersRequestKey, storeId, organizationId, status, query, cursor, limit])

  useEffect(() => { void loadStores() }, [loadStores])
  useEffect(() => { void loadOrders() }, [loadOrders])

  const loadSelectedDetail = useCallback(async (order: Order) => {
    const requestId = ++detailRequestRef.current
    setDetailError('')
    try {
      const response = await api<{ order: Order }>(`/api/ozon/stores/${storeId}/orders/${encodeURIComponent(order.postingNumber)}?${orgQuery}`)
      if (requestId !== detailRequestRef.current) return
      // 仅当抽屉仍停留在同一货件号时合并详情，关闭后响应的请求一律丢弃。
      setSelected((current) => current?.postingNumber === order.postingNumber ? response.order : current)
    } catch (loadError) {
      if (requestId !== detailRequestRef.current) return
      setDetailError(errorText(loadError))
    }
  }, [storeId, orgQuery])

  async function openLabelBatchDialog() {
    if (!store || status !== 'awaiting_deliver' || labelBusyRef.current) return
    const requestedStoreId = store.id
    setLabelDialogOpen(true)
    setLabelCandidatesLoading(true)
    setLabelCandidatesError('')
    setLabelSelectionNotice('')
    setLabelCandidates([])
    setSelectedLabelNumbers([])
    try {
      const response = await api<{ candidates: LabelCandidate[]; totalCount: number }>(
        `/api/ozon/stores/${requestedStoreId}/orders/label-candidates?${orgQuery}`,
      )
      if (storeIdRef.current !== requestedStoreId) return
      setLabelCandidates(response.candidates)
      setLabelTotalCount(response.totalCount)
      const initialSelection = response.candidates.slice(0, 20).map((candidate) => candidate.postingNumber)
      setSelectedLabelNumbers(initialSelection)
      if (response.totalCount > 20) setLabelSelectionNotice('单次最多打印 20 张，已为您选中前 20 张；可取消勾选后选择其他货件。')
    } catch (loadError) {
      setLabelCandidatesError(errorText(loadError))
    } finally {
      setLabelCandidatesLoading(false)
    }
  }

  function changeLabelSelection(postingNumber: string, checked: boolean) {
    setLabelSelectionNotice('')
    if (checked && !selectedLabelNumbers.includes(postingNumber) && selectedLabelNumbers.length >= 20) {
      setLabelSelectionNotice('单次最多打印 20 张，请先取消勾选一张货件。')
      return
    }
    setSelectedLabelNumbers((current) => {
      if (!checked) return current.filter((value) => value !== postingNumber)
      if (current.includes(postingNumber)) return current
      return [...current, postingNumber]
    })
  }

  async function printLabels(postingNumbers: string[], batch: boolean, postingNumberForBusy?: string) {
    if (!store || postingNumbers.length < 1 || postingNumbers.length > 20 || labelBusyRef.current) return
    labelBusyRef.current = true
    setLabelBusy(true)
    setActiveLabelPosting(postingNumberForBusy ?? null)
    if (batch) setLabelCandidatesError('')

    lastLabelRequest.current = { postingNumbers, batch, postingNumberForBusy }
    setLabelPreviewOpen(true)
    setLabelPreviewLoading(true)
    setLabelPreviewError('')
    setLabelPreviewUrl(null)
    try {
      const response = await fetch(`/api/ozon/stores/${store.id}/orders/labels?${orgQuery}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ postingNumbers }),
      })
      if (!response.ok) {
        const failure = await response.json().catch(() => ({})) as { error?: unknown }
        throw new Error(typeof failure.error === 'string' ? failure.error : `http_${response.status}`)
      }
      if (!response.headers.get('content-type')?.toLowerCase().includes('application/pdf')) {
        throw new Error('ozon_package_label_invalid_response')
      }
      const blob = await response.blob()
      const prefix = new Uint8Array(await blob.slice(0, 4).arrayBuffer())
      if (String.fromCharCode(...prefix) !== '%PDF') throw new Error('ozon_package_label_invalid_response')
      // 只有完整收到并校验 PDF 后才更新行内状态；请求失败、响应类型错误或无效 PDF 都保持未打印态。
      const nextPrintedLabelKeys = new Set(printedLabelKeys)
      for (const postingNumber of postingNumbers) nextPrintedLabelKeys.add(printedLabelKey(store.id, postingNumber))
      setPrintedLabelKeys(nextPrintedLabelKeys)
      persistPrintedLabelKeys(nextPrintedLabelKeys)
      const disposition = response.headers.get('content-disposition') ?? ''
      const filename = disposition.match(/filename="?([^";]+)"?/i)?.[1]
      setLabelPreviewName(filename && /^[\w.-]+\.pdf$/i.test(filename) ? filename : 'ozon-labels.pdf')
      setLabelPreviewUrl(URL.createObjectURL(blob))
      if (batch) setLabelDialogOpen(false)
    } catch (printError) {
      const message = errorText(printError)
      setLabelPreviewError(message)
      // 非批量打印只在预览弹窗内提示，避免与弹窗内错误重复弹出 toast；批量打印在弹窗列表中保留错误。
      if (batch) setLabelCandidatesError(message)
      if (message.includes('标签尚未生成') || message.includes('状态不可打印')) void loadOrders()
    } finally {
      setLabelPreviewLoading(false)
      labelBusyRef.current = false
      setLabelBusy(false)
      setActiveLabelPosting(null)
    }
  }

  useEffect(() => () => { if (labelPreviewUrl) URL.revokeObjectURL(labelPreviewUrl) }, [labelPreviewUrl])

  /** 预览弹窗内的重试沿用上一次请求参数，确保用户不必重新选择货件。 */
  function retryLabelPrint() {
    const request = lastLabelRequest.current
    if (request) void printLabels(request.postingNumbers, request.batch, request.postingNumberForBusy)
  }

  /** 关闭预览弹窗并清空已生成的 Blob 引用，避免旧预览在下次打开时闪现。 */
  function closeLabelPreview() {
    setLabelPreviewOpen(false)
    setLabelPreviewUrl(null)
    setLabelPreviewError('')
  }

  function getOrderTriggerRef(postingNumber: string, kind: OrderTriggerKind) {
    const key = `${postingNumber}:${kind}`
    let callback = orderTriggerCallbacks.current.get(key)
    if (!callback) {
      callback = (element) => {
        if (element) orderTriggerRefs.current.set(key, element)
        else orderTriggerRefs.current.delete(key)
      }
      orderTriggerCallbacks.current.set(key, callback)
    }
    return callback
  }

  function openOrderDetail(order: Order, kind: OrderTriggerKind, trigger: HTMLButtonElement) {
    activeOrderTriggerRef.current = { postingNumber: order.postingNumber, kind, element: trigger }
    setSelected(order)
  }

  const resolveOrderTrigger = useCallback(() => {
    const active = activeOrderTriggerRef.current
    if (!active) return null
    if (active.element.isConnected) return active.element
    const current = orderTriggerRefs.current.get(`${active.postingNumber}:${active.kind}`)
    return current?.isConnected ? current : null
  }, [])

  /** 关闭详情抽屉后强制把焦点交还给对应触发按钮，覆盖列表刷新替换旧按钮引用的情况。 */
  function restoreOrderDetailFocus() {
    const trigger = resolveOrderTrigger()
    if (trigger && document.activeElement !== trigger) trigger.focus({ preventScroll: true })
  }

  /** 统一关闭详情抽屉并立即作废在途详情请求，避免焦点返还后又被迟到响应复活。 */
  function closeOrderDetail() {
    detailRequestRef.current += 1
    setSelected(null)
    setDetailError('')
  }

  /** 在 Drawer 真实卸载并解除 inert 后返焦，避免固定帧数早于关闭动画结束。 */
  useEffect(() => {
    let cancelled = false
    if (selected) {
      wasSelectedOpenRef.current = true
      return
    }
    if (!wasSelectedOpenRef.current) return
    wasSelectedOpenRef.current = false

    const tryRestore = () => {
      if (cancelled || wasSelectedOpenRef.current) return
      const current = document.activeElement
      const stillInDrawer = Boolean(current?.closest('[data-slot="drawer-popup"]'))
      if (current && current !== document.body && !stillInDrawer) return
      if (orderDetailPopupRef.current?.isConnected) return
      const trigger = resolveOrderTrigger()
      if (!trigger?.isConnected) return
      let blocked = false
      for (let node: HTMLElement | null = trigger; node; node = node.parentElement) {
        if (node.inert || node.getAttribute('aria-hidden') === 'true') {
          blocked = true
          break
        }
      }
      if (stillInDrawer || blocked) return
      trigger.focus({ preventScroll: true })
      if (document.activeElement === trigger) observer.disconnect()
    }

    const observer = new MutationObserver(tryRestore)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['inert', 'aria-hidden'],
    })
    tryRestore()
    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [selected, resolveOrderTrigger])

  useEffect(() => {
    if (!selected) {
      detailRequestRef.current += 1
      return
    }
    void loadSelectedDetail(selected)
  // Reload details when the selected posting or store changes, but not on each detail response.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.postingNumber, storeId])

  useEffect(() => {
    if (!run || run.status !== 'running') return
    const timer = window.setTimeout(async () => {
      try {
        const response = await api<{ run: { status: string; page_count: number; item_count: number; error_category: string | null } }>(`/api/ozon/order-sync-runs/${run.runId}?${orgQuery}`)
        const updated = { ...run, status: response.run.status, pageCount: Number(response.run.page_count), itemCount: Number(response.run.item_count), errorCategory: response.run.error_category }
        setRun(updated)
        if (response.run.status !== 'running') {
          setSyncing(false)
          await loadStores()
          await loadOrders()
          const partial = response.run.status === 'partial'
          const failed = response.run.status === 'failed'
          const title = failed ? '订单同步失败' : partial ? '订单同步部分完成' : '订单同步完成'
          const description = failed
            ? errorText(new Error(response.run.error_category ?? ''))
            : partial ? '已保留成功页数据；部分订单暂未更新，请稍后重试。' : `本次处理 ${response.run.item_count} 笔订单。`
          toastManager.add({ title, description, type: failed || partial ? 'error' : 'success' })
        }
      } catch {
        setSyncing(false)
        toastManager.add({ title: '无法读取同步进度', description: '订单同步状态暂时不可用，请刷新后查看已保存订单。', type: 'error' })
      }
    }, 900)
    return () => window.clearTimeout(timer)
  }, [run, orgQuery, loadStores, loadOrders])

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedPosting(true)
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopiedPosting(false), 2000)
    } catch {
      toastManager.add({ title: '复制失败', description: '请手动选择并复制文本。', type: 'error' })
    }
  }

  async function startSync() {
    if (!store) return
    setSyncing(true)
    try {
      const response = await api<{ run: Run }>(`/api/ozon/stores/${store.id}/orders/sync?${orgQuery}`, {
        method: 'POST', headers: { 'Idempotency-Key': createClientId() }, body: JSON.stringify({ windowDays: days }),
      })
      setRun(response.run)
      if (response.run.status !== 'running') {
        setSyncing(false)
        await loadOrders()
      }
    } catch (syncError) {
      setSyncing(false)
      toastManager.add({ title: '无法启动订单同步', description: errorText(syncError), type: 'error' })
    }
  }

  const ordersHeading = <header data-testid="ozon-orders-page-heading"><h1 className="sr-only">订单管理</h1></header>
  const ordersActions = <div className="ozon-page-actions ozon-orders-actions">
    {status === 'awaiting_deliver' && <Button variant="outline" className="ozon-label-toolbar-button" disabled={labelBusy || !store?.credentialsConfigured} onClick={() => void openLabelBatchDialog()} size="compact">批量打印便签</Button>}
    <Button loading={syncing} disabled={syncing || !store?.credentialsConfigured} onClick={() => void startSync()} size="compact">{syncing ? '正在同步…' : '同步订单'}</Button>
  </div>

  if (loading && !storesLoaded && !error) return <section className="ozon-orders-page ozon-page" data-testid="ozon-orders-workbench" aria-label="Ozon 订单管理"><h1 className="sr-only">订单管理</h1><LoadingStatus>正在读取当前组织的 Ozon 门店…</LoadingStatus></section>
  if (error === '当前组织未向你开放订单查看权限。') return <section className="ozon-orders-page ozon-page" data-testid="ozon-orders-workbench" aria-label="Ozon 订单管理">{ordersHeading}<section className="ozon-orders-no-access" role="alert"><h2>无权查看订单</h2><p>{error}</p></section></section>
  if (error && !stores.length) return <section className="ozon-orders-page ozon-page" data-testid="ozon-orders-workbench" aria-label="Ozon 订单管理">{ordersHeading}<div role="alert" className="ozon-orders-error"><p>{error}</p><Button variant="outline" onClick={() => void loadStores()} size="compact">重试</Button></div></section>
  if (!stores.length) return <section className="ozon-orders-page ozon-page" data-testid="ozon-orders-workbench" aria-label="Ozon 订单管理">{ordersHeading}<section className="ozon-orders-empty"><p>尚未添加 Ozon 门店，请前往桌面设置添加门店凭据。</p></section></section>

  const requirements = selected?.requirements ? requirementRows(selected.requirements) : []
  const orderTableColumns = <colgroup>
    <col className="ozon-orders-column-id" /><col className="ozon-orders-column-product" /><col className="ozon-orders-column-status" />
    <col className="ozon-orders-column-money" /><col className="ozon-orders-column-delivery" /><col className="ozon-orders-column-time" /><col className="ozon-orders-column-actions" />
  </colgroup>
  const autoSyncStatus = !store?.globalAutoSyncEnabled
    ? '自动同步：平台已关闭'
    : !store.orgAutoSyncEnabled
      ? '自动同步：已关闭'
    : store.autoSyncPausedReason === 'credentials_rejected'
      ? '自动同步：已暂停（凭证失效）'
      : store.autoSyncPausedReason === 'repeated_temporary_failure'
        ? '自动同步：已暂停（连续失败）'
        : !store.credentialsConfigured
          ? '自动同步：未生效（无凭证）'
          : `自动同步：已开启 · 每 ${store.autoSyncIntervalHours ?? 2} 小时`
  const isLastRunAutomatic = Boolean(store?.lastAutoSyncAt && store.lastSyncedAt === store.lastAutoSyncAt)

  return <section className="ozon-orders-page ozon-page" data-testid="ozon-orders-workbench" aria-label="Ozon 订单管理">
    <header className="ozon-orders-topbar" data-testid="ozon-orders-page-heading">
      <h1 className="sr-only">订单管理</h1>
      <Tabs className="ozon-orders-tabs" value={status} onValueChange={(value) => { setStatus(value); setCursor('0') }}><div className="ozon-orders-tabs-scroll"><TabsList size="compact" aria-label="订单状态">{tabs.map(([key, label]) => <TabsTab key={key} value={key} size="compact">{label} <Badge variant="secondary" className="ml-1 min-w-[2ch] justify-center tabular-nums">{key === 'all' ? totalOrders : counts[key] ?? 0}</Badge></TabsTab>)}{(counts.unknown ?? 0) > 0 && <TabsTab key="unknown" value="unknown" size="compact">未知状态 <Badge variant="secondary" className="ml-1 min-w-[2ch] justify-center tabular-nums">{counts.unknown}</Badge></TabsTab>}</TabsList></div></Tabs>
      {ordersActions}
    </header>
    {!store?.credentialsConfigured && <p role="status" className="ozon-orders-note">当前门店未配置有效凭据，请前往桌面设置更新连接信息。</p>}
    {!desktopMode && store?.autoSyncPausedReason && <p role="status" className="ozon-orders-note">当前门店自动同步已暂停（{store.autoSyncPausedReason === 'credentials_rejected' ? '凭证失效' : '连续失败'}）；更新凭证或手动同步成功后自动恢复。</p>}
    <div className="ozon-orders-toolbar ozon-filter-row">
      <div className="ozon-orders-fields">
        <Field><FieldLabel>门店</FieldLabel><Select items={Object.fromEntries(stores.map((item) => [item.id, item.accountName]))} value={storeId} onValueChange={(value) => { setStoreId(value); setQuery(''); setCursor('0'); setOrders([]); setCounts({}); setTotal(0); closeOrderDetail(); reconnectRun(stores.find((item) => item.id === value)) }}><SelectTrigger aria-label="门店" className="ozon-orders-store-trigger" size="compact"><SelectValue placeholder="选择门店" /></SelectTrigger><SelectContent>{stores.map((item) => <SelectItem key={item.id} value={item.id}>{item.accountName}</SelectItem>)}</SelectContent></Select></Field>
        <Field><FieldLabel>搜索订单</FieldLabel><Input aria-label="搜索订单" value={query} placeholder="货件号、订单号、物流单号、货号或 SKU" onChange={(event) => { setQuery(event.target.value); setCursor('0') }} size="compact" /></Field>
        <Field className="ozon-orders-period-field"><FieldLabel>同步周期</FieldLabel><div className="ozon-orders-period-controls"><Select items={[7, 30, 90, 180, 365].map((value) => ({ value: String(value), label: `${value} 天` }))} value={String(days)} onValueChange={(value) => setDays(Number(value))}><SelectTrigger aria-label="同步周期" size="compact"><SelectValue /></SelectTrigger><SelectContent>{[7, 30, 90, 180, 365].map((value) => <SelectItem key={value} value={String(value)}>{value} 天</SelectItem>)}</SelectContent></Select><Button variant="outline" onClick={() => { setQuery(''); setStatus('awaiting_packaging'); setCursor('0') }} size="compact">清除筛选</Button></div></Field>
      </div>
      {!desktopMode && <div className={`ozon-auto-sync-control${store.autoSyncPausedReason ? ' is-paused' : ''}`} title={!store.globalAutoSyncEnabled
        ? `平台管理员暂未开启，本组织设置（${store.orgAutoSyncEnabled ? '已开启' : '已关闭'}）已保留，平台开启后自动生效`
        : store.canManageAutoSync ? '设置作用于本组织全部活跃且有有效凭证的 Ozon 门店，不影响其他组织。' : '需组织管理员操作'}>
        <span className="ozon-auto-sync-status" role="status" aria-label={autoSyncStatus}>{autoSyncStatus}</span>
        <Switch aria-label="本组织自动同步" checked={Boolean(store.orgAutoSyncEnabled)} disabled={!store.globalAutoSyncEnabled || !store.canManageAutoSync || autoSyncSaving} onCheckedChange={(enabled) => void updateOrganizationAutoSync(enabled)} />
      </div>}
    </div>

    {error && <div role="alert" className="ozon-orders-error"><p>{error}</p><Button variant="outline" onClick={() => void loadOrders()} size="compact">重试</Button></div>}
    <div className="ozon-orders-table-frame ozon-pages-table-frame" aria-busy={loading}>
      <div className="ozon-orders-table-region" ref={ordersTableRegionRef}>
        <div className="ozon-orders-table-sticky-header" data-testid="ozon-orders-table-sticky-header">
          <Table aria-label="Ozon 订单清单列标题" className="ozon-orders-table-header ozon-pages-table">
            {orderTableColumns}
            <TableHeader><TableRow><TableHead className="ozon-order-sticky-id">货件号 / 订单号</TableHead><TableHead className="ozon-order-sticky-product">商品与 SKU</TableHead><TableHead>状态与时效</TableHead><TableHead>订单金额</TableHead><TableHead>配送与仓库</TableHead><TableHead>关键时间</TableHead><TableHead>操作</TableHead></TableRow></TableHeader>
          </Table>
        </div>
        <div className="ozon-orders-table-body-scroll" data-testid="ozon-orders-table-scroll" ref={ordersTableBodyScrollRef} onScrollCapture={syncOrdersHeaderScroll}>
          <Table aria-label="Ozon 订单清单" className="ozon-orders-table ozon-pages-table">
            {orderTableColumns}
            <TableBody>
          {loading ? <TableRow><TableCell colSpan={7}><LoadingStatus>正在读取订单…</LoadingStatus></TableCell></TableRow> : orders.length ? orders.map((order) => <TableRow className={`ozon-order-row${selected?.id === order.id ? ' is-selected' : ''}`} key={order.id}>
            <TableCell className="ozon-order-sticky-id"><div className={`ozon-order-id${order.wasRegressed && (status === 'awaiting_deliver' || status === 'shipped') ? ' has-regression' : ''}`}><button ref={getOrderTriggerRef(order.postingNumber, 'posting')} type="button" className="ozon-order-id-trigger" aria-label={`查看订单 ${order.postingNumber} 详情`} title={`查看订单 ${order.postingNumber} 详情`} onClick={(event) => openOrderDetail(order, 'posting', event.currentTarget)}>{order.postingNumber}</button>{order.wasRegressed && (status === 'awaiting_deliver' || status === 'shipped') && <Badge variant="warning" size="sm" className="ozon-order-regression-badge" title="该订单曾发生状态回退，详情时间线可查看回退前后的状态与时间">已回退</Badge>}</div><small className="ozon-order-number">订单：{nonEmptyText(order.postingNumber) ?? '—'}</small><small className="ozon-order-fulfillment">{fulfillmentLabel(order)}</small></TableCell>
            <TableCell className="ozon-order-sticky-product"><div className="ozon-order-product-cell">{order.items[0] && <ProductThumbnail item={order.items[0]} additionalCount={order.items.length - 1} />}{order.items[0] ? <OrderProductCopy item={order.items[0]} /> : <span>—</span>}</div></TableCell>
            <TableCell><Badge variant={variants[order.normalizedStatus] ?? 'outline'}>{names[order.normalizedStatus] ?? '未知状态'}</Badge><small>{orderStatusSubline(order)}{order.normalizedStatus === 'cancelled' ? ` · ${cancellationStageLabel(order.cancellationStage)} · 发起方 ${partyName[order.cancellationInitiator] ?? '未知'} · 原因代码 ${order.cancelReasonId ?? '未返回'} · 评分影响 ${order.affectCancellationRating === null ? '未知' : order.affectCancellationRating ? '是' : '否'}` : ''}</small></TableCell>
            <TableCell className="ozon-order-money"><span className="ozon-order-money-lines">{moneyRows(order.productsAmounts, order.productsAmount, order.currencyCode)}</span></TableCell>
            <TableCell>{nonEmptyText(order.warehouseName) ?? '—'}{nonEmptyText(destinationCityLabel(order.destinationCity)) && <small className="ozon-order-destination">{destinationCityLabel(order.destinationCity)}</small>}<small className="ozon-order-tracking"><span className="ozon-order-meta-label">物流单号</span> <span className="ozon-order-id-value">{nonEmptyText(order.trackingNumber) ?? '—'}</span></small></TableCell>
            <TableCell className="ozon-order-key-time-cell"><div className="ozon-order-key-time-lines"><div>进入处理 {formatDate(order.inProcessAt)}</div><small>备货/发运截止 {formatDate(order.shipmentDate)}</small>{expectedDeliveryLabel(order) && <small><ExpectedDeliveryLabel order={order} /></small>}{actualHandoffLabel(order) && <small>{actualHandoffLabel(order)}</small>}</div></TableCell>
            <TableCell><div className="ozon-order-actions-cell">
              {status === 'awaiting_deliver' && order.normalizedStatus === 'awaiting_deliver' && order.rawStatus === 'awaiting_deliver' && order.rawSubstatus !== 'posting_in_carriage' && <div className="ozon-label-print-action" data-state={printedLabelKeys.has(printedLabelKey(storeId, order.postingNumber)) ? 'printed' : 'not-printed'}><span className="ozon-label-print-indicator" aria-hidden="true">{printedLabelKeys.has(printedLabelKey(storeId, order.postingNumber)) ? <CheckIcon className="ozon-label-print-check" /> : <span className="ozon-label-print-dot" />}</span><Button variant="outline" size="compact" className="ozon-label-print-button" aria-label="打印便签" loading={labelBusy && activeLabelPosting === order.postingNumber} disabled={labelBusy || !store?.credentialsConfigured} onClick={() => void printLabels([order.postingNumber], false, order.postingNumber)}>{labelBusy && activeLabelPosting === order.postingNumber ? '生成中…' : '打印便签'}</Button></div>}
              <Button ref={getOrderTriggerRef(order.postingNumber, 'detail')} className="ozon-order-action-button" variant="outline" size="compact" onClick={(event) => openOrderDetail(order, 'detail', event.currentTarget)}>查看详情</Button>
            </div></TableCell>
          </TableRow>) : <TableRow><TableCell colSpan={7}><div className="ozon-orders-empty">{query ? '未找到匹配的订单，请调整搜索词或清除筛选。' : totalOrders === 0 ? '该门店尚未同步订单，请选择同步时间窗口并点击「同步订单」。' : '当前状态下暂无订单。'}</div></TableCell></TableRow>}
            </TableBody>
          </Table>
        </div>
        <OrdersHorizontalScrollbar scrollerRef={ordersTableBodyScrollRef} />
      </div>
    <PaginationBar aria-label="订单列表分页" className="ozon-orders-pagination ozon-pagination-bar">
      <div className="ozon-orders-pagination-start"><span className="ozon-orders-page-size"><span>每页</span><Select items={[10, 50, 100].map((value) => ({ value: String(value), label: `${value} 行` }))} value={String(limit)} onValueChange={(value) => { setLimit(Number(value)); setCursor('0') }}><SelectTrigger size="compact" aria-label="每页行数"><SelectValue /></SelectTrigger><SelectContent>{[10, 50, 100].map((value) => <SelectItem key={value} value={String(value)}>{value} 行</SelectItem>)}</SelectContent></Select></span><span className="ozon-orders-total-count">共 {total} 笔订单</span></div>
      <Pagination aria-label="订单列表页码" className="ozon-orders-pagination-controls"><PaginationContent><PaginationItem><PaginationPrevious href="#ozon-orders" size="compact" aria-label="上一页" aria-disabled={currentPage <= 1 || loading || total === 0} tabIndex={currentPage <= 1 || loading || total === 0 ? -1 : undefined} className={`[&>span]:sr-only [&>svg]:m-0 ${currentPage <= 1 || loading || total === 0 ? 'pointer-events-none opacity-50' : ''}`} onClick={(event) => { event.preventDefault(); if (currentPage > 1 && !loading) setCursor(String(Math.max(0, Number(cursor) - limit))) }} /></PaginationItem>{paginationItems.map((item, index) => typeof item === 'number' ? <PaginationItem key={item}><PaginationLink href="#ozon-orders" size="compact" isActive={item === currentPage} aria-label={`第 ${item} 页`} aria-current={item === currentPage ? 'page' : undefined} aria-disabled={loading || total === 0} tabIndex={loading || total === 0 ? -1 : undefined} className={loading || total === 0 ? 'pointer-events-none opacity-50' : undefined} onClick={(event) => { event.preventDefault(); if (!loading && total > 0) setCursor(String((item - 1) * limit)) }}>{item}</PaginationLink></PaginationItem> : <PaginationItem key={`${item}-${index}`}><PaginationEllipsis /></PaginationItem>)}<PaginationItem><PaginationNext href="#ozon-orders" size="compact" aria-label="下一页" aria-disabled={!nextCursor || loading || total === 0} tabIndex={!nextCursor || loading || total === 0 ? -1 : undefined} className={`[&>span]:sr-only [&>svg]:m-0 ${!nextCursor || loading || total === 0 ? 'pointer-events-none opacity-50' : ''}`} onClick={(event) => { event.preventDefault(); if (nextCursor && !loading) setCursor(nextCursor) }} /></PaginationItem></PaginationContent></Pagination>
      <div className="ozon-orders-pagination-end">
        <p className="ozon-orders-meta">上次同步：{formatDate(store?.lastSyncedAt)} · {run?.status === 'running' ? '同步中' : store?.lastSyncStatus === 'partial' || run?.status === 'partial' ? '部分失败' : store?.lastSyncStatus === 'failed' || run?.status === 'failed' ? '同步失败' : '已同步'}</p>
        <p className="ozon-orders-meta">最近一次同步来源：{isLastRunAutomatic ? '自动' : '手动'}{store?.lastAutoSyncAt ? ` · 最近完整自动同步 ${formatDate(store.lastAutoSyncAt)}` : ''}</p>
        {store?.autoSyncNextDueAt && <p className="ozon-orders-meta">下次预计自动同步：{formatDate(store.autoSyncNextDueAt)}</p>}
        {run?.status === 'running' && <p role="status" className="ozon-orders-sync-progress">同步进度：第 {run.pageCount} 页 · 已处理 {run.itemCount} 笔</p>}
        <span className="ozon-orders-pagination-range">第 {total ? Number(cursor) + 1 : 0}–{Math.min(Number(cursor) + orders.length, total)} 笔，共 {total} 笔</span>
      </div>
    </PaginationBar>
    </div>

    <Drawer open={Boolean(selected)} onOpenChange={(open) => { if (!open) closeOrderDetail() }} onOpenChangeComplete={(open) => { if (!open) restoreOrderDetailFocus() }} position="right">
      <DrawerPopup ref={orderDetailPopupRef} className="ozon-order-drawer">
      <DrawerHeader className="ozon-order-drawer-header"><div className="ozon-order-drawer-heading"><div className="ozon-order-drawer-title-actions"><DrawerTitle>{selected?.postingNumber ?? '订单详情'}</DrawerTitle>{selected && selected.normalizedStatus === 'awaiting_deliver' && selected.rawStatus === 'awaiting_deliver' && selected.rawSubstatus !== 'posting_in_carriage' && <div className="ozon-label-print-action" data-state={printedLabelKeys.has(printedLabelKey(storeId, selected.postingNumber)) ? 'printed' : 'not-printed'}><span className="ozon-label-print-indicator" aria-hidden="true">{printedLabelKeys.has(printedLabelKey(storeId, selected.postingNumber)) ? <CheckIcon className="ozon-label-print-check" /> : <span className="ozon-label-print-dot" />}</span><Button variant="outline" size="compact" className="ozon-label-print-button" aria-label="打印便签" loading={labelBusy && activeLabelPosting === selected.postingNumber} disabled={labelBusy || !store?.credentialsConfigured} onClick={() => void printLabels([selected.postingNumber], false, selected.postingNumber)}>{labelBusy && activeLabelPosting === selected.postingNumber ? '生成中…' : '打印便签'}</Button></div>}</div><DrawerClose render={<Button type="button" variant="outline" size="compact" className="ozon-order-drawer-close" aria-label="关闭订单详情">关闭</Button>} /></div><DrawerDescription>订单号 {selected?.orderNumber ?? '—'} · {(selected && names[selected.normalizedStatus]) ?? '未知状态'} · 系统同步观测时间 {formatDate(selected?.observedAt)}</DrawerDescription></DrawerHeader>
        {selected && <DrawerPanel className="ozon-order-drawer-panel">
          {detailError && <div role="alert" className="ozon-orders-error"><p>{detailError}</p><Button variant="outline" onClick={() => void loadSelectedDetail(selected)} size="compact">重试</Button></div>}
          <div className="ozon-order-copy-row"><Tooltip><TooltipTrigger render={<Button variant="ghost" size="icon-sm" aria-label={copiedPosting ? '已复制货件号' : '复制货件号'} onClick={() => void copy(selected.postingNumber)}><span className="sr-only">{copiedPosting ? '已复制货件号' : '复制货件号'}</span>{copiedPosting ? <CheckIcon aria-hidden="true" className="size-4" /> : <CopyIcon aria-hidden="true" className="size-4" />}</Button>} /><TooltipPopup>{copiedPosting ? '已复制' : '复制货件号'}</TooltipPopup></Tooltip></div>
          <section><h3>状态时间线</h3><p>进入处理时间（平台）：{formatDate(selected.inProcessAt)} · 备货/发运截止：{formatDate(selected.shipmentDate)}{expectedDeliveryLabel(selected) ? <> · <ExpectedDeliveryLabel order={selected} /></> : null}{actualHandoffLabel(selected) ? ` · ${actualHandoffLabel(selected)}` : ''}{selected.normalizedStatus === 'cancelled' ? ` · 系统观测时间 ${formatDate(selected.observedAt)}` : ''}</p>{selected.statusEvents?.length ? <ol className="ozon-order-timeline">{selected.statusEvents.map((event) => <li key={event.id}><strong>{event.isRegression && <span className="ozon-regression-tag">状态回退 · </span>}{event.fromRawStatus ? `${rawStatusLabel(event.fromRawStatus, event.fromRawSubstatus)} → ` : '初始状态 → '}{rawStatusLabel(event.toRawStatus, event.toRawSubstatus)}</strong>{event.isRegression && <span className="ozon-regression-detail">状态进度发生回退；保留 Ozon 本次返回值供核对。</span>}<span>系统观测时间 {formatDate(event.observedAt)} · 同步批次 {event.syncRunId}</span></li>)}</ol> : <p>暂无状态变更记录。</p>}</section>
          {(selected.rawStatus in names === false || (selected.rawSubstatus && !(selected.rawSubstatus in rawSubstatusNames))) && <section><h3>Ozon 原始状态码</h3><dl>{!(selected.rawStatus in names) && <><dt>状态码</dt><dd>{selected.rawStatus}</dd></>}{selected.rawSubstatus && !(selected.rawSubstatus in rawSubstatusNames) && <><dt>子状态码</dt><dd>{selected.rawSubstatus}</dd></>}</dl></section>}
          {selected.normalizedStatus === 'cancelled' && <section><h3>取消信息</h3><dl><dt>取消阶段</dt><dd>{cancellationStageLabel(selected.cancellationStage)}{selected.cancellationStage === 'unknown' ? '；请结合上方状态时间线核对' : ''}</dd><dt>发起方</dt><dd>{partyName[selected.cancellationInitiator] ?? '未知'}</dd><dt>原因代码</dt><dd>{selected.cancelReasonId ?? 'Ozon 未返回原因代码'}</dd><dt>原因说明</dt><dd>平台自由文本原因不保存；此处仅展示原因代码。</dd><dt>影响取消评分</dt><dd>{selected.affectCancellationRating === null ? '未知' : selected.affectCancellationRating ? '是' : '否'}</dd></dl></section>}
          <section><h3>商品明细与内部 SKU</h3>{selected.items.map((item) => <article className="ozon-order-item" key={item.id}><ProductThumbnail item={item} /><div className="ozon-order-item-copy"><strong><span className="ozon-order-item-quantity">{item.quantity ?? 0} *</span> <span className="ozon-order-item-name">{item.name ?? '—'}</span></strong><span>货号 {item.offerId ?? '—'} · Ozon SKU {item.ozonSku ?? '—'}</span><span>单价 {formatMoney(item.price, item.currencyCode)}</span><span>{item.internalSku ? `内部 SKU ${item.internalSku.code} · ${item.internalSku.productName}` : item.internalSkuCode ? `内部 SKU ${item.internalSkuCode}` : '未关联 SKU（可前往「在线商品」关联）'}</span></div></article>)}</section>
          {selected.normalizedStatus === 'awaiting_packaging' && (requirements.length > 0 || Object.keys(selected.barcodes ?? {}).length > 0) && <section><h3>履约前置要求摘要（只读）</h3>{requirements.length ? <dl>{requirements.map((item) => <div className="ozon-requirement-row" key={item.label}><dt>{item.label}</dt><dd>相关 Ozon SKU：{item.skus}</dd></div>)}</dl> : <p>Ozon 未返回需要额外填报的合规字段。</p>}{selected.barcodes && <dl><dt>包裹条码</dt><dd>{String(selected.barcodes.upper_barcode ?? '—')} / {String(selected.barcodes.lower_barcode ?? '—')}</dd></dl>}<p>该区块仅展示 Ozon 返回信息，不执行备货或发运操作。</p></section>}
          <section><h3>配送与履约</h3><dl><dt>履约模式</dt><dd>{fulfillmentLabel(selected)}</dd><dt>配送方式</dt><dd>{selected.deliveryMethod ?? '—'}</dd><dt>承运服务</dt><dd>{selected.tplProviderName ?? '—'} · {selected.tplProviderId ?? '—'}</dd><dt>物流单号</dt><dd>{selected.trackingNumber ?? '—'}</dd><dt>目的城市</dt><dd>{selected.destinationCity ?? '—'}</dd><dt>发货仓</dt><dd>{selected.warehouseName ?? '—'}</dd><dt>条码</dt><dd>{String(selected.barcodes?.upper_barcode ?? '—')} / {String(selected.barcodes?.lower_barcode ?? '—')}</dd><dt>可用动作快照</dt><dd>{selected.availableActions.join('、') || '—'}（仅信息展示）</dd></dl></section>
          <section><h3>金额与平台费用摘要</h3><p>以下为 Ozon API 返回的订单级原始金额与费用参考，不代表最终结算利润。</p><dl><dt>商品金额</dt><dd><span className="ozon-order-money-lines">{moneyRows(selected.productsAmounts, selected.productsAmount, selected.currencyCode)}</span></dd><dt>商品佣金参考</dt><dd>{selected.financialData?.products?.map((product) => formatMoney(product.commissionAmount, product.currencyCode ?? selected.currencyCode)).join('、') || '—'}</dd></dl></section>
        </DrawerPanel>}
      </DrawerPopup>
    </Drawer>
    <Dialog open={labelPreviewOpen} onOpenChange={(open) => {
      // 生成中不允许关闭，与批量打印弹窗保持同一套进行中行为。
      if (!open && labelBusyRef.current) return
      if (!open) closeLabelPreview()
    }}>
      <DialogPopup className="ozon-label-dialog w-[min(720px,calc(100vw-2rem))] max-w-none rounded-[14px] max-sm:w-[calc(100vw-16px)]" closeProps={{ 'aria-label': '关闭物流便签预览' }}>
        <DialogHeader className="pr-14"><DialogTitle>物流便签预览</DialogTitle><DialogDescription>确认 PDF 内容后，可打印或下载文件。</DialogDescription></DialogHeader>
        <DialogPanel className="ozon-label-preview-panel min-h-0 flex-1" data-testid="ozon-label-preview-panel">
          {labelPreviewLoading && <LoadingStatus>正在生成物流便签 PDF…</LoadingStatus>}
          {!labelPreviewLoading && labelPreviewError && <Alert variant="error" className="ozon-label-alert"><CircleAlertIcon aria-hidden="true" /><AlertDescription><p>{labelPreviewError}</p></AlertDescription><AlertAction><Button type="button" variant="outline" size="compact" disabled={labelBusy} onClick={retryLabelPrint}>重试</Button></AlertAction></Alert>}
          {!labelPreviewError && labelPreviewUrl && <iframe title="Ozon 物流便签 PDF 预览" src={labelPreviewUrl} className="ozon-label-preview-frame" />}
        </DialogPanel>
        <DialogFooter className="ozon-label-footer ozon-label-preview-actions max-sm:flex-col">
          {labelPreviewUrl ? <>
            <p className="ozon-label-count">{labelPreviewName}</p>
            <div className="ozon-label-footer-actions">
              <Button type="button" variant="outline" size="compact" onClick={() => { const frame = document.querySelector<HTMLIFrameElement>('.ozon-label-preview-frame'); try { if (!frame?.contentWindow) throw new Error('PDF preview unavailable'); frame.contentWindow.print() } catch { window.open(labelPreviewUrl, '_blank', 'noopener') } }}>打印</Button>
              <Button type="button" variant="outline" size="compact" onClick={() => { const link = document.createElement('a'); link.href = labelPreviewUrl; link.download = labelPreviewName; link.click() }}>下载 PDF</Button>
              <Button type="button" variant="outline" size="compact" className="ozon-label-preview-open" onClick={() => window.open(labelPreviewUrl, '_blank', 'noopener')}>新标签页打开</Button>
              <Button type="button" variant="ghost" size="compact" onClick={closeLabelPreview}>关闭</Button>
            </div>
          </> : <div className="ozon-label-footer-actions ozon-label-preview-dismiss">
            <Button type="button" variant="ghost" size="compact" disabled={labelPreviewLoading} onClick={closeLabelPreview}>关闭</Button>
          </div>}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
    <Dialog open={labelDialogOpen} onOpenChange={(open) => { if (!open && !labelBusy) setLabelDialogOpen(false) }}>
      <DialogPopup className="ozon-label-dialog w-[min(720px,calc(100vw-2rem))] max-w-none rounded-[14px] max-sm:w-[calc(100vw-16px)]" closeProps={{ 'aria-label': '关闭批量打印物流便签' }}>
        <DialogHeader className="pr-14">
          <DialogTitle>批量打印物流便签</DialogTitle>
          <DialogDescription>门店：{store?.accountName ?? '—'} · 当前待发运 {labelTotalCount} 张</DialogDescription>
        </DialogHeader>
        <div className="ozon-label-selection-toolbar">
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="compact" disabled={labelCandidatesLoading || labelBusy || labelCandidates.length === 0} onClick={() => {
              const selected = labelCandidates.slice(0, 20).map((candidate) => candidate.postingNumber)
              setSelectedLabelNumbers(selected)
              setLabelSelectionNotice(labelTotalCount > 20 ? '单次最多打印 20 张，已为您选中前 20 张；可取消勾选后选择其他货件。' : '')
            }}>全选</Button>
            <Button type="button" variant="outline" size="compact" disabled={labelBusy || selectedLabelNumbers.length === 0} onClick={() => { setSelectedLabelNumbers([]); setLabelSelectionNotice('') }}>清空</Button>
          </div>
          <p>单次最多打印 20 张</p>
        </div>
        {labelSelectionNotice && <p className="ozon-label-limit-notice" role="status">{labelSelectionNotice}</p>}
        {labelCandidatesError && <Alert variant="error" className="ozon-label-alert"><CircleAlertIcon aria-hidden="true" /><AlertDescription><p>{labelCandidatesError}</p></AlertDescription><AlertAction><Button type="button" variant="outline" size="compact" disabled={labelBusy} onClick={() => selectedLabelNumbers.length ? void printLabels(selectedLabelNumbers, true) : void openLabelBatchDialog()}>{selectedLabelNumbers.length ? '重试打印' : '重试加载'}</Button></AlertAction></Alert>}
        <DialogPanel className="min-h-0 flex-1 overflow-y-auto" data-testid="ozon-label-candidates-panel">
          {labelCandidatesLoading ? <LoadingStatus>正在读取待发运货件…</LoadingStatus> : labelCandidates.length ? <>
            <div className="ozon-label-candidates-table">
              <Table><TableHeader><TableRow><TableHead className="w-12">选择</TableHead><TableHead>货件号</TableHead><TableHead>首件商品</TableHead><TableHead>备货截止</TableHead></TableRow></TableHeader>
                <TableBody>{labelCandidates.map((candidate) => <TableRow key={candidate.postingNumber}>
                  <TableCell><Checkbox aria-label={`选择货件 ${candidate.postingNumber}`} checked={selectedLabelNumbers.includes(candidate.postingNumber)} disabled={labelBusy} onCheckedChange={(checked) => changeLabelSelection(candidate.postingNumber, checked === true)} /></TableCell>
                  <TableCell className="font-mono text-xs">{candidate.postingNumber}</TableCell>
                  <TableCell>{candidate.firstProductSummary ?? '—'}</TableCell>
                  <TableCell>{formatDate(candidate.shipmentDate)}</TableCell>
                </TableRow>)}</TableBody>
              </Table>
            </div>
            <div className="ozon-label-candidates-mobile">
              {labelCandidates.map((candidate) => <label className="ozon-label-candidate-card" key={candidate.postingNumber}>
                <Checkbox aria-label={`选择货件 ${candidate.postingNumber}`} checked={selectedLabelNumbers.includes(candidate.postingNumber)} disabled={labelBusy} onCheckedChange={(checked) => changeLabelSelection(candidate.postingNumber, checked === true)} />
                <span className="ozon-label-candidate-copy"><strong>{candidate.postingNumber}</strong><span>{candidate.firstProductSummary ?? '—'}</span><small>备货截止 {formatDate(candidate.shipmentDate)}</small></span>
              </label>)}
            </div>
          </> : !labelCandidatesError ? <div className="ozon-orders-empty">当前门店没有待发运货件。</div> : null}
        </DialogPanel>
        <DialogFooter className="ozon-label-footer max-sm:flex-col">
          <p className="ozon-label-count" aria-live="polite">已选 {selectedLabelNumbers.length} 张 / 共 {labelTotalCount} 张</p>
          <div className="ozon-label-footer-actions">
            <Button type="button" variant="outline" disabled={labelBusy} onClick={() => setLabelDialogOpen(false)} size="compact">取消</Button>
            <Button type="button" loading={labelBusy} disabled={labelCandidatesLoading || selectedLabelNumbers.length === 0} onClick={() => void printLabels(selectedLabelNumbers, true)} size="compact">{labelBusy ? '生成中…' : `打印 ${selectedLabelNumbers.length} 张便签`}</Button>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  </section>
}
