import type { TaskStatus } from "../types";
import { type AppState } from "../state";
import type { BotGateway } from "./gateway";
import { executeTool, startTransport, type ToolScope } from "./tools-server";

export { sessionToolInstructions } from "./tools-spec";

async function ensureToolServer(state: AppState): Promise<import("./tools-server").SessionToolServer> {
  const gateway = state.botGateway as BotGateway;
  if (gateway.toolServer) return gateway.toolServer;
  const scopes = new Map<string, ToolScope>();
  const server = await startTransport(scopes, (scope, name, args) =>
    executeTool(state, scope, name, args),
  );
  gateway.toolServer = server;
  // `startTransport` owns the same map instance supplied here.
  return server;
}

export async function configureSessionTools(
  state: AppState,
  sessionId: string,
  fromBot: boolean,
  providerId: string,
  model: string | null,
  attachments: import("../types").TurnAttachment[],
  reportOnly: boolean,
): Promise<Record<string, unknown>> {
  const gateway = state.botGateway as BotGateway;
  const server = await ensureToolServer(state);
  let bot = null;
  if (fromBot) {
    const active = gateway.activeBotTasks.get(sessionId);
    if (!active) throw new Error("未找到 Bot 消息来源");
    bot = { channelId: active.channelId, peerId: active.peerId };
  }
  const taskSession = state.db.isBotTaskSession(sessionId);
  const botCoordinator =
    state.db.getSession(sessionId)?.ownerKind === "bot" || fromBot ||
    state.db.listBotBindingsForSession(sessionId).length > 0;

  let token: string;
  const existing = [...server.scopes.entries()].find(
    ([, scope]) => scope.sessionId === sessionId,
  );
  if (
    existing &&
    existing[1].botCoordinator === botCoordinator &&
    existing[1].taskSession === taskSession &&
    existing[1].reportOnly === reportOnly
  ) {
    token = existing[0];
  } else {
    if (existing) server.scopes.delete(existing[0]);
    token = crypto.randomUUID();
  }
  server.scopes.set(token, {
    sessionId,
    providerId,
    model,
    bot,
    botCoordinator,
    taskSession,
    reportOnly,
    attachments,
  });
  return {
    "mcp_servers.orbit_sessions": {
      url: `${server.address}/${token}`,
      enabled: true,
    },
  };
}

export async function finishToolDeletion(
  state: AppState,
  sessionId: string,
  taskId: string,
  status: TaskStatus,
): Promise<void> {
  const { finishDeletion } = await import("./tools-server");
  await finishDeletion(state, sessionId, taskId, status);
}
