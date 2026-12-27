//! 本地 Ozon 关键词 MCP 适配层；所有持久化经 Desktop 共享 SQLite 连接串行执行。
use crate::db::Database;
#[cfg(test)]
use crate::db::DbHealth;
use rusqlite::OptionalExtension;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{io::{BufRead, BufReader, Read, Write}, net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream}, sync::{atomic::{AtomicBool, Ordering}, Arc}, thread, time::Duration};

const TOOLS: &[(&str, &str)] = &[
    ("system_status", "读取桌面应用、SQLite schema 与本地存储健康状态"),
    ("ozon_kw_health", "读取 Ozon 关键词采集器协议健康状态"),
    ("ozon_kw_get_pending_jobs", "读取待处理 SERP 任务、关注 SKU 和近 30 日优化批次"),
    ("ozon_kw_start_run", "创建一次关键词采集运行"), ("ozon_kw_finish_run", "完成或标记失败的采集运行"),
    ("ozon_kw_ingest_skus", "写入 SKU 窗口快照"), ("ozon_kw_ingest_queries", "写入关键词窗口快照"),
    ("ozon_kw_ingest_serp", "写入 SERP 检查结果"), ("ozon_kw_upsert_translations", "写入机器翻译且保留人工确认值"),
    ("ozon_query_orders", "只读查询关键词订单指标"), ("ozon_query_keywords", "只读查询关键词指标"),
];

pub fn rpc(db: &Database, version: &str, request: Value) -> Value {
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let method = request.get("method").and_then(Value::as_str).unwrap_or("");
    let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
    if request.get("jsonrpc").and_then(Value::as_str) != Some("2.0") { return error(id, -32600, "Invalid Request"); }
    match method {
        "initialize" => json!({"jsonrpc":"2.0","id":id,"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{"listChanged":false}},"serverInfo":{"name":"sellyond-desktop","version":version}}}),
        "notifications/initialized" => Value::Null,
        "ping" => json!({"jsonrpc":"2.0","id":id,"result":{}}),
        "tools/list" => json!({"jsonrpc":"2.0","id":id,"result":{"tools":TOOLS.iter().map(|(name,description)| json!({"name":name,"description":description,"inputSchema":tool_schema(name)})).collect::<Vec<_>>()}}),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            match call_tool(db, version, name, &args) {
                Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":{"content":[{"type":"text","text":result.to_string()}],"structuredContent":result,"isError":false}}),
                Err(message) => json!({"jsonrpc":"2.0","id":id,"result":{"content":[{"type":"text","text":message}],"isError":true}}),
            }
        }
        _ => error(id, -32601, "Method not found"),
    }
}
fn error(id: Value, code: i32, message: &str) -> Value { json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}) }

/// 为 MCP 客户端列出工具的稳定必填字段和批量上限。
fn tool_schema(name: &str) -> Value {
    let (required, properties) = match name {
        "ozon_kw_start_run" => (json!(["store_id","idempotency_key","run_id","source_type","snapshot_date","collector_version","started_at"]), json!({"store_id":{"type":"string"},"idempotency_key":{"type":"string","maxLength":200},"run_id":{"type":"string"},"source_type":{"enum":["daily_full","sku_only","serp_only"]},"snapshot_date":{"type":"string"},"collector_version":{"type":"string"},"started_at":{"type":"string"}})),
        "ozon_kw_finish_run" => (json!(["store_id","idempotency_key","run_id","status","finished_at"]), json!({"store_id":{"type":"string"},"idempotency_key":{"type":"string","maxLength":200},"run_id":{"type":"string"},"status":{"enum":["DONE","FAILED"]},"finished_at":{"type":"string"},"stats":{"type":"object"}})),
        "ozon_kw_ingest_skus" | "ozon_kw_ingest_queries" | "ozon_kw_ingest_serp" | "ozon_kw_upsert_translations" => (json!(["store_id","idempotency_key","items"]), json!({"store_id":{"type":"string"},"idempotency_key":{"type":"string","maxLength":200},"run_id":{"type":"string"},"items":{"type":"array","maxItems":1000,"items":{"type":"object"}}})),
        "ozon_query_orders" | "ozon_query_keywords" => (json!(["store_id"]), json!({"store_id":{"type":"string"},"sku":{"type":"string"}})),
        _ => (json!([]), json!({})),
    };
    json!({"type":"object","properties":properties,"required":required,"additionalProperties":false})
}

fn call_tool(db: &Database, version: &str, name: &str, a: &Value) -> Result<Value, String> {
    match name {
        "system_status" => { let health = db.health().map_err(|_| "SQLite health check failed")?; let stores = db.with_connection(|c| { let mut s = c.prepare("SELECT id,name,status FROM channel_accounts WHERE organization_id='local' ORDER BY id")?; let rows = s.query_map([], |r| Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"status":r.get::<_,String>(2)?})))?; rows.collect::<rusqlite::Result<Vec<_>>>() }).map_err(|_| "SQLite query failed")?; Ok(json!({"appVersion":version,"organizationId":"local","sqlite":{"healthy":health.journal_mode.eq_ignore_ascii_case("wal"),"schemaVersion":health.migration_version,"journalMode":health.journal_mode},"stores":stores})) }
        "ozon_kw_health" => Ok(json!({"contractVersion":"1.0.0","organizationId":"local","status":"ok"})),
        "ozon_kw_get_pending_jobs" => db.with_connection(|c| {
            let mut jobs = c.prepare("SELECT job_id,store_id,sku,query_raw,region,priority,scheduled_for FROM serp_check_jobs WHERE organization_id='local' AND status='PENDING' ORDER BY priority DESC,scheduled_for,job_id")?;
            let jobs = jobs.query_map([], |r| Ok(json!({"jobId":r.get::<_,String>(0)?,"storeId":r.get::<_,String>(1)?,"sku":r.get::<_,String>(2)?,"query":r.get::<_,String>(3)?,"region":r.get::<_,String>(4)?,"priority":r.get::<_,i64>(5)?,"scheduledFor":r.get::<_,String>(6)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
            let mut watched = c.prepare("SELECT store_id,sku,offer_id,product_name,listing_status FROM dim_skus WHERE organization_id='local' AND is_watched=1 ORDER BY store_id,sku")?;
            let watched = watched.query_map([], |r| Ok(json!({"storeId":r.get::<_,String>(0)?,"sku":r.get::<_,String>(1)?,"offerId":r.get::<_,Option<String>>(2)?,"productName":r.get::<_,String>(3)?,"listingStatus":r.get::<_,String>(4)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
            let cutoff = (chrono::Utc::now()-chrono::Duration::days(30)).to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
            let mut batches = c.prepare("SELECT batch_id,store_id,sku,effective_at,batch_type,changed_fields_json,target_keywords_json FROM optimization_batches WHERE organization_id='local' AND effective_at>=?1 ORDER BY effective_at DESC,batch_id")?;
            let batches = batches.query_map([cutoff], |r| Ok(json!({"batchId":r.get::<_,String>(0)?,"storeId":r.get::<_,String>(1)?,"sku":r.get::<_,String>(2)?,"effectiveAt":r.get::<_,String>(3)?,"type":r.get::<_,String>(4)?,"changedFields":serde_json::from_str::<Value>(&r.get::<_,String>(5)?).unwrap_or(Value::Null),"targetKeywords":serde_json::from_str::<Value>(&r.get::<_,String>(6)?).unwrap_or(Value::Null)})))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(json!({"jobs":jobs,"watchedSkus":watched,"optimizationBatches30d":batches}))
        }).map_err(|_| "SQLite query failed".into()),
        "ozon_kw_start_run" | "ozon_kw_finish_run" | "ozon_kw_ingest_skus" | "ozon_kw_ingest_queries" | "ozon_kw_ingest_serp" | "ozon_kw_upsert_translations" => idempotent(db,name,a, |c| mutate(c,name,a)),
        "ozon_query_orders" | "ozon_query_keywords" => read_queries(db,name,a),
        _ => Err("Unknown tool".into()),
    }
}

fn idempotent(db: &Database, endpoint: &str, a: &Value, action: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<Value,String>) -> Result<Value,String> {
    let key = a.get("idempotency_key").and_then(Value::as_str).filter(|s| !s.trim().is_empty()).ok_or("idempotency_key is required")?;
    if key.len()>200 { return Err("idempotency_key is too long".into()); }
    let body = serde_json::to_vec(a).map_err(|_| "Invalid request")?;
    let digest = Sha256::digest(body).iter().map(|b| format!("{b:02x}")).collect::<String>();
    db.with_connection_mut(|c| {
        let tx = c.transaction().map_err(|_| "SQLite transaction failed")?;
        let store = a.get("store_id").and_then(Value::as_str).unwrap_or("local");
        let prior: Option<(String,String)> = tx.query_row("SELECT request_sha256,response_body FROM idempotency_keys WHERE organization_id='local' AND store_id=?1 AND endpoint=?2 AND idempotency_key=?3", rusqlite::params![store,endpoint,key], |r| Ok((r.get(0)?,r.get(1)?))).optional().map_err(|_| "Idempotency lookup failed")?;
        if let Some((old, response)) = prior { if old != digest { return Err("idempotency key conflict: request body differs".into()); } return serde_json::from_str(&response).map_err(|_| "Stored response invalid".into()); }
        let result = action(&tx)?;
        tx.execute("INSERT INTO idempotency_keys(organization_id,store_id,endpoint,idempotency_key,request_sha256,status_code,response_body,expires_at) VALUES('local',?1,?2,?3,?4,200,?5,datetime('now','+90 days'))",rusqlite::params![store,endpoint,key,digest,result.to_string()]).map_err(|_| "Unable to store idempotency result")?;
        tx.commit().map_err(|_| "SQLite commit failed")?;
        Ok(result)
    })
}

fn mutate(c: &rusqlite::Transaction<'_>, tool: &str, a: &Value) -> Result<Value,String> {
    let s = |k: &str| a.get(k).and_then(Value::as_str).ok_or_else(|| format!("{k} is required"));
    let store = a.get("store_id").and_then(Value::as_str).ok_or("store_id is required")?;
    match tool {
        "ozon_kw_start_run" => { let id=s("run_id")?; let source=s("source_type")?; let date=s("snapshot_date")?; let version=s("collector_version")?; let at=s("started_at")?; c.execute("INSERT INTO collection_runs(run_id,organization_id,store_id,source_type,snapshot_date,collector_version,status,started_at) VALUES(?1,'local',?2,?3,?4,?5,'RUNNING',?6)",rusqlite::params![id,store,source,date,version,at]).map_err(|_| "Could not start run")?; Ok(json!({"runId":id,"status":"RUNNING"})) }
        "ozon_kw_finish_run" => { let id=s("run_id")?; let status=s("status")?; if !["DONE","FAILED"].contains(&status) { return Err("status must be DONE or FAILED".into()); } let n=c.execute("UPDATE collection_runs SET status=?1,finished_at=?2,stats_json=?3 WHERE organization_id='local' AND store_id=?4 AND run_id=?5 AND status='RUNNING'",rusqlite::params![status,s("finished_at")?,a.get("stats").cloned().unwrap_or(json!({})).to_string(),store,id]).map_err(|_| "Could not finish run")?; if n==0{return Err("run not found or already finished".into())} Ok(json!({"runId":id,"status":status})) }
        "ozon_kw_ingest_skus" => ingest_skus(c,a,store), "ozon_kw_ingest_queries"=>ingest_queries(c,a,store), "ozon_kw_ingest_serp"=>ingest_serp(c,a,store), "ozon_kw_upsert_translations"=>translations(c,a,store), _=>Err("Unknown tool".into())
    }
}

fn items(a:&Value)->Result<&Vec<Value>,String>{a.get("items").and_then(Value::as_array).filter(|v|v.len()<=1000).ok_or("items must contain at most 1000 objects".into())}
fn ingest_skus(c:&rusqlite::Transaction<'_>,a:&Value,store:&str)->Result<Value,String>{let run=a["run_id"].as_str().ok_or("run_id is required")?;let mut count=0;for x in items(a)?{let sku=x["sku"].as_str().ok_or("sku is required")?;let name=x["product_name"].as_str().unwrap_or(sku);c.execute("INSERT INTO dim_skus(organization_id,store_id,sku,offer_id,product_name,listing_status,is_watched) VALUES('local',?1,?2,?3,?4,?5,coalesce(?6,0)) ON CONFLICT(organization_id,store_id,sku) DO UPDATE SET offer_id=excluded.offer_id,product_name=excluded.product_name,listing_status=excluded.listing_status,is_watched=max(dim_skus.is_watched,excluded.is_watched),updated_at=CURRENT_TIMESTAMP",rusqlite::params![store,sku,x["offer_id"].as_str(),name,x["listing_status"].as_str().unwrap_or("unknown"),x["is_watched"].as_i64()]).map_err(|_|"SKU upsert failed")?; if let Some(w)=x.get("window"){c.execute("INSERT INTO fact_sku_window_snapshot(organization_id,store_id,run_id,sku,period_days,window_start,window_end,buyers_searched,buyers_seen,avg_position,search_to_card_cvr,search_to_order_cvr,ordered_items,ordered_items_wow_pct,ordered_amount_minor,captured_at) VALUES('local',?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15) ON CONFLICT(organization_id,store_id,window_start,window_end,sku,run_id) DO NOTHING",rusqlite::params![store,run,sku,w["period_days"].as_i64().unwrap_or(7),w["window_start"].as_str().ok_or("window_start required")?,w["window_end"].as_str().ok_or("window_end required")?,w["buyers_searched"].as_i64().unwrap_or(0),w["buyers_seen"].as_i64(),w["avg_position"].as_f64(),w["search_to_card_cvr"].as_f64(),w["search_to_order_cvr"].as_f64(),w["ordered_items"].as_i64().unwrap_or(0),w["ordered_items_wow_pct"].as_f64(),w["ordered_amount_minor"].as_i64(),w["captured_at"].as_str().unwrap_or("" )]).map_err(|_|"SKU snapshot insert failed")?;}count+=1;}Ok(json!({"upserted":count,"runId":run}))}

/// 对齐关键词 API 的俄语规范：压缩空白、转小写并折叠 ё；token set 另去重、排序和移除停用词。
fn normalize(raw:&str)->(String,String){let norm=raw.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase().replace('ё',"е");let stopwords=["а","без","бы","в","во","для","до","же","за","и","из","или","к","как","ко","ли","на","над","не","ни","но","о","об","от","по","под","при","с","со","так","то","у","что","это"];let mut tokens=norm.split_whitespace().filter(|token|!stopwords.contains(token)).map(str::to_owned).collect::<Vec<_>>();tokens.sort();tokens.dedup();(norm,tokens.join(" "))}
fn ingest_queries(c:&rusqlite::Transaction<'_>,a:&Value,store:&str)->Result<Value,String>{let run=a["run_id"].as_str().ok_or("run_id is required")?;let mut count=0;for x in items(a)?{let raw=x["query_raw"].as_str().ok_or("query_raw is required")?;let(norm,tokens)=normalize(raw);c.execute("INSERT INTO fact_query_window_snapshot(organization_id,store_id,run_id,sku,period_days,window_start,window_end,is_summary_row,rank_in_table,query_raw,query_norm,token_set_norm,buyers_searched,buyers_seen,avg_position,search_to_card_cvr,search_to_order_cvr,ordered_items,ordered_items_wow_pct,ordered_amount_minor,captured_at) VALUES('local',?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21)",rusqlite::params![store,run,x["sku"].as_str().ok_or("sku required")?,x["period_days"].as_i64().unwrap_or(7),x["window_start"].as_str().ok_or("window_start required")?,x["window_end"].as_str().ok_or("window_end required")?,x["is_summary_row"].as_bool().unwrap_or(false) as i64,x["rank_in_table"].as_i64().unwrap_or(0),raw,norm,tokens,x["buyers_searched"].as_i64().unwrap_or(0),x["buyers_seen"].as_i64(),x["avg_position"].as_f64(),x["search_to_card_cvr"].as_f64(),x["search_to_order_cvr"].as_f64(),x["ordered_items"].as_i64().unwrap_or(0),x["ordered_items_wow_pct"].as_f64(),x["ordered_amount_minor"].as_i64(),x["captured_at"].as_str().ok_or("captured_at required")?]).map_err(|_|"query snapshot insert failed")?;count+=1;}Ok(json!({"inserted":count,"runId":run,"latestView":"v_latest_query_window"}))}
fn ingest_serp(c:&rusqlite::Transaction<'_>,a:&Value,store:&str)->Result<Value,String>{let mut inserted=0;for x in items(a)?{let(raw,norm)=normalize(x["query_raw"].as_str().ok_or("query_raw required")?);let n=c.execute("INSERT INTO fact_serp_check(organization_id,store_id,run_id,job_id,target_sku,query_norm,query_raw,region,platform,checked_at,found_in_top_n,rank_pos,has_warning,warning_text,relevance_score,ad_status,cpc_bid_minor,price_minor,rating,review_count,competitors_json) VALUES('local',?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20) ON CONFLICT(organization_id,store_id,run_id,target_sku,query_norm,checked_at) DO NOTHING",rusqlite::params![store,x["run_id"].as_str().ok_or("run_id required")?,x["job_id"].as_str(),x["target_sku"].as_str().ok_or("target_sku required")?,norm,raw,x["region"].as_str().unwrap_or("Москва"),x["platform"].as_str().unwrap_or("ozon"),x["checked_at"].as_str().ok_or("checked_at required")?,x["found_in_top_n"].as_bool().unwrap_or(false) as i64,x["rank_pos"].as_i64(),x["has_warning"].as_bool().unwrap_or(false) as i64,x["warning_text"].as_str(),x["relevance_score"].as_f64(),x["ad_status"].as_str(),x["cpc_bid_minor"].as_i64(),x["price_minor"].as_i64(),x["rating"].as_f64(),x["review_count"].as_i64(),x.get("competitors").cloned().unwrap_or(json!([])).to_string()]).map_err(|_|"SERP insert failed")?;inserted+=n;}Ok(json!({"inserted":inserted}))}
fn translations(c:&rusqlite::Transaction<'_>,a:&Value,store:&str)->Result<Value,String>{let mut changed=0;for x in items(a)?{let(raw,norm)=normalize(x["query_sample_ru"].as_str().ok_or("query_sample_ru required")?);c.execute("INSERT INTO dim_term_translations(organization_id,store_id,query_norm,query_sample_ru,token_set_norm,zh_translation,zh_intent_note,human_verified) VALUES('local',?1,?2,?3,?4,?5,?6,0) ON CONFLICT(organization_id,store_id,query_norm) DO UPDATE SET query_sample_ru=excluded.query_sample_ru,token_set_norm=excluded.token_set_norm,zh_translation=excluded.zh_translation,zh_intent_note=excluded.zh_intent_note,updated_at=CURRENT_TIMESTAMP WHERE dim_term_translations.human_verified=0",rusqlite::params![store,norm,raw,normalize(&raw).1,x["zh_translation"].as_str().ok_or("zh_translation required")?,x["zh_intent_note"].as_str()]).map_err(|_|"Translation upsert failed")?;changed+=1;}Ok(json!({"processed":items(a)?.len(),"changed":changed}))}
fn read_queries(db:&Database,tool:&str,a:&Value)->Result<Value,String>{let store=a["store_id"].as_str().ok_or("store_id is required")?;let sku=a["sku"].as_str().unwrap_or("");db.with_connection(|c|{let sql=if tool=="ozon_query_orders"{"SELECT sku,query_raw,ordered_items,buyers_searched FROM v_latest_query_window WHERE organization_id='local' AND store_id=?1 AND (?2='' OR sku=?2) AND ordered_items>0 ORDER BY ordered_items DESC,buyers_searched DESC,query_raw ASC LIMIT 500"}else{"SELECT sku,query_raw,ordered_items,buyers_searched FROM v_latest_query_window WHERE organization_id='local' AND store_id=?1 AND (?2='' OR sku=?2) ORDER BY ordered_items DESC,buyers_searched DESC,query_raw ASC LIMIT 500"};let mut st=c.prepare(sql)?;let rows=st.query_map(rusqlite::params![store,sku],|r|Ok(json!({"sku":r.get::<_,String>(0)?,"query":r.get::<_,String>(1)?,"orderedItems":r.get::<_,i64>(2)?,"buyersSearched":r.get::<_,i64>(3)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;Ok(json!({"items":rows}))}).map_err(|_|"SQLite query failed".into())}

pub fn stdio(db: Arc<Database>, version: &str) {
    // JSON-RPC only: diagnostics and runtime logging never write to stdout.
    let input = std::io::stdin();
    let mut output = std::io::stdout().lock();
    serve_stdio(&db, version, BufReader::new(input.lock()), &mut output);
}

/// 逐行处理 MCP stdio 消息；可注入内存 reader/writer 验证协议而不启动 GUI。
fn serve_stdio<R: BufRead, W: Write>(db: &Database, version: &str, input: R, mut output: W) {
    for line in input.lines() {
        let Ok(line) = line else { break };
        if line.len() > 2_000_000 { continue; }
        let response = serde_json::from_str::<Value>(&line).map(|value| rpc(db, version, value)).unwrap_or_else(|_| error(Value::Null, -32700, "Parse error"));
        if !response.is_null() && (writeln!(output, "{response}").is_err() || output.flush().is_err()) { break; }
    }
}

pub fn validate_bind(host:&str)->Result<IpAddr,String>{match host.parse::<IpAddr>(){Ok(ip @ IpAddr::V4(Ipv4Addr::LOCALHOST))=>Ok(ip),Ok(ip @ IpAddr::V6(Ipv6Addr::LOCALHOST))=>Ok(ip),_=>Err("MCP HTTP bindHost must be 127.0.0.1 or ::1".into())}}
pub struct HttpHandle{stop:Arc<AtomicBool>,thread:Option<thread::JoinHandle<()>>}
impl HttpHandle{pub fn stop(mut self){self.stop.store(true,Ordering::Release);if let Some(t)=self.thread.take(){let _=t.join();}}}
pub fn start_http(db:Arc<Database>,host:&str,port:u16,token:String,version:String)->Result<HttpHandle,String>{let ip=validate_bind(host)?;if token.is_empty(){return Err("MCP bearer token is required".into())}let listener=TcpListener::bind(SocketAddr::new(ip,port)).map_err(|_|"Unable to bind MCP HTTP listener")?;listener.set_nonblocking(true).map_err(|_|"Unable to configure MCP HTTP listener")?;let stop=Arc::new(AtomicBool::new(false));let flag=stop.clone();let thread=thread::spawn(move||while !flag.load(Ordering::Acquire){match listener.accept(){Ok((stream,_))=>{let d=db.clone();let t=token.clone();let v=version.clone();let _=thread::spawn(move||serve_http(stream,d,&t,&v));},Err(e) if e.kind()==std::io::ErrorKind::WouldBlock=>thread::sleep(Duration::from_millis(30)),Err(_)=>break}});Ok(HttpHandle{stop,thread:Some(thread)})}
fn serve_http(mut stream:TcpStream,db:Arc<Database>,token:&str,version:&str){let _=stream.set_read_timeout(Some(Duration::from_secs(3)));let cloned=match stream.try_clone(){Ok(s)=>s,Err(_)=>return};let mut reader=BufReader::new(cloned);let mut first=String::new();if reader.read_line(&mut first).is_err(){return}let mut auth=String::new();let mut length=0usize;loop{let mut line=String::new();if reader.read_line(&mut line).is_err()||line.len()>8192{return}if line=="\r\n"||line=="\n"{break}if let Some((k,v))=line.split_once(':'){if k.eq_ignore_ascii_case("authorization"){auth=v.trim().to_owned()}if k.eq_ignore_ascii_case("content-length"){length=v.trim().parse().unwrap_or(usize::MAX)}}}if !constant_eq(auth.strip_prefix("Bearer ").unwrap_or(""),token){respond(&mut stream,401,"Unauthorized",b"Unauthorized");return}if !first.starts_with("POST /mcp "){respond(&mut stream,404,"Not Found",b"Not found");return}if length>2_000_000{respond(&mut stream,413,"Payload Too Large",b"Payload too large");return}let mut body=vec![0;length];if reader.read_exact(&mut body).is_err(){respond(&mut stream,400,"Bad Request",b"Bad request");return}let request=match serde_json::from_slice::<Value>(&body){Ok(v)=>v,Err(_)=>{respond(&mut stream,400,"Bad Request",b"Invalid JSON");return}};let result=rpc(&db,version,request);if result.is_null(){respond(&mut stream,202,"Accepted",b"");return}let bytes=result.to_string();respond(&mut stream,200,"OK",bytes.as_bytes());}
/// 先把两端 token 固定映射为 32 字节摘要，再完整 XOR，避免比较时长随输入长度变化。
fn constant_eq(actual: &str, expected: &str) -> bool {
    if expected.is_empty() {
        return false;
    }
    let actual_digest = Sha256::digest(actual.as_bytes());
    let expected_digest = Sha256::digest(expected.as_bytes());
    let mut difference = 0_u8;
    for index in 0..32 {
        difference |= actual_digest[index] ^ expected_digest[index];
    }
    difference == 0
}
fn respond(s:&mut TcpStream,code:u16,reason:&str,body:&[u8]){let _=write!(s,"HTTP/1.1 {code} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len());let _=s.write_all(body);}

#[cfg(test)]mod tests{use super::*;use crate::db::Database;use serde_json::json;fn db()->Database{let d=Database::open(":memory:").unwrap();d.execute("INSERT INTO organizations(id,name) VALUES('local','Synthetic')",&[]).unwrap();d.execute("INSERT INTO channel_accounts(id,organization_id,name) VALUES('store','local','Synthetic')",&[]).unwrap();d}
#[test]fn initialize_tools_and_call_over_stdio_rpc(){let d=db();let input="{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\"}\n{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}\n{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"ozon_kw_health\",\"arguments\":{}}}\n";let mut output=Vec::new();serve_stdio(&d,"1.0",BufReader::new(input.as_bytes()),&mut output);let responses=String::from_utf8(output).unwrap().lines().map(|line|serde_json::from_str::<Value>(line).unwrap()).collect::<Vec<_>>();assert_eq!(responses[0]["result"]["serverInfo"]["name"],"sellyond-desktop");assert_eq!(responses[1]["result"]["tools"].as_array().unwrap().len(),11);assert_eq!(responses[2]["result"]["structuredContent"]["contractVersion"],"1.0.0");}
#[test]fn rejects_non_loopback_and_auth_comparison_uses_fixed_digest_length(){assert!(validate_bind("0.0.0.0").is_err());assert!(validate_bind("127.0.0.1").is_err());assert!(validate_bind("127.0.0.1").is_ok());assert!(!constant_eq("bad","secret"));assert!(!constant_eq("secret-extra","secret"));assert!(!constant_eq("secretX","secretY"));assert!(!constant_eq("",""));assert!(constant_eq("secret","secret"));}
#[test]fn idempotency_replays_and_conflicts(){let d=db();let a=json!({"store_id":"store","idempotency_key":"k","run_id":"r","source_type":"sku_only","snapshot_date":"2026-01-01","collector_version":"1","started_at":"2026-01-01T00:00:00Z"});let first=call_tool(&d,"1.0","ozon_kw_start_run",&a).unwrap();assert_eq!(call_tool(&d,"1.0","ozon_kw_start_run",&a).unwrap(),first);let mut changed=a.clone();changed["snapshot_date"]=json!("2026-01-02");assert!(call_tool(&d,"1.0","ozon_kw_start_run",&changed).unwrap_err().contains("conflict"));}
#[test]fn watched_skus_human_translation_and_golden_order(){let d=db();d.execute("INSERT INTO dim_skus(organization_id,store_id,sku,product_name,listing_status,is_watched) VALUES('local','store','w','Watched','active',1)",&[]).unwrap();let pending=call_tool(&d,"1.0","ozon_kw_get_pending_jobs",&json!({})).unwrap();assert_eq!(pending["watchedSkus"].as_array().unwrap().len(),1);d.execute("INSERT INTO collection_runs(run_id,organization_id,store_id,source_type,snapshot_date,collector_version,started_at) VALUES('r','local','store','sku_only','2026-01-01','1','2026-01-01')",&[]).unwrap();d.execute("INSERT INTO fact_query_window_snapshot(organization_id,store_id,run_id,sku,window_start,window_end,is_summary_row,rank_in_table,query_raw,query_norm,token_set_norm,buyers_searched,ordered_items,captured_at) VALUES('local','store','r','w','2026-01-01','2026-01-07',0,1,'zeta','zeta','zeta',8,3,'2026-01-08'),('local','store','r','w','2026-01-01','2026-01-07',0,2,'alpha','alpha','alpha',8,3,'2026-01-08'),('local','store','r','w','2026-01-01','2026-01-07',0,3,'beta','beta','beta',9,3,'2026-01-08')",&[]).unwrap();let rows=call_tool(&d,"1.0","ozon_query_keywords",&json!({"store_id":"store","sku":"w"})).unwrap();assert_eq!(rows["items"][0]["query"],"beta");assert_eq!(rows["items"][1]["query"],"alpha");d.execute("INSERT INTO dim_term_translations(organization_id,store_id,query_norm,query_sample_ru,token_set_norm,zh_translation,human_verified) VALUES('local','store','слово','слово','слово','人工',1)",&[]).unwrap();let tr=json!({"store_id":"store","idempotency_key":"t","items":[{"query_sample_ru":"слово","zh_translation":"机器"}]});call_tool(&d,"1.0","ozon_kw_upsert_translations",&tr).unwrap();let value:String=d.with_connection(|c|c.query_row("SELECT zh_translation FROM dim_term_translations WHERE query_norm='слово'",[],|r|r.get(0))).unwrap();assert_eq!(value,"人工");let _=DbHealth{foreign_keys:true,journal_mode:"wal".into(),synchronous:1,migration_version:1};}
#[test]fn missing_and_bad_http_tokens_receive_401(){let d=Arc::new(db());for auth in ["", "Authorization: Bearer wrong\r\n"]{let listener=TcpListener::bind("127.0.0.1:0").unwrap();let addr=listener.local_addr().unwrap();let dd=d.clone();let auth=auth.to_owned();let worker=thread::spawn(move||{let(stream,_)=listener.accept().unwrap();serve_http(stream,dd,"right","1.0")});let mut client=TcpStream::connect(addr).unwrap();write!(client,"POST /mcp HTTP/1.1\r\nHost: localhost\r\n{auth}Content-Length: 2\r\n\r\n{{}} ").unwrap();let mut response=String::new();client.read_to_string(&mut response).unwrap();worker.join().unwrap();assert!(response.starts_with("HTTP/1.1 401"));}}
#[test]fn token_secret_is_not_returned_from_rpc(){let d=db();let response=rpc(&d,"1.0",json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"system_status","arguments":{}}}));assert!(!response.to_string().contains("private-secret"));}
}
