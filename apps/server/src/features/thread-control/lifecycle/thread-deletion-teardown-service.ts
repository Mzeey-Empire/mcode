import { inject, injectable } from "tsyringe";
import { Data, Effect, Exit, Result, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { logger } from "@mcode/shared";
import { GithubService } from "../../pull-requests/github/github-service.js";
import { CiWatcherService } from "../../pull-requests/status/ci-watcher.js";
import { GitWatcherService } from "../../projects/git/git-watcher-service.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { ProjectActionService } from "../../projects/environment/project-action-service.js";
import { WorkspaceEnvironmentService } from "../../projects/environment/workspace-environment-service.js";
import { ThreadRepo } from "../persistence/thread-repo.js";
import { ThreadTeardownService } from "./thread-teardown-service.js";
import { TurnResumeScheduler } from "../../agents/recovery/turn-resume-scheduler.js";
import { ThreadStartupService } from "../../thread-startup/thread-startup-service.js";

/** Fences held by one deletion attempt until its owner finishes or aborts. */
export interface ThreadDeletionFence {
  ready: Promise<void>;
  release(): void;
}

/** Acquire all parent fences before teardown, retaining each release for this operation only. */
export function acquireThreadDeletionFence(
  threadIds: readonly string[],
  acquire?: (threadId: string) => Promise<() => void>,
): ThreadDeletionFence {
  const releases: Array<() => void> = [];
  const ready = Promise.allSettled(threadIds.map(async (threadId) => {
    const release = await acquire?.(threadId);
    if (release) releases.push(release);
  })).then((results) => {
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  });
  return { ready, release: () => { for (const release of releases.splice(0)) release(); } };
}

/** Deletion failure retaining the original setup, teardown or persistence error. */
export class ThreadDeletionError extends Data.TaggedError("ThreadDeletionError")<{
  readonly cause: unknown;
}> {}

function deletionPromise<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: (cause) => new ThreadDeletionError({ cause }) });
}

/** Stops every runtime resource that belongs to one thread before deletion. */
@injectable()
export class ThreadDeletionTeardownService {
  private beginStartupFixDeletion: ((threadId: string) => Promise<() => void>) | undefined;

  /** Compose repair containment before deleting its parent or releasing its checkout. */
  bindStartupFixStop(begin: (threadId: string) => Promise<() => void>): void {
    this.beginStartupFixDeletion = begin;
  }

  /** Begin one deletion operation; its caller owns releasing the returned fences. */
  beginDeletion(threadIds: readonly string[]): ThreadDeletionFence {
    return acquireThreadDeletionFence(threadIds, this.beginStartupFixDeletion);
  }

  private acceptedProgress: Pick<import("../../agents/canonical/canonical-accepted-progress.js").CanonicalAcceptedProgress,
    "discardThreads" | "finishThreadDeletion"> | undefined;
  private readonly deletionListeners = new Set<(hiddenThreadIds: readonly string[]) => void>();
  private readonly listenerScope = Scope.makeUnsafe();

  /** Compose retained-save disposal for direct deletion, delayed cleanup, and workspace cascades. */
  bindAcceptedProgress(progress: NonNullable<ThreadDeletionTeardownService["acceptedProgress"]>): void {
    this.acceptedProgress = progress;
  }

  /**
   * Observe every finished deletion attempt, including failed ones, and every thread hidden until its cleanup
   * deletes it. A hidden notice carries the hidden thread ids; a finished deletion carries none, because it also
   * removes child threads its caller never lists, so listeners re-read the threads they track instead.
   */
  onPersistentDataDeleted(listener: (hiddenThreadIds: readonly string[]) => void): () => void {
    const scope = Scope.forkUnsafe(this.listenerScope);
    this.effectRunner.start(Effect.acquireRelease(
      Effect.sync(() => { this.deletionListeners.add(listener); }),
      () => Effect.sync(() => { this.deletionListeners.delete(listener); }),
    ).pipe(Scope.provide(scope)));
    return () => { startBoundary(Scope.close(scope, Exit.void)); };
  }

  /** Release deletion observers after accepted output drains, even after the server runtime closes. */
  stopListeners(): Promise<void> {
    return runBoundary(Scope.close(this.listenerScope, Exit.void));
  }

  /** Fence late admission while the exact in-flight save settles and persistent deletion runs. */
  async deletePersistentData<Result>(threadIds: readonly string[], remove: () => Promise<Result>, fence?: ThreadDeletionFence): Promise<Result> {
    // Once a persistent mutation is admitted, its acknowledged outcome owns the fence.
    return this.run(this.deletePersistentDataEffect(threadIds, deletionPromise(remove).pipe(Effect.uninterruptible), fence));
  }

  /** Fence accepted saves in the caller's scope; callers must drain admitted persistent mutations. */
  deletePersistentDataEffect<A, E, R>(
    threadIds: readonly string[],
    remove: Effect.Effect<A, E, R>,
    fence?: ThreadDeletionFence,
  ): Effect.Effect<A, E | ThreadDeletionError, R> {
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      yield* deletionPromise(async () => { await fence?.ready; });
      const progress = this.acceptedProgress;
      if (!progress) {
        return yield* Effect.fail(new ThreadDeletionError({
          cause: new Error("Conversation deletion requires its accepted progress boundary"),
        }));
      }
      // discardThreads can fence admission before its Promise fails, so register release first.
      const deletion = yield* Effect.acquireRelease(
        Effect.sync(() => ({ deleted: false })),
        (state) => Effect.sync(() => {
          for (const id of threadIds) progress.finishThreadDeletion(id, state.deleted);
          this.notifyDeletionListeners([]);
        }),
      );
      yield* deletionPromise(() => progress.discardThreads(threadIds)).pipe(Effect.uninterruptible);
      const result = yield* remove;
      deletion.deleted = true;
      return result;
    }));
  }

  /** Report threads soft-deleted for later cleanup, which must stop counting as running before cleanup finishes. */
  notifyThreadsHidden(threadIds: readonly string[]): void {
    this.notifyDeletionListeners(threadIds);
  }

  private notifyDeletionListeners(hiddenThreadIds: readonly string[]): void {
    for (const listener of this.deletionListeners) {
      // The rows are already gone, so a listener failure must not turn a finished deletion into a failed one.
      try {
        listener(hiddenThreadIds);
      } catch (error) {
        logger.error("Thread deletion listener failed", { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  constructor(
    @inject(ThreadRepo) private readonly threadRepo: Pick<ThreadRepo, "findById">,
    @inject(WorkspaceEnvironmentService)
    private readonly workspaceEnvironmentService: Pick<WorkspaceEnvironmentService, "beginThreadDeletion" | "cancelSetupForThread">,
    @inject(ProjectActionService) private readonly projectActionService: Pick<ProjectActionService, "beginThreadTeardown" | "stopForThread">,
    @inject(GithubService) private readonly githubService: Pick<GithubService, "cancelForRepoPath">,
    @inject(CiWatcherService) private readonly ciWatcherService: Pick<CiWatcherService, "teardownThread">,
    @inject(ThreadTeardownService) private readonly threadTeardownService: Pick<ThreadTeardownService, "teardownThread">,
    @inject(GitWatcherService) private readonly gitWatcherService: Pick<GitWatcherService, "unwatchThreadWorktree">,
    @inject(TurnResumeScheduler, { isOptional: true }) private readonly resumeScheduler?: Pick<TurnResumeScheduler, "unschedule">,
    @inject(ThreadStartupService, { isOptional: true })
    private readonly startups?: Pick<ThreadStartupService, "findByThreadId" | "fail" | "retireForDeletedThread">,
    @inject(WorkspaceRepo) private readonly workspaces?: Pick<WorkspaceRepo, "findThreadlessNoProjectFailureIds">,
    @inject("EffectRunner", { isOptional: true })
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Stop thread work and detach its file watcher before persistent data is removed. */
  async teardownThread(threadId: string, fence?: ThreadDeletionFence): Promise<void> {
    return this.run(this.teardownThreadEffect(threadId, fence));
  }

  /** Own temporary admission barriers until teardown succeeds, fails or is interrupted. */
  teardownThreadEffect(threadId: string, fence?: ThreadDeletionFence): Effect.Effect<void, ThreadDeletionError> {
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      yield* deletionPromise(async () => { await fence?.ready; });
      yield* deletionPromise(async () => { await this.resumeScheduler?.unschedule(threadId); });
      yield* Effect.acquireRelease(
        Effect.sync(() => this.workspaceEnvironmentService.beginThreadDeletion(threadId)),
        (release) => Effect.sync(release),
      );
      yield* Effect.acquireRelease(
        deletionPromise(() => this.projectActionService.beginThreadTeardown(threadId)),
        (release) => Effect.sync(release),
      );
      const thread = this.threadRepo.findById(threadId);
      yield* deletionPromise(() => this.workspaceEnvironmentService.cancelSetupForThread(threadId));
      if (thread) yield* deletionPromise(() => this.retireSupersededStartups(thread.workspace_id));
      yield* deletionPromise(() => this.teardownStartup(threadId));
      yield* deletionPromise(() => this.projectActionService.stopForThread(threadId));
      if (thread?.worktree_path) {
        const worktreePath = thread.worktree_path;
        yield* deletionPromise(() => this.githubService.cancelForRepoPath(worktreePath));
      }
      yield* deletionPromise(() => this.ciWatcherService.teardownThread(threadId));
      yield* deletionPromise(() => this.threadTeardownService.teardownThread(threadId));
      this.gitWatcherService.unwatchThreadWorktree(threadId);
    }));
  }

  private async run<A>(operation: Effect.Effect<A, ThreadDeletionError>): Promise<A> {
    const result = await this.effectRunner.run(Effect.result(operation));
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  }

  private async retireSupersededStartups(workspaceId: string): Promise<void> {
    const { startups, workspaces } = this;
    if (!startups || !workspaces) return;
    for (const startupId of workspaces.findThreadlessNoProjectFailureIds(workspaceId)) {
      await startups.retireForDeletedThread(startupId);
    }
  }

  private async teardownStartup(threadId: string): Promise<void> {
    const startups = this.startups;
    if (!startups) return;
    let startup = startups.findByThreadId(threadId);
    if (!startup) return;
    if (["pending", "running", "blocked"].includes(startup.state)) {
      startup = await startups.fail(startup.startupId, {
        code: "thread_deleted", message: "Thread was deleted before startup completed", retryable: false,
      });
    }
    if (startup.state === "interrupted" || (startup.state === "failed" && startup.error?.code !== "thread_deleted")) {
      await startups.retireForDeletedThread(startup.startupId);
    }
  }
}
