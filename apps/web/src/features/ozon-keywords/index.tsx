import { userFacingError } from '@/lib/user-facing-error'
import { ChevronLeftIcon, ChevronRightIcon, LockKeyholeIcon, RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { toastManager } from '@/components/ui/toast'
import { Input } from '@/components/ui/input'
import { PaginationBar } from '@/components/ui/pagination-bar'
import { Pagination, PaginationContent, PaginationItem } from '@/components/ui/pagination'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsList, TabsTab } from '@/components/ui/tabs'
import { Tooltip, TooltipPopup, TooltipTrigger } from '@/components/ui/tooltip'
import { StickyTableHorizontalProxy } from '../ozon-shared/sticky-table-horizontal-proxy'
import { TableFrame } from '@/components/table-frame/table-frame'
import { KeywordM3View } from './m3-views'
import '../ozon-shared/ozon-pages.css'
import './ozon-keywords.css'

type Store = { id: string; accountName: string | null }
type Overview = {
  store: { id: string; name: string | null }
  alert: string | null
  kpis: { watchedSkus: number; queryCount: number; buyersSearched: number; orderedItems: number; s2oProxy: number | null }
  rows: Array<{ sku: string; query_norm: string; query_raw: string; start: string; end: string; buyersSearched: number; orderedItems: number; orderedAmount: number | null; avg_position: number | null; zhTranslation?: string; zhIntentNote?: string | null; productImageUrl?: string | null }>
  trend: Array<{ start: string; end: string; buyersSearched: number; orderedItems: number }>
  optimizationMarkers: Array<{ sku: string; batch_id: string; effective_at: string }>
  skuRanking: Array<{ sku: string; productImageUrl?: string | null; productName?: string | null; offerId?: string | null; buyersSearched: number; orderedItems: number; s2oProxy: number | null }>
}
type Metric = { buyersSearched: number | null; buyerWeeks: number | null; orderedItems: number | null; orderedAmount: number | null; s2oProxy: number | null; status: 'ready' | 'pending'; expectedDate: string | null }
type Term = { queryNorm: string; queryRu: string; translation: string; intent: string | null; humanVerified: boolean; baseline: Metric | null; t7: Metric; t14: Metric; t28: Metric; cumulative28: Metric; quadrant: string }
type Attribution = { batch: { batch_id: string; sku: string; effective_at: string; changed_fields: string[]; confounder_flags: string[] }; windows: { d0: string; baselineEnd: string; t7: { start: string; end: string }; t14: { start: string; end: string }; t28: { start: string; end: string } }; transition: Metric; terms: Term[]; hitRates: Record<'exposure' | 'serpTop36' | 'ordered', { hits: number; total: number; rate: number | null }>; orderDelta: { total: number | null; attributed: number | null; unattributed: number | null } }
const views = ['overview', 'attribution', 'keyword', 'batches', 'ops'] as const
type View = typeof views[number]
const labels: Record<View, string> = { overview: '全店总览', attribution: '单品归因', keyword: '关键词轨迹', batches: '改版台账', ops: '采集运维' }

function routeQuery() {
  const raw = window.location.hash.slice(1).split('?')[1] ?? ''
  return new URLSearchParams(raw)
}
function metricLabel(value: number | null | undefined, suffix = '') { return value === null || value === undefined ? '—' : `${Number.isInteger(value) ? value.toLocaleString('en-US') : value.toFixed(2)}${suffix}` }
function smoothLine(points: Array<{ x: number; y: number }>) {
  if (!points.length) return ''
  if (points.length === 1) return `M ${points[0]!.x} ${points[0]!.y}`
  return points.slice(1).reduce((path, point, index) => {
    const previous = points[index]!
    const gap = point.x - previous.x
    return `${path} C ${previous.x + gap / 3} ${previous.y}, ${point.x - gap / 3} ${point.y}, ${point.x} ${point.y}`
  }, `M ${points[0]!.x} ${points[0]!.y}`)
}
function utcDateOffset(days: number) {
  const end = new Date()
  const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() - days + 1))
  return { from: start.toISOString().slice(0, 10), to: new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate())).toISOString().slice(0, 10) }
}
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...init?.headers }, ...init })
  const body = await response.json() as T & { error?: string }
  if (!response.ok) throw new Error(body.error ?? 'request_failed')
  return body
}

/** 关键词分析主视图连接总览、归因与 M3 的关键词/改版/采集工作区。 */
export function OzonKeywordsFeature({ organizationId, canEdit }: { organizationId: string; canEdit: boolean }) {
  const [legacyKeywordRoute] = useState(() => window.location.hash.slice(1).split('?', 1)[0] === 'keywords')
  const [view, setView] = useState<View>(() => views.includes(routeQuery().get('view') as View) ? routeQuery().get('view') as View : 'overview')
  const [sku, setSku] = useState(() => routeQuery().get('sku') ?? '')
  const [batchId, setBatchId] = useState(() => routeQuery().get('batchId') ?? '')
  const [term, setTerm] = useState(() => routeQuery().get('term') ?? '')
  const [periodDays, setPeriodDays] = useState(7)
  const [onlyOrderTerms, setOnlyOrderTerms] = useState(false)
  const [onlyEmbeddedTerms, setOnlyEmbeddedTerms] = useState(false)
  const [stores, setStores] = useState<Store[]>([])
  const [storeId, setStoreId] = useState('')
  const [overview, setOverview] = useState<Overview | null>(null)
  const [attribution, setAttribution] = useState<Attribution | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshVersion, setRefreshVersion] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  const [editingTerm, setEditingTerm] = useState<string | null>(null)
  const [translationDraft, setTranslationDraft] = useState('')
  const [intentDraft, setIntentDraft] = useState('')
  const [saving, setSaving] = useState(false)

  const setRoute = (next: Partial<{ view: View; sku: string; batchId: string; term: string }>) => {
    const query = routeQuery()
    for (const key of ['view', 'sku', 'batchId', 'term'] as const) {
      const value = next[key] ?? ({ view, sku, batchId, term }[key])
      if (value) query.set(key, value); else query.delete(key)
    }
    const hash = `#ozon-keywords?${query.toString()}`
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}${hash}`)
  }

  useEffect(() => {
    let current = true
    void request<{ stores: Store[] }>(`/api/ozon/keyword-analysis/stores?organizationId=${encodeURIComponent(organizationId)}`)
      .then((result) => { if (current) { setStores(result.stores); setStoreId((selected) => selected || result.stores[0]?.id || '') } })
      .catch((failure: unknown) => { if (current) setError(userFacingError(failure, '读取门店失败，请稍后重试。')) })
    return () => { current = false }
  }, [organizationId])

  useEffect(() => {
    if (!storeId) return
    let current = true
    setLoading(true); setError('')
    const query = new URLSearchParams({ organizationId, storeId })
    const range = utcDateOffset(periodDays)
    query.set('from', range.from)
    query.set('to', range.to)
    if (sku.trim()) query.set('sku', sku.trim())
    if (term.trim()) query.set('term', term.trim())
    if (onlyOrderTerms) query.set('onlyOrderTerms', 'true')
    if (onlyEmbeddedTerms && sku.trim()) query.set('onlyEmbeddedTerms', 'true')
    void request<Overview>(`/api/ozon/keyword-analysis/overview?${query}`)
      .then((result) => { if (current) setOverview(result) })
      .catch((failure: unknown) => { if (current) setError(userFacingError(failure, '读取关键词数据失败，请稍后重试。')) })
      .finally(() => { if (current) { setLoading(false); if (view === 'overview') setRefreshing(false) } })
    return () => { current = false }
  }, [organizationId, storeId, sku, term, periodDays, onlyOrderTerms, onlyEmbeddedTerms, refreshVersion])

  useEffect(() => {
    if (!legacyKeywordRoute || sku || !overview?.rows.length) return
    const first = overview.rows[0]!
    setSku(first.sku)
    setTerm(first.query_raw)
    setRoute({ sku: first.sku, term: first.query_raw })
  }, [legacyKeywordRoute, overview, sku])

  useEffect(() => {
    if (!storeId || !sku || view !== 'attribution') return
    let current = true
    setLoading(true)
    const query = new URLSearchParams({ organizationId, storeId, sku })
    if (batchId) query.set('batchId', batchId)
    void request<Attribution>(`/api/ozon/keyword-analysis/attribution?${query}`)
      .then((result) => { if (current) setAttribution(result) })
      .catch((failure: unknown) => { if (current) setError(userFacingError(failure, '读取归因数据失败，请稍后重试。')) })
      .finally(() => { if (current) { setLoading(false); setRefreshing(false) } })
    return () => { current = false }
  }, [organizationId, storeId, sku, batchId, view, refreshVersion])

  const chartRows = useMemo(() => overview?.trend.slice(-12) ?? [], [overview])
  const buyersMax = Math.max(1, ...chartRows.map((item) => item.buyersSearched))
  const ordersMax = Math.max(1, ...chartRows.map((item) => item.orderedItems))
  const plotPoints = chartRows.map((row, index) => ({
    x: 60 + index * (640 / Math.max(1, chartRows.length - 1)),
    buyerY: 186 - row.buyersSearched / buyersMax * 142,
    orderY: 186 - row.orderedItems / ordersMax * 142,
  }))
  const markers = (overview?.optimizationMarkers ?? []).flatMap((marker) => {
    if (!chartRows.length) return []
    const start = Date.parse(`${chartRows[0]!.start}T00:00:00Z`)
    const end = Date.parse(`${chartRows.at(-1)!.end}T00:00:00Z`)
    const effective = Date.parse(marker.effective_at)
    if (effective < start || effective > end) return []
    return [{ ...marker, x: 60 + (effective - start) / Math.max(1, end - start) * 640 }]
  })
  const pageRows = (overview?.rows ?? []).slice((page - 1) * pageSize, page * pageSize)
  const rankingRows = overview?.skuRanking ?? []
  const embeddedEnabled = Boolean(sku.trim() && overview?.optimizationMarkers.some((marker) => marker.sku.toLocaleLowerCase() === sku.trim().toLocaleLowerCase()))
  const totalPages = Math.max(1, Math.ceil((overview?.rows.length ?? 0) / pageSize))
  const pageButtons = [...new Set([1, page, Math.min(totalPages, page + 1), totalPages])].sort((left, right) => left - right)
  const changeView = (next: string) => {
    const value = next as View
    const scrollport = document.querySelector<HTMLElement>('#keyword-overview-table-frame [data-slot="table-scroll"]')
    if (scrollport) window.sessionStorage.setItem('keyword-overview-scroll-left', String(scrollport.scrollLeft))
    if (value === 'attribution') { setSku((current) => current || overview?.rows[0]?.sku || ''); setBatchId((current) => current || 'preview-batch-001') }
    if (value === 'keyword') setTerm((current) => current || overview?.rows[0]?.query_norm || '')
    setView(value)
    setRoute({ view: value })
    if (value === 'overview') requestAnimationFrame(() => requestAnimationFrame(() => {
      const restored = document.querySelector<HTMLElement>('#keyword-overview-table-frame [data-slot="table-scroll"]')
      const saved = Number(window.sessionStorage.getItem('keyword-overview-scroll-left'))
      if (restored && Number.isFinite(saved)) restored.scrollLeft = saved
    }))
  }
  const openSku = (nextSku: string) => { setSku(nextSku); setBatchId(''); setView('attribution'); setRoute({ view: 'attribution', sku: nextSku, batchId: '' }) }
  const startEdit = (value: Term) => { setEditingTerm(value.queryNorm); setTranslationDraft(value.translation); setIntentDraft(value.intent ?? '') }
  const refreshCurrentView = () => { if (!storeId || refreshing) return; setRefreshing(true); setRefreshVersion((version) => version + 1) }
  async function saveTranslation(value: Term) {
    if (!storeId || !canEdit) return
    setSaving(true); setError('')
    try {
      await request(`/api/ozon/keyword-analysis/translations?organizationId=${encodeURIComponent(organizationId)}&storeId=${encodeURIComponent(storeId)}`, {
        method: 'PUT', body: JSON.stringify({ queryNorm: value.queryNorm, queryRu: value.queryRu, translation: translationDraft, intent: intentDraft || null }),
      })
      setEditingTerm(null)
      const query = new URLSearchParams({ organizationId, storeId, sku })
      if (batchId) query.set('batchId', batchId)
      setAttribution(await request<Attribution>(`/api/ozon/keyword-analysis/attribution?${query}`))
      toastManager.add({ title: '关键词翻译已保存', description: `“${value.queryRu}”的翻译与意图已更新。`, type: 'success' })
    } catch (failure) { toastManager.add({ title: '关键词翻译未保存', description: userFacingError(failure, '保存翻译失败，请稍后重试。'), type: 'error', priority: 'high' }) }
    finally { setSaving(false) }
  }

  return <main className="ozon-page ozon-keywords" data-testid="ozon-keywords">
    <Tabs value={view} onValueChange={changeView} className="ozon-keywords-tabs"><div className="ozon-keywords-nav-lists"><label className="ozon-keywords-store"><span>门店</span><Select value={storeId} onValueChange={(value) => setStoreId(value ?? '')}><SelectTrigger size="compact" aria-label="选择 Ozon 门店"><SelectValue placeholder="选择门店">{stores.find((store) => store.id === storeId)?.accountName ?? '选择门店'}</SelectValue></SelectTrigger><SelectContent>{stores.map((store) => <SelectItem key={store.id} value={store.id}>{store.accountName || store.id}</SelectItem>)}</SelectContent></Select></label><div className="ozon-keywords-tabs-scroll"><TabsList size="compact" aria-label="关键词分析概览" data-testid="keyword-tabs-primary">{(['overview', 'attribution'] as const).map((item) => <TabsTab key={item} value={item} data-testid={`keyword-view-${item}`} aria-label={labels[item]}>{labels[item]}</TabsTab>)}</TabsList><TabsList size="compact" aria-label="关键词管理与采集" data-testid="keyword-tabs-secondary">{(['keyword', 'batches', 'ops'] as const).map((item) => <TabsTab key={item} value={item} data-testid={`keyword-view-${item}`} aria-label={labels[item]}>{labels[item]}</TabsTab>)}</TabsList></div><Button size="compact" variant="outline" className="ozon-keywords-refresh" disabled={!storeId || refreshing} onClick={refreshCurrentView}><RefreshCw className={refreshing ? 'ozon-keywords-refresh-icon is-loading' : 'ozon-keywords-refresh-icon'}/>刷新数据</Button></div></Tabs>
    {error && <Alert variant="error" role="alert"><AlertDescription>{error}</AlertDescription><Button size="compact" variant="outline" disabled={!storeId || refreshing} onClick={refreshCurrentView}>重试</Button></Alert>}
    {view === 'overview' && <>
      {overview?.alert && <Alert variant={overview.alert === 'AUTH_EXPIRED' || overview.alert === 'DOM_CHANGED' ? 'error' : 'warning'} data-testid="keyword-alert"><AlertDescription>{overview.alert === 'AUTH_EXPIRED' ? 'Ozon 授权已过期，请更新门店授权。' : overview.alert === 'DOM_CHANGED' ? '采集页面结构已变化，请检查采集器版本。' : overview.alert === 'UPSTREAM_STALE' ? '上游数据暂未更新，当前指标可能滞后。' : '采集数据存在异常，请检查本次运行记录。'}</AlertDescription></Alert>}
      <div className="ozon-keywords-filters"><label><span>SKU / 商品</span><Input size="compact" value={sku} onChange={(event) => { setSku(event.target.value); if (!event.target.value.trim()) setOnlyEmbeddedTerms(false); setPage(1); setRoute({ sku: event.target.value }) }} aria-label="按 SKU、Offer ID 或商品名筛选" placeholder="SKU、Offer ID 或商品名"/></label><label><span>俄语关键词</span><Input size="compact" value={term} onChange={(event) => { setTerm(event.target.value); setRoute({ term: event.target.value }) }} aria-label="筛选俄语关键词"/></label><label className="ozon-keywords-check"><input type="checkbox" checked={onlyOrderTerms} onChange={(event) => { setOnlyOrderTerms(event.target.checked); setPage(1) }} aria-label="仅显示订单关键词"/><span>仅订单词</span></label><Tooltip><TooltipTrigger render={<label className="ozon-keywords-check ozon-keywords-check-embedded"><input type="checkbox" checked={onlyEmbeddedTerms} disabled={!embeddedEnabled} onChange={(event) => { setOnlyEmbeddedTerms(event.target.checked); setPage(1) }} aria-label="仅显示优化批次内嵌词"/><span>仅内嵌词</span></label>}/><TooltipPopup>{embeddedEnabled ? "只显示该 SKU 已有优化批次中的目标词。" : sku.trim() ? "当前 SKU 没有匹配周期内的优化批次。" : "先输入有优化批次的 SKU 后可筛选内嵌词。"}</TooltipPopup></Tooltip><label><span>周期</span><Select value={String(periodDays)} onValueChange={(value) => { setPeriodDays(Number(value ?? '28')); setPage(1) }}><SelectTrigger size="compact" aria-label="选择历史周期"><SelectValue>{periodDays} 天</SelectValue></SelectTrigger><SelectContent>{[7, 14, 28, 60, 90].map((days) => <SelectItem key={days} value={String(days)}>{days} 天</SelectItem>)}</SelectContent></Select></label><div className="ozon-keywords-filter-actions"><Button size="compact" variant="outline" onClick={() => { setSku(''); setTerm(''); setPeriodDays(7); setOnlyOrderTerms(false); setOnlyEmbeddedTerms(false); setPage(1); setRoute({ sku: '', term: '' }) }}>清除筛选</Button></div></div>
      <section className="ozon-keywords-kpis" aria-label="关键词指标">{[
        ['监控 SKU', overview?.kpis.watchedSkus], ['关键词', overview?.kpis.queryCount], ['买家搜索量', overview?.kpis.buyersSearched], ['订单商品', overview?.kpis.orderedItems],
      ].map(([label, value]) => <article className="ozon-keywords-kpi" key={String(label)}><div className="ozon-keywords-kpi-copy"><span>{label}</span></div><strong>{loading ? '…' : metricLabel(value as number | undefined)}</strong></article>)}</section>
      <section className="ozon-keywords-panel"><div className="ozon-keywords-section-heading"><div><h2>搜索趋势</h2><p>买家搜索量与订单商品数；S2O 为非官方曝光转化代理指标。</p></div><Badge variant="outline" className="ozon-keywords-dual-axis">双轴</Badge></div>
        {chartRows.length ? <div className="ozon-keywords-chart-wrap"><svg className="ozon-keywords-chart" viewBox="0 0 760 250" role="img" aria-labelledby="ozon-keywords-chart-title ozon-keywords-chart-description"><title id="ozon-keywords-chart-title">关键词七日窗口趋势</title><desc id="ozon-keywords-chart-description">买家搜索量使用左轴实线，订单商品数使用右轴虚线；图中标记为 SKU 改版批次。</desc>{[0, 0.5, 1].map((fraction) => { const y = 186 - fraction * 142; return <g key={fraction}><line x1="60" y1={y} x2="700" y2={y} stroke="currentColor" opacity=".2"/><text x="4" y={y + 4}>{Math.round(buyersMax * fraction)}</text><text x="710" y={y + 4}>{Math.round(ordersMax * fraction)}</text></g> })}<line x1="60" y1="186" x2="700" y2="186" stroke="currentColor" opacity=".48"/><line x1="60" y1="40" x2="60" y2="186" stroke="currentColor" opacity=".48"/><line x1="700" y1="40" x2="700" y2="186" stroke="currentColor" opacity=".48"/><text x="60" y="26">买家搜索量（人）</text><text x="700" y="26" textAnchor="end">订单商品数（件）</text><path d={smoothLine(plotPoints.map((point) => ({ x: point.x, y: point.buyerY })))} fill="none" stroke="var(--chart-1)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"/><path d={smoothLine(plotPoints.map((point) => ({ x: point.x, y: point.orderY })))} fill="none" stroke="var(--chart-2)" strokeWidth="3" strokeDasharray="7 5" strokeLinecap="round" strokeLinejoin="round"/>{chartRows.map((row, index) => <g key={`${row.start}-${row.end}`}><circle cx={plotPoints[index]!.x} cy={plotPoints[index]!.buyerY} r="3" fill="var(--chart-1)"/><circle cx={plotPoints[index]!.x} cy={plotPoints[index]!.orderY} r="3" fill="var(--chart-2)"/></g>)}{markers.map((marker) => <g key={marker.batch_id} className="ozon-keywords-chart-marker" tabIndex={0} role="img" aria-label={`${marker.sku} 改版批次 ${marker.batch_id}，${marker.effective_at.slice(0, 10)}`}><title>{`${marker.sku} · ${marker.batch_id} · ${marker.effective_at.slice(0, 10)}`}</title><line x1={marker.x} y1="36" x2={marker.x} y2="186" stroke="var(--warning)" strokeWidth="2" strokeDasharray="3 4"/><circle cx={marker.x} cy="36" r="5" fill="var(--warning)"/></g>)}{chartRows.map((row, index) => index % Math.max(1, Math.ceil(chartRows.length / 7)) === 0 || index === chartRows.length - 1 ? <text key={`date-${row.start}-${row.end}`} x={plotPoints[index]!.x} y="216" textAnchor="middle">{row.start.slice(5).replace('-', '/')}</text> : null)}</svg><div className="ozon-keywords-legend"><span><i className="ozon-keywords-dot is-buyers"/>买家搜索量（实线）</span><span><i className="ozon-keywords-dot is-orders"/>订单商品数（虚线）</span><span><i className="ozon-keywords-dot is-marker"/>优化批次</span></div></div> : <p className="ozon-keywords-empty">{loading ? '正在读取关键词数据…' : '当前筛选条件下暂无关键词快照。'}</p>}
      </section>
      <section className="ozon-keywords-panel"><div className="ozon-keywords-section-heading"><div><h2>关键词明细</h2><p>相同日期的采集快照按窗口展示，不跨重叠窗口累加。</p></div></div><TableFrame id="keyword-overview-table-frame" minTableWidth={{ belowViewportWidth: 1440, width: 1300 }} data-short-list={pageRows.length <= 6 ? 'true' : undefined} className="ozon-keywords-table-frame" columns={[{ key: 'sku', align: 'left', role: 'text', frozen: true, frozenLast: true, width: 160 }, { key: 'keyword', align: 'left', role: 'text' }, { key: 'period', align: 'left', role: 'text', width: 160 }, { key: 'buyers', align: 'right', role: 'numeric', width: 110 }, { key: 'orders', align: 'right', role: 'numeric', width: 110 }, { key: 'rank', align: 'right', role: 'numeric', width: 80 }]} footer={<><StickyTableHorizontalProxy rootSelector="#keyword-overview-table-frame" empty={!pageRows.length} label="关键词表现表横向滚动"/><PaginationBar className="ozon-keywords-pagination-bar" pageSize={<label className="ozon-keywords-page-size">每页 <Select value={String(pageSize)} onValueChange={(value) => { setPageSize(Number(value ?? '10')); setPage(1) }}><SelectTrigger size="compact" aria-label="每页行数"><SelectValue /></SelectTrigger><SelectContent>{[10, 20, 50].map((size) => <SelectItem key={size} value={String(size)}>{size} 行</SelectItem>)}</SelectContent></Select>共 {overview?.rows.length ?? 0} 条</label>} controls={<Pagination><PaginationContent><PaginationItem><Button size="compact" variant="outline" aria-label="上一页" disabled={page <= 1} onClick={() => setPage(Math.max(1, page - 1))}><ChevronLeftIcon size={16}/></Button></PaginationItem>{pageButtons.map((value, index) => <PaginationItem key={value}>{index > 0 && value - pageButtons[index - 1]! > 1 && <span aria-hidden="true">…</span>}<Button size="compact" variant={page === value ? 'outline' : 'ghost'} aria-current={page === value ? 'page' : undefined} data-active={page === value || undefined} onClick={() => setPage(value)}>{value}</Button></PaginationItem>)}<PaginationItem><Button size="compact" variant="outline" aria-label="下一页" disabled={page >= totalPages} onClick={() => setPage(Math.min(totalPages, page + 1))}><ChevronRightIcon size={16}/></Button></PaginationItem></PaginationContent></Pagination>} range={`第 ${(page - 1) * pageSize + (pageRows.length ? 1 : 0)}-${(page - 1) * pageSize + pageRows.length} 条，共 ${overview?.rows.length ?? 0} 条`} /></>}><div className="ozon-keywords-table-wrap"><Table containerless className="ozon-pages-table" aria-label="关键词表现表"><TableHeader><TableRow><TableHead>SKU</TableHead><TableHead>俄语关键词</TableHead><TableHead>周期</TableHead><TableHead className="num is-numeric">买家搜索量</TableHead><TableHead className="num is-numeric">订单商品</TableHead><TableHead className="num is-numeric">均位</TableHead></TableRow></TableHeader><TableBody>{pageRows.map((row, index) => <TableRow key={`${row.sku}-${row.query_norm}-${row.start}-${index}`}><TableCell><div className="ozon-keywords-sku-cell"><SkuThumb sku={row.sku} imageUrl={row.productImageUrl}/><Button variant="ghost" size="compact" onClick={() => openSku(row.sku)}>{row.sku}</Button></div></TableCell><TableCell className="ozon-keywords-russian"><button className="ozon-keywords-term-link" onClick={() => { setTerm(row.query_norm); setView('keyword'); setRoute({ view: 'keyword', term: row.query_norm }) }}>{row.query_raw}</button>{row.zhTranslation ? <small className="ozon-keywords-inline-translation">{row.zhTranslation}{row.zhIntentNote?.trim() && <Tooltip><TooltipTrigger render={<span className="ozon-keywords-intent-note" tabIndex={0} aria-label={`${row.query_raw} 意图说明`}>ⓘ</span>}/><TooltipPopup>{row.zhIntentNote}</TooltipPopup></Tooltip>}</small> : <small className="ozon-keywords-inline-translation ozon-keywords-null">—</small>}</TableCell><TableCell>{row.start} – {row.end}</TableCell><TableCell className="num is-numeric">{metricLabel(row.buyersSearched)}</TableCell><TableCell className="num is-numeric">{metricLabel(row.orderedItems)}</TableCell><TableCell className="num is-numeric">{metricLabel(row.avg_position)}</TableCell></TableRow>)}{!pageRows.length && !loading && <TableRow><TableCell className="ozon-keywords-empty-cell" colSpan={6}>暂无数据</TableCell></TableRow>}</TableBody></Table></div></TableFrame></section>
      <section className="ozon-keywords-panel"><h2>SKU 排名</h2><TableFrame id="keyword-ranking-table-frame" data-short-list={rankingRows.length <= 6 ? 'true' : undefined} className="ozon-keywords-table-frame" columns={[{ key: 'sku', align: 'left', role: 'text', frozen: true, frozenLast: true, width: 160 }, { key: 'buyers', align: 'right', role: 'numeric', width: 110 }, { key: 'orders', align: 'right', role: 'numeric', width: 110 }, { key: 's2o', align: 'right', role: 'numeric', width: 110 }, { key: 'actions', align: 'center', role: 'actions', width: 100 }]} showPagination={false} footer={<><StickyTableHorizontalProxy rootSelector="#keyword-ranking-table-frame" empty={!rankingRows.length} label="SKU 排名表横向滚动"/></>}><div className="ozon-keywords-table-wrap"><Table containerless className="ozon-pages-table" aria-label="SKU 排名"><TableHeader><TableRow><TableHead>SKU / 商品</TableHead><TableHead className="num is-numeric">买家搜索量</TableHead><TableHead className="num is-numeric">订单商品</TableHead><TableHead className="num is-numeric">S2O 代理值</TableHead><TableHead>操作</TableHead></TableRow></TableHeader><TableBody>{rankingRows.map((row) => <TableRow key={row.sku}><TableCell><div className="ozon-keywords-sku-cell"><SkuThumb sku={row.sku} imageUrl={row.productImageUrl}/><div><strong>{row.sku}</strong>{row.productName && <small className="ozon-keywords-inline-translation">{row.productName}</small>}</div></div></TableCell><TableCell className="num is-numeric">{metricLabel(row.buyersSearched)}</TableCell><TableCell className="num is-numeric">{metricLabel(row.orderedItems)}</TableCell><TableCell className="num is-numeric">{row.s2oProxy === null ? '—' : `${(row.s2oProxy * 100).toFixed(1)}%`}</TableCell><TableCell><Button size="compact" variant="outline" onClick={() => openSku(row.sku)}>查看归因</Button></TableCell></TableRow>)}{!overview?.skuRanking.length && <TableRow><TableCell className="ozon-keywords-empty-cell" colSpan={5}>暂无 SKU 排名数据。</TableCell></TableRow>}</TableBody></Table></div></TableFrame></section>
    </>}
    {view === 'attribution' && <AttributionView data={attribution} sku={sku} imageUrl={overview?.skuRanking.find((item) => item.sku === sku)?.productImageUrl} onSkuChange={(value) => { setSku(value); setRoute({ sku: value }) }} onBatchChange={(value) => { setBatchId(value); setRoute({ batchId: value }) }} onEdit={startEdit} editingTerm={editingTerm} translationDraft={translationDraft} intentDraft={intentDraft} setTranslationDraft={setTranslationDraft} setIntentDraft={setIntentDraft} canEdit={canEdit} saving={saving} onSave={saveTranslation} onCancel={() => setEditingTerm(null)}/>}
    {(view === 'keyword' || view === 'batches' || view === 'ops') && <KeywordM3View view={view} organizationId={organizationId} storeId={storeId} stores={stores} sku={sku} term={term} batchId={batchId} canEdit={canEdit} markers={overview?.optimizationMarkers ?? []} refreshVersion={refreshVersion} onRefreshComplete={() => setRefreshing(false)} onTermChange={(value) => { setTerm(value); setRoute({ term: value }) }} onBatchOpen={(id, nextSku) => { setSku(nextSku); setBatchId(id); setView('attribution'); setRoute({ view: 'attribution', sku: nextSku, batchId: id }) }}/ >}
    {!stores.length && !loading && <section className="ozon-keywords-panel ozon-keywords-empty-state"><h2>没有可用的 Ozon 门店</h2><p>请先连接一个活跃的 Ozon 门店。</p></section>}
  </main>
}

function AttributionView(props: {
  data: Attribution | null; sku: string; imageUrl?: string | null; onSkuChange: (sku: string) => void; onBatchChange: (batch: string) => void
  onEdit: (term: Term) => void; editingTerm: string | null; translationDraft: string; intentDraft: string
  setTranslationDraft: (value: string) => void; setIntentDraft: (value: string) => void; canEdit: boolean; saving: boolean
  onSave: (term: Term) => void; onCancel: () => void
}) {
  const [quadrant, setQuadrant] = useState('all')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  const terms = (props.data?.terms ?? []).filter((item) => quadrant === 'all' || item.quadrant === quadrant)
  const visibleTerms = terms.slice((page - 1) * pageSize, page * pageSize)
  const totalPages = Math.max(1, Math.ceil(terms.length / pageSize))
  return <section className="ozon-keywords-panel ozon-keywords-attribution"><div className="ozon-keywords-section-heading"><div><h2>单 SKU 改版归因</h2><p>B0 取改版前最近完整 7 日；D0 过渡期单独列出，不计入效果差值。</p></div><div className="ozon-keywords-switches"><div className="ozon-keywords-sku-cell"><SkuThumb sku={props.sku} imageUrl={props.imageUrl}/><label>SKU<Input size="compact" value={props.sku} onChange={(event) => props.onSkuChange(event.target.value)} aria-label="归因 SKU"/></label></div><label>批次<Input size="compact" value={props.data?.batch.batch_id ?? ''} onChange={(event) => props.onBatchChange(event.target.value)} aria-label="归因批次 ID"/></label></div></div>
    {!props.data ? <><p className="ozon-keywords-empty">选择 SKU 后显示已记录的改版归因；没有批次时暂无归因数据。</p><TableFrame id="keyword-attribution-table-frame" className="ozon-keywords-table-frame" columns={[{ key: 'keyword', align: 'left', role: 'text' }, { key: 'translation', align: 'left', role: 'text' }, { key: 'baseline', align: 'right', role: 'numeric', width: 150 }, { key: 't7', align: 'right', role: 'numeric', width: 150 }, { key: 't14', align: 'right', role: 'numeric', width: 150 }, { key: 't28', align: 'right', role: 'numeric', width: 170 }, { key: 'quadrant', align: 'center', role: 'text', width: 100 }]} footer={<><StickyTableHorizontalProxy rootSelector="#keyword-attribution-table-frame" empty label="SKU 关键词归因表横向滚动"/><PaginationBar aria-label="SKU 关键词归因分页" className="ozon-keywords-pagination-bar" summary="共 0 条" range="共 0 条"/></>}><div className="ozon-keywords-table-wrap"><Table containerless className="ozon-pages-table" aria-label="SKU 关键词归因"><TableHeader><TableRow><TableHead>俄语关键词</TableHead><TableHead>中文翻译</TableHead><TableHead>B0 买家/订单</TableHead><TableHead>T+7 买家/订单</TableHead><TableHead>T+14 买家/订单</TableHead><TableHead>T+28 买家/人·周/订单</TableHead><TableHead>象限</TableHead></TableRow></TableHeader><TableBody><TableRow><TableCell colSpan={7}>当前没有可展示的归因数据。</TableCell></TableRow></TableBody></Table></div></TableFrame></> : <>
      {props.data.batch.confounder_flags.length > 0 && <Alert variant="warning"><AlertDescription>存在共同影响因素：{props.data.batch.confounder_flags.join('、')}。归因结果仅作观察，不代表单一改版造成因果变化。</AlertDescription></Alert>}
      <div className="ozon-keywords-hit-rates" aria-label="目标词命中率">{([['曝光', props.data.hitRates.exposure], ['SERP 前 36', props.data.hitRates.serpTop36], ['产生订单', props.data.hitRates.ordered]] as const).map(([name, value]) => <article key={name}><span>{name}命中率</span><strong>{value.rate === null ? '—' : `${(value.rate * 100).toFixed(1)}%`}</strong><small>{value.hits} / {value.total} 目标词</small></article>)}</div>
      <Alert variant="info" className="ozon-keywords-order-delta"><AlertDescription>订单变化：总计 {metricLabel(props.data.orderDelta.total)} 单；目标词归因 {metricLabel(props.data.orderDelta.attributed)} 单；未归因余量 {metricLabel(props.data.orderDelta.unattributed)} 单。</AlertDescription></Alert>
      <div className="ozon-keywords-window-grid"><article><span>B0 基线</span><strong>{props.data.windows.baselineEnd} 前最近完整 7 日</strong></article><article><span>D0 过渡</span><strong>{props.data.transition.status === 'pending' ? `待采集（${props.data.transition.expectedDate ?? '日期待定'}）` : `${metricLabel(props.data.transition.orderedItems)} 单`}</strong><small>仅展示，不进入 delta</small></article><article><span>T+7</span><strong>{props.data.windows.t7.start} – {props.data.windows.t7.end}</strong></article><article><span>T+14</span><strong>{props.data.windows.t14.start} – {props.data.windows.t14.end}</strong></article><article><span>T+28</span><strong>{props.data.windows.t28.start} – {props.data.windows.t28.end}</strong></article></div>
      <Tabs value={quadrant} onValueChange={setQuadrant} className="ozon-keywords-quadrants"><TabsList size="compact" aria-label="关键词象限筛选">{([['all','全部'],['new','新词'],['lost','流失'],['surge','增长'],['decline','下降']] as const).map(([key,label]) => { const highRiskCount = props.data!.terms.filter((item) => item.quadrant === 'lost' && (item.baseline?.orderedItems ?? 0) > 0).length; return <TabsTab key={key} value={key} data-testid={`keyword-quadrant-${key}`} aria-label={key === 'lost' ? `${label}，高风险订单词 ${highRiskCount}` : label}>{label}{key === 'lost' && highRiskCount > 0 && <Badge size="sm" variant="error">高风险 {highRiskCount}</Badge>}</TabsTab> })}</TabsList></Tabs>
      <TableFrame id="keyword-attribution-table-frame" data-short-list={terms.length <= 6 ? 'true' : undefined} className="ozon-keywords-table-frame" columns={[{ key: 'keyword', align: 'left', role: 'text' }, { key: 'translation', align: 'left', role: 'text' }, { key: 'baseline', align: 'right', role: 'numeric', width: 150 }, { key: 't7', align: 'right', role: 'numeric', width: 150 }, { key: 't14', align: 'right', role: 'numeric', width: 150 }, { key: 't28', align: 'right', role: 'numeric', width: 170 }, { key: 'quadrant', align: 'center', role: 'text', width: 100 }]} footer={<><StickyTableHorizontalProxy rootSelector="#keyword-attribution-table-frame" empty={!terms.length} label="SKU 关键词归因表横向滚动"/><PaginationBar aria-label="SKU 关键词归因分页" className="ozon-keywords-pagination-bar" pageSize={<label className="ozon-keywords-page-size">每页 <Select value={String(pageSize)} onValueChange={(value) => { setPageSize(Number(value ?? '10')); setPage(1) }}><SelectTrigger size="compact" aria-label="归因每页行数"><SelectValue/></SelectTrigger><SelectContent>{[10, 20, 50].map((size) => <SelectItem key={size} value={String(size)}>{size} 行</SelectItem>)}</SelectContent></Select>共 {terms.length} 条</label>} controls={<Pagination><PaginationContent><PaginationItem><Button size="compact" variant="outline" aria-label="归因上一页" disabled={page <= 1} onClick={() => setPage(Math.max(1, page - 1))}><ChevronLeftIcon size={16}/></Button></PaginationItem><PaginationItem><Button size="compact" variant="outline" aria-label="归因下一页" disabled={page >= totalPages} onClick={() => setPage(Math.min(totalPages, page + 1))}><ChevronRightIcon size={16}/></Button></PaginationItem></PaginationContent></Pagination>} range={`第 ${terms.length ? (page - 1) * pageSize + 1 : 0}-${Math.min(page * pageSize, terms.length)} 条，共 ${terms.length} 条`}/></>}><div className="ozon-keywords-table-wrap"><Table containerless className="ozon-pages-table" aria-label="SKU 关键词归因"><TableHeader><TableRow><TableHead>俄语关键词</TableHead><TableHead>中文翻译</TableHead><TableHead>B0 买家/订单</TableHead><TableHead>T+7 买家/订单</TableHead><TableHead>T+14 买家/订单</TableHead><TableHead>T+28 买家/人·周/订单</TableHead><TableHead>象限</TableHead></TableRow></TableHeader><TableBody>{visibleTerms.map((item) => <TableRow key={item.queryNorm} data-risk={item.quadrant === 'lost' ? 'high' : undefined}><TableCell className="ozon-keywords-russian"><span>{item.queryRu}</span></TableCell><TableCell>{props.editingTerm === item.queryNorm ? <div className="ozon-keywords-translation-editor"><Input size="compact" aria-label="中文翻译" value={props.translationDraft} onChange={(event) => props.setTranslationDraft(event.target.value)}/><Input size="compact" aria-label="意图说明" value={props.intentDraft} onChange={(event) => props.setIntentDraft(event.target.value)} placeholder="意图说明（可选）"/><div className="ozon-keywords-translation-actions"><Button size="compact" disabled={props.saving} onClick={() => props.onSave(item)}>保存并锁定</Button><Button size="compact" variant="outline" onClick={props.onCancel}>取消</Button></div></div> : <div className="ozon-keywords-translation">{item.translation || <span className="ozon-keywords-null">—</span>}{item.humanVerified ? <Tooltip><TooltipTrigger render={<span className="ozon-keywords-lock" tabIndex={0} aria-label="翻译已人工确认"><LockKeyholeIcon size={14}/></span>}/><TooltipPopup>人工确认翻译不会被机器结果覆盖。</TooltipPopup></Tooltip> : props.canEdit && <Button size="compact" variant="ghost" onClick={() => props.onEdit(item)} aria-label={`编辑 ${item.queryRu} 的翻译`}>编辑</Button>}</div>}</TableCell><TableCell>{item.baseline ? `${metricLabel(item.baseline.buyersSearched)} / ${metricLabel(item.baseline.orderedItems)}` : '—'}</TableCell><TableCell>{item.t7.status === 'pending' ? `待采集（${item.t7.expectedDate ?? '日期待定'}）` : `${metricLabel(item.t7.buyersSearched)} / ${metricLabel(item.t7.orderedItems)}`}</TableCell><TableCell>{item.t14.status === 'pending' ? `待采集（${item.t14.expectedDate ?? '日期待定'}）` : `${metricLabel(item.t14.buyersSearched)} / ${metricLabel(item.t14.orderedItems)}`}</TableCell><TableCell>{item.t28.status === 'pending' ? `待采集（${item.t28.expectedDate ?? '日期待定'}）` : `${metricLabel(item.t28.buyersSearched)} / ${metricLabel(item.t28.buyerWeeks)} / ${metricLabel(item.t28.orderedItems)}`}</TableCell><TableCell><Badge variant={item.quadrant === 'lost' ? 'error' : item.quadrant === 'surge' ? 'success' : item.quadrant === 'decline' ? 'warning' : 'secondary'}>{({ new: '新词', lost: '流失', surge: '增长', decline: '下降', stable: '稳定' } as Record<string, string>)[item.quadrant] ?? '稳定'}</Badge></TableCell></TableRow>)}{!terms.length && <TableRow><TableCell colSpan={7}>当前象限暂无关键词。</TableCell></TableRow>}</TableBody></Table></div></TableFrame>
    </>}
  </section>
}

function SkuThumb({ sku, imageUrl }: { sku: string; imageUrl?: string | null }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [imageUrl])
  return imageUrl && !failed ? <img className="ozon-keywords-sku-thumb" src={imageUrl} alt={`${sku} 商品缩略图`} loading="lazy" onError={() => setFailed(true)} /> : <span className="ozon-keywords-sku-thumb is-empty" role="img" aria-label={`${sku} 暂无商品图片`}>图</span>
}
