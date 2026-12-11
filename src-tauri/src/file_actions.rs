use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Deserialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::commands::resolve_message_file;
use crate::state::AppState;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileAction {
    ResolvePath,
    ReadText,
    SaveAs,
    Reveal,
    Vscode,
    ChooseApp,
}

fn read_file_text(path: &Path) -> Result<String, String> {
    const MAX_BYTES: u64 = 10 * 1024 * 1024;
    let file = std::fs::File::open(path).map_err(|err| err.to_string())?;
    if !file.metadata().map_err(|err| err.to_string())?.is_file() {
        return Err("请选择文本文件，文件夹无法复制内容".into());
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|err| err.to_string())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("文件超过 10 MB，无法复制内容".into());
    }
    if bytes.contains(&0) {
        return Err("仅支持复制文本文件内容".into());
    }
    String::from_utf8(bytes).map_err(|_| "仅支持复制 UTF-8 文本文件内容".into())
}

fn copy_file_to(source: &Path, destination: &Path) -> Result<(), String> {
    if !source.is_file() {
        return Err("仅支持将文件另存为".into());
    }
    if destination
        .canonicalize()
        .is_ok_and(|path| path == source.canonicalize().unwrap_or_default())
    {
        return Err("请选择与原文件不同的保存位置".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(source), Ok(destination)) = (source.metadata(), destination.metadata()) {
            if source.dev() == destination.dev() && source.ino() == destination.ino() {
                return Err("请选择与原文件不同的保存位置".into());
            }
        }
    }
    std::fs::copy(source, destination).map_err(|err| err.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn file_action(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    path: String,
    workspace_id: Option<String>,
    action: FileAction,
) -> Result<Option<String>, String> {
    let workspace = workspace_id
        .as_deref()
        .map(|id| state.db.get_workspace(id))
        .transpose()
        .map_err(|err| err.to_string())?
        .flatten();
    let home = app.path().home_dir().map_err(|err| err.to_string())?;
    let path = resolve_message_file(
        &path,
        workspace.as_ref().map(|ws| Path::new(&ws.root_path)),
        &home,
    )?;
    tauri::async_runtime::spawn_blocking(move || {
        match action {
            FileAction::ResolvePath => return Ok(Some(path.to_string_lossy().into_owned())),
            FileAction::ReadText => return read_file_text(&path).map(Some),
            FileAction::Reveal => app
                .opener()
                .reveal_item_in_dir(&path)
                .map_err(|err| err.to_string())?,
            FileAction::Vscode => {
                let application = if cfg!(target_os = "macos") {
                    let global = PathBuf::from("/Applications/Visual Studio Code.app");
                    let personal = home.join("Applications/Visual Studio Code.app");
                    if global.exists() {
                        global.to_string_lossy().into_owned()
                    } else if personal.exists() {
                        personal.to_string_lossy().into_owned()
                    } else {
                        return Err("未找到 VS Code，请先安装，或通过「打开方式」选择应用".into());
                    }
                } else {
                    "code".to_string()
                };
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_text_and_copies_file_without_overwriting_the_source() {
        let root =
            std::env::temp_dir().join(format!("orbit-file-actions-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let source = root.join("报告.md");
        std::fs::write(&source, "报告内容\n第二行").unwrap();
        assert_eq!(read_file_text(&source).unwrap(), "报告内容\n第二行");
        let destination = root.join("副本.md");
        copy_file_to(&source, &destination).unwrap();
        assert_eq!(
            std::fs::read(&source).unwrap(),
            std::fs::read(&destination).unwrap()
        );
        assert!(copy_file_to(&source, &source).is_err());
        #[cfg(unix)]
        {
            let hard_link = root.join("hard-link.md");
            std::fs::hard_link(&source, &hard_link).unwrap();
            assert!(copy_file_to(&source, &hard_link).is_err());
        }
        assert_eq!(read_file_text(&source).unwrap(), "报告内容\n第二行");
        std::fs::write(&destination, [0, 1, 2]).unwrap();
        assert!(read_file_text(&destination).is_err());
        assert!(read_file_text(&root).is_err());
        assert!(copy_file_to(&root, &destination).is_err());
        std::fs::write(&destination, [0xff, 0xfe, 0xfd]).unwrap();
        assert!(read_file_text(&destination).is_err());
        std::fs::File::create(&destination)
            .unwrap()
            .set_len(10 * 1024 * 1024 + 1)
            .unwrap();
        assert!(read_file_text(&destination).unwrap_err().contains("10 MB"));
        std::fs::remove_dir_all(root).unwrap();
    }
}
