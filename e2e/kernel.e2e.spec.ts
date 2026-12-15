import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "./helpers/fixtures";
import { startMockLlm } from "../testkit/mock-llm-server";
import type { AppSettings, Session } from "../src/lib/ipc/types";

test("独立 Agent 内核无需 codex CLI 即可完成一轮对话", async ({ daemon }) => {
  const mock = await startMockLlm();
  try {
    const db = new DatabaseSync(path.join(daemon.dataDir, "orbit.db"));
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.prepare(
        `INSERT INTO providers (
           id, name, source, agent_type, base_url, credential_ref,
           default_model, config_version, enabled, extra_json, updated_at
         ) VALUES (?, ?, 'custom', 'codex', ?, NULL, ?, 'e2e-v1', 1, ?, ?)`,
      ).run(
        "mock",
        "Mock LLM",
        mock.baseUrl,
        "mock-model",
        JSON.stringify({
          apiFormat: "openai-responses",
          authMode: "bearer",
          models: [
            {
              id: "mock-model",
              displayName: "Mock Model",
              reasoningLevels: ["low", "medium", "high"],
              contextWindow: 128000,
              autoCompactTokenLimit: null,
            },
          ],
        }),
        Date.now(),
      );
    } finally {
      db.close();
    }
    const settings = await daemon.rpc<AppSettings>("settings_get");
    await daemon.rpc("settings_update", {
      settings: {
        ...settings,
        codexPath: null,
        defaultEngine: "orbit",
        defaultProviderId: "mock",
        defaultModel: "mock-model",
        staticServer: { ...(settings.staticServer ?? {}), enabled: false },
        kernel: { ...(settings.kernel ?? {}), progressUpdates: false },
      },
    });
    const workspace = await daemon.seedWorkspace("kernel-e2e");
    const session = await daemon.rpc<Session & { engine?: string }>("session_create", {
      workspaceId: workspace.id,
      providerId: "mock",
      model: "mock-model",
    });
    expect(session.engine).toBe("orbit");
    await daemon.rpc("agent_send_turn", {
      input: {
        sessionId: session.id,
        prompt: "[REPLY]independent reply",
        providerId: "mock",
        model: "mock-model",
      },
    });
    await expect
      .poll(
        async () => {
          const items = await daemon.rpc<
            Array<{ msgType: string; role: string; content: Record<string, unknown> }>
          >("session_get_messages", { sessionId: session.id, limit: 200 });
          const final = items.find(
            (item) =>
              item.role === "assistant" &&
              item.msgType === "agentMessage" &&
              item.content.phase === "final_answer",
          );
          return final?.content.text ?? null;
        },
        { timeout: 10_000 },
      )
      .toBe("independent reply");
    expect(mock.requests).toHaveLength(1);
    const routes = await daemon.rpc<Array<{ configSource: string; modelProvider: string }>>(
      "request_route_list",
      { sessionId: session.id },
    );
    expect(routes[0]).toMatchObject({
      configSource: "kernel_config",
      modelProvider: "openai-responses",
    });
  } finally {
    await mock.close();
  }
});
