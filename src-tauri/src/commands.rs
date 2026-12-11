use std::path::{Path, PathBuf};
use std::sync::Arc;

use orbit_core::{
    AgentAdapter, AgentType, AppSettings, ApprovalDecisionKind, MessageItem, Provider,
    ProviderModel, RuntimeInfo, Session, Workspace,
};
use orbit_git::{
    compute_structured_diff, git_show_head_file, list_git_status, StructuredFileDiff,
    WorkingTreeEntry,
};
use orbit_provider_ccswitch::{
    fetch_provider_models, load_ccswitch_codex_providers, load_default_env_codex_models,
    test_provider_connection, CcSwitchStatus, ProviderTestResult,
};
use orbit_runtime_codex::{detect_codex_binary, CodexBinaryInfo};
use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;

use crate::agent_service::{self, InterruptTurnOutput, SendTurnInput, SendTurnOutput};
use crate::state::AppState;

type CmdResult<T> = std::result::Result<T, String>;

fn map_err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

pub(crate) fn resolve_message_file(path: &str, root: Option<&Path>, home: &Path) -> CmdResult<PathBuf> {
    if path.trim().is_empty() || path.chars().any(char::is_control) {
        return Err("文件路径无效".into());
    }
    let resolved = if let Some(relative) = path.strip_prefix("~/") {
        home.join(relative)
    } else if Path::new(path).is_absolute() {
        PathBuf::from(path)
    } else {
        root.ok_or("请先选择文件所属项目")?.join(path)
    };
    resolved.canonicalize().map_err(|err| format!("无法访问文件「{}」：{err}", resolved.display()))
}

#[tauri::command]
pub fn file_open(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    path: String,
    workspace_id: Option<String>,
) -> CmdResult<()> {
    let workspace = workspace_id.as_deref()
        .map(|id| state.db.get_workspace(id)).transpose().map_err(map_err)?.flatten();
    let home = app.path().home_dir().map_err(map_err)?;
    let resolved = resolve_message_file(&path, workspace.as_ref().map(|ws| Path::new(&ws.root_path)), &home)?;
    app.opener().open_path(resolved.to_string_lossy().into_owned(), None::<&str>).map_err(map_err)
}

// ---- Workspaces ----

#[tauri::command]
pub fn workspace_list(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<Workspace>> {
    state.db.list_workspaces().map_err(map_err)
}

#[tauri::command]
pub fn workspace_add(
    state: State<'_, Arc<AppState>>,
    root_path: String,
    name: Option<String>,
) -> CmdResult<Workspace> {
    let trimmed = root_path.trim();
    if trimmed.is_empty() {
        return Err("项目路径不能为空".into());
    }
    let derived_name = name
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| {
            Path::new(trimmed)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("Workspace")
                .to_string()
        });
    state
        .db
        .add_workspace(&derived_name, trimmed)
        .map_err(map_err)
}

#[tauri::command]
pub fn workspace_rename(
    state: State<'_, Arc<AppState>>,
    id: String,
    name: String,
) -> CmdResult<()> {
    state.db.rename_workspace(&id, name.trim()).map_err(map_err)
}

#[tauri::command]
pub fn workspace_remove(state: State<'_, Arc<AppState>>, id: String) -> CmdResult<()> {
    state.db.remove_workspace(&id).map_err(map_err)
}

// ---- Sessions ----

#[tauri::command]
pub fn session_list(
    state: State<'_, Arc<AppState>>,
    workspace_id: String,
    include_archived: Option<bool>,
) -> CmdResult<Vec<Session>> {
    state
        .db
        .list_sessions(&workspace_id, include_archived.unwrap_or(false))
        .map_err(map_err)
}

#[tauri::command]
pub fn session_create(
    state: State<'_, Arc<AppState>>,
    workspace_id: String,
    title: Option<String>,
    provider_id: Option<String>,
    model: Option<String>,
    reasoning_effort: Option<String>,
) -> CmdResult<Session> {
    let settings = state.db.load_settings().map_err(map_err)?;
    let chosen_provider = provider_id.or(settings.default_provider_id);
    let chosen_model = model.or(settings.default_model);
    let chosen_effort = reasoning_effort.or(Some(settings.default_reasoning_effort));
    let session_title = title
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| "新会话".to_string());

    state
        .db
        .create_session(
            &workspace_id,
            &session_title,
            AgentType::Codex,
            chosen_provider,
            chosen_model,
            chosen_effort,
        )
        .map_err(map_err)
}

#[tauri::command]
pub fn session_rename(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    title: String,
) -> CmdResult<Session> {
    state
        .db
        .rename_session(&session_id, title.trim())
        .map_err(map_err)?;
    state.db.get_session(&session_id).map_err(map_err)?
        .ok_or_else(|| "未找到会话".to_string())
}

#[tauri::command]
pub fn session_archive(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    archived: bool,
) -> CmdResult<()> {
    state
        .db
        .archive_session(&session_id, archived)
        .map_err(map_err)
}

#[tauri::command]
pub fn session_delete(state: State<'_, Arc<AppState>>, session_id: String) -> CmdResult<()> {
    state.db.delete_session(&session_id).map_err(map_err)
}

#[tauri::command]
pub fn session_get_messages(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    after_seq: Option<i64>,
    limit: Option<usize>,
) -> CmdResult<Vec<MessageItem>> {
    state
        .db
        .list_messages(&session_id, after_seq, limit.unwrap_or(200))
        .map_err(map_err)
}

// ---- Providers & CC Switch ----

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderListPayload {
    pub providers: Vec<Provider>,
    pub ccswitch_status: CcSwitchStatus,
    pub default_provider_id: Option<String>,
}

#[tauri::command]
pub async fn provider_list(state: State<'_, Arc<AppState>>) -> CmdResult<ProviderListPayload> {
    let providers = state.all_providers().await.map_err(map_err)?;
    let ccswitch_status = state.ccswitch_status.read().await.clone();
    let settings = state.db.load_settings().map_err(map_err)?;
    Ok(ProviderListPayload {
        providers,
        ccswitch_status,
        default_provider_id: settings.default_provider_id,
    })
}

#[tauri::command]
pub async fn provider_refresh(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> CmdResult<ProviderListPayload> {
    let loaded = load_ccswitch_codex_providers();
    *state.ccswitch_status.write().await = loaded.status.clone();
    *state.ccswitch_records.write().await = loaded.records;

    let providers = state.all_providers().await.map_err(map_err)?;
    let settings = state.db.load_settings().map_err(map_err)?;
    let _ = app.emit(
        "provider:config_refreshed",
        json!({
            "providers": providers,
            "ccswitchDetected": loaded.status.installed,
        }),
    );

    Ok(ProviderListPayload {
        providers,
        ccswitch_status: loaded.status,
        default_provider_id: settings.default_provider_id,
    })
}

#[tauri::command]
pub fn provider_set_default(
    state: State<'_, Arc<AppState>>,
    provider_id: Option<String>,
) -> CmdResult<AppSettings> {
    let mut settings = state.db.load_settings().map_err(map_err)?;
    settings.default_provider_id = provider_id;
    state.db.save_settings(&settings).map_err(map_err)?;
    Ok(settings)
}

#[tauri::command]
pub async fn ccswitch_open() -> CmdResult<()> {
    crate::ccswitch::open().await
}

#[tauri::command]
pub async fn provider_test(
    state: State<'_, Arc<AppState>>,
    provider_id: String,
) -> CmdResult<ProviderTestResult> {
    let Some((provider, secret)) = state
        .resolve_provider_with_secret(&provider_id)
        .await
        .map_err(map_err)?
    else {
        return Err(format!("未找到供应商: {provider_id}"));
    };

    Ok(test_provider_connection(&provider.base_url, secret.as_deref()).await)
}

#[tauri::command]
pub async fn provider_list_models(
    state: State<'_, Arc<AppState>>,
    provider_id: Option<String>,
) -> CmdResult<Vec<ProviderModel>> {
    let Some(pid) = provider_id.filter(|s| !s.trim().is_empty() && s != "default") else {
        return Ok(load_default_env_codex_models());
    };

    let Some((provider, secret)) = state
        .resolve_provider_with_secret(&pid)
        .await
        .map_err(map_err)?
    else {
        return Ok(load_default_env_codex_models());
    };

    let mut models = provider.models.clone();
    if let Some(def) = provider
        .default_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !models.iter().any(|m| m.id == def) {
            models.insert(
                0,
                ProviderModel {
                    id: def.to_string(),
                    display_name: None,
                    reasoning_levels: Vec::new(),
                    context_window: None,
                    auto_compact_token_limit: None,
                },
            );
        }
    }

    // Attempt live `/models` discovery and merge any extra models behind configured catalog items.
    let remote = fetch_provider_models(&provider.base_url, secret.as_deref()).await;
    for rm in remote {
        if let Some(existing) = models.iter_mut().find(|m| m.id == rm.id) {
            if existing.display_name.is_none() && rm.display_name.is_some() {
                existing.display_name = rm.display_name;
            }
            if existing.context_window.is_none() && rm.context_window.is_some() {
                existing.context_window = rm.context_window;
            }
            if existing.auto_compact_token_limit.is_none()
                && rm.auto_compact_token_limit.is_some()
            {
                existing.auto_compact_token_limit = rm.auto_compact_token_limit;
            }
        } else {
            models.push(rm);
        }
    }

    if models.is_empty() {
        return Ok(load_default_env_codex_models());
    }

    Ok(models)
}

// ---- Agent Runtime Execution ----

#[tauri::command]
pub async fn agent_send_turn(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    input: SendTurnInput,
) -> CmdResult<SendTurnOutput> {
    agent_service::send_turn(&app, state.inner(), input, false).await
}

#[tauri::command]
pub async fn agent_interrupt_turn(
    state: State<'_, Arc<AppState>>,
    session_id: String,
) -> CmdResult<InterruptTurnOutput> {
    agent_service::interrupt_turn(state.inner(), &session_id).await
}

#[tauri::command]
pub async fn agent_respond_approval(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    runtime_id: String,
    approval_id: String,
    decision: ApprovalDecisionKind,
) -> CmdResult<()> {
    agent_service::respond_approval(&app, state.inner(), &runtime_id, &approval_id, decision).await
}

#[tauri::command]
pub async fn runtime_list(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<RuntimeInfo>> {
    Ok(state.runtime_pool.list().await)
}

#[tauri::command]
pub async fn request_route_list(
    state: State<'_, Arc<AppState>>,
    session_id: Option<String>,
) -> CmdResult<Vec<orbit_runtime_codex::RequestRouteDiagnostic>> {
    Ok(state.codex_adapter.request_diagnostics(session_id.as_deref()).await)
}

#[tauri::command]
pub async fn runtime_stop(state: State<'_, Arc<AppState>>, runtime_id: String) -> CmdResult<()> {
    state.codex_adapter.stop(&runtime_id).await.map_err(map_err)?;
    state.runtime_pool.remove(&runtime_id).await;
    state
        .session_runtime_map
        .write()
        .await
        .retain(|_, rid| rid != &runtime_id);
    Ok(())
}

// ---- Git & Diff ----

#[tauri::command]
pub async fn diff_workspace_status(
    state: State<'_, Arc<AppState>>,
    workspace_id: String,
) -> CmdResult<Vec<WorkingTreeEntry>> {
    let ws = state
        .db
        .get_workspace(&workspace_id)
        .map_err(map_err)?
        .ok_or_else(|| format!("未找到项目: {workspace_id}"))?;
    list_git_status(Path::new(&ws.root_path))
        .await
        .map_err(map_err)
}

#[tauri::command]
pub async fn diff_get_file_hunks(
    state: State<'_, Arc<AppState>>,
    workspace_id: String,
    rel_path: String,
) -> CmdResult<StructuredFileDiff> {
    let ws = state
        .db
        .get_workspace(&workspace_id)
        .map_err(map_err)?
        .ok_or_else(|| format!("未找到项目: {workspace_id}"))?;
    let root = Path::new(&ws.root_path);
    let old_text = git_show_head_file(root, &rel_path)
        .await
        .unwrap_or_default();
    let full_path = root.join(&rel_path);
    let new_text = tokio::fs::read_to_string(&full_path)
        .await
        .unwrap_or_default();
    Ok(compute_structured_diff(&rel_path, &old_text, &new_text))
}

// ---- Settings & Diagnostics ----

#[tauri::command]
pub fn settings_get(state: State<'_, Arc<AppState>>) -> CmdResult<AppSettings> {
    state.db.load_settings().map_err(map_err)
}

#[tauri::command]
pub async fn settings_update(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    settings: AppSettings,
) -> CmdResult<AppSettings> {
    let previous = state.db.load_settings().map_err(map_err)?;
    state.db.save_settings(&settings).map_err(map_err)?;
    if previous.static_server != settings.static_server {
        let status = state
            .static_server
            .apply_config(crate::static_server::to_server_config(&settings.static_server))
            .await;
        let _ = app.emit("static_server:status_changed", &status);
    }
    Ok(settings)
}

#[tauri::command]
pub async fn codex_detect(
    state: State<'_, Arc<AppState>>,
    custom_path: Option<String>,
) -> CmdResult<CodexBinaryInfo> {
    let effective = match custom_path {
        Some(p) => Some(p),
        None => state.db.load_settings().map_err(map_err)?.codex_path,
    };
    Ok(detect_codex_binary(effective.as_deref()).await)
}

#[cfg(test)]
mod routing_tests {
    use super::*;
    use crate::agent_service::is_missing_thread_error;
    use orbit_core::OrbitError;
    use uuid::Uuid;

    #[test]
    fn message_files_resolve_relative_absolute_and_home_paths() {
        let root = std::env::temp_dir().join(format!("orbit-links-{}", Uuid::new_v4()));
        let docs = root.join("docs");
        std::fs::create_dir_all(&docs).unwrap();
        let report = docs.join("我的 Report.md");
        std::fs::write(&report, "report").unwrap();
        let expected = report.canonicalize().unwrap();
        assert_eq!(resolve_message_file("docs/我的 Report.md", Some(&root), &root).unwrap(), expected);
        assert_eq!(resolve_message_file("~/docs/我的 Report.md", None, &root).unwrap(), expected);
        assert_eq!(resolve_message_file(report.to_str().unwrap(), None, &root).unwrap(), expected);
        assert_eq!(resolve_message_file("./docs/", Some(&root), &root).unwrap(), docs.canonicalize().unwrap());
        assert!(resolve_message_file("docs/missing.md", Some(&root), &root).is_err());
        assert!(resolve_message_file("docs/我的 Report.md", None, &root).is_err());
        assert!(resolve_message_file("", Some(&root), &root).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_missing_rollouts_allow_recreating_a_thread() {
        for message in [
            "thread not found",
            "no rollout found for thread id old-thread",
        ] {
            assert!(is_missing_thread_error(&OrbitError::Protocol(
                message.into()
            )));
        }
        for message in [
            "modelProviderNotConfigured",
            "Cannot change this thread's model provider",
            "invalid provider config",
            "method not found: thread/read",
        ] {
            assert!(!is_missing_thread_error(&OrbitError::Protocol(
                message.into()
            )));
        }
        assert!(!is_missing_thread_error(&OrbitError::Runtime(
            "RPC timeout".into()
        )));
    }

    #[test]
    fn explicit_default_environment_does_not_reuse_the_sessions_provider() {
        let input: SendTurnInput = serde_json::from_value(json!({
            "sessionId": "session", "prompt": "hello", "providerId": null,
        }))
        .unwrap();
        let chosen = input.provider_id.or(Some("previous-provider".into()));
        assert_eq!(chosen.as_deref(), Some("default"));
    }

    #[test]
    fn omitted_provider_still_inherits_session_preferences() {
        let input: SendTurnInput = serde_json::from_value(json!({
            "sessionId": "session", "prompt": "hello",
        }))
        .unwrap();
        assert!(input.provider_id.is_none());
        let named: SendTurnInput = serde_json::from_value(json!({
            "sessionId": "session", "prompt": "hello", "providerId": "selected",
        }))
        .unwrap();
        assert_eq!(named.provider_id.as_deref(), Some("selected"));
    }
}
