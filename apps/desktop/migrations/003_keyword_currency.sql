ALTER TABLE fact_sku_window_snapshot
    ADD COLUMN currency TEXT NOT NULL DEFAULT 'CNY' CHECK(currency IN ('CNY','RUB'));
ALTER TABLE fact_query_window_snapshot
    ADD COLUMN currency TEXT NOT NULL DEFAULT 'CNY' CHECK(currency IN ('CNY','RUB'));
ALTER TABLE fact_serp_check
    ADD COLUMN currency TEXT NOT NULL DEFAULT 'CNY' CHECK(currency IN ('CNY','RUB'));
