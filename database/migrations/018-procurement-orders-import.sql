-- 1688 采购单与导入快照基线。仅供审阅；不得在 Agent 任务中连接数据库或执行本迁移。
begin;

do $$
begin
  if to_regclass('sellyond.organizations') is null
    or to_regclass('sellyond.users') is null
    or to_regclass('sellyond.skus') is null
    or to_regclass('sellyond.organization_audit_events') is null
    or to_regclass('sellyond.capability_catalog') is null
    or to_regclass('sellyond.organization_role_capabilities') is null then
    raise exception '请先确认 SellYond 组织、成员、能力与审计 schema 已存在';
  end if;
end;
$$;

create table if not exists sellyond.procurement_document_code_counters (
  organization_id uuid not null references sellyond.organizations(id) on delete restrict,
  document_type text not null check (document_type in ('PO', 'RC')),
  document_date date not null,
  next_value integer not null check (next_value > 0),
  primary key (organization_id, document_type, document_date)
);

-- PO/RC 编码有独立计数空间，不调用商品主数据的 sellyond.next_inventory_code。
create or replace function sellyond.next_procurement_document_code(p_organization_id uuid, p_document_type text, p_document_date date default current_date)
returns text language plpgsql as $$
declare
  v_value integer;
begin
  if p_document_type not in ('PO', 'RC') then raise exception 'invalid procurement document type'; end if;
  insert into sellyond.procurement_document_code_counters(organization_id, document_type, document_date, next_value)
  values (p_organization_id, p_document_type, p_document_date, 2)
  on conflict (organization_id, document_type, document_date)
  do update set next_value = sellyond.procurement_document_code_counters.next_value + 1
  returning next_value - 1 into v_value;
  return p_document_type || to_char(p_document_date, 'YYYYMMDD') || '-' || lpad(v_value::text, 6, '0');
end;
$$;

create table if not exists sellyond.procurement_import_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references sellyond.organizations(id) on delete restrict,
  source_platform text not null default '1688' check (source_platform = '1688'),
  file_sha256 char(64) not null check (file_sha256 ~ '^[0-9a-f]{64}$'),
  file_name text not null check (char_length(file_name) between 1 and 200),
  row_count integer not null check (row_count >= 0 and row_count <= 2000),
  created_count integer not null default 0 check (created_count >= 0),
  updated_count integer not null default 0 check (updated_count >= 0),
  skipped_count integer not null default 0 check (skipped_count >= 0),
  failed_count integer not null default 0 check (failed_count >= 0),
  status text not null check (status in ('completed', 'partial', 'failed')),
  last_actor_id uuid not null references sellyond.users(id) on delete restrict,
  last_actor_type text not null default 'user' check (last_actor_type = 'user'),
  created_at timestamptz not null default now(),
  constraint procurement_import_jobs_tenant_identity_unique unique (id, organization_id)
);

create index if not exists procurement_import_jobs_recent_idx
  on sellyond.procurement_import_jobs(organization_id, created_at desc);

create table if not exists sellyond.procurement_orders (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references sellyond.organizations(id) on delete restrict,
  order_code text not null,
  source_platform text not null default '1688' check (source_platform = '1688'),
  external_order_id text not null check (char_length(external_order_id) between 1 and 64),
  supplier_name_snapshot text not null check (char_length(supplier_name_snapshot) between 1 and 200),
  source_order_status text not null check (char_length(source_order_status) between 1 and 120),
  status text not null default 'open' check (status in ('open', 'closed')),
  ordered_at timestamptz,
  paid_at timestamptz,
  logistics_company text check (logistics_company is null or char_length(logistics_company) <= 120),
  tracking_number text check (tracking_number is null or char_length(tracking_number) <= 120),
  goods_total_amount numeric(20,6) not null check (goods_total_amount >= 0),
  shipping_fee_amount numeric(20,6) not null default 0 check (shipping_fee_amount >= 0),
  seller_adjustment_amount numeric(20,6) not null default 0,
  implicit_discount_amount numeric(20,6) not null default 0 check (implicit_discount_amount >= 0),
  paid_total_amount numeric(20,6) not null check (paid_total_amount >= 0),
  last_import_job_id uuid not null,
  last_actor_id uuid not null references sellyond.users(id) on delete restrict,
  last_actor_type text not null default 'user' check (last_actor_type = 'user'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint procurement_orders_code_unique unique (organization_id, order_code),
  constraint procurement_orders_external_unique unique (organization_id, source_platform, external_order_id),
  constraint procurement_orders_tenant_identity_unique unique (id, organization_id),
  constraint procurement_orders_import_fk foreign key (last_import_job_id, organization_id)
    references sellyond.procurement_import_jobs(id, organization_id) on delete restrict
);

create table if not exists sellyond.procurement_order_lines (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  procurement_order_id uuid not null,
  external_line_id text not null check (char_length(external_line_id) <= 160),
  source_row_number integer not null check (source_row_number > 1),
  source_order_status text not null check (char_length(source_order_status) between 1 and 120),
  external_product_id text not null check (external_product_id ~ '^[0-9]{6,20}$'),
  external_sku_id text not null check (external_sku_id ~ '^[0-9]{6,20}$'),
  external_product_title text not null check (char_length(external_product_title) between 1 and 500),
  external_spec_text text,
  external_supplier_sku_code text check (external_supplier_sku_code is null or char_length(external_supplier_sku_code) <= 200),
  external_model text check (external_model is null or char_length(external_model) <= 200),
  unit_code text check (unit_code is null or char_length(unit_code) <= 40),
  tracking_number text check (tracking_number is null or char_length(tracking_number) <= 120),
  ordered_qty numeric(18,6) not null check (ordered_qty > 0),
  unit_price_raw numeric(20,6) not null check (unit_price_raw >= 0),
  line_goods_amount_raw numeric(20,6) not null check (line_goods_amount_raw >= 0),
  line_goods_amount_net numeric(20,6) not null check (line_goods_amount_net >= 0),
  purpose text not null default 'unclassified' check (purpose in ('unclassified', 'cross_border_stock', 'personal_use')),
  sku_id uuid,
  received_good_qty numeric(18,6) not null default 0 check (received_good_qty >= 0),
  last_import_job_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint procurement_order_lines_order_fk foreign key (procurement_order_id, organization_id)
    references sellyond.procurement_orders(id, organization_id) on delete restrict,
  constraint procurement_order_lines_sku_fk foreign key (organization_id, sku_id)
    references sellyond.skus(organization_id, id) on delete restrict,
  constraint procurement_order_lines_import_fk foreign key (last_import_job_id, organization_id)
    references sellyond.procurement_import_jobs(id, organization_id) on delete restrict,
  constraint procurement_order_lines_source_unique unique (organization_id, procurement_order_id, external_line_id)
);

create index if not exists procurement_order_lines_order_idx
  on sellyond.procurement_order_lines(organization_id, procurement_order_id, source_row_number);
create index if not exists procurement_order_lines_unclassified_idx
  on sellyond.procurement_order_lines(organization_id, purpose) where purpose = 'unclassified';

create table if not exists sellyond.procurement_import_rows (
  organization_id uuid not null,
  import_job_id uuid not null,
  row_number integer not null check (row_number > 1),
  external_order_id text,
  external_line_id text,
  outcome text not null check (outcome in ('created', 'updated', 'skipped', 'failed')),
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_]{1,80}$'),
  created_at timestamptz not null default now(),
  primary key (organization_id, import_job_id, row_number),
  constraint procurement_import_rows_job_fk foreign key (import_job_id, organization_id)
    references sellyond.procurement_import_jobs(id, organization_id) on delete restrict
);

update sellyond.capability_catalog
set status = 'active',
    default_member_enabled = case when code = 'purchase.view' then true else false end,
    updated_at = now()
where code in ('purchase.view', 'purchase.edit');
insert into sellyond.organization_role_capabilities(organization_id, role, capability_code, enabled, config_version)
select cfg.organization_id, roles.role, cap.code,
       case when roles.role = 'admin' then true else cap.default_member_enabled end,
       cfg.config_version
from sellyond.organization_role_capability_configs cfg
cross join (values ('admin'), ('member')) as roles(role)
join sellyond.capability_catalog cap on cap.code in ('purchase.view', 'purchase.edit')
on conflict (organization_id, role, capability_code) do nothing;

alter table sellyond.procurement_document_code_counters enable row level security;
alter table sellyond.procurement_import_jobs enable row level security;
alter table sellyond.procurement_orders enable row level security;
alter table sellyond.procurement_order_lines enable row level security;
alter table sellyond.procurement_import_rows enable row level security;
revoke all on sellyond.procurement_document_code_counters, sellyond.procurement_import_jobs,
  sellyond.procurement_orders, sellyond.procurement_order_lines, sellyond.procurement_import_rows
  from public, anon, authenticated;

commit;
