pub mod ccswitch;
pub mod test_conn;
pub mod watcher;

pub use ccswitch::{
    compute_config_version, detect_ccswitch_status, load_ccswitch_codex_providers,
    load_ccswitch_from_dir, CcSwitchLoadResult, CcSwitchProviderRecord, CcSwitchStatus,
};
pub use test_conn::{test_provider_connection, ProviderTestResult};
pub use watcher::spawn_ccswitch_watcher;
