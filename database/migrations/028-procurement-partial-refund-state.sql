-- 采购导入保留疑似部分退款原始金额及来源缺失明细状态；仅增加列，不回填业务数据。
begin;

alter table sellyond.procurement_orders
  add column if not exists partial_refund_suspected boolean not null default false,
  add column if not exists suspected_refund_diff_amount numeric(20,6);

alter table sellyond.procurement_order_lines
  add column if not exists source_line_missing boolean not null default false,
  add column if not exists source_missing_at timestamptz,
  add column if not exists source_missing_import_job_id uuid;

comment on column sellyond.procurement_orders.partial_refund_suspected is '1688导出金额差异提示，需人工核查，不代表已确认退款';
comment on column sellyond.procurement_orders.suspected_refund_diff_amount is '原始货品总价与保留行货款差额，单位为订单币种';
comment on column sellyond.procurement_order_lines.source_line_missing is '最近一次完整来源导入未包含此行；保留历史行和人工字段';
comment on column sellyond.procurement_order_lines.source_missing_at is '首次标记来源缺失的时间';
comment on column sellyond.procurement_order_lines.source_missing_import_job_id is '标记来源缺失的采购导入任务';

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'procurement_order_lines_source_missing_job_fk') then
    alter table sellyond.procurement_order_lines
      add constraint procurement_order_lines_source_missing_job_fk
      foreign key (source_missing_import_job_id, organization_id)
      references sellyond.procurement_import_jobs (id, organization_id) on delete restrict;
  end if;
end $$;

commit;
