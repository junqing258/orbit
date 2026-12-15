import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import {
  computeConfigVersion,
  computeConfigVersionWithModels,
  extractClaudeFields,
  extractCodexFields,
  loadCcswitchFromDir,
} from "./ccswitch";

const roots: string[] = [];

function tempDir(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(directory);
  return directory;
}

afterEach(() => {
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("CC Switch provider discovery", () => {
  it("extracts Codex TOML and auth fields", () => {
    const fields = extractCodexFields({
      auth: { OPENAI_API_KEY: "sk-test-123" },
      config:
        'model = "gpt-5.3-codex"\nmodel_provider = "custom"\n[model_providers.custom]\nbase_url = "https://proxy.example.com/v1"\n',
    });
    expect(fields.baseUrl).toBe("https://proxy.example.com/v1");
    expect(fields.defaultModel).toBe("gpt-5.3-codex");
    expect(fields.apiKey).toBe("sk-test-123");
    expect(fields.models.map((model) => model.id)).toEqual(["gpt-5.3-codex"]);
  });

  it("extracts model catalogs with display names and reasoning levels", () => {
    const fields = extractCodexFields({
      auth: { OPENAI_API_KEY: "sk-volc" },
      config:
        'model = "glm-5-3-flash"\nmodel_provider = "custom"\n[model_providers.custom]\nbase_url = "https://ark.example.com/v3"\n',
      modelCatalog: {
        models: [
          {
            model: "glm-5-3-flash",
            displayName: "GLM 5.3 Flash",
            reasoningLevels: ["low", "medium", "high"],
          },
          {
            model: "deepseek-v4-1",
            displayName: "DeepSeek V4.1",
            reasoningLevels: ["low", "medium", "high", "max"],
          },
        ],
      },
    });
    expect(fields.baseUrl).toBe("https://ark.example.com/v3");
    expect(fields.defaultModel).toBe("glm-5-3-flash");
    expect(fields.models).toHaveLength(2);
    expect(fields.models[0].displayName).toBe("GLM 5.3 Flash");
    expect(fields.models[0].reasoningLevels).toEqual(["low", "medium", "high"]);
    expect(fields.models[1].reasoningLevels).toEqual([
      "low",
      "medium",
      "high",
      "max",
    ]);
  });

  it("invalidates the config version when model windows change", () => {
    const fields = extractCodexFields({
      auth: { OPENAI_API_KEY: "sk-ds" },
      config:
        'model = "deepseek-flash"\nmodel_provider = "custom"\n[model_providers.custom]\nbase_url = "https://api.deepseek.com"\n',
      modelCatalog: {
        models: [
          {
            model: "deepseek-flash",
            displayName: "DeepSeek V4 Flash",
            contextWindow: 1048576,
          },
          {
            model: "deepseek-v4-pro",
            displayName: "DeepSeek V4 Pro",
            contextWindow: 1048576,
            autoCompactTokenLimit: 900000,
          },
        ],
      },
    });
    expect(fields.models[0].contextWindow).toBe(1_048_576);
    expect(fields.models[0].autoCompactTokenLimit).toBeNull();
    expect(fields.models[1].autoCompactTokenLimit).toBe(900_000);
    const withModels = computeConfigVersionWithModels(
      fields.baseUrl,
      fields.defaultModel,
      fields.apiKey,
      fields.models,
    );
    const withoutModels = computeConfigVersion(
      fields.baseUrl,
      fields.defaultModel,
      fields.apiKey,
    );
    expect(withModels).not.toBe(withoutModels);
  });

  it("reads SQLite providers including icons and legacy schemas", () => {
    const directory = tempDir("orbit-ccswitch-sqlite-");
    const dbPath = path.join(directory, "cc-switch.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE providers (
        id TEXT PRIMARY KEY,
        app_type TEXT NOT NULL,
        name TEXT NOT NULL,
        settings_config TEXT NOT NULL,
        icon TEXT,
        icon_color TEXT,
        is_current INTEGER NOT NULL DEFAULT 0,
        sort_index INTEGER DEFAULT 0
      );
      INSERT INTO providers (id, app_type, name, settings_config, icon, icon_color, is_current, sort_index)
      VALUES
        ('p1', 'codex', 'DeepSeek', '{"baseUrl":"https://api.deepseek.com","model":"deepseek-chat"}', 'deepseek', '#1E88E5', 1, 0),
        ('p2', 'codex', 'Blank Icon', '{"baseUrl":"https://example.com","model":"m1"}', '   ', '', 0, 1);
    `);
    db.close();
    const loaded = loadCcswitchFromDir(directory);
    expect(loaded.status.installed).toBe(true);
    expect(loaded.status.sourceFormat).toBe("sqlite");
    expect(loaded.records).toHaveLength(2);
    expect(loaded.records[0].provider.icon).toBe("deepseek");
    expect(loaded.records[0].provider.iconColor).toBe("#1E88E5");
    expect(loaded.records[0].isCurrent).toBe(true);
    expect(loaded.records[1].provider.icon).toBeNull();
    expect(loaded.records[1].provider.iconColor).toBeNull();
  });

  it("reads legacy JSON providers and current selection", () => {
    const directory = tempDir("orbit-ccswitch-json-");
    fs.writeFileSync(
      path.join(directory, "config.json"),
      JSON.stringify({
        codex: {
          current: "volc",
          providers: {
            volc: {
              name: "火山 Coding Plan",
              icon: "huoshan",
              iconColor: "#3370FF",
              settingsConfig: {
                baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
                model: "doubao-seed",
                apiFormat: "openai-chat",
              },
            },
          },
        },
        claude: {
          current: "claude-only",
          providers: {
            "claude-only": {
              name: "Claude Only",
              settingsConfig: {
                env: {
                  ANTHROPIC_BASE_URL: "https://api.anthropic.com",
                  ANTHROPIC_API_KEY: "sk-ant",
                },
              },
            },
          },
        },
      }),
    );
    const loaded = loadCcswitchFromDir(directory);
    expect(loaded.status.installed).toBe(true);
    expect(loaded.status.sourceFormat).toBe("json");
    expect(loaded.records).toHaveLength(2);
    expect(loaded.records[0].provider.name).toBe("火山 Coding Plan");
    expect(loaded.records[0].provider.icon).toBe("huoshan");
    expect(loaded.records[0].provider.apiFormat).toBe("openai-chat");
    expect(loaded.records[0].isCurrent).toBe(true);
    expect(loaded.records[1].provider.name).toBe("Claude Only");
    expect(loaded.records[1].provider.agentType).toBe("claude_code");
    expect(loaded.records[1].provider.apiFormat).toBe("anthropic");
    expect(loaded.records[1].provider.authMode).toBe("x-api-key");
    expect(loaded.records[1].apiKey).toBe("sk-ant");
    expect(loaded.records[1].isCurrent).toBe(true);
  });

  it("reports a missing directory as not installed", () => {
    const loaded = loadCcswitchFromDir(path.join(os.tmpdir(), "orbit-missing-ccswitch"));
    expect(loaded.status.installed).toBe(false);
    expect(loaded.records).toHaveLength(0);
  });

});

describe("CC Switch Codex and Claude Code protocol mapping", () => {
  it("reads codex and Claude Code providers, ignoring other app types", () => {
    const directory = tempDir("orbit-ccswitch-codex-only-");
    const db = new DatabaseSync(path.join(directory, "cc-switch.db"));
    db.exec(`
      CREATE TABLE providers (
        id TEXT PRIMARY KEY,
        app_type TEXT NOT NULL,
        name TEXT NOT NULL,
        settings_config TEXT NOT NULL,
        is_current INTEGER NOT NULL DEFAULT 0,
        sort_index INTEGER DEFAULT 0
      );
    `);
    const insert = db.prepare(
      `INSERT INTO providers(id, app_type, name, settings_config, is_current, sort_index)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const rows: Array<[string, string, string, Record<string, unknown>, number]> = [
      [
        "resp",
        "codex",
        "DeepSeek Responses",
        {
          auth: { OPENAI_API_KEY: "sk-resp" },
          config:
            'model = "deepseek-flash"\nmodel_provider = "custom"\n[model_providers.custom]\nbase_url = "https://api.deepseek.com"\nwire_api = "responses"\n',
        },
        1,
      ],
      [
        "chat",
        "codex",
        "DeepSeek Chat",
        {
          auth: { OPENAI_API_KEY: "sk-chat" },
          config:
            'model = "deepseek-chat"\nmodel_provider = "custom"\n[model_providers.custom]\nbase_url = "https://compat.example/v1"\nwire_api = "chat"\n',
        },
        0,
      ],
      ["claude", "claude", "Claude", { env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com", ANTHROPIC_API_KEY: "sk-ant" } }, 1],
      ["pi", "pi", "Pi DeepSeek", { baseUrl: "https://api.deepseek.com/v1", apiKey: "sk-old", model: "deepseek-v4-flash" }, 0],
      ["opencode", "opencode", "OpenCode", { baseUrl: "https://api.deepseek.com/v1", apiKey: "sk-old" }, 0],
      ["desktop", "claude-desktop", "Claude Desktop", { env: { ANTHROPIC_AUTH_TOKEN: "sk-old" } }, 0],
    ];
    rows.forEach(([id, appType, name, settings, current], index) => {
      insert.run(id, appType, name, JSON.stringify(settings), current, index);
    });
    db.close();
    const loaded = loadCcswitchFromDir(directory);
    expect(loaded.status.providerCount).toBe(3);
    expect(loaded.records.map((record) => record.provider.id)).toEqual([
      "ccswitch:resp",
      "ccswitch:chat",
      "ccswitch:claude",
    ]);
    expect(loaded.records.map((record) => record.provider.agentType)).toEqual([
      "codex",
      "codex",
      "claude_code",
    ]);
    expect(loaded.records.map((record) => record.provider.apiFormat)).toEqual([
      "openai-responses",
      "openai-chat",
      "anthropic",
    ]);
    expect(loaded.records.map((record) => record.provider.authMode)).toEqual([
      "bearer",
      "bearer",
      "x-api-key",
    ]);
    expect(loaded.records.map((record) => record.apiKey)).toEqual([
      "sk-resp",
      "sk-chat",
      "sk-ant",
    ]);
    expect(loaded.records.map((record) => record.isCurrent)).toEqual([
      true,
      false,
      true,
    ]);
  });

  it("reads Claude Code model configuration from CC Switch env fields", () => {
    const directory = tempDir("orbit-ccswitch-claude-models-");
    const db = new DatabaseSync(path.join(directory, "cc-switch.db"));
    db.exec(`
      CREATE TABLE providers (
        id TEXT PRIMARY KEY,
        app_type TEXT NOT NULL,
        name TEXT NOT NULL,
        settings_config TEXT NOT NULL,
        is_current INTEGER NOT NULL DEFAULT 0,
        sort_index INTEGER DEFAULT 0
      );
    `);
    const insert = db.prepare(
      `INSERT INTO providers(id, app_type, name, settings_config, is_current, sort_index)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const deepseek = {
      env: {
        ANTHROPIC_AUTH_TOKEN: "sk-claude-token",
        ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
        ANTHROPIC_MODEL: "deepseek-flash[1M]",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "deepseek-pro[1M]",
        ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: "deepseek-pro",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "deepseek-flash[1M]",
        ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: "deepseek-flash",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "deepseek-flash[1M]",
        ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: "deepseek-flash",
        ANTHROPIC_DEFAULT_FABLE_MODEL: "deepseek-pro[1M]",
        ANTHROPIC_DEFAULT_FABLE_MODEL_NAME: "deepseek-pro",
        CLAUDE_CODE_SUBAGENT_MODEL: "deepseek-flash[1M]",
      },
    };
    insert.run("claude-ds", "claude", "DeepSeek", JSON.stringify(deepseek), 1, 0);
    insert.run(
      "pi-decoy",
      "pi",
      "Pi Decoy",
      JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "sk-decoy" } }),
      0,
      1,
    );
    db.close();
    const loaded = loadCcswitchFromDir(directory);
    expect(loaded.records).toHaveLength(1);
    const record = loaded.records[0];
    expect(record.provider).toMatchObject({
      id: "ccswitch:claude-ds",
      name: "DeepSeek",
      agentType: "claude_code",
      baseUrl: "https://api.deepseek.com/anthropic",
      apiFormat: "anthropic",
      authMode: "bearer",
      defaultModel: "deepseek-flash",
      hasCredential: true,
    });
    expect(record.isCurrent).toBe(true);
    expect(record.apiKey).toBe("sk-claude-token");
    expect(record.provider.models.map((model) => model.id)).toEqual([
      "deepseek-flash",
      "deepseek-pro",
    ]);
    expect(record.provider.models.map((model) => model.displayName)).toEqual([
      "deepseek-flash",
      "deepseek-pro",
    ]);
    expect(record.provider.models.map((model) => model.contextWindow)).toEqual([
      1_048_576,
      1_048_576,
    ]);
  });

  it("adapts Claude Code auth mode and model list from env", () => {
    expect(
      extractClaudeFields({
        env: {
          ANTHROPIC_BASE_URL: "https://x.example",
          ANTHROPIC_API_KEY: "k",
        },
      }),
    ).toMatchObject({
      apiKey: "k",
      authMode: "x-api-key",
      apiFormat: "anthropic",
    });
    const token = extractClaudeFields({
      env: {
        ANTHROPIC_BASE_URL: "https://gateway.example.com/api",
        ANTHROPIC_AUTH_TOKEN: "token-123",
        ANTHROPIC_MODEL: "k3.1-pro[1m]",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "k3[1M]",
        ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: "k3",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "k3.1-pro[1M]",
        ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: "k3.1-pro",
        CLAUDE_CODE_SUBAGENT_MODEL: "kimi-for-coding[1M]",
      },
    });
    expect(token).toMatchObject({
      baseUrl: "https://gateway.example.com/api",
      apiKey: "token-123",
      authMode: "bearer",
      apiFormat: "anthropic",
      defaultModel: "k3.1-pro",
    });
    expect(token.models.map((model) => model.id)).toEqual([
      "k3.1-pro",
      "k3",
      "kimi-for-coding",
    ]);
    expect(token.models.map((model) => model.displayName)).toEqual([
      "k3.1-pro",
      "k3",
      null,
    ]);
    expect(
      extractClaudeFields({
        env: { ANTHROPIC_AUTH_TOKEN: "t" },
        authMode: "x-api-key",
      }),
    ).toMatchObject({ apiKey: "t", authMode: "x-api-key" });
  });

  it("fills official OpenAI Codex models from the Codex CLI model cache", () => {
    const directory = tempDir("orbit-ccswitch-official-");
    const codexHome = tempDir("orbit-codex-home-");
    fs.writeFileSync(
      path.join(codexHome, "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-6.2-sol",
            display_name: "GPT-6.2-Sol",
            visibility: "list",
            supported_in_api: true,
            priority: 2,
            context_window: 500000,
            supported_reasoning_levels: [{ effort: "high" }, { effort: "low" }],
          },
          {
            slug: "gpt-6.3-astra",
            display_name: "GPT-6.3-Astra",
            visibility: "list",
            supported_in_api: true,
            priority: 1,
            context_window: 272000,
            supported_reasoning_levels: ["low", "medium"],
          },
          {
            slug: "gpt-hidden",
            display_name: "Hidden Model",
            visibility: "hide",
            supported_in_api: true,
            priority: 0,
            context_window: 272000,
            supported_reasoning_levels: ["low"],
          },
        ],
      }),
    );
    const db = new DatabaseSync(path.join(directory, "cc-switch.db"));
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
      "codex-official-acct-123",
      "OpenAI Official (test@example.com)",
      JSON.stringify({ auth: {}, config: "" }),
      JSON.stringify({
        category: "official",
        authBinding: { authProvider: "codex_oauth" },
      }),
      1,
      0,
    );
    insert.run(
      "managed-openai",
      "Managed OpenAI",
      JSON.stringify({ auth: {}, config: "" }),
      JSON.stringify({ authBinding: { authProvider: "codex_oauth" } }),
      0,
      1,
    );
    insert.run(
      "custom-empty",
      "Custom Empty",
      JSON.stringify({ auth: { OPENAI_API_KEY: "sk-test" }, config: "" }),
      null,
      0,
      2,
    );
    db.close();

    const loaded = loadCcswitchFromDir(directory, { codexHomeDir: codexHome });
    const official = loaded.records.find(
      (record) => record.provider.id === "ccswitch:codex-official-acct-123",
    )!;
    expect(official.provider.defaultModel).toBe("gpt-6.3-astra");
    expect(official.provider.models.map((model) => model.id)).toEqual([
      "gpt-6.3-astra",
      "gpt-6.2-sol",
    ]);
    expect(official.provider.models[0]).toMatchObject({
      displayName: "GPT-6.3-Astra",
      reasoningLevels: ["low", "medium"],
      contextWindow: 272000,
      source: "builtin",
    });
    expect(official.provider.models[1]).toMatchObject({
      displayName: "GPT-6.2-Sol",
      reasoningLevels: ["high", "low"],
      contextWindow: 500000,
    });
    const managed = loaded.records.find(
      (record) => record.provider.id === "ccswitch:managed-openai",
    )!;
    expect(managed.provider.defaultModel).toBe("gpt-6.3-astra");
    expect(managed.provider.models).toHaveLength(2);
    const custom = loaded.records.find(
      (record) => record.provider.id === "ccswitch:custom-empty",
    )!;
    expect(custom.provider.models).toEqual([]);
    expect(custom.provider.defaultModel).toBeNull();
  });

  it("adapts Codex wire_api even when baseUrl is supplied at the top level", () => {
    const chat = extractCodexFields({
      baseUrl: "https://compat.example/v1",
      auth: { OPENAI_API_KEY: "sk-test" },
      config:
        'model = "qwen-max"\nmodel_provider = "compat"\n[model_providers.compat]\nbase_url = "https://ignored.example/v1"\nwire_api = "chat"\n',
    });
    expect(chat.baseUrl).toBe("https://compat.example/v1");
    expect(chat.apiFormat).toBe("openai-chat");
    expect(chat.authMode).toBe("bearer");

    const responses = extractCodexFields({
      baseUrl: "https://api.deepseek.com",
      auth: { OPENAI_API_KEY: "sk-test" },
      config:
        'model = "deepseek-flash"\nmodel_provider = "custom"\n[model_providers.custom]\nwire_api = "responses"\n',
    });
    expect(responses.baseUrl).toBe("https://api.deepseek.com");
    expect(responses.apiFormat).toBe("openai-responses");

    const rootWireApi = extractCodexFields({
      auth: { OPENAI_API_KEY: "sk-test" },
      config:
        'model = "qwen-max"\nwire_api = "chat"\nmodel_provider = "compat"\n[model_providers.compat]\nbase_url = "https://compat.example/v1"\n',
    });
    expect(rootWireApi.apiFormat).toBe("openai-chat");
  });
});
