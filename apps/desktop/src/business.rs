//! 桌面端业务 IPC；查询和写入固定限制在本机 organization_id=local。
use crate::{config::AppConfig, db::Database, ozon, storage::StoragePaths};
use chrono::{TimeZone, Utc};
use calamine::{open_workbook_auto_from_rs, Data, Reader};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, sync::Arc};
use std::io::{Cursor, Read};
use tauri::{Emitter, State};
use unicode_normalization::UnicodeNormalization;

pub struct BusinessState { pub database: Arc<Database>, pub paths: StoragePaths }
fn db<'a, 'b>(state: &'a State<'b, BusinessState>) -> &'a Database { &state.database }
fn sql_error<T>(result: rusqlite::Result<T>) -> Result<T,String> { result.map_err(|_| "本地业务数据操作失败".into()) }
fn bounded(value: Option<i64>, default: i64, max: i64) -> i64 { value.unwrap_or(default).clamp(0,max) }

/// 按服务端步骤执行 NFKC、trim、JavaScript 空白折叠和 Unicode 小写比较。
fn normalize_supplier_name(value: &str) -> String {
    let mut normalized = String::new();
    let mut pending_space = false;
    for character in value.nfkc() {
        if is_javascript_whitespace(character) {
            pending_space = !normalized.is_empty();
        } else {
            if pending_space { normalized.push(' '); }
            normalized.push(character);
            pending_space = false;
        }
    }
    normalized.to_lowercase()
}

/// 复现 JavaScript trim 与正则 `\s` 的空白集合（Rust `char::is_whitespace` 还会接受 NEL）。
fn is_javascript_whitespace(character: char) -> bool {
    matches!(character as u32, 0x0009..=0x000D | 0x0020 | 0x00A0 | 0x1680 | 0x2000..=0x200A | 0x2028..=0x2029 | 0x202F | 0x205F | 0x3000 | 0xFEFF)
}

/// 在当前 SQLite 写事务中按 YYMM 生成供应商业务编码；月序号超四位后自然扩展。
fn next_supplier_code(tx: &rusqlite::Transaction<'_>, created_at: Option<&str>) -> rusqlite::Result<String> {
    let date = created_at.and_then(|value| chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").ok())
        .unwrap_or_else(|| Utc::now().date_naive());
    let month = date.format("%y%m").to_string();
    let prefix = format!("SP{month}");
    let sequence = tx.query_row(
        "INSERT INTO supplier_code_counters(organization_id,yymm,next_value) VALUES('local',?1,2) ON CONFLICT(organization_id,yymm) DO UPDATE SET next_value=supplier_code_counters.next_value+1 RETURNING next_value-1",
        [&month], |row| row.get::<_, i64>(0),
    )?;
    let code = format!("{prefix}{sequence:04}");
    if supplier_code_is_valid(&code) { Ok(code) } else { Err(rusqlite::Error::InvalidQuery) }
}

/// 校验 SPYYMM 编码与四位起的十进制月内序号。
fn supplier_code_is_valid(code: &str) -> bool {
    let bytes = code.as_bytes();
    bytes.len() >= 10 && bytes.starts_with(b"SP")
        && bytes[2..6].iter().all(u8::is_ascii_digit)
        && (1..=12).contains(&((bytes[4] - b'0') as u16 * 10 + (bytes[5] - b'0') as u16))
        && bytes[6..].len() >= 4 && bytes[6..].iter().all(u8::is_ascii_digit)
}

/// 在导入事务内按本地组织和规范化名称解析/创建供应商，返回真实 ID 与是否新建。
fn resolve_import_supplier(tx: &rusqlite::Transaction<'_>, supplier_name: &str, selected: &BTreeSet<String>) -> rusqlite::Result<(Option<String>, Option<String>)> {
    let name = supplier_name.trim_matches(is_javascript_whitespace);
    if name.is_empty() { return Ok((None, None)); }
    let normalized = normalize_supplier_name(name);
    let mut query = tx.prepare("SELECT id,name FROM suppliers WHERE organization_id='local' AND status='active' ORDER BY name")?;
    let existing = query.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?.into_iter()
        .find(|(_, existing_name)| normalize_supplier_name(existing_name) == normalized);
    if let Some((id, _)) = existing { return Ok((Some(id), None)); }
    if !selected.contains(&normalized) { return Ok((None, None)); }
    let id = format!("supplier-{}", short_hash(&normalized));
    let code = next_supplier_code(tx, None)?;
    tx.execute("INSERT INTO suppliers(organization_id,id,name,status,supplier_code,creation_source,last_actor_type,last_actor_name) VALUES('local',?1,?2,'active',?3,'1688_import','integration','1688 导入') ON CONFLICT(organization_id,name) DO NOTHING", params![id, name, code])?;
    let id = tx.query_row("SELECT id FROM suppliers WHERE organization_id='local' AND name=?1", [name], |row| row.get::<_, String>(0))?;
    Ok((Some(id), Some(name.to_owned())))
}

#[tauri::command]
pub fn ozon_orders_list(state: State<'_, BusinessState>, status: Option<String>, offset: Option<i64>, limit: Option<i64>) -> Result<Value,String> {
    let offset=bounded(offset,0,1_000_000); let limit=bounded(limit,50,200).max(1);
    sql_error(db(&state).with_connection(|c| order_list(c,status.as_deref(),offset,limit))).map_err(|_|"订单查询失败".into())
}

/// 按列表过滤分页读取订单，投影与详情相同的履约、时间和商品摘要字段，并返回同筛选条件下的真实总数。
fn order_list(c: &rusqlite::Connection, status: Option<&str>, offset: i64, limit: i64) -> rusqlite::Result<Value> {
    let total_count: i64 = c.query_row("SELECT count(*) FROM channel_order_postings WHERE organization_id='local' AND (?1 IS NULL OR normalized_status=?1)", params![status], |row| row.get(0))?;
    let mut query=c.prepare("SELECT id,posting_number,order_number,raw_status,normalized_status,products_amount_minor,currency_code,observed_at,delivery_method_json,analytics_data_json,in_process_at,shipment_date,delivering_date,tracking_number FROM channel_order_postings WHERE organization_id='local' AND (?1 IS NULL OR normalized_status=?1) ORDER BY observed_at DESC LIMIT ?2 OFFSET ?3")?;
    let heads=query.query_map(params![status,limit,offset],|row|Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?,row.get::<_,Option<String>>(2)?,row.get::<_,String>(3)?,row.get::<_,String>(4)?,row.get::<_,Option<i64>>(5)?,row.get::<_,Option<String>>(6)?,row.get::<_,String>(7)?,row.get::<_,String>(8)?,row.get::<_,String>(9)?,row.get::<_,Option<String>>(10)?,row.get::<_,Option<String>>(11)?,row.get::<_,Option<String>>(12)?,row.get::<_,Option<String>>(13)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut rows=Vec::with_capacity(heads.len());
    for (id,posting,order_number,raw_status,status,amount,currency,observed,delivery_json,analytics_json,in_process,shipment,delivering,tracking) in heads {
        let (delivery_name,warehouse_name,provider_name,provider_id)=delivery_fields(&parse_order_json(&delivery_json),&parse_order_json(&analytics_json));
        rows.push(json!({"id":id,"postingNumber":posting,"orderNumber":order_number,"rawStatus":raw_status,"status":status,"amountMinor":amount,"currency":currency,"observedAt":observed,"deliveryMethodName":delivery_name,"warehouseName":warehouse_name,"tplProviderName":provider_name,"tplProviderId":provider_id,"trackingNumber":tracking,"inProcessAt":in_process,"shipmentDate":shipment,"deliveringDate":delivering,"items":order_items(c,&id)?}));
    }
    Ok(json!({"items":rows,"totalCount":total_count,"offset":offset,"limit":limit}))
}
#[tauri::command]
pub fn ozon_order_detail(state: State<'_, BusinessState>, order_id: String) -> Result<Value,String> {
    sql_error(db(&state).with_connection(|c| order_detail(c, &order_id))).map_err(|_|"订单详情查询失败".into())
}
fn order_status_counts(c: &rusqlite::Connection) -> rusqlite::Result<Value> {
    let mut query = c.prepare("SELECT normalized_status,count(*) FROM channel_order_postings WHERE organization_id='local' GROUP BY normalized_status ORDER BY normalized_status")?;
    let rows = query.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!(rows.into_iter().collect::<std::collections::BTreeMap<_, _>>()))
}

#[tauri::command]
pub fn ozon_order_status_counts(state: State<'_, BusinessState>) -> Result<Value,String> {
    sql_error(db(&state).with_connection(order_status_counts)).map_err(|_| "订单状态统计失败".into())
}
#[tauri::command]
pub fn ozon_sync_state(state: State<'_, BusinessState>) -> Result<Value,String> { sql_error(db(&state).with_connection(|c| { let row=c.query_row("SELECT status,started_at,finished_at,last_success_at,error_code,error FROM sync_state WHERE organization_id='local' AND source='ozon'",[],|r|Ok(json!({"status":r.get::<_,String>(0)?,"startedAt":r.get::<_,Option<String>>(1)?,"finishedAt":r.get::<_,Option<String>>(2)?,"lastSuccessAt":r.get::<_,Option<String>>(3)?,"errorCode":r.get::<_,Option<String>>(4)?,"error":r.get::<_,Option<String>>(5)?}))).optional()?; Ok(row.unwrap_or(json!({"status":"idle"}))) })).map_err(|_|"同步状态读取失败".into()) }
#[tauri::command]
pub async fn ozon_sync_now(app: tauri::AppHandle, state: State<'_, BusinessState>) -> Result<Value,String> {
    let database = state.database.clone();
    let paths = state.paths.clone();
    let _ = app.emit("sync-started", json!({"source":"ozon"}));
    // 网络 + SQLite 写入移出 macOS 主线程，避免同步期间彩虹菊花卡死。
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let config=AppConfig::load(&paths.config).map_err(|_|"无法读取本地配置")?;
        ozon::sync(&database,&config,&paths.media_ozon,None)
    }).await.map_err(|error| format!("同步任务执行失败: {error}"))?;
    match &outcome {
        Ok(_) => { let _ = app.emit("sync-completed", json!({"source":"ozon"})); }
        Err(_) => { let _ = app.emit("sync-failed", json!({"source":"ozon"})); }
    }
    outcome
}
#[tauri::command]
pub async fn ozon_orders_sync_now(app: tauri::AppHandle, state: State<'_, BusinessState>) -> Result<Value,String> {
    let database = state.database.clone();
    let paths = state.paths.clone();
    let _ = app.emit("sync-started", json!({"source":"ozon_orders"}));
    let config = match AppConfig::load(&paths.config) {
        Ok(config) => config,
        Err(_) => {
            let error = ozon::persist_sync_command_failure(&database, "ozon_orders", None, "stage=config_load failed_to_read_local_config");
            let _ = app.emit("sync-failed", json!({"source":"ozon_orders"}));
            return Err(error);
        }
    };
    let error_config = config.clone();
    let worker_database = database.clone();
    let worker_paths = paths.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || ozon::sync_orders(&worker_database,&config,&worker_paths.media_ozon,None)).await;
    let outcome = match joined {
        Ok(outcome) => outcome,
        Err(join_error) => Err(ozon::persist_sync_command_failure(&database, "ozon_orders", Some(&error_config), &format!("stage=blocking_join {join_error}"))),
    };
    match &outcome {
        Ok(_) => { let _ = app.emit("sync-completed", json!({"source":"ozon_orders"})); }
        Err(_) => { let _ = app.emit("sync-failed", json!({"source":"ozon_orders"})); }
    }
    outcome
}
#[tauri::command]
pub async fn ozon_products_sync_now(app: tauri::AppHandle, state: State<'_, BusinessState>) -> Result<Value,String> {
    let database = state.database.clone();
    let paths = state.paths.clone();
    let _ = app.emit("sync-started", json!({"source":"ozon_products"}));
    let config = match AppConfig::load(&paths.config) {
        Ok(config) => config,
        Err(_) => {
            let error = ozon::persist_sync_command_failure(&database, "ozon_products", None, "stage=config_load failed_to_read_local_config");
            let _ = app.emit("sync-failed", json!({"source":"ozon_products"}));
            return Err(error);
        }
    };
    let error_config = config.clone();
    let worker_database = database.clone();
    let worker_paths = paths.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || ozon::sync_products(&worker_database,&config,&worker_paths.media_ozon,None)).await;
    let outcome = match joined {
        Ok(outcome) => outcome,
        Err(join_error) => Err(ozon::persist_sync_command_failure(&database, "ozon_products", Some(&error_config), &format!("stage=blocking_join {join_error}"))),
    };
    match &outcome {
        Ok(_) => { let _ = app.emit("sync-completed", json!({"source":"ozon_products"})); }
        Err(_) => { let _ = app.emit("sync-failed", json!({"source":"ozon_products"})); }
    }
    outcome
}

/// 按商品 ID 返回受控缓存图片字节，避免 WKWebView 加载跨自定义协议的 asset URL。
#[tauri::command]
pub async fn online_product_image(state: State<'_, BusinessState>, product_id: String) -> Result<Value,String> {
    let database = state.database.clone();
    let media_root = state.paths.media_ozon.clone();
    tauri::async_runtime::spawn_blocking(move || read_online_product_image(&database, &media_root, &product_id))
        .await
        .map_err(|_| "商品图片读取失败".to_owned())?
}

/// 读取商品本地缓存；旧数据库缺少缓存路径或文件失效时，从受限 HTTPS 来源补齐缓存。
fn read_online_product_image(database: &Database, media_root: &std::path::Path, product_id: &str) -> Result<Value,String> {
    if product_id.is_empty() || product_id.len() > 100 || !product_id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_') {
        return Err("商品图片标识无效".into());
    }
    let (image_path, image_url) = sql_error(database.with_connection(|connection| {
        connection.query_row("SELECT image_path,main_image_url FROM online_products WHERE organization_id='local' AND product_id=?1", [product_id], |row| Ok((row.get::<_,Option<String>>(0)?,row.get::<_,Option<String>>(1)?))).optional()
    }))?.ok_or_else(|| "商品图片不可用".to_owned())?;
    let cached_path = image_path.and_then(|path| read_cached_product_image(media_root, &path).ok().map(|(path, content_type, bytes)| (path,content_type,bytes)));
    let (path, content_type, bytes) = if let Some(cached) = cached_path {
        cached
    } else {
        let source = image_url.ok_or_else(|| "商品图片尚未缓存".to_owned())?;
        // 下载器只接受 HTTP(S) 公网地址、禁止重定向、限制类型与大小，兼容没有 image_path 的旧记录。
        let path = ozon::download_image(&source, media_root, product_id).map_err(|_| "商品图片不可用".to_owned())?;
        let (path, content_type, bytes) = read_cached_product_image(media_root, &path.to_string_lossy())?;
        sql_error(database.with_connection(|connection| {
            connection.execute("UPDATE online_products SET image_path=?1 WHERE organization_id='local' AND product_id=?2", params![path.to_string_lossy(),product_id])?;
            Ok(())
        }))?;
        (path,content_type,bytes)
    };
    let _ = path;
    Ok(json!({"contentType":content_type,"bytes":bytes}))
}

/// 校验缓存文件仍位于 Ozon 媒体目录，并按文件签名决定 MIME，避免信任路径扩展名。
fn read_cached_product_image(media_root: &std::path::Path, image_path: &str) -> Result<(std::path::PathBuf,&'static str,Vec<u8>),String> {
    let root = media_root.canonicalize().map_err(|_| "商品图片目录不可用".to_owned())?;
    let path = std::path::Path::new(image_path).canonicalize().map_err(|_| "商品图片不可用".to_owned())?;
    if !path.starts_with(&root) { return Err("商品图片路径无效".into()); }
    let metadata = std::fs::metadata(&path).map_err(|_| "商品图片不可用".to_owned())?;
    if !metadata.is_file() || metadata.len() > 12 * 1024 * 1024 { return Err("商品图片超过大小限制".into()); }
    let bytes = std::fs::read(&path).map_err(|_| "商品图片不可用".to_owned())?;
    let content_type = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") { "image/png" }
        else if bytes.starts_with(&[0xff,0xd8,0xff]) { "image/jpeg" }
        else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" { "image/webp" }
        else { return Err("商品图片格式无效".into()); };
    Ok((path,content_type,bytes))
}

#[tauri::command]
pub fn online_products_list(state: State<'_, BusinessState>, status: Option<String>, search: Option<String>, mapping_status: Option<String>, offset: Option<i64>, limit: Option<i64>) -> Result<Value,String> {
    let offset=bounded(offset,0,1_000_000);let limit=bounded(limit,50,200).max(1);let search=search.unwrap_or_default();
    // “全部”是 UI 的展示选项，不是 online_products.status 的可存值；未知参数仍保持精确过滤。
    let status_filter = status.filter(|value| value != "all");
    let mapping_filter = mapping_status.as_deref().filter(|value| matches!(*value, "linked" | "unlinked"));
    sql_error(db(&state).with_connection(|c| online_products_query(c, status_filter.as_deref(), &search, mapping_filter, offset, limit))).map_err(|_|"在线商品查询失败".into())
}

fn online_products_query(c: &rusqlite::Connection, status: Option<&str>, search: &str, mapping_status: Option<&str>, offset: i64, limit: i64) -> rusqlite::Result<Value> {
    // 统计与分页查询共用同一筛选条件，避免把当前页行数误当总商品数或总关联数。
    // 桌面状态按同步得到的明确分类筛选；pending/unknown 不伪装成归档。
    let (total_count, linked_sku_count): (i64, i64) = c.query_row(
        "SELECT count(*),coalesce(sum(CASE WHEN EXISTS(SELECT 1 FROM sku_mappings m WHERE m.organization_id=p.organization_id AND (m.external_sku=p.product_id OR m.external_sku=p.offer_id)) THEN 1 ELSE 0 END),0) FROM online_products p WHERE p.organization_id='local' AND (?1 IS NULL OR (?1='on_sale' AND p.status='on_sale') OR (?1='archived' AND p.status='off_sale') OR (?1='unknown' AND p.status IN ('pending','unknown'))) AND (?2='' OR p.name LIKE '%'||?2||'%' OR p.offer_id LIKE '%'||?2||'%') AND (?3 IS NULL OR (?3='linked' AND EXISTS(SELECT 1 FROM sku_mappings m WHERE m.organization_id=p.organization_id AND (m.external_sku=p.product_id OR m.external_sku=p.offer_id))) OR (?3='unlinked' AND NOT EXISTS(SELECT 1 FROM sku_mappings m WHERE m.organization_id=p.organization_id AND (m.external_sku=p.product_id OR m.external_sku=p.offer_id))))",
        params![status,search,mapping_status],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    // 消费者星级与内容评级分别读取；内容评级来自独立的 SKU 只读接口。
    let mut q=c.prepare("SELECT p.product_id,p.offer_id,p.name,p.status,p.stock,p.ready_to_sell,p.main_image_url,p.image_path,p.price_minor,p.currency,p.observed_at,CAST(json_extract(p.raw_json,'$.list.sku') AS TEXT),coalesce(json_extract(p.raw_json,'$.info.images'),'[]'),CAST(json_extract(p.raw_json,'$.price.marketing_seller_price') AS TEXT),CAST(json_extract(p.raw_json,'$.price.min_price') AS TEXT),CAST(json_extract(p.raw_json,'$.rfbs_stock') AS TEXT),CAST(json_extract(p.raw_json,'$.info.rating') AS TEXT),CAST(json_extract(p.raw_json,'$.content_rating') AS TEXT),CAST(json_extract(p.raw_json,'$.info.volume_weight') AS TEXT),p.source_created_at FROM online_products p WHERE p.organization_id='local' AND (?1 IS NULL OR (?1='on_sale' AND p.status='on_sale') OR (?1='archived' AND p.status='off_sale') OR (?1='unknown' AND p.status IN ('pending','unknown'))) AND (?2='' OR p.name LIKE '%'||?2||'%' OR p.offer_id LIKE '%'||?2||'%') AND (?3 IS NULL OR (?3='linked' AND EXISTS(SELECT 1 FROM sku_mappings m WHERE m.organization_id=p.organization_id AND (m.external_sku=p.product_id OR m.external_sku=p.offer_id))) OR (?3='unlinked' AND NOT EXISTS(SELECT 1 FROM sku_mappings m WHERE m.organization_id=p.organization_id AND (m.external_sku=p.product_id OR m.external_sku=p.offer_id)))) ORDER BY p.source_created_at DESC NULLS LAST,p.product_id DESC LIMIT ?4 OFFSET ?5")?;
    let rows=q.query_map(params![status,search,mapping_status,limit,offset],|r| {
        let images=r.get::<_,String>(12)?;
        Ok(json!({"productId":r.get::<_,String>(0)?,"offerId":r.get::<_,Option<String>>(1)?,"name":r.get::<_,String>(2)?,"status":r.get::<_,String>(3)?,"stock":r.get::<_,i64>(4)?,"readyToSell":r.get::<_,i64>(5)?!=0,"mainImageUrl":r.get::<_,Option<String>>(6)?,"imagePath":r.get::<_,Option<String>>(7)?,"priceMinor":r.get::<_,Option<i64>>(8)?,"currency":r.get::<_,Option<String>>(9)?,"observedAt":r.get::<_,String>(10)?,"ozonSku":r.get::<_,Option<String>>(11)?,"imageUrls":serde_json::from_str::<Value>(&images).unwrap_or(json!([])),"marketingSellerPrice":r.get::<_,Option<String>>(13)?,"minPrice":r.get::<_,Option<String>>(14)?,"rfbsStock":r.get::<_,Option<String>>(15)?,"rating":r.get::<_,Option<String>>(16)?,"contentRating":r.get::<_,Option<String>>(17)?,"volumeWeightValue":r.get::<_,Option<String>>(18)?,"sourceCreatedAt":r.get::<_,Option<String>>(19)?}))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"items":rows,"totalCount":total_count,"linkedSkuCount":linked_sku_count,"offset":offset,"limit":limit}))
}

#[tauri::command]
pub fn procurement_documents_list(state: State<'_, BusinessState>, search: Option<String>, purpose: Option<String>) -> Result<Value,String> { let search=search.unwrap_or_default();let purpose=purpose.filter(|value|matches!(value.as_str(),"unclassified"|"cross_border_stock"|"gift"|"consumable"|"personal_use"));sql_error(db(&state).with_connection(|c|procurement_documents(c,&search,purpose.as_deref()))).map_err(|_|"采购单查询失败".into()) }
#[tauri::command]
pub fn procurement_document_detail(state: State<'_, BusinessState>, document_id: String) -> Result<Value,String> {
    sql_error(db(&state).with_connection(|c| {
        let head = c.query_row("SELECT id,order_code,order_number,supplier_name,currency,total_amount_minor,partial_refund_suspected,source_order_status,order_status,ordered_at,paid_at,goods_total_minor,shipping_fee_minor,supplier_id FROM procurement_orders WHERE organization_id='local' AND id=?1", [&document_id], |r| Ok(json!({"id":r.get::<_,String>(0)?,"orderCode":r.get::<_,String>(1)?,"orderNumber":r.get::<_,String>(2)?,"externalOrderId":r.get::<_,String>(2)?,"supplierName":r.get::<_,Option<String>>(3)?,"currency":r.get::<_,String>(4)?,"totalAmountMinor":r.get::<_,i64>(5)?,"partialRefundSuspected":r.get::<_,i64>(6)?!=0,"sourceOrderStatus":r.get::<_,Option<String>>(7)?,"orderStatus":r.get::<_,String>(8)?,"orderedAt":r.get::<_,Option<String>>(9)?,"paidAt":r.get::<_,Option<String>>(10)?,"goodsTotalMinor":r.get::<_,i64>(11)?,"shippingFeeMinor":r.get::<_,i64>(12)?,"supplierId":r.get::<_,Option<String>>(13)?}))).optional()?;
        let Some(mut head) = head else { return Ok(Value::Null) };
        let mut query = c.prepare("SELECT id,line_number,sku_id,purpose,product_name,quantity,unit_amount_minor,source_line_missing,external_line_id,external_product_id,external_sku_id,spec_text,supplier_sku_code,model,unit_code,unit_price_minor,line_goods_amount_raw_minor,line_goods_amount_net_minor,shipping_fee_minor FROM procurement_order_lines WHERE organization_id='local' AND procurement_order_id=?1 ORDER BY line_number")?;
        let lines = query.query_map([document_id], |r| Ok(json!({"id":r.get::<_,String>(0)?,"lineNumber":r.get::<_,i64>(1)?,"skuId":r.get::<_,Option<String>>(2)?,"purpose":r.get::<_,String>(3)?,"productName":r.get::<_,String>(4)?,"quantity":r.get::<_,i64>(5)?,"unitAmountMinor":r.get::<_,i64>(6)?,"sourceLineMissing":r.get::<_,i64>(7)?!=0,"externalLineId":r.get::<_,Option<String>>(8)?,"externalProductId":r.get::<_,Option<String>>(9)?,"externalSkuId":r.get::<_,Option<String>>(10)?,"specText":r.get::<_,Option<String>>(11)?,"supplierSkuCode":r.get::<_,Option<String>>(12)?,"model":r.get::<_,Option<String>>(13)?,"unitCode":r.get::<_,Option<String>>(14)?,"unitPriceMinor":r.get::<_,i64>(15)?,"lineGoodsAmountRawMinor":r.get::<_,i64>(16)?,"lineGoodsAmountNetMinor":r.get::<_,i64>(17)?,"shippingFeeMinor":r.get::<_,i64>(18)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
        head["lines"] = json!(lines);
        Ok(head)
    })).map_err(|_| "采购单据详情读取失败".into())
}
#[tauri::command]
pub fn procurement_document_save(state: State<'_, BusinessState>, document: Value) -> Result<Value, String> {
    let id = required_str(&document, "id")?;
    let number = required_str(&document, "orderNumber")?;
    let currency = required_str(&document, "currency")?;
    let amount = required_i64(&document, "totalAmountMinor")?;
    if amount < 0 { return Err("金额不能为负数".into()); }
    let refund = document["partialRefundSuspected"].as_bool().unwrap_or(false);
    let ordered_at = document["orderedAt"].as_str();
    sql_error(db(&state).with_connection(|c| {
        let tx = c.unchecked_transaction()?;
        let existing_code: Option<String> = tx.query_row("SELECT order_code FROM procurement_orders WHERE organization_id='local' AND id=?1", [&id], |row| row.get(0)).optional()?;
        let order_code = match existing_code { Some(value) => value, None => next_procurement_order_code(&tx, ordered_at)? };
        tx.execute("INSERT INTO procurement_orders(id,organization_id,order_code,order_number,supplier_name,currency,total_amount_minor,partial_refund_suspected,ordered_at) VALUES(?1,'local',?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(organization_id,id) DO UPDATE SET order_number=excluded.order_number,supplier_name=excluded.supplier_name,currency=excluded.currency,total_amount_minor=excluded.total_amount_minor,partial_refund_suspected=excluded.partial_refund_suspected,ordered_at=coalesce(excluded.ordered_at,procurement_orders.ordered_at),updated_at=CURRENT_TIMESTAMP", params![id, order_code, number, document["supplierName"].as_str(), currency, amount, refund as i64, ordered_at])?;
        if let Some(lines) = document["lines"].as_array() {
            if lines.len() > 1000 { return Err(rusqlite::Error::InvalidQuery); }
            tx.execute("DELETE FROM procurement_order_lines WHERE organization_id='local' AND procurement_order_id=?1", [id])?;
            for (index, line) in lines.iter().enumerate() {
                let line_id = line["id"].as_str().map(str::to_owned).unwrap_or_else(|| format!("{id}-line-{}", index + 1));
                let line_number = line["lineNumber"].as_i64().unwrap_or(index as i64 + 1);
                let quantity = line["quantity"].as_i64().unwrap_or(0);
                let unit_amount = line["unitAmountMinor"].as_i64().unwrap_or(0);
                let name = line["productName"].as_str().unwrap_or("未命名商品");
                if line_number < 1 || quantity < 0 || unit_amount < 0 { return Err(rusqlite::Error::InvalidQuery); }
                tx.execute("INSERT INTO procurement_order_lines(id,organization_id,procurement_order_id,line_number,sku_id,product_name,quantity,unit_amount_minor,source_line_missing) VALUES(?1,'local',?2,?3,?4,?5,?6,?7,?8)", params![line_id,id,line_number,line["skuId"].as_str(),name,quantity,unit_amount,line["sourceLineMissing"].as_bool().unwrap_or(false) as i64])?;
            }
        }
        tx.commit()
    })).map_err(|_| "采购单保存失败".to_owned())?;
    let identifiers = sql_error(db(&state).with_connection(|connection| connection.query_row(
        "SELECT order_code,order_number FROM procurement_orders WHERE organization_id='local' AND id=?1",
        [&id],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
    ))).map_err(|_| "采购单保存结果读取失败".to_owned())?;
    Ok(json!({"id": id, "orderCode": identifiers.0, "orderNumber": identifiers.1, "externalOrderId": identifiers.1, "saved": true}))
}

#[tauri::command]
pub async fn procurement_import_1688(state: State<'_, BusinessState>, documents: Vec<Value>) -> Result<Value, String> {
    let database = state.database.clone();
    tauri::async_runtime::spawn_blocking(move || import_1688(&database, &documents)).await.map_err(|error| format!("导入任务执行失败: {error}"))?
}

/// 解析 1688 原始 XLSX/CSV 文件并返回结构化单据，整批解析失败时不写数据库。
#[tauri::command]
pub async fn procurement_parse_1688_file(file_name: String, bytes: Vec<u8>) -> Result<Value, String> {
    // 大表解析移出主线程。
    tauri::async_runtime::spawn_blocking(move || parse_1688_file(&file_name, &bytes)).await.map_err(|error| format!("解析任务执行失败: {error}"))?
}

/// 解析文件后复用 M3b 的幂等导入、关闭订单跳过和退款账本逻辑。
#[tauri::command]
pub async fn procurement_import_1688_file(state: State<'_, BusinessState>, file_name: String, bytes: Vec<u8>, create_supplier_names: Option<Vec<String>>) -> Result<Value, String> {
    let database = state.database.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let parsed = parse_1688_file(&file_name, &bytes)?;
        let documents = parsed["documents"].as_array().ok_or("导入文件解析失败")?;
        import_1688_with_suppliers(&database, documents, create_supplier_names.unwrap_or_default())
    }).await.map_err(|error| format!("导入任务执行失败: {error}"))?
}

fn parse_1688_file(file_name: &str, bytes: &[u8]) -> Result<Value, String> {
    if bytes.is_empty() || bytes.len() > 10 * 1024 * 1024 { return Err("文件为空或超过 10 MB".into()); }
    let extension = file_name.rsplit('.').next().unwrap_or_default().to_ascii_lowercase();
    let rows = match extension.as_str() {
        "csv" => parse_csv_bytes(bytes)?,
        "xlsx" => parse_xlsx_bytes(bytes)?,
        _ => return Err("仅支持 .xlsx 或 .csv 文件".into()),
    };
    let Some(headers) = rows.first() else { return Err("文件没有表头".into()); };
    let normalized = headers.iter().map(|value| normalize_import_header(value)).collect::<Vec<_>>();
    let order_col = find_column(&normalized, &["订单编号", "订单号", "交易订单编号", "ordernumber", "order_no"])
        .ok_or("缺少可识别的订单编号表头")?;
    let amount_col = find_column(&normalized, &["订单金额", "实付款", "买家实付金额", "货品总价", "总金额", "支付金额", "金额", "totalamount", "total_amount", "totalamountminor"])
        .ok_or("缺少可识别的订单金额表头")?;
    let status_col = find_column(&normalized, &["订单状态", "交易状态", "status"]);
    let supplier_col = find_column(&normalized, &["供应商", "供应商名称", "卖家公司名", "suppliername", "supplier_name"]);
    let refund_col = find_column(&normalized, &["退款金额", "退款", "refundamount", "refund_amount", "refundamountminor"]);
    let detailed_export = headers.len() >= 32 && normalized.get(0).is_some_and(|value| value == "订单编号")
        && normalized.get(18).is_some_and(|value| value == "货品标题")
        && normalized.get(24).is_some_and(|value| value == "offerid")
        && normalized.get(25).is_some_and(|value| value == "skuid");
    let mut documents: Vec<Value> = Vec::new();
    let mut document_indexes = std::collections::HashMap::<String, usize>::new();
    let mut errors = Vec::new();
    for (offset, row) in rows.iter().enumerate().skip(1) {
        if row.iter().all(|cell| cell.trim().is_empty()) { continue; }
        let cell = |index: usize| row.get(index).map(|value| value.trim()).unwrap_or("");
        let number = if cell(order_col).is_empty() {
            documents.last().and_then(|document| document["orderNumber"].as_str()).map(str::to_owned).ok_or_else(|| format!("第 {} 行缺少订单编号", offset + 1))?
        } else { cell(order_col).to_owned() };
        if number == "__numeric_precision_loss__" { return Err(format!("第 {} 行订单编号为超长数值，无法无损读取", offset + 1)); }
        let existing_index = document_indexes.get(&number).copied();
        let total = if cell(amount_col).is_empty() {
            existing_index.and_then(|index| documents[index]["totalAmountMinor"].as_i64()).ok_or_else(|| format!("第 {} 行缺少订单金额", offset + 1))?
        } else {
            parse_import_amount(cell(amount_col), normalized[amount_col].ends_with("minor"))
                .map_err(|_| format!("第 {} 行订单金额格式非法", offset + 1))?
        };
        let refund = match refund_col {
            Some(index) if !cell(index).is_empty() => parse_import_amount(cell(index), normalized[index].ends_with("minor"))
                .map_err(|_| format!("第 {} 行退款金额格式非法", offset + 1))?,
            _ => existing_index.and_then(|index| documents[index]["refundAmountMinor"].as_i64()).unwrap_or(0),
        };
        if total < 0 { return Err(format!("第 {} 行采购总金额不能为负数", offset + 1)); }
        if refund < 0 { return Err(format!("第 {} 行退款金额不能为负数", offset + 1)); }
        if refund > total { return Err(format!("第 {} 行退款金额超过采购总金额", offset + 1)); }
        if let Some(index) = existing_index {
            documents[index]["sourceRowCount"] = json!(documents[index]["sourceRowCount"].as_u64().unwrap_or(1) + 1);
            let existing = &documents[index];
            if existing["totalAmountMinor"].as_i64() != Some(total) || existing["refundAmountMinor"].as_i64() != Some(refund) {
                return Err(format!("第 {} 行同一订单的金额与前序行不一致", offset + 1));
            }
            if detailed_export && !is_closed_1688(&documents[index]) {
                if let Some(line) = parse_detailed_import_line(row, offset + 1, &number)? { documents[index]["lines"].as_array_mut().unwrap().push(line); }
                else { errors.push(json!({"rowNumber": offset + 1, "code": "missing_external_line_detail"})); }
            }
        } else {
            document_indexes.insert(number.clone(), documents.len());
            let status = status_col.map(|index| cell(index)).filter(|status| !status.is_empty()).unwrap_or("交易成功");
            let line = if detailed_export && !["交易关闭", "已关闭", "closed", "cancelled"].contains(&status.to_lowercase().as_str()) {
                parse_detailed_import_line(row, offset + 1, &number)?
            } else { None };
            if detailed_export && !["交易关闭", "已关闭", "closed", "cancelled"].contains(&status.to_lowercase().as_str()) && line.is_none() {
                errors.push(json!({"rowNumber": offset + 1, "code": "missing_external_line_detail"}));
            }
            documents.push(json!({
                "sourceKey": number,
                "orderNumber": number,
                "status": status,
                "supplierName": supplier_col.map(|index| cell(index)).filter(|name| !name.is_empty()).or_else(|| existing_index.and_then(|index| documents[index]["supplierName"].as_str())).filter(|name| !name.is_empty()),
                "currency": "CNY",
                "totalAmountMinor": total,
                "refundAmountMinor": refund,
                "orderedAt": if detailed_export { parse_1688_datetime(cell(10), offset + 1, "订单创建时间")? } else { String::new() },
                "paidAt": if detailed_export { parse_1688_datetime(cell(11), offset + 1, "付款时间")? } else { String::new() },
                "goodsTotalMinor": if detailed_export { parse_import_amount(cell(5), false).map_err(|_| format!("第 {} 行货品总价格式非法", offset + 1))? } else { total },
                "shippingFeeMinor": if detailed_export && !cell(6).is_empty() { parse_import_amount(cell(6), false).map_err(|_| format!("第 {} 行运费格式非法", offset + 1))? } else { 0 },
                "sellerAdjustmentMinor": if detailed_export && !cell(7).is_empty() { parse_import_amount(cell(7), false).map_err(|_| format!("第 {} 行涨价或折扣格式非法", offset + 1))? } else { 0 },
                "sourcePieceCount": if detailed_export { cell(28).parse::<i64>().ok() } else { None },
                "sourceRowCount": 1,
                "lines": line.into_iter().collect::<Vec<_>>(),
            }));
        }
    }
    if documents.is_empty() { return Err("文件没有数据行".into()); }
    // 按服务端解析器口径拆分实付、运费与优惠，避免多规格订单的行额合计漂移。
    for document in &mut documents {
        let paid_total = document["totalAmountMinor"].as_i64().unwrap_or(0);
        let goods_total = document["goodsTotalMinor"].as_i64().unwrap_or(paid_total);
        let shipping_total = document["shippingFeeMinor"].as_i64().unwrap_or(0);
        let adjustment_total = document["sellerAdjustmentMinor"].as_i64().unwrap_or(0);
        let piece_count = document["sourcePieceCount"].as_i64();
        let Some(lines) = document["lines"].as_array_mut() else { continue };
        let raw_total = lines.iter().map(|line| line["lineGoodsAmountRawMinor"].as_i64().unwrap_or(0)).sum::<i64>();
        let implicit_discount = goods_total.saturating_add(shipping_total).saturating_add(adjustment_total).saturating_sub(paid_total);
        let partial_refund = piece_count.is_some_and(|count| count > 0 && count as usize == lines.len()) && raw_total > 0 && goods_total.saturating_sub(raw_total) > 5;
        let combined = goods_total.saturating_add(shipping_total);
        let effective_shipping = if paid_total >= shipping_total { shipping_total } else if combined > 0 {
            ((paid_total as i128 * shipping_total as i128 + combined as i128 / 2) / combined as i128) as i64
        } else { 0 };
        let keep_raw_for_partial_refund = partial_refund && shipping_total.saturating_add(adjustment_total) == 0 && implicit_discount <= 0;
        let effective_goods = if keep_raw_for_partial_refund { raw_total } else { paid_total.saturating_sub(effective_shipping) };
        let mut allocated = 0_i64;
        let largest_index = lines.iter().enumerate().max_by_key(|(_, line)| line["lineGoodsAmountRawMinor"].as_i64().unwrap_or(0)).map(|(index, _)| index).unwrap_or(0);
        for (index, line) in lines.iter_mut().enumerate() {
            let raw = line["lineGoodsAmountRawMinor"].as_i64().unwrap_or(0);
            let denominator = if partial_refund { goods_total } else { raw_total };
            let unbounded_share = if keep_raw_for_partial_refund { raw } else if denominator > 0 {
                ((effective_goods as i128 * raw as i128 + denominator as i128 / 2) / denominator as i128) as i64
            } else { 0 };
            let share = if partial_refund { unbounded_share.min(raw) } else { unbounded_share };
            line["lineGoodsAmountNetMinor"] = json!(share);
            allocated = allocated.saturating_add(share);
            line["shippingFeeMinor"] = json!(if index == 0 { effective_shipping } else { 0 });
        }
        if raw_total > 0 && !partial_refund {
            if let Some(line) = lines.get_mut(largest_index) {
                line["lineGoodsAmountNetMinor"] = json!(line["lineGoodsAmountNetMinor"].as_i64().unwrap_or(0).saturating_add(effective_goods.saturating_sub(allocated)));
            }
        }
    }
    Ok(json!({"documents": documents, "rowCount": rows.len().saturating_sub(1), "errors": errors}))
}

/// 把 1688 标准导出的一行映射为桌面采购明细，同时保留来源商品与规格快照。
fn parse_detailed_import_line(row: &[String], row_number: usize, order_number: &str) -> Result<Option<Value>, String> {
    let cell = |index: usize| row.get(index).map(|value| value.trim()).unwrap_or("");
    let offer = cell(24);
    let sku = cell(25);
    let title = cell(18);
    let quantity = cell(20);
    if offer.is_empty() && sku.is_empty() && title.is_empty() && quantity.is_empty() { return Ok(None); }
    if !matches!(offer.len(), 6..=20) || !offer.bytes().all(|value| value.is_ascii_digit()) { return Err(format!("第 {row_number} 行 Offer ID 格式非法")); }
    if !matches!(sku.len(), 6..=20) || !sku.bytes().all(|value| value.is_ascii_digit()) { return Err(format!("第 {row_number} 行 SKU ID 格式非法")); }
    if title.is_empty() || title.len() > 500 { return Err(format!("第 {row_number} 行商品标题缺失或过长")); }
    let quantity = quantity.parse::<i64>().map_err(|_| format!("第 {row_number} 行数量格式非法"))?;
    if quantity <= 0 { return Err(format!("第 {row_number} 行数量必须大于零")); }
    let unit_price_minor = parse_import_amount(cell(19), false).map_err(|_| format!("第 {row_number} 行单价格式非法"))?;
    if unit_price_minor < 0 { return Err(format!("第 {row_number} 行单价格式非法")); }
    let raw_minor = ((unit_price_minor as i128) * (quantity as i128)).min(i64::MAX as i128) as i64;
    let spec = extract_spec_text(title);
    Ok(Some(json!({
        "rowNumber": row_number,
        "externalLineId": format!("{order_number}:{offer}:{sku}"),
        "externalProductId": offer,
        "externalSkuId": sku,
        "productTitle": title,
        "specText": spec,
        "supplierSkuCode": if cell(27).is_empty() { cell(22) } else { cell(27) },
        "model": cell(23),
        "unitCode": cell(21),
        "orderedQty": quantity,
        "unitPriceMinor": unit_price_minor,
        "lineGoodsAmountRawMinor": raw_minor,
        "lineGoodsAmountNetMinor": raw_minor,
    })))
}

/// 与 server parser 保持相同的 1688 标题规格标签集合，仅取标签后续文本。
fn extract_spec_text(title: &str) -> Option<&str> {
    title.char_indices().find_map(|(offset, _)| {
        ["规格型号", "规格", "颜色", "尺码"].iter().find_map(|label| {
            let rest = title.get(offset..)?.strip_prefix(label)?.trim_start();
            let suffix = rest.strip_prefix(':').or_else(|| rest.strip_prefix('：'))?.trim();
            (!suffix.is_empty()).then_some(suffix)
        })
    })
}

fn normalize_import_header(value: &str) -> String {
    let normalized: String = value.trim().to_lowercase().chars().filter(|character| !character.is_whitespace() && !matches!(character, '_' | '-' | '/' | '（' | '）' | '(' | ')')).collect();
    normalized.strip_suffix('元').unwrap_or(&normalized).to_owned()
}

fn find_column(headers: &[String], aliases: &[&str]) -> Option<usize> {
    headers.iter().position(|header| aliases.iter().any(|alias| normalize_import_header(alias) == *header))
}

fn parse_import_amount(value: &str, already_minor: bool) -> Result<i64, ()> {
    let normalized = value.trim().replace(',', "").replace('¥', "").replace('￥', "").replace(' ', "");
    if already_minor { return normalized.parse::<i64>().map_err(|_| ()); }
    let (negative, digits) = normalized.strip_prefix('-').map(|digits| (true, digits)).unwrap_or((false, normalized.as_str()));
    let mut parts = digits.split('.');
    let major = parts.next().ok_or(())?.parse::<i64>().map_err(|_| ())?;
    let fraction = parts.next().unwrap_or("");
    if parts.next().is_some() || fraction.len() > 2 || !fraction.chars().all(|character| character.is_ascii_digit()) { return Err(()); }
    let minor = if fraction.is_empty() { 0 } else { fraction.parse::<i64>().map_err(|_| ())? * if fraction.len() == 1 { 10 } else { 1 } };
    let amount = major.checked_mul(100).and_then(|value| value.checked_add(minor)).ok_or(())?;
    Ok(if negative { -amount } else { amount })
}

/// 将 1688 表格的本地钟表时间按 Asia/Shanghai 转为 UTC，和服务端预览的时区口径一致。
fn parse_1688_datetime(value: &str, row_number: usize, label: &str) -> Result<String, String> {
    if value.trim().is_empty() { return Ok(String::new()); }
    if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(value.trim()) {
        return Ok(parsed.with_timezone(&Utc).to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    }
    let text = value.trim().replace('/', "-");
    if let Ok(serial) = text.parse::<f64>() {
        if serial.is_finite() && (0.0..100_000.0).contains(&serial) {
            let base = chrono::NaiveDate::from_ymd_opt(1899, 12, 30).and_then(|date| date.and_hms_opt(0, 0, 0)).expect("Excel date base is valid");
            let micros = (serial * 86_400_000_000.0).round() as i64;
            let local = base.checked_add_signed(chrono::Duration::microseconds(micros)).ok_or_else(|| format!("第 {row_number} 行{label}格式非法"))?;
            let offset = chrono::FixedOffset::east_opt(8 * 60 * 60).expect("fixed UTC+8 offset is valid");
            return Ok(offset.from_local_datetime(&local).single().ok_or_else(|| format!("第 {row_number} 行{label}格式非法"))?.with_timezone(&Utc).to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        }
    }
    let parsed = ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M", "%Y-%m-%d"]
        .iter()
        .find_map(|format| chrono::NaiveDateTime::parse_from_str(&text, format).ok().or_else(|| {
            chrono::NaiveDate::parse_from_str(&text, format).ok().and_then(|date| date.and_hms_opt(0, 0, 0))
        }))
        .ok_or_else(|| format!("第 {row_number} 行{label}格式非法"))?;
    let offset = chrono::FixedOffset::east_opt(8 * 60 * 60).expect("fixed UTC+8 offset is valid");
    Ok(offset.from_local_datetime(&parsed).single().ok_or_else(|| format!("第 {row_number} 行{label}格式非法"))?.with_timezone(&Utc).to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

fn parse_xlsx_bytes(bytes: &[u8]) -> Result<Vec<Vec<String>>, String> {
    if !bytes.starts_with(b"PK\x03\x04") { return Err("XLSX 文件头非法或文件已损坏".into()); }
    parse_xlsx_after_preflight(bytes, || {
        let mut workbook = open_workbook_auto_from_rs(Cursor::new(bytes)).map_err(|_| "XLSX 压缩包结构非法".to_owned())?;
        let range = workbook.worksheet_range_at(0).ok_or("文件中没有工作表")?.map_err(|_| "工作表读取失败".to_owned())?;
        if range.height() > 10_001 || range.width() > 200 { return Err("表格行列数超出可导入范围".into()); }
        Ok(range.rows().map(|row| row.iter().map(|value| match value {
            Data::Empty => String::new(),
            Data::String(text) => text.clone(),
            Data::Float(number) if number.fract() == 0.0 && number.abs() > 9_007_199_254_740_991.0 => "__numeric_precision_loss__".into(),
            _ => value.to_string(),
        }).collect()).collect())
    })
}

/// 在 calamine 前遍历 ZIP 中央目录与实际解压流，双重限制 XLSX 展开资源。
fn parse_xlsx_after_preflight<T>(bytes: &[u8], parse: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    preflight_xlsx_zip(bytes)?;
    parse()
}

fn preflight_xlsx_zip(bytes: &[u8]) -> Result<(), String> {
    const MAX_ENTRIES: usize = 256;
    const MAX_ENTRY_BYTES: u64 = 32 * 1024 * 1024;
    const MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
    const MAX_RATIO: u64 = 200;
    const RATIO_MIN_EXPANDED_BYTES: u64 = 1024 * 1024;

    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| "XLSX 压缩包结构非法".to_owned())?;
    if archive.len() > MAX_ENTRIES { return Err("XLSX 文件条目数超过 256 项，已拒绝解析".into()); }
    let mut declared_total = 0_u64;
    let mut total_actual_bytes = 0_u64;
    let mut buffer = [0_u8; 8 * 1024];
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|_| "XLSX 压缩包条目非法".to_owned())?;
        let declared = entry.size();
        let compressed = entry.compressed_size();
        if declared > MAX_ENTRY_BYTES { return Err("XLSX 单个文件解压后超过 32 MiB，已拒绝解析".into()); }
        declared_total = declared_total.checked_add(declared).ok_or("XLSX 文件解压总量超出 64 MiB，已拒绝解析")?;
        if declared_total > MAX_TOTAL_BYTES { return Err("XLSX 文件声明的解压总量超过 64 MiB，已拒绝解析".into()); }
        if declared > RATIO_MIN_EXPANDED_BYTES && declared > compressed.saturating_mul(MAX_RATIO) {
            return Err("XLSX 文件压缩比超过 200，已拒绝解析".into());
        }

        let mut entry_actual_bytes = 0_u64;
        loop {
            let read = entry.read(&mut buffer).map_err(|_| "XLSX 文件解压校验失败，已拒绝解析".to_owned())?;
            if read == 0 { break; }
            entry_actual_bytes = entry_actual_bytes.checked_add(read as u64).ok_or("XLSX 单个文件实际解压量超出限制，已拒绝解析")?;
            total_actual_bytes = total_actual_bytes.checked_add(read as u64).ok_or("XLSX 文件实际解压总量超出限制，已拒绝解析")?;
            if entry_actual_bytes > MAX_ENTRY_BYTES { return Err("XLSX 单个文件实际解压后超过 32 MiB，已拒绝解析".into()); }
            if total_actual_bytes > MAX_TOTAL_BYTES { return Err("XLSX 文件实际解压总量超过 64 MiB，已拒绝解析".into()); }
            validate_xlsx_actual_ratio(entry_actual_bytes, compressed)?;
        }
        if entry_actual_bytes != declared { return Err("XLSX 文件声明大小与实际解压大小不一致，已拒绝解析".into()); }
    }
    Ok(())
}

fn validate_xlsx_actual_ratio(entry_actual_bytes: u64, compressed_size: u64) -> Result<(), String> {
    const RATIO_MIN_EXPANDED_BYTES: u64 = 1024 * 1024;
    const MAX_RATIO: u64 = 200;
    if entry_actual_bytes > RATIO_MIN_EXPANDED_BYTES && (compressed_size == 0 || entry_actual_bytes > compressed_size.saturating_mul(MAX_RATIO)) {
        return Err("XLSX 文件实际解压压缩比超过 200，已拒绝解析".into());
    }
    Ok(())
}

/// RFC 4180 小型 CSV 解码器，保留引号内逗号并拒绝未闭合引号。
fn parse_csv_bytes(bytes: &[u8]) -> Result<Vec<Vec<String>>, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "CSV 编码不受支持，请使用 UTF-8")?.trim_start_matches('\u{feff}');
    let mut rows = Vec::new();
    let mut row = Vec::new();
    let mut cell = String::new();
    let mut quoted = false;
    let mut chars = text.chars().peekable();
    while let Some(character) = chars.next() {
        if quoted {
            if character == '"' {
                if chars.peek() == Some(&'"') { chars.next(); cell.push('"'); } else { quoted = false; }
            } else { cell.push(character); }
        } else {
            match character {
                '"' if cell.is_empty() => quoted = true,
                ',' => row.push(std::mem::take(&mut cell)),
                '\n' => { row.push(std::mem::take(&mut cell)); rows.push(std::mem::take(&mut row)); },
                '\r' => {},
                '"' => return Err("CSV 引号格式非法".into()),
                _ => cell.push(character),
            }
        }
    }
    if quoted { return Err("CSV 引号格式非法".into()); }
    if !cell.is_empty() || !row.is_empty() { row.push(cell); rows.push(row); }
    Ok(rows)
}

/// 导入 1688 记录时先识别关闭订单，再按来源键幂等写入和软标记重复。
fn import_1688(database: &Database, documents: &[Value]) -> Result<Value, String> {
    import_1688_with_suppliers(database, documents, Vec::new())
}

/// 用户确认未匹配名称后，在一个事务中写入供应商、采购头和真实商品行。
fn import_1688_with_suppliers(database: &Database, documents: &[Value], create_supplier_names: Vec<String>) -> Result<Value, String> {
    if documents.len() > 500 { return Err("单次最多导入 500 条采购单".into()); }
    if create_supplier_names.len() > 200 { return Err("单次最多确认 200 家新供应商".into()); }
    for document in documents {
        if is_closed_1688(document) { continue; }
        let (total, refund) = validate_1688_amounts(document)?;
        if refund > total { return Err("退款金额不能超过采购总金额".into()); }
    }
    let mut imported_orders = 0usize;
    let mut imported_lines = 0usize;
    let mut skipped_closed_orders = Vec::new();
    let mut duplicates = 0usize;
    let mut updated_orders = 0usize;
    let mut updated_lines = 0usize;
    let mut unlinked_supplier_names = std::collections::BTreeSet::new();
    let mut warnings = Vec::new();
    let selected_supplier_names = create_supplier_names.iter().map(|name| normalize_supplier_name(name)).filter(|name| !name.is_empty()).collect::<BTreeSet<_>>();
    let mut created_suppliers = Vec::<Value>::new();
    let mut linked_supplier_orders = 0usize;
    for document in documents {
        if is_closed_1688(document) {
            skipped_closed_orders.push(document["orderNumber"].as_str().unwrap_or_default().to_owned());
            continue;
        }
        let source = document["sourceKey"].as_str().or(document["orderNumber"].as_str()).ok_or("采购单缺少来源编号")?;
        let number = document["orderNumber"].as_str().unwrap_or(source);
        let (amount, refund) = validate_1688_amounts(document)?;
        let lines = document["lines"].as_array().cloned().unwrap_or_default();
        let known_source = sql_error(database.with_connection(|c| c.query_row("SELECT procurement_order_id FROM procurement_import_flags WHERE organization_id='local' AND source_key=?1", [source], |row| row.get::<_, Option<String>>(0)).optional()))?;
        if let Some(existing_id) = known_source {
            // 同一 sourceKey 重导入：幂等补全而非静默跳过。
            // 修复旧版本（v4 时代）残缺导入：仅回填缺失字段，不覆盖已有真实数据；
            // 若本次没有任何字段/行项被补全，则按重复计数，绝不出现 0/0。
            let status = document["status"].as_str().unwrap_or("交易成功");
            let goods = document["goodsTotalMinor"].as_i64().unwrap_or(amount);
            let shipping = document["shippingFeeMinor"].as_i64().unwrap_or(0);
            let adjustment = document["sellerAdjustmentMinor"].as_i64().unwrap_or(0);
            let supplier_name = document["supplierName"].as_str().unwrap_or_default().trim().to_owned();
            let ordered_at = document["orderedAt"].as_str().filter(|v| !v.is_empty()).map(str::to_owned);
            let paid_at = document["paidAt"].as_str().filter(|v| !v.is_empty()).map(str::to_owned);
            let (head_changed, line_changes, supplier_created, supplier_linked, supplier_resolved) = sql_error(database.with_connection(|c| {
                let tx = c.unchecked_transaction()?;
                let mut head_changed = false;
                let mut line_changes = 0usize;
                let existing_ref = existing_id.as_deref().unwrap_or_default().to_owned();
                let head: Option<(Option<String>, Option<String>, Option<String>, Option<String>, i64, i64, i64, i64)> = tx.query_row("SELECT source_order_status,ordered_at,paid_at,supplier_name,goods_total_minor,shipping_fee_minor,seller_adjustment_minor,imported_line_count FROM procurement_orders WHERE organization_id='local' AND id=?1", [&existing_ref], |r| Ok((r.get::<_,Option<String>>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,Option<String>>(2)?,r.get::<_,Option<String>>(3)?,r.get::<_,i64>(4)?,r.get::<_,i64>(5)?,r.get::<_,i64>(6)?,r.get::<_,i64>(7)?))).optional()?;
                if let Some((existing_status,existing_ordered_at,existing_paid_at,existing_supplier,existing_goods,existing_shipping,existing_adjustment,existing_imported_lines)) = head {
                    let next_status = if existing_status.as_deref().map(str::trim).unwrap_or_default().is_empty() { Some(status.to_owned()) } else { existing_status.clone() };
                    let next_ordered_at = existing_ordered_at.clone().or_else(|| ordered_at.clone());
                    let next_paid_at = existing_paid_at.clone().or_else(|| paid_at.clone());
                    let next_goods = if existing_goods == 0 && goods > 0 { goods } else { existing_goods };
                    let next_shipping = if existing_shipping == 0 && shipping > 0 { shipping } else { existing_shipping };
                    let next_adjustment = if existing_adjustment == 0 && adjustment != 0 { adjustment } else { existing_adjustment };
                    let next_supplier = if existing_supplier.as_deref().map(str::trim).map(|v| v.is_empty() || v == "未知供应商").unwrap_or(true) && !supplier_name.is_empty() { Some(supplier_name.clone()) } else { existing_supplier.clone() };
                    let next_imported_lines = if existing_imported_lines == 0 { lines.len() as i64 } else { existing_imported_lines };
                    if next_status != existing_status || next_ordered_at != existing_ordered_at || next_paid_at != existing_paid_at || next_supplier != existing_supplier || next_goods != existing_goods || next_shipping != existing_shipping || next_adjustment != existing_adjustment || next_imported_lines != existing_imported_lines { head_changed = true; }
                    tx.execute("UPDATE procurement_orders SET source_order_status=?2, ordered_at=?3, paid_at=?4, supplier_name=?5, goods_total_minor=?6, shipping_fee_minor=?7, seller_adjustment_minor=?8, imported_line_count=?9 WHERE organization_id='local' AND id=?1", params![existing_ref, next_status, next_ordered_at, next_paid_at, next_supplier, next_goods, next_shipping, next_adjustment, next_imported_lines])?;
                }
                // 行项逐条定点补全：先按 external_line_id / 行号匹配，再仅回填缺失字段；
                // 显式保留 sku_id 与用途等人工编辑字段，绝不 DELETE 重插。
                for (index, line) in lines.iter().enumerate() {
                    let quantity = line["orderedQty"].as_i64().unwrap_or(0);
                    let unit_price = line["unitPriceMinor"].as_i64().unwrap_or(0);
                    let raw = line["lineGoodsAmountRawMinor"].as_i64().unwrap_or(unit_price.saturating_mul(quantity));
                    let net = line["lineGoodsAmountNetMinor"].as_i64().unwrap_or(raw);
                    let external_line_id = line["externalLineId"].as_str().filter(|v| !v.is_empty());
                    let mut existing_line: Option<(String, Option<String>, String, i64, i64)> = if let Some(external) = external_line_id {
                        tx.query_row("SELECT id,sku_id,IFNULL(product_name,''),quantity,IFNULL(unit_amount_minor,0) FROM procurement_order_lines WHERE organization_id='local' AND procurement_order_id=?1 AND external_line_id=?2", params![existing_ref, external], |r| Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,String>(2)?,r.get::<_,i64>(3)?,r.get::<_,i64>(4)?))).optional()?
                    } else { None };
                    // v4 残缺行没有外部行号：同位置存在空白/未命名/0 数量的占位行时按行号定点补全
                    if existing_line.is_none() {
                        existing_line = tx.query_row("SELECT id,sku_id,IFNULL(product_name,''),quantity,IFNULL(unit_amount_minor,0) FROM procurement_order_lines WHERE organization_id='local' AND procurement_order_id=?1 AND line_number=?2 AND (IFNULL(product_name,'')='' OR product_name='未命名商品' OR quantity=0)", params![existing_ref, index as i64 + 1], |r| Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,String>(2)?,r.get::<_,i64>(3)?,r.get::<_,i64>(4)?))).optional()?;
                    }
                    if let Some((line_id,existing_sku_id,existing_name,existing_quantity,existing_unit_amount)) = existing_line {
                        // sku_id（含已绑定映射）与其它人工字段不在回填范围内，天然保留。
                        let _ = &existing_sku_id;
                        let broken = existing_name.trim().is_empty() || existing_name == "未命名商品" || existing_quantity == 0 || existing_unit_amount == 0;
                        if !broken { continue; }
                        tx.execute("UPDATE procurement_order_lines SET product_name=CASE WHEN IFNULL(product_name,'')='' OR product_name='未命名商品' THEN ?2 ELSE product_name END, quantity=CASE WHEN quantity=0 THEN ?3 ELSE quantity END, unit_amount_minor=CASE WHEN IFNULL(unit_amount_minor,0)=0 THEN ?4 ELSE unit_amount_minor END, unit_price_minor=CASE WHEN IFNULL(unit_price_minor,0)=0 THEN ?5 ELSE unit_price_minor END, line_goods_amount_raw_minor=CASE WHEN IFNULL(line_goods_amount_raw_minor,0)=0 THEN ?6 ELSE line_goods_amount_raw_minor END, line_goods_amount_net_minor=CASE WHEN IFNULL(line_goods_amount_net_minor,0)=0 THEN ?7 ELSE line_goods_amount_net_minor END, external_line_id=COALESCE(external_line_id,?8), external_product_id=COALESCE(external_product_id,?9), external_sku_id=COALESCE(external_sku_id,?10), spec_text=COALESCE(spec_text,?11), supplier_sku_code=COALESCE(supplier_sku_code,?12), model=COALESCE(model,?13), unit_code=COALESCE(unit_code,?14) WHERE organization_id='local' AND id=?1", params![line_id, line["productTitle"].as_str().unwrap_or("未命名商品"), quantity, net, unit_price, raw, net, external_line_id, line["externalProductId"].as_str(), line["externalSkuId"].as_str(), line["specText"].as_str(), line["supplierSkuCode"].as_str(), line["model"].as_str(), line["unitCode"].as_str()])?;
                        head_changed = true;
                        line_changes += 1;
                    } else {
                        let repair_id = format!("{}-repair-{}", existing_ref, short_hash(&format!("{}:{}", external_line_id.unwrap_or("-"), index + 1)));
                        tx.execute("INSERT INTO procurement_order_lines(id,organization_id,procurement_order_id,line_number,product_name,quantity,unit_amount_minor,external_line_id,external_product_id,external_sku_id,spec_text,supplier_sku_code,model,unit_code,unit_price_minor,line_goods_amount_raw_minor,line_goods_amount_net_minor,shipping_fee_minor) VALUES(?1,'local',?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17) ON CONFLICT(organization_id,id) DO NOTHING", params![repair_id, existing_ref, index as i64 + 1, line["productTitle"].as_str().unwrap_or("未命名商品"), quantity, net, external_line_id, line["externalProductId"].as_str(), line["externalSkuId"].as_str(), line["specText"].as_str(), line["supplierSkuCode"].as_str(), line["model"].as_str(), line["unitCode"].as_str(), unit_price, raw, net, if index == 0 { shipping } else { 0 }])?;
                        head_changed = true;
                        line_changes += 1;
                    }
                }
                let (supplier_id, created_name) = resolve_import_supplier(&tx, &supplier_name, &selected_supplier_names)?;
                let supplier_resolved = supplier_id.is_some();
                let supplier_linked = if let Some(supplier_id) = supplier_id {
                    let changed = tx.execute("UPDATE procurement_orders SET supplier_id=?2 WHERE organization_id='local' AND id=?1 AND supplier_id IS NULL", params![existing_ref, supplier_id])?;
                    if changed > 0 { head_changed = true; }
                    changed > 0
                } else { false };
                tx.execute("UPDATE procurement_import_flags SET raw_json=?2 WHERE organization_id='local' AND source_key=?1", params![source, document.to_string()])?;
                tx.commit()?;
                Ok((head_changed, line_changes, created_name, supplier_linked, supplier_resolved))
            })).map_err(|_| "1688 采购单重导入补全失败".to_owned())?;
            if let Some(name) = supplier_created { created_suppliers.push(json!({"name": name})); }
            if supplier_linked { linked_supplier_orders += 1; }
            if !supplier_resolved && !supplier_name.is_empty() { unlinked_supplier_names.insert(supplier_name); }
            if head_changed || line_changes > 0 {
                updated_orders += 1;
                updated_lines += line_changes;
            } else {
                duplicates += 1;
            }
            continue;
        }
        let existing = sql_error(database.with_connection(|c| c.query_row("SELECT id FROM procurement_orders WHERE organization_id='local' AND order_number=?1", [number], |row| row.get::<_, String>(0)).optional()))?;
        if let Some(existing_id) = existing {
            duplicates += 1;
            sql_error(database.with_connection(|c| {
                c.execute("INSERT INTO procurement_import_flags(organization_id,source_key,procurement_order_id,duplicate_suspected,warning,raw_json) VALUES('local',?1,?2,1,'疑似重复采购单，已保留原始记录',?3) ON CONFLICT(organization_id,source_key) DO UPDATE SET duplicate_suspected=1,warning=excluded.warning", params![source, existing_id, document.to_string()])?;
                Ok(())
            })).map_err(|_| "重复标记保存失败".to_owned())?;
            continue;
        }
        let id = format!("p-{}", short_hash(source));
        let supplier_name = document["supplierName"].as_str().unwrap_or_default().trim().to_owned();
        let currency = document["currency"].as_str().unwrap_or("CNY");
        let goods = document["goodsTotalMinor"].as_i64().unwrap_or(amount);
        let shipping = document["shippingFeeMinor"].as_i64().unwrap_or(0);
        let adjustment = document["sellerAdjustmentMinor"].as_i64().unwrap_or(0);
        let status = document["status"].as_str().unwrap_or("交易成功");
        let (supplier_created, supplier_linked) = sql_error(database.with_connection(|c| {
            let tx = c.unchecked_transaction()?;
            let (supplier_id, created_name) = resolve_import_supplier(&tx, &supplier_name, &selected_supplier_names)?;
            let supplier_linked = supplier_id.is_some();
            let order_code = next_procurement_order_code(&tx, document["orderedAt"].as_str())?;
            tx.execute("INSERT INTO procurement_orders(id,organization_id,order_code,order_number,supplier_name,currency,total_amount_minor,partial_refund_suspected,source_order_status,order_status,ordered_at,paid_at,goods_total_minor,shipping_fee_minor,seller_adjustment_minor,supplier_id,imported_line_count) VALUES(?1,'local',?2,?3,?4,?5,?6,?7,?8,'open',?9,?10,?11,?12,?13,?14,?15)", params![id, order_code, number, supplier_name, currency, amount, (refund > 0) as i64, status, document["orderedAt"].as_str().filter(|v| !v.is_empty()), document["paidAt"].as_str().filter(|v| !v.is_empty()), goods, shipping, adjustment, supplier_id, lines.len() as i64])?;
            tx.execute("INSERT INTO procurement_ledgers(organization_id,id,procurement_order_id,ledger_type,amount_minor,currency,note) VALUES('local',?1,?2,'purchase',?3,?4,'1688 导入原始采购金额')", params![format!("{id}-purchase"), id, amount, currency])?;
            if refund > 0 { tx.execute("INSERT INTO procurement_ledgers(organization_id,id,procurement_order_id,ledger_type,amount_minor,currency,note) VALUES('local',?1,?2,'refund',?3,?4,'疑似部分退款；待人工核实')", params![format!("{id}-refund"), id, refund, currency])?; }
            for (index, line) in lines.iter().enumerate() {
                let quantity = line["orderedQty"].as_i64().unwrap_or(0);
                let unit_price = line["unitPriceMinor"].as_i64().unwrap_or(0);
                let raw = line["lineGoodsAmountRawMinor"].as_i64().unwrap_or(unit_price.saturating_mul(quantity));
                let net = line["lineGoodsAmountNetMinor"].as_i64().unwrap_or(raw);
                tx.execute("INSERT INTO procurement_order_lines(id,organization_id,procurement_order_id,line_number,product_name,quantity,unit_amount_minor,external_line_id,external_product_id,external_sku_id,spec_text,supplier_sku_code,model,unit_code,unit_price_minor,line_goods_amount_raw_minor,line_goods_amount_net_minor,shipping_fee_minor) VALUES(?1,'local',?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)", params![format!("{id}-line-{}", index + 1), id, index as i64 + 1, line["productTitle"].as_str().unwrap_or("未命名商品"), quantity, net, line["externalLineId"].as_str(), line["externalProductId"].as_str(), line["externalSkuId"].as_str(), line["specText"].as_str(), line["supplierSkuCode"].as_str(), line["model"].as_str(), line["unitCode"].as_str(), unit_price, raw, net, if index == 0 { shipping } else { 0 }])?;
            }
            let warning = if refund > 0 { Some("疑似部分退款，采购和退款已分别记账，需人工复核") } else { None };
            tx.execute("INSERT INTO procurement_import_flags(organization_id,source_key,procurement_order_id,duplicate_suspected,warning,raw_json) VALUES('local',?1,?2,0,?3,?4)", params![source, id, warning, document.to_string()])?;
            tx.commit()?;
            Ok((created_name, supplier_linked))
        })).map_err(|_| "1688 采购单导入失败".to_owned())?;
        if let Some(name) = supplier_created { created_suppliers.push(json!({"name": name})); }
        if supplier_linked { linked_supplier_orders += 1; }
        if !supplier_name.is_empty() {
            let linked: Option<String> = sql_error(database.with_connection(|c| c.query_row("SELECT supplier_id FROM procurement_orders WHERE organization_id='local' AND id=?1", [&id], |row| row.get(0))))?;
            if linked.is_none() { unlinked_supplier_names.insert(supplier_name); }
        }
        imported_orders += 1;
        imported_lines += lines.len();
        if refund > 0 { warnings.push(json!({"sourceKey": source, "warning": "疑似部分退款，需人工复核"})); }
    }
    let supplier_items = sql_error(database.with_connection(|c| {
        let mut query = c.prepare("SELECT id,supplier_code,name FROM suppliers WHERE organization_id='local' AND status='active' ORDER BY name")?;
        let rows = query.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })).map_err(|_| "供应商查询失败".to_owned())?;
    let created_suppliers = created_suppliers.into_iter().filter_map(|created| {
        let name = created["name"].as_str()?;
        supplier_items.iter().find(|(_, _, item_name)| normalize_supplier_name(item_name) == normalize_supplier_name(name))
            .map(|(id, supplier_code, item_name)| json!({"id": id, "supplierCode": supplier_code, "name": item_name}))
    }).collect::<Vec<_>>();
    Ok(json!({"imported": imported_lines, "importedOrders": imported_orders, "updated": updated_lines, "updatedOrders": updated_orders, "skippedClosed": skipped_closed_orders.len(), "skippedClosedOrders": skipped_closed_orders, "duplicateSuspected": duplicates, "warnings": warnings, "unlinkedSupplierNames": unlinked_supplier_names, "createdSuppliers": created_suppliers, "createdSupplierCount": created_suppliers.len(), "linkedSupplierOrderCount": linked_supplier_orders}))
}
fn is_closed_1688(document: &Value) -> bool {
    let status = document["status"].as_str().unwrap_or("").trim().to_lowercase();
    ["closed", "交易关闭", "已关闭", "cancelled"].contains(&status.as_str())
}

fn validate_1688_amounts(document: &Value) -> Result<(i64, i64), String> {
    let total = document["totalAmountMinor"].as_i64().ok_or("采购总金额必须为整数".to_owned())?;
    let refund = match document.get("refundAmountMinor") {
        None | Some(Value::Null) => 0,
        Some(value) => value.as_i64().ok_or("退款金额必须为整数".to_owned())?,
    };
    if total < 0 { return Err("采购总金额不能为负数".into()); }
    if refund < 0 { return Err("退款金额不能为负数".into()); }
    Ok((total, refund))
}

/// 按 apps/server 的 PO 规则以组织与下单日期独立递增，并在写事务内原子取号。
fn next_procurement_order_code(tx: &rusqlite::Transaction<'_>, ordered_at: Option<&str>) -> rusqlite::Result<String> {
    let document_date = ordered_at.and_then(|value| {
        chrono::DateTime::parse_from_rfc3339(value).ok().map(|date| date.with_timezone(&Utc).date_naive())
            .or_else(|| chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f").ok().map(|date| date.date()))
            .or_else(|| chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f").ok().map(|date| date.date()))
            .or_else(|| chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").ok())
    }).unwrap_or_else(|| Utc::now().date_naive());
    let date_text = document_date.format("%Y-%m-%d").to_string();
    let sequence = tx.query_row(
        "INSERT INTO procurement_order_code_counters(organization_id,document_date,next_value) VALUES('local',?1,2) ON CONFLICT(organization_id,document_date) DO UPDATE SET next_value=procurement_order_code_counters.next_value+1 RETURNING next_value-1",
        [&date_text],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(format!("PO{}-{sequence:06}", document_date.format("%Y%m%d")))
}

/// 在单一 SQLite 事务内更新选中采购行的用途；只改用途列，保留 SKU 和其余人工字段。
fn mark_procurement_purpose(database: &Database, line_ids: &[String], purpose: &str) -> Result<usize, String> {
    if !matches!(purpose, "unclassified" | "cross_border_stock" | "gift" | "consumable" | "personal_use") {
        return Err("采购用途无效，请重新选择。".into());
    }
    if line_ids.is_empty() || line_ids.len() > 500 {
        return Err("请选择 1 至 500 条采购行后重试。".into());
    }
    let identifiers = line_ids.iter().map(|value| value.trim()).filter(|value| !value.is_empty()).collect::<BTreeSet<_>>();
    if identifiers.len() != line_ids.len() {
        return Err("采购行标识无效，请刷新后重试。".into());
    }
    database.with_connection(|connection| {
        let tx = connection.unchecked_transaction()?;
        let mut changed = 0usize;
        for id in identifiers {
            changed += tx.execute(
                "UPDATE procurement_order_lines SET purpose=?2 WHERE organization_id='local' AND id=?1 AND purpose<>?2",
                params![id, purpose],
            )?;
        }
        tx.commit()?;
        Ok(changed)
    }).map_err(|_| "采购用途保存失败，请稍后重试。".into())
}

/// Tauri 写入口只接受内部行标识与枚举用途，不允许客户端指定租户或任意字段。
#[tauri::command]
pub fn procurement_mark_purpose(state: State<'_, BusinessState>, line_ids: Vec<String>, purpose: String) -> Result<Value, String> {
    let changed_count = mark_procurement_purpose(db(&state), &line_ids, &purpose)?;
    Ok(json!({"changedCount": changed_count}))
}

#[tauri::command]
pub fn master_data_skus(state: State<'_, BusinessState>, search: Option<String>) -> Result<Value,String> {let search=search.unwrap_or_default();sql_error(db(&state).with_connection(|c|{let mut q=c.prepare("SELECT id,product_id,code,name FROM skus WHERE organization_id='local' AND (?1='' OR code LIKE '%'||?1||'%' OR name LIKE '%'||?1||'%') ORDER BY code")?;let rows=q.query_map([search],|r|Ok(json!({"id":r.get::<_,String>(0)?,"productId":r.get::<_,Option<String>>(1)?,"code":r.get::<_,String>(2)?,"name":r.get::<_,Option<String>>(3)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;Ok(json!({"items":rows}))})).map_err(|_|"SKU 查询失败".into())}
#[tauri::command]
pub fn products_list(state: State<'_, BusinessState>, search: Option<String>) -> Result<Value, String> {
    let search = search.unwrap_or_default();
    sql_error(db(&state).with_connection(|connection| {
        let mut query = connection.prepare("SELECT p.id,p.code,p.name,p.created_at,(SELECT count(*) FROM skus s WHERE s.organization_id=p.organization_id AND s.product_id=p.id) FROM products p WHERE p.organization_id='local' AND (?1='' OR p.name LIKE '%'||?1||'%' OR coalesce(p.code,'') LIKE '%'||?1||'%') ORDER BY p.created_at DESC,p.name")?;
        let rows = query.query_map([search], |row| Ok(json!({"id":row.get::<_,String>(0)?,"product_code":row.get::<_,Option<String>>(1)?.unwrap_or_default(),"name":row.get::<_,String>(2)?,"name_zh":null,"brand":null,"category_id":null,"description":null,"length_mm":null,"width_mm":null,"height_mm":null,"net_weight_g":null,"spec_source":null,"status":"active","created_at":row.get::<_,String>(3)?,"updated_at":row.get::<_,String>(3)?,"sku_count":row.get::<_,i64>(4)?,"supplier_count":0,"primary_image":null,"image_count":0,"variants":[],"price_min":null,"price_max":null,"last_actor_id":null,"last_actor_type":"user","last_actor_name":"桌面用户"})))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json!({"products":rows}))
    })).map_err(|_| "商品主数据查询失败".into())
}

#[tauri::command]
pub fn product_save(state: State<'_, BusinessState>, product: Value) -> Result<Value, String> {
    let id = product["id"].as_str().or(product["sourceKey"].as_str()).filter(|value| !value.trim().is_empty()).ok_or("商品缺少本机标识")?;
    let name = required_str(&product, "name")?;
    let code = product["code"].as_str().or(product["productCode"].as_str()).map(str::to_owned).unwrap_or_else(|| format!("PD-{}", short_hash(id)));
    sql_error(db(&state).with_connection(|connection| {
        connection.execute("INSERT INTO products(id,organization_id,name,code) VALUES(?1,'local',?2,?3) ON CONFLICT(organization_id,id) DO UPDATE SET name=excluded.name,code=excluded.code", params![id,name,code])?;
        if let Some(skus) = product["skus"].as_array() {
            for (index, sku) in skus.iter().enumerate() {
                let sku_id = sku["id"].as_str().filter(|value| !value.is_empty()).map(str::to_owned).unwrap_or_else(|| format!("{id}-{}", index + 1));
                let sku_code = sku["code"].as_str().or(sku["skuCode"].as_str()).map(str::to_owned).unwrap_or_else(|| format!("{code}-{}", index + 1));
                connection.execute("INSERT INTO skus(id,organization_id,product_id,code,name) VALUES(?1,'local',?2,?3,?4) ON CONFLICT(organization_id,id) DO UPDATE SET product_id=excluded.product_id,code=excluded.code,name=excluded.name", params![sku_id,id,sku_code,sku["name"].as_str()])?;
            }
        }
        Ok(())
    })).map_err(|_| "商品主数据保存失败".to_owned())?;
    Ok(json!({"id":id,"code":code,"saved":true}))
}
#[tauri::command]
pub fn sku_mapping_save(state: State<'_, BusinessState>, mapping: Value) -> Result<Value,String> {let id=required_str(&mapping,"id")?;let sku=required_str(&mapping,"skuId")?;let store=required_str(&mapping,"storeId")?;let external=required_str(&mapping,"externalSku")?;sql_error(db(&state).with_connection(|c|{c.execute("INSERT INTO sku_mappings(organization_id,id,sku_id,store_id,external_sku,offer_id) VALUES('local',?1,?2,?3,?4,?5) ON CONFLICT(organization_id,id) DO UPDATE SET sku_id=excluded.sku_id,store_id=excluded.store_id,external_sku=excluded.external_sku,offer_id=excluded.offer_id,updated_at=CURRENT_TIMESTAMP",params![id,sku,store,external,mapping["offerId"].as_str()])?;Ok(())})).map_err(|_|"SKU 映射保存失败".to_owned())?;Ok(json!({"id":id,"saved":true}))}

/// 删除单个店铺与外部 SKU 的本地映射。
#[tauri::command]
pub fn sku_mapping_delete(state: State<'_, BusinessState>, store_id: String, external_sku: String) -> Result<bool, String> {
    let changed = sql_error(db(&state).with_connection(|connection| connection.execute(
        "DELETE FROM sku_mappings WHERE organization_id='local' AND store_id=?1 AND external_sku=?2",
        params![store_id, external_sku],
    ))).map_err(|_| "SKU 映射删除失败".to_owned())?;
    Ok(changed > 0)
}
#[tauri::command]
pub fn suppliers_list(state: State<'_, BusinessState>) -> Result<Value,String>{sql_error(db(&state).with_connection(suppliers_list_query)).map_err(|_|"供应商查询失败".into())}
fn suppliers_list_query(connection: &rusqlite::Connection) -> rusqlite::Result<Value> {
    let mut query = connection.prepare("SELECT id,supplier_code,name,contact,notes,status,created_at,updated_at,creation_source,last_actor_type,last_actor_name FROM suppliers WHERE organization_id='local' ORDER BY name")?;
    let rows = query.query_map([], |row| Ok(json!({"id":row.get::<_,String>(0)?,"supplier_code":row.get::<_,String>(1)?,"name":row.get::<_,String>(2)?,"contact":row.get::<_,Option<String>>(3)?,"notes":row.get::<_,Option<String>>(4)?,"status":row.get::<_,String>(5)?,"created_at":row.get::<_,String>(6)?,"updated_at":row.get::<_,String>(7)?,"creation_source":row.get::<_,String>(8)?,"last_actor_type":row.get::<_,String>(9)?,"last_actor_name":row.get::<_,String>(10)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"items": rows}))
}
#[tauri::command]
pub fn supplier_save(state: State<'_, BusinessState>, supplier: Value) -> Result<Value,String>{
    let id=required_str(&supplier,"id")?; let name=required_str(&supplier,"name")?;
    let code=sql_error(db(&state).with_connection(|c|{
        let tx=c.unchecked_transaction()?;
        let existing:Option<String>=tx.query_row("SELECT supplier_code FROM suppliers WHERE organization_id='local' AND id=?1",[id],|row|row.get(0)).optional()?;
        let code=if let Some(code)=existing {
            tx.execute("UPDATE suppliers SET name=?2,contact=?3,notes=?4,status=?5,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),last_actor_type='user',last_actor_name='本地用户' WHERE organization_id='local' AND id=?1",params![id,name,supplier["contact"].as_str(),supplier["notes"].as_str(),supplier["status"].as_str().unwrap_or("active")])?; code
        } else {
            let code=next_supplier_code(&tx,None)?;
            tx.execute("INSERT INTO suppliers(organization_id,id,name,contact,notes,status,supplier_code,creation_source,last_actor_type,last_actor_name) VALUES('local',?1,?2,?3,?4,?5,?6,'manual','user','本地用户')",params![id,name,supplier["contact"].as_str(),supplier["notes"].as_str(),supplier["status"].as_str().unwrap_or("active"),code])?; code
        };
        tx.commit()?; Ok(code)
    })).map_err(|_|"供应商保存失败".to_owned())?;
    Ok(json!({"id":id,"supplierCode":code,"saved":true}))
}

#[tauri::command]
pub fn sku_mappings_list(state: State<'_, BusinessState>, sku_id: Option<String>) -> Result<Value, String> {
    sql_error(db(&state).with_connection(|c| {
        let mut q = c.prepare("SELECT id,sku_id,store_id,external_sku,offer_id FROM sku_mappings WHERE organization_id='local' AND (?1 IS NULL OR sku_id=?1) ORDER BY external_sku")?;
        let rows = q.query_map([sku_id], |r| Ok(json!({"id":r.get::<_,String>(0)?,"skuId":r.get::<_,String>(1)?,"storeId":r.get::<_,String>(2)?,"externalSku":r.get::<_,String>(3)?,"offerId":r.get::<_,Option<String>>(4)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json!({"items": rows}))
    })).map_err(|_| "SKU 映射查询失败".into())
}

#[tauri::command]
pub fn sku_save(state: State<'_, BusinessState>, sku: Value) -> Result<Value, String> {
    let id = required_str(&sku, "id")?;
    let code = required_str(&sku, "code")?;
    sql_error(db(&state).with_connection(|c| {
        c.execute("INSERT INTO skus(id,organization_id,product_id,code,name) VALUES(?1,'local',?2,?3,?4) ON CONFLICT(organization_id,id) DO UPDATE SET product_id=excluded.product_id,code=excluded.code,name=excluded.name", params![id,sku["productId"].as_str(),code,sku["name"].as_str()])?;
        Ok(())
    })).map_err(|_| "SKU 保存失败".to_owned())?;
    Ok(json!({"id": id, "saved": true}))
}

#[tauri::command]
pub fn supplier_deactivate(state: State<'_, BusinessState>, supplier_id: String) -> Result<bool, String> {
    let changed = sql_error(db(&state).with_connection(|c| c.execute("UPDATE suppliers SET status='inactive',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),last_actor_type='user',last_actor_name='本地用户' WHERE organization_id='local' AND id=?1", [supplier_id])))
        .map_err(|_| "供应商停用失败".to_owned())?;
    Ok(changed > 0)
}

#[tauri::command]
pub fn keyword_sku_view(state: State<'_, BusinessState>, store_id: String, sku: Option<String>) -> Result<Value,String>{keyword_query(db(&state),"SELECT sku,window_start,window_end,buyers_searched,ordered_items,ordered_amount_minor,captured_at FROM v_latest_sku_window WHERE organization_id='local' AND store_id=?1 AND (?2 IS NULL OR sku=?2) ORDER BY captured_at DESC LIMIT 500",&store_id,sku.as_deref())}
#[tauri::command]
pub fn keyword_query_view(state: State<'_, BusinessState>, store_id: String, sku: Option<String>) -> Result<Value,String>{keyword_query(db(&state),"SELECT sku,query_raw,query_norm,period_days,window_start,window_end,ordered_items,buyers_searched,captured_at FROM v_latest_query_window WHERE organization_id='local' AND store_id=?1 AND (?2 IS NULL OR sku=?2) ORDER BY ordered_items DESC,buyers_searched DESC,query_raw LIMIT 500",&store_id,sku.as_deref())}
#[tauri::command]
pub fn keyword_order_view(state: State<'_, BusinessState>, store_id: String, sku: Option<String>) -> Result<Value,String>{keyword_query(db(&state),"SELECT sku,query_raw,ordered_items,buyers_searched,captured_at FROM v_latest_query_window WHERE organization_id='local' AND store_id=?1 AND (?2 IS NULL OR sku=?2) AND ordered_items>0 ORDER BY ordered_items DESC,buyers_searched DESC,query_raw LIMIT 500",&store_id,sku.as_deref())}
#[tauri::command]
pub fn keyword_serp_view(state: State<'_, BusinessState>, store_id: String, sku: Option<String>) -> Result<Value,String>{keyword_query(db(&state),"SELECT target_sku,query_raw,query_norm,region,found_in_top_n,rank_pos,checked_at,has_warning,competitors_json FROM fact_serp_check WHERE organization_id='local' AND store_id=?1 AND (?2 IS NULL OR target_sku=?2) ORDER BY checked_at DESC LIMIT 500",&store_id,sku.as_deref())}
#[tauri::command]
pub fn keyword_translation_view(state: State<'_, BusinessState>, store_id: String, _sku: Option<String>) -> Result<Value,String>{keyword_query(db(&state),"SELECT query_norm,query_sample_ru,zh_translation,zh_intent_note,human_verified,updated_at FROM dim_term_translations WHERE organization_id='local' AND store_id=?1 AND (?2 IS NULL OR ?2 IS NOT NULL) ORDER BY updated_at DESC LIMIT 500",&store_id,None)}
#[tauri::command]
pub fn keyword_batch_view(state: State<'_, BusinessState>, store_id: String) -> Result<Value,String>{keyword_query(db(&state),"SELECT batch_id,sku,effective_at,batch_type,changed_fields_json,target_keywords_json,hypothesis FROM optimization_batches WHERE organization_id='local' AND store_id=?1 AND (?2 IS NULL OR ?2 IS NOT NULL) ORDER BY effective_at DESC,batch_id LIMIT 500",&store_id,None)}
#[tauri::command]
pub fn keyword_run_view(state: State<'_, BusinessState>, store_id: String) -> Result<Value,String>{keyword_query(db(&state),"SELECT run_id,status,source_type,started_at,finished_at,stats_json FROM collection_runs WHERE organization_id='local' AND store_id=?1 AND (?2 IS NULL OR ?2 IS NOT NULL) ORDER BY started_at DESC,run_id DESC LIMIT 500",&store_id,None)}
#[tauri::command]
pub fn keyword_job_view(state: State<'_, BusinessState>, store_id: String) -> Result<Value,String>{keyword_query(db(&state),"SELECT job_id,sku,query_raw,region,status,priority,scheduled_for FROM serp_check_jobs WHERE organization_id='local' AND store_id=?1 AND (?2 IS NULL OR ?2 IS NOT NULL) ORDER BY priority DESC,scheduled_for,job_id LIMIT 500",&store_id,None)}
pub(crate) fn keyword_query(db:&Database,sql:&str,store:&str,sku:Option<&str>)->Result<Value,String>{sql_error(db.with_connection(|c|{let mut q=c.prepare(sql)?;let names=q.column_names().into_iter().map(str::to_owned).collect::<Vec<_>>();let rows=q.query_map(params![store,sku],|r|{let mut m=serde_json::Map::new();for (i,name) in names.iter().enumerate(){let val=match r.get_ref(i)?{rusqlite::types::ValueRef::Null=>Value::Null,rusqlite::types::ValueRef::Integer(v)=>json!(v),rusqlite::types::ValueRef::Real(v)=>json!(v),rusqlite::types::ValueRef::Text(v)=>json!(String::from_utf8_lossy(v)),rusqlite::types::ValueRef::Blob(_)=>Value::Null};m.insert(name.clone(),val);}Ok(Value::Object(m))})?.collect::<rusqlite::Result<Vec<_>>>()?;Ok(json!({"items":rows}))})).map_err(|_|"关键词分析查询失败".into())}
#[tauri::command]
pub fn keyword_review_write(state: State<'_, BusinessState>, input: Value) -> Result<Value,String>{let store=required_str(&input,"storeId")?;let note=required_str(&input,"note")?;let id=input["id"].as_str().map(str::to_owned).unwrap_or_else(||format!("review-{}",short_hash(&format!("{store}{}{}",input["sku"],note))));sql_error(db(&state).with_connection(|c|{c.execute("INSERT INTO keyword_review_notes(organization_id,id,store_id,sku,query_norm,note,reviewed_at) VALUES('local',?1,?2,?3,?4,?5,?6)",params![id,store,input["sku"].as_str(),input["queryNorm"].as_str(),note,Utc::now().to_rfc3339()])?;if let Some(norm)=input["queryNorm"].as_str(){c.execute("UPDATE dim_term_translations SET zh_intent_note=?1,human_verified=1,updated_at=CURRENT_TIMESTAMP WHERE organization_id='local' AND store_id=?2 AND query_norm=?3",params![note,store,norm])?;}Ok(())})).map_err(|_|"关键词复核保存失败".to_owned())?;Ok(json!({"id":id,"saved":true}))}

/// 订单头与商品行在同一查询中读取；没有明细时明确返回空数组。
/// 旧库或旧同步快照可能缺少可选 JSON 字段，因此解析失败时统一回退为空对象。
fn parse_order_json(value: &str) -> Value { serde_json::from_str(value).unwrap_or_else(|_| json!({})) }

/// 从已保存的 Ozon 配送/分析快照投影列表和详情共用的可选字段。
fn delivery_fields(delivery: &Value, analytics: &Value) -> (Option<String>,Option<String>,Option<String>,Option<String>) {
    let text = |values: [Option<&Value>;4]| values.into_iter().filter_map(|value|value.and_then(Value::as_str).filter(|text| !text.trim().is_empty())).next().map(str::to_owned);
    let delivery_name=text([delivery.get("name"),delivery.get("delivery_method_name"),None,None]);
    let warehouse_name=text([delivery.get("warehouse"),delivery.get("warehouse_name"),analytics.get("warehouse"),analytics.get("warehouse_name")]);
    let provider_name=text([delivery.get("tpl_provider"),delivery.get("tpl_provider_name"),analytics.get("tpl_provider"),analytics.get("tpl_provider_name")]);
    let provider_id=[delivery.get("tpl_provider_id"),analytics.get("tpl_provider_id")].into_iter().filter_map(|value|value.and_then(|value|value.as_i64().map(|number|number.to_string()).or_else(||value.as_str().filter(|text|!text.trim().is_empty()).map(str::to_owned)))).next();
    (delivery_name,warehouse_name,provider_name,provider_id)
}

/// 解析商品原始快照并容忍平台字段缺失；不通过 SKU/商品关联伪造平台商品摘要。
fn order_items(c: &rusqlite::Connection, posting_id: &str) -> rusqlite::Result<Vec<Value>> {
    let mut query=c.prepare("SELECT i.id,i.sku_id,s.code,s.name,i.quantity,i.unit_price_minor,i.currency_code,i.product_snapshot_json,p.main_image_url,p.product_id FROM channel_order_items i LEFT JOIN skus s ON s.organization_id=i.organization_id AND s.id=i.sku_id LEFT JOIN online_products p ON p.organization_id=i.organization_id AND p.store_id=i.channel_account_id AND p.offer_id=json_extract(i.product_snapshot_json,'$.offer_id') WHERE i.organization_id='local' AND i.posting_id=?1 ORDER BY i.line_number")?;
    let rows=query.query_map([posting_id],|row|{
        let snapshot=parse_order_json(&row.get::<_,String>(7)?);
        let sku_code=row.get::<_,Option<String>>(2)?;
        let sku_name=row.get::<_,Option<String>>(3)?;
        let product_image_url=row.get::<_,Option<String>>(8)?;
        let image_product_id=row.get::<_,Option<String>>(9)?;
        let image_url=snapshot.get("image_url").and_then(Value::as_str).or_else(||snapshot.get("primary_image").and_then(Value::as_str)).or_else(||snapshot.get("images").and_then(Value::as_array).and_then(|images|images.first()).and_then(Value::as_str)).or(product_image_url.as_deref());
        let text_field=|primary: &str, fallback: &str| snapshot.get(primary).and_then(Value::as_str).filter(|value| !value.trim().is_empty()).or_else(||snapshot.get(fallback).and_then(Value::as_str).filter(|value| !value.trim().is_empty()));
        let ozon_sku=snapshot.get("sku").and_then(|value|value.as_str().map(str::to_owned).or_else(||value.as_i64().map(|number|number.to_string())));
        Ok(json!({"id":row.get::<_,String>(0)?,"internalSkuCode":sku_code,"offerId":text_field("offer_id","offerId"),"ozonSku":ozon_sku,"name":text_field("name","product_name").map(str::to_owned).or(sku_name).unwrap_or_else(||"未命名商品".to_owned()),"quantity":row.get::<_,i64>(4)?,"price":row.get::<_,Option<i64>>(5)?.map(|value|format!("{:.2}",value as f64/100.0)),"currencyCode":row.get::<_,Option<String>>(6)?.or_else(||snapshot.get("currency_code").and_then(Value::as_str).map(str::to_owned)),"imageUrl":image_url,"imageProductId":image_product_id}))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

fn order_detail(c: &rusqlite::Connection, order_id: &str) -> rusqlite::Result<Value> {
    let row=c.query_row("SELECT id,posting_number,order_number,raw_status,normalized_status,products_amount_minor,currency_code,observed_at,financial_data_json,delivery_method_json,analytics_data_json,in_process_at,shipment_date,delivering_date,tracking_number FROM channel_order_postings WHERE organization_id='local' AND (id=?1 OR posting_number=?1)",[order_id],|r|Ok(json!({"id":r.get::<_,String>(0)?,"postingNumber":r.get::<_,String>(1)?,"orderNumber":r.get::<_,Option<String>>(2)?,"rawStatus":r.get::<_,String>(3)?,"status":r.get::<_,String>(4)?,"amountMinor":r.get::<_,Option<i64>>(5)?,"currency":r.get::<_,Option<String>>(6)?,"observedAt":r.get::<_,String>(7)?,"financial":parse_order_json(&r.get::<_,String>(8)?),"deliveryMethod":parse_order_json(&r.get::<_,String>(9)?),"analyticsData":parse_order_json(&r.get::<_,String>(10)?),"inProcessAt":r.get::<_,Option<String>>(11)?,"shipmentDate":r.get::<_,Option<String>>(12)?,"deliveringDate":r.get::<_,Option<String>>(13)?,"trackingNumber":r.get::<_,Option<String>>(14)?}))).optional()?;
    let Some(mut head)=row else{return Ok(Value::Null)};
    let delivery=&head["deliveryMethod"];
    let analytics=&head["analyticsData"];
    let (delivery_name,warehouse_name,provider_name,provider_id)=delivery_fields(delivery,analytics);
    head["deliveryMethodName"]=json!(delivery_name);
    head["warehouseName"]=json!(warehouse_name);
    head["tplProviderName"]=json!(provider_name);
    head["tplProviderId"]=json!(provider_id);
    head.as_object_mut().expect("订单详情为 JSON 对象").remove("deliveryMethod");
    head.as_object_mut().expect("订单详情为 JSON 对象").remove("analyticsData");
    head["items"]=json!(order_items(c,head["id"].as_str().unwrap_or_default())?);
    Ok(head)
}

/// 采购单列表保留头表金额，并将真实明细按行号返回给桌面桥。
fn procurement_documents(c: &rusqlite::Connection, search: &str, purpose: Option<&str>) -> rusqlite::Result<Value> {
    let mut query = c.prepare("SELECT id,order_code,order_number,supplier_name,currency,total_amount_minor,partial_refund_suspected,created_at,updated_at,source_order_status,order_status,ordered_at,paid_at,goods_total_minor,shipping_fee_minor,seller_adjustment_minor,supplier_id FROM procurement_orders WHERE organization_id='local' AND (?1='' OR order_code LIKE '%'||?1||'%' OR order_number LIKE '%'||?1||'%' OR supplier_name LIKE '%'||?1||'%') ORDER BY updated_at DESC")?;
    let heads = query.query_map([search], |r| Ok(json!({"id":r.get::<_,String>(0)?,"orderCode":r.get::<_,String>(1)?,"orderNumber":r.get::<_,String>(2)?,"externalOrderId":r.get::<_,String>(2)?,"supplierName":r.get::<_,Option<String>>(3)?,"currency":r.get::<_,String>(4)?,"totalAmountMinor":r.get::<_,i64>(5)?,"partialRefundSuspected":r.get::<_,i64>(6)?!=0,"createdAt":r.get::<_,String>(7)?,"updatedAt":r.get::<_,String>(8)?,"sourceOrderStatus":r.get::<_,Option<String>>(9)?,"orderStatus":r.get::<_,String>(10)?,"orderedAt":r.get::<_,Option<String>>(11)?,"paidAt":r.get::<_,Option<String>>(12)?,"goodsTotalMinor":r.get::<_,i64>(13)?,"shippingFeeMinor":r.get::<_,i64>(14)?,"sellerAdjustmentMinor":r.get::<_,i64>(15)?,"supplierId":r.get::<_,Option<String>>(16)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut output = Vec::with_capacity(heads.len());
    for mut head in heads {
        let mut lines = c.prepare("SELECT id,line_number,sku_id,purpose,product_name,quantity,unit_amount_minor,source_line_missing,external_line_id,external_product_id,external_sku_id,spec_text,supplier_sku_code,model,unit_code,unit_price_minor,line_goods_amount_raw_minor,line_goods_amount_net_minor,shipping_fee_minor FROM procurement_order_lines WHERE organization_id='local' AND procurement_order_id=?1 AND (?2 IS NULL OR purpose=?2) ORDER BY line_number")?;
        let mut rows = lines.query_map(params![head["id"].as_str().unwrap_or_default(), purpose], |r| Ok(json!({"id":r.get::<_,String>(0)?,"lineNumber":r.get::<_,i64>(1)?,"skuId":r.get::<_,Option<String>>(2)?,"purpose":r.get::<_,String>(3)?,"productName":r.get::<_,String>(4)?,"quantity":r.get::<_,i64>(5)?,"unitAmountMinor":r.get::<_,i64>(6)?,"sourceLineMissing":r.get::<_,i64>(7)?!=0,"externalLineId":r.get::<_,Option<String>>(8)?,"externalProductId":r.get::<_,Option<String>>(9)?,"externalSkuId":r.get::<_,Option<String>>(10)?,"specText":r.get::<_,Option<String>>(11)?,"supplierSkuCode":r.get::<_,Option<String>>(12)?,"model":r.get::<_,Option<String>>(13)?,"unitCode":r.get::<_,Option<String>>(14)?,"unitPriceMinor":r.get::<_,i64>(15)?,"lineGoodsAmountRawMinor":r.get::<_,i64>(16)?,"lineGoodsAmountNetMinor":r.get::<_,i64>(17)?,"shippingFeeMinor":r.get::<_,i64>(18)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
        // 用途筛选命中零行时必须排除订单头，不能生成来源缺失占位行混进结果。
        if rows.is_empty() && purpose.is_some() { continue; }
        if rows.is_empty() {
            // 保留有效采购单头的可见性，但明确标注来源明细缺失；占位行不参与导入行数统计。
            rows.push(json!({"id":format!("{}-source-missing", head["id"].as_str().unwrap_or_default()),"lineNumber":1,"skuId":null,"productName":"来源商品明细缺失","quantity":0,"unitAmountMinor":0,"sourceLineMissing":true,"externalLineId":null,"externalProductId":null,"externalSkuId":null,"specText":null,"supplierSkuCode":null,"model":null,"unitCode":null,"unitPriceMinor":0,"lineGoodsAmountRawMinor":0,"lineGoodsAmountNetMinor":0,"shippingFeeMinor":0}));
        }
        head["lines"] = json!(rows);
        output.push(head);
    }
    Ok(json!({"items":output}))
}
fn required_str<'a>(v:&'a Value,key:&str)->Result<&'a str,String>{v[key].as_str().filter(|s|!s.trim().is_empty()).ok_or_else(||format!("{key} 必填"))}
fn required_i64(v:&Value,key:&str)->Result<i64,String>{v[key].as_i64().ok_or_else(||format!("{key} 必须为整数"))}
fn short_hash(value:&str)->String{Sha256::digest(value.as_bytes()).iter().take(8).map(|b|format!("{b:02x}")).collect()}

#[cfg(test)]
mod tests {
    use super::*;

    fn database() -> Database {
        let db = Database::open(":memory:").unwrap();
        db.execute("INSERT INTO organizations(id,name) VALUES('local','Synthetic')", &[]).unwrap();
        db.execute("INSERT INTO channel_accounts(id,organization_id,name) VALUES('store','local','Synthetic')", &[]).unwrap();
        db
    }

    #[test]
    fn supplier_codes_are_month_scoped_unique_and_expand_past_four_digits() {
        let db = database();
        db.with_connection(|connection| {
            let tx = connection.unchecked_transaction()?;
            let first = next_supplier_code(&tx, Some("2026-12-03"))?;
            assert_eq!(first, "SP26120001");
            assert!(supplier_code_is_valid(&first));
            tx.execute("INSERT INTO suppliers(organization_id,id,name,supplier_code) VALUES('local','supplier-a','Synthetic A',?1)", [&first])?;
            let second = next_supplier_code(&tx, Some("2026-12-29"))?;
            assert_eq!(second, "SP26120002");
            tx.execute("INSERT INTO suppliers(organization_id,id,name,supplier_code) VALUES('local','supplier-b','Synthetic B',?1)", [&second])?;
            let next_month = next_supplier_code(&tx, Some("2027-01-01"))?;
            assert_eq!(next_month, "SP27010001");
            tx.execute("INSERT INTO suppliers(organization_id,id,name,supplier_code) VALUES('local','supplier-c','Synthetic C',?1)", [&next_month])?;
            tx.execute("INSERT INTO suppliers(organization_id,id,name,supplier_code) VALUES('local','supplier-d','Synthetic D','SP26129999')", [])?;
            tx.execute("UPDATE supplier_code_counters SET next_value=10000 WHERE organization_id='local' AND yymm='2612'", [])?;
            let expanded = next_supplier_code(&tx, Some("2026-12-30"))?;
            assert_eq!(expanded, "SP261210000");
            assert!(supplier_code_is_valid(&expanded));
            assert!(!supplier_code_is_valid("SP26130001"));
            tx.commit()
        }).unwrap();
    }

    /// 导入重放前后比较订单、行、账本和幂等标记的关键持久化字段。
    fn procurement_import_snapshot(database: &Database) -> Value {
        database.with_connection(|connection| {
            let mut query = connection.prepare("SELECT id,order_code,order_number FROM procurement_orders ORDER BY id")?;
            let heads = query.query_map([], |row| Ok(json!([row.get::<_,String>(0)?,row.get::<_,String>(1)?,row.get::<_,String>(2)?])))?.collect::<rusqlite::Result<Vec<_>>>()?;
            let mut query = connection.prepare("SELECT id,procurement_order_id,sku_id,purpose FROM procurement_order_lines ORDER BY id")?;
            let lines = query.query_map([], |row| Ok(json!([row.get::<_,String>(0)?,row.get::<_,String>(1)?,row.get::<_,Option<String>>(2)?,row.get::<_,String>(3)?])))?.collect::<rusqlite::Result<Vec<_>>>()?;
            let mut query = connection.prepare("SELECT id,procurement_order_id,ledger_type,amount_minor,currency,note FROM procurement_ledgers ORDER BY id")?;
            let ledgers = query.query_map([], |row| Ok(json!([row.get::<_,String>(0)?,row.get::<_,String>(1)?,row.get::<_,String>(2)?,row.get::<_,i64>(3)?,row.get::<_,String>(4)?,row.get::<_,String>(5)?])))?.collect::<rusqlite::Result<Vec<_>>>()?;
            let mut query = connection.prepare("SELECT source_key,procurement_order_id,duplicate_suspected,warning,raw_json FROM procurement_import_flags ORDER BY source_key")?;
            let flags = query.query_map([], |row| Ok(json!([row.get::<_,String>(0)?,row.get::<_,Option<String>>(1)?,row.get::<_,i64>(2)?,row.get::<_,Option<String>>(3)?,row.get::<_,String>(4)?])))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(json!({"heads":heads,"lines":lines,"ledgers":ledgers,"flags":flags}))
        }).unwrap()
    }

    #[test]
    fn online_product_image_roundtrips_a_synthetic_png_from_the_cache() {
        let db = database();
        let temp = tempfile::tempdir().unwrap();
        let cache = temp.path().join("ozon");
        std::fs::create_dir_all(&cache).unwrap();
        let path = cache.join("synthetic.png");
        let expected = include_bytes!("../../../tests/e2e/fixtures/item393-thumbnail.png");
        std::fs::write(&path, expected).unwrap();
        let stored_path = path.to_string_lossy().into_owned();
        db.execute("INSERT INTO online_products(organization_id,store_id,product_id,offer_id,name,status,image_path,observed_at) VALUES('local','store','synthetic-393','SYN-393','Synthetic image','on_sale',?1,'2026-12-29T00:00:00Z')", &[&stored_path]).unwrap();

        let result = read_online_product_image(&db, &cache, "synthetic-393").unwrap();
        assert_eq!(result["contentType"], "image/png");
        let bytes = result["bytes"].as_array().unwrap().iter().map(|byte| byte.as_u64().unwrap() as u8).collect::<Vec<_>>();
        assert_eq!(bytes, expected);
        // PNG IHDR 提供图像尺寸与颜色类型，实际像素解码由 E2E canvas 断言验证。
        assert_eq!(u32::from_be_bytes(bytes[16..20].try_into().unwrap()), 64);
        assert_eq!(u32::from_be_bytes(bytes[20..24].try_into().unwrap()), 64);
        assert_eq!(bytes[25], 2, "synthetic image uses saturated RGB pixels");
    }

    #[test]
    fn online_products_sort_by_source_creation_desc_nulls_last_and_project_date() {
        let db = database();
        db.execute("INSERT INTO online_products(organization_id,store_id,product_id,name,status,observed_at,source_created_at) VALUES
            ('local','store','p-older','Synthetic older','on_sale','2026-12-29','2025-01-01T00:00:00.000Z'),
            ('local','store','p-newest','Synthetic newest','on_sale','2026-12-29','2025-03-01T00:00:00.000Z'),
            ('local','store','p-middle','Synthetic middle','on_sale','2026-12-29','2025-02-01T00:00:00.000Z'),
            ('local','store','p-tie-a','Synthetic tie a','on_sale','2026-12-29','2025-02-01T00:00:00.000Z'),
            ('local','store','p-tie-z','Synthetic tie z','on_sale','2026-12-29','2025-02-01T00:00:00.000Z'),
            ('local','store','p-missing','Synthetic missing','on_sale','2026-12-29',NULL)", &[]).unwrap();
        let result = db.with_connection(|connection| online_products_query(connection, None, "", None, 0, 50)).unwrap();
        let items = result["items"].as_array().unwrap();
        assert_eq!(items.iter().map(|item| item["productId"].as_str().unwrap()).collect::<Vec<_>>(), vec!["p-newest", "p-tie-z", "p-tie-a", "p-middle", "p-older", "p-missing"]);
        assert_eq!(items[0]["sourceCreatedAt"], "2025-03-01T00:00:00.000Z");
        assert_eq!(items[5]["sourceCreatedAt"], Value::Null);
    }

    #[test]
    fn online_products_pagination_returns_real_total_and_linked_counts() {
        let db = database();
        db.execute("INSERT INTO skus(organization_id,id,code,name) VALUES('local','sku-1','SKU-1','Synthetic SKU')", &[]).unwrap();
        for index in 0..65 {
            let id = format!("p-{index:03}");
            let offer = format!("OFF-{index:03}");
            let name = if index < 5 { format!("Special {index}") } else { format!("Regular {index}") };
            // 与同步层实际保存值一致；归档筛选需由 UI 状态语义覆盖 off_sale。
            let status = if index < 60 { "on_sale" } else { "off_sale" };
            db.with_connection(|c| c.execute(
                "INSERT INTO online_products(organization_id,store_id,product_id,offer_id,name,status,observed_at) VALUES('local','store',?1,?2,?3,?4,'2026-12-31T00:00:00Z')",
                params![id, offer, name, status],
            )).unwrap();
            if index % 5 == 0 {
                db.with_connection(|c| c.execute(
                    "INSERT INTO sku_mappings(organization_id,id,sku_id,store_id,external_sku,offer_id) VALUES('local',?1,'sku-1','store',?2,?3)",
                    params![format!("map-{index}"), id, offer],
                )).unwrap();
            }
        }
        let page1 = db.with_connection(|c| online_products_query(c, Some("on_sale"), "", None, 0, 10)).unwrap();
        assert_eq!(page1["items"].as_array().unwrap().len(), 10);
        assert_eq!(page1["totalCount"], 60);
        assert_eq!(page1["linkedSkuCount"], 12);
        assert!(page1["items"].as_array().unwrap().iter().all(|item| item["status"] == "on_sale"));
        let archived = db.with_connection(|c| online_products_query(c, Some("archived"), "", None, 0, 10)).unwrap();
        assert_eq!(archived["items"].as_array().unwrap().len(), 5);
        assert_eq!(archived["totalCount"], 5);
        assert!(archived["items"].as_array().unwrap().iter().all(|item| item["status"] == "off_sale"));
        let page6 = db.with_connection(|c| online_products_query(c, Some("on_sale"), "", None, 50, 10)).unwrap();
        assert_eq!(page6["items"].as_array().unwrap().len(), 10);
        assert_eq!(page6["totalCount"], 60);
        let wide = db.with_connection(|c| online_products_query(c, Some("on_sale"), "", None, 0, 50)).unwrap();
        assert_eq!(wide["items"].as_array().unwrap().len(), 50);
        assert_eq!(wide["totalCount"], 60);
        let searched = db.with_connection(|c| online_products_query(c, Some("on_sale"), "Special", None, 0, 10)).unwrap();
        assert_eq!(searched["totalCount"], 5);
        assert_eq!(searched["linkedSkuCount"], 1);
        let linked = db.with_connection(|c| online_products_query(c, Some("on_sale"), "", Some("linked"), 0, 10)).unwrap();
        assert_eq!(linked["items"].as_array().unwrap().len(), 10);
        assert_eq!(linked["totalCount"], 12);
        assert_eq!(linked["linkedSkuCount"], 12);
        let unlinked = db.with_connection(|c| online_products_query(c, Some("on_sale"), "", Some("unlinked"), 0, 10)).unwrap();
        assert_eq!(unlinked["totalCount"], 48);
        assert_eq!(unlinked["linkedSkuCount"], 0);
    }

    #[test]
    fn online_product_status_filters_keep_unknown_separate_from_archive() {
        let db = database();
        for (id, status, ready) in [("sale", "on_sale", 1_i64), ("archive", "off_sale", 0), ("pending", "pending", 0), ("unknown", "unknown", 0)] {
            db.with_connection(|connection| connection.execute(
                "INSERT INTO online_products(organization_id,store_id,product_id,offer_id,name,status,stock,ready_to_sell,observed_at) VALUES('local','store',?1,?1,?1,?2,0,?3,'2027-01-01T00:00:00Z')",
                params![id, status, ready],
            )).unwrap();
        }
        let sale = db.with_connection(|connection| online_products_query(connection, Some("on_sale"), "", None, 0, 10)).unwrap();
        let archive = db.with_connection(|connection| online_products_query(connection, Some("archived"), "", None, 0, 10)).unwrap();
        let unknown = db.with_connection(|connection| online_products_query(connection, Some("unknown"), "", None, 0, 10)).unwrap();
        assert_eq!(sale["totalCount"], 1);
        assert_eq!(archive["totalCount"], 1);
        assert_eq!(unknown["totalCount"], 2);
    }

    #[test]
    fn order_list_pagination_returns_real_total_count() {
        let db = database();
        for index in 0..65 {
            let id = format!("post-{index:03}");
            let status = if index < 60 { "awaiting_packaging" } else { "delivered" };
            db.with_connection(|c| c.execute(
                "INSERT INTO channel_order_postings(id,organization_id,channel_account_id,posting_number,raw_status,normalized_status,observed_at) VALUES(?1,'local','store',?1,?2,?2,'2026-12-31T00:00:00Z')",
                params![id, status],
            )).unwrap();
        }
        let page1 = db.with_connection(|c| order_list(c, Some("awaiting_packaging"), 0, 10)).unwrap();
        assert_eq!(page1["items"].as_array().unwrap().len(), 10);
        assert_eq!(page1["totalCount"], 60);
        let page6 = db.with_connection(|c| order_list(c, Some("awaiting_packaging"), 50, 10)).unwrap();
        assert_eq!(page6["items"].as_array().unwrap().len(), 10);
        assert_eq!(page6["totalCount"], 60);
        let all_page = db.with_connection(|c| order_list(c, None, 0, 10)).unwrap();
        assert_eq!(all_page["totalCount"], 65);
    }

    #[test]
    fn order_list_all_matches_real_status_distribution_without_extra_filters() {
        let db = database();
        for (status, count) in [("awaiting_deliver", 1), ("cancelled", 9), ("delivered", 30), ("delivering", 69), ("shipped", 2)] {
            for index in 0..count {
                let id = format!("dist-{status}-{index:03}");
                db.with_connection(|connection| connection.execute(
                    "INSERT INTO channel_order_postings(id,organization_id,channel_account_id,posting_number,raw_status,normalized_status,observed_at) VALUES(?1,'local','store',?1,?2,?2,'2027-01-01T00:00:00Z')",
                    params![id, status],
                )).unwrap();
            }
        }
        let all = db.with_connection(|connection| order_list(connection, None, 0, 200)).unwrap();
        assert_eq!(all["totalCount"], 111);
        assert_eq!(all["items"].as_array().unwrap().len(), 111);
        let counts = db.with_connection(order_status_counts).unwrap();
        assert_eq!(counts["awaiting_deliver"], 1);
        assert_eq!(counts["cancelled"], 9);
        assert_eq!(counts["delivered"], 30);
        assert_eq!(counts["delivering"], 69);
        assert_eq!(counts["shipped"], 2);
        assert_eq!(counts.as_object().unwrap().values().map(|value| value.as_i64().unwrap()).sum::<i64>(), all["totalCount"].as_i64().unwrap());
        for (status, expected) in [("awaiting_deliver", 1), ("cancelled", 9), ("delivered", 30), ("delivering", 69), ("shipped", 2)] {
            let filtered = db.with_connection(|connection| order_list(connection, Some(status), 0, 200)).unwrap();
            assert_eq!(filtered["totalCount"], expected, "{status}");
            assert_eq!(filtered["items"].as_array().unwrap().len(), expected, "{status}");
        }
    }

    #[test]
    fn order_detail_reads_real_items_and_returns_honest_empty_rows() {
        let db=database();
        db.execute("INSERT INTO channel_order_postings(id,organization_id,channel_account_id,posting_number,raw_status,normalized_status,products_amount_minor,currency_code,observed_at,delivery_method_json,analytics_data_json,in_process_at,shipment_date,delivering_date,tracking_number) VALUES('post-1','local','store','POST-1','awaiting_packaging','awaiting_packaging',2498,'RUB','2026-12-28T00:00:00Z','{\"name\":\"Synthetic delivery\",\"warehouse\":\"Synthetic warehouse\",\"tpl_provider_id\":123,\"tpl_provider\":\"Synthetic carrier\"}','{}','2026-12-27T18:30:00Z','2026-12-29T18:30:00Z',NULL,'SYNTHETIC-TRACKING')",&[]).unwrap();
        db.execute("INSERT INTO channel_order_items(id,organization_id,channel_account_id,posting_id,line_number,quantity,unit_price_minor,currency_code,product_snapshot_json) VALUES('item-1','local','store','post-1',1,2,1249,'RUB','{\"offer_id\":\"OFFER-1\",\"sku\":\"9988\",\"name\":\"合成商品\"}')",&[]).unwrap();
        db.execute("INSERT INTO online_products(organization_id,store_id,product_id,offer_id,name,status,main_image_url,observed_at) VALUES('local','store','product-1','OFFER-1','合成商品','on_sale','https://127.0.0.1/synthetic-image.png','2026-12-28T00:00:00Z')",&[]).unwrap();
        let detail=db.with_connection(|c|order_detail(c,"POST-1")).unwrap();
        assert_eq!(detail["items"][0]["name"],"合成商品");
        assert_eq!(detail["items"][0]["offerId"],"OFFER-1");
        assert_eq!(detail["items"][0]["ozonSku"],"9988");
        assert_eq!(detail["items"][0]["quantity"],2);
        assert_eq!(detail["items"][0]["price"],"12.49");
        assert_eq!(detail["items"][0]["imageUrl"],"https://127.0.0.1/synthetic-image.png");
        assert_eq!(detail["items"][0]["imageProductId"],"product-1");
        assert_eq!(detail["deliveryMethodName"],"Synthetic delivery");
        assert_eq!(detail["warehouseName"],"Synthetic warehouse");
        assert_eq!(detail["tplProviderId"],"123");
        assert_eq!(detail["tplProviderName"],"Synthetic carrier");
        assert_eq!(detail["trackingNumber"],"SYNTHETIC-TRACKING");
        assert_eq!(detail["inProcessAt"],"2026-12-27T18:30:00Z");
        assert_eq!(detail["shipmentDate"],"2026-12-29T18:30:00Z");
        assert_eq!(detail["deliveringDate"],Value::Null);
        let list=db.with_connection(|c|order_list(c,None,0,50)).unwrap();
        assert_eq!(list["items"][0]["items"][0]["name"],"合成商品");
        assert_eq!(list["items"][0]["deliveryMethodName"],"Synthetic delivery");
        assert_eq!(list["items"][0]["warehouseName"],"Synthetic warehouse");
        assert_eq!(list["items"][0]["tplProviderId"],"123");
        assert_eq!(list["items"][0]["tplProviderName"],"Synthetic carrier");
        assert_eq!(list["items"][0]["trackingNumber"],"SYNTHETIC-TRACKING");
        assert_eq!(list["items"][0]["inProcessAt"],"2026-12-27T18:30:00Z");
        assert_eq!(list["items"][0]["shipmentDate"],"2026-12-29T18:30:00Z");
        db.execute("INSERT INTO channel_order_postings(id,organization_id,channel_account_id,posting_number,raw_status,normalized_status,observed_at) VALUES('post-empty','local','store','POST-EMPTY','awaiting_packaging','awaiting_packaging','2026-12-28T00:00:00Z')",&[]).unwrap();
        assert_eq!(db.with_connection(|c|order_detail(c,"POST-EMPTY")).unwrap()["items"],json!([]));
        assert_eq!(db.with_connection(|c|order_detail(c,"MISSING")).unwrap(),Value::Null);
    }

    #[test]
    fn procurement_list_preserves_header_and_real_line_granularity() {
        let db=database();
        db.execute("INSERT INTO procurement_orders(id,organization_id,order_code,order_number,supplier_name,currency,total_amount_minor) VALUES('po-1','local','PO20261228-000001','EXT-SYN-1','Synthetic','CNY',2200)",&[]).unwrap();
        db.execute("INSERT INTO procurement_order_lines(id,organization_id,procurement_order_id,line_number,product_name,quantity,unit_amount_minor) VALUES('line-1','local','po-1',1,'商品甲',2,700),('line-2','local','po-1',2,'商品乙',1,800)",&[]).unwrap();
        let result=db.with_connection(|c|procurement_documents(c,"",None)).unwrap();
        let order=&result["items"][0];
        assert_eq!(order["orderCode"],"PO20261228-000001");
        assert_eq!(order["orderNumber"],"EXT-SYN-1");
        assert_eq!(order["externalOrderId"],"EXT-SYN-1");
        assert_eq!(order["totalAmountMinor"],2200);
        assert_eq!(order["lines"].as_array().unwrap().len(),2);
        assert_eq!(order["lines"][0]["quantity"],2);
        assert_eq!(order["lines"][1]["productName"],"商品乙");
        assert_eq!(db.with_connection(|c|procurement_documents(c,"PO20261228-000001",None)).unwrap()["items"].as_array().unwrap().len(),1);
        assert_eq!(db.with_connection(|c|procurement_documents(c,"EXT-SYN-1",None)).unwrap()["items"].as_array().unwrap().len(),1);
        assert_eq!(db.with_connection(|c|procurement_documents(c,"no-match",None)).unwrap()["items"],json!([]));
    }

    #[test]
    fn procurement_documents_purpose_filter_excludes_other_lines_and_keeps_matching_totals() {
        let db = database();
        db.execute("INSERT INTO procurement_orders(id,organization_id,order_code,order_number,supplier_name,currency,total_amount_minor) VALUES('po-filter','local','PO-FILTER','EXT-FILTER','Synthetic','CNY',3000)", &[]).unwrap();
        db.execute("INSERT INTO procurement_order_lines(id,organization_id,procurement_order_id,line_number,purpose,product_name,quantity,unit_amount_minor) VALUES('line-stock','local','po-filter',1,'cross_border_stock','Stock item',1,1000),('line-pending','local','po-filter',2,'unclassified','Pending item',2,2000)", &[]).unwrap();
        let all = db.with_connection(|c| procurement_documents(c, "", None)).unwrap();
        assert_eq!(all["items"][0]["lines"].as_array().unwrap().len(), 2);
        let filtered = db.with_connection(|c| procurement_documents(c, "", Some("cross_border_stock"))).unwrap();
        assert_eq!(filtered["items"].as_array().unwrap().len(), 1);
        assert_eq!(filtered["items"][0]["lines"].as_array().unwrap().len(), 1);
        assert_eq!(filtered["items"][0]["lines"][0]["id"], "line-stock");
        let empty = db.with_connection(|c| procurement_documents(c, "", Some("personal_use"))).unwrap();
        assert_eq!(empty["items"], json!([]));
    }

    #[test]
    fn test_1688_import_links_selected_suppliers_on_first_import_and_existing_source_replay() {
        let db = database();
        let documents = vec![
            json!({"sourceKey":"SYN-A","orderNumber":"SYN-ORDER-A","status":"交易成功","currency":"CNY","totalAmountMinor":1200,"goodsTotalMinor":1200,"supplierName":"Synthetic Supplier A","orderedAt":"2026-12-28T00:00:00Z","lines":[{"externalLineId":"SYN-LINE-A","productTitle":"Synthetic Product A","orderedQty":1,"unitPriceMinor":1200,"lineGoodsAmountRawMinor":1200,"lineGoodsAmountNetMinor":1200}]}),
            json!({"sourceKey":"SYN-B","orderNumber":"SYN-ORDER-B","status":"交易成功","currency":"CNY","totalAmountMinor":800,"goodsTotalMinor":800,"supplierName":"Synthetic Supplier B","orderedAt":"2026-12-28T00:00:00Z","lines":[{"externalLineId":"SYN-LINE-B","productTitle":"Synthetic Product B","orderedQty":1,"unitPriceMinor":800,"lineGoodsAmountRawMinor":800,"lineGoodsAmountNetMinor":800}]})
        ];
        let first = import_1688_with_suppliers(&db, &documents, vec!["Synthetic Supplier A".into(), "Synthetic Supplier B".into()]).unwrap();
        assert_eq!(first["importedOrders"], 2);
        assert_eq!(first["createdSupplierCount"], 2);
        assert_eq!(first["linkedSupplierOrderCount"], 2);
        let created_rows = db.with_connection(suppliers_list_query).unwrap()["items"].as_array().unwrap().clone();
        assert_eq!(created_rows.len(), 2);
        assert!(created_rows.iter().all(|supplier| supplier["creation_source"] == "1688_import" && !supplier["created_at"].as_str().unwrap_or_default().is_empty() && supplier_code_is_valid(supplier["supplier_code"].as_str().unwrap_or_default())));
        db.execute("INSERT INTO skus(organization_id,id,code,name) VALUES('local','synthetic-sku','SYN-SKU','Synthetic SKU')", &[]).unwrap();
        db.execute("UPDATE procurement_orders SET supplier_id=NULL WHERE order_number IN ('SYN-ORDER-A','SYN-ORDER-B')", &[]).unwrap();
        db.execute("UPDATE procurement_order_lines SET sku_id='synthetic-sku',purpose='gift' WHERE external_line_id='SYN-LINE-A'", &[]).unwrap();
        let preserved = db.with_connection(|connection| connection.query_row("SELECT order_code,purpose,sku_id FROM procurement_orders JOIN procurement_order_lines ON procurement_order_lines.procurement_order_id=procurement_orders.id WHERE order_number='SYN-ORDER-A'", [], |row| Ok((row.get::<_,String>(0)?,row.get::<_,Option<String>>(1)?,row.get::<_,Option<String>>(2)?)))).unwrap();
        let replay = import_1688_with_suppliers(&db, &documents, vec!["  ＳＹＮＴＨＥＴＩＣ　ＳＵＰＰＬＩＥＲ Ａ ".into(), "synthetic supplier b".into()]).unwrap();
        assert_eq!(replay["importedOrders"], 0);
        assert_eq!(replay["createdSupplierCount"], 0);
        assert_eq!(replay["linkedSupplierOrderCount"], 2);
        let final_values = db.with_connection(|connection| {
            let order = connection.query_row("SELECT order_code,purpose,sku_id FROM procurement_orders JOIN procurement_order_lines ON procurement_order_lines.procurement_order_id=procurement_orders.id WHERE order_number='SYN-ORDER-A'", [], |row| Ok((row.get::<_,String>(0)?,row.get::<_,Option<String>>(1)?,row.get::<_,Option<String>>(2)?)))?;
            let linked = connection.query_row("SELECT count(*) FROM procurement_orders WHERE supplier_id IS NOT NULL", [], |row| row.get::<_,i64>(0))?;
            let orders = connection.query_row("SELECT count(*) FROM procurement_orders", [], |row| row.get::<_,i64>(0))?;
            let ledgers = connection.query_row("SELECT count(*) FROM procurement_ledgers", [], |row| row.get::<_,i64>(0))?;
            let flags = connection.query_row("SELECT count(*) FROM procurement_import_flags", [], |row| row.get::<_,i64>(0))?;
            let source_key = connection.query_row("SELECT source_key FROM procurement_import_flags WHERE procurement_order_id=(SELECT id FROM procurement_orders WHERE order_number='SYN-ORDER-A')", [], |row| row.get::<_,String>(0))?;
            Ok((order, linked, orders, ledgers, flags, source_key))
        }).unwrap();
        assert_eq!(final_values.0, preserved);
        assert_eq!(final_values.1, 2);
        assert_eq!(final_values.2, 2);
        assert_eq!(final_values.3, 2);
        assert_eq!(final_values.4, 2);
        assert_eq!(final_values.5, "SYN-A");
        assert_eq!(db.with_connection(suppliers_list_query).unwrap()["items"].as_array().unwrap().len(), 2);
        db.execute("UPDATE procurement_orders SET supplier_id=(SELECT supplier_id FROM procurement_orders WHERE order_number='SYN-ORDER-B') WHERE order_number='SYN-ORDER-A'", &[]).unwrap();
        let retained_supplier_id: Option<String> = db.with_connection(|connection| connection.query_row("SELECT supplier_id FROM procurement_orders WHERE order_number='SYN-ORDER-A'", [], |row| row.get(0))).unwrap();
        let repeated = import_1688_with_suppliers(&db, &documents, vec!["Synthetic   Supplier A".into(), "SYNTHETIC SUPPLIER B".into()]).unwrap();
        assert_eq!(repeated["createdSupplierCount"], 0);
        let after_repeat_supplier_id: Option<String> = db.with_connection(|connection| connection.query_row("SELECT supplier_id FROM procurement_orders WHERE order_number='SYN-ORDER-A'", [], |row| row.get(0))).unwrap();
        assert_eq!(after_repeat_supplier_id, retained_supplier_id);
        assert_eq!(db.with_connection(suppliers_list_query).unwrap()["items"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn reimport_old_unlinked_orders_from_zero_suppliers_creates_and_links_two_without_changing_history() {
        let db = database();
        let documents = vec![
            json!({"sourceKey":"SYN-OLD-A","orderNumber":"SYN-OLD-ORDER-A","status":"交易成功","currency":"CNY","totalAmountMinor":1250,"goodsTotalMinor":1250,"supplierName":"Synthetic Supplier A","orderedAt":"2026-12-27T00:00:00Z","lines":[{"externalLineId":"SYN-OLD-LINE-A","productTitle":"Synthetic Old Product A","orderedQty":1,"unitPriceMinor":1250,"lineGoodsAmountRawMinor":1250,"lineGoodsAmountNetMinor":1250}]}),
            json!({"sourceKey":"SYN-OLD-B","orderNumber":"SYN-OLD-ORDER-B","status":"交易成功","currency":"CNY","totalAmountMinor":875,"goodsTotalMinor":875,"supplierName":"Synthetic Supplier B","orderedAt":"2026-12-27T00:00:00Z","lines":[{"externalLineId":"SYN-OLD-LINE-B","productTitle":"Synthetic Old Product B","orderedQty":1,"unitPriceMinor":875,"lineGoodsAmountRawMinor":875,"lineGoodsAmountNetMinor":875}]})
        ];
        let initial = import_1688(&db, &documents).unwrap();
        assert_eq!(initial["importedOrders"], 2);
        assert_eq!(db.with_connection(suppliers_list_query).unwrap()["items"], json!([]));
        let unlinked = db.with_connection(|connection| connection.query_row("SELECT count(*) FROM procurement_orders WHERE supplier_id IS NULL", [], |row| row.get::<_,i64>(0))).unwrap();
        assert_eq!(unlinked, 2);
        db.execute("INSERT INTO skus(organization_id,id,code,name) VALUES('local','synthetic-old-sku-a','SYN-OLD-SKU-A','Synthetic old SKU A'),('local','synthetic-old-sku-b','SYN-OLD-SKU-B','Synthetic old SKU B')", &[]).unwrap();
        db.execute("UPDATE procurement_order_lines SET sku_id=CASE external_line_id WHEN 'SYN-OLD-LINE-A' THEN 'synthetic-old-sku-a' ELSE 'synthetic-old-sku-b' END,purpose=CASE external_line_id WHEN 'SYN-OLD-LINE-A' THEN 'gift' ELSE 'personal_use' END WHERE external_line_id IN ('SYN-OLD-LINE-A','SYN-OLD-LINE-B')", &[]).unwrap();
        let before = procurement_import_snapshot(&db);

        let replay = import_1688_with_suppliers(&db, &documents, vec!["Ｓｙｎｔｈｅｔｉｃ　Ｓｕｐｐｌｉｅｒ Ａ".into(), "  synthetic   supplier b ".into()]).unwrap();

        assert_eq!(replay["importedOrders"], 0);
        assert_eq!(replay["createdSupplierCount"], 2);
        assert_eq!(replay["createdSuppliers"].as_array().unwrap().len(), 2);
        assert_eq!(replay["linkedSupplierOrderCount"], 2);
        assert_eq!(db.with_connection(suppliers_list_query).unwrap()["items"].as_array().unwrap().len(), 2);
        let linked = db.with_connection(|connection| connection.query_row("SELECT count(*) FROM procurement_orders WHERE supplier_id IS NOT NULL", [], |row| row.get::<_,i64>(0))).unwrap();
        assert_eq!(linked, 2);
        assert_eq!(procurement_import_snapshot(&db), before, "order ids/codes, SKU/purpose, ledgers and import flags must stay unchanged");
    }

    #[test]
    fn test_1688_import_without_selected_suppliers_keeps_orders_unlinked() {
        let db = database();
        let document = json!({"sourceKey":"SYN-NO-CREATE","orderNumber":"SYN-NO-CREATE-ORDER","status":"交易成功","currency":"CNY","totalAmountMinor":300,"supplierName":"Synthetic Supplier A","lines":[]});
        let result = import_1688_with_suppliers(&db, &[document], vec![]).unwrap();
        assert_eq!(result["createdSupplierCount"], 0);
        assert_eq!(result["linkedSupplierOrderCount"], 0);
        assert_eq!(db.with_connection(suppliers_list_query).unwrap()["items"], json!([]));
        let supplier_id: Option<String> = db.with_connection(|connection| connection.query_row("SELECT supplier_id FROM procurement_orders WHERE order_number='SYN-NO-CREATE-ORDER'", [], |row| row.get(0))).unwrap();
        assert_eq!(supplier_id, None);
    }

    #[test]
    fn supplier_name_normalization_matches_server_nfkc_whitespace_and_lowercase_rules() {
        assert_eq!(normalize_supplier_name("  Ｓｙｎｔｈｅｔｉｃ　Supplier   A  "), "synthetic supplier a");
        assert_eq!(normalize_supplier_name("Synthetic\tSupplier\nA"), "synthetic supplier a");
        assert_eq!(normalize_supplier_name("İ"), "i\u{307}");
        assert_eq!(normalize_supplier_name("ı"), "ı");
        // Node 当前默认 locale 与 Rust 对希腊词尾 sigma 均输出最终 sigma。
        assert_eq!(normalize_supplier_name("ΟΣ"), "ος");
        assert_eq!(normalize_supplier_name("\u{feff}Synthetic\u{feff}Supplier A\u{feff}"), "synthetic supplier a");
        assert_eq!(normalize_supplier_name("Synthetic\u{0085}Supplier A"), "synthetic\u{0085}supplier a");
    }

    #[test]
    fn spec_extraction_matches_server_first_label_and_colon_rules() {
        assert_eq!(extract_spec_text("合成商品 规格：红色 规格：蓝色"), Some("红色 规格：蓝色"));
        assert_eq!(extract_spec_text("合成商品 规格型号无冒号"), None);
    }

    #[test]
    fn procurement_list_keeps_header_visible_when_source_has_no_valid_detail() {
        let db = database();
        let document = json!({"sourceKey":"SYN-HEADER-ONLY","orderNumber":"SYN-HEADER-ONLY","status":"交易成功","currency":"CNY","totalAmountMinor":900,"supplierName":"合成供应商","orderedAt":"2026-12-28T00:00:00Z","lines":[]});
        let imported = import_1688(&db, &[document.clone()]).unwrap();
        assert_eq!(imported["imported"], 0);
        assert_eq!(imported["importedOrders"], 1);
        let initial_code: String = db.with_connection(|connection| connection.query_row("SELECT order_code FROM procurement_orders WHERE order_number='SYN-HEADER-ONLY'", [], |row| row.get(0))).unwrap();
        assert_eq!(initial_code, "PO20261228-000001");
        let second = json!({"sourceKey":"SYN-HEADER-SECOND","orderNumber":"SYN-HEADER-SECOND","status":"交易成功","currency":"CNY","totalAmountMinor":901,"supplierName":"合成供应商","orderedAt":"2026-12-28T00:00:00Z","lines":[]});
        let _ = import_1688(&db, &[second]).unwrap();
        let second_code: String = db.with_connection(|connection| connection.query_row("SELECT order_code FROM procurement_orders WHERE order_number='SYN-HEADER-SECOND'", [], |row| row.get(0))).unwrap();
        assert_eq!(second_code, "PO20261228-000002");
        let replay = import_1688(&db, &[document]).unwrap();
        assert_eq!(replay["importedOrders"], 0);
        let retained_code: String = db.with_connection(|connection| connection.query_row("SELECT order_code FROM procurement_orders WHERE order_number='SYN-HEADER-ONLY'", [], |row| row.get(0))).unwrap();
        assert_eq!(retained_code, initial_code);
        let listed = db.with_connection(|connection| procurement_documents(connection, "", None)).unwrap();
        assert_eq!(listed["items"].as_array().unwrap().len(), 2);
        assert_eq!(listed["items"][0]["lines"][0]["sourceLineMissing"], true);
        assert_eq!(listed["items"][0]["lines"][0]["productName"], "来源商品明细缺失");
    }

    #[test]
    fn procurement_purpose_batch_and_single_line_writes_persist_without_changing_sku() {
        let db = database();
        let document = json!({"sourceKey":"PURPOSE-SYNTH","orderNumber":"PURPOSE-EXT-SYNTH","status":"等待卖家发货","currency":"CNY","totalAmountMinor":1800,"supplierName":"Synthetic Supplier","orderedAt":"2026-12-28T00:00:00Z","lines":[
            {"externalLineId":"PURPOSE-LINE-A","productTitle":"Synthetic Product A","orderedQty":1,"unitPriceMinor":1000,"lineGoodsAmountRawMinor":1000,"lineGoodsAmountNetMinor":1000},
            {"externalLineId":"PURPOSE-LINE-B","productTitle":"Synthetic Product B","orderedQty":1,"unitPriceMinor":800,"lineGoodsAmountRawMinor":800,"lineGoodsAmountNetMinor":800}
        ]});
        import_1688(&db, &[document]).unwrap();
        let line_ids = db.with_connection(|connection| {
            let mut query = connection.prepare("SELECT id FROM procurement_order_lines WHERE external_line_id IN ('PURPOSE-LINE-A','PURPOSE-LINE-B') ORDER BY external_line_id")?;
            let ids = query.query_map([], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(ids)
        }).unwrap();
        assert_eq!(line_ids.len(), 2);
        db.execute("INSERT INTO skus(organization_id,id,code,name) VALUES('local','purpose-sku','PURPOSE-SKU','Synthetic SKU')", &[]).unwrap();
        db.execute("UPDATE procurement_order_lines SET sku_id='purpose-sku' WHERE id=?1", &[&line_ids[0]]).unwrap();

        assert_eq!(mark_procurement_purpose(&db, &line_ids, "cross_border_stock").unwrap(), 2);
        let listed = db.with_connection(|connection| procurement_documents(connection, "PURPOSE-EXT-SYNTH", None)).unwrap();
        let listed_lines = listed["items"][0]["lines"].as_array().unwrap();
        assert!(listed_lines.iter().all(|line| line["purpose"] == "cross_border_stock"));
        assert_eq!(listed_lines[0]["skuId"], "purpose-sku");

        assert_eq!(mark_procurement_purpose(&db, &[line_ids[0].clone()], "gift").unwrap(), 1);
        assert_eq!(mark_procurement_purpose(&db, &[line_ids[0].clone()], "gift").unwrap(), 0);
        let detail = db.with_connection(|connection| connection.query_row("SELECT purpose,sku_id FROM procurement_order_lines WHERE id=?1", [&line_ids[0]], |row| Ok((row.get::<_,String>(0)?,row.get::<_,Option<String>>(1)?)))).unwrap();
        assert_eq!(detail, ("gift".into(), Some("purpose-sku".into())));
        let refreshed = db.with_connection(|connection| procurement_documents(connection, "PURPOSE-EXT-SYNTH", None)).unwrap();
        assert_eq!(refreshed["items"][0]["lines"][0]["purpose"], "gift");
    }

    #[test]
    fn reimport_same_source_repairs_broken_v4_orders_and_counts_updates() {
        let db = database();
        // 模拟 v4 残缺首导：单头存在，但行项/下单时间缺失
        let broken = json!({"sourceKey":"R-1","orderNumber":"R-N1","status":"交易成功","currency":"CNY","totalAmountMinor":8000,"supplierName":"合成供应商丙","lines":[]});
        let first = import_1688(&db, &[broken]).unwrap();
        assert_eq!(first["imported"], 0); // 无真实行项时只计订单头，不虚增导入行数
        let lines_before: i64 = db.with_connection(|c| Ok(c.query_row("SELECT count(*) FROM procurement_order_lines WHERE organization_id='local' AND procurement_order_id=(SELECT procurement_order_id FROM procurement_import_flags WHERE organization_id='local' AND source_key='R-1')", [], |r| r.get(0))?)).unwrap();
        assert_eq!(lines_before, 0);
        let ordered_at_before: Option<String> = db.with_connection(|c| Ok(c.query_row("SELECT ordered_at FROM procurement_orders WHERE organization_id='local' AND id=(SELECT procurement_order_id FROM procurement_import_flags WHERE organization_id='local' AND source_key='R-1')", [], |r| r.get(0))?)).unwrap();
        assert_eq!(ordered_at_before, None);
        // v5 重导入同一 sourceKey：应补全并计入 updated
        let full = json!({"sourceKey":"R-1","orderNumber":"R-N1","status":"交易成功","currency":"CNY","totalAmountMinor":8000,"supplierName":"合成供应商丙","orderedAt":"2026-12-22 08:00:00","paidAt":"2026-12-22 08:05:00","goodsTotalMinor":8000,
            "lines":[{"externalLineId":"R-1-L1","productTitle":"合成商品丙","orderedQty":4,"unitPriceMinor":2000,"lineGoodsAmountRawMinor":8000,"lineGoodsAmountNetMinor":8000,"specText":"黑色","supplierSkuCode":"SKU-R","model":"M1","unitCode":"件"}]});
        let replay = import_1688(&db, &[full]).unwrap();
        assert_eq!(replay["updated"], 1);
        assert_eq!(replay["updatedOrders"], 1);
        assert_eq!(replay["duplicateSuspected"], 0);
        assert_eq!(replay["imported"], 0);
        let lines_after: i64 = db.with_connection(|c| Ok(c.query_row("SELECT count(*) FROM procurement_order_lines WHERE organization_id='local'", [], |r| r.get(0))?)).unwrap();
        assert_eq!(lines_after, 1);
        let line = db.with_connection(|c| Ok(c.query_row("SELECT product_name,quantity,unit_price_minor FROM procurement_order_lines WHERE organization_id='local'", [], |r| Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?)))?)).unwrap();
        assert_eq!(line, ("合成商品丙".to_owned(), 4, 2000));
        let ordered_at_after: Option<String> = db.with_connection(|c| Ok(c.query_row("SELECT ordered_at FROM procurement_orders WHERE organization_id='local' AND id=(SELECT procurement_order_id FROM procurement_import_flags WHERE organization_id='local' AND source_key='R-1')", [], |r| r.get(0))?)).unwrap();
        assert_eq!(ordered_at_after, Some("2026-12-22 08:00:00".to_owned()));
        let ledgers: i64 = db.with_connection(|c| Ok(c.query_row("SELECT count(*) FROM procurement_ledgers WHERE organization_id='local'", [], |r| r.get(0))?)).unwrap();
        assert_eq!(ledgers, 1); // 不重复记账
    }

    #[test]
    fn reimport_backfills_rows_in_place_and_preserves_sku_links_and_purpose() {
        let db = database();
        // v4 残缺首导：单头存在、两行均为空白占位（其一已绑定 sku_id 并确认用途）
        let broken = json!({"sourceKey":"M-1","orderNumber":"M-N1","status":"交易成功","currency":"CNY","totalAmountMinor":13000,"supplierName":"合成供应商丁","lines":[]});
        let _ = import_1688(&db, &[broken]).unwrap();
        let order_id: String = db.with_connection(|c| Ok(c.query_row("SELECT procurement_order_id FROM procurement_import_flags WHERE organization_id='local' AND source_key='M-1'", [], |r| r.get(0))?)).unwrap();
        // 注入两条 v4 风格空白占位行：其一已绑定 sku_id 并确认用途（必须保留）
        db.with_connection(|c| {
            c.execute("INSERT INTO skus(id,organization_id,code,name) VALUES('sku-bound','local','SKU-BOUND','合成SKU') ON CONFLICT(organization_id,id) DO NOTHING", []).unwrap();
            c.execute("INSERT INTO procurement_order_lines(id,organization_id,procurement_order_id,line_number,product_name,quantity,unit_amount_minor,sku_id) VALUES('m1-repair-1','local',?1,1,'未命名商品',0,0,'sku-bound')", [&order_id]).unwrap();
            c.execute("INSERT INTO procurement_order_lines(id,organization_id,procurement_order_id,line_number,product_name,quantity,unit_amount_minor) VALUES('m1-repair-2','local',?1,2,'',0,0)", [&order_id]).unwrap();
            Ok::<(), rusqlite::Error>(())
        }).unwrap();
        // 重导入完整数据：两行都被补全
        let full = json!({"sourceKey":"M-1","orderNumber":"M-N1","status":"交易成功","currency":"CNY","totalAmountMinor":13000,"supplierName":"合成供应商丁","orderedAt":"2026-12-23 09:00:00",
            "lines":[
                {"externalLineId":"M-1-L1","productTitle":"合成商品一","orderedQty":2,"unitPriceMinor":3000,"lineGoodsAmountRawMinor":6000,"lineGoodsAmountNetMinor":6000},
                {"externalLineId":"M-1-L2","productTitle":"合成商品二","orderedQty":1,"unitPriceMinor":7000,"lineGoodsAmountRawMinor":7000,"lineGoodsAmountNetMinor":7000}
            ]});
        let replay = import_1688(&db, &[full]).unwrap();
        assert_eq!(replay["updatedOrders"], 1);
        assert_eq!(replay["duplicateSuspected"], 0);
        let rows: Vec<(String,String,i64,String)> = db.with_connection(|c| Ok({
            let mut q=c.prepare("SELECT product_name,IFNULL(sku_id,''),quantity,IFNULL(external_line_id,'') FROM procurement_order_lines WHERE organization_id='local' AND procurement_order_id=?1 ORDER BY line_number")?;
            let rows=q.query_map([&order_id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,i64>(2)?,r.get::<_,String>(3)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        })).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|(name,_,quantity,_)| !name.is_empty() && name != "未命名商品" && *quantity > 0));
        // 已绑定 sku_id 的行在补全后必须保留人工映射
        let bound = rows.iter().find(|(_,sku,_,_)| !sku.is_empty());
        assert!(bound.is_some(), "sku_id 必须保留");
    }

    #[test]
    fn reimport_does_not_touch_complete_orders_and_counts_closed_separately() {
        let db = database();
        let good = json!({"sourceKey":"G-1","orderNumber":"G-N1","status":"交易成功","currency":"CNY","totalAmountMinor":12000,"supplierName":"合成供应商甲","orderedAt":"2026-12-20 10:00:00","paidAt":"2026-12-20 10:01:00","goodsTotalMinor":12000,
            "lines":[{"externalLineId":"G-1-L1","productTitle":"合成商品甲","orderedQty":3,"unitPriceMinor":4000,"lineGoodsAmountRawMinor":12000,"lineGoodsAmountNetMinor":12000}]});
        let _ = import_1688(&db, &[good.clone()]).unwrap();
        let replay = import_1688(&db, &[good, json!({"sourceKey":"G-C","orderNumber":"G-C1","status":"交易关闭","totalAmountMinor":500})]).unwrap();
        assert_eq!(replay["updated"], 0);
        assert_eq!(replay["updatedOrders"], 0);
        assert_eq!(replay["duplicateSuspected"], 1); // 完整单无任何补全：按重复计数，UI 显示重复跳过
        assert_eq!(replay["skippedClosed"], 1);
        let line_count: i64 = db.with_connection(|c| Ok(c.query_row("SELECT count(*) FROM procurement_order_lines WHERE organization_id='local'", [], |r| r.get(0))?)).unwrap();
        assert_eq!(line_count, 1);
    }

    #[test]
    fn import_1688_skips_closed_tracks_refunds_and_flags_duplicates_idempotently() {
        let db = database();
        let records = vec![
            json!({"sourceKey":"closed-1","orderNumber":"C-1","status":"交易关闭","totalAmountMinor":500}),
            json!({"sourceKey":"open-1","orderNumber":"A-1","status":"交易成功","currency":"CNY","totalAmountMinor":12000,"refundAmountMinor":2500}),
        ];
        let first = import_1688(&db, &records).unwrap();
        assert_eq!(first["skippedClosed"], 1);
        assert_eq!(first["imported"], 0);
        assert_eq!(first["importedOrders"], 1);
        let replay = import_1688(&db, &records).unwrap();
        assert_eq!(replay["imported"], 0);
        let duplicate = import_1688(&db, &[json!({"sourceKey":"open-2","orderNumber":"A-1","totalAmountMinor":12000})]).unwrap();
        assert_eq!(duplicate["duplicateSuspected"], 1);
        let (ledgers, flags): (i64, i64) = db.with_connection(|c| Ok((
            c.query_row("SELECT count(*) FROM procurement_ledgers WHERE organization_id='local'", [], |r| r.get(0))?,
            c.query_row("SELECT count(*) FROM procurement_import_flags WHERE organization_id='local' AND duplicate_suspected=1", [], |r| r.get(0))?,
        ))).unwrap();
        assert_eq!(ledgers, 2);
        assert_eq!(flags, 1);
    }

    #[test]
    fn import_1688_rejects_over_refund_without_writes_and_allows_equal_refund() {
        let db = database();
        let over = json!({"sourceKey":"over","orderNumber":"OVER-1","totalAmountMinor":100,"refundAmountMinor":101});
        assert_eq!(import_1688(&db, &[over]).unwrap_err(), "退款金额不能超过采购总金额");
        let negative_total = json!({"sourceKey":"negative-total","orderNumber":"NEG-T-1","totalAmountMinor":-1,"refundAmountMinor":0});
        assert_eq!(import_1688(&db, &[negative_total]).unwrap_err(), "采购总金额不能为负数");
        let negative_refund = json!({"sourceKey":"negative-refund","orderNumber":"NEG-R-1","totalAmountMinor":100,"refundAmountMinor":-1});
        assert_eq!(import_1688(&db, &[negative_refund]).unwrap_err(), "退款金额不能为负数");
        let count: i64 = db.with_connection(|c| c.query_row("SELECT count(*) FROM procurement_orders", [], |r| r.get(0))).unwrap();
        assert_eq!(count, 0);

        let equal = json!({"sourceKey":"equal","orderNumber":"EQUAL-1","totalAmountMinor":100,"refundAmountMinor":100});
        let equal_result = import_1688(&db, &[equal]).unwrap();
        assert_eq!(equal_result["imported"], 0);
        assert_eq!(equal_result["importedOrders"], 1);
        let ledgers: Vec<String> = db.with_connection(|c| {
            let mut statement = c.prepare("SELECT ledger_type FROM procurement_ledgers WHERE organization_id='local' ORDER BY ledger_type")?;
            let values = statement.query_map([], |r| r.get(0))?.collect();
            values
        }).unwrap();
        assert_eq!(ledgers, vec!["purchase".to_owned(), "refund".to_owned()]);
    }

    #[test]
    fn csv_header_mapping_preserves_quoted_supplier_and_parses_minor_amounts() {
        let csv = "订单编号,订单状态,供应商名称,实付款,退款金额\n\"1688-001\",交易成功,\"华东, 供应\",12.34,2.50\n";
        let parsed = parse_1688_file("orders.csv", csv.as_bytes()).unwrap();
        assert_eq!(parsed["documents"][0]["orderNumber"], "1688-001");
        assert_eq!(parsed["documents"][0]["supplierName"], "华东, 供应");
        assert_eq!(parsed["documents"][0]["totalAmountMinor"], 1234);
        assert_eq!(parsed["documents"][0]["refundAmountMinor"], 250);
    }

    #[test]
    fn csv_malformed_header_rows_and_amounts_fail_before_import() {
        assert!(parse_1688_file("orders.csv", b"Order,Amount\nA-1,12.00\n").unwrap_err().contains("订单编号"));
        assert!(parse_1688_file("orders.csv", "订单编号,订单金额\n\"A-1,12.00\n".as_bytes()).unwrap_err().contains("CSV 引号"));
        assert!(parse_1688_file("orders.csv", "订单编号,订单金额\nA-1,not-money\n".as_bytes()).unwrap_err().contains("金额格式"));
        assert!(parse_1688_file("orders.csv", "订单编号,订单金额\nA-1,-1.00\n".as_bytes()).unwrap_err().contains("不能为负数"));
        assert!(parse_1688_file("orders.csv", "订单编号,订单金额,退款金额\nA-1,1.00,1.01\n".as_bytes()).unwrap_err().contains("超过采购总金额"));
    }

    #[test]
    fn xlsx_header_mapping_reads_inline_cells_and_amount_columns() {
        use std::io::Write;
        use zip::{write::SimpleFileOptions, ZipWriter};

        let mut workbook = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut workbook);
            let options = SimpleFileOptions::default();
            zip.start_file("[Content_Types].xml", options).unwrap();
            zip.write_all(r#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>"#.as_bytes()).unwrap();
            zip.start_file("xl/workbook.xml", options).unwrap();
            zip.write_all(r#"<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="订单" sheetId="1" r:id="rId1"/></sheets></workbook>"#.as_bytes()).unwrap();
            zip.start_file("xl/_rels/workbook.xml.rels", options).unwrap();
            zip.write_all(r#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#.as_bytes()).unwrap();
            zip.start_file("xl/worksheets/sheet1.xml", options).unwrap();
            zip.write_all(r#"<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>订单编号</t></is></c><c r="B1" t="inlineStr"><is><t>订单金额</t></is></c><c r="C1" t="inlineStr"><is><t>订单状态</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>XLSX-1</t></is></c><c r="B2" t="inlineStr"><is><t>88.10</t></is></c><c r="C2" t="inlineStr"><is><t>交易关闭</t></is></c></row></sheetData></worksheet>"#.as_bytes()).unwrap();
            zip.finish().unwrap();
        }
        let parsed = parse_1688_file("orders.xlsx", workbook.get_ref()).unwrap();
        assert_eq!(parsed["documents"][0]["orderNumber"], "XLSX-1");
        assert_eq!(parsed["documents"][0]["totalAmountMinor"], 8810);
        assert_eq!(parsed["documents"][0]["status"], "交易关闭");
    }

    #[test]
    fn xlsx_zip_bomb_is_rejected_before_workbook_parser_runs() {
        use std::cell::Cell;
        use std::io::Write;
        use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

        let mut bomb = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut bomb);
            let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            zip.start_file("xl/worksheets/sheet1.xml", options).unwrap();
            zip.write_all(&vec![b'0'; 2 * 1024 * 1024]).unwrap();
            zip.finish().unwrap();
        }

        let parser_called = Cell::new(false);
        let error = parse_xlsx_after_preflight(bomb.get_ref(), || {
            parser_called.set(true);
            Err::<(), String>("calamine 不应接收到压缩炸弹".into())
        }).unwrap_err();
        assert!(error.contains("压缩比超过 200"));
        assert!(!parser_called.get(), "预检拒绝后不应调用 calamine");
    }

    #[test]
    fn xlsx_forged_small_header_is_rejected_by_streamed_ratio_check() {
        use std::cell::Cell;
        use std::io::Write;
        use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

        let mut bomb = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut bomb);
            let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            zip.start_file("xl/worksheets/sheet1.xml", options).unwrap();
            zip.write_all(&vec![b'0'; 2 * 1024 * 1024]).unwrap();
            zip.finish().unwrap();
        }
        let mut forged = bomb.into_inner();
        let fake_size = (1_100_000_u32).to_le_bytes();
        let fake_compressed_size = (6_000_u32).to_le_bytes();
        let central_header = forged.windows(4).position(|window| window == b"PK\x01\x02").unwrap();
        forged[central_header + 24..central_header + 28].copy_from_slice(&fake_size);
        forged[central_header + 20..central_header + 24].copy_from_slice(&fake_compressed_size);

        // 将这份压缩炸弹的合成展开内容按读取块交给生产代码共用的比例校验器。
        let compressed_size = u32::from_le_bytes(fake_compressed_size) as u64;
        let mut expanded_stream = Cursor::new(vec![b'0'; 2 * 1024 * 1024]);
        let mut chunk = [0_u8; 8 * 1024];
        let mut entry_actual_bytes = 0_u64;
        let mut total_actual_bytes = 0_u64;
        let streamed_error = loop {
            let read = expanded_stream.read(&mut chunk).unwrap();
            if read == 0 { break None; }
            entry_actual_bytes += read as u64;
            total_actual_bytes += read as u64;
            let ratio_error = validate_xlsx_actual_ratio(entry_actual_bytes, compressed_size).err();
            if ratio_error.is_some() { break ratio_error; }
        };
        assert!(streamed_error.is_some_and(|error| error.contains("实际解压压缩比超过 200")));
        assert!(total_actual_bytes > 1024 * 1024);

        let parser_called = Cell::new(false);
        let error = parse_xlsx_after_preflight(&forged, || {
            parser_called.set(true);
            Err::<(), String>("calamine 不应接收到伪造头部压缩炸弹".into())
        }).unwrap_err();
        assert!(error.contains("XLSX"), "unexpected preflight error: {error}");
        assert!(!parser_called.get(), "流式预检拒绝后不应调用 calamine");
    }

    #[test]
    fn synthetic_1688_export_fixture_parses_into_order_batches() {
        let bytes = include_bytes!("../../../tests/fixtures/procurement/1688-ac1-synthetic.xlsx");
        let parsed = parse_1688_file("synthetic.xlsx", bytes).unwrap();
        assert!(parsed["rowCount"].as_u64().unwrap() > 0);
        assert!(parsed["documents"].as_array().unwrap().iter().all(|document| document["orderNumber"].as_str().is_some()));
        let documents = parsed["documents"].as_array().unwrap();
        let all_lines = documents.iter().flat_map(|document| document["lines"].as_array().into_iter().flatten()).collect::<Vec<_>>();
        assert!(documents.iter().filter(|document| !is_closed_1688(document)).all(|document| {
            document["status"].as_str().is_some_and(|status| !status.is_empty())
                && document["orderedAt"].as_str().is_some_and(|value| value.ends_with('Z'))
                && document["paidAt"].as_str().is_some_and(|value| value.ends_with('Z'))
        }), "active order status and source times must be normalized and retained");
        assert!(all_lines.iter().all(|line| line["productTitle"].as_str().is_some_and(|value| !value.is_empty())
            && line["externalProductId"].as_str().is_some_and(|value| !value.is_empty())
            && line["externalSkuId"].as_str().is_some_and(|value| !value.is_empty())
            && line["orderedQty"].as_i64().is_some_and(|value| value > 0)
            && line["unitPriceMinor"].as_i64().is_some_and(|value| value >= 0)
            && line["shippingFeeMinor"].as_i64().is_some()), "synthetic detail fields must map into durable line snapshots");
        assert!(all_lines.iter().any(|line| line["specText"].as_str().is_some_and(|value| !value.is_empty())), "synthetic multi-spec rows must retain their specs");
        let detailed_lines = all_lines.len();
        assert!(detailed_lines > 0, "standard synthetic workbook must keep real item rows");
        let database = database();
        let result = import_1688(&database, parsed["documents"].as_array().unwrap()).unwrap();
        assert_eq!(result["imported"].as_u64().unwrap() as usize, detailed_lines);
        let stored_lines: i64 = database.with_connection(|connection| connection.query_row("SELECT count(*) FROM procurement_order_lines WHERE organization_id='local' AND external_product_id IS NOT NULL AND external_sku_id IS NOT NULL", [], |row| row.get(0))).unwrap();
        assert_eq!(stored_lines as usize, detailed_lines);
    }

}
