import '../src/main.tsx'

/** 预览通过合成桌面 IPC 提供商品与供应商数据，不连接 API 或数据库。 */
const params = new URLSearchParams(window.location.search)
const rowCount = Math.min(63, Math.max(0, Number(params.get('rows') ?? 4)))
const theme = params.get('theme') === 'dark' ? 'dark' : 'light'
const assetNames = ['sellyond-globe-arrow.png', 'sellyond-wordmark-transparent.png', 'brand-mark.svg', 'favicon.svg', 'icons.svg', 'lotmi-ozon-icon.svg'] as const
const rootAssetNames = new Set<string>(assetNames.map((name) => `/${name}`))
const previewAssetUrl = (name: typeof assetNames[number]) => new URL(`${import.meta.env.BASE_URL}${name}`, window.location.origin).toString()

/** AppShell 的品牌资源在预览子路径中仍从当前预览目录读取。 */
function rewriteImage(image: HTMLImageElement) {
  const source = image.getAttribute('src')
  if (!source) return
  const url = new URL(source, window.location.href)
  if (url.origin === window.location.origin && rootAssetNames.has(url.pathname)) image.src = previewAssetUrl(url.pathname.slice(1) as typeof assetNames[number])
}
function rewriteImages(root: ParentNode) {
  if (root instanceof HTMLImageElement) rewriteImage(root)
  root.querySelectorAll?.('img[src]').forEach((image) => rewriteImage(image as HTMLImageElement))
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
if (window.location.hash !== '#catalog') window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#catalog`)

const syntheticProductImage = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="10" fill="#e8e1d5"/><rect x="13" y="17" width="38" height="32" rx="5" fill="#c29b6c"/><path d="M18 24h28M18 31h28" stroke="#f7f3ec" stroke-width="3"/></svg>')}`
const syntheticProducts = Array.from({ length: rowCount }, (_, index) => {
  const sample = index % 5
  return {
    id: `item410-preview-product-${index + 1}`,
    product_code: `PD2612${String(index + 1).padStart(5, '0')}`,
    name: ['折叠收纳箱（合成样例）', '便携式硅胶厨具套装', '桌面收纳架长名称用于弹性列检查', '旅行分装瓶组合', '可调节书桌理线夹'][sample]!,
    name_zh: null,
    brand: sample === 3 ? null : '合成品牌',
    category_id: sample === 2 ? '家居收纳 / 桌面整理' : '家居用品',
    description: '合成数据，只用于预览页面布局。',
    length_mm: sample === 3 ? null : String(240 + sample * 25),
    width_mm: sample === 3 ? null : String(180 + sample * 10),
    height_mm: sample === 3 ? null : String(90 + sample * 5),
    net_weight_g: sample === 3 ? null : String(460 + sample * 40),
    spec_source: null,
    status: 'active',
    created_at: '2026-11-18T09:30:00.000Z',
    updated_at: sample === 1 ? '2026-12-30T14:26:00.000Z' : '2026-11-18T09:30:00.000Z',
    sku_count: [3, 4, 2, 1, 6][sample]!,
    supplier_count: [2, 1, 4, 0, 3][sample]!,
    primary_image: sample === 3 ? null : syntheticProductImage,
    image_count: [4, 2, 6, 0, 3][sample]!,
    variants: sample === 0 ? ['{"颜色":"米白","大小":"中号"}', '{"颜色":"灰色","大小":"大号"}'] : ['{"颜色":"黑色"}'],
    price_min: sample === 3 ? null : ['18.50', '32.00', '7.80', null, '12.25'][sample]!,
    price_max: sample === 0 ? '24.00' : sample === 2 ? '9.50' : ['18.50', '32.00', null, null, '12.25'][sample]!,
    last_actor_id: `synthetic-user-${sample + 1}`,
    last_actor_type: sample === 2 ? 'integration' : sample === 4 ? 'system' : 'user',
    last_actor_name: ['林泽（合成）', '周宁（合成）', null, '陈溪（合成）', null][sample]!,
    channel_mapping: [null, 'OZON · SKU 已映射', '待同步', null, 'Amazon · 3 个 SKU'][sample]!,
  }
})

Object.defineProperty(window, '__TAURI__', {
  configurable: true,
  value: {
    core: {
      invoke: async (command: string, args?: { search?: string }) => {
        if (command === 'config_get_desktop_settings') return { stores: [] }
        if (command === 'products_list') {
          const search = args?.search?.trim().toLocaleLowerCase() ?? ''
          return { products: syntheticProducts.filter((product) => !search || `${product.product_code} ${product.name}`.toLocaleLowerCase().includes(search)) }
        }
        if (command === 'suppliers_list') return { items: Array.from({ length: 5 }, (_, index) => ({ id: `item410-preview-supplier-${index + 1}`, supplier_code: `SP2612${String(index + 1).padStart(4, '0')}`, name: `合成供应商 ${index + 1}`, status: 'active' })) }
        if (command === 'mcp_get_status' || command === 'sku_mappings_list' || command === 'master_data_skus') return { items: [] }
        return {}
      },
    },
  },
})
