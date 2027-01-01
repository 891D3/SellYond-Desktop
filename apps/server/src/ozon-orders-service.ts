import { randomUUID } from 'node:crypto'
import { AppError } from './errors.js'
import type { Database, Queryable } from './db.js'
import { CapabilityService } from './capability-service.js'
import { OzonClient, type OzonPackageLabels } from './ozon-client.js'
import { OzonCredentialProvider } from './ozon-credential-provider.js'
import { classifyFulfillmentIntegration, classifyOrderTransition, normalizeCancellationStage, normalizeOrderStatus, resolvePostingDetailReads, safeOrderDecimal, safeOrderIdentifier, safeOrderText, sanitizeOrderBarcodes, sanitizeOrderPackages, sanitizeOrderRequirements, splitOzonOrderDateWindow, sumOrderProductsByCurrency, uniqueLocalOrderListingMatch } from './ozon-orders-domain.js'

type Obj = Record<string, unknown>
const object = (value: unknown): Obj => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {}
const date = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null
const hasControlCharacter = (value: string) => value.split('').some((character) => {
  const code = character.charCodeAt(0)
  return code <= 0x20 || code === 0x7f
})
const textId = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : safeOrderText(value, 100)
const safeArray = (value: unknown, max = 500) => Array.isArray(value) ? value.slice(0, max) : []
const stableJitter = (value: string) => [...value].reduce((hash, character) => ((hash * 31) + character.charCodeAt(0)) >>> 0, 7) % 300
const normalParty = (value: unknown) => {
  if (typeof value !== 'string') return 'unknown'
  const key = value.toLowerCase()
  return key.includes('client') || key.includes('buyer') ? 'client' : key.includes('seller') ? 'seller' : key.includes('ozon') ? 'ozon' : 'unknown'
}
const allowedActions = new Set(['cancel','has_barcode_for_printing','product_cancel','ship','ship_async','create_act','shipment_document'])
const postingSelectColumns = [
  'p.id','p.posting_number','p.order_id','p.order_number','p.fulfillment_scheme','p.fulfillment_subtype','p.delivery_method',
  'p.tracking_number','p.destination_city','p.tpl_integration_type','p.tpl_provider_id','p.tpl_provider_name','p.warehouse_id','p.warehouse_name',
  'p.raw_status','p.raw_substatus','p.normalized_status','p.available_actions','p.observed_at','p.source_updated_at','p.status_reconciliation',
  'p.shipment_date','p.in_process_at','p.delivering_date','p.estimated_delivery_from','p.estimated_delivery_to','p.currency_code','p.products_amount','p.cancelled_after_ship','p.cancel_reason_id',
  'p.cancellation_type','p.cancellation_initiator','p.affect_cancellation_rating','p.requirements','p.packages','p.barcodes','p.financial_data',
].join(',')
// 迁移执行前也按原始平台状态即时投影，保证已发运计数/筛选在回填前可用。
const effectiveOrderStatus = `case when (p.raw_status='awaiting_deliver' and p.raw_substatus='posting_in_carriage') or p.raw_status in ('sent_by_seller','driver_pickup','acceptance_in_progress') then 'shipped' else p.normalized_status end`
// 历史回退标记在列表 SQL 内按组织、店铺与货件范围查询，避免额外逐行请求。
const wasRegressedSql = `exists(select 1 from sellyond.channel_order_status_events regression_event where regression_event.organization_id=p.organization_id and regression_event.channel_account_id=p.channel_account_id and regression_event.posting_id=p.id and regression_event.is_regression=true)`

/** 订单同步单独授权并独立于商品同步 run，posting 状态以当前详情快照为准。 */
export class OzonOrdersService {
  constructor(private readonly database: Database, private readonly capabilities: CapabilityService, private readonly credentials: OzonCredentialProvider, private readonly ozon: OzonClient) {}

  async stores(userId: string, organizationId: string) {
    const role = await this.capabilities.require(userId, organizationId, 'sales.view')
    const effectiveCapabilities = await this.capabilities.listEffective(userId, organizationId)
    const canManageAutoSync = role === 'admin' && effectiveCapabilities.capabilities.includes('integration.manage')
    const settings = await this.autoSyncSettings()
    return this.database.query(`select account.id, account.account_name, exists(select 1 from sellyond.channel_account_credentials c where c.organization_id=account.organization_id and c.channel_account_id=account.id) as credentials_configured,
      account.connection_status, account.api_key_expires_at, schedule.next_due_at as auto_sync_next_due_at, schedule.paused_reason as auto_sync_paused_reason,
      coalesce(org_settings.preferences->>'ozonOrderSyncEnabled'='true',false) as org_auto_sync_enabled,
      latest.id as latest_run_id, latest.completed_at as last_synced_at, latest.status as last_sync_status, latest.page_count as last_sync_page_count, latest.item_count as last_sync_item_count,
      auto_latest.completed_at as last_auto_sync_at
      from sellyond.channel_accounts account
      left join sellyond.organization_settings org_settings on org_settings.organization_id=account.organization_id
      left join sellyond.channel_order_sync_schedules schedule on schedule.organization_id=account.organization_id and schedule.channel_account_id=account.id
      left join lateral (select id,completed_at,status,page_count,item_count from sellyond.channel_order_sync_runs r where r.organization_id=account.organization_id and r.channel_account_id=account.id order by started_at desc limit 1) latest on true
      left join lateral (select completed_at from sellyond.channel_order_sync_runs r where r.organization_id=account.organization_id and r.channel_account_id=account.id and r.trigger_source='automatic' and r.status='succeeded' order by completed_at desc limit 1) auto_latest on true
       where account.organization_id=$1 and account.platform_type='ozon' and account.status='active' order by account.created_at`, [organizationId]).then(r => r.rows.map(row => {
      const orgEnabled = row.org_auto_sync_enabled === true
      const effectiveEnabled = settings.enabled && orgEnabled
      const canSchedule = effectiveEnabled && row.connection_status === 'connected' && row.credentials_configured && (!row.api_key_expires_at || new Date(row.api_key_expires_at).getTime() > Date.now()) && !row.auto_sync_paused_reason
      return { id: row.id, accountName: row.account_name, credentialsConfigured: row.credentials_configured, latestRunId: row.latest_run_id,
        lastSyncedAt: row.last_synced_at, lastSyncStatus: row.last_sync_status, lastSyncPageCount:row.last_sync_page_count, lastSyncItemCount:row.last_sync_item_count,
        globalAutoSyncEnabled: settings.enabled, orgAutoSyncEnabled: orgEnabled, effectiveAutoSyncEnabled: effectiveEnabled, canManageAutoSync,
        autoSyncEnabled: effectiveEnabled, autoSyncIntervalHours: settings.intervalHours, autoSyncWindowDays: 30,
        autoSyncNextDueAt: canSchedule ? row.auto_sync_next_due_at : null, autoSyncPausedReason: row.auto_sync_paused_reason, lastAutoSyncAt: row.last_auto_sync_at }
    }))
  }

  /** 组织 Admin 可预设二级开关；平台总闸关闭时保留偏好但不会安排门店执行。 */
  async setOrganizationAutoSync(userId: string, organizationId: string, enabled: boolean) {
    return this.database.transaction(async (client) => {
      await this.capabilities.require(userId, organizationId, 'integration.manage', client)
      await client.query(
        `insert into sellyond.organization_settings (organization_id, preferences)
         values ($1, '{}'::jsonb) on conflict (organization_id) do nothing`, [organizationId],
      )
      const result = await client.query<{ preferences: Record<string, unknown> }>(
        `select preferences from sellyond.organization_settings where organization_id=$1 for update`, [organizationId],
      )
      const preferences = result.rows[0]?.preferences ?? {}
      const oldValue = preferences.ozonOrderSyncEnabled === true
      const nextPreferences = { ...preferences, ozonOrderSyncEnabled: enabled }
      await client.query(
        `update sellyond.organization_settings set preferences=$2::jsonb,updated_at=now() where organization_id=$1`,
        [organizationId, JSON.stringify(nextPreferences)],
      )
      if (oldValue !== enabled) await client.query(
        `insert into sellyond.organization_audit_events
           (organization_id,actor_user_id,action,subject_type,subject_id,details)
         values ($1,$2,'organization.ozon_order_sync_updated','organization',$1,
           jsonb_build_object('oldValue',$3::boolean,'newValue',$4::boolean))`,
        [organizationId, userId, oldValue, enabled],
      )
      if (!enabled) {
        await client.query(
          `update sellyond.channel_order_sync_schedules set next_due_at=null,updated_at=now()
           where organization_id=$1`, [organizationId],
        )
      } else {
        const result = await client.query<{ key: string; value: unknown }>(
          `select key,value from sellyond.platform_settings where key in ('ozon_order_sync_enabled','ozon_order_sync_interval_hours')`,
        )
        const globalEnabled = result.rows.find((row) => row.key === 'ozon_order_sync_enabled')?.value === true
        const interval = Number(result.rows.find((row) => row.key === 'ozon_order_sync_interval_hours')?.value ?? 2)
        const intervalHours = ([1,2,4] as const).includes(interval as 1 | 2 | 4) ? interval : 2
        if (!globalEnabled) return { enabled }
        await client.query(
          `update sellyond.channel_order_sync_schedules schedule set
             next_due_at=now()+((abs(hashtext(schedule.channel_account_id::text)::bigint) % ($2::bigint*3600))*interval '1 second'),updated_at=now()
           from sellyond.channel_accounts account
           where account.organization_id=schedule.organization_id and account.id=schedule.channel_account_id
             and schedule.organization_id=$1 and schedule.paused_reason is null
             and account.status='active' and account.connection_status='connected'
             and (account.api_key_expires_at is null or account.api_key_expires_at>now())`,
          [organizationId, intervalHours],
        )
      }
      return { enabled }
    })
  }

  private async autoSyncSettings() {
    const result = await this.database.query<{ key: string; value: unknown }>(
      `select key,value from sellyond.platform_settings where key in ('ozon_order_sync_enabled','ozon_order_sync_interval_hours')`,
    )
    const settings = new Map(result.rows.map((row) => [row.key, row.value]))
    const interval = Number(settings.get('ozon_order_sync_interval_hours') ?? 2)
    return { enabled: settings.get('ozon_order_sync_enabled') === true, intervalHours: ([1, 2, 4] as const).includes(interval as 1 | 2 | 4) ? interval : 2 }
  }

  private async finishAutomaticSchedule(organizationId: string, accountId: string, status: string, errorCategory: string | null, expectedCredentialVersion: string | null) {
    await this.database.transaction(async (client) => {
      const run = await client.query<{ credential_version: string | null; current_credential_version: string | null; global_enabled: boolean; org_enabled: boolean }>(
        `select schedule.credential_version::text as credential_version,credentials.updated_at::text as current_credential_version,
           coalesce((select value='true'::jsonb from sellyond.platform_settings where key='ozon_order_sync_enabled'),false) as global_enabled,
           coalesce(org_settings.preferences->>'ozonOrderSyncEnabled'='true',false) as org_enabled
         from sellyond.channel_order_sync_schedules schedule
         left join sellyond.channel_account_credentials credentials on credentials.organization_id=schedule.organization_id and credentials.channel_account_id=schedule.channel_account_id
         left join sellyond.organization_settings org_settings on org_settings.organization_id=schedule.organization_id
         where schedule.organization_id=$1 and schedule.channel_account_id=$2 for update of schedule`, [organizationId, accountId],
      )
      if (!run.rowCount) return
      if (String(run.rows[0]?.credential_version ?? '') !== String(expectedCredentialVersion ?? '')
        || String(run.rows[0]?.current_credential_version ?? '') !== String(expectedCredentialVersion ?? '')) return
      const hardCredentialFailure = errorCategory === 'channel_ozon_credentials_rejected' || errorCategory === 'channel_credential_storage_unavailable'
      const previous = await client.query<{ consecutive_failures: number }>(
        `select consecutive_failures from sellyond.channel_order_sync_schedules where organization_id=$1 and channel_account_id=$2`, [organizationId, accountId],
      )
      const nextFailures = status === 'succeeded' ? 0 : (previous.rows[0]?.consecutive_failures ?? 0) + 1
      const reason = hardCredentialFailure ? 'credentials_rejected' : nextFailures >= 3 ? 'repeated_temporary_failure' : null
      await client.query(
        `update sellyond.channel_order_sync_schedules set consecutive_failures=$3,paused_reason=$4,
         backoff_until=case when $4 is not null then null when $3>0 then now()+interval '5 minutes' else null end,
         next_due_at=case when not $5::boolean or not $6::boolean then null when $4 is not null then null when $3>0 then now()+interval '5 minutes' else next_due_at end,updated_at=now()
         where organization_id=$1 and channel_account_id=$2`, [organizationId, accountId, nextFailures, reason, run.rows[0]?.global_enabled === true, run.rows[0]?.org_enabled === true],
      )
    })
  }

  /** 认领至多一个到期门店；所有写租约的工作均在短事务内完成。 */
  async tickAutoSync(runtimeEnabled: boolean, testNow = new Date()) {
    if (!runtimeEnabled) return { claimed: false }
    const settings = await this.autoSyncSettings()
    if (!settings.enabled) return { claimed: false }
    const leaseOwner = randomUUID()
    const claimed = await this.database.transaction(async (client) => {
      const lock = await client.query<{ locked: boolean }>(`select pg_try_advisory_xact_lock(hashtextextended('ozon-order-auto-sync-global',0)) as locked`)
      if (!lock.rows[0]?.locked) return null
      const activeAutomatic = await client.query(`select 1 from sellyond.channel_order_sync_runs where trigger_source='automatic' and status='running' and lease_expires_at>=$1 limit 1`, [testNow])
      if (activeAutomatic.rowCount) return null
      const currentSettings = await client.query<{ key: string; value: unknown }>(`select key,value from sellyond.platform_settings where key in ('ozon_order_sync_enabled','ozon_order_sync_interval_hours')`)
      const settingsMap = new Map(currentSettings.rows.map((row) => [row.key, row.value]))
      if (settingsMap.get('ozon_order_sync_enabled') !== true) return null
      const intervalHours = Number(settingsMap.get('ozon_order_sync_interval_hours') ?? 2)
      await client.query(
        `with expired as (
           update sellyond.channel_order_sync_runs set status=case when page_count>0 then 'partial' else 'failed' end,
             error_category='ozon_orders_interrupted',completed_at=$1,updated_at=$1,lease_owner=null,lease_expires_at=null
           where trigger_source='automatic' and status='running' and lease_expires_at<=$1
           returning organization_id,channel_account_id
         )
         update sellyond.channel_order_sync_schedules schedule set consecutive_failures=schedule.consecutive_failures+1,
           paused_reason=case when schedule.consecutive_failures+1>=3 then 'repeated_temporary_failure' else null end,
           next_due_at=case when schedule.consecutive_failures+1>=3 then null else $1+interval '5 minutes' end,
           backoff_until=case when schedule.consecutive_failures+1>=3 then null else $1+interval '5 minutes' end,updated_at=$1
         from expired where schedule.organization_id=expired.organization_id and schedule.channel_account_id=expired.channel_account_id`, [testNow],
      )
      await client.query(
        `insert into sellyond.channel_order_sync_schedules(organization_id,channel_account_id,next_due_at,credential_version)
         select account.organization_id,account.id,$1 + ((abs(hashtext(account.id::text)::bigint) % ($2::bigint*3600)) * interval '1 second'),credentials.updated_at
         from sellyond.channel_accounts account join sellyond.channel_account_credentials credentials
           on credentials.organization_id=account.organization_id and credentials.channel_account_id=account.id
         join sellyond.organization_settings org_settings on org_settings.organization_id=account.organization_id
         where account.platform_type='ozon' and account.status='active' and account.connection_status='connected'
           and org_settings.preferences->>'ozonOrderSyncEnabled'='true'
           and (account.api_key_expires_at is null or account.api_key_expires_at>$1)
         on conflict (organization_id,channel_account_id) do nothing`, [testNow, intervalHours],
      )
      await client.query(
        `update sellyond.channel_order_sync_schedules schedule set
           next_due_at=$1 + ((abs(hashtext(schedule.channel_account_id::text)::bigint) % ($2::bigint*3600)) * interval '1 second'),updated_at=$1
         from sellyond.channel_accounts account join sellyond.organization_settings org_settings on org_settings.organization_id=account.organization_id
         where account.organization_id=schedule.organization_id and account.id=schedule.channel_account_id
           and org_settings.preferences->>'ozonOrderSyncEnabled'='true' and schedule.next_due_at is null and schedule.paused_reason is null
           and account.status='active' and account.connection_status='connected'
           and (account.api_key_expires_at is null or account.api_key_expires_at>$1)`, [testNow, intervalHours],
      )
      const due = await client.query<{ organization_id: string; channel_account_id: string; credential_version: string | null }>(
        `select account.organization_id, account.id as channel_account_id, credentials.updated_at::text as credential_version
         from sellyond.channel_order_sync_schedules schedule
         join sellyond.channel_accounts account on account.organization_id=schedule.organization_id and account.id=schedule.channel_account_id
         join sellyond.channel_account_credentials credentials on credentials.organization_id=account.organization_id and credentials.channel_account_id=account.id
         join sellyond.organization_settings org_settings on org_settings.organization_id=account.organization_id
         where schedule.paused_reason is null and schedule.next_due_at <= $1 and (schedule.backoff_until is null or schedule.backoff_until <= $1)
           and org_settings.preferences->>'ozonOrderSyncEnabled'='true'
           and account.status='active' and account.connection_status='connected' and (account.api_key_expires_at is null or account.api_key_expires_at>$1)
           and not exists (select 1 from sellyond.channel_order_sync_runs running where running.organization_id=account.organization_id and running.channel_account_id=account.id and running.status='running')
         order by schedule.next_due_at, account.id for update of schedule skip locked limit 1`, [testNow],
      )
      const store = due.rows[0]
      if (!store) return null
      const windowTo = testNow
      const windowSince = new Date(testNow.getTime() - 30 * 86400000)
      const idempotencyKey = `auto-${leaseOwner}`
      const run = await client.query<{ id: string }>(
        `insert into sellyond.channel_order_sync_runs(organization_id,channel_account_id,idempotency_key,window_since,window_to,trigger_source,lease_owner,lease_expires_at)
         values($1,$2,$3,$4,$5,'automatic',$6,$7) returning id`,
        [store.organization_id, store.channel_account_id, idempotencyKey, windowSince, windowTo, leaseOwner, new Date(testNow.getTime() + 60000)],
      )
      await client.query(
        `update sellyond.channel_order_sync_schedules set next_due_at=$3,credential_version=$4,updated_at=now()
         where organization_id=$1 and channel_account_id=$2`,
        [store.organization_id, store.channel_account_id, new Date(testNow.getTime() + intervalHours * 3600000 + (stableJitter(store.channel_account_id) * 1000)), store.credential_version],
      )
      return { organizationId: store.organization_id, accountId: store.channel_account_id, runId: run.rows[0]!.id, leaseOwner, credentialVersion: store.credential_version, since: windowSince.toISOString(), to: windowTo.toISOString() }
    }).catch((error: unknown) => {
      if (error !== null && typeof error === 'object' && 'code' in error && error.code === '23505') return null
      throw error
    })
    if (!claimed) return { claimed: false }
    void this.executeSync(null, claimed.organizationId, claimed.accountId, claimed.runId, claimed.since, claimed.to, 'automatic', claimed.leaseOwner, claimed.credentialVersion)
    return { claimed: true, runId: claimed.runId }
  }

  async list(userId: string, organizationId: string, accountId: string, query: { status?: string; q?: string; cursor?: string; limit?: number }) {
    await this.requireAccount(userId, organizationId, accountId)
    const limit = query.limit ?? 10, offset = query.cursor ? Number(query.cursor) : 0
    const statuses: Record<string, string[]> = {
      awaiting_packaging: ['awaiting_packaging'], awaiting_deliver: ['awaiting_deliver'], shipped: ['sent_by_seller','driver_pickup','acceptance_in_progress'], delivering: ['delivering','awaiting_registration','awaiting_approve'],
      delivered: ['delivered'], exception: ['arbitration','client_arbitration','not_accepted'], cancelled: ['cancelled'],
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000 || (query.q ?? '').length > 120 || (query.status && !['all', ...Object.keys(statuses), 'unknown'].includes(query.status))) throw new AppError('ozon_orders_invalid_input',400)
    const args = [organizationId, accountId, query.status && query.status !== 'all' ? query.status : null, query.q?.trim() ?? '']
    const where = `p.organization_id=$1 and p.channel_account_id=$2 and ($3::text is null or ${effectiveOrderStatus}=$3) and ($4::text='' or p.posting_number ilike '%'||$4||'%' or coalesce(p.order_number,'') ilike '%'||$4||'%' or coalesce(p.tracking_number,'') ilike '%'||$4||'%' or exists(select 1 from sellyond.channel_order_items i where i.organization_id=p.organization_id and i.channel_account_id=p.channel_account_id and i.posting_id=p.id and (coalesce(i.offer_id,'') ilike '%'||$4||'%' or coalesce(i.ozon_sku,'') ilike '%'||$4||'%' or coalesce(i.name,'') ilike '%'||$4||'%')) or exists(select 1 from sellyond.channel_order_items order_item join sellyond.skus sku on sku.organization_id=order_item.organization_id and sku.id=order_item.sku_id where order_item.organization_id=p.organization_id and order_item.channel_account_id=p.channel_account_id and order_item.posting_id=p.id and order_item.sku_id is not null and sku.sku_code ilike '%'||$4||'%'))`
    const counts = await this.database.query<{ normalized_status: string; count: number }>(`select ${effectiveOrderStatus} normalized_status,count(*)::int count from sellyond.channel_order_postings p where p.organization_id=$1 and p.channel_account_id=$2 group by ${effectiveOrderStatus}`, [organizationId, accountId])
    const total = await this.database.query<{ count: number }>(`select count(*)::int count from sellyond.channel_order_postings p where ${where}`, args)
    // 列表图片只从同组织、同店铺的 Listing 详情读取；旧订单缺少外键时仅接受唯一有效 Listing。
    const rows = await this.database.query(`select ${postingSelectColumns}, ${wasRegressedSql} as was_regressed, coalesce(jsonb_agg(jsonb_build_object('id',i.id,'offerId',i.offer_id,'ozonSku',i.ozon_sku,'name',i.name,'quantity',i.quantity,'price',i.unit_price,'currencyCode',i.currency_code,'imageUrl',coalesce(image_details.primary_image_url,image_details.image_urls->>0),'internalSkuCode',linked_sku.sku_code,'internalProductName',linked_product.name) order by i.line_number) filter(where i.id is not null),'[]'::jsonb) items
      from sellyond.channel_order_postings p left join sellyond.channel_order_items i on i.organization_id=p.organization_id and i.posting_id=p.id
      left join lateral (select details.primary_image_url,details.image_urls from sellyond.channel_listing_current_details details join sellyond.channel_listings image_listing on image_listing.organization_id=details.organization_id and image_listing.channel_account_id=details.channel_account_id and image_listing.id=details.channel_listing_id where details.organization_id=i.organization_id and details.channel_account_id=i.channel_account_id and (image_listing.id=i.channel_listing_id or (image_listing.status='active' and (image_listing.external_listing_id=i.offer_id or exists(select 1 from sellyond.channel_listing_identifiers image_identifier where image_identifier.organization_id=i.organization_id and image_identifier.channel_account_id=i.channel_account_id and image_identifier.channel_listing_id=image_listing.id and image_identifier.valid_to is null and image_identifier.identifier_type='channel_sku' and image_identifier.identifier_value=i.ozon_sku)) and (select count(distinct candidate.id) from sellyond.channel_listings candidate where candidate.organization_id=i.organization_id and candidate.channel_account_id=i.channel_account_id and candidate.status='active' and (candidate.external_listing_id=i.offer_id or exists(select 1 from sellyond.channel_listing_identifiers candidate_identifier where candidate_identifier.organization_id=i.organization_id and candidate_identifier.channel_account_id=i.channel_account_id and candidate_identifier.channel_listing_id=candidate.id and candidate_identifier.valid_to is null and candidate_identifier.identifier_type='channel_sku' and candidate_identifier.identifier_value=i.ozon_sku)))=1)) order by (image_listing.id=i.channel_listing_id) desc limit 1) image_details on true
      left join sellyond.channel_listings linked_listing on linked_listing.organization_id=i.organization_id and linked_listing.channel_account_id=i.channel_account_id and linked_listing.id=i.channel_listing_id
      left join sellyond.skus linked_sku on linked_sku.organization_id=i.organization_id and linked_sku.id=i.sku_id and linked_listing.id is not null and linked_sku.product_id=i.product_id
      left join sellyond.products linked_product on linked_product.organization_id=i.organization_id and linked_product.id=i.product_id and linked_sku.id is not null
      where ${where} group by p.id order by case when p.normalized_status='awaiting_packaging' then p.shipment_date end asc nulls last, p.in_process_at desc nulls last,p.id limit $5 offset $6`, [...args, limit + 1, offset])
    const more = rows.rows.length > limit
    return { orders: rows.rows.slice(0,limit).map(row => ({ ...this.dto(row), wasRegressed: row.was_regressed === true })), counts: Object.fromEntries(counts.rows.map(row => [row.normalized_status, Number(row.count)])), totalCount: Number(total.rows[0]?.count ?? 0), nextCursor: more ? String(offset + limit) : null }
  }

  async detail(userId: string, organizationId: string, accountId: string, postingNumber: string) {
    await this.requireAccount(userId, organizationId, accountId)
    const result = await this.database.query(`select ${postingSelectColumns} from sellyond.channel_order_postings p where p.organization_id=$1 and p.channel_account_id=$2 and p.posting_number=$3`, [organizationId,accountId,postingNumber])
    const row = result.rows[0]
    if (!row) throw new AppError('not_found',404)
    // 详情图片优先使用订单行记录的 Listing 外键；历史无外键的行按唯一 offer/SKU 命中补图。
    const items = await this.database.query(`select i.*,coalesce(image_details.primary_image_url,image_details.image_urls->>0) as image_url,s.sku_code as internal_sku_code,p.name as internal_product_name from sellyond.channel_order_items i left join lateral (select details.primary_image_url,details.image_urls from sellyond.channel_listing_current_details details join sellyond.channel_listings image_listing on image_listing.organization_id=details.organization_id and image_listing.channel_account_id=details.channel_account_id and image_listing.id=details.channel_listing_id where details.organization_id=i.organization_id and details.channel_account_id=i.channel_account_id and (image_listing.id=i.channel_listing_id or (image_listing.status='active' and (image_listing.external_listing_id=i.offer_id or exists(select 1 from sellyond.channel_listing_identifiers image_identifier where image_identifier.organization_id=i.organization_id and image_identifier.channel_account_id=i.channel_account_id and image_identifier.channel_listing_id=image_listing.id and image_identifier.valid_to is null and image_identifier.identifier_type='channel_sku' and image_identifier.identifier_value=i.ozon_sku)) and (select count(distinct candidate.id) from sellyond.channel_listings candidate where candidate.organization_id=i.organization_id and candidate.channel_account_id=i.channel_account_id and candidate.status='active' and (candidate.external_listing_id=i.offer_id or exists(select 1 from sellyond.channel_listing_identifiers candidate_identifier where candidate_identifier.organization_id=i.organization_id and candidate_identifier.channel_account_id=i.channel_account_id and candidate_identifier.channel_listing_id=candidate.id and candidate_identifier.valid_to is null and candidate_identifier.identifier_type='channel_sku' and candidate_identifier.identifier_value=i.ozon_sku)))=1)) order by (image_listing.id=i.channel_listing_id) desc limit 1) image_details on true left join sellyond.skus s on s.organization_id=i.organization_id and s.id=i.sku_id and s.product_id=i.product_id left join sellyond.products p on p.organization_id=i.organization_id and p.id=i.product_id and s.id is not null where i.organization_id=$1 and i.channel_account_id=$2 and i.posting_id=$3 order by i.line_number`,[organizationId,accountId,row.id])
    const events = await this.database.query(`select e.id,e.from_raw_status,e.from_raw_substatus,e.from_normalized_status,e.to_raw_status,e.to_raw_substatus,e.to_normalized_status,e.transition_kind,e.is_regression,e.source,e.source_updated_at,e.observed_at,e.created_at,e.sync_run_id from sellyond.channel_order_status_events e where e.organization_id=$1 and e.channel_account_id=$2 and e.posting_id=$3 order by e.observed_at,e.created_at`,[organizationId,accountId,row.id])
    const detailItems=items.rows.map(item => ({ id:item.id,offerId:item.offer_id,ozonSku:item.ozon_sku,name:item.name,quantity:item.quantity,price:item.unit_price,currencyCode:item.currency_code,imageUrl:item.image_url,internalSku:item.internal_sku_code?{code:item.internal_sku_code,productName:item.internal_product_name}:null }))
    return { order: { ...this.dto({...row,items:detailItems}), items: detailItems, statusEvents: events.rows.map(event => ({ id:event.id,fromRawStatus:event.from_raw_status,fromRawSubstatus:event.from_raw_substatus,fromNormalizedStatus:event.from_normalized_status,toRawStatus:event.to_raw_status,toRawSubstatus:event.to_raw_substatus,toNormalizedStatus:event.to_normalized_status,transitionKind:event.transition_kind,isRegression:event.is_regression,source:event.source,sourceUpdatedAt:event.source_updated_at,observedAt:event.observed_at,createdAt:event.created_at,syncRunId:event.sync_run_id })) } }
  }

  /** 返回当前组织与店铺中可打印的最小候选信息，不读取买家或配送地址字段。 */
  async labelCandidates(userId: string, organizationId: string, accountId: string) {
    await this.requireAccount(userId, organizationId, accountId)
    const where = `p.organization_id=$1 and p.channel_account_id=$2 and p.fulfillment_scheme='fbs' and ${effectiveOrderStatus}='awaiting_deliver'`
    const count = await this.database.query<{ count: number }>(
      `select count(*)::int count from sellyond.channel_order_postings p where ${where}`,
      [organizationId, accountId],
    )
    const totalCount = Number(count.rows[0]?.count ?? 0)
    if (totalCount > 10_000) throw new AppError('ozon_package_label_candidate_limit', 413)
    const result = await this.database.query(
      `select p.posting_number, p.shipment_date,
              (select i.name from sellyond.channel_order_items i
               where i.organization_id=p.organization_id and i.channel_account_id=p.channel_account_id
                 and i.posting_id=p.id order by i.line_number limit 1) as first_product_name
       from sellyond.channel_order_postings p
       where ${where}
       order by p.shipment_date asc nulls last, p.in_process_at desc nulls last, p.id
       limit 10000`,
      [organizationId, accountId],
    )
    return {
      candidates: result.rows.map((row) => ({
        postingNumber: safeOrderText(row.posting_number, 120),
        firstProductSummary: safeOrderText(row.first_product_name, 160),
        shipmentDate: row.shipment_date instanceof Date ? row.shipment_date.toISOString() : date(row.shipment_date),
      })).filter((row) => row.postingNumber !== null),
      totalCount,
    }
  }

  /** 校验整批货件仍属于当前组织、店铺且处于待发运后，再调用 Ozon 并写最小审计。 */
  async printLabels(userId: string, organizationId: string, accountId: string, postingNumbers: string[]): Promise<OzonPackageLabels> {
    await this.requireAccount(userId, organizationId, accountId)
    if (!Array.isArray(postingNumbers) || postingNumbers.length < 1 || postingNumbers.length > 20
      || postingNumbers.some((value) => typeof value !== 'string' || value.length < 1 || value.length > 120 || hasControlCharacter(value))
      || new Set(postingNumbers).size !== postingNumbers.length) {
      throw new AppError('ozon_package_label_invalid_input', 400)
    }
    const current = await this.database.query<{ posting_number: string }>(
      `select p.posting_number from sellyond.channel_order_postings p
       where p.organization_id=$1 and p.channel_account_id=$2 and p.fulfillment_scheme='fbs'
         and ${effectiveOrderStatus}='awaiting_deliver' and p.posting_number=any($3::text[])`,
      [organizationId, accountId, postingNumbers],
    )
    if (current.rows.length !== postingNumbers.length) throw new AppError('not_found', 404)

    const batchId = randomUUID()
    try {
      const labels = await this.credentials.withAccountCredentials(
        userId, organizationId, accountId, 'read', async (credential) => {
          if (!credential) throw new AppError('channel_credential_storage_unavailable', 503)
          // 只记录端点、HTTP 状态、content-type、JSON 顶层键、任务状态码与 file_url 是否存在，
          // 不记录 file_url、签名、文件名、货件号或上游响应正文，便于复盘而不扩散凭证/链接。
          return this.ozon.packageLabels(credential, postingNumbers, {
            onDiagnostic: (diagnostic) => console.info('[ozon_label_diagnostic]', diagnostic),
          })
        },
      )
      await this.writeLabelPrintAudit(organizationId, accountId, userId, postingNumbers, batchId, 'success', null)
      return labels
    } catch (error) {
      const safeError = error instanceof AppError ? error : new AppError('channel_ozon_unavailable', 503)
      await this.writeLabelPrintAudit(
        organizationId, accountId, userId, postingNumbers, batchId, 'failed', this.labelErrorCategory(safeError),
      )
      throw safeError
    }
  }

  /** 审计写入故障不得中断标签返回；日志只留下固定数据库错误码，不含货件号或标签数据。 */
  private async writeLabelPrintAudit(
    organizationId: string,
    accountId: string,
    actorId: string,
    postingNumbers: string[],
    batchId: string,
    outcome: 'success' | 'failed',
    errorCategory: string | null,
  ) {
    try {
      await this.database.query(
        `insert into sellyond.channel_order_label_print_logs
           (organization_id, channel_account_id, actor_id, posting_number, batch_id, outcome, error_category)
         select $1, $2, $3, posting_number, $5, $6, $7
         from unnest($4::text[]) as rows(posting_number)`,
        [organizationId, accountId, actorId, postingNumbers, batchId, outcome, errorCategory],
      )
    } catch (error) {
      const code = error !== null && typeof error === 'object' && 'code' in error
        && typeof error.code === 'string' && /^[0-9A-Z]{1,8}$/.test(error.code) ? error.code : 'unknown'
      console.warn('[ozon_label_print_audit_failed]', { code })
    }
  }

  private labelErrorCategory(error: AppError) {
    if (error.code.includes('not_ready') || error.code.includes('pending')) return 'not_ready'
    if (error.code.includes('credential') || error.code.includes('permission') || error.code === 'not_authorized') return 'forbidden'
    if (error.code.includes('rate_limited')) return 'rate_limited'
    if (error.code.includes('timeout')) return 'timeout'
    if (error.code.includes('invalid_input') || error.code === 'ozon_package_label_status_invalid') return 'invalid_posting'
    return 'unavailable'
  }

  async sync(userId: string, organizationId: string, accountId: string, idempotencyKey: string, days: number) {
    await this.requireAccount(userId, organizationId, accountId)
    if (!/^[\x21-\x7e]{1,200}$/.test(idempotencyKey) || ![7,30,90,180,365].includes(days)) throw new AppError('ozon_orders_invalid_input',400)
    const now = new Date(), since = new Date(now.getTime()-days*86400000)
    const run = await this.database.transaction(async client => {
      const existing = await client.query(`select id,status,page_count,item_count from sellyond.channel_order_sync_runs where organization_id=$1 and channel_account_id=$2 and idempotency_key=$3`,[organizationId,accountId,idempotencyKey])
      if (existing.rows[0]) return { ...existing.rows[0], created:false }
      const inserted = await client.query(`insert into sellyond.channel_order_sync_runs(organization_id,channel_account_id,idempotency_key,window_since,window_to,last_actor_id) values($1,$2,$3,$4,$5,$6) returning id,status,page_count,item_count`,[organizationId,accountId,idempotencyKey,since.toISOString(),now.toISOString(),userId])
      return { ...inserted.rows[0]!, created:true }
    }).catch(error => { if ((error as {code?:string}).code==='23505') throw new AppError('ozon_orders_sync_in_progress',409); throw error }) as { id:string; status:string; page_count:number; item_count:number; created:boolean }
    if (run.created) setTimeout(() => { void this.executeSync(userId,organizationId,accountId,String(run.id),since.toISOString(),now.toISOString()).catch(error => console.error('Ozon order sync runner stopped',error instanceof AppError?error.code:'unexpected')) },0)
    return { runId:run.id,status:run.status,pageCount:run.page_count,itemCount:run.item_count }
  }

  async run(userId: string, organizationId: string, runId: string) {
    await this.capabilities.require(userId,organizationId,'sales.view')
    const result = await this.database.query(`select id,status,page_count,item_count,error_category,window_since,window_to,completed_at from sellyond.channel_order_sync_runs where organization_id=$1 and id=$2`,[organizationId,runId])
    if (!result.rows[0]) throw new AppError('not_found',404)
    return { run:result.rows[0] }
  }

  private dto(row: Obj) {
    const rawStatus = String(row.raw_status), normalizedStatus = normalizeOrderStatus(rawStatus, row.raw_substatus)
    // JSONB 聚合会把 PostgreSQL numeric 解码成 JS number；金额字段统一校验为十进制字符串。
    const items = Array.isArray(row.items) ? row.items.map(value=>{const item=object(value);return {...item,price:safeOrderDecimal(item.price)}}) : []
    const cancellation = normalizeCancellationStage(normalizedStatus,row.cancelled_after_ship)
    // 存量订单可能没有顶层金额；按订单行的精确十进制金额补齐，并保留不同币种的独立合计。
    const calculatedAmounts=sumOrderProductsByCurrency(items.map((item:Obj)=>({price:item.price,quantity:item.quantity,currencyCode:item.currencyCode})))
    const productsAmounts=row.products_amount===null||row.products_amount===undefined?calculatedAmounts:[]
    const singleFallback=productsAmounts.length===1?productsAmounts[0]:null
    // 旧 jsonb 行可能把金额保存为 JSON number；DTO 统一回传经过校验的十进制字符串。
    const financialData={products:safeArray(object(row.financial_data).products,100).map(value=>{const product=object(value);return {commissionAmount:safeOrderDecimal(product.commissionAmount??product.commission_amount),currencyCode:safeOrderText(product.currencyCode??product.currency_code,3)}})}
    return { id:row.id,postingNumber:row.posting_number,orderId:row.order_id,orderNumber:row.order_number,fulfillmentScheme:row.fulfillment_scheme,fulfillmentSubtype:row.fulfillment_subtype,deliveryMethod:row.delivery_method,trackingNumber:row.tracking_number,destinationCity:row.destination_city,tplIntegrationType:row.tpl_integration_type,tplProviderId:row.tpl_provider_id,tplProviderName:row.tpl_provider_name,warehouseId:row.warehouse_id,warehouseName:row.warehouse_name,rawStatus,rawSubstatus:row.raw_substatus,normalizedStatus,availableActions:row.available_actions,observedAt:row.observed_at,sourceUpdatedAt:row.source_updated_at,statusReconciliation:row.status_reconciliation,shipmentDate:row.shipment_date,inProcessAt:row.in_process_at,deliveringDate:row.delivering_date,estimatedDeliveryFrom:row.estimated_delivery_from,estimatedDeliveryTo:row.estimated_delivery_to,currencyCode:row.currency_code??singleFallback?.currencyCode??null,productsAmount:row.products_amount??singleFallback?.amount??null,productsAmounts:productsAmounts.length>1?productsAmounts:[],items,cancellationStage:cancellation,cancelReasonId:safeOrderIdentifier(row.cancel_reason_id,80),cancellationType:row.cancellation_type,cancellationInitiator:row.cancellation_initiator,affectCancellationRating:row.affect_cancellation_rating,requirements:sanitizeOrderRequirements(row.requirements),barcodes:sanitizeOrderBarcodes(row.barcodes),packages:sanitizeOrderPackages(row.packages),financialData}
  }

  private async requireAccount(userId: string, organizationId: string, accountId: string) {
    await this.capabilities.require(userId,organizationId,'sales.view')
    const result = await this.database.query(`select id from sellyond.channel_accounts where organization_id=$1 and id=$2 and platform_type='ozon' and status='active'`,[organizationId,accountId])
    if (!result.rowCount) throw new AppError('not_found',404)
  }

  private async executeSync(userId:string|null,organizationId:string,accountId:string,runId:string,since:string,to:string,triggerSource:'manual'|'automatic'='manual',leaseOwner?:string,credentialVersion:string|null=null) {
    let failed=false, errorCategory:string|null=null, pageCount=0, total=0
    const processedPostings=new Set<string>()
    let leaseLost = false
    const leaseTimer = leaseOwner ? setInterval(() => {
      void this.database.query(`update sellyond.channel_order_sync_runs set lease_expires_at=now()+interval '60 seconds',updated_at=now() where id=$1 and status='running' and lease_owner=$2 and lease_expires_at>now()`, [runId, leaseOwner])
        .then((result) => { if (!result.rowCount) leaseLost = true })
        .catch(() => { leaseLost = true })
    }, 20_000) : null
    leaseTimer?.unref()
    try {
      const runWithCredentials = triggerSource === 'automatic'
        ? (callback: (credential: {clientId:string;apiKey:string}|null) => Promise<void>) => this.credentials.withScheduledAccountCredentials(organizationId, accountId, callback)
        : (callback: (credential: {clientId:string;apiKey:string}|null) => Promise<void>) => this.credentials.withAccountCredentials(userId!,organizationId,accountId,'read',callback)
      await runWithCredentials(async credential => {
        if (!credential) throw new AppError('channel_credential_storage_unavailable',503)
        const withData={analytics_data:true,financial_data:true,barcodes:true,legal_info:false as const}
        const processPostings=async(postings:unknown[])=>{
          const confirmed:Array<{value:Obj;reconciliation:'confirmed'|'list_detail_disagree'|'detail_reread_confirmed'|'detail_conflict_retained';sourceUpdatedAt:string|null;preservePriorStatus:boolean}> = []
          for(const value of postings){
            if (leaseLost) throw new AppError('ozon_orders_lease_lost', 409)
            const summary=object(value),postingNumber=safeOrderText(summary.posting_number,120)
            if(!postingNumber||processedPostings.has(postingNumber))continue
            processedPostings.add(postingNumber)
            try{
              const detail=await this.confirmPosting(credential,organizationId,accountId,postingNumber,summary)
              if(detail.statusConflict){failed=true;errorCategory??='ozon_orders_status_conflict';if(!detail.hadPriorStatus)continue}
              confirmed.push(detail)
            }catch(error){
              if (error instanceof AppError && ['channel_ozon_credentials_rejected','channel_credential_storage_unavailable','channel_ozon_rate_limited','channel_ozon_unavailable','channel_ozon_timeout'].includes(error.code)) throw error
              failed=true;errorCategory??=error instanceof AppError?error.code:'ozon_orders_detail_unavailable'
            }
          }
          if(confirmed.length){await this.database.transaction(async client=>{
            if (leaseOwner) {
              const lease = await client.query(`select 1 from sellyond.channel_order_sync_runs where id=$1 and lease_owner=$2 and lease_expires_at>now() and status='running' for update`, [runId, leaseOwner])
              if (!lease.rowCount) throw new AppError('ozon_orders_lease_lost', 409)
              const currentCredential = await client.query<{ current_version: string | null }>(
                `select credentials.updated_at::text as current_version from sellyond.channel_order_sync_schedules schedule
                 join sellyond.channel_account_credentials credentials on credentials.organization_id=schedule.organization_id and credentials.channel_account_id=schedule.channel_account_id
                 where schedule.organization_id=$1 and schedule.channel_account_id=$2 and schedule.credential_version::text=$3 and credentials.updated_at::text=$3 for update of schedule`,
                [organizationId, accountId, credentialVersion],
              )
              if (!currentCredential.rowCount) throw new AppError('ozon_orders_credential_version_changed', 409)
              await client.query(`update sellyond.channel_order_sync_runs set lease_expires_at=now()+interval '60 seconds',updated_at=now() where id=$1 and lease_owner=$2`, [runId, leaseOwner])
            }
            for(const item of confirmed)await this.persistPosting(client,organizationId,accountId,userId,runId,item.value,item.reconciliation,item.sourceUpdatedAt,item.preservePriorStatus,triggerSource)
          });total+=confirmed.length}
        }
        const updateProgress=async(cursor:string,hasNext:boolean)=>{
          pageCount+=1
          const updated = await this.database.query(`update sellyond.channel_order_sync_runs set page_count=$3,item_count=$4,next_cursor=$5,has_next=$6,lease_expires_at=case when $7::text is null then lease_expires_at else now()+interval '60 seconds' end,updated_at=now() where organization_id=$1 and id=$2 and status='running' and ($7::text is null or (lease_owner=$7 and lease_expires_at>now()))`,[organizationId,runId,pageCount,total,cursor,hasNext,leaseOwner ?? null])
          if (leaseOwner && !updated.rowCount) throw new AppError('ozon_orders_lease_lost', 409)
        }
        // Ozon 文档允许的列表区间最长一年；90 天分段降低长区间请求失败风险，并严格限制在用户选定范围内。
        for(const window of splitOzonOrderDateWindow(since,to)){
          let cursor='',pages=0
          const historyCursors=new Set<string>()
          while(pages<1000){
            if(cursor&&historyCursors.has(cursor))throw new AppError('ozon_orders_pagination_invalid',503)
            if(cursor)historyCursors.add(cursor)
            const response=object(await this.ozon.listFbsPostings(credential,{filter:window,sort_dir:'ASC',cursor,limit:100,with:withData}))
            if(!Array.isArray(response.postings)||response.postings.length>100||typeof response.has_next!=='boolean')throw new AppError('ozon_orders_invalid_response',503)
            await processPostings(response.postings)
            const next=safeOrderText(response.cursor,500)??''
            await updateProgress(next,response.has_next)
            pages+=1
            if(!response.has_next)break
            if(!next||next===cursor)throw new AppError('ozon_orders_pagination_invalid',503)
            cursor=next
          }
        }
        if (triggerSource === 'automatic') return
        const fullHistoryStart=new Date(Date.parse(to)-365*86400000).toISOString()
        const queryFamilies=[
          {dateFilter:{cutoff_from:fullHistoryStart,cutoff_to:to},statuses:['awaiting_packaging','awaiting_registration','acceptance_in_progress','awaiting_approve','awaiting_deliver','arbitration','client_arbitration','not_accepted']},
          {dateFilter:{delivering_date_from:fullHistoryStart,delivering_date_to:to},statuses:['delivering','driver_pickup']},
        ] as const
        for(const family of queryFamilies){
          let cursor='',pages=0
          const cursors=new Set<string>()
          while(pages<1000){
            if(cursor&&cursors.has(cursor))throw new AppError('ozon_orders_pagination_invalid',503)
            if(cursor)cursors.add(cursor)
            const response=object(await this.ozon.listFbsUnfulfilled(credential,{sort_dir:'ASC',filter:{...family.dateFilter,statuses:[...family.statuses]},limit:100,cursor,with:withData}))
            if(!Array.isArray(response.postings)||response.postings.length>100||typeof response.has_next!=='boolean')throw new AppError('ozon_orders_invalid_response',503)
            await processPostings(response.postings)
            const next=safeOrderText(response.cursor,500)??''
            await updateProgress(next,response.has_next)
            pages+=1
            if(!response.has_next)break
            if(!next||next===cursor)throw new AppError('ozon_orders_pagination_invalid',503)
            cursor=next
          }
        }
      })
    }catch(error){failed=true;errorCategory??=error instanceof AppError?error.code:'ozon_orders_sync_failed'}
    if (leaseTimer) clearInterval(leaseTimer)
    const status = failed ? pageCount > 0 ? 'partial' : 'failed' : 'succeeded'
    const finalized = await this.database.query(`update sellyond.channel_order_sync_runs set status=$3,error_category=coalesce($4,error_category),completed_at=now(),updated_at=now(),lease_owner=null,lease_expires_at=null where organization_id=$1 and id=$2 and status='running' and ($5::text is null or (lease_owner=$5 and lease_expires_at>now()))`,[organizationId,runId,status,errorCategory,leaseOwner ?? null])
    if (!finalized.rowCount) return
    if (triggerSource === 'automatic') await this.finishAutomaticSchedule(organizationId, accountId, status, errorCategory, credentialVersion)
    else if (!failed) {
      const intervalHours = (await this.autoSyncSettings()).intervalHours
      await this.database.query(`update sellyond.channel_order_sync_schedules schedule set consecutive_failures=0,backoff_until=null,paused_reason=null,
        next_due_at=case when exists(select 1 from sellyond.platform_settings where key='ozon_order_sync_enabled' and value='true'::jsonb)
          and exists(select 1 from sellyond.organization_settings where organization_id=$1 and preferences->>'ozonOrderSyncEnabled'='true')
          then case when schedule.next_due_at is null then now()+($3::int*interval '1 hour') else schedule.next_due_at end else null end,updated_at=now()
        where schedule.organization_id=$1 and schedule.channel_account_id=$2`, [organizationId, accountId, intervalHours])
    }
  }

  private async confirmPosting(credential:{clientId:string;apiKey:string},organizationId:string,accountId:string,postingNumber:string,candidate:Obj) {
    const unwrap=(value:unknown)=>{const root=object(value);return object(root.result&&typeof root.result==='object'?root.result:root)}
    const first=unwrap(await this.ozon.getFbsPosting(credential,postingNumber))
    const candidateStatus=safeOrderText(candidate.status,100),candidateSubstatus=safeOrderText(candidate.substatus,100)
    const firstStatus=safeOrderText(first.status,100)??'unknown',firstSubstatus=safeOrderText(first.substatus,100),firstAt=date(first.status_updated_at??first.updated_at)
    const disagrees=candidateStatus!==null&&(candidateStatus!==firstStatus||candidateSubstatus!==firstSubstatus)
    const old=await this.database.query<{raw_status:string;raw_substatus:string|null;normalized_status:string;source_updated_at:Date|string|null}>('select raw_status,raw_substatus,normalized_status,source_updated_at from sellyond.channel_order_postings where organization_id=$1 and channel_account_id=$2 and posting_number=$3',[organizationId,accountId,postingNumber])
    const prior=old.rows[0]
    const isRegression=prior&&classifyOrderTransition({rawStatus:prior.raw_status,rawSubstatus:prior.raw_substatus,normalizedStatus:normalizeOrderStatus(prior.raw_status,prior.raw_substatus)},{rawStatus:firstStatus,rawSubstatus:firstSubstatus,normalizedStatus:normalizeOrderStatus(firstStatus,firstSubstatus)})?.isRegression
    const candidateSourceUpdatedAt=date(candidate.status_updated_at??candidate.updated_at)
    if(disagrees||isRegression){
      const reread=unwrap(await this.ozon.getFbsPosting(credential,postingNumber))
      const secondStatus=safeOrderText(reread.status,100)??'unknown',secondSubstatus=safeOrderText(reread.substatus,100),secondAt=date(reread.status_updated_at??reread.updated_at)
      const resolution=resolvePostingDetailReads({rawStatus:firstStatus,rawSubstatus:firstSubstatus,sourceUpdatedAt:firstAt},{rawStatus:secondStatus,rawSubstatus:secondSubstatus,sourceUpdatedAt:secondAt})
      if(resolution.conflict)return {value:first,reconciliation:'detail_conflict_retained' as const,sourceUpdatedAt:prior?.source_updated_at?date(String(prior.source_updated_at)):null,preservePriorStatus:true,statusConflict:true,hadPriorStatus:Boolean(prior)}
      const selected=resolution.selected==='second'?reread:first
      const sourceUpdatedAt=resolution.selected==='second'?secondAt:firstAt
      return {value:selected,reconciliation:'detail_reread_confirmed' as const,sourceUpdatedAt,preservePriorStatus:false,statusConflict:false,hadPriorStatus:Boolean(prior)}
    }
    return {value:first,reconciliation:'confirmed' as const,sourceUpdatedAt:firstAt??candidateSourceUpdatedAt,preservePriorStatus:false,statusConflict:false,hadPriorStatus:Boolean(prior)}
  }

  private async persistPosting(client:Queryable,organizationId:string,accountId:string,actorId:string|null,runId:string,root:Obj,reconciliation:'confirmed'|'list_detail_disagree'|'detail_reread_confirmed'|'detail_conflict_retained'='confirmed',confirmedSourceUpdatedAt:string|null=null,preservePriorStatus=false,triggerSource:'manual'|'automatic'='manual') {
    const result=object(root.result && typeof root.result==='object'?root.result:root), postingNumber=safeOrderText(result.posting_number,120)
    if(!postingNumber)return
    const rawStatus=safeOrderText(result.status,100)??'unknown', rawSubstatus=safeOrderText(result.substatus,100), observedAt=new Date().toISOString()
    const delivery=object(result.delivery_method), analytics=object(result.analytics_data), cancellation=object(result.cancellation), products=safeArray(result.products,100)
    const tpl=safeOrderText(result.tpl_integration_type,60), fulfillment=classifyFulfillmentIntegration(tpl), providerId=textId(delivery.tpl_provider_id??analytics.tpl_provider_id), provider=safeOrderText(delivery.tpl_provider??analytics.tpl_provider,160)
    const cancelledAfterShip=typeof cancellation.cancelled_after_ship==='boolean'?cancellation.cancelled_after_ship:null
    const cancellationType=normalParty(cancellation.cancellation_type), initiator=normalParty(cancellation.cancellation_initiator)
    const requirements=sanitizeOrderRequirements(result.requirements), packages=sanitizeOrderPackages(result.packages), barcodes=sanitizeOrderBarcodes(result.barcodes)
    if(!Array.isArray(result.products)||result.products.length>100)throw new AppError('ozon_orders_invalid_response',503)
    const actions=safeArray(result.available_actions,50).filter((value):value is string=>typeof value==='string'&&allowedActions.has(value))
    const amountByCurrency=sumOrderProductsByCurrency(products.map(value=>{const item=object(value),price=object(item.price);return {price:price.amount??item.price,quantity:item.quantity,currencyCode:price.currency??item.currency_code}}))
    const storedProductsAmount=safeOrderDecimal(result.products_amount)??(amountByCurrency.length===1?amountByCurrency[0]!.amount:null)
    const storedCurrency=safeOrderText(object(object(products[0]).price).currency??object(products[0]).currency_code,3)??(amountByCurrency.length===1?amountByCurrency[0]!.currencyCode:null)
    const estimatedDeliveryFrom=date(analytics.delivery_date_begin??analytics.client_delivery_date_begin)
    const estimatedDeliveryTo=date(analytics.delivery_date_end??analytics.client_delivery_date_end)
    // 平台缺少状态变更时间时保持 null；in_process_at 是处理时间，不能冒充状态发生时间。
    const eventDate=date(result.status_updated_at??result.updated_at)??confirmedSourceUpdatedAt
      const old=await client.query(`select id,raw_status,raw_substatus,normalized_status,source_updated_at from sellyond.channel_order_postings where organization_id=$1 and channel_account_id=$2 and posting_number=$3 for update`,[organizationId,accountId,postingNumber])
      // A list page is only a candidate. For status confirmation use detail; if its timestamp is older than our current evidence, reread once and retain the old value on continued disagreement.
      const prior=old.rows[0]
      if(preservePriorStatus){
        if(!prior)return
        await client.query(`update sellyond.channel_order_postings set status_reconciliation='detail_conflict_retained',observed_at=now(),updated_at=now() where organization_id=$1 and channel_account_id=$2 and id=$3`,[organizationId,accountId,prior.id])
        return
      }
      let acceptedStatus=rawStatus,acceptedSubstatus=rawSubstatus,sourceTime=eventDate,acceptedReconciliation:'confirmed'|'list_detail_disagree'|'detail_reread_confirmed'|'stale_retained'|'detail_conflict_retained'=reconciliation
      if(!sourceTime&&prior?.source_updated_at&&prior.raw_status===acceptedStatus&&prior.raw_substatus===acceptedSubstatus)sourceTime=prior.source_updated_at as string
      if(prior?.source_updated_at&&sourceTime&&new Date(sourceTime)<new Date(prior.source_updated_at)) { acceptedStatus=String(prior.raw_status);acceptedSubstatus=prior.raw_substatus as string|null;sourceTime=prior.source_updated_at as string;acceptedReconciliation='stale_retained' }
      const normalizedAccepted=normalizeOrderStatus(acceptedStatus,acceptedSubstatus)
      const inserted=await client.query(`insert into sellyond.channel_order_postings(organization_id,channel_account_id,posting_number,order_id,order_number,fulfillment_scheme,fulfillment_subtype,delivery_method,tpl_integration_type,tpl_provider_id,tpl_provider_name,warehouse_id,warehouse_name,cancelled_after_ship,cancel_reason_id,cancellation_type,cancellation_initiator,affect_cancellation_rating,raw_status,raw_substatus,normalized_status,available_actions,currency_code,products_amount,financial_data,created_at_platform,in_process_at,shipment_date,delivering_date,requirements,packages,barcodes,source_api_version,status_reconciliation,source_updated_at,observed_at,last_actor_id,tracking_number,destination_city,estimated_delivery_from,estimated_delivery_to)
        values($1,$2,$3,$4,$5,$37,$38,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,'/v4/posting/fbs/list+/v3/posting/fbs/get',$36,$31::timestamptz,$32::timestamptz,$33,$34,$35,$39::timestamptz,$40::timestamptz)
        on conflict(organization_id,channel_account_id,posting_number) do update set fulfillment_scheme=$37,fulfillment_subtype=$38,order_id=excluded.order_id,order_number=excluded.order_number,delivery_method=excluded.delivery_method,tracking_number=$34,destination_city=$35,tpl_integration_type=excluded.tpl_integration_type,tpl_provider_id=excluded.tpl_provider_id,tpl_provider_name=excluded.tpl_provider_name,warehouse_id=excluded.warehouse_id,warehouse_name=excluded.warehouse_name,cancelled_after_ship=excluded.cancelled_after_ship,cancel_reason_id=excluded.cancel_reason_id,cancellation_type=excluded.cancellation_type,cancellation_initiator=excluded.cancellation_initiator,affect_cancellation_rating=excluded.affect_cancellation_rating,raw_status=$17,raw_substatus=$18,normalized_status=$19,available_actions=excluded.available_actions,currency_code=excluded.currency_code,products_amount=excluded.products_amount,financial_data=excluded.financial_data,created_at_platform=excluded.created_at_platform,in_process_at=excluded.in_process_at,shipment_date=excluded.shipment_date,delivering_date=coalesce(channel_order_postings.delivering_date,excluded.delivering_date),estimated_delivery_from=excluded.estimated_delivery_from,estimated_delivery_to=excluded.estimated_delivery_to,requirements=excluded.requirements,packages=excluded.packages,barcodes=excluded.barcodes,status_reconciliation=$36,source_updated_at=$31::timestamptz,observed_at=$32::timestamptz,last_actor_id=$33,updated_at=now() returning id`,
        [organizationId,accountId,postingNumber,textId(result.order_id),safeOrderText(result.order_number,120),safeOrderText(delivery.name,240),tpl,providerId,provider,textId(delivery.warehouse_id),safeOrderText(delivery.warehouse,240),cancelledAfterShip,safeOrderIdentifier(cancellation.cancel_reason_id,80),cancellationType,initiator,typeof cancellation.affect_cancellation_rating==='boolean'?cancellation.affect_cancellation_rating:null,acceptedStatus,acceptedSubstatus,normalizedAccepted,JSON.stringify(actions),storedCurrency,storedProductsAmount,JSON.stringify({products:safeArray(object(result.financial_data).products,100).map(value=>{const p=object(value);return {productId:textId(p.product_id),quantity:p.quantity,price:safeOrderDecimal(p.price),currencyCode:safeOrderText(p.currency_code,3),commissionAmount:safeOrderDecimal(p.commission_amount)}})}),date(result.created_at),date(result.in_process_at),date(result.shipment_date),date(result.delivering_date),JSON.stringify(requirements),JSON.stringify(packages),JSON.stringify(barcodes),sourceTime,observedAt,actorId,safeOrderText(result.tracking_number,120),safeOrderText(analytics.city,120),acceptedReconciliation,fulfillment.scheme,fulfillment.subtype,estimatedDeliveryFrom,estimatedDeliveryTo])
      const postingId=inserted.rows[0]!.id
      const priorNormalized=prior?normalizeOrderStatus(prior.raw_status,prior.raw_substatus):null
      const transition=classifyOrderTransition(prior?{rawStatus:String(prior.raw_status),rawSubstatus:prior.raw_substatus as string|null,normalizedStatus:priorNormalized!}:null,{rawStatus:acceptedStatus,rawSubstatus:acceptedSubstatus,normalizedStatus:normalizedAccepted})
      if(transition) await client.query(`insert into sellyond.channel_order_status_events(organization_id,channel_account_id,posting_id,from_raw_status,from_raw_substatus,from_normalized_status,to_raw_status,to_raw_substatus,to_normalized_status,transition_kind,is_regression,source,sync_run_id,source_updated_at,observed_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,[organizationId,accountId,postingId,prior?.raw_status??null,prior?.raw_substatus??null,priorNormalized,acceptedStatus,acceptedSubstatus,normalizedAccepted,transition.transitionKind,transition.isRegression,triggerSource === 'automatic' ? 'automatic_sync' : 'manual_sync',runId,sourceTime,observedAt])
      await client.query(`delete from sellyond.channel_order_items where organization_id=$1 and posting_id=$2`,[organizationId,postingId])
      for(let i=0;i<products.length;i++) {
        const item=object(products[i]), price=object(item.price)
        const name=safeOrderText(item.name,300), barcode=safeOrderText(item.barcode,100)
        if(!Number.isInteger(item.quantity)||Number(item.quantity)<1)throw new AppError('ozon_orders_invalid_response',503)
        const offerId=safeOrderText(item.offer_id,200),ozonSku=textId(item.sku)
        const matches=await client.query<{channel_listing_id:string;product_id:string;sku_id:string}>(`select distinct l.id as channel_listing_id,p.id as product_id,s.id as sku_id
          from sellyond.channel_listings l
          join sellyond.listing_components c on c.organization_id=l.organization_id and c.channel_listing_id=l.id and c.valid_to is null
          join sellyond.skus s on s.organization_id=c.organization_id and s.id=c.sku_id
          join sellyond.products p on p.organization_id=s.organization_id and p.id=s.product_id
          where l.organization_id=$1 and l.channel_account_id=$2 and l.status='active'
            and (($3::text is not null and l.external_listing_id=$3)
              or ($6::text is not null and l.external_product_id=$6)
              or exists(select 1 from sellyond.channel_listing_identifiers x where x.organization_id=l.organization_id and x.channel_account_id=l.channel_account_id and x.channel_listing_id=l.id and x.valid_to is null and x.identifier_type='channel_sku' and x.identifier_value=$4)
              or exists(select 1 from sellyond.channel_listing_identifiers x where x.organization_id=l.organization_id and x.channel_account_id=l.channel_account_id and x.channel_listing_id=l.id and x.valid_to is null and x.identifier_type='barcode' and x.identifier_value=$5))`,[organizationId,accountId,offerId,ozonSku,barcode,textId(item.product_id)])
        const local=uniqueLocalOrderListingMatch(matches.rows.map(match=>({channelListingId:match.channel_listing_id,productId:match.product_id,skuId:match.sku_id})))
        const imageListingId=local?.channelListingId??null
        const image=await client.query<{image_url:string|null}>(`select coalesce(details.primary_image_url,details.image_urls->>0) image_url from sellyond.channel_listing_current_details details join sellyond.channel_listings image_listing on image_listing.organization_id=details.organization_id and image_listing.channel_account_id=details.channel_account_id and image_listing.id=details.channel_listing_id where details.organization_id=$1 and details.channel_account_id=$2 and (image_listing.id=$3 or (image_listing.status='active' and (image_listing.external_listing_id=$4 or exists(select 1 from sellyond.channel_listing_identifiers x where x.organization_id=$1 and x.channel_account_id=$2 and x.channel_listing_id=image_listing.id and x.valid_to is null and x.identifier_type='channel_sku' and x.identifier_value=$5)) and (select count(distinct candidate.id) from sellyond.channel_listings candidate where candidate.organization_id=$1 and candidate.channel_account_id=$2 and candidate.status='active' and (candidate.external_listing_id=$4 or exists(select 1 from sellyond.channel_listing_identifiers x where x.organization_id=$1 and x.channel_account_id=$2 and x.channel_listing_id=candidate.id and x.valid_to is null and x.identifier_type='channel_sku' and x.identifier_value=$5)))=1)) limit 1`,[organizationId,accountId,imageListingId,offerId,ozonSku])
        await client.query(`insert into sellyond.channel_order_items(organization_id,channel_account_id,posting_id,line_number,channel_listing_id,product_id,sku_id,external_product_id,offer_id,ozon_sku,barcode,name,image_url,quantity,unit_price,currency_code,product_snapshot) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,[organizationId,accountId,postingId,i,local?.channelListingId??null,local?.productId??null,local?.skuId??null,textId(item.product_id),offerId,ozonSku,barcode,name,image.rows[0]?.image_url??null,item.quantity,safeOrderDecimal(price.amount??item.price),safeOrderText(price.currency??item.currency_code,3),JSON.stringify({mandatoryMarkRequired:safeArray(object(result.requirements).products_requiring_mandatory_mark,100).includes(item.sku),externalProductId:textId(item.product_id)})])
      }
  }
}
