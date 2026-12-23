/**
 * Thrown for a reply that belongs to a replay generation the client has already left. The reply is
 * obsolete, not broken: callers discard it and the current generation's own load supplies the data.
 */
export class ReplayGenerationChangedError extends Error {
  constructor() {
    super("Replay generation changed");
    this.name = "ReplayGenerationChangedError";
  }
}
