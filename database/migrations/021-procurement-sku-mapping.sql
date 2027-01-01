begin;

-- 采购关联只保存来源到内部 SKU 的确认关系；此迁移不改写采购来源、报价或历史金额。
alter table sellyond.procurement_order_lines
  add column if not exists sku_link_status text not null default 'unlinked',
  add column if not exists sku_link_method text,
  add column if not exists sku_linked_by uuid,
  add column if not exists sku_linked_at timestamptz;

alter table sellyond.procurement_order_lines
  drop constraint if exists procurement_order_lines_sku_link_status_check;
alter table sellyond.procurement_order_lines
  add constraint procurement_order_lines_sku_link_status_check
  check (sku_link_status in ('unlinked', 'linked', 'not_required'));
alter table sellyond.procurement_order_lines
  drop constraint if exists procurement_order_lines_sku_link_method_check;
alter table sellyond.procurement_order_lines
  add constraint procurement_order_lines_sku_link_method_check
  check (sku_link_method is null or sku_link_method in ('memory_exact', 'supplier_code', 'history_exact', 'similarity', 'manual', 'quick_create'));

do $$ begin
  alter table sellyond.procurement_order_lines
    add constraint procurement_order_lines_sku_linked_by_fk
    foreign key (sku_linked_by) references sellyond.users(id) on delete restrict;
exception when duplicate_object then null;
end $$;

update sellyond.procurement_order_lines
set sku_link_status = case
      when purpose <> 'cross_border_stock' then 'not_required'
      when sku_id is not null then 'linked'
      else 'unlinked'
    end
where sku_link_status = 'unlinked'
  and (purpose <> 'cross_border_stock' or sku_id is not null);

create table if not exists sellyond.external_sku_mapping_memory (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  source_platform text not null check (source_platform ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  supplier_name_normalized text not null check (char_length(supplier_name_normalized) between 1 and 200),
  supplier_id uuid,
  external_product_id text not null check (external_product_id ~ '^[0-9]{1,40}$'),
  external_sku_id text not null check (external_sku_id ~ '^[0-9]{1,40}$'),
  sku_id uuid not null,
  status text not null default 'active' check (status in ('active', 'inactive')),
  hit_count integer not null default 1 check (hit_count >= 1),
  last_confirmed_at timestamptz not null default now(),
  created_by uuid not null,
  updated_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint external_sku_mapping_memory_org_fk foreign key (organization_id)
    references sellyond.organizations(id) on delete restrict,
  constraint external_sku_mapping_memory_sku_fk foreign key (organization_id, sku_id)
    references sellyond.skus(organization_id, id) on delete restrict,
  constraint external_sku_mapping_memory_supplier_fk foreign key (organization_id, supplier_id)
    references sellyond.suppliers(organization_id, id) on delete restrict,
  constraint external_sku_mapping_memory_created_by_fk foreign key (created_by)
    references sellyond.users(id) on delete restrict,
  constraint external_sku_mapping_memory_updated_by_fk foreign key (updated_by)
    references sellyond.users(id) on delete restrict
);

create unique index if not exists external_sku_mapping_memory_active_key
  on sellyond.external_sku_mapping_memory
    (organization_id, source_platform, supplier_name_normalized, external_product_id, external_sku_id)
  where status = 'active';
create index if not exists external_sku_mapping_memory_search_idx
  on sellyond.external_sku_mapping_memory
    (organization_id, source_platform, external_product_id, external_sku_id, status);
create index if not exists procurement_order_lines_sku_link_idx
  on sellyond.procurement_order_lines(organization_id, sku_link_status, purpose)
  where purpose = 'cross_border_stock';

-- 请求记录让批量确认重放返回同一结果，并防止重放递增记忆命中次数。
create table if not exists sellyond.procurement_sku_confirmation_requests (
  organization_id uuid not null,
  idempotency_key text not null check (char_length(idempotency_key) between 8 and 200),
  request_hash text not null check (request_hash ~ '^[a-f0-9]{64}$'),
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (organization_id, idempotency_key),
  constraint procurement_sku_confirmation_requests_org_fk foreign key (organization_id)
    references sellyond.organizations(id) on delete restrict
);

alter table sellyond.external_sku_mapping_memory enable row level security;
alter table sellyond.procurement_sku_confirmation_requests enable row level security;
revoke all on sellyond.external_sku_mapping_memory,
  sellyond.procurement_sku_confirmation_requests
  from public, anon, authenticated;

commit;
