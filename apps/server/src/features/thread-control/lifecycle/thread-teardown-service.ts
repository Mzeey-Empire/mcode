/**
 * Central teardown boundary for resources owned by a single thread.
 */
import { injectable, inject } from "tsyringe";
import { Data, Effect, Result } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { AgentService } from "../../agents/index.js";
import { TerminalBackend, TERMINAL_BACKEND_TOKEN } from "../../terminal/backends/terminal-backend.js";
import { ThreadRepo } from "../persistence/thread-repo.js";

function failureMessage(result: PromiseRejectedResult): string {
  return result.reason instanceof Error ? result.reason.message : String(result.reason);
}

/** Teardown failure retaining the error exposed to Promise callers. */
export class ThreadTeardownError extends Data.TaggedError("ThreadTeardownError")<{
  readonly cause: unknown;
}> {}

/** Tears down active and pooled runtime resources when a thread leaves active use. */
@injectable()
export class ThreadTeardownService {
  constructor(
    @inject(ThreadRepo) private readonly threadRepo: ThreadRepo,
    @inject(AgentService) private readonly agentService: AgentService,
    @inject(TERMINAL_BACKEND_TOKEN) private readonly terminalService: TerminalBackend,
    @inject("EffectRunner", { isOptional: true })
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Stop provider sessions and kill PTYs without deleting persisted thread data. */
  async teardownThread(threadId: string): Promise<void> {
    const result = await this.effectRunner.run(Effect.result(this.teardownThreadEffect(threadId)));
    if (Result.isFailure(result)) throw result.failure.cause;
  }

  /** Join both resource owners before reporting failure or interruption. */
  teardownThreadEffect(threadId: string): Effect.Effect<void, ThreadTeardownError> {
    return Effect.tryPromise({
      try: async () => {
        if (!this.threadRepo.findById(threadId)) return;
        const results = await Promise.allSettled([
          this.agentService.teardownSession(threadId),
          this.terminalService.killByThread(threadId, true),
        ]);
        const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
        if (failures.length > 0) {
          throw new Error(
            `Thread teardown failed for ${threadId}: ${failures.map(failureMessage).join("; ")}`,
          );
        }
      },
      catch: (cause) => new ThreadTeardownError({ cause }),
    }).pipe(Effect.uninterruptible);
  }
}
