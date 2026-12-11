//! Deterministic mock `codex` binary for integration tests.
//!
//! Supports:
//! - `mock-codex --version`
//! - `mock-codex app-server --stdio` speaking newline-delimited JSON-RPC 2.0:
//!   - `initialize` / `initialized`
//!   - `thread/start` / `thread/resume`
//!   - `turn/start` (streams deltas; supports `[APPROVAL]`, `[SLOW]`, `[CRASH]`, `[ENV]` markers)
//!   - `turn/interrupt`

use std::io::{self, BufRead, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

fn write_json(stdout: &Arc<Mutex<io::Stdout>>, val: &Value) {
    let mut out = stdout.lock().unwrap();
    let line = serde_json::to_string(val).unwrap();
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
}

/// Codex 只在 `item/completed` 时把助手消息交给 Orbit 落库，增量本身不落库。
fn write_message_completed(
    stdout: &Arc<Mutex<io::Stdout>>,
    thread_id: &str,
    turn_id: &str,
    item_id: &str,
    text: &str,
) {
    write_json(
        stdout,
        &json!({
            "jsonrpc": "2.0",
            "method": "item/completed",
            "params": {
                "threadId": thread_id,
                "turnId": turn_id,
                "item": { "id": item_id, "type": "agentMessage", "text": text }
            }
        }),
    );
}

// Opt-in cross-process writer ownership, matching Codex's rollout lock.
fn writer_path(thread_id: &str) -> Option<std::path::PathBuf> {
    std::env::var("MOCK_WRITER_DIR").ok().map(|dir| std::path::Path::new(&dir).join(thread_id))
}

fn acquire_writer(thread_id: &str) -> bool {
    let Some(path) = writer_path(thread_id) else { return true; };
    let owner = std::process::id().to_string();
    if std::fs::read_to_string(&path).ok().as_deref() == Some(&owner) { return true; }
    match std::fs::OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(mut file) => { file.write_all(owner.as_bytes()).unwrap(); true }
        Err(_) => false,
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--version") {
        println!("codex-cli 0.175.0-mock");
        return;
    }

    let stdin = io::stdin();
    let stdout = Arc::new(Mutex::new(io::stdout()));
    let interrupted = Arc::new(AtomicBool::new(false));
    let approval_waiter: Arc<Mutex<Option<std::sync::mpsc::Sender<String>>>> =
        Arc::new(Mutex::new(None));

    let mut thread_counter = 0u64;
    let mut turn_counter = 0u64;

    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            break;
        };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            continue;
        };

        // Handle response from client to our server-initiated approval request
        if msg.get("method").is_none() {
            if let Some(decision) = msg.pointer("/result/decision").and_then(Value::as_str) {
                if let Some(tx) = approval_waiter.lock().unwrap().take() {
                    let _ = tx.send(decision.to_string());
                }
            }
            continue;
        }

        let id = msg.get("id").cloned();
        let method = msg.get("method").and_then(Value::as_str).unwrap_or_default();
        let params = msg.get("params").cloned().unwrap_or(Value::Null);

        match method {
            "initialize" => {
                if let Some(id) = id {
                    write_json(
                        &stdout,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "serverInfo": { "name": "mock-codex", "version": "0.175.0-mock" } }
                        }),
                    );
                }
                write_json(
                    &stdout,
                    &json!({
                        "jsonrpc": "2.0",
                        "method": "remoteControl/status/changed",
                        "params": { "status": "disabled" }
                    }),
                );
            }
            "initialized" => {
                write_json(
                    &stdout,
                    &json!({
                        "jsonrpc": "2.0",
                        "method": "account/updated",
                        "params": { "authMode": "chatgpt" }
                    }),
                );
            }
            "thread/read" => {
                write_json(&stdout, &json!({"id": id, "result": {"thread": {"id": params["threadId"], "modelProvider": "orbit_session", "cwd": "/tmp"}}}));
            }
            "config/read" => {
                // 后端重启后用 thread/resume 恢复会话时会先读取配置。
                write_json(
                    &stdout,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "config": {
                                "model_provider": "openai",
                                "openai_base_url": "https://api.openai.com/v1"
                            }
                        }
                    }),
                );
            }
            "thread/start" => {
                assert_eq!(params["config"]["features.multi_agent"], true);
                assert_eq!(params["config"]["agents.enabled"], true);
                if let Ok(expected) = std::env::var("MOCK_MCP_URL") {
                    assert_eq!(params["config"]["mcp_servers.orbit_sessions"]["url"], expected);
                    assert!(params.get("dynamicTools").is_none());
                }
                thread_counter += 1;
                let tid = format!("thread-mock-{}-{thread_counter}", std::process::id());
                assert!(acquire_writer(&tid));
                if let Some(id) = id {
                    write_json(
                        &stdout,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "thread": { "id": tid } }
                        }),
                    );
                }
            }
            "thread/resume" => {
                if let Ok(expected) = std::env::var("MOCK_MCP_URL") {
                    assert_eq!(params["config"]["mcp_servers.orbit_sessions"]["url"], expected);
                }
                let tid = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .unwrap_or("thread-mock-resumed");
                if let Some(id) = id {
                    if !acquire_writer(tid) {
                        write_json(&stdout, &json!({"id": id, "error": {
                            "code": -32600, "message": format!("thread {tid} already has an active writer")
                        }}));
                    } else if tid.starts_with("missing-") {
                        write_json(
                            &stdout,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": { "code": -32600, "message": format!("no rollout found for thread id {tid}") }
                            }),
                        );
                    } else {
                        write_json(
                            &stdout,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": { "thread": { "id": tid } }
                            }),
                        );
                    }
                }
            }
            "thread/fork" => {
                let source = params["threadId"].as_str().unwrap();
                assert!(writer_path(source).is_none_or(|path| path.exists()));
                thread_counter += 1;
                let tid = format!("thread-mock-{}-{thread_counter}", std::process::id());
                assert!(acquire_writer(&tid));
                write_json(&stdout, &json!({"id": id, "result": {"thread": {"id": tid}}}));
            }
            "turn/interrupt" => {
                let has_thread = params.get("threadId").and_then(Value::as_str).is_some();
                interrupted.store(true, Ordering::SeqCst);
                if let Some(id) = id {
                    if !has_thread {
                        write_json(
                            &stdout,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": { "code": -32602, "message": "missing threadId in turn/interrupt" }
                            }),
                        );
                    } else {
                        write_json(
                            &stdout,
                            &json!({ "jsonrpc": "2.0", "id": id, "result": { "ok": true } }),
                        );
                    }
                }
            }
            "turn/start" => {
                turn_counter += 1;
                if params.pointer("/input/0/text").and_then(Value::as_str).is_some_and(|p| p.contains("[ONE_MODEL_TURN]")) {
                    assert_eq!(turn_counter, 1, "normal chat must not run a classifier turn first");
                }
                interrupted.store(false, Ordering::SeqCst);
                let thread_id = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .unwrap_or("thread-mock-1")
                    .to_string();
                let turn_id = format!("turn-mock-{}-{turn_counter}", std::process::id());
                let prompt = params
                    .pointer("/input/0/text")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();

                if let Some(id) = id {
                    write_json(
                        &stdout,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "turn": { "id": turn_id } }
                        }),
                    );
                }

                if prompt.contains("[CRASH]") {
                    std::process::exit(42);
                }

                let out_ref = stdout.clone();
                let interrupted_ref = interrupted.clone();
                let waiter_ref = approval_waiter.clone();
                std::thread::spawn(move || {
                    let item_id = format!("item-{turn_id}");
                    write_json(
                        &out_ref,
                        &json!({
                            "jsonrpc": "2.0",
                            "method": "item/started",
                            "params": {
                                "threadId": thread_id,
                                "turnId": turn_id,
                                "item": { "id": format!("user-{turn_id}"), "type": "userMessage", "content": [] }
                            }
                        }),
                    );

                    if prompt.contains("[ENV]") {
                        let base = std::env::var("OPENAI_BASE_URL").unwrap_or_default();
                        let key_len = std::env::var("OPENAI_API_KEY")
                            .map(|k| k.len())
                            .unwrap_or(0);
                        let text = format!("base={base};key_len={key_len}");
                        write_json(
                            &out_ref,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "item/agentMessage/delta",
                                "params": {
                                    "threadId": thread_id,
                                    "turnId": turn_id,
                                    "itemId": item_id,
                                    "delta": text
                                }
                            }),
                        );
                        write_message_completed(&out_ref, &thread_id, &turn_id, &item_id, &text);
                        write_json(
                            &out_ref,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "turn/completed",
                                "params": {
                                    "threadId": thread_id,
                                    "turnId": turn_id,
                                    "turn": { "status": "completed" }
                                }
                            }),
                        );
                        return;
                    }

                    if prompt.contains("[APPROVAL]") {
                        let command = prompt
                            .split("[APPROVAL]")
                            .nth(1)
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                            .unwrap_or("rm -rf ./tmp-cache")
                            .to_string();
                        let (tx, rx) = std::sync::mpsc::channel::<String>();
                        *waiter_ref.lock().unwrap() = Some(tx);
                        write_json(
                            &out_ref,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": 9001,
                                "method": "item/commandExecution/requestApproval",
                                "params": {
                                    "threadId": thread_id,
                                    "turnId": turn_id,
                                    "command": command,
                                    "reason": "Need permission to run cleanup command"
                                }
                            }),
                        );
                        let mut decision = "timeout".to_string();
                        loop {
                            if interrupted_ref.load(Ordering::SeqCst) {
                                write_json(
                                    &out_ref,
                                    &json!({
                                        "jsonrpc": "2.0",
                                        "method": "turn/completed",
                                        "params": {
                                            "threadId": thread_id,
                                            "turnId": turn_id,
                                            "turn": { "status": "interrupted" }
                                        }
                                    }),
                                );
                                return;
                            }
                            match rx.recv_timeout(Duration::from_millis(100)) {
                                Ok(value) => {
                                    decision = value;
                                    break;
                                }
                                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                            }
                        }
                        let text = format!("approval={decision}");
                        write_json(
                            &out_ref,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "item/agentMessage/delta",
                                "params": {
                                    "threadId": thread_id,
                                    "turnId": turn_id,
                                    "itemId": item_id,
                                    "delta": text
                                }
                            }),
                        );
                        write_message_completed(&out_ref, &thread_id, &turn_id, &item_id, &text);
                        write_json(
                            &out_ref,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "turn/completed",
                                "params": {
                                    "threadId": thread_id,
                                    "turnId": turn_id,
                                    "turn": { "status": "completed" }
                                }
                            }),
                        );
                        return;
                    }

                    let mut full_text = String::new();
                    if prompt.contains("[SLOW]") {
                        for i in 0..40 {
                            if interrupted_ref.load(Ordering::SeqCst) {
                                write_json(
                                    &out_ref,
                                    &json!({
                                        "jsonrpc": "2.0",
                                        "method": "turn/completed",
                                        "params": {
                                            "threadId": thread_id,
                                            "turnId": turn_id,
                                            "turn": { "status": "interrupted" }
                                        }
                                    }),
                                );
                                return;
                            }
                            let chunk = format!("chunk-{i} ");
                            full_text.push_str(&chunk);
                            write_json(
                                &out_ref,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "method": "item/agentMessage/delta",
                                    "params": {
                                        "threadId": thread_id,
                                        "turnId": turn_id,
                                        "itemId": item_id,
                                        "delta": chunk
                                    }
                                }),
                            );
                            std::thread::sleep(Duration::from_millis(25));
                        }
                    } else if prompt.contains("[REPLY]") {
                        full_text = prompt
                            .split("[REPLY]")
                            .nth(1)
                            .unwrap_or_default()
                            .trim()
                            .to_string();
                        write_json(
                            &out_ref,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "item/agentMessage/delta",
                                "params": {
                                    "threadId": thread_id,
                                    "turnId": turn_id,
                                    "itemId": item_id,
                                    "delta": full_text
                                }
                            }),
                        );
                    } else if prompt.contains("[MARKDOWN]") {
                        for chunk in [
                            "## 诊断结果\n\n",
                            "Orbit 架构运行正常。\n\n",
                            "```ts\n",
                            "const orbit_ready = true;\n",
                            "```\n",
                        ] {
                            full_text.push_str(chunk);
                            write_json(
                                &out_ref,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "method": "item/agentMessage/delta",
                                    "params": {
                                        "threadId": thread_id,
                                        "turnId": turn_id,
                                        "itemId": item_id,
                                        "delta": chunk
                                    }
                                }),
                            );
                            std::thread::sleep(Duration::from_millis(15));
                        }
                    } else {
                        if prompt.contains("[DELAY]") {
                            std::thread::sleep(Duration::from_millis(1500));
                        }
                        for chunk in ["Hello ", "from ", "mock Codex!"] {
                            full_text.push_str(chunk);
                            write_json(
                                &out_ref,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "method": "item/agentMessage/delta",
                                    "params": {
                                        "threadId": thread_id,
                                        "turnId": turn_id,
                                        "itemId": item_id,
                                        "delta": chunk
                                    }
                                }),
                            );
                        }
                    }

                    write_message_completed(&out_ref, &thread_id, &turn_id, &item_id, &full_text);
                    write_json(
                        &out_ref,
                        &json!({
                            "jsonrpc": "2.0",
                            "method": "turn/completed",
                            "params": {
                                "threadId": thread_id,
                                "turnId": turn_id,
                                "turn": { "status": "completed" }
                            }
                        }),
                    );
                });
            }
            _ => {
                if let Some(id) = id {
                    write_json(
                        &stdout,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32601, "message": format!("method not found: {method}") }
                        }),
                    );
                }
            }
        }
    }
}
