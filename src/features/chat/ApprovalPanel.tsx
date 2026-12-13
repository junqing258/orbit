import { useState } from "react";
import { CheckCircle2, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { menuSurfaceClass } from "@/components/ui/menu-styles";
import type {
  ApprovalDecisionKind,
  ApprovalRequestPayload,
} from "@/lib/ipc/types";

interface ApprovalPanelProps {
  approvals: ApprovalRequestPayload[];
  onRespond: (
    runtimeId: string,
    approvalId: string,
    decision: ApprovalDecisionKind,
  ) => Promise<void>;
}

export function approvalContent(req: ApprovalRequestPayload): string {
  const candidates = [req.summary, req.detail.command, req.detail.reason];
  for (const value of candidates) {
    if (typeof value === "string" && value.trim()) return value;
    if (Array.isArray(value) && value.every((part) => typeof part === "string")) {
      const command = value.join(" ");
      if (command.trim()) return command;
    }
  }
  const detail = Object.fromEntries(
    Object.entries(req.detail).filter(([, value]) => value != null && value !== ""),
  );
  return Object.keys(detail).length
    ? JSON.stringify(detail, null, 2)
    : "此请求未提供操作详情，请谨慎审批。";
}

export function ApprovalPanel({ approvals, onRespond }: ApprovalPanelProps) {
  const [submitting, setSubmitting] = useState<Record<string, boolean>>({});

  if (approvals.length === 0) return null;

  const isList = approvals.length > 1;

  const handleDecision = async (
    req: ApprovalRequestPayload,
    decision: ApprovalDecisionKind,
  ) => {
    if (submitting[req.approvalId]) return;
    setSubmitting((prev) => ({ ...prev, [req.approvalId]: true }));
    try {
      await onRespond(req.runtimeId, req.approvalId, decision);
    } finally {
      setSubmitting((prev) => {
        if (!prev[req.approvalId]) return prev;
        const next = { ...prev };
        delete next[req.approvalId];
        return next;
      });
    }
  };

  return (
    <section
      aria-label="权限审批请求"
      className={`${menuSurfaceClass} @container pointer-events-auto mb-2 flex max-h-[min(20rem,42dvh)] min-h-0 min-w-0 flex-col overflow-hidden`}
    >
      {isList && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline bg-soft-cloud/40 px-2 py-1.5">
          <div className="flex min-w-0 items-center gap-2 text-xs font-semibold text-ink">
            <ShieldAlert className="h-4 w-4 shrink-0 text-graphite" />
            <span className="truncate">
              权限审批请求 · {approvals.length}
            </span>
          </div>
          <span className="shrink-0 rounded-[6px] bg-soft-cloud px-1.5 py-0.5 text-[11px] font-medium text-steel">
            等待审批 · {approvals.length}
          </span>
        </div>
      )}

      <ol
        className="min-h-0 min-w-0 flex-1 divide-y divide-hairline overflow-x-hidden overflow-y-auto overscroll-contain"
      >
        {approvals.map((req, index) => {
          const busy = Boolean(submitting[req.approvalId]);
          return (
            <li
              key={req.approvalId}
              className="grid min-w-0 auto-rows-max grid-cols-1 items-center gap-1.5 p-2 @min-[480px]:grid-cols-[minmax(0,1fr)_auto]"
            >
              <div className="flex min-w-0 items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2 text-xs font-semibold text-ink">
                  {isList ? (
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-soft-cloud text-[11px] font-semibold text-graphite">
                      {index + 1}
                    </span>
                  ) : (
                    <ShieldAlert className="h-4 w-4 shrink-0 text-graphite" />
                  )}
                  <span className="truncate">
                    {isList
                      ? req.kind.includes("commandExecution")
                        ? "执行命令"
                        : req.kind.includes("fileChange")
                          ? "修改文件"
                          : "请求操作权限"
                      : "权限审批请求"}
                  </span>
                </div>
                {isList ? (
                  <span className="shrink-0 text-[11px] text-steel">
                    等待审批
                  </span>
                ) : (
                  <span className="shrink-0 rounded-[6px] bg-soft-cloud px-1.5 py-0.5 text-[11px] font-medium text-steel">
                    等待审批
                  </span>
                )}
              </div>

              <div className="min-w-0 @min-[480px]:col-span-2 @min-[480px]:row-start-2">
                <pre className="min-h-[28px] max-h-20 overflow-x-hidden overflow-y-auto overscroll-contain whitespace-pre-wrap rounded-[6px] border border-hairline/60 bg-surface-code/70 px-2 py-1 font-mono text-xs leading-[18px] text-charcoal [overflow-wrap:anywhere]">
                  {approvalContent(req)}
                </pre>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-1 @min-[480px]:col-start-2 @min-[480px]:row-start-1">
                <Button
                  size="sm"
                  variant="default"
                  disabled={busy}
                  className="h-6 gap-1 rounded-[6px] px-1.5 text-[11px]"
                  onClick={() => void handleDecision(req, "accept")}
                >
                  <CheckCircle2 className="h-3 w-3" />
                  允许一次
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  className="h-6 gap-1 rounded-[6px] px-1.5 text-[11px]"
                  onClick={() => void handleDecision(req, "accept_for_session")}
                >
                  本会话允许
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  className="h-6 gap-1 rounded-[6px] px-1.5 text-[11px]"
                  onClick={() => void handleDecision(req, "decline")}
                >
                  拒绝
                </Button>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
