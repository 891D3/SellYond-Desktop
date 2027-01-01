import { userFacingError } from '@/lib/user-facing-error'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type React from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from '@/components/ui/input-group'
import { LoadingStatus } from '@/components/ui/loading-status'
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '@/components/ui/select'
import { PaginationBar } from '@/components/ui/pagination-bar'
import { Pagination, PaginationContent, PaginationItem, PaginationLink, PaginationNext, PaginationPrevious } from '@/components/ui/pagination'
import { TableFrame, type TableFrameColumn } from '@/components/table-frame/table-frame'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { StickyTableHorizontalProxy } from '../ozon-shared/sticky-table-horizontal-proxy'
import { toastManager } from '@/components/ui/toast'
import '../ozon-shared/ozon-pages.css'
import './supplier-master-data.css'

const supplierTableColumns: readonly TableFrameColumn[] = [
  { key: 'supplier-code', align: 'left', role: 'text', frozen: true },
  { key: 'supplier-name', align: 'left', role: 'text', frozen: true, frozenLast: true },
  { key: 'linked-products', align: 'left', role: 'text' },
  { key: 'invoice-tax-rate', align: 'right', role: 'numeric' },
  { key: 'lead-time', align: 'right', role: 'numeric' },
  { key: 'status', align: 'center', role: 'text' },
  { key: 'operation-info', align: 'left', role: 'text' },
]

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
  linkedProductCount: number
  linkedSkuCount: number
  createdAt: string
  updatedAt: string
  lastActorType: 'user' | 'system' | 'integration'
  lastActorName: string | null
}

type SupplierDraft = Omit<SupplierRow, 'id' | 'supplierCode' | 'linkedProducts' | 'linkedProductCount' | 'linkedSkuCount' | 'createdAt' | 'updatedAt' | 'lastActorType' | 'lastActorName'>
type ApiSupplier = {
  id: string
  supplier_code: string
  name: string
  status: 'active' | 'archived'
  source_platform: string | null
  source_url: string | null
  invoice_tax_rate_percent: string | null
  lead_time_min_days: number | null
  lead_time_max_days: number | null
  linked_products: string[]
  linked_product_count: number
  linked_sku_count: number
  created_at: string
  updated_at: string
  last_actor_type: 'user' | 'system' | 'integration'
  last_actor_name: string | null
}
type SupplierListResponse = {
  suppliers: ApiSupplier[]
  pagination: { page: number; pageSize: number; total: number; skuTotal: number }
}

const SUPPLIER_PAGE_SIZE = 20

const emptyDraft: SupplierDraft = {
  name: '',
  sourcePlatform: '',
  sourceLink: '',
  invoiceTaxRate: '',
  leadTimeMinDays: '',
  leadTimeMaxDays: '',
  status: 'active',
}

async function supplierApi<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, credentials: 'same-origin', headers: { 'content-type': 'application/json', ...init?.headers } })
  const payload = await response.json().catch(() => ({})) as { error?: string } & T
  if (!response.ok) throw new Error(payload.error ?? 'request_failed')
  return payload
}

function notify(message: string, type: 'success' | 'error' | 'info' = 'info') {
  const title = type === 'error' ? '请检查供应商资料' : type === 'success' ? '供应商已保存' : '提示'
  toastManager.add({ title, description: message, type, timeout: 3600, priority: type === 'error' ? 'high' : 'low' })
}

function messageFor(error: unknown) {
  const code = error instanceof Error ? error.message : 'request_failed'
  const messages: Record<string, string> = {
    not_authorized: '当前账号没有供应商主数据权限。',
    not_found: '供应商不存在或不属于当前组织。',
    catalog_required_field: '请输入供应商名称。',
    catalog_invalid_field: '供应商资料格式不正确。',
    catalog_field_too_long: '供应商名称或来源平台过长。',
    catalog_invalid_url: '来源链接必须是有效的 HTTP(S) 地址。',
    catalog_invalid_decimal: '开票税率需在 0% 到 100% 之间。',
    catalog_invalid_integer: '交货周期请输入大于或等于 0 的整数天数。',
    catalog_invalid_lead_time_range: '最短交货天数不能大于最大交货天数。',
    catalog_invalid_supplier_status: '请选择有效的供应商状态。',
    catalog_invalid_pagination: '分页参数无效，请刷新页面重试。',
    catalog_supplier_name_conflict: '同一组织内已有同名供应商，请使用已有档案。',
    catalog_code_failed: '供应商编码生成失败，请稍后重试。',
    request_failed: '请求未完成，请稍后重试。',
  }
  return messages[code] ?? userFacingError(error, '操作暂时未完成，请稍后重试。')
}

function toSupplierRow(supplier: ApiSupplier): SupplierRow {
  // numeric(7,4) 会返回固定四位小数；页面只展示有业务意义的尾零。
  const invoiceTaxRate = supplier.invoice_tax_rate_percent ? String(Number(supplier.invoice_tax_rate_percent)) : ''
  return {
    id: supplier.id,
    supplierCode: supplier.supplier_code,
    name: supplier.name,
    sourcePlatform: supplier.source_platform ?? '',
    sourceLink: supplier.source_url ?? '',
    invoiceTaxRate,
    leadTimeMinDays: supplier.lead_time_min_days?.toString() ?? '',
    leadTimeMaxDays: supplier.lead_time_max_days?.toString() ?? '',
    status: supplier.status === 'active' ? 'active' : 'paused',
    linkedProducts: supplier.linked_products ?? [],
    linkedProductCount: supplier.linked_product_count ?? 0,
    linkedSkuCount: supplier.linked_sku_count ?? 0,
    createdAt: supplier.created_at,
    updatedAt: supplier.updated_at,
    lastActorType: supplier.last_actor_type,
    lastActorName: supplier.last_actor_name,
  }
}

/** 本地时区展示供应商创建或最后更新时间。 */
function formatSupplierOperationTime(supplier: SupplierRow) {
  const created = new Date(supplier.createdAt).getTime()
  const updated = new Date(supplier.updatedAt).getTime()
  const label = Number.isFinite(created) && Number.isFinite(updated) && updated > created ? '更新时间' : '创建时间'
  const formatted = new Date(supplier.updatedAt)
  const value = Number.isNaN(formatted.getTime()) ? supplier.updatedAt : new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(formatted)
  return `${label}：${value}`
}

/** 操作信息仅显示同组织成员名或操作类型，不展示账号邮箱。 */
function formatSupplierLastActor(supplier: SupplierRow) {
  if (supplier.lastActorType === 'system') return '系统'
  if (supplier.lastActorType === 'integration') return '集成'
  return supplier.lastActorName || '成员'
}

function formatLeadTime(minDays: string, maxDays: string) {
  if (!minDays && !maxDays) return '待补充'
  if (minDays && maxDays && minDays !== maxDays) return `${minDays}–${maxDays} 天`
  return `${minDays || maxDays} 天`
}

function supplierToDraft(supplier: SupplierRow): SupplierDraft {
  return {
    name: supplier.name,
    sourcePlatform: supplier.sourcePlatform,
    sourceLink: supplier.sourceLink,
    invoiceTaxRate: supplier.invoiceTaxRate,
    leadTimeMinDays: supplier.leadTimeMinDays,
    leadTimeMaxDays: supplier.leadTimeMaxDays,
    status: supplier.status,
  }
}

/** 正式供应商页迁移已审阅原型的结构、字段顺序和样式，仅替换数据与权限层。 */
export function SupplierMasterDataFeature({ organizationId, canRead, canEdit }: { organizationId: string; canRead: boolean; canEdit: boolean }) {
  const tableFrameRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [rows, setRows] = useState<SupplierRow[]>([])
  const [page, setPage] = useState(1)
  const [pageCount, setPageCount] = useState(1)
  const [total, setTotal] = useState(0)
  const [skuTotal, setSkuTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [saving, setSaving] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<SupplierRow | null>(null)
  const [draft, setDraft] = useState<SupplierDraft>(emptyDraft)
  const loadSequence = useRef(0)

  const load = useCallback(async () => {
    if (!canRead) return
    // 搜索逐字触发请求；只采用最后一次请求的结果，避免较早的响应覆盖筛选结果。
    const sequence = ++loadSequence.current
    setLoading(true)
    setLoadError('')
    try {
      const params = new URLSearchParams({ q: query, page: String(page), pageSize: String(SUPPLIER_PAGE_SIZE), status: 'all' })
      const result = await supplierApi<SupplierListResponse>(`/api/organizations/${organizationId}/suppliers?${params}`)
      if (sequence !== loadSequence.current) return
      setRows(result.suppliers.map(toSupplierRow))
      setPageCount(Math.max(1, Math.ceil(result.pagination.total / SUPPLIER_PAGE_SIZE)))
      setTotal(result.pagination.total)
      setSkuTotal(result.pagination.skuTotal)
    } catch (error) {
      if (sequence !== loadSequence.current) return
      setLoadError(messageFor(error))
    } finally {
      if (sequence === loadSequence.current) setLoading(false)
    }
  }, [canRead, organizationId, page, query])

  useEffect(() => {
    const timer = window.setTimeout(() => { void load() }, 0)
    return () => window.clearTimeout(timer)
  }, [load])

  useEffect(() => {
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent<{ organizationId?: string }>).detail
      if (!detail?.organizationId || detail.organizationId === organizationId) void load()
    }
    window.addEventListener('sellyond:suppliers-updated', refresh)
    return () => window.removeEventListener('sellyond:suppliers-updated', refresh)
  }, [load, organizationId])

  const visibleRows = rows
  const start = total ? (page - 1) * SUPPLIER_PAGE_SIZE + 1 : 0
  const end = Math.min(page * SUPPLIER_PAGE_SIZE, total)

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

  const handleDialogOpenChange = (nextOpen: boolean, eventDetails: { reason: string }) => {
    if (nextOpen || eventDetails.reason === 'close-press') setDialogOpen(nextOpen)
  }

  const handleSave = async (event: React.FormEvent<HTMLFormElement>) => {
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

    setSaving(true)
    try {
      const body = {
        name,
        sourcePlatform: draft.sourcePlatform.trim(),
        sourceUrl: draft.sourceLink.trim(),
        invoiceTaxRate: draft.invoiceTaxRate,
        leadTimeMinDays: draft.leadTimeMinDays,
        leadTimeMaxDays: draft.leadTimeMaxDays,
        status: draft.status === 'active' ? 'active' : 'archived',
      }
      let savedSupplier: ApiSupplier
      if (editing) {
        const result = await supplierApi<{ supplier: ApiSupplier }>(`/api/organizations/${organizationId}/suppliers/${editing.id}`, { method: 'PATCH', body: JSON.stringify(body) })
        savedSupplier = result.supplier
      } else {
        const result = await supplierApi<{ bundle: { supplier: ApiSupplier } }>(`/api/organizations/${organizationId}/suppliers`, { method: 'POST', body: JSON.stringify(body) })
        savedSupplier = result.bundle.supplier
      }
      const saved = toSupplierRow(savedSupplier)
      setEditing(saved)
      setDraft(supplierToDraft(saved))
      notify(editing ? '供应商资料已保存。' : '供应商已创建，可点击右上角 × 关闭。', 'success')
      await load()
    } catch (error) {
      notify(messageFor(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  const linkedProductsLabel = useMemo(() => editing?.linkedProducts.join('、') ?? '', [editing])

  if (!canRead) {
    return <Empty><EmptyHeader><EmptyTitle>无权限查看供应商</EmptyTitle><EmptyDescription>需要 catalog.view 能力，请联系组织 Admin 开启。</EmptyDescription></EmptyHeader></Empty>
  }

  return <>
    <div className="prototype-toolbar">
      <div className="prototype-search">
        <Field className="prototype-search-field"><FieldLabel className="sr-only" htmlFor="supplier-search">搜索供应商</FieldLabel><Input id="supplier-search" type="search" placeholder="搜索供应商编码、名称或来源平台" value={query} onChange={(event) => { setQuery(event.target.value); setPage(1) }} size="compact" /></Field>
        <Button type="button" variant="outline" onClick={() => setPage(1)} size="compact">查询</Button>
      </div>
      <div className="prototype-toolbar-actions">{canEdit ? <Button type="button" onClick={openNewSupplier} size="compact">新建供应商</Button> : null}</div>
    </div>

    {loadError ? <div role="alert" className="supplier-load-error"><strong>供应商资料加载失败</strong><p>{loadError}</p><Button variant="outline" onClick={() => void load()} size="compact">重新读取</Button></div> : loading ? <LoadingStatus>正在加载供应商资料…</LoadingStatus> : <>
    <TableFrame
      data-testid="supplier-master-data-table-frame"
      className="supplier-table-frame"
      ref={tableFrameRef}
      columns={supplierTableColumns}
      footer={
        <div className="sticky-list-footer" data-short-list={visibleRows.length <= 6 ? 'true' : undefined}>
          <StickyTableHorizontalProxy rootRef={tableFrameRef} label="供应商主数据表格横向滚动" empty={!visibleRows.length}/>
          <PaginationBar
            aria-label="供应商列表分页"
            className="supplier-pagination"
            summary={<span className="prototype-pagination-count">共 <strong>{total} 家供应商</strong> · <strong>{skuTotal} 个关联 SKU</strong></span>}
            range={<span className="prototype-pagination-range">第 {start}–{end} 条，共 {total} 条</span>}
            controls={
              <Pagination aria-label="供应商列表页码" className="prototype-pagination-controls">
                <PaginationContent>
                  <PaginationItem><PaginationPrevious href="#suppliers" size="compact" aria-label="上一页" aria-disabled={page <= 1} tabIndex={page <= 1 ? -1 : undefined} className={`[&>span]:sr-only [&>svg]:m-0 ${page <= 1 ? 'pointer-events-none opacity-50' : ''}`} onClick={(event) => { event.preventDefault(); if (page > 1) setPage((current) => Math.max(1, current - 1)) }} /></PaginationItem>
                  {Array.from({ length: pageCount }, (_, index) => index + 1).map((pageNumber) => <PaginationItem key={pageNumber}><PaginationLink href="#suppliers" size="compact" isActive={pageNumber === page} aria-current={pageNumber === page ? 'page' : undefined} aria-label={`第 ${pageNumber} 页`} onClick={(event) => { event.preventDefault(); setPage(pageNumber) }}>{pageNumber}</PaginationLink></PaginationItem>)}
                  <PaginationItem><PaginationNext href="#suppliers" size="compact" aria-label="下一页" aria-disabled={page >= pageCount} tabIndex={page >= pageCount ? -1 : undefined} className={`[&>span]:sr-only [&>svg]:m-0 ${page >= pageCount ? 'pointer-events-none opacity-50' : ''}`} onClick={(event) => { event.preventDefault(); if (page < pageCount) setPage((current) => Math.min(pageCount, current + 1)) }} /></PaginationItem>
                </PaginationContent>
              </Pagination>
            }
          />
        </div>
      }
    >
      <Table className="supplier-master-data-table" data-testid="supplier-master-data-table" containerless>
        <TableHeader><TableRow><TableHead>供应商编码</TableHead><TableHead>供应商名称</TableHead><TableHead>关联商品 / SKU</TableHead><TableHead>开票税率</TableHead><TableHead>交货周期</TableHead><TableHead>状态</TableHead><TableHead>操作信息</TableHead></TableRow></TableHeader>
        <TableBody>
          {visibleRows.map((supplier) => <TableRow key={supplier.id} className="supplier-row" tabIndex={canEdit ? 0 : undefined} aria-label={`编辑供应商 ${supplier.name}`} onClick={() => { if (canEdit) openSupplier(supplier) }} onKeyDown={(event) => { if (canEdit && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); openSupplier(supplier) } }}>
            <TableCell><span className="supplier-code">{supplier.supplierCode}</span></TableCell>
            <TableCell><strong className="supplier-name">{supplier.name}</strong><small className="supplier-source">{supplier.sourcePlatform || '来源平台待补充'}</small></TableCell>
            <TableCell><div className="supplier-linked-metrics"><span className="supplier-linked-metric"><span>商品</span><strong>{supplier.linkedProductCount}</strong></span><span className="supplier-linked-metric"><span>SKU</span><strong>{supplier.linkedSkuCount}</strong></span></div></TableCell>
            <TableCell className="supplier-tax-rate">{supplier.invoiceTaxRate ? `${supplier.invoiceTaxRate}%` : <span className="text-muted-foreground">待补充</span>}</TableCell>
            <TableCell><span className="supplier-lead-time">{formatLeadTime(supplier.leadTimeMinDays, supplier.leadTimeMaxDays)}</span></TableCell>
            <TableCell><Badge variant={supplier.status === 'active' ? 'success' : 'warning'}>{supplier.status === 'active' ? '合作中' : '已停用'}</Badge></TableCell>
            <TableCell><div className="supplier-operation-info"><span>{formatSupplierOperationTime(supplier)}</span><span className="text-muted-foreground">最后操作人：{formatSupplierLastActor(supplier)}</span></div></TableCell>
          </TableRow>)}
          {!visibleRows.length && <TableRow data-testid="supplier-empty-row"><TableCell colSpan={7} className="supplier-empty-cell"><div className="supplier-empty-copy">没有找到匹配的供应商。</div></TableCell></TableRow>}
        </TableBody>
      </Table>
    </TableFrame>
    </>}

    <Dialog open={dialogOpen} disablePointerDismissal onOpenChange={handleDialogOpenChange}>
      <DialogPopup className="prototype-dialog prototype-supplier-dialog" aria-describedby="supplier-dialog-description" closeProps={{ 'aria-label': '关闭' }}>
        <DialogHeader>
          <DialogTitle>{editing ? '编辑供应商' : '新建供应商信息'}</DialogTitle>
          <DialogDescription id="supplier-dialog-description">商品建档时新增的供应商会自动进入此列表；在这里补充或维护供应商资料。</DialogDescription>
        </DialogHeader>
        <form className="prototype-modal-form" noValidate onSubmit={handleSave}>
          <DialogPanel className="prototype-supplier-dialog-panel">
            <div className="prototype-supplier-form-grid">
              <Field className="prototype-supplier-field prototype-supplier-field-wide"><FieldLabel htmlFor="supplier-name">供应商名称</FieldLabel><Input id="supplier-name" required autoFocus placeholder="输入供应商名称" value={draft.name} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))} size="compact" /></Field>
              <Field className="prototype-supplier-field prototype-supplier-field-platform"><FieldLabel htmlFor="supplier-platform">来源平台</FieldLabel><Input id="supplier-platform" list="supplier-platform-options" placeholder="例如：1688、线下供应商" value={draft.sourcePlatform} onChange={(event) => setDraft((current) => ({ ...current, sourcePlatform: event.target.value }))} size="compact" /><datalist id="supplier-platform-options"><option value="1688" /><option value="Alibaba.com" /><option value="Made-in-China" /><option value="线下供应商" /><option value="其他" /></datalist></Field>
              <Field className="prototype-supplier-field prototype-supplier-field-source-link"><FieldLabel htmlFor="supplier-source-link">来源链接</FieldLabel><Input id="supplier-source-link" type="url" placeholder="https://" value={draft.sourceLink} onChange={(event) => setDraft((current) => ({ ...current, sourceLink: event.target.value }))} size="compact" /></Field>
              <Field className="prototype-supplier-field"><FieldLabel htmlFor="supplier-tax-rate">开票税率</FieldLabel><InputGroup size="compact"><InputGroupInput id="supplier-tax-rate" type="number" min="0" max="100" step="0.01" placeholder="待确认" value={draft.invoiceTaxRate} onChange={(event) => setDraft((current) => ({ ...current, invoiceTaxRate: event.target.value }))} size="compact" /><InputGroupAddon align="inline-end"><InputGroupText className="text-xs">%</InputGroupText></InputGroupAddon></InputGroup></Field>
              <Field className="prototype-supplier-field"><FieldLabel htmlFor="supplier-status">状态</FieldLabel><Select items={{ active: '合作中', paused: '已停用' }} value={draft.status} onValueChange={(value) => { if (value === 'active' || value === 'paused') setDraft((current) => ({ ...current, status: value })) }}><SelectTrigger id="supplier-status" size="compact"><SelectValue /></SelectTrigger><SelectPopup><SelectItem value="active">合作中</SelectItem><SelectItem value="paused">已停用</SelectItem></SelectPopup></Select></Field>
              <div className="prototype-supplier-field prototype-supplier-field-half">
                <span id="supplier-lead-time-label" className="prototype-supplier-field-label">交货周期</span>
                <div className="prototype-supplier-lead-time">
                  <InputGroup size="compact"><InputGroupInput id="supplier-lead-time-min" aria-label="最短交货天数" type="number" min="0" step="1" placeholder="最短天数" value={draft.leadTimeMinDays} onChange={(event) => setDraft((current) => ({ ...current, leadTimeMinDays: event.target.value }))} size="compact" /><InputGroupAddon align="inline-end"><InputGroupText className="text-xs">天</InputGroupText></InputGroupAddon></InputGroup>
                  <span className="text-sm text-muted-foreground">至</span>
                  <InputGroup size="compact"><InputGroupInput id="supplier-lead-time-max" aria-label="最长交货天数" type="number" min="0" step="1" placeholder="最长天数" value={draft.leadTimeMaxDays} onChange={(event) => setDraft((current) => ({ ...current, leadTimeMaxDays: event.target.value }))} size="compact" /><InputGroupAddon align="inline-end"><InputGroupText className="text-xs">天</InputGroupText></InputGroupAddon></InputGroup>
                </div>
              </div>
              {editing ? <div className="prototype-supplier-linked-products prototype-supplier-field-wide"><span className="font-medium">关联商品 / SKU</span><div>{linkedProductsLabel || '该供应商由商品建档自动添加，商品关联明细可在商品报价中查看。'}</div><small className="text-xs text-muted-foreground">{editing.linkedProductCount} 个商品 · {editing.linkedSkuCount} 个 SKU</small></div> : null}
            </div>
          </DialogPanel>
          <DialogFooter><Button type="submit" loading={saving} size="compact">保存供应商</Button></DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  </>
}
