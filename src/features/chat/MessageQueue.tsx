import { useState } from "react";
import { menuSurfaceClass } from "@/components/ui/menu-styles";
import {
  Check,
  ArrowUp,
  ListOrdered,
  LoaderCircle,
  Paperclip,
  Pause,
  Pencil,
  Play,
  X,
} from "lucide-react";
import { useMessageQueueStore } from "@/stores/messageQueueStore";

export function MessageQueue({ sessionId }: { sessionId: string }) {
  const {
    queues,
    paused,
    dispatching,
    immediateSends,
    sendNow,
    edit,
    remove,
    pause,
    resume,
  } = useMessageQueueStore();
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [resumeAfterEdit, setResumeAfterEdit] = useState(false);
  const queue = (queues[sessionId] ?? []).filter(
    (message) => message.id !== dispatching[sessionId]?.id,
  );
  if (!queue.length) return null;
  const buttonClass =
    "flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-steel transition-colors hover:bg-soft-cloud hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:pointer-events-none disabled:opacity-40";
  return (
    <section
      aria-label="待发送消息队列"
      className={`${menuSurfaceClass} pointer-events-auto mb-2 flex max-h-[min(18rem,36dvh)] min-h-0 min-w-0 flex-col overflow-hidden`}
    >
      <div className="flex shrink-0 items-center gap-1.5 px-2 py-1 text-[12px] text-steel">
        <ListOrdered className="h-3.5 w-3.5" />
        <span className="flex-1">
          {immediateSends[sessionId]
            ? "立即发送中"
            : paused[sessionId]
              ? "队列已暂停"
              : "待发送"}{" "}
          · {queue.length}
        </span>
        <button
          type="button"
          disabled={editing !== null || Boolean(immediateSends[sessionId])}
          onClick={() =>
            paused[sessionId] ? void resume(sessionId) : pause(sessionId)
          }
          className="flex h-6 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11px] hover:bg-soft-cloud hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:opacity-40"
        >
          {paused[sessionId] ? (
            <Play className="h-3 w-3" />
          ) : (
            <Pause className="h-3 w-3" />
          )}
          {paused[sessionId] ? "继续队列" : "暂停队列"}
        </button>
      </div>
      <ol className="min-h-0 overflow-x-hidden overflow-y-auto overscroll-contain px-1 pb-1">
        {queue.map((message, index) => {
          const isEditing = editing === message.id;
          const sendingNow = immediateSends[sessionId]?.id === message.id;
          return (
            <li
              key={message.id}
              className="flex min-w-0 items-start gap-1.5 rounded-[6px] px-1 py-1 text-xs"
            >
              <span className="flex h-6 w-4 shrink-0 items-center justify-center text-[11px] text-steel">
                {index + 1}
              </span>
              {isEditing ? (
                <form
                  className="min-w-0 flex-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    edit(sessionId, message.id, draft);
                    setEditing(null);
                    if (resumeAfterEdit) void resume(sessionId);
                  }}
                >
                  <textarea
                    aria-label="编辑排队消息"
                    autoFocus
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        setEditing(null);
                        if (resumeAfterEdit) void resume(sessionId);
                      }
                    }}
                    rows={2}
                    className="w-full resize-y rounded-[6px] border border-hairline bg-surface-chat px-2 py-1 leading-5 text-ink focus:outline-none focus:ring-1 focus:ring-focus-ring"
                  />
                  <div className="flex justify-end gap-1">
                    <button
                      type="button"
                      aria-label="取消编辑"
                      onClick={() => {
                        setEditing(null);
                        if (resumeAfterEdit) void resume(sessionId);
                      }}
                      className={buttonClass}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="submit"
                      aria-label="保存排队消息"
                      disabled={!draft.trim()}
                      className={buttonClass}
                    >
                      <Check className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </form>
              ) : (
                <div className="min-w-0 flex-1 self-center">
                  {message.prompt && (
                    <p className="line-clamp-2 break-words leading-[18px] text-graphite [overflow-wrap:anywhere]">
                      {message.prompt}
                    </p>
                  )}
                  {message.attachments && message.attachments.length > 0 && (
                    <div className="mt-0.5 flex items-center gap-1 text-[11px] text-steel">
                      <Paperclip className="h-3 w-3 shrink-0" />
                      <span className="truncate">
                        {message.attachments.map((a) => a.name).join("、")}
                      </span>
                    </div>
                  )}
                </div>
              )}
              {!isEditing && (
                <div className="flex shrink-0">
                  <button
                    type="button"
                    aria-label={`立即发送排队消息 ${index + 1}`}
                    title="立即发送（停止当前回复后发送）"
                    disabled={
                      editing !== null || Boolean(immediateSends[sessionId])
                    }
                    onClick={() => void sendNow(sessionId, message.id)}
                    className={buttonClass}
                  >
                    {sendingNow ? (
                      <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ArrowUp className="h-3.5 w-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label={`编辑排队消息 ${index + 1}`}
                    disabled={
                      editing !== null || Boolean(immediateSends[sessionId])
                    }
                    onClick={() => {
                      setResumeAfterEdit(!paused[sessionId]);
                      pause(sessionId);
                      setEditing(message.id);
                      setDraft(message.prompt);
                    }}
                    className={buttonClass}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={`移除排队消息 ${index + 1}`}
                    disabled={sendingNow}
                    onClick={() => remove(sessionId, message.id)}
                    className={buttonClass}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ol>
      <p className="shrink-0 border-t border-hairline px-2 py-1 text-[11px] text-steel">
        {immediateSends[sessionId]
          ? "正在准备发送所选消息…"
          : paused[sessionId]
            ? "继续后将按顺序发送"
            : "当前回复结束后按顺序发送"}
      </p>
    </section>
  );
}
