#!/usr/bin/env node
// Deterministic mock `codex` binary for integration and E2E tests.
//
// Supports:
//   mock-codex --version
//   mock-codex app-server --stdio, speaking newline-delimited JSON-RPC 2.0.
//
// Prompt markers: [APPROVAL], [SLOW], [CRASH], [ENV], [REPLY], [MARKDOWN],
// [DELAY], [ONE_MODEL_TURN].

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function writeMessageCompleted(threadId, turnId, itemId, text) {
  writeJson({
    jsonrpc: "2.0",
    method: "item/completed",
    params: {
      threadId,
      turnId,
      item: { id: itemId, type: "agentMessage", text },
    },
  });
}

function writerPath(threadId) {
  const dir = process.env.MOCK_WRITER_DIR;
  return dir ? path.join(dir, threadId) : null;
}

function acquireWriter(threadId) {
  const target = writerPath(threadId);
  if (!target) return true;
  const owner = String(process.pid);
  try {
    if (fs.readFileSync(target, "utf8") === owner) return true;
  } catch {
    // Missing file: try to create it below.
  }
  try {
    const handle = fs.openSync(target, "wx");
    fs.writeFileSync(handle, owner);
    fs.closeSync(handle);
    return true;
  } catch {
    return false;
  }
}

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("codex-cli 0.175.0-mock\n");
  process.exit(0);
}

let threadCounter = 0;
let turnCounter = 0;
let interrupted = false;
let approvalWaiter = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runTurn(id, params) {
  interrupted = false;
  const threadId = params.threadId ?? "thread-mock-1";
  turnCounter += 1;
  const turnId = `turn-mock-${process.pid}-${turnCounter}`;
  const prompt = params.input?.[0]?.text ?? "";
  if (
    prompt.includes("[ONE_MODEL_TURN]") &&
    turnCounter !== 1
  ) {
    process.stderr.write("normal chat must not run a classifier turn first\n");
    process.exit(2);
  }
  if (id !== undefined) {
    writeJson({
      jsonrpc: "2.0",
      id,
      result: { turn: { id: turnId } },
    });
  }
  if (prompt.includes("[CRASH]")) {
    process.exit(42);
  }
  const itemId = `item-${turnId}`;
  writeJson({
    jsonrpc: "2.0",
    method: "item/started",
    params: {
      threadId,
      turnId,
      item: { id: `user-${turnId}`, type: "userMessage", content: [] },
    },
  });

  if (prompt.includes("[ENV]")) {
    const base = process.env.OPENAI_BASE_URL ?? "";
    const keyLength = (process.env.OPENAI_API_KEY ?? "").length;
    const text = `base=${base};key_len=${keyLength}`;
    writeJson({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId, turnId, itemId, delta: text },
    });
    writeMessageCompleted(threadId, turnId, itemId, text);
    writeJson({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId, turnId, turn: { status: "completed" } },
    });
    return;
  }

  if (prompt.includes("[APPROVAL]")) {
    const command =
      prompt.split("[APPROVAL]")[1]?.trim() || "rm -rf ./tmp-cache";
    writeJson({
      jsonrpc: "2.0",
      id: 9001,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId,
        turnId,
        command,
        reason: "Need permission to run cleanup command",
      },
    });
    let decision = "timeout";
    const waiter = new Promise((resolve) => {
      approvalWaiter = resolve;
    });
    while (!interrupted) {
      const outcome = await Promise.race([
        waiter,
        sleep(100).then(() => null),
      ]);
      if (outcome !== null) {
        decision = outcome;
        break;
      }
    }
    if (interrupted) {
      writeJson({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId, turnId, turn: { status: "interrupted" } },
      });
      return;
    }
    const text = `approval=${decision}`;
    writeJson({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId, turnId, itemId, delta: text },
    });
    writeMessageCompleted(threadId, turnId, itemId, text);
    writeJson({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId, turnId, turn: { status: "completed" } },
    });
    return;
  }

  let fullText = "";
  if (prompt.includes("[SLOW]")) {
    for (let index = 0; index < 40; index += 1) {
      if (interrupted) {
        writeJson({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: { threadId, turnId, turn: { status: "interrupted" } },
        });
        return;
      }
      const chunk = `chunk-${index} `;
      fullText += chunk;
      writeJson({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId, turnId, itemId, delta: chunk },
      });
      await sleep(25);
    }
  } else if (prompt.includes("[REPLY]")) {
    fullText = prompt.split("[REPLY]")[1]?.trim() ?? "";
    writeJson({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId, turnId, itemId, delta: fullText },
    });
  } else if (prompt.includes("[MARKDOWN]")) {
    for (const chunk of [
      "## 诊断结果\n\n",
      "Orbit 架构运行正常。\n\n",
      "```ts\n",
      "const orbit_ready = true;\n",
      "```\n",
    ]) {
      fullText += chunk;
      writeJson({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId, turnId, itemId, delta: chunk },
      });
      await sleep(15);
    }
  } else {
    if (prompt.includes("[DELAY]")) await sleep(1500);
    for (const chunk of ["Hello ", "from ", "mock Codex!"]) {
      fullText += chunk;
      writeJson({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId, turnId, itemId, delta: chunk },
      });
    }
  }
  writeMessageCompleted(threadId, turnId, itemId, fullText);
  writeJson({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { threadId, turnId, turn: { status: "completed" } },
  });
}

const lines = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

lines.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.method === undefined) {
    const decision = message.result?.decision;
    if (typeof decision === "string" && approvalWaiter) {
      const resolve = approvalWaiter;
      approvalWaiter = null;
      resolve(decision);
    }
    return;
  }
  const id = message.id;
  const method = message.method;
  const params = message.params ?? {};

  switch (method) {
    case "initialize":
      writeJson({
        jsonrpc: "2.0",
        id,
        result: {
          serverInfo: { name: "mock-codex", version: "0.175.0-mock" },
        },
      });
      writeJson({
        jsonrpc: "2.0",
        method: "remoteControl/status/changed",
        params: { status: "disabled" },
      });
      break;
    case "initialized":
      writeJson({
        jsonrpc: "2.0",
        method: "account/updated",
        params: { authMode: "chatgpt" },
      });
      break;
    case "model/list": {
      const page = params.cursor ?? null;
      writeJson({
        id,
        result:
          page === null
            ? {
                data: [
                  {
                    model: "account-model",
                    displayName: "Account model",
                    supportedReasoningEfforts: [
                      { reasoningEffort: "high" },
                    ],
                  },
                ],
                nextCursor: "page-2",
              }
            : {
                data: [
                  {
                    model: "second-model",
                    displayName: "Second",
                    supportedReasoningEfforts: [],
                  },
                ],
                nextCursor: null,
              },
      });
      break;
    }
    case "thread/read":
      writeJson({
        id,
        result: {
          thread: {
            id: params.threadId,
            modelProvider: "orbit_session",
            cwd: "/tmp",
          },
        },
      });
      break;
    case "config/read":
      writeJson({
        jsonrpc: "2.0",
        id,
        result: {
          config: {
            model_provider: "openai",
            openai_base_url: "https://api.openai.com/v1",
          },
        },
      });
      break;
    case "thread/start": {
      if (params.config?.["features.multi_agent"] !== true) {
        process.stderr.write("missing features.multi_agent\n");
        process.exit(2);
      }
      if (params.config?.["agents.enabled"] !== true) {
        process.stderr.write("missing agents.enabled\n");
        process.exit(2);
      }
      if (process.env.MOCK_MCP_URL) {
        if (
          params.config?.["mcp_servers.orbit_sessions"]?.url !==
          process.env.MOCK_MCP_URL
        ) {
          process.stderr.write("missing expected MCP config\n");
          process.exit(2);
        }
        if (params.dynamicTools !== undefined) {
          process.stderr.write("dynamicTools must not be present\n");
          process.exit(2);
        }
      }
      threadCounter += 1;
      const threadId = `thread-mock-${process.pid}-${threadCounter}`;
      if (!acquireWriter(threadId)) {
        process.stderr.write("could not acquire writer\n");
        process.exit(2);
      }
      if (id !== undefined) {
        writeJson({
          jsonrpc: "2.0",
          id,
          result: { thread: { id: threadId } },
        });
      }
      break;
    }
    case "thread/resume": {
      if (process.env.MOCK_MCP_URL) {
        if (
          params.config?.["mcp_servers.orbit_sessions"]?.url !==
          process.env.MOCK_MCP_URL
        ) {
          process.stderr.write("missing expected MCP config on resume\n");
          process.exit(2);
        }
      }
      const threadId = params.threadId ?? "thread-mock-resumed";
      if (!acquireWriter(threadId)) {
        writeJson({
          id,
          error: {
            code: -32600,
            message: `thread ${threadId} already has an active writer`,
          },
        });
      } else if (threadId.startsWith("missing-")) {
        writeJson({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32600,
            message: `no rollout found for thread id ${threadId}`,
          },
        });
      } else {
        writeJson({
          jsonrpc: "2.0",
          id,
          result: { thread: { id: threadId } },
        });
      }
      break;
    }
    case "thread/fork": {
      const source = params.threadId;
      const sourcePath = writerPath(source);
      if (sourcePath && !fs.existsSync(sourcePath)) {
        process.stderr.write("fork source writer missing\n");
        process.exit(2);
      }
      threadCounter += 1;
      const threadId = `thread-mock-${process.pid}-${threadCounter}`;
      if (!acquireWriter(threadId)) {
        process.stderr.write("could not acquire fork writer\n");
        process.exit(2);
      }
      writeJson({ id, result: { thread: { id: threadId } } });
      break;
    }
    case "turn/interrupt": {
      interrupted = true;
      const hasThread = typeof params.threadId === "string";
      if (id !== undefined) {
        if (!hasThread) {
          writeJson({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "missing threadId in turn/interrupt",
            },
          });
        } else {
          writeJson({
            jsonrpc: "2.0",
            id,
            result: { ok: true },
          });
        }
      }
      break;
    }
    case "turn/start":
      void runTurn(id, params).catch((error) => {
        process.stderr.write(`runTurn failed: ${String(error)}\n`);
      });
      break;
    default:
      if (id !== undefined) {
        writeJson({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: `method not found: ${method}`,
          },
        });
      }
  }
});

lines.on("close", () => {
  process.exit(0);
});
