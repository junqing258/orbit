/** Typed kernel errors shared with the Orbit service layer. */

export class KernelError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "KernelError";
    this.code = code;
  }
}

export class MissingSessionError extends KernelError {
  constructor(sessionId: string) {
    super("missing_session", `not found: kernel session ${sessionId}`);
    this.name = "MissingSessionError";
  }
}

export class TranscriptConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptConflictError";
  }
}

export class CancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "CancelledError";
  }
}

export function isMissingSessionError(error: unknown): boolean {
  return (
    error instanceof MissingSessionError ||
    (error instanceof Error && error.name === "MissingSessionError")
  );
}
