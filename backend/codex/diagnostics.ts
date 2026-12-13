import type { RequestRouteDiagnostic } from "../types";

export interface ThreadRoute {
  modelProvider: string;
  baseUrl: string | null;
  endpoint: string | null;
  source: string;
}

export function safeUrl(value: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) return null;
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

export function threadRouteFromDefinition(
  provider: string,
  definition: Record<string, unknown>,
  source: string,
): ThreadRoute {
  const rawBase = definition.base_url;
  const baseUrl = typeof rawBase === "string" ? safeUrl(rawBase) : null;
  let endpoint: string | null = null;
  if (baseUrl) {
    try {
      const url = new URL(baseUrl);
      url.pathname = `${url.pathname.replace(/\/+$/, "")}/responses`;
      endpoint = url.toString();
    } catch {
      endpoint = null;
    }
  }
  return { modelProvider: provider, baseUrl, endpoint, source };
}

export function observedUrl(message: string): string | null {
  const marker = "url: ";
  const index = message.lastIndexOf(marker);
  if (index < 0) return null;
  const tail = message.slice(index + marker.length);
  const token = tail.split(/[\s,'"()`]/u)[0] ?? "";
  return token.length > 0 ? safeUrl(token) : null;
}

export function observeNotification(
  history: RequestRouteDiagnostic[],
  runtimeId: string,
  message: Record<string, unknown>,
): void {
  const method = typeof message.method === "string" ? message.method : "";
  if (!["error", "turn/completed"].includes(method)) return;
  const params =
    message.params && typeof message.params === "object"
      ? (message.params as Record<string, unknown>)
      : {};
  const threadId = typeof params.threadId === "string" ? params.threadId : null;
  if (!threadId) return;
  const explicitTurnId = typeof params.turnId === "string" ? params.turnId : null;
  const turnObject = params.turn;
  const nestedTurnId =
    turnObject && typeof turnObject === "object"
      ? (turnObject as Record<string, unknown>).id
      : null;
  const turnId =
    explicitTurnId ??
    (typeof nestedTurnId === "string" ? nestedTurnId : null);

  let index = -1;
  for (let cursor = history.length - 1; cursor >= 0; cursor -= 1) {
    const route = history[cursor];
    if (
      route.runtimeId === runtimeId &&
      route.nativeSessionId === threadId &&
      route.nativeTurnId === turnId
    ) {
      index = cursor;
      break;
    }
  }
  if (index < 0) {
    for (let cursor = history.length - 1; cursor >= 0; cursor -= 1) {
      const route = history[cursor];
      if (
        route.runtimeId === runtimeId &&
        route.nativeSessionId === threadId &&
        route.nativeTurnId === null
      ) {
        index = cursor;
        break;
      }
    }
  }
  if (index < 0) return;
  const route = history[index];
  if (turnId) route.nativeTurnId = turnId;

  const errorObject = params.error;
  const turnErrorObject =
    turnObject && typeof turnObject === "object"
      ? (turnObject as Record<string, unknown>).error
      : null;
  const errorMessage =
    turnErrorObject && typeof turnErrorObject === "object"
      ? (turnErrorObject as Record<string, unknown>).message
      : errorObject && typeof errorObject === "object"
        ? (errorObject as Record<string, unknown>).message
        : null;
  if (typeof errorMessage === "string") {
    const url = observedUrl(errorMessage);
    if (url) route.observedEndpoint = url;
  }
  if (method === "turn/completed") {
    const turnStatus =
      turnObject && typeof turnObject === "object"
        ? (turnObject as Record<string, unknown>).status
        : null;
    route.status = typeof turnStatus === "string" ? turnStatus : "completed";
    route.finishedAt = Date.now();
  }
}
