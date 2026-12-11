use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentType {
    Codex,
    ClaudeCode,
    GeminiCli,
    OpenCode,
}

impl AgentType {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::ClaudeCode => "claude_code",
            Self::GeminiCli => "gemini_cli",
            Self::OpenCode => "open_code",
        }
    }

    pub fn from_str_lossy(value: &str) -> Self {
        match value {
            "claude_code" => Self::ClaudeCode,
            "gemini_cli" => Self::GeminiCli,
            "open_code" => Self::OpenCode,
            _ => Self::Codex,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderSource {
    CcSwitch,
    Custom,
}

impl ProviderSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::CcSwitch => "ccswitch",
            Self::Custom => "custom",
        }
    }

    pub fn from_str_lossy(value: &str) -> Self {
        match value {
            "ccswitch" => Self::CcSwitch,
            _ => Self::Custom,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeStatus {
    Created,
    Starting,
    Ready,
    Running,
    Idle,
    Failed,
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Idle,
    Running,
    WaitingApproval,
    Archived,
    Error,
}

impl SessionStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Running => "running",
            Self::WaitingApproval => "waiting_approval",
            Self::Archived => "archived",
            Self::Error => "error",
        }
    }

    pub fn from_str_lossy(value: &str) -> Self {
        match value {
            "running" => Self::Running,
            "waiting_approval" => Self::WaitingApproval,
            "archived" => Self::Archived,
            "error" => Self::Error,
            _ => Self::Idle,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Running,
    Completed,
    Interrupted,
    Failed,
}

impl TaskStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Interrupted => "interrupted",
            Self::Failed => "failed",
        }
    }

    pub fn from_str_lossy(value: &str) -> Self {
        match value {
            "completed" => Self::Completed,
            "interrupted" => Self::Interrupted,
            "failed" => Self::Failed,
            _ => Self::Running,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub root_path: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_opened_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModel {
    pub id: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub reasoning_levels: Vec<String>,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub auto_compact_token_limit: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String,
    pub name: String,
    pub source: ProviderSource,
    pub agent_type: AgentType,
    pub base_url: String,
    /// Reference key in OS Keyring or CC Switch read-only store. Never expose raw API keys to UI.
    pub credential_ref: Option<String>,
    pub has_credential: bool,
    pub default_model: Option<String>,
    #[serde(default)]
    pub models: Vec<ProviderModel>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub icon_color: Option<String>,
    pub config_version: String,
    pub enabled: bool,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub workspace_id: String,
    pub native_session_id: Option<String>,
    pub agent_type: AgentType,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub title: String,
    pub status: SessionStatus,
    pub is_archived: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInfo {
    pub id: String,
    pub agent_type: AgentType,
    pub provider_id: String,
    pub config_version: String,
    pub process_id: Option<u32>,
    pub status: RuntimeStatus,
    pub active_tasks: usize,
    pub created_at: i64,
    pub last_active_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub session_id: String,
    pub native_turn_id: Option<String>,
    pub runtime_id: Option<String>,
    pub provider_id: Option<String>,
    pub config_version: Option<String>,
    pub status: TaskStatus,
    pub error_message: Option<String>,
    pub started_at: i64,
    pub completed_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageItem {
    pub id: String,
    pub session_id: String,
    pub task_id: Option<String>,
    pub native_item_id: Option<String>,
    pub seq: i64,
    pub role: String,
    pub msg_type: String,
    pub content: Value,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskFileChange {
    pub id: String,
    pub task_id: String,
    pub session_id: String,
    pub rel_path: String,
    pub change_type: String,
    pub additions: u32,
    pub deletions: u32,
    pub base_hash: Option<String>,
    pub updated_at: i64,
}

fn default_true() -> bool {
    true
}

fn default_static_server_port() -> u16 {
    18420
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticServerSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub bind_lan: bool,
    #[serde(default = "default_static_server_port")]
    pub port: u16,
    #[serde(default)]
    pub root_dir: Option<String>,
    #[serde(default)]
    pub host_override: Option<String>,
    #[serde(default = "default_true")]
    pub auto_inject_prompt: bool,
}

impl Default for StaticServerSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            bind_lan: true,
            port: default_static_server_port(),
            root_dir: None,
            host_override: None,
            auto_inject_prompt: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub codex_path: Option<String>,
    pub default_provider_id: Option<String>,
    pub default_model: Option<String>,
    pub default_reasoning_effort: String,
    pub approval_policy: String,
    pub sandbox_mode: String,
    pub theme: String,
    #[serde(default)]
    pub static_server: StaticServerSettings,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            codex_path: None,
            default_provider_id: None,
            default_model: Some("gpt-5.3-codex".to_string()),
            default_reasoning_effort: "medium".to_string(),
            approval_policy: "on-request".to_string(),
            sandbox_mode: "workspace-write".to_string(),
            theme: "system".to_string(),
            static_server: StaticServerSettings::default(),
        }
    }
}
