import type {
  SendTurnInput,
  Session,
  TurnAttachment,
} from "../types";
import type { SendTurnNormalizedInput } from "../agent-service";

export interface BotTarget {
  channelId: string;
  peerId: string;
}

export interface ToolScope {
  sessionId: string;
  providerId: string;
  model: string | null;
  bot: BotTarget | null;
  botCoordinator: boolean;
  taskSession: boolean;
  reportOnly: boolean;
  attachments: TurnAttachment[];
}

export interface QueuedToolMessage {
  source: ToolScope;
  input: SendTurnNormalizedInput;
}

export type { SendTurnInput, Session };
