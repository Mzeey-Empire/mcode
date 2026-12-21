import { Data, Effect, Result } from "effect";
import { runBoundary, type AbortableBoundaryRunner } from "@mcode/shared/effect";

/** Failures retain their original MCP or service error until the tool boundary. */
export class ToolkitOperationError extends Data.TaggedError("ToolkitOperationError")<{ cause: unknown }> {}

/** Captures synchronous authority, argument and projection failures. */
export function toolkitAttempt<A>(evaluate: () => A) {
  return Effect.try({ try: evaluate, catch: (cause) => new ToolkitOperationError({ cause }) });
}

/** Captures external failures and propagates fiber interruption to the operation. */
export function toolkitExternal<A>(evaluate: (signal: AbortSignal) => PromiseLike<A>) {
  return Effect.tryPromise({ try: evaluate, catch: (cause) => new ToolkitOperationError({ cause }) });
}

function awaitAbort(signal: AbortSignal): Effect.Effect<never> {
  return Effect.callback((resume) => {
    const abort = () => resume(Effect.interrupt);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", abort));
  });
}

/** Runs a call on the application runner, preserving protocol errors and cancellation. */
export async function runToolkitEffect<A>(
  program: Effect.Effect<A, ToolkitOperationError>,
  signal: AbortSignal,
  runner?: Pick<AbortableBoundaryRunner<never>, "runWithSignal">,
): Promise<A> {
  const guarded = Effect.suspend(() => signal.aborted ? Effect.interrupt : Effect.result(program));
  try {
    const result = await (runner
      ? runner.runWithSignal(guarded, signal)
      : runBoundary(Effect.raceFirst(guarded, awaitAbort(signal))));
    signal.throwIfAborted();
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  }
}
