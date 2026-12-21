import { Context, Data, Effect, Fiber, Layer, Result, type Scope } from "effect";
import { runBoundary, type BoundaryRunner } from "@mcode/shared/effect";

/** Server lifetime for draft generation and local Review startup operations. */
export class PullRequestWorkflowScope extends Context.Service<PullRequestWorkflowScope, {
  readonly scope: Scope.Scope;
}>()("@mcode/server/PullRequestWorkflowScope") {}

/** Shares the server runtime without taking ownership of Git or accepted provider turns. */
export const PullRequestWorkflowScopeLive = Layer.effect(PullRequestWorkflowScope)(
  Effect.map(Effect.scope, (scope) => ({ scope })),
);

/** Retains the original failure for the existing Promise and wire boundaries. */
export class PullRequestWorkflowFailure extends Data.TaggedError("PullRequestWorkflowFailure")<{
  readonly cause: unknown;
}> {}

/** Adapts an existing dependency while preserving its thrown failure. */
export function workflowStep<A>(work: () => A | PromiseLike<A>): Effect.Effect<A, PullRequestWorkflowFailure> {
  return Effect.tryPromise({
    try: async () => work(),
    catch: (cause) => new PullRequestWorkflowFailure({ cause }),
  });
}

/** A startup write and its acknowledgement must finish together before interruption. */
export function workflowWrite<A>(write: () => A | PromiseLike<A>): Effect.Effect<A, PullRequestWorkflowFailure> {
  return Effect.uninterruptible(workflowStep(write));
}

/** Runs one workflow in the server scope and unwraps its legacy Promise failure. */
export async function runPullRequestWorkflow<A>(
  operation: Effect.Effect<A, PullRequestWorkflowFailure>,
  runner?: BoundaryRunner<PullRequestWorkflowScope>,
): Promise<A> {
  const result = runner
    ? await runner.run(Effect.gen(function* () {
      const owner = yield* PullRequestWorkflowScope;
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
