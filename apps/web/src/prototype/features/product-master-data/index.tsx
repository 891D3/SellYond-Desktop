import { useEffect, useMemo, useRef, useState } from 'react'
import type React from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardDescription, CardPanel } from '@/components/ui/card'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from '@/components/ui/input-group'
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import './product-master-data.css'
import { DataTable, FormField, StatusBadge } from '../../shared/PrototypeShared'
import type { PrototypeNotifier } from '../../shared/types'
import { useTwoLineVariantSummary } from '@/hooks/use-two-line-variant-summary'

const productRows = [
  { name: '便携折叠收纳箱', category: '家居收纳', images: '3 张图片', code: 'PD20260042', variants: '灰色 · 35 L\n米色 · 35 L\n+ 1 个变体', spec: '420 × 300 × 220 mm', weight: '净重 1,850 g', suppliers: '2 家', price: '¥ 18.50–21.00 / 件', channels: '2 个 Listing', status: '资料完整', image: 'storage' },
  { name: '硅胶厨房手套', category: '厨房用品', images: '1 张图片', code: 'PD20260038', variants: '黑色 · 单只\n红色 · 单只\n+ 2 个变体', spec: '280 × 180 × 20 mm', weight: '净重 240 g', suppliers: '1 家', price: '¥ 6.20–7.10 / 双', channels: '1 个 Listing', status: '资料完整', image: 'mitt' },
  { name: '车载缝隙收纳盒', category: '汽车用品', images: '1 张图片', code: 'PD20260031', variants: '黑色 · 左侧\n黑色 · 右侧', spec: '360 × 120 × 80 mm', weight: '净重 620 g', suppliers: '3 家', price: '¥ 12.80–15.00 / 个', channels: '2 个 Listing', status: '待补资料', image: 'organizer' },
  { name: '不锈钢宠物慢食碗', category: '宠物用品', images: '0 张图片', code: 'PD20260024', variants: '中号 · 银色', spec: '尺寸待补充', weight: '净重待补充', suppliers: '1 家', price: '¥ 9.80 / 个', channels: '未映射', status: '待补资料', image: 'bowl' },
  { name: '可折叠购物篮', category: '家居收纳', images: '3 张图片', code: 'PD20260019', variants: '浅灰 · 中号\n米白 · 中号\n+ 1 个变体', spec: '390 × 280 × 160 mm', weight: '净重 720 g', suppliers: '3 家', price: '¥ 10.50–12.00 / 个', channels: '2 个 Listing', status: '资料完整', image: 'storage' },
  { name: '桌面理线盒', category: '办公用品', images: '2 张图片', code: 'PD20260017', variants: '黑色 · 标准款\n白色 · 标准款', spec: '240 × 110 × 70 mm', weight: '净重 410 g', suppliers: '1 家', price: '¥ 8.00 / 个', channels: '1 个 Listing', status: '资料完整', image: 'organizer' },
]

export type ProductDetailSku = {
  skuCode?: string
  attributes: Record<string, unknown>
  barcode?: string | null
  packaging?: { lengthMm: string; widthMm: string; heightMm: string; grossWeightG: string }
}
export type ProductDetailOffer = {
  supplierName: string
  supplierSkuCode: string
  skuIndex: number
  unitPrice: string
  freight: string
  taxIncluded: boolean
  taxRate: string
  deliveryDays: string
  supplierUrl: string
}
export type ProductDetailSnapshot = {
  brand: string
  description: string
  dimensions: { length: string; width: string; height: string }
  netWeight: string
  skus: ProductDetailSku[]
  offers: ProductDetailOffer[]
  imagesNotStored: number
  createdAt?: string
}
export type ProductListEntry = typeof productRows[number] & { detail?: ProductDetailSnapshot }

/** 原型与正式页共用完整度语义：品牌、类目、尺寸、净重和至少一张图片缺一不可。 */
function isProductComplete(row: ProductListEntry) {
  const detail = row.detail
  // 演示样例没有详情快照，沿用其已评审状态，并仅修正明确标注零图片的行。
  if (!detail) return row.status === '资料完整' && !row.images.startsWith('0 张图片')
  return Boolean(detail.brand && row.category !== '类目待补充' && detail.dimensions.length && detail.dimensions.width && detail.dimensions.height && detail.netWeight && (detail.imagesNotStored > 0 || !row.images.startsWith('0 张图片')))
}

/** 原型摘要沿用“规格值/属性组合”语义，仅把数量提示转换成可测量的独立变体片段。 */
function prototypeVariantSource(row: ProductListEntry): string {
  const omitted = Number(row.variants.match(/\+\s*(\d+)\s*个变体/)?.[1] ?? 0)
  const visible = row.variants.split('\n').filter((value) => value.trim() && !/^\+\s*\d+\s*个变体$/.test(value.trim()))
  return [...visible, ...Array.from({ length: omitted }, () => '未命名变体')].join(' | ')
}

/** 原型与正式页使用同一测量结果，保证两套表格的两行摘要一致。 */
function PrototypeVariantCell({ row }: { row: ProductListEntry }) {
  const { cellRef, layout } = useTwoLineVariantSummary(prototypeVariantSource(row), '|')
  return <TableCell><span ref={cellRef} className="prototype-variant-summary text-muted-foreground" data-omitted-count={layout.omittedCount}>{layout.visibleText}</span></TableCell>
}

export function ProductsView({ onCreate, onDetail, notify, createdRows, editedRows }: { onCreate: () => void; onDetail: (row: ProductListEntry) => void; notify: (message: string) => void; createdRows: ProductListEntry[]; editedRows: Record<string, ProductListEntry> }) {
  const [query, setQuery] = useState('')
  const tableFrameRef = useRef<HTMLDivElement>(null)
  const rows = useMemo(() => [...createdRows, ...productRows.map((row) => editedRows[row.code] ?? row)].filter((row) => `${row.name} ${row.code} ${row.category}`.toLowerCase().includes(query.trim().toLowerCase())), [createdRows, editedRows, query])
  useEffect(() => {
    const scroller = tableFrameRef.current?.querySelector<HTMLElement>('[data-slot="table-container"]')
    if (!scroller) return
    // 横向滚动时隐藏滑入冻结区的列标题，避免标题叠在固定列上；滚回可见区域后自动恢复。
    const updateOccludedHeaders = () => {
      const headers = [...scroller.querySelectorAll<HTMLTableCellElement>('.prototype-product-table thead th')]
      const frozenRight = headers[1]?.getBoundingClientRect().right
      if (frozenRight === undefined) return
      const viewportLeft = scroller.getBoundingClientRect().left
      headers.slice(2).forEach((header) => {
        const bounds = header.getBoundingClientRect()
        header.toggleAttribute('data-obscured-by-frozen', bounds.left < frozenRight && bounds.right > viewportLeft)
      })
    }
    updateOccludedHeaders()
    scroller.addEventListener('scroll', updateOccludedHeaders, { passive: true })
    const resizeObserver = new ResizeObserver(updateOccludedHeaders)
    resizeObserver.observe(scroller)
    return () => {
      scroller.removeEventListener('scroll', updateOccludedHeaders)
      resizeObserver.disconnect()
    }
  }, [rows])
  return <>
    <div className="prototype-toolbar">
      <div className="prototype-search">
      <Field className="prototype-search-field"><FieldLabel className="sr-only" htmlFor="product-search">搜索商品</FieldLabel><Input id="product-search" type="search" placeholder="搜索商品编码、名称、条码或外部商品编码" value={query} onChange={(event) => setQuery(event.target.value)} /></Field>
        <Button type="button" variant="outline" onClick={() => notify('已按当前条件筛选商品')}>查询</Button>
      </div>
      <div className="prototype-toolbar-actions"><Button type="button" variant="outline" onClick={() => notify('表格导入流程已在左侧导航中提供')}>表格导入</Button><Button type="button" onClick={onCreate}>新建商品</Button></div>
    </div>
    <div className="prototype-table-frame" ref={tableFrameRef}>
      <Table className="prototype-product-table">
        <colgroup><col className="prototype-column-product"/><col className="prototype-column-code"/><col className="prototype-column-variants"/><col className="prototype-column-specs"/><col className="prototype-column-suppliers"/><col className="prototype-column-price"/><col className="prototype-column-channels"/><col className="prototype-column-status"/></colgroup>
        <TableHeader><TableRow><TableHead>商品名称</TableHead><TableHead>商品编码</TableHead><TableHead>SKU / 变体</TableHead><TableHead>商品规格</TableHead><TableHead>供应商</TableHead><TableHead>供应商参考价</TableHead><TableHead>渠道映射</TableHead><TableHead>资料状态</TableHead></TableRow></TableHeader>
        <TableBody>{rows.map((row) => <TableRow key={row.code} className="cursor-pointer" tabIndex={0} aria-label={`查看商品 ${row.name} 详情`} onClick={() => onDetail(row)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onDetail(row) } }}>
          <TableCell><div className="prototype-product-cell"><span className={`prototype-product-image ${row.image}`} aria-hidden="true" /><span className="prototype-product-copy"><strong>{row.name}</strong><small>{row.category} · {row.images}</small></span></div></TableCell>
          <TableCell><span className="prototype-table-number font-mono text-xs text-muted-foreground">{row.code}</span></TableCell>
          <PrototypeVariantCell row={row} />
          <TableCell><span className="prototype-table-number">{row.spec}<br /><span className="text-muted-foreground">{row.weight}</span></span></TableCell>
          <TableCell>{row.suppliers}</TableCell><TableCell>{row.price}</TableCell><TableCell>{row.channels}</TableCell>
          <TableCell><StatusBadge tone={isProductComplete(row) ? 'success' : 'warning'}>{isProductComplete(row) ? '资料完整' : '待补资料'}</StatusBadge></TableCell>
        </TableRow>)}</TableBody>
      </Table>
    </div>
    <div className="prototype-pagination"><span className="prototype-pagination-count text-xs text-muted-foreground">共 {rows.length} 个商品 · 76 个 SKU</span><div className="prototype-pagination-controls"><Button size="icon-sm" variant="outline" type="button" aria-label="上一页">‹</Button><Button size="icon-sm" type="button" aria-current="page">1</Button><Button size="icon-sm" variant="ghost" type="button">2</Button><Button size="icon-sm" variant="ghost" type="button">3</Button><Button size="icon-sm" variant="outline" type="button" aria-label="下一页">›</Button></div><span className="prototype-pagination-range text-xs text-muted-foreground">第 1–20 条，共 28 条</span></div>
  </>
}

type ProductImagePreview = { name: string; src: string; uploaded: boolean }
type ProductVariantAttribute = { id: string; name: string; values: string[]; valueDraft: string }
type ProductSkuDraft = {
  id: string
  combination: string
  image: ProductImagePreview | null
  packageLength: string
  packageWidth: string
  packageHeight: string
  grossWeight: string
}
type ProductSkuTextField = 'packageLength' | 'packageWidth' | 'packageHeight' | 'grossWeight'
type ProductOfferDraft = { id: string; supplierName: string; supplierUrl: string; supplierSkuCode: string; skuIndex: string; unitPrice: string; freight: string; taxIncluded: string; taxRate: string; deliveryDays: string }
type CatalogOrganization = { id: string; name: string; capabilities: string[] }
type CatalogSupplier = { id: string; name: string }
type ProductDraftSnapshot = { productName?: string; productCategory?: string; productBrand?: string; productDescription?: string; netWeight?: string; productDimensions?: { length: string; width: string; height: string }; variantAttributes?: ProductVariantAttribute[]; skuRows?: ProductSkuDraft[]; generatedVariantSignature?: string; offers?: ProductOfferDraft[] }

const createEmptyOffer = (): ProductOfferDraft => ({ id: `offer-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, supplierName: '', supplierUrl: '', supplierSkuCode: '', skuIndex: '', unitPrice: '', freight: '0', taxIncluded: '', taxRate: '', deliveryDays: '' })
const productDraftStorageKey = 'sellyond.prototype.product-draft.v1'
function readProductDraft(): ProductDraftSnapshot {
  if (typeof window === 'undefined') return {}
  try {
    return JSON.parse(window.localStorage.getItem(productDraftStorageKey) ?? '{}') as ProductDraftSnapshot
  } catch {
    return {}
  }
}

/** 旧版草稿没有保存组合签名；只有组合行与属性值完全对应时才补认作已生成。 */
function getDraftVariantSignature(draft: ProductDraftSnapshot): string {
  if (typeof draft.generatedVariantSignature === 'string') return draft.generatedVariantSignature
  const attributes = draft.variantAttributes ?? []
  const rows = draft.skuRows ?? []
  if (!attributes.length || !rows.length || attributes.some((attribute) => !attribute.name.trim() || !attribute.values.length)) return ''
  const expectedIds = attributes.reduce<string[][]>(
    (previous, attribute) => previous.flatMap((values) => attribute.values.map((value) => [...values, value])),
    [[]],
  ).map((values) => JSON.stringify(values))
  const rowIds = rows.map((row) => row.id)
  if (rowIds.length !== expectedIds.length || expectedIds.some((id) => !rowIds.includes(id))) return ''
  return JSON.stringify(attributes.map(({ name, values }) => [name.trim(), values]))
}

async function prototypeApi<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, credentials: 'include', headers: { 'content-type': 'application/json', ...init?.headers } })
  const payload = await response.json().catch(() => ({})) as { error?: string } & T
  if (!response.ok) throw new Error(payload.error ?? 'request_failed')
  return payload
}

// 候选来自系统级变体规格参数；原型以静态清单模拟，正式接入系统配置服务。
const skuAttributeOptions = ['颜色', '尺寸', '容量', '材质', '款式', '规格']

function ProductImageUploadSlot({ label, image, onSelect, onRemove, featured = false }: { label: string; image: ProductImagePreview | null; onSelect: (file: File) => void; onRemove: () => void; featured?: boolean }) {
  const inputRef = useRef<HTMLInputElement>(null)
  return <div className={`prototype-image-upload-slot ${featured ? 'is-featured' : ''}`}>
    <Input ref={inputRef} type="file" accept="image/*" className="sr-only" aria-label={label} onChange={(event) => { const file = event.target.files?.[0]; if (file) onSelect(file); event.target.value = '' }} />
    <Button type="button" variant="outline" className="prototype-image-upload-trigger" aria-label={image ? `更换${label}` : `上传${label}`} onClick={() => inputRef.current?.click()}>
      {image ? <><img src={image.src} alt={`${label}预览：${image.name}`} />{!image.uploaded ? <Badge variant="outline" className="prototype-image-pending">待上传</Badge> : null}</> : <span className="prototype-image-upload-empty"><span aria-hidden="true">+</span>{featured ? <span>上传主图</span> : null}</span>}
    </Button>
    {image ? <Button type="button" variant="destructive-outline" size="icon-xs" className="prototype-image-remove bg-transparent hover:bg-popover data-pressed:bg-popover" aria-label={`移除${label}`} onClick={onRemove}>×</Button> : <span className="sr-only">{label}</span>}
  </div>
}

export function ProductDialog({ open, editingProduct, onOpenChange, notify, onSaved }: { open: boolean; editingProduct: ProductListEntry | null; onOpenChange: (open: boolean) => void; notify: PrototypeNotifier; onSaved: (row: ProductListEntry, editing: boolean) => void }) {
  const [step, setStep] = useState('info')
  const [initialDraft] = useState(readProductDraft)
  // 编码只做只读预览，正式编码在保存事务中由服务端分配。
  const [productCode, setProductCode] = useState('')
  const [productCodeLoading, setProductCodeLoading] = useState(false)
  const [productDimensions, setProductDimensions] = useState(initialDraft.productDimensions ?? { length: '', width: '', height: '' })
  // 七张商品图片按展示顺序统一存放：索引 0 是主图，索引 1–6 是详情图。
  const [productImages, setProductImages] = useState<(ProductImagePreview | null)[]>(Array(7).fill(null))
  const productImagesRef = useRef<(ProductImagePreview | null)[]>(Array(7).fill(null))
  const [isImageDropTarget, setIsImageDropTarget] = useState(false)
  const productImagesInputRef = useRef<HTMLInputElement>(null)
  const [variantAttributes, setVariantAttributes] = useState<ProductVariantAttribute[]>(() => (initialDraft.variantAttributes ?? []).map((item) => ({ ...item, valueDraft: '' })))
  const [skuRows, setSkuRows] = useState<ProductSkuDraft[]>(() => (initialDraft.skuRows ?? []).map((item) => ({ ...item, image: null })))
  const [generatedVariantSignature, setGeneratedVariantSignature] = useState(() => getDraftVariantSignature(initialDraft))
  const [productName, setProductName] = useState(initialDraft.productName ?? '')
  const [productCategory, setProductCategory] = useState(initialDraft.productCategory ?? '')
  const [productBrand, setProductBrand] = useState(initialDraft.productBrand ?? '')
  const [productDescription, setProductDescription] = useState(initialDraft.productDescription ?? '')
  const [netWeight, setNetWeight] = useState(initialDraft.netWeight ?? '')
  const [offers, setOffers] = useState<ProductOfferDraft[]>(initialDraft.offers ?? [])
  const [organizations, setOrganizations] = useState<CatalogOrganization[]>([])
  const [organizationId, setOrganizationId] = useState('')
  const [suppliers, setSuppliers] = useState<CatalogSupplier[]>([])
  const [formErrors, setFormErrors] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const skuImageInputs = useRef(new Map<string, HTMLInputElement>())
  const firstVariantValueInput = useRef<HTMLInputElement>(null)
  const mainImage = productImages[0]
  const detailImages = productImages.slice(1)
  const previewUrls = useRef(new Set<string>())
  useEffect(() => {
    if (!open || !editingProduct) return
    const detail = editingProduct.detail
    setStep('info')
    setProductName(editingProduct.name)
    setProductCategory(editingProduct.category === '类目待补充' ? '' : editingProduct.category)
    setProductBrand(detail?.brand ?? '')
    setProductDescription(detail?.description ?? '')
    setProductCode(editingProduct.code)
    setProductCodeLoading(false)
    setNetWeight(detail?.netWeight ?? editingProduct.weight.match(/净重\s*([\d.]+)/)?.[1] ?? '')
    const dimensions = detail?.dimensions ?? (() => {
      const values = editingProduct.spec.match(/[\d.]+/g) ?? []
      return { length: values[0] ?? '', width: values[1] ?? '', height: values[2] ?? '' }
    })()
    setProductDimensions(dimensions)
    const attributes = detail?.skus.flatMap((sku) => Object.keys(sku.attributes)) ?? []
    const attributeNames = [...new Set(attributes)]
    const nextAttributes: ProductVariantAttribute[] = attributeNames.map((name, index) => ({ id: `edit-${index}`, name, values: [...new Set(detail?.skus.map((sku) => String(sku.attributes[name] ?? '')).filter(Boolean) ?? [])], valueDraft: '' }))
    setVariantAttributes(nextAttributes)
    setSkuRows((detail?.skus ?? []).map((sku) => {
      const values = nextAttributes.map((attribute) => String(sku.attributes[attribute.name] ?? ''))
      return { id: JSON.stringify(values), combination: values.filter(Boolean).join(' · ') || '默认 SKU', image: null, packageLength: sku.packaging?.lengthMm ?? '', packageWidth: sku.packaging?.widthMm ?? '', packageHeight: sku.packaging?.heightMm ?? '', grossWeight: sku.packaging?.grossWeightG ?? '' }
    }))
    setGeneratedVariantSignature(nextAttributes.length ? JSON.stringify(nextAttributes.map(({ name, values }) => [name, values])) : '')
    setOffers((detail?.offers ?? []).map((offer, index) => ({ id: `edit-offer-${index}`, supplierName: offer.supplierName, supplierUrl: offer.supplierUrl, supplierSkuCode: offer.supplierSkuCode, skuIndex: String(offer.skuIndex), unitPrice: offer.unitPrice, freight: offer.freight, taxIncluded: offer.taxIncluded ? 'yes' : 'no', taxRate: offer.taxRate, deliveryDays: offer.deliveryDays })))
    setFormErrors({})
  }, [open, editingProduct])
  useEffect(() => () => {
    // 原型图片只使用本地预览链接；离开页面时释放浏览器对象 URL。
    previewUrls.current.forEach((url) => URL.revokeObjectURL(url))
    previewUrls.current.clear()
  }, [])
  useEffect(() => {
    if (!open) return
    let cancelled = false
    void prototypeApi<{ user: { id: string } }>('/api/me').then(async ({ user }) => {
      const result = await prototypeApi<{ organizations: CatalogOrganization[] }>('/api/organizations')
      if (cancelled) return
      const writable = result.organizations.filter((organization) => organization.capabilities?.includes('catalog.edit'))
      setOrganizations(writable)
      const savedOrganizationId = window.localStorage.getItem(`sellyond.org.${user.id}`) ?? ''
      const selected = writable.find((item) => item.id === savedOrganizationId) ?? (writable.length === 1 ? writable[0] : undefined)
      if (selected) {
        setOrganizationId(selected.id)
        setProductCode(editingProduct?.code ?? '')
        setProductCodeLoading(!editingProduct)
        const [supplierResult, codeResult] = await Promise.allSettled([
          prototypeApi<{ suppliers: CatalogSupplier[] }>(`/api/organizations/${selected.id}/suppliers`),
          editingProduct ? Promise.resolve({ productCode: editingProduct.code }) : prototypeApi<{ productCode: string }>(`/api/organizations/${selected.id}/products/code-preview`),
        ])
        if (cancelled) return
        setSuppliers(supplierResult.status === 'fulfilled' ? supplierResult.value.suppliers : [])
        setProductCode(codeResult.status === 'fulfilled' ? codeResult.value.productCode : '')
        setProductCodeLoading(false)
      } else {
        setOrganizationId('')
        setProductCode(editingProduct?.code ?? '')
        setProductCodeLoading(false)
      }
    }).catch(() => {
      if (!cancelled) {
        setOrganizations([])
        setProductCode(editingProduct?.code ?? '')
        setProductCodeLoading(false)
      }
    })
    return () => { cancelled = true }
  }, [open, editingProduct])
  useEffect(() => {
    try {
      window.localStorage.setItem(productDraftStorageKey, JSON.stringify({ productName, productCategory, productBrand, productDescription, netWeight, productDimensions, variantAttributes: variantAttributes.map(({ valueDraft: _valueDraft, ...item }) => item), skuRows: skuRows.map(({ image: _image, ...item }) => item), generatedVariantSignature, offers }))
    } catch {
      notify('草稿文本已保存；浏览器存储空间不足，图片预览不会写入草稿')
    }
  }, [productName, productCategory, productBrand, productDescription, netWeight, productDimensions, variantAttributes, skuRows, generatedVariantSignature, offers, notify])
  const createImagePreview = (file: File) => {
    const src = URL.createObjectURL(file)
    previewUrls.current.add(src)
    return { name: file.name, src, uploaded: false }
  }
  const revokeImagePreview = (image: ProductImagePreview | null) => {
    if (!image) return
    URL.revokeObjectURL(image.src)
    previewUrls.current.delete(image.src)
  }
  const updateProductImages = (images: (ProductImagePreview | null)[]) => {
    productImagesRef.current = images
    setProductImages(images)
  }
  const setProductImage = (index: number, file: File) => {
    revokeImagePreview(productImagesRef.current[index])
    updateProductImages(productImagesRef.current.map((image, currentIndex) => currentIndex === index ? createImagePreview(file) : image))
  }
  const removeProductImage = (index: number) => {
    revokeImagePreview(productImagesRef.current[index])
    // 删除后将后续图片前移，确保主图和详情图始终按 1–7 的顺序展示。
    const remaining = productImagesRef.current.filter((image, imageIndex) => imageIndex !== index && image !== null)
    updateProductImages([...remaining, ...Array<ProductImagePreview | null>(7 - remaining.length).fill(null)])
  }
  const addProductFiles = (files: FileList | File[]) => {
    const available = productImagesRef.current.map((image, index) => image ? -1 : index).filter((index) => index >= 0)
    const accepted = Array.from(files).filter((file) => file.type.startsWith('image/'))
    const selected = accepted.slice(0, available.length)
    if (!selected.length) {
      if (accepted.length) notify('商品图片最多维护 7 张，请先移除已有图片')
      else notify('请选择图片文件')
      return
    }
    const next = [...productImagesRef.current]
    selected.forEach((file, index) => { next[available[index]] = createImagePreview(file) })
    updateProductImages(next)
    if (selected.length < accepted.length) notify(`已添加 ${selected.length} 张，商品图片最多维护 7 张`)
  }
  const uploadPendingProductImages = () => {
    const pendingCount = productImagesRef.current.filter((image) => image && !image.uploaded).length
    if (!pendingCount) return
    updateProductImages(productImagesRef.current.map((image) => image && !image.uploaded ? { ...image, uploaded: true } : image))
    notify(`已完成 ${pendingCount} 张商品图片的原型上传`)
  }
  const variantSignature = JSON.stringify(variantAttributes.map(({ name, values }) => [name.trim(), values]))
  const canGenerateSkus = variantAttributes.length > 0 && variantAttributes.length <= 2 && variantAttributes.every((attribute) => attribute.name.trim() && attribute.values.length > 0)
  const skuListNeedsRefresh = skuRows.length > 0 && generatedVariantSignature !== variantSignature
  const firstIncompleteValueAttribute = variantAttributes.find((attribute) => attribute.name && attribute.values.length === 0)
  const addVariantAttribute = () => setVariantAttributes((current) => current.length >= 2 ? current : [...current, { id: `variant-${Date.now()}-${current.length}`, name: '', values: [], valueDraft: '' }])
  const updateVariantAttribute = (attributeId: string, update: Partial<ProductVariantAttribute>) => {
    setVariantAttributes((current) => current.map((attribute) => attribute.id === attributeId ? { ...attribute, ...update } : attribute))
  }
  const addVariantValue = (attributeId: string, value?: string) => {
    const attribute = variantAttributes.find((item) => item.id === attributeId)
    const nextValue = (value ?? attribute?.valueDraft ?? '').trim()
    if (!attribute || !nextValue || attribute.values.includes(nextValue)) return
    updateVariantAttribute(attributeId, { values: [...attribute.values, nextValue], valueDraft: '' })
  }
  const removeVariantValue = (attributeId: string, value: string) => {
    const attribute = variantAttributes.find((item) => item.id === attributeId)
    if (attribute) updateVariantAttribute(attributeId, { values: attribute.values.filter((item) => item !== value) })
  }
  const generateSkuCombinations = () => {
    if (!canGenerateSkus) {
      notify('请先填写每个变体属性的名称和至少一个属性值')
      return
    }
    const combinations = variantAttributes.reduce<string[][]>((previous, attribute) => previous.flatMap((items) => attribute.values.map((value) => [...items, value])), [[]])
    if (combinations.length > 100) {
      notify('组合数量超过 100 个，请减少属性值后再生成')
      return
    }
    const previousRows = new Map(skuRows.map((row) => [row.id, row]))
    const nextRows = combinations.map((values) => {
      const id = JSON.stringify(values)
      const previous = previousRows.get(id)
      const combination = values.join(' · ')
      return previous ? { ...previous, combination } : {
        id,
        combination,
        image: null,
        packageLength: productDimensions.length,
        packageWidth: productDimensions.width,
        packageHeight: productDimensions.height,
        grossWeight: '',
      }
    })
    const retainedIds = new Set(nextRows.map((row) => row.id))
    skuRows.filter((row) => !retainedIds.has(row.id)).forEach((row) => revokeImagePreview(row.image))
    setSkuRows(nextRows)
    setGeneratedVariantSignature(variantSignature)
    notify(`已生成 ${nextRows.length} 个 SKU 组合`)
  }
  const updateSkuField = (skuId: string, field: ProductSkuTextField, value: string) => {
    setSkuRows((current) => current.map((sku) => sku.id === skuId ? { ...sku, [field]: value } : sku))
  }
  const setSkuImage = (skuId: string, file: File) => {
    const previous = skuRows.find((sku) => sku.id === skuId)?.image ?? null
    revokeImagePreview(previous)
    const image = createImagePreview(file)
    setSkuRows((current) => current.map((sku) => sku.id === skuId ? { ...sku, image } : sku))
  }
  const removeSkuImage = (skuId: string) => {
    const previous = skuRows.find((sku) => sku.id === skuId)?.image ?? null
    revokeImagePreview(previous)
    setSkuRows((current) => current.map((sku) => sku.id === skuId ? { ...sku, image: null } : sku))
  }
  // 新建商品期间只允许通过弹窗右上角的 X 主动关闭，避免遮罩点击或 Escape 丢失填写进度。
  const handleDialogOpenChange = (nextOpen: boolean, eventDetails: { reason: string }) => {
    if (nextOpen || eventDetails.reason === 'close-press') onOpenChange(nextOpen)
  }
  const steps = [{ value: 'info', label: '商品信息' }, { value: 'sku', label: 'SKU 与包装' }, { value: 'supplier', label: '供应商' }, { value: 'review', label: '检查并保存' }]
  const stepIndex = steps.findIndex((item) => item.value === step)
  const updateOffer = (offerId: string, update: Partial<ProductOfferDraft>) => setOffers((current) => current.map((offer) => offer.id === offerId ? { ...offer, ...update } : offer))
  const getOfferValidationErrors = (offer: ProductOfferDraft, index: number) => {
    const errors: Record<string, string> = {}
    const prefix = `offer-${offer.id}`
    if (!offer.supplierName.trim()) errors[`${prefix}-supplier`] = `第 ${index + 1} 条报价需要供应商名称。`
    if (skuRows.length > 1 && offer.skuIndex === '') errors[`${prefix}-sku`] = `请选择第 ${index + 1} 条报价对应的 SKU。`
    if (!offer.unitPrice || !Number.isFinite(Number(offer.unitPrice)) || Number(offer.unitPrice) <= 0) errors[`${prefix}-price`] = `第 ${index + 1} 条报价的商品单价必须大于 0。`
    if (offer.freight === '' || !Number.isFinite(Number(offer.freight)) || Number(offer.freight) < 0) errors[`${prefix}-freight`] = `请输入第 ${index + 1} 条报价的运费，免运费填 0。`
    if (!offer.taxIncluded) errors[`${prefix}-tax`] = `请选择第 ${index + 1} 条报价是否含税。`
    if (offer.taxIncluded === 'no' && (offer.taxRate === '' || !Number.isFinite(Number(offer.taxRate)) || Number(offer.taxRate) < 0)) errors[`${prefix}-rate`] = '不含税报价需要填写有效税点。'
    if (offer.deliveryDays === '' || !Number.isInteger(Number(offer.deliveryDays)) || Number(offer.deliveryDays) < 0) errors[`${prefix}-delivery`] = `请输入第 ${index + 1} 条报价的预计送货天数。`
    return errors
  }
  const stepCompletion: Record<string, boolean> = {
    info: Boolean(productName.trim()),
    sku: variantAttributes.length === 0 || (canGenerateSkus && !skuListNeedsRefresh && skuRows.length > 0),
    supplier: offers.length > 0 && offers.every((offer, index) => Object.keys(getOfferValidationErrors(offer, index)).length === 0),
    review: false,
  }
  const validateStep = (stepValue: string) => {
    const errors: Record<string, string> = {}
    if (stepValue === 'info' || stepValue === 'review') {
      if (!productName.trim()) errors.productName = '请输入商品名称。'
    }
    if (stepValue === 'sku' || stepValue === 'review') {
      if (variantAttributes.length > 0 && (!canGenerateSkus || skuListNeedsRefresh || skuRows.length === 0)) errors.skus = '请为每个规格添加属性值，并生成最新的 SKU 组合。'
    }
    if (stepValue === 'supplier' || stepValue === 'review') {
      offers.forEach((offer, index) => Object.assign(errors, getOfferValidationErrors(offer, index)))
    }
    setFormErrors(errors)
    if (Object.keys(errors).length) notify(`还有 ${Object.keys(errors).length} 项需要补充，请检查当前步骤。`, 'error')
    return Object.keys(errors).length === 0
  }
  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (step !== 'review') return
    if (!validateStep('review')) return
    const skuPayload = skuRows.length ? skuRows.map((sku) => {
      const values = JSON.parse(sku.id) as string[]
      const variantMap = Object.fromEntries(variantAttributes.map((attribute, index) => [attribute.name, values[index] ?? '']))
      const hasPackaging = [sku.packageLength, sku.packageWidth, sku.packageHeight, sku.grossWeight].some(Boolean)
      return {
        variantAttributes: variantMap,
        unitCode: 'pcs',
        packaging: hasPackaging ? { lengthMm: sku.packageLength, widthMm: sku.packageWidth, heightMm: sku.packageHeight, grossWeightG: sku.grossWeight, unitsPerPackage: 1 } : undefined,
      }
    }) : [{ variantAttributes: {}, unitCode: 'pcs' }]
    setSaving(true)
    try {
      if (editingProduct) {
        const previous = editingProduct.detail
        const existingSkus = previous?.skus ?? []
        const updatedSkus = skuRows.map((sku, index) => {
          let attributes: Record<string, unknown> = {}
          try {
            const values = JSON.parse(sku.id) as string[]
            attributes = Object.fromEntries(variantAttributes.map((attribute, attributeIndex) => [attribute.name, values[attributeIndex] ?? '']))
          } catch { /* 演示商品未提供逐 SKU 数据时，保留列表中的变体摘要。 */ }
          return { skuCode: existingSkus[index]?.skuCode, barcode: existingSkus[index]?.barcode, attributes, packaging: { lengthMm: sku.packageLength, widthMm: sku.packageWidth, heightMm: sku.packageHeight, grossWeightG: sku.grossWeight } }
        })
        const updatedOffers = offers.map((offer) => ({ supplierName: offer.supplierName.trim(), supplierSkuCode: offer.supplierSkuCode.trim(), skuIndex: offer.skuIndex === '' ? 0 : Number(offer.skuIndex), unitPrice: offer.unitPrice, freight: offer.freight, taxIncluded: offer.taxIncluded === 'yes', taxRate: offer.taxRate, deliveryDays: offer.deliveryDays, supplierUrl: offer.supplierUrl.trim() }))
        const nextRow: ProductListEntry = {
          ...editingProduct,
          name: productName.trim(),
          category: productCategory.trim() || '类目待补充',
          spec: [productDimensions.length, productDimensions.width, productDimensions.height].some(Boolean) ? `${productDimensions.length || '—'} × ${productDimensions.width || '—'} × ${productDimensions.height || '—'} mm` : '尺寸待补充',
          weight: netWeight ? `净重 ${netWeight} g` : '净重待补充',
          variants: updatedSkus.length ? updatedSkus.map((sku) => Object.values(sku.attributes).filter(Boolean).join(' · ') || '默认 SKU').join('\n') : editingProduct.variants,
          detail: { brand: productBrand.trim(), description: productDescription.trim(), dimensions: productDimensions, netWeight, skus: updatedSkus.length ? updatedSkus : existingSkus, offers: updatedOffers.length ? updatedOffers : (previous?.offers ?? []), imagesNotStored: previous?.imagesNotStored ?? 0, createdAt: previous?.createdAt },
        }
        onSaved({ ...nextRow, status: isProductComplete(nextRow) ? '资料完整' : '待补资料' }, true)
        notify('商品信息已更新到当前原型页面；编辑保存尚未接入商品更新接口。', 'warning')
        onOpenChange(false)
        return
      }
      if (!organizationId) {
        notify(organizations.length ? '当前组织暂不可保存商品，请切换到有商品维护权限的组织。' : '请先登录并加入可维护商品的组织，然后再保存。', 'error')
        return
      }
      const saved = await prototypeApi<{ bundle: { product: { product_code: string; created_at: string }; skus: Array<{ sku_code: string; variant_attributes: Record<string, unknown>; barcode: string | null }> } }>(`/api/organizations/${organizationId}/products`, {
        method: 'POST',
        body: JSON.stringify({
          name: productName.trim(), categoryId: productCategory.trim(), brand: productBrand.trim(), description: productDescription.trim(),
          lengthMm: productDimensions.length, widthMm: productDimensions.width, heightMm: productDimensions.height, netWeightG: netWeight,
          skus: skuPayload,
          supplierOffers: offers.map((offer) => ({
            supplierName: offer.supplierName.trim(), supplierUrl: offer.supplierUrl.trim(), supplierSkuCode: offer.supplierSkuCode.trim(),
            skuIndex: offer.skuIndex === '' ? 0 : Number(offer.skuIndex), unitPrice: offer.unitPrice, freight: offer.freight,
            taxIncluded: offer.taxIncluded === 'yes', taxRatePercent: offer.taxIncluded === 'no' ? offer.taxRate : null, deliveryDays: offer.deliveryDays,
          })),
        }),
      })
      const prices = offers.map((offer) => Number(offer.unitPrice)).filter(Number.isFinite)
      const priceLabel = prices.length ? `¥ ${Math.min(...prices).toFixed(2)}${prices.length > 1 ? `–${Math.max(...prices).toFixed(2)}` : ''} / 件` : '待补报价'
      const savedRow: ProductListEntry = { name: productName.trim(), category: productCategory.trim() || '类目待补充', images: `${productImagesRef.current.filter(Boolean).length} 张图片`, code: saved.bundle.product.product_code, variants: skuRows.map((sku) => sku.combination).join('\n') || '默认 SKU', spec: [productDimensions.length, productDimensions.width, productDimensions.height].some(Boolean) ? `${productDimensions.length || '—'} × ${productDimensions.width || '—'} × ${productDimensions.height || '—'} mm` : '尺寸待补充', weight: netWeight ? `净重 ${netWeight} g` : '净重待补充', suppliers: offers.length ? `${new Set(offers.map((offer) => offer.supplierName.trim())).size} 家` : '0 家', price: priceLabel, channels: '未映射', status: '待补资料', image: 'storage', detail: { brand: productBrand.trim(), description: productDescription.trim(), dimensions: productDimensions, netWeight, skus: saved.bundle.skus.map((sku, index) => ({ skuCode: sku.sku_code, attributes: sku.variant_attributes, barcode: sku.barcode, packaging: skuRows[index] ? { lengthMm: skuRows[index].packageLength, widthMm: skuRows[index].packageWidth, heightMm: skuRows[index].packageHeight, grossWeightG: skuRows[index].grossWeight } : undefined })), offers: offers.map((offer) => ({ supplierName: offer.supplierName.trim(), supplierSkuCode: offer.supplierSkuCode.trim(), skuIndex: offer.skuIndex === '' ? 0 : Number(offer.skuIndex), unitPrice: offer.unitPrice, freight: offer.freight, taxIncluded: offer.taxIncluded === 'yes', taxRate: offer.taxRate, deliveryDays: offer.deliveryDays, supplierUrl: offer.supplierUrl.trim() })), imagesNotStored: productImagesRef.current.filter(Boolean).length, createdAt: saved.bundle.product.created_at } }
      onSaved({ ...savedRow, status: isProductComplete(savedRow) ? '资料完整' : '待补资料' }, false)
      window.localStorage.removeItem(productDraftStorageKey)
      productImagesRef.current.forEach(revokeImagePreview)
      updateProductImages(Array(7).fill(null))
      setProductName('')
      setProductCategory('')
      setProductBrand('')
      setProductDescription('')
      setNetWeight('')
      setProductDimensions({ length: '', width: '', height: '' })
      setVariantAttributes([])
      setSkuRows([])
      setOffers([])
      setProductCode('')
      setStep('info')
      setFormErrors({})
      notify('商品、SKU 和供应商报价已保存到数据库。商品图片尚未接入对象存储，需后续上传。', 'success')
      onOpenChange(false)
    } catch (error) {
      const errorCode = error instanceof Error ? error.message : 'request_failed'
      const errorMessages: Record<string, string> = {
        authentication_required: '登录状态已失效，请重新登录。',
        not_authorized: '当前组织没有商品主数据维护权限。',
        catalog_required_field: '请检查必填字段。',
        catalog_invalid_offers: '供应商报价内容无效，请检查供应商、SKU、报价和交期。',
        catalog_tax_rate_required: '不含税报价需要填写税点。',
        catalog_delivery_days_required: '请填写预计送货天数。',
        catalog_invalid_tax_mode: '请选择报价是否含税。',
        request_failed: '保存失败，请稍后重试。',
      }
      notify(errorMessages[errorCode] ?? `保存失败：${errorCode}`, 'error')
    } finally {
      setSaving(false)
    }
  }
  const move = (direction: number) => {
    if (direction > 0 && !validateStep(step)) return
    const next = steps[Math.max(0, Math.min(steps.length - 1, stepIndex + direction))]
    if (next) setStep(next.value)
  }
  // 步骤数字根据校验结果分别呈现实心完成态与空心未完成态，当前选中状态不改变完成含义。
  return <Dialog open={open} disablePointerDismissal onOpenChange={handleDialogOpenChange}><DialogPopup className="prototype-dialog prototype-product-dialog max-w-none"><DialogHeader><DialogTitle>{editingProduct ? '编辑商品' : '新建商品'}</DialogTitle><DialogDescription>{editingProduct ? '修改商品基础信息、规格与供应商报价。' : '先维护商品与 SKU，再添加一个或多个供应商报价；草稿保存在当前浏览器。'}</DialogDescription></DialogHeader><form className="prototype-modal-form" onSubmit={handleSubmit}><DialogPanel className="prototype-dialog-panel"><Tabs value={step} onValueChange={(value) => { const targetIndex = steps.findIndex((item) => item.value === value); if (targetIndex <= stepIndex || validateStep(step)) setStep(String(value)) }} className="prototype-wizard-tabs"><TabsList variant="underline" className="prototype-wizard-tabs-list">{steps.map((item, index) => <TabsTab key={item.value} value={item.value}><span className={`prototype-wizard-step-number mr-2 grid size-6 place-items-center rounded-full border text-xs ${stepCompletion[item.value] ? 'is-complete' : 'is-incomplete'}`}>{index + 1}</span>{item.label}</TabsTab>)}</TabsList>
      <TabsPanel value="info" className="prototype-wizard-content"><div className="prototype-product-info-grid">
        <div className="prototype-product-code-field"><FormField label="商品编码" id="new-product-code"><Input id="new-product-code" className="prototype-product-code-input flex-1" value={productCode} placeholder={productCodeLoading ? '正在生成预览…' : '打开表单后自动生成'} readOnly aria-label="商品编码"/></FormField></div>
        <div className="prototype-product-category-field"><FormField label={<><span>类目</span><span className="prototype-optional-label">（选填）</span></>} id="new-product-category"><Input id="new-product-category" placeholder="选择或输入类目" value={productCategory} onChange={(event) => setProductCategory(event.target.value)} /></FormField></div>
        <div className="prototype-product-brand-field"><FormField label={<><span>品牌</span><span className="prototype-optional-label">（选填）</span></>} id="new-product-brand"><Input id="new-product-brand" placeholder="输入品牌" value={productBrand} onChange={(event) => setProductBrand(event.target.value)} /></FormField></div>
        <div className="prototype-product-name-field"><FormField label="商品名称" id="new-product-name"><Input id="new-product-name" placeholder="输入商品名称" aria-invalid={Boolean(formErrors.productName)} value={productName} onChange={(event) => { setProductName(event.target.value); setFormErrors((current) => { const { productName: _message, ...rest } = current; return rest }) }} /></FormField>{formErrors.productName ? <p className="prototype-field-error" role="alert">{formErrors.productName}</p> : null}</div>
        <div className="prototype-product-images-field"><div className="prototype-product-images-heading"><span className="prototype-product-specs-heading">商品图片</span><span className="mt-0 text-xs leading-[1.5] text-muted-foreground">主图 {mainImage ? 1 : 0}/1 · 详情图 {detailImages.filter(Boolean).length}/6</span></div><div className="prototype-product-images-layout">
          <ProductImageUploadSlot label="主图" image={mainImage} featured onSelect={(file) => setProductImage(0, file)} onRemove={() => removeProductImage(0)} />
          <div className="prototype-product-image-collection">
            <Input ref={productImagesInputRef} type="file" accept="image/*" multiple className="sr-only" aria-label="批量选择商品图片" onChange={(event) => { if (event.target.files) addProductFiles(event.target.files); event.target.value = '' }} />
            <div className="prototype-detail-image-grid">{detailImages.map((image, index) => <ProductImageUploadSlot key={index} label={`详情图 ${index + 1}`} image={image} onSelect={(file) => setProductImage(index + 1, file)} onRemove={() => removeProductImage(index + 1)} />)}</div>
            <div className={`prototype-detail-upload-actions prototype-product-image-dropzone ${isImageDropTarget ? 'is-dragging' : ''}`} onDragOver={(event) => { event.preventDefault(); setIsImageDropTarget(true) }} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setIsImageDropTarget(false) }} onDrop={(event) => { event.preventDefault(); setIsImageDropTarget(false); addProductFiles(event.dataTransfer.files) }}><span className="text-pretty text-xs text-muted-foreground">将图片拖到此处，图片按顺序填入主图和详情图（最多 7 张）</span><div><Button type="button" variant="outline" onClick={() => productImagesInputRef.current?.click()}>选择照片</Button><Button type="button" disabled={!productImages.some((image) => image && !image.uploaded)} onClick={uploadPendingProductImages}>上传图片</Button></div></div>
          </div>
        </div></div>
        <div className="prototype-product-specs-field"><div className="prototype-product-specs-heading">产品尺寸与净重</div><div className="prototype-product-specs-grid">
          <FormField label="长" id="new-product-length"><InputGroup><InputGroupInput id="new-product-length" type="number" min="0" step="any" inputMode="decimal" placeholder="长度" value={productDimensions.length} onChange={(event) => setProductDimensions((current) => ({ ...current, length: event.target.value }))}/><InputGroupAddon align="inline-end"><InputGroupText className="prototype-product-unit">mm</InputGroupText></InputGroupAddon></InputGroup></FormField>
          <FormField label="宽" id="new-product-width"><InputGroup><InputGroupInput id="new-product-width" type="number" min="0" step="any" inputMode="decimal" placeholder="宽度" value={productDimensions.width} onChange={(event) => setProductDimensions((current) => ({ ...current, width: event.target.value }))}/><InputGroupAddon align="inline-end"><InputGroupText className="prototype-product-unit">mm</InputGroupText></InputGroupAddon></InputGroup></FormField>
          <FormField label="高" id="new-product-height"><InputGroup><InputGroupInput id="new-product-height" type="number" min="0" step="any" inputMode="decimal" placeholder="高度" value={productDimensions.height} onChange={(event) => setProductDimensions((current) => ({ ...current, height: event.target.value }))}/><InputGroupAddon align="inline-end"><InputGroupText className="prototype-product-unit">mm</InputGroupText></InputGroupAddon></InputGroup></FormField>
          <FormField label="净重" id="new-product-net-weight"><InputGroup><InputGroupInput id="new-product-net-weight" type="number" min="0" step="any" inputMode="decimal" placeholder="重量" value={netWeight} onChange={(event) => setNetWeight(event.target.value)}/><InputGroupAddon align="inline-end"><InputGroupText className="prototype-product-unit">g</InputGroupText></InputGroupAddon></InputGroup></FormField>
        </div><p className="prototype-product-specs-hint text-xs text-muted-foreground">填写净产品规格，不含包装；SKU 包装尺寸会默认带入以上尺寸，可按组合调整。</p></div>
        <div className="prototype-product-description-field"><FormField label="商品描述" id="new-product-description"><Textarea id="new-product-description" rows={4} maxLength={2000} placeholder="补充商品用途、材质、特点等信息" value={productDescription} onChange={(event) => setProductDescription(event.target.value)} /></FormField></div>
      </div></TabsPanel>
      <TabsPanel value="sku" className="prototype-wizard-content">
        <div className="prototype-sku-step">
          <section className="prototype-sku-editor-section">
            <CardHeader className="prototype-section-heading prototype-sku-section-heading p-0">
              <div><CardTitle>变体属性与 SKU</CardTitle><CardDescription>先选择商品会用到的规格，再添加属性值；最多选择两种规格。</CardDescription></div>
              <Button type="button" variant="outline" disabled={variantAttributes.length >= 2} onClick={addVariantAttribute}>添加规格</Button>
            </CardHeader>
            <CardPanel className="prototype-sku-editor-panel p-0">
              {variantAttributes.length ? <Card className="prototype-sku-attributes-card">
                <CardHeader className="prototype-sku-attributes-head p-3 grid-rows-1"><span>规格</span><span>规格属性值</span><span>操作</span></CardHeader>
                <CardPanel className="prototype-sku-attribute-list px-4 pt-0 pb-3">
                  {variantAttributes.map((attribute, index) => <div className="prototype-sku-attribute-row" key={attribute.id}>
                    <FormField label={`规格 ${index + 1}`} id={`sku-attribute-spec-${attribute.id}`}><Select value={attribute.name || null} onValueChange={(value) => updateVariantAttribute(attribute.id, { name: String(value ?? ''), values: [], valueDraft: '' })}><SelectTrigger id={`sku-attribute-spec-${attribute.id}`} aria-label={`选择第 ${index + 1} 种规格`}><SelectValue placeholder="选择规格" /></SelectTrigger><SelectPopup>{skuAttributeOptions.filter((option) => option === attribute.name || !variantAttributes.some((item) => item.id !== attribute.id && item.name === option)).map((option) => <SelectItem key={option} value={option}>{option}</SelectItem>)}</SelectPopup></Select></FormField>
                    <div className="prototype-sku-attribute-values">
                      <div className="prototype-sku-value-list">{attribute.values.map((value) => <Badge variant="secondary" size="lg" key={value} className="prototype-sku-value-chip rounded-full">{value}<Button type="button" variant="ghost" size="icon-xs" aria-label={`删除${attribute.name}规格值 ${value}`} onClick={() => removeVariantValue(attribute.id, value)}>×</Button></Badge>)}</div>
                      <div className="prototype-sku-value-entry"><Input ref={attribute.id === firstIncompleteValueAttribute?.id ? firstVariantValueInput : undefined} aria-label={`${attribute.name || `规格 ${index + 1}`}规格属性值`} placeholder={attribute.name ? `输入${attribute.name}属性值` : '先选择规格'} disabled={!attribute.name} value={attribute.valueDraft} onChange={(event) => updateVariantAttribute(attribute.id, { valueDraft: event.target.value })} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addVariantValue(attribute.id) } }} /><Button type="button" variant="outline" disabled={!attribute.name || !attribute.valueDraft.trim()} onClick={() => addVariantValue(attribute.id)}>添加属性值</Button></div>
                    </div>
                    <Button type="button" variant="outline" size="icon-sm" aria-label={`删除规格 ${attribute.name || index + 1}`} onClick={() => setVariantAttributes((current) => current.filter((item) => item.id !== attribute.id))}>×</Button>
                  </div>)}
                </CardPanel>
              </Card> : <Empty className="prototype-sku-empty min-h-0 flex-none gap-2 px-4 py-4 md:py-4"><EmptyHeader><EmptyTitle>先添加商品规格</EmptyTitle><EmptyDescription>选择颜色、尺寸等规格，再为每种规格添加多个属性值。</EmptyDescription></EmptyHeader><EmptyContent><Button type="button" variant="outline" onClick={() => { addVariantAttribute(); window.requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('[aria-label="选择第 1 种规格"]')?.focus()) }}>添加第一种规格</Button></EmptyContent></Empty>}
            </CardPanel>
          </section>

          <section className="prototype-sku-preview-section">
            <CardHeader className="prototype-section-heading prototype-sku-section-heading p-0">
              <div><CardTitle>SKU 组合预览</CardTitle><CardDescription>{skuRows.length ? `当前 ${skuRows.length} 个组合；SKU 编码将在保存时生成。` : '添加规格属性后生成组合，再维护 SKU 图片、包装尺寸和毛重。'}</CardDescription></div>
              <Button type="button" variant="outline" disabled={!canGenerateSkus} onClick={generateSkuCombinations}>{skuRows.length ? '重新生成 SKU 组合' : '生成 SKU 组合'}</Button>
            </CardHeader>
            <CardPanel className="prototype-sku-preview-panel p-0">
              {skuListNeedsRefresh ? <div className="prototype-info-note prototype-sku-refresh-alert"><strong>变体属性已更新</strong><span>重新生成组合后，新增组合会加入列表，已有组合的图片和包装资料会保留。</span></div> : null}{formErrors.skus ? <p className="prototype-field-error" role="alert">{formErrors.skus}</p> : null}
              {skuRows.length ? <DataTable className="prototype-sku-preview-table" headers={['变体组合', '内部 SKU 编码', 'SKU 图片', '包装信息']} rows={skuRows.map((sku, index) => {
                return [
                  <strong key={`${sku.id}-combination`}>{sku.combination}</strong>,
                  <span key={`${sku.id}-code`} className="prototype-muted">保存后生成</span>,
                  <div key={`${sku.id}-image`} className="prototype-sku-image-cell"><Input ref={(element) => { if (element) skuImageInputs.current.set(sku.id, element); else skuImageInputs.current.delete(sku.id) }} type="file" accept="image/*" className="sr-only" aria-label={`选择 SKU 图片 ${sku.combination}`} onChange={(event) => { const file = event.target.files?.[0]; if (file) setSkuImage(sku.id, file); event.target.value = '' }} /><Button type="button" variant="ghost" className="prototype-sku-image" aria-label={`更换 SKU 图片 ${sku.combination}`} onClick={() => skuImageInputs.current.get(sku.id)?.click()}>{sku.image ? <img src={sku.image.src} alt={`${sku.combination}专属图片`} /> : mainImage ? <img src={mainImage.src} alt={`${sku.combination}沿用商品主图`} /> : <span className={`prototype-product-image ${index % 2 === 0 ? 'storage' : 'organizer'}`} aria-label="沿用商品主图示意" />}</Button>{sku.image ? <Button type="button" variant="outline" size="icon-xs" className="prototype-sku-image-remove" aria-label={`恢复商品主图 ${sku.combination}`} onClick={() => removeSkuImage(sku.id)}>×</Button> : null}</div>,
                  <div key={`${sku.id}-packaging`} className="prototype-sku-packaging-inline">
                    <div className="prototype-sku-packaging-fields">
                      <InputGroup><InputGroupInput aria-label={`包装长 ${sku.combination}`} type="number" min="0" step="any" inputMode="decimal" placeholder="长" value={sku.packageLength} onChange={(event) => updateSkuField(sku.id, 'packageLength', event.target.value)} /><InputGroupAddon align="inline-end"><InputGroupText>mm</InputGroupText></InputGroupAddon></InputGroup>
                      <InputGroup><InputGroupInput aria-label={`包装宽 ${sku.combination}`} type="number" min="0" step="any" inputMode="decimal" placeholder="宽" value={sku.packageWidth} onChange={(event) => updateSkuField(sku.id, 'packageWidth', event.target.value)} /><InputGroupAddon align="inline-end"><InputGroupText>mm</InputGroupText></InputGroupAddon></InputGroup>
                      <InputGroup><InputGroupInput aria-label={`包装高 ${sku.combination}`} type="number" min="0" step="any" inputMode="decimal" placeholder="高" value={sku.packageHeight} onChange={(event) => updateSkuField(sku.id, 'packageHeight', event.target.value)} /><InputGroupAddon align="inline-end"><InputGroupText>mm</InputGroupText></InputGroupAddon></InputGroup>
                      <InputGroup><InputGroupInput aria-label={`毛重 ${sku.combination}`} type="number" min="0" step="any" inputMode="decimal" placeholder="毛重" value={sku.grossWeight} onChange={(event) => updateSkuField(sku.id, 'grossWeight', event.target.value)} /><InputGroupAddon align="inline-end"><InputGroupText>g</InputGroupText></InputGroupAddon></InputGroup>
                    </div>
                  </div>,
                ]
              })} /> : <Empty className="prototype-sku-empty min-h-0 flex-none gap-2 px-4 py-4 md:py-4"><EmptyHeader><EmptyTitle>添加规格值后生成组合</EmptyTitle><EmptyDescription>例如颜色可添加红色、黄色和蓝色；两种规格会自动展开为所有组合。</EmptyDescription></EmptyHeader></Empty>}
            </CardPanel>
          </section>
        </div>
      </TabsPanel>
      <TabsPanel value="supplier" className="prototype-wizard-content"><div className="prototype-supplier-step">
        <div className="prototype-info-note"><strong>供应商资料可后续维护</strong><span>报价会记录到当前组织；新名称将在保存时加入供应商主数据，不会自动创建采购单或增加库存。</span></div>
        <div className="prototype-supplier-heading"><div><h3 className="text-base font-semibold">供应商供货信息</h3><p className="text-xs text-muted-foreground">可添加多个供应商；价格、运费、税费与交期按报价分别记录。</p></div><Button type="button" variant="outline" onClick={() => setOffers((current) => [...current, createEmptyOffer()])}>添加供应商</Button></div>
        {offers.length ? <div className="prototype-offer-list">{offers.map((offer, index) => {
          const offerPrefix = `offer-${offer.id}`
          return <Card key={offer.id} className="prototype-offer-card"><CardHeader className="prototype-offer-card-heading"><CardTitle>供应商 {index + 1}</CardTitle><Button type="button" variant="destructive-outline" size="icon-sm" aria-label={`删除供应商报价 ${index + 1}`} onClick={() => setOffers((current) => current.filter((item) => item.id !== offer.id))}>×</Button></CardHeader>
            <CardPanel className="prototype-offer-fields">
              <div><FormField label="供应商" id={`${offerPrefix}-name`}><Input id={`${offerPrefix}-name`} list={`${offerPrefix}-suggestions`} autoComplete="off" placeholder="输入供应商名称并搜索" value={offer.supplierName} aria-invalid={Boolean(formErrors[`${offerPrefix}-supplier`])} onChange={(event) => updateOffer(offer.id, { supplierName: event.target.value })}/><datalist id={`${offerPrefix}-suggestions`}>{suppliers.filter((item) => !offer.supplierName || item.name.toLocaleLowerCase().includes(offer.supplierName.trim().toLocaleLowerCase())).map((item) => <option key={item.id} value={item.name}/>)}</datalist></FormField>{formErrors[`${offerPrefix}-supplier`] ? <p className="prototype-field-error" role="alert">{formErrors[`${offerPrefix}-supplier`]}</p> : null}</div>
              <FormField label="供应商商品链接（选填）" id={`${offerPrefix}-url`}><Input id={`${offerPrefix}-url`} type="url" placeholder="https://" value={offer.supplierUrl} onChange={(event) => updateOffer(offer.id, { supplierUrl: event.target.value })}/></FormField>
              <FormField label="供应商货号（选填）" id={`${offerPrefix}-supplier-sku`}><Input id={`${offerPrefix}-supplier-sku`} placeholder="未提供时保存为待补资料" value={offer.supplierSkuCode} onChange={(event) => updateOffer(offer.id, { supplierSkuCode: event.target.value })}/></FormField>
              {skuRows.length > 1 ? <div><FormField label="对应 SKU" id={`${offerPrefix}-sku`}><Select value={offer.skuIndex || null} onValueChange={(value) => updateOffer(offer.id, { skuIndex: String(value ?? '') })}><SelectTrigger id={`${offerPrefix}-sku`}><SelectValue placeholder="选择报价对应的 SKU"/></SelectTrigger><SelectPopup>{skuRows.map((sku, skuIndex) => <SelectItem key={sku.id} value={String(skuIndex)}>{sku.combination}</SelectItem>)}</SelectPopup></Select></FormField>{formErrors[`${offerPrefix}-sku`] ? <p className="prototype-field-error" role="alert">{formErrors[`${offerPrefix}-sku`]}</p> : null}</div> : null}
              <div><FormField label="商品单价（CNY / 件）" id={`${offerPrefix}-price`}><Input id={`${offerPrefix}-price`} type="number" min="0" step="any" inputMode="decimal" placeholder="输入单价" value={offer.unitPrice} aria-invalid={Boolean(formErrors[`${offerPrefix}-price`])} onChange={(event) => updateOffer(offer.id, { unitPrice: event.target.value })}/></FormField>{formErrors[`${offerPrefix}-price`] ? <p className="prototype-field-error" role="alert">{formErrors[`${offerPrefix}-price`]}</p> : null}</div>
              <div><FormField label="运费（CNY）" id={`${offerPrefix}-freight`}><Input id={`${offerPrefix}-freight`} type="number" min="0" step="any" inputMode="decimal" placeholder="无运费填 0" value={offer.freight} aria-invalid={Boolean(formErrors[`${offerPrefix}-freight`])} onChange={(event) => updateOffer(offer.id, { freight: event.target.value })}/></FormField>{formErrors[`${offerPrefix}-freight`] ? <p className="prototype-field-error" role="alert">{formErrors[`${offerPrefix}-freight`]}</p> : null}</div>
              <div><FormField label="是否含税" id={`${offerPrefix}-tax`}><Select value={offer.taxIncluded || null} onValueChange={(value) => updateOffer(offer.id, { taxIncluded: String(value ?? ''), taxRate: value === 'yes' ? '' : offer.taxRate })}><SelectTrigger id={`${offerPrefix}-tax`} aria-invalid={Boolean(formErrors[`${offerPrefix}-tax`])}><SelectValue placeholder="请选择"/></SelectTrigger><SelectPopup><SelectItem value="yes">含税</SelectItem><SelectItem value="no">不含税</SelectItem></SelectPopup></Select></FormField>{formErrors[`${offerPrefix}-tax`] ? <p className="prototype-field-error" role="alert">{formErrors[`${offerPrefix}-tax`]}</p> : null}</div>
              {offer.taxIncluded === 'no' ? <div><FormField label="税点（%）" id={`${offerPrefix}-rate`}><Input id={`${offerPrefix}-rate`} type="number" min="0" step="any" inputMode="decimal" placeholder="填写税率" value={offer.taxRate} aria-invalid={Boolean(formErrors[`${offerPrefix}-rate`])} onChange={(event) => updateOffer(offer.id, { taxRate: event.target.value })}/></FormField>{formErrors[`${offerPrefix}-rate`] ? <p className="prototype-field-error" role="alert">{formErrors[`${offerPrefix}-rate`]}</p> : null}</div> : null}
              <div><FormField label="预计送货天数" id={`${offerPrefix}-delivery`}><Input id={`${offerPrefix}-delivery`} type="number" min="0" step="1" inputMode="numeric" placeholder="天" value={offer.deliveryDays} aria-invalid={Boolean(formErrors[`${offerPrefix}-delivery`])} onChange={(event) => updateOffer(offer.id, { deliveryDays: event.target.value })}/></FormField>{formErrors[`${offerPrefix}-delivery`] ? <p className="prototype-field-error" role="alert">{formErrors[`${offerPrefix}-delivery`]}</p> : null}</div>
            </CardPanel></Card>
        })}</div> : <Empty className="prototype-supplier-empty"><EmptyHeader><EmptyTitle>尚未添加供应商报价</EmptyTitle><EmptyDescription>可先跳过；也可以添加多个供货来源并分别记录报价。</EmptyDescription></EmptyHeader><EmptyContent><Button type="button" variant="outline" onClick={() => setOffers([createEmptyOffer()])}>添加第一家供应商</Button></EmptyContent></Empty>}
      </div></TabsPanel>
      <TabsPanel value="review" className="prototype-wizard-content"><div className="prototype-review-step"><div className="prototype-info-note"><strong>保存前检查资料</strong><span>保存后，商品、SKU 和供应商报价会写入当前组织；商品图片目前只在页面预览，暂不会保存。</span></div><div className="prototype-review-summary"><div><span>商品</span><strong>{productName.trim() || '待填写'}</strong></div><div><span>SKU 组合</span><strong>{skuRows.length || (variantAttributes.length ? '待生成' : '1 个默认 SKU')}</strong></div><div><span>供应商报价</span><strong>{offers.length} 条</strong></div><div><span>保存组织</span><strong>{organizations.find((item) => item.id === organizationId)?.name ?? '需登录并授权'}</strong></div></div></div></TabsPanel></Tabs>
      </DialogPanel><DialogFooter className="prototype-dialog-footer"><span className="prototype-muted text-xs leading-[1.5] text-muted-foreground">{editingProduct ? '编辑内容仅保存在当前原型页面' : '草稿保存在当前浏览器；数据库仅在最后一步保存'}</span><div className="prototype-dialog-footer-actions"><Button type="button" variant="outline" disabled={stepIndex === 0 || saving} onClick={() => move(-1)}>上一步</Button>{stepIndex < steps.length - 1 ? <Button type="button" disabled={saving} onClick={() => move(1)}>保存并下一步</Button> : <Button type="submit" loading={saving}>{saving ? '保存中…' : editingProduct ? '保存修改' : '保存商品'}</Button>}</div></DialogFooter></form></DialogPopup></Dialog>
}

export function ProductDetailDialog({ product, onClose, onEdit }: { product: ProductListEntry | null; onClose: () => void; onEdit: (product: ProductListEntry) => void }) {
  if (!product) return null
  const detail = product.detail
  const variantLines = product.variants.split('\n').filter((line) => line.trim() && !/^\s*\+/.test(line))
  const omittedVariantCount = Number(product.variants.match(/\+\s*(\d+)/)?.[1] ?? 0)
  const variantLabel = (attributes: Record<string, unknown>) => Object.entries(attributes).filter(([, value]) => value !== null && value !== undefined && String(value).trim()).map(([key, value]) => `${key} ${String(value)}`).join(' · ') || '默认规格'
  const dimensionValue = ([detail?.dimensions.length, detail?.dimensions.width, detail?.dimensions.height].filter(Boolean).join(' × '))
  const createdTime = detail?.createdAt ? new Date(detail.createdAt).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }) : null

  return <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
    <DialogPopup className="prototype-dialog prototype-product-detail-dialog max-w-none">
      <DialogHeader className="prototype-product-detail-header">
        <div className="prototype-product-detail-heading">
          <div>
            <DialogTitle>{product.name}</DialogTitle>
            <DialogDescription>商品档案 · 商品编码 <code>{product.code}</code></DialogDescription>
          </div>
          <StatusBadge tone={isProductComplete(product) ? 'success' : 'warning'}>{isProductComplete(product) ? '资料完整' : '待补资料'}</StatusBadge>
        </div>
      </DialogHeader>
      <DialogPanel className="prototype-product-detail-panel">
        <section className="prototype-product-detail-overview" aria-label="商品概览">
          <span className={`prototype-product-image ${product.image} prototype-product-detail-image`} role="img" aria-label={`${product.name}商品缩略图`} />
          <div className="prototype-product-detail-overview-main">
            <strong className="text-base font-semibold">{product.name}</strong>
            <span className="text-xs text-muted-foreground">{product.category} · {product.images}</span>
            {createdTime ? <span>创建于 {createdTime}</span> : null}
          </div>
          <div className="prototype-product-detail-stats">
            <div><span className="text-xs text-muted-foreground">SKU / 变体</span><strong className="text-sm font-medium">{detail?.skus.length ?? variantLines.length + omittedVariantCount}</strong></div>
            <div><span className="text-xs text-muted-foreground">供应商</span><strong className="text-sm font-medium">{product.suppliers}</strong></div>
            <div><span className="text-xs text-muted-foreground">参考价</span><strong className="text-sm font-medium">{product.price}</strong></div>
          </div>
        </section>

        <section className="prototype-product-detail-section" aria-labelledby="product-detail-info-title">
          <h3 id="product-detail-info-title" className="text-base font-semibold">商品信息</h3>
          <dl className="prototype-product-detail-fields">
            <div><dt className="text-xs text-muted-foreground">商品名称</dt><dd>{product.name}</dd></div>
            <div><dt className="text-xs text-muted-foreground">商品编码</dt><dd><code>{product.code}</code></dd></div>
            <div><dt className="text-xs text-muted-foreground">类目</dt><dd>{product.category || '未维护'}</dd></div>
            <div><dt className="text-xs text-muted-foreground">品牌</dt><dd>{detail?.brand || '未维护'}</dd></div>
            <div><dt className="text-xs text-muted-foreground">产品尺寸</dt><dd>{dimensionValue ? `${dimensionValue} mm` : product.spec === '尺寸待补充' ? '未维护' : product.spec}</dd></div>
            <div><dt className="text-xs text-muted-foreground">净重</dt><dd>{detail?.netWeight ? `${detail.netWeight} g` : product.weight === '净重待补充' ? '未维护' : product.weight}</dd></div>
            <div><dt className="text-xs text-muted-foreground">商品图片</dt><dd>{detail?.imagesNotStored ? `${detail.imagesNotStored} 张已选择，尚未保存` : product.images}</dd></div>
            <div><dt className="text-xs text-muted-foreground">渠道映射</dt><dd>{product.channels}</dd></div>
            <div className="prototype-product-detail-fields-wide"><dt className="text-xs text-muted-foreground">商品描述</dt><dd>{detail?.description || '未维护'}</dd></div>
          </dl>
        </section>

        <section className="prototype-product-detail-section" aria-labelledby="product-detail-sku-title">
          <div className="prototype-product-detail-section-heading"><h3 id="product-detail-sku-title" className="text-base font-semibold">SKU / 变体</h3><span className="text-xs text-muted-foreground">{detail?.skus.length ?? variantLines.length + omittedVariantCount} 个</span></div>
          {detail?.skus.length ? <DataTable headers={['内部 SKU 编码', '规格属性', '条码', '包装尺寸 / 毛重']} rows={detail.skus.map((sku, index) => [<code key={`sku-code-${index}`}>{sku.skuCode}</code>, variantLabel(sku.attributes), sku.barcode || '未维护', sku.packaging && [sku.packaging.lengthMm, sku.packaging.widthMm, sku.packaging.heightMm, sku.packaging.grossWeightG].some(Boolean) ? `${sku.packaging.lengthMm || '—'} × ${sku.packaging.widthMm || '—'} × ${sku.packaging.heightMm || '—'} mm · ${sku.packaging.grossWeightG || '—'} g` : '未维护'])} /> : <div className="prototype-product-detail-variants">{variantLines.length ? variantLines.map((line, index) => <div key={`${line}-${index}`}><span>{line}</span><span>SKU 编码、条码与包装信息未维护</span></div>) : <p>暂无 SKU 变体记录</p>}{omittedVariantCount ? <p>另有 {omittedVariantCount} 个变体，演示列表未提供逐项信息</p> : null}</div>}
        </section>

        <section className="prototype-product-detail-section" aria-labelledby="product-detail-supply-title">
          <div className="prototype-product-detail-section-heading"><h3 id="product-detail-supply-title" className="text-base font-semibold">供应商报价</h3><span className="text-xs text-muted-foreground">{detail?.offers.length ?? product.suppliers}</span></div>
          {detail?.offers.length ? <DataTable headers={['供应商', '供应商 SKU', '对应变体', '商品单价', '运费', '税务', '预计交期', '来源链接']} rows={detail.offers.map((offer) => [offer.supplierName, offer.supplierSkuCode || '未维护', detail.skus[offer.skuIndex] ? variantLabel(detail.skus[offer.skuIndex].attributes) : '默认 SKU', `¥ ${offer.unitPrice} CNY`, `¥ ${offer.freight} CNY`, offer.taxIncluded ? '含税' : `未税 · ${offer.taxRate || '—'}%`, `${offer.deliveryDays || '—'} 天`, offer.supplierUrl || '未维护'])} /> : <dl className="prototype-product-detail-fields prototype-product-detail-supplier-summary"><div><dt className="text-xs text-muted-foreground">供应商数量</dt><dd>{product.suppliers}</dd></div><div><dt className="text-xs text-muted-foreground">参考报价</dt><dd>{product.price}</dd></div><div><dt className="text-xs text-muted-foreground">报价明细</dt><dd>当前商品记录未提供逐家报价明细</dd></div></dl>}
        </section>
      </DialogPanel>
      <DialogFooter><Button type="button" variant="outline" onClick={onClose}>关闭</Button><Button type="button" onClick={() => onEdit(product)}>编辑商品</Button></DialogFooter>
    </DialogPopup>
  </Dialog>
}
