use std::collections::HashMap;
use std::sync::Arc;

use chrono::Utc;
use tokio::sync::RwLock;

use crate::models::{AgentType, RuntimeInfo, RuntimeStatus};

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RuntimePoolKey {
    pub agent_type: AgentType,
    pub provider_id: String,
    pub config_version: String,
}

/// Tracks active and idle Agent runtimes keyed by provider snapshot so config updates
/// never interrupt already-running tasks.
#[derive(Debug, Default, Clone)]
pub struct RuntimePool {
    inner: Arc<RwLock<HashMap<String, RuntimeInfo>>>,
    key_index: Arc<RwLock<HashMap<RuntimePoolKey, String>>>,
}

impl RuntimePool {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn find_reusable(&self, key: &RuntimePoolKey) -> Option<RuntimeInfo> {
        let index = self.key_index.read().await;
        let runtime_id = index.get(key)?;
        let map = self.inner.read().await;
        let info = map.get(runtime_id)?;
        match info.status {
            RuntimeStatus::Ready | RuntimeStatus::Running | RuntimeStatus::Idle => {
                Some(info.clone())
            }
            _ => None,
        }
    }

    pub async fn register(&self, info: RuntimeInfo) {
        let key = RuntimePoolKey {
            agent_type: info.agent_type,
            provider_id: info.provider_id.clone(),
            config_version: info.config_version.clone(),
        };
        self.key_index.write().await.insert(key, info.id.clone());
        self.inner.write().await.insert(info.id.clone(), info);
    }

    pub async fn update_status(&self, runtime_id: &str, status: RuntimeStatus) {
        if let Some(info) = self.inner.write().await.get_mut(runtime_id) {
            info.status = status;
            info.last_active_at = Utc::now().timestamp_millis();
        }
    }

    pub async fn increment_active_tasks(&self, runtime_id: &str) {
        if let Some(info) = self.inner.write().await.get_mut(runtime_id) {
            info.active_tasks += 1;
            info.status = RuntimeStatus::Running;
            info.last_active_at = Utc::now().timestamp_millis();
        }
    }

    pub async fn decrement_active_tasks(&self, runtime_id: &str) {
        if let Some(info) = self.inner.write().await.get_mut(runtime_id) {
            info.active_tasks = info.active_tasks.saturating_sub(1);
            if info.active_tasks == 0 && info.status == RuntimeStatus::Running {
                info.status = RuntimeStatus::Idle;
            }
            info.last_active_at = Utc::now().timestamp_millis();
        }
    }

    pub async fn list(&self) -> Vec<RuntimeInfo> {
        self.inner.read().await.values().cloned().collect()
    }

    pub async fn remove(&self, runtime_id: &str) -> Option<RuntimeInfo> {
        let removed = self.inner.write().await.remove(runtime_id)?;
        let key = RuntimePoolKey {
            agent_type: removed.agent_type,
            provider_id: removed.provider_id.clone(),
            config_version: removed.config_version.clone(),
        };
        let mut index = self.key_index.write().await;
        if index.get(&key).map(|id| id == runtime_id).unwrap_or(false) {
            index.remove(&key);
        }
        Some(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn isolates_runtimes_by_config_version() {
        let pool = RuntimePool::new();
        let v1 = RuntimeInfo {
            id: "rt-1".into(),
            agent_type: AgentType::Codex,
            provider_id: "prov-a".into(),
            config_version: "v1".into(),
            process_id: Some(100),
            status: RuntimeStatus::Ready,
            active_tasks: 0,
            created_at: 1,
            last_active_at: 1,
        };
        pool.register(v1).await;

        let found_v1 = pool
            .find_reusable(&RuntimePoolKey {
                agent_type: AgentType::Codex,
                provider_id: "prov-a".into(),
                config_version: "v1".into(),
            })
            .await;
        let found_v2 = pool
            .find_reusable(&RuntimePoolKey {
                agent_type: AgentType::Codex,
                provider_id: "prov-a".into(),
                config_version: "v2".into(),
            })
            .await;

        assert!(found_v1.is_some());
        assert!(found_v2.is_none());
    }
}
