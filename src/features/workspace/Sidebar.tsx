import {
  Folder,
  FolderPlus,
  MessageSquare,
  RefreshCw,
  Settings,
  SquarePen,
  Trash2,
} from "lucide-react";
import { OrbitLogo } from "@/components/OrbitLogo";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { useProviderStore } from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { useUiStore } from "@/stores/uiStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

export function Sidebar() {
  const {
    workspaces,
    activeWorkspaceId,
    addWorkspaceFromDialog,
    selectWorkspace,
    removeWorkspace,
  } = useWorkspaceStore();
  const {
    sessionsByWorkspace,
    activeSessionId,
    createSession,
    selectSession,
  } = useSessionStore();
  const { defaultProviderId, providers, refreshProviders, refreshing } =
    useProviderStore();
  const { setSettingsOpen } = useUiStore();

  const activeProvider = providers.find((p) => p.id === defaultProviderId);
  const currentSessions = activeWorkspaceId
    ? (sessionsByWorkspace[activeWorkspaceId] ?? [])
    : [];

  return (
    <aside className="flex h-full w-[248px] shrink-0 flex-col border-r border-hairline bg-surface-sidebar">
      {/* Integrated macOS Traffic-Light Drag Region — aligned with 52px top header row */}
      <div
        data-tauri-drag-region
        className="titlebar-drag flex h-[var(--workbench-header-height)] shrink-0 items-center justify-end px-3"
      />

      {/* Brand Lockup */}
      <div className="flex items-center justify-between px-4 pt-0.5 pb-3">
        <div className="flex min-w-0 items-center gap-2">
          <OrbitLogo className="h-7 w-7 shrink-0" />
          <span className="text-[15px] font-semibold tracking-[-0.02em] text-ink">
            Orbit
          </span>
          <Badge
            variant="outline"
            className="px-1.5 py-0 text-[9px] font-medium uppercase tracking-wider text-steel"
          >
            Codex
          </Badge>
        </div>

        <button
          type="button"
          onClick={() => void addWorkspaceFromDialog()}
          title="添加本地项目"
          aria-label="添加本地项目"
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-graphite transition-colors hover:bg-canvas/75 hover:text-ink"
        >
          <FolderPlus className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Primary Action Shortcut */}
      <div className="px-3 pb-2">
        <button
          type="button"
          disabled={!activeWorkspaceId}
          onClick={() => {
            if (activeWorkspaceId) {
              void createSession(activeWorkspaceId, {
                providerId: defaultProviderId,
              });
            }
          }}
          className="flex w-full cursor-pointer items-center gap-2.5 rounded-full px-3 py-2 text-[13px] font-medium text-charcoal transition-colors hover:bg-canvas/75 hover:text-ink disabled:cursor-not-allowed disabled:opacity-45"
        >
          <SquarePen className="h-4 w-4 text-graphite" />
          <span>新建会话</span>
        </button>
      </div>

      {/* Workspaces Section */}
      <div className="px-4 pt-2 pb-1.5">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-medium text-steel">
            本地项目 ({workspaces.length})
          </span>
        </div>
      </div>

      <div className="max-h-40 space-y-0.5 overflow-y-auto px-3 py-0.5">
        {workspaces.length === 0 ? (
          <button
            type="button"
            onClick={() => void addWorkspaceFromDialog()}
            className="flex w-full cursor-pointer items-center gap-2 rounded-full border border-dashed border-hairline bg-canvas/50 px-3 py-2 text-left text-xs text-steel transition-colors hover:border-ink/40 hover:bg-canvas hover:text-ink"
          >
            <FolderPlus className="h-3.5 w-3.5 shrink-0" />
            <span>添加本地项目目录</span>
          </button>
        ) : (
          workspaces.map((ws) => {
            const active = ws.id === activeWorkspaceId;
            return (
              <div
                key={ws.id}
                className={cn(
                  "group flex w-full items-center gap-1 rounded-full pr-1.5 transition-colors duration-150",
                  active
                    ? "bg-canvas font-medium text-ink shadow-lift"
                    : "text-charcoal hover:bg-canvas/60 hover:text-ink",
                )}
              >
                <button
                  type="button"
                  onClick={() => selectWorkspace(ws.id)}
                  title={ws.rootPath}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 px-3 py-1.5 text-left text-[13px]"
                >
                  <Folder
                    className={cn(
                      "h-3.5 w-3.5 shrink-0",
                      active ? "text-ink" : "text-steel",
                    )}
                  />
                  <span className="truncate">{ws.name}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void removeWorkspace(ws.id)}
                  title="移除项目索引（不删除本地文件）"
                  aria-label={`移除项目 ${ws.name}`}
                  className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-steel opacity-0 transition-all hover:bg-soft-cloud hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            );
          })
        )}
      </div>

      {/* Sessions Section */}
      <div className="px-4 pt-4 pb-1.5">
        <span className="text-[11px] font-medium text-steel">
          会话列表 ({currentSessions.length})
        </span>
      </div>

      <nav className="flex-1 space-y-0.5 overflow-y-auto px-3 py-0.5">
        {currentSessions.length === 0 ? (
          <div className="rounded-2xl border border-hairline bg-canvas/50 px-3.5 py-4 text-center text-[11.5px] leading-relaxed text-steel">
            {activeWorkspaceId
              ? "点击上方「新建会话」开始 Codex 协作"
              : "请先选择或添加本地项目"}
          </div>
        ) : (
          currentSessions.map((sess) => {
            const active = sess.id === activeSessionId;
            return (
              <button
                key={sess.id}
                type="button"
                onClick={() => selectSession(sess.id)}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2.5 rounded-full px-3 py-2 text-left text-[13px] transition-colors duration-150",
                  active
                    ? "bg-canvas font-medium text-ink shadow-lift"
                    : "text-charcoal hover:bg-canvas/60 hover:text-ink",
                )}
              >
                <MessageSquare
                  className={cn(
                    "h-3.5 w-3.5 shrink-0",
                    active ? "text-ink" : "text-steel",
                  )}
                />
                <span className="min-w-0 flex-1 truncate">{sess.title}</span>
                <span
                  className={cn(
                    "h-1.5 w-1.5 shrink-0 rounded-full",
                    sess.status === "running"
                      ? "animate-pulse bg-ink"
                      : sess.status === "waiting_approval"
                        ? "bg-accent-ember"
                        : sess.status === "error"
                          ? "bg-destructive"
                          : "bg-steel/50",
                  )}
                />
              </button>
            );
          })
        )}
      </nav>

      {/* Compact Provider Status Card + Preferences Footer (aligned with Nexo) */}
      <div className="mt-auto space-y-2.5 px-3 pt-2 pb-3">
        <div className="rounded-2xl border border-hairline bg-canvas px-3.5 py-2.5 text-[11px] shadow-lift">
          <div className="flex items-center justify-between gap-2 py-0.5 text-steel">
            <span>当前供应商</span>
            <button
              type="button"
              onClick={() => void refreshProviders()}
              title="刷新 CC Switch / 供应商配置"
              aria-label="刷新供应商配置"
              className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full text-steel transition-colors hover:bg-soft-cloud hover:text-ink"
            >
              <RefreshCw
                className={cn("h-3 w-3", refreshing && "animate-spin")}
              />
            </button>
          </div>
          <div className="mt-0.5 flex items-center justify-between gap-2 py-0.5">
            <span className="truncate font-medium text-ink">
              {activeProvider ? activeProvider.name : "默认环境"}
            </span>
            <span className="shrink-0 font-mono text-[10px] text-steel tabular-nums">
              {providers.length} 可用
            </span>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          className="group flex w-full cursor-pointer items-center justify-between gap-2.5 rounded-full px-2 py-1.5 text-left transition-colors hover:bg-canvas/75"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-[12px] font-semibold text-primary-foreground">
              O
            </span>
            <div className="min-w-0">
              <div className="truncate text-[12.5px] font-medium leading-tight text-ink">
                偏好设置
              </div>
              <div className="truncate text-[11px] leading-tight text-steel">
                {activeProvider
                  ? activeProvider.source === "ccswitch"
                    ? "CC Switch 同步"
                    : "自定义供应商"
                  : "本地默认配置"}
              </div>
            </div>
          </div>
          <Settings className="mr-1 h-4 w-4 shrink-0 text-steel transition-colors group-hover:text-ink" />
        </button>
      </div>
    </aside>
  );
}
