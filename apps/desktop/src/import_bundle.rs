//! 从受控 JSONL bundle 幂等导入本地业务记录并核对金额总额。
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use serde_json::Value;
use std::{collections::{BTreeMap, BTreeSet}, fs, path::Path};

#[derive(Deserialize)]
pub struct BundleManifest { pub format_version: u32, pub row_counts: BTreeMap<String, u64>, #[serde(default)] pub amount_totals_minor: BTreeMap<String, i64>, #[serde(default)] pub files_sha256: BTreeMap<String, String> }
#[derive(Debug, Serialize)]
pub struct ImportReport { pub imported_rows: BTreeMap<String, u64>, pub skipped_existing_rows: BTreeMap<String, u64>, pub amount_totals_minor: BTreeMap<String, i64>, pub reconciled: bool }

const TABLES: &[&str] = &["organizations","channel_accounts","products","skus","channel_listings","listing_components","channel_listing_identifiers","channel_listing_current_details","channel_order_postings","channel_order_items","channel_order_status_events","procurement_orders","procurement_order_lines","suppliers","sku_mappings","online_products","sync_state","sync_events","procurement_ledgers","procurement_import_flags","keyword_review_notes","collection_runs","dim_skus","fact_sku_window_snapshot","fact_query_window_snapshot","fact_serp_check","dim_term_translations","optimization_batches","serp_check_jobs","idempotency_keys"];

/// 导入文件夹下 manifest.json 与 data.jsonl；仅导入清单中允许的业务表。
pub fn import_bundle(connection: &mut Connection, root: &Path) -> Result<ImportReport, String> {
    let manifest: BundleManifest = serde_json::from_slice(&fs::read(root.join("manifest.json")).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    if manifest.format_version != 1 { return Err("不支持的 bundle 版本".into()); }
    let actual_jsonl = fs::read_dir(root).map_err(|e| e.to_string())?.filter_map(Result::ok).filter_map(|entry| {
        let path = entry.path();
        (path.is_file() && path.extension().is_some_and(|extension| extension == "jsonl")).then_some(path)
    }).collect::<Vec<_>>();
    let declared_files = manifest.files_sha256.keys().cloned().collect::<BTreeSet<_>>();
    let actual_files = actual_jsonl.iter().filter_map(|path| path.file_name().and_then(|name| name.to_str()).map(str::to_owned)).collect::<BTreeSet<_>>();
    if declared_files != actual_files { return Err("bundle JSONL 文件清单与 manifest 不一致".into()); }
    for path in &actual_jsonl {
        let name = path.file_name().and_then(|name| name.to_str()).ok_or("bundle 文件名无效")?;
        let bytes = fs::read(path).map_err(|e| e.to_string())?;
        let digest = Sha256::digest(bytes);
        let actual_hash = digest.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
        if manifest.files_sha256.get(name) != Some(&actual_hash) { return Err(format!("bundle 文件 SHA-256 校验失败: {name}")); }
    }
    let input = fs::read_to_string(root.join("data.jsonl")).map_err(|e| e.to_string())?;
    let transaction = connection.transaction().map_err(|e| e.to_string())?;
    let mut imported = BTreeMap::new();
    let mut skipped = BTreeMap::new();
    let mut observed_counts = manifest.row_counts.keys().map(|table| (table.clone(), 0)).collect::<BTreeMap<String, u64>>();
    let mut observed_amounts = BTreeMap::<String, i64>::new();
    for (line_number, line) in input.lines().enumerate() {
        if line.trim().is_empty() { continue; }
        let row: Value = serde_json::from_str(line).map_err(|e| format!("JSONL 第 {} 行无效: {e}", line_number + 1))?;
        let table = row.get("table").and_then(Value::as_str).ok_or("bundle row 缺少 table")?;
        if !TABLES.contains(&table) { return Err(format!("bundle 包含未允许的表: {table}")); }
        let values = row.get("data").and_then(Value::as_object).ok_or("bundle row 缺少 data object")?;
        if values.is_empty() { return Err("bundle data 不能为空".into()); }
        *observed_counts.entry(table.to_owned()).or_insert(0) += 1;
        for (column, key) in [("products_amount_minor", "channel_order_postings.products_amount_minor"), ("total_amount_minor", "procurement_orders.total_amount_minor")] {
            if let Some(amount) = values.get(column).and_then(Value::as_i64) { *observed_amounts.entry(key.to_owned()).or_insert(0) += amount; }
        }
        let columns: Vec<&str> = values.keys().map(String::as_str).collect();
        if columns.iter().any(|column| !column.chars().all(|character| character.is_ascii_alphanumeric() || character == '_')) { return Err("bundle 列名无效".into()); }
        let placeholders = (1..=columns.len()).map(|index| format!("?{index}")).collect::<Vec<_>>().join(",");
        let column_sql = columns.iter().map(|column| format!("\"{column}\"")).collect::<Vec<_>>().join(",");
        let sql = format!("INSERT OR IGNORE INTO \"{table}\" ({column_sql}) VALUES ({placeholders})");
        let params = columns.iter().map(|column| match values.get(*column).unwrap() {
            Value::Null => rusqlite::types::Value::Null,
            Value::Bool(value) => rusqlite::types::Value::Integer(i64::from(*value)),
            Value::Number(value) => value.as_i64().map(rusqlite::types::Value::Integer).or_else(|| value.as_f64().map(rusqlite::types::Value::Real)).unwrap_or(rusqlite::types::Value::Null),
            Value::String(value) => rusqlite::types::Value::Text(value.clone()),
            Value::Array(_) | Value::Object(_) => rusqlite::types::Value::Text(values.get(*column).unwrap().to_string()),
        }).collect::<Vec<_>>();
        let changed = transaction.execute(&sql, rusqlite::params_from_iter(params.iter())).map_err(|e| format!("导入 {table} 失败: {e}"))?;
        let bucket = if changed > 0 { &mut imported } else { &mut skipped };
        *bucket.entry(table.to_owned()).or_insert(0) += 1;
    }
    observed_amounts.entry("channel_order_postings.products_amount_minor".into()).or_insert(0);
    observed_amounts.entry("procurement_orders.total_amount_minor".into()).or_insert(0);
    let amount_totals_minor = observed_amounts;
    let row_counts_match = manifest.row_counts == observed_counts;
    let amounts_match = manifest.amount_totals_minor == amount_totals_minor;
    let reconciled = row_counts_match && amounts_match;
    if !reconciled { return Err("bundle 行数或金额对账不匹配，已回滚导入".into()); }
    transaction.commit().map_err(|e| e.to_string())?;
    Ok(ImportReport { imported_rows: imported, skipped_existing_rows: skipped, amount_totals_minor, reconciled })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn synthetic_bundle_import_is_idempotent_and_reconciles() {
        let directory = tempfile::tempdir().unwrap();
        let data = "{\"table\":\"organizations\",\"data\":{\"id\":\"local\",\"name\":\"Synthetic\"}}\n{\"table\":\"procurement_orders\",\"data\":{\"id\":\"p1\",\"organization_id\":\"local\",\"order_number\":\"SYN-1\",\"currency\":\"CNY\",\"total_amount_minor\":1234}}\n";
        fs::write(directory.path().join("data.jsonl"), data).unwrap();
        let hash = Sha256::digest(data.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect::<String>();
        fs::write(directory.path().join("manifest.json"), format!(r#"{{"format_version":1,"row_counts":{{"organizations":1,"procurement_orders":1}},"amount_totals_minor":{{"channel_order_postings.products_amount_minor":0,"procurement_orders.total_amount_minor":1234}},"files_sha256":{{"data.jsonl":"{hash}"}}}}"#)).unwrap();
        let mut connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(include_str!("../migrations/001_init.sql")).unwrap();
        let first = import_bundle(&mut connection, directory.path()).unwrap();
        let second = import_bundle(&mut connection, directory.path()).unwrap();
        assert!(first.reconciled);
        assert_eq!(first.imported_rows.get("procurement_orders"), Some(&1));
        assert_eq!(second.skipped_existing_rows.get("procurement_orders"), Some(&1));
        assert_eq!(second.amount_totals_minor["procurement_orders.total_amount_minor"], 1234);
    }

    #[test]
    fn tampered_jsonl_is_rejected_before_any_write() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("data.jsonl"), "{\"table\":\"organizations\",\"data\":{\"id\":\"local\",\"name\":\"Tampered\"}}\n").unwrap();
        fs::write(directory.path().join("manifest.json"), r#"{"format_version":1,"row_counts":{"organizations":1},"amount_totals_minor":{"channel_order_postings.products_amount_minor":0,"procurement_orders.total_amount_minor":0},"files_sha256":{"data.jsonl":"0000"}}"#).unwrap();
        let mut connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(include_str!("../migrations/001_init.sql")).unwrap();
        assert!(import_bundle(&mut connection, directory.path()).unwrap_err().contains("SHA-256"));
        let count: i64 = connection.query_row("SELECT count(*) FROM organizations", [], |row| row.get(0)).unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn reconciliation_mismatch_rolls_back_all_imported_rows() {
        let directory = tempfile::tempdir().unwrap();
        let data = "{\"table\":\"organizations\",\"data\":{\"id\":\"local\",\"name\":\"Mismatch\"}}\n";
        fs::write(directory.path().join("data.jsonl"), data).unwrap();
        let hash = Sha256::digest(data.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect::<String>();
        fs::write(directory.path().join("manifest.json"), format!(r#"{{"format_version":1,"row_counts":{{"organizations":2}},"amount_totals_minor":{{"channel_order_postings.products_amount_minor":0,"procurement_orders.total_amount_minor":0}},"files_sha256":{{"data.jsonl":"{hash}"}}}}"#)).unwrap();
        let mut connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(include_str!("../migrations/001_init.sql")).unwrap();
        assert!(import_bundle(&mut connection, directory.path()).unwrap_err().contains("对账不匹配"));
        let count: i64 = connection.query_row("SELECT count(*) FROM organizations", [], |row| row.get(0)).unwrap();
        assert_eq!(count, 0);
    }
}
