import type {
  ApprovalDecision,
  CreateSessionReq,
  NativeSessionInfo,
  NativeSessionSnapshot,
  ProviderModel,
  RequestRouteDiagnostic,
  RuntimeSpawnSpec,
  RuntimeStatus,
  SendTurnReq,
  StreamDelta,
  MessageItem,
  TaskStatus,
  TokenUsagePayload,
  TurnStarted,
  ApprovalRequestPayload,
} from "../types";

export type AgentEvent =
  | { kind: "session_title_updated"; sessionId: string; title: string }
  | { kind: "stream_delta"; delta: StreamDelta }
  | { kind: "item_upsert"; item: MessageItem }
  | { kind: "approval_requested"; request: ApprovalRequestPayload }
  | { kind: "token_usage_updated"; usage: TokenUsagePayload }
  | {
      kind: "task_status_changed";
      sessionId: string;
      taskId: string;
      status: TaskStatus;
      errorMessage: string | null;
    }
  | {
      kind: "runtime_status_changed";
      runtimeId: string;
      providerId: string;
      configVersion: string;
      status: RuntimeStatus;
      message: string | null;
    }
  | {
      kind: "task_files_updated";
      sessionId: string;
      taskId: string;
      files: unknown[];
    };

export interface KernelStartHandle {
  runtimeId: string;
  processId: number | null;
}

/** Uniform contract implemented by the legacy Codex app-server adapter and the
 * built-in Orbit kernel adapter. */
export interface AgentKernel {
  subscribeEvents(): AsyncIterable<AgentEvent> & { close(): void };
  start(spec: RuntimeSpawnSpec): Promise<KernelStartHandle>;
  stop(runtimeId: string): Promise<void>;
  createSession(runtimeId: string, req: CreateSessionReq): Promise<NativeSessionInfo>;
  resumeSession(
    runtimeId: string,
    nativeSessionId: string,
  ): Promise<NativeSessionSnapshot>;
  resumeSessionWithOptions(
    runtimeId: string,
    nativeSessionId: string,
    developerInstructions: string | null,
    writableRoots: string[],
  ): Promise<NativeSessionSnapshot>;
  sendTurn(runtimeId: string, req: SendTurnReq): Promise<TurnStarted>;
  interruptTurn(runtimeId: string, nativeTurnId: string): Promise<void>;
  respondApproval(runtimeId: string, req: ApprovalDecision): Promise<boolean | void>;
  listModels(runtimeId: string): Promise<ProviderModel[]>;
  forkAtTurn(
    runtimeId: string,
    nativeSessionId: string,
    lastTurnId: string,
    cwd: string,
    model: string | null,
  ): Promise<string>;
  configureSessionTools(
    runtimeId: string,
    sessionKey: string,
    config: unknown,
  ): unknown;
  requestDiagnostics(sessionId: string | null): RequestRouteDiagnostic[];
  runtimeProcessId(runtimeId: string): number | null;
}

export type EngineKind = "codex" | "orbit";

export const ENGINE_KINDS: EngineKind[] = ["codex", "orbit"];

export function engineFromLossy(value: string | null | undefined): EngineKind {
  return value === "orbit" ? "orbit" : "codex";
}
