use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const DEFAULT_WECHAT_ILINK_BASE_URL: &str = "https://ilinkai.weixin.qq.com";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BotChannelKind {
    WechatIlink,
    WecomWs,
    FeishuWs,
    Telegram,
}

impl BotChannelKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::WechatIlink => "wechat_ilink",
            Self::WecomWs => "wecom_ws",
            Self::FeishuWs => "feishu_ws",
            Self::Telegram => "telegram",
        }
    }

    pub fn from_str_lossy(value: &str) -> Self {
        match value {
            "wecom_ws" => Self::WecomWs,
            "feishu_ws" => Self::FeishuWs,
            "telegram" => Self::Telegram,
            _ => Self::WechatIlink,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BotConnectionStatus {
    Unbound,
    Disconnected,
    Connecting,
    Connected,
    Reconnecting,
    AuthExpired,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QrLoginPhase {
    Wait,
    Scanned,
    Confirmed,
    Expired,
    Cancelled,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QrCodeStartPayload {
    pub login_session_id: String,
    pub channel_id: String,
    pub qrcode: String,
    pub qrcode_url: String,
    pub qr_svg: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeChatCredentials {
    pub bot_token: String,
    pub ilink_bot_id: String,
    pub ilink_user_id: String,
    pub base_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QrPollStatus {
    pub phase: QrLoginPhase,
    pub message: Option<String>,
    pub credentials: Option<WeChatCredentials>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundBotMessage {
    pub channel_id: String,
    pub external_msg_id: Option<String>,
    pub peer_id: String,
    pub text: String,
    pub context_token: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboundBotMessage {
    pub peer_id: String,
    pub text: String,
    pub context_token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotChannelRuntimeState {
    pub channel_id: String,
    pub status: BotConnectionStatus,
    pub last_error: Option<String>,
    pub last_active_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeChatChannelSettings {
    #[serde(default = "default_base_url")]
    pub base_url: String,
    #[serde(default)]
    pub get_updates_buf: String,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default = "default_true")]
    pub send_ack: bool,
    #[serde(default = "default_true")]
    pub forward_approvals: bool,
    #[serde(default = "default_true")]
    pub include_preview_links: bool,
    #[serde(default = "default_true")]
    pub sync_desktop_turns: bool,
    #[serde(default)]
    pub notify_other_sessions: bool,
    #[serde(default = "default_true")]
    pub auto_connect: bool,
}

fn default_base_url() -> String {
    DEFAULT_WECHAT_ILINK_BASE_URL.to_string()
}

fn default_true() -> bool {
    true
}

impl Default for WeChatChannelSettings {
    fn default() -> Self {
        Self {
            base_url: default_base_url(),
            get_updates_buf: String::new(),
            provider_id: None,
            model: None,
            send_ack: true,
            forward_approvals: true,
            include_preview_links: true,
            sync_desktop_turns: true,
            notify_other_sessions: false,
            auto_connect: true,
        }
    }
}

#[derive(Debug, Error)]
pub enum BotError {
    #[error("网络请求失败: {0}")]
    Network(String),
    #[error("微信登录凭证已过期，请重新扫码绑定")]
    AuthExpired,
    #[error("会话回复令牌(context_token)已过期，请在微信发送任意消息或 /last 重新获取结果")]
    ContextExpired,
    #[error("协议响应异常: {0}")]
    Protocol(String),
    #[error("配置无效: {0}")]
    Config(String),
}

pub type BotResult<T> = std::result::Result<T, BotError>;
