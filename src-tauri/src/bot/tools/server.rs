use super::*;
use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use std::{collections::VecDeque, future::Future, pin::Pin, sync::Weak};
use tokio::net::TcpListener;
use uuid::Uuid;

type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;
type Executor = Arc<dyn Fn(Scope, String, Value) -> BoxFuture<CmdResult<Value>> + Send + Sync>;

#[derive(Clone)]
struct BotTarget {
    channel_id: String,
    peer_id: String,
}

#[derive(Clone)]
struct Scope {
    session_id: String,
    provider_id: String,
    model: Option<String>,
    bot: Option<BotTarget>,
    bot_coordinator: bool,
    task_session: bool,
    report_only: bool,
    attachments: Vec<orbit_core::TurnAttachment>,
}

#[derive(Clone)]
struct QueuedMessage {
    source: Scope,
    input: SendTurnInput,
}

pub(crate) struct SessionToolServer {
    address: String,
    scopes: Arc<RwLock<HashMap<String, Scope>>>,
    task: tokio::task::AbortHandle,
    deletions: RwLock<HashMap<String, String>>,
    messages: RwLock<HashMap<String, VecDeque<QueuedMessage>>>,
}

impl SessionToolServer {
    pub(crate) fn shutdown(&self) {
        self.task.abort();
    }
    pub(crate) async fn deletion_pending(&self, session_id: &str) -> bool {
        self.deletions.read().await.contains_key(session_id)
    }
}
impl Drop for SessionToolServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Clone)]
struct HttpState {
    scopes: Arc<RwLock<HashMap<String, Scope>>>,
    execute: Executor,
}

async fn start_transport(
    scopes: Arc<RwLock<HashMap<String, Scope>>>,
    execute: Executor,
) -> CmdResult<SessionToolServer> {
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(map_err)?;
    let address = format!("http://{}/mcp", listener.local_addr().map_err(map_err)?);
    let router = Router::new()
        .route("/mcp/{token}", post(handle_http))
        .layer(DefaultBodyLimit::max(1024 * 1024))
        .with_state(HttpState {
            scopes: scopes.clone(),
            execute,
        });
    let task = tokio::spawn(async move {
        if let Err(error) = axum::serve(listener, router).await {
            warn!(%error, "session tool service stopped");
        }
    });
    Ok(SessionToolServer {
        address,
        scopes,
        task: task.abort_handle(),
        deletions: RwLock::new(HashMap::new()),
        messages: RwLock::new(HashMap::new()),
    })
}

async fn handle_http(
    State(state): State<HttpState>,
    Path(token): Path<String>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    // The capability URL is process-local and unguessable. Reject browser-origin
    // traffic as well; MCP clients connect directly without an Origin header.
    if headers.contains_key("origin") {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(scope) = state.scopes.read().await.get(&token).cloned() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(id) = request.get("id").cloned() else {
        return StatusCode::ACCEPTED.into_response();
    };
    let method = request["method"].as_str().unwrap_or_default();
    let result = match method {
        "initialize" => Ok(
            json!({"protocolVersion": request["params"]["protocolVersion"].as_str().unwrap_or("2025-03-26"),
            "capabilities": {"tools": {}}, "serverInfo": {"name": "orbit_sessions", "version": env!("CARGO_PKG_VERSION")}}),
        ),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({"tools": mcp_tools(&scope)})),
        "tools/call" => {
            let name = request["params"]["name"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            let arguments = request["params"]
                .get("arguments")
                .cloned()
                .unwrap_or(json!({}));
            let result = match validate_arguments(&name, arguments.clone()) {
                Ok(_) => (state.execute)(scope, name.clone(), arguments).await,
                Err(error) => Err(error),
            };
            info!(
                tool = name,
                success = result.is_ok(),
                "session model called Orbit tool"
            );
            let (is_error, text) = match result {
                Ok(value) => (false, value.to_string()),
                Err(error) => (true, map_err(error)),
            };
            Ok(json!({"content": [{"type": "text", "text": text}], "isError": is_error}))
        }
        _ => Err(json!({"code": -32601, "message": "Method not found"})),
    };
    Json(match result {
        Ok(value) => json!({"jsonrpc": "2.0", "id": id, "result": value}),
        Err(error) => json!({"jsonrpc": "2.0", "id": id, "error": error}),
    })
    .into_response()
}

fn read_only_tool(name: &str) -> bool {
    matches!(
        name,
        "orbit_list_sessions" | "orbit_get_session" | "orbit_list_models" | "orbit_list_workspaces"
    )
}

fn mcp_tools(scope: &Scope) -> Value {
    let mut tools = tool_specs();
    if scope.report_only {
        tools
            .as_array_mut()
            .unwrap()
            .retain(|tool| read_only_tool(tool["name"].as_str().unwrap_or_default()));
    }
    tools.as_array_mut().unwrap().retain(|tool| {
        tool["name"] != "orbit_delegate_task" || (scope.bot_coordinator && !scope.task_session)
    });
    for tool in tools.as_array_mut().unwrap() {
        tool.as_object_mut().unwrap().remove("type");
        let name = tool["name"].as_str().unwrap();
        let read_only = matches!(
            name,
            "orbit_list_sessions"
                | "orbit_get_session"
                | "orbit_list_models"
                | "orbit_list_workspaces"
        );
        tool["annotations"] = json!({"readOnlyHint": read_only, "destructiveHint": name == "orbit_delete_session", "openWorldHint": false});
    }
    tools
}

// Boxing this boundary also breaks the async type cycle between tool dispatch,
// send_turn and lazy service creation. No extra model or inference occurs here.
pub(crate) fn configure(
    app: &AppHandle,
    state: &Arc<AppState>,
    session_id: &str,
    from_bot: bool,
    provider_id: &str,
    model: Option<&str>,
    attachments: &[orbit_core::TurnAttachment],
    report_only: bool,
) -> BoxFuture<CmdResult<Value>> {
    let app = app.clone();
    let state = state.clone();
    let session_id = session_id.to_string();
    let provider_id = provider_id.to_string();
    let model = model.map(str::to_string);
    let attachments = attachments.to_vec();
    Box::pin(async move {
        let server = state
            .bot_gateway
            .tool_server
            .get_or_try_init(|| async {
                let scopes = Arc::new(RwLock::new(HashMap::new()));
                let weak: Weak<AppState> = Arc::downgrade(&state);
                let app = app.clone();
                let execute: Executor = Arc::new(move |scope, name, arguments| {
                    let weak = weak.clone();
                    let app = app.clone();
                    Box::pin(async move {
                        let state = weak.upgrade().ok_or("Orbit 已关闭")?;
                        execute_tool(&app, &state, &scope, &name, arguments).await
                    })
                });
                start_transport(scopes, execute).await
            })
            .await?;
        let bot = if from_bot {
            let active = state.bot_gateway.active_bot_tasks.read().await;
            let task = active.get(&session_id).ok_or("未找到 Bot 消息来源")?;
            Some(BotTarget {
                channel_id: task.channel_id.clone(),
                peer_id: task.peer_id.clone(),
            })
        } else {
            None
        };
        let task_session = state.db.is_bot_task_session(&session_id).map_err(map_err)?;
        let bot_coordinator = from_bot
            || !state
                .db
                .list_bot_bindings_for_session(&session_id)
                .map_err(map_err)?
                .is_empty();
        let mut scopes = server.scopes.write().await;
        let old = scopes
            .iter()
            .find(|(_, scope)| scope.session_id == session_id)
            .map(|(token, scope)| {
                (
                    token.clone(),
                    (scope.bot_coordinator, scope.task_session, scope.report_only),
                )
            });
        let token = match old {
            Some((token, role)) if role == (bot_coordinator, task_session, report_only) => token,
            Some((token, _)) => {
                scopes.remove(&token);
                Uuid::new_v4().to_string()
            }
            None => Uuid::new_v4().to_string(),
        };
        scopes.insert(
            token.clone(),
            Scope {
                bot_coordinator,
                task_session,
                report_only,
                attachments,
                session_id,
                provider_id,
                model,
                bot,
            },
        );
        Ok(
            json!({"mcp_servers.orbit_sessions": {"url": format!("{}/{token}", server.address), "enabled": true}}),
        )
    })
}

async fn execute_tool(
    app: &AppHandle,
    state: &Arc<AppState>,
    scope: &Scope,
    name: &str,
    arguments: Value,
) -> CmdResult<Value> {
    let args = validate_arguments(name, arguments)?;
    if scope.report_only && !read_only_tool(name) {
        return Err("任务结果汇总仅允许查询，不能重新派发或修改会话".into());
    }
    let origin = state
        .db
        .get_session(&scope.session_id)
        .map_err(map_err)?
        .ok_or("来源会话已不存在")?;
    match name {
        "orbit_list_workspaces" => {
            return state
                .db
                .list_workspaces()
                .map(|w| json!(w))
                .map_err(map_err)
        }
        "orbit_list_sessions" => {
            return Ok(list_sessions(
                state,
                Some(&origin.workspace_id),
                Some(&origin.id),
                args.workspace_id.as_deref(),
            )
            .await)
        }
        "orbit_list_models" => {
            let provider = state
                .resolve_runtime_provider(&scope.provider_id)
                .await
                .map_err(map_err)?;
            let models = if scope.provider_id == "default" {
                load_default_env_codex_models()
            } else {
                provider.models
            };
            return Ok(
                json!({"provider": scope.provider_id, "configuredModel": origin.model, "currentTurnModel": scope.model, "models": models}),
            );
        }
        "orbit_delegate_task" => {
            if !scope.bot_coordinator
                || scope.task_session
                || state.db.is_bot_task_session(&origin.id).map_err(map_err)?
            {
                return Err("仅 Bot 主会话可派发任务，任务会话应直接执行".into());
            }
            let workspace_id = args.workspace_id.as_deref().unwrap_or(&origin.workspace_id);
            state
                .db
                .get_workspace(workspace_id)
                .map_err(map_err)?
                .ok_or("未找到项目")?;
            let session = create_task_session(
                &state.db,
                &origin.id,
                workspace_id,
                required(&args.title, "title")?,
                &scope.provider_id,
                scope.model.as_deref(),
            )?;
            let _ = app.emit("session:created", &session);
            let prompt = format!("这是主会话派发的任务，请在本会话直接完成，不要再次派发。\n来源主会话 ID：{}\n项目 ID：{}\n\n{}", origin.id, workspace_id, required(&args.prompt, "prompt")?);
            let input = SendTurnInput {
                session_id: session.id.clone(),
                prompt,
                provider_id: Some(scope.provider_id.clone()),
                model: scope.model.clone(),
                reasoning_effort: origin.reasoning_effort.clone(),
                approval_policy: None,
                attachments: scope.attachments.clone(),
                task_report_id: None,
            };
            // Deliberately do not select_session: the main conversation keeps
            // its Bot binding while the independent task runs in the child.
            let dispatch = send_or_queue(
                app,
                state,
                QueuedMessage {
                    source: scope.clone(),
                    input,
                },
            )
            .await;
            return match dispatch {
                Ok(dispatch) => Ok(json!({"session": session, "dispatch": dispatch, "mainSessionId": origin.id, "selectionChanged": false})),
                Err(error) => Err(format!("已创建任务会话「{}」（{}），但启动失败：{}。可修复后向该会话重试，无需重复新建。", session.title, session.id, map_err(error))),
            };
        }
        "orbit_create_session" => {
            let workspace_id = args.workspace_id.as_deref().unwrap_or(&origin.workspace_id);
            state
                .db
                .get_workspace(workspace_id)
                .map_err(map_err)?
                .ok_or("未找到项目")?;
            let session = state
                .db
                .create_session(
                    workspace_id,
                    args.title.as_deref().unwrap_or("新会话"),
                    AgentType::Codex,
                    Some(scope.provider_id.clone()),
                    scope.model.clone(),
                    None,
                )
                .map_err(map_err)?;
            let _ = app.emit("session:created", &session);
            select_session(app, state, scope, &session)?;
            return Ok(json!({"selected": session}));
        }
        _ => {}
    }
    let target_id = args.session_id.as_deref().unwrap_or(&origin.id);
    let session = state
        .db
        .get_session(target_id)
        .map_err(map_err)?
        .filter(|s| !s.is_archived)
        .ok_or("未找到会话，请使用列表中的稳定 ID")?;
    match name {
        "orbit_get_session" => {
            let snapshots = collect_all_session_snapshots(state).await;
            let snap = snapshots
                .iter()
                .find(|s| s.session.id == session.id)
                .ok_or("会话已不存在")?;
            Ok(json!({"session": session, "details": build_peek_message(state, snap)}))
        }
        "orbit_select_session" => {
            select_session(app, state, scope, &session)?;
            Ok(json!({"selected": session}))
        }
        "orbit_delete_session" if session.id == origin.id => {
            let task = state
                .active_tasks_by_session
                .read()
                .await
                .get(&origin.id)
                .cloned()
                .ok_or("当前任务已结束，请重试删除")?;
            let server = state
                .bot_gateway
                .tool_server
                .get()
                .ok_or("工具服务已停止")?;
            server
                .deletions
                .write()
                .await
                .insert(origin.id.clone(), task.task_id);
            Ok(
                json!({"scheduled": true, "sessionId": origin.id, "deleteAfter": "current_turn_completed"}),
            )
        }
        "orbit_delete_session" | "orbit_rename_session" | "orbit_set_model" => {
            if name == "orbit_delete_session"
                && (state
                    .active_tasks_by_session
                    .read()
                    .await
                    .contains_key(&session.id)
                    || state
                        .pending_approvals_by_session
                        .read()
                        .await
                        .get(&session.id)
                        .is_some_and(|p| !p.is_empty()))
            {
                return Err("请先停止目标会话，等待结束后再删除".into());
            }
            let result = apply_session_change(&state.db, &session, name, &args)?;
            if name == "orbit_delete_session" {
                clear_deleted_session(app, state, &session).await;
            } else {
                let _ = app.emit(
                    "session:changed",
                    json!({"workspaceId": session.workspace_id}),
                );
            }
            Ok(result)
        }
        "orbit_send_message" => {
            let input = SendTurnInput {
                session_id: session.id.clone(),
                prompt: required(&args.prompt, "prompt")?.to_string(),
                provider_id: Some(if session.id == origin.id {
                    scope.provider_id.clone()
                } else {
                    session
                        .provider_id
                        .clone()
                        .unwrap_or_else(|| "default".into())
                }),
                model: session.model.clone(),
                reasoning_effort: session.reasoning_effort.clone(),
                approval_policy: None,
                attachments: scope.attachments.clone(),
                task_report_id: None,
            };
            send_or_queue(
                app,
                state,
                QueuedMessage {
                    source: scope.clone(),
                    input,
                },
            )
            .await
        }
        "orbit_stop_session" => {
            state
                .bot_gateway
                .queued_prompts
                .write()
                .await
                .remove(&session.id);
            if let Some(server) = state.bot_gateway.tool_server.get() {
                server.messages.write().await.remove(&session.id);
            }
            agent_service::interrupt_turn(state, &session.id)
                .await
                .map(|result| json!(result))
        }
        "orbit_approve" | "orbit_deny" => {
            let request = state
                .pending_approvals_by_session
                .read()
                .await
                .get(&session.id)
                .and_then(|p| p.first())
                .cloned()
                .ok_or("该会话没有待审批请求")?;
            let decision = if name == "orbit_approve" {
                ApprovalDecisionKind::Accept
            } else {
                ApprovalDecisionKind::Decline
            };
            agent_service::respond_approval(
                app,
                state,
                &request.runtime_id,
                &request.approval_id,
                decision,
            )
            .await?;
            Ok(json!({"sessionId": session.id, "decision": decision}))
        }
        _ => Err("未知的 Orbit 工具".into()),
    }
}

fn create_task_session(
    db: &OrbitDb,
    parent_id: &str,
    workspace_id: &str,
    title: &str,
    provider_id: &str,
    model: Option<&str>,
) -> CmdResult<Session> {
    let session = db
        .create_session(
            workspace_id,
            title,
            AgentType::Codex,
            Some(provider_id.to_string()),
            model.map(str::to_string),
            None,
        )
        .map_err(map_err)?;
    if let Err(error) = db.mark_bot_task_session(&session.id, parent_id) {
        let _ = db.delete_session(&session.id);
        return Err(map_err(error));
    }
    Ok(session)
}

fn select_session(
    app: &AppHandle,
    state: &AppState,
    scope: &Scope,
    session: &Session,
) -> CmdResult<()> {
    if let Some(bot) = &scope.bot {
        let context = state
            .db
            .get_bot_binding(&bot.channel_id, &bot.peer_id)
            .map_err(map_err)?
            .and_then(|binding| binding.context_token);
        state
            .db
            .upsert_bot_binding(
                &bot.channel_id,
                &bot.peer_id,
                &session.workspace_id,
                &session.id,
                context.as_deref(),
            )
            .map_err(map_err)?;
        let _ = app.emit("bot:bindings_changed", json!({}));
    } else {
        let _ = app.emit("session:selected", session);
    }
    Ok(())
}

pub(crate) async fn submit_task_report(
    app: &AppHandle,
    state: &Arc<AppState>,
    input: SendTurnInput,
) -> CmdResult<Value> {
    let parent = state
        .db
        .get_session(&input.session_id)
        .map_err(map_err)?
        .ok_or("主会话已删除")?;
    let cached = if let Some(server) = state.bot_gateway.tool_server.get() {
        server
            .scopes
            .read()
            .await
            .values()
            .find(|scope| scope.session_id == parent.id)
            .cloned()
    } else {
        None
    };
    let bot = match cached {
        Some(scope) => scope.bot,
        None => state
            .db
            .list_bot_bindings_for_session(&parent.id)
            .map_err(map_err)?
            .into_iter()
            .find_map(|binding| {
                let channel = state
                    .db
                    .get_bot_channel(&binding.channel_id)
                    .ok()
                    .flatten()?;
                if channel.enabled
                    && parse_wechat_settings(&channel).sync_desktop_turns
                    && resolve_channel_token(state, &channel).is_some()
                {
                    Some(BotTarget {
                        channel_id: binding.channel_id,
                        peer_id: binding.peer_id,
                    })
                } else {
                    None
                }
            }),
    };
    let source = Scope {
        session_id: parent.id,
        provider_id: input
            .provider_id
            .clone()
            .unwrap_or_else(|| "default".into()),
        model: input.model.clone(),
        bot,
        bot_coordinator: true,
        task_session: false,
        report_only: true,
        attachments: vec![],
    };
    send_or_queue(app, state, QueuedMessage { source, input }).await
}

async fn send_or_queue(
    app: &AppHandle,
    state: &Arc<AppState>,
    message: QueuedMessage,
) -> CmdResult<Value> {
    let id = message.input.session_id.clone();
    if state.active_tasks_by_session.read().await.contains_key(&id) {
        state
            .bot_gateway
            .tool_server
            .get()
            .ok_or("工具服务已停止")?
            .messages
            .write()
            .await
            .entry(id.clone())
            .or_default()
            .push_back(message);
        return Ok(json!({"sessionId": id, "queued": true}));
    }
    if let Some(bot) = &message.source.bot {
        let session = state
            .db
            .get_session(&id)
            .map_err(map_err)?
            .ok_or("目标会话不存在")?;
        let workspace = state
            .db
            .get_workspace(&session.workspace_id)
            .map_err(map_err)?
            .ok_or("项目不存在")?;
        state
            .bot_gateway
            .active_bot_tasks
            .write()
            .await
            .entry(id.clone())
            .or_insert(ActiveBotTask {
                channel_id: bot.channel_id.clone(),
                peer_id: bot.peer_id.clone(),
                task_id: String::new(),
                workspace_id: workspace.id,
                workspace_name: workspace.name,
                before_static_slugs: HashSet::new(),
            });
    }
    match agent_service::send_turn(
        app,
        state,
        message.input.clone(),
        message.source.bot.is_some(),
    )
    .await
    {
        Ok(result) => {
            if message.source.bot.is_none() {
                let _ = app.emit("agent:item_upsert", &result.user_message);
            }
            if let Some(task) = state
                .bot_gateway
                .active_bot_tasks
                .write()
                .await
                .get_mut(&id)
            {
                if task.task_id.is_empty() {
                    task.task_id = result.task_id.clone();
                }
            }
            if let Ok(Some(session)) = state.db.get_session(&id) {
                let _ = app.emit(
                    "session:changed",
                    json!({"workspaceId": session.workspace_id}),
                );
            }
            Ok(json!({"sessionId": id, "taskId": result.task_id, "sent": true}))
        }
        Err(error) => {
            if state.active_tasks_by_session.read().await.contains_key(&id) {
                state
                    .bot_gateway
                    .tool_server
                    .get()
                    .ok_or("工具服务已停止")?
                    .messages
                    .write()
                    .await
                    .entry(id.clone())
                    .or_default()
                    .push_back(message);
                Ok(json!({"sessionId": id, "queued": true}))
            } else {
                state.bot_gateway.active_bot_tasks.write().await.remove(&id);
                Err(error)
            }
        }
    }
}

pub(crate) async fn drain_messages(
    app: &AppHandle,
    state: &Arc<AppState>,
    session_id: &str,
    status: TaskStatus,
) {
    let Some(server) = state.bot_gateway.tool_server.get() else {
        return;
    };
    if status != TaskStatus::Completed {
        if let Some(messages) = server.messages.write().await.get_mut(session_id) {
            messages.retain(|message| message.input.task_report_id.is_some());
        }
    }
    if state
        .active_tasks_by_session
        .read()
        .await
        .contains_key(session_id)
        || state
            .bot_gateway
            .queued_prompts
            .read()
            .await
            .get(session_id)
            .is_some_and(|q| !q.is_empty())
    {
        return;
    }
    let next = server
        .messages
        .write()
        .await
        .get_mut(session_id)
        .and_then(VecDeque::pop_front);
    if let Some(message) = next {
        let app = app.clone();
        let state = state.clone();
        tauri::async_runtime::spawn(async move {
            let origin = message.source.session_id.clone();
            let report_id = message.input.task_report_id.clone();
            if let Err(error) = send_or_queue(&app, &state, message).await {
                if let Some(report_id) = report_id {
                    crate::bot::reports::retry_later(&state, &report_id).await;
                }
                if let Ok(saved) = state.db.append_message(
                    &origin,
                    None,
                    None,
                    "assistant",
                    "text",
                    json!({"text": format!("排队消息启动失败：{}", map_err(error))}),
                ) {
                    let _ = app.emit("agent:item_upsert", saved);
                }
            }
        });
    }
}

async fn clear_deleted_session(app: &AppHandle, state: &Arc<AppState>, session: &Session) {
    state
        .bot_gateway
        .queued_prompts
        .write()
        .await
        .remove(&session.id);
    if let Some(server) = state.bot_gateway.tool_server.get() {
        server.messages.write().await.remove(&session.id);
        server
            .scopes
            .write()
            .await
            .retain(|_, scope| scope.session_id != session.id);
    }
    state.session_runtime_map.write().await.remove(&session.id);
    state
        .native_to_orbit_session
        .write()
        .await
        .retain(|_, id| id != &session.id);
    let _ = app.emit(
        "session:changed",
        json!({"workspaceId": session.workspace_id, "deletedSessionId": session.id}),
    );
    let _ = app.emit("bot:bindings_changed", json!({}));
}

pub(crate) async fn finish_deletion(
    app: &AppHandle,
    state: &Arc<AppState>,
    session_id: &str,
    task_id: &str,
    status: TaskStatus,
) {
    let Some(server) = state.bot_gateway.tool_server.get() else {
        return;
    };
    if !server
        .deletions
        .read()
        .await
        .get(session_id)
        .is_some_and(|id| id == task_id)
    {
        return;
    }
    let send_lock = state.bot_gateway.send_lock(session_id).await;
    let send_guard = send_lock.lock().await;
    if !take_deletion(
        &mut *server.deletions.write().await,
        session_id,
        task_id,
        status,
    ) {
        return;
    }
    let Ok(Some(session)) = state.db.get_session(session_id) else {
        return;
    };
    let active = state
        .bot_gateway
        .active_bot_tasks
        .read()
        .await
        .get(session_id)
        .cloned();
    let context_token = active
        .as_ref()
        .and_then(|task| {
            state
                .db
                .get_bot_binding(&task.channel_id, &task.peer_id)
                .ok()
                .flatten()
        })
        .and_then(|binding| binding.context_token);
    if let Err(error) = state.db.delete_session(session_id) {
        warn!(%error, "deferred session deletion failed");
        return;
    }
    state
        .bot_gateway
        .active_bot_tasks
        .write()
        .await
        .remove(session_id);
    clear_deleted_session(app, state, &session).await;
    drop(send_guard);
    if let Some(active) = active {
        let app = app.clone();
        let state = state.clone();
        let reply = format!("✅ 已删除会话：{}", session.title);
        // Network delivery must not stall the shared native event bridge.
        tauri::async_runtime::spawn(async move {
            let _ = send_text_with_ctx(
                &app,
                &state,
                &active.channel_id,
                &active.peer_id,
                context_token.as_deref(),
                None,
                None,
                &reply,
            )
            .await;
        });
    }
}

fn take_deletion(
    deletions: &mut HashMap<String, String>,
    session_id: &str,
    task_id: &str,
    status: TaskStatus,
) -> bool {
    if status == TaskStatus::Running || !deletions.get(session_id).is_some_and(|id| id == task_id) {
        return false;
    }
    deletions.remove(session_id);
    status == TaskStatus::Completed
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn delegation_creates_an_independent_worker_without_switching_the_main_binding() {
        let db = OrbitDb::open_in_memory().unwrap();
        let ws = db.add_workspace("delegation", "/tmp/delegation").unwrap();
        let parent = db
            .create_session(&ws.id, "main", AgentType::Codex, None, None, None)
            .unwrap();
        ensure_default_wechat_channel(&db).unwrap();
        db.upsert_bot_binding(DEFAULT_WECHAT_CHANNEL_ID, "peer", &ws.id, &parent.id, None)
            .unwrap();
        let worker = create_task_session(
            &db,
            &parent.id,
            &ws.id,
            "implement feature",
            "default",
            Some("model-a"),
        )
        .unwrap();
        assert_ne!(worker.id, parent.id);
        assert_eq!(worker.model.as_deref(), Some("model-a"));
        assert!(db.is_bot_task_session(&worker.id).unwrap());
        assert_eq!(
            db.get_bot_binding(DEFAULT_WECHAT_CHANNEL_ID, "peer")
                .unwrap()
                .unwrap()
                .session_id,
            parent.id
        );
        assert!(
            create_task_session(&db, &worker.id, &ws.id, "recursive", "default", None).is_err()
        );
        assert_eq!(
            db.list_sessions(&ws.id, false).unwrap().len(),
            2,
            "failed nested delegation must not leave an orphan session"
        );
    }

    #[test]
    fn only_bot_coordinators_receive_the_delegation_capability() {
        let mut scope = Scope {
            session_id: "main".into(),
            provider_id: "default".into(),
            model: None,
            bot: None,
            bot_coordinator: true,
            task_session: false,
            report_only: false,
            attachments: vec![],
        };
        let has_delegate = |scope: &Scope| {
            mcp_tools(scope)
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["name"] == "orbit_delegate_task")
        };
        assert!(has_delegate(&scope));
        scope.task_session = true;
        assert!(!has_delegate(&scope));
        scope.task_session = false;
        scope.bot_coordinator = false;
        assert!(!has_delegate(&scope));
        assert!(validate_arguments("orbit_delegate_task", json!({"title":"task"})).is_err());
        assert!(validate_arguments(
            "orbit_delegate_task",
            json!({"title":"task", "prompt":"goal, context, acceptance"})
        )
        .is_ok());
    }

    #[test]
    fn automatic_summary_scope_exposes_only_read_only_tools_and_cannot_be_forged_via_ipc() {
        let scope = Scope {
            session_id: "main".into(),
            provider_id: "default".into(),
            model: None,
            bot: None,
            bot_coordinator: true,
            task_session: false,
            report_only: true,
            attachments: vec![],
        };
        let tools = mcp_tools(&scope);
        assert_eq!(tools.as_array().unwrap().len(), 4);
        assert!(tools
            .as_array()
            .unwrap()
            .iter()
            .all(|tool| read_only_tool(tool["name"].as_str().unwrap())));
        let input: SendTurnInput = serde_json::from_value(
            json!({"sessionId":"main", "prompt":"ordinary message", "taskReportId":"forged"}),
        )
        .unwrap();
        assert!(input.task_report_id.is_none());
    }

    #[tokio::test]
    async fn native_mcp_tools_use_internal_storage_and_reject_generic_sql_and_unscoped_requests() {
        let db = OrbitDb::open_in_memory().unwrap();
        let workspace = db.add_workspace("native", "/tmp/native-mcp").unwrap();
        let source = db
            .create_session(&workspace.id, "source", AgentType::Codex, None, None, None)
            .unwrap();
        let target = db
            .create_session(&workspace.id, "target", AgentType::Codex, None, None, None)
            .unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let db_for_handler = db.clone();
        let call_counter = calls.clone();
        let execute: Executor = Arc::new(move |scope, name, args| {
            let db = db_for_handler.clone();
            let calls = call_counter.clone();
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                let args = validate_arguments(&name, args)?;
                let source = db
                    .get_session(&scope.session_id)
                    .map_err(map_err)?
                    .ok_or("source missing")?;
                if name == "orbit_list_sessions" {
                    return Ok(json!(db
                        .list_sessions(&source.workspace_id, false)
                        .map_err(map_err)?));
                }
                let target = db
                    .get_session(args.session_id.as_deref().unwrap_or(&source.id))
                    .map_err(map_err)?
                    .ok_or("target missing")?;
                apply_session_change(&db, &target, &name, &args)
            })
        });
        let scopes = Arc::new(RwLock::new(HashMap::from([(
            "test-scope".into(),
            Scope {
                session_id: source.id.clone(),
                provider_id: "default".into(),
                model: None,
                bot: None,
                bot_coordinator: false,
                task_session: false,
                report_only: false,
                attachments: vec![],
            },
        )])));
        let server = start_transport(scopes, execute).await.unwrap();
        let url = format!("{}/test-scope", server.address);
        let client = reqwest::Client::new();
        let initialize: Value = client.post(&url).json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}})).send().await.unwrap().json().await.unwrap();
        assert_eq!(initialize["result"]["serverInfo"]["name"], "orbit_sessions");
        let list: Value = client
            .post(&url)
            .json(&json!({"id":2,"method":"tools/list"}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 13);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            0,
            "registration cannot execute tools or run a model"
        );
        let call = |name: &str, args: Value| {
            client.post(&url).json(&json!({"jsonrpc":"2.0","id":"call","method":"tools/call","params":{"name":name,"arguments":args}}))
        };
        let result: Value = call("orbit_list_sessions", json!({}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let sessions: Value =
            serde_json::from_str(result["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(sessions.as_array().unwrap().len(), 2);
        let result: Value = call(
            "orbit_rename_session",
            json!({"sessionId":target.id,"title":"renamed"}),
        )
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert_eq!(result["result"]["isError"], false);
        let _: Value = call(
            "orbit_set_model",
            json!({"sessionId":target.id,"model":"selected"}),
        )
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert_eq!(
            db.get_session(&target.id)
                .unwrap()
                .unwrap()
                .model
                .as_deref(),
            Some("selected")
        );
        assert!(db.get_session(&source.id).unwrap().unwrap().model.is_none());
        let _: Value = call("orbit_delete_session", json!({"sessionId":target.id}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(db.get_session(&target.id).unwrap().is_none());
        assert!(db.get_session(&source.id).unwrap().is_some());
        for (name, args) in [
            ("sqlite_query", json!({"sql":"DELETE FROM sessions"})),
            ("orbit_delete_session", json!({"path":"/tmp/db"})),
        ] {
            let result: Value = call(name, args).send().await.unwrap().json().await.unwrap();
            assert_eq!(result["result"]["isError"], true);
        }
        assert_eq!(
            calls.load(Ordering::SeqCst),
            4,
            "invalid requests must not reach storage"
        );
        assert_eq!(
            client
                .post(format!("{}/wrong", server.address))
                .json(&json!({"id":1,"method":"tools/list"}))
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        assert_eq!(
            client
                .post(&url)
                .header("origin", "https://example.com")
                .json(&json!({"id":1,"method":"tools/list"}))
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        server.shutdown();
    }

    #[test]
    fn self_deletion_waits_for_the_exact_successful_turn_and_cancels_on_failure() {
        let mut pending = HashMap::from([("session".into(), "turn-a".into())]);
        assert!(!take_deletion(
            &mut pending,
            "session",
            "turn-b",
            TaskStatus::Completed
        ));
        assert!(!take_deletion(
            &mut pending,
            "session",
            "turn-a",
            TaskStatus::Running
        ));
        assert!(pending.contains_key("session"));
        assert!(!take_deletion(
            &mut pending,
            "session",
            "turn-a",
            TaskStatus::Interrupted
        ));
        assert!(!pending.contains_key("session"));
        pending.insert("session".into(), "turn-c".into());
        assert!(take_deletion(
            &mut pending,
            "session",
            "turn-c",
            TaskStatus::Completed
        ));
        assert!(!take_deletion(
            &mut pending,
            "session",
            "turn-c",
            TaskStatus::Completed
        ));
    }
}
