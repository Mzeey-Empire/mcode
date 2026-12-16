import { Data, Effect } from "effect";

/** A goal adapter or command failure, retaining the facade's original rejection. */
export class GoalOperationError extends Data.TaggedError("GoalOperationError")<{
  readonly cause: unknown;
}> {}

/** Suspend a goal operation at the adapter boundary so disposal stops its continuation. */
export function goalOperation<A>(run: () => A | PromiseLike<A>): Effect.Effect<A, GoalOperationError> {
  return Effect.tryPromise({ try: async () => run(), catch: cause => new GoalOperationError({ cause }) });
}

/** Retain the original provider rejection at the goal feature boundary. */
export function goalProviderOperation<A>(program: Effect.Effect<A, { readonly cause: unknown }>): Effect.Effect<A, GoalOperationError> {
  return program.pipe(Effect.mapError(error => new GoalOperationError({ cause: error.cause })));
}
