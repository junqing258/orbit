use std::collections::VecDeque;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestRouteDiagnostic {
    pub runtime_id: String,
    pub session_id: String,
    pub task_id: String,
    pub native_session_id: String,
    pub native_turn_id: Option<String>,
    pub provider_id: String,
    pub config_version: String,
    pub model: Option<String>,
    pub selected_base_url: Option<String>,
    pub model_provider: Option<String>,
    pub effective_base_url: Option<String>,
    pub endpoint: Option<String>,
    pub config_source: String,
    pub observed_endpoint: Option<String>,
    pub status: String,
    pub started_at: i64,
    pub finished_at: Option<i64>,
}

#[derive(Clone)]
pub(crate) struct ThreadRoute {
    pub model_provider: String,
    pub base_url: Option<String>,
    pub endpoint: Option<String>,
    pub source: String,
}

impl ThreadRoute {
    pub fn from_definition(provider: String, definition: &Value, source: &str) -> Self {
        let base_url = definition["base_url"].as_str().and_then(safe_url);
        let endpoint = base_url.as_deref().and_then(|base| {
            let mut url = Url::parse(base).ok()?;
            url.set_path(&format!("{}/responses", url.path().trim_end_matches('/')));
            Some(url.to_string())
        });
        Self {
            model_provider: provider,
            base_url,
            endpoint,
            source: source.into(),
        }
    }
}

pub(crate) fn safe_url(value: &str) -> Option<String> {
    let mut url = Url::parse(value).ok()?;
    if !matches!(url.scheme(), "http" | "https" | "ws" | "wss") {
        return None;
    }
    url.set_username("").ok()?;
    url.set_password(None).ok()?;
    url.set_query(None);
    url.set_fragment(None);
    Some(url.to_string())
}

pub(crate) fn observed_url(message: &str) -> Option<String> {
    // Codex HTTP errors carry `url: ...`. Avoid guessing from other URLs in a
    // provider's error body, which may contain documentation or support links.
    let value = message.rsplit_once("url: ")?.1;
    let value = value
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | '"' | ')' | '\''))
        .next()?;
    safe_url(value)
}

pub(crate) fn observe_notification(
    history: &mut VecDeque<RequestRouteDiagnostic>,
    runtime_id: &str,
    message: &Value,
) {
    let method = message["method"].as_str().unwrap_or_default();
    if !matches!(method, "error" | "turn/completed") {
        return;
    }
    let params = &message["params"];
    let Some(thread_id) = params["threadId"].as_str() else {
        return;
    };
    let turn_id = params["turnId"]
        .as_str()
        .or_else(|| params.pointer("/turn/id").and_then(Value::as_str));
    let matching = history.iter().rposition(|route| {
        route.runtime_id == runtime_id
            && route.native_session_id == thread_id
            && route.native_turn_id.as_deref() == turn_id
    });
    let index = matching.or_else(|| {
        history.iter().rposition(|route| {
            route.runtime_id == runtime_id
                && route.native_session_id == thread_id
                && route.native_turn_id.is_none()
        })
    });
    let Some(route) = index.and_then(|index| history.get_mut(index)) else {
        return;
    };
    if let Some(turn_id) = turn_id {
        route.native_turn_id = Some(turn_id.into());
    }
    let error = params
        .pointer("/turn/error/message")
        .or_else(|| params.pointer("/error/message"))
        .and_then(Value::as_str);
    if let Some(url) = error.and_then(observed_url) {
        route.observed_endpoint = Some(url);
    }
    if method == "turn/completed" {
        route.status = params
            .pointer("/turn/status")
            .and_then(Value::as_str)
            .unwrap_or("completed")
            .into();
        route.finished_at = Some(chrono::Utc::now().timestamp_millis());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn diagnostic_urls_preserve_routing_paths_and_strip_credentials() {
        let route = ThreadRoute::from_definition(
            "custom".into(),
            &json!({
                "base_url": "https://user:secret@gateway.example/api/coding/v3/?api_key=secret#token"
            }),
            "codex_config",
        );
        assert_eq!(
            route.base_url.as_deref(),
            Some("https://gateway.example/api/coding/v3/")
        );
        assert_eq!(
            route.endpoint.as_deref(),
            Some("https://gateway.example/api/coding/v3/responses")
        );
    }

    #[test]
    fn reported_http_url_is_evidence_and_support_links_are_not() {
        let message = "503: see https://docs.example/help, url: https://user:secret@www.juapi.net/v1/responses?api_key=secret, request id: test";
        assert_eq!(
            observed_url(message).as_deref(),
            Some("https://www.juapi.net/v1/responses")
        );
        assert!(observed_url("see https://docs.example/help").is_none());
    }
}
