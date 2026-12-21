import { Data, Effect, Result } from "effect";
import { runBoundary, type BoundaryRunner } from "@mcode/shared/effect";

/** A startup sentinel could not be acquired. */
export class StartupLockUnavailable extends Data.TaggedError("StartupLockUnavailable")<{ readonly cause: unknown }> {}

/** The server runtime or PTY host could not be resolved. */
export class ServerBinaryUnavailable extends Data.TaggedError("ServerBinaryUnavailable")<{ readonly cause: unknown }> {}

/** A port or server child could not be acquired. */
export class ServerProcessStartFailed extends Data.TaggedError("ServerProcessStartFailed")<{ readonly cause: unknown }> {}

/** A spawned server did not reach readiness. */
export class ServerReadinessFailed extends Data.TaggedError("ServerReadinessFailed")<{ readonly cause: unknown }> {}

/** A discovery lock could not establish server identity. */
export class ServerLockInvalid extends Data.TaggedError("ServerLockInvalid")<{ readonly cause: unknown }> {}

/** Explicit server shutdown failed, possibly alongside startup failure. */
export class ServerShutdownFailed extends Data.TaggedError("ServerShutdownFailed")<{ readonly cause: unknown }> {}

/** Expected failures of desktop server supervision. */
export type ServerSupervisionError =
  | StartupLockUnavailable
  | ServerBinaryUnavailable
  | ServerProcessStartFailed
  | ServerReadinessFailed
  | ServerLockInvalid
  | ServerShutdownFailed;

/** Preserve the existing Promise rejection, including refusal metadata and aggregate causes. */
export async function runServerOperation<A>(
  operation: Effect.Effect<A, ServerSupervisionError>,
  runner: Pick<BoundaryRunner<never>, "run"> = { run: runBoundary },
): Promise<A> {
  const result = await runner.run(Effect.result(operation));
  if (Result.isFailure(result)) throw result.failure.cause;
  return result.success;
}
