-- 供应商业务编码与创建时间回填。只修改业务编码，不改供应商主键或外键。
ALTER TABLE suppliers ADD COLUMN supplier_code TEXT;
ALTER TABLE suppliers ADD COLUMN creation_source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE suppliers ADD COLUMN last_actor_type TEXT NOT NULL DEFAULT 'user';
ALTER TABLE suppliers ADD COLUMN last_actor_name TEXT NOT NULL DEFAULT '本地用户';

CREATE UNIQUE INDEX suppliers_business_code_unique
  ON suppliers(organization_id, supplier_code)
  WHERE supplier_code IS NOT NULL;

CREATE TABLE supplier_code_counters (
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  yymm TEXT NOT NULL CHECK(length(yymm) = 4),
  next_value INTEGER NOT NULL CHECK(next_value > 0),
  PRIMARY KEY(organization_id, yymm)
);

-- 存量 supplier- 内部编码按有效创建时间分组，逐月从 0001 续排；
-- 已存在的合法 SP 编码保持不变，并由下方递归计数跳过对应月内序号。
CREATE TEMP TABLE supplier_code_migration_max(organization_id TEXT NOT NULL, yymm TEXT NOT NULL, max_sequence INTEGER NOT NULL);
INSERT INTO supplier_code_migration_max(organization_id,yymm,max_sequence)
SELECT organization_id, substr(supplier_code,3,4), max(CAST(substr(supplier_code,7) AS INTEGER))
FROM suppliers
WHERE supplier_code IS NOT NULL AND substr(supplier_code,1,2) = 'SP'
  AND substr(supplier_code,7) NOT GLOB '*[^0-9]*' AND length(supplier_code) >= 10
GROUP BY organization_id, substr(supplier_code,3,4);

WITH RECURSIVE legacy AS (
  SELECT id, organization_id,
         CASE WHEN length(created_at) >= 7 AND substr(created_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
                    AND substr(created_at, 6, 2) BETWEEN '01' AND '12'
              THEN substr(created_at, 3, 2) || substr(created_at, 6, 2)
              ELSE substr(strftime('%Y%m', 'now'), 3, 4) END AS yymm,
         row_number() OVER (
           PARTITION BY organization_id,
             CASE WHEN length(created_at) >= 7 AND substr(created_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
                        AND substr(created_at, 6, 2) BETWEEN '01' AND '12'
                  THEN substr(created_at, 3, 2) || substr(created_at, 6, 2)
                  ELSE substr(strftime('%Y%m', 'now'), 3, 4) END
           ORDER BY created_at, id
         ) AS legacy_rank
  FROM suppliers
  WHERE id LIKE 'supplier-%'
), candidates AS (
  SELECT legacy.id, legacy.organization_id, legacy.yymm,
         legacy.legacy_rank + coalesce((
           SELECT max_sequence FROM supplier_code_migration_max existing
           WHERE existing.organization_id = legacy.organization_id AND existing.yymm = legacy.yymm
         ), 0) AS sequence
  FROM legacy
)
UPDATE suppliers
SET supplier_code = 'SP' || (SELECT yymm FROM candidates WHERE candidates.id = suppliers.id)
                    || printf('%04d', (SELECT sequence FROM candidates WHERE candidates.id = suppliers.id))
WHERE id IN (SELECT id FROM candidates)
  AND supplier_code IS NULL;
DROP TABLE supplier_code_migration_max;

-- 仅在导入标记经采购单明确引用供应商时，才把存量来源判为 1688。
UPDATE suppliers
SET creation_source = CASE WHEN EXISTS (
      SELECT 1 FROM procurement_import_flags f
      JOIN procurement_orders p ON p.organization_id = f.organization_id AND p.id = f.procurement_order_id
      WHERE p.organization_id = suppliers.organization_id AND p.supplier_id = suppliers.id
    ) THEN '1688_import' ELSE 'legacy_unknown' END
WHERE id LIKE 'supplier-%';
UPDATE suppliers
SET last_actor_type = CASE WHEN creation_source = '1688_import' THEN 'integration' ELSE 'unknown' END,
    last_actor_name = CASE WHEN creation_source = '1688_import' THEN '1688 导入' ELSE '历史记录' END
WHERE id LIKE 'supplier-%';

INSERT INTO supplier_code_counters(organization_id,yymm,next_value)
SELECT organization_id, substr(supplier_code,3,4), max(CAST(substr(supplier_code,7) AS INTEGER)) + 2
FROM suppliers
WHERE supplier_code IS NOT NULL AND substr(supplier_code,1,2) = 'SP'
GROUP BY organization_id, substr(supplier_code,3,4);

-- 新建记录必须拥有编码；旧数据库在迁移完成后也由该约束保护。
CREATE TRIGGER suppliers_business_code_required_insert
BEFORE INSERT ON suppliers
WHEN NEW.supplier_code IS NULL OR substr(NEW.supplier_code, 1, 2) <> 'SP' OR length(NEW.supplier_code) < 10
  OR substr(NEW.supplier_code, 3, 2) GLOB '*[^0-9]*' OR cast(substr(NEW.supplier_code, 5, 2) AS INTEGER) NOT BETWEEN 1 AND 12
  OR substr(NEW.supplier_code, 7) GLOB '*[^0-9]*'
BEGIN
  SELECT RAISE(ABORT, 'invalid supplier business code');
END;

CREATE TRIGGER suppliers_business_code_required_update
BEFORE UPDATE OF supplier_code ON suppliers
WHEN NEW.supplier_code IS NULL OR substr(NEW.supplier_code, 1, 2) <> 'SP' OR length(NEW.supplier_code) < 10
  OR substr(NEW.supplier_code, 3, 2) GLOB '*[^0-9]*' OR cast(substr(NEW.supplier_code, 5, 2) AS INTEGER) NOT BETWEEN 1 AND 12
  OR substr(NEW.supplier_code, 7) GLOB '*[^0-9]*'
BEGIN
  SELECT RAISE(ABORT, 'invalid supplier business code');
END;
