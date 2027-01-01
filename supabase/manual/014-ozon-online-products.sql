-- Ozon 在线商品：组织私有清单快照、同步游标和单 SKU 映射约束。
-- 仅新增 SellYond 自有对象，不读取、修改或删除来源项目的 Ozon 选品表。
-- 项目所有者审阅后手工执行；Agent 不连接数据库或运行此脚本。
-- 前置：004-postgres-only-schema.sql、006-inventory-master-data.sql、013-ozon-channel-credentials.sql。

begin;

do $$
begin
  if to_regclass('sellyond.channel_accounts') is null
    or to_regclass('sellyond.channel_listings') is null
    or to_regclass('sellyond.listing_components') is null
    or to_regclass('sellyond.skus') is null
    or to_regclass('sellyond.organization_audit_events') is null then
    raise exception '请先确认 SellYond 渠道、商品主数据与审计 schema 已按流程创建';
  end if;

  if exists (
    select 1
    from sellyond.listing_components
    where valid_to is null
    group by organization_id, channel_listing_id
    having count(*) > 1
  ) then
    raise exception 'listing_components 存在一条 Listing 多个有效 SKU；请先人工审阅历史数据后重试';
  end if;
end;
$$;

-- 单 Listing 最多一条有效 SKU 映射；历史关联由 valid_to 保留。
create unique index if not exists listing_components_one_active_sku_uidx
  on sellyond.listing_components (organization_id, channel_listing_id)
  where valid_to is null;

-- 使标识与当前详情的账户归属同时受复合外键保护，不只验证 organization_id。
create unique index if not exists channel_listings_account_identity_uidx
  on sellyond.channel_listings (id, organization_id, channel_account_id);

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'sellyond.channel_listing_identifiers'::regclass
      and conname = 'channel_listing_identifiers_listing_account_fk'
  ) then
    alter table sellyond.channel_listing_identifiers
      add constraint channel_listing_identifiers_listing_account_fk
      foreign key (channel_listing_id, organization_id, channel_account_id)
      references sellyond.channel_listings (id, organization_id, channel_account_id) on delete restrict;
  end if;
end;
$$;

-- Ozon 自动生成的 SKU 与卖家 offer_id / SellYond sku_id 是不同标识。
alter table sellyond.channel_listing_identifiers
  drop constraint if exists channel_listing_identifiers_type_check;
alter table sellyond.channel_listing_identifiers
  add constraint channel_listing_identifiers_type_check
  check (identifier_type in ('external_product', 'external_variant', 'seller_sku', 'channel_sku', 'barcode'));

create table if not exists sellyond.channel_listing_current_details (
  organization_id uuid not null,
  channel_account_id uuid not null,
  channel_listing_id uuid not null,
  observed_visibility text,
  raw_status text,
  normalized_status text not null default 'unknown',
  primary_image_url text,
  image_urls jsonb,
  website_price numeric(20, 6),
  currency_code text,
  warehouse_stock numeric(20, 6),
  review_count bigint,
  rating numeric(10, 4),
  content_rating numeric(10, 4),
  volume_weight_value numeric(20, 6),
  volume_weight_unit text,
  source_created_at timestamptz,
  source_api_version text not null,
  observed_at timestamptz not null,
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint channel_listing_current_details_pk primary key (organization_id, channel_listing_id),
  constraint channel_listing_current_details_listing_fk
    foreign key (channel_listing_id, organization_id)
    references sellyond.channel_listings (id, organization_id) on delete restrict,
  constraint channel_listing_current_details_listing_account_fk
    foreign key (channel_listing_id, organization_id, channel_account_id)
    references sellyond.channel_listings (id, organization_id, channel_account_id) on delete restrict,
  constraint channel_listing_current_details_account_fk
    foreign key (channel_account_id, organization_id)
    references sellyond.channel_accounts (id, organization_id) on delete restrict,
  constraint channel_listing_current_details_status_check
    check (normalized_status in ('on_sale', 'preparing_sale', 'delisted', 'archived', 'unknown')),
  constraint channel_listing_current_details_images_check
    check (image_urls is null or jsonb_typeof(image_urls) = 'array'),
  constraint channel_listing_current_details_currency_check
    check (currency_code is null or currency_code ~ '^[A-Z]{3}$'),
  constraint channel_listing_current_details_actor_check
    check (last_actor_type in ('user', 'system', 'integration'))
);

create index if not exists channel_listing_current_details_account_observed_idx
  on sellyond.channel_listing_current_details (organization_id, channel_account_id, observed_at desc);

create table if not exists sellyond.channel_sync_runs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references sellyond.organizations (id) on delete restrict,
  channel_account_id uuid not null,
  idempotency_key text not null,
  status text not null default 'running',
  visibility_filter text not null,
  next_cursor text not null default '',
  page_count integer not null default 0,
  item_count integer not null default 0,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  error_category text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint channel_sync_runs_org_id_unique unique (organization_id, id),
  constraint channel_sync_runs_account_fk
    foreign key (channel_account_id, organization_id)
    references sellyond.channel_accounts (id, organization_id) on delete restrict,
  constraint channel_sync_runs_idempotency_unique
    unique (organization_id, channel_account_id, idempotency_key),
  constraint channel_sync_runs_status_check check (status in ('running', 'succeeded', 'partial', 'failed')),
  constraint channel_sync_runs_visibility_check check (visibility_filter in ('IN_SALE', 'ARCHIVED')),
  constraint channel_sync_runs_key_check check (char_length(idempotency_key) between 1 and 200),
  constraint channel_sync_runs_counts_check check (page_count >= 0 and item_count >= 0),
  constraint channel_sync_runs_actor_check check (last_actor_type in ('user', 'system', 'integration'))
);

create index if not exists channel_sync_runs_account_recent_idx
  on sellyond.channel_sync_runs (organization_id, channel_account_id, started_at desc);

-- 同一店铺最多一个正在执行的全量同步，避免不同幂等键并发覆盖分页状态。
create unique index if not exists channel_sync_runs_one_running_uidx
  on sellyond.channel_sync_runs (organization_id, channel_account_id)
  where status = 'running';

alter table sellyond.channel_listing_current_details enable row level security;
alter table sellyond.channel_sync_runs enable row level security;
revoke all on sellyond.channel_listing_current_details from public, anon, authenticated;
revoke all on sellyond.channel_sync_runs from public, anon, authenticated;

commit;
