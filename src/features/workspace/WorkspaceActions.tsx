import { useState } from "react";
import {
  Archive,
  FolderOpen,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { menuItemClass } from "@/components/ui/menu-styles";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { hasNativeDesktop, ipc } from "@/lib/ipc/client";
import type { Workspace } from "@/lib/ipc/types";
import { cn } from "@/lib/utils";
import { useChatStore } from "@/stores/chatStore";
import { useSessionStore } from "@/stores/sessionStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

export type WorkspaceAction = "rename" | "archive-all" | "remove";

export interface WorkspaceActionTarget {
  workspace: Workspace;
  action: WorkspaceAction;
  archivableCount?: number;
  runningCount?: number;
}

export function WorkspaceMenu({
  workspace,
  pinned,
  archivableCount,
  runningCount,
  open,
  onOpenChange,
  onAction,
}: {
  workspace: Workspace;
  pinned: boolean;
  archivableCount: number;
  runningCount: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAction: (target: WorkspaceActionTarget) => void;
}) {
  const togglePinWorkspace = useWorkspaceStore((s) => s.togglePinWorkspace);

  const handleReveal = () => {
    onOpenChange(false);
    if (!hasNativeDesktop()) return;
    void ipc.fileAction(workspace.rootPath, workspace.id, "reveal").catch((err) => {
      useChatStore
        .getState()
        .setError(err instanceof Error ? err.message : String(err));
    });
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`项目操作 ${workspace.name}`}
          aria-haspopup="menu"
          title="项目操作"
          onClick={(event) => event.stopPropagation()}
          className={cn(
            "flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-steel transition-all hover:bg-soft-cloud hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring",
            open
              ? "opacity-100 bg-soft-cloud text-ink"
              : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100",
          )}
        >
          <MoreHorizontal className="h-3.5 w-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        role="menu"
        aria-label={`项目菜单 ${workspace.name}`}
        align="start"
        side="bottom"
        sideOffset={6}
        collisionPadding={8}
        className="w-44"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const items = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>(
              '[role="menuitem"]:not(:disabled)',
            ),
          );
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? items.length - 1
                : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) %
                  items.length;
          items[next]?.focus();
        }}
      >
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onOpenChange(false);
            togglePinWorkspace(workspace.id);
          }}
          className={`${menuItemClass} cursor-pointer text-ink`}
        >
          {pinned ? (
            <PinOff className="h-3.5 w-3.5 shrink-0 text-graphite" />
          ) : (
            <Pin className="h-3.5 w-3.5 shrink-0 text-graphite" />
          )}
          {pinned ? "取消置顶" : "置顶"}
        </button>
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onOpenChange(false);
            onAction({ workspace, action: "rename" });
          }}
          className={`${menuItemClass} cursor-pointer text-ink`}
        >
          <Pencil className="h-3.5 w-3.5 shrink-0 text-graphite" />
          编辑
        </button>
        <div className="my-1 h-px bg-hairline" role="separator" />
        <button
          type="button"
          role="menuitem"
          onClick={handleReveal}
          className={`${menuItemClass} cursor-pointer text-ink`}
        >
          <FolderOpen className="h-3.5 w-3.5 shrink-0 text-graphite" />
          在 Finder 中显示
        </button>
        <div className="my-1 h-px bg-hairline" role="separator" />
        <button
          type="button"
          role="menuitem"
          disabled={archivableCount === 0}
          title={archivableCount === 0 ? "暂无可归档的会话" : undefined}
          onClick={() => {
            onOpenChange(false);
            onAction({
              workspace,
              action: "archive-all",
              archivableCount,
              runningCount,
            });
          }}
          className={`${menuItemClass} cursor-pointer text-ink`}
        >
          <Archive className="h-3.5 w-3.5 shrink-0 text-graphite" />
          归档聊天
        </button>
        <div className="my-1 h-px bg-hairline" role="separator" />
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onOpenChange(false);
            onAction({ workspace, action: "remove" });
          }}
          className={`${menuItemClass} cursor-pointer text-destructive`}
        >
          <X className="h-3.5 w-3.5 shrink-0" />
          移除项目
        </button>
      </PopoverContent>
    </Popover>
  );
}

// Kept outside virtualized rows so scrolling cannot unmount an active dialog.
export function WorkspaceActionDialog({
  target,
  onClose,
}: {
  target: WorkspaceActionTarget;
  onClose: () => void;
}) {
  const { workspace, action, archivableCount = 0, runningCount = 0 } = target;
  const [name, setName] = useState(workspace.name);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const title =
    action === "rename"
      ? "编辑项目名称"
      : action === "archive-all"
        ? "归档项目聊天"
        : "移除项目";

  const description =
    action === "rename"
      ? "仅修改项目在 Orbit 中的显示名称，不会改动本地目录名。"
      : action === "archive-all"
        ? `将「${workspace.name}」下的 ${archivableCount} 个会话移至已归档，聊天记录会保留，可随时恢复。${
            runningCount > 0 ? `当前有 ${runningCount} 个执行中的会话将保持不变。` : ""
          }`
        : `确定移除项目「${workspace.name}」？仅移除项目索引，不会删除本地目录与文件。`;

  const submitLabel =
    action === "rename"
      ? "保存"
      : action === "archive-all"
        ? "归档聊天"
        : "移除项目";

  async function submit() {
    if (pending || (action === "rename" && !name.trim())) return;
    setPending(true);
    setError(null);
    try {
      if (action === "rename") {
        await useWorkspaceStore.getState().renameWorkspace(workspace.id, name);
      } else if (action === "archive-all") {
        await useSessionStore
          .getState()
          .archiveAllWorkspaceSessions(workspace.id);
      } else {
        await useWorkspaceStore.getState().removeWorkspace(workspace.id);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPending(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent
        className="max-w-sm"
        onOpenAutoFocus={(event) => {
          if (action !== "rename") {
            event.preventDefault();
            document.getElementById("workspace-action-cancel")?.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          {action === "rename" && (
            <Input
              aria-label="项目名称"
              value={name}
              disabled={pending}
              onChange={(event) => setName(event.target.value)}
              onFocus={(event) => event.target.select()}
            />
          )}
          {error && (
            <p role="alert" className="mt-3 text-xs text-destructive">
              {error}
            </p>
          )}
          <div className="mt-5 flex justify-end gap-2">
            <Button
              id="workspace-action-cancel"
              type="button"
              variant="outline"
              disabled={pending}
              onClick={onClose}
            >
              取消
            </Button>
            <Button
              type="submit"
              variant={action === "remove" ? "destructive" : "default"}
              disabled={pending || (action === "rename" && !name.trim())}
            >
              {pending ? "处理中…" : submitLabel}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
