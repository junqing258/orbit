mod native_commands;

use std::sync::Arc;

use orbit_app::{bot, commands, composer_catalog, state::AppState, static_server, EventSink};
use tauri::{AppHandle, Emitter, Manager};
use tracing_subscriber::EnvFilter;

/// 把后端事件转成 Tauri 事件，供桌面壳的页面接收。
struct TauriEventSink(AppHandle);

impl EventSink for TauriEventSink {
    fn emit(&self, event: &str, payload: serde_json::Value) {
        let _ = self.0.emit(event, payload);
    }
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
            tauri::async_runtime::block_on(orbit_app::start_background_services(state.clone()));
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
