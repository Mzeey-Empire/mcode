import { Context, Data, Effect, Exit, Fiber, Layer, Result, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";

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

/** Owns cancellation from queue admission until the query settles. */
export function acquirePullRequestQueryController(): {
  controller: AbortController;
  complete(): void;
} {
  const scope = Scope.makeUnsafe();
  let controller!: AbortController;
  let completed = false;
  startBoundary(Effect.acquireRelease(
    Effect.sync(() => (controller = new AbortController())),
    (owned) => Effect.sync(() => { if (!completed) owned.abort(); }),
  ).pipe(Effect.provideService(Scope.Scope, scope)));
  return {
    controller,
    complete: () => {
      completed = true;
      startBoundary(Scope.close(scope, Exit.void));
    },
  };
}

/** Run a controller-owned read, preserving the original Promise rejection. */
export async function runPullRequestQuery<A>(
  controller: AbortController | undefined,
  read: (signal: AbortSignal) => Promise<A>,
  runner?: BoundaryRunner<PullRequestQueryScope>,
  timeoutMs?: number,
): Promise<A> {
  let completed = false;
  const operation = Effect.scoped(Effect.gen(function* () {
    const ownedController = yield* Effect.acquireRelease(
      Effect.sync(() => controller ?? new AbortController()),
      (owned) => Effect.sync(() => { if (!completed) owned.abort(); }),
    );
    if (timeoutMs !== undefined) {
      yield* Effect.acquireRelease(
        Effect.sync(() => setTimeout(() => ownedController.abort(), timeoutMs)),
        (timer) => Effect.sync(() => clearTimeout(timer)),
      );
    }
    const value = yield* Effect.tryPromise({
      try: () => read(ownedController.signal),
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
