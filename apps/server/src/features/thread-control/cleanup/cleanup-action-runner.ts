/**
 * Runs a Project's cleanup actions headless in a worktree checkout before Mcode removes it.
 */

import { inject, injectable } from "tsyringe";
import { Data, Effect, Exit } from "effect";
import { logger } from "@mcode/shared";
import { runBoundary } from "@mcode/shared/effect";
import { WorkspaceEnvironmentService } from "../../projects/index.js";
import type { WorkspaceEnvironmentActionCommandResolution } from "../../projects/environment/workspace-environment-service.js";
import type { TerminalCommandCompletion } from "../../terminal/commands/terminal-command-service.js";

/** Longest time one cleanup action may run before Mcode stops it. */
export const CLEANUP_ACTION_TIMEOUT_MS = 120_000;

/** Most output bytes kept from one cleanup action for the log. */
export const CLEANUP_ACTION_OUTPUT_MAX_BYTES = 64 * 1024;

type ReadyResolution = Extract<WorkspaceEnvironmentActionCommandResolution, { kind: "ready" }>;

/** Cleanup-command boundary failure retaining the original error for diagnostics. */
export class CleanupActionError extends Data.TaggedError("CleanupActionError")<{
  readonly cause: unknown;
}> {}

function cleanupPromise<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: (cause) => new CleanupActionError({ cause }) });
}

/**
 * Runs `runOnCleanup` actions in document order, one at a time, and never rejects.
 * Removal must not depend on these actions: a stuck or failing action would otherwise leak the worktree.
 */
@injectable()
export class CleanupActionRunner {
  constructor(
    @inject(WorkspaceEnvironmentService)
    private readonly environment: Pick<WorkspaceEnvironmentService, "resolveCleanupCommands">,
  ) {}

  /** Run the thread's cleanup actions in its checkout, logging each outcome. */
  async run(threadId: string): Promise<void> {
    return runBoundary(this.runEffect(threadId));
  }

  /** Run in the caller's job fiber, closing prepared commands before interruption settles. */
  runEffect(threadId: string): Effect.Effect<void> {
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      // Resolution prepares every command. Acquire the whole batch atomically so
      // interruption cannot strand a handle before its release is registered.
      const resolutions = yield* Effect.acquireRelease(
        cleanupPromise(() => this.environment.resolveCleanupCommands(threadId, {
          timeoutMs: CLEANUP_ACTION_TIMEOUT_MS,
          outputMaxBytes: CLEANUP_ACTION_OUTPUT_MAX_BYTES,
        })),
        (prepared, exit) => Exit.isSuccess(exit) ? Effect.void : Effect.forEach(prepared, (resolution) =>
          resolution.kind === "ready" ? this.closeInterrupted(threadId, resolution) : Effect.void,
        { discard: true }),
      );
      for (const resolution of resolutions) yield* this.runOneEffect(threadId, resolution);
    })).pipe(Effect.catchTag("CleanupActionError", (error) => Effect.sync(() => {
      logger.warn("Cleanup actions unavailable", { threadId, error: errorMessage(error.cause) });
    })));
  }

  private runOneEffect(threadId: string, resolution: WorkspaceEnvironmentActionCommandResolution): Effect.Effect<void, CleanupActionError> {
    return Effect.gen(function* () {
      const actionId = resolution.action.id;
      if (resolution.kind !== "ready") {
        logger.warn("Cleanup action skipped", { threadId, actionId, reason: resolution.kind });
        return;
      }
      if (resolution.approval) {
        // Shared commands still require approval when run headless.
        yield* cleanupPromise(() => resolution.command.close());
        logger.warn("Cleanup action skipped", { threadId, actionId, reason: "approval_required" });
        return;
      }
      yield* cleanupPromise(() => resolution.command.start()).pipe(
        Effect.tap((completion) => Effect.sync(() => logCompletion(threadId, actionId, completion))),
        Effect.catchTag("CleanupActionError", (error) => Effect.sync(() => {
          logger.warn("Cleanup action failed", { threadId, actionId, error: errorMessage(error.cause) });
        })),
      );
    });
  }

  private closeInterrupted(threadId: string, resolution: ReadyResolution): Effect.Effect<void> {
    return cleanupPromise(() => resolution.command.close()).pipe(
      Effect.asVoid,
      Effect.catchTag("CleanupActionError", (error) => Effect.sync(() => {
        logger.warn("Cleanup action close failed", { threadId, actionId: resolution.action.id, error: errorMessage(error.cause) });
      })),
    );
  }
}

function logCompletion(threadId: string, actionId: string, completion: TerminalCommandCompletion): void {
  const exitCode = completion.kind === "exited" ? completion.exitCode : null;
  if (completion.kind === "exited" && exitCode === 0) {
    logger.info("Cleanup action finished", { threadId, actionId, exitCode });
    return;
  }
  logger.warn("Cleanup action failed", {
    threadId,
    actionId,
    outcome: completion.kind,
    exitCode,
    output: completion.output,
    outputTruncated: completion.outputTruncated,
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
