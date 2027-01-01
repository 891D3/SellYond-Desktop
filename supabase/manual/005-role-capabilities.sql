-- SellYond 组织角色能力配置。
--
-- 本脚本只新增 sellyond 自有表，不修改 Supabase Auth、Storage、既有 Ozon 表
-- 或 004 已创建的身份/组织表。请先审阅，再在 Supabase SQL Editor 或
-- Aliyun RDS for PostgreSQL 手工执行。
--
-- 角色集合保持 admin/member，不新增角色主数据；organization_members.role
-- 仍是成员唯一角色，历史审计和成员外键不变。

begin;

create table if not exists sellyond.capability_catalog (
  code text primary key,
  module text not null,
  name text not null,
  description text not null,
  risk_level text not null,
  default_admin_enabled boolean not null default true,
  default_member_enabled boolean not null default false,
  assignable_to_member boolean not null default true,
  member_configurable boolean not null default true,
  protected_for_admin boolean not null default false,
  status text not null default 'active',
  catalog_version integer not null,
  introduced_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint capability_catalog_module_check
    check (module in ('organization', 'member', 'audit', 'catalog', 'purchase', 'inventory', 'sales', 'finance', 'integration')),
  constraint capability_catalog_risk_check
    check (risk_level in ('low', 'medium', 'high', 'critical')),
  constraint capability_catalog_status_check
    check (status in ('active', 'planned', 'retired')),
  constraint capability_catalog_code_length check (char_length(code) between 3 and 120),
  constraint capability_catalog_name_length check (char_length(btrim(name)) between 1 and 120),
  constraint capability_catalog_description_length check (char_length(description) between 1 and 500),
  constraint capability_catalog_version_positive check (catalog_version > 0)
);

create table if not exists sellyond.organization_role_capability_configs (
  organization_id uuid primary key references sellyond.organizations (id) on delete restrict,
  catalog_version integer not null,
  config_version integer not null default 1,
  updated_by uuid references sellyond.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint organization_role_capability_configs_catalog_version_positive
    check (catalog_version > 0),
  constraint organization_role_capability_configs_config_version_positive
    check (config_version > 0)
);

create table if not exists sellyond.organization_role_capabilities (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null
    references sellyond.organization_role_capability_configs (organization_id) on delete restrict,
  role text not null,
  capability_code text not null references sellyond.capability_catalog (code) on delete restrict,
  enabled boolean not null,
  config_version integer not null,
  updated_by uuid references sellyond.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint organization_role_capabilities_role_check check (role in ('admin', 'member')),
  constraint organization_role_capabilities_config_version_positive check (config_version > 0),
  constraint organization_role_capabilities_org_role_code_unique
    unique (organization_id, role, capability_code)
);

create index if not exists organization_role_capabilities_org_role_idx
  on sellyond.organization_role_capabilities (organization_id, role);

create index if not exists organization_role_capabilities_member_enabled_idx
  on sellyond.organization_role_capabilities (organization_id, capability_code)
  where role = 'member' and enabled = true;

create table if not exists sellyond.role_capability_change_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references sellyond.organizations (id) on delete restrict,
  actor_user_id uuid references sellyond.users (id) on delete restrict,
  role text not null,
  capability_code text not null references sellyond.capability_catalog (code) on delete restrict,
  before_enabled boolean,
  after_enabled boolean not null,
  reason text not null,
  catalog_version integer not null,
  config_version integer not null,
  created_at timestamptz not null default now(),
  constraint role_capability_change_events_role_check check (role in ('admin', 'member')),
  constraint role_capability_change_events_reason_length
    check (char_length(btrim(reason)) between 1 and 500),
  constraint role_capability_change_events_versions_positive
    check (catalog_version > 0 and config_version > 0)
);

create index if not exists role_capability_change_events_org_created_idx
  on sellyond.role_capability_change_events (organization_id, created_at desc);

-- 能力目录 v1。编码一经发布不可复用；修改展示文案不影响授权。
insert into sellyond.capability_catalog
  (code, module, name, description, risk_level, default_admin_enabled,
   default_member_enabled, assignable_to_member, member_configurable,
   protected_for_admin, status, catalog_version)
values
  ('organization.profile_view', 'organization', '查看组织资料', '查看当前组织名称、网站和说明。', 'low', true, true, true, false, false, 'active', 1),
  ('organization.profile_edit', 'organization', '修改组织资料', '修改组织名称、网站和说明。', 'high', true, false, false, false, true, 'active', 1),
  ('organization.member_view', 'member', '查看成员清单', '查看当前组织成员及其角色、状态。', 'medium', true, false, true, true, false, 'active', 1),
  ('organization.member_manage', 'member', '调整角色与成员状态', '调整成员 Admin/Member 角色或停用成员关系。', 'critical', true, false, false, false, true, 'active', 1),
  ('organization.role_configure', 'member', '配置 Member 能力', '查看并调整 Member 的能力映射。', 'critical', true, false, false, false, true, 'active', 1),
  ('organization.audit_view', 'audit', '查看组织审计动态', '查看组织关键操作审计摘要。', 'high', true, false, true, true, false, 'active', 1),
  ('organization.settings_manage', 'organization', '维护组织基础设置', '维护组织级业务参数和基础设置。', 'high', true, false, false, false, true, 'active', 1),
  ('catalog.view', 'catalog', '查看主数据', '查看商品、供应商和渠道 Listing。', 'low', true, true, true, true, false, 'planned', 1),
  ('catalog.edit', 'catalog', '维护主数据', '维护商品、供应商、报价和 Listing 映射。', 'high', true, false, true, true, false, 'planned', 1),
  ('purchase.view', 'purchase', '查看采购', '查看采购单、收货和采购费用。', 'low', true, true, true, true, false, 'planned', 1),
  ('purchase.edit', 'purchase', '维护采购', '创建采购单、收货和采购退货。', 'high', true, false, true, true, false, 'planned', 1),
  ('inventory.view', 'inventory', '查看库存', '查看库存余额、预留和库存流水。', 'medium', true, true, true, true, false, 'planned', 1),
  ('inventory.adjust', 'inventory', '库存调整', '盘点差异、报损和人工库存调整。', 'critical', true, false, true, true, false, 'planned', 1),
  ('sales.view', 'sales', '查看销售', '查看渠道订单、退货和销售分析。', 'medium', true, true, true, true, false, 'planned', 1),
  ('sales.manage', 'sales', '处理销售异常', '处理订单异常和退货处置。', 'high', true, false, true, true, false, 'planned', 1),
  ('finance.view', 'finance', '查看财务', '查看结算、费用和毛利。', 'high', true, false, true, true, false, 'planned', 1),
  ('integration.manage', 'integration', '管理渠道集成', '配置渠道凭证、同步和导入。', 'critical', true, false, true, true, false, 'planned', 1)
on conflict (code) do update set
  module = excluded.module,
  name = excluded.name,
  description = excluded.description,
  risk_level = excluded.risk_level,
  default_admin_enabled = excluded.default_admin_enabled,
  default_member_enabled = excluded.default_member_enabled,
  assignable_to_member = excluded.assignable_to_member,
  member_configurable = excluded.member_configurable,
  protected_for_admin = excluded.protected_for_admin,
  updated_at = now();

-- 为已有组织补齐配置头；新组织由应用创建事务写入。
insert into sellyond.organization_role_capability_configs
  (organization_id, catalog_version, config_version)
select o.id, 1, 1
from sellyond.organizations o
on conflict (organization_id) do nothing;

-- 已有组织按目录初始化：Admin 全开，Member 使用目录默认值。
insert into sellyond.organization_role_capabilities
  (organization_id, role, capability_code, enabled, config_version)
select
  o.id,
  roles.role,
  c.code,
  case when roles.role = 'admin' then true else c.default_member_enabled end,
  1
from sellyond.organizations o
cross join (values ('admin'), ('member')) as roles(role)
join sellyond.capability_catalog c on c.status = 'active'
on conflict (organization_id, role, capability_code) do nothing;

-- 受保护的 Admin 能力不能被关闭或删除；服务端仍会先做同样的校验。
create or replace function sellyond.enforce_protected_admin_capability()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  target_role text;
  target_code text;
  is_protected boolean;
begin
  if tg_op = 'DELETE' then
    target_role := old.role;
    target_code := old.capability_code;
  else
    target_role := new.role;
    target_code := new.capability_code;
  end if;

  select c.protected_for_admin
    into is_protected
  from sellyond.capability_catalog c
  where c.code = target_code;

  if target_role = 'admin' and coalesce(is_protected, false) then
    if tg_op = 'DELETE' then
      raise exception '受保护的 Admin 能力不能删除'
        using errcode = 'check_violation';
    end if;
    if new.enabled is not true then
      raise exception '受保护的 Admin 能力不能关闭'
        using errcode = 'check_violation';
    end if;
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists enforce_protected_admin_capability on sellyond.organization_role_capabilities;
create trigger enforce_protected_admin_capability
  before insert or update or delete on sellyond.organization_role_capabilities
  for each row execute function sellyond.enforce_protected_admin_capability();

revoke all on function sellyond.enforce_protected_admin_capability() from public;

alter table sellyond.capability_catalog enable row level security;
alter table sellyond.organization_role_capability_configs enable row level security;
alter table sellyond.organization_role_capabilities enable row level security;
alter table sellyond.role_capability_change_events enable row level security;

revoke all on table
  sellyond.capability_catalog,
  sellyond.organization_role_capability_configs,
  sellyond.organization_role_capabilities,
  sellyond.role_capability_change_events
from public;

commit;
