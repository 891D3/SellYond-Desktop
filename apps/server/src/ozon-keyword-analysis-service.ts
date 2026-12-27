import type { CapabilityService } from './capability-service.js'
import type { Database } from './db.js'
import { AppError } from './errors.js'
import { OzonKeywordAnalysisAuthorization } from './ozon-keywords-api.js'
import { normalizeRussianQuery, normalizeRussianTokenSet } from './ozon-keywords-domain.js'
import {
  attributionWindows, baselineBucket, classifyQuadrant, decomposeOrderDelta, periodMetric,
  targetHitRate, type KeywordBucket,
} from './ozon-keyword-attribution.js'

type StoreRow = { id: string; account_name: string | null }
type SnapshotRow = KeywordBucket & { sku: string; query_norm: string; query_raw: string; avg_position: number | null; zhTranslation?: string; zhIntentNote?: string | null }
type TrendPoint = { start: string; end: string; buyersSearched: number; orderedItems: number }
type OptimizationMarker = { sku: string; batch_id: string; effective_at: string }

/** 会话认证的关键词分析读写服务；所有数据 SQL 均同时限制组织和店铺。 */
export class OzonKeywordAnalysisService {
  private readonly authorization: OzonKeywordAnalysisAuthorization

  constructor(private readonly database: Database, capabilities: CapabilityService) {
    this.authorization = new OzonKeywordAnalysisAuthorization(capabilities)
  }

  async stores(userId: string, organizationId: string) {
    await this.authorization.requireView(userId, organizationId)
    const result = await this.database.query<StoreRow>(
      `select id,account_name from sellyond.channel_accounts where organization_id=$1 and platform_type='ozon' and status='active' order by created_at,id`, [organizationId],
    )
    return result.rows.map((row) => ({ id: row.id, accountName: row.account_name }))
  }

  private async store(userId: string, organizationId: string, storeId: string, edit = false) {
    await (edit ? this.authorization.requireEdit(userId, organizationId) : this.authorization.requireView(userId, organizationId))
    const result = await this.database.query<StoreRow>(
      `select id,account_name from sellyond.channel_accounts
       where organization_id=$1 and id=$2 and platform_type='ozon' and status='active'`, [organizationId, storeId],
    )
    if (!result.rowCount) throw new AppError('not_found', 404)
    return result.rows[0]!
  }

  /** 批量弱关联线上 Ozon 图片；歧义 SKU 返回空值，查询同时受组织/店铺/外部 SKU 约束。 */
  async skuImages(userId: string, organizationId: string, storeId: string, skus: string[]) {
    await this.store(userId, organizationId, storeId)
    const unique = [...new Set(skus.filter((sku) => sku.length > 0 && sku.length <= 160))].slice(0, 200)
    const result = await this.database.query<{ ozon_sku: string; product_image_url: string | null; product_name: string | null; offer_id: string | null }>(
      `with requested as (select unnest($3::text[]) as ozon_sku), matches as (
         select requested.ozon_sku,listing.id,listing.title,listing.external_listing_id,
           coalesce(details.primary_image_url,details.image_urls->>0) as product_image_url,
           count(*) over(partition by requested.ozon_sku) as match_count
         from requested join sellyond.channel_listing_identifiers identifier on identifier.organization_id=$1 and identifier.channel_account_id=$2
           and identifier.identifier_type='channel_sku' and identifier.identifier_value=requested.ozon_sku and identifier.valid_to is null
         join sellyond.channel_listings listing on listing.organization_id=identifier.organization_id and listing.channel_account_id=identifier.channel_account_id and listing.id=identifier.channel_listing_id and listing.status='active'
         left join sellyond.channel_listing_current_details details on details.organization_id=listing.organization_id and details.channel_account_id=listing.channel_account_id and details.channel_listing_id=listing.id
       ) select requested.ozon_sku,case when matches.match_count=1 then matches.product_image_url else null end as product_image_url,
         case when matches.match_count=1 then matches.title else null end as product_name,case when matches.match_count=1 then matches.external_listing_id else null end as offer_id
       from requested left join matches using(ozon_sku)`, [organizationId, storeId, unique],
    )
    return Object.fromEntries(result.rows.map((row) => [row.ozon_sku, { productImageUrl: row.product_image_url, productName: row.product_name, offerId: row.offer_id }]))
  }

  async overview(userId: string, organizationId: string, storeId: string, filters: { from?: string; to?: string; sku?: string; term?: string; onlyOrderTerms?: boolean; onlyEmbeddedTerms?: boolean }) {
    const store = await this.store(userId, organizationId, storeId)
    const latestRun = await this.database.query<{ failure_code: string | null; finished_at: string | null; status: string }>(
      `select failure_code,finished_at,status from sellyond.collection_runs
       where organization_id=$1 and store_id=$2 order by started_at desc limit 1`, [organizationId, storeId],
    )
    const rows = await this.database.query<SnapshotRow>(
      `select keyword.sku,keyword.query_norm,keyword.query_raw,keyword.window_start::text as start,keyword.window_end::text as "end",
         keyword.buyers_searched as "buyersSearched",keyword.ordered_items as "orderedItems",keyword.ordered_amount_cny::float8 as "orderedAmount",keyword.avg_position,
         coalesce(translation.zh_translation,'') as "zhTranslation",translation.zh_intent_note as "zhIntentNote"
       from sellyond.v_latest_query_window keyword
       left join sellyond.dim_term_translations translation on translation.organization_id=keyword.organization_id and translation.store_id=keyword.store_id and translation.query_norm=keyword.query_norm
       where keyword.organization_id=$1 and keyword.store_id=$2 and ($3::date is null or keyword.window_end >= $3::date)
         and ($4::date is null or keyword.window_start <= $4::date)
         and ($5::text is null or keyword.sku ilike '%'||$5||'%' or exists (select 1 from sellyond.channel_listing_identifiers identifier
           join sellyond.channel_listings listing on listing.organization_id=identifier.organization_id and listing.channel_account_id=identifier.channel_account_id and listing.id=identifier.channel_listing_id
           where identifier.organization_id=keyword.organization_id and identifier.channel_account_id=keyword.store_id and identifier.valid_to is null
             and identifier.identifier_type='channel_sku' and identifier.identifier_value=keyword.sku
             and (keyword.sku ilike '%'||$5||'%' or listing.external_listing_id ilike '%'||$5||'%' or listing.title ilike '%'||$5||'%' )))
         and ($6::text is null or keyword.query_norm like '%'||$6||'%')
         and (not $7::boolean or coalesce(keyword.ordered_items,0)>0)
         and (not $8::boolean or ($5::text is not null and exists(select 1 from sellyond.optimization_batches batch
           where batch.organization_id=keyword.organization_id and batch.store_id=keyword.store_id and batch.sku=keyword.sku
             and batch.effective_at <= now() and keyword.query_norm in (select lower(term.value) from jsonb_array_elements_text(batch.target_keywords_json) as term(value)))))
       order by keyword.ordered_items desc,keyword.buyers_searched desc,keyword.query_raw asc limit 5000`, [organizationId, storeId, filters.from ?? null, filters.to ?? null, filters.sku?.trim() || null, filters.term ?? null, filters.onlyOrderTerms ?? false, filters.onlyEmbeddedTerms ?? false],
    )
    const skuRows = await this.database.query<KeywordBucket & { sku: string }>(
      `select sku,window_start::text as start,window_end::text as "end",buyers_searched as "buyersSearched",
         ordered_items as "orderedItems",ordered_amount_cny::float8 as "orderedAmount"
       from sellyond.v_latest_sku_window where organization_id=$1 and store_id=$2
         and ($3::date is null or window_end >= $3::date) and ($4::date is null or window_start <= $4::date)
         and ($5::text is null or sellyond.v_latest_sku_window.sku ilike '%'||$5||'%' or exists (select 1 from sellyond.channel_listing_identifiers identifier join sellyond.channel_listings listing on listing.organization_id=identifier.organization_id and listing.channel_account_id=identifier.channel_account_id and listing.id=identifier.channel_listing_id where identifier.organization_id=sellyond.v_latest_sku_window.organization_id and identifier.channel_account_id=sellyond.v_latest_sku_window.store_id and identifier.identifier_type='channel_sku' and identifier.identifier_value=sellyond.v_latest_sku_window.sku and identifier.valid_to is null and (sellyond.v_latest_sku_window.sku ilike '%'||$5||'%' or listing.external_listing_id ilike '%'||$5||'%' or listing.title ilike '%'||$5||'%' )))
         and (not $6::boolean or exists(select 1 from sellyond.v_latest_query_window query where query.organization_id=sellyond.v_latest_sku_window.organization_id and query.store_id=sellyond.v_latest_sku_window.store_id and query.sku=sellyond.v_latest_sku_window.sku and query.window_start=sellyond.v_latest_sku_window.window_start and query.window_end=sellyond.v_latest_sku_window.window_end and query.ordered_items>0))
         and (not $7::boolean or ($5::text is not null and exists(
           select 1 from sellyond.optimization_batches batch
           where batch.organization_id=sellyond.v_latest_sku_window.organization_id and batch.store_id=sellyond.v_latest_sku_window.store_id
             and batch.sku=sellyond.v_latest_sku_window.sku and batch.effective_at<=now()
             and exists(select 1 from sellyond.v_latest_query_window embedded
               where embedded.organization_id=batch.organization_id and embedded.store_id=batch.store_id and embedded.sku=batch.sku
                 and embedded.window_start=sellyond.v_latest_sku_window.window_start and embedded.window_end=sellyond.v_latest_sku_window.window_end
                 and embedded.query_norm in (select lower(term.value) from jsonb_array_elements_text(batch.target_keywords_json) as term(value))))))
         and ($8::text is null or exists(select 1 from sellyond.v_latest_query_window query
           where query.organization_id=sellyond.v_latest_sku_window.organization_id and query.store_id=sellyond.v_latest_sku_window.store_id
             and query.sku=sellyond.v_latest_sku_window.sku and query.window_start=sellyond.v_latest_sku_window.window_start
             and query.window_end=sellyond.v_latest_sku_window.window_end and query.query_norm like '%'||$8||'%')) order by window_end desc,sku limit 1000`,
      [organizationId, storeId, filters.from ?? null, filters.to ?? null, filters.sku?.trim() || null, filters.onlyOrderTerms ?? false, filters.onlyEmbeddedTerms ?? false, filters.term?.trim() || null],
    )
    const latestWindowEnd = skuRows.rows[0]?.end
    const latestSkuRows = latestWindowEnd ? skuRows.rows.filter((row) => row.end === latestWindowEnd && dayCount(row.start, row.end) === 7) : []
    const trendByWindow = new Map<string, TrendPoint>()
    for (const row of skuRows.rows) {
      if (dayCount(row.start, row.end) !== 7) continue
      const key = `${row.start}:${row.end}`
      const point = trendByWindow.get(key) ?? { start: row.start, end: row.end, buyersSearched: 0, orderedItems: 0 }
      point.buyersSearched += row.buyersSearched ?? 0
      point.orderedItems += row.orderedItems ?? 0
      trendByWindow.set(key, point)
    }
    const trend: TrendPoint[] = []
    for (const point of [...trendByWindow.values()].sort((left, right) => left.start.localeCompare(right.start))) {
      if (trend.length && point.start <= trend.at(-1)!.end) continue
      trend.push(point)
    }
    const markerResult = await this.database.query<OptimizationMarker>(
      `select sku,batch_id,effective_at::text from sellyond.optimization_batches
       where organization_id=$1 and store_id=$2
         and ($3::date is null or effective_at::date >= $3::date)
         and ($4::date is null or effective_at::date <= $4::date)
         and ($5::text is null or sku=$5)
       order by effective_at limit 100`,
      [organizationId, storeId, filters.from ?? null, filters.to ?? null, filters.sku ?? null],
    )
    const skuSet = new Set(latestSkuRows.map((row) => row.sku))
    const orders = latestSkuRows.reduce((sum, row) => sum + (row.orderedItems ?? 0), 0)
    const buyers = latestSkuRows.reduce((sum, row) => sum + (row.buyersSearched ?? 0), 0)
    const failureCode = latestRun.rows[0]?.failure_code
    const stale = latestRun.rows[0]?.finished_at && Date.now() - Date.parse(latestRun.rows[0].finished_at) > 7 * 86_400_000
    const status = failureCode ?? (latestRun.rows[0]?.status === 'PARTIAL' ? 'DATA_ANOMALY' : stale ? 'UPSTREAM_STALE' : null)
    const images = await this.skuImages(userId, organizationId, storeId, [...new Set([...rows.rows.map((row) => row.sku), ...skuSet])])
    return {
      store: { id: store.id, name: store.account_name },
      alert: status && ['AUTH_EXPIRED', 'DOM_CHANGED', 'UPSTREAM_STALE', 'DATA_ANOMALY'].includes(status) ? status : null,
      kpis: { watchedSkus: skuSet.size, queryCount: new Set(rows.rows.map((row) => row.query_norm)).size, buyersSearched: buyers, orderedItems: orders, s2oProxy: buyers ? orders / buyers : null },
      rows: rows.rows.map((row) => ({ ...row, ...images[row.sku] })),
      trend,
      optimizationMarkers: markerResult.rows.map((marker) => ({ ...marker, effective_at: new Date(marker.effective_at).toISOString() })),
      skuRanking: [...skuSet].map((sku) => {
        const matching = latestSkuRows.filter((row) => row.sku === sku)
        const latest = matching[0]
        const buyerSum = latest?.buyersSearched ?? 0
        const orderSum = latest?.orderedItems ?? 0
        return { sku, ...(images[sku] ?? { productImageUrl: null, productName: null, offerId: null }), buyersSearched: buyerSum, orderedItems: orderSum, s2oProxy: buyerSum ? orderSum / buyerSum : null }
      }).sort((a, b) => b.orderedItems - a.orderedItems),
    }
  }

  async attribution(userId: string, organizationId: string, storeId: string, sku: string, batchId?: string) {
    await this.store(userId, organizationId, storeId)
    const batchResult = await this.database.query<{ batch_id: string; sku: string; effective_at: string; changed_fields: string[]; confounder_flags: string[]; target_keywords_json: string[] }>(
      `select batch_id,sku,effective_at,changed_fields,confounder_flags,target_keywords_json
       from sellyond.optimization_batches where organization_id=$1 and store_id=$2 and sku=$3
         and ($4::text is null or batch_id=$4) order by effective_at desc limit 1`, [organizationId, storeId, sku, batchId ?? null],
    )
    const batch = batchResult.rows[0]
    if (!batch) throw new AppError('not_found', 404)
    const windows = attributionWindows(batch.effective_at)
    const result = await this.database.query<SnapshotRow>(
      `select sku,query_norm,query_raw,window_start::text as start,window_end::text as "end",
         buyers_searched as "buyersSearched",ordered_items as "orderedItems",ordered_amount_cny::float8 as "orderedAmount",avg_position
       from sellyond.v_latest_query_window where organization_id=$1 and store_id=$2 and sku=$3
         and window_end >= $4::date and window_start <= $5::date order by query_norm,window_start`,
      [organizationId, storeId, sku, windows.baselineEnd, windows.t28.end],
    )
    const byTerm = new Map<string, SnapshotRow[]>()
    for (const row of result.rows) byTerm.set(row.query_norm, [...(byTerm.get(row.query_norm) ?? []), row])
    const translations = await this.database.query<{ query_norm: string; query_sample_ru: string; zh_translation: string; zh_intent_note: string | null; human_verified: boolean }>(
      `select query_norm,query_sample_ru,zh_translation,zh_intent_note,human_verified from sellyond.dim_term_translations
       where organization_id=$1 and store_id=$2`, [organizationId, storeId],
    )
    const targetKeywords = (Array.isArray(batch.target_keywords_json) ? batch.target_keywords_json : []).map(normalizeRussianQuery)
    const hitRows = await this.database.query<{ query_norm: string; serp_top36: boolean; ordered: boolean }>(
      `select targets.query_norm,
         coalesce(bool_or(serp.rank_pos between 1 and 36 and not serp.has_warning),false) as serp_top36,
         coalesce(bool_or(query.ordered_items > 0),false) as ordered
       from unnest($3::text[]) targets(query_norm)
       left join sellyond.fact_serp_check serp on serp.organization_id=$1 and serp.store_id=$2 and serp.target_sku=$4
         and serp.query_norm=targets.query_norm and serp.checked_at >= $5::date and serp.checked_at < ($6::date + interval '1 day')
       left join sellyond.v_latest_query_window query on query.organization_id=$1 and query.store_id=$2 and query.sku=$4
         and query.query_norm=targets.query_norm and query.window_start >= $5::date and query.window_end <= $6::date
       group by targets.query_norm`,
      [organizationId, storeId, targetKeywords, sku, windows.t7.start, windows.t28.end],
    )
    const skuSnapshots = await this.database.query<KeywordBucket>(
      `select window_start::text as start,window_end::text as "end",buyers_searched as "buyersSearched",
         ordered_items as "orderedItems",ordered_amount_cny::float8 as "orderedAmount"
       from sellyond.v_latest_sku_window where organization_id=$1 and store_id=$2 and sku=$3
         and window_end >= $4::date and window_start <= $5::date order by window_start`,
      [organizationId, storeId, sku, windows.baselineEnd, windows.t28.end],
    )
    const translationByTerm = new Map(translations.rows.map((row) => [row.query_norm, row]))
    const terms = [...byTerm].map(([queryNorm, snapshots]) => {
      const baseline = baselineBucket(snapshots, batch.effective_at)
      const current = snapshots.filter((row) => row.start >= windows.t28.start && row.end <= windows.t28.end)
      const beforeMetric = baseline ? periodMetric([baseline], { start: baseline.start, end: baseline.end }) : null
      const afterMetric = periodMetric(current, windows.t28)
      const sumMetric = (start: string, end: string) => periodMetric(snapshots, { start, end })
      const translation = translationByTerm.get(queryNorm)
      return {
        queryNorm, queryRu: snapshots[0]?.query_raw ?? translation?.query_sample_ru ?? queryNorm,
        translation: translation?.zh_translation ?? '', intent: translation?.zh_intent_note ?? null,
        humanVerified: translation?.human_verified ?? false,
        baseline: beforeMetric,
        t7: sumMetric(windows.t7.start, windows.t7.end), t14: sumMetric(windows.t14.start, windows.t14.end),
        t28: afterMetric, cumulative28: sumMetric(windows.cumulative28.start, windows.cumulative28.end),
        quadrant: classifyQuadrant({ beforeBuyers: beforeMetric?.buyersSearched ?? null, afterBuyers: afterMetric.buyersSearched,
          beforeOrders: beforeMetric?.orderedItems ?? null, afterOrders: afterMetric.orderedItems }),
      }
    }).sort((left, right) => Number(right.quadrant === 'lost') - Number(left.quadrant === 'lost')
      || (right.baseline?.orderedItems ?? 0) - (left.baseline?.orderedItems ?? 0))
    const hitRates = {
      exposure: targetHitRate(targetKeywords, result.rows.filter((row) => row.start >= windows.t7.start && row.end <= windows.t28.end).map((row) => row.query_norm)),
      serpTop36: targetHitRate(targetKeywords, hitRows.rows.filter((row) => row.serp_top36).map((row) => row.query_norm)),
      ordered: targetHitRate(targetKeywords, hitRows.rows.filter((row) => row.ordered).map((row) => row.query_norm)),
    }
    const skuBefore = baselineBucket(skuSnapshots.rows, batch.effective_at)
    const skuAfter = periodMetric(skuSnapshots.rows, windows.t28)
    const targetTerms = terms.filter((item) => targetKeywords.includes(item.queryNorm))
    const targetBeforeOrders = targetTerms.reduce((sum, item) => sum + (item.baseline?.orderedItems ?? 0), 0)
    const targetAfterOrders = targetTerms.reduce((sum, item) => sum + (item.t28.orderedItems ?? 0), 0)
    const orderDelta = decomposeOrderDelta(skuBefore?.orderedItems ?? null, skuAfter.orderedItems,
      skuBefore ? targetAfterOrders - targetBeforeOrders : null)
    return { batch, windows, transition: transitionMetric(result.rows, windows.transition.start), terms, hitRates, orderDelta }
  }

  async saveTranslation(userId: string, organizationId: string, storeId: string, input: { queryNorm: string; queryRu: string; translation: string; intent: string | null }) {
    await this.store(userId, organizationId, storeId, true)
    const queryNorm = normalizeRussianQuery(input.queryRu)
    if (queryNorm !== input.queryNorm) throw new AppError('invalid_translation', 400)
    await this.database.query(
      `insert into sellyond.dim_term_translations(organization_id,store_id,query_norm,query_sample_ru,token_set_norm,zh_translation,zh_intent_note,human_verified,updated_at)
       values($1,$2,$3,$4,$5,$6,$7,true,now())
       on conflict(organization_id,store_id,query_norm) do update set query_sample_ru=excluded.query_sample_ru,
         zh_translation=excluded.zh_translation,zh_intent_note=excluded.zh_intent_note,human_verified=true,updated_at=now()`,
      [organizationId, storeId, queryNorm, input.queryRu, normalizeRussianTokenSet(input.queryRu), input.translation, input.intent],
    )
    return { ok: true, humanVerified: true }
  }

  /** 查询指定词的连续七日窗口与最近 SERP 历史；不合并重叠窗口。 */
  async trajectory(userId: string, organizationId: string, storeId: string, queryNorm: string, sku?: string) {
    await this.store(userId, organizationId, storeId)
    const trend = await this.database.query(
      `select window_start::text as start,window_end::text as "end",sku,buyers_searched as "buyersSearched",ordered_items as "orderedItems"
       from sellyond.v_latest_query_window where organization_id=$1 and store_id=$2 and query_norm=$3
         and ($4::text is null or sku=$4) order by window_end desc limit 52`, [organizationId, storeId, queryNorm, sku ?? null],
    )
    const translation = await this.database.query(
      `select query_sample_ru as "queryRu",zh_translation as translation,zh_intent_note as intent,human_verified as "humanVerified"
       from sellyond.dim_term_translations where organization_id=$1 and store_id=$2 and query_norm=$3`, [organizationId, storeId, queryNorm],
    )
    const serp = await this.database.query(
      `select checked_at as "checkedAt",target_sku as sku,region,found_in_top_n as "foundInTopN",rank_pos as "rankPos",has_warning as "hasWarning",warning_text as "warningText",competitors_json as competitors
       from sellyond.fact_serp_check where organization_id=$1 and store_id=$2 and query_norm=$3 and ($4::text is null or target_sku=$4)
       order by checked_at desc limit 20`, [organizationId, storeId, queryNorm, sku ?? null],
    )
    const competitorSkus = serp.rows.flatMap((row) => Array.isArray(row.competitors) ? row.competitors.flatMap((competitor: unknown) => competitor && typeof competitor === 'object' && typeof (competitor as { sku?: unknown }).sku === 'string' ? [(competitor as { sku: string }).sku] : []) : [])
    const images = await this.skuImages(userId, organizationId, storeId, [...trend.rows.map((row) => row.sku), ...serp.rows.map((row) => row.sku), ...competitorSkus])
    return {
      queryNorm, translation: translation.rows[0] ?? null,
      series: trend.rows.reverse().map((row) => ({ ...row, ...images[row.sku] })),
      serp: serp.rows.map((row) => ({ ...row, ...images[row.sku], competitors: Array.isArray(row.competitors) ? row.competitors.map((competitor: unknown) => competitor && typeof competitor === 'object' && typeof (competitor as { sku?: unknown }).sku === 'string' ? { ...competitor, ...images[(competitor as { sku: string }).sku] } : competitor) : [] })),
    }
  }

  async batches(userId: string, organizationId: string, storeId: string, filters: { page: number; pageSize: number; sku?: string; type?: string; from?: string; to?: string }) {
    await this.store(userId, organizationId, storeId)
    const values = [organizationId, storeId, filters.sku ?? null, filters.type ?? null, filters.from ?? null, filters.to ?? null]
    const count = await this.database.query<{ total: string }>(
      `select count(*)::text as total from sellyond.optimization_batches where organization_id=$1 and store_id=$2
       and ($3::text is null or sku=$3) and ($4::text is null or batch_type=$4) and ($5::date is null or effective_at::date >= $5::date) and ($6::date is null or effective_at::date <= $6::date)`, values,
    )
    const rows = await this.database.query(
      `select batch_id as "batchId",sku,effective_at as "effectiveAt",batch_type as type,changed_fields as "changedFields",target_keywords_json as "targetKeywords",removed_keywords_json as "removedKeywords",confounder_flags as confounders,hypothesis,review_note as "reviewNote"
       from sellyond.optimization_batches where organization_id=$1 and store_id=$2
       and ($3::text is null or sku=$3) and ($4::text is null or batch_type=$4) and ($5::date is null or effective_at::date >= $5::date) and ($6::date is null or effective_at::date <= $6::date)
       order by effective_at desc limit $7 offset $8`, [...values, filters.pageSize, (filters.page - 1) * filters.pageSize],
    )
    const images = await this.skuImages(userId, organizationId, storeId, rows.rows.map((row) => row.sku))
    return { rows: rows.rows.map((row) => ({ ...row, ...images[row.sku] })), total: Number(count.rows[0]?.total ?? 0), page: filters.page, pageSize: filters.pageSize }
  }

  async createBatch(userId: string, organizationId: string, storeId: string, input: { batchId: string; sku: string; effectiveAt: string; type: string; changedFields: string[]; targetKeywords: string[]; removedKeywords: string[]; confounders: string[]; hypothesis: string | null; reviewNote: string | null }) {
    await this.store(userId, organizationId, storeId, true)
    await this.database.query(
      `insert into sellyond.optimization_batches(batch_id,organization_id,store_id,sku,effective_at,batch_type,changed_fields,target_keywords_json,removed_keywords_json,confounder_flags,hypothesis,review_note)
       values($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12)`,
      [input.batchId, organizationId, storeId, input.sku, input.effectiveAt, input.type, input.changedFields, JSON.stringify(input.targetKeywords), JSON.stringify(input.removedKeywords), input.confounders, input.hypothesis, input.reviewNote],
    )
    return { batchId: input.batchId }
  }

  async ops(userId: string, organizationId: string, storeId: string, page: number, pageSize: number) {
    await this.store(userId, organizationId, storeId)
    const result = await this.database.query(
      `with recent as (select run_id,source_type,snapshot_date,collector_version,status,started_at,finished_at,failure_code,error_summary,stats_json from sellyond.collection_runs where organization_id=$1 and store_id=$2 order by started_at desc limit 30)
       select run_id as "runId",source_type as "sourceType",snapshot_date::text as "snapshotDate",collector_version as "collectorVersion",status,started_at as "startedAt",finished_at as "finishedAt",failure_code as "failureCode",error_summary as "errorSummary",stats_json as stats from recent order by started_at desc limit $3 offset $4`,
      [organizationId, storeId, pageSize, (page - 1) * pageSize],
    )
    const total = await this.database.query<{ total: string }>(`select least(count(*),30)::text as total from sellyond.collection_runs where organization_id=$1 and store_id=$2`, [organizationId, storeId])
    return { rows: result.rows.map((row) => {
      const runtimeMs = row.finishedAt ? Math.max(0, Date.parse(String(row.finishedAt)) - Date.parse(String(row.startedAt))) : Math.max(0, Date.now() - Date.parse(String(row.startedAt)))
      const lagMs = row.finishedAt ? Math.max(0, Date.now() - Date.parse(String(row.finishedAt))) : null
      return { ...row, runtimeMs, lagMs, timedOut: row.status === 'RUNNING' && runtimeMs > 7_200_000 }
    }), total: Number(total.rows[0]?.total ?? 0), page, pageSize }
  }

  async timeOutRun(userId: string, organizationId: string, storeId: string, runId: string) {
    await this.store(userId, organizationId, storeId, true)
    return this.database.transaction(async (client) => {
      const result = await client.query(`update sellyond.collection_runs set status='TIMED_OUT',finished_at=now(),failure_code='COLLECTOR_TIMEOUT',error_summary='Closed by organization operator after timeout' where organization_id=$1 and store_id=$2 and run_id=$3 and status='RUNNING' and started_at < now()-interval '2 hours' returning run_id`, [organizationId, storeId, runId])
      if (!result.rowCount) throw new AppError('not_found', 404)
      await client.query(`insert into sellyond.organization_audit_events(organization_id,actor_user_id,action,subject_type,subject_id,details) values($1,$2::uuid,'ozon.keyword.collection_run.timed_out','ozon_keyword_collection_run',null,$3::jsonb)`, [organizationId, userId, JSON.stringify({ store_id: storeId, run_id: runId })])
      return { runId, status: 'TIMED_OUT' }
    })
  }

  async jobs(userId: string, organizationId: string, storeId: string, page: number, pageSize: number) {
    await this.store(userId, organizationId, storeId)
    const result = await this.database.query(`select job_id as "jobId",sku,query_raw as "queryRaw",region,priority,status,scheduled_for as "scheduledFor",created_at as "createdAt" from sellyond.serp_check_jobs where organization_id=$1 and store_id=$2 order by created_at desc limit $3 offset $4`, [organizationId, storeId, pageSize, (page - 1) * pageSize])
    const total = await this.database.query<{ total: string }>(`select count(*)::text as total from sellyond.serp_check_jobs where organization_id=$1 and store_id=$2`, [organizationId, storeId])
    return { rows: result.rows, total: Number(total.rows[0]?.total ?? 0), page, pageSize }
  }

  async createJob(userId: string, organizationId: string, storeId: string, input: { jobId: string; sku: string; queryRaw: string; region: string; priority: number; scheduledFor: string }) {
    await this.store(userId, organizationId, storeId, true)
    await this.database.query(`insert into sellyond.serp_check_jobs(job_id,organization_id,store_id,sku,query_raw,region,priority,scheduled_for) values($1,$2,$3,$4,$5,$6,$7,$8)`, [input.jobId, organizationId, storeId, input.sku, input.queryRaw, input.region, input.priority, input.scheduledFor])
    return { jobId: input.jobId }
  }

  async cancelJob(userId: string, organizationId: string, storeId: string, jobId: string) {
    await this.store(userId, organizationId, storeId, true)
    const result = await this.database.query(`delete from sellyond.serp_check_jobs where organization_id=$1 and store_id=$2 and job_id=$3 and status='PENDING' returning job_id`, [organizationId, storeId, jobId])
    if (!result.rowCount) throw new AppError('not_found', 404)
    return { jobId, cancelled: true }
  }
}

function transitionMetric(rows: SnapshotRow[], date: string) {
  const daily = rows.filter((row) => row.start === date && row.end === date)
  if (!daily.length) return { buyersSearched: null, buyerWeeks: null, orderedItems: null, orderedAmount: null, s2oProxy: null, status: 'pending' as const, expectedDate: addDays(date, 2) }
  const buyers = daily.reduce((sum, row) => sum + (row.buyersSearched ?? 0), 0)
  const orders = daily.reduce((sum, row) => sum + (row.orderedItems ?? 0), 0)
  const amount = daily.reduce((sum, row) => sum + (row.orderedAmount ?? 0), 0)
  return { buyersSearched: buyers, buyerWeeks: buyers, orderedItems: orders, orderedAmount: amount, s2oProxy: buyers ? orders / buyers : null, status: 'ready' as const, expectedDate: null }
}

function addDays(date: string, amount: number) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + amount * 86_400_000).toISOString().slice(0, 10)
}

function dayCount(start: string, end: string) {
  return (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000 + 1
}
