import { Data, Effect, Result } from "effect";
import { runBoundary } from "@mcode/shared/effect";

/** An attachment operation failed; Promise callers receive its original cause. */
export class AttachmentStorageError extends Data.TaggedError("AttachmentStorageError")<{
  readonly cause: unknown;
}> {}

/** Capture validation and synchronous filesystem failures without losing their cause. */
export function attachmentOperation<A>(operation: () => A) {
  return Effect.try({ try: operation, catch: (cause) => new AttachmentStorageError({ cause }) });
}

/** Wait for filesystem writes to settle before interruption can run their rollback. */
export function attachmentFileOperation<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: (cause) => new AttachmentStorageError({ cause }) }).pipe(Effect.uninterruptible);
}

/** Adapt attachment effects to the existing Promise and transport error contract. */
export async function runAttachmentEffect<A>(operation: Effect.Effect<A, AttachmentStorageError>): Promise<A> {
  const result = await runBoundary(Effect.result(operation));
  if (Result.isFailure(result)) throw result.failure.cause;
  return result.success;
}
