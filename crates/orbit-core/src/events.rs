use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::models::{MessageItem, Provider, RuntimeStatus, TaskFileChange, TaskStatus};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamDeltaKind {
    Text,
    Reasoning,
    CommandOutput,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamDelta {
    pub session_id: String,
    pub task_id: String,
    pub item_id: String,
    pub kind: StreamDeltaKind,
    pub delta: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequestPayload {
    pub approval_id: String,
    pub runtime_id: String,
    pub session_id: String,
    pub task_id: String,
    pub kind: String,
    pub summary: String,
    pub detail: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsagePayload {
    pub session_id: String,
    pub task_id: String,
    pub used_tokens: u64,
    pub context_window: Option<u64>,
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_output_tokens: u64,
    pub total_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "event", content = "payload", rename_all = "snake_case")]
pub enum AgentEvent {
    SessionTitleUpdated {
        session_id: String,
        title: String,
    },
    StreamDelta(StreamDelta),
    ItemUpsert(MessageItem),
    ApprovalRequested(ApprovalRequestPayload),
    TokenUsageUpdated(TokenUsagePayload),
    TaskStatusChanged {
        session_id: String,
        task_id: String,
        status: TaskStatus,
        error_message: Option<String>,
    },
    RuntimeStatusChanged {
        runtime_id: String,
        provider_id: String,
        config_version: String,
        status: RuntimeStatus,
        message: Option<String>,
    },
    ProviderConfigRefreshed {
        providers: Vec<Provider>,
        ccswitch_detected: bool,
    },
    TaskFilesUpdated {
        session_id: String,
        task_id: String,
        files: Vec<TaskFileChange>,
    },
}
