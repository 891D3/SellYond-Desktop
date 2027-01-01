-- SellYond core application tables for the existing Supabase project.
-- Run manually in the Supabase SQL Editor after reviewing this file.
-- One-time migration: if it succeeds, do not run it a second time.
-- This script only creates SellYond-owned tables/functions/triggers/policies.
-- It does not alter existing Ozon/business tables or Supabase managed table definitions.

begin;

do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'sellyond_private') then
    raise exception 'Schema sellyond_private already exists; inspect it before applying this one-time migration';
  end if;

  if exists (
    select 1
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname = any (array[
        'user_profiles',
        'user_settings',
        'organizations',
        'organization_members',
        'organization_settings',
        'organization_audit_events',
        'platform_system_managers'
      ])
  ) then
    raise exception 'A SellYond table name already exists in public; inspect it before applying this one-time migration';
  end if;
end;
$$;

create schema sellyond_private;
revoke all on schema sellyond_private from public;
grant usage on schema sellyond_private to authenticated;

create table if not exists public.user_profiles (
  user_id uuid primary key references auth.users (id) on delete restrict,
  email text,
  display_name text not null default '新用户',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint user_profiles_display_name_length check (char_length(display_name) between 1 and 80)
);

create unique index if not exists user_profiles_email_lower_uidx
  on public.user_profiles (lower(email))
  where email is not null;

create table if not exists public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  website text,
  description text,
  status text not null default 'active',
  created_by uuid not null references auth.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint organizations_name_length check (char_length(btrim(name)) between 1 and 120),
  constraint organizations_website_length check (website is null or char_length(website) <= 2048),
  constraint organizations_description_length check (description is null or char_length(description) <= 2000),
  constraint organizations_status_check check (status in ('active', 'suspended'))
);

create table if not exists public.organization_members (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  user_id uuid not null references auth.users (id) on delete restrict,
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
  on public.organization_members (user_id, organization_id);

create index if not exists organization_members_active_admin_idx
  on public.organization_members (organization_id)
  where role = 'admin' and status = 'active';

create table if not exists public.organization_settings (
  organization_id uuid primary key references public.organizations (id) on delete restrict,
  preferences jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint organization_settings_preferences_object check (jsonb_typeof(preferences) = 'object')
);

create table if not exists public.user_settings (
  user_id uuid primary key references auth.users (id) on delete restrict,
  preferences jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint user_settings_preferences_object check (jsonb_typeof(preferences) = 'object')
);

create table if not exists public.organization_audit_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  actor_user_id uuid references auth.users (id) on delete restrict,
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
  on public.organization_audit_events (organization_id, created_at desc);

create table if not exists public.platform_system_managers (
  user_id uuid primary key references auth.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete restrict
);

create or replace function sellyond_private.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create or replace function sellyond_private.is_system_manager()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.platform_system_managers psm
    where psm.user_id = (select auth.uid())
  );
$$;

create or replace function sellyond_private.is_active_org_member(target_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (select auth.uid()) is not null
    and not sellyond_private.is_system_manager()
    and exists (
      select 1
      from public.organization_members om
      join public.organizations o on o.id = om.organization_id
      where om.organization_id = target_organization_id
        and om.user_id = (select auth.uid())
        and om.status = 'active'
        and o.status = 'active'
    );
$$;

create or replace function sellyond_private.is_active_org_admin(target_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (select auth.uid()) is not null
    and not sellyond_private.is_system_manager()
    and exists (
      select 1
      from public.organization_members om
      join public.organizations o on o.id = om.organization_id
      where om.organization_id = target_organization_id
        and om.user_id = (select auth.uid())
        and om.role = 'admin'
        and om.status = 'active'
        and o.status = 'active'
    );
$$;

create or replace function sellyond_private.can_view_user_profile(target_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select target_user_id = (select auth.uid())
    or (
      not sellyond_private.is_system_manager()
      and exists (
        select 1
        from public.organization_members viewer
        join public.organization_members target
          on target.organization_id = viewer.organization_id
        join public.organizations o on o.id = viewer.organization_id
        where viewer.user_id = (select auth.uid())
          and viewer.role = 'admin'
          and viewer.status = 'active'
          and target.user_id = target_user_id
          and o.status = 'active'
      )
    );
$$;

create or replace function sellyond_private.handle_auth_user_created()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  chosen_name text;
begin
  chosen_name := coalesce(
    nullif(btrim(new.raw_user_meta_data ->> 'display_name'), ''),
    nullif(split_part(coalesce(new.email, ''), '@', 1), ''),
    '新用户'
  );

  insert into public.user_profiles (user_id, email, display_name)
  values (new.id, lower(new.email), chosen_name)
  on conflict (user_id) do update set email = excluded.email;

  insert into public.user_settings (user_id)
  values (new.id)
  on conflict (user_id) do nothing;

  return new;
end;
$$;

create or replace function sellyond_private.handle_auth_user_updated()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.user_profiles (user_id, email)
  values (new.id, lower(new.email))
  on conflict (user_id) do update set email = excluded.email;
  return new;
end;
$$;

create or replace function sellyond_private.initialize_organization()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.organization_members (organization_id, user_id, role, status)
  values (new.id, new.created_by, 'admin', 'active');

  insert into public.organization_settings (organization_id)
  values (new.id);

  return new;
end;
$$;

create or replace function sellyond_private.enforce_active_admin_limit()
returns trigger
language plpgsql
security definer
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
      raise exception 'Organization and user assignment cannot be changed'
        using errcode = 'check_violation';
    end if;

    old_was_active_admin := old.role = 'admin' and old.status = 'active';
    select count(*)::integer into other_active_admins
    from public.organization_members om
    where om.organization_id = new.organization_id
      and om.role = 'admin'
      and om.status = 'active'
      and om.id <> old.id;
  else
    select count(*)::integer into other_active_admins
    from public.organization_members om
    where om.organization_id = new.organization_id
      and om.role = 'admin'
      and om.status = 'active';
  end if;

  new_is_active_admin := new.role = 'admin' and new.status = 'active';

  if new_is_active_admin and not old_was_active_admin and other_active_admins >= 3 then
    raise exception 'An organization can have at most three active Admins'
      using errcode = 'check_violation';
  end if;

  if old_was_active_admin and not new_is_active_admin and other_active_admins < 1 then
    raise exception 'An organization must keep at least one active Admin'
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

create or replace function sellyond_private.audit_member_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.role is distinct from new.role or old.status is distinct from new.status then
    insert into public.organization_audit_events (
      organization_id, actor_user_id, action, subject_type, subject_id, details
    ) values (
      new.organization_id,
      (select auth.uid()),
      'member.updated',
      'organization_member',
      new.id,
      jsonb_build_object(
        'old_role', old.role,
        'new_role', new.role,
        'old_status', old.status,
        'new_status', new.status
      )
    );
  end if;
  return new;
end;
$$;

create or replace function sellyond_private.audit_organization_profile_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  changed_fields jsonb := '[]'::jsonb;
begin
  if old.name is distinct from new.name then changed_fields := changed_fields || '["name"]'::jsonb; end if;
  if old.website is distinct from new.website then changed_fields := changed_fields || '["website"]'::jsonb; end if;
  if old.description is distinct from new.description then changed_fields := changed_fields || '["description"]'::jsonb; end if;

  if jsonb_array_length(changed_fields) > 0 then
    insert into public.organization_audit_events (
      organization_id, actor_user_id, action, subject_type, subject_id, details
    ) values (
      new.id,
      (select auth.uid()),
      'organization.profile_updated',
      'organization',
      new.id,
      jsonb_build_object('changed_fields', changed_fields)
    );
  end if;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_sellyond on auth.users;
create trigger on_auth_user_created_sellyond
  after insert on auth.users
  for each row execute function sellyond_private.handle_auth_user_created();

drop trigger if exists on_auth_user_updated_sellyond on auth.users;
create trigger on_auth_user_updated_sellyond
  after update of email on auth.users
  for each row execute function sellyond_private.handle_auth_user_updated();

drop trigger if exists initialize_organization_sellyond on public.organizations;
create trigger initialize_organization_sellyond
  after insert on public.organizations
  for each row execute function sellyond_private.initialize_organization();

drop trigger if exists enforce_active_admin_limit_sellyond on public.organization_members;
create trigger enforce_active_admin_limit_sellyond
  before insert or update on public.organization_members
  for each row execute function sellyond_private.enforce_active_admin_limit();

drop trigger if exists audit_member_update_sellyond on public.organization_members;
create trigger audit_member_update_sellyond
  after update on public.organization_members
  for each row execute function sellyond_private.audit_member_update();

drop trigger if exists audit_organization_profile_update_sellyond on public.organizations;
create trigger audit_organization_profile_update_sellyond
  after update of name, website, description on public.organizations
  for each row execute function sellyond_private.audit_organization_profile_update();

drop trigger if exists user_profiles_updated_at_sellyond on public.user_profiles;
create trigger user_profiles_updated_at_sellyond
  before update on public.user_profiles
  for each row execute function sellyond_private.set_updated_at();

drop trigger if exists organizations_updated_at_sellyond on public.organizations;
create trigger organizations_updated_at_sellyond
  before update on public.organizations
  for each row execute function sellyond_private.set_updated_at();

drop trigger if exists organization_members_updated_at_sellyond on public.organization_members;
create trigger organization_members_updated_at_sellyond
  before update on public.organization_members
  for each row execute function sellyond_private.set_updated_at();

drop trigger if exists organization_settings_updated_at_sellyond on public.organization_settings;
create trigger organization_settings_updated_at_sellyond
  before update on public.organization_settings
  for each row execute function sellyond_private.set_updated_at();

drop trigger if exists user_settings_updated_at_sellyond on public.user_settings;
create trigger user_settings_updated_at_sellyond
  before update on public.user_settings
  for each row execute function sellyond_private.set_updated_at();

revoke all on function sellyond_private.is_system_manager() from public;
revoke all on function sellyond_private.is_active_org_member(uuid) from public;
revoke all on function sellyond_private.is_active_org_admin(uuid) from public;
revoke all on function sellyond_private.can_view_user_profile(uuid) from public;
revoke all on function sellyond_private.set_updated_at() from public;
revoke all on function sellyond_private.handle_auth_user_created() from public;
revoke all on function sellyond_private.handle_auth_user_updated() from public;
revoke all on function sellyond_private.initialize_organization() from public;
revoke all on function sellyond_private.enforce_active_admin_limit() from public;
revoke all on function sellyond_private.audit_member_update() from public;
revoke all on function sellyond_private.audit_organization_profile_update() from public;

grant execute on function sellyond_private.is_system_manager() to authenticated;
grant execute on function sellyond_private.is_active_org_member(uuid) to authenticated;
grant execute on function sellyond_private.is_active_org_admin(uuid) to authenticated;
grant execute on function sellyond_private.can_view_user_profile(uuid) to authenticated;

alter table public.user_profiles enable row level security;
alter table public.user_settings enable row level security;
alter table public.organizations enable row level security;
alter table public.organization_members enable row level security;
alter table public.organization_settings enable row level security;
alter table public.organization_audit_events enable row level security;
alter table public.platform_system_managers enable row level security;

revoke all on table public.user_profiles, public.user_settings, public.organizations,
  public.organization_members, public.organization_settings,
  public.organization_audit_events, public.platform_system_managers
  from public, anon, authenticated;

grant select, update (display_name) on public.user_profiles to authenticated;
grant select, insert (user_id, preferences), update (preferences)
  on public.user_settings to authenticated;
grant select on public.organizations to authenticated;
grant insert (name, website, description, created_by), update (name, website, description)
  on public.organizations to authenticated;
grant select, update (role, status) on public.organization_members to authenticated;
grant select, update (preferences) on public.organization_settings to authenticated;
grant select on public.organization_audit_events to authenticated;

drop policy if exists user_profiles_select_sellyond on public.user_profiles;
create policy user_profiles_select_sellyond on public.user_profiles
  for select to authenticated
  using (sellyond_private.can_view_user_profile(user_id));

drop policy if exists user_profiles_update_self_sellyond on public.user_profiles;
create policy user_profiles_update_self_sellyond on public.user_profiles
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists user_settings_select_self_sellyond on public.user_settings;
create policy user_settings_select_self_sellyond on public.user_settings
  for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists user_settings_insert_self_sellyond on public.user_settings;
create policy user_settings_insert_self_sellyond on public.user_settings
  for insert to authenticated
  with check (user_id = (select auth.uid()) and not sellyond_private.is_system_manager());

drop policy if exists user_settings_update_self_sellyond on public.user_settings;
create policy user_settings_update_self_sellyond on public.user_settings
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists organizations_select_member_sellyond on public.organizations;
create policy organizations_select_member_sellyond on public.organizations
  for select to authenticated
  using (sellyond_private.is_active_org_member(id));

drop policy if exists organizations_insert_creator_sellyond on public.organizations;
create policy organizations_insert_creator_sellyond on public.organizations
  for insert to authenticated
  with check (
    created_by = (select auth.uid())
    and status = 'active'
    and not sellyond_private.is_system_manager()
  );

drop policy if exists organizations_update_admin_sellyond on public.organizations;
create policy organizations_update_admin_sellyond on public.organizations
  for update to authenticated
  using (sellyond_private.is_active_org_admin(id))
  with check (sellyond_private.is_active_org_admin(id) and status = 'active');

drop policy if exists organization_members_select_member_or_admin_sellyond on public.organization_members;
create policy organization_members_select_member_or_admin_sellyond on public.organization_members
  for select to authenticated
  using (
    sellyond_private.is_active_org_member(organization_id)
    and (user_id = (select auth.uid()) or sellyond_private.is_active_org_admin(organization_id))
  );

drop policy if exists organization_members_update_admin_sellyond on public.organization_members;
create policy organization_members_update_admin_sellyond on public.organization_members
  for update to authenticated
  using (sellyond_private.is_active_org_admin(organization_id))
  with check (sellyond_private.is_active_org_admin(organization_id));

drop policy if exists organization_settings_select_member_sellyond on public.organization_settings;
create policy organization_settings_select_member_sellyond on public.organization_settings
  for select to authenticated
  using (sellyond_private.is_active_org_member(organization_id));

drop policy if exists organization_settings_update_admin_sellyond on public.organization_settings;
create policy organization_settings_update_admin_sellyond on public.organization_settings
  for update to authenticated
  using (sellyond_private.is_active_org_admin(organization_id))
  with check (sellyond_private.is_active_org_admin(organization_id));

drop policy if exists organization_audit_select_admin_sellyond on public.organization_audit_events;
create policy organization_audit_select_admin_sellyond on public.organization_audit_events
  for select to authenticated
  using (sellyond_private.is_active_org_admin(organization_id));

commit;

-- After creating the first Auth account, initialize SystemManager separately if appropriate.
-- Replace the UUID with that account's auth.users.id and run this statement manually:
-- insert into public.platform_system_managers (user_id)
-- values ('00000000-0000-0000-0000-000000000000')
-- on conflict (user_id) do nothing;
