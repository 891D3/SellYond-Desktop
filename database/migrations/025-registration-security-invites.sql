-- Registration security, invite redemption, email verification, shared limits,
-- captcha replay prevention, and audited platform registration settings.
-- Owner/operations applies this migration manually after review; never run it
-- from application startup, tests, or CI.

begin;

alter table sellyond.users
  add column if not exists invite_code_id uuid,
  add column if not exists reviewed_by uuid references sellyond.users (id) on delete restrict,
  add column if not exists reviewed_at timestamptz,
  add column if not exists rejection_reason text;

alter table sellyond.users drop constraint if exists users_status_check;
alter table sellyond.users drop constraint if exists users_status_valid;
alter table sellyond.users
  add constraint users_status_check
  check (status in ('active', 'disabled', 'pending_email_verification', 'pending_approval', 'rejected'));

update sellyond.users
set email_verified_at = now()
where email_verified_at is null and status in ('active', 'disabled');

create table if not exists sellyond.invite_codes (
  id uuid primary key default gen_random_uuid(),
  code_hash bytea not null unique,
  code_hint text not null,
  status text not null default 'active' check (status in ('active', 'revoked')),
  max_uses integer not null default 1 check (max_uses between 1 and 100),
  used_count integer not null default 0 check (used_count between 0 and max_uses),
  expires_at timestamptz,
  note text not null default '',
  created_by uuid not null references sellyond.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  revoked_by uuid references sellyond.users (id) on delete restrict,
  revoked_at timestamptz
);
create index if not exists invite_codes_status_created_idx
  on sellyond.invite_codes (status, created_at desc);

alter table sellyond.users
  drop constraint if exists users_invite_code_id_fkey;
alter table sellyond.users
  add constraint users_invite_code_id_fkey
  foreign key (invite_code_id) references sellyond.invite_codes (id) on delete restrict;

create table if not exists sellyond.invite_code_redemptions (
  id uuid primary key default gen_random_uuid(),
  invite_code_id uuid not null references sellyond.invite_codes (id) on delete restrict,
  user_id uuid not null references sellyond.users (id) on delete restrict,
  redeemed_at timestamptz not null default now(),
  refunded_at timestamptz,
  refunded_by uuid references sellyond.users (id) on delete restrict,
  refund_reason text
);
create unique index if not exists invite_code_redemptions_one_active_user_uidx
  on sellyond.invite_code_redemptions (user_id) where refunded_at is null;
create index if not exists invite_code_redemptions_code_idx
  on sellyond.invite_code_redemptions (invite_code_id, redeemed_at desc);

create table if not exists sellyond.email_verification_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references sellyond.users (id) on delete restrict,
  code_hash bytea not null,
  expires_at timestamptz not null,
  failed_attempts integer not null default 0 check (failed_attempts between 0 and 5),
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists email_verification_tokens_user_idx
  on sellyond.email_verification_tokens (user_id, created_at desc);

create table if not exists sellyond.auth_rate_limits (
  bucket text not null,
  subject_hash bytea not null,
  window_started_at timestamptz not null,
  attempt_count integer not null check (attempt_count >= 0),
  locked_until timestamptz,
  updated_at timestamptz not null default now(),
  primary key (bucket, subject_hash, window_started_at)
);
create index if not exists auth_rate_limits_expiry_idx
  on sellyond.auth_rate_limits (updated_at);
create index if not exists auth_rate_limits_window_expiry_idx
  on sellyond.auth_rate_limits (window_started_at, locked_until);

create table if not exists sellyond.captcha_challenges (
  nonce_hash bytea primary key,
  challenge jsonb not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists captcha_challenges_expiry_idx
  on sellyond.captcha_challenges (expires_at);
create index if not exists captcha_challenges_consumed_cleanup_idx
  on sellyond.captcha_challenges (consumed_at) where consumed_at is not null;

create table if not exists sellyond.platform_settings (
  key text primary key,
  value jsonb not null,
  updated_by uuid references sellyond.users (id) on delete restrict,
  updated_at timestamptz not null default now(),
  constraint platform_settings_key_length check (char_length(key) between 1 and 120)
);
insert into sellyond.platform_settings (key, value)
values ('invite_codes_required', 'true'::jsonb), ('aliyun_captcha_enabled', 'false'::jsonb)
on conflict (key) do nothing;

create table if not exists sellyond.platform_audit_events (
  id uuid primary key default gen_random_uuid(),
  actor_user_id uuid references sellyond.users (id) on delete restrict,
  action text not null,
  subject_type text not null,
  subject_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint platform_audit_action_length check (char_length(action) between 1 and 120),
  constraint platform_audit_subject_length check (char_length(subject_type) between 1 and 80),
  constraint platform_audit_details_object check (jsonb_typeof(details) = 'object')
);
create index if not exists platform_audit_events_created_idx
  on sellyond.platform_audit_events (created_at desc);
create index if not exists platform_audit_events_subject_idx
  on sellyond.platform_audit_events (subject_type, subject_id, created_at desc);

-- Only the trusted Node.js application database owner accesses these records.
-- Keep Data API roles denied, matching the PostgreSQL-only runtime boundary.
alter table sellyond.invite_codes enable row level security;
alter table sellyond.invite_code_redemptions enable row level security;
alter table sellyond.email_verification_tokens enable row level security;
alter table sellyond.auth_rate_limits enable row level security;
alter table sellyond.captcha_challenges enable row level security;
alter table sellyond.platform_settings enable row level security;
alter table sellyond.platform_audit_events enable row level security;

revoke all on sellyond.invite_codes, sellyond.invite_code_redemptions,
  sellyond.email_verification_tokens, sellyond.auth_rate_limits,
  sellyond.captcha_challenges, sellyond.platform_settings,
  sellyond.platform_audit_events from public, anon, authenticated;

commit;
