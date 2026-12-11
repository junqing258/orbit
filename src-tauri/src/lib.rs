mod agent_service;
mod bot;
mod ccswitch;
mod commands;
mod composer_catalog;
mod events;
mod file_actions;
mod native_commands;
mod state;
mod static_server;

use std::sync::Arc;

use orbit_provider_ccswitch::spawn_ccswitch_watcher;
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};
use tokio::runtime::Handle;
use tracing_subscriber::EnvFilter;

use crate::events::spawn_event_bridge;
use crate::state::{AppState, EventSink};

/// 把后端事件转成 Tauri 事件，供桌面壳的页面接收。
struct TauriEventSink(AppHandle);

impl EventSink for TauriEventSink {
    fn emit(&self, event: &str, payload: serde_json::Value) {
        let _ = self.0.emit(event, payload);
    }
}

/// 启动全部后台服务：事件桥、Bot 监听与自动连接、任务结果回报、CC Switch 监听和静态服务。
/// 只能在 tokio 运行时内调用。
pub async fn start_background_services(state: Arc<AppState>) {
    let runtime = Handle::current();
    spawn_event_bridge(state.clone());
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .try_init();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(move |app| {
            let state = Arc::new(
                AppState::initialize(Arc::new(TauriEventSink(app.handle().clone())))
                    .expect("failed to initialize Orbit state"),
            );
            tauri::async_runtime::block_on(start_background_services(state.clone()));
            app.manage(state);

            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_title("Orbit — Coding Agent Workbench");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            native_commands::file_open,
            native_commands::file_action,
            commands::workspace_list,
            commands::workspace_add,
            commands::workspace_rename,
            commands::workspace_remove,
            composer_catalog::workspace_search_files,
            composer_catalog::slash_commands_list,
            commands::session_list,
            commands::session_create,
            commands::session_fork,
            commands::session_rename,
            commands::session_archive,
            commands::session_delete,
            commands::session_get_messages,
            commands::session_suggest_next_step,
            commands::provider_list,
            commands::provider_refresh,
            commands::provider_set_default,
            commands::ccswitch_open,
            commands::provider_test,
            commands::provider_list_models,
            commands::agent_send_turn,
            commands::agent_interrupt_turn,
            commands::agent_respond_approval,
            commands::runtime_list,
            commands::request_route_list,
            commands::runtime_stop,
            commands::diff_workspace_status,
            commands::workspace_git_branch,
            commands::diff_get_file_hunks,
            commands::settings_get,
            commands::settings_update,
            commands::codex_detect,
            static_server::static_server_status,
            static_server::static_server_restart,
            static_server::static_site_list,
            static_server::static_site_publish_path,
            static_server::static_site_delete,
            static_server::static_site_clear,
            bot::bot_channel_list,
            bot::bot_wechat_qr_start,
            bot::bot_wechat_qr_cancel,
            bot::bot_channel_update,
            bot::bot_channel_connect,
            bot::bot_channel_disconnect,
            bot::bot_channel_unbind,
            bot::bot_message_logs,
            bot::bot_bindings_list,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Orbit desktop application")
        .run(move |app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                let state = app_handle.state::<Arc<AppState>>().inner().clone();
                tauri::async_runtime::block_on(async move {
                    state.bot_gateway.shutdown().await;
                    state.static_server.shutdown().await;
                });
            }
        });
}
