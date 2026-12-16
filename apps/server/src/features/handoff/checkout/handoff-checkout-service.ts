import { inject, injectable } from "tsyringe";
import { Data, Effect, Result } from "effect";
import { runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { Thread } from "@mcode/contracts/models/thread";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { GitRepositoryService } from "../../projects/git/git-repository-service.js";
import { GitWorktreeService } from "../../projects/git/git-worktree-service.js";

/** Checkout failure retaining the original Git or row-validation error. */
export class HandoffCheckoutError extends Data.TaggedError("HandoffCheckoutError")<{
  readonly cause: unknown;
}> {}

function checkoutOperation<A>(operation: () => A) {
  return Effect.try({ try: operation, catch: (cause) => new HandoffCheckoutError({ cause }) });
}

function checkoutPromise<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: (cause) => new HandoffCheckoutError({ cause }) });
}

/** Owns branch creation and checkout-state synchronization for thread handoffs. */
@injectable()
export class HandoffCheckoutService {
  constructor(
    @inject(ThreadRepo) private readonly threadRepo: ThreadRepo,
    @inject(WorkspaceRepo) private readonly workspaceRepo: WorkspaceRepo,
    @inject(GitRepositoryService) private readonly gitRepository: GitRepositoryService,
    @inject(GitWorktreeService) private readonly gitWorktrees: GitWorktreeService,
    @inject("EffectRunner", { isOptional: true }) private readonly runner: Pick<BoundaryRunner<never>, "run"> = { run: runBoundary },
  ) {}

  /** Create a named branch in a thread's resolved checkout and persist its state. */
  async createBranchForThread(
    workspaceId: string,
    threadId: string | undefined,
    name: string,
  ): Promise<string> {
    return this.run(this.createBranchForThreadEffect(workspaceId, threadId, name));
  }

  /** Validates checkout placement, creates the branch and acknowledges its persisted state. */
  createBranchForThreadEffect(workspaceId: string, threadId: string | undefined, name: string) {
    return Effect.gen({ self: this }, function* () {
      const path = yield* checkoutOperation(() => {
        const workspace = this.workspaceRepo.findById(workspaceId);
        if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`);
        if (!threadId) return workspace.path;

        const thread = this.threadRepo.findById(threadId);
        if (!thread) throw new Error(`Thread not found: ${threadId}`);
        if (thread.workspace_id !== workspaceId) {
          throw new Error(`Thread ${threadId} does not belong to workspace ${workspaceId}`);
        }
        return this.gitWorktrees.resolveWorkingDir(workspace.path, thread.mode, thread.worktree_path);
      });
      const branch = yield* checkoutPromise(() => this.gitRepository.createBranch(path, name));
      if (threadId) {
        // Once dispatched, the writer commit and its acknowledgement must finish together.
        yield* Effect.uninterruptible(checkoutPromise(async () => {
          const updated = await this.threadRepo.updateCheckoutToNamedBranch(threadId, branch);
          if (!updated) throw new Error(`Failed to update checkout state for thread ${threadId}`);
        }));
      }
      return branch;
    });
  }

  /**
   * Record the commit hash of a detached thread that predates `head_sha`, or whose creation path
   * never read it. Every other thread is skipped so startup does not spawn Git for each worktree.
   */
  async backfillDetachedHeadSha(threadId: string): Promise<{ thread: Thread; changed: boolean } | null> {
    return this.run(this.backfillDetachedHeadShaEffect(threadId));
  }

  /** Backfills only detached threads whose recorded HEAD is missing. */
  backfillDetachedHeadShaEffect(threadId: string) {
    return Effect.gen({ self: this }, function* () {
      const thread = yield* checkoutOperation(() => this.threadRepo.findById(threadId));
      if (!thread || thread.checkout_state !== "branchless" || thread.head_sha) return null;
      return yield* this.syncCheckoutFromHeadEffect(threadId);
    });
  }

  /** Synchronize a worktree thread's persisted checkout state from its Git HEAD. */
  async syncCheckoutFromHead(threadId: string): Promise<{ thread: Thread; changed: boolean } | null> {
    return this.run(this.syncCheckoutFromHeadEffect(threadId));
  }

  /** Reads Git HEAD and settles any admitted checkout-state write before interruption. */
  syncCheckoutFromHeadEffect(threadId: string) {
    return Effect.gen({ self: this }, function* () {
      const thread = yield* checkoutOperation(() => this.threadRepo.findById(threadId));
      if (!thread || thread.mode !== "worktree" || !thread.worktree_path) return null;
      const path = thread.worktree_path;

      const currentBranch = yield* checkoutPromise(() => this.gitRepository.getCurrentBranchAt(path));
      const detached = !currentBranch || currentBranch === "HEAD";
      const branch = detached ? "HEAD" : currentBranch;
      const checkoutState = detached ? "branchless" : "named";
      const baseBranch = detached ? detachedBaseBranch(thread) : null;

      // Only a detached checkout needs a hash to be told apart. A named branch is identified by its name.
      const headSha = detached ? yield* checkoutPromise(() => this.gitRepository.getHeadShaAt(path)) : null;

      return yield* Effect.uninterruptible(checkoutPromise(() => this.threadRepo.updateCheckoutFromHead(
        threadId,
        branch,
        checkoutState,
        baseBranch,
        headSha,
      )));
    });
  }

  private async run<A>(operation: Effect.Effect<A, HandoffCheckoutError>): Promise<A> {
    const result = await this.runner.run(Effect.result(operation));
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  }
}

/** The branch a detached thread started from: its recorded base, else the named branch it just left. */
function detachedBaseBranch(thread: Pick<Thread, "base_branch" | "branch">): string | null {
  return thread.base_branch ?? (thread.branch !== "HEAD" ? thread.branch : null);
}
