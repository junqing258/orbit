use std::time::Duration;

use async_trait::async_trait;
use base64::Engine;
use chrono::Utc;
use qrcode::render::svg;
use qrcode::QrCode;
use reqwest::Client;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::channel::BotChannel;
use crate::formatter::{split_for_wechat, DEFAULT_WECHAT_CHUNK_CHARS};
use crate::types::{
    BotChannelKind, BotError, BotResult, InboundBotMessage, OutboundBotMessage, QrCodeStartPayload,
    QrLoginPhase, QrPollStatus, WeChatCredentials, DEFAULT_WECHAT_ILINK_BASE_URL,
};

#[derive(Debug, Clone)]
pub struct UpdatesBatch {
    pub messages: Vec<InboundBotMessage>,
    pub next_cursor: String,
    pub longpolling_timeout_ms: u64,
}

#[derive(Clone)]
pub struct WeChatILinkClient {
    http: Client,
    poll_http: Client,
}

impl Default for WeChatILinkClient {
    fn default() -> Self {
        Self::new()
    }
}

impl WeChatILinkClient {
    pub fn new() -> Self {
        let http = Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
            .expect("build reqwest client");
        let poll_http = Client::builder()
            .timeout(Duration::from_secs(45))
            .build()
            .expect("build reqwest long-poll client");
        Self { http, poll_http }
    }

    fn normalize_base_url(base_url: &str) -> String {
        let trimmed = base_url.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            DEFAULT_WECHAT_ILINK_BASE_URL.to_string()
        } else {
            trimmed.to_string()
        }
    }

    fn generate_wechat_uin() -> String {
        let bytes = Uuid::new_v4().into_bytes();
        let val = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
        base64::engine::general_purpose::STANDARD.encode(val.to_string())
    }

    pub fn render_qr_svg(content: &str) -> BotResult<String> {
        let code = QrCode::new(content.as_bytes())
            .map_err(|e| BotError::Protocol(format!("生成二维码失败: {e}")))?;
        Ok(code
            .render::<svg::Color<'_>>()
            .min_dimensions(220, 220)
            .quiet_zone(true)
            .dark_color(svg::Color("#111111"))
            .light_color(svg::Color("#ffffff"))
            .build())
    }

    pub async fn request_qr_code(
        &self,
        base_url: &str,
        channel_id: &str,
    ) -> BotResult<QrCodeStartPayload> {
        let base = Self::normalize_base_url(base_url);
        let url = format!("{base}/ilink/bot/get_bot_qrcode?bot_type=3");
        let resp = self
            .http
            .get(&url)
            .header("iLink-App-ClientVersion", "1")
            .send()
            .await
            .map_err(|e| BotError::Network(e.to_string()))?;

        if !resp.status().is_success() {
            return Err(BotError::Network(format!(
                "获取微信二维码失败 (HTTP {})",
                resp.status()
            )));
        }

        let body: Value = resp
            .json()
            .await
            .map_err(|e| BotError::Protocol(format!("解析二维码响应失败: {e}")))?;

        let qrcode = body
            .get("qrcode")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| BotError::Protocol("微信接口未返回 qrcode 字段".into()))?
            .to_string();

        let qrcode_url = body
            .get("qrcode_img_content")
            .or_else(|| body.get("qrcode_url"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(&qrcode)
            .to_string();

        let qr_svg = Self::render_qr_svg(&qrcode_url)?;

        Ok(QrCodeStartPayload {
            login_session_id: Uuid::new_v4().to_string(),
            channel_id: channel_id.to_string(),
            qrcode,
            qrcode_url,
            qr_svg,
        })
    }

    pub async fn poll_qr_status(&self, base_url: &str, qrcode: &str) -> BotResult<QrPollStatus> {
        let base = Self::normalize_base_url(base_url);
        let url = format!("{base}/ilink/bot/get_qrcode_status");
        let resp = self
            .poll_http
            .get(&url)
            .query(&[("qrcode", qrcode)])
            .header("iLink-App-ClientVersion", "1")
            .send()
            .await
            .map_err(|e| BotError::Network(e.to_string()))?;

        if !resp.status().is_success() {
            return Err(BotError::Network(format!(
                "轮询微信扫码状态失败 (HTTP {})",
                resp.status()
            )));
        }

        let body: Value = resp
            .json()
            .await
            .map_err(|e| BotError::Protocol(format!("解析扫码状态失败: {e}")))?;

        let status = body
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("wait")
            .to_lowercase();

        match status.as_str() {
            "wait" => Ok(QrPollStatus {
                phase: QrLoginPhase::Wait,
                message: Some("请使用手机微信扫描二维码".into()),
                credentials: None,
            }),
            "scaned" | "scanned" => Ok(QrPollStatus {
                phase: QrLoginPhase::Scanned,
                message: Some("已扫码，请在手机微信上点击确认登录".into()),
                credentials: None,
            }),
            "expired" => Ok(QrPollStatus {
                phase: QrLoginPhase::Expired,
                message: Some("二维码已过期，请点击刷新重新扫码".into()),
                credentials: None,
            }),
            "confirmed" => {
                let bot_token = body
                    .get("bot_token")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| BotError::Protocol("扫码确认成功但缺少 bot_token".into()))?
                    .to_string();
                let ilink_bot_id = body
                    .get("ilink_bot_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let ilink_user_id = body
                    .get("ilink_user_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let resolved_base_url = body
                    .get("baseurl")
                    .or_else(|| body.get("base_url"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(Self::normalize_base_url)
                    .unwrap_or(base);

                Ok(QrPollStatus {
                    phase: QrLoginPhase::Confirmed,
                    message: Some("微信 Bot 绑定成功".into()),
                    credentials: Some(WeChatCredentials {
                        bot_token,
                        ilink_bot_id,
                        ilink_user_id,
                        base_url: resolved_base_url,
                    }),
                })
            }
            other => Ok(QrPollStatus {
                phase: QrLoginPhase::Error,
                message: Some(format!("未知扫码状态: {other}")),
                credentials: None,
            }),
        }
    }

    pub async fn get_updates(
        &self,
        base_url: &str,
        bot_token: &str,
        cursor: &str,
        channel_id: &str,
    ) -> BotResult<UpdatesBatch> {
        let base = Self::normalize_base_url(base_url);
        let url = format!("{base}/ilink/bot/getupdates");

        let payload = json!({
            "get_updates_buf": cursor,
            "base_info": {
                "channel_version": env!("CARGO_PKG_VERSION"),
                "bot_agent": "Orbit",
            }
        });

        let resp = match self
            .poll_http
            .post(&url)
            .header("Content-Type", "application/json")
            .header("AuthorizationType", "ilink_bot_token")
            .header("Authorization", format!("Bearer {bot_token}"))
            .header("X-WECHAT-UIN", Self::generate_wechat_uin())
            .header("iLink-App-ClientVersion", "1")
            .json(&payload)
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(err) if err.is_timeout() => {
                // Normal idle long-poll timeout: return empty batch and immediately poll again.
                return Ok(UpdatesBatch {
                    messages: Vec::new(),
                    next_cursor: cursor.to_string(),
                    longpolling_timeout_ms: 35_000,
                });
            }
            Err(err) => return Err(BotError::Network(err.to_string())),
        };

        if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 {
            return Err(BotError::AuthExpired);
        }
        if !resp.status().is_success() {
            return Err(BotError::Network(format!(
                "拉取微信消息失败 (HTTP {})",
                resp.status()
            )));
        }

        let body: Value = resp
            .json()
            .await
            .map_err(|e| BotError::Protocol(format!("解析 getupdates 响应失败: {e}")))?;

        let errcode = body
            .get("errcode")
            .and_then(Value::as_i64)
            .or_else(|| body.get("ret").and_then(Value::as_i64))
            .unwrap_or(0);

        if errcode == -14 {
            return Err(BotError::AuthExpired);
        }
        if errcode != 0 {
            let errmsg = body
                .get("errmsg")
                .and_then(Value::as_str)
                .unwrap_or("unknown error");
            return Err(BotError::Protocol(format!(
                "getupdates 返回错误 ({errcode}): {errmsg}"
            )));
        }

        let next_cursor = body
            .get("get_updates_buf")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| cursor.to_string());

        let longpolling_timeout_ms = body
            .get("longpolling_timeout_ms")
            .and_then(Value::as_u64)
            .unwrap_or(35_000);

        let mut messages = Vec::new();
        if let Some(arr) = body.get("msgs").and_then(Value::as_array) {
            if !arr.is_empty() {
                tracing::info!(
                    channel_id,
                    raw_count = arr.len(),
                    "WeChat iLink getupdates received messages"
                );
            }
            for item in arr {
                if let Some(msg) = parse_inbound_msg(channel_id, item) {
                    messages.push(msg);
                } else {
                    tracing::debug!(
                        channel_id,
                        message_type = ?item.get("message_type"),
                        "skipped non-user or non-text WeChat message"
                    );
                }
            }
        }

        Ok(UpdatesBatch {
            messages,
            next_cursor,
            longpolling_timeout_ms,
        })
    }

    pub async fn send_text_message(
        &self,
        base_url: &str,
        bot_token: &str,
        to_user_id: &str,
        context_token: Option<&str>,
        text: &str,
    ) -> BotResult<()> {
        let base = Self::normalize_base_url(base_url);
        let url = format!("{base}/ilink/bot/sendmessage");
        let chunks = split_for_wechat(text, DEFAULT_WECHAT_CHUNK_CHARS);

        for (idx, chunk) in chunks.iter().enumerate() {
            if idx > 0 {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            let client_id = format!(
                "orbit-bot-{}-{}",
                Utc::now().timestamp_millis(),
                &Uuid::new_v4().to_string()[..8]
            );
            let mut msg_obj = json!({
                "from_user_id": "",
                "to_user_id": to_user_id,
                "client_id": client_id,
                "message_type": 2,
                "message_state": 2,
                "item_list": [
                    {
                        "type": 1,
                        "text_item": {
                            "text": chunk
                        }
                    }
                ]
            });
            if let Some(ctx) = context_token.filter(|s| !s.trim().is_empty()) {
                msg_obj["context_token"] = Value::String(ctx.to_string());
            }

            let payload = json!({
                "msg": msg_obj,
                "base_info": {
                    "channel_version": env!("CARGO_PKG_VERSION"),
                    "bot_agent": "Orbit",
                }
            });

            let resp = self
                .http
                .post(&url)
                .header("Content-Type", "application/json")
                .header("AuthorizationType", "ilink_bot_token")
                .header("Authorization", format!("Bearer {bot_token}"))
                .header("X-WECHAT-UIN", Self::generate_wechat_uin())
                .header("iLink-App-ClientVersion", "1")
                .json(&payload)
                .send()
                .await
                .map_err(|e| BotError::Network(e.to_string()))?;

            if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 {
                return Err(BotError::AuthExpired);
            }
            if !resp.status().is_success() {
                return Err(BotError::Network(format!(
                    "发送微信消息失败 (HTTP {})",
                    resp.status()
                )));
            }

            // Some deployments return an empty 200 body; treat empty body as ok.
            let raw_text = resp
                .text()
                .await
                .map_err(|e| BotError::Network(e.to_string()))?;
            if raw_text.trim().is_empty() {
                continue;
            }
            if let Ok(body) = serde_json::from_str::<Value>(&raw_text) {
                let code = body
                    .get("errcode")
                    .and_then(Value::as_i64)
                    .or_else(|| body.get("ret").and_then(Value::as_i64))
                    .unwrap_or(0);
                if code == -14 {
                    return Err(BotError::AuthExpired);
                }
                if code == -2 {
                    return Err(BotError::ContextExpired);
                }
                if code != 0 {
                    let errmsg = body
                        .get("errmsg")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown error");
                    return Err(BotError::Protocol(format!(
                        "sendmessage 返回错误 ({code}): {errmsg}"
                    )));
                }
            }
        }

        Ok(())
    }
}

fn parse_inbound_msg(channel_id: &str, item: &Value) -> Option<InboundBotMessage> {
    // Skip bot self-echo messages (message_type == 2).
    if item.get("message_type").and_then(Value::as_i64) == Some(2) {
        return None;
    }

    let peer_id = item
        .get("from_user_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();

    let text = extract_inbound_text(item)?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }

    let external_msg_id = item
        .get("message_id")
        .or_else(|| item.get("msg_id"))
        .or_else(|| item.get("seq"))
        .and_then(|v| {
            v.as_str()
                .map(ToString::to_string)
                .or_else(|| v.as_i64().map(|n| n.to_string()))
                .or_else(|| v.as_u64().map(|n| n.to_string()))
        });

    let context_token = item
        .get("context_token")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(ToString::to_string);

    let created_at = item
        .get("create_time_ms")
        .and_then(Value::as_i64)
        .or_else(|| {
            item.get("create_time")
                .and_then(Value::as_i64)
                .map(|secs| if secs < 10_000_000_000 { secs * 1000 } else { secs })
        })
        .unwrap_or_else(|| Utc::now().timestamp_millis());

    Some(InboundBotMessage {
        channel_id: channel_id.to_string(),
        external_msg_id,
        peer_id,
        text: trimmed.to_string(),
        context_token,
        created_at,
    })
}

fn extract_inbound_text(item: &Value) -> Option<String> {
    if let Some(list) = item.get("item_list").and_then(Value::as_array) {
        let mut collected = Vec::new();
        for entry in list {
            let entry_type = entry.get("type").and_then(Value::as_i64).unwrap_or(0);
            if entry_type == 1 {
                if let Some(t) = entry
                    .get("text_item")
                    .and_then(|ti| ti.get("text"))
                    .and_then(Value::as_str)
                {
                    if !t.trim().is_empty() {
                        collected.push(t.to_string());
                    }
                }
            } else if entry_type == 3 {
                // Voice message with server-transcribed text.
                if let Some(t) = entry
                    .get("voice_item")
                    .and_then(|vi| vi.get("text"))
                    .and_then(Value::as_str)
                {
                    if !t.trim().is_empty() {
                        collected.push(t.to_string());
                    }
                }
            }
        }
        if !collected.is_empty() {
            return Some(collected.join("\n"));
        }
    }

    item.get("content")
        .or_else(|| item.get("text"))
        .and_then(Value::as_str)
        .map(ToString::to_string)
}

#[derive(Clone)]
pub struct WeChatILinkChannel {
    channel_id: String,
    base_url: String,
    bot_token: String,
    client: WeChatILinkClient,
}

impl WeChatILinkChannel {
    pub fn new(channel_id: String, base_url: String, bot_token: String) -> Self {
        Self {
            channel_id,
            base_url,
            bot_token,
            client: WeChatILinkClient::new(),
        }
    }

    pub fn client(&self) -> &WeChatILinkClient {
        &self.client
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn bot_token(&self) -> &str {
        &self.bot_token
    }
}

#[async_trait]
impl BotChannel for WeChatILinkChannel {
    fn channel_id(&self) -> &str {
        &self.channel_id
    }

    fn kind(&self) -> BotChannelKind {
        BotChannelKind::WechatIlink
    }

    async fn send_message(&self, message: OutboundBotMessage) -> BotResult<()> {
        self.client
            .send_text_message(
                &self.base_url,
                &self.bot_token,
                &message.peer_id,
                message.context_token.as_deref(),
                &message.text,
            )
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_mock_ilink_server<F>(handler: F) -> String
    where
        F: Fn(&str, &str, &str) -> (u16, String) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handler = Arc::new(handler);

        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let handler = handler.clone();
                tokio::spawn(async move {
                    let mut raw = Vec::new();
                    let mut tmp = [0u8; 4096];
                    let header_end = loop {
                        let n = stream.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        raw.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                            break pos + 4;
                        }
                    };
                    let headers_str = String::from_utf8_lossy(&raw[..header_end]).to_string();
                    let content_len: usize = headers_str
                        .lines()
                        .find_map(|line| {
                            let (k, v) = line.split_once(':')?;
                            if k.eq_ignore_ascii_case("content-length") {
                                v.trim().parse().ok()
                            } else {
                                None
                            }
                        })
                        .unwrap_or(0);
                    while raw.len() < header_end + content_len {
                        let n = stream.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        raw.extend_from_slice(&tmp[..n]);
                    }
                    let mut lines = headers_str.lines();
                    let first = lines.next().unwrap_or_default();
                    let mut parts = first.split_whitespace();
                    let method = parts.next().unwrap_or("GET");
                    let path = parts.next().unwrap_or("/");
                    let body = String::from_utf8_lossy(&raw[header_end..]).to_string();
                    let (status, resp_body) = handler(method, path, &body);
                    let resp = format!(
                        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                        resp_body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        format!("http://{addr}")
    }

    #[tokio::test]
    async fn qr_login_flow_renders_svg_and_returns_credentials() {
        let step = Arc::new(Mutex::new(0usize));
        let step_clone = step.clone();
        let base = spawn_mock_ilink_server(move |_method, path, _body| {
            if path.starts_with("/ilink/bot/get_bot_qrcode") {
                return (
                    200,
                    json!({
                        "qrcode": "qrc_test_1",
                        "qrcode_img_content": "https://weixin.qq.com/x/demo"
                    })
                    .to_string(),
                );
            }
            if path.starts_with("/ilink/bot/get_qrcode_status") {
                let mut guard = step_clone.lock().unwrap();
                *guard += 1;
                return match *guard {
                    1 => (200, json!({ "status": "wait" }).to_string()),
                    2 => (200, json!({ "status": "scaned" }).to_string()),
                    _ => (
                        200,
                        json!({
                            "status": "confirmed",
                            "bot_token": "tok_secret_123",
                            "ilink_bot_id": "bot1@im.bot",
                            "ilink_user_id": "user1@im.wechat",
                            "baseurl": "https://ilinkai.weixin.qq.com"
                        })
                        .to_string(),
                    ),
                };
            }
            (404, "{}".into())
        })
        .await;

        let client = WeChatILinkClient::new();
        let start = client.request_qr_code(&base, "wechat-default").await.unwrap();
        assert_eq!(start.qrcode, "qrc_test_1");
        assert!(start.qr_svg.contains("<svg"));

        assert_eq!(
            client.poll_qr_status(&base, "qrc_test_1").await.unwrap().phase,
            QrLoginPhase::Wait
        );
        assert_eq!(
            client.poll_qr_status(&base, "qrc_test_1").await.unwrap().phase,
            QrLoginPhase::Scanned
        );
        let done = client.poll_qr_status(&base, "qrc_test_1").await.unwrap();
        assert_eq!(done.phase, QrLoginPhase::Confirmed);
        let creds = done.credentials.unwrap();
        assert_eq!(creds.bot_token, "tok_secret_123");
        assert_eq!(creds.ilink_user_id, "user1@im.wechat");
    }

    #[tokio::test]
    async fn get_updates_parses_items_skips_bot_echo_and_detects_auth_expired() {
        let base = spawn_mock_ilink_server(move |_method, path, body| {
            if path == "/ilink/bot/getupdates" {
                if body.contains("expired-cursor") {
                    return (200, json!({ "errcode": -14, "errmsg": "session timeout" }).to_string());
                }
                return (
                    200,
                    json!({
                        "ret": 0,
                        "get_updates_buf": "cursor-2",
                        "longpolling_timeout_ms": 35000,
                        "msgs": [
                            {
                                "message_id": 1001,
                                "from_user_id": "user1@im.wechat",
                                "message_type": 1,
                                "context_token": "ctx-live-1",
                                "item_list": [
                                    { "type": 1, "text_item": { "text": "帮我跑测试" } }
                                ]
                            },
                            {
                                "message_id": 1002,
                                "from_user_id": "bot@im.bot",
                                "message_type": 2,
                                "item_list": [
                                    { "type": 1, "text_item": { "text": "echo" } }
                                ]
                            },
                            {
                                "message_id": 1003,
                                "from_user_id": "user1@im.wechat",
                                "message_type": 1,
                                "context_token": "ctx-live-2",
                                "item_list": [
                                    { "type": 3, "voice_item": { "text": "语音转文字指令" } }
                                ]
                            }
                        ]
                    })
                    .to_string(),
                );
            }
            (404, "{}".into())
        })
        .await;

        let client = WeChatILinkClient::new();
        let batch = client
            .get_updates(&base, "tok", "cursor-1", "wechat-default")
            .await
            .unwrap();
        assert_eq!(batch.next_cursor, "cursor-2");
        assert_eq!(batch.messages.len(), 2);
        assert_eq!(batch.messages[0].text, "帮我跑测试");
        assert_eq!(batch.messages[0].context_token.as_deref(), Some("ctx-live-1"));
        assert_eq!(batch.messages[1].text, "语音转文字指令");

        let err = client
            .get_updates(&base, "tok", "expired-cursor", "wechat-default")
            .await
            .unwrap_err();
        assert!(matches!(err, BotError::AuthExpired));
    }

    #[tokio::test]
    async fn send_message_sends_ilink_envelope_and_detects_context_expired() {
        let captured = Arc::new(Mutex::new(Vec::<Value>::new()));
        let captured_clone = captured.clone();
        let base = spawn_mock_ilink_server(move |_method, path, body| {
            if path == "/ilink/bot/sendmessage" {
                let parsed: Value = serde_json::from_str(body).unwrap();
                let ctx = parsed["msg"]["context_token"].as_str().unwrap_or_default();
                if ctx == "stale-ctx" {
                    return (200, json!({ "ret": -2, "errmsg": "context expired" }).to_string());
                }
                captured_clone.lock().unwrap().push(parsed);
                return (200, json!({ "ret": 0 }).to_string());
            }
            (404, "{}".into())
        })
        .await;

        let client = WeChatILinkClient::new();
        client
            .send_text_message(&base, "tok", "user1@im.wechat", Some("ctx-ok"), "测试回复")
            .await
            .unwrap();

        let sent = captured.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["msg"]["to_user_id"], "user1@im.wechat");
        assert_eq!(sent[0]["msg"]["context_token"], "ctx-ok");
        assert_eq!(sent[0]["msg"]["message_type"], 2);
        assert_eq!(sent[0]["msg"]["item_list"][0]["text_item"]["text"], "测试回复");

        let err = client
            .send_text_message(&base, "tok", "user1@im.wechat", Some("stale-ctx"), "测试")
            .await
            .unwrap_err();
        assert!(matches!(err, BotError::ContextExpired));
    }
}
