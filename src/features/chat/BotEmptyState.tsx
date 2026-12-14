import { memo } from "react";
import { ChevronRight } from "lucide-react";
import { BotMascot } from "@/components/BotMascot";
import { cn } from "@/lib/utils";
import { useBotStore } from "@/stores/botStore";
import { useUiStore } from "@/stores/uiStore";

const BOT_STARTER_PROMPTS = [
  "梳理今天的工作待办",
  "总结最近的项目进展",
  "帮我查看最近生成的产物",
] as const;

interface BotEmptyStateProps {
  onPickPrompt?: (prompt: string) => void;
}

export const BotEmptyState = memo(function BotEmptyState({
  onPickPrompt,
}: BotEmptyStateProps) {
  const primaryStatus = useBotStore((state) => state.channels[0]?.status ?? "unbound");
  const openSettingsTab = useUiStore((state) => state.openSettingsTab);

  const statusMeta =
    primaryStatus === "connected"
      ? {
          label: "微信 Bot 已连接",
          dotClass: "bg-emerald-500",
          pillClass:
            "border-emerald-500/25 bg-emerald-500/[0.07] text-emerald-700 hover:bg-emerald-500/[0.12] dark:border-emerald-400/25 dark:bg-emerald-400/10 dark:text-emerald-300 dark:hover:bg-emerald-400/15",
          showArrow: false,
        }
      : primaryStatus === "connecting" || primaryStatus === "reconnecting"
        ? {
            label: primaryStatus === "reconnecting" ? "微信 Bot 重连中…" : "微信 Bot 连接中…",
            dotClass: "bg-graphite animate-pulse",
            pillClass:
              "border-hairline bg-soft-cloud/70 text-graphite hover:bg-soft-cloud",
            showArrow: false,
          }
        : primaryStatus === "error" || primaryStatus === "auth_expired"
          ? {
              label: primaryStatus === "auth_expired" ? "微信凭证已过期 · 去重连" : "微信 Bot 连接异常 · 去检查",
              dotClass: "bg-destructive",
              pillClass:
                "border-danger-border bg-danger-soft text-destructive hover:bg-destructive/15",
              showArrow: true,
            }
          : {
              label: "绑定微信远程 Bot",
              dotClass: "bg-steel/60",
              pillClass:
                "border-hairline bg-canvas/85 text-graphite hover:border-ink/25 hover:bg-soft-cloud/80 hover:text-ink",
              showArrow: true,
            };

  return (
    <div className="mx-auto flex min-h-full max-w-[680px] flex-col items-center justify-center px-4 py-12 text-center">
      {/* Hero Mascot with subtle warm coral aura */}
      <div className="relative mb-5 flex items-center justify-center">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -inset-6 rounded-full bg-[radial-gradient(circle,rgba(255,104,66,0.16)_0%,rgba(255,147,101,0.06)_48%,transparent_72%)] blur-xl dark:bg-[radial-gradient(circle,rgba(255,104,66,0.22)_0%,rgba(255,147,101,0.08)_48%,transparent_72%)]"
        />
        <BotMascot
          alt="Orbit Bot"
          className="relative size-28 drop-shadow-[0_10px_24px_rgba(196,33,25,0.14)] dark:drop-shadow-[0_12px_28px_rgba(0,0,0,0.45)]"
        />
      </div>

      {/* Live WeChat Bot connection pill */}
      <button
        type="button"
        onClick={() => openSettingsTab("bot")}
        className={cn(
          "mb-4 inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-[11.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring",
          statusMeta.pillClass,
        )}
      >
        <span className={cn("h-1.5 w-1.5 rounded-full", statusMeta.dotClass)} />
        <span>{statusMeta.label}</span>
        {statusMeta.showArrow && <ChevronRight className="h-3 w-3 opacity-75" />}
      </button>

      {/* Greeting & Description */}
      <h2 className="text-[20px] font-medium leading-[1.35] tracking-[-0.02em] text-ink">
        嗨，我是 Orbit Bot
      </h2>
      <p className="mt-2 max-w-[420px] text-[13.5px] leading-[1.6] text-steel">
        可以直接在这里对话，也可以在微信里随时向我派发任务、同步进度或查看产物。
      </p>

      {/* Lightweight starter prompt pills */}
      {onPickPrompt && (
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
          {BOT_STARTER_PROMPTS.map((prompt) => (
            <button
              key={prompt}
              type="button"
              onClick={() => onPickPrompt(prompt)}
              className="cursor-pointer rounded-full border border-hairline bg-canvas/85 px-3.5 py-1.5 text-[12.5px] text-graphite transition-colors hover:border-ink/25 hover:bg-soft-cloud/80 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
            >
              {prompt}
            </button>
          ))}
        </div>
      )}
    </div>
  );
});
