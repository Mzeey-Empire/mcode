import type { ProviderEventSinkPort } from "../../host-ports.js";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { Data, Effect } from "effect";
import {
  CanonicalLiveEventPublisher,
  type CanonicalLiveEventRouting,
} from "../canonical-live-event-publisher.js";

/** Identifies the canonical turn execution that owns Claude live events. */
export type ClaudeCanonicalEventRouting = CanonicalLiveEventRouting;

/** A canonical submission failure, retaining the sink's original cause. */
export class ClaudeDeliveryFailed extends Data.TaggedError("ClaudeDeliveryFailed")<{ readonly cause: unknown }> {}

/** Serializes Claude live events through the provider-neutral canonical publisher. */
export class ClaudeCanonicalEventPublisher extends CanonicalLiveEventPublisher {
  constructor(sink: ProviderEventSinkPort, onFailure?: (routing: ClaudeCanonicalEventRouting, error: Error) => void, runner?: BoundaryRunner<never>) {
    super("unbounded", "claude", sink, onFailure, "provider", runner ? (delivery) => new Promise<void>((resolve, reject) => {
      // Admission already succeeded; cancellation must not abandon its durable receipt.
      runner.start(Effect.tryPromise({ try: delivery, catch: (cause) => new ClaudeDeliveryFailed({ cause }) })
        .pipe(Effect.match({ onSuccess: resolve, onFailure: (failure) => reject(failure.cause) }), Effect.uninterruptible));
    }) : undefined);
  }
}
