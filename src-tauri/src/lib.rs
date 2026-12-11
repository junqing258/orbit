mod ccswitch;
mod commands;
mod composer_catalog;
mod events;
mod file_actions;
mod state;

use std::sync::Arc;

use orbit_provider_ccswitch::spawn_ccswitch_watcher;
use serde_json::json;
use tauri::{Emitter, Manager};
use tracing_subscriber::EnvFilter;

use crate::events::spawn_event_bridge;
use crate::state::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .try_init();

    let app_state = Arc::new(AppState::initialize().expect("failed to initialize Orbit state"));
    let setup_state = app_state.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(app_state)
        .setup(move |app| {
            let handle = app.handle().clone();
            spawn_event_bridge(handle.clone(), setup_state.clone());

            let state_for_watch = setup_state.clone();
            let handle_for_watch = handle.clone();
            let watcher = spawn_ccswitch_watcher(move |loaded| {
                let state_inner = state_for_watch.clone();
                let handle_inner = handle_for_watch.clone();
                tauri::async_runtime::spawn(async move {
                    *state_inner.ccswitch_status.write().await = loaded.status.clone();
                    *state_inner.ccswitch_records.write().await = loaded.records;
                    if let Ok(providers) = state_inner.all_providers().await {
                        let _ = handle_inner.emit(
                            "provider:config_refreshed",
                            json!({
                                "providers": providers,
                                "ccswitchDetected": loaded.status.installed,
                            }),
                        );
                    }
                });
            });

            if let Ok(mut guard) = setup_state.watcher_guard.lock() {
                *guard = watcher;
            }

            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_title("Orbit — Coding Agent Workbench");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::file_open,
            file_actions::file_action,
            commands::workspace_list,
            commands::workspace_add,
            commands::workspace_rename,
            commands::workspace_remove,
            composer_catalog::workspace_search_files,
            composer_catalog::slash_commands_list,
            commands::session_list,
            commands::session_create,
            commands::session_rename,
            commands::session_archive,
            commands::session_delete,
            commands::session_get_messages,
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
            commands::diff_get_file_hunks,
            commands::settings_get,
            commands::settings_update,
            commands::codex_detect,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Orbit desktop application");
}
