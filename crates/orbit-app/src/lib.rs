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

use orbit_core::AgentAdapter;
use orbit_provider_ccswitch::spawn_ccswitch_watcher;
use serde_json::json;
use tokio::runtime::Handle;

pub use state::{AppState, EventSink};

/// 生成 RPC 分发函数 [`dispatch`]：把命令名和 JSON 参数交给对应的业务函数。
/// `with_args` 列出带参数的命令（`"命令名" => 函数, 参数结构体`），`without_args` 列出无参数的命令。
/// 参数结构体都使用 camelCase，与原来 Tauri 命令接收的参数键一致。
macro_rules! rpc_commands {
    (
        with_args { $($name:literal => $func:path, $args:ty;)* }
        without_args { $($bare:literal => $bare_func:path;)* }
    ) => {
        /// 按命令名调用对应的函数；未知命令返回 `None`。
        pub async fn dispatch(
            state: &Arc<AppState>,
            cmd: &str,
            args: serde_json::Value,
        ) -> Option<std::result::Result<serde_json::Value, String>> {
            match cmd {
                $($name => {
                    let args: $args = match serde_json::from_value(args) {
                        Ok(args) => args,
                        Err(error) => return Some(Err(format!("参数无效: {error}"))),
                    };
                    Some(to_json({ $func }(state, args).await))
                })*
                $($bare => Some(to_json({ $bare_func }(state).await)),)*
                _ => None,
            }
        }
    };
}

fn to_json<T: serde::Serialize>(
    result: std::result::Result<T, String>,
) -> std::result::Result<serde_json::Value, String> {
    result.and_then(|value| serde_json::to_value(value).map_err(|error| error.to_string()))
}

rpc_commands! {
    with_args {
        "workspace_add" => commands::workspace_add, commands::WorkspaceAddArgs;
        "workspace_rename" => commands::workspace_rename, commands::WorkspaceRenameArgs;
        "workspace_remove" => commands::workspace_remove, commands::WorkspaceRemoveArgs;
        "workspace_search_files" => composer_catalog::workspace_search_files, composer_catalog::WorkspaceSearchFilesArgs;
        "slash_commands_list" => composer_catalog::slash_commands_list, composer_catalog::SlashCommandsListArgs;
        "session_list" => commands::session_list, commands::SessionListArgs;
        "session_create" => commands::session_create, commands::SessionCreateArgs;
        "session_fork" => commands::session_fork, commands::SessionForkArgs;
        "session_rename" => commands::session_rename, commands::SessionRenameArgs;
        "session_archive" => commands::session_archive, commands::SessionArchiveArgs;
        "session_delete" => commands::session_delete, commands::SessionDeleteArgs;
        "session_get_messages" => commands::session_get_messages, commands::SessionGetMessagesArgs;
        "session_suggest_next_step" => commands::session_suggest_next_step, commands::SessionSuggestNextStepArgs;
        "provider_set_default" => commands::provider_set_default, commands::ProviderSetDefaultArgs;
        "provider_test" => commands::provider_test, commands::ProviderTestArgs;
        "provider_list_models" => commands::provider_list_models, commands::ProviderListModelsArgs;
        "agent_send_turn" => commands::agent_send_turn, commands::AgentSendTurnArgs;
        "agent_interrupt_turn" => commands::agent_interrupt_turn, commands::AgentInterruptTurnArgs;
        "agent_respond_approval" => commands::agent_respond_approval, commands::AgentRespondApprovalArgs;
        "file_action" => file_actions::file_action, file_actions::FileActionArgs;
        "file_copy" => file_actions::file_copy, file_actions::FileCopyArgs;
        "request_route_list" => commands::request_route_list, commands::RequestRouteListArgs;
        "runtime_stop" => commands::runtime_stop, commands::RuntimeStopArgs;
        "diff_workspace_status" => commands::diff_workspace_status, commands::DiffWorkspaceStatusArgs;
        "workspace_git_branch" => commands::workspace_git_branch, commands::WorkspaceGitBranchArgs;
        "diff_get_file_hunks" => commands::diff_get_file_hunks, commands::DiffGetFileHunksArgs;
        "settings_update" => commands::settings_update, commands::SettingsUpdateArgs;
        "codex_detect" => commands::codex_detect, commands::CodexDetectArgs;
        "static_site_publish_path" => static_server::static_site_publish_path, static_server::StaticSitePublishPathArgs;
        "static_site_delete" => static_server::static_site_delete, static_server::StaticSiteDeleteArgs;
        "bot_wechat_qr_start" => bot::bot_wechat_qr_start, bot::BotWechatQrStartArgs;
        "bot_channel_update" => bot::bot_channel_update, bot::BotChannelUpdateArgs;
        "bot_channel_connect" => bot::bot_channel_connect, bot::BotChannelConnectArgs;
        "bot_channel_disconnect" => bot::bot_channel_disconnect, bot::BotChannelDisconnectArgs;
        "bot_channel_unbind" => bot::bot_channel_unbind, bot::BotChannelUnbindArgs;
        "bot_message_logs" => bot::bot_message_logs, bot::BotMessageLogsArgs;
    }
    without_args {
        "workspace_list" => commands::workspace_list;
        "provider_list" => commands::provider_list;
        "provider_refresh" => commands::provider_refresh;
        "ccswitch_open" => commands::ccswitch_open;
        "runtime_list" => commands::runtime_list;
        "settings_get" => commands::settings_get;
        "static_server_status" => static_server::static_server_status;
        "static_server_restart" => static_server::static_server_restart;
        "static_site_list" => static_server::static_site_list;
        "static_site_clear" => static_server::static_site_clear;
        "bot_channel_list" => bot::bot_channel_list;
        "bot_wechat_qr_cancel" => bot::bot_wechat_qr_cancel;
        "bot_bindings_list" => bot::bot_bindings_list;
        "approval_list_pending" => commands::approval_list_pending;
    }
}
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
                let default_provider_id = state_inner.effective_default_provider_id().await;
                state_inner.emit(
                    "provider:config_refreshed",
                    json!({
                        "providers": providers,
                        "ccswitchDetected": loaded.status.installed,
                        "defaultProviderId": default_provider_id,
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

/// 停止后端持有的子进程和外围服务。调用方应先停止接收新的界面请求。
pub async fn shutdown_background_services(state: &AppState) {
    for runtime in state.runtime_pool.list().await {
        if let Err(error) = state.codex_adapter.stop(&runtime.id).await {
            tracing::warn!(runtime_id = %runtime.id, %error, "failed to stop runtime during shutdown");
        }
    }
    state.bot_gateway.shutdown().await;
    state.static_server.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use orbit_storage::OrbitDb;
    use serde_json::json;

    #[tokio::test]
    async fn commands_accept_camel_case_arguments_and_report_unknown_names() {
        let state = Arc::new(AppState::in_memory(OrbitDb::open_in_memory().unwrap()));

        let added = dispatch(
            &state,
            "workspace_add",
            json!({ "rootPath": "/tmp/orbit-rpc", "name": "示例" }),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(added["name"], "示例");

        let listed = dispatch(&state, "workspace_list", json!({}))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(listed.as_array().unwrap().len(), 1);

        let missing = dispatch(&state, "workspace_rename", json!({ "id": "ws" }))
            .await
            .unwrap()
            .unwrap_err();
        assert!(missing.starts_with("参数无效"), "{missing}");

        let renamed = dispatch(
            &state,
            "workspace_rename",
            json!({ "id": added["id"], "name": "新名字" }),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(renamed, json!(null));

        assert!(dispatch(&state, "not_a_command", json!({})).await.is_none());
    }
}
