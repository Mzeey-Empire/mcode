import { inject, injectable } from "tsyringe";
import { Data, Effect, Exit, Result } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { sanitizeBranchForFolder, validateBranchName, logger } from "@mcode/shared";
import type { Thread } from "@mcode/contracts/models/thread";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { broadcast } from "../../../application/transport/push.js";
import { WorkspaceRepo } from "../persistence/workspace-repo.js";
import { GitWorktreeError, GitWorktreeService } from "../git/git-worktree-service.js";
import { SandboxWorktreeCleanupPolicy } from "./sandbox-worktree-cleanup-policy.js";
import { ApplicationDatabaseWriter, DatabaseWriteOutcomeUnknown } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { projectLifecycleWriteOperations } from "../lifecycle/project-lifecycle-write-operations.js";

function managedWorktreeName(ref: string, threadId: string): string {
  return `${sanitizeBranchForFolder(ref).slice(0, 91)}-${threadId.slice(0, 8)}`;
}

/** Provisioning failure retaining the error exposed to Promise callers. */
export class ProjectWorktreeError extends Data.TaggedError("ProjectWorktreeError")<{
  readonly cause: unknown;
}> {}

async function runProjectWorktreeEffect<A>(operation: Effect.Effect<A, ProjectWorktreeError | GitWorktreeError>): Promise<A> {
  const result = await runBoundary(Effect.result(operation));
  if (Result.isFailure(result)) throw result.failure.cause;
  return result.success;
}

function projectOperation<A>(operation: () => A) {
  return Effect.try({ try: operation, catch: (cause) => new ProjectWorktreeError({ cause }) });
}

function projectPromise<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: (cause) => new ProjectWorktreeError({ cause }) });
}

type ProvisionedWorktree = {
  info: Awaited<ReturnType<GitWorktreeService["createWorktree"]>>;
  name: string;
  ref: string;
};

/** Owns project worktree provisioning, rollback, and cleanup scheduling. */
@injectable()
export class ProjectWorktreeService {
  constructor(
    @inject(ThreadRepo) private readonly threadRepo: ThreadRepo,
    @inject(WorkspaceRepo) private readonly workspaceRepo: WorkspaceRepo,
    @inject(ApplicationDatabaseWriter) private readonly writer: ApplicationDatabaseWriter,
    @inject(GitWorktreeService) private readonly gitWorktrees: Pick<GitWorktreeService, "createWorktree" | "removeWorktree">,
    @inject(SandboxWorktreeCleanupPolicy) private readonly cleanupPolicy: Pick<SandboxWorktreeCleanupPolicy, "decide">,
  ) {}

  /** Provision a worktree for a newly-created thread and persist its path. */
  async provisionThreadWorktree(
    thread: Thread,
    workspaceId: string,
    branch: string,
    options: { branchless?: boolean; startPoint?: string } = {},
  ): Promise<Thread & { warnings?: string[] }> {
    return runProjectWorktreeEffect(this.provisionThreadWorktreeEffect(thread, workspaceId, branch, options));
  }

  /** Provision and persist in the caller's fiber, rolling back an uncommitted checkout. */
  provisionThreadWorktreeEffect(
    thread: Thread,
    workspaceId: string,
    branch: string,
    options: { branchless?: boolean; startPoint?: string } = {},
  ) {
    return Effect.gen({ self: this }, function* () {
      const workspace = yield* projectOperation(() => this.requireWorkspace(workspaceId));
      return yield* this.provisionEffect(thread, workspace.path, branch, options);
    });
  }

  /** Provision a new worktree for an already-persisted delegated thread. */
  async provisionWorktree(
    threadId: string,
    workspaceId: string,
    placement: { baseRef: string; branchName?: string },
  ): Promise<Thread & { warnings?: string[] }> {
    return runProjectWorktreeEffect(this.provisionWorktreeEffect(threadId, workspaceId, placement));
  }

  /** Provision a delegated thread using the caller's cancellation and finalizers. */
  provisionWorktreeEffect(threadId: string, workspaceId: string, placement: { baseRef: string; branchName?: string }) {
    return Effect.gen({ self: this }, function* () {
      const thread = yield* projectOperation(() => this.requireProvisionableThread(threadId, workspaceId));
      const workspace = yield* projectOperation(() => this.requireWorkspace(workspaceId));
      yield* projectOperation(() => validateWorktreePlacement(placement));
      return yield* this.provisionEffect(thread, workspace.path, placement.branchName ?? placement.baseRef, delegatedWorktreeOptions(placement));
    });
  }

  /** Idempotently remove only the deterministic managed worktree for interrupted provisioning. */
  async cleanupInterruptedProvisioning(
    threadId: string,
    workspaceId: string,
    placement: { baseRef: string; branchName?: string },
  ): Promise<boolean> {
    return runProjectWorktreeEffect(this.cleanupInterruptedProvisioningEffect(threadId, workspaceId, placement));
  }

  /** Remove the deterministic interrupted checkout in the caller's fiber. */
  cleanupInterruptedProvisioningEffect(threadId: string, workspaceId: string, placement: { baseRef: string; branchName?: string }) {
    return Effect.gen({ self: this }, function* () {
      const workspace = yield* projectOperation(() => this.requireWorkspace(workspaceId));
      const name = managedWorktreeName(placement.branchName ?? placement.baseRef, threadId);
      return yield* this.removeWorktreeEffect(workspace.path, name, { deleteBranch: false });
    });
  }

  /** Enqueue checkout cleanup when Mcode owns the sandbox worktree. */
  async scheduleCleanup(threadId: string): Promise<boolean> {
    return runProjectWorktreeEffect(this.scheduleCleanupEffect(threadId));
  }

  /** Atomically enqueue cleanup and delete its thread; this service owns no timer. */
  scheduleCleanupEffect(threadId: string) {
    return Effect.gen({ self: this }, function* () {
      const thread = yield* projectOperation(() => this.getWorktreeCleanupCandidate(threadId));
      if (!thread) return false;
      const worktreePath = thread.worktree_path;
      if (!worktreePath) return false;
      const workspace = yield* projectOperation(() => this.workspaceRepo.findById(thread.workspace_id));
      if (!workspace) {
        logger.warn("Worktree cleanup skipped because the workspace no longer exists", {
          threadId,
          workspaceId: thread.workspace_id,
          worktreePath,
        });
        return false;
      }

      const firstDecision = yield* projectPromise(() => this.cleanupPolicy.decide({
        workspacePath: workspace.path,
        worktreePath,
        branch: thread.branch,
        checkoutState: thread.checkout_state,
      }));
      if (firstDecision.action === "retain") return false;

      const current = yield* projectOperation(() => this.getCurrentCleanupCandidate(threadId, worktreePath));
      if (!current || current.worktree_path !== worktreePath) return false;
      const currentDecision = yield* projectPromise(() => this.cleanupPolicy.decide({
        workspacePath: workspace.path,
        worktreePath,
        branch: current.branch,
        checkoutState: current.checkout_state,
      }));
      if (currentDecision.action === "retain") return false;
      const committed = yield* Effect.uninterruptible(projectPromise(() => this.writer.execute(projectLifecycleWriteOperations.scheduleWorktreeCleanup,
        [threadId, current.workspace_id, workspace.path, worktreePath, currentDecision.branch])));
      if (committed) logger.info("Worktree cleanup job enqueued", { threadId, worktreePath: current.worktree_path });
      return committed;
    });
  }

  private requireProvisionableThread(threadId: string, workspaceId: string): Thread {
    const thread = this.threadRepo.findById(threadId);
    if (!thread || thread.workspace_id !== workspaceId || thread.mode !== "worktree") {
      throw new Error("Delegated worktree thread is not available for provisioning");
    }
    if (thread.worktree_path) throw new Error("Delegated worktree thread is already provisioned");
    return thread;
  }

  private requireWorkspace(workspaceId: string) {
    const workspace = this.workspaceRepo.findById(workspaceId);
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`);
    return workspace;
  }

  private provisionEffect(thread: Thread, workspacePath: string, ref: string, options: Parameters<GitWorktreeService["createWorktree"]>[3]) {
    return Effect.suspend(() => {
      const name = managedWorktreeName(ref, thread.id);
      let provisioned: ProvisionedWorktree | undefined;
      let retained = false;
      return Effect.gen({ self: this }, function* () {
        // A successful add must hand ownership to rollback before cancellation is observed.
        const info = yield* Effect.uninterruptible(this.createWorktreeEffect(workspacePath, name, ref, options).pipe(
          Effect.onExit((exit) => Effect.sync(() => {
            if (Exit.isSuccess(exit)) provisioned = { info: exit.value, name, ref };
          })),
        ));
        // Observe cancellation before admitting a write that cannot be cancelled.
        yield* Effect.yieldNow;
        const committed = yield* Effect.uninterruptible(Effect.gen({ self: this }, function* () {
          const result = yield* Effect.result(this.persistProvisionedWorktree(thread, info.path));
          if (Result.isFailure(result)) {
            // A lost acknowledgment may follow a commit; retain that checkout.
            retained = result.failure.cause instanceof DatabaseWriteOutcomeUnknown;
            return yield* Effect.fail(result.failure);
          }
          retained = true;
          return result.success;
        }));
        yield* projectOperation(() => broadcast("thread.worktreeChanged", { threadId: committed.id, worktreePath: committed.worktree_path }));
        return { ...committed, warnings: info.warnings.length > 0 ? info.warnings : undefined };
      }).pipe(Effect.onExit((exit) => Exit.isFailure(exit) && provisioned && !retained
        ? this.rollbackProvisionedWorktree(thread.id, workspacePath, provisioned)
        : Effect.void));
    });
  }

  // Provisioning runs creation and every removal uninterruptibly, so the Promise
  // methods lose no cancellation here; they stay the seam injected services and
  // existing callers observe.
  private createWorktreeEffect(...args: Parameters<GitWorktreeService["createWorktree"]>) {
    return Effect.tryPromise({ try: () => this.gitWorktrees.createWorktree(...args), catch: (cause) => new GitWorktreeError({ cause }) });
  }

  private removeWorktreeEffect(...args: Parameters<GitWorktreeService["removeWorktree"]>) {
    return Effect.tryPromise({ try: () => this.gitWorktrees.removeWorktree(...args), catch: (cause) => new GitWorktreeError({ cause }) });
  }

  private persistProvisionedWorktree(thread: Thread, worktreePath: string) {
    return Effect.gen({ self: this }, function* () {
      const committed = yield* projectPromise(() => this.writer.execute(projectLifecycleWriteOperations.persistProvisionedWorktree,
        [thread.id, thread.workspace_id, worktreePath]));
      if (!committed) return yield* Effect.fail(new ProjectWorktreeError({ cause: new Error(`Failed to persist worktree path for thread ${thread.id}`) }));
      return committed;
    });
  }

  private rollbackProvisionedWorktree(
    threadId: string, workspacePath: string,
    provisioned: { info: { createdBranch: boolean }; name: string; ref: string },
  ) {
    return this.removeWorktreeEffect(workspacePath, provisioned.name, rollbackOptions(provisioned)).pipe(
      Effect.tap((cleaned) => Effect.sync(() => {
        if (!cleaned) logger.warn("Rollback worktree cleanup returned false during thread creation", { threadId, worktreeName: provisioned.name, workspacePath });
      })),
      Effect.catch((error) => Effect.sync(() => {
        logger.warn("Rollback worktree cleanup failed during thread creation", {
          threadId, worktreeName: provisioned.name, workspacePath,
          error: error.cause instanceof Error ? error.cause.message : String(error.cause),
        });
      })),
      Effect.asVoid,
    );
  }

  private getWorktreeCleanupCandidate(threadId: string): Thread | null {
    const thread = this.threadRepo.findById(threadId);
    if (!thread || thread.deleted_at !== null || !thread.worktree_path) return null;
    return thread;
  }

  private getCurrentCleanupCandidate(threadId: string, worktreePath: string): Thread | null {
    const current = this.getWorktreeCleanupCandidate(threadId);
    return current?.worktree_path === worktreePath ? current : null;
  }
}

function validateWorktreePlacement(placement: { baseRef: string; branchName?: string }): void {
  validateBranchName(placement.baseRef);
  if (placement.branchName) validateBranchName(placement.branchName);
}

function delegatedWorktreeOptions(placement: { baseRef: string; branchName?: string }): { branchless: boolean; baseRef?: string } {
  return placement.branchName
    ? { branchless: false, baseRef: placement.baseRef }
    : { branchless: true };
}

function rollbackOptions(provisioned: { info: { createdBranch: boolean }; ref: string }): { branchName: string } | { deleteBranch: false } {
  return provisioned.info.createdBranch ? { branchName: provisioned.ref } : { deleteBranch: false };
}
