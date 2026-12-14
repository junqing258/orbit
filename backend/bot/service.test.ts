import { expect, it, vi } from "vitest";
import { AppState, NoopEventSink } from "../state";
import { OrbitDb } from "../storage/db";
import { BotGateway } from "./gateway";
import { ensureDefaultWechatChannel } from "./runtime";
import { handleInboundMessage } from "./service";

it("creates private WeChat Bot sessions without projects and rejects cross-peer switching", async () => {
  const db = OrbitDb.openInMemory();
  const state = AppState.initializeWithDb(new NoopEventSink(), db);
  const gateway = new BotGateway(); state.botGateway = gateway;
  const channel = ensureDefaultWechatChannel(db);
  db.upsertBotChannel({ ...channel, enabled: true, credentialRef: "test", allowedPeers: ["one", "two"] });
  vi.spyOn(state.credentials, "getSecret").mockReturnValue("token");
  const send = vi.spyOn(gateway.client, "sendTextMessage").mockResolvedValue(undefined);
  const inbound = (peerId: string, externalMsgId: string, text: string) => handleInboundMessage(state, { channelId: channel.id, peerId, externalMsgId, text, contextToken: "ctx", createdAt: 1 });
  try {
    await inbound("one", "1", "/new first");
    const first = db.getBotBinding(channel.id, "one")!;
    expect(db.getSession(first.sessionId)).toMatchObject({ ownerKind: "bot", workspaceId: null });
    await inbound("two", "2", "/new second");
    const second = db.getBotBinding(channel.id, "two")!;
    await inbound("two", "3", `/use ${first.sessionId}`);
    expect(db.getBotBinding(channel.id, "two")?.sessionId).toBe(second.sessionId);
    expect(send.mock.calls.at(-1)?.at(-1)).toContain("未找到可访问");
    const project = db.addWorkspace("Project", "/tmp/orbit-wechat-scope");
    await inbound("one", "4", "/ws 1");
    expect(gateway.nextProjectByPeer.get(`${channel.id}\u0000one`)).toBe(project.id);
    expect(db.getBotBinding(channel.id, "one")?.sessionId).toBe(first.sessionId);
    const task = db.createSession(project.id, "task", "codex", null, null, null);
    db.markBotTaskSession(task.id, first.sessionId);
    state.pendingApprovalsBySession.set(first.sessionId, [{ approvalId: "a" } as never]);
    state.pendingApprovalsBySession.set(task.id, [{ approvalId: "b" } as never]);
    await inbound("one", "5", "/approve");
    expect(send.mock.calls.at(-1)?.at(-1)).toContain("多个待审批请求");
    state.pendingApprovalsBySession.clear();
    db.removeWorkspace(project.id);
    await inbound("one", "1", "/new duplicate");
    expect(db.listPeerBotSessions(channel.id, "one")).toHaveLength(1);
    expect(db.listWorkspaces()).toHaveLength(0);
  } finally { db.close(); }
});
