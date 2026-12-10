import type React from "react";
import { useEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Cpu,
  FolderGit2,
  GitBranch,
  Layers,
  ShieldAlert,
  Square,
  Terminal,
  User,
} from "lucide-react";
import { OrbitLogo } from "@/components/OrbitLogo";
import { MarkdownMessage } from "@/components/markdown/MarkdownMessage";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { ipc } from "@/lib/ipc/client";
import type { ApprovalDecisionKind } from "@/lib/ipc/types";
import { cn } from "@/lib/utils";
import { useChatStore } from "@/stores/chatStore";
import { useProviderStore } from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

interface ChatPaneProps {
  headerActions?: React.ReactNode;
}

const CAPABILITY_CARDS = [
  {
    eyebrow: "Codex Runtime",
    title: "本地 App Server",
    desc: "直连本地 Codex 引擎，多会话并行与实时流式输出",
    meshClass: "oai-mesh-sunrise",
    icon: Terminal,
  },
  {
    eyebrow: "CC Switch",
    title: "零重启热切换",
    desc: "只读同步供应商快照，按会话即时切换模型与线路",
    meshClass: "oai-mesh-dusk",
    icon: Layers,
  },
  {
    eyebrow: "Git Inspector",
    title: "结构化 Diff",
    desc: "右侧抽屉实时浏览工作区文件变更与逐行 Hunk",
    meshClass: "oai-mesh-amber",
    icon: GitBranch,
  },
] as const;

export function ChatPane({ headerActions }: ChatPaneProps) {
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

  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState("gpt-5.3-codex");
  const [effort, setEffort] = useState("medium");
  const [isComposing, setIsComposing] = useState(false);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const [sending, setSending] = useState(false);
  const [composerHeight, setComposerHeight] = useState(156);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerOverlayRef = useRef<HTMLDivElement | null>(null);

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
    estimateSize: () => 112,
    overscan: 8,
  });

  // Track floating composer height so message timeline keeps clean bottom clearance
  useEffect(() => {
    const el = composerOverlayRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      if (h > 0) setComposerHeight(h);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [pendingApprovals.length]);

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

  const sessionStatusLabel =
    activeSession?.status === "running"
      ? "执行中"
      : activeSession?.status === "waiting_approval"
        ? "待审批"
        : activeSession?.status === "error"
          ? "异常"
          : "就绪";

  return (
    <main className="relative flex h-full min-w-0 flex-1 flex-col bg-surface-chat">
      {/* Unified Top Workbench Header — 52px aligned with RightPanel */}
      <header
        className={cn(
          "flex h-[var(--workbench-header-height)] shrink-0 items-center justify-between gap-3 border-b border-hairline bg-surface-titlebar pl-5",
          headerActions ? "pr-3.5" : "pr-5",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] bg-soft-cloud text-ink">
            <FolderGit2 className="h-3.5 w-3.5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h1 className="truncate text-[14px] font-semibold leading-tight tracking-[-0.015em] text-ink">
                {activeSession?.title ?? "Orbit 工作台"}
              </h1>
              {activeSession && (
                <Badge
                  variant={
                    activeSession.status === "error"
                      ? "destructive"
                      : activeSession.status === "running"
                        ? "default"
                        : "secondary"
                  }
                  className="shrink-0 px-2 py-0 text-[10px] leading-[18px]"
                >
                  {sessionStatusLabel}
                </Badge>
              )}
            </div>
            <p className="mt-0.5 truncate text-[11px] leading-tight text-steel">
              {activeWorkspace
                ? `${activeWorkspace.name} · ${activeWorkspace.rootPath}`
                : "在左侧添加项目目录后即可开始与 Codex 对话"}
            </p>
          </div>
        </div>

        {headerActions && (
          <div className="flex shrink-0 items-center gap-2">
            <span
              aria-hidden="true"
              className="h-4 w-px shrink-0 bg-hairline"
            />
            {headerActions}
          </div>
        )}
      </header>

      {/* Ember Guardrail / Error Strip */}
      {errorBanner && (
        <div className="px-6 pt-3">
          <div className="mx-auto flex max-w-[704px] items-center justify-between gap-3 rounded-[6px] border border-danger-border bg-danger-soft px-4 py-2.5 text-xs font-medium text-destructive">
            <div className="flex min-w-0 items-center gap-2">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span className="break-words">{errorBanner}</span>
            </div>
            <button
              type="button"
              onClick={() => setError(null)}
              className="shrink-0 cursor-pointer rounded-full bg-destructive/10 px-2.5 py-1 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive/15"
            >
              关闭
            </button>
          </div>
        </div>
      )}

      {/* Timeline + Floating Composer Area */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="flex-1 overflow-y-auto px-7 pt-6 [scrollbar-gutter:stable]"
          style={{ paddingBottom: composerHeight + 28 }}
        >
          {ids.length === 0 ? (
            <div className="mx-auto max-w-[704px] space-y-8 py-6">
              <div className="mx-auto max-w-xl space-y-3 text-center">
                <div className="inline-flex items-center gap-1.5 rounded-full border border-hairline bg-canvas px-3 py-1 text-[11px] font-medium text-steel">
                  <span className="h-1.5 w-1.5 rounded-full bg-ink" />
                  Coding Agent Desktop Workbench
                </div>
                <h2 className="text-[28px] font-semibold leading-[1.21] tracking-[-0.02em] text-ink">
                  轻量级 Coding Agent 桌面工作台
                </h2>
                <p className="text-[14px] leading-[1.65] text-graphite">
                  直接复用本地 Codex App Server，支持 CC Switch 供应商热刷新与零重启切换、多会话并行及代码 Diff 查看。
                </p>
              </div>

              {/* Editorial Story Cards — matching Nexo 6px cards + gradient mesh artwork */}
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
                {CAPABILITY_CARDS.map((card) => {
                  const IconComp = card.icon;
                  return (
                    <div
                      key={card.title}
                      className="flex flex-col overflow-hidden rounded-[6px] border border-hairline bg-canvas text-left"
                    >
                      <div
                        className={cn(
                          "relative flex h-[68px] w-full items-start justify-between p-3",
                          card.meshClass,
                        )}
                      >
                        <span className="flex h-8 w-8 items-center justify-center rounded-full bg-black/20 backdrop-blur-[2px]">
                          <IconComp className="h-4 w-4 text-white" />
                        </span>
                      </div>
                      <div className="flex flex-1 flex-col space-y-1.5 p-3.5">
                        <div className="text-[11px] font-medium leading-none text-steel">
                          {card.eyebrow}
                        </div>
                        <div className="text-[14px] font-medium leading-snug tracking-[-0.01em] text-ink">
                          {card.title}
                        </div>
                        <div className="text-[11.5px] leading-snug text-graphite">
                          {card.desc}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div
              className="relative mx-auto w-full max-w-[704px]"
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
                    className="absolute top-0 left-0 w-full pb-5"
                    style={{ transform: `translateY(${vItem.start}px)` }}
                  >
                    {isUser ? (
                      <div className="flex items-start gap-3">
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
                          <User className="h-4 w-4" />
                        </div>
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex items-center gap-2">
                            <span className="text-[12.5px] font-semibold text-ink">
                              用户
                            </span>
                          </div>
                          <div className="rounded-[12px] bg-surface-bubble px-4 py-2.5 text-[13.5px] leading-[1.6] tracking-[-0.005em] text-ink">
                            <MarkdownMessage text={text} variant="human" />
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-start gap-3">
                        <div className="oai-mesh-obsidian flex h-8 w-8 shrink-0 items-center justify-center rounded-full">
                          <OrbitLogo
                            variant="mono"
                            className="h-4 w-4 text-white drop-shadow-[0_1px_1px_rgba(0,0,0,0.2)]"
                          />
                        </div>
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex items-center gap-2">
                            <span className="text-[12.5px] font-semibold text-ink">
                              Codex
                            </span>
                            <Badge
                              variant="code"
                              className="px-1.5 py-0 text-[10px]"
                            >
                              {item.msgType}
                            </Badge>
                          </div>
                          <div className="rounded-[6px] border border-hairline bg-card px-4 py-3 text-[13.5px] leading-[1.6] tracking-[-0.005em] text-charcoal">
                            <MarkdownMessage text={text} />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Inline Approval Cards inside timeline flow */}
          {sessionApprovals.length > 0 && (
            <div className="mx-auto mt-4 w-full max-w-[704px] space-y-3">
              {sessionApprovals.map((req) => (
                <div
                  key={req.approvalId}
                  className="space-y-3 rounded-[6px] border border-danger-border bg-card p-5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-semibold text-ink">
                      <ShieldAlert className="h-4 w-4 text-destructive" />
                      <span>权限审批请求：{req.kind}</span>
                    </div>
                    <Badge variant="destructive">等待审批</Badge>
                  </div>
                  <pre className="overflow-x-auto rounded-[6px] border border-hairline bg-surface-code p-3 font-mono text-xs text-charcoal">
                    {req.summary}
                  </pre>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button
                      size="sm"
                      variant="default"
                      onClick={() =>
                        void handleApproval(
                          req.runtimeId,
                          req.approvalId,
                          "accept",
                        )
                      }
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      允许一次
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void handleApproval(
                          req.runtimeId,
                          req.approvalId,
                          "accept_for_session",
                        )
                      }
                    >
                      本会话允许
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      onClick={() =>
                        void handleApproval(
                          req.runtimeId,
                          req.approvalId,
                          "decline",
                        )
                      }
                    >
                      拒绝
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Scroll-to-bottom floating pill */}
        {!pinnedToBottom && ids.length > 0 && (
          <div
            className="pointer-events-none absolute right-0 left-0 z-20 flex justify-center"
            style={{ bottom: composerHeight + 12 }}
          >
            <button
              type="button"
              onClick={() => {
                setPinnedToBottom(true);
                if (scrollRef.current) {
                  scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
                }
              }}
              className="pointer-events-auto inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-hairline bg-canvas/96 px-3.5 py-1.5 text-xs font-medium text-ink shadow-lift backdrop-blur-md transition-colors hover:bg-soft-cloud"
            >
              <ArrowDown className="h-3.5 w-3.5" />
              回到底部
            </button>
          </div>
        )}

        {/* Floating Prompt Composer — Nexo/ChatGPT split backdrop */}
        <div
          ref={composerOverlayRef}
          className="pointer-events-none absolute right-[6px] bottom-0 left-0 z-20 bg-transparent px-6 pt-2 pb-5"
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-1/2 bottom-0 bg-surface-chat"
          />
          <div className="relative mx-auto max-w-[712px]">
            <div className="pointer-events-auto rounded-[24px] border border-hairline bg-surface-input px-4 pt-3 pb-3 shadow-composer transition-colors duration-150">
              <Textarea
                rows={2}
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
                className="min-h-[48px] border-0 bg-transparent px-1 py-1 text-[13.5px] leading-[1.55] shadow-none focus-visible:border-0 focus-visible:ring-0"
              />

              {/* Bottom Monochrome Pill Control Bar */}
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <select
                    value={defaultProviderId ?? ""}
                    onChange={(e) =>
                      void setDefaultProvider(e.target.value || null)
                    }
                    className="h-8 max-w-[190px] cursor-pointer rounded-full border border-hairline bg-soft-cloud px-3 text-xs font-medium text-ink transition-colors hover:bg-surface-pill focus:outline-none focus:ring-2 focus:ring-focus-ring"
                    title="选择供应商（新会话立即生效，无需重启）"
                  >
                    <option value="">默认环境供应商</option>
                    {providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        [{p.source === "ccswitch" ? "CC" : "自定义"}] {p.name}
                      </option>
                    ))}
                  </select>

                  <div className="inline-flex h-8 items-center gap-1.5 rounded-full border border-hairline bg-soft-cloud px-3 text-xs text-ink focus-within:ring-2 focus-within:ring-focus-ring">
                    <Cpu className="h-3.5 w-3.5 shrink-0 text-graphite" />
                    <input
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      className="w-28 bg-transparent font-mono text-[11.5px] text-ink outline-none placeholder:text-mute"
                      placeholder="模型名称"
                    />
                  </div>

                  <select
                    value={effort}
                    onChange={(e) => setEffort(e.target.value)}
                    className="h-8 cursor-pointer rounded-full border border-hairline bg-soft-cloud px-3 text-xs font-medium text-ink transition-colors hover:bg-surface-pill focus:outline-none focus:ring-2 focus:ring-focus-ring"
                    title="推理等级"
                  >
                    <option value="low">推理: Low</option>
                    <option value="medium">推理: Medium</option>
                    <option value="high">推理: High</option>
                  </select>
                </div>

                <div className="flex items-center gap-1.5">
                  {isRunning ? (
                    <Button
                      size="icon"
                      variant="destructive"
                      className="h-8 w-8 shrink-0 rounded-full p-0"
                      onClick={() => void handleInterrupt()}
                      aria-label="停止"
                      title="停止当前执行"
                    >
                      <Square className="h-3 w-3 rounded-[2px] fill-current" />
                    </Button>
                  ) : (
                    <Button
                      size="icon"
                      className="h-8 w-8 shrink-0 rounded-full p-0"
                      aria-label="发送"
                      title="发送"
                      disabled={!prompt.trim() || !activeWorkspaceId || sending}
                      onClick={() => void handleSend()}
                    >
                      <ArrowUp className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}
