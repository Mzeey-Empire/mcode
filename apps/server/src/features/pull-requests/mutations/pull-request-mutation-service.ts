import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { Effect, Exit, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { PullRequestMutationScope, runPullRequestMutation } from "./pull-request-mutation-scope.js";
import { getMcodeDir } from "@mcode/shared";
import type { PullRequestSetFileViewedRequest, PullRequestSetFileViewedResult, PullRequestCloseRequest, PullRequestCloseResult, PullRequestDisableAutoMergeRequest, PullRequestDisableAutoMergeResult, PullRequestEnableAutoMergeRequest, PullRequestEnableAutoMergeResult, PullRequestIdentity, PullRequestMergeRequest, PullRequestMergeResult, PullRequestMutationError, PullRequestMutationExpected, PullRequestPostCommentRequest, PullRequestPostCommentResult, PullRequestReopenRequest, PullRequestReopenResult, PullRequestReplyToThreadRequest, PullRequestReplyToThreadResult, PullRequestSetReadinessRequest, PullRequestSetReadinessResult, PullRequestSetThreadResolvedRequest, PullRequestSetThreadResolvedResult, PullRequestSubmitReviewRequest, PullRequestSubmitReviewResult, PullRequestAddLabelRequest, PullRequestAddLabelResult, PullRequestRemoveLabelRequest, PullRequestRemoveLabelResult, PullRequestRequestReviewRequest, PullRequestRequestReviewResult, PullRequestRemoveReviewRequestRequest, PullRequestRemoveReviewRequestResult, PullRequestMergeStackRequest, PullRequestMergeStackResult } from "@mcode/contracts/pull-requests";
import {
  GithubPullRequestClientError,
  GithubPullRequestMutationClientError,
} from "../github/github-pull-request-client.js";
import type {
  PullRequestRemoteClient,
  PullRequestRemoteMutationClient,
  PullRequestRemoteMutationPreflight,
  PullRequestViewerContext,
} from "../github/pull-request-remote.js";
import type { PullRequestService } from "../queries/pull-request-service.js";
import type { PullRequestStageAttachmentRequest, PullRequestStageAttachmentResult } from "@mcode/contracts/pull-request-attachments";
import { PullRequestAttachmentStaging, type PullRequestStagedFile } from "./pull-request-attachment-staging.js";
import { awaitStackMerge, blockingMember, confirmStack, stackMergeFailure, stackMergeOutcomeUnknown, stackMergePollDelay, type StackMergePolling } from "./pull-request-stack-merge.js";

const DEFAULT_IDEMPOTENCY_TTL_MS = 10 * 60_000;
const DEFAULT_IDEMPOTENCY_MAX_ENTRIES = 512;
const WRITE_PERMISSION_RANK = 3;
const STACK_MERGE_POLL_INTERVAL_MS = 1_500;
const STACK_MERGE_TIMEOUT_MS = 90_000;

type PullRequestMutationRequest =
  | PullRequestPostCommentRequest
  | PullRequestSubmitReviewRequest
  | PullRequestSetReadinessRequest
  | PullRequestCloseRequest
  | PullRequestReopenRequest
  | PullRequestSetThreadResolvedRequest
  | PullRequestSetFileViewedRequest
  | PullRequestReplyToThreadRequest
  | PullRequestMergeRequest
  | PullRequestMergeStackRequest
  | PullRequestEnableAutoMergeRequest
  | PullRequestDisableAutoMergeRequest
  | PullRequestRequestReviewRequest
  | PullRequestRemoveReviewRequestRequest
  | PullRequestAddLabelRequest
  | PullRequestRemoveLabelRequest;
type PullRequestMutationResult =
  | PullRequestPostCommentResult
  | PullRequestSubmitReviewResult
  | PullRequestSetReadinessResult
  | PullRequestCloseResult
  | PullRequestReopenResult
  | PullRequestSetThreadResolvedResult
  | PullRequestSetFileViewedResult
  | PullRequestReplyToThreadResult
  | PullRequestMergeResult
  | PullRequestMergeStackResult
  | PullRequestEnableAutoMergeResult
  | PullRequestDisableAutoMergeResult
  | PullRequestRequestReviewResult
  | PullRequestRemoveReviewRequestResult
  | PullRequestAddLabelResult
  | PullRequestRemoveLabelResult;
type PullRequestMutationEffect =
  | "comment"
  | "review"
  | "readiness"
  | "close"
  | "reopen"
  | "threadResolution"
  | "threadReply"
  | "fileViewed"
  | "merge"
  | "mergeStack"
  | "enableAutoMerge"
  | "disableAutoMerge"
  | "requestReview"
  | "removeReviewRequest"
  | "addLabel"
  | "removeLabel";

interface PullRequestMutationServiceOptions {
  now?: () => number;
  idempotencyTtlMs?: number;
  idempotencyMaxEntries?: number;
  /** Holds files between their upload and the comment that carries them. Tests inject a temp-directory instance. */
  attachments?: PullRequestAttachmentStaging;
  /** How a stack merge is polled; tests inject a fake clock and sleep. */
  stackMergePolling?: Partial<StackMergePolling>;
  runner?: BoundaryRunner<PullRequestMutationScope>;
}

interface IdempotencyEntry {
  fingerprint: string;
  createdAt: number;
  expiresAt: number | null;
  promise: Promise<PullRequestMutationResult>;
}

function requestFingerprint(request: PullRequestMutationRequest): string {
  const { idempotencyKey: _idempotencyKey, ...payload } = request;
  return NodeCrypto.createHash("sha256").update(JSON.stringify(payload)).digest("base64url");
}

function mutationThreadIds(request: PullRequestMutationRequest): string[] {
  if ("drafts" in request) {
    return request.drafts.flatMap((draft) => draft.kind === "reply" ? [draft.threadProviderNodeId] : []);
  }
  return "threadProviderNodeId" in request ? [request.threadProviderNodeId] : [];
}

function identityKey(identity: PullRequestIdentity): string {
  return `${identity.provider}\0${identity.repositoryNodeId}\0${identity.number}`;
}

function conflict(
  conflictReason: PullRequestMutationError["conflictReason"],
  message: string,
  current?: PullRequestMutationExpected,
): Extract<PullRequestMutationResult, { ok: false }> {
  return {
    ok: false,
    error: {
      code: "conflict",
      message,
      conflictReason,
      ...(current ? { current } : {}),
    },
  };
}

function failure(error: PullRequestMutationError): PullRequestMutationResult {
  return { ok: false, error };
}

function permissionRank(permission: PullRequestRemoteMutationPreflight["viewerPermission"]): number {
  switch (permission) {
    case "read":
      return 1;
    case "triage":
      return 2;
    case "write":
      return 3;
    case "maintain":
      return 4;
    case "admin":
      return 5;
    case null:
      return 0;
  }
}

function isOutcomeUnknown(result: PullRequestMutationResult): boolean {
  return !result.ok
    && result.error.code === "conflict"
    && result.error.conflictReason === "outcome_unknown";
}

function safeReadError(error: unknown): PullRequestMutationError {
  if (error instanceof GithubPullRequestClientError) {
    if (error.code === "forbidden" || error.code === "unauthenticated") {
      return {
        code: "conflict",
        message: "GitHub permission changed before the pull request action.",
        conflictReason: "permission_changed",
      };
    }
    if (error.code === "conflict") {
      return {
        code: "conflict",
        message: "The pull request state changed before the action.",
        conflictReason: "state_changed",
      };
    }
    return {
      code: error.code,
      message: error.message.slice(0, 512),
      ...(error.retryAfterSeconds === undefined
        ? {}
        : { retryAfterSeconds: error.retryAfterSeconds }),
      ...(error.resetAt === undefined ? {} : { resetAt: error.resetAt }),
    };
  }
  return {
    code: "remote_unavailable",
    message: "GitHub pull request data is unavailable.",
  };
}

function mutationError(
  error: unknown,
  current?: PullRequestMutationExpected,
): PullRequestMutationError {
  if (error instanceof GithubPullRequestMutationClientError) {
    return mutationClientError(error, current);
  }
  return safeReadError(error);
}

function mutationClientError(
  error: GithubPullRequestMutationClientError,
  current?: PullRequestMutationExpected,
): PullRequestMutationError {
  const conflictDetail = mutationConflictDetail(error);
  if (conflictDetail) return conflict(conflictDetail.reason, conflictDetail.message, current).error;
  return {
    code: error.code,
    message: error.message.slice(0, 512),
    ...(error.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: error.retryAfterSeconds }),
    ...(error.resetAt === undefined ? {} : { resetAt: error.resetAt }),
  };
}

function mutationConflictDetail(
  error: GithubPullRequestMutationClientError,
): { reason: PullRequestMutationError["conflictReason"]; message: string } | null {
  if (error.outcome === "unknown") {
    return { reason: "outcome_unknown", message: "The outcome of the GitHub pull request action is unknown." };
  }
  if (error.failureKind === "permission") {
    return { reason: "permission_changed", message: "GitHub permission changed before the pull request action." };
  }
  if (error.failureKind === "head_changed") {
    return { reason: "head_changed", message: "The pull request head changed before GitHub accepted the action." };
  }
  if (error.failureKind === "merge_blocked") {
    return { reason: "merge_blocked", message: "GitHub blocked the pull request merge." };
  }
  return error.code === "conflict"
    ? { reason: "state_changed", message: "The pull request state changed before the action." }
    : null;
}

function snapshotConflict(
  request: PullRequestMutationRequest,
  current: PullRequestMutationExpected,
): PullRequestMutationResult | null {
  const expected = request.expected;
  if (expected.providerNodeId !== current.providerNodeId || expected.state !== current.state) {
    return conflict(
      "state_changed",
      "The pull request lifecycle state changed before the action.",
      current,
    );
  }
  if (expected.baseOid !== current.baseOid || expected.headOid !== current.headOid) {
    return conflict(
      "drafts" in request && request.drafts.length > 0 ? "draft_outdated" : "head_changed",
      "The pull request comparison changed before the action.",
      current,
    );
  }
  if (expected.readiness !== current.readiness) {
    return conflict(
      "readiness_changed",
      "The pull request readiness changed before the action.",
      current,
    );
  }
  return null;
}

/** Executes explicit pull request writes with fresh preflight and bounded idempotency. */
export class PullRequestMutationService {
  private readonly now: () => number;
  private readonly idempotencyTtlMs: number;
  private readonly idempotencyMaxEntries: number;
  private readonly stackMergePolling: StackMergePolling;
  private readonly registry = new Map<string, IdempotencyEntry>();
  private readonly attachments: PullRequestAttachmentStaging;
  private readonly scope = Scope.makeUnsafe();
  private readonly runner: BoundaryRunner<never>;
  private readonly pollSleep?: (ms: number) => Promise<void>;

  constructor(
    private readonly client: PullRequestRemoteClient & PullRequestRemoteMutationClient,
    private readonly pullRequestService: PullRequestService,
    options: PullRequestMutationServiceOptions = {},
  ) {
    this.runner = options.runner ?? { run: runBoundary, start: startBoundary };
    this.pollSleep = options.stackMergePolling?.sleep;
    this.now = options.now ?? Date.now;
    this.idempotencyTtlMs = Math.max(1, options.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS);
    this.idempotencyMaxEntries = Math.max(
      1,
      options.idempotencyMaxEntries ?? DEFAULT_IDEMPOTENCY_MAX_ENTRIES,
    );
    this.attachments = options.attachments ?? new PullRequestAttachmentStaging({
      root: NodePath.join(getMcodeDir(), "temp", "pull-request-attachments"),
      planFor: (owner, signal) => client.getAccountPlan(owner, signal),
      runner: this.runner,
    });
    this.stackMergePolling = {
      intervalMs: STACK_MERGE_POLL_INTERVAL_MS,
      timeoutMs: STACK_MERGE_TIMEOUT_MS,
      sleep: (ms) => this.runner.run(stackMergePollDelay(ms)),
      now: Date.now,
      ...options.stackMergePolling,
    };
    this.runner.start(Scope.addFinalizer(this.scope, Effect.promise(() => this.attachments.dispose())));
    if (options.runner) {
      const scope = this.scope;
      options.runner.start(Effect.gen(function* () {
        const owner = yield* PullRequestMutationScope;
        yield* Scope.addFinalizer(owner.scope, Scope.close(scope, Exit.void));
      }));
    }
  }

  /** Stop mutation polling and release this process's staged attachments. Accepted writes still settle. */
  dispose(): Promise<void> {
    return this.runner.run(Scope.close(this.scope, Exit.void));
  }

  /** Receive one frame of a file staged for the next comment. */
  stageAttachment(request: PullRequestStageAttachmentRequest, bytes: Buffer): Promise<PullRequestStageAttachmentResult> {
    return this.attachments.accept(request, bytes);
  }

  /** Post one user-confirmed pull request issue comment, uploading any staged files with it. */
  async postComment(request: PullRequestPostCommentRequest): Promise<PullRequestPostCommentResult> {
    return this.runIdempotent("comment", request, async (viewer, preflight, signal) => {
      const policy = this.checkCommentPolicy(preflight);
      if (policy) return policy;
      const files = this.stagedFilesFor(request, viewer);
      if (!Array.isArray(files)) return files;
      try {
        const comment = await this.client.postComment({
          pullRequestProviderNodeId: preflight.snapshot.providerNodeId,
          pullRequest: {
            owner: request.identity.owner,
            repository: request.identity.repository,
            number: request.identity.number,
          },
          body: request.body,
          ...(files.length > 0 ? { attachments: files.map((file) => ({ path: file.path, alt: file.name })) } : {}),
          clientMutationId: `${request.idempotencyKey}:comment`,
          signal,
        });
        this.invalidate(viewer, request.identity);
        await this.attachments.release(files.map((file) => file.id));
        return {
          ok: true,
          effect: "comment",
          idempotencyKey: request.idempotencyKey,
          comment,
        };
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }
    }) as Promise<PullRequestPostCommentResult>;
  }

  /** The staged files a comment carries, or the refusal when the CLI cannot attach or a file is gone. */
  private stagedFilesFor(
    request: PullRequestPostCommentRequest,
    viewer: PullRequestViewerContext,
  ): PullRequestStagedFile[] | PullRequestMutationResult {
    const ids = request.attachments?.map((attachment) => attachment.id) ?? [];
    if (ids.length === 0) return [];
    if (!viewer.canAttachFiles) {
      return failure({
        code: "invalid_input",
        message: "Attaching files needs GitHub CLI 2.99.0 or later and github.com.",
      });
    }
    const files = this.attachments.resolve(ids);
    return files ?? failure({
      code: "invalid_input",
      message: "An attached file is no longer available. Add it again.",
    });
  }

  /** Submit one user-confirmed review with bounded inline and reply drafts. */
  async submitReview(request: PullRequestSubmitReviewRequest): Promise<PullRequestSubmitReviewResult> {
    return this.runIdempotent("review", request, async (viewer, preflight, signal) => {
      const policy = this.checkReviewPolicy(request, preflight);
      if (policy) return policy;
      let pendingReviewId: string;
      try {
        pendingReviewId = await this.client.beginReview({
          pullRequestProviderNodeId: preflight.snapshot.providerNodeId,
          headOid: preflight.snapshot.headOid,
          clientMutationId: `${request.idempotencyKey}:begin`,
          signal,
        });
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }

      try {
        await this.client.addReviewDrafts({
          pullRequestReviewId: pendingReviewId,
          drafts: request.drafts,
          clientMutationId: `${request.idempotencyKey}:drafts`,
          signal,
        });
      } catch (error) {
        if (error instanceof GithubPullRequestMutationClientError && error.outcome === "unknown") {
          return failure(mutationError(error, preflight.snapshot));
        }
        return this.cleanupPendingReview(request, pendingReviewId, error, preflight.snapshot, signal);
      }

      try {
        const review = await this.client.submitReview({
          pullRequestReviewId: pendingReviewId,
          event: request.event,
          ...(request.body === undefined ? {} : { body: request.body }),
          clientMutationId: `${request.idempotencyKey}:submit`,
          signal,
        });
        this.invalidate(viewer, request.identity);
        return {
          ok: true,
          effect: "review",
          idempotencyKey: request.idempotencyKey,
          review,
          acceptedDraftIds: request.drafts.map((draft) => draft.localId),
        };
      } catch (error) {
        if (error instanceof GithubPullRequestMutationClientError && error.outcome === "unknown") {
          return failure(mutationError(error, preflight.snapshot));
        }
        return this.cleanupPendingReview(request, pendingReviewId, error, preflight.snapshot, signal);
      }
    }) as Promise<PullRequestSubmitReviewResult>;
  }

  /** Set one user-confirmed pull request draft or ready state. */
  async setReadiness(
    request: PullRequestSetReadinessRequest,
  ): Promise<PullRequestSetReadinessResult> {
    return this.runIdempotent("readiness", request, async (viewer, preflight, signal) => {
      const policy = this.checkReadinessPolicy(request, preflight);
      if (policy) return policy;
      try {
        const readiness = await this.client.setReadiness({
          pullRequestProviderNodeId: preflight.snapshot.providerNodeId,
          readiness: request.readiness,
          clientMutationId: `${request.idempotencyKey}:readiness`,
          signal,
        });
        this.invalidate(viewer, request.identity);
        return {
          ok: true,
          effect: "readiness",
          idempotencyKey: request.idempotencyKey,
          readiness,
        };
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }
    }) as Promise<PullRequestSetReadinessResult>;
  }

  /** Close one user-confirmed pull request. */
  async close(request: PullRequestCloseRequest): Promise<PullRequestCloseResult> {
    return this.runIdempotent("close", request, async (viewer, preflight, signal) => {
      const policy = this.checkClosePolicy(preflight);
      if (policy) return policy;
      try {
        const state = await this.client.close({
          pullRequestProviderNodeId: preflight.snapshot.providerNodeId,
          clientMutationId: `${request.idempotencyKey}:close`,
          signal,
        });
        this.invalidate(viewer, request.identity);
        return {
          ok: true,
          effect: "close",
          idempotencyKey: request.idempotencyKey,
          state,
        };
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }
    }) as Promise<PullRequestCloseResult>;
  }

  /** Reopen one user-confirmed closed pull request. A merged pull request cannot be reopened. */
  async reopen(request: PullRequestReopenRequest): Promise<PullRequestReopenResult> {
    return this.runIdempotent("reopen", request, async (viewer, preflight, signal) => {
      const policy = this.checkReopenPolicy(preflight);
      if (policy) return policy;
      try {
        const state = await this.client.reopen({
          pullRequestProviderNodeId: preflight.snapshot.providerNodeId,
          clientMutationId: `${request.idempotencyKey}:reopen`,
          signal,
        });
        this.invalidate(viewer, request.identity);
        return {
          ok: true,
          effect: "reopen",
          idempotencyKey: request.idempotencyKey,
          state,
        };
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }
    }) as Promise<PullRequestReopenResult>;
  }

  /** Resolve or unresolve one review thread of a pull request, per the viewer's GitHub permission. */
  async setThreadResolved(
    request: PullRequestSetThreadResolvedRequest,
  ): Promise<PullRequestSetThreadResolvedResult> {
    return this.runIdempotent("threadResolution", request, async (viewer, preflight, signal) => {
      const policy = this.checkThreadResolutionPolicy(request, preflight);
      if (policy) return policy;
      try {
        const thread = await this.client.setThreadResolved({
          threadProviderNodeId: request.threadProviderNodeId,
          resolved: request.resolved,
          clientMutationId: `${request.idempotencyKey}:resolution`,
          signal,
        });
        this.invalidate(viewer, request.identity);
        return {
          ok: true,
          effect: "threadResolution",
          idempotencyKey: request.idempotencyKey,
          thread,
        };
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }
    }) as Promise<PullRequestSetThreadResolvedResult>;
  }

  /**
   * Mark one changed file Viewed or clear its mark. Viewed state is the viewer's own and never changes the
   * pull request, so no read cache is invalidated and no write permission is required.
   */
  async setFileViewed(request: PullRequestSetFileViewedRequest): Promise<PullRequestSetFileViewedResult> {
    return this.runIdempotent("fileViewed", request, async (_viewer, preflight, signal) => {
      try {
        await this.client.setFileViewed({
          pullRequestProviderNodeId: preflight.snapshot.providerNodeId,
          path: request.path,
          viewed: request.viewed,
          clientMutationId: `${request.idempotencyKey}:viewed`,
          signal,
        });
        return {
          ok: true,
          effect: "fileViewed",
          idempotencyKey: request.idempotencyKey,
          path: request.path,
          viewed: request.viewed,
        };
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }
    }) as Promise<PullRequestSetFileViewedResult>;
  }

  /** Post one reply inside a review thread at once, outside any pending review. */
  async replyToThread(request: PullRequestReplyToThreadRequest): Promise<PullRequestReplyToThreadResult> {
    return this.runIdempotent("threadReply", request, async (viewer, preflight, signal) => {
      const policy = this.checkThreadReplyPolicy(request, preflight);
      if (policy) return policy;
      try {
        const comment = await this.client.replyToThread({
          threadProviderNodeId: request.threadProviderNodeId,
          body: request.body,
          clientMutationId: `${request.idempotencyKey}:reply`,
          signal,
        });
        this.invalidate(viewer, request.identity);
        return {
          ok: true,
          effect: "threadReply",
          idempotencyKey: request.idempotencyKey,
          comment,
        };
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }
    }) as Promise<PullRequestReplyToThreadResult>;
  }

  /** Merge one user-confirmed pull request through an atomic expected-head guard. */
  async merge(request: PullRequestMergeRequest): Promise<PullRequestMergeResult> {
    return this.runIdempotent("merge", request, async (viewer, preflight, signal) => {
      const policy = this.checkMergePolicy(request, preflight);
      if (policy) return policy;
      try {
        const mergeCommit = await this.client.merge({
          pullRequestProviderNodeId: preflight.snapshot.providerNodeId,
          expectedHeadOid: preflight.snapshot.headOid,
          method: request.method,
          ...(request.commitHeadline === undefined
            ? {}
            : { commitHeadline: request.commitHeadline }),
          ...(request.commitBody === undefined ? {} : { commitBody: request.commitBody }),
          clientMutationId: `${request.idempotencyKey}:merge`,
          signal,
        });
        this.invalidate(viewer, request.identity);
        return {
          ok: true,
          effect: "merge",
          idempotencyKey: request.idempotencyKey,
          state: "merged",
          mergeCommit,
        };
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }
    }) as Promise<PullRequestMergeResult>;
  }

  /**
   * Merge a stack all or nothing through GitHub's asynchronous stack merge, then follow it to the end. GitHub
   * merges the target and every unmerged pull request below it atomically, or hands the whole group to the base's
   * merge queue; it never merges part. A stack merge never bypasses rules, so no bypass flag is sent.
   */
  async mergeStack(request: PullRequestMergeStackRequest): Promise<PullRequestMergeStackResult> {
    return this.runIdempotent("mergeStack", request, async (viewer, preflight, signal) => {
      const policy = this.checkMergeStackPolicy(request, preflight);
      if (policy) return policy;
      const { owner, repository, number } = request.identity;
      const target = { owner, repository, number };
      try {
        const memberships = (await this.client.readStacks({ pullRequests: [target], signal })).map((entry) => entry.stack);
        const confirmation = confirmStack(request, memberships);
        if (!confirmation.ok) return this.stackNotConfirmed(confirmation, preflight);
        const started = await this.client.startStackMerge({
          target, headOid: preflight.snapshot.headOid, method: request.method, signal,
        });
        const finished = await awaitStackMerge(this.client, started, target, signal, this.stackMergePolling, {
          scope: this.scope, runner: this.runner, sleep: this.pollSleep,
        });
        if (finished === "unknown") return failure(stackMergeOutcomeUnknown());
        if (finished.state === "failed") {
          const blockingNumber = blockingMember(finished.message, confirmation.members);
          return { ...failure(stackMergeFailure(finished)), ...(blockingNumber === undefined ? {} : { blockingNumber }) };
        }
        for (const member of request.members) this.invalidate(viewer, { ...request.identity, number: member });
        return {
          ok: true,
          effect: "mergeStack",
          idempotencyKey: request.idempotencyKey,
          outcome: finished.state,
          members: request.members,
        };
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }
    }) as Promise<PullRequestMergeStackResult>;
  }

  /**
   * Schedule a merge for when GitHub's required checks and reviews pass. It needs the viewer's merge
   * permission and the repository's auto-merge setting, and a merge-queue base takes no schedule.
   */
  async enableAutoMerge(request: PullRequestEnableAutoMergeRequest): Promise<PullRequestEnableAutoMergeResult> {
    return this.runIdempotent("enableAutoMerge", request, async (viewer, preflight, signal) => {
      const policy = this.checkEnableAutoMergePolicy(request, preflight);
      if (policy) return policy;
      try {
        const method = await this.client.enableAutoMerge({
          pullRequestProviderNodeId: preflight.snapshot.providerNodeId,
          expectedHeadOid: preflight.snapshot.headOid,
          method: request.method,
          clientMutationId: `${request.idempotencyKey}:enableAutoMerge`,
          signal,
        });
        this.invalidate(viewer, request.identity);
        return { ok: true, effect: "enableAutoMerge", idempotencyKey: request.idempotencyKey, method };
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }
    }) as Promise<PullRequestEnableAutoMergeResult>;
  }

  /** Cancel a scheduled auto-merge. */
  async disableAutoMerge(request: PullRequestDisableAutoMergeRequest): Promise<PullRequestDisableAutoMergeResult> {
    return this.runIdempotent("disableAutoMerge", request, async (viewer, preflight, signal) => {
      if (preflight.snapshot.state !== "open") {
        return conflict("state_changed", "Only open pull requests have an auto-merge to cancel.", preflight.snapshot);
      }
      if (!preflight.viewerCanDisableAutoMerge) {
        return conflict(
          "permission_changed",
          "GitHub no longer permits this viewer to cancel auto-merge.",
          preflight.snapshot,
        );
      }
      try {
        await this.client.disableAutoMerge({
          pullRequestProviderNodeId: preflight.snapshot.providerNodeId,
          clientMutationId: `${request.idempotencyKey}:disableAutoMerge`,
          signal,
        });
        this.invalidate(viewer, request.identity);
        return { ok: true, effect: "disableAutoMerge", idempotencyKey: request.idempotencyKey };
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }
    }) as Promise<PullRequestDisableAutoMergeResult>;
  }

  /**
   * Ask one user or team to review, keeping the reviewers already requested. Only an open pull request has
   * anyone left to ask; GitHub itself refuses the author and a team without access to the repository.
   */
  async requestReview(request: PullRequestRequestReviewRequest): Promise<PullRequestRequestReviewResult> {
    return this.runIdempotent("requestReview", request, async (viewer, preflight, signal) => {
      if (preflight.snapshot.state !== "open") {
        return conflict("state_changed", "Only open pull requests take review requests.", preflight.snapshot);
      }
      const access = this.checkRepositoryAccess(preflight, "request a review");
      if (access) return access;
      try {
        await this.client.requestReview({
          pullRequestProviderNodeId: preflight.snapshot.providerNodeId,
          reviewer: request.reviewer,
          clientMutationId: `${request.idempotencyKey}:requestReview`,
          signal,
        });
        this.invalidate(viewer, request.identity);
        return { ok: true, effect: "requestReview", idempotencyKey: request.idempotencyKey, reviewer: request.reviewer };
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }
    }) as Promise<PullRequestRequestReviewResult>;
  }

  /**
   * Withdraw one pending review request, keeping the others. Only an open pull request has requests to
   * withdraw. GitHub's REST write names the pull request by owner, repository, and number, so the receipt
   * must carry back the node id the preflight saw or the withdrawal is not reported as made.
   */
  async removeReviewRequest(request: PullRequestRemoveReviewRequestRequest): Promise<PullRequestRemoveReviewRequestResult> {
    return this.runIdempotent("removeReviewRequest", request, async (viewer, preflight, signal) => {
      if (preflight.snapshot.state !== "open") {
        return conflict("state_changed", "Only open pull requests have review requests to withdraw.", preflight.snapshot);
      }
      const access = this.checkRepositoryAccess(preflight, "withdraw a review request");
      if (access) return access;
      try {
        await this.client.removeReviewRequest({
          identity: request.identity,
          pullRequestProviderNodeId: preflight.snapshot.providerNodeId,
          reviewer: request.reviewer,
          signal,
        });
        this.invalidate(viewer, request.identity);
        return { ok: true, effect: "removeReviewRequest", idempotencyKey: request.idempotencyKey, reviewer: request.reviewer };
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }
    }) as Promise<PullRequestRemoveReviewRequestResult>;
  }

  /** Put one repository label on a pull request, whatever its state: GitHub labels merged pull requests too. */
  async addLabel(request: PullRequestAddLabelRequest): Promise<PullRequestAddLabelResult> {
    return this.runIdempotent("addLabel", request, async (viewer, preflight, signal) => {
      const access = this.checkRepositoryAccess(preflight, "change labels");
      if (access) return access;
      try {
        await this.client.addLabel({
          pullRequestProviderNodeId: preflight.snapshot.providerNodeId,
          labelProviderNodeId: request.label.providerNodeId,
          clientMutationId: `${request.idempotencyKey}:addLabel`,
          signal,
        });
        this.invalidate(viewer, request.identity);
        return { ok: true, effect: "addLabel", idempotencyKey: request.idempotencyKey, label: request.label };
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }
    }) as Promise<PullRequestAddLabelResult>;
  }

  /** Take one label off a pull request. */
  async removeLabel(request: PullRequestRemoveLabelRequest): Promise<PullRequestRemoveLabelResult> {
    return this.runIdempotent("removeLabel", request, async (viewer, preflight, signal) => {
      const access = this.checkRepositoryAccess(preflight, "change labels");
      if (access) return access;
      try {
        await this.client.removeLabel({
          pullRequestProviderNodeId: preflight.snapshot.providerNodeId,
          labelProviderNodeId: request.label.providerNodeId,
          clientMutationId: `${request.idempotencyKey}:removeLabel`,
          signal,
        });
        this.invalidate(viewer, request.identity);
        return { ok: true, effect: "removeLabel", idempotencyKey: request.idempotencyKey, label: request.label };
      } catch (error) {
        return failure(mutationError(error, preflight.snapshot));
      }
    }) as Promise<PullRequestRemoveLabelResult>;
  }

  private async runIdempotent(
    effect: PullRequestMutationEffect,
    request: PullRequestMutationRequest,
    execute: (
      viewer: PullRequestViewerContext,
      preflight: PullRequestRemoteMutationPreflight,
      signal: AbortSignal,
    ) => Promise<PullRequestMutationResult>,
  ): Promise<PullRequestMutationResult> {
    return runPullRequestMutation(async (signal) => {
      let viewer: PullRequestViewerContext;
      try {
        viewer = await this.client.getViewer(signal);
      } catch (error) {
        return failure(safeReadError(error));
      }

      const key = `${viewer.actor.providerNodeId}\0${identityKey(request.identity)}\0${effect}\0${request.idempotencyKey}`;
      const fingerprint = requestFingerprint(request);
      this.pruneRegistry();
      const existing = this.registry.get(key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          return conflict(
            "idempotency_key_reused",
            "The idempotency key was already used for another pull request action payload.",
          );
        }
        return existing.promise;
      }
      if (!this.reserveRegistrySlot()) {
        return failure({
          code: "rate_limited",
          message: "Too many pull request actions are still running. Try again shortly.",
          retryAfterSeconds: 1,
        });
      }

      const entry: IdempotencyEntry = {
        fingerprint,
        createdAt: this.now(),
        expiresAt: null,
        promise: Promise.resolve(failure({
          code: "remote_unavailable",
          message: "Pull request action initialization failed.",
        })),
      };
      entry.promise = this.executePreflighted(request, viewer, signal, execute)
        .then((result) => {
          if (result.ok || isOutcomeUnknown(result)) {
            entry.expiresAt = this.now() + this.idempotencyTtlMs;
          } else if (this.registry.get(key) === entry) {
            this.registry.delete(key);
          }
          return result;
        });
      this.registry.set(key, entry);
      return entry.promise;
    }, this.runner);
  }

  private async executePreflighted(
    request: PullRequestMutationRequest,
    viewer: PullRequestViewerContext,
    signal: AbortSignal,
    execute: (
      viewer: PullRequestViewerContext,
      preflight: PullRequestRemoteMutationPreflight,
      signal: AbortSignal,
    ) => Promise<PullRequestMutationResult>,
  ): Promise<PullRequestMutationResult> {
    let preflight: PullRequestRemoteMutationPreflight;
    try {
      preflight = await this.client.preflightMutation({
        viewer,
        identity: request.identity,
        replyThreadIds: mutationThreadIds(request),
        signal,
      });
    } catch (error) {
      return failure(safeReadError(error));
    }
    const stale = snapshotConflict(request, preflight.snapshot);
    return stale ?? execute(viewer, preflight, signal);
  }

  /**
   * The viewer must have some access to the repository. Which permission level reviewing and labelling need is
   * GitHub's rule, not this service's, so a refusal from GitHub reaches the viewer as a permission failure.
   */
  private checkRepositoryAccess(
    preflight: PullRequestRemoteMutationPreflight,
    action: string,
  ): PullRequestMutationResult | null {
    return preflight.viewerPermission === null
      ? conflict("permission_changed", `GitHub no longer permits this viewer to ${action}.`, preflight.snapshot)
      : null;
  }

  private checkCommentPolicy(
    preflight: PullRequestRemoteMutationPreflight,
  ): PullRequestMutationResult | null {
    if (preflight.viewerPermission === null) {
      return conflict(
        "permission_changed",
        "GitHub no longer permits this viewer to comment on the pull request.",
        preflight.snapshot,
      );
    }
    if (preflight.locked && permissionRank(preflight.viewerPermission) < WRITE_PERMISSION_RANK) {
      return conflict(
        "permission_changed",
        "The pull request conversation is locked for this viewer.",
        preflight.snapshot,
      );
    }
    return null;
  }

  private checkReviewPolicy(
    request: PullRequestSubmitReviewRequest,
    preflight: PullRequestRemoteMutationPreflight,
  ): PullRequestMutationResult | null {
    const eligibility = this.checkReviewEligibility(request, preflight);
    if (eligibility) return eligibility;
    return this.checkReplyDraftPolicy(request, preflight);
  }

  private checkReviewEligibility(
    request: PullRequestSubmitReviewRequest,
    preflight: PullRequestRemoteMutationPreflight,
  ): PullRequestMutationResult | null {
    if (preflight.snapshot.state !== "open") {
      return conflict("state_changed", "Only open pull requests can be reviewed.", preflight.snapshot);
    }
    const commentPolicy = this.checkCommentPolicy(preflight);
    if (commentPolicy) return commentPolicy;
    return preflight.viewerDidAuthor && request.event !== "comment"
      ? conflict(
        "permission_changed",
        "Pull request authors cannot approve or request changes on their own pull request.",
        preflight.snapshot,
      )
      : null;
  }

  private checkReplyDraftPolicy(
    request: PullRequestSubmitReviewRequest,
    preflight: PullRequestRemoteMutationPreflight,
  ): PullRequestMutationResult | null {
    const threads = new Map(preflight.replyThreads.map((thread) => [thread.providerNodeId, thread]));
    for (const draft of request.drafts) {
      if (draft.kind !== "reply") continue;
      const thread = threads.get(draft.threadProviderNodeId);
      if (
        !thread
        || thread.pullRequestProviderNodeId !== preflight.snapshot.providerNodeId
        || thread.isOutdated
      ) {
        return conflict(
          "draft_outdated",
          "A review reply no longer belongs to the current change stack.",
          preflight.snapshot,
        );
      }
      if (!thread.viewerCanReply) {
        return conflict(
          "permission_changed",
          "GitHub no longer permits a reply to this review thread.",
          preflight.snapshot,
        );
      }
    }
    return null;
  }

  private checkThreadResolutionPolicy(
    request: PullRequestSetThreadResolvedRequest,
    preflight: PullRequestRemoteMutationPreflight,
  ): PullRequestMutationResult | null {
    const thread = this.findOwnThread(request.threadProviderNodeId, preflight);
    if (!thread) {
      return conflict(
        "state_changed",
        "The review thread no longer belongs to this pull request.",
        preflight.snapshot,
      );
    }
    if (thread.isResolved === request.resolved) {
      return conflict(
        "state_changed",
        request.resolved ? "The review thread is already resolved." : "The review thread is already unresolved.",
        preflight.snapshot,
      );
    }
    const allowed = request.resolved ? thread.viewerCanResolve : thread.viewerCanUnresolve;
    return allowed
      ? null
      : conflict(
        "permission_changed",
        "GitHub no longer permits this viewer to change the review thread.",
        preflight.snapshot,
      );
  }

  private checkThreadReplyPolicy(
    request: PullRequestReplyToThreadRequest,
    preflight: PullRequestRemoteMutationPreflight,
  ): PullRequestMutationResult | null {
    const thread = this.findOwnThread(request.threadProviderNodeId, preflight);
    if (!thread) {
      return conflict(
        "state_changed",
        "The review thread no longer belongs to this pull request.",
        preflight.snapshot,
      );
    }
    if (!thread.viewerCanReply) {
      return conflict(
        "permission_changed",
        "GitHub no longer permits a reply to this review thread.",
        preflight.snapshot,
      );
    }
    return this.checkCommentPolicy(preflight);
  }

  private findOwnThread(
    threadProviderNodeId: string,
    preflight: PullRequestRemoteMutationPreflight,
  ): PullRequestRemoteMutationPreflight["replyThreads"][number] | undefined {
    return preflight.replyThreads.find((thread) =>
      thread.providerNodeId === threadProviderNodeId
      && thread.pullRequestProviderNodeId === preflight.snapshot.providerNodeId);
  }

  private checkReadinessPolicy(
    request: PullRequestSetReadinessRequest,
    preflight: PullRequestRemoteMutationPreflight,
  ): PullRequestMutationResult | null {
    if (preflight.snapshot.state !== "open") {
      return conflict(
        "state_changed",
        "Only open pull requests can change readiness.",
        preflight.snapshot,
      );
    }
    if (!preflight.viewerCanUpdate) {
      return conflict(
        "permission_changed",
        "GitHub no longer permits this viewer to change pull request readiness.",
        preflight.snapshot,
      );
    }
    if (request.readiness === preflight.snapshot.readiness) {
      return conflict(
        "readiness_changed",
        "The pull request already has the selected readiness.",
        preflight.snapshot,
      );
    }
    return null;
  }

  private checkClosePolicy(
    preflight: PullRequestRemoteMutationPreflight,
  ): PullRequestMutationResult | null {
    if (preflight.snapshot.state !== "open") {
      return conflict("state_changed", "Only open pull requests can be closed.", preflight.snapshot);
    }
    if (!preflight.viewerCanClose) {
      return conflict(
        "permission_changed",
        "GitHub no longer permits this viewer to close the pull request.",
        preflight.snapshot,
      );
    }
    return null;
  }

  private checkReopenPolicy(
    preflight: PullRequestRemoteMutationPreflight,
  ): PullRequestMutationResult | null {
    if (preflight.snapshot.state !== "closed") {
      return conflict("state_changed", "Only closed pull requests can be reopened.", preflight.snapshot);
    }
    if (!preflight.viewerCanReopen) {
      return conflict(
        "permission_changed",
        "GitHub no longer permits this viewer to reopen the pull request.",
        preflight.snapshot,
      );
    }
    return null;
  }

  private checkMergePolicy(
    request: PullRequestMergeRequest,
    preflight: PullRequestRemoteMutationPreflight,
  ): PullRequestMutationResult | null {
    if (preflight.snapshot.state !== "open") {
      return conflict("state_changed", "Only open pull requests can be merged.", preflight.snapshot);
    }
    if (preflight.snapshot.readiness !== "ready") {
      return conflict(
        "readiness_changed",
        "Draft pull requests cannot be merged.",
        preflight.snapshot,
      );
    }
    const permission = this.checkMergePermission(request, preflight);
    if (permission) return permission;
    if (this.mergeIsBlocked(request, preflight)) {
      return conflict(
        "merge_blocked",
        "The selected merge is blocked by current repository or pull request state.",
        preflight.snapshot,
      );
    }
    return null;
  }

  private checkMergeStackPolicy(
    request: PullRequestMergeStackRequest,
    preflight: PullRequestRemoteMutationPreflight,
  ): PullRequestMutationResult | null {
    if (preflight.snapshot.state !== "open") {
      return conflict("state_changed", "Only open pull requests can be merged.", preflight.snapshot);
    }
    if (preflight.snapshot.readiness === "draft") {
      return conflict("readiness_changed", "Draft pull requests cannot be merged.", preflight.snapshot);
    }
    if (permissionRank(preflight.viewerPermission) < WRITE_PERMISSION_RANK && !preflight.viewerCanMergeAsAdmin) {
      return conflict("permission_changed", "GitHub no longer permits this viewer to merge the pull request.", preflight.snapshot);
    }
    // A merge-queue base is not a refusal here: GitHub queues the whole group through the same call.
    return preflight.allowedMergeMethods.includes(request.method)
      ? null
      : conflict("merge_blocked", "The selected merge method is not allowed for this repository.", preflight.snapshot);
  }

  private stackNotConfirmed(
    confirmation: Extract<ReturnType<typeof confirmStack>, { ok: false }>,
    preflight: PullRequestRemoteMutationPreflight,
  ): PullRequestMutationResult {
    const reason = confirmation.reason === "member_unmergeable" ? "readiness_changed" : "state_changed";
    const message = {
      stack_gone: "The pull request is no longer in a stack.",
      stack_changed: "The stack changed before the merge.",
      member_unmergeable: "A pull request in the stack is closed or a draft.",
    }[confirmation.reason];
    const result = conflict(reason, message, preflight.snapshot);
    return confirmation.blockingNumber === undefined ? result : { ...result, blockingNumber: confirmation.blockingNumber };
  }

  private checkEnableAutoMergePolicy(
    request: PullRequestEnableAutoMergeRequest,
    preflight: PullRequestRemoteMutationPreflight,
  ): PullRequestMutationResult | null {
    if (preflight.snapshot.state !== "open") {
      return conflict("state_changed", "Only open pull requests can be scheduled to merge.", preflight.snapshot);
    }
    if (preflight.snapshot.readiness !== "ready") {
      return conflict("readiness_changed", "Draft pull requests cannot be scheduled to merge.", preflight.snapshot);
    }
    if (!preflight.viewerCanEnableAutoMerge) {
      return conflict(
        "permission_changed",
        "GitHub no longer permits this viewer to enable auto-merge.",
        preflight.snapshot,
      );
    }
    const unavailable = !preflight.autoMergeAllowed
      || preflight.mergeQueueRequired
      || !preflight.allowedMergeMethods.includes(request.method);
    return unavailable
      ? conflict(
        "merge_blocked",
        "Auto-merge is not available for this repository, branch, or merge method.",
        preflight.snapshot,
      )
      : null;
  }

  private checkMergePermission(
    request: PullRequestMergeRequest,
    preflight: PullRequestRemoteMutationPreflight,
  ): PullRequestMutationResult | null {
    if (permissionRank(preflight.viewerPermission) < WRITE_PERMISSION_RANK && !preflight.viewerCanMergeAsAdmin) {
      return conflict(
        "permission_changed",
        "GitHub no longer permits this viewer to merge the pull request.",
        preflight.snapshot,
      );
    }
    if (request.bypassRequirements && !preflight.viewerCanMergeAsAdmin) {
      return conflict(
        "permission_changed",
        "GitHub no longer permits this viewer to bypass merge requirements.",
        preflight.snapshot,
      );
    }
    return null;
  }

  private mergeIsBlocked(
    request: PullRequestMergeRequest,
    preflight: PullRequestRemoteMutationPreflight,
  ): boolean {
    if (!preflight.allowedMergeMethods.includes(request.method)) return true;
    // A merge-queue base takes merges only through the queue, which a direct merge would bypass.
    if (preflight.mergeQueueRequired) return true;
    if (preflight.mergeability === "conflicting") return true;
    if (["dirty", "draft"].includes(preflight.mergeStateStatus)) return true;
    return preflight.mergeStateStatus === "blocked"
      && !(request.bypassRequirements && preflight.viewerCanMergeAsAdmin);
  }

  private async cleanupPendingReview(
    request: PullRequestSubmitReviewRequest,
    pendingReviewId: string,
    originalError: unknown,
    current: PullRequestMutationExpected,
    signal: AbortSignal,
  ): Promise<PullRequestMutationResult> {
    try {
      await this.client.deletePendingReview({
        pullRequestReviewId: pendingReviewId,
        clientMutationId: `${request.idempotencyKey}:cleanup`,
        signal,
      });
    } catch {
      return conflict(
        "outcome_unknown",
        "GitHub could not confirm cleanup of the pending pull request review.",
        current,
      );
    }
    return failure(mutationError(originalError, current));
  }

  private invalidate(viewer: PullRequestViewerContext, identity: PullRequestIdentity): void {
    this.pullRequestService.invalidateAfterMutation(viewer.actor.providerNodeId, identity);
  }

  private pruneRegistry(): void {
    const now = this.now();
    for (const [key, entry] of this.registry) {
      if (entry.expiresAt !== null && now >= entry.expiresAt) this.registry.delete(key);
    }
  }

  private reserveRegistrySlot(): boolean {
    while (this.registry.size >= this.idempotencyMaxEntries) {
      const settled = [...this.registry.entries()]
        .filter(([, entry]) => entry.expiresAt !== null)
        .sort((left, right) => left[1].createdAt - right[1].createdAt)[0];
      if (!settled) return false;
      this.registry.delete(settled[0]);
    }
    return true;
  }
}
