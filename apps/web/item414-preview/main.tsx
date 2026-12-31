import '../src/main.tsx'

/** 只在明确的评审预览入口提供合成桌面 IPC 数据，不接触本地数据库。 */
const query = new URLSearchParams(window.location.search)
const rowCount = Math.min(63, Math.max(0, Number(query.get('rows') ?? 63)))
const theme = query.get('theme') === 'dark' ? 'dark' : 'light'
const previewBase = import.meta.env.BASE_URL
const previewPublicAssets = [
  'sellyond-globe-arrow.png',
  'sellyond-wordmark-transparent.png',
  'brand-mark.svg',
  'favicon.svg',
  'icons.svg',
  'lotmi-ozon-icon.svg',
] as const
const previewPublicAssetUrl = (name: typeof previewPublicAssets[number]) => new URL(`${previewBase}${name}`, window.location.origin).toString()
const rootAssetNames = new Set<string>(previewPublicAssets.map((name) => `/${name}`))

/** 评审子路径下把正式壳层使用的根 public URL 映射到 preview base；不改生产 AppShell。 */
function rewritePreviewImage(image: HTMLImageElement) {
  const source = image.getAttribute('src')
  if (!source) return
  const url = new URL(source, window.location.href)
  if (url.origin !== window.location.origin || !rootAssetNames.has(url.pathname)) return
  const name = url.pathname.slice(1) as typeof previewPublicAssets[number]
  image.src = previewPublicAssetUrl(name)
}

function rewritePreviewImages(root: ParentNode) {
  if (root instanceof HTMLImageElement) rewritePreviewImage(root)
  root.querySelectorAll?.('img[src]').forEach((image) => rewritePreviewImage(image as HTMLImageElement))
}

rewritePreviewImages(document)
const previewAssetObserver = new MutationObserver((records) => {
  for (const record of records) {
    if (record.type === 'attributes' && record.target instanceof HTMLImageElement) rewritePreviewImage(record.target)
    for (const node of record.addedNodes) if (node instanceof Element) rewritePreviewImages(node)
  }
})
previewAssetObserver.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] })
const previewLogo = document.createElement('style')
previewLogo.textContent = `.brand-wordmark { mask-image: url("${previewPublicAssetUrl('sellyond-wordmark-transparent.png')}"); }`
document.head.append(previewLogo)
if (theme === 'dark') document.documentElement.classList.add('dark')
if (window.location.hash !== '#ozon-online-products') {
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#ozon-online-products`)
}

const products = Array.from({ length: rowCount }, (_, index) => ({
  productId: `item414-preview-${index + 1}`,
  offerId: `SYN-414-${String(index + 1).padStart(3, '0')}`,
  ozonSku: `SKU-414-${index + 1}`,
  name: `合成商品示例 ${index + 1} · 长标题用于列宽检查`,
  status: 'on_sale',
  readyToSell: true,
  observedAt: '2026-12-30T00:00:00.000Z',
  sourceCreatedAt: '2026-12-01T00:00:00.000Z',
  priceMinor: 19900 + index,
  marketingSellerPrice: '188.00',
  minPrice: '179.00',
  currency: 'RUB',
  stock: 17 + index,
  rfbsStock: String(9 + index),
  reviewCount: 12 + index,
  rating: '4.8',
  contentRating: '4.7',
  volumeWeightValue: '0.86',
}))

Object.defineProperty(window, '__TAURI__', {
  configurable: true,
  value: {
    core: {
      invoke: async (command: string) => {
        if (command === 'config_get_desktop_settings') return { stores: [{ id: 'item414-preview-store', name: 'Item 414 合成门店', clientId: 'synthetic-client', clientSecretMasked: '****', environment: 'testing', lastSyncedAt: '2026-12-30T00:00:00.000Z' }] }
        if (command === 'online_products_list') return { items: products }
        if (command === 'sku_mappings_list') return { items: [] }
        if (command === 'mcp_get_status') return { enabled: false, bindHost: '127.0.0.1', port: 17890, tokenConfigured: false }
        return {}
      },
    },
  },
})

document.addEventListener('click', (event) => {
  if (!(event.target instanceof Element)) return
  const tab = event.target.closest<HTMLElement>('[data-slot="tabs-tab"]')
  const link = event.target.closest<HTMLAnchorElement>('a[href^="#"]')
  if ((tab && !/在线商品/.test(tab.textContent ?? '')) || (link && link.hash && link.hash !== '#ozon-online-products')) {
    event.preventDefault()
    event.stopImmediatePropagation()
  }
}, true)
