-- 009：供应商档案级主来源、税率与默认交期。
-- 依赖 006-inventory-master-data.sql；仅修改 SellYond 自有表，请审阅后手工执行。
-- 报价级税率和交期继续保留在 supplier_offers，本迁移不回填或覆盖报价历史。

begin;

-- 历史数据若已有同名档案，先保留原记录并中止迁移，交由维护者合并后再执行。
do $$
begin
  if exists (
    select 1
    from sellyond.suppliers
    group by organization_id, lower(btrim(name))
    having count(*) > 1
  ) then
    raise exception '供应商存在同名档案，请先合并同名记录后再执行 009 迁移';
  end if;
end;
$$;

alter table sellyond.suppliers
  add column if not exists source_platform text,
  add column if not exists source_url text,
  add column if not exists invoice_tax_rate_percent numeric(7, 4),
  add column if not exists lead_time_min_days integer,
  add column if not exists lead_time_max_days integer;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'suppliers_source_platform_length'
      and conrelid = 'sellyond.suppliers'::regclass
  ) then
    alter table sellyond.suppliers
      add constraint suppliers_source_platform_length
      check (source_platform is null or char_length(btrim(source_platform)) between 1 and 120);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'suppliers_source_url_format'
      and conrelid = 'sellyond.suppliers'::regclass
  ) then
    alter table sellyond.suppliers
      add constraint suppliers_source_url_format
      check (source_url is null or source_url ~ '^https?://');
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'suppliers_invoice_tax_rate_range'
      and conrelid = 'sellyond.suppliers'::regclass
  ) then
    alter table sellyond.suppliers
      add constraint suppliers_invoice_tax_rate_range
      check (invoice_tax_rate_percent is null or invoice_tax_rate_percent between 0 and 100);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'suppliers_lead_time_nonnegative'
      and conrelid = 'sellyond.suppliers'::regclass
  ) then
    alter table sellyond.suppliers
      add constraint suppliers_lead_time_nonnegative check (
        (lead_time_min_days is null or lead_time_min_days >= 0)
        and (lead_time_max_days is null or lead_time_max_days >= 0)
      );
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'suppliers_lead_time_range'
      and conrelid = 'sellyond.suppliers'::regclass
  ) then
    alter table sellyond.suppliers
      add constraint suppliers_lead_time_range check (
        lead_time_min_days is null
        or lead_time_max_days is null
        or lead_time_max_days >= lead_time_min_days
      );
  end if;
end;
$$;

-- 同名供应商同时只允许一条档案；状态字段仍允许归档记录保留历史关系。
create unique index if not exists suppliers_name_normalized_unique
  on sellyond.suppliers (organization_id, lower(btrim(name)));

commit;
