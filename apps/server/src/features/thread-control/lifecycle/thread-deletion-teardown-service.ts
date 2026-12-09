import { inject, injectable } from "tsyringe";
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
    this.deletionListeners.add(listener);
    return () => { this.deletionListeners.delete(listener); };
  }

  /** Fence late admission while the exact in-flight save settles and persistent deletion runs. */
  async deletePersistentData<Result>(threadIds: readonly string[], remove: () => Promise<Result>, fence?: ThreadDeletionFence): Promise<Result> {
    await fence?.ready;
    const progress = this.acceptedProgress;
    if (!progress) throw new Error("Conversation deletion requires its accepted progress boundary");
    let deleted = false;
    try {
      await progress.discardThreads(threadIds);
      const result = await remove();
      deleted = true;
      return result;
    } finally {
      for (const id of threadIds) progress.finishThreadDeletion(id, deleted);
      this.notifyDeletionListeners([]);
    }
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
  ) {}

  /** Stop thread work and detach its file watcher before persistent data is removed. */
  async teardownThread(threadId: string, fence?: ThreadDeletionFence): Promise<void> {
    await fence?.ready;
    await this.resumeScheduler?.unschedule(threadId);
    const releaseDeletionBarrier = this.workspaceEnvironmentService.beginThreadDeletion(threadId);
    let releaseActionAdmission: (() => void) | undefined;
    try {
      releaseActionAdmission = await this.projectActionService.beginThreadTeardown(threadId);
      const thread = this.threadRepo.findById(threadId);
      await this.workspaceEnvironmentService.cancelSetupForThread(threadId);
      if (thread) await this.retireSupersededStartups(thread.workspace_id);
      await this.teardownStartup(threadId);
      await this.projectActionService.stopForThread(threadId);
      if (thread?.worktree_path) {
        await this.githubService.cancelForRepoPath(thread.worktree_path);
      }
      await this.ciWatcherService.teardownThread(threadId);
      await this.threadTeardownService.teardownThread(threadId);
      this.gitWatcherService.unwatchThreadWorktree(threadId);
    } finally {
      releaseActionAdmission?.();
      releaseDeletionBarrier();
    }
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
