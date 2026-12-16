import type {
  BotPromptPolicies,
  PromptRoleScenario,
  SystemPromptDefaults,
} from "@/lib/ipc/types";

export interface PromptRoleMeta {
  key: PromptRoleScenario;
  label: string;
  shortLabel: string;
  description: string;
  sampleWorkspace: string;
}

export const PROMPT_ROLE_META: PromptRoleMeta[] = [
  {
    key: "standard",
    label: "普通项目会话",
    shortLabel: "普通会话",
    description: "桌面端或常规编码会话的直接处理策略。",
    sampleWorkspace: "ws-demo-project",
  },
  {
    key: "botCoordinator",
    label: "Bot 主会话（协调者）",
    shortLabel: "Bot 主会话",
    description: "微信/IM 主会话沟通、查询项目与派发子任务的策略。",
    sampleWorkspace: "Bot 工作区",
  },
  {
    key: "taskSession",
    label: "派发任务执行会话",
    shortLabel: "任务执行",
    description: "由 Bot 主会话派发到指定项目执行的独立任务会话策略。",
    sampleWorkspace: "ws-demo-project",
  },
  {
    key: "reportOnly",
    label: "任务结果汇总（只读）",
    shortLabel: "只读汇总",
    description: "执行会话结束后自动回到主会话汇总结果时的只读约束策略。",
    sampleWorkspace: "Bot 工作区",
  },
];

export interface PromptDraftProfile {
  systemPrompt: string | null;
  customInstructions: string | null;
  progressUpdates: boolean;
  progressPrompt: string | null;
  botPolicies: Required<BotPromptPolicies>;
}

export function emptyBotPolicies(): Required<BotPromptPolicies> {
  return {
    standard: null,
    botCoordinator: null,
    taskSession: null,
    reportOnly: null,
  };
}

export function normalizeDraftBotPolicies(
  policies?: BotPromptPolicies | null,
): Required<BotPromptPolicies> {
  return {
    standard: policies?.standard ?? null,
    botCoordinator: policies?.botCoordinator ?? null,
    taskSession: policies?.taskSession ?? null,
    reportOnly: policies?.reportOnly ?? null,
  };
}

export function assemblePromptPreview(options: {
  profile: PromptDraftProfile;
  defaults: SystemPromptDefaults | null;
  scenario: PromptRoleScenario;
  includeStaticPreview: boolean;
  sessionId?: string;
}): string {
  const { profile, defaults, scenario, includeStaticPreview } = options;
  const roleMeta =
    PROMPT_ROLE_META.find((item) => item.key === scenario) ?? PROMPT_ROLE_META[0];
  const sessionId = options.sessionId ?? "sess-preview-001";

  const baseText =
    profile.systemPrompt?.trim() ||
    defaults?.systemPrompt?.trim() ||
    "（等待加载默认基础系统提示词…）";
  const sections: string[] = [baseText];

  const customInstructions = profile.customInstructions?.trim();
  if (customInstructions) {
    sections.push(customInstructions);
  }

  const runtimeParts: string[] = [];
  if (includeStaticPreview && defaults?.staticPreviewInstructions?.trim()) {
    runtimeParts.push(defaults.staticPreviewInstructions.trim());
  }

  const policyText =
    profile.botPolicies[scenario]?.trim() ||
    defaults?.botPolicies?.[scenario]?.trim() ||
    "";
  if (defaults?.sessionToolHeader && defaults?.sessionToolFooter) {
    const header = defaults.sessionToolHeader
      .replace("{{sessionId}}", sessionId)
      .replace("{{workspaceId}}", roleMeta.sampleWorkspace);
    runtimeParts.push(
      `${header}\n${policyText}\n${defaults.sessionToolFooter}`,
    );
  } else if (policyText) {
    runtimeParts.push(policyText);
  }

  if (runtimeParts.length > 0) {
    sections.push(runtimeParts.join("\n\n"));
  }

  if (profile.progressUpdates) {
    const progressText =
      profile.progressPrompt?.trim() || defaults?.progressPrompt?.trim() || "";
    if (progressText) {
      sections.push(progressText);
    }
  }

  return sections.join("\n\n");
}

/** Rough cross-language token estimator (ASCII ~4 chars/token, CJK ~1.5 chars/token). */
export function estimatePromptTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/u.test(ch)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.round(cjk / 1.5 + other / 4));
}
