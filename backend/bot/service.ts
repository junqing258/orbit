import type {
  BotChannelUpdateInput,
  BotChannelView,
  InboundBotMessage,
  QrCodeStartPayload,
  Session,
  SessionStatus,
} from "../types";
import { type AppState, type OrbitBridgeEvent } from "../state";
import {
  buildChannelView,
  buildPeekMessage,
  collectAllSessionSnapshots,
  dispatchPromptToSession,
  ensureDefaultWechatChannel,
  ensurePeerSessionBinding,
  handleRemoteApproval,
  isPeerAllowed,
  mapErr,
  notifyOtherSessionEvent,
  parseWechatSettings,
  resolveBotRoute,
  resolveChannelToken,
  resolvePeerWorkspace,
  resolveSessionTarget,
  resolveWorkspaceTarget,
  sendTextToPeer,
  sendTextWithCtx,
  statusBadge,
  statusLabel,
} from "./runtime";
import type { ActiveBotTask, BotGateway } from "./gateway";
import {
  extractTaskReplyText,
  formatApprovalPrompt,
  helpText,
  parseBotCommand,
} from "./index";
import { CredentialStore } from "../storage/credentials";
import { DEFAULT_WECHAT_ILINK_BASE_URL } from "./wechat";
import { BotError } from "./errors";
import { spawnTaskReportDispatcher } from "./reports";
import { drainMessages } from "./session-tool-service";
import {
  errorMessage,
  now,
  redactSecrets,
  sleep,
  truncateChars,
} from "../util";
import { listGitStatus } from "../workspace/git";

function gatewayOf(state: AppState): BotGateway {
  return state.botGateway as BotGateway;
}

/** Starts the background listeners that react to normalized Orbit events. */
export function spawnBotEventListener(state: AppState): void {
  const gateway = gatewayOf(state);
  void (async () => {
    for await (const event of state.orbitEvents.subscribe()) {
      try {
        await handleBridgeEvent(state, event);
      } catch (error) {
        console.warn(`bot event listener failed: ${redactSecrets(String(error))}`);
      }
    }
  })();
  void gateway; // keep the reference explicit for clarity
}

async function handleBridgeEvent(state: AppState, event: OrbitBridgeEvent): Promise<void> {
  const gateway = gatewayOf(state);
  switch (event.type) {
    case "user_turn_started": {
      if (event.fromBot || event.internalReport) return;
      const bindings = state.db.listBotBindingsForSession(event.sessionId);
      if (bindings.length === 0) return;
      const beforeStaticSlugs = new Set<string>(
        (await state.staticServer.listSites()).map((site) => site.slug),
      );
      for (const binding of bindings) {
        const channel = state.db.getBotChannel(binding.channelId);
        if (!channel) continue;
        const settings = parseWechatSettings(channel);
        if (
          !channel.enabled ||
          !settings.syncDesktopTurns ||
          resolveChannelToken(state, channel) === null
        ) {
          continue;
        }
        const workspace = binding.workspaceId ? state.db.getWorkspace(binding.workspaceId) : null;
        const workspaceName = workspace?.name ?? "Bot 工作区";
        gateway.activeBotTasks.set(event.sessionId, {
          channelId: binding.channelId,
          peerId: binding.peerId,
          taskId: event.taskId,
          workspaceId: binding.workspaceId ?? "",
          workspaceName,
          beforeStaticSlugs,
        });
        const prompt = event.prompt.trim();
        if (prompt) {
          await sendTextToPeer(
            state,
            binding.channelId,
            binding.peerId,
            event.sessionId,
            event.taskId,
            `💻 [桌面端]\n${prompt}`,
          ).catch(() => {
            // A failed mirror must not affect the desktop turn.
          });
        }
        break;
      }
      return;
    }
    case "approval_requested": {
      const request = event.request;
      const tracked = gateway.activeBotTasks.get(request.sessionId) ?? null;
      let target: { channelId: string; peerId: string; workspaceName: string } | null =
        null;
      if (tracked) {
        target = {
          channelId: tracked.channelId,
          peerId: tracked.peerId,
          workspaceName: tracked.workspaceName,
        };
      } else {
        const binding = state.db.listBotBindingsForSession(request.sessionId)[0];
        if (binding) {
          const workspace = binding.workspaceId ? state.db.getWorkspace(binding.workspaceId) : null;
          target = {
            channelId: binding.channelId,
            peerId: binding.peerId,
            workspaceName: workspace?.name ?? "当前项目",
          };
        }
      }
      if (target) {
        const channel = state.db.getBotChannel(target.channelId);
        const forward = channel
          ? parseWechatSettings(channel).forwardApprovals
          : true;
        if (forward) {
          await sendTextToPeer(
            state,
            target.channelId,
            target.peerId,
            request.sessionId,
            request.taskId,
            formatApprovalPrompt(request, target.workspaceName),
          ).catch(() => {
            // Approval forwarding is best effort.
          });
        }
      } else {
        await notifyOtherSessionEvent(
          state,
          request.sessionId,
          request.taskId,
          `⚠️ [其他会话待审批]\n操作：${request.kind}\n内容：${request.summary}\n发送 /use <会话名> 切入后可回复「允许」或「拒绝」。`,
        );
      }
      return;
    }
    case "task_status_changed": {
      const { sessionId, taskId, status, errorMessage: errorText } = event;
      let active = gateway.activeBotTasks.get(sessionId) ?? null;
      if (
        active &&
        (active.taskId === "" || active.taskId === taskId)
      ) {
        gateway.activeBotTasks.delete(sessionId);
      } else {
        active = null;
      }

      const { shouldReturnToParent } = await import("./reports");
      if (shouldReturnToParent(state.db, sessionId)) {
        gateway.reportWakeup.notify();
        await drainMessages(state, sessionId, status);
        if (status === "completed") {
          const queue = gateway.queuedPrompts.get(sessionId);
          const next = queue?.shift() ?? null;
          if (queue && queue.length === 0) gateway.queuedPrompts.delete(sessionId);
          if (next) {
            void dispatchPromptToSession(
              state,
              next.channelId,
              next.peerId,
              sessionId,
              next.prompt,
            ).catch(() => {
              // The failure is reported to the parent session by reports.ts.
            });
          }
        } else {
          gateway.queuedPrompts.delete(sessionId);
        }
        return;
      }

      // Fallback: a fast desktop turn may finish before UserTurnStarted was
      // processed. Still forward the final result to enabled bindings.
      if (!active) {
        active =
          state.db
            .listBotBindingsForSession(sessionId)
            .map((binding) => {
              const channel = state.db.getBotChannel(binding.channelId);
              if (!channel) return null;
              const settings = parseWechatSettings(channel);
              if (
                !channel.enabled ||
                !settings.syncDesktopTurns ||
                resolveChannelToken(state, channel) === null
              ) {
                return null;
              }
              const workspace = binding.workspaceId ? state.db.getWorkspace(binding.workspaceId) : null;
              return {
                channelId: binding.channelId,
                peerId: binding.peerId,
                taskId,
                workspaceId: binding.workspaceId ?? "",
                workspaceName: workspace?.name ?? "Bot 工作区",
                beforeStaticSlugs: new Set<string>(),
              } satisfies ActiveBotTask;
            })
            .find((value): value is ActiveBotTask => value !== null) ?? null;
      }

      if (!active) {
        if (status === "completed" || status === "failed") {
          let notice = "";
          if (status === "completed") {
            const messages = state.db.listMessages(sessionId, null, 200);
            const snippet = truncateChars(
              (extractTaskReplyText(messages, taskId) ?? "任务已完成").trim(),
              220,
            );
            notice = `✅ [其他会话已完成]\n${snippet}`;
          } else if (status === "failed") {
            notice = `❌ [其他会话执行失败]\n${redactSecrets(errorText ?? "未知错误")}`;
          }
          if (notice) {
            await notifyOtherSessionEvent(state, sessionId, taskId, notice);
          }
        }
        await drainMessages(state, sessionId, status);
        return;
      }

      let reply: string;
      if (status === "completed") {
        const messages = state.db.listMessages(sessionId, null, 400);
        let body = extractTaskReplyText(messages, taskId) ?? "✅ 任务已完成（无文本输出）。";
        const workspace = state.db.getWorkspace(active.workspaceId);
        if (workspace) {
          try {
            const entries = await listGitStatus(workspace.rootPath);
            if (entries.length > 0) {
              body += `\n\n📁 当前工作区变更文件：${entries.length} 个`;
            }
          } catch {
            // Git status is an optional summary.
          }
        }
        const channel = state.db.getBotChannel(active.channelId);
        const includePreview = channel
          ? parseWechatSettings(channel).includePreviewLinks
          : true;
        if (includePreview) {
          try {
            const sites = await state.staticServer.listSites();
            const newSites = sites.filter(
              (site) => !active!.beforeStaticSlugs.has(site.slug),
            );
            if (newSites.length > 0) {
              body += "\n\n🌐 局域网预览链接：";
              for (const site of newSites.slice(0, 3)) {
                body += `\n• ${site.url}`;
              }
            }
          } catch {
            // Preview links are best effort.
          }
        }
        reply = body;
      } else if (status === "interrupted") {
        reply = "⏹️ 当前任务已中断。";
      } else if (status === "failed") {
        reply = `❌ 任务执行失败：${redactSecrets(errorText ?? "未知错误")}`;
      } else {
        return;
      }

      if (state.db.isBotTaskSession(sessionId)) {
        const session = state.db.getSession(sessionId);
        reply = `📋 [任务会话：${session?.title ?? "任务会话"}]\n${reply}`;
      }
      state.db.updateBotBindingLastReply(active.channelId, active.peerId, reply);
      await sendTextToPeer(
        state,
        active.channelId,
        active.peerId,
        sessionId,
        taskId,
        reply,
      ).catch(() => {
        // The reply is cached for /last even if delivery failed.
      });

      await drainMessages(state, sessionId, status);
      if (status === "completed") {
        const queue = gateway.queuedPrompts.get(sessionId);
        const next = queue?.shift() ?? null;
        if (queue && queue.length === 0) gateway.queuedPrompts.delete(sessionId);
        if (next) {
          void dispatchPromptToSession(
            state,
            next.channelId,
            next.peerId,
            sessionId,
            next.prompt,
          ).catch(() => {
            // Failure is surfaced through the normal turn path.
          });
        }
      } else {
        gateway.queuedPrompts.delete(sessionId);
      }
      return;
    }
    case "item_upsert":
    case "approval_resolved":
      return;
  }
}

export function spawnAutoConnectBots(state: AppState): void {
  void (async () => {
    ensureDefaultWechatChannel(state.db);
    for (const channel of state.db.listBotChannels()) {
      const settings = parseWechatSettings(channel);
      if (
        channel.enabled &&
        settings.autoConnect &&
        resolveChannelToken(state, channel) !== null
      ) {
        try {
          await startChannelLoop(state, channel.id);
        } catch (error) {
          console.warn(
            `auto-connect bot channel ${channel.id} failed: ${redactSecrets(errorMessage(error))}`,
          );
        }
      }
    }
  })();
  spawnTaskReportDispatcher(state);
}

async function stopChannelLoop(state: AppState, channelId: string): Promise<void> {
  const gateway = gatewayOf(state);
  const controller = gateway.pollTasks.get(channelId);
  if (controller) {
    controller.abort();
    gateway.pollTasks.delete(channelId);
  }
  const channel = state.db.getBotChannel(channelId);
  const hasCredential = channel ? resolveChannelToken(state, channel) !== null : false;
  gateway.setRuntimeState(
    state,
    channelId,
    hasCredential ? "disconnected" : "unbound",
    null,
    false,
  );
}

export async function startChannelLoop(state: AppState, channelId: string): Promise<void> {
  const gateway = gatewayOf(state);
  const channel = state.db.getBotChannel(channelId);
  if (!channel) throw new Error(`未找到 Bot 渠道: ${channelId}`);
  const token = resolveChannelToken(state, channel);
  if (!token) throw new Error("尚未完成微信扫码绑定，请先扫码登录");

  gateway.pollTasks.get(channelId)?.abort();
  gateway.pollTasks.delete(channelId);
  gateway.setRuntimeState(state, channelId, "connecting", null, false);

  const controller = new AbortController();
  gateway.pollTasks.set(channelId, controller);
  void (async () => {
    let backoffSeconds = 1;
    let cursor =
      parseWechatSettings(channel).getUpdatesBuf;
    let connectedOnce = false;
    while (!controller.signal.aborted) {
      const current = state.db.getBotChannel(channelId);
      if (!current) break;
      const settings = parseWechatSettings(current);
      try {
        const batch = await gateway.client.getUpdates(
          settings.baseUrl,
          token,
          cursor,
          channelId,
        );
        if (controller.signal.aborted) break;
        backoffSeconds = 1;
        if (!connectedOnce) {
          connectedOnce = true;
          console.info(`WeChat iLink long-poll connected (${channelId})`);
        }
        gateway.setRuntimeState(
          state,
          channelId,
          "connected",
          null,
          batch.messages.length > 0,
        );
        if (batch.nextCursor !== cursor) {
          cursor = batch.nextCursor;
          const updated = { ...settings, getUpdatesBuf: cursor };
          state.db.updateBotChannelConfig(channelId, updated);
        }
        for (const message of batch.messages) {
          void handleInboundMessage(state, message).catch((error) => {
            console.warn(
              `bot inbound handling failed: ${redactSecrets(errorMessage(error))}`,
            );
          });
        }
      } catch (error) {
        if (controller.signal.aborted) break;
        if (error instanceof BotError && error.code === "auth_expired") {
          console.warn(`WeChat iLink token expired (-14) for ${channelId}`);
          gateway.setRuntimeState(
            state,
            channelId,
            "auth_expired",
            "微信登录凭证已过期，请重新扫码绑定",
            false,
          );
          break;
        }
        const message = redactSecrets(errorMessage(error));
        console.debug(`getupdates error (${channelId}): ${message}`);
        gateway.setRuntimeState(state, channelId, "reconnecting", message, false);
        await sleep(backoffSeconds * 1000);
        backoffSeconds = Math.min(backoffSeconds * 2, 30);
      }
    }
  })();
}

export async function handleInboundMessage(
  state: AppState,
  message: InboundBotMessage,
): Promise<void> {
  const channel = state.db.getBotChannel(message.channelId);
  if (!channel) return;

  const isNew = state.db.recordBotMessageLog(
    message.channelId,
    message.externalMsgId,
    "inbound",
    message.peerId,
    null,
    null,
    message.text,
    "received",
    null,
  );
  if (!isNew) {
    console.debug(
      `duplicate bot message ignored (${message.channelId}:${message.externalMsgId ?? ""})`,
    );
    return;
  }
  state.emit("bot:activity", {
    channelId: message.channelId,
    direction: "inbound",
  });

  if (!isPeerAllowed(channel, message.peerId)) {
    console.warn(
      `blocked unauthorized bot peer ${message.peerId} on ${message.channelId}`,
    );
    state.db.recordBotMessageLog(
      message.channelId,
      null,
      "inbound",
      message.peerId,
      null,
      null,
      `[已拦截非白名单发送者] ${message.text}`,
      "ignored",
      "发送者不在白名单中",
    );
    return;
  }

  if (message.contextToken) {
    state.db.updateBotBindingContext(
      message.channelId,
      message.peerId,
      message.contextToken,
    );
  }
  const existingBinding = state.db.getBotBinding(
    message.channelId,
    message.peerId,
  );
  const relatedToBinding = (sessionId: string) => Boolean(existingBinding && (sessionId === existingBinding.sessionId || state.db.botTaskParent(sessionId) === existingBinding.sessionId));
  const hasPendingApproval = [...state.pendingApprovalsBySession].some(([sessionId, requests]) => relatedToBinding(sessionId) && requests.length > 0);
  const command = parseBotCommand(message.text, hasPendingApproval);
  const send = (
    text: string,
    sessionId: string | null = null,
  ) =>
    sendTextWithCtx(
      state,
      message.channelId,
      message.peerId,
      message.contextToken,
      sessionId,
      null,
      text,
    ).catch(() => {
      // Command replies are best effort.
    });

  switch (command.type) {
    case "help":
      await send(helpText());
      return;
    case "status": {
      const text = await buildStatusMessage(
        state,
        channel,
        existingBinding,
        command.all,
      );
      await send(text, existingBinding?.sessionId ?? null);
      return;
    }
    case "list_workspaces": {
      const workspaces = state.db.listWorkspaces();
      let reply: string;
      if (workspaces.length === 0) {
        reply = "当前 Orbit 尚未添加任何本地项目，请先在桌面端添加一个项目目录。";
      } else {
        const lines = ["📂 可用项目列表（发送 /ws <编号> 为下一条消息选择查询范围）："];
        workspaces.forEach((workspace, index) => {
          lines.push(
            `${index + 1}. ${workspace.name}\n   ${workspace.rootPath}`,
          );
        });
        reply = lines.join("\n");
      }
      await send(reply);
      return;
    }
    case "switch_workspace": {
      const matched = resolveWorkspaceTarget(
        state.db.listWorkspaces(),
        command.target,
      );
      let reply: string;
      if (!matched) {
        reply = `未找到匹配「${command.target}」的项目，请发送 /ws 查看项目编号。`;
      } else {
        gatewayOf(state).nextProjectByPeer.set(`${message.channelId}\u0000${message.peerId}`, matched.id);
        reply = `✅ 下一条消息将优先查询项目「${matched.name}」，之后恢复全局范围。`;
      }
      await send(reply);
      return;
    }
    case "new_session": {
      let reply: string;
      try {
        const route = await resolveBotRoute(state, channel, false);
        const newSessionSettings = state.db.loadSettings();
        const session = state.db.createPeerBotSession(channel.id, message.peerId, command.title?.trim() || "微信会话", route.providerId === "default" ? null : route.providerId, route.model, newSessionSettings.defaultReasoningEffort, newSessionSettings.defaultEngine ?? "codex");
        if (message.contextToken) state.db.updateBotBindingContext(channel.id, message.peerId, message.contextToken);
        state.emit("session:created", session);
        state.emit("bot:bindings_changed", {});
        reply = `🆕 已新建 Bot 会话：${session.title}`;
      } catch (error) { reply = `❌ 新建会话失败：${mapErr(error)}`; }
      await send(reply);
      return;
    }
    case "list_sessions": {
      if (!command.all) {
        const sessions = state.db.listPeerBotSessions(channel.id, message.peerId);
        await send(sessions.length ? ["💬 Bot 会话（发送 /use <编号> 切换）：", ...sessions.map((session, index) => `${index + 1}. ${session.title}${existingBinding?.sessionId === session.id ? "（当前）" : ""}`)].join("\n") : "暂无 Bot 会话，发送 /new 创建。");
        return;
      }
      const snapshots = collectAllSessionSnapshots(state);
      if (snapshots.length === 0) { await send("当前 Orbit 暂无项目会话。"); return; }
      const lines = ["💬 全部项目最近会话（/peek <编号或名称> 查看详情）："];
      snapshots.slice(0, 12).forEach((snapshot, index) => {
        lines.push(`${index + 1}. ${statusBadge(snapshot.liveStatus)} [${snapshot.workspaceName}] ${snapshot.session.title}`);
      });
      await send(lines.join("\n"));
      return;
    }
    case "use_session": {
      const sessions = state.db.listPeerBotSessions(channel.id, message.peerId);
      const number = /^\d+$/u.test(command.target.trim()) ? Number(command.target.trim()) - 1 : -1;
      const matches = sessions.filter((session) => session.id === command.target || session.title === command.target);
      const botSession = number >= 0 ? sessions[number] : matches.length === 1 ? matches[0] : undefined;
      if (botSession) {
        state.db.selectPeerBotSession(channel.id, message.peerId, botSession.id);
        state.emit("bot:bindings_changed", {});
        await send(`✅ 已切换到 Bot 会话「${botSession.title}」`);
      } else await send("未找到可访问的 Bot 会话，请用 /sessions 查看。项目会话可用 /peek 查询。");
      return;
    }
    case "peek_session": {
      const peerSessions = state.db.listPeerBotSessions(channel.id, message.peerId);
      const botMatches = peerSessions.filter((session) => session.id === command.target || session.title === command.target);
      if (botMatches.length === 1) {
        const bot = botMatches[0];
        const pending = state.pendingApprovalsBySession.get(bot.id)?.length ?? 0;
        const status: SessionStatus = pending ? "waiting_approval" : state.activeTasksBySession.has(bot.id) ? "running" : bot.status;
        await send(`👀 Bot 会话：${bot.title}\n• 状态：${statusLabel(status)}\n• 待审批：${pending} 条`);
        return;
      }
      const currentWorkspaceId = resolvePeerWorkspace(
        state,
        channel,
        existingBinding,
      )?.id;
      const snapshots = collectAllSessionSnapshots(state);
      const chosen = resolveSessionTarget(
        snapshots,
        currentWorkspaceId ?? null,
        command.target,
      );
      await send(
        chosen
          ? buildPeekMessage(state, chosen)
          : `未找到编号或名称为「${command.target}」的会话，发送 /sessions all 查看全部会话。`,
      );
      return;
    }
    case "rename_session":
    case "delete_session": {
      const sessions = state.db.listPeerBotSessions(channel.id, message.peerId);
      const target = command.type === "delete_session" ? command.target : null;
      const index = target && /^\d+$/u.test(target) ? Number(target) - 1 : -1;
      const matches = target ? sessions.filter((session) => session.id === target || session.title === target) : [];
      const chosen = target ? (index >= 0 ? sessions[index] : matches.length === 1 ? matches[0] : null) : sessions.find((session) => session.id === existingBinding?.sessionId);
      if (!chosen) { await send("未找到可访问的 Bot 会话，请发送 /sessions 查看列表。"); return; }
      if (command.type === "delete_session" && (state.activeTasksBySession.has(chosen.id) || state.pendingApprovalsBySession.has(chosen.id))) {
        await send("请先停止会话并处理待审批请求，再删除会话。"); return;
      }
      try {
        if (command.type === "rename_session") state.db.renameSession(chosen.id, command.title);
        else { state.db.deleteSession(chosen.id); gatewayOf(state).queuedPrompts.delete(chosen.id); state.emit("bot:bindings_changed", {}); }
        state.emit("session:changed", { workspaceId: null, deletedSessionId: command.type === "delete_session" ? chosen.id : undefined });
        await send(command.type === "rename_session" ? `✅ 已重命名为：${command.title.trim()}` : `✅ 已删除会话：${chosen.title}`);
      } catch (error) { await send(`❌ 操作失败：${mapErr(error)}`); }
      return;
    }
    case "list_models": {
      const route = await resolveBotRoute(state, channel, true);
      let session: Session | null = null;
      if (existingBinding) {
        session = state.db.getSession(existingBinding.sessionId);
        if (session?.model) route.model = session.model;
      }
      const currentModel = route.model ?? "供应商默认";
      const lines = [
        `🧠 当前供应商：${route.providerName}`,
        `• 当前模型：${currentModel}`,
      ];
      if (route.availableModels.length === 0) {
        lines.push(
          "暂未发现可选模型列表，可直接发送 /model <模型ID> 手动指定，或发送 /model auto 恢复默认。",
        );
      } else {
        lines.push("可选模型（发送 /model <编号或模型ID> 切换，/model auto 恢复默认）：");
        route.availableModels.slice(0, 15).forEach((model, index) => {
          const marker = route.model === model.id ? "（当前）" : "";
          lines.push(`${index + 1}. ${model.id}${marker}`);
        });
      }
      await send(lines.join("\n"));
      return;
    }
    case "switch_model": {
      if (!existingBinding) {
        await send("当前没有绑定会话，请先 /new 或 /use <编号或名称>。");
        return;
      }
      const session = state.db.getSession(existingBinding.sessionId);
      if (!session) {
        await send("当前没有绑定会话，请先 /new 或 /use <编号或名称>。");
        return;
      }
      const trimmed = command.target.trim();
      const route = await resolveBotRoute(state, channel, true);
      let chosen: string | null;
      const numeric = /^\d+$/u.test(trimmed);
      if (["auto", "default", "默认", "重置"].includes(trimmed.toLowerCase())) {
        chosen = null;
      } else if (numeric) {
        const index = Number(trimmed) - 1;
        chosen = route.availableModels[index]?.id ?? null;
      } else {
        chosen = trimmed;
      }
      if (numeric && chosen === null) {
        await send("模型编号无效，请发送 /model 查看列表。");
        return;
      }
      try {
        state.db.setSessionModel(session.id, chosen);
        state.emit("session:changed", { workspaceId: session.workspaceId });
        await send(
          `✅ 会话「${session.title}」模型已设为：${chosen ?? "供应商默认"}（下一轮生效）`,
        );
      } catch (error) {
        await send(`❌ 切换模型失败：${mapErr(error)}`);
      }
      return;
    }
    case "stop": {
      if (!existingBinding) {
        await send("当前没有绑定任何运行中的会话。");
        return;
      }
      const targets = [...state.activeTasksBySession.keys()].filter(relatedToBinding);
      if (targets.length > 1) { await send("有多个任务正在运行，请在桌面端选择要停止的任务。"); return; }
      const target = targets[0] ?? existingBinding.sessionId;
      gatewayOf(state).queuedPrompts.delete(target);
      const { interruptTurn } = await import("../agent-service");
      try {
        const result = await interruptTurn(state, target);
        await send(
          result.outcome === "requested"
            ? "⏹️ 已发送中断指令。"
            : "当前没有正在运行的任务。",
          target,
        );
      } catch (error) {
        await send(`❌ 中断失败：${mapErr(error)}`, existingBinding.sessionId);
      }
      return;
    }
    case "approve": {
      const targets = [...state.pendingApprovalsBySession].filter(([sessionId, requests]) => relatedToBinding(sessionId) && requests.length > 0);
      if (targets.reduce((count, [, requests]) => count + requests.length, 0) > 1) { await send("有多个待审批请求，请在桌面端逐项选择处理。"); return; }
      const target = existingBinding && targets[0] ? { ...existingBinding, sessionId: targets[0][0] } : existingBinding;
      const reply = await handleRemoteApproval(
        state,
        target,
        command.forSession ? "accept_for_session" : "accept",
      );
      await send(reply, existingBinding?.sessionId ?? null);
      return;
    }
    case "deny": {
      const targets = [...state.pendingApprovalsBySession].filter(([sessionId, requests]) => relatedToBinding(sessionId) && requests.length > 0);
      if (targets.reduce((count, [, requests]) => count + requests.length, 0) > 1) { await send("有多个待审批请求，请在桌面端逐项选择处理。"); return; }
      const target = existingBinding && targets[0] ? { ...existingBinding, sessionId: targets[0][0] } : existingBinding;
      const reply = await handleRemoteApproval(state, target, "decline");
      await send(reply, existingBinding?.sessionId ?? null);
      return;
    }
    case "last_reply": {
      await send(
        existingBinding?.lastReplyCache ?? "暂无可重发的最近任务结果。",
        existingBinding?.sessionId ?? null,
      );
      return;
    }
    case "prompt": {
      try {
        const peerKey = `${message.channelId}\u0000${message.peerId}`;
        const selectedProject = gatewayOf(state).nextProjectByPeer.get(peerKey);
        gatewayOf(state).nextProjectByPeer.delete(peerKey);
        const prompt = selectedProject ? `本条消息优先查询项目 ID：${selectedProject}。\n\n${command.prompt}` : command.prompt;
        const binding = await ensurePeerSessionBinding(
          state,
          channel,
          message.peerId,
          message.contextToken,
        );
        if (state.activeTasksBySession.has(binding.sessionId)) {
          const queue = gatewayOf(state).queuedPrompts.get(binding.sessionId) ?? [];
          queue.push({
            channelId: message.channelId,
            peerId: message.peerId,
            prompt,
          });
          gatewayOf(state).queuedPrompts.set(binding.sessionId, queue);
          await send("⏳ 消息已加入当前会话队列。可发送 /stop 中断任务。");
          return;
        }
        await dispatchPromptToSession(
          state,
          message.channelId,
          message.peerId,
          binding.sessionId,
          prompt,
        );
      } catch (error) {
        await send(`❌ ${mapErr(error)}`);
      }
      return;
    }
  }
}

async function buildStatusMessage(
  state: AppState,
  channel: import("../types").BotChannelRecord,
  binding: import("../types").BotSessionBinding | null,
  showAll: boolean,
): Promise<string> {
  const session = binding ? state.db.getSession(binding.sessionId) : null;
  const sessionTitle = session?.title ?? "尚未创建";
  const currentSessionId = binding?.sessionId ?? null;
  const snapshots = collectAllSessionSnapshots(state);
  const currentSnapshot = snapshots.find(
    (snapshot) => snapshot.session.id === currentSessionId,
  );
  const pendingCount = currentSessionId ? (state.pendingApprovalsBySession.get(currentSessionId)?.length ?? 0) : 0;
  const currentStatus: SessionStatus = pendingCount > 0 ? "waiting_approval" : currentSessionId && state.activeTasksBySession.has(currentSessionId) ? "running" : currentSnapshot?.liveStatus ?? session?.status ?? "idle";
  const settings = state.db.loadSettings();
  const route = await resolveBotRoute(state, channel, false);
  route.model = session?.model ?? route.model;
  const model = route.model ?? "默认模型";
  const lines = [
    "📊 Orbit 运行状态",
    `• 工作区：Bot`,
    `• 当前会话：${sessionTitle}`,
    `• 供应商：${route.providerName}`,
    `• 模型：${model}`,
    `• 审批策略：${settings.approvalPolicy}`,
    `• 任务状态：${statusBadge(currentStatus)} ${statusLabel(currentStatus)}`,
    `• 待审批请求：${pendingCount} 条`,
  ];
  const others = snapshots.filter(
    (snapshot) => snapshot.session.id !== currentSessionId,
  );
  if (others.length > 0) {
    const activeOthers = others.filter((snapshot) =>
      ["running", "waiting_approval", "error"].includes(snapshot.liveStatus),
    );
    if (showAll) {
      lines.push(`\n📋 其他会话总览（共 ${others.length} 个，展示最近 12 个）：`);
      for (const snapshot of others.slice(0, 12)) {
        const extra = snapshot.pendingApprovals[0]
          ? ` · 审批：${truncateChars(snapshot.pendingApprovals[0], 48)}`
          : "";
        lines.push(
          `• ${statusBadge(snapshot.liveStatus)} [${snapshot.workspaceName}] ${snapshot.session.title}（${statusLabel(snapshot.liveStatus)}）${extra}`,
        );
      }
    } else if (activeOthers.length > 0) {
      lines.push(
        `\n🔔 其他活跃/异常会话（${activeOthers.length} / ${others.length}）：`,
      );
      for (const snapshot of activeOthers.slice(0, 8)) {
        const extra = snapshot.pendingApprovals[0]
          ? ` · 审批：${truncateChars(snapshot.pendingApprovals[0], 48)}`
          : "";
        lines.push(
          `• ${statusBadge(snapshot.liveStatus)} [${snapshot.workspaceName}] ${snapshot.session.title}（${statusLabel(snapshot.liveStatus)}）${extra}`,
        );
      }
      lines.push(
        "提示：发送 /peek <会话名> 查看进展，/status all 查看全部会话。",
      );
    } else {
      lines.push(`\n其他 ${others.length} 个会话均为空闲（发送 /sessions all 查看列表）。`);
    }
  }
  return lines.join("\n");
}

/* ---- UI commands ---- */

export function botChannelList(state: AppState): BotChannelView[] {
  ensureDefaultWechatChannel(state.db);
  return state.db.listBotChannels().map((channel) => buildChannelView(state, channel));
}

export async function botWechatQrStart(
  state: AppState,
  args: { channelId?: string | null; baseUrl?: string | null },
): Promise<QrCodeStartPayload> {
  const gateway = gatewayOf(state);
  const defaultChannel = ensureDefaultWechatChannel(state.db);
  const channelId = args.channelId ?? defaultChannel.id;
  const channel = state.db.getBotChannel(channelId);
  if (!channel) throw new Error(`未找到 Bot 渠道: ${channelId}`);
  const settings = parseWechatSettings(channel);
  const effectiveBase =
    args.baseUrl && args.baseUrl.trim().length > 0
      ? args.baseUrl
      : settings.baseUrl;

  gateway.qrLoginTask?.controller.abort();
  gateway.qrLoginTask = null;

  const payload = await gateway.client.requestQrCode(effectiveBase, channelId);
  const loginSessionId = payload.loginSessionId;
  const qrcode = payload.qrcode;
  const controller = new AbortController();
  gateway.qrLoginTask = { loginSessionId, controller };
  gateway.registerController(controller);

  void (async () => {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (controller.signal.aborted) return;
      await sleep(2_000);
      if (controller.signal.aborted) return;
      try {
        const poll = await gateway.client.pollQrStatus(effectiveBase, qrcode);
        if (poll.phase === "confirmed" && poll.credentials) {
          const credentials = poll.credentials;
          const credentialRef = CredentialStore.makeBotRef(channelId);
          try {
            state.credentials.setSecret(credentialRef, credentials.botToken);
          } catch (error) {
            state.emit("bot:qr_status_changed", {
              loginSessionId,
              channelId,
              phase: "error",
              message: `保存凭证到系统钥匙串失败: ${errorMessage(error)}`,
            });
            return;
          }
          const current = state.db.getBotChannel(channelId);
          if (current) {
            const nextSettings = parseWechatSettings(current);
            nextSettings.baseUrl =
              credentials.baseUrl.trim().length === 0
                ? DEFAULT_WECHAT_ILINK_BASE_URL
                : credentials.baseUrl;
            nextSettings.getUpdatesBuf = "";
            current.enabled = true;
            current.credentialRef = credentialRef;
            if (credentials.ilinkBotId) current.accountId = credentials.ilinkBotId;
            if (credentials.ilinkUserId) {
              current.ownerPeerId = credentials.ilinkUserId;
              if (!current.allowedPeers.includes(credentials.ilinkUserId)) {
                current.allowedPeers.push(credentials.ilinkUserId);
              }
            }
            if (!current.defaultWorkspaceId) {
              current.defaultWorkspaceId =
                state.db.listWorkspaces()[0]?.id ?? null;
            }
            current.config = nextSettings;
            current.updatedAt = now();
            state.db.upsertBotChannel(current);
          }
          state.emit("bot:qr_status_changed", {
            loginSessionId,
            channelId,
            phase: "confirmed",
            message: "微信 Bot 绑定成功，正在建立长轮询连接...",
          });
          try {
            await startChannelLoop(state, channelId);
          } catch (error) {
            gateway.setRuntimeState(
              state,
              channelId,
              "error",
              errorMessage(error),
              false,
            );
          }
          return;
        }
        state.emit("bot:qr_status_changed", {
          loginSessionId,
          channelId,
          phase: poll.phase,
          message: poll.message,
        });
        if (poll.phase === "expired" || poll.phase === "error") return;
      } catch (error) {
        state.emit("bot:qr_status_changed", {
          loginSessionId,
          channelId,
          phase: "error",
          message: redactSecrets(errorMessage(error)),
        });
        return;
      }
    }
  })();
  return payload;
}

export function botWechatQrCancel(state: AppState): void {
  const gateway = gatewayOf(state);
  const task = gateway.qrLoginTask;
  if (!task) return;
  gateway.qrLoginTask = null;
  task.controller.abort();
  state.emit("bot:qr_status_changed", {
    loginSessionId: task.loginSessionId,
    phase: "cancelled",
    message: "已取消扫码",
  });
}

export async function botChannelUpdate(
  state: AppState,
  input: BotChannelUpdateInput,
): Promise<BotChannelView> {
  const record = state.db.getBotChannel(input.channelId);
  if (!record) throw new Error(`未找到 Bot 渠道: ${input.channelId}`);
  if (input.name !== undefined && input.name !== null && input.name.trim()) {
    record.name = input.name.trim();
  }
  if (input.enabled !== undefined && input.enabled !== null) {
    record.enabled = input.enabled;
  }
  if (input.defaultWorkspaceId !== undefined) {
    record.defaultWorkspaceId =
      input.defaultWorkspaceId && input.defaultWorkspaceId.trim()
        ? input.defaultWorkspaceId
        : null;
  }
  if (input.allowedPeers !== undefined && input.allowedPeers !== null) {
    record.allowedPeers = input.allowedPeers
      .map((peer) => peer.trim())
      .filter((peer) => peer.length > 0);
  }
  if (input.settings !== undefined && input.settings !== null) {
    const previous = parseWechatSettings(record);
    const next = { ...input.settings };
    if (
      next.getUpdatesBuf.length === 0 &&
      next.baseUrl === previous.baseUrl
    ) {
      next.getUpdatesBuf = previous.getUpdatesBuf;
    }
    record.config = next;
  }
  record.updatedAt = now();
  state.db.upsertBotChannel(record);

  const hasToken = resolveChannelToken(state, record) !== null;
  if (record.enabled && hasToken) {
    await startChannelLoop(state, record.id).catch(() => {
      // Runtime state records the failure.
    });
  } else if (!record.enabled) {
    await stopChannelLoop(state, record.id);
  }
  return buildChannelView(state, record);
}

export async function botChannelConnect(
  state: AppState,
  channelId: string,
): Promise<BotChannelView> {
  const record = state.db.getBotChannel(channelId);
  if (!record) throw new Error(`未找到 Bot 渠道: ${channelId}`);
  record.enabled = true;
  record.updatedAt = now();
  state.db.upsertBotChannel(record);
  await startChannelLoop(state, channelId);
  return buildChannelView(state, record);
}

export async function botChannelDisconnect(
  state: AppState,
  channelId: string,
): Promise<BotChannelView> {
  const record = state.db.getBotChannel(channelId);
  if (!record) throw new Error(`未找到 Bot 渠道: ${channelId}`);
  record.enabled = false;
  record.updatedAt = now();
  state.db.upsertBotChannel(record);
  await stopChannelLoop(state, channelId);
  return buildChannelView(state, record);
}

export async function botChannelUnbind(
  state: AppState,
  channelId: string,
): Promise<BotChannelView> {
  const gateway = gatewayOf(state);
  await stopChannelLoop(state, channelId);
  const record = state.db.getBotChannel(channelId);
  if (!record) throw new Error(`未找到 Bot 渠道: ${channelId}`);
  if (record.credentialRef) {
    state.credentials.deleteSecret(record.credentialRef);
    record.credentialRef = null;
  }
  record.enabled = false;
  record.accountId = null;
  record.ownerPeerId = null;
  record.allowedPeers = [];
  const settings = parseWechatSettings(record);
  settings.getUpdatesBuf = "";
  record.config = settings;
  record.updatedAt = now();
  state.db.upsertBotChannel(record);
  state.db.deleteBotBindingsForChannel(channelId);
  gateway.setRuntimeState(state, channelId, "unbound", null, false);
  state.emit("bot:bindings_changed", {});
  return buildChannelView(state, record);
}

export function botMessageLogs(state: AppState, channelId: string, limit: number): unknown {
  return state.db.listBotMessageLogs(channelId, limit);
}

export function botBindingsList(state: AppState): unknown {
  return state.db.listAllBotBindings();
}

export const botServiceInternals = { buildStatusMessage, handleBridgeEvent };
