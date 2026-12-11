use async_trait::async_trait;

use crate::types::{BotChannelKind, BotResult, OutboundBotMessage};

/// Channel-agnostic outbound abstraction so additional IM platforms
/// (WeCom WebSocket, Feishu WebSocket, Telegram Long Polling) can plug into
/// the exact same Orbit BotGateway routing, session binding, and approval bridge.
#[async_trait]
pub trait BotChannel: Send + Sync {
    fn channel_id(&self) -> &str;
    fn kind(&self) -> BotChannelKind;
    async fn send_message(&self, message: OutboundBotMessage) -> BotResult<()>;
}
