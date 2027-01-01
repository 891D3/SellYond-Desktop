pub mod config;
pub mod db;
pub mod backup;
pub mod business;
pub mod import_bundle;
pub mod mcp;
pub mod ozon;
pub mod scheduler;
pub mod storage;
pub mod tray;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{path::{Path, PathBuf}, sync::{Arc, Mutex}};
use tauri::{Emitter, Manager, State};

struct DesktopState { paths: storage::StoragePaths, database: Arc<db::Database>, config_lock: Mutex<()>, http: Mutex<Option<mcp::HttpHandle>> }

#[derive(Serialize)]
struct DesktopPing {
    app_version: String,
    platform: String,
    app_data_dir: String,
    organization_id: Option<String>,
}

#[tauri::command]
fn system_desktop_ping(app: tauri::AppHandle) -> Result<DesktopPing, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法读取应用数据目录: {error}"))?;

    Ok(DesktopPing {
        app_version: app.package_info().version.to_string(),
        platform: std::env::consts::OS.to_owned(),
        app_data_dir: app_data_dir.to_string_lossy().into_owned(),
        // M0 尚无本地组织选择状态；连接组织后再填入本地活动组织标识。
        organization_id: None,
    })
}

/// 显式打开本地 WebView 检查器；仅响应 UI 的开发者快捷键，不读取或记录页面数据。
#[tauri::command]
fn diagnostics_open_devtools(window: tauri::WebviewWindow) -> Result<(), String> {
    window.open_devtools();
    Ok(())
}

#[derive(Deserialize)]
struct OzonStoreInput { store_name: String, client_id: String, api_key: String }

#[tauri::command]
fn config_get_masked(state: State<'_, DesktopState>) -> Result<config::MaskedConfig, String> {
    let _guard = state.config_lock.lock().map_err(|_| "配置锁不可用".to_owned())?;
    config::AppConfig::load(&state.paths.config).map(|value| value.masked()).map_err(|_| "无法读取本地配置".into())
}

#[tauri::command]
fn config_save_ozon_store(state: State<'_, DesktopState>, input: OzonStoreInput) -> Result<config::MaskedConfig, String> {
    if input.store_name.trim().is_empty() || input.client_id.trim().is_empty() || input.api_key.trim().is_empty() { return Err("店铺名称、Client ID 和 API Key 均为必填项".into()); }
    let _guard = state.config_lock.lock().map_err(|_| "配置锁不可用".to_owned())?;
    let mut value = config::AppConfig::load(&state.paths.config).map_err(|_| "无法读取本地配置".to_owned())?;
    value.ozon_store_name = Some(input.store_name.trim().to_owned());
    value.ozon_client_id = Some(input.client_id.trim().to_owned());
    value.ozon_api_key = Some(input.api_key);
    value.save(&state.paths.config).map_err(|_| "无法保存本地配置".to_owned())?;
    Ok(value.masked())
}

#[tauri::command]
fn mcp_rotate_token(state: State<'_, DesktopState>) -> Result<config::MaskedConfig, String> {
    let _guard = state.config_lock.lock().map_err(|_| "配置锁不可用".to_owned())?;
    let mut token = [0_u8; 32];
    getrandom::getrandom(&mut token).map_err(|_| "无法生成随机令牌".to_owned())?;
    let encoded = token.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    let digest = Sha256::digest(encoded.as_bytes());
    let mut value = config::AppConfig::load(&state.paths.config).map_err(|_| "无法读取本地配置".to_owned())?;
    value.mcp_token_hash = Some(digest.iter().map(|byte| format!("{byte:02x}")).collect());
    value.mcp_token_suffix = Some(encoded[encoded.len()-4..].to_owned());
    value.mcp.bearer_token = Some(encoded);
    value.save(&state.paths.config).map_err(|_| "无法保存本地配置".to_owned())?;
    Ok(value.masked())
}

#[tauri::command]
fn db_health(state: State<'_, DesktopState>) -> Result<serde_json::Value, String> {
    let health = state.database.health().map_err(|_| "本地数据库健康检查失败".to_owned())?;
    Ok(serde_json::json!({
        "applicationVersion": env!("CARGO_PKG_VERSION"),
        "sourceSha": env!("SELLYOND_SOURCE_SHA"),
        "migrationVersion": health.migration_version,
        "syncErrorFieldsPresent": health.sync_error_fields_present,
        "foreignKeys": health.foreign_keys,
        "journalMode": health.journal_mode,
    }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct McpStatus { enabled: bool, bind_host: String, port: u16, token_configured: bool, token_suffix: Option<String> }

fn mcp_status(config: &config::AppConfig) -> McpStatus { McpStatus { enabled: config.mcp.http_enabled, bind_host: config.mcp.bind_host.clone(), port: config.mcp.port, token_configured: config.mcp.bearer_token.as_ref().is_some_and(|token| !token.is_empty()), token_suffix: config.mcp_token_suffix.clone() } }

#[tauri::command]
fn mcp_get_status(state: State<'_, DesktopState>) -> Result<McpStatus, String> {
    let _guard = state.config_lock.lock().map_err(|_| "配置锁不可用".to_owned())?;
    config::AppConfig::load(&state.paths.config).map(|value| mcp_status(&value)).map_err(|_| "无法读取本地配置".into())
}

#[tauri::command]
fn mcp_set_http_enabled(state: State<'_, DesktopState>, enabled: bool) -> Result<McpStatus, String> {
    let _guard = state.config_lock.lock().map_err(|_| "配置锁不可用".to_owned())?;
    let mut value = config::AppConfig::load(&state.paths.config).map_err(|_| "无法读取本地配置".to_owned())?;
    if enabled {
        let mut listener = state.http.lock().map_err(|_| "MCP HTTP 锁不可用".to_owned())?;
        if listener.is_none() {
            let handle = mcp::start_http(state.database.clone(), &value.mcp.bind_host, value.mcp.port, value.mcp.bearer_token.clone().ok_or("请先配置 MCP HTTP Bearer Token")?, env!("CARGO_PKG_VERSION").into())?;
            value.mcp.http_enabled = true;
            if value.save(&state.paths.config).is_err() { handle.stop(); return Err("无法保存本地配置".into()); }
            *listener = Some(handle);
            return Ok(mcp_status(&value));
        }
        value.mcp.http_enabled = true;
        value.save(&state.paths.config).map_err(|_| "无法保存本地配置".to_owned())?;
        return Ok(mcp_status(&value));
    }
    value.mcp.http_enabled = false;
    value.save(&state.paths.config).map_err(|_| "无法保存本地配置".to_owned())?;
    if let Some(old) = state.http.lock().map_err(|_| "MCP HTTP 锁不可用".to_owned())?.take() { old.stop(); }
    Ok(mcp_status(&value))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StoreSyncSourceState {
    source: String,
    status: String,
    started_at: Option<String>,
    finished_at: Option<String>,
    last_success_at: Option<String>,
    error_code: Option<String>,
    error: Option<String>,
}

struct SyncStateSnapshot {
    last_synced_at: Option<String>,
    last_sync_status: String,
    last_sync_source: Option<String>,
    last_sync_started_at: Option<String>,
    last_sync_finished_at: Option<String>,
    last_sync_error_code: Option<String>,
    sync_states: Vec<StoreSyncSourceState>,
}

/// 读取全部本地 Ozon 同步源状态，并优先选择进行中的任务或最近更新记录，避免跨源状态与时间戳混淆。
fn latest_sync_state_snapshot(database: &db::Database) -> rusqlite::Result<SyncStateSnapshot> {
    database.with_connection(|c| {
        let mut query = c.prepare("SELECT source,status,started_at,finished_at,last_success_at,error_code,error FROM sync_state WHERE organization_id='local' ORDER BY CASE WHEN status='running' THEN 0 ELSE 1 END, max(coalesce(finished_at,''),coalesce(started_at,'')) DESC, updated_at DESC")?;
        let states = query.query_map([], |r| {
            Ok(StoreSyncSourceState {
                source: r.get(0)?,
                status: r.get(1)?,
                started_at: r.get(2)?,
                finished_at: r.get(3)?,
                last_success_at: r.get(4)?,
                error_code: r.get(5)?,
                error: r.get(6)?,
            })
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
        let latest = states.first();
        Ok(SyncStateSnapshot {
            last_synced_at: latest.and_then(|s| s.last_success_at.clone()),
            last_sync_status: latest.map(|s| s.status.clone()).unwrap_or_else(|| "idle".to_owned()),
            last_sync_source: latest.map(|s| s.source.clone()),
            last_sync_started_at: latest.and_then(|s| s.started_at.clone()),
            last_sync_finished_at: latest.and_then(|s| s.finished_at.clone()),
            last_sync_error_code: latest.and_then(|s| s.error_code.clone()),
            sync_states: states,
        })
    })
}

/// 调度同步成功后持久化 last_successful_sync，避免每次重启都重新全量补抓。
fn persist_scheduler_sync_success(config_path: &Path) -> Result<(), String> {
    let mut config = config::AppConfig::load(config_path).map_err(|_| "无法读取本地配置".to_owned())?;
    config.sync.last_successful_sync = Some(chrono::Utc::now().timestamp());
    config.save(config_path).map_err(|_| "无法保存本地同步时间戳".to_owned())
}

/// 桌面设置页统一快照，只向 Web 暴露脱敏配置和本机 MCP 状态。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopSettingsSnapshot { stores: Vec<DesktopStore>, http_enabled: bool, http_port: u16, close_action: String, version: String, updater_status: String }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopStore {
    id: String,
    name: String,
    client_id: String,
    client_secret_masked: String,
    environment: String,
    last_synced_at: Option<String>,
    last_sync_status: Option<String>,
    last_sync_source: Option<String>,
    last_sync_started_at: Option<String>,
    last_sync_finished_at: Option<String>,
    last_sync_error_code: Option<String>,
    last_sync_error: Option<String>,
    sync_states: Vec<StoreSyncSourceState>,
}
#[tauri::command]
fn config_get_desktop_settings(state: State<'_, DesktopState>) -> Result<DesktopSettingsSnapshot, String> {
    let config = config::AppConfig::load(&state.paths.config).map_err(|_| "无法读取本地配置".to_owned())?;
    // 最近一次同步状态供「最近同步」展示；无记录时保持 null（从未同步）。
    let sync = latest_sync_state_snapshot(&state.database).map_err(|_| "无法读取本地同步状态".to_owned())?;
    let stores = match (&config.ozon_store_name, &config.ozon_client_id, &config.ozon_api_key) {
        (Some(name), Some(client_id), Some(api_key)) => vec![DesktopStore {
            id: "ozon".into(),
            name: name.clone(),
            client_id: mask_secret(client_id),
            client_secret_masked: mask_secret(api_key),
            environment: config.ozon_environment.clone().unwrap_or_else(|| "production".into()),
            last_synced_at: sync.last_synced_at,
            last_sync_status: Some(sync.last_sync_status),
            last_sync_source: sync.last_sync_source,
            last_sync_started_at: sync.last_sync_started_at,
            last_sync_finished_at: sync.last_sync_finished_at,
            last_sync_error_code: sync.last_sync_error_code,
            last_sync_error: sync.sync_states.first().and_then(|state| state.error.clone()),
            sync_states: sync.sync_states,
        }],
        _ => Vec::new(),
    };
    Ok(DesktopSettingsSnapshot { stores, http_enabled: config.mcp.http_enabled, http_port: config.mcp.port, close_action: match config.ui.close_action { config::CloseAction::Tray => "tray", config::CloseAction::Quit => "quit" }.into(), version: env!("CARGO_PKG_VERSION").into(), updater_status: "尚未检查更新".into() })
}

fn mask_secret(value: &str) -> String { format!("****{}", value.chars().rev().take(4).collect::<String>().chars().rev().collect::<String>()) }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopStoreInput { name: String, client_id: String, client_secret: Option<String>, environment: Option<String> }
#[tauri::command]
fn config_save_desktop_store(state: State<'_, DesktopState>, input: DesktopStoreInput) -> Result<DesktopStore, String> {
    if input.name.trim().is_empty() { return Err("店铺名称为必填项".into()); }
    let _guard = state.config_lock.lock().map_err(|_| "配置锁不可用".to_owned())?;
    let mut config = config::AppConfig::load(&state.paths.config).map_err(|_| "无法读取本地配置".to_owned())?;
    let client_id = input.client_id.trim().to_owned();
    let client_id = if client_id.is_empty() { config.ozon_client_id.clone().ok_or("Client ID 为必填项")? } else { client_id };
    let secret = input.client_secret.filter(|value| !value.is_empty()).or(config.ozon_api_key.clone()).ok_or("API Key 为必填项")?;
    config.ozon_store_name = Some(input.name.trim().to_owned());
    config.ozon_client_id = Some(client_id.clone());
    config.ozon_api_key = Some(secret.clone());
    config.ozon_environment = Some(input.environment.clone().unwrap_or_else(|| "production".into()));
    config.save(&state.paths.config).map_err(|_| "无法保存本地配置".to_owned())?;
    let sync = latest_sync_state_snapshot(&state.database).map_err(|_| "无法读取本地同步状态".to_owned())?;
    Ok(DesktopStore {
        id: "ozon".into(),
        name: input.name.trim().into(),
        client_id: mask_secret(&client_id),
        client_secret_masked: mask_secret(&secret),
        environment: config.ozon_environment.unwrap_or_else(|| "production".into()),
        last_synced_at: sync.last_synced_at,
        last_sync_status: Some(sync.last_sync_status),
        last_sync_source: sync.last_sync_source,
        last_sync_started_at: sync.last_sync_started_at,
        last_sync_finished_at: sync.last_sync_finished_at,
        last_sync_error_code: sync.last_sync_error_code,
        last_sync_error: sync.sync_states.first().and_then(|state| state.error.clone()),
        sync_states: sync.sync_states,
    })
}

/// 删除唯一的本机 Ozon 连接并清除对应凭据。
#[tauri::command]
fn config_remove_desktop_store(state: State<'_, DesktopState>, id: String) -> Result<(), String> {
    if id != "ozon" { return Err("门店不存在".into()); }
    let _guard = state.config_lock.lock().map_err(|_| "配置锁不可用".to_owned())?;
    let mut config = config::AppConfig::load(&state.paths.config).map_err(|_| "无法读取本地配置".to_owned())?;
    config.ozon_store_name = None;
    config.ozon_client_id = None;
    config.ozon_api_key = None;
    config.ozon_environment = None;
    config.save(&state.paths.config).map_err(|_| "无法保存本地配置".to_owned())
}

#[tauri::command]
fn mcp_rotate_http_token(state: State<'_, DesktopState>) -> Result<TokenOnce, String> {
    let _guard = state.config_lock.lock().map_err(|_| "配置锁不可用".to_owned())?;
    let mut token = [0_u8; 32];
    getrandom::getrandom(&mut token).map_err(|_| "无法生成随机令牌".to_owned())?;
    let encoded = token.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    let digest = Sha256::digest(encoded.as_bytes());
    let mut config = config::AppConfig::load(&state.paths.config).map_err(|_| "无法读取本地配置".to_owned())?;
    config.mcp_token_hash = Some(digest.iter().map(|byte| format!("{byte:02x}")).collect());
    config.mcp_token_suffix = Some(encoded[encoded.len()-4..].to_owned());
    config.mcp.bearer_token = Some(encoded.clone());
    let mut listener_guard = state.http.lock().map_err(|_| "MCP HTTP 锁不可用".to_owned())?;
    let previous_token = config::AppConfig::load(&state.paths.config).map_err(|_| "无法读取本地配置".to_owned())?.mcp.bearer_token;
    let mut candidate = None;
    if config.mcp.http_enabled && listener_guard.is_none() {
        candidate = Some(mcp::start_http(state.database.clone(), &config.mcp.bind_host, config.mcp.port, encoded.clone(), env!("CARGO_PKG_VERSION").into()).map_err(|error| format!("无法更新 MCP HTTP 监听器：{error}"))?);
    } else if config.mcp.http_enabled {
        listener_guard.as_ref().ok_or("MCP HTTP 监听器状态不可用")?.update_token(encoded.clone()).map_err(|error| format!("无法更新 MCP HTTP token：{error}"))?;
    }
    if let Err(error) = config.save(&state.paths.config) {
        if let Some(previous_token) = previous_token {
            if let Some(listener) = listener_guard.as_ref() { let _ = listener.update_token(previous_token); }
        }
        if let Some(listener) = candidate { listener.stop(); }
        return Err(format!("无法保存新 MCP token，本次令牌轮换未生效：{error}"));
    }
    if candidate.is_some() { *listener_guard = candidate; }
    Ok(TokenOnce { token: encoded, port: config.mcp.port })
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TokenOnce { token: String, port: u16 }

/// 设置本机 MCP HTTP 端口；重启时仍只绑定 loopback。
#[tauri::command]
fn mcp_set_http_port(state: State<'_, DesktopState>, port: u16) -> Result<u16, String> {
    if port == 0 { return Err("端口必须在 1–65535 之间".into()); }
    let _guard = state.config_lock.lock().map_err(|_| "配置锁不可用".to_owned())?;
    let mut config = config::AppConfig::load(&state.paths.config).map_err(|_| "无法读取本地配置".to_owned())?;
    if config.mcp.port == port { return Ok(port); }
    let mut listener_guard = state.http.lock().map_err(|_| "MCP HTTP 锁不可用".to_owned())?;
    let candidate = if config.mcp.http_enabled {
        Some(mcp::start_http(state.database.clone(), &config.mcp.bind_host, port, config.mcp.bearer_token.clone().ok_or("请先配置 MCP token")?, env!("CARGO_PKG_VERSION").into()).map_err(|error| format!("新 MCP HTTP 端口 {port} 无法启动，原监听器和配置保持不变：{error}"))?)
    } else { None };
    config.mcp.port = port;
    if let Err(error) = config.save(&state.paths.config) {
        if let Some(listener) = candidate { listener.stop(); }
        return Err(format!("无法保存新 MCP HTTP 端口，原监听器和配置保持不变：{error}"));
    }
    let previous = std::mem::replace(&mut *listener_guard, candidate);
    if let Some(previous) = previous { previous.stop(); }
    Ok(port)
}

/// 设置窗口关闭按钮动作；托盘退出仍由系统托盘菜单负责。
#[tauri::command]
fn desktop_set_close_action(state: State<'_, DesktopState>, action: String) -> Result<String, String> {
    let close_action = match action.as_str() { "tray" => config::CloseAction::Tray, "quit" => config::CloseAction::Quit, _ => return Err("关闭动作无效".into()) };
    let _guard = state.config_lock.lock().map_err(|_| "配置锁不可用".to_owned())?;
    let mut config = config::AppConfig::load(&state.paths.config).map_err(|_| "无法读取本地配置".to_owned())?;
    config.ui.close_action = close_action;
    config.save(&state.paths.config).map_err(|_| "无法保存本地配置".to_owned())?;
    Ok(action)
}

#[tauri::command]
async fn backup_export_zip(state: State<'_, DesktopState>) -> Result<BackupReport, String> {
    let paths = state.paths.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let directory = paths.root.join("backups");
        std::fs::create_dir_all(&directory).map_err(|_| "无法创建本地备份目录".to_owned())?;
        let path = directory.join(format!("sellyond-{}.zip", chrono::Utc::now().format("%Y%m%d-%H%M%S")));
        backup::backup_export(&paths.database, &paths.media_products, &paths.imports, &paths.config, &path, false).map_err(|_| "无法创建本地备份".to_owned())?;
        Ok(BackupReport { path: path.to_string_lossy().into_owned(), file_name: path.file_name().and_then(|name| name.to_str()).unwrap_or_default().into() })
    }).await.map_err(|error| format!("备份任务执行失败: {error}"))?
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackupReport { path: String, file_name: String }
#[tauri::command]
fn backup_restore_zip(state: State<'_, DesktopState>, path: String) -> Result<BackupReport, String> {
    let _guard = state.config_lock.lock().map_err(|_| "配置锁不可用".to_owned())?;
    backup::backup_restore(&PathBuf::from(&path), &state.paths.root, &state.database).map_err(|_| "备份校验失败或无法恢复".to_owned())?;
    Ok(BackupReport { path: path.clone(), file_name: PathBuf::from(path).file_name().and_then(|name| name.to_str()).unwrap_or_default().into() })
}

#[tauri::command]
async fn import_bundle(state: State<'_, DesktopState>, path: String) -> Result<import_bundle::ImportReport, String> {
    let requested_root = PathBuf::from(&path);
    if !requested_root.is_dir() { return Err("Bundle 目录不存在".into()); }
    let root = requested_root.canonicalize().map_err(|_| "无法访问 Bundle 目录".to_owned())?;
    let imports_root = state.paths.imports.canonicalize().map_err(|_| "本地导入目录不可用".to_owned())?;
    if !root.starts_with(imports_root) { return Err("Bundle 必须位于应用本地 imports 目录".into()); }
    let database = state.database.clone();
    tauri::async_runtime::spawn_blocking(move || database.with_connection_mut(|connection| import_bundle::import_bundle(connection, &root))).await.map_err(|error| format!("Bundle 导入任务执行失败: {error}"))?
}

#[tauri::command]
fn backup_export(state: State<'_, DesktopState>, destination: String, include_secrets: Option<bool>) -> Result<(), String> {
    backup::backup_export(&state.paths.database, &state.paths.media_products, &state.paths.imports, &state.paths.config, &PathBuf::from(destination), include_secrets.unwrap_or(false)).map_err(|_| "无法创建本地备份".into())
}

#[tauri::command]
fn backup_restore(state: State<'_, DesktopState>, archive: String) -> Result<(), String> {
    let _guard = state.config_lock.lock().map_err(|_| "配置锁不可用".to_owned())?;
    backup::backup_restore(&PathBuf::from(archive), &state.paths.root, &state.database).map_err(|_| "备份校验失败或无法恢复".into())
}

#[derive(Serialize)]
struct UpdateCheck { available: bool, version: Option<String>, notes: Option<String> }
#[tauri::command]
async fn updater_check(app: tauri::AppHandle) -> Result<UpdateCheck, String> {
    use tauri_plugin_updater::UpdaterExt;
    let update = app.updater().map_err(|error| error.to_string())?.check().await.map_err(|error| error.to_string())?;
    Ok(match update { Some(update) => UpdateCheck { available: true, version: Some(update.version), notes: update.body }, None => UpdateCheck { available: false, version: None, notes: None } })
}

#[tauri::command]
async fn updater_install(app: tauri::AppHandle) -> Result<(), String> {
    use tauri_plugin_updater::UpdaterExt;
    if let Some(update) = app.updater().map_err(|error| error.to_string())?.check().await.map_err(|error| error.to_string())? {
        update.download_and_install(|_, _| {}, || {}).await.map_err(|error| error.to_string())?;
        app.restart();
    }
    Ok(())
}

/// 桌面设置页更新查询的轻量结果结构。
#[tauri::command]
async fn updater_check_for_updates(app: tauri::AppHandle) -> Result<UpdaterReport, String> {
    use tauri_plugin_updater::UpdaterExt;
    let update = app.updater().map_err(|error| error.to_string())?.check().await.map_err(|error| error.to_string())?;
    Ok(match update {
        Some(update) => UpdaterReport { status: "available".into(), latest_version: Some(update.version.clone()), message: Some(format!("发现版本 {}，可以安装。", update.version)) },
        None => UpdaterReport { status: "up_to_date".into(), latest_version: None, message: Some("当前已是最新版本。".into()) },
    })
}
#[tauri::command]
async fn updater_install_available(app: tauri::AppHandle) -> Result<(), String> { updater_install(app).await }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdaterReport { status: String, latest_version: Option<String>, message: Option<String> }

#[tauri::command]
async fn sync_now(app: tauri::AppHandle, state: State<'_, DesktopState>) -> Result<(), String> {
    app.emit("sync-requested", ()).map_err(|_| "无法发送同步请求".to_owned())?;
    // 网络 + SQLite 写入移出 macOS 主线程，避免同步期间窗口彩虹菊花卡死。
    let database = state.database.clone();
    let paths = state.paths.clone();
    let config_value = match config::AppConfig::load(&paths.config) {
        Ok(value) => value,
        Err(_) => {
            let error = ozon::persist_sync_command_failure(&database, "ozon", None, "stage=config_load failed_to_read_local_config");
            let _ = app.emit("sync-failed", serde_json::json!({"source":"ozon"}));
            return Err(error);
        }
    };
    let error_config = config_value.clone();
    let worker_database = database.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let mut value = config_value;
        let result = ozon::sync(&worker_database, &value, &paths.media_ozon, None);
        if result.is_ok() { value.sync.last_successful_sync = Some(chrono::Utc::now().timestamp()); value.save(&paths.config).map_err(|_| "phase=config_save 同步已完成但本地同步时间戳保存失败".to_owned())?; }
        Ok::<_, String>(result)
    }).await;
    let outcome = match joined {
        Ok(Ok(result)) => result,
        Ok(Err(error)) => Err(ozon::persist_sync_command_failure(&database, "ozon", Some(&error_config), &error)),
        Err(join_error) => {
            let message = format!("stage=blocking_join {join_error}");
            let error = ozon::persist_sync_command_failure(&database, "ozon", Some(&error_config), &message);
            for source in ["ozon_orders", "ozon_products"] {
                let _ = ozon::fail_running_sync_state(&database, source, &error_config, &message);
            }
            Err(error)
        }
    };
    match outcome {
        Ok(_) => { let _ = app.emit("sync-completed", serde_json::json!({"source":"ozon"})); Ok(()) },
        Err(error) => { let _ = app.emit("sync-failed", serde_json::json!({"source":"ozon"})); Err(error) }
    }
}

pub fn run() {
    if std::env::args().any(|arg| arg == "--mcp-stdio") {
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
        #[cfg(target_os = "windows")]
        let root = std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData/Roaming")).join("com.sellyond.desktop");
        #[cfg(target_os = "macos")]
        let root = home.join("Library/Application Support/com.sellyond.desktop");
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        let root = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".local/share")).join("com.sellyond.desktop");
        let _ = std::fs::create_dir_all(&root);
        if let Ok(database) = db::Database::open(root.join("sellyond.sqlite3")) { mcp::stdio(Arc::new(database), env!("CARGO_PKG_VERSION")); }
        return;
    }
    let builder = tauri::Builder::default();
    // 开发版不注册 updater 插件，避免误连正式更新源或安装正式构建。
    #[cfg(not(feature = "dev-build"))]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    builder
        .setup(|app| {
            let app_data_dir = app.path().app_data_dir()?;
            let paths = storage::StoragePaths::initialize(app_data_dir)?;
            let database = Arc::new(db::Database::open(&paths.database)?);
            // 在调度器与 WebView 命令开放之前恢复上次进程遗留的 run；持久化失败则阻止同步入口启动。
            ozon::recover_stale_sync_state(&database)?;
            let value = config::AppConfig::load(&paths.config)?;
            let http = if value.mcp.http_enabled { Some(mcp::start_http(database.clone(), &value.mcp.bind_host, value.mcp.port, value.mcp.bearer_token.clone().ok_or("MCP HTTP bearer token missing")?, env!("CARGO_PKG_VERSION").into())?) } else { None };
            app.manage(business::BusinessState { database: database.clone(), paths: paths.clone() });
            app.manage(DesktopState { paths: paths.clone(), database: database.clone(), config_lock: Mutex::new(()), http: Mutex::new(http) });
            // 托盘菜单由独立模块建立。
            tray::build(app)?;
            let handle = app.handle().clone();
            let scheduler_paths = paths.clone();
            let scheduler_database = database.clone();
            scheduler::start(value.sync, move || {
                let config = match config::AppConfig::load(&scheduler_paths.config) { Ok(value) => value, Err(_) => return false };
                let _ = handle.emit("sync-started", serde_json::json!({"source":"ozon"}));
                let result = ozon::sync(&scheduler_database, &config, &scheduler_paths.media_ozon, None).is_ok();
                if result {
                    let _ = persist_scheduler_sync_success(&scheduler_paths.config);
                    let _ = handle.emit("sync-completed", serde_json::json!({"source":"ozon"}));
                } else {
                    let _ = handle.emit("sync-failed", serde_json::json!({"source":"ozon"}));
                }
                result
            }, Arc::new(std::sync::atomic::AtomicBool::new(false)));
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let state = window.app_handle().state::<DesktopState>();
                let action = config::AppConfig::load(&state.paths.config).map(|value| value.ui.close_action).unwrap_or_default();
                if action == config::CloseAction::Tray { api.prevent_close(); let _ = window.hide(); }
            }
        })
        .invoke_handler(tauri::generate_handler![system_desktop_ping, diagnostics_open_devtools, config_get_masked, config_save_ozon_store, mcp_rotate_token, db_health, import_bundle, mcp_get_status, mcp_set_http_enabled, backup_export, backup_restore, updater_check, updater_install, config_get_desktop_settings, config_save_desktop_store, config_remove_desktop_store, mcp_rotate_http_token, mcp_set_http_port, desktop_set_close_action, backup_export_zip, backup_restore_zip, updater_check_for_updates, updater_install_available, sync_now, business::ozon_orders_list, business::ozon_order_detail, business::ozon_order_status_counts, business::ozon_sync_state, business::ozon_sync_now, business::ozon_orders_sync_now, business::ozon_products_sync_now, business::online_products_list, business::online_product_image, business::procurement_documents_list, business::procurement_document_detail, business::procurement_document_save, business::procurement_mark_purpose, business::procurement_import_1688, business::procurement_parse_1688_file, business::procurement_import_1688_file, business::products_list, business::product_save, business::master_data_skus, business::sku_save, business::sku_mapping_save, business::sku_mapping_delete, business::sku_mappings_list, business::suppliers_list, business::supplier_save, business::supplier_deactivate, business::keyword_sku_view, business::keyword_query_view, business::keyword_serp_view, business::keyword_translation_view, business::keyword_batch_view, business::keyword_run_view, business::keyword_job_view, business::keyword_review_write])
        .run(tauri::generate_context!())
        .expect("启动 SellYond 桌面应用失败");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scheduler_success_persists_last_successful_sync_timestamp() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("config.json");
        let config = config::AppConfig::default();
        config.save(&config_path).unwrap();
        assert!(config::AppConfig::load(&config_path).unwrap().sync.last_successful_sync.is_none());
        persist_scheduler_sync_success(&config_path).unwrap();
        let saved = config::AppConfig::load(&config_path).unwrap();
        assert!(saved.sync.last_successful_sync.is_some());
    }

    #[test]
    fn latest_sync_state_snapshot_returns_per_source_states_and_prefers_running() {
        let db = db::Database::open(":memory:").unwrap();
        db.execute("INSERT INTO sync_state(organization_id,source,status,started_at,finished_at,last_success_at,error_code) VALUES
            ('local','ozon_orders','succeeded','2026-12-31T08:00:00Z','2026-12-31T08:05:00Z','2026-12-31T08:05:00Z',NULL),
            ('local','ozon_products','running','2026-12-31T07:00:00Z',NULL,'2026-12-31T06:58:00Z',NULL)", &[]).unwrap();
        let snapshot = latest_sync_state_snapshot(&db).unwrap();
        assert_eq!(snapshot.last_sync_source.as_deref(), Some("ozon_products"));
        assert_eq!(snapshot.last_sync_status, "running");
        assert_eq!(snapshot.last_sync_started_at.as_deref(), Some("2026-12-31T07:00:00Z"));
        assert_eq!(snapshot.last_synced_at.as_deref(), Some("2026-12-31T06:58:00Z"));
        assert_eq!(snapshot.sync_states.len(), 2);
    }
}
