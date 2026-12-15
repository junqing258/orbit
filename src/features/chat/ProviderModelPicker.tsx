import { useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { ProviderGlyph } from "@/components/ProviderIcon";
import { Badge } from "@/components/ui/badge";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { Provider, ProviderModel } from "@/lib/ipc/types";
import {
  PROVIDER_FORMAT_FILTERS,
  formatForProvider,
  providerMatchesFormat,
  type ProviderFormatFilter,
} from "@/lib/providerFormat";
import { cn } from "@/lib/utils";
import { getProviderModelsKey } from "@/stores/providerStore";

export interface EffortOption {
  readonly value: string;
  readonly short: string;
  readonly label: string;
}

interface ProviderModelPickerProps {
  providers: Provider[];
  defaultProviderId: string | null;
  modelsByProvider: Record<string, ProviderModel[]>;
  defaultModelPresets: ProviderModel[];
  isLoadingModels: boolean;
  model: string;
  effort: string;
  effortOptions: readonly EffortOption[];
  effortShort: string;
  onSelectProvider: (
    providerId: string | null,
    preferredModelId?: string,
  ) => Promise<void> | void;
  onSelectModel: (modelId: string) => void;
  onSelectEffort: (effort: string) => void;
  onRefreshModels: (providerId: string | null) => Promise<unknown> | void;
}

function resolveModelsForProvider(
  providerId: string | null,
  providers: Provider[],
  modelsByProvider: Record<string, ProviderModel[]>,
  defaultModelPresets: ProviderModel[],
): ProviderModel[] {
  const key = getProviderModelsKey(providerId);
  const cached = modelsByProvider[key];
  if (cached && cached.length > 0) return cached;
  if (providerId) {
    const provider = providers.find((p) => p.id === providerId);
    if (provider) {
      const list: ProviderModel[] = [...(provider.models ?? [])];
      if (
        provider.defaultModel &&
        !list.some((m) => m.id === provider.defaultModel)
      ) {
        list.unshift({
          id: provider.defaultModel,
          displayName: null,
          reasoningLevels: [],
        });
      }
      if (list.length > 0) return list;
    }
  }
  return defaultModelPresets;
}

export function ProviderModelPicker({
  providers,
  defaultProviderId,
  modelsByProvider,
  defaultModelPresets,
  isLoadingModels,
  model,
  effort,
  effortOptions,
  effortShort,
  onSelectProvider,
  onSelectModel,
  onSelectEffort,
  onRefreshModels,
}: ProviderModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [formatFilter, setFormatFilter] = useState<ProviderFormatFilter>(() =>
    formatForProvider(providers.find((provider) => provider.id === defaultProviderId)),
  );
  const trackRef = useRef<HTMLDivElement | null>(null);

  const filteredProviders = useMemo(
    () => providers.filter((provider) => providerMatchesFormat(provider, formatFilter)),
    [providers, formatFilter],
  );

  const activeProvider = providers.find((p) => p.id === defaultProviderId);
  const isProviderUnavailable = Boolean(defaultProviderId && !activeProvider);
  const providerLabel =
    activeProvider?.name ??
    (defaultProviderId ? "供应商不可用" : "未选择供应商");

  const activeMatchesFilter = Boolean(
    activeProvider && providerMatchesFormat(activeProvider, formatFilter),
  );
  const panelProvider = activeMatchesFilter
    ? activeProvider
    : filteredProviders.find((provider) =>
        providerMatchesFormat(provider, formatFilter),
      );
  const panelProviderId = panelProvider?.id ?? null;
  const panelProviderLabel =
    panelProvider?.name ??
    (activeProvider && activeMatchesFilter
      ? activeProvider.name
      : activeProvider
        ? activeProvider.name
        : providerLabel);

  const activeProviderModels = useMemo(
    () =>
      resolveModelsForProvider(
        defaultProviderId,
        providers,
        modelsByProvider,
        defaultModelPresets,
      ),
    [defaultProviderId, providers, modelsByProvider, defaultModelPresets],
  );

  const panelProviderModels = useMemo(
    () =>
      resolveModelsForProvider(
        panelProviderId,
        providers,
        modelsByProvider,
        defaultModelPresets,
      ),
    [panelProviderId, providers, modelsByProvider, defaultModelPresets],
  );

  const selectedModelMeta = useMemo(
    () => activeProviderModels.find((m) => m.id === model),
    [activeProviderModels, model],
  );

  const triggerModelLabel = isProviderUnavailable
    ? "供应商不可用"
    : selectedModelMeta?.displayName || model.trim() || "未指定模型";

  const normalizedQuery = search.trim().toLowerCase();

  const searchResults = useMemo(() => {
    if (!normalizedQuery) return [];
    const items: Array<{
      providerId: string | null;
      providerName: string;
      provider?: Provider;
      model: ProviderModel;
    }> = [];

    const addBucket = (providerId: string | null, provider?: Provider) => {
      if (!providerId || !provider) return;
      const providerName = provider.name;
      const list = resolveModelsForProvider(
        providerId,
        providers,
        modelsByProvider,
        defaultModelPresets,
      );
      const providerMatched = providerName
        .toLowerCase()
        .includes(normalizedQuery);
      for (const m of list) {
        const match =
          providerMatched ||
          m.id.toLowerCase().includes(normalizedQuery) ||
          (m.displayName?.toLowerCase().includes(normalizedQuery) ?? false);
        if (match) {
          items.push({ providerId, providerName, provider, model: m });
        }
      }
    };

    for (const p of filteredProviders) {
      addBucket(p.id, p);
    }
    return items;
  }, [
    normalizedQuery,
    filteredProviders,
    providers,
    modelsByProvider,
    defaultModelPresets,
  ]);

  const activeEffortIndex = Math.max(
    0,
    effortOptions.findIndex((opt) => opt.value === effort),
  );
  const stepCount = Math.max(1, effortOptions.length);
  const fillPercent =
    stepCount <= 1 ? 100 : (activeEffortIndex / (stepCount - 1)) * 100;

  const pickEffortFromClientX = (clientX: number) => {
    const track = trackRef.current;
    if (!track || effortOptions.length <= 1) return;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const idx = Math.round(ratio * (effortOptions.length - 1));
    const opt = effortOptions[idx];
    if (opt) onSelectEffort(opt.value);
  };

  const hasExactCustomMatch =
    Boolean(normalizedQuery) &&
    activeProviderModels.some((m) => m.id.toLowerCase() === normalizedQuery);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setFormatFilter(
            formatForProvider(
              providers.find((provider) => provider.id === defaultProviderId),
            ),
          );
        } else {
          setSearch("");
        }
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          title={`切换供应商、模型与推理强度（${providerLabel}）`}
          className="inline-flex h-8 max-w-[260px] cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[13px] transition-colors hover:bg-soft-cloud focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
        >
          <ProviderGlyph
            provider={activeProvider}
            unavailable={isProviderUnavailable}
            size="sm"
          />
          <span
            className={cn(
              "max-w-[155px] truncate font-medium tracking-[-0.01em]",
              isProviderUnavailable ? "text-destructive" : "text-ink",
            )}
          >
            {triggerModelLabel}
          </span>
          {!isProviderUnavailable && (
            <span className="shrink-0 text-steel">{effortShort}</span>
          )}
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-steel" />
        </button>
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="end"
        className="w-[344px] max-w-[calc(100vw-24px)] overflow-hidden p-0"
      >
        {/* Top Search & Refresh Bar */}
        <div className="flex items-center gap-2 border-b border-hairline px-2.5 py-2">
          <Search className="h-3.5 w-3.5 shrink-0 text-steel" />
          <input
            type="text"
            aria-label="搜索供应商和模型"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索所有供应商和模型..."
            className="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-mute focus:outline-none"
          />
          {search && (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => setSearch("")}
              className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-steel transition-colors hover:bg-soft-cloud hover:text-ink"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            aria-label="刷新模型列表"
            title="刷新当前供应商模型列表"
            onClick={() => void onRefreshModels(defaultProviderId)}
            className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-steel transition-colors hover:bg-soft-cloud hover:text-ink"
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", isLoadingModels && "animate-spin")}
            />
          </button>
        </div>

        {/* Format filter: Codex / Claude Code */}
        <div
          role="group"
          aria-label="按格式筛选供应商"
          className="flex items-center gap-1 border-b border-hairline px-2.5 py-1.5"
        >
          {PROVIDER_FORMAT_FILTERS.map((option) => {
            const selected = formatFilter === option.value;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={selected}
                onClick={() => {
                  setFormatFilter(option.value);
                }}
                className={cn(
                  "h-6 cursor-pointer rounded-full px-2.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring",
                  selected
                    ? "bg-ink text-canvas"
                    : "text-steel hover:bg-soft-cloud hover:text-ink",
                )}
              >
                {option.label}
              </button>
            );
          })}
        </div>

        {/* Two-column Provider Rail + Model List (matching reference screenshot 2) */}
        <div className="flex h-[224px] min-h-0">
          {/* Left Provider Rail */}
          <div
            role="tablist"
            aria-label="选择模型供应商"
            aria-orientation="vertical"
            className="flex w-[46px] shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-hairline px-1 py-1.5"
          >
            {filteredProviders.map((p) => {
              const selected = p.id === defaultProviderId;
              const formatLabel =
                p.agentType === "claude_code" ? "Claude Code" : "Codex";
              return (
                <button
                  key={p.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-label={p.name}
                  title={`${p.name} · ${formatLabel} (${p.source === "ccswitch" ? "CC Switch" : "自定义"})`}
                  onClick={() => {
                    setSearch("");
                    void onSelectProvider(p.id);
                  }}
                  className={cn(
                    "relative flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-soft-cloud focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring",
                    selected && "bg-soft-cloud ring-1 ring-hairline",
                  )}
                >
                  <ProviderGlyph provider={p} size="md" />
                </button>
              );
            })}
          </div>

          {/* Right Model List */}
          <div className="min-w-0 flex-1 overflow-y-auto">
            {normalizedQuery ? (
              <div className="py-1">
                {searchResults.map((entry) => {
                  const isCurrent =
                    entry.providerId === defaultProviderId &&
                    entry.model.id === model;
                  const hasDistinctDisplay =
                    entry.model.displayName &&
                    entry.model.displayName !== entry.model.id;
                  return (
                    <button
                      key={`${entry.providerId ?? "__default__"}:${entry.model.id}`}
                      type="button"
                      onClick={() => {
                        if (entry.providerId !== defaultProviderId) {
                          void onSelectProvider(entry.providerId, entry.model.id);
                        } else {
                          onSelectModel(entry.model.id);
                        }
                      }}
                      className={cn(
                        "flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left transition-colors hover:bg-soft-cloud/75",
                        isCurrent
                          ? "bg-soft-cloud font-medium text-ink"
                          : "text-charcoal",
                      )}
                    >
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[12.5px]">
                          {entry.model.id}
                        </div>
                        <div className="truncate text-[10.5px] text-steel">
                          {hasDistinctDisplay
                            ? `${entry.model.displayName} · ${entry.providerName}`
                            : entry.providerName}
                        </div>
                      </div>
                      {isCurrent && (
                        <Check className="h-3.5 w-3.5 shrink-0 text-ink" />
                      )}
                    </button>
                  );
                })}

                {!hasExactCustomMatch && (
                  <button
                    type="button"
                    onClick={() => {
                      onSelectModel(search.trim());
                      setSearch("");
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 border-t border-hairline px-2.5 py-1.5 text-left text-xs text-ink transition-colors hover:bg-soft-cloud"
                  >
                    <Sparkles className="h-3.5 w-3.5 shrink-0 text-steel" />
                    <span className="truncate">
                      使用自定义模型：
                      <span className="font-mono font-medium">
                        {search.trim()}
                      </span>
                    </span>
                  </button>
                )}

                {searchResults.length === 0 && hasExactCustomMatch && (
                  <div className="px-3 py-6 text-center text-xs text-steel">
                    未找到匹配的模型
                  </div>
                )}
              </div>
            ) : filteredProviders.length === 0 ? (
              <div className="px-3 py-8 text-center text-xs text-steel">
                该格式暂无供应商
              </div>
            ) : (
              <div>
                <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-hairline/70 bg-popover/95 px-3 py-1.5 backdrop-blur-xs">
                  <span className="truncate text-[11px] font-medium text-steel">
                    {panelProvider?.name ?? panelProviderLabel}
                  </span>
                  {panelProvider && (
                    <Badge
                      variant="code"
                      className="shrink-0 px-1.5 py-0 text-[9.5px]"
                    >
                      {panelProvider.source === "ccswitch" ? "CC" : "自定义"}
                    </Badge>
                  )}
                </div>

                <div className="py-1">
                  {panelProviderModels.map((item) => {
                    const panelActive = panelProviderId === defaultProviderId;
                    const selected = panelActive && model === item.id;
                    const hasDistinctDisplay =
                      item.displayName && item.displayName !== item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          if (panelProviderId && panelProviderId !== defaultProviderId) {
                            void onSelectProvider(panelProviderId, item.id);
                          } else {
                            onSelectModel(item.id);
                          }
                        }}
                        className={cn(
                          "flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left transition-colors hover:bg-soft-cloud/75",
                          selected
                            ? "bg-soft-cloud font-medium text-ink"
                            : "text-charcoal",
                        )}
                      >
                        <div className="min-w-0">
                          <div className="truncate font-mono text-[12.5px]">
                            {item.id}
                          </div>
                          {hasDistinctDisplay && (
                            <div className="truncate text-[10.5px] text-steel">
                              {item.displayName}
                            </div>
                          )}
                        </div>
                        {selected && (
                          <Check className="h-3.5 w-3.5 shrink-0 text-ink" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Bottom Reasoning Effort Slider (matching reference screenshot 2) */}
        <div className="flex items-center gap-3 border-t border-hairline px-2.5 py-2">
          <span className="w-10 shrink-0 text-[12px] font-medium text-ink">
            {effortShort}
          </span>
          <div
            ref={trackRef}
            role="radiogroup"
            aria-label="推理强度"
            onPointerDown={(e) => {
              pickEffortFromClientX(e.clientX);
              const handleMove = (ev: PointerEvent) =>
                pickEffortFromClientX(ev.clientX);
              const handleUp = () => {
                window.removeEventListener("pointermove", handleMove);
                window.removeEventListener("pointerup", handleUp);
              };
              window.addEventListener("pointermove", handleMove);
              window.addEventListener("pointerup", handleUp);
            }}
            className="relative flex h-6 flex-1 cursor-pointer items-center rounded-full bg-soft-cloud select-none"
          >
            {/* Active filled bar */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute top-0.5 bottom-0.5 left-0.5 rounded-full bg-[#0b66c3] transition-all duration-150 dark:bg-[#3b82f6]"
              style={{
                width:
                  stepCount <= 1
                    ? "calc(100% - 4px)"
                    : `calc(${fillPercent}% + ${((100 - fillPercent) / 100) * 18}px)`,
                maxWidth: "calc(100% - 4px)",
              }}
            />

            {/* Step dots & accessible radio buttons */}
            <div className="relative z-10 flex w-full items-center justify-between px-1">
              {effortOptions.map((opt, idx) => {
                const selected = idx === activeEffortIndex;
                const filled = idx < activeEffortIndex;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={`推理强度：${opt.label}`}
                    title={opt.label}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectEffort(opt.value);
                    }}
                    className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                  >
                    {selected ? (
                      <span className="h-5 w-5 rounded-full border border-[#0b66c3]/45 bg-white shadow-sm dark:border-[#3b82f6]/60 dark:bg-white" />
                    ) : (
                      <span
                        className={cn(
                          "h-1.5 w-1.5 rounded-full transition-colors",
                          filled
                            ? "bg-white/75"
                            : "bg-[#0b66c3]/40 dark:bg-[#93c5fd]/45",
                        )}
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
