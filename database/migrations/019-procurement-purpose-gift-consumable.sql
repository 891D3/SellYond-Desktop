-- 批次 2 用途扩展。仅供负责人审阅，不得在 Agent 任务中连接数据库或执行迁移。
begin;

do $$
begin
  if to_regclass('sellyond.procurement_order_lines') is null then
    raise exception '请先确认采购单据迁移 018 已由负责人审阅并执行';
  end if;
end;
$$;

alter table sellyond.procurement_order_lines
  drop constraint if exists procurement_order_lines_purpose_check;
alter table sellyond.procurement_order_lines
  add constraint procurement_order_lines_purpose_check
  check (purpose in ('unclassified', 'cross_border_stock', 'gift', 'consumable', 'personal_use'));

commit;
