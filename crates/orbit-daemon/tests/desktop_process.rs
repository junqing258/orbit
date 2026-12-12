//! Desktop-sidecar protocol tests. These spawn the real `orbit-daemon` binary
//! and drive it over stdin/stdout plus real loopback HTTP/WebSocket connections.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::Duration;

use serde_json::Value;
use tempfile::TempDir;

const BOOTSTRAP_VERSION: u32 = 1;

struct Sidecar {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<std::process::ChildStdout>,
    stderr: Option<std::process::ChildStderr>,
}

impl Sidecar {
    fn spawn(data_dir: &TempDir) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_orbit-daemon"))
            .args(["--desktop-sidecar", "--data-dir"])
            .arg(data_dir.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn orbit-daemon desktop sidecar");
        let stdin = child.stdin.take();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        let stderr = child.stderr.take();
        Self {
            child,
            stdin,
            stdout,
            stderr,
        }
    }

    fn write_bootstrap(&mut self, frame: &str) {
        let stdin = self.stdin.as_mut().expect("sidecar stdin");
        stdin.write_all(frame.as_bytes()).unwrap();
        stdin.write_all(b"\n").unwrap();
        stdin.flush().unwrap();
    }

    fn write_token(&mut self, token: &str) {
        self.write_bootstrap(&format!(
            "{{\"version\":{BOOTSTRAP_VERSION},\"token\":\"{token}\"}}"
        ));
    }

    fn read_line(&mut self) -> Option<String> {
        let mut line = String::new();
        match self.stdout.read_line(&mut line) {
            Ok(0) => None,
            Ok(_) => Some(line.trim_end().to_string()),
            Err(error) => panic!("read sidecar stdout failed: {error}"),
        }
    }

    fn close_stdin(&mut self) {
        self.stdin.take();
    }

    fn wait_for_exit(mut self) -> (std::process::ExitStatus, String) {
        let stderr = self.stderr.take().map(|stderr| {
            let mut reader = BufReader::new(stderr);
            let mut output = String::new();
            let _ = std::io::Read::read_to_string(&mut reader, &mut output);
            output
        });
        let status = self.child.wait().expect("wait for sidecar");
        (status, stderr.unwrap_or_default())
    }
}

fn parse_ready(line: &str) -> Value {
    let ready: Value = serde_json::from_str(line).expect("ready line is JSON");
    assert_eq!(ready["type"], "ready", "{ready}");
    assert_eq!(ready["version"], BOOTSTRAP_VERSION, "{ready}");
    let url = ready["url"].as_str().expect("ready url");
    assert!(url.starts_with("http://127.0.0.1:"), "{ready}");
    ready
}

#[test]
fn desktop_sidecar_rejects_invalid_bootstrap() {
    let data_dir = TempDir::new().unwrap();

    let mut invalid_json = Sidecar::spawn(&data_dir);
    invalid_json.write_bootstrap("not-json");
    assert!(invalid_json.read_line().is_none());
    let (status, stderr) = invalid_json.wait_for_exit();
    assert!(!status.success());
    assert!(stderr.contains("启动帧"), "{stderr}");

    let mut wrong_version = Sidecar::spawn(&data_dir);
    wrong_version.write_bootstrap("{\"version\":2,\"token\":\"abc\"}");
    assert!(wrong_version.read_line().is_none());
    let (status, stderr) = wrong_version.wait_for_exit();
    assert!(!status.success());
    assert!(stderr.contains("版本"), "{stderr}");

    let mut empty_token = Sidecar::spawn(&data_dir);
    empty_token.write_bootstrap("{\"version\":1,\"token\":\"\"}");
    assert!(empty_token.read_line().is_none());
    let (status, stderr) = empty_token.wait_for_exit();
    assert!(!status.success());
    assert!(stderr.contains("令牌"), "{stderr}");

    let mut oversized = Sidecar::spawn(&data_dir);
    let large = format!(
        "{{\"version\":1,\"token\":\"{}\"}}",
        "x".repeat(16 * 1024)
    );
    oversized.write_bootstrap(&large);
    assert!(oversized.read_line().is_none());
    let (status, stderr) = oversized.wait_for_exit();
    assert!(!status.success());
    assert!(stderr.contains("过大"), "{stderr}");
}

#[test]
fn desktop_sidecar_reports_data_lock_conflict() {
    let data_dir = TempDir::new().unwrap();

    let mut first = Sidecar::spawn(&data_dir);
    first.write_token("lock-token");
    parse_ready(&first.read_line().expect("first sidecar ready"));

    let mut second = Sidecar::spawn(&data_dir);
    second.write_token("lock-token");
    assert!(second.read_line().is_none());
    let (status, stderr) = second.wait_for_exit();
    assert!(!status.success());
    assert!(stderr.contains("另一个 Orbit 后端"), "{stderr}");

    first.close_stdin();
    let (status, _) = first.wait_for_exit();
    assert!(status.success());

    let mut restarted = Sidecar::spawn(&data_dir);
    restarted.write_token("lock-token");
    parse_ready(&restarted.read_line().expect("restarted sidecar ready"));
    restarted.close_stdin();
    let (status, _) = restarted.wait_for_exit();
    assert!(status.success());
}

#[tokio::test]
async fn desktop_sidecar_ready_and_parent_eof() {
    let data_dir = TempDir::new().unwrap();
    let token = "desktop-sidecar-token";

    let mut sidecar = Sidecar::spawn(&data_dir);
    sidecar.write_token(token);
    let ready = parse_ready(&sidecar.read_line().expect("ready line"));
    let url = ready["url"].as_str().unwrap().to_string();
    assert!(
        !ready.to_string().contains(token),
        "token must not appear on stdout: {ready}"
    );

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let ok = client
        .post(format!("{url}/rpc"))
        .bearer_auth(token)
        .json(&serde_json::json!({ "cmd": "workspace_list", "args": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok.status(), reqwest::StatusCode::OK);
    let body: Value = ok.json().await.unwrap();
    assert_eq!(body["ok"], true, "{body}");

    let unauthorized = client
        .post(format!("{url}/rpc"))
        .bearer_auth("wrong-token")
        .json(&serde_json::json!({ "cmd": "workspace_list", "args": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauthorized.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Desktop mode keeps an empty Origin allow-list: Electron main never sends
    // an Origin header, and any page origin is rejected.
    let bad_origin = client
        .post(format!("{url}/rpc"))
        .bearer_auth(token)
        .header(reqwest::header::ORIGIN, "http://localhost:1420")
        .json(&serde_json::json!({ "cmd": "workspace_list", "args": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_origin.status(), reqwest::StatusCode::FORBIDDEN);

    // Test-only routes stay closed even with a valid token.
    let test_route = client
        .get(format!("{url}/test/commands"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(test_route.status(), reqwest::StatusCode::NOT_FOUND);

    sidecar.close_stdin();
    let (status, stderr) = tokio::task::spawn_blocking(move || sidecar.wait_for_exit())
        .await
        .unwrap();
    assert!(status.success(), "sidecar did not exit cleanly: {stderr}");
    assert!(!stderr.contains(token), "token leaked to stderr: {stderr}");

    // The data directory lock is released on EOF, so a fresh sidecar can reuse it.
    let mut restarted = Sidecar::spawn(&data_dir);
    restarted.write_token(token);
    parse_ready(&restarted.read_line().expect("restarted ready"));
    restarted.close_stdin();
    let (status, _) = tokio::task::spawn_blocking(move || restarted.wait_for_exit())
        .await
        .unwrap();
    assert!(status.success());
    tokio::time::sleep(Duration::from_millis(10)).await;
}
