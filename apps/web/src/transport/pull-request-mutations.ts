import type { PullRequestCloseRequest, PullRequestCloseResult, PullRequestMergeRequest, PullRequestMergeResult, PullRequestReopenRequest, PullRequestReopenResult, PullRequestPostCommentRequest, PullRequestPostCommentResult, PullRequestSetReadinessRequest, PullRequestSetReadinessResult, PullRequestSubmitReviewRequest, PullRequestSubmitReviewResult } from "@mcode/contracts/pull-requests";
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
  merge(request: PullRequestMergeRequest): Promise<PullRequestMergeResult>;
}

/** Create the six explicit pull request mutation methods over the active connection. */
export function getPullRequestMutationTransport(): PullRequestMutationTransport {
  const transport = getTransport();
  return {
    postComment: (request) => transport.postPullRequestComment(request),
    submitReview: (request) => transport.submitPullRequestReview(request),
    setReadiness: (request) => transport.setPullRequestReadiness(request),
    close: (request) => transport.closePullRequest(request),
    reopen: (request) => transport.reopenPullRequest(request),
    merge: (request) => transport.mergePullRequest(request),
  };
}
