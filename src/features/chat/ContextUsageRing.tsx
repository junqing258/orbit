import { memo, useMemo } from "react";
import { Badge } from "@/components/ui/badge";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { MessageItem, SessionTokenUsage } from "@/lib/ipc/types";
import { cn } from "@/lib/utils";
import { getMessageText } from "./messagePresentation";

interface ContextUsageRingProps {
  model: string;
  messages: MessageItem[];
  draftText: string;
  usage?: SessionTokenUsage;
  modelContextWindow?: number | null;
}

export function inferModelContextWindow(model: string): number {
  const lower = model.toLowerCase();
  if (lower.includes("gemini")) return 1_000_000;
  if (lower.includes("deepseek-flash") || lower.includes("deepseek-v4")) {
    return 1_048_576;
  }
  if (lower.includes("deepseek")) return 128_000;
  if (lower.includes("gpt-5") || lower.includes("codex")) return 272_000;
  return 200_000;
}

function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f)
    ) {
      cjk++;
    }
  }
  const other = text.length - cjk;
  return Math.ceil(cjk / 1.5 + other / 4);
}

export function formatTokenCount(count: number): string {
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1)}M`;
  }
  if (count >= 1_000) {
    return `${(count / 1_000).toFixed(count >= 100_000 ? 0 : 1)}K`;
  }
  return String(count);
}

export const ContextUsageRing = memo(function ContextUsageRing({
  model,
  messages,
  draftText,
  usage,
  modelContextWindow,
}: ContextUsageRingProps) {
  const hasRealUsage = Boolean(usage && usage.usedTokens > 0);
  const messagesEstimatedTokens = useMemo(() => {
    if (hasRealUsage) return 0;
    let total = 0;
    for (const msg of messages) {
      total += estimateTextTokens(getMessageText(msg));
    }
    return total;
  }, [hasRealUsage, messages]);

  const stats = useMemo(() => {
    const configuredWindow =
      typeof modelContextWindow === "number" && modelContextWindow > 0
        ? modelContextWindow
        : null;
    const fallbackWindow = configuredWindow ?? inferModelContextWindow(model);
    if (usage && usage.usedTokens > 0) {
      const contextWindow = usage.contextWindow ?? fallbackWindow;
      const ratio =
        contextWindow > 0
          ? Math.min(1, Math.max(0, usage.usedTokens / contextWindow))
          : 0;
      return {
        usedTokens: usage.usedTokens,
        contextWindow,
        ratio,
        isEstimated: false,
      };
    }

    const estimated = messagesEstimatedTokens + estimateTextTokens(draftText);
    const ratio =
      fallbackWindow > 0
        ? Math.min(1, Math.max(0, estimated / fallbackWindow))
        : 0;
    return {
      usedTokens: estimated,
      contextWindow: fallbackWindow,
      ratio,
      isEstimated: true,
    };
  }, [model, modelContextWindow, messagesEstimatedTokens, draftText, usage]);

  const rawPercent = stats.ratio * 100;
  const percentLabel =
    stats.usedTokens === 0
      ? "0%"
      : rawPercent < 1
        ? "<1%"
        : `${Math.round(rawPercent)}%`;

  const radius = 7.25;
  const circumference = 2 * Math.PI * radius;
  const visualRatio =
    stats.usedTokens > 0 ? Math.max(stats.ratio, 0.04) : 0;
  const strokeDashoffset = circumference * (1 - visualRatio);

  const ringColor =
    rawPercent >= 90
      ? "text-destructive"
      : rawPercent >= 70
        ? "text-amber-500"
        : "text-graphite dark:text-charcoal";

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`上下文容量：${percentLabel}`}
          title={`上下文容量 ${percentLabel}（${formatTokenCount(stats.usedTokens)} / ${formatTokenCount(stats.contextWindow)} tokens${stats.isEstimated ? " · 估算" : ""}）`}
          className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-soft-cloud focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
        >
          <svg
            viewBox="0 0 20 20"
            className="h-[19px] w-[19px]"
            aria-hidden="true"
          >
            <circle
              cx="10"
              cy="10"
              r={radius}
              fill="none"
              strokeWidth="2.1"
              className="stroke-hairline dark:stroke-white/18"
            />
            {visualRatio > 0 && (
              <circle
                cx="10"
                cy="10"
                r={radius}
                fill="none"
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeDasharray={circumference}
                strokeDashoffset={strokeDashoffset}
                transform="rotate(-90 10 10)"
                className={cn(
                  "stroke-current transition-all duration-300",
                  ringColor,
                )}
              />
            )}
          </svg>
        </button>
      </PopoverTrigger>

      <PopoverContent side="top" align="end" className="w-60 space-y-2 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-semibold text-ink">上下文容量</span>
            <Badge variant="code" className="px-1.5 py-0 text-[9.5px]">
              {stats.isEstimated ? "估算" : "实时"}
            </Badge>
          </div>
          <span
            className={cn(
              "font-mono text-xs font-semibold",
              rawPercent >= 90
                ? "text-destructive"
                : rawPercent >= 70
                  ? "text-amber-600 dark:text-amber-400"
                  : "text-ink",
            )}
          >
            {percentLabel}
          </span>
        </div>

        <div className="h-1.5 w-full overflow-hidden rounded-full bg-soft-cloud">
          <div
            className={cn(
              "h-full rounded-full transition-all duration-300",
              rawPercent >= 90
                ? "bg-destructive"
                : rawPercent >= 70
                  ? "bg-amber-500"
                  : "bg-ink",
            )}
            style={{ width: `${Math.min(100, Math.max(visualRatio * 100, 0))}%` }}
          />
        </div>

        <div className="flex items-center justify-between text-[11px] text-steel">
          <span>已使用</span>
          <span className="font-mono text-charcoal">
            {formatTokenCount(stats.usedTokens)} /{" "}
            {formatTokenCount(stats.contextWindow)} tokens
          </span>
        </div>

        {usage && usage.usedTokens > 0 && (
          <div className="grid grid-cols-2 gap-1.5 border-t border-hairline pt-2 text-[11px]">
            <div className="flex items-center justify-between rounded-[6px] bg-soft-cloud px-2 py-1">
              <span className="text-steel">输入</span>
              <span className="font-mono text-ink">
                {formatTokenCount(usage.inputTokens)}
              </span>
            </div>
            <div className="flex items-center justify-between rounded-[6px] bg-soft-cloud px-2 py-1">
              <span className="text-steel">缓存</span>
              <span className="font-mono text-ink">
                {formatTokenCount(usage.cachedInputTokens)}
              </span>
            </div>
            <div className="flex items-center justify-between rounded-[6px] bg-soft-cloud px-2 py-1">
              <span className="text-steel">输出</span>
              <span className="font-mono text-ink">
                {formatTokenCount(usage.outputTokens)}
              </span>
            </div>
            <div className="flex items-center justify-between rounded-[6px] bg-soft-cloud px-2 py-1">
              <span className="text-steel">推理</span>
              <span className="font-mono text-ink">
                {formatTokenCount(usage.reasoningOutputTokens)}
              </span>
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
});
