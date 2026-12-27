-- 为 Ozon 订单保存预计送达区间；可安全重跑，不改写既有订单快照。
begin;

alter table sellyond.channel_order_postings
  add column if not exists estimated_delivery_from timestamptz,
  add column if not exists estimated_delivery_to timestamptz;

commit;
