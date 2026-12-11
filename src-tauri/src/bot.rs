mod tools;
mod reports;
pub(crate) use reports::spawn_task_report_dispatcher;
pub(crate) use tools::{configure as configure_session_tools, instructions as session_tool_instructions, finish_deletion as finish_tool_deletion};

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use orbit_bot::{
    extract_task_reply_text, format_approval_prompt, help_text, parse_bot_command,
    BotChannelKind, BotChannelRuntimeState, BotCommand, BotConnectionStatus, BotError,
    InboundBotMessage, QrCodeStartPayload, QrLoginPhase, WeChatChannelSettings, WeChatILinkClient,
    DEFAULT_WECHAT_ILINK_BASE_URL,
};
use orbit_core::{
    redact_secrets, AgentType, ApprovalDecisionKind, ProviderModel, Session, SessionStatus,
    TaskStatus, Workspace,
};
use orbit_git::list_git_status;
use orbit_provider_ccswitch::{fetch_provider_models, load_default_env_codex_models};
use orbit_storage::{BotChannelRecord, BotMessageLogRecord, BotSessionBinding, CredentialStore, OrbitDb};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::async_runtime::JoinHandle;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::{Mutex, RwLock};
use tracing::{debug, info, warn};

use crate::agent_service::{self, SendTurnInput};
use crate::state::{AppState, OrbitBridgeEvent};

pub const DEFAULT_WECHAT_CHANNEL_ID: &str = "wechat-default";

type CmdResult<T> = std::result::Result<T, String>;

fn map_err<E: std::fmt::Display>(e: E) -> String {
    redact_secrets(&e.to_string())
}

#[derive(Debug, Clone)]
struct ActiveBotTask {
    channel_id: String,
    peer_id: String,
    task_id: String,
    workspace_id: String,
    workspace_name: String,
    before_static_slugs: HashSet<String>,
}

#[derive(Debug, Clone)]
struct QueuedBotPrompt {
    channel_id: String,
    peer_id: String,
    prompt: String,
}

pub struct BotGateway {
    client: WeChatILinkClient,
    runtime_states: Arc<RwLock<HashMap<String, BotChannelRuntimeState>>>,
    poll_tasks: Arc<Mutex<HashMap<String, JoinHandle<()>>>>,
    qr_login_task: Arc<Mutex<Option<(String, JoinHandle<()>)>>>,
    active_bot_tasks: Arc<RwLock<HashMap<String, ActiveBotTask>>>,
    queued_prompts: Arc<RwLock<HashMap<String, Vec<QueuedBotPrompt>>>>,
    tool_server: tokio::sync::OnceCell<tools::SessionToolServer>,
    send_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    instruction_roles: RwLock<HashMap<String, (bool, bool, bool)>>,
    report_claims: Mutex<HashMap<String, Option<std::time::Instant>>>,
    report_wakeup: tokio::sync::Notify,
    report_dispatcher: std::sync::Mutex<Option<JoinHandle<()>>>,
}

impl Default for BotGateway {
    fn default() -> Self {
        Self::new()
    }
}

impl BotGateway {
    pub fn new() -> Self {
        Self {
            client: WeChatILinkClient::new(),
            runtime_states: Arc::new(RwLock::new(HashMap::new())),
            poll_tasks: Arc::new(Mutex::new(HashMap::new())),
            qr_login_task: Arc::new(Mutex::new(None)),
            active_bot_tasks: Arc::new(RwLock::new(HashMap::new())),
            queued_prompts: Arc::new(RwLock::new(HashMap::new())),
            tool_server: tokio::sync::OnceCell::new(),
            send_locks: Mutex::new(HashMap::new()),
            instruction_roles: RwLock::new(HashMap::new()),
            report_claims: Mutex::new(HashMap::new()),
            report_wakeup: tokio::sync::Notify::new(),
            report_dispatcher: std::sync::Mutex::new(None),
        }
    }

    pub(crate) async fn instruction_role_changed(&self, session_id: &str, role: (bool, bool, bool)) -> bool {
        self.instruction_roles.read().await.get(session_id) != Some(&role)
    }

    pub(crate) async fn remember_instruction_role(&self, session_id: &str, role: (bool, bool, bool)) {
        self.instruction_roles.write().await.insert(session_id.to_string(), role);
    }

    pub(crate) async fn send_lock(&self, session_id: &str) -> Arc<Mutex<()>> {
        self.send_locks.lock().await.entry(session_id.to_string()).or_insert_with(|| Arc::new(Mutex::new(()))).clone()
    }

    pub(crate) async fn deletion_pending(&self, session_id: &str) -> bool {
        match self.tool_server.get() { Some(server) => server.deletion_pending(session_id).await, None => false }
    }

    pub async fn shutdown(&self) {
        if let Ok(mut task) = self.report_dispatcher.lock() { if let Some(task) = task.take() { task.abort(); } }
        if let Some(server) = self.tool_server.get() { server.shutdown(); }
        if let Some((_, handle)) = self.qr_login_task.lock().await.take() {
            handle.abort();
        }
        let mut tasks = self.poll_tasks.lock().await;
        for (_, handle) in tasks.drain() {
            handle.abort();
        }
    }

    async fn set_runtime_state(
        &self,
        app: &AppHandle,
        channel_id: &str,
        status: BotConnectionStatus,
        last_error: Option<String>,
        touch_active: bool,
    ) {
        let mut states = self.runtime_states.write().await;
        let prev_active = states.get(channel_id).and_then(|s| s.last_active_at);
        let next = BotChannelRuntimeState {
            channel_id: channel_id.to_string(),
            status,
            last_error: last_error.map(|e| redact_secrets(&e)),
            last_active_at: if touch_active {
                Some(Utc::now().timestamp_millis())
            } else {
                prev_active
            },
        };
        states.insert(channel_id.to_string(), next.clone());
        drop(states);
        let _ = app.emit("bot:status_changed", &next);
    }

    async fn get_runtime_state(
        &self,
        channel: &BotChannelRecord,
        has_credential: bool,
    ) -> BotChannelRuntimeState {
        if let Some(existing) = self.runtime_states.read().await.get(&channel.id).cloned() {
            return existing;
        }
        BotChannelRuntimeState {
            channel_id: channel.id.clone(),
            status: if has_credential {
                BotConnectionStatus::Disconnected
            } else {
                BotConnectionStatus::Unbound
            },
            last_error: None,
            last_active_at: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotChannelView {
    pub id: String,
    pub channel_type: BotChannelKind,
    pub name: String,
    pub enabled: bool,
    pub has_credential: bool,
    pub account_id: Option<String>,
    pub owner_peer_id: Option<String>,
    pub default_workspace_id: Option<String>,
    pub allowed_peers: Vec<String>,
    pub settings: WeChatChannelSettings,
    pub status: BotConnectionStatus,
    pub last_error: Option<String>,
    pub last_active_at: Option<i64>,
    pub updated_at: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotChannelUpdateInput {
    pub channel_id: String,
    pub name: Option<String>,
    pub enabled: Option<bool>,
    pub default_workspace_id: Option<Option<String>>,
    pub allowed_peers: Option<Vec<String>>,
    pub settings: Option<WeChatChannelSettings>,
}

pub fn ensure_default_wechat_channel(db: &OrbitDb) -> orbit_core::Result<BotChannelRecord> {
    if let Some(existing) = db.get_bot_channel(DEFAULT_WECHAT_CHANNEL_ID)? {
        return Ok(existing);
    }
    let default_ws = db.list_workspaces()?.into_iter().next().map(|w| w.id);
    let now = Utc::now().timestamp_millis();
    let rec = BotChannelRecord {
        id: DEFAULT_WECHAT_CHANNEL_ID.to_string(),
        channel_type: BotChannelKind::WechatIlink.as_str().to_string(),
        name: "微信 Bot（iLink）".to_string(),
        enabled: false,
        credential_ref: None,
        account_id: None,
        owner_peer_id: None,
        default_workspace_id: default_ws,
        allowed_peers: Vec::new(),
        config: serde_json::to_value(WeChatChannelSettings::default()).unwrap_or_else(|_| json!({})),
        created_at: now,
        updated_at: now,
    };
    db.upsert_bot_channel(&rec)?;
    Ok(rec)
}

fn parse_wechat_settings(channel: &BotChannelRecord) -> WeChatChannelSettings {
    serde_json::from_value(channel.config.clone()).unwrap_or_default()
}

fn resolve_channel_token(state: &AppState, channel: &BotChannelRecord) -> Option<String> {
    let cref = channel.credential_ref.as_deref()?;
    state
        .credentials
        .get_secret(cref)
        .ok()
        .flatten()
        .filter(|s| !s.trim().is_empty())
}

async fn build_channel_view(state: &AppState, channel: BotChannelRecord) -> BotChannelView {
    let has_credential = resolve_channel_token(state, &channel).is_some();
    let rt = state
        .bot_gateway
        .get_runtime_state(&channel, has_credential)
        .await;
    let settings = parse_wechat_settings(&channel);
    BotChannelView {
        id: channel.id,
        channel_type: BotChannelKind::from_str_lossy(&channel.channel_type),
        name: channel.name,
        enabled: channel.enabled,
        has_credential,
        account_id: channel.account_id,
        owner_peer_id: channel.owner_peer_id,
        default_workspace_id: channel.default_workspace_id,
        allowed_peers: channel.allowed_peers,
        settings,
        status: rt.status,
        last_error: rt.last_error,
        last_active_at: rt.last_active_at,
        updated_at: channel.updated_at,
    }
}

/// 启动后台监听器，响应归一化后的 Orbit 事件
/// （审批、任务完成、任务失败），并把更新转发回微信。
pub fn spawn_bot_event_listener(app: AppHandle, state: Arc<AppState>) {
    let mut rx = state.orbit_events_tx.subscribe();
    tauri::async_runtime::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(OrbitBridgeEvent::UserTurnStarted {
                    session_id,
                    task_id,
                    prompt,
                    from_bot,
                    internal_report,
                }) => {
                    if from_bot || internal_report {
                        continue;
                    }
                    let Ok(bindings) = state.db.list_bot_bindings_for_session(&session_id) else {
                        continue;
                    };
                    if bindings.is_empty() {
                        continue;
                    }

                    let before_static_slugs: HashSet<String> = state
                        .static_server
                        .list_sites()
                        .await
                        .unwrap_or_default()
                        .into_iter()
                        .map(|s| s.slug)
                        .collect();

                    for binding in bindings {
                        let Ok(Some(channel)) = state.db.get_bot_channel(&binding.channel_id) else {
                            continue;
                        };
                        let settings = parse_wechat_settings(&channel);
                        if !channel.enabled
                            || !settings.sync_desktop_turns
                            || resolve_channel_token(&state, &channel).is_none()
                        {
                            continue;
                        }
                        let ws_name = state
                            .db
                            .get_workspace(&binding.workspace_id)
                            .ok()
                            .flatten()
                            .map(|w| w.name)
                            .unwrap_or_else(|| "当前项目".into());

                        // 记录这个由桌面端发起的任务，使它的完成/失败/审批更新
                        // 能像 Bot 发起的轮次一样被转发到微信。
                        state.bot_gateway.active_bot_tasks.write().await.insert(
                            session_id.clone(),
                            ActiveBotTask {
                                channel_id: binding.channel_id.clone(),
                                peer_id: binding.peer_id.clone(),
                                task_id: task_id.clone(),
                                workspace_id: binding.workspace_id.clone(),
                                workspace_name: ws_name,
                                before_static_slugs: before_static_slugs.clone(),
                            },
                        );

                        let trimmed_prompt = prompt.trim();
                        if !trimmed_prompt.is_empty() {
                            let synced = format!("💻 [桌面端]\n{trimmed_prompt}");
                            let _ = send_text_to_peer(
                                &app,
                                &state,
                                &binding.channel_id,
                                &binding.peer_id,
                                Some(&session_id),
                                Some(&task_id),
                                &synced,
                            )
                            .await;
                        }
                        break;
                    }
                }
                Ok(OrbitBridgeEvent::ApprovalRequested(req)) => {
                    let tracked = state
                        .bot_gateway
                        .active_bot_tasks
                        .read()
                        .await
                        .get(&req.session_id)
                        .cloned();

                    let target = if let Some(active) = tracked {
                        Some((active.channel_id, active.peer_id, active.workspace_name))
                    } else if let Ok(bindings) = state.db.list_bot_bindings_for_session(&req.session_id) {
                        bindings.into_iter().next().map(|b| {
                            let ws_name = state
                                .db
                                .get_workspace(&b.workspace_id)
                                .ok()
                                .flatten()
                                .map(|w| w.name)
                                .unwrap_or_else(|| "当前项目".into());
                            (b.channel_id, b.peer_id, ws_name)
                        })
                    } else {
                        None
                    };

                    if let Some((channel_id, peer_id, ws_name)) = target {
                        let should_forward = state
                            .db
                            .get_bot_channel(&channel_id)
                            .ok()
                            .flatten()
                            .map(|c| parse_wechat_settings(&c).forward_approvals)
                            .unwrap_or(true);
                        if should_forward {
                            let msg = format_approval_prompt(&req, &ws_name);
                            let _ = send_text_to_peer(
                                &app,
                                &state,
                                &channel_id,
                                &peer_id,
                                Some(&req.session_id),
                                Some(&req.task_id),
                                &msg,
                            )
                            .await;
                        }
                    } else {
                        notify_other_session_event(
                            &app,
                            &state,
                            &req.session_id,
                            Some(&req.task_id),
                            &format!(
                                "⚠️ [其他会话待审批]\n操作：{}\n内容：{}\n发送 /use <会话名> 切入后可回复「允许」或「拒绝」。",
                                req.kind, req.summary
                            ),
                        )
                        .await;
                    }
                }
                Ok(OrbitBridgeEvent::TaskStatusChanged {
                    session_id,
                    task_id,
                    status,
                    error_message,
                }) => {
                    let active = {
                        let mut guard = state.bot_gateway.active_bot_tasks.write().await;
                        match guard.get(&session_id) {
                            Some(t) if t.task_id.is_empty() || t.task_id == task_id => {
                                guard.remove(&session_id)
                            }
                            _ => None,
                        }
                    };

                    if reports::should_return_to_parent(&state.db, &session_id) {
                        state.bot_gateway.report_wakeup.notify_one();
                        tools::drain_messages(&app, &state, &session_id, status).await;
                        // Keep explicitly queued Bot follow-ups in the worker.
                        if status == TaskStatus::Completed {
                            let next = state.bot_gateway.queued_prompts.write().await.get_mut(&session_id).and_then(|queue| if queue.is_empty() { None } else { Some(queue.remove(0)) });
                            if let Some(next) = next {
                                let app = app.clone(); let state = state.clone(); let session_id = session_id.clone();
                                tauri::async_runtime::spawn(async move { let _ = dispatch_prompt_to_session(&app, &state, &next.channel_id, &next.peer_id, &session_id, &next.prompt).await; });
                            }
                        } else { state.bot_gateway.queued_prompts.write().await.remove(&session_id); }
                        continue;
                    }

                    // 兜底：如果已绑定 Bot 的会话上有一个较快的桌面端轮次在
                    // UserTurnStarted 被处理之前就已完成，仍要把最终结果转发到微信。
                    let active = match active {
                        Some(a) => Some(a),
                        None => state
                            .db
                            .list_bot_bindings_for_session(&session_id)
                            .ok()
                            .and_then(|bindings| {
                                bindings.into_iter().find_map(|b| {
                                    let ch = state.db.get_bot_channel(&b.channel_id).ok().flatten()?;
                                    let settings = parse_wechat_settings(&ch);
                                    if !ch.enabled
                                        || !settings.sync_desktop_turns
                                        || resolve_channel_token(&state, &ch).is_none()
                                    {
                                        return None;
                                    }
                                    let ws_name = state
                                        .db
                                        .get_workspace(&b.workspace_id)
                                        .ok()
                                        .flatten()
                                        .map(|w| w.name)
                                        .unwrap_or_else(|| "当前项目".into());
                                    Some(ActiveBotTask {
                                        channel_id: b.channel_id,
                                        peer_id: b.peer_id,
                                        task_id: task_id.clone(),
                                        workspace_id: b.workspace_id,
                                        workspace_name: ws_name,
                                        before_static_slugs: HashSet::new(),
                                    })
                                })
                            }),
                    };

                    let Some(active) = active else {
                        if matches!(status, TaskStatus::Completed | TaskStatus::Failed) {
                            let notice = match status {
                                TaskStatus::Completed => {
                                    let msgs = state
                                        .db
                                        .list_messages(&session_id, None, 200)
                                        .unwrap_or_default();
                                    let snippet = extract_task_reply_text(&msgs, &task_id)
                                        .map(|t| truncate_chars(t.trim(), 220))
                                        .unwrap_or_else(|| "任务已完成".into());
                                    format!("✅ [其他会话已完成]\n{snippet}")
                                }
                                TaskStatus::Failed => {
                                    let err = error_message.as_deref().unwrap_or("未知错误");
                                    format!("❌ [其他会话执行失败]\n{}", redact_secrets(err))
                                }
                                _ => String::new(),
                            };
                            if !notice.is_empty() {
                                notify_other_session_event(
                                    &app,
                                    &state,
                                    &session_id,
                                    Some(&task_id),
                                    &notice,
                                )
                                .await;
                            }
                        }
                        tools::drain_messages(&app, &state, &session_id, status).await;
                        continue;
                    };

                    let reply_text = match status {
                        TaskStatus::Completed => {
                            let messages = state
                                .db
                                .list_messages(&session_id, None, 400)
                                .unwrap_or_default();
                            let mut body = extract_task_reply_text(&messages, &task_id)
                                .unwrap_or_else(|| "✅ 任务已完成（无文本输出）。".to_string());

                            // 如果工作区有变更，在回复末尾追加简要的 git 工作区摘要。
                            if let Ok(Some(ws)) = state.db.get_workspace(&active.workspace_id) {
                                if let Ok(entries) = list_git_status(Path::new(&ws.root_path)).await {
                                    if !entries.is_empty() {
                                        body.push_str(&format!(
                                            "\n\n📁 当前工作区变更文件：{} 个",
                                            entries.len()
                                        ));
                                    }
                                }
                            }

                            // 如果已启用，在回复末尾追加新发布的静态预览链接。
                            let include_preview = state
                                .db
                                .get_bot_channel(&active.channel_id)
                                .ok()
                                .flatten()
                                .map(|c| parse_wechat_settings(&c).include_preview_links)
                                .unwrap_or(true);
                            if include_preview {
                                if let Ok(sites) = state.static_server.list_sites().await {
                                    let new_sites: Vec<_> = sites
                                        .into_iter()
                                        .filter(|s| !active.before_static_slugs.contains(&s.slug))
                                        .collect();
                                    if !new_sites.is_empty() {
                                        body.push_str("\n\n🌐 局域网预览链接：");
                                        for site in new_sites.iter().take(3) {
                                            body.push_str(&format!("\n• {}", site.url));
                                        }
                                    }
                                }
                            }
                            body
                        }
                        TaskStatus::Interrupted => "⏹️ 当前任务已中断。".to_string(),
                        TaskStatus::Failed => {
                            let err = error_message.as_deref().unwrap_or("未知错误");
                            format!("❌ 任务执行失败：{}", redact_secrets(err))
                        }
                        TaskStatus::Running => continue,
                    };

                    let reply_text = if state.db.is_bot_task_session(&session_id).unwrap_or(false) {
                        let title = state.db.get_session(&session_id).ok().flatten().map(|s| s.title).unwrap_or_else(|| "任务会话".into());
                        format!("📋 [任务会话：{title}]\n{reply_text}")
                    } else { reply_text };
                    let _ = state.db.update_bot_binding_last_reply(
                        &active.channel_id,
                        &active.peer_id,
                        &reply_text,
                    );
                    let _ = send_text_to_peer(
                        &app,
                        &state,
                        &active.channel_id,
                        &active.peer_id,
                        Some(&session_id),
                        Some(&task_id),
                        &reply_text,
                    )
                    .await;

                    tools::drain_messages(&app, &state, &session_id, status).await;
                    // 任务正常完成后，取出队列中的下一条微信提示词继续发送。
                    if matches!(status, TaskStatus::Completed) {
                        let next_item = {
                            let mut queues = state.bot_gateway.queued_prompts.write().await;
                            let popped = queues.get_mut(&session_id).and_then(|q| {
                                if q.is_empty() {
                                    None
                                } else {
                                    Some(q.remove(0))
                                }
                            });
                            if queues.get(&session_id).is_some_and(Vec::is_empty) {
                                queues.remove(&session_id);
                            }
                            popped
                        };
                        if let Some(queued) = next_item {
                            let app_c = app.clone();
                            let state_c = state.clone();
                            tauri::async_runtime::spawn(async move {
                                let _ = dispatch_prompt_to_session(
                                    &app_c,
                                    &state_c,
                                    &queued.channel_id,
                                    &queued.peer_id,
                                    &session_id,
                                    &queued.prompt,
                                )
                                .await;
                            });
                        }
                    } else {
                        state.bot_gateway.queued_prompts.write().await.remove(&session_id);
                    }
                }
                Ok(OrbitBridgeEvent::ItemUpsert(_) | OrbitBridgeEvent::ApprovalResolved { .. }) => {}
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    warn!("bot event listener lagged by {n} events");
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

/// 桌面端启动时自动连接已启用的 Bot 渠道。
pub fn spawn_auto_connect_bots(app: AppHandle, state: Arc<AppState>) {
    tauri::async_runtime::spawn(async move {
        let _ = ensure_default_wechat_channel(&state.db);
        let Ok(channels) = state.db.list_bot_channels() else {
            return;
        };
        for channel in channels {
            let settings = parse_wechat_settings(&channel);
            if channel.enabled && settings.auto_connect && resolve_channel_token(&state, &channel).is_some() {
                if let Err(err) = start_channel_loop(app.clone(), state.clone(), &channel.id).await {
                    warn!(channel_id = %channel.id, "auto-connect bot channel failed: {err}");
                }
            }
        }
    });
}

async fn stop_channel_loop(app: &AppHandle, state: &Arc<AppState>, channel_id: &str) {
    if let Some(handle) = state.bot_gateway.poll_tasks.lock().await.remove(channel_id) {
        handle.abort();
    }
    let has_cred = state
        .db
        .get_bot_channel(channel_id)
        .ok()
        .flatten()
        .map(|c| resolve_channel_token(state, &c).is_some())
        .unwrap_or(false);
    state
        .bot_gateway
        .set_runtime_state(
            app,
            channel_id,
            if has_cred {
                BotConnectionStatus::Disconnected
            } else {
                BotConnectionStatus::Unbound
            },
            None,
            false,
        )
        .await;
}

async fn start_channel_loop(
    app: AppHandle,
    state: Arc<AppState>,
    channel_id: &str,
) -> CmdResult<()> {
    let channel = state
        .db
        .get_bot_channel(channel_id)
        .map_err(map_err)?
        .ok_or_else(|| format!("未找到 Bot 渠道: {channel_id}"))?;
    let token = resolve_channel_token(&state, &channel)
        .ok_or_else(|| "尚未完成微信扫码绑定，请先扫码登录".to_string())?;

    // 停止该渠道先前的轮询任务。
    if let Some(prev) = state.bot_gateway.poll_tasks.lock().await.remove(channel_id) {
        prev.abort();
    }

    let channel_id_owned = channel.id.clone();
    let app_loop = app.clone();
    let state_loop = state.clone();

    state
        .bot_gateway
        .set_runtime_state(&app, channel_id, BotConnectionStatus::Connecting, None, false)
        .await;

    let handle = tauri::async_runtime::spawn(async move {
        let mut backoff_secs: u64 = 1;
        let mut cursor = state_loop
            .db
            .get_bot_channel(&channel_id_owned)
            .ok()
            .flatten()
            .map(|c| parse_wechat_settings(&c).get_updates_buf)
            .unwrap_or_default();
        let mut connected_once = false;

        loop {
            let current_channel = match state_loop.db.get_bot_channel(&channel_id_owned) {
                Ok(Some(c)) => c,
                _ => break,
            };
            let settings = parse_wechat_settings(&current_channel);
            let base_url = settings.base_url.clone();

            match state_loop
                .bot_gateway
                .client
                .get_updates(&base_url, &token, &cursor, &channel_id_owned)
                .await
            {
                Ok(batch) => {
                    backoff_secs = 1;
                    if !connected_once {
                        connected_once = true;
                        info!(channel_id = %channel_id_owned, "WeChat iLink long-poll connected");
                    }
                    state_loop
                        .bot_gateway
                        .set_runtime_state(
                            &app_loop,
                            &channel_id_owned,
                            BotConnectionStatus::Connected,
                            None,
                            !batch.messages.is_empty(),
                        )
                        .await;

                    if batch.next_cursor != cursor {
                        cursor = batch.next_cursor;
                        let mut updated_settings = settings;
                        updated_settings.get_updates_buf = cursor.clone();
                        if let Ok(val) = serde_json::to_value(&updated_settings) {
                            let _ = state_loop
                                .db
                                .update_bot_channel_config(&channel_id_owned, &val);
                        }
                    }

                    for msg in batch.messages {
                        let app_m = app_loop.clone();
                        let state_m = state_loop.clone();
                        tauri::async_runtime::spawn(async move {
                            handle_inbound_message(&app_m, &state_m, msg).await;
                        });
                    }
                }
                Err(BotError::AuthExpired) => {
                    warn!(channel_id = %channel_id_owned, "WeChat iLink token expired (-14)");
                    state_loop
                        .bot_gateway
                        .set_runtime_state(
                            &app_loop,
                            &channel_id_owned,
                            BotConnectionStatus::AuthExpired,
                            Some("微信登录凭证已过期，请重新扫码绑定".into()),
                            false,
                        )
                        .await;
                    break;
                }
                Err(err) => {
                    let err_msg = redact_secrets(&err.to_string());
                    debug!(channel_id = %channel_id_owned, backoff_secs, "getupdates error: {err_msg}");
                    state_loop
                        .bot_gateway
                        .set_runtime_state(
                            &app_loop,
                            &channel_id_owned,
                            BotConnectionStatus::Reconnecting,
                            Some(err_msg),
                            false,
                        )
                        .await;
                    tokio::time::sleep(Duration::from_secs(backoff_secs)).await;
                    backoff_secs = (backoff_secs * 2).min(30);
                }
            }
        }
    });

    state
        .bot_gateway
        .poll_tasks
        .lock()
        .await
        .insert(channel.id, handle);
    Ok(())
}

fn is_peer_allowed(channel: &BotChannelRecord, peer_id: &str) -> bool {
    if !channel.allowed_peers.is_empty() {
        return channel.allowed_peers.iter().any(|p| p == peer_id);
    }
    if let Some(owner) = channel.owner_peer_id.as_deref().filter(|s| !s.is_empty()) {
        return owner == peer_id;
    }
    // 如果服务端没有记录白名单或所有者，则默认拒绝，除非已显式配置。
    false
}

async fn handle_inbound_message(
    app: &AppHandle,
    state: &Arc<AppState>,
    msg: InboundBotMessage,
) {
    let Ok(Some(channel)) = state.db.get_bot_channel(&msg.channel_id) else {
        return;
    };

    // 按 external_msg_id 原子去重。
    let is_new = state
        .db
        .record_bot_message_log(
            &msg.channel_id,
            msg.external_msg_id.as_deref(),
            "inbound",
            &msg.peer_id,
            None,
            None,
            &msg.text,
            "received",
            None,
        )
        .unwrap_or(true);
    if !is_new {
        debug!(channel_id = %msg.channel_id, msg_id = ?msg.external_msg_id, "duplicate bot message ignored");
        return;
    }

    let _ = app.emit(
        "bot:activity",
        json!({ "channelId": msg.channel_id, "direction": "inbound" }),
    );

    if !is_peer_allowed(&channel, &msg.peer_id) {
        warn!(channel_id = %msg.channel_id, peer_id = %msg.peer_id, "blocked unauthorized bot peer");
        let _ = state.db.record_bot_message_log(
            &msg.channel_id,
            None,
            "inbound",
            &msg.peer_id,
            None,
            None,
            &format!("[已拦截非白名单发送者] {}", msg.text),
            "ignored",
            Some("发送者不在白名单中"),
        );
        return;
    }

    // 如果绑定已存在，立即刷新为最新的 context_token。
    if let Some(ctx) = msg.context_token.as_deref() {
        let _ = state
            .db
            .update_bot_binding_context(&msg.channel_id, &msg.peer_id, ctx);
    }

    let existing_binding = state
        .db
        .get_bot_binding(&msg.channel_id, &msg.peer_id)
        .ok()
        .flatten();

    let has_pending_approval = if let Some(b) = &existing_binding {
        state
            .pending_approvals_by_session
            .read()
            .await
            .get(&b.session_id)
            .is_some_and(|v| !v.is_empty())
    } else {
        false
    };

    let cmd = parse_bot_command(&msg.text, has_pending_approval);
    match cmd {
        BotCommand::Help => {
            let _ = send_text_with_ctx(
                app,
                state,
                &msg.channel_id,
                &msg.peer_id,
                msg.context_token.as_deref(),
                None,
                None,
                help_text(),
            )
            .await;
        }
        BotCommand::Status { all } => {
            let status_msg =
                build_status_message(state, &channel, existing_binding.as_ref(), all).await;
            let _ = send_text_with_ctx(
                app,
                state,
                &msg.channel_id,
                &msg.peer_id,
                msg.context_token.as_deref(),
                existing_binding.as_ref().map(|b| b.session_id.as_str()),
                None,
                &status_msg,
            )
            .await;
        }
        BotCommand::ListWorkspaces => {
            let workspaces = state.db.list_workspaces().unwrap_or_default();
            let current_ws = existing_binding
                .as_ref()
                .map(|b| b.workspace_id.as_str())
                .or(channel.default_workspace_id.as_deref());
            let reply = if workspaces.is_empty() {
                "当前 Orbit 尚未添加任何本地项目，请先在桌面端添加一个项目目录。".to_string()
            } else {
                let mut lines = vec!["📂 可用项目列表（发送 /ws <编号> 切换）：".to_string()];
                for (i, ws) in workspaces.iter().enumerate() {
                    let marker = if current_ws == Some(ws.id.as_str()) {
                        "（当前）"
                    } else {
                        ""
                    };
                    lines.push(format!("{}. {}{}\n   {}", i + 1, ws.name, marker, ws.root_path));
                }
                lines.join("\n")
            };
            let _ = send_text_with_ctx(
                app,
                state,
                &msg.channel_id,
                &msg.peer_id,
                msg.context_token.as_deref(),
                None,
                None,
                &reply,
            )
            .await;
        }
        BotCommand::SwitchWorkspace(target) => {
            let workspaces = state.db.list_workspaces().unwrap_or_default();
            let matched = resolve_workspace_target(&workspaces, &target);
            let reply = match matched {
                Some(ws) => match bind_peer_to_workspace(
                    app,
                    state,
                    &channel,
                    &msg.peer_id,
                    &ws,
                    msg.context_token.as_deref(),
                    true,
                    None,
                )
                .await
                {
                    Ok(sess) => format!(
                        "✅ 已切换到项目「{}」\n当前会话：{}\n现在可以直接发送任务指令。",
                        ws.name, sess.title
                    ),
                    Err(e) => format!("❌ 切换项目失败：{e}"),
                },
                None => format!("未找到匹配「{target}」的项目，请发送 /ws 查看项目编号。"),
            };
            let _ = send_text_with_ctx(
                app,
                state,
                &msg.channel_id,
                &msg.peer_id,
                msg.context_token.as_deref(),
                None,
                None,
                &reply,
            )
            .await;
        }
        BotCommand::NewSession(title) => {
            let ws = resolve_peer_workspace(state, &channel, existing_binding.as_ref());
            let reply = match ws {
                Some(ws) => match bind_peer_to_workspace(
                    app,
                    state,
                    &channel,
                    &msg.peer_id,
                    &ws,
                    msg.context_token.as_deref(),
                    true,
                    title.as_deref(),
                )
                .await
                {
                    Ok(sess) => format!(
                        "🆕 已在项目「{}」新建会话：{}\n请直接发送任务。",
                        ws.name, sess.title
                    ),
                    Err(e) => format!("❌ 新建会话失败：{e}"),
                },
                None => "当前尚未添加项目，请先在 Orbit 桌面端添加本地项目。".to_string(),
            };
            let _ = send_text_with_ctx(
                app,
                state,
                &msg.channel_id,
                &msg.peer_id,
                msg.context_token.as_deref(),
                None,
                None,
                &reply,
            )
            .await;
        }
        BotCommand::ListSessions { all } => {
            let current_sid = existing_binding.as_ref().map(|b| b.session_id.as_str());
            let snapshots = collect_all_session_snapshots(state).await;
            let reply = if all {
                if snapshots.is_empty() {
                    "当前 Orbit 暂无任何会话。".to_string()
                } else {
                    let mut lines = vec![
                        "💬 全部项目最近会话（/use <编号或名称> 切换，/peek <编号或名称> 查看详情）："
                            .to_string(),
                    ];
                    for (i, snap) in snapshots.iter().take(12).enumerate() {
                        let marker = if current_sid == Some(snap.session.id.as_str()) {
                            "（当前）"
                        } else {
                            ""
                        };
                        lines.push(format!(
                            "{}. {} [{}] {}{}",
                            i + 1,
                            status_badge(snap.live_status),
                            snap.workspace_name,
                            snap.session.title,
                            marker
                        ));
                    }
                    lines.join("\n")
                }
            } else {
                match resolve_peer_workspace(state, &channel, existing_binding.as_ref()) {
                    Some(ws) => {
                        let ws_snaps: Vec<_> = snapshots
                            .iter()
                            .filter(|s| s.workspace_id == ws.id)
                            .collect();
                        if ws_snaps.is_empty() {
                            format!("项目「{}」下暂无会话，发送 /new 创建新会话。", ws.name)
                        } else {
                            let mut lines = vec![format!(
                                "💬 项目「{}」最近会话（/use <编号> 切换，/peek <编号> 查看，/sessions all 看全部项目）：",
                                ws.name
                            )];
                            for (i, snap) in ws_snaps.iter().take(8).enumerate() {
                                let marker = if current_sid == Some(snap.session.id.as_str()) {
                                    "（当前）"
                                } else {
                                    ""
                                };
                                lines.push(format!(
                                    "{}. {} {}{}",
                                    i + 1,
                                    status_badge(snap.live_status),
                                    snap.session.title,
                                    marker
                                ));
                            }
                            lines.join("\n")
                        }
                    }
                    None => "当前尚未添加项目，请先在 Orbit 桌面端添加本地项目。".to_string(),
                }
            };
            let _ = send_text_with_ctx(
                app,
                state,
                &msg.channel_id,
                &msg.peer_id,
                msg.context_token.as_deref(),
                None,
                None,
                &reply,
            )
            .await;
        }
        BotCommand::UseSession(target) => {
            let current_ws_id =
                resolve_peer_workspace(state, &channel, existing_binding.as_ref()).map(|w| w.id);
            let snapshots = collect_all_session_snapshots(state).await;
            let chosen = resolve_session_target(&snapshots, current_ws_id.as_deref(), &target);
            let reply = match chosen {
                Some(snap) => {
                    let _ = state.db.upsert_bot_binding(
                        &msg.channel_id,
                        &msg.peer_id,
                        &snap.workspace_id,
                        &snap.session.id,
                        msg.context_token.as_deref(),
                    );
                    let _ = app.emit("bot:bindings_changed", json!({}));
                    format!(
                        "✅ 已切换到会话「{}」（项目：{} · {}）",
                        snap.session.title,
                        snap.workspace_name,
                        status_label(snap.live_status)
                    )
                }
                None => format!(
                    "未找到编号或名称为「{target}」的会话，发送 /sessions 或 /sessions all 查看列表。"
                ),
            };
            let _ = send_text_with_ctx(
                app,
                state,
                &msg.channel_id,
                &msg.peer_id,
                msg.context_token.as_deref(),
                None,
                None,
                &reply,
            )
            .await;
        }
        BotCommand::PeekSession(target) => {
            let current_ws_id =
                resolve_peer_workspace(state, &channel, existing_binding.as_ref()).map(|w| w.id);
            let snapshots = collect_all_session_snapshots(state).await;
            let reply = match resolve_session_target(&snapshots, current_ws_id.as_deref(), &target) {
                Some(snap) => build_peek_message(state, snap),
                None => format!(
                    "未找到编号或名称为「{target}」的会话，发送 /sessions all 查看全部会话。"
                ),
            };
            let _ = send_text_with_ctx(
                app,
                state,
                &msg.channel_id,
                &msg.peer_id,
                msg.context_token.as_deref(),
                None,
                None,
                &reply,
            )
            .await;
        }
        BotCommand::RenameSession(_) | BotCommand::DeleteSession(_) => {
            let current_ws_id = resolve_peer_workspace(state, &channel, existing_binding.as_ref()).map(|w| w.id);
            let snapshots = collect_all_session_snapshots(state).await;
            let chosen = match &cmd {
                BotCommand::DeleteSession(Some(target)) => resolve_session_target(&snapshots, current_ws_id.as_deref(), target),
                _ => existing_binding.as_ref().and_then(|b| snapshots.iter().find(|s| s.session.id == b.session_id)),
            };
            let reply = match chosen {
                None => "未找到会话，请发送 /sessions 查看列表。".to_string(),
                Some(snap) => {
                    let session = &snap.session;
                    let result = match &cmd {
                        BotCommand::RenameSession(title) => state.db.rename_session(&session.id, title),
                        _ => {
                            if state.active_tasks_by_session.read().await.contains_key(&session.id)
                                || state.pending_approvals_by_session.read().await.contains_key(&session.id) {
                                let _ = send_text_with_ctx(app, state, &msg.channel_id, &msg.peer_id, msg.context_token.as_deref(), None, None, "请先 /use 切换到该会话并 /stop 停止执行，再删除会话。").await;
                                return;
                            }
                            state.db.delete_session(&session.id)
                        }
                    };
                    match result {
                        Ok(()) => {
                            if matches!(&cmd, BotCommand::DeleteSession(_)) {
                                state.bot_gateway.queued_prompts.write().await.remove(&session.id);
                                let _ = app.emit("bot:bindings_changed", json!({}));
                            }
                            let _ = app.emit("session:changed", json!({"workspaceId": session.workspace_id}));
                            match &cmd {
                                BotCommand::RenameSession(title) => format!("✅ 已重命名为：{}", title.trim()),
                                _ => format!("✅ 已删除会话：{}", session.title),
                            }
                        }
                        Err(e) => format!("❌ 操作失败：{e}"),
                    }
                }
            };
            let _ = send_text_with_ctx(app, state, &msg.channel_id, &msg.peer_id, msg.context_token.as_deref(), None, None, &reply).await;
        }
        BotCommand::ListModels => {
            let mut route = resolve_bot_route(state, &channel, true).await;
            if let Some(session) = existing_binding.as_ref().and_then(|b| state.db.get_session(&b.session_id).ok().flatten()) {
                route.model = session.model.or(route.model);
            }
            let current_model = route.model.as_deref().unwrap_or("供应商默认");
            let mut lines = vec![
                format!("🧠 当前供应商：{}", route.provider_name),
                format!("• 当前模型：{current_model}"),
            ];
            if route.available_models.is_empty() {
                lines.push("暂未发现可选模型列表，可直接发送 /model <模型ID> 手动指定，或发送 /model auto 恢复默认。".to_string());
            } else {
                lines.push("可选模型（发送 /model <编号或模型ID> 切换，/model auto 恢复默认）：".to_string());
                for (i, m) in route.available_models.iter().take(15).enumerate() {
                    let marker = if route.model.as_deref() == Some(m.id.as_str()) {
                        "（当前）"
                    } else {
                        ""
                    };
                    lines.push(format!("{}. {}{}", i + 1, m.id, marker));
                }
            }
            let _ = send_text_with_ctx(
                app,
                state,
                &msg.channel_id,
                &msg.peer_id,
                msg.context_token.as_deref(),
                None,
                None,
                &lines.join("\n"),
            )
            .await;
        }
        BotCommand::SwitchModel(target) => {
            let reply = match existing_binding.as_ref().and_then(|b| state.db.get_session(&b.session_id).ok().flatten()) {
                None => "当前没有绑定会话，请先 /new 或 /use <编号或名称>。".to_string(),
                Some(session) => {
                    let trimmed = target.trim();
                    let route = resolve_bot_route(state, &channel, true).await;
                    let chosen = if matches!(trimmed.to_lowercase().as_str(), "auto" | "default" | "默认" | "重置") {
                        None
                    } else if let Ok(index) = trimmed.parse::<usize>() {
                        route.available_models.get(index.wrapping_sub(1)).map(|m| m.id.clone())
                    } else {
                        Some(trimmed.to_string())
                    };
                    if trimmed.parse::<usize>().is_ok() && chosen.is_none() {
                        "模型编号无效，请发送 /model 查看列表。".to_string()
                    } else {
                        match state.db.set_session_model(&session.id, chosen.as_deref()) {
                            Ok(()) => {
                                let _ = app.emit("session:changed", json!({"workspaceId": session.workspace_id}));
                                format!("✅ 会话「{}」模型已设为：{}（下一轮生效）", session.title, chosen.as_deref().unwrap_or("供应商默认"))
                            }
                            Err(e) => format!("❌ 切换模型失败：{e}"),
                        }
                    }
                }
            };
            let _ = send_text_with_ctx(
                app,
                state,
                &msg.channel_id,
                &msg.peer_id,
                msg.context_token.as_deref(),
                None,
                None,
                &reply,
            )
            .await;
        }
        BotCommand::Stop => {
            let reply = match &existing_binding {
                Some(b) => {
                    state.bot_gateway.queued_prompts.write().await.remove(&b.session_id);
                    match agent_service::interrupt_turn(state, &b.session_id).await {
                        Ok(res) if res.outcome == "requested" => "⏹️ 已发送中断指令。".to_string(),
                        Ok(_) => "当前没有正在运行的任务。".to_string(),
                        Err(e) => format!("❌ 中断失败：{e}"),
                    }
                }
                None => "当前没有绑定任何运行中的会话。".to_string(),
            };
            let _ = send_text_with_ctx(
                app,
                state,
                &msg.channel_id,
                &msg.peer_id,
                msg.context_token.as_deref(),
                existing_binding.as_ref().map(|b| b.session_id.as_str()),
                None,
                &reply,
            )
            .await;
        }
        BotCommand::Approve { for_session } => {
            let decision = if for_session {
                ApprovalDecisionKind::AcceptForSession
            } else {
                ApprovalDecisionKind::Accept
            };
            let reply = handle_remote_approval(app, state, existing_binding.as_ref(), decision).await;
            let _ = send_text_with_ctx(
                app,
                state,
                &msg.channel_id,
                &msg.peer_id,
                msg.context_token.as_deref(),
                existing_binding.as_ref().map(|b| b.session_id.as_str()),
                None,
                &reply,
            )
            .await;
        }
        BotCommand::Deny => {
            let reply = handle_remote_approval(
                app,
                state,
                existing_binding.as_ref(),
                ApprovalDecisionKind::Decline,
            )
            .await;
            let _ = send_text_with_ctx(
                app,
                state,
                &msg.channel_id,
                &msg.peer_id,
                msg.context_token.as_deref(),
                existing_binding.as_ref().map(|b| b.session_id.as_str()),
                None,
                &reply,
            )
            .await;
        }
        BotCommand::LastReply => {
            let reply = existing_binding
                .as_ref()
                .and_then(|b| b.last_reply_cache.clone())
                .unwrap_or_else(|| "暂无可重发的最近任务结果。".to_string());
            let _ = send_text_with_ctx(
                app,
                state,
                &msg.channel_id,
                &msg.peer_id,
                msg.context_token.as_deref(),
                existing_binding.as_ref().map(|b| b.session_id.as_str()),
                None,
                &reply,
            )
            .await;
        }
        BotCommand::Prompt(prompt) => {
            let result = async {
                let binding = ensure_peer_session_binding(app, state, &channel, &msg.peer_id, msg.context_token.as_deref()).await?;
                if state.active_tasks_by_session.read().await.contains_key(&binding.session_id) {
                    state.bot_gateway.queued_prompts.write().await.entry(binding.session_id.clone()).or_default().push(QueuedBotPrompt {
                        channel_id: msg.channel_id.clone(), peer_id: msg.peer_id.clone(), prompt,
                    });
                    return Ok("⏳ 消息已加入当前会话队列。可发送 /stop 中断任务。".to_string());
                }
                dispatch_prompt_to_session(app, state, &msg.channel_id, &msg.peer_id, &binding.session_id, &prompt).await?;
                Ok(String::new())
            }.await;
            let reply = result.unwrap_or_else(|error: String| format!("❌ {error}"));
            if !reply.is_empty() {
                let _ = send_text_with_ctx(app, state, &msg.channel_id, &msg.peer_id, msg.context_token.as_deref(), None, None, &reply).await;
            }
        }
    }
}

async fn dispatch_prompt_to_session(
    app: &AppHandle,
    state: &Arc<AppState>,
    channel_id: &str,
    peer_id: &str,
    session_id: &str,
    prompt: &str,
) -> CmdResult<String> {
    let channel = match state.db.get_bot_channel(channel_id).ok().flatten() {
        Some(c) => c,
        None => return Err("Bot 渠道已不存在".into()),
    };
    if state.active_tasks_by_session.read().await.contains_key(session_id) {
        state.bot_gateway.queued_prompts.write().await.entry(session_id.to_string()).or_default().push(QueuedBotPrompt { channel_id: channel_id.to_string(), peer_id: peer_id.to_string(), prompt: prompt.to_string() });
        return Ok(session_id.to_string());
    }
    let settings = parse_wechat_settings(&channel);
    let mut route = resolve_bot_route(state, &channel, false).await;

    let mut session = match state.db.get_session(session_id).ok().flatten() {
        Some(s) => s,
        None => return Err("会话已不存在".into()),
    };
    route.model = session.model.clone().or(route.model);
    let workspace = match state.db.get_workspace(&session.workspace_id).ok().flatten() {
        Some(w) => w,
        None => return Err("项目已不存在".into()),
    };

    // 如果已绑定的会话中已存在由其他供应商创建的 Codex 线程，
    // 则干净地切换到一个全新的 Bot 会话，避免 Codex 拒绝供应商变更，
    // 或继续通过过期的供应商/模型组合进行路由。
    let session_provider_mismatch = session.native_session_id.is_some()
        && session.provider_id.as_deref().unwrap_or("default") != route.provider_id.as_str();
    if session_provider_mismatch {
        if let Ok(fresh) = create_bot_session_with_route(
            app,
            state,
            &workspace.id,
            None,
            &route,
        ) {
            let ctx = state
                .db
                .get_bot_binding(channel_id, peer_id)
                .ok()
                .flatten()
                .and_then(|b| b.context_token);
            let _ = state.db.upsert_bot_binding(
                channel_id,
                peer_id,
                &workspace.id,
                &fresh.id,
                ctx.as_deref(),
            );
            let _ = app.emit("bot:bindings_changed", json!({}));
            session = fresh;
        }
    }
    let active_session_id = session.id.clone();

    if settings.send_ack {
        let _ = send_text_to_peer(
            app,
            state,
            channel_id,
            peer_id,
            Some(&active_session_id),
            None,
            &format!(
                "🤖 已收到，正在「{}」中处理（{} · {}）...",
                workspace.name,
                route.provider_name,
                route.model.as_deref().unwrap_or("默认模型")
            ),
        )
        .await;
    }

    let before_static_slugs: HashSet<String> = state
        .static_server
        .list_sites()
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.slug)
        .collect();

    // 必须在 send_turn 之前登记活跃的 Bot 任务，
    // 这样即使某个较快的轮次在 send_turn 的 RPC 返回前就已完成，它的回复仍能转发到微信。
    state.bot_gateway.active_bot_tasks.write().await.entry(active_session_id.clone()).or_insert(
        ActiveBotTask {
            channel_id: channel_id.to_string(),
            peer_id: peer_id.to_string(),
            task_id: String::new(),
            workspace_id: workspace.id.clone(),
            workspace_name: workspace.name.clone(),
            before_static_slugs,
        },
    );

    let send_result = agent_service::send_turn(
        app,
        state,
        SendTurnInput {
            session_id: active_session_id.clone(),
            prompt: prompt.to_string(),
            provider_id: Some(route.provider_id.clone()),
            model: route.model.clone(),
            reasoning_effort: None,
            approval_policy: None,
            attachments: Vec::new(),
            task_report_id: None,
        },
        true,
    )
    .await;

    match send_result {
        Ok(out) => {
            if let Some(active) = state
                .bot_gateway
                .active_bot_tasks
                .write()
                .await
                .get_mut(&active_session_id)
            {
                if active.task_id.is_empty() {
                    active.task_id = out.task_id;
                }
            }
            Ok(active_session_id)
        }
        Err(err) => {
            if err == "当前会话正在执行，请先等待或停止当前任务" {
                state.bot_gateway.queued_prompts.write().await.entry(active_session_id.clone()).or_default().push(QueuedBotPrompt { channel_id: channel_id.to_string(), peer_id: peer_id.to_string(), prompt: prompt.to_string() });
                return Ok(active_session_id);
            }
            state
                .bot_gateway
                .active_bot_tasks
                .write()
                .await
                .remove(&active_session_id);
            let _ = send_text_to_peer(
                app,
                state,
                channel_id,
                peer_id,
                Some(&active_session_id),
                None,
                &format!("❌ 启动任务失败：{}", redact_secrets(&err)),
            )
            .await;
            Err(map_err(err))
        }
    }
}

async fn handle_remote_approval(
    app: &AppHandle,
    state: &Arc<AppState>,
    binding: Option<&BotSessionBinding>,
    decision: ApprovalDecisionKind,
) -> String {
    let Some(binding) = binding else {
        return "当前没有待审批请求。".to_string();
    };
    let pending = state
        .pending_approvals_by_session
        .read()
        .await
        .get(&binding.session_id)
        .and_then(|list| list.first().cloned());

    let Some(req) = pending else {
        return "当前会话没有待审批请求。".to_string();
    };

    match agent_service::respond_approval(app, state, &req.runtime_id, &req.approval_id, decision)
        .await
    {
        Ok(()) => match decision {
            ApprovalDecisionKind::Accept => "✅ 已批准该操作，Agent 继续执行。".to_string(),
            ApprovalDecisionKind::AcceptForSession => {
                "✅ 已批准并在本会话持续允许，Agent 继续执行。".to_string()
            }
            ApprovalDecisionKind::Decline => "🛑 已拒绝该操作。".to_string(),
        },
        Err(err) => format!("❌ 提交审批结果失败：{err}"),
    }
}

fn resolve_workspace_target<'a>(workspaces: &'a [Workspace], target: &str) -> Option<&'a Workspace> {
    if let Ok(idx) = target.trim().parse::<usize>() {
        if let Some(ws) = idx.checked_sub(1).and_then(|i| workspaces.get(i)) {
            return Some(ws);
        }
    }
    let q = target.trim().to_lowercase();
    workspaces
        .iter()
        .find(|w| w.name.to_lowercase() == q)
        .or_else(|| workspaces.iter().find(|w| w.name.to_lowercase().contains(&q)))
}

fn resolve_peer_workspace(
    state: &AppState,
    channel: &BotChannelRecord,
    binding: Option<&BotSessionBinding>,
) -> Option<Workspace> {
    if let Some(b) = binding {
        if let Ok(Some(ws)) = state.db.get_workspace(&b.workspace_id) {
            return Some(ws);
        }
    }
    if let Some(def_id) = channel.default_workspace_id.as_deref() {
        if let Ok(Some(ws)) = state.db.get_workspace(def_id) {
            return Some(ws);
        }
    }
    state.db.list_workspaces().ok()?.into_iter().next()
}

#[derive(Debug, Clone)]
struct ResolvedBotRoute {
    provider_id: String,
    provider_name: String,
    model: Option<String>,
    available_models: Vec<ProviderModel>,
}

async fn resolve_bot_route(
    state: &AppState,
    channel: &BotChannelRecord,
    fetch_remote_catalog: bool,
) -> ResolvedBotRoute {
    let bot_settings = parse_wechat_settings(channel);
    let app_settings = state.db.load_settings().unwrap_or_default();
    let providers = state.all_providers().await.unwrap_or_default();

    let preferred_provider_id = bot_settings
        .provider_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            app_settings
                .default_provider_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .filter(|pid| *pid == "default" || providers.iter().any(|p| p.id == *pid && p.enabled))
                .map(ToString::to_string)
        })
        .or_else(|| {
            state
                .ccswitch_records
                .try_read()
                .ok()
                .and_then(|recs| {
                    recs.iter()
                        .find(|r| r.is_current && r.provider.enabled)
                        .map(|r| r.provider.id.clone())
                })
        })
        .or_else(|| {
            providers
                .iter()
                .find(|p| p.enabled && p.agent_type == AgentType::Codex)
                .map(|p| p.id.clone())
        })
        .unwrap_or_else(|| "default".to_string());

    if preferred_provider_id == "default" {
        let env_models = load_default_env_codex_models();
        let model = env_models.first().map(|m| m.id.clone())
            .or(app_settings.default_model);
        return ResolvedBotRoute {
            provider_id: "default".to_string(),
            provider_name: "默认环境".to_string(),
            model,
            available_models: env_models,
        };
    }

    let resolved = state
        .resolve_provider_with_secret(&preferred_provider_id)
        .await
        .ok()
        .flatten();

    let Some((provider, secret)) = resolved else {
        return ResolvedBotRoute {
            provider_id: preferred_provider_id.clone(),
            provider_name: preferred_provider_id,
            model: app_settings.default_model,
            available_models: Vec::new(),
        };
    };

    let mut available_models = provider.models.clone();
    if let Some(def) = provider
        .default_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !available_models.iter().any(|m| m.id == def) {
            available_models.insert(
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

    if fetch_remote_catalog || available_models.is_empty() {
        let remote = fetch_provider_models(&provider.base_url, secret.as_deref()).await;
        for rm in remote {
            if !available_models.iter().any(|m| m.id == rm.id) {
                available_models.push(rm);
            }
        }
    }

    let chosen_model = provider.default_model.as_deref().map(str::trim)
        .filter(|s| !s.is_empty()).map(ToString::to_string)
        .or_else(|| available_models.first().map(|m| m.id.clone()))
        .or(app_settings.default_model);

    ResolvedBotRoute {
        provider_id: provider.id,
        provider_name: provider.name,
        model: chosen_model,
        available_models,
    }
}

#[allow(clippy::too_many_arguments)]
async fn bind_peer_to_workspace(
    app: &AppHandle,
    state: &AppState,
    channel: &BotChannelRecord,
    peer_id: &str,
    workspace: &Workspace,
    context_token: Option<&str>,
    force_new_session: bool,
    custom_title: Option<&str>,
) -> std::result::Result<Session, String> {
    let route = resolve_bot_route(state, channel, false).await;
    let session = if !force_new_session {
        if let Some(existing) = state
            .db
            .list_sessions(&workspace.id, false)
            .map_err(map_err)?
            .into_iter()
            .find(|s| s.provider_id.as_deref().unwrap_or("default") == route.provider_id.as_str())
        {
            existing
        } else {
            create_bot_session_with_route(app, state, &workspace.id, custom_title, &route)?
        }
    } else {
        create_bot_session_with_route(app, state, &workspace.id, custom_title, &route)?
    };

    state
        .db
        .upsert_bot_binding(&channel.id, peer_id, &workspace.id, &session.id, context_token)
        .map_err(map_err)?;
    let _ = app.emit("bot:bindings_changed", json!({}));
    Ok(session)
}

fn create_bot_session_with_route(
    app: &AppHandle,
    state: &AppState,
    workspace_id: &str,
    custom_title: Option<&str>,
    route: &ResolvedBotRoute,
) -> std::result::Result<Session, String> {
    let settings = state.db.load_settings().map_err(map_err)?;
    let title = custom_title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("微信会话");
    let provider_id = if route.provider_id == "default" {
        None
    } else {
        Some(route.provider_id.clone())
    };
    let sess = state
        .db
        .create_session(
            workspace_id,
            title,
            AgentType::Codex,
            provider_id,
            route.model.clone(),
            Some(settings.default_reasoning_effort),
        )
        .map_err(map_err)?;
    let _ = app.emit("session:created", &sess);
    Ok(sess)
}

async fn ensure_peer_session_binding(
    app: &AppHandle,
    state: &AppState,
    channel: &BotChannelRecord,
    peer_id: &str,
    context_token: Option<&str>,
) -> std::result::Result<BotSessionBinding, String> {
    if let Some(existing) = state
        .db
        .get_bot_binding(&channel.id, peer_id)
        .map_err(map_err)?
    {
        if let Ok(Some(sess)) = state.db.get_session(&existing.session_id) {
            if !sess.is_archived {
                return Ok(existing);
            }
        }
    }
    let ws = resolve_peer_workspace(state, channel, None).ok_or_else(|| {
        "尚未配置可用项目工作区，请先在 Orbit 桌面端添加至少一个本地项目目录。".to_string()
    })?;
    let sess = bind_peer_to_workspace(
        app,
        state,
        channel,
        peer_id,
        &ws,
        context_token,
        true,
        None,
    )
    .await?;
    state
        .db
        .get_bot_binding(&channel.id, peer_id)
        .map_err(map_err)?
        .ok_or_else(|| format!("无法加载会话绑定: {}", sess.id))
}

#[derive(Debug, Clone)]
struct SessionLiveSnapshot {
    workspace_id: String,
    workspace_name: String,
    session: Session,
    live_status: SessionStatus,
    pending_approvals: Vec<String>,
}

fn status_badge(status: SessionStatus) -> &'static str {
    match status {
        SessionStatus::Running => "🔄",
        SessionStatus::WaitingApproval => "⚠️",
        SessionStatus::Error => "❌",
        SessionStatus::Idle => "⚪",
        SessionStatus::Archived => "📦",
    }
}

fn status_label(status: SessionStatus) -> &'static str {
    match status {
        SessionStatus::Running => "运行中",
        SessionStatus::WaitingApproval => "待审批",
        SessionStatus::Error => "异常",
        SessionStatus::Idle => "空闲",
        SessionStatus::Archived => "已归档",
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        text.to_string()
    } else {
        let prefix: String = text.chars().take(max_chars).collect();
        format!("{prefix}…")
    }
}

async fn collect_all_session_snapshots(state: &AppState) -> Vec<SessionLiveSnapshot> {
    let workspaces = state.db.list_workspaces().unwrap_or_default();
    let active_tasks = state.active_tasks_by_session.read().await;
    let pending_approvals = state.pending_approvals_by_session.read().await;

    let mut out = Vec::new();
    for ws in workspaces {
        let sessions = state.db.list_sessions(&ws.id, false).unwrap_or_default();
        for sess in sessions {
            let pending = pending_approvals
                .get(&sess.id)
                .map(|list| list.iter().map(|r| r.summary.clone()).collect::<Vec<_>>())
                .unwrap_or_default();
            let live_status = if !pending.is_empty() {
                SessionStatus::WaitingApproval
            } else if active_tasks.contains_key(&sess.id) {
                SessionStatus::Running
            } else {
                sess.status
            };
            out.push(SessionLiveSnapshot {
                workspace_id: ws.id.clone(),
                workspace_name: ws.name.clone(),
                session: sess,
                live_status,
                pending_approvals: pending,
            });
        }
    }
    out.sort_by(|a, b| b.session.updated_at.cmp(&a.session.updated_at));
    out
}

fn resolve_session_target<'a>(
    snapshots: &'a [SessionLiveSnapshot],
    current_workspace_id: Option<&str>,
    target: &str,
) -> Option<&'a SessionLiveSnapshot> {
    let trimmed = target.trim();
    if let Ok(idx) = trimmed.parse::<usize>() {
        if let Some(pos) = idx.checked_sub(1) {
            if let Some(ws_id) = current_workspace_id {
                let ws_snaps: Vec<_> = snapshots
                    .iter()
                    .filter(|s| s.workspace_id == ws_id)
                    .collect();
                if let Some(found) = ws_snaps.get(pos).copied() {
                    return Some(found);
                }
            }
            if let Some(found) = snapshots.get(pos) {
                return Some(found);
            }
        }
    }
    let q = trimmed.to_lowercase();
    snapshots
        .iter()
        .find(|s| s.session.title.to_lowercase() == q)
        .or_else(|| {
            snapshots
                .iter()
                .find(|s| s.session.title.to_lowercase().contains(&q))
        })
        .or_else(|| {
            snapshots.iter().find(|s| {
                format!("{} {}", s.workspace_name, s.session.title)
                    .to_lowercase()
                    .contains(&q)
            })
        })
}

fn build_peek_message(state: &AppState, snap: &SessionLiveSnapshot) -> String {
    let mut lines = vec![
        format!(
            "👀 会话详情：{} {}",
            status_badge(snap.live_status),
            snap.session.title
        ),
        format!("• 项目：{}", snap.workspace_name),
        format!("• 状态：{}", status_label(snap.live_status)),
    ];
    if let Some(model) = snap.session.model.as_deref() {
        lines.push(format!("• 模型：{model}"));
    }
    if !snap.pending_approvals.is_empty() {
        lines.push(format!(
            "• 待审批：{}",
            truncate_chars(&snap.pending_approvals[0], 140)
        ));
    }

    let messages = state
        .db
        .list_messages(&snap.session.id, None, 200)
        .unwrap_or_default();
    let last_user = messages.iter().rev().find_map(|m| {
        if m.role == "user" {
            m.content
                .get("text")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| truncate_chars(s, 140))
        } else {
            None
        }
    });
    let last_assistant = messages.iter().rev().find_map(|m| {
        if m.role == "assistant" && matches!(m.msg_type.as_str(), "agentMessage" | "text") {
            m.content
                .get("text")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| truncate_chars(s, 400))
        } else {
            None
        }
    });

    if let Some(ref u) = last_user {
        lines.push(format!("\n最近提问：{u}"));
    }
    if let Some(a) = last_assistant {
        lines.push(format!("\n最近回复：\n{a}"));
    } else if last_user.is_none() {
        lines.push("\n暂无消息记录。".to_string());
    }
    lines.push(format!(
        "\n提示：发送 /use {} 可切换到该会话继续对话。",
        snap.session.title
    ));
    lines.join("\n")
}

async fn notify_other_session_event(
    app: &AppHandle,
    state: &Arc<AppState>,
    session_id: &str,
    task_id: Option<&str>,
    body: &str,
) {
    let Ok(channels) = state.db.list_bot_channels() else {
        return;
    };
    let Some(sess) = state.db.get_session(session_id).ok().flatten() else {
        return;
    };
    let ws_name = state
        .db
        .get_workspace(&sess.workspace_id)
        .ok()
        .flatten()
        .map(|w| w.name)
        .unwrap_or_else(|| "未知项目".into());

    let message = format!("项目「{ws_name}」· 会话「{}」\n{body}", sess.title);

    for ch in channels {
        let settings = parse_wechat_settings(&ch);
        if !ch.enabled
            || !settings.notify_other_sessions
            || resolve_channel_token(state, &ch).is_none()
        {
            continue;
        }
        let Some(owner_peer) = ch
            .owner_peer_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .or_else(|| ch.allowed_peers.first().map(String::as_str))
        else {
            continue;
        };
        let _ = send_text_to_peer(
            app,
            state,
            &ch.id,
            owner_peer,
            Some(session_id),
            task_id,
            &message,
        )
        .await;
    }
}

async fn build_status_message(
    state: &AppState,
    channel: &BotChannelRecord,
    binding: Option<&BotSessionBinding>,
    show_all: bool,
) -> String {
    let ws = resolve_peer_workspace(state, channel, binding);
    let ws_name = ws.as_ref().map(|w| w.name.as_str()).unwrap_or("未选择");
    let sess = binding.and_then(|b| state.db.get_session(&b.session_id).ok().flatten());
    let sess_title = sess.as_ref().map(|s| s.title.as_str()).unwrap_or("尚未创建");
    let current_sid = binding.map(|b| b.session_id.as_str());

    let snapshots = collect_all_session_snapshots(state).await;
    let current_snap = current_sid.and_then(|sid| snapshots.iter().find(|s| s.session.id == sid));
    let current_status = current_snap
        .map(|s| s.live_status)
        .unwrap_or(SessionStatus::Idle);
    let pending_count = current_snap
        .map(|s| s.pending_approvals.len())
        .unwrap_or(0);

    let settings = state.db.load_settings().unwrap_or_default();
    let mut route = resolve_bot_route(state, channel, false).await;
    route.model = sess.as_ref().and_then(|s| s.model.clone()).or(route.model);
    let model = route.model.as_deref().unwrap_or("默认模型");

    let mut lines = vec![
        "📊 Orbit 运行状态".to_string(),
        format!("• 当前项目：{ws_name}"),
        format!("• 当前会话：{sess_title}"),
        format!("• 供应商：{}", route.provider_name),
        format!("• 模型：{model}"),
        format!("• 审批策略：{}", settings.approval_policy),
        format!(
            "• 任务状态：{} {}",
            status_badge(current_status),
            status_label(current_status)
        ),
        format!("• 待审批请求：{pending_count} 条"),
    ];

    let others: Vec<_> = snapshots
        .iter()
        .filter(|s| current_sid != Some(s.session.id.as_str()))
        .collect();

    if !others.is_empty() {
        let active_others: Vec<_> = others
            .iter()
            .copied()
            .filter(|s| {
                matches!(
                    s.live_status,
                    SessionStatus::Running | SessionStatus::WaitingApproval | SessionStatus::Error
                )
            })
            .collect();

        if show_all {
            lines.push(format!("\n📋 其他会话总览（共 {} 个，展示最近 12 个）：", others.len()));
            for snap in others.iter().take(12) {
                let extra = snap
                    .pending_approvals
                    .first()
                    .map(|p| format!(" · 审批：{}", truncate_chars(p, 48)))
                    .unwrap_or_default();
                lines.push(format!(
                    "• {} [{}] {}（{}）{}",
                    status_badge(snap.live_status),
                    snap.workspace_name,
                    snap.session.title,
                    status_label(snap.live_status),
                    extra
                ));
            }
        } else if !active_others.is_empty() {
            lines.push(format!(
                "\n🔔 其他活跃/异常会话（{} / {}）：",
                active_others.len(),
                others.len()
            ));
            for snap in active_others.iter().take(8) {
                let extra = snap
                    .pending_approvals
                    .first()
                    .map(|p| format!(" · 审批：{}", truncate_chars(p, 48)))
                    .unwrap_or_default();
                lines.push(format!(
                    "• {} [{}] {}（{}）{}",
                    status_badge(snap.live_status),
                    snap.workspace_name,
                    snap.session.title,
                    status_label(snap.live_status),
                    extra
                ));
            }
            lines.push("提示：发送 /peek <会话名> 查看进展，/status all 查看全部会话。".to_string());
        } else {
            lines.push(format!(
                "\n其他 {} 个会话均为空闲（发送 /sessions all 查看列表）。",
                others.len()
            ));
        }
    }

    lines.join("\n")
}

async fn send_text_to_peer(
    app: &AppHandle,
    state: &Arc<AppState>,
    channel_id: &str,
    peer_id: &str,
    session_id: Option<&str>,
    task_id: Option<&str>,
    text: &str,
) -> std::result::Result<(), BotError> {
    let ctx = state
        .db
        .get_bot_binding(channel_id, peer_id)
        .ok()
        .flatten()
        .and_then(|b| b.context_token);
    send_text_with_ctx(
        app,
        state,
        channel_id,
        peer_id,
        ctx.as_deref(),
        session_id,
        task_id,
        text,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn send_text_with_ctx(
    app: &AppHandle,
    state: &Arc<AppState>,
    channel_id: &str,
    peer_id: &str,
    context_token: Option<&str>,
    session_id: Option<&str>,
    task_id: Option<&str>,
    text: &str,
) -> std::result::Result<(), BotError> {
    let channel = state
        .db
        .get_bot_channel(channel_id)
        .ok()
        .flatten()
        .ok_or_else(|| BotError::Config(format!("未找到渠道 {channel_id}")))?;
    let token = resolve_channel_token(state, &channel).ok_or(BotError::AuthExpired)?;
    let settings = parse_wechat_settings(&channel);

    let res = state
        .bot_gateway
        .client
        .send_text_message(&settings.base_url, &token, peer_id, context_token, text)
        .await;

    match &res {
        Ok(()) => {
            let _ = state.db.record_bot_message_log(
                channel_id,
                None,
                "outbound",
                peer_id,
                session_id,
                task_id,
                text,
                "sent",
                None,
            );
            state
                .bot_gateway
                .set_runtime_state(app, channel_id, BotConnectionStatus::Connected, None, true)
                .await;
        }
        Err(err) => {
            let err_str = redact_secrets(&err.to_string());
            let _ = state.db.record_bot_message_log(
                channel_id,
                None,
                "outbound",
                peer_id,
                session_id,
                task_id,
                text,
                "failed",
                Some(&err_str),
            );
            if matches!(err, BotError::AuthExpired) {
                state
                    .bot_gateway
                    .set_runtime_state(
                        app,
                        channel_id,
                        BotConnectionStatus::AuthExpired,
                        Some(err_str),
                        false,
                    )
                    .await;
            }
        }
    }

    let _ = app.emit(
        "bot:activity",
        json!({ "channelId": channel_id, "direction": "outbound" }),
    );
    res
}

// ---- Tauri 命令 ----

#[tauri::command]
pub async fn bot_channel_list(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<BotChannelView>> {
    let _ = ensure_default_wechat_channel(&state.db).map_err(map_err)?;
    let channels = state.db.list_bot_channels().map_err(map_err)?;
    let mut views = Vec::with_capacity(channels.len());
    for ch in channels {
        views.push(build_channel_view(&state, ch).await);
    }
    Ok(views)
}

#[tauri::command]
pub async fn bot_wechat_qr_start(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    channel_id: Option<String>,
    base_url: Option<String>,
) -> CmdResult<QrCodeStartPayload> {
    let default_ch = ensure_default_wechat_channel(&state.db).map_err(map_err)?;
    let cid = channel_id.unwrap_or(default_ch.id);
    let channel = state
        .db
        .get_bot_channel(&cid)
        .map_err(map_err)?
        .ok_or_else(|| format!("未找到 Bot 渠道: {cid}"))?;
    let settings = parse_wechat_settings(&channel);
    let effective_base = base_url
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(settings.base_url);

    // 中止先前扫码登录的轮询任务。
    if let Some((_, prev)) = state.bot_gateway.qr_login_task.lock().await.take() {
        prev.abort();
    }

    let payload = state
        .bot_gateway
        .client
        .request_qr_code(&effective_base, &cid)
        .await
        .map_err(map_err)?;

    let login_session_id = payload.login_session_id.clone();
    let qrcode = payload.qrcode.clone();
    let app_poll = app.clone();
    let state_poll = state.inner().clone();
    let cid_poll = cid.clone();
    let base_poll = effective_base.clone();

    let handle = tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(2));
        for _ in 0..120 {
            ticker.tick().await;
            match state_poll
                .bot_gateway
                .client
                .poll_qr_status(&base_poll, &qrcode)
                .await
            {
                Ok(poll) => {
                    let phase = poll.phase;
                    if phase == QrLoginPhase::Confirmed {
                        if let Some(creds) = poll.credentials {
                            let cred_ref = CredentialStore::make_bot_ref(&cid_poll);
                            if let Err(err) = state_poll.credentials.set_secret(&cred_ref, &creds.bot_token) {
                                let _ = app_poll.emit(
                                    "bot:qr_status_changed",
                                    json!({
                                        "loginSessionId": login_session_id,
                                        "channelId": cid_poll,
                                        "phase": QrLoginPhase::Error,
                                        "message": format!("保存凭证到系统钥匙串失败: {err}"),
                                    }),
                                );
                                break;
                            }

                            if let Ok(Some(mut rec)) = state_poll.db.get_bot_channel(&cid_poll) {
                                let mut next_settings = parse_wechat_settings(&rec);
                                next_settings.base_url = if creds.base_url.trim().is_empty() {
                                    DEFAULT_WECHAT_ILINK_BASE_URL.to_string()
                                } else {
                                    creds.base_url.clone()
                                };
                                next_settings.get_updates_buf.clear();

                                rec.enabled = true;
                                rec.credential_ref = Some(cred_ref);
                                rec.account_id = if creds.ilink_bot_id.is_empty() {
                                    rec.account_id
                                } else {
                                    Some(creds.ilink_bot_id.clone())
                                };
                                if !creds.ilink_user_id.is_empty() {
                                    rec.owner_peer_id = Some(creds.ilink_user_id.clone());
                                    if !rec.allowed_peers.contains(&creds.ilink_user_id) {
                                        rec.allowed_peers.push(creds.ilink_user_id.clone());
                                    }
                                }
                                if rec.default_workspace_id.is_none() {
                                    rec.default_workspace_id = state_poll
                                        .db
                                        .list_workspaces()
                                        .ok()
                                        .and_then(|v| v.into_iter().next().map(|w| w.id));
                                }
                                rec.config = serde_json::to_value(&next_settings)
                                    .unwrap_or_else(|_| json!({}));
                                rec.updated_at = Utc::now().timestamp_millis();
                                let _ = state_poll.db.upsert_bot_channel(&rec);
                            }

                            let _ = app_poll.emit(
                                "bot:qr_status_changed",
                                json!({
                                    "loginSessionId": login_session_id,
                                    "channelId": cid_poll,
                                    "phase": QrLoginPhase::Confirmed,
                                    "message": "微信 Bot 绑定成功，正在建立长轮询连接...",
                                }),
                            );
                            if let Err(err) =
                                start_channel_loop(app_poll.clone(), state_poll.clone(), &cid_poll)
                                    .await
                            {
                                warn!(channel_id = %cid_poll, "failed to start WeChat poll loop after QR confirm: {err}");
                                state_poll
                                    .bot_gateway
                                    .set_runtime_state(
                                        &app_poll,
                                        &cid_poll,
                                        BotConnectionStatus::Error,
                                        Some(err),
                                        false,
                                    )
                                    .await;
                            }
                            break;
                        }
                    }

                    let _ = app_poll.emit(
                        "bot:qr_status_changed",
                        json!({
                            "loginSessionId": login_session_id,
                            "channelId": cid_poll,
                            "phase": phase,
                            "message": poll.message,
                        }),
                    );

                    if matches!(phase, QrLoginPhase::Expired | QrLoginPhase::Error) {
                        break;
                    }
                }
                Err(err) => {
                    let _ = app_poll.emit(
                        "bot:qr_status_changed",
                        json!({
                            "loginSessionId": login_session_id,
                            "channelId": cid_poll,
                            "phase": QrLoginPhase::Error,
                            "message": redact_secrets(&err.to_string()),
                        }),
                    );
                    break;
                }
            }
        }
    });

    *state.bot_gateway.qr_login_task.lock().await = Some((payload.login_session_id.clone(), handle));
    Ok(payload)
}

#[tauri::command]
pub async fn bot_wechat_qr_cancel(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> CmdResult<()> {
    if let Some((login_session_id, handle)) = state.bot_gateway.qr_login_task.lock().await.take() {
        handle.abort();
        let _ = app.emit(
            "bot:qr_status_changed",
            json!({
                "loginSessionId": login_session_id,
                "phase": QrLoginPhase::Cancelled,
                "message": "已取消扫码",
            }),
        );
    }
    Ok(())
}

#[tauri::command]
pub async fn bot_channel_update(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    input: BotChannelUpdateInput,
) -> CmdResult<BotChannelView> {
    let mut rec = state
        .db
        .get_bot_channel(&input.channel_id)
        .map_err(map_err)?
        .ok_or_else(|| format!("未找到 Bot 渠道: {}", input.channel_id))?;

    if let Some(name) = input.name.filter(|s| !s.trim().is_empty()) {
        rec.name = name.trim().to_string();
    }
    if let Some(enabled) = input.enabled {
        rec.enabled = enabled;
    }
    if let Some(ws_opt) = input.default_workspace_id {
        rec.default_workspace_id = ws_opt.filter(|s| !s.trim().is_empty());
    }
    if let Some(peers) = input.allowed_peers {
        rec.allowed_peers = peers
            .into_iter()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect();
    }
    if let Some(mut next_settings) = input.settings {
        let prev = parse_wechat_settings(&rec);
        if next_settings.get_updates_buf.is_empty() && next_settings.base_url == prev.base_url {
            next_settings.get_updates_buf = prev.get_updates_buf;
        }
        rec.config = serde_json::to_value(&next_settings).map_err(map_err)?;
    }
    rec.updated_at = Utc::now().timestamp_millis();
    state.db.upsert_bot_channel(&rec).map_err(map_err)?;

    let has_token = resolve_channel_token(&state, &rec).is_some();
    if rec.enabled && has_token {
        let _ = start_channel_loop(app.clone(), state.inner().clone(), &rec.id).await;
    } else if !rec.enabled {
        stop_channel_loop(&app, state.inner(), &rec.id).await;
    }

    Ok(build_channel_view(&state, rec).await)
}

#[tauri::command]
pub async fn bot_channel_connect(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    channel_id: String,
) -> CmdResult<BotChannelView> {
    let mut rec = state
        .db
        .get_bot_channel(&channel_id)
        .map_err(map_err)?
        .ok_or_else(|| format!("未找到 Bot 渠道: {channel_id}"))?;
    rec.enabled = true;
    rec.updated_at = Utc::now().timestamp_millis();
    state.db.upsert_bot_channel(&rec).map_err(map_err)?;

    start_channel_loop(app, state.inner().clone(), &channel_id).await?;
    Ok(build_channel_view(&state, rec).await)
}

#[tauri::command]
pub async fn bot_channel_disconnect(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    channel_id: String,
) -> CmdResult<BotChannelView> {
    let mut rec = state
        .db
        .get_bot_channel(&channel_id)
        .map_err(map_err)?
        .ok_or_else(|| format!("未找到 Bot 渠道: {channel_id}"))?;
    rec.enabled = false;
    rec.updated_at = Utc::now().timestamp_millis();
    state.db.upsert_bot_channel(&rec).map_err(map_err)?;

    stop_channel_loop(&app, state.inner(), &channel_id).await;
    Ok(build_channel_view(&state, rec).await)
}

#[tauri::command]
pub async fn bot_channel_unbind(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    channel_id: String,
) -> CmdResult<BotChannelView> {
    stop_channel_loop(&app, state.inner(), &channel_id).await;

    let mut rec = state
        .db
        .get_bot_channel(&channel_id)
        .map_err(map_err)?
        .ok_or_else(|| format!("未找到 Bot 渠道: {channel_id}"))?;
    if let Some(cref) = rec.credential_ref.take() {
        let _ = state.credentials.delete_secret(&cref);
    }
    rec.enabled = false;
    rec.account_id = None;
    rec.owner_peer_id = None;
    rec.allowed_peers.clear();
    let mut settings = parse_wechat_settings(&rec);
    settings.get_updates_buf.clear();
    rec.config = serde_json::to_value(&settings).unwrap_or_else(|_| json!({}));
    rec.updated_at = Utc::now().timestamp_millis();

    state.db.upsert_bot_channel(&rec).map_err(map_err)?;
    state
        .db
        .delete_bot_bindings_for_channel(&channel_id)
        .map_err(map_err)?;
    state
        .bot_gateway
        .set_runtime_state(&app, &channel_id, BotConnectionStatus::Unbound, None, false)
        .await;
    let _ = app.emit("bot:bindings_changed", json!({}));

    Ok(build_channel_view(&state, rec).await)
}

#[tauri::command]
pub fn bot_message_logs(
    state: State<'_, Arc<AppState>>,
    channel_id: String,
    limit: Option<usize>,
) -> CmdResult<Vec<BotMessageLogRecord>> {
    state
        .db
        .list_bot_message_logs(&channel_id, limit.unwrap_or(50))
        .map_err(map_err)
}

#[tauri::command]
pub fn bot_bindings_list(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<BotSessionBinding>> {
    state.db.list_all_bot_bindings().map_err(map_err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whitelist_checks_allowed_peers_and_owner_strictly() {
        let base = BotChannelRecord {
            id: "wechat-default".into(),
            channel_type: "wechat_ilink".into(),
            name: "微信".into(),
            enabled: true,
            credential_ref: None,
            account_id: None,
            owner_peer_id: Some("owner@im.wechat".into()),
            default_workspace_id: None,
            allowed_peers: vec![],
            config: json!({}),
            created_at: 0,
            updated_at: 0,
        };
        assert!(is_peer_allowed(&base, "owner@im.wechat"));
        assert!(!is_peer_allowed(&base, "stranger@im.wechat"));

        let mut explicit = base.clone();
        explicit.allowed_peers = vec!["friend@im.wechat".into()];
        assert!(is_peer_allowed(&explicit, "friend@im.wechat"));
        assert!(!is_peer_allowed(&explicit, "owner@im.wechat"));

        let mut empty = base;
        empty.owner_peer_id = None;
        assert!(!is_peer_allowed(&empty, "anyone@im.wechat"));
    }

    #[test]
    fn workspace_target_matches_index_exact_and_substring() {
        let list = vec![
            Workspace {
                id: "1".into(),
                name: "Orbit".into(),
                root_path: "/tmp/orbit".into(),
                created_at: 0,
                updated_at: 0,
                last_opened_at: 0,
            },
            Workspace {
                id: "2".into(),
                name: "Backend API".into(),
                root_path: "/tmp/api".into(),
                created_at: 0,
                updated_at: 0,
                last_opened_at: 0,
            },
        ];
        assert_eq!(resolve_workspace_target(&list, "2").unwrap().id, "2");
        assert_eq!(resolve_workspace_target(&list, "orbit").unwrap().id, "1");
        assert_eq!(resolve_workspace_target(&list, "api").unwrap().id, "2");
        assert!(resolve_workspace_target(&list, "99").is_none());
    }

    #[tokio::test]
    async fn resolve_bot_route_prefers_provider_default_model_over_stale_global_default() {
        use orbit_core::{Provider, ProviderSource};
        use orbit_provider_ccswitch::{CcSwitchProviderRecord, CcSwitchStatus};
        use orbit_runtime_codex::CodexAppServerAdapter;
        use orbit_static_server::StaticServerManager;
        use tokio::sync::broadcast;

        let db = OrbitDb::open_in_memory().unwrap();
        let mut app_settings = db.load_settings().unwrap();
        app_settings.default_provider_id = Some("ccswitch:p1".into());
        app_settings.default_model = Some("gpt-5.3-codex".into());
        db.save_settings(&app_settings).unwrap();

        let state = AppState {
            db,
            credentials: CredentialStore::new(),
            runtime_pool: orbit_core::RuntimePool::new(),
            codex_adapter: Arc::new(CodexAppServerAdapter::new()),
            ccswitch_status: Arc::new(RwLock::new(CcSwitchStatus {
                installed: true,
                config_dir: None,
                source_format: None,
                provider_count: 1,
                last_error: None,
            })),
            ccswitch_records: Arc::new(RwLock::new(vec![CcSwitchProviderRecord {
                provider: Provider {
                    id: "ccswitch:p1".into(),
                    name: "My Relay".into(),
                    source: ProviderSource::CcSwitch,
                    agent_type: AgentType::Codex,
                    base_url: "https://relay.example/v1".into(),
                    credential_ref: None,
                    has_credential: true,
                    default_model: Some("gpt-5.4".into()),
                    models: vec![],
                    icon: None,
                    icon_color: None,
                    config_version: "v1".into(),
                    enabled: true,
                    updated_at: 0,
                },
                api_key: Some("test-key".into()),
                is_current: true,
            }])),
            session_runtime_map: Arc::new(RwLock::new(HashMap::new())),
            native_to_orbit_session: Arc::new(RwLock::new(HashMap::new())),
            active_tasks_by_session: Arc::new(RwLock::new(HashMap::new())),
            pending_approvals_by_session: Arc::new(RwLock::new(HashMap::new())),
            orbit_events_tx: broadcast::channel(16).0,
            watcher_guard: std::sync::Mutex::new(None),
            static_server: StaticServerManager::new(orbit_static_server::StaticServerConfig {
                enabled: false,
                ..orbit_static_server::StaticServerConfig::default()
            }),
            bot_gateway: BotGateway::new(),
        };

        let ch = BotChannelRecord {
            id: "wechat-default".into(),
            channel_type: "wechat_ilink".into(),
            name: "微信".into(),
            enabled: true,
            credential_ref: None,
            account_id: None,
            owner_peer_id: None,
            default_workspace_id: None,
            allowed_peers: vec![],
            config: json!({"model": "legacy-channel-model"}),
            created_at: 0,
            updated_at: 0,
        };

        let route = resolve_bot_route(&state, &ch, false).await;
        assert_eq!(route.provider_id, "ccswitch:p1");
        assert_eq!(route.provider_name, "My Relay");
        assert_eq!(route.model.as_deref(), Some("gpt-5.4"));
    }

    #[tokio::test]
    async fn status_reports_running_and_pending_approval_other_sessions_across_workspaces() {
        use crate::state::ActiveTaskRef;
        use orbit_core::ApprovalRequestPayload;
        use orbit_provider_ccswitch::CcSwitchStatus;
        use orbit_runtime_codex::CodexAppServerAdapter;
        use orbit_static_server::StaticServerManager;
        use tokio::sync::broadcast;

        let db = OrbitDb::open_in_memory().unwrap();
        let ws1 = db.add_workspace("Orbit", "/tmp/orbit-s1").unwrap();
        let ws2 = db.add_workspace("Backend", "/tmp/backend-s2").unwrap();
        let s1 = db
            .create_session(&ws1.id, "微信主会话", AgentType::Codex, None, None, None)
            .unwrap();
        let s2 = db
            .create_session(&ws2.id, "重构数据库", AgentType::Codex, None, None, None)
            .unwrap();
        let s3 = db
            .create_session(&ws2.id, "跑集成测试", AgentType::Codex, None, None, None)
            .unwrap();

        let state = AppState {
            db,
            credentials: CredentialStore::new(),
            runtime_pool: orbit_core::RuntimePool::new(),
            codex_adapter: Arc::new(CodexAppServerAdapter::new()),
            ccswitch_status: Arc::new(RwLock::new(CcSwitchStatus {
                installed: false,
                config_dir: None,
                source_format: None,
                provider_count: 0,
                last_error: None,
            })),
            ccswitch_records: Arc::new(RwLock::new(vec![])),
            session_runtime_map: Arc::new(RwLock::new(HashMap::new())),
            native_to_orbit_session: Arc::new(RwLock::new(HashMap::new())),
            active_tasks_by_session: Arc::new(RwLock::new(HashMap::from([(
                s2.id.clone(),
                ActiveTaskRef {
                    task_id: "t2".into(),
                    runtime_id: "rt".into(),
                    native_turn_id: "nt2".into(),
                },
            )]))),
            pending_approvals_by_session: Arc::new(RwLock::new(HashMap::from([(
                s3.id.clone(),
                vec![ApprovalRequestPayload {
                    approval_id: "ap-1".into(),
                    runtime_id: "rt".into(),
                    session_id: s3.id.clone(),
                    task_id: "t3".into(),
                    kind: "command".into(),
                    summary: "pnpm test:e2e".into(),
                    detail: json!({}),
                }],
            )]))),
            orbit_events_tx: broadcast::channel(16).0,
            watcher_guard: std::sync::Mutex::new(None),
            static_server: StaticServerManager::new(orbit_static_server::StaticServerConfig {
                enabled: false,
                ..orbit_static_server::StaticServerConfig::default()
            }),
            bot_gateway: BotGateway::new(),
        };

        let ch = BotChannelRecord {
            id: "wechat-default".into(),
            channel_type: "wechat_ilink".into(),
            name: "微信".into(),
            enabled: true,
            credential_ref: None,
            account_id: None,
            owner_peer_id: None,
            default_workspace_id: Some(ws1.id.clone()),
            allowed_peers: vec![],
            config: json!({}),
            created_at: 0,
            updated_at: 0,
        };
        let binding = BotSessionBinding {
            id: "b1".into(),
            channel_id: "wechat-default".into(),
            peer_id: "owner@im.wechat".into(),
            workspace_id: ws1.id.clone(),
            session_id: s1.id.clone(),
            context_token: None,
            context_updated_at: None,
            last_reply_cache: None,
            updated_at: 0,
        };

        let status = build_status_message(&state, &ch, Some(&binding), false).await;
        assert!(status.contains("其他活跃/异常会话"));
        assert!(status.contains("[Backend] 重构数据库（运行中）"));
        assert!(status.contains("[Backend] 跑集成测试（待审批）"));
        assert!(status.contains("pnpm test:e2e"));
    }
}
