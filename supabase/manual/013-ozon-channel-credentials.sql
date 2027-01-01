-- Ozon 店铺连接状态与凭证密文存储（ADR 0042/0043）。
--
-- 先部署对应 CapabilityService v2 和服务端代码，再由项目所有者审阅并手工执行。
-- 本脚本只变更 SellYond 自有 channel_accounts、channel_account_credentials、
-- capability_catalog 及组织目录版本；不连接或修改任何来源业务表 / Auth 托管数据。
-- 可重复运行：DDL 使用 IF NOT EXISTS，策略激活仅针对 integration.manage。

begin;

do $$
begin
  if to_regclass('sellyond.channel_accounts') is null
    or to_regclass('sellyond.organizations') is null
    or to_regclass('sellyond.capability_catalog') is null
    or to_regclass('sellyond.organization_role_capability_configs') is null then
    raise exception '请先确认 SellYond 主数据与 capability schema 已按项目流程创建';
  end if;

  if not exists (select 1 from sellyond.capability_catalog where code = 'integration.manage') then
    raise exception 'capability_catalog 缺少 integration.manage；请先检查 005/012 迁移状态';
  end if;
end;
$$;

alter table sellyond.channel_accounts
  add column if not exists connection_status text not null default 'unconnected',
  add column if not exists last_verified_at timestamptz,
  add column if not exists api_key_expires_at timestamptz,
  add column if not exists platform_account_name text,
  add column if not exists platform_country text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'sellyond.channel_accounts'::regclass
      and conname = 'channel_accounts_connection_status_check'
  ) then
    alter table sellyond.channel_accounts
      add constraint channel_accounts_connection_status_check
      check (connection_status in ('unconnected', 'connected', 'reauthorization_required'));
  end if;
end;
$$;

create table if not exists sellyond.channel_account_credentials (
  organization_id uuid not null,
  channel_account_id uuid not null,
  client_id_ciphertext bytea not null,
  client_id_nonce bytea not null,
  client_id_auth_tag bytea not null,
  client_id_algorithm text not null,
  client_id_key_version integer not null,
  api_key_ciphertext bytea not null,
  api_key_nonce bytea not null,
  api_key_auth_tag bytea not null,
  api_key_algorithm text not null,
  api_key_key_version integer not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint channel_account_credentials_pk primary key (organization_id, channel_account_id),
  constraint channel_account_credentials_account_fk
    foreign key (organization_id, channel_account_id)
    references sellyond.channel_accounts (organization_id, id) on delete restrict,
  constraint channel_account_credentials_client_id_aes_gcm
    check (client_id_algorithm = 'aes-256-gcm'
      and octet_length(client_id_nonce) = 12
      and octet_length(client_id_auth_tag) = 16
      and octet_length(client_id_ciphertext) > 0
      and client_id_key_version > 0),
  constraint channel_account_credentials_api_key_aes_gcm
    check (api_key_algorithm = 'aes-256-gcm'
      and octet_length(api_key_nonce) = 12
      and octet_length(api_key_auth_tag) = 16
      and octet_length(api_key_ciphertext) > 0
      and api_key_key_version > 0)
);

alter table sellyond.channel_account_credentials enable row level security;
revoke all on sellyond.channel_account_credentials from public, anon, authenticated;

-- 激活仅限 Admin 的集成配置能力；不重建或覆盖任一组织的其他 Member 权限行。
update sellyond.capability_catalog
set status = 'active',
    default_member_enabled = false,
    assignable_to_member = false,
    member_configurable = false,
    protected_for_admin = true,
    catalog_version = greatest(catalog_version, 2),
    updated_at = now()
where code = 'integration.manage'
  and (
    status is distinct from 'active'
    or default_member_enabled is distinct from false
    or assignable_to_member is distinct from false
    or member_configurable is distinct from false
    or protected_for_admin is distinct from true
    or catalog_version < 2
  );

-- 不重置既有组织的配置映射；只补缺少的 v2 目录头，不改 config_version。
insert into sellyond.organization_role_capability_configs
  (organization_id, catalog_version, config_version)
select organizations.id, 2, 1
from sellyond.organizations as organizations
on conflict (organization_id) do nothing;

update sellyond.organization_role_capability_configs
set catalog_version = greatest(catalog_version, 2),
    updated_at = now()
where catalog_version < 2;

-- 回滚前需确认尚无 Ozon 凭证/账户依赖；不得删除仍被审计或业务历史引用的数据。
-- 回滚仅由维护者另行审阅并手工编写，不自动降级 capability 或删除凭证记录。

commit;
