import type { PullRequestCloseRequest, PullRequestCloseResult, PullRequestMergeRequest, PullRequestMergeResult, PullRequestReopenRequest, PullRequestReopenResult, PullRequestSetThreadResolvedRequest, PullRequestSetThreadResolvedResult, PullRequestReplyToThreadRequest, PullRequestReplyToThreadResult, PullRequestPostCommentRequest, PullRequestPostCommentResult, PullRequestSetReadinessRequest, PullRequestSetReadinessResult, PullRequestSubmitReviewRequest, PullRequestSubmitReviewResult, PullRequestDisableAutoMergeRequest, PullRequestDisableAutoMergeResult, PullRequestEnableAutoMergeRequest, PullRequestEnableAutoMergeResult } from "@mcode/contracts/pull-requests";
import { getTransport } from "./index";

/** Explicit, non-cancellable remote pull request mutation transport. */
export interface PullRequestMutationTransport {
  postComment(request: PullRequestPostCommentRequest): Promise<PullRequestPostCommentResult>;
  submitReview(request: PullRequestSubmitReviewRequest): Promise<PullRequestSubmitReviewResult>;
  setReadiness(
    request: PullRequestSetReadinessRequest,
  ): Promise<PullRequestSetReadinessResult>;
  close(request: PullRequestCloseRequest): Promise<PullRequestCloseResult>;
  reopen(request: PullRequestReopenRequest): Promise<PullRequestReopenResult>;
  setThreadResolved(
    request: PullRequestSetThreadResolvedRequest,
  ): Promise<PullRequestSetThreadResolvedResult>;
  replyToThread(request: PullRequestReplyToThreadRequest): Promise<PullRequestReplyToThreadResult>;
  merge(request: PullRequestMergeRequest): Promise<PullRequestMergeResult>;
  enableAutoMerge(
    request: PullRequestEnableAutoMergeRequest,
  ): Promise<PullRequestEnableAutoMergeResult>;
  disableAutoMerge(
    request: PullRequestDisableAutoMergeRequest,
  ): Promise<PullRequestDisableAutoMergeResult>;
}

/** Create the explicit pull request mutation methods over the active connection. */
export function getPullRequestMutationTransport(): PullRequestMutationTransport {
  const transport = getTransport();
  return {
    postComment: (request) => transport.postPullRequestComment(request),
    submitReview: (request) => transport.submitPullRequestReview(request),
    setReadiness: (request) => transport.setPullRequestReadiness(request),
    close: (request) => transport.closePullRequest(request),
    reopen: (request) => transport.reopenPullRequest(request),
    setThreadResolved: (request) => transport.setPullRequestThreadResolved(request),
    replyToThread: (request) => transport.replyToPullRequestThread(request),
    merge: (request) => transport.mergePullRequest(request),
    enableAutoMerge: (request) => transport.enableAutoMergePullRequest(request),
    disableAutoMerge: (request) => transport.disableAutoMergePullRequest(request),
  };
}
