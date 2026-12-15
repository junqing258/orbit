/** SQLite schema migrations shared with the previous Rust implementation.
 * These statements are byte-for-byte equivalent in effect so both backends can
 * read the same database in either direction. */

export const MIGRATION_001_INIT = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS schema_migrations (
    version     INTEGER PRIMARY KEY,
    applied_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    root_path       TEXT NOT NULL UNIQUE,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    last_opened_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS providers (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    source          TEXT NOT NULL,
    agent_type      TEXT NOT NULL,
    base_url        TEXT NOT NULL,
    credential_ref  TEXT,
    default_model   TEXT,
    config_version  TEXT NOT NULL,
    enabled         INTEGER NOT NULL DEFAULT 1,
    extra_json      TEXT,
    updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    id                  TEXT PRIMARY KEY,
    workspace_id        TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    native_session_id   TEXT,
    agent_type          TEXT NOT NULL,
    provider_id         TEXT,
    model               TEXT,
    reasoning_effort    TEXT,
    title               TEXT NOT NULL,
    status              TEXT NOT NULL,
    is_archived         INTEGER NOT NULL DEFAULT 0,
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_workspace_updated
    ON sessions(workspace_id, is_archived, updated_at DESC);

CREATE TABLE IF NOT EXISTS tasks (
    id              TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    native_turn_id  TEXT,
    runtime_id      TEXT,
    provider_id     TEXT,
    config_version  TEXT,
    status          TEXT NOT NULL,
    error_message   TEXT,
    started_at      INTEGER NOT NULL,
    completed_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tasks_session_started
    ON tasks(session_id, started_at DESC);

CREATE TABLE IF NOT EXISTS message_cache (
    id              TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    task_id         TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    native_item_id  TEXT,
    seq             INTEGER NOT NULL,
    role            TEXT NOT NULL,
    msg_type        TEXT NOT NULL,
    content_json    TEXT NOT NULL,
    created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session_seq
    ON message_cache(session_id, seq ASC);

CREATE TABLE IF NOT EXISTS task_file_changes (
    id              TEXT PRIMARY KEY,
    task_id         TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    rel_path        TEXT NOT NULL,
    change_type     TEXT NOT NULL,
    additions       INTEGER NOT NULL DEFAULT 0,
    deletions       INTEGER NOT NULL DEFAULT 0,
    base_hash       TEXT,
    updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_changes_task
    ON task_file_changes(task_id);

CREATE TABLE IF NOT EXISTS app_settings (
    key             TEXT PRIMARY KEY,
    value_json      TEXT NOT NULL,
    updated_at      INTEGER NOT NULL
);
`;

export const MIGRATION_002_SESSION_TITLES = `
CREATE TABLE IF NOT EXISTS session_title_sources (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    source TEXT NOT NULL
);
INSERT OR IGNORE INTO session_title_sources(session_id, source)
    SELECT id, CASE WHEN title = '新会话' THEN 'pending' ELSE 'manual' END FROM sessions;
`;

export const MIGRATION_003_BOT_CHANNELS = `
CREATE TABLE IF NOT EXISTS bot_channels (
    id                    TEXT PRIMARY KEY,
    channel_type          TEXT NOT NULL,
    name                  TEXT NOT NULL,
    enabled               INTEGER NOT NULL DEFAULT 0,
    credential_ref        TEXT,
    account_id            TEXT,
    owner_peer_id         TEXT,
    default_workspace_id  TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
    allowed_peers_json    TEXT NOT NULL DEFAULT '[]',
    config_json           TEXT NOT NULL DEFAULT '{}',
    created_at            INTEGER NOT NULL,
    updated_at            INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_session_bindings (
    id                 TEXT PRIMARY KEY,
    channel_id         TEXT NOT NULL REFERENCES bot_channels(id) ON DELETE CASCADE,
    peer_id            TEXT NOT NULL,
    workspace_id       TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    session_id         TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    context_token      TEXT,
    context_updated_at INTEGER,
    last_reply_cache   TEXT,
    updated_at         INTEGER NOT NULL,
    UNIQUE(channel_id, peer_id)
);
CREATE INDEX IF NOT EXISTS idx_bot_bindings_session
    ON bot_session_bindings(session_id);

CREATE TABLE IF NOT EXISTS bot_message_logs (
    id               TEXT PRIMARY KEY,
    channel_id       TEXT NOT NULL REFERENCES bot_channels(id) ON DELETE CASCADE,
    external_msg_id  TEXT,
    direction        TEXT NOT NULL,
    peer_id          TEXT NOT NULL,
    session_id       TEXT,
    task_id          TEXT,
    summary          TEXT NOT NULL,
    status           TEXT NOT NULL,
    error_message    TEXT,
    created_at       INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_msg_dedup
    ON bot_message_logs(channel_id, external_msg_id)
    WHERE external_msg_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bot_logs_channel_created
    ON bot_message_logs(channel_id, created_at DESC);
`;

export const MIGRATION_004_BOT_TASK_SESSIONS = `
CREATE TABLE IF NOT EXISTS bot_task_sessions (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL
);
`;

export const MIGRATION_005_BOT_TASK_REPORT_INDEX = `
CREATE INDEX IF NOT EXISTS idx_message_bot_task_report
    ON message_cache(session_id, json_extract(content_json, '$.orbitTaskReportId'))
    WHERE role = 'user' AND json_extract(content_json, '$.orbitTaskReportId') IS NOT NULL;
`;

// Run with foreign key enforcement temporarily disabled, within a transaction;
// the caller checks all foreign keys before committing the table rebuild.
export const MIGRATION_006_BOT_OWNERSHIP = `
CREATE TABLE sessions_new (
    id TEXT PRIMARY KEY,
    owner_kind TEXT NOT NULL DEFAULT 'project' CHECK(owner_kind IN ('project', 'bot')),
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
    native_session_id TEXT, agent_type TEXT NOT NULL, provider_id TEXT, model TEXT,
    reasoning_effort TEXT, title TEXT NOT NULL, status TEXT NOT NULL,
    is_archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    CHECK((owner_kind = 'project' AND workspace_id IS NOT NULL) OR
          (owner_kind = 'bot' AND workspace_id IS NULL))
);
INSERT INTO sessions_new SELECT id, 'project', workspace_id, native_session_id, agent_type,
    provider_id, model, reasoning_effort, title, status, is_archived, created_at, updated_at FROM sessions;
DROP TABLE sessions;
ALTER TABLE sessions_new RENAME TO sessions;
CREATE INDEX idx_sessions_workspace_updated ON sessions(workspace_id, is_archived, updated_at DESC);
CREATE INDEX idx_sessions_owner_updated ON sessions(owner_kind, is_archived, updated_at DESC);

CREATE TABLE bot_session_bindings_new (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES bot_channels(id) ON DELETE CASCADE,
    peer_id TEXT NOT NULL, workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    context_token TEXT, context_updated_at INTEGER, last_reply_cache TEXT, updated_at INTEGER NOT NULL,
    UNIQUE(channel_id, peer_id)
);
INSERT INTO bot_session_bindings_new SELECT id, channel_id, peer_id, workspace_id, session_id,
    context_token, context_updated_at, last_reply_cache, updated_at FROM bot_session_bindings;
DROP TABLE bot_session_bindings;
ALTER TABLE bot_session_bindings_new RENAME TO bot_session_bindings;
CREATE INDEX idx_bot_bindings_session ON bot_session_bindings(session_id);
`;

export const MIGRATION_007_BOT_SESSION_ACCESS = `
CREATE TABLE IF NOT EXISTS bot_session_access (
    channel_id TEXT NOT NULL REFERENCES bot_channels(id) ON DELETE CASCADE,
    peer_id TEXT NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    PRIMARY KEY(channel_id, peer_id, session_id)
);
`;

export const MIGRATION_008_BOT_LEGACY_ROUTES = `
CREATE TABLE IF NOT EXISTS bot_legacy_session_routes (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL REFERENCES bot_channels(id) ON DELETE CASCADE,
    peer_id TEXT NOT NULL,
    PRIMARY KEY(session_id, channel_id, peer_id)
);
`;

export const MIGRATION_009_KERNEL_ENGINE = `
ALTER TABLE sessions ADD COLUMN engine TEXT NOT NULL DEFAULT 'codex';
CREATE TABLE IF NOT EXISTS session_operations (
    op_id       TEXT PRIMARY KEY,
    kind        TEXT NOT NULL,
    session_id  TEXT,
    status      TEXT NOT NULL DEFAULT 'pending',
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_operations_status
    ON session_operations(status, created_at);
`;

export const MIGRATIONS: Array<{ version: number; sql: string }> = [
  { version: 1, sql: MIGRATION_001_INIT },
  { version: 2, sql: MIGRATION_002_SESSION_TITLES },
  { version: 3, sql: MIGRATION_003_BOT_CHANNELS },
  { version: 4, sql: MIGRATION_004_BOT_TASK_SESSIONS },
  { version: 5, sql: MIGRATION_005_BOT_TASK_REPORT_INDEX },
  { version: 6, sql: MIGRATION_006_BOT_OWNERSHIP },
  { version: 7, sql: MIGRATION_007_BOT_SESSION_ACCESS },
  { version: 8, sql: MIGRATION_008_BOT_LEGACY_ROUTES },
  { version: 9, sql: MIGRATION_009_KERNEL_ENGINE },
];
