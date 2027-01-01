import { desktopAssetUrl, invoke, isDesktopRuntime } from './ipc-client'
import { sortProcurementOrdersByDate } from '../features/procurement-orders/procurement-date.js'

type JsonObject = Record<string, unknown>
type SyncSourceState = {
  source: string
  status: string
  startedAt?: string | null
  finishedAt?: string | null
  lastSuccessAt?: string | null
  errorCode?: string | null
  error?: string | null
}
type LocalStore = {
  id: string
  name: string
  clientId: string
  clientSecretMasked: string
  environment: string
  lastSyncedAt?: string | null
  lastSyncStatus?: string | null
  lastSyncSource?: string | null
  lastSyncStartedAt?: string | null
  lastSyncFinishedAt?: string | null
  lastSyncErrorCode?: string | null
  lastSyncError?: string | null
  syncStates?: SyncSourceState[]
}

/** 根据页面关心的 sync source 选择最准确的状态与时间；若无分源记录则兼容旧字段。 */
function resolveStoreSync(store: LocalStore, preferredSources: readonly string[]) {
  const states = Array.isArray(store.syncStates) ? store.syncStates.filter((item) => preferredSources.includes(item.source)) : []
  if (states.length === 0) {
    return {
      lastSyncStatus: store.lastSyncStatus ?? null,
      lastSyncedAt: store.lastSyncedAt ?? null,
      lastSyncSource: store.lastSyncSource ?? null,
      lastSyncStartedAt: store.lastSyncStartedAt ?? null,
      lastSyncFinishedAt: store.lastSyncFinishedAt ?? null,
      lastSyncErrorCode: store.lastSyncErrorCode ?? null,
      lastSyncError: null,
    }
  }
  // umbrella failed 与 child 同时存在时，优先显示具体失败 source 的错误详情。
  const childFailures = states.filter((state) => state.source !== 'ozon' && state.status === 'failed')
  const candidates = childFailures.length > 0 ? childFailures : states
  const sorted = [...candidates].sort((left, right) => {
    const runningDiff = (left.status === 'running' ? 0 : 1) - (right.status === 'running' ? 0 : 1)
    if (runningDiff !== 0) return runningDiff
    const leftTime = [left.finishedAt ?? '', left.startedAt ?? ''].sort().at(-1) ?? ''
    const rightTime = [right.finishedAt ?? '', right.startedAt ?? ''].sort().at(-1) ?? ''
    return rightTime.localeCompare(leftTime)
  })
  const selected = sorted[0]!
  return {
    lastSyncStatus: selected.status,
    lastSyncedAt: selected.lastSuccessAt ?? null,
    lastSyncSource: selected.source,
    lastSyncStartedAt: selected.startedAt ?? null,
    lastSyncFinishedAt: selected.finishedAt ?? null,
    lastSyncErrorCode: selected.errorCode ?? null,
    lastSyncError: selected.error ?? null,
  }
}

/** 读取本机返回的真实总数；仅在旧预览 mock 缺失该字段时回退到当前数组长度。 */
function readTotalCount(result: JsonObject, fallbackLength: number): number {
  if (typeof result.totalCount === 'number' && Number.isFinite(result.totalCount)) return Math.max(0, result.totalCount)
  if (typeof result.total === 'number' && Number.isFinite(result.total)) return Math.max(0, result.total)
  return fallbackLength
}

/** JSON 响应统一由本地桥接创建，避免任何浏览器或桌面 WebView 请求到远程 API。 */
function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })
}

/** IPC 失败统一给前端稳定错误码；Rust 上游错误正文已遮蔽凭证，桥接再截断控制字符和长度。 */
function desktopError(error: unknown): Response {
  const message = error instanceof Error ? error.message : '桌面请求失败。'
  const safeMessage = [...message].filter((character) => !/[\u0000-\u001f\u007f]/.test(character)).slice(0, 320).join('')
  return response({ error: 'desktop_upstream_error', message: safeMessage }, 500)
}

/** 从 FormData 或 JSON 请求体取得导入字段；其余请求不读取 body。 */
async function bodyObject(init?: RequestInit): Promise<JsonObject> {
  if (!init?.body) return {}
  if (init.body instanceof FormData) {
    const result: JsonObject = {}
    for (const [key, value] of init.body.entries()) result[key] = value
    return result
  }
  if (typeof init.body === 'string') {
    try { return JSON.parse(init.body) as JsonObject } catch { return {} }
  }
  return {}
}

/** 读取本机脱敏配置；浏览器预览不伪造已连接门店。 */
async function stores(): Promise<LocalStore[]> {
  const result = await invoke<{ stores: LocalStore[] }>('config_get_desktop_settings', undefined, { stores: [] })
  if (result.ok === false) throw new Error(result.message)
  return result.data.stores
}

async function command<T>(name: string, args: JsonObject | undefined, fallback: T): Promise<T> {
  const result = await invoke<T>(name, args, fallback)
  if (result.ok === false) throw new Error(result.message)
  return result.data
}

/** 对导入解析和写入不提供兜底数据，确保 IPC 失败时向用户报告真实错误。 */
async function requiredCommand<T>(name: string, args: JsonObject): Promise<T> {
  const result = await invoke<T>(name, args)
  if (result.ok === false) throw new Error(result.message)
  return result.data
}

/** 将现有页面的 API 形状适配到本机命令；浏览器预览读取合成数据、写入固定拒绝。 */
async function localApi(url: URL, init?: RequestInit): Promise<Response> {
  const path = url.pathname
  const method = (init?.method ?? 'GET').toUpperCase()
  const query = url.searchParams
  const configuredStores = await stores()
  const isOrdersStoreList = path === '/api/ozon/orders/stores'
  const webStores = configuredStores.map((store) => {
    const sync = resolveStoreSync(store, isOrdersStoreList ? ['ozon_orders', 'ozon'] : ['ozon_products', 'ozon'])
    return {
      id: store.id,
      accountName: store.name,
      name: store.name,
      credentialsConfigured: isDesktopRuntime(),
      latestRunId: null,
      lastSyncRunId: null,
      lastSyncStatus: sync.lastSyncStatus,
      lastSyncedAt: sync.lastSyncedAt,
      lastSyncSource: sync.lastSyncSource,
      lastSyncStartedAt: sync.lastSyncStartedAt,
      lastSyncFinishedAt: sync.lastSyncFinishedAt,
      lastSyncErrorCode: sync.lastSyncErrorCode,
      lastSyncError: sync.lastSyncError,
      lastSyncItemCount: 0,
      latestRun: null,
      autoSyncEnabled: false,
      globalAutoSyncEnabled: false,
      orgAutoSyncEnabled: false,
      effectiveAutoSyncEnabled: false,
      canManageAutoSync: false,
    }
  })

  if (/^\/api\/ozon\/(orders\/stores|stores|keyword-analysis\/stores)$/.test(path)) return response({ stores: webStores })

  // 工作台只依据本机真实记录判断是否已有可展示的数据；浏览器预览仍提供零数据基线。
  if (path === '/api/desktop/workbench-status' && method === 'GET') {
    const [products, suppliers, procurement, onlineProducts, orders] = await Promise.all([
      command<{ products: JsonObject[] }>('products_list', { search: '' }, { products: [] }),
      command<{ items: JsonObject[] }>('suppliers_list', undefined, { items: [] }),
      command<{ items: JsonObject[] }>('procurement_documents_list', { offset: 0, limit: 100 }, { items: [] }),
      command<{ items: JsonObject[] }>('online_products_list', { status: null, search: '', offset: 0, limit: 100 }, { items: [] }),
      command<{ items: JsonObject[] }>('ozon_orders_list', { status: null, offset: 0, limit: 100 }, { items: [] }),
    ])
    return response({ initialized: configuredStores.length > 0 || products.products.length > 0 || suppliers.items.length > 0 || procurement.items.length > 0 || onlineProducts.items.length > 0 || orders.items.length > 0, stores: configuredStores.length, products: products.products.length, suppliers: suppliers.items.length, procurement: procurement.items.length, onlineProducts: onlineProducts.items.length, orders: orders.items.length })
  }
  if (path === '/api/ozon/stores' && method === 'GET') return response({ stores: webStores })

  const orderList = path.match(/^\/api\/ozon\/stores\/([^/]+)\/orders$/)
  if (orderList && method === 'GET') {
    const offset = Math.max(0, Number(query.get('cursor') ?? 0) || 0)
    const limit = Math.max(1, Number(query.get('limit') ?? 50) || 50)
    const requestedStatus = query.get('status')
    const result = await command<{ items: JsonObject[]; totalCount?: number; total?: number }>('ozon_orders_list', { status: requestedStatus && requestedStatus !== 'all' ? requestedStatus : null, offset, limit }, { items: [], totalCount: 0 })
    const counts = await command<JsonObject>('ozon_order_status_counts', undefined, {})
    const orders = result.items.map((item) => orderForWeb(item))
    const totalCount = readTotalCount(result as JsonObject, orders.length)
    const nextCursor = orders.length > 0 && offset + orders.length < totalCount ? String(offset + orders.length) : null
    return response({ orders, counts, totalCount, nextCursor })
  }
  const orderDetail = path.match(/^\/api\/ozon\/stores\/[^/]+\/orders\/([^/]+)$/)
  if (orderDetail && method === 'GET') {
    const posting = decodeURIComponent(orderDetail[1] ?? '')
    const detail = await command<JsonObject | null>('ozon_order_detail', { orderId: posting }, null)
    return response({ order: detail ? orderForWeb(detail) : null })
  }
  if (/^\/api\/ozon\/stores\/[^/]+\/orders\/sync$/.test(path) && method === 'POST') {
    if (!isDesktopRuntime()) return readOnly()
    const result = await command<JsonObject>('ozon_orders_sync_now', undefined, { status: 'succeeded', pageCount: 0, itemCount: 0 })
    return response({ run: { status: result.status ?? 'succeeded', page_count: result.pageCount ?? 0, item_count: result.orders ?? result.itemCount ?? 0, error_category: null } })
  }
  if (/^\/api\/ozon\/order-sync-runs\//.test(path)) return response({ run: { status: 'succeeded', page_count: 0, item_count: 0, error_category: null } })
  if (/^\/api\/ozon\/stores\/[^/]+\/orders\/(label-candidates|labels)$/.test(path)) return isDesktopRuntime() ? response({ error: 'desktop_label_api_not_connected' }, 501) : response({ candidates: [], labels: [] })
  if (/^\/api\/organizations\/[^/]+\/ozon-order-sync-settings$/.test(path)) return response({ enabled: false })

  const productList = path.match(/^\/api\/ozon\/stores\/[^/]+\/products$/)
  if (productList && method === 'GET') {
    const offset = Math.max(0, Number(query.get('cursor') ?? 0) || 0)
    const limit = Math.max(1, Number(query.get('limit') ?? 50) || 50)
    const mappingStatus = query.get('mappingStatus')
    const requestedStatus = query.get('status')
    const result = await command<{ items: JsonObject[]; totalCount?: number; total?: number; linkedSkuCount?: number }>('online_products_list', { status: requestedStatus && requestedStatus !== 'all' ? requestedStatus : null, search: query.get('q') ?? '', mappingStatus: mappingStatus === 'linked' || mappingStatus === 'unlinked' ? mappingStatus : null, offset, limit }, { items: [], totalCount: 0, linkedSkuCount: 0 })
    const mappingResult = await command<{ items: JsonObject[] }>('sku_mappings_list', { skuId: null }, { items: [] })
    const products = result.items.map((item) => {
      const mapping = mappingResult.items.find((entry) => entry.externalSku === item.productId || entry.externalSku === item.offerId)
      return productForWeb(item, mapping)
    })
    const totalCount = readTotalCount(result as JsonObject, products.length)
    const linkedSkuCount = typeof result.linkedSkuCount === 'number' && Number.isFinite(result.linkedSkuCount)
      ? Math.max(0, result.linkedSkuCount)
      : products.filter((product) => product.linkedSku).length
    const nextCursor = products.length > 0 && offset + products.length < totalCount ? String(offset + products.length) : null
    return response({ products, nextCursor, totalCount, linkedSkuCount })
  }
  if (/^\/api\/ozon\/stores\/[^/]+\/products\/[^/]+\/mapping$/.test(path)) {
    const mappingPath = path.match(/^\/api\/ozon\/stores\/([^/]+)\/products\/([^/]+)\/mapping$/)
    const storeId = decodeURIComponent(mappingPath?.[1] ?? '')
    const productId = decodeURIComponent(mappingPath?.[2] ?? '')
    const mappings = await command<{ items: JsonObject[] }>('sku_mappings_list', { skuId: null }, { items: [] })
    const mapping = mappings.items.find((item) => item.externalSku === productId || item.id === `m-${productId}`) ?? null
    if (method === 'GET') return response({ mapping })
    if (isDesktopRuntime() && method === 'PUT') {
      const input = await bodyObject(init)
      return response(await command('sku_mapping_save', { mapping: { id: `m-${productId}`, storeId, externalSku: productId, offerId: productId, ...input } }, { saved: true }))
    }
    if (isDesktopRuntime() && method === 'DELETE') return response(await command('sku_mapping_delete', { storeId, externalSku: productId }, true))
    return readOnly()
  }
  if (/^\/api\/ozon\/stores\/[^/]+\/sync$/.test(path) && method === 'POST') {
    if (!isDesktopRuntime()) return readOnly()
    const result = await command<JsonObject>('ozon_products_sync_now', undefined, { status: 'succeeded', pageCount: 0, itemCount: 0 })
    return response({ run: { id: 'local-sync', status: result.status ?? 'succeeded', pageCount: result.pageCount ?? 0, itemCount: result.products ?? result.itemCount ?? 0, errorCategory: null } })
  }
  if (/^\/api\/ozon\/sync-runs\//.test(path)) return response({ run: { id: 'local-sync', status: 'succeeded', pageCount: 0, itemCount: 0, errorCategory: null } })
  if (path === '/api/ozon/skus') {
    const result = await command<{ items: JsonObject[] }>('master_data_skus', { search: query.get('q') ?? '' }, { items: [] })
    return response({ skus: result.items.map((sku) => ({ ...sku, productCode: sku.code, productName: sku.name ?? '', variantAttributes: {} })) })
  }

  if (/^\/api\/organizations\/[^/]+\/suppliers$/.test(path)) {
    if (method === 'GET') {
      const result = await command<{ items: JsonObject[] }>('suppliers_list', undefined, { items: [] })
      const search = (query.get('q') ?? '').trim().toLocaleLowerCase()
      const allSuppliers = result.items.map((item) => ({ id: String(item.id), supplier_code: String(item.supplier_code ?? ''), name: String(item.name), status: item.status === 'inactive' ? 'archived' : 'active', source_platform: item.source_platform == null ? null : String(item.source_platform), source_url: item.source_url == null ? null : String(item.source_url), invoice_tax_rate_percent: item.invoice_tax_rate_percent == null ? null : String(item.invoice_tax_rate_percent), lead_time_min_days: typeof item.lead_time_min_days === 'number' ? item.lead_time_min_days : null, lead_time_max_days: typeof item.lead_time_max_days === 'number' ? item.lead_time_max_days : null, linked_products: Array.isArray(item.linked_products) ? item.linked_products.map(String) : [], linked_product_count: Number(item.linked_product_count ?? 0), linked_sku_count: Number(item.linked_sku_count ?? 0), created_at: String(item.created_at ?? ''), updated_at: String(item.updated_at ?? ''), last_actor_type: item.last_actor_type === 'integration' ? 'integration' : item.last_actor_type === 'system' ? 'system' : item.last_actor_type === 'unknown' ? 'unknown' : 'user', last_actor_name: String(item.last_actor_name ?? '') }))
      const filteredSuppliers = search
        ? allSuppliers.filter((item) => item.name.toLocaleLowerCase().includes(search) || item.supplier_code.toLocaleLowerCase().includes(search))
        : allSuppliers
      const pageSize = Math.max(1, Math.min(200, Number(query.get('pageSize') ?? 20) || 20))
      const totalPages = Math.max(1, Math.ceil(filteredSuppliers.length / pageSize))
      const page = Math.max(1, Math.min(totalPages, Number(query.get('page') ?? 1) || 1))
      const suppliers = filteredSuppliers.slice((page - 1) * pageSize, page * pageSize)
      return response({ suppliers, pagination: { page, pageSize, total: filteredSuppliers.length, skuTotal: 0 } })
    }
    if (!isDesktopRuntime()) return readOnly()
    const input = await bodyObject(init)
    if (method === 'POST') {
      const supplier = supplierFromInput(input, String(input.id ?? `supplier-${Date.now()}`))
      const saved = await command<{ id: string; supplierCode: string }>('supplier_save', { supplier }, { id: String(supplier.id), supplierCode: '' })
      supplier.supplier_code = saved.supplierCode
      return response({ bundle: { supplier } })
    }
    return readOnly()
  }
  const supplierDetail = path.match(/^\/api\/organizations\/[^/]+\/suppliers\/([^/]+)$/)
  if (supplierDetail && method === 'PATCH' && isDesktopRuntime()) {
    const supplier = supplierFromInput(await bodyObject(init), decodeURIComponent(supplierDetail[1] ?? ''))
    await command('supplier_save', { supplier }, {})
    return response({ supplier })
  }
  if (supplierDetail && method === 'DELETE' && isDesktopRuntime()) return response(await command('supplier_deactivate', { supplierId: decodeURIComponent(supplierDetail[1] ?? '') }, true))

  if (/^\/api\/organizations\/[^/]+\/channel-accounts$/.test(path) && method === 'GET') {
    return response({ accounts: webStores.map((store) => ({ id: store.id, organizationId: 'local', platform: 'ozon', accountName: store.accountName, timezone: 'Europe/Moscow', fulfillmentMode: 'fbs', platformAccountName: null, platformCountry: null, accountStatus: 'active', connectionStatus: store.credentialsConfigured ? 'connected' : 'unconnected', credentialsConfigured: store.credentialsConfigured, lastVerifiedAt: null, apiKeyExpiresAt: null })) })
  }
  if (/^\/api\/organizations\/[^/]+\/channel-accounts\/ozon$/.test(path) || /^\/api\/organizations\/[^/]+\/channel-accounts\/[^/]+\/ozon-credentials$/.test(path)) {
    if (!isDesktopRuntime()) return readOnly()
    const input = await bodyObject(init)
    const result = await command<LocalStore>('config_save_desktop_store', { input: { name: input.accountName ?? input.name ?? 'Ozon 门店', clientId: input.clientId ?? '', clientSecret: input.apiKey ?? input.clientSecret ?? '', environment: 'production' } }, { id: 'ozon', name: 'Ozon 门店', clientId: '', clientSecretMasked: '', environment: 'production' })
    const account = { id: result.id, organizationId: 'local', platform: 'ozon', accountName: result.name, timezone: 'Europe/Moscow', fulfillmentMode: 'fbs', platformAccountName: null, platformCountry: null, accountStatus: 'active', connectionStatus: 'connected', credentialsConfigured: true, lastVerifiedAt: null, apiKeyExpiresAt: null }
    return response({ account })
  }

  if (/^\/api\/organizations\/[^/]+\/supplier-suggestions$/.test(path)) {
    const result = await command<{ items: JsonObject[] }>('suppliers_list', undefined, { items: [] })
    return response({ suppliers: result.items.filter((item) => item.status !== 'inactive').map((item) => ({ id: item.id, supplier_code: item.supplier_code, name: item.name, status: 'active', source_platform: null })) })
  }
  if (/^\/api\/organizations\/[^/]+\/products$/.test(path) && method === 'GET') {
    const result = await command<{ products: JsonObject[] }>('products_list', { search: query.get('q') ?? '' }, { products: [] })
    return response({ products: result.products })
  }
  const productDetail = path.match(/^\/api\/organizations\/[^/]+\/products\/([^/]+)$/)
  if (productDetail && method === 'GET') {
    const id = decodeURIComponent(productDetail[1] ?? '')
    const [list, skus] = await Promise.all([
      command<{ products: JsonObject[] }>('products_list', { search: '' }, { products: [] }),
      command<{ items: JsonObject[] }>('master_data_skus', { search: '' }, { items: [] }),
    ])
    const product = list.products.find((item) => item.id === id) ?? null
    const variantRows = skus.items.filter((item) => item.productId === id).map((item) => ({ id: item.id, sku_code: item.code, variant_attributes: {}, barcode: null, unit_code: 'pcs', packaging: null }))
    return response({ bundle: { product, skus: variantRows, media: [], offers: [] } })
  }
  if (/^\/api\/organizations\/[^/]+\/products$/.test(path) && method === 'POST' || productDetail && method === 'PATCH') {
    if (!isDesktopRuntime()) return readOnly()
    const id = productDetail ? decodeURIComponent(productDetail[1] ?? '') : undefined
    const input = await bodyObject(init)
    const saved = await command<JsonObject>('product_save', { product: { ...input, id } }, {})
    const products = await command<{ products: JsonObject[] }>('products_list', { search: '' }, { products: [] })
    return response({ bundle: { product: products.products.find((item) => item.id === saved.id) ?? null, skus: [], media: [], offers: [] } })
  }
  if (/^\/api\/organizations\/[^/]+\/products\/[^/]+\/media\/order$/.test(path) && method === 'PUT') {
    const input = await bodyObject(init)
    return Array.isArray(input.mediaIds) && input.mediaIds.length > 0 ? readOnly() : response({ saved: true })
  }
  if (/^\/api\/organizations\/[^/]+\/products\/[^/]+\/media$/.test(path) && method === 'POST') return readOnly()

  if (/^\/api\/organizations\/[^/]+\/procurement\/orders$/.test(path) && method === 'GET') {
    const requestedPurpose = query.get('productAttribute')
    const result = await command<{ items: JsonObject[] }>('procurement_documents_list', { search: query.get('q') ?? '', purpose: requestedPurpose && requestedPurpose !== 'all' ? requestedPurpose : null }, { items: [] })
    const sortedOrders = sortProcurementOrdersByDate(result.items)
    const allLines = sortedOrders.flatMap(procurementLinesForWeb)
    const orderCodes = [...new Set(allLines.map((line) => String(line.orderCode ?? '')).filter(Boolean))]
    const orderRankByCode = new Map(orderCodes.map((code, index) => [code, index + 1]))
    const statusByOrder = new Map(allLines.map((line) => [String(line.orderCode ?? ''), String(line.lifecycleStatus ?? line.orderStatus ?? '')]))
    const successfulOrders = [...statusByOrder.values()].filter((status) => status === 'successful').length
    const closedOrders = [...statusByOrder.values()].filter((status) => status === 'closed').length
    const pageSize = Math.max(1, Math.min(200, Number(query.get('pageSize') ?? 50) || 50))
    const totalPages = Math.max(1, Math.ceil(allLines.length / pageSize))
    const page = Math.max(1, Math.min(totalPages, Number(query.get('page') ?? 1) || 1))
    const lines = allLines.slice((page - 1) * pageSize, page * pageSize)
    const pageOrderRanks = [...new Set(lines.map((line) => orderRankByCode.get(String(line.orderCode ?? ''))).filter((rank): rank is number => typeof rank === 'number'))].sort((left, right) => left - right)
    const latestImportAt = result.items.map((item) => String(item.updatedAt ?? '')).filter(Boolean).sort().at(-1) ?? null
    return response({ filter: query.get('filter') ?? 'all', counts: { all: allLines.length, unclassified: allLines.length, unclassifiedOrders: statusByOrder.size, pendingSku: 0, awaitingReceipt: 0, giftConsumable: 0, personalUse: 0, received: 0, successful: successfulOrders, closed: closedOrders }, pagination: { page, pageSize, totalCount: allLines.length, totalPages }, orderSummary: { totalOrders: orderCodes.length, pageOrderRanks, latestImportAt }, sourcePlatforms: ['1688'], lines })
  }
  const procurementDocument = path.match(/^\/api\/organizations\/[^/]+\/procurement\/orders\/([^/]+)$/)
  if (procurementDocument && method === 'GET') {
    const detail = await command<JsonObject | null>('procurement_document_detail', { documentId: decodeURIComponent(procurementDocument[1] ?? '') }, null)
    return response({ order: detail })
  }
  if (/^\/api\/organizations\/[^/]+\/procurement\/orders$/.test(path) && ['POST', 'PUT', 'PATCH'].includes(method)) {
    if (!isDesktopRuntime()) return readOnly()
    const input = await bodyObject(init)
    return response(await command('procurement_document_save', { document: input }, {}))
  }
  if (/^\/api\/organizations\/[^/]+\/products\/code-preview$/.test(path)) return response({ productCode: 'PD2026120001' })
  if (/^\/api\/organizations\/[^/]+\/procurement\/purpose$/.test(path) && method === 'PATCH') {
    if (!isDesktopRuntime()) return response({ error: '桌面预览暂不支持保存采购用途。' }, 403)
    const input = await bodyObject(init)
    const lineIds = Array.isArray(input.lineIds) ? input.lineIds.filter((value): value is string => typeof value === 'string') : []
    if (lineIds.length === 0 || lineIds.length > 500 || lineIds.length !== (Array.isArray(input.lineIds) ? input.lineIds.length : 0)) return response({ error: '请选择有效的采购行后重试。' }, 400)
    if (typeof input.purpose !== 'string') return response({ error: '采购用途无效，请重新选择。' }, 400)
    return response(await requiredCommand<JsonObject>('procurement_mark_purpose', { lineIds, purpose: input.purpose }))
  }
  if (/^\/api\/organizations\/[^/]+\/procurement\/import-preview$/.test(path) && method === 'POST') return importPreview(init)
  if (/^\/api\/organizations\/[^/]+\/procurement\/import$/.test(path) && method === 'POST') return importCommit(init)
  if (/^\/api\/organizations\/[^/]+\/procurement\/orders\/[^/]+$/.test(path) && method === 'GET') return response({ order: null })
  if (/^\/api\/organizations\/[^/]+\/procurement\//.test(path)) return method === 'GET' ? response({ items: [], lines: [], candidates: [], memories: [], changedCount: 0 }) : readOnly()

  if (path.endsWith('/keyword-analysis/stores')) return response({ stores: webStores })
  if (path.endsWith('/keyword-analysis/overview')) return keywordOverview(configuredStores[0], query.get('storeId') ?? configuredStores[0]?.id ?? 'ozon', query.get('sku'), query.get('from'), query.get('to'))
  if (path.endsWith('/keyword-analysis/attribution')) return keywordAttribution(query.get('storeId') ?? configuredStores[0]?.id ?? 'ozon', query.get('sku') ?? '')
  if (path.endsWith('/keyword-analysis/translations') && method === 'GET') {
    const result = await command<{ items: JsonObject[] }>('keyword_translation_view', { storeId: query.get('storeId') ?? configuredStores[0]?.id ?? 'ozon', sku: null }, { items: [] })
    return response({ translations: result.items.map((item) => ({ queryNorm: item.query_norm, queryRu: item.query_sample_ru, translation: item.zh_translation, intent: item.zh_intent_note, humanVerified: item.human_verified === 1 })) })
  }
  if (path.endsWith('/keyword-analysis/translations') && method === 'PUT') {
    if (!isDesktopRuntime()) return readOnly()
    const input = await bodyObject(init)
    return response(await command('keyword_review_write', { input: { storeId: query.get('storeId') ?? configuredStores[0]?.id ?? 'ozon', sku: query.get('sku'), queryNorm: input.queryNorm, note: input.intent ?? input.translation ?? '' } }, { saved: true }))
  }
  if (path.endsWith('/keyword-analysis/trajectory') && method === 'GET') return keywordTrajectory(query.get('storeId') ?? configuredStores[0]?.id ?? 'ozon', query.get('queryNorm') ?? '', query.get('sku'))
  if (path.endsWith('/keyword-analysis/batches') && method === 'GET') return keywordBatches(query)
  if (path.endsWith('/keyword-analysis/ops/runs') && method === 'GET') return keywordRuns(query)
  if (path.endsWith('/keyword-analysis/ops/jobs') && method === 'GET') return keywordJobs(query)
  if (path.endsWith('/keyword-analysis/ops/tokens') && method === 'GET') return response({ error: '桌面端暂不支持独立采集器令牌管理。' }, 501)
  if (path.startsWith('/api/ozon/keyword-analysis')) return response({ error: 'desktop_keyword_view_not_supported' }, 404)

  if (path.startsWith('/api/organizations/')) return method === 'GET' ? response({ items: [], candidates: [], memories: [], lines: [], events: [] }) : readOnly()
  if (path.startsWith('/api/ozon/')) return method === 'GET' ? response({ items: [], stores: webStores, products: [], orders: [], counts: {}, totalCount: 0, nextCursor: null }) : readOnly()
  return response({})
}

function orderForWeb(item: JsonObject): JsonObject {
  const items = Array.isArray(item.items) ? item.items as JsonObject[] : []
  const deliveryMethod = typeof item.deliveryMethod === 'string' ? item.deliveryMethod : typeof item.deliveryMethodName === 'string' ? item.deliveryMethodName : null
  const warehouseName = typeof item.warehouseName === 'string' ? item.warehouseName : typeof item.warehouse === 'string' ? item.warehouse : null
  const providerId = typeof item.tplProviderId === 'string' || typeof item.tplProviderId === 'number' ? String(item.tplProviderId) : null
  const amountMinor = typeof item.amountMinor === 'number' ? item.amountMinor : null
  return {
    id: item.id, postingNumber: item.postingNumber, orderNumber: item.orderNumber ?? null, fulfillmentScheme: 'fbs', fulfillmentSubtype: 'unknown', deliveryMethod, trackingNumber: item.trackingNumber ?? null, destinationCity: null, tplIntegrationType: null, tplProviderId: providerId, tplProviderName: item.tplProviderName ?? null, warehouseName, rawStatus: item.rawStatus ?? 'unknown', rawSubstatus: null, normalizedStatus: item.status ?? 'unknown', observedAt: item.observedAt ?? '', shipmentDate: item.shipmentDate ?? null, inProcessAt: item.inProcessAt ?? null, deliveringDate: item.deliveringDate ?? null, currencyCode: item.currency ?? null, productsAmount: amountMinor === null ? null : (amountMinor / 100).toFixed(2), items: items.map((line) => ({ id: line.id, offerId: line.offerId ?? null, ozonSku: line.ozonSku ?? null, name: line.name ?? null, quantity: line.quantity ?? 0, price: line.price ?? null, currencyCode: line.currencyCode ?? item.currency ?? null, imageUrl: line.imageUrl ?? null, localImageProductId: line.imageProductId ?? null, internalSkuCode: line.internalSkuCode ?? null })), requirements: null, barcodes: null, availableActions: [], cancellationStage: null, cancelReasonId: null, cancellationInitiator: 'unknown', affectCancellationRating: null, wasRegressed: false,
  }
}

function productForWeb(item: JsonObject, mapping?: JsonObject): JsonObject {
  const status = item.status === 'on_sale' ? 'on_sale' : item.status === 'off_sale' ? 'archived' : 'unknown'
  const amount = item.priceMinor === null ? null : (Number(item.priceMinor) / 100).toFixed(2)
  const images = Array.isArray(item.imageUrls) ? item.imageUrls.filter((value): value is string => typeof value === 'string') : []
  const marketingAmount = typeof item.marketingSellerPrice === 'string' ? item.marketingSellerPrice : null
  const minimumAmount = typeof item.minPrice === 'string' ? item.minPrice : null
  const localImage = desktopAssetUrl(typeof item.imagePath === 'string' ? item.imagePath : null)
  return { id: item.productId, productId: item.productId, offerId: item.offerId ?? '', ozonSku: item.ozonSku ?? null, title: item.name ?? null, observedVisibility: status === 'on_sale' ? 'VISIBLE' : status === 'archived' ? 'ARCHIVED' : 'UNKNOWN', status, observedAt: item.observedAt ?? null, primaryImageUrl: item.mainImageUrl ?? localImage ?? null, localImageProductId: typeof item.mainImageUrl === 'string' || typeof item.imagePath === 'string' ? item.productId : null, imageUrls: images, websitePrice: amount, currencyCode: item.currency ?? null, warehouseStock: String(item.stock), rfbsStock: item.rfbsStock ?? null, priceMetrics: { price: { amount, currencyCode: item.currency ?? null }, marketingSellerPrice: { amount: marketingAmount, currencyCode: item.currency ?? null }, minPrice: { amount: minimumAmount, currencyCode: item.currency ?? null } }, reviewCount: typeof item.reviewCount === 'number' ? item.reviewCount : null, rating: typeof item.rating === 'string' ? item.rating : null, contentRating: typeof item.contentRating === 'string' ? item.contentRating : null, volumeWeightValue: typeof item.volumeWeightValue === 'string' ? item.volumeWeightValue : null, volumeWeightUnit: typeof item.volumeWeightValue === 'string' ? 'kg' : null, warehouseStockDetails: {}, metricSourceState: {}, sourceCreatedAt: typeof item.sourceCreatedAt === 'string' ? item.sourceCreatedAt : null, linkedSku: mapping ? { id: mapping.skuId, code: mapping.externalSku, productName: '' } : null }
}

/** 将 SQLite 的单据头和真实采购行展平为现有表格行契约；不补造缺失明细或费用项。 */
function procurementLinesForWeb(order: JsonObject): JsonObject[] {
  const lines = Array.isArray(order.lines) ? order.lines as JsonObject[] : []
  const amount = Number(order.totalAmountMinor ?? 0) / 100
  // migration 005 的新增列是 NOT NULL DEFAULT 0：旧 v4 行恢复后这些列会是 0，
  // 不能用 ?? 让 0 覆盖旧列里的真实金额；当新列为 0 且旧值 > 0 时回退旧值。
  const goodsTotalFallback = lines.reduce((sum, line) => sum + Number(line.lineGoodsAmountNetMinor || Number(line.quantity ?? 0) * Number(line.unitAmountMinor || 0)), 0)
  const lineGoodsTotal = Number(order.goodsTotalMinor || goodsTotalFallback) / 100
  const lineIds = lines.map((line) => String(line.id ?? ''))
  return lines.map((line) => {
    const quantity = Number(line.quantity ?? 0)
    const unitPrice = Number(line.unitPriceMinor || line.unitAmountMinor || 0) / 100
    const lineAmount = Number(line.lineGoodsAmountRawMinor || quantity * Number(line.unitAmountMinor || 0)) / 100
    const lineNet = Number(line.lineGoodsAmountNetMinor || line.lineGoodsAmountRawMinor || line.unitAmountMinor || 0) / 100
    const sourceOrderStatus = String(order.sourceOrderStatus ?? '')
    const orderStatus = order.orderStatus === 'closed' || sourceOrderStatus === '交易关闭' ? 'closed' : sourceOrderStatus === '交易成功' ? 'successful' : 'in_transit'
    return {
      id: line.id, orderCode: order.orderCode ?? '', externalOrderId: order.externalOrderId ?? order.orderNumber ?? '', supplierName: order.supplierName ?? '未知供应商', sourceOrderStatus: sourceOrderStatus || (orderStatus === 'closed' ? '交易关闭' : '交易成功'), orderStatus, logisticsCompany: null, trackingNumber: null, orderedAt: order.orderedAt ?? order.createdAt ?? null,
      orderLineCount: lines.length, orderLineIds: lineIds, goodsTotalAmount: lineGoodsTotal.toFixed(2), shippingFeeAmount: (Number(line.shippingFeeMinor ?? 0) / 100).toFixed(2), implicitDiscountAmount: (Number(order.sellerAdjustmentMinor ?? 0) / 100).toFixed(2), paidTotalAmount: amount.toFixed(2),
      partialRefundSuspected: order.partialRefundSuspected === true, suspectedRefundDiffAmount: null, sourceLineMissing: line.sourceLineMissing === true, productTitle: line.productName ?? '未命名商品', externalProductId: line.externalProductId ?? '', externalSkuId: line.externalSkuId ?? '', externalSpecText: line.specText ?? null, externalSupplierSkuCode: line.supplierSkuCode ?? null, externalModel: line.model ?? null, sourcePlatform: '1688', unitCode: line.unitCode ?? null,
      externalLineId: line.externalLineId ?? line.id, orderedQty: String(quantity), lineGoodsAmountRaw: lineAmount.toFixed(2), lineGoodsAmountNet: lineNet.toFixed(2), lineTrackingNumber: null, purpose: line.purpose ?? 'unclassified', skuId: line.skuId ?? null, receivedGoodQty: '0', sourceIsReceived: null, sourceIsReturned: null, sourceReturnedQty: null, sourceReceiptStatus: null, sourceReturnStatus: null, actualReceivedQty: null, receiptKnowledge: 'unknown', lifecycleStatus: orderStatus, fullyReturned: null, orderClosedBySource: orderStatus === 'closed', lineUpdatedAt: order.updatedAt ?? '', unitPriceRaw: unitPrice.toFixed(2), skuLinkStatus: line.skuId ? 'linked' : 'pending', skuLinkMethod: null, skuCode: null, linkedProductName: null, fulfillmentStatus: 'unknown', suggestedPurpose: null, expenseType: null,
    }
  })
}

function supplierFromInput(input: JsonObject, id: string): JsonObject {
  return { id, name: input.name, contact: [input.sourcePlatform, input.sourceLink].filter(Boolean).join(' · '), notes: [input.invoiceTaxRate ? `税率 ${input.invoiceTaxRate}%` : '', input.leadTimeMinDays || input.leadTimeMaxDays ? `交期 ${input.leadTimeMinDays ?? 0}–${input.leadTimeMaxDays ?? input.leadTimeMinDays ?? 0} 天` : ''].filter(Boolean).join('；'), status: input.status === 'paused' ? 'inactive' : 'active', supplier_code: id, source_platform: input.sourcePlatform ?? null, source_url: input.sourceLink ?? null, invoice_tax_rate_percent: input.invoiceTaxRate ?? null, lead_time_min_days: input.leadTimeMinDays ?? null, lead_time_max_days: input.leadTimeMaxDays ?? null, linked_products: [], linked_product_count: 0, linked_sku_count: 0, created_at: '', updated_at: new Date().toISOString(), last_actor_type: 'user', last_actor_name: '桌面用户' }
}

async function keywordOverview(store: LocalStore | undefined, storeId: string, sku: string | null, from: string | null, to: string | null): Promise<Response> {
  const args = { storeId, sku }
  const [skuView, queryView, orderView, serpView, translationView] = await Promise.all([
    command<{ items: JsonObject[] }>('keyword_sku_view', args, { items: [] }),
    command<{ items: JsonObject[] }>('keyword_query_view', args, { items: [] }),
    command<{ items: JsonObject[] }>('keyword_order_view', args, { items: [] }),
    command<{ items: JsonObject[] }>('keyword_serp_view', args, { items: [] }),
    command<{ items: JsonObject[] }>('keyword_translation_view', args, { items: [] }),
  ])
  const translations = new Map(translationView.items.map((item) => [String(item.query_norm), item]))
  const inRange = (item: JsonObject) => (!from || String(item.window_end ?? item.captured_at ?? '').slice(0, 10) >= from) && (!to || String(item.window_start ?? item.captured_at ?? '').slice(0, 10) <= to)
  const rows = queryView.items.filter(inRange).map((item) => {
    const norm = String(item.query_norm ?? item.query_raw ?? '').trim().toLocaleLowerCase('ru').replaceAll('ё', 'е').replace(/\s+/g, ' ')
    const translation = translations.get(norm)
    return { sku: item.sku, query_norm: norm, query_raw: item.query_raw, start: String(item.window_start ?? item.captured_at ?? '').slice(0, 10), end: String(item.window_end ?? item.captured_at ?? '').slice(0, 10), buyersSearched: Number(item.buyers_searched ?? 0), orderedItems: Number(item.ordered_items ?? 0), orderedAmount: null, avg_position: null, zhTranslation: translation?.zh_translation, zhIntentNote: translation?.zh_intent_note }
  })
  const skuRows = new Map<string, { buyersSearched: number; orderedItems: number }>()
  for (const item of skuView.items) skuRows.set(String(item.sku), { buyersSearched: Number(item.buyers_searched ?? 0), orderedItems: Number(item.ordered_items ?? 0) })
  const orderTerms = new Set(orderView.items.map((item) => `${item.sku}:${item.query_raw}`))
  const trendByWindow = new Map<string, { start: string; end: string; buyersSearched: number; orderedItems: number }>()
  for (const row of rows) {
    const key = `${row.start}:${row.end}`
    const window = trendByWindow.get(key) ?? { start: row.start, end: row.end, buyersSearched: 0, orderedItems: 0 }
    window.buyersSearched += row.buyersSearched
    window.orderedItems += row.orderedItems
    trendByWindow.set(key, window)
  }
  return response({ store: { id: store?.id ?? storeId, name: store?.name ?? 'Ozon 门店' }, alert: serpView.items.some((item) => item.has_warning) ? 'UPSTREAM_STALE' : null, kpis: { watchedSkus: skuRows.size, queryCount: rows.length, buyersSearched: rows.reduce((sum, row) => sum + Number(row.buyersSearched), 0), orderedItems: rows.reduce((sum, row) => sum + Number(row.orderedItems), 0), s2oProxy: null }, rows, trend: [...trendByWindow.values()].sort((a, b) => a.start.localeCompare(b.start)), optimizationMarkers: [], skuRanking: [...skuRows].map(([itemSku, metrics]) => ({ sku: itemSku, ...metrics, s2oProxy: null })) , orderedTerms: [...orderTerms] })
}

async function keywordAttribution(storeId: string, sku: string): Promise<Response> {
  const args = { storeId, sku }
  const [queries, orders, serp, translations] = await Promise.all([
    command<{ items: JsonObject[] }>('keyword_query_view', args, { items: [] }),
    command<{ items: JsonObject[] }>('keyword_order_view', args, { items: [] }),
    command<{ items: JsonObject[] }>('keyword_serp_view', args, { items: [] }),
    command<{ items: JsonObject[] }>('keyword_translation_view', args, { items: [] }),
  ])
  const translationMap = new Map(translations.items.map((item) => [String(item.query_norm), item]))
  const ordered = new Set(orders.items.map((item) => String(item.query_raw)))
  const terms = queries.items.map((item) => {
    const raw = String(item.query_raw ?? '')
    const normalized = String(item.query_norm ?? raw.trim().toLocaleLowerCase('ru').replaceAll('ё', 'е').replace(/\s+/g, ' '))
    const translated = translationMap.get(normalized)
    const metric = { buyersSearched: Number(item.buyers_searched ?? 0), buyerWeeks: null, orderedItems: Number(item.ordered_items ?? 0), orderedAmount: null, s2oProxy: null, status: 'ready', expectedDate: null }
    return { queryNorm: normalized, queryRu: raw, translation: String(translated?.zh_translation ?? ''), intent: translated?.zh_intent_note as string | null ?? null, humanVerified: Number(translated?.human_verified ?? 0) === 1, baseline: null, t7: metric, t14: emptyMetric(), t28: emptyMetric(), cumulative28: metric, quadrant: ordered.has(raw) ? 'ordered' : 'unclassified' }
  })
  const serpHits = serp.items.filter((item) => item.found_in_top_n === 1 || item.found_in_top_n === true).length
  return response({ batch: { batch_id: '', sku, effective_at: '', changed_fields: [], confounder_flags: [] }, windows: { d0: '', baselineEnd: '', t7: { start: '', end: '' }, t14: { start: '', end: '' }, t28: { start: '', end: '' } }, transition: emptyMetric(), terms, hitRates: { exposure: { hits: serpHits, total: serp.items.length, rate: serp.items.length ? serpHits / serp.items.length : null }, serpTop36: { hits: serpHits, total: serp.items.length, rate: serp.items.length ? serpHits / serp.items.length : null }, ordered: { hits: orders.items.length, total: queries.items.length, rate: queries.items.length ? orders.items.length / queries.items.length : null } }, orderDelta: { total: orders.items.length, attributed: orders.items.length, unattributed: 0 } })
}

async function keywordTrajectory(storeId: string, rawQueryNorm: string, sku: string | null): Promise<Response> {
  const queryNorm = normalizeKeyword(rawQueryNorm)
  const args = { storeId, sku }
  const [queries, translations, serp] = await Promise.all([
    command<{ items: JsonObject[] }>('keyword_query_view', args, { items: [] }),
    command<{ items: JsonObject[] }>('keyword_translation_view', args, { items: [] }),
    command<{ items: JsonObject[] }>('keyword_serp_view', args, { items: [] }),
  ])
  const matches = queries.items.filter((item) => String(item.query_norm ?? '') === queryNorm)
  const translation = translations.items.find((item) => String(item.query_norm ?? '') === queryNorm)
  const matchingSerp = serp.items.filter((item) => normalizeKeyword(String(item.query_norm ?? item.query_raw ?? '')) === queryNorm)
  return response({
    translation: translation ? { translation: String(translation.zh_translation ?? ''), humanVerified: Number(translation.human_verified ?? 0) === 1 } : null,
    series: matches.map((item) => ({ start: item.window_start, end: item.window_end, sku: item.sku, buyersSearched: Number(item.buyers_searched ?? 0), orderedItems: Number(item.ordered_items ?? 0) })),
    serp: matchingSerp.map((item) => ({ checkedAt: item.checked_at, sku: item.target_sku, foundInTopN: Number(item.found_in_top_n ?? 0) === 1, rankPos: item.rank_pos === null ? null : Number(item.rank_pos), hasWarning: Number(item.has_warning ?? 0) === 1, competitors: parseJsonArray(item.competitors_json) as JsonObject[] })),
  })
}

async function keywordBatches(query: URLSearchParams): Promise<Response> {
  const result = await command<{ items: JsonObject[] }>('keyword_batch_view', { storeId: query.get('storeId') ?? 'ozon' }, { items: [] })
  const from = query.get('from') ?? ''
  const to = query.get('to') ?? ''
  const type = query.get('type') ?? ''
  const sku = query.get('sku') ?? ''
  const rows = result.items.filter((item) => (!sku || String(item.sku) === sku) && (!type || String(item.batch_type) === type) && (!from || String(item.effective_at).slice(0, 10) >= from) && (!to || String(item.effective_at).slice(0, 10) <= to)).map((item) => ({
    batchId: String(item.batch_id), sku: String(item.sku), effectiveAt: String(item.effective_at), type: String(item.batch_type),
    changedFields: parseJsonArray(item.changed_fields_json).map(String), targetKeywords: parseJsonArray(item.target_keywords_json).map(String),
    hypothesis: typeof item.hypothesis === 'string' ? item.hypothesis : null,
  }))
  const page = Math.max(1, Number(query.get('page') ?? 1))
  const pageSize = Math.max(1, Math.min(100, Number(query.get('pageSize') ?? 10)))
  return response({ rows: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageSize })
}

async function keywordRuns(query: URLSearchParams): Promise<Response> {
  const result = await command<{ items: JsonObject[] }>('keyword_run_view', { storeId: query.get('storeId') ?? 'ozon' }, { items: [] })
  const rows = result.items.map((item) => {
    const startedAt = String(item.started_at ?? '')
    const finishedAt = typeof item.finished_at === 'string' ? item.finished_at : null
    const runtimeMs = finishedAt ? Date.parse(finishedAt) - Date.parse(startedAt) : undefined
    return { runId: String(item.run_id), status: String(item.status), sourceType: String(item.source_type), startedAt, finishedAt, failureCode: null, errorSummary: null, stats: parseJsonObject(item.stats_json), runtimeMs, lagMs: null, timedOut: String(item.status) === 'RUNNING' && Date.now() - Date.parse(startedAt) > 2 * 60 * 60 * 1000 }
  })
  return paged(rows, query)
}

async function keywordJobs(query: URLSearchParams): Promise<Response> {
  const result = await command<{ items: JsonObject[] }>('keyword_job_view', { storeId: query.get('storeId') ?? 'ozon' }, { items: [] })
  return paged(result.items.map((item) => ({ jobId: String(item.job_id), sku: String(item.sku), queryRaw: String(item.query_raw), region: String(item.region), status: String(item.status), priority: Number(item.priority ?? 0), scheduledFor: String(item.scheduled_for) })), query)
}

function normalizeKeyword(value: string): string { return value.trim().toLocaleLowerCase('ru').replaceAll('ё', 'е').replace(/\s+/g, ' ') }
function paged(rows: JsonObject[], query: URLSearchParams): Response {
  const page = Math.max(1, Number(query.get('page') ?? 1))
  const pageSize = Math.max(1, Math.min(100, Number(query.get('pageSize') ?? 10)))
  return response({ rows: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageSize })
}
function parseJsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (typeof value !== 'string') return []
  try { const parsed: unknown = JSON.parse(value); return Array.isArray(parsed) ? parsed : [] } catch { return [] }
}
function parseJsonObject(value: unknown): JsonObject {
  if (typeof value !== 'string') return {}
  try { const parsed: unknown = JSON.parse(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as JsonObject : {} } catch { return {} }
}

function emptyMetric() { return { buyersSearched: null, buyerWeeks: null, orderedItems: null, orderedAmount: null, s2oProxy: null, status: 'pending', expectedDate: null } }

async function importPreview(init?: RequestInit): Promise<Response> {
  const input = await bodyObject(init)
  const file = input.file instanceof File ? input.file : null
  if (!file) return response({ error: 'procurement_import_file_required' }, 400)
  if (!isDesktopRuntime()) return response({ error: '桌面预览暂不支持导入采购文件。' }, 403)
  const bytes = Array.from(new Uint8Array(await file.arrayBuffer()))
  const parsed = await requiredCommand<JsonObject>('procurement_parse_1688_file', { fileName: file.name, bytes })
  if (!Array.isArray(parsed.documents) || parsed.documents.length === 0) throw new Error('1688 文件解析未返回有效订单，请检查文件内容后重试。')
  const documents = Array.isArray(parsed.documents) ? parsed.documents as JsonObject[] : []
  const supplierResult = await requiredCommand<{ items: JsonObject[] }>('suppliers_list', {})
  const activeSuppliers = supplierResult.items.filter((supplier) => supplier.status === 'active')
  const isClosedOrder = (order: JsonObject) => ['交易关闭', '已关闭', 'closed', 'cancelled'].includes(String(order.status ?? '').trim().toLocaleLowerCase())
  const activeDocuments = documents.filter((order) => !isClosedOrder(order))
  const sourceLines = activeDocuments.flatMap((order) => (Array.isArray(order.lines) ? order.lines as JsonObject[] : []).map((line) => ({ order, line })))
  const supplierGroups = new Map<string, { orderIds: Set<string>; lineCount: number }>()
  for (const order of activeDocuments) {
    const name = String(order.supplierName ?? '').trim()
    if (!name) continue
    const group = supplierGroups.get(name) ?? { orderIds: new Set<string>(), lineCount: 0 }
    group.orderIds.add(String(order.sourceKey ?? order.orderNumber ?? ''))
    group.lineCount += Array.isArray(order.lines) ? order.lines.length : 0
    supplierGroups.set(name, group)
  }
  const matched = [...supplierGroups].flatMap(([name, group]) => {
    const supplier = activeSuppliers.find((item) => item.name === name)
    return supplier ? [{ name, supplierId: String(supplier.id), supplierCode: String(supplier.id), orderCount: group.orderIds.size, lineCount: group.lineCount }] : []
  })
  const unmatched = [...supplierGroups].flatMap(([name, group]) => activeSuppliers.some((item) => item.name === name) ? [] : [{ name, orderCount: group.orderIds.size, lineCount: group.lineCount }])
  const lines = sourceLines.map(({ order, line }) => ({
    rowNumber: line.rowNumber,
    externalOrderId: order.orderNumber,
    externalLineId: line.externalLineId,
    supplierName: order.supplierName ?? '',
    matchedSupplierId: activeSuppliers.find((item) => item.name === order.supplierName)?.id ?? null,
    matchedSupplierCode: activeSuppliers.find((item) => item.name === order.supplierName)?.id ?? null,
    matchedSupplierName: activeSuppliers.find((item) => item.name === order.supplierName)?.name ?? null,
    sourceOrderStatus: order.status ?? '', orderStatus: order.status ?? '',
    externalProductId: line.externalProductId ?? '', externalSkuId: line.externalSkuId ?? '',
    productTitle: line.productTitle ?? '', specText: line.specText ?? null,
    unitCode: line.unitCode ?? null, orderedQty: String(line.orderedQty ?? '0'),
    lineGoodsAmountRaw: String(Number(line.lineGoodsAmountRawMinor ?? 0) / 100),
    lineGoodsAmountNet: String(Number(line.lineGoodsAmountNetMinor ?? 0) / 100),
    shippingFeeAmount: String(Number(line.shippingFeeMinor ?? 0) / 100),
    implicitDiscountAmount: String(Math.max(0, Number(order.goodsTotalMinor ?? 0) + Number(order.shippingFeeMinor ?? 0) + Number(order.sellerAdjustmentMinor ?? 0) - Number(order.totalAmountMinor ?? 0)) / 100),
    paidTotalAmount: String(Number(order.totalAmountMinor ?? 0) / 100),
    partialRefundSuspected: Number(order.refundAmountMinor ?? 0) > 0,
    suspectedRefundDiffAmount: String(Number(order.refundAmountMinor ?? 0) / 100),
  }))
  const skippedClosedOrders = documents.filter(isClosedOrder).map((row) => String(row.orderNumber ?? ''))
  const errors = Array.isArray(parsed.errors) ? parsed.errors as Array<{ rowNumber: number; code: string }> : []
  return response({ preview: { rowCount: Number(parsed.rowCount ?? lines.length + skippedClosedOrders.length), validCount: lines.length, failedCount: errors.length, sourceSnapshotAvailable: false, sourceSnapshotNotice: '来源快照仅保留在本机；商品、规格与订单状态均来自原始导出。', errors, warnings: [], skippedClosedOrders, supplierSummary: { matched, unmatched }, lines } })
}

async function importCommit(init?: RequestInit): Promise<Response> {
  const input = await bodyObject(init)
  const file = input.file instanceof File ? input.file : null
  if (!file) return response({ error: 'procurement_import_file_required' }, 400)
  if (!isDesktopRuntime()) return readOnly()
  const bytes = Array.from(new Uint8Array(await file.arrayBuffer()))
  const selected = parseJsonArray(input.createSupplierNames).filter((value): value is string => typeof value === 'string').map((value) => value.trim()).filter(Boolean)
  const matchedNames = parseJsonArray(input.matchedSupplierNames).filter((value): value is string => typeof value === 'string').map((value) => value.trim()).filter(Boolean)
  const unmatchedNames = parseJsonArray(input.unmatchedSupplierNames).filter((value): value is string => typeof value === 'string').map((value) => value.trim()).filter(Boolean)
  const result = await requiredCommand<JsonObject>('procurement_import_1688_file', { fileName: file.name, bytes, createSupplierNames: selected })
  const createdSuppliers = Array.isArray(result.createdSuppliers) ? result.createdSuppliers as Array<{ id: string; supplierCode: string; name: string }> : []
  const confirmedSupplierNames = new Set([...matchedNames, ...selected])
  const unlinkedSupplierNames = Array.isArray(result.unlinkedSupplierNames)
    ? result.unlinkedSupplierNames.filter((value): value is string => typeof value === 'string')
    : unmatchedNames.filter((name) => !confirmedSupplierNames.has(name))
  const summary = { matchedSupplierCount: Math.max(0, confirmedSupplierNames.size - unlinkedSupplierNames.length), createdSuppliers, linkedOrderCount: Number(result.linkedSupplierOrderCount ?? 0), unlinkedSupplierNames, supplierLinkAvailable: true }
  return response({ result: { createdCount: result.imported ?? 0, updatedCount: result.updated ?? 0, skippedCount: result.duplicateSuspected ?? 0, skippedClosedCount: result.skippedClosed ?? 0, failedCount: 0, warnings: Array.isArray(result.warnings) ? result.warnings : [], skippedClosedOrders: Array.isArray(result.skippedClosedOrders) ? result.skippedClosedOrders : [], supplierSummary: summary } })
}

function readOnly(): Response { return response({ error: '此写入操作暂不能在桌面预览中使用。' }, 403) }

/** 安装一次全局本地 fetch 桥，所有应用 API 路径都在 WebView 内转发或返回预览数据。 */
export function installLocalApiBridge(): void {
  const nativeFetch = window.fetch.bind(window)
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const requestUrl = input instanceof Request ? input.url : String(input)
    const url = new URL(requestUrl, window.location.href)
    if (!url.pathname.startsWith('/api/')) return nativeFetch(input, init)
    try { return await localApi(url, init) } catch (error) { return desktopError(error) }
  }
}
