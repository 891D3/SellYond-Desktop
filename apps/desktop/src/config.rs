//! 本机配置文件读写；IPC 输出只暴露脱敏字段。
use serde::{Deserialize, Serialize};
use std::{fs::{self, OpenOptions}, io::{self, Write}, path::Path};

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AppConfig { pub ozon_store_name: Option<String>, pub ozon_client_id: Option<String>, pub ozon_api_key: Option<String>, pub ozon_environment: Option<String>, pub mcp_token_hash: Option<String>, pub mcp_token_suffix: Option<String>, pub mcp: McpConfig, pub ui: UiConfig, pub sync: SyncConfig }

/// 桌面窗口关闭策略；缺省时保留托盘进程。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CloseAction { Tray, Quit }
impl Default for CloseAction { fn default() -> Self { Self::Tray } }
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UiConfig { pub close_action: CloseAction }
/// 仅保存同步间隔与成功时间戳；不包含自动备份设置。
#[derive(Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SyncConfig { pub interval_hours: u64, pub last_successful_sync: Option<i64> }
impl Default for SyncConfig { fn default() -> Self { Self { interval_hours: 24, last_successful_sync: None } } }

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct McpConfig { pub http_enabled: bool, pub bind_host: String, pub port: u16, pub bearer_token: Option<String> }

impl Default for McpConfig { fn default() -> Self { Self { http_enabled: false, bind_host: "127.0.0.1".into(), port: default_mcp_port(), bearer_token: None } } }

/// 开发构建使用独立端口，避免与正式版本机 MCP HTTP 服务冲突。
const fn default_mcp_port() -> u16 {
    if cfg!(feature = "dev-build") { 17891 } else { 17890 }
}

#[derive(Serialize)]
pub struct MaskedConfig { pub ozon_store_name: Option<String>, pub ozon_client_id: Option<String>, pub ozon_api_key: Option<String>, pub mcp_token: Option<String> }

fn mask(secret: Option<&str>) -> Option<String> { secret.filter(|value| !value.is_empty()).map(|value| format!("****{}", value.chars().rev().take(4).collect::<String>().chars().rev().collect::<String>())) }

impl AppConfig {
    pub fn load(path: &Path) -> io::Result<Self> {
        if !path.exists() { return Ok(Self::default()); }
        let bytes = fs::read(path)?;
        serde_json::from_slice(&bytes).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
    }

    /// 以受限权限原子替换配置文件，不把配置内容写入日志。
    pub fn save(&self, path: &Path) -> io::Result<()> {
        let bytes = serde_json::to_vec_pretty(self).map_err(io::Error::other)?;
        let parent = path.parent().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "配置路径缺少父目录"))?;
        let file_name = path.file_name().and_then(|name| name.to_str()).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "配置文件名无效"))?;
        let (temp, mut file) = (0..32).find_map(|_| {
            let mut nonce = [0_u8; 16];
            getrandom::getrandom(&mut nonce).ok()?;
            let suffix = nonce.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
            let temp = parent.join(format!(".{file_name}.{suffix}.tmp"));
            let mut options = OpenOptions::new();
            options.create_new(true).write(true);
            #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
            match options.open(&temp) {
                Ok(file) => Some((temp, file)),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => None,
                Err(_) => None,
            }
        }).ok_or_else(|| io::Error::new(io::ErrorKind::AlreadyExists, "无法创建唯一配置临时文件"))?;
        let write_result = (|| {
            file.write_all(&bytes)?;
            file.sync_all()?;
            #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; file.set_permissions(fs::Permissions::from_mode(0o600))?; }
            drop(file);
            fs::rename(&temp, path)
        })();
        if write_result.is_err() { let _ = fs::remove_file(temp); }
        write_result
    }

    pub fn masked(&self) -> MaskedConfig { MaskedConfig { ozon_store_name: self.ozon_store_name.clone(), ozon_client_id: mask(self.ozon_client_id.as_deref()), ozon_api_key: mask(self.ozon_api_key.as_deref()), mcp_token: mask(self.mcp_token_suffix.as_deref()) } }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn masking_never_returns_plaintext_and_permissions_are_private() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let config = AppConfig { ozon_store_name: Some("店铺".into()), ozon_client_id: Some("client-abcdefgh".into()), ozon_api_key: Some("secret-1234".into()), mcp_token_hash: None, mcp_token_suffix: None, ..AppConfig::default() };
        config.save(&path).unwrap();
        let masked = config.masked();
        assert_eq!(masked.ozon_api_key.as_deref(), Some("****1234"));
        assert!(!serde_json::to_string(&masked).unwrap().contains("secret-1234"));
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
            let stale_temp = dir.path().join("config.json.tmp");
            fs::write(&stale_temp, "must remain unchanged").unwrap();
            fs::set_permissions(&stale_temp, fs::Permissions::from_mode(0o666)).unwrap();
            config.save(&path).unwrap();
            assert_eq!(fs::read_to_string(stale_temp).unwrap(), "must remain unchanged");
            assert_eq!(fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }
    #[test]
    fn parses_close_action_and_default_is_tray() {
        let default = AppConfig::default();
        assert_eq!(default.ui.close_action, CloseAction::Tray);
        let parsed: AppConfig = serde_json::from_str(r#"{"ui":{"closeAction":"quit"},"sync":{"intervalHours":6}}"#).unwrap();
        assert_eq!(parsed.ui.close_action, CloseAction::Quit);
        assert_eq!(parsed.sync.interval_hours, 6);
    }
    #[test]
    fn default_mcp_port_matches_build_channel() {
        assert_eq!(McpConfig::default().port, default_mcp_port());
        #[cfg(feature = "dev-build")]
        assert_eq!(McpConfig::default().port, 17891);
        #[cfg(not(feature = "dev-build"))]
        assert_eq!(McpConfig::default().port, 17890);
    }
}
