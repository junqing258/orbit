import { expect, test } from "./helpers/fixtures";
import type { AppSettings, Session } from "../src/lib/ipc/types";

test("独立 Agent 内核无需 codex CLI 即可完成一轮对话", async ({ daemon }) => {
  const settings = await daemon.rpc<AppSettings>("settings_get");
  await daemon.rpc("settings_update", {
    settings: {
      ...settings,
      defaultProviderId: "mock",
      defaultModel: "mock-model",
      staticServer: { ...(settings.staticServer ?? {}), enabled: false },
      kernel: { ...(settings.kernel ?? {}), progressUpdates: false },
    },
  });
  const workspace = await daemon.seedWorkspace("kernel-e2e");
  const session = await daemon.rpc<Session>("session_create", {
    workspaceId: workspace.id,
    providerId: "mock",
    model: "mock-model",
  });
  expect(session.id).toBeTruthy();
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
  const routes = await daemon.rpc<Array<{ configSource: string; modelProvider: string }>>(
    "request_route_list",
    { sessionId: session.id },
  );
  expect(routes[0]).toMatchObject({
    configSource: "kernel_config",
    modelProvider: "openai-responses",
  });
});
