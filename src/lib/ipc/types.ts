export type AgentType = "codex" | "claude_code" | "gemini_cli" | "open_code";
export type ProviderSource = "ccswitch" | "custom";
export type SessionStatus =
  | "idle"
  | "running"
  | "waiting_approval"
  | "archived"
  | "error";
export type TaskStatus = "running" | "completed" | "interrupted" | "failed";
export type RuntimeStatus =
  | "created"
  | "starting"
  | "ready"
  | "running"
  | "idle"
  | "failed"
  | "stopped";
export type ApprovalDecisionKind = "accept" | "accept_for_session" | "decline";
export type ApprovalPolicy = "on-request" | "untrusted" | "never";
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type TurnAttachmentKind = "image" | "file" | "directory" | "skill";

export interface TurnAttachment {
  path: string;
  name: string;
  kind: TurnAttachmentKind;
}

export interface WorkspaceFileEntry {
  relPath: string;
  fullPath: string;
  name: string;
  kind: "file" | "image" | "directory";
}

export interface CustomSlashCommand {
  name: string;
  description: string;
  argumentHint: string | null;
  kind: "prompt" | "skill";
  source: "project_prompt" | "user_prompt" | "project_skill" | "user_skill";
  path: string;
  body: string | null;
}

export interface SessionTokenUsage {
  sessionId: string;
  taskId: string;
  usedTokens: number;
  contextWindow: number | null;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

export interface InterruptTurnResult {
  outcome: "requested" | "already_stopped";
  taskId: string | null;
}

export interface Workspace {
  id: string;
  name: string;
  rootPath: string;
  createdAt: number;
  updatedAt: number;
  lastOpenedAt: number;
}

export interface ProviderModel {
  id: string;
  displayName?: string | null;
  reasoningLevels?: string[];
  contextWindow?: number | null;
  autoCompactTokenLimit?: number | null;
}

export interface Provider {
  id: string;
  name: string;
  source: ProviderSource;
  agentType: AgentType;
  baseUrl: string;
  credentialRef: string | null;
  hasCredential: boolean;
  defaultModel: string | null;
  models?: ProviderModel[];
  icon?: string | null;
  iconColor?: string | null;
  configVersion: string;
  enabled: boolean;
  updatedAt: number;
}

export interface CcSwitchStatus {
  installed: boolean;
  configDir: string | null;
  sourceFormat: string | null;
  providerCount: number;
  lastError: string | null;
}

export interface ProviderListPayload {
  providers: Provider[];
  ccswitchStatus: CcSwitchStatus;
  defaultProviderId: string | null;
}

export interface ProviderTestResult {
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  message: string;
}

export interface Session {
  id: string;
  workspaceId: string;
  nativeSessionId: string | null;
  agentType: AgentType;
  providerId: string | null;
  model: string | null;
  reasoningEffort: string | null;
  title: string;
  status: SessionStatus;
  isArchived: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SessionTitleUpdate {
  sessionId: string;
  title: string;
  updatedAt: number;
}

export interface MessageItem {
  id: string;
  sessionId: string;
  taskId: string | null;
  nativeItemId: string | null;
  seq: number;
  role: string;
  msgType: string;
  content: Record<string, unknown>;
  createdAt: number;
}

export interface StreamDelta {
  sessionId: string;
  taskId: string;
  itemId: string;
  kind: "text" | "reasoning" | "command_output";
  delta: string;
}

export interface ApprovalRequestPayload {
  approvalId: string;
  runtimeId: string;
  sessionId: string;
  taskId: string;
  kind: string;
  summary: string;
  detail: Record<string, unknown>;
}

export interface RuntimeInfo {
  id: string;
  agentType: AgentType;
  providerId: string;
  configVersion: string;
  processId: number | null;
  status: RuntimeStatus;
  activeTasks: number;
  createdAt: number;
  lastActiveAt: number;
}

export interface RequestRouteDiagnostic {
  runtimeId: string;
  sessionId: string;
  taskId: string;
  nativeSessionId: string;
  nativeTurnId: string | null;
  providerId: string;
  configVersion: string;
  model: string | null;
  selectedBaseUrl: string | null;
  modelProvider: string | null;
  effectiveBaseUrl: string | null;
  endpoint: string | null;
  configSource: "codex_config" | "thread_override" | "unavailable";
  observedEndpoint: string | null;
  status: string;
  startedAt: number;
  finishedAt: number | null;
}

export interface WorkingTreeEntry {
  relPath: string;
  statusCode: string;
}

export interface DiffLine {
  kind: "context" | "add" | "delete";
  oldLine: number | null;
  newLine: number | null;
  content: string;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface StructuredFileDiff {
  relPath: string;
  changeType: string;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

export interface StaticServerSettings {
  enabled: boolean;
  bindLan: boolean;
  port: number;
  rootDir: string | null;
  hostOverride: string | null;
  autoInjectPrompt: boolean;
}

export interface LanCandidate {
  ip: string;
  interface: string;
  isPreferred: boolean;
}

export interface StaticServerStatus {
  enabled: boolean;
  running: boolean;
  bindLan: boolean;
  bindAddress: string | null;
  port: number | null;
  advertisedHost: string;
  baseUrl: string | null;
  lanAvailable: boolean;
  candidates: LanCandidate[];
  rootDir: string;
  autoInjectPrompt: boolean;
  lastError: string | null;
}

export interface StaticSiteEntry {
  slug: string;
  name: string;
  kind: "directory" | "file";
  url: string;
  entryPath: string;
  fullPath: string;
  updatedAt: number;
  sizeBytes: number;
}

export interface AppSettings {
  codexPath: string | null;
  defaultProviderId: string | null;
  defaultModel: string | null;
  defaultReasoningEffort: string;
  approvalPolicy: string;
  sandboxMode: string;
  theme: string;
  staticServer?: StaticServerSettings;
}

export interface CodexBinaryInfo {
  found: boolean;
  path: string | null;
  version: string | null;
  message: string;
}
