import { useState } from "react";
import { Check, ListOrdered, LoaderCircle, Pause, Pencil, Play, X } from "lucide-react";
import { useMessageQueueStore } from "@/stores/messageQueueStore";
import { cn } from "@/lib/utils";

export function MessageQueue({ sessionId }: { sessionId: string }) {
  const { queues, paused, dispatching, edit, remove, pause, resume } = useMessageQueueStore();
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const queue = queues[sessionId] ?? [];
  if (!queue.length) return null;
  const buttonClass = "flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-steel transition-colors hover:bg-soft-cloud hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:pointer-events-none disabled:opacity-40";
  return (
    <section aria-label="待发送消息队列" className="pointer-events-auto mb-2 overflow-hidden rounded-[18px] border border-hairline bg-surface-input shadow-lift">
      <div className="flex items-center gap-2 px-4 pt-2.5 pb-1.5 text-[12px] text-steel">
        <ListOrdered className="h-3.5 w-3.5" />
        <span className="flex-1">{paused[sessionId] ? "队列已暂停" : "待发送"} · {queue.length}</span>
        <button type="button" onClick={() => paused[sessionId] ? void resume(sessionId) : pause(sessionId)} className="flex cursor-pointer items-center gap-1.5 rounded-full px-2 py-1 text-[11px] hover:bg-soft-cloud hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring">
          {paused[sessionId] ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}{paused[sessionId] ? "继续队列" : "暂停队列"}
        </button>
      </div>
      <ol className="max-h-44 overflow-y-auto px-3 pb-2">
        {queue.map((message, index) => {
          const sending = dispatching[sessionId]?.id === message.id;
          const isEditing = editing === message.id;
          return <li key={message.id} className="flex min-w-0 items-start gap-2 rounded-lg px-1 py-1.5 text-[13px]">
            <span className="flex h-7 w-5 shrink-0 items-center justify-center text-[11px] text-steel">{sending ? <LoaderCircle className="h-3 w-3 animate-spin" /> : index + 1}</span>
            {isEditing ? <form className="min-w-0 flex-1" onSubmit={event => { event.preventDefault(); edit(sessionId, message.id, draft); setEditing(null); }}>
              <textarea aria-label="编辑排队消息" autoFocus value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={event => { if (event.key === "Escape") setEditing(null); }} rows={2} className="w-full resize-y rounded-lg border border-hairline bg-surface-chat p-2 leading-relaxed text-ink focus:outline-none focus:ring-1 focus:ring-focus-ring" />
              <div className="flex justify-end gap-1"><button type="button" aria-label="取消编辑" onClick={() => setEditing(null)} className={buttonClass}><X className="h-3.5 w-3.5" /></button><button type="submit" aria-label="保存排队消息" disabled={!draft.trim()} className={buttonClass}><Check className="h-3.5 w-3.5" /></button></div>
            </form> : <p className={cn("min-w-0 flex-1 self-center break-words leading-relaxed text-graphite [overflow-wrap:anywhere]", !sending && "line-clamp-2")}>{message.prompt}</p>}
            {!isEditing && <div className="flex shrink-0"><button type="button" aria-label={`编辑排队消息 ${index + 1}`} disabled={sending} onClick={() => { setEditing(message.id); setDraft(message.prompt); }} className={buttonClass}><Pencil className="h-3.5 w-3.5" /></button><button type="button" aria-label={`移除排队消息 ${index + 1}`} disabled={sending} onClick={() => remove(sessionId, message.id)} className={buttonClass}><X className="h-3.5 w-3.5" /></button></div>}
          </li>;
        })}
      </ol>
      <p className="border-t border-hairline px-4 py-2 text-[11px] text-steel">{paused[sessionId] ? "继续后将按顺序发送" : "当前回复结束后按顺序发送"}</p>
    </section>
  );
}
