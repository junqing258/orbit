import { useMemo, useRef, useState } from "react";
import { Archive, ArchiveRestore, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { Session } from "@/lib/ipc/types";
import { useSessionStore } from "@/stores/sessionStore";

export type SessionAction = "rename" | "archive" | "delete";
export interface SessionActionTarget {
  session: Session;
  action: SessionAction;
}
export interface MenuAnchorPoint {
  x: number;
  y: number;
}

function createPointRect(x: number, y: number): DOMRect {
  return {
    x,
    y,
    top: y,
    left: x,
    right: x,
    bottom: y,
    width: 0,
    height: 0,
    toJSON: () => ({ x, y, top: y, left: x, right: x, bottom: y, width: 0, height: 0 }),
  };
}

export function SessionMenu({
  session,
  onAction,
  open: controlledOpen,
  onOpenChange,
  anchorPoint = null,
}: {
  session: Session;
  onAction: (target: SessionActionTarget) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  anchorPoint?: MenuAnchorPoint | null;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = onOpenChange ?? setUncontrolledOpen;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const anchorRef = useMemo(
    () => ({
      current: anchorPoint
        ? {
            getBoundingClientRect: () => createPointRect(anchorPoint.x, anchorPoint.y),
          }
        : {
            getBoundingClientRect: () =>
              triggerRef.current?.getBoundingClientRect() ?? createPointRect(0, 0),
            get contextElement() {
              return triggerRef.current ?? undefined;
            },
          },
    }),
    [anchorPoint],
  );
  const busy = session.status === "running" || session.status === "waiting_approval";
  const actions = [
    { action: "rename" as const, label: "重命名", Icon: Pencil, disabled: false },
    { action: "archive" as const, label: session.isArchived ? "恢复会话" : "归档", Icon: session.isArchived ? ArchiveRestore : Archive, disabled: busy },
    { action: "delete" as const, label: "删除", Icon: Trash2, disabled: busy },
  ];

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor virtualRef={anchorRef} />
      <PopoverTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          aria-label={`会话菜单 ${session.title}`}
          aria-haspopup="menu"
          title="会话菜单"
          className="mr-1.5 flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-steel opacity-0 transition-all hover:bg-soft-cloud hover:text-ink group-hover:opacity-100 group-focus-within:opacity-100 data-[state=open]:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring [@media(hover:none)]:opacity-100"
        >
          <MoreHorizontal className="h-4 w-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        role="menu"
        aria-label={`会话操作 ${session.title}`}
        align="start"
        side="right"
        sideOffset={anchorPoint ? 2 : 8}
        collisionPadding={8}
        className="w-40"
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onKeyDown={(event) => {
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
            : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        }}
      >
        {actions.map(({ action, label, Icon, disabled }) => (
          <button
            key={action}
            type="button"
            role="menuitem"
            disabled={disabled}
            title={disabled ? "请先停止当前执行" : undefined}
            onClick={() => {
              setOpen(false);
              onAction({ session, action });
            }}
            className={`flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] outline-none hover:bg-soft-cloud focus:bg-soft-cloud disabled:cursor-not-allowed disabled:opacity-40 ${action === "delete" ? "text-destructive" : "text-ink"}`}
          >
            <Icon className="h-3.5 w-3.5" />
            {label}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

// Kept outside the virtualized rows so scrolling cannot unmount an active dialog.
export function SessionActionDialog({ target, onClose }: {
  target: SessionActionTarget;
  onClose: () => void;
}) {
  const { session, action } = target;
  const [title, setTitle] = useState(session.title);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const restoring = action === "archive" && session.isArchived;
  const label = action === "rename" ? "重命名会话" : action === "delete" ? "删除会话" : restoring ? "恢复会话" : "归档会话";

  async function submit() {
    if (pending || (action === "rename" && !title.trim())) return;
    setPending(true);
    setError(null);
    try {
      const store = useSessionStore.getState();
      if (action === "rename") await store.renameSession(session.id, title);
      else if (action === "delete") await store.deleteSession(session.workspaceId, session.id);
      else await store.archiveSession(session.workspaceId, session.id, !session.isArchived);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
      <DialogContent className="max-w-sm" onOpenAutoFocus={(event) => {
        if (action !== "rename") {
          event.preventDefault();
          document.getElementById("session-action-cancel")?.focus();
        }
      }}>
        <DialogHeader>
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>
            {action === "rename" ? "为会话设置一个新名称。"
              : action === "delete" ? `确定删除「${session.title}」？会话和本地聊天记录将被永久删除，无法恢复。`
                : restoring ? `将「${session.title}」恢复到会话列表。`
                  : `将「${session.title}」移至已归档，聊天记录会保留，可随时恢复。`}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          {action === "rename" && (
            <Input aria-label="会话名称" value={title} disabled={pending} onChange={(event) => setTitle(event.target.value)} onFocus={(event) => event.target.select()} />
          )}
          {error && <p role="alert" className="mt-3 text-xs text-destructive">{error}</p>}
          <div className="mt-5 flex justify-end gap-2">
            <Button id="session-action-cancel" type="button" variant="outline" disabled={pending} onClick={onClose}>取消</Button>
            <Button type="submit" variant={action === "delete" ? "destructive" : "default"} disabled={pending || (action === "rename" && !title.trim())}>
              {pending ? "处理中…" : action === "rename" ? "保存" : label}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
