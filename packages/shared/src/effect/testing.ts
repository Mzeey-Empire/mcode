import { Effect, Layer } from "effect";

/**
 * Runs `effect` against `layer` inside one scope and resolves with its result.
 *
 * The layer's resources are released when the scope closes, before the Promise
 * settles, so a test can read what a release changed straight after `await`.
 * Rejects with the effect's failure. Plain Vitest has no Effect runner, and
 * `@effect/vitest` needs a newer Vitest, so tests use this instead.
 *
 * Test-only: production code runs effects through the boundary runner.
 */
export function runWithLayer<A, E, R, LE>(effect: Effect.Effect<A, E, R>, layer: Layer.Layer<R, LE>): Promise<A> {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(layer);
        return yield* Effect.provide(effect, context);
      }),
    ),
  );
}
