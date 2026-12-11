import type { MessageItem, TurnAttachment } from "@/lib/ipc/types";
import { reasoningText, textParts } from "@/lib/messageContent";

export type TimelineRow =
  | { kind: "user"; id: string; message: MessageItem }
  | {
      kind: "assistant";
      id: string;
      messages: MessageItem[];
      user?: MessageItem;
    };

export function getMessageText(item: MessageItem): string {
  const content = item.content;
  if (isReasoning(item))
    return reasoningText(content);
  if (item.msgType === "commandExecution" || item.msgType === "command") {
    return textParts(content.aggregatedOutput ?? content.text);
  }
  return textParts(content.text) || textParts(content.content);
}

export function isReasoning(item: MessageItem): boolean {
  return item.msgType === "reasoning";
}

export function isResponse(item: MessageItem): boolean {
  return ["text", "agentMessage", "plan"].includes(item.msgType);
}

export interface PendingDispatchMessage {
  id: string;
  prompt: string;
  attachments?: TurnAttachment[];
  startedAt: number;
  existingMessageIds?: Record<string, true>;
}

export function buildTimeline(
  messages: MessageItem[],
  resolveUserRowId?: (message: MessageItem) => string,
): TimelineRow[] {
  const rows: TimelineRow[] = [];
  let user: MessageItem | undefined;
  let userRowId: string | undefined;
  // The send RPC can resolve after its first streamed events.
  const ordered = [...messages].sort(
    (a, b) =>
      a.createdAt - b.createdAt ||
      (a.role === b.role
        ? 0
        : a.role === "user"
          ? -1
          : b.role === "user"
            ? 1
            : 0),
  );
  for (const message of ordered) {
    if (message.role === "user") {
      user = message;
      userRowId = resolveUserRowId ? resolveUserRowId(message) : message.id;
      rows.push({ kind: "user", id: userRowId, message });
    } else {
      const last = rows.at(-1);
      if (last?.kind === "assistant") last.messages.push(message);
      else
        rows.push({
          kind: "assistant",
          id: userRowId ? `${userRowId}:reply` : `${message.id}:reply`,
          messages: [message],
          user,
        });
    }
  }
  return rows;
}

export function buildSessionTimeline(params: {
  sessionId: string | null;
  messages: MessageItem[];
  dispatching?: PendingDispatchMessage;
  timings: Record<string, { startedAt: number } | undefined>;
  messageRowKeys: Record<string, string>;
  isBusy: boolean;
}): TimelineRow[] {
  const {
    sessionId,
    messages: rawMessages,
    dispatching,
    timings,
    messageRowKeys,
    isBusy,
  } = params;
  const sessionMessages = sessionId
    ? rawMessages.filter((item) => item.sessionId === sessionId)
    : rawMessages;

  let persistedDispatchUserId: string | undefined;
  const messages = [...sessionMessages];
  if (sessionId && dispatching) {
    const persistedMatch = sessionMessages.find(
      (item) =>
        item.role === "user" &&
        !dispatching.existingMessageIds?.[item.id] &&
        !timings[item.id] &&
        item.createdAt >= dispatching.startedAt &&
        getMessageText(item) === dispatching.prompt,
    );
    if (persistedMatch) {
      persistedDispatchUserId = persistedMatch.id;
    } else {
      const latestExistingAt = sessionMessages.reduce(
        (max, item) =>
          dispatching.existingMessageIds?.[item.id]
            ? Math.max(max, item.createdAt)
            : max,
        0,
      );
      const createdAt =
        latestExistingAt >= dispatching.startedAt
          ? latestExistingAt + 1
          : dispatching.startedAt;
      messages.push({
        id: dispatching.id,
        sessionId,
        taskId: null,
        nativeItemId: null,
        seq: Number.MAX_SAFE_INTEGER,
        role: "user",
        msgType: "text",
        content: {
          text: dispatching.prompt,
          ...(dispatching.attachments?.length
            ? { attachments: dispatching.attachments }
            : {}),
        },
        createdAt,
      });
    }
  }

  const resolveUserRowId = (message: MessageItem) =>
    message.id === persistedDispatchUserId && dispatching
      ? dispatching.id
      : (messageRowKeys[message.id] ?? message.id);

  const rows = buildTimeline(messages, resolveUserRowId);
  const last = rows.at(-1);
  if (isBusy && (!last || last.kind === "user")) {
    rows.push({
      kind: "assistant",
      id: last ? `${last.id}:reply` : "pending:reply",
      messages: [],
      user: last?.kind === "user" ? last.message : undefined,
    });
  }
  return rows;
}

export function splitAssistantTurn(messages: MessageItem[], running: boolean) {
  const explicitFinal = messages.findIndex(
    (message) => message.content.phase === "final_answer",
  );
  const last = messages.at(-1);
  const final =
    explicitFinal >= 0
      ? explicitFinal
      : last &&
          isResponse(last) &&
          (!running || last.content.phase !== "final_answer")
        ? messages.length - 1
        : -1;
  return {
    process: messages.filter((_, index) => final < 0 || index < final),
    responses: final >= 0 ? messages.slice(final).filter(isResponse) : [],
  };
}

export interface ActivityDescription {
  kind:
    | "reasoning"
    | "read"
    | "search"
    | "command"
    | "file"
    | "tool"
    | "message";
  label: string;
  status: "running" | "completed" | "failed";
  detail: string;
}

export function describeActivity(item: MessageItem): ActivityDescription {
  const content = item.content;
  const state = String(content.status ?? "");
  const failed =
    state === "failed" ||
    state === "declined" ||
    (typeof content.exitCode === "number" && content.exitCode !== 0);
  const status = failed
    ? "failed"
    : ["inProgress", "running", "started"].includes(state)
      ? "running"
      : "completed";
  const text = getMessageText(item);
  if (isReasoning(item))
    return { kind: "reasoning", label: "思考摘要", status, detail: text };
  if (isResponse(item))
    return {
      kind: "message",
      label: text.split("\n")[0] || "进度更新",
      status,
      detail: text,
    };
  if (["command", "commandExecution"].includes(item.msgType)) {
    const actions = Array.isArray(content.commandActions)
      ? (content.commandActions as Record<string, unknown>[])
      : [];
    const read = actions.find((action) => action.type === "read");
    const search = actions.find((action) => action.type === "search");
    const command =
      typeof content.command === "string" ? content.command : "运行命令";
    const label = read
      ? `读取 ${read.path ?? read.name ?? command}`
      : search
        ? `搜索 ${search.query ?? command}`
        : command;
    return {
      kind: read ? "read" : search ? "search" : "command",
      label,
      status,
      detail: [
        command,
        typeof content.cwd === "string" ? `目录：${content.cwd}` : "",
        text,
        typeof content.exitCode === "number"
          ? `退出码：${content.exitCode}`
          : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    };
  }
  if (item.msgType === "fileChange") {
    const changes = Array.isArray(content.changes)
      ? (content.changes as Record<string, unknown>[])
      : [];
    return {
      kind: "file",
      label: `修改文件${changes.length ? ` · ${changes.map((change) => change.path).join("、")}` : ""}`,
      status,
      detail: changes
        .map((change) => `${change.path}\n${change.diff ?? ""}`)
        .join("\n\n"),
    };
  }
  if (item.msgType === "mcpToolCall" || item.msgType === "dynamicToolCall") {
    const label =
      [content.server, content.tool ?? content.toolName]
        .filter(Boolean)
        .join(" · ") || "调用工具";
    const detail = [content.arguments, content.result, content.error]
      .filter((value) => value != null)
      .map((value) =>
        typeof value === "string" ? value : JSON.stringify(value, null, 2),
      )
      .join("\n\n");
    return { kind: "tool", label, status, detail };
  }
  if (item.msgType === "webSearch")
    return {
      kind: "search",
      label: `搜索 ${content.query ?? "网页"}`,
      status,
      detail: text,
    };
  return {
    kind: "tool",
    label: typeof content.title === "string" ? content.title : "工具活动",
    status,
    detail: text || JSON.stringify(content, null, 2),
  };
}

export function formatElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return seconds >= 60
    ? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
    : `${seconds}s`;
}
