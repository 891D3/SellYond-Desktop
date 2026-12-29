ALTER TABLE online_products ADD COLUMN source_created_at TEXT;

-- Ozon /v3/product/info/list 在 raw_json.info.created_at 保存商品创建时间。
-- 仅回填 SQLite 可识别的 RFC3339 时间，统一成 UTC ISO-8601，避免脏值影响排序。
UPDATE online_products
SET source_created_at = strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(raw_json, '$.info.created_at'))
WHERE json_valid(raw_json)
  AND json_type(raw_json, '$.info.created_at') = 'text'
  AND strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(raw_json, '$.info.created_at')) IS NOT NULL;
