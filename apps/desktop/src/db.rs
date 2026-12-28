//! 本地 SQLite 存储入口。所有连接访问都经过同一互斥锁，保证进程内写入串行。
use rusqlite::{Connection, OptionalExtension};
use std::{fs, path::{Path, PathBuf}, sync::Mutex, time::Duration};

const MIGRATION_001: &str = include_str!("../migrations/001_init.sql");
const MIGRATION_002: &str = include_str!("../migrations/002_business_ipc.sql");
const MIGRATION_003: &str = include_str!("../migrations/003_keyword_currency.sql");
const MIGRATION_004: &str = include_str!("../migrations/004_keyword_store_id_merge.sql");
const MIGRATION_005: &str = include_str!("../migrations/005_procurement_import_detail.sql");
const MIGRATION_006: &str = include_str!("../migrations/006_ozon_order_delivery_detail.sql");

/// 在隔离的恢复暂存库上完整性检查并从旧版本顺序升级到当前版本。
pub(crate) fn prepare_restore_database(path: &Path) -> rusqlite::Result<()> {
    let connection = Connection::open(path)?;
    connection.pragma_update(None, "foreign_keys", "ON")?;
    let integrity: String = connection.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    if integrity != "ok" { return Err(rusqlite::Error::InvalidQuery); }
    let version: i64 = connection.query_row("SELECT coalesce(max(version),0) FROM schema_migrations", [], |row| row.get(0))?;
    if version > 6 { return Err(rusqlite::Error::InvalidQuery); }
    for (next, migration) in [(1, MIGRATION_001), (2, MIGRATION_002), (3, MIGRATION_003), (4, MIGRATION_004), (5, MIGRATION_005), (6, MIGRATION_006)] {
        let applied: Option<i64> = connection.query_row("SELECT version FROM schema_migrations WHERE version=?1", [next], |row| row.get(0)).optional()?;
        if applied.is_none() {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(migration)?;
            transaction.execute("INSERT INTO schema_migrations(version, applied_at) VALUES (?1, strftime('%Y-%m-%dT%H:%M:%fZ','now'))", [next])?;
            transaction.commit()?;
        }
    }
    let final_version: i64 = connection.query_row("SELECT coalesce(max(version),0) FROM schema_migrations", [], |row| row.get(0))?;
    if final_version != 6 { return Err(rusqlite::Error::InvalidQuery); }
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
        let applied: Option<i64> = connection
            .query_row("SELECT version FROM schema_migrations WHERE version=1", [], |row| row.get(0))
            .optional()?;
        if applied.is_none() {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(MIGRATION_001)?;
            transaction.execute(
                "INSERT INTO schema_migrations(version, applied_at) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
                [],
            )?;
            transaction.commit()?;
        }
        let applied: Option<i64> = connection.query_row("SELECT version FROM schema_migrations WHERE version=2", [], |row| row.get(0)).optional()?;
        if applied.is_none() {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(MIGRATION_002)?;
            transaction.execute("INSERT INTO schema_migrations(version, applied_at) VALUES (2, strftime('%Y-%m-%dT%H:%M:%fZ','now'))", [])?;
            transaction.commit()?;
        }
        let applied: Option<i64> = connection.query_row("SELECT version FROM schema_migrations WHERE version=3", [], |row| row.get(0)).optional()?;
        if applied.is_none() {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(MIGRATION_003)?;
            transaction.execute("INSERT INTO schema_migrations(version, applied_at) VALUES (3, strftime('%Y-%m-%dT%H:%M:%fZ','now'))", [])?;
            transaction.commit()?;
        }
        let applied: Option<i64> = connection.query_row("SELECT version FROM schema_migrations WHERE version=4", [], |row| row.get(0)).optional()?;
        if applied.is_none() {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(MIGRATION_004)?;
            transaction.execute("INSERT INTO schema_migrations(version, applied_at) VALUES (4, strftime('%Y-%m-%dT%H:%M:%fZ','now'))", [])?;
            transaction.commit()?;
        }
        let applied: Option<i64> = connection.query_row("SELECT version FROM schema_migrations WHERE version=5", [], |row| row.get(0)).optional()?;
        if applied.is_none() {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(MIGRATION_005)?;
            transaction.execute("INSERT INTO schema_migrations(version, applied_at) VALUES (5, strftime('%Y-%m-%dT%H:%M:%fZ','now'))", [])?;
            transaction.commit()?;
        }
        let applied: Option<i64> = connection.query_row("SELECT version FROM schema_migrations WHERE version=6", [], |row| row.get(0)).optional()?;
        if applied.is_none() {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(MIGRATION_006)?;
            transaction.execute("INSERT INTO schema_migrations(version, applied_at) VALUES (6, strftime('%Y-%m-%dT%H:%M:%fZ','now'))", [])?;
            transaction.commit()?;
        }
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
        Ok(DbHealth { foreign_keys: foreign_keys == 1, journal_mode, synchronous, migration_version })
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
fn remove_if_present(path: &Path) -> std::io::Result<()> { match fs::remove_file(path) { Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()), result => result } }

/// 重新应用 PRAGMA 并确认恢复库包含受支持的迁移版本。
fn open_existing(path: &Path) -> rusqlite::Result<Connection> {
    let connection = Connection::open(path)?;
    connection.busy_timeout(Duration::from_millis(5000))?;
    connection.pragma_update(None, "journal_mode", "WAL")?;
    connection.pragma_update(None, "foreign_keys", "ON")?;
    connection.pragma_update(None, "synchronous", "NORMAL")?;
    let version: i64 = connection.query_row("SELECT coalesce(max(version),0) FROM schema_migrations", [], |row| row.get(0))?;
    if version != 6 { return Err(rusqlite::Error::InvalidQuery); }
    Ok(connection)
}

#[derive(serde::Serialize)]
pub struct DbHealth { pub foreign_keys: bool, pub journal_mode: String, pub synchronous: i64, pub migration_version: i64 }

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
        assert_eq!(health.migration_version, 6);
        let table_count: i64 = db.with_connection(|connection| connection.query_row("SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'schema_migrations'", [], |row| row.get(0))).unwrap();
        assert!(table_count >= 22);
        let count: i64 = db.with_connection(|connection| connection.query_row("SELECT count(*) FROM schema_migrations", [], |row| row.get(0))).unwrap();
        assert_eq!(count, 6);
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
        assert_eq!(database.health().unwrap().migration_version, 6);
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
