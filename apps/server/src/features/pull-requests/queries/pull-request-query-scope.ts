import { Context, Data, Effect, Fiber, Layer, Result, type Scope } from "effect";
import { runBoundary, type BoundaryRunner } from "@mcode/shared/effect";

/** Server lifetime shared by query operations and their independent shared reads. */
export class PullRequestQueryScope extends Context.Service<PullRequestQueryScope, {
  readonly scope: Scope.Scope;
}>()("@mcode/server/PullRequestQueryScope") {}

/** Acquire query ownership in the existing server runtime. */
export const PullRequestQueryScopeLive = Layer.effect(PullRequestQueryScope)(
  Effect.map(Effect.scope, (scope) => ({ scope })),
);

class PullRequestQueryError extends Data.TaggedError("PullRequestQueryError")<{
  readonly cause: unknown;
}> {}

/** Run a controller-owned read, preserving the original Promise rejection. */
export async function runPullRequestQuery<A>(
  controller: AbortController,
  read: (signal: AbortSignal) => Promise<A>,
  runner?: BoundaryRunner<PullRequestQueryScope>,
): Promise<A> {
  let completed = false;
  const operation = Effect.scoped(Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.succeed(controller),
      (owned) => Effect.sync(() => { if (!completed) owned.abort(); }),
    );
    const value = yield* Effect.tryPromise({
      try: () => read(controller.signal),
      catch: (cause) => new PullRequestQueryError({ cause }),
    });
    completed = true;
    return value;
  }));
  const result = runner
    ? await runner.run(Effect.gen(function* () {
      const owner = yield* PullRequestQueryScope;
      return yield* Effect.scoped(Effect.gen(function* () {
        const fiber = yield* Effect.acquireRelease(
          Effect.forkIn(Effect.result(operation), owner.scope, { startImmediately: true }),
          Fiber.interrupt,
        );
        return yield* Fiber.join(fiber);
      }));
    }))
    : await runBoundary(Effect.result(operation));
  if (Result.isFailure(result)) throw result.failure.cause;
  return result.success;
}
