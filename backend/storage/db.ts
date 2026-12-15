import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

import {
  type AgentType,
  type AppSettings,
  type EngineKind,
  type BotChannelRecord,
  type BotMessageLogRecord,
  type BotSessionBinding,
  type BotTaskResult,
  type MessageItem,
  type Provider,
  type ProviderModel,
  type ProviderSource,
  type Session,
  type SessionStatus,
  type Task,
  type TaskFileChange,
  type TaskStatus,
  type Workspace,
  defaultAppSettings,
} from "../types";
import { defaultDbPath, now, parseJson, uuid, collapseWhitespace, takeChars, charCount } from "../util";
import { MIGRATIONS } from "./migrations";

type SqlRow = Record<string, unknown>;

function str(value: unknown): string {
  return String(value);
}

function optStr(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function int(value: unknown): number {
  return Number(value);
}

function optInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return Number(value);
}

const AGENT_TYPES: AgentType[] = [
  "codex",
  "claude_code",
  "gemini_cli",
  "open_code",
];

export function agentTypeFromLossy(value: string | null | undefined): AgentType {
  return AGENT_TYPES.includes(value as AgentType) ? (value as AgentType) : "codex";
}

export function providerSourceFromLossy(value: string): ProviderSource {
  return value === "ccswitch" ? "ccswitch" : "custom";
}

export function sessionStatusFromLossy(value: string | null | undefined): SessionStatus {
  switch (value) {
    case "running":
      return "running";
    case "waiting_approval":
      return "waiting_approval";
    case "archived":
      return "archived";
    case "error":
      return "error";
    default:
      return "idle";
  }
}

export function taskStatusFromLossy(value: string | null | undefined): TaskStatus {
  switch (value) {
    case "completed":
      return "completed";
    case "interrupted":
      return "interrupted";
    case "failed":
      return "failed";
    default:
      return "running";
  }
}

function mapSessionRow(row: SqlRow): Session {
  return {
    id: str(row.id),
    workspaceId: optStr(row.workspace_id),
    ownerKind: str(row.owner_kind) === "bot" ? "bot" : "project",
    nativeSessionId: optStr(row.native_session_id),
    agentType: agentTypeFromLossy(optStr(row.agent_type)),
    engine: optStr(row.engine) === "orbit" ? "orbit" : "codex",
    providerId: optStr(row.provider_id),
    model: optStr(row.model),
    reasoningEffort: optStr(row.reasoning_effort),
    title: str(row.title),
    status: sessionStatusFromLossy(optStr(row.status)),
    isArchived: int(row.is_archived) !== 0,
    createdAt: int(row.created_at),
    updatedAt: int(row.updated_at),
  };
}

function mapMessageRow(row: SqlRow): MessageItem {
  return {
    id: str(row.id),
    sessionId: str(row.session_id),
    taskId: optStr(row.task_id),
    nativeItemId: optStr(row.native_item_id),
    seq: int(row.seq),
    role: str(row.role),
    msgType: str(row.msg_type),
    content: parseJson(str(row.content_json)) ?? null,
    createdAt: int(row.created_at),
  };
}

function mapBotChannelRow(row: SqlRow): BotChannelRecord {
  return {
    id: str(row.id),
    channelType: str(row.channel_type),
    name: str(row.name),
    enabled: int(row.enabled) !== 0,
    credentialRef: optStr(row.credential_ref),
    accountId: optStr(row.account_id),
    ownerPeerId: optStr(row.owner_peer_id),
    defaultWorkspaceId: optStr(row.default_workspace_id),
    allowedPeers: (parseJson<string[]>(str(row.allowed_peers_json)) ?? []).filter(
      (item) => typeof item === "string",
    ),
    config: parseJson(str(row.config_json)) ?? {},
    createdAt: int(row.created_at),
    updatedAt: int(row.updated_at),
  };
}

function mapBotBindingRow(row: SqlRow): BotSessionBinding {
  return {
    id: str(row.id),
    channelId: str(row.channel_id),
    peerId: str(row.peer_id),
    workspaceId: optStr(row.workspace_id),
    sessionId: str(row.session_id),
    contextToken: optStr(row.context_token),
    contextUpdatedAt: optInt(row.context_updated_at),
    lastReplyCache: optStr(row.last_reply_cache),
    updatedAt: int(row.updated_at),
  };
}

const CHANNEL_COLUMNS =
  "id, channel_type, name, enabled, credential_ref, account_id, owner_peer_id, default_workspace_id, allowed_peers_json, config_json, created_at, updated_at";
const BINDING_COLUMNS =
  "id, channel_id, peer_id, workspace_id, session_id, context_token, context_updated_at, last_reply_cache, updated_at";
const SESSION_COLUMNS =
  "id, workspace_id, owner_kind, native_session_id, agent_type, engine, provider_id, model, reasoning_effort, title, status, is_archived, created_at, updated_at";
const MESSAGE_COLUMNS =
  "id, session_id, task_id, native_item_id, seq, role, msg_type, content_json, created_at";

export class OrbitDb {
  private readonly db: DatabaseSync;
  private closed = false;

  private constructor(db: DatabaseSync, readonly dataDir: string | null) {
    this.db = db;
  }

  static defaultDbPath(): string {
    const target = defaultDbPath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    return target;
  }

  static open(target: string): OrbitDb {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const db = new DatabaseSync(target, { enableForeignKeyConstraints: true });
    const instance = new OrbitDb(db, path.dirname(path.resolve(target)));
    try {
      instance.migrate();
    } catch (error) {
      instance.close();
      throw error;
    }
    return instance;
  }

  static openInMemory(): OrbitDb {
    const db = new DatabaseSync(":memory:", {
      enableForeignKeyConstraints: true,
    });
    const instance = new OrbitDb(db, null);
    try {
      instance.migrate();
    } catch (error) {
      instance.close();
      throw error;
    }
    return instance;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private migrate(): void {
    for (const migration of MIGRATIONS) {
      if (migration.version !== 1) {
        const applied = this.db
          .prepare("SELECT 1 FROM schema_migrations WHERE version = ?")
          .get(migration.version);
        if (applied) continue;
      }
      if (migration.version === 6) {
        this.db.exec("PRAGMA foreign_keys = OFF");
        try {
          this.transaction(() => {
            this.db.exec(migration.sql);
            const violations = this.db.prepare("PRAGMA foreign_key_check").all();
            if (violations.length > 0) throw new Error(`数据库迁移外键检查失败: ${JSON.stringify(violations)}`);
            this.db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(migration.version, now());
          });
        } finally {
          this.db.exec("PRAGMA foreign_keys = ON");
        }
        continue;
      }
      this.db.exec(migration.sql);
      this.db
        .prepare(
          "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)",
        )
        .run(migration.version, now());
    }
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw error;
    }
  }

  // ---- Workspaces ----

  listWorkspaces(): Workspace[] {
    return this.db
      .prepare(
        `SELECT id, name, root_path, created_at, updated_at, last_opened_at
         FROM workspaces ORDER BY last_opened_at DESC`,
      )
      .all()
      .map((row) => ({
        id: str(row.id),
        name: str(row.name),
        rootPath: str(row.root_path),
        createdAt: int(row.created_at),
        updatedAt: int(row.updated_at),
        lastOpenedAt: int(row.last_opened_at),
      }));
  }

  addWorkspace(name: string, rootPath: string): Workspace {
    const timestamp = now();
    const existing = this.db
      .prepare(
        `SELECT id, name, root_path, created_at, updated_at, last_opened_at
         FROM workspaces WHERE root_path = ?`,
      )
      .get(rootPath);
    if (existing) {
      this.db
        .prepare(
          "UPDATE workspaces SET last_opened_at = ?, updated_at = ? WHERE id = ?",
        )
        .run(timestamp, timestamp, str(existing.id));
      return {
        id: str(existing.id),
        name: str(existing.name),
        rootPath: str(existing.root_path),
        createdAt: int(existing.created_at),
        updatedAt: timestamp,
        lastOpenedAt: timestamp,
      };
    }
    const workspace: Workspace = {
      id: uuid(),
      name,
      rootPath,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastOpenedAt: timestamp,
    };
    this.db
      .prepare(
        `INSERT INTO workspaces (id, name, root_path, created_at, updated_at, last_opened_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        workspace.id,
        workspace.name,
        workspace.rootPath,
        workspace.createdAt,
        workspace.updatedAt,
        workspace.lastOpenedAt,
      );
    return workspace;
  }

  renameWorkspace(id: string, name: string): void {
    const changed = this.db
      .prepare("UPDATE workspaces SET name = ?, updated_at = ? WHERE id = ?")
      .run(name, now(), id);
    if (Number(changed.changes) === 0) {
      throw new Error(`not found: workspace ${id}`);
    }
  }

  removeWorkspace(id: string): void {
    this.db.prepare("DELETE FROM workspaces WHERE id = ?").run(id);
  }

  getWorkspace(id: string): Workspace | null {
    const row = this.db
      .prepare(
        `SELECT id, name, root_path, created_at, updated_at, last_opened_at
         FROM workspaces WHERE id = ?`,
      )
      .get(id);
    if (!row) return null;
    return {
      id: str(row.id),
      name: str(row.name),
      rootPath: str(row.root_path),
      createdAt: int(row.created_at),
      updatedAt: int(row.updated_at),
      lastOpenedAt: int(row.last_opened_at),
    };
  }

  // ---- Sessions ----

  listSessions(workspaceId: string, includeArchived: boolean): Session[] {
    const sql = includeArchived
      ? `SELECT ${SESSION_COLUMNS} FROM sessions WHERE workspace_id = ? ORDER BY updated_at DESC`
      : `SELECT ${SESSION_COLUMNS} FROM sessions WHERE workspace_id = ? AND is_archived = 0 ORDER BY updated_at DESC`;
    const sessions = this.db
      .prepare(sql)
      .all(workspaceId)
      .map(mapSessionRow);
    for (const session of sessions) {
      if (session.title === "新会话") {
        const title = this.generateSessionTitle(session.id);
        if (title) session.title = title;
      }
    }
    return sessions;
  }

  getSession(sessionId: string): Session | null {
    const row = this.db
      .prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`)
      .get(sessionId);
    return row ? mapSessionRow(row) : null;
  }

  listBotSessions(includeArchived = false): Session[] {
    return this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions
      WHERE owner_kind = 'bot' ${includeArchived ? "" : "AND is_archived = 0"}
      ORDER BY updated_at DESC`).all().map(mapSessionRow);
  }

  createBotSession(title: string, providerId: string | null, model: string | null, reasoningEffort: string | null, engine: EngineKind = "codex"): Session {
    return this.transaction(() => this.insertBotSession(title, providerId, model, reasoningEffort, engine));
  }

  private insertBotSession(title: string, providerId: string | null, model: string | null, reasoningEffort: string | null, engine: EngineKind = "codex"): Session {
      const id = uuid();
      const timestamp = now();
      this.db.prepare(`INSERT INTO sessions
        (id, owner_kind, workspace_id, agent_type, engine, provider_id, model, reasoning_effort, title, status, created_at, updated_at)
        VALUES (?, 'bot', NULL, 'codex', ?, ?, ?, ?, ?, 'idle', ?, ?)`)
        .run(id, engine, providerId, model, reasoningEffort, title, timestamp, timestamp);
      this.db.prepare("INSERT INTO session_title_sources(session_id, source) VALUES (?, ?)")
        .run(id, title === "新会话" ? "pending" : "manual");
      return this.getSession(id)!;
  }

  /** Upgrade a legacy peer on first use. Retrying returns the already-bound Bot session. */
  ensurePeerBotSession(channelId: string, peerId: string, providerId: string | null, model: string | null, reasoningEffort: string | null, engine: EngineKind = "codex"): Session {
    return this.transaction(() => {
      const binding = this.getBotBinding(channelId, peerId);
      const existing = binding ? this.getSession(binding.sessionId) : null;
      if (existing?.ownerKind === "bot" && this.peerCanAccessBotSession(channelId, peerId, existing.id)) return existing;
      return this.insertAndBindPeerBotSession(channelId, peerId, "微信会话", providerId, model, reasoningEffort, engine);
    });
  }

  createPeerBotSession(channelId: string, peerId: string, title: string, providerId: string | null, model: string | null, reasoningEffort: string | null, engine: EngineKind = "codex"): Session {
    return this.transaction(() => this.insertAndBindPeerBotSession(channelId, peerId, title, providerId, model, reasoningEffort, engine));
  }

  private insertAndBindPeerBotSession(channelId: string, peerId: string, title: string, providerId: string | null, model: string | null, reasoningEffort: string | null, engine: EngineKind = "codex"): Session {
    const previous = this.getBotBinding(channelId, peerId);
    if (previous && this.getSession(previous.sessionId)?.ownerKind === "project") {
      this.db.prepare("INSERT OR IGNORE INTO bot_legacy_session_routes(session_id, channel_id, peer_id) VALUES (?, ?, ?)")
        .run(previous.sessionId, channelId, peerId);
    }
    const session = this.insertBotSession(title, providerId, model, reasoningEffort, engine);
    this.db.prepare("INSERT INTO bot_session_access(channel_id, peer_id, session_id) VALUES (?, ?, ?)").run(channelId, peerId, session.id);
    this.db.prepare(`INSERT INTO bot_session_bindings
      (id, channel_id, peer_id, workspace_id, session_id, updated_at) VALUES (?, ?, ?, NULL, ?, ?)
      ON CONFLICT(channel_id, peer_id) DO UPDATE SET workspace_id = NULL, session_id = excluded.session_id, updated_at = excluded.updated_at`)
      .run(uuid(), channelId, peerId, session.id, now());
    return session;
  }

  peerCanAccessBotSession(channelId: string, peerId: string, sessionId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM bot_session_access a JOIN sessions s ON s.id = a.session_id
      WHERE a.channel_id = ? AND a.peer_id = ? AND a.session_id = ? AND s.owner_kind = 'bot' AND s.is_archived = 0`).get(channelId, peerId, sessionId));
  }

  legacyBotRoute(sessionId: string, taskId: string | null): { channelId: string; peerId: string } | null {
    if (taskId) {
      const logged = this.db.prepare(`SELECT channel_id, peer_id FROM bot_message_logs WHERE task_id = ? AND direction = 'outbound' ORDER BY created_at DESC LIMIT 1`).get(taskId);
      if (logged) return { channelId: str(logged.channel_id), peerId: str(logged.peer_id) };
    }
    const routes = this.db.prepare("SELECT channel_id, peer_id FROM bot_legacy_session_routes WHERE session_id = ? LIMIT 2").all(sessionId);
    return routes.length === 1 ? { channelId: str(routes[0].channel_id), peerId: str(routes[0].peer_id) } : null;
  }

  listPeerBotSessions(channelId: string, peerId: string): Session[] {
    return this.db.prepare(`SELECT ${SESSION_COLUMNS.split(", ").map((column) => `s.${column}`).join(", ")}
      FROM sessions s JOIN bot_session_access a ON a.session_id = s.id
      WHERE a.channel_id = ? AND a.peer_id = ? AND s.owner_kind = 'bot' AND s.is_archived = 0
      ORDER BY s.updated_at DESC`).all(channelId, peerId).map(mapSessionRow);
  }

  selectPeerBotSession(channelId: string, peerId: string, sessionId: string): void {
    this.transaction(() => {
      if (!this.peerCanAccessBotSession(channelId, peerId, sessionId)) throw new Error("无权访问该 Bot 会话");
      const result = this.db.prepare(`UPDATE bot_session_bindings SET session_id = ?, workspace_id = NULL, updated_at = ?
        WHERE channel_id = ? AND peer_id = ?`).run(sessionId, now(), channelId, peerId);
      if (result.changes !== 1) throw new Error("发送者尚未绑定会话");
    });
  }

  createSession(
    workspaceId: string,
    title: string,
    agentType: AgentType,
    providerId: string | null,
    model: string | null,
    reasoningEffort: string | null,
    engine: EngineKind = "codex",
  ): Session {
    const timestamp = now();
    const session: Session = {
      id: uuid(),
      workspaceId,
      ownerKind: "project",
      nativeSessionId: null,
      agentType,
      engine,
      providerId,
      model,
      reasoningEffort,
      title,
      status: "idle",
      isArchived: false,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.db
      .prepare(
        `INSERT INTO sessions (
            id, workspace_id, native_session_id, agent_type, engine, provider_id, model,
            reasoning_effort, title, status, is_archived, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        session.id,
        session.workspaceId,
        session.nativeSessionId,
        session.agentType,
        session.engine ?? "codex",
        session.providerId,
        session.model,
        session.reasoningEffort,
        session.title,
        session.status,
        session.createdAt,
        session.updatedAt,
      );
    this.db
      .prepare(
        "INSERT INTO session_title_sources(session_id, source) VALUES (?, ?)",
      )
      .run(session.id, title === "新会话" ? "pending" : "manual");
    return session;
  }

  /** Resolve either a cache ID or the native ID used by the frontend to a complete turn. */
  messageForkPoint(sessionId: string, messageId: string): { turnId: string; endSeq: number } {
    const row = this.db
      .prepare(
        `SELECT COALESCE(t.native_turn_id, json_extract(m.content_json, '$.orbitNativeTurnId')) AS turn_id
         FROM message_cache m LEFT JOIN tasks t ON t.id = m.task_id
         WHERE m.session_id = ? AND (m.id = ? OR m.native_item_id = ?)
         ORDER BY m.seq LIMIT 1`,
      )
      .get(sessionId, messageId, messageId);
    const turnId = row ? optStr(row.turn_id) : null;
    if (!turnId || turnId.length === 0) {
      throw new Error("此消息缺少 Codex 轮次信息，无法创建分支");
    }
    const endRow = this.db
      .prepare(
        `SELECT MAX(m.seq) AS end_seq FROM message_cache m LEFT JOIN tasks t ON t.id = m.task_id
         WHERE m.session_id = ? AND COALESCE(t.native_turn_id,
           json_extract(m.content_json, '$.orbitNativeTurnId')) = ?`,
      )
      .get(sessionId, turnId);
    return { turnId, endSeq: int(endRow?.end_seq ?? 0) };
  }

  /** Commit the new session and its history together; keep native turn IDs for future forks. */
  forkSessionHistory(
    source: Session,
    nativeId: string,
    endSeq: number,
    options: { sessionId?: string; engine?: EngineKind } = {},
  ): Session {
    return this.transaction(() => {
      const id = options.sessionId ?? uuid();
      const timestamp = now();
      const title = `${source.title} · 分支`;
      this.db
        .prepare(
          `INSERT INTO sessions (id, workspace_id, native_session_id, agent_type, engine, provider_id,
             model, reasoning_effort, title, status, is_archived, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', 0, ?, ?)`,
        )
        .run(
          id,
          source.workspaceId,
          nativeId,
          source.agentType,
          options.engine ?? source.engine ?? "codex",
          source.providerId,
          source.model,
          source.reasoningEffort,
          title,
          timestamp,
          timestamp,
        );
      this.db
        .prepare(
          "INSERT INTO session_title_sources(session_id, source) VALUES (?, 'manual')",
        )
        .run(id);
      this.db
        .prepare(
          `INSERT INTO message_cache (id, session_id, task_id, native_item_id, seq, role, msg_type, content_json, created_at)
             SELECT lower(hex(randomblob(16))), ?, NULL, m.native_item_id, m.seq, m.role, m.msg_type,
               json_set(m.content_json, '$.orbitNativeTurnId', COALESCE(t.native_turn_id,
                 json_extract(m.content_json, '$.orbitNativeTurnId'))), m.created_at
             FROM message_cache m LEFT JOIN tasks t ON t.id = m.task_id
             WHERE m.session_id = ? AND m.seq <= ? ORDER BY m.seq`,
        )
        .run(id, source.id, endSeq);
      return {
        ...source,
        id,
        nativeSessionId: nativeId,
        engine: options.engine ?? source.engine ?? "codex",
        title,
        status: "idle",
        isArchived: false,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
    });
  }

  updateSessionNativeId(sessionId: string, nativeId: string): void {
    this.db
      .prepare("UPDATE sessions SET native_session_id = ?, updated_at = ? WHERE id = ?")
      .run(nativeId, now(), sessionId);
  }

  isBotTaskSession(sessionId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT EXISTS(SELECT 1 FROM bot_task_sessions WHERE session_id = ?) AS present",
      )
      .get(sessionId);
    return int(row?.present ?? 0) !== 0;
  }

  botTaskParent(sessionId: string): string | null {
    const row = this.db
      .prepare(
        "SELECT parent_session_id FROM bot_task_sessions WHERE session_id = ?",
      )
      .get(sessionId);
    return row ? optStr(row.parent_session_id) : null;
  }

  /** The durable backlog is derived from completed worker tasks and report markers
   * already recorded in their parent's message history. */
  pendingBotTaskResults(limit: number): BotTaskResult[] {
    return this.db
      .prepare(
        `SELECT t.id AS task_id, t.session_id AS session_id, b.parent_session_id AS parent_session_id,
                t.status AS status, t.error_message AS error_message
         FROM tasks t JOIN bot_task_sessions b ON b.session_id = t.session_id
         JOIN sessions parent ON parent.id = b.parent_session_id
         WHERE t.status IN ('completed', 'failed', 'interrupted') AND parent.is_archived = 0
           AND parent.status NOT IN ('running', 'waiting_approval')
           AND NOT EXISTS(SELECT 1 FROM message_cache m WHERE m.session_id = parent.id AND m.role = 'user'
             AND json_extract(m.content_json, '$.orbitTaskReportId') IS NOT NULL
             AND json_extract(m.content_json, '$.orbitTaskReportId') = t.id)
         ORDER BY COALESCE(t.completed_at, t.started_at) ASC, t.id ASC LIMIT ?`,
      )
      .all(limit)
      .map((row) => ({
        taskId: str(row.task_id),
        sessionId: str(row.session_id),
        parentSessionId: str(row.parent_session_id),
        status: taskStatusFromLossy(optStr(row.status)),
        errorMessage: optStr(row.error_message),
      }));
  }

  taskReportMessages(sessionId: string, taskId: string): MessageItem[] {
    return this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS} FROM message_cache
         WHERE session_id = ? AND task_id = ? AND (role = 'user' OR (role = 'assistant' AND msg_type IN ('text', 'agentMessage')))
         ORDER BY seq ASC`,
      )
      .all(sessionId, taskId)
      .map(mapMessageRow);
  }

  markBotTaskSession(sessionId: string, parentSessionId: string): void {
    const changed = this.db
      .prepare(
        `INSERT INTO bot_task_sessions (session_id, parent_session_id)
         SELECT ?, ? WHERE ? <> ? AND NOT EXISTS(SELECT 1 FROM bot_task_sessions WHERE session_id = ?)`,
      )
      .run(sessionId, parentSessionId, sessionId, parentSessionId, parentSessionId);
    if (Number(changed.changes) === 0) {
      throw new Error("任务会话不能继续派发子任务");
    }
  }

  updateSessionTurnSettings(
    sessionId: string,
    settings: { providerId?: string | null; model?: string | null; reasoningEffort?: string | null },
  ): void {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (settings.providerId !== undefined) {
      sets.push("provider_id = ?");
      values.push(settings.providerId);
    }
    if (settings.model !== undefined) {
      sets.push("model = ?");
      values.push(settings.model);
    }
    if (settings.reasoningEffort !== undefined) {
      sets.push("reasoning_effort = ?");
      values.push(settings.reasoningEffort);
    }
    if (sets.length === 0) return;
    values.push(now(), sessionId);
    this.db
      .prepare(`UPDATE sessions SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`)
      .run(...(values as never[]));
  }

  setSessionModel(sessionId: string, model: string | null): void {
    const changed = this.db
      .prepare("UPDATE sessions SET model = ?, updated_at = ? WHERE id = ?")
      .run(model, now(), sessionId);
    if (Number(changed.changes) === 0) {
      throw new Error("未找到会话");
    }
  }

  renameSession(sessionId: string, title: string): void {
    const trimmed = title.trim();
    if (trimmed.length === 0) {
      throw new Error("会话名称不能为空");
    }
    this.transaction(() => {
      this.db
        .prepare("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?")
        .run(trimmed, now(), sessionId);
      this.db
        .prepare(
          "UPDATE session_title_sources SET source = 'manual' WHERE session_id = ?",
        )
        .run(sessionId);
    });
  }

  /** Use the first user message only; following turns never replace its preview. */
  generateSessionTitle(sessionId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT json_extract(m.content_json, '$.text') AS prompt FROM message_cache m
         JOIN session_title_sources t ON t.session_id = m.session_id
         WHERE m.session_id = ? AND m.role = 'user' AND t.source = 'pending'
         ORDER BY m.seq ASC LIMIT 1`,
      )
      .get(sessionId);
    const prompt = row ? optStr(row.prompt) : null;
    if (!prompt) return null;
    const line =
      prompt.split(/\r?\n/u).map((value) => value.trim()).find((value) => value.length > 0) ??
      "";
    const normalized = collapseWhitespace(line);
    if (normalized.length === 0) return null;
    const truncated =
      charCount(normalized) > 48
        ? `${takeChars(normalized, 48)}…`
        : normalized;
    this.transaction(() => {
      this.db
        .prepare("UPDATE sessions SET title = ? WHERE id = ?")
        .run(truncated, sessionId);
      this.db
        .prepare(
          "UPDATE session_title_sources SET source = 'prompt' WHERE session_id = ?",
        )
        .run(sessionId);
    });
    return truncated;
  }

  /** Runtime titles can refine automatically named conversations, never manual ones. */
  updateAutoSessionTitle(sessionId: string, title: string): boolean {
    const normalized = collapseWhitespace(title);
    if (normalized.length === 0) return false;
    return this.transaction(() => {
      const changed = this.db
        .prepare(
          `UPDATE sessions SET title = ?, updated_at = ? WHERE id = ? AND title <> ?
           AND EXISTS(SELECT 1 FROM session_title_sources WHERE session_id = ? AND source <> 'manual')`,
        )
        .run(normalized, now(), sessionId, normalized, sessionId);
      if (Number(changed.changes) > 0) {
        this.db
          .prepare(
            "UPDATE session_title_sources SET source = 'native' WHERE session_id = ?",
          )
          .run(sessionId);
      }
      return Number(changed.changes) > 0;
    });
  }

  archiveSession(sessionId: string, archived: boolean): void {
    this.ensureSessionInactive(sessionId);
    this.db
      .prepare(
        "UPDATE sessions SET is_archived = ?, status = ?, updated_at = ? WHERE id = ?",
      )
      .run(archived ? 1 : 0, archived ? "archived" : "idle", now(), sessionId);
  }

  deleteSession(sessionId: string): void {
    this.ensureSessionInactive(sessionId);
    // Foreign keys cascade to messages, tasks, file changes and title metadata.
    this.transaction(() => {
      this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
      const timestamp = now();
      this.db
        .prepare(
          `INSERT OR REPLACE INTO session_operations
           (op_id, kind, session_id, status, payload_json, created_at, updated_at)
           VALUES (?, 'delete', ?, 'pending', ?, ?, ?)`,
        )
        .run(
          `delete:${sessionId}`,
          sessionId,
          JSON.stringify({ sessionId }),
          timestamp,
          timestamp,
        );
    });
  }

  private ensureSessionInactive(sessionId: string): void {
    const row = this.db
      .prepare(
        `SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ? AND status IN ('running', 'waiting_approval'))
           OR EXISTS(SELECT 1 FROM tasks WHERE session_id = ? AND status = 'running') AS busy`,
      )
      .get(sessionId, sessionId);
    if (int(row?.busy ?? 0) !== 0) {
      throw new Error("请先停止当前执行，再归档或删除会话");
    }
  }

  updateSessionStatus(sessionId: string, status: SessionStatus): void {
    this.db
      .prepare("UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, now(), sessionId);
  }

  /** Use only when the owning runtime is gone (startup, or an absent active task). */
  recoverInactiveSessions(sessionId: string | null): void {
    this.transaction(() => {
      this.db
        .prepare(
          `UPDATE tasks SET status = 'interrupted', completed_at = ?,
             error_message = '任务连接已断开，已结束本地运行状态'
           WHERE status = 'running' AND (? IS NULL OR session_id = ?)`,
        )
        .run(now(), sessionId, sessionId);
      this.db
        .prepare(
          `UPDATE sessions SET status = 'idle'
           WHERE status IN ('running', 'waiting_approval') AND (? IS NULL OR id = ?)`,
        )
        .run(sessionId, sessionId);
    });
  }

  // ---- Messages ----

  appendMessage(
    sessionId: string,
    taskId: string | null,
    nativeItemId: string | null,
    role: string,
    msgType: string,
    content: unknown,
  ): MessageItem {
    const timestamp = now();
    const nextSeqRow = this.db
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM message_cache WHERE session_id = ?",
      )
      .get(sessionId);
    const item: MessageItem = {
      id: uuid(),
      sessionId,
      taskId,
      nativeItemId,
      seq: int(nextSeqRow?.next_seq ?? 1),
      role,
      msgType,
      content,
      createdAt: timestamp,
    };
    this.db
      .prepare(
        `INSERT INTO message_cache (
            id, session_id, task_id, native_item_id, seq, role, msg_type, content_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        item.sessionId,
        item.taskId,
        item.nativeItemId,
        item.seq,
        item.role,
        item.msgType,
        JSON.stringify(item.content),
        item.createdAt,
      );
    return item;
  }

  upsertMessage(
    sessionId: string,
    taskId: string | null,
    nativeItemId: string | null,
    role: string,
    msgType: string,
    content: unknown,
  ): MessageItem {
    if (nativeItemId !== null) {
      const existing = this.db
        .prepare(
          `SELECT id, seq, created_at FROM message_cache
           WHERE session_id = ? AND native_item_id = ?
           ORDER BY seq ASC LIMIT 1`,
        )
        .get(sessionId, nativeItemId);
      if (existing) {
        this.db
          .prepare(
            `UPDATE message_cache
             SET task_id = COALESCE(?, task_id), msg_type = ?, content_json = ?
             WHERE id = ?`,
          )
          .run(taskId, msgType, JSON.stringify(content), str(existing.id));
        return {
          id: str(existing.id),
          sessionId,
          taskId,
          nativeItemId,
          seq: int(existing.seq),
          role,
          msgType,
          content,
          createdAt: int(existing.created_at),
        };
      }
    }
    return this.appendMessage(sessionId, taskId, nativeItemId, role, msgType, content);
  }

  listMessages(sessionId: string, afterSeq: number | null, limit: number): MessageItem[] {
    return this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS} FROM message_cache
         WHERE session_id = ? AND seq > ?
         ORDER BY seq ASC LIMIT ?`,
      )
      .all(sessionId, afterSeq ?? 0, limit)
      .map(mapMessageRow);
  }

  // ---- Custom Providers ----

  listCustomProviders(): Provider[] {
    return this.db
      .prepare(
        `SELECT id, name, source, agent_type, base_url, credential_ref, default_model,
                config_version, enabled, extra_json, updated_at
         FROM providers WHERE source = 'custom' ORDER BY updated_at DESC`,
      )
      .all()
      .map((row) => {
        const credentialRef = optStr(row.credential_ref);
        const defaultModel = optStr(row.default_model);
        const extra = parseJson<Record<string, unknown>>(str(row.extra_json ?? "")) ?? {};
        const storedModels = Array.isArray(extra.models)
          ? (extra.models as ProviderModel[])
          : null;
        const models: ProviderModel[] = storedModels
          ? storedModels
          : defaultModel
            ? [
                {
                  id: defaultModel,
                  displayName: null,
                  reasoningLevels: [],
                  contextWindow: null,
                  autoCompactTokenLimit: null,
                },
              ]
            : [];
        const apiFormat =
          extra.apiFormat === "openai-chat" || extra.apiFormat === "anthropic" || extra.apiFormat === "openai-responses"
            ? extra.apiFormat
            : undefined;
        const authMode =
          extra.authMode === "bearer" || extra.authMode === "x-api-key" || extra.authMode === "none"
            ? extra.authMode
            : undefined;
        return {
          id: str(row.id),
          name: str(row.name),
          source: providerSourceFromLossy(str(row.source)),
          agentType: agentTypeFromLossy(optStr(row.agent_type)),
          baseUrl: str(row.base_url),
          hasCredential: credentialRef !== null,
          credentialRef,
          defaultModel,
          models,
          icon: null,
          iconColor: null,
          configVersion: str(row.config_version),
          enabled: int(row.enabled) !== 0,
          updatedAt: int(row.updated_at),
          ...(apiFormat ? { apiFormat } : {}),
          ...(authMode ? { authMode } : {}),
          ...(extra.headers && typeof extra.headers === "object" && !Array.isArray(extra.headers)
            ? { headers: extra.headers as Record<string, string> }
            : {}),
          ...(extra.requestExtra && typeof extra.requestExtra === "object" && !Array.isArray(extra.requestExtra)
            ? { requestExtra: extra.requestExtra as Record<string, unknown> }
            : {}),
        };
      });
  }

  upsertCustomProvider(provider: Provider): void {
    const extra: Record<string, unknown> = {};
    if (provider.apiFormat) extra.apiFormat = provider.apiFormat;
    if (provider.authMode) extra.authMode = provider.authMode;
    if (provider.headers) extra.headers = provider.headers;
    if (provider.requestExtra) extra.requestExtra = provider.requestExtra;
    extra.models = provider.models ?? [];
    const extraJson = JSON.stringify(extra);
    this.db
      .prepare(
        `INSERT INTO providers (
            id, name, source, agent_type, base_url, credential_ref,
            default_model, config_version, enabled, extra_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            agent_type = excluded.agent_type,
            base_url = excluded.base_url,
            credential_ref = excluded.credential_ref,
            default_model = excluded.default_model,
            config_version = excluded.config_version,
            enabled = excluded.enabled,
            extra_json = excluded.extra_json,
            updated_at = excluded.updated_at`,
      )
      .run(
        provider.id,
        provider.name,
        provider.source,
        provider.agentType,
        provider.baseUrl,
        provider.credentialRef,
        provider.defaultModel,
        provider.configVersion,
        provider.enabled ? 1 : 0,
        extraJson,
        provider.updatedAt,
      );
  }

  deleteCustomProvider(providerId: string): void {
    this.db
      .prepare("DELETE FROM providers WHERE id = ? AND source = 'custom'")
      .run(providerId);
  }

  // ---- Tasks & File Changes ----

  insertTask(task: Task): void {
    this.db
      .prepare(
        `INSERT INTO tasks (
            id, session_id, native_turn_id, runtime_id, provider_id,
            config_version, status, error_message, started_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        task.sessionId,
        task.nativeTurnId,
        task.runtimeId,
        task.providerId,
        task.configVersion,
        task.status,
        task.errorMessage,
        task.startedAt,
        task.completedAt,
      );
  }

  getTask(taskId: string): Task | null {
    const row = this.db
      .prepare(
        `SELECT id, session_id, native_turn_id, runtime_id, provider_id, config_version,
                status, error_message, started_at, completed_at
         FROM tasks WHERE id = ?`,
      )
      .get(taskId);
    if (!row) return null;
    return {
      id: str(row.id),
      sessionId: str(row.session_id),
      nativeTurnId: optStr(row.native_turn_id),
      runtimeId: optStr(row.runtime_id),
      providerId: optStr(row.provider_id),
      configVersion: optStr(row.config_version),
      status: taskStatusFromLossy(optStr(row.status)),
      errorMessage: optStr(row.error_message),
      startedAt: int(row.started_at),
      completedAt: optInt(row.completed_at),
    };
  }

  updateTaskNativeTurnId(taskId: string, nativeTurnId: string): void {
    this.db
      .prepare("UPDATE tasks SET native_turn_id = ? WHERE id = ?")
      .run(nativeTurnId, taskId);
  }

  updateTaskStatus(
    taskId: string,
    status: TaskStatus,
    errorMessage: string | null,
  ): void {
    const completedAt = status === "running" ? null : now();
    this.db
      .prepare(
        "UPDATE tasks SET status = ?, error_message = ?, completed_at = ? WHERE id = ?",
      )
      .run(status, errorMessage, completedAt, taskId);
  }

  listTaskFileChanges(taskId: string): TaskFileChange[] {
    return this.db
      .prepare(
        `SELECT id, task_id, session_id, rel_path, change_type, additions, deletions, base_hash, updated_at
         FROM task_file_changes WHERE task_id = ? ORDER BY rel_path ASC`,
      )
      .all(taskId)
      .map((row) => ({
        id: str(row.id),
        taskId: str(row.task_id),
        sessionId: str(row.session_id),
        relPath: str(row.rel_path),
        changeType: str(row.change_type),
        additions: int(row.additions),
        deletions: int(row.deletions),
        baseHash: optStr(row.base_hash),
        updatedAt: int(row.updated_at),
      }));
  }

  // ---- Settings ----

  loadSettings(): AppSettings {
    const row = this.db
      .prepare("SELECT value_json FROM app_settings WHERE key = 'app_settings'")
      .get();
    if (!row) return defaultAppSettings();
    const parsed = parseJson<Partial<AppSettings>>(str(row.value_json));
    if (!parsed || typeof parsed !== "object") {
      throw new Error("invalid settings json");
    }
    return {
      ...defaultAppSettings(),
      ...parsed,
      staticServer: {
        ...defaultAppSettings().staticServer,
        ...(parsed.staticServer ?? {}),
      },
    };
  }

  saveSettings(settings: AppSettings): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES ('app_settings', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(settings), now());
  }

  // ---- Bot channels ----

  listBotChannels(): BotChannelRecord[] {
    return this.db
      .prepare(`SELECT ${CHANNEL_COLUMNS} FROM bot_channels ORDER BY created_at ASC`)
      .all()
      .map(mapBotChannelRow);
  }

  getBotChannel(id: string): BotChannelRecord | null {
    const row = this.db
      .prepare(`SELECT ${CHANNEL_COLUMNS} FROM bot_channels WHERE id = ?`)
      .get(id);
    return row ? mapBotChannelRow(row) : null;
  }

  upsertBotChannel(channel: BotChannelRecord): void {
    this.db
      .prepare(
        `INSERT INTO bot_channels (
            id, channel_type, name, enabled, credential_ref, account_id, owner_peer_id,
            default_workspace_id, allowed_peers_json, config_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
            updated_at = excluded.updated_at`,
      )
      .run(
        channel.id,
        channel.channelType,
        channel.name,
        channel.enabled ? 1 : 0,
        channel.credentialRef,
        channel.accountId,
        channel.ownerPeerId,
        channel.defaultWorkspaceId,
        JSON.stringify(channel.allowedPeers),
        JSON.stringify(channel.config),
        channel.createdAt,
        channel.updatedAt,
      );
  }

  updateBotChannelConfig(id: string, config: unknown): void {
    this.db
      .prepare(
        "UPDATE bot_channels SET config_json = ?, updated_at = ? WHERE id = ?",
      )
      .run(JSON.stringify(config), now(), id);
  }

  deleteBotChannel(id: string): void {
    this.db.prepare("DELETE FROM bot_channels WHERE id = ?").run(id);
  }

  getBotBinding(channelId: string, peerId: string): BotSessionBinding | null {
    const row = this.db
      .prepare(
        `SELECT ${BINDING_COLUMNS} FROM bot_session_bindings WHERE channel_id = ? AND peer_id = ?`,
      )
      .get(channelId, peerId);
    return row ? mapBotBindingRow(row) : null;
  }

  listBotBindingsForSession(sessionId: string): BotSessionBinding[] {
    return this.db
      .prepare(
        `SELECT ${BINDING_COLUMNS} FROM bot_session_bindings WHERE session_id = ? ORDER BY updated_at DESC`,
      )
      .all(sessionId)
      .map(mapBotBindingRow);
  }

  listAllBotBindings(): BotSessionBinding[] {
    return this.db
      .prepare(
        `SELECT ${BINDING_COLUMNS} FROM bot_session_bindings ORDER BY updated_at DESC`,
      )
      .all()
      .map(mapBotBindingRow);
  }

  upsertBotBinding(
    channelId: string,
    peerId: string,
    workspaceId: string,
    sessionId: string,
    contextToken: string | null,
  ): BotSessionBinding {
    const timestamp = now();
    const id = uuid();
    const contextUpdatedAt = contextToken !== null ? timestamp : null;
    this.db
      .prepare(
        `INSERT INTO bot_session_bindings (
            id, channel_id, peer_id, workspace_id, session_id, context_token, context_updated_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_id, peer_id) DO UPDATE SET
            workspace_id = excluded.workspace_id,
            session_id = excluded.session_id,
            context_token = COALESCE(excluded.context_token, bot_session_bindings.context_token),
            context_updated_at = COALESCE(excluded.context_updated_at, bot_session_bindings.context_updated_at),
            updated_at = excluded.updated_at`,
      )
      .run(
        id,
        channelId,
        peerId,
        workspaceId,
        sessionId,
        contextToken,
        contextUpdatedAt,
        timestamp,
      );
    const binding = this.getBotBinding(channelId, peerId);
    if (!binding) throw new Error("failed to reload bot binding");
    return binding;
  }

  updateBotBindingContext(channelId: string, peerId: string, contextToken: string): void {
    const timestamp = now();
    this.db
      .prepare(
        `UPDATE bot_session_bindings
         SET context_token = ?, context_updated_at = ?, updated_at = ?
         WHERE channel_id = ? AND peer_id = ?`,
      )
      .run(contextToken, timestamp, timestamp, channelId, peerId);
  }

  updateBotBindingLastReply(channelId: string, peerId: string, reply: string): void {
    this.db
      .prepare(
        `UPDATE bot_session_bindings
         SET last_reply_cache = ?, updated_at = ?
         WHERE channel_id = ? AND peer_id = ?`,
      )
      .run(reply, now(), channelId, peerId);
  }

  deleteBotBindingsForChannel(channelId: string): void {
    this.db
      .prepare("DELETE FROM bot_session_bindings WHERE channel_id = ?")
      .run(channelId);
  }

  /** Records a bot message event. Returns false when an entry with the same
   * `(channel_id, external_msg_id)` already exists (atomic deduplication). */
  recordBotMessageLog(
    channelId: string,
    externalMsgId: string | null,
    direction: string,
    peerId: string,
    sessionId: string | null,
    taskId: string | null,
    summary: string,
    status: string,
    errorMessage: string | null,
  ): boolean {
    const inserted = this.db
      .prepare(
        `INSERT OR IGNORE INTO bot_message_logs (
            id, channel_id, external_msg_id, direction, peer_id,
            session_id, task_id, summary, status, error_message, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        uuid(),
        channelId,
        externalMsgId,
        direction,
        peerId,
        sessionId,
        taskId,
        takeChars(summary, 240),
        status,
        errorMessage,
        now(),
      );
    // Keep at most 500 recent log entries per channel.
    this.db
      .prepare(
        `DELETE FROM bot_message_logs
         WHERE channel_id = ?
           AND id NOT IN (
               SELECT id FROM bot_message_logs
               WHERE channel_id = ?
               ORDER BY created_at DESC
               LIMIT 500
           )`,
      )
      .run(channelId, channelId);
    return Number(inserted.changes) > 0;
  }

  // ---- Session operation journal ----

  listSessionOperations(status: string | null = "pending"): Array<{
    opId: string;
    kind: string;
    sessionId: string | null;
    status: string;
    payload: Record<string, unknown>;
    createdAt: number;
    updatedAt: number;
  }> {
    const rows = status
      ? this.db
          .prepare(
            `SELECT op_id, kind, session_id, status, payload_json, created_at, updated_at
             FROM session_operations WHERE status = ? ORDER BY created_at ASC`,
          )
          .all(status)
      : this.db
          .prepare(
            `SELECT op_id, kind, session_id, status, payload_json, created_at, updated_at
             FROM session_operations ORDER BY created_at ASC`,
          )
          .all();
    return rows.map((row) => ({
      opId: str(row.op_id),
      kind: str(row.kind),
      sessionId: optStr(row.session_id),
      status: str(row.status),
      payload: parseJson<Record<string, unknown>>(str(row.payload_json)) ?? {},
      createdAt: int(row.created_at),
      updatedAt: int(row.updated_at),
    }));
  }

  insertSessionOperation(
    opId: string,
    kind: string,
    sessionId: string | null,
    payload: Record<string, unknown>,
    status = "pending",
  ): void {
    const timestamp = now();
    this.db
      .prepare(
        `INSERT INTO session_operations (op_id, kind, session_id, status, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(op_id) DO UPDATE SET status = excluded.status, payload_json = excluded.payload_json, updated_at = excluded.updated_at`,
      )
      .run(opId, kind, sessionId, status, JSON.stringify(payload), timestamp, timestamp);
  }

  deleteSessionOperation(opId: string): void {
    this.db.prepare("DELETE FROM session_operations WHERE op_id = ?").run(opId);
  }

  completeSessionOperation(opId: string): void {
    this.db
      .prepare("UPDATE session_operations SET status = 'ready', updated_at = ? WHERE op_id = ?")
      .run(now(), opId);
    this.db.prepare("DELETE FROM session_operations WHERE op_id = ?").run(opId);
  }

  listBotMessageLogs(channelId: string, limit: number): BotMessageLogRecord[] {
    return this.db
      .prepare(
        `SELECT id, channel_id, external_msg_id, direction, peer_id,
                session_id, task_id, summary, status, error_message, created_at
         FROM bot_message_logs
         WHERE channel_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(channelId, limit)
      .map((row) => ({
        id: str(row.id),
        channelId: str(row.channel_id),
        externalMsgId: optStr(row.external_msg_id),
        direction: str(row.direction),
        peerId: str(row.peer_id),
        sessionId: optStr(row.session_id),
        taskId: optStr(row.task_id),
        summary: str(row.summary),
        status: str(row.status),
        errorMessage: optStr(row.error_message),
        createdAt: int(row.created_at),
      }));
  }
}
