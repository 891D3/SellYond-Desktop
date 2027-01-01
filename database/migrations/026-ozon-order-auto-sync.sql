-- 026: platform-controlled Ozon order auto-sync. Review and apply manually.
begin;

insert into sellyond.platform_settings (key, value)
values ('ozon_order_sync_enabled', 'false'::jsonb), ('ozon_order_sync_interval_hours', '2'::jsonb)
on conflict (key) do nothing;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'platform_ozon_order_sync_enabled_bool_check') then
    alter table sellyond.platform_settings add constraint platform_ozon_order_sync_enabled_bool_check
      check (key <> 'ozon_order_sync_enabled' or jsonb_typeof(value) = 'boolean');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'platform_ozon_order_sync_interval_check') then
    alter table sellyond.platform_settings add constraint platform_ozon_order_sync_interval_check
      check (key <> 'ozon_order_sync_interval_hours' or value in ('1'::jsonb, '2'::jsonb, '4'::jsonb));
  end if;
end $$;

create table if not exists sellyond.channel_order_sync_schedules (
  organization_id uuid not null,
  channel_account_id uuid not null,
  next_due_at timestamptz,
  consecutive_failures integer not null default 0,
  backoff_until timestamptz,
  paused_reason text,
  credential_version timestamptz,
  updated_at timestamptz not null default now(),
  primary key (organization_id, channel_account_id),
  constraint channel_order_sync_schedule_account_fk foreign key (channel_account_id, organization_id)
    references sellyond.channel_accounts(id, organization_id) on delete restrict,
  constraint channel_order_sync_schedule_failures_check check (consecutive_failures >= 0),
  constraint channel_order_sync_schedule_paused_reason_check check (paused_reason is null or paused_reason in ('credentials_rejected', 'credentials_unavailable', 'repeated_temporary_failure'))
);

create index if not exists channel_order_sync_schedules_due_idx
  on sellyond.channel_order_sync_schedules (next_due_at, updated_at)
  where paused_reason is null and next_due_at is not null;

alter table sellyond.channel_order_sync_runs
  add column if not exists trigger_source text not null default 'manual',
  add column if not exists lease_owner text,
  add column if not exists lease_expires_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'channel_order_sync_runs_source_check') then
    alter table sellyond.channel_order_sync_runs add constraint channel_order_sync_runs_source_check
      check (trigger_source in ('manual', 'automatic'));
  end if;
end $$;

create index if not exists channel_order_sync_runs_expired_lease_idx
  on sellyond.channel_order_sync_runs (lease_expires_at)
  where status = 'running' and trigger_source = 'automatic';

alter table sellyond.channel_order_sync_schedules enable row level security;
revoke all on sellyond.channel_order_sync_schedules from public, anon, authenticated;

commit;
