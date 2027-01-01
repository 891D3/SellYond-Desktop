import { userFacingError } from '@/lib/user-facing-error'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardPanel } from '@/components/ui/card'
import { Autocomplete, AutocompleteEmpty, AutocompleteInput, AutocompleteItem, AutocompleteList, AutocompletePopup } from '@/components/ui/autocomplete'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from '@/components/ui/input-group'
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { StickyTableHorizontalProxy } from '../ozon-shared/sticky-table-horizontal-proxy'
import { Textarea } from '@/components/ui/textarea'
import { Tabs, TabsList, TabsTab } from '@/components/ui/tabs'
import { LoadingStatus } from '@/components/ui/loading-status'
import { Pagination, PaginationContent, PaginationEllipsis, PaginationItem, PaginationLink, PaginationNext, PaginationPrevious } from '@/components/ui/pagination'
import { PaginationBar } from '@/components/ui/pagination-bar'
import { TableFrame, type TableFrameColumn } from '@/components/table-frame/table-frame'
import { toastManager } from '@/components/ui/toast'
import { IconGlyph } from '@/components/ui/icon-glyph'
import { createClientId } from '@/lib/client-id'
import { useTwoLineVariantSummary } from '@/hooks/use-two-line-variant-summary'
import '../ozon-shared/ozon-pages.css'
import './layout.css'

const productTableColumns: readonly TableFrameColumn[] = [
  { key: 'product-name', align: 'left', role: 'text', frozen: true },
  { key: 'product-code', align: 'left', role: 'text', frozen: true, frozenLast: true },
  { key: 'sku-variants', align: 'left', role: 'text' },
  { key: 'specification', align: 'right', role: 'numeric' },
  { key: 'supplier-count', align: 'right', role: 'numeric' },
  { key: 'supplier-reference-price', align: 'right', role: 'price' },
  { key: 'channel-mapping', align: 'center', role: 'text' },
  { key: 'data-status', align: 'center', role: 'text' },
  { key: 'operation-info', align: 'left', role: 'text' },
]

type Product = {
  id: string
  product_code: string
  name: string
  name_zh: string | null
  brand: string | null
  category_id: string | null
  description: string | null
  length_mm: string | null
  width_mm: string | null
  height_mm: string | null
  net_weight_g: string | null
  spec_source?: string | null
  status: 'active' | 'archived'
  created_at: string
  updated_at: string
  sku_count: number
  supplier_count: number
  primary_image: string | null
  image_count: number
  variants: string[]
  price_min: string | null
  price_max: string | null
  last_actor_id: string | null
  last_actor_type: 'user' | 'system' | 'integration'
  last_actor_name: string | null
  channel_mapping?: string | null
}

type SkuDraft = {
  id?: string
  variantAttributes: Record<string, string>
  barcode: string
  unitCode: string
  packaging: { packagingCode: string; lengthMm: string; widthMm: string; heightMm: string; grossWeightG: string; unitsPerPackage: string; packagingMethod: string }
}

type SkuOfferDraft = {
  supplierSkuCode: string
  skuIndex: string
  supplierUrl: string
  unitPrice: string
  freight: string
  taxIncluded: string
  taxRatePercent: string
  deliveryDays: string
}

type OfferDraft = {
  id: string
  supplierName: string
  skuOffers: SkuOfferDraft[]
}

type ProductBundle = {
  product: Product
  skus: Array<{
    id: string
    sku_code: string
    variant_attributes: Record<string, unknown>
    barcode: string | null
    unit_code: string
    packaging: null | { packagingCode: string; lengthMm: string | null; widthMm: string | null; heightMm: string | null; grossWeightG: string | null; unitsPerPackage: string | null; packagingMethod: string | null }
  }>
  media: Array<{ id: string; source_url: string | null; object_key: string | null; alt_text: string | null; sort_order: number; is_primary: boolean }>
  offers: Array<{
    supplier_sku_id: string
    sku_id: string
    sku_code: string
    supplier_id: string
    supplier_code: string
    supplier_name: string
    supplier_sku_code: string | null
    offer_version: number
    product_url: string | null
    unit_price: string
    currency: string
    price_tax_mode: string
    tax_rate_percent: string | null
    moq: string
    lead_time_min_days: number | null
    lead_time_max_days: number | null
    logistics_charge: string | null
  }>
}

type Supplier = { id: string; supplier_code: string; name: string; status: 'active' | 'archived'; source_platform?: string | null }
type ProductForm = {
  name: string
  categoryId: string
  brand: string
  description: string
  lengthMm: string
  widthMm: string
  heightMm: string
  netWeightG: string
  specSource: string
  mediaUrls: string[]
  attributes: Array<{ name: string; values: string[]; draft: string }>
  skus: SkuDraft[]
  offers: OfferDraft[]
}

// 规格名称选项集中配置；旧商品已有未列出的规格名时暂时保留为可见选项，避免编辑时丢失原数据。
const PRODUCT_ATTRIBUTE_OPTIONS = ['颜色', '大小'] as const

/** 商品资料完整度与列表/详情/筛选共用一个规则：品牌、类目、尺寸、净重和至少一张图片缺一不可。 */
function isProductComplete(product: Pick<Product, 'brand' | 'category_id' | 'length_mm' | 'width_mm' | 'height_mm' | 'net_weight_g' | 'image_count'>) {
  return Boolean(product.brand && product.category_id && product.length_mm && product.width_mm && product.height_mm && product.net_weight_g && product.image_count > 0)
}

const emptyForm = (): ProductForm => ({
  name: '', categoryId: '', brand: '', description: '', lengthMm: '', widthMm: '', heightMm: '', netWeightG: '', specSource: '',
  mediaUrls: [''], attributes: [], skus: [{ variantAttributes: {}, barcode: '', unitCode: 'pcs', packaging: { packagingCode: '', lengthMm: '', widthMm: '', heightMm: '', grossWeightG: '', unitsPerPackage: '1', packagingMethod: '' } }], offers: [],
})

const emptySkuOffer = (skuIndex: string): SkuOfferDraft => ({ supplierSkuCode: '', skuIndex, supplierUrl: '', unitPrice: '', freight: '0', taxIncluded: 'no', taxRatePercent: '', deliveryDays: '' })
const emptyOffer = (): OfferDraft => ({ id: createClientId(), supplierName: '', skuOffers: [emptySkuOffer('0')] })

/** 将旧版本地草稿里的逐报价记录升级为按供应商分组，避免更新后旧草稿无法继续编辑。 */
function normalizeOfferDrafts(value: unknown): OfferDraft[] {
  if (!Array.isArray(value)) return []
  return value.reduce<OfferDraft[]>((groups, entry) => {
    if (!entry || typeof entry !== 'object') return groups
    const offer = entry as Record<string, unknown>
    if (Array.isArray(offer.skuOffers)) {
      groups.push({
        id: String(offer.id ?? createClientId()), supplierName: String(offer.supplierName ?? ''),
        skuOffers: (offer.skuOffers as SkuOfferDraft[]).map((skuOffer) => ({ ...skuOffer, taxIncluded: skuOffer.taxIncluded || 'no', taxRatePercent: normalizeTaxRatePercent(skuOffer.taxRatePercent) })),
      })
      return groups
    }
    groups.push({
      id: createClientId(),
      supplierName: String(offer.supplierName ?? ''),
      skuOffers: [ {
        supplierSkuCode: String(offer.supplierSkuCode ?? ''), skuIndex: String(offer.skuIndex ?? '0'), supplierUrl: String(offer.supplierUrl ?? ''),
        unitPrice: String(offer.unitPrice ?? ''), freight: String(offer.freight ?? '0'), taxIncluded: String(offer.taxIncluded || 'no'),
        taxRatePercent: normalizeTaxRatePercent(String(offer.taxRatePercent ?? '')), deliveryDays: String(offer.deliveryDays ?? ''),
      } ],
    })
    return groups
  }, [])
}

/** SKU 完整性只检查规格数据，不比较“已生成组合”和“当前规格”的签名。 */
function validateSkuCompleteness({ attributes, skus }: Pick<ProductForm, 'attributes' | 'skus'>): string {
  if (attributes.length > 2) return '一个商品最多维护两种规格。'
  if (attributes.some((attribute) => !attribute.name.trim() || attribute.values.length === 0)) return '请为每种规格填写名称和至少一个属性值。'
  if (skus.length === 0) return '至少保留一个 SKU。'
  if (attributes.length > 0) {
    const combinations = attributes.reduce<string[][]>((previous, attribute) => previous.flatMap((values) => attribute.values.map((value) => [...values, value])), [[]])
    if (combinations.length > 50) return 'SKU 组合超过 50 个，请减少属性值后再生成。'
  }
  return ''
}

/** 仅规范界面显示，不改变数据库定点数或提交给 API 的原始精度。 */
function formatAmount(value: string | null | undefined, fractionDigits = 2): string | null {
  if (value == null || value.trim() === '') return null
  const amount = Number(value)
  return Number.isFinite(amount)
    ? new Intl.NumberFormat('zh-CN', { minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits }).format(amount)
    : value
}

/** 税点仅以整数编辑和展示；兼容历史 decimal 字符串，例如 3.000。 */
function normalizeTaxRatePercent(value: string | null | undefined): string {
  if (value == null || value.trim() === '') return ''
  const numeric = Number(value)
  return Number.isFinite(numeric) ? String(Math.round(numeric)) : ''
}

/** 使用浏览器本地时区展示数据库中的最后修改时间。 */
function formatUpdatedAt(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '时间未知' : new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(date)
}

/** 首次创建与后续编辑共用操作信息列，时间差来自商品记录本身的审计字段。 */
function formatOperationTime(product: Product): string {
  const created = new Date(product.created_at).getTime()
  const updated = new Date(product.updated_at).getTime()
  const label = Number.isFinite(created) && Number.isFinite(updated) && updated > created ? '更新时间' : '创建时间'
  return `${label}：${formatUpdatedAt(product.updated_at)}`
}

/** 操作人只显示同组织成员的名称，不暴露邮箱等账号资料。 */
function formatLastActor(product: Product): string {
  if (product.last_actor_type === 'system') return '系统'
  if (product.last_actor_type === 'integration') return '集成'
  return product.last_actor_name || '未知操作人'
}

/** 尺寸与重量去掉数据库文本中的尾随零，整数仍保持简洁显示。 */
function formatMeasure(value: string | null | undefined): string | null {
  if (value == null || value.trim() === '') return null
  const amount = Number(value)
  return Number.isFinite(amount) ? String(amount) : value
}

/** 变体统一显示“规格名称--规格值”，避免向导、列表和详情各用一套组合语义。 */
function formatVariantLabel(attributes: Record<string, string | unknown>): string {
  const entries = Object.entries(attributes)
  if (entries.length === 0) return '默认 SKU'
  return entries.map(([name, value]) => `${name}--${String(value)}`).join(' · ')
}

/** 列表中多个 SKU 的属性摘要以竖线分隔；无规格时只显示“默认”。 */
function formatProductVariantSummary(product: Product): string {
  const variants = (product.variants ?? []).map((variant) => {
    const values = Object.values(JSON.parse(variant) as Record<string, string>).filter(Boolean)
    return values.length ? values.join(' · ') : '默认'
  })
  const visibleVariants = variants.length ? variants.join(' | ') : '默认'
  const omittedCount = Math.max(0, product.sku_count - variants.length)
  return omittedCount > 0 ? `${visibleVariants} | + ${omittedCount} 个变体` : visibleVariants
}

/** 服务端只返回前三组规格值，其余 SKU 由数量差额参与两行摘要计算。 */
function productVariantSource(product: Product): string {
  const summary = formatProductVariantSummary(product)
  const omittedCount = Math.max(0, product.sku_count - (product.variants ?? []).length)
  return omittedCount > 0 ? `${summary} | ${Array.from({ length: omittedCount }, () => '未命名变体').join(' | ')}` : summary
}

/** 将列表中的规格值按实际列宽排入最多两行，超出部分由 hook 汇总为省略数量。 */
function ProductVariantCell({ product }: { product: Product }) {
  const { cellRef, layout } = useTwoLineVariantSummary(productVariantSource(product), '|')
  return <TableCell><span ref={cellRef} className="product-variant-summary" data-omitted-count={layout.omittedCount}>{layout.visibleText}</span></TableCell>
}

/** 尺寸与重量以整数录入；显示时去除数据库定点数补齐的小数尾零。 */
function MeasureInput({ value, onChange, unit, ...props }: { value: string; onChange: (value: string) => void; unit: 'mm' | 'g'; id: string; 'aria-label'?: string }) {
  // 按原型把单位作为 COSS InputGroup 后缀，字段标签不再重复单位。
  return <InputGroup size="compact">
    <InputGroupInput {...props} type="text" inputMode="numeric" value={formatMeasure(value) ?? ''} onChange={(event) => {
      const nextValue = event.target.value
      if (/^\d*$/.test(nextValue)) onChange(nextValue)
    }} size="compact" />
    <InputGroupAddon align="inline-end"><InputGroupText className="prototype-product-unit text-xs text-muted-foreground">{unit}</InputGroupText></InputGroupAddon>
  </InputGroup>
}

/** 金额只在失焦时格式化；聚焦后使用独立编辑文本，避免格式化覆盖按键与光标删除。 */
function AmountInput({ value, onChange, id }: { value: string; onChange: (value: string) => void; id: string }) {
  const [focused, setFocused] = useState(false)
  const [editValue, setEditValue] = useState('')
  return <InputGroup size="compact">
    <InputGroupInput
      id={id}
      type="text"
      inputMode="decimal"
      value={focused ? editValue : formatAmount(value) ?? ''}
      onFocus={() => { setEditValue(formatAmount(value) ?? ''); setFocused(true) }}
      onBlur={() => setFocused(false)}
      onChange={(event) => { setEditValue(event.target.value); onChange(event.target.value) }}
    size="compact" />
    <InputGroupAddon align="inline-start"><InputGroupText className="text-xs">¥</InputGroupText></InputGroupAddon>
  </InputGroup>
}

/** 净尺寸只在三个方向都已填写时展示完整规格。 */
function formatDimensions(values: Array<string | null | undefined>): string | null {
  const formatted = values.map(formatMeasure)
  return formatted.every((value): value is string => value !== null) ? formatted.join(' × ') : null
}

/** 上传前将静态图片转换为 WebP，并逐级压缩至 200 KiB 以内。 */
async function compressProductImage(file: File): Promise<File> {
  const maximumBytes = 200_000
  if (file.size <= maximumBytes) return file
  // GIF 可能包含动画；不把动画静默转成单帧图，超过目标体积时明确提示用户换静态图片。
  if (file.type.toLowerCase() === 'image/gif') throw new Error('catalog_animated_gif_compression_unsupported')
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type.toLowerCase())) throw new Error('catalog_media_compression_failed')
  if (typeof createImageBitmap !== 'function') throw new Error('catalog_media_compression_failed')

  let bitmap: ImageBitmap | null = null
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
    const originalEdge = Math.max(bitmap.width, bitmap.height)
    const edgeSteps = [Math.min(1800, originalEdge)]
    while (edgeSteps.at(-1)! > 360) edgeSteps.push(Math.max(360, Math.floor(edgeSteps.at(-1)! * 0.85)))
    const qualitySteps = [0.92, 0.88, 0.84, 0.8, 0.76, 0.72, 0.68, 0.64, 0.6]
    let compressed: Blob | null = null

    for (const maximumEdge of edgeSteps) {
      const scale = Math.min(1, maximumEdge / originalEdge)
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(bitmap.width * scale))
      canvas.height = Math.max(1, Math.round(bitmap.height * scale))
      try {
        const context = canvas.getContext('2d', { alpha: true })
        if (!context) throw new Error('catalog_media_compression_failed')
        context.imageSmoothingEnabled = true
        context.imageSmoothingQuality = 'high'
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)

        for (const quality of qualitySteps) {
          const candidate = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', quality))
          if (!candidate || candidate.type !== 'image/webp') throw new Error('catalog_media_compression_failed')
          if (candidate.size <= maximumBytes) {
            compressed = candidate
            break
          }
        }
      } finally {
        // 每次尝试后释放画布像素内存，避免逐级编码累积占用浏览器内存。
        canvas.width = 0
        canvas.height = 0
      }
      if (compressed) break
    }

    if (!compressed) throw new Error('catalog_media_compression_failed')
    const nameWithoutExtension = file.name.replace(/\.[^.]+$/, '') || 'product-image'
    return new File([compressed], `${nameWithoutExtension}.webp`, { type: 'image/webp', lastModified: file.lastModified })
  } catch (error) {
    // 编码异常保留明确错误码，避免体积超标的原图绕过上传目标。
    if (error instanceof Error && error.message.startsWith('catalog_')) throw error
    throw new Error('catalog_media_compression_failed')
  } finally {
    bitmap?.close()
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers)
  if (!(init?.body instanceof FormData)) headers.set('content-type', 'application/json')
  const response = await fetch(url, { ...init, credentials: 'same-origin', headers })
  const payload = await response.json().catch(() => ({})) as { error?: string; diagnostic?: string } & T
  if (!response.ok) {
    // 仅接受开发服务器提供的白名单 OSS 错误码，避免把任意服务端文本带入用户界面。
    const diagnostic = typeof payload.diagnostic === 'string'
      && /^oss_(?:put|get|delete)_failed:\d{3}:[A-Za-z0-9._-]{1,80}$/.test(payload.diagnostic)
      ? payload.diagnostic
      : null
    throw new Error(`${payload.error ?? 'request_failed'}${diagnostic ? `|${diagnostic}` : ''}`)
  }
  return payload
}

function messageFor(error: unknown) {
  const code = error instanceof Error ? error.message : 'request_failed'
  const messages: Record<string, string> = {
    not_authorized: '当前账号没有商品主数据写入权限。',
    catalog_required_field: '请填写必填信息。',
    catalog_invalid_decimal: '尺寸、重量和金额必须填写有效的非负数字。',
    catalog_invalid_tax_mode: '请选择报价是否含税。',
    catalog_tax_rate_required: '不含税报价必须填写税点。',
    catalog_delivery_days_required: '请填写预计送货天数。',
    catalog_invalid_media: '图片格式无效，请使用 JPEG、PNG、WebP 或 GIF 图片。',
    catalog_media_compression_failed: '图片无法压缩到 200 KB 以内，请更换图片后重试。',
    catalog_animated_gif_compression_unsupported: '为保留 GIF 动画，该图片无法压缩到 200 KB 以内；请改用静态图片。',
    object_storage_not_configured: '图片存储尚未配置，请联系管理员完成 OSS 配置。',
    catalog_media_limit: '每件商品最多保存 7 张图片。',
    request_too_large: '图片上传请求过大，请确认单张图片不超过 10 MiB。',
    service_unavailable: '服务暂时不可用，请稍后重试。',
    catalog_invalid_url: '链接必须是有效的 HTTP(S) 地址。',
    catalog_supplier_sku_code_conflict: '该供应商下已有相同的供货 SKU 编码，请核对后重试。',
  }
  return messages[code] ?? userFacingError(error, '操作暂时未完成，请检查填写内容后重试。')
}

function FormField({ label, id, children, description }: { label: string; id: string; children: ReactNode; description?: string }) {
  // 商品向导字段标签统一使用 text-sm；选填后缀降为静音辅助层级且不参与字段标题的语义朗读。
  const optionalSuffix = typeof label === 'string' ? label.match(/^(.*?)(（选填）)$/) : null
  return <Field>
    {optionalSuffix ? (
      <FieldLabel htmlFor={id} className="text-sm">
        {optionalSuffix[1]}
        <span className="prototype-optional-label text-xs text-muted-foreground font-normal" aria-hidden="true">{optionalSuffix[2]}</span>
      </FieldLabel>
    ) : <FieldLabel htmlFor={id} className="text-sm">{label}</FieldLabel>}
    {children}
    {description ? <FieldDescription>{description}</FieldDescription> : null}
  </Field>
}

function createDefaultSku(): SkuDraft {
  return { variantAttributes: {}, barcode: '', unitCode: 'pcs', packaging: { packagingCode: '', lengthMm: '', widthMm: '', heightMm: '', grossWeightG: '', unitsPerPackage: '1', packagingMethod: '' } }
}

/** 编辑弹层使用刚刚打开的详情快照初始化表单，避免异步二次读取覆盖用户输入。 */
function productFormFromBundle(bundle: ProductBundle, organizationId: string): ProductForm {
  const media = [...bundle.media].sort((a, b) => a.sort_order - b.sort_order).map((item) => item.source_url ?? productMediaUrl(organizationId, bundle.product.id, item)).filter(Boolean)
  const skus = bundle.skus.map((sku) => ({
    id: sku.id,
    variantAttributes: Object.fromEntries(Object.entries(sku.variant_attributes ?? {}).map(([key, value]) => [key, String(value)])),
    barcode: sku.barcode ?? '',
    unitCode: sku.unit_code,
    packaging: {
      packagingCode: sku.packaging?.packagingCode ?? '',
      lengthMm: sku.packaging?.lengthMm ?? '',
      widthMm: sku.packaging?.widthMm ?? '',
      heightMm: sku.packaging?.heightMm ?? '',
      grossWeightG: sku.packaging?.grossWeightG ?? '',
      unitsPerPackage: sku.packaging?.unitsPerPackage ?? '1',
      packagingMethod: sku.packaging?.packagingMethod ?? '',
    },
  }))
  const attributeNames = [...new Set(skus.flatMap((sku) => Object.keys(sku.variantAttributes)))].slice(0, 2)
  const attributes = attributeNames.map((name) => ({ name, values: [...new Set(skus.map((sku) => sku.variantAttributes[name]).filter(Boolean))], draft: '' }))

  return {
    name: bundle.product.name,
    categoryId: bundle.product.category_id ?? '',
    brand: bundle.product.brand ?? '',
    description: bundle.product.description ?? '',
    lengthMm: bundle.product.length_mm ?? '',
    widthMm: bundle.product.width_mm ?? '',
    heightMm: bundle.product.height_mm ?? '',
    netWeightG: bundle.product.net_weight_g ?? '',
    specSource: bundle.product.spec_source ?? '',
    mediaUrls: media.length ? media : [''],
    attributes,
    skus: skus.length ? skus : [createDefaultSku()],
    offers: [...new Map(bundle.offers.map((offer) => [offer.supplier_id, {
      id: offer.supplier_id,
      supplierName: offer.supplier_name,
      skuOffers: bundle.offers.filter((candidate) => candidate.supplier_id === offer.supplier_id).map((candidate) => ({
        supplierSkuCode: candidate.supplier_sku_code ?? '',
        skuIndex: String(Math.max(0, skus.findIndex((sku) => sku.id === candidate.sku_id))),
        supplierUrl: candidate.product_url ?? '',
        unitPrice: candidate.unit_price,
        freight: candidate.logistics_charge ?? '0',
        taxIncluded: candidate.price_tax_mode === 'inclusive' ? 'yes' : 'no',
        taxRatePercent: normalizeTaxRatePercent(candidate.tax_rate_percent),
        deliveryDays: String(candidate.lead_time_min_days ?? ''),
      })),
    }])).values()],
  }
}

/** 把编辑前表单快照转成与提交 payload 相同的形状，用于逐字段比较。 */
function productFormToPayload(form: ProductForm, productId: string | null, idempotencyKey: string) {
  return {
    sourceKey: productId ? undefined : idempotencyKey,
    name: form.name,
    brand: form.brand,
    categoryId: form.categoryId,
    description: form.description,
    lengthMm: form.lengthMm,
    widthMm: form.widthMm,
    heightMm: form.heightMm,
    netWeightG: form.netWeightG,
    specSource: form.specSource,
    skus: form.skus.map((sku) => ({ ...sku, packaging: { ...sku.packaging, packagingCode: sku.packaging.packagingCode || '默认包装' } })),
    supplierOffers: form.offers.flatMap((offer) => offer.supplierName.trim() ? offer.skuOffers.map((skuOffer) => ({
      supplierName: offer.supplierName,
      supplierSkuCode: skuOffer.supplierSkuCode,
      skuIndex: Number(skuOffer.skuIndex),
      supplierUrl: skuOffer.supplierUrl,
      unitPrice: skuOffer.unitPrice,
      freight: skuOffer.freight,
      taxIncluded: skuOffer.taxIncluded === 'yes',
      taxRatePercent: skuOffer.taxRatePercent,
      deliveryDays: skuOffer.deliveryDays,
    })) : []),
  }
}

/**
 * 生成最小差异 PATCH：普通字段按值比较；SKU 或报价任一发生变化时提交完整集合。
 * 服务端仍会逐条比较，因此完整集合不会制造无效写入，同时避免把未提交的记录误判为删除。
 */
function buildProductPatch(baseline: ReturnType<typeof productFormToPayload>, next: ReturnType<typeof productFormToPayload>, productId: string | null) {
  const patch: Record<string, unknown> = productId ? {} : { sourceKey: next.sourceKey }
  for (const field of ['name', 'brand', 'categoryId', 'description', 'lengthMm', 'widthMm', 'heightMm', 'netWeightG', 'specSource'] as const) {
    if (baseline[field] !== next[field]) patch[field] = next[field]
  }
  if (JSON.stringify(baseline.skus) !== JSON.stringify(next.skus)) patch.skus = next.skus
  if (JSON.stringify(baseline.supplierOffers) !== JSON.stringify(next.supplierOffers)) patch.supplierOffers = next.supplierOffers
  return patch
}

/** 图片仅返回组织受权 API 地址；OSS 对象键和签名信息始终保留在服务端。 */
function productMediaUrl(organizationId: string, productId: string, media: { id: string; source_url: string | null }) {
  return media.source_url ?? `/api/organizations/${organizationId}/products/${productId}/media/${media.id}`
}

/** 商品主数据页把列表、查询、查看和编辑统一放在正式功能目录内。 */
export function ProductMasterDataFeature({ organizationId, canRead, canEdit, onImport }: { organizationId: string; canRead: boolean; canEdit: boolean; onImport: () => void }) {
  const tableFrameRef = useRef<HTMLDivElement>(null)
  const [products, setProducts] = useState<Product[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  // 搜索结果可能为空，但不能据此推断组织没有商品；该值只由未筛选列表确认。
  const [organizationHasProducts, setOrganizationHasProducts] = useState<{ organizationId: string; value: boolean } | null>(null)
  const [completeness, setCompleteness] = useState('all')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [wizardOpen, setWizardOpen] = useState(false)
  const [detail, setDetail] = useState<ProductBundle | null>(null)
  const [detailProduct, setDetailProduct] = useState<Product | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const detailRequestId = useRef(0)
  const [editing, setEditing] = useState<ProductBundle | null>(null)

  const load = useCallback(async (search: string) => {
    if (!canRead) return
    setLoading(true)
    setError('')
    try {
      const normalizedSearch = search.trim()
      const [productResult, supplierResult] = await Promise.all([
        request<{ products: Product[] }>(`/api/organizations/${organizationId}/products?q=${encodeURIComponent(normalizedSearch)}`),
        // 商品建档建议走独立接口，覆盖组织内全部合作中供应商，不占用供应商列表分页额度。
        request<{ suppliers: Supplier[] }>(`/api/organizations/${organizationId}/supplier-suggestions`),
      ])
      setProducts(productResult.products)
      setSuppliers(supplierResult.suppliers)
      if (!normalizedSearch) {
        const presence = { organizationId, value: productResult.products.length > 0 }
        setOrganizationHasProducts(presence)
      } else if (productResult.products.length > 0) {
        const presence = { organizationId, value: true }
        setOrganizationHasProducts(presence)
      } else {
        // 搜索无结果时额外读取未筛选列表，确认当前组织是否确实没有商品档案。
        const unfilteredResult = await request<{ products: Product[] }>(`/api/organizations/${organizationId}/products?q=`)
        const presence = { organizationId, value: unfilteredResult.products.length > 0 }
        setOrganizationHasProducts(presence)
      }
    } catch (loadError) {
      setError(messageFor(loadError))
    } finally {
      setLoading(false)
    }
  }, [canRead, organizationId])

  useEffect(() => {
    const timer = window.setTimeout(() => { void load(query) }, query ? 250 : 0)
    return () => window.clearTimeout(timer)
  }, [load, query])

  const filteredProducts = useMemo(() => products.filter((product) => {
    return completeness === 'all' || (completeness === 'complete' ? isProductComplete(product) : !isProductComplete(product))
  }), [completeness, products])
  const filteredSkuCount = filteredProducts.reduce((total, product) => total + product.sku_count, 0)
  const pageCount = Math.max(1, Math.ceil(filteredProducts.length / pageSize))
  const visibleProducts = filteredProducts.slice((page - 1) * pageSize, page * pageSize)
  const paginationItems = pageCount <= 5
    ? Array.from({ length: pageCount }, (_, index) => index + 1)
    : page <= 3
      ? [1, 2, 3, 4, 'end-ellipsis', pageCount] as const
      : page >= pageCount - 2
        ? [1, 'start-ellipsis', pageCount - 3, pageCount - 2, pageCount - 1, pageCount] as const
        : [1, 'start-ellipsis', page - 1, page, page + 1, 'end-ellipsis', pageCount] as const

  async function openDetail(product: Product) {
    const requestId = ++detailRequestId.current
    setDetailProduct(product)
    setDetail(null)
    setDetailError('')
    setDetailLoading(true)
    try {
      const result = await request<{ bundle: ProductBundle }>(`/api/organizations/${organizationId}/products/${product.id}`)
      if (requestId !== detailRequestId.current) return
      setDetail(result.bundle)
    } catch (loadError) {
      if (requestId !== detailRequestId.current) return
      setDetailError(messageFor(loadError))
    } finally {
      if (requestId === detailRequestId.current) setDetailLoading(false)
    }
  }

  async function saveProduct(form: ProductForm, productId: string | null, idempotencyKey: string, localImageFiles: Array<File | null>, initialMediaIds: Array<string | null>) {
    setError('')
    let productPersistenceCompleted = false
    // 基线取编辑弹窗初始化时的表单快照，确保用户没有触碰的字段不会进入 PATCH。
    const baselineForm = editing ? productFormFromBundle(editing, organizationId) : null
    // 新建必须提交完整字段；编辑时仅提交与初始快照不同的字段，让 PATCH 保持真正的部分更新语义。
    const nextPayload = productFormToPayload(form, productId, idempotencyKey)
    const baseline = baselineForm ? productFormToPayload(baselineForm, productId, idempotencyKey) : null
    const payload = baseline ? buildProductPatch(baseline, nextPayload, productId) : nextPayload
    try {
      // 先完成所有图片预处理，再持久化商品字段，防止图片无法达到体积目标时留下半完成商品。
      const uploadFiles: Array<File | null> = []
      for (const file of localImageFiles) uploadFiles.push(file ? await compressProductImage(file) : null)
      let savedProduct = productId ? editing?.product ?? null : null
      // 只有图片顺序或图片集合变化时没有商品字段差异；此时跳过空 PATCH，直接处理图片。
      if (!productId || Object.keys(payload).length > 0) {
        const result = await request<{ bundle: { product: Product } }>(
          productId
            ? `/api/organizations/${organizationId}/products/${productId}`
            : `/api/organizations/${organizationId}/products`,
          { method: productId ? 'PATCH' : 'POST', body: JSON.stringify(payload) },
        )
        savedProduct = result.bundle.product
      }
      if (!savedProduct) throw new Error('catalog_product_missing')
      productPersistenceCompleted = true
      const mediaIds = [...initialMediaIds]
      for (const [sortOrder, file] of uploadFiles.entries()) {
        if (!file) continue
        const body = new FormData()
        body.set('file', file)
        body.set('sortOrder', String(sortOrder))
        const uploaded = await request<{ media: { id: string } }>(
          `/api/organizations/${organizationId}/products/${savedProduct.id}/media`,
          { method: 'POST', body },
        )
        mediaIds[sortOrder] = uploaded.media.id
      }
      const retainedIds = mediaIds.filter((id): id is string => Boolean(id))
      const initialIds = initialMediaIds.filter((id): id is string => Boolean(id))
      const orderChanged = retainedIds.some((id, index) => initialMediaIds[index] !== id)
      if (productId && retainedIds.length === initialIds.length && !orderChanged) {
        // 编辑时图片集合与顺序都未变化，不发送排序接口。
      } else {
        await request(`/api/organizations/${organizationId}/products/${savedProduct.id}/media/order`, {
          method: 'PUT', body: JSON.stringify({ mediaIds: retainedIds }),
        })
      }
      // 图片上传/排序可能改变列表的 image_count，必须等待刷新后的列表再提示成功，避免沿用编辑前的资料状态。
      setWizardOpen(false)
      setEditing(null)
      setPage(1)
      await load(query)
      // 等弹层关闭且列表刷新后再显示成功确认，确保提示在主界面上可见。
      toastManager.add({
        title: productId ? '商品已保存' : '商品已创建',
        description: `商品 ${savedProduct.product_code}${localImageFiles.some(Boolean) ? ' · 图片已上传至对象存储。' : ''}`,
        type: 'success',
        timeout: 3600,
        priority: 'low',
      })
    } catch (saveError) {
      const errorMessage = saveError instanceof Error ? saveError.message : ''
      const diagnostic = /\|(oss_(?:put|get|delete)_failed):(\d{3}):([A-Za-z0-9._-]{1,80})$/.exec(errorMessage)
      const message = productPersistenceCompleted
        ? `商品信息已保存，但图片上传未完成。${diagnostic ? `OSS 返回 HTTP ${diagnostic[2]}（${diagnostic[3]}），请按此错误码核对 OSS 权限和配置。` : '请确认 OSS 配置并重试保存。'}`
        : messageFor(saveError)
      // 操作失败用全局 Toast 汇报；表单保持打开并保留字段内容，避免列表区新增回执推移表格。
      toastManager.add({ title: productPersistenceCompleted ? '图片上传未完成' : '商品保存失败', description: message, type: 'error', timeout: 3600, priority: 'high' })
      throw saveError
    }
  }

  function beginEdit(bundle: ProductBundle) {
    detailRequestId.current += 1
    setDetailProduct(null)
    setEditing(bundle)
    setDetail(null)
    setDetailLoading(false)
    setWizardOpen(true)
  }

  function closeDetail() {
    detailRequestId.current += 1
    setDetailProduct(null)
    setDetail(null)
    setDetailLoading(false)
    setDetailError('')
  }

  if (!canRead) {
    return <p role="status">当前账号没有 catalog.view 能力。</p>
  }

  return <div className="grid min-w-0 w-full gap-4 catalog-product-master">
    {error ? <div role="alert" className="product-load-error">{error} <Button variant="outline" size="compact" onClick={() => void load(query)}>重新读取</Button></div> : null}
    <div className="catalog-toolbar"><div className="catalog-search">
      <Field><FieldLabel htmlFor="product-search" className="sr-only">搜索商品</FieldLabel><Input id="product-search" type="search" placeholder="搜索商品编码、名称、条码或外部商品编码" value={query} onChange={(event) => { setQuery(event.target.value); setPage(1) }} size="compact" /></Field>
      <Field><FieldLabel htmlFor="product-completeness" className="sr-only">资料状态</FieldLabel><Select items={[{value: "all", label: "全部资料"}, {value: "complete", label: "资料完整"}, {value: "incomplete", label: "待补资料"}]} value={completeness} onValueChange={(value) => { setCompleteness(String(value ?? 'all')); setPage(1) }}><SelectTrigger id="product-completeness" size="compact"><SelectValue /></SelectTrigger><SelectPopup><SelectItem value="all">全部资料</SelectItem><SelectItem value="complete">资料完整</SelectItem><SelectItem value="incomplete">待补资料</SelectItem></SelectPopup></Select></Field>
    </div>{canEdit ? <div className="flex gap-2"><Button variant="outline" onClick={onImport} size="compact">表格导入</Button><Button onClick={() => { setEditing(null); setWizardOpen(true) }} size="compact">新建商品</Button></div> : null}</div>
    {loading ? <LoadingStatus>正在读取商品…</LoadingStatus> : <TableFrame
      data-testid="product-master-data-table-frame"
      className="catalog-product-table-frame"
      ref={tableFrameRef}
      columns={productTableColumns}
      footer={<div className="sticky-list-footer" data-short-list={visibleProducts.length <= 6 ? 'true' : undefined}>
        <StickyTableHorizontalProxy rootRef={tableFrameRef} label="商品主数据表格横向滚动" empty={!visibleProducts.length}/>
        <PaginationBar aria-label="商品列表分页" className="catalog-pagination" data-testid="catalog-pagination"
          pageSize={<span className="catalog-pagination-start"><span className="catalog-page-size"><span>每页</span><Select items={[10, 20, 50, 100].map((value) => ({ value: String(value), label: `${value} 条` }))} value={String(pageSize)} onValueChange={(value) => { if (value) { setPageSize(Number(value)); setPage(1) } }}><SelectTrigger size="compact" aria-label="每页条数"><SelectValue /></SelectTrigger><SelectPopup>{[10, 20, 50, 100].map((value) => <SelectItem key={value} value={String(value)}>{value} 条</SelectItem>)}</SelectPopup></Select></span><span className="catalog-pagination-summary"><span>共 </span><span className="font-semibold">{filteredProducts.length} 个商品 · {filteredSkuCount} 个 SKU</span></span></span>}
          range={<span className="catalog-pagination-range">第 {filteredProducts.length ? (page - 1) * pageSize + 1 : 0}–{Math.min(page * pageSize, filteredProducts.length)} 条，共 {filteredProducts.length} 条</span>}
          controls={<Pagination className="catalog-pagination-controls">
            <PaginationContent>
              <PaginationItem><PaginationPrevious href="#catalog" size="compact" aria-label="上一页" aria-disabled={page <= 1} tabIndex={page <= 1 ? -1 : undefined} className={`catalog-pagination-previous [&>span]:sr-only ${page <= 1 ? 'pointer-events-none opacity-50' : ''}`} onClick={(event) => { event.preventDefault(); setPage((current) => Math.max(1, current - 1)) }} /></PaginationItem>
              {paginationItems.map((item, index) => typeof item === 'number'
                ? <PaginationItem key={item}><PaginationLink href="#catalog" size="compact" isActive={item === page} aria-disabled={!filteredProducts.length ? 'true' : undefined} tabIndex={filteredProducts.length ? undefined : -1} className={!filteredProducts.length ? 'pointer-events-none opacity-50' : undefined} aria-label={`第 ${item} 页`} onClick={(event) => { event.preventDefault(); if (filteredProducts.length) setPage(item) }}>{item}</PaginationLink></PaginationItem>
                : <PaginationItem key={`${item}-${index}`}><PaginationEllipsis /></PaginationItem>)}
              <PaginationItem><PaginationNext href="#catalog" size="compact" aria-label="下一页" aria-disabled={page >= pageCount} tabIndex={page >= pageCount ? -1 : undefined} className={`catalog-pagination-next [&>span]:sr-only ${page >= pageCount ? 'pointer-events-none opacity-50' : ''}`} onClick={(event) => { event.preventDefault(); setPage((current) => Math.min(pageCount, current + 1)) }} /></PaginationItem>
            </PaginationContent>
          </Pagination>}
        />
      </div>}
    >
      <Table className="catalog-product-table" data-testid="product-master-data-table" containerless>
        <colgroup>
          <col className="product-column-name"/><col className="product-column-code"/><col className="product-column-sku"/>
          <col className="product-column-spec"/><col className="product-column-supplier"/><col className="product-column-price"/>
          <col className="product-column-channel"/><col className="product-column-status"/><col className="product-column-operation"/>
        </colgroup>
        <TableHeader><TableRow><TableHead>商品名称</TableHead><TableHead>商品编码</TableHead><TableHead>SKU / 变体</TableHead><TableHead>商品规格</TableHead><TableHead>供应商</TableHead><TableHead>供应商参考价</TableHead><TableHead>渠道映射</TableHead><TableHead>资料状态</TableHead><TableHead>操作信息</TableHead></TableRow></TableHeader>
        <TableBody className="z-0">
          {visibleProducts.map((product) => <TableRow key={product.id} className="cursor-pointer product-master-row" tabIndex={0} aria-label={`查看商品 ${product.name} 详情`} onClick={() => void openDetail(product)} onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); void openDetail(product) } }}>
            <TableCell><div className="product-master-name-cell">{product.primary_image ? <img className="product-master-image" src={product.primary_image} alt="" /> : <span className="product-master-image product-master-image-empty" aria-hidden="true" />}<span className="product-master-copy"><Button variant="link" className="h-auto p-0 whitespace-normal text-left" onClick={(event) => { event.stopPropagation(); void openDetail(product) }}>{product.name}</Button><small>{product.category_id || '未分类'} · {product.image_count} 张图片</small></span></div></TableCell>
            <TableCell><span className="prototype-table-number font-mono text-xs text-muted-foreground">{product.product_code}</span></TableCell>
            <ProductVariantCell product={product} />
            <TableCell><div className="product-master-specification">{product.length_mm && product.width_mm && product.height_mm ? `${Number(product.length_mm)} × ${Number(product.width_mm)} × ${Number(product.height_mm)} mm` : '尺寸待补充'}<span className="text-muted-foreground">净重 {product.net_weight_g ? `${Number(product.net_weight_g)} g` : '待补充'}</span></div></TableCell>
            <TableCell><span className="product-master-supplier-count">{product.supplier_count} 家</span></TableCell>
            <TableCell><span className="product-master-price">{formatAmount(product.price_min) ? <><span>¥</span><strong>{formatAmount(product.price_min)}{product.price_max !== product.price_min && formatAmount(product.price_max) ? `–${formatAmount(product.price_max)}` : ''}</strong><span>/ 件</span></> : <span className="text-muted-foreground">暂无报价</span>}</span></TableCell>
            <TableCell><span className="product-channel-enum">{product.channel_mapping || '未映射'}</span></TableCell>
            <TableCell><span className="product-master-status"><Badge variant={isProductComplete(product) ? 'success' : 'warning'}>{isProductComplete(product) ? '资料完整' : '待补资料'}</Badge></span></TableCell>
            <TableCell><div className="product-master-operation"><span>{formatOperationTime(product)}</span><span className="text-muted-foreground">最后操作人：{formatLastActor(product)}</span></div></TableCell>
          </TableRow>)}
          {!visibleProducts.length && <TableRow data-testid="product-master-empty-row"><TableCell colSpan={9} className="product-master-empty-cell"><div className="product-master-empty-copy">
            {organizationHasProducts?.organizationId === organizationId && organizationHasProducts.value
              ? <><strong>没有符合条件的商品</strong><span>调整搜索内容或筛选条件后重试。</span><Button variant="outline" size="compact" onClick={() => { setQuery(''); setCompleteness('all'); setPage(1) }}>清除筛选</Button></>
              : <><strong>暂无商品档案</strong><span>创建商品或导入表格后，档案与 SKU 会显示在此处。</span>{canEdit ? <span className="product-master-empty-actions"><Button size="compact" onClick={() => { setEditing(null); setWizardOpen(true) }}>新建商品</Button><Button variant="outline" size="compact" onClick={onImport}>表格导入</Button></span> : null}</>}
          </div></TableCell></TableRow>}
        </TableBody>
      </Table>
    </TableFrame>}
    <ProductWizard key={`${organizationId}-${editing?.product.id ?? 'new'}-${wizardOpen ? 'open' : 'closed'}`} organizationId={organizationId} suppliers={suppliers} open={wizardOpen} editing={editing} onOpenChange={setWizardOpen} onSave={saveProduct} />
    <ProductDetail organizationId={organizationId} product={detailProduct} bundle={detail} loading={detailLoading} error={detailError} canEdit={canEdit} onClose={closeDetail} onEdit={beginEdit} />
  </div>
}

function ProductWizard({ organizationId, suppliers, open, editing, onOpenChange, onSave }: {
  organizationId: string
  suppliers: Supplier[]
  open: boolean
  editing: ProductBundle | null
  onOpenChange: (open: boolean) => void
  onSave: (form: ProductForm, productId: string | null, idempotencyKey: string, localImageFiles: Array<File | null>, mediaIds: Array<string | null>) => Promise<void>
}) {
  const [step, setStep] = useState('info')
  const [form, setForm] = useState<ProductForm>(() => editing ? productFormFromBundle(editing, organizationId) : emptyForm())
  const [localImagePreviews, setLocalImagePreviews] = useState<Array<string | null>>(() => Array(7).fill(null))
  const [selectedImageFiles, setSelectedImageFiles] = useState<Array<File | null>>(() => Array(7).fill(null))
  const [mediaIds, setMediaIds] = useState<Array<string | null>>(() => {
    const media = editing ? [...editing.media].sort((left, right) => left.sort_order - right.sort_order) : []
    return Array.from({ length: 7 }, (_, index) => media[index]?.id ?? null)
  })
  const [draggedImageIndex, setDraggedImageIndex] = useState<number | null>(null)
  // 拖拽进入下方投放区时给出持续动画反馈，离开或完成投放后立即恢复。
  const [isImageDropTarget, setImageDropTarget] = useState(false)
  const imageInputs = useRef<Array<HTMLInputElement | null>>([])
  const localImagePreviewUrls = useRef(new Set<string>())
  const [productCode, setProductCode] = useState('')
  // 新建商品进入弹窗时请求一次编码预览；失败时保留明确错误，不伪装成保存时才生成。
  const [productCodeLoading, setProductCodeLoading] = useState(false)
  const [productCodePreviewError, setProductCodePreviewError] = useState('')
  const [saving, setSaving] = useState(false)
  const [idempotencyKey, setIdempotencyKey] = useState(() => createClientId())
  const stepIds = ['info', 'sku', 'supplier', 'review'] as const
  const stepLabels: Record<(typeof stepIds)[number], string> = { info: '商品信息', sku: 'SKU 与包装', supplier: '供应商', review: '检查并保存' }
  const activeIndex = stepIds.indexOf(step as (typeof stepIds)[number])
  const storageKey = `sellyond.product-draft.${organizationId}`
  const visibleImageSources = Array.from({ length: 7 }, (_, index) => localImagePreviews[index] || form.mediaUrls[index] || '')

  // 临时预览 URL 在向导卸载时释放；原始 File 对象仅在保存图片时传给服务端。
  useEffect(() => () => { localImagePreviewUrls.current.forEach((preview) => URL.revokeObjectURL(preview)); localImagePreviewUrls.current.clear() }, [])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    if (editing) {
      return () => { cancelled = true }
    }
    setProductCode('')
    setProductCodePreviewError('')
    setProductCodeLoading(true)
    setStep('info')
    setIdempotencyKey(createClientId())
    const savedDraft = window.localStorage.getItem(storageKey)
    if (savedDraft) {
      try {
        const saved = JSON.parse(savedDraft) as Partial<ProductForm>
        setForm({ ...emptyForm(), ...saved, offers: normalizeOfferDrafts(saved.offers) })
      } catch { setForm(emptyForm()) }
    } else setForm(emptyForm())
    void request<{ productCode: string }>(`/api/organizations/${organizationId}/products/code-preview`)
      .then((result) => {
        if (cancelled) return
        setProductCode(result.productCode)
        setProductCodePreviewError('')
        setProductCodeLoading(false)
      })
      .catch(() => {
        if (cancelled) return
        setProductCode('')
        setProductCodePreviewError('编码预览失败，请关闭并重新打开新建商品层重试。')
        setProductCodeLoading(false)
      })
    return () => {
      cancelled = true
      setProductCodeLoading(false)
    }
  }, [editing, open, organizationId, storageKey])

  useEffect(() => {
    if (!open || editing) return
    try { window.localStorage.setItem(storageKey, JSON.stringify(form)) } catch { /* 浏览器存储满时仍允许手工完成当前表单。 */ }
  }, [editing, form, open, storageKey])

  function validate(current: string) {
    if (current === 'info' && !form.name.trim()) return '请填写商品中文名称。'
    if (current === 'info' && !editing && !productCode) {
      return productCodeLoading ? '商品编码正在生成，请稍候。' : '商品编码预览不可用，请关闭并重新打开新建商品层重试。'
    }
    if (current === 'sku') {
      const completenessMessage = validateSkuCompleteness(form)
      if (completenessMessage) return completenessMessage
      if (form.attributes.length) {
        const combinations = form.attributes.reduce<string[][]>((previous, attribute) => previous.flatMap((values) => attribute.values.map((value) => [...values, value])), [[]])
        const signature = (values: string[]) => JSON.stringify(Object.fromEntries(form.attributes.map((attribute, index) => [attribute.name.trim(), values[index]])))
        const expected = combinations.map(signature).sort()
        const actual = form.skus.map((sku) => JSON.stringify(sku.variantAttributes)).sort()
        if (expected.length !== actual.length || expected.some((item, index) => item !== actual[index])) return '规格值有变更，请重新生成 SKU 组合。'
      }
    }
    if (current === 'supplier') {
      for (const offer of form.offers) {
        if (!offer.skuOffers.length) continue
        if (!offer.supplierName.trim()) return '请为每条 SKU 报价选择或填写供应商。'
        for (const skuOffer of offer.skuOffers) {
          if (!skuOffer.unitPrice || Number(skuOffer.unitPrice) <= 0 || skuOffer.freight === '' || Number(skuOffer.freight) < 0 || !skuOffer.taxIncluded || (skuOffer.taxIncluded === 'no' && (skuOffer.taxRatePercent === '' || Number(skuOffer.taxRatePercent) < 0)) || skuOffer.deliveryDays === '' || !Number.isInteger(Number(skuOffer.deliveryDays)) || Number(skuOffer.deliveryDays) < 0) return '请补全每条报价的正数单价、运费、含税状态、交期与必要税点。'
        }
      }
    }
    if (current === 'review') return validate('info') || validate('sku') || validate('supplier')
    return ''
  }

  // 步骤圆点按当前步骤数据校验状态呈现，不以用户已点到后续步骤作为完成依据。
  function isStepComplete(id: (typeof stepIds)[number]) {
    // 原型只把已经离开的有效步骤画成实心；当前步骤即使已有部分内容也保持空心。
    // 供应商步骤允许跳过，但没有实际报价时不显示为“已填写”。
    if (id === 'review' || stepIds.indexOf(id) >= activeIndex) return false
    if (id === 'supplier') return form.offers.some((offer) => offer.skuOffers.length > 0) && !validate(id)
    return !validate(id)
  }

  // 校验反馈使用原型的页面顶部提示，不把错误固定在向导滚动内容中。
  function showValidationError(message: string) {
    if (message) toastManager.add({ title: '请检查填写内容', description: message, type: 'error', timeout: 3600, priority: 'high' })
  }

  function moveTo(next: string) {
    const message = validate(step)
    showValidationError(message)
    if (message) return
    // 首次进入 SKU 步骤时把净尺寸作为包装尺寸初值；之后两组数据分别编辑和保存。
    if (step === 'info' && next === 'sku' && !editing) {
      setForm((current) => ({
        ...current,
        skus: current.skus.map((sku) => ({
          ...sku,
          packaging: {
            ...sku.packaging,
            lengthMm: sku.packaging.lengthMm || current.lengthMm,
            widthMm: sku.packaging.widthMm || current.widthMm,
            heightMm: sku.packaging.heightMm || current.heightMm,
          },
        })),
      }))
    }
    setStep(next)
  }

  function updateForm(patch: Partial<ProductForm>) { setForm((current) => ({ ...current, ...patch })) }

  function selectImage(index: number, file?: File) {
    if (!file) return
    if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.type.toLowerCase())) { showValidationError('请选择 JPEG、PNG、WebP 或 GIF 图片。'); return }
    if (file.size > 10 * 1024 * 1024) { showValidationError('单张图片不能超过 10 MB。'); return }
    const previewUrl = URL.createObjectURL(file)
    localImagePreviewUrls.current.add(previewUrl)
    const previousPreview = localImagePreviews[index]
    if (previousPreview) { URL.revokeObjectURL(previousPreview); localImagePreviewUrls.current.delete(previousPreview) }
    setLocalImagePreviews((current) => {
      return current.map((item, currentIndex) => currentIndex === index ? previewUrl : item)
    })
    setSelectedImageFiles((current) => current.map((item, currentIndex) => currentIndex === index ? file : item))
    setMediaIds((current) => current.map((id, currentIndex) => currentIndex === index ? null : id))
    updateForm({ mediaUrls: Array.from({ length: 7 }, (_, current) => current === index ? '' : form.mediaUrls[current] ?? '') })
  }

  function removeImage(index: number) {
    const preview = localImagePreviews[index]
    if (preview) { URL.revokeObjectURL(preview); localImagePreviewUrls.current.delete(preview) }
    setLocalImagePreviews((current) => current.map((item, currentIndex) => currentIndex === index ? null : item))
    setSelectedImageFiles((current) => current.map((file, currentIndex) => currentIndex === index ? null : file))
    setMediaIds((current) => current.map((id, currentIndex) => currentIndex === index ? null : id))
    updateForm({ mediaUrls: form.mediaUrls.map((item, currentIndex) => currentIndex === index ? '' : item) })
  }

  function moveImage(sourceIndex: number, targetIndex: number) {
    if (sourceIndex === targetIndex) return
    const sources = [...visibleImageSources]
    const [movedSource] = sources.splice(sourceIndex, 1)
    sources.splice(targetIndex, 0, movedSource ?? '')
    const previews = [...localImagePreviews]
    const [movedPreview] = previews.splice(sourceIndex, 1)
    previews.splice(targetIndex, 0, movedPreview ?? null)
    const files = [...selectedImageFiles]
    const [movedFile] = files.splice(sourceIndex, 1)
    files.splice(targetIndex, 0, movedFile ?? null)
    const nextMediaIds = [...mediaIds]
    const [movedMediaId] = nextMediaIds.splice(sourceIndex, 1)
    nextMediaIds.splice(targetIndex, 0, movedMediaId ?? null)
    setLocalImagePreviews(previews)
    setSelectedImageFiles(files)
    setMediaIds(nextMediaIds)
    updateForm({ mediaUrls: sources.map((source, index) => previews[index] ? '' : source) })
  }

  function acceptDroppedFiles(files: FileList | null) {
    if (!files?.length) return
    const occupied = [...visibleImageSources]
    let nextIndex = occupied.findIndex((source) => !source)
    for (const file of Array.from(files)) {
      if (nextIndex < 0) { showValidationError('最多可添加 1 张主图和 6 张详情图。'); break }
      selectImage(nextIndex, file)
      occupied[nextIndex] = 'selected'
      nextIndex = occupied.findIndex((source) => !source)
    }
  }

  function addValue(index: number) {
    const attribute = form.attributes[index]
    const nextValue = attribute?.draft.trim()
    if (!attribute || !nextValue || attribute.values.includes(nextValue)) return
    updateForm({ attributes: form.attributes.map((item, current) => current === index ? { ...item, values: [...item.values, nextValue], draft: '' } : item) })
  }

  function generateSkus() {
    // 生成动作只要求规格完整，签名比对留给进入下一步的 validate('sku')。
    const invalid = validateSkuCompleteness(form)
    if (invalid) { showValidationError(invalid); return }
    const combinations = form.attributes.length
      ? form.attributes.reduce<string[][]>((previous, attribute) => previous.flatMap((values) => attribute.values.map((value) => [...values, value])), [[]])
      : [[]]
    if (combinations.length > 50) { showValidationError('SKU 组合超过 50 个，请减少属性值后再生成。'); return }
    const previous = new Map(form.skus.map((sku) => [JSON.stringify(sku.variantAttributes), sku]))
    const skus = combinations.map((values) => {
      const attributes = Object.fromEntries(form.attributes.map((attribute, index) => [attribute.name.trim(), values[index]]).filter(([, value]) => value))
      const existing = previous.get(JSON.stringify(attributes))
      return existing ?? { ...createDefaultSku(), variantAttributes: attributes, packaging: { ...createDefaultSku().packaging, lengthMm: form.lengthMm, widthMm: form.widthMm, heightMm: form.heightMm } }
    })
    updateForm({ skus })
  }

  async function saveCurrent() {
    const message = validate('review')
    showValidationError(message)
    if (message) { setStep(message.includes('报价') ? 'supplier' : message.includes('SKU') || message.includes('规格') ? 'sku' : 'info'); return }
    setSaving(true)
    try {
      await onSave(form, editing?.product.id ?? null, idempotencyKey, selectedImageFiles, mediaIds)
      window.localStorage.removeItem(storageKey)
    } catch {
      // 父层负责显示稳定错误文案，保留草稿和幂等键以便用户安全重试。
    } finally { setSaving(false) }
  }

  function requestClose(nextOpen: boolean) {
    if (!nextOpen && !editing && (form.name || form.offers.some((offer) => offer.supplierName || offer.skuOffers.length))) {
      if (!window.confirm('当前表单有未保存内容，确定离开吗？')) return
    }
    onOpenChange(nextOpen)
  }

  function updateOfferGroup(index: number, changes: Partial<OfferDraft>) {
    updateForm({ offers: form.offers.map((offer, current) => current === index ? { ...offer, ...changes } : offer) })
  }

  function updateSkuOffer(groupIndex: number, skuIndex: string, changes: Partial<SkuOfferDraft>) {
    updateForm({ offers: form.offers.map((offer, current) => current === groupIndex ? { ...offer, skuOffers: offer.skuOffers.map((item) => item.skuIndex === skuIndex ? { ...item, ...changes } : item) } : offer) })
  }

  function setOfferSkus(groupIndex: number, skuIndexes: string[]) {
    updateForm({ offers: form.offers.map((offer, current) => current === groupIndex ? {
      ...offer,
      skuOffers: skuIndexes.map((skuIndex) => offer.skuOffers.find((item) => item.skuIndex === skuIndex) ?? emptySkuOffer(skuIndex)),
    } : offer) })
  }

  const stepTabs = <Tabs value={step} onValueChange={(value) => { const index = stepIds.indexOf(value as (typeof stepIds)[number]); if (index >= 0) { if (index < activeIndex) setStep(stepIds[index]); else moveTo(stepIds[index]) } }}><TabsList variant="underline" className="prototype-wizard-tabs-list w-full justify-between overflow-x-auto" aria-label="商品创建步骤" size="compact">{stepIds.map((id, index) => <TabsTab key={id} value={id} size="compact"><Badge variant={isStepComplete(id) ? 'default' : 'outline'}>{index + 1}</Badge>{stepLabels[id]}</TabsTab>)}</TabsList></Tabs>

  return <Dialog open={open} onOpenChange={() => {}}>
    <DialogPopup className="prototype-product-dialog max-w-none [&_input::placeholder]:text-muted-foreground [&_textarea::placeholder]:text-muted-foreground" showCloseButton={false}>
      <Button type="button" variant="ghost" size="icon" className="absolute end-2 top-2" aria-label="关闭" onClick={() => requestClose(false)}><IconGlyph name="close" /></Button>
      <DialogHeader className="prototype-product-dialog-header"><DialogTitle className="text-2xl leading-8 font-semibold">{editing ? '编辑商品' : '新建商品'}</DialogTitle><DialogDescription>{editing ? '修改商品基础信息、规格与供应商报价。' : '先维护商品与 SKU，再添加一个或多个供应商报价；草稿保存在当前浏览器。'}</DialogDescription></DialogHeader>
      <DialogPanel className="prototype-dialog-panel">
        {stepTabs}
        {step === 'info' ? <div className="product-info-grid prototype-product-info-grid">
          <div className="prototype-product-code-field"><FormField id="product-code" label="商品编码" description={productCodePreviewError || undefined}><Input id="product-code" value={editing?.product.product_code ?? productCode} placeholder={productCodeLoading ? '正在生成预览…' : productCodePreviewError ? '编码预览失败' : editing ? undefined : '正在准备编码预览'} readOnly size="compact" /></FormField></div>
          <div className="prototype-product-category-field"><FormField id="product-category" label="类目（选填）"><Input id="product-category" maxLength={120} placeholder="选择或输入类目" value={form.categoryId} onChange={(event) => updateForm({ categoryId: event.target.value })} size="compact" /></FormField></div>
          <div className="prototype-product-brand-field"><FormField id="product-brand" label="品牌（选填）"><Input id="product-brand" maxLength={120} placeholder="输入品牌" value={form.brand} onChange={(event) => updateForm({ brand: event.target.value })} size="compact" /></FormField></div>
          <div className="prototype-product-name-field"><FormField id="product-name" label="商品名称"><Input id="product-name" autoFocus maxLength={200} required placeholder="请输入商品名称" value={form.name} onChange={(event) => updateForm({ name: event.target.value })} size="compact" /></FormField></div>
          <section className="prototype-product-images-field" aria-label="商品图片">
            <div className="prototype-product-images-heading"><h3 className="prototype-product-specs-heading text-base font-semibold">商品图片</h3><span className="text-xs text-muted-foreground">主图 {visibleImageSources[0] ? 1 : 0}/1 · 详情图 {visibleImageSources.slice(1).filter(Boolean).length}/6</span></div>
            <div className="prototype-product-images-layout">
              <div className="prototype-main-image-preview">
                <input ref={(element) => { imageInputs.current[0] = element }} className="sr-only" type="file" accept="image/jpeg,image/png,image/webp,image/gif" aria-label="选择商品主图" onChange={(event) => { selectImage(0, event.target.files?.[0]); event.target.value = '' }} />
                <Button type="button" variant="outline" draggable={Boolean(visibleImageSources[0])} className="prototype-image-drop-slot prototype-main-image-slot" aria-label="选择或拖入商品主图" onClick={() => imageInputs.current[0]?.click()} onDragStart={() => setDraggedImageIndex(0)} onDragEnd={() => setDraggedImageIndex(null)} onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); if (draggedImageIndex !== null) moveImage(draggedImageIndex, 0); else selectImage(0, event.dataTransfer.files[0]); setDraggedImageIndex(null) }}>
                  {visibleImageSources[0] ? <img src={visibleImageSources[0]} alt="商品主图预览" /> : <span><span aria-hidden="true">+</span>上传主图</span>}
                </Button>
                {visibleImageSources[0] ? <Button type="button" variant="ghost" size="icon-xs" className="prototype-image-remove" aria-label="移除商品主图" onClick={() => removeImage(0)}><IconGlyph name="trash" /></Button> : null}
              </div>
              <div className="prototype-product-image-collection">
                <div className="prototype-detail-image-grid">{Array.from({ length: 6 }, (_, offset) => offset + 1).map((index) => <div key={index} className="prototype-detail-image-slot" draggable={Boolean(visibleImageSources[index])} onDragStart={() => setDraggedImageIndex(index)} onDragEnd={() => setDraggedImageIndex(null)} onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); if (draggedImageIndex !== null) moveImage(draggedImageIndex, index); else selectImage(index, event.dataTransfer.files[0]); setDraggedImageIndex(null) }}>
                  <input ref={(element) => { imageInputs.current[index] = element }} className="sr-only" type="file" accept="image/jpeg,image/png,image/webp,image/gif" aria-label={`选择详情图 ${index}`} onChange={(event) => { selectImage(index, event.target.files?.[0]); event.target.value = '' }} />
                  <Button type="button" variant="outline" className="prototype-image-drop-slot" aria-label={visibleImageSources[index] ? `更换详情图 ${index}` : `添加详情图 ${index}`} onClick={() => imageInputs.current[index]?.click()}>
                    {visibleImageSources[index] ? <img src={visibleImageSources[index]} alt={`详情图 ${index}`} /> : <span>+</span>}
                  </Button>
                  {visibleImageSources[index] ? <Button type="button" variant="ghost" size="icon-xs" className="prototype-image-remove" aria-label={`移除详情图 ${index}`} onClick={() => removeImage(index)}><IconGlyph name="trash" /></Button> : null}
                </div>)}</div>
                <div className={`prototype-image-drop-zone${isImageDropTarget ? ' is-dragging' : ''}`} data-testid="product-image-drop-zone" onDragEnter={() => setImageDropTarget(true)} onDragOver={(event) => { event.preventDefault(); setImageDropTarget(true) }} onDragLeave={(event) => { if (event.currentTarget.contains(event.relatedTarget as Node | null)) return; setImageDropTarget(false) }} onDrop={(event) => { event.preventDefault(); setImageDropTarget(false); acceptDroppedFiles(event.dataTransfer?.files ?? null) }}>
                  <span className="text-pretty text-xs text-muted-foreground">将图片拖到此处，图片按顺序填入主图和详情图（最多 7 张）</span>
                  <Button type="button" variant="outline" disabled={visibleImageSources.every(Boolean)} onClick={() => imageInputs.current[visibleImageSources.findIndex((source) => !source)]?.click()} size="compact">选择照片</Button>
                <span className="text-xs text-muted-foreground">图片将在保存商品时上传</span>
                </div>
              </div>
            </div>
          </section>
          <div className="prototype-product-specs-field"><h3 className="prototype-product-specs-heading text-base font-semibold">产品尺寸与净重</h3><div className="product-dimensions prototype-product-specs-grid">
          <FormField id="product-length" label="长"><MeasureInput id="product-length" unit="mm" value={form.lengthMm} onChange={(lengthMm) => updateForm({ lengthMm })} /></FormField>
          <FormField id="product-width" label="宽"><MeasureInput id="product-width" unit="mm" value={form.widthMm} onChange={(widthMm) => updateForm({ widthMm })} /></FormField>
          <FormField id="product-height" label="高"><MeasureInput id="product-height" unit="mm" value={form.heightMm} onChange={(heightMm) => updateForm({ heightMm })} /></FormField>
          <FormField id="product-weight" label="净重"><MeasureInput id="product-weight" unit="g" value={form.netWeightG} onChange={(netWeightG) => updateForm({ netWeightG })} /></FormField>
          <p className="prototype-product-specs-hint text-xs text-muted-foreground">填写净产品规格，不含包装；SKU 包装尺寸会默认带入以上尺寸，可按组合调整。</p>
          </div></div>
          <div className="prototype-product-description-field"><FormField id="product-description" label="商品描述"><Textarea id="product-description" rows={4} maxLength={2000} placeholder="补充商品用途、材质、特点等信息" value={form.description} onChange={(event) => updateForm({ description: event.target.value })} /></FormField></div>
        </div> : null}
        {step === 'sku' ? <div className="grid gap-4 py-4">
          <section className="grid gap-3"><div className="flex items-center justify-between gap-2"><h3 className="text-base font-semibold">商品规格<span className="product-spec-heading-note text-xs text-muted-foreground font-normal" aria-hidden="true">（最多两种）</span></h3><Button type="button" variant="outline" disabled={form.attributes.length >= 2} onClick={() => updateForm({ attributes: [...form.attributes, { name: '', values: [], draft: '' }] })} size="compact">添加规格</Button></div>
          {form.attributes.map((attribute, index) => {
            const attributeOptions: string[] = [...PRODUCT_ATTRIBUTE_OPTIONS]
            if (attribute.name && !PRODUCT_ATTRIBUTE_OPTIONS.includes(attribute.name as typeof PRODUCT_ATTRIBUTE_OPTIONS[number])) attributeOptions.push(attribute.name)
            return <Card key={`attribute-${index}`}><CardPanel className="product-spec-row grid gap-3">
              <div className="product-spec-name-field">
                <Button type="button" variant="ghost" size="icon-xs" className="product-spec-remove" aria-label={`移除规格 ${attribute.name || index + 1}`} onClick={() => updateForm({ attributes: form.attributes.filter((_, current) => current !== index) })}><IconGlyph name="trash" /></Button>
                <FormField id={`variant-name-${index}`} label="规格名称">
                  <Select value={attribute.name || null} onValueChange={(value) => updateForm({ attributes: form.attributes.map((item, current) => current === index ? { ...item, name: String(value ?? '') } : item) })}>
                    <SelectTrigger id={`variant-name-${index}`} size="compact"><SelectValue placeholder="选择规格名称" /></SelectTrigger>
                    <SelectPopup>{attributeOptions.map((option) => <SelectItem key={option} value={option} disabled={form.attributes.some((item, current) => current !== index && item.name === option)}>{option}</SelectItem>)}</SelectPopup>
                  </Select>
                </FormField>
              </div>
              <FormField id={`variant-values-${index}`} label="规格值"><div className="product-spec-value-layout"><div className="product-spec-value-controls"><Input id={`variant-values-${index}`} value={attribute.draft} placeholder="输入后按回车添加" onChange={(event) => updateForm({ attributes: form.attributes.map((item, current) => current === index ? { ...item, draft: event.target.value } : item) })} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addValue(index) } }} size="compact" /><Button type="button" variant="outline" onClick={() => addValue(index)} size="compact">添加</Button>{attribute.values.length ? <span className="product-spec-value-separator" aria-hidden="true" /> : null}<div className="product-spec-value-tags">{attribute.values.map((value) => <Badge key={value} className="product-value-chip" variant="secondary"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 5.5a2 2 0 0 1 2-2h5.35l5.1 5.1a2 2 0 0 1 0 2.82l-3.18 3.18a2 2 0 0 1-2.82 0l-5.85-5.85a2 2 0 0 1-.6-1.42z" /><circle cx="7.15" cy="7.15" r=".9" /></svg><span>{value}</span><Button type="button" size="icon-xs" variant="ghost" aria-label={`移除属性值 ${value}`} onClick={() => updateForm({ attributes: form.attributes.map((item, current) => current === index ? { ...item, values: item.values.filter((entry) => entry !== value) } : item) })}>×</Button></Badge>)}</div></div></div></FormField>
            </CardPanel></Card>
          })}
            <Button type="button" variant="outline" onClick={generateSkus} size="compact">生成 SKU 组合</Button>
          </section>
          <Table className="product-packaging-table"><TableHeader><TableRow><TableHead className="text-foreground">变体组合</TableHead><TableHead className="text-foreground">包装信息</TableHead></TableRow></TableHeader><TableBody>
            {form.skus.map((sku, index) => <TableRow key={sku.id ?? JSON.stringify(sku.variantAttributes)}>
              <TableCell>{formatVariantLabel(sku.variantAttributes)}</TableCell>
              <TableCell><div className="product-sku-packaging-grid">{(['lengthMm', 'widthMm', 'heightMm', 'grossWeightG'] as const).map((field) => <label key={field} className="product-sku-packaging-field"><span>{({ lengthMm: '长', widthMm: '宽', heightMm: '高', grossWeightG: '毛重' } as const)[field]}</span><MeasureInput id={'sku-' + field + '-' + index} unit={field === 'grossWeightG' ? 'g' : 'mm'} aria-label={`${({ lengthMm: '包装长', widthMm: '包装宽', heightMm: '包装高', grossWeightG: '毛重' } as const)[field]} ${index + 1}`} value={sku.packaging[field]} onChange={(value) => updateForm({ skus: form.skus.map((item, current) => current === index ? { ...item, packaging: { ...item.packaging, [field]: value } } : item) })} /></label>)}</div></TableCell>
            </TableRow>)}
          </TableBody></Table>
        </div> : null}
        {step === 'supplier' ? <div className="grid gap-4 py-4"><div className="flex items-start justify-between gap-3"><div><h3 className="text-base font-semibold">供应商供货信息</h3><p className="text-muted-foreground text-xs">可以跳过，或添加多个供应商；选择 SKU 后会为每个 SKU 生成独立报价行。</p></div><Button type="button" variant="outline" onClick={() => updateForm({ offers: [...form.offers, emptyOffer()] })} size="compact">添加供应商</Button></div>
          {form.offers.map((offer, index) => {
            // 只在供应商名称或编码真实匹配时展示候选项，避免无匹配时下拉列表推荐无关供应商。
            const supplierQuery = offer.supplierName.trim().toLocaleLowerCase()
            const matchingSuppliers = suppliers.filter((supplier) => !supplierQuery || supplier.name.toLocaleLowerCase().includes(supplierQuery) || supplier.supplier_code.toLocaleLowerCase().includes(supplierQuery))
            return <Card key={offer.id}><CardPanel className="product-offer-group grid gap-4">
            {/* 将供应商移除入口放在 SKU 选择器右侧，省去单独标题行并保留清晰的删除标识。 */}
            <div className="product-offer-assignment-grid"><div className="product-offer-supplier-field"><FormField id={`offer-supplier-${index}`} label="供应商"><div className="product-offer-supplier-picker"><Autocomplete items={matchingSuppliers.map((supplier) => supplier.name)} value={offer.supplierName} onValueChange={(value) => updateOfferGroup(index, { supplierName: String(value ?? '') })}><AutocompleteInput id={`offer-supplier-${index}`} placeholder="搜索或输入新供应商名称" size="compact" /><AutocompletePopup><AutocompleteEmpty>没有匹配档案；保存时会按此名称创建供应商。</AutocompleteEmpty>{matchingSuppliers.length ? <AutocompleteList>{matchingSuppliers.map((supplier) => <AutocompleteItem key={supplier.id} value={supplier.name}>{supplier.name} · {supplier.supplier_code}</AutocompleteItem>)}</AutocompleteList> : null}</AutocompletePopup></Autocomplete></div></FormField></div>
              <div className="product-offer-sku-field"><FormField id={`offer-sku-${index}`} label="供货SKU"><Select multiple value={offer.skuOffers.map((item) => item.skuIndex)} onValueChange={(value) => setOfferSkus(index, Array.isArray(value) ? value.map(String) : [])}><SelectTrigger id={`offer-sku-${index}`} size="compact"><SelectValue placeholder="选择一个或多个 SKU">{(value) => Array.isArray(value) && value.length ? value.map((skuIndex) => formatVariantLabel(form.skus[Number(skuIndex)]?.variantAttributes ?? {})).join('、') : '选择一个或多个 SKU'}</SelectValue></SelectTrigger><SelectPopup>{form.skus.map((sku, skuIndex) => <SelectItem key={sku.id ?? skuIndex} value={String(skuIndex)}>{formatVariantLabel(sku.variantAttributes)}</SelectItem>)}</SelectPopup></Select></FormField></div>
              <Button type="button" variant="ghost" size="icon-xs" className="product-offer-remove text-destructive" aria-label={`移除供应商 ${index + 1}`} title="移除供应商" onClick={() => updateForm({ offers: form.offers.filter((_, current) => current !== index) })}><IconGlyph name="trash" /></Button>
            </div>
            {offer.skuOffers.map((skuOffer) => {
              const variantLabel = formatVariantLabel(form.skus[Number(skuOffer.skuIndex)]?.variantAttributes ?? {})
              const update = (changes: Partial<SkuOfferDraft>) => updateSkuOffer(index, skuOffer.skuIndex, changes)
              // 变体标签沿用规格值的 COSS 次级 Badge 样式，并将移除当前 SKU 的操作放在标签内。
              return <Card key={`${offer.id}-${skuOffer.skuIndex}`}><CardPanel className="product-offer-sku-row grid gap-3"><div className="flex items-center justify-between gap-3"><Badge className="product-value-chip" variant="secondary"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 5.5a2 2 0 0 1 2-2h5.35l5.1 5.1a2 2 0 0 1 0 2.82l-3.18 3.18a2 2 0 0 1-2.82 0l-5.85-5.85a2 2 0 0 1-.6-1.42z" /><circle cx="7.15" cy="7.15" r=".9" /></svg><span>{variantLabel}</span><Button type="button" size="icon-xs" variant="ghost" aria-label={`移除此 SKU ${variantLabel}`} onClick={() => setOfferSkus(index, offer.skuOffers.filter((item) => item.skuIndex !== skuOffer.skuIndex).map((item) => item.skuIndex))}>×</Button></Badge></div>
                <div className="product-offer-fields">
                  <div className="product-offer-url"><FormField id={`offer-url-${index}-${skuOffer.skuIndex}`} label="商品链接"><Input id={`offer-url-${index}-${skuOffer.skuIndex}`} type="url" value={skuOffer.supplierUrl} onChange={(event) => update({ supplierUrl: event.target.value })} size="compact" /></FormField></div>
                  <div className="product-offer-compact product-offer-money"><FormField id={`offer-price-${index}-${skuOffer.skuIndex}`} label="商品单价"><AmountInput id={`offer-price-${index}-${skuOffer.skuIndex}`} value={skuOffer.unitPrice} onChange={(unitPrice) => update({ unitPrice })} /></FormField></div>
                  <div className="product-offer-compact product-offer-money"><FormField id={`offer-freight-${index}-${skuOffer.skuIndex}`} label="运费"><AmountInput id={`offer-freight-${index}-${skuOffer.skuIndex}`} value={skuOffer.freight} onChange={(freight) => update({ freight })} /></FormField></div>
                  <div className="product-offer-compact"><FormField id={`offer-tax-${index}-${skuOffer.skuIndex}`} label="是否含税"><Select value={skuOffer.taxIncluded || null} onValueChange={(value) => update({ taxIncluded: String(value ?? ''), taxRatePercent: value === 'yes' ? '' : skuOffer.taxRatePercent })}><SelectTrigger id={`offer-tax-${index}-${skuOffer.skuIndex}`} size="compact"><SelectValue placeholder="请选择">{(value) => value === 'yes' ? '含税' : value === 'no' ? '不含税' : '请选择'}</SelectValue></SelectTrigger><SelectPopup><SelectItem value="yes">含税</SelectItem><SelectItem value="no">不含税</SelectItem></SelectPopup></Select></FormField></div>
                  {skuOffer.taxIncluded === 'no' ? <div className="product-offer-compact product-offer-tax-rate"><FormField id={`offer-tax-rate-${index}-${skuOffer.skuIndex}`} label="税点"><InputGroup size="compact"><InputGroupInput id={`offer-tax-rate-${index}-${skuOffer.skuIndex}`} type="text" inputMode="numeric" value={skuOffer.taxRatePercent} onChange={(event) => update({ taxRatePercent: event.target.value.replace(/\D/g, '') })} size="compact" /><InputGroupAddon align="inline-end"><InputGroupText className="text-xs">%</InputGroupText></InputGroupAddon></InputGroup></FormField></div> : <div className="product-offer-compact product-offer-tax-rate product-offer-tax-rate-placeholder" aria-hidden="true" />}
                  <div className="product-offer-compact product-offer-delivery"><FormField id={`offer-delivery-${index}-${skuOffer.skuIndex}`} label="预计交期"><InputGroup size="compact"><InputGroupInput id={`offer-delivery-${index}-${skuOffer.skuIndex}`} type="text" inputMode="numeric" value={skuOffer.deliveryDays} onChange={(event) => update({ deliveryDays: event.target.value })} size="compact" /><InputGroupAddon align="inline-end"><InputGroupText className="text-xs">天</InputGroupText></InputGroupAddon></InputGroup></FormField></div>
                </div>
              </CardPanel></Card>
            })}
          </CardPanel></Card>
          })}
          {!form.offers.length ? <Empty><EmptyHeader><EmptyTitle>暂不添加报价</EmptyTitle><EmptyDescription>可以跳过供应商，保存后再维护。</EmptyDescription></EmptyHeader></Empty> : null}
        </div> : null}
        {step === 'review' ? <div className="grid gap-4 py-4"><h3 className="text-base font-semibold">检查并保存</h3><Card><CardPanel className="grid gap-3 sm:grid-cols-2"><div><span className="text-xs text-muted-foreground">商品名称</span><p>{form.name || '待填写'}</p></div><div><span className="text-xs text-muted-foreground">商品编码</span><p>{editing?.product.product_code ?? productCode}</p></div><div><span className="text-xs text-muted-foreground">SKU 数量</span><p>{form.skus.length}</p></div><div><span className="text-xs text-muted-foreground">供应商报价</span><p>{form.offers.reduce((count, offer) => count + (offer.supplierName.trim() ? offer.skuOffers.length : 0), 0)}</p></div><div><span className="text-xs text-muted-foreground">产品尺寸</span><p>{formatDimensions([form.lengthMm, form.widthMm, form.heightMm]) ? `${formatDimensions([form.lengthMm, form.widthMm, form.heightMm])} mm` : '待补充'}</p></div><div><span className="text-xs text-muted-foreground">图片引用</span><p>{visibleImageSources.filter(Boolean).length} 张</p></div></CardPanel></Card><p className="text-xs text-muted-foreground">保存后写入当前组织。商品创建不会增加库存或生成采购单。</p></div> : null}
      </DialogPanel>
      <DialogFooter><span className="me-auto text-xs text-muted-foreground">{editing ? `编辑商品 ${editing.product.product_code}` : '草稿保存在当前浏览器；数据库仅在最后一步保存'}</span>{activeIndex > 0 ? <Button type="button" variant="outline" disabled={saving} onClick={() => setStep(stepIds[activeIndex - 1])} size="compact">上一步</Button> : null}{activeIndex < stepIds.length - 1 ? <Button disabled={saving} onClick={() => moveTo(stepIds[activeIndex + 1])} size="compact">保存并下一步</Button> : <Button loading={saving} onClick={() => void saveCurrent()} size="compact">{saving ? '保存中…' : editing ? '保存修改' : '保存商品'}</Button>}</DialogFooter>
    </DialogPopup>
  </Dialog>
}

function ProductDetail({ organizationId, product, bundle, loading, error, canEdit, onClose, onEdit }: { organizationId: string; product: Product | null; bundle: ProductBundle | null; loading: boolean; error: string; canEdit: boolean; onClose: () => void; onEdit: (bundle: ProductBundle) => void }) {
  // 初始焦点停在标题；详情正文可能包含外链，聚焦首个外链会把内容滚动区带离顶部概览。
  const titleRef = useRef<HTMLHeadingElement>(null)
  const media = bundle ? [...bundle.media].sort((left, right) => left.sort_order - right.sort_order) : []
  const primaryImage = media.find((item) => item.is_primary) ?? media[0]
  const productRecord = bundle?.product ?? product
  const complete = Boolean(productRecord && isProductComplete({ ...productRecord, image_count: bundle?.media.length ?? product?.image_count ?? 0 }))
  const offerPrices = bundle?.offers.map((offer) => Number(offer.unit_price)).filter(Number.isFinite) ?? []
  const currencies = new Set(bundle?.offers.map((offer) => offer.currency) ?? [])
  const currency = currencies.size === 1 ? [...currencies][0] : ''
  const currencyPrefix = currency === 'CNY' ? '¥ ' : currency ? `${currency} ` : ''
  const priceSummary = offerPrices.length === 0
    ? '暂无报价'
    : currencies.size > 1
      ? '多币种报价'
      : `${currencyPrefix}${formatAmount(String(Math.min(...offerPrices)))}${Math.min(...offerPrices) !== Math.max(...offerPrices) ? `–${formatAmount(String(Math.max(...offerPrices)))}` : ''} / 件`

  return <Dialog open={Boolean(product)} onOpenChange={() => {}}>
    {product ? <DialogPopup className="prototype-product-detail-dialog max-w-none" initialFocus={titleRef} showCloseButton={false}>
      <Button type="button" variant="ghost" size="icon" className="absolute end-2 top-2" aria-label="关闭" onClick={onClose}><IconGlyph name="close" /></Button>
      <DialogHeader className="prototype-product-detail-header">
        <div className="prototype-product-detail-heading">
          <div><DialogTitle ref={titleRef} tabIndex={-1}>{bundle?.product.name ?? product.name}</DialogTitle><DialogDescription>商品档案 · 商品编码 <code>{bundle?.product.product_code ?? product.product_code}</code></DialogDescription></div>
          <Badge variant={complete ? 'success' : 'warning'}>{complete ? '资料完整' : '待补资料'}</Badge>
        </div>
      </DialogHeader>
      <DialogPanel className="prototype-product-detail-panel">
        {loading ? <LoadingStatus>正在加载商品详情…</LoadingStatus> : null}
        {error ? <p role="alert" className="text-sm text-destructive">商品详情加载失败：{error}</p> : null}
        {bundle ? <>
        <section className="prototype-product-detail-overview" aria-label="商品概览">
          {primaryImage ? <img className="prototype-product-image prototype-product-detail-image" src={productMediaUrl(organizationId, bundle.product.id, primaryImage)} alt={primaryImage.alt_text ?? `${bundle.product.name}商品图片`} /> : <span className="prototype-product-image prototype-product-detail-image" aria-hidden="true" />}
          <div className="prototype-product-detail-overview-main"><strong className="text-base font-semibold">{bundle.product.name}</strong><span className="text-xs text-muted-foreground">分类信息：{bundle.product.category_id || '未分类'}</span></div>
            <div className="prototype-product-detail-stats">
              <div><span className="text-xs text-muted-foreground">参考价</span><strong className="text-sm font-medium">{priceSummary}</strong></div>
            </div>
          {media.length > 1 ? <div className="prototype-product-detail-gallery" aria-label="商品图片">
            {media.filter((item) => item.id !== primaryImage?.id).map((item, index) => <img key={item.id} src={productMediaUrl(organizationId, bundle.product.id, item)} alt={item.alt_text ?? `${bundle.product.name}详情图 ${index + 1}`} loading="lazy" />)}
          </div> : null}
        </section>

        <section className="prototype-product-detail-section product-detail-section" aria-labelledby="product-detail-info-title">
          <h3 id="product-detail-info-title" className="prototype-product-detail-info-heading text-base font-semibold">商品信息</h3>
          <dl className="prototype-product-detail-fields product-detail-fields">
            <div><dt className="text-xs text-muted-foreground">商品名称</dt><dd>{bundle.product.name}</dd></div>
            <div><dt className="text-xs text-muted-foreground">商品编码</dt><dd><code>{bundle.product.product_code}</code></dd></div>
            <div className="prototype-product-detail-category-field"><dt className="text-xs text-muted-foreground">类目</dt><dd>{bundle.product.category_id || '--'}</dd></div>
            <div><dt className="text-xs text-muted-foreground">品牌</dt><dd>{bundle.product.brand || '--'}</dd></div>
            <div><dt className="text-xs text-muted-foreground">产品尺寸</dt><dd>{formatDimensions([bundle.product.length_mm, bundle.product.width_mm, bundle.product.height_mm]) ? `${formatDimensions([bundle.product.length_mm, bundle.product.width_mm, bundle.product.height_mm])} mm` : '未维护'}</dd></div>
            <div className="prototype-product-detail-net-weight-field"><dt className="text-xs text-muted-foreground">净重</dt><dd>{formatMeasure(bundle.product.net_weight_g) ? `${formatMeasure(bundle.product.net_weight_g)} g` : '--'}</dd></div>
            <div><dt className="text-xs text-muted-foreground">商品图片</dt><dd>{media.length} 张图片</dd></div>
            <div><dt className="text-xs text-muted-foreground">渠道映射</dt><dd>--</dd></div>
            <div className="prototype-product-detail-fields-wide product-detail-fields-wide"><dt className="text-xs text-muted-foreground">商品描述</dt><dd>{bundle.product.description || '未维护'}</dd></div>
          </dl>
        </section>

        <section className="prototype-product-detail-section product-detail-section" aria-labelledby="product-detail-sku-title">
          <div className="prototype-product-detail-section-heading product-detail-section-heading"><h3 id="product-detail-sku-title" className="text-base font-semibold">SKU / 变体</h3><span className="text-xs text-muted-foreground">{bundle.skus.length} 个</span></div>
          {bundle.skus.length ? <div className="product-detail-table-frame"><Table className="product-detail-table"><TableHeader><TableRow><TableHead className="bg-muted">内部 SKU 编码</TableHead><TableHead className="bg-muted">规格属性</TableHead><TableHead className="bg-muted">条码</TableHead><TableHead className="bg-muted">包装尺寸 / 毛重</TableHead></TableRow></TableHeader><TableBody>{bundle.skus.map((sku) => {
            const dimensions = sku.packaging ? [sku.packaging.lengthMm, sku.packaging.widthMm, sku.packaging.heightMm].map(formatMeasure) : []
            const packaging = dimensions.length === 3 && dimensions.every((value) => value !== null) ? `${dimensions.join(' × ')} mm · ${formatMeasure(sku.packaging?.grossWeightG) ?? '—'} g` : '未维护'
            return <TableRow key={sku.id}><TableCell><code>{sku.sku_code}</code></TableCell><TableCell>{formatVariantLabel(sku.variant_attributes ?? {})}</TableCell><TableCell>{sku.barcode || '--'}</TableCell><TableCell>{packaging}</TableCell></TableRow>
          })}</TableBody></Table></div> : <Empty><EmptyHeader><EmptyTitle>暂无 SKU 变体</EmptyTitle><EmptyDescription>商品保存后，SKU 组合会显示在这里。</EmptyDescription></EmptyHeader></Empty>}
        </section>

        <section className="prototype-product-detail-section product-detail-section" aria-labelledby="product-detail-supply-title">
          <div className="prototype-product-detail-section-heading product-detail-section-heading"><h3 id="product-detail-supply-title" className="text-base font-semibold">供应商报价</h3><span className="text-xs text-muted-foreground">{new Set(bundle.offers.map((offer) => offer.supplier_id)).size} 家</span></div>
          {bundle.offers.length ? <div className="product-detail-table-frame"><Table className="product-detail-table"><TableHeader><TableRow><TableHead className="bg-muted">供应商</TableHead><TableHead className="bg-muted">内部 SKU</TableHead><TableHead className="bg-muted">商品单价</TableHead><TableHead className="bg-muted">运费</TableHead><TableHead className="bg-muted">税务</TableHead><TableHead className="bg-muted">预计交期</TableHead><TableHead className="bg-muted">来源链接</TableHead></TableRow></TableHeader><TableBody>{bundle.offers.map((offer) => <TableRow key={`${offer.supplier_sku_id}-${offer.offer_version}`}><TableCell>{offer.supplier_name} · {offer.supplier_code}</TableCell><TableCell>{offer.sku_code}</TableCell><TableCell>{formatCurrencyAmount(offer.unit_price, offer.currency)}</TableCell><TableCell>{formatCurrencyAmount(offer.logistics_charge, offer.currency) ?? '待补充'}</TableCell><TableCell>{formatOfferTax(offer.price_tax_mode, offer.tax_rate_percent)}</TableCell><TableCell>{offer.lead_time_min_days ?? '待补充'} 天</TableCell><TableCell>{offer.product_url ? <Button variant="ghost" size="icon-xs" render={<a href={offer.product_url} target="_blank" rel="noreferrer" aria-label={`打开 ${offer.supplier_name} 的 ${offer.sku_code} 来源链接`} title="打开来源链接" />}><IconGlyph name="link" /></Button> : '未维护'}</TableCell></TableRow>)}</TableBody></Table></div> : <Empty><EmptyHeader><EmptyTitle>暂无供应商报价</EmptyTitle><EmptyDescription>可以在编辑商品时添加一个或多个供应商报价。</EmptyDescription></EmptyHeader></Empty>}
        </section>
        </> : null}
      </DialogPanel>
      {bundle && canEdit ? <DialogFooter><Button onClick={() => onEdit(bundle)} size="compact">编辑商品</Button></DialogFooter> : null}
    </DialogPopup> : null}
  </Dialog>
}

function formatCurrencyAmount(amount: string | null, currency: string): string | null {
  const formattedAmount = formatAmount(amount)
  if (!formattedAmount) return null
  return currency === 'CNY' ? `¥ ${formattedAmount}` : `${currency} ${formattedAmount}`
}

function formatOfferTax(mode: string, taxRatePercent: string | null): string {
  if (mode === 'inclusive') return '含税'
  if (mode === 'exclusive') return `不含税 · ${normalizeTaxRatePercent(taxRatePercent) || '待补充'}%`
  return '税务状态待确认'
}
