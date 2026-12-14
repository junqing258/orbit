import type React from "react";
import * as ContextMenu from "@radix-ui/react-context-menu";
import { menuItemClass, menuSurfaceClass } from "@/components/ui/menu-styles";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertTriangle,
  ArrowUp,
  AtSign,
  CheckCircle2,
  FileText,
  Folder,
  FolderGit2,
  GitBranch,
  Image as ImageIcon,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { BotMascot } from "@/components/BotMascot";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { hasDaemonRuntime, hasNativeDesktop, ipc } from "@/lib/ipc/client";
import type {
  ApprovalDecisionKind,
  ApprovalPolicy,
  CustomSlashCommand,
  ProviderModel,
  SandboxMode,
  TurnAttachment,
  WorkspaceFileEntry,
} from "@/lib/ipc/types";
import { cn } from "@/lib/utils";
import { useChatStore } from "@/stores/chatStore";
import { useMessageQueueStore } from "@/stores/messageQueueStore";
import {
  getProviderModelsKey,
  useProviderStore,
} from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { type ThemeMode, useUiStore } from "@/stores/uiStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { ApprovalPanel } from "./ApprovalPanel";
import { ApprovalPolicyPicker } from "./ApprovalPolicyPicker";
import { ChatTimeline, type ChatTimelineHandle } from "./ChatTimeline";
import {
  ComposerCommandMenu,
  type ComposerMenuModel,
  type MentionMenuItem,
} from "./ComposerCommandMenu";
import { ComposerPlusIcon, ComposerSlashIcon } from "./ComposerIcons";
import {
  detectComposerTrigger,
  replaceTriggerRange,
  triggerKey,
} from "./composerTriggers";
import { ContextUsageRing } from "./ContextUsageRing";
import { MessageQueue } from "./MessageQueue";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { buildSessionTimeline, getMessageText, isResponse, type PendingDispatchMessage } from "./messagePresentation";
import {
  buildBuiltinAgentPrompt,
  buildSlashArgOptions,
  buildSlashMenuItems,
  expandCustomPromptTemplate,
  filterSlashMenuItems,
  parseSlashInvocation,
  type SlashArgOption,
  type SlashMenuItem,
} from "./slashCommands";

// Share in-flight requests across remounts and keep a bounded per-turn cache.
const nextStepRequests = new Map<string, Promise<string | null>>();
function requestNextStep(key: string, sessionId: string, context: { role: string; text: string }[]) {
  let request = nextStepRequests.get(key);
  if (!request) {
    request = ipc.sessionSuggestNextStep(sessionId, context).catch(() => null);
    nextStepRequests.set(key, request);
    if (nextStepRequests.size > 100) nextStepRequests.delete(nextStepRequests.keys().next().value!);
  }
  return request;
}

interface ChatPaneProps {
  headerActions?: React.ReactNode;
}

const EFFORT_OPTIONS = [
  { value: "low", short: "低", label: "低 · Low" },
  { value: "medium", short: "中", label: "中 · Medium" },
  { value: "high", short: "高", label: "高 · High" },
  { value: "max", short: "极高", label: "极高 · Max" },
] as const;

const EFFORT_ALIASES: Record<string, string> = {
  low: "low",
  "低": "low",
  medium: "medium",
  med: "medium",
  "中": "medium",
  high: "high",
  "高": "high",
  max: "max",
  "极高": "max",
};

const APPROVAL_LABELS: Record<ApprovalPolicy, string> = {
  "on-request": "按需审批",
  untrusted: "严格审批",
  never: "自动放行",
};

const SANDBOX_LABELS: Record<SandboxMode, string> = {
  "read-only": "只读",
  "workspace-write": "工作区可写",
  "danger-full-access": "完全访问",
};

const THEME_LABELS: Record<ThemeMode, string> = {
  light: "浅色画布",
  dark: "深色画布",
  system: "跟随系统",
};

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

export function ChatPane({ headerActions }: ChatPaneProps) {
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const sessionsByWorkspace = useSessionStore((s) => s.sessionsByWorkspace);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const createSession = useSessionStore((s) => s.createSession);
  const renameSession = useSessionStore((s) => s.renameSession);
  const ids = useChatStore((s) => s.ids);
  const entities = useChatStore((s) => s.entities);
  const pendingApprovals = useChatStore((s) => s.pendingApprovals);
  const activeSessionTokenUsage = useChatStore((s) =>
    activeSessionId ? s.tokenUsageBySession[activeSessionId] : undefined,
  );
  const errorBanner = useChatStore((s) => s.errorBanner);
  const removeApproval = useChatStore((s) => s.removeApproval);
  const setError = useChatStore((s) => s.setError);
  const providers = useProviderStore((s) => s.providers);
  const defaultProviderId = useProviderStore((s) => s.defaultProviderId);
  const modelsByProvider = useProviderStore((s) => s.modelsByProvider);
  const loadingModelsKey = useProviderStore((s) => s.loadingModelsKey);
  const setDefaultProvider = useProviderStore((s) => s.setDefaultProvider);
  const fetchModelsForProvider = useProviderStore(
    (s) => s.fetchModelsForProvider,
  );
  const settings = useSettingsStore((s) => s.settings);
  const updateSettings = useSettingsStore((s) => s.updateSettings);
  const approvalPolicy = settings.approvalPolicy;
  const sandboxMode = settings.sandboxMode;
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const setRightPanelOpen = useUiStore((s) => s.setRightPanelOpen);
  const setRightPanelTab = useUiStore((s) => s.setRightPanelTab);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);

  const activeDispatch = useMessageQueueStore((s) =>
    activeSessionId ? s.dispatching[activeSessionId] : undefined,
  );
  const timings = useMessageQueueStore((s) => s.timings);
  const messageRowKeys = useMessageQueueStore((s) => s.messageRowKeys);
  const enqueue = useMessageQueueStore((s) => s.enqueue);
  const pauseQueue = useMessageQueueStore((s) => s.pause);

  const [prompt, setPrompt] = useState("");
  const [caretPos, setCaretPos] = useState(0);
  const [attachments, setAttachments] = useState<TurnAttachment[]>([]);
  const [model, setModel] = useState("gpt-5.3-codex");
  const [effort, setEffort] = useState("medium");
  const [isComposing, setIsComposing] = useState(false);
  const [sending, setSending] = useState(false);
  const sendInFlightRef = useRef(false);
  const [pendingSend, setPendingSend] = useState<{
    workspaceId: string | null;
    sessionId: string | null;
    dispatch: PendingDispatchMessage;
  } | null>(null);
  const [composerHeight, setComposerHeight] = useState(148);
  const [alignedContentWidth, setAlignedContentWidth] = useState<number | null>(
    null,
  );

  const [customCommands, setCustomCommands] = useState<CustomSlashCommand[]>([]);
  const [mentionFiles, setMentionFiles] = useState<WorkspaceFileEntry[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [menuActiveIndex, setMenuActiveIndex] = useState(0);
  const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(
    null,
  );
  const [commandNotice, setCommandNotice] = useState<string | null>(null);
  const [modelSwitchWarning, setModelSwitchWarning] = useState<{
    sessionId: string;
    fromModel: string;
    fromProviderId: string | null;
    toModel: string;
  } | null>(null);
  // 会话内手动切换的供应商只作用于当前会话；默认供应商仍用于新建会话。
  const [sessionProviderOverride, setSessionProviderOverride] = useState<{
    sessionId: string;
    providerId: string | null;
  } | null>(null);

  const mainRef = useRef<HTMLElement | null>(null);
  const headerActionsRef = useRef<HTMLDivElement | null>(null);
  const headerDividerRef = useRef<HTMLSpanElement | null>(null);
  const timelineRef = useRef<ChatTimelineHandle | null>(null);
  const composerOverlayRef = useRef<HTMLDivElement | null>(null);
  const commandMenuRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastProviderSignatureRef = useRef<string | null>(null);
  const pendingModelOverrideRef = useRef<string | null>(null);
  const userProviderSwitchBaselineRef = useRef<{
    sessionId: string;
    model: string;
    providerId: string | null;
  } | null>(null);
  const sessionBaselineByIdRef = useRef<
    Record<string, { model: string; providerId: string | null }>
  >({});
  const mentionSearchSeqRef = useRef(0);
  const noticeTimerRef = useRef<number | null>(null);

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const [workspaceBranch, setWorkspaceBranch] = useState<{ workspaceId: string; name: string } | null>(null);

  useEffect(() => {
    if (!activeWorkspaceId || activeWorkspaceId === "__bot__" || !hasDaemonRuntime()) return;
    let cancelled = false;
    const refresh = async () => {
      try {
        const name = await ipc.workspaceGitBranch(activeWorkspaceId);
        if (!cancelled) setWorkspaceBranch(name ? { workspaceId: activeWorkspaceId, name } : null);
      } catch {
        if (!cancelled) setWorkspaceBranch(null);
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [activeWorkspaceId]);

  const activeSession = activeWorkspaceId
    ? (sessionsByWorkspace[activeWorkspaceId] ?? []).find(
        (s) => s.id === activeSessionId,
      )
    : undefined;
  const sessionProviderOverrideId =
    sessionProviderOverride?.sessionId === activeSessionId
      ? sessionProviderOverride.providerId
      : undefined;
  // 已有会话优先使用它自己的供应商（保证模型与供应商始终成对）；
  // 只有新建会话才跟随全局默认供应商（CC Switch 当前项）。
  const effectiveProviderId =
    sessionProviderOverrideId !== undefined
      ? sessionProviderOverrideId
      : activeSession
        ? (activeSession.providerId ?? null)
        : defaultProviderId;

  useEffect(() => {
    setSessionProviderOverride(null);
  }, [activeSessionId]);

  const activeProvider = providers.find((p) => p.id === effectiveProviderId);
  const defaultProvider = providers.find((p) => p.id === defaultProviderId);
  const defaultProviderModel =
    defaultProvider?.defaultModel ??
    modelsByProvider[getProviderModelsKey(defaultProviderId)]?.[0]?.id ??
    defaultProvider?.models?.[0]?.id ??
    DEFAULT_MODEL_PRESETS[0].id;
  const providerKey = getProviderModelsKey(effectiveProviderId);
  const isLoadingModels = loadingModelsKey === providerKey;

  const showNotice = useCallback((message: string) => {
    setCommandNotice(message);
    if (noticeTimerRef.current != null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setCommandNotice(null);
    }, 2800);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current != null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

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
    const prevSignature = lastProviderSignatureRef.current;
    const providerChanged = prevSignature !== signature;
    lastProviderSignatureRef.current = signature;

    let initialPreferred: string | null = null;
    let usedManualOverride = false;
    if (providerChanged) {
      const override = pendingModelOverrideRef.current;
      pendingModelOverrideRef.current = null;
      usedManualOverride = Boolean(override);
      initialPreferred =
        override ??
        activeProvider?.defaultModel ??
        availableModels[0]?.id ??
        DEFAULT_MODEL_PRESETS[0].id;
      setModel(initialPreferred);

      const switchBaseline = userProviderSwitchBaselineRef.current;
      userProviderSwitchBaselineRef.current = null;
      if (switchBaseline && initialPreferred) {
        if (initialPreferred !== switchBaseline.model) {
          setModelSwitchWarning({
            sessionId: switchBaseline.sessionId,
            fromModel: switchBaseline.model,
            fromProviderId: switchBaseline.providerId,
            toModel: initialPreferred,
          });
        } else {
          setModelSwitchWarning((curr) =>
            curr?.sessionId === switchBaseline.sessionId ? null : curr,
          );
        }
      }
    }

    let cancelled = false;
    void fetchModelsForProvider(effectiveProviderId).then((fetched) => {
      if (cancelled || !fetched.length || !providerChanged) return;
      if (!usedManualOverride && !activeProvider?.defaultModel) {
        const nextDefault = fetched[0].id;
        setModel((curr) => (curr === initialPreferred ? nextDefault : curr));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    providerKey,
    effectiveProviderId,
    activeProvider?.configVersion,
    activeProvider?.defaultModel,
    fetchModelsForProvider,
  ]);

  // Account access can change without a provider configuration change (for example,
  // after signing in again). Refresh when the user returns to the app.
  useEffect(() => {
    const refresh = () => { void fetchModelsForProvider(effectiveProviderId, true); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [effectiveProviderId, fetchModelsForProvider]);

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

  // Load Codex custom prompts & skills for the active workspace
  useEffect(() => {
    let cancelled = false;
    void ipc
      .slashCommandsList(activeWorkspaceId)
      .then((list) => {
        if (!cancelled && Array.isArray(list)) {
          setCustomCommands((prev) =>
            prev.length === 0 && list.length === 0 ? prev : list,
          );
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCustomCommands((prev) => (prev.length === 0 ? prev : []));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeWorkspaceId]);

  useEffect(() => {
    if (!activeSession) return;
    // 会话内手动切换供应商后由供应商同步逻辑决定模型；
    // 否则始终恢复该会话自己保存的模型，不受默认供应商变化影响。
    if (sessionProviderOverrideId !== undefined) return;
    const next =
      activeSession.model ??
      activeProvider?.defaultModel ??
      availableModels[0]?.id ??
      DEFAULT_MODEL_PRESETS[0].id;
    setModel(next);
    setModelSwitchWarning(null);
    sessionBaselineByIdRef.current[activeSession.id] = {
      model: next,
      providerId: activeSession.providerId,
    };
  }, [
    activeSessionId,
    activeSession?.model,
    sessionProviderOverrideId,
    activeProvider?.defaultModel,
  ]);

  const isRunning = activeSession?.status === "running";
  const isBusy =
    isRunning ||
    activeSession?.status === "waiting_approval" ||
    Boolean(activeDispatch);
  const visiblePendingSend = pendingSend?.workspaceId === activeWorkspaceId && pendingSend.sessionId === activeSessionId ? pendingSend : null;
  const sendDispatch = visiblePendingSend && activeSessionId && !isBusy ? visiblePendingSend.dispatch : undefined;
  const timelineDispatch = activeDispatch ?? sendDispatch;
  const timelineBusy = isBusy || Boolean(sendDispatch);
  const sessionMessages = useMemo(
    () =>
      ids
        .map((id) => entities[id])
        .filter(
          (item): item is NonNullable<typeof item> =>
            Boolean(item) && item.sessionId === activeSessionId,
        ),
    [ids, entities, activeSessionId],
  );
  const hasConversation =
    Boolean(activeSessionId) && (sessionMessages.length > 0 || isBusy);

  useEffect(() => {
    setModelSwitchWarning((curr) =>
      curr && curr.sessionId !== activeSessionId ? null : curr,
    );
  }, [activeSessionId]);

  const getActiveSessionBaseline = useCallback(() => {
    if (!activeSessionId) return null;
    const recorded = sessionBaselineByIdRef.current[activeSessionId];
    if (recorded) return recorded;
    const baseline = {
      model: activeSession?.model?.trim() || model,
      providerId: activeSession?.providerId ?? null,
    };
    sessionBaselineByIdRef.current[activeSessionId] = baseline;
    return baseline;
  }, [
    activeSessionId,
    activeSession?.model,
    activeSession?.providerId,
    model,
  ]);

  const handleSelectModel = useCallback(
    (nextModel: string): boolean => {
      const normalized = nextModel.trim();
      if (!normalized) return false;
      setModel(normalized);

      if (!hasConversation || !activeSessionId) {
        setModelSwitchWarning(null);
        return false;
      }

      const baseline = getActiveSessionBaseline();
      if (baseline && normalized !== baseline.model) {
        setModelSwitchWarning({
          sessionId: activeSessionId,
          fromModel: baseline.model,
          fromProviderId: baseline.providerId,
          toModel: normalized,
        });
        return true;
      }

      setModelSwitchWarning(null);
      return false;
    },
    [hasConversation, activeSessionId, getActiveSessionBaseline],
  );

  const handleSelectProvider = useCallback(
    (nextProviderId: string | null, preferredModelId?: string) => {
      if (preferredModelId) {
        pendingModelOverrideRef.current = preferredModelId;
      }

      if (activeSessionId) {
        if (hasConversation) {
          const baseline = getActiveSessionBaseline();
          if (baseline) {
            userProviderSwitchBaselineRef.current = {
              sessionId: activeSessionId,
              model: baseline.model,
              providerId: baseline.providerId,
            };
          }
        } else {
          userProviderSwitchBaselineRef.current = null;
        }
        // 只覆盖当前会话的供应商；全局默认供应商仍由下方 setDefaultProvider 更新。
        setSessionProviderOverride({
          sessionId: activeSessionId,
          providerId: nextProviderId,
        });
      } else {
        userProviderSwitchBaselineRef.current = null;
        setSessionProviderOverride(null);
      }

      void setDefaultProvider(nextProviderId);
    },
    [hasConversation, activeSessionId, getActiveSessionBaseline, setDefaultProvider],
  );

  const handleRestorePreviousModel = useCallback(() => {
    if (!modelSwitchWarning) return;
    const { fromModel, fromProviderId } = modelSwitchWarning;
    setModelSwitchWarning(null);
    if (fromProviderId !== effectiveProviderId) {
      pendingModelOverrideRef.current = fromModel;
      userProviderSwitchBaselineRef.current = null;
      if (activeSessionId) {
        setSessionProviderOverride({
          sessionId: activeSessionId,
          providerId: fromProviderId,
        });
      }
      void setDefaultProvider(fromProviderId);
    } else {
      setModel(fromModel);
    }
  }, [
    modelSwitchWarning,
    effectiveProviderId,
    activeSessionId,
    setDefaultProvider,
  ]);

  const handleCreateSessionWithCurrentModel = useCallback(async () => {
    setModelSwitchWarning(null);
    setError(null);
    try {
      const created = await createSession(activeWorkspaceId, {
        providerId: effectiveProviderId,
        model,
      });
      void useChatStore.getState().loadSessionMessages(created.id);
      showNotice(`已使用 ${model} 创建新会话`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [
    activeWorkspaceId,
    createSession,
    effectiveProviderId,
    model,
    setError,
    showNotice,
  ]);
  const timeline = useMemo(
    () =>
      buildSessionTimeline({
        sessionId: activeSessionId,
        messages: sessionMessages,
        dispatching: timelineDispatch,
        timings,
        messageRowKeys,
        isBusy: timelineBusy,
      }),
    [
      activeSessionId,
      sessionMessages,
      timelineDispatch,
      timings,
      messageRowKeys,
      timelineBusy,
    ],
  );

  const lastTurn = timeline.at(-1);
  const response = lastTurn?.kind === "assistant"
    ? lastTurn.messages.filter(isResponse).at(-1) : undefined;
  const nextStepKey = `${activeSessionId}:${response?.id}:${activeSession?.providerId}:${activeSession?.model}`;
  const [generatedNextStep, setGeneratedNextStep] = useState<{ key: string; text: string | null } | null>(null);
  const [dismissedNextStep, setDismissedNextStep] = useState<string | null>(null);
  const canGenerateNextStep = Boolean(activeSessionId && response && getMessageText(response).trim() &&
    activeSession?.status === "idle" && !activeSession.isArchived && !isBusy && !errorBanner);
  const nextStepContext = useMemo(() => sessionMessages
    .filter((item) => item.role === "user" || isResponse(item) || item.msgType === "fileChange")
    .slice(-12)
    .map((item) => ({ role: item.role, text: (getMessageText(item) || JSON.stringify(item.content)).slice(-3000) })),
    [sessionMessages]);
  useEffect(() => {
    if (!canGenerateNextStep || !activeSessionId) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void requestNextStep(nextStepKey, activeSessionId, nextStepContext).then((text) => {
        if (!cancelled) setGeneratedNextStep({ key: nextStepKey, text });
      });
    }, 500);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [canGenerateNextStep, nextStepKey, activeSessionId, nextStepContext]);
  const nextStep = generatedNextStep?.key === nextStepKey ? generatedNextStep.text : null;
  const showNextStep = Boolean(nextStep && activeSession?.status === "idle" &&
    !isBusy && !activeSession.isArchived && !errorBanner &&
    !prompt && attachments.length === 0 && dismissedNextStep !== nextStepKey);
  const acceptNextStep = () => {
    if (!nextStep) return;
    setPrompt(nextStep);
    setCaretPos(nextStep.length);
    textareaRef.current?.focus();
  };

  // ---- Slash Command & @ Mention Trigger Detection ----
  const activeTrigger = useMemo(() => {
    if (activeSession?.isArchived) return null;
    return detectComposerTrigger(prompt, caretPos);
  }, [prompt, caretPos, activeSession?.isArchived]);

  const activeTriggerKey = triggerKey(activeTrigger);
  const isMenuOpen = Boolean(
    activeTrigger && activeTriggerKey !== dismissedTriggerKey,
  );

  useEffect(() => {
    if (!activeTriggerKey || activeTriggerKey !== dismissedTriggerKey) {
      if (dismissedTriggerKey !== null && activeTriggerKey !== dismissedTriggerKey) {
        setDismissedTriggerKey(null);
      }
    }
  }, [activeTriggerKey, dismissedTriggerKey]);

  useEffect(() => {
    if (!isMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        composerOverlayRef.current?.contains(target) ||
        commandMenuRef.current?.contains(target)
      ) {
        return;
      }
      setDismissedTriggerKey(activeTriggerKey);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [isMenuOpen, activeTriggerKey]);

  const allSlashItems = useMemo(
    () => buildSlashMenuItems(customCommands),
    [customCommands],
  );

  const skillCommands = useMemo(
    () => customCommands.filter((cmd) => cmd.kind === "skill"),
    [customCommands],
  );

  // Debounced workspace file search when `@` menu is open
  const mentionQuery =
    isMenuOpen && activeTrigger?.kind === "mention" ? activeTrigger.query : null;

  useEffect(() => {
    if (mentionQuery === null) {
      setMentionLoading(false);
      return;
    }
    if (!activeWorkspaceId) {
      setMentionFiles([]);
      setMentionLoading(false);
      return;
    }

    const seq = ++mentionSearchSeqRef.current;
    setMentionLoading(true);
    const delayMs = mentionQuery.length === 0 ? 0 : 75;
    const timer = window.setTimeout(() => {
      void ipc
        .workspaceSearchFiles(activeWorkspaceId, mentionQuery, 25)
        .then((files) => {
          if (seq !== mentionSearchSeqRef.current) return;
          setMentionFiles(Array.isArray(files) ? files : []);
          setMentionLoading(false);
        })
        .catch(() => {
          if (seq !== mentionSearchSeqRef.current) return;
          setMentionFiles([]);
          setMentionLoading(false);
        });
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
    };
  }, [mentionQuery, activeWorkspaceId]);

  const composerMenu = useMemo<ComposerMenuModel | null>(() => {
    if (!isMenuOpen || !activeTrigger) return null;

    if (activeTrigger.kind === "slash") {
      return {
        mode: "slash",
        query: activeTrigger.query,
        items: filterSlashMenuItems(allSlashItems, activeTrigger.query),
      };
    }

    if (activeTrigger.kind === "slash-arg") {
      return {
        mode: "slash-arg",
        command: activeTrigger.command,
        query: activeTrigger.query,
        items: buildSlashArgOptions(activeTrigger.command, activeTrigger.query, {
          availableModels,
          currentModel: model,
          effortOptions,
          currentEffort: effort,
          currentApprovalPolicy: approvalPolicy,
          currentSandboxMode: sandboxMode,
          currentTheme: theme,
        }),
      };
    }

    const q = activeTrigger.query.trim().toLowerCase();
    const matchedSkills: MentionMenuItem[] = skillCommands
      .filter(
        (skill) =>
          !q ||
          skill.name.toLowerCase().includes(q) ||
          skill.description.toLowerCase().includes(q),
      )
      .slice(0, 8)
      .map((skill) => ({
        kind: "skill",
        id: `skill:${skill.source}:${skill.name}`,
        skill,
      }));

    const fileItems: MentionMenuItem[] = mentionFiles.map((entry) => ({
      kind: "file",
      id: `file:${entry.relPath}`,
      entry,
    }));

    return {
      mode: "mention",
      query: activeTrigger.query,
      loading: mentionLoading,
      hasWorkspace: Boolean(activeWorkspaceId),
      items: [...fileItems, ...matchedSkills],
    };
  }, [
    isMenuOpen,
    activeTrigger,
    allSlashItems,
    availableModels,
    model,
    effortOptions,
    effort,
    approvalPolicy,
    sandboxMode,
    theme,
    skillCommands,
    mentionFiles,
    mentionLoading,
    activeWorkspaceId,
  ]);

  const menuItemCount = composerMenu?.items.length ?? 0;

  useEffect(() => {
    setMenuActiveIndex(0);
  }, [activeTriggerKey, activeTrigger?.query]);

  useEffect(() => {
    if (menuItemCount > 0 && menuActiveIndex >= menuItemCount) {
      setMenuActiveIndex(menuItemCount - 1);
    }
  }, [menuItemCount, menuActiveIndex]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (showNextStep) {
      el.style.height = "100%";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [prompt, showNextStep]);

  const hasHeaderActions = Boolean(headerActions);

  // Keep conversation right edge aligned with the top header divider across window sizes
  useLayoutEffect(() => {
    if (!hasHeaderActions) {
      setAlignedContentWidth(null);
      return;
    }

    const mainEl = mainRef.current;
    const dividerEl = headerDividerRef.current;
    if (!mainEl || !dividerEl) {
      setAlignedContentWidth(null);
      return;
    }

    const syncAlignedWidth = () => {
      const mainRect = mainEl.getBoundingClientRect();
      const dividerRect = dividerEl.getBoundingClientRect();
      if (mainRect.width <= 0 || dividerRect.width <= 0) {
        setAlignedContentWidth(null);
        return;
      }

      const rightInset = mainRect.right - dividerRect.right;
      const nextWidth = mainRect.width - rightInset * 2;
      const resolved = nextWidth >= 480 ? nextWidth : null;
      setAlignedContentWidth((prev) =>
        prev != null && resolved != null && Math.abs(prev - resolved) < 0.25
          ? prev
          : resolved,
      );
    };

    syncAlignedWidth();

    if (typeof ResizeObserver === "undefined") {
      return;
    }

    const ro = new ResizeObserver(syncAlignedWidth);
    ro.observe(mainEl);
    if (headerActionsRef.current) {
      ro.observe(headerActionsRef.current);
    }

    return () => {
      ro.disconnect();
    };
  }, [hasHeaderActions]);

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
  }, [pendingApprovals.length, commandNotice, modelSwitchWarning]);

  const focusTextareaAt = useCallback((pos: number) => {
    setCaretPos(pos);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      try {
        el.setSelectionRange(pos, pos);
      } catch {
        // Ignore selection errors in non-standard test DOMs
      }
    });
  }, []);

  const handlePickStarterPrompt = useCallback(
    (text: string) => {
      setPrompt(text);
      setDismissedTriggerKey(null);
      focusTextareaAt(text.length);
    },
    [focusTextareaAt],
  );

  const appendAttachments = (incoming: TurnAttachment[]) => {
    if (!incoming.length) return;
    setAttachments((prev) => {
      const seen = new Set(prev.map((item) => item.path));
      const added = incoming.filter((item) => !seen.has(item.path));
      return added.length ? [...prev, ...added] : prev;
    });
  };

  const handlePickAttachments = async () => {
    if (hasNativeDesktop()) {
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
      const attachments = files.flatMap((file) => {
        const filePath = ipc.getAttachmentPath(file);
        if (!filePath) {
          if (hasNativeDesktop()) {
            setError(`无法读取所选文件的本地路径：${file.name}`);
          }
          return [];
        }
        return [toTurnAttachment(filePath, file.name)];
      });
      appendAttachments(attachments);
    }
    e.target.value = "";
  };

  const handleRemoveAttachment = (path: string) => {
    setAttachments((prev) => prev.filter((item) => item.path !== path));
  };

  const dispatchTurn = async (
    textToSend: string,
    turnAttachments: TurnAttachment[],
  ) => {
    if (sendInFlightRef.current) return;
    sendInFlightRef.current = true;
    const requestId = `send-${crypto.randomUUID()}`;
    const chatAtSend = useChatStore.getState();
    setPendingSend({ workspaceId: activeWorkspaceId, sessionId: activeSessionId,
      dispatch: { id: requestId, prompt: textToSend, attachments: turnAttachments, startedAt: Date.now(),
        existingMessageIds: Object.fromEntries(chatAtSend.ids.map(id => [id, true as const])) } });
    setPrompt("");
    setCaretPos(0);
    setAttachments([]);
    setSending(true);
    setError(null);
    timelineRef.current?.pinAndScrollToBottom();
    try {
      let sid = activeSession?.id;
      if (!sid) {
        const created = await createSession(activeWorkspaceId, { providerId: effectiveProviderId, model });
        sid = created.id;
        void useChatStore.getState().loadSessionMessages(sid);
      }
      // One normal turn: the session model decides whether to invoke an Orbit
      // management tool. No classifier request or second model is involved.
      enqueue(sid, { prompt: textToSend, providerId: effectiveProviderId, model,
        reasoningEffort: effort, approvalPolicy,
        ...(turnAttachments.length ? { attachments: turnAttachments } : {}) }, requestId);
      sessionBaselineByIdRef.current[sid] = { model, providerId: effectiveProviderId };
      setModelSwitchWarning(curr => curr?.sessionId === sid ? null : curr);
    } catch (error) {
      if (!textareaRef.current?.value) {
        setPrompt(current => current || textToSend);
        setAttachments(current => current.length ? current : turnAttachments);
      }
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setPendingSend(null);
      sendInFlightRef.current = false;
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

  /**
   * Executes a slash invocation (`/command [args]`). Returns `true` if handled as a slash command,
   * or `false` if the text is not a recognized command and should be sent to Codex as-is.
   */
  const executeSlashCommand = async (
    rawName: string,
    rawArgs: string,
    currentAttachments: TurnAttachment[],
  ): Promise<boolean> => {
    const name = rawName.toLowerCase();
    const args = rawArgs.trim();

    const clearDraft = () => {
      setPrompt("");
      setCaretPos(0);
      setDismissedTriggerKey(null);
    };

    // 1. Built-in commands
    switch (name) {
      case "new":
      case "reset": {
        clearDraft();
        setAttachments([]);
        setError(null);
        try {
          const created = await createSession(activeWorkspaceId, {
            providerId: defaultProviderId,
            model: defaultProviderModel,
          });
          void useChatStore.getState().loadSessionMessages(created.id);
          showNotice("已创建新会话");
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
        return true;
      }

      case "rename": {
        if (!activeSessionId) {
          setError("当前没有可重命名的会话");
          return true;
        }
        if (!args) {
          const next = "/rename ";
          setPrompt(next);
          focusTextareaAt(next.length);
          setError("请输入新的会话标题，例如：/rename 登录重构");
          return true;
        }
        clearDraft();
        setError(null);
        try {
          await renameSession(activeSessionId, args);
          showNotice(`会话已重命名为「${args}」`);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
        return true;
      }

      case "stop":
      case "interrupt": {
        clearDraft();
        if (!isBusy || !activeSessionId) {
          showNotice("当前没有正在执行的任务");
          return true;
        }
        await handleInterrupt();
        showNotice("已请求停止当前任务");
        return true;
      }

      case "clear": {
        clearDraft();
        setAttachments([]);
        setError(null);
        showNotice("已清空输入框与附件");
        return true;
      }

      case "attach":
      case "file": {
        clearDraft();
        void handlePickAttachments();
        return true;
      }

      case "diff": {
        clearDraft();
        setRightPanelTab("diff");
        setRightPanelOpen(true);
        showNotice("已打开工作区代码变更面板");
        return true;
      }

      case "runtime":
      case "status":
      case "debug": {
        clearDraft();
        setRightPanelTab("runtime");
        setRightPanelOpen(true);
        showNotice("已打开运行时与路由诊断面板");
        return true;
      }

      case "settings": {
        clearDraft();
        setSettingsOpen(true);
        return true;
      }

      case "theme": {
        clearDraft();
        let nextTheme: ThemeMode;
        if (!args) {
          nextTheme = theme === "dark" ? "light" : "dark";
        } else if (args === "light" || args === "dark" || args === "system") {
          nextTheme = args;
        } else {
          setError("不支持的主题模式，可选：light / dark / system");
          return true;
        }
        setTheme(nextTheme);
        setError(null);
        showNotice(`主题已切换为：${THEME_LABELS[nextTheme]}`);
        return true;
      }

      case "model": {
        if (!args) {
          const next = "/model ";
          setPrompt(next);
          focusTextareaAt(next.length);
          return true;
        }
        const matched = availableModels.find(
          (m) => m.id.toLowerCase() === args.toLowerCase(),
        );
        const chosen = matched?.id ?? args;
        const warned = handleSelectModel(chosen);
        clearDraft();
        setError(null);
        if (!warned) {
          showNotice(`已切换模型为：${chosen}`);
        }
        return true;
      }

      case "effort": {
        if (!args) {
          const next = "/effort ";
          setPrompt(next);
          focusTextareaAt(next.length);
          return true;
        }
        const normalized = EFFORT_ALIASES[args.toLowerCase()];
        const matched = normalized
          ? effortOptions.find((opt) => opt.value === normalized)
          : undefined;
        if (!matched) {
          const allowedList = effortOptions.map((o) => o.value).join(" / ");
          setError(`当前模型可选推理强度：${allowedList}`);
          return true;
        }
        setEffort(matched.value);
        clearDraft();
        setError(null);
        showNotice(`推理强度已切换为：${matched.label}`);
        return true;
      }

      case "approval": {
        if (!args) {
          const next = "/approval ";
          setPrompt(next);
          focusTextareaAt(next.length);
          return true;
        }
        if (args !== "on-request" && args !== "untrusted" && args !== "never") {
          setError("审批策略可选：on-request / untrusted / never");
          return true;
        }
        clearDraft();
        setError(null);
        try {
          await updateSettings({ approvalPolicy: args });
          showNotice(`审批策略已切换为：${APPROVAL_LABELS[args]}`);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
        return true;
      }

      case "sandbox": {
        if (!args) {
          const next = "/sandbox ";
          setPrompt(next);
          focusTextareaAt(next.length);
          return true;
        }
        if (
          args !== "read-only" &&
          args !== "workspace-write" &&
          args !== "danger-full-access"
        ) {
          setError(
            "沙箱模式可选：read-only / workspace-write / danger-full-access",
          );
          return true;
        }
        clearDraft();
        setError(null);
        try {
          await updateSettings({ sandboxMode: args });
          showNotice(`工作区沙箱已切换为：${SANDBOX_LABELS[args]}`);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
        return true;
      }

      case "review":
      case "compact":
      case "init": {
        const promptText = buildBuiltinAgentPrompt(name, args);
        await dispatchTurn(promptText, currentAttachments);
        return true;
      }
    }

    // 2. Custom prompt templates (`~/.codex/prompts/*.md` & `<workspace>/.codex/prompts/*.md`)
    const customPrompt = customCommands.find(
      (cmd) => cmd.kind === "prompt" && cmd.name.toLowerCase() === name,
    );
    if (customPrompt && customPrompt.body) {
      const expanded = expandCustomPromptTemplate(customPrompt.body, args);
      await dispatchTurn(expanded, currentAttachments);
      return true;
    }

    // 3. Skills (`~/.codex/skills/*/SKILL.md`, `<workspace>/.codex/skills/*/SKILL.md`, etc.)
    const skill = customCommands.find(
      (cmd) => cmd.kind === "skill" && cmd.name.toLowerCase() === name,
    );
    if (skill) {
      const skillAttachment: TurnAttachment = {
        path: skill.path,
        name: skill.name,
        kind: "skill",
      };
      const merged = currentAttachments.some((a) => a.path === skill.path)
        ? currentAttachments
        : [...currentAttachments, skillAttachment];

      if (args) {
        await dispatchTurn(args, merged);
      } else {
        setAttachments(merged);
        clearDraft();
        setError(null);
        showNotice(`已附加 Skill：${skill.name}，请输入任务指令后发送`);
        focusTextareaAt(0);
      }
      return true;
    }

    return false;
  };

  const handleSelectSlashItem = (item: SlashMenuItem) => {
    if (item.kind === "builtin") {
      if (item.expectsArgOnSelect) {
        const next = `/${item.name} `;
        setPrompt(next);
        setDismissedTriggerKey(null);
        focusTextareaAt(next.length);
        return;
      }
      void executeSlashCommand(item.name, "", attachments);
      return;
    }

    if (item.kind === "prompt") {
      if (item.argumentHint) {
        const next = `/${item.name} `;
        setPrompt(next);
        setDismissedTriggerKey(null);
        focusTextareaAt(next.length);
        return;
      }
      void executeSlashCommand(item.name, "", attachments);
      return;
    }

    // Skill item: attach as native Codex skill chip and clear `/skill` text
    appendAttachments([
      {
        path: item.command.path,
        name: item.command.name,
        kind: "skill",
      },
    ]);
    setPrompt("");
    setDismissedTriggerKey(null);
    showNotice(`已附加 Skill：${item.command.name}`);
    focusTextareaAt(0);
  };

  const handleCompleteSlashItemWithTab = (item: SlashMenuItem) => {
    const next = `/${item.name} `;
    setPrompt(next);
    setDismissedTriggerKey(null);
    focusTextareaAt(next.length);
  };

  const handleSelectSlashArg = (option: SlashArgOption) => {
    if (!activeTrigger || activeTrigger.kind !== "slash-arg") return;
    void executeSlashCommand(activeTrigger.command, option.value, attachments);
  };

  const handleSelectMentionItem = (item: MentionMenuItem) => {
    if (!activeTrigger || activeTrigger.kind !== "mention") return;

    if (item.kind === "skill") {
      const replacement = `@${item.skill.name} `;
      const { nextText, nextCaret } = replaceTriggerRange(
        prompt,
        activeTrigger.start,
        activeTrigger.end,
        replacement,
      );
      setPrompt(nextText);
      appendAttachments([
        {
          path: item.skill.path,
          name: item.skill.name,
          kind: "skill",
        },
      ]);
      setDismissedTriggerKey(null);
      focusTextareaAt(nextCaret);
      return;
    }

    const replacement = `@${item.entry.relPath} `;
    const { nextText, nextCaret } = replaceTriggerRange(
      prompt,
      activeTrigger.start,
      activeTrigger.end,
      replacement,
    );
    setPrompt(nextText);
    appendAttachments([
      {
        path: item.entry.fullPath,
        name: item.entry.relPath,
        kind: item.entry.kind,
      },
    ]);
    setDismissedTriggerKey(null);
    focusTextareaAt(nextCaret);
  };

  const handleInsertSlashTrigger = () => {
    if (activeSession?.isArchived) return;
    setDismissedTriggerKey(null);
    if (!prompt.trimStart().startsWith("/")) {
      const next = prompt.trim() ? `/${prompt.trimStart()}` : "/";
      setPrompt(next);
      focusTextareaAt(1);
    } else {
      const slashIdx = prompt.indexOf("/");
      focusTextareaAt(slashIdx + 1);
    }
  };

  const handleInsertMentionTrigger = () => {
    if (activeSession?.isArchived) return;
    setDismissedTriggerKey(null);
    const el = textareaRef.current;
    const pos = el?.selectionStart ?? prompt.length;
    const prevChar = pos > 0 ? prompt[pos - 1] : "";
    const needsSpace = Boolean(prevChar) && !/\s/.test(prevChar);
    const insert = needsSpace ? " @" : "@";
    const { nextText, nextCaret } = replaceTriggerRange(
      prompt,
      pos,
      el?.selectionEnd ?? pos,
      insert,
    );
    setPrompt(nextText);
    focusTextareaAt(nextCaret);
  };

  const hasSendableInput = Boolean(prompt.trim()) || attachments.length > 0;

  const handleSend = async () => {
    const trimmed = prompt.trim();
    const currentAttachments = attachments;
    if (
      (!trimmed && currentAttachments.length === 0) ||
      sending ||
      activeSession?.isArchived
    ) {
      return;
    }

    const slashInvocation = parseSlashInvocation(trimmed);
    if (slashInvocation) {
      const handled = await executeSlashCommand(
        slashInvocation.name,
        slashInvocation.args,
        currentAttachments,
      );
      if (handled) return;
    }

    // A running model cannot read its next queued message. Recognize these
    // explicit interrupt phrases locally, without a classifier model.
    if (isBusy && ["停止当前任务", "暂停当前任务", "取消当前任务", "中断当前任务", "停止当前执行", "请停止当前任务"].includes(trimmed.replace(/[。！!]+$/u, ""))) {
      setPrompt(""); setAttachments([]); setCaretPos(0);
      await handleInterrupt();
      return;
    }
    await dispatchTurn(trimmed, currentAttachments);
  };

  const handleApproval = async (
    runtimeId: string,
    approvalId: string,
    decision: ApprovalDecisionKind,
  ) => {
    try {
      if (decision === "decline" && activeSessionId)
        pauseQueue(activeSessionId);
      await ipc.agentRespondApproval(runtimeId, approvalId, decision);
      removeApproval(approvalId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const sessionApprovals = pendingApprovals.filter(
    (a) => a.sessionId === activeSessionId,
  );

  const sessionStatusLabel =
    activeSession?.status === "running"
      ? "执行中"
      : activeSession?.status === "waiting_approval"
        ? "待审批"
        : activeSession?.status === "error"
          ? "异常"
          : null;

  return (
    <main
      ref={mainRef}
      style={
        alignedContentWidth != null
          ? ({
              "--chat-content-width": `${alignedContentWidth}px`,
            } as React.CSSProperties)
          : undefined
      }
      className="relative flex h-full min-w-0 flex-1 flex-col bg-surface-chat"
    >
      {/* Unified Top Workbench Header — 52px integrated titlebar aligned with RightPanel */}
      <header
        className={cn(
          "titlebar-drag flex h-[var(--workbench-header-height)] shrink-0 items-center justify-between gap-3 border-b border-hairline bg-surface-titlebar pl-5 select-none",
          headerActions ? "pr-3.5" : "pr-5",
        )}
      >
        <div
          className="flex min-w-0 flex-1 items-center gap-2.5"
        >
          <div className="pointer-events-none flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] bg-soft-cloud text-ink">
            {activeWorkspaceId === "__bot__" ? (
              <BotMascot className="size-5" />
            ) : (
              <FolderGit2 className="h-3.5 w-3.5" />
            )}
          </div>
          <div className="pointer-events-none min-w-0">
            <div className="flex items-center gap-1.5">
              <h1 className="truncate text-[14px] font-semibold leading-tight tracking-[-0.015em] text-ink">
                {activeSession?.title ??
                  (activeWorkspaceId === "__bot__" ? "Orbit Bot" : "Orbit 工作台")}
              </h1>
              {activeSession && sessionStatusLabel && (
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
          </div>
        </div>

        {headerActions && (
          <div
            ref={headerActionsRef}
            className="titlebar-no-drag flex shrink-0 items-center gap-2"
          >
            <span
              ref={headerDividerRef}
              data-chat-header-divider=""
              aria-hidden="true"
              className="h-4 w-px shrink-0 bg-hairline"
            />
            {headerActions}
          </div>
        )}
      </header>

      {visiblePendingSend && !sendDispatch && (
        <div role="status" className="mx-6 mt-3 rounded-md border border-hairline bg-surface-panel px-4 py-3 text-sm text-ink">
          <p className="whitespace-pre-wrap">{visiblePendingSend.dispatch.prompt || "已提交附件"}</p>
          <p className="mt-1 text-xs text-graphite">正在处理…</p>
        </div>
      )}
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
        <ChatTimeline
          ref={timelineRef}
          activeSessionId={activeSessionId}
          timeline={timeline}
          isBusy={timelineBusy}
          timings={timings}
          activeDispatch={timelineDispatch}
          composerHeight={composerHeight}
          onPickPrompt={handlePickStarterPrompt}
        />

        {/* Floating Slash Command & @ Mention Picker — anchored cleanly above composer without clipping */}
        {composerMenu && (
          <div
            ref={commandMenuRef}
            className="chat-gutter pointer-events-none absolute inset-x-0 z-30"
            style={{ bottom: composerHeight }}
          >
            <div className="chat-content">
              <ComposerCommandMenu
                menu={composerMenu}
                activeIndex={menuActiveIndex}
                onActiveIndexChange={setMenuActiveIndex}
                onSelectSlash={handleSelectSlashItem}
                onSelectSlashArg={handleSelectSlashArg}
                onSelectMention={handleSelectMentionItem}
              />
            </div>
          </div>
        )}

        {/* Floating Prompt Composer — minimal Codex/ChatGPT card */}
        {/* 输入区背景遮罩用 w-screen 横向铺满面板，必须裁掉横向溢出，避免底部出现横向滚动条。 */}
        <div
          ref={composerOverlayRef}
          className="chat-gutter pointer-events-none absolute inset-x-0 bottom-0 z-20 max-h-full overflow-x-hidden overflow-y-auto bg-transparent pt-2 pb-5 [scrollbar-gutter:stable_both-edges]"
        >
          <div className="chat-content relative">
            {modelSwitchWarning &&
              modelSwitchWarning.sessionId === activeSessionId && (
                <div
                  role="alert"
                  aria-label="会话中切换模型性能提醒"
                  className="pointer-events-auto mb-2 flex items-center justify-between gap-2.5 rounded-[12px] border border-amber-500/30 bg-amber-50/95 px-3 py-2 text-[12px] text-amber-950 shadow-lift backdrop-blur-xs dark:border-amber-400/25 dark:bg-amber-950/55 dark:text-amber-100"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span className="min-w-0 leading-snug">
                      会话中切换模型（
                      <span className="font-mono font-medium">
                        {modelSwitchWarning.fromModel}
                      </span>
                      {" → "}
                      <span className="font-mono font-medium">
                        {modelSwitchWarning.toModel}
                      </span>
                      ）可能导致提示词缓存失效与性能下降，建议新建会话
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={handleRestorePreviousModel}
                      className="cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-500/15 dark:text-amber-200 dark:hover:bg-amber-400/15"
                    >
                      恢复原模型
                    </button>
                    {activeWorkspaceId && (
                      <button
                        type="button"
                        onClick={() => void handleCreateSessionWithCurrentModel()}
                        className="cursor-pointer rounded-full border border-amber-500/35 bg-white/80 px-2.5 py-0.5 text-[11px] font-medium text-amber-950 transition-colors hover:bg-white dark:border-amber-400/30 dark:bg-amber-900/50 dark:text-amber-100 dark:hover:bg-amber-900/80"
                      >
                        新建会话
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label="关闭切换模型提醒"
                      onClick={() => setModelSwitchWarning(null)}
                      className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-amber-700 transition-colors hover:bg-amber-500/15 hover:text-amber-950 dark:text-amber-300 dark:hover:bg-amber-400/15 dark:hover:text-amber-100"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              )}
            {commandNotice && (
              <div
                role="status"
                aria-live="polite"
                className="pointer-events-auto mb-2 flex items-center justify-between gap-2 rounded-[12px] border border-hairline bg-popover/95 px-3 py-1.5 text-[12px] text-charcoal shadow-lift backdrop-blur-xs"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-ink" />
                  <span className="truncate">{commandNotice}</span>
                </div>
                <button
                  type="button"
                  aria-label="关闭命令提示"
                  onClick={() => setCommandNotice(null)}
                  className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-steel transition-colors hover:bg-soft-cloud hover:text-ink"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            )}
            {activeSessionId && (
              <MessageQueue key={activeSessionId} sessionId={activeSessionId} />
            )}
            <ApprovalPanel
              approvals={sessionApprovals}
              onRespond={handleApproval}
            />
            <div className="relative isolate">
              {/* Keep the upper corners clear; cover the lower corners and footer. */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute top-[22px] -bottom-5 left-1/2 -z-10 w-screen -translate-x-1/2 bg-surface-chat"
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
                        className="inline-flex max-w-[240px] items-center gap-1.5 rounded-full border border-hairline bg-soft-cloud py-1 pr-1.5 pl-2.5 text-[12px] text-ink"
                      >
                        {att.kind === "image" ? (
                          <ImageIcon className="h-3.5 w-3.5 shrink-0 text-steel" />
                        ) : att.kind === "directory" ? (
                          <Folder className="h-3.5 w-3.5 shrink-0 text-steel" />
                        ) : att.kind === "skill" ? (
                          <Sparkles className="h-3.5 w-3.5 shrink-0 text-steel" />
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

                <div className="relative">
                  {showNextStep && (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none min-h-[44px] whitespace-pre-wrap px-1 py-0.5 text-[14px] leading-[1.55] tracking-[-0.01em] text-mute/75 [overflow-wrap:anywhere]"
                    >
                      <span>{nextStep}</span>{" "}
                      <kbd className="ml-1 inline-block whitespace-nowrap rounded-md border border-hairline bg-soft-cloud px-1.5 py-0.5 font-sans text-[11px] leading-none tracking-normal">Tab</kbd>
                    </div>
                  )}
                <Textarea
                  ref={textareaRef}
                  rows={1}
                  disabled={activeSession?.isArchived}
                  value={prompt}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    const nextPos = e.target.selectionStart ?? nextVal.length;
                    setPrompt(nextVal);
                    setCaretPos(nextPos);
                  }}
                  onClick={(e) => {
                    setCaretPos(
                      e.currentTarget.selectionStart ?? e.currentTarget.value.length,
                    );
                  }}
                  onSelect={(e) => {
                    setCaretPos(
                      e.currentTarget.selectionStart ?? e.currentTarget.value.length,
                    );
                  }}
                  onKeyUp={(e) => {
                    if (
                      e.key === "ArrowLeft" ||
                      e.key === "ArrowRight" ||
                      e.key === "Home" ||
                      e.key === "End"
                    ) {
                      setCaretPos(
                        e.currentTarget.selectionStart ??
                          e.currentTarget.value.length,
                      );
                    }
                  }}
                  onCompositionStart={() => setIsComposing(true)}
                  onCompositionEnd={() => setIsComposing(false)}
                  onKeyDown={(e) => {
                    const imeActive = isComposing || e.nativeEvent.isComposing;
                    if (imeActive) return;

                    if (showNextStep && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && e.key === "Tab") {
                      e.preventDefault();
                      acceptNextStep();
                      return;
                    }
                    if (showNextStep && e.key === "Escape") {
                      e.preventDefault();
                      setDismissedNextStep(nextStepKey);
                      return;
                    }

                    if (composerMenu) {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setDismissedTriggerKey(activeTriggerKey);
                        return;
                      }
                      if (e.key === "ArrowDown" && menuItemCount > 0) {
                        e.preventDefault();
                        setMenuActiveIndex((prev) => (prev + 1) % menuItemCount);
                        return;
                      }
                      if (e.key === "ArrowUp" && menuItemCount > 0) {
                        e.preventDefault();
                        setMenuActiveIndex(
                          (prev) => (prev - 1 + menuItemCount) % menuItemCount,
                        );
                        return;
                      }
                      if (e.key === "Tab" && menuItemCount > 0) {
                        e.preventDefault();
                        const chosen = composerMenu.items[menuActiveIndex];
                        if (!chosen) return;
                        if (composerMenu.mode === "slash") {
                          handleCompleteSlashItemWithTab(chosen as SlashMenuItem);
                        } else if (composerMenu.mode === "slash-arg") {
                          handleSelectSlashArg(chosen as SlashArgOption);
                        } else {
                          handleSelectMentionItem(chosen as MentionMenuItem);
                        }
                        return;
                      }
                      if (e.key === "Enter" && !e.shiftKey && menuItemCount > 0) {
                        e.preventDefault();
                        const chosen = composerMenu.items[menuActiveIndex];
                        if (!chosen) return;
                        if (composerMenu.mode === "slash") {
                          handleSelectSlashItem(chosen as SlashMenuItem);
                        } else if (composerMenu.mode === "slash-arg") {
                          handleSelectSlashArg(chosen as SlashArgOption);
                        } else {
                          handleSelectMentionItem(chosen as MentionMenuItem);
                        }
                        return;
                      }
                    }

                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void handleSend();
                    }
                  }}
                  placeholder={
                    activeSession?.isArchived
                      ? "此会话已归档，恢复后可继续聊天"
                      : showNextStep ? nextStep! : "和 Codex 一起工作"
                  }
                  className={`min-h-[44px] border-0 bg-transparent px-1 py-0.5 text-[14px] leading-[1.55] tracking-[-0.01em] text-ink shadow-none ${showNextStep ? "absolute inset-0 h-full placeholder:text-transparent" : "placeholder:text-mute/75"} focus-visible:border-0 focus-visible:ring-0`}
                />
                </div>

                {/* Inline Control Bar */}
                <div className="mt-2 flex items-center justify-between gap-2">
                  <div className="-ml-1 flex min-w-0 items-center gap-0.5">
                    <button
                      type="button"
                      aria-label="添加文件附件"
                      disabled={activeSession?.isArchived}
                      title="添加文件附件"
                      onClick={() => void handlePickAttachments()}
                      className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-steel transition-[background-color,color,transform] duration-150 hover:bg-soft-cloud hover:text-ink active:scale-[0.94] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:pointer-events-none disabled:opacity-40"
                    >
                      <ComposerPlusIcon className="h-[18px] w-[18px]" />
                    </button>

                    <button
                      type="button"
                      aria-label="插入 Slash 命令"
                      disabled={activeSession?.isArchived}
                      title="Slash 命令 (/)"
                      onClick={handleInsertSlashTrigger}
                      className={cn(
                        "flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-[background-color,color,transform] duration-150 active:scale-[0.94] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:pointer-events-none disabled:opacity-40",
                        composerMenu &&
                          (composerMenu.mode === "slash" ||
                            composerMenu.mode === "slash-arg")
                          ? "bg-soft-cloud text-ink ring-1 ring-inset ring-hairline"
                          : "text-steel hover:bg-soft-cloud hover:text-ink",
                      )}
                    >
                      <ComposerSlashIcon className="h-[18px] w-[18px]" />
                    </button>

                    <button
                      type="button"
                      aria-label="引用文件或 Skill"
                      disabled={activeSession?.isArchived}
                      title="引用工作区文件或 Skill (@)"
                      onClick={handleInsertMentionTrigger}
                      className={cn(
                        "flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-[background-color,color,transform] duration-150 active:scale-[0.94] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:pointer-events-none disabled:opacity-40",
                        composerMenu?.mode === "mention"
                          ? "bg-soft-cloud text-ink ring-1 ring-inset ring-hairline"
                          : "text-steel hover:bg-soft-cloud hover:text-ink",
                      )}
                    >
                      <AtSign className="h-[16.5px] w-[16.5px] stroke-[1.9]" />
                    </button>

                    <span
                      aria-hidden="true"
                      className="mx-1 h-3.5 w-px shrink-0 bg-hairline"
                    />

                    <ApprovalPolicyPicker onError={setError} />
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <ProviderModelPicker
                      providers={providers}
                      defaultProviderId={effectiveProviderId}
                      modelsByProvider={modelsByProvider}
                      defaultModelPresets={DEFAULT_MODEL_PRESETS}
                      isLoadingModels={isLoadingModels}
                      model={model}
                      effort={effort}
                      effortOptions={effortOptions}
                      effortShort={effortShort}
                      onSelectProvider={handleSelectProvider}
                      onSelectModel={(nextModel) => {
                        handleSelectModel(nextModel);
                      }}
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
                      modelContextWindow={selectedModelMeta?.contextWindow}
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
                        disabled={
                          !hasSendableInput ||
                          sending ||
                          activeSession?.isArchived
                        }
                        onClick={() => void handleSend()}
                        className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors hover:opacity-85 active:opacity-75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:pointer-events-none disabled:bg-ink/20 disabled:text-canvas dark:disabled:bg-white/20 dark:disabled:text-black/75"
                      >
                        <ArrowUp className="h-4 w-4 stroke-[2]" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
              {activeWorkspace && (
                <div className="pointer-events-auto mt-2 flex min-w-0 items-center px-2 text-[12px] text-steel">
                  <ContextMenu.Root>
                    <ContextMenu.Trigger asChild>
                      <button
                        type="button"
                        aria-label={`项目：${activeWorkspace.name}`}
                        title={activeWorkspace.rootPath}
                        className="flex min-w-0 max-w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-soft-cloud hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                      >
                        <Folder className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">{activeWorkspace.name}</span>
                      </button>
                    </ContextMenu.Trigger>
                    <ContextMenu.Portal>
                      <ContextMenu.Content
                        className={`${menuSurfaceClass} z-[60] min-w-44 p-1`}
                        collisionPadding={8}
                      >
                        <ContextMenu.Item
                          className={menuItemClass}
                          onSelect={() => {
                            void navigator.clipboard.writeText(activeWorkspace.rootPath)
                              .then(() => showNotice("已复制项目路径"))
                              .catch((err) => setError(`复制路径失败：${String(err)}`));
                          }}
                        >
                          复制路径
                        </ContextMenu.Item>
                        <ContextMenu.Item
                          className={menuItemClass}
                          disabled={!hasNativeDesktop()}
                          onSelect={() => {
                            void ipc.fileOpen(activeWorkspace.rootPath, activeWorkspace.id)
                              .catch((err) => setError(`打开项目失败：${String(err)}`));
                          }}
                        >
                          {/Mac/i.test(navigator.userAgent) ? "在 Finder 中打开" : "在文件管理器中打开"}
                        </ContextMenu.Item>
                      </ContextMenu.Content>
                    </ContextMenu.Portal>
                  </ContextMenu.Root>
                  {workspaceBranch?.workspaceId === activeWorkspaceId && (
                    <ContextMenu.Root>
                      <ContextMenu.Trigger asChild>
                        <button
                          type="button"
                          aria-label={`分支：${workspaceBranch.name}`}
                          title={workspaceBranch.name}
                          className="ml-3 flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-soft-cloud hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                        >
                          <GitBranch className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">{workspaceBranch.name}</span>
                        </button>
                      </ContextMenu.Trigger>
                      <ContextMenu.Portal>
                        <ContextMenu.Content
                          className={`${menuSurfaceClass} z-[60] min-w-44 p-1`}
                          collisionPadding={8}
                        >
                          <ContextMenu.Item
                            className={menuItemClass}
                            onSelect={() => {
                              void navigator.clipboard.writeText(workspaceBranch.name)
                                .then(() => showNotice("已复制分支名"))
                                .catch((err) => setError(`复制分支名失败：${String(err)}`));
                            }}
                          >
                            复制分支名
                          </ContextMenu.Item>
                        </ContextMenu.Content>
                      </ContextMenu.Portal>
                    </ContextMenu.Root>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}
