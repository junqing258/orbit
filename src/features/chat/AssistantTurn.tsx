import { memo, useEffect, useId, useMemo, useState } from "react";
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  FilePenLine,
  FileText,
  LoaderCircle,
  Search,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import { MarkdownMessage } from "@/components/markdown/MarkdownMessage";
import type { MessageItem } from "@/lib/ipc/types";
import type { TurnTiming } from "@/stores/messageQueueStore";
import { cn } from "@/lib/utils";
import {
  describeActivity,
  formatElapsed,
  getMessageText,
  isReasoning,
  isResponse,
  splitAssistantTurn,
} from "./messagePresentation";

const activityIcons = {
  reasoning: Brain,
  read: FileText,
  search: Search,
  command: Terminal,
  file: FilePenLine,
  tool: Wrench,
  message: ChevronRight,
};

function ToolActivity({
  item,
  running,
}: {
  item: MessageItem;
  running: boolean;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const activity = describeActivity(item);
  const Icon = activityIcons[activity.kind];
  const busy = running && activity.status === "running";
  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "group flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md py-2 text-left text-[13px] text-steel transition-colors hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring",
          activity.status === "failed" && "text-destructive",
        )}
      >
        {busy ? (
          <LoaderCircle className="h-4 w-4 shrink-0 animate-spin" />
        ) : (
          <Icon className="h-4 w-4 shrink-0" />
        )}
        <span className="min-w-0 flex-1 truncate" title={activity.label}>
          {activity.label}
        </span>
        {activity.status === "failed" && (
          <XCircle aria-label="失败" className="h-3.5 w-3.5 shrink-0" />
        )}
        <ChevronRight
          className={cn(
            "h-3.5 w-3.5 shrink-0 transition-transform",
            open && "rotate-90",
          )}
        />
      </button>
      {open && (
        <div
          id={id}
          className="mb-2 ml-6 min-w-0 rounded-lg bg-surface-code p-3 text-[12px] leading-relaxed text-graphite"
        >
          <div className="mb-2 flex items-center gap-1.5 text-[11px] text-steel">
            {busy ? (
              <LoaderCircle className="h-3 w-3 animate-spin" />
            ) : activity.status === "failed" ? (
              <XCircle className="h-3 w-3" />
            ) : (
              <Check className="h-3 w-3" />
            )}
            {busy
              ? "执行中"
              : activity.status === "failed"
                ? "执行失败"
                : "已完成"}
          </div>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono [overflow-wrap:anywhere]">
            {activity.detail || "暂无详细输出"}
          </pre>
        </div>
      )}
    </div>
  );
}

function ToolGroup({
  messages,
  running,
}: {
  messages: MessageItem[];
  running: boolean;
}) {
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsId = useId();
  return (
    <div>
      <button
        type="button"
        aria-expanded={toolsOpen}
        aria-controls={toolsId}
        onClick={() => setToolsOpen((value) => !value)}
        className="flex max-w-full cursor-pointer items-center gap-2 rounded-md py-1 text-left text-[14px] text-steel hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
      >
        <Wrench className="h-4 w-4 shrink-0" />
        <span>调用了 {messages.length} 个工具</span>
        <ChevronDown
          className={cn(
            "h-3.5 w-3.5 shrink-0 transition-transform",
            !toolsOpen && "-rotate-90",
          )}
        />
      </button>
      {toolsOpen && (
        <div id={toolsId} className="mt-3 ml-2 border-l border-hairline pl-4">
          {messages.map((message) => (
            <ToolActivity key={message.id} item={message} running={running} />
          ))}
        </div>
      )}
    </div>
  );
}

function ProcessDetails({
  messages,
  running,
}: {
  messages: MessageItem[];
  running: boolean;
}) {
  const groups: Array<{ kind: "text" | "tools"; messages: MessageItem[] }> = [];
  for (const message of messages) {
    const kind = isResponse(message) || isReasoning(message) ? "text" : "tools";
    const last = groups.at(-1);
    if (kind === "tools" && last?.kind === "tools") last.messages.push(message);
    else groups.push({ kind, messages: [message] });
  }
  return (
    <div className="space-y-5 pt-5 pb-2">
      {groups.map((group) =>
        group.kind === "text" ? (
          <div key={group.messages[0].id} className="text-graphite">
            {isReasoning(group.messages[0]) && (
              <div className="mb-2 flex items-center gap-2 text-xs text-steel">
                <Brain className="h-3.5 w-3.5" />
                思考摘要
              </div>
            )}
            <MarkdownMessage
              text={getMessageText(group.messages[0])}
              className="text-[14px]"
            />
          </div>
        ) : (
          <ToolGroup
            key={group.messages[0].id}
            messages={group.messages}
            running={running}
          />
        ),
      )}
    </div>
  );
}

interface AssistantTurnProps {
  messages: MessageItem[];
  running: boolean;
  timing?: TurnTiming;
}

function areAssistantTurnPropsEqual(
  prev: AssistantTurnProps,
  next: AssistantTurnProps,
): boolean {
  if (prev.running !== next.running) return false;
  if (
    prev.timing?.startedAt !== next.timing?.startedAt ||
    prev.timing?.completedAt !== next.timing?.completedAt ||
    prev.timing?.status !== next.timing?.status
  ) {
    return false;
  }
  if (prev.messages === next.messages) return true;
  if (prev.messages.length !== next.messages.length) return false;
  for (let i = 0; i < prev.messages.length; i++) {
    if (prev.messages[i] !== next.messages[i]) return false;
  }
  return true;
}

export const AssistantTurn = memo(function AssistantTurn({
  messages,
  running,
  timing,
}: AssistantTurnProps) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  const id = useId();
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  const { process, responses, visibleProcess, startedAt, completedAt } =
    useMemo(() => {
      const split = splitAssistantTurn(messages, running);
      const visible = split.process.filter(
        (message) => !isReasoning(message) || getMessageText(message).trim(),
      );
      const starts = messages
        .map((message) => message.content.orbitStartedAt)
        .filter((time): time is number => typeof time === "number");
      const ends = messages
        .map((message) => message.content.orbitCompletedAt)
        .filter((time): time is number => typeof time === "number");
      const start =
        timing?.startedAt ??
        (starts.length
          ? Math.min(...starts)
          : ends.length
            ? messages[0]?.createdAt
            : undefined);
      const end =
        timing?.completedAt ?? (ends.length ? Math.max(...ends) : undefined);
      return {
        process: split.process,
        responses: split.responses,
        visibleProcess: visible,
        startedAt: start,
        completedAt: end,
      };
    }, [messages, running, timing?.startedAt, timing?.completedAt]);
  const elapsed =
    startedAt != null && (running || completedAt != null)
      ? formatElapsed((running ? now : completedAt!) - startedAt)
      : undefined;
  const label = running
    ? `思考中${elapsed ? ` ${elapsed}` : "…"}`
    : timing?.status === "interrupted"
      ? "已停止"
      : timing?.status === "failed"
        ? "执行失败"
        : elapsed
          ? `用时 ${elapsed}`
          : "已完成";
  const showProcess = process.length > 0 || running || timing != null;
  return (
    <div className="min-w-0 text-charcoal" aria-label="助手消息">
      {showProcess && (
        <div className="mb-7">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen((value) => !value)}
            className="flex cursor-pointer items-center gap-2 rounded-md py-1 text-[14px] text-steel hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            {running && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
            <span>{label}</span>
            <ChevronDown
              className={cn(
                "h-3.5 w-3.5 transition-transform",
                !open && "-rotate-90",
              )}
            />
          </button>
          {open && (
            <div id={id}>
              {visibleProcess.length ? (
                <ProcessDetails messages={visibleProcess} running={running} />
              ) : (
                <p className="pt-4 text-sm text-steel">
                  {running ? "正在等待模型响应…" : "本轮没有可展示的过程记录"}
                </p>
              )}
            </div>
          )}
        </div>
      )}
      <div className="space-y-5">
        {responses.map((message) => (
          <MarkdownMessage key={message.id} text={getMessageText(message)} />
        ))}
      </div>
    </div>
  );
}, areAssistantTurnPropsEqual);
