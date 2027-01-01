//! 本机备份导出与校验恢复；归档路径限定在固定白名单内。
use serde::{Deserialize, Serialize};
use crate::db::{prepare_restore_database, Database};
use sha2::{Digest, Sha256};
use std::{fs::{self, File, OpenOptions}, io::{self, Read, Write}, path::{Component, Path, PathBuf}};
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

const SCHEMA_VERSION: u32 = 1;
const DATA_FILES: [&str; 4] = ["sellyond.sqlite3", "media", "imports", "config.json"];

#[derive(Serialize, Deserialize)]
struct Manifest { schema_version: u32, files: Vec<FileRecord> }
#[derive(Serialize, Deserialize)]
struct FileRecord { path: String, bytes: u64, sha256: String }

/// 创建一个不会覆盖已有文件的随机临时路径。
fn unique_temp(parent: &Path, name: &str) -> io::Result<(PathBuf, File)> {
    for _ in 0..32 {
        let mut nonce = [0_u8; 16];
        getrandom::getrandom(&mut nonce).map_err(|error| io::Error::new(io::ErrorKind::Other, error.to_string()))?;
        let suffix = nonce.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
        let path = parent.join(format!(".{name}.{suffix}.tmp"));
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::new(io::ErrorKind::AlreadyExists, "无法创建唯一临时文件"))
}

fn hash_file(path: &Path) -> io::Result<(u64, String)> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut bytes = 0_u64;
    let mut buffer = [0_u8; 64 * 1024];
    loop { let count = file.read(&mut buffer)?; if count == 0 { break; } bytes += count as u64; hasher.update(&buffer[..count]); }
    Ok((bytes, format!("{:x}", hasher.finalize())))
}

fn files_under(root: &Path, prefix: &str, output: &mut Vec<(String, PathBuf)>) -> io::Result<()> {
    if !root.exists() { return Ok(()); }
    for entry in fs::read_dir(root)? {
        let entry = entry?; let path = entry.path(); let relative = format!("{prefix}/{}", entry.file_name().to_string_lossy());
        let metadata = fs::symlink_metadata(&path)?;
        if metadata.file_type().is_symlink() { return Err(io::Error::new(io::ErrorKind::InvalidData, "备份目录不得包含符号链接")); }
        if metadata.is_dir() { files_under(&path, &relative, output)?; } else if metadata.is_file() { output.push((relative, path)); }
    }
    Ok(())
}

/// 通过 SQLite VACUUM INTO 获取一致快照，并原子写入 zip 归档。
pub fn backup_export(database: &Path, media: &Path, imports: &Path, config: &Path, destination: &Path, include_secrets: bool) -> io::Result<()> {
    let parent = destination.parent().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "目标路径缺少父目录"))?;
    fs::create_dir_all(parent)?;
    let (snapshot_path, snapshot) = unique_temp(parent, "sellyond-snapshot")?; drop(snapshot);
    let snapshot_sql = snapshot_path.to_string_lossy().replace('\'', "''");
    let snapshot_result = (|| {
        let connection = rusqlite::Connection::open(database).map_err(io::Error::other)?;
        connection.execute_batch(&format!("VACUUM INTO '{snapshot_sql}'")).map_err(io::Error::other)?;
        let mut inputs = vec![("sellyond.sqlite3".to_owned(), snapshot_path.clone())];
        files_under(media, "media", &mut inputs)?; files_under(imports, "imports", &mut inputs)?;
        if include_secrets && config.is_file() { inputs.push(("config.json".into(), config.to_path_buf())); }
        let records = inputs.iter().map(|(name, path)| { let (bytes, sha256) = hash_file(path)?; Ok(FileRecord { path: name.clone(), bytes, sha256 }) }).collect::<io::Result<Vec<_>>>()?;
        let manifest = serde_json::to_vec(&Manifest { schema_version: SCHEMA_VERSION, files: records }).map_err(io::Error::other)?;
        let (temp_path, file) = unique_temp(parent, "sellyond-backup")?;
        let result = (|| {
            let mut archive = ZipWriter::new(file); let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            for (name, path) in inputs { archive.start_file(name, options).map_err(io::Error::other)?; let mut input = File::open(path)?; io::copy(&mut input, &mut archive)?; }
            archive.start_file("manifest.json", options).map_err(io::Error::other)?; archive.write_all(&manifest)?;
            let file = archive.finish().map_err(io::Error::other)?; file.sync_all()?; fs::rename(&temp_path, destination)
        })();
        if result.is_err() { let _ = fs::remove_file(temp_path); }
        result
    })();
    let _ = fs::remove_file(snapshot_path); snapshot_result
}

fn safe_name(name: &str) -> bool {
    let path = Path::new(name);
    !name.contains('\\') && !name.contains(':') && !path.is_absolute() && path.components().all(|part| matches!(part, Component::Normal(_)))
        && (DATA_FILES.iter().any(|allowed| name == *allowed || (*allowed == "media" && name.starts_with("media/")) || (*allowed == "imports" && name.starts_with("imports/"))) || name == "manifest.json")
}

/// 先完整校验归档，再替换目标状态；任何解析或校验失败都不会写入现有数据。
pub fn backup_restore(archive_path: &Path, root: &Path, database: &Database) -> io::Result<()> {
    let mut archive = ZipArchive::new(File::open(archive_path)?).map_err(io::Error::other)?;
    let mut seen = std::collections::BTreeSet::new();
    for index in 0..archive.len() { let item = archive.by_index(index).map_err(io::Error::other)?; let name = item.name().map_err(io::Error::other)?.to_string(); if !safe_name(&name) || !seen.insert(name) { return Err(io::Error::new(io::ErrorKind::InvalidData, "备份包含非法或重复路径")); } }
    let manifest: Manifest = { let mut item = archive.by_name("manifest.json").map_err(io::Error::other)?; serde_json::from_reader(&mut item).map_err(io::Error::other)? };
    if manifest.schema_version != SCHEMA_VERSION { return Err(io::Error::new(io::ErrorKind::InvalidData, "备份 schema 版本不兼容")); }
    let stage = root.with_file_name(format!(".{}-restore-stage", root.file_name().unwrap_or_default().to_string_lossy()));
    if stage.exists() { return Err(io::Error::new(io::ErrorKind::AlreadyExists, "恢复暂存目录已存在")); }
    fs::create_dir_all(&stage)?;
    let result = (|| {
        let mut manifest_names = std::collections::BTreeSet::new();
        for record in &manifest.files {
            if !safe_name(&record.path) || record.path == "manifest.json" || !manifest_names.insert(record.path.clone()) { return Err(io::Error::new(io::ErrorKind::InvalidData, "manifest 路径无效")); }
            let mut source = archive.by_name(&record.path).map_err(io::Error::other)?;
            let output = stage.join(&record.path); if let Some(parent) = output.parent() { fs::create_dir_all(parent)?; }
            let mut file = File::create(&output)?; io::copy(&mut source, &mut file)?; file.sync_all()?;
            #[cfg(unix)]
            if record.path == "config.json" { use std::os::unix::fs::PermissionsExt; file.set_permissions(fs::Permissions::from_mode(0o600))?; }
            let (bytes, sha256) = hash_file(&output)?;
            if bytes != record.bytes || sha256 != record.sha256 { return Err(io::Error::new(io::ErrorKind::InvalidData, "备份文件校验失败")); }
        }
        let archive_names = seen.iter().filter(|name| name.as_str() != "manifest.json").cloned().collect::<std::collections::BTreeSet<_>>();
        if !manifest_names.contains("sellyond.sqlite3") || manifest_names != archive_names { return Err(io::Error::new(io::ErrorKind::InvalidData, "manifest 与归档文件清单不一致")); }
        prepare_restore_database(&stage.join("sellyond.sqlite3")).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, format!("恢复数据库完整性或 schema 校验失败: {error}")))?;
        // 暂存校验成功后才替换文件；若任一步失败，按反序恢复原有文件。
        fs::create_dir_all(root)?;
        let old = stage.join(".previous"); fs::create_dir_all(&old)?;
        let mut replaced = Vec::<String>::new();
        for name in &manifest_names {
            if name == "sellyond.sqlite3" { continue; }
            let source = stage.join(name); let destination = root.join(name);
            if let Some(parent) = destination.parent() { fs::create_dir_all(parent)?; }
            if let Some(parent) = old.join(name).parent() { fs::create_dir_all(parent)?; }
            let previous = old.join(name);
            let had_previous = destination.exists();
            let apply = (|| { if had_previous { fs::rename(&destination, &previous)?; } fs::rename(&source, &destination) })();
            if let Err(error) = apply {
                if had_previous && previous.exists() { let _ = fs::rename(&previous, &destination); }
                for applied in replaced.iter().rev() { let current = root.join(applied); let prior = old.join(applied); let _ = fs::remove_file(&current); let _ = fs::remove_dir_all(&current); if prior.exists() { let _ = fs::rename(prior, current); } }
                return Err(error);
            }
            replaced.push(name.clone());
        }
        if let Err(error) = database.replace_database_file(&stage.join("sellyond.sqlite3")) {
            for applied in replaced.iter().rev() { let current = root.join(applied); let prior = old.join(applied); let _ = fs::remove_file(&current); let _ = fs::remove_dir_all(&current); if prior.exists() { let _ = fs::rename(prior, current); } }
            return Err(io::Error::other(error));
        }
        Ok(())
    })();
    let _ = fs::remove_dir_all(stage); result
}

#[cfg(test)]
mod tests {
    use super::*;
    fn synthetic_archive(database: &Path, destination: &Path) {
        let (bytes, sha256) = hash_file(database).unwrap();
        let manifest = serde_json::to_vec(&Manifest { schema_version: 1, files: vec![FileRecord { path: "sellyond.sqlite3".into(), bytes, sha256 }] }).unwrap();
        let mut archive = ZipWriter::new(File::create(destination).unwrap());
        archive.start_file("sellyond.sqlite3", SimpleFileOptions::default()).unwrap();
        let mut input = File::open(database).unwrap(); io::copy(&mut input, &mut archive).unwrap();
        archive.start_file("manifest.json", SimpleFileOptions::default()).unwrap(); archive.write_all(&manifest).unwrap(); archive.finish().unwrap();
    }

    #[test] fn restoring_v1_backup_upgrades_schema_and_preserves_business_rows() {
        let dir=tempfile::tempdir().unwrap(); let root=dir.path().join("data"); fs::create_dir_all(&root).unwrap();
        let old=dir.path().join("v1.sqlite3"); let connection=rusqlite::Connection::open(&old).unwrap();
        connection.execute_batch(include_str!("../migrations/001_init.sql")).unwrap();
        connection.execute_batch("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL); INSERT INTO schema_migrations VALUES(1,'synthetic'); INSERT INTO organizations(id,name) VALUES('local','Old synthetic'); INSERT INTO channel_accounts(id,organization_id,name) VALUES('store','local','Store'); INSERT INTO dim_skus(organization_id,store_id,sku,product_name,listing_status) VALUES('local','store','sku','Synthetic SKU','active'); INSERT INTO collection_runs(run_id,organization_id,store_id,source_type,snapshot_date,collector_version,started_at) VALUES('run','local','store','daily_full','2026-12-27','1','2026-12-27T00:00:00Z'); INSERT INTO fact_sku_window_snapshot(organization_id,store_id,run_id,sku,window_start,window_end,buyers_searched,ordered_items,captured_at) VALUES('local','store','run','sku','2026-12-20','2026-12-27',4,2,'2026-12-27');").unwrap(); drop(connection);
        let database=Database::open(root.join("sellyond.sqlite3")).unwrap(); let archive=dir.path().join("v1.zip"); synthetic_archive(&old,&archive);
        backup_restore(&archive,&root,&database).unwrap();
        let (name,currency):(String,String)=database.with_connection(|c|c.query_row("SELECT o.name,f.currency FROM organizations o JOIN fact_sku_window_snapshot f ON f.organization_id=o.id",[],|r|Ok((r.get(0)?,r.get(1)?)))).unwrap();
        assert_eq!(name,"Old synthetic"); assert_eq!(currency,"CNY"); assert_eq!(database.health().unwrap().migration_version,10);
    }

    #[test] fn restoring_schema_seven_backup_keeps_manifest_v1_and_upgrades_procurement_code() {
        let dir=tempfile::tempdir().unwrap(); let root=dir.path().join("data"); fs::create_dir_all(&root).unwrap();
        let old=dir.path().join("schema-seven.sqlite3"); let connection=rusqlite::Connection::open(&old).unwrap();
        connection.execute_batch("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL);").unwrap();
        for (version,migration) in [
            (1,include_str!("../migrations/001_init.sql")),(2,include_str!("../migrations/002_business_ipc.sql")),
            (3,include_str!("../migrations/003_keyword_currency.sql")),(4,include_str!("../migrations/004_keyword_store_id_merge.sql")),
            (5,include_str!("../migrations/005_procurement_import_detail.sql")),(6,include_str!("../migrations/006_ozon_order_delivery_detail.sql")),
            (7,include_str!("../migrations/007_online_product_source_created_at.sql")),
        ] { connection.execute_batch(migration).unwrap(); connection.execute("INSERT INTO schema_migrations VALUES(?1,'synthetic')",[version]).unwrap(); }
        connection.execute("INSERT INTO organizations(id,name) VALUES('local','Synthetic')",[]).unwrap();
        connection.execute("INSERT INTO procurement_orders(id,organization_id,order_number,supplier_name,currency,total_amount_minor,ordered_at) VALUES('po-restore','local','EXT-RESTORE','Synthetic','CNY',1200,'2026-12-28T00:00:00Z')",[]).unwrap();
        drop(connection);
        let database=Database::open(root.join("sellyond.sqlite3")).unwrap(); let archive=dir.path().join("v1-schema-seven.zip"); synthetic_archive(&old,&archive);
        backup_restore(&archive,&root,&database).unwrap();
        let (version,code,external):(i64,String,String)=database.with_connection(|c|c.query_row("SELECT (SELECT max(version) FROM schema_migrations),order_code,order_number FROM procurement_orders WHERE id='po-restore'",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))).unwrap();
        assert_eq!((version,code.as_str(),external.as_str()),(10,"PO20261228-000001","EXT-RESTORE"));
    }

    #[test] fn future_schema_backup_is_rejected_without_replacing_current_database() {
        let dir=tempfile::tempdir().unwrap(); let root=dir.path().join("data"); fs::create_dir_all(&root).unwrap();
        let current_path=root.join("sellyond.sqlite3"); let database=Database::open(&current_path).unwrap();
        database.execute("INSERT INTO organizations(id,name) VALUES('local','Current')",&[]).unwrap();
        let future=dir.path().join("future.sqlite3"); let future_db=Database::open(&future).unwrap(); future_db.execute("INSERT INTO schema_migrations(version,applied_at) VALUES(99,'future')",&[]).unwrap(); drop(future_db);
        let archive=dir.path().join("future.zip"); synthetic_archive(&future,&archive);
        assert!(backup_restore(&archive,&root,&database).is_err());
        let name:String=database.with_connection(|c|c.query_row("SELECT name FROM organizations WHERE id='local'",[],|r|r.get(0))).unwrap();
        assert_eq!(name,"Current"); assert_eq!(database.health().unwrap().migration_version,10);
    }
    #[test] fn default_export_omits_config_secrets() { let dir = tempfile::tempdir().unwrap(); let db = dir.path().join("source.db"); rusqlite::Connection::open(&db).unwrap().execute_batch("CREATE TABLE t(v); INSERT INTO t VALUES(1);").unwrap(); let media=dir.path().join("media"); let imports=dir.path().join("imports"); fs::create_dir_all(&media).unwrap(); fs::create_dir_all(&imports).unwrap(); let config=dir.path().join("config.json"); fs::write(&config,"secret").unwrap(); let out=dir.path().join("backup.zip"); backup_export(&db,&media,&imports,&config,&out,false).unwrap(); let mut zip=ZipArchive::new(File::open(out).unwrap()).unwrap(); assert!(zip.by_name("config.json").is_err()); assert!(zip.by_name("manifest.json").is_ok()); }
    #[test] fn tamper_is_rejected_without_touching_database() { let dir=tempfile::tempdir().unwrap(); let root=dir.path().join("data"); fs::create_dir_all(&root).unwrap(); let db_path=root.join("sellyond.sqlite3"); let database=Database::open(&db_path).unwrap(); database.execute("INSERT INTO organizations(id,name) VALUES('test','A')",&[]).unwrap(); let media=root.join("media"); let imports=root.join("imports"); fs::create_dir_all(&media).unwrap(); fs::create_dir_all(&imports).unwrap(); let backup=dir.path().join("backup.zip"); backup_export(&db_path,&media,&imports,&root.join("config.json"),&backup,false).unwrap(); let bad=dir.path().join("bad.zip"); let mut out=ZipWriter::new(File::create(&bad).unwrap()); let mut input=ZipArchive::new(File::open(&backup).unwrap()).unwrap(); for i in 0..input.len(){let mut entry=input.by_index(i).unwrap();let name=entry.name().unwrap().to_string();let mut bytes=Vec::new();entry.read_to_end(&mut bytes).unwrap();if name=="sellyond.sqlite3"{bytes.push(0);}out.start_file(name,SimpleFileOptions::default()).unwrap();out.write_all(&bytes).unwrap();}out.finish().unwrap();assert!(backup_restore(&bad,&root,&database).is_err());let value:String=database.with_connection(|c|c.query_row("SELECT name FROM organizations WHERE id='test'",[],|r|r.get(0))).unwrap();assert_eq!(value,"A"); }
    #[test] fn zip_slip_is_rejected() { let dir=tempfile::tempdir().unwrap(); let root=dir.path().join("data");fs::create_dir_all(&root).unwrap();let database=Database::open(root.join("sellyond.sqlite3")).unwrap();let bad=dir.path().join("bad.zip"); let mut out=ZipWriter::new(File::create(&bad).unwrap());out.start_file("../escape",SimpleFileOptions::default()).unwrap();out.write_all(b"no").unwrap();out.finish().unwrap();assert!(backup_restore(&bad,&root,&database).is_err());assert!(!dir.path().join("escape").exists()); }
    #[test] fn restoring_active_database_reopens_connection_without_stale_wal() { let dir=tempfile::tempdir().unwrap();let root=dir.path().join("data");fs::create_dir_all(&root).unwrap();let db_path=root.join("sellyond.sqlite3");let database=Database::open(&db_path).unwrap();database.execute("INSERT INTO organizations(id,name) VALUES('test','A')",&[]).unwrap();let media=root.join("media");let imports=root.join("imports");fs::create_dir_all(&media).unwrap();fs::create_dir_all(&imports).unwrap();let archive=dir.path().join("backup.zip");backup_export(&db_path,&media,&imports,&root.join("config.json"),&archive,false).unwrap();database.execute("UPDATE organizations SET name='B' WHERE id='test'",&[]).unwrap();assert!(db_path.with_file_name("sellyond.sqlite3-wal").exists());backup_restore(&archive,&root,&database).unwrap();let name:String=database.with_connection(|c|c.query_row("SELECT name FROM organizations WHERE id='test'",[],|r|r.get(0))).unwrap();assert_eq!(name,"A");let health=database.health().unwrap();assert!(health.foreign_keys);assert_eq!(health.journal_mode,"wal");assert_eq!(health.synchronous,1);assert_eq!(health.migration_version,10); }
}
