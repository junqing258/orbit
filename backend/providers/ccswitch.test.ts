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
  loadDefaultEnvCodexModels,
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
    expect(loaded.records[0].isCurrent).toBe(true);
  });

  it("reports a missing directory as not installed", () => {
    const loaded = loadCcswitchFromDir(path.join(os.tmpdir(), "orbit-missing-ccswitch"));
    expect(loaded.status.installed).toBe(false);
    expect(loaded.records).toHaveLength(0);
  });

  it("loads default environment presets", () => {
    const models = loadDefaultEnvCodexModels().map((model) => model.id);
    for (const preset of ["gpt-5.3-codex", "gpt-5.4", "o3"]) {
      expect(models).toContain(preset);
    }
  });
});

describe("CC Switch protocol extensions", () => {
  it("reads Claude providers with explicit auth mode and Anthropic format", () => {
    const directory = tempDir("orbit-ccswitch-claude-");
    fs.writeFileSync(
      path.join(directory, "config.json"),
      JSON.stringify({
        claude: {
          current: "c1",
          providers: {
            c1: {
              name: "Claude Gateway",
              settingsConfig: {
                env: {
                  ANTHROPIC_BASE_URL: "https://gateway.example.com/api",
                  ANTHROPIC_AUTH_TOKEN: "token-123",
                },
                model: "claude-sonnet-5-5",
              },
            },
            c2: {
              name: "Claude Key",
              settingsConfig: {
                env: {
                  ANTHROPIC_BASE_URL: "https://api.anthropic.com",
                  ANTHROPIC_API_KEY: "sk-ant",
                  ANTHROPIC_MODEL: "claude-opus-5-5",
                },
                authMode: "x-api-key",
              },
            },
          },
        },
      }),
    );
    const loaded = loadCcswitchFromDir(directory);
    expect(loaded.records).toHaveLength(2);
    const gateway = loaded.records.find((record) => record.provider.name === "Claude Gateway")!;
    expect(gateway.provider).toMatchObject({
      apiFormat: "anthropic",
      authMode: "bearer",
      agentType: "claude_code",
      baseUrl: "https://gateway.example.com/api",
      defaultModel: "claude-sonnet-5-5",
    });
    expect(gateway.apiKey).toBe("token-123");
    expect(gateway.isCurrent).toBe(true);
    const keyed = loaded.records.find((record) => record.provider.name === "Claude Key")!;
    expect(keyed.provider.authMode).toBe("x-api-key");
    expect(keyed.apiKey).toBe("sk-ant");
  });

  it("detects wire_api chat from Codex TOML and openai-compatible app types", () => {
    const fields = extractCodexFields({
      auth: { OPENAI_API_KEY: "sk-test" },
      config:
        'model = "qwen-max"\nmodel_provider = "compat"\n[model_providers.compat]\nbase_url = "https://compat.example/v1"\nwire_api = "chat"\n',
    });
    expect(fields.apiFormat).toBe("openai-chat");
    expect(fields.authMode).toBe("bearer");
    const directory = tempDir("orbit-ccswitch-sqlite-claude-");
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
      INSERT INTO providers(id, app_type, name, settings_config, is_current) VALUES ('cl', 'claude', 'Claude', '{"env":{"ANTHROPIC_BASE_URL":"https://api.anthropic.com","ANTHROPIC_API_KEY":"sk"}}', 1);
      INSERT INTO providers(id, app_type, name, settings_config, is_current) VALUES ('oa', 'openai', 'Compat', '{"baseUrl":"https://compat.example/v1","model":"m"}', 0);
    `);
    db.close();
    const loaded = loadCcswitchFromDir(directory);
    expect(loaded.records.map((record) => record.provider.apiFormat)).toEqual([
      "anthropic",
      "openai-chat",
    ]);
  });
});

describe("Claude field extraction", () => {
  it("uses x-api-key for ANTHROPIC_API_KEY and bearer for AUTH_TOKEN unless overridden", () => {
    expect(
      extractClaudeFields({
        env: { ANTHROPIC_BASE_URL: "https://x.example", ANTHROPIC_API_KEY: "k" },
      }),
    ).toMatchObject({ apiKey: "k", authMode: "x-api-key", apiFormat: "anthropic" });
    expect(
      extractClaudeFields({
        env: { ANTHROPIC_AUTH_TOKEN: "t" },
        authMode: "x-api-key",
      }),
    ).toMatchObject({ apiKey: "t", authMode: "x-api-key" });
  });
});
