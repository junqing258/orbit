import { useState } from "react";
import { CheckCircle2, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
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
      className="pointer-events-auto mb-2 overflow-hidden rounded-2xl border border-hairline bg-surface-input shadow-composer"
    >
      {isList && (
        <div className="flex items-center justify-between gap-2 border-b border-hairline bg-soft-cloud/40 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2 text-xs font-semibold text-ink">
            <ShieldAlert className="h-4 w-4 shrink-0 text-graphite" />
            <span className="truncate">
              权限审批请求 · {approvals.length}
            </span>
          </div>
          <span className="shrink-0 rounded-md bg-soft-cloud px-2 py-1 text-[11px] font-medium text-steel">
            等待审批 · {approvals.length}
          </span>
        </div>
      )}

      <ol
        className={
          isList
            ? "max-h-[min(19rem,42vh)] divide-y divide-hairline overflow-y-auto"
            : undefined
        }
      >
        {approvals.map((req, index) => {
          const busy = Boolean(submitting[req.approvalId]);
          return (
            <li
              key={req.approvalId}
              className={isList ? "space-y-2.5 px-4 py-3" : "space-y-3 p-4"}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2 text-xs font-semibold text-ink">
                  {isList ? (
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-soft-cloud text-[11px] font-semibold text-graphite">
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
                  <span className="shrink-0 rounded-md bg-soft-cloud px-2 py-1 text-[11px] font-medium text-steel">
                    等待审批
                  </span>
                )}
              </div>

              <pre
                className={
                  isList
                    ? "max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline/60 bg-surface-code/70 px-3 py-2.5 font-mono text-xs leading-relaxed text-charcoal"
                    : "max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline/60 bg-surface-code/70 px-3 py-3 font-mono text-xs leading-relaxed text-charcoal"
                }
              >
                {req.summary}
              </pre>

              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <Button
                  size="sm"
                  variant="default"
                  disabled={busy}
                  className="h-8 rounded-lg px-3 text-xs"
                  onClick={() => void handleDecision(req, "accept")}
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  允许一次
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  className="h-8 rounded-lg px-3 text-xs"
                  onClick={() => void handleDecision(req, "accept_for_session")}
                >
                  本会话允许
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  className="h-8 rounded-lg px-3 text-xs"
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
