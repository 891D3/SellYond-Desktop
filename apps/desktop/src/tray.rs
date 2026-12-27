//! Tauri 系统托盘菜单与窗口动作。
use tauri::{menu::{MenuBuilder, MenuItemBuilder}, tray::{TrayIcon, TrayIconBuilder}, Emitter, Manager};

/// 建立托盘菜单并把业务动作通知桌面窗口。
pub fn build(app: &tauri::App) -> tauri::Result<TrayIcon<tauri::Wry>> {
    let icon = app.default_window_icon().expect("Tauri 配置中缺少默认应用图标").clone();
    let open = MenuItemBuilder::with_id("open", "打开窗口").build(app)?;
    let sync = MenuItemBuilder::with_id("sync", "立即同步").build(app)?;
    let updates = MenuItemBuilder::with_id("updates", "检查更新").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "退出").build(app)?;
    let menu = MenuBuilder::new(app).items(&[&open, &sync, &updates, &quit]).build()?;
    TrayIconBuilder::new().icon(icon).menu(&menu).on_menu_event(|app, event| match event.id().as_ref() {
        "open" => { if let Some(window) = app.get_webview_window("main") { let _ = window.show(); let _ = window.set_focus(); } },
        "sync" => { let _ = app.emit("sync-requested", ()); },
        "updates" => { let _ = app.emit("updater-check-requested", ()); },
        "quit" => app.exit(0), _ => {},
    }).build(app)
}
