import { useEffect, useState } from "react";
import { Bot, Moon, PanelRight, Settings, Sun } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { ChatPane } from "@/features/chat/ChatPane";
import { RightPanel } from "@/features/diff/RightPanel";
import { SettingsDialog } from "@/features/settings/SettingsDialog";
import { Sidebar } from "@/features/workspace/Sidebar";
import { hasDesktopBridge, ipc } from "@/lib/ipc/client";
import type { BackendStatus } from "@/lib/ipc/desktop-contract";
import { cn } from "@/lib/utils";
import { useBotStore } from "@/stores/botStore";
import { useChatStore } from "@/stores/chatStore";
import { useMessageQueueStore } from "@/stores/messageQueueStore";
import { useProviderStore } from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useStaticServerStore } from "@/stores/staticServerStore";
import { useUiStore } from "@/stores/uiStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

function resolveIsDark(theme: "light" | "dark" | "system"): boolean {
  if (theme === "dark") return true;
  if (theme === "light") return false;
  if (typeof window === "undefined") return false;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
}

export function App() {
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const loadWorkspaces = useWorkspaceStore((s) => s.loadWorkspaces);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const loadSessions = useSessionStore((s) => s.loadSessions);
  const updateSessionStatus = useSessionStore((s) => s.updateSessionStatus);
  const updateSessionTitle = useSessionStore((s) => s.updateSessionTitle);
  const pendingApprovalCount = useChatStore((s) => s.pendingApprovals.length);
  const loadSessionMessages = useChatStore((s) => s.loadSessionMessages);
  const recoverSessionMessages = useChatStore((s) => s.recoverSessionMessages);
  const replaceApprovals = useChatStore((s) => s.replaceApprovals);
  const applyStreamBatch = useChatStore((s) => s.applyStreamBatch);
  const upsertItem = useChatStore((s) => s.upsertItem);
  const addApproval = useChatStore((s) => s.addApproval);
  const removeApproval = useChatStore((s) => s.removeApproval);
  const updateTokenUsage = useChatStore((s) => s.updateTokenUsage);
  const setError = useChatStore((s) => s.setError);
  const loadProviders = useProviderStore((s) => s.loadProviders);
  const applyRefreshed = useProviderStore((s) => s.applyRefreshed);
  const loadSettings = useSettingsStore((s) => s.loadSettings);
  const refreshStaticPreview = useStaticServerStore((s) => s.refreshAll);
  const setStaticServerStatus = useStaticServerStore((s) => s.setStatus);
  const botConnected = useBotStore((s) =>
    s.channels.some((c) => c.status === "connected"),
  );
  const loadBotChannels = useBotStore((s) => s.loadChannels);
  const loadBotBindings = useBotStore((s) => s.loadBindings);
  const loadBotLogs = useBotStore((s) => s.loadLogs);
  const applyBotRuntimeState = useBotStore((s) => s.applyRuntimeState);
  const applyBotQrStatus = useBotStore((s) => s.applyQrStatus);
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const rightPanelOpen = useUiStore((s) => s.rightPanelOpen);
  const toggleRightPanel = useUiStore((s) => s.toggleRightPanel);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const openSettingsTab = useUiStore((s) => s.openSettingsTab);

  const [isDark, setIsDark] = useState<boolean>(() => resolveIsDark(theme));
  const [backendFailure, setBackendFailure] = useState<string | null>(null);
  const [backendRetrying, setBackendRetrying] = useState(false);

  // Electron shows a readable daemon failure and an explicit retry entry.
  useEffect(() => {
    if (!hasDesktopBridge()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const sync = async (status?: BackendStatus) => {
      const current = status ?? (await ipc.getBackendStatus());
      if (disposed) return;
      if (current === "failed" || current === "disconnected") {
        const reason = await ipc.getBackendError();
        if (!disposed) {
          setBackendFailure(
            reason ??
              (current === "failed"
                ? "Orbit 后端启动失败"
                : "Orbit 后端连接已断开"),
          );
        }
      } else {
        setBackendFailure(null);
      }
    };
    void sync().catch(() => {});
    void ipc.onBackendStatusChanged((status) => {
      void sync(status).catch(() => {});
    }).then((off) => {
      if (disposed) off();
      else unlisten = off;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Sync theme classes & system color-scheme listener (aligned with Nexo)
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const sync = () => {
      const dark = resolveIsDark(theme);
      setIsDark(dark);
      document.documentElement.classList.toggle("dark", dark);
      document.documentElement.classList.toggle("light", !dark);
    };
    sync();
    mq?.addEventListener?.("change", sync);
    return () => {
      mq?.removeEventListener?.("change", sync);
    };
  }, [theme]);

  // Initial hydration + backend event subscriptions
  useEffect(() => {
    const workspaceLoadError = "无法加载项目，请检查 Orbit 后端服务是否已启动。";
    void loadWorkspaces().catch(() => setError(workspaceLoadError));
    void loadProviders();
    void loadSettings();
    void refreshStaticPreview();
    void loadBotChannels();
    void loadBotBindings();

    const unlisteners: Array<() => void> = [];
    let disposed = false;
    let recovering = false;

    const recoverBackend = async () => {
      if (recovering) return;
      recovering = true;
      try {
        await Promise.all([loadWorkspaces(), loadProviders(), loadSettings()]);
        const workspaceId = useWorkspaceStore.getState().activeWorkspaceId;
        const sessionId = useSessionStore.getState().activeSessionId;
        const tasks: Promise<unknown>[] = [
          ipc.approvalListPending().then(replaceApprovals),
        ];
        if (workspaceId) {
          tasks.push(loadSessions(workspaceId, { preserveActive: true }));
        }
        if (sessionId) tasks.push(recoverSessionMessages(sessionId));
        await Promise.all(tasks);
        if (useChatStore.getState().errorBanner === workspaceLoadError) setError(null);
      } catch (error) {
        console.error("Orbit 后端重连后的状态恢复失败", error);
        setError("后端已重连，但状态恢复失败，请刷新页面后重试");
      } finally {
        recovering = false;
      }
    };

    void (async () => {
      const fns = await Promise.all([
        ipc.onBackendRecovered(() => {
          void recoverBackend();
        }),
        ipc.onSessionTitleUpdated(updateSessionTitle),
        ipc.onSessionChanged(({ workspaceId, deletedSessionId }) => {
          workspaceId = workspaceId ?? "__bot__";
          if (deletedSessionId) {
            // Clear the deleted session synchronously, before the terminal task
            // event can dispatch its next queued message.
            useMessageQueueStore.setState(state => ({ queues: { ...state.queues, [deletedSessionId]: [] }, paused: { ...state.paused, [deletedSessionId]: true } }));
            useSessionStore.setState(state => {
              const sessions = (state.sessionsByWorkspace[workspaceId] ?? []).filter(s => s.id !== deletedSessionId);
              return { sessionsByWorkspace: { ...state.sessionsByWorkspace, [workspaceId]: sessions },
                activeSessionId: state.activeSessionId === deletedSessionId ? sessions.find(s => !s.isArchived)?.id ?? null : state.activeSessionId };
            });
          }
          const store = useSessionStore.getState();
          const activeBelongsHere = (store.sessionsByWorkspace[workspaceId] ?? []).some(s => s.id === store.activeSessionId);
          void loadSessions(workspaceId, { preserveActive: !activeBelongsHere });
        }),
        ipc.onSessionSelected((session) => {
          const workspaceId = session.workspaceId ?? "__bot__";
          session = { ...session, workspaceId };
          useSessionStore.setState(state => ({ sessionsByWorkspace: { ...state.sessionsByWorkspace,
            [workspaceId]: [session, ...(state.sessionsByWorkspace[workspaceId] ?? []).filter(s => s.id !== session.id)] }, activeSessionId: session.id }));
          useWorkspaceStore.getState().selectWorkspace(workspaceId);
          useProviderStore.getState().setDefaultProvider(session.providerId);
        }),
        ipc.onSessionCreated((session) => {
          void loadSessions(session.workspaceId ?? "__bot__", { preserveActive: true });
        }),
        ipc.onStreamBatch((batch) => applyStreamBatch(batch)),
        ipc.onItemUpsert((item) => upsertItem(item)),
        ipc.onApprovalRequested((req) => {
          addApproval(req);
          updateSessionStatus(req.sessionId, "waiting_approval");
        }),
        ipc.onApprovalResolved(({ sessionId, approvalId }) => {
          removeApproval(approvalId);
          if (sessionId) {
            updateSessionStatus(sessionId, "running");
          }
        }),
        ipc.onTokenUsageUpdated((usage) => updateTokenUsage(usage)),
        ipc.onTaskStatusChanged((event) => {
          void useMessageQueueStore.getState().handleTaskStatus(event);
        }),
        ipc.onProviderRefreshed(
          ({ providers, ccswitchDetected, defaultProviderId }) => {
            applyRefreshed(providers, ccswitchDetected, defaultProviderId);
          },
        ),
        ipc.onStaticServerStatusChanged((status) => {
          setStaticServerStatus(status);
        }),
        ipc.onBotStatusChanged((state) => {
          applyBotRuntimeState(state);
        }),
        ipc.onBotQrStatusChanged((event) => {
          applyBotQrStatus(event);
        }),
        ipc.onBotActivity(({ channelId }) => {
          void loadBotLogs(channelId);
        }),
        ipc.onBotBindingsChanged(() => {
          void loadBotBindings();
        }),
      ]);
      if (disposed) {
        fns.forEach((u) => u());
      } else {
        unlisteners.push(...fns);
      }
    })();

    return () => {
      disposed = true;
      unlisteners.forEach((u) => u());
    };
  }, [
    loadWorkspaces,
    loadProviders,
    loadSettings,
    applyStreamBatch,
    upsertItem,
    addApproval,
    removeApproval,
    updateTokenUsage,
    updateSessionStatus,
    updateSessionTitle,
    loadSessions,
    applyRefreshed,
    loadBotChannels,
    loadBotBindings,
    loadBotLogs,
    applyBotRuntimeState,
    applyBotQrStatus,
    replaceApprovals,
    recoverSessionMessages,
    setError,
  ]);

  useEffect(() => {
    if (workspaces.length === 0) return;
    const loaded = useSessionStore.getState().sessionsByWorkspace;
    for (const ws of workspaces) {
      if (ws.id === activeWorkspaceId) continue;
      if (!(ws.id in loaded)) {
        void loadSessions(ws.id, { preserveActive: true });
      }
    }
  }, [workspaces, activeWorkspaceId, loadSessions]);

  useEffect(() => {
    if (activeWorkspaceId) {
      void loadSessions(activeWorkspaceId);
    }
  }, [activeWorkspaceId, loadSessions]);

  useEffect(() => {
    if (activeSessionId) {
      void loadSessionMessages(activeSessionId);
    }
  }, [activeSessionId, loadSessionMessages]);

  const toggleQuickTheme = () => {
    setTheme(isDark ? "light" : "dark");
  };

  const toolbarControls = (
    <div className="flex shrink-0 items-center gap-0.5">
      {pendingApprovalCount > 0 && (
        <Badge variant="destructive" className="mr-1 px-2 py-0.5 text-[10.5px]">
          待审批 ({pendingApprovalCount})
        </Badge>
      )}

      <button
        type="button"
        onClick={toggleQuickTheme}
        title={isDark ? "切换浅色画布" : "切换深色画布"}
        aria-label={isDark ? "切换浅色画布" : "切换深色画布"}
        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-graphite transition-colors hover:bg-soft-cloud hover:text-ink"
      >
        {isDark ? (
          <Sun className="h-3.5 w-3.5" />
        ) : (
          <Moon className="h-3.5 w-3.5" />
        )}
      </button>

      <button
        type="button"
        onClick={() => openSettingsTab("bot")}
        title={botConnected ? "微信 Bot 已连接（点击管理）" : "微信 Bot 设置"}
        aria-label={botConnected ? "微信 Bot 已连接（点击管理）" : "微信 Bot 设置"}
        className="relative flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-graphite transition-colors hover:bg-soft-cloud hover:text-ink"
      >
        <Bot className="h-3.5 w-3.5" />
        {botConnected && (
          <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-emerald-500" />
        )}
      </button>

      <button
        type="button"
        onClick={() => setSettingsOpen(true)}
        title="设置与供应商管理"
        aria-label="设置与供应商管理"
        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-graphite transition-colors hover:bg-soft-cloud hover:text-ink"
      >
        <Settings className="h-3.5 w-3.5" />
      </button>

      <button
        type="button"
        onClick={toggleRightPanel}
        title="展开/收起工作区详情"
        aria-label="展开/收起工作区详情"
        className={cn(
          "flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-colors",
          rightPanelOpen
            ? "bg-primary text-primary-foreground"
            : "text-graphite hover:bg-soft-cloud hover:text-ink",
        )}
      >
        <PanelRight className="h-3.5 w-3.5" />
      </button>
    </div>
  );

  return (
    <div className="relative flex h-screen w-screen overflow-hidden bg-background text-foreground">
      {backendFailure && (
        <div
          role="alert"
          className="absolute left-1/2 top-3 z-50 flex max-w-[min(720px,90vw)] -translate-x-1/2 items-center gap-3 rounded-lg border border-destructive/30 bg-card px-4 py-2 text-xs text-card-foreground shadow-lg"
        >
          <span className="min-w-0 flex-1 break-words text-destructive">{backendFailure}</span>
          <button
            type="button"
            className="shrink-0 rounded-md bg-ink px-2.5 py-1 text-xs font-medium text-white disabled:opacity-60"
            disabled={backendRetrying}
            onClick={() => {
              setBackendRetrying(true);
              void ipc.retryBackend().finally(() => setBackendRetrying(false));
            }}
          >
            {backendRetrying ? "正在重试…" : "重试后端"}
          </button>
        </div>
      )}
      <Sidebar />
      <div className="flex min-w-0 flex-1 overflow-hidden bg-surface-chat">
        <ChatPane
          headerActions={!rightPanelOpen ? toolbarControls : undefined}
        />
        {rightPanelOpen && <RightPanel headerActions={toolbarControls} />}
      </div>
      <SettingsDialog />
    </div>
  );
}

export default App;
