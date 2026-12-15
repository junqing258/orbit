import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { OrbitDb } from "./db";
import { MIGRATIONS } from "./migrations";
import type { Provider } from "../types";

const roots: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("kernel database extensions", () => {
  it("backfills sessions.engine to codex for legacy databases", () => {
    const target = path.join(tempDir("orbit-engine-migrate-"), "orbit.db");
    const legacy = new DatabaseSync(target);
    for (const migration of MIGRATIONS.filter((item) => item.version <= 8)) {
      legacy.exec(migration.sql);
      legacy.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, 1)").run(migration.version);
    }
    legacy.exec(`
      INSERT INTO workspaces VALUES ('w', 'Project', '/old', 1, 1, 1);
      INSERT INTO sessions (id, workspace_id, native_session_id, agent_type, provider_id, model, reasoning_effort, title, status, is_archived, created_at, updated_at)
      VALUES ('legacy', 'w', NULL, 'codex', NULL, NULL, NULL, 'Old', 'idle', 0, 1, 1);
    `);
    legacy.close();
    const db = OrbitDb.open(target);
    expect(db.getSession("legacy")?.engine).toBe("codex");
    const workspace = db.addWorkspace("New", "/new");
    const orbit = db.createSession(workspace.id, "Orbit", "codex", "p", "m", "high", "orbit");
    expect(orbit.engine).toBe("orbit");
    expect(db.getSession(orbit.id)?.engine).toBe("orbit");
    const bot = db.createBotSession("Bot", "p", "m", "low", "orbit");
    expect(bot.engine).toBe("orbit");
    db.upsertBotChannel({
      id: "c",
      channelType: "wechat_ilink",
      name: "WeChat",
      enabled: false,
      credentialRef: null,
      accountId: null,
      ownerPeerId: null,
      defaultWorkspaceId: null,
      allowedPeers: [],
      config: {},
      createdAt: 1,
      updatedAt: 1,
    });
    const peer = db.ensurePeerBotSession("c", "peer", "p", "m", null, "orbit");
    expect(peer.engine).toBe("orbit");
    db.close();
    const reopened = OrbitDb.open(target);
    expect(reopened.getSession(orbit.id)?.engine).toBe("orbit");
    expect(reopened.getSession("legacy")?.engine).toBe("codex");
    reopened.close();
  });

  it("round-trips provider extra_json, models and protocol fields", () => {
    const target = path.join(tempDir("orbit-provider-extra-"), "orbit.db");
    let db = OrbitDb.open(target);
    const provider: Provider = {
      id: "custom-1",
      name: "Custom",
      source: "custom",
      agentType: "codex",
      baseUrl: "https://api.example.com/v1",
      credentialRef: "cred-1",
      hasCredential: true,
      defaultModel: "m1",
      models: [
        {
          id: "m1",
          displayName: "Model One",
          reasoningLevels: ["low", "high"],
          contextWindow: 200000,
          autoCompactTokenLimit: 150000,
        },
      ],
      icon: null,
      iconColor: null,
      configVersion: "v1",
      enabled: true,
      updatedAt: 1,
      apiFormat: "anthropic",
      authMode: "x-api-key",
      headers: { "x-test": "yes" },
      requestExtra: { temperature: 0.1 },
    };
    db.upsertCustomProvider(provider);
    db.close();
    db = OrbitDb.open(target);
    const loaded = db.listCustomProviders()[0];
    expect(loaded).toMatchObject({
      apiFormat: "anthropic",
      authMode: "x-api-key",
      headers: { "x-test": "yes" },
      requestExtra: { temperature: 0.1 },
      defaultModel: "m1",
    });
    expect(loaded.models).toEqual(provider.models);
    const raw = new DatabaseSync(target);
    const extra = JSON.parse(
      String((raw.prepare("SELECT extra_json FROM providers WHERE id = 'custom-1'").get() as { extra_json: string }).extra_json),
    );
    expect(extra.apiFormat).toBe("anthropic");
    expect(extra.models).toHaveLength(1);
    raw.close();
    db.close();
  });

  it("records delete tombstones and fork operations in the session journal", () => {
    const db = OrbitDb.openInMemory();
    const workspace = db.addWorkspace("W", "/tmp/op-w");
    const source = db.createSession(workspace.id, "S", "codex", null, null, null);
    const fork = db.forkSessionHistory(source, "native", 0, {
      sessionId: "fixed-fork-id",
      engine: "orbit",
    });
    expect(fork.id).toBe("fixed-fork-id");
    expect(fork.engine).toBe("orbit");
    expect(fork.nativeSessionId).toBe("native");
    db.insertSessionOperation("fork:fixed-fork-id", "fork", "fixed-fork-id", {
      sourceSessionId: source.id,
    });
    expect(db.listSessionOperations("pending")).toHaveLength(1);
    db.completeSessionOperation("fork:fixed-fork-id");
    expect(db.listSessionOperations("pending")).toHaveLength(0);
    db.deleteSession(source.id);
    expect(db.getSession(source.id)).toBeNull();
    const pending = db.listSessionOperations("pending");
    expect(pending).toMatchObject([
      { opId: `delete:${source.id}`, kind: "delete", sessionId: source.id },
    ]);
    db.deleteSessionOperation(`delete:${source.id}`);
    expect(db.listSessionOperations("pending")).toHaveLength(0);
    db.close();
  });
});
