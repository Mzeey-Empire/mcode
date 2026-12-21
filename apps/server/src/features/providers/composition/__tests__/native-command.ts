import { runBoundary } from "@mcode/shared/effect";
import { Effect, Result } from "effect";

/** Execute a native command at the test seam while preserving existing rejection assertions. */
export function runNativeCommand<Value>(command: Effect.Effect<Value, { readonly cause: unknown }>): Promise<Value> {
  return runBoundary(Effect.result(command)).then((result) => {
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  });
}
