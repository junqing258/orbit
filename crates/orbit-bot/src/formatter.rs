use orbit_core::{ApprovalRequestPayload, MessageItem};

pub const DEFAULT_WECHAT_CHUNK_CHARS: usize = 2400;

/// Extracts the most useful assistant final text from persisted session messages for a given task.
/// Prefers `phase == "final_answer"` replies when present so intermediate commentary is not echoed.
pub fn extract_task_reply_text(messages: &[MessageItem], task_id: &str) -> Option<String> {
    let mut final_answers: Vec<String> = Vec::new();
    let mut fallback_parts: Vec<String> = Vec::new();
    for msg in messages {
        if msg.task_id.as_deref() != Some(task_id) {
            continue;
        }
        if msg.role != "assistant" {
            continue;
        }
        let is_public_reply = matches!(msg.msg_type.as_str(), "text" | "agentMessage");
        if !is_public_reply {
            continue;
        }
        if let Some(text) = extract_text_field(&msg.content) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                if msg.content.get("phase").and_then(|v| v.as_str()) == Some("final_answer") {
                    final_answers.push(trimmed.to_string());
                } else {
                    fallback_parts.push(trimmed.to_string());
                }
            }
        }
    }
    if !final_answers.is_empty() {
        Some(final_answers.join("\n\n"))
    } else if !fallback_parts.is_empty() {
        Some(fallback_parts.join("\n\n"))
    } else {
        None
    }
}

fn extract_text_field(val: &serde_json::Value) -> Option<String> {
    if let Some(s) = val.get("text").and_then(|v| v.as_str()) {
        return Some(s.to_string());
    }
    if let Some(arr) = val.get("content").and_then(|v| v.as_array()) {
        let mut buf = String::new();
        for part in arr {
            if let Some(t) = part.get("text").and_then(|v| v.as_str()) {
                buf.push_str(t);
            }
        }
        if !buf.is_empty() {
            return Some(buf);
        }
    }
    None
}

/// Cleans Markdown constructs that read poorly in plain-text WeChat bubbles while
/// preserving code blocks, lists, and URLs.
pub fn format_for_wechat(markdown: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut in_code_block = false;

    for raw_line in markdown.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with("```") {
            in_code_block = !in_code_block;
            lines.push(raw_line.to_string());
            continue;
        }
        if in_code_block {
            lines.push(raw_line.to_string());
            continue;
        }
        // Convert ATX headings (# Heading) into clean bracketed section labels.
        let stripped = trimmed.trim_start_matches('#');
        if stripped.len() < trimmed.len() && stripped.starts_with(' ') {
            let heading = stripped.trim();
            if !heading.is_empty() {
                lines.push(format!("【{heading}】"));
                continue;
            }
        }
        lines.push(raw_line.to_string());
    }

    lines.join("\n").trim().to_string()
}

/// Splits long text into WeChat-friendly chunks while preferring paragraph/line boundaries
/// and closing/reopening fenced code blocks cleanly across chunks.
pub fn split_for_wechat(text: &str, max_chars: usize) -> Vec<String> {
    let max_chars = max_chars.max(200);
    let cleaned = format_for_wechat(text);
    if cleaned.chars().count() <= max_chars {
        return vec![cleaned];
    }

    let mut raw_chunks: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut current_len = 0usize;
    let mut open_fence: Option<String> = None;

    for line in cleaned.lines() {
        let line_len = line.chars().count() + 1;
        let is_fence = line.trim().starts_with("```");

        // Reserve space for potential closing fence and pagination suffix.
        let budget = max_chars.saturating_sub(32);

        if current_len + line_len > budget && !current.is_empty() {
            if open_fence.is_some() {
                current.push_str("\n```");
            }
            raw_chunks.push(current.trim_end().to_string());
            current.clear();
            current_len = 0;
            if let Some(fence) = &open_fence {
                current.push_str(fence);
                current.push('\n');
                current_len = fence.chars().count() + 1;
            }
        }

        if line_len > budget {
            // Hard-wrap an ultra-long single line cleanly on char boundaries.
            let mut slice_buf = String::new();
            let mut slice_len = 0usize;
            for ch in line.chars() {
                if slice_len >= budget {
                    if !current.is_empty() {
                        current.push('\n');
                    }
                    current.push_str(&slice_buf);
                    raw_chunks.push(current.trim_end().to_string());
                    current.clear();
                    current_len = 0;
                    slice_buf.clear();
                    slice_len = 0;
                }
                slice_buf.push(ch);
                slice_len += 1;
            }
            if !slice_buf.is_empty() {
                if !current.is_empty() {
                    current.push('\n');
                    current_len += 1;
                }
                current.push_str(&slice_buf);
                current_len += slice_len;
            }
        } else {
            if !current.is_empty() {
                current.push('\n');
                current_len += 1;
            }
            current.push_str(line);
            current_len += line.chars().count();
        }

        if is_fence {
            if open_fence.is_some() {
                open_fence = None;
            } else {
                open_fence = Some(line.trim().to_string());
            }
        }
    }

    if !current.trim().is_empty() {
        raw_chunks.push(current.trim_end().to_string());
    }

    let total = raw_chunks.len();
    if total <= 1 {
        return raw_chunks;
    }

    raw_chunks
        .into_iter()
        .enumerate()
        .map(|(idx, chunk)| format!("{chunk}\n\n[{}/{}]", idx + 1, total))
        .collect()
}

pub fn format_approval_prompt(req: &ApprovalRequestPayload, workspace_name: &str) -> String {
    let mut lines = vec![
        format!("⚠️ Orbit 待审批请求（项目：{workspace_name}）"),
        format!("类型：{}", req.kind),
        format!("内容：{}", req.summary),
    ];
    if let Some(cmd) = req.detail.get("command").and_then(|v| v.as_str()) {
        if !cmd.is_empty() && !req.summary.contains(cmd) {
            lines.push(format!("命令：{cmd}"));
        }
    }
    lines.push(String::new());
    lines.push("回复「允许」单次放行、「本会话允许」持续放行，或回复「拒绝」拦截。".to_string());
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn formats_headings_and_splits_preserving_code_blocks() {
        let mut body = String::from("## 检查结果\n\n```rust\n");
        for i in 0..40 {
            body.push_str(&format!("let line_{i} = \"some_long_identifier_value_{i}\";\n"));
        }
        body.push_str("```\n\n全部检查完毕。");

        let chunks = split_for_wechat(&body, 320);
        assert!(chunks.len() >= 3, "expected multiple chunks, got {}", chunks.len());
        assert!(chunks[0].starts_with("【检查结果】"));
        assert!(chunks[0].contains("[1/"));
        for chunk in &chunks {
            let fence_count = chunk.matches("```").count();
            assert_eq!(fence_count % 2, 0, "unbalanced fence in chunk:\n{chunk}");
        }
    }

    #[test]
    fn extracts_task_reply_text_ignoring_reasoning_and_other_tasks() {
        let items = vec![
            MessageItem {
                id: "1".into(),
                session_id: "s".into(),
                task_id: Some("t1".into()),
                native_item_id: None,
                seq: 1,
                role: "assistant".into(),
                msg_type: "reasoning".into(),
                content: json!({ "text": "thinking..." }),
                created_at: 1,
            },
            MessageItem {
                id: "2".into(),
                session_id: "s".into(),
                task_id: Some("t1".into()),
                native_item_id: None,
                seq: 2,
                role: "assistant".into(),
                msg_type: "agentMessage".into(),
                content: json!({ "text": "已修复问题。" }),
                created_at: 2,
            },
            MessageItem {
                id: "3".into(),
                session_id: "s".into(),
                task_id: Some("t2".into()),
                native_item_id: None,
                seq: 3,
                role: "assistant".into(),
                msg_type: "text".into(),
                content: json!({ "text": "其他任务" }),
                created_at: 3,
            },
        ];

        assert_eq!(
            extract_task_reply_text(&items, "t1").as_deref(),
            Some("已修复问题。")
        );
    }
}
