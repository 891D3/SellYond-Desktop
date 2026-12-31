import '../src/main.tsx'

type PreviewLine = Record<string, unknown>
const parameters = new URLSearchParams(window.location.search)
const rowCount = Math.min(63, Math.max(0, Number(parameters.get('rows') ?? 20)))
const theme = parameters.get('theme') === 'dark' ? 'dark' : 'light'
if (theme === 'dark') document.documentElement.classList.add('dark')
if (!window.location.hash || window.location.hash === '#procurement') window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#procurement-orders`)

const purposes = ['unclassified', 'cross_border_stock', 'gift', 'consumable', 'personal_use'] as const
const records: PreviewLine[] = Array.from({ length: rowCount }, (_, index) => {
  const orderIndex = Math.floor(index / 2) + 1
  const orderCode = `CG202612${String(orderIndex).padStart(5, '0')}`
  const purpose = purposes[index % purposes.length]!
  return {
    id: `item410-procurement-line-${index + 1}`,
    orderCode,
    externalOrderId: `1688-${String(orderIndex).padStart(8, '0')}`,
    supplierName: `合成供应商 ${orderIndex}`,
    sourceOrderStatus: '等待买家收货',
    orderStatus: 'in_transit',
    logisticsCompany: '合成物流',
    trackingNumber: `YT${String(orderIndex).padStart(12, '0')}`,
    orderedAt: '2026-12-18T06:20:00.000Z',
    orderLineCount: Math.min(2, rowCount - (orderIndex - 1) * 2),
    orderLineIds: [`item410-procurement-line-${(orderIndex - 1) * 2 + 1}`, `item410-procurement-line-${(orderIndex - 1) * 2 + 2}`].filter((_, offset) => (orderIndex - 1) * 2 + offset < rowCount),
    goodsTotalAmount: '125.80', shippingFeeAmount: '8.00', implicitDiscountAmount: '3.50', paidTotalAmount: '130.30',
    partialRefundSuspected: false, suspectedRefundDiffAmount: null, sourceLineMissing: false,
    productTitle: ['折叠收纳箱（采购合成样例）', '便携式硅胶厨具套装 · 超长名称用于验证单价区域和冻结列', '可调节桌面理线夹组合'][index % 3]!,
    externalProductId: `100${String(orderIndex).padStart(7, '0')}`, externalSkuId: `SKU-${String(index + 1).padStart(4, '0')}`,
    externalSpecText: ['颜色：米白；尺寸：中号', '颜色：石墨灰；套装：四件装', '颜色：雾蓝；尺寸：加长款'][index % 3]!,
    externalSupplierSkuCode: `SUP-${String(index + 1).padStart(5, '0')}`, externalModel: `Model-${index + 1}`, sourcePlatform: '1688', unitCode: '件',
    externalLineId: String(index + 1), orderedQty: String(2 + index % 7), lineGoodsAmountRaw: '18.90', lineGoodsAmountNet: '17.30',
    lineTrackingNumber: null, purpose, skuId: index % 3 === 0 ? null : `sku-${index + 1}`,
    receivedGoodQty: '0', sourceIsReceived: false, sourceIsReturned: false, sourceReturnedQty: null,
    sourceReceiptStatus: '运输中', sourceReturnStatus: null, actualReceivedQty: null, receiptKnowledge: 'not_received',
    lifecycleStatus: 'in_transit', fullyReturned: false, orderClosedBySource: false,
    lineUpdatedAt: '2026-12-18T06:20:00.000Z', unitPriceRaw: '9.45', skuLinkStatus: index % 3 === 0 ? 'pending' : 'linked',
    skuLinkMethod: index % 3 === 0 ? null : 'manual', skuCode: index % 3 === 0 ? null : `PD2612${String(index + 1).padStart(5, '0')}-1`,
    linkedProductName: index % 3 === 0 ? null : '合成商品档案', fulfillmentStatus: 'in_transit',
    suggestedPurpose: index % 4 === 0 ? 'cross_border_stock' : null, expenseType: null,
  }
})

const response = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } })
const originalFetch = window.fetch.bind(window)
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const requestUrl = input instanceof Request ? input.url : String(input)
  const url = new URL(requestUrl, window.location.href)
  if (!url.pathname.startsWith('/api/organizations/local/procurement/')) return originalFetch(input, init)
  const query = url.searchParams
  const keyword = (query.get('q') ?? '').trim().toLocaleLowerCase()
  const filtered = records.filter((line) => !keyword || `${line.orderCode} ${line.externalOrderId} ${line.productTitle} ${line.supplierName} ${line.skuCode ?? ''}`.toLocaleLowerCase().includes(keyword))
  const pageSize = Number(query.get('pageSize') ?? 20)
  const page = Number(query.get('page') ?? 1)
  const pageLines = filtered.slice((page - 1) * pageSize, page * pageSize)
  const orderCodes = [...new Set(pageLines.map((line) => String(line.orderCode)))]
  const result = {
    filter: query.get('filter') ?? 'all',
    counts: { all: records.length, unclassified: records.filter((line) => line.purpose === 'unclassified').length, unclassifiedOrders: new Set(records.filter((line) => line.purpose === 'unclassified').map((line) => line.orderCode)).size, pendingSku: records.filter((line) => line.skuId === null).length, awaitingReceipt: records.length, giftConsumable: 0, personalUse: 0, received: 0, successful: 0, closed: 0 },
    pagination: { page, pageSize, totalCount: filtered.length, totalPages: Math.max(1, Math.ceil(filtered.length / pageSize)) },
    orderSummary: { totalOrders: new Set(filtered.map((line) => line.orderCode)).size, pageOrderRanks: orderCodes.map((_, index) => (page - 1) * pageSize + index + 1), latestImportAt: '2026-12-30T09:00:00.000Z' },
    sourcePlatforms: ['1688'], lines: pageLines,
  }
  if (url.pathname.endsWith('/orders') && init?.method !== 'PATCH' && (!init?.method || init.method === 'GET')) return response(result)
  if (url.pathname.endsWith('/purpose-queue')) {
    const pendingLines = filtered.filter((line) => line.purpose === 'unclassified')
    return response({ ...result, lines: pendingLines.slice((page - 1) * 100, page * 100), pagination: { page, pageSize: 100, totalCount: pendingLines.length, totalPages: Math.max(1, Math.ceil(pendingLines.length / 100)) } })
  }
  if (url.pathname.endsWith('/sku-memories')) return response({ memories: Array.from({ length: 6 }, (_, index) => ({ id: `memory-${index + 1}`, source_platform: '1688', supplier_name_normalized: `合成供应商 ${index + 1}`, external_product_id: `100${index + 1000}`, external_sku_id: `SKU-${index + 100}`, sku_code: `PD2612${String(index + 1).padStart(5, '0')}-1`, name_zh: '合成映射商品', hit_count: index * 3 + 1, status: index === 5 ? 'inactive' : 'active' })) })
  if (url.pathname.endsWith('/purpose') && init?.method === 'PATCH') return response({ changedCount: 1 })
  if (url.pathname.endsWith('/sku-candidates')) return response({ level: 2, candidates: [] })
  return response({ items: [], lines: [], candidates: [], memories: [], changedCount: 0 })
}
