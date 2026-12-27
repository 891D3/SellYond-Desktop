//! 本地 SQLite 存储入口。所有连接访问都经过同一互斥锁，保证进程内写入串行。
use rusqlite::{Connection, OptionalExtension};
use std::{path::Path, sync::Mutex, time::Duration};

const MIGRATION_001: &str = include_str!("../migrations/001_init.sql");

/// 线程安全数据库句柄；不把原始 Connection 暴露给 IPC 或业务调用方。
pub struct Database {
    connection: Mutex<Connection>,
}

impl Database {
    /// 打开本地文件，设置连接级 PRAGMA，并按版本事务式运行迁移。
    pub fn open(path: impl AsRef<Path>) -> rusqlite::Result<Self> {
        let connection = Connection::open(path)?;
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
        Ok(Self { connection: Mutex::new(connection) })
    }

    /// 执行单条受控写入；mutating callbacks 串行占用唯一连接。
    pub fn execute(&self, sql: &str, values: &[&dyn rusqlite::ToSql]) -> rusqlite::Result<usize> {
        self.connection.lock().expect("SQLite writer mutex poisoned").execute(sql, values)
    }

    /// 读取健康检查所需的 SQLite 运行状态。
    pub fn health(&self) -> rusqlite::Result<DbHealth> {
        let connection = self.connection.lock().expect("SQLite writer mutex poisoned");
        let foreign_keys: i64 = connection.query_row("PRAGMA foreign_keys", [], |row| row.get(0))?;
        let journal_mode: String = connection.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
        let synchronous: i64 = connection.query_row("PRAGMA synchronous", [], |row| row.get(0))?;
        let migration_version: i64 = connection.query_row("SELECT coalesce(max(version),0) FROM schema_migrations", [], |row| row.get(0))?;
        Ok(DbHealth { foreign_keys: foreign_keys == 1, journal_mode, synchronous, migration_version })
    }

    /// 在给定连接中执行只读查询，供 bundle 导入及内部验证使用。
    pub fn with_connection<T>(&self, callback: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> rusqlite::Result<T> {
        let connection = self.connection.lock().expect("SQLite writer mutex poisoned");
        callback(&connection)
    }

    /// 在唯一写锁内向 bundle 导入器提供可变连接。
    pub fn with_connection_mut<T>(&self, callback: impl FnOnce(&mut Connection) -> Result<T, String>) -> Result<T, String> {
        let mut connection = self.connection.lock().map_err(|_| "SQLite writer mutex poisoned".to_owned())?;
        callback(&mut connection)
    }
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
        assert_eq!(health.migration_version, 1);
        let table_count: i64 = db.with_connection(|connection| connection.query_row("SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'schema_migrations'", [], |row| row.get(0))).unwrap();
        assert_eq!(table_count, 22);
        let count: i64 = db.with_connection(|connection| connection.query_row("SELECT count(*) FROM schema_migrations", [], |row| row.get(0))).unwrap();
        assert_eq!(count, 1);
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
