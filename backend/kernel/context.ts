/** System prompt, first-turn context and attachment assembly for the built-in kernel. */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  BotPromptPolicies,
  KernelSettings,
  PromptManagementSettings,
  PromptPreset,
  SystemPromptDefaults,
  TurnAttachment,
} from "../types";
import {
  DEFAULT_BOT_PROMPT_POLICIES,
  SESSION_TOOL_FOOTER_TEMPLATE,
  SESSION_TOOL_HEADER_TEMPLATE,
} from "../bot/tools-spec";
import { discoverCustomSlashCommands } from "../workspace/composer";
import { imageMime } from "./providers/base";
import type { TranscriptItem } from "./types";

const PROJECT_FILES = ["AGENTS.md", "CLAUDE.md"];
const IMAGE_MAX_BYTES = 4_000_000;
const MAX_CONTEXT_CHARS = 40_000;

const PROGRESS_PROMPT = `
## Progress updates
Before your first tool call, state in one sentence what you are about to do. While working, give short updates at
key moments: when you find something, change direction, or hit a blocker. Brief is good; silent is not. One sentence
per update is almost always enough. Use the person's language.
Share useful findings, decisions and next steps, not your internal deliberation. Group related operations into one
update rather than narrating each tool call. Do not invent progress or repeat an update when nothing has changed.
Before a lengthy operation, briefly say what you are doing and why. If work remains, include your update with the
next tool call in the same response: a reply without a tool call ends your turn. Finish with the result, not a promise
to keep working.
`;

export const PROGRESS_REMINDER =
  "[harness] The user hasn't heard from you in a while. As you continue, keep them updated when there's " +
  "something to tell: a finding, a change of plan, or a blocker. One short sentence is enough; don't " +
  "narrate internal deliberation or invent progress. If work remains, include the update with your next " +
  "tool call in the same response.";

export function gitRoot(cwd: string): string | null {
  try {
    const result = spawnSync(
      "git",
      ["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"],
      { cwd, encoding: "utf8", timeout: 5_000, maxBuffer: 1024 * 1024 },
    );
    if (result.status === 0 && result.stdout.trim()) {
      return path.resolve(result.stdout.trim());
    }
  } catch {
    // Not a git repository or git unavailable.
  }
  return null;
}

export function projectInstructionFiles(cwd: string): string[] {
  const resolved = path.resolve(cwd);
  const root = gitRoot(resolved) ?? resolved;
  const dirs: string[] = [];
  let current = resolved;
  for (;;) {
    dirs.push(current);
    if (current === root || path.dirname(current) === current) break;
    if (!current.startsWith(`${root}${path.sep}`) && current !== root) break;
    current = path.dirname(current);
  }
  dirs.reverse();
  const found: string[] = [];
  for (const dir of dirs) {
    for (const name of PROJECT_FILES) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) {
          found.push(candidate);
          break;
        }
      } catch {
        // Missing.
      }
    }
  }
  return found;
}

export function environmentBlock(cwd: string): string {
  const release = os.release();
  const osName =
    process.platform === "darwin"
      ? `macOS ${release}`
      : `${process.platform} ${release}`;
  const shell = path.basename(process.env.SHELL || "sh");
  const lines = [
    `cwd: ${cwd}`,
    `os: ${osName} (${os.arch()})`,
    `shell: ${shell} (commands run in bash -lc)`,
    `date: ${new Date().toISOString().slice(0, 10)}`,
  ];
  const root = gitRoot(cwd);
  if (root) lines.push(`git repository: ${root}`);
  return lines.join("\n");
}

export interface ContextOptions {
  dataDir: string;
  homeDir?: string;
  maxChars?: number;
}

export async function buildContextBlock(
  cwd: string,
  options: ContextOptions,
): Promise<string> {
  const maxChars = options.maxChars ?? MAX_CONTEXT_CHARS;
  const parts = [`<environment>\n${environmentBlock(cwd)}\n</environment>`];
  const userInstructionCandidates = [
    path.join(options.dataDir, "AGENTS.md"),
    path.join(options.homeDir ?? os.homedir(), ".orbit", "AGENTS.md"),
  ];
  const seen = new Set<string>();
  for (const candidate of userInstructionCandidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      let text = fs.readFileSync(candidate, "utf8");
      if (text.length > maxChars) {
        text = `${text.slice(0, maxChars)}\n…[truncated; full file: ${candidate}]`;
      }
      parts.push(
        `<user_instructions path="${candidate}">\n${text.trim()}\n</user_instructions>`,
      );
      break;
    } catch {
      // Ignore unreadable files.
    }
  }
  for (const file of projectInstructionFiles(cwd)) {
    try {
      let text = fs.readFileSync(file, "utf8");
      if (text.length > maxChars) {
        text = `${text.slice(0, maxChars)}\n…[truncated; full file: ${file}]`;
      }
      parts.push(
        `<project_instructions path="${file}">\n${text.trim()}\n</project_instructions>`,
      );
    } catch {
      // Ignore.
    }
  }
  try {
    const commands = await discoverCustomSlashCommands(cwd, options.homeDir ?? os.homedir());
    const skills = commands.filter((command) => command.kind === "skill");
    if (skills.length > 0) {
      const rows = skills
        .map(
          (skill) =>
            `- ${skill.name}: ${(skill.description ?? "").replace(/\s+/gu, " ").slice(0, 500)} (${skill.path})`,
        )
        .join("\n");
      parts.push(
        "<skills>\nInstructions the person keeps for particular kinds of task, one file each. Read a file when your task matches its description.\n" +
          `${rows}\n</skills>`,
      );
    }
  } catch {
    // Skill discovery is best effort.
  }
  return `<context>\n${parts.join("\n")}\n</context>\n\n`;
}

export function defaultBaseSystemPrompt(platform?: string): string {
  return (
    `You are a coding agent working inside Orbit. You run in a single loop: the framework sends this ` +
    `conversation to the model, executes the tools you call, and appends their results. Your goal is to ` +
    `complete the user's task as accurately and efficiently as possible.\n\n` +
    `Tools: bash, plus any additional tools listed in your tool definitions. Use bash to inspect and modify ` +
    `files and to run commands. Commands run in bash -lc in the session working directory` +
    `${platform === "darwin" ? " inside a macOS sandbox unless explicitly escalated" : ""}. ` +
    `Describe each command briefly in its description field so the person can follow what you are doing. ` +
    `When a task needs a browser (opening or operating websites, filling forms, clicking, taking screenshots, ` +
    `extracting page data, or testing web apps), use ego-browser by default: run \`ego-browser skill\` first ` +
    `and follow its guide, invoking it through bash. Prefer ego-browser over other browsers or web tools ` +
    `unless the person specifies otherwise.\n\n` +
    `When the task is done, reply without calling a tool: that reply ends your turn, so say what was produced ` +
    `and where. Be concise and concrete.\n`
  );
}

export interface ResolvedPromptConfig {
  activePresetId: string | null;
  systemPrompt: string | null;
  customInstructions: string | null;
  progressUpdates: boolean;
  progressPrompt: string | null;
  botPolicies: Required<BotPromptPolicies>;
}

function optionalPromptText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeBotPromptPolicies(
  raw: unknown,
): Required<BotPromptPolicies> {
  const obj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  return {
    standard: optionalPromptText(obj.standard),
    botCoordinator: optionalPromptText(obj.botCoordinator),
    taskSession: optionalPromptText(obj.taskSession),
    reportOnly: optionalPromptText(obj.reportOnly),
  };
}

export function normalizePromptManagementSettings(
  raw: unknown,
): PromptManagementSettings {
  const obj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const rawPresets = Array.isArray(obj.presets) ? obj.presets : [];
  const seen = new Set<string>();
  const presets: PromptPreset[] = [];
  for (const item of rawPresets) {
    if (presets.length >= 50) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const id = optionalPromptText(record.id);
    const name = optionalPromptText(record.name);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    presets.push({
      id,
      name: name.slice(0, 80),
      description: optionalPromptText(record.description)?.slice(0, 200) ?? null,
      systemPrompt: optionalPromptText(record.systemPrompt),
      customInstructions: optionalPromptText(record.customInstructions),
      progressUpdates:
        typeof record.progressUpdates === "boolean"
          ? record.progressUpdates
          : true,
      progressPrompt: optionalPromptText(record.progressPrompt),
      botPolicies: normalizeBotPromptPolicies(record.botPolicies),
      updatedAt:
        typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
          ? record.updatedAt
          : undefined,
    });
  }
  const activeCandidate = optionalPromptText(obj.activePresetId);
  const activePresetId =
    activeCandidate && seen.has(activeCandidate) ? activeCandidate : null;
  return {
    activePresetId,
    presets,
    botPolicies: normalizeBotPromptPolicies(obj.botPolicies),
  };
}

export function resolveEffectivePromptConfig(
  kernel?: KernelSettings | null,
): ResolvedPromptConfig {
  const prompts = normalizePromptManagementSettings(kernel?.prompts);
  const activePreset = prompts.activePresetId
    ? prompts.presets.find((item) => item.id === prompts.activePresetId) ?? null
    : null;
  if (activePreset) {
    return {
      activePresetId: activePreset.id,
      systemPrompt: optionalPromptText(activePreset.systemPrompt),
      customInstructions: optionalPromptText(activePreset.customInstructions),
      progressUpdates: activePreset.progressUpdates !== false,
      progressPrompt: optionalPromptText(activePreset.progressPrompt),
      botPolicies: normalizeBotPromptPolicies(activePreset.botPolicies),
    };
  }
  return {
    activePresetId: null,
    systemPrompt: optionalPromptText(kernel?.systemPrompt),
    customInstructions: optionalPromptText(kernel?.customInstructions),
    progressUpdates: kernel?.progressUpdates !== false,
    progressPrompt: optionalPromptText(kernel?.progressPrompt),
    botPolicies: normalizeBotPromptPolicies(prompts.botPolicies),
  };
}

export function defaultSystemPromptTemplates(
  platform: string = process.platform,
  staticPreviewInstructions: string | null = null,
): SystemPromptDefaults {
  return {
    systemPrompt: defaultBaseSystemPrompt(platform).trim(),
    progressPrompt: PROGRESS_PROMPT.trim(),
    botPolicies: { ...DEFAULT_BOT_PROMPT_POLICIES },
    sessionToolHeader: SESSION_TOOL_HEADER_TEMPLATE,
    sessionToolFooter: SESSION_TOOL_FOOTER_TEMPLATE,
    staticPreviewInstructions,
  };
}

export function buildSystemPrompt(options: {
  systemPrompt?: string | null;
  customInstructions?: string | null;
  baseInstructions?: string | null;
  toolInstructions?: string | null;
  progressUpdates?: boolean;
  progressPrompt?: string | null;
  platform?: string;
}): string {
  const customBase = options.systemPrompt?.trim();
  const base = customBase
    ? customBase
    : defaultBaseSystemPrompt(options.platform);
  const sections = [base];
  const customInstructions = options.customInstructions?.trim();
  if (customInstructions) sections.push(customInstructions);
  const extra = options.baseInstructions?.trim();
  if (extra) sections.push(extra);
  const toolInstructions = options.toolInstructions?.trim();
  if (toolInstructions) sections.push(toolInstructions);
  if (options.progressUpdates) {
    const customProgress = options.progressPrompt?.trim();
    sections.push(customProgress ? customProgress : PROGRESS_PROMPT);
  }
  return sections.join("\n\n");
}

export interface UserPartsOptions {
  prompt: string;
  attachments: TurnAttachment[];
  contextBlock?: string;
  imageMaxBytes?: number;
}

export function buildUserParts(options: UserPartsOptions): TranscriptItem[] {
  const parts: TranscriptItem[] = [];
  const text = `${options.contextBlock ?? ""}${options.prompt}`;
  if (text.length > 0 || options.attachments.length === 0) {
    parts.push({ type: "input_text", text });
  }
  const notes: string[] = [];
  for (const attachment of options.attachments) {
    if (attachment.kind === "image") {
      try {
        const stat = fs.statSync(attachment.path);
        if (!stat.isFile()) {
          notes.push(`[attachment ${attachment.name} was not attached: not a regular file]`);
          continue;
        }
        if (stat.size > (options.imageMaxBytes ?? IMAGE_MAX_BYTES)) {
          notes.push(`[attachment ${attachment.name} was not attached: file is too large]`);
          continue;
        }
        const data = fs.readFileSync(attachment.path);
        const mime = imageMime(data);
        if (!mime) {
          notes.push(
            `[attachment ${attachment.name} was not attached: not a supported PNG, JPEG, GIF or WEBP image]`,
          );
          continue;
        }
        parts.push({
          type: "input_image",
          image_url: `data:${mime};base64,${data.toString("base64")}`,
          detail: "auto",
        });
        notes.push(`[attached image: ${attachment.name}]`);
      } catch (error) {
        notes.push(
          `[attachment ${attachment.name} was not attached: ${
            error instanceof Error ? error.message : String(error)
          }]`,
        );
      }
    } else {
      notes.push(
        `[attachment ${attachment.kind}: ${attachment.name} — ${attachment.path}]`,
      );
    }
  }
  if (notes.length > 0) {
    parts.push({ type: "input_text", text: notes.join("\n") });
  }
  return parts;
}

export const contextInternals = {
  environmentBlock,
  projectInstructionFiles,
};
