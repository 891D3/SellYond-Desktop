-- 为本地采购单新增系统内部编号；外部 1688 单号、主键及关联表保持原值。
ALTER TABLE procurement_orders ADD COLUMN order_code TEXT;
ALTER TABLE procurement_order_lines ADD COLUMN purpose TEXT NOT NULL DEFAULT 'unclassified'
    CHECK(purpose IN ('unclassified', 'cross_border_stock', 'gift', 'consumable', 'personal_use'));

-- 兼容既有 ISO 时间和遗留 Excel serial；SQLite datetime() 无法解析的值按空时间处理。
WITH normalized AS (
    SELECT id, organization_id,
        CASE
            WHEN ordered_at IS NOT NULL
                AND trim(ordered_at) <> ''
                AND trim(ordered_at) NOT GLOB '*[^0-9.]*'
                AND CAST(ordered_at AS REAL) >= 0
                AND CAST(ordered_at AS REAL) < 100000
                THEN datetime(julianday('1899-12-30') + CAST(ordered_at AS REAL))
            WHEN datetime(ordered_at) IS NOT NULL THEN datetime(ordered_at)
            ELSE NULL
        END AS normalized_ordered_at
    FROM procurement_orders
), dated AS (
    SELECT id, organization_id, normalized_ordered_at,
        coalesce(date(normalized_ordered_at), max(date(normalized_ordered_at)) OVER (PARTITION BY organization_id), date('now')) AS document_date
    FROM normalized
), numbered AS (
    SELECT id, organization_id, document_date,
        row_number() OVER (
            PARTITION BY organization_id, document_date
            ORDER BY normalized_ordered_at IS NULL, normalized_ordered_at, id
        ) AS sequence_number
    FROM dated
)
UPDATE procurement_orders
SET order_code = 'PO' || replace(numbered.document_date, '-', '') || '-' || printf('%06d', numbered.sequence_number)
FROM numbered
WHERE procurement_orders.organization_id = numbered.organization_id
  AND procurement_orders.id = numbered.id;

CREATE UNIQUE INDEX procurement_orders_order_code_unique
    ON procurement_orders(organization_id, order_code);

CREATE TRIGGER procurement_orders_order_code_insert_required
BEFORE INSERT ON procurement_orders
WHEN NEW.order_code IS NULL OR trim(NEW.order_code) = ''
BEGIN
    SELECT RAISE(ABORT, 'procurement order_code is required');
END;

CREATE TRIGGER procurement_orders_order_code_update_required
BEFORE UPDATE OF order_code ON procurement_orders
WHEN NEW.order_code IS NULL OR trim(NEW.order_code) = ''
BEGIN
    SELECT RAISE(ABORT, 'procurement order_code is required');
END;

CREATE TABLE procurement_order_code_counters (
    organization_id TEXT NOT NULL,
    document_date TEXT NOT NULL CHECK(length(document_date) = 10),
    next_value INTEGER NOT NULL CHECK(next_value > 0),
    PRIMARY KEY(organization_id, document_date),
    FOREIGN KEY(organization_id) REFERENCES organizations(id) ON DELETE RESTRICT
);

INSERT INTO procurement_order_code_counters(organization_id, document_date, next_value)
SELECT organization_id, substr(order_code, 3, 4) || '-' || substr(order_code, 7, 2) || '-' || substr(order_code, 9, 2),
       max(CAST(substr(order_code, 12) AS INTEGER)) + 1
FROM procurement_orders
GROUP BY organization_id, substr(order_code, 3, 8);
