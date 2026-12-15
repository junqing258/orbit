/** Codex app-server specific error classification (legacy engine). */
export function isMissingThreadError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    message.includes("thread not found") ||
    message.includes("no rollout found for thread id")
  );
}
