import type {
  ApprovalRequestPayload,
  BotChannelRecord,
  BotChannelRuntimeState,
  BotConnectionStatus,
  InboundBotMessage,
  MessageItem,
} from "../types";
import { redactSecrets, now, KeyedMutex } from "../util";
import { WeChatILinkClient } from "./wechat";
import type { SessionToolServer } from "./tools-server";
import { SessionToolService } from "./session-tool-service";

export interface ActiveBotTask {
  channelId: string;
  peerId: string;
  taskId: string;
  workspaceId: string;
  workspaceName: string;
  beforeStaticSlugs: Set<string>;
}

export interface QueuedBotPrompt {
  channelId: string;
  peerId: string;
  prompt: string;
}

export interface InstructionRole {
  botCoordinator: boolean;
  taskSession: boolean;
  reportOnly: boolean;
}

function roleKey(role: [boolean, boolean, boolean]): string {
  return `${role[0] ? 1 : 0}${role[1] ? 1 : 0}${role[2] ? 1 : 0}`;
}

class ReportWakeup {
  private waiter: (() => void) | null = null;

  notify(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }

  wait(): Promise<void> {
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }
}

export class BotGateway {
  readonly client = new WeChatILinkClient();
  readonly runtimeStates = new Map<string, BotChannelRuntimeState>();
  readonly pollTasks = new Map<string, AbortController>();
  qrLoginTask: { loginSessionId: string; controller: AbortController } | null = null;
  readonly activeBotTasks = new Map<string, ActiveBotTask>();
  readonly queuedPrompts = new Map<string, QueuedBotPrompt[]>();
  readonly nextProjectByPeer = new Map<string, string>();
  toolServer: SessionToolServer | null = null;
  toolService = new SessionToolService();
  private readonly sendLocks = new KeyedMutex();
  private readonly instructionRoles = new Map<string, string>();
  readonly reportClaims = new Map<string, number | null>();
  readonly reportWakeup = new ReportWakeup();
  reportDispatcherRunning = false;
  private readonly shutdownControllers: AbortController[] = [];
  inboundHandlers: Array<(message: InboundBotMessage) => Promise<void>> = [];

  sendLock(sessionId: string): Promise<() => void> {
    return this.sendLocks.acquire(sessionId);
  }

  async deletionPending(sessionId: string): Promise<boolean> {
    return this.toolService.deletionPending(sessionId);
  }

  instructionRoleChanged(
    sessionId: string,
    role: [boolean, boolean, boolean],
  ): boolean {
    return this.instructionRoles.get(sessionId) !== roleKey(role);
  }

  async rememberInstructionRole(
    sessionId: string,
    role: [boolean, boolean, boolean],
  ): Promise<void> {
    this.instructionRoles.set(sessionId, roleKey(role));
  }

  setRuntimeState(
    state: import("../state").AppState,
    channelId: string,
    status: BotConnectionStatus,
    lastError: string | null,
    touchActive: boolean,
  ): void {
    const previous = this.runtimeStates.get(channelId);
    const next: BotChannelRuntimeState = {
      channelId,
      status,
      lastError: lastError === null ? null : redactSecrets(lastError),
      lastActiveAt: touchActive ? now() : (previous?.lastActiveAt ?? null),
    };
    this.runtimeStates.set(channelId, next);
    state.emit("bot:status_changed", next);
  }

  getRuntimeState(
    channel: BotChannelRecord,
    hasCredential: boolean,
  ): BotChannelRuntimeState {
    const existing = this.runtimeStates.get(channel.id);
    if (existing) return { ...existing };
    return {
      channelId: channel.id,
      status: hasCredential ? "disconnected" : "unbound",
      lastError: null,
      lastActiveAt: null,
    };
  }

  registerController(controller: AbortController): void {
    this.shutdownControllers.push(controller);
  }

  async shutdown(): Promise<void> {
    this.reportDispatcherRunning = false;
    this.reportWakeup.notify();
    for (const controller of this.shutdownControllers.splice(0)) {
      controller.abort();
    }
    this.qrLoginTask?.controller.abort();
    this.qrLoginTask = null;
    for (const controller of this.pollTasks.values()) {
      controller.abort();
    }
    this.pollTasks.clear();
    this.toolServer?.shutdown();
    this.toolServer = null;
    this.toolService.clearSessionState("*");
    this.toolService.scopes.clear();
    this.toolService.messages.clear();
    this.toolService.deletions.clear();
  }
}

export interface TaskStatusEvent {
  sessionId: string;
  taskId: string;
  status: MessageItem["role"] extends never ? never : import("../types").TaskStatus;
  errorMessage: string | null;
}

export interface ApprovalBridgeEvent {
  request: ApprovalRequestPayload;
}
