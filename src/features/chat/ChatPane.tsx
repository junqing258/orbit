import { useEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertTriangle,
  ArrowDown,
  Check,
  PanelRight,
  Send,
  ShieldAlert,
  Square,
  X,
} from "lucide-react";
import { MarkdownMessage } from "@/components/markdown/MarkdownMessage";
import { ipc } from "@/lib/ipc/client";
import type { ApprovalDecisionKind } from "@/lib/ipc/types";
import { cn } from "@/lib/utils";
import { useChatStore } from "@/stores/chatStore";
import { useProviderStore } from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { useUiStore } from "@/stores/uiStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

export function ChatPane() {
  const { workspaces, activeWorkspaceId } = useWorkspaceStore();
  const {
    sessionsByWorkspace,
    activeSessionId,
    createSession,
    updateSessionStatus,
    scrollOffsets,
    saveScrollOffset,
  } = useSessionStore();
  const {
    ids,
    entities,
    pendingApprovals,
    errorBanner,
    appendMessage,
    removeApproval,
    setError,
  } = useChatStore();
  const { providers, defaultProviderId, setDefaultProvider } =
    useProviderStore();
  const { rightPanelOpen, toggleRightPanel } = useUiStore();

  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState("gpt-5.3-codex");
  const [effort, setEffort] = useState("medium");
  const [isComposing, setIsComposing] = useState(false);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const [sending, setSending] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const activeSession = activeWorkspaceId
    ? (sessionsByWorkspace[activeWorkspaceId] ?? []).find(
        (s) => s.id === activeSessionId,
      )
    : undefined;
  const isRunning = activeSession?.status === "running";

  const virtualizer = useVirtualizer({
    count: ids.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 96,
    overscan: 8,
  });

  // Restore scroll position on session switch
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !activeSessionId) return;
    const saved = scrollOffsets[activeSessionId];
    if (typeof saved === "number") {
      el.scrollTop = saved;
    } else if (ids.length > 0) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeSessionId]);

  // Stick to bottom when streaming if user hasn't scrolled up
  useEffect(() => {
    if (!pinnedToBottom || ids.length === 0) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [ids.length, entities, pinnedToBottom]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (activeSessionId) {
      saveScrollOffset(activeSessionId, el.scrollTop);
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setPinnedToBottom(distanceFromBottom < 48);
  };

  const handleSend = async () => {
    const trimmed = prompt.trim();
    if (!trimmed || sending || !activeWorkspaceId) return;
    setSending(true);
    setError(null);
    try {
      let sid = activeSessionId;
      if (!sid) {
        const created = await createSession(activeWorkspaceId, {
          providerId: defaultProviderId,
          model,
        });
        sid = created.id;
      }
      setPrompt("");
      setPinnedToBottom(true);
      const res = await ipc.agentSendTurn({
        sessionId: sid,
        prompt: trimmed,
        providerId: defaultProviderId,
        model,
        reasoningEffort: effort,
      });
      appendMessage(res.userMessage);
      updateSessionStatus(sid, "running");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const handleInterrupt = async () => {
    if (!activeSessionId) return;
    try {
      await ipc.agentInterruptTurn(activeSessionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleApproval = async (
    runtimeId: string,
    approvalId: string,
    decision: ApprovalDecisionKind,
  ) => {
    try {
      await ipc.agentRespondApproval(runtimeId, approvalId, decision);
      removeApproval(approvalId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const sessionApprovals = pendingApprovals.filter(
    (a) => !activeSessionId || a.sessionId === activeSessionId,
  );

  return (
    <main className="flex h-full min-w-0 flex-1 flex-col bg-[var(--bg)]">
      {/* Top Bar */}
      <header className="flex items-center justify-between border-b border-[var(--border)] px-4 py-2.5">
        <div className="min-w-0">
          <div className="truncate text-sm font-medium">
            {activeSession?.title ?? "Orbit 工作台"}
          </div>
          <div className="truncate text-xs text-[var(--fg-muted)]">
            {activeWorkspace
              ? activeWorkspace.rootPath
              : "在左侧添加项目目录后即可开始与 Codex 对话"}
          </div>
        </div>

        <button
          type="button"
          onClick={toggleRightPanel}
          title="切换右侧辅助面板（Diff / Runtime）"
          className={cn(
            "inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] px-2.5 py-1 text-xs transition",
            rightPanelOpen
              ? "bg-indigo-500/15 text-indigo-400"
              : "text-[var(--fg-muted)] hover:bg-[var(--bg-muted)] hover:text-[var(--fg)]",
          )}
        >
          <PanelRight className="h-3.5 w-3.5" />
          变更与状态
        </button>
      </header>

      {/* Error banner */}
      {errorBanner && (
        <div className="flex items-center justify-between gap-2 border-b border-rose-500/30 bg-rose-500/10 px-4 py-2 text-xs text-rose-300">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{errorBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setError(null)}
            className="rounded p-0.5 hover:bg-rose-500/20"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Virtualized message stream */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="relative flex-1 overflow-y-auto px-4 py-4"
      >
        {ids.length === 0 ? (
          <div className="mx-auto flex h-full max-w-xl flex-col items-center justify-center text-center">
            <div className="mb-2 text-base font-medium">
              轻量级 Coding Agent 桌面工作台
            </div>
            <p className="text-xs leading-relaxed text-[var(--fg-muted)]">
              直接复用本地 Codex App Server，支持 CC Switch 供应商热刷新与零重启切换、多会话并行及代码 Diff 查看。
            </p>
          </div>
        ) : (
          <div
            className="relative mx-auto w-full max-w-3xl"
            style={{ height: `${virtualizer.getTotalSize()}px` }}
          >
            {virtualizer.getVirtualItems().map((vItem) => {
              const item = entities[ids[vItem.index]];
              if (!item) return null;
              const text =
                typeof item.content.text === "string"
                  ? item.content.text
                  : JSON.stringify(item.content, null, 2);
              const isUser = item.role === "user";

              return (
                <div
                  key={item.id}
                  data-index={vItem.index}
                  ref={virtualizer.measureElement}
                  className="absolute top-0 left-0 w-full pb-3"
                  style={{ transform: `translateY(${vItem.start}px)` }}
                >
                  <div
                    className={cn(
                      "rounded-xl border px-4 py-3",
                      isUser
                        ? "ml-12 border-indigo-500/30 bg-indigo-500/10"
                        : "border-[var(--border)] bg-[var(--bg-subtle)]",
                    )}
                  >
                    <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--fg-muted)]">
                      <span className="font-medium uppercase">
                        {isUser ? "You" : `Codex · ${item.msgType}`}
                      </span>
                    </div>
                    <MarkdownMessage text={text} />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {!pinnedToBottom && ids.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setPinnedToBottom(true);
              if (scrollRef.current) {
                scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
              }
            }}
            className="fixed right-8 bottom-36 inline-flex items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--bg-subtle)] px-3 py-1 text-xs shadow-md hover:bg-[var(--bg-muted)]"
          >
            <ArrowDown className="h-3.5 w-3.5" />
            回到底部
          </button>
        )}
      </div>

      {/* Inline Approval Cards */}
      {sessionApprovals.length > 0 && (
        <div className="mx-auto w-full max-w-3xl space-y-2 px-4 pb-2">
          {sessionApprovals.map((req) => (
            <div
              key={req.approvalId}
              className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs"
            >
              <div className="mb-1.5 flex items-center gap-1.5 font-medium text-amber-300">
                <ShieldAlert className="h-4 w-4" />
                权限审批请求：{req.kind}
              </div>
              <div className="mb-2.5 font-mono text-[11px] text-[var(--fg)]">
                {req.summary}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    void handleApproval(req.runtimeId, req.approvalId, "accept")
                  }
                  className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-white hover:bg-emerald-500"
                >
                  <Check className="h-3.5 w-3.5" />
                  允许一次
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void handleApproval(
                      req.runtimeId,
                      req.approvalId,
                      "accept_for_session",
                    )
                  }
                  className="rounded-md border border-emerald-500/40 px-2.5 py-1 text-emerald-300 hover:bg-emerald-500/15"
                >
                  本会话允许
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void handleApproval(req.runtimeId, req.approvalId, "decline")
                  }
                  className="rounded-md border border-rose-500/40 px-2.5 py-1 text-rose-300 hover:bg-rose-500/15"
                >
                  拒绝
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Composer */}
      <div className="border-t border-[var(--border)] px-4 py-3">
        <div className="mx-auto max-w-3xl rounded-xl border border-[var(--border)] bg-[var(--bg-subtle)] p-2.5 focus-within:border-indigo-500/60">
          <textarea
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onCompositionStart={() => setIsComposing(true)}
            onCompositionEnd={() => setIsComposing(false)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !isComposing &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder="输入任务指令（Enter 发送，Shift+Enter 换行，支持中文输入法）..."
            className="w-full resize-none bg-transparent text-sm outline-none placeholder:text-[var(--fg-muted)]"
          />

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <select
                value={defaultProviderId ?? ""}
                onChange={(e) =>
                  void setDefaultProvider(e.target.value || null)
                }
                className="rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-xs outline-none"
                title="选择供应商（新会话立即生效，无需重启）"
              >
                <option value="">默认环境供应商</option>
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    [{p.source === "ccswitch" ? "CC" : "自定义"}] {p.name}
                  </option>
                ))}
              </select>

              <input
                value={model}
                onChange={(e) => setModel(e.target.value)}
                className="w-36 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-xs outline-none"
                placeholder="模型名称"
              />

              <select
                value={effort}
                onChange={(e) => setEffort(e.target.value)}
                className="rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-xs outline-none"
                title="推理等级"
              >
                <option value="low">推理: Low</option>
                <option value="medium">推理: Medium</option>
                <option value="high">推理: High</option>
              </select>
            </div>

            <div className="flex items-center gap-2">
              {isRunning ? (
                <button
                  type="button"
                  onClick={() => void handleInterrupt()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500"
                >
                  <Square className="h-3 w-3 fill-current" />
                  停止
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!prompt.trim() || !activeWorkspaceId || sending}
                  onClick={() => void handleSend()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-[var(--accent-fg)] transition hover:opacity-90 disabled:opacity-40"
                >
                  <Send className="h-3.5 w-3.5" />
                  发送
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}
