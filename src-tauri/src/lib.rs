use std::sync::Mutex;

use orbit_daemon::{DaemonConfig, DaemonHandle};
use serde_json::json;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use tracing_subscriber::EnvFilter;

/// 内嵌后端句柄。开发模式连接外部 orbit-daemon 时为空。
type SharedDaemon = Mutex<Option<DaemonHandle>>;

/// 开发模式下的外部服务地址；未设置时回退为内嵌服务。
fn daemon_from_env() -> Option<(String, String)> {
    let url = std::env::var("ORBIT_DAEMON_URL").ok()?;
    let token = std::env::var("ORBIT_DAEMON_TOKEN").ok()?;
    let url = url.trim().trim_end_matches('/');
    if url.is_empty() || token.trim().is_empty() {
        return None;
    }
    Some((url.to_string(), token))
}

fn start_embedded_daemon() -> Result<DaemonHandle, String> {
    let mut allowed_origins = Vec::new();
    if cfg!(debug_assertions) {
        // `pnpm dev` / Playwright 在浏览器里直连后端时使用这两个来源。
        allowed_origins.push("http://localhost:1420".to_string());
        allowed_origins.push("http://127.0.0.1:1420".to_string());
    }
    tauri::async_runtime::block_on(DaemonHandle::start(DaemonConfig {
        port: 0,
        token: String::new(),
        allowed_origins,
        data_dir: None,
        test_api: false,
        desktop_sidecar: false,
        fallback_credentials: false,
    }))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .try_init();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            app.manage(SharedDaemon::default());

            let (url, token) = match daemon_from_env() {
                Some(connection) => connection,
                None => {
                    let daemon = start_embedded_daemon()
                        .map_err(std::io::Error::other)?;
                    let connection = (
                        daemon.url().to_string(),
                        daemon.token().to_string(),
                    );
                    *app.state::<SharedDaemon>()
                        .lock()
                        .expect("daemon state poisoned") = Some(daemon);
                    connection
                }
            };

            let connection = serde_json::to_string(&json!({ "url": url, "token": token }))
                .expect("serialize daemon connection");
            let script = format!("window.__ORBIT_DAEMON__ = {connection};");

            let mut window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
                .title("Orbit — Coding Agent Workbench")
                .inner_size(1360.0, 860.0)
                .min_inner_size(960.0, 640.0)
                .resizable(true)
                .decorations(true)
                .initialization_script(script);
            #[cfg(target_os = "macos")]
            {
                window = window
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true)
                    .traffic_light_position(tauri::LogicalPosition::new(16.0, 20.0));
            }
            window.build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Orbit desktop application")
        .run(move |app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                let daemon = app_handle
                    .try_state::<SharedDaemon>()
                    .and_then(|state| state.lock().expect("daemon state poisoned").take());
                if let Some(daemon) = daemon {
                    let _ = tauri::async_runtime::block_on(daemon.shutdown());
                }
            }
        });
}
