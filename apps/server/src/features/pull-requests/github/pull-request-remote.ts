import type { PullRequestActor, PullRequestBoundedDataMarker, PullRequestCheck, PullRequestCommit, PullRequestConversationItem, PullRequestDetail, PullRequestIdentity, PullRequestFileChangeType, PullRequestFilePatchStatus, PullRequestRelationship, PullRequestResolveResult, PullRequestState, PullRequestSummary, PullRequestTimelineItem, PullRequestTimelineLane, PullRequestMergeMethod, PullRequestMergeability, PullRequestMutationExpected, PullRequestReadiness, PullRequestReviewDraftSubmission, PullRequestReviewState, PullRequestReviewSubmissionEvent, PullRequestLabel, PullRequestReviewerTarget, PullRequestWithdrawnReviewer } from "@mcode/contracts/pull-requests";

import type { GithubRepositoryStack, GithubStackRef, StackMergeStatus } from "./github-pull-request-stack.js";

/** Fixed remote query buckets used to load all inbox relationships without per-item requests. */
export type PullRequestRemoteBucket = "authored" | "reviewRequested" | "reviewed";

/** Authenticated viewer data needed for capability checks and viewer-keyed caches. */
export interface PullRequestViewerContext {
  actor: PullRequestActor;
  scopes: readonly string[];
  fetchedAt: Date;
  /** The GitHub host the viewer signed in to, read from the viewer's own profile URL; absent when GitHub gave none. */
  host?: string;
  /** True when the installed GitHub CLI is 2.99.0 or later and talks to github.com, so `--attach` works. */
  canAttachFiles?: boolean;
}

/** Cursor state owned by each fixed remote relationship query. */
export interface PullRequestRemoteCursorState {
  authored?: string | null;
  reviewRequested?: string | null;
  reviewed?: string | null;
}

/** Input for one bounded remote inbox page. */
export interface PullRequestRemoteListRequest {
  viewer: PullRequestViewerContext;
  relationships: readonly PullRequestRelationship[];
  states: readonly PullRequestState[];
  search?: string;
  limit: number;
  cursors: PullRequestRemoteCursorState;
  teamRequestsAllowed: boolean;
  signal: AbortSignal;
}

/** One fixed remote query bucket returned from a batched page request. */
export interface PullRequestRemoteBucketPage {
  items: PullRequestSummary[];
  endCursor: string | null;
  hasNextPage: boolean;
}

/** Bounded remote page containing every requested relationship bucket. */
export interface PullRequestRemotePage {
  buckets: Partial<Record<PullRequestRemoteBucket, PullRequestRemoteBucketPage>>;
}

/** Common input for a remote read scoped to one stable pull request identity. */
export interface PullRequestRemoteIdentityRequest {
  viewer: PullRequestViewerContext;
  identity: PullRequestIdentity;
  signal: AbortSignal;
}

/** Input for looking up one pull request by owner, repository name, and number. */
export interface PullRequestRemoteResolveRequest {
  viewer: PullRequestViewerContext;
  owner: string;
  repository: string;
  number: number;
  signal: AbortSignal;
}

/** Input for reading the GitHub stack of several pull requests at once. */
export interface PullRequestRemoteStacksRequest {
  pullRequests: readonly GithubStackRef[];
  signal: AbortSignal;
}

/** Input for starting or polling one asynchronous stack merge, addressed through the highest pull request. */
export interface PullRequestRemoteStackMergeRequest {
  target: GithubStackRef;
  /** Head commit of the target the user confirmed, which GitHub checks before merging. */
  headOid: string;
  method: PullRequestMergeMethod;
  signal: AbortSignal;
}

/** A pull request's full identity and its first-paint fields. */
export type PullRequestRemoteResolveResult = Extract<PullRequestResolveResult, { ok: true }>;

/** Input for the bounded core pull request detail read. */
export interface PullRequestRemoteDetailRequest extends PullRequestRemoteIdentityRequest {}

/** Normalized core pull request detail and its immutable-head snapshot marker. */
export interface PullRequestRemoteDetailResult {
  item: PullRequestDetail;
  /** Provider repository identity for the head fork, used only by local Review worktree setup. */
  headRepositoryNodeId?: string | null;
  snapshotMarker: string;
  boundedData: PullRequestBoundedDataMarker | null;
}

/** Input for one bounded page of pull request checks. */
export interface PullRequestRemoteChecksRequest extends PullRequestRemoteIdentityRequest {
  limit: number;
  cursor?: string;
}

/** Normalized page of pull request checks. */
export interface PullRequestRemoteChecksPage {
  items: PullRequestCheck[];
  endCursor: string | null;
  hasNextPage: boolean;
  snapshotMarker: string;
  boundedData: PullRequestBoundedDataMarker | null;
}

/** Provider cursors for the fixed issue-comment and review-thread buckets. */
export interface PullRequestRemoteCommentCursorState {
  issueComments?: string | null;
  reviewThreads?: string | null;
}

/** Input for one combined comments page. */
export interface PullRequestRemoteCommentsRequest extends PullRequestRemoteIdentityRequest {
  limit: number;
  cursors: PullRequestRemoteCommentCursorState;
}

/** Normalized combined page of issue comments and review threads. */
export interface PullRequestRemoteCommentsPage {
  items: PullRequestConversationItem[];
  cursors: PullRequestRemoteCommentCursorState;
  hasNextPage: boolean;
  /** Mutable connection marker used to detect comment and review activity drift. */
  snapshotMarker: string;
  /** Immutable-head marker used for identity-wide cache invalidation. */
  headMarker: string;
  boundedData: PullRequestBoundedDataMarker | null;
}

/** Input for one initial, older, or newer Timeline provider page. */
export interface PullRequestRemoteTimelineRequest extends PullRequestRemoteIdentityRequest {
  lane: PullRequestTimelineLane;
  limit: number;
  cursor?: string;
}

/** Normalized provider page and retained Timeline boundaries. */
export interface PullRequestRemoteTimelinePage {
  items: PullRequestTimelineItem[];
  startCursor: string | null;
  endCursor: string | null;
  hasPreviousPage: boolean;
  hasNextPage: boolean;
  /** Mutable connection marker used by initial and older Timeline cursors. */
  snapshotMarker: string;
  /** Immutable-head marker used by newer cursors and identity-wide invalidation. */
  headMarker: string;
  boundedData: PullRequestBoundedDataMarker | null;
}

/** Normalized changed-file metadata retained without remote patch text. */
export interface PullRequestRemoteFile {
  globalPosition: number;
  path: string;
  previousPath: string | null;
  changeType: PullRequestFileChangeType;
  additions: number;
  deletions: number;
  changes: number;
  blobOid: string;
  hasPatch: boolean;
}

/** Input for one authoritative GitHub changed-files page. */
export interface PullRequestRemoteFilesRequest extends PullRequestRemoteIdentityRequest {
  page: number;
  /** Comparison the caller is displaying; revalidated after reading the mutable file list. */
  baseOid: string;
  headOid: string;
  /**
   * Set for a single-commit comparison. baseOid and headOid are then that commit's parent and the commit
   * itself, which never move, so the adapter reads the commit's own file list and skips the pull request
   * snapshot check.
   */
  commit?: { baseOid: string; headOid: string };
  /**
   * Set for a net comparison between two commits of the pull request, which GitHub's comparison endpoint lists.
   * Like a single commit, it is fixed by its oids, so the pull request snapshot check is skipped.
   */
  range?: { baseOid: string; headOid: string };
}

/** One authoritative changed-files page and its immutable comparison snapshot. */
export interface PullRequestRemoteFilesPage {
  items: PullRequestRemoteFile[];
  page: number;
  hasNextPage: boolean;
  providerLimitReached: boolean;
  baseOid: string;
  headOid: string;
}

/** Input for one snapshot-qualified changed-file patch. */
export interface PullRequestRemotePatchRequest extends PullRequestRemoteIdentityRequest {
  baseOid: string;
  headOid: string;
  position: number;
  fingerprint: string;
  /** True for a single-commit comparison; see {@link PullRequestRemoteFilesRequest.commit}. */
  commitScoped?: boolean;
  /** True for a net comparison between two commits; see {@link PullRequestRemoteFilesRequest.range}. */
  rangeScoped?: boolean;
}

/** Current snapshot returned when an immutable patch locator has become stale. */
export interface PullRequestRemotePatchSnapshotChanged {
  kind: "snapshot_changed";
  baseOid: string;
  headOid: string;
}

/** Bounded patch result for one validated global-position locator. */
export interface PullRequestRemotePatchValue {
  kind: "patch";
  file: PullRequestRemoteFile;
  baseOid: string;
  headOid: string;
  status: PullRequestFilePatchStatus;
  patch: string | null;
  parsedLineCount: number | null;
}

/** Remote result for one snapshot-qualified changed-file patch. */
export type PullRequestRemotePatchResult =
  | PullRequestRemotePatchSnapshotChanged
  | PullRequestRemotePatchValue;

/** Input for one provider page of a pull request's commits. */
export interface PullRequestRemoteCommitsRequest extends PullRequestRemoteIdentityRequest {
  limit: number;
  cursor?: string;
}

/** One provider page of commits, newest first, with the pull request head it was read against. */
export interface PullRequestRemoteCommitsPage {
  items: PullRequestCommit[];
  /** Cursor for the next older page, or null on the oldest page. */
  nextCursor: string | null;
  headOid: string;
}

/** Input for the Since your last review read. */
export interface PullRequestRemoteSinceReviewRequest extends PullRequestRemoteIdentityRequest {}

/** What GitHub says about the viewer's last submitted review and what came after it. */
export interface PullRequestRemoteSinceReview {
  headOid: string;
  /** Null when the viewer has nothing to compare since; see the contract's `baseline`. */
  baseline: { oid: string; commitCount: number; changedFiles: number } | null;
}

/** Input for one provider page of the viewer's Viewed files. */
export interface PullRequestRemoteViewedFilesRequest extends PullRequestRemoteIdentityRequest {
  cursor?: string;
}

/** One provider page of paths the viewer has marked Viewed. */
export interface PullRequestRemoteViewedFilesPage {
  paths: string[];
  nextCursor: string | null;
  headOid: string;
}

/** Repository permission relevant to one freshly preflighted remote mutation. */
export type PullRequestRemoteRepositoryPermission =
  | "read"
  | "triage"
  | "write"
  | "maintain"
  | "admin"
  | null;

/** Current review-thread state used to authorize one submitted reply draft. */
export interface PullRequestRemoteReplyThread {
  providerNodeId: string;
  pullRequestProviderNodeId: string;
  isOutdated: boolean;
  isResolved: boolean;
  viewerCanReply: boolean;
  viewerCanResolve: boolean;
  viewerCanUnresolve: boolean;
}

/** Review-thread state GitHub reports right after a resolve or unresolve. */
export interface PullRequestRemoteThreadResolution {
  providerNodeId: string;
  isResolved: boolean;
  resolvedBy: PullRequestActor | null;
}

/** Fresh remote state and permissions checked immediately before a mutation. */
export interface PullRequestRemoteMutationPreflight {
  viewerNodeId: string;
  snapshot: PullRequestMutationExpected;
  locked: boolean;
  viewerPermission: PullRequestRemoteRepositoryPermission;
  allowedMergeMethods: PullRequestMergeMethod[];
  viewerCanUpdate: boolean;
  viewerCanClose: boolean;
  viewerCanReopen: boolean;
  viewerCanMergeAsAdmin: boolean;
  viewerCanEnableAutoMerge: boolean;
  viewerCanDisableAutoMerge: boolean;
  /** The repository setting that allows auto-merge at all. */
  autoMergeAllowed: boolean;
  /** The base branch merges through a merge queue, which a direct merge or a schedule cannot use. */
  mergeQueueRequired: boolean;
  viewerDidAuthor: boolean;
  mergeability: PullRequestMergeability;
  mergeStateStatus: string;
  replyThreads: PullRequestRemoteReplyThread[];
}

/** Input for one fresh remote mutation preflight. */
export interface PullRequestRemoteMutationPreflightRequest
  extends PullRequestRemoteIdentityRequest {
  replyThreadIds: readonly string[];
}

/** Created issue-comment receipt returned by the provider adapter. */
export interface PullRequestRemoteCommentReceipt {
  providerNodeId: string;
  url: string;
  createdAt: string;
}

/** Submitted review receipt returned by the provider adapter. */
export interface PullRequestRemoteReviewReceipt {
  providerNodeId: string;
  url: string;
  state: PullRequestReviewState;
  submittedAt: string;
}

/** Merged commit receipt returned by the provider adapter when available. */
export interface PullRequestRemoteMergeReceipt {
  oid: string;
  url: string;
}

/** Explicit mutation methods implemented by a pull request provider adapter. */
export interface PullRequestRemoteMutationClient {
  preflightMutation(
    request: PullRequestRemoteMutationPreflightRequest,
  ): Promise<PullRequestRemoteMutationPreflight>;
  postComment(input: {
    pullRequestProviderNodeId: string;
    /** Where the pull request lives, for the CLI path that attaches files. */
    pullRequest: { owner: string; repository: string; number: number };
    body: string;
    /** Files to upload with the comment. GraphQL cannot upload them, so a comment with files goes through `gh pr comment`. */
    attachments?: readonly { path: string; alt: string }[];
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<PullRequestRemoteCommentReceipt>;
  /** Plan tier of the account that owns a repository, which sets the video upload limit. Unknown reads as "free". */
  getAccountPlan(owner: string, signal: AbortSignal): Promise<"free" | "paid">;
  setThreadResolved(input: {
    threadProviderNodeId: string;
    resolved: boolean;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<PullRequestRemoteThreadResolution>;
  setFileViewed(input: {
    pullRequestProviderNodeId: string;
    path: string;
    viewed: boolean;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<void>;
  replyToThread(input: {
    threadProviderNodeId: string;
    body: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<PullRequestRemoteCommentReceipt>;
  beginReview(input: {
    pullRequestProviderNodeId: string;
    headOid: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<string>;
  addReviewDrafts(input: {
    pullRequestReviewId: string;
    drafts: readonly PullRequestReviewDraftSubmission[];
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<void>;
  submitReview(input: {
    pullRequestReviewId: string;
    event: PullRequestReviewSubmissionEvent;
    body?: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<PullRequestRemoteReviewReceipt>;
  deletePendingReview(input: {
    pullRequestReviewId: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<void>;
  setReadiness(input: {
    pullRequestProviderNodeId: string;
    readiness: PullRequestReadiness;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<PullRequestReadiness>;
  close(input: {
    pullRequestProviderNodeId: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<"closed">;
  reopen(input: {
    pullRequestProviderNodeId: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<"open">;
  enableAutoMerge(input: {
    pullRequestProviderNodeId: string;
    expectedHeadOid: string;
    method: PullRequestMergeMethod;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<PullRequestMergeMethod>;
  disableAutoMerge(input: {
    pullRequestProviderNodeId: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<void>;
  merge(input: {
    pullRequestProviderNodeId: string;
    expectedHeadOid: string;
    method: PullRequestMergeMethod;
    commitHeadline?: string;
    commitBody?: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<PullRequestRemoteMergeReceipt | null>;
  /** Ask one more user or team for review, keeping the reviewers already requested. */
  requestReview(input: {
    pullRequestProviderNodeId: string;
    reviewer: PullRequestReviewerTarget;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<void>;
  /** Withdraw one pending review request, keeping the others. */
  removeReviewRequest(input: {
    identity: PullRequestIdentity;
    pullRequestProviderNodeId: string;
    reviewer: PullRequestWithdrawnReviewer;
    signal: AbortSignal;
  }): Promise<void>;
  addLabel(input: {
    pullRequestProviderNodeId: string;
    labelProviderNodeId: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<void>;
  removeLabel(input: {
    pullRequestProviderNodeId: string;
    labelProviderNodeId: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<void>;
  /**
   * Ask GitHub to merge the target and every unmerged pull request below it in one atomic step, or to queue
   * them together. GitHub answers at once with a status that may still be pending.
   */
  startStackMerge(input: PullRequestRemoteStackMergeRequest): Promise<StackMergeStatus>;
  /** Read the status of a pending stack merge by the id GitHub returned. */
  pollStackMerge(input: { target: GithubStackRef; uuid: string; signal: AbortSignal }): Promise<StackMergeStatus>;
}

/** Reads behind the Summary menus that ask someone to review and put labels on a pull request. */
export interface PullRequestRemoteCandidateClient {
  getViewer(signal: AbortSignal): Promise<PullRequestViewerContext>;
  /** The repository's first assignable users, and its organization teams when `includeTeams` is set. */
  listReviewerCandidates(input: {
    identity: PullRequestIdentity;
    includeTeams: boolean;
    signal: AbortSignal;
  }): Promise<PullRequestReviewerTarget[]>;
  /** The repository's first labels. */
  listLabelCandidates(input: { identity: PullRequestIdentity; signal: AbortSignal }): Promise<PullRequestLabel[]>;
}

/** Provider adapter used by the pull request read service. */
export interface PullRequestRemoteClient {
  /** Drop conditional HTTP responses invalidated by a watcher observation. */
  invalidatePullRequestCache?: (owner: string, repository: string, number: number) => void;
  getViewer(signal: AbortSignal): Promise<PullRequestViewerContext>;
  listPage(request: PullRequestRemoteListRequest): Promise<PullRequestRemotePage>;
  getDetail(request: PullRequestRemoteDetailRequest): Promise<PullRequestRemoteDetailResult>;
  resolvePullRequest(request: PullRequestRemoteResolveRequest): Promise<PullRequestRemoteResolveResult>;
  listChecks(request: PullRequestRemoteChecksRequest): Promise<PullRequestRemoteChecksPage>;
  listComments(request: PullRequestRemoteCommentsRequest): Promise<PullRequestRemoteCommentsPage>;
  listTimeline(request: PullRequestRemoteTimelineRequest): Promise<PullRequestRemoteTimelinePage>;
  listFiles(request: PullRequestRemoteFilesRequest): Promise<PullRequestRemoteFilesPage>;
  getPatch(request: PullRequestRemotePatchRequest): Promise<PullRequestRemotePatchResult>;
  listCommits(request: PullRequestRemoteCommitsRequest): Promise<PullRequestRemoteCommitsPage>;
  listViewedFiles(request: PullRequestRemoteViewedFilesRequest): Promise<PullRequestRemoteViewedFilesPage>;
  /** Read the GitHub stack of each requested pull request that belongs to one. */
  readStacks(request: PullRequestRemoteStacksRequest): Promise<GithubRepositoryStack[]>;
  readSinceReview(request: PullRequestRemoteSinceReviewRequest): Promise<PullRequestRemoteSinceReview>;
}
