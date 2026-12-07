import type { PullRequestCloseRequest, PullRequestCloseResult, PullRequestMergeRequest, PullRequestMergeResult, PullRequestReopenRequest, PullRequestReopenResult, PullRequestSetThreadResolvedRequest, PullRequestSetThreadResolvedResult, PullRequestReplyToThreadRequest, PullRequestReplyToThreadResult, PullRequestPostCommentRequest, PullRequestPostCommentResult, PullRequestSetReadinessRequest, PullRequestSetReadinessResult, PullRequestSubmitReviewRequest, PullRequestSubmitReviewResult, PullRequestDisableAutoMergeRequest, PullRequestDisableAutoMergeResult, PullRequestEnableAutoMergeRequest, PullRequestEnableAutoMergeResult, PullRequestRequestReviewRequest, PullRequestRequestReviewResult, PullRequestRemoveReviewRequestRequest, PullRequestRemoveReviewRequestResult, PullRequestAddLabelRequest, PullRequestAddLabelResult, PullRequestRemoveLabelRequest, PullRequestRemoveLabelResult, PullRequestMergeStackRequest, PullRequestMergeStackResult } from "@mcode/contracts/pull-requests";
import type { PullRequestStageAttachmentRequest, PullRequestStageAttachmentResult } from "@mcode/contracts/pull-request-attachments";
import { getTransport } from "./index";

/** Uploads the files chosen for a pull request comment before the comment posts. */
export interface PullRequestAttachmentTransport {
  /** Send one frame of a file; the staged attachment comes back with the last frame, null before it. */
  stage(
    request: PullRequestStageAttachmentRequest,
    bytes: ArrayBuffer,
  ): Promise<PullRequestStageAttachmentResult>;
}

/** Create the attachment upload method over the active connection. */
export function getPullRequestAttachmentTransport(): PullRequestAttachmentTransport {
  const transport = getTransport();
  return { stage: (request, bytes) => transport.stagePullRequestAttachment(request, bytes) };
}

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
  mergeStack(request: PullRequestMergeStackRequest): Promise<PullRequestMergeStackResult>;
  enableAutoMerge(
    request: PullRequestEnableAutoMergeRequest,
  ): Promise<PullRequestEnableAutoMergeResult>;
  disableAutoMerge(
    request: PullRequestDisableAutoMergeRequest,
  ): Promise<PullRequestDisableAutoMergeResult>;
  requestReview(request: PullRequestRequestReviewRequest): Promise<PullRequestRequestReviewResult>;
  removeReviewRequest(request: PullRequestRemoveReviewRequestRequest): Promise<PullRequestRemoveReviewRequestResult>;
  addLabel(request: PullRequestAddLabelRequest): Promise<PullRequestAddLabelResult>;
  removeLabel(request: PullRequestRemoveLabelRequest): Promise<PullRequestRemoveLabelResult>;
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
    mergeStack: (request) => transport.mergePullRequestStack(request),
    enableAutoMerge: (request) => transport.enableAutoMergePullRequest(request),
    disableAutoMerge: (request) => transport.disableAutoMergePullRequest(request),
    requestReview: (request) => transport.requestPullRequestReview(request),
    removeReviewRequest: (request) => transport.removePullRequestReviewRequest(request),
    addLabel: (request) => transport.addPullRequestLabel(request),
    removeLabel: (request) => transport.removePullRequestLabel(request),
  };
}
