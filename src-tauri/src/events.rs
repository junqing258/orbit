use std::sync::Arc;
use std::collections::{HashMap, HashSet};
use std::time::Duration;

use orbit_core::{AgentAdapter, AgentEvent, RuntimeStatus, SessionStatus, StreamDelta, TaskStatus};
use serde_json::json;
use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc;
use tracing::debug;

use crate::state::{ActiveTaskRef, AppState, OrbitBridgeEvent};

fn take_terminal_task(
    tasks: &mut HashMap<String, ActiveTaskRef>,
    completed: &mut HashSet<(String, String)>,
    session_id: &str,
    native_turn_id: &str,
) -> Option<ActiveTaskRef> {
    let key = (session_id.to_string(), native_turn_id.to_string());
    if completed.contains(&key) { return None; }
    let active = tasks.get(session_id)?;
    if !active.native_turn_id.is_empty() && active.native_turn_id != native_turn_id { return None; }
    completed.insert(key);
    tasks.remove(session_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duplicate_completion_cannot_remove_the_next_queued_task() {
        let mut tasks = HashMap::new();
        let mut completed = HashSet::new();
        tasks.insert("s".into(), ActiveTaskRef { task_id: "a".into(), runtime_id: "rt".into(), native_turn_id: String::new() });
        assert_eq!(take_terminal_task(&mut tasks, &mut completed, "s", "native-a").unwrap().task_id, "a");
        tasks.insert("s".into(), ActiveTaskRef { task_id: "b".into(), runtime_id: "rt".into(), native_turn_id: String::new() });
        assert!(take_terminal_task(&mut tasks, &mut completed, "s", "native-a").is_none());
        assert_eq!(tasks["s"].task_id, "b");
        tasks.get_mut("s").unwrap().native_turn_id = "native-b".into();
        assert!(take_terminal_task(&mut tasks, &mut completed, "s", "unrelated").is_none());
        assert_eq!(take_terminal_task(&mut tasks, &mut completed, "s", "native-b").unwrap().task_id, "b");
    }
}

/// 订阅 `CodexAppServerAdapter` 的事件，把原生 ID 转换为 Orbit 会话 ID，
/// 将流式文本增量合并为 24ms 一批，并发送轻量的 Tauri 事件。
pub fn spawn_event_bridge(app: AppHandle, state: Arc<AppState>) {
    let mut rx = state.codex_adapter.subscribe_events();
    let (delta_tx, mut delta_rx) = mpsc::channel::<StreamDelta>(2048);

    // 以 24ms 为窗口合并流式增量，尽量降低 WebView IPC 开销。
    let app_for_batch = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut buffer: Vec<StreamDelta> = Vec::with_capacity(64);
        let mut ticker = tokio::time::interval(Duration::from_millis(24));
        loop {
            tokio::select! {
                maybe_delta = delta_rx.recv() => {
                    match maybe_delta {
                        Some(delta) => {
                            if let Some(last) = buffer.last_mut() {
                                if last.session_id == delta.session_id
                                    && last.item_id == delta.item_id
                                    && last.kind == delta.kind
                                {
                                    last.delta.push_str(&delta.delta);
                                    continue;
                                }
                            }
                            buffer.push(delta);
                        }
                        None => break,
                    }
                }
                _ = ticker.tick() => {
                    if !buffer.is_empty() {
                        let batch = std::mem::take(&mut buffer);
                        let _ = app_for_batch.emit("agent:stream_batch", &batch);
                    }
                }
            }
        }
    });

    tauri::async_runtime::spawn(async move {
        let mut completed_turns = HashSet::new();
        while let Ok(event) = rx.recv().await {
            match event {
                AgentEvent::SessionTitleUpdated { session_id, title } => {
                    let orbit_sid = state.native_to_orbit_session.read().await.get(&session_id).cloned();
                    if let Some(sid) = orbit_sid {
                        if state.db.update_auto_session_title(&sid, &title).unwrap_or(false) {
                            if let Ok(Some(session)) = state.db.get_session(&sid) {
                                let _ = app.emit("session:title_updated", json!({ "sessionId": sid, "title": session.title, "updatedAt": session.updated_at }));
                            }
                        }
                    }
                }
                AgentEvent::StreamDelta(mut delta) => {
                    if let Some(orbit_sid) = state
                        .native_to_orbit_session
                        .read()
                        .await
                        .get(&delta.session_id)
                        .cloned()
                    {
                        delta.session_id = orbit_sid;
                    }
                    if let Some(active) = state.active_tasks_by_session.read().await.get(&delta.session_id) {
                        delta.task_id = active.task_id.clone();
                    }
                    let _ = delta_tx.try_send(delta);
                }
                AgentEvent::ItemUpsert(mut item) => {
                    if let Some(orbit_sid) = state
                        .native_to_orbit_session
                        .read()
                        .await
                        .get(&item.session_id)
                        .cloned()
                    {
                        item.session_id = orbit_sid;
                    }
                    // 把 Codex 原生的 turnId 转换为 Orbit 本地的 task_id（外键 -> tasks.id）。
                    let orbit_task_id = state
                        .active_tasks_by_session
                        .read()
                        .await
                        .get(&item.session_id)
                        .map(|t| t.task_id.clone());
                    item.task_id = orbit_task_id.clone();
                    if let Ok(saved) = state.db.upsert_message(
                        &item.session_id,
                        orbit_task_id,
                        item.native_item_id.clone(),
                        &item.role,
                        &item.msg_type,
                        item.content.clone(),
                    ) {
                        let _ = app.emit("agent:item_upsert", &saved);
                        let _ = state
                            .orbit_events_tx
                            .send(OrbitBridgeEvent::ItemUpsert(saved));
                    } else {
                        let _ = app.emit("agent:item_upsert", &item);
                        let _ = state
                            .orbit_events_tx
                            .send(OrbitBridgeEvent::ItemUpsert(item));
                    }
                }
                AgentEvent::ApprovalRequested(mut req) => {
                    if let Some(orbit_sid) = state
                        .native_to_orbit_session
                        .read()
                        .await
                        .get(&req.session_id)
                        .cloned()
                    {
                        req.session_id = orbit_sid;
                    }
                    state
                        .pending_approvals_by_session
                        .write()
                        .await
                        .entry(req.session_id.clone())
                        .or_default()
                        .push(req.clone());
                    let _ = state
                        .db
                        .update_session_status(&req.session_id, SessionStatus::WaitingApproval);
                    let _ = app.emit("agent:approval_requested", &req);
                    let _ = state
                        .orbit_events_tx
                        .send(OrbitBridgeEvent::ApprovalRequested(req));
                }
                AgentEvent::TokenUsageUpdated(mut usage) => {
                    if let Some(orbit_sid) = state
                        .native_to_orbit_session
                        .read()
                        .await
                        .get(&usage.session_id)
                        .cloned()
                    {
                        usage.session_id = orbit_sid;
                    }
                    if let Some(active) = state.active_tasks_by_session.read().await.get(&usage.session_id) {
                        usage.task_id = active.task_id.clone();
                    }
                    let _ = app.emit("agent:token_usage_updated", &usage);
                }
                AgentEvent::TaskStatusChanged {
                    mut session_id,
                    mut task_id,
                    status,
                    error_message,
                } => {
                    if let Some(orbit_sid) = state
                        .native_to_orbit_session
                        .read()
                        .await
                        .get(&session_id)
                        .cloned()
                    {
                        session_id = orbit_sid;
                    }
                    let active = {
                        let mut tasks = state.active_tasks_by_session.write().await;
                        take_terminal_task(&mut tasks, &mut completed_turns, &session_id, &task_id)
                    };
                    if let Some(active) = active {
                        task_id = active.task_id.clone();
                        state
                            .runtime_pool
                            .decrement_active_tasks(&active.runtime_id)
                            .await;
                        let _ = state.db.update_task_status(
                            &active.task_id,
                            status,
                            error_message.as_deref(),
                        );
                    } else { continue; }
                    let sess_status = match status {
                        TaskStatus::Running => SessionStatus::Running,
                        TaskStatus::Failed => SessionStatus::Error,
                        TaskStatus::Completed | TaskStatus::Interrupted => SessionStatus::Idle,
                    };
                    let _ = state.db.update_session_status(&session_id, sess_status);
                    state
                        .pending_approvals_by_session
                        .write()
                        .await
                        .remove(&session_id);
                    crate::bot::finish_tool_deletion(&app, &state, &session_id, &task_id, status).await;
                    let _ = app.emit(
                        "task:status_changed",
                        json!({
                            "sessionId": session_id,
                            "taskId": task_id,
                            "status": status,
                            "errorMessage": error_message,
                        }),
                    );
                    let _ = state
                        .orbit_events_tx
                        .send(OrbitBridgeEvent::TaskStatusChanged {
                            session_id,
                            task_id,
                            status,
                            error_message,
                        });
                }
                AgentEvent::RuntimeStatusChanged {
                    runtime_id,
                    provider_id,
                    config_version,
                    status,
                    message,
                } => {
                    state.runtime_pool.update_status(&runtime_id, status).await;
                    if matches!(status, RuntimeStatus::Failed | RuntimeStatus::Stopped) {
                        state
                            .session_runtime_map
                            .write()
                            .await
                            .retain(|_, rid| rid != &runtime_id);
                        let affected: Vec<_> = state.active_tasks_by_session.read().await.iter()
                            .filter(|(_, task)| task.runtime_id == runtime_id)
                            .map(|(sid, task)| (sid.clone(), task.task_id.clone())).collect();
                        for (sid, task_id) in affected {
                            state.active_tasks_by_session.write().await.remove(&sid);
                            state.pending_approvals_by_session.write().await.remove(&sid);
                            state.runtime_pool.decrement_active_tasks(&runtime_id).await;
                            let error = message.as_deref().unwrap_or("运行时已停止");
                            let _ = state.db.update_task_status(&task_id, TaskStatus::Failed, Some(error));
                            let _ = state.db.update_session_status(&sid, SessionStatus::Error);
                            crate::bot::finish_tool_deletion(&app, &state, &sid, &task_id, TaskStatus::Failed).await;
                            let _ = app.emit("task:status_changed", json!({ "sessionId": sid, "taskId": task_id, "status": TaskStatus::Failed, "errorMessage": error }));
                            let _ = state.orbit_events_tx.send(OrbitBridgeEvent::TaskStatusChanged {
                                session_id: sid,
                                task_id,
                                status: TaskStatus::Failed,
                                error_message: Some(error.to_string()),
                            });
                        }
                    }
                    let _ = app.emit(
                        "runtime:status_changed",
                        json!({
                            "runtimeId": runtime_id,
                            "providerId": provider_id,
                            "configVersion": config_version,
                            "status": status,
                            "message": message,
                        }),
                    );
                }
                AgentEvent::ProviderConfigRefreshed {
                    providers,
                    ccswitch_detected,
                } => {
                    let _ = app.emit(
                        "provider:config_refreshed",
                        json!({
                            "providers": providers,
                            "ccswitchDetected": ccswitch_detected,
                        }),
                    );
                }
                AgentEvent::TaskFilesUpdated {
                    session_id,
                    task_id,
                    files,
                } => {
                    let _ = app.emit(
                        "diff:task_files_updated",
                        json!({
                            "sessionId": session_id,
                            "taskId": task_id,
                            "files": files,
                        }),
                    );
                }
            }
            debug!("forwarded agent event");
        }
    });
}
