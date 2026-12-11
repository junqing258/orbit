import { useState } from "react";
import {
  Check,
  Copy,
  ExternalLink,
  FolderOpen,
  Globe,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ipc, isTauriRuntime } from "@/lib/ipc/client";
import { useStaticServerStore } from "@/stores/staticServerStore";
import { useUiStore } from "@/stores/uiStore";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatUpdatedAt(timestampMs: number): string {
  if (!timestampMs) return "未知时间";
  try {
    return new Date(timestampMs).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function StaticPreviewPanel() {
  const { status, sites, loading, error, restartServer, deleteSite, clearSites } =
    useStaticServerStore();
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setActionError(null);
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1800);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const openExternal = async (url: string) => {
    try {
      setActionError(null);
      if (isTauriRuntime()) {
        await openUrl(url);
      } else {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const revealPath = async (fullPath: string) => {
    if (!isTauriRuntime()) return;
    try {
      setActionError(null);
      await ipc.fileAction(fullPath, null, "reveal");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-3.5">
      {/* Server Status Card */}
      <Card>
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-1.5 text-[13px]">
              <Globe className="h-4 w-4 text-ink" />
              内置静态 HTTP 服务
            </CardTitle>
            <div className="flex items-center gap-1.5">
              <Badge
                variant={status?.running ? "default" : "outline"}
                className="text-[10px]"
              >
                {status?.running
                  ? status.lanAvailable
                    ? "局域网已就绪"
                    : "仅本机运行"
                  : status?.enabled === false
                    ? "已关闭"
                    : "未启动"}
              </Badge>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-2.5 text-xs">
          {status?.baseUrl ? (
            <div className="flex items-center justify-between gap-2 rounded-[6px] bg-soft-cloud px-3 py-2">
              <span className="truncate font-mono text-[11.5px] text-ink">
                {status.baseUrl}
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-6 w-6"
                  title="复制基础地址"
                  aria-label="复制基础地址"
                  onClick={() => void copyText("base", status.baseUrl!)}
                >
                  {copiedKey === "base" ? (
                    <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-6 w-6"
                  title="重启并刷新局域网 IP"
                  aria-label="重启并刷新局域网 IP"
                  disabled={loading}
                  onClick={() => void restartServer()}
                >
                  <RefreshCw
                    className={loading ? "h-3 w-3 animate-spin" : "h-3 w-3"}
                  />
                </Button>
              </div>
            </div>
          ) : (
            <div className="rounded-[6px] bg-soft-cloud px-3 py-2 text-[11.5px] text-steel">
              服务未运行，可在设置中开启内置静态预览服务。
            </div>
          )}

          {status?.rootDir && (
            <div className="flex items-center justify-between gap-2 px-0.5 text-[11px] text-steel">
              <span className="truncate font-mono" title={status.rootDir}>
                {status.rootDir}
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-[11px]"
                  onClick={() => void revealPath(status.rootDir)}
                >
                  <FolderOpen className="h-3 w-3" />
                  目录
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-[11px]"
                  onClick={() => setSettingsOpen(true)}
                >
                  配置
                </Button>
              </div>
            </div>
          )}

          {(error || actionError) && (
            <div
              role="alert"
              className="rounded-[6px] bg-danger-soft px-3 py-2 text-[11px] text-destructive"
            >
              {actionError ?? error}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Published Static HTML Sites */}
      <div className="overflow-hidden rounded-[6px] border border-hairline bg-card">
        <div className="flex items-center justify-between border-b border-hairline bg-soft-cloud px-3.5 py-2">
          <span className="text-xs font-medium text-ink">
            已生成静态页面（{sites.length}）
          </span>
          {sites.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px] text-steel hover:text-destructive"
              onClick={() => void clearSites()}
            >
              清空全部
            </Button>
          )}
        </div>

        {sites.length === 0 ? (
          <div className="space-y-1 px-4 py-8 text-center text-xs text-steel">
            <p>暂无已发布的静态 HTML 页面</p>
            <p className="text-[11px] opacity-80">
              让 Agent 生成静态页面后会自动出现在这里，并直接返回局域网可访问网址。
            </p>
          </div>
        ) : (
          <div className="divide-y divide-hairline">
            {sites.map((site) => (
              <div key={site.slug} className="space-y-1.5 px-3.5 py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="truncate text-xs font-medium text-ink"
                    title={site.entryPath}
                  >
                    {site.name}
                  </span>
                  <span className="shrink-0 font-mono text-[10.5px] text-steel tabular-nums">
                    {formatBytes(site.sizeBytes)} · {formatUpdatedAt(site.updatedAt)}
                  </span>
                </div>

                <div className="truncate font-mono text-[11px] text-graphite">
                  {site.url}
                </div>

                <div className="flex items-center gap-1 pt-0.5">
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => void openExternal(site.url)}
                  >
                    <ExternalLink className="h-3 w-3" />
                    打开
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => void copyText(site.slug, site.url)}
                  >
                    {copiedKey === site.slug ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                        已复制
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        复制网址
                      </>
                    )}
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="ml-auto h-6 w-6 text-steel hover:text-ink"
                    title="在文件管理器中显示"
                    aria-label="在文件管理器中显示"
                    onClick={() => void revealPath(site.fullPath)}
                  >
                    <FolderOpen className="h-3 w-3" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-6 w-6 text-steel hover:text-destructive"
                    title="删除该静态站点"
                    aria-label={`删除 ${site.name}`}
                    onClick={() => void deleteSite(site.slug)}
                  >
                    <Trash2 className="h-3 w-3" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
