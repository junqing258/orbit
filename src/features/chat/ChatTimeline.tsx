import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertTriangle,
  ArrowDown,
  Folder,
  Image as ImageIcon,
  Paperclip,
  Sparkles,
} from "lucide-react";
import { OrbitLogo } from "@/components/OrbitLogo";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { BotEmptyState } from "./BotEmptyState";
import { MarkdownMessage } from "@/components/markdown/MarkdownMessage";
import { MessageLink } from "@/components/markdown/MessageLink";
import type { MessageItem, TurnAttachment } from "@/lib/ipc/types";
import { cn } from "@/lib/utils";
import type { TurnTiming } from "@/stores/messageQueueStore";
import { useSessionStore } from "@/stores/sessionStore";
import { MessageActions } from "./MessageActions";
import { AssistantTurn } from "./AssistantTurn";
import {
  getMessageText,
  isResponse,
  type PendingDispatchMessage,
  type TimelineRow,
} from "./messagePresentation";

const SCROLL_SAVE_DEBOUNCE_MS = 150;
const BOTTOM_PIN_THRESHOLD_PX = 48;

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

function estimateTextBlockHeight(text: string, charsPerLine: number): number {
  if (!text) return 0;
  let newlines = 0;
  let codeFences = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      newlines++;
    } else if (
      ch === 96 &&
      text.charCodeAt(i + 1) === 96 &&
      text.charCodeAt(i + 2) === 96
    ) {
      codeFences++;
      i += 2;
    }
  }
  const wrappedLines = Math.ceil(text.length / charsPerLine);
  const visualLines = Math.max(1, newlines + 1, wrappedLines);
  const codeBlockPairs = Math.floor(codeFences / 2);
  return visualLines * 25 + codeBlockPairs * 56;
}

export function estimateTimelineRowHeight(row: TimelineRow | undefined): number {
  if (!row) return 112;
  if (row.kind === "user") {
    const text = getMessageText(row.message);
    const hasAttachments =
      Array.isArray(row.message.content.attachments) &&
      row.message.content.attachments.length > 0;
    const textHeight = estimateTextBlockHeight(text, 58);
    return Math.min(960, Math.max(120, 104 + (hasAttachments ? 30 : 0) + textHeight));
  }

  let height = 116;
  let responseCount = 0;
  for (const msg of row.messages) {
    if (isResponse(msg)) {
      responseCount++;
      height += estimateTextBlockHeight(getMessageText(msg), 76);
    }
  }
  if (responseCount > 1) {
    height += (responseCount - 1) * 20;
  }
  return Math.min(2400, Math.max(96, height));
}

const ChatEmptyState = memo(function ChatEmptyState({
  onPickPrompt,
}: {
  onPickPrompt?: (prompt: string) => void;
}) {
  const activeWorkspaceId = useWorkspaceStore((state) => state.activeWorkspaceId);
  const workspaceName = useWorkspaceStore((state) =>
    state.workspaces.find((workspace) => workspace.id === state.activeWorkspaceId)?.name,
  );

  if (activeWorkspaceId === "__bot__") {
    return <BotEmptyState onPickPrompt={onPickPrompt} />;
  }

  return (
    <div className="mx-auto flex min-h-full max-w-[900px] flex-col items-center justify-center gap-9 px-4 py-12 text-center">
      <OrbitLogo variant="mono" className="h-16 w-16 text-steel/60" />
      <h2 className="text-[18px] font-normal leading-[1.5] tracking-[-0.015em] text-steel">
        {workspaceName ? (
          <>你想让我们在 {workspaceName} 中构建什么？</>
        ) : (
          "你想让我们构建什么？"
        )}
      </h2>
    </div>
  );
});

const UserMessageRow = memo(function UserMessageRow({
  message,
}: {
  message: MessageItem;
}) {
  const msgAttachments = useMemo(
    () => readMessageAttachments(message.content),
    [message.content],
  );
  const msgText = useMemo(() => getMessageText(message), [message]);
  const isTaskReport = typeof message.content.orbitTaskReportId === "string";
  const isTextOnly = !isTaskReport && msgAttachments.length === 0;

  return (
    <div className="flex justify-end" aria-label={isTaskReport ? "自动任务回报" : "用户消息"}>
      <div className="group/message min-w-0 max-w-[90%] sm:max-w-[85%]">
        <div className="ml-auto w-fit min-w-[calc(2ic+2rem)] max-w-full space-y-2 rounded-[24px] bg-surface-bubble px-4 py-2.5 text-[14px] text-message-human">
          {isTaskReport && <span className="text-[11px] text-steel">自动回报</span>}
          {msgAttachments.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {msgAttachments.map((att) => (
                <MessageLink key={att.path} href={att.path}>
                  <span
                    title={att.path}
                    className="inline-flex max-w-[220px] items-center gap-1.5 rounded-full border border-hairline bg-canvas/80 px-2.5 py-0.5 text-[11.5px] text-charcoal"
                  >
                    {att.kind === "image" ? (
                      <ImageIcon className="h-3 w-3 shrink-0 text-steel" />
                    ) : att.kind === "directory" ? (
                      <Folder className="h-3 w-3 shrink-0 text-steel" />
                    ) : att.kind === "skill" ? (
                      <Sparkles className="h-3 w-3 shrink-0 text-steel" />
                    ) : (
                      <Paperclip className="h-3 w-3 shrink-0 text-steel" />
                    )}
                    <span className="truncate">{att.name}</span>
                  </span>
                </MessageLink>
              ))}
            </div>
          )}
          {msgText && (
            <MarkdownMessage
              text={msgText}
              variant="human"
              className={cn(
                "font-medium [&_strong]:text-inherit [&_h1]:text-inherit [&_h2]:text-inherit [&_h3]:text-inherit [&_h4]:text-inherit [&_h5]:text-inherit [&_h6]:text-inherit",
                isTextOnly && "mx-auto w-fit max-w-full",
              )}
            />
          )}
        </div>
        <div className="flex justify-end">
          <MessageActions message={message} text={msgText} />
        </div>
      </div>
    </div>
  );
});

export interface ChatTimelineHandle {
  pinAndScrollToBottom: () => void;
}

interface ChatTimelineProps {
  activeSessionId: string | null;
  timeline: TimelineRow[];
  isBusy: boolean;
  timings: Record<string, TurnTiming | undefined>;
  activeDispatch?: PendingDispatchMessage;
  composerHeight: number;
  errorBanner?: string | null;
  onPickPrompt?: (prompt: string) => void;
}

export const ChatTimeline = memo(
  forwardRef<ChatTimelineHandle, ChatTimelineProps>(function ChatTimeline(
    {
      activeSessionId,
      timeline,
      isBusy,
      timings,
      activeDispatch,
      composerHeight,
      errorBanner,
      onPickPrompt,
    },
    ref,
  ) {
    const [pinnedToBottom, setPinnedToBottom] = useState(true);
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const pinnedToBottomRef = useRef(true);
    const pendingScrollOffsetRef = useRef<{
      sessionId: string;
      offset: number;
    } | null>(null);
    const saveTimerRef = useRef<number | null>(null);
    const autoScrollRafRef = useRef<number | null>(null);
    const restoredSessionRef = useRef<string | null>(null);
    const timelineRef = useRef(timeline);
    timelineRef.current = timeline;

    const flushPendingScrollOffset = useCallback(() => {
      if (saveTimerRef.current != null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const pending = pendingScrollOffsetRef.current;
      if (pending) {
        pendingScrollOffsetRef.current = null;
        useSessionStore
          .getState()
          .saveScrollOffset(pending.sessionId, pending.offset);
      }
    }, []);

    const cancelAutoScroll = useCallback(() => {
      if (autoScrollRafRef.current != null) {
        window.cancelAnimationFrame(autoScrollRafRef.current);
        autoScrollRafRef.current = null;
      }
    }, []);

    const scrollToBottomNow = useCallback(() => {
      const el = scrollRef.current;
      if (!el) return;
      el.scrollTop = el.scrollHeight;
      if (activeSessionId) {
        pendingScrollOffsetRef.current = {
          sessionId: activeSessionId,
          offset: el.scrollTop,
        };
      }
    }, [activeSessionId]);

    const pinAndScrollToBottom = useCallback(() => {
      if (!pinnedToBottomRef.current) {
        pinnedToBottomRef.current = true;
        setPinnedToBottom(true);
      }
      scrollToBottomNow();
      cancelAutoScroll();
      autoScrollRafRef.current = window.requestAnimationFrame(() => {
        autoScrollRafRef.current = null;
        if (pinnedToBottomRef.current) {
          scrollToBottomNow();
        }
      });
    }, [cancelAutoScroll, scrollToBottomNow]);

    useImperativeHandle(
      ref,
      () => ({
        pinAndScrollToBottom,
      }),
      [pinAndScrollToBottom],
    );

    const getItemKey = useCallback(
      (index: number) => timelineRef.current[index]?.id ?? index,
      [],
    );
    const estimateSize = useCallback(
      (index: number) => estimateTimelineRowHeight(timelineRef.current[index]),
      [],
    );
    const getScrollElement = useCallback(() => scrollRef.current, []);

    const virtualizer = useVirtualizer({
      count: timeline.length,
      getItemKey,
      getScrollElement,
      estimateSize,
      overscan: 4,
    });

    const totalSize = virtualizer.getTotalSize();

    // Flush pending scroll offset when switching sessions or unmounting
    useEffect(() => {
      restoredSessionRef.current = null;
      return () => {
        flushPendingScrollOffset();
        cancelAutoScroll();
      };
    }, [activeSessionId, flushPendingScrollOffset, cancelAutoScroll]);

    // Restore scroll position once the active session's timeline is populated
    useEffect(() => {
      const el = scrollRef.current;
      if (!el || !activeSessionId || timeline.length === 0) return;
      if (restoredSessionRef.current === activeSessionId) return;
      restoredSessionRef.current = activeSessionId;

      const saved = useSessionStore.getState().scrollOffsets[activeSessionId];
      if (typeof saved === "number") {
        el.scrollTop = saved;
        const nextPinned =
          el.scrollHeight - saved - el.clientHeight < BOTTOM_PIN_THRESHOLD_PX;
        pinnedToBottomRef.current = nextPinned;
        setPinnedToBottom(nextPinned);
      } else {
        el.scrollTop = el.scrollHeight;
        pinnedToBottomRef.current = true;
        setPinnedToBottom(true);
      }
    }, [activeSessionId, timeline.length]);

    // Stick to bottom when streaming, new rows arrive, virtual height grows, or composer grows
    useEffect(() => {
      if (!pinnedToBottom || (timeline.length === 0 && !errorBanner)) return;
      if (autoScrollRafRef.current != null) return;
      autoScrollRafRef.current = window.requestAnimationFrame(() => {
        autoScrollRafRef.current = null;
        if (!pinnedToBottomRef.current) return;
        const el = scrollRef.current;
        if (el) {
          el.scrollTop = el.scrollHeight;
        }
      });
    }, [timeline, totalSize, pinnedToBottom, composerHeight, errorBanner]);

    const handleScroll = useCallback(() => {
      const el = scrollRef.current;
      if (!el) return;
      const distanceFromBottom =
        el.scrollHeight - el.scrollTop - el.clientHeight;
      const nextPinned = distanceFromBottom < BOTTOM_PIN_THRESHOLD_PX;

      if (!nextPinned) {
        cancelAutoScroll();
      }
      if (nextPinned !== pinnedToBottomRef.current) {
        pinnedToBottomRef.current = nextPinned;
        setPinnedToBottom(nextPinned);
      }

      if (activeSessionId) {
        pendingScrollOffsetRef.current = {
          sessionId: activeSessionId,
          offset: el.scrollTop,
        };
        if (saveTimerRef.current != null) {
          window.clearTimeout(saveTimerRef.current);
        }
        saveTimerRef.current = window.setTimeout(() => {
          saveTimerRef.current = null;
          const pending = pendingScrollOffsetRef.current;
          if (pending) {
            pendingScrollOffsetRef.current = null;
            useSessionStore
              .getState()
              .saveScrollOffset(pending.sessionId, pending.offset);
          }
        }, SCROLL_SAVE_DEBOUNCE_MS);
      }
    }, [activeSessionId, cancelAutoScroll]);

    const activeDispatchTiming = useMemo<TurnTiming | undefined>(
      () =>
        activeDispatch ? { startedAt: activeDispatch.startedAt } : undefined,
      [activeDispatch?.startedAt],
    );

    const virtualItems = virtualizer.getVirtualItems();
    const lastAssistantId = [...timeline].reverse().find((row) => row.kind === "assistant")?.id;

    return (
      <>
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="chat-gutter min-h-0 flex-1 overflow-y-auto pt-8 [overflow-anchor:none] [scrollbar-gutter:stable_both-edges]"
          style={{ paddingBottom: composerHeight + 28 }}
        >
          {timeline.length === 0 ? (
            !errorBanner && <ChatEmptyState onPickPrompt={onPickPrompt} />
          ) : (
            <div
              className="chat-content relative"
              style={{ height: `${totalSize}px` }}
            >
              {virtualItems.map((vItem) => {
                const row = timeline[vItem.index];
                if (!row) return null;
                const isUser = row.kind === "user";

                return (
                  <div
                    key={row.id}
                    data-index={vItem.index}
                    ref={virtualizer.measureElement}
                    className={cn(
                      "absolute top-0 left-0 w-full [contain:layout_style]",
                      isUser ? "pb-12" : "pb-10",
                    )}
                    style={{ transform: `translateY(${vItem.start}px)` }}
                  >
                    {row.kind === "user" ? (
                      <UserMessageRow message={row.message} />
                    ) : (
                      <AssistantTurn
                        isLastAssistant={row.id === lastAssistantId}
                        messages={row.messages}
                        running={isBusy && vItem.index === timeline.length - 1}
                        timing={
                          row.user
                            ? (timings[row.user.id] ??
                              (activeDispatch &&
                              (row.user.id === activeDispatch.id ||
                                row.id === `${activeDispatch.id}:reply`)
                                ? activeDispatchTiming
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
          {errorBanner && (
            <div className="chat-content pb-10" role="alert">
              <div className="flex items-center gap-2 text-[12px] font-medium text-destructive">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>执行异常</span>
              </div>
              <p className="mt-2 whitespace-pre-wrap text-[13px] leading-relaxed text-graphite [overflow-wrap:anywhere]">
                {errorBanner}
              </p>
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
              onClick={pinAndScrollToBottom}
              className="pointer-events-auto inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-hairline bg-canvas/96 text-ink shadow-lift backdrop-blur-md transition-colors hover:bg-soft-cloud"
            >
              <ArrowDown className="h-[18px] w-[18px]" />
              <span className="sr-only">回到底部</span>
            </button>
          </div>
        )}
      </>
    );
  }),
);
