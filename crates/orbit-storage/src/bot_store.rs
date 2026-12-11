use chrono::Utc;
use orbit_core::Result;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::db::{map_sql_err, OrbitDb};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotChannelRecord {
    pub id: String,
    pub channel_type: String,
    pub name: String,
    pub enabled: bool,
    pub credential_ref: Option<String>,
    pub account_id: Option<String>,
    pub owner_peer_id: Option<String>,
    pub default_workspace_id: Option<String>,
    pub allowed_peers: Vec<String>,
    pub config: Value,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotSessionBinding {
    pub id: String,
    pub channel_id: String,
    pub peer_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub context_token: Option<String>,
    pub context_updated_at: Option<i64>,
    pub last_reply_cache: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotMessageLogRecord {
    pub id: String,
    pub channel_id: String,
    pub external_msg_id: Option<String>,
    pub direction: String,
    pub peer_id: String,
    pub session_id: Option<String>,
    pub task_id: Option<String>,
    pub summary: String,
    pub status: String,
    pub error_message: Option<String>,
    pub created_at: i64,
}

fn row_to_channel(row: &rusqlite::Row<'_>) -> rusqlite::Result<BotChannelRecord> {
    let allowed_raw: String = row.get(8)?;
    let config_raw: String = row.get(9)?;
    Ok(BotChannelRecord {
        id: row.get(0)?,
        channel_type: row.get(1)?,
        name: row.get(2)?,
        enabled: row.get::<_, i64>(3)? != 0,
        credential_ref: row.get(4)?,
        account_id: row.get(5)?,
        owner_peer_id: row.get(6)?,
        default_workspace_id: row.get(7)?,
        allowed_peers: serde_json::from_str(&allowed_raw).unwrap_or_default(),
        config: serde_json::from_str(&config_raw).unwrap_or_else(|_| Value::Object(Default::default())),
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

fn row_to_binding(row: &rusqlite::Row<'_>) -> rusqlite::Result<BotSessionBinding> {
    Ok(BotSessionBinding {
        id: row.get(0)?,
        channel_id: row.get(1)?,
        peer_id: row.get(2)?,
        workspace_id: row.get(3)?,
        session_id: row.get(4)?,
        context_token: row.get(5)?,
        context_updated_at: row.get(6)?,
        last_reply_cache: row.get(7)?,
        updated_at: row.get(8)?,
    })
}

impl OrbitDb {
    pub fn list_bot_channels(&self) -> Result<Vec<BotChannelRecord>> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, channel_type, name, enabled, credential_ref, account_id, owner_peer_id,
                        default_workspace_id, allowed_peers_json, config_json, created_at, updated_at
                 FROM bot_channels ORDER BY created_at ASC",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], row_to_channel)
            .map_err(map_sql_err)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(map_sql_err)
    }

    pub fn get_bot_channel(&self, id: &str) -> Result<Option<BotChannelRecord>> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT id, channel_type, name, enabled, credential_ref, account_id, owner_peer_id,
                    default_workspace_id, allowed_peers_json, config_json, created_at, updated_at
             FROM bot_channels WHERE id = ?1",
            params![id],
            row_to_channel,
        )
        .optional()
        .map_err(map_sql_err)
    }

    pub fn upsert_bot_channel(&self, channel: &BotChannelRecord) -> Result<()> {
        let conn = self.lock()?;
        let allowed_json = serde_json::to_string(&channel.allowed_peers)
            .map_err(|e| orbit_core::OrbitError::Storage(format!("serialize allowed_peers: {e}")))?;
        let config_json = serde_json::to_string(&channel.config)
            .map_err(|e| orbit_core::OrbitError::Storage(format!("serialize config: {e}")))?;
        conn.execute(
            "INSERT INTO bot_channels (
                id, channel_type, name, enabled, credential_ref, account_id, owner_peer_id,
                default_workspace_id, allowed_peers_json, config_json, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(id) DO UPDATE SET
                channel_type = excluded.channel_type,
                name = excluded.name,
                enabled = excluded.enabled,
                credential_ref = excluded.credential_ref,
                account_id = excluded.account_id,
                owner_peer_id = excluded.owner_peer_id,
                default_workspace_id = excluded.default_workspace_id,
                allowed_peers_json = excluded.allowed_peers_json,
                config_json = excluded.config_json,
                updated_at = excluded.updated_at",
            params![
                channel.id,
                channel.channel_type,
                channel.name,
                if channel.enabled { 1i64 } else { 0i64 },
                channel.credential_ref,
                channel.account_id,
                channel.owner_peer_id,
                channel.default_workspace_id,
                allowed_json,
                config_json,
                channel.created_at,
                channel.updated_at,
            ],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    pub fn update_bot_channel_config(&self, id: &str, config: &Value) -> Result<()> {
        let conn = self.lock()?;
        let now = Utc::now().timestamp_millis();
        let config_json = serde_json::to_string(config)
            .map_err(|e| orbit_core::OrbitError::Storage(format!("serialize config: {e}")))?;
        conn.execute(
            "UPDATE bot_channels SET config_json = ?1, updated_at = ?2 WHERE id = ?3",
            params![config_json, now, id],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    pub fn delete_bot_channel(&self, id: &str) -> Result<()> {
        let conn = self.lock()?;
        conn.execute("DELETE FROM bot_channels WHERE id = ?1", params![id])
            .map_err(map_sql_err)?;
        Ok(())
    }

    // ---- Session Bindings ----

    pub fn get_bot_binding(
        &self,
        channel_id: &str,
        peer_id: &str,
    ) -> Result<Option<BotSessionBinding>> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT id, channel_id, peer_id, workspace_id, session_id, context_token,
                    context_updated_at, last_reply_cache, updated_at
             FROM bot_session_bindings WHERE channel_id = ?1 AND peer_id = ?2",
            params![channel_id, peer_id],
            row_to_binding,
        )
        .optional()
        .map_err(map_sql_err)
    }

    pub fn list_bot_bindings_for_session(&self, session_id: &str) -> Result<Vec<BotSessionBinding>> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, channel_id, peer_id, workspace_id, session_id, context_token,
                        context_updated_at, last_reply_cache, updated_at
                 FROM bot_session_bindings WHERE session_id = ?1 ORDER BY updated_at DESC",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map(params![session_id], row_to_binding)
            .map_err(map_sql_err)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(map_sql_err)
    }

    pub fn list_all_bot_bindings(&self) -> Result<Vec<BotSessionBinding>> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, channel_id, peer_id, workspace_id, session_id, context_token,
                        context_updated_at, last_reply_cache, updated_at
                 FROM bot_session_bindings ORDER BY updated_at DESC",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], row_to_binding)
            .map_err(map_sql_err)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(map_sql_err)
    }

    pub fn upsert_bot_binding(
        &self,
        channel_id: &str,
        peer_id: &str,
        workspace_id: &str,
        session_id: &str,
        context_token: Option<&str>,
    ) -> Result<BotSessionBinding> {
        let conn = self.lock()?;
        let now = Utc::now().timestamp_millis();
        let id = Uuid::new_v4().to_string();
        let ctx_ts = context_token.map(|_| now);
        conn.execute(
            "INSERT INTO bot_session_bindings (
                id, channel_id, peer_id, workspace_id, session_id, context_token, context_updated_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(channel_id, peer_id) DO UPDATE SET
                workspace_id = excluded.workspace_id,
                session_id = excluded.session_id,
                context_token = COALESCE(excluded.context_token, bot_session_bindings.context_token),
                context_updated_at = COALESCE(excluded.context_updated_at, bot_session_bindings.context_updated_at),
                updated_at = excluded.updated_at",
            params![id, channel_id, peer_id, workspace_id, session_id, context_token, ctx_ts, now],
        )
        .map_err(map_sql_err)?;
        drop(conn);
        self.get_bot_binding(channel_id, peer_id)?
            .ok_or_else(|| orbit_core::OrbitError::Storage("failed to reload bot binding".into()))
    }

    pub fn update_bot_binding_context(
        &self,
        channel_id: &str,
        peer_id: &str,
        context_token: &str,
    ) -> Result<()> {
        let conn = self.lock()?;
        let now = Utc::now().timestamp_millis();
        conn.execute(
            "UPDATE bot_session_bindings
             SET context_token = ?1, context_updated_at = ?2, updated_at = ?2
             WHERE channel_id = ?3 AND peer_id = ?4",
            params![context_token, now, channel_id, peer_id],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    pub fn update_bot_binding_last_reply(
        &self,
        channel_id: &str,
        peer_id: &str,
        reply: &str,
    ) -> Result<()> {
        let conn = self.lock()?;
        let now = Utc::now().timestamp_millis();
        conn.execute(
            "UPDATE bot_session_bindings
             SET last_reply_cache = ?1, updated_at = ?2
             WHERE channel_id = ?3 AND peer_id = ?4",
            params![reply, now, channel_id, peer_id],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    pub fn delete_bot_bindings_for_channel(&self, channel_id: &str) -> Result<()> {
        let conn = self.lock()?;
        conn.execute(
            "DELETE FROM bot_session_bindings WHERE channel_id = ?1",
            params![channel_id],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    // ---- Message Dedup & Audit Logs ----

    /// Records a bot message event. Returns `Ok(false)` if an entry with the same
    /// `(channel_id, external_msg_id)` already exists (atomic deduplication).
    #[allow(clippy::too_many_arguments)]
    pub fn record_bot_message_log(
        &self,
        channel_id: &str,
        external_msg_id: Option<&str>,
        direction: &str,
        peer_id: &str,
        session_id: Option<&str>,
        task_id: Option<&str>,
        summary: &str,
        status: &str,
        error_message: Option<&str>,
    ) -> Result<bool> {
        let conn = self.lock()?;
        let now = Utc::now().timestamp_millis();
        let id = Uuid::new_v4().to_string();
        let safe_summary: String = summary.chars().take(240).collect();
        let inserted = conn
            .execute(
                "INSERT OR IGNORE INTO bot_message_logs (
                    id, channel_id, external_msg_id, direction, peer_id,
                    session_id, task_id, summary, status, error_message, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    id,
                    channel_id,
                    external_msg_id,
                    direction,
                    peer_id,
                    session_id,
                    task_id,
                    safe_summary,
                    status,
                    error_message,
                    now,
                ],
            )
            .map_err(map_sql_err)?;

        // Keep at most 500 recent log entries per channel.
        let _ = conn.execute(
            "DELETE FROM bot_message_logs
             WHERE channel_id = ?1
               AND id NOT IN (
                   SELECT id FROM bot_message_logs
                   WHERE channel_id = ?1
                   ORDER BY created_at DESC
                   LIMIT 500
               )",
            params![channel_id],
        );

        Ok(inserted > 0)
    }

    pub fn list_bot_message_logs(
        &self,
        channel_id: &str,
        limit: usize,
    ) -> Result<Vec<BotMessageLogRecord>> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, channel_id, external_msg_id, direction, peer_id,
                        session_id, task_id, summary, status, error_message, created_at
                 FROM bot_message_logs
                 WHERE channel_id = ?1
                 ORDER BY created_at DESC
                 LIMIT ?2",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map(params![channel_id, limit as i64], |row| {
                Ok(BotMessageLogRecord {
                    id: row.get(0)?,
                    channel_id: row.get(1)?,
                    external_msg_id: row.get(2)?,
                    direction: row.get(3)?,
                    peer_id: row.get(4)?,
                    session_id: row.get(5)?,
                    task_id: row.get(6)?,
                    summary: row.get(7)?,
                    status: row.get(8)?,
                    error_message: row.get(9)?,
                    created_at: row.get(10)?,
                })
            })
            .map_err(map_sql_err)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(map_sql_err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use orbit_core::AgentType;
    use serde_json::json;

    #[test]
    fn bot_channel_binding_and_dedup_round_trip() {
        let db = OrbitDb::open_in_memory().unwrap();
        let ws = db.add_workspace("Orbit", "/tmp/orbit-bot-test").unwrap();
        let sess = db
            .create_session(&ws.id, "微信会话", AgentType::Codex, None, None, None)
            .unwrap();

        let rec = BotChannelRecord {
            id: "wechat-default".into(),
            channel_type: "wechat_ilink".into(),
            name: "微信 Bot".into(),
            enabled: true,
            credential_ref: Some("orbit:bot:wechat-default:token".into()),
            account_id: Some("bot@im.bot".into()),
            owner_peer_id: Some("owner@im.wechat".into()),
            default_workspace_id: Some(ws.id.clone()),
            allowed_peers: vec!["owner@im.wechat".into()],
            config: json!({ "baseUrl": "https://ilinkai.weixin.qq.com" }),
            created_at: 100,
            updated_at: 100,
        };
        db.upsert_bot_channel(&rec).unwrap();

        let loaded = db.get_bot_channel("wechat-default").unwrap().unwrap();
        assert_eq!(loaded.account_id.as_deref(), Some("bot@im.bot"));
        assert_eq!(loaded.allowed_peers, vec!["owner@im.wechat"]);

        let binding = db
            .upsert_bot_binding("wechat-default", "owner@im.wechat", &ws.id, &sess.id, Some("ctx-1"))
            .unwrap();
        assert_eq!(binding.context_token.as_deref(), Some("ctx-1"));
        assert_eq!(db.list_bot_bindings_for_session(&sess.id).unwrap().len(), 1);

        db.update_bot_binding_last_reply("wechat-default", "owner@im.wechat", "完成修改")
            .unwrap();
        let updated = db
            .get_bot_binding("wechat-default", "owner@im.wechat")
            .unwrap()
            .unwrap();
        assert_eq!(updated.last_reply_cache.as_deref(), Some("完成修改"));

        // Deduplication on external_msg_id
        assert!(db
            .record_bot_message_log(
                "wechat-default",
                Some("wx-msg-1"),
                "inbound",
                "owner@im.wechat",
                Some(&sess.id),
                None,
                "帮我运行测试",
                "received",
                None,
            )
            .unwrap());
        assert!(!db
            .record_bot_message_log(
                "wechat-default",
                Some("wx-msg-1"),
                "inbound",
                "owner@im.wechat",
                Some(&sess.id),
                None,
                "帮我运行测试",
                "received",
                None,
            )
            .unwrap());
        assert_eq!(db.list_bot_message_logs("wechat-default", 20).unwrap().len(), 1);
    }
}
