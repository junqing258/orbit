export type AgentType = "codex" | "claude_code" | "gemini_cli" | "open_code";
export type ProviderFormat = "openai-responses" | "openai-chat" | "anthropic";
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
  models?: ProviderModel[];
  icon?: string | null;
  iconColor?: string | null;
  configVersion: string;
  enabled: boolean;
  updatedAt: number;
  apiFormat?: ProviderFormat;
  authMode?: "bearer" | "x-api-key" | "none";
  headers?: Record<string, string>;
  requestExtra?: Record<string, unknown> | null;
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
  configSource: "kernel_config" | "unavailable";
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

export type WebSearchProvider = "tavily" | "deepseek";

export interface WebSearchSettings {
  enabled?: boolean;
  provider?: WebSearchProvider;
  maxResults?: number;
  timeoutMs?: number;
  endpoint?: string | null;
}

export interface WebSearchStatus {
  provider: WebSearchProvider;
  hasKey: boolean;
  enabled: boolean;
  source: "stored" | "provider" | null;
}

export interface WebSearchTestResult {
  ok: boolean;
  message: string;
  resultCount?: number;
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

export interface KernelCapabilities {
  supported: boolean;
  platform: string;
  reason: string | null;
  sandbox: {
    osIsolation: boolean;
    networkIsolation: boolean;
    detail: string;
  };
  bash: boolean;
  toolEngine: boolean;
}

export interface AppSettings {
  defaultProviderId: string | null;
  defaultModel: string | null;
  defaultReasoningEffort: string;
  approvalPolicy: string;
  sandboxMode: string;
  theme: string;
  staticServer?: StaticServerSettings;
  kernel?: KernelSettings;
}

export type BotChannelKind = "wechat_ilink" | "wecom_ws" | "feishu_ws" | "telegram";

export type BotConnectionStatus =
  | "unbound"
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "auth_expired"
  | "error";

export type QrLoginPhase =
  | "wait"
  | "scanned"
  | "confirmed"
  | "expired"
  | "cancelled"
  | "error";

export interface WeChatChannelSettings {
  baseUrl: string;
  getUpdatesBuf: string;
  providerId?: string | null;
  model?: string | null;
  sendAck: boolean;
  forwardApprovals: boolean;
  includePreviewLinks: boolean;
  syncDesktopTurns?: boolean;
  notifyOtherSessions?: boolean;
  autoConnect: boolean;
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
  name?: string;
  enabled?: boolean;
  defaultWorkspaceId?: string | null;
  allowedPeers?: string[];
  settings?: WeChatChannelSettings;
}

export interface QrCodeStartPayload {
  loginSessionId: string;
  channelId: string;
  qrcode: string;
  qrcodeUrl: string;
  qrSvg: string;
}

export interface QrStatusEvent {
  loginSessionId: string;
  channelId?: string;
  phase: QrLoginPhase;
  message: string | null;
}

export interface BotChannelRuntimeState {
  channelId: string;
  status: BotConnectionStatus;
  lastError: string | null;
  lastActiveAt: number | null;
}

export interface BotSessionBinding {
  id: string;
  channelId: string;
  peerId: string;
  workspaceId: string;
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
  direction: "inbound" | "outbound" | string;
  peerId: string;
  sessionId: string | null;
  taskId: string | null;
  summary: string;
  status: string;
  errorMessage: string | null;
  createdAt: number;
}
