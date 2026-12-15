import { useCallback, useEffect, useRef, useState } from "react";
import { Copy, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ipc } from "@/lib/ipc/client";
import type { RequestRouteDiagnostic } from "@/lib/ipc/types";
import { useProviderStore } from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";

const sources: Record<RequestRouteDiagnostic["configSource"], string> = {
  codex_config: "Codex 进程配置",
  thread_override: "Codex 会话覆盖配置",
  kernel_config: "独立内核配置",
  unavailable: "无法读取 Codex 配置",
};
const statuses: Record<string, string> = {
  dispatching: "正在发送", running: "进行中", completed: "已完成", failed: "失败", interrupted: "已停止",
};

function comparableUrl(value: string): string {
  return value.replace(/^wss:/, "https:").replace(/^ws:/, "http:").replace(/\/$/, "");
}

function RouteDetails({ route }: { route: RequestRouteDiagnostic }) {
  const mismatch = Boolean(
    (route.endpoint && route.observedEndpoint && comparableUrl(route.endpoint) !== comparableUrl(route.observedEndpoint)) ||
    (route.selectedBaseUrl && route.effectiveBaseUrl && comparableUrl(route.selectedBaseUrl) !== comparableUrl(route.effectiveBaseUrl)),
  );
  return (
    <div className="space-y-2.5 border-t border-hairline p-3 text-[11px]">
      {mismatch && <p role="alert" className="rounded bg-danger-soft p-2 text-destructive">请求地址与配置不一致</p>}
      <dl className="space-y-2">
        <div><dt className="text-steel">Orbit 所选 Base URL</dt><dd className="break-all font-mono text-ink">{route.selectedBaseUrl ?? "默认环境"}</dd></div>
        <div><dt className="text-steel">生效 Base URL · <span>{sources[route.configSource]}</span></dt><dd className="break-all font-mono text-ink">{route.effectiveBaseUrl ?? "未知，未读取到配置"}</dd></div>
        <div className="rounded bg-soft-cloud p-2"><dt className="text-steel">请求 Endpoint（按生效配置）</dt><dd className="break-all font-mono text-ink">{route.endpoint ?? "未知"}</dd></div>
        {route.observedEndpoint ? (
          <div className="rounded bg-soft-cloud p-2"><dt className="text-steel">HTTP 错误回传的请求地址</dt><dd className="break-all font-mono text-ink">{route.observedEndpoint}</dd></div>
        ) : (
          <div className="text-steel">尚未观测到网络地址；CLI 未回传 HTTP 请求 URL。</div>
        )}
        <div><dt className="text-steel">模型</dt><dd className="break-all font-mono text-ink">{route.model ?? "默认模型"}</dd></div>
        <div><dt className="text-steel">内核 / 协议标识</dt><dd className="break-all font-mono text-ink">{route.modelProvider ?? "未知"}</dd></div>
        <div><dt className="text-steel">供应商 ID / 配置版本</dt><dd className="break-all font-mono text-ink">{route.providerId} / {route.configVersion}</dd></div>
        <div><dt className="text-steel">Runtime / 任务 ID</dt><dd className="break-all font-mono text-ink">{route.runtimeId}<br />{route.taskId}</dd></div>
      </dl>
    </div>
  );
}

export function RequestDiagnostics() {
  const sessionId = useSessionStore((state) => state.activeSessionId);
  const providers = useProviderStore((state) => state.providers);
  const [routes, setRoutes] = useState<RequestRouteDiagnostic[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const requestVersion = useRef(0);

  const load = useCallback(async () => {
    const version = ++requestVersion.current;
    setLoading(true);
    try {
      const result = await ipc.requestRouteList(sessionId);
      if (version !== requestVersion.current) return;
      setRoutes(result);
      setError(null);
    } catch (reason) {
      if (version === requestVersion.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    setRoutes([]);
    setError(null);
    setCopyStatus(null);
    void load();
    const timer = window.setInterval(() => void load(), 2000);
    return () => { window.clearInterval(timer); requestVersion.current += 1; };
  }, [load]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(routes, null, 2));
      setCopyStatus("诊断已复制");
    } catch {
      setCopyStatus("无法复制，请检查剪贴板权限");
    }
  };

  return (
    <section aria-label="请求路由调试" className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-ink">请求路由调试</h3>
        <div className="flex gap-1">
          <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="复制路由诊断" disabled={!routes.length} onClick={() => void copy()}><Copy className="h-3.5 w-3.5" /></Button>
          <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="刷新请求路由" onClick={() => void load()}><RefreshCw className={loading ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} /></Button>
        </div>
      </div>
      <p className="text-[10.5px] leading-relaxed text-steel">{sessionId ? "当前会话" : "所有会话"}最近 20 次请求，每 2 秒刷新；记录仅保留至应用退出。地址已移除认证信息和查询参数。</p>
      {error && <p role="alert" className="text-[11px] text-destructive">{error}</p>}
      {copyStatus && <p role="status" className="text-[11px] text-steel">{copyStatus}</p>}
      {!routes.length && !loading && !error && <p className="rounded-[6px] border border-hairline bg-soft-cloud px-3 py-5 text-center text-xs text-steel">暂无请求记录，发送消息后可在这里查看路由。</p>}
      {routes.map((route, index) => (
        <details key={`${route.runtimeId}:${route.taskId}`} open={index === 0} className="overflow-hidden rounded-[6px] border border-hairline bg-card">
          <summary className="cursor-pointer p-3 text-xs text-ink">
            {providers.find((provider) => provider.id === route.providerId)?.name ?? route.providerId}
            <Badge variant={route.status === "failed" ? "destructive" : "outline"} className="ml-2 text-[10px]">{statuses[route.status] ?? route.status}</Badge>
            <span className="mt-1 block text-[10px] text-steel">{new Date(route.startedAt).toLocaleTimeString()} · {route.model ?? "CLI 默认模型"}</span>
          </summary>
          <RouteDetails route={route} />
        </details>
      ))}
    </section>
  );
}
