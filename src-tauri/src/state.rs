use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use notify::RecommendedWatcher;
use orbit_core::{Provider, RuntimePool};
use orbit_provider_ccswitch::{
    load_ccswitch_codex_providers, CcSwitchProviderRecord, CcSwitchStatus,
};
use orbit_runtime_codex::CodexAppServerAdapter;
use orbit_storage::{CredentialStore, OrbitDb};
use tokio::sync::RwLock;

#[derive(Debug, Clone)]
pub struct ActiveTaskRef {
    pub task_id: String,
    pub runtime_id: String,
    pub native_turn_id: String,
}

pub struct AppState {
    pub db: OrbitDb,
    pub credentials: CredentialStore,
    pub runtime_pool: RuntimePool,
    pub codex_adapter: Arc<CodexAppServerAdapter>,
    pub ccswitch_status: Arc<RwLock<CcSwitchStatus>>,
    pub ccswitch_records: Arc<RwLock<Vec<CcSwitchProviderRecord>>>,
    pub session_runtime_map: Arc<RwLock<HashMap<String, String>>>,
    pub native_to_orbit_session: Arc<RwLock<HashMap<String, String>>>,
    pub active_tasks_by_session: Arc<RwLock<HashMap<String, ActiveTaskRef>>>,
    pub watcher_guard: Mutex<Option<RecommendedWatcher>>,
}

impl AppState {
    pub fn initialize() -> orbit_core::Result<Self> {
        let db_path = OrbitDb::default_db_path()?;
        let db = OrbitDb::open(db_path)?;
        // A new app process owns no previous runtime or active task references.
        db.recover_inactive_sessions(None)?;
        let initial_cc = load_ccswitch_codex_providers();

        Ok(Self {
            db,
            credentials: CredentialStore::new(),
            runtime_pool: RuntimePool::new(),
            codex_adapter: Arc::new(CodexAppServerAdapter::new()),
            ccswitch_status: Arc::new(RwLock::new(initial_cc.status)),
            ccswitch_records: Arc::new(RwLock::new(initial_cc.records)),
            session_runtime_map: Arc::new(RwLock::new(HashMap::new())),
            native_to_orbit_session: Arc::new(RwLock::new(HashMap::new())),
            active_tasks_by_session: Arc::new(RwLock::new(HashMap::new())),
            watcher_guard: Mutex::new(None),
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
