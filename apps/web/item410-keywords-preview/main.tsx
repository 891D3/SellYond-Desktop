import { StrictMode, useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { ToastProvider, toastManager } from '../src/components/ui/toast'
import '../src/index.css'
import { OzonKeywordsFeature } from '../src/features/ozon-keywords/index'
import { OzonOrdersFeature } from '../src/features/ozon-orders/index'
import { OzonOnlineProductsFeature } from '../src/features/ozon-online-products/index'
import { SupplierMasterDataFeature } from '../src/features/supplier-master-data/index'
import { ProductMasterDataFeature } from '../src/features/product-master-data/index'
import { ProcurementOrdersFeature } from '../src/features/procurement-orders/index'
import { AppShell } from '../src/shell/AppShell'
import type { AppPage } from '../src/shell/types'
import { installLocalApiBridge } from '../src/lib/local-api-bridge'

const orgId = 'preview-keywords-org'
if (new URLSearchParams(window.location.search).get('theme') === 'dark') document.documentElement.classList.add('dark')
const previewParams = new URLSearchParams(window.location.search)
const errorPreview = previewParams.has('error')
const previewEmpty = previewParams.has('empty') || previewParams.get('rows') === '0' || previewParams.get('fixture') === 'empty'
const previewState = previewEmpty ? 'empty' : 'normal'
const previewRowCount = Math.min(63, Math.max(0, Number(previewParams.get('rows') ?? 12)))
const usesDesktopFixture = Boolean(previewParams.get('page') && previewParams.get('page') !== 'ozon-keywords')
const pathRoute = window.location.pathname.split('/').filter(Boolean).at(-1)
const pathDefaultRoute = pathRoute === 'ozon-orders' || pathRoute === 'item410-ozon-orders'
  ? 'ozon-orders'
  : pathRoute === 'procurement-orders' || pathRoute === 'item410-procurement'
    ? 'procurement-orders'
    : 'ozon-keywords'
const sampleDate = '2026-12-30T09:00:00.000Z'
if (usesDesktopFixture) Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string) => {
  const empty = previewState === 'empty'
  if (command === 'config_get_desktop_settings') return { stores: empty ? [] : [{ id: 'preview-store', name: '合成 Ozon 门店', clientId: '****0001', clientSecretMasked: '****0002', environment: 'testing' }] }
  if (command === 'ozon_orders_list') return { items: empty ? [] : Array.from({ length: previewRowCount }, (_, index) => ({ id: `preview-order-${index + 1}`, postingNumber: index === 0 ? 'PREVIEW-POST-001' : `PREVIEW-POST-${String(index + 1).padStart(3, '0')}`, orderNumber: `PREVIEW-ORDER-${String(index + 1).padStart(3, '0')}`, rawStatus: 'awaiting_packaging', status: 'awaiting_packaging', amountMinor: 129900, currency: 'RUB', observedAt: sampleDate })) }
  if (command === 'ozon_order_status_counts') return { awaiting_packaging: empty ? 0 : 1, total: empty ? 0 : 1 }
  if (command === 'online_products_list') return { items: empty ? [] : Array.from({ length: previewRowCount }, (_, index) => ({ productId: `preview-product-${index + 1}`, offerId: `PREVIEW-OFFER-${String(index + 1).padStart(3, '0')}`, name: index === 0 ? '合成在线商品' : `合成在线商品 ${index + 1}`, status: 'on_sale', stock: 12, readyToSell: true, imagePath: null, priceMinor: 129900, currency: 'RUB', observedAt: sampleDate })) }
  if (command === 'sku_mappings_list') return { items: [] }
  if (command === 'products_list') return { products: empty ? [] : Array.from({ length: previewRowCount }, (_, index) => ({ id: `preview-product-${index + 1}`, product_code: index === 0 ? 'PREVIEW-PD-001' : `PREVIEW-PD-${String(index + 1).padStart(3, '0')}`, name: index === 0 ? '合成主数据商品' : `合成主数据商品 ${index + 1}`, name_zh: null, brand: null, category_id: null, description: '预览合成商品描述', length_mm: null, width_mm: null, height_mm: null, net_weight_g: null, spec_source: null, status: 'active', created_at: sampleDate, updated_at: sampleDate, sku_count: 1, supplier_count: 1, primary_image: null, image_count: 0, variants: [], price_min: '1299.00', price_max: '1299.00', last_actor_id: null, last_actor_type: 'user', last_actor_name: '预览用户' })) }
  if (command === 'master_data_skus') return { items: empty ? [] : Array.from({ length: previewRowCount }, (_, index) => ({ id: `preview-sku-${index + 1}`, productId: `preview-product-${index + 1}`, code: `PREVIEW-SKU-${String(index + 1).padStart(3, '0')}`, name: '合成规格 SKU' })) }
  if (command === 'suppliers_list') return { items: empty ? [] : Array.from({ length: previewRowCount }, (_, index) => ({ id: `preview-supplier-${index + 1}`, supplier_code: `PREVIEW-SUP-${String(index + 1).padStart(3, '0')}`, name: index === 0 ? '合成供应商' : `合成供应商 ${index + 1}`, status: 'active', source_platform: '1688', created_at: sampleDate, updated_at: sampleDate })) }
  if (command === 'procurement_documents_list') return { items: empty ? [] : Array.from({ length: previewRowCount }, (_, index) => ({ id: `preview-procurement-${index + 1}`, orderCode: index === 0 ? 'PREVIEW-1688-001' : `PREVIEW-1688-${String(index + 1).padStart(3, '0')}`, orderNumber: `PREVIEW-1688-${String(index + 1).padStart(3, '0')}`, externalOrderId: `PREVIEW-1688-${String(index + 1).padStart(3, '0')}`, supplierName: '合成供应商', sourceOrderStatus: '交易成功', currency: 'CNY', totalAmountMinor: 88900, createdAt: sampleDate, updatedAt: sampleDate, lines: [{ id: `preview-procurement-line-${index + 1}`, productName: '合成采购商品', quantity: 1, unitAmountMinor: 88900, lineGoodsAmountRawMinor: 88900, lineGoodsAmountNetMinor: 88900 }] })) }
  if (command === 'ozon_sync_state') return { status: 'idle' }
  return {}
} } } })
if (usesDesktopFixture) installLocalApiBridge()
if (!window.location.hash) {
  const routeHash = pathDefaultRoute === 'ozon-keywords' ? `#ozon-keywords?sku=OZ-SKU-001&batchId=preview-batch-001&term=${encodeURIComponent('кухонная полка 1')}` : `#${pathDefaultRoute}`
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${routeHash}`)
}
const skuValues = Array.from({ length: previewRowCount }, (_, index) => `OZ-SKU-${String(index + 1).padStart(3, '0')}`)
const image = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="8" fill="#b7c8d8"/><circle cx="32" cy="32" r="16" fill="#506b82"/></svg>')}`
const metric = (seed: number) => ({ buyersSearched: seed * 128, buyerWeeks: seed * 74, orderedItems: seed * 9, orderedAmount: seed * 172.4, s2oProxy: seed / 100, status: 'ready' as const, expectedDate: null })
const overview = {
  store: { id: 'preview-store', name: '合成 Ozon 门店' }, alert: null,
  kpis: { watchedSkus: 12, queryCount: 28, buyersSearched: 43890, orderedItems: 2498, s2oProxy: 0.057 },
  rows: Array.from({ length: previewEmpty ? 0 : previewRowCount }, (_, index) => ({ sku: skuValues[index]!, query_norm: `кухонная полка ${index + 1}`, query_raw: `кухонная полка ${index + 1}`, start: '2026-12-01', end: '2026-12-07', buyersSearched: (index + 1) * 173, orderedItems: (index + 1) * 8, orderedAmount: (index + 1) * 440.25, avg_position: index + 1, zhTranslation: '厨房置物架', zhIntentNote: null, productImageUrl: image })),
  trend: Array.from({ length: 7 }, (_, index) => ({ start: `2026-12-${String(index + 1).padStart(2, '0')}`, end: `2026-12-${String(index + 7).padStart(2, '0')}`, buyersSearched: 900 + index * 270, orderedItems: 30 + index * 7 })),
  optimizationMarkers: [], skuRanking: (previewEmpty ? [] : skuValues).map((sku, index) => ({ sku, productImageUrl: image, productName: `合成产品 ${index + 1}`, offerId: `offer-${index + 1}`, buyersSearched: 1450 + index * 90, orderedItems: 86 + index * 4, s2oProxy: 0.059 + index / 1000 })),
}
const attribution = {
  batch: { batch_id: 'preview-batch-001', sku: skuValues[0], effective_at: '2026-12-03T09:00:00.000Z', changed_fields: ['title'], confounder_flags: [] },
  windows: { d0: '2026-12-03', baselineEnd: '2026-12-02', t7: { start: '2026-12-04', end: '2026-12-10' }, t14: { start: '2026-12-11', end: '2026-12-17' }, t28: { start: '2026-12-18', end: '2026-12-31' } },
  transition: metric(2), terms: Array.from({ length: 8 }, (_, index) => ({ queryNorm: `слово ${index + 1}`, queryRu: `русское ключевое слово ${index + 1}`, translation: `合成翻译 ${index + 1}`, intent: null, humanVerified: false, baseline: metric(index + 1), t7: metric(index + 2), t14: metric(index + 3), t28: metric(index + 4), cumulative28: metric(index + 5), quadrant: ['stable', 'surge', 'decline', 'lost'][index % 4]! })),
  hitRates: { exposure: { hits: 7, total: 8, rate: 0.875 }, serpTop36: { hits: 6, total: 8, rate: 0.75 }, ordered: { hits: 4, total: 8, rate: 0.5 } }, orderDelta: { total: 31, attributed: 24, unattributed: 7 },
}
const batches = { rows: skuValues.map((sku, index) => ({ batchId: `batch-${index + 1}`, sku, effectiveAt: `2026-12-${String((index % 28) + 1).padStart(2, '0')}T08:30:00.000Z`, type: ['title', 'tags', 'description'][index % 3]!, changedFields: ['title', 'tags'], targetKeywords: ['кухонная полка', 'организация кухни'], hypothesis: null, productImageUrl: image })), total: previewRowCount, page: 1, pageSize: 10 }
const runs = { rows: skuValues.slice(0, 8).map((sku, index) => ({ runId: `run-preview-${String(index + 1).padStart(3, '0')}`, status: index === 5 ? 'PARTIAL' : 'SUCCESS', sourceType: index % 2 ? 'browser' : 'desktop', startedAt: `2026-12-${String((index % 28) + 1).padStart(2, '0')}T08:30:00.000Z`, finishedAt: null, failureCode: index === 5 ? 'UPSTREAM_STALE' : null, errorSummary: null, stats: { skus_scraped: 12, queries_scraped: 48 }, runtimeMs: 182000 + index * 10000, lagMs: 60000, timedOut: false })), total: 8, page: 1, pageSize: 10 }
const jobs = { rows: skuValues.slice(0, 8).map((sku, index) => ({ jobId: `job-preview-${index + 1}`, sku, queryRaw: `ключевое слово для поиска ${index + 1}`, region: 'Москва', status: index === 0 ? 'PENDING' : 'DONE', priority: index, scheduledFor: '2026-12-31' })), total: 8, page: 1, pageSize: 10 }
const tokens = { tokens: skuValues.slice(0, 5).map((_, index) => ({ id: `token-preview-${index + 1}`, store_id: 'preview-store', status: index === 4 ? 'revoked' : 'active', created_at: '2026-12-01T08:00:00.000Z', expires_at: index === 4 ? null : '2027-01-01T08:00:00.000Z' })) }
const makeResponse = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } })
const nativeFetch = window.fetch.bind(window)
window.fetch = async (input, init) => {
  if (errorPreview && String(input).includes('/api/')) return new Response(JSON.stringify({ error: 'desktop_upstream_error', message: 'RAW_BACKEND_SENTINEL_410' }), { status: 503, headers: { 'Content-Type': 'application/json' } })
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, window.location.origin)
  const path = url.pathname
  if (path.endsWith('/stores')) return makeResponse({ stores: [{ id: 'preview-store', accountName: '合成 Ozon 门店' }] })
  if (path.endsWith('/overview')) { const query = url.searchParams.get('term')?.toLocaleLowerCase() ?? ''; const noMatch = query.includes('no_match_synthetic_410') || previewEmpty; return makeResponse(noMatch ? { ...overview, rows: [], skuRanking: [] } : overview) }
  if (path.endsWith('/attribution')) return makeResponse(attribution)
  if (path.endsWith('/trajectory')) return makeResponse(previewEmpty ? { translation: null, series: [], serp: [] } : { translation: { translation: '合成翻译', humanVerified: true }, series: skuValues.slice(0, 10).map((sku, index) => ({ sku, start: `2026-12-${String(index + 1).padStart(2, '0')}`, end: `2026-12-${String(index + 7).padStart(2, '0')}`, buyersSearched: 300 + index * 27, orderedItems: 12 + index })), serp: [{ sku: skuValues[0], checkedAt: '2026-12-31T08:00:00.000Z', hasWarning: false, foundInTopN: true, rankPos: 2, competitors: skuValues.slice(0, 10).map((sku, index) => ({ sku: `COMP-${sku}`, rank_pos: index + 1, title: `合成竞品 ${index + 1}`, productImageUrl: image })) }] })
  if (path.endsWith('/batches')) return makeResponse(previewEmpty ? { ...batches, rows: [], total: 0 } : batches)
  if (path.endsWith('/ops/runs')) return makeResponse(previewEmpty ? { ...runs, rows: [], total: 0 } : runs)
  if (path.endsWith('/ops/jobs')) return makeResponse(previewEmpty ? { ...jobs, rows: [], total: 0 } : jobs)
  if (path.endsWith('/ops/tokens')) return makeResponse(previewEmpty ? { tokens: [] } : tokens)
  if (path.includes('/translations')) return makeResponse({ ok: true })
  return nativeFetch(input, init)
}

function Preview() {
  useEffect(() => {
    if (!previewParams.has('toast-fixture')) return
    // 仅在统一预览的合成 fixture 下发出一次结果提示，供六个真实页面共享验证 overlay。
    const timer = window.setTimeout(() => toastManager.add({ title: '预览操作已完成', description: '合成操作结果。', type: 'success', timeout: 3600 }), 250)
    return () => window.clearTimeout(timer)
  }, [])
  const defaultRoute = pathDefaultRoute as AppPage
  const initialPage = (previewParams.get('page') as AppPage | null) ?? defaultRoute
  const [page, setPage] = useState<AppPage>(initialPage)
  const content = page === 'ozon-keywords' ? <OzonKeywordsFeature organizationId={orgId} canEdit/> :
    page === 'ozon-orders' ? <OzonOrdersFeature organizationId={orgId} onOpenDesktopSettings={() => setPage('desktop-settings')}/> :
    page === 'ozon-online-products' ? <OzonOnlineProductsFeature organizationId={orgId} onOpenDesktopSettings={() => setPage('desktop-settings')}/> :
    page === 'suppliers' ? <SupplierMasterDataFeature organizationId={orgId} canRead canEdit/> :
    page === 'catalog' ? <ProductMasterDataFeature organizationId={orgId} canRead canEdit onImport={() => undefined}/> :
    page === 'procurement-orders' ? <ProcurementOrdersFeature organizationId={orgId} canEdit canCreateCatalog active/> : <section>预览空页</section>
  const panelLabels: Record<AppPage, string> = { workbench: '工作台', organization: '组织资料', members: '成员设置', roles: '角色与权限', catalog: '商品主数据', suppliers: '供应商主数据', channels: '门店主数据', 'procurement-orders': '采购单据', 'ozon-online-products': '在线商品', 'ozon-orders': '订单管理', 'ozon-keywords': '关键词分析', business: '业务参数', settings: '个人设置', 'desktop-settings': '桌面设置' }
  const shell = (child: ReactNode, shellPage: AppPage) => <AppShell page={shellPage} openPages={[shellPage]} organization={{ id: orgId, name: '合成演示组织', role: 'admin' }} user={{ email: 'preview@example.invalid' }} profile={{ display_name: '预览用户' }} canViewCatalog canViewOrders canViewKeywords canViewProcurement busy={false} notice="" deploymentLabel="TableFrame 预览" deploymentSha="synthetic" developmentBuild onNavigate={setPage} onClosePage={() => undefined} onSignOut={() => undefined} onDismissNotice={() => undefined}><div role="tabpanel" aria-label={panelLabels[shellPage]} className="page-tab-panel">{child}</div></AppShell>
  return shell(content, page)
}

createRoot(document.getElementById('root')!).render(<StrictMode><ToastProvider position="top-center"><Preview/></ToastProvider></StrictMode>)
