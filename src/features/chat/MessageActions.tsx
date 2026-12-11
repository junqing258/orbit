import { useEffect, useState } from "react";
import { Check, Copy, GitBranch, LoaderCircle } from "lucide-react";
import type { MessageItem } from "@/lib/ipc/types";
import { useChatStore } from "@/stores/chatStore";
import { useMessageQueueStore } from "@/stores/messageQueueStore";
import { useSessionStore } from "@/stores/sessionStore";

export function MessageActions({ message, text, running = false, alwaysVisible = false }: {
  message: MessageItem;
  text: string;
  running?: boolean;
  alwaysVisible?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [forking, setForking] = useState(false);
  const session = useSessionStore((state) => Object.values(state.sessionsByWorkspace)
    .flat().find((item) => item.id === message.sessionId));
  const dispatching = useMessageQueueStore((state) => Boolean(state.dispatching[message.sessionId]));
  const forkSession = useSessionStore((state) => state.forkSession);
  const setError = useChatStore((state) => state.setError);
  const busy = running || dispatching || session?.status === "running" || session?.status === "waiting_approval";
  const canFork = Boolean(session?.nativeSessionId && (message.taskId || message.content.orbitNativeTurnId));
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const buttonClass = "inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-mute transition-colors hover:bg-soft-cloud hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:cursor-default disabled:opacity-40";
  return (
    <div role="group" aria-label="消息操作" className={alwaysVisible ? "mt-2 flex items-center gap-1" : "pointer-events-none mt-2 flex items-center gap-1 opacity-0 transition-opacity duration-150 group-hover/message:pointer-events-auto group-hover/message:opacity-100 group-focus-within/message:pointer-events-auto group-focus-within/message:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100"}>
      <button type="button" aria-label={copied ? "已复制消息" : "复制消息"} title={copied ? "已复制" : "复制"}
        disabled={!text.trim()} className={buttonClass}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
          } catch {
            setError("复制消息失败，请重试");
          }
        }}>
        {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      </button>
      {message.role === "assistant" && <button type="button" aria-label="新会话建分支"
        title={busy ? "等待当前任务结束后可创建分支" : "保留到本轮结束的上下文，在新会话中继续"}
        disabled={!canFork || busy || forking} className={buttonClass}
        onClick={() => {
          setForking(true);
          void forkSession(message.sessionId, message.id)
            .catch((error: unknown) => setError(`创建分支失败：${String(error)}`))
            .finally(() => setForking(false));
        }}>
        {forking ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <GitBranch className="h-3.5 w-3.5" />}
      </button>}
      {Number.isFinite(message.createdAt) && (
        <time
          dateTime={new Date(message.createdAt).toISOString()}
          title={new Date(message.createdAt).toLocaleString()}
          aria-label="消息时间"
          className="ml-1 whitespace-nowrap text-[11px] tabular-nums text-mute"
        >
          {new Date(message.createdAt).toLocaleString(undefined, {
            year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", hour12: false,
          })}
        </time>
      )}
    </div>
  );
}
