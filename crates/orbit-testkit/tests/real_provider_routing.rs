//! Opt-in contract test against the installed Codex CLI; all inference uses localhost.
use std::{collections::HashMap, time::Duration};

use orbit_core::{
    AgentAdapter, AgentEvent, AgentType, CreateSessionReq, RuntimeSpawnSpec, SendTurnReq,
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
                if path.ends_with("/responses") {
                    tx.send((
                        path,
                        authorization,
                        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
                    ))
                    .await
                    .unwrap();
                }
                // A terminal error keeps the test independent of inference and SSE formats.
                let body = r#"{"error":{"message":"local routing fixture","type":"invalid_request_error"}}"#;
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
model_provider = "custom"
[model_providers.custom]
name = "Inherited relay"
base_url = "{origin}/inherited"
wire_api = "responses"
env_key = "OPENAI_API_KEY"
"#
        ),
    )
    .unwrap();

    let adapter = CodexAppServerAdapter::new();
    let mut events = adapter.subscribe_events();
    let mut native_id: Option<String> = None;
    // Cover the default route, resuming a pre-Orbit rollout, a new selected-provider
    // thread, and resuming that thread with another provider and credential.
    for (id, key, selected, fresh) in [
        ("inherited", "local-default-key", false, true),
        ("selected-a", "local-key-a", true, false),
        ("selected-b", "local-key-b", true, true),
        ("selected-c", "local-key-c", true, false),
    ] {
        adapter
            .start(RuntimeSpawnSpec {
                runtime_id: id.into(),
                agent_type: AgentType::Codex,
                provider_id: id.into(),
                config_version: id.into(),
                executable_path: bin.path.clone().unwrap(),
                base_url: selected.then(|| format!("{origin}/{id}")),
                api_key: Some(key.into()),
                env_overrides: HashMap::from([(
                    "CODEX_HOME".into(),
                    root.path().display().to_string(),
                )]),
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
                    prompt: "Reply hello".into(),
                    model: Some("deepseek-flash".into()),
                    reasoning_effort: None,
                },
            )
            .await
            .unwrap();
        let (path, authorization, body) =
            tokio::time::timeout(Duration::from_secs(30), requests.recv())
                .await
                .expect("Codex should send a local inference request")
                .unwrap();
        assert_eq!(
            path,
            format!("/{id}/responses"),
            "selected provider must override inherited Codex config and saved thread provider"
        );
        assert_eq!(authorization, format!("Bearer {key}"));
        assert_eq!(body["model"], "deepseek-flash");
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let AgentEvent::TaskStatusChanged { .. } = events.recv().await.unwrap() {
                    break;
                }
            }
        })
        .await
        .expect("local terminal error should finish the turn");
        native_id = Some(session);
        adapter.stop(id).await.unwrap();
    }
    server.abort();
}
