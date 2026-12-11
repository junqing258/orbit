//! Orbit 的业务层：应用状态、Agent 服务、Bot 网关、事件桥和静态服务管理。
//! 不依赖桌面壳，既可以嵌入桌面应用，也可以由独立的后端服务运行。
pub mod agent_service;
pub mod bot;
pub mod ccswitch;
pub mod commands;
pub mod composer_catalog;
pub mod events;
pub mod file_actions;
pub mod state;
pub mod static_server;

use std::sync::Arc;

use orbit_provider_ccswitch::spawn_ccswitch_watcher;
use serde_json::json;
use tokio::runtime::Handle;

pub use state::{AppState, EventSink};

/// 启动全部后台服务：事件桥、Bot 监听与自动连接、任务结果回报、CC Switch 监听和静态服务。
/// 只能在 tokio 运行时内调用。
pub async fn start_background_services(state: Arc<AppState>) {
    let runtime = Handle::current();
    events::spawn_event_bridge(state.clone());
    bot::spawn_bot_event_listener(state.clone());
    bot::spawn_task_report_dispatcher(state.clone());
    bot::spawn_auto_connect_bots(state.clone());

    // 文件监听器的回调运行在通知线程上，需要显式回到 tokio 运行时。
    let state_for_watch = state.clone();
    let runtime_for_watch = runtime.clone();
    let watcher = spawn_ccswitch_watcher(move |loaded| {
        let state_inner = state_for_watch.clone();
        runtime_for_watch.spawn(async move {
            *state_inner.ccswitch_status.write().await = loaded.status.clone();
            *state_inner.ccswitch_records.write().await = loaded.records;
            if let Ok(providers) = state_inner.all_providers().await {
                state_inner.emit(
                    "provider:config_refreshed",
                    json!({
                        "providers": providers,
                        "ccswitchDetected": loaded.status.installed,
                    }),
                );
            }
        });
    });

    if let Ok(mut guard) = state.watcher_guard.lock() {
        *guard = watcher;
    }

    let state_for_static = state.clone();
    runtime.spawn(async move {
        let settings = state_for_static.db.load_settings().unwrap_or_default();
        let status = state_for_static
            .static_server
            .apply_config(static_server::to_server_config(&settings.static_server))
            .await;
        state_for_static.emit("static_server:status_changed", &status);
    });
}
