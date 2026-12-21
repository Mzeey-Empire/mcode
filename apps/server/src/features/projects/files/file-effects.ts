import { Data, Effect, Result } from "effect";
import { runBoundary, type BoundaryRunner } from "@mcode/shared/effect";

/** File operation failure retaining the error exposed to Promise callers. */
export class WorkspaceFileError extends Data.TaggedError("WorkspaceFileError")<{
  readonly cause: unknown;
}> {}

/** Capture synchronous validation and filesystem failures with their original cause. */
export function fileOperation<A>(operation: () => A) {
  return Effect.try({ try: operation, catch: (cause) => new WorkspaceFileError({ cause }) });
}

/** Capture failures from the existing filesystem and Git Promise seams. */
export function filePromise<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: (cause) => new WorkspaceFileError({ cause }) });
}

/** Preserve the Promise and transport error contract at the runtime boundary. */
export async function runFileEffect<A>(operation: Effect.Effect<A, WorkspaceFileError>, runner: Pick<BoundaryRunner<never>, "run"> = { run: runBoundary }): Promise<A> {
  const result = await runner.run(Effect.result(operation));
  if (Result.isFailure(result)) throw result.failure.cause;
  return result.success;
}
