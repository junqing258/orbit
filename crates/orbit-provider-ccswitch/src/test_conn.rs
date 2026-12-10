use std::time::{Duration, Instant};

use orbit_core::redact_secrets;
use serde::{Deserialize, Serialize};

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
