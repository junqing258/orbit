import {
  FolderPlus,
  MessageSquarePlus,
  RefreshCw,
  Settings,
  Trash2,
} from "lucide-react";
import { OrbitLogo } from "@/components/OrbitLogo";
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
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--bg-subtle)]">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-[var(--border)] px-3.5 py-3">
        <div className="flex items-center gap-2.5">
          <OrbitLogo className="h-8 w-8 shrink-0" />
          <div>
            <div className="text-sm font-semibold tracking-tight">Orbit</div>
            <div className="text-[11px] text-[var(--fg-muted)]">
              Agent Workbench
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void addWorkspaceFromDialog()}
          title="添加本地项目"
          className="rounded-md p-1.5 text-[var(--fg-muted)] transition hover:bg-[var(--bg-muted)] hover:text-[var(--fg)]"
        >
          <FolderPlus className="h-4 w-4" />
        </button>
      </div>

      {/* Workspaces */}
      <div className="border-b border-[var(--border)] px-2.5 py-2">
        <div className="mb-1.5 px-1.5 text-[11px] font-medium tracking-wide text-[var(--fg-muted)] uppercase">
          项目 ({workspaces.length})
        </div>
        <div className="max-h-36 space-y-0.5 overflow-y-auto">
          {workspaces.length === 0 ? (
            <button
              type="button"
              onClick={() => void addWorkspaceFromDialog()}
              className="w-full rounded-md border border-dashed border-[var(--border)] px-2.5 py-2 text-left text-xs text-[var(--fg-muted)] transition hover:border-indigo-500/50 hover:text-[var(--fg)]"
            >
              + 添加本地项目目录
            </button>
          ) : (
            workspaces.map((ws) => {
              const active = ws.id === activeWorkspaceId;
              return (
                <div
                  key={ws.id}
                  className={cn(
                    "group flex items-center justify-between rounded-md px-2 py-1.5 text-xs transition",
                    active
                      ? "bg-indigo-500/15 font-medium text-indigo-400"
                      : "text-[var(--fg)] hover:bg-[var(--bg-muted)]",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => selectWorkspace(ws.id)}
                    className="flex-1 truncate text-left"
                    title={ws.rootPath}
                  >
                    {ws.name}
                  </button>
                  <button
                    type="button"
                    onClick={() => void removeWorkspace(ws.id)}
                    title="移除项目索引（不删除本地文件）"
                    className="ml-1 hidden rounded p-0.5 text-[var(--fg-muted)] hover:text-rose-400 group-hover:block"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Sessions */}
      <div className="flex flex-1 flex-col overflow-hidden px-2.5 py-2">
        <div className="mb-1.5 flex items-center justify-between px-1.5">
          <span className="text-[11px] font-medium tracking-wide text-[var(--fg-muted)] uppercase">
            会话
          </span>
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
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-indigo-400 transition hover:bg-indigo-500/15 disabled:opacity-40"
          >
            <MessageSquarePlus className="h-3.5 w-3.5" />
            新建
          </button>
        </div>

        <div className="flex-1 space-y-0.5 overflow-y-auto">
          {currentSessions.length === 0 ? (
            <div className="px-2 py-4 text-center text-xs text-[var(--fg-muted)]">
              {activeWorkspaceId ? "点击“新建”开始第一个 Codex 会话" : "请先选择或添加项目"}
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
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition",
                    active
                      ? "bg-[var(--bg-muted)] font-medium text-[var(--fg)]"
                      : "text-[var(--fg-muted)] hover:bg-[var(--bg-muted)]/60 hover:text-[var(--fg)]",
                  )}
                >
                  <span
                    className={cn(
                      "h-1.5 w-1.5 shrink-0 rounded-full",
                      sess.status === "running"
                        ? "animate-pulse bg-emerald-400"
                        : sess.status === "waiting_approval"
                          ? "bg-amber-400"
                          : sess.status === "error"
                            ? "bg-rose-400"
                            : "bg-slate-500/60",
                    )}
                  />
                  <span className="flex-1 truncate">{sess.title}</span>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Footer: active provider + settings */}
      <div className="border-t border-[var(--border)] px-3 py-2.5">
        <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-[var(--fg-muted)]">
          <span className="truncate">
            供应商：{activeProvider ? activeProvider.name : "默认环境"}
          </span>
          <button
            type="button"
            onClick={() => void refreshProviders()}
            title="刷新 CC Switch / 供应商配置"
            className="rounded p-1 hover:bg-[var(--bg-muted)] hover:text-[var(--fg)]"
          >
            <RefreshCw className={cn("h-3 w-3", refreshing && "animate-spin")} />
          </button>
        </div>
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          className="flex w-full items-center justify-center gap-1.5 rounded-md border border-[var(--border)] px-2.5 py-1.5 text-xs text-[var(--fg)] transition hover:bg-[var(--bg-muted)]"
        >
          <Settings className="h-3.5 w-3.5" />
          设置与供应商管理
        </button>
      </div>
    </aside>
  );
}
