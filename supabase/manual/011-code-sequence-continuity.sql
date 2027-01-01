-- 组织编码序号跨前缀连续（修复换前缀后序号重置）。
-- 语义：编码序号按“组织 + 实体 + 服务端年度”计数，不包含前缀；
-- 换前缀后接续同一组织同一期间已用的最大序号，已分配编码不改写、不回收、不复用。
-- 执行前置条件：004、005、006、010 已由维护者手工执行；本文件不由应用自动运行。
-- 兼容性：保留 organization_code_configs 表及其既有计数（合并时取各期间最大 next_sequence），
-- 只收敛计数作用域，不重置、不丢弃任何已发放的序号。

begin;

-- 1) 合并同一 (组织, 实体, 年度) 下按前缀拆分的计数器。
--    survivor 固定为 next_sequence 最大行（并列时按更新时间、ID 稳定择一）；
--    next_sequence 保持该最大值，避免已发放序号被重用。
--    prefix 与 sequence_width 保留 survivor 的原值，作为最大计数行的历史规则元数据；
--    函数生成编码仍按固定 6 位，不从历史 width 推断或重写既有编码。
--    version 取组内最大值；status 只在全组 retired 时为 retired，否则 active，
--    确保 retired 的高序号行不能压过仍 active 的低序号规则。
--    last_actor_id 取最新 updated_at 行的值（并列时稳定按 ID 排序），updated_at 取组内最大值。
with ranked as (
  select id,
         organization_id,
         entity_type,
         sequence_year,
         next_sequence,
         prefix,
         sequence_width,
         version,
         status,
         last_actor_id,
         updated_at,
         row_number() over (
           partition by organization_id, entity_type, sequence_year
           order by next_sequence desc, updated_at desc, id asc
         ) as sequence_rank,
         row_number() over (
           partition by organization_id, entity_type, sequence_year
           order by updated_at desc, id asc
         ) as latest_rank,
         bool_or(status = 'active') over (
           partition by organization_id, entity_type, sequence_year
         ) as has_active
  from sellyond.organization_code_configs
  where sequence_year is not null
), merged as (
  select sequence_row.id as survivor_id,
         sequence_row.next_sequence as next_sequence,
         sequence_row.prefix as prefix,
         sequence_row.sequence_width as sequence_width,
         (select max(group_row.version)
          from ranked as group_row
          where group_row.organization_id = sequence_row.organization_id
            and group_row.entity_type = sequence_row.entity_type
            and group_row.sequence_year = sequence_row.sequence_year) as version,
         case when sequence_row.has_active then 'active' else 'retired' end as status,
         latest_row.last_actor_id as last_actor_id,
         (select max(group_row.updated_at)
          from ranked as group_row
          where group_row.organization_id = sequence_row.organization_id
            and group_row.entity_type = sequence_row.entity_type
            and group_row.sequence_year = sequence_row.sequence_year) as updated_at
  from ranked as sequence_row
  join ranked as latest_row
    on latest_row.organization_id = sequence_row.organization_id
   and latest_row.entity_type = sequence_row.entity_type
   and latest_row.sequence_year = sequence_row.sequence_year
   and latest_row.latest_rank = 1
  where sequence_row.sequence_rank = 1
)
update sellyond.organization_code_configs as config
set next_sequence = merged.next_sequence,
    prefix = merged.prefix,
    sequence_width = merged.sequence_width,
    version = merged.version,
    status = merged.status,
    last_actor_id = merged.last_actor_id,
    updated_at = merged.updated_at
from merged
where config.id = merged.survivor_id;

with ranked as (
  select id,
         row_number() over (
           partition by organization_id, entity_type, sequence_year
           order by next_sequence desc, updated_at desc, id asc
         ) as rn
  from sellyond.organization_code_configs
  where sequence_year is not null
)
delete from sellyond.organization_code_configs as config
using ranked
where config.id = ranked.id
  and ranked.rn > 1;

-- 2) 唯一作用域从 (组织, 实体, 前缀, 年度) 收敛为 (组织, 实体, 年度)。
--    prefix 列保留为历史信息，不再参与计数作用域；按脚本是否已执行做幂等处理。
do $$
begin
  if exists (
    select 1 from pg_constraint
    where conname = 'organization_code_configs_unique_scope'
      and conrelid = 'sellyond.organization_code_configs'::regclass
      and position('prefix' in pg_get_constraintdef(oid)) > 0
  ) then
    alter table sellyond.organization_code_configs
      drop constraint organization_code_configs_unique_scope;
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'organization_code_configs_unique_scope'
      and conrelid = 'sellyond.organization_code_configs'::regclass
  ) then
    alter table sellyond.organization_code_configs
      add constraint organization_code_configs_unique_scope
      unique (organization_id, entity_type, sequence_year);
  end if;
end;
$$;

-- 3) 重定义计数函数：事务锁与计数器查找均不含前缀，
--    与商品编码的“组织 + 年月跨前缀连续”语义保持一致。
create or replace function sellyond.next_inventory_code(
  p_organization_id uuid,
  p_entity_type text,
  p_prefix text,
  p_actor_id uuid
) returns text
language plpgsql
set search_path = ''
as $$
declare
  v_year integer := extract(year from now())::integer;
  v_sequence bigint;
begin
  -- 锁键去掉前缀：同一组织同一实体的年度序号分配必须串行，跨前缀也连续。
  perform pg_advisory_xact_lock(
    hashtextextended(p_organization_id::text || p_entity_type || v_year::text, 0)
  );

  insert into sellyond.organization_code_configs
    (organization_id, entity_type, prefix, sequence_width, sequence_year, next_sequence, last_actor_id)
  values (p_organization_id, p_entity_type, p_prefix, 6, v_year, 1, p_actor_id)
  on conflict (organization_id, entity_type, sequence_year) do nothing;

  update sellyond.organization_code_configs
  set next_sequence = next_sequence + 1,
      last_actor_id = p_actor_id,
      updated_at = now()
  where organization_id = p_organization_id
    and entity_type = p_entity_type
    and sequence_year = v_year
    and status = 'active'
  returning next_sequence - 1 into v_sequence;

  if v_sequence is null then
    raise exception '编码规则不可用'
      using errcode = 'check_violation';
  end if;

  return p_prefix || v_year::text || lpad(v_sequence::text, 6, '0');
end;
$$;

revoke all on function sellyond.next_inventory_code(uuid, text, text, uuid) from public;

commit;

-- 回滚方案（仅维护者在确认没有依赖后手工执行）：
--   先恢复 006 中的函数定义与 (organization_id, entity_type, prefix, sequence_year) 唯一约束；
--   已合并的计数器无法从数据库恢复，需要按历史编码重新推算，不建议在已发放编码后回滚。
