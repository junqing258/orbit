use std::path::Path;
use std::sync::Arc;

use orbit_core::StaticServerSettings;
use orbit_static_server::{StaticServerConfig, StaticServerStatus, StaticSiteEntry};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::commands::resolve_message_file;
use crate::state::AppState;

type CmdResult<T> = std::result::Result<T, String>;

fn map_err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

pub fn to_server_config(settings: &StaticServerSettings) -> StaticServerConfig {
    StaticServerConfig {
        enabled: settings.enabled,
        bind_lan: settings.bind_lan,
        port: settings.port,
        root_dir: settings.root_dir.clone(),
        host_override: settings.host_override.clone(),
        auto_inject_prompt: settings.auto_inject_prompt,
    }
}

#[tauri::command]
pub async fn static_server_status(
    state: State<'_, Arc<AppState>>,
) -> CmdResult<StaticServerStatus> {
    Ok(state.static_server.status().await)
}

#[tauri::command]
pub async fn static_server_restart(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> CmdResult<StaticServerStatus> {
    let settings = state.db.load_settings().map_err(map_err)?;
    let status = state
        .static_server
        .apply_config(to_server_config(&settings.static_server))
        .await;
    let _ = app.emit("static_server:status_changed", &status);
    Ok(status)
}

#[tauri::command]
pub async fn static_site_list(
    state: State<'_, Arc<AppState>>,
) -> CmdResult<Vec<StaticSiteEntry>> {
    state.static_server.list_sites().await.map_err(map_err)
}

#[tauri::command]
pub async fn static_site_publish_path(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    path: String,
    workspace_id: Option<String>,
) -> CmdResult<StaticSiteEntry> {
    let workspace = workspace_id
        .as_deref()
        .map(|id| state.db.get_workspace(id))
        .transpose()
        .map_err(map_err)?
        .flatten();
    let home = app.path().home_dir().map_err(map_err)?;
    let resolved = resolve_message_file(
        &path,
        workspace.as_ref().map(|ws| Path::new(&ws.root_path)),
        &home,
    )?;

    let was_running = state.static_server.status().await.running;
    let entry = state
        .static_server
        .publish_local_path(&resolved)
        .await
        .map_err(map_err)?;

    if !was_running {
        let status = state.static_server.status().await;
        let _ = app.emit("static_server:status_changed", &status);
    }
    Ok(entry)
}

#[tauri::command]
pub async fn static_site_delete(
    state: State<'_, Arc<AppState>>,
    slug: String,
) -> CmdResult<()> {
    state.static_server.delete_site(&slug).await.map_err(map_err)
}

#[tauri::command]
pub async fn static_site_clear(state: State<'_, Arc<AppState>>) -> CmdResult<usize> {
    state.static_server.clear_sites().await.map_err(map_err)
}
