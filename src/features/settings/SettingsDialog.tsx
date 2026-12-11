import { useEffect, useState } from "react";
import {
  Bot,
  CheckCircle2,
  ExternalLink,
  FolderOpen,
  Globe,
  KeyRound,
  Layers,
  Monitor,
  Moon,
  Palette,
  RefreshCw,
  Sun,
  Terminal,
  Trash2,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { ProviderGlyph } from "@/components/ProviderIcon";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ipc, hasDaemonRuntime } from "@/lib/ipc/client";
import type {
  AppSettings,
  CodexBinaryInfo,
  ProviderTestResult,
  StaticServerSettings,
} from "@/lib/ipc/types";
import { useProviderStore } from "@/stores/providerStore";
import { DEFAULT_STATIC_SERVER_SETTINGS, useSettingsStore } from "@/stores/settingsStore";
import { useStaticServerStore } from "@/stores/staticServerStore";
import { type SettingsTabKey, type ThemeMode, useUiStore } from "@/stores/uiStore";
import { BotSettingsTab } from "./BotSettingsTab";

const THEME_OPTIONS: Array<{
  value: ThemeMode;
  label: string;
  desc: string;
  icon: typeof Sun;
}> = [
  {
    value: "light",
    label: "浅色画布",
    desc: "纯白纸面与高对比纯黑文字，适合日间长时阅读",
    icon: Sun,
  },
  {
    value: "dark",
    label: "深色曜黑",
    desc: "低眩光深黑单色工作台，适合暗光环境编码",
    icon: Moon,
  },
  {
    value: "system",
    label: "跟随系统",
    desc: "自动与 macOS / 操作系统外观保持同步",
    icon: Monitor,
  },
];

export function SettingsDialog() {
  const {
    settingsOpen,
    setSettingsOpen,
    settingsTab: activeTab,
    setSettingsTab: setActiveTab,
    theme,
    setTheme,
  } = useUiStore();
  const {
    providers,
    ccswitchStatus,
    refreshProviders,
    loadProviders,
    refreshing,
  } = useProviderStore();

  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [codexInfo, setCodexInfo] = useState<CodexBinaryInfo | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, ProviderTestResult>
  >({});

  const [openingCcSwitch, setOpeningCcSwitch] = useState(false);
  const [ccswitchError, setCcswitchError] = useState<string | null>(null);
  const [savingPreview, setSavingPreview] = useState(false);
  const [previewMessage, setPreviewMessage] = useState<string | null>(null);

  const staticStatus = useStaticServerStore((s) => s.status);
  const staticSites = useStaticServerStore((s) => s.sites);
  const refreshStaticPreview = useStaticServerStore((s) => s.refreshAll);
  const restartStaticServer = useStaticServerStore((s) => s.restartServer);
  const clearStaticSites = useStaticServerStore((s) => s.clearSites);
  const setStoreSettings = useSettingsStore((s) => s.setSettings);

  const staticCfg: StaticServerSettings = {
    ...DEFAULT_STATIC_SERVER_SETTINGS,
    ...(settings?.staticServer ?? {}),
  };

  useEffect(() => {
    if (!settingsOpen || !hasDaemonRuntime()) return;
    void (async () => {
      const s = await ipc.settingsGet();
      setSettings(s);
      const bin = await ipc.codexDetect(s.codexPath);
      setCodexInfo(bin);
      await Promise.all([loadProviders(), refreshStaticPreview()]);
    })();
  }, [settingsOpen, loadProviders, refreshStaticPreview]);

  const handleSaveSettings = async (next: AppSettings) => {
    setSettings(next);
    setStoreSettings(next);
    if (!hasDaemonRuntime()) return;
    const saved = await ipc.settingsUpdate(next);
    setSettings(saved);
    setStoreSettings(saved);
    const bin = await ipc.codexDetect(saved.codexPath);
    setCodexInfo(bin);
  };

  const updateStaticField = <K extends keyof StaticServerSettings>(
    key: K,
    value: StaticServerSettings[K],
  ) => {
    setSettings((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        staticServer: {
          ...DEFAULT_STATIC_SERVER_SETTINGS,
          ...(prev.staticServer ?? {}),
          [key]: value,
        },
      };
    });
  };

  const handleSavePreviewSettings = async () => {
    if (!settings) return;
    setSavingPreview(true);
    setPreviewMessage(null);
    try {
      const next: AppSettings = {
        ...settings,
        staticServer: staticCfg,
      };
      await handleSaveSettings(next);
      await refreshStaticPreview();
      setPreviewMessage("静态预览服务配置已保存并生效");
    } catch (err) {
      setPreviewMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPreview(false);
    }
  };

  const handlePickStaticRoot = async () => {
    const picked = await ipc.pickDirectory();
    if (picked) {
      updateStaticField("rootDir", picked);
    }
  };

  const handleOpenCcSwitch = async () => {
    setOpeningCcSwitch(true);
    setCcswitchError(null);
    try {
      await ipc.ccswitchOpen();
    } catch (error) {
      setCcswitchError(error instanceof Error ? error.message : String(error));
    } finally {
      setOpeningCcSwitch(false);
    }
  };

  const handleTestProvider = async (providerId: string) => {
    const res = await ipc.providerTest(providerId);
    setTestResults((prev) => ({ ...prev, [providerId]: res }));
  };

  return (
    <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Orbit 本地偏好与供应商设置</DialogTitle>
          <DialogDescription>
            供应商统一由 CC Switch 管理，Orbit 只读同步配置。
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={activeTab}
          onValueChange={(v) => setActiveTab(v as SettingsTabKey)}
        >
          {/* Segmented Pill Tabs — aligned with Nexo SettingsDialog */}
          <TabsList variant="pill" className="w-full">
            <TabsTrigger value="providers" className="flex-1 gap-1.5 py-2">
              <KeyRound className="h-3.5 w-3.5" />
              供应商管理 ({providers.length})
            </TabsTrigger>
            <TabsTrigger value="engine" className="flex-1 gap-1.5 py-2">
              <Terminal className="h-3.5 w-3.5" />
              引擎与路径
            </TabsTrigger>
            <TabsTrigger value="preview" className="flex-1 gap-1.5 py-2">
              <Globe className="h-3.5 w-3.5" />
              静态预览
            </TabsTrigger>
            <TabsTrigger value="bot" className="flex-1 gap-1.5 py-2">
              <Bot className="h-3.5 w-3.5" />
              微信 Bot
            </TabsTrigger>
            <TabsTrigger value="appearance" className="flex-1 gap-1.5 py-2">
              <Palette className="h-3.5 w-3.5" />
              界面外观
            </TabsTrigger>
          </TabsList>

          {/* Providers Tab */}
          <TabsContent value="providers" className="space-y-4">
            <Card>
              <CardHeader className="pb-2.5">
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="flex items-center gap-1.5 text-[13px]">
                    <Layers className="h-4 w-4 text-ink" />
                    供应商列表
                  </CardTitle>
                  <div className="flex items-center gap-2">
                    <Badge
                      variant={
                        ccswitchStatus?.installed ? "default" : "outline"
                      }
                    >
                      {ccswitchStatus?.installed
                        ? `已检测 · ${ccswitchStatus.providerCount} 个`
                        : "未检测到 CC Switch"}
                    </Badge>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => void refreshProviders()}
                    >
                      <RefreshCw
                        className={
                          refreshing ? "h-3 w-3 animate-spin" : "h-3 w-3"
                        }
                      />
                      刷新
                    </Button>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-3 text-xs">
                <div className="text-graphite">
                  CC Switch 状态：
                  {ccswitchStatus?.installed
                    ? `已就绪（${ccswitchStatus.sourceFormat ?? "未知格式"} · 严格只读，不修改原配置）`
                    : "未检测到配置，请先打开 CC Switch 完成设置"}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] bg-soft-cloud px-3.5 py-3">
                  <p className="text-graphite">添加或修改供应商，请前往 CC Switch。</p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={openingCcSwitch}
                    onClick={() => void handleOpenCcSwitch()}
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    {openingCcSwitch ? "正在打开…" : "打开 CC Switch"}
                  </Button>
                </div>
                {ccswitchError && (
                  <p role="alert" className="text-destructive">
                    {ccswitchError}
                  </p>
                )}

                {providers.length > 0 ? (
                  <div className="max-h-52 divide-y divide-hairline overflow-y-auto rounded-[6px] border border-hairline bg-card">
                    {providers.map((p) => {
                      const test = testResults[p.id];
                      return (
                        <div
                          key={p.id}
                          className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <ProviderGlyph provider={p} size="md" />
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-ink">
                                  {p.name}
                                </span>
                                <Badge variant="code" className="text-[10px]">
                                  {p.source === "ccswitch"
                                    ? "CC Switch"
                                    : "自定义"}
                                </Badge>
                              </div>
                              <div className="mt-0.5 truncate font-mono text-[11px] text-steel">
                                {p.baseUrl} · v{p.configVersion}
                              </div>
                              {test && (
                                <div
                                  className={
                                    test.ok
                                      ? "mt-1 text-[11px] text-emerald-700 dark:text-emerald-300"
                                      : "mt-1 text-[11px] text-destructive"
                                  }
                                >
                                  {test.message} ({test.latencyMs}ms)
                                </div>
                              )}
                            </div>
                          </div>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 shrink-0 px-2.5 text-[11px]"
                            onClick={() => void handleTestProvider(p.id)}
                          >
                            测试连接
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="rounded-[6px] border border-hairline bg-soft-cloud px-4 py-6 text-center text-xs text-steel">
                    暂无可用供应商，请在 CC Switch 中添加供应商后刷新
                  </div>
                )}
              </CardContent>
            </Card>

          </TabsContent>

          {/* Engine Tab */}
          <TabsContent value="engine" className="space-y-4">
            <Card>
              <CardHeader className="pb-2.5">
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="flex items-center gap-1.5 text-[13px]">
                    <Terminal className="h-4 w-4 text-ink" />
                    Codex CLI 路径检测
                  </CardTitle>
                  {codexInfo && (
                    <Badge
                      variant={codexInfo.found ? "default" : "destructive"}
                    >
                      {codexInfo.found ? "已就绪" : "未检测到"}
                    </Badge>
                  )}
                </div>
              </CardHeader>
              <CardContent className="space-y-3 text-xs">
                <p className="leading-relaxed text-graphite">
                  留空将自动探测系统 PATH 中的{" "}
                  <code className="rounded-[4px] bg-soft-cloud px-1.5 py-0.5 font-mono text-ink">
                    codex
                  </code>{" "}
                  可执行文件，也可以指定本地自定义二进制路径。
                </p>

                <div className="flex items-center gap-2">
                  <Input
                    value={settings?.codexPath ?? ""}
                    onChange={(e) =>
                      settings &&
                      setSettings({
                        ...settings,
                        codexPath: e.target.value || null,
                      })
                    }
                    placeholder="留空自动探测系统 PATH，或填写自定义 codex 路径"
                  />
                  <Button
                    size="sm"
                    className="shrink-0"
                    onClick={() =>
                      settings && void handleSaveSettings(settings)
                    }
                  >
                    保存并检测
                  </Button>
                </div>

                {codexInfo && (
                  <div className="flex items-center gap-2 rounded-[6px] bg-soft-cloud px-3.5 py-2.5 text-[11.5px] text-charcoal">
                    {codexInfo.found ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-700 dark:text-emerald-300" />
                    ) : (
                      <XCircle className="h-4 w-4 shrink-0 text-destructive" />
                    )}
                    <span className="break-all">
                      {codexInfo.message}
                      {codexInfo.version ? ` (${codexInfo.version})` : ""}
                      {codexInfo.path ? ` · ${codexInfo.path}` : ""}
                    </span>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {/* Static Preview Server Tab */}
          <TabsContent value="preview" className="space-y-4">
            <Card>
              <CardHeader className="pb-2.5">
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="flex items-center gap-1.5 text-[13px]">
                    <Globe className="h-4 w-4 text-ink" />
                    内置轻量 HTTP 静态预览服务
                  </CardTitle>
                  <Badge variant={staticStatus?.running ? "default" : "outline"}>
                    {staticStatus?.running
                      ? staticStatus.lanAvailable
                        ? `运行中 · ${staticStatus.advertisedHost}:${staticStatus.port}`
                        : `仅本机 · 127.0.0.1:${staticStatus.port}`
                      : "未运行"}
                  </Badge>
                </div>
              </CardHeader>
              <CardContent className="space-y-3.5 text-xs">
                <p className="leading-relaxed text-graphite">
                  Agent 生成静态 HTML 页面时，直接写入受控静态目录并返回局域网 IP 网址，无需额外启动临时服务器，也不会污染当前项目 Git 仓库。
                </p>

                <div className="space-y-2 rounded-[6px] border border-hairline bg-soft-cloud/60 p-3">
                  <label className="flex cursor-pointer items-center justify-between gap-3">
                    <span>
                      <span className="block font-medium text-ink">启用内置静态 HTTP 服务</span>
                      <span className="text-[11px] text-steel">随 Orbit 启动，用于托管 Agent 生成的静态 HTML 页面</span>
                    </span>
                    <input
                      type="checkbox"
                      checked={staticCfg.enabled}
                      onChange={(e) => updateStaticField("enabled", e.target.checked)}
                      className="h-4 w-4 accent-ink"
                    />
                  </label>

                  <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-hairline pt-2">
                    <span>
                      <span className="block font-medium text-ink">允许局域网设备访问 (0.0.0.0)</span>
                      <span className="text-[11px] text-steel">关闭后仅本机 127.0.0.1 可访问；macOS 首次开启可能弹出防火墙放行提示</span>
                    </span>
                    <input
                      type="checkbox"
                      checked={staticCfg.bindLan}
                      onChange={(e) => updateStaticField("bindLan", e.target.checked)}
                      className="h-4 w-4 accent-ink"
                    />
                  </label>

                  <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-hairline pt-2">
                    <span>
                      <span className="block font-medium text-ink">自动注入 Agent 上下文与写权限</span>
                      <span className="text-[11px] text-steel">自动向 Codex 传递当前局域网地址及可写静态目录</span>
                    </span>
                    <input
                      type="checkbox"
                      checked={staticCfg.autoInjectPrompt}
                      onChange={(e) => updateStaticField("autoInjectPrompt", e.target.checked)}
                      className="h-4 w-4 accent-ink"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label className="text-[11.5px] font-medium text-ink">监听端口</label>
                    <Input
                      type="number"
                      min={0}
                      max={65535}
                      value={staticCfg.port}
                      onChange={(e) => {
                        const parsed = Number.parseInt(e.target.value, 10);
                        updateStaticField(
                          "port",
                          Number.isNaN(parsed) ? 0 : Math.max(0, Math.min(65535, parsed)),
                        );
                      }}
                      placeholder="18420（填 0 自动分配）"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-[11.5px] font-medium text-ink">
                      局域网地址覆盖（可选）
                    </label>
                    <Input
                      value={staticCfg.hostOverride ?? ""}
                      onChange={(e) =>
                        updateStaticField("hostOverride", e.target.value.trim() || null)
                      }
                      placeholder={
                        staticStatus?.advertisedHost
                          ? `自动探测：${staticStatus.advertisedHost}`
                          : "留空自动探测本机局域网 IP"
                      }
                    />
                  </div>
                </div>

                {staticStatus && staticStatus.candidates.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-steel">可用网卡 IP：</span>
                    <button
                      type="button"
                      onClick={() => updateStaticField("hostOverride", null)}
                      className={
                        !staticCfg.hostOverride
                          ? "cursor-pointer rounded-full border border-ink bg-soft-cloud px-2.5 py-0.5 text-[11px] font-medium text-ink"
                          : "cursor-pointer rounded-full border border-hairline px-2.5 py-0.5 text-[11px] text-steel hover:border-ink/40 hover:text-ink"
                      }
                    >
                      自动探测
                    </button>
                    {staticStatus.candidates.map((cand) => {
                      const active = staticCfg.hostOverride === cand.ip;
                      return (
                        <button
                          key={`${cand.interface}-${cand.ip}`}
                          type="button"
                          onClick={() => updateStaticField("hostOverride", cand.ip)}
                          className={
                            active
                              ? "cursor-pointer rounded-full border border-ink bg-soft-cloud px-2.5 py-0.5 font-mono text-[11px] font-medium text-ink"
                              : "cursor-pointer rounded-full border border-hairline px-2.5 py-0.5 font-mono text-[11px] text-steel hover:border-ink/40 hover:text-ink"
                          }
                        >
                          {cand.ip} ({cand.interface})
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className="space-y-1.5">
                  <label className="text-[11.5px] font-medium text-ink">静态站点根目录</label>
                  <div className="flex items-center gap-2">
                    <Input
                      value={staticCfg.rootDir ?? ""}
                      onChange={(e) =>
                        updateStaticField("rootDir", e.target.value.trim() || null)
                      }
                      placeholder={staticStatus?.rootDir ?? "默认使用 Orbit 应用数据目录下的 sites/"}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      className="shrink-0"
                      onClick={() => void handlePickStaticRoot()}
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      选择
                    </Button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      disabled={savingPreview}
                      onClick={() => void handleSavePreviewSettings()}
                    >
                      {savingPreview ? "正在应用…" : "保存并应用"}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void restartStaticServer()}
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      重启并刷新 IP
                    </Button>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-steel hover:text-destructive"
                    disabled={staticSites.length === 0}
                    onClick={() => void clearStaticSites()}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    清空已生成站点 ({staticSites.length})
                  </Button>
                </div>

                {(previewMessage || staticStatus?.lastError) && (
                  <div
                    role="status"
                    className="rounded-[6px] bg-soft-cloud px-3 py-2 text-[11.5px] text-charcoal"
                  >
                    {staticStatus?.lastError ?? previewMessage}
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {/* Appearance Tab */}
          <TabsContent value="appearance" className="space-y-4">
            <Card>
              <CardHeader className="pb-2.5">
                <CardTitle className="text-[13px]">界面主题</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  {THEME_OPTIONS.map((opt) => {
                    const IconComp = opt.icon;
                    const active = theme === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setTheme(opt.value)}
                        className={
                          active
                            ? "flex cursor-pointer flex-col items-start gap-2 rounded-[6px] border border-ink bg-soft-cloud p-3.5 text-left transition-colors"
                            : "flex cursor-pointer flex-col items-start gap-2 rounded-[6px] border border-hairline bg-canvas p-3.5 text-left transition-colors hover:border-ink/40 hover:bg-soft-cloud/50"
                        }
                      >
                        <div className="flex w-full items-center justify-between">
                          <span className="flex h-7 w-7 items-center justify-center rounded-full bg-canvas text-ink shadow-lift">
                            <IconComp className="h-3.5 w-3.5" />
                          </span>
                          {active && (
                            <Badge variant="default" className="text-[10px]">
                              当前
                            </Badge>
                          )}
                        </div>
                        <div className="space-y-1">
                          <div className="text-[13px] font-medium text-ink">
                            {opt.label}
                          </div>
                          <div className="text-[11px] leading-snug text-steel">
                            {opt.desc}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </CardContent>
            </Card>
          </TabsContent>
          <TabsContent value="bot" className="space-y-4">
            <BotSettingsTab />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
