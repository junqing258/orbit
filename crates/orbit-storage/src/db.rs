use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use chrono::Utc;
use orbit_core::{
    AgentType, AppSettings, MessageItem, OrbitError, Provider, ProviderModel, ProviderSource,
    Result, Session, SessionStatus, Task, TaskFileChange, TaskStatus, Workspace,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use uuid::Uuid;

use crate::migrations::{
    MIGRATION_001_INIT, MIGRATION_002_SESSION_TITLES, MIGRATION_003_BOT_CHANNELS, MIGRATION_004_BOT_TASK_SESSIONS, MIGRATION_005_BOT_TASK_REPORT_INDEX,
};

#[derive(Debug, Clone)]
pub struct BotTaskResult {
    pub task_id: String,
    pub session_id: String,
    pub parent_session_id: String,
    pub status: TaskStatus,
    pub error_message: Option<String>,
}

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
        conn.execute_batch(MIGRATION_002_SESSION_TITLES).map_err(map_sql_err)?;
        conn.execute("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (2, ?1)", params![now]).map_err(map_sql_err)?;
        conn.execute_batch(MIGRATION_003_BOT_CHANNELS).map_err(map_sql_err)?;
        conn.execute("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (3, ?1)", params![now]).map_err(map_sql_err)?;
        conn.execute_batch(MIGRATION_004_BOT_TASK_SESSIONS).map_err(map_sql_err)?;
        conn.execute("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (4, ?1)", params![now]).map_err(map_sql_err)?;
        conn.execute_batch(MIGRATION_005_BOT_TASK_REPORT_INDEX).map_err(map_sql_err)?;
        conn.execute("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (5, ?1)", params![now]).map_err(map_sql_err)?;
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
        let mut sessions = rows.collect::<std::result::Result<Vec<_>, _>>().map_err(map_sql_err)?;
        drop(stmt);
        drop(conn);
        for session in &mut sessions {
            if session.title == "新会话" {
                if let Some(title) = self.generate_session_title(&session.id)? {
                    session.title = title;
                }
            }
        }
        Ok(sessions)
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
        conn.execute(
            "INSERT INTO session_title_sources(session_id, source) VALUES (?1, ?2)",
            params![session.id, if title == "新会话" { "pending" } else { "manual" }],
        ).map_err(map_sql_err)?;
        Ok(session)
    }

    /// Resolve either a cache ID or the native ID used by the frontend to a complete turn.
    pub fn message_fork_point(&self, session_id: &str, message_id: &str) -> Result<(String, i64)> {
        let conn = self.lock()?;
        let turn_id: Option<String> = conn.query_row(
            "SELECT COALESCE(t.native_turn_id, json_extract(m.content_json, '$.orbitNativeTurnId'))
             FROM message_cache m LEFT JOIN tasks t ON t.id = m.task_id
             WHERE m.session_id = ?1 AND (m.id = ?2 OR m.native_item_id = ?2)
             ORDER BY m.seq LIMIT 1",
            params![session_id, message_id], |row| row.get(0),
        ).optional().map_err(map_sql_err)?.flatten();
        let turn_id = turn_id.filter(|id| !id.is_empty())
            .ok_or_else(|| OrbitError::Storage("此消息缺少 Codex 轮次信息，无法创建分支".into()))?;
        let end_seq = conn.query_row(
            "SELECT MAX(m.seq) FROM message_cache m LEFT JOIN tasks t ON t.id = m.task_id
             WHERE m.session_id = ?1 AND COALESCE(t.native_turn_id,
               json_extract(m.content_json, '$.orbitNativeTurnId')) = ?2",
            params![session_id, turn_id], |row| row.get(0),
        ).map_err(map_sql_err)?;
        Ok((turn_id, end_seq))
    }

    /// Commit the new session and its history together; keep native turn IDs for future forks.
    pub fn fork_session_history(&self, source: &Session, native_id: &str, end_seq: i64) -> Result<Session> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(map_sql_err)?;
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().timestamp_millis();
        let title = format!("{} · 分支", source.title);
        tx.execute(
            "INSERT INTO sessions (id, workspace_id, native_session_id, agent_type, provider_id,
             model, reasoning_effort, title, status, is_archived, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'idle', 0, ?9, ?9)",
            params![id, source.workspace_id, native_id, source.agent_type.as_str(), source.provider_id,
                source.model, source.reasoning_effort, title, now],
        ).map_err(map_sql_err)?;
        tx.execute("INSERT INTO session_title_sources(session_id, source) VALUES (?1, 'manual')", params![id])
            .map_err(map_sql_err)?;
        tx.execute(
            "INSERT INTO message_cache (id, session_id, task_id, native_item_id, seq, role, msg_type, content_json, created_at)
             SELECT lower(hex(randomblob(16))), ?1, NULL, m.native_item_id, m.seq, m.role, m.msg_type,
               json_set(m.content_json, '$.orbitNativeTurnId', COALESCE(t.native_turn_id,
                 json_extract(m.content_json, '$.orbitNativeTurnId'))), m.created_at
             FROM message_cache m LEFT JOIN tasks t ON t.id = m.task_id
             WHERE m.session_id = ?2 AND m.seq <= ?3 ORDER BY m.seq",
            params![id, source.id, end_seq],
        ).map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)?;
        Ok(Session { id, native_session_id: Some(native_id.into()), title, status: SessionStatus::Idle,
            is_archived: false, created_at: now, updated_at: now, ..source.clone() })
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

    pub fn is_bot_task_session(&self, session_id: &str) -> Result<bool> {
        self.lock()?.query_row("SELECT EXISTS(SELECT 1 FROM bot_task_sessions WHERE session_id = ?1)", params![session_id], |row| row.get(0)).map_err(map_sql_err)
    }

    pub fn bot_task_parent(&self, session_id: &str) -> Result<Option<String>> {
        self.lock()?.query_row("SELECT parent_session_id FROM bot_task_sessions WHERE session_id = ?1", params![session_id], |row| row.get::<_, Option<String>>(0)).optional().map(|parent| parent.flatten()).map_err(map_sql_err)
    }

    /// The durable backlog is derived from completed worker tasks and report
    /// markers already recorded in their parent's message history.
    pub fn pending_bot_task_results(&self, limit: usize) -> Result<Vec<BotTaskResult>> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT t.id, t.session_id, b.parent_session_id, t.status, t.error_message
             FROM tasks t JOIN bot_task_sessions b ON b.session_id = t.session_id
             JOIN sessions parent ON parent.id = b.parent_session_id
             WHERE t.status IN ('completed', 'failed', 'interrupted') AND parent.is_archived = 0 AND parent.status NOT IN ('running', 'waiting_approval')
             AND NOT EXISTS(SELECT 1 FROM message_cache m WHERE m.session_id = parent.id AND m.role = 'user'
                 AND json_extract(m.content_json, '$.orbitTaskReportId') IS NOT NULL
                 AND json_extract(m.content_json, '$.orbitTaskReportId') = t.id)
             ORDER BY COALESCE(t.completed_at, t.started_at) ASC, t.id ASC LIMIT ?1"
        ).map_err(map_sql_err)?;
        let rows = stmt.query_map(params![limit as i64], |row| Ok(BotTaskResult {
            task_id: row.get(0)?, session_id: row.get(1)?, parent_session_id: row.get(2)?,
            status: TaskStatus::from_str_lossy(&row.get::<_, String>(3)?), error_message: row.get(4)?,
        })).map_err(map_sql_err)?;
        rows.collect::<std::result::Result<Vec<_>, _>>().map_err(map_sql_err)
    }

    pub fn task_report_messages(&self, session_id: &str, task_id: &str) -> Result<Vec<MessageItem>> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, session_id, task_id, native_item_id, seq, role, msg_type, content_json, created_at
             FROM message_cache WHERE session_id = ?1 AND task_id = ?2 AND (role = 'user' OR (role = 'assistant' AND msg_type IN ('text', 'agentMessage'))) ORDER BY seq ASC"
        ).map_err(map_sql_err)?;
        let rows = stmt.query_map(params![session_id, task_id], |row| {
            let raw: String = row.get(7)?;
            Ok(MessageItem { id: row.get(0)?, session_id: row.get(1)?, task_id: row.get(2)?, native_item_id: row.get(3)?, seq: row.get(4)?, role: row.get(5)?, msg_type: row.get(6)?, content: serde_json::from_str(&raw).unwrap_or(Value::Null), created_at: row.get(8)? })
        }).map_err(map_sql_err)?;
        rows.collect::<std::result::Result<Vec<_>, _>>().map_err(map_sql_err)
    }

    pub fn mark_bot_task_session(&self, session_id: &str, parent_session_id: &str) -> Result<()> {
        let changed = self.lock()?.execute(
            "INSERT INTO bot_task_sessions (session_id, parent_session_id)
             SELECT ?1, ?2 WHERE ?1 <> ?2 AND NOT EXISTS(SELECT 1 FROM bot_task_sessions WHERE session_id = ?2)",
            params![session_id, parent_session_id],
        ).map_err(map_sql_err)?;
        if changed == 0 { return Err(OrbitError::InvalidArgument("任务会话不能继续派发子任务".into())); }
        Ok(())
    }

    pub fn set_session_model(&self, session_id: &str, model: Option<&str>) -> Result<()> {
        let conn = self.lock()?;
        let changed = conn.execute(
            "UPDATE sessions SET model = ?1, updated_at = ?2 WHERE id = ?3",
            params![model, Utc::now().timestamp_millis(), session_id],
        ).map_err(map_sql_err)?;
        if changed == 0 {
            return Err(OrbitError::InvalidArgument("未找到会话".into()));
        }
        Ok(())
    }

    pub fn rename_session(&self, session_id: &str, title: &str) -> Result<()> {
        let title = title.trim();
        if title.is_empty() {
            return Err(OrbitError::InvalidArgument("会话名称不能为空".into()));
        }
        let conn = self.lock()?;
        let tx = conn.unchecked_transaction().map_err(map_sql_err)?;
        let now = Utc::now().timestamp_millis();
        tx.execute(
            "UPDATE sessions SET title = ?1, updated_at = ?2 WHERE id = ?3",
            params![title, now, session_id],
        )
        .map_err(map_sql_err)?;
        tx.execute("UPDATE session_title_sources SET source = 'manual' WHERE session_id = ?1", params![session_id]).map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)?;
        Ok(())
    }

    /// Use the first user message only; following turns never replace its preview.
    pub fn generate_session_title(&self, session_id: &str) -> Result<Option<String>> {
        let conn = self.lock()?;
        let prompt: Option<String> = conn.query_row(
            "SELECT json_extract(m.content_json, '$.text') FROM message_cache m
             JOIN session_title_sources t ON t.session_id = m.session_id
             WHERE m.session_id = ?1 AND m.role = 'user' AND t.source = 'pending'
             ORDER BY m.seq ASC LIMIT 1", params![session_id], |row| row.get(0),
        ).optional().map_err(map_sql_err)?.flatten();
        let Some(prompt) = prompt else { return Ok(None); };
        let line = prompt.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or_default();
        let normalized = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if normalized.is_empty() { return Ok(None); }
        let mut title: String = normalized.chars().take(48).collect();
        if normalized.chars().count() > 48 { title.push('…'); }
        let tx = conn.unchecked_transaction().map_err(map_sql_err)?;
        tx.execute("UPDATE sessions SET title = ?1 WHERE id = ?2", params![title, session_id]).map_err(map_sql_err)?;
        tx.execute("UPDATE session_title_sources SET source = 'prompt' WHERE session_id = ?1", params![session_id]).map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)?;
        Ok(Some(title))
    }

    /// Runtime titles can refine automatically named conversations, never manual ones.
    pub fn update_auto_session_title(&self, session_id: &str, title: &str) -> Result<bool> {
        let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
        if title.is_empty() { return Ok(false); }
        let conn = self.lock()?;
        let tx = conn.unchecked_transaction().map_err(map_sql_err)?;
        let changed = tx.execute(
            "UPDATE sessions SET title = ?1, updated_at = ?2 WHERE id = ?3 AND title <> ?1
             AND EXISTS(SELECT 1 FROM session_title_sources WHERE session_id = ?3 AND source <> 'manual')",
            params![title, Utc::now().timestamp_millis(), session_id],
        ).map_err(map_sql_err)?;
        if changed > 0 {
            tx.execute("UPDATE session_title_sources SET source = 'native' WHERE session_id = ?1", params![session_id]).map_err(map_sql_err)?;
        }
        tx.commit().map_err(map_sql_err)?;
        Ok(changed > 0)
    }

    pub fn archive_session(&self, session_id: &str, archived: bool) -> Result<()> {
        let conn = self.lock()?;
        Self::ensure_session_inactive(&conn, session_id)?;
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

    pub fn delete_session(&self, session_id: &str) -> Result<()> {
        let conn = self.lock()?;
        Self::ensure_session_inactive(&conn, session_id)?;
        // Foreign keys cascade to messages, tasks, file changes and title metadata.
        conn.execute("DELETE FROM sessions WHERE id = ?1", params![session_id])
            .map_err(map_sql_err)?;
        Ok(())
    }

    fn ensure_session_inactive(conn: &Connection, session_id: &str) -> Result<()> {
        let busy: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1 AND status IN ('running', 'waiting_approval'))
             OR EXISTS(SELECT 1 FROM tasks WHERE session_id = ?1 AND status = 'running')",
            params![session_id], |row| row.get(0),
        ).map_err(map_sql_err)?;
        if busy {
            return Err(OrbitError::InvalidArgument("请先停止当前执行，再归档或删除会话".into()));
        }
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

    /// Use only when the owning runtime is gone (startup, or an absent active task).
    /// Preserve historical recency while ending stale local running indicators.
    pub fn recover_inactive_sessions(&self, session_id: Option<&str>) -> Result<()> {
        let conn = self.lock()?;
        let tx = conn.unchecked_transaction().map_err(map_sql_err)?;
        tx.execute(
            "UPDATE tasks SET status = 'interrupted', completed_at = ?1,
             error_message = '任务连接已断开，已结束本地运行状态'
             WHERE status = 'running' AND (?2 IS NULL OR session_id = ?2)",
            params![Utc::now().timestamp_millis(), session_id],
        ).map_err(map_sql_err)?;
        tx.execute(
            "UPDATE sessions SET status = 'idle'
             WHERE status IN ('running', 'waiting_approval') AND (?1 IS NULL OR id = ?1)",
            params![session_id],
        ).map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)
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

    pub fn upsert_message(
        &self,
        session_id: &str,
        task_id: Option<String>,
        native_item_id: Option<String>,
        role: &str,
        msg_type: &str,
        content: Value,
    ) -> Result<MessageItem> {
        if let Some(ref nid) = native_item_id {
            let conn = self.lock()?;
            let existing: Option<(String, i64, i64)> = conn
                .query_row(
                    "SELECT id, seq, created_at FROM message_cache
                     WHERE session_id = ?1 AND native_item_id = ?2
                     ORDER BY seq ASC LIMIT 1",
                    params![session_id, nid],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .map_err(map_sql_err)?;

            if let Some((id, seq, created_at)) = existing {
                let content_json = serde_json::to_string(&content)
                    .map_err(|e| OrbitError::Storage(format!("serialize message failed: {e}")))?;
                conn.execute(
                    "UPDATE message_cache
                     SET task_id = COALESCE(?1, task_id), msg_type = ?2, content_json = ?3
                     WHERE id = ?4",
                    params![task_id, msg_type, content_json, id],
                )
                .map_err(map_sql_err)?;
                return Ok(MessageItem {
                    id,
                    session_id: session_id.to_string(),
                    task_id,
                    native_item_id,
                    seq,
                    role: role.to_string(),
                    msg_type: msg_type.to_string(),
                    content,
                    created_at,
                });
            }
        }
        self.append_message(session_id, task_id, native_item_id, role, msg_type, content)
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
                let default_model: Option<String> = row.get(6)?;
                let models = default_model
                    .clone()
                    .into_iter()
                    .map(|id| ProviderModel {
                        id,
                        display_name: None,
                        reasoning_levels: Vec::new(),
                        context_window: None,
                        auto_compact_token_limit: None,
                    })
                    .collect();
                Ok(Provider {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    source: ProviderSource::from_str_lossy(&row.get::<_, String>(2)?),
                    agent_type: AgentType::from_str_lossy(&row.get::<_, String>(3)?),
                    base_url: row.get(4)?,
                    has_credential: credential_ref.is_some(),
                    credential_ref,
                    default_model,
                    models,
                    icon: None,
                    icon_color: None,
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

    pub fn update_task_native_turn_id(&self, task_id: &str, native_turn_id: &str) -> Result<()> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE tasks SET native_turn_id = ?1 WHERE id = ?2",
            params![native_turn_id, task_id],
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

    pub(crate) fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>> {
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

pub(crate) fn map_sql_err(e: rusqlite::Error) -> OrbitError {
    OrbitError::Storage(e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn fork_history_stops_at_turn_and_can_be_forked_again() {
        let db = OrbitDb::open_in_memory().unwrap();
        let ws = db.add_workspace("Orbit", "/tmp/orbit").unwrap();
        let source = db.create_session(&ws.id, "原会话", AgentType::Codex,
            Some("provider".into()), Some("model".into()), Some("high".into())).unwrap();
        for index in 1..=2 {
            let task = format!("task-{index}");
            db.insert_task(&Task { id: task.clone(), session_id: source.id.clone(),
                native_turn_id: Some(format!("turn-{index}")), runtime_id: None, provider_id: None,
                config_version: None, status: TaskStatus::Completed, error_message: None,
                started_at: index, completed_at: Some(index + 1) }).unwrap();
            for role in ["user", "assistant"] {
                db.append_message(&source.id, Some(task.clone()), Some(format!("{role}-{index}")),
                    role, "text", json!({"text": format!("{role}-{index}")})).unwrap();
            }
        }
        let (turn, end) = db.message_fork_point(&source.id, "assistant-1").unwrap();
        assert_eq!(turn, "turn-1");
        assert_eq!(end, 2);
        let fork = db.fork_session_history(&source, "native-fork", end).unwrap();
        assert_eq!(fork.model, source.model);
        assert_eq!(fork.provider_id, source.provider_id);
        assert_eq!(fork.reasoning_effort, source.reasoning_effort);
        let messages = db.list_messages(&fork.id, None, 20).unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].content["text"], "assistant-1");
        assert_eq!(db.message_fork_point(&fork.id, &messages[1].id).unwrap(), (turn, end));
        assert_eq!(db.list_messages(&source.id, None, 20).unwrap().len(), 4);
        assert!(db.message_fork_point(&fork.id, "assistant-2").is_err());
        db.delete_session(&source.id).unwrap();
        assert_eq!(db.message_fork_point(&fork.id, "assistant-1").unwrap().0, "turn-1");
    }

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

    #[test]
    fn worker_results_wait_for_parent_and_report_markers_prevent_duplicate_delivery_after_restart() {
        let dir = std::env::temp_dir().join(format!("orbit-report-{}", Uuid::new_v4()));
        let path = dir.join("report.db");
        let db = OrbitDb::open(&path).unwrap();
        let ws = db.add_workspace("reports", "/tmp/reports").unwrap();
        let parent = db.create_session(&ws.id, "main", AgentType::Codex, None, None, None).unwrap();
        let child = db.create_session(&ws.id, "worker", AgentType::Codex, None, None, None).unwrap();
        db.mark_bot_task_session(&child.id, &parent.id).unwrap();
        for (id, session_id, status) in [("completed", &child.id, TaskStatus::Completed), ("failed", &child.id, TaskStatus::Failed), ("interrupted", &child.id, TaskStatus::Interrupted), ("running", &child.id, TaskStatus::Running), ("main-task", &parent.id, TaskStatus::Completed)] {
            db.insert_task(&Task { id: id.into(), session_id: session_id.clone(), native_turn_id: None, runtime_id: None, provider_id: None, config_version: None,
                status, error_message: (status == TaskStatus::Failed).then(|| "test failure".into()), started_at: 1, completed_at: (status != TaskStatus::Running).then_some(2) }).unwrap();
        }
        for _ in 0..410 { db.append_message(&child.id, None, None, "user", "text", json!({"text":"older history"})).unwrap(); }
        db.append_message(&child.id, Some("completed".into()), None, "assistant", "text", json!({"text":"latest verified result"})).unwrap();
        assert_eq!(db.task_report_messages(&child.id, "completed").unwrap()[0].content["text"], "latest verified result");
        assert_eq!(db.pending_bot_task_results(20).unwrap().len(), 3);
        db.update_session_status(&parent.id, SessionStatus::Running).unwrap();
        assert!(db.pending_bot_task_results(20).unwrap().is_empty());
        db.update_session_status(&parent.id, SessionStatus::Idle).unwrap();
        db.append_message(&parent.id, None, None, "user", "text", json!({"text":"automatic report", "orbitTaskReportId":"completed"})).unwrap();
        drop(db);
        let db = OrbitDb::open(&path).unwrap();
        let remaining = db.pending_bot_task_results(20).unwrap();
        assert_eq!(remaining.len(), 2);
        assert!(remaining.iter().all(|result| result.task_id != "completed"));
        db.archive_session(&parent.id, true).unwrap();
        assert!(db.pending_bot_task_results(20).unwrap().is_empty());
        db.archive_session(&parent.id, false).unwrap();
        assert_eq!(db.pending_bot_task_results(20).unwrap().len(), 2);
        db.delete_session(&parent.id).unwrap();
        assert!(db.pending_bot_task_results(20).unwrap().is_empty());
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn task_session_roles_survive_reopening_and_parent_deletion_without_recursive_delegation() {
        let dir = std::env::temp_dir().join(format!("orbit-task-role-{}", Uuid::new_v4()));
        let path = dir.join("state.db");
        let db = OrbitDb::open(&path).unwrap();
        let ws = db.add_workspace("tasks", "/tmp/tasks").unwrap();
        let parent = db.create_session(&ws.id, "main", AgentType::Codex, None, None, None).unwrap();
        let worker = db.create_session(&ws.id, "worker", AgentType::Codex, None, None, None).unwrap();
        db.mark_bot_task_session(&worker.id, &parent.id).unwrap();
        drop(db);
        let db = OrbitDb::open(&path).unwrap();
        assert!(db.is_bot_task_session(&worker.id).unwrap());
        assert!(!db.is_bot_task_session(&parent.id).unwrap());
        let nested = db.create_session(&ws.id, "nested", AgentType::Codex, None, None, None).unwrap();
        assert!(db.mark_bot_task_session(&nested.id, &worker.id).is_err());
        assert!(!db.is_bot_task_session(&nested.id).unwrap());
        db.delete_session(&parent.id).unwrap();
        assert!(db.is_bot_task_session(&worker.id).unwrap());
        db.delete_session(&worker.id).unwrap();
        assert!(!db.is_bot_task_session(&worker.id).unwrap());
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn model_selection_is_isolated_and_can_restore_defaults() {
        let db = OrbitDb::open_in_memory().unwrap();
        let ws = db.add_workspace("Orbit", "/tmp/models").unwrap();
        let first = db.create_session(&ws.id, "first", AgentType::Codex, None, None, None).unwrap();
        let second = db.create_session(&ws.id, "second", AgentType::Codex, None, Some("original".into()), None).unwrap();
        db.set_session_model(&first.id, Some("chosen")).unwrap();
        assert_eq!(db.get_session(&first.id).unwrap().unwrap().model.as_deref(), Some("chosen"));
        assert_eq!(db.get_session(&second.id).unwrap().unwrap().model.as_deref(), Some("original"));
        db.set_session_model(&first.id, None).unwrap();
        assert_eq!(db.get_session(&first.id).unwrap().unwrap().model, None);
        assert!(db.set_session_model("missing", Some("model")).is_err());
    }

    #[test]
    fn session_archive_restore_and_delete_preserve_other_history() {
        let db = OrbitDb::open_in_memory().unwrap();
        let ws = db.add_workspace("Orbit", "/tmp/session-actions").unwrap();
        let session = db.create_session(&ws.id, "待整理", AgentType::Codex, None, None, None).unwrap();
        let other = db.create_session(&ws.id, "保留", AgentType::Codex, None, None, None).unwrap();
        db.insert_task(&Task {
            id: "task-delete".into(), session_id: session.id.clone(), native_turn_id: None,
            runtime_id: None, provider_id: None, config_version: None,
            status: TaskStatus::Completed, error_message: None, started_at: 1, completed_at: Some(2),
        }).unwrap();
        db.append_message(&session.id, Some("task-delete".into()), None, "user", "text", json!({"text":"hello"})).unwrap();
        db.append_message(&other.id, None, None, "user", "text", json!({"text":"keep"})).unwrap();
        db.lock().unwrap().execute(
            "INSERT INTO task_file_changes (id, task_id, session_id, rel_path, change_type, updated_at)
             VALUES ('file-delete', 'task-delete', ?1, 'README.md', 'modified', 1)",
            params![session.id],
        ).unwrap();

        assert!(db.rename_session(&session.id, "   ").is_err());
        db.rename_session(&session.id, " 新标题 ").unwrap();
        assert_eq!(db.get_session(&session.id).unwrap().unwrap().title, "新标题");
        db.archive_session(&session.id, true).unwrap();
        assert_eq!(db.list_sessions(&ws.id, false).unwrap().len(), 1);
        assert_eq!(db.list_sessions(&ws.id, true).unwrap().len(), 2);
        assert_eq!(db.list_messages(&session.id, None, 50).unwrap().len(), 1);
        db.archive_session(&session.id, false).unwrap();
        assert_eq!(db.list_sessions(&ws.id, false).unwrap().len(), 2);
        db.delete_session(&session.id).unwrap();
        assert!(db.get_session(&session.id).unwrap().is_none());
        assert!(db.list_messages(&session.id, None, 50).unwrap().is_empty());
        let conn = db.lock().unwrap();
        for table in ["tasks", "task_file_changes", "session_title_sources"] {
            let count: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM {table} WHERE session_id = ?1"), params![session.id], |row| row.get(0)).unwrap();
            assert_eq!(count, 0, "orphaned records in {table}");
        }
        drop(conn);
        assert_eq!(db.list_messages(&other.id, None, 50).unwrap().len(), 1);
    }

    #[test]
    fn active_sessions_cannot_be_archived_or_deleted() {
        let db = OrbitDb::open_in_memory().unwrap();
        let ws = db.add_workspace("Orbit", "/tmp/active-session-actions").unwrap();
        let session = db.create_session(&ws.id, "执行中", AgentType::Codex, None, None, None).unwrap();
        for status in [SessionStatus::Running, SessionStatus::WaitingApproval] {
            db.update_session_status(&session.id, status).unwrap();
            assert!(db.archive_session(&session.id, true).is_err());
            assert!(db.delete_session(&session.id).is_err());
        }
        assert!(db.get_session(&session.id).unwrap().is_some());
        db.update_session_status(&session.id, SessionStatus::Idle).unwrap();
        db.insert_task(&Task {
            id: "still-running".into(), session_id: session.id.clone(), native_turn_id: None,
            runtime_id: None, provider_id: None, config_version: None,
            status: TaskStatus::Running, error_message: None, started_at: 1, completed_at: None,
        }).unwrap();
        assert!(db.archive_session(&session.id, true).is_err());
        assert!(db.delete_session(&session.id).is_err());
    }

    #[test]
    fn recovers_only_inactive_running_work_without_changing_history_or_recency() {
        let db = OrbitDb::open_in_memory().unwrap();
        let ws = db.add_workspace("Orbit", "/tmp/orbit-recovery").unwrap();
        let running = db.create_session(&ws.id, "进行中", AgentType::Codex, None, None, None).unwrap();
        let waiting = db.create_session(&ws.id, "待审批", AgentType::Codex, None, None, None).unwrap();
        let archived = db.create_session(&ws.id, "已归档", AgentType::Codex, None, None, None).unwrap();
        db.update_session_status(&running.id, SessionStatus::Running).unwrap();
        db.update_session_status(&waiting.id, SessionStatus::WaitingApproval).unwrap();
        db.archive_session(&archived.id, true).unwrap();
        for (id, sid, status) in [("running-task", &running.id, TaskStatus::Running), ("waiting-task", &waiting.id, TaskStatus::Running), ("done-task", &running.id, TaskStatus::Completed)] {
            db.insert_task(&Task { id: id.into(), session_id: sid.clone(), native_turn_id: None, runtime_id: Some("old-runtime".into()), provider_id: None, config_version: None, status, error_message: None, started_at: 1, completed_at: if status == TaskStatus::Completed { Some(2) } else { None } }).unwrap();
        }
        let before = db.get_session(&running.id).unwrap().unwrap().updated_at;
        db.recover_inactive_sessions(Some(&running.id)).unwrap();
        assert_eq!(db.get_session(&running.id).unwrap().unwrap().status, SessionStatus::Idle);
        assert_eq!(db.get_session(&running.id).unwrap().unwrap().updated_at, before);
        assert_eq!(db.get_session(&waiting.id).unwrap().unwrap().status, SessionStatus::WaitingApproval);
        db.recover_inactive_sessions(None).unwrap();
        assert_eq!(db.get_session(&waiting.id).unwrap().unwrap().status, SessionStatus::Idle);
        assert_eq!(db.get_session(&archived.id).unwrap().unwrap().status, SessionStatus::Archived);
        let conn = db.lock().unwrap();
        let statuses: Vec<(String, String)> = conn.prepare("SELECT id, status FROM tasks ORDER BY id").unwrap().query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap().collect::<std::result::Result<_, _>>().unwrap();
        assert_eq!(statuses, vec![("done-task".into(), "completed".into()), ("running-task".into(), "interrupted".into()), ("waiting-task".into(), "interrupted".into())]);
    }

    #[test]
    fn backfilling_titles_preserves_historical_recency() {
        let db = OrbitDb::open_in_memory().unwrap();
        let ws = db.add_workspace("Orbit", "/tmp/orbit-title-recency").unwrap();
        let older = db.create_session(&ws.id, "新会话", AgentType::Codex, None, None, None).unwrap();
        let newer = db.create_session(&ws.id, "近期项目", AgentType::Codex, None, None, None).unwrap();
        db.append_message(&older.id, None, None, "user", "text", json!({ "text": "历史审核任务" })).unwrap();
        {
            let conn = db.lock().unwrap();
            conn.execute("UPDATE sessions SET updated_at = 100 WHERE id = ?1", params![older.id]).unwrap();
            conn.execute("UPDATE sessions SET updated_at = 200 WHERE id = ?1", params![newer.id]).unwrap();
        }
        for _ in 0..2 {
            let sessions = db.list_sessions(&ws.id, false).unwrap();
            assert_eq!(sessions[0].id, newer.id);
            assert_eq!(sessions[1].title, "历史审核任务");
            assert_eq!(sessions[1].updated_at, 100);
        }
    }

    #[test]
    fn automatic_title_and_manual_override_survive_reopening_database() {
        let path = std::env::temp_dir().join(format!("orbit-titles-{}.db", Uuid::new_v4()));
        let db = OrbitDb::open(&path).unwrap();
        let ws = db.add_workspace("Orbit", "/tmp/orbit-title-reopen").unwrap();
        let session = db.create_session(&ws.id, "新会话", AgentType::Codex, None, None, None).unwrap();
        db.append_message(&session.id, None, None, "user", "text", json!({ "text": "制作西游记大闹天宫短视频" })).unwrap();
        db.generate_session_title(&session.id).unwrap();
        drop(db);
        let db = OrbitDb::open(&path).unwrap();
        assert_eq!(db.get_session(&session.id).unwrap().unwrap().title, "制作西游记大闹天宫短视频");
        db.rename_session(&session.id, "我的视频项目").unwrap();
        drop(db);
        let db = OrbitDb::open(&path).unwrap();
        assert!(!db.update_auto_session_title(&session.id, "运行时标题").unwrap());
        assert_eq!(db.get_session(&session.id).unwrap().unwrap().title, "我的视频项目");
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn session_titles_follow_first_prompt_and_native_updates_but_preserve_manual_names() {
        let db = OrbitDb::open_in_memory().unwrap();
        let ws = db.add_workspace("Orbit", "/tmp/orbit-titles").unwrap();
        let session = db.create_session(&ws.id, "新会话", AgentType::Codex, None, None, None).unwrap();
        assert_eq!(db.generate_session_title(&session.id).unwrap(), None);
        db.append_message(&session.id, None, None, "user", "text", json!({ "text": "\n  审核   docs/ffmpeg-skill整合方案.md\n更多要求" })).unwrap();
        assert_eq!(db.generate_session_title(&session.id).unwrap().as_deref(), Some("审核 docs/ffmpeg-skill整合方案.md"));
        db.append_message(&session.id, None, None, "user", "text", json!({ "text": "继续修改" })).unwrap();
        assert_eq!(db.generate_session_title(&session.id).unwrap(), None);
        assert!(db.update_auto_session_title(&session.id, "FFmpeg 整合方案审核").unwrap());
        assert!(!db.update_auto_session_title(&session.id, "  ").unwrap());
        assert_eq!(db.get_session(&session.id).unwrap().unwrap().title, "FFmpeg 整合方案审核");
        db.rename_session(&session.id, "我的审核").unwrap();
        assert!(!db.update_auto_session_title(&session.id, "新的自动标题").unwrap());
        assert_eq!(db.get_session(&session.id).unwrap().unwrap().title, "我的审核");
        let named = db.create_session(&ws.id, "指定标题", AgentType::Codex, None, None, None).unwrap();
        assert!(!db.update_auto_session_title(&named.id, "自动标题").unwrap());
    }

    #[test]
    fn session_list_backfills_default_titles_and_handles_unicode_without_losing_history() {
        let db = OrbitDb::open_in_memory().unwrap();
        let ws = db.add_workspace("Orbit", "/tmp/orbit-old-titles").unwrap();
        let session = db.create_session(&ws.id, "新会话", AgentType::Codex, None, None, None).unwrap();
        db.append_message(&session.id, None, None, "user", "text", json!({ "text": "中文😀".repeat(30) })).unwrap();
        let sessions = db.list_sessions(&ws.id, false).unwrap();
        assert_ne!(sessions[0].title, "新会话");
        assert!(sessions[0].title.chars().count() <= 49);
        assert!(sessions[0].title.ends_with('…'));
        assert_eq!(db.list_messages(&session.id, None, 10).unwrap().len(), 1);
    }

    #[test]
    fn task_foreign_key_requires_task_before_message() {
        let db = OrbitDb::open_in_memory().expect("open in-memory db");
        let ws = db.add_workspace("Orbit", "/tmp/orbit-fk").unwrap();
        let sess = db
            .create_session(&ws.id, "FK Test", AgentType::Codex, None, None, None)
            .unwrap();

        // Appending a message referencing a non-existent task must fail FK constraint
        let err = db.append_message(
            &sess.id,
            Some("missing-task".into()),
            None,
            "user",
            "text",
            json!({"text": "fail"}),
        );
        assert!(err.is_err());

        // Inserting task first then appending message and updating native_turn_id succeeds
        db.insert_task(&Task {
            id: "task-1".into(),
            session_id: sess.id.clone(),
            native_turn_id: None,
            runtime_id: Some("rt-1".into()),
            provider_id: None,
            config_version: None,
            status: TaskStatus::Running,
            error_message: None,
            started_at: 1,
            completed_at: None,
        })
        .unwrap();

        let msg = db
            .append_message(
                &sess.id,
                Some("task-1".into()),
                None,
                "user",
                "text",
                json!({"text": "ok"}),
            )
            .unwrap();
        assert_eq!(msg.task_id.as_deref(), Some("task-1"));
        db.update_task_native_turn_id("task-1", "turn-native-1")
            .unwrap();
    }

    #[test]
    fn upsert_message_updates_existing_native_item_in_place() {
        let db = OrbitDb::open_in_memory().expect("open in-memory db");
        let ws = db.add_workspace("Orbit", "/tmp/orbit-upsert").unwrap();
        let sess = db
            .create_session(&ws.id, "Upsert Test", AgentType::Codex, None, None, None)
            .unwrap();

        let started = db
            .upsert_message(
                &sess.id,
                None,
                Some("item-1".into()),
                "assistant",
                "agentMessage",
                json!({ "type": "agentMessage", "text": "" }),
            )
            .unwrap();
        let completed = db
            .upsert_message(
                &sess.id,
                None,
                Some("item-1".into()),
                "assistant",
                "agentMessage",
                json!({ "type": "agentMessage", "text": "done" }),
            )
            .unwrap();

        assert_eq!(started.id, completed.id);
        assert_eq!(started.seq, completed.seq);
        let all = db.list_messages(&sess.id, None, 10).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].content["text"], "done");
    }
}
