import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import {
  computeConfigVersion,
  computeConfigVersionWithModels,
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
    expect(loaded.records).toHaveLength(1);
    expect(loaded.records[0].provider.name).toBe("火山 Coding Plan");
    expect(loaded.records[0].provider.icon).toBe("huoshan");
    expect(loaded.records[0].provider.apiFormat).toBe("openai-chat");
    expect(loaded.records[0].isCurrent).toBe(true);
  });

  it("reports a missing directory as not installed", () => {
    const loaded = loadCcswitchFromDir(path.join(os.tmpdir(), "orbit-missing-ccswitch"));
    expect(loaded.status.installed).toBe(false);
    expect(loaded.records).toHaveLength(0);
  });

});

describe("CC Switch Codex protocol and app-type filtering", () => {
  it("reads only codex providers and maps wire_api to the response format", () => {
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
    expect(loaded.status.providerCount).toBe(2);
    expect(loaded.records.map((record) => record.provider.id)).toEqual([
      "ccswitch:resp",
      "ccswitch:chat",
    ]);
    expect(loaded.records.map((record) => record.provider.agentType)).toEqual([
      "codex",
      "codex",
    ]);
    expect(loaded.records.map((record) => record.provider.apiFormat)).toEqual([
      "openai-responses",
      "openai-chat",
    ]);
    expect(loaded.records.map((record) => record.provider.authMode)).toEqual([
      "bearer",
      "bearer",
    ]);
    expect(loaded.records.map((record) => record.apiKey)).toEqual([
      "sk-resp",
      "sk-chat",
    ]);
    expect(loaded.records.map((record) => record.isCurrent)).toEqual([true, false]);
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
