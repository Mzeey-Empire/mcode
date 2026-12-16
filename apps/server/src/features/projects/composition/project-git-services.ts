import type { BoundaryRunner } from "@mcode/shared/effect";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { WorkspaceRepo } from "../persistence/workspace-repo.js";
import { WorktreeDirectoryRemover } from "../worktrees/worktree-directory-remover.js";
import type { GitExecutor } from "../git/execution/index.js";
import { GitRepositoryService } from "../git/git-repository-service.js";
import { GitComparisonService } from "../git/git-comparison-service.js";
import { GitWorktreeService } from "../git/git-worktree-service.js";
import { PullRequestReviewGitService } from "../git/pull-request-review-git-service.js";
import { RepositoryGitMutationLock } from "../git/repository-git-mutation-lock.js";
import { WorktreeSafetyService } from "../git/worktree-safety-service.js";
import { GitWatcherService } from "../git/git-watcher-service.js";
import { GitPushService } from "../git/git-push-service.js";
import { GitCommitService } from "../git/commits/git-commit-service.js";
import { CommitMessageGenerator } from "../git/commits/commit-message-generator.js";
import { GitCommitRequestRepo } from "../git/commits/persistence/git-commit-request-repo.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { HandoffCheckoutService } from "../../handoff/checkout/handoff-checkout-service.js";
import { ReviewWorktreeService } from "../../pull-requests/reviews/review-worktree-service.js";
import { CiWatcherService } from "../../pull-requests/status/ci-watcher.js";
import { ModelCacheService } from "../../providers/models/model-cache-service.js";
import { UtilityCompletionService } from "../../../shared/completion/utility-completion-service.js";

/** Build passive Git services from the ready project repository and host inputs. */
export function createProjectGitServices({ workspaces, git, host, remover }: {
  workspaces: WorkspaceRepo;
  git: GitExecutor;
  host: HostRuntime;
  remover: WorktreeDirectoryRemover;
}) {
  const repository = new GitRepositoryService(workspaces, git);
  const comparison = new GitComparisonService(workspaces, git, repository);
  const mutationLock = new RepositoryGitMutationLock(host);
  const safety = new WorktreeSafetyService(git, host);
  return {
    repository, comparison, mutationLock, safety,
    worktrees: new GitWorktreeService(workspaces, git, host, remover, safety, repository),
    reviews: new PullRequestReviewGitService(git, repository, host, remover, mutationLock),
  };
}

/** Build Git workflows after handoff, pull-request workflows and utility completion exist. */
export function createProjectGitWorkflows(inputs: {
  workspaces: WorkspaceRepo;
  git: GitExecutor;
  repository: GitRepositoryService;
  comparison: GitComparisonService;
  mutationLock: RepositoryGitMutationLock;
  reviews: PullRequestReviewGitService;
  reviewWorktrees: ReviewWorktreeService;
  threads: ThreadRepo;
  commitRequests: GitCommitRequestRepo;
  completion: UtilityCompletionService;
  models: Pick<ModelCacheService, "getCached">;
  handoff: HandoffCheckoutService;
  runner: BoundaryRunner<never>;
  ciWatcher: () => Pick<CiWatcherService, "findByWorkspaceBranch" | "scheduleBumpAfterPush">;
}) {
  // Bootstrap constructs the CI watcher after container setup, so only these operations are late.
  const pushes = new GitPushService(inputs.git, inputs.repository, inputs.reviews, inputs.reviewWorktrees, {
    findByWorkspaceBranch: (...args) => inputs.ciWatcher().findByWorkspaceBranch(...args),
    scheduleBumpAfterPush: (...args) => inputs.ciWatcher().scheduleBumpAfterPush(...args),
  }, inputs.threads);
  return {
    pushes,
    commits: new GitCommitService(inputs.git, inputs.mutationLock, inputs.commitRequests, pushes),
    commitMessages: new CommitMessageGenerator(inputs.git, inputs.comparison, inputs.completion, inputs.models, inputs.runner),
    watcher: new GitWatcherService(inputs.workspaces, inputs.git, inputs.repository, inputs.handoff, inputs.runner),
  };
}
