import type React from "react";
import { useEffect, useState } from "react";
import { Cpu, FileDiff, Globe, RefreshCw, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ipc, hasDaemonRuntime } from "@/lib/ipc/client";
import type {
  RuntimeInfo,
  StructuredFileDiff,
  WorkingTreeEntry,
} from "@/lib/ipc/types";
import { cn } from "@/lib/utils";
import { type RightPanelTab, useUiStore } from "@/stores/uiStore";
import { useStaticServerStore } from "@/stores/staticServerStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { RequestDiagnostics } from "./RequestDiagnostics";
import { StaticPreviewPanel } from "./StaticPreviewPanel";

interface RightPanelProps {
  headerActions?: React.ReactNode;
}

export function RightPanel({ headerActions }: RightPanelProps) {
  const { activeWorkspaceId } = useWorkspaceStore();
  const { rightPanelTab, setRightPanelTab, setRightPanelOpen } = useUiStore();
  const staticSitesCount = useStaticServerStore((s) => s.sites.length);
  const staticLoading = useStaticServerStore((s) => s.loading);
  const refreshStaticPreview = useStaticServerStore((s) => s.refreshAll);

  const [entries, setEntries] = useState<WorkingTreeEntry[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileDiff, setFileDiff] = useState<StructuredFileDiff | null>(null);
  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([]);
  const [loading, setLoading] = useState(false);

  const loadGit = async () => {
    if (!activeWorkspaceId || !hasDaemonRuntime()) return;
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
    if (!hasDaemonRuntime()) return;
    setLoading(true);
    try {
      const list = await ipc.runtimeList();
      setRuntimes(list);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (rightPanelTab === "diff") {
      void loadGit();
    } else if (rightPanelTab === "runtime") {
      void loadRuntimes();
    } else {
      void refreshStaticPreview();
    }
  }, [activeWorkspaceId, rightPanelTab, refreshStaticPreview]);

  const openDiff = async (relPath: string) => {
    if (!activeWorkspaceId || !hasDaemonRuntime()) return;
    setSelectedFile(relPath);
    const diff = await ipc.diffGetFileHunks(activeWorkspaceId, relPath);
    setFileDiff(diff);
  };

  return (
    <aside className="flex h-full w-[420px] shrink-0 flex-col border-l border-hairline bg-surface-panel">
      {/* Aligned 52px Top Header — mirrors Nexo InspectorDrawer */}
      <header
        className="titlebar-drag flex h-[var(--workbench-header-height)] shrink-0 items-center justify-between gap-2 border-b border-hairline bg-surface-titlebar px-4 select-none"
      >
        <span className="pointer-events-none truncate text-[13px] font-semibold tracking-[-0.01em] text-ink">
          工作区详情
        </span>
        {headerActions ? (
          <div className="titlebar-no-drag flex shrink-0 items-center">
            {headerActions}
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setRightPanelOpen(false)}
            aria-label="关闭详情抽屉"
            className="titlebar-no-drag flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-steel transition-colors hover:bg-soft-cloud hover:text-ink"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </header>

      <Tabs
        value={rightPanelTab}
        onValueChange={(v) => setRightPanelTab(v as RightPanelTab)}
        className="flex min-h-0 flex-1 flex-col"
      >
        {/* Clean Underline Tabs + Refresh Trigger */}
        <div className="flex items-center justify-between gap-2 border-b border-hairline bg-surface-panel px-4">
          <TabsList variant="underline" className="w-auto border-b-0">
            <TabsTrigger value="diff" className="gap-1.5">
              <FileDiff className="h-3.5 w-3.5" />
              代码变更 ({entries.length})
            </TabsTrigger>
            <TabsTrigger value="preview" className="gap-1.5">
              <Globe className="h-3.5 w-3.5" />
              静态预览 ({staticSitesCount})
            </TabsTrigger>
            <TabsTrigger value="runtime" className="gap-1.5">
              <Cpu className="h-3.5 w-3.5" />
              Runtime ({runtimes.length})
            </TabsTrigger>
          </TabsList>

          <Button
            size="icon"
            variant="ghost"
            className="h-7 w-7 shrink-0"
            title={
              rightPanelTab === "diff"
                ? "刷新 Git 变更"
                : rightPanelTab === "preview"
                  ? "刷新静态预览"
                  : "刷新 Runtime"
            }
            aria-label={
              rightPanelTab === "diff"
                ? "刷新 Git 变更"
                : rightPanelTab === "preview"
                  ? "刷新静态预览"
                  : "刷新 Runtime"
            }
            onClick={() =>
              rightPanelTab === "diff"
                ? void loadGit()
                : rightPanelTab === "preview"
                  ? void refreshStaticPreview()
                  : void loadRuntimes()
            }
          >
            <RefreshCw
              className={cn(
                "h-3.5 w-3.5",
                (loading || (rightPanelTab === "preview" && staticLoading)) &&
                  "animate-spin",
              )}
            />
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto px-4 pb-5">
          <TabsContent value="diff" className="space-y-3.5">
            {/* Changed Files Paper Card */}
            <div className="overflow-hidden rounded-[6px] border border-hairline bg-card">
              <div className="flex items-center justify-between border-b border-hairline bg-soft-cloud px-3.5 py-2">
                <span className="text-xs font-medium text-ink">
                  变更文件（{entries.length}）
                </span>
                <Badge variant="outline" className="px-2 py-0 text-[10px]">
                  Git Status
                </Badge>
              </div>
              <div className="max-h-48 overflow-y-auto p-1.5">
                {entries.length === 0 ? (
                  <div className="px-3 py-6 text-center text-xs text-steel">
                    当前工作区干净，暂无未提交变更
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {entries.map((entry) => {
                      const active = selectedFile === entry.relPath;
                      return (
                        <button
                          key={entry.relPath}
                          type="button"
                          onClick={() => void openDiff(entry.relPath)}
                          className={cn(
                            "flex w-full cursor-pointer items-center justify-between gap-2 rounded-[6px] px-2.5 py-1.5 text-left text-xs transition-colors",
                            active
                              ? "bg-soft-cloud font-medium text-ink"
                              : "text-charcoal hover:bg-soft-cloud/60 hover:text-ink",
                          )}
                        >
                          <span className="truncate font-mono text-[11.5px]">
                            {entry.relPath}
                          </span>
                          <Badge
                            variant="code"
                            className="shrink-0 text-[10px]"
                          >
                            {entry.statusCode}
                          </Badge>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* Structured Diff Card */}
            {fileDiff ? (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2 px-0.5 text-xs">
                  <span className="truncate font-mono font-medium text-ink">
                    {fileDiff.relPath}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums">
                    <span className="text-emerald-700 dark:text-emerald-300">
                      +{fileDiff.additions}
                    </span>{" "}
                    <span className="text-destructive">
                      -{fileDiff.deletions}
                    </span>
                  </span>
                </div>

                {fileDiff.hunks.map((hunk, i) => (
                  <div
                    key={i}
                    className="overflow-hidden rounded-[6px] border border-hairline bg-surface-code"
                  >
                    <div className="border-b border-hairline bg-soft-cloud px-3 py-1.5 font-mono text-[10.5px] text-steel">
                      {hunk.header}
                    </div>
                    <div className="overflow-x-auto font-mono text-[11px] leading-[1.55]">
                      {hunk.lines.map((line, j) => (
                        <div
                          key={j}
                          className={cn(
                            "whitespace-pre px-3 py-0.5",
                            line.kind === "add" &&
                              "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
                            line.kind === "delete" &&
                              "bg-danger-soft text-destructive",
                            line.kind !== "add" &&
                              line.kind !== "delete" &&
                              "text-charcoal",
                          )}
                        >
                          <span className="mr-1.5 inline-block w-3 select-none opacity-65">
                            {line.kind === "add"
                              ? "+"
                              : line.kind === "delete"
                                ? "-"
                                : " "}
                          </span>
                          {line.content}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="rounded-[6px] border border-hairline bg-soft-cloud px-4 py-10 text-center text-xs text-steel">
                点击上方变更文件查看结构化 Diff
              </div>
            )}
          </TabsContent>

          <TabsContent value="preview" className="space-y-3">
            <StaticPreviewPanel />
          </TabsContent>

          <TabsContent value="runtime" className="space-y-3">
            <RequestDiagnostics />
            {runtimes.length === 0 ? (
              <div className="rounded-[6px] border border-hairline bg-soft-cloud px-4 py-10 text-center text-xs text-steel">
                当前暂无活跃 Agent Runtime（发送任务后自动按供应商快照拉起）
              </div>
            ) : (
              runtimes.map((rt) => (
                <Card key={rt.id}>
                  <CardHeader className="pb-2">
                    <div className="flex items-center justify-between gap-2">
                      <CardTitle className="truncate text-[13px]">
                        {rt.providerId}
                      </CardTitle>
                      <Badge
                        variant={
                          rt.status === "running" || rt.status === "ready"
                            ? "default"
                            : "outline"
                        }
                        className="text-[10px]"
                      >
                        {rt.status}
                      </Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-1.5 text-[11.5px] text-steel">
                    <div className="flex items-center justify-between rounded-[6px] bg-soft-cloud px-3 py-2 font-mono text-[11px]">
                      <span className="text-graphite">Config Version</span>
                      <span className="font-medium text-ink">
                        {rt.configVersion}
                      </span>
                    </div>
                    <div className="flex items-center justify-between px-1 font-mono text-[11px] tabular-nums">
                      <span>{rt.processId === null ? "内置运行时" : `PID: ${rt.processId}`}</span>
                      <span>运行中任务: {rt.activeTasks}</span>
                    </div>
                  </CardContent>
                </Card>
              ))
            )}
          </TabsContent>
        </div>
      </Tabs>
    </aside>
  );
}
