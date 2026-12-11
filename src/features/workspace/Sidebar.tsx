import { memo, useCallback, useMemo, useRef, useState, type MouseEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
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
import type { Session } from "@/lib/ipc/types";
import { cn } from "@/lib/utils";
import { useProviderStore } from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { useUiStore } from "@/stores/uiStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import {
  SessionActionDialog,
  SessionMenu,
  type MenuAnchorPoint,
  type SessionActionTarget,
} from "./SessionActions";

const EMPTY_SESSIONS: Session[] = [];
const SESSION_ROW_HEIGHT = 38;
const SESSION_VIRTUALIZE_THRESHOLD = 40;

const SessionRow = memo(function SessionRow({
  session,
  active,
  onSelect,
  onAction,
}: {
  session: Session;
  active: boolean;
  onSelect: (sessionId: string) => void;
  onAction: (target: SessionActionTarget) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuAnchorPoint, setMenuAnchorPoint] = useState<MenuAnchorPoint | null>(null);

  const handleMenuOpenChange = useCallback((nextOpen: boolean) => {
    setMenuOpen(nextOpen);
    if (!nextOpen) setMenuAnchorPoint(null);
  }, []);

  const handleContextMenu = useCallback((event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    setMenuAnchorPoint({ x: event.clientX, y: event.clientY });
    setMenuOpen(true);
  }, []);

  return (
    <div
      onContextMenu={handleContextMenu}
      className={cn(
        "group flex w-full items-center rounded-full text-[13px] transition-colors duration-150",
        active
          ? "bg-canvas font-medium text-ink shadow-lift"
          : menuOpen
            ? "bg-canvas/60 text-ink"
            : "text-charcoal hover:bg-canvas/60 hover:text-ink",
      )}
    >
      <button
        type="button"
        onClick={() => onSelect(session.id)}
        title={session.title}
        aria-current={active ? "true" : undefined}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-full py-2 pl-3 pr-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
      >
        <MessageSquare
          className={cn(
            "h-3.5 w-3.5 shrink-0",
            active ? "text-ink" : "text-steel",
          )}
        />
        <span className="min-w-0 flex-1 truncate">{session.title}</span>
        <span
          className={cn(
            "h-1.5 w-1.5 shrink-0 rounded-full",
            session.status === "running"
              ? "animate-pulse bg-ink"
              : session.status === "waiting_approval"
                ? "bg-accent-ember"
                : session.status === "error"
                  ? "bg-destructive"
                  : "bg-steel/50",
          )}
        />
      </button>
      <SessionMenu
        session={session}
        onAction={onAction}
        open={menuOpen}
        onOpenChange={handleMenuOpenChange}
        anchorPoint={menuAnchorPoint}
      />
    </div>
  );
});

export const Sidebar = memo(function Sidebar() {
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const addWorkspaceFromDialog = useWorkspaceStore(
    (s) => s.addWorkspaceFromDialog,
  );
  const selectWorkspace = useWorkspaceStore((s) => s.selectWorkspace);
  const removeWorkspace = useWorkspaceStore((s) => s.removeWorkspace);

  const allSessions = useSessionStore((s) =>
    activeWorkspaceId
      ? (s.sessionsByWorkspace[activeWorkspaceId] ?? EMPTY_SESSIONS)
      : EMPTY_SESSIONS,
  );
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const createSession = useSessionStore((s) => s.createSession);
  const selectSession = useSessionStore((s) => s.selectSession);
  const [showArchived, setShowArchived] = useState(false);
  const [actionTarget, setActionTarget] = useState<SessionActionTarget | null>(null);
  const currentSessions = useMemo(
    () => allSessions.filter((session) => session.isArchived === showArchived),
    [allSessions, showArchived],
  );

  const defaultProviderId = useProviderStore((s) => s.defaultProviderId);
  const providers = useProviderStore((s) => s.providers);
  const refreshProviders = useProviderStore((s) => s.refreshProviders);
  const refreshing = useProviderStore((s) => s.refreshing);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);

  const sessionsScrollRef = useRef<HTMLElement | null>(null);
  const currentSessionsRef = useRef(currentSessions);
  currentSessionsRef.current = currentSessions;

  const getSessionKey = useCallback(
    (index: number) => currentSessionsRef.current[index]?.id ?? index,
    [],
  );
  const getScrollElement = useCallback(() => sessionsScrollRef.current, []);
  const estimateSize = useCallback(() => SESSION_ROW_HEIGHT, []);

  const shouldVirtualizeSessions =
    currentSessions.length > SESSION_VIRTUALIZE_THRESHOLD;

  const sessionVirtualizer = useVirtualizer({
    count: shouldVirtualizeSessions ? currentSessions.length : 0,
    getItemKey: getSessionKey,
    getScrollElement,
    estimateSize,
    overscan: 6,
    initialRect: { width: 224, height: 600 },
  });

  const activeProvider = providers.find((p) => p.id === defaultProviderId);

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
              setShowArchived(false);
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
      <div className="flex items-center justify-between px-4 pt-4 pb-1.5">
        <span className="text-[11px] font-medium text-steel">
          {showArchived ? "已归档" : "会话列表"} ({currentSessions.length})
        </span>
        <button
          type="button"
          aria-pressed={showArchived}
          onClick={() => { setShowArchived((value) => !value); sessionsScrollRef.current?.scrollTo?.({ top: 0 }); }}
          className="cursor-pointer rounded-full px-2 py-1 text-[11px] text-steel hover:bg-canvas/75 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
        >
          {showArchived ? "返回会话" : "已归档"}
        </button>
      </div>

      <nav
        ref={sessionsScrollRef}
        aria-label={showArchived ? "已归档会话" : "会话列表"}
        className="flex-1 overflow-y-auto px-3 py-0.5 [overflow-anchor:none]"
      >
        {currentSessions.length === 0 ? (
          <div className="rounded-2xl border border-hairline bg-canvas/50 px-3.5 py-4 text-center text-[11.5px] leading-relaxed text-steel">
            {showArchived ? "暂无已归档会话" : activeWorkspaceId
              ? "点击上方「新建会话」开始 Codex 协作"
              : "请先选择或添加本地项目"}
          </div>
        ) : shouldVirtualizeSessions ? (
          <div
            className="relative w-full"
            style={{ height: `${sessionVirtualizer.getTotalSize()}px` }}
          >
            {sessionVirtualizer.getVirtualItems().map((vItem) => {
              const sess = currentSessions[vItem.index];
              if (!sess) return null;
              return (
                <div
                  key={sess.id}
                  data-session-index={vItem.index}
                  className="absolute top-0 left-0 w-full pb-0.5 [contain:layout_style]"
                  style={{ transform: `translateY(${vItem.start}px)` }}
                >
                  <SessionRow
                    session={sess}
                    active={sess.id === activeSessionId}
                    onSelect={selectSession}
                    onAction={setActionTarget}
                  />
                </div>
              );
            })}
          </div>
        ) : (
          <div className="space-y-0.5">
            {currentSessions.map((sess) => (
              <SessionRow
                key={sess.id}
                session={sess}
                active={sess.id === activeSessionId}
                onSelect={selectSession}
                onAction={setActionTarget}
              />
            ))}
          </div>
        )}
      </nav>
      {actionTarget && (
        <SessionActionDialog
          key={`${actionTarget.session.id}:${actionTarget.action}`}
          target={actionTarget}
          onClose={() => setActionTarget(null)}
        />
      )}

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
});
