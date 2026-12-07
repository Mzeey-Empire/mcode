import type { PullRequestIdentity } from "@mcode/contracts/pull-requests";
import {
  getPullRequestMutationIdentityKey,
  getPullRequestMutationLaneKey,
  getPullRequestOutcomeUnknownLane,
  type PullRequestCommentFile,
  type PullRequestMutationEffect,
  type PullRequestMutationLane,
  type PullRequestMutationStoreState,
} from "./pullRequestMutationStore";

const EMPTY_LANES: Record<PullRequestMutationEffect, PullRequestMutationLane> = {
  comment: emptyLane("comment"),
  review: emptyLane("review"),
  readiness: emptyLane("readiness"),
  close: emptyLane("close"),
  reopen: emptyLane("reopen"),
  threadResolution: emptyLane("threadResolution"),
  threadReply: emptyLane("threadReply"),
  enableAutoMerge: emptyLane("enableAutoMerge"),
  disableAutoMerge: emptyLane("disableAutoMerge"),
  merge: emptyLane("merge"),
  requestReview: emptyLane("requestReview"),
  removeReviewRequest: emptyLane("removeReviewRequest"),
  addLabel: emptyLane("addLabel"),
  removeLabel: emptyLane("removeLabel"),
  mergeStack: emptyLane("mergeStack"),
};

function emptyLane(effect: PullRequestMutationEffect): PullRequestMutationLane {
  return {
    effect,
    status: "idle",
    idempotencyKey: null,
    request: null,
    error: null,
    result: null,
    draftSnapshotKey: null,
    updatedAt: 0,
  };
}

/** Select exactly one explicit remote-effect lane; thread effects pass their thread as `scope`. */
export function selectPullRequestMutationLane(
  identity: PullRequestIdentity,
  effect: PullRequestMutationEffect,
  scope?: string,
): (state: PullRequestMutationStoreState) => PullRequestMutationLane {
  const key = getPullRequestMutationLaneKey(identity, effect, scope);
  return (state) => state.lanes[key] ?? EMPTY_LANES[effect];
}

/** Select the session issue-comment body for one pull request. */
export function selectPullRequestCommentDraft(
  identity: PullRequestIdentity,
): (state: PullRequestMutationStoreState) => string {
  const key = getPullRequestMutationIdentityKey(identity);
  return (state) => state.commentDrafts[key] ?? "";
}

const NO_FILES: readonly PullRequestCommentFile[] = [];

/** Select the files chosen for one pull request's next comment. */
export function selectPullRequestCommentFiles(
  identity: PullRequestIdentity,
): (state: PullRequestMutationStoreState) => readonly PullRequestCommentFile[] {
  const key = getPullRequestMutationIdentityKey(identity);
  return (state) => state.commentFiles[key] ?? NO_FILES;
}

/** Select the identity-level unknown-outcome receipt blocking every remote effect. */
export function selectPullRequestOutcomeUnknownLane(
  identity: PullRequestIdentity,
): (state: PullRequestMutationStoreState) => PullRequestMutationLane | null {
  return (state) => getPullRequestOutcomeUnknownLane(state.lanes, identity);
}
