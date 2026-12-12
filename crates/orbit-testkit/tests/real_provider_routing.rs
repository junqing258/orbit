//! Opt-in contract test against the installed Codex CLI; all inference uses localhost.
use std::{collections::HashMap, time::Duration};

use orbit_core::{
    AgentAdapter, AgentEvent, AgentType, CreateSessionReq, ProviderModel, RuntimeSpawnSpec,
    SendTurnReq, TaskStatus,
};
use orbit_runtime_codex::{detect_codex_binary, CodexAppServerAdapter};
use orbit_testkit::TempDir;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    sync::mpsc,
};

#[tokio::test]
#[ignore = "requires an installed Codex CLI; uses only a local HTTP fixture"]
async fn selected_provider_overrides_codex_config_on_start_and_resume() {
    assert_routing_with_inherited_provider("custom").await;
    assert_routing_with_inherited_provider("openai").await;
}

async fn assert_routing_with_inherited_provider(inherited_provider: &str) {
    let bin = detect_codex_binary(None).await;
    assert!(bin.found, "{}", bin.message);
    let root = TempDir::new("orbit-provider-routing");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let (requests_tx, mut requests) = mpsc::channel(16);
    let server = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let tx = requests_tx.clone();
            tokio::spawn(async move {
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                let method = line
                    .split_whitespace()
                    .next()
                    .unwrap_or_default()
                    .to_string();
                let path = line
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or_default()
                    .to_string();
                let mut authorization = String::new();
                let mut length = 0;
                loop {
                    line.clear();
                    if stream.read_line(&mut line).await.unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some((key, value)) = line.split_once(':') {
                        match key.to_ascii_lowercase().as_str() {
                            "authorization" => authorization = value.trim().to_string(),
                            "content-length" => length = value.trim().parse().unwrap(),
                            _ => {}
                        }
                    }
                }
                let mut body = vec![0; length];
                stream.read_exact(&mut body).await.unwrap();
                if method == "POST" && path.ends_with("/responses") {
                    tx.send((
                        path.clone(),
                        authorization,
                        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
                    ))
                    .await
                    .unwrap();
                }
                if method == "GET" && path.ends_with("/responses") {
                    stream.get_mut().write_all(b"HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                    return;
                }
                // A terminal error keeps the test independent of inference and SSE formats.
                let body = serde_json::json!({"error": {
                    "message": format!("local routing fixture, url: http://{}{path}?api_key=must-not-leak", stream.get_ref().local_addr().unwrap()),
                    "type": "invalid_request_error"
                }}).to_string();
                let reply = format!("HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                stream.get_mut().write_all(reply.as_bytes()).await.unwrap();
            });
        }
    });
    std::fs::write(
        root.path().join("config.toml"),
        format!(
            r#"
model = "deepseek-flash"
model_provider = "{inherited_provider}"
openai_base_url = "{origin}/inherited"
[model_providers.custom]
name = "Inherited relay"
base_url = "{origin}/inherited"
wire_api = "responses"
env_key = "OPENAI_API_KEY"
"#
        ),
    )
    .unwrap();
    std::fs::write(
        root.path().join("auth.json"),
        r#"{"OPENAI_API_KEY":"local-default-key"}"#,
    )
    .unwrap();

    let adapter = CodexAppServerAdapter::new();
    let mut events = adapter.subscribe_events();
    let mut native_id: Option<String> = None;
    // Cover the default route, resuming a pre-Orbit rollout, a new selected-provider
    // thread, and resuming that thread with another provider and credential.
    for (id, key, selected, fresh) in [
        ("inherited", "local-default-key", false, true),
        ("default-same", "local-default-key", false, false),
        ("selected-a", "local-key-a", true, false),
        ("selected-b", "local-key-b", true, true),
        ("selected-c", "local-key-c", true, false),
        ("default-again", "local-default-key", false, false),
        ("anonymous", "", true, false),
    ] {
        let mut env_overrides = HashMap::from([
            ("CODEX_HOME".into(), root.path().display().to_string()),
            ("OPENAI_BASE_URL".into(), format!("{origin}/inherited")),
            ("ORBIT_PROVIDER_API_KEY".into(), "must-not-leak".into()),
        ]);
        if selected {
            env_overrides.insert("OPENAI_API_KEY".into(), "must-not-leak".into());
        }
        adapter
            .start(RuntimeSpawnSpec {
                runtime_id: id.into(),
                agent_type: AgentType::Codex,
                provider_id: id.into(),
                config_version: id.into(),
                executable_path: bin.path.clone().unwrap(),
                base_url: selected.then(|| format!("{origin}/{id}")),
                api_key: (!key.is_empty()).then(|| key.into()),
                env_overrides,
                models: Vec::new(),
            })
            .await
            .unwrap();
        let session = match native_id.take().filter(|_| !fresh) {
            Some(previous) => {
                adapter
                    .resume_session(id, &previous)
                    .await
                    .unwrap()
                    .native_session_id
            }
            None => {
                adapter
                    .create_session(
                        id,
                        CreateSessionReq {
                            session_id: "session".into(),
                            cwd: root.path().display().to_string(),
                            model: Some("deepseek-flash".into()),
                            approval_policy: Some("never".into()),
                            sandbox_mode: Some("read-only".into()),
                            developer_instructions: None,
                            writable_roots: Vec::new(),
                        },
                    )
                    .await
                    .unwrap()
                    .native_session_id
            }
        };
        adapter
            .send_turn(
                id,
                SendTurnReq {
                    session_id: "session".into(),
                    native_session_id: session.clone(),
                    task_id: id.into(),
                    prompt: format!("Reply hello for {id}"),
                    model: Some("deepseek-flash".into()),
                    reasoning_effort: None,
                    approval_policy: Some(if id == "selected-a" { "untrusted" } else { "never" }.into()),
                    // Exercise permission changes on both fresh and resumed threads,
                    // including workspace-write without additional writable roots.
                    sandbox_mode: Some(match id {
                        "selected-a" => "read-only",
                        "selected-b" => "workspace-write",
                        _ => "danger-full-access",
                    }.into()),
                    writable_roots: Vec::new(),
                    attachments: Vec::new(),
                },
            )
            .await
            .unwrap();
        let (path, authorization, body) = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                tokio::select! {
                    biased;
                    request = requests.recv() => break request.unwrap(),
                    event = events.recv() => {
                        if let AgentEvent::TaskStatusChanged { error_message, .. } = event.unwrap() {
                            panic!("{inherited_provider}/{id}: turn ended before a local request: {error_message:?}");
                        }
                    }
                }
            }
        }).await.unwrap_or_else(|_| panic!("{inherited_provider}/{id}: no local inference request"));
        assert_eq!(
            path,
            format!("/{}/responses", if selected { id } else { "inherited" }),
            "selected provider must override inherited Codex config and saved thread provider"
        );
        assert_eq!(
            authorization,
            if key.is_empty() {
                String::new()
            } else {
                format!("Bearer {key}")
            }
        );
        assert_eq!(body["model"], "deepseek-flash");
        if id == "selected-a" {
            assert!(
                body["input"]
                    .to_string()
                    .contains("Reply hello for inherited"),
                "switching away from an inherited provider must preserve conversation context"
            );
        }
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let AgentEvent::TaskStatusChanged { .. } = events.recv().await.unwrap() {
                    break;
                }
            }
        })
        .await
        .expect("local terminal error should finish the turn");
        let diagnostics = adapter.request_diagnostics(Some("session")).await;
        let route = diagnostics
            .first()
            .expect("each sent turn must have a diagnostic route");
        assert_eq!(route.task_id, id);
        assert_eq!(route.runtime_id, id);
        assert_eq!(
            route.endpoint.as_deref(),
            Some(format!("{origin}{path}").as_str())
        );
        assert_eq!(route.model.as_deref(), Some("deepseek-flash"));
        assert_eq!(route.status, "failed");
        assert_eq!(
            route.observed_endpoint.as_deref(),
            Some(format!("{origin}{path}").as_str())
        );
        let exported = serde_json::to_string(&diagnostics).unwrap();
        assert!(!exported.contains("must-not-leak"));
        assert!(!exported.contains("local-key-"));
        assert!(!exported.contains("Reply hello"));
        native_id = Some(session);
        adapter.stop(id).await.unwrap();
    }
    server.abort();
}

#[tokio::test]
#[ignore = "requires an installed Codex CLI; uses only a local HTTP fixture"]
async fn provider_model_catalog_applies_context_window_without_compaction_loop() {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    let bin = detect_codex_binary(None).await;
    assert!(bin.found, "{}", bin.message);
    let root = TempDir::new("orbit-catalog-window");
    std::fs::write(root.path().join("config.toml"), "model = \"gpt-5.3-codex\"\n").unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let request_count = Arc::new(AtomicUsize::new(0));
    let count_clone = request_count.clone();

    let server = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let count = count_clone.clone();
            tokio::spawn(async move {
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                let method = line.split_whitespace().next().unwrap_or_default().to_string();
                let mut length = 0;
                loop {
                    line.clear();
                    if stream.read_line(&mut line).await.unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some((key, value)) = line.split_once(':') {
                        if key.eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut body = vec![0; length];
                if length > 0 {
                    stream.read_exact(&mut body).await.unwrap();
                }
                if method == "GET" {
                    let _ = stream
                        .get_mut()
                        .write_all(b"HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                    return;
                }
                let idx = count.fetch_add(1, Ordering::SeqCst) + 1;
                let events = [
                    serde_json::json!({"type": "response.created", "response": {"id": format!("resp_{idx}"), "status": "in_progress"}}),
                    serde_json::json!({"type": "response.output_item.added", "output_index": 0, "item": {"id": format!("msg_{idx}"), "type": "message", "role": "assistant", "status": "in_progress", "content": []}}),
                    serde_json::json!({"type": "response.output_text.delta", "item_id": format!("msg_{idx}"), "output_index": 0, "content_index": 0, "delta": "ok"}),
                    serde_json::json!({"type": "response.output_item.done", "output_index": 0, "item": {"id": format!("msg_{idx}"), "type": "message", "role": "assistant", "status": "completed", "content": [{"type": "output_text", "text": "ok"}]}}),
                    serde_json::json!({"type": "response.completed", "response": {"id": format!("resp_{idx}"), "status": "completed", "usage": {"input_tokens": 245_000, "input_tokens_details": {"cached_tokens": 244_000}, "output_tokens": 10, "output_tokens_details": {"reasoning_tokens": 0}, "total_tokens": 245_010}}}),
                ];
                let mut sse = String::new();
                for ev in events {
                    let kind = ev["type"].as_str().unwrap();
                    sse.push_str(&format!("event: {kind}\ndata: {ev}\n\n"));
                }
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse}",
                    sse.len()
                );
                let _ = stream.get_mut().write_all(reply.as_bytes()).await;
            });
        }
    });

    let adapter = CodexAppServerAdapter::new();
    let mut events = adapter.subscribe_events();
    let env_overrides = HashMap::from([("CODEX_HOME".into(), root.path().display().to_string())]);
    adapter
        .start(RuntimeSpawnSpec {
            runtime_id: "rt-catalog-window".into(),
            agent_type: AgentType::Codex,
            provider_id: "ccswitch:deepseek".into(),
            config_version: "ds-1m".into(),
            executable_path: bin.path.clone().unwrap(),
            base_url: Some(format!("{origin}/v1")),
            api_key: Some("local-ds-key".into()),
            env_overrides,
            models: vec![ProviderModel {
                id: "deepseek-flash".into(),
                display_name: Some("DeepSeek V4 Flash".into()),
                reasoning_levels: vec!["low".into(), "high".into()],
                context_window: Some(1_048_576),
                auto_compact_token_limit: None,
            }],
        })
        .await
        .unwrap();

    let session = adapter
        .create_session(
            "rt-catalog-window",
            CreateSessionReq {
                session_id: "sess-ds".into(),
                cwd: root.path().display().to_string(),
                model: Some("deepseek-flash".into()),
                approval_policy: Some("never".into()),
                sandbox_mode: Some("read-only".into()),
                developer_instructions: None,
                writable_roots: Vec::new(),
            },
        )
        .await
        .unwrap()
        .native_session_id;

    adapter
        .send_turn(
            "rt-catalog-window",
            SendTurnReq {
                session_id: "sess-ds".into(),
                native_session_id: session,
                task_id: "task-ds".into(),
                prompt: "hi".into(),
                model: Some("deepseek-flash".into()),
                reasoning_effort: None,
                approval_policy: None,
                sandbox_mode: None,
                writable_roots: Vec::new(),
                attachments: Vec::new(),
            },
        )
        .await
        .unwrap();

    let mut observed_window = None;
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            match events.recv().await.unwrap() {
                AgentEvent::TokenUsageUpdated(payload) => {
                    observed_window = payload.context_window;
                }
                AgentEvent::TaskStatusChanged { status, error_message, .. } => {
                    assert_eq!(status, TaskStatus::Completed, "unexpected turn error: {error_message:?}");
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("turn should complete cleanly");

    assert_eq!(
        observed_window,
        Some(996_147),
        "Codex should apply 1M * 95% effective context window from Orbit's synthesized model catalog"
    );
    assert_eq!(
        request_count.load(Ordering::SeqCst),
        1,
        "245K input tokens must not trigger auto-compaction under a 1M context window"
    );

    adapter.stop("rt-catalog-window").await.unwrap();
    server.abort();
}
