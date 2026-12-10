import { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { CheckCircle2, Plus, RefreshCw, X, XCircle } from "lucide-react";
import { ipc, isTauriRuntime } from "@/lib/ipc/client";
import type {
  AppSettings,
  CodexBinaryInfo,
  ProviderTestResult,
} from "@/lib/ipc/types";
import { useProviderStore } from "@/stores/providerStore";
import { useUiStore } from "@/stores/uiStore";

export function SettingsDialog() {
  const { settingsOpen, setSettingsOpen, theme, setTheme } = useUiStore();
  const { providers, ccswitchStatus, refreshProviders, loadProviders } =
    useProviderStore();

  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [codexInfo, setCodexInfo] = useState<CodexBinaryInfo | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, ProviderTestResult>
  >({});

  // Custom provider quick form
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [defaultModel, setDefaultModel] = useState("gpt-5.3-codex");

  useEffect(() => {
    if (!settingsOpen || !isTauriRuntime()) return;
    void (async () => {
      const s = await ipc.settingsGet();
      setSettings(s);
      const bin = await ipc.codexDetect(s.codexPath);
      setCodexInfo(bin);
      await loadProviders();
    })();
  }, [settingsOpen, loadProviders]);

  const handleSaveSettings = async (next: AppSettings) => {
    setSettings(next);
    if (!isTauriRuntime()) return;
    await ipc.settingsUpdate(next);
    const bin = await ipc.codexDetect(next.codexPath);
    setCodexInfo(bin);
  };

  const handleAddCustomProvider = async () => {
    if (!name.trim() || !baseUrl.trim()) return;
    await ipc.providerUpsertCustom({
      name: name.trim(),
      baseUrl: baseUrl.trim(),
      apiKey: apiKey.trim() || undefined,
      defaultModel: defaultModel.trim() || undefined,
    });
    setName("");
    setBaseUrl("");
    setApiKey("");
    await loadProviders();
  };

  const handleTestProvider = async (providerId: string) => {
    const res = await ipc.providerTest(providerId);
    setTestResults((prev) => ({ ...prev, [providerId]: res }));
  };

  return (
    <Dialog.Root open={settingsOpen} onOpenChange={setSettingsOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/50 backdrop-blur-xs" />
        <Dialog.Content className="fixed top-1/2 left-1/2 z-50 max-h-[85vh] w-full max-w-2xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-[var(--border)] bg-[var(--bg)] p-5 shadow-2xl">
          <div className="mb-4 flex items-center justify-between">
            <Dialog.Title className="text-base font-semibold">
              设置与供应商管理
            </Dialog.Title>
            <Dialog.Close className="rounded-md p-1 text-[var(--fg-muted)] hover:bg-[var(--bg-muted)]">
              <X className="h-4 w-4" />
            </Dialog.Close>
          </div>

          <div className="space-y-5 text-xs">
            {/* Codex Binary */}
            <section className="space-y-2 rounded-xl border border-[var(--border)] p-3.5">
              <div className="font-medium">Codex CLI 检测</div>
              <div className="flex items-center gap-2">
                <input
                  value={settings?.codexPath ?? ""}
                  onChange={(e) =>
                    settings &&
                    setSettings({ ...settings, codexPath: e.target.value || null })
                  }
                  placeholder="留空自动探测系统 PATH，或填写自定义 codex 路径"
                  className="flex-1 rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] px-2.5 py-1.5 outline-none"
                />
                <button
                  type="button"
                  onClick={() => settings && void handleSaveSettings(settings)}
                  className="rounded-md bg-[var(--accent)] px-3 py-1.5 text-[var(--accent-fg)]"
                >
                  保存并检测
                </button>
              </div>
              {codexInfo && (
                <div className="flex items-center gap-1.5 text-[11px] text-[var(--fg-muted)]">
                  {codexInfo.found ? (
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <XCircle className="h-3.5 w-3.5 text-rose-400" />
                  )}
                  <span>
                    {codexInfo.message}
                    {codexInfo.version ? ` (${codexInfo.version})` : ""}
                    {codexInfo.path ? ` · ${codexInfo.path}` : ""}
                  </span>
                </div>
              )}
            </section>

            {/* CC Switch & Providers */}
            <section className="space-y-2.5 rounded-xl border border-[var(--border)] p-3.5">
              <div className="flex items-center justify-between">
                <div>
                  <div className="font-medium">供应商列表（CC Switch 只读同步 + 自定义）</div>
                  <div className="text-[11px] text-[var(--fg-muted)]">
                    CC Switch 状态：
                    {ccswitchStatus?.installed
                      ? `已检测 (${ccswitchStatus.sourceFormat ?? "未知格式"} · ${ccswitchStatus.providerCount} 个 Codex 供应商)`
                      : "未安装或未发现 ~/.cc-switch"}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void refreshProviders()}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] px-2.5 py-1 hover:bg-[var(--bg-muted)]"
                >
                  <RefreshCw className="h-3 w-3" />
                  手动刷新
                </button>
              </div>

              <div className="space-y-1.5">
                {providers.map((p) => {
                  const test = testResults[p.id];
                  return (
                    <div
                      key={p.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 font-medium">
                          <span>{p.name}</span>
                          <span className="rounded bg-[var(--bg-muted)] px-1.5 py-0.5 text-[10px] text-[var(--fg-muted)]">
                            {p.source === "ccswitch" ? "CC Switch" : "自定义"}
                          </span>
                        </div>
                        <div className="truncate text-[11px] text-[var(--fg-muted)]">
                          {p.baseUrl} · v{p.configVersion}
                        </div>
                        {test && (
                          <div
                            className={
                              test.ok
                                ? "text-[11px] text-emerald-400"
                                : "text-[11px] text-rose-400"
                            }
                          >
                            {test.message} ({test.latencyMs}ms)
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleTestProvider(p.id)}
                        className="shrink-0 rounded-md border border-[var(--border)] px-2 py-1 text-[11px] hover:bg-[var(--bg-muted)]"
                      >
                        测试连接
                      </button>
                    </div>
                  );
                })}
              </div>

              {/* Add Custom Provider */}
              <div className="grid grid-cols-2 gap-2 border-t border-[var(--border)] pt-3">
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="供应商名称（如 OpenRouter）"
                  className="rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] px-2.5 py-1.5 outline-none"
                />
                <input
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="Base URL（https://.../v1）"
                  className="rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] px-2.5 py-1.5 outline-none"
                />
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="API Key（加密存于系统 Keychain）"
                  className="rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] px-2.5 py-1.5 outline-none"
                />
                <div className="flex gap-2">
                  <input
                    value={defaultModel}
                    onChange={(e) => setDefaultModel(e.target.value)}
                    placeholder="默认模型"
                    className="flex-1 rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] px-2.5 py-1.5 outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void handleAddCustomProvider()}
                    className="inline-flex items-center gap-1 rounded-md bg-[var(--accent)] px-3 py-1.5 text-[var(--accent-fg)]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    添加
                  </button>
                </div>
              </div>
            </section>

            {/* Appearance */}
            <section className="flex items-center justify-between rounded-xl border border-[var(--border)] p-3.5">
              <div>
                <div className="font-medium">界面主题</div>
                <div className="text-[11px] text-[var(--fg-muted)]">
                  切换浅色或深色主题
                </div>
              </div>
              <select
                value={theme}
                onChange={(e) =>
                  setTheme(e.target.value as "light" | "dark" | "system")
                }
                className="rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] px-2.5 py-1.5 outline-none"
              >
                <option value="dark">深色</option>
                <option value="light">浅色</option>
                <option value="system">跟随系统</option>
              </select>
            </section>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
