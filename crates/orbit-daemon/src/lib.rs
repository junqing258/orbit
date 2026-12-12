//! Orbit 的本地后端服务。桌面壳和独立二进制共用这里的启动与关闭流程。

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::rejection::JsonRejection;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{FromRef, State as AxumState};
use axum::http::header::{
    HeaderValue, ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
    ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_MAX_AGE, AUTHORIZATION, HOST, ORIGIN, VARY,
};
use axum::http::{Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use fs2::FileExt;
use orbit_app::state::AppState;
use orbit_app::{shutdown_background_services, start_background_services, EventSink};
use orbit_storage::OrbitDb;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, oneshot, watch};
use tokio::task::JoinHandle;

const WS_AUTH_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Default)]
pub struct DaemonConfig {
    /// `0` 表示让操作系统分配空闲端口。
    pub port: u16,
    /// 空字符串表示随机生成；独立二进制会把它打印到终端供开发使用。
    pub token: String,
    /// 除 Tauri 页面外允许访问服务的页面来源，例如 Vite 和 E2E 地址。
    pub allowed_origins: Vec<String>,
    /// 测试和 E2E 可指定隔离的数据目录；桌面壳使用系统默认目录。
    pub data_dir: Option<PathBuf>,
    /// 仅 E2E 使用：开启 `/test/*` 辅助接口（注入展示用事件、记录 RPC 调用、写入种子数据）。
    /// 生产环境的桌面壳和 `orbit-daemon` 都不会开启它。
    pub test_api: bool,
    /// 桌面壳通过 stdin 握手并持有子进程生命周期的启动模式。
    /// 该模式固定监听随机端口、接受空 Origin 白名单且不开启测试路由。
    pub desktop_sidecar: bool,
    /// 仅桌面开发实例：凭据只写入数据目录下的 fallback 文件，禁用系统 Keychain。
    /// 发布版二进制会拒绝该选项。
    pub fallback_credentials: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct EventEnvelope {
    event: String,
    payload: Value,
    seq: u64,
}

#[derive(Clone)]
struct DaemonEvents {
    sender: broadcast::Sender<EventEnvelope>,
    sequence: Arc<AtomicU64>,
}

impl DaemonEvents {
    fn new(capacity: usize) -> Self {
        let (sender, _) = broadcast::channel(capacity);
        Self {
            sender,
            sequence: Arc::new(AtomicU64::new(0)),
        }
    }

    fn current_sequence(&self) -> u64 {
        self.sequence.load(Ordering::SeqCst)
    }
}

impl EventSink for DaemonEvents {
    fn emit(&self, event: &str, payload: Value) {
        let envelope = EventEnvelope {
            event: event.to_string(),
            payload,
            seq: self.sequence.fetch_add(1, Ordering::SeqCst) + 1,
        };
        // 没有界面连接时，事件仍然按原语义直接丢弃。
        let _ = self.sender.send(envelope);
    }
}

#[derive(Clone)]
struct HttpContext {
    state: Arc<AppState>,
    events: DaemonEvents,
    token: Arc<str>,
    port: u16,
    allowed_origins: Arc<HashSet<String>>,
    shutdown: watch::Receiver<bool>,
    test_api: Option<TestApi>,
}

/// E2E 专用：记录 RPC 调用，供用例断言“界面确实调了某个命令”。
#[derive(Clone, Default)]
struct TestApi {
    commands: Arc<std::sync::Mutex<Vec<Value>>>,
}

impl TestApi {
    fn record(&self, cmd: &str, args: &Value) {
        if let Ok(mut commands) = self.commands.lock() {
            commands.push(json!({ "cmd": cmd, "args": args }));
        }
    }

    fn snapshot(&self) -> Vec<Value> {
        self.commands
            .lock()
            .map(|commands| commands.clone())
            .unwrap_or_default()
    }
}

impl FromRef<HttpContext> for Arc<AppState> {
    fn from_ref(context: &HttpContext) -> Self {
        context.state.clone()
    }
}


struct DataDirLock {
    file: std::fs::File,
}

impl DataDirLock {
    fn acquire(data_dir: &Path) -> Result<Self, String> {
        std::fs::create_dir_all(data_dir)
            .map_err(|error| format!("无法创建数据目录 {}: {error}", data_dir.display()))?;
        let path = data_dir.join("orbit.lock");
        let file = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(&path)
            .map_err(|error| format!("无法打开实例锁 {}: {error}", path.display()))?;
        file.try_lock_exclusive().map_err(|error| {
            if error.kind() == std::io::ErrorKind::WouldBlock {
                format!(
                    "数据目录 {} 已被另一个 Orbit 后端使用，请先退出已有实例",
                    data_dir.display()
                )
            } else {
                format!("无法锁定数据目录 {}: {error}", data_dir.display())
            }
        })?;
        Ok(Self { file })
    }
}

impl Drop for DataDirLock {
    fn drop(&mut self) {
        let _ = fs2::FileExt::unlock(&self.file);
    }
}

pub struct DaemonHandle {
    url: String,
    token: String,
    state: Arc<AppState>,
    shutdown_request: Option<oneshot::Sender<()>>,
    shutdown_events: watch::Sender<bool>,
    server: Option<JoinHandle<std::io::Result<()>>>,
    _data_lock: DataDirLock,
}

impl DaemonHandle {
    pub async fn start(config: DaemonConfig) -> Result<Self, String> {
        if config.desktop_sidecar {
            if config.port != 0 {
                return Err("桌面模式必须使用随机端口".into());
            }
            if config.token.trim().is_empty() {
                return Err("桌面模式缺少启动令牌".into());
            }
        }
        if config.fallback_credentials && !config.desktop_sidecar {
            return Err("临时凭据存储只用于桌面开发模式".into());
        }

        let (data_dir, db_path) = match config.data_dir {
            Some(directory) => {
                let db_path = directory.join("orbit.db");
                (directory, db_path)
            }
            None => {
                let db_path = OrbitDb::default_db_path().map_err(|error| error.to_string())?;
                let directory = db_path
                    .parent()
                    .ok_or_else(|| "无法确定 Orbit 数据目录".to_string())?
                    .to_path_buf();
                (directory, db_path)
            }
        };
        let data_lock = DataDirLock::acquire(&data_dir)?;

        let credentials = if config.fallback_credentials {
            Some(orbit_storage::CredentialStore::with_fallback_only(
                data_dir.join(".credentials.json"),
            ))
        } else {
            None
        };

        let address = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), config.port);
        let listener = TcpListener::bind(address)
            .await
            .map_err(|error| format!("无法监听 {address}: {error}"))?;
        let local_address = listener
            .local_addr()
            .map_err(|error| format!("无法读取监听地址: {error}"))?;
        let port = local_address.port();
        let token = if config.token.trim().is_empty() {
            uuid::Uuid::new_v4().to_string()
        } else {
            config.token
        };

        let events = DaemonEvents::new(512);
        let state = Arc::new(match credentials {
            Some(credentials) => AppState::initialize_with_db_path_and_credentials(
                Arc::new(events.clone()),
                db_path,
                credentials,
            ),
            None => AppState::initialize_with_db_path(Arc::new(events.clone()), db_path),
        }
        .map_err(|error| format!("初始化 Orbit 状态失败: {error}"))?);
        start_background_services(state.clone()).await;

        let mut allowed_origins = if config.desktop_sidecar {
            // Electron main 是唯一的客户端，页面不会直接连接 daemon。
            HashSet::new()
        } else {
            HashSet::from([
                "tauri://localhost".to_string(),
                "http://tauri.localhost".to_string(),
                "https://tauri.localhost".to_string(),
            ])
        };
        if !config.desktop_sidecar {
            allowed_origins.extend(
                config
                    .allowed_origins
                    .into_iter()
                    .map(|origin| origin.trim().trim_end_matches('/').to_string())
                    .filter(|origin| !origin.is_empty()),
            );
        }
        let test_api = if config.desktop_sidecar {
            None
        } else {
            config.test_api.then(TestApi::default)
        };

        let (shutdown_request, shutdown_rx) = oneshot::channel();
        let (shutdown_events, shutdown_rx_events) = watch::channel(false);
        let context = HttpContext {
            state: state.clone(),
            events,
            token: Arc::from(token.as_str()),
            port,
            allowed_origins: Arc::new(allowed_origins),
            shutdown: shutdown_rx_events,
            test_api,
        };
        let mut router = Router::new()
            .route("/rpc", post(rpc).options(preflight))
            .route("/events", get(event_socket));
        if context.test_api.is_some() {
            router = router
                .route("/test/emit", post(test_emit))
                .route("/test/commands", get(test_commands))
                .route("/test/seed-messages", post(test_seed_messages))
                .route("/test/session-status", post(test_session_status));
        }
        let router = router
            .with_state(context.clone())
            .layer(middleware::from_fn_with_state(context, guard));

        let server = tokio::spawn(async move {
            axum::serve(listener, router.into_make_service())
                .with_graceful_shutdown(async move {
                    let _ = shutdown_rx.await;
                })
                .await
        });

        Ok(Self {
            url: format!("http://127.0.0.1:{port}"),
            token,
            state,
            shutdown_request: Some(shutdown_request),
            shutdown_events,
            server: Some(server),
            _data_lock: data_lock,
        })
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn state(&self) -> &Arc<AppState> {
        &self.state
    }

    /// 停止接收请求并等待已有请求和 WebSocket 退出，然后清理全部后台服务。
    pub async fn shutdown(mut self) -> Result<(), String> {
        let _ = self.shutdown_events.send(true);
        if let Some(shutdown) = self.shutdown_request.take() {
            let _ = shutdown.send(());
        }
        if let Some(server) = self.server.take() {
            server
                .await
                .map_err(|error| format!("后端服务任务异常: {error}"))?
                .map_err(|error| format!("后端服务退出失败: {error}"))?;
        }
        shutdown_background_services(&self.state).await;
        Ok(())
    }
}

impl Drop for DaemonHandle {
    fn drop(&mut self) {
        let _ = self.shutdown_events.send(true);
        if let Some(server) = self.server.take() {
            server.abort();
        }
    }
}

#[derive(Debug, Deserialize)]
struct RpcRequest {
    cmd: String,
    #[serde(default)]
    args: Value,
}

async fn rpc(
    AxumState(context): AxumState<HttpContext>,
    request: Result<Json<RpcRequest>, JsonRejection>,
) -> Response {
    let Json(request) = match request {
        Ok(request) => request,
        Err(rejection) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "error": format!("请求体无法解析: {}", rejection.body_text()) })),
            )
                .into_response();
        }
    };
    if let Some(api) = &context.test_api {
        api.record(&request.cmd, &request.args);
    }
    let response = match orbit_app::dispatch(&context.state, &request.cmd, request.args).await {
        Some(Ok(data)) => json!({ "ok": true, "data": data }),
        Some(Err(error)) => json!({ "ok": false, "error": error }),
        None => json!({ "ok": false, "error": format!("未知命令: {}", request.cmd) }),
    };
    Json(response).into_response()
}

#[derive(Deserialize)]
struct TestEmitRequest {
    event: String,
    payload: Value,
}

/// 仅 E2E：把一条展示用事件推给当前界面（例如审批队列和 Bot 状态）。
async fn test_emit(
    AxumState(context): AxumState<HttpContext>,
    Json(request): Json<TestEmitRequest>,
) -> Response {
    if context.test_api.is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    context.state.emit(&request.event, request.payload);
    Json(json!({ "ok": true })).into_response()
}

/// 仅 E2E：返回已记录的 RPC 调用，便于断言界面调用了哪些命令。
async fn test_commands(AxumState(context): AxumState<HttpContext>) -> Response {
    let Some(api) = context.test_api.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    Json(api.snapshot()).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TestSeedMessagesRequest {
    session_id: String,
    count: usize,
    prefix: String,
}

/// 仅 E2E：直接写入历史消息，用于虚拟列表等需要大量数据的场景。
async fn test_seed_messages(
    AxumState(context): AxumState<HttpContext>,
    Json(request): Json<TestSeedMessagesRequest>,
) -> Response {
    if context.test_api.is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    for index in 1..=request.count {
        let role = if index % 2 == 0 { "assistant" } else { "user" };
        let content = json!({ "text": format!("{} #{index}", request.prefix) });
        if let Err(error) = context.state.db.append_message(
            &request.session_id,
            None,
            Some(format!("seed-{index}")),
            role,
            "text",
            content,
        ) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "ok": false, "error": error.to_string() })),
            )
                .into_response();
        }
    }
    Json(json!({ "ok": true, "count": request.count })).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TestSessionStatusRequest {
    session_id: String,
    status: String,
}

/// 仅 E2E：预设会话状态（例如消息排队测试需要“执行中”）。
async fn test_session_status(
    AxumState(context): AxumState<HttpContext>,
    Json(request): Json<TestSessionStatusRequest>,
) -> Response {
    if context.test_api.is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let status = orbit_core::SessionStatus::from_str_lossy(&request.status);
    match context
        .state
        .db
        .update_session_status(&request.session_id, status)
    {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": error.to_string() })),
        )
            .into_response(),
    }
}

async fn preflight() -> StatusCode {
    StatusCode::NO_CONTENT
}

async fn event_socket(
    upgrade: WebSocketUpgrade,
    AxumState(context): AxumState<HttpContext>,
) -> Response {
    upgrade
        .on_upgrade(move |socket| stream_events(socket, context))
        .into_response()
}

#[derive(Deserialize)]
struct WebSocketAuth {
    token: String,
}

async fn stream_events(mut socket: WebSocket, context: HttpContext) {
    let authenticated = match tokio::time::timeout(WS_AUTH_TIMEOUT, socket.recv()).await {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<WebSocketAuth>(&text)
            .ok()
            .is_some_and(|auth| auth.token == *context.token),
        _ => false,
    };
    if !authenticated {
        let _ = socket
            .send(Message::Close(Some(CloseFrame {
                code: 1008,
                reason: "unauthorized".into(),
            })))
            .await;
        return;
    }

    let mut receiver = context.events.sender.subscribe();
    let ready = EventEnvelope {
        event: "stream:ready".into(),
        payload: Value::Null,
        seq: context.events.current_sequence(),
    };
    if send_envelope(&mut socket, &ready).await.is_err() {
        return;
    }

    let mut shutdown = context.shutdown.clone();
    loop {
        tokio::select! {
            _ = shutdown.changed() => break,
            received = receiver.recv() => {
                match received {
                    Ok(envelope) => {
                        if send_envelope(&mut socket, &envelope).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(missed)) => {
                        // 从最新位置重新订阅；客户端收到 lagged 后会拉取持久状态和待审批。
                        receiver = context.events.sender.subscribe();
                        let lagged = EventEnvelope {
                            event: "stream:lagged".into(),
                            payload: json!({ "missed": missed }),
                            seq: context.events.current_sequence(),
                        };
                        if send_envelope(&mut socket, &lagged).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
}

async fn send_envelope(
    socket: &mut WebSocket,
    envelope: &EventEnvelope,
) -> Result<(), axum::Error> {
    let text = serde_json::to_string(envelope).map_err(|error| {
        axum::Error::new(std::io::Error::new(std::io::ErrorKind::InvalidData, error))
    })?;
    socket.send(Message::Text(text.into())).await
}

async fn guard(
    AxumState(context): AxumState<HttpContext>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let valid_host = request
        .headers()
        .get(HOST)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|host| {
            host.eq_ignore_ascii_case(&format!("127.0.0.1:{}", context.port))
                || host.eq_ignore_ascii_case(&format!("localhost:{}", context.port))
        });
    if !valid_host {
        return error_response(StatusCode::FORBIDDEN, "Host 不受信任", None);
    }

    let origin = request.headers().get(ORIGIN).cloned();
    if let Some(value) = &origin {
        let valid = value
            .to_str()
            .ok()
            .map(|origin| origin.trim_end_matches('/'))
            .is_some_and(|origin| context.allowed_origins.contains(origin));
        if !valid {
            return error_response(StatusCode::FORBIDDEN, "Origin 不受信任", None);
        }
    }

    if request.method() != axum::http::Method::OPTIONS && request.uri().path() != "/events" {
        let expected = format!("Bearer {}", context.token);
        let authorized = request
            .headers()
            .get(AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value == expected);
        if !authorized {
            return error_response(StatusCode::UNAUTHORIZED, "鉴权失败", origin);
        }
    }

    let mut response = next.run(request).await;
    if let Some(origin) = origin {
        response
            .headers_mut()
            .insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        response
            .headers_mut()
            .insert(VARY, HeaderValue::from_static("Origin"));
    }
    if response.status() == StatusCode::NO_CONTENT {
        response.headers_mut().insert(
            ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("POST, GET, OPTIONS"),
        );
        response.headers_mut().insert(
            ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("Authorization, Content-Type"),
        );
        response
            .headers_mut()
            .insert(ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("3600"));
    }
    response
}

fn error_response(status: StatusCode, message: &str, origin: Option<HeaderValue>) -> Response {
    let mut response = (status, Json(json!({ "ok": false, "error": message }))).into_response();
    if let Some(origin) = origin {
        response
            .headers_mut()
            .insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        response
            .headers_mut()
            .insert(VARY, HeaderValue::from_static("Origin"));
    }
    response
}
