use std::collections::HashMap;
use std::path::Path;

use orbit_core::{OrbitError, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use similar::{ChangeTag, TextDiff};
use tokio::process::Command;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffLineKind {
    Context,
    Add,
    Delete,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub old_line: Option<usize>,
    pub new_line: Option<usize>,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub header: String,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredFileDiff {
    pub rel_path: String,
    pub change_type: String,
    pub additions: u32,
    pub deletions: u32,
    pub hunks: Vec<DiffHunk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingTreeEntry {
    pub rel_path: String,
    pub status_code: String,
}

/// Captures a baseline snapshot of files before an Agent task starts so Orbit can isolate
/// Agent-induced changes from pre-existing uncommitted user changes.
#[derive(Debug, Default, Clone)]
pub struct TaskBaseline {
    pub file_hashes: HashMap<String, String>,
    pub file_contents: HashMap<String, String>,
}

impl TaskBaseline {
    pub fn snapshot_files(root: &Path, rel_paths: &[String]) -> Result<Self> {
        let mut baseline = Self::default();
        for rel in rel_paths {
            let full = root.join(rel);
            if full.is_file() {
                if let Ok(content) = std::fs::read_to_string(&full) {
                    baseline.file_hashes.insert(rel.clone(), hash_text(&content));
                    baseline.file_contents.insert(rel.clone(), content);
                }
            }
        }
        Ok(baseline)
    }
}

pub fn hash_text(content: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(content.as_bytes());
    format!("{:x}", hasher.finalize())
}

/// Computes a structured unified diff with 3 lines of context between `old_text` and `new_text`.
pub fn compute_structured_diff(
    rel_path: &str,
    old_text: &str,
    new_text: &str,
) -> StructuredFileDiff {
    let diff = TextDiff::from_lines(old_text, new_text);
    let mut additions = 0u32;
    let mut deletions = 0u32;
    let mut hunks = Vec::new();

    for group in diff.grouped_ops(3) {
        let mut lines = Vec::new();
        let mut old_start = usize::MAX;
        let mut old_count = 0usize;
        let mut new_start = usize::MAX;
        let mut new_count = 0usize;

        for op in group {
            old_start = old_start.min(op.old_range().start + 1);
            old_count += op.old_range().len();
            new_start = new_start.min(op.new_range().start + 1);
            new_count += op.new_range().len();

            for change in diff.iter_changes(&op) {
                let kind = match change.tag() {
                    ChangeTag::Equal => DiffLineKind::Context,
                    ChangeTag::Insert => {
                        additions += 1;
                        DiffLineKind::Add
                    }
                    ChangeTag::Delete => {
                        deletions += 1;
                        DiffLineKind::Delete
                    }
                };
                lines.push(DiffLine {
                    kind,
                    old_line: change.old_index().map(|i| i + 1),
                    new_line: change.new_index().map(|i| i + 1),
                    content: change.value().to_string(),
                });
            }
        }

        let header = format!("@@ -{},{} +{},{} @@", old_start, old_count, new_start, new_count);
        hunks.push(DiffHunk { header, lines });
    }

    let change_type = if old_text.is_empty() && !new_text.is_empty() {
        "added"
    } else if !old_text.is_empty() && new_text.is_empty() {
        "deleted"
    } else {
        "modified"
    };

    StructuredFileDiff {
        rel_path: rel_path.to_string(),
        change_type: change_type.to_string(),
        additions,
        deletions,
        hunks,
    }
}

pub async fn list_git_status(root: &Path) -> Result<Vec<WorkingTreeEntry>> {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["status", "--porcelain"])
        .output()
        .await
        .map_err(|e| OrbitError::Git(format!("failed to invoke git status: {e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(OrbitError::Git(format!("git status failed: {}", stderr.trim())));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut entries = Vec::new();
    for line in stdout.lines() {
        if line.len() < 4 {
            continue;
        }
        let status_code = line[..2].trim().to_string();
        let rel_path = line[3..].trim().to_string();
        entries.push(WorkingTreeEntry {
            rel_path,
            status_code,
        });
    }
    Ok(entries)
}

pub async fn git_show_head_file(root: &Path, rel_path: &str) -> Result<String> {
    let spec = format!("HEAD:{rel_path}");
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["show", &spec])
        .output()
        .await
        .map_err(|e| OrbitError::Git(format!("failed to invoke git show: {e}")))?;

    if !output.status.success() {
        return Ok(String::new());
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_structured_hunks_and_counts() {
        let old = "line 1\nline 2\nline 3\n";
        let new = "line 1\nline 2 modified\nline 3\nline 4\n";
        let diff = compute_structured_diff("src/app.ts", old, new);

        assert_eq!(diff.change_type, "modified");
        assert_eq!(diff.additions, 2);
        assert_eq!(diff.deletions, 1);
        assert_eq!(diff.hunks.len(), 1);
    }
}
