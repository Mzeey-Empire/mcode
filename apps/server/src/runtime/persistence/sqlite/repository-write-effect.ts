import * as NodeCrypto from "node:crypto";
import { Effect } from "effect";
import { DatabaseWriteOutcomeUnknown, DatabaseWriterAdmissionFull } from "./application-database-writer.js";
import { PersistenceAdmissionFull, PersistenceOperationError, PersistenceOutcomeUnknown, type PersistenceFailure } from "./database-writer.js";

/** Keeps repository writes on the Promise facade until their committed notifications finish. */
export function repositoryWriteEffect<A>(operation: string, run: () => Promise<A>): Effect.Effect<A, PersistenceFailure> {
  return Effect.suspend(() => {
    const operationId = NodeCrypto.randomUUID();
    return Effect.tryPromise({
      try: run,
      catch: (cause) => {
        const context = { operation, operationId, cause, phase: "acknowledgement" as const };
        if (cause instanceof DatabaseWriterAdmissionFull) return new PersistenceAdmissionFull({ ...context, phase: "admission" });
        if (cause instanceof DatabaseWriteOutcomeUnknown) return new PersistenceOutcomeUnknown(context);
        // The Promise facade does not expose the writer's private worker-loss classification or failure phase.
        return new PersistenceOperationError(context);
      },
    });
  }).pipe(Effect.uninterruptible);
}
