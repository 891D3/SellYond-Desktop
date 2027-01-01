-- 008：供应商货号允许留空；只有实际填写的货号需要在同一组织、同一供应商下唯一。
-- 依赖 006-inventory-master-data.sql 与 007-supplier-offer-tax-rate.sql。
-- 仅调整 SellYond 自有表；由用户在 Supabase SQL Editor 手工审阅并执行。

begin;

alter table sellyond.supplier_skus
  drop constraint if exists supplier_skus_code_unique;

create unique index if not exists supplier_skus_code_unique
  on sellyond.supplier_skus (organization_id, supplier_id, supplier_sku_code)
  where supplier_sku_code is not null and btrim(supplier_sku_code) <> '';

commit;
