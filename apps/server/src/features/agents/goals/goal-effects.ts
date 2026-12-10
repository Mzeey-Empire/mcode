import { Data, Effect } from "effect";

/** A goal adapter or command failure, retaining the facade's original rejection. */
export class GoalOperationError extends Data.TaggedError("GoalOperationError")<{
  readonly cause: unknown;
}> {}

/** Suspend a goal operation at the adapter boundary so disposal stops its continuation. */
export function goalOperation<A>(run: () => A | PromiseLike<A>): Effect.Effect<A, GoalOperationError> {
  return Effect.tryPromise({ try: async () => run(), catch: cause => new GoalOperationError({ cause }) });
}
