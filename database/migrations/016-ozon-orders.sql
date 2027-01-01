-- Ozon FBS/rFBS 订单快照、同步运行和不可变状态事件；仅由负责人审阅后手工执行。
-- 不在 Agent 任务中连接数据库或执行此迁移。

begin;

do $$
begin
  if to_regclass('sellyond.channel_accounts') is null
    or to_regclass('sellyond.channel_listings') is null
    or to_regclass('sellyond.channel_listing_identifiers') is null
    or to_regclass('sellyond.listing_components') is null
    or to_regclass('sellyond.products') is null
    or to_regclass('sellyond.skus') is null
    or to_regclass('sellyond.organization_audit_events') is null then
    raise exception '请先确认 SellYond 渠道账户、商品映射与审计 schema 已按流程创建';
  end if;
end;
$$;

create unique index if not exists channel_listings_account_identity_uidx
  on sellyond.channel_listings(id,organization_id,channel_account_id);

create table if not exists sellyond.channel_order_postings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references sellyond.organizations(id) on delete restrict,
  channel_account_id uuid not null,
  posting_number text not null,
  order_id text,
  order_number text,
  fulfillment_scheme text not null default 'fbs',
  fulfillment_subtype text not null default 'unknown',
  delivery_method text,
  tracking_number text,
  destination_city text,
  tpl_integration_type text,
  tpl_provider_id text,
  tpl_provider_name text,
  cancelled_after_ship boolean,
  cancel_reason_id text,
  cancel_reason text,
  cancellation_type text not null default 'unknown',
  cancellation_initiator text not null default 'unknown',
  affect_cancellation_rating boolean,
  warehouse_id text,
  warehouse_name text,
  raw_status text not null,
  raw_substatus text,
  normalized_status text not null,
  available_actions jsonb not null default '[]'::jsonb,
  currency_code text,
  products_amount numeric(20,6),
  financial_data jsonb not null default '{}'::jsonb,
  created_at_platform timestamptz,
  in_process_at timestamptz,
  shipment_date timestamptz,
  delivering_date timestamptz,
  requirements jsonb,
  packages jsonb,
  barcodes jsonb,
  source_api_version text not null,
  status_reconciliation text not null default 'confirmed',
  source_updated_at timestamptz,
  observed_at timestamptz not null,
  last_actor_id uuid references sellyond.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint channel_order_postings_identity_unique unique(organization_id, channel_account_id, posting_number),
  constraint channel_order_postings_tenant_identity_unique unique(id, organization_id, channel_account_id),
  constraint channel_order_postings_account_fk foreign key(channel_account_id, organization_id) references sellyond.channel_accounts(id, organization_id) on delete restrict,
  constraint channel_order_postings_scheme_check check(fulfillment_scheme in ('fbs','rfbs')),
  constraint channel_order_postings_subtype_check check(fulfillment_subtype in ('ozon','non_integrated','3pl_tracking','aggregator','hybrid','unknown')),
  constraint channel_order_postings_reconciliation_check check(status_reconciliation in ('confirmed','list_detail_disagree','detail_reread_confirmed','stale_retained','detail_conflict_retained')),
  constraint channel_order_postings_json_check check(jsonb_typeof(available_actions)='array' and jsonb_typeof(financial_data)='object'),
  constraint channel_order_postings_cancellation_check check(cancellation_type in ('client','seller','ozon','unknown') and cancellation_initiator in ('client','seller','ozon','unknown')),
  constraint channel_order_postings_cancel_reason_null_check check(cancel_reason is null),
  constraint channel_order_postings_delivery_text_check check((tracking_number is null or char_length(tracking_number)<=120) and (destination_city is null or char_length(destination_city)<=120))
);

-- Clear any legacy free-text cancellation payload before enforcing the null-only column invariant.
update sellyond.channel_order_postings set cancel_reason=null where cancel_reason is not null;
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid='sellyond.channel_order_postings'::regclass and conname='channel_order_postings_cancel_reason_null_check') then
    alter table sellyond.channel_order_postings add constraint channel_order_postings_cancel_reason_null_check check(cancel_reason is null);
  end if;
end;
$$;

create table if not exists sellyond.channel_order_items (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  channel_account_id uuid not null,
  posting_id uuid not null,
  channel_listing_id uuid,
  product_id uuid,
  sku_id uuid,
  line_number integer not null,
  external_product_id text,
  offer_id text,
  ozon_sku text,
  barcode text,
  name text,
  image_url text,
  quantity integer not null,
  unit_price numeric(20,6),
  currency_code text,
  product_snapshot jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint channel_order_items_identity_unique unique(organization_id, posting_id, line_number),
  constraint channel_order_items_posting_fk foreign key(posting_id, organization_id, channel_account_id) references sellyond.channel_order_postings(id, organization_id, channel_account_id) on delete restrict,
  constraint channel_order_items_listing_fk foreign key(channel_listing_id, organization_id, channel_account_id) references sellyond.channel_listings(id, organization_id, channel_account_id) on delete restrict,
  constraint channel_order_items_product_fk foreign key(organization_id, product_id) references sellyond.products(organization_id, id) on delete restrict,
  constraint channel_order_items_sku_fk foreign key(organization_id, sku_id) references sellyond.skus(organization_id, id) on delete restrict,
  constraint channel_order_items_local_mapping_check check((channel_listing_id is null and product_id is null and sku_id is null) or (channel_listing_id is not null and product_id is not null and sku_id is not null)),
  constraint channel_order_items_quantity_check check(quantity > 0),
  constraint channel_order_items_snapshot_check check(jsonb_typeof(product_snapshot)='object')
);

create table if not exists sellyond.channel_order_sync_runs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references sellyond.organizations(id) on delete restrict,
  channel_account_id uuid not null,
  idempotency_key text not null,
  status text not null default 'running',
  window_since timestamptz not null,
  window_to timestamptz not null,
  next_cursor text not null default '',
  has_next boolean not null default false,
  page_count integer not null default 0,
  item_count integer not null default 0,
  last_actor_id uuid references sellyond.users(id) on delete restrict,
  error_category text,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint channel_order_sync_runs_account_fk foreign key(channel_account_id, organization_id) references sellyond.channel_accounts(id, organization_id) on delete restrict,
  constraint channel_order_sync_runs_tenant_identity_unique unique(id, organization_id, channel_account_id),
  constraint channel_order_sync_runs_idempotency_unique unique(organization_id, channel_account_id, idempotency_key),
  constraint channel_order_sync_runs_status_check check(status in ('running','succeeded','partial','failed')),
  constraint channel_order_sync_runs_key_check check(char_length(idempotency_key) between 1 and 200),
  constraint channel_order_sync_runs_window_check check(window_to > window_since and window_to <= window_since + interval '365 days'),
  constraint channel_order_sync_runs_counts_check check(page_count >= 0 and item_count >= 0)
);

create unique index if not exists channel_order_sync_runs_one_running_uidx on sellyond.channel_order_sync_runs(organization_id, channel_account_id) where status='running';
create index if not exists channel_order_postings_account_status_idx on sellyond.channel_order_postings(organization_id, channel_account_id, normalized_status, in_process_at desc);
create index if not exists channel_order_postings_search_idx on sellyond.channel_order_postings(organization_id, channel_account_id, posting_number, order_number);
create index if not exists channel_order_postings_reconciliation_idx on sellyond.channel_order_postings(organization_id, channel_account_id, status_reconciliation, observed_at desc);
create index if not exists channel_order_items_posting_idx on sellyond.channel_order_items(organization_id, posting_id, line_number);
create index if not exists channel_order_items_local_listing_idx on sellyond.channel_order_items(organization_id, channel_account_id, channel_listing_id) where channel_listing_id is not null;
create index if not exists channel_order_sync_runs_recent_idx on sellyond.channel_order_sync_runs(organization_id, channel_account_id, started_at desc);

create table if not exists sellyond.channel_order_status_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  channel_account_id uuid not null,
  posting_id uuid not null,
  from_raw_status text,
  from_raw_substatus text,
  from_normalized_status text,
  to_raw_status text not null,
  to_raw_substatus text,
  to_normalized_status text not null,
  transition_kind text not null,
  is_regression boolean not null default false,
  source text not null default 'manual_sync',
  sync_run_id uuid not null,
  source_updated_at timestamptz,
  observed_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint channel_order_status_events_posting_fk foreign key(posting_id, organization_id, channel_account_id) references sellyond.channel_order_postings(id, organization_id, channel_account_id) on delete restrict,
  constraint channel_order_status_events_run_fk foreign key(sync_run_id, organization_id, channel_account_id) references sellyond.channel_order_sync_runs(id, organization_id, channel_account_id) on delete restrict,
  constraint channel_order_status_events_transition_check check(transition_kind in ('initial','forward','backward_regression','other')),
  constraint channel_order_status_events_source_check check(source='manual_sync'),
  constraint channel_order_status_events_regression_check check(is_regression=(transition_kind='backward_regression'))
);

-- Recheck tenant-scoped foreign keys explicitly so a partially restored schema can safely resume.
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid='sellyond.channel_order_postings'::regclass and conname='channel_order_postings_account_fk') then
    alter table sellyond.channel_order_postings add constraint channel_order_postings_account_fk foreign key(channel_account_id,organization_id) references sellyond.channel_accounts(id,organization_id) on delete restrict;
  end if;
  if not exists (select 1 from pg_constraint where conrelid='sellyond.channel_order_items'::regclass and conname='channel_order_items_posting_fk') then
    alter table sellyond.channel_order_items add constraint channel_order_items_posting_fk foreign key(posting_id,organization_id,channel_account_id) references sellyond.channel_order_postings(id,organization_id,channel_account_id) on delete restrict;
  end if;
  if not exists (select 1 from pg_constraint where conrelid='sellyond.channel_order_items'::regclass and conname='channel_order_items_listing_fk') then
    alter table sellyond.channel_order_items add constraint channel_order_items_listing_fk foreign key(channel_listing_id,organization_id,channel_account_id) references sellyond.channel_listings(id,organization_id,channel_account_id) on delete restrict;
  end if;
  if not exists (select 1 from pg_constraint where conrelid='sellyond.channel_order_items'::regclass and conname='channel_order_items_product_fk') then
    alter table sellyond.channel_order_items add constraint channel_order_items_product_fk foreign key(organization_id,product_id) references sellyond.products(organization_id,id) on delete restrict;
  end if;
  if not exists (select 1 from pg_constraint where conrelid='sellyond.channel_order_items'::regclass and conname='channel_order_items_sku_fk') then
    alter table sellyond.channel_order_items add constraint channel_order_items_sku_fk foreign key(organization_id,sku_id) references sellyond.skus(organization_id,id) on delete restrict;
  end if;
  if not exists (select 1 from pg_constraint where conrelid='sellyond.channel_order_sync_runs'::regclass and conname='channel_order_sync_runs_account_fk') then
    alter table sellyond.channel_order_sync_runs add constraint channel_order_sync_runs_account_fk foreign key(channel_account_id,organization_id) references sellyond.channel_accounts(id,organization_id) on delete restrict;
  end if;
  if not exists (select 1 from pg_constraint where conrelid='sellyond.channel_order_status_events'::regclass and conname='channel_order_status_events_posting_fk') then
    alter table sellyond.channel_order_status_events add constraint channel_order_status_events_posting_fk foreign key(posting_id,organization_id,channel_account_id) references sellyond.channel_order_postings(id,organization_id,channel_account_id) on delete restrict;
  end if;
  if not exists (select 1 from pg_constraint where conrelid='sellyond.channel_order_status_events'::regclass and conname='channel_order_status_events_run_fk') then
    alter table sellyond.channel_order_status_events add constraint channel_order_status_events_run_fk foreign key(sync_run_id,organization_id,channel_account_id) references sellyond.channel_order_sync_runs(id,organization_id,channel_account_id) on delete restrict;
  end if;
end;
$$;

create index if not exists channel_order_status_events_timeline_idx on sellyond.channel_order_status_events(organization_id, posting_id, observed_at desc, created_at desc);

alter table sellyond.channel_order_postings enable row level security;
alter table sellyond.channel_order_items enable row level security;
alter table sellyond.channel_order_sync_runs enable row level security;
alter table sellyond.channel_order_status_events enable row level security;
revoke all on sellyond.channel_order_postings, sellyond.channel_order_items, sellyond.channel_order_sync_runs, sellyond.channel_order_status_events from public, anon, authenticated;

-- sales.view 上线；Member 的既有组织配置明确维持 false，不静默扩大授权。
update sellyond.capability_catalog set status='active',default_member_enabled=false,updated_at=now() where code='sales.view' and status='planned';
insert into sellyond.organization_role_capabilities(organization_id, role, capability_code, enabled, config_version)
select cfg.organization_id, roles.role, 'sales.view', case when roles.role='admin' then true else false end, cfg.config_version
from sellyond.organization_role_capability_configs cfg
cross join (values ('admin'),('member')) as roles(role)
on conflict(organization_id, role, capability_code) do nothing;

commit;
