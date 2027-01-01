begin;

-- 已审阅的真实 1688 样本只有订单状态列，没有独立收货/退货字段；来源字段映射继续待确认。
-- 此迁移只增加可空快照字段，不回填既有业务状态，且本任务不执行迁移。
alter table sellyond.procurement_order_lines
  add column if not exists source_is_received boolean,
  add column if not exists source_is_returned boolean,
  add column if not exists source_returned_qty numeric(18,6),
  add column if not exists source_receipt_status text,
  add column if not exists source_return_status text;

alter table sellyond.procurement_order_lines
  drop constraint if exists procurement_order_lines_source_returned_qty_check;
alter table sellyond.procurement_order_lines
  add constraint procurement_order_lines_source_returned_qty_check
  check (source_returned_qty is null or (source_returned_qty >= 0 and source_returned_qty <= ordered_qty));

create index if not exists procurement_order_lines_source_receipt_state_idx
  on sellyond.procurement_order_lines (organization_id, source_is_received, source_is_returned)
  where source_is_received is not null or source_is_returned is not null;

commit;
