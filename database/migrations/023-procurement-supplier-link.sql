-- 023：采购订单到供应商主数据的显式关联。仅供负责人审阅，不得在 Agent 任务中连接数据库或执行本迁移。
-- 只增加可空 supplier_id、组织范围复合外键和部分索引，不回填历史订单；已有快照语义不变。
begin;

do $$
begin
  if to_regclass('sellyond.procurement_orders') is null
    or to_regclass('sellyond.suppliers') is null then
    raise exception '请先确认采购单据迁移 018 与供应商主数据 schema 已存在';
  end if;
end;
$$;

alter table sellyond.procurement_orders
  add column if not exists supplier_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'procurement_orders_supplier_fk'
      and conrelid = 'sellyond.procurement_orders'::regclass
  ) then
    alter table sellyond.procurement_orders
      add constraint procurement_orders_supplier_fk
      foreign key (organization_id, supplier_id)
      references sellyond.suppliers (organization_id, id) on delete restrict;
  end if;
end;
$$;

create index if not exists procurement_orders_supplier_idx
  on sellyond.procurement_orders (organization_id, supplier_id)
  where supplier_id is not null;

commit;
