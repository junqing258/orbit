import { menuItemClass, menuSurfaceClass } from "@/components/ui/menu-styles";
import type { ReactElement } from "react";
import * as ContextMenu from "@radix-ui/react-context-menu";
import { ChevronRight } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ipc, isTauriRuntime } from "@/lib/ipc/client";
import type { MessageLinkTarget } from "@/lib/messageLinks";
import { useStaticServerStore } from "@/stores/staticServerStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

const itemClass = `${menuItemClass} cursor-default text-ink`;
const contentClass = `${menuSurfaceClass} z-[60] min-w-44 p-1`;

export function MessageLinkMenu({ target, children, onOpenChange, onFeedback }: {
  target: MessageLinkTarget;
  children: ReactElement;
  onOpenChange: (open: boolean) => void;
  onFeedback: (message: string, error: boolean) => void;
}) {
  if (target.kind === "anchor") return children;
  const file = target.kind === "file";
  const htmlFile = file && /\.html?$/i.test(target.value);
  const desktop = isTauriRuntime();
  const mac = typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent);
  const fileAction = (action: Parameters<typeof ipc.fileAction>[2]) =>
    ipc.fileAction(target.value, useWorkspaceStore.getState().activeWorkspaceId, action);
  function run(action: () => Promise<string | null | void>) {
    void action().then((message) => {
      if (message) onFeedback(message, false);
    }).catch((err) => onFeedback(`操作失败：${err instanceof Error ? err.message : String(err)}`, true));
  }
  async function copyFile(action: "resolve_path" | "read_text", message: string) {
    const value = await fileAction(action);
    if (value === null) throw new Error("无法读取文件");
    await navigator.clipboard.writeText(value);
    return message;
  }
  return (
    <ContextMenu.Root onOpenChange={onOpenChange}>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className={contentClass} collisionPadding={8} onCloseAutoFocus={(event) => event.preventDefault()}>
          {file ? (
            <>
              <ContextMenu.Item className={itemClass} disabled={!desktop} onSelect={() => run(() => ipc.fileOpen(target.value, useWorkspaceStore.getState().activeWorkspaceId))}>打开文件</ContextMenu.Item>
              {htmlFile && (
                <ContextMenu.Item
                  className={itemClass}
                  disabled={!desktop}
                  onSelect={() =>
                    run(async () => {
                      const entry = await useStaticServerStore
                        .getState()
                        .publishPath(
                          target.value,
                          useWorkspaceStore.getState().activeWorkspaceId,
                        );
                      await navigator.clipboard.writeText(entry.url);
                      return `已发布到局域网并复制网址：${entry.url}`;
                    })
                  }
                >
                  发布到局域网并复制网址
                </ContextMenu.Item>
              )}
              <ContextMenu.Item className={itemClass} disabled={!desktop} onSelect={() => run(() => fileAction("vscode"))}>在 VS Code 中打开</ContextMenu.Item>
              <ContextMenu.Sub>
                <ContextMenu.SubTrigger className={itemClass} disabled={!desktop}>
                  打开方式<ChevronRight className="ml-auto h-3.5 w-3.5" />
                </ContextMenu.SubTrigger>
                <ContextMenu.Portal>
                  <ContextMenu.SubContent className={contentClass} sideOffset={4} collisionPadding={8}>
                    <ContextMenu.Item className={itemClass} onSelect={() => run(() => ipc.fileOpen(target.value, useWorkspaceStore.getState().activeWorkspaceId))}>默认应用</ContextMenu.Item>
                    <ContextMenu.Item className={itemClass} onSelect={() => run(() => fileAction("vscode"))}>Visual Studio Code</ContextMenu.Item>
                    <ContextMenu.Item className={itemClass} onSelect={() => run(() => fileAction("choose_app"))}>选择其他应用…</ContextMenu.Item>
                  </ContextMenu.SubContent>
                </ContextMenu.Portal>
              </ContextMenu.Sub>
              <ContextMenu.Separator className="my-1 h-px bg-hairline" />
              <ContextMenu.Item className={itemClass} disabled={!desktop} onSelect={() => run(async () => {
                const saved = await fileAction("save_as");
                return saved ? "文件已另存为" : null;
              })}>另存为…</ContextMenu.Item>
              <ContextMenu.Item className={itemClass} disabled={!desktop} onSelect={() => run(() => copyFile("resolve_path", "已复制路径"))}>复制路径</ContextMenu.Item>
              <ContextMenu.Item className={itemClass} disabled={!desktop} onSelect={() => run(() => copyFile("read_text", "已复制文件内容"))}>复制文件内容</ContextMenu.Item>
              <ContextMenu.Item className={itemClass} disabled={!desktop} onSelect={() => run(() => fileAction("reveal"))}>{mac ? "在 Finder 中显示" : "在文件管理器中显示"}</ContextMenu.Item>
            </>
          ) : (
            <>
              <ContextMenu.Item className={itemClass} onSelect={() => run(async () => {
                if (desktop) await openUrl(target.value);
                else window.open(target.value, "_blank", "noopener,noreferrer");
              })}>默认浏览器打开</ContextMenu.Item>
              <ContextMenu.Item className={itemClass} onSelect={() => run(async () => {
                await navigator.clipboard.writeText(target.value);
                return "已复制链接";
              })}>复制链接</ContextMenu.Item>
            </>
          )}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
