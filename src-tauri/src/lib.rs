mod native_commands;

use std::sync::Arc;

use orbit_app::state::AppState;
use orbit_app::EventSink;
use tauri::{AppHandle, Emitter, Manager};
use tracing_subscriber::EnvFilter;

/// 把后端事件转成 Tauri 事件，供桌面壳的页面接收。
struct TauriEventSink(AppHandle);

impl EventSink for TauriEventSink {
    fn emit(&self, event: &str, payload: serde_json::Value) {
        let _ = self.0.emit(event, payload);
    }
}

// TEMP-STEP2: 过渡期的 Tauri 命令。前端把参数放在 `args` 里传入，
// 这里统一转给 orbit_app::dispatch。第 4 步前端改用 HTTP 后删除。
macro_rules! orbit_commands {
    ($($name:ident),* $(,)?) => {
        $(
            #[tauri::command]
            async fn $name(
                state: tauri::State<'_, Arc<AppState>>,
                args: serde_json::Value,
            ) -> Result<serde_json::Value, String> {
                orbit_app::dispatch(&state, stringify!($name), args)
                    .await
                    .unwrap_or_else(|| Err(format!("未知命令: {}", stringify!($name))))
            }
        )*

        /// 把全部命令（含两个原生命令）注册到桌面壳。
        fn register_commands<R: tauri::Runtime>(
            builder: tauri::Builder<R>,
        ) -> tauri::Builder<R> {
            builder.invoke_handler(tauri::generate_handler![
                native_commands::file_open,
                native_commands::file_action,
                $($name),*
            ])
        }
    };
}

orbit_commands! {
    workspace_list, workspace_add, workspace_rename, workspace_remove,
    workspace_search_files, slash_commands_list,
    session_list, session_create, session_fork, session_rename, session_archive,
    session_delete, session_get_messages, session_suggest_next_step,
    provider_list, provider_refresh, provider_set_default, ccswitch_open,
    provider_test, provider_list_models,
    agent_send_turn, agent_interrupt_turn, agent_respond_approval,
    runtime_list, request_route_list, runtime_stop,
    diff_workspace_status, workspace_git_branch, diff_get_file_hunks,
    settings_get, settings_update, codex_detect,
    static_server_status, static_server_restart, static_site_list,
    static_site_publish_path, static_site_delete, static_site_clear,
    bot_channel_list, bot_wechat_qr_start, bot_wechat_qr_cancel,
    bot_channel_update, bot_channel_connect, bot_channel_disconnect,
    bot_channel_unbind, bot_message_logs, bot_bindings_list,
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .try_init();

    register_commands(tauri::Builder::default())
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
