use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use chrono::Utc;
use orbit_core::{
    AgentType, AppSettings, MessageItem, OrbitError, Provider, ProviderSource, Result, Session,
    SessionStatus, Task, TaskFileChange, TaskStatus, Workspace,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use uuid::Uuid;

use crate::migrations::MIGRATION_001_INIT;

#[derive(Clone)]
pub struct OrbitDb {
    conn: Arc<Mutex<Connection>>,
}

impl OrbitDb {
    pub fn default_db_path() -> Result<PathBuf> {
        let base = dirs::data_local_dir()
            .ok_or_else(|| OrbitError::Storage("unable to resolve local data directory".into()))?;
        let dir = base.join("Orbit");
        std::fs::create_dir_all(&dir)?;
        Ok(dir.join("orbit.db"))
    }

    pub fn open<P: AsRef<Path>>(path: P) -> Result<Self> {
        if let Some(parent) = path.as_ref().parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let conn = Connection::open(path)
            .map_err(|e| OrbitError::Storage(format!("failed to open sqlite db: {e}")))?;
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
        };
        db.migrate()?;
        Ok(db)
    }

    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()
            .map_err(|e| OrbitError::Storage(format!("failed to open in-memory sqlite: {e}")))?;
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
        };
        db.migrate()?;
        Ok(db)
    }

    fn migrate(&self) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| OrbitError::Storage(format!("db lock poisoned: {e}")))?;
        conn.execute_batch(MIGRATION_001_INIT)
            .map_err(|e| OrbitError::Storage(format!("migration failed: {e}")))?;
        let now = Utc::now().timestamp_millis();
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (1, ?1)",
            params![now],
        )
        .map_err(|e| OrbitError::Storage(format!("migration record failed: {e}")))?;
        Ok(())
    }

    // ---- Workspaces ----

    pub fn list_workspaces(&self) -> Result<Vec<Workspace>> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, root_path, created_at, updated_at, last_opened_at
                 FROM workspaces ORDER BY last_opened_at DESC",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], |row| {
                Ok(Workspace {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    root_path: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                    last_opened_at: row.get(5)?,
                })
            })
            .map_err(map_sql_err)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(map_sql_err)
    }

    pub fn add_workspace(&self, name: &str, root_path: &str) -> Result<Workspace> {
        let conn = self.lock()?;
        let now = Utc::now().timestamp_millis();

        if let Some(existing) = conn
            .query_row(
                "SELECT id, name, root_path, created_at, updated_at, last_opened_at
                 FROM workspaces WHERE root_path = ?1",
                params![root_path],
                |row| {
                    Ok(Workspace {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        root_path: row.get(2)?,
                        created_at: row.get(3)?,
                        updated_at: row.get(4)?,
                        last_opened_at: row.get(5)?,
                    })
                },
            )
            .optional()
            .map_err(map_sql_err)?
        {
            conn.execute(
                "UPDATE workspaces SET last_opened_at = ?1, updated_at = ?1 WHERE id = ?2",
                params![now, existing.id],
            )
            .map_err(map_sql_err)?;
            return Ok(Workspace {
                last_opened_at: now,
                updated_at: now,
                ..existing
            });
        }

        let ws = Workspace {
            id: Uuid::new_v4().to_string(),
            name: name.to_string(),
            root_path: root_path.to_string(),
            created_at: now,
            updated_at: now,
            last_opened_at: now,
        };
        conn.execute(
            "INSERT INTO workspaces (id, name, root_path, created_at, updated_at, last_opened_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                ws.id,
                ws.name,
                ws.root_path,
                ws.created_at,
                ws.updated_at,
                ws.last_opened_at
            ],
        )
        .map_err(map_sql_err)?;
        Ok(ws)
    }

    pub fn rename_workspace(&self, id: &str, name: &str) -> Result<()> {
        let conn = self.lock()?;
        let now = Utc::now().timestamp_millis();
        let affected = conn
            .execute(
                "UPDATE workspaces SET name = ?1, updated_at = ?2 WHERE id = ?3",
                params![name, now, id],
            )
            .map_err(map_sql_err)?;
        if affected == 0 {
            return Err(OrbitError::NotFound(format!("workspace {id}")));
        }
        Ok(())
    }

    pub fn remove_workspace(&self, id: &str) -> Result<()> {
        let conn = self.lock()?;
        conn.execute("DELETE FROM workspaces WHERE id = ?1", params![id])
            .map_err(map_sql_err)?;
        Ok(())
    }

    pub fn get_workspace(&self, id: &str) -> Result<Option<Workspace>> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT id, name, root_path, created_at, updated_at, last_opened_at
             FROM workspaces WHERE id = ?1",
            params![id],
            |row| {
                Ok(Workspace {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    root_path: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                    last_opened_at: row.get(5)?,
                })
            },
        )
        .optional()
        .map_err(map_sql_err)
    }

    // ---- Sessions ----

    pub fn list_sessions(&self, workspace_id: &str, include_archived: bool) -> Result<Vec<Session>> {
        let conn = self.lock()?;
        let sql = if include_archived {
            "SELECT id, workspace_id, native_session_id, agent_type, provider_id, model,
                    reasoning_effort, title, status, is_archived, created_at, updated_at
             FROM sessions WHERE workspace_id = ?1 ORDER BY updated_at DESC"
        } else {
            "SELECT id, workspace_id, native_session_id, agent_type, provider_id, model,
                    reasoning_effort, title, status, is_archived, created_at, updated_at
             FROM sessions WHERE workspace_id = ?1 AND is_archived = 0 ORDER BY updated_at DESC"
        };
        let mut stmt = conn.prepare(sql).map_err(map_sql_err)?;
        let rows = stmt
            .query_map(params![workspace_id], map_session_row)
            .map_err(map_sql_err)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(map_sql_err)
    }

    pub fn get_session(&self, session_id: &str) -> Result<Option<Session>> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT id, workspace_id, native_session_id, agent_type, provider_id, model,
                    reasoning_effort, title, status, is_archived, created_at, updated_at
             FROM sessions WHERE id = ?1",
            params![session_id],
            map_session_row,
        )
        .optional()
        .map_err(map_sql_err)
    }

    pub fn create_session(
        &self,
        workspace_id: &str,
        title: &str,
        agent_type: AgentType,
        provider_id: Option<String>,
        model: Option<String>,
        reasoning_effort: Option<String>,
    ) -> Result<Session> {
        let conn = self.lock()?;
        let now = Utc::now().timestamp_millis();
        let session = Session {
            id: Uuid::new_v4().to_string(),
            workspace_id: workspace_id.to_string(),
            native_session_id: None,
            agent_type,
            provider_id,
            model,
            reasoning_effort,
            title: title.to_string(),
            status: SessionStatus::Idle,
            is_archived: false,
            created_at: now,
            updated_at: now,
        };
        conn.execute(
            "INSERT INTO sessions (
                id, workspace_id, native_session_id, agent_type, provider_id, model,
                reasoning_effort, title, status, is_archived, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, ?10, ?11)",
            params![
                session.id,
                session.workspace_id,
                session.native_session_id,
                session.agent_type.as_str(),
                session.provider_id,
                session.model,
                session.reasoning_effort,
                session.title,
                session.status.as_str(),
                session.created_at,
                session.updated_at,
            ],
        )
        .map_err(map_sql_err)?;
        Ok(session)
    }

    pub fn update_session_native_id(&self, session_id: &str, native_id: &str) -> Result<()> {
        let conn = self.lock()?;
        let now = Utc::now().timestamp_millis();
        conn.execute(
            "UPDATE sessions SET native_session_id = ?1, updated_at = ?2 WHERE id = ?3",
            params![native_id, now, session_id],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    pub fn rename_session(&self, session_id: &str, title: &str) -> Result<()> {
        let conn = self.lock()?;
        let now = Utc::now().timestamp_millis();
        conn.execute(
            "UPDATE sessions SET title = ?1, updated_at = ?2 WHERE id = ?3",
            params![title, now, session_id],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    pub fn archive_session(&self, session_id: &str, archived: bool) -> Result<()> {
        let conn = self.lock()?;
        let now = Utc::now().timestamp_millis();
        let status = if archived {
            SessionStatus::Archived.as_str()
        } else {
            SessionStatus::Idle.as_str()
        };
        conn.execute(
            "UPDATE sessions SET is_archived = ?1, status = ?2, updated_at = ?3 WHERE id = ?4",
            params![archived as i32, status, now, session_id],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    pub fn update_session_status(&self, session_id: &str, status: SessionStatus) -> Result<()> {
        let conn = self.lock()?;
        let now = Utc::now().timestamp_millis();
        conn.execute(
            "UPDATE sessions SET status = ?1, updated_at = ?2 WHERE id = ?3",
            params![status.as_str(), now, session_id],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    // ---- Messages ----

    pub fn append_message(
        &self,
        session_id: &str,
        task_id: Option<String>,
        native_item_id: Option<String>,
        role: &str,
        msg_type: &str,
        content: Value,
    ) -> Result<MessageItem> {
        let conn = self.lock()?;
        let now = Utc::now().timestamp_millis();
        let next_seq: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(seq), 0) + 1 FROM message_cache WHERE session_id = ?1",
                params![session_id],
                |row| row.get(0),
            )
            .map_err(map_sql_err)?;
        let item = MessageItem {
            id: Uuid::new_v4().to_string(),
            session_id: session_id.to_string(),
            task_id,
            native_item_id,
            seq: next_seq,
            role: role.to_string(),
            msg_type: msg_type.to_string(),
            content,
            created_at: now,
        };
        let content_json = serde_json::to_string(&item.content)
            .map_err(|e| OrbitError::Storage(format!("serialize message failed: {e}")))?;
        conn.execute(
            "INSERT INTO message_cache (
                id, session_id, task_id, native_item_id, seq, role, msg_type, content_json, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                item.id,
                item.session_id,
                item.task_id,
                item.native_item_id,
                item.seq,
                item.role,
                item.msg_type,
                content_json,
                item.created_at
            ],
        )
        .map_err(map_sql_err)?;
        Ok(item)
    }

    pub fn list_messages(
        &self,
        session_id: &str,
        after_seq: Option<i64>,
        limit: usize,
    ) -> Result<Vec<MessageItem>> {
        let conn = self.lock()?;
        let cursor = after_seq.unwrap_or(0);
        let mut stmt = conn
            .prepare(
                "SELECT id, session_id, task_id, native_item_id, seq, role, msg_type, content_json, created_at
                 FROM message_cache
                 WHERE session_id = ?1 AND seq > ?2
                 ORDER BY seq ASC
                 LIMIT ?3",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map(params![session_id, cursor, limit as i64], |row| {
                let raw_json: String = row.get(7)?;
                let content = serde_json::from_str(&raw_json).unwrap_or(Value::Null);
                Ok(MessageItem {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    task_id: row.get(2)?,
                    native_item_id: row.get(3)?,
                    seq: row.get(4)?,
                    role: row.get(5)?,
                    msg_type: row.get(6)?,
                    content,
                    created_at: row.get(8)?,
                })
            })
            .map_err(map_sql_err)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(map_sql_err)
    }

    // ---- Custom Providers ----

    pub fn list_custom_providers(&self) -> Result<Vec<Provider>> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, source, agent_type, base_url, credential_ref, default_model,
                        config_version, enabled, updated_at
                 FROM providers WHERE source = 'custom' ORDER BY updated_at DESC",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], |row| {
                let credential_ref: Option<String> = row.get(5)?;
                Ok(Provider {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    source: ProviderSource::from_str_lossy(&row.get::<_, String>(2)?),
                    agent_type: AgentType::from_str_lossy(&row.get::<_, String>(3)?),
                    base_url: row.get(4)?,
                    has_credential: credential_ref.is_some(),
                    credential_ref,
                    default_model: row.get(6)?,
                    config_version: row.get(7)?,
                    enabled: row.get::<_, i32>(8)? != 0,
                    updated_at: row.get(9)?,
                })
            })
            .map_err(map_sql_err)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(map_sql_err)
    }

    pub fn upsert_custom_provider(&self, provider: &Provider) -> Result<()> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO providers (
                id, name, source, agent_type, base_url, credential_ref,
                default_model, config_version, enabled, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                base_url = excluded.base_url,
                credential_ref = excluded.credential_ref,
                default_model = excluded.default_model,
                config_version = excluded.config_version,
                enabled = excluded.enabled,
                updated_at = excluded.updated_at",
            params![
                provider.id,
                provider.name,
                provider.source.as_str(),
                provider.agent_type.as_str(),
                provider.base_url,
                provider.credential_ref,
                provider.default_model,
                provider.config_version,
                provider.enabled as i32,
                provider.updated_at,
            ],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    pub fn delete_custom_provider(&self, provider_id: &str) -> Result<()> {
        let conn = self.lock()?;
        conn.execute(
            "DELETE FROM providers WHERE id = ?1 AND source = 'custom'",
            params![provider_id],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    // ---- Tasks & File Changes ----

    pub fn insert_task(&self, task: &Task) -> Result<()> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO tasks (
                id, session_id, native_turn_id, runtime_id, provider_id,
                config_version, status, error_message, started_at, completed_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                task.id,
                task.session_id,
                task.native_turn_id,
                task.runtime_id,
                task.provider_id,
                task.config_version,
                task.status.as_str(),
                task.error_message,
                task.started_at,
                task.completed_at,
            ],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    pub fn update_task_status(
        &self,
        task_id: &str,
        status: TaskStatus,
        error_message: Option<&str>,
    ) -> Result<()> {
        let conn = self.lock()?;
        let completed_at = match status {
            TaskStatus::Running => None,
            _ => Some(Utc::now().timestamp_millis()),
        };
        conn.execute(
            "UPDATE tasks SET status = ?1, error_message = ?2, completed_at = ?3 WHERE id = ?4",
            params![status.as_str(), error_message, completed_at, task_id],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    pub fn list_task_file_changes(&self, task_id: &str) -> Result<Vec<TaskFileChange>> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, task_id, session_id, rel_path, change_type, additions, deletions, base_hash, updated_at
                 FROM task_file_changes WHERE task_id = ?1 ORDER BY rel_path ASC",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map(params![task_id], |row| {
                Ok(TaskFileChange {
                    id: row.get(0)?,
                    task_id: row.get(1)?,
                    session_id: row.get(2)?,
                    rel_path: row.get(3)?,
                    change_type: row.get(4)?,
                    additions: row.get::<_, u32>(5)?,
                    deletions: row.get::<_, u32>(6)?,
                    base_hash: row.get(7)?,
                    updated_at: row.get(8)?,
                })
            })
            .map_err(map_sql_err)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(map_sql_err)
    }

    // ---- Settings ----

    pub fn load_settings(&self) -> Result<AppSettings> {
        let conn = self.lock()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM app_settings WHERE key = 'app_settings'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(map_sql_err)?;

        match raw {
            Some(json) => serde_json::from_str(&json)
                .map_err(|e| OrbitError::Storage(format!("invalid settings json: {e}"))),
            None => Ok(AppSettings::default()),
        }
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<()> {
        let conn = self.lock()?;
        let now = Utc::now().timestamp_millis();
        let json = serde_json::to_string(settings)
            .map_err(|e| OrbitError::Storage(format!("serialize settings failed: {e}")))?;
        conn.execute(
            "INSERT INTO app_settings (key, value_json, updated_at)
             VALUES ('app_settings', ?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![json, now],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|e| OrbitError::Storage(format!("db lock poisoned: {e}")))
    }
}

fn map_session_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Session> {
    Ok(Session {
        id: row.get(0)?,
        workspace_id: row.get(1)?,
        native_session_id: row.get(2)?,
        agent_type: AgentType::from_str_lossy(&row.get::<_, String>(3)?),
        provider_id: row.get(4)?,
        model: row.get(5)?,
        reasoning_effort: row.get(6)?,
        title: row.get(7)?,
        status: SessionStatus::from_str_lossy(&row.get::<_, String>(8)?),
        is_archived: row.get::<_, i32>(9)? != 0,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

fn map_sql_err(e: rusqlite::Error) -> OrbitError {
    OrbitError::Storage(e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn workspace_session_and_message_crud() {
        let db = OrbitDb::open_in_memory().expect("open in-memory db");
        let ws = db.add_workspace("Orbit", "/tmp/orbit").expect("add workspace");
        assert_eq!(db.list_workspaces().unwrap().len(), 1);

        let sess = db
            .create_session(&ws.id, "First Chat", AgentType::Codex, None, None, None)
            .expect("create session");
        assert_eq!(db.list_sessions(&ws.id, false).unwrap().len(), 1);

        let m1 = db
            .append_message(&sess.id, None, None, "user", "text", json!({"text": "hello"}))
            .expect("append m1");
        let m2 = db
            .append_message(
                &sess.id,
                None,
                None,
                "assistant",
                "text",
                json!({"text": "hi there"}),
            )
            .expect("append m2");
        assert_eq!(m1.seq, 1);
        assert_eq!(m2.seq, 2);

        let page = db.list_messages(&sess.id, Some(1), 50).unwrap();
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].id, m2.id);
    }
}
