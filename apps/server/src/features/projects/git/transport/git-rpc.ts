import { ReviewWorktreeMissingError, assertReviewWorktree, reviewComparisonFailure } from "../review-comparison-errors.js";
import { WS_METHODS, type WsMethodName } from "@mcode/contracts/ws/methods";
import type { z } from "zod";
import type { HandoffCheckoutService } from "../../../handoff/checkout/handoff-checkout-service.js";
import type { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import type { ThreadService } from "../../../thread-control/lifecycle/thread-service.js";
import { broadcast } from "../../../../application/transport/push.js";
import type { WorkspaceService } from "../../lifecycle/workspace-service.js";
import type { WorkspaceRepo } from "../../persistence/workspace-repo.js";
import type { GitComparisonService } from "../git-comparison-service.js";
import type { GitRepositoryService } from "../git-repository-service.js";
import { gitListError } from "../git-list-error.js";
import type { GitPushService } from "../git-push-service.js";
import type { CommitMessageGenerator } from "../commits/commit-message-generator.js";
import type { GitCommitService } from "../commits/git-commit-service.js";
import type { GitWorktreeService } from "../git-worktree-service.js";

type GitRpcMethod = Extract<WsMethodName, `git.${string}`>;

type GitRpcParamsByMethod = {
  [Method in GitRpcMethod]: z.input<ReturnType<typeof WS_METHODS>[Method]["params"]>;
};

/** Defines the services required to route validated Git RPC calls. */
export interface GitRouterDeps {
  workspaceService: Pick<WorkspaceService, "findById">;
  gitComparison: Pick<
    GitComparisonService,
    | "listCommits"
    | "searchCommits"
    | "readCommitDiff"
    | "listCommitChangedFiles"
    | "readWorkingTreeDiff"
    | "readFileAtRef"
    | "readBranchComparisonDiff"
    | "resolveBranchComparison"
    | "readReviewState"
    | "readReviewComparison"
  >;
  gitRepository: Pick<
    GitRepositoryService,
    | "listRefsAt"
    | "getCurrentBranch"
    | "checkout"
    | "getRemoteUrl"
  >;
  gitWorktrees: Pick<GitWorktreeService, "listWorktrees" | "resolveWorkingDir">;
  handoffCheckoutService: Pick<HandoffCheckoutService, "createBranchForThread">;
  threadService: Pick<ThreadService, "findById">;
  threadRepo: Pick<ThreadRepo, "findById">;
  workspaceRepo: Pick<WorkspaceRepo, "findById">;
  gitPush: Pick<GitPushService, "pushCheckedOutBranch">;
  gitCommit: Pick<GitCommitService, "commit">;
  commitMessages: Pick<CommitMessageGenerator, "generate">;
}

type GitHandlerMap = {
  [Method in GitRpcMethod]: (
    deps: GitRouterDeps,
    params: GitRpcParamsByMethod[Method],
  ) => Promise<unknown> | unknown;
};

const gitHandlers: GitHandlerMap = {
  "git.searchCommits": async (deps, params) => {
    const thread = params.threadId ? deps.threadRepo.findById(params.threadId) : null;
    return deps.gitComparison.searchCommits(
      params,
      await resolveWorkspaceRepoPath(deps, params.workspaceId, params.threadId, true),
      thread?.checkout_state === "branchless" ? thread.base_branch ?? thread.branch : null,
    );
  },
  "git.refs.list": async (deps, params) => deps.gitRepository.listRefsAt(
    await resolveWorkspaceRepoPath(deps, params.workspaceId, params.threadId, true), params,
  ),
  "git.currentBranch": (deps, params) =>
    isGitWorkspace(deps, params.workspaceId)
      ? deps.gitRepository.getCurrentBranch(params.workspaceId)
      : null,
  "git.checkout": async (deps, params) => {
    if (!isGitWorkspace(deps, params.workspaceId)) return;
    await deps.gitRepository.checkout(params.workspaceId, params.branch);
  },
  "git.createBranch": routeGitCreateBranch,
  "git.listWorktrees": (deps, params) =>
    isGitWorkspace(deps, params.workspaceId)
      ? deps.gitWorktrees.listWorktrees(params.workspaceId)
      : [],
  "git.getRemoteUrl": async (deps, params) =>
    deps.gitRepository.getRemoteUrl(
      await resolveWorkspaceRepoPath(deps, params.workspaceId, params.threadId),
    ),
  "git.log": async (deps, params) =>
    isGitWorkspace(deps, params.workspaceId)
      ? deps.gitComparison.listCommits(
        params.workspaceId,
        params.branch,
        params.limit,
        params.baseBranch,
        await resolveWorkspaceRepoPath(deps, params.workspaceId, params.threadId, true),
        params.skip,
        params.includeStats,
      )
      : [],
  "git.commitDiff": (deps, params) =>
    isGitWorkspace(deps, params.workspaceId)
      ? deps.gitComparison.readCommitDiff(
        params.workspaceId,
        params.sha,
        { filePath: params.filePath, maxLines: params.maxLines, ignoreWhitespace: params.ignoreWhitespace },
      )
      : "",
  "git.commitFiles": (deps, params) =>
    isGitWorkspace(deps, params.workspaceId)
      ? deps.gitComparison.listCommitChangedFiles(params.workspaceId, params.sha)
      : [],
  "git.workingTreeDiff": async (deps, params) =>
    isGitWorkspace(deps, params.workspaceId)
      ? deps.gitComparison.readWorkingTreeDiff(
        params.workspaceId,
        params.staged,
        {
          filePath: params.filePath,
          maxLines: params.maxLines,
          repoPath: await resolveWorkspaceRepoPath(deps, params.workspaceId, params.threadId, true),
          untracked: params.untracked,
          previousPath: params.previousPath,
          ignoreWhitespace: params.ignoreWhitespace,
        },
      )
      : "",
  // Hydration needs the real old/new contents; a soft "" here would let the
  // diff renderer merge inconsistent metadata, so failures must propagate.
  "git.fileAtRef": async (deps, params) => {
    if (!isGitWorkspace(deps, params.workspaceId)) {
      throw new Error(`Workspace ${params.workspaceId} is not a git repository`);
    }
    return deps.gitComparison.readFileAtRef(
      params.workspaceId,
      params.ref,
      params.filePath,
      await resolveWorkspaceRepoPath(deps, params.workspaceId, params.threadId, true),
    );
  },
  "git.branchDiff": async (deps, params) =>
    isGitWorkspace(deps, params.workspaceId)
      ? deps.gitComparison.readBranchComparisonDiff(
        params.workspaceId,
        params.base,
        params.target,
        {
          filePath: params.filePath,
          maxLines: params.maxLines,
          repoPath: await resolveWorkspaceRepoPath(deps, params.workspaceId, params.threadId, true),
          ignoreWhitespace: params.ignoreWhitespace,
        },
      )
      : "",
  "git.branchComparison": async (deps, params) => {
    if (!isGitWorkspace(deps, params.workspaceId)) {
      return { base: null, compare: null, isUnborn: false, isComparisonAvailable: false };
    }
    const thread = params.threadId ? deps.threadRepo.findById(params.threadId) : null;
    return deps.gitComparison.resolveBranchComparison(
      params.workspaceId,
      await resolveWorkspaceRepoPath(deps, params.workspaceId, params.threadId, true),
      thread?.checkout_state === "branchless" ? thread.base_branch ?? thread.branch : null,
    );
  },
  "git.reviewState": async (deps, params) => {
    if (!isGitWorkspace(deps, params.workspaceId)) return { isGitRepo: false };
    const cwd = await resolveWorkspaceRepoPath(deps, params.workspaceId, params.threadId, true);
    const thread = params.threadId ? deps.threadRepo.findById(params.threadId) : null;
    return deps.gitComparison.readReviewState(params.workspaceId, cwd,
      thread?.checkout_state === "branchless" ? thread.base_branch ?? thread.branch : null);
  },
  "git.reviewComparison": async (deps, params) =>
    isGitWorkspace(deps, params.workspaceId)
      ? deps.gitComparison.readReviewComparison(
        params.workspaceId,
        params.view,
        { base: params.base, compare: params.compare, sha: params.sha, ignoreWhitespace: params.ignoreWhitespace },
        await resolveWorkspaceRepoPath(deps, params.workspaceId, params.threadId, true),
      )
      : { status: "unavailable", reason: "no-base" },
  "git.push": routeGitPush,
  "git.generateCommitMessage": async (deps, params) => deps.commitMessages.generate(
    await resolveWorkspaceRepoPath(deps, params.workspaceId, params.threadId),
    params.paths,
  ),
  "git.commit": async (deps, params) => deps.gitCommit.commit({
    requestId: params.requestId,
    workspaceId: params.workspaceId,
    threadId: params.threadId ?? null,
    repoPath: await resolveWorkspaceRepoPath(deps, params.workspaceId, params.threadId),
    expectedHead: params.expectedHead,
    files: params.files,
    message: params.message,
    push: params.push,
  }),
};

/** Checks whether a method belongs to the Git RPC family. */
export function isGitRpcMethod(method: WsMethodName): method is GitRpcMethod {
  return Object.hasOwn(gitHandlers, method);
}

/** Routes validated Git RPC parameters to feature services. */
export async function routeGitRpc<Method extends GitRpcMethod>(
  method: Method,
  params: GitRpcParamsByMethod[Method],
  deps: GitRouterDeps,
): Promise<unknown> {
  try {
    return await gitHandlers[method](deps, params);
  } catch (error) {
    if (method === "git.searchCommits") return { ok: false, error: gitListError(error) };
    if (method === "git.reviewComparison" && error instanceof ReviewWorktreeMissingError) return reviewComparisonFailure(error);
    throw error;
  }
}

function isGitWorkspace(deps: GitRouterDeps, workspaceId: string): boolean {
  return deps.workspaceService.findById(workspaceId)?.is_git_repo === true;
}

async function routeGitCreateBranch(
  deps: GitRouterDeps,
  params: GitRpcParamsByMethod["git.createBranch"],
): Promise<{ branch: string }> {
  const branch = await deps.handoffCheckoutService.createBranchForThread(
    params.workspaceId,
    params.threadId,
    params.name,
  );
  if (params.threadId) {
    broadcastThreadCheckoutChange(deps, params.threadId);
  }
  return { branch };
}

function broadcastThreadCheckoutChange(deps: GitRouterDeps, threadId: string): void {
  const thread = deps.threadService.findById(threadId);
  if (!thread) return;
  broadcast("thread.checkoutChanged", {
    threadId: thread.id,
    workspaceId: thread.workspace_id,
    branch: thread.branch,
    checkoutState: thread.checkout_state,
    baseBranch: thread.base_branch,
    headSha: thread.head_sha,
  });
}

async function resolveWorkspaceRepoPath(
  deps: GitRouterDeps,
  workspaceId: string,
  threadId?: string,
  allowDraftThread = false,
): Promise<string> {
  const workspace = deps.workspaceService.findById(workspaceId);
  if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`);
  if (!threadId) return workspace.path;

  const thread = deps.threadRepo.findById(threadId);
  // Review can open before the composer persists its draft thread.
  if (!thread && allowDraftThread) return workspace.path;
  if (!thread) throw new Error(`Thread not found: ${threadId}`);
  if (thread.workspace_id !== workspaceId) {
    throw new Error(`Thread ${threadId} does not belong to workspace ${workspaceId}`);
  }
  if (thread.mode === "worktree" && !thread.worktree_path) throw new ReviewWorktreeMissingError("Thread worktree path is missing");
  const cwd = deps.gitWorktrees.resolveWorkingDir(workspace.path, thread.mode, thread.worktree_path);
  await assertReviewWorktree(cwd);
  return cwd;
}

async function routeGitPush(
  deps: GitRouterDeps,
  params: GitRpcParamsByMethod["git.push"],
): Promise<{ success: true } | undefined> {
  const workspace = deps.workspaceService.findById(params.workspaceId);
  if (!workspace) throw new Error(`Workspace ${params.workspaceId} not found`);
  if (!workspace.is_git_repo) return;

  await deps.gitPush.pushCheckedOutBranch({
    workspaceId: params.workspaceId,
    workspacePath: workspace.path,
    branch: params.branch,
    threadId: params.threadId,
  });
  return { success: true };
}
