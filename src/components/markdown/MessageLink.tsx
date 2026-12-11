import { useEffect, useId, useState, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { ipc, isTauriRuntime } from "@/lib/ipc/client";
import { messageLinkTarget } from "@/lib/messageLinks";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { MessageLinkMenu } from "./MessageLinkMenu";

export function MessageLink({ href = "", children }: { href?: string; children?: ReactNode }) {
  const [feedback, setFeedback] = useState<{ message: string; error: boolean } | null>(null);
  const [showHint, setShowHint] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const tipId = useId();
  const target = messageLinkTarget(href);
  useEffect(() => {
    if (!feedback) return;
    const timeout = window.setTimeout(() => {
      setFeedback(null);
      setShowHint(false);
    }, 4000);
    return () => window.clearTimeout(timeout);
  }, [feedback]);
  if (!target) return <span>{children}</span>;
  const hint = target.kind === "file" ? `点击打开文件或文件夹：${target.value}`
    : target.kind === "web" ? `在浏览器中打开：${target.value}` : null;
  const open = !menuOpen && Boolean(feedback || (showHint && hint));
  return (
    <Popover open={open} onOpenChange={(value) => {
      if (!value) { setFeedback(null); setShowHint(false); }
    }}>
      <MessageLinkMenu
        target={target}
        onOpenChange={(value) => {
          setMenuOpen(value);
          setShowHint(false);
          setFeedback(null);
        }}
        onFeedback={(message, error) => setFeedback({ message, error })}
      >
        <PopoverAnchor asChild>
          <a
            href={href}
            target={target.kind === "web" ? "_blank" : undefined}
            rel={target.kind === "web" ? "noopener noreferrer" : undefined}
            aria-describedby={open ? tipId : undefined}
            onMouseEnter={() => setShowHint(true)}
            onMouseLeave={() => setShowHint(false)}
            onFocus={() => setShowHint(true)}
            onBlur={() => setShowHint(false)}
            className="cursor-pointer font-medium text-link no-underline underline-offset-[3px] transition-colors hover:text-link-hover hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring [&_strong]:text-inherit [&_code]:text-inherit [overflow-wrap:anywhere]"
            onClick={(event) => {
              if (target.kind === "anchor" || (target.kind === "web" && !isTauriRuntime())) return;
              event.preventDefault();
              setFeedback(null);
              setShowHint(false);
              void (async () => {
                try {
                  if (target.kind === "web") await openUrl(target.value);
                  else {
                    if (!isTauriRuntime()) throw new Error("请在 Orbit 桌面应用中打开本地文件");
                    await ipc.fileOpen(target.value, useWorkspaceStore.getState().activeWorkspaceId);
                  }
                } catch (err) {
                  setFeedback({ message: `打开失败：${err instanceof Error ? err.message : String(err)}`, error: true });
                }
              })();
            }}
          >
            {children}
          </a>
        </PopoverAnchor>
      </MessageLinkMenu>
      <PopoverContent
        id={tipId}
        role="tooltip"
        side="top"
        sideOffset={6}
        className="pointer-events-none max-w-[min(360px,calc(100vw-24px))] break-words rounded-lg px-3 py-2 text-xs leading-relaxed [overflow-wrap:anywhere]"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        {feedback ? <span role={feedback.error ? "alert" : "status"} className={feedback.error ? "text-destructive" : undefined}>{feedback.message}</span> : hint}
      </PopoverContent>
    </Popover>
  );
}
