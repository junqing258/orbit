export type ComposerTrigger =
  | {
      kind: "slash";
      /** Index of `/` in the input string. */
      start: number;
      /** Caret index (exclusive). */
      end: number;
      /** Typed command query after `/`. */
      query: string;
    }
  | {
      kind: "slash-arg";
      /** Index of `/` in the input string. */
      start: number;
      /** Start index of the argument segment. */
      argStart: number;
      /** Caret index (exclusive). */
      end: number;
      /** Command name without leading `/`. */
      command: string;
      /** Typed argument text after `/command `. */
      query: string;
    }
  | {
      kind: "mention";
      /** Index of `@` in the input string. */
      start: number;
      /** Caret index (exclusive). */
      end: number;
      /** Typed mention query after `@`. */
      query: string;
    };

const SLASH_ARG_COMMANDS = new Set([
  "model",
  "effort",
  "approval",
  "sandbox",
  "theme",
]);

const MENTION_PREFIX_RE = /(?:^|[\s([{"'，。！？；：、（【「《])@([^\s@]*)$/;

/**
 * Detects an active `/command`, `/command arg`, or `@mention` trigger at the current caret offset.
 *
 * - `/` only activates at the start of the prompt (ignoring leading spaces/tabs).
 * - `@` activates at the start of the prompt or after whitespace/punctuation, so email
 *   addresses like `dev@example.com` do not open the mention picker.
 * - If both a leading `/cmd ` and an inline `@file` exist (e.g. `/review @src/App`),
 *   the active token right before the caret (`@mention`) takes precedence.
 */
export function detectComposerTrigger(
  text: string,
  caret: number,
): ComposerTrigger | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);

  // 1. Check inline `@` right before caret first so `/review @src/` still offers file completion
  const mentionMatch = MENTION_PREFIX_RE.exec(before);
  if (mentionMatch) {
    const query = mentionMatch[1] ?? "";
    const atStart = safeCaret - query.length - 1;
    return {
      kind: "mention",
      start: atStart,
      end: safeCaret,
      query,
    };
  }

  // 2. Check leading `/command` (single-line, no whitespace after `/`)
  const slashMatch = /^([ \t]*)\/([^\s]*)$/.exec(before);
  if (slashMatch) {
    const leading = slashMatch[1] ?? "";
    const query = slashMatch[2] ?? "";
    return {
      kind: "slash",
      start: leading.length,
      end: safeCaret,
      query,
    };
  }

  // 3. Check leading `/command <arg>` for commands that expose discrete option completions
  const slashArgMatch = /^([ \t]*)\/([a-zA-Z0-9_:-]+)([ \t]+)([^\n]*)$/.exec(
    before,
  );
  if (slashArgMatch) {
    const leading = slashArgMatch[1] ?? "";
    const command = (slashArgMatch[2] ?? "").toLowerCase();
    const spaces = slashArgMatch[3] ?? "";
    const query = slashArgMatch[4] ?? "";
    if (SLASH_ARG_COMMANDS.has(command)) {
      const start = leading.length;
      const argStart = start + 1 + command.length + spaces.length;
      return {
        kind: "slash-arg",
        start,
        argStart,
        end: safeCaret,
        command,
        query,
      };
    }
  }

  return null;
}

export function triggerKey(trigger: ComposerTrigger | null): string | null {
  if (!trigger) return null;
  if (trigger.kind === "slash-arg") {
    return `slash-arg:${trigger.start}:${trigger.command}`;
  }
  return `${trigger.kind}:${trigger.start}`;
}

export function replaceTriggerRange(
  text: string,
  start: number,
  end: number,
  replacement: string,
): { nextText: string; nextCaret: number } {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const nextText = `${before}${replacement}${after}`;
  return {
    nextText,
    nextCaret: before.length + replacement.length,
  };
}
