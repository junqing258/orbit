import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { dispatch, commandInternals } from "./commands";
import { AppState, NoopEventSink } from "./state";
import { OrbitDb } from "./storage/db";
import { CredentialStore } from "./storage/credentials";
import { BotGateway } from "./bot/gateway";
import type { Provider } from "./types";

const roots: string[] = [];

function tempDir(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(directory);
  return directory;
}

function stateForTest(db = OrbitDb.openInMemory()): AppState {
  const state = AppState.initializeWithDb(
    new NoopEventSink(),
    db,
    tempDir("orbit-home-"),
  );
  state.botGateway = new BotGateway();
  state.ccswitchStatus = {
    installed: false,
    configDir: null,
    sourceFormat: null,
    providerCount: 0,
    lastError: null,
  };
  state.ccswitchRecords = [];
  return state;
}

afterEach(() => {
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

async function call(
  state: AppState,
  cmd: string,
  args: Record<string, unknown> = {},
) {
  const result = await dispatch(state, cmd, args);
  if (!result) throw new Error(`unknown command ${cmd}`);
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

describe("RPC dispatch", () => {
  it("creates and lists Bot sessions without registering a project", async () => {
    const state = stateForTest();
    const bot = await call(state, "session_create", { workspaceId: "__bot__" }) as { id: string; workspaceId: string | null };
    expect(bot.workspaceId).toBeNull();
    expect(await call(state, "session_list", { workspaceId: "__bot__" })).toMatchObject([{ id: bot.id }]);
    expect(state.db.listWorkspaces()).toHaveLength(0);
    state.db.close();
  });
  it("creates and reuses a general chat workspace when no project is selected", async () => {
    const state = stateForTest();
    const first = await call(state, "session_create", {}) as { id: string; workspaceId: string };
    const second = await call(state, "session_create", { workspaceId: null }) as { id: string; workspaceId: string };
    expect(second.id).not.toBe(first.id);
    expect(second.workspaceId).toBe(first.workspaceId);
    const workspace = state.db.getWorkspace(first.workspaceId)!;
    expect(workspace.name).toBe("通用聊天");
    expect(workspace.rootPath).toBe(path.join(state.homeDir, ".orbit", "general-chat"));
    expect(fs.statSync(workspace.rootPath).isDirectory()).toBe(true);
    expect(state.db.listSessions(first.workspaceId, false)).toHaveLength(2);
  });

  it("accepts camelCase arguments and reports unknown names", async () => {
    const state = stateForTest();
    const added = (await call(state, "workspace_add", {
      rootPath: "/tmp/orbit-rpc",
      name: "示例",
    })) as { id: string; name: string; rootPath: string };
    expect(added.name).toBe("示例");
    const listed = (await call(state, "workspace_list")) as unknown[];
    expect(listed).toHaveLength(1);
    await expect(
      call(state, "workspace_rename", { id: added.id }),
    ).rejects.toThrow("参数无效");
    expect(await call(state, "workspace_rename", { id: added.id, name: "新名字" })).toBeNull();
    const renamed = state.db.getWorkspace(added.id)!;
    expect(renamed.name).toBe("新名字");
    expect(await dispatch(state, "not_a_command", {})).toBeNull();
  });

  it("uses the selected provider's default model for new sessions", async () => {
    const state = stateForTest();
    const provider: Provider = {
      id: "deepseek",
      name: "DeepSeek",
      source: "custom",
      agentType: "codex",
      baseUrl: "https://example.com/v1",
      credentialRef: null,
      hasCredential: false,
      defaultModel: "deepseek-flash",
      models: [],
      icon: null,
      iconColor: null,
      configVersion: "1",
      enabled: true,
      updatedAt: 0,
    };
    state.db.upsertCustomProvider(provider);
    const workspace = (await call(state, "workspace_add", {
      rootPath: "/tmp/orbit-models",
    })) as { id: string };
    state.db.saveSettings({ ...state.db.loadSettings(), defaultModel: "gpt-5.3-codex" });
    const session = (await call(state, "session_create", {
      workspaceId: workspace.id,
      providerId: "deepseek",
    })) as { model: string; providerId: string };
    expect(session.model).toBe("deepseek-flash");
    expect(session.providerId).toBe("deepseek");
    const explicit = (await call(state, "session_create", {
      workspaceId: workspace.id,
      providerId: "deepseek",
      model: "explicit-model",
    })) as { model: string };
    expect(explicit.model).toBe("explicit-model");
    await expect(
      call(state, "session_create", {
        workspaceId: workspace.id,
        providerId: "missing",
      }),
    ).rejects.toThrow("未找到所选供应商");
  });

  it("validates provider routing before starting a turn", async () => {
    const state = stateForTest();
    state.db.upsertCustomProvider({
      id: "selected",
      name: "Selected",
      source: "custom",
      agentType: "codex",
      baseUrl: "https://selected.example/v1",
      credentialRef: null,
      hasCredential: true,
      defaultModel: "deepseek-flash",
      models: [],
      icon: null,
      iconColor: null,
      configVersion: "v1",
      enabled: true,
      updatedAt: 0,
    });
    expect(() => state.resolveRuntimeProvider("deleted-provider")).toThrow(
      "未找到所选供应商",
    );
    const broken = { ...state.db.listCustomProviders()[0], baseUrl: "" };
    state.db.upsertCustomProvider(broken);
    expect(() => state.resolveRuntimeProvider("selected")).toThrow(
      "Base URL 无效",
    );
  });

  it("follows CC Switch's current selection for the default provider", () => {
    const state = stateForTest();
    state.db.saveSettings({
      ...state.db.loadSettings(),
      defaultProviderId: "orbit-saved",
    });
    expect(state.effectiveDefaultProviderId()).toBe("orbit-saved");
    state.ccswitchRecords = [
      {
        provider: {
          id: "selected",
          name: "Selected",
          source: "ccswitch",
          agentType: "codex",
          baseUrl: "https://selected.example/v1",
          credentialRef: null,
          hasCredential: true,
          defaultModel: "deepseek-flash",
          models: [],
          icon: null,
          iconColor: null,
          configVersion: "snapshot-v1",
          enabled: true,
          updatedAt: 0,
        },
        apiKey: "local-test-key",
        isCurrent: true,
      },
    ];
    expect(state.effectiveDefaultProviderId()).toBe("selected");
    expect(state.resolveRuntimeProvider("selected")).toMatchObject({
      baseUrl: "https://selected.example/v1",
      apiKey: "local-test-key",
      configVersion: "snapshot-v1",
      defaultModel: "deepseek-flash",
    });
    expect(() => state.resolveRuntimeProvider("default")).toThrow(
      "未找到所选供应商",
    );
  });

  it("reads and writes settings and re-applies changed static config", async () => {
    const state = stateForTest();
    const settings = (await call(state, "settings_get")) as import("./types").AppSettings;
    expect(settings.defaultModel).toBe("gpt-5.3-codex");
    const updated = (await call(state, "settings_update", {
      settings: {
        ...settings,
        theme: "dark",
        staticServer: { ...settings.staticServer, enabled: false },
      },
    })) as import("./types").AppSettings;
    expect(updated.theme).toBe("dark");
    expect(state.db.loadSettings().staticServer.enabled).toBe(false);
  });

  it("returns default system prompts and persists custom prompt settings and presets", async () => {
    const state = stateForTest();
    const defaults = (await call(state, "prompt_defaults_get")) as import("./types").SystemPromptDefaults;
    expect(defaults.systemPrompt).toContain("You are a coding agent working inside Orbit.");
    expect(defaults.progressPrompt).toContain("## Progress updates");
    expect(defaults.botPolicies.botCoordinator).toContain("Bot 主会话");
    expect(defaults.sessionToolHeader).toContain("{{sessionId}}");
    expect(defaults.sessionToolFooter).toContain("工具失败时报告真实原因");

    const settings = (await call(state, "settings_get")) as import("./types").AppSettings;
    const updated = (await call(state, "settings_update", {
      settings: {
        ...settings,
        kernel: {
          ...(settings.kernel ?? {}),
          systemPrompt: "  Custom base prompt  ",
          customInstructions: "Always reply in Chinese.",
          progressUpdates: false,
          progressPrompt: "   ",
          prompts: {
            activePresetId: "preset-cn",
            presets: [
              {
                id: "preset-cn",
                name: "  中文研发助手  ",
                description: " 偏重中文简明输出 ",
                systemPrompt: "Preset CN base",
                customInstructions: "仅输出关键结论",
                progressUpdates: true,
                progressPrompt: "用一句话同步进度",
                botPolicies: {
                  standard: "  直接处理并输出结论  ",
                  botCoordinator: "  ",
                },
              },
            ],
            botPolicies: {
              reportOnly: "只做简短汇总",
            },
          },
        },
      },
    })) as import("./types").AppSettings;
    expect(updated.kernel?.systemPrompt).toBe("Custom base prompt");
    expect(updated.kernel?.customInstructions).toBe("Always reply in Chinese.");
    expect(updated.kernel?.progressUpdates).toBe(false);
    expect(updated.kernel?.progressPrompt).toBeNull();
    expect(updated.kernel?.prompts?.activePresetId).toBe("preset-cn");
    expect(updated.kernel?.prompts?.presets).toHaveLength(1);
    expect(updated.kernel?.prompts?.presets[0]?.name).toBe("中文研发助手");
    expect(updated.kernel?.prompts?.presets[0]?.botPolicies?.standard).toBe(
      "直接处理并输出结论",
    );
    expect(updated.kernel?.prompts?.presets[0]?.botPolicies?.botCoordinator).toBeNull();
    expect(updated.kernel?.prompts?.botPolicies?.reportOnly).toBe("只做简短汇总");

    const reloaded = (await call(state, "settings_get")) as import("./types").AppSettings;
    expect(reloaded.kernel?.systemPrompt).toBe("Custom base prompt");
    expect(reloaded.kernel?.prompts?.activePresetId).toBe("preset-cn");
    expect(reloaded.kernel?.prompts?.presets[0]?.systemPrompt).toBe("Preset CN base");
  });

  it("normalizes web search settings and manages its credential", async () => {
    const state = stateForTest();
    const ref = CredentialStore.makeWebSearchRef("tavily");
    try {
      const settings = (await call(state, "settings_get")) as import("./types").AppSettings;
      const updated = (await call(state, "settings_update", {
        settings: {
          ...settings,
          kernel: {
            ...(settings.kernel ?? {}),
            webSearch: {
              enabled: true,
              provider: "tavily",
              maxResults: 99,
              timeoutMs: 10,
              endpoint: "https://search.example/search",
            },
          },
        },
      })) as import("./types").AppSettings;
      expect(updated.kernel?.webSearch).toEqual({
        enabled: true,
        provider: "tavily",
        maxResults: 10,
        timeoutMs: 1000,
        endpoint: "https://search.example/search",
      });
      expect(await call(state, "web_search_status")).toEqual({
        provider: "tavily",
        hasKey: false,
        enabled: true,
        source: null,
      });
      const saved = (await call(state, "web_search_set_key", {
        apiKey: "  tvly-dispatch  ",
      })) as {
        hasKey: boolean;
        provider: string;
        enabled: boolean;
        source: string | null;
      };
      expect(saved).toEqual({
        provider: "tavily",
        hasKey: true,
        enabled: true,
        source: "stored",
      });
      expect(state.credentials.getSecret(ref)).toBe("tvly-dispatch");
      const cleared = (await call(state, "web_search_set_key", {
        apiKey: "",
      })) as { hasKey: boolean };
      expect(cleared.hasKey).toBe(false);
      await expect(
        call(state, "web_search_status", { provider: "other" }),
      ).rejects.toThrow("不支持的搜索服务");
    } finally {
      state.credentials.deleteSecret(ref);
      state.db.close();
    }
  });

  it("reuses a configured DeepSeek provider key for web search", async () => {
    const state = stateForTest();
    const storedRef = CredentialStore.makeWebSearchRef("deepseek");
    const providerRef = "deepseek-websearch-test";
    state.credentials.deleteSecret(storedRef);
    state.credentials.setSecret(providerRef, "sk-deepseek-provider");
    state.db.upsertCustomProvider({
      id: "deepseek-custom",
      name: "DeepSeek",
      source: "custom",
      agentType: "codex",
      baseUrl: "https://api.deepseek.com",
      credentialRef: providerRef,
      hasCredential: true,
      defaultModel: "deepseek-flash",
      models: [],
      icon: null,
      iconColor: null,
      configVersion: "v1",
      enabled: true,
      updatedAt: 1,
      apiFormat: "openai-chat",
      authMode: "bearer",
    });
    try {
      expect(
        await call(state, "web_search_status", { provider: "deepseek" }),
      ).toEqual({
        provider: "deepseek",
        hasKey: true,
        enabled: false,
        source: "provider",
      });
      await call(state, "web_search_set_key", {
        provider: "deepseek",
        apiKey: "sk-deepseek-search",
      });
      expect(
        await call(state, "web_search_status", { provider: "deepseek" }),
      ).toMatchObject({ hasKey: true, source: "stored" });
      await call(state, "web_search_set_key", {
        provider: "deepseek",
        apiKey: "",
      });
      expect(
        await call(state, "web_search_status", { provider: "deepseek" }),
      ).toMatchObject({ hasKey: true, source: "provider" });

      const settings = (await call(state, "settings_get")) as import("./types").AppSettings;
      await call(state, "settings_update", {
        settings: {
          ...settings,
          kernel: {
            ...(settings.kernel ?? {}),
            webSearch: {
              enabled: false,
              provider: "deepseek",
              maxResults: 5,
              timeoutMs: 2000,
              endpoint: "https://search.example/v1/tools/search",
            },
          },
        },
      });
      // A non-DeepSeek endpoint must not receive the provider's API key.
      expect(
        await call(state, "web_search_status", { provider: "deepseek" }),
      ).toMatchObject({ hasKey: false, source: null });
    } finally {
      state.credentials.deleteSecret(storedRef);
      state.credentials.deleteSecret(providerRef);
      state.db.close();
    }
  });

  it("probes the configured web search endpoint", async () => {
    const state = stateForTest();
    const ref = CredentialStore.makeWebSearchRef("tavily");
    state.credentials.deleteSecret(ref);
    const server = http.createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            results: [
              { title: "OK", url: "https://example.com/ok", content: "reachable" },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const port = (server.address() as AddressInfo).port;
    try {
      const settings = (await call(state, "settings_get")) as import("./types").AppSettings;
      await call(state, "settings_update", {
        settings: {
          ...settings,
          kernel: {
            ...(settings.kernel ?? {}),
            webSearch: {
              enabled: false,
              provider: "tavily",
              maxResults: 5,
              timeoutMs: 2000,
              endpoint: `http://127.0.0.1:${port}/search`,
            },
          },
        },
      });
      const result = (await call(state, "web_search_test", {
        apiKey: "tvly-test",
      })) as { ok: boolean; resultCount?: number; message: string };
      expect(result.ok).toBe(true);
      expect(result.resultCount).toBe(1);
      const missing = (await call(state, "web_search_test", {})) as {
        ok: boolean;
        message: string;
      };
      expect(missing.ok).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      state.credentials.deleteSecret(ref);
      state.db.close();
    }
  });

  it("resolves and reads workspace files", async () => {
    const state = stateForTest();
    const root = tempDir("orbit-dispatch-files-");
    fs.mkdirSync(path.join(root, "docs"));
    fs.writeFileSync(path.join(root, "docs/报告.md"), "内容");
    const workspace = (await call(state, "workspace_add", {
      rootPath: root,
      name: "Files",
    })) as { id: string };
    const resolved = await call(state, "file_action", {
      path: "docs/报告.md",
      workspaceId: workspace.id,
      action: "resolve_path",
    });
    expect(resolved).toBe(fs.realpathSync.native(path.join(root, "docs/报告.md")));
    expect(
      await call(state, "file_action", {
        path: "docs/报告.md",
        workspaceId: workspace.id,
        action: "read_text",
      }),
    ).toBe("内容");
    const destination = path.join(root, "copy.md");
    expect(
      await call(state, "file_copy", {
        path: "docs/报告.md",
        workspaceId: workspace.id,
        destinationPath: destination,
      }),
    ).toBe(destination);
    expect(fs.readFileSync(destination, "utf8")).toBe("内容");
    await expect(
      call(state, "file_action", {
        path: "docs/报告.md",
        workspaceId: workspace.id,
        action: "reveal",
      }),
    ).rejects.toThrow("桌面原生能力");
  });

  it("parses next-step suggestions and abstains on invalid output", () => {
    const response = (text: string) => ({
      output: [
        { type: "reasoning" },
        { type: "message", content: [{ type: "output_text", text }] },
      ],
    });
    expect(
      commandInternals.parseNextStep(
        response('{"suggestion":"为刚才的分支菜单补上键盘操作"}'),
      ),
    ).toBe("为刚才的分支菜单补上键盘操作");
    expect(commandInternals.parseNextStep(response('{"suggestion":""}'))).toBeNull();
    expect(commandInternals.parseNextStep(response("invalid"))).toBeNull();
    expect(commandInternals.parseNextStep({ output: [] })).toBeNull();
    expect(
      commandInternals.parseNextStep(response('{"suggestion":"第一行\\n第二行"}')),
    ).toBeNull();
  });
});
