import type { Page } from "@playwright/test";
import type { RequestRouteDiagnostic } from "../../src/lib/ipc/types";

export interface E2ESeedOptions {
  requestRoutes?: RequestRouteDiagnostic[];
  sessionToolReply?: string;
  initialSessionStatus?: "idle" | "running" | "waiting_approval";
  /** Number of historical messages to pre-populate into the initial session (for virtual list testing). */
  seedMessageCount?: number;
  /** Directory returned when clicking "添加本地项目". */
  nextPickedDirectory?: string;
  /** Files returned when clicking "+" to attach files. */
  nextPickedFiles?: string[];
  /** Artificial latency (ms) before agent_send_turn resolves. */
  sendTurnDelayMs?: number;
}

/**
 * Installs a faithful Tauri v2 IPC runtime (`__TAURI_INTERNALS__`) inside the page
 * before the app boots, backed by an in-memory Orbit backend state machine.
 *
 * Also exposes `window.__ORBIT_E2E__` so Playwright specs can emit asynchronous backend events
 * (`provider:config_refreshed`, `agent:stream_batch`, `agent:approval_requested`, etc.)
 * and assert exact command calls.
 */
export async function installOrbitTauriE2E(
  page: Page,
  options: E2ESeedOptions = {},
) {
  await page.addInitScript((opts: E2ESeedOptions) => {
    let callbackSeq = 1;
    let idSeq = 1;
    const callbacks = new Map<number, (payload: unknown) => void>();
    const eventListeners = new Map<string, Map<number, number>>();

    const now = Date.now();
    const workspaces = [
      {
        id: "ws-orbit",
        name: "orbit",
        rootPath: "/Users/dev/orbit",
        createdAt: now,
        updatedAt: now,
        lastOpenedAt: now,
      },
    ];

    const sessionsByWorkspace: Record<string, Array<Record<string, unknown>>> = {
      "ws-orbit": [
        {
          id: "sess-initial",
          workspaceId: "ws-orbit",
          nativeSessionId: "thread-e2e-1",
          agentType: "codex",
          providerId: "ccswitch:openrouter",
          model: "gpt-5.3-codex",
          reasoningEffort: "medium",
          title: "初始研发会话",
          status: opts.initialSessionStatus ?? "idle",
          isArchived: false,
          createdAt: now,
          updatedAt: now,
        },
      ],
    };

    const messagesBySession: Record<string, Array<Record<string, unknown>>> = {
      "sess-initial": [],
    };

    if (opts.seedMessageCount && opts.seedMessageCount > 0) {
      for (let i = 1; i <= opts.seedMessageCount; i++) {
        messagesBySession["sess-initial"].push({
          id: `seed-msg-${i}`,
          sessionId: "sess-initial",
          taskId: null,
          nativeItemId: `seed-msg-${i}`,
          seq: i,
          role: i % 2 === 0 ? "assistant" : "user",
          msgType: "text",
          content: { text: `历史压测消息 #${i} — 用于验证虚拟滚动性能` },
          createdAt: now + i,
        });
      }
    }

    let providers = [
      {
        id: "ccswitch:openrouter",
        name: "OpenRouter",
        source: "ccswitch",
        agentType: "codex",
        baseUrl: "https://openrouter.ai/api/v1",
        credentialRef: "ccswitch:readonly:openrouter",
        hasCredential: true,
        defaultModel: "gpt-5.3-codex",
        icon: "openrouter",
        iconColor: "#6566F1",
        configVersion: "v1a2b3c",
        enabled: true,
        updatedAt: now,
      },
      {
        id: "ccswitch:relay",
        name: "Backup Relay",
        source: "ccswitch",
        agentType: "codex",
        baseUrl: "https://relay.example.com/v1",
        credentialRef: "ccswitch:readonly:relay",
        hasCredential: true,
        defaultModel: "gpt-5.3-codex",
        configVersion: "v9z8y7x",
        enabled: true,
        updatedAt: now,
      },
    ];

    const settings: Record<string, unknown> = {
      codexPath: null,
      defaultProviderId: "ccswitch:openrouter",
      defaultModel: "gpt-5.3-codex",
      defaultReasoningEffort: "medium",
      approvalPolicy: "on-request",
      sandboxMode: "workspace-write",
      theme: "dark",
    };

    const runtimes = [
      {
        id: "rt-e2e-1",
        agentType: "codex",
        providerId: "ccswitch:openrouter",
        configVersion: "v1a2b3c",
        processId: 42420,
        status: "ready",
        activeTasks: 0,
        createdAt: now,
        lastActiveAt: now,
      },
    ];

    const pendingApprovals = new Map<
      string,
      { sessionId: string; taskId: string }
    >();
    const commandLog: Array<{ cmd: string; args: unknown }> = [];
    const activeTaskIds: Record<string, string> = {};

    function emitEvent(event: string, payload: unknown) {
      const map = eventListeners.get(event);
      if (!map) return;
      for (const [eventId, cbId] of map.entries()) {
        const fn = callbacks.get(cbId);
        if (fn) {
          fn({ event, id: eventId, payload });
        }
      }
    }

    async function handleInvoke(
      cmd: string,
      args: Record<string, unknown> = {},
    ): Promise<unknown> {
      // TEMP-STEP2: 与桌面壳的过渡期命令包装保持一致，第 4 步切换真实后端后删除。
      if (cmd !== "file_open" && cmd !== "file_action" && !cmd.startsWith("plugin:")) {
        args = (args.args as Record<string, unknown> | undefined) ?? {};
      }
      commandLog.push({ cmd, args });

      switch (cmd) {
        case "plugin:opener|open_url":
        case "file_open":
          return null;
        case "file_action":
          if (args.action === "resolve_path") return String(args.path).startsWith("/") ? args.path : `/Users/dev/orbit/${args.path}`;
          if (args.action === "read_text") return "示例文件内容";
          return null;
        case "plugin:event|listen": {
          const eventName = String(args.event);
          const handlerId = Number(args.handler);
          const eventId = callbackSeq++;
          let map = eventListeners.get(eventName);
          if (!map) {
            map = new Map();
            eventListeners.set(eventName, map);
          }
          map.set(eventId, handlerId);
          return eventId;
        }
        case "plugin:event|unlisten": {
          const eventName = String(args.event);
          const eventId = Number(args.eventId);
          eventListeners.get(eventName)?.delete(eventId);
          return null;
        }
        case "plugin:dialog|open": {
          const dialogOpts = (args.options as Record<string, unknown> | undefined) ?? args;
          if (dialogOpts.directory === false) {
            return opts.nextPickedFiles ?? ["/Users/dev/orbit/README.md", "/Users/dev/orbit/preview.png"];
          }
          return opts.nextPickedDirectory ?? "/Users/dev/new-project";
        }
        case "workspace_list":
          return [...workspaces];
        case "workspace_add": {
          const rootPath = String(args.rootPath);
          const name =
            (args.name as string | undefined) ??
            rootPath.split("/").filter(Boolean).pop() ??
            "Workspace";
          const ws = {
            id: `ws-${idSeq++}`,
            name,
            rootPath,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            lastOpenedAt: Date.now(),
          };
          workspaces.unshift(ws);
          sessionsByWorkspace[ws.id] = [];
          return ws;
        }
        case "workspace_rename": {
          const target = workspaces.find((w) => w.id === args.id);
          if (target) {
            target.name = String(args.name).trim();
            target.updatedAt = Date.now();
          }
          return null;
        }
        case "workspace_remove": {
          const idx = workspaces.findIndex((w) => w.id === args.id);
          if (idx >= 0) workspaces.splice(idx, 1);
          return null;
        }
        case "workspace_search_files": {
          const query = String(args.query ?? "").trim().toLowerCase();
          const allFiles = [
            {
              relPath: "src/App.tsx",
              fullPath: "/Users/dev/orbit/src/App.tsx",
              name: "App.tsx",
              kind: "file",
            },
            {
              relPath: "src/features/chat/ChatPane.tsx",
              fullPath: "/Users/dev/orbit/src/features/chat/ChatPane.tsx",
              name: "ChatPane.tsx",
              kind: "file",
            },
            {
              relPath: "src/features/chat/",
              fullPath: "/Users/dev/orbit/src/features/chat",
              name: "chat",
              kind: "directory",
            },
            {
              relPath: "assets/logo.png",
              fullPath: "/Users/dev/orbit/assets/logo.png",
              name: "logo.png",
              kind: "image",
            },
            {
              relPath: "README.md",
              fullPath: "/Users/dev/orbit/README.md",
              name: "README.md",
              kind: "file",
            },
          ];
          if (!query) return allFiles;
          return allFiles.filter(
            (item) =>
              item.relPath.toLowerCase().includes(query) ||
              item.name.toLowerCase().includes(query),
          );
        }
        case "slash_commands_list":
          return [
            {
              name: "git-commit",
              description: "根据暂存变更生成 Conventional Commit 信息",
              argumentHint: "optional context",
              kind: "prompt",
              source: "user_prompt",
              path: "/Users/dev/.codex/prompts/git-commit.md",
              body: "请生成提交信息，补充上下文：$ARGUMENTS",
            },
            {
              name: "code-review",
              description: "深度代码审查技能",
              argumentHint: null,
              kind: "skill",
              source: "project_skill",
              path: "/Users/dev/orbit/.codex/skills/code-review/SKILL.md",
              body: null,
            },
          ];
        case "session_list": {
          const wsId = String(args.workspaceId);
          return (sessionsByWorkspace[wsId] ?? []).filter((session) => args.includeArchived || !session.isArchived);
        }
        case "session_rename": {
          const session = Object.values(sessionsByWorkspace).flat().find((s) => s.id === args.sessionId);
          if (!session) throw new Error("未找到会话");
          session.title = String(args.title).trim();
          session.updatedAt = Date.now();
          return { ...session };
        }
        case "session_archive": {
          const session = Object.values(sessionsByWorkspace).flat().find((s) => s.id === args.sessionId);
          if (!session) throw new Error("未找到会话");
          session.isArchived = Boolean(args.archived);
          session.status = args.archived ? "archived" : "idle";
          return null;
        }
        case "session_delete": {
          for (const wsId of Object.keys(sessionsByWorkspace)) {
            sessionsByWorkspace[wsId] = sessionsByWorkspace[wsId].filter((s) => s.id !== args.sessionId);
          }
          delete messagesBySession[String(args.sessionId)];
          return null;
        }
        case "session_create": {
          const wsId = String(args.workspaceId);
          const count = (sessionsByWorkspace[wsId]?.length ?? 0) + 1;
          const sess = {
            id: `sess-${idSeq++}`,
            workspaceId: wsId,
            nativeSessionId: `thread-e2e-${idSeq}`,
            agentType: "codex",
            providerId: (args.providerId as string | null) ?? settings.defaultProviderId,
            model: (args.model as string | null) ?? settings.defaultModel,
            reasoningEffort: "medium",
            title: (args.title as string | undefined) ?? `新会话 #${count}`,
            status: "idle",
            isArchived: false,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          sessionsByWorkspace[wsId] = [sess, ...(sessionsByWorkspace[wsId] ?? [])];
          messagesBySession[sess.id] = [];
          return sess;
        }
        case "session_get_messages": {
          const sid = String(args.sessionId);
          return [...(messagesBySession[sid] ?? [])];
        }
        case "provider_list":
          return {
            providers: [...providers],
            ccswitchStatus: {
              installed: true,
              configDir: "/Users/dev/.cc-switch",
              sourceFormat: "sqlite",
              providerCount: providers.filter((p) => p.source === "ccswitch").length,
              lastError: null,
            },
            defaultProviderId: settings.defaultProviderId,
          };
        case "provider_refresh": {
          providers = providers.map((p) =>
            p.id === "ccswitch:openrouter"
              ? { ...p, configVersion: "v2refreshed" }
              : p,
          );
          const payload = {
            providers: [...providers],
            ccswitchDetected: true,
          };
          emitEvent("provider:config_refreshed", payload);
          return {
            providers: [...providers],
            ccswitchStatus: {
              installed: true,
              configDir: "/Users/dev/.cc-switch",
              sourceFormat: "sqlite",
              providerCount: providers.filter((p) => p.source === "ccswitch").length,
              lastError: null,
            },
            defaultProviderId: settings.defaultProviderId,
          };
        }
        case "provider_set_default": {
          settings.defaultProviderId = args.providerId ?? null;
          return { ...settings };
        }
        case "ccswitch_open":
          return null;
        case "provider_test": {
          return {
            ok: true,
            statusCode: 200,
            latencyMs: 42,
            message: "连接成功 (HTTP 200)",
          };
        }
        case "provider_list_models": {
          const pid = (args.providerId as string | null) ?? null;
          const found = pid ? providers.find((p) => p.id === pid) : undefined;
          const baseModel = found?.defaultModel ?? "gpt-5.3-codex";
          return [
            { id: baseModel, displayName: null, reasoningLevels: [] },
            { id: "gpt-5.4", displayName: null, reasoningLevels: [] },
            { id: "o3", displayName: null, reasoningLevels: [] },
          ];
        }
        case "agent_send_turn": {
          if (opts.sendTurnDelayMs && opts.sendTurnDelayMs > 0) {
            await new Promise((resolve) =>
              setTimeout(resolve, opts.sendTurnDelayMs),
            );
          }
          const input = args.input as {
            sessionId: string;
            prompt: string;
            attachments?: Array<{ path: string; name: string; kind: string }>;
          };
          const sessionId = input.sessionId;
          const prompt = input.prompt;
          const attachments = input.attachments ?? [];
          const taskId = `task-${idSeq++}`;
          activeTaskIds[sessionId] = taskId;
          const itemId = `assistant-item-${idSeq++}`;
          const list = (messagesBySession[sessionId] ??= []);

          const userMessage = {
            id: `user-msg-${idSeq++}`,
            sessionId,
            taskId,
            nativeItemId: null,
            seq: list.length + 1,
            role: "user",
            msgType: "text",
            content:
              attachments.length > 0
                ? { text: prompt, attachments }
                : { text: prompt },
            createdAt: Date.now(),
          };
          list.push(userMessage);
          const session = Object.values(sessionsByWorkspace).flat().find(session => session.id === sessionId);
          if (session && String(session.title).startsWith("新会话") && list.filter(message => message.role === "user").length === 1) {
            session.title = prompt.split("\n").find(line => line.trim())?.trim().replace(/\s+/g, " ").slice(0, 48) ?? "新会话";
            session.updatedAt = Date.now();
            emitEvent("session:title_updated", { sessionId, title: session.title, updatedAt: session.updatedAt });
          }

          if (prompt.includes("[APPROVAL]")) {
            const approvalId = `ap-${idSeq++}`;
            pendingApprovals.set(approvalId, { sessionId, taskId });
            setTimeout(() => {
              emitEvent("agent:approval_requested", {
                approvalId,
                runtimeId: "rt-e2e-1",
                sessionId,
                taskId,
                kind: "item/commandExecution/requestApproval",
                summary: "pnpm test:rust",
                detail: { command: "pnpm test:rust" },
              });
            }, 30);
          } else {
            const chunks = opts.sessionToolReply ? [opts.sessionToolReply] : [
              "### 诊断结果\n\n已分析项目结构，示例修复代码：\n\n",
              "```rust\nfn orbit_ready() -> bool {\n    true\n}\n```\n",
            ];
            let fullText = "";
            chunks.forEach((delta, idx) => {
              setTimeout(() => {
                if (activeTaskIds[sessionId] !== taskId) return;
                fullText += delta;
                emitEvent("agent:stream_batch", [
                  {
                    sessionId,
                    taskId,
                    itemId,
                    kind: "text",
                    delta,
                  },
                ]);
                if (idx === chunks.length - 1) {
                  delete activeTaskIds[sessionId];
                  list.push({
                    id: itemId,
                    sessionId,
                    taskId,
                    nativeItemId: itemId,
                    seq: list.length + 1,
                    role: "assistant",
                    msgType: "text",
                    content: { text: fullText },
                    createdAt: Date.now(),
                  });
                  emitEvent("task:status_changed", {
                    sessionId,
                    taskId,
                    status: "completed",
                    errorMessage: null,
                  });
                }
              }, 25 * (idx + 1));
            });
          }

          return { taskId, runtimeId: "rt-e2e-1", userMessage };
        }
        case "agent_respond_approval": {
          const approvalId = String(args.approvalId);
          const decision = String(args.decision);
          const ctx = pendingApprovals.get(approvalId);
          pendingApprovals.delete(approvalId);
          if (ctx) {
            if (activeTaskIds[ctx.sessionId] !== ctx.taskId) return null;
            delete activeTaskIds[ctx.sessionId];
            const itemId = `approved-item-${idSeq++}`;
            emitEvent("agent:stream_batch", [
              {
                sessionId: ctx.sessionId,
                taskId: ctx.taskId,
                itemId,
                kind: "text",
                delta: `审批已处理：${decision}`,
              },
            ]);
            emitEvent("task:status_changed", {
              sessionId: ctx.sessionId,
              taskId: ctx.taskId,
              status: "completed",
              errorMessage: null,
            });
          }
          return null;
        }
        case "agent_interrupt_turn": {
          const sessionId = String(args.sessionId);
          const taskId = activeTaskIds[sessionId];
          if (!taskId) return { outcome: "already_stopped", taskId: null };
          delete activeTaskIds[sessionId];
          for (const [approvalId, approval] of pendingApprovals) {
            if (approval.sessionId === sessionId) pendingApprovals.delete(approvalId);
          }
          emitEvent("task:status_changed", {
            sessionId,
            taskId,
            status: "interrupted",
            errorMessage: null,
          });
          return { outcome: "requested", taskId };
        }
        case "request_route_list":
          return (opts.requestRoutes ?? []).filter((route) => !args.sessionId || route.sessionId === args.sessionId);
        case "runtime_list":
          return [...runtimes];
        case "diff_workspace_status":
          return [
            { relPath: "src/App.tsx", statusCode: "M" },
            { relPath: "crates/orbit-core/src/lib.rs", statusCode: "M" },
          ];
        case "diff_get_file_hunks":
          return {
            relPath: String(args.relPath),
            changeType: "modified",
            additions: 2,
            deletions: 1,
            hunks: [
              {
                header: "@@ -10,4 +10,5 @@",
                lines: [
                  { kind: "context", oldLine: 10, newLine: 10, content: "export function App() {" },
                  { kind: "delete", oldLine: 11, newLine: null, content: "  const mode = 'legacy';" },
                  { kind: "add", oldLine: null, newLine: 11, content: "  const mode = 'orbit-v2';" },
                  { kind: "add", oldLine: null, newLine: 12, content: "  const fast = true;" },
                ],
              },
            ],
          };
        case "settings_get":
          return { ...settings };
        case "settings_update": {
          Object.assign(settings, args.settings ?? {});
          return { ...settings };
        }
        case "codex_detect":
          return {
            found: true,
            path: "/usr/local/bin/codex",
            version: "codex-cli 0.175.0",
            message: "已检测到可用 Codex CLI",
          };
        case "bot_channel_list":
          return [
            {
              id: "wechat-default",
              channelType: "wechat_ilink",
              name: "微信 Bot（iLink）",
              enabled: false,
              hasCredential: false,
              accountId: null,
              ownerPeerId: null,
              defaultWorkspaceId: workspaces[0]?.id ?? null,
              allowedPeers: [],
              settings: {
                baseUrl: "https://ilinkai.weixin.qq.com",
                getUpdatesBuf: "",
                sendAck: true,
                forwardApprovals: true,
                includePreviewLinks: true,
                autoConnect: true,
              },
              status: "unbound",
              lastError: null,
              lastActiveAt: null,
              updatedAt: Date.now(),
            },
          ];
        case "bot_bindings_list":
          return [];
        case "bot_message_logs":
          return [];
        case "bot_wechat_qr_start":
          return {
            loginSessionId: "qr-mock-1",
            channelId: "wechat-default",
            qrcode: "mock-qr",
            qrcodeUrl: "https://weixin.qq.com/x/mock",
            qrSvg: "<svg xmlns='http://www.w3.org/2000/svg' width='220' height='220'></svg>",
          };
        case "bot_wechat_qr_cancel":
          return null;
        case "bot_channel_update":
        case "bot_channel_connect":
        case "bot_channel_disconnect":
        case "bot_channel_unbind":
          return {
            id: "wechat-default",
            channelType: "wechat_ilink",
            name: "微信 Bot（iLink）",
            enabled: cmd === "bot_channel_connect",
            hasCredential: cmd !== "bot_channel_unbind",
            accountId: null,
            ownerPeerId: null,
            defaultWorkspaceId: workspaces[0]?.id ?? null,
            allowedPeers: [],
            settings: {
              baseUrl: "https://ilinkai.weixin.qq.com",
              getUpdatesBuf: "",
              sendAck: true,
              forwardApprovals: true,
              includePreviewLinks: true,
              autoConnect: true,
            },
            status: cmd === "bot_channel_connect" ? "connected" : "unbound",
            lastError: null,
            lastActiveAt: null,
            updatedAt: Date.now(),
          };
        default:
          throw new Error(`Unhandled E2E mock command: ${cmd}`);
      }
    }

    const w = window as unknown as Record<string, unknown>;
    w.isTauri = true;
    w.__TAURI_INTERNALS__ = {
      invoke: handleInvoke,
      transformCallback: (cb: (payload: unknown) => void) => {
        const id = callbackSeq++;
        callbacks.set(id, cb);
        return id;
      },
      unregisterCallback: (id: number) => {
        callbacks.delete(id);
      },
      convertFileSrc: (filePath: string) => filePath,
    };
    w.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: (event: string, eventId: number) => {
        eventListeners.get(event)?.delete(eventId);
      },
    };
    w.__ORBIT_E2E__ = {
      emitEvent,
      getCommandLog: () => commandLog,
    };
  }, options);
}
