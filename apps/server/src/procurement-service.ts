import { createHash } from 'node:crypto'
import { AppError, publicError } from './errors.js'
import type { Database, Queryable } from './db.js'
import { CapabilityService } from './capability-service.js'
import type { CatalogService } from './catalog-service.js'
import type { ProcurementSkuCandidate } from './types.js'
import { parseProcurementImport, PROCUREMENT_IMPORT_MAX_BYTES, type ProcurementImportLine } from './procurement-import-parser.js'
import { projectProcurementSourceState } from './procurement-source-state.js'

export type { ProcurementSkuCandidate } from './types.js'

const SKU_SIMILARITY_CANDIDATE_LIMIT = 8
const SKU_SIMILARITY_MAX_PER_PRODUCT = 3
const SKU_SEARCH_MAX_TERMS = 5

const fileFailureCodes = new Set([
  'invalid_file_size', 'invalid_xlsx_signature', 'invalid_xlsx_archive', 'xlsx_archive_expansion_limit',
  'invalid_sheet_shape', 'invalid_1688_headers', 'missing_worksheet', 'empty_import_file',
  'unsupported_csv_encoding', 'unsupported_file_type', 'invalid_csv_quotes',
])

const PROCUREMENT_PURPOSES = new Set(['unclassified', 'cross_border_stock', 'gift', 'consumable', 'personal_use'])
const PROCUREMENT_LIST_FILTERS = new Set(['all', 'unclassified', 'pending_sku', 'in_transit', 'received', 'successful', 'closed'])

type ProcurementOrderFilters = { filter: string; page: number; pageSize: number; query: string; dateFrom: string; dateTo: string; productAttribute: string }
type MatchedSupplier = { id: string; supplierCode: string; name: string }
type SupplierPreviewSummary = {
  matched: Array<{ name: string; supplierId: string; supplierCode: string; orderCount: number; lineCount: number }>
  unmatched: Array<{ name: string; orderCount: number; lineCount: number }>
}
type ImportSupplierSummary = {
  matchedSupplierCount: number
  createdSuppliers: Array<{ id: string; supplierCode: string; name: string }>
  unlinkedSupplierNames: string[]
  supplierLinkAvailable: boolean
}

/** 仅去除首尾空白，不做大小写或全半角归一，保持与现有供应商名称精确匹配口径一致。 */
function trimmedSupplierName(value: string) {
  return value.trim()
}

/** 按导入文件中的有效行汇总供应商名称、订单数和行数；名称保持原样去重。 */
function collectSupplierStats(lines: ProcurementImportLine[]) {
  const stats = new Map<string, { name: string; orderIds: Set<string>; lineCount: number }>()
  for (const line of lines) {
    const name = trimmedSupplierName(line.supplierName)
    if (!name) continue
    const entry = stats.get(name) ?? { name, orderIds: new Set<string>(), lineCount: 0 }
    entry.orderIds.add(line.externalOrderId)
    entry.lineCount += 1
    stats.set(name, entry)
  }
  return stats
}

/** 导入请求中的新建供应商选择必须是去重后的非空名称列表，服务端仍会复核属于该文件未匹配项。 */
function normalizeSupplierSelection(value: unknown) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 2000) throw new AppError('invalid_procurement_supplier_selection', 400)
  const names: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') throw new AppError('invalid_procurement_supplier_selection', 400)
    const name = trimmedSupplierName(item)
    if (!name || name.length > 200 || seen.has(name)) throw new AppError('invalid_procurement_supplier_selection', 400)
    seen.add(name)
    names.push(name)
  }
  return names
}

function dateOnly(value: Date) { return value.toISOString().slice(0, 10) }

function defaultProcurementDateRange() {
  const end = new Date()
  const start = new Date(end)
  start.setUTCDate(start.getUTCDate() - 90)
  return { dateFrom: dateOnly(start), dateTo: dateOnly(end) }
}

function isCalendarDate(value: string) {
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0,10) === value
}

async function parseFile(fileName: string, bytes: Uint8Array) {
  try {
    return await parseProcurementImport(fileName, bytes)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message === 'invalid_file_size' && bytes.byteLength > PROCUREMENT_IMPORT_MAX_BYTES) {
      throw new AppError('procurement_import_too_large', 413)
    }
    throw new AppError(fileFailureCodes.has(message) ? message : 'procurement_import_invalid_file', 400)
  }
}

/** 1688 快照导入只维护订单来源快照，绝不调用收货或成本账本写入路径。 */
export class ProcurementService {
  constructor(private readonly database: Database, private readonly capabilities: CapabilityService, private readonly catalog?: CatalogService) {}

  /** 按组织分页查询主列表或用途队列；来源收货字段在迁移未应用时投影为未知。 */
  async listOrders(userId: string, organizationId: string, options: Partial<ProcurementOrderFilters>) {
    await this.capabilities.require(userId, organizationId, 'purchase.view')
    const selectedFilter = PROCUREMENT_LIST_FILTERS.has(String(options.filter)) ? String(options.filter) : 'all'
    const page = Number.isSafeInteger(options.page) && Number(options.page) > 0 ? Number(options.page) : 1
    const pageSize = [10, 20, 50, 100].includes(Number(options.pageSize)) ? Number(options.pageSize) : 50
    const defaults = defaultProcurementDateRange()
    const dateFrom = options.dateFrom ?? defaults.dateFrom
    const dateTo = options.dateTo ?? defaults.dateTo
    if (!isCalendarDate(dateFrom) || !isCalendarDate(dateTo) || dateFrom > dateTo) throw new AppError('invalid_procurement_date_range',400)
    const query = String(options.query ?? '').trim().slice(0,120)
    const productAttribute = ['cross_border_stock', 'gift', 'consumable', 'personal_use'].includes(String(options.productAttribute)) ? String(options.productAttribute) : 'all'
    // 日期筛选显式保留没有订单创建时间的记录，再由排序窗口统一置于末尾；列表、计数与摘要必须共用同一条件。
    const commonWhere = `and ($3::text='' or concat_ws(' ',order_code,external_order_id,supplier_name_snapshot,product_title,external_spec_text,external_supplier_sku_code,external_model,external_product_id,external_sku_id,logistics_company,tracking_number,tracking_number_line,sku_code,linked_product_name) ilike '%'||$3||'%')
       and (ordered_at is null or ordered_at::date between $4::date and $5::date)
       and ($6::text='all' or purpose=$6::text)`
    const mappingSchema = await this.database.query<{present:boolean}>(`select exists(select 1 from information_schema.columns where table_schema='sellyond' and table_name='procurement_order_lines' and column_name='sku_link_status') present`)
    const sourceSchema = await this.database.query<{present:boolean}>(`select count(*)=5 as present from information_schema.columns where table_schema='sellyond' and table_name='procurement_order_lines' and column_name in ('source_is_received','source_is_returned','source_returned_qty','source_receipt_status','source_return_status')`)
    const sourceStateSelect = sourceSchema.rows[0]?.present
      ? 'l.source_is_received,l.source_is_returned,l.source_returned_qty::text,l.source_receipt_status,l.source_return_status'
      : 'null::boolean source_is_received,null::boolean source_is_returned,null::text source_returned_qty,null::text source_receipt_status,null::text source_return_status'
    const derivedOrderStatus = sourceSchema.rows[0]?.present
      ? `case when o.status='closed' or btrim(o.source_order_status)='交易关闭' or (exists(select 1 from sellyond.procurement_order_lines returned_line where returned_line.organization_id=o.organization_id and returned_line.procurement_order_id=o.id)
          and not exists(select 1 from sellyond.procurement_order_lines open_return where open_return.organization_id=o.organization_id and open_return.procurement_order_id=o.id
            and not coalesce(open_return.source_is_returned is true and (open_return.source_returned_qty>=open_return.ordered_qty
              or lower(normalize(coalesce(open_return.source_return_status,''),NFKC)) in ('full','fully_returned','全部退货','全额退货')),false))) then 'closed' else o.status end`
      : `case when o.status='closed' or btrim(o.source_order_status)='交易关闭' then 'closed' else o.status end`
    const actualReceivedSql = sourceSchema.rows[0]?.present
      ? `case when l.source_is_received is false then 0
          when l.source_is_returned is true and lower(coalesce(l.source_return_status,'')) in ('full','fully_returned','全部退货','全额退货') then 0
          when l.source_is_received is true and l.source_is_returned is not false and l.source_returned_qty is null
            and lower(coalesce(l.source_return_status,'')) not in ('full','fully_returned','全部退货','全额退货') then null
          when l.source_is_received is true then greatest(0,l.ordered_qty::numeric-coalesce(l.source_returned_qty::numeric,0))
          else null::numeric end`
      : 'l.received_good_qty::numeric'
    // 生命周期只按订单头来源状态和内部实收数量判定；来源侧布尔字段仅保留为行数据展示。
    const receivedOrderCondition = `(btrim(o.source_order_status)='已收货' or (
      exists(select 1 from sellyond.procurement_order_lines candidate where candidate.organization_id=o.organization_id and candidate.procurement_order_id=o.id and candidate.purpose='cross_border_stock')
      and not exists(select 1 from sellyond.procurement_order_lines candidate where candidate.organization_id=o.organization_id and candidate.procurement_order_id=o.id and candidate.purpose='cross_border_stock'
        and (candidate.ordered_qty is null or coalesce(candidate.received_good_qty::numeric,0)<candidate.ordered_qty::numeric))))`
    const derivedLifecycleStatus = `case when (${derivedOrderStatus})='closed' then 'closed'
      when btrim(o.source_order_status)='交易成功' then 'successful'
      when ${receivedOrderCondition} then 'received'
      else 'in_transit' end`
    const skuLinkStatusSelect = mappingSchema.rows[0]?.present ? 'l.sku_link_status' : "case when l.purpose='cross_border_stock' then 'unlinked' else 'not_required' end as sku_link_status"
    const skuLinkMethodSelect = mappingSchema.rows[0]?.present ? 'l.sku_link_method' : 'null::text as sku_link_method'
    const result = await this.database.query<{
      id: string; order_id: string; order_code: string; external_order_id: string; supplier_name_snapshot: string; source_order_status: string; lifecycle_status: string;
      source_order_closed: boolean;
      source_platform: string; logistics_company: string | null; tracking_number: string | null; ordered_at: Date | null; paid_at: Date | null;
      seller_adjustment_amount: string; last_import_job_id: string; last_actor_type: string; order_created_at: Date; order_updated_at: Date;
      line_count: string; order_line_ids: string[];
      goods_total_amount: string; shipping_fee_amount: string; implicit_discount_amount: string; paid_total_amount: string;
      status: string; product_title: string; external_product_id: string; external_sku_id: string; external_line_id: string;
      source_row_number: number; line_source_order_status: string; external_spec_text: string | null;
      external_supplier_sku_code: string | null; external_model: string | null; tracking_number_line: string | null;
      unit_code: string | null; unit_price_raw: string; line_goods_amount_raw: string; ordered_qty: string;
      line_goods_amount_net: string; line_last_import_job_id: string; line_created_at: Date; line_updated_at: Date;
      purpose: string; sku_id: string | null; received_good_qty: string;
      sku_link_status: string; sku_link_method: string | null; sku_code: string | null; linked_product_name: string | null;
      suggested_purpose: string | null; updated_at: Date; source_is_received: boolean | null; source_is_returned: boolean | null;
      source_returned_qty: string | null; source_receipt_status: string | null; source_return_status: string | null;
      partial_refund_suspected: boolean; suspected_refund_diff_amount: string | null; source_line_missing: boolean;
      order_rank: number | string | null;
    }>(
      `with scoped as (
         select l.organization_id,l.id, o.id as order_id, o.order_code, o.external_order_id, o.supplier_name_snapshot, o.source_order_status,(o.status='closed') as source_order_closed,${derivedOrderStatus} as status,${derivedLifecycleStatus} as lifecycle_status,
           o.source_platform,o.logistics_company,o.tracking_number,o.ordered_at,o.paid_at,
           o.seller_adjustment_amount::text,o.last_import_job_id::text last_import_job_id,o.last_actor_type,
           o.created_at order_created_at,o.updated_at order_updated_at,
           count(*) over (partition by o.id)::text line_count,
           array_remove(array_agg(case when not l.source_line_missing then l.id::text end) over (partition by o.id),null) order_line_ids,
           o.goods_total_amount::text,o.shipping_fee_amount::text,o.partial_refund_suspected,o.suspected_refund_diff_amount::text,
           o.implicit_discount_amount::text,o.paid_total_amount::text,
           l.external_product_title as product_title, l.external_product_id, l.external_sku_id, l.external_line_id,
           l.source_row_number,l.source_order_status as line_source_order_status,l.external_spec_text,
           l.external_supplier_sku_code,l.external_model,l.tracking_number as tracking_number_line,
           l.unit_code,l.unit_price_raw::text,l.line_goods_amount_raw::text,
           l.last_import_job_id::text line_last_import_job_id,l.created_at line_created_at,l.updated_at line_updated_at,
           l.ordered_qty::text, l.line_goods_amount_net::text, l.purpose, l.sku_id, l.received_good_qty::text,
           l.updated_at,l.source_line_missing,${skuLinkStatusSelect},${skuLinkMethodSelect},linked_sku.sku_code,linked_product.name_zh linked_product_name,${sourceStateSelect},
           (select case when count(distinct prior.purpose)=1 then min(prior.purpose) end from sellyond.procurement_order_lines prior
             join sellyond.procurement_orders prior_order
               on prior_order.organization_id=prior.organization_id and prior_order.id=prior.procurement_order_id
             where prior.organization_id=l.organization_id and prior.id<>l.id
               and prior_order.supplier_name_snapshot=o.supplier_name_snapshot
               and prior.external_product_id=l.external_product_id and prior.external_sku_id=l.external_sku_id
               and prior.purpose in ('cross_border_stock','gift','consumable','personal_use')) as suggested_purpose
         from sellyond.procurement_order_lines l
         join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id
         left join sellyond.skus linked_sku on linked_sku.organization_id=l.organization_id and linked_sku.id=l.sku_id
         left join sellyond.products linked_product on linked_product.organization_id=linked_sku.organization_id and linked_product.id=linked_sku.product_id
         where l.organization_id=$1
       ),
       filtered as (
         select * from scoped
           where ($2::text in ('all','closed') or status<>'closed') and ($2::text='all' or not source_line_missing)
         and (case $2::text
           when 'closed' then status='closed' or btrim(source_order_status)='交易关闭'
           when 'successful' then status<>'closed' and btrim(source_order_status)='交易成功'
           when 'received' then lifecycle_status='received'
           when 'unclassified' then purpose='unclassified'
           when 'pending_sku' then purpose='cross_border_stock' and sku_id is null and status<>'closed'
           when 'in_transit' then purpose='cross_border_stock' and lifecycle_status='in_transit'
             and (ordered_qty is null or coalesce(received_good_qty::numeric,0)<ordered_qty::numeric)
           else true
         end)
         and ($2::text in ('unclassified','closed') or status='closed' or not exists (select 1 from sellyond.procurement_order_lines pending
           where pending.organization_id=scoped.organization_id and pending.procurement_order_id=scoped.order_id and pending.purpose='unclassified'))
         ${commonWhere}
       ),
       ranked_lines as (
         select filtered.*, row_number() over (order by ordered_at desc nulls last, external_order_id desc, updated_at desc, external_line_id) line_rank
         from filtered
       ),
       ranked_orders as (
         select order_id, row_number() over (order by first_line_rank)::int order_rank
         from (
           select order_id, min(line_rank) first_line_rank from ranked_lines group by order_id
         ) order_first
       )
       select ranked_lines.*, ranked_orders.order_rank
       from ranked_lines join ranked_orders on ranked_orders.order_id=ranked_lines.order_id
       order by ranked_lines.line_rank limit $7 offset $8`,
      [organizationId, selectedFilter,query,dateFrom,dateTo,productAttribute,pageSize,(page-1)*pageSize],
    )
    const summary = await this.database.query<{ all_count: string; unclassified_count: string; unclassified_order_count: string; pending_sku_count: string; in_transit_count: string; personal_use_count: string; received_order_count: string; successful_order_count: string; closed_order_count: string; total_count: string; order_count: string; latest_import_at: Date | string | null }>(
      `with scoped as (select l.organization_id,l.procurement_order_id,l.purpose,l.sku_id,l.received_good_qty,l.ordered_qty,
          ${derivedOrderStatus} status,${derivedLifecycleStatus} lifecycle_status,o.source_order_status,o.order_code,o.external_order_id,o.supplier_name_snapshot,o.ordered_at,o.logistics_company,o.tracking_number,
          l.external_product_title product_title,l.external_spec_text,l.external_supplier_sku_code,l.external_model,
          l.external_product_id,l.external_sku_id,l.tracking_number tracking_number_line,
          ${sourceSchema.rows[0]?.present ? 'l.source_is_received,l.source_is_returned,l.source_returned_qty' : 'null::boolean source_is_received,null::boolean source_is_returned,null::numeric source_returned_qty'},
          ${actualReceivedSql} actual_received_qty,
          linked_sku.sku_code,linked_product.name_zh linked_product_name,l.source_line_missing
        from sellyond.procurement_order_lines l join sellyond.procurement_orders o
          on o.organization_id=l.organization_id and o.id=l.procurement_order_id
        left join sellyond.skus linked_sku on linked_sku.organization_id=l.organization_id and linked_sku.id=l.sku_id
        left join sellyond.products linked_product on linked_product.organization_id=linked_sku.organization_id and linked_product.id=linked_sku.product_id
        where l.organization_id=$1), filtered as (select * from scoped where true ${commonWhere}),
       matching as (select * from filtered where ($2::text in ('all','closed') or status<>'closed') and not source_line_missing and case $2::text when 'unclassified' then purpose='unclassified'
           when 'closed' then status='closed' or btrim(source_order_status)='交易关闭'
           when 'successful' then status<>'closed' and btrim(source_order_status)='交易成功'
           when 'received' then lifecycle_status='received'
           when 'pending_sku' then purpose='cross_border_stock' and sku_id is null and status<>'closed'
           and not exists(select 1 from sellyond.procurement_order_lines pending where pending.organization_id=filtered.organization_id and pending.procurement_order_id=filtered.procurement_order_id and pending.purpose='unclassified')
           when 'in_transit' then purpose='cross_border_stock' and lifecycle_status='in_transit'
           and (ordered_qty is null or coalesce(received_good_qty::numeric,0)<ordered_qty::numeric)
           and not exists(select 1 from sellyond.procurement_order_lines pending where pending.organization_id=filtered.organization_id and pending.procurement_order_id=filtered.procurement_order_id and pending.purpose='unclassified')
           when 'all' then status='closed' or (purpose<>'unclassified'
             and not exists(select 1 from sellyond.procurement_order_lines pending where pending.organization_id=filtered.organization_id and pending.procurement_order_id=filtered.procurement_order_id and pending.purpose='unclassified'))
           else purpose<>'unclassified'
             and not exists(select 1 from sellyond.procurement_order_lines pending where pending.organization_id=filtered.organization_id and pending.procurement_order_id=filtered.procurement_order_id and pending.purpose='unclassified') end),
       lifecycle_visible as (select * from filtered where not source_line_missing and
         (status='closed' or not exists(select 1 from sellyond.procurement_order_lines pending where pending.organization_id=filtered.organization_id and pending.procurement_order_id=filtered.procurement_order_id and pending.purpose='unclassified')))
       select count(*) filter (where not source_line_missing and (status='closed' or (purpose<>'unclassified'
           and not exists(select 1 from sellyond.procurement_order_lines pending where pending.organization_id=filtered.organization_id and pending.procurement_order_id=filtered.procurement_order_id and pending.purpose='unclassified'))))::text all_count,
         (select count(*)::text from scoped pending_count where pending_count.purpose='unclassified' and pending_count.status<>'closed' and not pending_count.source_line_missing) unclassified_count,
         (select count(distinct procurement_order_id)::text from scoped pending_orders where pending_orders.purpose='unclassified' and pending_orders.status<>'closed' and not pending_orders.source_line_missing) unclassified_order_count,
         count(*) filter (where purpose='cross_border_stock' and sku_id is null and status<>'closed' and not source_line_missing
           and not exists(select 1 from sellyond.procurement_order_lines pending where pending.organization_id=filtered.organization_id and pending.procurement_order_id=filtered.procurement_order_id and pending.purpose='unclassified'))::text pending_sku_count,
         (select count(distinct procurement_order_id)::text from lifecycle_visible where lifecycle_status='in_transit' and purpose='cross_border_stock'
           and (ordered_qty is null or coalesce(received_good_qty::numeric,0)<ordered_qty::numeric)) in_transit_count,
         (select count(*)::text from matching) total_count,
         (select count(distinct procurement_order_id)::text from matching) order_count,
         count(*) filter (where purpose='personal_use')::text personal_use_count,
         (select count(distinct procurement_order_id)::text from lifecycle_visible where lifecycle_status='received') received_order_count,
         (select count(distinct procurement_order_id)::text from lifecycle_visible where lifecycle_status='successful') successful_order_count,
         (select count(distinct procurement_order_id)::text from lifecycle_visible where lifecycle_status='closed') closed_order_count,
         (select max(created_at) from sellyond.procurement_import_jobs where organization_id=$1) latest_import_at
       from filtered`,
      [organizationId,selectedFilter,query,dateFrom,dateTo,productAttribute],
    )
    const counts = summary.rows[0]
    // 当前页实际出现的订单序号去重后升序输出；同一订单明细行跨页时，不能用 min/max 把页外订单夹带进区间文案。
    const pageOrderRanks = [...new Set(result.rows.map((line) => Number(line.order_rank)).filter((rank) => Number.isFinite(rank) && rank > 0))].sort((left, right) => left - right)
    const latestImportRaw = counts?.latest_import_at ? new Date(counts.latest_import_at) : null
    const latestImportAt = latestImportRaw && !Number.isNaN(latestImportRaw.getTime()) ? latestImportRaw.toISOString() : null
    return {
      filter: selectedFilter,
      pagination: { page, pageSize, totalCount: Number(counts?.total_count ?? 0), totalPages: Math.ceil(Number(counts?.total_count ?? 0)/pageSize) },
      orderSummary: {
        totalOrders: Number(counts?.order_count ?? 0),
        pageOrderRanks,
        latestImportAt,
      },
      sourcePlatforms: [],
      counts: {
        all: Number(counts?.all_count ?? 0),
        unclassified: Number(counts?.unclassified_count ?? 0),
        unclassifiedOrders: Number(counts?.unclassified_order_count ?? 0),
        pendingSku: Number(counts?.pending_sku_count ?? 0),
        awaitingReceipt: Number(counts?.in_transit_count ?? 0),
        received: Number(counts?.received_order_count ?? 0),
        successful: Number(counts?.successful_order_count ?? 0),
        giftConsumable: 0,
        personalUse: Number(counts?.personal_use_count ?? 0),
        closed: Number(counts?.closed_order_count ?? 0),
      },
      lines: result.rows.map((line) => {
        const sourceState = projectProcurementSourceState({ sourceIsReceived: line.source_is_received ?? null, sourceIsReturned: line.source_is_returned ?? null,
          sourceReturnedQty: line.source_returned_qty ?? null, sourceReceiptStatus: line.source_receipt_status ?? null, sourceReturnStatus: line.source_return_status ?? null },
        line.ordered_qty, line.source_order_closed)
        const actualReceivedQty = sourceSchema.rows[0]?.present ? sourceState.actualReceivedQty : null
        const fulfillmentStatus = line.status === 'closed' || line.purpose !== 'cross_border_stock'
          ? 'not_applicable'
          : actualReceivedQty === null ? 'unknown' : Number(actualReceivedQty) <= 0 ? 'awaiting_receipt' : Number(actualReceivedQty) >= Number(line.ordered_qty) ? 'received' : 'partially_received'
        return ({
        id: line.id,
        orderId: line.order_id,
        orderCode: line.order_code,
        externalOrderId: line.external_order_id,
        supplierName: line.supplier_name_snapshot,
        sourceOrderStatus: line.source_order_status,
        lifecycleStatus: line.lifecycle_status,
        orderStatus: line.status,
        sourcePlatform: line.source_platform,
        logisticsCompany: line.logistics_company,
        trackingNumber: line.tracking_number,
        orderedAt: line.ordered_at,
        paidAt: line.paid_at,
        sellerAdjustmentAmount: line.seller_adjustment_amount,
        lastImportJobId: line.last_import_job_id,
        lastActorType: line.last_actor_type,
        orderCreatedAt: line.order_created_at,
        orderUpdatedAt: line.order_updated_at,
        orderLineCount: Number(line.line_count),
        orderLineIds: line.order_line_ids,
        goodsTotalAmount: line.goods_total_amount,
        shippingFeeAmount: line.shipping_fee_amount,
        implicitDiscountAmount: line.implicit_discount_amount,
        paidTotalAmount: line.paid_total_amount,
        partialRefundSuspected: line.partial_refund_suspected,
        suspectedRefundDiffAmount: line.suspected_refund_diff_amount,
        sourceLineMissing: line.source_line_missing,
        productTitle: line.product_title,
        externalProductId: line.external_product_id,
        externalSkuId: line.external_sku_id,
        externalSpecText: line.external_spec_text,
        externalSupplierSkuCode: line.external_supplier_sku_code,
        externalModel: line.external_model,
        lineTrackingNumber: line.tracking_number_line,
        unitCode: line.unit_code,
        externalLineId: line.external_line_id,
        sourceRowNumber: line.source_row_number,
        lineSourceOrderStatus: line.line_source_order_status,
        unitPriceRaw: line.unit_price_raw,
        lineGoodsAmountRaw: line.line_goods_amount_raw,
        orderedQty: line.ordered_qty,
        lineGoodsAmountNet: line.line_goods_amount_net,
        purpose: line.purpose,
        skuId: line.sku_id,
        skuLinkStatus: line.sku_link_status,
        skuLinkMethod: line.sku_link_method,
        skuCode: line.sku_code,
        linkedProductName: line.linked_product_name,
        receivedGoodQty: line.received_good_qty,
        sourceIsReceived: line.source_is_received ?? null,
        sourceIsReturned: line.source_is_returned ?? null,
        sourceReturnedQty: line.source_returned_qty ?? null,
        sourceReceiptStatus: line.source_receipt_status ?? null,
        sourceReturnStatus: line.source_return_status ?? null,
        lineLastImportJobId: line.line_last_import_job_id,
        lineCreatedAt: line.line_created_at,
        lineUpdatedAt: line.line_updated_at,
        expenseType: line.purpose === 'gift' ? 'marketing' : line.purpose === 'consumable' ? 'operations' : null,
        ...sourceState,
        actualReceivedQty,
        fulfillmentStatus,
        suggestedPurpose: line.purpose === 'unclassified' ? line.suggested_purpose : null,
      })}),
    }
  }

  /** 批量只更新用途状态并写审计，不触碰收货数量、成本或库存账本。 */
  async markPurpose(userId: string, organizationId: string, lineIds: string[], purpose: string) {
    await this.capabilities.require(userId, organizationId, 'purchase.edit')
    if (!PROCUREMENT_PURPOSES.has(purpose)) throw new AppError('invalid_procurement_purpose', 400)
    if (!Array.isArray(lineIds) || lineIds.length < 1 || lineIds.length > 100
      || lineIds.some((id) => typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
      || new Set(lineIds).size !== lineIds.length) {
      throw new AppError('invalid_procurement_line_ids', 400)
    }
    let changedCount = 0
    await this.database.transaction(async (client) => {
      const mappingSchema = await client.query<{present:boolean}>(`select exists(select 1 from information_schema.columns where table_schema='sellyond' and table_name='procurement_order_lines' and column_name='sku_link_status') present`)
      const hasSkuMapping = mappingSchema.rows[0]?.present === true
      const rows = await client.query<{ id: string; purpose: string; status: string; received_good_qty: string }>(
        `select l.id, l.purpose, o.status, l.received_good_qty::text
         from sellyond.procurement_order_lines l
         join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id
         where l.organization_id=$1 and l.id=any($2::uuid[]) for update of l`,
        [organizationId, lineIds],
      )
      if (rows.rows.length !== lineIds.length) throw new AppError('not_found', 404)
      for (const line of rows.rows) {
        if (line.status === 'closed' && line.purpose !== 'unclassified') throw new AppError('procurement_order_closed', 409)
        if (line.purpose === purpose) continue
        if (Number(line.received_good_qty) > 0 && line.purpose !== 'unclassified') throw new AppError('procurement_line_already_received', 409)
        await client.query(
          hasSkuMapping
            ? `update sellyond.procurement_order_lines set purpose=$3::text,
                 sku_id=case when $3::text='cross_border_stock' then sku_id else null end,
                 sku_link_status=case when $3::text='cross_border_stock' then sku_link_status else 'not_required' end,
                 sku_link_method=case when $3::text='cross_border_stock' then sku_link_method else null end,
                 sku_linked_by=case when $3::text='cross_border_stock' then sku_linked_by else null end,
                 sku_linked_at=case when $3::text='cross_border_stock' then sku_linked_at else null end,updated_at=now()
               where organization_id=$1 and id=$2`
            : `update sellyond.procurement_order_lines set purpose=$3::text,updated_at=now() where organization_id=$1 and id=$2`,
          [organizationId, line.id, purpose],
        )
        await client.query(
          `insert into sellyond.organization_audit_events
             (organization_id, actor_user_id, action, subject_type, subject_id, details)
           values ($1,$2,'procurement.purpose_marked','procurement_order_line',$3,
             jsonb_build_object('from_purpose',$4::text,'to_purpose',$5::text))`,
          [organizationId, userId, line.id, line.purpose, purpose],
        )
        changedCount += 1
      }
    })
    return { changedCount, purpose }
  }

  /** 返回同组织候选并以来源字段的可用权重重算相似度；精确记忆始终优先。 */
  async skuCandidates(userId: string, organizationId: string, lineId: string): Promise<{ level: number; candidates: ProcurementSkuCandidate[] }> {
    await this.capabilities.require(userId, organizationId, 'purchase.view')
    const source = await this.mappingSource(organizationId, lineId)
    const titleTokens = tokens(source.external_product_title)
    const specTokens = tokens(stripSpecKeyPrefixes(source.external_spec_text ?? ''))
    const memory = await this.database.query<{ id: string; sku_id: string; hit_count: number }>(
      `select id, sku_id, hit_count from sellyond.external_sku_mapping_memory
       where organization_id=$1 and source_platform=$2 and supplier_name_normalized=$3
         and external_product_id=$4 and external_sku_id=$5 and status='active'
         and exists (select 1 from sellyond.skus s join sellyond.products p on p.organization_id=s.organization_id and p.id=s.product_id
           where s.organization_id=external_sku_mapping_memory.organization_id and s.id=external_sku_mapping_memory.sku_id and s.status='active' and p.status='active')`,
      [organizationId, source.source_platform, normalizeSupplierName(source.supplier_name_snapshot), source.external_product_id, source.external_sku_id],
    )
    if (memory.rows[0]) {
      const sku = await this.skuDetails(organizationId, [memory.rows[0].sku_id])
      return {
        level: 1,
        candidates: sku.map((item) => ({
          ...item,
          score: 100,
          method: 'memory_exact',
          reason: `历史记忆命中 · 已确认 ${memory.rows[0]!.hit_count} 次`,
          matchedTitleTokens: intersectTokens(titleTokens, tokens(item.productName)),
          matchedSpecTokens: intersectTokens(specTokens, tokens(extractVariantValueText(item.variantAttributes))),
        })),
      }
    }
    const supplierCode = source.external_supplier_sku_code?.trim()
    if (supplierCode) {
      const exact = await this.database.query<{ sku_id: string }>(
        `select distinct matches.sku_id from (
           select ss.sku_id from sellyond.supplier_skus ss
           where ss.organization_id=$1 and ss.status='active' and ss.supplier_sku_code=$2
           union
           select si.sku_id from sellyond.sku_identifiers si
           where si.organization_id=$1 and si.identifier_type='supplier' and si.valid_to is null and si.identifier_value=$2
         ) matches
         limit 2`, [organizationId, supplierCode],
      )
      if (exact.rows.length === 1) {
        const sku = await this.skuDetails(organizationId, [exact.rows[0]!.sku_id])
        return {
          level: 1,
          candidates: sku.map((item) => ({
            ...item,
            score: 98,
            method: 'supplier_code',
            reason: '供应商货号精确命中',
            matchedTitleTokens: intersectTokens(titleTokens, tokens(item.productName)),
            matchedSpecTokens: intersectTokens(specTokens, tokens(extractVariantValueText(item.variantAttributes))),
          })),
        }
      }
    }
    const history = await this.database.query<{ sku_id: string }>(
      `select distinct prior.sku_id from sellyond.procurement_order_lines prior
       join sellyond.procurement_orders po on po.organization_id=prior.organization_id and po.id=prior.procurement_order_id
       where prior.organization_id=$1 and po.source_platform=$2 and lower(btrim(po.supplier_name_snapshot))=$3
         and prior.external_product_id=$4 and coalesce(prior.external_spec_text,'')=coalesce($5,'')
         and prior.sku_id is not null limit 2`,
      [organizationId, source.source_platform, normalizeSupplierName(source.supplier_name_snapshot), source.external_product_id, source.external_spec_text],
    )
    if (history.rows.length === 1) {
      const sku = await this.skuDetails(organizationId, [history.rows[0]!.sku_id])
      return {
        level: 1,
        candidates: sku.map((item) => ({
          ...item,
          score: 95,
          method: 'history_exact',
          reason: '同商品同规格历史关联',
          matchedTitleTokens: intersectTokens(titleTokens, tokens(item.productName)),
          matchedSpecTokens: intersectTokens(specTokens, tokens(extractVariantValueText(item.variantAttributes))),
        })),
      }
    }
    const relatedHistory = await this.database.query<{ sku_id: string }>(
      `select distinct prior.sku_id from sellyond.procurement_order_lines prior
       join sellyond.procurement_orders po on po.organization_id=prior.organization_id and po.id=prior.procurement_order_id
       where prior.organization_id=$1 and po.source_platform=$2 and lower(btrim(po.supplier_name_snapshot))=$3
         and prior.external_product_id=$4 and prior.sku_id is not null limit 100`,
      [organizationId, source.source_platform, normalizeSupplierName(source.supplier_name_snapshot), source.external_product_id],
    )
    const historicalSkuIds = new Set(relatedHistory.rows.map((row) => row.sku_id))
    // 5000 行扫描禁止关联 product_media 子查询，主图与同款 SKU 数在 Node 截断后再批量回填一次。
    const all = await this.database.query<{
      sku_id: string
      product_id: string
      sku_code: string
      product_code: string
      name_zh: string
      variant_attributes: Record<string, unknown>
      barcode: string | null
      supplier_sku_code: string | null
      fields_complete: boolean
    }>(
      `select s.id sku_id,s.product_id,s.sku_code,p.product_code,coalesce(p.name_zh,p.name) name_zh,s.variant_attributes,s.barcode,
         supplier_code.supplier_sku_code,
         (p.brand is not null and p.category_id is not null and p.length_mm is not null and p.width_mm is not null
           and p.height_mm is not null and p.net_weight_g is not null) fields_complete
       from sellyond.skus s join sellyond.products p on p.organization_id=s.organization_id and p.id=s.product_id
       left join lateral (select ss.supplier_sku_code from sellyond.supplier_skus ss
         where ss.organization_id=s.organization_id and ss.sku_id=s.id and ss.status='active'
         order by ss.created_at limit 1) supplier_code on true
       where s.organization_id=$1 and s.status='active' and p.status='active' limit 5000`, [organizationId],
    )
    const model = (source.external_model || source.external_supplier_sku_code || '').toLocaleLowerCase()
    const ranked = all.rows.map((row) => {
      const historyWeight = historicalSkuIds.size ? 40 : 0
      const titleWeight = titleTokens.size ? 30 : 0
      const specWeight = specTokens.size ? 20 : 0
      const modelWeight = model ? 10 : 0
      const availableWeight = historyWeight + titleWeight + specWeight + modelWeight
      const historyScore = historicalSkuIds.has(row.sku_id) ? 1 : 0
      const candidateTitleTokens = tokens(row.name_zh)
      const candidateSpecTokens = tokens(extractVariantValueText(row.variant_attributes))
      const matchedTitleTokens = intersectTokens(titleTokens, candidateTitleTokens)
      const matchedSpecTokens = intersectTokens(specTokens, candidateSpecTokens)
      const titleScore = jaccard(titleTokens, candidateTitleTokens)
      const specScore = jaccard(specTokens, candidateSpecTokens)
      const modelScore = model && `${row.sku_code} ${row.product_code} ${row.supplier_sku_code ?? ''}`.toLocaleLowerCase().includes(model) ? 1 : 0
      const score = availableWeight > 0
        ? Math.round((historyScore * historyWeight + titleScore * titleWeight + specScore * specWeight + modelScore * modelWeight) / availableWeight * 100)
        : 0
      const matchedSpecLabels = extractMatchedSpecLabels(row.variant_attributes, specTokens, matchedSpecTokens)
      return {
        skuId: row.sku_id,
        productId: row.product_id,
        skuCode: row.sku_code,
        productCode: row.product_code,
        productName: row.name_zh,
        variantAttributes: row.variant_attributes ?? {},
        barcode: row.barcode ?? null,
        fieldsComplete: row.fields_complete,
        score,
        reason: buildSimilarityReason({
          historyScore,
          titleScore,
          modelScore,
          hasSourceSpec: specTokens.size > 0,
          matchedSpecLabels,
        }),
        method: 'similarity',
        matchedSpecTokens,
        matchedTitleTokens,
      }
    })
      // 相似推荐仅保留正分候选（score > 0），过滤 0 分无关商品；L1 精确命中与全库搜索不受影响。
      .filter((candidate) => candidate.score > 0)
      .sort((a, b) => b.score - a.score || a.skuCode.localeCompare(b.skuCode))

    // 按同款商品合理控制重复露出：每个 SPU 优先保留最高分代表 SKU 以及命中的规格变体，避免同款未命中变体挤占其他候选。
    const perProductCount = new Map<string, number>()
    const selected: typeof ranked = []
    for (const candidate of ranked) {
      const seenCount = perProductCount.get(candidate.productId) ?? 0
      if (seenCount === 0 || (candidate.matchedSpecTokens.length > 0 && seenCount < SKU_SIMILARITY_MAX_PER_PRODUCT)) {
        selected.push(candidate)
        perProductCount.set(candidate.productId, seenCount + 1)
        if (selected.length >= SKU_SIMILARITY_CANDIDATE_LIMIT) break
      }
    }
    const metaByProduct = await this.enrichProductMeta(organizationId, selected.map((item) => item.productId))
    const candidates: ProcurementSkuCandidate[] = selected.map(({ fieldsComplete, ...item }) => {
      const meta = metaByProduct.get(item.productId)
      const primaryImageUrl = meta?.primaryImageUrl ?? null
      return {
        ...item,
        primaryImageUrl,
        productSkuCount: meta?.productSkuCount ?? 1,
        profileIncomplete: !(fieldsComplete && Boolean(primaryImageUrl)),
      }
    })
    return { level: (candidates[0]?.score ?? 0) >= 60 ? 2 : 3, candidates }
  }

  async assertQuickCreateAllowed(userId: string, organizationId: string, lineId: string, expectedUpdatedAt: string, skuIdempotencyKey: string, skuId?: string) {
    await this.capabilities.require(userId, organizationId, 'purchase.edit')
    await this.mappingSource(organizationId, lineId)
    const current = await this.database.query<{ updated_at: Date; sku_id: string | null; sku_link_method: string | null; sku_source_key: string | null; received_good_qty: string }>(
      `select l.updated_at,l.sku_id,l.sku_link_method,p.source_key sku_source_key,l.received_good_qty::text
       from sellyond.procurement_order_lines l left join sellyond.skus s on s.organization_id=l.organization_id and s.id=l.sku_id
       left join sellyond.products p on p.organization_id=s.organization_id and p.id=s.product_id
       where l.organization_id=$1 and l.id=$2`,[organizationId,lineId],
    )
    const row = current.rows[0]
    if (!row) throw new AppError('not_found',404)
    if (row.sku_id && row.sku_link_method === 'quick_create' && row.sku_source_key === `procurement-sku:${skuIdempotencyKey}`
      && (!skuId || skuId === row.sku_id) && Number(row.received_good_qty) === 0) return
    if (!Number.isFinite(Date.parse(expectedUpdatedAt)) || new Date(row.updated_at).toISOString() !== new Date(expectedUpdatedAt).toISOString()) throw new AppError('procurement_line_version_conflict',409)
    if (Number(row.received_good_qty) > 0 || row.sku_id) throw new AppError('procurement_line_already_received',409)
  }

  /** 行级选择、推荐确认和快捷建档共用锁、版本、用途及审计校验。 */
  async confirmSkuLinks(userId: string, organizationId: string, links: Array<{ lineId: string; skuId: string; expectedUpdatedAt: string; method?: string; remember?: boolean }>, idempotencyKey: string) {
    await this.capabilities.require(userId, organizationId, 'purchase.edit')
    if (!Array.isArray(links) || links.length < 1 || links.length > 100 || links.some((link) => !link || !isUuid(link.lineId) || !isUuid(link.skuId) || typeof link.expectedUpdatedAt !== 'string' || !Number.isFinite(Date.parse(link.expectedUpdatedAt))) || new Set(links.map((link) => link.lineId)).size !== links.length
      || !/^[\w:.-]{8,200}$/.test(idempotencyKey)) throw new AppError('invalid_sku_confirmation', 400)
    const hash = createHash('sha256').update(JSON.stringify(links)).digest('hex')
    return this.database.transaction(async (client) => {
      await client.query('select pg_advisory_xact_lock(hashtext($1), hashtext($2))', [organizationId, `procurement-sku:${idempotencyKey}`])
      const replay = await client.query<{ request_hash: string; result: unknown }>(
        `select request_hash,result from sellyond.procurement_sku_confirmation_requests where organization_id=$1 and idempotency_key=$2`, [organizationId, idempotencyKey],
      )
      if (replay.rows[0]) {
        if (replay.rows[0].request_hash !== hash) throw new AppError('idempotency_key_conflict', 409)
        return replay.rows[0].result
      }
      const lineIds = links.map((link) => link.lineId)
      const rows = await client.query<{ id: string; updated_at: Date; purpose: string; order_status: string; received_good_qty: string; source_platform: string; supplier_name_snapshot: string; external_product_id: string; external_sku_id: string; sku_id: string | null }>(
        `select l.id,l.updated_at,l.purpose,o.status order_status,l.received_good_qty::text,
           o.source_platform,o.supplier_name_snapshot,l.external_product_id,l.external_sku_id,l.sku_id
         from sellyond.procurement_order_lines l join sellyond.procurement_orders o
           on o.organization_id=l.organization_id and o.id=l.procurement_order_id
         where l.organization_id=$1 and l.id=any($2::uuid[]) order by l.id for update of l`, [organizationId, lineIds],
      )
      if (rows.rows.length !== links.length) throw new AppError('not_found', 404)
      const byId = new Map(links.map((link) => [link.lineId, link]))
      for (const row of rows.rows) {
        const input = byId.get(row.id)!
        if (row.purpose !== 'cross_border_stock' || row.order_status === 'closed') throw new AppError('procurement_sku_link_not_allowed', 409)
        if (Number(row.received_good_qty) > 0) throw new AppError('procurement_line_already_received', 409)
        if (new Date(row.updated_at).toISOString() !== new Date(input.expectedUpdatedAt).toISOString()) throw new AppError('procurement_line_version_conflict', 409)
      }
      for (const link of links) {
        const target = await client.query(`select id from sellyond.skus where organization_id=$1 and id=$2 and status='active' for key share`, [organizationId, link.skuId])
        if (!target.rows[0]) throw new AppError('not_found', 404)
      }
      for (const row of rows.rows) {
        const input = byId.get(row.id)!
        const method = input.method && ['memory_exact','supplier_code','history_exact','similarity','manual','quick_create'].includes(input.method) ? input.method : 'manual'
        await client.query(
          `update sellyond.procurement_order_lines set sku_id=$3,sku_link_status='linked',sku_link_method=$4,
             sku_linked_by=$5,sku_linked_at=now(),updated_at=now()
           where organization_id=$1 and id=$2`, [organizationId, row.id, input.skuId, method, userId],
        )
        if (input.remember !== false) {
          const supplierName = normalizeSupplierName(row.supplier_name_snapshot)
          // 按映射身份串行化，不依赖幂等键锁来避免不同确认请求之间的换绑竞态。
          await client.query('select pg_advisory_xact_lock(hashtext($1), hashtext($2))', [organizationId, `sku-memory:${row.source_platform}:${supplierName}:${row.external_product_id}:${row.external_sku_id}`])
          const activeMemory = await client.query<{ id: string; sku_id: string; hit_count: number }>(
            `select id,sku_id,hit_count from sellyond.external_sku_mapping_memory
             where organization_id=$1 and source_platform=$2 and supplier_name_normalized=$3
               and external_product_id=$4 and external_sku_id=$5 and status='active'
             for update`,
            [organizationId,row.source_platform,supplierName,row.external_product_id,row.external_sku_id],
          )
          const existing = activeMemory.rows[0]
          if (!existing) {
            await client.query(
              `insert into sellyond.external_sku_mapping_memory
                 (organization_id,source_platform,supplier_name_normalized,external_product_id,external_sku_id,sku_id,status,hit_count,created_by,updated_by)
               values ($1,$2,$3,$4,$5,$6,'active',1,$7,$7)`,
              [organizationId,row.source_platform,supplierName,row.external_product_id,row.external_sku_id,input.skuId,userId],
            )
          } else if (existing.sku_id === input.skuId) {
            await client.query(
              `update sellyond.external_sku_mapping_memory
               set hit_count=hit_count+1,last_confirmed_at=now(),updated_at=now(),updated_by=$3
               where organization_id=$1 and id=$2 and status='active'`,
              [organizationId,existing.id,userId],
            )
          } else {
            const deactivated = await client.query<{ id: string }>(
              `update sellyond.external_sku_mapping_memory
               set status='inactive',updated_at=now(),updated_by=$3
               where organization_id=$1 and id=$2 and status='active'
               returning id`,
              [organizationId,existing.id,userId],
            )
            const inserted = await client.query<{ id: string }>(
              `insert into sellyond.external_sku_mapping_memory
                 (organization_id,source_platform,supplier_name_normalized,external_product_id,external_sku_id,sku_id,status,hit_count,created_by,updated_by)
               values ($1,$2,$3,$4,$5,$6,'active',1,$7,$7)
               returning id`,
              [organizationId,row.source_platform,supplierName,row.external_product_id,row.external_sku_id,input.skuId,userId],
            )
            const oldMemoryId = deactivated.rows[0]?.id
            const newMemoryId = inserted.rows[0]?.id
            if (!oldMemoryId || !newMemoryId) throw new AppError('service_unavailable', 503)
            // 保留两条记忆记录的 ID，便于审计追溯换绑前后的历史。
            await client.query(
              `insert into sellyond.organization_audit_events
                 (organization_id,actor_user_id,action,subject_type,subject_id,details)
               values ($1,$2,'procurement.sku_mapping_rebound','external_sku_mapping_memory',$3,
                 jsonb_build_object('old_memory_id',$4::uuid,'new_memory_id',$3::uuid,'old_sku_id',$5::uuid,'new_sku_id',$6::uuid))`,
              [organizationId,userId,newMemoryId,oldMemoryId,existing.sku_id,input.skuId],
            )
          }
        }
        await client.query(
          `insert into sellyond.organization_audit_events (organization_id,actor_user_id,action,subject_type,subject_id,details)
           values ($1,$2,'procurement.sku_linked','procurement_order_line',$3,jsonb_build_object('sku_id',$4::uuid,'method',$5::text))`,
          [organizationId,userId,row.id,input.skuId,method],
        )
      }
      const result = { linkedCount: links.length, lineIds }
      await client.query(`insert into sellyond.procurement_sku_confirmation_requests (organization_id,idempotency_key,request_hash,result) values ($1,$2,$3,$4::jsonb)`, [organizationId,idempotencyKey,hash,JSON.stringify(result)])
      return result
    })
  }

  async listMappingMemory(userId: string, organizationId: string, query: string) {
    await this.capabilities.require(userId, organizationId, 'purchase.view')
    const term = `%${query.trim().slice(0, 120)}%`
    const result = await this.database.query(
      `select m.id,m.source_platform,m.supplier_name_normalized,m.external_product_id,m.external_sku_id,m.sku_id,
         s.sku_code,coalesce(p.name_zh,p.name) name_zh,m.hit_count,m.status,m.last_confirmed_at
       from sellyond.external_sku_mapping_memory m
       join sellyond.skus s on s.organization_id=m.organization_id and s.id=m.sku_id
       join sellyond.products p on p.organization_id=s.organization_id and p.id=s.product_id
       where m.organization_id=$1 and ($2='%%' or m.supplier_name_normalized ilike $2 or m.external_product_id ilike $2
         or m.external_sku_id ilike $2 or s.sku_code ilike $2) order by m.updated_at desc limit 200`, [organizationId,term],
    )
    return { memories: result.rows }
  }

  /** 支持多词跨字段检索（含规格 JSONB、独立条码/标识与供应商货号）及按商品展开同款全部活跃 SKU。 */
  async searchSkus(
    userId: string,
    organizationId: string,
    query: string,
    options?: { productId?: string },
  ): Promise<{ candidates: ProcurementSkuCandidate[] }> {
    await this.capabilities.require(userId, organizationId, 'purchase.view')
    const productId = options?.productId?.trim() || undefined
    if (productId && !isUuid(productId)) throw new AppError('invalid_product_id', 400)
    const value = query.trim().slice(0, 120)
    if (!value && !productId) return { candidates: [] }
    const terms = value ? value.split(/\s+/u).filter(Boolean).slice(0, SKU_SEARCH_MAX_TERMS) : []
    const params: unknown[] = [organizationId]
    const whereClauses = [`s.organization_id=$1`, `s.status='active'`, `p.status='active'`]
    if (productId) {
      params.push(productId)
      whereClauses.push(`s.product_id=$${params.length}`)
    }
    for (const term of terms) {
      params.push(`%${term.replace(/[\\%_]/g, '\\$&')}%`)
      const placeholder = `$${params.length}`
      whereClauses.push(
        `(s.sku_code ilike ${placeholder}`
        + ` or p.product_code ilike ${placeholder}`
        + ` or coalesce(p.name_zh,p.name) ilike ${placeholder}`
        + ` or coalesce(s.barcode,'') ilike ${placeholder}`
        + ` or exists (select 1 from sellyond.sku_identifiers si where si.organization_id=s.organization_id and si.sku_id=s.id and si.valid_to is null and si.identifier_value ilike ${placeholder})`
        + ` or exists (select 1 from sellyond.supplier_skus ss where ss.organization_id=s.organization_id and ss.sku_id=s.id and ss.status='active' and ss.supplier_sku_code ilike ${placeholder})`
        + ` or exists (select 1 from jsonb_each_text(s.variant_attributes) kv where kv.value ilike ${placeholder} or kv.key ilike ${placeholder}))`,
      )
    }
    const limit = productId ? 200 : 30
    const result = await this.database.query<{
      sku_id: string
      product_id: string
      sku_code: string
      product_code: string
      name_zh: string
      variant_attributes: Record<string, unknown>
      barcode: string | null
      fields_complete: boolean
    }>(
      `select s.id sku_id,s.product_id,s.sku_code,p.product_code,coalesce(p.name_zh,p.name) name_zh,s.variant_attributes,s.barcode,
         (p.brand is not null and p.category_id is not null and p.length_mm is not null and p.width_mm is not null and p.height_mm is not null and p.net_weight_g is not null) fields_complete
       from sellyond.skus s join sellyond.products p on p.organization_id=s.organization_id and p.id=s.product_id
       where ${whereClauses.join(' and ')}
       order by s.sku_code limit ${limit}`,
      params,
    )
    const metaByProduct = await this.enrichProductMeta(organizationId, result.rows.map((row) => row.product_id))
    const defaultReason = productId && terms.length === 0 ? '同款商品规格' : '全组织 SKU 检索'
    return {
      candidates: result.rows.map((row) => {
        const meta = metaByProduct.get(row.product_id)
        const primaryImageUrl = meta?.primaryImageUrl ?? null
        return {
          skuId: row.sku_id,
          productId: row.product_id,
          skuCode: row.sku_code,
          productCode: row.product_code,
          productName: row.name_zh,
          variantAttributes: row.variant_attributes ?? {},
          barcode: row.barcode ?? null,
          primaryImageUrl,
          productSkuCount: meta?.productSkuCount ?? 1,
          profileIncomplete: !(row.fields_complete && Boolean(primaryImageUrl)),
          score: 0,
          reason: defaultReason,
          method: 'manual',
          matchedSpecTokens: [],
          matchedTitleTokens: [],
        }
      }),
    }
  }

  async deactivateMappingMemory(userId: string, organizationId: string, memoryId: string) {
    await this.capabilities.require(userId, organizationId, 'purchase.edit')
    return this.database.transaction(async (client) => {
      const result = await client.query(`update sellyond.external_sku_mapping_memory set status='inactive',updated_at=now(),updated_by=$3 where organization_id=$1 and id=$2 and status='active' returning id`, [organizationId,memoryId,userId])
      if (!result.rows[0]) throw new AppError('not_found',404)
      await client.query(`insert into sellyond.organization_audit_events (organization_id,actor_user_id,action,subject_type,subject_id,details) values ($1,$2,'procurement.sku_mapping_deactivated','external_sku_mapping_memory',$3,'{}'::jsonb)`, [organizationId,userId,memoryId])
      return { deactivated: true }
    })
  }

  private async mappingSource(organizationId: string, lineId: string) {
    const result = await this.database.query<{ source_platform: string; supplier_name_snapshot: string; external_product_id: string; external_sku_id: string; external_product_title: string; external_spec_text: string | null; external_supplier_sku_code: string | null; external_model: string | null; purpose: string; status: string }>(
      `select o.source_platform,o.supplier_name_snapshot,l.external_product_id,l.external_sku_id,l.external_product_title,l.external_spec_text,l.external_supplier_sku_code,l.external_model,l.purpose,o.status
       from sellyond.procurement_order_lines l join sellyond.procurement_orders o on o.organization_id=l.organization_id and o.id=l.procurement_order_id
       where l.organization_id=$1 and l.id=$2`,[organizationId,lineId],
    )
    if (!result.rows[0]) throw new AppError('not_found',404)
    if (result.rows[0].purpose !== 'cross_border_stock' || result.rows[0].status === 'closed') throw new AppError('procurement_sku_link_not_allowed',409)
    return result.rows[0]
  }

  private async skuDetails(organizationId: string, ids: string[]) {
    if (!ids.length) return []
    const result = await this.database.query<{
      sku_id: string
      product_id: string
      sku_code: string
      product_code: string
      name_zh: string
      variant_attributes: Record<string, unknown>
      barcode: string | null
      fields_complete: boolean
    }>(
      `select s.id sku_id,s.product_id,s.sku_code,p.product_code,coalesce(p.name_zh,p.name) name_zh,s.variant_attributes,s.barcode,
         (p.brand is not null and p.category_id is not null and p.length_mm is not null and p.width_mm is not null and p.height_mm is not null and p.net_weight_g is not null) fields_complete
       from sellyond.skus s join sellyond.products p on p.organization_id=s.organization_id and p.id=s.product_id
       where s.organization_id=$1 and s.id=any($2::uuid[]) and s.status='active' and p.status='active'`, [organizationId, ids],
    )
    const metaByProduct = await this.enrichProductMeta(organizationId, result.rows.map((row) => row.product_id))
    return result.rows.map((row) => {
      const meta = metaByProduct.get(row.product_id)
      const primaryImageUrl = meta?.primaryImageUrl ?? null
      return {
        skuId: row.sku_id,
        productId: row.product_id,
        skuCode: row.sku_code,
        productCode: row.product_code,
        productName: row.name_zh,
        variantAttributes: row.variant_attributes ?? {},
        barcode: row.barcode ?? null,
        primaryImageUrl,
        productSkuCount: meta?.productSkuCount ?? 1,
        profileIncomplete: !(row.fields_complete && Boolean(primaryImageUrl)),
      }
    })
  }

  /** 对最终返回集涉及的商品批量查询一次主图 URL 与同款活跃 SKU 总数，避免在全量扫描 SQL 内重复查媒体表。 */
  private async enrichProductMeta(organizationId: string, productIds: string[]) {
    const uniqueProductIds = [...new Set(productIds.filter(Boolean))]
    const metaByProduct = new Map<string, { primaryImageUrl: string | null; productSkuCount: number }>()
    if (!uniqueProductIds.length) return metaByProduct
    const result = await this.database.query<{
      product_id: string
      primary_image_url: string | null
      product_sku_count: number | string
    }>(
      `with target_products as (
         select unnest($2::uuid[]) as product_id
       ),
       primary_media as (
         select distinct on (pm.product_id)
           pm.product_id,
           coalesce(pm.source_url, '/api/organizations/' || pm.organization_id || '/products/' || pm.product_id || '/media/' || pm.id) as primary_image_url
         from sellyond.product_media pm
         where pm.organization_id=$1 and pm.product_id=any($2::uuid[])
         order by pm.product_id, pm.is_primary desc, pm.sort_order, pm.id
       ),
       sku_counts as (
         select s.product_id, count(*)::int as sku_count
         from sellyond.skus s
         where s.organization_id=$1 and s.product_id=any($2::uuid[]) and s.status='active'
         group by s.product_id
       )
       select tp.product_id, pm.primary_image_url, coalesce(sc.sku_count, 0)::int as product_sku_count
       from target_products tp
       left join primary_media pm on pm.product_id=tp.product_id
       left join sku_counts sc on sc.product_id=tp.product_id`,
      [organizationId, uniqueProductIds],
    )
    for (const row of result.rows) {
      metaByProduct.set(row.product_id, {
        primaryImageUrl: row.primary_image_url ?? null,
        productSkuCount: Number(row.product_sku_count) || 0,
      })
    }
    return metaByProduct
  }

  /** 查询组织内活跃且去除首尾空白后与来源名称完全相等的供应商，不做模糊或归一化匹配。 */
  private async resolveActiveSuppliers(client: Queryable, organizationId: string, names: string[]): Promise<Map<string, MatchedSupplier>> {
    const matched = new Map<string, MatchedSupplier>()
    if (!names.length) return matched
    const result = await client.query<{ id: string; supplier_code: string; name: string }>(
      `select id, supplier_code, btrim(name) as name
       from sellyond.suppliers
       where organization_id = $1 and status = 'active' and btrim(name) = any($2::text[])`,
      [organizationId, names],
    )
    const wanted = new Set(names)
    for (const row of result.rows) {
      const name = trimmedSupplierName(row.name)
      if (wanted.has(name)) matched.set(name, { id: row.id, supplierCode: row.supplier_code, name })
    }
    return matched
  }

  /** 023 尚未应用时保持既有导入可用；只有确需写入 supplier_id 或新建供应商时才拒绝。 */
  private async hasSupplierLinkSchema(client: Queryable) {
    const result = await client.query<{ present: boolean }>(
      `select exists(select 1 from information_schema.columns
        where table_schema='sellyond' and table_name='procurement_orders' and column_name='supplier_id') present`,
    )
    return result.rows[0]?.present === true
  }

  async preview(userId: string, organizationId: string, fileName: string, bytes: Uint8Array) {
    await this.capabilities.require(userId, organizationId, 'purchase.edit')
    const preview = await parseFile(fileName, bytes)
    const stats = collectSupplierStats(preview.lines)
    const names = [...stats.keys()]
    const matched = await this.resolveActiveSuppliers(this.database, organizationId, names)
    const supplierSummary: SupplierPreviewSummary = { matched: [], unmatched: [] }
    for (const [name, entry] of stats) {
      const hit = matched.get(name)
      if (hit) {
        supplierSummary.matched.push({
          name,
          supplierId: hit.id,
          supplierCode: hit.supplierCode,
          orderCount: entry.orderIds.size,
          lineCount: entry.lineCount,
        })
      } else {
        supplierSummary.unmatched.push({ name, orderCount: entry.orderIds.size, lineCount: entry.lineCount })
      }
    }
    return {
      rowCount: preview.rowCount,
      warnings: preview.warnings,
      skippedClosedOrders: preview.skippedClosedOrders,
      sourceSnapshotAvailable: preview.sourceSnapshotAvailable,
      sourceSnapshotNotice: preview.sourceSnapshotNotice,
      validCount: preview.lines.length,
      failedCount: new Set(preview.errors.map((issue) => issue.rowNumber)).size,
      errors: preview.errors,
      supplierSummary,
      lines: preview.lines.map((line) => {
        const hit = matched.get(trimmedSupplierName(line.supplierName))
        return {
          rowNumber: line.rowNumber,
          externalOrderId: line.externalOrderId,
          externalLineId: line.externalLineId,
          supplierName: line.supplierName,
          matchedSupplierId: hit?.id ?? null,
          matchedSupplierCode: hit?.supplierCode ?? null,
          matchedSupplierName: hit?.name ?? null,
          sourceOrderStatus: line.sourceOrderStatus,
          orderStatus: line.orderStatus,
          externalProductId: line.externalProductId,
          externalSkuId: line.externalSkuId,
          productTitle: line.productTitle,
          specText: line.specText,
          unitCode: line.unitCode,
          orderedQty: line.orderedQty,
          lineGoodsAmountRaw: line.lineGoodsAmountRaw,
          lineGoodsAmountNet: line.lineGoodsAmountNet,
          shippingFeeAmount: line.shippingFeeAmount,
          implicitDiscountAmount: line.implicitDiscountAmount,
          paidTotalAmount: line.paidTotalAmount,
          partialRefundSuspected: line.partialRefundSuspected,
          suspectedRefundDiffAmount: line.suspectedRefundDiffAmount,
        }
      }),
    }
  }

  async importSnapshot(userId: string, organizationId: string, fileName: string, bytes: Uint8Array, createSupplierNames: unknown = []) {
    await this.capabilities.require(userId, organizationId, 'purchase.edit')
    const selectedSupplierNames = normalizeSupplierSelection(createSupplierNames)
    const parsed = await parseFile(fileName, bytes)
    const supplierStats = collectSupplierStats(parsed.lines)
    for (const name of selectedSupplierNames) {
      if (!supplierStats.has(name)) throw new AppError('invalid_procurement_supplier_selection', 400)
    }
    if (selectedSupplierNames.length > 0) await this.capabilities.require(userId, organizationId, 'catalog.edit')
    const fileSha256 = createHash('sha256').update(bytes).digest('hex')
    const jobResult = await this.database.query<{ id: string }>(
      `insert into sellyond.procurement_import_jobs
         (organization_id, file_sha256, file_name, row_count, status, last_actor_id)
       values ($1, $2, $3, $4, 'completed', $5) returning id`,
      [organizationId, fileSha256, '1688-import-file', parsed.rowCount, userId],
    )
    const jobId = jobResult.rows[0]?.id
    if (!jobId) throw new AppError('procurement_import_failed', 503)
    const errorsByRow = new Map<number, string>()
    for (const issue of parsed.errors) if (!errorsByRow.has(issue.rowNumber)) errorsByRow.set(issue.rowNumber, issue.code)
    const linesByRow = new Map(parsed.lines.map((line) => [line.rowNumber, line]))
    const skippedClosedRows = new Map(parsed.skippedClosedRows.map((row) => [row.rowNumber, row.externalOrderId]))
    let created = 0
    let updated = 0
    let skipped = 0
    let closedOrdersManualReview = 0
    const failures = [...parsed.errors]
    let supplierSummary: ImportSupplierSummary = {
      matchedSupplierCount: 0,
      createdSuppliers: [],
      unlinkedSupplierNames: [...supplierStats.keys()],
      supplierLinkAvailable: false,
    }

    await this.database.transaction(async (client) => {
      const supplierLinkAvailable = await this.hasSupplierLinkSchema(client)
      const validSupplierNames = [...supplierStats.keys()]
      const matchedSuppliers = await this.resolveActiveSuppliers(client, organizationId, validSupplierNames)
      const createdSuppliers: Array<{ id: string; supplierCode: string; name: string }> = []
      if (selectedSupplierNames.length > 0) {
        if (!supplierLinkAvailable) throw new AppError('procurement_supplier_migration_required', 409)
        if (!this.catalog) throw new AppError('service_unavailable', 503)
        for (const name of selectedSupplierNames) {
          if (matchedSuppliers.has(name)) continue
          const created = await this.catalog.createSupplierForProcurementImport(client, organizationId, userId, name)
          matchedSuppliers.set(name, { id: created.id, supplierCode: created.supplierCode, name: created.name })
          if (created.created) createdSuppliers.push({ id: created.id, supplierCode: created.supplierCode, name: created.name })
        }
      }
      const unlinkedSupplierNames = validSupplierNames.filter((name) => !matchedSuppliers.has(name))
      supplierSummary = {
        matchedSupplierCount: validSupplierNames.length - unlinkedSupplierNames.length,
        createdSuppliers,
        unlinkedSupplierNames,
        supplierLinkAvailable,
      }
      for (let rowNumber = 2; rowNumber <= parsed.rowCount + 1; rowNumber += 1) {
        const issue = errorsByRow.get(rowNumber)
        const line = linesByRow.get(rowNumber)
        const skippedClosedOrderId = skippedClosedRows.get(rowNumber)
        if (skippedClosedOrderId) {
          skipped += 1
          await recordRow(client, organizationId, jobId, rowNumber, skippedClosedOrderId, null, 'skipped', null)
          continue
        }
        if (issue || !line) {
          const code = issue ?? 'invalid_import_row'
          await recordRow(client, organizationId, jobId, rowNumber, null, null, 'failed', code)
          if (!issue) failures.push({ rowNumber, code })
          continue
        }
        await client.query('savepoint procurement_import_row')
        try {
          const result = await this.upsertLine(
            client, organizationId, userId, jobId, line,
            matchedSuppliers.get(trimmedSupplierName(line.supplierName)) ?? null,
            supplierLinkAvailable,
          )
          if (result === 'created') created += 1
          else if (result === 'updated') updated += 1
          else skipped += 1
          await recordRow(client, organizationId, jobId, rowNumber, line.externalOrderId, line.externalLineId, result, null)
          await client.query('release savepoint procurement_import_row')
        } catch (error) {
          await client.query('rollback to savepoint procurement_import_row')
          await client.query('release savepoint procurement_import_row')
          const code = publicError(error).code
          failures.push({ rowNumber, code })
          await recordRow(client, organizationId, jobId, rowNumber, line.externalOrderId, line.externalLineId, 'failed', code)
        }
      }
      let sourceMissingCount = 0
      let sourceMissingReceivedCount = 0
      const importedLinesByOrder = new Map<string, ProcurementImportLine[]>()
      for (const line of parsed.lines) importedLinesByOrder.set(line.externalOrderId, [...(importedLinesByOrder.get(line.externalOrderId) ?? []), line])
      for (const [externalOrderId, importedLines] of importedLinesByOrder) {
        const lineIds = importedLines.map((line) => line.externalLineId)
        const missing = await client.query<{ id: string; received: string }>(
          `update sellyond.procurement_order_lines l set source_line_missing=true,
             source_missing_at=coalesce(source_missing_at,now()),source_missing_import_job_id=$4,updated_at=now()
           from sellyond.procurement_orders o where o.organization_id=$1 and o.source_platform='1688' and o.external_order_id=$2
             and l.organization_id=o.organization_id and l.procurement_order_id=o.id and not (l.external_line_id=any($3::text[]))
             and l.received_good_qty::numeric=0 and not l.source_line_missing
           returning l.id,l.received_good_qty::text received`, [organizationId, externalOrderId, lineIds, jobId])
        sourceMissingCount += missing.rowCount ?? missing.rows.length
        const received = await client.query<{ count: string }>(
          `select count(*)::text count from sellyond.procurement_order_lines l join sellyond.procurement_orders o
             on o.organization_id=l.organization_id and o.id=l.procurement_order_id
           where o.organization_id=$1 and o.source_platform='1688' and o.external_order_id=$2
             and not (l.external_line_id=any($3::text[])) and l.received_good_qty::numeric>0`, [organizationId, externalOrderId, lineIds])
        sourceMissingReceivedCount += Number(received.rows[0]?.count ?? 0)
        if ((missing.rowCount ?? missing.rows.length) > 0) {
          await client.query(`insert into sellyond.organization_audit_events(organization_id,actor_user_id,action,subject_type,subject_id,details)
            select $1,$2,'procurement.source_lines_missing','procurement_order',o.id,
              jsonb_build_object('missing_count',$4::integer,'suspected_refund_diff_amount',$5::text,'import_job_id',$6::text)
            from sellyond.procurement_orders o where o.organization_id=$1 and o.source_platform='1688' and o.external_order_id=$3`,
            [organizationId,userId,externalOrderId,missing.rowCount ?? missing.rows.length,importedLines[0]?.suspectedRefundDiffAmount ?? '0',jobId])
        }
      }
      let closedOrdersApplied = 0
      for (const externalOrderId of parsed.skippedClosedOrders) {
        const prior = await client.query<{ id: string; received: boolean; status: string }>(
          `select o.id,o.status,exists(select 1 from sellyond.procurement_order_lines l where l.organization_id=o.organization_id
             and l.procurement_order_id=o.id and l.received_good_qty::numeric>0) received
           from sellyond.procurement_orders o where o.organization_id=$1 and o.source_platform='1688' and o.external_order_id=$2 for update`,
          [organizationId, externalOrderId],
        )
        const order = prior.rows[0]
        if (!order || order.status === 'closed') continue
        if (order.received) { closedOrdersManualReview += 1; continue }
        await client.query(`update sellyond.procurement_orders set source_order_status='交易关闭',status='closed',last_import_job_id=$3,last_actor_id=$4,updated_at=now() where organization_id=$1 and id=$2`, [organizationId, order.id, jobId, userId])
        closedOrdersApplied += 1
      }
      const failedCount = new Set(failures.map((issue) => issue.rowNumber)).size
      const status = failedCount === 0 ? 'completed' : created + updated + skipped > 0 ? 'partial' : 'failed'
      await client.query(
        `update sellyond.procurement_import_jobs
         set created_count=$3, updated_count=$4, skipped_count=$5, failed_count=$6, status=$7
         where organization_id=$1 and id=$2`,
        [organizationId, jobId, created, updated, skipped, failedCount, status],
      )
      await client.query(
        `insert into sellyond.organization_audit_events
           (organization_id, actor_user_id, action, subject_type, subject_id, details)
         values ($1, $2, 'procurement.import_committed', 'procurement_import_job', $3,
           jsonb_build_object('row_count',$4::integer,'created_count',$5::integer,'updated_count',$6::integer,
             'skipped_count',$7::integer,'failed_count',$8::integer,'file_sha256',$9::text,
             'supplier_matched_count',$10::integer,'supplier_created_count',$11::integer,
             'supplier_unlinked_count',$12::integer,'closed_orders_applied',$13::integer,'closed_orders_manual_review',$14::integer,
             'source_missing_count',$15::integer,'source_missing_received_count',$16::integer))`,
        [organizationId, userId, jobId, parsed.rowCount, created, updated, skipped, failedCount, fileSha256,
          supplierSummary.matchedSupplierCount, supplierSummary.createdSuppliers.length, supplierSummary.unlinkedSupplierNames.length, closedOrdersApplied, closedOrdersManualReview, sourceMissingCount, sourceMissingReceivedCount],
      )
    })
    return { jobId, rowCount: parsed.rowCount, createdCount: created, updatedCount: updated, skippedCount: skipped,
      failedCount: new Set(failures.map((issue) => issue.rowNumber)).size, errors: failures,
      warnings: [...parsed.warnings, ...(closedOrdersManualReview > 0 ? [{ externalOrderId: '', code: 'closed_order_has_received_lines_manual_review', diffAmount: String(closedOrdersManualReview) }] : [])], skippedClosedOrders: parsed.skippedClosedOrders,
      sourceSnapshotAvailable: parsed.sourceSnapshotAvailable, sourceSnapshotNotice: parsed.sourceSnapshotNotice,
      supplierSummary }
  }

  private async upsertLine(client: Queryable, organizationId: string, userId: string, jobId: string, line: ProcurementImportLine,
    matchedSupplier: MatchedSupplier | null, supplierLinkAvailable: boolean) {
    const order = await client.query<{ id: string }>(
      `select id from sellyond.procurement_orders
       where organization_id=$1 and source_platform='1688' and external_order_id=$2 for update`,
      [organizationId, line.externalOrderId],
    )
    const existingOrderId = order.rows[0]?.id
    let orderId = existingOrderId
    if (!orderId) {
      const code = await client.query<{ code: string }>(
        `select sellyond.next_procurement_document_code($1,'PO',coalesce($2::date,current_date)) as code`,
        [organizationId, line.orderedAt],
      )
      // 023 已应用时新订单直接写入匹配供应商；未应用时保持原有快照字段写入路径。
      const insertColumns = supplierLinkAvailable
        ? `(organization_id, order_code, external_order_id, supplier_name_snapshot, supplier_id, source_order_status, status,
            ordered_at, paid_at, logistics_company, tracking_number, goods_total_amount, shipping_fee_amount,
            seller_adjustment_amount, implicit_discount_amount, paid_total_amount, last_import_job_id, last_actor_id)`
        : `(organization_id, order_code, external_order_id, supplier_name_snapshot, source_order_status, status,
            ordered_at, paid_at, logistics_company, tracking_number, goods_total_amount, shipping_fee_amount,
            seller_adjustment_amount, implicit_discount_amount, paid_total_amount, last_import_job_id, last_actor_id)`
      const insertValues = supplierLinkAvailable
        ? `($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`
        : `($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`
      const insertParams = supplierLinkAvailable
        ? [organizationId, code.rows[0]?.code, line.externalOrderId, line.supplierName, matchedSupplier?.id ?? null,
            line.sourceOrderStatus, line.orderStatus, line.orderedAt, line.paidAt, line.logisticsCompany, line.trackingNumber,
            line.goodsTotalAmount, line.shippingFeeAmount, line.sellerAdjustmentAmount,
            line.implicitDiscountAmount, line.paidTotalAmount, jobId, userId]
        : [organizationId, code.rows[0]?.code, line.externalOrderId, line.supplierName,
            line.sourceOrderStatus, line.orderStatus, line.orderedAt, line.paidAt, line.logisticsCompany, line.trackingNumber,
            line.goodsTotalAmount, line.shippingFeeAmount, line.sellerAdjustmentAmount,
            line.implicitDiscountAmount, line.paidTotalAmount, jobId, userId]
      const inserted = await client.query<{ id: string }>(
        `insert into sellyond.procurement_orders
           ${insertColumns}
         values ${insertValues}
         on conflict (organization_id, source_platform, external_order_id) do update set
           source_order_status=excluded.source_order_status, status=excluded.status,
           paid_at=excluded.paid_at, logistics_company=excluded.logistics_company,
           tracking_number=coalesce(excluded.tracking_number,sellyond.procurement_orders.tracking_number),
           goods_total_amount=excluded.goods_total_amount, shipping_fee_amount=excluded.shipping_fee_amount,
           seller_adjustment_amount=excluded.seller_adjustment_amount, implicit_discount_amount=excluded.implicit_discount_amount,
           paid_total_amount=excluded.paid_total_amount, last_import_job_id=excluded.last_import_job_id,
           updated_at=now()
         returning id`,
        insertParams,
      )
      orderId = inserted.rows[0]?.id
    } else {
      await client.query(
        `update sellyond.procurement_orders set source_order_status=$3::text, status=$4::text, paid_at=$5::timestamptz,
           logistics_company=coalesce($6::text,logistics_company), tracking_number=coalesce($7::text,tracking_number),
           goods_total_amount=$8::numeric, shipping_fee_amount=$9::numeric, seller_adjustment_amount=$10::numeric,
           implicit_discount_amount=$11::numeric, paid_total_amount=$12::numeric, last_import_job_id=$13::uuid,
           last_actor_id=$14::uuid, updated_at=now()
         where organization_id=$1 and id=$2 and (
           source_order_status is distinct from $3::text
           or status is distinct from $4::text
           or paid_at is distinct from $5::timestamptz
           or goods_total_amount is distinct from $8::numeric
           or shipping_fee_amount is distinct from $9::numeric
           or seller_adjustment_amount is distinct from $10::numeric
           or implicit_discount_amount is distinct from $11::numeric
           or paid_total_amount is distinct from $12::numeric
           or ($6::text is not null and logistics_company is distinct from $6::text)
           or ($7::text is not null and tracking_number is distinct from $7::text)
         )`,
        [organizationId, orderId, line.sourceOrderStatus, line.orderStatus, line.paidAt,
          line.logisticsCompany, line.trackingNumber, line.goodsTotalAmount, line.shippingFeeAmount,
          line.sellerAdjustmentAmount, line.implicitDiscountAmount, line.paidTotalAmount, jobId, userId],
      )
    }
    if (!orderId) throw new AppError('procurement_order_write_failed', 503)
    await client.query(`update sellyond.procurement_orders set partial_refund_suspected=$3,suspected_refund_diff_amount=$4::numeric where organization_id=$1 and id=$2`,
      [organizationId, orderId, line.partialRefundSuspected, line.partialRefundSuspected ? line.suspectedRefundDiffAmount : null])
    // 重复导入同一订单时补齐缺失的供应商关联，不覆盖已存在关联，保持幂等。
    if (supplierLinkAvailable && matchedSupplier) {
      await client.query(
        `update sellyond.procurement_orders
         set supplier_id=$3, updated_at=now()
         where organization_id=$1 and id=$2 and supplier_id is null`,
        [organizationId, orderId, matchedSupplier.id],
      )
    }

    const existing = await client.query<Record<string, unknown>>(
      `select id, source_order_status, external_product_title, external_spec_text, external_supplier_sku_code,
              external_model, unit_code, tracking_number, ordered_qty, unit_price_raw, line_goods_amount_raw, line_goods_amount_net
       from sellyond.procurement_order_lines
       where organization_id=$1 and procurement_order_id=$2 and external_line_id=$3 for update`,
      [organizationId, orderId, line.externalLineId],
    )
    const values = [line.sourceOrderStatus, line.productTitle, line.specText, line.supplierSkuCode, line.model, line.unitCode,
      line.trackingNumber, line.orderedQty, line.unitPrice, line.lineGoodsAmountRaw, line.lineGoodsAmountNet]
    if (!existing.rows[0]) {
      await client.query(
        `insert into sellyond.procurement_order_lines
           (organization_id, procurement_order_id, external_line_id, source_row_number, source_order_status,
            external_product_id, external_sku_id, external_product_title, external_spec_text,
            external_supplier_sku_code, external_model, unit_code, tracking_number, ordered_qty,
            unit_price_raw, line_goods_amount_raw, line_goods_amount_net, last_import_job_id,source_line_missing,source_missing_at,source_missing_import_job_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,false,null,null)`,
        [organizationId, orderId, line.externalLineId, line.rowNumber, line.sourceOrderStatus,
          line.externalProductId, line.externalSkuId, line.productTitle, line.specText,
          line.supplierSkuCode, line.model, line.unitCode, line.trackingNumber, line.orderedQty,
          line.unitPrice, line.lineGoodsAmountRaw, line.lineGoodsAmountNet, jobId],
      )
      return 'created'
    }
    const prior = existing.rows[0]!
    const previous = [prior.source_order_status, prior.external_product_title, prior.external_spec_text,
      prior.external_supplier_sku_code, prior.external_model, prior.unit_code, prior.tracking_number,
      prior.ordered_qty, prior.unit_price_raw, prior.line_goods_amount_raw, prior.line_goods_amount_net].map((value) => String(value ?? ''))
    const current = values.map((value) => String(value ?? ''))
    if (previous.every((value, index) => value === current[index])) return 'skipped'
    await client.query(
      `update sellyond.procurement_order_lines set source_row_number=$4, source_order_status=$5,
         external_product_title=$6, external_spec_text=$7, external_supplier_sku_code=$8,
         external_model=$9, unit_code=$10, tracking_number=$11, ordered_qty=$12, unit_price_raw=$13,
         line_goods_amount_raw=$14, line_goods_amount_net=$15, last_import_job_id=$16, source_line_missing=false,source_missing_at=null,source_missing_import_job_id=null,updated_at=now()
       where organization_id=$1 and procurement_order_id=$2 and external_line_id=$3`,
      [organizationId, orderId, line.externalLineId, line.rowNumber, line.sourceOrderStatus,
        line.productTitle, line.specText, line.supplierSkuCode, line.model, line.unitCode,
        line.trackingNumber, line.orderedQty, line.unitPrice, line.lineGoodsAmountRaw,
        line.lineGoodsAmountNet, jobId],
    )
    return 'updated'
  }
}

async function recordRow(client: Queryable, organizationId: string, jobId: string, rowNumber: number,
  externalOrderId: string | null, externalLineId: string | null,
  outcome: 'created' | 'updated' | 'skipped' | 'failed', errorCode: string | null) {
  await client.query(
    `insert into sellyond.procurement_import_rows
       (organization_id, import_job_id, row_number, external_order_id, external_line_id, outcome, error_code)
     values ($1,$2,$3,$4,$5,$6,$7)`,
    [organizationId, jobId, rowNumber, externalOrderId, externalLineId, outcome, errorCode],
  )
}

function normalizeSupplierName(value: string) {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase()
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

/** 中文短语拆成相邻双字词，英文与数字保留完整 token，供标题和规格 Jaccard 使用。 */
function tokens(value: string) {
  const result = new Set<string>()
  for (const token of value.toLocaleLowerCase().normalize('NFKC').match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? []) {
    if (!/^[\p{Script=Han}]+$/u.test(token) || token.length < 2) result.add(token)
    else for (let index = 0; index < token.length - 1; index += 1) result.add(token.slice(index, index + 2))
  }
  return result
}

function jaccard(left: Set<string>, right: Set<string>) {
  if (!left.size || !right.size) return 0
  let intersection = 0
  for (const token of left) if (right.has(token)) intersection += 1
  return intersection / (left.size + right.size - intersection)
}

/** 提取两个词集的有序交集，供前端高亮与具体命中原因生成使用。 */
function intersectTokens(left: Set<string>, right: Set<string>) {
  if (!left.size || !right.size) return []
  const matched: string[] = []
  for (const token of left) if (right.has(token)) matched.push(token)
  return matched
}

/** 去除规格字符串中的属性名前缀（如“颜色:”“规格型号--”），避免键名稀释或误命中。 */
function stripSpecKeyPrefixes(specText: string) {
  return specText
    .split(/[;；,/，\n]+/u)
    .map((segment) => {
      const trimmed = segment.trim()
      const matched = trimmed.match(/^[\p{Script=Han}a-zA-Z0-9_\s]{1,10}(?:--|::|[:：])\s*(.+)$/u)
      return (matched?.[1] ?? trimmed).trim()
    })
    .filter(Boolean)
    .join(' ')
}

/** 提取 SKU 属性对象中的可读规格值，供相似度打分与命中词回显使用。 */
function extractVariantValueText(attributes: Record<string, unknown> | null | undefined) {
  return Object.values(attributes ?? {})
    .filter((value) => value !== null && value !== undefined && String(value).trim() !== '')
    .map((value) => stripSpecKeyPrefixes(String(value)))
    .filter(Boolean)
    .join(' ')
}

/** 优先输出命中的完整规格值（如“豆沙色”）；若无整值命中则合并重叠双字词作为兜底。 */
function extractMatchedSpecLabels(
  attributes: Record<string, unknown> | null | undefined,
  sourceSpecTokens: Set<string>,
  matchedSpecTokens: string[],
) {
  if (!matchedSpecTokens.length) return []
  const matchedValues: string[] = []
  for (const rawValue of Object.values(attributes ?? {})) {
    if (rawValue === null || rawValue === undefined) continue
    const cleaned = stripSpecKeyPrefixes(String(rawValue))
    if (!cleaned) continue
    const valueTokens = tokens(cleaned)
    if (intersectTokens(sourceSpecTokens, valueTokens).length > 0 && !matchedValues.includes(cleaned)) {
      matchedValues.push(cleaned)
    }
  }
  if (matchedValues.length) return matchedValues.slice(0, 3)
  return mergeOverlappingBigrams(matchedSpecTokens).slice(0, 3)
}

/** 将相邻重叠的中文双字词还原为连续短语（如 ["豆沙","沙色"] -> ["豆沙色"]）。 */
function mergeOverlappingBigrams(items: string[]) {
  const merged: string[] = []
  for (const item of items) {
    const previous = merged[merged.length - 1]
    if (previous && item.length === 2 && previous.endsWith(item[0]!)) {
      merged[merged.length - 1] = `${previous}${item[1]}`
    } else {
      merged.push(item)
    }
  }
  return merged
}

/** 生成面向业务的中文命中理由，明确区分规格命中与规格未命中，不暴露内部层级术语。 */
function buildSimilarityReason(input: {
  historyScore: number
  titleScore: number
  modelScore: number
  hasSourceSpec: boolean
  matchedSpecLabels: string[]
}) {
  const parts: string[] = []
  if (input.historyScore > 0) parts.push('同供应商历史商品')
  if (input.titleScore > 0) {
    if (input.hasSourceSpec && input.matchedSpecLabels.length === 0) {
      parts.push('仅名称重合（规格未命中）')
    } else {
      parts.push('商品名称重合')
    }
  }
  if (input.matchedSpecLabels.length > 0) {
    parts.push(`规格命中：${input.matchedSpecLabels.join('、')}`)
  }
  if (input.modelScore > 0) parts.push('型号/货号命中')
  return parts.join(' + ') || '全组织有效 SKU'
}
