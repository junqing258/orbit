import { useEffect, useMemo, useState } from "react";
import {
  Bot,
  CheckCircle2,
  Link2Off,
  Loader2,
  Plug,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Unplug,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { BotChannelView, BotConnectionStatus, WeChatChannelSettings } from "@/lib/ipc/types";
import { useBotStore } from "@/stores/botStore";
import { useProviderStore } from "@/stores/providerStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

const STATUS_META: Record<
  BotConnectionStatus,
  { label: string; variant: "default" | "secondary" | "outline" | "destructive" }
> = {
  unbound: { label: "未绑定", variant: "outline" },
  disconnected: { label: "已断开", variant: "secondary" },
  connecting: { label: "连接中…", variant: "secondary" },
  connected: { label: "已连接", variant: "default" },
  reconnecting: { label: "重连中…", variant: "secondary" },
  auth_expired: { label: "凭证已过期", variant: "destructive" },
  error: { label: "连接异常", variant: "destructive" },
};

const DEFAULT_WECHAT_SETTINGS: WeChatChannelSettings = {
  baseUrl: "https://ilinkai.weixin.qq.com",
  getUpdatesBuf: "",
  providerId: null,
  model: null,
  sendAck: true,
  forwardApprovals: true,
  includePreviewLinks: true,
  syncDesktopTurns: true,
  autoConnect: true,
};

function formatTime(ts: number | null | undefined): string {
  if (!ts) return "暂无";
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return String(ts);
  }
}

export function BotSettingsTab() {
  const channels = useBotStore((s) => s.channels);
  const logsByChannel = useBotStore((s) => s.logsByChannel);
  const qrLogin = useBotStore((s) => s.qrLogin);
  const qrStatus = useBotStore((s) => s.qrStatus);
  const error = useBotStore((s) => s.error);
  const loadChannels = useBotStore((s) => s.loadChannels);
  const loadLogs = useBotStore((s) => s.loadLogs);
  const startWechatQr = useBotStore((s) => s.startWechatQr);
  const cancelWechatQr = useBotStore((s) => s.cancelWechatQr);
  const updateChannel = useBotStore((s) => s.updateChannel);
  const connectChannel = useBotStore((s) => s.connectChannel);
  const disconnectChannel = useBotStore((s) => s.disconnectChannel);
  const unbindChannel = useBotStore((s) => s.unbindChannel);

  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const providers = useProviderStore((s) => s.providers);
  const defaultProviderId = useProviderStore((s) => s.defaultProviderId);
  const modelsByProvider = useProviderStore((s) => s.modelsByProvider);
  const fetchModelsForProvider = useProviderStore((s) => s.fetchModelsForProvider);

  const wechat: BotChannelView | undefined = useMemo(
    () => channels.find((c) => c.channelType === "wechat_ilink") ?? channels[0],
    [channels],
  );

  const [defaultWorkspaceId, setDefaultWorkspaceId] = useState<string>("");
  const [allowedPeersText, setAllowedPeersText] = useState<string>("");
  const [settingsDraft, setSettingsDraft] = useState<WeChatChannelSettings>(
    DEFAULT_WECHAT_SETTINGS,
  );
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  useEffect(() => {
    void loadChannels();
  }, [loadChannels]);

  useEffect(() => {
    if (!wechat) return;
    setDefaultWorkspaceId(wechat.defaultWorkspaceId ?? "");
    setAllowedPeersText(wechat.allowedPeers.join("\n"));
    setSettingsDraft({
      ...DEFAULT_WECHAT_SETTINGS,
      ...wechat.settings,
    });
    void loadLogs(wechat.id);
  }, [wechat, loadLogs]);

  const effectiveProviderId =
    settingsDraft.providerId || defaultProviderId || null;
  const effectiveProvider = useMemo(
    () => providers.find((p) => p.id === effectiveProviderId) ?? null,
    [providers, effectiveProviderId],
  );
  const providerModels = useMemo(() => {
    const key = effectiveProviderId ?? "default";
    const fetched = modelsByProvider[key] ?? [];
    const merged = [...fetched];
    if (effectiveProvider?.models) {
      for (const m of effectiveProvider.models) {
        if (!merged.some((item) => item.id === m.id)) merged.push(m);
      }
    }
    if (
      effectiveProvider?.defaultModel &&
      !merged.some((item) => item.id === effectiveProvider.defaultModel)
    ) {
      merged.unshift({ id: effectiveProvider.defaultModel });
    }
    return merged;
  }, [effectiveProviderId, modelsByProvider, effectiveProvider]);

  useEffect(() => {
    if (!wechat) return;
    void fetchModelsForProvider(effectiveProviderId);
  }, [wechat, effectiveProviderId, fetchModelsForProvider]);

  const logs = wechat ? (logsByChannel[wechat.id] ?? []) : [];
  const statusInfo = STATUS_META[wechat?.status ?? "unbound"];
  const isBound = Boolean(wechat?.hasCredential);
  const isConnected =
    wechat?.status === "connected" ||
    wechat?.status === "connecting" ||
    wechat?.status === "reconnecting";

  const handleStartQr = async () => {
    setBusyAction("qr");
    setSaveMessage(null);
    try {
      await startWechatQr(wechat?.id, settingsDraft.baseUrl);
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleConnection = async () => {
    if (!wechat) return;
    setBusyAction("conn");
    try {
      if (isConnected) {
        await disconnectChannel(wechat.id);
      } else {
        await connectChannel(wechat.id);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleUnbind = async () => {
    if (!wechat) return;
    setBusyAction("unbind");
    try {
      await unbindChannel(wechat.id);
      setSaveMessage("已解绑微信 Bot 并清除系统钥匙串凭证");
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveConfig = async () => {
    if (!wechat) return;
    setSaving(true);
    setSaveMessage(null);
    try {
      const allowedPeers = allowedPeersText
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const updated = await updateChannel({
        channelId: wechat.id,
        defaultWorkspaceId: defaultWorkspaceId || null,
        allowedPeers,
        settings: settingsDraft,
      });
      if (updated) {
        setSaveMessage("微信 Bot 配置已保存并生效");
      }
    } finally {
      setSaving(false);
    }
  };

  const qrSvgDataUrl = qrLogin?.qrSvg
    ? `data:image/svg+xml;utf8,${encodeURIComponent(qrLogin.qrSvg)}`
    : null;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-1.5 text-[13px]">
              <Bot className="h-4 w-4 text-ink" />
              微信远程 Bot（官方 iLink 扫码直连）
            </CardTitle>
            <div className="flex items-center gap-2">
              <Badge variant={statusInfo.variant}>{statusInfo.label}</Badge>
              {isBound && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busyAction !== null}
                  onClick={() => void handleToggleConnection()}
                >
                  {isConnected ? (
                    <>
                      <Unplug className="h-3.5 w-3.5" />
                      断开连接
                    </>
                  ) : (
                    <>
                      <Plug className="h-3.5 w-3.5" />
                      立即连接
                    </>
                  )}
                </Button>
              )}
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          <p className="text-graphite">
            无需公网域名或内网穿透。扫码绑定后，可在手机微信中直接向本机 Orbit
            发送编码任务、切换项目，并同步接收审批请求与执行结果。
          </p>

          {isBound && wechat && (
            <div className="grid gap-1.5 rounded-[6px] bg-soft-cloud px-3.5 py-2.5 text-[11.5px] text-graphite">
              <div>
                Bot 账号：
                <span className="font-mono text-ink">
                  {wechat.accountId || "已授权"}
                </span>
              </div>
              <div>
                绑定发送者（默认白名单）：
                <span className="font-mono text-ink">
                  {wechat.ownerPeerId || "待首条消息确认"}
                </span>
              </div>
              <div>最近活跃：{formatTime(wechat.lastActiveAt)}</div>
            </div>
          )}

          {wechat?.lastError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-[6px] border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive"
            >
              <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{wechat.lastError}</span>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-[6px] border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive"
            >
              <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {qrLogin && qrSvgDataUrl ? (
            <div className="flex flex-col items-center gap-3 rounded-[8px] border border-hairline bg-card p-4">
              <img
                src={qrSvgDataUrl}
                alt="微信 Bot 扫码登录二维码"
                className="h-48 w-48 rounded-[6px] border border-hairline bg-white p-2"
              />
              <div className="flex items-center gap-1.5 text-center text-ink">
                {qrStatus?.phase === "wait" || qrStatus?.phase === "scanned" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : qrStatus?.phase === "confirmed" ? (
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                ) : null}
                <span>
                  {qrStatus?.message ?? "请使用手机微信扫描二维码并确认绑定"}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void handleStartQr()}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  刷新二维码
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void cancelWechatQr()}
                >
                  取消扫码
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                disabled={busyAction !== null}
                onClick={() => void handleStartQr()}
              >
                <QrCode className="h-3.5 w-3.5" />
                {isBound ? "重新扫码绑定" : "微信扫码绑定"}
              </Button>
              {isBound && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busyAction !== null}
                  onClick={() => void handleUnbind()}
                >
                  <Link2Off className="h-3.5 w-3.5" />
                  解绑并清除凭证
                </Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2.5">
          <CardTitle className="flex items-center gap-1.5 text-[13px]">
            <ShieldCheck className="h-4 w-4 text-ink" />
            路由、白名单与协作选项
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          <div className="space-y-1.5">
            <label
              htmlFor="bot-default-workspace"
              className="block font-medium text-ink"
            >
              默认落地项目工作区
            </label>
            <select
              id="bot-default-workspace"
              value={defaultWorkspaceId}
              onChange={(e) => setDefaultWorkspaceId(e.target.value)}
              className="h-8 w-full rounded-[6px] border border-hairline bg-card px-2.5 text-xs text-ink outline-none focus:border-ink"
            >
              <option value="">自动使用最近打开的项目</option>
              {workspaces.map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.name} ({ws.rootPath})
                </option>
              ))}
            </select>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label
                htmlFor="bot-provider-select"
                className="block font-medium text-ink"
              >
                模型供应商
              </label>
              <select
                id="bot-provider-select"
                value={settingsDraft.providerId ?? ""}
                onChange={(e) =>
                  setSettingsDraft((prev) => ({
                    ...prev,
                    providerId: e.target.value || null,
                    model: null,
                  }))
                }
                className="h-8 w-full rounded-[6px] border border-hairline bg-card px-2.5 text-xs text-ink outline-none focus:border-ink"
              >
                <option value="">
                  跟随 Orbit 默认供应商
                  {defaultProviderId
                    ? `（${providers.find((p) => p.id === defaultProviderId)?.name ?? defaultProviderId}）`
                    : ""}
                </option>
                <option value="default">Codex CLI 默认环境</option>
                {providers
                  .filter((p) => p.enabled)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                      {p.defaultModel ? ` · ${p.defaultModel}` : ""}
                    </option>
                  ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="bot-model-select"
                className="block font-medium text-ink"
              >
                模型（留空自动使用供应商默认模型）
              </label>
              <Input
                id="bot-model-select"
                list="bot-model-options"
                value={settingsDraft.model ?? ""}
                onChange={(e) =>
                  setSettingsDraft((prev) => ({
                    ...prev,
                    model: e.target.value.trim() || null,
                  }))
                }
                placeholder={
                  effectiveProvider?.defaultModel
                    ? `自动：${effectiveProvider.defaultModel}`
                    : "自动选择当前供应商默认模型"
                }
                className="h-8 font-mono text-[11px]"
              />
              <datalist id="bot-model-options">
                {providerModels.map((m) => (
                  <option key={m.id} value={m.id} />
                ))}
              </datalist>
            </div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="bot-allowed-peers"
              className="block font-medium text-ink"
            >
              允许发消息的微信用户白名单（每行一个 ID，默认仅本人扫码账号）
            </label>
            <textarea
              id="bot-allowed-peers"
              rows={2}
              value={allowedPeersText}
              onChange={(e) => setAllowedPeersText(e.target.value)}
              placeholder="扫码后自动填入 ilink_user_id"
              className="w-full rounded-[6px] border border-hairline bg-card px-2.5 py-1.5 font-mono text-[11px] text-ink outline-none focus:border-ink"
            />
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            <label className="flex cursor-pointer items-center gap-2 rounded-[6px] bg-soft-cloud px-3 py-2 text-ink">
              <input
                type="checkbox"
                checked={settingsDraft.sendAck}
                onChange={(e) =>
                  setSettingsDraft((prev) => ({
                    ...prev,
                    sendAck: e.target.checked,
                  }))
                }
              />
              <span>收到任务时发送即时受理回执</span>
            </label>
            <label className="flex cursor-pointer items-center gap-2 rounded-[6px] bg-soft-cloud px-3 py-2 text-ink">
              <input
                type="checkbox"
                checked={settingsDraft.forwardApprovals}
                onChange={(e) =>
                  setSettingsDraft((prev) => ({
                    ...prev,
                    forwardApprovals: e.target.checked,
                  }))
                }
              />
              <span>同步推送权限审批到微信</span>
            </label>
            <label className="flex cursor-pointer items-center gap-2 rounded-[6px] bg-soft-cloud px-3 py-2 text-ink">
              <input
                type="checkbox"
                checked={settingsDraft.includePreviewLinks}
                onChange={(e) =>
                  setSettingsDraft((prev) => ({
                    ...prev,
                    includePreviewLinks: e.target.checked,
                  }))
                }
              />
              <span>附带内置静态预览局域网链接</span>
            </label>
            <label className="flex cursor-pointer items-center gap-2 rounded-[6px] bg-soft-cloud px-3 py-2 text-ink">
              <input
                type="checkbox"
                checked={settingsDraft.syncDesktopTurns ?? true}
                onChange={(e) =>
                  setSettingsDraft((prev) => ({
                    ...prev,
                    syncDesktopTurns: e.target.checked,
                  }))
                }
              />
              <span>桌面端发送的消息与回复同步到微信</span>
            </label>
            <label className="flex cursor-pointer items-center gap-2 rounded-[6px] bg-soft-cloud px-3 py-2 text-ink">
              <input
                type="checkbox"
                checked={settingsDraft.autoConnect}
                onChange={(e) =>
                  setSettingsDraft((prev) => ({
                    ...prev,
                    autoConnect: e.target.checked,
                  }))
                }
              />
              <span>启动 Orbit 时自动保持连接</span>
            </label>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="bot-base-url" className="block text-graphite">
              iLink 接口地址（一般保持默认）
            </label>
            <Input
              id="bot-base-url"
              value={settingsDraft.baseUrl}
              onChange={(e) =>
                setSettingsDraft((prev) => ({
                  ...prev,
                  baseUrl: e.target.value,
                }))
              }
              className="h-8 font-mono text-[11px]"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-[11px] text-graphite">
              审批策略沿用「引擎与路径」全局设置；微信常用指令：/ws、/new、/model、/stop、允许、拒绝
            </span>
            <Button
              size="sm"
              disabled={saving || !wechat}
              onClick={() => void handleSaveConfig()}
            >
              {saving ? "保存中…" : "保存配置"}
            </Button>
          </div>

          {saveMessage && (
            <p className="text-[11.5px] text-emerald-700 dark:text-emerald-300">
              {saveMessage}
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="text-[13px]">最近 Bot 收发记录</CardTitle>
            {wechat && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void loadLogs(wechat.id)}
              >
                <RefreshCw className="h-3 w-3" />
                刷新日志
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="text-xs">
          {logs.length === 0 ? (
            <p className="py-3 text-center text-steel">暂无收发记录</p>
          ) : (
            <div className="max-h-44 divide-y divide-hairline overflow-y-auto rounded-[6px] border border-hairline bg-card">
              {logs.map((entry) => (
                <div
                  key={entry.id}
                  className="flex items-start justify-between gap-3 px-3 py-2 text-[11px]"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      <Badge
                        variant={
                          entry.direction === "inbound" ? "secondary" : "outline"
                        }
                        className="text-[10px]"
                      >
                        {entry.direction === "inbound" ? "入站" : "出站"}
                      </Badge>
                      <Badge
                        variant={
                          entry.status === "failed"
                            ? "destructive"
                            : entry.status === "ignored"
                              ? "outline"
                              : "default"
                        }
                        className="text-[10px]"
                      >
                        {entry.status}
                      </Badge>
                      <span className="truncate font-mono text-steel">
                        {entry.peerId}
                      </span>
                    </div>
                    <p className="break-words text-ink">{entry.summary}</p>
                    {entry.errorMessage && (
                      <p className="text-destructive">{entry.errorMessage}</p>
                    )}
                  </div>
                  <span className="shrink-0 text-[10px] text-steel">
                    {formatTime(entry.createdAt)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
