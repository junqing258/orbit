import type { CodexOAuthState } from "./providers/codex-oauth";

/** Domain types shared by the TypeScript backend and its contract tests.
 * Field names match the existing Rust serde `camelCase` JSON contract exactly. */

export type AgentType = "codex" | "claude_code" | "gemini_cli" | "open_code";
export type ProviderFormat = "openai-responses" | "openai-chat" | "anthropic";
export type ProviderSource = "ccswitch" | "custom";
export type RuntimeStatus =
  | "created"
  | "starting"
  | "ready"
  | "running"
  | "idle"
  | "failed"
  | "stopped";
export type SessionStatus =
  | "idle"
  | "running"
  | "waiting_approval"
  | "archived"
  | "error";
export type TaskStatus = "running" | "completed" | "interrupted" | "failed";
export type ApprovalDecisionKind = "accept" | "accept_for_session" | "decline";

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
  reasoningLevels: string[];
  contextWindow?: number | null;
  autoCompactTokenLimit?: number | null;
  source?: "configured" | "remote" | "builtin";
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
  models: ProviderModel[];
  icon: string | null;
  iconColor: string | null;
  configVersion: string;
  enabled: boolean;
  updatedAt: number;
  /** Protocol used by the built-in kernel; legacy providers default to openai-responses. */
  apiFormat?: ProviderFormat;
  authMode?: "bearer" | "x-api-key" | "none";
  headers?: Record<string, string>;
  requestExtra?: Record<string, unknown> | null;
}

export interface Session {
  id: string;
  workspaceId: string | null;
  ownerKind: "project" | "bot";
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

export interface Task {
  id: string;
  sessionId: string;
  nativeTurnId: string | null;
  runtimeId: string | null;
  providerId: string | null;
  configVersion: string | null;
  status: TaskStatus;
  errorMessage: string | null;
  startedAt: number;
  completedAt: number | null;
}

export interface MessageItem {
  id: string;
  sessionId: string;
  taskId: string | null;
  nativeItemId: string | null;
  seq: number;
  role: string;
  msgType: string;
  content: unknown;
  createdAt: number;
}

export interface TaskFileChange {
  id: string;
  taskId: string;
  sessionId: string;
  relPath: string;
  changeType: string;
  additions: number;
  deletions: number;
  baseHash: string | null;
  updatedAt: number;
}

export interface StaticServerSettings {
  enabled: boolean;
  bindLan: boolean;
  port: number;
  rootDir: string | null;
  hostOverride: string | null;
  autoInjectPrompt: boolean;
}

export type WebSearchProvider = "tavily" | "deepseek";

export interface WebSearchSettings {
  enabled?: boolean;
  provider?: WebSearchProvider;
  maxResults?: number;
  timeoutMs?: number;
  endpoint?: string | null;
}

export type PromptRoleScenario =
  | "standard"
  | "botCoordinator"
  | "taskSession"
  | "reportOnly";

export interface BotPromptPolicies {
  standard?: string | null;
  botCoordinator?: string | null;
  taskSession?: string | null;
  reportOnly?: string | null;
}

export interface PromptPreset {
  id: string;
  name: string;
  description?: string | null;
  systemPrompt?: string | null;
  customInstructions?: string | null;
  progressUpdates?: boolean;
  progressPrompt?: string | null;
  botPolicies?: BotPromptPolicies;
  updatedAt?: number;
}

export interface PromptManagementSettings {
  activePresetId: string | null;
  presets: PromptPreset[];
  botPolicies?: BotPromptPolicies;
}

export interface SystemPromptDefaults {
  systemPrompt: string;
  progressPrompt: string;
  botPolicies: Record<PromptRoleScenario, string>;
  sessionToolHeader: string;
  sessionToolFooter: string;
  staticPreviewInstructions: string | null;
}

export interface KernelSettings {
  autoCompact?: boolean;
  compactThresholdTokens?: number | null;
  keepRecentTokens?: number;
  shellEnvironmentPolicy?: Record<string, unknown> | null;
  networkAccess?: boolean;
  progressUpdates?: boolean;
  systemPrompt?: string | null;
  customInstructions?: string | null;
  progressPrompt?: string | null;
  prompts?: PromptManagementSettings;
  streamIdleTimeoutMs?: number;
  connectTimeoutMs?: number;
  firstByteTimeoutMs?: number;
  requestTimeoutMs?: number;
  requestMaxRetries?: number;
  streamMaxRetries?: number;
  proxyUrl?: string | null;
  noProxy?: string | null;
  caCert?: string | null;
  webSearch?: WebSearchSettings;
}

export interface AppSettings {
  defaultProviderId: string | null;
  defaultModel: string | null;
  defaultReasoningEffort: string;
  approvalPolicy: string;
  sandboxMode: string;
  theme: string;
  staticServer: StaticServerSettings;
  kernel?: KernelSettings;
}

export function defaultStaticServerSettings(): StaticServerSettings {
  return {
    enabled: true,
    bindLan: true,
    port: 18420,
    rootDir: null,
    hostOverride: null,
    autoInjectPrompt: true,
  };
}

export function defaultAppSettings(): AppSettings {
  return {
    defaultProviderId: null,
    defaultModel: "gpt-5.3-codex",
    defaultReasoningEffort: "medium",
    approvalPolicy: "on-request",
    sandboxMode: "workspace-write",
    theme: "system",
    staticServer: defaultStaticServerSettings(),
    kernel: {
      autoCompact: false,
      compactThresholdTokens: null,
      keepRecentTokens: 20000,
      shellEnvironmentPolicy: null,
      networkAccess: false,
      progressUpdates: true,
      systemPrompt: null,
      customInstructions: null,
      progressPrompt: null,
      prompts: {
        activePresetId: null,
        presets: [],
        botPolicies: {
          standard: null,
          botCoordinator: null,
          taskSession: null,
          reportOnly: null,
        },
      },
      streamIdleTimeoutMs: 300000,
      webSearch: {
        enabled: false,
        provider: "tavily",
        maxResults: 5,
        timeoutMs: 15000,
        endpoint: null,
      },
    },
  };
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
  detail: unknown;
}

export interface TokenUsagePayload {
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
  configSource: string;
  observedEndpoint: string | null;
  status: string;
  startedAt: number;
  finishedAt: number | null;
}

export interface ProviderTestResult {
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  message: string;
}

export interface CcSwitchStatus {
  installed: boolean;
  configDir: string | null;
  sourceFormat: string | null;
  providerCount: number;
  lastError: string | null;
}

export interface CcSwitchProviderRecord {
  provider: Provider;
  apiKey: string | null;
  isCurrent: boolean;
  oauth?: CodexOAuthState | null;
}

export interface ProviderListPayload {
  providers: Provider[];
  ccswitchStatus: CcSwitchStatus;
  defaultProviderId: string | null;
}

/* ---- Static preview ---- */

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

export interface LanCandidate {
  ip: string;
  interface: string;
  isPreferred: boolean;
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

/* ---- Workspace / composer ---- */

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
  source: string;
  path: string;
  body: string | null;
}

/* ---- Git ---- */

export interface StructuredFileDiff {
  relPath: string;
  changeType: string;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface DiffLine {
  kind: "context" | "add" | "delete";
  oldLine: number | null;
  newLine: number | null;
  content: string;
}

export interface WorkingTreeEntry {
  relPath: string;
  statusCode: string;
}

/* ---- Bot ---- */

export type BotChannelKind =
  | "wechat_ilink"
  | "wecom_ws"
  | "feishu_ws"
  | "telegram";
export type BotConnectionStatus =
  | "unbound"
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "auth_expired"
  | "error";

export interface BotChannelRecord {
  id: string;
  channelType: string;
  name: string;
  enabled: boolean;
  credentialRef: string | null;
  accountId: string | null;
  ownerPeerId: string | null;
  defaultWorkspaceId: string | null;
  allowedPeers: string[];
  config: unknown;
  createdAt: number;
  updatedAt: number;
}

export interface BotSessionBinding {
  id: string;
  channelId: string;
  peerId: string;
  workspaceId: string | null;
  sessionId: string;
  contextToken: string | null;
  contextUpdatedAt: number | null;
  lastReplyCache: string | null;
  updatedAt: number;
}

export interface BotMessageLogRecord {
  id: string;
  channelId: string;
  externalMsgId: string | null;
  direction: string;
  peerId: string;
  sessionId: string | null;
  taskId: string | null;
  summary: string;
  status: string;
  errorMessage: string | null;
  createdAt: number;
}

export interface BotTaskResult {
  taskId: string;
  sessionId: string;
  parentSessionId: string;
  status: TaskStatus;
  errorMessage: string | null;
}

export interface WeChatChannelSettings {
  baseUrl: string;
  getUpdatesBuf: string;
  providerId: string | null;
  model: string | null;
  sendAck: boolean;
  forwardApprovals: boolean;
  includePreviewLinks: boolean;
  syncDesktopTurns: boolean;
  notifyOtherSessions: boolean;
  autoConnect: boolean;
}

export function defaultWeChatChannelSettings(): WeChatChannelSettings {
  return {
    baseUrl: "https://ilinkai.weixin.qq.com",
    getUpdatesBuf: "",
    providerId: null,
    model: null,
    sendAck: true,
    forwardApprovals: true,
    includePreviewLinks: true,
    syncDesktopTurns: true,
    notifyOtherSessions: false,
    autoConnect: true,
  };
}

export interface BotChannelRuntimeState {
  channelId: string;
  status: BotConnectionStatus;
  lastError: string | null;
  lastActiveAt: number | null;
}

export interface BotChannelView {
  id: string;
  channelType: BotChannelKind;
  name: string;
  enabled: boolean;
  hasCredential: boolean;
  accountId: string | null;
  ownerPeerId: string | null;
  defaultWorkspaceId: string | null;
  allowedPeers: string[];
  settings: WeChatChannelSettings;
  status: BotConnectionStatus;
  lastError: string | null;
  lastActiveAt: number | null;
  updatedAt: number;
}

export interface BotChannelUpdateInput {
  channelId: string;
  name?: string | null;
  enabled?: boolean | null;
  defaultWorkspaceId?: string | null;
  allowedPeers?: string[] | null;
  settings?: WeChatChannelSettings | null;
}

export interface InboundBotMessage {
  channelId: string;
  externalMsgId: string | null;
  peerId: string;
  text: string;
  contextToken: string | null;
  createdAt: number;
}

export interface OutboundBotMessage {
  peerId: string;
  text: string;
  contextToken: string | null;
}

export interface WeChatCredentials {
  botToken: string;
  ilinkBotId: string;
  ilinkUserId: string;
  baseUrl: string;
}

export type QrLoginPhase =
  | "wait"
  | "scanned"
  | "confirmed"
  | "expired"
  | "cancelled"
  | "error";

export interface QrCodeStartPayload {
  loginSessionId: string;
  channelId: string;
  qrcode: string;
  qrcodeUrl: string;
  qrSvg: string;
}

export interface QrPollStatus {
  phase: QrLoginPhase;
  message: string | null;
  credentials: WeChatCredentials | null;
}

/* ---- Agent runtime request shapes ---- */

export interface RuntimeSpawnSpec {
  runtimeId: string;
  agentType: AgentType;
  providerId: string;
  configVersion: string;
  executablePath: string;
  baseUrl: string | null;
  apiKey: string | null;
  envOverrides: Record<string, string>;
  models: ProviderModel[];
  apiFormat?: ProviderFormat;
  authMode?: "bearer" | "x-api-key" | "none";
  headers?: Record<string, string>;
  requestExtra?: Record<string, unknown> | null;
  defaultModel?: string | null;
  oauth?: CodexOAuthState | null;
}

export interface CreateSessionReq {
  sessionId: string;
  cwd: string;
  model: string | null;
  approvalPolicy: string | null;
  sandboxMode: string | null;
  developerInstructions: string | null;
  writableRoots: string[];
}

export interface NativeSessionInfo {
  nativeSessionId: string;
}

export interface NativeSessionSnapshot {
  nativeSessionId: string;
  messages: MessageItem[];
}

export interface TurnAttachment {
  path: string;
  name: string;
  kind: string;
}

export interface SendTurnReq {
  sessionId: string;
  nativeSessionId: string;
  taskId: string;
  prompt: string;
  model: string | null;
  reasoningEffort: string | null;
  approvalPolicy: string | null;
  sandboxMode: string | null;
  writableRoots: string[];
  attachments: TurnAttachment[];
}

export interface TurnStarted {
  nativeTurnId: string;
}

export interface ApprovalDecision {
  approvalId: string;
  decision: ApprovalDecisionKind;
}

export interface SendTurnInput {
  sessionId: string;
  prompt: string;
  providerId?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  approvalPolicy?: string | null;
  attachments?: TurnAttachment[];
}

export interface SendTurnOutput {
  taskId: string;
  runtimeId: string;
  userMessage: MessageItem;
}

export interface InterruptTurnOutput {
  outcome: "requested" | "already_stopped";
  taskId: string | null;
}
