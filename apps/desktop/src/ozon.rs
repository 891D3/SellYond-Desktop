//! Ozon 同步适配；凭证只用于请求头，不进入事件、错误或 IPC 返回值。
use crate::{config::AppConfig, db::Database};
use chrono::{DateTime, SecondsFormat, Utc};
use reqwest::{blocking::{Client, Response}, header, StatusCode, Url};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, io::Read, path::{Path, PathBuf}, sync::atomic::{AtomicBool, Ordering}, time::{Duration, Instant}};

const API_ROOT: &str = "https://api-seller.ozon.ru";
const MAX_SYNC_DURATION: Duration = Duration::from_secs(30 * 60);
const MAX_SYNC_ERROR_CHARS: usize = 1024;
/// 避免单个上游响应无限占用内存；越界时只记录边界元数据并终止该次读取。
const MAX_RESPONSE_BODY_BYTES: usize = 16 * 1024 * 1024;
/// 只对可重试的响应体传输错误追加一次重试，和 HTTP 退避次数分开计数。
const MAX_BODY_READ_ATTEMPTS: usize = 2;
/// 商品详情接口文档上限为 1000；更小批次限制单次 JSON 体积与失败重试影响面。
const PRODUCT_INFO_BATCH_SIZE: usize = 100;
const MAX_ORDER_PAGES: usize = 20_000;
/// 进程级单飞标记，避免调度器与手动同步并发写入并互相覆盖 sync_state。
static SYNC_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

struct SyncGuard<'a>(&'a AtomicBool);
impl<'a> SyncGuard<'a> {
    fn acquire(flag: &'a AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).ok().map(|_| Self(flag))
    }
}
impl Drop for SyncGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

pub struct OzonClient { client: Client, root: Url, client_id: String, api_key: String, deadline: Instant }

/// 只保存响应头 allowlist 的长度/编码摘要和端到端耗时，不保存任意响应头或正文。
struct ResponseBodyMetadata { content_length: Option<u64>, content_encoding: String, elapsed_ms: u128 }

/// 读取失败的 reqwest/io 分类及已经消费的字节数；不保留底层错误正文或凭证。
struct ResponseBodyReadError { category: &'static str, source_chain: &'static str, bytes_read: usize, reqwest_timeout: bool, reqwest_body: bool, reqwest_decode: bool, reqwest_connect: bool, reqwest_request: bool, io_kind: &'static str, retryable: bool }

/// 只读取有界响应体；失败信息保留传输类别与已消费字节，不保留正文或完整请求头。
fn read_response_body(mut response: Response, started: Instant) -> Result<(Vec<u8>, ResponseBodyMetadata), (ResponseBodyReadError, ResponseBodyMetadata)> {
    let content_length = response.content_length();
    let content_encoding = response.headers().get(header::CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .map(|value| match value.to_ascii_lowercase().as_str() { "identity" => "identity", "gzip" => "gzip", "br" => "br", "deflate" => "deflate", _ => "other" }.to_owned())
        .unwrap_or_else(|| "absent".into());
    let metadata = |elapsed_ms| ResponseBodyMetadata { content_length, content_encoding: content_encoding.clone(), elapsed_ms };
    if content_length.is_some_and(|length| length > MAX_RESPONSE_BODY_BYTES as u64) {
        return Err((ResponseBodyReadError { category: "content_length_limit", source_chain: "pre_read_limit", bytes_read: 0, reqwest_timeout: false, reqwest_body: false, reqwest_decode: false, reqwest_connect: false, reqwest_request: false, io_kind: "none", retryable: false }, metadata(started.elapsed().as_millis())));
    }
    let mut body = Vec::with_capacity(content_length.unwrap_or_default().min(MAX_RESPONSE_BODY_BYTES as u64) as usize);
    let mut chunk = [0_u8; 16 * 1024];
    loop {
        match response.read(&mut chunk) {
            Ok(0) => return Ok((body, metadata(started.elapsed().as_millis()))),
            Ok(count) if body.len().saturating_add(count) <= MAX_RESPONSE_BODY_BYTES => body.extend_from_slice(&chunk[..count]),
            Ok(_) => return Err((ResponseBodyReadError { category: "streamed_body_limit", source_chain: "reader_limit", bytes_read: body.len(), reqwest_timeout: false, reqwest_body: false, reqwest_decode: false, reqwest_connect: false, reqwest_request: false, io_kind: "none", retryable: false }, metadata(started.elapsed().as_millis()))),
            Err(error) => {
                let reqwest_error = error.get_ref().and_then(|source| source.downcast_ref::<reqwest::Error>());
                let timeout = reqwest_error.is_some_and(reqwest::Error::is_timeout);
                let is_body = reqwest_error.is_some_and(reqwest::Error::is_body);
                let is_decode = reqwest_error.is_some_and(reqwest::Error::is_decode);
                let is_connect = reqwest_error.is_some_and(reqwest::Error::is_connect);
                let is_request = reqwest_error.is_some_and(reqwest::Error::is_request);
                let source_chain = if reqwest_error.is_some() { "std_io>reqwest_error" } else if error.get_ref().is_some() { "std_io>inner_error" } else { "std_io" };
                let category = if timeout { "timeout" } else if is_decode { "decode" } else if is_body { "body_transport" } else { "io_transport" };
                let retryable = timeout || is_body || is_decode || error.kind() == std::io::ErrorKind::UnexpectedEof;
                let io_kind = match error.kind() { std::io::ErrorKind::UnexpectedEof => "unexpected_eof", std::io::ErrorKind::TimedOut => "timed_out", std::io::ErrorKind::ConnectionReset => "connection_reset", std::io::ErrorKind::ConnectionAborted => "connection_aborted", std::io::ErrorKind::BrokenPipe => "broken_pipe", _ => "other" };
                return Err((ResponseBodyReadError { category, source_chain, bytes_read: body.len(), reqwest_timeout: timeout, reqwest_body: is_body, reqwest_decode: is_decode, reqwest_connect: is_connect, reqwest_request: is_request, io_kind, retryable }, metadata(started.elapsed().as_millis())));
            }
        }
    }
}

fn response_body_error(path: &str, status: u16, error: &ResponseBodyReadError, metadata: &ResponseBodyMetadata) -> String {
    format!("stage=response_body_read method=POST path={path} HTTP {status} category={} source_chain={} reqwest_timeout={} reqwest_body={} reqwest_decode={} reqwest_connect={} reqwest_request={} io_kind={} content_length={} content_encoding={} bytes_read={} elapsed_ms={}",
        error.category, error.source_chain, error.reqwest_timeout, error.reqwest_body, error.reqwest_decode, error.reqwest_connect, error.reqwest_request, error.io_kind,
        metadata.content_length.map_or_else(|| "unknown".into(), |value| value.to_string()), metadata.content_encoding, error.bytes_read, metadata.elapsed_ms)
}

impl OzonClient {
    pub fn from_config(config: &AppConfig) -> Result<Self, String> {
        if config.ozon_environment.as_deref().is_some_and(|environment| environment != "production") {
            return Err("当前仅配置了 Ozon 正式 API；测试环境同步已禁用，避免请求误发到正式环境".into());
        }
        #[cfg(feature = "runtime-e2e")]
        if let Some(test_endpoint) = std::env::var_os("SELLYOND_RUNTIME_E2E_OZON_URL") {
            if let Some(test_endpoint) = test_endpoint.to_str() {
                return Self::new(test_endpoint, config.ozon_client_id.as_deref().unwrap_or_default(), config.ozon_api_key.as_deref().unwrap_or_default());
            }
            return Err("runtime-e2e endpoint is not valid UTF-8".into());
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
        Ok(Self { client, root, client_id: client_id.into(), api_key: api_key.into(), deadline: Instant::now() + MAX_SYNC_DURATION })
    }
    fn check_sync_deadline(&self, phase: &str) -> Result<(), String> {
        if Instant::now() >= self.deadline { Err(format!("phase={phase} · 同步总时限超过 30 分钟")) } else { Ok(()) }
    }
    fn post(&self, path: &str, body: &Value) -> Result<Value, String> {
        self.post_with_status(path, body).map(|(value, _)| value)
    }
    fn post_with_status(&self, path: &str, body: &Value) -> Result<(Value, u16), String> {
        let endpoint = path.trim_start_matches('/');
        let url = self.root.join(endpoint).map_err(|_| "Ozon API 地址无效")?;
        let mut body_read_failures = 0_usize;
        for attempt in 0..4 {
            self.check_sync_deadline(path)?;
            let request_started = Instant::now();
            let result = self.client.post(url.clone()).header("Client-Id", &self.client_id).header("Api-Key", &self.api_key).header(header::CONTENT_TYPE, "application/json").json(body).send();
            match result {
                Ok(response) if response.status() == StatusCode::TOO_MANY_REQUESTS || response.status().is_server_error() => {
                    let status = response.status();
                    let retry_after = response.headers().get(header::RETRY_AFTER).and_then(|value| value.to_str().ok()).map(str::to_owned);
                    let diagnostic = upstream_error("POST", path, response, &self.client_id, &self.api_key);
                    if attempt == 3 { return Err(diagnostic); }
                    std::thread::sleep(retry_delay(status, attempt, retry_after.as_deref()));
                }
                Ok(response) if !response.status().is_success() => return Err(upstream_error("POST", path, response, &self.client_id, &self.api_key)),
                Ok(response) => {
                    let status = response.status().as_u16();
                    let (body, metadata) = match read_response_body(response, request_started) {
                        Ok((body, metadata)) => (body, metadata),
                        Err((error, metadata)) => {
                            let diagnostic = response_body_error(path, status, &error, &metadata);
                            if error.retryable && body_read_failures + 1 < MAX_BODY_READ_ATTEMPTS {
                                body_read_failures += 1;
                                self.check_sync_deadline(path)?;
                                std::thread::sleep(Duration::from_millis(250));
                                continue;
                            }
                            return Err(diagnostic);
                        }
                    };
                    let bytes_read = body.len();
                    let body = String::from_utf8(body).map_err(|_| format!("stage=response_json_decode method=POST path={path} HTTP {status} category=invalid_utf8 content_length={} content_encoding={} bytes_read={} elapsed_ms={}", metadata.content_length.map_or_else(|| "unknown".into(), |value| value.to_string()), metadata.content_encoding, bytes_read, metadata.elapsed_ms))?;
                    return serde_json::from_str::<Value>(&body).map(|value| (value, status)).map_err(|error| {
                        let category = match error.classify() {
                            serde_json::error::Category::Io => "io",
                            serde_json::error::Category::Syntax => "syntax",
                            serde_json::error::Category::Data => "data",
                            serde_json::error::Category::Eof => "eof",
                        };
                        format!("stage=response_json_decode method=POST path={path} HTTP {status} category={category} line={} column={} content_length={} content_encoding={} bytes_read={} elapsed_ms={}", error.line(), error.column(), metadata.content_length.map_or_else(|| "unknown".into(), |value| value.to_string()), metadata.content_encoding, body.len(), metadata.elapsed_ms)
                    });
                }
                Err(error) if attempt < 3 => {
                    if error.is_timeout() { return Err("Ozon API 请求超时（20 秒）".into()); }
                    std::thread::sleep(Duration::from_millis(250 * (1_u64 << attempt)));
                }
                Err(error) => return Err(if error.is_timeout() { "Ozon API 请求超时（20 秒）".into() } else if error.is_connect() { "Ozon API 连接失败，请检查网络或 TLS 证书".into() } else { "Ozon API 网络请求失败".into() }),
            }
        }
        Err("Ozon API 暂时不可用".into())
    }
    /// Ozon v4 posting 列表使用 cursor/has_next，不接受 v3 的 offset/result envelope。
    fn posting_pages(&self, since: &str, to: &str) -> Result<Vec<Value>, String> {
        let mut cursor = String::new();
        let mut result = Vec::new();
        let mut seen_cursors = std::collections::HashSet::new();
        let mut page = 0_usize;
        loop {
            self.check_sync_deadline("orders_list")?;
            page += 1;
            if page > MAX_ORDER_PAGES { return Err("phase=orders_list 分页数量超过上限".into()); }
            let body = json!({
                "filter": { "since": since, "to": to },
                "sort_dir": "ASC", "cursor": cursor, "limit": 100,
                "with": { "analytics_data": true, "financial_data": true, "barcodes": true, "legal_info": false }
            });
            let value = self.post("/v4/posting/fbs/list", &body).map_err(|error| format!("phase=orders_list page={page} {error}"))?;
            let postings = value.get("postings").and_then(Value::as_array).ok_or_else(|| format!("phase=orders_list page={page} field=postings 响应格式无效"))?;
            let has_next = value.get("has_next").and_then(Value::as_bool).ok_or_else(|| format!("phase=orders_list page={page} field=has_next 响应格式无效"))?;
            result.extend(postings.iter().cloned());
            if !has_next { break; }
            let next = value.get("cursor").and_then(Value::as_str).filter(|value| !value.is_empty()).ok_or_else(|| format!("phase=orders_list page={page} field=cursor 游标无效"))?;
            if next == cursor || !seen_cursors.insert(next.to_owned()) { return Err(format!("phase=orders_list page={page} 分页游标重复或未前进")); }
            cursor = next.to_owned();
            if result.len() > 1_000_000 { return Err(format!("phase=orders_list page={page} 订单数量超过上限")); }
        }
        Ok(result)
    }

    /// Ozon v3 FBS detail 是补齐列表响应金额与商品行的只读查询。
    fn posting_detail(&self, posting_number: &str) -> Result<Value, String> {
        let value = self.post("/v3/posting/fbs/get", &json!({
            "posting_number": posting_number,
            "with": { "analytics_data": true, "financial_data": true, "barcodes": true, "legal_info": false }
        }))?;
        value.get("result").filter(|result| result.is_object()).cloned().or_else(|| value.as_object().map(|_| value.clone())).ok_or_else(|| "Ozon 订单详情响应格式无效".into())
    }
    /// 分别读取非归档与归档商品；Ozon 的 ALL visibility 明确定义为排除归档。
    fn product_pages(&self) -> Result<(Vec<(Value, &'static str)>, usize), String> {
        let mut result = Vec::new();
        let mut seen_ids = std::collections::HashSet::new();
        let mut page_count = 0;
        for visibility in ["ALL", "ARCHIVED"] {
            let mut cursor = String::new();
            let mut visibility_pages = 0_usize;
            let mut seen_cursors = std::collections::HashSet::new();
            loop {
                self.check_sync_deadline("products_list")?;
                visibility_pages += 1;
                if visibility_pages > MAX_ORDER_PAGES { return Err(format!("phase=products_list visibility={visibility} 分页数量超过上限")); }
                let value = self.post("/v3/product/list", &json!({"filter":{"visibility":visibility},"last_id":cursor,"limit":1000}))
                    .map_err(|error| format!("phase=products_list visibility={visibility} page={visibility_pages} {error}"))?;
                let items = value.pointer("/result/items").and_then(Value::as_array).ok_or_else(|| format!("phase=products_list visibility={visibility} page={visibility_pages} field=result.items 响应格式无效"))?;
                if items.is_empty() { break; }
                page_count += 1;
                for item in items {
                    let id = item.get("product_id").and_then(numeric_id).ok_or("Ozon 商品缺少 ID")?;
                    if seen_ids.insert(id) { result.push((item.clone(), visibility)); }
                }
                let next = value.pointer("/result/last_id").and_then(Value::as_str).unwrap_or_default();
                if next.is_empty() { break; }
                if next == cursor || !seen_cursors.insert(next.to_owned()) { return Err(format!("phase=products_list visibility={visibility} page={visibility_pages} 分页游标重复或未前进")); }
                cursor = next.to_owned();
                if page_count > MAX_ORDER_PAGES { return Err("phase=products_list 商品分页数量超过上限".into()); }
                if result.len() > 1_000_000 { return Err("phase=products_list 商品数量超过上限".into()); }
            }
        }
        Ok((result, page_count))
    }

    /// 按已核验的 v3 info/list 合同批量读取商品名称与图片。
    fn product_info(&self, product_ids: &[String]) -> Result<std::collections::HashMap<String, Value>, String> {
        let mut result = std::collections::HashMap::new();
        for (batch_index, batch) in product_ids.chunks(PRODUCT_INFO_BATCH_SIZE).enumerate() {
            self.check_sync_deadline("product_info")?;
            let (value, http_status) = self.post_with_status("/v3/product/info/list", &json!({"product_id":batch})).map_err(|error| format!("phase=product_info batch={} batch_size={} {error}", batch_index + 1, batch.len()))?;
            let items = value.get("items").and_then(Value::as_array).ok_or_else(|| {
                let envelope = response_envelope_diagnostic(&value, self.client_id.as_str(), self.api_key.as_str());
                format!("phase=product_info batch={} batch_size={} HTTP {http_status} field=items expected=array actual={} {envelope}", batch_index + 1, batch.len(), json_type(value.get("items")))
            })?;
            if items.len() > 1000 { return Err("Ozon 商品详情数量超过上限".into()); }
            for (index, item) in items.iter().enumerate() {
                let id_value = item.get("id").or_else(|| item.get("product_id"));
                let id = id_value.and_then(numeric_id).ok_or_else(|| format!("phase=product_info batch={} batch_size={} HTTP {http_status} field=items[{index}].id expected=positive-integer-or-digit-string actual={}", batch_index + 1, batch.len(), json_type(id_value)))?;
                result.insert(id, item.clone());
            }
        }
        Ok(result)
    }

    /// v5 prices 以 product_id 批量查询并继续使用上游不透明 cursor。
    fn product_prices(&self, product_ids: &[String]) -> Result<std::collections::HashMap<String, Value>, String> {
        let mut result = std::collections::HashMap::new();
        for (batch_index, batch) in product_ids.chunks(100).enumerate() {
            let mut cursor = String::new();
            let mut seen = std::collections::HashSet::new();
            loop {
                self.check_sync_deadline("product_prices")?;
                let value = self.post("/v5/product/info/prices", &json!({"cursor":cursor,"filter":{"product_id":batch,"visibility":"ALL"},"limit":100}))
                    .map_err(|error| format!("phase=product_prices batch={} page={} {error}", batch_index + 1, seen.len() + 1))?;
                let items = value.get("items").and_then(Value::as_array).ok_or_else(|| format!("phase=product_prices batch={} field=items 响应格式无效", batch_index + 1))?;
                if items.len() > 100 { return Err("Ozon 商品价格数量超过上限".into()); }
                for item in items {
                    let id = item.get("product_id").and_then(numeric_id).ok_or("Ozon 商品价格缺少 ID")?;
                    result.insert(id, item.clone());
                }
                let next = value.get("cursor").and_then(Value::as_str).ok_or("Ozon 商品价格游标无效")?;
                if next.is_empty() { break; }
                if next == cursor || !seen.insert(next.to_owned()) { return Err("Ozon 商品价格游标未前进".into()); }
                cursor = next.to_owned();
                if seen.len() >= 100 { return Err("Ozon 商品价格分页超过上限".into()); }
            }
        }
        Ok(result)
    }

    /// 读取 v4 FBS/rFBS/FBP 库存；只有 API 明确返回 stocks 数组时才计算库存。
    fn product_stocks(&self, product_ids: &[String]) -> Result<std::collections::HashMap<String, Value>, String> {
        let mut result = std::collections::HashMap::new();
        for (batch_index, batch) in product_ids.chunks(1000).enumerate() {
            let mut cursor = String::new();
            let mut seen = std::collections::HashSet::new();
            loop {
                self.check_sync_deadline("product_stocks")?;
                let value = self.post("/v4/product/info/stocks", &json!({"cursor":cursor,"filter":{"product_id":batch,"visibility":"ALL"},"limit":1000}))
                    .map_err(|error| format!("phase=product_stocks batch={} page={} {error}", batch_index + 1, seen.len() + 1))?;
                let items = value.get("items").and_then(Value::as_array).ok_or_else(|| format!("phase=product_stocks batch={} field=items 响应格式无效", batch_index + 1))?;
                if items.len() > 1000 { return Err("Ozon 商品库存数量超过上限".into()); }
                for item in items {
                    let id = item.get("product_id").and_then(numeric_id).ok_or("Ozon 商品库存缺少 ID")?;
                    if item.get("stocks").and_then(Value::as_array).is_none() { return Err("Ozon 商品库存字段缺失".into()); }
                    result.insert(id, item.clone());
                }
                let next = value.get("cursor").and_then(Value::as_str).ok_or("Ozon 商品库存游标无效")?;
                if next.is_empty() { break; }
                if next == cursor || !seen.insert(next.to_owned()) { return Err("Ozon 商品库存游标未前进".into()); }
                cursor = next.to_owned();
                if seen.len() >= 100 { return Err("Ozon 商品库存分页超过上限".into()); }
            }
        }
        Ok(result)
    }

    /// 按 SKU 读取 Ozon 内容评级；该字段不代表消费者星级。
    fn content_ratings(&self, skus: &[String]) -> Result<std::collections::HashMap<String, String>, String> {
        let mut result = std::collections::HashMap::new();
        for batch in skus.chunks(100) {
            let value = self.post("/v1/product/rating-by-sku", &json!({"skus":batch}))?;
            let products = value.get("products").and_then(Value::as_array).ok_or("Ozon 内容评级响应格式无效")?;
            if products.len() > 1000 { return Err("Ozon 内容评级数量超过上限".into()); }
            for product in products {
                let Some(sku) = product.get("sku").and_then(positive_sku) else { continue };
                if !batch.contains(&sku) { continue; }
                let Some(rating) = product.get("rating").and_then(|value| value.as_str().map(str::to_owned).or_else(|| value.as_number().map(|number| number.to_string()))) else { continue };
                if decimal_to_minor(&rating).is_some_and(|value| (0..=10_000).contains(&value)) {
                    result.insert(sku, rating);
                }
            }
        }
        Ok(result)
    }

    /// 从创建态 rFBS 仓库中按 Ozon SKU 汇总 free_stock，和 FBS/FBO 库存隔离。
    fn rfbs_stocks(&self, skus: &[String]) -> Result<std::collections::HashMap<String, i64>, String> {
        let mut cursor = String::new();
        let mut seen = std::collections::HashSet::new();
        let mut active = std::collections::HashSet::new();
        loop {
            let value = self.post("/v2/warehouse/list", &json!({"limit":100,"cursor":cursor}))?;
            let warehouses = value.get("warehouses").and_then(Value::as_array).ok_or("Ozon 仓库响应格式无效")?;
            if warehouses.len() > 100 { return Err("Ozon 仓库数量超过上限".into()); }
            for warehouse in warehouses {
                if warehouse.get("is_rfbs").and_then(Value::as_bool) == Some(true) && warehouse.get("status").and_then(Value::as_str) == Some("created") {
                    active.insert(warehouse.get("warehouse_id").and_then(numeric_id).ok_or("Ozon 仓库缺少 ID")?);
                }
            }
            let has_next = value.get("has_next").and_then(Value::as_bool).ok_or("Ozon 仓库分页状态无效")?;
            if !has_next { break; }
            let next = value.get("cursor").and_then(Value::as_str).filter(|value| !value.is_empty()).ok_or("Ozon 仓库游标无效")?;
            if next == cursor || !seen.insert(next.to_owned()) { return Err("Ozon 仓库分页游标未前进".into()); }
            cursor = next.to_owned();
            if seen.len() >= 100 { return Err("Ozon 仓库分页超过上限".into()); }
        }
        if active.is_empty() || skus.is_empty() { return Ok(std::collections::HashMap::new()); }
        let expected = skus.iter().cloned().collect::<std::collections::HashSet<_>>();
        let mut totals = std::collections::HashMap::new();
        for batch in skus.chunks(1000) {
            let mut cursor = String::new();
            let mut seen = std::collections::HashSet::new();
            loop {
                let value = self.post("/v2/product/info/stocks-by-warehouse/fbs", &json!({"cursor":cursor,"limit":1000,"sku":batch}))?;
                let products = value.get("products").and_then(Value::as_array).ok_or("Ozon 仓库库存响应格式无效")?;
                if products.len() > 1000 { return Err("Ozon 仓库库存数量超过上限".into()); }
                for product in products {
                    let sku = product.get("sku").and_then(numeric_id).ok_or("Ozon 仓库库存缺少 SKU")?;
                    if !expected.contains(&sku) { continue; }
                    let warehouse_id = product.get("warehouse_id").and_then(numeric_id).ok_or("Ozon 仓库库存缺少仓库 ID")?;
                    if !active.contains(&warehouse_id) { continue; }
                    let free_stock = product.get("free_stock").and_then(amount_count).ok_or("Ozon rFBS 可售库存无效")?;
                    let total = totals.entry(sku).or_insert(0_i64);
                    *total = total.checked_add(free_stock).ok_or("Ozon rFBS 可售库存超过上限")?;
                }
                let has_next = value.get("has_next").and_then(Value::as_bool).ok_or("Ozon 仓库库存分页状态无效")?;
                if !has_next { break; }
                let next = value.get("cursor").and_then(Value::as_str).filter(|value| !value.is_empty()).ok_or("Ozon 仓库库存游标无效")?;
                if next == cursor || !seen.insert(next.to_owned()) { return Err("Ozon 仓库库存分页游标未前进".into()); }
                cursor = next.to_owned();
                if seen.len() >= 100 { return Err("Ozon 仓库库存分页超过上限".into()); }
            }
        }
        Ok(totals)
    }
}

/// 只从 Ozon 错误 JSON 中提取受限 code/message，并确保店铺凭据不会进入 IPC 错误。
fn upstream_error(method: &str, path: &str, response: reqwest::blocking::Response, client_id: &str, api_key: &str) -> String {
    let status = response.status().as_u16();
    let body = response.text().unwrap_or_default();
    let parsed = serde_json::from_str::<Value>(&body).unwrap_or(Value::Null);
    let code = parsed.get("code").or_else(|| parsed.get("error_code")).or_else(|| parsed.get("error"))
        .and_then(|value| value.as_str().map(str::to_owned).or_else(|| value.as_i64().map(|number| number.to_string())))
        .map(|value| safe_error_code(&value)).filter(|value| !value.is_empty());
    let message = parsed.get("message").or_else(|| parsed.get("error_description")).or_else(|| parsed.get("error").and_then(|error| error.get("message")))
        .and_then(Value::as_str).map(|value| safe_error_message(value, client_id, api_key));
    let mut details = format!("Ozon API {method} {} · HTTP {status}", path.split(['?', '#']).next().unwrap_or(path));
    if let Some(code) = code { details.push_str(&format!(" · code {code}")); }
    if let Some(message) = message.filter(|value| !value.is_empty()) { details.push_str(&format!(" · {message}")); }
    details
}

/// 错误码只允许常见标识字符，避免把响应中的原始凭据或长文本透传。
fn safe_error_code(value: &str) -> String {
    value.chars().filter(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | '.')).take(64).collect()
}

/// 只暴露 JSON 结构类型、顶层键名和 Ozon 错误 envelope 的 allowlist 字段，不包含响应值或商品详情。
fn response_envelope_diagnostic(value: &Value, client_id: &str, api_key: &str) -> String {
    let root_type = json_type(Some(value));
    let top_keys = value.as_object().map(|object| {
        let mut keys = object.keys().map(|key| key.chars().filter(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | '.')).take(64).collect::<String>()).collect::<Vec<_>>();
        keys.sort();
        keys.join(",")
    }).unwrap_or_default();
    let code = value.get("code").or_else(|| value.get("error_code")).and_then(|entry| entry.as_str().map(str::to_owned).or_else(|| entry.as_i64().map(|number| number.to_string()))).map(|entry| safe_error_code(&entry));
    let message = value.get("message").or_else(|| value.get("error_description")).and_then(Value::as_str).map(|entry| safe_error_message(entry, client_id, api_key));
    let mut diagnostic = format!("root_type={root_type} top_keys=[{top_keys}]");
    if let Some(code) = code { diagnostic.push_str(&format!(" envelope_code={code}")); }
    if let Some(message) = message.filter(|entry| !entry.is_empty()) { diagnostic.push_str(&format!(" envelope_message={message}")); }
    diagnostic
}

fn json_type(value: Option<&Value>) -> &'static str {
    match value {
        None => "missing",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

/// 限制错误文案长度并移除本次请求凭据；上游可能会把请求头回显在错误正文中。
fn safe_error_message(value: &str, client_id: &str, api_key: &str) -> String {
    let mut safe = value.chars().filter(|character| !character.is_control()).take(320).collect::<String>();
    // 先遮蔽标准授权头及 Bearer 值，再处理配置中的凭证原文。
    for header in ["Authorization", "Api-Key", "Client-Id"] {
        while let Some(start) = find_ascii_case_insensitive(&safe, header) {
            let value_start = start + header.len();
            let after = &safe[value_start..];
            let Some(delimiter) = after.find(|ch: char| !ch.is_ascii_whitespace() && !matches!(ch, ':' | '=')) else { break };
            let token_start = value_start + delimiter;
            let next_header = ["Authorization", "Api-Key", "Client-Id"]
                .iter().filter_map(|next| find_ascii_case_insensitive(&safe[value_start..], next).map(|index| value_start + index)).min();
            let value_end = next_header.unwrap_or_else(|| safe[token_start..].find(char::is_whitespace).map(|index| token_start + index).unwrap_or(safe.len()));
            safe.replace_range(start..value_end, "[已隐藏]");
        }
    }
    while let Some(start) = find_ascii_case_insensitive(&safe, "Bearer ") {
        let token_start = start + "Bearer ".len();
        let token_end = safe[token_start..].find(char::is_whitespace).map(|index| token_start + index).unwrap_or(safe.len());
        safe.replace_range(start..token_end, "[已隐藏]");
    }
    for secret in [client_id, api_key].into_iter().filter(|secret| !secret.is_empty()) {
        if secret.is_ascii() {
            while let Some(start) = find_ascii_case_insensitive(&safe, secret) {
                safe.replace_range(start..start + secret.len(), "[已隐藏]");
            }
        } else {
            safe = safe.replace(secret, "[已隐藏]");
        }
    }
    safe
}

/// 同步错误持久化前统一脱敏并限制长度；只保留错误链的阶段和字段提示，不保存 payload/header。
fn sanitize_sync_error(value: &str, client_id: &str, api_key: &str) -> String {
    let mut safe = value.chars().filter(|character| !character.is_control()).collect::<String>();
    for secret in [client_id, api_key].into_iter().filter(|secret| secret.len() >= 4) {
        if secret.is_ascii() {
            while let Some(start) = find_ascii_case_insensitive(&safe, secret) {
                safe.replace_range(start..start + secret.len(), "[已隐藏]");
            }
        } else {
            safe = safe.replace(secret, "[已隐藏]");
        }
    }
    for marker in ["bearer ", "api-key:", "api_key:", "api key:", "client-id:", "client_id:", "client id:", "authorization:", "access_token:", "refresh_token:", "token:", "secret:", "password:", "api-key=", "api_key=", "api key=", "client-id=", "client_id=", "client id=", "authorization=", "access_token=", "refresh_token=", "token=", "secret=", "password="] {
        let mut search_from = 0;
        while search_from < safe.len() {
            let Some(relative_start) = find_ascii_case_insensitive(&safe[search_from..], marker) else { break };
            let start = search_from + relative_start;
            let value_start = start + marker.len();
            let token_start = safe[value_start..].find(|character: char| !character.is_whitespace()).map(|offset| value_start + offset).unwrap_or(safe.len());
            let value_end = safe[token_start..].find(|character: char| character.is_whitespace() || matches!(character, ',' | ';' | '"' | '\''))
                .map(|offset| token_start + offset).unwrap_or(safe.len());
            if value_end > token_start {
                safe.replace_range(token_start..value_end, "[已隐藏]");
                search_from = token_start + "[已隐藏]".len();
            } else {
                safe.replace_range(start..value_start, "[敏感字段]");
                search_from = start + "[敏感字段]".len();
            }
        }
    }
    safe = safe.split_whitespace().map(|part| if part.contains("://") { "[连接地址已隐藏]" } else { part }).collect::<Vec<_>>().join(" ");
    let safe = safe.chars().take(MAX_SYNC_ERROR_CHARS).collect::<String>();
    if safe.is_empty() { "同步失败（无可安全保存的错误详情）".into() } else { safe }
}

fn finish_sync_state(db: &Database, source: &str, succeeded: bool, message: Option<&str>) -> rusqlite::Result<()> {
    let now = Utc::now().to_rfc3339();
    db.with_connection(|connection| {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute(
            "INSERT INTO sync_state(organization_id,source,status,started_at,finished_at,last_success_at,error_code,error,updated_at) VALUES('local',?1,?2,?3,?3,CASE WHEN ?2='succeeded' THEN ?3 ELSE NULL END,?4,?5,CURRENT_TIMESTAMP) ON CONFLICT(organization_id,source) DO UPDATE SET status=excluded.status,finished_at=excluded.finished_at,last_success_at=CASE WHEN excluded.status='succeeded' THEN excluded.finished_at ELSE sync_state.last_success_at END,error_code=excluded.error_code,error=excluded.error,updated_at=CURRENT_TIMESTAMP",
            params![source, if succeeded { "succeeded" } else { "failed" }, now, if succeeded { None::<&str> } else { Some("sync_failed") }, message],
        )?;
        transaction.execute(
            "INSERT INTO sync_events(id,organization_id,source,event_type,occurred_at,details_json,message) VALUES(?1,'local',?2,?3,?4,?5,?6)",
            params![format!("sync-{source}-{now}"), source, if succeeded { "succeeded" } else { "failed" }, now, json!({"ok":succeeded}).to_string(), message],
        )?;
        transaction.commit()
    })
}

fn start_sync_state(db: &Database, source: &str) -> rusqlite::Result<()> {
    let now = Utc::now().to_rfc3339();
    db.with_connection(|connection| {
        connection.execute(
            "INSERT INTO sync_state(organization_id,source,status,started_at,finished_at,last_success_at,error_code,error,updated_at) VALUES('local',?1,'running',?2,NULL,NULL,NULL,NULL,CURRENT_TIMESTAMP) ON CONFLICT(organization_id,source) DO UPDATE SET status='running',started_at=excluded.started_at,finished_at=NULL,error_code=NULL,error=NULL,updated_at=CURRENT_TIMESTAMP",
            params![source, now],
        )?;
        Ok(())
    })
}

fn finish_child_sync<T>(db: &Database, source: &str, config: &AppConfig, outcome: Result<T, String>) -> Result<T, String> {
    let safe_error = outcome.as_ref().err().map(|error| sanitize_sync_error(error, config.ozon_client_id.as_deref().unwrap_or_default(), config.ozon_api_key.as_deref().unwrap_or_default()));
    let _ = finish_sync_state(db, source, outcome.is_ok(), safe_error.as_deref());
    outcome.map_err(|error| sanitize_sync_error(&error, config.ozon_client_id.as_deref().unwrap_or_default(), config.ozon_api_key.as_deref().unwrap_or_default()))
}

/// command 在 blocking task join/config 边界失败时也保存有限详情；日志写入失败不替换原始错误。
pub(crate) fn persist_sync_command_failure(db: &Database, source: &str, config: Option<&AppConfig>, message: &str) -> String {
    let safe = sanitize_sync_error(message, config.and_then(|value| value.ozon_client_id.as_deref()).unwrap_or_default(), config.and_then(|value| value.ozon_api_key.as_deref()).unwrap_or_default());
    let _ = finish_sync_state(db, source, false, Some(&safe));
    safe
}

fn persist_sync_rejection(db: &Database, source: &str) -> Result<String, String> {
    let now = Utc::now().to_rfc3339();
    let message = "rejected_because_previous_running: another in-process sync owns the single-flight lock";
    db.with_connection(|connection| {
        connection.execute(
            "INSERT INTO sync_events(id,organization_id,source,event_type,occurred_at,details_json,message) VALUES(?1,'local',?2,'rejected_because_previous_running',?3,?4,?5)",
            params![format!("sync-rejected-{source}-{now}"), source, now, json!({"reason":"in_process_single_flight"}).to_string(), message],
        )?;
        Ok(())
    }).map_err(|_| "同步已被拒绝，但持久化拒绝事件失败".to_owned())?;
    Ok(message.to_owned())
}

/// blocking task 异常终止时，只结束明确仍 running 的 child sources，不覆盖已经完成的 source。
pub(crate) fn fail_running_sync_state(db: &Database, source: &str, config: &AppConfig, message: &str) -> rusqlite::Result<usize> {
    let safe = sanitize_sync_error(message, config.ozon_client_id.as_deref().unwrap_or_default(), config.ozon_api_key.as_deref().unwrap_or_default());
    let now = Utc::now().to_rfc3339();
    db.with_connection(|connection| {
        let transaction = connection.unchecked_transaction()?;
        let changed = transaction.execute(
            "UPDATE sync_state SET status='failed',finished_at=?1,error_code='sync_failed',error=?2,updated_at=CURRENT_TIMESTAMP WHERE organization_id='local' AND source=?3 AND status='running'",
            params![now, safe, source],
        )?;
        if changed > 0 {
            transaction.execute(
                "INSERT INTO sync_events(id,organization_id,source,event_type,occurred_at,details_json,message) VALUES(?1,'local',?2,'failed',?3,?4,?5)",
                params![format!("sync-join-failed-{source}-{now}"), source, now, json!({"ok":false,"stage":"blocking_join"}).to_string(), safe],
            )?;
        }
        transaction.commit()?;
        Ok(changed)
    })
}

/// 按 ASCII 大小写不敏感查找协议头标记；返回值仍是 UTF-8 字符边界。
fn find_ascii_case_insensitive(value: &str, needle: &str) -> Option<usize> {
    value.as_bytes().windows(needle.len()).position(|window| window.eq_ignore_ascii_case(needle.as_bytes()))
}

pub fn sync(db: &Database, config: &AppConfig, media_root: &Path, base_url: Option<&str>) -> Result<Value, String> {
    sync_operation(db, config, media_root, base_url, "ozon", |db, client, media_root, store| {
        start_sync_state(db, "ozon_orders").map_err(|_| "phase=orders_state_start failed".to_owned())?;
        start_sync_state(db, "ozon_products").map_err(|_| "phase=products_state_start failed".to_owned())?;
        let orders = finish_child_sync(db, "ozon_orders", config, sync_orders_inner(db, client, store));
        let products = finish_child_sync(db, "ozon_products", config, sync_products_inner(db, client, media_root, store));
        match (orders, products) {
            (Ok(orders), Ok((products,product_pages))) => Ok(json!({"orders":orders,"products":products,"pageCount":product_pages})),
            (Err(_), Err(_)) => Err("Ozon 订单与商品同步均未完成".into()),
            (Err(_), Ok(_)) => Err("Ozon 订单同步未完成".into()),
            (Ok(_), Err(_)) => Err("Ozon 商品同步未完成".into()),
        }
    })
}

pub fn sync_orders(db: &Database, config: &AppConfig, media_root: &Path, base_url: Option<&str>) -> Result<Value, String> {
    sync_operation(db, config, media_root, base_url, "ozon_orders", |db, client, _media_root, store| {
        Ok(json!({"orders":sync_orders_inner(db, client, store)?}))
    })
}

pub fn sync_products(db: &Database, config: &AppConfig, media_root: &Path, base_url: Option<&str>) -> Result<Value, String> {
    sync_operation(db, config, media_root, base_url, "ozon_products", |db, client, media_root, store| {
        let (products,page_count)=sync_products_inner(db, client, media_root, store)?;
        Ok(json!({"products":products,"pageCount":page_count}))
    })
}

/// 启动时把异常退出或重启遗留的 running 状态收敛为 failed，保留最近一次成功时间。
pub fn recover_stale_sync_state(db: &Database) -> rusqlite::Result<usize> {
    // Running flag 在本进程真实同步期间阻止手工调用恢复；正常启动在 scheduler/IPC 开放前执行此函数。
    recover_stale_sync_state_with_active_run(db, SYNC_IN_FLIGHT.load(Ordering::Acquire))
}

fn recover_stale_sync_state_with_active_run(db: &Database, has_active_run: bool) -> rusqlite::Result<usize> {
    if has_active_run { return Ok(0); }
    let now = Utc::now().to_rfc3339();
    db.with_connection(|c| {
        let transaction = c.unchecked_transaction()?;
        let sources = {
            let mut query = transaction.prepare("SELECT source FROM sync_state WHERE organization_id='local' AND status='running'")?;
            let values = query.query_map([], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            values
        };
        let message = "previous process ended while sync was running";
        for source in &sources {
            transaction.execute(
                "UPDATE sync_state SET status='failed',finished_at=?1,error_code='interrupted_by_restart',error=?2,updated_at=CURRENT_TIMESTAMP WHERE organization_id='local' AND source=?3 AND status='running'",
                params![now, message, source],
            )?;
            transaction.execute(
                "INSERT INTO sync_events(id,organization_id,source,event_type,occurred_at,details_json,message) VALUES(?1,'local',?2,'failed',?3,?4,?5)",
                params![format!("sync-recovered-{source}-{now}"), source, now, json!({"ok":false,"recovered_on_startup":true}).to_string(), message],
            )?;
        }
        transaction.commit()?;
        Ok(sources.len())
    })
}

fn sync_operation(
    db: &Database, config: &AppConfig, media_root: &Path, base_url: Option<&str>, source: &str,
    operation: impl FnOnce(&Database, &OzonClient, &Path, &str) -> Result<Value, String>,
) -> Result<Value, String> {
    sync_operation_with_guard(&SYNC_IN_FLIGHT, db, config, media_root, base_url, source, operation)
}

fn sync_operation_with_guard(
    guard_flag: &AtomicBool,
    db: &Database, config: &AppConfig, media_root: &Path, base_url: Option<&str>, source: &str,
    operation: impl FnOnce(&Database, &OzonClient, &Path, &str) -> Result<Value, String>,
) -> Result<Value, String> {
    // 若已有同步正在进行，不覆盖 sync_state，直接返回提示由上层稍后刷新。
    let Some(_guard) = SyncGuard::acquire(guard_flag) else {
        return Err(persist_sync_rejection(db, source)?);
    };
    let store_id = "ozon";
    db.with_connection(|c| {
        c.execute("INSERT INTO organizations(id,name) VALUES('local','本地组织') ON CONFLICT(id) DO NOTHING", [])?;
        c.execute("INSERT INTO channel_accounts(id,organization_id,name,platform,status) VALUES(?1,'local',?2,'ozon','active') ON CONFLICT(organization_id,id) DO UPDATE SET name=excluded.name", params![store_id, config.ozon_store_name.as_deref().unwrap_or("Ozon")])?;
        Ok(())
    }).map_err(|_| "无法准备本地同步状态".to_owned())?;
    start_sync_state(db, source).map_err(|_| "无法开始记录同步状态".to_owned())?;
    let outcome = match if let Some(base) = base_url { OzonClient::new(base, config.ozon_client_id.as_deref().unwrap_or_default(), config.ozon_api_key.as_deref().unwrap_or_default()) } else { OzonClient::from_config(config) } {
        Ok(client) => operation(db, &client, media_root, store_id),
        Err(error) => Err(error),
    };
    let safe_error = outcome.as_ref().err().map(|error| sanitize_sync_error(error, config.ozon_client_id.as_deref().unwrap_or_default(), config.ozon_api_key.as_deref().unwrap_or_default()));
    let _ = finish_sync_state(db, source, outcome.is_ok(), safe_error.as_deref());
    outcome.map_err(|error| sanitize_sync_error(&error, config.ozon_client_id.as_deref().unwrap_or_default(), config.ozon_api_key.as_deref().unwrap_or_default()))
}

fn sync_orders_inner(db: &Database, client: &OzonClient, store: &str) -> Result<usize, String> {
    let mut order_start = chrono::DateTime::parse_from_rfc3339("2020-01-01T00:00:00Z").expect("固定日期有效").with_timezone(&Utc);
    let order_end = Utc::now();
    let mut orders = Vec::new();
    while order_start < order_end {
        let next_boundary = order_start + chrono::Duration::days(90);
        let order_window_end = if next_boundary < order_end { next_boundary } else { order_end };
        orders.extend(client.posting_pages(&order_start.to_rfc3339(), &order_window_end.to_rfc3339())?);
        order_start = order_window_end;
        if orders.len() > 1_000_000 { return Err("Ozon 订单数量超过上限".into()); }
    }
    let mut order_count = 0;
    for item in orders {
        client.check_sync_deadline("orders_mapping")?;
        let posting = item["posting_number"].as_str().ok_or("phase=orders_mapping field=posting_number 缺失")?;
        let listed_amount = item.get("products_amount").and_then(amount_minor).or_else(|| item["products_amount_minor"].as_i64());
        let listed_currency = item["currency_code"].as_str();
        let detail = if listed_amount.is_none() || listed_currency.is_none() {
            Some(client.posting_detail(posting).map_err(|error| format!("phase=posting_detail posting_id={posting} {error}"))?)
        } else { None };
        let status = detail.as_ref().and_then(|value| value["status"].as_str()).or_else(|| item["status"].as_str()).unwrap_or("unknown");
        let substatus = detail.as_ref().and_then(|value| value["substatus"].as_str()).or_else(|| item["substatus"].as_str());
        let normalized = normalize_order_status(status, substatus);
        let products = item["products"].as_array().filter(|products| !products.is_empty()).or_else(|| detail.as_ref().and_then(|value| value["products"].as_array()));
        let products_total = products.and_then(|products| sum_order_products(products));
        let products_amount_minor = listed_amount.or_else(|| detail.as_ref().and_then(|value| value.get("products_amount")).and_then(amount_minor)).or_else(|| products_total.as_ref().map(|(amount,_)|*amount));
        let currency_code = listed_currency.or_else(|| detail.as_ref().and_then(|value| value["currency_code"].as_str())).or_else(|| products_total.as_ref().map(|(_,currency)|currency.as_str()));
        let delivery_method = item.get("delivery_method").or_else(|| detail.as_ref().and_then(|value|value.get("delivery_method"))).cloned().unwrap_or(json!({}));
        let analytics_data = item.get("analytics_data").or_else(|| detail.as_ref().and_then(|value|value.get("analytics_data"))).cloned().unwrap_or(json!({}));
        let tracking_number = item.get("tracking_number").and_then(Value::as_str).or_else(||item.pointer("/delivery_method/tracking_number").and_then(Value::as_str)).or_else(||detail.as_ref().and_then(|value|value.get("tracking_number").and_then(Value::as_str).or_else(||value.pointer("/delivery_method/tracking_number").and_then(Value::as_str))));
        let in_process_at = item.get("in_process_at").and_then(normalize_platform_timestamp).or_else(||detail.as_ref().and_then(|value|value.get("in_process_at")).and_then(normalize_platform_timestamp));
        let shipment_date = item.get("shipment_date").and_then(normalize_platform_timestamp).or_else(||detail.as_ref().and_then(|value|value.get("shipment_date")).and_then(normalize_platform_timestamp));
        let delivering_date = item.get("delivering_date").and_then(normalize_platform_timestamp).or_else(||detail.as_ref().and_then(|value|value.get("delivering_date")).and_then(normalize_platform_timestamp));
        client.check_sync_deadline("orders_upsert")?;
        db.with_connection(|c| {
            let previous = c.query_row("SELECT raw_status,normalized_status FROM channel_order_postings WHERE organization_id='local' AND channel_account_id=?1 AND posting_number=?2", params![store,posting], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()?;
            let observed = Utc::now().to_rfc3339();
            if let Some((old_raw, old_normalized)) = previous.as_ref() {
                if old_raw != status || old_normalized != normalized {
                    let event_id = format!("status-{}-{}", digest_short(posting), digest_short(&observed));
                    c.execute("INSERT INTO channel_order_status_events(id,organization_id,channel_account_id,posting_id,from_raw_status,to_raw_status,from_normalized_status,to_normalized_status,transition_kind,source,observed_at) VALUES(?1,'local',?2,?3,?4,?5,?6,?7,'sync','manual_sync',?8)", params![event_id,store,posting,old_raw,status,old_normalized,normalized,observed])?;
                }
            }
            // 平台列表偶尔不重复返回旧的可选字段；缺失时保留已持久化快照，避免重同步把 UI 数据清空。
            c.execute("INSERT INTO channel_order_postings(id,organization_id,channel_account_id,posting_number,order_number,raw_status,normalized_status,products_amount_minor,currency_code,observed_at,financial_data_json,delivery_method_json,analytics_data_json,in_process_at,shipment_date,delivering_date,tracking_number) VALUES(?1,'local',?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16) ON CONFLICT(organization_id,channel_account_id,posting_number) DO UPDATE SET raw_status=excluded.raw_status,normalized_status=excluded.normalized_status,order_number=coalesce(excluded.order_number,channel_order_postings.order_number),products_amount_minor=coalesce(excluded.products_amount_minor,channel_order_postings.products_amount_minor),currency_code=coalesce(excluded.currency_code,channel_order_postings.currency_code),observed_at=excluded.observed_at,updated_at=CURRENT_TIMESTAMP,financial_data_json=CASE WHEN excluded.financial_data_json='{}' THEN channel_order_postings.financial_data_json ELSE excluded.financial_data_json END,delivery_method_json=CASE WHEN excluded.delivery_method_json='{}' THEN channel_order_postings.delivery_method_json ELSE excluded.delivery_method_json END,analytics_data_json=CASE WHEN excluded.analytics_data_json='{}' THEN channel_order_postings.analytics_data_json ELSE excluded.analytics_data_json END,in_process_at=coalesce(excluded.in_process_at,channel_order_postings.in_process_at),shipment_date=coalesce(excluded.shipment_date,channel_order_postings.shipment_date),delivering_date=coalesce(excluded.delivering_date,channel_order_postings.delivering_date),tracking_number=coalesce(excluded.tracking_number,channel_order_postings.tracking_number)", params![posting,store,posting,item["order_number"].as_str().or_else(|| detail.as_ref().and_then(|value| value["order_number"].as_str())),status,normalized,products_amount_minor,currency_code,Utc::now().to_rfc3339(),detail.as_ref().and_then(|value| value.get("financial_data")).or_else(|| item.get("financial_data")).cloned().unwrap_or(json!({})).to_string(),delivery_method.to_string(),analytics_data.to_string(),in_process_at,shipment_date,delivering_date,tracking_number])?;
            if let Some(products) = products {
                for (line_number, product) in products.iter().enumerate() {
                    let quantity = product["quantity"].as_i64().unwrap_or(0);
                    if quantity < 1 { continue; }
                    let line_id = format!("{posting}-{}", line_number + 1);
                    let price = product.get("price").and_then(|value| value.get("amount").or(Some(value))).and_then(amount_minor);
                    let currency = product["price"]["currency"].as_str().or(product["currency_code"].as_str()).or(currency_code);
                    c.execute("INSERT INTO channel_order_items(id,organization_id,channel_account_id,posting_id,line_number,quantity,unit_price_minor,currency_code,product_snapshot_json) VALUES(?1,'local',?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(organization_id,posting_id,line_number) DO UPDATE SET quantity=excluded.quantity,unit_price_minor=excluded.unit_price_minor,currency_code=excluded.currency_code,product_snapshot_json=excluded.product_snapshot_json", params![line_id,store,posting,line_number as i64 + 1,quantity,price,currency,product.to_string()])?;
                }
            }
            Ok(())
        }).map_err(|_| format!("phase=orders_upsert posting_id={posting} SQLite 写入失败"))?;
        order_count += 1;
    }
    Ok(order_count)
}

/// 将平台时间校验为 RFC 3339 后统一转 UTC；不带时区或格式错误的值保持缺失。
fn normalize_platform_timestamp(value: &Value) -> Option<String> {
    let timestamp = value.as_str()?;
    DateTime::parse_from_rfc3339(timestamp).ok().map(|parsed| parsed.with_timezone(&Utc).to_rfc3339_opts(SecondsFormat::AutoSi, true))
}

#[cfg(test)]
mod order_timestamp_tests {
    use super::normalize_platform_timestamp;
    use serde_json::json;

    #[test]
    fn order_times_keep_instants_and_reject_timezone_free_values() {
        assert_eq!(normalize_platform_timestamp(&json!("2026-12-28T03:30:00+03:00")).as_deref(), Some("2026-12-28T00:30:00Z"));
        assert_eq!(normalize_platform_timestamp(&json!("2026-12-28 03:30:00")), None);
    }
}

fn sync_products_inner(db: &Database, client: &OzonClient, media_root: &Path, store: &str) -> Result<(usize,usize), String> {
    let (products,page_count) = client.product_pages()?;
    if products.is_empty() { return Ok((0,page_count)); }
    let product_ids = products.iter().map(|(item, _)| item.get("product_id").and_then(numeric_id).ok_or("Ozon 商品缺少 ID")).collect::<Result<Vec<_>,_>>()?;
    let details = client.product_info(&product_ids)?;
    let prices = client.product_prices(&product_ids)?;
    let stocks = client.product_stocks(&product_ids)?;
    let product_skus = products.iter().filter_map(|(item, _)| item.get("sku").and_then(positive_sku)).collect::<std::collections::HashSet<_>>();
    let rfbs_stocks = client.rfbs_stocks(&product_skus.iter().cloned().collect::<Vec<_>>())?;
    let requested_skus = product_skus.iter().cloned().collect::<Vec<_>>();
    let content_ratings = if requested_skus.is_empty() { std::collections::HashMap::new() } else { client.content_ratings(&requested_skus)? };
    let mut count = 0;
    for (item, requested_visibility) in products {
        client.check_sync_deadline("products_mapping")?;
        let id = item.get("product_id").and_then(numeric_id).ok_or("phase=products_mapping field=product_id 缺失")?;
        let detail = details.get(&id).ok_or_else(|| format!("phase=products_mapping product_id={id} field=detail 缺失"))?;
        let name = detail.get("name").and_then(Value::as_str).filter(|name| !name.trim().is_empty()).ok_or_else(|| format!("phase=products_mapping product_id={id} field=name 缺失"))?;
        let detail_archived = detail.get("is_archived").and_then(Value::as_bool).or_else(|| detail.get("is_autoarchived").and_then(Value::as_bool));
        let archived = requested_visibility == "ARCHIVED" || detail_archived == Some(true);
        // v4 stock 查询沿用 ALL 时可能不返回 ARCHIVED 行；归档状态明确时以 0 作为不可售库存。
        let stock_record = stocks.get(&id);
        let stock = match stock_record { Some(record) => available_stock(record).map_err(|error| format!("phase=products_mapping product_id={id} field=stocks {error}"))?, None if archived => 0, None => return Err(format!("phase=products_mapping product_id={id} field=stocks 缺失")) };
        let price = prices.get(&id);
        let price_record = price.and_then(|value| value.get("price"));
        let price_minor = price_record.and_then(|value| value.get("price")).and_then(amount_minor);
        let currency = price_record.and_then(|value| value.get("currency_code")).and_then(Value::as_str);
        let previous_price: Option<Value> = db.with_connection(|connection| {
            let raw = connection.query_row(
                "SELECT raw_json FROM online_products WHERE organization_id='local' AND store_id=?1 AND product_id=?2",
                params![store, id], |row| row.get::<_, String>(0),
            ).optional()?;
            Ok(raw.and_then(|value| serde_json::from_str::<Value>(&value).ok()).and_then(|value| value.pointer("/price").filter(|price| !price.is_null()).cloned()))
        }).map_err(|_| format!("phase=products_mapping product_id={id} 读取既有价格失败"))?;
        let price_snapshot = price_record.filter(|value| !value.is_null()).cloned().or(previous_price);
        let created_at = source_created_at(detail.get("created_at").unwrap_or(&Value::Null));
        let visibility = if archived { Some("ARCHIVED") } else { item.get("visibility").and_then(Value::as_str) };
        // 有价格本身不能证明在售；保留明确的 IN_SALE/TO_SUPPLY 与 ready_to_sell 状态，库存为零不改写这些平台状态。
        let ready = !archived && (matches!(visibility, Some("IN_SALE" | "TO_SUPPLY")) || ready_to_sell(&item) || ready_to_sell(detail));
        let status = classify_product_status(ready, stock, visibility);
        let mut images = Vec::new();
        for key in ["primary_image", "images"] {
            if let Some(values) = detail.get(key).and_then(Value::as_array) {
                for value in values.iter().take(100) {
                    if let Some(image) = safe_product_image_url(value) {
                        if !images.contains(&image) { images.push(image); }
                    }
                }
            }
        }
        let image_url = images.first().map(String::as_str);
        let cached = image_url.and_then(|url| download_image(url, media_root, &id).ok().map(|path| path.to_string_lossy().into_owned()));
        let rfbs_stock = item.get("sku").and_then(positive_sku).and_then(|sku| rfbs_stocks.get(&sku)).copied();
        let content_rating = item.get("sku").and_then(positive_sku).and_then(|sku| content_ratings.get(&sku));
        let offer_id = item.get("offer_id").and_then(Value::as_str).filter(|value| !value.trim().is_empty());
        let raw = json!({"list":item,"info":detail,"price":price_snapshot,"stocks":stock_record.and_then(|record| record.get("stocks")),"rfbs_stock":rfbs_stock,"content_rating":content_rating});
        client.check_sync_deadline("products_upsert")?;
        db.with_connection(|connection| {
            connection.execute("INSERT INTO online_products(organization_id,store_id,product_id,offer_id,name,status,stock,ready_to_sell,main_image_url,image_path,price_minor,currency,raw_json,observed_at,source_created_at) VALUES('local',?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14) ON CONFLICT(organization_id,store_id,product_id) DO UPDATE SET offer_id=coalesce(excluded.offer_id,online_products.offer_id),name=excluded.name,status=excluded.status,stock=excluded.stock,ready_to_sell=excluded.ready_to_sell,main_image_url=coalesce(excluded.main_image_url,online_products.main_image_url),image_path=coalesce(excluded.image_path,online_products.image_path),price_minor=coalesce(excluded.price_minor,online_products.price_minor),currency=coalesce(excluded.currency,online_products.currency),raw_json=excluded.raw_json,observed_at=excluded.observed_at,source_created_at=coalesce(excluded.source_created_at,online_products.source_created_at)", params![store,id,offer_id,name,status,stock,ready as i64,image_url,cached,price_minor,currency,raw.to_string(),Utc::now().to_rfc3339(),created_at])?;
            Ok(())
        }).map_err(|_| format!("phase=products_upsert product_id={id} SQLite 写入失败"))?;
        count += 1;
    }
    Ok((count,page_count))
}

/// 与 apps/server/src/ozon-orders-domain.ts 的 statusGroups 逐行对齐（8 组 authoritative）。
fn normalize_order_status(status: &str, substatus: Option<&str>) -> &'static str {
    if status == "awaiting_deliver" && substatus == Some("posting_in_carriage") { return "shipped"; }
    match status {
        "awaiting_packaging" => "awaiting_packaging",
        "awaiting_deliver" => "awaiting_deliver",
        "delivering" | "awaiting_registration" | "awaiting_approve" => "delivering",
        "driver_pickup" | "sent_by_seller" | "acceptance_in_progress" => "shipped",
        "delivered" => "delivered",
        "arbitration" | "client_arbitration" | "not_accepted" => "exception",
        "cancelled" => "cancelled",
        _ => "unknown",
    }
}
fn amount_minor(value: &Value) -> Option<i64> { value.as_str().and_then(decimal_to_minor).or_else(|| value.as_number().and_then(|number| decimal_to_minor(&number.to_string()))) }
fn source_created_at(value: &Value) -> Option<String> {
    value.as_str().filter(|value| value.len() <= 100)
        .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
        .map(|value| value.with_timezone(&Utc).to_rfc3339_opts(SecondsFormat::Millis, true))
}
fn sum_order_products(products:&[Value])->Option<(i64,String)>{let(mut total,mut currency,mut used)=(0_i64,None,0);for product in products{let price=product.get("price");let amount=price.and_then(|value|value.get("amount").or(Some(value))).and_then(amount_minor);let item_currency=price.and_then(|value|value.get("currency")).and_then(Value::as_str).or_else(||product.get("currency_code").and_then(Value::as_str));let quantity=product.get("quantity").and_then(Value::as_i64).filter(|value|*value>0);let(Some(amount),Some(item_currency),Some(quantity))=(amount,item_currency,quantity)else{continue};if let Some(existing)=currency.as_deref(){if existing!=item_currency{return None}}else{currency=Some(item_currency.to_owned())}total=total.checked_add(amount.checked_mul(quantity)?)?;used+=1;}if used==0{None}else{currency.map(|currency|(total,currency))}}
fn numeric_id(value: &Value) -> Option<String> { value.as_str().filter(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit())).map(str::to_owned).or_else(|| value.as_u64().map(|id| id.to_string())) }
fn positive_sku(value: &Value) -> Option<String> { let id=numeric_id(value)?;let number=id.parse::<u64>().ok()?;(number>0&&number<=i64::MAX as u64&&number.to_string()==id).then_some(id) }
fn safe_product_image_url(value: &Value) -> Option<String> {
    let raw = value.as_str()?;
    if raw.len() > 4096 { return None; }
    let url = Url::parse(raw).ok()?;
    if url.scheme() == "https" && url.host_str().is_some() && url.username().is_empty() && url.password().is_none() { Some(url.to_string()) } else { None }
}
/// Ozon 可售状态可能位于主状态或细化 statuses 数组；库存为零不否定 ready_to_sell。
fn ready_to_sell(item: &Value) -> bool {
    item.get("status").and_then(Value::as_str) == Some("ready_to_sell")
        || item.get("statuses").is_some_and(|statuses| {
            statuses.as_str() == Some("ready_to_sell")
                || statuses.get("status").and_then(Value::as_str) == Some("ready_to_sell")
                || statuses.as_array().is_some_and(|values| values.iter().any(|status| status.as_str() == Some("ready_to_sell") || status.get("status").and_then(Value::as_str) == Some("ready_to_sell")))
        })
}
fn available_stock(item: &Value) -> Result<i64, String> {
    let rows = item.get("stocks").and_then(Value::as_array).ok_or("Ozon 商品库存字段缺失")?;
    rows.iter().try_fold(0_i64, |total, row| {
        let kind = row.get("type").and_then(Value::as_str).unwrap_or_default();
        if !matches!(kind, "fbs" | "rfbs" | "fbp") { return Ok(total); }
        let present = row.get("present").and_then(amount_count).ok_or("Ozon 商品库存数量无效")?;
        let reserved = row.get("reserved").and_then(amount_count).ok_or("Ozon 商品预留库存无效")?;
        let available = present.checked_sub(reserved).ok_or("Ozon 商品预留库存超过现货")?;
        total.checked_add(available).ok_or_else(|| "Ozon 商品可售库存超过上限".into())
    })
}
fn amount_count(value: &Value) -> Option<i64> { value.as_i64().filter(|value| *value >= 0).or_else(|| value.as_str().filter(|value| !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit())).and_then(|value| value.parse::<i64>().ok())) }
fn digest_short(value: &str) -> String { Sha256::digest(value.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect() }

fn classify_product_status(ready: bool, _stock: i64, visibility: Option<&str>) -> &'static str {
    if ready { "on_sale" } else if matches!(visibility, Some("INVISIBLE"|"REMOVED_FROM_SALE"|"ARCHIVED"|"AUTO_ARCHIVED"|"MANUAL_ARCHIVED")) { "off_sale" } else { "pending" }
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

/// 按错误状态与可选 Retry-After 计算受控退避时间；429 优先遵循上游秒级提示并限制上限。
fn retry_delay(status: StatusCode, attempt: usize, retry_after: Option<&str>) -> Duration {
    if status == StatusCode::TOO_MANY_REQUESTS {
        if let Some(seconds) = retry_after.and_then(|raw| raw.trim().parse::<u64>().ok()) {
            return Duration::from_secs(seconds.clamp(1, 5));
        }
    }
    Duration::from_millis(250 * (1_u64 << attempt))
}

fn download_image_inner(source: &str, media_root: &Path, product_id: &str, allow_private_test_host: bool) -> Result<PathBuf, String> {
    let url = Url::parse(source).map_err(|_| "商品图片地址无效")?;
    if !matches!(url.scheme(), "http"|"https") || url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() || product_id.is_empty() || !product_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') { return Err("商品图片地址或标识无效".into()); }
    let digest = Sha256::digest(product_id.as_bytes()).iter().map(|b|format!("{b:02x}")).collect::<String>();
    fs::create_dir_all(media_root).map_err(|_| "商品图片目录不可用")?;
    let root = media_root.canonicalize().map_err(|_| "商品图片目录不可用")?;
    // 已缓存主图直接复用，在发起任何 DNS/HTTP 请求前返回。
    if let Ok(entries) = fs::read_dir(&root) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.strip_prefix(&digest).map(|suffix| suffix.starts_with('.')).unwrap_or(false) {
                return Ok(entry.path());
            }
        }
    }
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
    #[test] fn order_status_and_product_zero_stock_classification_are_stable() {
        for (raw, normalized) in [
            ("awaiting_packaging", "awaiting_packaging"),
            ("awaiting_deliver", "awaiting_deliver"),
            ("delivering", "delivering"),
            ("driver_pickup", "shipped"),
            ("sent_by_seller", "shipped"),
            ("acceptance_in_progress", "shipped"),
            ("awaiting_registration", "delivering"),
            ("awaiting_approve", "delivering"),
            ("delivered", "delivered"),
            ("arbitration", "exception"),
            ("client_arbitration", "exception"),
            ("not_accepted", "exception"),
            ("cancelled", "cancelled"),
        ] {
            assert_eq!(normalize_order_status(raw, None), normalized, "{raw}");
        }
        assert_eq!(normalize_order_status("awaiting_deliver", Some("posting_in_carriage")), "shipped");
        assert_eq!(normalize_order_status("awaiting_deliver", Some("posting_received")), "awaiting_deliver");
        assert_eq!(normalize_order_status("totally_unknown_status", None), "unknown");
        assert_eq!(normalize_order_status("canceled", None), "unknown");
        assert_eq!(classify_product_status(true, 0, Some("TO_SUPPLY")), "on_sale");
        assert_eq!(classify_product_status(false, 0, Some("REMOVED_FROM_SALE")), "off_sale");
        assert_eq!(classify_product_status(false, 0, Some("UNKNOWN")), "pending");
        let zero_stock_ready_product = json!({"statuses":{"status":"ready_to_sell"}});
        assert!(ready_to_sell(&zero_stock_ready_product));
        assert_eq!(classify_product_status(ready_to_sell(&zero_stock_ready_product), 0, Some("UNKNOWN")), "on_sale");
        assert_eq!(decimal_to_minor("12.34"), Some(1234));
    }
    #[test] fn image_path_rejects_unsafe_product_ids_and_non_http_urls() { let root=std::env::temp_dir().join("sellyond-image-test"); assert!(download_image("file:///etc/passwd",&root,"safe").is_err()); assert!(download_image("http://127.0.0.1/",&root,"safe").is_err()); assert!(download_image("http://localhost/",&root,"safe").is_err()); for blocked in ["192.0.2.1","192.0.2.1","192.0.2.1","169.254.169.254","100.64.0.1","0.0.0.0","224.0.0.1","::1","::","ff02::1","fc00::1","fe80::1","::ffff:8.8.8.8"] { assert!(!is_public_ip(blocked.parse().unwrap()),"{blocked}"); } assert!(is_public_ip("8.8.8.8".parse().unwrap())); }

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
    fn accepted_image_download_is_cached_without_changing_source_urls() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let image = vec![137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0];
        let response_image = image.clone();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 1024];
            let _ = stream.read(&mut request);
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", response_image.len()).unwrap();
            stream.write_all(&response_image).unwrap();
        });
        let directory = tempfile::tempdir().unwrap();
        let path = download_image_test_local_host(&format!("http://{address}/synthetic.png"), directory.path(), "synthetic-image").unwrap();
        assert_eq!(fs::read(path).unwrap(), image);
        server.join().unwrap();
    }

    #[test]
    fn product_pages_stop_on_empty_or_unchanged_response_cursor() {
        for unchanged in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let expected_requests = 2;
            let server = std::thread::spawn(move || {
                for request_index in 0..expected_requests {
                    let (mut stream, _) = listener.accept().unwrap();
                    let mut request = [0_u8; 2048];
                    let size = stream.read(&mut request).unwrap_or(0);
                    let request_text = String::from_utf8_lossy(&request[..size]).to_lowercase();
                    let archived = request_text.contains("\"visibility\":\"archived\"");
                    let body = if unchanged {
                        if request_index == 0 { r#"{"result":{"items":[{"product_id":1}],"last_id":"same"}}"# } else { r#"{"result":{"items":[{"product_id":1}],"last_id":"same"}}"# }
                    } else if archived { r#"{"result":{"items":[{"product_id":2}],"last_id":""}}"# } else { r#"{"result":{"items":[{"product_id":1}],"last_id":""}}"# };
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                }
            });
            let client = OzonClient::new(&format!("http://{address}"), "client", "key").unwrap();
            if unchanged {
                assert!(client.product_pages().unwrap_err().contains("分页游标重复或未前进"));
            } else {
                let (items, page_count) = client.product_pages().unwrap();
                assert_eq!(items.len(), expected_requests);
                assert_eq!(page_count, expected_requests);
                assert_eq!(items[0].1, "ALL");
                assert_eq!(items[1].1, "ARCHIVED");
            }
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
    fn product_list_mapping_error_contains_phase_visibility_page_and_field() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 2048];
            let _ = stream.read(&mut request);
            let body = r#"{"result":{"last_id":""}}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let client = OzonClient::new(&format!("http://{address}"), "client", "secret").unwrap();
        let error = client.product_pages().unwrap_err();
        assert!(error.contains("phase=products_list visibility=ALL page=1 field=result.items"), "{error}");
        server.join().unwrap();
    }

    #[test]
    fn product_info_accepts_official_empty_items_and_preserves_request_contract() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut chunk = [0_u8; 2048];
            loop {
                let size = stream.read(&mut chunk).unwrap_or(0);
                if size == 0 { break; }
                request.extend_from_slice(&chunk[..size]);
                if let Some(header_end) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                    let text = String::from_utf8_lossy(&request[..header_end]).to_lowercase();
                    let length = text.lines().find_map(|line| line.strip_prefix("content-length:").and_then(|value| value.trim().parse::<usize>().ok())).unwrap_or(0);
                    if request.len() >= header_end + 4 + length { break; }
                }
            }
            assert!(String::from_utf8_lossy(&request).starts_with("POST /v3/product/info/list HTTP/1.1"));
            let header_end = request.windows(4).position(|window| window == b"\r\n\r\n").unwrap();
            let body: Value = serde_json::from_slice(&request[header_end + 4..]).unwrap();
            assert_eq!(body["product_id"], json!(["42"]));
            assert_eq!(body.as_object().unwrap().len(), 1);
            let body = r#"{"items":[]}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let client = OzonClient::new(&format!("http://{address}"), "client", "secret").unwrap();
        assert!(client.product_info(&["42".into()]).unwrap().is_empty());
        server.join().unwrap();
    }

    #[test]
    fn product_info_error_envelopes_report_shape_type_and_allowlisted_code_without_payload() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 2048];
            let _ = stream.read(&mut request);
            let body = r#"{"code":"INVALID_RESPONSE","message":"field rejected","items":{"sensitive":"do not store"}}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let client = OzonClient::new(&format!("http://{address}"), "client", "secret").unwrap();
        let error = client.product_info(&["42".into()]).unwrap_err();
        assert!(error.contains("HTTP 200") && error.contains("field=items expected=array actual=object"), "{error}");
        assert!(error.contains("top_keys=[code,items,message]") && error.contains("envelope_code=INVALID_RESPONSE") && error.contains("envelope_message=field rejected"), "{error}");
        assert!(!error.contains("sensitive") && !error.contains("do not store"));
        server.join().unwrap();
    }

    #[test]
    fn successful_http_invalid_json_includes_status_and_serde_category_only() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 2048];
            let _ = stream.read(&mut request);
            let body = "{bad json; sensitive payload omitted}";
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let client = OzonClient::new(&format!("http://{address}"), "client", "secret").unwrap();
        let error = client.product_info(&["42".into()]).unwrap_err();
        assert!(error.contains("stage=response_json_decode") && error.contains("HTTP 200") && error.contains("category=syntax") && error.contains("line=") && error.contains("column="), "{error}");
        assert!(error.contains("content_encoding=absent") && error.contains("bytes_read=") && error.contains("elapsed_ms="), "{error}");
        assert!(!error.contains("sensitive payload"));
        server.join().unwrap();
    }

    #[test]
    fn whole_sync_deadline_is_checked_before_request_work() {
        let mut client = OzonClient::new("http://127.0.0.1:9", "client", "secret").unwrap();
        client.deadline = Instant::now() - Duration::from_millis(1);
        assert!(client.post("/v3/product/list", &json!({})).unwrap_err().contains("phase=/v3/product/list"));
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
    fn not_found_error_includes_method_path_reason_and_hides_credentials() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 2048];
            let size = stream.read(&mut request).unwrap();
            let request = String::from_utf8_lossy(&request[..size]);
            assert!(request.starts_with("POST /v3/product/list HTTP/1.1"));
            assert!(request.to_ascii_lowercase().contains("client-id: id-secret"));
            assert!(request.to_ascii_lowercase().contains("api-key: key-secret"));
            let body = r#"{"code":"ENDPOINT_MISSING","message":"Authorization: Bearer key-secret Client-Id: id-secret route missing"}"#;
            write!(stream, "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let client = OzonClient::new(&format!("http://{address}"), "id-secret", "key-secret").unwrap();
        let error = client.post("/v3/product/list", &json!({})).unwrap_err();
        assert!(error.contains("POST /v3/product/list · HTTP 404"), "{error}");
        assert!(error.contains("ENDPOINT_MISSING"), "{error}");
        assert!(error.contains("route missing"), "{error}");
        assert!(!error.contains("id-secret") && !error.contains("key-secret"), "{error}");
        server.join().unwrap();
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
        let order_calls_seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen_order_calls = order_calls_seen.clone();
        let server = std::thread::spawn(move || {
            let (mut order_calls, mut rating_calls) = (0, 0);
            while rating_calls < 4 {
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
                assert!(headers.contains("content-type: application/json"));
                let path = headers.lines().next().unwrap_or("").to_owned();
                assert!(path.starts_with("post /v4/posting/fbs/list ") || path.starts_with("post /v3/posting/fbs/get ") || path.starts_with("post /v3/product/list ") || path.starts_with("post /v3/product/info/list ") || path.starts_with("post /v5/product/info/prices ") || path.starts_with("post /v4/product/info/stocks ") || path.starts_with("post /v2/warehouse/list ") || path.starts_with("post /v2/product/info/stocks-by-warehouse/fbs ") || path.starts_with("post /v1/product/rating-by-sku "), "unexpected request: {path}");
                let (status, body) = if path.contains("/v4/posting/fbs/list") {
                    order_calls += 1;
                    seen_order_calls.store(order_calls, Ordering::Relaxed);
                    assert!(headers.contains("\"cursor\":\"\""));
                    assert!(headers.contains("\"limit\":100"));
                    assert!(headers.contains("\"legal_info\":false"));
                    let header_end = request.windows(4).position(|window| window == b"\r\n\r\n").unwrap();
                    let body = serde_json::from_slice::<Value>(&request[header_end + 4..]).unwrap();
                    let since = chrono::DateTime::parse_from_rfc3339(body.pointer("/filter/since").and_then(Value::as_str).unwrap()).unwrap();
                    let to = chrono::DateTime::parse_from_rfc3339(body.pointer("/filter/to").and_then(Value::as_str).unwrap()).unwrap();
                    assert!(to > since && to.signed_duration_since(since) <= chrono::Duration::days(90));
                    let postings = if order_calls == 1 { (0..2).map(|n| json!({"posting_number":format!("P-{n}"),"status":"awaiting_packaging","currency_code":"RUB","products":[{"quantity":1,"price":{"amount":"12.34","currency":"RUB"}}]})).collect::<Vec<_>>() } else { Vec::new() };
                    ("200 OK", json!({"postings":postings,"has_next":false,"cursor":""}).to_string())
                } else if path.contains("/v3/posting/fbs/get") {
                    let header_end = request.windows(4).position(|window| window == b"\r\n\r\n").unwrap();
                    let request_body = serde_json::from_slice::<Value>(&request[header_end + 4..]).unwrap();
                    assert!(request_body["with"]["financial_data"].as_bool()==Some(true));
                    ("200 OK", json!({"result":{"posting_number":request_body["posting_number"],"status":"awaiting_packaging","currency_code":"RUB","products":[{"quantity":1,"price":{"amount":"12.34","currency":"RUB"}}]}}).to_string())
                } else if path.contains("/v3/product/list") {
                    assert!(headers.contains("\"limit\":1000"));
                    let header_end = request.windows(4).position(|window| window == b"\r\n\r\n").unwrap();
                    let body = serde_json::from_slice::<Value>(&request[header_end + 4..]).unwrap();
                    let visibility = body.pointer("/filter/visibility").and_then(Value::as_str).unwrap();
                    let cursor = body.get("last_id").and_then(Value::as_str).unwrap_or_default();
                    let items = if visibility == "ARCHIVED" {
                        vec![json!({"product_id":20,"offer_id":"SYN-20","sku":70020,"visibility":"ARCHIVED"})]
                    } else if cursor == "cursor-a" {
                        seen_cursor.store(true, Ordering::Relaxed);
                        vec![json!({"product_id":19,"offer_id":"SYN-19","sku":70019,"visibility":"REMOVED_FROM_SALE"})]
                    } else if cursor == "cursor-b" {
                        Vec::new()
                    } else {
                        assert_eq!(visibility, "ALL");
                        vec![json!({"product_id":17,"offer_id":"SYN-17","sku":70017,"visibility":"TO_SUPPLY"}), json!({"product_id":18,"offer_id":"SYN-18","sku":70018,"visibility":"IN_SALE"})]
                    };
                    let last_id = if visibility == "ARCHIVED" || cursor == "cursor-b" { "" } else if cursor == "cursor-a" { "cursor-b" } else { "cursor-a" };
                    ("200 OK", json!({"result":{"items":items,"last_id":last_id}}).to_string())
                } else if path.contains("/v3/product/info/list") {
                    let header_end = request.windows(4).position(|window| window == b"\r\n\r\n").unwrap();
                    let body = serde_json::from_slice::<Value>(&request[header_end + 4..]).unwrap();
                    let ids = body["product_id"].as_array().unwrap();
                    let items = ids.iter().map(|id| { let id = numeric_id(id).unwrap(); let archived = id == "20"; let removed = id == "19"; json!({"id":id,"name":format!("Synthetic {id}"),"created_at":"2025-03-04T05:06:07+03:00","primary_image":[format!("https://127.0.0.1/{id}.jpg")],"images":[format!("https://127.0.0.1/{id}.jpg"),format!("https://127.0.0.1/{id}-2.jpg")],"is_archived":archived,"statuses":{"status":if archived || removed { "unknown" } else { "ready_to_sell" }},"volume_weight":1.25,"visibility_details":{"has_price":true,"has_stock":!archived && !removed}}) }).collect::<Vec<_>>();
                    ("200 OK", json!({"items":items}).to_string())
                } else if path.contains("/v5/product/info/prices") {
                    assert!(headers.contains("\"visibility\":\"all\""));
                    let header_end = request.windows(4).position(|window| window == b"\r\n\r\n").unwrap();
                    let body = serde_json::from_slice::<Value>(&request[header_end + 4..]).unwrap();
                    let ids = body.pointer("/filter/product_id").and_then(Value::as_array).unwrap();
                    let items = ids.iter().filter_map(|id| { let id = numeric_id(id).unwrap(); if id == "20" { None } else if id == "18" { Some(json!({"product_id":id,"price":{"price":"0.00","marketing_seller_price":"0.00","min_price":"0.00","currency_code":"RUB"}})) } else { Some(json!({"product_id":id,"price":{"price":"12.34","marketing_seller_price":"11.99","min_price":"10.00","currency_code":"RUB"}})) } }).collect::<Vec<_>>();
                    ("200 OK", json!({"items":items,"cursor":""}).to_string())
                } else if path.contains("/v4/product/info/stocks") {
                    assert!(headers.contains("\"limit\":1000"));
                    let header_end = request.windows(4).position(|window| window == b"\r\n\r\n").unwrap();
                    let body = serde_json::from_slice::<Value>(&request[header_end + 4..]).unwrap();
                    let ids = body.pointer("/filter/product_id").and_then(Value::as_array).unwrap();
                    let items = ids.iter().filter_map(|id| { let id = numeric_id(id).unwrap(); if id == "20" { None } else { let (present,reserved) = if id == "17" { (1,1) } else { (3,1) }; Some(json!({"product_id":id,"stocks":[{"type":"fbs","present":present,"reserved":reserved}]})) } }).collect::<Vec<_>>();
                    ("200 OK", json!({"items":items,"cursor":""}).to_string())
                } else if path.contains("/v2/warehouse/list") {
                    ("200 OK", json!({"warehouses":[{"warehouse_id":91,"is_rfbs":true,"status":"created"}],"has_next":false,"cursor":""}).to_string())
                } else if path.contains("/v2/product/info/stocks-by-warehouse/fbs") {
                    let header_end = request.windows(4).position(|window| window == b"\r\n\r\n").unwrap();
                    let body = serde_json::from_slice::<Value>(&request[header_end + 4..]).unwrap();
                    let skus = body["sku"].as_array().unwrap();
                    let products = skus.iter().map(|sku| json!({"sku":sku,"warehouse_id":91,"present":5,"reserved":1,"free_stock":4})).collect::<Vec<_>>();
                    ("200 OK", json!({"products":products,"has_next":false,"cursor":""}).to_string())
                } else if path.contains("/v1/product/rating-by-sku") {
                    rating_calls += 1;
                    let header_end = request.windows(4).position(|window| window == b"\r\n\r\n").unwrap();
                    let body = serde_json::from_slice::<Value>(&request[header_end + 4..]).unwrap();
                    let products = body["skus"].as_array().unwrap().iter().map(|sku| json!({"sku":sku,"rating":87})).collect::<Vec<_>>();
                    ("200 OK", json!({"products":products}).to_string())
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
        let media_root = directory.path().join("media");
        let value = sync(&db, &config, &media_root, Some(&root)).unwrap();
        assert!(!value.to_string().contains("local-secret"));
        let order_calls_before_product_sync = order_calls_seen.load(Ordering::Relaxed);
        db.execute(r#"UPDATE online_products SET price_minor=9999,currency='RUB',raw_json='{"list":{},"info":{},"price":{"price":"99.99","marketing_seller_price":"88.88","min_price":"77.77","currency_code":"RUB"},"stocks":[]}' WHERE organization_id='local' AND store_id='ozon' AND product_id='20'"#, &[]).unwrap();
        db.execute("UPDATE online_products SET price_minor=9999,currency='RUB' WHERE organization_id='local' AND store_id='ozon' AND product_id='18'", &[]).unwrap();
        db.execute("CREATE TRIGGER reject_synthetic_product_18 BEFORE INSERT ON online_products WHEN NEW.product_id='18' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END", &[]).unwrap();
        let partial_failure = sync_products(&db, &config, &media_root, Some(&root)).unwrap_err();
        assert!(partial_failure.contains("phase=products_upsert product_id=18"), "{partial_failure}");
        let (partial_count, failed_status, failure_event_count): (i64,String,i64) = db.with_connection(|connection| Ok((
            connection.query_row("SELECT count(*) FROM online_products WHERE organization_id='local'", [], |row| row.get(0))?,
            connection.query_row("SELECT status FROM sync_state WHERE organization_id='local' AND source='ozon_products'", [], |row| row.get(0))?,
            connection.query_row("SELECT count(*) FROM sync_events WHERE organization_id='local' AND source='ozon_products' AND event_type='failed'", [], |row| row.get(0))?,
        ))).unwrap();
        assert_eq!((partial_count,failed_status.as_str(),failure_event_count),(4,"failed",1),"first rows may remain committed while the full source reports failure");
        db.execute("DROP TRIGGER reject_synthetic_product_18", &[]).unwrap();
        let value = sync_products(&db, &config, &media_root, Some(&root)).unwrap();
        assert!(!value.to_string().contains("local-secret"));
        assert_eq!(value["pageCount"], 3, "商品同步应覆盖 ALL 的两页及 ARCHIVED 的一页");
        assert_eq!(order_calls_seen.load(Ordering::Relaxed), order_calls_before_product_sync, "商品同步不得调用订单 endpoint");
        let value = sync(&db, &config, &media_root, Some(&root)).unwrap();
        assert!(!value.to_string().contains("local-secret"));
        server.join().unwrap();
        assert!(secrets_seen.load(Ordering::Relaxed));
        assert!(cursor_seen.load(Ordering::Relaxed));
        let (count, status, stock, image, created_at): (i64, String, i64, Option<String>, Option<String>) = db.with_connection(|c| c.query_row(
            "SELECT (SELECT count(*) FROM online_products WHERE organization_id='local'),status,stock,image_path,source_created_at FROM online_products WHERE organization_id='local' AND product_id='17'",
            [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))).unwrap();
        assert_eq!((count,status,stock,image,created_at), (4,"on_sale".into(),0,None,Some("2025-03-04T02:06:07.000Z".into())));
        let (named, priced, currency, sku, image_url, marketing, rfbs): (i64,i64,i64,i64,i64,i64,i64) = db.with_connection(|c| c.query_row(
            "SELECT count(*),sum(price_minor=1234),sum(currency='RUB'),sum(CAST(json_extract(raw_json,'$.list.sku') AS TEXT) IS NOT NULL),sum(main_image_url IS NOT NULL),sum(CAST(json_extract(raw_json,'$.price.marketing_seller_price') AS TEXT)='11.99'),sum(CAST(json_extract(raw_json,'$.rfbs_stock') AS TEXT)='4') FROM online_products WHERE organization_id='local'",
            [], |r| Ok((r.get(0)?,r.get::<_,Option<i64>>(1)?.unwrap_or(0),r.get::<_,Option<i64>>(2)?.unwrap_or(0),r.get::<_,Option<i64>>(3)?.unwrap_or(0),r.get::<_,Option<i64>>(4)?.unwrap_or(0),r.get::<_,Option<i64>>(5)?.unwrap_or(0),r.get::<_,Option<i64>>(6)?.unwrap_or(0))))).unwrap();
        assert_eq!((named,priced,currency,sku,image_url,marketing,rfbs),(4,2,4,4,4,2,4));
        let (content_ratings, on_sale_ready): (i64,i64) = db.with_connection(|c| c.query_row(
            "SELECT sum(CAST(json_extract(raw_json,'$.content_rating') AS INTEGER)=87),sum(status='on_sale' AND ready_to_sell=1 AND stock=0) FROM online_products WHERE organization_id='local'",
            [], |r| Ok((r.get::<_,Option<i64>>(0)?.unwrap_or(0),r.get::<_,Option<i64>>(1)?.unwrap_or(0))))).unwrap();
        assert_eq!((content_ratings,on_sale_ready),(4,1));
        let archived_price: (Option<i64>, Option<String>, i64) = db.with_connection(|c| c.query_row(
            "SELECT price_minor,currency,stock FROM online_products WHERE organization_id='local' AND store_id='ozon' AND product_id='20'",
            [], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)))).unwrap();
        assert_eq!(archived_price, (Some(9999), Some("RUB".into()), 0), "ARCHIVED 缺价/缺库存响应不应擦除已保存价格，库存按归档状态记零");
        let archived_price_details: (Option<String>, Option<String>) = db.with_connection(|c| c.query_row(
            "SELECT CAST(json_extract(raw_json,'$.price.marketing_seller_price') AS TEXT),CAST(json_extract(raw_json,'$.price.min_price') AS TEXT) FROM online_products WHERE organization_id='local' AND store_id='ozon' AND product_id='20'",
            [], |row| Ok((row.get(0)?,row.get(1)?)))).unwrap();
        assert_eq!(archived_price_details, (Some("88.88".into()), Some("77.77".into())), "缺失价格对象应保留已有营销价和最低价快照");
        let explicit_zero_price: Option<i64> = db.with_connection(|c| c.query_row(
            "SELECT price_minor FROM online_products WHERE organization_id='local' AND store_id='ozon' AND product_id='18'",
            [], |row| row.get(0))).unwrap();
        assert_eq!(explicit_zero_price, Some(0), "API 明确返回零值时不得按缺字段处理");
        let (listed, archived, removed_not_sale): (i64, i64, i64) = db.with_connection(|c| c.query_row(
            "SELECT (SELECT count(*) FROM online_products WHERE organization_id='local' AND status='on_sale'),(SELECT count(*) FROM online_products WHERE organization_id='local' AND status='off_sale'),(SELECT count(*) FROM online_products WHERE organization_id='local' AND product_id IN ('19','20') AND status<>'on_sale')",
            [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)))).unwrap();
        assert_eq!((listed, archived, removed_not_sale), (2, 2, 2));
        let (order_count, priced_orders, order_currency, item_count, priced_items, item_currency): (i64,i64,i64,i64,i64,i64) = db.with_connection(|c| c.query_row(
            "SELECT (SELECT count(*) FROM channel_order_postings WHERE organization_id='local'),(SELECT count(*) FROM channel_order_postings WHERE organization_id='local' AND products_amount_minor=1234),(SELECT count(*) FROM channel_order_postings WHERE organization_id='local' AND currency_code='RUB'),(SELECT count(*) FROM channel_order_items WHERE organization_id='local'),(SELECT count(*) FROM channel_order_items WHERE organization_id='local' AND unit_price_minor=1234),(SELECT count(*) FROM channel_order_items WHERE organization_id='local' AND currency_code='RUB')",
            [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?)))).unwrap();
        assert_eq!((order_count,priced_orders,order_currency,item_count,priced_items,item_currency),(2,2,2,2,2,2));
        let failures: i64 = db.with_connection(|c| c.query_row("SELECT count(*) FROM sync_events WHERE organization_id='local' AND source='ozon' AND event_type='succeeded'", [], |r| r.get(0))).unwrap();
        assert_eq!(failures, 2);
        let state_matrix: Vec<(String, String)> = db.with_connection(|connection| {
            let mut query = connection.prepare("SELECT source,status FROM sync_state WHERE organization_id='local' ORDER BY source")?;
            let rows = query.query_map([], |row| Ok((row.get(0)?,row.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        }).unwrap();
        assert_eq!(state_matrix, vec![("ozon".into(),"succeeded".into()),("ozon_orders".into(),"succeeded".into()),("ozon_products".into(),"succeeded".into())]);
    }

    #[test]
    fn download_image_cache_hit_makes_zero_http_requests() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let directory = tempfile::tempdir().unwrap();
        let digest = Sha256::digest("cached-product".as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>();
        let cached_file = directory.path().join(format!("{digest}.png"));
        fs::write(&cached_file, b"cached-bytes").unwrap();
        let resolved = download_image_test_local_host(&format!("http://{address}/should-not-hit.png"), directory.path(), "cached-product").unwrap();
        assert_eq!(resolved, cached_file.canonicalize().unwrap());
        assert!(listener.accept().is_err(), "cached image must not issue an HTTP request");
    }

    #[test]
    fn rate_limit_429_retries_with_backoff_and_succeeds() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hits_server = hits.clone();
        let server = std::thread::spawn(move || {
            for attempt in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0_u8; 2048];
                let _ = stream.read(&mut request);
                hits_server.fetch_add(1, Ordering::Relaxed);
                if attempt == 0 {
                    let body = r#"{"code":"RATE_LIMIT","message":"slow down"}"#;
                    write!(stream, "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 0\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                } else {
                    let body = r#"{"result":{"items":[],"last_id":""}}"#;
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                }
            }
        });
        let client = OzonClient::new(&format!("http://{address}"), "client", "secret").unwrap();
        let response = client.post("/v3/product/list", &json!({})).unwrap();
        server.join().unwrap();
        assert_eq!(hits.load(Ordering::Relaxed), 2);
        assert_eq!(response.pointer("/result/items").and_then(Value::as_array).unwrap().len(), 0);
        assert_eq!(retry_delay(StatusCode::TOO_MANY_REQUESTS, 0, Some("2")), Duration::from_secs(2));
        assert_eq!(retry_delay(StatusCode::TOO_MANY_REQUESTS, 0, Some("99")), Duration::from_secs(5));
        assert_eq!(retry_delay(StatusCode::TOO_MANY_REQUESTS, 1, Some("invalid")), Duration::from_millis(500));
    }

    #[test]
    fn recover_stale_sync_state_marks_running_failed_and_keeps_last_success() {
        let db = Database::open(":memory:").unwrap();
        db.execute("INSERT INTO sync_state(organization_id,source,status,started_at,finished_at,last_success_at) VALUES('local','ozon','running','2026-12-31T06:58:00Z',NULL,'2026-12-31T05:00:00Z'),('local','ozon_products','succeeded','2026-12-31T04:00:00Z','2026-12-31T04:05:00Z','2026-12-31T04:05:00Z')", &[]).unwrap();
        let recovered = recover_stale_sync_state_with_active_run(&db, false).unwrap();
        assert_eq!(recovered, 1);
        let (status, finished_at, last_success_at, error_code): (String, Option<String>, Option<String>, Option<String>) = db.with_connection(|c| {
            c.query_row("SELECT status,finished_at,last_success_at,error_code FROM sync_state WHERE organization_id='local' AND source='ozon'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        }).unwrap();
        assert_eq!(status, "failed");
        assert!(finished_at.is_some());
        assert_eq!(last_success_at.as_deref(), Some("2026-12-31T05:00:00Z"));
        assert_eq!(error_code.as_deref(), Some("interrupted_by_restart"));
        let other_status: String = db.with_connection(|c| c.query_row("SELECT status FROM sync_state WHERE organization_id='local' AND source='ozon_products'", [], |r| r.get(0))).unwrap();
        assert_eq!(other_status, "succeeded");
    }

    #[test]
    fn reopened_database_recovers_v9_running_rows_before_a_new_run_and_preserves_events() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("restart.sqlite3");
        {
            let db = Database::open(&path).unwrap();
            db.execute("INSERT INTO sync_state(organization_id,source,status,started_at,last_success_at,error_code) VALUES('local','ozon_products','running','2027-01-01T04:26:27Z','2026-12-29T12:00:00Z','old_code')", &[]).unwrap();
            db.execute("INSERT INTO sync_events(id,organization_id,source,event_type,occurred_at,details_json) VALUES('old-failure','local','ozon_products','failed','2026-12-29T12:00:00Z','{}')", &[]).unwrap();
        }
        let reopened = Database::open(&path).unwrap();
        assert_eq!(recover_stale_sync_state_with_active_run(&reopened, false).unwrap(), 1);
        let recovered: (String, Option<String>, Option<String>, Option<String>) = reopened.with_connection(|connection| {
            connection.query_row("SELECT status,finished_at,last_success_at,error_code FROM sync_state WHERE organization_id='local' AND source='ozon_products'", [], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)))
        }).unwrap();
        assert_eq!(recovered.0, "failed");
        assert!(recovered.1.is_some());
        assert_eq!(recovered.2.as_deref(), Some("2026-12-29T12:00:00Z"));
        assert_eq!(recovered.3.as_deref(), Some("interrupted_by_restart"));
        let events: i64 = reopened.with_connection(|connection| connection.query_row("SELECT count(*) FROM sync_events WHERE organization_id='local' AND source='ozon_products'", [], |row| row.get(0))).unwrap();
        assert_eq!(events, 2, "recovery appends an event and retains history");
        start_sync_state(&reopened, "ozon_products").unwrap();
        let (status, error, error_code): (String, Option<String>, Option<String>) = reopened.with_connection(|connection| connection.query_row("SELECT status,error,error_code FROM sync_state WHERE organization_id='local' AND source='ozon_products'", [], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)))).unwrap();
        assert_eq!(status, "running");
        assert_eq!(error, None);
        assert_eq!(error_code, None);
    }

    #[test]
    fn startup_recovery_does_not_reap_an_active_process_run() {
        let db = Database::open(":memory:").unwrap();
        db.execute("INSERT INTO sync_state(organization_id,source,status,started_at) VALUES('local','ozon_orders','running','2027-01-01T04:26:27Z')", &[]).unwrap();
        assert_eq!(recover_stale_sync_state_with_active_run(&db, true).unwrap(), 0);
        let status: String = db.with_connection(|connection| connection.query_row("SELECT status FROM sync_state WHERE organization_id='local' AND source='ozon_orders'", [], |row| row.get(0))).unwrap();
        assert_eq!(status, "running");
    }

    #[test]
    fn persisted_failures_are_redacted_bounded_and_cleared_without_deleting_history() {
        let db = Database::open(":memory:").unwrap();
        let config = AppConfig { ozon_client_id: Some("client-123456".into()), ozon_api_key: Some("api-secret-987654".into()), ..AppConfig::default() };
        let raw = format!("phase=product_info POST https://api.example.test/v1 Authorization: Bearer api-secret-987654 Authorization: Bearer unknown-bearer Client-Id=client-123456 api key: unknown-key token: hidden-one token: hidden-two {}", "detail".repeat(400));
        let returned = persist_sync_command_failure(&db, "ozon_products", Some(&config), &raw);
        assert!(returned.chars().count() <= MAX_SYNC_ERROR_CHARS);
        assert!(!returned.contains("api-secret-987654") && !returned.contains("client-123456"));
        assert!(!returned.contains("unknown-key") && !returned.contains("hidden-one") && !returned.contains("hidden-two") && !returned.contains("unknown-bearer"));
        let (status, code, error, event_message): (String, Option<String>, Option<String>, Option<String>) = db.with_connection(|connection| Ok((
            connection.query_row("SELECT status FROM sync_state WHERE organization_id='local' AND source='ozon_products'", [], |row| row.get(0))?,
            connection.query_row("SELECT error_code FROM sync_state WHERE organization_id='local' AND source='ozon_products'", [], |row| row.get(0))?,
            connection.query_row("SELECT error FROM sync_state WHERE organization_id='local' AND source='ozon_products'", [], |row| row.get(0))?,
            connection.query_row("SELECT message FROM sync_events WHERE organization_id='local' AND source='ozon_products' AND event_type='failed'", [], |row| row.get(0))?,
        ))).unwrap();
        assert_eq!(status, "failed");
        assert_eq!(code.as_deref(), Some("sync_failed"));
        assert_eq!(error.as_deref(), Some(returned.as_str()));
        assert_eq!(event_message.as_deref(), Some(returned.as_str()));

        start_sync_state(&db, "ozon_products").unwrap();
        finish_sync_state(&db, "ozon_products", true, None).unwrap();
        let (status, code, error, event_count): (String, Option<String>, Option<String>, i64) = db.with_connection(|connection| Ok((
            connection.query_row("SELECT status FROM sync_state WHERE organization_id='local' AND source='ozon_products'", [], |row| row.get(0))?,
            connection.query_row("SELECT error_code FROM sync_state WHERE organization_id='local' AND source='ozon_products'", [], |row| row.get(0))?,
            connection.query_row("SELECT error FROM sync_state WHERE organization_id='local' AND source='ozon_products'", [], |row| row.get(0))?,
            connection.query_row("SELECT count(*) FROM sync_events WHERE organization_id='local' AND source='ozon_products'", [], |row| row.get(0))?,
        ))).unwrap();
        assert_eq!(status, "succeeded");
        assert_eq!(code, None);
        assert_eq!(error, None);
        assert_eq!(event_count, 2, "successful retry keeps the previous failure event");
    }

    #[test]
    fn aggregate_sync_keeps_parent_failed_when_a_child_fails() {
        let db = Database::open(":memory:").unwrap();
        let config = AppConfig { ozon_client_id: Some("client".into()), ozon_api_key: Some("secret".into()), ..AppConfig::default() };
        start_sync_state(&db, "ozon_orders").unwrap();
        start_sync_state(&db, "ozon_products").unwrap();
        let orders = finish_child_sync(&db, "ozon_orders", &config, Ok(111));
        let products = finish_child_sync::<usize>(&db, "ozon_products", &config, Err("phase=products_list HTTP 503".into()));
        assert!(orders.is_ok());
        assert!(products.is_err());
        finish_sync_state(&db, "ozon", false, Some("Ozon 商品同步未完成")).unwrap();
        let states: Vec<(String, String)> = db.with_connection(|connection| {
            let mut statement = connection.prepare("SELECT source,status FROM sync_state WHERE organization_id='local' ORDER BY source")?;
            let rows = statement.query_map([], |row| Ok((row.get(0)?,row.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        }).unwrap();
        assert_eq!(states, vec![("ozon".into(),"failed".into()),("ozon_orders".into(),"succeeded".into()),("ozon_products".into(),"failed".into())]);
    }

    #[test]
    fn single_flight_guard_blocks_concurrent_sync_and_releases_on_error() {
        let directory = tempfile::tempdir().unwrap();
        let db = Database::open(directory.path().join("single-flight.sqlite3")).unwrap();
        let config = AppConfig { ozon_client_id: Some("client".into()), ozon_api_key: Some("secret".into()), ..AppConfig::default() };
        let flag = AtomicBool::new(true);
        let blocked = sync_operation_with_guard(&flag, &db, &config, directory.path(), Some("http://127.0.0.1:9"), "ozon_products", |_, _, _, _| Ok(json!({})));
        assert!(blocked.unwrap_err().contains("rejected_because_previous_running"));
        let state_count: i64 = db.with_connection(|c| c.query_row("SELECT count(*) FROM sync_state", [], |r| r.get(0))).unwrap();
        assert_eq!(state_count, 0, "blocked duplicate sync must not overwrite sync_state");
        let rejected_events: i64 = db.with_connection(|c| c.query_row("SELECT count(*) FROM sync_events WHERE organization_id='local' AND source='ozon_products' AND event_type='rejected_because_previous_running'", [], |r| r.get(0))).unwrap();
        assert_eq!(rejected_events, 1);
        db.execute("CREATE TRIGGER reject_rejection_event BEFORE INSERT ON sync_events WHEN NEW.event_type='rejected_because_previous_running' BEGIN SELECT RAISE(ABORT,'synthetic event failure'); END", &[]).unwrap();
        let unrecorded = sync_operation_with_guard(&flag, &db, &config, directory.path(), Some("http://127.0.0.1:9"), "ozon_products", |_, _, _, _| Ok(json!({})));
        assert!(unrecorded.unwrap_err().contains("拒绝事件失败"));
        assert!(flag.load(Ordering::Acquire), "a rejected request must not take or release another run's single-flight lock");
        db.execute("DROP TRIGGER reject_rejection_event", &[]).unwrap();

        flag.store(false, Ordering::Release);
        let failed = sync_operation_with_guard(&flag, &db, &config, directory.path(), Some("http://127.0.0.1:9"), "ozon_products", |_, _, _, _| Err("boom".into()));
        assert_eq!(failed.unwrap_err(), "boom");
        assert!(!flag.load(Ordering::Acquire), "guard must release after error");
        let (status, finished_at): (String, Option<String>) = db.with_connection(|c| c.query_row("SELECT status,finished_at FROM sync_state WHERE organization_id='local' AND source='ozon_products'", [], |r| Ok((r.get(0)?, r.get(1)?)))).unwrap();
        assert_eq!(status, "failed");
        assert!(finished_at.is_some());
    }

    #[test]
    fn product_info_247_ids_are_bounded_and_large_bodies_parse() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let mut batch_sizes = Vec::new();
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 4096];
                loop {
                    let count = stream.read(&mut buffer).unwrap();
                    if count == 0 { break; }
                    request.extend_from_slice(&buffer[..count]);
                    if request.windows(4).any(|window| window == b"\r\n\r\n") {
                        let head_end = request.windows(4).position(|window| window == b"\r\n\r\n").unwrap() + 4;
                        let headers = String::from_utf8_lossy(&request[..head_end]).to_ascii_lowercase();
                        let length = headers.lines().find_map(|line| line.strip_prefix("content-length: ").and_then(|value| value.trim().parse::<usize>().ok())).unwrap_or(0);
                        if request.len() >= head_end + length { break; }
                    }
                }
                let head_end = request.windows(4).position(|window| window == b"\r\n\r\n").unwrap() + 4;
                let body = &request[head_end..];
                let parsed: Value = serde_json::from_slice(body).unwrap();
                let ids = parsed.get("product_id").and_then(Value::as_array).unwrap();
                batch_sizes.push(ids.len());
                let mut items = Vec::with_capacity(ids.len());
                for id in ids { items.push(json!({"id":id,"name":"x".repeat(2048)})); }
                let response = serde_json::to_vec(&json!({"items":items})).unwrap();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", response.len()).unwrap();
                stream.write_all(&response).unwrap();
            }
            batch_sizes
        });
        let client = OzonClient::new(&format!("http://{address}"), "synthetic-client", "synthetic-key").unwrap();
        let ids = (1..=247).map(|id| id.to_string()).collect::<Vec<_>>();
        let details = client.product_info(&ids).unwrap();
        assert_eq!(details.len(), 247);
        assert_eq!(server.join().unwrap(), vec![100, 100, 47]);
    }

    #[test]
    fn truncated_200_body_is_classified_and_retried_once_without_body_text() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut first, _) = listener.accept().unwrap();
            first.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut request = [0_u8; 2048];
            let _ = first.read(&mut request);
            write!(first, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 200\r\nContent-Encoding: identity\r\nConnection: close\r\n\r\n{{\"partial\":").unwrap();
            first.flush().unwrap();
            drop(first);
            let (mut second, _) = listener.accept().unwrap();
            second.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let _ = second.read(&mut request);
            let body = br#"{"ok":true}"#;
            write!(second, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).unwrap();
            second.write_all(body).unwrap();
        });
        let client = OzonClient::new_with_timeout(&format!("http://{address}"), "synthetic-client", "synthetic-key", Duration::from_secs(1)).unwrap();
        assert_eq!(client.post("/v3/product/info/list", &json!({})).unwrap(), json!({"ok":true}));
        server.join().unwrap();
    }

    #[test]
    fn exhausted_body_retry_persists_transport_metadata_without_partial_content() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut request = [0_u8; 2048];
                let _ = stream.read(&mut request);
                let partial = b"private-partial-body-never-persist";
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 200\r\nContent-Encoding: identity\r\nConnection: close\r\n\r\n").unwrap();
                stream.write_all(partial).unwrap();
                stream.flush().unwrap();
            }
        });
        let client = OzonClient::new_with_timeout(&format!("http://{address}"), "synthetic-client", "synthetic-key", Duration::from_secs(2)).unwrap();
        let error = client.post("/v3/product/info/list", &json!({})).unwrap_err();
        assert!(error.contains("stage=response_body_read"), "{error}");
        assert!(error.contains("HTTP 200") && error.contains("content_length=200"), "{error}");
        assert!(error.contains("content_encoding=identity") && error.contains("bytes_read=") && error.contains("elapsed_ms="), "{error}");
        assert!(!error.contains("private-partial-body-never-persist"), "{error}");
        server.join().unwrap();
    }

    #[test]
    fn stalled_200_body_expires_request_timeout_and_is_retried_once() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut request = [0_u8; 2048];
                let _ = stream.read(&mut request);
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 20\r\nConnection: close\r\n\r\n").unwrap();
                stream.flush().unwrap();
                std::thread::sleep(Duration::from_millis(180));
                let _ = stream.write_all(b"{{\"ok\":true}}");
            }
        });
        let client = OzonClient::new_with_timeout(&format!("http://{address}"), "synthetic-client", "synthetic-key", Duration::from_millis(80)).unwrap();
        let error = client.post("/v3/product/info/list", &json!({})).unwrap_err();
        assert!(error.contains("stage=response_body_read"), "{error}");
        assert!(error.contains("category=timeout") || error.contains("io_kind=timed_out"), "{error}");
        assert!(error.contains("content_length=20") && error.contains("elapsed_ms="), "{error}");
        server.join().unwrap();
    }

    #[test]
    fn invalid_json_and_declared_encoding_are_reported_as_parse_not_body_transport() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut request = [0_u8; 2048];
            let _ = stream.read(&mut request);
            let body = b"not-json";
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).unwrap();
            stream.write_all(body).unwrap();
        });
        let client = OzonClient::new(&format!("http://{address}"), "synthetic-client", "synthetic-key").unwrap();
        let error = client.post("/v3/product/info/list", &json!({})).unwrap_err();
        assert!(error.contains("stage=response_json_decode"), "{error}");
        assert!(error.contains("content_encoding=gzip"), "{error}");
        assert!(!error.contains("body_transport"), "{error}");
        server.join().unwrap();
    }
}
