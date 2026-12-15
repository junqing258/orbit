import type { TurnAttachment } from "../types";
import type { AgentEvent } from "./interface";
import type { ApprovalGate, ApprovalPolicy, SandboxMode } from "./tools/approval-gate";
import type { ToolRegistry } from "./tools/registry";
import type { KernelConfig, ModelProvider } from "./types";

export interface TurnRuntime {
  runtimeId: string;
  taskId: string;
  provider: ModelProvider;
  cfg: KernelConfig;
  cwd: string;
  dataDir: string;
  homeDir?: string;
  writableRoots: string[];
  deniedWriteRoots: string[];
  approvalPolicy: ApprovalPolicy;
  sandboxMode: SandboxMode;
  developerInstructions: string | null;
  systemPrompt: string;
  attachments: TurnAttachment[];
  toolRegistry: ToolRegistry;
  approvalGate: ApprovalGate;
  emit: (event: AgentEvent) => void;
}
