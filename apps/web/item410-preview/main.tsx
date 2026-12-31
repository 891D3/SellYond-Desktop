import '../src/main.tsx'

/** Item 410 预览只提供合成桌面 IPC 数据，不连接 API、数据库或 Ozon。 */
const query = new URLSearchParams(window.location.search)
const rowCount = Math.min(63, Math.max(0, Number(query.get('rows') ?? 4)))
const requestDelay = Math.min(1500, Math.max(0, Number(query.get('delay') ?? 0)))
const theme = query.get('theme') === 'dark' ? 'dark' : 'light'
const publicAssets = ['sellyond-globe-arrow.png', 'sellyond-wordmark-transparent.png', 'brand-mark.svg', 'favicon.svg', 'icons.svg', 'lotmi-ozon-icon.svg'] as const
const rootAssetNames = new Set<string>(publicAssets.map((name) => `/${name}`))
const previewAssetUrl = (name: typeof publicAssets[number]) => new URL(`${import.meta.env.BASE_URL}${name}`, window.location.origin).toString()

/** 把壳层根路径品牌资源映射到独立预览子路径。 */
function rewriteImages(root: ParentNode) {
  if (root instanceof HTMLImageElement) rewriteImage(root)
  root.querySelectorAll?.('img[src]').forEach((image) => rewriteImage(image as HTMLImageElement))
}

function rewriteImage(image: HTMLImageElement) {
  const source = image.getAttribute('src')
  if (!source) return
  const url = new URL(source, window.location.href)
  if (url.origin === window.location.origin && rootAssetNames.has(url.pathname)) image.src = previewAssetUrl(url.pathname.slice(1) as typeof publicAssets[number])
}

rewriteImages(document)
new MutationObserver((records) => {
  for (const record of records) {
    if (record.type === 'attributes' && record.target instanceof HTMLImageElement) rewriteImage(record.target)
    for (const node of record.addedNodes) if (node instanceof Element) rewriteImages(node)
  }
}).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] })
const logoStyle = document.createElement('style')
logoStyle.textContent = `.brand-wordmark { mask-image: url("${previewAssetUrl('sellyond-wordmark-transparent.png')}"); }`
document.head.append(logoStyle)
if (theme === 'dark') document.documentElement.classList.add('dark')
const routeFromPath = window.location.pathname.split('/').filter(Boolean).at(-1)
const defaultRoute = routeFromPath === 'item410-ozon-orders' ? 'ozon-orders' : 'ozon-online-products'
if (!['#ozon-online-products', '#ozon-orders'].includes(window.location.hash)) window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${defaultRoute}`)

const previewStatuses = ['awaiting_packaging', 'awaiting_deliver', 'delivering', 'delivered'] as const
const previewSamples = [
  { amountMinor: 18_800, currency: 'RUB' },
  { amountMinor: 123_456, currency: 'RUB' },
  { amountMinor: 35_600, currency: 'JPY' },
  { amountMinor: 18_800, currency: 'RUB' },
]
const orders = Array.from({ length: rowCount }, (_, index) => {
  const sample = previewSamples[index % previewSamples.length]!
  const rawStatus = previewStatuses[index % previewStatuses.length]!
  return {
  id: `item410-preview-order-${index + 1}`,
  postingNumber: `SYN-410-${String(index + 1).padStart(3, '0')}`,
  orderNumber: `SYN-410-ORDER-${index + 1}`,
  fulfillmentScheme: 'fbs' as const,
  fulfillmentSubtype: 'ozon' as const,
  status: rawStatus,
  deliveryMethod: '合成配送方式',
  trackingNumber: `SYN-410-TRACK-${index + 1}`,
  destinationCity: '合成城市',
  warehouseName: '合成仓库',
  rawStatus,
  rawSubstatus: null,
  normalizedStatus: rawStatus,
  observedAt: '2026-12-30T00:00:00.000Z',
  shipmentDate: '2026-12-31T12:00:00.000Z',
  inProcessAt: '2026-12-29T12:00:00.000Z',
  deliveringDate: '2026-12-30T08:00:00.000Z',
  estimatedDeliveryFrom: '2026-12-31T00:00:00.000Z',
  estimatedDeliveryTo: '2027-01-02T00:00:00.000Z',
  amountMinor: sample.amountMinor,
  currency: sample.currency,
  items: [{ id: `item410-preview-line-${index + 1}`, offerId: `SYN-410-OFFER-${index + 1}`, ozonSku: `SKU-410-${index + 1}`, name: `合成商品示例 ${index + 1} · 较长标题用于宽度核验`, quantity: 2, price: '617.28', currencyCode: 'RUB' }],
  requirements: null,
  barcodes: null,
  availableActions: [],
  cancellationStage: null,
  cancelReasonId: null,
  cancellationInitiator: 'unknown',
  affectCancellationRating: null,
  wasRegressed: false,
  }
})

const previewStatusCounts = orders.reduce<Record<string, number>>((counts, order) => {
  counts[order.status] = (counts[order.status] ?? 0) + 1
  return counts
}, {})

Object.defineProperty(window, '__TAURI__', {
  configurable: true,
  value: {
    core: {
      invoke: async (command: string) => {
        if (command === 'config_get_desktop_settings') return { stores: [{ id: 'item410-preview-store', name: 'Item 410 合成门店', clientId: 'synthetic-client', lastSyncedAt: '2026-12-30T00:00:00.000Z' }] }
        if (command === 'ozon_orders_list') {
          if (requestDelay) await new Promise((resolve) => window.setTimeout(resolve, requestDelay))
          return { items: orders }
        }
        if (command === 'ozon_order_status_counts') return previewStatusCounts
        if (command === 'ozon_sync_state') return { status: 'idle' }
        if (command === 'online_products_list') return { items: [{ productId: 'item410-preview-product', offerId: 'SYN-410-PRODUCT', ozonSku: 'SKU-410-PRODUCT', name: '合成在线商品', status: 'on_sale', readyToSell: true, observedAt: '2026-12-30T00:00:00.000Z', priceMinor: 19900, currency: 'RUB', stock: 1, rfbsStock: '1', reviewCount: 0, rating: '5.0', contentRating: '5.0', volumeWeightValue: '0.86' }] }
        if (command === 'sku_mappings_list' || command === 'mcp_get_status') return { items: [] }
        return {}
      },
    },
  },
})
