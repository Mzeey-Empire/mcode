import { Data, Effect, Result } from "effect";
import { runBoundary, type BoundaryRunner } from "@mcode/shared/effect";

/** Diff, snapshot or revert I/O failure retaining the caller's original error. */
export class ProjectDiffError extends Data.TaggedError("ProjectDiffError")<{
  readonly cause: unknown;
}> {}

/** Capture failures from the existing Git, filesystem and writer Promise seams. */
export function diffPromise<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: (cause) => new ProjectDiffError({ cause }) });
}

/** Preserve the Promise and transport error contract at the runtime boundary. */
export async function runDiffEffect<A>(operation: Effect.Effect<A, ProjectDiffError>, runner: Pick<BoundaryRunner<never>, "run"> = { run: runBoundary }): Promise<A> {
  const result = await runner.run(Effect.result(operation));
  if (Result.isFailure(result)) throw result.failure.cause;
  return result.success;
}
