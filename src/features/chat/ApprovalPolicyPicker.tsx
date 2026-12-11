import { useState } from "react";
import { Check, ChevronDown, ShieldAlert, ShieldCheck, ShieldOff } from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { ApprovalPolicy, SandboxMode } from "@/lib/ipc/types";
import { cn } from "@/lib/utils";
import { useSettingsStore } from "@/stores/settingsStore";

const APPROVAL_OPTIONS: Array<{
  value: ApprovalPolicy;
  label: string;
  desc: string;
  icon: typeof ShieldAlert;
}> = [
  {
    value: "on-request",
    label: "按需审批",
    desc: "执行高风险命令或越界写入前弹出审批确认",
    icon: ShieldAlert,
  },
  {
    value: "untrusted",
    label: "严格审批",
    desc: "除安全只读命令外，每次修改或执行均需审批",
    icon: ShieldCheck,
  },
  {
    value: "never",
    label: "自动放行",
    desc: "不弹出审批确认，自动执行操作（谨慎开启）",
    icon: ShieldOff,
  },
];

const SANDBOX_OPTIONS: Array<{
  value: SandboxMode;
  label: string;
}> = [
  { value: "read-only", label: "只读" },
  { value: "workspace-write", label: "工作区可写" },
  { value: "danger-full-access", label: "完全访问" },
];

export function ApprovalPolicyPicker({
  onError,
}: {
  onError?: (message: string) => void;
}) {
  const { settings, updateSettings } = useSettingsStore();
  const [open, setOpen] = useState(false);

  const policy = (settings.approvalPolicy || "on-request") as ApprovalPolicy;
  const sandbox = (settings.sandboxMode || "workspace-write") as SandboxMode;

  const activePolicy =
    APPROVAL_OPTIONS.find((opt) => opt.value === policy) ?? APPROVAL_OPTIONS[0];
  const activeSandbox =
    SANDBOX_OPTIONS.find((opt) => opt.value === sandbox) ?? SANDBOX_OPTIONS[1];
  const TriggerIcon = activePolicy.icon;

  const handleUpdate = async (patch: {
    approvalPolicy?: ApprovalPolicy;
    sandboxMode?: SandboxMode;
  }) => {
    try {
      await updateSettings(patch);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`审批权限设置：${activePolicy.label}`}
          title={`审批权限：${activePolicy.label} · 沙箱：${activeSandbox.label}`}
          className={cn(
            "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-transparent px-2.5 text-[12px] font-medium transition-[background-color,color,transform] duration-150 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring",
            policy === "never"
              ? "border-danger-border/60 bg-danger-soft/50 text-destructive hover:bg-danger-soft"
              : open
                ? "border-hairline bg-soft-cloud text-ink"
                : "text-graphite hover:bg-soft-cloud hover:text-ink",
          )}
        >
          <TriggerIcon className="h-[15px] w-[15px] shrink-0 stroke-[1.85]" />
          <ChevronDown aria-hidden="true" className={cn("h-3 w-3 text-steel transition-transform", open && "rotate-180")} />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-[min(320px,calc(100vw-24px))] space-y-3 rounded-xl border border-hairline p-2 shadow-modal">
        <div className="space-y-1.5">
          <div className="px-2 py-1 text-[11px] font-medium text-steel">
            审批权限策略
          </div>
          <div className="space-y-1" role="radiogroup" aria-label="审批权限策略">
            {APPROVAL_OPTIONS.map((opt) => {
              const IconComp = opt.icon;
              const selected = opt.value === policy;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => void handleUpdate({ approvalPolicy: opt.value })}
                  className={cn(
                    "flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2.5 text-left transition-colors hover:bg-soft-cloud focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring",
                    selected && "bg-soft-cloud",
                  )}
                >
                  <IconComp
                    className={cn(
                      "mt-0.5 h-4 w-4 shrink-0",
                      opt.value === "never"
                        ? "text-destructive"
                        : selected
                          ? "text-ink"
                          : "text-graphite",
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={cn(
                          "text-xs",
                          selected
                            ? "font-semibold text-ink"
                            : "font-medium text-charcoal",
                        )}
                      >
                        {opt.label}
                      </span>
                      {selected && (
                        <Check className="h-3.5 w-3.5 shrink-0 text-ink" />
                      )}
                    </div>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-steel">
                      {opt.desc}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-1.5 border-t border-hairline pt-2">
          <div className="px-2 py-1 text-[11px] font-medium text-steel">
            工作区沙箱
          </div>
          <div
            role="radiogroup"
            aria-label="工作区沙箱"
            className="grid grid-cols-3 gap-1 rounded-lg bg-soft-cloud p-1"
          >
            {SANDBOX_OPTIONS.map((opt) => {
              const selected = opt.value === sandbox;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => void handleUpdate({ sandboxMode: opt.value })}
                  className={cn(
                    "cursor-pointer rounded-md py-1.5 text-[11px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring font-medium transition-all",
                    selected
                      ? "bg-canvas text-ink shadow-lift"
                      : "text-graphite hover:text-ink",
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
