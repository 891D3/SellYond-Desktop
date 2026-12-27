-- PostgreSQL additive migration for Ozon online metric source state and fulfillment detail.
-- Review and apply through the project-owner's approved database change process; agents do not execute it.

begin;

alter table sellyond.channel_listing_current_details
  add column if not exists warehouse_stock_details jsonb not null default '{}'::jsonb,
  add column if not exists metric_source_state jsonb not null default '{}'::jsonb;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'sellyond.channel_listing_current_details'::regclass
      and conname = 'channel_listing_current_details_metric_json_check'
  ) then
    alter table sellyond.channel_listing_current_details
      add constraint channel_listing_current_details_metric_json_check
      check (jsonb_typeof(warehouse_stock_details) = 'object' and jsonb_typeof(metric_source_state) = 'object');
  end if;
end;
$$;

commit;
