-- 024：Ozon FBS 标签打印最小操作审计。仅供负责人审阅，不得在 Agent 任务中执行此迁移。
begin;

create table if not exists sellyond.channel_order_label_print_logs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references sellyond.organizations(id) on delete restrict,
  channel_account_id uuid not null,
  actor_id uuid not null references sellyond.users(id) on delete restrict,
  posting_number text not null check (char_length(posting_number) between 1 and 120),
  batch_id uuid not null,
  outcome text not null,
  error_category text,
  created_at timestamptz not null default now(),
  constraint channel_order_label_print_account_fk
    foreign key (channel_account_id, organization_id)
    references sellyond.channel_accounts(id, organization_id) on delete restrict,
  constraint channel_order_label_print_outcome_check
    check (outcome in ('success', 'failed')),
  constraint channel_order_label_print_error_check
    check ((outcome = 'success' and error_category is null)
        or (outcome = 'failed' and error_category in ('not_ready', 'forbidden', 'rate_limited', 'timeout', 'invalid_posting', 'unavailable')))
);

create index if not exists channel_order_label_print_logs_scope_idx
  on sellyond.channel_order_label_print_logs (organization_id, channel_account_id, created_at desc);

alter table sellyond.channel_order_label_print_logs enable row level security;
revoke all on sellyond.channel_order_label_print_logs from public, anon, authenticated;

commit;
