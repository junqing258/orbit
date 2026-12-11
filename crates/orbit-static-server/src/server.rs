use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::Request;
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use http::{header, HeaderValue, StatusCode};
use percent_encoding::percent_decode_str;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tower_http::services::ServeDir;
use tower_http::set_header::SetResponseHeaderLayer;
use tracing::info;

use crate::StaticServerError;

pub struct RunningServer {
    pub bound_addr: SocketAddr,
    pub root_dir: PathBuf,
    shutdown_tx: Option<oneshot::Sender<()>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl RunningServer {
    pub async fn start(
        root_dir: PathBuf,
        bind_lan: bool,
        preferred_port: u16,
    ) -> Result<Self, StaticServerError> {
        std::fs::create_dir_all(&root_dir)?;
        let canonical_root = Arc::new(root_dir.canonicalize()?);
        let bind_ip = if bind_lan {
            IpAddr::V4(Ipv4Addr::UNSPECIFIED)
        } else {
            IpAddr::V4(Ipv4Addr::LOCALHOST)
        };

        let listener = bind_with_fallback(bind_ip, preferred_port).await?;
        let bound_addr = listener.local_addr()?;
        info!(
            addr = %bound_addr,
            root = %canonical_root.display(),
            "orbit static preview server (axum + tower-http) started"
        );

        let guard_root = canonical_root.clone();
        let static_service = ServeDir::new(canonical_root.as_ref())
            .append_index_html_on_directories(true);

        let app = Router::new()
            .route("/", get(root_status))
            .fallback_service(static_service)
            .layer(middleware::from_fn(move |req, next| {
                block_hidden_and_escaped_paths(guard_root.clone(), req, next)
            }))
            .layer(SetResponseHeaderLayer::overriding(
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-cache"),
            ))
            .layer(SetResponseHeaderLayer::if_not_present(
                header::HeaderName::from_static("x-content-type-options"),
                HeaderValue::from_static("nosniff"),
            ));

        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async {
                    let _ = shutdown_rx.await;
                })
                .await;
        });

        Ok(Self {
            bound_addr,
            root_dir: (*canonical_root).clone(),
            shutdown_tx: Some(shutdown_tx),
            task: Some(task),
        })
    }

    pub async fn stop(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for RunningServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

async fn root_status() -> Html<&'static str> {
    Html(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"/><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"/><title>Orbit 静态预览服务</title><style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#fafafa;color:#111}main{max-width:460px;padding:32px;border:1px solid #e5e5e5;border-radius:12px;background:#fff}h1{margin:0 0 8px;font-size:18px}p{margin:0;color:#555;font-size:14px;line-height:1.6}</style></head><body><main><h1>Orbit 静态预览服务运行中</h1><p>请使用 Agent 返回的完整页面链接访问对应静态页面（为保护局域网隐私，根目录默认不列出站点清单）。</p></main></body></html>",
    )
}

async fn block_hidden_and_escaped_paths(
    canonical_root: Arc<PathBuf>,
    req: Request,
    next: Next,
) -> Response {
    let raw_path = req.uri().path();
    if let Ok(decoded) = percent_decode_str(raw_path).decode_utf8() {
        let mut candidate = (*canonical_root).clone();
        for segment in decoded.trim_start_matches('/').split('/') {
            if segment.is_empty() {
                continue;
            }
            if segment.starts_with('.') || segment.contains('\\') || segment.contains('\0') {
                return StatusCode::NOT_FOUND.into_response();
            }
            candidate.push(segment);
        }
        if let Ok(canonical_target) = candidate.canonicalize() {
            if !canonical_target.starts_with(canonical_root.as_ref()) {
                return StatusCode::NOT_FOUND.into_response();
            }
        }
    } else {
        return StatusCode::NOT_FOUND.into_response();
    }

    next.run(req).await
}

async fn bind_with_fallback(
    bind_ip: IpAddr,
    preferred_port: u16,
) -> Result<TcpListener, StaticServerError> {
    if preferred_port == 0 {
        return TcpListener::bind(SocketAddr::new(bind_ip, 0))
            .await
            .map_err(|e| StaticServerError::Bind(e.to_string()));
    }

    for offset in 0..=20u16 {
        let Some(port) = preferred_port.checked_add(offset) else {
            break;
        };
        if let Ok(listener) = TcpListener::bind(SocketAddr::new(bind_ip, port)).await {
            return Ok(listener);
        }
    }

    TcpListener::bind(SocketAddr::new(bind_ip, 0))
        .await
        .map_err(|e| StaticServerError::Bind(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;
    use uuid::Uuid;

    async fn raw_http_request(addr: SocketAddr, req: &str) -> String {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();
        String::from_utf8_lossy(&buf).into_owned()
    }

    #[tokio::test]
    async fn serves_html_redirects_directories_and_blocks_hidden_and_symlinks() {
        let root = std::env::temp_dir().join(format!("orbit-axum-{}", Uuid::new_v4()));
        let outside = std::env::temp_dir().join(format!("orbit-axum-out-{}", Uuid::new_v4()));
        std::fs::create_dir_all(root.join("report")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(root.join("report/index.html"), "<h1>中文报表</h1>").unwrap();
        std::fs::write(root.join(".env"), "SECRET=1").unwrap();
        std::fs::write(outside.join("secret.txt"), "top-secret").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("report/leak.txt")).unwrap();

        let server = RunningServer::start(root.clone(), false, 0).await.unwrap();
        let addr = server.bound_addr;

        let root_resp = raw_http_request(addr, "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").await;
        assert!(root_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(root_resp.contains("Orbit 静态预览服务运行中"));

        let redir_resp = raw_http_request(addr, "GET /report HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").await;
        assert!(redir_resp.starts_with("HTTP/1.1 307") || redir_resp.starts_with("HTTP/1.1 302"));
        assert!(redir_resp.to_ascii_lowercase().contains("location: /report/"));

        let ok_resp = raw_http_request(addr, "GET /report/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").await;
        assert!(ok_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(ok_resp.to_ascii_lowercase().contains("text/html"));
        assert!(ok_resp.to_ascii_lowercase().contains("cache-control: no-cache"));
        assert!(ok_resp.contains("<h1>中文报表</h1>"));

        let dot_resp = raw_http_request(addr, "GET /.env HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").await;
        assert!(dot_resp.starts_with("HTTP/1.1 404 Not Found"));

        let trav_resp = raw_http_request(addr, "GET /%2e%2e/etc/passwd HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").await;
        assert!(trav_resp.starts_with("HTTP/1.1 404 Not Found"));

        #[cfg(unix)]
        {
            let leak_resp = raw_http_request(addr, "GET /report/leak.txt HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").await;
            assert!(leak_resp.starts_with("HTTP/1.1 404 Not Found"));
        }

        let post_resp = raw_http_request(addr, "POST /report/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").await;
        assert!(post_resp.starts_with("HTTP/1.1 405 Method Not Allowed"));

        server.stop().await;
        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(outside);
    }

    #[tokio::test]
    async fn falls_back_when_preferred_port_is_occupied() {
        let root = std::env::temp_dir().join(format!("orbit-axum-port-{}", Uuid::new_v4()));
        let occupied = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let occupied_port = occupied.local_addr().unwrap().port();

        let server = RunningServer::start(root.clone(), false, occupied_port).await.unwrap();
        assert_ne!(server.bound_addr.port(), occupied_port);

        server.stop().await;
        drop(occupied);
        let _ = std::fs::remove_dir_all(root);
    }
}
