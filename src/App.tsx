import { useEffect, useState } from "react";
import { Bug, Moon, PanelRight, Settings, Sun } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { ChatPane } from "@/features/chat/ChatPane";
import { RightPanel } from "@/features/diff/RightPanel";
import { SettingsDialog } from "@/features/settings/SettingsDialog";
import { Sidebar } from "@/features/workspace/Sidebar";
import { ipc } from "@/lib/ipc/client";
import { cn } from "@/lib/utils";
import { useChatStore } from "@/stores/chatStore";
import { useMessageQueueStore } from "@/stores/messageQueueStore";
import { useProviderStore } from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useUiStore } from "@/stores/uiStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

function resolveIsDark(theme: "light" | "dark" | "system"): boolean {
  if (theme === "dark") return true;
  if (theme === "light") return false;
  if (typeof window === "undefined") return false;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
}

export function App() {
  const { activeWorkspaceId, loadWorkspaces } = useWorkspaceStore();
  const { activeSessionId, loadSessions, updateSessionStatus, updateSessionTitle } =
    useSessionStore();
  const {
    pendingApprovals,
    loadSessionMessages,
    applyStreamBatch,
    upsertItem,
    addApproval,
    updateTokenUsage,
    setError,
  } = useChatStore();
  const { loadProviders, applyRefreshed } = useProviderStore();
  const { loadSettings } = useSettingsStore();
  const { theme, setTheme, rightPanelOpen, toggleRightPanel, setSettingsOpen, setRightPanelOpen, setRightPanelTab } =
    useUiStore();

  const [isDark, setIsDark] = useState<boolean>(() => resolveIsDark(theme));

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

  // Initial hydration + Tauri event subscriptions
  useEffect(() => {
    void loadWorkspaces();
    void loadProviders();
    void loadSettings();

    const unlisteners: Array<() => void> = [];
    let disposed = false;

    void (async () => {
      const fns = await Promise.all([
        ipc.onSessionTitleUpdated(updateSessionTitle),
        ipc.onStreamBatch((batch) => applyStreamBatch(batch)),
        ipc.onItemUpsert((item) => upsertItem(item)),
        ipc.onApprovalRequested((req) => {
          addApproval(req);
          updateSessionStatus(req.sessionId, "waiting_approval");
        }),
        ipc.onTokenUsageUpdated((usage) => updateTokenUsage(usage)),
        ipc.onTaskStatusChanged((event) => {
          void useMessageQueueStore.getState().handleTaskStatus(event);
        }),
        ipc.onProviderRefreshed(({ providers, ccswitchDetected }) => {
          applyRefreshed(providers, ccswitchDetected);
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
    updateTokenUsage,
    updateSessionStatus,
    updateSessionTitle,
    applyRefreshed,
    setError,
  ]);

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
      {pendingApprovals.length > 0 && (
        <Badge variant="destructive" className="mr-1 px-2 py-0.5 text-[10.5px]">
          待审批 ({pendingApprovals.length})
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
        onClick={() => setSettingsOpen(true)}
        title="设置与供应商管理"
        aria-label="设置与供应商管理"
        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-graphite transition-colors hover:bg-soft-cloud hover:text-ink"
      >
        <Settings className="h-3.5 w-3.5" />
      </button>

      <button
        type="button"
        onClick={() => { setRightPanelTab("runtime"); setRightPanelOpen(true); }}
        title="请求路由调试"
        aria-label="请求路由调试"
        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-graphite transition-colors hover:bg-soft-cloud hover:text-ink"
      >
        <Bug className="h-3.5 w-3.5" />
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
    <div className="flex h-screen w-screen overflow-hidden bg-background text-foreground">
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
