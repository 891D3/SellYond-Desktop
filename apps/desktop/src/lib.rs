pub mod config;
pub mod db;
pub mod import_bundle;
pub mod storage;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{path::PathBuf, sync::Mutex};
use tauri::{tray::TrayIconBuilder, Manager, State};

struct DesktopState { paths: storage::StoragePaths, database: db::Database, config_lock: Mutex<()> }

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
    value.save(&state.paths.config).map_err(|_| "无法保存本地配置".to_owned())?;
    Ok(value.masked())
}

#[tauri::command]
fn db_health(state: State<'_, DesktopState>) -> Result<db::DbHealth, String> { state.database.health().map_err(|_| "本地数据库健康检查失败".into()) }

#[tauri::command]
fn import_bundle(state: State<'_, DesktopState>, path: String) -> Result<import_bundle::ImportReport, String> {
    let requested_root = PathBuf::from(path);
    if !requested_root.is_dir() { return Err("Bundle 目录不存在".into()); }
    let root = requested_root.canonicalize().map_err(|_| "无法访问 Bundle 目录".to_owned())?;
    let imports_root = state.paths.imports.canonicalize().map_err(|_| "本地导入目录不可用".to_owned())?;
    if !root.starts_with(imports_root) { return Err("Bundle 必须位于应用本地 imports 目录".into()); }
    state.database.with_connection_mut(|connection| import_bundle::import_bundle(connection, &root))
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let app_data_dir = app.path().app_data_dir()?;
            let paths = storage::StoragePaths::initialize(app_data_dir)?;
            let database = db::Database::open(&paths.database)?;
            app.manage(DesktopState { paths, database, config_lock: Mutex::new(()) });
            // M0 先提供常驻托盘图标；后续桌面交互再扩充托盘菜单。
            let icon = app
                .default_window_icon()
                .expect("Tauri 配置中缺少默认应用图标")
                .clone();
            TrayIconBuilder::new().icon(icon).build(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![system_desktop_ping, config_get_masked, config_save_ozon_store, mcp_rotate_token, db_health, import_bundle])
        .run(tauri::generate_context!())
        .expect("启动 SellYond 桌面应用失败");
}
