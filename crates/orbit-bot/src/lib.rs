pub mod channel;
pub mod channels;
pub mod commands;
pub mod formatter;
pub mod types;

pub use channel::BotChannel;
pub use channels::{UpdatesBatch, WeChatILinkChannel, WeChatILinkClient};
pub use commands::{help_text, parse_bot_command, BotCommand};
pub use formatter::{
    extract_task_reply_text, format_approval_prompt, format_for_wechat, split_for_wechat,
    DEFAULT_WECHAT_CHUNK_CHARS,
};
pub use types::{
    BotChannelKind, BotChannelRuntimeState, BotConnectionStatus, BotError, BotResult,
    InboundBotMessage, OutboundBotMessage, QrCodeStartPayload, QrLoginPhase, QrPollStatus,
    WeChatChannelSettings, WeChatCredentials, DEFAULT_WECHAT_ILINK_BASE_URL,
};
