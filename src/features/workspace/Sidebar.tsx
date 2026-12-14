import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useId,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Bot,
  CircleAlert,
  Folder,
  FolderOpen,
  FolderPlus,
  Pin,
  RefreshCw,
  Settings,
  SquarePen,
} from "lucide-react";
import { OrbitLogo } from "@/components/OrbitLogo";
import { Badge } from "@/components/ui/badge";
import type { Session, Workspace } from "@/lib/ipc/types";
import { ipc } from "@/lib/ipc/client";
import { cn } from "@/lib/utils";
import { useBotStore } from "@/stores/botStore";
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
import {
  WorkspaceActionDialog,
  WorkspaceMenu,
  type WorkspaceActionTarget,
} from "./WorkspaceActions";

const EMPTY_SESSIONS: Session[] = [];
const DEFAULT_VISIBLE_SESSIONS = 5;
const TREE_VIRTUALIZE_THRESHOLD = 40;

const ROW_HEIGHT_WORKSPACE = 34;
const ROW_HEIGHT_WORKSPACE_GAP = 42;
const ROW_HEIGHT_SESSION = 34;
const ROW_HEIGHT_EMPTY = 30;
const ROW_HEIGHT_TOGGLE_MORE = 30;

type SidebarTreeRow =
  | {
      kind: "workspace";
      key: string;
      workspace: Workspace;
      collapsed: boolean;
      pinned: boolean;
      archivableCount: number;
      runningCount: number;
      activeSessionCount: number;
      isFirst: boolean;
    }
  | {
      kind: "session";
      key: string;
      session: Session;
      sessionIndex: number;
    }
  | {
      kind: "empty";
      key: string;
      workspaceId: string;
    }
  | {
      kind: "toggle-more";
      key: string;
      workspaceId: string;
      workspaceName: string;
      expanded: boolean;
      remainingCount: number;
    };

const WorkspaceRow = memo(function WorkspaceRow({
  workspace,
  isActiveWorkspace,
  collapsed,
  pinned,
  archivableCount,
  runningCount,
  isFirst,
  onToggleCollapse,
  onNewSession,
  onAction,
}: {
  workspace: Workspace;
  isActiveWorkspace: boolean;
  collapsed: boolean;
  pinned: boolean;
  archivableCount: number;
  runningCount: number;
  isFirst: boolean;
  onToggleCollapse: (workspaceId: string) => void;
  onNewSession: (workspaceId: string) => void;
  onAction: (target: WorkspaceActionTarget) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <div className={cn(!isFirst && "pt-2")}>
      <div
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setMenuOpen(true);
        }}
        className={cn(
          "group flex h-8 w-full items-center gap-0.5 rounded-lg pr-1 transition-colors duration-150",
          menuOpen
            ? "bg-canvas/75 text-ink"
            : isActiveWorkspace
              ? "text-ink hover:bg-canvas/70"
              : "text-charcoal hover:bg-canvas/70 hover:text-ink",
        )}
      >
        <button
          type="button"
          onClick={() => onToggleCollapse(workspace.id)}
          aria-expanded={!collapsed}
          title={workspace.rootPath}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg py-1.5 pl-2.5 pr-1 text-left text-[13px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
        >
          {collapsed ? (
            <Folder
              aria-hidden="true"
              className={cn(
                "h-3.5 w-3.5 shrink-0",
                isActiveWorkspace ? "text-ink" : "text-graphite",
              )}
            />
          ) : (
            <FolderOpen
              aria-hidden="true"
              className={cn(
                "h-3.5 w-3.5 shrink-0",
                isActiveWorkspace ? "text-ink" : "text-graphite",
              )}
            />
          )}
          <span className="min-w-0 truncate">{workspace.name}</span>
          {pinned && (
            <Pin
              aria-hidden="true"
              className="h-2.5 w-2.5 shrink-0 text-steel"
            />
          )}
        </button>

        <WorkspaceMenu
          workspace={workspace}
          pinned={pinned}
          archivableCount={archivableCount}
          runningCount={runningCount}
          open={menuOpen}
          onOpenChange={setMenuOpen}
          onAction={onAction}
        />

        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onNewSession(workspace.id);
          }}
          title={`在 ${workspace.name} 中新开对话`}
          aria-label={`在 ${workspace.name} 中新开对话`}
          className={cn(
            "flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-steel transition-all hover:bg-soft-cloud hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring",
            menuOpen
              ? "opacity-100"
              : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100",
          )}
        >
          <SquarePen className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
});

const SessionRow = memo(function SessionRow({
  session,
  active,
  botBound,
  onSelect,
  onAction,
}: {
  session: Session;
  active: boolean;
  botBound: boolean;
  onSelect: (session: Session) => void;
  onAction: (target: SessionActionTarget) => void;
}) {
  // The context-menu position doubles as the "menu is open" flag for this row.
  const [menuPoint, setMenuPoint] = useState<MenuAnchorPoint | null>(null);
  const statusId = useId();

  const handleContextMenu = useCallback((event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    setMenuPoint({ x: event.clientX, y: event.clientY });
  }, []);

  const statusLabel =
    session.status === "running"
      ? "正在运行"
      : session.status === "waiting_approval"
        ? "等待确认"
        : session.status === "error"
          ? "执行出错"
          : null;

  return (
    <div
      onContextMenu={handleContextMenu}
      className={cn(
        "group flex h-8 w-full items-center rounded-lg text-[13px] transition-colors duration-150",
        active
          ? "bg-surface-pill/70 font-medium text-ink"
          : menuPoint
            ? "bg-surface-pill/45 text-ink"
            : "text-graphite hover:bg-surface-pill/45 hover:text-ink",
      )}
    >
      <button
        type="button"
        onClick={() => onSelect(session)}
        title={session.title}
        aria-current={active ? "true" : undefined}
        aria-describedby={statusLabel ? statusId : undefined}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg py-1.5 pl-8 pr-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
      >
        <span className="min-w-0 flex-1 truncate">{session.title}</span>
        {botBound && (
          <Bot
            aria-label="微信 Bot 绑定会话"
            className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400"
          />
        )}
        {statusLabel && (
          <span
            id={statusId}
            aria-hidden="true"
            title={statusLabel}
            className={cn(
              "flex h-2.5 w-2.5 shrink-0 items-center justify-center",
              session.status === "running" && "animate-spin motion-reduce:animate-none",
            )}
          >
            {session.status === "running" ? (
              <span className="h-2.5 w-2.5 rounded-full border border-ink/[0.07] border-t-ink/15" />
            ) : (
              <CircleAlert
                aria-hidden="true"
                className={cn(
                  "h-2.5 w-2.5",
                  session.status === "waiting_approval"
                    ? "text-accent-ember/30"
                    : "text-destructive/30",
                )}
              />
            )}
          </span>
        )}
      </button>
      {menuPoint && (
        <SessionMenu
          session={session}
          onAction={onAction}
          anchorPoint={menuPoint}
          onClose={() => setMenuPoint(null)}
        />
      )}
    </div>
  );
});

export const Sidebar = memo(function Sidebar() {
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const pinnedWorkspaceIds = useWorkspaceStore((s) => s.pinnedWorkspaceIds);
  const collapsedWorkspaceIds = useWorkspaceStore((s) => s.collapsedWorkspaceIds);
  const addWorkspaceFromDialog = useWorkspaceStore(
    (s) => s.addWorkspaceFromDialog,
  );
  const selectWorkspace = useWorkspaceStore((s) => s.selectWorkspace);
  const toggleWorkspaceCollapsed = useWorkspaceStore(
    (s) => s.toggleWorkspaceCollapsed,
  );
  const setWorkspaceCollapsed = useWorkspaceStore(
    (s) => s.setWorkspaceCollapsed,
  );

  const sessionsByWorkspace = useSessionStore((s) => s.sessionsByWorkspace);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const createSession = useSessionStore((s) => s.createSession);
  const selectSession = useSessionStore((s) => s.selectSession);

  const [showArchived, setShowArchived] = useState(false);
  const [botArtifacts, setBotArtifacts] = useState<Array<{ name: string; path: string; directory: boolean }>>([]);
  useEffect(() => {
    if (activeWorkspaceId !== "__bot__") return;
    let live = true;
    const refresh = () => { void ipc.botWorkspaceArtifacts().then((result) => { if (live) setBotArtifacts(result.entries); }).catch(() => {}); };
    refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => { live = false; window.clearInterval(timer); };
  }, [activeWorkspaceId]);
  const [expandedMoreByWorkspace, setExpandedMoreByWorkspace] = useState<
    Record<string, boolean>
  >({});
  const [sessionActionTarget, setSessionActionTarget] =
    useState<SessionActionTarget | null>(null);
  const [workspaceActionTarget, setWorkspaceActionTarget] =
    useState<WorkspaceActionTarget | null>(null);

  const defaultProviderId = useProviderStore((s) => s.defaultProviderId);
  const providers = useProviderStore((s) => s.providers);
  const refreshProviders = useProviderStore((s) => s.refreshProviders);
  const refreshing = useProviderStore((s) => s.refreshing);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const botChannels = useBotStore((s) => s.channels);
  const botBindings = useBotStore((s) => s.bindings);
  const botBoundSessionIds = useMemo(
    () => new Set(botBindings.map((b) => b.sessionId)),
    [botBindings],
  );
  const primaryBotStatus = useMemo(() => {
    if (botChannels.some((c) => c.status === "connected")) return "connected" as const;
    if (botChannels.some((c) => c.status === "connecting" || c.status === "reconnecting")) {
      return "connecting" as const;
    }
    if (botChannels.some((c) => c.status === "auth_expired" || c.status === "error")) {
      return "error" as const;
    }
    return "idle" as const;
  }, [botChannels]);

  const orderedWorkspaces = useMemo(() => {
    if (pinnedWorkspaceIds.length === 0) return workspaces;
    const pinRank = new Map(pinnedWorkspaceIds.map((id, idx) => [id, idx]));
    return [...workspaces].sort((a, b) => {
      const aRank = pinRank.get(a.id);
      const bRank = pinRank.get(b.id);
      if (aRank !== undefined && bRank !== undefined) return aRank - bRank;
      if (aRank !== undefined) return -1;
      if (bRank !== undefined) return 1;
      return 0;
    });
  }, [workspaces, pinnedWorkspaceIds]);

  const pinnedSet = useMemo(
    () => new Set(pinnedWorkspaceIds),
    [pinnedWorkspaceIds],
  );
  const collapsedSet = useMemo(
    () => new Set(collapsedWorkspaceIds),
    [collapsedWorkspaceIds],
  );

  const { treeRows, totalArchivedCount } = useMemo(() => {
    const rows: SidebarTreeRow[] = [];
    let archivedTotal = 0;
    let visibleWorkspaceCount = 0;
    let sessionIndexCounter = 0;

    for (const ws of orderedWorkspaces) {
      const allWsSessions = sessionsByWorkspace[ws.id] ?? EMPTY_SESSIONS;
      const activeSessions: Session[] = [];
      const archivedSessions: Session[] = [];
      let archivableCount = 0;
      let runningCount = 0;

      for (const s of allWsSessions) {
        if (s.isArchived) {
          archivedSessions.push(s);
        } else {
          activeSessions.push(s);
          if (s.status === "running" || s.status === "waiting_approval") {
            runningCount++;
          } else {
            archivableCount++;
          }
        }
      }

      archivedTotal += archivedSessions.length;

      const prioritizedActiveSessions =
        botBoundSessionIds.size > 0
          ? [
              ...activeSessions.filter((s) => botBoundSessionIds.has(s.id)),
              ...activeSessions.filter((s) => !botBoundSessionIds.has(s.id)),
            ]
          : activeSessions;

      const list = showArchived ? archivedSessions : prioritizedActiveSessions;
      if (showArchived && list.length === 0) {
        continue;
      }

      const collapsed = showArchived ? false : collapsedSet.has(ws.id);
      const isFirst = visibleWorkspaceCount === 0;
      visibleWorkspaceCount++;

      rows.push({
        kind: "workspace",
        key: `ws:${ws.id}`,
        workspace: ws,
        collapsed,
        pinned: pinnedSet.has(ws.id),
        archivableCount,
        runningCount,
        activeSessionCount: activeSessions.length,
        isFirst,
      });

      if (collapsed) continue;

      if (list.length === 0) {
        rows.push({
          kind: "empty",
          key: `empty:${ws.id}`,
          workspaceId: ws.id,
        });
        continue;
      }

      const expandedMore = Boolean(expandedMoreByWorkspace[ws.id]);
      const hasOverflow = list.length > DEFAULT_VISIBLE_SESSIONS;
      const visibleSessions =
        hasOverflow && !expandedMore
          ? list.slice(0, DEFAULT_VISIBLE_SESSIONS)
          : list;

      for (const session of visibleSessions) {
        rows.push({
          kind: "session",
          key: `sess:${session.id}`,
          session,
          sessionIndex: sessionIndexCounter++,
        });
      }

      if (hasOverflow) {
        rows.push({
          kind: "toggle-more",
          key: `more:${ws.id}`,
          workspaceId: ws.id,
          workspaceName: ws.name,
          expanded: expandedMore,
          remainingCount: list.length - DEFAULT_VISIBLE_SESSIONS,
        });
      }
    }

    return { treeRows: rows, totalArchivedCount: archivedTotal };
  }, [
    orderedWorkspaces,
    sessionsByWorkspace,
    showArchived,
    collapsedSet,
    pinnedSet,
    expandedMoreByWorkspace,
    botBoundSessionIds,
  ]);

  const handleToggleWorkspace = useCallback(
    (workspaceId: string) => {
      if (showArchived) return;
      const wsSessions = (sessionsByWorkspace[workspaceId] ?? EMPTY_SESSIONS).filter(
        (s) => !s.isArchived,
      );
      if (wsSessions.length === 0 && workspaceId !== activeWorkspaceId) {
        selectWorkspace(workspaceId);
      }
      toggleWorkspaceCollapsed(workspaceId);
    },
    [
      showArchived,
      sessionsByWorkspace,
      activeWorkspaceId,
      selectWorkspace,
      toggleWorkspaceCollapsed,
    ],
  );

  const handleCreateSessionInWorkspace = useCallback(
    (workspaceId: string | null) => {
      setShowArchived(false);
      if (workspaceId) setWorkspaceCollapsed(workspaceId, false);
      if (workspaceId && workspaceId !== activeWorkspaceId) {
        selectWorkspace(workspaceId);
      }
      void createSession(workspaceId, {
        providerId: defaultProviderId,
      });
    },
    [
      setWorkspaceCollapsed,
      activeWorkspaceId,
      selectWorkspace,
      createSession,
      defaultProviderId,
    ],
  );

  const handleSelectSession = useCallback(
    (session: Session) => {
      if (session.workspaceId !== activeWorkspaceId) {
        selectWorkspace(session.workspaceId);
      }
      selectSession(session.id);
    },
    [activeWorkspaceId, selectWorkspace, selectSession],
  );

  const handleToggleMore = useCallback((workspaceId: string) => {
    setExpandedMoreByWorkspace((prev) => ({
      ...prev,
      [workspaceId]: !prev[workspaceId],
    }));
  }, []);

  const treeScrollRef = useRef<HTMLElement | null>(null);
  const treeRowsRef = useRef(treeRows);
  treeRowsRef.current = treeRows;

  const getRowKey = useCallback(
    (index: number) => treeRowsRef.current[index]?.key ?? index,
    [],
  );
  const getScrollElement = useCallback(() => treeScrollRef.current, []);
  const estimateSize = useCallback((index: number) => {
    const row = treeRowsRef.current[index];
    if (!row) return ROW_HEIGHT_SESSION;
    switch (row.kind) {
      case "workspace":
        return row.isFirst ? ROW_HEIGHT_WORKSPACE : ROW_HEIGHT_WORKSPACE_GAP;
      case "session":
        return ROW_HEIGHT_SESSION;
      case "empty":
        return ROW_HEIGHT_EMPTY;
      case "toggle-more":
        return ROW_HEIGHT_TOGGLE_MORE;
    }
  }, []);

  const shouldVirtualize = treeRows.length > TREE_VIRTUALIZE_THRESHOLD;

  const treeVirtualizer = useVirtualizer({
    count: shouldVirtualize ? treeRows.length : 0,
    getItemKey: getRowKey,
    getScrollElement,
    estimateSize,
    overscan: 6,
    initialRect: { width: 224, height: 600 },
  });

  useEffect(() => {
    if (shouldVirtualize) {
      treeVirtualizer.measure();
    }
  }, [shouldVirtualize, treeRows, treeVirtualizer]);

  const renderTreeRow = (row: SidebarTreeRow) => {
    switch (row.kind) {
      case "workspace":
        return (
          <WorkspaceRow
            workspace={row.workspace}
            isActiveWorkspace={row.workspace.id === activeWorkspaceId}
            collapsed={row.collapsed}
            pinned={row.pinned}
            archivableCount={row.archivableCount}
            runningCount={row.runningCount}
            isFirst={row.isFirst}
            onToggleCollapse={handleToggleWorkspace}
            onNewSession={handleCreateSessionInWorkspace}
            onAction={setWorkspaceActionTarget}
          />
        );
      case "session":
        return (
          <SessionRow
            session={row.session}
            active={row.session.id === activeSessionId}
            botBound={botBoundSessionIds.has(row.session.id)}
            onSelect={handleSelectSession}
            onAction={setSessionActionTarget}
          />
        );
      case "empty":
        return (
          <div className="flex h-7 items-center pl-8 pr-3 text-[12px] text-steel/80">
            暂无会话
          </div>
        );
      case "toggle-more":
        return (
          <button
            type="button"
            onClick={() => handleToggleMore(row.workspaceId)}
            aria-label={
              row.expanded
                ? `收起 ${row.workspaceName} 的会话`
                : `展开显示 ${row.workspaceName} 的更多会话`
            }
            className="flex h-7 w-full cursor-pointer items-center rounded-full pl-8 pr-3 text-left text-[12.5px] text-steel transition-colors hover:bg-canvas/50 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            {row.expanded ? "收起" : "展开显示"}
          </button>
        );
    }
  };

  const activeProvider = providers.find((p) => p.id === defaultProviderId);

  return (
    <aside className="flex h-full w-[248px] shrink-0 flex-col border-r border-hairline bg-surface-sidebar">
      {/* Integrated macOS Traffic-Light Drag Region — aligned with 52px top header row */}
      <div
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

      {/* Primary Action Shortcuts */}
      <div className="space-y-0.5 px-3 pb-2">
        <button
          type="button"
          disabled={activeWorkspaceId === "__bot__"}
          onClick={() => {
            handleCreateSessionInWorkspace(activeWorkspaceId);
          }}
          className="flex w-full cursor-pointer items-center gap-2.5 rounded-full px-3 py-2 text-[13px] font-medium text-charcoal transition-colors hover:bg-canvas/75 hover:text-ink disabled:cursor-not-allowed disabled:opacity-45"
        >
          <SquarePen className="h-4 w-4 text-graphite" />
          <span>新建会话</span>
        </button>

        <button
          type="button"
          onClick={() => {
            useWorkspaceStore.getState().selectWorkspace("__bot__");
            void useSessionStore.getState().loadSessions("__bot__");
          }}
          className="flex w-full cursor-pointer items-center justify-between gap-2.5 rounded-full px-3 py-2 text-[13px] font-medium text-charcoal transition-colors hover:bg-canvas/75 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <Bot className="h-4 w-4 shrink-0 text-graphite" />
            <span className="truncate">Bot</span>
          </span>
          {primaryBotStatus === "connected" && (
            <span className="flex shrink-0 items-center gap-1 text-[11px] font-normal text-emerald-600 dark:text-emerald-400">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              已连接
            </span>
          )}
          {primaryBotStatus === "connecting" && (
            <span className="flex shrink-0 items-center gap-1 text-[11px] font-normal text-steel">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-graphite" />
              连接中
            </span>
          )}
          {primaryBotStatus === "error" && (
            <span className="flex shrink-0 items-center gap-1 text-[11px] font-normal text-destructive">
              <span className="h-1.5 w-1.5 rounded-full bg-destructive" />
              需重连
            </span>
          )}
        </button>
      </div>

      {activeWorkspaceId === "__bot__" && (
        <div className="space-y-0.5 px-7 pb-2">
          {botArtifacts.length > 0 && <div className="px-2 pt-2 text-[11px] text-steel">产物</div>}
          {botArtifacts.map((entry) => <button key={entry.path} type="button" onClick={() => { void ipc.fileOpen(entry.path, null); }} className="block w-full truncate rounded-md px-2 py-1 text-left text-xs text-graphite hover:bg-canvas/75">{entry.directory ? "📁 " : "📄 "}{entry.name}</button>)}
        </div>
      )}
      {/* Projects & Sessions Tree Header */}
      <div className="flex items-center justify-between px-4 pt-2 pb-1.5">
        <span className="text-[11px] font-medium text-steel">
          {showArchived
            ? `已归档 (${totalArchivedCount})`
            : `项目 (${workspaces.length})`}
        </span>
        <button
          type="button"
          aria-pressed={showArchived}
          onClick={() => {
            setShowArchived((value) => !value);
            treeScrollRef.current?.scrollTo?.({ top: 0 });
          }}
          className="cursor-pointer rounded-full px-2 py-1 text-[11px] text-steel hover:bg-canvas/75 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
        >
          {showArchived ? "返回会话" : "已归档"}
        </button>
      </div>

      {/* Unified Project-Owned Session Tree */}
      <nav
        ref={treeScrollRef}
        aria-label={showArchived ? "已归档会话" : "项目与会话"}
        className="flex-1 overflow-y-auto px-3 py-0.5 [overflow-anchor:none]"
      >
        {workspaces.length === 0 ? (
          <button
            type="button"
            onClick={() => void addWorkspaceFromDialog()}
            className="flex w-full cursor-pointer items-center gap-2 rounded-full border border-dashed border-hairline bg-canvas/50 px-3 py-2 text-left text-xs text-steel transition-colors hover:border-ink/40 hover:bg-canvas hover:text-ink"
          >
            <FolderPlus className="h-3.5 w-3.5 shrink-0" />
            <span>添加本地项目目录</span>
          </button>
        ) : treeRows.length === 0 ? (
          <div className="rounded-2xl border border-hairline bg-canvas/50 px-3.5 py-4 text-center text-[11.5px] leading-relaxed text-steel">
            {showArchived ? "暂无已归档会话" : "点击上方「新建会话」开始 Codex 协作"}
          </div>
        ) : shouldVirtualize ? (
          <div
            className="relative w-full"
            style={{ height: `${treeVirtualizer.getTotalSize()}px` }}
          >
            {treeVirtualizer.getVirtualItems().map((vItem) => {
              const row = treeRows[vItem.index];
              if (!row) return null;
              return (
                <div
                  key={row.key}
                  data-session-index={
                    row.kind === "session" ? row.sessionIndex : undefined
                  }
                  className="absolute top-0 left-0 w-full pb-0.5 [contain:layout_style]"
                  style={{ transform: `translateY(${vItem.start}px)` }}
                >
                  {renderTreeRow(row)}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="space-y-0.5">
            {treeRows.map((row) => (
              <div
                key={row.key}
                data-session-index={
                  row.kind === "session" ? row.sessionIndex : undefined
                }
              >
                {renderTreeRow(row)}
              </div>
            ))}
          </div>
        )}
      </nav>

      {sessionActionTarget && (
        <SessionActionDialog
          key={`${sessionActionTarget.session.id}:${sessionActionTarget.action}`}
          target={sessionActionTarget}
          onClose={() => setSessionActionTarget(null)}
        />
      )}

      {workspaceActionTarget && (
        <WorkspaceActionDialog
          key={`${workspaceActionTarget.workspace.id}:${workspaceActionTarget.action}`}
          target={workspaceActionTarget}
          onClose={() => setWorkspaceActionTarget(null)}
        />
      )}

      {/* Compact Provider Status Card + Preferences Footer (aligned with Nexo) */}
      <div className="mt-auto space-y-2.5 px-3 pt-2 pb-3">
        <div className="rounded-2xl border border-hairline bg-canvas px-3.5 py-2.5 text-[11px] shadow-lift">
          <div className="flex items-center justify-between gap-2 py-0.5 text-steel">
            <span>默认供应商</span>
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
