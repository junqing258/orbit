pub mod catalog;
pub mod network;
pub mod server;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::json;
use thiserror::Error;
use tokio::sync::RwLock;
use tracing::warn;

pub use catalog::{default_sites_dir, StaticSiteEntry};
pub use network::LanCandidate;

use crate::network::resolve_advertised_host;
use crate::server::RunningServer;

pub const DEFAULT_STATIC_SERVER_PORT: u16 = 18420;
const METADATA_FILENAME: &str = ".orbit-server.json";

#[derive(Debug, Error)]
pub enum StaticServerError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("failed to bind HTTP listener: {0}")]
    Bind(String),
    #[error("{0}")]
    InvalidPath(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticServerConfig {
    pub enabled: bool,
    pub bind_lan: bool,
    pub port: u16,
    pub root_dir: Option<String>,
    pub host_override: Option<String>,
    pub auto_inject_prompt: bool,
}

impl Default for StaticServerConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            bind_lan: true,
            port: DEFAULT_STATIC_SERVER_PORT,
            root_dir: None,
            host_override: None,
            auto_inject_prompt: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticServerStatus {
    pub enabled: bool,
    pub running: bool,
    pub bind_lan: bool,
    pub bind_address: Option<String>,
    pub port: Option<u16>,
    pub advertised_host: String,
    pub base_url: Option<String>,
    pub lan_available: bool,
    pub candidates: Vec<LanCandidate>,
    pub root_dir: String,
    pub auto_inject_prompt: bool,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AgentStaticContext {
    pub root_dir: String,
    pub base_url: String,
    pub lan_available: bool,
    pub developer_instructions: String,
    pub env_overrides: HashMap<String, String>,
}

struct ManagerInner {
    config: StaticServerConfig,
    running: Option<RunningServer>,
    last_error: Option<String>,
}

#[derive(Clone)]
pub struct StaticServerManager {
    inner: Arc<RwLock<ManagerInner>>,
}

impl StaticServerManager {
    pub fn new(config: StaticServerConfig) -> Self {
        Self {
            inner: Arc::new(RwLock::new(ManagerInner {
                config,
                running: None,
                last_error: None,
            })),
        }
    }

    pub fn resolve_root_dir(config: &StaticServerConfig) -> Result<PathBuf, StaticServerError> {
        let path = match config
            .root_dir
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty())
        {
            Some(custom) => PathBuf::from(custom),
            None => default_sites_dir()?,
        };
        std::fs::create_dir_all(&path)?;
        Ok(path.canonicalize().unwrap_or(path))
    }

    /// Starts, restarts, or stops the built-in server to match `config`.
    pub async fn apply_config(&self, config: StaticServerConfig) -> StaticServerStatus {
        let prev_running = {
            let mut guard = self.inner.write().await;
            guard.config = config.clone();
            guard.last_error = None;
            guard.running.take()
        };

        if let Some(server) = prev_running {
            server.stop().await;
        }

        if config.enabled {
            match Self::resolve_root_dir(&config) {
                Ok(root_dir) => {
                    match RunningServer::start(root_dir, config.bind_lan, config.port).await {
                        Ok(server) => {
                            let mut guard = self.inner.write().await;
                            guard.running = Some(server);
                            guard.last_error = None;
                        }
                        Err(err) => {
                            warn!("failed to start Orbit static server: {err}");
                            let mut guard = self.inner.write().await;
                            guard.last_error = Some(err.to_string());
                        }
                    }
                }
                Err(err) => {
                    warn!("failed to prepare Orbit static root dir: {err}");
                    let mut guard = self.inner.write().await;
                    guard.last_error = Some(err.to_string());
                }
            }
        }

        self.status().await
    }

    pub async fn restart(&self) -> StaticServerStatus {
        let config = self.inner.read().await.config.clone();
        self.apply_config(config).await
    }

    pub async fn shutdown(&self) {
        let prev = self.inner.write().await.running.take();
        if let Some(server) = prev {
            server.stop().await;
        }
    }

    pub async fn status(&self) -> StaticServerStatus {
        let guard = self.inner.read().await;
        let resolved_host = resolve_advertised_host(
            guard.config.bind_lan,
            guard.config.host_override.as_deref(),
        );
        let root_dir = guard
            .running
            .as_ref()
            .map(|r| r.root_dir.clone())
            .or_else(|| Self::resolve_root_dir(&guard.config).ok())
            .unwrap_or_else(|| PathBuf::from("sites"));

        let (running, bind_address, port, base_url) = if let Some(srv) = &guard.running {
            let p = srv.bound_addr.port();
            let url = format!("http://{}:{p}", resolved_host.host);
            write_metadata_file(&srv.root_dir, &url, p, resolved_host.lan_available);
            (
                true,
                Some(srv.bound_addr.to_string()),
                Some(p),
                Some(url),
            )
        } else {
            (false, None, None, None)
        };

        StaticServerStatus {
            enabled: guard.config.enabled,
            running,
            bind_lan: guard.config.bind_lan,
            bind_address,
            port,
            advertised_host: resolved_host.host,
            base_url,
            lan_available: resolved_host.lan_available,
            candidates: resolved_host.candidates,
            root_dir: root_dir.to_string_lossy().into_owned(),
            auto_inject_prompt: guard.config.auto_inject_prompt,
            last_error: guard.last_error.clone(),
        }
    }

    pub async fn agent_context(&self) -> Option<AgentStaticContext> {
        let status = self.status().await;
        if !status.enabled || !status.running || !status.auto_inject_prompt {
            return None;
        }
        let base_url = status.base_url?;
        let root_dir = status.root_dir;
        let instructions = build_agent_instructions(&root_dir, &base_url, status.lan_available);
        let mut env_overrides = HashMap::new();
        env_overrides.insert("ORBIT_STATIC_DIR".to_string(), root_dir.clone());
        env_overrides.insert("ORBIT_STATIC_BASE_URL".to_string(), base_url.clone());
        Some(AgentStaticContext {
            root_dir,
            base_url,
            lan_available: status.lan_available,
            developer_instructions: instructions,
            env_overrides,
        })
    }

    pub async fn list_sites(&self) -> Result<Vec<StaticSiteEntry>, StaticServerError> {
        let status = self.status().await;
        let base_url = status.base_url.unwrap_or_else(|| {
            format!("http://{}:{}", status.advertised_host, status.port.unwrap_or(DEFAULT_STATIC_SERVER_PORT))
        });
        catalog::list_sites(Path::new(&status.root_dir), &base_url)
    }

    pub async fn publish_local_path(
        &self,
        source_path: &Path,
    ) -> Result<StaticSiteEntry, StaticServerError> {
        let mut status = self.status().await;
        if !status.running {
            let mut next_cfg = self.inner.read().await.config.clone();
            next_cfg.enabled = true;
            status = self.apply_config(next_cfg).await;
        }
        let base_url = status.base_url.ok_or_else(|| {
            StaticServerError::Bind(
                status
                    .last_error
                    .unwrap_or_else(|| "静态预览服务未启动".to_string()),
            )
        })?;
        catalog::publish_local_path(Path::new(&status.root_dir), source_path, &base_url)
    }

    pub async fn delete_site(&self, slug: &str) -> Result<(), StaticServerError> {
        let status = self.status().await;
        catalog::delete_site(Path::new(&status.root_dir), slug)
    }

    pub async fn clear_sites(&self) -> Result<usize, StaticServerError> {
        let status = self.status().await;
        catalog::clear_sites(Path::new(&status.root_dir))
    }
}

pub fn build_agent_instructions(root_dir: &str, base_url: &str, lan_available: bool) -> String {
    let scope = if lan_available {
        "accessible across the local network (LAN)"
    } else {
        "accessible locally on this machine"
    };
    format!(
        "[Orbit Built-in Static HTTP Server]\n\
         Orbit runs a built-in lightweight static HTTP server ({scope}).\n\
         - Writable static root directory: {root_dir}\n\
         - Current base URL: {base_url}\n\
         - Live metadata JSON (dotfile, not served over HTTP): {root_dir}/{METADATA_FILENAME}\n\
         \n\
         When the user asks you to generate a static HTML page, interactive prototype, dashboard, chart, or visual report for browser/LAN viewing:\n\
         1. Create a dedicated subdirectory under `{root_dir}/<short-ascii-slug>/` (e.g. `sales-dashboard`) and write `index.html` (plus any CSS/JS/SVG/image assets referenced via relative paths like `./app.js`).\n\
         2. Do NOT launch background `python3 -m http.server`, `npx serve`, or similar ad-hoc static servers for plain static HTML previews.\n\
         3. Directly return the clickable URL `{base_url}/<short-ascii-slug>/` in your final response (and if the user explicitly asked for the file inside the project workspace as well, write or copy it there too)."
    )
}

fn write_metadata_file(root_dir: &Path, base_url: &str, port: u16, lan_available: bool) {
    let payload = json!({
        "baseUrl": base_url,
        "port": port,
        "lanAvailable": lan_available,
        "rootDir": root_dir.to_string_lossy(),
        "updatedAt": Utc::now().timestamp_millis(),
    });
    let _ = std::fs::write(
        root_dir.join(METADATA_FILENAME),
        serde_json::to_string_pretty(&payload).unwrap_or_default(),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[tokio::test]
    async fn manager_lifecycle_produces_agent_context_and_stops_cleanly() {
        let root = std::env::temp_dir().join(format!("orbit-mgr-{}", Uuid::new_v4()));
        let cfg = StaticServerConfig {
            enabled: true,
            bind_lan: false,
            port: 0,
            root_dir: Some(root.to_string_lossy().into_owned()),
            host_override: Some("192.168.10.42".to_string()),
            auto_inject_prompt: true,
        };
        let mgr = StaticServerManager::new(cfg.clone());
        let status = mgr.apply_config(cfg.clone()).await;
        assert!(status.running);
        let port = status.port.expect("bound port");
        assert_eq!(status.base_url.as_deref(), Some(format!("http://192.168.10.42:{port}").as_str()));

        let ctx = mgr.agent_context().await.expect("agent context");
        assert!(ctx.developer_instructions.contains(&format!("http://192.168.10.42:{port}")));
        assert_eq!(ctx.env_overrides.get("ORBIT_STATIC_BASE_URL").map(String::as_str), Some(format!("http://192.168.10.42:{port}").as_str()));
        assert!(root.join(METADATA_FILENAME).exists());

        let disabled = mgr.apply_config(StaticServerConfig { enabled: false, ..cfg }).await;
        assert!(!disabled.running);
        assert!(mgr.agent_context().await.is_none());

        let _ = std::fs::remove_dir_all(root);
    }
}
