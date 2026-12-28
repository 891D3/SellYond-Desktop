//! Ozon 同步适配；凭证只用于请求头，不进入事件、错误或 IPC 返回值。
use crate::{config::AppConfig, db::Database};
use chrono::Utc;
use reqwest::{blocking::Client, header, StatusCode, Url};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::{Path, PathBuf}, time::Duration};

const API_ROOT: &str = "https://api-seller.ozon.ru";

pub struct OzonClient { client: Client, root: Url, client_id: String, api_key: String }

impl OzonClient {
    pub fn from_config(config: &AppConfig) -> Result<Self, String> {
        if config.ozon_environment.as_deref().is_some_and(|environment| environment != "production") {
            return Err("当前仅配置了 Ozon 正式 API；测试环境同步已禁用，避免请求误发到正式环境".into());
        }
        Self::new(API_ROOT, config.ozon_client_id.as_deref().unwrap_or_default(), config.ozon_api_key.as_deref().unwrap_or_default())
    }
    fn new(root: &str, client_id: &str, api_key: &str) -> Result<Self, String> {
        Self::new_with_timeout(root, client_id, api_key, Duration::from_secs(20))
    }
    fn new_with_timeout(root: &str, client_id: &str, api_key: &str, timeout: Duration) -> Result<Self, String> {
        if client_id.trim().is_empty() || api_key.trim().is_empty() { return Err("Ozon 店铺凭证尚未配置".into()); }
        let root = Url::parse(root).map_err(|_| "Ozon API 地址无效")?;
        if !matches!(root.scheme(), "http" | "https") || root.host_str().is_none() { return Err("Ozon API 地址无效".into()); }
        let client = Client::builder().timeout(timeout).build().map_err(|_| "无法初始化 Ozon 网络客户端")?;
        Ok(Self { client, root, client_id: client_id.into(), api_key: api_key.into() })
    }
    fn post(&self, path: &str, body: &Value) -> Result<Value, String> {
        let url = self.root.join(path.trim_start_matches('/')).map_err(|_| "Ozon API 地址无效")?;
        for attempt in 0..4 {
            let result = self.client.post(url.clone()).header("Client-Id", &self.client_id).header("Api-Key", &self.api_key).header(header::CONTENT_TYPE, "application/json").json(body).send();
            match result {
                Ok(response) if response.status() == StatusCode::TOO_MANY_REQUESTS || response.status().is_server_error() => {
                    let status = response.status();
                    let diagnostic = upstream_error(response, &self.client_id, &self.api_key);
                    if status.is_client_error() { return Err(diagnostic); }
                    if attempt == 3 { return Err(diagnostic); }
                    std::thread::sleep(Duration::from_millis(250 * (1_u64 << attempt)));
                }
                Ok(response) if !response.status().is_success() => return Err(upstream_error(response, &self.client_id, &self.api_key)),
                Ok(response) => return response.json::<Value>().map_err(|_| "Ozon API 响应格式无效".into()),
                Err(error) if attempt < 3 => {
                    if error.is_timeout() { return Err("Ozon API 请求超时（20 秒）".into()); }
                    std::thread::sleep(Duration::from_millis(250 * (1_u64 << attempt)));
                }
                Err(error) => return Err(if error.is_timeout() { "Ozon API 请求超时（20 秒）".into() } else if error.is_connect() { "Ozon API 连接失败，请检查网络或 TLS 证书".into() } else { "Ozon API 网络请求失败".into() }),
            }
        }
        Err("Ozon API 暂时不可用".into())
    }
    fn pages(&self, path: &str, make_body: impl Fn(i64) -> Value) -> Result<Vec<Value>, String> {
        let mut offset = 0;
        let mut result = Vec::new();
        loop {
            let value = self.post(path, &make_body(offset))?;
            let rows = value.pointer("/result").and_then(Value::as_array)
                .or_else(|| value.pointer("/result/items").and_then(Value::as_array))
                .or_else(|| value.pointer("/result/postings").and_then(Value::as_array))
                .cloned().unwrap_or_default();
            let count = rows.len(); result.extend(rows);
            if count == 0 || count < 1000 { break; }
            offset += count as i64;
            if offset > 1_000_000 { return Err("Ozon 分页数量超过上限".into()); }
        }
        Ok(result)
    }

    /// Ozon 商品列表使用响应给出的不透明 last_id 游标，不能通过页大小推造下一游标。
    fn product_pages(&self) -> Result<Vec<Value>, String> {
        let mut cursor = String::new();
        let mut result = Vec::new();
        loop {
            let value = self.post("/v3/product/list", &json!({"filter":{"visibility":"ALL"},"last_id":cursor,"limit":1000}))?;
            let items = value.pointer("/result/items").and_then(Value::as_array).cloned().unwrap_or_default();
            if items.is_empty() { break; }
            result.extend(items);
            let next = value.pointer("/result/last_id").and_then(Value::as_str).unwrap_or_default().to_owned();
            if next.is_empty() || next == cursor { break; }
            cursor = next;
            if result.len() > 1_000_000 { return Err("Ozon 商品分页数量超过上限".into()); }
        }
        Ok(result)
    }
}

/// 只从 Ozon 错误 JSON 中提取受限 code/message，并确保店铺凭据不会进入 IPC 错误。
fn upstream_error(response: reqwest::blocking::Response, client_id: &str, api_key: &str) -> String {
    let status = response.status().as_u16();
    let body = response.text().unwrap_or_default();
    let parsed = serde_json::from_str::<Value>(&body).unwrap_or(Value::Null);
    let code = parsed.get("code").or_else(|| parsed.get("error_code")).or_else(|| parsed.get("error"))
        .and_then(|value| value.as_str().map(str::to_owned).or_else(|| value.as_i64().map(|number| number.to_string())))
        .map(|value| safe_error_code(&value)).filter(|value| !value.is_empty());
    let message = parsed.get("message").or_else(|| parsed.get("error_description")).or_else(|| parsed.get("error").and_then(|error| error.get("message")))
        .and_then(Value::as_str).map(|value| safe_error_message(value, client_id, api_key));
    let mut details = format!("Ozon API HTTP {status}");
    if let Some(code) = code { details.push_str(&format!(" · code {code}")); }
    if let Some(message) = message.filter(|value| !value.is_empty()) { details.push_str(&format!(" · {message}")); }
    details
}

/// 错误码只允许常见标识字符，避免把响应中的原始凭据或长文本透传。
fn safe_error_code(value: &str) -> String {
    value.chars().filter(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | '.')).take(64).collect()
}

/// 限制错误文案长度并移除本次请求凭据；上游可能会把请求头回显在错误正文中。
fn safe_error_message(value: &str, client_id: &str, api_key: &str) -> String {
    let mut safe = value.chars().filter(|character| !character.is_control()).take(320).collect::<String>();
    // 先遮蔽标准授权头及 Bearer 值，再处理配置中的凭证原文。
    for header in ["Authorization:", "Api-Key:", "Client-Id:"] {
        while let Some(start) = find_ascii_case_insensitive(&safe, header) {
            let value_start = start + header.len();
            let next_header = ["Authorization:", "Api-Key:", "Client-Id:"]
                .iter().filter_map(|next| find_ascii_case_insensitive(&safe[value_start..], next).map(|index| value_start + index)).min();
            let value_end = next_header.unwrap_or(safe.len());
            safe.replace_range(start..value_end, "[已隐藏] ");
        }
    }
    while let Some(start) = find_ascii_case_insensitive(&safe, "Bearer ") {
        let token_start = start + "Bearer ".len();
        let token_end = safe[token_start..].find(char::is_whitespace).map(|index| token_start + index).unwrap_or(safe.len());
        safe.replace_range(token_start..token_end, "[已隐藏]");
    }
    for secret in [client_id, api_key].into_iter().filter(|secret| !secret.is_empty()) {
        safe = safe.replace(secret, "[已隐藏]");
        safe = safe.replace(&secret.to_ascii_lowercase(), "[已隐藏]");
    }
    safe
}

/// 按 ASCII 大小写不敏感查找协议头标记；返回值仍是 UTF-8 字符边界。
fn find_ascii_case_insensitive(value: &str, needle: &str) -> Option<usize> {
    value.as_bytes().windows(needle.len()).position(|window| window.eq_ignore_ascii_case(needle.as_bytes()))
}

pub fn sync(db: &Database, config: &AppConfig, media_root: &Path, base_url: Option<&str>) -> Result<Value, String> {
    let client = if let Some(base) = base_url { OzonClient::new(base, config.ozon_client_id.as_deref().unwrap_or_default(), config.ozon_api_key.as_deref().unwrap_or_default())? } else { OzonClient::from_config(config)? };
    let store_id = "ozon";
    db.with_connection(|c| {
        c.execute("INSERT INTO organizations(id,name) VALUES('local','本地组织') ON CONFLICT(id) DO NOTHING", [])?;
        c.execute("INSERT INTO channel_accounts(id,organization_id,name,platform,status) VALUES(?1,'local',?2,'ozon','active') ON CONFLICT(organization_id,id) DO UPDATE SET name=excluded.name", params![store_id, config.ozon_store_name.as_deref().unwrap_or("Ozon")])?;
        c.execute("INSERT INTO sync_state(organization_id,source,status,started_at) VALUES('local','ozon','running',?1) ON CONFLICT(organization_id,source) DO UPDATE SET status='running',started_at=excluded.started_at,error_code=NULL,updated_at=CURRENT_TIMESTAMP", [Utc::now().to_rfc3339()])?;
        Ok(())
    }).map_err(|_| "无法准备本地同步状态".to_owned())?;
    let outcome = sync_inner(db, &client, media_root, store_id);
    let now = Utc::now().to_rfc3339();
    let (status, error) = if outcome.is_ok() { ("succeeded", None) } else { ("failed", Some("sync_failed")) };
    let _ = db.with_connection(|c| {
        c.execute("UPDATE sync_state SET status=?1,finished_at=?2,last_success_at=CASE WHEN ?1='succeeded' THEN ?2 ELSE last_success_at END,error_code=?3,updated_at=CURRENT_TIMESTAMP WHERE organization_id='local' AND source='ozon'", params![status,now,error])?;
        c.execute("INSERT INTO sync_events(id,organization_id,source,event_type,occurred_at,details_json) VALUES(?1,'local','ozon',?2,?3,?4)", params![format!("sync-{now}"),status,now,json!({"ok":outcome.is_ok()}).to_string()])?;
        Ok(())
    });
    outcome
}

fn sync_inner(db: &Database, client: &OzonClient, media_root: &Path, store: &str) -> Result<Value, String> {
    let orders = client.pages("/v3/posting/fbs/list", |offset| json!({"filter":{"since":"2020-01-01T00:00:00Z","to":Utc::now().to_rfc3339(),"status":""},"limit":1000,"offset":offset}))?;
    let mut order_count = 0;
    for item in orders {
        let posting = item["posting_number"].as_str().ok_or("Ozon 订单缺少单号")?;
        let status = item["status"].as_str().unwrap_or("unknown");
        let normalized = normalize_order_status(status);
        db.with_connection(|c| {
            let previous = c.query_row("SELECT raw_status,normalized_status FROM channel_order_postings WHERE organization_id='local' AND channel_account_id=?1 AND posting_number=?2", params![store,posting], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()?;
            let observed = Utc::now().to_rfc3339();
            if let Some((old_raw, old_normalized)) = previous.as_ref() {
                if old_raw != status || old_normalized != normalized {
                    let event_id = format!("status-{}-{}", digest_short(posting), digest_short(&observed));
                    c.execute("INSERT INTO channel_order_status_events(id,organization_id,channel_account_id,posting_id,from_raw_status,to_raw_status,from_normalized_status,to_normalized_status,transition_kind,source,observed_at) VALUES(?1,'local',?2,?3,?4,?5,?6,?7,'sync','manual_sync',?8)", params![event_id,store,posting,old_raw,status,old_normalized,normalized,observed])?;
                }
            }
            c.execute("INSERT INTO channel_order_postings(id,organization_id,channel_account_id,posting_number,order_number,raw_status,normalized_status,products_amount_minor,currency_code,observed_at,financial_data_json) VALUES(?1,'local',?2,?3,?4,?5,?6,?7,?8,?9,?10) ON CONFLICT(organization_id,channel_account_id,posting_number) DO UPDATE SET raw_status=excluded.raw_status,normalized_status=excluded.normalized_status,order_number=excluded.order_number,products_amount_minor=excluded.products_amount_minor,currency_code=excluded.currency_code,observed_at=excluded.observed_at,updated_at=CURRENT_TIMESTAMP,financial_data_json=excluded.financial_data_json", params![posting,store,posting,item["order_number"].as_str(),status,normalized,item["products_amount_minor"].as_i64(),item["currency_code"].as_str(),Utc::now().to_rfc3339(),item.get("financial_data").cloned().unwrap_or(json!({})).to_string()])?;
            if let Some(products) = item["products"].as_array() {
                for (line_number, product) in products.iter().enumerate() {
                    let quantity = product["quantity"].as_i64().unwrap_or(0);
                    if quantity < 1 { continue; }
                    let line_id = format!("{posting}-{}", line_number + 1);
                    c.execute("INSERT INTO channel_order_items(id,organization_id,channel_account_id,posting_id,line_number,quantity,unit_price_minor,currency_code,product_snapshot_json) VALUES(?1,'local',?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(organization_id,posting_id,line_number) DO UPDATE SET quantity=excluded.quantity,unit_price_minor=excluded.unit_price_minor,currency_code=excluded.currency_code,product_snapshot_json=excluded.product_snapshot_json", params![line_id,store,posting,line_number as i64 + 1,quantity,product["price"].as_str().and_then(decimal_to_minor),item["currency_code"].as_str(),product.to_string()])?;
                }
            }
            Ok(())
        }).map_err(|_| "无法保存 Ozon 订单".to_owned())?;
        order_count += 1;
    }
    let products = client.product_pages()?;
    let mut product_count = 0;
    for item in products {
        let id = item["product_id"].as_i64().map(|n| n.to_string()).or_else(|| item["product_id"].as_str().map(str::to_owned)).ok_or("Ozon 商品缺少 ID")?;
        let offer = item["offer_id"].as_str();
        let name = item["name"].as_str().unwrap_or("未命名商品");
        let stock = item["stocks"]["present"].as_i64().unwrap_or(0).max(0);
        let ready = item["visibility"].as_str() == Some("VISIBLE") || item["status"].as_str() == Some("ready_to_sell");
        let status = classify_product_status(ready, stock, item["visibility"].as_str());
        let image_url = item["primary_image"].as_str().or_else(|| item["images"].as_array().and_then(|a| a.first()).and_then(Value::as_str));
        let cached = if let Some(url) = image_url { download_image(url, media_root, &id).ok().map(|p| p.to_string_lossy().into_owned()) } else { None };
        db.with_connection(|c| { c.execute("INSERT INTO online_products(organization_id,store_id,product_id,offer_id,name,status,stock,ready_to_sell,main_image_url,image_path,price_minor,currency,raw_json,observed_at) VALUES('local',?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13) ON CONFLICT(organization_id,store_id,product_id) DO UPDATE SET offer_id=excluded.offer_id,name=excluded.name,status=excluded.status,stock=excluded.stock,ready_to_sell=excluded.ready_to_sell,main_image_url=excluded.main_image_url,image_path=coalesce(excluded.image_path,online_products.image_path),price_minor=excluded.price_minor,currency=excluded.currency,raw_json=excluded.raw_json,observed_at=excluded.observed_at", params![store,id,offer,name,status,stock,ready as i64,image_url,cached,item["price"].as_str().and_then(decimal_to_minor),item["currency_code"].as_str(),item.to_string(),Utc::now().to_rfc3339()])?; Ok(()) }).map_err(|_| "无法保存 Ozon 商品".to_owned())?;
        product_count += 1;
    }
    Ok(json!({"orders":order_count,"products":product_count}))
}

fn normalize_order_status(status: &str) -> &'static str { match status { "delivered" => "delivered", "cancelled"|"canceled" => "cancelled", "awaiting_packaging"|"awaiting_deliver"|"acceptance_in_progress" => "active", _ => "unknown" } }
fn digest_short(value: &str) -> String { Sha256::digest(value.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect() }

fn classify_product_status(ready: bool, _stock: i64, visibility: Option<&str>) -> &'static str {
    if ready { "on_sale" } else if matches!(visibility, Some("INVISIBLE"|"ARCHIVED")) { "off_sale" } else { "pending" }
}

/// 将 API 十进制价格文本精确转换为两位小数的最小货币单位，不经过浮点数。
fn decimal_to_minor(value: &str) -> Option<i64> {
    let mut parts = value.split('.');
    let whole = parts.next()?.parse::<i64>().ok()?;
    let fraction = parts.next().unwrap_or("");
    if parts.next().is_some() || !fraction.bytes().all(|b| b.is_ascii_digit()) || fraction.len() > 2 { return None; }
    let fraction = if fraction.is_empty() { 0 } else if fraction.len() == 1 { fraction.parse::<i64>().ok()? * 10 } else { fraction.parse::<i64>().ok()? };
    whole.checked_mul(100)?.checked_add(fraction)
}

fn resolve_image_host(host: &str, port: u16) -> Result<Vec<std::net::SocketAddr>, String> {
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return Ok(vec![std::net::SocketAddr::new(ip, port)]);
    }
    use std::net::ToSocketAddrs;
    (host, port).to_socket_addrs().map(|addresses| addresses.collect()).map_err(|_| "商品图片主机无法解析".into())
}

fn is_public_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(ip) => {
            let octets = ip.octets();
            !ip.is_private() && !ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified() && !ip.is_multicast()
                && !ip.is_broadcast() && octets[0] != 0 && octets[0] != 255
                && !(octets[0] == 100 && (64..=127).contains(&octets[1]))
        }
        std::net::IpAddr::V6(ip) => {
            ip.to_ipv4_mapped().is_none() && !ip.is_loopback() && !ip.is_unspecified() && !ip.is_multicast()
                && !ip.is_unique_local() && !ip.is_unicast_link_local()
        }
    }
}

pub fn download_image(source: &str, media_root: &Path, product_id: &str) -> Result<PathBuf, String> {
    download_image_inner(source, media_root, product_id, false)
}

fn download_image_inner(source: &str, media_root: &Path, product_id: &str, allow_private_test_host: bool) -> Result<PathBuf, String> {
    let url = Url::parse(source).map_err(|_| "商品图片地址无效")?;
    if !matches!(url.scheme(), "http"|"https") || url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() || product_id.is_empty() || !product_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') { return Err("商品图片地址或标识无效".into()); }
    let host = url.host_str().ok_or("商品图片地址无效")?;
    let port = url.port_or_known_default().ok_or("商品图片端口无效")?;
    let addresses = resolve_image_host(host, port)?;
    if !allow_private_test_host && addresses.iter().any(|address| !is_public_ip(address.ip())) { return Err("商品图片地址指向受限网络".into()); }
    if addresses.is_empty() { return Err("商品图片主机无法解析".into()); }
    let mut builder = Client::builder().timeout(Duration::from_secs(10)).redirect(reqwest::redirect::Policy::none()).no_proxy();
    if !host.parse::<std::net::IpAddr>().is_ok() { builder = builder.resolve_to_addrs(host, &addresses); }
    let client = builder.build().map_err(|_| "无法初始化图片下载客户端")?;
    let response = client.get(url).send().map_err(|_| "商品图片下载失败")?;
    if !response.status().is_success() { return Err("商品图片下载失败".into()); }
    let mime = response.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("");
    let ext = if mime.starts_with("image/png") { "png" } else if mime.starts_with("image/webp") { "webp" } else if mime.starts_with("image/jpeg") { "jpg" } else { return Err("商品图片格式无效".into()); };
    let bytes = response.bytes().map_err(|_| "商品图片下载失败")?;
    if bytes.len() > 12 * 1024 * 1024 { return Err("商品图片超过大小限制".into()); }
    let digest = Sha256::digest(product_id.as_bytes()).iter().map(|b|format!("{b:02x}")).collect::<String>();
    fs::create_dir_all(media_root).map_err(|_| "商品图片目录不可用")?;
    let root = media_root.canonicalize().map_err(|_| "商品图片目录不可用")?;
    let target = root.join(format!("{digest}.{ext}"));
    if !target.starts_with(&root) { return Err("商品图片路径无效".into()); }
    fs::write(&target, bytes).map_err(|_| "商品图片保存失败")?;
    Ok(target)
}

#[cfg(test)]
fn download_image_test_local_host(source: &str, media_root: &Path, product_id: &str) -> Result<PathBuf, String> {
    download_image_inner(source, media_root, product_id, true)
}

#[cfg(test)] mod tests { use super::*;
    use std::{io::{Read, Write}, net::TcpListener, sync::{Arc, atomic::{AtomicBool, Ordering}}};
    #[test] fn order_status_and_product_zero_stock_classification_are_stable() { assert_eq!(normalize_order_status("delivered"),"delivered"); assert_eq!(normalize_order_status("awaiting_packaging"),"active"); assert_eq!(classify_product_status(true,0,Some("VISIBLE")),"on_sale"); assert_eq!(decimal_to_minor("12.34"),Some(1234)); }
    #[test] fn image_path_rejects_unsafe_product_ids_and_non_http_urls() { let root=std::env::temp_dir().join("sellyond-image-test"); assert!(download_image("file:///etc/passwd",&root,"safe").is_err()); assert!(download_image("http://127.0.0.1/",&root,"safe").is_err()); assert!(download_image("http://localhost/",&root,"safe").is_err()); for blocked in ["10.0.0.1","127.0.0.1","127.0.0.1","169.254.169.254","100.64.0.1","0.0.0.0","224.0.0.1","::1","::","ff02::1","fc00::1","fe80::1","::ffff:8.8.8.8"] { assert!(!is_public_ip(blocked.parse().unwrap()),"{blocked}"); } assert!(is_public_ip("8.8.8.8".parse().unwrap())); }

    #[test]
    fn image_redirect_to_loopback_is_not_followed() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 1024];
            let _ = stream.read(&mut request);
            write!(stream, "HTTP/1.1 302 Found\r\nLocation: http://{address}/metadata\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
            drop(stream);
            listener.set_nonblocking(true).unwrap();
            std::thread::sleep(Duration::from_millis(100));
            assert!(listener.accept().is_err(), "image client followed the redirect");
        });
        let path = std::env::temp_dir().join("sellyond-redirect-test");
        assert!(download_image_test_local_host(&format!("http://{address}/redirect"), &path, "safe").is_err());
        server.join().unwrap();
    }

    #[test]
    fn product_pages_stop_on_empty_or_unchanged_response_cursor() {
        for unchanged in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let expected_requests = if unchanged { 2 } else { 1 };
            let server = std::thread::spawn(move || {
                for _ in 0..expected_requests {
                    let (mut stream, _) = listener.accept().unwrap();
                    let mut request = [0_u8; 2048];
                    let _ = stream.read(&mut request);
                    let body = if unchanged { r#"{"result":{"items":[{"id":1}],"last_id":"same"}}"# } else { r#"{"result":{"items":[{"id":1}],"last_id":""}}"# };
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                }
            });
            let client = OzonClient::new(&format!("http://{address}"), "client", "key").unwrap();
            let items = client.product_pages().unwrap();
            assert_eq!(items.len(), expected_requests);
            server.join().unwrap();
        }
    }

    #[test]
    fn upstream_failures_keep_sanitized_status_code_and_message() {
        for (status, expected_requests) in [("401 Unauthorized", 1), ("403 Forbidden", 1), ("500 Internal Server Error", 4)] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let status = status.to_owned();
            let response_status = status.clone();
            let server = std::thread::spawn(move || {
                for _ in 0..expected_requests {
                    let (mut stream, _) = listener.accept().unwrap();
                    stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                    let mut request = [0_u8; 2048];
                    let _ = stream.read(&mut request);
                    let body = r#"{"code":"AUTH_DENIED","message":"key local-secret for client local-client"}"#;
                    write!(stream, "HTTP/1.1 {response_status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                }
            });
            let client = OzonClient::new(&format!("http://{address}"), "local-client", "local-secret").unwrap();
            let error = client.post("/v3/product/list", &json!({})).unwrap_err();
            assert!(error.contains(&status[..3]), "{error}");
            assert!(error.contains("AUTH_DENIED"), "{error}");
            assert!(error.contains("key [已隐藏] for client [已隐藏]"), "{error}");
            assert!(!error.contains("local-secret"));
            assert!(!error.contains("local-client"));
            server.join().unwrap();
        }
    }

    #[test]
    fn request_timeout_is_reported_without_transport_details() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
            let mut request = [0_u8; 1024];
            let _ = stream.read(&mut request);
            std::thread::sleep(Duration::from_millis(100));
        });
        let client = OzonClient::new_with_timeout(&format!("http://{address}"), "client", "secret", Duration::from_millis(20)).unwrap();
        assert_eq!(client.post("/v3/product/list", &json!({})).unwrap_err(), "Ozon API 请求超时（20 秒）");
        server.join().unwrap();
    }

    #[test]
    fn error_message_redacts_case_insensitive_authorization_headers_and_configured_credentials() {
        let message = "Authorization: Bearer secret Api-Key secret Client-Id secret bearer secret CLIENT-42 api-secret";
        let safe = safe_error_message(message, "client-42", "api-secret");
        assert!(!safe.to_ascii_lowercase().contains("secret"), "{safe}");
        assert!(!safe.to_ascii_lowercase().contains("client-42"), "{safe}");
        assert!(!safe.to_ascii_lowercase().contains("api-secret"), "{safe}");
    }

    #[test]
    fn testing_environment_never_falls_back_to_the_production_origin() {
        let config = AppConfig { ozon_environment: Some("testing".into()), ozon_client_id: Some("client".into()), ozon_api_key: Some("key".into()), ..AppConfig::default() };
        assert!(OzonClient::from_config(&config).err().unwrap().contains("测试环境同步已禁用"));
    }

    #[test]
    fn local_mock_sync_is_idempotent_caches_failure_safely_and_never_returns_credentials() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let secrets_seen = Arc::new(AtomicBool::new(false));
        let seen = secrets_seen.clone();
        let cursor_seen = Arc::new(AtomicBool::new(false));
        let seen_cursor = cursor_seen.clone();
        let server = std::thread::spawn(move || {
            for _ in 0..10 {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut request = Vec::new();
                let mut chunk = [0_u8; 1024];
                loop {
                    let size = stream.read(&mut chunk).unwrap_or(0);
                    if size == 0 { break; }
                    request.extend_from_slice(&chunk[..size]);
                    if let Some(header_end) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&request[..header_end]).to_lowercase();
                        let length = head.lines().find_map(|line| line.strip_prefix("content-length:").and_then(|v|v.trim().parse::<usize>().ok())).unwrap_or(0);
                        if request.len() >= header_end + 4 + length { break; }
                    }
                    if request.len() > 4096 { break; }
                }
                let headers = String::from_utf8_lossy(&request).to_lowercase();
                if headers.contains("client-id: local-client") && headers.contains("api-key: local-secret") { seen.store(true, Ordering::Relaxed); }
                let path = headers.lines().next().unwrap_or("").to_owned();
                let (status, body) = if path.contains("/v3/posting/fbs/list") {
                    let page_offset = headers.contains("\"offset\":1000");
                    let postings = if page_offset { Vec::new() } else { (0..1000).map(|n| json!({"posting_number":format!("P-{n}"),"status":"awaiting_packaging","products_amount_minor":1234,"currency_code":"RUB"})).collect::<Vec<_>>() };
                    ("200 OK", json!({"result":{"postings":postings}}).to_string())
                } else if path.contains("/v3/product/list") {
                    let items = if headers.contains("\"last_id\":\"cursor-a\"") {
                        seen_cursor.store(true, Ordering::Relaxed);
                        vec![json!({"product_id":19,"offer_id":"SYN-19","name":"Third","visibility":"VISIBLE","status":"ready_to_sell","stocks":{"present":1},"price":"12.34","currency_code":"RUB"})]
                    } else if headers.contains("\"last_id\":\"cursor-b\"") {
                        Vec::new()
                    } else {
                        vec![json!({"product_id":17,"offer_id":"SYN-17","name":"Synthetic","visibility":"VISIBLE","status":"ready_to_sell","stocks":{"present":0},"primary_image":format!("http://{address}/bad-image"),"price":"12.34","currency_code":"RUB"}), json!({"product_id":18,"offer_id":"SYN-18","name":"Second","visibility":"VISIBLE","status":"ready_to_sell","stocks":{"present":1},"price":"12.34","currency_code":"RUB"})]
                    };
                    let last_id = if headers.contains("\"last_id\":\"cursor-a\"") { "cursor-b" } else if headers.contains("\"last_id\":\"cursor-b\"") { "" } else { "cursor-a" };
                    ("200 OK", json!({"result":{"items":items,"last_id":last_id}}).to_string())
                } else {
                    ("503 Service Unavailable", String::new())
                };
                write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let directory = tempfile::tempdir().unwrap();
        let db = Database::open(directory.path().join("synthetic.sqlite3")).unwrap();
        let config = AppConfig { ozon_client_id: Some("local-client".into()), ozon_api_key: Some("local-secret".into()), ..AppConfig::default() };
        let root = format!("http://{address}");
        for _ in 0..2 { let value = sync(&db, &config, &directory.path().join("media"), Some(&root)).unwrap(); let output = value.to_string(); assert!(!output.contains("local-secret")); }
        server.join().unwrap();
        assert!(secrets_seen.load(Ordering::Relaxed));
        assert!(cursor_seen.load(Ordering::Relaxed));
        let (count, status, stock, image): (i64, String, i64, Option<String>) = db.with_connection(|c| c.query_row(
            "SELECT (SELECT count(*) FROM online_products WHERE organization_id='local'),status,stock,image_path FROM online_products WHERE organization_id='local' AND product_id='17'",
            [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))).unwrap();
        assert_eq!((count,status,stock,image), (3,"on_sale".into(),0,None));
        let order_count: i64 = db.with_connection(|c| c.query_row("SELECT count(*) FROM channel_order_postings WHERE organization_id='local'", [], |r| r.get(0))).unwrap();
        assert_eq!(order_count, 1000);
        let failures: i64 = db.with_connection(|c| c.query_row("SELECT count(*) FROM sync_events WHERE organization_id='local' AND source='ozon' AND event_type='succeeded'", [], |r| r.get(0))).unwrap();
        assert_eq!(failures, 2);
    }
}
