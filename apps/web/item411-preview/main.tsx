import '../src/main.tsx'

/** 独立供应商预览仅通过合成桌面 IPC 返回固定数据，不连接 API 或数据库。 */
const query = new URLSearchParams(window.location.search)
const rowCount = Math.min(63, Math.max(0, Number(query.get('rows') ?? 4)))
const theme = query.get('theme') === 'dark' ? 'dark' : 'light'
const assetNames = ['sellyond-globe-arrow.png', 'sellyond-wordmark-transparent.png', 'brand-mark.svg', 'favicon.svg', 'icons.svg', 'lotmi-ozon-icon.svg'] as const
const rootAssetNames = new Set<string>(assetNames.map((name) => `/${name}`))
const previewAssetUrl = (name: typeof assetNames[number]) => new URL(`${import.meta.env.BASE_URL}${name}`, window.location.origin).toString()

/** 将 AppShell 使用的根路径品牌资源映射到静态预览子路径。 */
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
if (window.location.hash !== '#suppliers') window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#suppliers`)

const syntheticSuppliers = Array.from({ length: rowCount }, (_, index) => {
  const sample = index % 4
  return {
    id: `item411-preview-supplier-${index + 1}`,
    supplier_code: index === 0 ? 'SP26120001' : `SP2612${String(index + 2).padStart(4, '0')}`,
    name: ['合成供应商示例甲', '合成供应商示例乙', '长名称供应商用于列宽检查', '合成供应商示例丁'][sample]!,
    status: sample === 1 ? 'inactive' : 'active',
    source_platform: '1688 合成样例',
    source_url: 'https://example.com/synthetic-supplier',
    invoice_tax_rate_percent: sample === 2 ? null : '13.0000',
    lead_time_min_days: sample === 1 || sample === 3 ? null : sample === 2 ? 3 : 2,
    lead_time_max_days: sample === 1 || sample === 3 ? null : sample === 2 ? 5 : 5,
    linked_products: [`合成商品 ${index + 1}`],
    linked_product_count: 3 + sample,
    linked_sku_count: 8 + sample * 2,
    created_at: '2026-12-18T09:30:00.000Z',
    updated_at: '2026-12-30T14:26:00.000Z',
    last_actor_type: 'user',
    last_actor_name: '林泽（合成）',
  }
})

Object.defineProperty(window, '__TAURI__', {
  configurable: true,
  value: {
    core: {
      invoke: async (command: string) => {
        if (command === 'config_get_desktop_settings') return { stores: [] }
        if (command === 'suppliers_list') return { items: syntheticSuppliers }
        if (command === 'mcp_get_status' || command === 'sku_mappings_list') return { items: [] }
        return {}
      },
    },
  },
})
