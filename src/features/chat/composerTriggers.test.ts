import { describe, expect, it } from "vitest";
import {
  detectComposerTrigger,
  replaceTriggerRange,
  triggerKey,
} from "./composerTriggers";

describe("composerTriggers", () => {
  it("detects leading slash commands and ignores mid-text paths", () => {
    expect(detectComposerTrigger("/", 1)).toEqual({
      kind: "slash",
      start: 0,
      end: 1,
      query: "",
    });
    expect(detectComposerTrigger("  /rev", 6)).toEqual({
      kind: "slash",
      start: 2,
      end: 6,
      query: "rev",
    });
    expect(detectComposerTrigger("check src/App.tsx", 17)).toBeNull();
    expect(detectComposerTrigger("hello\n/review", 13)).toBeNull();
  });

  it("detects slash-arg completions only for parameterized commands", () => {
    expect(detectComposerTrigger("/model gpt-5", 12)).toEqual({
      kind: "slash-arg",
      start: 0,
      argStart: 7,
      end: 12,
      command: "model",
      query: "gpt-5",
    });
    expect(detectComposerTrigger("/effort ", 8)).toEqual({
      kind: "slash-arg",
      start: 0,
      argStart: 8,
      end: 8,
      command: "effort",
      query: "",
    });
    expect(detectComposerTrigger("/review security", 16)).toBeNull();
  });

  it("detects @ mentions at start or after whitespace/punctuation and ignores emails", () => {
    expect(detectComposerTrigger("@", 1)).toEqual({
      kind: "mention",
      start: 0,
      end: 1,
      query: "",
    });
    expect(detectComposerTrigger("请检查 @src/App", 12)).toEqual({
      kind: "mention",
      start: 4,
      end: 12,
      query: "src/App",
    });
    expect(detectComposerTrigger("检查（@README", 10)).toEqual({
      kind: "mention",
      start: 3,
      end: 10,
      query: "README",
    });
    expect(detectComposerTrigger("contact dev@example.com", 23)).toBeNull();
  });

  it("lets inline @ mention take precedence inside a slash command invocation", () => {
    expect(detectComposerTrigger("/review @src/Chat", 17)).toEqual({
      kind: "mention",
      start: 8,
      end: 17,
      query: "src/Chat",
    });
  });

  it("replaces trigger ranges cleanly and computes stable trigger keys", () => {
    const replaced = replaceTriggerRange("查看 @App 里的状态", 3, 7, "@src/App.tsx ");
    expect(replaced).toEqual({
      nextText: "查看 @src/App.tsx  里的状态",
      nextCaret: 16,
    });
    expect(
      triggerKey(detectComposerTrigger("/model gpt", 10)),
    ).toBe("slash-arg:0:model");
    expect(triggerKey(detectComposerTrigger("hi @foo", 7))).toBe("mention:3");
  });
});
