//! 本地 SQLite 存储入口。所有连接访问都经过同一互斥锁，保证进程内写入串行。
use rusqlite::{Connection, OptionalExtension};
use std::{fs, path::{Path, PathBuf}, sync::Mutex, time::Duration};

const MIGRATION_001: &str = include_str!("../migrations/001_init.sql");
const MIGRATION_002: &str = include_str!("../migrations/002_business_ipc.sql");
const MIGRATION_003: &str = include_str!("../migrations/003_keyword_currency.sql");
const MIGRATION_004: &str = include_str!("../migrations/004_keyword_store_id_merge.sql");
const MIGRATION_005: &str = include_str!("../migrations/005_procurement_import_detail.sql");
const MIGRATION_006: &str = include_str!("../migrations/006_ozon_order_delivery_detail.sql");
const MIGRATION_007: &str = include_str!("../migrations/007_online_product_source_created_at.sql");
const MIGRATION_008: &str = include_str!("../migrations/008_procurement_order_code.sql");
const MIGRATION_009: &str = include_str!("../migrations/009_supplier_business_code.sql");
const MIGRATION_010: &str = include_str!("../migrations/010_sync_error_details.sql");
const MIGRATIONS: [(i64, &str); 10] = [(1, MIGRATION_001), (2, MIGRATION_002), (3, MIGRATION_003), (4, MIGRATION_004), (5, MIGRATION_005), (6, MIGRATION_006), (7, MIGRATION_007), (8, MIGRATION_008), (9, MIGRATION_009), (10, MIGRATION_010)];

/// 在隔离的恢复暂存库上完整性检查并从旧版本顺序升级到当前版本。
pub(crate) fn prepare_restore_database(path: &Path) -> rusqlite::Result<()> {
    let connection = Connection::open(path)?;
    connection.pragma_update(None, "foreign_keys", "ON")?;
    let integrity: String = connection.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    if integrity != "ok" { return Err(rusqlite::Error::InvalidQuery); }
    let version: i64 = connection.query_row("SELECT coalesce(max(version),0) FROM schema_migrations", [], |row| row.get(0))?;
    if version > 10 { return Err(rusqlite::Error::InvalidQuery); }
    for (next, migration) in MIGRATIONS {
        let applied: Option<i64> = connection.query_row("SELECT version FROM schema_migrations WHERE version=?1", [next], |row| row.get(0)).optional()?;
        if applied.is_none() {
            let transaction = connection.unchecked_transaction()?;
            if next == 10 {
                ensure_column(&transaction, "sync_state", "error")?;
                ensure_column(&transaction, "sync_events", "message")?;
            } else {
                transaction.execute_batch(migration)?;
            }
            transaction.execute("INSERT INTO schema_migrations(version, applied_at) VALUES (?1, strftime('%Y-%m-%dT%H:%M:%fZ','now'))", [next])?;
            transaction.commit()?;
        }
    }
    ensure_sync_error_columns(&connection)?;
    let final_version: i64 = connection.query_row("SELECT coalesce(max(version),0) FROM schema_migrations", [], |row| row.get(0))?;
    if final_version != 10 { return Err(rusqlite::Error::InvalidQuery); }
    Ok(())
}

/// 线程安全数据库句柄；不把原始 Connection 暴露给 IPC 或业务调用方。
pub struct Database {
    path: PathBuf,
    connection: Mutex<Option<Connection>>,
}

impl Database {
    /// 打开本地文件，设置连接级 PRAGMA，并按版本事务式运行迁移。
    pub fn open(path: impl AsRef<Path>) -> rusqlite::Result<Self> {
        let path = path.as_ref().to_path_buf();
        let connection = Connection::open(&path)?;
        connection.busy_timeout(Duration::from_millis(5000))?;
        connection.pragma_update(None, "journal_mode", "WAL")?;
        connection.pragma_update(None, "foreign_keys", "ON")?;
        connection.pragma_update(None, "synchronous", "NORMAL")?;
        connection.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
        )?;
        let initial_version: i64 = connection.query_row("SELECT coalesce(max(version),0) FROM schema_migrations", [], |row| row.get(0))?;
        if initial_version > 10 { return Err(rusqlite::Error::InvalidQuery); }
        for (next, migration) in MIGRATIONS {
            let applied: Option<i64> = connection.query_row("SELECT version FROM schema_migrations WHERE version=?1", [next], |row| row.get(0)).optional()?;
            if applied.is_some() { continue; }
            let transaction = connection.unchecked_transaction()?;
            if next == 10 {
                ensure_column(&transaction, "sync_state", "error")?;
                ensure_column(&transaction, "sync_events", "message")?;
            } else {
                transaction.execute_batch(migration)?;
            }
            transaction.execute("INSERT INTO schema_migrations(version, applied_at) VALUES (?1, strftime('%Y-%m-%dT%H:%M:%fZ','now'))", [next])?;
            transaction.commit()?;
        }
        ensure_sync_error_columns(&connection)?;
        let final_version: i64 = connection.query_row("SELECT coalesce(max(version),0) FROM schema_migrations", [], |row| row.get(0))?;
        if final_version != 10 { return Err(rusqlite::Error::InvalidQuery); }
        Ok(Self { path, connection: Mutex::new(Some(connection)) })
    }

    /// 执行单条受控写入；mutating callbacks 串行占用唯一连接。
    pub fn execute(&self, sql: &str, values: &[&dyn rusqlite::ToSql]) -> rusqlite::Result<usize> {
        self.connection.lock().expect("SQLite writer mutex poisoned").as_ref().expect("SQLite connection unavailable").execute(sql, values)
    }

    /// 读取健康检查所需的 SQLite 运行状态。
    pub fn health(&self) -> rusqlite::Result<DbHealth> {
        let guard = self.connection.lock().expect("SQLite writer mutex poisoned");
        let connection = guard.as_ref().expect("SQLite connection unavailable");
        let foreign_keys: i64 = connection.query_row("PRAGMA foreign_keys", [], |row| row.get(0))?;
        let journal_mode: String = connection.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
        let synchronous: i64 = connection.query_row("PRAGMA synchronous", [], |row| row.get(0))?;
        let migration_version: i64 = connection.query_row("SELECT coalesce(max(version),0) FROM schema_migrations", [], |row| row.get(0))?;
        let sync_error_fields_present = has_column(connection, "sync_state", "error")? && has_column(connection, "sync_events", "message")?;
        Ok(DbHealth { foreign_keys: foreign_keys == 1, journal_mode, synchronous, migration_version, sync_error_fields_present })
    }

    /// 在给定连接中执行只读查询，供 bundle 导入及内部验证使用。
    pub fn with_connection<T>(&self, callback: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> rusqlite::Result<T> {
        let guard = self.connection.lock().expect("SQLite writer mutex poisoned");
        callback(guard.as_ref().expect("SQLite connection unavailable"))
    }

    /// 在唯一写锁内向 bundle 导入器提供可变连接。
    pub fn with_connection_mut<T>(&self, callback: impl FnOnce(&mut Connection) -> Result<T, String>) -> Result<T, String> {
        let mut guard = self.connection.lock().map_err(|_| "SQLite writer mutex poisoned".to_owned())?;
        callback(guard.as_mut().expect("SQLite connection unavailable"))
    }

    /// 在唯一写锁内替换数据库文件，失败时恢复旧文件并重新打开旧连接。
    pub fn replace_database_file(&self, replacement: &Path) -> rusqlite::Result<()> {
        let mut guard = self.connection.lock().map_err(|_| rusqlite::Error::InvalidQuery)?;
        let old_connection = guard.take().ok_or(rusqlite::Error::InvalidQuery)?;
        drop(old_connection);
        let wal = sidecar(&self.path, "-wal");
        let shm = sidecar(&self.path, "-shm");
        for sidecar in [&wal, &shm] {
            if let Err(error) = remove_if_present(sidecar) {
                *guard = Some(open_existing(&self.path)?);
                return Err(rusqlite::Error::InvalidPath(if error.kind() == std::io::ErrorKind::NotFound { self.path.clone() } else { sidecar.clone() }));
            }
        }
        let previous = sidecar(&self.path, ".restore-previous");
        if remove_if_present(&previous).is_err() {
            *guard = Some(open_existing(&self.path)?);
            return Err(rusqlite::Error::InvalidPath(previous));
        }
        let had_previous = self.path.exists();
        let operation = (|| -> std::io::Result<()> {
            if had_previous { fs::rename(&self.path, &previous)?; }
            if let Err(error) = fs::rename(replacement, &self.path) {
                if had_previous { let _ = fs::rename(&previous, &self.path); }
                return Err(error);
            }
            Ok(())
        })();
        if operation.is_err() {
            *guard = Some(open_existing(&self.path)?);
            return Err(rusqlite::Error::InvalidPath(self.path.clone()));
        }
        match open_existing(&self.path) {
            Ok(connection) => {
                *guard = Some(connection);
                if had_previous { let _ = fs::remove_file(previous); }
                Ok(())
            }
            Err(error) => {
                let _ = fs::remove_file(&self.path);
                if had_previous { let _ = fs::rename(&previous, &self.path); }
                *guard = Some(open_existing(&self.path)?);
                Err(error)
            }
        }
    }
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf { PathBuf::from(format!("{}{suffix}", path.to_string_lossy())) }

fn has_column(connection: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    let mut query = connection.prepare(&format!("PRAGMA table_info({table})"))?;
    let columns = query.query_map([], |row| row.get::<_, String>(1))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(columns.iter().any(|name| name == column))
}

fn ensure_column(connection: &Connection, table: &str, column: &str) -> rusqlite::Result<()> {
    if has_column(connection, table, column)? { return Ok(()); }
    match (table, column) {
        ("sync_state", "error") => connection.execute_batch("ALTER TABLE sync_state ADD COLUMN error TEXT;"),
        ("sync_events", "message") => connection.execute_batch("ALTER TABLE sync_events ADD COLUMN message TEXT;"),
        _ => Err(rusqlite::Error::InvalidQuery),
    }
}

fn ensure_sync_error_columns(connection: &Connection) -> rusqlite::Result<()> {
    let transaction = connection.unchecked_transaction()?;
    ensure_column(&transaction, "sync_state", "error")?;
    ensure_column(&transaction, "sync_events", "message")?;
    transaction.commit()
}
fn remove_if_present(path: &Path) -> std::io::Result<()> { match fs::remove_file(path) { Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()), result => result } }

/// 重新应用 PRAGMA 并确认恢复库包含受支持的迁移版本。
fn open_existing(path: &Path) -> rusqlite::Result<Connection> {
    let connection = Connection::open(path)?;
    connection.busy_timeout(Duration::from_millis(5000))?;
    connection.pragma_update(None, "journal_mode", "WAL")?;
    connection.pragma_update(None, "foreign_keys", "ON")?;
    connection.pragma_update(None, "synchronous", "NORMAL")?;
    let version: i64 = connection.query_row("SELECT coalesce(max(version),0) FROM schema_migrations", [], |row| row.get(0))?;
    if version != 10 { return Err(rusqlite::Error::InvalidQuery); }
    Ok(connection)
}

#[derive(serde::Serialize)]
pub struct DbHealth { pub foreign_keys: bool, pub journal_mode: String, pub synchronous: i64, pub migration_version: i64, pub sync_error_fields_present: bool }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_is_idempotent_and_pragmas_are_set() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("test.sqlite3");
        let db = Database::open(&path).unwrap();
        db.execute("INSERT INTO organizations(id,name) VALUES('local','Local')", &[]).unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        let health = db.health().unwrap();
        assert!(health.foreign_keys);
        assert_eq!(health.journal_mode.to_lowercase(), "wal");
        assert_eq!(health.synchronous, 1);
        assert_eq!(health.migration_version, 10);
        let table_count: i64 = db.with_connection(|connection| connection.query_row("SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'schema_migrations'", [], |row| row.get(0))).unwrap();
        assert!(table_count >= 22);
        let count: i64 = db.with_connection(|connection| connection.query_row("SELECT count(*) FROM schema_migrations", [], |row| row.get(0))).unwrap();
        assert_eq!(count, 10);
    }

    #[test]
    fn migration_seven_backfills_ozon_creation_time_from_existing_raw_json() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("legacy-products.sqlite3");
        let connection = Connection::open(&path).unwrap();
        connection.execute_batch("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL);").unwrap();
        for (version, migration) in MIGRATIONS.into_iter().take(6) {
            connection.execute_batch(migration).unwrap();
            connection.execute("INSERT INTO schema_migrations(version,applied_at) VALUES(?1,'synthetic')", [version]).unwrap();
        }
        connection.execute("INSERT INTO organizations(id,name) VALUES('local','Synthetic')", []).unwrap();
        connection.execute("INSERT INTO channel_accounts(id,organization_id,name) VALUES('store','local','Synthetic')", []).unwrap();
        connection.execute("INSERT INTO online_products(organization_id,store_id,product_id,name,status,raw_json,observed_at) VALUES('local','store','synthetic','Synthetic','on_sale',?1,'2026-12-29')", [r#"{"info":{"created_at":"2025-02-03T04:05:06+03:00"}}"#]).unwrap();
        drop(connection);

        let database = Database::open(&path).unwrap();
        assert_eq!(database.health().unwrap().migration_version, 10);
        let created_at: Option<String> = database.with_connection(|connection| connection.query_row("SELECT source_created_at FROM online_products WHERE product_id='synthetic'", [], |row| row.get(0))).unwrap();
        assert_eq!(created_at.as_deref(), Some("2025-02-03T01:05:06.000Z"));
    }

    #[test]
    fn migration_ten_adds_sync_error_fields_to_v9_without_losing_sync_rows() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("v9-sync.sqlite3");
        let connection = Connection::open(&path).unwrap();
        connection.execute_batch("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL);").unwrap();
        for (version, migration) in MIGRATIONS.into_iter().take(9) {
            let transaction = connection.unchecked_transaction().unwrap();
            transaction.execute_batch(migration).unwrap();
            transaction.execute("INSERT INTO schema_migrations(version,applied_at) VALUES(?1,'synthetic')", [version]).unwrap();
            transaction.commit().unwrap();
        }
        connection.execute("INSERT INTO sync_state(organization_id,source,status,started_at,last_success_at,error_code) VALUES('local','ozon_products','failed','2026-12-29T12:00:00Z','2026-12-28T12:00:00Z','sync_failed')", []).unwrap();
        connection.execute("INSERT INTO sync_events(id,organization_id,source,event_type,occurred_at,details_json) VALUES('v9-event','local','ozon_products','failed','2026-12-29T12:00:00Z','{}')", []).unwrap();
        drop(connection);

        let database = Database::open(&path).unwrap();
        assert_eq!(database.health().unwrap().migration_version, 10);
        let preserved: (String, Option<String>, Option<String>, i64) = database.with_connection(|connection| connection.query_row(
            "SELECT s.status,s.last_success_at,s.error_code,(SELECT count(*) FROM sync_events e WHERE e.id='v9-event') FROM sync_state s WHERE s.organization_id='local' AND s.source='ozon_products'",
            [], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)),
        )).unwrap();
        assert_eq!(preserved.0, "failed");
        assert_eq!(preserved.1.as_deref(), Some("2026-12-28T12:00:00Z"));
        assert_eq!(preserved.2.as_deref(), Some("sync_failed"));
        assert_eq!(preserved.3, 1);
        assert!(database.health().unwrap().sync_error_fields_present);
    }

    #[test]
    fn migration_ten_repairs_existing_columns_without_duplicate_alter_and_survives_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("partially-migrated-v10.sqlite3");
        let connection = Connection::open(&path).unwrap();
        connection.execute_batch("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL);").unwrap();
        for (version, migration) in MIGRATIONS.into_iter().take(9) {
            connection.execute_batch(migration).unwrap();
            connection.execute("INSERT INTO schema_migrations(version,applied_at) VALUES(?1,'synthetic')", [version]).unwrap();
        }
        connection.execute_batch("ALTER TABLE sync_state ADD COLUMN error TEXT; INSERT INTO schema_migrations(version,applied_at) VALUES(10,'partial');").unwrap();
        drop(connection);
        let database = Database::open(&path).unwrap();
        assert!(database.health().unwrap().sync_error_fields_present);
        drop(database);
        let reopened = Database::open(&path).unwrap();
        assert_eq!(reopened.health().unwrap().migration_version, 10);
        assert!(reopened.health().unwrap().sync_error_fields_present);
    }

    #[test]
    fn migration_eight_backfills_order_codes_without_changing_procurement_references() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("legacy-procurement.sqlite3");
        let connection = Connection::open(&path).unwrap();
        connection.pragma_update(None, "foreign_keys", "ON").unwrap();
        connection.execute_batch("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL);").unwrap();
        for (version, migration) in MIGRATIONS.into_iter().take(7) {
            connection.execute_batch(migration).unwrap();
            connection.execute("INSERT INTO schema_migrations(version,applied_at) VALUES(?1,'synthetic')", [version]).unwrap();
        }
        connection.execute("INSERT INTO organizations(id,name) VALUES('local','Synthetic')", []).unwrap();
        connection.execute("INSERT INTO skus(organization_id,id,code,name) VALUES('local','sku-1','SYN-SKU','Synthetic')", []).unwrap();
        connection.execute("INSERT INTO procurement_orders(id,organization_id,order_number,supplier_name,currency,total_amount_minor,ordered_at,created_at) VALUES
            ('po-serial','local','EXT-SERIAL','Synthetic','CNY',1200,'46114.5','2026-04-02 00:00:00'),
            ('po-iso','local','EXT-ISO','Synthetic','CNY',1300,'2026-04-02T10:00:00Z','2026-04-02 00:00:00'),
            ('po-empty','local','EXT-EMPTY','Synthetic','CNY',1400,'not-a-date','2026-03-01 00:00:00')", []).unwrap();
        connection.execute("INSERT INTO procurement_order_lines(id,organization_id,procurement_order_id,line_number,sku_id,product_name,quantity,unit_amount_minor) VALUES('line-kept','local','po-serial',1,'sku-1','Synthetic line',2,600)", []).unwrap();
        connection.execute("INSERT INTO procurement_ledgers(organization_id,id,procurement_order_id,ledger_type,amount_minor,currency,note) VALUES('local','ledger-kept','po-serial','purchase',1200,'CNY','synthetic')", []).unwrap();
        connection.execute("INSERT INTO procurement_import_flags(organization_id,source_key,procurement_order_id,raw_json) VALUES('local','import-kept','po-serial','{}')", []).unwrap();
        connection.execute("INSERT INTO channel_accounts(id,organization_id,name) VALUES('store','local','Synthetic')", []).unwrap();
        connection.execute("INSERT INTO idempotency_keys(organization_id,store_id,endpoint,idempotency_key,request_sha256,status_code,response_body,expires_at) VALUES('local','store','synthetic','key-kept',?1,200,'{}','2027-01-01')", ["a".repeat(64)]).unwrap();
        drop(connection);

        prepare_restore_database(&path).unwrap();
        let database = Database::open(&path).unwrap();
        assert_eq!(database.health().unwrap().migration_version, 10);
        let orders = database.with_connection(|connection| {
            let mut query = connection.prepare("SELECT id,order_number,order_code FROM procurement_orders ORDER BY order_code")?;
            let rows = query.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        }).unwrap();
        assert_eq!(orders.iter().map(|row| row.0.as_str()).collect::<Vec<_>>(), ["po-iso", "po-serial", "po-empty"]);
        assert_eq!(orders.iter().map(|row| row.2.as_str()).collect::<Vec<_>>(), ["PO20260402-000001", "PO20260402-000002", "PO20260402-000003"]);
        assert_eq!(orders.iter().map(|row| row.1.as_str()).collect::<Vec<_>>(), ["EXT-ISO", "EXT-SERIAL", "EXT-EMPTY"]);
        let preserved: (String, Option<String>, String, i64, i64, String, i64) = database.with_connection(|connection| connection.query_row(
            "SELECT l.id,l.sku_id,l.purpose,(SELECT count(*) FROM procurement_ledgers),(SELECT count(*) FROM procurement_import_flags),(SELECT source_key FROM procurement_import_flags),(SELECT count(*) FROM idempotency_keys) FROM procurement_order_lines l WHERE l.id='line-kept'",
            [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?)),
        )).unwrap();
        assert_eq!(preserved, ("line-kept".into(), Some("sku-1".into()), "unclassified".into(), 1, 1, "import-kept".into(), 1));
    }

    #[test]
    fn migration_nine_supplier_codes_is_idempotent_and_keeps_foreign_keys() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("legacy-suppliers.sqlite3");
        let connection = Connection::open(&path).unwrap();
        connection.pragma_update(None, "foreign_keys", "ON").unwrap();
        connection.execute_batch("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL);").unwrap();
        for (version, migration) in MIGRATIONS.into_iter().take(8) {
            connection.execute_batch(migration).unwrap();
            connection.execute("INSERT INTO schema_migrations(version,applied_at) VALUES(?1,'synthetic')", [version]).unwrap();
        }
        connection.execute("INSERT INTO organizations(id,name) VALUES('local','Synthetic')", []).unwrap();
        connection.execute("INSERT INTO suppliers(organization_id,id,name,created_at,updated_at) VALUES('local','supplier-old-a','Synthetic supplier A','2026-12-02 10:00:00','2026-12-02 10:00:00'),('local','supplier-old-b','Synthetic supplier B','2026-12-29 10:00:00','2026-12-29 10:00:00'),('local','supplier-old-c','Synthetic supplier C','2026-11-30 10:00:00','2026-11-30 10:00:00'),('local','supplier-old-unknown','Synthetic supplier unknown','not-a-date','not-a-date')", []).unwrap();
        connection.execute("INSERT INTO procurement_orders(id,organization_id,order_code,order_number,supplier_name,currency,total_amount_minor,supplier_id) VALUES('po-linked','local','PO20261229-000001','SYN-PO','Synthetic supplier A','CNY',100,'supplier-old-a')", []).unwrap();
        connection.execute("INSERT INTO procurement_import_flags(organization_id,source_key,procurement_order_id,raw_json) VALUES('local','synthetic-1688-source','po-linked','{}')", []).unwrap();
        drop(connection);

        prepare_restore_database(&path).unwrap();
        let database = Database::open(&path).unwrap();
        let values = database.with_connection(|connection| {
            let mut query = connection.prepare("SELECT id,supplier_code FROM suppliers ORDER BY id")?;
            let rows = query.query_map([], |row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            let linked: String = connection.query_row("SELECT supplier_id FROM procurement_orders WHERE id='po-linked'", [], |row| row.get(0))?;
            Ok((rows, linked))
        }).unwrap();
        let current_month = chrono::Utc::now().format("%y%m").to_string();
        let fallback_sequence = if current_month == "2612" { 3 } else { 1 };
        let fallback_code = format!("SP{current_month}{fallback_sequence:04}");
        assert_eq!(values.0, vec![("supplier-old-a".into(),"SP26120001".into()),("supplier-old-b".into(),"SP26120002".into()),("supplier-old-c".into(),"SP26110001".into()),("supplier-old-unknown".into(),fallback_code)]);
        assert_eq!(values.1, "supplier-old-a");
        let linked_source = database.with_connection(|connection| connection.query_row("SELECT creation_source || ':' || last_actor_type || ':' || last_actor_name FROM suppliers WHERE id='supplier-old-a'", [], |row| row.get::<_,String>(0))).unwrap();
        let unknown_source = database.with_connection(|connection| connection.query_row("SELECT creation_source || ':' || last_actor_type || ':' || last_actor_name FROM suppliers WHERE id='supplier-old-b'", [], |row| row.get::<_,String>(0))).unwrap();
        assert_eq!(linked_source, "1688_import:integration:1688 导入");
        assert_eq!(unknown_source, "legacy_unknown:unknown:历史记录");
        let before = values.0;
        drop(database);
        let database = Database::open(&path).unwrap();
        let after = database.with_connection(|connection| {
            let mut query = connection.prepare("SELECT id,supplier_code FROM suppliers ORDER BY id")?;
            let rows = query.query_map([], |row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        }).unwrap();
        assert_eq!(after, before);
        assert_eq!(database.with_connection(|connection| connection.query_row("SELECT count(*) FROM suppliers", [], |row| row.get::<_,i64>(0))).unwrap(), 4);
    }

    #[test]
    fn legacy_keyword_store_rows_merge_to_ozon_without_losing_winners() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("legacy-keywords.sqlite3");
        let connection = Connection::open(&path).unwrap();
        connection.pragma_update(None, "foreign_keys", "ON").unwrap();
        connection.execute_batch("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);").unwrap();
        for (version, migration) in [(1, MIGRATION_001), (2, MIGRATION_002), (3, MIGRATION_003)] {
            let transaction = connection.unchecked_transaction().unwrap();
            transaction.execute_batch(migration).unwrap();
            transaction.execute("INSERT INTO schema_migrations(version,applied_at) VALUES(?1,'synthetic')", [version]).unwrap();
            transaction.commit().unwrap();
        }
        connection.execute("INSERT INTO organizations(id,name) VALUES('local','Synthetic')", []).unwrap();
        connection.execute("INSERT INTO channel_accounts(id,organization_id,name) VALUES('ozon-local','local','Legacy'),('ozon','local','Canonical')", []).unwrap();
        connection.execute("INSERT INTO keyword_review_notes(organization_id,id,store_id,sku,query_norm,note,reviewed_at) VALUES
            ('local','old-only','ozon-local','sku','only','legacy only','2026-01-03T00:00:00Z'),
            ('local','old-newer','ozon-local','sku','old-newer','legacy note','2026-01-03T00:00:00Z'),
            ('local','ozon-newer','ozon-local','sku','ozon-newer','legacy note preserved','2026-01-01T00:00:00Z')", []).unwrap();
        connection.execute("INSERT INTO dim_term_translations(organization_id,store_id,query_norm,query_sample_ru,token_set_norm,zh_translation,human_verified,updated_at) VALUES
            ('local','ozon-local','only','only','only','legacy only',0,'2026-01-01 00:00:00'),
            ('local','ozon-local','prefer-human','prefer-human','prefer-human','verified legacy',1,'2026-01-01 00:00:00'),
            ('local','ozon','prefer-human','prefer-human','prefer-human','unverified canonical',0,'2026-01-03 00:00:00'),
            ('local','ozon-local','prefer-latest','prefer-latest','prefer-latest','newer legacy',0,'2026-01-03 00:00:00'),
            ('local','ozon','prefer-latest','prefer-latest','prefer-latest','older canonical',0,'2026-01-02 00:00:00'),
            ('local','ozon-local','prefer-verified','prefer-verified','prefer-verified','unverified newer legacy',0,'2026-01-04 00:00:00'),
            ('local','ozon','prefer-verified','prefer-verified','prefer-verified','verified canonical',1,'2026-01-01 00:00:00')", []).unwrap();
        drop(connection);

        let database = Database::open(&path).unwrap();
        assert_eq!(database.health().unwrap().migration_version, 10);
        database.with_connection(|connection| {
            let legacy_notes: i64 = connection.query_row("SELECT count(*) FROM keyword_review_notes WHERE organization_id='local' AND store_id='ozon-local'", [], |row| row.get(0))?;
            let legacy_translations: i64 = connection.query_row("SELECT count(*) FROM dim_term_translations WHERE organization_id='local' AND store_id='ozon-local'", [], |row| row.get(0))?;
            let ozon_notes: i64 = connection.query_row("SELECT count(*) FROM keyword_review_notes WHERE organization_id='local' AND store_id='ozon'", [], |row| row.get(0))?;
            let ozon_translations: i64 = connection.query_row("SELECT count(*) FROM dim_term_translations WHERE organization_id='local' AND store_id='ozon'", [], |row| row.get(0))?;
            assert_eq!((legacy_notes, legacy_translations, ozon_notes, ozon_translations), (0, 0, 3, 4));
            let latest_note: String = connection.query_row("SELECT note FROM keyword_review_notes WHERE organization_id='local' AND id='old-newer' AND store_id='ozon'", [], |row| row.get(0))?;
            let moved_note: String = connection.query_row("SELECT note FROM keyword_review_notes WHERE organization_id='local' AND id='ozon-newer' AND store_id='ozon'", [], |row| row.get(0))?;
            assert_eq!((latest_note.as_str(), moved_note.as_str()), ("legacy note", "legacy note preserved"));
            let translations: Vec<(String, i64)> = ["only", "prefer-human", "prefer-latest", "prefer-verified"].into_iter().map(|norm| connection.query_row("SELECT zh_translation,human_verified FROM dim_term_translations WHERE organization_id='local' AND store_id='ozon' AND query_norm=?1", [norm], |row| Ok((row.get(0)?,row.get(1)?)))).collect::<rusqlite::Result<_>>()?;
            assert_eq!(translations, vec![("legacy only".into(),0),("verified legacy".into(),1),("newer legacy".into(),0),("verified canonical".into(),1)]);
            Ok(())
        }).unwrap();

        database.with_connection(|connection| connection.execute_batch(MIGRATION_004)).unwrap();
        let repeated: i64 = database.with_connection(|connection| connection.query_row("SELECT count(*) FROM dim_term_translations WHERE organization_id='local' AND store_id='ozon'", [], |row| row.get(0))).unwrap();
        assert_eq!(repeated, 4);
        let repeated_winners: Vec<(String, i64)> = database.with_connection(|connection| ["only", "prefer-human", "prefer-latest", "prefer-verified"].into_iter().map(|norm| connection.query_row("SELECT zh_translation,human_verified FROM dim_term_translations WHERE organization_id='local' AND store_id='ozon' AND query_norm=?1", [norm], |row| Ok((row.get(0)?,row.get(1)?)))).collect::<rusqlite::Result<_>>()).unwrap();
        assert_eq!(repeated_winners, vec![("legacy only".into(),0),("verified legacy".into(),1),("newer legacy".into(),0),("verified canonical".into(),1)]);
    }

    #[test]
    fn optimization_batches_are_append_only() {
        let db = Database::open(":memory:").unwrap();
        db.execute("INSERT INTO organizations(id,name) VALUES('local','Local')", &[]).unwrap();
        db.execute("INSERT INTO channel_accounts(id,organization_id,name) VALUES('store','local','Store')", &[]).unwrap();
        db.execute("INSERT INTO dim_skus(organization_id,store_id,sku,product_name,listing_status) VALUES('local','store','sku','Product','active')", &[]).unwrap();
        db.execute("INSERT INTO optimization_batches(batch_id,organization_id,store_id,sku,effective_at,batch_type,changed_fields_json) VALUES('batch','local','store','sku','2026-01-01T00:00:00Z','title','[]')", &[]).unwrap();
        assert!(db.execute("UPDATE optimization_batches SET hypothesis='changed' WHERE batch_id='batch'", &[]).is_err());
        assert!(db.execute("DELETE FROM optimization_batches WHERE batch_id='batch'", &[]).is_err());
    }
}
