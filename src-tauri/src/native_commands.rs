//! 需要桌面壳原生能力（“打开方式”和对话框插件）的命令。第 4 步改由前端调用插件后删除。
use std::path::PathBuf;
use std::sync::Arc;

use tauri::State;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use orbit_app::commands::resolve_message_file;
use orbit_app::file_actions::{copy_file_to, read_file_text, resolve_input, vscode_application_path, FileAction};
use orbit_app::state::AppState;

type CmdResult<T> = std::result::Result<T, String>;

fn map_err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[tauri::command]
pub fn file_open<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    path: String,
    workspace_id: Option<String>,
) -> CmdResult<()> {
    let workspace = workspace_id.as_deref()
        .map(|id| state.db.get_workspace(id)).transpose().map_err(map_err)?.flatten();
    let resolved = resolve_message_file(&path, workspace.as_ref().map(|ws| std::path::Path::new(&ws.root_path)), &state.home_dir)?;
    app.opener().open_path(resolved.to_string_lossy().into_owned(), None::<&str>).map_err(map_err)
}

#[tauri::command]
pub async fn file_action<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    path: String,
    workspace_id: Option<String>,
    action: FileAction,
) -> Result<Option<String>, String> {
    let home = state.home_dir.clone();
    let path = resolve_input(&state, &path, workspace_id.as_deref())?;
    tokio::task::spawn_blocking(move || {
        match action {
            FileAction::ResolvePath => return Ok(Some(path.to_string_lossy().into_owned())),
            FileAction::ReadText => return read_file_text(&path).map(Some),
            FileAction::Reveal => app
                .opener()
                .reveal_item_in_dir(&path)
                .map_err(|err| err.to_string())?,
            FileAction::Vscode => {
                let application = vscode_application_path(&home)?;
                app.opener()
                    .open_path(path.to_string_lossy(), Some(application))
                    .map_err(|err| format!("无法打开 VS Code，请确认已安装：{err}"))?;
            }
            FileAction::ChooseApp => {
                let mut dialog = app.dialog().file().set_title("选择打开此文件的应用");
                if cfg!(target_os = "macos") {
                    dialog = dialog
                        .set_directory("/Applications")
                        .add_filter("应用程序", &["app"]);
                } else if cfg!(target_os = "windows") {
                    dialog = dialog.add_filter("应用程序", &["exe"]);
                }
                let Some(selected) = dialog.blocking_pick_file() else {
                    return Ok(None);
                };
                let application = selected.into_path().map_err(|err| err.to_string())?;
                app.opener()
                    .open_path(path.to_string_lossy(), Some(application.to_string_lossy()))
                    .map_err(|err| err.to_string())?;
            }
            FileAction::SaveAs => {
                if !path.is_file() {
                    return Err("仅支持将文件另存为".into());
                }
                let name = path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned();
                let Some(selected) = app
                    .dialog()
                    .file()
                    .set_title("文件另存为")
                    .set_file_name(name)
                    .blocking_save_file()
                else {
                    return Ok(None);
                };
                let destination: PathBuf = selected.into_path().map_err(|err| err.to_string())?;
                copy_file_to(&path, &destination)?;
                return Ok(Some(destination.to_string_lossy().into_owned()));
            }
        }
        Ok(None)
    })
    .await
    .map_err(|err| err.to_string())?
}

