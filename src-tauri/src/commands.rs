use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::Utc;
use orbit_core::{
    AgentAdapter, AgentType, AppSettings, ApprovalDecision, ApprovalDecisionKind, CreateSessionReq,
    MessageItem, OrbitError, Provider, ProviderModel, RuntimeInfo, RuntimePoolKey, RuntimeSpawnSpec,
    RuntimeStatus, SendTurnReq, Session, SessionStatus, Task, TaskStatus, TurnAttachment, Workspace,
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
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;
use tracing::{info, warn};
use uuid::Uuid;

use crate::state::{ActiveTaskRef, AppState};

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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTurnInput {
    pub session_id: String,
    pub prompt: String,
    /// Missing inherits preferences; explicit null selects the CLI's default environment.
    #[serde(default, deserialize_with = "deserialize_turn_provider")]
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub approval_policy: Option<String>,
    #[serde(default)]
    pub attachments: Vec<TurnAttachment>,
}

fn deserialize_turn_provider<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(
        Option::<String>::deserialize(deserializer)?.unwrap_or_else(|| "default".into()),
    ))
}

fn is_missing_thread_error(error: &OrbitError) -> bool {
    matches!(error, OrbitError::Protocol(message) if {
        let message = message.to_lowercase();
        message.contains("thread not found") || message.contains("no rollout found for thread id")
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTurnOutput {
    pub task_id: String,
    pub runtime_id: String,
    pub user_message: MessageItem,
}

#[tauri::command]
pub async fn agent_send_turn(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    input: SendTurnInput,
) -> CmdResult<SendTurnOutput> {
    let session = state
        .db
        .get_session(&input.session_id)
        .map_err(map_err)?
        .ok_or_else(|| format!("未找到会话: {}", input.session_id))?;
    if session.is_archived {
        return Err("请先恢复已归档的会话再发送消息".into());
    }
    let workspace = state
        .db
        .get_workspace(&session.workspace_id)
        .map_err(map_err)?
        .ok_or_else(|| format!("未找到项目工作空间: {}", session.workspace_id))?;
    let settings = state.db.load_settings().map_err(map_err)?;

    let codex_bin = detect_codex_binary(settings.codex_path.as_deref()).await;
    let executable_path = codex_bin
        .path
        .filter(|_| codex_bin.found)
        .ok_or_else(|| codex_bin.message.clone())?;

    let chosen_provider_id = input
        .provider_id
        .or(session.provider_id.clone())
        .or(settings.default_provider_id.clone())
        .unwrap_or_else(|| "default".to_string());

    let provider = state
        .resolve_runtime_provider(&chosen_provider_id)
        .await
        .map_err(map_err)?;
    let provider_origin = provider.base_url.as_deref()
        .and_then(|url| tauri::Url::parse(url).ok())
        .map(|url| url.origin().ascii_serialization());
    let (base_url, api_key, config_version, provider_default_model, provider_models) = (
        provider.base_url,
        provider.api_key,
        provider.config_version,
        provider.default_model,
        provider.models,
    );

    let static_ctx = state.static_server.agent_context().await;
    let static_env = static_ctx
        .as_ref()
        .map(|ctx| ctx.env_overrides.clone())
        .unwrap_or_default();
    let static_instructions = static_ctx
        .as_ref()
        .map(|ctx| ctx.developer_instructions.clone());
    let writable_roots = static_ctx
        .as_ref()
        .map(|ctx| vec![ctx.root_dir.clone()])
        .unwrap_or_default();

    let pool_key = RuntimePoolKey {
        agent_type: AgentType::Codex,
        provider_id: chosen_provider_id.clone(),
        config_version: config_version.clone(),
    };

    let runtime_id = if let Some(existing) = state.runtime_pool.find_reusable(&pool_key).await {
        existing.id
    } else {
        let rt_id = format!("rt-{}", Uuid::new_v4());
        let handle = state
            .codex_adapter
            .start(RuntimeSpawnSpec {
                runtime_id: rt_id.clone(),
                agent_type: AgentType::Codex,
                provider_id: chosen_provider_id.clone(),
                config_version: config_version.clone(),
                executable_path,
                base_url,
                api_key,
                env_overrides: static_env,
                models: provider_models,
            })
            .await
            .map_err(map_err)?;

        let now = Utc::now().timestamp_millis();
        state
            .runtime_pool
            .register(RuntimeInfo {
                id: handle.runtime_id.clone(),
                agent_type: AgentType::Codex,
                provider_id: chosen_provider_id.clone(),
                config_version: config_version.clone(),
                process_id: handle.process_id,
                status: RuntimeStatus::Ready,
                active_tasks: 0,
                created_at: now,
                last_active_at: now,
            })
            .await;
        handle.runtime_id
    };

    let chosen_model = input
        .model
        .or(session.model.clone())
        .or(provider_default_model)
        .or(settings.default_model.clone());
    let chosen_effort = input
        .reasoning_effort
        .or(session.reasoning_effort.clone())
        .or(Some(settings.default_reasoning_effort.clone()));
    let chosen_approval_policy = input
        .approval_policy
        .or(Some(settings.approval_policy.clone()));

    info!(
        session_id = %session.id, runtime_id = %runtime_id,
        provider_id = %chosen_provider_id, config_version = %config_version,
        provider_origin = provider_origin.as_deref().unwrap_or("codex-default"),
        model = chosen_model.as_deref().unwrap_or("codex-default"),
        "resolved turn route",
    );

    let already_attached = state
        .session_runtime_map
        .read()
        .await
        .get(&session.id)
        .map(|rid| rid == &runtime_id)
        .unwrap_or(false);

    let mut native_session_id = if let Some(native_id) = session.native_session_id.clone() {
        if already_attached {
            native_id
        } else {
            match state
                .codex_adapter
                .resume_session_with_options(
                    &runtime_id,
                    &native_id,
                    static_instructions.clone(),
                    writable_roots.clone(),
                )
                .await
            {
                Ok(snapshot) => {
                    if snapshot.native_session_id != native_id {
                        state.db
                            .update_session_native_id(&session.id, &snapshot.native_session_id)
                            .map_err(map_err)?;
                    }
                    snapshot.native_session_id
                }
                Err(err) if is_missing_thread_error(&err) => {
                    warn!(
                        "resume_session failed for session {} (thread {}): {err}; creating fresh Codex thread",
                        session.id, native_id
                    );
                    let created = state
                        .codex_adapter
                        .create_session(
                            &runtime_id,
                            CreateSessionReq {
                                session_id: session.id.clone(),
                                cwd: workspace.root_path.clone(),
                                model: chosen_model.clone(),
                                approval_policy: chosen_approval_policy.clone(),
                                sandbox_mode: Some(settings.sandbox_mode.clone()),
                                developer_instructions: static_instructions.clone(),
                                writable_roots: writable_roots.clone(),
                            },
                        )
                        .await
                        .map_err(map_err)?;
                    state
                        .db
                        .update_session_native_id(&session.id, &created.native_session_id)
                        .map_err(map_err)?;
                    created.native_session_id
                }
                Err(err) => return Err(map_err(err)),
            }
        }
    } else {
        let created = state
            .codex_adapter
            .create_session(
                &runtime_id,
                CreateSessionReq {
                    session_id: session.id.clone(),
                    cwd: workspace.root_path.clone(),
                    model: chosen_model.clone(),
                    approval_policy: chosen_approval_policy.clone(),
                    sandbox_mode: Some(settings.sandbox_mode.clone()),
                    developer_instructions: static_instructions.clone(),
                    writable_roots: writable_roots.clone(),
                },
            )
            .await
            .map_err(map_err)?;
        state
            .db
            .update_session_native_id(&session.id, &created.native_session_id)
            .map_err(map_err)?;
        created.native_session_id
    };

    state
        .native_to_orbit_session
        .write()
        .await
        .insert(native_session_id.clone(), session.id.clone());
    state
        .session_runtime_map
        .write()
        .await
        .insert(session.id.clone(), runtime_id.clone());

    let task_id = Uuid::new_v4().to_string();
    state
        .db
        .insert_task(&Task {
            id: task_id.clone(),
            session_id: session.id.clone(),
            native_turn_id: None,
            runtime_id: Some(runtime_id.clone()),
            provider_id: Some(chosen_provider_id),
            config_version: Some(config_version),
            status: TaskStatus::Running,
            error_message: None,
            started_at: Utc::now().timestamp_millis(),
            completed_at: None,
        })
        .map_err(map_err)?;

    let user_content = if input.attachments.is_empty() {
        json!({ "text": input.prompt })
    } else {
        json!({ "text": input.prompt, "attachments": input.attachments })
    };
    let user_message = state
        .db
        .append_message(
            &session.id,
            Some(task_id.clone()),
            None,
            "user",
            "text",
            user_content,
        )
        .map_err(map_err)?;

    if let Some(title) = state.db.generate_session_title(&session.id).map_err(map_err)? {
        let _ = app.emit("session:title_updated", json!({ "sessionId": session.id, "title": title, "updatedAt": Utc::now().timestamp_millis() }));
    }

    state.active_tasks_by_session.write().await.insert(
        session.id.clone(),
        ActiveTaskRef {
            task_id: task_id.clone(),
            runtime_id: runtime_id.clone(),
            native_turn_id: String::new(),
        },
    );

    state.runtime_pool.increment_active_tasks(&runtime_id).await;
    let first_attempt = state
        .codex_adapter
        .send_turn(
            &runtime_id,
            SendTurnReq {
                session_id: session.id.clone(),
                native_session_id: native_session_id.clone(),
                task_id: task_id.clone(),
                prompt: input.prompt.clone(),
                model: chosen_model.clone(),
                reasoning_effort: chosen_effort.clone(),
                approval_policy: chosen_approval_policy.clone(),
                sandbox_mode: Some(settings.sandbox_mode.clone()),
                writable_roots: writable_roots.clone(),
                attachments: input.attachments.clone(),
            },
        )
        .await;

    let turn_result = match first_attempt {
        Ok(turn) => Ok(turn),
        Err(err) if is_missing_thread_error(&err) => {
            warn!(
                "send_turn failed with stale thread {} for session {}; recreating thread and retrying once",
                native_session_id, session.id
            );
            match state
                .codex_adapter
                .create_session(
                    &runtime_id,
                    CreateSessionReq {
                        session_id: session.id.clone(),
                        cwd: workspace.root_path.clone(),
                        model: chosen_model.clone(),
                        approval_policy: chosen_approval_policy.clone(),
                        sandbox_mode: Some(settings.sandbox_mode.clone()),
                        developer_instructions: static_instructions.clone(),
                        writable_roots: writable_roots.clone(),
                    },
                )
                .await
            {
                Ok(created) => {
                    native_session_id = created.native_session_id;
                    let _ = state
                        .db
                        .update_session_native_id(&session.id, &native_session_id);
                    state
                        .native_to_orbit_session
                        .write()
                        .await
                        .insert(native_session_id.clone(), session.id.clone());
                    state
                        .codex_adapter
                        .send_turn(
                            &runtime_id,
                            SendTurnReq {
                                session_id: session.id.clone(),
                                native_session_id,
                                task_id: task_id.clone(),
                                prompt: input.prompt,
                                model: chosen_model,
                                reasoning_effort: chosen_effort,
                                approval_policy: chosen_approval_policy,
                                sandbox_mode: Some(settings.sandbox_mode.clone()),
                                writable_roots,
                                attachments: input.attachments,
                            },
                        )
                        .await
                }
                Err(create_err) => Err(create_err),
            }
        }
        Err(err) => Err(err),
    };

    let turn = match turn_result {
        Ok(turn) => turn,
        Err(err) => {
            let err_msg = err.to_string();
            state.runtime_pool.decrement_active_tasks(&runtime_id).await;
            state
                .active_tasks_by_session
                .write()
                .await
                .remove(&session.id);
            let _ = state
                .db
                .update_task_status(&task_id, TaskStatus::Failed, Some(&err_msg));
            let _ = state
                .db
                .update_session_status(&session.id, SessionStatus::Error);
            return Err(err_msg);
        }
    };

    let _ = state
        .db
        .update_task_native_turn_id(&task_id, &turn.native_turn_id);
    // A fast turn may have completed and been removed by the event bridge already.
    // Do not resurrect it when turn/start's response resolves afterward.
    if let Some(active) = state.active_tasks_by_session.write().await.get_mut(&session.id) {
        if active.task_id == task_id {
            active.native_turn_id = turn.native_turn_id;
            let _ = state.db.update_session_status(&session.id, SessionStatus::Running);
        }
    }

    Ok(SendTurnOutput {
        task_id,
        runtime_id,
        user_message,
    })
}

#[tauri::command]
pub async fn agent_interrupt_turn(
    state: State<'_, Arc<AppState>>,
    session_id: String,
) -> CmdResult<InterruptTurnOutput> {
    let tasks = state.active_tasks_by_session.read().await;
    let Some(active) = tasks.get(&session_id).cloned() else {
        state.db.recover_inactive_sessions(Some(&session_id)).map_err(map_err)?;
        return Ok(InterruptTurnOutput { outcome: "already_stopped", task_id: None });
    };
    drop(tasks);

    state
        .codex_adapter
        .interrupt_turn(&active.runtime_id, &active.native_turn_id)
        .await
        .map_err(map_err)?;
    Ok(InterruptTurnOutput { outcome: "requested", task_id: Some(active.task_id) })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InterruptTurnOutput {
    pub outcome: &'static str,
    pub task_id: Option<String>,
}

#[tauri::command]
pub async fn agent_respond_approval(
    state: State<'_, Arc<AppState>>,
    runtime_id: String,
    approval_id: String,
    decision: ApprovalDecisionKind,
) -> CmdResult<()> {
    state
        .codex_adapter
        .respond_approval(
            &runtime_id,
            ApprovalDecision {
                approval_id,
                decision,
            },
        )
        .await
        .map_err(map_err)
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
