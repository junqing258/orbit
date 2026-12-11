use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexBinaryInfo {
    pub found: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub message: String,
}

pub async fn detect_codex_binary(custom_path: Option<&str>) -> CodexBinaryInfo {
    let candidate = if let Some(custom) = custom_path.map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(custom);
        if p.is_file() {
            Some(p)
        } else {
            return CodexBinaryInfo {
                found: false,
                path: Some(custom.to_string()),
                version: None,
                message: format!("自定义 Codex 路径不存在: {custom}"),
            };
        }
    } else {
        find_codex_in_system()
    };

    let Some(path) = candidate else {
        return CodexBinaryInfo {
            found: false,
            path: None,
            version: None,
            message: "未在系统 PATH 或常见安装路径中检测到 codex 可执行文件".into(),
        };
    };

    let mut command = Command::new(&path);
    configure_codex_path(&mut command, &path);
    match command.arg("--version").output().await {
        Ok(out) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let version = stdout
                .lines()
                .rev()
                .find(|l| !l.trim().is_empty())
                .map(|s| s.trim().to_string());
            CodexBinaryInfo {
                found: true,
                path: Some(path.display().to_string()),
                version,
                message: "已检测到可用 Codex CLI".into(),
            }
        }
        Ok(out) => CodexBinaryInfo {
            found: false,
            path: Some(path.display().to_string()),
            version: None,
            message: format!(
                "codex --version 执行失败: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ),
        },
        Err(err) => CodexBinaryInfo {
            found: false,
            path: Some(path.display().to_string()),
            version: None,
            message: format!("无法执行 codex: {err}"),
        },
    }
}

fn find_codex_in_system() -> Option<PathBuf> {
    if let Ok(found) = which::which("codex") {
        return Some(found);
    }

    let mut candidates = vec![
        PathBuf::from("/opt/homebrew/bin/codex"),
        PathBuf::from("/usr/local/bin/codex"),
    ];

    if let Some(home) = dirs::home_dir() {
        candidates.push(home.join(".local/bin/codex"));
        candidates.push(home.join(".npm-global/bin/codex"));
        candidates.push(home.join(".volta/bin/codex"));
    }

    if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
        return Some(found);
    }

    // Finder-launched apps do not inherit nvm's shell PATH.
    let nvm_dir = std::env::var_os("NVM_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".nvm")))?;
    find_codex_in_nvm(&nvm_dir)
}

fn find_codex_in_nvm(nvm_dir: &Path) -> Option<PathBuf> {
    let mut versions: Vec<_> = std::fs::read_dir(nvm_dir.join("versions/node"))
        .ok()?
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name();
            let version = name
                .to_str()?
                .strip_prefix('v')?
                .split('.')
                .map(str::parse::<u32>)
                .collect::<Result<Vec<_>, _>>()
                .ok()?;
            (version.len() == 3).then_some((version, entry.path().join("bin/codex")))
        })
        .collect();
    versions.sort_by(|a, b| b.0.cmp(&a.0));
    versions
        .into_iter()
        .map(|(_, path)| path)
        .find(|path| path.is_file())
}

// npm's Codex launcher uses /usr/bin/env node. Keep its sibling Node.js
// available both for --version and for app-server without changing global PATH.
pub(crate) fn configure_codex_path(command: &mut Command, executable: &Path) {
    if let Some(bin_dir) = executable
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
    {
        let mut paths = vec![bin_dir.to_path_buf()];
        if let Some(current) = std::env::var_os("PATH") {
            paths.extend(std::env::split_paths(&current));
        }
        if let Ok(path) = std::env::join_paths(paths) {
            command.env("PATH", path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_newest_nvm_version_with_codex_without_shell_path() {
        let root = std::env::temp_dir().join(format!("orbit-nvm-{}", uuid::Uuid::new_v4()));
        for version in ["v9.0.0", "v22.0.0", "v26.13.0", "v27.0.0"] {
            let bin = root.join("versions/node").join(version).join("bin");
            std::fs::create_dir_all(&bin).unwrap();
            if version != "v27.0.0" {
                std::fs::write(bin.join("codex"), "").unwrap();
            }
        }
        assert_eq!(
            find_codex_in_nvm(&root),
            Some(root.join("versions/node/v26.13.0/bin/codex"))
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn npm_launcher_can_find_sibling_runtime() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("orbit-node-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        // Use a unique interpreter name so the test cannot use a system runtime.
        for (name, source) in [
            ("orbit-test-node", "#!/bin/sh\necho codex-test\n"),
            ("codex", "#!/usr/bin/env orbit-test-node\n"),
        ] {
            let path = root.join(name);
            std::fs::write(&path, source).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let result = detect_codex_binary(root.join("codex").to_str()).await;
        assert!(result.found, "{}", result.message);
        assert_eq!(result.version.as_deref(), Some("codex-test"));
        std::fs::remove_dir_all(root).unwrap();
    }
}
