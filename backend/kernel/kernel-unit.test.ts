import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  COMPACTION_PREFIX,
  COMPACTION_SUFFIX,
  compactionSettings,
  estimateTokens,
  fingerprint,
  isOverflow,
  prepareCompaction,
  summaryPrompt,
  validateCompactionConfig,
} from "./compaction";
import {
  AnthropicProvider,
  ChatProvider,
  ResponsesProvider,
} from "./providers";
import {
  chatToResponses,
  convert,
  responsesToChat,
  toAnthropic,
  toResponses,
} from "./providers/convert";
import { StreamFailure, checkJsonReply, imageMime } from "./providers/base";
import { parseAnthropicModel } from "./providers/anthropic";
import {
  ModelError,
  errorDetail,
  extractErrorCode,
  failureText,
  imageInputError,
  isOverflowError,
  retryDelayMs,
} from "./retry";
import {
  buildSystemPrompt,
  defaultSystemPromptTemplates,
  resolveEffectivePromptConfig,
} from "./context";
import { sessionToolInstructions } from "../bot/tools-spec";
import { TranscriptStore, defaultMeta, NO_RESULT } from "./transcript";
import type { ProviderHost, TranscriptItem } from "./types";

const roots: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("transcript store", () => {
  it("writes atomically, keeps last_good and rejects external modification", () => {
    const dir = tempDir("orbit-transcript-");
    const store = new TranscriptStore(dir, "s1");
    store.ensureDirs();
    const meta = defaultMeta("s1");
    const items: TranscriptItem[] = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
    ];
    store.save(items, meta, { good: true });
    expect(store.load().items).toEqual(items);
    expect(fs.statSync(store.transcriptPath).mode & 0o777).toBe(0o600);
    // A rejected update cannot overwrite an externally modified transcript.
    fs.writeFileSync(store.transcriptPath, '{"items":[],"edit":true}\n');
    expect(() => store.save([], meta)).toThrow("外部修改");
    expect(fs.readFileSync(store.transcriptPath, "utf8")).toContain('"edit":true');
    // last_good remains the previous accepted snapshot.
    const restored = store.restoreLastGood(meta);
    expect(restored).toEqual(items);
  });

  it("archives generations with checksums and slices fork sources", () => {
    const dir = tempDir("orbit-transcript-gen-");
    const store = new TranscriptStore(dir, "s2");
    store.ensureDirs();
    const meta = defaultMeta("s2");
    const items: TranscriptItem[] = Array.from({ length: 4 }, (_, index) => ({
      type: "message",
      role: index % 2 === 0 ? "user" : "assistant",
      content: [{ type: "input_text", text: `m${index}` }],
    }));
    store.save(items, meta, { good: true });
    store.recordTurnBoundary(meta, "t1", 2);
    store.save(items.slice(0, 3), meta, { good: true });
    store.archiveGeneration(meta, items.slice(0, 3), "compaction", "openai-responses");
    store.save([{ ...items[0] }], meta, { good: true });
    store.recordTurnBoundary(meta, "t2", 1);
    store.saveMeta(meta);
    const source = TranscriptStore.readForkSource(store, "t1");
    expect(source.items).toHaveLength(2);
    expect(source.format).toBe("openai-responses");
    const manifest = meta.generations["1"];
    expect(manifest.sha).toBe(
      crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, manifest.file))).digest("hex"),
    );
    fs.writeFileSync(path.join(dir, manifest.file), '{"items":[]}');
    expect(() => TranscriptStore.readForkSource(store, "t1")).toThrow("校验失败");
    fs.rmSync(path.join(dir, manifest.file));
    expect(() => TranscriptStore.readForkSource(store, "t1")).toThrow("缺失");
    expect(() => TranscriptStore.readForkSource(store, "missing")).toThrow("分支边界");
    const current = TranscriptStore.readForkSource(store, "t2");
    expect(current.items).toHaveLength(1);
    expect(current.format).toBe("openai-responses");
  });
});

describe("provider conversion and recovery", () => {
  const responsesItems: TranscriptItem[] = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "look" }] },
    {
      type: "reasoning",
      id: "rs",
      summary: [{ type: "summary_text", text: "think" }],
      encrypted_content: "enc",
    },
    {
      type: "function_call",
      id: "fc",
      call_id: "call|invalid/id with spaces and a very long suffix that exceeds sixty four characters!!",
      name: "bash",
      arguments: JSON.stringify({ command: "ls", description: "List" }),
    },
    {
      type: "function_call_output",
      call_id: "call|invalid/id with spaces and a very long suffix that exceeds sixty four characters!!",
      output: "out",
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "done" }],
    },
  ];

  it("converts responses -> anthropic -> responses without leaking reasoning or invalid tool ids", () => {
    const anthropic = toAnthropic(responsesItems);
    expect(JSON.stringify(anthropic)).not.toContain("encrypted_content");
    const toolUse = anthropic
      .flatMap((item) => (Array.isArray(item.content) ? (item.content as TranscriptItem[]) : []))
      .find((block) => block.type === "tool_use");
    expect(toolUse).toBeTruthy();
    const id = String(toolUse!.id);
    expect(id.length).toBeLessThanOrEqual(64);
    expect(/^[a-zA-Z0-9_-]+$/u.test(id)).toBe(true);
    const imageItem = toAnthropic([
      {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_image",
            image_url: "data:image/png;base64,iVBORw0KGgo=",
          },
        ],
      },
    ]);
    expect(JSON.stringify(imageItem)).toContain('"type":"image"');
    const back = toResponses(anthropic);
    const call = back.find((item) => item.type === "function_call");
    expect(call).toBeTruthy();
    expect(call!.name).toBe("bash");
    const output = back.find((item) => item.type === "function_call_output");
    expect(output?.output).toBe("out");
    expect(back.some((item) => item.type === "reasoning")).toBe(false);
  });

  it("converts responses <-> chat and rejects unknown formats", () => {
    const chat = responsesToChat(responsesItems);
    const tool = chat.find((item) => item.role === "tool");
    expect(tool?.tool_call_id).toBe(responsesItems[2].call_id);
    const assistantTools = chat.find((item) => item.role === "assistant" && item.tool_calls);
    expect(assistantTools).toBeTruthy();
    const back = chatToResponses(chat);
    expect(back.some((item) => item.type === "function_call")).toBe(true);
    expect(back.some((item) => item.type === "function_call_output")).toBe(true);
    expect(JSON.stringify(back)).not.toContain("encrypted_content");
    expect(convert(responsesItems, "anthropic", "openai-chat")).toBeTruthy();
    expect(convert(responsesItems, "anthropic", "anthropic")).toBe(responsesItems);
    expect(
      convert(responsesItems, "bogus" as never, "anthropic"),
    ).toBeNull();
  });

  it("pairs orphan calls and strips poisoned content in every provider", () => {
    const responses = new ResponsesProvider();
    const chat = new ChatProvider();
    const anthropic = new AnthropicProvider();
    const rItems: TranscriptItem[] = [
      { type: "message", role: "user", content: [{ type: "input_image", image_url: "x" }] },
      { type: "function_call", call_id: "c1", name: "bash", arguments: "{}" },
      { type: "reasoning", encrypted_content: "enc" },
    ];
    expect(responses.pairCalls(rItems, NO_RESULT)).toBe(1);
    expect(rItems.some((item) => item.type === "function_call_output" && item.output === NO_RESULT)).toBe(true);
    expect(responses.stripImages(rItems)).toBe(1);
    expect(responses.stripReasoning(rItems)).toBe(1);

    const cItems: TranscriptItem[] = [
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }], reasoning_content: "think" },
    ];
    expect(chat.openCalls(cItems)).toEqual(["c1"]);
    expect(chat.pairCalls(cItems, NO_RESULT)).toBe(1);
    expect(cItems[1].role).toBe("tool");
    expect(chat.stripReasoning(cItems)).toBe(1);
    cItems.push({ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,x" } }] });
    expect(chat.stripImages(cItems)).toBe(1);

    const aItems: TranscriptItem[] = [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "x", signature: "sig" },
          { type: "tool_use", id: "t1", name: "bash", input: {} },
          { type: "text", text: "hi" },
        ],
      },
      { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "x" } }] },
    ];
    expect(anthropic.openCalls(aItems)).toEqual(["t1"]);
    expect(anthropic.pairCalls(aItems, NO_RESULT)).toBe(1);
    expect(anthropic.stripReasoning(aItems)).toBe(1);
    expect(anthropic.stripImages(aItems)).toBe(1);
  });

  it("emits protocol-appropriate tool schema shapes", () => {
    const spec = {
      name: "bash",
      description: "Run",
      parameters: { type: "object", properties: { command: { type: "string" } } },
    };
    const responsesTools = new ResponsesProvider().tools?.([spec]) as Record<string, unknown>[];
    expect(responsesTools[0]).toMatchObject({
      type: "function",
      name: "bash",
      parameters: spec.parameters,
    });
    const chatTools = new ChatProvider().tools?.([spec]) as Record<string, unknown>[];
    expect((chatTools[0].function as Record<string, unknown>).parameters).toEqual(spec.parameters);
    const anthropicTools = new AnthropicProvider().tools?.([spec]) as Record<string, unknown>[];
    expect(anthropicTools[0].input_schema).toEqual(spec.parameters);
  });

  it("sniffs image MIME and classifies stream/json failures", () => {
    expect(imageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(imageMime(Buffer.from("not an image"))).toBe("");
    expect(() =>
      checkJsonReply({ error: { code: "bad", message: "no" } }, () => true),
    ).toThrow(StreamFailure);
    expect(() => checkJsonReply({ status: "incomplete" }, () => false)).toThrow(
      "unfinished",
    );
  });

  it("normalizes Claude Code model suffixes and maps 1M context to a beta header", () => {
    expect(parseAnthropicModel("deepseek-flash[1M]")).toEqual({
      model: "deepseek-flash",
      contextWindow: 1_048_576,
    });
    expect(parseAnthropicModel("k3.1-pro[1m]")).toEqual({
      model: "k3.1-pro",
      contextWindow: 1_048_576,
    });
    const provider = new AnthropicProvider();
    const makeHost = (model: string) =>
      ({
        cfg: {
          model,
          api_base: "https://api.deepseek.com/anthropic",
          provider: "anthropic",
          workdir: process.cwd(),
          reasoning_effort: "medium",
        },
        items: [],
        prompt: "system",
        tools: [],
        request_ends: [],
      }) as unknown as ProviderHost;
    const thirdParty = makeHost("deepseek-flash[1M]");
    expect(provider.params(thirdParty).model).toBe("deepseek-flash");
    expect(provider.headers(thirdParty)["anthropic-beta"]).toBeUndefined();
    const claude = makeHost("claude-sonnet-4-5[1m]");
    expect(provider.params(claude).model).toBe("claude-sonnet-4-5");
    expect(provider.headers(claude)["anthropic-beta"]).toBe(
      "context-1m-2025-08-07",
    );
  });

  it("computes anthropic cache breakpoints within the 4-breakpoint limit", () => {
    const messages: TranscriptItem[] = Array.from({ length: 6 }, (_, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `m${index}` }],
    }));
    const points = AnthropicProvider.cachePoints([1, 2, 3, 4, 5], messages);
    expect(points.length).toBeLessThanOrEqual(3);
    expect(points).not.toContain(messages.length - 1);
    expect(points.length).toBeGreaterThan(0);
  });

  it("supports a minimal provider host for direct body inspection", () => {
    const host: ProviderHost = {
      cfg: {
        model: "mock",
        api_base: "https://example.test/v1",
        provider: "openai-chat",
        reasoning_effort: "high",
        request_extra: { temperature: 0.2, api_key: "nope", model: "override" },
        stream: true,
      },
      items: [
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "x", type: "function", function: { name: "bash", arguments: "{}" } }],
        },
      ],
      prompt: "sys",
      tools: [],
      meta: { session_id: "session-1" },
      request_ends: [],
      _check_cancel() {},
      _on_stream() {},
      sending() {},
    };
    const body = new ChatProvider().body(host);
    expect(body.model).toBe("mock");
    expect(body.temperature).toBe(0.2);
    expect("api_key" in body).toBe(false);
    expect((body.messages as TranscriptItem[])[1]).toMatchObject({ role: "assistant", content: "" });
  });
});

describe("compaction helpers", () => {
  it("validates settings and resolves model overrides", () => {
    expect(() => validateCompactionConfig("bad")).toThrow();
    expect(() => validateCompactionConfig({ enabled: "yes" })).toThrow();
    expect(() => validateCompactionConfig({ threshold_tokens: 0 })).toThrow();
    expect(() => validateCompactionConfig({ unknown: true })).toThrow();
    const resolved = compactionSettings({
      model: "m",
      api_base: "",
      provider: "openai-chat",
      compaction: {
        enabled: true,
        threshold_tokens: 100,
        model_overrides: { "openai-chat/m": { keep_recent_tokens: 5 } },
      },
    });
    expect(resolved).toMatchObject({
      enabled: true,
      threshold_tokens: 100,
      keep_recent_tokens: 5,
    });
  });

  it("only cuts at legal boundaries without splitting tool calls", () => {
    const items: TranscriptItem[] = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "task one" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "working" }] },
      { type: "function_call", call_id: "c1", name: "bash", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "ok" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "done one" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "task two" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "working two" }] },
    ];
    const keepRecent = estimateTokens(items[6]) + 1;
    const prepared = prepareCompaction(items, keepRecent);
    expect(prepared).toBeTruthy();
    expect(prepared!.cut).toBeGreaterThan(0);
    expect(prepared!.kept[0].role).toBe("user");
    // A small keep budget may split a turn, but never inside tool calls.
    const splitPrepared = prepareCompaction(items, 1);
    expect(splitPrepared).toBeTruthy();
    expect(splitPrepared!.cut).toBeGreaterThan(3);
    // Unclosed tool calls prevent compaction.
    const broken = items.filter((item) => item.type !== "function_call_output");
    expect(prepareCompaction(broken, 1)).toBeNull();
    // A previous summary is carried forward.
    const withSummary: TranscriptItem[] = [
      {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_text",
            text: `${COMPACTION_PREFIX}old${COMPACTION_SUFFIX}`,
          },
        ],
      },
      ...items,
    ];
    const next = prepareCompaction(withSummary, 1);
    expect(next?.previous).toBe("old");
    expect(summaryPrompt(items, "openai-responses")).toContain("<conversation>");
    expect(
      summaryPrompt(items, "anthropic", "prev", true),
    ).toContain("<previous-summary>");
    expect(estimateTokens("abcd")).toBeGreaterThan(0);
    expect(fingerprint({ b: 1, a: 2 })).toBe(fingerprint({ a: 2, b: 1 }));
  });

  it("classifies overflow and gateway errors", () => {
    expect(isOverflow({ status: 413, body: "" })).toBe(true);
    expect(
      isOverflow({ status: 400, body: '{"error":{"code":"context_length_exceeded"}}' }),
    ).toBe(true);
    expect(
      isOverflow({ status: 429, body: "rate limit exceeded context length" }),
    ).toBe(false);
    expect(isOverflowError({ status: 400, body: "prompt is too long" })).toBe(true);
    expect(imageInputError("invalid_image: could not decode")).toBe(true);
    expect(
      errorDetail(
        'litellm.APIError: {"error": {"message": "You have exceeded your monthly quota"}} model group failed',
      ),
    ).toContain("monthly quota");
    expect(extractErrorCode('{"error":{"code":"invalid_api_key"}}')).toBe("invalid_api_key");
    const error = new ModelError(400, '{"error":{"message":"bad input[0].content"}}');
    expect(error.rejectsTranscriptEdit()).toBe(true);
    expect(
      new ModelError(422, '{"detail":"messages[0].content missing field"}').rejectsTranscriptEdit(),
    ).toBe(true);
    expect(new ModelError(500, "boom").rejectsTranscriptEdit()).toBe(false);
    expect(retryDelayMs(0)).toBeGreaterThan(0);
    expect(
      failureText(new ModelError(401, '{"error":{"message":"denied"}}'), {
        api_base: "https://api.example.com",
        model: "m",
      }),
    ).toContain("API key");
  });
});

describe("system prompt", () => {
  it("defaults browser work to ego-browser", () => {
    const prompt = buildSystemPrompt({ platform: "darwin" });
    expect(prompt).toContain("ego-browser skill");
    expect(prompt).toContain("Prefer ego-browser");
  });

  it("supports custom base system prompt, custom instructions, and custom progress prompt", () => {
    const prompt = buildSystemPrompt({
      systemPrompt: "You are a concise Rust reviewer.",
      customInstructions: "Always answer in Chinese.",
      baseInstructions: "[Runtime Tool Policy]",
      progressUpdates: true,
      progressPrompt: "## Progress\nKeep updates short.",
      platform: "darwin",
    });
    expect(prompt).not.toContain("ego-browser skill");
    expect(prompt.indexOf("You are a concise Rust reviewer.")).toBe(0);
    expect(prompt.indexOf("Always answer in Chinese.")).toBeGreaterThan(
      prompt.indexOf("You are a concise Rust reviewer."),
    );
    expect(prompt.indexOf("[Runtime Tool Policy]")).toBeGreaterThan(
      prompt.indexOf("Always answer in Chinese."),
    );
    expect(prompt).toContain("## Progress\nKeep updates short.");
  });

  it("falls back to built-in defaults when custom prompts are blank and omits progress prompt when disabled", () => {
    const defaults = defaultSystemPromptTemplates("darwin");
    expect(defaults.systemPrompt).toContain("You are a coding agent working inside Orbit.");
    expect(defaults.progressPrompt).toContain("## Progress updates");

    const prompt = buildSystemPrompt({
      systemPrompt: "   \n  ",
      customInstructions: "  ",
      progressUpdates: false,
      progressPrompt: "Should not appear",
      platform: "darwin",
    });
    expect(prompt).toContain("You are a coding agent working inside Orbit.");
    expect(prompt).not.toContain("Should not appear");
    expect(prompt).not.toContain("## Progress updates");
  });

  it("resolves active preset over default kernel prompt config and applies bot policy overrides", () => {
    const resolvedFromPreset = resolveEffectivePromptConfig({
      systemPrompt: "Default override",
      progressUpdates: true,
      prompts: {
        activePresetId: "preset-review",
        presets: [
          {
            id: "preset-review",
            name: "代码审查",
            systemPrompt: "Preset base prompt",
            customInstructions: "Focus on regressions",
            progressUpdates: false,
            botPolicies: {
              botCoordinator: "Custom coordinator rule",
            },
          },
        ],
        botPolicies: {
          standard: "Default standard policy",
        },
      },
    });
    expect(resolvedFromPreset.activePresetId).toBe("preset-review");
    expect(resolvedFromPreset.systemPrompt).toBe("Preset base prompt");
    expect(resolvedFromPreset.customInstructions).toBe("Focus on regressions");
    expect(resolvedFromPreset.progressUpdates).toBe(false);
    expect(resolvedFromPreset.botPolicies.botCoordinator).toBe("Custom coordinator rule");
    expect(resolvedFromPreset.botPolicies.standard).toBeNull();

    const coordinatorInstructions = sessionToolInstructions(
      "sess-1",
      "ws-1",
      true,
      false,
      false,
      resolvedFromPreset.botPolicies,
    );
    expect(coordinatorInstructions).toContain("当前会话 ID：sess-1");
    expect(coordinatorInstructions).toContain("Custom coordinator rule");
    expect(coordinatorInstructions).toContain("工具失败时报告真实原因");

    const fallback = resolveEffectivePromptConfig({
      systemPrompt: "Default override",
      prompts: {
        activePresetId: "missing-id",
        presets: [],
        botPolicies: {
          standard: "Fallback standard policy",
        },
      },
    });
    expect(fallback.activePresetId).toBeNull();
    expect(fallback.systemPrompt).toBe("Default override");
    expect(fallback.botPolicies.standard).toBe("Fallback standard policy");
  });
});
