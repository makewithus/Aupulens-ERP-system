/**
 * Typed error class for PRD §70 Describe & Approve engine.
 */
export class CommandError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CommandError";
  }
}

