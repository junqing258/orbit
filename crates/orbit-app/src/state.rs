use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use notify::RecommendedWatcher;
use orbit_core::{ApprovalRequestPayload, MessageItem, Provider, ProviderModel, RuntimePool, TaskStatus};
use orbit_provider_ccswitch::{
    load_ccswitch_codex_providers, CcSwitchProviderRecord, CcSwitchStatus,
};
use orbit_runtime_codex::CodexAppServerAdapter;
use orbit_static_server::StaticServerManager;
use orbit_storage::{CredentialStore, OrbitDb};
use tokio::sync::{broadcast, RwLock};
use url::Url;

use crate::bot::BotGateway;
use crate::static_server::to_server_config;

#[derive(Debug, Clone)]
pub struct ActiveTaskRef {
    pub task_id: String,
    pub runtime_id: String,
    pub native_turn_id: String,
}

pub struct RuntimeProviderConfig {
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub config_version: String,
    pub default_model: Option<String>,
    pub models: Vec<ProviderModel>,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub enum OrbitBridgeEvent {
    UserTurnStarted {
        session_id: String,
        task_id: String,
        prompt: String,
        from_bot: bool,
        internal_report: bool,
    },
    ItemUpsert(MessageItem),
    ApprovalRequested(ApprovalRequestPayload),
    ApprovalResolved {
        session_id: String,
        approval_id: String,
    },
    TaskStatusChanged {
        session_id: String,
        task_id: String,
        status: TaskStatus,
        error_message: Option<String>,
    },
}

/// 事件出口：后端只通过它向当前界面推送事件，不关心界面由桌面壳、浏览器还是测试提供。
pub trait EventSink: Send + Sync + 'static {
    fn emit(&self, event: &str, payload: serde_json::Value);
}

/// 丢弃全部事件的出口，供不关心界面的调用方和测试使用。
#[cfg_attr(not(test), allow(dead_code))]
pub struct NoopEventSink;

impl EventSink for NoopEventSink {
    fn emit(&self, _event: &str, _payload: serde_json::Value) {}
}

pub struct AppState {
    pub db: OrbitDb,
    /// 事件出口，`emit` 的唯一实现见 [`AppState::emit`]。
    pub events: Arc<dyn EventSink>,
    /// 当前用户的主目录，启动时解析一次；后端不再通过桌面壳查询。
    pub home_dir: PathBuf,
    pub credentials: CredentialStore,
    pub runtime_pool: RuntimePool,
    pub codex_adapter: Arc<CodexAppServerAdapter>,
    pub ccswitch_status: Arc<RwLock<CcSwitchStatus>>,
    pub ccswitch_records: Arc<RwLock<Vec<CcSwitchProviderRecord>>>,
    pub session_runtime_map: Arc<RwLock<HashMap<String, String>>>,
    pub native_to_orbit_session: Arc<RwLock<HashMap<String, String>>>,
    pub active_tasks_by_session: Arc<RwLock<HashMap<String, ActiveTaskRef>>>,
    pub pending_approvals_by_session: Arc<RwLock<HashMap<String, Vec<ApprovalRequestPayload>>>>,
    pub orbit_events_tx: broadcast::Sender<OrbitBridgeEvent>,
    pub watcher_guard: Mutex<Option<RecommendedWatcher>>,
    pub static_server: StaticServerManager,
    pub bot_gateway: BotGateway,
}

impl AppState {
    /// 向界面推送一个事件。事件名和内容与原来通过桌面壳发出的一致。
    pub fn emit(&self, event: &str, payload: impl serde::Serialize) {
        match serde_json::to_value(&payload) {
            Ok(payload) => self.events.emit(event, payload),
            Err(error) => tracing::warn!(event, %error, "could not serialize event payload"),
        }
    }

    pub async fn resolve_runtime_provider(
        &self,
        provider_id: &str,
    ) -> orbit_core::Result<RuntimeProviderConfig> {
        if provider_id == "default" {
            return Ok(RuntimeProviderConfig {
                base_url: None,
                api_key: None,
                config_version: "default".into(),
                default_model: None,
                models: Vec::new(),
            });
        }
        let (provider, api_key) = self
            .resolve_provider_with_secret(provider_id)
            .await?
            .ok_or_else(|| {
                orbit_core::OrbitError::Provider(format!(
                    "未找到所选供应商: {provider_id}，请重新选择供应商"
                ))
            })?;
        if !provider.enabled || provider.agent_type != orbit_core::AgentType::Codex {
            return Err(orbit_core::OrbitError::Provider(
                "所选供应商不可用于 Codex".into(),
            ));
        }
        let url = Url::parse(provider.base_url.trim()).map_err(|_| {
            orbit_core::OrbitError::Provider("所选供应商的 Base URL 无效，请检查供应商设置".into())
        })?;
        if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
            return Err(orbit_core::OrbitError::Provider(
                "所选供应商的 Base URL 必须是 HTTP(S) 地址".into(),
            ));
        }
        if provider.has_credential && api_key.as_deref().is_none_or(|key| key.trim().is_empty()) {
            return Err(orbit_core::OrbitError::Provider(
                "无法读取所选供应商的 API Key，请检查供应商设置".into(),
            ));
        }
        Ok(RuntimeProviderConfig {
            base_url: Some(provider.base_url.trim().to_string()),
            api_key,
            config_version: provider.config_version,
            default_model: provider.default_model,
            models: provider.models,
        })
    }

    pub fn initialize(events: Arc<dyn EventSink>) -> orbit_core::Result<Self> {
        Self::initialize_with_db_path(events, OrbitDb::default_db_path()?)
    }

    /// 用指定数据库路径初始化状态，供独立服务和隔离测试使用。
    pub fn initialize_with_db_path(
        events: Arc<dyn EventSink>,
        db_path: PathBuf,
    ) -> orbit_core::Result<Self> {
        Self::initialize_with_db_path_and_credentials(events, db_path, CredentialStore::new())
    }

    /// 使用显式凭据存储初始化（桌面开发实例用本地 fallback 文件，禁用系统 Keychain）。
    pub fn initialize_with_db_path_and_credentials(
        events: Arc<dyn EventSink>,
        db_path: PathBuf,
        credentials: CredentialStore,
    ) -> orbit_core::Result<Self> {
        let db = OrbitDb::open(db_path)?;
        // 新启动的应用进程不持有任何先前的运行时或活跃任务引用。
        db.recover_inactive_sessions(None)?;
        let initial_cc = load_ccswitch_codex_providers();
        let initial_settings = db.load_settings().unwrap_or_default();
        let static_server =
            StaticServerManager::new(to_server_config(&initial_settings.static_server));

        let (orbit_events_tx, _) = broadcast::channel(512);

        Ok(Self {
            db,
            events,
            home_dir: dirs::home_dir().unwrap_or_else(std::env::temp_dir),
            credentials,
            runtime_pool: RuntimePool::new(),
            codex_adapter: Arc::new(CodexAppServerAdapter::new()),
            ccswitch_status: Arc::new(RwLock::new(initial_cc.status)),
            ccswitch_records: Arc::new(RwLock::new(initial_cc.records)),
            session_runtime_map: Arc::new(RwLock::new(HashMap::new())),
            native_to_orbit_session: Arc::new(RwLock::new(HashMap::new())),
            active_tasks_by_session: Arc::new(RwLock::new(HashMap::new())),
            pending_approvals_by_session: Arc::new(RwLock::new(HashMap::new())),
            orbit_events_tx,
            watcher_guard: Mutex::new(None),
            static_server,
            bot_gateway: BotGateway::new(),
        })
    }

    /// 用内存数据库构造一个不连接任何外部服务的状态，供单元测试使用。
    #[cfg(test)]
    pub(crate) fn in_memory(db: OrbitDb) -> Self {
        Self {
            db,
            events: Arc::new(NoopEventSink),
            home_dir: std::env::temp_dir(),
            credentials: CredentialStore::new(),
            runtime_pool: RuntimePool::new(),
            codex_adapter: Arc::new(CodexAppServerAdapter::new()),
            ccswitch_status: Arc::new(RwLock::new(CcSwitchStatus {
                installed: false,
                config_dir: None,
                source_format: None,
                provider_count: 0,
                last_error: None,
            })),
            ccswitch_records: Arc::new(RwLock::new(Vec::new())),
            session_runtime_map: Arc::new(RwLock::new(HashMap::new())),
            native_to_orbit_session: Arc::new(RwLock::new(HashMap::new())),
            active_tasks_by_session: Arc::new(RwLock::new(HashMap::new())),
            pending_approvals_by_session: Arc::new(RwLock::new(HashMap::new())),
            orbit_events_tx: broadcast::channel(64).0,
            watcher_guard: Mutex::new(None),
            static_server: StaticServerManager::new(orbit_static_server::StaticServerConfig {
                enabled: false,
                ..orbit_static_server::StaticServerConfig::default()
            }),
            bot_gateway: BotGateway::new(),
        }
    }

    /// 当前生效的默认供应商：优先跟随 CC Switch 中选中的 provider，
    /// 仅在 CC Switch 不可用或没有选中项时回退到 Orbit 自己保存的设置。
    pub async fn effective_default_provider_id(&self) -> Option<String> {
        let ccswitch_current = self
            .ccswitch_records
            .read()
            .await
            .iter()
            .find(|r| r.is_current && r.provider.enabled)
            .map(|r| r.provider.id.clone());
        ccswitch_current.or_else(|| {
            self.db
                .load_settings()
                .ok()
                .and_then(|settings| settings.default_provider_id)
        })
    }

    pub async fn all_providers(&self) -> orbit_core::Result<Vec<Provider>> {
        let mut list: Vec<Provider> = self
            .ccswitch_records
            .read()
            .await
            .iter()
            .map(|r| r.provider.clone())
            .collect();
        let custom = self.db.list_custom_providers()?;
        list.extend(custom);
        Ok(list)
    }

    pub async fn resolve_provider_with_secret(
        &self,
        provider_id: &str,
    ) -> orbit_core::Result<Option<(Provider, Option<String>)>> {
        if let Some(rec) = self
            .ccswitch_records
            .read()
            .await
            .iter()
            .find(|r| r.provider.id == provider_id)
        {
            return Ok(Some((rec.provider.clone(), rec.api_key.clone())));
        }

        let custom = self.db.list_custom_providers()?;
        if let Some(p) = custom.into_iter().find(|p| p.id == provider_id) {
            let secret = match &p.credential_ref {
                Some(cref) => self.credentials.get_secret(cref)?,
                None => None,
            };
            return Ok(Some((p, secret)));
        }

        Ok(None)
    }
}

#[cfg(test)]
mod routing_tests {
    use super::*;
    use orbit_core::{AgentType, ProviderSource};

    fn state_with_provider(base_url: &str, enabled: bool) -> AppState {
        AppState {
            db: OrbitDb::open_in_memory().unwrap(),
            events: Arc::new(NoopEventSink),
            home_dir: std::env::temp_dir(),
            credentials: CredentialStore::new(),
            runtime_pool: RuntimePool::new(),
            codex_adapter: Arc::new(CodexAppServerAdapter::new()),
            ccswitch_status: Arc::new(RwLock::new(CcSwitchStatus {
                installed: false,
                config_dir: None,
                source_format: None,
                provider_count: 1,
                last_error: None,
            })),
            ccswitch_records: Arc::new(RwLock::new(vec![CcSwitchProviderRecord {
                provider: Provider {
                    id: "selected".into(),
                    name: "Selected".into(),
                    source: ProviderSource::CcSwitch,
                    agent_type: AgentType::Codex,
                    base_url: base_url.into(),
                    credential_ref: None,
                    has_credential: true,
                    default_model: Some("deepseek-flash".into()),
                    models: vec![],
                    icon: None,
                    icon_color: None,
                    config_version: "snapshot-v1".into(),
                    enabled,
                    updated_at: 0,
                },
                api_key: Some("local-test-key".into()),
                is_current: false,
            }])),
            session_runtime_map: Arc::new(RwLock::new(HashMap::new())),
            native_to_orbit_session: Arc::new(RwLock::new(HashMap::new())),
            active_tasks_by_session: Arc::new(RwLock::new(HashMap::new())),
            pending_approvals_by_session: Arc::new(RwLock::new(HashMap::new())),
            orbit_events_tx: broadcast::channel(64).0,
            watcher_guard: Mutex::new(None),
            static_server: StaticServerManager::new(orbit_static_server::StaticServerConfig {
                enabled: false,
                ..orbit_static_server::StaticServerConfig::default()
            }),
            bot_gateway: BotGateway::new(),
        }
    }

    #[tokio::test]
    async fn missing_selected_provider_never_falls_back_to_cli() {
        let state = state_with_provider("https://selected.example/v1", true);
        assert!(state
            .resolve_runtime_provider("deleted-provider")
            .await
            .is_err());
    }

    #[tokio::test]
    async fn invalid_selected_provider_never_inherits_cli_config() {
        for (url, enabled) in [
            ("", true),
            ("   ", true),
            ("not-a-url", true),
            ("file:///tmp/provider", true),
            ("https://selected.example/v1", false),
        ] {
            let state = state_with_provider(url, enabled);
            assert!(
                state.resolve_runtime_provider("selected").await.is_err(),
                "url={url}, enabled={enabled}"
            );
        }
    }

    #[tokio::test]
    async fn default_provider_follows_ccswitch_selection() {
        let state = state_with_provider("https://selected.example/v1", true);
        let mut settings = state.db.load_settings().unwrap();
        settings.default_provider_id = Some("orbit-saved".into());
        state.db.save_settings(&settings).unwrap();

        assert_eq!(
            state.effective_default_provider_id().await.as_deref(),
            Some("orbit-saved")
        );

        {
            let mut records = state.ccswitch_records.write().await;
            records[0].is_current = true;
        }
        assert_eq!(
            state.effective_default_provider_id().await.as_deref(),
            Some("selected")
        );
    }

    #[tokio::test]
    async fn selected_provider_resolves_one_consistent_snapshot() {
        let state = state_with_provider("https://selected.example/v1", true);
        let resolved = state.resolve_runtime_provider("selected").await.unwrap();
        assert_eq!(
            resolved.base_url.as_deref(),
            Some("https://selected.example/v1")
        );
        assert_eq!(resolved.api_key.as_deref(), Some("local-test-key"));
        assert_eq!(resolved.config_version, "snapshot-v1");
        assert_eq!(resolved.default_model.as_deref(), Some("deepseek-flash"));
        let default = state.resolve_runtime_provider("default").await.unwrap();
        assert!(default.base_url.is_none());
        assert!(default.api_key.is_none());
    }
}
