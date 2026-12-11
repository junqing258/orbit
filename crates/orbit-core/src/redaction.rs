/// Masks common API keys and Bearer tokens so plaintext secrets never reach logs or UI errors.
pub fn redact_secrets(input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    let mut rest = input;

    while !rest.is_empty() {
        if let Some(pos) = find_next_secret(rest) {
            output.push_str(&rest[..pos.prefix_end]);
            output.push_str("***");
            rest = &rest[pos.secret_end..];
        } else {
            output.push_str(rest);
            break;
        }
    }

    output
}

struct SecretSpan {
    prefix_end: usize,
    secret_end: usize,
}

fn find_next_secret(s: &str) -> Option<SecretSpan> {
    let patterns = [
        "sk-",
        "Bearer ",
        "api_key=",
        "OPENAI_API_KEY=",
        "bot_token=",
        "context_token=",
        "ilink_bot_token=",
        "\"bot_token\":\"",
        "\"context_token\":\"",
        "\"bot_token\": \"",
        "\"context_token\": \"",
    ];
    let mut best: Option<(usize, &str)> = None;

    for pat in patterns {
        if let Some(idx) = s.find(pat) {
            match best {
                None => best = Some((idx, pat)),
                Some((best_idx, _)) if idx < best_idx => best = Some((idx, pat)),
                _ => {}
            }
        }
    }

    let (idx, pat) = best?;
    let prefix_end = idx + pat.len();
    let tail = &s[prefix_end..];
    let token_len = tail
        .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ',' | ';' | ')' | '}'))
        .unwrap_or(tail.len());

    if token_len == 0 {
        return None;
    }

    Some(SecretSpan {
        prefix_end,
        secret_end: prefix_end + token_len,
    })
}

#[cfg(test)]
mod tests {
    use super::redact_secrets;

    #[test]
    fn masks_api_keys_and_bearer_tokens() {
        let raw = "Authorization: Bearer secret_token_123 and key sk-proj-abcdef999";
        let masked = redact_secrets(raw);
        assert!(!masked.contains("secret_token_123"));
        assert!(!masked.contains("proj-abcdef999"));
        assert!(masked.contains("Bearer ***"));
        assert!(masked.contains("sk-***"));
    }

    #[test]
    fn masks_bot_and_context_tokens() {
        let raw = r#"{"bot_token":"wx_bot_secret_999","context_token":"ctx_abc_123"} bot_token=raw_tok"#;
        let masked = redact_secrets(raw);
        assert!(!masked.contains("wx_bot_secret_999"));
        assert!(!masked.contains("ctx_abc_123"));
        assert!(!masked.contains("raw_tok"));
        assert!(masked.contains("\"bot_token\":\"***\""));
        assert!(masked.contains("\"context_token\":\"***\""));
        assert!(masked.contains("bot_token=***"));
    }
}
