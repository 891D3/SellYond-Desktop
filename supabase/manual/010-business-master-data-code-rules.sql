-- 组织级商品与供应商编码前缀配置。
-- 仅新增配置与规则历史；保留 006 中的组织编码计数器及其既有序号。
-- 执行前置条件：004、005、006 已由维护者手工执行；本文件不由应用自动运行。

create table if not exists sellyond.organization_master_data_code_rules (
  organization_id uuid primary key references sellyond.organizations (id) on delete restrict,
  product_prefix text not null default 'PD',
  supplier_prefix text not null default 'SP',
  version integer not null default 1,
  updated_by uuid references sellyond.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint organization_master_data_product_prefix_check check (product_prefix ~ '^[A-Z]{2,8}$'),
  constraint organization_master_data_supplier_prefix_check check (supplier_prefix ~ '^[A-Z]{2,8}$'),
  constraint organization_master_data_version_check check (version > 0)
);

create table if not exists sellyond.organization_master_data_code_rule_history (
  organization_id uuid not null references sellyond.organizations (id) on delete restrict,
  version integer not null,
  product_prefix text not null,
  supplier_prefix text not null,
  actor_user_id uuid references sellyond.users (id) on delete restrict,
  effective_at timestamptz not null default now(),
  constraint organization_master_data_history_pk primary key (organization_id, version),
  constraint organization_master_data_history_product_prefix_check check (product_prefix ~ '^[A-Z]{2,8}$'),
  constraint organization_master_data_history_supplier_prefix_check check (supplier_prefix ~ '^[A-Z]{2,8}$'),
  constraint organization_master_data_history_version_check check (version > 0)
);

alter table sellyond.organization_master_data_code_rules enable row level security;
alter table sellyond.organization_master_data_code_rule_history enable row level security;

revoke all on sellyond.organization_master_data_code_rules from public, anon, authenticated;
revoke all on sellyond.organization_master_data_code_rule_history from public, anon, authenticated;

-- 回滚方案（仅维护者在确认没有依赖后手工执行）：
-- drop table sellyond.organization_master_data_code_rule_history;
-- drop table sellyond.organization_master_data_code_rules;
