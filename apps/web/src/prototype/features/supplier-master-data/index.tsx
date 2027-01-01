import { useEffect, useMemo, useState } from 'react'
import type React from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from '@/components/ui/input-group'
import { LoadingStatus } from '@/components/ui/loading-status'
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { createClientId } from '@/lib/client-id'
import { StatusBadge } from '../../shared/PrototypeShared'
import type { PrototypeNotifier } from '../../shared/types'
import './supplier-master-data.css'

type SupplierStatus = 'active' | 'paused'

type SupplierRow = {
  id: string
  supplierCode: string
  name: string
  sourcePlatform: string
  sourceLink: string
  invoiceTaxRate: string
  leadTimeMinDays: string
  leadTimeMaxDays: string
  status: SupplierStatus
  linkedProducts: string[]
  linkedSkuCount: number
}

type SupplierDraft = Omit<SupplierRow, 'id' | 'supplierCode' | 'linkedProducts' | 'linkedSkuCount'>
type Organization = { id: string; capabilities?: string[] }
type ApiSupplier = {
  id: string
  supplier_code: string
  name: string
  status: 'active' | 'archived'
  sourcePlatform?: string
  sourceLink?: string
  invoiceTaxRate?: string
  leadTimeMinDays?: string
  leadTimeMaxDays?: string
  linkedProducts?: string[]
  linkedSkuCount?: number
}
type ApiProduct = { id: string; name: string; sku_count: number }

const SUPPLIER_PAGE_SIZE = 20
const SUPPLIER_STORAGE_KEY = ['sellyond', 'prototype', 'supplier-master-data', 'v1'].join('.')

// 示例数据沿用商品主数据里的供应商、报价与商品关系，便于原型评审时直接观察页面密度。
const demoSuppliers: SupplierRow[] = [
  { id: 'demo-sp-008', supplierCode: 'SP20260008', name: '义乌市简居日用品', sourcePlatform: '1688', sourceLink: 'https://detail.1688.com/offer/demo-008.html', invoiceTaxRate: '13', leadTimeMinDays: '4', leadTimeMaxDays: '8', status: 'active', linkedProducts: ['便携折叠收纳箱', '可折叠购物篮'], linkedSkuCount: 4 },
  { id: 'demo-sp-003', supplierCode: 'SP20260003', name: '东莞市厨具制造厂', sourcePlatform: '1688', sourceLink: 'https://detail.1688.com/offer/demo-003.html', invoiceTaxRate: '13', leadTimeMinDays: '7', leadTimeMaxDays: '12', status: 'active', linkedProducts: ['硅胶厨房手套'], linkedSkuCount: 4 },
  { id: 'demo-sp-013', supplierCode: 'SP20260013', name: '永康市源丰五金', sourcePlatform: '线下供应商', sourceLink: '', invoiceTaxRate: '3', leadTimeMinDays: '5', leadTimeMaxDays: '9', status: 'active', linkedProducts: ['不锈钢宠物慢食碗'], linkedSkuCount: 1 },
  { id: 'demo-sp-014', supplierCode: 'SP20260014', name: '宁波市海曙塑料制品厂', sourcePlatform: '1688', sourceLink: '', invoiceTaxRate: '', leadTimeMinDays: '6', leadTimeMaxDays: '10', status: 'paused', linkedProducts: ['车载缝隙收纳盒'], linkedSkuCount: 2 },
  { id: 'demo-sp-016', supplierCode: 'SP20260016', name: '义乌市佳创家居用品', sourcePlatform: 'Alibaba.com', sourceLink: '', invoiceTaxRate: '13', leadTimeMinDays: '8', leadTimeMaxDays: '14', status: 'active', linkedProducts: ['可折叠购物篮'], linkedSkuCount: 2 },
  { id: 'demo-sp-019', supplierCode: 'SP20260019', name: '苏州市清风办公用品', sourcePlatform: '其他', sourceLink: '', invoiceTaxRate: '13', leadTimeMinDays: '3', leadTimeMaxDays: '6', status: 'active', linkedProducts: ['桌面理线盒'], linkedSkuCount: 2 },
]

const emptyDraft: SupplierDraft = {
  name: '',
  sourcePlatform: '',
  sourceLink: '',
  invoiceTaxRate: '',
  leadTimeMinDays: '',
  leadTimeMaxDays: '',
  status: 'active',
}

/** 原型接口请求统一带上当前会话，并在错误时返回可读的错误标识。 */
async function supplierApi<T>(url: string): Promise<T> {
  const response = await fetch(url, { credentials: 'include' })
  const payload = await response.json().catch(() => ({})) as { error?: string } & T
  if (!response.ok) throw new Error(payload.error ?? 'request_failed')
  return payload
}

/** 用户自行维护的供应商补充字段只用于原型浏览器，避免假装后端已支持这些字段。 */
function readSavedSuppliers(): SupplierRow[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(SUPPLIER_STORAGE_KEY) ?? '[]')
    return Array.isArray(value) ? value as SupplierRow[] : []
  } catch {
    return []
  }
}

function saveSuppliers(rows: SupplierRow[]) {
  window.localStorage.setItem(SUPPLIER_STORAGE_KEY, JSON.stringify(rows))
}

function mergeSupplierRows(liveSuppliers: ApiSupplier[], savedSuppliers: SupplierRow[]): SupplierRow[] {
  const rows = new Map<string, SupplierRow>()
  for (const supplier of demoSuppliers) rows.set(supplier.name.trim().toLocaleLowerCase(), supplier)
  for (const supplier of liveSuppliers) {
    const key = supplier.name.trim().toLocaleLowerCase()
    const existing = rows.get(key)
    rows.set(key, {
      ...existing,
      id: supplier.id,
      supplierCode: supplier.supplier_code,
      name: supplier.name,
      sourcePlatform: existing?.sourcePlatform ?? supplier.sourcePlatform ?? '商品建档',
      sourceLink: existing?.sourceLink ?? supplier.sourceLink ?? '',
      invoiceTaxRate: existing?.invoiceTaxRate ?? supplier.invoiceTaxRate ?? '',
      leadTimeMinDays: existing?.leadTimeMinDays ?? supplier.leadTimeMinDays ?? '',
      leadTimeMaxDays: existing?.leadTimeMaxDays ?? supplier.leadTimeMaxDays ?? '',
      status: supplier.status === 'active' ? (existing?.status ?? 'active') : 'paused',
      linkedProducts: supplier.linkedProducts?.length ? supplier.linkedProducts : existing?.linkedProducts ?? [],
      linkedSkuCount: supplier.linkedSkuCount ?? existing?.linkedSkuCount ?? 0,
    })
  }
  for (const supplier of savedSuppliers) rows.set(supplier.name.trim().toLocaleLowerCase(), supplier)
  return [...rows.values()].sort((left, right) => left.supplierCode.localeCompare(right.supplierCode))
}

function formatLeadTime(minDays: string, maxDays: string) {
  if (!minDays && !maxDays) return '待补充'
  if (minDays && maxDays && minDays !== maxDays) return `${minDays}–${maxDays} 天`
  return `${minDays || maxDays} 天`
}

function supplierToDraft(supplier: SupplierRow): SupplierDraft {
  return {
    name: supplier.name,
    sourcePlatform: supplier.sourcePlatform === '商品建档' ? '' : supplier.sourcePlatform,
    sourceLink: supplier.sourceLink,
    invoiceTaxRate: supplier.invoiceTaxRate,
    leadTimeMinDays: supplier.leadTimeMinDays,
    leadTimeMaxDays: supplier.leadTimeMaxDays,
    status: supplier.status,
  }
}

export function SuppliersView({ active, notify }: { active: boolean; notify: PrototypeNotifier }) {
  const [query, setQuery] = useState('')
  const [rows, setRows] = useState<SupplierRow[]>(() => mergeSupplierRows([], readSavedSuppliers()))
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<SupplierRow | null>(null)
  const [draft, setDraft] = useState<SupplierDraft>(emptyDraft)

  // 仅在供应商页激活时重新读取组织内供应商，确保从商品建档自动生成的名称能出现在列表。
  useEffect(() => {
    if (!active) return
    let cancelled = false
    setLoading(true)
    void (async () => {
      const { user } = await supplierApi<{ user: { id: string } }>('/api/me')
      const { organizations } = await supplierApi<{ organizations: Organization[] }>('/api/organizations')
      const accessible = organizations.filter((organization) => organization.capabilities?.includes('catalog.view'))
      const savedOrganizationId = window.localStorage.getItem(`sellyond.org.${user.id}`) ?? ''
      const organization = accessible.find((item) => item.id === savedOrganizationId) ?? (accessible.length === 1 ? accessible[0] : undefined)
      if (!organization) {
        if (!cancelled) setRows(mergeSupplierRows([], readSavedSuppliers()))
        return
      }
      const [{ suppliers }, { products }] = await Promise.all([
        supplierApi<{ suppliers: ApiSupplier[] }>(`/api/organizations/${organization.id}/suppliers`),
        supplierApi<{ products: ApiProduct[] }>(`/api/organizations/${organization.id}/products`),
      ])
      // 商品详情接口提供真实的供应商关联和 SKU 关系；逐商品读取仅服务于小规模原型展示。
      const detailResults = await Promise.allSettled(products.map((product) => supplierApi<{
        bundle: {
          offers: Array<{ supplier_id: string; supplier_name: string; sku_id: string; product_url: string | null; tax_rate_percent: string | null; lead_time_min_days: number | null; lead_time_max_days: number | null }>
        }
      }>(`/api/organizations/${organization.id}/products/${product.id}`).then(({ bundle }) => ({ product, offers: bundle.offers }))))
      const associations = new Map<string, { products: Set<string>; skus: Set<string>; offer?: ApiSupplier }>()
      for (const result of detailResults) {
        if (result.status !== 'fulfilled') continue
        for (const offer of result.value.offers) {
          const association = associations.get(offer.supplier_id) ?? { products: new Set<string>(), skus: new Set<string>() }
          association.products.add(result.value.product.name)
          association.skus.add(offer.sku_id)
          association.offer ??= {
            id: offer.supplier_id,
            supplier_code: '',
            name: offer.supplier_name,
            status: 'active',
            sourcePlatform: '商品建档',
            sourceLink: offer.product_url ?? '',
            invoiceTaxRate: offer.tax_rate_percent ?? '',
            leadTimeMinDays: offer.lead_time_min_days?.toString() ?? '',
            leadTimeMaxDays: offer.lead_time_max_days?.toString() ?? '',
          }
          associations.set(offer.supplier_id, association)
        }
      }
      const enrichedSuppliers = suppliers.map((supplier) => {
        const association = associations.get(supplier.id)
        return {
          ...supplier,
          ...(association?.offer ?? {}),
          id: supplier.id,
          supplier_code: supplier.supplier_code,
          name: supplier.name,
          status: supplier.status,
          linkedProducts: association ? [...association.products] : [],
          linkedSkuCount: association?.skus.size ?? 0,
        }
      })
      if (!cancelled) setRows(mergeSupplierRows(enrichedSuppliers, readSavedSuppliers()))
    })().catch(() => {
      if (!cancelled) setRows(mergeSupplierRows([], readSavedSuppliers()))
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [active])

  const filteredRows = useMemo(() => rows.filter((supplier) => `${supplier.supplierCode} ${supplier.name} ${supplier.sourcePlatform}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())), [rows, query])
  const pageCount = Math.max(1, Math.ceil(filteredRows.length / SUPPLIER_PAGE_SIZE))
  const visibleRows = filteredRows.slice((page - 1) * SUPPLIER_PAGE_SIZE, page * SUPPLIER_PAGE_SIZE)
  const start = filteredRows.length ? (page - 1) * SUPPLIER_PAGE_SIZE + 1 : 0
  const end = Math.min(page * SUPPLIER_PAGE_SIZE, filteredRows.length)
  const skuTotal = rows.reduce((sum, supplier) => sum + supplier.linkedSkuCount, 0)

  const openNewSupplier = () => {
    setEditing(null)
    setDraft(emptyDraft)
    setDialogOpen(true)
  }

  const openSupplier = (supplier: SupplierRow) => {
    setEditing(supplier)
    setDraft(supplierToDraft(supplier))
    setDialogOpen(true)
  }

  // 该弹层有意只允许右上角的关闭按钮关闭；点击遮罩或按 Escape 均保留当前内容。
  const handleDialogOpenChange = (nextOpen: boolean, eventDetails: { reason: string }) => {
    if (nextOpen || eventDetails.reason === 'close-press') setDialogOpen(nextOpen)
  }

  const handleSave = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const name = draft.name.trim()
    if (!name) {
      notify('请输入供应商名称。', 'error')
      return
    }
    if (draft.sourceLink && !/^https?:\/\//i.test(draft.sourceLink.trim())) {
      notify('来源链接请使用 http:// 或 https:// 开头的完整网址。', 'error')
      return
    }
    const taxRate = Number(draft.invoiceTaxRate)
    if (draft.invoiceTaxRate && (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100)) {
      notify('开票税率需在 0% 到 100% 之间。', 'error')
      return
    }
    const leadTimeValues = [draft.leadTimeMinDays, draft.leadTimeMaxDays].filter(Boolean).map(Number)
    if (leadTimeValues.some((days) => !Number.isInteger(days) || days < 0)) {
      notify('交货周期请输入大于或等于 0 的整数天数。', 'error')
      return
    }
    if (draft.leadTimeMinDays && draft.leadTimeMaxDays && Number(draft.leadTimeMinDays) > Number(draft.leadTimeMaxDays)) {
      notify('交货周期最小天数不能大于最大天数。', 'error')
      return
    }

    const nextSequence = Math.max(0, ...rows.map((supplier) => Number(supplier.supplierCode.match(/^SP\d{4}(\d+)$/)?.[1] ?? 0))) + 1
    const supplierCode = editing?.supplierCode ?? `SP${new Date().getFullYear()}${String(nextSequence).padStart(4, '0')}`
    const nextSupplier: SupplierRow = {
      id: editing?.id ?? `local-${createClientId()}`,
      supplierCode,
      name,
      sourcePlatform: draft.sourcePlatform.trim(),
      sourceLink: draft.sourceLink.trim(),
      invoiceTaxRate: draft.invoiceTaxRate,
      leadTimeMinDays: draft.leadTimeMinDays,
      leadTimeMaxDays: draft.leadTimeMaxDays,
      status: draft.status,
      linkedProducts: editing?.linkedProducts ?? [],
      linkedSkuCount: editing?.linkedSkuCount ?? 0,
    }
    const nextRows = [...rows.filter((supplier) => supplier.id !== editing?.id && supplier.name.toLocaleLowerCase() !== name.toLocaleLowerCase()), nextSupplier]
      .sort((left, right) => left.supplierCode.localeCompare(right.supplierCode))
    setRows(nextRows)
    saveSuppliers(nextRows)
    setEditing(nextSupplier)
    setDraft(supplierToDraft(nextSupplier))
    notify(editing ? '供应商资料已保存到当前原型浏览器。' : '供应商已加入当前原型列表；弹层可通过右上角 × 关闭。', 'success')
  }

  return <>
    <div className="prototype-toolbar">
      <div className="prototype-search">
        <Field className="prototype-search-field"><FieldLabel className="sr-only" htmlFor="supplier-search">搜索供应商</FieldLabel><Input id="supplier-search" type="search" placeholder="搜索供应商编码、名称或来源平台" value={query} onChange={(event) => { setQuery(event.target.value); setPage(1) }} /></Field>
        <Button type="button" variant="outline" onClick={() => setPage(1)}>查询</Button>
      </div>
      <div className="prototype-toolbar-actions"><Button type="button" onClick={openNewSupplier}>新建供应商</Button></div>
    </div>

    {loading ? <LoadingStatus>正在加载供应商资料…</LoadingStatus> : <div className="prototype-table-frame prototype-supplier-table-frame">
      <Table className="prototype-supplier-table">
        <TableHeader><TableRow><TableHead>供应商编码</TableHead><TableHead>供应商名称</TableHead><TableHead>关联商品 / SKU</TableHead><TableHead>开票税率</TableHead><TableHead>交货周期</TableHead><TableHead>状态</TableHead></TableRow></TableHeader>
        <TableBody>
          {visibleRows.map((supplier) => <TableRow key={supplier.id} className="prototype-supplier-row" tabIndex={0} aria-label={`编辑供应商 ${supplier.name}`} onClick={() => openSupplier(supplier)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openSupplier(supplier) } }}>
            <TableCell><span className="font-mono text-xs text-muted-foreground">{supplier.supplierCode}</span></TableCell>
            <TableCell><strong>{supplier.name}</strong><small className="mt-1 block text-xs leading-relaxed text-muted-foreground">{supplier.sourcePlatform || '来源平台待补充'}</small></TableCell>
            <TableCell><span>{supplier.linkedProducts.length ? supplier.linkedProducts.slice(0, 2).join('、') : '待关联商品'}</span><small className="mt-1 block text-xs leading-relaxed text-muted-foreground">{supplier.linkedProducts.length} 个商品 · {supplier.linkedSkuCount} 个 SKU</small></TableCell>
            <TableCell>{supplier.invoiceTaxRate ? `${supplier.invoiceTaxRate}%` : <span className="text-muted-foreground">待补充</span>}</TableCell>
            <TableCell>{formatLeadTime(supplier.leadTimeMinDays, supplier.leadTimeMaxDays)}</TableCell>
            <TableCell><StatusBadge tone={supplier.status === 'active' ? 'success' : 'warning'}>{supplier.status === 'active' ? '合作中' : '已停用'}</StatusBadge></TableCell>
          </TableRow>)}
          {!visibleRows.length && <TableRow><TableCell colSpan={6} className="prototype-supplier-empty text-center text-muted-foreground">{loading ? '正在加载供应商资料…' : '没有找到匹配的供应商。'}</TableCell></TableRow>}
        </TableBody>
      </Table>
    </div>}

    <div className="prototype-pagination prototype-supplier-pagination">
      <span className="prototype-pagination-count">共 <strong>{filteredRows.length} 家供应商</strong> · <strong>{skuTotal} 个关联 SKU</strong></span>
      <div className="prototype-pagination-controls" aria-label="供应商列表分页">
        <Button size="icon-sm" variant="outline" type="button" aria-label="上一页" disabled={page <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))}>‹</Button>
        {Array.from({ length: pageCount }, (_, index) => index + 1).map((pageNumber) => <Button key={pageNumber} size="icon-sm" variant={pageNumber === page ? 'default' : 'ghost'} type="button" aria-current={pageNumber === page ? 'page' : undefined} aria-label={`第 ${pageNumber} 页`} onClick={() => setPage(pageNumber)}>{pageNumber}</Button>)}
        <Button size="icon-sm" variant="outline" type="button" aria-label="下一页" disabled={page >= pageCount} onClick={() => setPage((current) => Math.min(pageCount, current + 1))}>›</Button>
      </div>
      <span className="prototype-pagination-range">第 {start}–{end} 条，共 {filteredRows.length} 条</span>
    </div>

    <Dialog open={dialogOpen} disablePointerDismissal onOpenChange={handleDialogOpenChange}>
      <DialogPopup className="prototype-dialog prototype-supplier-dialog" aria-describedby="supplier-dialog-description">
        <DialogHeader>
          <DialogTitle>{editing ? '编辑供应商' : '新建供应商信息'}</DialogTitle>
          <DialogDescription id="supplier-dialog-description">商品建档时新增的供应商会自动进入此列表；在这里补充或维护供应商资料。</DialogDescription>
        </DialogHeader>
        {/* 禁止浏览器原生气泡校验，错误反馈统一走页面顶部居中的全局通知。 */}
        <form className="prototype-modal-form" noValidate onSubmit={handleSave}>
          <DialogPanel className="prototype-supplier-dialog-panel">
            <div className="prototype-supplier-form-grid">
              <Field className="prototype-supplier-field prototype-supplier-field-wide"><FieldLabel htmlFor="supplier-name">供应商名称</FieldLabel><Input id="supplier-name" required autoFocus placeholder="输入供应商名称" value={draft.name} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))} /></Field>
              <Field className="prototype-supplier-field prototype-supplier-field-platform"><FieldLabel htmlFor="supplier-platform">来源平台</FieldLabel><Input id="supplier-platform" list="supplier-platform-options" placeholder="例如：1688、线下供应商" value={draft.sourcePlatform} onChange={(event) => setDraft((current) => ({ ...current, sourcePlatform: event.target.value }))} /><datalist id="supplier-platform-options"><option value="1688" /><option value="Alibaba.com" /><option value="Made-in-China" /><option value="线下供应商" /><option value="其他" /></datalist></Field>
              <Field className="prototype-supplier-field prototype-supplier-field-source-link"><FieldLabel htmlFor="supplier-source-link">来源链接</FieldLabel><Input id="supplier-source-link" type="url" placeholder="https://" value={draft.sourceLink} onChange={(event) => setDraft((current) => ({ ...current, sourceLink: event.target.value }))} /></Field>
              <Field className="prototype-supplier-field"><FieldLabel htmlFor="supplier-tax-rate">开票税率</FieldLabel><InputGroup><InputGroupInput id="supplier-tax-rate" type="number" min="0" max="100" step="0.01" placeholder="待确认" value={draft.invoiceTaxRate} onChange={(event) => setDraft((current) => ({ ...current, invoiceTaxRate: event.target.value }))} /><InputGroupAddon align="inline-end"><InputGroupText>%</InputGroupText></InputGroupAddon></InputGroup></Field>
              <Field className="prototype-supplier-field"><FieldLabel htmlFor="supplier-status">状态</FieldLabel><Select items={{ active: '合作中', paused: '已停用' }} value={draft.status} onValueChange={(value) => { if (value === 'active' || value === 'paused') setDraft((current) => ({ ...current, status: value })) }}><SelectTrigger id="supplier-status"><SelectValue /></SelectTrigger><SelectPopup><SelectItem value="active">合作中</SelectItem><SelectItem value="paused">已停用</SelectItem></SelectPopup></Select></Field>
              <Field className="prototype-supplier-field prototype-supplier-field-half">
                <FieldLabel htmlFor="supplier-lead-time-min">交货周期</FieldLabel>
                <div className="prototype-supplier-lead-time">
                  <InputGroup><InputGroupInput id="supplier-lead-time-min" aria-label="最短交货天数" type="number" min="0" step="1" placeholder="最短天数" value={draft.leadTimeMinDays} onChange={(event) => setDraft((current) => ({ ...current, leadTimeMinDays: event.target.value }))} /><InputGroupAddon align="inline-end"><InputGroupText>天</InputGroupText></InputGroupAddon></InputGroup>
                  <span className="text-sm text-muted-foreground">至</span>
                  <InputGroup><InputGroupInput aria-label="最长交货天数" type="number" min="0" step="1" placeholder="最长天数" value={draft.leadTimeMaxDays} onChange={(event) => setDraft((current) => ({ ...current, leadTimeMaxDays: event.target.value }))} /><InputGroupAddon align="inline-end"><InputGroupText>天</InputGroupText></InputGroupAddon></InputGroup>
                </div>
              </Field>
              {editing ? <div className="prototype-supplier-linked-products prototype-supplier-field-wide"><span className="font-medium">关联商品 / SKU</span><div>{editing.linkedProducts.length ? editing.linkedProducts.join('、') : '该供应商由商品建档自动添加，商品关联明细可在商品报价中查看。'}</div><small className="text-xs text-muted-foreground">{editing.linkedProducts.length} 个商品 · {editing.linkedSkuCount} 个 SKU</small></div> : null}
            </div>
          </DialogPanel>
          <DialogFooter><Button type="submit">保存供应商</Button></DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  </>
}
