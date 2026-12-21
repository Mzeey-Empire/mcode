import { runBoundary } from "@mcode/shared/effect";
import { Deferred, Effect, Result } from "effect";

/** Keeps Node fake timers while releasing a pending recovery delay on interruption. */
export function recoveryDelay(ms: number): Effect.Effect<void> {
  return Effect.scoped(Effect.gen(function* () {
    const elapsed = yield* Deferred.make<void>();
    yield* Effect.acquireRelease(
      Effect.sync(() => setTimeout(() => Deferred.doneUnsafe(elapsed, Effect.void), ms)),
      (timer) => Effect.sync(() => clearTimeout(timer)),
    );
    yield* Deferred.await(elapsed);
  }));
}

/** Maps expected callback failures back to the existing Promise facade. */
export async function runRecoveryOperation(operation: Effect.Effect<void, unknown>): Promise<void> {
  const result = await runBoundary(Effect.result(operation));
  if (Result.isFailure(result)) throw result.failure;
}
