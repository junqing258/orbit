use std::sync::Arc;

use chrono::Utc;
use orbit_core::{
    AgentAdapter, AgentType, ApprovalDecision, ApprovalDecisionKind, CreateSessionReq,
    MessageItem, OrbitError, RuntimeInfo, RuntimePoolKey, RuntimeSpawnSpec, RuntimeStatus,
    SendTurnReq, SessionStatus, Task, TaskStatus, TurnAttachment,
};
use orbit_runtime_codex::detect_codex_binary;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Emitter};
use tracing::{info, warn};
use uuid::Uuid;

use crate::state::{ActiveTaskRef, AppState, OrbitBridgeEvent};

pub type ServiceResult<T> = std::result::Result<T, String>;

fn map_err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SendTurnInput {
    pub session_id: String,
    pub prompt: String,
    /// 缺省时沿用偏好设置；显式传 null 则使用 CLI 的默认环境。
    #[serde(default, deserialize_with = "deserialize_turn_provider")]
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub approval_policy: Option<String>,
    #[serde(default)]
    pub attachments: Vec<TurnAttachment>,
    #[serde(skip_deserializing)]
    pub task_report_id: Option<String>,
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

pub(crate) fn is_missing_thread_error(error: &OrbitError) -> bool {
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

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InterruptTurnOutput {
    pub outcome: &'static str,
    pub task_id: Option<String>,
}

/// 创建原生的 Codex 分支，并原子地仅缓存所选轮次及之前的历史记录。
pub async fn fork_session(
    state: &Arc<AppState>, session_id: &str, message_id: &str,
) -> ServiceResult<orbit_core::Session> {
    let source = state.db.get_session(session_id).map_err(map_err)?.ok_or("未找到会话")?;
    if matches!(source.status, SessionStatus::Running | SessionStatus::WaitingApproval) ||
        state.active_tasks_by_session.read().await.contains_key(session_id) {
        return Err("请等待当前任务结束后再创建分支".into());
    }
    let native_id = source.native_session_id.as_deref().ok_or("此会话还没有 Codex 上下文")?;
    let (turn_id, end_seq) = state.db.message_fork_point(session_id, message_id).map_err(map_err)?;
    let workspace = state.db.get_workspace(&source.workspace_id).map_err(map_err)?.ok_or("未找到项目")?;
    let settings = state.db.load_settings().map_err(map_err)?;
    let provider_id = source.provider_id.clone().unwrap_or_else(|| "default".into());
    let provider = state.resolve_runtime_provider(&provider_id).await.map_err(map_err)?;
    let key = RuntimePoolKey { agent_type: AgentType::Codex, provider_id: provider_id.clone(),
        config_version: provider.config_version.clone() };
    let runtime_id = if let Some(runtime) = state.runtime_pool.find_reusable(&key).await {
        runtime.id
    } else {
        let binary = detect_codex_binary(settings.codex_path.as_deref()).await;
        let executable_path = binary.path.filter(|_| binary.found).ok_or(binary.message)?;
        let static_ctx = state.static_server.agent_context().await;
        let handle = state.codex_adapter.start(RuntimeSpawnSpec {
            runtime_id: format!("rt-{}", Uuid::new_v4()), agent_type: AgentType::Codex,
            provider_id: provider_id.clone(), config_version: provider.config_version.clone(), executable_path,
            base_url: provider.base_url, api_key: provider.api_key, models: provider.models,
            env_overrides: static_ctx.map(|ctx| ctx.env_overrides).unwrap_or_default(),
        }).await.map_err(map_err)?;
        let now = Utc::now().timestamp_millis();
        state.runtime_pool.register(RuntimeInfo {
            id: handle.runtime_id.clone(), agent_type: AgentType::Codex, provider_id,
            config_version: provider.config_version, process_id: handle.process_id,
            status: RuntimeStatus::Ready, active_tasks: 0, created_at: now, last_active_at: now,
        }).await;
        handle.runtime_id
    };
    let fork_id = state.codex_adapter.fork_at_turn(&runtime_id, native_id, &turn_id,
        &workspace.root_path, source.model.as_deref()).await.map_err(map_err)?;
    let fork = state.db.fork_session_history(&source, &fork_id, end_seq).map_err(map_err)?;
    state.native_to_orbit_session.write().await.insert(fork_id, fork.id.clone());
    // The fork inherits its parent's MCP scope. Resume it on first send to
    // install the fork's own tools and instructions before any model turn.
    Ok(fork)
}

/// 轮次编排的核心逻辑，由桌面端的 Tauri 命令和外部 IM Bot 网关共用。
pub async fn send_turn(
    app: &AppHandle,
    state: &Arc<AppState>,
    input: SendTurnInput,
    from_bot: bool,
) -> ServiceResult<SendTurnOutput> {
    let send_lock = state.bot_gateway.send_lock(&input.session_id).await;
    let _send_guard = send_lock.lock().await;
    if state.bot_gateway.deletion_pending(&input.session_id).await { return Err("当前会话已安排删除，请等待本轮结束".into()); }
    if state.active_tasks_by_session.read().await.contains_key(&input.session_id) {
        return Err("当前会话正在执行，请先等待或停止当前任务".into());
    }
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
    let provider_origin = provider
        .base_url
        .as_deref()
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
    let task_session = state.db.is_bot_task_session(&session.id).map_err(map_err)?;
    let bot_coordinator = from_bot || !state.db.list_bot_bindings_for_session(&session.id).map_err(map_err)?.is_empty();
    let tool_instructions = crate::bot::session_tool_instructions(&session.id, &workspace.id, bot_coordinator, task_session, input.task_report_id.is_some());
    let static_instructions = Some(static_ctx.as_ref().map(|ctx| format!("{}\n\n{tool_instructions}", ctx.developer_instructions)).unwrap_or(tool_instructions));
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

    let tool_config = crate::bot::configure_session_tools(app, state, &session.id, from_bot, &chosen_provider_id, chosen_model.as_deref(), &input.attachments, input.task_report_id.is_some()).await?;
    state.codex_adapter.configure_session_tools(&runtime_id, &session.id, tool_config.clone()).await.map_err(map_err)?;
    if let Some(native_id) = session.native_session_id.as_deref() {
        state.codex_adapter.configure_session_tools(&runtime_id, native_id, tool_config).await.map_err(map_err)?;
    }

    let instruction_role = (bot_coordinator, task_session, input.task_report_id.is_some());
    let role_changed = state.bot_gateway.instruction_role_changed(&session.id, instruction_role).await;
    let already_attached = state
        .session_runtime_map
        .read()
        .await
        .get(&session.id)
        .map(|rid| rid == &runtime_id)
        .unwrap_or(false) && !role_changed;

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
                        state
                            .db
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

    state.bot_gateway.remember_instruction_role(&session.id, instruction_role).await;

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

    let mut user_content = if input.attachments.is_empty() {
        json!({ "text": input.prompt })
    } else {
        json!({ "text": input.prompt, "attachments": input.attachments })
    };
    if let Some(report_id) = input.task_report_id.as_ref() {
        user_content["orbitTaskReportId"] = json!(report_id);
        user_content["orbitDisplayText"] = json!("收到任务会话的执行结果，正在主会话汇总。");
    }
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

    let prompt_snapshot = input.prompt.clone();
    if from_bot {
        let _ = app.emit("agent:item_upsert", &user_message);
        let _ = app.emit(
            "task:status_changed",
            json!({
                "sessionId": session.id,
                "taskId": task_id,
                "status": TaskStatus::Running,
                "errorMessage": serde_json::Value::Null,
            }),
        );
    }
    let _ = state
        .orbit_events_tx
        .send(OrbitBridgeEvent::UserTurnStarted {
            session_id: session.id.clone(),
            task_id: task_id.clone(),
            prompt: prompt_snapshot,
            from_bot,
            internal_report: input.task_report_id.is_some(),
        });

    if let Some(title) = state
        .db
        .generate_session_title(&session.id)
        .map_err(map_err)?
    {
        let _ = app.emit(
            "session:title_updated",
            json!({ "sessionId": session.id, "title": title, "updatedAt": Utc::now().timestamp_millis() }),
        );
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
            if from_bot {
                let _ = app.emit(
                    "task:status_changed",
                    json!({
                        "sessionId": session.id,
                        "taskId": task_id,
                        "status": TaskStatus::Failed,
                        "errorMessage": err_msg,
                    }),
                );
            }
            return Err(err_msg);
        }
    };

    let _ = state
        .db
        .update_task_native_turn_id(&task_id, &turn.native_turn_id);
    // 执行较快的轮次可能已经完成，并已被事件桥接移除。
    // 在 turn/start 的响应稍后返回时，不要把它重新标记为活跃任务。
    if let Some(active) = state
        .active_tasks_by_session
        .write()
        .await
        .get_mut(&session.id)
    {
        if active.task_id == task_id {
            active.native_turn_id = turn.native_turn_id;
            let _ = state
                .db
                .update_session_status(&session.id, SessionStatus::Running);
        }
    }

    Ok(SendTurnOutput {
        task_id,
        runtime_id,
        user_message,
    })
}

pub async fn interrupt_turn(
    state: &Arc<AppState>,
    session_id: &str,
) -> ServiceResult<InterruptTurnOutput> {
    let tasks = state.active_tasks_by_session.read().await;
    let Some(active) = tasks.get(session_id).cloned() else {
        state
            .db
            .recover_inactive_sessions(Some(session_id))
            .map_err(map_err)?;
        return Ok(InterruptTurnOutput {
            outcome: "already_stopped",
            task_id: None,
        });
    };
    drop(tasks);

    state
        .codex_adapter
        .interrupt_turn(&active.runtime_id, &active.native_turn_id)
        .await
        .map_err(map_err)?;
    Ok(InterruptTurnOutput {
        outcome: "requested",
        task_id: Some(active.task_id),
    })
}

pub async fn respond_approval(
    app: &AppHandle,
    state: &Arc<AppState>,
    runtime_id: &str,
    approval_id: &str,
    decision: ApprovalDecisionKind,
) -> ServiceResult<()> {
    state
        .codex_adapter
        .respond_approval(
            runtime_id,
            ApprovalDecision {
                approval_id: approval_id.to_string(),
                decision,
            },
        )
        .await
        .map_err(map_err)?;

    let mut resolved_session_id: Option<String> = None;
    {
        let mut pending = state.pending_approvals_by_session.write().await;
        for (sid, list) in pending.iter_mut() {
            let before = list.len();
            list.retain(|req| req.approval_id != approval_id);
            if list.len() != before {
                resolved_session_id = Some(sid.clone());
            }
        }
        pending.retain(|_, list| !list.is_empty());
    }

    if let Some(sid) = resolved_session_id {
        let _ = state.db.update_session_status(&sid, SessionStatus::Running);
        let _ = app.emit(
            "agent:approval_resolved",
            json!({ "sessionId": sid, "approvalId": approval_id }),
        );
        let _ = state.orbit_events_tx.send(OrbitBridgeEvent::ApprovalResolved {
            session_id: sid,
            approval_id: approval_id.to_string(),
        });
    } else {
        let _ = app.emit(
            "agent:approval_resolved",
            json!({ "approvalId": approval_id }),
        );
    }

    Ok(())
}
