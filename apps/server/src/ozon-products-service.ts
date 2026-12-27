import { AppError, isUniqueViolation } from './errors.js'
import type { Database, Queryable } from './db.js'
import { CapabilityService } from './capability-service.js'
import { normalizeOzonProductStatus, OzonClient, type OzonWarehouse } from './ozon-client.js'
import { OzonCredentialProvider } from './ozon-credential-provider.js'
import type { OzonProductListItem, OzonProductListPage, OzonProductSource } from './ozon-client.js'

type Visibility = 'IN_SALE' | 'ARCHIVED' | 'ALL'
type ProductSyncObservation = {
  item: OzonProductListItem
  visibilities: Set<Visibility>
  sources: OzonProductSource[]
}
type MetricSourceState = { status: 'succeeded' | 'failed' | 'unknown' | 'partial' | 'paused'; checkedAt: string; succeededAt: string | null; errorCategory: string | null; upstreamStatus?: number | null; sourceApi?: string }
type MetricListing = {
  id: string; productId: string; offerId: string; sku: string | null;
  volumeWeightValue: string | null;
  metricState: Record<string, MetricSourceState>; warehouseDetails: Record<string, unknown>
}
type StoredPriceValue = { amount: string | null; currencyCode: string | null }

function recordValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function storedPriceValue(prices: Record<string, unknown>, key: string): StoredPriceValue {
  const value = recordValue(prices[key])
  return {
    amount: typeof value.amount === 'string' ? value.amount : null,
    currencyCode: typeof value.currencyCode === 'string' ? value.currencyCode : null,
  }
}

const LIST_PAGE_SIZE = 100
const MAX_PAGES_PER_RUN = 100_000
const knownPriceCurrencies = new Set(['RUB', 'BYN', 'KZT', 'EUR', 'USD', 'CNY'])
const metricSourceApis: Record<string, string> = {
  rfbsStock: '/v2/warehouse/list + /v2/product/info/stocks-by-warehouse/fbs',
  productPrice: '/v5/product/info/prices',
  marketingSellerPrice: '/v5/product/info/prices',
  minPrice: '/v5/product/info/prices',
  volumeWeight: '/v3/product/info/list + /v5/product/info/prices',
}

const legacyMetricSources = ['websitePrice', 'warehouseStock', 'stockAggregate', 'stockWarehouses', 'stockFbo'] as const

/** 仅读取一个组织内活跃 Ozon 店铺的凭证，并仅在服务端 adapter 调用链中解密。 */
export class OzonProductsService {
  private readonly warehouseCache = new Map<string, { expiresAt: number; warehouses: OzonWarehouse[] }>()

  constructor(
    private readonly database: Database,
    private readonly capabilities: CapabilityService,
    private readonly credentials: OzonCredentialProvider,
    private readonly ozon: OzonClient,
  ) {}

  async stores(userId: string, organizationId: string) {
    await this.capabilities.requireOrganizationMember(userId, organizationId)
    // 页面加载时顺手回收进程崩溃遗留的同步状态，避免 UI 无限显示 running。
    await this.database.transaction(async (client) => {
      await this.recoverInterruptedRuns(client, organizationId, userId)
    })
    const configuredIds = await this.credentials.configuredAccountIds(userId, organizationId)
    const result = await this.database.query(
      `select account.id, account.account_name,
              latest.id as last_sync_run_id, latest.status as last_sync_status,
              latest.completed_at as last_synced_at, latest.item_count as last_sync_item_count
       from sellyond.channel_accounts account
       left join lateral (
         select id, status, completed_at, item_count
         from sellyond.channel_sync_runs runs
         where runs.organization_id = account.organization_id
           and runs.channel_account_id = account.id
         order by runs.started_at desc, runs.id desc limit 1
       ) latest on true
       where account.organization_id = $1 and account.platform_type = 'ozon'
         and account.status = 'active'
       order by account.created_at, account.id`,
      [organizationId],
    )
    return result.rows.map((row) => ({
      id: row.id,
      accountName: row.account_name,
      credentialsConfigured: configuredIds.has(row.id),
      lastSyncRunId: row.last_sync_run_id,
      lastSyncStatus: row.last_sync_status,
      lastSyncedAt: row.last_synced_at,
      lastSyncItemCount: row.last_sync_item_count,
    }))
  }

  async listProducts(
    userId: string,
    organizationId: string,
    accountId: string,
    query: { status?: string; mappingStatus?: string; q?: string; cursor?: string; limit?: number },
  ) {
    await this.requireStoreMember(userId, organizationId, accountId)
    const limit = query.limit ?? 10
    const offset = query.cursor ? Number(query.cursor) : 0
    if (!Number.isInteger(limit) || limit < 1 || limit > 100
      || !Number.isSafeInteger(offset) || offset < 0
      || (query.status && !['on_sale', 'archived', 'unknown'].includes(query.status))
      || (query.mappingStatus && !['linked', 'unlinked'].includes(query.mappingStatus))
      || (query.q && (query.q.length > 120 || query.q.includes('\u0000')))) {
      throw new AppError('ozon_products_invalid_input', 400)
    }
    const countResult = await this.database.query<{ total_count: number; linked_sku_count: number }>(
      `select count(*)::int as total_count,
              count(*) filter (where linked.sku_id is not null)::int as linked_sku_count
       from sellyond.channel_listings listing
       left join sellyond.channel_listing_current_details details
         on details.organization_id = listing.organization_id
        and details.channel_listing_id = listing.id
       left join lateral (
         select identifier_value from sellyond.channel_listing_identifiers identifiers
         where identifiers.organization_id = listing.organization_id
           and identifiers.channel_account_id = listing.channel_account_id
           and identifiers.channel_listing_id = listing.id
           and identifiers.identifier_type = 'channel_sku' and identifiers.valid_to is null
         limit 1
       ) platform_sku on true
       left join lateral (
         select sku.id as sku_id
         from sellyond.listing_components component
         join sellyond.skus sku
           on sku.id = component.sku_id and sku.organization_id = component.organization_id
         join sellyond.products product
           on product.id = sku.product_id and product.organization_id = sku.organization_id
         where component.organization_id = listing.organization_id
           and component.channel_listing_id = listing.id and component.valid_to is null
         limit 1
       ) linked on true
       where listing.organization_id = $1 and listing.channel_account_id = $2
         and ($3::text is null or details.normalized_status = $3)
         and ($4::text is null or ($4 = 'linked' and linked.sku_id is not null)
           or ($4 = 'unlinked' and linked.sku_id is null))
         and ($5::text = '' or listing.external_listing_id ilike '%' || $5 || '%'
           or coalesce(listing.seller_sku, '') ilike '%' || $5 || '%'
           or coalesce(platform_sku.identifier_value, '') ilike '%' || $5 || '%'
           or coalesce(listing.title, '') ilike '%' || $5 || '%')`,
      [organizationId, accountId, query.status ?? null, query.mappingStatus ?? null, query.q ?? ''],
    )
    const result = await this.database.query(
      `select listing.id, listing.external_product_id, listing.external_listing_id,
              platform_sku.identifier_value as ozon_sku, listing.title, details.observed_visibility,
              details.normalized_status, details.observed_at,
              details.primary_image_url, details.image_urls, details.website_price,
              details.currency_code, details.warehouse_stock, details.review_count,
              details.rating, details.content_rating, details.volume_weight_value,
              details.volume_weight_unit, details.source_created_at,
              details.warehouse_stock_details, details.metric_source_state,
              linked.sku_id, linked.sku_code, linked.product_name
       from sellyond.channel_listings listing
       left join sellyond.channel_listing_current_details details
         on details.organization_id = listing.organization_id
        and details.channel_listing_id = listing.id
       left join lateral (
         select identifier_value from sellyond.channel_listing_identifiers identifiers
         where identifiers.organization_id = listing.organization_id
           and identifiers.channel_account_id = listing.channel_account_id
           and identifiers.channel_listing_id = listing.id
           and identifiers.identifier_type = 'channel_sku' and identifiers.valid_to is null
         limit 1
       ) platform_sku on true
       left join lateral (
         select sku.id as sku_id, sku.sku_code, product.name as product_name
         from sellyond.listing_components component
         join sellyond.skus sku
           on sku.id = component.sku_id and sku.organization_id = component.organization_id
         join sellyond.products product
           on product.id = sku.product_id and product.organization_id = sku.organization_id
         where component.organization_id = listing.organization_id
           and component.channel_listing_id = listing.id and component.valid_to is null
         limit 1
       ) linked on true
       where listing.organization_id = $1 and listing.channel_account_id = $2
         and ($3::text is null or details.normalized_status = $3)
         and ($4::text is null or ($4 = 'linked' and linked.sku_id is not null)
           or ($4 = 'unlinked' and linked.sku_id is null))
         and ($5::text = '' or listing.external_listing_id ilike '%' || $5 || '%'
           or coalesce(listing.seller_sku, '') ilike '%' || $5 || '%'
           or coalesce(platform_sku.identifier_value, '') ilike '%' || $5 || '%'
           or coalesce(listing.title, '') ilike '%' || $5 || '%')
       order by details.source_created_at desc nulls last, listing.id asc
       limit $6 offset $7`,
      [organizationId, accountId, query.status ?? null, query.mappingStatus ?? null, query.q ?? '', limit + 1, offset],
    )
    const hasMore = result.rows.length > limit
    const rows = result.rows.slice(0, limit)
    const counts = countResult.rows[0]
    return {
      products: rows.map((row) => {
        const storedDetails = recordValue(row.warehouse_stock_details)
        const prices = recordValue(storedDetails.productPrices)
        const rfbs = recordValue(storedDetails.rfbsStock)
        const metricSourceState = row.metric_source_state ?? {}
        const volumeWeightUnknown = metricSourceState.volumeWeight?.status === 'unknown'
        return {
          id: row.id,
          productId: row.external_product_id,
          offerId: row.external_listing_id,
          ozonSku: row.ozon_sku,
          title: row.title,
          observedVisibility: row.observed_visibility,
          status: row.normalized_status ?? 'unknown',
          observedAt: row.observed_at,
          primaryImageUrl: row.primary_image_url,
          imageUrls: Array.isArray(row.image_urls) ? row.image_urls : [],
          websitePrice: row.website_price === null ? null : String(row.website_price),
          currencyCode: row.currency_code,
          warehouseStock: row.warehouse_stock === null ? null : String(row.warehouse_stock),
          rfbsStock: typeof rfbs.value === 'string' ? rfbs.value : null,
          priceMetrics: {
            price: storedPriceValue(prices, 'price'),
            marketingSellerPrice: storedPriceValue(prices, 'marketingSellerPrice'),
            minPrice: storedPriceValue(prices, 'minPrice'),
          },
          reviewCount: row.review_count === null ? null : Number(row.review_count),
          rating: row.rating === null ? null : String(row.rating),
          contentRating: row.content_rating === null ? null : String(row.content_rating),
          // Preserve a previous DB value for recovery/history, but never present it as current
          // after a successful refresh explicitly found no weight from either source.
          volumeWeightValue: volumeWeightUnknown || row.volume_weight_value === null ? null : String(row.volume_weight_value),
          volumeWeightUnit: volumeWeightUnknown ? null : row.volume_weight_unit,
          warehouseStockDetails: storedDetails,
          metricSourceState,
          sourceCreatedAt: row.source_created_at,
          linkedSku: row.sku_id ? { id: row.sku_id, code: row.sku_code, productName: row.product_name } : null,
        }
      }),
      nextCursor: hasMore ? String(offset + limit) : null,
      totalCount: counts?.total_count ?? 0,
      linkedSkuCount: counts?.linked_sku_count ?? 0,
    }
  }

  async listSkus(userId: string, organizationId: string, query: string) {
    await this.capabilities.requireOrganizationMember(userId, organizationId)
    if (query.length > 120 || query.includes('\u0000')) throw new AppError('ozon_products_invalid_input', 400)
    const result = await this.database.query(
      `select sku.id, sku.sku_code, sku.variant_attributes, product.product_code, product.name
       from sellyond.skus sku
       join sellyond.products product
         on product.id = sku.product_id and product.organization_id = sku.organization_id
       where sku.organization_id = $1 and sku.status = 'active' and product.status = 'active'
         and ($2 = '' or sku.sku_code ilike '%' || $2 || '%'
           or product.product_code ilike '%' || $2 || '%'
           or product.name ilike '%' || $2 || '%'
           or sku.variant_attributes::text ilike '%' || $2 || '%')
       order by product.product_code, sku.sku_code limit 50`,
      [organizationId, query],
    )
    return result.rows.map((row) => ({ id: row.id, code: row.sku_code, productCode: row.product_code, productName: row.name, variantAttributes: row.variant_attributes }))
  }

  async mapSku(userId: string, organizationId: string, accountId: string, listingId: string, skuId: string) {
    await this.requireStoreMember(userId, organizationId, accountId)
    await this.database.transaction(async (client) => {
      const listing = await this.requireListing(client, organizationId, accountId, listingId, true)
      const sku = await client.query(
        `select sku.id from sellyond.skus sku
         join sellyond.products product
           on product.id = sku.product_id and product.organization_id = sku.organization_id
         where sku.organization_id = $1 and sku.id = $2
           and sku.status = 'active' and product.status = 'active'`,
        [organizationId, skuId],
      )
      if (!listing || sku.rowCount !== 1) throw new AppError('not_found', 404)
      await client.query(
        `update sellyond.listing_components
         set valid_to = now()
         where organization_id = $1 and channel_listing_id = $2 and valid_to is null`,
        [organizationId, listingId],
      )
      await client.query(
        `insert into sellyond.listing_components
           (organization_id, channel_listing_id, sku_id, quantity, last_actor_id, last_actor_type)
         values ($1, $2, $3, 1, $4, 'user')`,
        [organizationId, listingId, skuId, userId],
      )
      await this.audit(client, organizationId, userId, 'ozon.listing_sku_linked', listingId, { channelAccountId: accountId, skuId })
    })
  }

  async unmapSku(userId: string, organizationId: string, accountId: string, listingId: string) {
    await this.requireStoreMember(userId, organizationId, accountId)
    await this.database.transaction(async (client) => {
      const listing = await this.requireListing(client, organizationId, accountId, listingId, true)
      if (!listing) throw new AppError('not_found', 404)
      const changed = await client.query(
        `update sellyond.listing_components
         set valid_to = now()
         where organization_id = $1 and channel_listing_id = $2 and valid_to is null`,
        [organizationId, listingId],
      )
      if (changed.rowCount) await this.audit(client, organizationId, userId, 'ozon.listing_sku_unlinked', listingId, { channelAccountId: accountId })
    })
  }

  async sync(userId: string, organizationId: string, accountId: string, idempotencyKey: string) {
    await this.requireStoreMember(userId, organizationId, accountId)
    if (!/^[\x21-\x7e]{1,200}$/.test(idempotencyKey)) throw new AppError('ozon_products_invalid_input', 400)
    const run = await this.credentials.withAccountCredentials(userId, organizationId, accountId, 'read', async (credential) => {
      if (!credential) throw new AppError('channel_credential_storage_unavailable', 503)
      let current: { id: string; status: string; pageCount: number; itemCount: number; created: boolean }
    try {
      current = await this.database.transaction(async (client) => {
        // 网络进程意外退出后，过期 run 不会永久占住店铺的同步入口；next_cursor 留作诊断。
        await this.recoverInterruptedRuns(client, organizationId, userId, accountId)
        const existing = await client.query<{ id: string; status: string; page_count: number; item_count: number }>(
          `select id, status, page_count, item_count from sellyond.channel_sync_runs
           where organization_id = $1 and channel_account_id = $2 and idempotency_key = $3
           for update`,
          [organizationId, accountId, idempotencyKey],
        )
        if (existing.rows[0]) {
          if (existing.rows[0].status === 'running') throw new AppError('ozon_products_sync_in_progress', 409)
          return { id: existing.rows[0].id, status: existing.rows[0].status, pageCount: existing.rows[0].page_count, itemCount: existing.rows[0].item_count, created: false }
        }
        const created = await client.query<{ id: string }>(
          `insert into sellyond.channel_sync_runs
             (organization_id, channel_account_id, idempotency_key, status, visibility_filter, last_actor_id)
           values ($1, $2, $3, 'running', 'IN_SALE', $4) returning id`,
          [organizationId, accountId, idempotencyKey, userId],
        )
        return { id: created.rows[0]!.id, status: 'running', pageCount: 0, itemCount: 0, created: true }
      })
    } catch (error) {
      if (isUniqueViolation(error)) throw new AppError('ozon_products_sync_in_progress', 409)
      throw error
    }
      return current
    })
    if (run.status === 'running' && run.created) {
      // 先提交同步 run，再将完整分页流水线交给 Node API 进程执行；HTTP 请求不等待 Ozon 全量拉取。
      setTimeout(() => {
        void this.executeSyncRun(userId, organizationId, accountId, run.id).catch((error: unknown) => {
          // 数据库故障等 runner 外围错误只记录安全错误类别，不打印凭证或 Ozon 原文。
          console.error('Ozon product sync runner stopped before finalization', error instanceof AppError ? error.code : 'unexpected')
        })
      }, 0)
    }
    return this.getRun(userId, organizationId, run.id)
  }

  private async executeSyncRun(userId: string, organizationId: string, accountId: string, runId: string) {
    let status: 'succeeded' | 'partial' | 'failed' = 'succeeded'
    let errorCategory: string | null = null
    const currentVolumeWeightProductIds = new Set<string>()
    const unknownSkuOfferIds = new Set<string>()
    const productObservations = new Map<string, ProductSyncObservation>()
    const volumeWeightFailures = new Map<string, string>()
    let observedProductsPersisted = false
    try {
      await this.credentials.withAccountCredentials(userId, organizationId, accountId, 'read', async (credential) => {
        if (!credential) throw new AppError('channel_credential_storage_unavailable', 503)
        for (const visibility of ['IN_SALE', 'ARCHIVED', 'ALL'] as const) {
          let cursor = ''
          const seenCursors = new Set<string>()
          let pages = 0
          while (true) {
            pages += 1
            if (pages > MAX_PAGES_PER_RUN || (cursor && seenCursors.has(cursor))) throw new AppError('ozon_products_pagination_invalid', 503)
            if (cursor) seenCursors.add(cursor)
            await this.touchRun(organizationId, runId)
            const page = await this.ozon.listProducts(credential, { visibility, lastId: cursor, limit: LIST_PAGE_SIZE })
            for (const item of page.items) if (item.platformProductSku === null) unknownSkuOfferIds.add(item.offerId)
            let sourceItems
            try {
              sourceItems = page.items.length
                ? await this.ozon.productInfoList(credential, page.items.map((item) => item.productId))
                : []
            } catch (error) {
              // 商品清单是主同步边界；详情失败只影响详情指标，继续读取其余分页。
              this.accumulateProductPage(productObservations, visibility, page.items, [])
              for (const item of page.items) volumeWeightFailures.set(item.offerId, safeMetricError(error))
              await this.recordProductPage(runId, organizationId, page)
              if (!page.nextCursor) break
              if (page.nextCursor === cursor) throw new AppError('ozon_products_pagination_invalid', 503)
              cursor = page.nextCursor
              continue
            }
            for (const source of sourceItems) {
              if (source.volumeWeightKg !== null) currentVolumeWeightProductIds.add(source.productId)
            }
            this.accumulateProductPage(productObservations, visibility, page.items, sourceItems)
            await this.recordProductPage(runId, organizationId, page)
            if (!page.nextCursor) break
            if (page.nextCursor === cursor) throw new AppError('ozon_products_pagination_invalid', 503)
            cursor = page.nextCursor
          }
          // 该列目前受数据库约束，只能记录 IN_SALE/ARCHIVED；ALL 是最后一个 pass，字段保留 ARCHIVED 作为兼容进度标记。
          if (visibility === 'IN_SALE') {
            await this.database.query(
              `update sellyond.channel_sync_runs
               set visibility_filter = 'ARCHIVED', next_cursor = '', updated_at = now()
               where organization_id = $1 and id = $2 and status = 'running'`,
              [organizationId, runId],
            )
          }
        }
        await this.persistObservedProducts(organizationId, accountId, userId, productObservations)
        observedProductsPersisted = true
        const failedVolumeWeightOffers = [...volumeWeightFailures]
          .filter(([offerId]) => ![...productObservations.values()].some((observation) =>
            observation.item.offerId === offerId && observation.sources.some((source) => source.volumeWeightKg !== null)))
        for (const [offerId, safeError] of failedVolumeWeightOffers) {
          await this.markVolumeWeightFailure(organizationId, accountId, [offerId], safeError)
        }
        // 基础商品分页完成后再运行指标来源；任何单一指标失败都不会中断 Listing 与 SKU 映射同步。
        const metricIncomplete = await this.refreshMetricSources(credential, organizationId, accountId, runId, currentVolumeWeightProductIds, unknownSkuOfferIds)
        if (metricIncomplete) {
          status = 'partial'
          errorCategory = 'ozon_metrics_partial'
        }
      })
    } catch (error) {
      const recorded = await this.database.query<{ page_count: number }>(
        `select page_count from sellyond.channel_sync_runs where organization_id = $1 and id = $2 and status = 'running'`,
        [organizationId, runId],
      )
      if (!recorded.rows[0]) return
      if (!observedProductsPersisted && productObservations.size > 0) {
        await this.persistObservedProducts(organizationId, accountId, userId, productObservations)
        observedProductsPersisted = true
      }
      status = recorded.rows[0].page_count > 0 ? 'partial' : 'failed'
      errorCategory = error instanceof AppError ? error.code : 'ozon_products_unavailable'
    }
    await this.database.transaction(async (client) => {
      await client.query(
        `update sellyond.channel_sync_runs
         set status = $3, error_category = $4, completed_at = now(), updated_at = now()
         where organization_id = $1 and id = $2 and status = 'running'`,
        [organizationId, runId, status, errorCategory],
      )
      await this.audit(client, organizationId, userId, 'ozon.products_sync_finished', runId, {
        channelAccountId: accountId,
        status,
        errorCategory,
      })
    })
  }

  async getRun(userId: string, organizationId: string, runId: string) {
    await this.capabilities.requireOrganizationMember(userId, organizationId)
    // 客户端轮询也负责回收 API 进程重启后超过心跳窗口的 run，避免页面永久显示运行中。
    await this.database.transaction(async (client) => {
      await this.recoverInterruptedRuns(client, organizationId, userId, undefined, runId)
    })
    const result = await this.database.query(
      `select id, status, page_count, item_count, started_at, completed_at, error_category
       from sellyond.channel_sync_runs
       where organization_id = $1 and id = $2`,
      [organizationId, runId],
    )
    const row = result.rows[0]
    if (!row) throw new AppError('not_found', 404)
    return { id: row.id, status: row.status, pageCount: row.page_count, itemCount: row.item_count, startedAt: row.started_at, completedAt: row.completed_at, errorCategory: row.error_category }
  }

  /** 按用户请求即时读取 Ozon 原始商品详情；响应不落库，只返回当前组织所属 Listing。 */
  async sourceProduct(userId: string, organizationId: string, accountId: string, listingId: string) {
    await this.requireStoreMember(userId, organizationId, accountId)
    const listing = await this.database.query<{ product_id: string | null }>(
      `select external_product_id as product_id from sellyond.channel_listings
       where organization_id = $1 and channel_account_id = $2 and id = $3`,
      [organizationId, accountId, listingId],
    )
    const productId = listing.rows[0]?.product_id
    if (!productId) throw new AppError('not_found', 404)
    return this.credentials.withAccountCredentials(userId, organizationId, accountId, 'read', async (credential) => {
      if (!credential) throw new AppError('channel_credential_storage_unavailable', 503)
      const item = await this.ozon.productInfo(credential, productId)
      return { sourceApi: '/v3/product/info/list', ...item }
    })
  }

  private accumulateProductPage(
    observations: Map<string, ProductSyncObservation>, visibility: Visibility,
    items: OzonProductListItem[], sourceItems: OzonProductSource[],
  ) {
    const sourceByProductId = new Map(sourceItems.map((source) => [source.productId, source]))
    for (const item of items) {
      const observation = observations.get(item.productId) ?? { item, visibilities: new Set<Visibility>(), sources: [] }
      observation.visibilities.add(visibility)
      observation.item = {
        productId: item.productId,
        offerId: [observation.item.offerId, item.offerId].sort()[0]!,
        platformProductSku: [observation.item.platformProductSku, item.platformProductSku]
          .filter((sku): sku is string => sku !== null).sort()[0] ?? null,
      }
      const source = sourceByProductId.get(item.productId)
      if (source && !observation.sources.some((existing) => JSON.stringify(existing) === JSON.stringify(source))) {
        observation.sources.push(source)
      }
      observations.set(item.productId, observation)
    }
  }

  private async recordProductPage(runId: string, organizationId: string, page: OzonProductListPage) {
    await this.database.query(
      `update sellyond.channel_sync_runs
       set page_count = page_count + 1, item_count = item_count + $3,
           next_cursor = $4, updated_at = now()
       where organization_id = $1 and id = $2 and status = 'running'`,
      [organizationId, runId, page.items.length, page.nextCursor],
    )
  }

  private async persistObservedProducts(
    organizationId: string, accountId: string, actorId: string,
    observations: Map<string, ProductSyncObservation>,
  ) {
    const observedProducts = [...observations.values()].sort((left, right) => left.item.productId.localeCompare(right.item.productId))
    await this.database.transaction(async (client) => {
      for (const observation of observedProducts) {
        const { item, visibilities, sources } = observation
        const source = [...sources].sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))[0]
        const rawStatus = this.mergeObservedRawStatus(sources)
        const normalizedStatus = normalizeOzonProductStatus(rawStatus, [...visibilities])
        const observedVisibility = this.statusObservationVisibility(rawStatus, visibilities)
        const listing = await client.query<{ id: string }>(
          `insert into sellyond.channel_listings
             (organization_id, channel_account_id, external_product_id, external_listing_id,
              title, status, observed_at, last_actor_id, last_actor_type)
           values ($1, $2, $3, $4, $5, 'active', now(), $6, 'user')
           on conflict (organization_id, channel_account_id, external_listing_id, coalesce(external_variant_id, ''))
           do update set external_product_id = excluded.external_product_id,
                         title = coalesce(excluded.title, channel_listings.title),
                         observed_at = excluded.observed_at,
                         last_actor_id = excluded.last_actor_id, last_actor_type = 'user', updated_at = now()
           returning id`,
          [organizationId, accountId, item.productId, item.offerId, source?.name ?? null, actorId],
        )
        const listingId = listing.rows[0]!.id
        const identifiers: Array<['external_product' | 'channel_sku', string]> = [['external_product', item.productId]]
        if (item.platformProductSku !== null) identifiers.push(['channel_sku', item.platformProductSku])
        for (const [identifierType, identifierValue] of identifiers) {
          await client.query(
            `insert into sellyond.channel_listing_identifiers
               (organization_id, channel_account_id, channel_listing_id, identifier_type, identifier_value, is_primary, last_actor_id, last_actor_type)
             values ($1, $2, $3, $4, $5, $6, $7, 'user')
             on conflict (organization_id, channel_account_id, identifier_type, identifier_value)
               where valid_to is null do nothing`,
            [organizationId, accountId, listingId, identifierType, identifierValue, identifierType === 'external_product', actorId],
          )
        }
        await client.query(
          `insert into sellyond.channel_listing_current_details
             (organization_id, channel_account_id, channel_listing_id, observed_visibility, raw_status,
              normalized_status, primary_image_url, image_urls, source_created_at,
              volume_weight_value, volume_weight_unit, source_api_version, observed_at, last_actor_id, last_actor_type,
              metric_source_state)
           values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, 'kg', '/v3/product/info/list', now(), $11, 'user', $12::jsonb)
           on conflict (organization_id, channel_listing_id)
           do update set observed_visibility = excluded.observed_visibility,
                         raw_status = excluded.raw_status,
                         normalized_status = excluded.normalized_status,
                         primary_image_url = coalesce(excluded.primary_image_url, channel_listing_current_details.primary_image_url),
                         image_urls = coalesce(excluded.image_urls, channel_listing_current_details.image_urls),
                         source_created_at = coalesce(excluded.source_created_at, channel_listing_current_details.source_created_at),
                         volume_weight_value = coalesce(excluded.volume_weight_value, channel_listing_current_details.volume_weight_value),
                         volume_weight_unit = case when excluded.volume_weight_value is null then channel_listing_current_details.volume_weight_unit else 'kg' end,
                         metric_source_state = channel_listing_current_details.metric_source_state || excluded.metric_source_state,
                         source_api_version = excluded.source_api_version,
                         observed_at = excluded.observed_at,
                         last_actor_id = excluded.last_actor_id, updated_at = now()`,
          [organizationId, accountId, listingId, observedVisibility,
            sources.length ? JSON.stringify(rawStatus) : null,
            normalizedStatus,
            source?.primaryImageUrl ?? null,
            source?.imageUrls === null || !source ? null : JSON.stringify(source.imageUrls),
            source?.sourceCreatedAt ?? null,
            source?.volumeWeightKg ?? null,
            actorId,
            JSON.stringify(source?.volumeWeightKg === null || !source ? {} : {
              volumeWeight: { status: 'succeeded', checkedAt: new Date().toISOString(), succeededAt: new Date().toISOString(), sourceApi: '/v3/product/info/list' },
            })],
        )
      }
    })
  }

  private mergeObservedRawStatus(sources: OzonProductSource[]) {
    const raw = [...sources].map((source) => source.rawStatus)
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))[0] ?? {}
    const merged = { ...raw }
    for (const key of ['is_archived', 'is_autoarchived', 'has_price', 'has_stock'] as const) {
      const values = sources.map((source) => source.rawStatus[key]).filter((value): value is boolean => typeof value === 'boolean')
      merged[key] = values.includes(true) ? true : values.length ? false : null
    }
    return merged
  }

  private statusObservationVisibility(rawStatus: Record<string, unknown>, visibilities: Set<Visibility>): Visibility {
    if (visibilities.has('ALL')) return 'ALL'
    if (rawStatus.is_archived === true || rawStatus.is_autoarchived === true) return 'ARCHIVED'
    if (visibilities.has('IN_SALE')) return 'IN_SALE'
    return 'ARCHIVED'
  }

  /** 分别收集各指标来源；失败状态只更新来源元数据，不清空上次成功的值。 */
  private async refreshMetricSources(
    credential: { clientId: string; apiKey: string }, organizationId: string, accountId: string,
    runId: string, currentVolumeWeightProductIds: Set<string>, unknownSkuOfferIds: Set<string>,
  ): Promise<boolean> {
    const listings: MetricListing[] = []
    let cursor = ''
    for (let page = 0; page < 101; page += 1) {
      await this.touchRun(organizationId, runId)
      const result = await this.database.query<{
        id: string; product_id: string; offer_id: string; sku: string | null; volume_weight_value: string | null;
        metric_source_state: Record<string, MetricSourceState> | null; warehouse_stock_details: Record<string, unknown> | null
      }>(
        `select listing.id, listing.external_product_id as product_id, listing.external_listing_id as offer_id,
                details.volume_weight_value,
                platform_sku.identifier_value as sku, details.metric_source_state, details.warehouse_stock_details
         from sellyond.channel_listings listing
         join sellyond.channel_listing_current_details details
           on details.organization_id = listing.organization_id and details.channel_listing_id = listing.id
         left join lateral (
           select identifier_value from sellyond.channel_listing_identifiers identifiers
           where identifiers.organization_id = listing.organization_id and identifiers.channel_account_id = listing.channel_account_id
             and identifiers.channel_listing_id = listing.id and identifiers.identifier_type = 'channel_sku' and identifiers.valid_to is null
           limit 1
         ) platform_sku on true
         where listing.organization_id = $1 and listing.channel_account_id = $2 and listing.id::text > $3
         order by listing.id::text limit 500`,
        [organizationId, accountId, cursor],
      )
      if (!result.rows.length) break
      for (const row of result.rows) {
        listings.push({
          id: row.id, productId: row.product_id, offerId: row.offer_id,
          sku: unknownSkuOfferIds.has(row.offer_id) ? null : row.sku,
          volumeWeightValue: row.volume_weight_value === null ? null : String(row.volume_weight_value),
          metricState: row.metric_source_state ?? {}, warehouseDetails: row.warehouse_stock_details ?? {},
        })
      }
      cursor = result.rows[result.rows.length - 1]!.id
      if (listings.length > 50_000) {
        await this.markMetricSourcesPaused(organizationId, listings)
        await this.markLegacyMetricSourcesPaused(organizationId, listings)
        await this.markSourceFailure(organizationId, listings, ['productPrice', 'marketingSellerPrice', 'minPrice', 'rfbsStock', 'volumeWeight'], 'ozon_metric_resync_limit')
        return true
      }
      if (result.rows.length < 500) break
    }
    if (!listings.length) return false

    // 暂停的指标保留历史值，只清理会误导用户的旧来源状态。
    await this.markMetricSourcesPaused(organizationId, listings)
    await this.markLegacyMetricSourcesPaused(organizationId, listings)
    // 各来源自行失败不会中止下一来源，也不会回滚已保存的基础商品页。
    const [pricesIncomplete, rfbsIncomplete] = await Promise.all([
      this.syncProductPrices(credential, organizationId, listings, currentVolumeWeightProductIds, runId),
      this.syncRfbsStock(credential, organizationId, accountId, listings, runId),
    ])
    // 直接汇总本次来源执行结果，不再用应用进程生成的 checkedAt 与数据库 started_at 比较；
    // 否则在 KVM CI 等应用与数据库存在时钟偏差的环境里，本次失败会被误判为已完成。
    return pricesIncomplete || rfbsIncomplete
  }

  private async syncProductPrices(
    credential: { clientId: string; apiKey: string }, organizationId: string, listings: MetricListing[],
    currentVolumeWeightProductIds: Set<string>, runId: string,
  ): Promise<boolean> {
    // 返回本次批次是否存在需要标记 run 为部分完成的指标状态。
    let incomplete = false
    const fields = [
      { apiKey: 'price', source: 'productPrice' },
      { apiKey: 'marketingSellerPrice', source: 'marketingSellerPrice' },
      { apiKey: 'minPrice', source: 'minPrice' },
    ] as const
    for (let offset = 0; offset < listings.length; offset += 100) {
      const batch = listings.slice(offset, offset + 100)
      try {
        await this.touchRun(organizationId, runId)
        const result = await this.ozon.productPrices(credential, batch.map((item) => item.productId), () => this.touchRun(organizationId, runId))
        const values = new Map(result.value.map((item) => [item.productId, item]))
        const checkedAt = new Date().toISOString()
        for (const listing of batch) {
          const item = values.get(listing.productId)
          const previousPrices = recordValue(listing.warehouseDetails.productPrices)
          const nextPrices = { ...previousPrices }
          const statePatch: Record<string, MetricSourceState> = {}
          for (const field of fields) {
            const amount = item?.[field.apiKey] ?? null
            const currencyCode = item?.currencyCode ?? null
            let status: MetricSourceState['status'] = 'partial'
            let errorCategory: string | null = item ? 'ozon_price_field_missing' : 'ozon_price_item_missing'
            if (amount !== null) {
              nextPrices[field.apiKey] = { amount, currencyCode }
              if (!currencyCode) errorCategory = 'ozon_price_currency_missing'
              else if (knownPriceCurrencies.has(currencyCode)) {
                status = 'succeeded'
                errorCategory = null
              } else errorCategory = 'ozon_price_currency_unknown'
            }
            statePatch[field.source] = {
              ...nextMetricSourceState(listing.metricState, field.source, status, errorCategory, checkedAt, result.upstreamStatus),
              sourceApi: metricSourceApis[field.source],
            }
          }

          const needsWeight = !currentVolumeWeightProductIds.has(listing.productId)
          const weight = needsWeight ? item?.volumeWeightKg ?? null : null
          if (needsWeight) {
            statePatch.volumeWeight = {
              ...nextMetricSourceState(
                listing.metricState, 'volumeWeight', weight === null ? 'unknown' : 'succeeded',
                weight === null ? 'ozon_volume_weight_missing' : null, checkedAt, result.upstreamStatus,
              ),
              sourceApi: metricSourceApis.volumeWeight,
            }
          }
          // 价格字段部分覆盖计为不完整；体积重量仅在本次回退后仍为 unknown 时计为不完整。
          if (Object.values(statePatch).some((state) => state.status !== 'succeeded')) incomplete = true
          await this.database.query(
            `update sellyond.channel_listing_current_details
             set warehouse_stock_details = coalesce(warehouse_stock_details, '{}'::jsonb) || $3::jsonb,
                 metric_source_state = coalesce(metric_source_state, '{}'::jsonb) || $4::jsonb,
                 volume_weight_value = case when $5::boolean then $6::numeric else volume_weight_value end,
                 volume_weight_unit = case when $5::boolean then 'kg' else volume_weight_unit end,
                 updated_at = now()
             where organization_id = $1 and channel_listing_id = $2`,
            [organizationId, listing.id, JSON.stringify({ productPrices: nextPrices }), JSON.stringify(statePatch), weight !== null, weight],
          )
        }
      } catch (error) {
        // 整批价格读取失败时所有价格来源均标记为 failed，本次 run 必须为部分完成。
        incomplete = true
        const errorCategory = safeMetricError(error)
        await this.markSourceFailure(organizationId, batch, ['productPrice', 'marketingSellerPrice', 'minPrice'], errorCategory, safeUpstreamStatus(error))
        const missingWeights = batch.filter((listing) => !currentVolumeWeightProductIds.has(listing.productId))
        if (missingWeights.length) {
          await this.markSourceFailure(organizationId, missingWeights, ['volumeWeight'], errorCategory, safeUpstreamStatus(error))
        }
      }
    }
    return incomplete
  }

  private async cachedSellerWarehouses(
    credential: { clientId: string; apiKey: string }, organizationId: string, accountId: string, runId: string,
  ) {
    const key = `${organizationId}:${accountId}`
    const cached = this.warehouseCache.get(key)
    if (cached && cached.expiresAt > Date.now()) return cached.warehouses
    const result = await this.ozon.sellerWarehouses(credential, () => this.touchRun(organizationId, runId))
    this.warehouseCache.set(key, { expiresAt: Date.now() + 60_000, warehouses: result.value })
    return result.value
  }

  private async syncRfbsStock(
    credential: { clientId: string; apiKey: string }, organizationId: string, accountId: string,
    listings: MetricListing[], runId: string,
  ): Promise<boolean> {
    // 返回本次是否存在 failed/partial 的 rFBS 来源状态；unknown 属于“无记录”而非失败。
    let incomplete = false
    const withSku = listings.filter((item): item is MetricListing & { sku: string } => item.sku !== null)
    let warehouses: OzonWarehouse[]
    try {
      warehouses = await this.cachedSellerWarehouses(credential, organizationId, accountId, runId)
    } catch (error) {
      if (withSku.length) incomplete = true
      await this.markSourceFailure(organizationId, withSku, ['rfbsStock'], safeMetricError(error), safeUpstreamStatus(error))
      await this.markRfbsStockUnknown(organizationId, listings.filter((item) => item.sku === null), 'ozon_rfbs_sku_missing')
      return incomplete
    }

    const warehouseById = new Map<string, OzonWarehouse>()
    try {
      for (const warehouse of warehouses) {
        const previous = warehouseById.get(warehouse.warehouseId)
        if (previous && (previous.isRfbs !== warehouse.isRfbs || previous.active !== warehouse.active)) {
          throw new AppError('channel_ozon_warehouse_duplicate_conflict', 503)
        }
        warehouseById.set(warehouse.warehouseId, warehouse)
      }
    } catch (error) {
      if (withSku.length) incomplete = true
      await this.markSourceFailure(organizationId, withSku, ['rfbsStock'], safeMetricError(error))
      await this.markRfbsStockUnknown(organizationId, listings.filter((item) => item.sku === null), 'ozon_rfbs_sku_missing')
      return incomplete
    }

    const activeRfbsIds = new Set([...warehouseById.values()].filter((warehouse) => warehouse.isRfbs && warehouse.active).map((warehouse) => warehouse.warehouseId))
    if (activeRfbsIds.size === 0) {
      // 没有有效 rFBS 仓库时只记录 unknown，不视为本次来源请求失败。
      await this.markRfbsStockUnknown(organizationId, listings, 'ozon_rfbs_warehouse_missing')
      return false
    }

    const stocksBySku = new Map<string, Array<{ warehouseId: string; warehouseName: string | null; present: string; reserved: string; freeStock: string }>>()
    const stockErrors = new Map<string, { error: string; upstreamStatus: number | null }>()
    for (let offset = 0; offset < withSku.length; offset += 1000) {
      const batch = withSku.slice(offset, offset + 1000)
      try {
        const result = await this.ozon.fbsWarehouseStocks(credential, batch.map((item) => item.sku), () => this.touchRun(organizationId, runId))
        for (const stock of result.value) {
          const values = stocksBySku.get(stock.sku) ?? []
          values.push({ warehouseId: stock.warehouseId, warehouseName: stock.warehouseName, present: stock.present, reserved: stock.reserved, freeStock: stock.freeStock })
          stocksBySku.set(stock.sku, values)
        }
      } catch (error) {
        for (const listing of batch) stockErrors.set(listing.sku, { error: safeMetricError(error), upstreamStatus: safeUpstreamStatus(error) })
      }
    }

    const checkedAt = new Date().toISOString()
    for (const listing of listings) {
      if (!listing.sku) {
        await this.markRfbsStockUnknown(organizationId, [listing], 'ozon_rfbs_sku_missing', checkedAt)
        continue
      }
      const failed = stockErrors.get(listing.sku)
      if (failed) {
        incomplete = true
        await this.markSourceFailure(organizationId, [listing], ['rfbsStock'], failed.error, failed.upstreamStatus)
        continue
      }

      const rows = stocksBySku.get(listing.sku) ?? []
      const byWarehouse = new Map<string, typeof rows[number]>()
      let unclassified = false
      let conflict = false
      for (const row of rows) {
        const warehouse = warehouseById.get(row.warehouseId)
        if (!warehouse) { unclassified = true; continue }
        if (!warehouse.isRfbs || !warehouse.active) continue
        const previous = byWarehouse.get(row.warehouseId)
        if (!previous) byWarehouse.set(row.warehouseId, row)
        else if (previous.present !== row.present || previous.reserved !== row.reserved || previous.freeStock !== row.freeStock) conflict = true
      }
      if (unclassified || conflict) {
        incomplete = true
        const state = {
          ...nextMetricSourceState(listing.metricState, 'rfbsStock', 'partial', unclassified ? 'ozon_rfbs_warehouse_unclassified' : 'channel_ozon_stock_duplicate_conflict', checkedAt),
          sourceApi: metricSourceApis.rfbsStock,
        }
        await this.database.query(
          `update sellyond.channel_listing_current_details
           set metric_source_state = coalesce(metric_source_state, '{}'::jsonb) || $3::jsonb, updated_at = now()
           where organization_id = $1 and channel_listing_id = $2`,
          [organizationId, listing.id, JSON.stringify({ rfbsStock: state })],
        )
        continue
      }

      const rfbsRows = [...byWarehouse.values()]
      if (rfbsRows.length === 0) {
        await this.markRfbsStockUnknown(organizationId, [listing], 'ozon_rfbs_stock_missing', checkedAt)
        continue
      }
      const total = rfbsRows.reduce((sum, row) => sum + BigInt(row.freeStock), 0n).toString()
      const state = {
        ...nextMetricSourceState(listing.metricState, 'rfbsStock', 'succeeded', null, checkedAt),
        sourceApi: metricSourceApis.rfbsStock,
      }
      await this.database.query(
        `update sellyond.channel_listing_current_details
         set warehouse_stock_details = coalesce(warehouse_stock_details, '{}'::jsonb) || $3::jsonb,
             metric_source_state = coalesce(metric_source_state, '{}'::jsonb) || $4::jsonb,
             updated_at = now()
         where organization_id = $1 and channel_listing_id = $2`,
        [organizationId, listing.id,
          JSON.stringify({ rfbsStock: { scope: 'rfbs', value: total, warehouses: rfbsRows, checkedAt } }),
          JSON.stringify({ rfbsStock: state })],
      )
    }
    return incomplete
  }

  private async markRfbsStockUnknown(organizationId: string, listings: MetricListing[], reason: string, checkedAt = new Date().toISOString()) {
    for (const listing of listings) {
      const state = {
        ...nextMetricSourceState(listing.metricState, 'rfbsStock', 'unknown', reason, checkedAt),
        sourceApi: metricSourceApis.rfbsStock,
      }
      await this.database.query(
        `update sellyond.channel_listing_current_details
         set warehouse_stock_details = coalesce(warehouse_stock_details, '{}'::jsonb) || $3::jsonb,
             metric_source_state = coalesce(metric_source_state, '{}'::jsonb) || $4::jsonb,
             updated_at = now()
         where organization_id = $1 and channel_listing_id = $2`,
        [organizationId, listing.id,
          JSON.stringify({ rfbsStock: { scope: 'rfbs', value: null, warehouses: [], checkedAt } }),
          JSON.stringify({ rfbsStock: state })],
      )
    }
  }

  private async markMetricSourcesPaused(organizationId: string, listings: MetricListing[]) {
    const checkedAt = new Date().toISOString()
    for (const listing of listings) {
      const pausedState = (source: 'contentRating' | 'reviewCount') => ({
        status: 'paused',
        checkedAt,
        succeededAt: listing.metricState[source]?.succeededAt ?? null,
        errorCategory: null,
      })
      await this.database.query(
        `update sellyond.channel_listing_current_details
         set metric_source_state = (metric_source_state - 'contentRating' - 'reviewCount') || $3::jsonb,
             updated_at = now()
         where organization_id = $1 and channel_listing_id = $2`,
        [organizationId, listing.id, JSON.stringify({
          contentRating: pausedState('contentRating'),
          reviewCount: pausedState('reviewCount'),
        })],
      )
    }
  }

  /** 旧网站价与混合履约库存不再代表当前页面口径；保留数值但清除旧告警状态。 */
  private async markLegacyMetricSourcesPaused(organizationId: string, listings: MetricListing[]) {
    const checkedAt = new Date().toISOString()
    for (const listing of listings) {
      const paused = Object.fromEntries(legacyMetricSources.map((source) => [source, {
        status: 'paused',
        checkedAt,
        succeededAt: listing.metricState[source]?.succeededAt ?? null,
        errorCategory: null,
      }]))
      await this.database.query(
        `update sellyond.channel_listing_current_details
         set metric_source_state = coalesce(metric_source_state, '{}'::jsonb) || $3::jsonb,
             updated_at = now()
         where organization_id = $1 and channel_listing_id = $2`,
        [organizationId, listing.id, JSON.stringify(paused)],
      )
    }
  }

  private async markSourceFailure(organizationId: string, listings: MetricListing[], sources: string[], error: string, upstreamStatus: number | null = null) {
    const checkedAt = new Date().toISOString()
    for (const listing of listings) {
      const patch = Object.fromEntries(sources.map((source) => [source, {
        ...nextMetricSourceState(listing.metricState, source, 'failed', error, checkedAt),
        upstreamStatus,
        sourceApi: metricSourceApis[source],
      }]))
      await this.database.query(
        `update sellyond.channel_listing_current_details set metric_source_state = metric_source_state || $3::jsonb, updated_at = now()
         where organization_id = $1 and channel_listing_id = $2`,
        [organizationId, listing.id, JSON.stringify(patch)],
      )
    }
  }

  private async markVolumeWeightFailure(organizationId: string, accountId: string, offerIds: string[], error: string) {
    const checkedAt = new Date().toISOString()
    const rows = await this.database.query<{ id: string; metric_source_state: Record<string, MetricSourceState> | null }>(
      `select details.channel_listing_id as id, details.metric_source_state
       from sellyond.channel_listing_current_details details
       join sellyond.channel_listings listing
         on listing.organization_id = details.organization_id and listing.id = details.channel_listing_id
       where listing.organization_id = $1 and listing.channel_account_id = $2 and listing.external_listing_id = any($3::text[])`,
      [organizationId, accountId, offerIds],
    )
    for (const row of rows.rows) {
      const state = {
        ...nextMetricSourceState(row.metric_source_state ?? {}, 'volumeWeight', 'failed', error, checkedAt),
        sourceApi: metricSourceApis.volumeWeight,
      }
      await this.database.query(
        `update sellyond.channel_listing_current_details set metric_source_state = metric_source_state || $3::jsonb, updated_at = now()
         where organization_id = $1 and channel_listing_id = $2`,
        [organizationId, row.id, JSON.stringify({ volumeWeight: state })],
      )
    }
  }

  private async requireStoreMember(userId: string, organizationId: string, accountId: string) {
    await this.capabilities.requireOrganizationMember(userId, organizationId)
    const result = await this.database.query(
      `select id from sellyond.channel_accounts
       where organization_id = $1 and id = $2 and platform_type = 'ozon'
         and status = 'active'`,
      [organizationId, accountId],
    )
    if (result.rowCount !== 1) throw new AppError('not_found', 404)
  }

  private async requireListing(client: Queryable, organizationId: string, accountId: string, listingId: string, lock: boolean) {
    const result = await client.query(
      `select id from sellyond.channel_listings
       where organization_id = $1 and channel_account_id = $2 and id = $3${lock ? ' for update' : ''}`,
      [organizationId, accountId, listingId],
    )
    return result.rows[0] ?? null
  }

  private async audit(client: Queryable, organizationId: string, actorId: string, action: string, subjectId: string, details: Record<string, unknown>) {
    await client.query(
      `insert into sellyond.organization_audit_events
         (organization_id, actor_user_id, action, subject_type, subject_id, details)
       values ($1, $2, $3, $6, $4, $5)`,
      [organizationId, actorId, action, subjectId, details, action.startsWith('ozon.products_sync_') ? 'channel_sync_run' : 'channel_listing'],
    )
  }

  private async recoverInterruptedRuns(client: Queryable, organizationId: string, actorId: string, accountId?: string, runId?: string) {
    const interrupted = await client.query<{ id: string; channel_account_id: string; page_count: number; last_actor_id: string | null }>(
      `update sellyond.channel_sync_runs
       set status = 'partial', error_category = 'ozon_products_interrupted', completed_at = now(), updated_at = now()
       where organization_id = $1 and status = 'running'
         and updated_at < now() - interval '5 minutes'
         and ($2::uuid is null or channel_account_id = $2)
         and ($3::uuid is null or id = $3)
       returning id, channel_account_id, page_count, last_actor_id`,
      [organizationId, accountId ?? null, runId ?? null],
    )
    for (const run of interrupted.rows) {
      await this.audit(client, organizationId, run.last_actor_id ?? actorId, 'ozon.products_sync_interrupted', run.id, {
        channelAccountId: run.channel_account_id,
        pageCount: run.page_count,
        errorCategory: 'ozon_products_interrupted',
      })
    }
  }

  private async touchRun(organizationId: string, runId: string) {
    const result = await this.database.query(
      `update sellyond.channel_sync_runs set updated_at = now()
       where organization_id = $1 and id = $2 and status = 'running'`,
      [organizationId, runId],
    )
    if (result.rowCount !== 1) throw new AppError('ozon_products_interrupted', 503)
  }
}

function nextMetricSourceState(
  previous: Record<string, MetricSourceState>,
  source: string,
  status: MetricSourceState['status'],
  errorCategory: string | null,
  checkedAt: string,
  upstreamStatus: number | null = null,
): MetricSourceState {
  const prior = previous[source]
  return {
    status,
    checkedAt,
    succeededAt: status === 'succeeded' ? checkedAt : prior?.succeededAt ?? null,
    errorCategory,
    upstreamStatus,
  }
}

function safeMetricError(error: unknown) {
  return error instanceof AppError ? error.code : 'ozon_metric_source_unavailable'
}

/** 只把 HTTP 状态码写入来源诊断，不记录上游正文或链接。 */
function safeUpstreamStatus(error: unknown) {
  return error instanceof AppError ? error.upstreamStatus : null
}
