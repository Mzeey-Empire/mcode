import { logger } from "@mcode/shared";
import { Cause, Data, Effect, Exit, Fiber, Result, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { effectiveAutoCompleteOnMerge, type Thread } from "@mcode/contracts/models/thread";
import { threadAttentionNeedsUser, type ThreadAttention } from "@mcode/contracts/models/thread-attention";
import { pullRequestsSettledMerged, type ThreadPullRequest, type ThreadPullRequestState } from "@mcode/contracts/models/thread-pull-request";
import type { ThreadRepo } from "../persistence/thread-repo.js";
import type { ThreadAttentionService } from "../attention/thread-attention-service.js";
import type { ThreadCompletionService } from "./thread-completion-service.js";
import type { PullRequestLinkFunnel } from "../../pull-requests/links/pull-request-link-funnel.js";
import type { SettingsService } from "../../settings/settings-service.js";
import { subscribeThreadActivity } from "../persistence/thread-activity.js";

/** Facts that can change whether a thread qualifies for automatic completion. */
export type AutoCompleteStateInput = Pick<Thread,
  "deleted_at" | "user_completed_at" | "auto_complete_on_merge" | "auto_complete_paused_at" | "pull_requests"
> & {
  attention: ThreadAttention | null;
  completeOnPrMerge: boolean;
  pendingNotice?: boolean;
  userStopped?: boolean;
};

/**
 * inactive: the thread is deleted or already closed.
 * off: automatic completion is disabled by the effective setting.
 * held: reopening holds automatic completion.
 * waiting-for-merge: no PR merged, or a link is open, draft, or unresolved.
 * waiting-for-notice: a pending or claimed PR notice must be delivered.
 * waiting-for-user: attention is unknown or something needs the user.
 * ready: the thread can complete automatically.
 *
 * Held enters on reopen, by hand or by sending a message to a closed thread.
 * Its hold snapshot remembers the PRs linked when it began, or when first observed for an older build's hold.
 * It leaves only when a PR outside that set is linked
 * or a remembered PR changes state. Forgetting and re-linking the same PR keeps the hold.
 * Held is stored as auto_complete_paused_at, whose name stays because older builds share the database.
 */
export type AutoCompleteState = "inactive" | "off" | "held" | "waiting-for-merge" | "waiting-for-notice" | "waiting-for-user" | "ready";

/** Auto-completion failure retaining the original read or completion error. */
export class ThreadAutoCompletionError extends Data.TaggedError("ThreadAutoCompletionError")<{
  readonly cause: unknown;
}> {}

function autoCompletionPromise<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: (cause) => new ThreadAutoCompletionError({ cause }) });
}

/** Explain the auto-complete state from the current durable facts. */
export function autoCompleteState(facts: AutoCompleteStateInput): AutoCompleteState {
  if (facts.deleted_at !== null || facts.user_completed_at !== null) return "inactive";
  if (!effectiveAutoCompleteOnMerge(facts, facts.completeOnPrMerge)) return "off";
  if (facts.auto_complete_paused_at !== null) return "held";
  if (!pullRequestsSettledMerged(facts.pull_requests)) return "waiting-for-merge";
  if (facts.pendingNotice && !facts.userStopped) return "waiting-for-notice";
  if (!facts.attention || threadAttentionNeedsUser(facts.attention)) return "waiting-for-user";
  return "ready";
}

/** Level-triggered completion from committed thread facts, with one flight per thread. */
export class ThreadAutoCompleteService {
  private readonly inFlight = new Set<string>();
  private readonly queued = new Set<string>();
  private readonly expected = new Map<string, string>();
  private readonly retries = new Map<string, { attempt: number; dueAt: number; scope: Scope.Closeable }>();
  private readonly scope = Scope.makeUnsafe();
  private readonly subscriptions = Scope.forkUnsafe(this.scope);
  private started = false;
  private stopped = false;
  private stopping: Promise<void> | undefined;

  constructor(
    private readonly threads: Pick<ThreadRepo, "findById" | "listAutoCompleteCandidates" | "hasPendingPullRequestNotices" | "hasUnrepairedPullRequestLinks" | "onAutoCompleteOverrideChanged">,
    private readonly attention: Pick<ThreadAttentionService, "get" | "onPublished">,
    private readonly completion: Pick<ThreadCompletionService, "complete" | "setAutoCompletionGuard">,
    private readonly funnel: Pick<PullRequestLinkFunnel, "onChanged">,
    private readonly settings: Pick<SettingsService, "get" | "on">,
    private readonly closedLinks?: {
      read: (pr: ThreadPullRequest, threadId: string) => Promise<ThreadPullRequestState>;
      userStopped?: (threadId: string) => boolean;
    },
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {
    completion.setAutoCompletionGuard((id) => {
      const thread = this.threads.findById(id);
      return !this.stopped && thread !== null && this.state(thread) === "ready"
        && this.expected.get(id) === this.fingerprint(thread);
    });
  }

  private fingerprint(thread: Thread): string {
    return JSON.stringify([thread.updated_at, thread.pull_requests.map((pr) => [pr.repository, pr.number, pr.linkVersion, pr.state])]);
  }

  private state(thread: Thread): AutoCompleteState {
    const state = autoCompleteState({ ...thread, attention: this.attention.get(thread.id),
      completeOnPrMerge: this.settings.get().thread.completion.completeOnPrMerge,
      pendingNotice: this.threads.hasPendingPullRequestNotices(thread.id),
      userStopped: this.closedLinks?.userStopped?.(thread.id) ?? false });
    return state === "ready" && this.threads.hasUnrepairedPullRequestLinks(thread.id) ? "waiting-for-merge" : state;
  }

  /** Connect every decision input and reconcile already-merged threads on startup. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    const hint = (threadId: string) => {
      void this.evaluate(threadId).catch((error: unknown) => {
        logger.error("Thread auto-completion failed", { threadId, error: error instanceof Error ? error.message : String(error) });
      });
    };
    let enabled = this.settings.get().thread.completion.completeOnPrMerge;
    const sweep = () => {
      for (const thread of this.threads.listAutoCompleteCandidates()) hint(thread.id);
    };
    const subscriptions = [
      () => this.attention.onPublished(hint),
      () => this.threads.onAutoCompleteOverrideChanged(hint),
      () => this.funnel.onChanged(hint),
      // Retry refused completion even when activity leaves the deduplicated attention value unchanged.
      () => subscribeThreadActivity(hint),
      () => this.settings.on("change", (next) => {
        const nextEnabled = next.thread.completion.completeOnPrMerge;
        if (!enabled && nextEnabled) sweep();
        enabled = nextEnabled;
      }),
    ];
    this.effectRunner.start(Effect.gen(function* () {
      for (const subscribe of subscriptions) {
        yield* Effect.acquireRelease(Effect.sync(subscribe), (unsubscribe) => Effect.sync(unsubscribe));
      }
    }).pipe(Scope.provide(this.subscriptions)));
    sweep();
  }

  /** Re-read current facts; completion refusals wait for the next hint without a timer. */
  async evaluate(threadId: string): Promise<void> {
    if (this.stopped) return;
    const exit = await this.effectRunner.run(this.evaluateEffect(threadId).pipe(
      Effect.result,
      Effect.forkIn(this.scope, { startImmediately: true }),
      Effect.flatMap(Fiber.await),
    ));
    if (Exit.isFailure(exit)) {
      if (Cause.hasInterruptsOnly(exit.cause)) return;
      throw Cause.squash(exit.cause);
    }
    if (Result.isFailure(exit.value)) throw exit.value.failure.cause;
  }

  private evaluateEffect(threadId: string): Effect.Effect<void, ThreadAutoCompletionError> {
    return Effect.gen({ self: this }, function* () {
      if (this.stopped) return;
      if (this.inFlight.has(threadId)) {
        this.queued.add(threadId);
        return;
      }
      const retry = this.retries.get(threadId);
      if (retry && Date.now() < retry.dueAt) return;
      const thread = this.threads.findById(threadId);
      if (!thread || this.state(thread) !== "ready") return;
      this.inFlight.add(threadId);
      this.expected.set(threadId, this.fingerprint(thread));
      let reevaluate = false;
      const result = yield* Effect.result(Effect.gen({ self: this }, function* () {
        if (!(yield* this.verifyClosedLinks(thread))) return;
        const current = this.threads.findById(threadId);
        if (!current || this.fingerprint(current) !== this.expected.get(threadId)) {
          this.queued.add(threadId);
          return;
        }
        // Once completion admits a mutation, its acknowledged outcome must settle before shutdown continues.
        yield* autoCompletionPromise(() => this.completion.complete(threadId, 0, "auto")).pipe(Effect.uninterruptible);
      }).pipe(Effect.ensuring(Effect.sync(() => {
        this.inFlight.delete(threadId);
        this.expected.delete(threadId);
        reevaluate = this.queued.delete(threadId);
      }))));
      if (reevaluate) yield* this.evaluateEffect(threadId);
      if (Result.isFailure(result)) return yield* Effect.fail(result.failure);
    });
  }

  private verifyClosedLinks(thread: Thread): Effect.Effect<boolean> {
    return Effect.gen({ self: this }, function* () {
      const result = yield* Effect.result(Effect.gen({ self: this }, function* () {
        for (const pr of thread.pull_requests) {
          if (pr.state !== "closed") continue;
          const reader = this.closedLinks;
          if (!reader) return yield* Effect.fail(new ThreadAutoCompletionError({ cause: new Error("Closed-link reader unavailable") }));
          const state = yield* autoCompletionPromise(() => reader.read(pr, thread.id));
          if (state !== "closed" && state !== "merged") return false;
        }
        return true;
      }));
      if (Result.isFailure(result)) {
        this.retryClosedLinks(thread.id, result.failure.cause);
        return false;
      }
      if (!result.success) return false;
      const retry = this.retries.get(thread.id);
      if (retry) yield* Scope.close(retry.scope, Exit.void);
      this.retries.delete(thread.id);
      return true;
    });
  }

  private retryClosedLinks(threadId: string, error: unknown): void {
    const previous = this.retries.get(threadId);
    if (!previous) logger.warn("Closed pull request verification failed", { threadId, error: String(error) });
    if (previous) this.effectRunner.start(Scope.close(previous.scope, Exit.void));
    const attempt = previous?.attempt ?? 0;
    const delay = ([1, 2, 5][attempt] ?? 15) * 60_000;
    const scope = Scope.forkUnsafe(this.scope);
    // Existing auto-completion tests advance Node fake timers; Effect owns their release.
    this.effectRunner.start(Effect.acquireRelease(
      Effect.sync(() => setTimeout(() => { void this.evaluate(threadId); }, delay)),
      (timer) => Effect.sync(() => clearTimeout(timer)),
    ).pipe(Scope.provide(scope)));
    this.retries.set(threadId, { attempt: attempt + 1, dueAt: Date.now() + delay, scope });
  }

  /** Stop hints and discard pending reads, draining completion mutations already admitted. */
  dispose(): Promise<void> {
    this.stopped = true;
    this.effectRunner.start(Scope.close(this.subscriptions, Exit.void));
    this.retries.clear();
    return this.stopping ??= this.effectRunner.run(Scope.close(this.scope, Exit.void));
  }
}
