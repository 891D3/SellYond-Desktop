//! 手工触发与间隔补跑调度；成功时间只由明确成功回执更新。
use crate::config::SyncConfig;
use std::{sync::{atomic::{AtomicBool, Ordering}, Arc}, thread, time::{Duration, SystemTime, UNIX_EPOCH}};

/// 判断启动时是否需要补发同步请求。
pub fn catch_up_due(config: &SyncConfig, now_seconds: i64) -> bool {
    let threshold = config.interval_hours.saturating_mul(3600).min(i64::MAX as u64) as i64;
    config.last_successful_sync.map_or(true, |last| now_seconds.saturating_sub(last) >= threshold)
}

/// 周期性检查配置，达到间隔后仅发出同步请求，不伪造成功状态。
pub fn start<F>(mut config: SyncConfig, mut request: F, stop: Arc<AtomicBool>) -> thread::JoinHandle<()>
where F: FnMut() -> bool + Send + 'static {
    thread::spawn(move || {
        loop {
            if stop.load(Ordering::Relaxed) { break; }
            let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64;
            if catch_up_due(&config, now) {
                // 只有真实同步完成后才推进防抖时间，失败会继续重试。
                if request() { config.last_successful_sync = Some(now); }
            }
            thread::sleep(Duration::from_secs(30));
        }
    })
}

#[cfg(test)] mod tests {
    use super::*;
    #[test] fn catch_up_uses_configured_interval_and_last_success() {
        let config = SyncConfig { interval_hours: 4, last_successful_sync: Some(10_000), };
        assert!(!catch_up_due(&config, 10_000 + 4 * 3600 - 1));
        assert!(catch_up_due(&config, 10_000 + 4 * 3600));
        assert!(catch_up_due(&SyncConfig::default(), 0));
    }
}
