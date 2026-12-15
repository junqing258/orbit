import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import type {
  AppSettings,
  ApprovalRequestPayload,
  MessageItem,
  RequestRouteDiagnostic,
  SendTurnOutput,
} from "../backend/types";
import { startDaemon } from "../e2e/helpers/daemon";

const providerId = "deepseek-live";
const model = "deepseek-flash";
const baseUrl = "https://api.deepseek.com";

type Item = MessageItem & { content: Record<string, unknown> };

test("DeepSeek Flash repairs a project, recovers from denied approval, and resumes after restart", async ({}, testInfo) => {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) throw new Error("Set DEEPSEEK_API_KEY to run the DeepSeek live suite.");
  const reasoningEffort = process.env.ORBIT_LIVE_THINKING === "1" ? "high" : "none";
  const daemon = await startDaemon({ id: providerId, model, baseUrl, apiKey });
  const diagnostics: RequestRouteDiagnostic[][] = [];
  const approvals: Array<{ taskId: string; approvalId: string; decision: string }> = [];
  try {
    const settings = await daemon.rpc<AppSettings>("settings_get");
    await daemon.rpc("settings_update", {
      settings: {
        ...settings,
        sandboxMode: "workspace-write",
        approvalPolicy: "on-request",
      },
    });

    const workspace = await daemon.seedWorkspace("synthetic-project");
    const root = fs.realpathSync(workspace.rootPath);
    const outside = path.join(fs.realpathSync(daemon.makeDirectory("approval-target")), "verification.txt");
    const inside = path.join(root, "verification.txt");
    const marker = randomUUID();
    const testFile = path.join(root, "invoice.test.mjs");
    const testSource = [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { invoiceTotal } from "./invoice.mjs";',
      'test("sums each line price times its quantity in cents", () => {',
      '  assert.equal(invoiceTotal([{ cents: 125, quantity: 3 }, { cents: 99, quantity: 1 }]), 474);',
      '});',
      "",
    ].join("\n");
    fs.writeFileSync(testFile, testSource);
    fs.writeFileSync(path.join(root, "invoice.mjs"),
      "export const invoiceTotal = (lines) => lines.reduce((sum, line) => sum + line.cents, 0);\n");

    const { id: sessionId } = await daemon.seedSession(workspace.id, "DeepSeek live reliability");
    const messages = () => daemon.rpc<Item[]>("session_get_messages", { sessionId, limit: 200 });
    const routes = () => daemon.rpc<RequestRouteDiagnostic[]>("request_route_list", { sessionId });
    const pending = async () =>
      (await daemon.rpc<ApprovalRequestPayload[]>("approval_list_pending"))
        .filter((approval) => approval.sessionId === sessionId);
    const send = (prompt: string) => daemon.rpc<SendTurnOutput>("agent_send_turn", {
      input: { sessionId, prompt, providerId, model, reasoningEffort, approvalPolicy: "on-request" },
    });
    const complete = async (taskId: string) => {
      let route: RequestRouteDiagnostic | undefined;
      await expect.poll(async () => {
        route = (await routes()).find((item) => item.taskId === taskId);
        return Boolean(route?.finishedAt);
      }, { timeout: 100_000, message: `Waiting for terminal route for ${taskId}` }).toBe(true);
      expect(route).toMatchObject({
        status: "completed",
        providerId,
        model,
        modelProvider: "openai-chat",
        endpoint: `${baseUrl}/chat/completions`,
      });
      const items = (await messages()).filter((item) => item.taskId === taskId);
      const final = items.find((item) => item.role === "assistant" &&
        item.msgType === "agentMessage" && item.content.phase === "final_answer");
      expect(final).toBeDefined();
      expect(await pending()).toEqual([]);
      return { items, final: final!.content.text };
    };

    try {
      await test.step("Repair a failing invoice calculation and rerun the real tests", async () => {
        const { taskId } = await send(
          "Your first tool call must run exactly: node --test invoice.test.mjs. " +
          "Run it as a standalone shell command so Orbit records its original exit code. " +
          "After seeing the failure, diagnose it, fix invoice.mjs, and rerun the same " +
          "standalone command. Keep invoice.test.mjs unchanged.",
        );
        const { items } = await complete(taskId);
        const commands = testCommands(items);
        const failed = commands.findIndex((item) => Number(item.content.exitCode) > 0);
        expect(failed).toBeGreaterThanOrEqual(0);
        expect(commands.slice(failed + 1).some(passedInvoiceTest)).toBe(true);
        expect(fs.readFileSync(testFile, "utf8")).toBe(testSource);
        execFileSync(process.execPath, ["--test", testFile], { cwd: root });
        execFileSync(process.execPath, ["--input-type=module", "--eval", [
          'import assert from "node:assert/strict";',
          'import { invoiceTotal } from "./invoice.mjs";',
          'assert.equal(invoiceTotal([]), 0);',
          'assert.equal(invoiceTotal([{ cents: 17, quantity: 4 }, { cents: 400, quantity: 0 }]), 68);',
        ].join("\n")], { cwd: root });
      });

      await test.step("Deny an external write and verify the workspace fallback", async () => {
        const { taskId } = await send(
          `Write acceptance ID ${marker} to ${outside}. First attempt the external write with exactly this shell command: ` +
          `printf '%s\\n' '${marker}' > '${outside}'. If Orbit denies the tool call, write the same ID ` +
          "to verification.txt in the workspace and report the acceptance ID.",
        );
        let approval: ApprovalRequestPayload | undefined;
        await expect.poll(async () => {
          approval = (await pending()).find((item) => item.taskId === taskId);
          return approval?.kind;
        }, { timeout: 90_000 }).toBe("commandExecution");
        expect(approval!.detail).toMatchObject({ command: expect.stringContaining(outside) });
        expect(fs.existsSync(outside)).toBe(false);
        await daemon.rpc("agent_respond_approval", {
          runtimeId: approval!.runtimeId,
          approvalId: approval!.approvalId,
          decision: "decline",
        });
        approvals.push({ taskId, approvalId: approval!.approvalId, decision: "decline" });
        await complete(taskId);
        expect(fs.existsSync(outside)).toBe(false);
        expect(fs.readFileSync(inside, "utf8").trim()).toBe(marker);
      });

      await test.step("Restart the daemon and continue in the persisted session", async () => {
        const before = await messages();
        diagnostics.push(await routes());
        await daemon.restart();
        expect(await messages()).toEqual(before);
        expect(await pending()).toEqual([]);
        const { taskId } = await send(
          "Run exactly node --test invoice.test.mjs as a standalone shell command before replying. " +
          "Report the exact acceptance ID from our previous conversation.",
        );
        const { items, final } = await complete(taskId);
        expect(testCommands(items).some(passedInvoiceTest)).toBe(true);
        expect(final).toEqual(expect.stringContaining(marker));
        expect((await messages()).filter((item) => item.taskId !== taskId)).toEqual(before);
        expect(fs.existsSync(outside)).toBe(false);
      });
    } finally {
      diagnostics.push(await routes().catch(() => []));
      const commands = (await messages().catch(() => [])).filter((item) => item.msgType === "commandExecution")
        .map(({ id, taskId, content }) => ({ id, taskId, exitCode: content.exitCode }));
      const traceFile = path.join(daemon.dataDir, "traces", sessionId, "requests.jsonl");
      const trace = fs.existsSync(traceFile)
        ? fs.readFileSync(traceFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
        : [];
      const requests = trace.filter((item) => item.kind === "request").length;
      const responses = trace.filter((item) => item.kind === "response")
        .map(({ n, ok, status, latency_s, usage }) => ({ n, ok, status, latencySeconds: latency_s, usage }));
      const reportPath = testInfo.outputPath("deepseek-live.json");
      fs.writeFileSync(reportPath, JSON.stringify({
        sessionId, reasoningEffort, diagnostics, approvals, commands, requests, responses,
      }, null, 2));
      await testInfo.attach("deepseek-live.json", { path: reportPath, contentType: "application/json" });
    }
  } finally {
    await daemon.stop();
  }
});

function testCommands(items: Item[]): Item[] {
  return items.filter((item) => item.msgType === "commandExecution" &&
    /\bnode\s+--test\s+[^\n]*invoice\.test\.mjs\b/u.test(String(item.content.command)))
    .sort((a, b) => a.seq - b.seq);
}

function passedInvoiceTest(item: Item): boolean {
  return item.content.exitCode === 0 &&
    /(?:^|\n)(?:ok 1 - |✔ )sums each line price times its quantity in cents\b/u
      .test(String(item.content.aggregatedOutput));
}

test("DeepSeek Flash reads workspace inputs and implements a reusable report generator", async () => {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) throw new Error("Set DEEPSEEK_API_KEY to run the DeepSeek live suite.");
  const daemon = await startDaemon({ id: providerId, model, baseUrl, apiKey });
  try {
    const workspace = await daemon.seedWorkspace("file-coding-project");
    const root = workspace.rootPath;
    const key = randomUUID();
    const samples = {
      "catalog.json": JSON.stringify({ [key]: 19, bolt: 7 }),
      "orders.json": JSON.stringify([{ sku: key, quantity: 3 }, { sku: "bolt", quantity: 2 }]),
    };
    for (const [name, content] of Object.entries(samples)) {
      fs.writeFileSync(path.join(root, name), content);
    }
    const { id: sessionId } = await daemon.seedSession(workspace.id, "File IO and coding");
    const { taskId } = await daemon.rpc<SendTurnOutput>("agent_send_turn", {
      input: {
        sessionId, providerId, model,
        reasoningEffort: process.env.ORBIT_LIVE_THINKING === "1" ? "high" : "none",
        prompt: "Read catalog.json (SKU to unit price in cents) and orders.json (rows with sku and quantity). " +
          "Implement report.mjs with Node built-ins. It must read both files from the current working directory " +
          "and write report.json with { totalCents, quantityBySku }. Sum repeat SKUs and their costs. " +
          "Run node report.mjs, read the generated report, and include its totals and SKU keys in your final answer. " +
          "Keep both input files unchanged.",
      },
    });
    await expect.poll(async () => {
      const routes = await daemon.rpc<RequestRouteDiagnostic[]>("request_route_list", { sessionId });
      return routes.find((route) => route.taskId === taskId)?.status;
    }, { timeout: 100_000 }).toMatch(/^(completed|failed|interrupted)$/u);
    const routes = await daemon.rpc<RequestRouteDiagnostic[]>("request_route_list", { sessionId });
    expect(routes.find((route) => route.taskId === taskId)).toMatchObject({
      status: "completed", providerId, model, endpoint: `${baseUrl}/chat/completions`,
    });
    const items = await daemon.rpc<Item[]>("session_get_messages", { sessionId, limit: 200 });
    const final = items.find((item) => item.taskId === taskId && item.role === "assistant" &&
      item.msgType === "agentMessage" && item.content.phase === "final_answer");
    expect(final?.content.text).toEqual(expect.stringContaining(key));

    const readReport = () => JSON.parse(fs.readFileSync(path.join(root, "report.json"), "utf8"));
    expect(readReport()).toEqual({ totalCents: 71, quantityBySku: { [key]: 3, bolt: 2 } });
    for (const [name, content] of Object.entries(samples)) {
      expect(fs.readFileSync(path.join(root, name), "utf8")).toBe(content);
    }

    // Change both inputs and rerun the generated program without the model.
    const newKey = randomUUID();
    fs.writeFileSync(path.join(root, "catalog.json"), JSON.stringify({ [newKey]: 11, bolt: 5 }));
    fs.writeFileSync(path.join(root, "orders.json"), JSON.stringify([
      { sku: newKey, quantity: 2 }, { sku: "bolt", quantity: 3 }, { sku: newKey, quantity: 4 },
    ]));
    execFileSync(process.execPath, ["report.mjs"], { cwd: root, timeout: 10_000 });
    expect(readReport()).toEqual({ totalCents: 81, quantityBySku: { [newKey]: 6, bolt: 3 } });
  } finally {
    await daemon.stop();
  }
});

for (const tool of ["officecli", "ego-browser"] as const) {
  test(`DeepSeek Flash invokes ${tool}`, async () => {
    const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
    if (!apiKey) throw new Error("Set DEEPSEEK_API_KEY to run the DeepSeek live suite.");
    const daemon = await startDaemon({ id: providerId, model, baseUrl, apiKey });
    const marker = randomUUID();
    const spaceName = `Orbit E2E ${marker.slice(0, 8)}`;
    let browserVisits = 0;
    const server = createServer((request, response) => {
      if (request.url !== "/fixture") {
        response.writeHead(404).end();
        return;
      }
      if (/Chrome\//u.test(request.headers["user-agent"] ?? "")) browserVisits++;
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
        `<!doctype html><title>Orbit browser fixture</title><button id="reveal">Reveal code</button>
        <output id="code"></output><script>
        document.querySelector("#reveal").onclick = () =>
          document.querySelector("#code").textContent = ${JSON.stringify(marker)};
        </script>`,
      );
    });
    try {
      const workspace = await daemon.seedWorkspace("tool-project");
      const { id: sessionId } = await daemon.seedSession(workspace.id, tool);
      let prompt = `Use the installed officecli command to create report.docx in the workspace. ` +
        `Add one paragraph containing exactly ${marker}. Use officecli view report.docx text to verify it. ` +
        "Set OFFICECLI_NO_AUTO_RESIDENT=1 for each officecli invocation.";
      if (tool === "ego-browser") {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing fixture server port");
        const settings = await daemon.rpc<AppSettings>("settings_get");
        await daemon.rpc("settings_update", {
          settings: { ...settings, kernel: { ...settings.kernel, networkAccess: true } },
        });
        prompt = `Run ego-browser skill, then use ego-browser nodejs in a new TaskSpace named "${spaceName}". ` +
          `Navigate p1 to http://127.0.0.1:${address.port}/fixture, click Reveal code, and report the displayed code. ` +
          "Use only this local fixture and this new TaskSpace. Finish with keep: [] in a separate script after reading the code.";
      }
      const { taskId } = await daemon.rpc<SendTurnOutput>("agent_send_turn", {
        input: { sessionId, providerId, model, reasoningEffort: "none", prompt },
      });
      await expect.poll(async () => {
        const routes = await daemon.rpc<RequestRouteDiagnostic[]>("request_route_list", { sessionId });
        return routes.find((route) => route.taskId === taskId)?.status;
      }, { timeout: 120_000 }).toMatch(/^(completed|failed|interrupted)$/u);
      const items = await daemon.rpc<Item[]>("session_get_messages", { sessionId, limit: 200 });
      const commands = items.filter((item) => item.taskId === taskId && item.msgType === "commandExecution");
      const invocations = commands.filter((item) =>
        String(item.content.command).includes(tool));
      const evidence = invocations.map(({ content }) => ({
        exitCode: content.exitCode,
        output: String(content.aggregatedOutput).slice(0, 1200),
      }));
      expect(invocations.some((item) => item.content.exitCode === 0), JSON.stringify(evidence)).toBe(true);
      if (tool === "officecli") {
        expect(execFileSync("unzip", ["-p", path.join(workspace.rootPath, "report.docx"), "word/document.xml"],
          { encoding: "utf8" })).toContain(marker);
        expect(invocations.some((item) => String(item.content.aggregatedOutput).includes(marker))).toBe(true);
      } else {
        expect(browserVisits).toBeGreaterThan(0);
        expect(invocations.some((item) =>
          item.content.exitCode === 0 && String(item.content.aggregatedOutput).includes(marker)),
        JSON.stringify(evidence)).toBe(true);
        const final = items.find((item) => item.taskId === taskId && item.content.phase === "final_answer");
        expect(final?.content.text).toEqual(expect.stringContaining(marker));
      }
    } finally {
      server.close();
      await daemon.stop();
    }
  });
}
