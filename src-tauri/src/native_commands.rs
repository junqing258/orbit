//! 需要桌面壳原生能力（“打开方式”插件）的命令。第 4 步改由前端调用插件后删除。
use std::sync::Arc;

use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

use crate::commands::resolve_message_file;
use crate::state::AppState;

type CmdResult<T> = std::result::Result<T, String>;

fn map_err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[tauri::command]
pub fn file_open(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    path: String,
    workspace_id: Option<String>,
) -> CmdResult<()> {
    let workspace = workspace_id.as_deref()
        .map(|id| state.db.get_workspace(id)).transpose().map_err(map_err)?.flatten();
    let resolved = resolve_message_file(&path, workspace.as_ref().map(|ws| std::path::Path::new(&ws.root_path)), &state.home_dir)?;
    app.opener().open_path(resolved.to_string_lossy().into_owned(), None::<&str>).map_err(map_err)
}
