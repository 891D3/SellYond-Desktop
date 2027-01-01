-- SellYond capability catalog v2：integration.manage 仅限组织 Admin。
--
-- 本脚本只更新 sellyond 自有 capability_catalog 中 integration.manage 的策略、
-- 组织目录版本，以及同一 capability 的 Member grant。其他能力映射保持原样。
-- 请先静态审阅，再由项目所有者手工执行；开发 Agent 不连接数据库执行本脚本。

begin;

do $$
begin
  if to_regclass('sellyond.capability_catalog') is null
    or to_regclass('sellyond.organization_role_capability_configs') is null
    or to_regclass('sellyond.organization_role_capabilities') is null
    or to_regclass('sellyond.role_capability_change_events') is null then
    raise exception '请先执行 005-role-capabilities.sql，再运行此迁移';
  end if;

  if not exists (
    select 1
    from sellyond.capability_catalog
    where code = 'integration.manage'
  ) then
    raise exception 'capability_catalog 缺少 integration.manage';
  end if;
end;
$$;

-- 仅收紧目标能力。保持 planned 状态；它在相应功能激活前仍不参与授权。
update sellyond.capability_catalog
set default_member_enabled = false,
    assignable_to_member = false,
    member_configurable = false,
    protected_for_admin = true,
    catalog_version = greatest(catalog_version, 2),
    updated_at = now()
where code = 'integration.manage'
  and (
    default_member_enabled is distinct from false
    or assignable_to_member is distinct from false
    or member_configurable is distinct from false
    or protected_for_admin is distinct from true
    or catalog_version < 2
  );

-- 确保新旧组织都有目录版本头；已存在的 Member 映射不做全量重建。
insert into sellyond.organization_role_capability_configs
  (organization_id, catalog_version, config_version)
select o.id, 2, 1
from sellyond.organizations o
on conflict (organization_id) do nothing;

-- 目录版本升级，或发现目标能力仍有 Member grant 时递增配置版本。
update sellyond.organization_role_capability_configs config
set catalog_version = greatest(config.catalog_version, 2),
    config_version = config.config_version + 1,
    updated_at = now()
where config.catalog_version < 2
   or exists (
     select 1
     from sellyond.organization_role_capabilities member_capability
     where member_capability.organization_id = config.organization_id
       and member_capability.role = 'member'
       and member_capability.capability_code = 'integration.manage'
       and member_capability.enabled = true
   );

-- 审计任何被定向撤销的 Member grant；actor_user_id 为空表示系统迁移。
insert into sellyond.role_capability_change_events
  (organization_id, actor_user_id, role, capability_code,
   before_enabled, after_enabled, reason, catalog_version, config_version)
select member_capability.organization_id,
       null,
       'member',
       'integration.manage',
       true,
       false,
       'ADR 0043：integration.manage 设为 Admin-only；保留其他能力映射',
       config.catalog_version,
       config.config_version
from sellyond.organization_role_capabilities member_capability
join sellyond.organization_role_capability_configs config
  on config.organization_id = member_capability.organization_id
where member_capability.role = 'member'
  and member_capability.capability_code = 'integration.manage'
  and member_capability.enabled = true;

-- 只关闭目标 Member grant；不删除记录，也不触碰其他 capability。
update sellyond.organization_role_capabilities member_capability
set enabled = false,
    config_version = config.config_version,
    updated_at = now()
from sellyond.organization_role_capability_configs config
where config.organization_id = member_capability.organization_id
  and member_capability.role = 'member'
  and member_capability.capability_code = 'integration.manage'
  and member_capability.enabled = true;

commit;
