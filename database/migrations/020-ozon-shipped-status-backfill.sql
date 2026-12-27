begin;

-- 幂等回填此前归入「运输中」的已发运过渡态；不改写状态事件历史。
update sellyond.channel_order_postings
set normalized_status = 'shipped'
where normalized_status is distinct from 'shipped'
  and (
    raw_status in ('sent_by_seller', 'driver_pickup', 'acceptance_in_progress')
    or (raw_status = 'awaiting_deliver' and raw_substatus = 'posting_in_carriage')
  );

commit;
