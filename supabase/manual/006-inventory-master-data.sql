-- SellYond 进销存主数据基础（M1）。
-- 只新增 sellyond 自有表；不修改既有只读 Ozon 表、Supabase Auth 或 Storage。
-- 请审阅后在 Supabase SQL Editor / Aliyun RDS for PostgreSQL 手工执行。
-- 前置：已执行 004-postgres-only-schema.sql 与 005-role-capabilities.sql。
-- 可重复执行：建表/建索引均带 if not exists，能力映射使用 on conflict do nothing。
-- 部分唯一与表达式唯一规则使用独立的 create unique index，
-- 因为 PostgreSQL 表级 UNIQUE 约束不支持 WHERE 条件或表达式。

begin;

-- 目录 v2：激活主数据读写能力。已有组织能力映射按默认策略补齐，
-- Member 默认获得 catalog.view，不自动获得 catalog.edit。
update sellyond.capability_catalog
set status = 'active',
    catalog_version = 2,
    updated_at = now()
where code in ('catalog.view', 'catalog.edit');

update sellyond.organization_role_capability_configs
set catalog_version = 2,
    updated_at = now()
where catalog_version < 2;

insert into sellyond.organization_role_capabilities
  (organization_id, role, capability_code, enabled, config_version)
select c.organization_id,
       roles.role,
       cat.code,
       case when roles.role = 'admin' then true else cat.default_member_enabled end,
       c.config_version
from sellyond.organization_role_capability_configs c
cross join (values ('admin'), ('member')) as roles(role)
join sellyond.capability_catalog cat
  on cat.code in ('catalog.view', 'catalog.edit')
on conflict (organization_id, role, capability_code) do nothing;

create table if not exists sellyond.organization_code_configs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references sellyond.organizations (id) on delete restrict,
  entity_type text not null,
  prefix text not null,
  sequence_width int not null default 6,
  sequence_year int,
  next_sequence bigint not null default 1,
  version int not null default 1,
  status text not null default 'active',
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint organization_code_configs_entity_check
    check (entity_type in ('product', 'sku', 'supplier', 'channel_account')),
  constraint organization_code_configs_prefix_check
    check (prefix ~ '^[A-Z]{2,8}$'),
  constraint organization_code_configs_width_check
    check (sequence_width between 4 and 10),
  constraint organization_code_configs_sequence_check
    check (next_sequence > 0),
  constraint organization_code_configs_status_check
    check (status in ('active', 'retired')),
  constraint organization_code_configs_unique_scope
    unique (organization_id, entity_type, prefix, sequence_year)
);

create or replace function sellyond.next_inventory_code(
  p_organization_id uuid,
  p_entity_type text,
  p_prefix text,
  p_actor_id uuid
) returns text
language plpgsql
set search_path = ''
as $$
declare
  v_year integer := extract(year from now())::integer;
  v_sequence bigint;
begin
  perform pg_advisory_xact_lock(
    hashtextextended(p_organization_id::text || p_entity_type || p_prefix || v_year::text, 0)
  );

  insert into sellyond.organization_code_configs
    (organization_id, entity_type, prefix, sequence_width, sequence_year, next_sequence, last_actor_id)
  values (p_organization_id, p_entity_type, p_prefix, 6, v_year, 1, p_actor_id)
  on conflict (organization_id, entity_type, prefix, sequence_year) do nothing;

  update sellyond.organization_code_configs
  set next_sequence = next_sequence + 1,
      last_actor_id = p_actor_id,
      updated_at = now()
  where organization_id = p_organization_id
    and entity_type = p_entity_type
    and prefix = p_prefix
    and sequence_year = v_year
    and status = 'active'
  returning next_sequence - 1 into v_sequence;

  if v_sequence is null then
    raise exception '编码规则不可用'
      using errcode = 'check_violation';
  end if;

  return p_prefix || v_year::text || lpad(v_sequence::text, 6, '0');
end;
$$;

revoke all on function sellyond.next_inventory_code(uuid, text, text, uuid) from public;

create table if not exists sellyond.products (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references sellyond.organizations (id) on delete restrict,
  product_code text not null,
  source_key text,
  name text not null,
  name_zh text,
  name_ru text,
  brand text,
  category_id text,
  description text,
  length_mm numeric(12,3),
  width_mm numeric(12,3),
  height_mm numeric(12,3),
  net_weight_g numeric(12,3),
  dimension_unit text not null default 'mm',
  weight_unit text not null default 'g',
  spec_source text,
  measured_at timestamptz,
  status text not null default 'active',
  archived_at timestamptz,
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint products_org_id_unique unique (organization_id, id),
  constraint products_code_unique unique (organization_id, product_code),
  constraint products_source_key_unique unique (organization_id, source_key),
  constraint products_name_check check (char_length(btrim(name)) between 1 and 200),
  constraint products_status_check check (status in ('active', 'archived')),
  constraint products_spec_nonnegative check (
    (length_mm is null or length_mm >= 0)
    and (width_mm is null or width_mm >= 0)
    and (height_mm is null or height_mm >= 0)
    and (net_weight_g is null or net_weight_g >= 0)
  ),
  constraint products_actor_type_check check (last_actor_type in ('user', 'system', 'integration'))
);

create table if not exists sellyond.product_media (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  product_id uuid not null,
  object_key text,
  source_url text,
  media_type text not null default 'image',
  alt_text text,
  sort_order int not null default 0,
  is_primary boolean not null default false,
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint product_media_product_fk
    foreign key (product_id, organization_id)
    references sellyond.products (id, organization_id) on delete restrict,
  constraint product_media_url_check check (
    (object_key is not null and char_length(object_key) between 1 and 1000)
    or (source_url is not null and source_url ~ '^https?://')
  )
);

-- 每个商品最多一张主图。PostgreSQL 的表级 UNIQUE 约束不支持 WHERE 条件，
-- 因此用部分唯一索引表达“只约束 is_primary = true 的行”。
create unique index if not exists product_media_primary_uidx
  on sellyond.product_media (organization_id, product_id)
  where is_primary;

create table if not exists sellyond.skus (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  product_id uuid not null,
  sku_code text not null,
  source_key text,
  variant_attributes jsonb not null default '{}'::jsonb,
  barcode text,
  unit_code text not null default 'pcs',
  status text not null default 'active',
  archived_at timestamptz,
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint skus_org_id_unique unique (organization_id, id),
  constraint skus_product_fk
    foreign key (product_id, organization_id)
    references sellyond.products (id, organization_id) on delete restrict,
  constraint skus_code_unique unique (organization_id, sku_code),
  constraint skus_source_key_unique unique (organization_id, source_key),
  constraint skus_attributes_object check (jsonb_typeof(variant_attributes) = 'object'),
  constraint skus_status_check check (status in ('active', 'archived'))
);

create table if not exists sellyond.sku_physical_overrides (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  sku_id uuid not null,
  length_mm numeric(12,3),
  width_mm numeric(12,3),
  height_mm numeric(12,3),
  net_weight_g numeric(12,3),
  spec_source text,
  measured_at timestamptz,
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint sku_physical_overrides_sku_fk
    foreign key (sku_id, organization_id)
    references sellyond.skus (id, organization_id) on delete restrict,
  constraint sku_physical_overrides_sku_unique unique (organization_id, sku_id),
  constraint sku_physical_overrides_nonnegative check (
    (length_mm is null or length_mm >= 0)
    and (width_mm is null or width_mm >= 0)
    and (height_mm is null or height_mm >= 0)
    and (net_weight_g is null or net_weight_g >= 0)
  )
);

create table if not exists sellyond.sku_packaging_specs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  sku_id uuid not null,
  packaging_code text not null,
  length_mm numeric(12,3),
  width_mm numeric(12,3),
  height_mm numeric(12,3),
  gross_weight_g numeric(12,3),
  units_per_package numeric(18,6) not null default 1,
  packaging_method text,
  source_type text,
  valid_from timestamptz not null default now(),
  valid_to timestamptz,
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint sku_packaging_specs_sku_fk
    foreign key (sku_id, organization_id)
    references sellyond.skus (id, organization_id) on delete restrict,
  constraint sku_packaging_specs_unique
    unique (organization_id, sku_id, packaging_code, valid_from),
  constraint sku_packaging_specs_positive check (
    units_per_package > 0
    and (length_mm is null or length_mm >= 0)
    and (width_mm is null or width_mm >= 0)
    and (height_mm is null or height_mm >= 0)
    and (gross_weight_g is null or gross_weight_g >= 0)
  ),
  constraint sku_packaging_specs_validity check (valid_to is null or valid_to > valid_from)
);

create table if not exists sellyond.sku_identifiers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  sku_id uuid not null,
  identifier_type text not null,
  identifier_value text not null,
  source_type text,
  valid_from timestamptz not null default now(),
  valid_to timestamptz,
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  constraint sku_identifiers_sku_fk
    foreign key (sku_id, organization_id)
    references sellyond.skus (id, organization_id) on delete restrict,
  constraint sku_identifiers_type_check
    check (identifier_type in ('barcode', 'internal', 'supplier', 'customs')),
  constraint sku_identifiers_validity check (valid_to is null or valid_to > valid_from)
);

-- 同一组织内，生效中（valid_to 为空）的同类标识值只能指向一个 SKU；
-- 已失效的历史标识允许重复保留。部分唯一索引代替不合法的 UNIQUE ... WHERE。
create unique index if not exists sku_identifiers_active_uidx
  on sellyond.sku_identifiers (organization_id, identifier_type, identifier_value)
  where valid_to is null;

create table if not exists sellyond.suppliers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references sellyond.organizations (id) on delete restrict,
  supplier_code text not null,
  source_key text,
  name text not null,
  status text not null default 'active',
  archived_at timestamptz,
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint suppliers_org_id_unique unique (organization_id, id),
  constraint suppliers_code_unique unique (organization_id, supplier_code),
  constraint suppliers_source_key_unique unique (organization_id, source_key),
  constraint suppliers_name_check check (char_length(btrim(name)) between 1 and 200),
  constraint suppliers_status_check check (status in ('active', 'archived'))
);

create table if not exists sellyond.supplier_sources (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  supplier_id uuid not null,
  platform_code text not null default '1688',
  external_shop_id text,
  homepage_url text,
  source_status text not null default 'candidate',
  verified_at timestamptz,
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint supplier_sources_supplier_fk
    foreign key (supplier_id, organization_id)
    references sellyond.suppliers (id, organization_id) on delete restrict,
  constraint supplier_sources_homepage_check check (
    homepage_url is null or homepage_url ~ '^https?://'
  ),
  constraint supplier_sources_status_check
    check (source_status in ('candidate', 'verified', 'expired'))
);

create table if not exists sellyond.supplier_skus (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  supplier_id uuid not null,
  sku_id uuid not null,
  supplier_sku_code text not null,
  status text not null default 'active',
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint supplier_skus_org_id_unique unique (organization_id, id),
  constraint supplier_skus_supplier_fk
    foreign key (supplier_id, organization_id)
    references sellyond.suppliers (id, organization_id) on delete restrict,
  constraint supplier_skus_sku_fk
    foreign key (sku_id, organization_id)
    references sellyond.skus (id, organization_id) on delete restrict,
  constraint supplier_skus_code_unique unique (organization_id, supplier_id, supplier_sku_code),
  constraint supplier_skus_status_check check (status in ('active', 'archived'))
);

create table if not exists sellyond.supplier_offers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  supplier_sku_id uuid not null,
  offer_version int not null default 1,
  product_url text,
  external_product_id text,
  product_title text,
  unit_price numeric(20,6) not null,
  currency char(3) not null default 'CNY',
  price_tax_mode text not null default 'unknown',
  moq numeric(18,6) not null default 1,
  lead_time_min_days int,
  lead_time_max_days int,
  logistics_charge_mode text not null default 'unknown',
  logistics_charge numeric(20,6),
  logistics_currency char(3),
  packaging_charge_mode text not null default 'unknown',
  packaging_charge numeric(20,6),
  invoice_type_code text,
  invoice_surcharge_percent numeric(9,4),
  invoice_surcharge_basis text,
  valid_from timestamptz not null default now(),
  valid_to timestamptz,
  evidence_ref text,
  source_type text not null default 'manual',
  status text not null default 'active',
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint supplier_offers_supplier_sku_fk
    foreign key (supplier_sku_id, organization_id)
    references sellyond.supplier_skus (id, organization_id) on delete restrict,
  constraint supplier_offers_version_unique
    unique (organization_id, supplier_sku_id, offer_version),
  constraint supplier_offers_amount_check check (
    unit_price >= 0
    and moq > 0
    and (logistics_charge is null or logistics_charge >= 0)
    and (packaging_charge is null or packaging_charge >= 0)
    and (invoice_surcharge_percent is null or invoice_surcharge_percent >= 0)
  ),
  constraint supplier_offers_currency_check check (currency ~ '^[A-Z]{3}$'),
  constraint supplier_offers_product_url_check check (
    product_url is null or product_url ~ '^https?://'
  ),
  constraint supplier_offers_lead_time_check check (
    lead_time_min_days is null or lead_time_min_days >= 0
  ),
  constraint supplier_offers_lead_time_range check (
    lead_time_max_days is null
    or lead_time_min_days is null
    or lead_time_max_days >= lead_time_min_days
  ),
  constraint supplier_offers_validity check (valid_to is null or valid_to > valid_from),
  constraint supplier_offers_status_check check (status in ('active', 'archived'))
);

create table if not exists sellyond.channel_accounts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references sellyond.organizations (id) on delete restrict,
  account_code text not null,
  platform_type text not null,
  account_name text not null,
  external_account_id text,
  marketplace_code text,
  currency char(3) not null default 'CNY',
  timezone text not null default 'Asia/Shanghai',
  fulfillment_mode text not null,
  credential_ref text,
  status text not null default 'active',
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint channel_accounts_org_id_unique unique (organization_id, id),
  constraint channel_accounts_code_unique unique (organization_id, account_code),
  constraint channel_accounts_platform_check
    check (platform_type in ('ozon', 'amazon', 'tiktok', 'other')),
  constraint channel_accounts_fulfillment_check
    check (fulfillment_mode in ('platform_managed', 'seller_managed', 'seller_managed_with_platform_line', 'third_party_managed', 'hybrid')),
  constraint channel_accounts_currency_check check (currency ~ '^[A-Z]{3}$'),
  constraint channel_accounts_status_check check (status in ('active', 'archived'))
);

create table if not exists sellyond.channel_listings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  channel_account_id uuid not null,
  external_product_id text,
  external_listing_id text not null,
  external_variant_id text,
  seller_sku text,
  title text,
  status text not null default 'active',
  observed_at timestamptz,
  source_key text,
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint channel_listings_org_id_unique unique (organization_id, id),
  constraint channel_listings_account_fk
    foreign key (channel_account_id, organization_id)
    references sellyond.channel_accounts (id, organization_id) on delete restrict,
  constraint channel_listings_source_key_unique unique (organization_id, source_key),
  constraint channel_listings_status_check check (status in ('active', 'archived', 'conflict'))
);

-- 渠道 Listing 身份唯一：同一账号下 external_listing_id + 变体只出现一次。
-- 表级 UNIQUE 约束不能包含 coalesce 表达式，改用表达式唯一索引，
-- 使“无变体”（NULL）也参与去重，避免重复导入制造重复 Listing。
create unique index if not exists channel_listings_identity_uidx
  on sellyond.channel_listings
    (organization_id, channel_account_id, external_listing_id, coalesce(external_variant_id, ''));

create table if not exists sellyond.channel_listing_identifiers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  channel_account_id uuid not null,
  channel_listing_id uuid not null,
  identifier_type text not null,
  identifier_value text not null,
  is_primary boolean not null default false,
  valid_from timestamptz not null default now(),
  valid_to timestamptz,
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  constraint channel_listing_identifiers_listing_fk
    foreign key (channel_listing_id, organization_id)
    references sellyond.channel_listings (id, organization_id) on delete restrict,
  constraint channel_listing_identifiers_account_fk
    foreign key (channel_account_id, organization_id)
    references sellyond.channel_accounts (id, organization_id) on delete restrict,
  constraint channel_listing_identifiers_type_check
    check (identifier_type in ('external_product', 'external_variant', 'seller_sku', 'barcode')),
  constraint channel_listing_identifiers_validity check (valid_to is null or valid_to > valid_from)
);

-- 同一渠道账号内，生效中的同类外部标识只能指向一个 Listing；历史标识可重复。
create unique index if not exists channel_listing_identifiers_active_uidx
  on sellyond.channel_listing_identifiers
    (organization_id, channel_account_id, identifier_type, identifier_value)
  where valid_to is null;

create table if not exists sellyond.listing_components (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  channel_listing_id uuid not null,
  sku_id uuid not null,
  quantity numeric(18,6) not null default 1,
  valid_from timestamptz not null default now(),
  valid_to timestamptz,
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  constraint listing_components_listing_fk
    foreign key (channel_listing_id, organization_id)
    references sellyond.channel_listings (id, organization_id) on delete restrict,
  constraint listing_components_sku_fk
    foreign key (sku_id, organization_id)
    references sellyond.skus (id, organization_id) on delete restrict,
  constraint listing_components_unique
    unique (organization_id, channel_listing_id, sku_id, valid_from),
  constraint listing_components_quantity_check check (quantity > 0),
  constraint listing_components_validity check (valid_to is null or valid_to > valid_from)
);

create table if not exists sellyond.inventory_import_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references sellyond.organizations (id) on delete restrict,
  data_domain text not null,
  file_name text,
  file_sha256 text not null,
  row_count int not null default 0,
  success_count int not null default 0,
  failed_count int not null default 0,
  status text not null default 'completed',
  last_actor_id uuid references sellyond.users (id) on delete restrict,
  last_actor_type text not null default 'user',
  created_at timestamptz not null default now(),
  -- 供 inventory_import_rows 的 (import_job_id, organization_id) 组合外键引用；
  -- 外键要求被引用列上存在唯一约束，同时保证导入行不能挂到其他组织的任务。
  constraint inventory_import_jobs_org_id_unique unique (organization_id, id),
  constraint inventory_import_jobs_domain_check
    check (data_domain in ('products', 'suppliers')),
  constraint inventory_import_jobs_status_check
    check (status in ('completed', 'partial', 'failed'))
);

create table if not exists sellyond.inventory_import_rows (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  import_job_id uuid not null,
  row_number int not null,
  source_key text not null,
  status text not null,
  error_code text,
  target_id uuid,
  created_at timestamptz not null default now(),
  constraint inventory_import_rows_job_fk
    foreign key (import_job_id, organization_id)
    references sellyond.inventory_import_jobs (id, organization_id) on delete restrict,
  constraint inventory_import_rows_unique unique (organization_id, import_job_id, row_number),
  constraint inventory_import_rows_status_check check (status in ('created', 'skipped', 'failed'))
);

create index if not exists products_org_status_idx
  on sellyond.products (organization_id, status, product_code);
create index if not exists skus_org_product_idx
  on sellyond.skus (organization_id, product_id, sku_code);
create index if not exists supplier_offers_org_status_idx
  on sellyond.supplier_offers (organization_id, status, valid_from);
create index if not exists channel_listings_account_idx
  on sellyond.channel_listings (organization_id, channel_account_id, status);

alter table sellyond.organization_code_configs enable row level security;
alter table sellyond.products enable row level security;
alter table sellyond.product_media enable row level security;
alter table sellyond.skus enable row level security;
alter table sellyond.sku_physical_overrides enable row level security;
alter table sellyond.sku_packaging_specs enable row level security;
alter table sellyond.sku_identifiers enable row level security;
alter table sellyond.suppliers enable row level security;
alter table sellyond.supplier_sources enable row level security;
alter table sellyond.supplier_skus enable row level security;
alter table sellyond.supplier_offers enable row level security;
alter table sellyond.channel_accounts enable row level security;
alter table sellyond.channel_listings enable row level security;
alter table sellyond.channel_listing_identifiers enable row level security;
alter table sellyond.listing_components enable row level security;
alter table sellyond.inventory_import_jobs enable row level security;
alter table sellyond.inventory_import_rows enable row level security;

revoke all on all tables in schema sellyond from public;
revoke all on all sequences in schema sellyond from public;
revoke all on all functions in schema sellyond from public;

commit;
