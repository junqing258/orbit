import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  FileText,
  FolderGit2,
  GitBranch,
  Image as ImageIcon,
  Layers,
  Paperclip,
  Plus,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { MarkdownMessage } from "@/components/markdown/MarkdownMessage";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { ipc, isTauriRuntime } from "@/lib/ipc/client";
import type {
  ApprovalDecisionKind,
  ProviderModel,
  TurnAttachment,
} from "@/lib/ipc/types";
import { cn } from "@/lib/utils";
import { useChatStore } from "@/stores/chatStore";
import { useMessageQueueStore } from "@/stores/messageQueueStore";
import { ApprovalPanel } from "./ApprovalPanel";
import { ApprovalPolicyPicker } from "./ApprovalPolicyPicker";
import { AssistantTurn } from "./AssistantTurn";
import { ContextUsageRing } from "./ContextUsageRing";
import { MessageQueue } from "./MessageQueue";
import { ProviderModelPicker } from "./ProviderModelPicker";
import {
  buildSessionTimeline,
  getMessageText,
} from "./messagePresentation";
import {
  getProviderModelsKey,
  useProviderStore,
} from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { useSettingsStore } from "@/stores/settingsStore";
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

const EFFORT_OPTIONS = [
  { value: "low", short: "低", label: "低 · Low" },
  { value: "medium", short: "中", label: "中 · Medium" },
  { value: "high", short: "高", label: "高 · High" },
  { value: "max", short: "极高", label: "极高 · Max" },
] as const;

const DEFAULT_EFFORT_VALUES = ["low", "medium", "high"] as const;

const DEFAULT_MODEL_PRESETS: ProviderModel[] = [
  { id: "gpt-5.3-codex", displayName: null, reasoningLevels: [] },
  { id: "gpt-5.4", displayName: null, reasoningLevels: [] },
  { id: "o3", displayName: null, reasoningLevels: [] },
];

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;

function toTurnAttachment(path: string, fallbackName?: string): TurnAttachment {
  const name =
    path.split(/[/\\]/).filter(Boolean).pop() ?? fallbackName ?? path;
  return {
    path,
    name,
    kind: IMAGE_EXT_RE.test(name) ? "image" : "file",
  };
}

function readMessageAttachments(
  content: Record<string, unknown>,
): TurnAttachment[] {
  if (!Array.isArray(content.attachments)) return [];
  return content.attachments.filter(
    (item): item is TurnAttachment =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as TurnAttachment).path === "string" &&
      typeof (item as TurnAttachment).name === "string",
  );
}

export function ChatPane({ headerActions }: ChatPaneProps) {
  const { workspaces, activeWorkspaceId } = useWorkspaceStore();
  const {
    sessionsByWorkspace,
    activeSessionId,
    createSession,
    scrollOffsets,
    saveScrollOffset,
  } = useSessionStore();
  const {
    ids,
    entities,
    pendingApprovals,
    tokenUsageBySession,
    errorBanner,
    removeApproval,
    setError,
  } = useChatStore();
  const {
    providers,
    defaultProviderId,
    modelsByProvider,
    loadingModelsKey,
    setDefaultProvider,
    fetchModelsForProvider,
  } = useProviderStore();
  const { settings } = useSettingsStore();
  const {
    dispatching,
    timings,
    messageRowKeys,
    enqueue,
    pause: pauseQueue,
  } = useMessageQueueStore();

  const [prompt, setPrompt] = useState("");
  const [attachments, setAttachments] = useState<TurnAttachment[]>([]);
  const [model, setModel] = useState("gpt-5.3-codex");
  const [effort, setEffort] = useState("medium");
  const [isComposing, setIsComposing] = useState(false);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const [sending, setSending] = useState(false);
  const [composerHeight, setComposerHeight] = useState(148);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerOverlayRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastProviderSignatureRef = useRef<string | null>(null);

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const activeProvider = providers.find((p) => p.id === defaultProviderId);
  const providerKey = getProviderModelsKey(defaultProviderId);
  const isLoadingModels = loadingModelsKey === providerKey;

  const availableModels = useMemo<ProviderModel[]>(() => {
    const cached = modelsByProvider[providerKey];
    if (cached && cached.length > 0) {
      return cached;
    }
    if (activeProvider) {
      const list: ProviderModel[] = [...(activeProvider.models ?? [])];
      if (
        activeProvider.defaultModel &&
        !list.some((m) => m.id === activeProvider.defaultModel)
      ) {
        list.unshift({
          id: activeProvider.defaultModel,
          displayName: null,
          reasoningLevels: [],
        });
      }
      if (list.length > 0) {
        return list;
      }
    }
    return DEFAULT_MODEL_PRESETS;
  }, [modelsByProvider, providerKey, activeProvider]);

  const selectedModelMeta = useMemo(
    () => availableModels.find((m) => m.id === model),
    [availableModels, model],
  );

  const effortOptions = useMemo(() => {
    const allowed =
      selectedModelMeta?.reasoningLevels &&
      selectedModelMeta.reasoningLevels.length > 0
        ? selectedModelMeta.reasoningLevels
        : [...DEFAULT_EFFORT_VALUES];
    const matched = EFFORT_OPTIONS.filter((opt) => allowed.includes(opt.value));
    return matched.length > 0
      ? matched
      : EFFORT_OPTIONS.filter((opt) =>
          (DEFAULT_EFFORT_VALUES as readonly string[]).includes(opt.value),
        );
  }, [selectedModelMeta]);

  const effortShort =
    EFFORT_OPTIONS.find((opt) => opt.value === effort)?.short ?? "中";

  // Fetch models and sync active model whenever the selected provider changes or updates
  useEffect(() => {
    const signature = `${providerKey}:${activeProvider?.configVersion ?? "none"}`;
    const providerChanged = lastProviderSignatureRef.current !== signature;
    lastProviderSignatureRef.current = signature;

    let initialPreferred: string | null = null;
    if (providerChanged) {
      initialPreferred =
        activeProvider?.defaultModel ??
        availableModels[0]?.id ??
        DEFAULT_MODEL_PRESETS[0].id;
      setModel(initialPreferred);
    }

    let cancelled = false;
    void fetchModelsForProvider(defaultProviderId).then((fetched) => {
      if (cancelled || !fetched.length || !providerChanged) return;
      if (!activeProvider?.defaultModel) {
        const nextDefault = fetched[0].id;
        setModel((curr) => (curr === initialPreferred ? nextDefault : curr));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    providerKey,
    defaultProviderId,
    activeProvider?.configVersion,
    activeProvider?.defaultModel,
    fetchModelsForProvider,
  ]);

  // Keep reasoning effort valid when switching to a model with restricted reasoningLevels
  useEffect(() => {
    if (!effortOptions.some((opt) => opt.value === effort)) {
      const fallback =
        effortOptions.find((opt) => opt.value === "medium")?.value ??
        effortOptions[0]?.value ??
        "medium";
      setEffort(fallback);
    }
  }, [effortOptions, effort]);
  const activeSession = activeWorkspaceId
    ? (sessionsByWorkspace[activeWorkspaceId] ?? []).find(
        (s) => s.id === activeSessionId,
      )
    : undefined;
  const activeDispatch = activeSessionId
    ? dispatching[activeSessionId]
    : undefined;
  const isRunning = activeSession?.status === "running";
  const isBusy =
    isRunning ||
    activeSession?.status === "waiting_approval" ||
    Boolean(activeDispatch);
  const sessionMessages = useMemo(
    () =>
      ids
        .map((id) => entities[id])
        .filter(
          (item): item is NonNullable<typeof item> =>
            Boolean(item) &&
            (!activeSessionId || item.sessionId === activeSessionId),
        ),
    [ids, entities, activeSessionId],
  );
  const activeSessionTokenUsage = activeSessionId
    ? tokenUsageBySession[activeSessionId]
    : undefined;
  const timeline = useMemo(
    () =>
      buildSessionTimeline({
        sessionId: activeSessionId,
        messages: sessionMessages,
        dispatching: activeDispatch,
        timings,
        messageRowKeys,
        isBusy,
      }),
    [
      activeSessionId,
      sessionMessages,
      activeDispatch,
      timings,
      messageRowKeys,
      isBusy,
    ],
  );

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [prompt]);

  const virtualizer = useVirtualizer({
    count: timeline.length,
    getItemKey: index => timeline[index].id,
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
    } else if (timeline.length > 0) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeSessionId]);

  // Stick to bottom when streaming or composer overlay grows if user hasn't scrolled up
  useEffect(() => {
    if (!pinnedToBottom || timeline.length === 0) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [timeline, entities, pinnedToBottom, composerHeight]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (activeSessionId) {
      saveScrollOffset(activeSessionId, el.scrollTop);
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setPinnedToBottom(distanceFromBottom < 48);
  };

  const appendAttachments = (incoming: TurnAttachment[]) => {
    if (!incoming.length) return;
    setAttachments((prev) => {
      const seen = new Set(prev.map((item) => item.path));
      const added = incoming.filter((item) => !seen.has(item.path));
      return added.length ? [...prev, ...added] : prev;
    });
  };

  const handlePickAttachments = async () => {
    if (isTauriRuntime()) {
      try {
        const picked = await ipc.pickFiles();
        appendAttachments(picked.map((p) => toTurnAttachment(p)));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    fileInputRef.current?.click();
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (files.length > 0) {
      appendAttachments(
        files.map((file) => {
          const filePath =
            (file as File & { path?: string }).path || file.name;
          return toTurnAttachment(filePath, file.name);
        }),
      );
    }
    e.target.value = "";
  };

  const handleRemoveAttachment = (path: string) => {
    setAttachments((prev) => prev.filter((item) => item.path !== path));
  };

  const hasSendableInput = Boolean(prompt.trim()) || attachments.length > 0;

  const handleSend = async () => {
    const trimmed = prompt.trim();
    const currentAttachments = attachments;
    if (
      (!trimmed && currentAttachments.length === 0) ||
      sending ||
      !activeWorkspaceId
    ) {
      return;
    }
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
        void useChatStore.getState().loadSessionMessages(sid);
      }
      enqueue(sid, {
        prompt: trimmed,
        providerId: defaultProviderId,
        model,
        reasoningEffort: effort,
        approvalPolicy: settings.approvalPolicy,
        ...(currentAttachments.length > 0
          ? { attachments: currentAttachments }
          : {}),
      });
      setPrompt("");
      setAttachments([]);
      setPinnedToBottom(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const handleInterrupt = async () => {
    if (!activeSessionId) return;
    try {
      await useMessageQueueStore.getState().stop(activeSessionId);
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
      if (decision === "decline" && activeSessionId) pauseQueue(activeSessionId);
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
      {/* Unified Top Workbench Header — 52px integrated titlebar aligned with RightPanel */}
      <header
        data-tauri-drag-region
        className={cn(
          "titlebar-drag flex h-[var(--workbench-header-height)] shrink-0 items-center justify-between gap-3 border-b border-hairline bg-surface-titlebar pl-5 select-none",
          headerActions ? "pr-3.5" : "pr-5",
        )}
      >
        <div
          data-tauri-drag-region
          className="flex min-w-0 flex-1 items-center gap-2.5"
        >
          <div className="pointer-events-none flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] bg-soft-cloud text-ink">
            <FolderGit2 className="h-3.5 w-3.5" />
          </div>
          <div className="pointer-events-none min-w-0">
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
          <div className="titlebar-no-drag flex shrink-0 items-center gap-2">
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
          className="chat-gutter flex-1 overflow-y-auto pt-8 [scrollbar-gutter:stable_both-edges]"
          style={{ paddingBottom: composerHeight + 28 }}
        >
          {timeline.length === 0 ? (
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
              className="chat-content relative"
              style={{ height: `${virtualizer.getTotalSize()}px` }}
            >
              {virtualizer.getVirtualItems().map((vItem) => {
                const row = timeline[vItem.index];
                const isUser = row.kind === "user";

                return (
                  <div
                    key={row.id}
                    data-index={vItem.index}
                    ref={virtualizer.measureElement}
                    className={cn(
                      "absolute top-0 left-0 w-full",
                      isUser ? "pb-12" : "pb-10",
                    )}
                    style={{ transform: `translateY(${vItem.start}px)` }}
                  >
                    {row.kind === "user" ? (
                      <div className="flex justify-end" aria-label="用户消息">
                        <div className="min-w-0 max-w-[90%] space-y-2 rounded-[24px] bg-surface-bubble px-5 py-3 text-ink sm:max-w-[85%]">
                          {(() => {
                            const msgAttachments = readMessageAttachments(
                              row.message.content,
                            );
                            const msgText = getMessageText(row.message);
                            return (
                              <>
                                {msgAttachments.length > 0 && (
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {msgAttachments.map((att) => (
                                      <span
                                        key={att.path}
                                        title={att.path}
                                        className="inline-flex max-w-[220px] items-center gap-1.5 rounded-full border border-hairline bg-canvas/80 px-2.5 py-0.5 text-[11.5px] text-charcoal"
                                      >
                                        {att.kind === "image" ? (
                                          <ImageIcon className="h-3 w-3 shrink-0 text-steel" />
                                        ) : (
                                          <Paperclip className="h-3 w-3 shrink-0 text-steel" />
                                        )}
                                        <span className="truncate">
                                          {att.name}
                                        </span>
                                      </span>
                                    ))}
                                  </div>
                                )}
                                {msgText && (
                                  <MarkdownMessage
                                    text={msgText}
                                    variant="human"
                                  />
                                )}
                              </>
                            );
                          })()}
                        </div>
                      </div>
                    ) : (
                      <AssistantTurn
                        messages={row.messages}
                        running={isBusy && vItem.index === timeline.length - 1}
                        timing={
                          row.user
                            ? (timings[row.user.id] ??
                              (activeDispatch &&
                              (row.user.id === activeDispatch.id ||
                                row.id === `${activeDispatch.id}:reply`)
                                ? { startedAt: activeDispatch.startedAt }
                                : undefined))
                            : undefined
                        }
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Scroll-to-bottom floating pill */}
        {!pinnedToBottom && timeline.length > 0 && (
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
              className="pointer-events-auto inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-hairline bg-canvas/96 text-ink shadow-lift backdrop-blur-md transition-colors hover:bg-soft-cloud"
            >
              <ArrowDown className="h-[18px] w-[18px]" />
              <span className="sr-only">回到底部</span>
            </button>
          </div>
        )}

        {/* Floating Prompt Composer — minimal Codex/ChatGPT card */}
        <div
          ref={composerOverlayRef}
          className="chat-gutter pointer-events-none absolute inset-x-0 bottom-0 z-20 max-h-full overflow-y-auto bg-transparent pt-2 pb-5 [scrollbar-gutter:stable_both-edges]"
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-gradient-to-t from-surface-chat from-55% to-transparent"
          />
          <div className="chat-content relative">
            {activeSessionId && <MessageQueue key={activeSessionId} sessionId={activeSessionId} />}
            <ApprovalPanel
              approvals={sessionApprovals}
              onRespond={handleApproval}
            />
            <div className="pointer-events-auto rounded-[22px] border border-hairline bg-surface-input px-4 pt-3.5 pb-2.5 shadow-composer transition-colors duration-150 focus-within:border-ink/20">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                aria-label="选择文件附件"
                onChange={handleFileInputChange}
                className="hidden"
              />

              {attachments.length > 0 && (
                <div
                  aria-label="已选文件附件"
                  className="mb-2 flex flex-wrap items-center gap-1.5"
                >
                  {attachments.map((att) => (
                    <span
                      key={att.path}
                      title={att.path}
                      className="inline-flex max-w-[220px] items-center gap-1.5 rounded-full border border-hairline bg-soft-cloud py-1 pr-1.5 pl-2.5 text-[12px] text-ink"
                    >
                      {att.kind === "image" ? (
                        <ImageIcon className="h-3.5 w-3.5 shrink-0 text-steel" />
                      ) : (
                        <FileText className="h-3.5 w-3.5 shrink-0 text-steel" />
                      )}
                      <span className="truncate">{att.name}</span>
                      <button
                        type="button"
                        aria-label={`移除附件 ${att.name}`}
                        onClick={() => handleRemoveAttachment(att.path)}
                        className="flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full text-steel transition-colors hover:bg-canvas hover:text-ink"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <Textarea
                ref={textareaRef}
                rows={1}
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
                placeholder="和 Codex 一起工作"
                className="min-h-[44px] border-0 bg-transparent px-1 py-0.5 text-[14px] leading-[1.55] tracking-[-0.01em] text-ink shadow-none placeholder:text-mute/75 focus-visible:border-0 focus-visible:ring-0"
              />

              {/* Inline Control Bar — layout aligned with reference screenshot */}
              <div className="mt-2 flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1">
                  <button
                    type="button"
                    aria-label="添加文件附件"
                    title="添加文件附件"
                    onClick={() => void handlePickAttachments()}
                    className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-graphite transition-colors hover:bg-soft-cloud hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                  >
                    <Plus className="h-[18px] w-[18px] stroke-[1.75]" />
                  </button>

                  <ApprovalPolicyPicker onError={setError} />
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <ProviderModelPicker
                    providers={providers}
                    defaultProviderId={defaultProviderId}
                    modelsByProvider={modelsByProvider}
                    defaultModelPresets={DEFAULT_MODEL_PRESETS}
                    isLoadingModels={isLoadingModels}
                    model={model}
                    effort={effort}
                    effortOptions={effortOptions}
                    effortShort={effortShort}
                    onSelectProvider={(id) => void setDefaultProvider(id)}
                    onSelectModel={setModel}
                    onSelectEffort={setEffort}
                    onRefreshModels={(id) =>
                      void fetchModelsForProvider(id, true)
                    }
                  />

                  <ContextUsageRing
                    model={model}
                    messages={sessionMessages}
                    draftText={prompt}
                    usage={activeSessionTokenUsage}
                  />

                  {isBusy && (
                    <Button
                      size="icon"
                      variant="default"
                      className="h-8 w-8 shrink-0 rounded-full p-0"
                      onClick={() => void handleInterrupt()}
                      aria-label="停止"
                      title="停止当前执行"
                    >
                      <Square className="h-3 w-3 rounded-[2px] fill-current" />
                    </Button>
                  )}
                  {(!isBusy || hasSendableInput) && (
                    <button
                      type="button"
                      aria-label={isBusy ? "加入队列" : "发送"}
                      title={isBusy ? "加入队列，当前回复结束后发送" : "发送"}
                      disabled={!hasSendableInput || !activeWorkspaceId || sending}
                      onClick={() => void handleSend()}
                      className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors hover:opacity-85 active:opacity-75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:pointer-events-none disabled:bg-ink/20 disabled:text-canvas dark:disabled:bg-white/20 dark:disabled:text-black/75"
                    >
                      <ArrowUp className="h-4 w-4 stroke-[2]" />
                    </button>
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
