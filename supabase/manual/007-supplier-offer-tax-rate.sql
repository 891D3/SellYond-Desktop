-- SellYond 供应商报价补充明确税率，并允许报价尚未提供供应商货号。
-- 依赖 006-inventory-master-data.sql；只调整 SellYond 自有主数据表。

begin;

alter table sellyond.supplier_offers
  add column if not exists tax_rate_percent numeric(9,4);

alter table sellyond.supplier_offers
  drop constraint if exists supplier_offers_tax_rate_check;

alter table sellyond.supplier_offers
  add constraint supplier_offers_tax_rate_check
  check (tax_rate_percent is null or tax_rate_percent >= 0);

alter table sellyond.supplier_skus
  alter column supplier_sku_code drop not null;

commit;
