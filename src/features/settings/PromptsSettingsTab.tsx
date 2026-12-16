import { useEffect, useMemo, useState } from "react";
import {
  Check,
  Copy,
  Eye,
  FileText,
  Layers,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Select, Textarea } from "@/components/ui/input";
import type {
  AppSettings,
  BotPromptPolicies,
  PromptManagementSettings,
  PromptPreset,
  PromptRoleScenario,
  SystemPromptDefaults,
} from "@/lib/ipc/types";
import { cn } from "@/lib/utils";
import {
  PROMPT_ROLE_META,
  assemblePromptPreview,
  emptyBotPolicies,
  estimatePromptTokens,
  normalizeDraftBotPolicies,
  type PromptDraftProfile,
} from "./promptPreview";

type EditorSectionKey = "base" | "progress" | "bot";

interface PromptsSettingsTabProps {
  settings: AppSettings | null;
  promptDefaults: SystemPromptDefaults | null;
  onChangeSettings: (updater: (prev: AppSettings) => AppSettings) => void;
  onSaveSettings: (next: AppSettings) => Promise<void>;
}

function getPromptManagement(settings: AppSettings | null): PromptManagementSettings {
  const raw = settings?.kernel?.prompts;
  return {
    activePresetId: raw?.activePresetId ?? null,
    presets: Array.isArray(raw?.presets) ? raw.presets : [],
    botPolicies: normalizeDraftBotPolicies(raw?.botPolicies),
  };
}

function createPresetId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `preset-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `preset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function profileFromDefault(settings: AppSettings | null): PromptDraftProfile {
  const kernel = settings?.kernel ?? {};
  const mgmt = getPromptManagement(settings);
  return {
    systemPrompt: kernel.systemPrompt ?? null,
    customInstructions: kernel.customInstructions ?? null,
    progressUpdates: kernel.progressUpdates !== false,
    progressPrompt: kernel.progressPrompt ?? null,
    botPolicies: normalizeDraftBotPolicies(mgmt.botPolicies),
  };
}

function profileFromPreset(preset: PromptPreset): PromptDraftProfile {
  return {
    systemPrompt: preset.systemPrompt ?? null,
    customInstructions: preset.customInstructions ?? null,
    progressUpdates: preset.progressUpdates !== false,
    progressPrompt: preset.progressPrompt ?? null,
    botPolicies: normalizeDraftBotPolicies(preset.botPolicies),
  };
}

function hasBotPolicyOverride(policies: BotPromptPolicies | null | undefined): boolean {
  if (!policies) return false;
  return Boolean(
    policies.standard?.trim() ||
      policies.botCoordinator?.trim() ||
      policies.taskSession?.trim() ||
      policies.reportOnly?.trim(),
  );
}

function countProfileOverrides(profile: PromptDraftProfile): string[] {
  const tags: string[] = [];
  if (profile.systemPrompt?.trim()) tags.push("基础");
  if (profile.customInstructions?.trim()) tags.push("附加");
  if (!profile.progressUpdates || profile.progressPrompt?.trim()) tags.push("进度");
  if (hasBotPolicyOverride(profile.botPolicies)) tags.push("Bot策略");
  return tags;
}

export function PromptsSettingsTab({
  settings,
  promptDefaults,
  onChangeSettings,
  onSaveSettings,
}: PromptsSettingsTabProps) {
  const mgmt = useMemo(() => getPromptManagement(settings), [settings]);
  const [selectedId, setSelectedId] = useState<string | null>(
    () => mgmt.activePresetId,
  );
  const [editorSection, setEditorSection] = useState<EditorSectionKey>("base");
  const [botRole, setBotRole] = useState<PromptRoleScenario>("standard");
  const [previewScenario, setPreviewScenario] =
    useState<PromptRoleScenario>("standard");
  const [includeStaticPreview, setIncludeStaticPreview] = useState<boolean>(
    () => Boolean(promptDefaults?.staticPreviewInstructions),
  );
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<{ text: string; isError: boolean } | null>(
    null,
  );

  // Sync default static preview toggle when defaults arrive
  useEffect(() => {
    setIncludeStaticPreview(Boolean(promptDefaults?.staticPreviewInstructions));
  }, [promptDefaults?.staticPreviewInstructions]);

  // Keep selectedId valid if presets list changes externally
  const selectedPreset = useMemo(
    () =>
      selectedId ? mgmt.presets.find((item) => item.id === selectedId) ?? null : null,
    [mgmt.presets, selectedId],
  );
  const effectiveSelectedId = selectedPreset ? selectedPreset.id : null;
  const activeProfile: PromptDraftProfile = useMemo(
    () =>
      selectedPreset
        ? profileFromPreset(selectedPreset)
        : profileFromDefault(settings),
    [selectedPreset, settings],
  );

  const isSelectedActive = mgmt.activePresetId === effectiveSelectedId;
  const selectedTags = useMemo(
    () => countProfileOverrides(activeProfile),
    [activeProfile],
  );
  const hasAnyOverrideInSelected = selectedTags.length > 0;
  const botOverrideCount = useMemo(
    () =>
      PROMPT_ROLE_META.filter((role) =>
        Boolean(activeProfile.botPolicies[role.key]?.trim()),
      ).length,
    [activeProfile.botPolicies],
  );

  const assembledPreview = useMemo(
    () =>
      assemblePromptPreview({
        profile: activeProfile,
        defaults: promptDefaults,
        scenario: previewScenario,
        includeStaticPreview,
      }),
    [activeProfile, promptDefaults, previewScenario, includeStaticPreview],
  );
  const estimatedTokens = useMemo(
    () => estimatePromptTokens(assembledPreview),
    [assembledPreview],
  );

  const mutateSettings = (updater: (prev: AppSettings) => AppSettings) => {
    setDirty(true);
    setNotice(null);
    onChangeSettings(updater);
  };

  const updateSelectedProfile = (
    updater: (profile: PromptDraftProfile) => PromptDraftProfile,
  ) => {
    mutateSettings((prev) => {
      const currentMgmt = getPromptManagement(prev);
      if (!effectiveSelectedId) {
        const nextProfile = updater(profileFromDefault(prev));
        return {
          ...prev,
          kernel: {
            ...(prev.kernel ?? {}),
            systemPrompt: nextProfile.systemPrompt,
            customInstructions: nextProfile.customInstructions,
            progressUpdates: nextProfile.progressUpdates,
            progressPrompt: nextProfile.progressPrompt,
            prompts: {
              ...currentMgmt,
              botPolicies: nextProfile.botPolicies,
            },
          },
        };
      }
      const nextPresets = currentMgmt.presets.map((preset) => {
        if (preset.id !== effectiveSelectedId) return preset;
        const nextProfile = updater(profileFromPreset(preset));
        return {
          ...preset,
          systemPrompt: nextProfile.systemPrompt,
          customInstructions: nextProfile.customInstructions,
          progressUpdates: nextProfile.progressUpdates,
          progressPrompt: nextProfile.progressPrompt,
          botPolicies: nextProfile.botPolicies,
          updatedAt: Date.now(),
        };
      });
      return {
        ...prev,
        kernel: {
          ...(prev.kernel ?? {}),
          prompts: {
            ...currentMgmt,
            presets: nextPresets,
          },
        },
      };
    });
  };

  const updatePresetMeta = (patch: { name?: string; description?: string | null }) => {
    if (!effectiveSelectedId) return;
    mutateSettings((prev) => {
      const currentMgmt = getPromptManagement(prev);
      return {
        ...prev,
        kernel: {
          ...(prev.kernel ?? {}),
          prompts: {
            ...currentMgmt,
            presets: currentMgmt.presets.map((preset) =>
              preset.id === effectiveSelectedId
                ? { ...preset, ...patch, updatedAt: Date.now() }
                : preset,
            ),
          },
        },
      };
    });
  };

  const handleSetActive = (presetId: string | null) => {
    mutateSettings((prev) => {
      const currentMgmt = getPromptManagement(prev);
      return {
        ...prev,
        kernel: {
          ...(prev.kernel ?? {}),
          prompts: {
            ...currentMgmt,
            activePresetId: presetId,
          },
        },
      };
    });
  };

  const handleCreatePreset = (fromProfile?: {
    name: string;
    description?: string | null;
    profile: PromptDraftProfile;
  }) => {
    const newId = createPresetId();
    const nextIndex = mgmt.presets.length + 1;
    const newPreset: PromptPreset = {
      id: newId,
      name: fromProfile?.name ?? `自定义预设 ${nextIndex}`,
      description: fromProfile?.description ?? null,
      systemPrompt: fromProfile?.profile.systemPrompt ?? null,
      customInstructions: fromProfile?.profile.customInstructions ?? null,
      progressUpdates: fromProfile?.profile.progressUpdates ?? true,
      progressPrompt: fromProfile?.profile.progressPrompt ?? null,
      botPolicies: fromProfile
        ? { ...fromProfile.profile.botPolicies }
        : emptyBotPolicies(),
      updatedAt: Date.now(),
    };
    mutateSettings((prev) => {
      const currentMgmt = getPromptManagement(prev);
      return {
        ...prev,
        kernel: {
          ...(prev.kernel ?? {}),
          prompts: {
            ...currentMgmt,
            presets: [...currentMgmt.presets, newPreset],
          },
        },
      };
    });
    setSelectedId(newId);
    setEditorSection("base");
  };

  const handleDeletePreset = (presetId: string) => {
    mutateSettings((prev) => {
      const currentMgmt = getPromptManagement(prev);
      return {
        ...prev,
        kernel: {
          ...(prev.kernel ?? {}),
          prompts: {
            ...currentMgmt,
            activePresetId:
              currentMgmt.activePresetId === presetId
                ? null
                : currentMgmt.activePresetId,
            presets: currentMgmt.presets.filter((item) => item.id !== presetId),
          },
        },
      };
    });
    if (effectiveSelectedId === presetId) {
      setSelectedId(null);
    }
  };

  const handleResetSelectedProfile = () => {
    updateSelectedProfile(() => ({
      systemPrompt: null,
      customInstructions: null,
      progressUpdates: true,
      progressPrompt: null,
      botPolicies: emptyBotPolicies(),
    }));
  };

  const handleSave = async () => {
    if (!settings) return;
    const emptyNamePreset = mgmt.presets.find((item) => !item.name.trim());
    if (emptyNamePreset) {
      setSelectedId(emptyNamePreset.id);
      setNotice({ text: "预设名称不能为空，请先填写名称", isError: true });
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      await onSaveSettings(settings);
      setDirty(false);
      setNotice({
        text: "提示词配置已保存，将在下一轮对话立即生效",
        isError: false,
      });
    } catch (error) {
      setNotice({
        text: error instanceof Error ? error.message : String(error),
        isError: true,
      });
    } finally {
      setSaving(false);
    }
  };

  const handleCopyPreview = async () => {
    try {
      await navigator.clipboard.writeText(assembledPreview);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setNotice({ text: "复制预览失败，请手动选中复制", isError: true });
    }
  };

  const defaultProfile = useMemo(() => profileFromDefault(settings), [settings]);
  const defaultTags = useMemo(
    () => countProfileOverrides(defaultProfile),
    [defaultProfile],
  );
  const currentBotRoleMeta =
    PROMPT_ROLE_META.find((item) => item.key === botRole) ?? PROMPT_ROLE_META[0];
  const currentBotPolicyValue = activeProfile.botPolicies[botRole] ?? "";
  const hasCurrentBotPolicyOverride = Boolean(currentBotPolicyValue.trim());

  return (
    <div className="space-y-4">
      {/* Card 1: Presets Manager */}
      <Card>
        <CardHeader className="pb-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CardTitle className="flex items-center gap-1.5 text-[13px]">
                <Sparkles className="h-4 w-4 text-ink" />
                提示词预设
              </CardTitle>
              <Badge variant="outline">
                共 {mgmt.presets.length + 1} 套
              </Badge>
              {dirty && <Badge variant="secondary">未保存修改</Badge>}
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={!settings}
              onClick={() => handleCreatePreset()}
            >
              <Plus className="mr-1 h-3.5 w-3.5" />
              新建预设
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-2.5 text-xs">
          <p className="leading-relaxed text-graphite">
            可维护多套提示词方案并随时切换启用；点击卡片即可在下方编辑对应内置模块并实时查看拼装结果。
          </p>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {/* Built-in default profile card */}
            <div
              role="button"
              tabIndex={0}
              aria-label="选择默认配置（内置）"
              onClick={() => setSelectedId(null)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setSelectedId(null);
                }
              }}
              className={cn(
                "flex cursor-pointer flex-col justify-between gap-2 rounded-[6px] border p-3 text-left transition-colors",
                effectiveSelectedId === null
                  ? "border-ink bg-soft-cloud/80"
                  : "border-hairline bg-surface-card hover:border-steel/60",
              )}
            >
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-ink">默认配置（内置）</span>
                  {mgmt.activePresetId === null && (
                    <Badge variant="default">启用中</Badge>
                  )}
                  {effectiveSelectedId === null && (
                    <Badge variant="secondary">编辑中</Badge>
                  )}
                </div>
                <p className="text-[11px] leading-relaxed text-steel">
                  未启用自定义预设时生效的全局基础配置。
                </p>
                <div className="flex flex-wrap gap-1 pt-0.5">
                  {defaultTags.length > 0 ? (
                    defaultTags.map((tag) => (
                      <Badge key={tag} variant="outline" className="text-[10px]">
                        已改：{tag}
                      </Badge>
                    ))
                  ) : (
                    <span className="text-[10px] text-steel">全部使用内置默认</span>
                  )}
                </div>
              </div>
              <div
                className="flex flex-wrap items-center gap-1.5 pt-1"
                onClick={(e) => e.stopPropagation()}
              >
                {mgmt.activePresetId !== null && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!settings}
                    onClick={() => handleSetActive(null)}
                  >
                    设为启用
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!settings}
                  onClick={() =>
                    handleCreatePreset({
                      name: `默认配置副本 ${mgmt.presets.length + 1}`,
                      description: "复制自默认配置",
                      profile: defaultProfile,
                    })
                  }
                >
                  <Copy className="mr-1 h-3 w-3" />
                  复制
                </Button>
              </div>
            </div>

            {/* User-defined presets */}
            {mgmt.presets.map((preset) => {
              const isActive = mgmt.activePresetId === preset.id;
              const isSelected = effectiveSelectedId === preset.id;
              const tags = countProfileOverrides(profileFromPreset(preset));
              return (
                <div
                  key={preset.id}
                  role="button"
                  tabIndex={0}
                  aria-label={`选择预设 ${preset.name}`}
                  onClick={() => setSelectedId(preset.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedId(preset.id);
                    }
                  }}
                  className={cn(
                    "flex cursor-pointer flex-col justify-between gap-2 rounded-[6px] border p-3 text-left transition-colors",
                    isSelected
                      ? "border-ink bg-soft-cloud/80"
                      : "border-hairline bg-surface-card hover:border-steel/60",
                  )}
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium text-ink">
                        {preset.name || "未命名预设"}
                      </span>
                      {isActive && <Badge variant="default">启用中</Badge>}
                      {isSelected && <Badge variant="secondary">编辑中</Badge>}
                    </div>
                    <p className="line-clamp-2 text-[11px] leading-relaxed text-steel">
                      {preset.description?.trim() || "暂无简介"}
                    </p>
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {tags.length > 0 ? (
                        tags.map((tag) => (
                          <Badge key={tag} variant="outline" className="text-[10px]">
                            已改：{tag}
                          </Badge>
                        ))
                      ) : (
                        <span className="text-[10px] text-steel">沿用内置默认</span>
                      )}
                    </div>
                  </div>
                  <div
                    className="flex flex-wrap items-center gap-1.5 pt-1"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {!isActive && (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!settings}
                        onClick={() => handleSetActive(preset.id)}
                      >
                        设为启用
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!settings}
                      onClick={() =>
                        handleCreatePreset({
                          name: `${preset.name} 副本`,
                          description: preset.description ?? null,
                          profile: profileFromPreset(preset),
                        })
                      }
                    >
                      <Copy className="mr-1 h-3 w-3" />
                      复制
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label={`删除预设 ${preset.name}`}
                      disabled={!settings}
                      onClick={() => handleDeletePreset(preset.id)}
                    >
                      <Trash2 className="mr-1 h-3 w-3" />
                      删除
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </CardContent>
      </Card>

      {/* Card 2: Modular Built-in Prompt Editor */}
      <Card>
        <CardHeader className="pb-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle className="flex items-center gap-1.5 text-[13px]">
                <FileText className="h-4 w-4 text-ink" />
                {selectedPreset
                  ? `编辑预设：${selectedPreset.name || "未命名预设"}`
                  : "编辑：默认配置（内置）"}
              </CardTitle>
              <Badge variant={isSelectedActive ? "default" : "outline"}>
                {isSelectedActive ? "当前启用" : "未启用"}
              </Badge>
            </div>
            <div className="flex items-center gap-1.5">
              {!isSelectedActive && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!settings}
                  onClick={() => handleSetActive(effectiveSelectedId)}
                >
                  启用此配置
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={!settings || !hasAnyOverrideInSelected}
                onClick={handleResetSelectedProfile}
              >
                <RotateCcw className="mr-1 h-3 w-3" />
                恢复此配置默认
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3.5 text-xs">
          {selectedPreset && (
            <div className="grid grid-cols-1 gap-3 rounded-[6px] border border-hairline bg-soft-cloud/50 p-3 sm:grid-cols-2">
              <label className="space-y-1.5">
                <span className="block font-medium text-ink">预设名称</span>
                <Input
                  aria-label="预设名称"
                  className="text-xs"
                  maxLength={80}
                  disabled={!settings}
                  placeholder="例如：中文严谨审查"
                  value={selectedPreset.name}
                  onChange={(e) => updatePresetMeta({ name: e.target.value })}
                />
              </label>
              <label className="space-y-1.5">
                <span className="block font-medium text-ink">预设简介</span>
                <Input
                  aria-label="预设简介"
                  className="text-xs"
                  maxLength={200}
                  disabled={!settings}
                  placeholder="说明适用场景（可选）"
                  value={selectedPreset.description ?? ""}
                  onChange={(e) => {
                    const val = e.target.value;
                    updatePresetMeta({ description: val.length > 0 ? val : null });
                  }}
                />
              </label>
            </div>
          )}

          {/* Module sub-navigation */}
          <div
            role="tablist"
            aria-label="提示词模块"
            className="flex flex-wrap gap-1.5 border-b border-hairline pb-2.5"
          >
            {(
              [
                {
                  key: "base",
                  label: "基础与附加",
                  customized: Boolean(
                    activeProfile.systemPrompt?.trim() ||
                      activeProfile.customInstructions?.trim(),
                  ),
                },
                {
                  key: "progress",
                  label: "进度汇报",
                  customized:
                    !activeProfile.progressUpdates ||
                    Boolean(activeProfile.progressPrompt?.trim()),
                },
                {
                  key: "bot",
                  label: `Bot 协作策略${botOverrideCount > 0 ? ` (${botOverrideCount})` : ""}`,
                  customized: botOverrideCount > 0,
                },
              ] as const
            ).map((tab) => (
              <Button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={editorSection === tab.key}
                size="sm"
                variant={editorSection === tab.key ? "default" : "outline"}
                onClick={() => setEditorSection(tab.key)}
              >
                {tab.label}
                {tab.customized && editorSection !== tab.key && (
                  <span
                    aria-hidden="true"
                    className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-ink"
                  />
                )}
              </Button>
            ))}
          </div>

          {/* Section 1: Base System Prompt + Custom Instructions */}
          {editorSection === "base" && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-ink">基础系统提示词</span>
                    <Badge
                      variant={
                        activeProfile.systemPrompt?.trim() ? "default" : "outline"
                      }
                    >
                      {activeProfile.systemPrompt?.trim() ? "已覆盖" : "内置默认"}
                    </Badge>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {!activeProfile.systemPrompt?.trim() &&
                      promptDefaults?.systemPrompt && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!settings}
                          onClick={() =>
                            updateSelectedProfile((prev) => ({
                              ...prev,
                              systemPrompt: promptDefaults.systemPrompt,
                            }))
                          }
                        >
                          载入默认文案编辑
                        </Button>
                      )}
                    {activeProfile.systemPrompt?.trim() && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!settings}
                        onClick={() =>
                          updateSelectedProfile((prev) => ({
                            ...prev,
                            systemPrompt: null,
                          }))
                        }
                      >
                        <RotateCcw className="mr-1 h-3 w-3" />
                        恢复默认
                      </Button>
                    )}
                  </div>
                </div>
                <Textarea
                  aria-label="基础系统提示词"
                  rows={6}
                  disabled={!settings}
                  className="resize-y font-mono text-xs leading-relaxed"
                  placeholder={
                    promptDefaults?.systemPrompt ??
                    "留空则使用 Orbit 内置默认基础系统提示词"
                  }
                  value={activeProfile.systemPrompt ?? ""}
                  onChange={(e) => {
                    const next = e.target.value;
                    updateSelectedProfile((prev) => ({
                      ...prev,
                      systemPrompt: next.length > 0 ? next : null,
                    }));
                  }}
                />
                <span className="block text-[11px] text-steel">
                  留空即沿用 Orbit 内置基础提示词；填写后将替换默认基础段。
                </span>
              </div>

              <div className="space-y-1.5 border-t border-hairline pt-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-ink">自定义附加指令</span>
                  {activeProfile.customInstructions?.trim() && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!settings}
                      onClick={() =>
                        updateSelectedProfile((prev) => ({
                          ...prev,
                          customInstructions: null,
                        }))
                      }
                    >
                      清空
                    </Button>
                  )}
                </div>
                <Textarea
                  aria-label="自定义附加指令"
                  rows={4}
                  disabled={!settings}
                  className="resize-y text-xs leading-relaxed"
                  placeholder="例如：默认使用中文回复；修改代码前先列出简要计划；改动完成后运行相关测试。"
                  value={activeProfile.customInstructions ?? ""}
                  onChange={(e) => {
                    const next = e.target.value;
                    updateSelectedProfile((prev) => ({
                      ...prev,
                      customInstructions: next.length > 0 ? next : null,
                    }));
                  }}
                />
                <span className="block text-[11px] text-steel">
                  追加在基础系统提示词之后，适合沉淀回复语言、代码风格或工作流偏好。
                </span>
              </div>
            </div>
          )}

          {/* Section 2: Progress Updates Prompt */}
          {editorSection === "progress" && (
            <div className="space-y-3 rounded-[6px] border border-hairline bg-soft-cloud/60 p-3">
              <label className="flex cursor-pointer items-center justify-between gap-3">
                <span>
                  <span className="block font-medium text-ink">
                    启用进度汇报提示词
                  </span>
                  <span className="text-[11px] text-steel">
                    引导 Agent 在关键发现、切换方向或耗时操作前输出简短进度更新
                  </span>
                </span>
                <input
                  type="checkbox"
                  aria-label="启用进度汇报提示词"
                  disabled={!settings}
                  checked={activeProfile.progressUpdates}
                  onChange={(e) =>
                    updateSelectedProfile((prev) => ({
                      ...prev,
                      progressUpdates: e.target.checked,
                    }))
                  }
                  className="h-4 w-4 accent-ink"
                />
              </label>

              {activeProfile.progressUpdates && (
                <div className="space-y-1.5 border-t border-hairline pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-ink">进度汇报提示词文案</span>
                      <Badge
                        variant={
                          activeProfile.progressPrompt?.trim()
                            ? "default"
                            : "outline"
                        }
                      >
                        {activeProfile.progressPrompt?.trim()
                          ? "已覆盖"
                          : "内置默认"}
                      </Badge>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {!activeProfile.progressPrompt?.trim() &&
                        promptDefaults?.progressPrompt && (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!settings}
                            onClick={() =>
                              updateSelectedProfile((prev) => ({
                                ...prev,
                                progressPrompt: promptDefaults.progressPrompt,
                              }))
                            }
                          >
                            载入默认文案编辑
                          </Button>
                        )}
                      {activeProfile.progressPrompt?.trim() && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!settings}
                          onClick={() =>
                            updateSelectedProfile((prev) => ({
                              ...prev,
                              progressPrompt: null,
                            }))
                          }
                        >
                          <RotateCcw className="mr-1 h-3 w-3" />
                          恢复默认
                        </Button>
                      )}
                    </div>
                  </div>
                  <Textarea
                    aria-label="进度汇报提示词文案"
                    rows={5}
                    disabled={!settings}
                    className="resize-y font-mono text-xs leading-relaxed"
                    placeholder={
                      promptDefaults?.progressPrompt ??
                      "留空则使用 Orbit 内置默认进度汇报提示词"
                    }
                    value={activeProfile.progressPrompt ?? ""}
                    onChange={(e) => {
                      const next = e.target.value;
                      updateSelectedProfile((prev) => ({
                        ...prev,
                        progressPrompt: next.length > 0 ? next : null,
                      }));
                    }}
                  />
                </div>
              )}
            </div>
          )}

          {/* Section 3: Bot & Session Collaboration Policies */}
          {editorSection === "bot" && (
            <div className="space-y-3">
              <p className="text-[11px] leading-relaxed text-graphite">
                按会话角色自定义内置工具与 Bot 协作策略；底层会话 ID、防数据库越权等运行时护栏仍由 Orbit 自动注入。
              </p>

              <div className="flex flex-wrap gap-1.5">
                {PROMPT_ROLE_META.map((role) => {
                  const overridden = Boolean(
                    activeProfile.botPolicies[role.key]?.trim(),
                  );
                  return (
                    <Button
                      key={role.key}
                      type="button"
                      size="sm"
                      variant={botRole === role.key ? "secondary" : "outline"}
                      onClick={() => {
                        setBotRole(role.key);
                        setPreviewScenario(role.key);
                      }}
                    >
                      {role.shortLabel}
                      {overridden && (
                        <span
                          aria-hidden="true"
                          className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-ink"
                        />
                      )}
                    </Button>
                  );
                })}
              </div>

              <div className="space-y-2 rounded-[6px] border border-hairline bg-soft-cloud/60 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-ink">
                        {currentBotRoleMeta.label}
                      </span>
                      <Badge
                        variant={hasCurrentBotPolicyOverride ? "default" : "outline"}
                      >
                        {hasCurrentBotPolicyOverride ? "已覆盖" : "内置默认"}
                      </Badge>
                    </div>
                    <p className="mt-0.5 text-[11px] text-steel">
                      {currentBotRoleMeta.description}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {!hasCurrentBotPolicyOverride &&
                      promptDefaults?.botPolicies?.[botRole] && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!settings}
                          onClick={() =>
                            updateSelectedProfile((prev) => ({
                              ...prev,
                              botPolicies: {
                                ...prev.botPolicies,
                                [botRole]: promptDefaults.botPolicies[botRole],
                              },
                            }))
                          }
                        >
                          载入默认文案编辑
                        </Button>
                      )}
                    {hasCurrentBotPolicyOverride && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!settings}
                        onClick={() =>
                          updateSelectedProfile((prev) => ({
                            ...prev,
                            botPolicies: {
                              ...prev.botPolicies,
                              [botRole]: null,
                            },
                          }))
                        }
                      >
                        <RotateCcw className="mr-1 h-3 w-3" />
                        恢复默认
                      </Button>
                    )}
                  </div>
                </div>
                <Textarea
                  aria-label="Bot 协作策略文案"
                  rows={5}
                  disabled={!settings}
                  className="resize-y font-mono text-xs leading-relaxed"
                  placeholder={
                    promptDefaults?.botPolicies?.[botRole] ??
                    "留空则使用 Orbit 内置默认角色策略"
                  }
                  value={currentBotPolicyValue}
                  onChange={(e) => {
                    const next = e.target.value;
                    updateSelectedProfile((prev) => ({
                      ...prev,
                      botPolicies: {
                        ...prev.botPolicies,
                        [botRole]: next.length > 0 ? next : null,
                      },
                    }));
                  }}
                />
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-3">
            <div className="min-h-[1rem]">
              {notice && (
                <p
                  role={notice.isError ? "alert" : "status"}
                  className={
                    notice.isError
                      ? "text-[11px] text-destructive"
                      : "text-[11px] text-graphite"
                  }
                >
                  {notice.text}
                </p>
              )}
            </div>
            <Button
              size="sm"
              disabled={!settings || saving}
              onClick={() => void handleSave()}
            >
              {saving ? "保存中..." : "保存提示词配置"}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Card 3: Live Assembled System Prompt Preview */}
      <Card>
        <CardHeader className="pb-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle className="flex items-center gap-1.5 text-[13px]">
                <Eye className="h-4 w-4 text-ink" />
                最终拼装预览
              </CardTitle>
              <Badge variant="outline" className="tabular-nums">
                {assembledPreview.length} 字符 · 约 {estimatedTokens} tokens
              </Badge>
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void handleCopyPreview()}
            >
              {copied ? (
                <>
                  <Check className="mr-1 h-3 w-3" />
                  已复制
                </>
              ) : (
                <>
                  <Copy className="mr-1 h-3 w-3" />
                  复制预览
                </>
              )}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="flex items-center gap-2">
              <span className="shrink-0 font-medium text-ink">预览会话角色</span>
              <Select
                aria-label="预览会话角色"
                className="w-[210px] text-xs"
                value={previewScenario}
                onChange={(e) =>
                  setPreviewScenario(e.target.value as PromptRoleScenario)
                }
              >
                {PROMPT_ROLE_META.map((role) => (
                  <option key={role.key} value={role.key}>
                    {role.label}
                  </option>
                ))}
              </Select>
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-[11px] text-graphite">
              <input
                type="checkbox"
                aria-label="预览包含静态预览指令"
                disabled={!promptDefaults?.staticPreviewInstructions}
                checked={
                  Boolean(promptDefaults?.staticPreviewInstructions) &&
                  includeStaticPreview
                }
                onChange={(e) => setIncludeStaticPreview(e.target.checked)}
                className="h-3.5 w-3.5 accent-ink"
              />
              <span>
                {promptDefaults?.staticPreviewInstructions
                  ? "包含静态预览指令"
                  : "静态预览指令未启用"}
              </span>
            </label>
          </div>

          <div className="flex items-center gap-1.5 text-[11px] text-steel">
            <Layers className="h-3.5 w-3.5 shrink-0" />
            <span>
              当前预览对象：
              {selectedPreset
                ? `预设「${selectedPreset.name || "未命名预设"}」`
                : "默认配置（内置）"}
              {isSelectedActive ? "（启用中）" : "（未启用，仅预览）"}
              ；实际对话首轮还会按项目注入 AGENTS.md 与 Skills。
            </span>
          </div>

          <pre
            data-testid="system-prompt-preview"
            className="max-h-[320px] overflow-auto whitespace-pre-wrap break-words rounded-[6px] border border-hairline bg-soft-cloud/70 p-3 font-mono text-[11px] leading-relaxed text-ink"
          >
            {assembledPreview}
          </pre>
        </CardContent>
      </Card>
    </div>
  );
}
