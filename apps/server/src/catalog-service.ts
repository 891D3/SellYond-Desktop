import { createHash } from 'node:crypto'
import type { Database, Queryable } from './db.js'
import { AppError, publicError } from './errors.js'
import { readMasterDataCodePrefixes } from './business-parameters-service.js'
import type {
  Product,
  ProductBundle,
  Sku,
  Supplier,
  SupplierBundle,
  SupplierOffer,
  SupplierListItem,
  SupplierListQuery,
  SupplierListResult,
  SupplierProfileInput,
} from './types.js'

type ProductRow = Omit<Product, 'last_actor_type'> & { last_actor_type: string }
/** 列表摘要一次读取，所有关联仍限定在商品所属组织，避免前端逐行读取详情。 */
type ProductSummary = { sku_count: number; supplier_count: number; primary_image: string | null; image_count: number; variants: string[]; price_min: string | null; price_max: string | null; last_actor_name: string | null }
type SupplierRow = Omit<Supplier, 'last_actor_type'> & { last_actor_type: string }

// 包装数量的默认值沿用 API 的十进制字符串格式，和显式填写的数量使用同一校验。
const DEFAULT_UNITS_PER_PACKAGE = '1'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringValue(value: unknown, maxLength: number, required = false) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new AppError('catalog_required_field', 400)
    return null
  }
  if (typeof value !== 'string') throw new AppError('catalog_invalid_field', 400)
  const trimmed = value.trim()
  if (required && trimmed.length === 0) throw new AppError('catalog_required_field', 400)
  if (trimmed.length > maxLength) throw new AppError('catalog_field_too_long', 400)
  return trimmed
}

function safeUrl(value: unknown) {
  const candidate = stringValue(value, 2048)
  if (!candidate) return null
  try {
    const url = new URL(candidate)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('invalid url')
    }
    return url.toString()
  } catch {
    throw new AppError('catalog_invalid_url', 400)
  }
}

function positiveDecimal(value: unknown, field: string) {
  const candidate = stringValue(value, 40, true)
  if (!candidate || !/^\d+(\.\d{1,6})?$/.test(candidate) || Number(candidate) <= 0) {
    throw new AppError('catalog_invalid_decimal', 400)
  }
  void field
  return candidate
}

function decimalOrNull(value: unknown) {
  const candidate = stringValue(value, 40)
  if (!candidate) return null
  if (!/^\d+(\.\d{1,6})?$/.test(candidate)) throw new AppError('catalog_invalid_decimal', 400)
  return candidate
}

function integerOrNull(value: unknown) {
  if (value === undefined || value === null || value === '') return null
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(numeric) || numeric < 0) throw new AppError('catalog_invalid_integer', 400)
  return numeric
}

/** 档案税率允许 0–100 的有限小数，并统一为数据库可保存的十进制字符串。 */
function supplierTaxRateOrNull(value: unknown) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' && typeof value !== 'number') throw new AppError('catalog_invalid_field', 400)
  const candidate = String(value).trim()
  if (!/^\d+(\.\d{1,4})?$/.test(candidate)) throw new AppError('catalog_invalid_decimal', 400)
  const numeric = Number(candidate)
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 100) throw new AppError('catalog_invalid_decimal', 400)
  return candidate
}

function supplierLeadTimeOrNull(value: unknown, maximum: number) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' && typeof value !== 'number') throw new AppError('catalog_invalid_integer', 400)
  const candidate = String(value).trim()
  if (!/^\d+$/.test(candidate)) throw new AppError('catalog_invalid_integer', 400)
  const numeric = Number(candidate)
  if (!Number.isSafeInteger(numeric) || numeric < 0 || numeric > maximum) throw new AppError('catalog_invalid_integer', 400)
  return numeric
}

function supplierProfile(input: Record<string, unknown>): SupplierProfileInput {
  const name = stringValue(input.name, 200, true)!
  const sourcePlatform = stringValue(input.sourcePlatform, 120)
  const sourceUrl = safeUrl(input.sourceUrl)
  const invoiceTaxRate = supplierTaxRateOrNull(input.invoiceTaxRate)
  const leadTimeMinDays = supplierLeadTimeOrNull(input.leadTimeMinDays, 2_147_483_647)
  const leadTimeMaxDays = supplierLeadTimeOrNull(input.leadTimeMaxDays, 2_147_483_647)
  if (leadTimeMinDays !== null && leadTimeMaxDays !== null && leadTimeMinDays > leadTimeMaxDays) {
    throw new AppError('catalog_invalid_lead_time_range', 400)
  }
  const status = input.status ?? 'active'
  if (status !== 'active' && status !== 'archived') throw new AppError('catalog_invalid_supplier_status', 400)
  return { name, sourcePlatform, sourceUrl, invoiceTaxRate, leadTimeMinDays, leadTimeMaxDays, status }
}

function supplierNameConflict() {
  return new AppError('catalog_supplier_name_conflict', 409)
}

/** 商品编码作为 SKU 编码前缀；每个商品的 SKU 序号独立从 1 递增。 */
function nextProductSkuSequence(productCode: string, skuCodes: string[]): number {
  const codePrefix = `${productCode}-`
  const maxSequence = skuCodes.reduce((max, code) => {
    if (!code.startsWith(codePrefix)) return max
    const suffix = code.slice(codePrefix.length)
    return /^\d+$/.test(suffix) ? Math.max(max, Number(suffix)) : max
  }, 0)
  return maxSequence + 1
}

function normalizeProduct(row: ProductRow): Product {
  return { ...row, last_actor_type: row.last_actor_type as Product['last_actor_type'] }
}

function normalizeSku(row: Omit<Sku, 'last_actor_type'> & { last_actor_type: string }): Sku {
  return { ...row, last_actor_type: row.last_actor_type as Sku['last_actor_type'] }
}

function normalizeSupplier(row: Omit<Supplier, 'last_actor_type'> & { last_actor_type: string }): Supplier {
  return { ...row, last_actor_type: row.last_actor_type as Supplier['last_actor_type'] }
}

function normalizeOffer(row: Omit<SupplierOffer, 'last_actor_type'> & { last_actor_type: string }): SupplierOffer {
  return { ...row, last_actor_type: row.last_actor_type as SupplierOffer['last_actor_type'] }
}

/**
 * 主数据服务统一承接网页表单和 CSV 导入。
 * 所有入口都在服务端组织作用域内生成内部编码、写审计并检查幂等键。
 */
export class CatalogService {
  constructor(private readonly database: Database) {}

  /**
   * 使用现有商品编码反查本月最大序号；保存时以组织和年月加事务锁保证并发唯一。
   * 序号按“组织 + 服务端年月”连续递增，不包含前缀：换前缀后接续同一期间已用的
   * 最大序号，已分配编码不改写、不回收、不复用。
   */
  private async nextProductCode(queryable: Queryable, organizationId: string, prefix: string, lockForSave: boolean): Promise<string> {
    const periodResult = await queryable.query<{ year_month: string }>(
      `select to_char(now(), 'YYYYMM') as year_month`,
    )
    const yearMonth = periodResult.rows[0]?.year_month
    if (!yearMonth) throw new AppError('catalog_code_failed', 409)

    if (lockForSave) {
      await queryable.query(
        `select pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
        [organizationId, `product-code:${yearMonth}`],
      )
    }

    // 商品编码格式为“前缀(2-8 位大写字母) + YYYYMM + 4 位序号”，尾部 10 位与
    // 前缀长度无关，因此可以跨前缀统计同一组织同一月份的已用最大序号。
    const result = await queryable.query<{ next_sequence: string | number }>(
      `select coalesce(max(right(product_code, 4)::integer), 0) + 1 as next_sequence
       from sellyond.products
       where organization_id = $1
         and product_code ~ '^[A-Z]{2,8}[0-9]{6}[0-9]{4}$'
         and left(right(product_code, 10), 6) = $2`,
      [organizationId, yearMonth],
    )
    const sequence = Number(result.rows[0]?.next_sequence)
    if (!Number.isInteger(sequence) || sequence < 1 || sequence > 9999) {
      throw new AppError('catalog_code_failed', 409)
    }
    return `${prefix}${yearMonth}${String(sequence).padStart(4, '0')}`
  }

  async listProducts(userId: string, organizationId: string, query = ''): Promise<Array<Product & ProductSummary>> {
    await this.requireCatalog(userId, organizationId)
    const result = await this.database.query<ProductRow & ProductSummary>(
      `select product.*,
              count(distinct sku.id)::integer as sku_count,
              count(distinct link.supplier_id)::integer as supplier_count,
              (select count(*)::integer from sellyond.product_media media_count
               where media_count.organization_id = product.organization_id and media_count.product_id = product.id) as image_count,
              (select coalesce(media.source_url,
                 '/api/organizations/' || media.organization_id || '/products/' || media.product_id || '/media/' || media.id) from sellyond.product_media media
               where media.organization_id = product.organization_id and media.product_id = product.id
               order by media.is_primary desc, media.sort_order limit 1) as primary_image,
              array(select summary_sku.variant_attributes::text from sellyond.skus summary_sku
                    where summary_sku.organization_id = product.organization_id and summary_sku.product_id = product.id
                      and summary_sku.status = 'active' order by summary_sku.sku_code limit 3) as variants,
              min(offer.unit_price)::text as price_min, max(offer.unit_price)::text as price_max,
              actor.display_name as last_actor_name
       from sellyond.products product
       left join sellyond.organization_members actor_members
         on actor_members.organization_id = product.organization_id and actor_members.user_id = product.last_actor_id
       left join sellyond.users actor on actor.id = actor_members.user_id
       left join sellyond.skus sku
         on sku.organization_id = product.organization_id and sku.product_id = product.id and sku.status = 'active'
       left join sellyond.supplier_skus link
         on link.organization_id = sku.organization_id and link.sku_id = sku.id and link.status = 'active'
       left join sellyond.supplier_offers offer
         on offer.organization_id = link.organization_id and offer.supplier_sku_id = link.id and offer.status = 'active' and offer.currency = 'CNY'
       where product.organization_id = $1 and product.status = 'active'
         and ($2 = ''
           or product.name ilike '%' || $2 || '%'
           or product.product_code ilike '%' || $2 || '%'
           or coalesce(product.brand, '') ilike '%' || $2 || '%'
           or coalesce(product.category_id, '') ilike '%' || $2 || '%'
           or exists (
             select 1 from sellyond.skus matched_sku
             where matched_sku.organization_id = product.organization_id and matched_sku.product_id = product.id
               and matched_sku.status = 'active' and matched_sku.barcode ilike '%' || $2 || '%'
           )
           or exists (
             select 1 from sellyond.skus matched_sku
             join sellyond.supplier_skus supplier_link
               on supplier_link.organization_id = matched_sku.organization_id and supplier_link.sku_id = matched_sku.id
             join sellyond.supplier_offers offer
               on offer.organization_id = supplier_link.organization_id and offer.supplier_sku_id = supplier_link.id
             where matched_sku.organization_id = product.organization_id and matched_sku.product_id = product.id
               and offer.status = 'active'
               and (coalesce(offer.external_product_id, '') ilike '%' || $2 || '%'
                 or coalesce(supplier_link.supplier_sku_code, '') ilike '%' || $2 || '%')
           ))
       group by product.id, actor.display_name
       order by product.product_code`,
      [organizationId, query.trim().slice(0, 120)],
    )
    return result.rows.map((row) => ({ ...normalizeProduct(row), sku_count: row.sku_count, supplier_count: row.supplier_count, primary_image: row.primary_image, image_count: row.image_count, variants: row.variants, price_min: row.price_min, price_max: row.price_max, last_actor_name: row.last_actor_name }))
  }

  /** 读取商品完整快照；每张关联表都同时以组织 ID 和商品 ID 限定范围。 */
  async getProduct(userId: string, organizationId: string, productId: string) {
    await this.requireCatalog(userId, organizationId)
    const productResult = await this.database.query<ProductRow>(
      `select * from sellyond.products
       where organization_id = $1 and id = $2 and status = 'active'`,
      [organizationId, productId],
    )
    const productRow = productResult.rows[0]
    if (!productRow) throw new AppError('not_found', 404)

    const [skuResult, mediaResult, offerResult] = await Promise.all([
      this.database.query<Omit<Sku, 'last_actor_type'> & { last_actor_type: string } & {
        packaging_code: string | null
        package_length_mm: string | null
        package_width_mm: string | null
        package_height_mm: string | null
        gross_weight_g: string | null
        units_per_package: string | null
        packaging_method: string | null
      }>(
        `select sku.*, packaging.packaging_code, packaging.length_mm as package_length_mm,
                packaging.width_mm as package_width_mm, packaging.height_mm as package_height_mm,
                packaging.gross_weight_g, packaging.units_per_package, packaging.packaging_method
         from sellyond.skus sku
         left join lateral (
           select * from sellyond.sku_packaging_specs spec
           where spec.organization_id = sku.organization_id and spec.sku_id = sku.id
             and spec.valid_to is null
           order by spec.valid_from desc limit 1
         ) packaging on true
         where sku.organization_id = $1 and sku.product_id = $2 and sku.status = 'active'
         order by sku.sku_code`,
        [organizationId, productId],
      ),
      this.database.query<{
        id: string
        source_url: string | null
        object_key: string | null
        alt_text: string | null
        sort_order: number
        is_primary: boolean
      }>(
        `select id, source_url, object_key, alt_text, sort_order, is_primary
         from sellyond.product_media
         where organization_id = $1 and product_id = $2
         order by sort_order, id`,
        [organizationId, productId],
      ),
      this.database.query<{
        supplier_sku_id: string
        sku_id: string
        sku_code: string
        variant_attributes: Record<string, unknown>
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
        packaging_charge: string | null
      }>(
        `select link.id as supplier_sku_id, sku.id as sku_id, sku.sku_code,
                sku.variant_attributes, supplier.id as supplier_id,
                supplier.supplier_code, supplier.name as supplier_name,
                link.supplier_sku_code, offer.offer_version, offer.product_url,
                offer.unit_price, offer.currency, offer.price_tax_mode,
                offer.tax_rate_percent, offer.moq, offer.lead_time_min_days,
                offer.lead_time_max_days, offer.logistics_charge, offer.packaging_charge
         from sellyond.supplier_offers offer
         join sellyond.supplier_skus link
           on link.organization_id = offer.organization_id and link.id = offer.supplier_sku_id
         join sellyond.suppliers supplier
           on supplier.organization_id = link.organization_id and supplier.id = link.supplier_id
         join sellyond.skus sku
           on sku.organization_id = link.organization_id and sku.id = link.sku_id
         where offer.organization_id = $1 and sku.product_id = $2
           and offer.status = 'active' and link.status = 'active'
         order by supplier.name, offer.created_at desc`,
        [organizationId, productId],
      ),
    ])

    return {
      product: normalizeProduct(productRow),
      skus: skuResult.rows.map(({ packaging_code, package_length_mm, package_width_mm, package_height_mm, gross_weight_g, units_per_package, packaging_method, ...sku }) => ({
        ...normalizeSku(sku),
        packaging: packaging_code ? {
          packagingCode: packaging_code,
          lengthMm: package_length_mm,
          widthMm: package_width_mm,
          heightMm: package_height_mm,
          grossWeightG: gross_weight_g,
          unitsPerPackage: units_per_package,
          packagingMethod: packaging_method,
        } : null,
      })),
      // 对象键仅留在服务端，用于后续下载、替换和清理；API 只返回媒体 ID 与业务元数据。
      media: mediaResult.rows.map((media) => ({ ...media, object_key: null })),
      offers: offerResult.rows,
    }
  }

  /** 上传前先验证组织写权限和商品存在，避免未授权请求触发 OSS 写操作。 */
  async authorizeProductMediaWrite(userId: string, organizationId: string, productId: string) {
    await this.requireCatalog(userId, organizationId, true)
    const product = await this.database.query<{ id: string }>(
      `select id from sellyond.products where organization_id = $1 and id = $2 and status = 'active'`,
      [organizationId, productId],
    )
    if (!product.rows[0]) throw new AppError('not_found', 404)
  }

  /** 保存一张已经上传到 OSS 的图片元数据；商品归属和媒体数量都在事务中重新校验。 */
  async addProductMedia(userId: string, organizationId: string, productId: string, media: {
    id: string
    objectKey: string
    contentType: string
    altText: string
    sortOrder: number
  }) {
    await this.requireCatalog(userId, organizationId, true)
    return this.database.transaction(async (client) => {
      const product = await client.query<{ id: string }>(
        `select id from sellyond.products where organization_id = $1 and id = $2 and status = 'active' for update`,
        [organizationId, productId],
      )
      if (!product.rows[0]) throw new AppError('not_found', 404)
      const count = await client.query<{ count: number }>(
        `select count(*)::integer as count from sellyond.product_media where organization_id = $1 and product_id = $2`,
        [organizationId, productId],
      )
      const currentSlot = await client.query<{ id: string; object_key: string | null }>(
        `select id, object_key from sellyond.product_media
         where organization_id = $1 and product_id = $2 and sort_order = $3 for update`,
        [organizationId, productId, media.sortOrder],
      )
      if ((count.rows[0]?.count ?? 0) >= 7 && currentSlot.rowCount === 0) throw new AppError('catalog_media_limit', 400)
      await client.query(
        `delete from sellyond.product_media where organization_id = $1 and product_id = $2 and sort_order = $3`,
        [organizationId, productId, media.sortOrder],
      )
      await client.query(
        `insert into sellyond.product_media
         (id, organization_id, product_id, object_key, media_type, alt_text, sort_order, is_primary, last_actor_id, last_actor_type)
         values ($1, $2, $3, $4, $5, $6, $7, false, $8, 'user')`,
        [media.id, organizationId, productId, media.objectKey, media.contentType, media.altText, media.sortOrder, userId],
      )
      await this.audit(client, organizationId, userId, 'catalog.product_media_added', 'product_media', media.id, { productId })
      return {
        id: media.id,
        sort_order: media.sortOrder,
        removedObjectKeys: currentSlot.rows.flatMap((item) => item.object_key ? [item.object_key] : []),
      }
    })
  }

  /** 仅返回租户内商品图片的元数据，不向客户端泄漏 OSS 对象键；允许商品查看或采购查看成员访问。 */
  async getProductMedia(userId: string, organizationId: string, productId: string, mediaId: string) {
    await this.requireAnyCapability(userId, organizationId, ['catalog.view', 'purchase.view'])
    const result = await this.database.query<{ object_key: string | null; source_url: string | null; media_type: string }>(
      `select media.object_key, media.source_url, media.media_type from sellyond.product_media media
       join sellyond.products product on product.organization_id = media.organization_id and product.id = media.product_id
       where media.organization_id = $1 and media.product_id = $2 and media.id = $3 and product.status = 'active'`,
      [organizationId, productId, mediaId],
    )
    const media = result.rows[0]
    if (!media) throw new AppError('not_found', 404)
    return media
  }

  /** 将用户当前图片顺序写回主图与排序字段，移除的 OSS 对象键交给基础设施层清理。 */
  async arrangeProductMedia(userId: string, organizationId: string, productId: string, mediaIds: string[], canDeleteObjects: boolean) {
    await this.requireCatalog(userId, organizationId, true)
    if (mediaIds.length > 7 || new Set(mediaIds).size !== mediaIds.length) throw new AppError('catalog_invalid_media', 400)
    return this.database.transaction(async (client) => {
      const product = await client.query<{ id: string }>(
        `select id from sellyond.products where organization_id = $1 and id = $2 and status = 'active' for update`,
        [organizationId, productId],
      )
      if (!product.rows[0]) throw new AppError('not_found', 404)
      const existing = await client.query<{ id: string; object_key: string | null }>(
        `select id, object_key from sellyond.product_media where organization_id = $1 and product_id = $2 for update`,
        [organizationId, productId],
      )
      const existingIds = new Set(existing.rows.map((media) => media.id))
      if (mediaIds.some((id) => !existingIds.has(id))) throw new AppError('catalog_invalid_media', 400)
      const retained = new Set(mediaIds)
      const removedObjectKeys = existing.rows.filter((media) => !retained.has(media.id) && media.object_key).map((media) => media.object_key!)
      if (removedObjectKeys.length && !canDeleteObjects) throw new AppError('object_storage_not_configured', 503)
      await client.query(
        `delete from sellyond.product_media where organization_id = $1 and product_id = $2 and not (id = any($3::uuid[]))`,
        [organizationId, productId, mediaIds],
      )
      await client.query(
        `update sellyond.product_media set is_primary = false, updated_at = now(), last_actor_id = $3
         where organization_id = $1 and product_id = $2`,
        [organizationId, productId, userId],
      )
      for (const [sortOrder, mediaId] of mediaIds.entries()) {
        await client.query(
          `update sellyond.product_media set sort_order = $4, is_primary = $5, updated_at = now(), last_actor_id = $6
           where organization_id = $1 and product_id = $2 and id = $3`,
          [organizationId, productId, mediaId, sortOrder, sortOrder === 0, userId],
        )
      }
      await this.audit(client, organizationId, userId, 'catalog.product_media_arranged', 'product', productId, { mediaCount: mediaIds.length })
      return { removedObjectKeys }
    })
  }

  /**
   * 更新商品及其 SKU、包装和报价；未出现的字段保留数据库现值。
   * 全部业务校验仍按当前记录与提交的字段执行；只有确实变化的历史关联才归档或追加版本。
   */
  async updateProduct(userId: string, organizationId: string, productId: string, input: Record<string, unknown>) {
    await this.requireCatalog(userId, organizationId, true)
    const hasName = Object.prototype.hasOwnProperty.call(input, 'name')
    const hasSkus = Object.prototype.hasOwnProperty.call(input, 'skus')
    const hasOffers = Object.prototype.hasOwnProperty.call(input, 'supplierOffers')
    const name = hasName ? stringValue(input.name, 200, true)! : null
    const skusInput = input.skus
    const offersInput = input.supplierOffers ?? []
    const mediaInput = input.media
    if (hasSkus && (!Array.isArray(skusInput) || skusInput.length === 0 || skusInput.length > 50)) throw new AppError('catalog_invalid_skus', 400)
    if (!Array.isArray(offersInput) || offersInput.length > 50) throw new AppError('catalog_invalid_offers', 400)
    if (mediaInput !== undefined && (!Array.isArray(mediaInput) || mediaInput.length > 7)) throw new AppError('catalog_invalid_media', 400)

    await this.database.transaction(async (client) => {
      const lockedProduct = await client.query<{
        id: string; product_code: string; name: string; brand: string | null; category_id: string | null;
        description: string | null; length_mm: string | null; width_mm: string | null;
        height_mm: string | null; net_weight_g: string | null; spec_source: string | null;
      }>(
        `select id, product_code, name, brand, category_id, description, length_mm, width_mm,
                height_mm, net_weight_g, spec_source from sellyond.products
         where organization_id = $1 and id = $2 and status = 'active'
         for update`,
        [organizationId, productId],
      )
      const currentProduct = lockedProduct.rows[0]
      if (!currentProduct) throw new AppError('not_found', 404)
      const productCode = lockedProduct.rows[0].product_code
      let didPersistChanges = false

      // 先校验所有出现的字段，再逐字段比较快照；无变化时不写 products，也不更新操作人和时间戳。
      const nextProduct = {
        name: hasName ? name! : currentProduct.name,
        brand: Object.prototype.hasOwnProperty.call(input, 'brand') ? stringValue(input.brand, 120) : currentProduct.brand,
        categoryId: Object.prototype.hasOwnProperty.call(input, 'categoryId') ? stringValue(input.categoryId, 120) : currentProduct.category_id,
        description: Object.prototype.hasOwnProperty.call(input, 'description') ? stringValue(input.description, 2000) : currentProduct.description,
        lengthMm: Object.prototype.hasOwnProperty.call(input, 'lengthMm') ? decimalOrNull(input.lengthMm) : currentProduct.length_mm,
        widthMm: Object.prototype.hasOwnProperty.call(input, 'widthMm') ? decimalOrNull(input.widthMm) : currentProduct.width_mm,
        heightMm: Object.prototype.hasOwnProperty.call(input, 'heightMm') ? decimalOrNull(input.heightMm) : currentProduct.height_mm,
        netWeightG: Object.prototype.hasOwnProperty.call(input, 'netWeightG') ? decimalOrNull(input.netWeightG) : currentProduct.net_weight_g,
        specSource: Object.prototype.hasOwnProperty.call(input, 'specSource') ? stringValue(input.specSource, 120) : currentProduct.spec_source,
      }
      const productChanged = nextProduct.name !== currentProduct.name || nextProduct.brand !== currentProduct.brand
        || nextProduct.categoryId !== currentProduct.category_id || nextProduct.description !== currentProduct.description
        || nextProduct.lengthMm !== currentProduct.length_mm || nextProduct.widthMm !== currentProduct.width_mm
        || nextProduct.heightMm !== currentProduct.height_mm || nextProduct.netWeightG !== currentProduct.net_weight_g
        || nextProduct.specSource !== currentProduct.spec_source
      if (productChanged) {
        await client.query(
          `update sellyond.products set
             name = $3, name_zh = $3, brand = $4, category_id = $5, description = $6,
             length_mm = $7, width_mm = $8, height_mm = $9, net_weight_g = $10,
             spec_source = $11, last_actor_id = $12, last_actor_type = 'user', updated_at = now()
           where organization_id = $1 and id = $2`,
          [organizationId, productId, nextProduct.name, nextProduct.brand, nextProduct.categoryId, nextProduct.description,
            nextProduct.lengthMm, nextProduct.widthMm, nextProduct.heightMm, nextProduct.netWeightG, nextProduct.specSource, userId],
        )
        didPersistChanges = true
      }

      const existingResult = await client.query<{ id: string; sku_code: string; status: string }>(
        `select id, sku_code, status from sellyond.skus
         where organization_id = $1 and product_id = $2 for update`,
        [organizationId, productId],
      )
      const currentSkuDetails = await client.query<{
        id: string; variant_attributes: Record<string, unknown>; barcode: string | null; unit_code: string;
      }>(
        `select id, variant_attributes, barcode, unit_code from sellyond.skus
         where organization_id = $1 and product_id = $2 and status = 'active'`,
        [organizationId, productId],
      )
      const currentSkuDetailMap = new Map(currentSkuDetails.rows.map((row) => [row.id, row]))
      const activeSkus = existingResult.rows.filter((row) => row.status === 'active')
      const existingSkus = new Map(activeSkus.map((row) => [row.id, row]))
      let nextSkuSequence = nextProductSkuSequence(productCode, existingResult.rows.map((row) => row.sku_code))
      const retainedSkuIds = new Set<string>()
      const skuIds: string[] = []
      // 未提供 skus 时沿用现有活跃 SKU，不触发包装历史版本写入。
      type SkuInput = { id?: unknown; variantAttributes?: unknown; barcode?: unknown; unitCode?: unknown; packaging?: unknown }
      const effectiveSkusInput: SkuInput[] = hasSkus ? (skusInput as SkuInput[]) : activeSkus.map((row) => {
        const detail = currentSkuDetailMap.get(row.id)
        return detail ? { id: row.id, variantAttributes: detail.variant_attributes, barcode: detail.barcode, unitCode: detail.unit_code } : { id: row.id }
      })
      for (const rawSku of effectiveSkusInput) {
        if (!isPlainObject(rawSku)) throw new AppError('catalog_invalid_skus', 400)
        const attributes = rawSku.variantAttributes ?? {}
        if (!isPlainObject(attributes) || JSON.stringify(attributes).length > 4000) throw new AppError('catalog_invalid_attributes', 400)
        const requestedId = stringValue(rawSku.id, 40)
        let skuId = requestedId && existingSkus.has(requestedId) ? requestedId : null
        let skuCode = skuId ? existingSkus.get(skuId)!.sku_code : ''
        if (requestedId && !skuId) throw new AppError('catalog_invalid_skus', 400)
        if (skuId) {
          const barcode = stringValue(rawSku.barcode, 100)
          const unitCode = stringValue(rawSku.unitCode, 40) ?? 'pcs'
          const previous = currentSkuDetailMap.get(skuId)
          retainedSkuIds.add(skuId)
          const skuChanged = !previous || JSON.stringify(previous.variant_attributes ?? {}) !== JSON.stringify(attributes)
            || previous.barcode !== barcode || previous.unit_code !== unitCode
          if (skuChanged) {
            await client.query(
              `update sellyond.skus set variant_attributes = $3::jsonb, barcode = $4,
                 unit_code = $5, last_actor_id = $6, updated_at = now()
               where organization_id = $1 and product_id = $2 and id = $7`,
              [organizationId, productId, JSON.stringify(attributes), barcode, unitCode, userId, skuId],
            )
            didPersistChanges = true
          }
        } else {
          skuCode = `${productCode}-${nextSkuSequence}`
          nextSkuSequence += 1
          const inserted = await client.query<{ id: string }>(
            `insert into sellyond.skus (organization_id, product_id, sku_code, variant_attributes, barcode, unit_code, last_actor_id, last_actor_type)
             values ($1, $2, $3, $4::jsonb, $5, $6, $7, 'user') returning id`,
            [organizationId, productId, skuCode, JSON.stringify(attributes), stringValue(rawSku.barcode, 100), stringValue(rawSku.unitCode, 40) ?? 'pcs', userId],
          )
          skuId = inserted.rows[0]?.id ?? null
          if (!skuId) throw new AppError('catalog_update_failed', 400)
          retainedSkuIds.add(skuId)
          didPersistChanges = true
        }
        skuIds.push(skuId!)
        const packaging = rawSku.packaging
        if (packaging !== undefined && packaging !== null) {
          if (!isPlainObject(packaging)) throw new AppError('catalog_invalid_packaging', 400)
          const packagingCode = stringValue(packaging.packagingCode, 100) ?? skuCode
          const lengthMm = decimalOrNull(packaging.lengthMm)
          const widthMm = decimalOrNull(packaging.widthMm)
          const heightMm = decimalOrNull(packaging.heightMm)
          const grossWeightG = decimalOrNull(packaging.grossWeightG)
          const unitsPerPackage = positiveDecimal(packaging.unitsPerPackage ?? DEFAULT_UNITS_PER_PACKAGE, 'unitsPerPackage')
          const packagingMethod = stringValue(packaging.packagingMethod, 100)
          const currentPackaging = await client.query<{
            packaging_code: string; length_mm: string | null; width_mm: string | null; height_mm: string | null;
            gross_weight_g: string | null; units_per_package: string | null; packaging_method: string | null;
          }>(
            `select packaging_code, length_mm, width_mm, height_mm, gross_weight_g, units_per_package, packaging_method
             from sellyond.sku_packaging_specs
             where organization_id = $1 and sku_id = $2 and valid_to is null order by valid_from desc limit 1`,
            [organizationId, skuId],
          )
          const previousPackaging = currentPackaging.rows[0]
          const packagingChanged = !previousPackaging || previousPackaging.packaging_code !== packagingCode
            || previousPackaging.length_mm !== lengthMm || previousPackaging.width_mm !== widthMm
            || previousPackaging.height_mm !== heightMm || previousPackaging.gross_weight_g !== grossWeightG
            || previousPackaging.units_per_package !== unitsPerPackage || previousPackaging.packaging_method !== packagingMethod
          if (packagingChanged) {
            await client.query(
              `update sellyond.sku_packaging_specs set valid_to = now(), updated_at = now(), last_actor_id = $3
               where organization_id = $1 and sku_id = $2 and valid_to is null`,
              [organizationId, skuId, userId],
            )
            await client.query(
              `insert into sellyond.sku_packaging_specs
               (organization_id, sku_id, packaging_code, length_mm, width_mm, height_mm, gross_weight_g,
                units_per_package, packaging_method, source_type, last_actor_id, last_actor_type)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'manual', $10, 'user')`,
              [organizationId, skuId, packagingCode, lengthMm, widthMm, heightMm, grossWeightG,
                unitsPerPackage, packagingMethod, userId],
            )
            didPersistChanges = true
          }
        }
      }

      const removedSkuIds = activeSkus.filter((row) => !retainedSkuIds.has(row.id)).map((row) => row.id)
      if (removedSkuIds.length) {
        await client.query(
          `update sellyond.supplier_offers set status = 'archived', updated_at = now(), last_actor_id = $3
           where organization_id = $1 and supplier_sku_id in
             (select id from sellyond.supplier_skus where organization_id = $1 and sku_id = any($2::uuid[]))`,
          [organizationId, removedSkuIds, userId],
        )
        await client.query(
          `update sellyond.supplier_skus set status = 'archived', updated_at = now(), last_actor_id = $3
           where organization_id = $1 and sku_id = any($2::uuid[])`,
          [organizationId, removedSkuIds, userId],
        )
        await client.query(
          `update sellyond.skus set status = 'archived', archived_at = now(), updated_at = now(), last_actor_id = $3
           where organization_id = $1 and product_id = $4 and id = any($2::uuid[])`,
          [organizationId, removedSkuIds, userId, productId],
        )
        didPersistChanges = true
      }

      // 报价修改只为实际变化的供应商 SKU 追加版本；未提供的报价和一致快照都保持原记录。
      const currentOffers = await client.query<{
        id: string; supplier_sku_id: string; product_url: string | null; unit_price: string; price_tax_mode: string;
        tax_rate_percent: string | null; lead_time_min_days: number | null; logistics_charge_mode: string; logistics_charge: string | null;
      }>(
        `select offer.id, offer.supplier_sku_id, offer.product_url, offer.unit_price, offer.price_tax_mode,
                offer.tax_rate_percent, offer.lead_time_min_days, offer.logistics_charge_mode, offer.logistics_charge
         from sellyond.supplier_offers offer
         join sellyond.supplier_skus link on link.organization_id = offer.organization_id and link.id = offer.supplier_sku_id
         join sellyond.skus sku on sku.organization_id = link.organization_id and sku.id = link.sku_id
         where offer.organization_id = $1 and sku.product_id = $2 and offer.status = 'active'
         order by offer.valid_from desc, offer.id`,
        [organizationId, productId],
      )
      type ParsedOffer = { supplierSkuId: string; productUrl: string | null; unitPrice: string; taxMode: string; taxRate: string | null; deliveryDays: number | null; chargeMode: string; freight: string }
      type OfferInput = { supplierName: unknown; skuIndex: unknown; supplierSkuCode?: unknown; supplierUrl: unknown; unitPrice: unknown; freight: unknown; taxIncluded: unknown; taxRatePercent: unknown; deliveryDays: unknown }
      const effectiveOffers: OfferInput[] = hasOffers
        ? (offersInput as OfferInput[])
        : []
      const parsedOffers: ParsedOffer[] = []
      for (const rawOffer of effectiveOffers) {
        if (!hasOffers || !isPlainObject(rawOffer)) throw new AppError('catalog_invalid_offers', 400)
        const supplierName = stringValue(rawOffer.supplierName, 200, true)!
        const skuIndex = integerOrNull(rawOffer.skuIndex) ?? 0
        const skuId = skuIds[skuIndex]
        if (!skuId) throw new AppError('catalog_invalid_offers', 400)
        const unitPrice = positiveDecimal(rawOffer.unitPrice, 'unitPrice')
        const freight = decimalOrNull(rawOffer.freight)
        if (freight === null) throw new AppError('catalog_invalid_offers', 400)
        if (typeof rawOffer.taxIncluded !== 'boolean') throw new AppError('catalog_invalid_tax_mode', 400)
        const taxRate = decimalOrNull(rawOffer.taxRatePercent)
        if (!rawOffer.taxIncluded && taxRate === null) throw new AppError('catalog_tax_rate_required', 400)
        const deliveryDays = integerOrNull(rawOffer.deliveryDays)
        if (deliveryDays === null) throw new AppError('catalog_delivery_days_required', 400)
        // 同名供应商的查找和新建串行化，避免两个商品保存事务各自插入一份档案。
        await client.query('select pg_advisory_xact_lock(hashtext($1), hashtext($2))', [organizationId, `supplier:${supplierName.trim().toLocaleLowerCase()}`])
        const supplierResult = await client.query<{ id: string; status: Supplier['status'] }>(
          `select id, status from sellyond.suppliers where organization_id = $1 and lower(btrim(name)) = lower(btrim($2)) order by status = 'active' desc, created_at limit 1`,
          [organizationId, supplierName],
        )
        let supplierId = supplierResult.rows[0]?.id
        if (!supplierId) {
          const prefixes = await readMasterDataCodePrefixes(client, organizationId)
          const code = await client.query<{ code: string }>(`select sellyond.next_inventory_code($1, 'supplier', $2, $3) as code`, [organizationId, prefixes.supplier, userId])
          const inserted = await client.query<{ id: string }>(
            `insert into sellyond.suppliers (organization_id, supplier_code, name, last_actor_id, last_actor_type)
             values ($1, $2, $3, $4, 'user') returning id`,
            [organizationId, code.rows[0]?.code, supplierName, userId],
          )
          supplierId = inserted.rows[0]?.id
          if (!supplierId) throw new AppError('catalog_create_failed', 400)
          didPersistChanges = true
        } else if (supplierResult.rows[0]?.status === 'archived') {
          // 已归档供应商恢复后继续承载历史商品关系，同时记录一次恢复审计。
          const restored = await client.query<{ supplier_code: string }>(
            `update sellyond.suppliers set status = 'active', archived_at = null, updated_at = now(), last_actor_id = $2, last_actor_type = 'user'
             where organization_id = $1 and id = $3 and status = 'archived' returning supplier_code`,
            [organizationId, userId, supplierId],
          )
          if (restored.rows[0]) await this.audit(client, organizationId, userId, 'catalog.supplier_restored', 'supplier', supplierId, { supplierCode: restored.rows[0].supplier_code, sourceType: 'manual', createdFromProduct: true })
          if (restored.rows[0]) didPersistChanges = true
        }
        const supplierSkuCode = stringValue(rawOffer.supplierSkuCode, 200)
        const linkResult = await client.query<{ id: string; status: 'active' | 'archived' }>(
          `select id, status from sellyond.supplier_skus
           where organization_id = $1 and supplier_id = $2 and sku_id = $3
             and supplier_sku_code is not distinct from $4
           order by created_at limit 1 for update`,
          [organizationId, supplierId, skuId, supplierSkuCode ?? ''],
        )
        let supplierSkuId = linkResult.rows[0]?.id
        if (!supplierSkuId) {
          const inserted = await client.query<{ id: string }>(
            `insert into sellyond.supplier_skus (organization_id, supplier_id, sku_id, supplier_sku_code, last_actor_id, last_actor_type)
             values ($1, $2, $3, $4, $5, 'user') returning id`,
            [organizationId, supplierId, skuId, supplierSkuCode ?? '', userId],
          )
          supplierSkuId = inserted.rows[0]?.id
          didPersistChanges = true
        } else if (linkResult.rows[0].status === 'archived') {
          await client.query(`update sellyond.supplier_skus set status = 'active', updated_at = now(), last_actor_id = $2 where organization_id = $1 and id = $3`, [organizationId, userId, supplierSkuId])
          didPersistChanges = true
        }
        if (!supplierSkuId) throw new AppError('catalog_create_failed', 400)
        parsedOffers.push({
          supplierSkuId, productUrl: safeUrl(rawOffer.supplierUrl), unitPrice,
          taxMode: rawOffer.taxIncluded ? 'inclusive' : 'exclusive', taxRate,
          deliveryDays, chargeMode: Number(freight) === 0 ? 'free' : 'fixed', freight: freight!,
        })
      }
      if (hasOffers) {
        // 数据库 decimal 会补齐尾零；比较前统一成等价字符串，避免仅保存其他字段时产生假差异。
        const canonicalDecimal = (value: string | null) => {
          if (value === null) return null
          const [integer, fraction = ''] = value.split('.')
          const trimmedFraction = fraction.replace(/0+$/, '')
          return trimmedFraction ? `${integer}.${trimmedFraction}` : integer
        }
        const snapshot = (offer: { productUrl: string | null; unitPrice: string; taxMode: string; taxRate: string | null; deliveryDays: number | null; chargeMode: string; freight: string | null }) => JSON.stringify({
          productUrl: offer.productUrl,
          unitPrice: canonicalDecimal(offer.unitPrice),
          taxMode: offer.taxMode,
          taxRate: canonicalDecimal(offer.taxRate),
          deliveryDays: offer.deliveryDays,
          chargeMode: offer.chargeMode,
          freight: canonicalDecimal(offer.freight),
        })
        const currentBySupplierSku = new Map<string, (typeof currentOffers.rows)[number]>()
        for (const offer of currentOffers.rows) {
          if (!currentBySupplierSku.has(offer.supplier_sku_id)) currentBySupplierSku.set(offer.supplier_sku_id, offer)
        }
        const nextBySupplierSku = new Map<string, ParsedOffer>()
        for (const offer of parsedOffers) {
          if (nextBySupplierSku.has(offer.supplierSkuId)) throw new AppError('catalog_invalid_offers', 400)
          nextBySupplierSku.set(offer.supplierSkuId, offer)
        }

        const retiredSupplierSkuIds = new Set(
          [...currentBySupplierSku.keys()].filter((supplierSkuId) => !nextBySupplierSku.has(supplierSkuId)),
        )
        const changedOffers = parsedOffers.filter((offer) => {
          const current = currentBySupplierSku.get(offer.supplierSkuId)
          const changed = !current || snapshot({
            productUrl: current.product_url, unitPrice: current.unit_price, taxMode: current.price_tax_mode,
            taxRate: current.tax_rate_percent, deliveryDays: current.lead_time_min_days,
            chargeMode: current.logistics_charge_mode, freight: current.logistics_charge,
          }) !== snapshot(offer)
          if (changed) retiredSupplierSkuIds.add(offer.supplierSkuId)
          return changed
        })

        if (retiredSupplierSkuIds.size) {
          await client.query(
            `update sellyond.supplier_offers set status = 'archived', updated_at = now(), last_actor_id = $3
             where organization_id = $1 and supplier_sku_id = any($2::uuid[]) and status = 'active'`,
            [organizationId, [...retiredSupplierSkuIds], userId],
          )
          didPersistChanges = true
        }
        for (const offer of changedOffers) {
          const version = await client.query<{ next_version: number }>(
            `select coalesce(max(offer_version), 0) + 1 as next_version
             from sellyond.supplier_offers where organization_id = $1 and supplier_sku_id = $2`,
            [organizationId, offer.supplierSkuId],
          )
          await client.query(
            `insert into sellyond.supplier_offers
             (organization_id, supplier_sku_id, offer_version, product_url, unit_price, currency, price_tax_mode,
              tax_rate_percent, moq, lead_time_min_days, lead_time_max_days, logistics_charge_mode, logistics_charge,
              logistics_currency, source_type, last_actor_id, last_actor_type)
             values ($1, $2, $3, $4, $5, 'CNY', $6, $7, 1, $8, $8, $9, $10, 'CNY', 'manual', $11, 'user')`,
            [organizationId, offer.supplierSkuId, version.rows[0]?.next_version ?? 1, offer.productUrl, offer.unitPrice,
              offer.taxMode, offer.taxRate, offer.deliveryDays, offer.chargeMode, offer.freight, userId],
          )
          didPersistChanges = true
        }
      }

      if (mediaInput !== undefined) {
        const nextMedia: Array<{ sourceUrl: string; altText: string | null }> = []
        for (const rawMedia of mediaInput) {
          if (!isPlainObject(rawMedia)) throw new AppError('catalog_invalid_media', 400)
          const sourceUrl = safeUrl(rawMedia.sourceUrl)
          if (!sourceUrl) throw new AppError('catalog_invalid_media', 400)
          nextMedia.push({ sourceUrl, altText: stringValue(rawMedia.altText, 200) })
        }
        const existingMedia = await client.query<{ source_url: string | null; alt_text: string | null }>(
          `select source_url, alt_text from sellyond.product_media
           where organization_id = $1 and product_id = $2 order by sort_order, id for update`,
          [organizationId, productId],
        )
        const mediaChanged = JSON.stringify(existingMedia.rows.map((media) => ({ sourceUrl: media.source_url, altText: media.alt_text })))
          !== JSON.stringify(nextMedia)
        if (mediaChanged) {
          await client.query(`delete from sellyond.product_media where organization_id = $1 and product_id = $2`, [organizationId, productId])
          for (const [index, media] of nextMedia.entries()) {
            await client.query(
              `insert into sellyond.product_media (organization_id, product_id, source_url, alt_text, sort_order, is_primary, last_actor_id, last_actor_type)
               values ($1, $2, $3, $4, $5, $6, $7, 'user')`,
              [organizationId, productId, media.sourceUrl, media.altText, index, index === 0, userId],
            )
          }
          didPersistChanges = true
        }
      }
      if (didPersistChanges) {
        await this.audit(client, organizationId, userId, 'catalog.product_updated', 'product', productId, {
          skuCount: skuIds.length,
          supplierOfferCount: parsedOffers.length,
        })
      }
    })
    return this.getProduct(userId, organizationId, productId)
  }

  async previewProductCode(userId: string, organizationId: string): Promise<string> {
    await this.requireCatalog(userId, organizationId, true)
    const prefixes = await readMasterDataCodePrefixes(this.database, organizationId)
    return this.nextProductCode(this.database, organizationId, prefixes.product, false)
  }

  async listSuppliers(userId: string, organizationId: string, options: Partial<SupplierListQuery> = {}): Promise<SupplierListResult> {
    await this.requireCatalog(userId, organizationId)
    const query = typeof options.query === 'string' ? options.query.trim().slice(0, 120) : ''
    const status = options.status ?? 'all'
    const page = options.page ?? 1
    const requestedPageSize = options.pageSize ?? 20
    if (!Number.isInteger(page) || page < 1 || !Number.isInteger(requestedPageSize) || requestedPageSize < 1 || requestedPageSize > 20) {
      throw new AppError('catalog_invalid_pagination', 400)
    }
    const pageSize = requestedPageSize
    const result = await this.database.query<SupplierRow & {
      linked_products: string[]
      linked_product_count: number
      linked_sku_count: number
      last_actor_name: string | null
      total_count: number
      sku_total: number
    }>(
      `with filtered as (
         select supplier.*
         from sellyond.suppliers supplier
         where supplier.organization_id = $1
          -- 状态必须在分页前过滤：'active' 只返回合作中档案，'all' 才包含已停用档案。
          and ($2 = 'all' or supplier.status = $2)
           and ($3 = ''
             or supplier.supplier_code ilike '%' || $3 || '%'
             or supplier.name ilike '%' || $3 || '%'
             or supplier.source_platform ilike '%' || $3 || '%'
             -- 来源搜索使用 EXISTS 半连接：一个供应商即使有多条来源也只保留一行，
             -- 避免重复行放大分页总数与 SKU 汇总。
             or exists (
               select 1
               from sellyond.supplier_sources source
               where source.organization_id = supplier.organization_id
                 and source.supplier_id = supplier.id
                 and source.platform_code ilike '%' || $3 || '%'
             ))
       ), associations as (
         select filtered.id as supplier_id,
                array(
                  select distinct linked_product.name
                  from sellyond.supplier_skus link
                  join sellyond.skus linked_sku
                    on linked_sku.organization_id = link.organization_id and linked_sku.id = link.sku_id
                  join sellyond.products linked_product
                    on linked_product.organization_id = linked_sku.organization_id
                   and linked_product.id = linked_sku.product_id
                  where link.organization_id = $1 and link.supplier_id = filtered.id
                    and link.status = 'active' and linked_product.status = 'active'
                  order by linked_product.name
                  limit 3
                ) as linked_products,
                (
                  select count(*)::integer
                  from sellyond.supplier_skus link
                  join sellyond.skus linked_sku
                    on linked_sku.organization_id = link.organization_id and linked_sku.id = link.sku_id
                  join sellyond.products linked_product
                    on linked_product.organization_id = linked_sku.organization_id
                   and linked_product.id = linked_sku.product_id
                  where link.organization_id = $1 and link.supplier_id = filtered.id
                    and link.status = 'active' and linked_product.status = 'active'
                ) as linked_sku_count
         from filtered
       ), totals as (
         select count(*)::integer as total_count,
                coalesce(sum(associations.linked_sku_count), 0)::integer as sku_total
         from associations
       )
       select filtered.*, associations.linked_products,
              cardinality(associations.linked_products)::integer as linked_product_count,
              associations.linked_sku_count, actor.display_name as last_actor_name,
              totals.total_count, totals.sku_total
       from filtered
       join associations on associations.supplier_id = filtered.id
       cross join totals
       left join sellyond.organization_members actor_members
         on actor_members.organization_id = filtered.organization_id and actor_members.user_id = filtered.last_actor_id
       left join sellyond.users actor on actor.id = actor_members.user_id
       order by filtered.supplier_code, filtered.id
       limit $4 offset $5`,
      [organizationId, status, query, pageSize, (page - 1) * pageSize],
    )
    const rows = result.rows.map(({ total_count: _totalCount, sku_total: _skuTotal, ...supplier }) => ({
      ...normalizeSupplier(supplier),
      linked_products: supplier.linked_products,
      linked_product_count: supplier.linked_product_count,
      linked_sku_count: supplier.linked_sku_count,
      last_actor_name: supplier.last_actor_name,
    }))
    return {
      suppliers: rows,
      pagination: {
        page,
        pageSize,
        total: result.rows[0]?.total_count ?? 0,
        skuTotal: result.rows[0]?.sku_total ?? 0,
      },
    }
  }

  /**
   * 商品建档的供应商建议是独立查询：只返回合作中档案，且不受供应商列表分页额度限制。
   * 自动完成只需要编码、名称和状态，不返回关联汇总等额外字段。
   */
  async listSupplierSuggestions(userId: string, organizationId: string, query = ''): Promise<Supplier[]> {
    await this.requireCatalog(userId, organizationId)
    const search = query.trim().slice(0, 120)
    const result = await this.database.query<SupplierRow>(
      `select supplier.*
       from sellyond.suppliers supplier
       where supplier.organization_id = $1
         and supplier.status = 'active'
         and ($2 = ''
           or supplier.supplier_code ilike '%' || $2 || '%'
           or supplier.name ilike '%' || $2 || '%')
       order by supplier.supplier_code, supplier.id`,
      [organizationId, search],
    )
    return result.rows.map(normalizeSupplier)
  }

  /** 详情与列表保持相同组织范围，已停用档案仍可读取用于恢复。 */
  async getSupplier(userId: string, organizationId: string, supplierId: string): Promise<SupplierListItem> {
    await this.requireCatalog(userId, organizationId)
    const result = await this.database.query<SupplierRow & { linked_products: string[]; linked_sku_count: number; last_actor_name: string | null }>(
      `select supplier.*,
              array(
                select distinct linked_product.name
                from sellyond.supplier_skus link
                join sellyond.skus linked_sku
                  on linked_sku.organization_id = link.organization_id and linked_sku.id = link.sku_id
                join sellyond.products linked_product
                  on linked_product.organization_id = linked_sku.organization_id
                 and linked_product.id = linked_sku.product_id
                where link.organization_id = $1 and link.supplier_id = supplier.id
                  and link.status = 'active' and linked_product.status = 'active'
                order by linked_product.name
              ) as linked_products,
              (
                select count(*)::integer
                from sellyond.supplier_skus link
                join sellyond.skus linked_sku
                  on linked_sku.organization_id = link.organization_id and linked_sku.id = link.sku_id
                join sellyond.products linked_product
                  on linked_product.organization_id = linked_sku.organization_id
                 and linked_product.id = linked_sku.product_id
                where link.organization_id = $1 and link.supplier_id = supplier.id
                  and link.status = 'active' and linked_product.status = 'active'
              ) as linked_sku_count,
              actor.display_name as last_actor_name
       from sellyond.suppliers supplier
       left join sellyond.organization_members actor_members
         on actor_members.organization_id = supplier.organization_id and actor_members.user_id = supplier.last_actor_id
       left join sellyond.users actor on actor.id = actor_members.user_id
       where supplier.organization_id = $1 and supplier.id = $2`,
      [organizationId, supplierId],
    )
    const supplier = result.rows[0]
    if (!supplier) throw new AppError('not_found', 404)
    return {
      ...normalizeSupplier(supplier),
      linked_products: supplier.linked_products,
      linked_product_count: supplier.linked_products.length,
      linked_sku_count: supplier.linked_sku_count,
      last_actor_name: supplier.last_actor_name,
    }
  }

  async createProduct(
    userId: string,
    organizationId: string,
    input: Record<string, unknown>,
    sourceType: 'manual' | 'csv' = 'manual',
    sourceKey?: string,
  ): Promise<ProductBundle> {
    await this.requireCatalog(userId, organizationId, true)
    const name = stringValue(input.name, 200, true)!
    const sourceKeyValue = sourceKey ?? stringValue(input.sourceKey, 200)
    const skusInput = input.skus
    if (!Array.isArray(skusInput) || skusInput.length === 0 || skusInput.length > 50) {
      throw new AppError('catalog_invalid_skus', 400)
    }
    const supplierOffersInput = input.supplierOffers ?? []
    if (!Array.isArray(supplierOffersInput) || supplierOffersInput.length > 50) {
      throw new AppError('catalog_invalid_offers', 400)
    }
    const mediaInput = input.media ?? []
    if (!Array.isArray(mediaInput) || mediaInput.length > 7) throw new AppError('catalog_invalid_media', 400)

    return this.database.transaction(async (client) => {
      // 同一幂等键的并发请求等待首个事务结束，再读取并返回它创建的记录。
      if (sourceKeyValue) {
        await client.query('select pg_advisory_xact_lock(hashtext($1), hashtext($2))', [organizationId, `product:${sourceKeyValue}`])
      }
      const existing = sourceKeyValue
        ? await client.query<ProductRow>(
          `select * from sellyond.products
           where organization_id = $1 and source_key = $2 limit 1`,
          [organizationId, sourceKeyValue],
        )
        : { rows: [] as ProductRow[] }
      if (existing.rows[0]) {
        const skuResult = await client.query<Omit<Sku, 'last_actor_type'> & { last_actor_type: string }>(
          `select * from sellyond.skus where organization_id = $1 and product_id = $2 order by sku_code`,
          [organizationId, existing.rows[0].id],
        )
        return {
          product: normalizeProduct(existing.rows[0]),
          skus: skuResult.rows.map(normalizeSku),
        }
      }

      const prefixes = await readMasterDataCodePrefixes(client, organizationId)
      const productCode = await this.nextProductCode(client, organizationId, prefixes.product, true)

      const productResult = await client.query<ProductRow>(
        `insert into sellyond.products (
           organization_id, product_code, source_key, name, name_zh, name_ru, brand,
           category_id, description, length_mm, width_mm, height_mm, net_weight_g,
           dimension_unit, weight_unit, spec_source, measured_at, last_actor_id, last_actor_type
         ) values (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
           'mm', 'g', $14, null, $15, $16
         ) returning *`,
        [
          organizationId,
          productCode,
          sourceKeyValue,
          name,
          name,
          null,
          stringValue(input.brand, 120),
          stringValue(input.categoryId, 120),
          stringValue(input.description, 2000),
          decimalOrNull(input.lengthMm),
          decimalOrNull(input.widthMm),
          decimalOrNull(input.heightMm),
          decimalOrNull(input.netWeightG),
          stringValue(input.specSource, 120),
          userId,
          'user',
        ],
      )
      const productRow = productResult.rows[0]
      if (!productRow) throw new AppError('catalog_create_failed', 400)

      // 当前环境未配置对象存储，先持久化经过校验的 HTTPS 图片引用；不把文件内容或临时本地路径写入业务库。
      for (const [index, rawMedia] of mediaInput.entries()) {
        if (!isPlainObject(rawMedia)) throw new AppError('catalog_invalid_media', 400)
        const sourceUrl = safeUrl(rawMedia.sourceUrl)
        if (!sourceUrl) throw new AppError('catalog_invalid_media', 400)
        await client.query(
          `insert into sellyond.product_media
             (organization_id, product_id, source_url, alt_text, sort_order, is_primary, last_actor_id, last_actor_type)
           values ($1, $2, $3, $4, $5, $6, $7, 'user')`,
          [organizationId, productRow.id, sourceUrl, stringValue(rawMedia.altText, 200), index, index === 0, userId],
        )
      }

      const skus: Sku[] = []
      const skuIds: string[] = []
      for (const [skuIndex, rawSku] of skusInput.entries()) {
        if (!isPlainObject(rawSku)) throw new AppError('catalog_invalid_skus', 400)
        const skuCode = `${productCode}-${skuIndex + 1}`

        const attributes = rawSku.variantAttributes ?? {}
        if (!isPlainObject(attributes) || JSON.stringify(attributes).length > 4000) {
          throw new AppError('catalog_invalid_attributes', 400)
        }
        const skuResult = await client.query<Omit<Sku, 'last_actor_type'> & { last_actor_type: string }>(
          `insert into sellyond.skus (
             organization_id, product_id, sku_code, source_key, variant_attributes,
             barcode, unit_code, last_actor_id, last_actor_type
           ) values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)
           returning *`,
          [
            organizationId,
            productRow.id,
            skuCode,
            stringValue(input.sourceKey ? `${input.sourceKey}:${skuCode}` : rawSku.sourceKey, 200),
            JSON.stringify(attributes),
            stringValue(rawSku.barcode, 100),
            stringValue(rawSku.unitCode, 40) ?? 'pcs',
            userId,
            'user',
          ],
        )
        const skuRow = skuResult.rows[0]
        if (!skuRow) throw new AppError('catalog_create_failed', 400)

        const packaging = rawSku.packaging
        if (packaging !== undefined && packaging !== null && packaging !== '') {
          if (!isPlainObject(packaging)) throw new AppError('catalog_invalid_packaging', 400)
          await client.query(
            `insert into sellyond.sku_packaging_specs (
               organization_id, sku_id, packaging_code, length_mm, width_mm, height_mm,
               gross_weight_g, units_per_package, packaging_method, source_type,
               last_actor_id, last_actor_type
             ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [
              organizationId,
              skuRow.id,
              stringValue(packaging.packagingCode, 100) ?? skuCode,
              decimalOrNull(packaging.lengthMm),
              decimalOrNull(packaging.widthMm),
              decimalOrNull(packaging.heightMm),
              decimalOrNull(packaging.grossWeightG),
              positiveDecimal(packaging.unitsPerPackage ?? DEFAULT_UNITS_PER_PACKAGE, 'unitsPerPackage'),
              stringValue(packaging.packagingMethod, 100),
              sourceType,
              userId,
              'user',
            ],
          )
        }
        skus.push(normalizeSku(skuRow))
        skuIds.push(skuRow.id)
      }

      // 商品、SKU、供应商档案和报价在同一组织事务中创建，避免保存失败后留下孤立数据。
      for (const rawOffer of supplierOffersInput) {
        if (!isPlainObject(rawOffer)) throw new AppError('catalog_invalid_offers', 400)
        const supplierName = stringValue(rawOffer.supplierName, 200, true)!
        const skuIndex = integerOrNull(rawOffer.skuIndex) ?? 0
        const skuId = skuIds[skuIndex]
        if (!skuId) throw new AppError('catalog_invalid_offers', 400)
        const unitPrice = positiveDecimal(rawOffer.unitPrice, 'unitPrice')
        const freight = decimalOrNull(rawOffer.freight)
        if (freight === null) throw new AppError('catalog_invalid_offers', 400)
        const taxIncluded = rawOffer.taxIncluded
        if (typeof taxIncluded !== 'boolean') throw new AppError('catalog_invalid_tax_mode', 400)
        const taxRatePercent = decimalOrNull(rawOffer.taxRatePercent)
        if (!taxIncluded && taxRatePercent === null) throw new AppError('catalog_tax_rate_required', 400)
        const deliveryDays = integerOrNull(rawOffer.deliveryDays)
        if (deliveryDays === null) throw new AppError('catalog_delivery_days_required', 400)
        const productUrl = safeUrl(rawOffer.supplierUrl)
        // 以组织和规范化名称加事务锁，确保按名称新建供应商幂等。
        await client.query('select pg_advisory_xact_lock(hashtext($1), hashtext($2))', [organizationId, `supplier:${supplierName.trim().toLocaleLowerCase()}`])
        const supplierCodeResult = await client.query<{ id: string; supplier_code: string; status: Supplier['status'] }>(
          `select id, supplier_code, status from sellyond.suppliers
           where organization_id = $1 and lower(btrim(name)) = lower(btrim($2))
           order by status = 'active' desc, created_at limit 1`,
          [organizationId, supplierName],
        )
        let supplierId = supplierCodeResult.rows[0]?.id
        if (!supplierId) {
          const prefixes = await readMasterDataCodePrefixes(client, organizationId)
          const codeResult = await client.query<{ code: string }>(
            `select sellyond.next_inventory_code($1, 'supplier', $2, $3) as code`,
            [organizationId, prefixes.supplier, userId],
          )
          const supplierCode = codeResult.rows[0]?.code
          if (!supplierCode) throw new AppError('catalog_code_failed', 409)
          const createdSupplier = await client.query<{ id: string }>(
            `insert into sellyond.suppliers
               (organization_id, supplier_code, name, last_actor_id, last_actor_type)
             values ($1, $2, $3, $4, $5) returning id`,
            [organizationId, supplierCode, supplierName, userId, 'user'],
          )
          supplierId = createdSupplier.rows[0]?.id
          if (!supplierId) throw new AppError('catalog_create_failed', 400)
          await this.audit(client, organizationId, userId, 'catalog.supplier_created', 'supplier', supplierId, { supplierCode, sourceType: 'manual', createdFromProduct: true })
        } else if (supplierCodeResult.rows[0]?.status === 'archived') {
          // 恢复已归档档案，避免规范化名称唯一约束阻断商品继续报价。
          const restored = await client.query<{ id: string }>(
            `update sellyond.suppliers set status = 'active', archived_at = null, updated_at = now(), last_actor_id = $2, last_actor_type = 'user'
             where organization_id = $1 and id = $3 and status = 'archived' returning id`,
            [organizationId, userId, supplierId],
          )
          if (restored.rows[0]) await this.audit(client, organizationId, userId, 'catalog.supplier_restored', 'supplier', supplierId, { supplierCode: supplierCodeResult.rows[0].supplier_code, sourceType: 'manual', createdFromProduct: true })
        }
        const supplierSkuCode = stringValue(rawOffer.supplierSkuCode, 200)
        const supplierSkuResult = await client.query<{ id: string }>(
          `insert into sellyond.supplier_skus
             (organization_id, supplier_id, sku_id, supplier_sku_code, last_actor_id, last_actor_type)
           values ($1, $2, $3, $4, $5, $6) returning id`,
          [organizationId, supplierId, skuId, supplierSkuCode ?? '', userId, 'user'],
        )
        const supplierSkuId = supplierSkuResult.rows[0]?.id
        if (!supplierSkuId) throw new AppError('catalog_create_failed', 400)
        await client.query(
          `insert into sellyond.supplier_offers (
             organization_id, supplier_sku_id, offer_version, product_url, unit_price, currency,
             price_tax_mode, tax_rate_percent, moq, lead_time_min_days, lead_time_max_days,
             logistics_charge_mode, logistics_charge, logistics_currency, source_type,
             last_actor_id, last_actor_type
           ) values ($1, $2, 1, $3, $4, 'CNY', $5, $6, 1, $7, $7, $8, $9, 'CNY', $10, $11, $12)`,
          [organizationId, supplierSkuId, productUrl, unitPrice, taxIncluded ? 'inclusive' : 'exclusive', taxRatePercent, deliveryDays, Number(freight) === 0 ? 'free' : 'fixed', freight, sourceType, userId, 'user'],
        )
      }

      await this.audit(client, organizationId, userId, 'catalog.product_created', 'product', productRow.id, {
        productCode,
        skuCount: skus.length,
        supplierOfferCount: supplierOffersInput.length,
        sourceType,
      })
      return { product: normalizeProduct(productRow), skus }
    })
  }

  async createSupplier(
    userId: string,
    organizationId: string,
    input: Record<string, unknown>,
    sourceType: 'manual' | 'csv' = 'manual',
    sourceKey?: string,
  ): Promise<SupplierBundle> {
    await this.requireCatalog(userId, organizationId, true)
    const profile = supplierProfile(input)
    const sourceKeyValue = sourceKey ?? stringValue(input.sourceKey, 200)
    const offersInput = input.offers ?? []
    if (!Array.isArray(offersInput) || offersInput.length > 50) {
      throw new AppError('catalog_invalid_offers', 400)
    }
    const homepageUrl = safeUrl(input.homepageUrl)

    return this.database.transaction(async (client) => {
      // 创建档案时复用同组织同名记录；archived 记录恢复后继续使用，避免历史关系断裂。
      await client.query('select pg_advisory_xact_lock(hashtext($1), hashtext($2))', [organizationId, `supplier:${profile.name.trim().toLocaleLowerCase()}`])
      const nameExisting = await client.query<SupplierRow>(
        `select * from sellyond.suppliers
         where organization_id = $1 and lower(btrim(name)) = lower(btrim($2))
         order by status = 'active' desc, created_at limit 1 for update`,
        [organizationId, profile.name],
      )
      const existing = sourceKeyValue
        ? await client.query<Omit<Supplier, 'last_actor_type'> & { last_actor_type: string }>(
          `select * from sellyond.suppliers
           where organization_id = $1 and source_key = $2 limit 1`,
          [organizationId, sourceKeyValue],
        )
        : { rows: [] as (Omit<Supplier, 'last_actor_type'> & { last_actor_type: string })[] }
      const existingSupplier = existing.rows[0] ?? nameExisting.rows[0]
      if (existingSupplier) {
        if (sourceKeyValue && existingSupplier.source_key !== sourceKeyValue) throw supplierNameConflict()
        const supplierResult = await client.query<SupplierRow>(
          `update sellyond.suppliers set
             name = $3,
             source_platform = coalesce($4, source_platform),
             source_url = coalesce($5, source_url),
             invoice_tax_rate_percent = coalesce($6, invoice_tax_rate_percent),
             lead_time_min_days = coalesce($7, lead_time_min_days),
             lead_time_max_days = coalesce($8, lead_time_max_days),
             status = case when $9 = 'active' then 'active' else status end,
             archived_at = case when $9 = 'active' then null else archived_at end,
             updated_at = now(), last_actor_id = $10, last_actor_type = 'user'
           where organization_id = $1 and id = $2 returning *`,
          [
            organizationId,
            existingSupplier.id,
            profile.name,
            profile.sourcePlatform,
            profile.sourceUrl,
            profile.invoiceTaxRate,
            profile.leadTimeMinDays,
            profile.leadTimeMaxDays,
            profile.status,
            userId,
          ],
        )
        const offerResult = await client.query<Omit<SupplierOffer, 'last_actor_type'> & { last_actor_type: string }>(
          `select o.*
           from sellyond.supplier_offers o
           join sellyond.supplier_skus s on s.id = o.supplier_sku_id and s.organization_id = o.organization_id
           where o.organization_id = $1 and s.supplier_id = $2
           order by o.created_at desc`,
          [organizationId, existingSupplier.id],
        )
        // 档案字段是当前主来源的快捷维护入口；同步最早来源，保留其余来源关系。
        await this.syncPrimarySupplierSource(client, organizationId, existingSupplier.id, profile, userId)
        await this.audit(client, organizationId, userId, existingSupplier.status === 'active' ? 'catalog.supplier_reused' : 'catalog.supplier_restored', 'supplier', existingSupplier.id, {
          supplierCode: existingSupplier.supplier_code,
          sourceType,
        })
        return {
          supplier: normalizeSupplier(supplierResult.rows[0] ?? existingSupplier),
          offers: offerResult.rows.map(normalizeOffer),
        }
      }

      const prefixes = await readMasterDataCodePrefixes(client, organizationId)
      const codeResult = await client.query<{ code: string }>(
        `select sellyond.next_inventory_code($1, 'supplier', $2, $3) as code`,
        [organizationId, prefixes.supplier, userId],
      )
      const supplierCode = codeResult.rows[0]?.code
      if (!supplierCode) throw new AppError('catalog_code_failed', 409)

      const supplierResult = await client.query<Omit<Supplier, 'last_actor_type'> & { last_actor_type: string }>(
        `insert into sellyond.suppliers
           (organization_id, supplier_code, source_key, name, source_platform, source_url,
            invoice_tax_rate_percent, lead_time_min_days, lead_time_max_days, status,
            last_actor_id, last_actor_type)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         returning *`,
        [organizationId, supplierCode, sourceKeyValue, profile.name, profile.sourcePlatform,
          profile.sourceUrl ?? homepageUrl, profile.invoiceTaxRate, profile.leadTimeMinDays,
          profile.leadTimeMaxDays, profile.status, userId, 'user'],
      )
      const supplierRow = supplierResult.rows[0]
      if (!supplierRow) throw new AppError('catalog_create_failed', 400)

      const sourceUrl = profile.sourceUrl ?? homepageUrl
      if (sourceUrl) {
        await client.query(
          `insert into sellyond.supplier_sources
             (organization_id, supplier_id, platform_code, homepage_url, source_status,
              verified_at, last_actor_id, last_actor_type)
           values ($1, $2, $3, $4, 'candidate', null, $5, $6)`,
          [organizationId, supplierRow.id, profile.sourcePlatform ?? '1688', sourceUrl, userId, 'user'],
        )
      }

      const offers: SupplierOffer[] = []
      for (const rawOffer of offersInput) {
        if (!isPlainObject(rawOffer) || !rawOffer.skuId) {
          throw new AppError('catalog_invalid_offers', 400)
        }
        const supplierSkuResult = await client.query<{ id: string }>(
          `insert into sellyond.supplier_skus
             (organization_id, supplier_id, sku_id, supplier_sku_code, last_actor_id, last_actor_type)
           values ($1, $2, $3, $4, $5, $6)
           on conflict (organization_id, supplier_id, supplier_sku_code)
           where supplier_sku_code is not null and btrim(supplier_sku_code) <> ''
           do update set status = 'active', last_actor_id = excluded.last_actor_id,
             last_actor_type = excluded.last_actor_type, updated_at = now()
           returning id`,
          [
            organizationId,
            supplierRow.id,
            stringValue(rawOffer.skuId, 40, true),
            stringValue(rawOffer.supplierSkuCode, 200, true),
            userId,
            'user',
          ],
        )
        const supplierSkuId = supplierSkuResult.rows[0]?.id
        if (!supplierSkuId) throw new AppError('catalog_create_failed', 400)

        const versionResult = await client.query<{ next_version: number }>(
          `select coalesce(max(offer_version), 0) + 1 as next_version
           from sellyond.supplier_offers
           where organization_id = $1 and supplier_sku_id = $2`,
          [organizationId, supplierSkuId],
        )
        const offerResult = await client.query<Omit<SupplierOffer, 'last_actor_type'> & { last_actor_type: string }>(
          `insert into sellyond.supplier_offers (
             organization_id, supplier_sku_id, offer_version, product_url, external_product_id,
             product_title, unit_price, currency, price_tax_mode, moq,
             lead_time_min_days, lead_time_max_days, logistics_charge_mode, logistics_charge,
             logistics_currency, packaging_charge_mode, packaging_charge, invoice_type_code,
             invoice_surcharge_percent, invoice_surcharge_basis, source_type,
             last_actor_id, last_actor_type
           ) values (
             $1, $2, $3, $4, $5, $6, $7, 'CNY', 'unknown', $8,
             $9, $10, $11, $12, 'CNY', $13, $14, $15, $16, $17, $18, $19, $20
           ) returning *`,
          [
            organizationId,
            supplierSkuId,
            versionResult.rows[0]?.next_version ?? 1,
            safeUrl(rawOffer.productUrl),
            stringValue(rawOffer.externalProductId, 200),
            stringValue(rawOffer.productTitle, 200),
            positiveDecimal(rawOffer.unitPrice, 'unitPrice'),
            positiveDecimal(rawOffer.moq ?? 1, 'moq'),
            integerOrNull(rawOffer.leadTimeMinDays),
            integerOrNull(rawOffer.leadTimeMaxDays),
            stringValue(rawOffer.logisticsChargeMode, 40) ?? 'unknown',
            decimalOrNull(rawOffer.logisticsCharge),
            stringValue(rawOffer.packagingChargeMode, 40) ?? 'unknown',
            decimalOrNull(rawOffer.packagingCharge),
            stringValue(rawOffer.invoiceTypeCode, 40),
            decimalOrNull(rawOffer.invoiceSurchargePercent),
            stringValue(rawOffer.invoiceSurchargeBasis, 40),
            sourceType,
            userId,
            'user',
          ],
        )
        const offerRow = offerResult.rows[0]
        if (!offerRow) throw new AppError('catalog_create_failed', 400)
        offers.push(normalizeOffer(offerRow))
      }

      await this.audit(client, organizationId, userId, 'catalog.supplier_created', 'supplier', supplierRow.id, {
        supplierCode,
        offerCount: offers.length,
        sourceType,
      })
      return { supplier: normalizeSupplier(supplierRow), offers }
    })
  }

  /**
   * 采购 1688 导入确认后在同一事务内新建供应商档案。
   * 名称沿用现有供应商档案校验与自动编码规则；归一化同名（含已停用或不同大小写）
   * 会触发唯一索引冲突，绝不静默恢复或重命名既有档案。
   */
  async createSupplierForProcurementImport(
    client: Queryable,
    organizationId: string,
    userId: string,
    rawName: string,
  ): Promise<{ id: string; supplierCode: string; name: string; created: boolean }> {
    const name = stringValue(rawName, 200, true)!
    // 与手工建档共用同一组织+规范化名称锁，避免并发导入或手工新建产生同名档案。
    await client.query('select pg_advisory_xact_lock(hashtext($1), hashtext($2))', [organizationId, `supplier:${name.trim().toLocaleLowerCase()}`])
    const existing = await client.query<{ id: string; supplier_code: string; name: string; status: string }>(
      `select id, supplier_code, name, status from sellyond.suppliers
       where organization_id = $1 and lower(btrim(name)) = lower(btrim($2)) limit 1`,
      [organizationId, name],
    )
    const existingRow = existing.rows[0]
    if (existingRow) {
      const existingName = existingRow.name.trim()
      // 仅当并发期间出现了同名、同大小写的活跃档案时复用；其余归一化冲突明确报错。
      if (existingRow.status === 'active' && existingName === name) {
        return { id: existingRow.id, supplierCode: existingRow.supplier_code, name: existingName, created: false }
      }
      throw supplierNameConflict()
    }
    const prefixes = await readMasterDataCodePrefixes(client, organizationId)
    const codeResult = await client.query<{ code: string }>(
      `select sellyond.next_inventory_code($1, 'supplier', $2, $3) as code`,
      [organizationId, prefixes.supplier, userId],
    )
    const supplierCode = codeResult.rows[0]?.code
    if (!supplierCode) throw new AppError('catalog_code_failed', 409)
    const inserted = await client.query<{ id: string; supplier_code: string; name: string }>(
      `insert into sellyond.suppliers
         (organization_id, supplier_code, name, source_platform, last_actor_id, last_actor_type)
       values ($1, $2, $3, '1688', $4, 'user')
       returning id, supplier_code, name`,
      [organizationId, supplierCode, name, userId],
    )
    const row = inserted.rows[0]
    if (!row) throw new AppError('catalog_create_failed', 400)
    await this.audit(client, organizationId, userId, 'catalog.supplier_created', 'supplier', row.id, {
      supplierCode: row.supplier_code,
      sourceType: 'procurement_import',
    })
    return { id: row.id, supplierCode: row.supplier_code, name: row.name, created: true }
  }

  /** 更新供应商档案只写档案字段；报价税率、交期和历史版本不被覆盖。 */
  async updateSupplier(userId: string, organizationId: string, supplierId: string, input: Record<string, unknown>): Promise<SupplierListItem> {
    await this.requireCatalog(userId, organizationId, true)
    const profile = supplierProfile(input)
    return this.database.transaction(async (client) => {
      const existing = await client.query<SupplierRow>(
        `select * from sellyond.suppliers
         where organization_id = $1 and id = $2 for update`,
        [organizationId, supplierId],
      )
      if (!existing.rows[0]) throw new AppError('not_found', 404)
      await client.query('select pg_advisory_xact_lock(hashtext($1), hashtext($2))', [organizationId, `supplier:${profile.name.trim().toLocaleLowerCase()}`])
      const duplicate = await client.query<{ id: string }>(
        `select id from sellyond.suppliers
         where organization_id = $1 and lower(btrim(name)) = lower(btrim($2)) and id <> $3 limit 1`,
        [organizationId, profile.name, supplierId],
      )
      if (duplicate.rows[0]) throw supplierNameConflict()
      const result = await client.query<SupplierRow>(
        `update sellyond.suppliers set
           name = $3, source_platform = $4, source_url = $5,
           invoice_tax_rate_percent = $6, lead_time_min_days = $7, lead_time_max_days = $8,
           status = $9, archived_at = case when $9 = 'active' then null else coalesce(archived_at, now()) end,
           updated_at = now(), last_actor_id = $10, last_actor_type = 'user'
         where organization_id = $1 and id = $2 returning *`,
        [organizationId, supplierId, profile.name, profile.sourcePlatform, profile.sourceUrl,
          profile.invoiceTaxRate, profile.leadTimeMinDays, profile.leadTimeMaxDays,
          profile.status, userId],
      )
      const supplier = result.rows[0]
      if (!supplier) throw new AppError('not_found', 404)
      await this.syncPrimarySupplierSource(client, organizationId, supplierId, profile, userId)
      const action = existing.rows[0].status === 'archived' && profile.status === 'active'
        ? 'catalog.supplier_restored'
        : 'catalog.supplier_updated'
      await this.audit(client, organizationId, userId, action, 'supplier', supplierId, {
        supplierCode: supplier.supplier_code,
        status: supplier.status,
      })
      const linked = await client.query<{ linked_products: string[]; linked_sku_count: number; last_actor_name: string | null }>(
        `select array(
           select distinct linked_product.name
           from sellyond.supplier_skus link
           join sellyond.skus linked_sku
             on linked_sku.organization_id = link.organization_id and linked_sku.id = link.sku_id
           join sellyond.products linked_product
             on linked_product.organization_id = linked_sku.organization_id
            and linked_product.id = linked_sku.product_id
           where link.organization_id = $1 and link.supplier_id = $2
             and link.status = 'active' and linked_product.status = 'active'
           order by linked_product.name
         ) as linked_products,
         (
           select count(*)::integer
           from sellyond.supplier_skus link
           join sellyond.skus linked_sku
             on linked_sku.organization_id = link.organization_id and linked_sku.id = link.sku_id
           join sellyond.products linked_product
             on linked_product.organization_id = linked_sku.organization_id
            and linked_product.id = linked_sku.product_id
           where link.organization_id = $1 and link.supplier_id = $2
             and link.status = 'active' and linked_product.status = 'active'
         ) as linked_sku_count,
         (
           select actor.display_name
           from sellyond.organization_members actor_members
           join sellyond.users actor on actor.id = actor_members.user_id
           where actor_members.organization_id = $1 and actor_members.user_id = $3
           limit 1
         ) as last_actor_name`,
        [organizationId, supplierId, userId],
      )
      return {
        ...normalizeSupplier(supplier),
        linked_products: linked.rows[0]?.linked_products ?? [],
        linked_product_count: linked.rows[0]?.linked_products.length ?? 0,
        linked_sku_count: linked.rows[0]?.linked_sku_count ?? 0,
        last_actor_name: linked.rows[0]?.last_actor_name ?? null,
      }
    })
  }

  /** 仅同步按创建时间确定的主来源；清空档案字段时允许清空对应主来源值。 */
  private async syncPrimarySupplierSource(
    client: Queryable,
    organizationId: string,
    supplierId: string,
    profile: SupplierProfileInput,
    userId: string,
  ) {
    const source = await client.query<{ id: string }>(
      `select id from sellyond.supplier_sources
       where organization_id = $1 and supplier_id = $2
       order by created_at, id limit 1 for update`,
      [organizationId, supplierId],
    )
    if (source.rows[0]) {
      await client.query(
        `update sellyond.supplier_sources set
           platform_code = case when $3::text is null then '其他' else $3 end,
           homepage_url = $4,
           updated_at = now(), last_actor_id = $5, last_actor_type = 'user'
         where organization_id = $1 and id = $2`,
        [organizationId, source.rows[0].id, profile.sourcePlatform, profile.sourceUrl, userId],
      )
    } else if (profile.sourcePlatform || profile.sourceUrl) {
      await client.query(
        `insert into sellyond.supplier_sources
           (organization_id, supplier_id, platform_code, homepage_url, source_status,
            verified_at, last_actor_id, last_actor_type)
         values ($1, $2, $3, $4, 'candidate', null, $5, 'user')`,
        [organizationId, supplierId, profile.sourcePlatform ?? '其他', profile.sourceUrl, userId],
      )
    }
  }

  async importCsv(
    userId: string,
    organizationId: string,
    dataDomain: 'products' | 'suppliers',
    fileName: string,
    content: string,
  ) {
    await this.requireCatalog(userId, organizationId, true)
    const rows = this.parseCsv(content)
    if (rows.length < 2 || rows.length > 1001) throw new AppError('catalog_invalid_csv', 400)
    const headers = rows[0].map((header) => header.trim())
    const required = dataDomain === 'products' ? ['name', 'skuName'] : ['name', 'skuId', 'supplierSkuCode', 'unitPrice']
    for (const field of required) {
      if (!headers.includes(field)) throw new AppError('catalog_missing_header', 400)
    }

    const hash = createHash('sha256').update(content).digest('hex')
    const jobResult = await this.database.query<{ id: string }>(
      `insert into sellyond.inventory_import_jobs
         (organization_id, data_domain, file_name, file_sha256, row_count, status,
          last_actor_id, last_actor_type)
       values ($1, $2, $3, $4, $5, 'completed', $6, 'user')
       returning id`,
      [organizationId, dataDomain, fileName.slice(0, 200), hash, rows.length - 1, userId],
    )
    const jobId = jobResult.rows[0]?.id
    if (!jobId) throw new AppError('catalog_import_failed', 400)

    let successCount = 0
    let failedCount = 0
    const failedRows: Array<{ rowNumber: number; code: string }> = []
    for (let index = 1; index < rows.length; index += 1) {
      const record = Object.fromEntries(
        headers.map((header, column) => [header, rows[index][column] ?? '']),
      ) as Record<string, unknown>
      const sourceKey = stringValue(record.sourceKey, 200) ?? `${dataDomain}:${hash}:${index}`
      try {
        if (dataDomain === 'products') {
          // CSV 空单元格表示未填写。任一包装字段有值时保留包装，数量缺省交给商品创建处理。
          const packaging = {
            packagingCode: record.packagingCode,
            lengthMm: record.packagingLengthMm,
            widthMm: record.packagingWidthMm,
            heightMm: record.packagingHeightMm,
            grossWeightG: record.grossWeightG,
            unitsPerPackage: record.unitsPerPackage || undefined,
          }
          await this.createProduct(userId, organizationId, {
            name: record.name,
            nameZh: record.nameZh,
            nameRu: record.nameRu,
            brand: record.brand,
            categoryId: record.categoryId,
            lengthMm: record.lengthMm,
            widthMm: record.widthMm,
            heightMm: record.heightMm,
            netWeightG: record.netWeightG,
            skus: [{
              sourceKey: `${sourceKey}:sku`,
              variantAttributes: this.parseAttributes(record.variantAttributes),
              barcode: record.barcode,
              unitCode: record.unitCode,
              packaging: Object.values(packaging).some(Boolean) ? packaging : undefined,
            }],
          }, 'csv', sourceKey)
        } else {
          await this.createSupplier(userId, organizationId, {
            name: record.name,
            homepageUrl: record.homepageUrl,
            offers: [{
              skuId: record.skuId,
              supplierSkuCode: record.supplierSkuCode,
              productUrl: record.productUrl,
              externalProductId: record.externalProductId,
              productTitle: record.productTitle,
              unitPrice: record.unitPrice,
              moq: record.moq,
              leadTimeMinDays: record.leadTimeMinDays,
              leadTimeMaxDays: record.leadTimeMaxDays,
              logisticsCharge: record.logisticsCharge,
              packagingCharge: record.packagingCharge,
              invoiceTypeCode: record.invoiceTypeCode,
              invoiceSurchargePercent: record.invoiceSurchargePercent,
            }],
          }, 'csv', sourceKey)
        }
        successCount += 1
        await this.database.query(
          `insert into sellyond.inventory_import_rows
             (organization_id, import_job_id, row_number, source_key, status)
           values ($1, $2, $3, $4, 'created')`,
          [organizationId, jobId, index, sourceKey],
        )
      } catch (error) {
        failedCount += 1
        // 只把稳定的应用错误码写入导入记录，避免把 SQL 或连接细节返回给客户端。
        const errorCode = publicError(error).code
        failedRows.push({ rowNumber: index + 1, code: errorCode })
        await this.database.query(
          `insert into sellyond.inventory_import_rows
             (organization_id, import_job_id, row_number, source_key, status, error_code)
           values ($1, $2, $3, $4, 'failed', $5)`,
          [organizationId, jobId, index, sourceKey, errorCode],
        )
      }
    }

    await this.database.query(
      `update sellyond.inventory_import_jobs
       set success_count = $2, failed_count = $3, status = $4
       where organization_id = $1 and id = $5`,
      [organizationId, successCount, failedCount, failedCount > 0 ? 'partial' : 'completed', jobId],
    )
    return { jobId, rowCount: rows.length - 1, successCount, failedCount, failedRows }
  }

  private parseCsv(content: string): string[][] {
    const normalized = content.replace(/^\uFEFF/, '')
    const rows: string[][] = []
    let row: string[] = []
    let field = ''
    let inQuotes = false
    for (let index = 0; index < normalized.length; index += 1) {
      const character = normalized[index]
      if (inQuotes) {
        if (character === '"' && normalized[index + 1] === '"') {
          field += '"'
          index += 1
        } else if (character === '"') {
          inQuotes = false
        } else {
          field += character
        }
        continue
      }
      if (character === '"') inQuotes = true
      else if (character === ',') { row.push(field); field = '' }
      else if (character === '\n') { row.push(field); rows.push(row); row = []; field = '' }
      else if (character !== '\r') field += character
    }
    if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row) }
    if (inQuotes) throw new AppError('catalog_invalid_csv', 400)
    return rows
  }

  private parseAttributes(value: unknown): Record<string, unknown> {
    if (!value || (typeof value === 'string' && value.trim() === '')) return {}
    if (isPlainObject(value)) return value
    if (typeof value !== 'string') throw new AppError('catalog_invalid_attributes', 400)
    try {
      const parsed: unknown = JSON.parse(value)
      if (!isPlainObject(parsed)) throw new Error('not object')
      return parsed
    } catch {
      throw new AppError('catalog_invalid_attributes', 400)
    }
  }

  private async requireCatalog(
    userId: string,
    organizationId: string,
    write = false,
  ) {
    await this.requireAnyCapability(userId, organizationId, [write ? 'catalog.edit' : 'catalog.view'])
  }

  /** 在同一事务内校验活跃组织成员身份，并要求至少具备指定权限列表中的一项能力。 */
  private async requireAnyCapability(
    userId: string,
    organizationId: string,
    capabilityCodes: readonly string[],
  ) {
    await this.database.transaction(async (client) => {
      const membership = await client.query(
        `select 1
         from sellyond.organization_members om
         join sellyond.organizations o on o.id = om.organization_id
         where om.organization_id = $1 and om.user_id = $2
           and om.status = 'active' and o.status = 'active'
         limit 1`,
        [organizationId, userId],
      )
      if (membership.rowCount !== 1) throw new AppError('not_authorized', 403)

      const roleResult = await client.query<{ role: string }>(
        `select role from sellyond.organization_members
         where organization_id = $1 and user_id = $2`,
        [organizationId, userId],
      )
      const role = roleResult.rows[0]?.role
      if (role === 'admin') return

      const capability = await client.query<{ enabled: boolean }>(
        `select exists (
           select 1
           from unnest($2::text[]) as req(code)
           where coalesce(
             (select enabled
              from sellyond.organization_role_capabilities
              where organization_id = $1 and role = 'member'
                and capability_code = req.code),
             (select default_member_enabled
              from sellyond.capability_catalog
              where code = req.code)
           ) is true
         ) as enabled`,
        [organizationId, capabilityCodes],
      )
      if (capability.rows[0]?.enabled !== true) throw new AppError('not_authorized', 403)
    })
  }

  private async audit(
    client: Queryable,
    organizationId: string,
    actorUserId: string,
    action: string,
    subjectType: string,
    subjectId: string,
    details: Record<string, unknown>,
  ) {
    await client.query(
      `insert into sellyond.organization_audit_events
         (organization_id, actor_user_id, action, subject_type, subject_id, details)
       values ($1, $2, $3, $4, $5, $6)`,
      [organizationId, actorUserId, action, subjectType, subjectId, details],
    )
  }
}
