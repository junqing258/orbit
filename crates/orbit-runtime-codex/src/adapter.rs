use std::collections::{BTreeMap, HashMap, VecDeque};
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use orbit_core::{
    redact_secrets, AgentAdapter, AgentCapabilities, AgentEvent, AgentType, ApprovalDecision,
    ApprovalDecisionKind, CreateSessionReq, MessageItem, NativeSessionInfo, NativeSessionSnapshot,
    OrbitError, Result, RuntimeHandle, RuntimeSpawnSpec, RuntimeStatus, SendTurnReq, StreamDelta,
    StreamDeltaKind, TaskStatus, TokenUsagePayload, TurnStarted,
};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{broadcast, mpsc, oneshot, Mutex, RwLock};
use tracing::{debug, error, warn};
use uuid::Uuid;
use crate::diagnostics::{observe_notification, safe_url, RequestRouteDiagnostic, ThreadRoute};
use crate::model_catalog::{resolve_codex_home, write_runtime_model_catalog, RuntimeModelCatalog};

struct RuntimeProcess {
    spec: RuntimeSpawnSpec,
    stdin_tx: mpsc::Sender<String>,
    pending: Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value>>>>>,
    pending_approvals: Arc<Mutex<HashMap<String, Value>>>,
    turn_threads: Arc<Mutex<HashMap<String, String>>>,
    session_tool_configs: Mutex<HashMap<String, Value>>,
    next_rpc_id: AtomicI64,
    child: Arc<Mutex<Child>>,
    thread_routes: Mutex<HashMap<String, ThreadRoute>>,
    model_catalog: Option<RuntimeModelCatalog>,
}

const ORBIT_MODEL_PROVIDER: &str = "orbit_session";
const ORBIT_API_KEY_ENV: &str = "ORBIT_PROVIDER_API_KEY";

fn is_active_writer_error(error: &OrbitError) -> bool {
    let OrbitError::Protocol(payload) = error else { return false; };
    let Ok(error) = serde_json::from_str::<Value>(payload) else { return false; };
    error["code"].as_i64() == Some(-32600)
        && error["message"].as_str().is_some_and(|message| message.contains("already has an active writer"))
}

fn has_provider_override(spec: &RuntimeSpawnSpec) -> bool {
    spec.base_url
        .as_deref()
        .is_some_and(|url| !url.trim().is_empty())
}

fn provider_config(spec: &RuntimeSpawnSpec) -> Value {
    let base_url = spec.base_url.as_deref().unwrap_or_default().trim();
    let has_key = spec.api_key.as_deref().is_some_and(|key| !key.trim().is_empty());
    let official = url::Url::parse(base_url).ok().is_some_and(|url| {
        url.scheme() == "https" && url.host_str() == Some("api.openai.com")
            && url.port_or_known_default() == Some(443)
            && matches!(url.path().trim_end_matches('/'), "" | "/v1")
    });
    let managed_auth = official && !has_key;
    let mut config = json!({
        "name": "Orbit",
        "wire_api": "responses",
        "requires_openai_auth": managed_auth,
    });
    // Let Codex choose the endpoint for its saved login (ChatGPT or API key).
    // Pinning api.openai.com would send ChatGPT credentials to the API endpoint.
    if !managed_auth {
        config["base_url"] = json!(base_url);
    }
    if has_key {
        config["env_key"] = json!(ORBIT_API_KEY_ENV);
    }
    config
}

fn turn_sandbox_policy(mode: &str, writable_roots: &[String]) -> Result<Value> {
    match mode {
        "read-only" => Ok(json!({ "type": "readOnly", "networkAccess": false })),
        "workspace-write" => Ok(json!({
            "type": "workspaceWrite", "writableRoots": writable_roots,
            "networkAccess": false, "excludeTmpdirEnvVar": false, "excludeSlashTmp": false,
        })),
        "danger-full-access" => Ok(json!({ "type": "dangerFullAccess" })),
        _ => Err(OrbitError::Protocol(format!("unsupported sandbox mode: {mode}"))),
    }
}

fn omit_null_config_fields(value: &Value) -> Value {
    match value {
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .filter(|(_, value)| !value.is_null())
                .map(|(key, value)| (key.clone(), omit_null_config_fields(value)))
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(omit_null_config_fields).collect()),
        value => value.clone(),
    }
}

#[derive(Default)]
struct ReasoningBuffer {
    summary: BTreeMap<u64, String>,
    content: BTreeMap<u64, String>,
}

fn has_reasoning_text(value: &Value) -> bool {
    match value {
        Value::String(text) => !text.trim().is_empty(),
        Value::Array(parts) => parts.iter().any(has_reasoning_text),
        Value::Object(part) => has_reasoning_text(&part["text"]) || has_reasoning_text(&part["content"]),
        _ => false,
    }
}

#[cfg(test)]
mod activity_tests {
    use super::*;

    fn routing_spec(url: &str, key: Option<&str>) -> RuntimeSpawnSpec {
        RuntimeSpawnSpec {
            runtime_id: "test".into(), agent_type: AgentType::Codex,
            provider_id: "selected".into(), config_version: "test".into(),
            executable_path: "codex".into(), base_url: Some(url.into()),
            api_key: key.map(String::from), env_overrides: HashMap::new(), models: vec![],
        }
    }

    #[test]
    fn official_login_and_explicit_keys_use_their_own_auth_routes() {
        let config = provider_config(&routing_spec("https://api.openai.com/v1/", None));
        assert_eq!(config["requires_openai_auth"], true);
        assert!(config.get("base_url").is_none());
        assert!(config.get("env_key").is_none());
        let config = provider_config(&routing_spec("https://api.openai.com/v1", Some("sk-test")));
        assert_eq!(config["requires_openai_auth"], false);
        assert_eq!(config["env_key"], ORBIT_API_KEY_ENV);
        assert_eq!(config["base_url"], "https://api.openai.com/v1");
        for url in ["https://relay.example/v1", "https://api.openai.com.example/v1", "https://api.openai.com/proxy"] {
            let config = provider_config(&routing_spec(url, None));
            assert_eq!(config["requires_openai_auth"], false);
            assert_eq!(config["base_url"], url);
        }
    }

    #[test]
    fn every_sandbox_selection_overrides_the_previous_turn() {
        assert_eq!(turn_sandbox_policy("read-only", &[]).unwrap(), json!({"type": "readOnly", "networkAccess": false}));
        assert_eq!(turn_sandbox_policy("danger-full-access", &[]).unwrap(), json!({"type": "dangerFullAccess"}));
        for roots in [vec![], vec!["/tmp/orbit".into()]] {
            let policy = turn_sandbox_policy("workspace-write", &roots).unwrap();
            assert_eq!(policy["type"], "workspaceWrite");
            assert_eq!(policy["writableRoots"], json!(roots));
            assert_eq!(policy["networkAccess"], false);
        }
        assert!(turn_sandbox_policy("unknown", &[]).is_err());
    }

    #[test]
    fn writer_recovery_only_matches_the_specific_protocol_conflict() {
        let conflict = json!({"code": -32600, "message": "thread abc already has an active writer"});
        assert!(is_active_writer_error(&OrbitError::Protocol(conflict.to_string())));
        for payload in [
            json!({"code": -32600, "message": "no rollout found for thread id abc"}),
            json!({"code": -32603, "message": "already has an active writer"}),
        ] {
            assert!(!is_active_writer_error(&OrbitError::Protocol(payload.to_string())));
        }
        assert!(!is_active_writer_error(&OrbitError::Protocol("invalid json".into())));
        assert!(!is_active_writer_error(&OrbitError::Runtime(conflict.to_string())));
    }

    #[tokio::test]
    async fn reasoning_deltas_survive_empty_completion_and_keep_summary_sections_separate() {
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let approvals = Arc::new(Mutex::new(HashMap::new()));
        let threads = Arc::new(Mutex::new(HashMap::new()));
        let mut reasoning = HashMap::new();
        let (events, mut rx) = broadcast::channel(8);
        for (index, delta) in [(0, "先核对"), (0, "配置"), (1, "再运行测试")] {
            handle_incoming_rpc("rt", json!({ "method": "item/reasoning/summaryTextDelta", "params": { "threadId": "thread", "turnId": "turn", "itemId": "r", "summaryIndex": index, "delta": delta } }), &pending, &approvals, &threads, &events, &mut reasoning).await;
            assert!(matches!(rx.recv().await.unwrap(), AgentEvent::StreamDelta(_)));
        }
        handle_incoming_rpc("rt", json!({ "method": "item/completed", "params": { "threadId": "thread", "turnId": "turn", "item": { "id": "r", "type": "reasoning", "summary": [], "content": [] } } }), &pending, &approvals, &threads, &events, &mut reasoning).await;
        let AgentEvent::ItemUpsert(item) = rx.recv().await.unwrap() else { panic!("expected reasoning snapshot"); };
        assert_eq!(item.content["summary"], json!(["先核对配置", "再运行测试"]));
        assert_eq!(item.content["orbitStatus"], "completed");
        assert!(reasoning.is_empty());
    }

    #[tokio::test]
    async fn native_title_updates_use_thread_name_and_ignore_cleared_names() {
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let approvals = Arc::new(Mutex::new(HashMap::new()));
        let threads = Arc::new(Mutex::new(HashMap::new()));
        let mut reasoning = HashMap::new();
        let (events, mut rx) = broadcast::channel(8);
        handle_incoming_rpc("rt", json!({ "method": "thread/name/updated", "params": { "threadId": "native-session", "threadName": "审核 FFmpeg 整合方案" } }), &pending, &approvals, &threads, &events, &mut reasoning).await;
        let AgentEvent::SessionTitleUpdated { session_id, title } = rx.recv().await.unwrap() else { panic!("expected title update"); };
        assert_eq!(session_id, "native-session");
        assert_eq!(title, "审核 FFmpeg 整合方案");
        for params in [json!({ "threadId": "native-session" }), json!({ "threadId": "native-session", "threadName": "  " })] {
            handle_incoming_rpc("rt", json!({ "method": "thread/name/updated", "params": params }), &pending, &approvals, &threads, &events, &mut reasoning).await;
            assert!(rx.try_recv().is_err());
        }
    }

    #[tokio::test]
    async fn item_lifecycle_preserves_tool_payload_and_records_completion() {
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let approvals = Arc::new(Mutex::new(HashMap::new()));
        let threads = Arc::new(Mutex::new(HashMap::new()));
        let mut reasoning = HashMap::new();
        let (events, mut rx) = broadcast::channel(8);
        for method in ["item/started", "item/completed"] {
            handle_incoming_rpc("rt", json!({ "method": method, "params": {
                "threadId": "thread", "turnId": "turn", "item": {
                    "id": "cmd", "type": "commandExecution", "command": "pnpm test",
                    "status": if method == "item/started" { "inProgress" } else { "completed" },
                    "aggregatedOutput": "8 tests passed"
                }
            }}), &pending, &approvals, &threads, &events, &mut reasoning).await;
            let AgentEvent::ItemUpsert(item) = rx.recv().await.unwrap() else { panic!("expected item") };
            assert_eq!(item.content["command"], "pnpm test");
            assert_eq!(item.content["aggregatedOutput"], "8 tests passed");
            if method == "item/started" {
                assert_eq!(item.content["orbitStatus"], "running");
                assert!(item.content["orbitStartedAt"].as_i64().is_some());
            } else {
                assert_eq!(item.content["orbitStatus"], "completed");
                assert!(item.content["orbitCompletedAt"].as_i64().is_some());
            }
        }
    }
}

/// Manages isolated `codex app-server --stdio` child processes communicating via JSON-RPC 2.0.
pub struct CodexAppServerAdapter {
    runtimes: Arc<RwLock<HashMap<String, Arc<RuntimeProcess>>>>,
    events_tx: broadcast::Sender<AgentEvent>,
    request_history: Arc<RwLock<VecDeque<RequestRouteDiagnostic>>>,
}

impl Default for CodexAppServerAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl CodexAppServerAdapter {
    pub fn new() -> Self {
        let (events_tx, _) = broadcast::channel(1024);
        Self {
            runtimes: Arc::new(RwLock::new(HashMap::new())),
            events_tx,
            request_history: Arc::new(RwLock::new(VecDeque::new())),
        }
    }

    /// Fork through a completed native turn. Validate the boundary to reject older servers
    /// that silently ignore lastTurnId rather than leaking later history into the branch.
    pub async fn fork_at_turn(
        &self, runtime_id: &str, native_session_id: &str, last_turn_id: &str,
        cwd: &str, model: Option<&str>,
    ) -> Result<String> {
        let rt = self.get_runtime(runtime_id).await?;
        let (provider, definition) = if has_provider_override(&rt.spec) {
            (ORBIT_MODEL_PROVIDER.to_string(), provider_config(&rt.spec))
        } else {
            self.default_provider_config(&rt, Some(cwd)).await?
        };
        let mut config = serde_json::Map::new();
        if provider != "openai" {
            config.insert(format!("model_providers.{provider}"), definition.clone());
        }
        if let Some(catalog) = &rt.model_catalog {
            config.insert("model_catalog_json".into(), json!(catalog.path_str()));
        }
        let response = self.rpc_call(&rt, "thread/fork", json!({
            "threadId": native_session_id, "lastTurnId": last_turn_id,
            "cwd": cwd, "model": model, "modelProvider": provider,
            "config": config, "excludeTurns": false,
        })).await?;
        let native_id = response.pointer("/thread/id").and_then(Value::as_str)
            .ok_or_else(|| OrbitError::Protocol("分支响应缺少会话 ID".into()))?.to_string();
        if let Err(error) = validate_fork_boundary(&response, last_turn_id) {
            let _ = self.rpc_call(&rt, "thread/archive", json!({"threadId": native_id})).await;
            return Err(error);
        }
        rt.thread_routes.lock().await.insert(native_id.clone(),
            ThreadRoute::from_definition(provider, &definition, "thread_override"));
        Ok(native_id)
    }

    /// Attach process-local MCP config before starting/resuming a thread.
    /// This supports existing native histories without replacing their context.
    pub async fn configure_session_tools(&self, runtime_id: &str, session_key: &str, config: Value) -> Result<()> {
        let rt = self.get_runtime(runtime_id).await?;
        rt.session_tool_configs.lock().await.insert(session_key.to_string(), config);
        Ok(())
    }

    pub async fn request_diagnostics(
        &self,
        session_id: Option<&str>,
    ) -> Vec<RequestRouteDiagnostic> {
        self.request_history
            .read()
            .await
            .iter()
            .rev()
            .filter(|route| session_id.is_none_or(|id| route.session_id == id))
            .take(20)
            .cloned()
            .collect()
    }

    async fn get_runtime(&self, runtime_id: &str) -> Result<Arc<RuntimeProcess>> {
        self.runtimes
            .read()
            .await
            .get(runtime_id)
            .cloned()
            .ok_or_else(|| OrbitError::NotFound(format!("codex runtime {runtime_id}")))
    }

    async fn rpc_call(&self, rt: &Arc<RuntimeProcess>, method: &str, params: Value) -> Result<Value> {
        let id = rt.next_rpc_id.fetch_add(1, Ordering::SeqCst);
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        let line = serde_json::to_string(&payload)
            .map_err(|e| OrbitError::Protocol(format!("serialize rpc request failed: {e}")))?;

        let (resp_tx, resp_rx) = oneshot::channel();
        rt.pending.lock().await.insert(id, resp_tx);

        if let Err(err) = rt.stdin_tx.send(line).await {
            rt.pending.lock().await.remove(&id);
            return Err(OrbitError::Runtime(format!(
                "codex stdin channel closed: {err}"
            )));
        }

        match tokio::time::timeout(Duration::from_secs(30), resp_rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(OrbitError::Runtime("codex runtime exited while awaiting RPC response".into())),
            Err(_) => {
                rt.pending.lock().await.remove(&id);
                Err(OrbitError::Protocol(format!("RPC timeout calling {method}")))
            }
        }
    }

    async fn send_raw_message(rt: &Arc<RuntimeProcess>, payload: Value) -> Result<()> {
        let line = serde_json::to_string(&payload)
            .map_err(|e| OrbitError::Protocol(format!("serialize rpc payload failed: {e}")))?;
        rt.stdin_tx
            .send(line)
            .await
            .map_err(|e| OrbitError::Runtime(format!("codex stdin closed: {e}")))
    }

    async fn default_provider_config(
        &self,
        rt: &Arc<RuntimeProcess>,
        cwd: Option<&str>,
    ) -> Result<(String, Value)> {
        let response = self
            .rpc_call(
                rt,
                "config/read",
                json!({ "cwd": cwd, "includeLayers": false }),
            )
            .await?;
        let config = &response["config"];
        let provider = config["model_provider"].as_str().unwrap_or("openai");
        if let Some(definition) = config["model_providers"]
            .get(provider)
            .filter(|value| value.is_object())
        {
            // config/read includes null optionals, while config overrides become
            // TOML, where nulls would be converted to invalid empty strings.
            return Ok((provider.to_string(), omit_null_config_fields(definition)));
        }
        if provider == "openai" {
            // config/read omits built-in provider definitions. Recreate the built-in
            // OpenAI route under the saved thread's ID, retaining Codex-managed auth.
            let base_url = config["openai_base_url"]
                .as_str()
                .unwrap_or("https://api.openai.com/v1");
            return Ok((
                provider.to_string(),
                json!({ "name": "OpenAI", "base_url": base_url,
                "wire_api": "responses", "requires_openai_auth": true }),
            ));
        }
        Err(OrbitError::Provider(
            "无法解析默认环境的供应商配置，请在 Orbit 中显式选择供应商".into(),
        ))
    }

}

#[async_trait]
impl AgentAdapter for CodexAppServerAdapter {
    fn agent_type(&self) -> AgentType {
        AgentType::Codex
    }

    fn capabilities(&self) -> AgentCapabilities {
        AgentCapabilities {
            supports_resume: true,
            supports_interrupt: true,
            supports_approval: true,
            supports_reasoning_effort: true,
            supports_dynamic_config_reload: false,
            supports_attachments: true,
        }
    }

    async fn start(&self, spec: RuntimeSpawnSpec) -> Result<RuntimeHandle> {
        let mut cmd = Command::new(&spec.executable_path);
        crate::detect::configure_codex_path(&mut cmd, std::path::Path::new(&spec.executable_path));
        cmd.args(["app-server", "--stdio"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        if let Some(base_url) = &spec.base_url {
            if !base_url.trim().is_empty() {
                cmd.env("OPENAI_BASE_URL", base_url.trim());
            }
        }
        if let Some(api_key) = &spec.api_key {
            if !api_key.trim().is_empty() {
                cmd.env("OPENAI_API_KEY", api_key.trim());
            }
        }
        for (k, v) in &spec.env_overrides {
            cmd.env(k, v);
        }

        if has_provider_override(&spec) {
            if provider_config(&spec)["requires_openai_auth"] == true {
                cmd.env_remove("OPENAI_BASE_URL");
            }
            // OPENAI_BASE_URL only affects Codex's built-in OpenAI provider. A user's
            // custom model_provider (or a saved thread) otherwise keeps its own URL.
            // Use process-local CLI overrides without modifying the user's config.
            let api_key = spec
                .api_key
                .as_deref()
                .map(str::trim)
                .filter(|key| !key.is_empty());
            if let Some(key) = api_key {
                cmd.env(ORBIT_API_KEY_ENV, key);
            } else {
                cmd.env_remove(ORBIT_API_KEY_ENV);
            }
            cmd.arg("-c")
                .arg(format!("model_provider=\"{ORBIT_MODEL_PROVIDER}\""));
            // These scalar JSON values are valid TOML values too; Command passes
            // each argument directly, including any quotes in a provider URL.
            for (key, value) in provider_config(&spec).as_object().unwrap() {
                cmd.arg("-c").arg(format!(
                    "model_providers.{ORBIT_MODEL_PROVIDER}.{key}={value}"
                ));
            }
        }

        let codex_home = resolve_codex_home(&spec.env_overrides);
        let model_catalog =
            write_runtime_model_catalog(&spec.runtime_id, &spec.models, codex_home.as_deref())?;
        if let Some(catalog) = &model_catalog {
            let quoted_path = serde_json::to_string(&catalog.path_str())
                .map_err(|e| OrbitError::Runtime(format!("encode catalog path failed: {e}")))?;
            cmd.arg("-c")
                .arg(format!("model_catalog_json={quoted_path}"));
        }

        let mut child = cmd.spawn().map_err(|e| {
            OrbitError::Runtime(format!(
                "failed to spawn codex app-server ({}): {e}",
                spec.executable_path
            ))
        })?;
        let pid = child.id();

        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| OrbitError::Runtime("codex stdin pipe unavailable".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| OrbitError::Runtime("codex stdout pipe unavailable".into()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| OrbitError::Runtime("codex stderr pipe unavailable".into()))?;

        let (stdin_tx, mut stdin_rx) = mpsc::channel::<String>(256);
        let pending = Arc::new(Mutex::new(HashMap::<i64, oneshot::Sender<Result<Value>>>::new()));
        let pending_approvals = Arc::new(Mutex::new(HashMap::<String, Value>::new()));
        let turn_threads = Arc::new(Mutex::new(HashMap::<String, String>::new()));

        let rt = Arc::new(RuntimeProcess {
            spec: spec.clone(),
            stdin_tx,
            pending: pending.clone(),
            pending_approvals: pending_approvals.clone(),
            turn_threads: turn_threads.clone(),
            session_tool_configs: Mutex::new(HashMap::new()),
            next_rpc_id: AtomicI64::new(1),
            child: Arc::new(Mutex::new(child)),
            thread_routes: Mutex::new(HashMap::new()),
            model_catalog,
        });

        // Writer task
        let runtime_id_w = spec.runtime_id.clone();
        tokio::spawn(async move {
            while let Some(line) = stdin_rx.recv().await {
                if let Err(err) = stdin.write_all(line.as_bytes()).await {
                    warn!("codex [{runtime_id_w}] stdin write failed: {err}");
                    break;
                }
                if let Err(err) = stdin.write_all(b"\n").await {
                    warn!("codex [{runtime_id_w}] stdin newline failed: {err}");
                    break;
                }
                let _ = stdin.flush().await;
            }
        });

        // Stderr monitor task (always redacted)
        let runtime_id_err = spec.runtime_id.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                debug!("codex [{runtime_id_err}] stderr: {}", redact_secrets(&line));
            }
        });

        // Stdout JSON-RPC reader task
        let events_tx = self.events_tx.clone();
        let runtimes_ref = self.runtimes.clone();
        let runtime_id_r = spec.runtime_id.clone();
        let provider_id_r = spec.provider_id.clone();
        let config_version_r = spec.config_version.clone();
        let request_history = self.request_history.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            let mut reasoning = HashMap::new();
            while let Ok(Some(line)) = reader.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                match serde_json::from_str::<Value>(&line) {
                    Ok(msg) => {
                        observe_notification(&mut *request_history.write().await, &runtime_id_r, &msg);
                        handle_incoming_rpc(
                            &runtime_id_r,
                            msg,
                            &pending,
                            &pending_approvals,
                            &turn_threads,
                            &events_tx,
                            &mut reasoning,
                        )
                        .await;
                    }
                    Err(err) => {
                        warn!(
                            "codex [{runtime_id_r}] non-json stdout: {} ({err})",
                            redact_secrets(&line)
                        );
                    }
                }
            }

            // Process stdout EOF => fail pending calls and emit runtime crash/stop event.
            for route in request_history.write().await.iter_mut()
                .filter(|route| route.runtime_id == runtime_id_r && route.finished_at.is_none()) {
                route.status = "failed".into();
                route.finished_at = Some(Utc::now().timestamp_millis());
            }
            let mut waiters = pending.lock().await;
            for (_, tx) in waiters.drain() {
                let _ = tx.send(Err(OrbitError::Runtime(
                    "codex app-server exited unexpectedly".into(),
                )));
            }
            runtimes_ref.write().await.remove(&runtime_id_r);
            let _ = events_tx.send(AgentEvent::RuntimeStatusChanged {
                runtime_id: runtime_id_r,
                provider_id: provider_id_r,
                config_version: config_version_r,
                status: RuntimeStatus::Failed,
                message: Some("Codex App Server 进程已退出".into()),
            });
        });

        self.runtimes
            .write()
            .await
            .insert(spec.runtime_id.clone(), rt.clone());

        // Perform JSON-RPC initialize handshake
        let init_result = self
            .rpc_call(
                &rt,
                "initialize",
                json!({
                    "capabilities": { "experimentalApi": true },
                    "clientInfo": {
                        "name": "orbit",
                        "title": "Orbit Desktop",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }),
            )
            .await;

        if let Err(err) = init_result {
            let _ = self.stop(&spec.runtime_id).await;
            return Err(err);
        }

        let _ = Self::send_raw_message(
            &rt,
            json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }),
        )
        .await;

        let _ = self.events_tx.send(AgentEvent::RuntimeStatusChanged {
            runtime_id: spec.runtime_id.clone(),
            provider_id: spec.provider_id.clone(),
            config_version: spec.config_version.clone(),
            status: RuntimeStatus::Ready,
            message: None,
        });

        Ok(RuntimeHandle {
            runtime_id: spec.runtime_id,
            process_id: pid,
        })
    }

    async fn stop(&self, runtime_id: &str) -> Result<()> {
        if let Some(rt) = self.runtimes.write().await.remove(runtime_id) {
            let mut child = rt.child.lock().await;
            let _ = child.kill().await;
            let _ = self.events_tx.send(AgentEvent::RuntimeStatusChanged {
                runtime_id: rt.spec.runtime_id.clone(),
                provider_id: rt.spec.provider_id.clone(),
                config_version: rt.spec.config_version.clone(),
                status: RuntimeStatus::Stopped,
                message: None,
            });
        }
        Ok(())
    }

    async fn create_session(
        &self,
        runtime_id: &str,
        req: CreateSessionReq,
    ) -> Result<NativeSessionInfo> {
        let rt = self.get_runtime(runtime_id).await?;
        let mut config_map = serde_json::Map::new();
        if has_provider_override(&rt.spec) {
            config_map.insert(
                format!("model_providers.{ORBIT_MODEL_PROVIDER}"),
                provider_config(&rt.spec),
            );
        }
        if !req.writable_roots.is_empty() {
            config_map.insert(
                "sandbox_workspace_write.writable_roots".to_string(),
                json!(req.writable_roots),
            );
        }
        if let Some(catalog) = &rt.model_catalog {
            config_map.insert(
                "model_catalog_json".to_string(),
                json!(catalog.path_str()),
            );
        }
        if let Some(config) = rt.session_tool_configs.lock().await.get(&req.session_id).and_then(Value::as_object) {
            config_map.extend(config.clone());
        }
        // Enable delegation for new Orbit threads without changing the user's
        // global config. Older Codex uses the feature flag; newer releases use
        // agents.enabled. Keep model, concurrency and permission inheritance.
        config_map.insert("features.multi_agent".into(), json!(true));
        config_map.insert("agents.enabled".into(), json!(true));
        let mut start_params = json!({
            "cwd": req.cwd,
            "model": req.model,
            "modelProvider": has_provider_override(&rt.spec).then_some(ORBIT_MODEL_PROVIDER),
            "config": (!config_map.is_empty()).then_some(Value::Object(config_map)),
            "approvalPolicy": req.approval_policy,
            "sandbox": req.sandbox_mode,
        });
        if let Some(instructions) = req
            .developer_instructions
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty())
        {
            start_params["developerInstructions"] = json!(instructions);
        }
        let resp = self
            .rpc_call(&rt, "thread/start", start_params)
            .await?;

        let native_id = resp
            .pointer("/thread/id")
            .or_else(|| resp.get("threadId"))
            .or_else(|| resp.get("id"))
            .and_then(Value::as_str)
            .ok_or_else(|| OrbitError::Protocol(format!("missing thread id in response: {resp}")))?
            .to_string();

        // Read the child process's effective config; never infer a default
        // environment's URL from the Orbit provider picker.
        if let Ok(Ok((provider, definition))) = tokio::time::timeout(
            Duration::from_secs(3),
            self.default_provider_config(&rt, Some(&req.cwd)),
        )
        .await
        {
            rt.thread_routes.lock().await.insert(
                native_id.clone(),
                ThreadRoute::from_definition(provider, &definition, "codex_config"),
            );
        }

        Ok(NativeSessionInfo {
            native_session_id: native_id,
        })
    }

    async fn resume_session(
        &self,
        runtime_id: &str,
        native_session_id: &str,
    ) -> Result<NativeSessionSnapshot> {
        self.resume_session_with_options(runtime_id, native_session_id, None, Vec::new())
            .await
    }

    async fn resume_session_with_options(
        &self,
        runtime_id: &str,
        native_session_id: &str,
        developer_instructions: Option<String>,
        writable_roots: Vec<String>,
    ) -> Result<NativeSessionSnapshot> {
        let rt = self.get_runtime(runtime_id).await?;
        // Codex rejects changing a persisted thread's provider ID on resume.
        // Preserve that ID and bind its definition to the selected route.
        let thread = self
            .rpc_call(
                &rt,
                "thread/read",
                json!({
                    "threadId": native_session_id, "includeTurns": false,
                }),
            )
            .await;
        let (provider, cwd) = match thread {
            Ok(response) => {
                let provider = response
                    .pointer("/thread/modelProvider")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        OrbitError::Protocol(
                            "missing model provider in thread/read response".into(),
                        )
                    })?;
                (
                    provider.to_string(),
                    response
                        .pointer("/thread/cwd")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                )
            }
            Err(OrbitError::Protocol(payload)) => {
                let error: Value = serde_json::from_str(&payload).unwrap_or(Value::Null);
                // An Orbit-created thread can outlive its process-local provider
                // definition, notably when switching back to the default environment.
                match (
                    error.pointer("/data/type").and_then(Value::as_str),
                    error.pointer("/data/modelProvider").and_then(Value::as_str),
                ) {
                    (Some("modelProviderNotConfigured"), Some(provider)) => {
                        (provider.to_string(), None)
                    }
                    _ => return Err(OrbitError::Protocol(payload)),
                }
            }
            Err(error) => return Err(error),
        };
        let (selected_provider, definition) = if has_provider_override(&rt.spec) {
            (ORBIT_MODEL_PROVIDER.to_string(), provider_config(&rt.spec))
        } else {
            self.default_provider_config(&rt, cwd.as_deref()).await?
        };
        let instructions = developer_instructions
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty());
        // A reserved built-in provider cannot be replaced in place. Otherwise try
        // resuming first, and preserve the history via fork only on writer conflict.
        let must_fork = provider == "openai" && selected_provider != "openai";
        let provider = if must_fork { ORBIT_MODEL_PROVIDER.to_string() } else { provider };
        let mut config = serde_json::Map::new();
        if provider != "openai" {
            config.insert(format!("model_providers.{provider}"), definition.clone());
        }
        if !writable_roots.is_empty() {
            config.insert("sandbox_workspace_write.writable_roots".to_string(), json!(writable_roots));
        }
        if let Some(catalog) = &rt.model_catalog {
            config.insert("model_catalog_json".to_string(), json!(catalog.path_str()));
        }
        if let Some(tools) = rt.session_tool_configs.lock().await.get(native_session_id).and_then(Value::as_object) {
            config.extend(tools.clone());
        }
        let mut params = json!({ "threadId": native_session_id, "modelProvider": provider });
        if !config.is_empty() {
            params["config"] = Value::Object(config);
        }
        if let Some(text) = instructions {
            params["developerInstructions"] = json!(text);
        }
        let fork = if must_fork {
            true
        } else {
            match self.rpc_call(&rt, "thread/resume", params.clone()).await {
                Ok(_) => false,
                Err(error) if is_active_writer_error(&error) => {
                    // Another pooled runtime can retain this thread even after its
                    // turn ends. Unsubscribe does not immediately release the writer.
                    warn!(thread_id = native_session_id, "thread writer occupied; forking history to continue");
                    true
                }
                Err(error) => return Err(error),
            }
        };
        let attached_id = if fork {
            params["excludeTurns"] = json!(true);
            let response = self.rpc_call(&rt, "thread/fork", params).await?;
            response.pointer("/thread/id").and_then(Value::as_str)
                .ok_or_else(|| OrbitError::Protocol("missing thread id in fork response".into()))?
                .to_string()
        } else {
            native_session_id.to_string()
        };
        rt.thread_routes.lock().await.insert(
            attached_id.clone(),
            ThreadRoute::from_definition(provider, &definition, "thread_override"),
        );
        // Keep tool configuration addressable by the replacement native ID as well.
        if fork {
            let mut configs = rt.session_tool_configs.lock().await;
            if let Some(config) = configs.get(native_session_id).cloned() {
                configs.insert(attached_id.clone(), config);
            }
        }
        Ok(NativeSessionSnapshot { native_session_id: attached_id, messages: Vec::new() })
    }

    async fn send_turn(&self, runtime_id: &str, req: SendTurnReq) -> Result<TurnStarted> {
        let rt = self.get_runtime(runtime_id).await?;
        let route = rt
            .thread_routes
            .lock()
            .await
            .get(&req.native_session_id)
            .cloned();
        {
            let mut history = self.request_history.write().await;
            history.retain(|entry| entry.task_id != req.task_id || entry.runtime_id != runtime_id);
            history.push_back(RequestRouteDiagnostic {
                runtime_id: runtime_id.into(),
                session_id: req.session_id.clone(),
                task_id: req.task_id.clone(),
                native_session_id: req.native_session_id.clone(),
                native_turn_id: None,
                provider_id: rt.spec.provider_id.clone(),
                config_version: rt.spec.config_version.clone(),
                model: req.model.clone(),
                selected_base_url: rt.spec.base_url.as_deref().and_then(safe_url),
                model_provider: route.as_ref().map(|route| route.model_provider.clone()),
                effective_base_url: route.as_ref().and_then(|route| route.base_url.clone()),
                endpoint: route.as_ref().and_then(|route| route.endpoint.clone()),
                config_source: route
                    .as_ref()
                    .map(|route| route.source.clone())
                    .unwrap_or_else(|| "unavailable".into()),
                observed_endpoint: None,
                status: "dispatching".into(),
                started_at: Utc::now().timestamp_millis(),
                finished_at: None,
            });
            while history.len() > 100 {
                history.pop_front();
            }
        }
        let mut input_items: Vec<Value> = Vec::with_capacity(req.attachments.len() + 1);
        if !req.prompt.is_empty() || req.attachments.is_empty() {
            input_items.push(json!({ "type": "text", "text": req.prompt }));
        }
        for att in &req.attachments {
            if att.kind == "image" {
                input_items.push(json!({ "type": "localImage", "path": att.path }));
            } else if att.kind == "skill" {
                input_items.push(json!({
                    "type": "skill",
                    "name": att.name,
                    "path": att.path,
                }));
            } else {
                input_items.push(json!({
                    "type": "mention",
                    "name": att.name,
                    "path": att.path,
                }));
            }
        }
        let mut turn_params = json!({
            "threadId": req.native_session_id,
            "input": input_items,
            "model": req.model,
            "effort": req.reasoning_effort,
            "summary": "auto",
        });
        if let Some(policy) = req.approval_policy.as_deref() {
            turn_params["approvalPolicy"] = json!(policy);
        }
        if let Some(mode) = req.sandbox_mode.as_deref() {
            turn_params["sandboxPolicy"] = turn_sandbox_policy(mode, &req.writable_roots)?;
        }
        let resp = self
            .rpc_call(&rt, "turn/start", turn_params)
            .await;
        let resp = match resp {
            Ok(response) => response,
            Err(error) => {
                if let Some(route) = self
                    .request_history
                    .write()
                    .await
                    .iter_mut()
                    .rev()
                    .find(|route| route.task_id == req.task_id && route.runtime_id == runtime_id)
                {
                    route.status = "failed".into();
                    route.finished_at = Some(Utc::now().timestamp_millis());
                    route.observed_endpoint = crate::diagnostics::observed_url(&error.to_string());
                }
                return Err(error);
            }
        };

        let turn_id = resp
            .pointer("/turn/id")
            .or_else(|| resp.get("turnId"))
            .and_then(Value::as_str)
            .unwrap_or(&req.task_id)
            .to_string();

        if let Some(route) = self
            .request_history
            .write()
            .await
            .iter_mut()
            .rev()
            .find(|route| route.task_id == req.task_id && route.runtime_id == runtime_id)
        {
            route.native_turn_id = Some(turn_id.clone());
            if route.finished_at.is_none() {
                route.status = "running".into();
            }
        }

        rt.turn_threads
            .lock()
            .await
            .insert(turn_id.clone(), req.native_session_id);

        Ok(TurnStarted {
            native_turn_id: turn_id,
        })
    }

    async fn interrupt_turn(&self, runtime_id: &str, native_turn_id: &str) -> Result<()> {
        let rt = self.get_runtime(runtime_id).await?;
        let thread_id = rt.turn_threads.lock().await.get(native_turn_id).cloned();
        let params = match thread_id {
            Some(tid) => json!({ "threadId": tid, "turnId": native_turn_id }),
            None => json!({ "turnId": native_turn_id }),
        };
        let _ = self.rpc_call(&rt, "turn/interrupt", params).await?;
        Ok(())
    }

    async fn respond_approval(&self, runtime_id: &str, req: ApprovalDecision) -> Result<()> {
        let rt = self.get_runtime(runtime_id).await?;
        let rpc_id = rt
            .pending_approvals
            .lock()
            .await
            .remove(&req.approval_id)
            .ok_or_else(|| OrbitError::NotFound(format!("approval {}", req.approval_id)))?;

        let decision_str = match req.decision {
            ApprovalDecisionKind::Accept => "accept",
            ApprovalDecisionKind::AcceptForSession => "acceptForSession",
            ApprovalDecisionKind::Decline => "decline",
        };

        Self::send_raw_message(
            &rt,
            json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": { "decision": decision_str }
            }),
        )
        .await
    }

    fn subscribe_events(&self) -> broadcast::Receiver<AgentEvent> {
        self.events_tx.subscribe()
    }
}

async fn handle_incoming_rpc(
    runtime_id: &str,
    msg: Value,
    pending: &Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value>>>>>,
    pending_approvals: &Arc<Mutex<HashMap<String, Value>>>,
    turn_threads: &Arc<Mutex<HashMap<String, String>>>,
    events_tx: &broadcast::Sender<AgentEvent>,
    reasoning: &mut HashMap<(String, String, String), ReasoningBuffer>,
) {
    // 1. Response to client-initiated request
    if msg.get("method").is_none() {
        if let Some(id) = msg.get("id").and_then(Value::as_i64) {
            if let Some(tx) = pending.lock().await.remove(&id) {
                if let Some(err) = msg.get("error") {
                    let text = redact_secrets(&err.to_string());
                    let _ = tx.send(Err(OrbitError::Protocol(text)));
                } else {
                    let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                }
            }
        }
        return;
    }

    let method = msg.get("method").and_then(Value::as_str).unwrap_or_default();
    let params = msg.get("params").cloned().unwrap_or(Value::Null);

    // 2. Server-initiated approval request (has both `id` and `method`)
    if let Some(rpc_id) = msg.get("id").cloned() {
        let approval_id = Uuid::new_v4().to_string();
        pending_approvals.lock().await.insert(approval_id.clone(), rpc_id);
        let session_id = params
            .get("threadId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let task_id = params
            .get("turnId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let summary = ["reason", "command"]
            .iter()
            .filter_map(|key| params.get(*key).and_then(Value::as_str))
            .find(|value| !value.trim().is_empty())
            .unwrap_or(method)
            .to_string();

        let _ = events_tx.send(AgentEvent::ApprovalRequested(
            orbit_core::events::ApprovalRequestPayload {
                approval_id,
                runtime_id: runtime_id.to_string(),
                session_id,
                task_id,
                kind: method.to_string(),
                summary,
                detail: params,
            },
        ));
        return;
    }

    // 3. Server-initiated streaming / lifecycle notification
    let session_id = params
        .get("threadId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let task_id = params
        .get("turnId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let item_id = params
        .get("itemId")
        .or_else(|| params.pointer("/item/id"))
        .and_then(Value::as_str)
        .unwrap_or("stream")
        .to_string();

    match method {
        "thread/name/updated" => {
            if let Some(title) = params.get("threadName").and_then(Value::as_str).map(str::trim).filter(|title| !title.is_empty()) {
                let _ = events_tx.send(AgentEvent::SessionTitleUpdated { session_id, title: title.to_string() });
            }
        }
        "thread/tokenUsage/updated" => {
            if let Some(usage) = params.get("tokenUsage") {
                let read_u64 = |v: Option<&Value>, key: &str| {
                    v.and_then(|o| o.get(key)).and_then(Value::as_u64).unwrap_or(0)
                };
                let last = usage.get("last");
                let total = usage.get("total");
                let last_total = read_u64(last, "totalTokens");
                let sum_total = read_u64(total, "totalTokens");
                let active = if last_total > 0 { last } else { total };
                let used_tokens = if last_total > 0 { last_total } else { sum_total };
                let context_window = usage.get("modelContextWindow").and_then(Value::as_u64);
                let _ = events_tx.send(AgentEvent::TokenUsageUpdated(TokenUsagePayload {
                    session_id,
                    task_id,
                    used_tokens,
                    context_window,
                    input_tokens: read_u64(active, "inputTokens"),
                    cached_input_tokens: read_u64(active, "cachedInputTokens"),
                    output_tokens: read_u64(active, "outputTokens"),
                    reasoning_output_tokens: read_u64(active, "reasoningOutputTokens"),
                    total_tokens: sum_total,
                }));
            }
        }
        "item/agentMessage/delta" | "item/plan/delta" => {
            if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                let _ = events_tx.send(AgentEvent::StreamDelta(StreamDelta {
                    session_id,
                    task_id,
                    item_id,
                    kind: StreamDeltaKind::Text,
                    delta: delta.to_string(),
                }));
            }
        }
        "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
            if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                let buffer = reasoning.entry((session_id.clone(), task_id.clone(), item_id.clone())).or_default();
                let parts = if method == "item/reasoning/summaryTextDelta" { &mut buffer.summary } else { &mut buffer.content };
                let index = params.get("summaryIndex").or_else(|| params.get("contentIndex")).and_then(Value::as_u64).unwrap_or(0);
                parts.entry(index).or_default().push_str(delta);
                let _ = events_tx.send(AgentEvent::StreamDelta(StreamDelta {
                    session_id,
                    task_id,
                    item_id,
                    kind: StreamDeltaKind::Reasoning,
                    delta: delta.to_string(),
                }));
            }
        }
        "item/commandExecution/outputDelta"
        | "command/exec/outputDelta"
        | "item/fileChange/outputDelta" => {
            if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                let _ = events_tx.send(AgentEvent::StreamDelta(StreamDelta {
                    session_id,
                    task_id,
                    item_id,
                    kind: StreamDeltaKind::CommandOutput,
                    delta: delta.to_string(),
                }));
            }
        }
        "item/started" | "item/completed" => {
            if let Some(item) = params.get("item") {
                let msg_type = item
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("status")
                    .to_string();
                // User messages are already persisted and rendered by Orbit when sending the turn.
                if msg_type == "userMessage" {
                    return;
                }
                let now = Utc::now().timestamp_millis();
                let mut content = item.clone();
                if msg_type == "reasoning" && method == "item/completed" {
                    if let Some(buffer) = reasoning.remove(&(session_id.clone(), task_id.clone(), item_id.clone())) {
                        if !has_reasoning_text(&content["summary"]) && !buffer.summary.is_empty() {
                            content["summary"] = json!(buffer.summary.into_values().collect::<Vec<_>>());
                        }
                        if !has_reasoning_text(&content["content"]) && !buffer.content.is_empty() {
                            content["content"] = json!(buffer.content.into_values().collect::<Vec<_>>());
                        }
                    }
                }
                content["orbitStatus"] = json!(if method == "item/completed" { "completed" } else { "running" });
                if method == "item/completed" {
                    content["orbitCompletedAt"] = json!(now);
                } else {
                    content["orbitStartedAt"] = json!(now);
                }
                let _ = events_tx.send(AgentEvent::ItemUpsert(MessageItem {
                    id: item_id.clone(),
                    session_id,
                    task_id: Some(task_id),
                    native_item_id: Some(item_id),
                    seq: 0,
                    role: "assistant".into(),
                    msg_type,
                    content,
                    created_at: now,
                }));
            }
        }
        "turn/completed" => {
            let resolved_turn_id = params
                .pointer("/turn/id")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or(task_id);
            turn_threads.lock().await.remove(&resolved_turn_id);
            reasoning.retain(|(sid, turn_id, _), _| sid != &session_id || turn_id != &resolved_turn_id);
            let status_str = params
                .pointer("/turn/status")
                .and_then(Value::as_str)
                .unwrap_or("completed");
            let status = match status_str {
                "interrupted" => TaskStatus::Interrupted,
                "failed" => TaskStatus::Failed,
                _ => TaskStatus::Completed,
            };
            let error_message = params
                .pointer("/turn/error/message")
                .and_then(Value::as_str)
                .map(redact_secrets);
            let _ = events_tx.send(AgentEvent::TaskStatusChanged {
                session_id,
                task_id: resolved_turn_id,
                status,
                error_message,
            });
        }
        "error" => {
            let will_retry = params
                .get("willRetry")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let msg = params
                .pointer("/error/message")
                .and_then(Value::as_str)
                .map(redact_secrets)
                .unwrap_or_else(|| "unknown codex error".into());
            if will_retry {
                warn!(target: "codex_protocol", "codex [{runtime_id}] transient error (retrying): {msg}");
            } else {
                error!(target: "codex_protocol", "codex [{runtime_id}] error notification: {msg}");
            }
        }
        other => {
            debug!(target: "codex_protocol", "ignored codex notification: {other}");
        }
    }
}

fn validate_fork_boundary(response: &Value, expected_turn: &str) -> Result<()> {
    let last = response.pointer("/thread/turns").and_then(Value::as_array).and_then(|turns| turns.last());
    if last.and_then(|turn| turn["id"].as_str()) != Some(expected_turn) ||
        last.and_then(|turn| turn["status"].as_str()) == Some("inProgress") {
        return Err(OrbitError::Protocol("当前 Codex 未返回指定轮次的分支，请升级 Codex 后重试".into()));
    }
    Ok(())
}

#[cfg(test)]
mod fork_boundary_tests {
    use super::*;
    #[test]
    fn rejects_later_history_and_incomplete_turns() {
        assert!(validate_fork_boundary(&json!({"thread":{"turns":[{"id":"one","status":"completed"}]}}), "one").is_ok());
        assert!(validate_fork_boundary(&json!({"thread":{"turns":[{"id":"one"},{"id":"two"}]}}), "one").is_err());
        assert!(validate_fork_boundary(&json!({"thread":{"turns":[{"id":"one","status":"inProgress"}]}}), "one").is_err());
        assert!(validate_fork_boundary(&json!({"thread":{"turns":[]}}), "one").is_err());
    }
}
