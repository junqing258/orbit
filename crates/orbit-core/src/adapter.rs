use std::collections::HashMap;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::events::AgentEvent;
use crate::models::{AgentType, MessageItem, ProviderModel};
use tokio::sync::broadcast;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCapabilities {
    pub supports_resume: bool,
    pub supports_interrupt: bool,
    pub supports_approval: bool,
    pub supports_reasoning_effort: bool,
    pub supports_dynamic_config_reload: bool,
    pub supports_attachments: bool,
}

#[derive(Debug, Clone)]
pub struct RuntimeSpawnSpec {
    pub runtime_id: String,
    pub agent_type: AgentType,
    pub provider_id: String,
    pub config_version: String,
    pub executable_path: String,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub env_overrides: HashMap<String, String>,
    pub models: Vec<ProviderModel>,
}

#[derive(Debug, Clone)]
pub struct RuntimeHandle {
    pub runtime_id: String,
    pub process_id: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionReq {
    pub session_id: String,
    pub cwd: String,
    pub model: Option<String>,
    pub approval_policy: Option<String>,
    pub sandbox_mode: Option<String>,
    #[serde(default)]
    pub developer_instructions: Option<String>,
    #[serde(default)]
    pub writable_roots: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSessionInfo {
    pub native_session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSessionSnapshot {
    pub native_session_id: String,
    pub messages: Vec<MessageItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TurnAttachment {
    pub path: String,
    pub name: String,
    #[serde(default = "default_attachment_kind")]
    pub kind: String,
}

fn default_attachment_kind() -> String {
    "file".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTurnReq {
    pub session_id: String,
    pub native_session_id: String,
    pub task_id: String,
    pub prompt: String,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub approval_policy: Option<String>,
    #[serde(default)]
    pub sandbox_mode: Option<String>,
    #[serde(default)]
    pub writable_roots: Vec<String>,
    #[serde(default)]
    pub attachments: Vec<TurnAttachment>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStarted {
    pub native_turn_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecisionKind {
    Accept,
    AcceptForSession,
    Decline,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecision {
    pub approval_id: String,
    pub decision: ApprovalDecisionKind,
}

#[async_trait]
pub trait AgentAdapter: Send + Sync {
    fn agent_type(&self) -> AgentType;
    fn capabilities(&self) -> AgentCapabilities;

    async fn start(&self, spec: RuntimeSpawnSpec) -> Result<RuntimeHandle>;
    async fn stop(&self, runtime_id: &str) -> Result<()>;

    async fn create_session(
        &self,
        runtime_id: &str,
        req: CreateSessionReq,
    ) -> Result<NativeSessionInfo>;

    async fn resume_session(
        &self,
        runtime_id: &str,
        native_session_id: &str,
    ) -> Result<NativeSessionSnapshot>;

    async fn resume_session_with_options(
        &self,
        runtime_id: &str,
        native_session_id: &str,
        _developer_instructions: Option<String>,
        _writable_roots: Vec<String>,
    ) -> Result<NativeSessionSnapshot> {
        self.resume_session(runtime_id, native_session_id).await
    }

    async fn send_turn(&self, runtime_id: &str, req: SendTurnReq) -> Result<TurnStarted>;
    async fn interrupt_turn(&self, runtime_id: &str, native_turn_id: &str) -> Result<()>;
    async fn respond_approval(&self, runtime_id: &str, req: ApprovalDecision) -> Result<()>;

    fn subscribe_events(&self) -> broadcast::Receiver<AgentEvent>;
}
