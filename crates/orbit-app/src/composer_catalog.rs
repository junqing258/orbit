use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tokio::process::Command;

use crate::state::AppState;

type CmdResult<T> = std::result::Result<T, String>;

const MAX_WALK_FILES: usize = 20_000;
const DEFAULT_SEARCH_LIMIT: usize = 30;
const MAX_SEARCH_LIMIT: usize = 100;

const IGNORED_DIRS: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".turbo",
    ".cache",
    "__pycache__",
    ".venv",
    "venv",
    "coverage",
    ".pytest_cache",
    ".mypy_cache",
    ".idea",
    ".gradle",
    "Pods",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileEntry {
    pub rel_path: String,
    pub full_path: String,
    pub name: String,
    /// 类型：`"file" | "image" | "directory"`
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CustomSlashCommand {
    pub name: String,
    pub description: String,
    pub argument_hint: Option<String>,
    /// 类型：`"prompt" | "skill"`
    pub kind: String,
    /// 来源：`"project_prompt" | "user_prompt" | "project_skill" | "user_skill"`
    pub source: String,
    pub path: String,
    /// `kind == "prompt"` 时为提示词模板正文；技能（skill）则为 `None`。
    pub body: Option<String>,
}

fn is_image_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".avif", ".ico",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

fn normalize_rel_path(raw: &str) -> String {
    raw.replace('\\', "/").trim_start_matches("./").to_string()
}

async fn collect_git_files(root: &Path) -> Option<Vec<String>> {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
        .output()
        .await
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let mut files = Vec::new();
    for chunk in output.stdout.split(|b| *b == 0) {
        if chunk.is_empty() {
            continue;
        }
        let rel = normalize_rel_path(&String::from_utf8_lossy(chunk));
        if !rel.is_empty() && !rel.ends_with("/.DS_Store") && rel != ".DS_Store" {
            files.push(rel);
            if files.len() >= MAX_WALK_FILES {
                break;
            }
        }
    }
    Some(files)
}

fn walk_workspace_files(root: &Path) -> Vec<String> {
    let mut files = Vec::new();
    let mut stack: Vec<PathBuf> = vec![root.to_path_buf()];

    while let Some(dir) = stack.pop() {
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in read_dir.flatten() {
            let file_name = entry.file_name();
            let name = file_name.to_string_lossy();
            if name == ".DS_Store" {
                continue;
            }
            let path = entry.path();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                if IGNORED_DIRS.iter().any(|ignored| *ignored == name.as_ref()) {
                    continue;
                }
                stack.push(path);
            } else if ft.is_file() {
                if let Ok(rel) = path.strip_prefix(root) {
                    let norm = normalize_rel_path(&rel.to_string_lossy());
                    if !norm.is_empty() {
                        files.push(norm);
                        if files.len() >= MAX_WALK_FILES {
                            return files;
                        }
                    }
                }
            }
        }
    }
    files
}

fn subsequence_score(query: &str, candidate: &str) -> Option<i32> {
    let q_chars: Vec<char> = query.chars().collect();
    if q_chars.is_empty() {
        return Some(0);
    }
    let mut q_idx = 0usize;
    let mut consecutive = 0i32;
    let mut bonus = 0i32;
    let mut prev_sep = true;

    for ch in candidate.chars() {
        if q_idx < q_chars.len() && ch == q_chars[q_idx] {
            q_idx += 1;
            consecutive += 1;
            bonus += consecutive * 6;
            if prev_sep {
                bonus += 14;
            }
        } else {
            consecutive = 0;
        }
        prev_sep = matches!(ch, '/' | '\\' | '-' | '_' | '.' | ' ');
    }

    if q_idx == q_chars.len() {
        Some(bonus)
    } else {
        None
    }
}

fn score_path_match(query_lower: &str, rel_path: &str, name: &str, is_dir: bool) -> Option<i32> {
    let depth_penalty = (rel_path.matches('/').count() as i32) * 4;
    let length_penalty = (rel_path.len() as i32).min(120) / 4;
    let dir_adjust = if is_dir { -6 } else { 0 };

    if query_lower.is_empty() {
        return Some(1000 - depth_penalty * 5 - length_penalty + dir_adjust);
    }

    let name_lower = name.to_ascii_lowercase();
    let rel_lower = rel_path.to_ascii_lowercase();

    if name_lower == query_lower || rel_lower == query_lower {
        return Some(10_000 - depth_penalty - length_penalty + dir_adjust);
    }
    if name_lower.starts_with(query_lower) {
        return Some(8_000 - depth_penalty - length_penalty + dir_adjust);
    }
    if rel_lower.starts_with(query_lower) {
        return Some(7_000 - depth_penalty - length_penalty + dir_adjust);
    }
    if let Some(pos) = name_lower.find(query_lower) {
        return Some(6_000 - (pos as i32) * 8 - depth_penalty - length_penalty + dir_adjust);
    }
    if let Some(pos) = rel_lower.find(query_lower) {
        return Some(4_500 - (pos as i32) * 4 - depth_penalty - length_penalty + dir_adjust);
    }
    if let Some(sub) = subsequence_score(query_lower, &name_lower) {
        return Some(3_000 + sub - depth_penalty - length_penalty + dir_adjust);
    }
    if let Some(sub) = subsequence_score(query_lower, &rel_lower) {
        return Some(1_500 + sub - depth_penalty - length_penalty + dir_adjust);
    }
    None
}

pub(crate) async fn search_workspace_files_in_root(
    root: &Path,
    query: &str,
    limit: usize,
) -> Vec<WorkspaceFileEntry> {
    if !root.exists() || !root.is_dir() {
        return Vec::new();
    }

    let raw_files = match collect_git_files(root).await {
        Some(files) if !files.is_empty() => files,
        _ => {
            let root_buf = root.to_path_buf();
            tokio::task::spawn_blocking(move || walk_workspace_files(&root_buf))
                .await
                .unwrap_or_default()
        }
    };

    let mut dirs = BTreeSet::new();
    for rel in &raw_files {
        let mut current = Path::new(rel).parent();
        while let Some(parent) = current {
            let p_str = normalize_rel_path(&parent.to_string_lossy());
            if p_str.is_empty() {
                break;
            }
            if !dirs.insert(p_str) {
                break;
            }
            current = parent.parent();
        }
    }

    let query_lower = query.trim().trim_start_matches("./").to_ascii_lowercase();
    let mut scored: Vec<(i32, WorkspaceFileEntry)> = Vec::new();

    for rel in raw_files {
        let name = Path::new(&rel)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&rel)
            .to_string();
        if let Some(score) = score_path_match(&query_lower, &rel, &name, false) {
            let full_path = root.join(&rel).to_string_lossy().into_owned();
            let kind = if is_image_name(&name) { "image" } else { "file" }.to_string();
            scored.push((
                score,
                WorkspaceFileEntry {
                    rel_path: rel,
                    full_path,
                    name,
                    kind,
                },
            ));
        }
    }

    for dir_rel in dirs {
        let name = Path::new(&dir_rel)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&dir_rel)
            .to_string();
        let display_rel = format!("{dir_rel}/");
        if let Some(score) = score_path_match(&query_lower, &display_rel, &name, true) {
            let full_path = root.join(&dir_rel).to_string_lossy().into_owned();
            scored.push((
                score,
                WorkspaceFileEntry {
                    rel_path: display_rel,
                    full_path,
                    name,
                    kind: "directory".to_string(),
                },
            ));
        }
    }

    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.rel_path.cmp(&b.1.rel_path))
    });
    scored.into_iter().take(limit).map(|(_, entry)| entry).collect()
}

fn parse_frontmatter(raw: &str) -> (HashMap<String, String>, String) {
    let normalized = raw.replace("\r\n", "\n");
    let Some(rest) = normalized.strip_prefix("---\n") else {
        return (HashMap::new(), normalized.trim().to_string());
    };
    let Some(end_idx) = rest.find("\n---") else {
        return (HashMap::new(), normalized.trim().to_string());
    };
    let fm_block = &rest[..end_idx];
    let after_delim = &rest[end_idx + 4..];
    let body = after_delim.strip_prefix('\n').unwrap_or(after_delim).trim().to_string();

    let mut meta = HashMap::new();
    for line in fm_block.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((key, val)) = trimmed.split_once(':') {
            let k = key.trim().to_ascii_lowercase();
            let v = val
                .trim()
                .trim_matches('"')
                .trim_matches('\'')
                .trim()
                .to_string();
            if !k.is_empty() && !v.is_empty() {
                meta.insert(k, v);
            }
        }
    }

    (meta, body)
}

fn collect_prompts_from_dir(dir: &Path, source: &str) -> Vec<CustomSlashCommand> {
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut results = Vec::new();
    for entry in read_dir.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_md = path
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("md"));
        if !is_md {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let name = stem.trim().to_string();
        if name.is_empty() || name.starts_with('.') {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let (meta, body) = parse_frontmatter(&raw);
        if body.is_empty() {
            continue;
        }
        let description = meta
            .get("description")
            .cloned()
            .unwrap_or_else(|| {
                body.lines()
                    .find(|l| !l.trim().is_empty())
                    .map(|l| l.trim().trim_start_matches('#').trim().chars().take(80).collect())
                    .unwrap_or_else(|| "自定义提示词命令".to_string())
            });
        let argument_hint = meta.get("argument-hint").cloned();
        results.push(CustomSlashCommand {
            name,
            description,
            argument_hint,
            kind: "prompt".to_string(),
            source: source.to_string(),
            path: path.to_string_lossy().into_owned(),
            body: Some(body),
        });
    }
    results
}

fn collect_skills_from_dir(dir: &Path, source: &str) -> Vec<CustomSlashCommand> {
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut results = Vec::new();
    for entry in read_dir.flatten() {
        let file_name = entry.file_name();
        let dir_name = file_name.to_string_lossy();
        if dir_name.starts_with('.') {
            continue;
        }
        let entry_path = entry.path();
        if !entry_path.is_dir() {
            continue;
        }
        let skill_file = entry_path.join("SKILL.md");
        if !skill_file.is_file() {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&skill_file) else {
            continue;
        };
        let (meta, body) = parse_frontmatter(&raw);
        let name = meta
            .get("name")
            .cloned()
            .unwrap_or_else(|| dir_name.into_owned());
        if name.trim().is_empty() {
            continue;
        }
        let description = meta
            .get("description")
            .cloned()
            .unwrap_or_else(|| {
                body.lines()
                    .find(|l| !l.trim().is_empty())
                    .map(|l| l.trim().trim_start_matches('#').trim().chars().take(100).collect())
                    .unwrap_or_else(|| "Codex Skill".to_string())
            });
        results.push(CustomSlashCommand {
            name,
            description,
            argument_hint: None,
            kind: "skill".to_string(),
            source: source.to_string(),
            path: skill_file.to_string_lossy().into_owned(),
            body: None,
        });
    }
    results
}

pub(crate) fn discover_custom_slash_commands(
    workspace_root: Option<&Path>,
    home_dir: Option<&Path>,
) -> Vec<CustomSlashCommand> {
    let mut seen_prompts = HashSet::new();
    let mut seen_skills = HashSet::new();
    let mut commands = Vec::new();

    let mut prompt_sources: Vec<(PathBuf, &str)> = Vec::new();
    let mut skill_sources: Vec<(PathBuf, &str)> = Vec::new();

    if let Some(ws) = workspace_root {
        prompt_sources.push((ws.join(".codex").join("prompts"), "project_prompt"));
        skill_sources.push((ws.join(".codex").join("skills"), "project_skill"));
        skill_sources.push((ws.join(".agents").join("skills"), "project_skill"));
    }
    if let Some(home) = home_dir {
        prompt_sources.push((home.join(".codex").join("prompts"), "user_prompt"));
        skill_sources.push((home.join(".codex").join("skills"), "user_skill"));
        skill_sources.push((home.join(".agents").join("skills"), "user_skill"));
    }

    for (dir, source) in prompt_sources {
        for item in collect_prompts_from_dir(&dir, source) {
            if seen_prompts.insert(item.name.to_ascii_lowercase()) {
                commands.push(item);
            }
        }
    }

    for (dir, source) in skill_sources {
        for item in collect_skills_from_dir(&dir, source) {
            if seen_skills.insert(item.name.to_ascii_lowercase()) {
                commands.push(item);
            }
        }
    }

    commands.sort_by(|a, b| {
        a.kind
            .cmp(&b.kind)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });
    commands
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchFilesArgs {
    workspace_id: String,
    query: String,
    limit: Option<usize>,
}

pub async fn workspace_search_files(state: &AppState, args: WorkspaceSearchFilesArgs) -> CmdResult<Vec<WorkspaceFileEntry>> {
    let WorkspaceSearchFilesArgs { workspace_id, query, limit } = args;
    let ws = state
        .db
        .get_workspace(&workspace_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("未找到项目: {workspace_id}"))?;
    let effective_limit = limit.unwrap_or(DEFAULT_SEARCH_LIMIT).clamp(1, MAX_SEARCH_LIMIT);
    Ok(search_workspace_files_in_root(Path::new(&ws.root_path), &query, effective_limit).await)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlashCommandsListArgs {
    workspace_id: Option<String>,
}

pub async fn slash_commands_list(state: &AppState, args: SlashCommandsListArgs) -> CmdResult<Vec<CustomSlashCommand>> {
    let SlashCommandsListArgs { workspace_id } = args;
    let workspace_root = match workspace_id {
        Some(id) => state
            .db
            .get_workspace(&id)
            .map_err(|e| e.to_string())?
            .map(|ws| PathBuf::from(ws.root_path)),
        None => None,
    };
    let home_dir = state.home_dir.clone();
    tokio::task::spawn_blocking(move || {
        discover_custom_slash_commands(workspace_root.as_deref(), Some(&home_dir))
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[tokio::test]
    async fn workspace_search_skips_ignored_dirs_and_ranks_matches() {
        let root = std::env::temp_dir().join(format!("orbit-search-{}", Uuid::new_v4()));
        std::fs::create_dir_all(root.join("src/features/chat")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(root.join("assets")).unwrap();
        std::fs::write(root.join("src/features/chat/ChatPane.tsx"), "export {}").unwrap();
        std::fs::write(root.join("src/App.tsx"), "export {}").unwrap();
        std::fs::write(root.join("assets/logo.png"), "png").unwrap();
        std::fs::write(root.join("node_modules/pkg/ChatPane.tsx"), "ignored").unwrap();

        let results = search_workspace_files_in_root(&root, "ChatPane", 10).await;
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].rel_path, "src/features/chat/ChatPane.tsx");
        assert_eq!(results[0].kind, "file");

        let images = search_workspace_files_in_root(&root, "logo.png", 10).await;
        assert_eq!(images.len(), 1);
        assert_eq!(images[0].kind, "image");

        let dirs = search_workspace_files_in_root(&root, "chat", 10).await;
        assert!(dirs.iter().any(|e| e.rel_path == "src/features/chat/" && e.kind == "directory"));

        let fuzzy = search_workspace_files_in_root(&root, "cpane", 10).await;
        assert_eq!(fuzzy[0].rel_path, "src/features/chat/ChatPane.tsx");

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn discovers_project_and_user_prompts_and_skills_with_project_precedence() {
        let base = std::env::temp_dir().join(format!("orbit-cmds-{}", Uuid::new_v4()));
        let ws = base.join("ws");
        let home = base.join("home");

        std::fs::create_dir_all(ws.join(".codex/prompts")).unwrap();
        std::fs::create_dir_all(home.join(".codex/prompts")).unwrap();
        std::fs::create_dir_all(ws.join(".codex/skills/deploy")).unwrap();
        std::fs::create_dir_all(home.join(".codex/skills/deploy")).unwrap();
        std::fs::create_dir_all(home.join(".codex/skills/review-helper")).unwrap();

        std::fs::write(
            ws.join(".codex/prompts/git-commit.md"),
            "---\ndescription: Project commit prompt\nargument-hint: scope\n---\nCommit $ARGUMENTS",
        )
        .unwrap();
        std::fs::write(
            home.join(".codex/prompts/git-commit.md"),
            "---\ndescription: User commit prompt\n---\nUser commit",
        )
        .unwrap();
        std::fs::write(
            ws.join(".codex/skills/deploy/SKILL.md"),
            "---\nname: deploy\ndescription: Project deploy skill\n---\n# Deploy",
        )
        .unwrap();
        std::fs::write(
            home.join(".codex/skills/deploy/SKILL.md"),
            "---\nname: deploy\ndescription: User deploy skill\n---\n# Deploy",
        )
        .unwrap();
        std::fs::write(
            home.join(".codex/skills/review-helper/SKILL.md"),
            "---\nname: review-helper\ndescription: Help review PRs\n---\n# Review",
        )
        .unwrap();

        let cmds = discover_custom_slash_commands(Some(&ws), Some(&home));
        assert_eq!(cmds.len(), 3);

        let commit = cmds.iter().find(|c| c.name == "git-commit").unwrap();
        assert_eq!(commit.source, "project_prompt");
        assert_eq!(commit.description, "Project commit prompt");
        assert_eq!(commit.argument_hint.as_deref(), Some("scope"));
        assert_eq!(commit.body.as_deref(), Some("Commit $ARGUMENTS"));

        let deploy = cmds.iter().find(|c| c.name == "deploy").unwrap();
        assert_eq!(deploy.source, "project_skill");
        assert_eq!(deploy.kind, "skill");
        assert_eq!(deploy.description, "Project deploy skill");

        let helper = cmds.iter().find(|c| c.name == "review-helper").unwrap();
        assert_eq!(helper.source, "user_skill");

        std::fs::remove_dir_all(base).unwrap();
    }
}
