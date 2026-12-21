import { Context, Data, Effect, Layer, type Scope } from "effect";
import { startBoundary, type BoundaryRunner } from "@mcode/shared/effect";

/** Server lifetime for mutation polling and attachment staging. */
export class PullRequestMutationScope extends Context.Service<PullRequestMutationScope, {
  readonly scope: Scope.Scope;
}>()("@mcode/server/PullRequestMutationScope") {}

/** Acquire mutation resource ownership in the server's existing runtime. */
export const PullRequestMutationScopeLive = Layer.effect(PullRequestMutationScope)(
  Effect.map(Effect.scope, (scope) => ({ scope })),
);

class PullRequestMutationFailure extends Data.TaggedError("PullRequestMutationFailure")<{
  readonly cause: unknown;
}> {}

/** Keep an accepted write alive independently of its caller and preserve its original failure. */
export async function runPullRequestMutation<A>(
  write: (signal: AbortSignal) => Promise<A>,
  runner: Pick<BoundaryRunner<never>, "start"> = { start: startBoundary },
): Promise<A> {
  return new Promise<A>((resolve, reject) => {
    runner.start(Effect.uninterruptible(Effect.match(Effect.tryPromise({
      try: write,
      catch: (cause) => new PullRequestMutationFailure({ cause }),
    }), {
      onSuccess: resolve,
      onFailure: (failure) => reject(failure.cause),
    })));
  });
}
