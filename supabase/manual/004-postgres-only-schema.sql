-- SellYond PostgreSQL-only schema.
--
-- This script is additive and does not modify Supabase Auth, Storage, existing
-- Ozon tables, or the legacy public SellYond tables created by script 001.
-- The application connects through a trusted server-side database URL and owns
-- identity, sessions, tenant authorization, OAuth grants, and audit records.
--
-- Review and run manually in Supabase SQL Editor or Aliyun RDS for PostgreSQL.

begin;

create schema if not exists sellyond;

-- 外部客户端不得通过 Supabase Data API 自动获得新 schema 的访问能力。
revoke all on schema sellyond from public;

create table if not exists sellyond.users (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  display_name text not null,
  password_hash text not null,
  status text not null default 'active',
  email_verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint users_email_length check (char_length(email) between 3 and 254),
  constraint users_display_name_length check (char_length(btrim(display_name)) between 1 and 80),
  constraint users_status_check check (status in ('active', 'disabled'))
);

create unique index if not exists users_email_lower_uidx
  on sellyond.users (lower(email));

create table if not exists sellyond.user_settings (
  user_id uuid primary key references sellyond.users (id) on delete restrict,
  preferences jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint user_settings_preferences_object
    check (jsonb_typeof(preferences) = 'object')
);

create table if not exists sellyond.sessions (
  token_hash bytea primary key,
  user_id uuid not null references sellyond.users (id) on delete restrict,
  expires_at timestamptz not null,
  last_seen_at timestamptz not null default now(),
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists sessions_user_active_idx
  on sellyond.sessions (user_id, expires_at desc)
  where revoked_at is null;

create table if not exists sellyond.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  website text,
  description text,
  status text not null default 'active',
  created_by uuid not null references sellyond.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint organizations_name_length check (char_length(btrim(name)) between 1 and 120),
  constraint organizations_website_length check (website is null or char_length(website) <= 2048),
  constraint organizations_description_length check (
    description is null or char_length(description) <= 2000
  ),
  constraint organizations_status_check check (status in ('active', 'suspended'))
);

create table if not exists sellyond.organization_members (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references sellyond.organizations (id) on delete restrict,
  user_id uuid not null references sellyond.users (id) on delete restrict,
  role text not null,
  status text not null default 'active',
  joined_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint organization_members_role_check check (role in ('admin', 'member')),
  constraint organization_members_status_check check (status in ('active', 'inactive')),
  constraint organization_members_org_user_unique unique (organization_id, user_id)
);

create index if not exists organization_members_user_org_idx
  on sellyond.organization_members (user_id, organization_id);

create index if not exists organization_members_active_admin_idx
  on sellyond.organization_members (organization_id)
  where role = 'admin' and status = 'active';

create table if not exists sellyond.organization_settings (
  organization_id uuid primary key references sellyond.organizations (id) on delete restrict,
  preferences jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint organization_settings_preferences_object
    check (jsonb_typeof(preferences) = 'object')
);

create table if not exists sellyond.organization_audit_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references sellyond.organizations (id) on delete restrict,
  actor_user_id uuid references sellyond.users (id) on delete restrict,
  action text not null,
  subject_type text not null,
  subject_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint organization_audit_action_length check (char_length(action) between 1 and 120),
  constraint organization_audit_subject_length check (char_length(subject_type) between 1 and 80),
  constraint organization_audit_details_object check (jsonb_typeof(details) = 'object')
);

create index if not exists organization_audit_events_org_created_idx
  on sellyond.organization_audit_events (organization_id, created_at desc);

create table if not exists sellyond.platform_system_managers (
  user_id uuid primary key references sellyond.users (id) on delete restrict,
  created_by uuid references sellyond.users (id) on delete restrict,
  created_at timestamptz not null default now()
);

-- Completed OAuth authorization requests become short-lived one-time codes.
create table if not exists sellyond.oauth_authorization_requests (
  authorization_id uuid primary key default gen_random_uuid(),
  client_id text not null,
  redirect_uri text not null,
  scopes text[] not null,
  state text,
  code_challenge text not null,
  code_challenge_method text not null,
  user_id uuid references sellyond.users (id) on delete restrict,
  status text not null default 'pending',
  expires_at timestamptz not null,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  constraint oauth_authorization_status_check
    check (status in ('pending', 'approved', 'denied', 'expired')),
  constraint oauth_authorization_challenge_method_check
    check (code_challenge_method = 'S256'),
  constraint oauth_authorization_scope_count_check
    check (cardinality(scopes) between 1 and 16)
);

create index if not exists oauth_authorization_pending_idx
  on sellyond.oauth_authorization_requests (expires_at)
  where status = 'pending';

create table if not exists sellyond.oauth_authorization_codes (
  code_hash bytea primary key,
  authorization_id uuid not null unique
    references sellyond.oauth_authorization_requests (authorization_id)
    on delete restrict,
  user_id uuid not null references sellyond.users (id) on delete restrict,
  client_id text not null,
  redirect_uri text not null,
  scopes text[] not null,
  code_challenge text not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists oauth_authorization_codes_expiry_idx
  on sellyond.oauth_authorization_codes (expires_at)
  where consumed_at is null;

create table if not exists sellyond.oauth_grants (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references sellyond.users (id) on delete restrict,
  client_id text not null,
  scopes text[] not null,
  granted_at timestamptz not null default now(),
  revoked_at timestamptz,
  constraint oauth_grants_scope_count_check
    check (cardinality(scopes) between 1 and 16)
);

create unique index if not exists oauth_grants_active_client_uidx
  on sellyond.oauth_grants (user_id, client_id)
  where revoked_at is null;

create table if not exists sellyond.oauth_tokens (
  token_hash bytea primary key,
  grant_id uuid not null references sellyond.oauth_grants (id) on delete restrict,
  user_id uuid not null references sellyond.users (id) on delete restrict,
  client_id text not null,
  token_type text not null,
  scopes text[] not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  constraint oauth_tokens_type_check check (token_type in ('access', 'refresh'))
);

create index if not exists oauth_tokens_grant_idx
  on sellyond.oauth_tokens (grant_id);

create index if not exists oauth_tokens_active_idx
  on sellyond.oauth_tokens (user_id, client_id, token_type, expires_at)
  where revoked_at is null;

-- 每个组织必须保持 1–3 名活动 Admin；该约束在并发事务中同样有效。
create or replace function sellyond.enforce_active_admin_limit()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  other_active_admins integer;
  old_was_active_admin boolean := false;
  new_is_active_admin boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended(new.organization_id::text, 0));

  if tg_op = 'UPDATE' then
    if new.organization_id <> old.organization_id or new.user_id <> old.user_id then
      raise exception '成员关系和用户不能变更所属组织'
        using errcode = 'check_violation';
    end if;

    old_was_active_admin := old.role = 'admin' and old.status = 'active';
    select count(*)::integer into other_active_admins
    from sellyond.organization_members om
    where om.organization_id = new.organization_id
      and om.role = 'admin'
      and om.status = 'active'
      and om.id <> old.id;
  else
    select count(*)::integer into other_active_admins
    from sellyond.organization_members om
    where om.organization_id = new.organization_id
      and om.role = 'admin'
      and om.status = 'active';
  end if;

  new_is_active_admin := new.role = 'admin' and new.status = 'active';

  if new_is_active_admin and not old_was_active_admin and other_active_admins >= 3 then
    raise exception '每个组织最多保留三名活动 Admin'
      using errcode = 'check_violation';
  end if;

  if old_was_active_admin and not new_is_active_admin and other_active_admins < 1 then
    raise exception '每个组织至少保留一名活动 Admin'
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

drop trigger if exists enforce_active_admin_limit on sellyond.organization_members;
create trigger enforce_active_admin_limit
  before insert or update on sellyond.organization_members
  for each row execute function sellyond.enforce_active_admin_limit();

revoke all on function sellyond.enforce_active_admin_limit() from public;

-- 审计、权限检查和组织规则由应用事务执行，因此禁止 Data API 角色直接访问 schema。
revoke all on all tables in schema sellyond from public;
revoke all on all sequences in schema sellyond from public;
revoke all on all routines in schema sellyond from public;

commit;
