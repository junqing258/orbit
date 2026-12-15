import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { loadCcswitchFromDir } from "./ccswitch";
import {
  CHATGPT_CODEX_BASE_URL,
  clearCodexOAuthCacheForTest,
  ensureFreshCodexOAuth,
  extractChatgptAccountIdFromJwt,
  isChatGptCodexBaseUrl,
  isJwtValid,
  resolveCodexOfficialAuth,
} from "./codex-oauth";
import { catalogInternals } from "../kernel/catalog";
import { oneShotCompletion } from "../kernel/oneshot";
import { ResponsesProvider } from "../kernel/providers/responses";
import { failureText, ModelError } from "../kernel/retry";
import { AgentLoop } from "../kernel/loop";
import { ApprovalGate } from "../kernel/tools/approval-gate";
import { ToolRegistry } from "../kernel/tools/registry";
import type { KernelConfig } from "../kernel/types";
import { AppState, NoopEventSink } from "../state";
import { OrbitDb } from "../storage/db";
import { now } from "../util";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

afterEach(() => {
  clearCodexOAuthCacheForTest();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("codex-oauth resolution and refresh", () => {
  it("resolves live ~/.codex/auth.json ChatGPT OAuth for official CC Switch providers", () => {
    const ccDir = makeTempDir("orbit-ccswitch-oauth-");
    const codexHome = makeTempDir("orbit-codex-oauth-");
    const validJwt = makeJwt({
      exp: Math.floor(Date.now() / 1000) + 3600,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-live-1" },
    });

    fs.writeFileSync(
      path.join(codexHome, "auth.json"),
      JSON.stringify({
        OPENAI_API_KEY: null,
        auth_mode: "chatgpt",
        tokens: {
          access_token: validJwt,
          refresh_token: "rt-live-1",
          account_id: "acct-live-1",
        },
      }),
    );
    fs.writeFileSync(
      path.join(ccDir, "codex_oauth_auth.json"),
      JSON.stringify({
        version: 2,
        accounts: {
          "managed-1": {
            account_id: "managed-1",
            chatgpt_account_id: "acct-live-1",
            refresh_token: "rt-managed-1",
          },
          "managed-2": {
            account_id: "managed-2",
            chatgpt_account_id: "acct-other-2",
            refresh_token: "rt-managed-2",
          },
        },
        default_account_id: "managed-1",
      }),
    );

    const db = new DatabaseSync(path.join(ccDir, "cc-switch.db"));
    db.exec(`
      CREATE TABLE providers (
        id TEXT PRIMARY KEY,
        app_type TEXT NOT NULL,
        name TEXT NOT NULL,
        settings_config TEXT NOT NULL,
        meta TEXT,
        is_current INTEGER NOT NULL DEFAULT 0,
        sort_index INTEGER DEFAULT 0
      );
    `);
    const insert = db.prepare(
      `INSERT INTO providers(id, app_type, name, settings_config, meta, is_current, sort_index)
       VALUES (?, 'codex', ?, ?, ?, ?, ?)`,
    );
    insert.run(
      "codex-official-acct-1",
      "OpenAI Official (live)",
      JSON.stringify({ auth: {}, config: "" }),
      JSON.stringify({
        authBinding: {
          source: "managed_account",
          authProvider: "codex_oauth",
          accountId: "managed-1",
        },
      }),
      1,
      0,
    );
    insert.run(
      "codex-official-acct-2",
      "OpenAI Official (secondary)",
      JSON.stringify({ auth: {}, config: "" }),
      JSON.stringify({
        authBinding: {
          source: "managed_account",
          authProvider: "codex_oauth",
          accountId: "managed-2",
        },
      }),
      0,
      1,
    );
    db.close();

    const loaded = loadCcswitchFromDir(ccDir, { codexHomeDir: codexHome });
    const live = loaded.records.find((r) => r.provider.id === "ccswitch:codex-official-acct-1")!;
    expect(live.provider.baseUrl).toBe(CHATGPT_CODEX_BASE_URL);
    expect(live.provider.hasCredential).toBe(true);
    expect(live.provider.headers).toEqual({ "ChatGPT-Account-Id": "acct-live-1" });
    expect(live.apiKey).toBe(validJwt);
    expect(live.oauth?.refreshToken).toBe("rt-live-1");

    // Non-live managed account must NOT borrow the live account's access_token,
    // while still being marked refreshable via its own refresh_token.
    const secondary = loaded.records.find(
      (r) => r.provider.id === "ccswitch:codex-official-acct-2",
    )!;
    expect(secondary.provider.baseUrl).toBe(CHATGPT_CODEX_BASE_URL);
    expect(secondary.provider.hasCredential).toBe(true);
    expect(secondary.provider.headers).toEqual({ "ChatGPT-Account-Id": "acct-other-2" });
    expect(secondary.apiKey).toBeNull();
    expect(secondary.oauth?.refreshToken).toBe("rt-managed-2");
  });

  it("falls back to OPENAI_API_KEY in ~/.codex/auth.json for non-oauth official provider", () => {
    const codexHome = makeTempDir("orbit-codex-apikey-");
    fs.writeFileSync(
      path.join(codexHome, "auth.json"),
      JSON.stringify({
        OPENAI_API_KEY: "sk-live-official-key",
        auth_mode: "apikey",
      }),
    );

    const resolved = resolveCodexOfficialAuth({
      codexHomeDir: codexHome,
      authBinding: null,
    });
    expect(resolved).toEqual({
      kind: "api_key",
      apiKey: "sk-live-official-key",
    });
  });

  it("refreshes expired JWT via OAuth token endpoint, deduplicates concurrent calls, and persists to auth.json", async () => {
    const codexHome = makeTempDir("orbit-codex-refresh-");
    const authPath = path.join(codexHome, "auth.json");
    const expiredJwt = makeJwt({
      exp: Math.floor(Date.now() / 1000) - 120,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-refresh" },
    });
    const refreshedJwt = makeJwt({
      exp: Math.floor(Date.now() / 1000) + 7200,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-refresh" },
    });

    fs.writeFileSync(
      authPath,
      JSON.stringify({
        OPENAI_API_KEY: null,
        auth_mode: "chatgpt",
        tokens: {
          access_token: expiredJwt,
          refresh_token: "rt-old",
          account_id: "acct-refresh",
        },
      }),
    );

    let refreshHits = 0;
    const server = http.createServer((req, res) => {
      refreshHits += 1;
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        expect(body.grant_type).toBe("refresh_token");
        expect(body.refresh_token).toBe("rt-old");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: refreshedJwt,
            refresh_token: "rt-new",
            id_token: "id-new",
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address() as { port: number };
    const tokenUrl = `http://127.0.0.1:${address.port}/oauth/token`;

    try {
      const oauth = {
        accessToken: expiredJwt,
        refreshToken: "rt-old",
        accountId: "acct-refresh",
        codexAuthPath: authPath,
        ccswitchOAuthPath: null,
        managedAccountId: "managed-refresh",
      };
      const [first, second] = await Promise.all([
        ensureFreshCodexOAuth(oauth, { tokenUrl }),
        ensureFreshCodexOAuth(oauth, { tokenUrl }),
      ]);
      expect(refreshHits).toBe(1);
      expect(first?.apiKey).toBe(refreshedJwt);
      expect(second?.apiKey).toBe(refreshedJwt);
      expect(first?.headers).toEqual({ "ChatGPT-Account-Id": "acct-refresh" });

      const saved = JSON.parse(fs.readFileSync(authPath, "utf8"));
      expect(saved.tokens.access_token).toBe(refreshedJwt);
      expect(saved.tokens.refresh_token).toBe("rt-new");
      expect(saved.tokens.id_token).toBe("id-new");
    } finally {
      server.close();
    }
  });

  it("retries once with refreshed token when AgentLoop receives HTTP 401", async () => {
    const dir = makeTempDir("orbit-loop-401-");
    let seenAuthHeaders: string[] = [];
    let calls = 0;

    const server = http.createServer((req, res) => {
      calls += 1;
      seenAuthHeaders.push(String(req.headers.authorization ?? ""));
      req.resume();
      if (calls === 1) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "token expired" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `event: response.completed\ndata: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_1",
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "ok after refresh" }],
              },
            ],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        })}\n\n`,
      );
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address() as { port: number };

    try {
      const cfg: KernelConfig = {
        model: "gpt-6.3-astra",
        api_base: `http://127.0.0.1:${address.port}`,
        provider: "openai-responses",
        apiKey: "stale-token",
        authMode: "bearer",
        stream: true,
        workdir: dir,
        request_max_retries: 0,
        stream_max_retries: 0,
        resolveAuth: async (forceRefresh) => {
          if (forceRefresh) {
            return {
              apiKey: "fresh-token",
              headers: { "ChatGPT-Account-Id": "acct-1" },
            };
          }
          return {
            apiKey: "stale-token",
            headers: { "ChatGPT-Account-Id": "acct-1" },
          };
        },
      };
      const loop = new AgentLoop({
        sessionDir: path.join(dir, "session"),
        traceDir: path.join(dir, "trace"),
        sessionId: "sess-1",
        emit() {},
      });
      const gate = new ApprovalGate(() => {});
      const result = await loop.runTurn(
        {
          runtimeId: "rt-1",
          taskId: "task-1",
          provider: new ResponsesProvider(),
          cfg,
          cwd: dir,
          dataDir: dir,
          writableRoots: [dir],
          deniedWriteRoots: [],
          approvalPolicy: "never",
          sandboxMode: "workspace-write",
          developerInstructions: null,
          systemPrompt: "You are helpful.",
          attachments: [],
          toolRegistry: new ToolRegistry({
            sessionId: "sess-1",
            runtimeId: "rt-1",
            taskId: "task-1",
            cwd: dir,
            sandboxMode: "workspace-write",
            approvalPolicy: "never",
            writableRoots: [dir],
            deniedWriteRoots: [],
            networkAccess: false,
            envOverrides: {},
            shellEnvironmentPolicy: null,
            outputDir: path.join(dir, "out"),
            turn: () => 0,
            signal: () => new AbortController().signal,
            approvalGate: gate,
            toolOutputMaxChars: 40000,
            processRecordDir: path.join(dir, "children"),
          }),
          approvalGate: gate,
          emit() {},
        },
        "hi",
      );
      expect(result.status).toBe("completed");
      expect(result.summary).toBe("ok after refresh");
      expect(seenAuthHeaders).toEqual(["Bearer stale-token", "Bearer fresh-token"]);

      // Also verify oneShotCompletion retries 401 once via resolveAuth.
      calls = 0;
      seenAuthHeaders = [];
      const oneShot = await oneShotCompletion({
        cfg: { ...cfg, apiKey: "stale-token" },
        prompt: "Reply OK",
        items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      });
      expect(oneShot).toBe("ok after refresh");
      expect(seenAuthHeaders).toEqual(["Bearer stale-token", "Bearer fresh-token"]);
    } finally {
      server.close();
    }
  });

  it("enforces ChatGPT Codex request invariants and parses Codex catalog items", () => {
    expect(isChatGptCodexBaseUrl(CHATGPT_CODEX_BASE_URL)).toBe(true);
    expect(isChatGptCodexBaseUrl("https://api.openai.com/v1")).toBe(false);

    const validJwt = makeJwt({
      exp: Math.floor(Date.now() / 1000) + 600,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-jwt" },
    });
    expect(extractChatgptAccountIdFromJwt(validJwt)).toBe("acct-jwt");
    expect(isJwtValid(validJwt)).toBe(true);

    const provider = new ResponsesProvider();
    const body = provider.body({
      cfg: {
        model: "gpt-6.3-astra",
        api_base: CHATGPT_CODEX_BASE_URL,
        provider: "openai-responses",
        stream: false,
      },
      items: [],
      prompt: "",
      tools: [],
      meta: { session_id: "s1" },
      request_ends: [],
      _check_cancel() {},
      _on_stream() {},
      sending() {},
    });
    expect(body.stream).toBe(true);
    expect(typeof body.instructions).toBe("string");
    expect(String(body.instructions).length).toBeGreaterThan(0);

    expect(
      catalogInternals.parseModelItem({
        slug: "gpt-6.3-astra",
        display_name: "GPT-6.3-Astra",
        visibility: "list",
        supported_in_api: true,
        context_window: 272000,
        supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
      }),
    ).toMatchObject({
      id: "gpt-6.3-astra",
      displayName: "GPT-6.3-Astra",
      reasoningLevels: ["low", "high"],
      contextWindow: 272000,
    });
    expect(
      catalogInternals.parseModelItem({
        slug: "hidden-model",
        visibility: "hide",
        supported_in_api: true,
      }),
    ).toBeNull();

    const msg = failureText(new ModelError(401, '{"detail":"expired"}'), {
      api_base: CHATGPT_CODEX_BASE_URL,
    });
    expect(msg).toContain("ChatGPT OAuth");
  });

  it("rejects unauthenticated ChatGPT Codex provider in resolveRuntimeProvider with clear guidance", () => {
    const db = OrbitDb.openInMemory();
    const state = AppState.initializeWithDb(new NoopEventSink(), db);
    state.ccswitchRecords = [
      {
        provider: {
          id: "ccswitch:codex-official-empty",
          name: "OpenAI Official",
          source: "ccswitch",
          agentType: "codex",
          baseUrl: CHATGPT_CODEX_BASE_URL,
          credentialRef: "ccswitch:readonly:codex-official-empty",
          hasCredential: false,
          defaultModel: "gpt-6.3-astra",
          models: [],
          icon: "openai",
          iconColor: null,
          configVersion: "v1",
          enabled: true,
          updatedAt: now(),
          apiFormat: "openai-responses",
          authMode: "bearer",
        },
        apiKey: null,
        isCurrent: true,
        oauth: {
          accessToken: null,
          refreshToken: null,
          accountId: null,
          codexAuthPath: null,
          ccswitchOAuthPath: null,
          managedAccountId: null,
        },
      },
    ];
    expect(() => state.resolveRuntimeProvider("ccswitch:codex-official-empty")).toThrow(
      /OpenAI ChatGPT 登录凭据/u,
    );
  });
});
