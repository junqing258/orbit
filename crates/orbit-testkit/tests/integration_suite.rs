use std::collections::HashMap;
use std::time::Duration;

use orbit_core::{
    AgentAdapter, AgentEvent, AgentType, ApprovalDecision, ApprovalDecisionKind, CreateSessionReq,
    Provider, ProviderSource, RuntimeSpawnSpec, RuntimeStatus, SendTurnReq, TaskStatus,
};
use orbit_git::{compute_structured_diff, git_show_head_file, list_git_status, TaskBaseline};
use orbit_provider_ccswitch::{compute_config_version, load_ccswitch_from_dir};
use orbit_runtime_codex::{detect_codex_binary, CodexAppServerAdapter};
use orbit_testkit::TestEnv;
use serde_json::json;

fn mock_codex_path() -> String {
    env!("CARGO_BIN_EXE_mock-codex").to_string()
}

fn spawn_spec(runtime_id: &str, provider_id: &str, base_url: &str, api_key: &str) -> RuntimeSpawnSpec {
    RuntimeSpawnSpec {
        runtime_id: runtime_id.to_string(),
        agent_type: AgentType::Codex,
        provider_id: provider_id.to_string(),
        config_version: compute_config_version(base_url, Some("gpt-5.3-codex"), Some(api_key)),
        executable_path: mock_codex_path(),
        base_url: Some(base_url.to_string()),
        api_key: Some(api_key.to_string()),
        env_overrides: HashMap::new(),
        models: Vec::new(),
    }
}

#[tokio::test]
async fn codex_binary_detection_and_streaming_turn() {
    let bin = detect_codex_binary(Some(&mock_codex_path())).await;
    assert!(bin.found, "mock-codex should be detected: {}", bin.message);
    assert_eq!(bin.version.as_deref(), Some("codex-cli 0.175.0-mock"));

    let adapter = CodexAppServerAdapter::new();
    let mut events = adapter.subscribe_events();

    let handle = adapter
        .start(spawn_spec("rt-basic", "prov-1", "https://api.example.com/v1", "sk-111"))
        .await
        .expect("start mock codex runtime");
    assert!(handle.process_id.is_some());

    let session = adapter
        .create_session(
            "rt-basic",
            CreateSessionReq {
                session_id: "sess-1".into(),
                cwd: "/tmp".into(),
                model: Some("gpt-5.3-codex".into()),
                approval_policy: Some("on-request".into()),
                sandbox_mode: Some("workspace-write".into()),
                developer_instructions: None,
                writable_roots: Vec::new(),
            },
        )
        .await
        .expect("create session");

    let turn = adapter
        .send_turn(
            "rt-basic",
            SendTurnReq {
                session_id: "sess-1".into(),
                native_session_id: session.native_session_id.clone(),
                task_id: "task-1".into(),
                prompt: "say hello".into(),
                model: Some("gpt-5.3-codex".into()),
                reasoning_effort: Some("medium".into()),
                approval_policy: None,
                sandbox_mode: None,
                writable_roots: Vec::new(),
                attachments: Vec::new(),
            },
        )
        .await
        .expect("send turn");
    assert!(turn.native_turn_id.starts_with("turn-mock-"));

    let mut streamed = String::new();
    let mut saw_user_item = false;
    let mut completed = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(200), events.recv()).await {
            match ev {
                AgentEvent::StreamDelta(d) => streamed.push_str(&d.delta),
                AgentEvent::ItemUpsert(item) if item.msg_type == "userMessage" => {
                    saw_user_item = true;
                }
                AgentEvent::TaskStatusChanged { status, .. } => {
                    assert_eq!(status, TaskStatus::Completed);
                    completed = true;
                    break;
                }
                _ => {}
            }
        }
    }

    assert!(completed, "turn should complete");
    assert!(!saw_user_item, "userMessage item notifications must not be echoed as assistant items");
    assert_eq!(streamed, "Hello from mock Codex!");
    let missing_resume = adapter.resume_session("rt-basic", "missing-rollout-id").await;
    assert!(missing_resume.is_err(), "missing rollout resume should return error");
    adapter.stop("rt-basic").await.expect("stop runtime");
}

#[tokio::test]
async fn codex_approval_request_and_decision_roundtrip() {
    let adapter = CodexAppServerAdapter::new();
    let mut events = adapter.subscribe_events();

    adapter
        .start(spawn_spec("rt-appr", "prov-1", "https://api.example.com/v1", "sk-111"))
        .await
        .expect("start runtime");

    let session = adapter
        .create_session(
            "rt-appr",
            CreateSessionReq {
                session_id: "sess-appr".into(),
                cwd: "/tmp".into(),
                model: None,
                approval_policy: Some("on-request".into()),
                sandbox_mode: Some("workspace-write".into()),
                developer_instructions: None,
                writable_roots: Vec::new(),
            },
        )
        .await
        .expect("create session");

    adapter
        .send_turn(
            "rt-appr",
            SendTurnReq {
                session_id: "sess-appr".into(),
                native_session_id: session.native_session_id,
                task_id: "task-appr".into(),
                prompt: "[APPROVAL] clean cache".into(),
                model: None,
                reasoning_effort: None,
                approval_policy: None,
                sandbox_mode: None,
                writable_roots: Vec::new(),
                attachments: Vec::new(),
            },
        )
        .await
        .expect("send turn");

    let mut saw_approval = false;
    let mut output = String::new();
    let mut completed = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);

    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(200), events.recv()).await {
            match ev {
                AgentEvent::ApprovalRequested(req) => {
                    saw_approval = true;
                    assert_eq!(req.runtime_id, "rt-appr");
                    adapter
                        .respond_approval(
                            &req.runtime_id,
                            ApprovalDecision {
                                approval_id: req.approval_id,
                                decision: ApprovalDecisionKind::Accept,
                            },
                        )
                        .await
                        .expect("respond approval");
                }
                AgentEvent::StreamDelta(d) => output.push_str(&d.delta),
                AgentEvent::TaskStatusChanged { status, .. } => {
                    assert_eq!(status, TaskStatus::Completed);
                    completed = true;
                    break;
                }
                _ => {}
            }
        }
    }

    assert!(saw_approval, "should receive approval request from server");
    assert!(completed, "turn should finish after approval");
    assert_eq!(output, "approval=accept");
    adapter.stop("rt-appr").await.unwrap();
}

#[tokio::test]
async fn codex_interrupt_slow_turn() {
    let adapter = CodexAppServerAdapter::new();
    let mut events = adapter.subscribe_events();

    adapter
        .start(spawn_spec("rt-slow", "prov-1", "https://api.example.com/v1", "sk-111"))
        .await
        .expect("start runtime");

    let session = adapter
        .create_session(
            "rt-slow",
            CreateSessionReq {
                session_id: "sess-slow".into(),
                cwd: "/tmp".into(),
                model: None,
                approval_policy: None,
                sandbox_mode: None,
                developer_instructions: None,
                writable_roots: Vec::new(),
            },
        )
        .await
        .expect("create session");

    let turn = adapter
        .send_turn(
            "rt-slow",
            SendTurnReq {
                session_id: "sess-slow".into(),
                native_session_id: session.native_session_id,
                task_id: "task-slow".into(),
                prompt: "[SLOW] stream lots of chunks".into(),
                model: None,
                reasoning_effort: None,
                approval_policy: None,
                sandbox_mode: None,
                writable_roots: Vec::new(),
                attachments: Vec::new(),
            },
        )
        .await
        .expect("send slow turn");

    // Wait for first delta, then interrupt.
    let mut interrupted = false;
    let mut sent_interrupt = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(200), events.recv()).await {
            match ev {
                AgentEvent::StreamDelta(_) if !sent_interrupt => {
                    sent_interrupt = true;
                    adapter
                        .interrupt_turn("rt-slow", &turn.native_turn_id)
                        .await
                        .expect("interrupt turn");
                }
                AgentEvent::TaskStatusChanged { status, .. } => {
                    if status == TaskStatus::Interrupted {
                        interrupted = true;
                        break;
                    }
                }
                _ => {}
            }
        }
    }

    assert!(interrupted, "slow turn should end with Interrupted status");
    adapter.stop("rt-slow").await.unwrap();
}

#[tokio::test]
async fn multi_runtime_provider_isolation_and_crash_containment() {
    let adapter = CodexAppServerAdapter::new();
    let mut events = adapter.subscribe_events();

    adapter
        .start(spawn_spec("rt-a", "prov-a", "https://provider-a.local/v1", "sk-aaaa"))
        .await
        .expect("start rt-a");
    adapter
        .start(spawn_spec("rt-b", "prov-b", "https://provider-b.local/v1", "sk-bbbbbbbb"))
        .await
        .expect("start rt-b");

    let sess_a = adapter
        .create_session(
            "rt-a",
            CreateSessionReq {
                session_id: "sa".into(),
                cwd: "/tmp".into(),
                model: None,
                approval_policy: None,
                sandbox_mode: None,
                developer_instructions: None,
                writable_roots: Vec::new(),
            },
        )
        .await
        .expect("create sess_a");
    let sess_b = adapter
        .create_session(
            "rt-b",
            CreateSessionReq {
                session_id: "sb".into(),
                cwd: "/tmp".into(),
                model: None,
                approval_policy: None,
                sandbox_mode: None,
                developer_instructions: None,
                writable_roots: Vec::new(),
            },
        )
        .await
        .expect("create sess_b");

    // Verify each runtime sees only its own provider env (no key/base_url leakage).
    adapter
        .send_turn(
            "rt-a",
            SendTurnReq {
                session_id: "sa".into(),
                native_session_id: sess_a.native_session_id.clone(),
                task_id: "ta".into(),
                prompt: "[ENV]".into(),
                model: None,
                reasoning_effort: None,
                approval_policy: None,
                sandbox_mode: None,
                writable_roots: Vec::new(),
                attachments: Vec::new(),
            },
        )
        .await
        .unwrap();
    adapter
        .send_turn(
            "rt-b",
            SendTurnReq {
                session_id: "sb".into(),
                native_session_id: sess_b.native_session_id.clone(),
                task_id: "tb".into(),
                prompt: "[ENV]".into(),
                model: None,
                reasoning_effort: None,
                approval_policy: None,
                sandbox_mode: None,
                writable_roots: Vec::new(),
                attachments: Vec::new(),
            },
        )
        .await
        .unwrap();

    let mut env_outputs = HashMap::<String, String>::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while env_outputs.len() < 2 && tokio::time::Instant::now() < deadline {
        if let Ok(Ok(AgentEvent::StreamDelta(d))) =
            tokio::time::timeout(Duration::from_millis(200), events.recv()).await
        {
            env_outputs.entry(d.session_id).or_default().push_str(&d.delta);
        }
    }

    assert_eq!(
        env_outputs.get(&sess_a.native_session_id).map(String::as_str),
        Some("base=https://provider-a.local/v1;key_len=7")
    );
    assert_eq!(
        env_outputs.get(&sess_b.native_session_id).map(String::as_str),
        Some("base=https://provider-b.local/v1;key_len=11")
    );

    // Crash rt-a and verify rt-a transitions to Failed while rt-b continues serving turns cleanly.
    adapter
        .send_turn(
            "rt-a",
            SendTurnReq {
                session_id: "sa".into(),
                native_session_id: sess_a.native_session_id,
                task_id: "ta-crash".into(),
                prompt: "[CRASH]".into(),
                model: None,
                reasoning_effort: None,
                approval_policy: None,
                sandbox_mode: None,
                writable_roots: Vec::new(),
                attachments: Vec::new(),
            },
        )
        .await
        .unwrap();

    let mut saw_rt_a_failed = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(AgentEvent::RuntimeStatusChanged {
            runtime_id, status, ..
        })) = tokio::time::timeout(Duration::from_millis(200), events.recv()).await
        {
            if runtime_id == "rt-a" && status == RuntimeStatus::Failed {
                saw_rt_a_failed = true;
                break;
            }
        }
    }
    assert!(saw_rt_a_failed, "crashed runtime should emit Failed status");

    // rt-b must still work normally.
    let turn_b2 = adapter
        .send_turn(
            "rt-b",
            SendTurnReq {
                session_id: "sb".into(),
                native_session_id: sess_b.native_session_id,
                task_id: "tb-2".into(),
                prompt: "still alive".into(),
                model: None,
                reasoning_effort: None,
                approval_policy: None,
                sandbox_mode: None,
                writable_roots: Vec::new(),
                attachments: Vec::new(),
            },
        )
        .await;
    assert!(turn_b2.is_ok(), "rt-b must stay healthy after rt-a crashes");

    adapter.stop("rt-b").await.unwrap();
}

#[test]
fn ccswitch_sqlite_and_json_readonly_loading_and_version_bump() {
    let env = TestEnv::new();
    let sqlite_dir = env.create_ccswitch_sqlite(&[
        ("p1", "OpenRouter", "https://openrouter.ai/api/v1", "gpt-5.3-codex", "sk-or-1", true),
        ("p2", "Relay", "https://relay.example.com/v1", "gpt-5.3-codex", "sk-rel-2", false),
    ]);

    let loaded = load_ccswitch_from_dir(&sqlite_dir);
    assert!(loaded.status.installed);
    assert_eq!(loaded.status.source_format.as_deref(), Some("sqlite"));
    assert_eq!(loaded.records.len(), 2);
    assert_eq!(loaded.records[0].provider.id, "ccswitch:p1");
    assert!(loaded.records[0].is_current);
    assert_eq!(loaded.records[0].api_key.as_deref(), Some("sk-or-1"));
    assert_eq!(loaded.records[1].provider.base_url, "https://relay.example.com/v1");

    let v1 = loaded.records[0].provider.config_version.clone();
    let v2 = compute_config_version("https://openrouter.ai/api/v1", Some("gpt-5.3-codex"), Some("sk-or-rotated"));
    assert_ne!(v1, v2, "rotating key should bump config_version for runtime isolation");

    let json_dir = env.create_ccswitch_json("legacy-1", "https://legacy.example.com/v1", "sk-leg-1");
    let loaded_json = load_ccswitch_from_dir(&json_dir);
    assert!(loaded_json.status.installed);
    assert_eq!(loaded_json.status.source_format.as_deref(), Some("json"));
    assert_eq!(loaded_json.records.len(), 1);
    assert_eq!(loaded_json.records[0].provider.name, "Legacy JSON Provider");
}

#[tokio::test]
async fn git_baseline_isolation_and_structured_diff() {
    let env = TestEnv::new();
    let repo = env.init_git_repo("demo-repo");

    // Pre-existing user edit before Agent task starts
    std::fs::write(
        repo.join("README.md"),
        "# Orbit Test Repo\nuser pre-existing line\nline 3\n",
    )
    .unwrap();

    // Snapshot baseline before Agent modifies files
    let baseline = TaskBaseline::snapshot_files(&repo, &["README.md".into(), "main.rs".into()])
        .expect("capture baseline");
    let user_pre_edit = baseline.file_contents.get("README.md").unwrap().clone();

    // Agent modifies main.rs and appends a line to README.md
    std::fs::write(
        repo.join("README.md"),
        "# Orbit Test Repo\nuser pre-existing line\nline 3\nagent added line\n",
    )
    .unwrap();
    std::fs::write(
        repo.join("main.rs"),
        "fn main() {\n    println!(\"v2\");\n}\n",
    )
    .unwrap();

    let status = list_git_status(&repo).await.expect("git status");
    assert_eq!(status.len(), 2);

    // Task-isolated diff against baseline only shows the single Agent line on README.md
    let readme_now = std::fs::read_to_string(repo.join("README.md")).unwrap();
    let task_diff = compute_structured_diff("README.md", &user_pre_edit, &readme_now);
    assert_eq!(task_diff.additions, 1);
    assert_eq!(task_diff.deletions, 0);

    // Full git diff against HEAD for main.rs
    let main_head = git_show_head_file(&repo, "main.rs").await.unwrap();
    let main_now = std::fs::read_to_string(repo.join("main.rs")).unwrap();
    let main_diff = compute_structured_diff("main.rs", &main_head, &main_now);
    assert_eq!(main_diff.additions, 1);
    assert_eq!(main_diff.deletions, 1);
}

#[test]
fn storage_persistence_archiving_and_thousand_message_pagination() {
    let env = TestEnv::new();
    let ws = env.db.add_workspace("Orbit", "/tmp/orbit-proj").unwrap();
    let sess = env
        .db
        .create_session(&ws.id, "Long Session", AgentType::Codex, None, None, None)
        .unwrap();

    for i in 1..=1000 {
        env.db
            .append_message(
                &sess.id,
                None,
                None,
                if i % 2 == 0 { "assistant" } else { "user" },
                "text",
                json!({ "text": format!("message #{i}") }),
            )
            .unwrap();
    }

    // Custom provider persistence across DB reopen
    env.db
        .upsert_custom_provider(&Provider {
            id: "custom:p1".into(),
            name: "My Proxy".into(),
            source: ProviderSource::Custom,
            agent_type: AgentType::Codex,
            base_url: "https://myproxy.local/v1".into(),
            credential_ref: Some("orbit:provider:custom:p1".into()),
            has_credential: true,
            default_model: Some("gpt-5.3-codex".into()),
            models: Vec::new(),
            icon: None,
            icon_color: None,
            config_version: "abc123def456".into(),
            enabled: true,
            updated_at: 100,
        })
        .unwrap();

    // Reopen DB from disk to verify persistence
    let reopened = env.reopen_db();
    assert_eq!(reopened.list_workspaces().unwrap().len(), 1);
    assert_eq!(reopened.list_custom_providers().unwrap().len(), 1);

    // Cursor pagination over 1000 messages
    let page1 = reopened.list_messages(&sess.id, None, 200).unwrap();
    assert_eq!(page1.len(), 200);
    assert_eq!(page1.first().unwrap().seq, 1);
    assert_eq!(page1.last().unwrap().seq, 200);

    let page2 = reopened.list_messages(&sess.id, Some(200), 200).unwrap();
    assert_eq!(page2.len(), 200);
    assert_eq!(page2.first().unwrap().seq, 201);
    assert_eq!(page2.last().unwrap().seq, 400);

    // Archive hides session from default list, still visible when include_archived=true
    reopened.archive_session(&sess.id, true).unwrap();
    assert_eq!(reopened.list_sessions(&ws.id, false).unwrap().len(), 0);
    assert_eq!(reopened.list_sessions(&ws.id, true).unwrap().len(), 1);
}

#[tokio::test]
async fn session_tools_attach_to_new_and_resumed_threads_without_a_classifier_turn() {
    let adapter = CodexAppServerAdapter::new();
    let mut spec = spawn_spec("rt-session-tools", "prov-1", "https://api.example.com/v1", "sk-test");
    let url = "http://127.0.0.1:18421/mcp/test-scope";
    spec.env_overrides.insert("MOCK_MCP_URL".into(), url.into());
    adapter.start(spec).await.unwrap();
    let config = json!({"mcp_servers.orbit_sessions": {"url": url, "enabled": true}});
    adapter.configure_session_tools("rt-session-tools", "orbit-session", config.clone()).await.unwrap();
    let native = adapter.create_session("rt-session-tools", CreateSessionReq {
        session_id: "orbit-session".into(), cwd: "/tmp".into(), model: None,
        approval_policy: Some("on-request".into()), sandbox_mode: Some("workspace-write".into()), developer_instructions: Some("Use Orbit tools for session management".into()), writable_roots: vec![],
    }).await.unwrap();
    adapter.configure_session_tools("rt-session-tools", &native.native_session_id, config).await.unwrap();
    let resumed = adapter.resume_session_with_options("rt-session-tools", &native.native_session_id, Some("same-session tools".into()), vec![]).await.unwrap();
    assert_eq!(resumed.native_session_id, native.native_session_id);
    let mut events = adapter.subscribe_events();
    adapter.send_turn("rt-session-tools", SendTurnReq {
        session_id: "orbit-session".into(), native_session_id: native.native_session_id, task_id: "one-turn".into(),
        prompt: "[ONE_MODEL_TURN] 普通消息".into(), model: None, reasoning_effort: None,
        approval_policy: None, sandbox_mode: None, writable_roots: vec![], attachments: vec![],
    }).await.unwrap();
    loop {
        let event = tokio::time::timeout(Duration::from_secs(5), events.recv()).await.unwrap().unwrap();
        if let AgentEvent::TaskStatusChanged { status, .. } = event {
            assert_eq!(status, TaskStatus::Completed);
            break;
        }
    }
    adapter.stop("rt-session-tools").await.unwrap();
}

#[tokio::test]
async fn provider_switch_recovers_from_thread_writer_conflict() {
    let env = TestEnv::new();
    let lock_dir = env.root.path().join("writers");
    std::fs::create_dir_all(&lock_dir).unwrap();
    let adapter = CodexAppServerAdapter::new();
    for runtime in ["writer-a", "writer-b"] {
        let mut spec = spawn_spec(runtime, runtime, "https://api.example.com/v1", "sk-test");
        spec.env_overrides.insert("MOCK_WRITER_DIR".into(), lock_dir.to_string_lossy().into());
        adapter.start(spec).await.unwrap();
    }
    let mut native = adapter.create_session("writer-a", CreateSessionReq {
        session_id: "writer-session".into(), cwd: "/tmp".into(), model: None,
        approval_policy: None, sandbox_mode: None, developer_instructions: None,
        writable_roots: vec![],
    }).await.unwrap();
    for runtime in ["writer-b", "writer-a", "writer-b"] {
        let resumed = adapter.resume_session(runtime, &native.native_session_id).await
            .expect("switching provider must recover from writer ownership without discarding history");
        assert_ne!(resumed.native_session_id, native.native_session_id);
        // The replacement is now attached; repeating resume must not fork again.
        let attached = adapter.resume_session(runtime, &resumed.native_session_id).await.unwrap();
        assert_eq!(attached.native_session_id, resumed.native_session_id);
        let mut events = adapter.subscribe_events();
        let task_id = format!("continued-{}", resumed.native_session_id);
        let turn = adapter.send_turn(runtime, SendTurnReq {
            session_id: "writer-session".into(), native_session_id: resumed.native_session_id.clone(),
            task_id: task_id.clone(), prompt: "continue queued message".into(), model: None,
            reasoning_effort: None, approval_policy: None, sandbox_mode: None,
            writable_roots: vec![], attachments: vec![],
        }).await.unwrap();
        loop {
            let event = tokio::time::timeout(Duration::from_secs(5), events.recv()).await.unwrap().unwrap();
            if let AgentEvent::TaskStatusChanged { task_id: completed_task, status, .. } = event {
                if completed_task == turn.native_turn_id {
                    assert_eq!(status, TaskStatus::Completed);
                    break;
                }
            }
        }
        native.native_session_id = resumed.native_session_id;
    }
    for runtime in ["writer-a", "writer-b"] { adapter.stop(runtime).await.unwrap(); }
}
