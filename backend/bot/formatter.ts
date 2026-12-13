import type { ApprovalRequestPayload, MessageItem } from "../types";

export const DEFAULT_WECHAT_CHUNK_CHARS = 2400;

function extractTextField(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const object = value as Record<string, unknown>;
  if (typeof object.text === "string") return object.text;
  if (Array.isArray(object.content)) {
    let buffer = "";
    for (const part of object.content) {
      if (part && typeof part === "object") {
        const text = (part as Record<string, unknown>).text;
        if (typeof text === "string") buffer += text;
      }
    }
    if (buffer.length > 0) return buffer;
  }
  return null;
}

/** Extracts the most useful assistant final text for a given task. */
export function extractTaskReplyText(
  messages: MessageItem[],
  taskId: string,
): string | null {
  const finalAnswers: string[] = [];
  const fallbackParts: string[] = [];
  for (const message of messages) {
    if (message.taskId !== taskId) continue;
    if (message.role !== "assistant") continue;
    if (message.msgType !== "text" && message.msgType !== "agentMessage") continue;
    const text = extractTextField(message.content);
    if (!text) continue;
    const trimmed = text.trim();
    if (!trimmed) continue;
    const content = message.content as Record<string, unknown> | null;
    if (content && content.phase === "final_answer") finalAnswers.push(trimmed);
    else fallbackParts.push(trimmed);
  }
  if (finalAnswers.length > 0) return finalAnswers.join("\n\n");
  if (fallbackParts.length > 0) return fallbackParts.join("\n\n");
  return null;
}

/** Cleans Markdown constructs that read poorly in plain-text WeChat bubbles. */
export function formatForWechat(markdown: string): string {
  const lines: string[] = [];
  let inCodeBlock = false;
  for (const rawLine of markdown.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```")) {
      inCodeBlock = !inCodeBlock;
      lines.push(rawLine);
      continue;
    }
    if (inCodeBlock) {
      lines.push(rawLine);
      continue;
    }
    const stripped = trimmed.replace(/^#+/, "");
    if (stripped.length < trimmed.length && stripped.startsWith(" ")) {
      const heading = stripped.trim();
      if (heading) {
        lines.push(`【${heading}】`);
        continue;
      }
    }
    lines.push(rawLine);
  }
  return lines.join("\n").trim();
}

/** Splits long text into WeChat-friendly chunks, balancing fenced code blocks. */
export function splitForWechat(text: string, maxChars: number): string[] {
  const limit = Math.max(maxChars, 200);
  const cleaned = formatForWechat(text);
  let count = 0;
  for (const _ of cleaned) count += 1;
  if (count <= limit) return [cleaned];

  const rawChunks: string[] = [];
  let current = "";
  let currentLength = 0;
  let openFence: string | null = null;
  const budget = Math.max(0, limit - 32);

  const appendCurrent = () => {
    rawChunks.push(current.trimEnd());
    current = "";
    currentLength = 0;
    if (openFence) {
      current = `${openFence}\n`;
      currentLength = [...openFence].length + 1;
    }
  };

  for (const line of cleaned.split("\n")) {
    const lineLength = [...line].length + 1;
    const isFence = line.trim().startsWith("```");
    if (currentLength + lineLength > budget && current.length > 0) {
      if (openFence) current += "\n```";
      appendCurrent();
    }
    if (lineLength > budget) {
      let slice = "";
      let sliceLength = 0;
      for (const ch of line) {
        if (sliceLength >= budget) {
          if (current) current += "\n";
          current += slice;
          rawChunks.push(current.trimEnd());
          current = "";
          currentLength = 0;
          slice = "";
          sliceLength = 0;
        }
        slice += ch;
        sliceLength += 1;
      }
      if (slice) {
        if (current) {
          current += "\n";
          currentLength += 1;
        }
        current += slice;
        currentLength += sliceLength;
      }
    } else {
      if (current) {
        current += "\n";
        currentLength += 1;
      }
      current += line;
      currentLength += [...line].length;
    }
    if (isFence) {
      openFence = openFence ? null : line.trim();
    }
  }
  if (current.trim()) rawChunks.push(current.trimEnd());
  if (rawChunks.length <= 1) return rawChunks;
  return rawChunks.map(
    (chunk, index) => `${chunk}\n\n[${index + 1}/${rawChunks.length}]`,
  );
}

export function formatApprovalPrompt(
  request: ApprovalRequestPayload,
  workspaceName: string,
): string {
  const lines = [
    `⚠️ Orbit 待审批请求（项目：${workspaceName}）`,
    `类型：${request.kind}`,
    `内容：${request.summary}`,
  ];
  const detail = request.detail as Record<string, unknown> | null;
  const command = detail?.command;
  if (typeof command === "string" && command && !request.summary.includes(command)) {
    lines.push(`命令：${command}`);
  }
  lines.push("");
  lines.push("回复「允许」单次放行、「本会话允许」持续放行，或回复「拒绝」拦截。");
  return lines.join("\n");
}
