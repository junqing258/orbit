import type {
  ApprovalPolicy,
  CustomSlashCommand,
  ProviderModel,
  SandboxMode,
} from "@/lib/ipc/types";
import type { ThemeMode } from "@/stores/uiStore";

export type BuiltinSlashCommandId =
  | "new"
  | "rename"
  | "review"
  | "compact"
  | "init"
  | "diff"
  | "runtime"
  | "model"
  | "effort"
  | "approval"
  | "sandbox"
  | "attach"
  | "theme"
  | "settings"
  | "stop"
  | "clear";

export type SlashCommandGroup =
  | "agent"
  | "session"
  | "config"
  | "view"
  | "prompt"
  | "skill";

export interface BuiltinSlashCommandDef {
  id: BuiltinSlashCommandId;
  name: BuiltinSlashCommandId;
  aliases?: string[];
  description: string;
  argumentHint?: string;
  group: "agent" | "session" | "config" | "view";
  /**
   * When true, pressing Enter/clicking in the command list inserts `/name ` instead of
   * immediately executing with empty arguments (e.g., `/model `, `/rename `).
   */
  expectsArgOnSelect?: boolean;
}

export const BUILTIN_SLASH_COMMANDS: readonly BuiltinSlashCommandDef[] = [
  {
    id: "review",
    name: "review",
    description: "审查当前工作区代码变更并输出问题与建议",
    argumentHint: "[补充关注点]",
    group: "agent",
  },
  {
    id: "compact",
    name: "compact",
    description: "整理并压缩当前会话上下文摘要",
    argumentHint: "[保留重点]",
    group: "agent",
  },
  {
    id: "init",
    name: "init",
    description: "分析当前项目并生成或更新 AGENTS.md",
    group: "agent",
  },
  {
    id: "new",
    name: "new",
    aliases: ["reset"],
    description: "在当前项目中新建空白会话",
    group: "session",
  },
  {
    id: "rename",
    name: "rename",
    description: "重命名当前会话标题",
    argumentHint: "<新标题>",
    group: "session",
    expectsArgOnSelect: true,
  },
  {
    id: "stop",
    name: "stop",
    aliases: ["interrupt"],
    description: "停止当前正在执行的任务",
    group: "session",
  },
  {
    id: "clear",
    name: "clear",
    description: "清空当前输入框与已选附件",
    group: "session",
  },
  {
    id: "attach",
    name: "attach",
    aliases: ["file"],
    description: "从本地选择文件或图片作为附件",
    group: "session",
  },
  {
    id: "model",
    name: "model",
    description: "切换当前对话使用的模型",
    argumentHint: "<模型ID>",
    group: "config",
    expectsArgOnSelect: true,
  },
  {
    id: "effort",
    name: "effort",
    description: "切换推理强度（low / medium / high / max）",
    argumentHint: "<low|medium|high|max>",
    group: "config",
    expectsArgOnSelect: true,
  },
  {
    id: "approval",
    name: "approval",
    description: "切换审批权限策略",
    argumentHint: "<on-request|untrusted|never>",
    group: "config",
    expectsArgOnSelect: true,
  },
  {
    id: "sandbox",
    name: "sandbox",
    description: "切换工作区沙箱权限模式",
    argumentHint: "<read-only|workspace-write|danger-full-access>",
    group: "config",
    expectsArgOnSelect: true,
  },
  {
    id: "diff",
    name: "diff",
    description: "打开右侧工作区代码 Diff 面板",
    group: "view",
  },
  {
    id: "runtime",
    name: "runtime",
    aliases: ["status", "debug"],
    description: "打开运行时状态与请求路由诊断面板",
    group: "view",
  },
  {
    id: "theme",
    name: "theme",
    description: "切换浅色 / 深色 / 跟随系统主题",
    argumentHint: "[light|dark|system]",
    group: "view",
    expectsArgOnSelect: true,
  },
  {
    id: "settings",
    name: "settings",
    description: "打开应用设置与供应商管理弹窗",
    group: "view",
  },
] as const;

export type SlashMenuItem =
  | {
      kind: "builtin";
      id: string;
      name: BuiltinSlashCommandId;
      aliases?: string[];
      description: string;
      argumentHint?: string;
      group: "agent" | "session" | "config" | "view";
      expectsArgOnSelect?: boolean;
    }
  | {
      kind: "prompt";
      id: string;
      name: string;
      description: string;
      argumentHint?: string;
      group: "prompt";
      command: CustomSlashCommand;
    }
  | {
      kind: "skill";
      id: string;
      name: string;
      description: string;
      group: "skill";
      command: CustomSlashCommand;
    };

export interface SlashArgOption {
  value: string;
  label: string;
  description: string;
  active?: boolean;
  badge?: string;
}

export interface ParsedSlashInvocation {
  name: string;
  args: string;
}

export function parseSlashInvocation(text: string): ParsedSlashInvocation | null {
  const trimmed = text.trim();
  const match = /^\/([a-zA-Z0-9_:-]+)(?:[\s]+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  return {
    name: match[1].toLowerCase(),
    args: (match[2] ?? "").trim(),
  };
}

export function buildSlashMenuItems(
  customCommands: CustomSlashCommand[],
): SlashMenuItem[] {
  const items: SlashMenuItem[] = BUILTIN_SLASH_COMMANDS.map((cmd) => ({
    kind: "builtin",
    id: `builtin:${cmd.id}`,
    name: cmd.name,
    aliases: cmd.aliases,
    description: cmd.description,
    argumentHint: cmd.argumentHint,
    group: cmd.group,
    expectsArgOnSelect: cmd.expectsArgOnSelect,
  }));

  for (const custom of customCommands) {
    if (custom.kind === "prompt") {
      items.push({
        kind: "prompt",
        id: `prompt:${custom.source}:${custom.name}`,
        name: custom.name,
        description: custom.description,
        argumentHint: custom.argumentHint ?? undefined,
        group: "prompt",
        command: custom,
      });
    } else if (custom.kind === "skill") {
      items.push({
        kind: "skill",
        id: `skill:${custom.source}:${custom.name}`,
        name: custom.name,
        description: custom.description,
        group: "skill",
        command: custom,
      });
    }
  }

  return items;
}

function scoreSlashMatch(query: string, item: SlashMenuItem): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const name = item.name.toLowerCase();
  if (name === q) return 1000;
  if (name.startsWith(q)) return 800;
  if (
    item.kind === "builtin" &&
    item.aliases?.some((alias) => alias.toLowerCase().startsWith(q))
  ) {
    return 700;
  }
  if (name.includes(q)) return 600;
  if (item.description.toLowerCase().includes(q)) return 400;

  // Subsequence fuzzy match on command name
  let qi = 0;
  for (let i = 0; i < name.length && qi < q.length; i++) {
    if (name[i] === q[qi]) qi++;
  }
  return qi === q.length ? 300 : 0;
}

export function filterSlashMenuItems(
  items: SlashMenuItem[],
  query: string,
): SlashMenuItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items
    .map((item, idx) => ({ item, score: scoreSlashMatch(q, item), idx }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map((entry) => entry.item);
}

export function buildSlashArgOptions(
  command: string,
  query: string,
  ctx: {
    availableModels: ProviderModel[];
    currentModel: string;
    effortOptions: ReadonlyArray<{ value: string; label: string; short: string }>;
    currentEffort: string;
    currentApprovalPolicy: string;
    currentSandboxMode: string;
    currentTheme: ThemeMode;
  },
): SlashArgOption[] {
  let options: SlashArgOption[] = [];

  switch (command.toLowerCase()) {
    case "model":
      options = ctx.availableModels.map((m) => ({
        value: m.id,
        label: m.id,
        description: m.displayName && m.displayName !== m.id ? m.displayName : "切换为该模型",
        active: m.id === ctx.currentModel,
      }));
      break;
    case "effort":
      options = ctx.effortOptions.map((opt) => ({
        value: opt.value,
        label: opt.value,
        description: `推理强度：${opt.label}`,
        active: opt.value === ctx.currentEffort,
      }));
      break;
    case "approval":
      options = (
        [
          {
            value: "on-request",
            label: "on-request",
            description: "按需审批 — 高风险命令或越界写入前确认",
          },
          {
            value: "untrusted",
            label: "untrusted",
            description: "严格审批 — 除安全只读命令外每次均需确认",
          },
          {
            value: "never",
            label: "never",
            description: "自动放行 — 不弹出审批确认（谨慎开启）",
          },
        ] as Array<{ value: ApprovalPolicy; label: string; description: string }>
      ).map((opt) => ({
        ...opt,
        active: opt.value === ctx.currentApprovalPolicy,
      }));
      break;
    case "sandbox":
      options = (
        [
          {
            value: "read-only",
            label: "read-only",
            description: "只读沙箱 — 禁止写入工作区文件",
          },
          {
            value: "workspace-write",
            label: "workspace-write",
            description: "工作区可写 — 允许修改当前项目内文件",
          },
          {
            value: "danger-full-access",
            label: "danger-full-access",
            description: "完全访问 — 解除沙箱限制（谨慎开启）",
          },
        ] as Array<{ value: SandboxMode; label: string; description: string }>
      ).map((opt) => ({
        ...opt,
        active: opt.value === ctx.currentSandboxMode,
      }));
      break;
    case "theme":
      options = (
        [
          { value: "light", label: "light", description: "浅色画布" },
          { value: "dark", label: "dark", description: "深色画布" },
          { value: "system", label: "system", description: "跟随系统外观" },
        ] as Array<{ value: ThemeMode; label: string; description: string }>
      ).map((opt) => ({
        ...opt,
        active: opt.value === ctx.currentTheme,
      }));
      break;
    default:
      return [];
  }

  const q = query.trim().toLowerCase();
  if (!q) return options;
  return options.filter(
    (opt) =>
      opt.value.toLowerCase().includes(q) ||
      opt.label.toLowerCase().includes(q) ||
      opt.description.toLowerCase().includes(q),
  );
}

/**
 * Expands a Codex custom prompt markdown template with user arguments (`$ARGUMENTS`, `$1`..`$9`).
 */
export function expandCustomPromptTemplate(body: string, args: string): string {
  const trimmedArgs = args.trim();
  const positional = trimmedArgs ? trimmedArgs.split(/\s+/) : [];
  let hasPlaceholder = false;

  let expanded = body.replace(/\$ARGUMENTS\b/g, () => {
    hasPlaceholder = true;
    return trimmedArgs;
  });

  expanded = expanded.replace(/\$([1-9])\b/g, (_, idxStr: string) => {
    hasPlaceholder = true;
    return positional[Number(idxStr) - 1] ?? "";
  });

  if (!hasPlaceholder && trimmedArgs) {
    return `${expanded.trim()}\n\n${trimmedArgs}`;
  }

  return expanded.trim();
}

export function buildBuiltinAgentPrompt(
  id: "review" | "compact" | "init",
  args: string,
): string {
  const focus = args.trim();
  if (id === "review") {
    return focus
      ? `请审查当前工作区的代码变更（重点关注：${focus}）。请检查 git diff（含暂存与未暂存改动），按严重程度列出潜在 Bug、边界条件、回归风险及缺失的测试，并给出具体文件路径与修复建议。`
      : "请审查当前工作区的代码变更。请检查 git diff（含暂存与未暂存改动），按严重程度列出潜在 Bug、边界条件、回归风险及缺失的测试，并给出具体文件路径与修复建议。";
  }
  if (id === "compact") {
    return focus
      ? `请对当前会话进行上下文压缩总结（重点保留：${focus}）。请提炼已完成的工作、关键技术决策、已修改文件路径、当前阻塞项以及下一步计划，便于后续继续推进。`
      : "请对当前会话进行上下文压缩总结。请提炼已完成的工作、关键技术决策、已修改文件路径、当前阻塞项以及下一步计划，便于后续继续推进。";
  }
  return "请分析当前项目结构、构建与测试命令以及核心代码规范，并在项目根目录生成或更新简洁实用的 AGENTS.md 文件。";
}
