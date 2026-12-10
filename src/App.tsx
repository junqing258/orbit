import { useEffect } from "react";
import { ChatPane } from "@/features/chat/ChatPane";
import { RightPanel } from "@/features/diff/RightPanel";
import { SettingsDialog } from "@/features/settings/SettingsDialog";
import { Sidebar } from "@/features/workspace/Sidebar";
import { ipc } from "@/lib/ipc/client";
import { useChatStore } from "@/stores/chatStore";
import { useProviderStore } from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { useUiStore } from "@/stores/uiStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

export function App() {
  const { activeWorkspaceId, loadWorkspaces } = useWorkspaceStore();
  const { activeSessionId, loadSessions, updateSessionStatus } =
    useSessionStore();
  const {
    loadSessionMessages,
    applyStreamBatch,
    upsertItem,
    addApproval,
    setError,
  } = useChatStore();
  const { loadProviders, applyRefreshed } = useProviderStore();
  const { theme, rightPanelOpen } = useUiStore();

  // Apply theme class to document root
  useEffect(() => {
    const root = document.documentElement;
    const prefersDark = window.matchMedia(
      "(prefers-color-scheme: dark)",
    ).matches;
    const isDark = theme === "dark" || (theme === "system" && prefersDark);
    root.classList.toggle("dark", isDark);
  }, [theme]);

  // Initial hydration + Tauri event subscriptions
  useEffect(() => {
    void loadWorkspaces();
    void loadProviders();

    const unlisteners: Array<() => void> = [];
    let disposed = false;

    void (async () => {
      const fns = await Promise.all([
        ipc.onStreamBatch((batch) => applyStreamBatch(batch)),
        ipc.onItemUpsert((item) => upsertItem(item)),
        ipc.onApprovalRequested((req) => {
          addApproval(req);
          updateSessionStatus(req.sessionId, "waiting_approval");
        }),
        ipc.onTaskStatusChanged(({ sessionId, status, errorMessage }) => {
          updateSessionStatus(
            sessionId,
            status === "failed"
              ? "error"
              : status === "running"
                ? "running"
                : "idle",
          );
          if (errorMessage) setError(errorMessage);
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
    applyStreamBatch,
    upsertItem,
    addApproval,
    updateSessionStatus,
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

  return (
    <div className="flex h-full w-full overflow-hidden bg-[var(--bg)] text-[var(--fg)]">
      <Sidebar />
      <ChatPane />
      {rightPanelOpen && <RightPanel />}
      <SettingsDialog />
    </div>
  );
}

export default App;
