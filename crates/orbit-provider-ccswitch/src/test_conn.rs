use std::time::{Duration, Instant};

use orbit_core::{redact_secrets, ProviderModel};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTestResult {
    pub ok: bool,
    pub status_code: Option<u16>,
    pub latency_ms: u64,
    pub message: String,
}

pub async fn test_provider_connection(
    base_url: &str,
    api_key: Option<&str>,
) -> ProviderTestResult {
    let start = Instant::now();
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return ProviderTestResult {
            ok: false,
            status_code: None,
            latency_ms: 0,
            message: "Base URL 不能为空".into(),
        };
    }

    let endpoint = format!("{trimmed}/models");
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return ProviderTestResult {
                ok: false,
                status_code: None,
                latency_ms: start.elapsed().as_millis() as u64,
                message: redact_secrets(&format!("创建 HTTP 客户端失败: {e}")),
            }
        }
    };

    let mut req = client.get(&endpoint);
    if let Some(key) = api_key {
        if !key.trim().is_empty() {
            req = req.bearer_auth(key.trim());
        }
    }

    match req.send().await {
        Ok(resp) => {
            let code = resp.status().as_u16();
            let ok = resp.status().is_success();
            let msg = if ok {
                format!("连接成功 (HTTP {code})")
            } else {
                format!("服务端返回 HTTP {code}，请检查 Base URL 或 API Key")
            };
            ProviderTestResult {
                ok,
                status_code: Some(code),
                latency_ms: start.elapsed().as_millis() as u64,
                message: msg,
            }
        }
        Err(err) => ProviderTestResult {
            ok: false,
            status_code: None,
            latency_ms: start.elapsed().as_millis() as u64,
            message: redact_secrets(&format!("连接失败: {err}")),
        },
    }
}

/// Fetches available model IDs from an OpenAI-compatible `GET {base_url}/models` endpoint.
/// Returns an empty list on timeout, network error, or non-2xx status so callers can safely
/// fall back to local catalog models.
pub async fn fetch_provider_models(base_url: &str, api_key: Option<&str>) -> Vec<ProviderModel> {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Vec::new();
    }

    let endpoint = format!("{trimmed}/models");
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
    else {
        return Vec::new();
    };

    let mut req = client.get(&endpoint);
    if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
        req = req.bearer_auth(key);
    }

    let Ok(resp) = req.send().await else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(body) = resp.json::<Value>().await else {
        return Vec::new();
    };

    let items = body
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| body.get("models").and_then(Value::as_array));

    let Some(items) = items else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for item in items {
        let id = item
            .as_str()
            .or_else(|| item.get("id").and_then(Value::as_str))
            .or_else(|| item.get("model").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(id) = id else { continue };
        if out.iter().any(|m: &ProviderModel| m.id == id) {
            continue;
        }
        let display_name = item
            .get("displayName")
            .or_else(|| item.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != id)
            .map(ToString::to_string);
        let context_window = item
            .get("context_window")
            .or_else(|| item.get("contextWindow"))
            .or_else(|| item.get("max_model_len"))
            .and_then(Value::as_u64)
            .filter(|&w| w > 0);
        let auto_compact_token_limit = item
            .get("auto_compact_token_limit")
            .or_else(|| item.get("autoCompactTokenLimit"))
            .and_then(Value::as_u64)
            .filter(|&l| l > 0);
        out.push(ProviderModel {
            id: id.to_string(),
            display_name,
            reasoning_levels: Vec::new(),
            context_window,
            auto_compact_token_limit,
        });
    }
    out
}
