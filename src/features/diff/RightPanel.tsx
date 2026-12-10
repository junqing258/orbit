import { useEffect, useState } from "react";
import { Cpu, FileDiff, RefreshCw } from "lucide-react";
import { ipc, isTauriRuntime } from "@/lib/ipc/client";
import type {
  RuntimeInfo,
  StructuredFileDiff,
  WorkingTreeEntry,
} from "@/lib/ipc/types";
import { cn } from "@/lib/utils";
import { useUiStore } from "@/stores/uiStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

export function RightPanel() {
  const { activeWorkspaceId } = useWorkspaceStore();
  const { rightPanelTab, setRightPanelTab } = useUiStore();

  const [entries, setEntries] = useState<WorkingTreeEntry[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileDiff, setFileDiff] = useState<StructuredFileDiff | null>(null);
  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([]);
  const [loading, setLoading] = useState(false);

  const loadGit = async () => {
    if (!activeWorkspaceId || !isTauriRuntime()) return;
    setLoading(true);
    try {
      const list = await ipc.diffWorkspaceStatus(activeWorkspaceId);
      setEntries(list);
    } catch {
      setEntries([]);
    } finally {
      setLoading(false);
    }
  };

  const loadRuntimes = async () => {
    if (!isTauriRuntime()) return;
    const list = await ipc.runtimeList();
    setRuntimes(list);
  };

  useEffect(() => {
    if (rightPanelTab === "diff") {
      void loadGit();
    } else {
      void loadRuntimes();
    }
  }, [activeWorkspaceId, rightPanelTab]);

  const openDiff = async (relPath: string) => {
    if (!activeWorkspaceId || !isTauriRuntime()) return;
    setSelectedFile(relPath);
    const diff = await ipc.diffGetFileHunks(activeWorkspaceId, relPath);
    setFileDiff(diff);
  };

  return (
    <aside className="flex h-full w-96 shrink-0 flex-col border-l border-[var(--border)] bg-[var(--bg-subtle)]">
      <div className="flex items-center justify-between border-b border-[var(--border)] px-3 py-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setRightPanelTab("diff")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition",
              rightPanelTab === "diff"
                ? "bg-[var(--bg-muted)] font-medium text-[var(--fg)]"
                : "text-[var(--fg-muted)] hover:text-[var(--fg)]",
            )}
          >
            <FileDiff className="h-3.5 w-3.5" />
            代码变更
          </button>
          <button
            type="button"
            onClick={() => setRightPanelTab("runtime")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition",
              rightPanelTab === "runtime"
                ? "bg-[var(--bg-muted)] font-medium text-[var(--fg)]"
                : "text-[var(--fg-muted)] hover:text-[var(--fg)]",
            )}
          >
            <Cpu className="h-3.5 w-3.5" />
            Runtime ({runtimes.length})
          </button>
        </div>

        <button
          type="button"
          onClick={() =>
            rightPanelTab === "diff" ? void loadGit() : void loadRuntimes()
          }
          className="rounded p-1 text-[var(--fg-muted)] hover:bg-[var(--bg-muted)] hover:text-[var(--fg)]"
        >
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
        </button>
      </div>

      {rightPanelTab === "diff" ? (
        <div className="flex flex-1 flex-col overflow-hidden">
          <div className="max-h-48 overflow-y-auto border-b border-[var(--border)] p-2">
            {entries.length === 0 ? (
              <div className="py-6 text-center text-xs text-[var(--fg-muted)]">
                工作区暂无未提交变更
              </div>
            ) : (
              entries.map((entry) => (
                <button
                  key={entry.relPath}
                  type="button"
                  onClick={() => void openDiff(entry.relPath)}
                  className={cn(
                    "flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-xs transition",
                    selectedFile === entry.relPath
                      ? "bg-indigo-500/15 text-indigo-400"
                      : "hover:bg-[var(--bg-muted)]",
                  )}
                >
                  <span className="truncate font-mono">{entry.relPath}</span>
                  <span className="ml-2 shrink-0 rounded bg-[var(--bg-muted)] px-1.5 py-0.5 font-mono text-[10px]">
                    {entry.statusCode}
                  </span>
                </button>
              ))
            )}
          </div>

          <div className="flex-1 overflow-auto p-2 font-mono text-[11px]">
            {fileDiff ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="truncate font-semibold">
                    {fileDiff.relPath}
                  </span>
                  <span className="shrink-0">
                    <span className="text-emerald-400">
                      +{fileDiff.additions}
                    </span>{" "}
                    <span className="text-rose-400">-{fileDiff.deletions}</span>
                  </span>
                </div>
                {fileDiff.hunks.map((hunk, i) => (
                  <div
                    key={i}
                    className="overflow-x-auto rounded-md border border-[var(--border)] bg-[var(--bg)]"
                  >
                    <div className="border-b border-[var(--border)] bg-[var(--bg-muted)] px-2 py-1 text-[10px] text-[var(--fg-muted)]">
                      {hunk.header}
                    </div>
                    {hunk.lines.map((line, j) => (
                      <div
                        key={j}
                        className={cn(
                          "whitespace-pre px-2 py-0.5",
                          line.kind === "add" &&
                            "bg-emerald-500/15 text-emerald-300",
                          line.kind === "delete" &&
                            "bg-rose-500/15 text-rose-300",
                        )}
                      >
                        {line.kind === "add"
                          ? "+"
                          : line.kind === "delete"
                            ? "-"
                            : " "}
                        {line.content}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            ) : (
              <div className="py-12 text-center font-sans text-xs text-[var(--fg-muted)]">
                点击上方文件查看结构化 Diff
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1 space-y-2 overflow-y-auto p-3">
          {runtimes.length === 0 ? (
            <div className="py-10 text-center text-xs text-[var(--fg-muted)]">
              当前暂无活跃 Agent Runtime（发送任务后自动按供应商快照拉起）
            </div>
          ) : (
            runtimes.map((rt) => (
              <div
                key={rt.id}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg)] p-2.5 text-xs"
              >
                <div className="flex items-center justify-between font-medium">
                  <span className="truncate">{rt.providerId}</span>
                  <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] text-indigo-400">
                    {rt.status}
                  </span>
                </div>
                <div className="mt-1 space-y-0.5 text-[11px] text-[var(--fg-muted)]">
                  <div>Version: {rt.configVersion}</div>
                  <div>
                    PID: {rt.processId ?? "-"} · 运行中任务: {rt.activeTasks}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </aside>
  );
}
