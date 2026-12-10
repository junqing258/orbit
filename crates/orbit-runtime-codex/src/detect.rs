use std::path::PathBuf;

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

    match Command::new(&path).arg("--version").output().await {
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

    candidates.into_iter().find(|p| p.is_file())
}
