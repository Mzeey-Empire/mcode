import type { PullRequestCommitsRequest, PullRequestViewedFilesRequest, PullRequestSetFileViewedRequest, PullRequestCapabilitiesRequest, PullRequestCancelRequest, PullRequestCloseRequest, PullRequestCreateReviewTaskRequest, PullRequestDisableAutoMergeRequest, PullRequestEnableAutoMergeRequest, PullRequestFilesRequest, PullRequestGetRequest, PullRequestListRequest, PullRequestMergeRequest, PullRequestPatchRequest, PullRequestPostCommentRequest, PullRequestReopenRequest, PullRequestReplyToThreadRequest, PullRequestResolveRequest, PullRequestReviewLinkRequest, PullRequestSetReadinessRequest, PullRequestSetThreadResolvedRequest, PullRequestSubmitReviewRequest, PullRequestTimelineRequest, PullRequestAddLabelRequest, PullRequestCandidatesRequest, PullRequestRemoveLabelRequest, PullRequestRemoveReviewRequestRequest, PullRequestRequestReviewRequest, PullRequestMergeStackRequest, PullRequestStacksRequest, PullRequestSinceReviewRequest } from "@mcode/contracts/pull-requests";
import type { PullRequestStageAttachmentRequest } from "@mcode/contracts/pull-request-attachments";
import type { Thread } from "@mcode/contracts/models/thread";
import type { LinkChecks, ThreadChecks } from "@mcode/contracts/github";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import type { Workspace } from "@mcode/contracts/models/workspace";
import type { WsMethodName } from "@mcode/contracts/ws/methods";
import type { PullRequestTargetsListParams } from "@mcode/contracts/github";
import { ThreadPullRequestLinkParamsSchema, ThreadPullRequestUnlinkParamsSchema, ThreadPullRequestWatchParamsSchema } from "@mcode/contracts/thread-pull-request-links";
import type { PullRequestLinkService } from "../links/pull-request-link-service.js";
import { logger, validateBranchName } from "@mcode/shared";
import type { WebSocket } from "ws";
import type { GitRepositoryService } from "../../projects/git/git-repository-service.js";
import type { GitWorktreeService } from "../../projects/git/git-worktree-service.js";
import type { WorkspaceService } from "../../projects/lifecycle/workspace-service.js";
import type { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import type { ThreadService } from "../../thread-control/lifecycle/thread-service.js";
import type { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { observeLinkAs, type PullRequestLinkFunnel } from "../links/pull-request-link-funnel.js";
import type { PrDraftService } from "../drafts/pr-draft-service.js";
import type { GithubService } from "../github/github-service.js";
import type { PullRequestMutationService } from "../mutations/pull-request-mutation-service.js";
import type { PullRequestCandidateService } from "../queries/pull-request-candidate-service.js";
import type { PullRequestService } from "../queries/pull-request-service.js";
import type { ReviewWorktreeService } from "../reviews/review-worktree-service.js";
import type { CiWatcherService } from "../status/ci-watcher.js";

type GithubPullRequestMethod =
  | "thread.pullRequest.link"
  | "thread.pullRequest.unlink"
  | "github.branchPr"
  | "github.pullRequestTargets.list"
  | "github.checkStatus"
  | "github.generatePrDraft"
  | "github.createPr";

type PullRequestOperationMethod =
  | "thread.pullRequest.watch" | "thread.pullRequest.unwatch"
  | "pullRequest.capabilities"
  | "pullRequest.list"
  | "pullRequest.get"
  | "pullRequest.resolve"
  | "pullRequest.timeline"
  | "pullRequest.files"
  | "pullRequest.patch"
  | "pullRequest.commits"
  | "pullRequest.sinceReview"
  | "pullRequest.viewedFiles"
  | "pullRequest.setFileViewed"
  | "pullRequest.cancel"
  | "pullRequest.createReviewTask"
  | "pullRequest.reviewLink"
  | "pullRequest.postComment"
  | "pullRequest.stageAttachment"
  | "pullRequest.submitReview"
  | "pullRequest.setReadiness"
  | "pullRequest.close"
  | "pullRequest.reopen"
  | "pullRequest.setThreadResolved"
  | "pullRequest.replyToThread"
  | "pullRequest.merge"
  | "pullRequest.mergeStack"
  | "pullRequest.stacks"
  | "pullRequest.enableAutoMerge"
  | "pullRequest.disableAutoMerge"
  | "pullRequest.reviewerCandidates"
  | "pullRequest.labelCandidates"
  | "pullRequest.requestReview"
  | "pullRequest.removeReviewRequest"
  | "pullRequest.addLabel"
  | "pullRequest.removeLabel";

type PullRequestRpcMethod = GithubPullRequestMethod | PullRequestOperationMethod;

type GithubBranchPrParams = { branch: string; cwd: string };
type GithubCheckStatusParams = { threadId: string; force?: boolean };
type GithubGeneratePrDraftParams = { workspaceId: string; threadId: string; baseBranch: string };
type GithubCreatePrParams = {
  workspaceId: string;
  threadId: string;
  title: string;
  body: string;
  baseBranch: string;
  isDraft: boolean;
};

type PullRequestOperationParams = {
  "thread.pullRequest.watch": { threadId: string; number: number; until?: "checks" | "merged" };
  "thread.pullRequest.unwatch": { threadId: string; number: number };
  "pullRequest.capabilities": PullRequestCapabilitiesRequest;
  "pullRequest.list": PullRequestListRequest;
  "pullRequest.get": PullRequestGetRequest;
  "pullRequest.resolve": PullRequestResolveRequest;
  "pullRequest.timeline": PullRequestTimelineRequest;
  "pullRequest.files": PullRequestFilesRequest;
  "pullRequest.patch": PullRequestPatchRequest;
  "pullRequest.commits": PullRequestCommitsRequest;
  "pullRequest.sinceReview": PullRequestSinceReviewRequest;
  "pullRequest.viewedFiles": PullRequestViewedFilesRequest;
  "pullRequest.setFileViewed": PullRequestSetFileViewedRequest;
  "pullRequest.cancel": PullRequestCancelRequest;
  "pullRequest.createReviewTask": PullRequestCreateReviewTaskRequest;
  "pullRequest.reviewLink": PullRequestReviewLinkRequest;
  "pullRequest.postComment": PullRequestPostCommentRequest;
  "pullRequest.stageAttachment": PullRequestStageAttachmentRequest;
  "pullRequest.submitReview": PullRequestSubmitReviewRequest;
  "pullRequest.setReadiness": PullRequestSetReadinessRequest;
  "pullRequest.close": PullRequestCloseRequest;
  "pullRequest.reopen": PullRequestReopenRequest;
  "pullRequest.setThreadResolved": PullRequestSetThreadResolvedRequest;
  "pullRequest.replyToThread": PullRequestReplyToThreadRequest;
  "pullRequest.merge": PullRequestMergeRequest;
  "pullRequest.mergeStack": PullRequestMergeStackRequest;
  "pullRequest.stacks": PullRequestStacksRequest;
  "pullRequest.enableAutoMerge": PullRequestEnableAutoMergeRequest;
  "pullRequest.disableAutoMerge": PullRequestDisableAutoMergeRequest;
  "pullRequest.reviewerCandidates": PullRequestCandidatesRequest;
  "pullRequest.labelCandidates": PullRequestCandidatesRequest;
  "pullRequest.requestReview": PullRequestRequestReviewRequest;
  "pullRequest.removeReviewRequest": PullRequestRemoveReviewRequestRequest;
  "pullRequest.addLabel": PullRequestAddLabelRequest;
  "pullRequest.removeLabel": PullRequestRemoveLabelRequest;
};

type PullRequestOperationHandler = (
  deps: PullRequestRouterDeps,
  params: unknown,
  connection: object,
) => Promise<unknown> | unknown;

const DEFAULT_PULL_REQUEST_CONNECTION = {};

const githubPullRequestMethods: Record<GithubPullRequestMethod, true> = {
  "thread.pullRequest.link": true,
  "thread.pullRequest.unlink": true,
  "github.branchPr": true,
  "github.pullRequestTargets.list": true,
  "github.checkStatus": true,
  "github.generatePrDraft": true,
  "github.createPr": true,
};

const pullRequestOperationHandlers = {
  "thread.pullRequest.watch": (deps, params) => routeWatch("thread.pullRequest.watch", params, deps.pullRequestLinkService),
  "thread.pullRequest.unwatch": (deps, params) => routeWatch("thread.pullRequest.unwatch", params, deps.pullRequestLinkService),
  "pullRequest.capabilities": (deps, params, connection) =>
    deps.pullRequestService.capabilities(
      operationParams<"pullRequest.capabilities">(params),
      connection,
    ),
  "pullRequest.list": (deps, params, connection) =>
    deps.pullRequestService.list(operationParams<"pullRequest.list">(params), connection),
  "pullRequest.get": (deps, params, connection) =>
    deps.pullRequestService.get(operationParams<"pullRequest.get">(params), connection),
  "pullRequest.resolve": (deps, params, connection) =>
    deps.pullRequestService.resolve(operationParams<"pullRequest.resolve">(params), connection),
  "pullRequest.timeline": (deps, params, connection) =>
    deps.pullRequestService.timeline(operationParams<"pullRequest.timeline">(params), connection),
  "pullRequest.files": (deps, params, connection) =>
    deps.pullRequestService.files(operationParams<"pullRequest.files">(params), connection),
  "pullRequest.patch": (deps, params, connection) =>
    deps.pullRequestService.patch(operationParams<"pullRequest.patch">(params), connection),
  "pullRequest.commits": (deps, params, connection) =>
    deps.pullRequestService.commits(operationParams<"pullRequest.commits">(params), connection),
  "pullRequest.sinceReview": (deps, params, connection) =>
    deps.pullRequestService.sinceReview(operationParams<"pullRequest.sinceReview">(params), connection),
  "pullRequest.viewedFiles": (deps, params, connection) =>
    deps.pullRequestService.viewedFiles(operationParams<"pullRequest.viewedFiles">(params), connection),
  "pullRequest.setFileViewed": (deps, params) =>
    deps.pullRequestMutationService.setFileViewed(
      operationParams<"pullRequest.setFileViewed">(params),
    ),
  "pullRequest.cancel": (deps, params, connection) =>
    deps.pullRequestService.cancel(connection, operationParams<"pullRequest.cancel">(params).operationId),
  "pullRequest.createReviewTask": (deps, params) =>
    deps.reviewWorktreeService.createReviewTask(
      operationParams<"pullRequest.createReviewTask">(params),
    ),
  "pullRequest.reviewLink": (deps, params) =>
    deps.reviewWorktreeService.getReviewLink(
      operationParams<"pullRequest.reviewLink">(params).threadId,
    ),
  "pullRequest.postComment": (deps, params) =>
    deps.pullRequestMutationService.postComment(
      operationParams<"pullRequest.postComment">(params),
    ),
  // Files arrive as binary frames, which the WebSocket server hands to the mutation service directly.
  "pullRequest.stageAttachment": () => ({
    ok: false,
    error: { code: "invalid_input", message: "Attachments upload as binary frames, not JSON requests." },
  }),
  "pullRequest.submitReview": (deps, params) =>
    deps.pullRequestMutationService.submitReview(
      operationParams<"pullRequest.submitReview">(params),
    ),
  "pullRequest.setReadiness": (deps, params) =>
    deps.pullRequestMutationService.setReadiness(
      operationParams<"pullRequest.setReadiness">(params),
    ),
  "pullRequest.close": (deps, params) =>
    deps.pullRequestMutationService.close(operationParams<"pullRequest.close">(params)),
  "pullRequest.reopen": (deps, params) =>
    reopenPullRequest(deps, operationParams<"pullRequest.reopen">(params)),
  "pullRequest.setThreadResolved": (deps, params) =>
    deps.pullRequestMutationService.setThreadResolved(
      operationParams<"pullRequest.setThreadResolved">(params),
    ),
  "pullRequest.replyToThread": (deps, params) =>
    deps.pullRequestMutationService.replyToThread(
      operationParams<"pullRequest.replyToThread">(params),
    ),
  "pullRequest.merge": (deps, params) =>
    deps.pullRequestMutationService.merge(operationParams<"pullRequest.merge">(params)),
  "pullRequest.mergeStack": (deps, params) =>
    mergePullRequestStack(deps, operationParams<"pullRequest.mergeStack">(params)),
  "pullRequest.stacks": (deps, params, connection) =>
    deps.pullRequestService.stacks(operationParams<"pullRequest.stacks">(params), connection),
  "pullRequest.enableAutoMerge": (deps, params) =>
    deps.pullRequestMutationService.enableAutoMerge(operationParams<"pullRequest.enableAutoMerge">(params)),
  "pullRequest.disableAutoMerge": (deps, params) =>
    deps.pullRequestMutationService.disableAutoMerge(operationParams<"pullRequest.disableAutoMerge">(params)),
  "pullRequest.reviewerCandidates": (deps, params) =>
    deps.pullRequestCandidateService.reviewerCandidates(operationParams<"pullRequest.reviewerCandidates">(params)),
  "pullRequest.labelCandidates": (deps, params) =>
    deps.pullRequestCandidateService.labelCandidates(operationParams<"pullRequest.labelCandidates">(params)),
  "pullRequest.requestReview": (deps, params) =>
    deps.pullRequestMutationService.requestReview(operationParams<"pullRequest.requestReview">(params)),
  "pullRequest.removeReviewRequest": (deps, params) =>
    deps.pullRequestMutationService.removeReviewRequest(operationParams<"pullRequest.removeReviewRequest">(params)),
  "pullRequest.addLabel": (deps, params) =>
    deps.pullRequestMutationService.addLabel(operationParams<"pullRequest.addLabel">(params)),
  "pullRequest.removeLabel": (deps, params) =>
    deps.pullRequestMutationService.removeLabel(operationParams<"pullRequest.removeLabel">(params)),
} satisfies Record<PullRequestOperationMethod, PullRequestOperationHandler>;

/** Reopen on GitHub, then show the reopened state on the thread's stored link without waiting for a poll. */
async function reopenPullRequest(deps: PullRequestRouterDeps, request: PullRequestReopenRequest) {
  const result = await deps.pullRequestMutationService.reopen(request);
  if (result.ok && request.threadId) await refreshReopenedLink(deps, request.threadId, request);
  return result;
}

async function refreshReopenedLink(
  deps: PullRequestRouterDeps,
  threadId: string,
  request: PullRequestReopenRequest,
): Promise<void> {
  const { owner, repository, number } = request.identity;
  const repositoryName = `${owner}/${repository}`.toLowerCase();
  const link = deps.threadRepo.findById(threadId)?.pull_requests
    .find((candidate) => candidate.number === number && candidate.repository === repositoryName);
  if (!link) return;
  try {
    await deps.pullRequestLinkFunnel.refresh(
      threadId,
      observeLinkAs(link, request.expected.readiness === "draft" ? "draft" : "open"),
      link.linkVersion,
    );
  } catch (error) {
    // The reopen already happened on GitHub, so a failed link write must not report it as failed;
    // the next poll repairs the link.
    logger.warn("Could not refresh the link of a reopened pull request", { threadId, number, error });
  }
}

/**
 * Merge a stack on GitHub, then show every merged member on the thread's stored links without waiting for a
 * poll. Only a completed merge refreshes links: a queued group has merged nothing yet, and a failure left every
 * member unmerged.
 */
async function mergePullRequestStack(deps: PullRequestRouterDeps, request: PullRequestMergeStackRequest) {
  const result = await deps.pullRequestMutationService.mergeStack(request);
  if (result.ok && result.outcome === "merged" && request.threadId) {
    await refreshMergedLinks(deps, request.threadId, request);
  }
  return result;
}

async function refreshMergedLinks(
  deps: PullRequestRouterDeps,
  threadId: string,
  request: PullRequestMergeStackRequest,
): Promise<void> {
  const repositoryName = `${request.identity.owner}/${request.identity.repository}`.toLowerCase();
  for (const number of request.members) {
    // Read the thread again for each member: a refresh publishes a new link version for that member only.
    const link = deps.threadRepo.findById(threadId)?.pull_requests
      .find((candidate) => candidate.number === number && candidate.repository === repositoryName);
    if (!link) continue;
    try {
      await deps.pullRequestLinkFunnel.refresh(threadId, observeLinkAs(link, "merged"), link.linkVersion);
    } catch (error) {
      // The merge already happened on GitHub, so a failed link write must not report it as failed;
      // the next poll repairs the link.
      logger.warn("Could not refresh the link of a merged stack member", { threadId, number, error });
    }
  }
}

/** Defines the services required to route validated pull-request RPC calls. */
export interface PullRequestRouterDeps {
  pullRequestLinkService: PullRequestLinkService;
  pullRequestLinkFunnel: PullRequestLinkFunnel;
  githubService: GithubService;
  pullRequestService: PullRequestService;
  pullRequestMutationService: PullRequestMutationService;
  pullRequestCandidateService: PullRequestCandidateService;
  reviewWorktreeService: ReviewWorktreeService;
  prDraftService: PrDraftService;
  ciWatcherService: CiWatcherService;
  workspaceService: WorkspaceService;
  workspaceRepo: WorkspaceRepo;
  threadService: ThreadService;
  threadRepo: ThreadRepo;
  gitRepository: GitRepositoryService;
  gitWorktrees: GitWorktreeService;
}

/** Checks whether a method belongs to the pull-request RPC family. */
export function isPullRequestRpcMethod(method: WsMethodName): method is PullRequestRpcMethod {
  return Object.hasOwn(githubPullRequestMethods, method)
    || Object.hasOwn(pullRequestOperationHandlers, method);
}

/** Routes validated pull-request RPC parameters to the pull-request feature. */
export async function routePullRequestRpc(
  method: WsMethodName,
  params: unknown,
  deps: PullRequestRouterDeps,
  client: WebSocket | undefined,
): Promise<unknown> {
  const connection = client ?? DEFAULT_PULL_REQUEST_CONNECTION;
  if (isPullRequestOperationMethod(method)) {
    return pullRequestOperationHandlers[method](deps, params, connection);
  }

  switch (method) {
    case "thread.pullRequest.link": {
      const request = ThreadPullRequestLinkParamsSchema().parse(params);
      return deps.pullRequestLinkService.link(request.threadId, request.url, "manual");
    }
    case "thread.pullRequest.unlink": {
      const request = ThreadPullRequestUnlinkParamsSchema().parse(params);
      return deps.pullRequestLinkService.unlink(request.threadId, { number: request.number });
    }
    case "github.branchPr": {
      const request = githubParams<GithubBranchPrParams>(params);
      return deps.githubService.getBranchPr(request.branch, request.cwd);
    }
    case "github.pullRequestTargets.list":
      return deps.githubService.listPullRequestTargets(githubParams<PullRequestTargetsListParams>(params));
    case "github.checkStatus":
      return routeCheckStatus(deps, githubParams<GithubCheckStatusParams>(params));
    case "github.generatePrDraft": {
      const request = githubParams<GithubGeneratePrDraftParams>(params);
      return await deps.prDraftService.generateDraft(
        request.workspaceId,
        request.threadId,
        request.baseBranch,
      );
    }
    case "github.createPr":
      return routeCreatePr(deps, githubParams<GithubCreatePrParams>(params));
  }
}

function routeWatch(method: "thread.pullRequest.watch" | "thread.pullRequest.unwatch", params: unknown, service: PullRequestLinkService) {
  const request = ThreadPullRequestWatchParamsSchema().parse(params);
  return method === "thread.pullRequest.watch" ? service.watch(request.threadId, { number: request.number }, request.until)
    : service.unwatch(request.threadId, { number: request.number });
}

function isPullRequestOperationMethod(method: WsMethodName): method is PullRequestOperationMethod {
  return Object.hasOwn(pullRequestOperationHandlers, method);
}

function operationParams<M extends PullRequestOperationMethod>(
  params: unknown,
): PullRequestOperationParams[M] {
  return params as PullRequestOperationParams[M];
}

function githubParams<T>(params: unknown): T {
  return params as T;
}

/** A nonterminal link whose checks the server can read, with a stored repository and a generation. */
type ReadableLink = { number: number; repository: string; linkVersion: string };

function readableLinks(links: readonly ThreadPullRequest[]): ReadableLink[] {
  return links.flatMap((link) => {
    const live = link.state === "open" || link.state === "draft" || link.state === "unresolved";
    return live && link.repository && link.linkVersion
      ? [{ number: link.number, repository: link.repository, linkVersion: link.linkVersion }]
      : [];
  });
}

/**
 * Deliver every readable link's checks in one payload. A cached read the watcher still trusts is returned
 * as is, so a client that connects after the last push still receives it; only links without one are read live.
 */
async function routeCheckStatus(
  deps: PullRequestRouterDeps,
  params: GithubCheckStatusParams,
): Promise<ThreadChecks> {
  const thread = deps.threadRepo.findById(params.threadId);
  const workspace = thread ? deps.workspaceRepo.findById(thread.workspace_id) : null;
  if (!thread || !workspace) return { threadId: params.threadId, links: [] };

  const links: LinkChecks[] = [];
  const unread: ReadableLink[] = [];
  for (const link of readableLinks(thread.pull_requests)) {
    const cached = params.force ? null
      : deps.ciWatcherService.getFreshCache(thread.id, link.number, link.linkVersion, CHECK_STATUS_STALENESS_MS);
    if (cached) links.push({ prNumber: link.number, linkVersion: link.linkVersion, checks: cached });
    else unread.push(link);
  }
  links.push(...await readLinkChecks(deps, thread.id, workspace.path, unread));
  return { threadId: thread.id, links };
}

/** Passive polling runs every 20 seconds, so a cache older than two cycles means polling is not keeping up. */
const CHECK_STATUS_STALENESS_MS = 45_000;

async function readLinkChecks(
  deps: PullRequestRouterDeps,
  threadId: string,
  repoPath: string,
  links: readonly ReadableLink[],
): Promise<LinkChecks[]> {
  if (links.length === 0) return [];
  const snapshots = await deps.githubService.getPullRequestWatchSnapshots(links.map((link) => ({
    threadId, prNumber: link.number, repoPath, repository: link.repository,
  })));
  const read: LinkChecks[] = [];
  for (const snapshot of snapshots) {
    const link = links.find((candidate) => candidate.number === snapshot.prNumber);
    if (!link) continue;
    const current = await deps.pullRequestLinkFunnel.refresh(threadId, {
      number: link.number, state: snapshot.state, title: snapshot.title, url: snapshot.url,
    }, link.linkVersion);
    if (!current || snapshot.state === "merged" || snapshot.state === "closed") continue;
    deps.ciWatcherService.refresh(threadId, link.number, link.linkVersion, snapshot.checks);
    read.push({ prNumber: link.number, linkVersion: link.linkVersion, checks: snapshot.checks });
  }
  return read;
}

async function routeCreatePr(
  deps: PullRequestRouterDeps,
  params: GithubCreatePrParams,
): Promise<unknown> {
  const { workspace, thread } = requirePrCreationContext(deps, params);
  const { repoPath, branch } = await resolvePrCreationBranch(deps, params.threadId, workspace, thread);

  await pushPullRequestBranch(deps, repoPath, branch);
  const result = await deps.githubService.createPr({
    cwd: repoPath,
    title: params.title,
    body: params.body,
    baseBranch: params.baseBranch,
    isDraft: params.isDraft,
  });

  await deps.pullRequestLinkFunnel.link(params.threadId, {
    number: result.number, state: params.isDraft ? "draft" : "open", title: params.title, url: result.url,
    headBranch: branch, baseBranch: params.baseBranch,
  }, "created");
  deps.ciWatcherService.scheduleBumpAfterPush(params.threadId);

  return result;
}

function requirePrCreationContext(
  deps: PullRequestRouterDeps,
  params: GithubCreatePrParams,
): { workspace: Workspace; thread: Thread } {
  const workspace = deps.workspaceService.findById(params.workspaceId);
  if (!workspace) throw new Error(`Workspace ${params.workspaceId} not found`);

  const thread = deps.threadService.findById(params.threadId);
  if (!thread) throw new Error(`Thread ${params.threadId} not found`);
  if (thread.workspace_id !== params.workspaceId) {
    throw new Error(`Thread ${params.threadId} does not belong to workspace ${params.workspaceId}`);
  }
  if (thread.mode !== "worktree" || thread.checkout_state !== "named") {
    throw new Error(
      `Thread ${params.threadId} must be a named worktree checkout before creating a PR`,
    );
  }
  return { workspace, thread };
}

async function resolvePrCreationBranch(
  deps: PullRequestRouterDeps,
  threadId: string,
  workspace: Workspace,
  thread: Thread,
): Promise<{ repoPath: string; branch: string }> {
  const repoPath = deps.gitWorktrees.resolveWorkingDir(
    workspace.path,
    thread.mode,
    thread.worktree_path,
  );
  const branch = thread.branch;
  if (!branch) throw new Error(`Missing branch for thread ${threadId}`);
  validateBranchName(branch);
  const currentBranch = await deps.gitRepository.getCurrentBranchAt(repoPath);
  if (!currentBranch || currentBranch === "HEAD" || currentBranch !== branch) {
    throw new Error(
      `Thread ${threadId} checkout is on ${currentBranch ?? "HEAD"}, expected ${branch}`,
    );
  }
  return { repoPath, branch };
}

async function pushPullRequestBranch(
  deps: PullRequestRouterDeps,
  repoPath: string,
  branch: string,
): Promise<void> {
  try {
    await deps.gitRepository.push(repoPath, branch);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to push branch "${branch}" to remote. Check push permissions. Details: ${detail}`,
    );
  }
}
