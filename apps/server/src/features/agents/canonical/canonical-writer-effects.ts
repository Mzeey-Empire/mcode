import { Effect } from "effect";
import type { PersistenceOperationError } from "../../../runtime/persistence/sqlite/database-writer.js";

/** Retries classified busy writes five times, preserving the final attempt's cause. */
export function withSQLiteBusyRetry<A>(work: Effect.Effect<A, PersistenceOperationError>): Effect.Effect<A, PersistenceOperationError> {
  return Effect.gen(function* () {
    for (const delayMs of [10, 30, 90, 270, 500]) {
      const result = yield* Effect.result(work);
      if (result._tag === "Success") return result.success;
      const error = result.failure.cause;
      if (!(error instanceof Error && "code" in error
        && typeof error.code === "string" && error.code.startsWith("SQLITE_BUSY"))) {
        return yield* Effect.fail(result.failure);
      }
      yield* Effect.sleep(delayMs);
    }
    return yield* work;
  });
}

/** Keeps the writer's immediate batching boundary cancellable by its runtime. */
export const canonicalWriterImmediate: Effect.Effect<void> = Effect.callback<void>((resume) => {
  const immediate = setImmediate(() => resume(Effect.void));
  return Effect.sync(() => clearImmediate(immediate));
});
