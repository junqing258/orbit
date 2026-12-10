use std::path::PathBuf;
use std::sync::mpsc;
use std::time::Duration;

use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use tracing::{debug, warn};

use crate::ccswitch::{default_ccswitch_dir, load_ccswitch_from_dir, CcSwitchLoadResult};

/// Watches `~/.cc-switch` for configuration changes with 300ms debounce.
/// Uses a dedicated OS thread so it can be started safely from non-Tokio threads (e.g. Tauri setup)
/// and never blocks async executor threads with synchronous SQLite/file reads.
pub fn spawn_ccswitch_watcher<F>(on_refresh: F) -> Option<RecommendedWatcher>
where
    F: Fn(CcSwitchLoadResult) + Send + Sync + 'static,
{
    let dir: PathBuf = default_ccswitch_dir()?;
    if !dir.exists() {
        debug!(
            "CC Switch directory {} not found; watcher skipped",
            dir.display()
        );
        return None;
    }

    let (tx, rx) = mpsc::sync_channel::<()>(16);
    let mut watcher = match RecommendedWatcher::new(
        move |res: notify::Result<Event>| {
            if res.is_ok() {
                let _ = tx.try_send(());
            }
        },
        Config::default(),
    ) {
        Ok(w) => w,
        Err(err) => {
            warn!("failed to create CC Switch watcher: {err}");
            return None;
        }
    };

    if let Err(err) = watcher.watch(&dir, RecursiveMode::NonRecursive) {
        warn!(
            "failed to watch CC Switch directory {}: {err}",
            dir.display()
        );
        return None;
    }

    let watch_dir = dir.clone();
    let _ = std::thread::Builder::new()
        .name("orbit-ccswitch-watcher".into())
        .spawn(move || {
            while rx.recv().is_ok() {
                // 300ms debounce: coalesce bursts of file/WAL writes into a single reload.
                while rx.recv_timeout(Duration::from_millis(300)).is_ok() {}
                let result = load_ccswitch_from_dir(&watch_dir);
                if result.status.last_error.is_none() {
                    on_refresh(result);
                } else {
                    warn!(
                        "CC Switch refresh skipped due to parse error: {:?}",
                        result.status.last_error
                    );
                }
            }
        });

    Some(watcher)
}
