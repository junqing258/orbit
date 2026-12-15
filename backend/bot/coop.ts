import type { TurnAttachment } from "../types";
import { type AppState } from "../state";
import type { BotGateway } from "./gateway";
import { startTransport, type SessionToolServer } from "./tools-server";
import { executeOrbitTool, serviceOf } from "./session-tool-service";

export { sessionToolInstructions } from "./tools-spec";
export { finishDeletion } from "./session-tool-service";

/** Legacy Codex engines use an HTTP MCP server sharing the service's scope map. */
async function ensureToolServer(state: AppState): Promise<SessionToolServer> {
  const gateway = state.botGateway as BotGateway;
  if (gateway.toolServer) return gateway.toolServer;
  const service = serviceOf(state);
  const server = await startTransport(service.scopes, (scope, name, args) =>
    executeOrbitTool(state, scope, name, args),
  );
  gateway.toolServer = server;
  return server;
}

export async function configureSessionTools(
  state: AppState,
  sessionId: string,
  fromBot: boolean,
  providerId: string,
  model: string | null,
  attachments: TurnAttachment[],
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
  const service = serviceOf(state);
  const token = service.configureScope(sessionId, {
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
