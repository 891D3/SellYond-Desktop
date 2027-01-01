-- 029：Ozon 关键词可见性 M1 合同存储；执行前需项目所有者审阅。
begin;

do $$ begin
  if to_regclass('sellyond.organizations') is null or to_regclass('sellyond.channel_accounts') is null
    or to_regclass('sellyond.organization_audit_events') is null or to_regclass('sellyond.capability_catalog') is null
    or to_regclass('sellyond.organization_role_capabilities') is null then
    raise exception 'Ozon keyword visibility requires organization, channel, audit, and capability schemas';
  end if;
end $$;

create table if not exists sellyond.ozon_keyword_collector_tokens (
  id uuid not null default gen_random_uuid(), organization_id uuid not null references sellyond.organizations(id) on delete restrict,
  store_id uuid not null, token_hash bytea not null, key_version integer not null check (key_version > 0),
  status text not null default 'active' check (status in ('active','revoked','rotated','expired')),
  expires_at timestamptz, created_at timestamptz not null default now(), last_used_at timestamptz, revoked_at timestamptz,
  rotated_from_id uuid,
  primary key (organization_id,store_id,id), unique (organization_id,store_id,token_hash),
  foreign key (organization_id,store_id,rotated_from_id) references sellyond.ozon_keyword_collector_tokens(organization_id,store_id,id) on delete restrict,
  foreign key (organization_id, store_id) references sellyond.channel_accounts(organization_id, id) on delete restrict
);
create index if not exists ozon_keyword_tokens_scope_idx on sellyond.ozon_keyword_collector_tokens(organization_id, store_id, status);

create table if not exists sellyond.collection_runs (
  run_id text not null, organization_id uuid not null references sellyond.organizations(id) on delete restrict, store_id uuid not null,
  source_type text not null check (source_type in ('daily_full','sku_only','serp_only')), snapshot_date date not null,
  collector_version text not null, status text not null default 'RUNNING' check (status in ('RUNNING','SUCCEEDED','PARTIAL','FAILED','TIMED_OUT')),
  started_at timestamptz not null, finished_at timestamptz, failure_code text, error_summary text,
  stats_json jsonb not null default '{}'::jsonb, created_at timestamptz not null default now(),
  primary key(organization_id,store_id,run_id), foreign key (organization_id, store_id) references sellyond.channel_accounts(organization_id, id) on delete restrict
);
create index if not exists collection_runs_recent_idx on sellyond.collection_runs(organization_id, store_id, started_at desc);

create table if not exists sellyond.dim_skus (
  organization_id uuid not null, store_id uuid not null, sku text not null, offer_id text, product_name text not null,
  listing_status text not null, is_watched boolean not null default false, first_seen_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  primary key(organization_id,store_id,sku), foreign key(organization_id,store_id) references sellyond.channel_accounts(organization_id,id) on delete restrict
);

create table if not exists sellyond.fact_sku_window_snapshot (
  id bigint generated always as identity, organization_id uuid not null, store_id uuid not null, run_id text not null,
  sku text not null, period_days integer not null default 7 check(period_days between 1 and 90), window_start date not null, window_end date not null,
  buyers_searched integer not null check(buyers_searched >= 0), buyers_seen integer, avg_position real, search_to_card_cvr real,
  search_to_order_cvr real, ordered_items integer not null check(ordered_items >= 0), ordered_items_wow_pct real, ordered_amount_cny numeric(20,4), ordered_amount_wow_pct real,
  captured_at timestamptz not null, primary key(organization_id,store_id,id), unique(organization_id,store_id,window_start,window_end,sku,run_id),
  foreign key(organization_id,store_id,run_id) references sellyond.collection_runs(organization_id,store_id,run_id) on delete restrict,
  foreign key(organization_id,store_id,sku) references sellyond.dim_skus(organization_id,store_id,sku) on delete restrict,
  check(window_end >= window_start), check(buyers_seen is null or buyers_seen >= 0),
  check(search_to_card_cvr is null or search_to_card_cvr between 0 and 1), check(search_to_order_cvr is null or search_to_order_cvr between 0 and 1)
);
create index if not exists fact_sku_window_lookup_idx on sellyond.fact_sku_window_snapshot(organization_id,store_id,window_end desc,sku,captured_at desc);

create table if not exists sellyond.fact_query_window_snapshot (
  id bigint generated always as identity, organization_id uuid not null, store_id uuid not null, run_id text not null, sku text not null,
  period_days integer not null default 7, window_start date not null, window_end date not null, is_summary_row boolean not null,
  rank_in_table integer not null, query_raw text not null, query_norm text not null, token_set_norm text not null,
  buyers_searched integer not null, buyers_seen integer, avg_position real, search_to_card_cvr real, search_to_order_cvr real,
  ordered_items integer not null, ordered_items_wow_pct real, ordered_amount_cny numeric(20,4), captured_at timestamptz not null,
  primary key(organization_id,store_id,id), unique(organization_id,store_id,run_id,sku,window_start,window_end,query_norm,is_summary_row),
  foreign key(organization_id,store_id,run_id) references sellyond.collection_runs(organization_id,store_id,run_id) on delete restrict,
  foreign key(organization_id,store_id,sku) references sellyond.dim_skus(organization_id,store_id,sku) on delete restrict,
  check(window_end >= window_start), check(rank_in_table >= 0), check(buyers_searched >= 0 and ordered_items >= 0),
  check(search_to_card_cvr is null or search_to_card_cvr between 0 and 1), check(search_to_order_cvr is null or search_to_order_cvr between 0 and 1)
);
create index if not exists fact_query_sku_window_idx on sellyond.fact_query_window_snapshot(organization_id,store_id,sku,window_end desc,buyers_searched desc);
create index if not exists fact_query_norm_window_idx on sellyond.fact_query_window_snapshot(organization_id,store_id,query_norm,window_end desc);

create table if not exists sellyond.fact_serp_check (
  id bigint generated always as identity, organization_id uuid not null, store_id uuid not null, run_id text not null,
  job_id text, target_sku text not null, query_norm text not null, query_raw text not null, region text not null, platform text not null,
  checked_at timestamptz not null, found_in_top_n boolean not null, rank_pos integer, has_warning boolean not null, warning_text text,
  relevance_score real, ad_status text, cpc_bid_cny numeric(20,4), price_cny numeric(20,4), rating real, review_count integer,
  competitors_json jsonb not null default '[]'::jsonb,
  primary key(organization_id,store_id,id), unique(organization_id,store_id,run_id,target_sku,query_norm,checked_at),
  foreign key(organization_id,store_id,run_id) references sellyond.collection_runs(organization_id,store_id,run_id) on delete restrict,
  foreign key(organization_id,store_id,target_sku) references sellyond.dim_skus(organization_id,store_id,sku) on delete restrict,
  check(rank_pos is null or rank_pos > 0), check(jsonb_typeof(competitors_json)='array')
);
create index if not exists fact_serp_lookup_idx on sellyond.fact_serp_check(organization_id,store_id,target_sku,query_norm,checked_at desc);

create table if not exists sellyond.dim_term_translations (
  organization_id uuid not null references sellyond.organizations(id) on delete restrict, store_id uuid not null, query_norm text not null,
  query_sample_ru text not null, token_set_norm text not null, zh_translation text not null, zh_intent_note text,
  human_verified boolean not null default false, updated_at timestamptz not null default now(), primary key(organization_id,store_id,query_norm),
  foreign key(organization_id,store_id) references sellyond.channel_accounts(organization_id,id) on delete restrict
);

create table if not exists sellyond.optimization_batches (
  batch_id text not null, organization_id uuid not null references sellyond.organizations(id) on delete restrict, store_id uuid not null,
  sku text not null, effective_at timestamptz not null, batch_type text not null,
  changed_fields text[] not null, target_keywords_json jsonb not null default '[]'::jsonb, removed_keywords_json jsonb not null default '[]'::jsonb,
  confounder_flags text[] not null default '{}', hypothesis text, review_note text, created_at timestamptz not null default now(),
  primary key(organization_id,store_id,batch_id), foreign key(organization_id,store_id,sku) references sellyond.dim_skus(organization_id,store_id,sku) on delete restrict,
  check(batch_type in ('title','tags','description','price_promo','mixed')),
  check(jsonb_typeof(target_keywords_json)='array' and jsonb_typeof(removed_keywords_json)='array')
);
create index if not exists optimization_batches_sku_time_idx on sellyond.optimization_batches(organization_id,store_id,sku,effective_at desc);

create table if not exists sellyond.serp_check_jobs (
  job_id text not null, organization_id uuid not null references sellyond.organizations(id) on delete restrict, store_id uuid not null,
  sku text not null, query_raw text not null, region text not null default 'Москва', priority integer not null default 0,
  status text not null default 'PENDING' check(status in ('PENDING','DISPATCHED','DONE','FAILED')), scheduled_for date not null,
  created_at timestamptz not null default now(), primary key(organization_id,store_id,job_id),
  foreign key(organization_id,store_id,sku) references sellyond.dim_skus(organization_id,store_id,sku) on delete restrict
);
create index if not exists serp_jobs_pending_idx on sellyond.serp_check_jobs(organization_id,store_id,scheduled_for,priority desc) where status='PENDING';

create table if not exists sellyond.idempotency_keys (
  organization_id uuid not null, store_id uuid not null, endpoint text not null, idempotency_key text not null,
  request_sha256 char(64) not null, status_code integer not null, response_body text not null, created_at timestamptz not null default now(),
  expires_at timestamptz not null default now()+interval '7 days', primary key(organization_id,store_id,endpoint,idempotency_key),
  foreign key(organization_id,store_id) references sellyond.channel_accounts(organization_id,id) on delete restrict
);
create index if not exists idempotency_keys_expiry_idx on sellyond.idempotency_keys(organization_id,store_id,expires_at);

create or replace view sellyond.v_latest_sku_window as
select ranked.*, ranked.restated as is_restated from (
  select f.*, row_number() over(partition by organization_id,store_id,window_start,window_end,sku order by captured_at desc,id desc) as latest_rank,
    count(*) over(partition by organization_id,store_id,window_start,window_end,sku) > 1 as restated
  from sellyond.fact_sku_window_snapshot f
) ranked where latest_rank=1;
create or replace view sellyond.v_latest_query_window as
select ranked.* from (
  select f.*, row_number() over(partition by organization_id,store_id,window_start,window_end,sku,query_norm order by captured_at desc,id desc) as latest_rank
  from sellyond.fact_query_window_snapshot f where not is_summary_row
) ranked where latest_rank=1;

create or replace function sellyond.reject_keyword_fact_mutation() returns trigger language plpgsql as $$
begin raise exception 'keyword visibility snapshots are append-only'; end $$;
do $$ declare t text; begin
  foreach t in array array['fact_sku_window_snapshot','fact_query_window_snapshot','fact_serp_check','optimization_batches'] loop
    execute format('drop trigger if exists %I on sellyond.%I', t||'_append_only', t);
    execute format('create trigger %I before update or delete on sellyond.%I for each row execute function sellyond.reject_keyword_fact_mutation()', t||'_append_only', t);
  end loop;
end $$;

insert into sellyond.capability_catalog(code,module,name,description,risk_level,default_admin_enabled,default_member_enabled,assignable_to_member,member_configurable,protected_for_admin,status,catalog_version,introduced_at,updated_at)
values
 ('ozon.keyword-analysis.view','integration','Ozon 搜索可见性查看','查看店铺搜索可见性数据','low',true,false,true,true,false,'active',1,now(),now()),
 ('ozon.keyword-analysis.edit','integration','Ozon 关键词分析编辑','维护关键词翻译与改版事件','medium',true,false,true,true,false,'active',1,now(),now()),
 ('ozon.keyword-analysis.collector','integration','Ozon 采集器管理','管理绑定店铺的采集器凭证','high',true,false,false,false,true,'active',1,now(),now())
on conflict(code) do update set
  module=excluded.module,
  name=excluded.name,
  description=excluded.description,
  risk_level=excluded.risk_level,
  default_admin_enabled=excluded.default_admin_enabled,
  default_member_enabled=excluded.default_member_enabled,
  assignable_to_member=excluded.assignable_to_member,
  member_configurable=excluded.member_configurable,
  protected_for_admin=excluded.protected_for_admin,
  status=excluded.status,
  catalog_version=excluded.catalog_version,
  updated_at=now();
insert into sellyond.organization_role_capabilities(organization_id,role,capability_code,enabled,config_version)
select cfg.organization_id, roles.role, cap.code, case when roles.role='admin' then true else cap.default_member_enabled end, cfg.config_version
from sellyond.organization_role_capability_configs cfg cross join (values('admin'),('member')) roles(role)
join sellyond.capability_catalog cap on cap.code in ('ozon.keyword-analysis.view','ozon.keyword-analysis.edit','ozon.keyword-analysis.collector')
on conflict(organization_id,role,capability_code) do nothing;

alter table sellyond.ozon_keyword_collector_tokens enable row level security;
alter table sellyond.collection_runs enable row level security;
alter table sellyond.dim_skus enable row level security;
alter table sellyond.fact_sku_window_snapshot enable row level security;
alter table sellyond.fact_query_window_snapshot enable row level security;
alter table sellyond.fact_serp_check enable row level security;
alter table sellyond.dim_term_translations enable row level security;
alter table sellyond.optimization_batches enable row level security;
alter table sellyond.serp_check_jobs enable row level security;
alter table sellyond.idempotency_keys enable row level security;
revoke all on sellyond.ozon_keyword_collector_tokens,sellyond.collection_runs,sellyond.dim_skus,sellyond.fact_sku_window_snapshot,
  sellyond.fact_query_window_snapshot,sellyond.fact_serp_check,sellyond.dim_term_translations,sellyond.optimization_batches,
  sellyond.serp_check_jobs,sellyond.idempotency_keys from public,anon,authenticated;
commit;
