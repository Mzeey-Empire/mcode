import { inject, injectable } from "tsyringe";
import { Effect, Exit, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { ThreadCompletionResult } from "@mcode/contracts/ws/methods";

interface CompletionHold {
  timerScope: Scope.Closeable | null;
  result: Promise<ThreadCompletionResult>;
  resolve: (result: ThreadCompletionResult) => void;
}

/** Owns cancellable completion delays without changing durable thread state. */
@injectable()
export class CompletionHolds {
  private readonly holds = new Map<string, CompletionHold>();
  private readonly scope = Scope.makeUnsafe();
  private stopped = false;

  constructor(
    @inject("EffectRunner", { isOptional: true })
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Join an existing request or commit once its requested delay has elapsed. */
  complete(threadId: string, holdMs: number, commit: () => Promise<ThreadCompletionResult>): Promise<ThreadCompletionResult> {
    if (this.stopped) return Promise.resolve({ ok: false, refusal: "cancelled" });
    const existing = this.holds.get(threadId);
    if (existing) return existing.result;
    if (holdMs === 0) return commit();

    let resolve!: (result: ThreadCompletionResult) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<ThreadCompletionResult>((resolveResult, rejectResult) => {
      resolve = resolveResult;
      reject = rejectResult;
    });
    const timerScope = Scope.forkUnsafe(this.scope);
    const hold: CompletionHold = { timerScope, result: promise, resolve };
    this.holds.set(threadId, hold);
    // Completion tests advance Node's fake timers; Effect owns the timer's release.
    this.effectRunner.start(Effect.acquireRelease(
      Effect.sync(() => setTimeout(() => {
        hold.timerScope = null;
        this.effectRunner.start(Scope.close(timerScope, Exit.void));
        commit().then(
          (result) => {
            this.holds.delete(threadId);
            resolve(result);
          },
          (error: unknown) => {
            this.holds.delete(threadId);
            reject(error);
          },
        );
      }, holdMs)),
      (timer) => Effect.sync(() => {
        clearTimeout(timer);
        if (hold.timerScope === null) return;
        hold.timerScope = null;
        this.holds.delete(threadId);
        hold.resolve({ ok: false, refusal: "cancelled" });
      }),
    ).pipe(Scope.provide(timerScope)));
    return promise;
  }

  /** Cancel a waiting request; a commit already under its reservation must finish. */
  cancel(threadId: string): boolean {
    const hold = this.holds.get(threadId);
    if (!hold || hold.timerScope === null) return false;
    this.effectRunner.start(Scope.close(hold.timerScope, Exit.void));
    return true;
  }

  /** Discard waiting requests when their server owner stops. */
  stop(): void {
    this.stopped = true;
    this.effectRunner.start(Scope.close(this.scope, Exit.void));
  }
}
