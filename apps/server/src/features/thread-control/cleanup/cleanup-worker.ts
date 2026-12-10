/**
 * Background worker that drains the cleanup_jobs queue.
 * Processes one job at a time to avoid git lock contention.
 * Retries with exponential backoff on failure.
 * Retry counters persist across app restarts so exhausted work stays blocked.
 */

import { injectable, inject } from "tsyringe";
import { Cause, Data, Effect, Exit, Fiber, Result, type Scope } from "effect";
import { logger } from "@mcode/shared";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import type { Thread } from "@mcode/contracts/models/thread";
import { CleanupJobRepo } from "./persistence/cleanup-job-repo.js";
import type { CleanupJob } from "./persistence/cleanup-job-repo.js";
import { ThreadRepo } from "../persistence/thread-repo.js";
import type { NativeClaudeProviderBoundary } from "@mcode/providers";
import {
  GitWorktreeService,
  RepositoryGitMutationLock,
  SandboxWorktreeCleanupPolicy,
} from "../../projects/index.js";
import { AttachmentService } from "../../attachments/storage/attachment-service.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { broadcast } from "../../../application/transport/push.js";
import { HandoffStorage } from "../../handoff/index.js";
import { pruneStaleToolOutputArtifacts } from "@mcode/providers";
import { ThreadControlMutationReservationService, ThreadService } from "../index.js";
import { ThreadDeletionTeardownService } from "../lifecycle/thread-deletion-teardown-service.js";
import { CleanupActionRunner } from "./cleanup-action-runner.js";
import { NoProjectWorkspaceSweep } from "./no-project-workspace-sweep.js";
import { launchTelemetry } from "../../../runtime/diagnostics/launch-telemetry.js";
import { DATABASE_WRITER_MAX_PENDING, DatabaseWriteOutcomeUnknown } from "../../../runtime/persistence/sqlite/application-database-writer.js";

/** How often to check for due cleanup jobs (ms). */
const POLL_INTERVAL_MS = 5_000;

/**
 * Grace period after signalling process termination on Windows.
 * Gives the OS time to release directory handles before fs operations.
 * 1.5 s gives Windows enough time to release directory handles after process
 * termination, including antivirus scans triggered by the process exit.
 */
const HANDLE_RELEASE_DELAY_MS = 1_500;

/**
 * Timeout waiting for the SDK subprocess to acknowledge close()
 * before proceeding with filesystem cleanup.
 */
const SESSION_EXIT_TIMEOUT_MS = 5_000;

type JobExecutionContext = {
  mutationToken: string | null;
};

type LockedCleanupResult = {
  completed: boolean;
  threadIds: string[];
};

/** Cleanup boundary failure retaining the original persistence or filesystem cause. */
export class CleanupWorkerError extends Data.TaggedError("CleanupWorkerError")<{
  readonly cause: unknown;
}> {}

function cleanupPromise<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: (cause) => new CleanupWorkerError({ cause }) });
}

async function runCleanupEffect<A>(operation: Effect.Effect<A, CleanupWorkerError>, interrupted: A): Promise<A> {
  const exit = await runBoundary(Effect.scoped(Effect.gen(function* () {
    const fiber = yield* Effect.forkScoped(Effect.result(operation), { startImmediately: true });
    return yield* Fiber.await(fiber);
  })));
  if (Exit.isFailure(exit)) {
    if (Cause.hasInterruptsOnly(exit.cause)) return interrupted;
    throw Cause.squash(exit.cause);
  }
  if (Result.isFailure(exit.value)) throw exit.value.failure.cause;
  return exit.value.success;
}

/**
 * Drains the cleanup_jobs table with retry logic.
 * Must be started via start() after DI is fully resolved.
 * Call shutdown() during graceful shutdown to await an active poll.
 */
@injectable()
export class CleanupWorker {
  private stopPolling: (() => void) | null = null;
  private stopping: Promise<void> | null = null;
  private readonly operations = new Set<Fiber.Fiber<unknown, unknown>>();
  private running = false;
  private stopped = false;
  private pollPromise: Promise<void> | null = null;
  private workspacePath: string | undefined;
  private readonly mutationReservations: ThreadControlMutationReservationService;
  private readonly uncertainJobIds = new Set<string>();

  constructor(
    @inject(CleanupJobRepo) private readonly cleanupJobRepo: CleanupJobRepo,
    @inject(ThreadRepo) private readonly threadRepo: ThreadRepo,
    @inject("ClaudeProvider") private readonly claudeProvider: Pick<NativeClaudeProviderBoundary, "waitForSessionExit">,
    @inject(GitWorktreeService) private readonly gitWorktrees: Pick<GitWorktreeService, "removeWorktree">,
    @inject(SandboxWorktreeCleanupPolicy) private readonly cleanupPolicy: Pick<SandboxWorktreeCleanupPolicy, "resolveSandboxPath" | "isSameSandboxPath" | "decide">,
    @inject(RepositoryGitMutationLock) private readonly repositoryMutationLock: RepositoryGitMutationLock,
    @inject(WorkspaceRepo) private readonly workspaceRepo: WorkspaceRepo,
    @inject(AttachmentService) private readonly attachmentService: Pick<AttachmentService, "removeForThread">,
    @inject(HandoffStorage) private readonly handoffStorage: Pick<HandoffStorage, "deleteThreadFiles">,
    @inject(ThreadDeletionTeardownService)
    private readonly threadDeletionTeardownService: Pick<ThreadDeletionTeardownService, "teardownThread" | "deletePersistentData">,
    @inject(CleanupActionRunner) private readonly cleanupActions: Pick<CleanupActionRunner, "run"> & Partial<Pick<CleanupActionRunner, "runEffect">>,
    @inject(ThreadService) private readonly delegatedChildren: Pick<ThreadService, "deleteDelegatedChildren">,
    @inject("HostRuntime") private readonly hostRuntime: HostRuntime,
    @inject(ThreadControlMutationReservationService, { isOptional: true })
    mutationReservations?: ThreadControlMutationReservationService,
    // Tests that pin a Windows host have no real process handles to wait for.
    @inject("CleanupHandleReleaseDelayMs", { isOptional: true })
    private readonly handleReleaseDelayMs = HANDLE_RELEASE_DELAY_MS,
    @inject(NoProjectWorkspaceSweep) private readonly noProjectSweep?: NoProjectWorkspaceSweep,
  ) {
    this.mutationReservations = mutationReservations
      ?? new ThreadControlMutationReservationService();
  }

  /**
   * Start polling, optionally restricted to the agent runtime's fixture workspace.
   */
  start(workspacePath?: string): void {
    if (this.stopPolling !== null) return;
    // Agent setup copies user projects into its database; cleanup must leave them untouched.
    this.workspacePath = workspacePath;
    const removedArtifacts = pruneStaleToolOutputArtifacts();
    if (removedArtifacts > 0) {
      logger.info("Pruned stale tool-output artifacts", { removed: removedArtifacts });
    }
    this.stopped = false;
    this.stopping = null;
    void launchTelemetry.trackLaunchTask("cleanup startup reconciliation", this.reconcileOnStartup()).catch((err) => {
      logger.error("CleanupWorker startup reconciliation errored", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    this.stopPolling = startBoundary(this.own(Effect.gen({ self: this }, function* () {
      while (!this.stopped) {
        yield* Effect.sleep(POLL_INTERVAL_MS);
        yield* Effect.forkScoped(this.pollEffect().pipe(
          Effect.catchTag("CleanupWorkerError", (error) => Effect.sync(() => {
            logger.error("CleanupWorker poll errored", {
              error: error.cause instanceof Error ? error.cause.message : String(error.cause),
            });
          })),
        ));
      }
    })));

    logger.info("CleanupWorker started");
  }

  /**
   * Stop admitting new work without waiting for an active poll.
   * Use shutdown() when graceful shutdown must await that poll.
   */
  dispose(): void {
    this.stopAdmission();
  }

  /** Stop admission and wait for a poll that already started to settle. */
  async shutdown(): Promise<void> {
    this.stopAdmission();
    await this.stopping;
    await this.pollPromise;
  }

  /** Stop new timer and poll admission without waiting for active work. */
  private stopAdmission(): void {
    this.stopped = true;
    this.stopPolling?.();
    this.stopPolling = null;
    this.stopping ??= runBoundary(Fiber.interruptAll([...this.operations]));
    logger.info("CleanupWorker stopped");
  }

  /** Run a single poll cycle. Exported for testing. */
  async poll(): Promise<void> {
    if (this.running || this.stopped) return;
    const pollPromise = launchTelemetry.trackLaunchTask("cleanup poll", runCleanupEffect(this.pollEffect(), undefined));
    this.pollPromise = pollPromise;
    try {
      await pollPromise;
    } finally {
      if (this.pollPromise === pollPromise) this.pollPromise = null;
    }
  }

  /** Execute one clock-driven poll in the caller's scope. */
  pollEffect(): Effect.Effect<void, CleanupWorkerError> {
    return this.own(Effect.gen({ self: this }, function* () {
      if (this.running || this.stopped) return;
      // Set running before findDue so a concurrent timer-fired poll
      // that arrives during the async job execution sees running=true.
      this.running = true;
      try {
        this.assertQuarantineBudget();
        const retentionJobsEnqueued = yield* Effect.uninterruptible(cleanupPromise(() => this.cleanupJobRepo.enqueueExpiredCompleted(
          new Date().toISOString(), undefined, this.workspacePath,
        )));
        const nowMs = Date.now();
        const jobs = this.cleanupJobRepo.findDue(nowMs, undefined, this.workspacePath, [...this.uncertainJobIds]);
        if (jobs.length > 0 || retentionJobsEnqueued > 0) {
          const dueCounts = this.cleanupJobRepo.getDueCounts(nowMs, this.workspacePath, [...this.uncertainJobIds]);
          const selectedExplicitJobs = jobs.filter((job) => job.kind === "explicit").length;
          const selectedRetentionJobs = jobs.length - selectedExplicitJobs;
          logger.info("CleanupWorker batch selected", {
            retentionJobsEnqueued,
            quarantinedJobs: this.uncertainJobIds.size,
            selectedExplicitJobs,
            selectedRetentionJobs,
            backlogExplicitJobs: Math.max(0, dueCounts.explicit - selectedExplicitJobs),
            backlogRetentionJobs: Math.max(0, dueCounts.retention - selectedRetentionJobs),
          });
        }
        for (const job of jobs) {
          if (this.stopped) break;
          this.assertQuarantineBudget();
          yield* this.executeJob(job).pipe(Effect.catchTag("CleanupWorkerError", (error) =>
            error.cause instanceof DatabaseWriteOutcomeUnknown ? Effect.void : Effect.fail(error)));
        }
        if (!this.stopped) yield* Effect.uninterruptible(cleanupPromise(async () => { await this.noProjectSweep?.run(); }));
      } finally {
        this.running = false;
      }
    }));
  }

  private own<A, E>(operation: Effect.Effect<A, E, Scope.Scope>): Effect.Effect<A, E> {
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      yield* Effect.acquireRelease(
        Effect.withFiberSucceed((fiber) => { this.operations.add(fiber); return fiber; }),
        (fiber) => Effect.sync(() => { this.operations.delete(fiber); }),
      );
      return yield* operation;
    }));
  }

  private executeJob(job: CleanupJob): Effect.Effect<void, CleanupWorkerError> {
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      if (this.stopped) return;
      this.logJobStarted(job);
      const context = yield* Effect.acquireRelease(
        Effect.sync(() => this.beginJobExecution(job)),
        (context) => Effect.sync(() => {
          if (context?.mutationToken) this.mutationReservations.release(job.thread_id, context.mutationToken);
        }),
      );
      if (!context) return;
      yield* this.executeReservedJob(job).pipe(Effect.catchTag("CleanupWorkerError", (error) => {
        if (error.cause instanceof DatabaseWriteOutcomeUnknown) {
          this.uncertainJobIds.add(job.id);
          logger.error("Cleanup job storage outcome is unknown; automatic retry paused", {
            jobId: job.id, threadId: job.thread_id, kind: job.kind, error: error.cause.message,
          });
          return Effect.fail(error);
        }
        return Effect.uninterruptible(cleanupPromise(() => this.recordJobFailure(job, error.cause)));
      }));
    }));
  }

  private assertQuarantineBudget(): void {
    if (this.uncertainJobIds.size >= DATABASE_WRITER_MAX_PENDING) {
      throw new Error("Cleanup uncertainty budget is full; reconcile quarantined jobs before admitting more cleanup");
    }
  }

  private logJobStarted(job: CleanupJob): void {
    logger.info("CleanupWorker job started", {
      jobId: job.id,
      threadId: job.thread_id,
      kind: job.kind,
      worktreePath: job.worktree_path,
      attempt: job.attempts + 1,
    });
  }

  private beginJobExecution(job: CleanupJob): JobExecutionContext | null {
    if (job.kind !== "retention") return { mutationToken: null };
    const mutationToken = this.mutationReservations.reserve(job.thread_id, "cleaning");
    if (mutationToken) return { mutationToken };
    logger.info("CleanupWorker job deferred", {
      jobId: job.id,
      threadId: job.thread_id,
      kind: job.kind,
      reason: "mutation-reservation-unavailable",
    });
    return null;
  }

  private executeReservedJob(job: CleanupJob): Effect.Effect<void, CleanupWorkerError> {
    return Effect.gen({ self: this }, function* () {
      const retentionThread = yield* Effect.uninterruptible(cleanupPromise(() => this.claimRetentionCleanup(job)));
      if (job.kind === "retention" && !retentionThread) return;
      const thread = this.threadRepo.findById(job.thread_id);
      if (job.kind === "retention" && thread) {
        yield* Effect.uninterruptible(cleanupPromise(() => this.delegatedChildren.deleteDelegatedChildren(thread, true)));
      }
      if (!thread && job.kind === "explicit") {
        yield* Effect.uninterruptible(cleanupPromise(() => this.cleanupJobRepo.delete(job.id)));
        return;
      }
      if (!(yield* cleanupPromise(() => this.matchesJobWorktree(thread, job)))) {
        yield* this.completeThreadOnly(job);
        return;
      }
      yield* this.cleanupWorktree(job, job.worktree_path);
    });
  }

  private async matchesJobWorktree(thread: Thread | null, job: CleanupJob): Promise<boolean> {
    if (job.worktree_path === null) return thread?.worktree_path === null;
    if (!thread?.worktree_path) return false;

    const [jobPath, currentPath] = await Promise.all([
      this.cleanupPolicy.resolveSandboxPath(job.worktree_path),
      this.cleanupPolicy.resolveSandboxPath(thread.worktree_path),
    ]);
    if (jobPath && currentPath) return this.cleanupPolicy.isSameSandboxPath(jobPath, currentPath);
    return this.cleanupPolicy.isSameSandboxPath(job.worktree_path, thread.worktree_path);
  }

  private async claimRetentionCleanup(job: CleanupJob): Promise<Awaited<ReturnType<ThreadRepo["claimRetentionCleanup"]>> | undefined> {
    if (job.kind !== "retention") return undefined;
    const thread = await this.cleanupJobRepo.claimRetentionJob(job.id, job.thread_id, new Date().toISOString());
    if (thread) return thread;
    logger.info("CleanupWorker job cancelled", {
      jobId: job.id,
      threadId: job.thread_id,
      kind: job.kind,
      reason: "no-longer-eligible",
    });
    return null;
  }

  private cleanupWorktree(
    job: CleanupJob,
    worktreePath: string | null,
  ): Effect.Effect<void, CleanupWorkerError> {
    if (!worktreePath) {
      return this.completeThreadOnly(job);
    }
    return Effect.suspend(() => {
      let removal: LockedCleanupResult | undefined;
      return this.withRepositoryLock(
        job.workspace_path,
        this.removeLockedWorktree(job, worktreePath, (result) => { removal = result; }),
        async () => { if (removal) await this.finishWorktreeCleanup(job, removal); },
      );
    });
  }

  private async finishWorktreeCleanup(job: CleanupJob, removal: LockedCleanupResult): Promise<void> {
    if (!removal.completed) {
      throw new Error(`Worktree directory still exists after removal: ${job.worktree_path}`);
    }
    for (const threadId of removal.threadIds) {
      if (threadId === job.thread_id) continue;
      const thread = this.threadRepo.findById(threadId);
      if (thread) await this.delegatedChildren.deleteDelegatedChildren(thread, true);
    }
    await this.completeThreads(job, removal.threadIds);
    await this.finalizeWorkspaceIfDone(job.workspace_path);
  }

  private completeThreadOnly(job: CleanupJob): Effect.Effect<void, CleanupWorkerError> {
    return Effect.gen({ self: this }, function* () {
      yield* this.teardownThreadRuntime(job.thread_id);
      yield* Effect.uninterruptible(cleanupPromise(() => this.finishWorktreeCleanup(job, {
        completed: true, threadIds: [job.thread_id],
      })));
    });
  }

  private removeLockedWorktree(
    job: CleanupJob,
    worktreePath: string,
    removed: (result: LockedCleanupResult) => void,
  ): Effect.Effect<void, CleanupWorkerError> {
    return Effect.gen({ self: this }, function* () {
      const sourceThread = this.threadRepo.findById(job.thread_id);
      if (!sourceThread) {
        removed({ completed: true, threadIds: [] });
        return;
      }
      if (!(yield* cleanupPromise(() => this.matchesJobWorktree(sourceThread, job)))) return yield* this.keepWorktree(job, removed);

      const decision = yield* cleanupPromise(() => this.cleanupPolicy.decide({
        workspacePath: job.workspace_path,
        worktreePath,
        branch: job.branch,
        checkoutState: sourceThread.checkout_state,
      }));
      if (decision.action === "retain") return yield* this.keepWorktree(job, removed);

      const linkedThreads = yield* cleanupPromise(() => this.findLinkedThreads(
        sourceThread.workspace_id,
        worktreePath,
        decision.worktreePath,
      ));
      if (this.mustKeepWorktree(linkedThreads, job.thread_id)) return yield* this.keepWorktree(job, removed);

      const threadIds = linkedThreads.map((thread) => thread.id);
      yield* Effect.forEach(threadIds, (threadId) => this.teardownThreadRuntime(threadId), { concurrency: "unbounded" });
      yield* (this.cleanupActions.runEffect?.(job.thread_id) ?? cleanupPromise(() => this.cleanupActions.run(job.thread_id)));
      const removalPath = decision.worktreePath ?? worktreePath;
      const worktreeName = removalPath.replace(/\\/g, "/").split("/").pop() ?? removalPath;
      // Once removal is admitted, drain removal and acknowledged deletion together.
      yield* Effect.uninterruptible(cleanupPromise(async () => {
        const completed = await this.gitWorktrees.removeWorktree(job.workspace_path, worktreeName, {
          branchName: decision.branch ?? undefined,
          deleteBranch: decision.branch ? undefined : false,
          forceDeleteBranch: true,
          managedCanonicalOnly: true,
          worktreePath: removalPath,
        });
        removed({ completed, threadIds });
      }));
    });
  }

  private keepWorktree(job: CleanupJob, removed: (result: LockedCleanupResult) => void): Effect.Effect<void, CleanupWorkerError> {
    return this.teardownThreadRuntime(job.thread_id).pipe(Effect.tap(() => Effect.sync(() => {
      removed({ completed: true, threadIds: [job.thread_id] });
    })));
  }

  /** Keep Effect cancellation inside the Promise lock's reentrant async context. */
  private withRepositoryLock(
    workspacePath: string,
    operation: Effect.Effect<void, CleanupWorkerError>,
    afterLock: () => Promise<void>,
  ): Effect.Effect<void, CleanupWorkerError> {
    return Effect.gen({ self: this }, function* () {
      const context = yield* Effect.context<never>();
      return yield* Effect.callback<void, CleanupWorkerError>((resume, signal) => {
        let acquired = false;
        let outcome: Effect.Effect<void, CleanupWorkerError> = Effect.interrupt;
        const locked = this.repositoryMutationLock.run(workspacePath, async () => {
          if (signal.aborted) return;
          acquired = true;
          await runBoundary(Effect.provide(Effect.scoped(Effect.gen(function* () {
            const fiber = yield* Effect.forkScoped(Effect.result(operation), { startImmediately: true });
            const abort = () => fiber.interruptUnsafe();
            signal.addEventListener("abort", abort, { once: true });
            if (signal.aborted) abort();
            try {
              const exit = yield* Fiber.await(fiber);
              outcome = Exit.isSuccess(exit) ? Effect.fromResult(exit.value) : Effect.failCause(exit.cause);
            } finally {
              signal.removeEventListener("abort", abort);
            }
          })), context));
        }).then(async () => {
          // Persistence runs after releasing the repository lock, including when
          // shutdown arrived during removal and must drain its committed result.
          await afterLock();
          resume(outcome);
        });
        void locked.catch((cause: unknown) => resume(Effect.fail(new CleanupWorkerError({ cause }))));
        // A cancelled queued lock skips its callback. An acquired lock stays held
        // until its command finalizers or admitted removal have finished.
        return Effect.suspend(() => acquired ? Effect.promise(() => locked) : Effect.void);
      });
    });
  }

  private mustKeepWorktree(threads: readonly Thread[], threadId: string): boolean {
    return threads.length === 0 || this.hasOtherActiveThread(threads, threadId);
  }

  private async findLinkedThreads(
    workspaceId: string,
    worktreePath: string,
    canonicalWorktreePath: string | null,
  ): Promise<Thread[]> {
    const linked = this.threadRepo.findWorktreeThreadsByWorkspace(workspaceId);
    const threads = await Promise.all(linked.map(async (candidate) => {
      if (!candidate.worktree_path) return null;
      if (!canonicalWorktreePath) {
        return this.cleanupPolicy.isSameSandboxPath(candidate.worktree_path, worktreePath)
          ? candidate
          : null;
      }
      const candidatePath = await this.cleanupPolicy.resolveSandboxPath(candidate.worktree_path);
      return candidatePath && this.cleanupPolicy.isSameSandboxPath(candidatePath, canonicalWorktreePath)
        ? candidate
        : null;
    }));
    return threads.filter((thread): thread is Thread => thread !== null);
  }

  private hasOtherActiveThread(threads: readonly Thread[], threadId: string): boolean {
    return threads.some((thread) => (
      thread.id !== threadId
      && thread.deleted_at === null
      && thread.user_completed_at === null
    ));
  }

  private async completeThreads(job: CleanupJob, threadIds: readonly string[]): Promise<void> {
    const ids = [...new Set(threadIds)];
    await this.threadDeletionTeardownService.deletePersistentData(ids, async () => {
      for (const threadId of ids) {
        this.attachmentService.removeForThread(threadId);
        await this.handoffStorage.deleteThreadFiles(threadId);
      }
      await this.cleanupJobRepo.completeThreads(job.id, ids);
    });
    for (const threadId of ids) broadcast("thread.deleted", { threadId });
    logger.info("CleanupWorker job completed", {
      jobId: job.id,
      threadId: job.thread_id,
      kind: job.kind,
      deletedThreadIds: ids,
    });
  }

  private async recordJobFailure(job: CleanupJob, failure: unknown): Promise<void> {
    const error = failure instanceof Error ? failure.message : String(failure);
    const { failed, thread } = await this.cleanupJobRepo.recordFailureWithRetention(job.id, job.thread_id, job.kind, error);
    logger.warn("CleanupWorker job failed, scheduled for retry", {
      jobId: job.id,
      threadId: job.thread_id,
      kind: job.kind,
      attempt: failed?.attempts ?? job.attempts + 1,
      nextRetryAt: failed?.next_retry_at ?? null,
      error,
    });
    if (thread) broadcast("thread.lifecycleChanged", { thread });
  }

  private teardownThreadRuntime(threadId: string): Effect.Effect<void, CleanupWorkerError> {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.uninterruptible(cleanupPromise(() => this.threadDeletionTeardownService.teardownThread(threadId)));
      // Stopping the session kills its own process tree. Do not sweep by process name here:
      // other threads' live sessions run under the same server process.
      yield* this.claudeProvider.waitForSessionExit(`mcode-${threadId}`, SESSION_EXIT_TIMEOUT_MS).pipe(
        Effect.mapError((failure) => new CleanupWorkerError({ cause: failure.cause })),
        Effect.timeoutOption(SESSION_EXIT_TIMEOUT_MS),
      );
      if (this.hostRuntime.platform === "win32") {
        yield* Effect.sleep(this.handleReleaseDelayMs);
      }
    });
  }
  /**
   * Reconcile incomplete workspace deletions after app restart.
   * Finds soft-deleted workspaces and ensures all their worktree threads
   * have cleanup jobs enqueued. If a workspace has no remaining threads or jobs,
   * hard-deletes it immediately.
   */
  async reconcileOnStartup(): Promise<void> {
    return runCleanupEffect(this.own(this.reconcileEffect()), undefined);
  }

  private reconcileEffect(): Effect.Effect<void, CleanupWorkerError> {
    return Effect.gen({ self: this }, function* () {
      if (this.stopped) return;
      const requeued = yield* Effect.uninterruptible(cleanupPromise(() => this.cleanupJobRepo.requeueExhaustedJobs(this.workspacePath)));
      if (requeued > 0) {
        logger.info("Requeued exhausted cleanup jobs", { requeued });
      }

      const deletingWorkspaces = this.workspaceRepo.findDeleting()
        .filter((workspace) => this.workspacePath === undefined || workspace.path === this.workspacePath);

      for (const ws of deletingWorkspaces) {
        const threads = this.threadRepo.listAllByWorkspace(ws.id);

        if (threads.length === 0) {
          // No threads remain - just hard-delete the workspace
          yield* Effect.uninterruptible(cleanupPromise(() => this.workspaceRepo.hardDelete(ws.id)));
          logger.info("Reconciled orphaned workspace (no threads)", { workspaceId: ws.id });
          continue;
        }

        // Find worktree threads missing cleanup jobs
        const worktreeThreads = threads.filter((t) => t.worktree_path);
        const missingJobs = worktreeThreads.filter(
          (t) => !this.cleanupJobRepo.findByThreadId(t.id),
        );

        if (missingJobs.length > 0) {
          yield* Effect.uninterruptible(cleanupPromise(() => this.cleanupJobRepo.insertBatch(
            missingJobs.map((t) => ({
              thread_id: t.id,
              workspace_path: ws.path,
              worktree_path: t.worktree_path!,
              branch: t.branch,
            })),
          )));
          logger.info("Reconciled missing cleanup jobs for workspace", {
            workspaceId: ws.id,
            jobsEnqueued: missingJobs.length,
          });
        }

        // If the only remaining threads are non-worktree (already soft-deleted),
        // clean up attachments, hard-delete them, and hard-delete the workspace now
        const pendingJobs = this.cleanupJobRepo.countByWorkspacePath(ws.path);
        if (pendingJobs === 0) {
          yield* Effect.uninterruptible(cleanupPromise(() => this.threadDeletionTeardownService.deletePersistentData(threads.map((thread) => thread.id), async () => {
            for (const thread of threads) {
              this.attachmentService.removeForThread(thread.id);
              await this.handoffStorage.deleteThreadFiles(thread.id);
              await this.threadRepo.hardDelete(thread.id);
            }
            await this.workspaceRepo.hardDelete(ws.id);
          })));
          logger.info("Reconciled workspace with no pending cleanup", { workspaceId: ws.id });
        }
      }
    });
  }

  /** Check if workspace cleanup is complete and hard-delete if so. */
  private async finalizeWorkspaceIfDone(workspacePath: string): Promise<void> {
    const remaining = this.cleanupJobRepo.countByWorkspacePath(workspacePath);
    if (remaining > 0) return;

    const workspace = this.workspaceRepo.findDeletingByPath(workspacePath);
    if (workspace) {
      // Clean up any remaining threads (e.g. crash-orphaned soft-deleted direct threads)
      // before FK cascade removes them without attachment file cleanup.
      const remainingThreads = this.threadRepo.listAllByWorkspace(workspace.id);
      await this.threadDeletionTeardownService.deletePersistentData(remainingThreads.map((thread) => thread.id), async () => {
        for (const thread of remainingThreads) {
          this.attachmentService.removeForThread(thread.id);
          await this.handoffStorage.deleteThreadFiles(thread.id);
        }
        await this.workspaceRepo.hardDelete(workspace.id);
      });
      broadcast("workspace.deleted", { workspaceId: workspace.id });
      logger.info("Workspace hard-deleted after final cleanup job", {
        workspaceId: workspace.id,
        workspacePath,
      });
    }
  }

  /**
   * Find soft-deleted workspaces where ALL remaining cleanup jobs have exhausted retries.
   * These workspaces are permanently stuck and need user intervention (force-delete).
   */
  findStuckWorkspaces(): Array<{ workspaceId: string; workspacePath: string; reason: string }> {
    const deleting = this.workspaceRepo.findDeleting();
    const stuck: Array<{ workspaceId: string; workspacePath: string; reason: string }> = [];

    for (const ws of deleting) {
      const totalJobs = this.cleanupJobRepo.countByWorkspacePath(ws.path);
      if (totalJobs === 0) continue;

      const retriable = this.cleanupJobRepo.countRetriableByWorkspacePath(ws.path);
      if (retriable === 0) {
        const lastError = this.cleanupJobRepo.getLastErrorByWorkspacePath(ws.path);
        stuck.push({
          workspaceId: ws.id,
          workspacePath: ws.path,
          reason: lastError ?? "Unknown error after 5 attempts",
        });
      }
    }

    return stuck;
  }

  /** Process a single due cleanup job. Returns true if a job was processed. Exported for testing. */
  async processOneJob(): Promise<boolean> {
    if (this.stopped) return false;
    this.assertQuarantineBudget();
    const jobs = this.cleanupJobRepo.findDue(Date.now(), undefined, this.workspacePath, [...this.uncertainJobIds]);
    if (jobs.length === 0) return false;
    return runCleanupEffect(this.own(this.executeJob(jobs[0]).pipe(Effect.as(true))), false);
  }
}
