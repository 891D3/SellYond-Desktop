import { Component, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { formatProcurementAmount, formatProcurementQuantity } from '../procurement-format.js'
import { countMissingExternalLineDetail, missingExternalLineDetailNotice } from './procurement-import-errors.js'
import { isDesktopRuntime } from '@/lib/ipc-client'

type SupplierMatchItem = { name: string; supplierId: string; supplierCode: string; orderCount: number; lineCount: number }
type UnmatchedSupplierItem = { name: string; orderCount: number; lineCount: number }
type SupplierPreviewSummary = { matched: SupplierMatchItem[]; unmatched: UnmatchedSupplierItem[] }
type ImportSupplierSummary = {
  matchedSupplierCount: number
  createdSuppliers: Array<{ id: string; supplierCode: string; name: string }>
  linkedOrderCount: number
  unlinkedSupplierNames: string[]
  supplierLinkAvailable: boolean
}
type Preview = {
  rowCount: number
  validCount: number
  failedCount: number
  sourceSnapshotAvailable: false
  sourceSnapshotNotice: string
  errors: Array<{ rowNumber: number; code: string }>
  warnings: Array<{ externalOrderId: string; code: string; diffAmount: string }>
  skippedClosedOrders: string[]
  supplierSummary: SupplierPreviewSummary
  lines: Array<{ rowNumber: number; externalOrderId: string; externalLineId: string; supplierName: string; matchedSupplierId: string | null; matchedSupplierCode: string | null; matchedSupplierName: string | null; sourceOrderStatus: string; orderStatus: string; externalProductId: string; externalSkuId: string; productTitle: string; specText: string | null; unitCode: string | null; orderedQty: string; lineGoodsAmountRaw: string; lineGoodsAmountNet: string; shippingFeeAmount: string; implicitDiscountAmount: string; paidTotalAmount: string; partialRefundSuspected: boolean; suspectedRefundDiffAmount: string }>
}
type ImportStats = { createdCount: number; updatedCount: number; skippedCount: number; skippedClosedCount?: number; failedCount: number; errors?: Array<{ rowNumber: number; code: string }>; warnings?: Array<{ externalOrderId: string; code: string; diffAmount: string }>; skippedClosedOrders?: string[]; supplierSummary?: ImportSupplierSummary }

/** 导入步骤渲染失败时保留可见恢复入口，避免采购弹窗变成空白。 */
class ProcurementImportErrorBoundary extends Component<{ children: ReactNode; onClose: () => void }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // 不记录导入响应或组件堆栈，避免来源订单数据进入日志。
  }

  render() {
    if (this.state.failed) {
      return <section role="alert" data-testid="procurement-import-render-error" className="grid gap-3 rounded-lg border p-4">
        <strong>导入页面暂时无法显示</strong>
        <p className="m-0 text-sm text-muted-foreground">当前导入响应不完整或页面状态异常。关闭后重新选择文件并预览。</p>
        <Button type="button" variant="outline" size="compact" onClick={this.props.onClose}>关闭导入</Button>
      </section>
    }
    return this.props.children
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 校验 IPC/HTTP JSON 外壳后再进入 React 状态，避免半成品响应触发整页异常。 */
function importResponse(value: unknown): { error?: string; preview?: Preview; result?: ImportStats } {
  if (!isObject(value)) throw new Error('采购导入响应格式异常，请重新选择文件并预览。')
  if (typeof value.error === 'string') return { error: value.error }
  if (value.preview !== undefined) {
    const preview = value.preview
    if (!isObject(preview) || !Array.isArray(preview.lines) || !Array.isArray(preview.errors) || !Array.isArray(preview.warnings) || !Array.isArray(preview.skippedClosedOrders) || !isObject(preview.supplierSummary) || !Array.isArray(preview.supplierSummary.matched) || !Array.isArray(preview.supplierSummary.unmatched)) {
      throw new Error('采购导入预览响应不完整，请重新选择文件并预览。')
    }
    return { preview: preview as unknown as Preview }
  }
  if (value.result !== undefined) {
    if (!isObject(value.result) || !Number.isFinite(value.result.createdCount) || !Number.isFinite(value.result.updatedCount) || !Number.isFinite(value.result.skippedCount) || !Number.isFinite(value.result.failedCount)) {
      throw new Error('采购导入结果响应不完整，请重新提交或关闭导入。')
    }
    return { result: value.result as unknown as ImportStats }
  }
  throw new Error('采购导入响应缺少预览或提交结果，请重新操作。')
}

const steps = ['选择文件', '解析预览', '校验确认', '入库'] as const
const maximumImportFileBytes = 10 * 1024 * 1024
const supplierMatchScope = isDesktopRuntime() ? '本机已有合作供应商' : '组织合作中供应商'

/** 统一校验选择器与拖放文件，避免桌面和浏览器入口产生不同的文件边界。 */
function importFileError(candidate: File): string | null {
  const extension = candidate.name.split('.').at(-1)?.toLocaleLowerCase()
  if (extension !== 'xlsx' && extension !== 'csv') return '文件格式不受支持，请选择 .xlsx 或 .csv 文件。'
  if (candidate.size > maximumImportFileBytes) return '文件超过 10 MB 上限，请压缩文件或拆分后重试。'
  if (candidate.size === 0) return '文件为空，请选择含有订单数据的 .xlsx 或 .csv 文件。'
  return null
}

/** 将解析器稳定错误码转换为面向操作人员的中文说明；未映射的行级错误回退为“数据校验失败”。 */
const importErrorLabels: Record<string, string> = {
  duplicate_external_line_identity: '订单行标识重复',
  order_item_count_mismatch: '商品行数与订单商品数不一致',
  order_goods_total_mismatch: '商品金额与订单汇总金额不一致',
  invalid_quantity: '数量列为空或非法',
  invalid_unit_price: '单价列为空或非法',
  missing_external_line_identity: '缺少 Offer ID / SKU ID',
  invalid_external_line_identity: 'Offer ID / SKU ID 格式非法',
  invalid_product_title: '货品标题缺失或超长',
  invalid_supplier_name: '供应商名称缺失或超长',
  missing_external_order_id: '缺少订单编号',
  invalid_date: '日期格式非法',
  numeric_identifier_precision_loss: '订单号/Offer ID/SKU ID 为超长纯数字，请将单元格设为文本后重试',
  missing_external_line_detail: '无商品明细（可能为退货/退款订单或导出残行），已跳过',
  invalid_goods_total: '货品总价列为空或非法',
  invalid_shipping_fee: '运费列格式非法',
  invalid_seller_adjustment: '涨价或折扣列格式非法',
  invalid_paid_total: '实付款列为空或非法',
  invalid_cell_value: '单元格数值非法',
  formula_cell_not_supported: '单元格包含公式，请改为文本或数值后重试',
  invalid_line_goods_net: '行金额拆分失败',
  invalid_file_size: '文件为空或超过 10 MB',
  invalid_xlsx_signature: 'XLSX 文件头非法或文件已损坏',
  invalid_xlsx_archive: 'XLSX 压缩包结构非法',
  xlsx_archive_expansion_limit: 'XLSX 压缩包展开过大或压缩比异常',
  invalid_sheet_shape: '表格行列数不符合 1688 导出格式',
  invalid_1688_headers: '缺少或无法识别 1688 标准表头',
  missing_worksheet: '文件中没有工作表',
  empty_import_file: '文件没有数据行',
  unsupported_csv_encoding: 'CSV 编码不受支持，请使用 UTF-8 或 GB18030',
  unsupported_file_type: '仅支持 .xlsx 或 .csv 文件',
  invalid_csv_quotes: 'CSV 引号格式非法',
  procurement_import_too_large: '文件超过 10 MB 上限',
  procurement_import_invalid_file: '文件格式或结构不符合导入要求',
  procurement_import_invalid_form: '上传表单格式非法，请重新选择文件',
  procurement_import_file_required: '请选择要导入的 1688 订单文件',
  request_too_large: '上传内容过大',
}

/** 供应商匹配与创建请求的稳定错误码说明，避免把内部错误直接展示给操作人员。 */
const supplierErrorLabels: Record<string, string> = {
  catalog_supplier_name_conflict: '供应商名称与现有档案冲突（含已停用或名称大小写不同的记录），未创建供应商，请调整供应商主数据或取消勾选后重试。',
  procurement_supplier_migration_required: '供应商关联数据库迁移尚未应用，暂不能新建并关联供应商。',
  invalid_procurement_supplier_selection: '未匹配供应商选择无效，请重新预览后再提交。',
  not_authorized: '当前工作区未向你开放所需操作权限。',
}

/** 采购导入工作台分步呈现解析预览、供应商匹配确认与提交 API；错误行不会进入可入库集合。 */
export function ProcurementImportFeature({ organizationId, canCreateSupplier, showQueueReturn, onReturnToQueue, onBusyChange, onImportCommitted, onClose }: {
  organizationId: string
  canCreateSupplier: boolean
  showQueueReturn: boolean
  onReturnToQueue: () => void
  onBusyChange: (busy: boolean) => void
  onImportCommitted: (stats: ImportStats & { missingExternalLineDetailCount: number }) => Promise<void>
  onClose: () => void
}) {
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [step, setStep] = useState(0)
  const [confirmed, setConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [noticeError, setNoticeError] = useState(false)
  const [committed, setCommitted] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [selectedSupplierNames, setSelectedSupplierNames] = useState<string[]>([])
  const [unmatchedDialogOpen, setUnmatchedDialogOpen] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const noticeSummary = useRef<HTMLDivElement>(null)
  const busyRef = useRef(false)

  /** 校验文件后统一更新选择状态，并清除上一次解析结果。 */
  function chooseFile(candidate: File | null) {
    setPreview(null)
    resetSupplierSelection()
    setConfirmed(false)
    setStep(0)
    setCommitted(false)
    if (!candidate) {
      setFile(null)
      setNotice('')
      setNoticeError(false)
      return
    }
    const error = importFileError(candidate)
    setFile(error ? null : candidate)
    setNotice(error ?? '')
    setNoticeError(Boolean(error))
  }

  useEffect(() => {
    if (noticeError) noticeSummary.current?.focus()
  }, [noticeError, notice])

  function resetSupplierSelection() {
    setSelectedSupplierNames([])
    setUnmatchedDialogOpen(false)
  }

  /** 打开未匹配供应商确认弹层时默认全选可创建项，用户可逐项取消或整体取消。 */
  function openUnmatchedDialog() {
    if (!preview || !canCreateSupplier || busy) return
    setSelectedSupplierNames(preview.supplierSummary.unmatched.map((item) => item.name))
    setUnmatchedDialogOpen(true)
  }

  /** 进入校验确认步骤时若存在未匹配名称，立即弹出供应商新建确认对话。 */
  function goToConfirmation() {
    if (!preview) return
    setStep(2)
    const unmatched = preview.supplierSummary.unmatched
    if (unmatched.length > 0) {
      setSelectedSupplierNames(canCreateSupplier ? unmatched.map((item) => item.name) : [])
      setUnmatchedDialogOpen(true)
    }
  }

  /** 预览和正式提交分别调用已上线的导入 API，服务端仍重新校验文件与供应商选择。 */
  async function upload(path: 'import-preview' | 'import') {
    if (!file || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    onBusyChange(true)
    setNotice('')
    setNoticeError(false)
    try {
      const body = new FormData()
      body.set('file', file)
      if (path === 'import' && selectedSupplierNames.length > 0) {
        body.set('createSupplierNames', JSON.stringify(selectedSupplierNames))
      }
      if (path === 'import' && preview) {
        body.set('matchedSupplierNames', JSON.stringify(preview.supplierSummary.matched.map((item) => item.name)))
        body.set('unmatchedSupplierNames', JSON.stringify(preview.supplierSummary.unmatched.map((item) => item.name)))
      }
      const response = await fetch(`/api/organizations/${organizationId}/procurement/${path}`, { method: 'POST', body, credentials: 'same-origin' })
      const result = importResponse(await response.json() as unknown)
      if (!response.ok) {
        const code = result.error || ''
        // 同时保留导入稳定错误码中文映射与供应商操作错误说明。
        throw new Error(importErrorLabels[code] ?? supplierErrorLabels[code] ?? (code || '采购导入请求失败。'))
      }
      if (result.preview) {
        setPreview(result.preview)
        resetSupplierSelection()
        setStep(1)
      }
      if (result.result) {
        const summary = result.result.supplierSummary ?? { matchedSupplierCount: 0, createdSuppliers: [], linkedOrderCount: 0, unlinkedSupplierNames: [], supplierLinkAvailable: false }
        const supplierNotes: string[] = []
        if (summary?.supplierLinkAvailable) {
          if (summary.matchedSupplierCount > 0) supplierNotes.push(`已关联 ${summary.matchedSupplierCount} 家供应商`)
          if (summary.createdSuppliers.length > 0) supplierNotes.push(`新建 ${summary.createdSuppliers.length} 家供应商（${summary.createdSuppliers.map((supplier) => supplier.name).join('、')}）`)
          if (summary.linkedOrderCount > 0) supplierNotes.push(`关联 ${summary.linkedOrderCount} 笔采购订单`)
          if (summary.unlinkedSupplierNames.length > 0) supplierNotes.push(`${summary.unlinkedSupplierNames.length} 家未匹配供应商仅保留名称快照`)
        }
        setCommitted(true)
        setNotice(`入库完成：新增 ${result.result.createdCount} 行、更新 ${result.result.updatedCount} 行、重复跳过 ${result.result.skippedCount} 行、失败 ${result.result.failedCount} 行。${result.result.skippedClosedOrders?.length ? `跳过交易关闭订单 ${result.result.skippedClosedOrders.join('、')}。` : ''}${result.result.warnings?.length ? `疑似部分退款订单 ${result.result.warnings.map((warning) => warning.externalOrderId).join('、')}，请人工核查。` : ''}${supplierNotes.length > 0 ? `${supplierNotes.join('；')}。` : ''}`)
        setStep(3)
        window.dispatchEvent(new CustomEvent('sellyond:suppliers-updated', { detail: { organizationId } }))
        // 入库接口沿用同一稳定错误码列表，前端换算无商品明细行数供结果反馈单独提示。
        await onImportCommitted({
          createdCount: result.result.createdCount,
          updatedCount: result.result.updatedCount,
          skippedCount: result.result.skippedCount,
          skippedClosedCount: result.result.skippedClosedCount ?? result.result.skippedClosedOrders?.length ?? 0,
          failedCount: result.result.failedCount,
          supplierSummary: summary,
          missingExternalLineDetailCount: countMissingExternalLineDetail(result.result.errors ?? []),
        })
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '采购导入请求失败。')
      setNoticeError(true)
      setCommitted(false)
      if (path === 'import') setStep(3)
    } finally {
      busyRef.current = false
      setBusy(false)
      onBusyChange(false)
    }
  }

  const unmatchedSuppliers = preview?.supplierSummary.unmatched ?? []
  const allUnmatchedSelected = unmatchedSuppliers.length > 0 && unmatchedSuppliers.every((item) => selectedSupplierNames.includes(item.name))
  const missingExternalLineDetailCount = preview ? countMissingExternalLineDetail(preview.errors) : 0

  return <ProcurementImportErrorBoundary onClose={onClose}><section className="flex min-h-0 flex-1 flex-col" data-testid="procurement-import-workbench">
    <DialogHeader className="shrink-0 flex-row items-center justify-between gap-3 pr-20 max-sm:flex-wrap"><div className="min-w-0"><DialogTitle>导入 1688 订单</DialogTitle><DialogDescription className="text-xs text-muted-foreground">支持 XLSX 与 CSV，单文件不超过 10 MB。确认入库只保存订单来源快照，不会自动收货或生成成本流水。</DialogDescription></div>{showQueueReturn && <Button type="button" size="compact" variant="outline" className="mr-8 shrink-0" disabled={busy} onClick={onReturnToQueue}>返回待判定清单</Button>}</DialogHeader>
    <DialogPanel className="min-h-0 flex-1 overflow-y-auto" data-testid="procurement-import-panel">
      <div className="grid gap-4">
        <ol aria-label="导入步骤" className="grid shrink-0 grid-cols-2 gap-2 sm:grid-cols-4" data-testid="procurement-import-steps">
          {steps.map((label, index) => {
            const complete = index < step || (index === 3 && step === 3 && Boolean(notice) && !busy)
            const active = index === step && !complete
            return <li key={label} aria-current={active ? 'step' : undefined} data-state={complete ? 'complete' : active ? 'active' : 'upcoming'} className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs sm:text-sm ${complete ? 'border-success/36 bg-success/5' : active ? 'border-foreground/40 bg-muted font-semibold' : 'bg-muted/16 text-muted-foreground'}`}>
              <span className="whitespace-nowrap">{index + 1}. {label}</span>{complete ? <Badge variant="success">已完成</Badge> : <span className="whitespace-nowrap text-muted-foreground">{active ? '进行中' : '待开始'}</span>}
            </li>
          })}
        </ol>
        {step === 0 && <div className="grid gap-4">
          <label htmlFor="procurement-import-file" data-testid="procurement-import-dropzone" data-dragging={dragging} className={`grid cursor-pointer place-content-center gap-2 rounded-xl border border-dashed px-5 py-9 text-center ${dragging ? 'bg-accent' : ''}`}
            onDragEnter={(event) => { event.preventDefault(); setDragging(true) }} onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDragging(true) }} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false) }} onDrop={(event) => { event.preventDefault(); setDragging(false); chooseFile(event.dataTransfer.files[0] ?? null) }}>
            <strong className="text-base font-semibold">选择或拖入 1688 买家订单导出文件</strong>
            <span className="justify-self-center"><Button type="button" variant="outline" onClick={(event) => { event.preventDefault(); fileInput.current?.click() }}>选择文件 (.xlsx / .csv)</Button></span>
            <span className="text-xs text-muted-foreground">{file ? `已选择：${file.name} · ${(file.size / 1024).toFixed(1)} KB` : '也可以将文件拖放到此处'}</span>
            <input ref={fileInput} id="procurement-import-file" className="sr-only" aria-label="1688 订单文件" type="file" accept=".xlsx,.csv" onChange={(event) => chooseFile(event.target.files?.[0] ?? null)}/>
          </label>
          {noticeError && <Alert role="alert" variant="error" data-testid="procurement-import-file-error"><AlertDescription>{notice}</AlertDescription></Alert>}
        </div>}

        {step === 1 && preview && <div className="grid gap-4" data-testid="procurement-import-summary" aria-live="polite">
          {(preview.warnings.length > 0 || preview.skippedClosedOrders.length > 0) && <Alert variant="warning"><AlertTitle>来源订单需要注意</AlertTitle><AlertDescription>{preview.skippedClosedOrders.length > 0 && <p>已跳过 {preview.skippedClosedOrders.length} 笔交易关闭订单：{preview.skippedClosedOrders.join('、')}</p>}{preview.warnings.map((warning) => warning.code === 'closed_order_has_received_lines_manual_review' ? <p key={warning.code}>有 {warning.diffAmount} 笔已有实收的交易关闭订单保留原状态，需人工核查。</p> : <p key={warning.externalOrderId}>订单 {warning.externalOrderId} 疑似部分退款，差额 {formatProcurementAmount(warning.diffAmount)}，请人工核查。</p>)}</AlertDescription></Alert>}
          <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="m-0 font-semibold">解析预览</h2><div className="flex flex-wrap gap-2"><Badge variant="secondary" className="tabular-nums">共 {preview.rowCount} 行</Badge><Badge variant="success" className="tabular-nums">可导入 {preview.validCount} 行</Badge><Badge variant="warning" className="tabular-nums">异常隔离 {preview.failedCount} 行</Badge></div></div>
          <Alert variant="warning" data-testid="procurement-source-fields-warning"><AlertDescription>{preview.sourceSnapshotNotice}</AlertDescription></Alert>
          <div className="flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-xs" data-testid="procurement-supplier-match-summary">
            <strong className="text-sm">供应商匹配</strong>
            <Badge variant={preview.supplierSummary.matched.length === 0 ? 'secondary' : preview.supplierSummary.unmatched.length > 0 ? 'warning' : 'success'} className="tabular-nums">已匹配 {preview.supplierSummary.matched.length} 家</Badge>
            <Badge variant={preview.supplierSummary.unmatched.length > 0 ? 'warning' : 'secondary'} className="tabular-nums">未匹配 {preview.supplierSummary.unmatched.length} 家</Badge>
            {preview.supplierSummary.matched.map((item) => <span key={item.name} className="text-muted-foreground">已匹配供应商 {item.name}（{item.supplierCode}）· {item.orderCount} 笔订单 / {item.lineCount} 行</span>)}
            {preview.supplierSummary.unmatched.length > 0 && <span className="text-muted-foreground">未匹配：{preview.supplierSummary.unmatched.map((item) => `${item.name}（${item.orderCount} 笔订单 / ${item.lineCount} 行）`).join('、')}</span>}
          </div>
          {preview.errors.length > 0 && <section aria-label="错误行隔离" className="mb-3"><Alert variant="warning" className="max-h-32 overflow-y-auto">
            <div><AlertTitle>错误行已隔离（不会进入可入库集合）</AlertTitle><AlertDescription>{missingExternalLineDetailCount > 0 && <p className="mb-1 font-medium" data-testid="procurement-import-missing-line-detail-notice">{missingExternalLineDetailNotice(missingExternalLineDetailCount)}</p>}<ul tabIndex={-1} className="flex flex-wrap gap-x-3 gap-y-1">{preview.errors.map((error) => <li key={`${error.rowNumber}-${error.code}`} className="whitespace-nowrap">第 {error.rowNumber} 行：{importErrorLabels[error.code] ?? '数据校验失败'}</li>)}</ul></AlertDescription></div>
          </Alert></section>}
          {preview.lines.length > 0 ? <div className="max-h-[290px] overflow-auto rounded-lg border"><Table className="min-w-[940px]" data-testid="procurement-import-preview-table">
            <TableHeader className="sticky top-0 z-10"><TableRow><TableHead>行号</TableHead><TableHead>1688 订单号</TableHead><TableHead>供应商</TableHead><TableHead>商品与规格</TableHead><TableHead className="text-right">订购数量</TableHead><TableHead className="text-right">折后行额</TableHead><TableHead className="text-right">运费</TableHead></TableRow></TableHeader>
            <TableBody>{preview.lines.slice(0, 100).map((line) => <TableRow key={line.externalLineId} data-supplier-matched={line.matchedSupplierId ? 'true' : 'false'}><TableCell>{line.rowNumber}</TableCell><TableCell>{line.externalOrderId}</TableCell><TableCell data-testid="procurement-preview-supplier-cell" className="w-[180px] min-w-0 max-w-full overflow-hidden whitespace-normal"><div className="grid w-full min-w-0 max-w-full gap-1 overflow-hidden"><span className="truncate" title={line.supplierName}>{line.supplierName}</span>{line.matchedSupplierId ? <Badge variant="success" className="w-fit min-w-0 max-w-full overflow-hidden text-ellipsis whitespace-nowrap text-xs" title={`已匹配供应商 ${line.matchedSupplierName ?? line.supplierName}（供应商编码 ${line.matchedSupplierCode ?? ''}）`}>已匹配</Badge> : <Badge variant="warning" className="w-fit min-w-0 max-w-full overflow-hidden text-ellipsis whitespace-nowrap text-xs" title={`未匹配供应商 ${line.supplierName}`}>未匹配</Badge>}</div></TableCell><TableCell data-testid="procurement-preview-product-cell" className="min-w-0 max-w-full overflow-hidden whitespace-normal"><div>{line.productTitle}</div>{line.specText && <Badge variant="secondary" className="mt-1">{line.specText}</Badge>}</TableCell><TableCell className="text-right tabular-nums" title={`精确数量：${line.orderedQty}`}>{formatProcurementQuantity(line.orderedQty)} {line.unitCode || '件'}</TableCell><TableCell className="text-right tabular-nums" title={`精确金额：${line.lineGoodsAmountNet}`}>{formatProcurementAmount(line.lineGoodsAmountNet)}</TableCell><TableCell className="text-right tabular-nums" title={`精确金额：${line.shippingFeeAmount}`}>{formatProcurementAmount(line.shippingFeeAmount)}</TableCell></TableRow>)}</TableBody>
          </Table></div> : <Empty><EmptyHeader><EmptyTitle>没有可导入的订单行</EmptyTitle><EmptyDescription>检查文件格式或修复行错误后重新预览。</EmptyDescription></EmptyHeader></Empty>}
          {preview.lines.length > 100 && <p>预览最多显示 100 行；服务端仍会校验文件中的全部 {preview.lines.length} 行。</p>}
        </div>}

        {step === 2 && preview && <section className="grid gap-4" data-testid="procurement-import-confirmation">
          <div><h2 className="font-semibold">校验确认</h2><p>将入库 {preview.validCount} 行采购来源快照；{preview.failedCount} 行错误记录会保留在导入结果中并排除在订单数据之外。</p><p>行级用途仍为“待判定”，此步骤不绑定 SKU、不确认收货，也不生成成本流水。</p></div>
          <div className="grid gap-3 rounded-xl border p-4" data-testid="procurement-supplier-confirm-section">
            <div><strong>供应商匹配确认</strong><p className="mt-1 text-sm text-muted-foreground">按名称去除首尾空白后与{supplierMatchScope}精确匹配（区分大小写）。已匹配供应商会自动关联到导入订单；未匹配名称仅在确认新建后创建供应商并关联。</p></div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={preview.supplierSummary.matched.length === 0 ? 'secondary' : preview.supplierSummary.unmatched.length > 0 ? 'warning' : 'success'} className="tabular-nums">已匹配 {preview.supplierSummary.matched.length} 家</Badge>
              {preview.supplierSummary.matched.map((item) => <span key={item.name} className="text-xs text-muted-foreground">已匹配供应商 {item.name}（{item.supplierCode}）</span>)}
            </div>
            {unmatchedSuppliers.length > 0 ? <>
              <div className="flex flex-wrap items-center gap-2"><Badge variant="warning" className="tabular-nums">未匹配 {unmatchedSuppliers.length} 家</Badge><span className="text-xs text-muted-foreground">共 {unmatchedSuppliers.reduce((total, item) => total + item.orderCount, 0)} 笔订单 / {unmatchedSuppliers.reduce((total, item) => total + item.lineCount, 0)} 行</span></div>
              {!canCreateSupplier ? <Alert variant="warning" data-testid="procurement-supplier-no-permission"><AlertDescription>{isDesktopRuntime() ? '当前桌面工作区没有新建供应商权限' : '当前组织未向你开放 catalog.edit 能力'}，未匹配供应商名称将仅保留来源快照。</AlertDescription></Alert> : <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="compact" variant="outline" disabled={busy} onClick={openUnmatchedDialog}>{selectedSupplierNames.length > 0 ? `调整未匹配供应商（${unmatchedSuppliers.length}）` : `处理未匹配供应商（${unmatchedSuppliers.length}）`}</Button>
                {selectedSupplierNames.length > 0 ? <Badge variant="success">将新建 {selectedSupplierNames.length} 家并关联</Badge> : <Badge variant="secondary">仅保留名称快照</Badge>}
              </div>}
            </> : <Badge variant="success">全部供应商已精确匹配</Badge>}
          </div>
          <label htmlFor="procurement-import-confirm" className="flex cursor-pointer items-start gap-3 rounded-xl border p-4"><Checkbox id="procurement-import-confirm" aria-label="确认采购导入内容" checked={confirmed} onCheckedChange={(checked) => setConfirmed(checked === true)}/><span><strong>我已检查预览和隔离错误行</strong><span className="mt-1 block text-sm text-muted-foreground">{isDesktopRuntime() ? '确认将可导入行写入本机；不会绑定 SKU、收货或生成成本流水。' : '确认将可导入行写入当前组织；不会绑定 SKU、收货或生成成本流水。'}</span></span></label>
        </section>}

        {step === 3 && preview && <section className="grid gap-4" data-testid="procurement-import-commit">
          <div><h2 className="font-semibold">入库</h2><p>即将保存 {preview.validCount} 行有效快照。重复行按幂等规则跳过。</p></div>
          {notice && <div ref={noticeError ? noticeSummary : undefined} role={noticeError ? 'alert' : 'status'} tabIndex={noticeError ? -1 : undefined}><Alert variant={noticeError ? 'error' : 'success'}><AlertTitle>{noticeError ? '采购快照提交失败' : '采购快照已提交'}</AlertTitle><AlertDescription>{notice}</AlertDescription></Alert></div>}
        </section>}
        {notice && step !== 3 && <div ref={noticeError ? noticeSummary : undefined} role={noticeError ? 'alert' : 'status'} tabIndex={noticeError ? -1 : undefined}>{notice}</div>}
      </div>
    </DialogPanel>
    <DialogFooter className="shrink-0 max-sm:flex-col" data-testid="procurement-import-dialog-footer">
      <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center">
        <div className="flex flex-col-reverse gap-2 sm:flex-row">
          {!(step === 3 && committed) && <Button type="button" variant="outline" disabled={busy} onClick={step === 0 ? onClose : () => { setStep(Math.max(0, step - 1)); setNotice(''); setNoticeError(false); if (step - 1 < 2) resetSupplierSelection() }}>{step === 0 ? '取消' : '上一步'}</Button>}
          {step === 0 && <Button type="button" disabled={!file || busy} onClick={() => void upload('import-preview')}>{busy ? '正在解析…' : '校验并预览'}</Button>}
          {step === 1 && <Button type="button" disabled={!preview?.validCount || busy} onClick={goToConfirmation}>继续校验确认</Button>}
          {step === 2 && <Button type="button" disabled={!confirmed || busy} onClick={() => setStep(3)}>进入入库</Button>}
          {step === 3 && !committed && <Button type="button" disabled={!confirmed || busy} onClick={() => void upload('import')}>{busy ? '正在入库…' : '确认导入快照'}</Button>}
        </div>
        <span className="text-xs text-muted-foreground sm:order-first sm:me-auto">{step === 0 ? '步骤 1 / 4：上传后将先执行格式与金额拆算预览' : step === 1 ? '步骤 2 / 4：已识别 1688 平台隐含优惠并按实付款拆算净额' : step === 2 ? '步骤 3 / 4：确认后仅保存采购来源快照' : '步骤 4 / 4：快照已提交，可关闭窗口或开始新导入'}</span>
      </div>
    </DialogFooter>

    <Dialog open={unmatchedDialogOpen} disablePointerDismissal onOpenChange={(open) => {
      if (busy) return
      setUnmatchedDialogOpen(open)
      if (!open) setSelectedSupplierNames([])
    }}>
      <DialogPopup data-testid="procurement-unmatched-suppliers-dialog" portalProps={{ style: { position: 'relative', zIndex: 60 } }} className="w-[min(720px,calc(100vw-2rem))] max-sm:w-[calc(100vw-16px)] max-h-[min(86dvh,48rem)] max-w-none rounded-[14px] procurement-supplier-match-dialog" closeProps={{ 'aria-label': '关闭未匹配供应商确认' }}>
        <DialogHeader className="pr-16">
          <DialogTitle>未匹配供应商确认</DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">以下名称未在{supplierMatchScope}中精确匹配。勾选并确认后将按现有供应商编码规则新建档案并自动关联；未勾选、取消或关闭弹层时仅保留供应商名称快照，不创建也不关联。</DialogDescription>
        </DialogHeader>
        <DialogPanel className="min-h-0 flex-1 overflow-y-auto" data-testid="procurement-unmatched-suppliers-panel">
          {unmatchedSuppliers.length === 0 ? <p className="text-sm text-muted-foreground">没有未匹配的供应商。</p> : <>
            {!canCreateSupplier && <Alert variant="warning" className="mb-3"><AlertDescription>{isDesktopRuntime() ? '当前桌面工作区没有新建供应商权限' : '当前组织未向你开放 catalog.edit 能力'}；本次仅保留名称快照。</AlertDescription></Alert>}
            <div className="overflow-x-auto rounded-lg border">
              <Table className="min-w-[440px]" data-testid="procurement-unmatched-suppliers-table">
                <TableHeader className="sticky top-0 z-10"><TableRow>
                  {canCreateSupplier && <TableHead className="w-12"><Checkbox aria-label="全选未匹配供应商" checked={allUnmatchedSelected} indeterminate={!allUnmatchedSelected && selectedSupplierNames.length > 0} disabled={busy} onCheckedChange={(checked) => setSelectedSupplierNames(checked === true ? unmatchedSuppliers.map((item) => item.name) : [])}/></TableHead>}
                  <TableHead>供应商名称</TableHead><TableHead className="text-right">订单数</TableHead><TableHead className="text-right">行数</TableHead>
                </TableRow></TableHeader>
                <TableBody>{unmatchedSuppliers.map((item) => {
                  const checked = selectedSupplierNames.includes(item.name)
                  return <TableRow key={item.name} data-testid="procurement-unmatched-supplier-row" data-supplier-name={item.name} data-state={checked ? 'selected' : undefined}>
                    {canCreateSupplier && <TableCell><Checkbox aria-label={`新建供应商 ${item.name}`} checked={checked} disabled={busy} onCheckedChange={(next) => setSelectedSupplierNames((current) => next === true ? [...new Set([...current, item.name])] : current.filter((name) => name !== item.name))}/></TableCell>}
                    <TableCell className="whitespace-normal"><strong className="break-all">{item.name}</strong></TableCell>
                    <TableCell className="text-right tabular-nums">{item.orderCount}</TableCell>
                    <TableCell className="text-right tabular-nums">{item.lineCount}</TableCell>
                  </TableRow>
                })}</TableBody>
              </Table>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">新建供应商将自动生成 supplier_code，来源平台记录为 1688；不会补写收货、成本或报价数据。</p>
          </>}
        </DialogPanel>
        <DialogFooter className="flex-wrap max-sm:flex-col">
          <Button type="button" variant="outline" disabled={busy} onClick={() => { setSelectedSupplierNames([]); setUnmatchedDialogOpen(false) }}>暂不创建，仅保留名称快照</Button>
          {canCreateSupplier && unmatchedSuppliers.length > 0 && <Button type="button" disabled={busy || selectedSupplierNames.length === 0} onClick={() => setUnmatchedDialogOpen(false)}>{busy ? '正在处理…' : `确认创建并关联所选（${selectedSupplierNames.length}）`}</Button>}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  </section></ProcurementImportErrorBoundary>
}
