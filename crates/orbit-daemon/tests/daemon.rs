use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use orbit_core::ApprovalRequestPayload;
use orbit_daemon::{DaemonConfig, DaemonHandle};
use reqwest::header::{HeaderValue, ACCESS_CONTROL_ALLOW_ORIGIN, HOST, ORIGIN};
use reqwest::StatusCode;
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::ORIGIN as WS_ORIGIN;
use tokio_tungstenite::tungstenite::Message;

const ORIGIN_URL: &str = "http://127.0.0.1:1420";

async fn start(data_dir: &TempDir) -> DaemonHandle {
    DaemonHandle::start(DaemonConfig {
        port: 0,
        token: "integration-token".into(),
        allowed_origins: vec![ORIGIN_URL.into()],
        data_dir: Some(data_dir.path().to_path_buf()),
        test_api: true,
        desktop_sidecar: false,
        fallback_credentials: false,
    })
    .await
    .unwrap()
}

fn http_client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

async fn rpc(daemon: &DaemonHandle, cmd: &str, args: Value) -> (StatusCode, Value) {
    let response = http_client()
        .post(format!("{}/rpc", daemon.url()))
        .bearer_auth(daemon.token())
        .header(ORIGIN, ORIGIN_URL)
        .json(&json!({ "cmd": cmd, "args": args }))
        .send()
        .await
        .unwrap();
    let status = response.status();
    let body = response.json().await.unwrap();
    (status, body)
}

fn websocket_url(daemon: &DaemonHandle) -> String {
    format!("{}/events", daemon.url().replacen("http", "ws", 1))
}

fn websocket_request(
    daemon: &DaemonHandle,
    origin: &str,
) -> tokio_tungstenite::tungstenite::handshake::client::Request {
    let mut request = websocket_url(daemon).into_client_request().unwrap();
    request
        .headers_mut()
        .insert(WS_ORIGIN, HeaderValue::from_str(origin).unwrap());
    request
}

#[tokio::test]
async fn rpc_enforces_auth_origin_host_and_camel_case_arguments() {
    let data_dir = TempDir::new().unwrap();
    let daemon = start(&data_dir).await;
    let client = http_client();
    let rpc_url = format!("{}/rpc", daemon.url());

    let unauthorized = client
        .post(&rpc_url)
        .json(&json!({ "cmd": "workspace_list", "args": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);

    let bad_origin = client
        .post(&rpc_url)
        .bearer_auth(daemon.token())
        .header(ORIGIN, "https://attacker.invalid")
        .json(&json!({ "cmd": "workspace_list", "args": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_origin.status(), StatusCode::FORBIDDEN);

    let bad_host = client
        .post(&rpc_url)
        .bearer_auth(daemon.token())
        .header(HOST, "attacker.invalid")
        .json(&json!({ "cmd": "workspace_list", "args": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_host.status(), StatusCode::FORBIDDEN);

    let preflight = client
        .request(reqwest::Method::OPTIONS, &rpc_url)
        .header(ORIGIN, ORIGIN_URL)
        .header(reqwest::header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
        .header(
            reqwest::header::ACCESS_CONTROL_REQUEST_HEADERS,
            "authorization,content-type",
        )
        .send()
        .await
        .unwrap();
    assert_eq!(preflight.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        preflight.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN),
        Some(&HeaderValue::from_static(ORIGIN_URL))
    );

    let malformed = client
        .post(&rpc_url)
        .bearer_auth(daemon.token())
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body("{")
        .send()
        .await
        .unwrap();
    assert_eq!(malformed.status(), StatusCode::BAD_REQUEST);

    let workspace_root = data_dir.path().join("workspace");
    std::fs::create_dir(&workspace_root).unwrap();
    let (status, added) = rpc(
        &daemon,
        "workspace_add",
        json!({ "rootPath": workspace_root, "name": "示例项目" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(added["ok"], true);
    assert_eq!(added["data"]["name"], "示例项目");

    let (_, listed) = rpc(&daemon, "workspace_list", json!({})).await;
    assert_eq!(listed["data"].as_array().unwrap().len(), 1);

    let (_, invalid) = rpc(
        &daemon,
        "workspace_rename",
        json!({ "id": added["data"]["id"] }),
    )
    .await;
    assert_eq!(invalid["ok"], false);
    assert!(invalid["error"].as_str().unwrap().starts_with("参数无效"));

    let (_, unknown) = rpc(&daemon, "not_a_command", json!({})).await;
    assert_eq!(unknown["ok"], false);
    assert!(unknown["error"].as_str().unwrap().contains("未知命令"));

    daemon.shutdown().await.unwrap();
}

#[tokio::test]
async fn websocket_requires_first_message_auth_and_streams_sequenced_events() {
    let data_dir = TempDir::new().unwrap();
    let daemon = start(&data_dir).await;

    let rejected =
        tokio_tungstenite::connect_async(websocket_request(&daemon, "https://attacker.invalid"))
            .await;
    assert!(rejected.is_err());

    let (mut wrong_token, _) =
        tokio_tungstenite::connect_async(websocket_request(&daemon, ORIGIN_URL))
            .await
            .unwrap();
    wrong_token
        .send(Message::Text(
            json!({ "token": "wrong" }).to_string().into(),
        ))
        .await
        .unwrap();
    let close = tokio::time::timeout(Duration::from_secs(2), wrong_token.next())
        .await
        .unwrap();
    assert!(matches!(close, Some(Ok(Message::Close(_))) | Some(Err(_))));

    let (mut socket, _) = tokio_tungstenite::connect_async(websocket_request(&daemon, ORIGIN_URL))
        .await
        .unwrap();
    socket
        .send(Message::Text(
            json!({ "token": daemon.token() }).to_string().into(),
        ))
        .await
        .unwrap();
    let ready = socket.next().await.unwrap().unwrap().into_text().unwrap();
    let ready: Value = serde_json::from_str(&ready).unwrap();
    assert_eq!(ready["event"], "stream:ready");

    let approval = ApprovalRequestPayload {
        approval_id: "approval-1".into(),
        runtime_id: "runtime-1".into(),
        session_id: "session-1".into(),
        task_id: "task-1".into(),
        kind: "command".into(),
        summary: "允许执行测试命令".into(),
        detail: json!({ "command": "true" }),
    };
    daemon
        .state()
        .pending_approvals_by_session
        .write()
        .await
        .insert("session-1".into(), vec![approval.clone()]);
    daemon.state().emit("agent:approval_requested", &approval);

    let event = tokio::time::timeout(Duration::from_secs(2), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
        .into_text()
        .unwrap();
    let event: Value = serde_json::from_str(&event).unwrap();
    assert_eq!(event["event"], "agent:approval_requested");
    assert_eq!(event["payload"]["approvalId"], "approval-1");
    assert!(event["seq"].as_u64().unwrap() > ready["seq"].as_u64().unwrap());

    let (_, pending) = rpc(&daemon, "approval_list_pending", json!({})).await;
    assert_eq!(pending["ok"], true);
    assert_eq!(pending["data"][0]["approvalId"], "approval-1");
    assert_eq!(pending["data"][0]["sessionId"], "session-1");

    daemon.shutdown().await.unwrap();
}

#[tokio::test]
async fn file_copy_and_data_directory_lock_work_over_real_rpc() {
    let data_dir = TempDir::new().unwrap();
    let daemon = start(&data_dir).await;
    let source = data_dir.path().join("source.txt");
    let destination = data_dir.path().join("nested").join("copy.txt");
    std::fs::create_dir(destination.parent().unwrap()).unwrap();
    std::fs::write(&source, "copy me").unwrap();

    let (_, copied) = rpc(
        &daemon,
        "file_copy",
        json!({ "path": source, "workspaceId": null, "destinationPath": destination }),
    )
    .await;
    assert_eq!(copied["ok"], true);
    assert_eq!(std::fs::read_to_string(&destination).unwrap(), "copy me");
    assert_eq!(std::fs::read_to_string(&source).unwrap(), "copy me");

    let (_, same_file) = rpc(
        &daemon,
        "file_copy",
        json!({ "path": source, "workspaceId": null, "destinationPath": source }),
    )
    .await;
    assert_eq!(same_file["ok"], false);

    let second = DaemonHandle::start(DaemonConfig {
        port: 0,
        token: "another-token".into(),
        allowed_origins: vec![],
        data_dir: Some(data_dir.path().to_path_buf()),
        test_api: true,
        desktop_sidecar: false,
        fallback_credentials: false,
    })
    .await;
    assert!(second.err().unwrap().contains("另一个 Orbit 后端"));

    daemon.shutdown().await.unwrap();
    let restarted = start(&data_dir).await;
    restarted.shutdown().await.unwrap();
}

#[cfg(unix)]
#[test]
fn standalone_binary_rejects_a_second_instance_and_exits_gracefully() {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};

    let data_dir = TempDir::new().unwrap();
    let binary = env!("CARGO_BIN_EXE_orbit-daemon");
    let mut child = Command::new(binary)
        .args(["--port", "0", "--token", "process-lock-token", "--data-dir"])
        .arg(data_dir.path())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut listening = String::new();
    stdout.read_line(&mut listening).unwrap();
    assert!(listening.contains("listening on"), "{listening}");

    let second = Command::new(binary)
        .args(["--port", "0", "--token", "process-lock-token", "--data-dir"])
        .arg(data_dir.path())
        .output()
        .unwrap();
    assert!(!second.status.success());
    assert!(String::from_utf8_lossy(&second.stderr).contains("另一个 Orbit 后端"));

    let signal = Command::new("kill")
        .args(["-TERM", &child.id().to_string()])
        .status()
        .unwrap();
    assert!(signal.success());
    assert!(child.wait().unwrap().success());
}
