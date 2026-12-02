import { PULL_REQUEST_LABELS_MAX, PULL_REQUEST_MUTATION_BODY_MAX_BYTES, PULL_REQUEST_REVIEWERS_MAX, type PullRequestDetail, type PullRequestLabel, type PullRequestReviewerTarget, type PullRequestReplyToThreadRequest, type PullRequestReplyToThreadResult, type PullRequestSetThreadResolvedRequest, type PullRequestSetThreadResolvedResult, type PullRequestCloseRequest, type PullRequestCloseResult, type PullRequestIdentity, type PullRequestMergeRequest, type PullRequestMergeResult, type PullRequestMutationError, type PullRequestReopenRequest, type PullRequestReopenResult, type PullRequestPostCommentRequest, type PullRequestPostCommentResult, type PullRequestSetReadinessRequest, type PullRequestSetReadinessResult, type PullRequestSubmitReviewRequest, type PullRequestSubmitReviewResult, type PullRequestDisableAutoMergeRequest, type PullRequestDisableAutoMergeResult, type PullRequestEnableAutoMergeRequest, type PullRequestEnableAutoMergeResult, type PullRequestRequestReviewRequest, type PullRequestRequestReviewResult, type PullRequestRemoveReviewRequestRequest, type PullRequestRemoveReviewRequestResult, type PullRequestAddLabelRequest, type PullRequestAddLabelResult, type PullRequestRemoveLabelRequest, type PullRequestRemoveLabelResult, type PullRequestMergeStackRequest, type PullRequestMergeStackResult } from "@mcode/contracts/pull-requests";
import { create } from "zustand";
import {
  checkPullRequestCommentFile,
  uploadPullRequestCommentFile,
} from "@/features/pull-requests/lib/pull-request-comment-files";
import {
  getPullRequestAttachmentTransport,
  getPullRequestMutationTransport,
  type PullRequestAttachmentTransport,
  type PullRequestMutationTransport,
} from "@/transport/pull-request-mutations";
import {
  getPullRequestTransport,
  type PullRequestTransport,
} from "@/transport/pull-requests";
import { usePullRequestCodeStore } from "./pullRequestCodeStore";
import { getPullRequestDetailKey, usePullRequestDetailStore } from "./pullRequestDetailStore";
import { usePullRequestReviewDraftStore } from "./pullRequestReviewDraftStore";
import { usePullRequestStore } from "./pullRequestStore";

/** Independently confirmed remote effect for one pull request. */
export type PullRequestMutationEffect =
  | "comment"
  | "review"
  | "readiness"
  | "close"
  | "reopen"
  | "threadResolution"
  | "threadReply"
  | "merge"
  | "mergeStack"
  | "enableAutoMerge"
  | "disableAutoMerge"
  | "requestReview"
  | "removeReviewRequest"
  | "addLabel"
  | "removeLabel";

/** Lifecycle of one explicit, non-cancellable remote mutation. */
export type PullRequestMutationStatus = "idle" | "submitting" | "error" | "accepted";

type PullRequestMutationRequest =
  | PullRequestPostCommentRequest
  | PullRequestSubmitReviewRequest
  | PullRequestSetReadinessRequest
  | PullRequestCloseRequest
  | PullRequestReopenRequest
  | PullRequestSetThreadResolvedRequest
  | PullRequestReplyToThreadRequest
  | PullRequestMergeRequest
  | PullRequestMergeStackRequest
  | PullRequestEnableAutoMergeRequest
  | PullRequestDisableAutoMergeRequest
  | PullRequestRequestReviewRequest
  | PullRequestRemoveReviewRequestRequest
  | PullRequestAddLabelRequest
  | PullRequestRemoveLabelRequest;

/** Result union returned by the explicit mutation methods. */
export type PullRequestMutationResult =
  | PullRequestPostCommentResult
  | PullRequestSubmitReviewResult
  | PullRequestSetReadinessResult
  | PullRequestCloseResult
  | PullRequestReopenResult
  | PullRequestSetThreadResolvedResult
  | PullRequestReplyToThreadResult
  | PullRequestMergeResult
  | PullRequestMergeStackResult
  | PullRequestEnableAutoMergeResult
  | PullRequestDisableAutoMergeResult
  | PullRequestRequestReviewResult
  | PullRequestRemoveReviewRequestResult
  | PullRequestAddLabelResult
  | PullRequestRemoveLabelResult;

/** One identity-and-effect lane retained for safe same-key retries. */
export interface PullRequestMutationLane {
  effect: PullRequestMutationEffect;
  status: PullRequestMutationStatus;
  idempotencyKey: string | null;
  request: PullRequestMutationRequest | null;
  error: PullRequestMutationError | null;
  result: PullRequestMutationResult | null;
  draftSnapshotKey: string | null;
  updatedAt: number;
}

type PullRequestOutcomeUnknownLane = PullRequestMutationLane & {
  status: "error";
  error: PullRequestMutationError;
};

/** Optional transports used by mutation actions and their read-cache refresh. */
export interface PullRequestMutationDependencies {
  mutationTransport?: PullRequestMutationTransport;
  readTransport?: PullRequestTransport;
  attachmentTransport?: PullRequestAttachmentTransport;
}

/** One file chosen for the next comment, with the server's id for it once it has been uploaded. */
export interface PullRequestCommentFile {
  /** Stable key for the chip, since two files can share a name. */
  key: string;
  file: File;
  /** Set after the server holds the file; a comment names it by this id. Null until then. */
  stagedId: string | null;
}

/** Result of sending a comment: GitHub's answer, or the upload that failed before anything was posted. */
export type PullRequestSendCommentResult =
  | PullRequestPostCommentResult
  | { ok: false; uploadFailed: true; error: PullRequestMutationError };

/** Public state and actions for explicit pull request remote effects. */
export interface PullRequestMutationStoreState {
  lanes: Record<string, PullRequestMutationLane>;
  commentDrafts: Record<string, string>;
  /** Files chosen for each pull request's next comment; kept until the comment posts. */
  commentFiles: Record<string, readonly PullRequestCommentFile[]>;
  /** Bumped when something outside the comment box, such as a comment's Reply, wants it focused. */
  commentFocusRequest: number;
  setCommentDraft: (identity: PullRequestIdentity, body: string) => boolean;
  /** Add chosen files to the next comment. Returns the reason the first refused file was refused, or null. */
  addCommentFiles: (identity: PullRequestIdentity, files: readonly File[]) => string | null;
  removeCommentFile: (identity: PullRequestIdentity, key: string) => void;
  requestCommentFocus: () => void;
  /** Upload any chosen files, then post the comment with them. Nothing posts when an upload fails. */
  sendComment: (
    request: Omit<PullRequestPostCommentRequest, "idempotencyKey" | "attachments">,
    dependencies?: PullRequestMutationDependencies,
  ) => Promise<PullRequestSendCommentResult>;
  postComment: (
    request: Omit<PullRequestPostCommentRequest, "idempotencyKey">,
    dependencies?: PullRequestMutationDependencies,
  ) => Promise<PullRequestPostCommentResult>;
  submitReview: (
    request: Omit<PullRequestSubmitReviewRequest, "idempotencyKey">,
    draftSnapshotKey: string,
    dependencies?: PullRequestMutationDependencies,
  ) => Promise<PullRequestSubmitReviewResult>;
  setReadiness: (
    request: Omit<PullRequestSetReadinessRequest, "idempotencyKey">,
    dependencies?: PullRequestMutationDependencies,
  ) => Promise<PullRequestSetReadinessResult>;
  close: (
    request: Omit<PullRequestCloseRequest, "idempotencyKey">,
    dependencies?: PullRequestMutationDependencies,
  ) => Promise<PullRequestCloseResult>;
  reopen: (
    request: Omit<PullRequestReopenRequest, "idempotencyKey">,
    dependencies?: PullRequestMutationDependencies,
  ) => Promise<PullRequestReopenResult>;
  setThreadResolved: (
    request: Omit<PullRequestSetThreadResolvedRequest, "idempotencyKey">,
    dependencies?: PullRequestMutationDependencies,
  ) => Promise<PullRequestSetThreadResolvedResult>;
  replyToThread: (
    request: Omit<PullRequestReplyToThreadRequest, "idempotencyKey">,
    dependencies?: PullRequestMutationDependencies,
  ) => Promise<PullRequestReplyToThreadResult>;
  merge: (
    request: Omit<PullRequestMergeRequest, "idempotencyKey">,
    dependencies?: PullRequestMutationDependencies,
  ) => Promise<PullRequestMergeResult>;
  /**
   * Merge a stack all or nothing. The request names the highest pull request being merged, which may not be the
   * one the user is looking at, so the lane belongs to `shownOn`: the pull request whose bar shows the progress
   * and the failure. It defaults to the request's own pull request.
   */
  mergeStack: (
    request: Omit<PullRequestMergeStackRequest, "idempotencyKey">,
    dependencies?: PullRequestMutationDependencies,
    shownOn?: PullRequestIdentity,
  ) => Promise<PullRequestMergeStackResult>;
  enableAutoMerge: (
    request: Omit<PullRequestEnableAutoMergeRequest, "idempotencyKey">,
    dependencies?: PullRequestMutationDependencies,
  ) => Promise<PullRequestEnableAutoMergeResult>;
  disableAutoMerge: (
    request: Omit<PullRequestDisableAutoMergeRequest, "idempotencyKey">,
    dependencies?: PullRequestMutationDependencies,
  ) => Promise<PullRequestDisableAutoMergeResult>;
  requestReview: (
    request: Omit<PullRequestRequestReviewRequest, "idempotencyKey">,
    dependencies?: PullRequestMutationDependencies,
  ) => Promise<PullRequestRequestReviewResult>;
  removeReviewRequest: (
    request: Omit<PullRequestRemoveReviewRequestRequest, "idempotencyKey">,
    dependencies?: PullRequestMutationDependencies,
  ) => Promise<PullRequestRemoveReviewRequestResult>;
  addLabel: (
    request: Omit<PullRequestAddLabelRequest, "idempotencyKey">,
    dependencies?: PullRequestMutationDependencies,
  ) => Promise<PullRequestAddLabelResult>;
  removeLabel: (
    request: Omit<PullRequestRemoveLabelRequest, "idempotencyKey">,
    dependencies?: PullRequestMutationDependencies,
  ) => Promise<PullRequestRemoveLabelResult>;
  /**
   * Resend a lane's last request with its original key. Thread effects pass the thread as `scope`, and the
   * reviewer and label effects pass the reviewer's or the label's node id.
   */
  retry: (
    identity: PullRequestIdentity,
    effect: PullRequestMutationEffect,
    dependencies?: PullRequestMutationDependencies,
    scope?: string,
  ) => Promise<PullRequestMutationResult | null>;
  acknowledgeOutcomeUnknownAfterRefresh: (
    identity: PullRequestIdentity,
    refresh: () => Promise<boolean> | boolean,
  ) => Promise<boolean>;
  clearLane: (identity: PullRequestIdentity, effect: PullRequestMutationEffect, scope?: string) => void;
  reset: () => void;
}

const textEncoder = new TextEncoder();
const inFlightByLane = new Map<string, Promise<PullRequestMutationResult>>();
const MAX_MUTATION_LANES = 512;
const MAX_COMMENT_DRAFTS = 100;

/** Return the stable key for one identity and explicit remote effect. */
export function getPullRequestMutationLaneKey(
  identity: PullRequestIdentity,
  effect: PullRequestMutationEffect,
  scope?: string,
): string {
  return `${getPullRequestDetailKey(identity)}:${effect}${scope ? `:${scope}` : ""}`;
}

/** The node id of whoever a reviewer target names, which scopes a review request to its own lane. */
export function getPullRequestReviewerNodeId(reviewer: PullRequestRequestReviewRequest["reviewer"]): string {
  return reviewer.kind === "user" ? reviewer.actor.providerNodeId : reviewer.providerNodeId;
}

/**
 * Effects that act on one of many targets get a lane per target, so a second pick is not swallowed as a
 * duplicate of the first one still in flight.
 */
function requestScope(request: PullRequestMutationRequest): string | undefined {
  if ("threadProviderNodeId" in request) return request.threadProviderNodeId;
  if ("reviewer" in request) return getPullRequestReviewerNodeId(request.reviewer);
  if ("label" in request) return request.label.providerNodeId;
  return undefined;
}

/** Return the stable identity key used by mutation-owned session drafts. */
export function getPullRequestMutationIdentityKey(identity: PullRequestIdentity): string {
  return getPullRequestDetailKey(identity);
}

/** Return the newest unknown-outcome receipt quarantining one pull request identity. */
export function getPullRequestOutcomeUnknownLane(
  lanes: Record<string, PullRequestMutationLane>,
  identity: PullRequestIdentity,
): PullRequestOutcomeUnknownLane | null {
  const identityPrefix = `${getPullRequestMutationIdentityKey(identity)}:`;
  let newest: PullRequestOutcomeUnknownLane | null = null;
  for (const [key, lane] of Object.entries(lanes)) {
    if (
      !key.startsWith(identityPrefix) ||
      lane.status !== "error" ||
      lane.error?.conflictReason !== "outcome_unknown" ||
      (newest && newest.updatedAt >= lane.updatedAt)
    ) {
      continue;
    }
    newest = lane as PullRequestOutcomeUnknownLane;
  }
  return newest;
}

function outcomeUnknown(): PullRequestMutationError {
  return {
    code: "conflict",
    conflictReason: "outcome_unknown",
    message: "The remote outcome could not be confirmed.",
  };
}

function withBoundedLane(
  lanes: Record<string, PullRequestMutationLane>,
  laneKey: string,
  lane: PullRequestMutationLane,
): Record<string, PullRequestMutationLane> {
  const next = { ...lanes, [laneKey]: lane };
  if (Object.keys(next).length <= MAX_MUTATION_LANES) return next;
  const evictable = Object.entries(next)
    .filter(([key, candidate]) => key !== laneKey && !laneMustBeRetained(candidate))
    .sort((left, right) => left[1].updatedAt - right[1].updatedAt);
  while (Object.keys(next).length > MAX_MUTATION_LANES) {
    const oldest = evictable.shift();
    if (!oldest) break;
    delete next[oldest[0]];
  }
  return next;
}

function laneMustBeRetained(lane: PullRequestMutationLane): boolean {
  return (
    lane.status === "submitting" ||
    (lane.status === "error" && lane.error?.conflictReason === "outcome_unknown")
  );
}

type PullRequestMutationCall = (
  transport: PullRequestMutationTransport,
  request: PullRequestMutationRequest,
) => Promise<PullRequestMutationResult>;

const MUTATION_CALLS: Record<PullRequestMutationEffect, PullRequestMutationCall> = {
  comment: (transport, request) => transport.postComment(request as PullRequestPostCommentRequest),
  review: (transport, request) => transport.submitReview(request as PullRequestSubmitReviewRequest),
  readiness: (transport, request) => transport.setReadiness(request as PullRequestSetReadinessRequest),
  close: (transport, request) => transport.close(request as PullRequestCloseRequest),
  reopen: (transport, request) => transport.reopen(request as PullRequestReopenRequest),
  threadResolution: (transport, request) =>
    transport.setThreadResolved(request as PullRequestSetThreadResolvedRequest),
  threadReply: (transport, request) => transport.replyToThread(request as PullRequestReplyToThreadRequest),
  merge: (transport, request) => transport.merge(request as PullRequestMergeRequest),
  mergeStack: (transport, request) => transport.mergeStack(request as PullRequestMergeStackRequest),
  enableAutoMerge: (transport, request) =>
    transport.enableAutoMerge(request as PullRequestEnableAutoMergeRequest),
  disableAutoMerge: (transport, request) =>
    transport.disableAutoMerge(request as PullRequestDisableAutoMergeRequest),
  requestReview: (transport, request) => transport.requestReview(request as PullRequestRequestReviewRequest),
  removeReviewRequest: (transport, request) =>
    transport.removeReviewRequest(request as PullRequestRemoveReviewRequestRequest),
  addLabel: (transport, request) => transport.addLabel(request as PullRequestAddLabelRequest),
  removeLabel: (transport, request) => transport.removeLabel(request as PullRequestRemoveLabelRequest),
};

function callMutation(
  effect: PullRequestMutationEffect,
  request: PullRequestMutationRequest,
  transport: PullRequestMutationTransport,
): Promise<PullRequestMutationResult> {
  return MUTATION_CALLS[effect](transport, request);
}

function invalidateReadCaches(
  identity: PullRequestIdentity,
  transport: PullRequestTransport,
): void {
  void Promise.allSettled([
    usePullRequestStore.getState().invalidateAfterMutation(transport),
    usePullRequestDetailStore.getState().invalidateAfterMutation(identity, transport),
    usePullRequestCodeStore.getState().invalidateAfterMutation(identity, transport),
  ]);
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([entryKey]) => entryKey !== key));
}

/** Drop the posted text and the files it carried, keeping anything the user chose after pressing send. */
function clearPostedComment(identity: PullRequestIdentity, request: PullRequestPostCommentRequest): void {
  const identityKey = getPullRequestMutationIdentityKey(identity);
  const postedIds = new Set(request.attachments?.map((attachment) => attachment.id));
  usePullRequestMutationStore.setState((state) => {
    const remainingFiles = (state.commentFiles[identityKey] ?? []).filter(
      (entry) => !entry.stagedId || !postedIds.has(entry.stagedId),
    );
    return {
      commentDrafts:
        state.commentDrafts[identityKey] === request.body
          ? withoutKey(state.commentDrafts, identityKey)
          : state.commentDrafts,
      commentFiles:
        remainingFiles.length > 0
          ? { ...state.commentFiles, [identityKey]: remainingFiles }
          : withoutKey(state.commentFiles, identityKey),
    };
  });
}

function patchCommentFiles(
  identityKey: string,
  update: (files: readonly PullRequestCommentFile[]) => readonly PullRequestCommentFile[],
): void {
  usePullRequestMutationStore.setState((state) => {
    const files = update(state.commentFiles[identityKey] ?? []);
    return {
      commentFiles: files.length > 0
        ? { ...state.commentFiles, [identityKey]: files }
        : withoutKey(state.commentFiles, identityKey),
    };
  });
}

function uploadFailure(message: string): PullRequestSendCommentResult {
  return { ok: false, uploadFailed: true, error: { code: "remote_unavailable", message } };
}

async function stageChosenFiles(
  identity: PullRequestIdentity,
  chosen: readonly PullRequestCommentFile[],
  attachmentTransport: PullRequestAttachmentTransport,
): Promise<PullRequestSendCommentResult | null> {
  const identityKey = getPullRequestMutationIdentityKey(identity);
  for (const entry of chosen) {
    if (entry.stagedId) continue;
    const upload = await uploadPullRequestCommentFile(attachmentTransport, entry.file, identity.owner);
    if (!upload.ok) return uploadFailure(upload.message);
    patchCommentFiles(identityKey, (files) =>
      files.map((file) => (file.key === entry.key ? { ...file, stagedId: upload.id } : file)),
    );
  }
  return null;
}

/**
 * Upload the files still waiting on the server, then post the comment naming every staged file. A file the
 * server already holds is not sent again, so a retry after a failed post resends only the comment.
 */
async function sendCommentWithFiles(
  request: Omit<PullRequestPostCommentRequest, "idempotencyKey" | "attachments">,
  dependencies: PullRequestMutationDependencies = {},
): Promise<PullRequestSendCommentResult> {
  const identityKey = getPullRequestMutationIdentityKey(request.identity);
  const store = usePullRequestMutationStore.getState();
  const chosen = store.commentFiles[identityKey] ?? [];
  if (chosen.length === 0) return store.postComment(request, dependencies);
  const attachmentTransport = dependencies.attachmentTransport ?? getPullRequestAttachmentTransport();
  const failed = await stageChosenFiles(request.identity, chosen, attachmentTransport);
  if (failed) return failed;
  const attachments = (usePullRequestMutationStore.getState().commentFiles[identityKey] ?? [])
    .flatMap((file) => (file.stagedId ? [{ id: file.stagedId }] : []));
  const result = await usePullRequestMutationStore.getState().postComment(
    { ...request, attachments },
    dependencies,
  );
  // The server dropped a staged file (restart or expiry); upload it again on the next send.
  if (!result.ok && result.error.code === "invalid_input") {
    patchCommentFiles(identityKey, (files) => files.map((file) => ({ ...file, stagedId: null })));
  }
  return result;
}

function clearSubmittedReviewDrafts(
  draftSnapshotKey: string,
  acceptedDraftIds: readonly string[],
  summaryBody: string,
): void {
  const drafts = usePullRequestReviewDraftStore.getState();
  drafts.removeAcceptedDrafts(draftSnapshotKey, acceptedDraftIds);
  drafts.clearSummaryDraft(draftSnapshotKey, summaryBody);
}

/** The detail with this reviewer asked to review, replacing any earlier review of theirs, as GitHub does. */
function withRequestedReviewer(detail: PullRequestDetail, target: PullRequestReviewerTarget): PullRequestDetail {
  const id = getPullRequestReviewerNodeId(target);
  const others = detail.reviewers.filter((reviewer) => getPullRequestReviewerNodeId(reviewer.target) !== id);
  // A detail already at the reviewer cap cannot show one more; the refetch that follows has the truth.
  if (others.length >= PULL_REQUEST_REVIEWERS_MAX) return detail;
  return { ...detail, reviewers: [...others, { target, state: "requested", submittedAt: null }] };
}

/** The detail without this reviewer's pending request; a reviewer who already reviewed keeps their row. */
function withoutRequestedReviewer(detail: PullRequestDetail, target: PullRequestReviewerTarget): PullRequestDetail {
  const id = getPullRequestReviewerNodeId(target);
  return {
    ...detail,
    reviewers: detail.reviewers.filter(
      (reviewer) => !(reviewer.state === "requested" && getPullRequestReviewerNodeId(reviewer.target) === id),
    ),
  };
}

function withLabel(detail: PullRequestDetail, label: PullRequestLabel): PullRequestDetail {
  const labels = detail.labels ?? [];
  if (labels.some((existing) => existing.providerNodeId === label.providerNodeId)) return detail;
  return labels.length >= PULL_REQUEST_LABELS_MAX ? detail : { ...detail, labels: [...labels, label] };
}

function withoutLabel(detail: PullRequestDetail, label: PullRequestLabel): PullRequestDetail {
  if (!detail.labels) return detail;
  return { ...detail, labels: detail.labels.filter((existing) => existing.providerNodeId !== label.providerNodeId) };
}

function applyAcceptedResult(
  identity: PullRequestIdentity,
  request: PullRequestMutationRequest,
  result: PullRequestMutationResult,
  draftSnapshotKey: string | null,
): void {
  if (!result.ok) return;
  switch (result.effect) {
    case "comment":
      clearPostedComment(identity, request as PullRequestPostCommentRequest);
      break;
    case "review":
      if (draftSnapshotKey) {
        clearSubmittedReviewDrafts(
          draftSnapshotKey,
          result.acceptedDraftIds,
          (request as PullRequestSubmitReviewRequest).body ?? "",
        );
      }
      break;
    case "threadResolution":
      usePullRequestDetailStore.getState().patchThreadResolution(identity, result.thread);
      break;
    default: {
      const patch = targetWritePatch(result);
      if (patch) usePullRequestDetailStore.getState().patchDetail(identity, patch);
    }
  }
}

function targetWritePatch(
  result: Extract<PullRequestMutationResult, { ok: true }>,
): ((detail: PullRequestDetail) => PullRequestDetail) | null {
  switch (result.effect) {
    case "requestReview":
      return (detail) => withRequestedReviewer(detail, result.reviewer);
    case "removeReviewRequest":
      return (detail) => withoutRequestedReviewer(detail, result.reviewer);
    case "addLabel":
      return (detail) => withLabel(detail, result.label);
    case "removeLabel":
      return (detail) => withoutLabel(detail, result.label);
    default:
      return null;
  }
}

function finishAccepted(
  identity: PullRequestIdentity,
  request: PullRequestMutationRequest,
  result: PullRequestMutationResult,
  draftSnapshotKey: string | null,
  readTransport: PullRequestTransport,
): void {
  applyAcceptedResult(identity, request, result, draftSnapshotKey);
  invalidateReadCaches(identity, readTransport);
  // A stack merge changes every member it took, not only the one the user picked.
  if (result.ok && result.effect === "mergeStack") {
    for (const number of result.members) {
      if (number !== identity.number) invalidateReadCaches({ ...identity, number }, readTransport);
    }
  }
}

async function dispatchMutation(
  identity: PullRequestIdentity,
  effect: PullRequestMutationEffect,
  request: PullRequestMutationRequest,
  draftSnapshotKey: string | null,
  dependencies: PullRequestMutationDependencies = {},
): Promise<PullRequestMutationResult> {
  const laneKey = getPullRequestMutationLaneKey(identity, effect, requestScope(request));
  const running = inFlightByLane.get(laneKey);
  if (running) return running;
  const retainedLane = getPullRequestOutcomeUnknownLane(
    usePullRequestMutationStore.getState().lanes,
    identity,
  );
  if (retainedLane) {
    return (
      retainedLane.result ?? {
        ok: false,
        error: retainedLane.error,
      }
    );
  }
  const mutationTransport =
    dependencies.mutationTransport ?? getPullRequestMutationTransport();
  const readTransport = dependencies.readTransport ?? getPullRequestTransport();
  const existingLane = usePullRequestMutationStore.getState().lanes[laneKey];
  if (
    !existingLane &&
    Object.keys(usePullRequestMutationStore.getState().lanes).length >=
      MAX_MUTATION_LANES &&
    Object.values(usePullRequestMutationStore.getState().lanes).every(laneMustBeRetained)
  ) {
    return {
      ok: false,
      error: {
        code: "invalid_input",
        message: "Too many pull request mutations are still pending.",
      },
    };
  }
  usePullRequestMutationStore.setState((state) => ({
    lanes: withBoundedLane(state.lanes, laneKey, {
        effect,
        status: "submitting",
        idempotencyKey: request.idempotencyKey,
        request,
        error: null,
        result: null,
        draftSnapshotKey,
        updatedAt: Date.now(),
      }),
  }));

  const task = (async (): Promise<PullRequestMutationResult> => {
    let result: PullRequestMutationResult;
    try {
      result = await callMutation(effect, request, mutationTransport);
    } catch {
      result = { ok: false, error: outcomeUnknown() };
    }
    usePullRequestMutationStore.setState((state) => ({
      lanes: withBoundedLane(state.lanes, laneKey, {
          effect,
          status: result.ok ? "accepted" : "error",
          idempotencyKey: request.idempotencyKey,
          request,
          error: result.ok ? null : result.error,
          result,
          draftSnapshotKey,
          updatedAt: Date.now(),
        }),
    }));
    if (result.ok) {
      finishAccepted(identity, request, result, draftSnapshotKey, readTransport);
    } else if (result.error.conflictReason === "permission_changed") {
      void usePullRequestStore.getState().loadCapabilities(readTransport);
    }
    return result;
  })().finally(() => {
    if (inFlightByLane.get(laneKey) === task) inFlightByLane.delete(laneKey);
  });
  inFlightByLane.set(laneKey, task);
  return task;
}

/** Fine-grained, bounded store for pull request mutation confirmations and retries. */
export const usePullRequestMutationStore = create<PullRequestMutationStoreState>(
  (set, get) => ({
    lanes: {},
    commentDrafts: {},
    commentFiles: {},
    commentFocusRequest: 0,

    addCommentFiles: (identity, files) => {
      const identityKey = getPullRequestMutationIdentityKey(identity);
      const state = get();
      if (!(identityKey in state.commentFiles) && Object.keys(state.commentFiles).length >= MAX_COMMENT_DRAFTS) {
        return "Too many pull requests have files waiting. Send or remove some first.";
      }
      const accepted: PullRequestCommentFile[] = [];
      let firstRefusal: string | null = null;
      for (const file of files) {
        const refusal = checkPullRequestCommentFile(
          file,
          (state.commentFiles[identityKey]?.length ?? 0) + accepted.length,
        );
        if (refusal) firstRefusal ??= refusal;
        else accepted.push({ key: crypto.randomUUID(), file, stagedId: null });
      }
      if (accepted.length > 0) patchCommentFiles(identityKey, (current) => [...current, ...accepted]);
      return firstRefusal;
    },

    removeCommentFile: (identity, key) =>
      patchCommentFiles(getPullRequestMutationIdentityKey(identity), (files) =>
        files.filter((file) => file.key !== key),
      ),

    requestCommentFocus: () => set((state) => ({ commentFocusRequest: state.commentFocusRequest + 1 })),

    sendComment: (request, dependencies) => sendCommentWithFiles(request, dependencies),

    setCommentDraft: (identity, body) => {
      if (textEncoder.encode(body).byteLength > PULL_REQUEST_MUTATION_BODY_MAX_BYTES) {
        return false;
      }
      const identityKey = getPullRequestMutationIdentityKey(identity);
      const state = get();
      const commentDrafts = { ...state.commentDrafts };
      if (!(identityKey in commentDrafts) && Object.keys(commentDrafts).length >= MAX_COMMENT_DRAFTS) {
        const emptyKey = Object.keys(commentDrafts).find(
          (key) => commentDrafts[key]?.trim().length === 0,
        );
        if (!emptyKey) return false;
        delete commentDrafts[emptyKey];
      }
      commentDrafts[identityKey] = body;
      set({ commentDrafts });
      return true;
    },

    postComment: (request, dependencies) =>
      dispatchMutation(
        request.identity,
        "comment",
        { ...request, idempotencyKey: crypto.randomUUID() },
        null,
        dependencies,
      ) as Promise<PullRequestPostCommentResult>,

    submitReview: (request, draftSnapshotKey, dependencies) =>
      dispatchMutation(
        request.identity,
        "review",
        { ...request, idempotencyKey: crypto.randomUUID() },
        draftSnapshotKey,
        dependencies,
      ) as Promise<PullRequestSubmitReviewResult>,

    setReadiness: (request, dependencies) =>
      dispatchMutation(
        request.identity,
        "readiness",
        { ...request, idempotencyKey: crypto.randomUUID() },
        null,
        dependencies,
      ) as Promise<PullRequestSetReadinessResult>,

    close: (request, dependencies) =>
      dispatchMutation(
        request.identity,
        "close",
        { ...request, idempotencyKey: crypto.randomUUID() },
        null,
        dependencies,
      ) as Promise<PullRequestCloseResult>,

    reopen: (request, dependencies) =>
      dispatchMutation(
        request.identity,
        "reopen",
        { ...request, idempotencyKey: crypto.randomUUID() },
        null,
        dependencies,
      ) as Promise<PullRequestReopenResult>,

    setThreadResolved: (request, dependencies) =>
      dispatchMutation(
        request.identity,
        "threadResolution",
        { ...request, idempotencyKey: crypto.randomUUID() },
        null,
        dependencies,
      ) as Promise<PullRequestSetThreadResolvedResult>,

    replyToThread: (request, dependencies) =>
      dispatchMutation(
        request.identity,
        "threadReply",
        { ...request, idempotencyKey: crypto.randomUUID() },
        null,
        dependencies,
      ) as Promise<PullRequestReplyToThreadResult>,

    merge: (request, dependencies) =>
      dispatchMutation(
        request.identity,
        "merge",
        { ...request, idempotencyKey: crypto.randomUUID() },
        null,
        dependencies,
      ) as Promise<PullRequestMergeResult>,

    mergeStack: (request, dependencies, shownOn) =>
      dispatchMutation(
        shownOn ?? request.identity,
        "mergeStack",
        { ...request, idempotencyKey: crypto.randomUUID() },
        null,
        dependencies,
      ) as Promise<PullRequestMergeStackResult>,

    enableAutoMerge: (request, dependencies) =>
      dispatchMutation(
        request.identity,
        "enableAutoMerge",
        { ...request, idempotencyKey: crypto.randomUUID() },
        null,
        dependencies,
      ) as Promise<PullRequestEnableAutoMergeResult>,

    disableAutoMerge: (request, dependencies) =>
      dispatchMutation(
        request.identity,
        "disableAutoMerge",
        { ...request, idempotencyKey: crypto.randomUUID() },
        null,
        dependencies,
      ) as Promise<PullRequestDisableAutoMergeResult>,

    requestReview: (request, dependencies) =>
      dispatchMutation(
        request.identity,
        "requestReview",
        { ...request, idempotencyKey: crypto.randomUUID() },
        null,
        dependencies,
      ) as Promise<PullRequestRequestReviewResult>,

    removeReviewRequest: (request, dependencies) =>
      dispatchMutation(
        request.identity,
        "removeReviewRequest",
        { ...request, idempotencyKey: crypto.randomUUID() },
        null,
        dependencies,
      ) as Promise<PullRequestRemoveReviewRequestResult>,

    addLabel: (request, dependencies) =>
      dispatchMutation(
        request.identity,
        "addLabel",
        { ...request, idempotencyKey: crypto.randomUUID() },
        null,
        dependencies,
      ) as Promise<PullRequestAddLabelResult>,

    removeLabel: (request, dependencies) =>
      dispatchMutation(
        request.identity,
        "removeLabel",
        { ...request, idempotencyKey: crypto.randomUUID() },
        null,
        dependencies,
      ) as Promise<PullRequestRemoveLabelResult>,

    retry: (identity, effect, dependencies, scope) => {
      const lane = get().lanes[getPullRequestMutationLaneKey(identity, effect, scope)];
      if (!lane?.request || lane.status === "submitting") return Promise.resolve(null);
      return dispatchMutation(
        identity,
        effect,
        lane.request,
        lane.draftSnapshotKey,
        dependencies,
      );
    },

    acknowledgeOutcomeUnknownAfterRefresh: async (identity, refresh) => {
      const identityPrefix = `${getPullRequestMutationIdentityKey(identity)}:`;
      const receipts = new Map(
        Object.entries(get().lanes)
          .filter(
            ([key, lane]) =>
              key.startsWith(identityPrefix) &&
              lane.status === "error" &&
              lane.error?.conflictReason === "outcome_unknown",
          )
          .map(([key, lane]) => [
            key,
            { idempotencyKey: lane.idempotencyKey, updatedAt: lane.updatedAt },
          ]),
      );
      let refreshed: boolean;
      try {
        refreshed = await refresh();
      } catch {
        return false;
      }
      if (!refreshed) return false;
      set((state) => ({
        lanes: Object.fromEntries(
          Object.entries(state.lanes).filter(
            ([key, lane]) => {
              const receipt = receipts.get(key);
              return !(
                receipt &&
                lane.status === "error" &&
                lane.error?.conflictReason === "outcome_unknown" &&
                lane.idempotencyKey === receipt.idempotencyKey &&
                lane.updatedAt === receipt.updatedAt
              );
            },
          ),
        ),
      }));
      return true;
    },

    clearLane: (identity, effect, scope) =>
      set((state) => {
        const laneKey = getPullRequestMutationLaneKey(identity, effect, scope);
        if (!state.lanes[laneKey] || laneMustBeRetained(state.lanes[laneKey]!)) {
          return state;
        }
        const lanes = { ...state.lanes };
        delete lanes[laneKey];
        return { lanes };
      }),

    reset: () => {
      set((state) => ({
        lanes: Object.fromEntries(
          Object.entries(state.lanes).filter(([, lane]) => laneMustBeRetained(lane)),
        ),
        commentDrafts: {},
        commentFiles: {},
      }));
    },
  }),
);
