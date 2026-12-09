import type { CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import { logger } from "@mcode/shared";

/** Receives one batch of canonical events after SQLite saved them. */
export type CommittedCanonicalEventsListener = (events: readonly CanonicalAgentEventEnvelope[]) => void;

const listeners = new Map<CommittedCanonicalEventsListener, boolean>();

/**
 * Observe canonical events once they are durable. Server features that react to turn facts use this instead of the
 * renderer push channel, so they see the same batches every client sees. Returns the unsubscribe function.
 * Replay publication requires an explicit opt-in so recorded endings cannot wake real provider work.
 */
export function subscribeCommittedCanonicalEvents(listener: CommittedCanonicalEventsListener, options: { includeReplays?: boolean } = {}): () => void {
  listeners.set(listener, options.includeReplays === true);
  return () => { listeners.delete(listener); };
}

/** Deliver one saved batch to every observer. A failing observer is logged so it cannot undo or block the save. */
export function notifyCommittedCanonicalEvents(events: readonly CanonicalAgentEventEnvelope[], options: { replay?: boolean } = {}): void {
  if (events.length === 0) return;
  for (const [listener, includeReplays] of listeners) {
    if (options.replay && !includeReplays) continue;
    try {
      listener(events);
    } catch (error) {
      logger.error("Committed canonical event observer failed", { error });
    }
  }
}
