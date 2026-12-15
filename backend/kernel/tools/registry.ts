import { visibleToolSpecs, type ToolVisibilityScope } from "../../bot/tools-spec";
import { CancelledError } from "../errors";
import type { ToolSpec } from "../types";
import {
  ApprovalGate,
  type ApprovalPolicy,
  type RequestedPermissions,
  type SandboxMode,
} from "./approval-gate";
import {
  DEFAULT_BASH_TIMEOUT_S,
  MAX_BASH_TIMEOUT_S,
  TOOL_OUTPUT_MAX_CHARS,
  runBash,
} from "./bash";
import {
  parseWebSearchArguments,
  searchWeb,
  serializeWebSearchPayload,
  webSearchMaxQueryChars,
  webSearchToolSpec,
  type WebSearchToolOptions,
} from "./web-search";

export interface OrbitToolBinding {
  visibility: ToolVisibilityScope;
  execute(name: string, args: unknown): Promise<unknown>;
  serializeError?(error: unknown): string;
}

export interface ToolResult {
  output: string;
  isError: boolean;
}

export interface CommandCallbacks {
  onStart(info: { command: string; description: string; cwd: string }): void;
  onOutput(chunk: string): void;
  onEnd(info: {
    command: string;
    description: string;
    cwd: string;
    status: "completed" | "failed" | "declined" | "interrupted";
    exitCode: number | null;
    output: string;
  }): void;
}

export interface ToolRegistryOptions {
  sessionId: string;
  runtimeId: string;
  taskId: string;
  cwd: string;
  sandboxMode: SandboxMode;
  approvalPolicy: ApprovalPolicy;
  writableRoots: string[];
  deniedWriteRoots: string[];
  networkAccess: boolean;
  envOverrides: Record<string, string>;
  shellEnvironmentPolicy: unknown;
  outputDir: string;
  turn: number | (() => number);
  signal: AbortSignal | (() => AbortSignal);
  approvalGate: ApprovalGate;
  toolOutputMaxChars?: number;
  orbit?: OrbitToolBinding;
  webSearch?: WebSearchToolOptions;
  sandboxExecPath?: string | null;
  processRecordDir?: string | null;
}

const BASH_DESCRIPTION = (descriptionNote: string) =>
  `Run a bash command (bash -lc) in the session working directory. Returns combined stdout+stderr and the exit code; ` +
  `the process group is killed after timeout_s seconds (default ${DEFAULT_BASH_TIMEOUT_S}, max ${MAX_BASH_TIMEOUT_S}). ` +
  `For a job that should keep running, start it detached and log to a file: nohup CMD > LOG 2>&1 & then read LOG later. ` +
  `${descriptionNote}`;

export function bashToolSpec(
  descriptionNote = "description is required: a clear, concise description of what this command does in the person's language.",
): ToolSpec {
  return {
    name: "bash",
    description: BASH_DESCRIPTION(descriptionNote),
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        description: {
          type: "string",
          description:
            "Required: a clear, concise description of what this command does, in active voice and the person's language. " +
            "Do not echo the command's text, flags or file paths; the person often reads this description without seeing the command.",
        },
        timeout_s: {
          type: "integer",
          description: `seconds before the command is killed (max ${MAX_BASH_TIMEOUT_S})`,
        },
      },
      required: ["command", "description"],
      additionalProperties: false,
    },
  };
}

export class ToolRegistry {
  constructor(private readonly options: ToolRegistryOptions) {}

  specs(): ToolSpec[] {
    const specs: ToolSpec[] = [bashToolSpec()];
    if (this.options.webSearch) {
      specs.push(webSearchToolSpec());
    }
    if (this.options.orbit) {
      for (const spec of visibleToolSpecs(this.options.orbit.visibility)) {
        specs.push({
          name: spec.name,
          description: spec.description,
          parameters: spec.parameters,
        });
      }
    }
    return specs;
  }

  async execute(
    name: string,
    argsValue: unknown,
    callbacks: CommandCallbacks,
    callIndex: number,
  ): Promise<ToolResult> {
    if (name === "bash") {
      return this.executeBash(argsValue, callbacks, callIndex);
    }
    if (name === "web_search") {
      if (!this.options.webSearch) {
        return {
          output: JSON.stringify({ error: "tool web_search is not available in this session" }),
          isError: true,
        };
      }
      return this.executeWebSearch(argsValue);
    }
    if (!this.options.orbit) {
      return { output: JSON.stringify({ error: `unknown tool ${name}` }), isError: true };
    }
    if (!this.specs().some((spec) => spec.name === name)) {
      return {
        output: JSON.stringify({ error: `tool ${name} is not available in this session` }),
        isError: true,
      };
    }
    try {
      const value = await this.options.orbit.execute(name, argsValue);
      return { output: JSON.stringify(value), isError: false };
    } catch (error) {
      const message = this.options.orbit.serializeError
        ? this.options.orbit.serializeError(error)
        : error instanceof Error
          ? error.message
          : String(error);
      return { output: JSON.stringify({ error: message }), isError: true };
    }
  }

  private async executeWebSearch(argsValue: unknown): Promise<ToolResult> {
    const options = this.options.webSearch!;
    const provider = options.provider ?? "tavily";
    const parsed = parseWebSearchArguments(
      argsValue,
      options.maxResults,
      webSearchMaxQueryChars(provider),
    );
    if ("error" in parsed) {
      return { output: JSON.stringify({ error: parsed.error }), isError: true };
    }
    const signal =
      typeof this.options.signal === "function"
        ? this.options.signal()
        : this.options.signal;
    try {
      const payload = await searchWeb(
        parsed.query,
        parsed.maxResults,
        options,
        signal,
      );
      return { output: serializeWebSearchPayload(payload), isError: false };
    } catch (error) {
      if (error instanceof CancelledError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      return { output: JSON.stringify({ error: message }), isError: true };
    }
  }

  private async executeBash(
    argsValue: unknown,
    callbacks: CommandCallbacks,
    callIndex: number,
  ): Promise<ToolResult> {
    if (!argsValue || typeof argsValue !== "object" || Array.isArray(argsValue)) {
      return { output: JSON.stringify({ error: "bash: arguments must be a JSON object; nothing was run" }), isError: true };
    }
    const args = argsValue as Record<string, unknown>;
    const command = typeof args.command === "string" ? args.command : "";
    const descriptionRaw = typeof args.description === "string" ? args.description.trim() : "";
    if (!command.trim()) {
      return { output: JSON.stringify({ error: "bash: missing or invalid argument command; nothing was run" }), isError: true };
    }
    if (!descriptionRaw) {
      return {
        output: JSON.stringify({ error: "bash: missing or invalid argument description; nothing was run" }),
        isError: true,
      };
    }
    let timeoutS: number | undefined;
    if (args.timeout_s !== undefined && args.timeout_s !== null) {
      const raw = args.timeout_s;
      const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > MAX_BASH_TIMEOUT_S) {
        return {
          output: JSON.stringify({
            error: `bash: timeout_s must be a number between 1 and ${MAX_BASH_TIMEOUT_S} seconds; the command was not run`,
          }),
          isError: true,
        };
      }
      timeoutS = parsed;
    }
    const cwd = this.options.cwd;
    callbacks.onStart({ command, description: descriptionRaw, cwd });

    const signal =
      typeof this.options.signal === "function"
        ? this.options.signal()
        : this.options.signal;
    let authorization;
    try {
      authorization = await this.options.approvalGate.authorizeBash({
        sessionId: this.options.sessionId,
        runtimeId: this.options.runtimeId,
        taskId: this.options.taskId,
        command,
        cwd,
        approvalPolicy: this.options.approvalPolicy,
        sandboxMode: this.options.sandboxMode,
        writableRoots: [
          ...this.options.writableRoots,
          "/tmp",
          "/private/tmp",
        ],
        networkAccess: this.options.networkAccess,
        signal,
      });
    } catch (error) {
      callbacks.onEnd({
        command,
        description: descriptionRaw,
        cwd,
        status: "interrupted",
        exitCode: null,
        output: "",
      });
      throw error;
    }
    if (authorization.decision === "decline") {
      const message =
        "[orbit] user declined this command; do not retry the same command without adjusting your approach";
      callbacks.onEnd({
        command,
        description: descriptionRaw,
        cwd,
        status: "declined",
        exitCode: null,
        output: message,
      });
      return { output: message, isError: true };
    }
    try {
      const result = await runBash({
        command,
        description: descriptionRaw,
        timeoutS,
        cwd,
        sandboxMode: this.options.sandboxMode,
        writableRoots: this.options.writableRoots,
        deniedWriteRoots: this.options.deniedWriteRoots,
        networkAccess: this.options.networkAccess,
        envOverrides: this.options.envOverrides,
        shellEnvironmentPolicy: this.options.shellEnvironmentPolicy,
        turn: typeof this.options.turn === "function" ? this.options.turn() : this.options.turn,
        callIndex,
        outputDir: this.options.outputDir,
        toolOutputMaxChars: this.options.toolOutputMaxChars ?? TOOL_OUTPUT_MAX_CHARS,
        signal,
        onOutput: (chunk) => callbacks.onOutput(chunk),
        escalatedPermissions: authorization.permissions as RequestedPermissions,
        analysis: authorization.analysis,
        sandboxExecPath: this.options.sandboxExecPath,
        processRecordDir: this.options.processRecordDir,
      });
      callbacks.onEnd({
        command,
        description: descriptionRaw,
        cwd,
        status: result.exitCode === 0 ? "completed" : "failed",
        exitCode: result.exitCode,
        output: result.output,
      });
      return { output: result.output, isError: false };
    } catch (error) {
      if (error instanceof Error && error.name === "CancelledError") {
        callbacks.onEnd({
          command,
          description: descriptionRaw,
          cwd,
          status: "interrupted",
          exitCode: null,
          output: "",
        });
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      callbacks.onEnd({
        command,
        description: descriptionRaw,
        cwd,
        status: "failed",
        exitCode: null,
        output: message,
      });
      return { output: JSON.stringify({ error: message }), isError: true };
    }
  }
}
