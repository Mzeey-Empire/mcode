import type { NativeClaudeProviderBoundary } from "../../../../index.js";
import { runBoundary } from "@mcode/shared/effect";
import { Effect, Result } from "effect";

/** Runs a native command at an existing suite's Promise invocation seam. */
export function runClaudeCommand<A>(program: Effect.Effect<A, { readonly cause: unknown }>): Promise<A> {
  return runBoundary(Effect.result(program)).then((result) => {
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  });
}

/** Executes native completion at the existing suites' Promise invocation seam. */
export function completeClaude(provider: Pick<NativeClaudeProviderBoundary, "complete">, ...input: Parameters<NativeClaudeProviderBoundary["complete"]>): Promise<string> {
  return runClaudeCommand(provider.complete(...input));
}
