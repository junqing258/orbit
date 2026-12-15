import type { ApprovalRequestPayload, StreamDelta } from "./types";
import type { AgentEvent } from "./kernel/interface";
import { type ActiveTaskRef, AppState, sessionStatusForTask } from "./state";
import { finishDeletion } from "./bot/session-tool-service";

function takeTerminalTask(
  tasks: Map<string, ActiveTaskRef>,
  completed: Set<string>,
  sessionId: string,
  nativeTurnId: string,
): ActiveTaskRef | null {
  const key = `${sessionId}\u0000${nativeTurnId}`;
  if (completed.has(key)) return null;
  const active = tasks.get(sessionId);
  if (!active) return null;
  if (active.nativeTurnId.length > 0 && active.nativeTurnId !== nativeTurnId) {
    return null;
  }
  completed.add(key);
  tasks.delete(sessionId);
  return active;
}

export const eventBridgeInternals = { takeTerminalTask };

/** Subscribes to every registered engine once and translates native IDs into
 * Orbit IDs, batches stream deltas into ~24ms windows, and emits UI events. */
export function spawnEventBridge(state: AppState): void {
  if (state.eventBridgeInstalled) return;
  state.eventBridgeInstalled = true;
  const deltaBuffer: StreamDelta[] = [];
  let flushTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
    if (deltaBuffer.length === 0) return;
    const batch = deltaBuffer.splice(0);
    state.emit("agent:stream_batch", batch);
  }, 24);

  const pushDelta = (delta: StreamDelta) => {
    const last = deltaBuffer[deltaBuffer.length - 1];
    if (
      last &&
      last.sessionId === delta.sessionId &&
      last.itemId === delta.itemId &&
      last.kind === delta.kind
    ) {
      last.delta += delta.delta;
      return;
    }
    if (deltaBuffer.length >= 2048) {
      // Keep memory bounded; the UI recovery path re-reads persisted state.
      deltaBuffer.shift();
    }
    deltaBuffer.push(delta);
  };

  const completedTurns = new Set<string>();
  let activePumps = 0;
  const closeFlush = () => {
    activePumps -= 1;
    if (activePumps <= 0 && flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
  };
  const pump = async (engine: "codex" | "orbit", kernel: ReturnType<AppState["resolveKernel"]>) => {
    activePumps += 1;
    try {
      for await (const event of kernel.subscribeEvents()) {
        await handleEvent(state, event, completedTurns, pushDelta);
      }
    } catch (error) {
      console.warn(`${engine} event bridge stopped: ${String(error)}`);
    } finally {
      closeFlush();
    }
  };
  void pump("codex", state.resolveKernel("codex"));
  void pump("orbit", state.resolveKernel("orbit"));
}

async function handleEvent(
  state: AppState,
  event: AgentEvent,
  completedTurns: Set<string>,
  pushDelta: (delta: StreamDelta) => void,
): Promise<void> {
  switch (event.kind) {
    case "session_title_updated": {
      const orbitSessionId =
        state.nativeToOrbitSession.get(event.sessionId) ?? null;
      if (!orbitSessionId) return;
      if (state.db.updateAutoSessionTitle(orbitSessionId, event.title)) {
        const session = state.db.getSession(orbitSessionId);
        if (session) {
          state.emit("session:title_updated", {
            sessionId: orbitSessionId,
            title: session.title,
            updatedAt: session.updatedAt,
          });
        }
      }
      return;
    }
    case "stream_delta": {
      const delta = { ...event.delta };
      delta.sessionId =
        state.nativeToOrbitSession.get(delta.sessionId) ?? delta.sessionId;
      const active = state.activeTasksBySession.get(delta.sessionId);
      if (active) delta.taskId = active.taskId;
      pushDelta(delta);
      return;
    }
    case "item_upsert": {
      const item = { ...event.item };
      item.sessionId =
        state.nativeToOrbitSession.get(item.sessionId) ?? item.sessionId;
      const active = state.activeTasksBySession.get(item.sessionId);
      const orbitTaskId = active?.taskId ?? null;
      item.taskId = orbitTaskId;
      let emitted = item;
      try {
        emitted = state.db.upsertMessage(
          item.sessionId,
          orbitTaskId,
          item.nativeItemId,
          item.role,
          item.msgType,
          item.content,
        );
      } catch (error) {
        console.warn(`failed to persist agent item: ${String(error)}`);
      }
      state.emit("agent:item_upsert", emitted);
      state.orbitEvents.send({ type: "item_upsert", item: emitted });
      return;
    }
    case "approval_requested": {
      const request: ApprovalRequestPayload = { ...event.request };
      request.sessionId =
        state.nativeToOrbitSession.get(request.sessionId) ?? request.sessionId;
      const list = state.pendingApprovalsBySession.get(request.sessionId) ?? [];
      list.push(request);
      state.pendingApprovalsBySession.set(request.sessionId, list);
      try {
        state.db.updateSessionStatus(request.sessionId, "waiting_approval");
      } catch {
        // Session may have been deleted concurrently.
      }
      state.emit("agent:approval_requested", request);
      state.orbitEvents.send({ type: "approval_requested", request });
      return;
    }
    case "token_usage_updated": {
      const usage = { ...event.usage };
      usage.sessionId =
        state.nativeToOrbitSession.get(usage.sessionId) ?? usage.sessionId;
      const active = state.activeTasksBySession.get(usage.sessionId);
      if (active) usage.taskId = active.taskId;
      state.emit("agent:token_usage_updated", usage);
      return;
    }
    case "task_status_changed": {
      let sessionId = event.sessionId;
      const orbitSessionId = state.nativeToOrbitSession.get(sessionId);
      if (orbitSessionId) sessionId = orbitSessionId;
      const active = takeTerminalTask(
        state.activeTasksBySession,
        completedTurns,
        sessionId,
        event.taskId,
      );
      if (!active) return;
      const taskId = active.taskId;
      state.runtimePool.decrementActiveTasks(active.runtimeId);
      try {
        state.db.updateTaskStatus(taskId, event.status, event.errorMessage);
      } catch {
        // Task row may already be gone.
      }
      const sessionStatus = sessionStatusForTask(event.status);
      try {
        state.db.updateSessionStatus(sessionId, sessionStatus);
      } catch {
        // Session may be gone.
      }
      state.pendingApprovalsBySession.delete(sessionId);
      await finishDeletion(state, sessionId, taskId, event.status);
      state.emit("task:status_changed", {
        sessionId,
        taskId,
        status: event.status,
        errorMessage: event.errorMessage,
      });
      state.orbitEvents.send({
        type: "task_status_changed",
        sessionId,
        taskId,
        status: event.status,
        errorMessage: event.errorMessage,
      });
      return;
    }
    case "runtime_status_changed": {
      state.runtimePool.updateStatus(event.runtimeId, event.status);
      if (event.status === "failed" || event.status === "stopped") {
        state.runtimeEngines.delete(event.runtimeId);
        for (const [sessionId, runtimeId] of state.sessionRuntimeMap) {
          if (runtimeId === event.runtimeId) {
            state.sessionRuntimeMap.delete(sessionId);
          }
        }
        const affected = [...state.activeTasksBySession.entries()].filter(
          ([, task]) => task.runtimeId === event.runtimeId,
        );
        for (const [sessionId, task] of affected) {
          state.activeTasksBySession.delete(sessionId);
          state.pendingApprovalsBySession.delete(sessionId);
          state.runtimePool.decrementActiveTasks(event.runtimeId);
          const error = event.message ?? "运行时已停止";
          try {
            state.db.updateTaskStatus(task.taskId, "failed", error);
            state.db.updateSessionStatus(sessionId, "error");
          } catch {
            // Rows may already be gone.
          }
          await finishDeletion(state, sessionId, task.taskId, "failed");
          state.emit("task:status_changed", {
            sessionId,
            taskId: task.taskId,
            status: "failed",
            errorMessage: error,
          });
          state.orbitEvents.send({
            type: "task_status_changed",
            sessionId,
            taskId: task.taskId,
            status: "failed",
            errorMessage: error,
          });
        }
      }
      state.emit("runtime:status_changed", {
        runtimeId: event.runtimeId,
        providerId: event.providerId,
        configVersion: event.configVersion,
        status: event.status,
        message: event.message,
      });
      return;
    }
    case "task_files_updated": {
      state.emit("diff:task_files_updated", {
        sessionId: event.sessionId,
        taskId: event.taskId,
        files: event.files,
      });
      return;
    }
  }
}
