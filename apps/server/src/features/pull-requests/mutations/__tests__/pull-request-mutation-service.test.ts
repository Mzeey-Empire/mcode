import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PullRequestPostCommentRequest, PullRequestSubmitReviewRequest } from "@mcode/contracts/pull-requests";
import {
  GithubPullRequestMutationClientError,
} from "../../github/github-pull-request-client.js";
import type {
  PullRequestRemoteClient,
  PullRequestRemoteMutationClient,
  PullRequestRemoteMutationPreflight,
  PullRequestViewerContext,
} from "../../github/pull-request-remote.js";
import { PullRequestAttachmentStaging } from "../pull-request-attachment-staging.js";
import { PullRequestMutationService } from "../pull-request-mutation-service.js";
import type { PullRequestService } from "../../queries/pull-request-service.js";

const identity = {
  provider: "github" as const,
  repositoryNodeId: "R_repo",
  owner: "Mzeey-Empire",
  repository: "mcode",
  number: 42,
};
const expected = {
  providerNodeId: "PR_node",
  state: "open" as const,
  readiness: "ready" as const,
  baseOid: "b".repeat(40),
  headOid: "a".repeat(40),
};
const viewer: PullRequestViewerContext = {
  actor: {
    providerNodeId: "U_viewer",
    login: "viewer",
    avatarUrl: null,
    profileUrl: "https://github.com/viewer",
  },
  scopes: ["repo"],
  fetchedAt: new Date("2026-07-12T12:00:00.000Z"),
};

function preflight(
  overrides: Partial<PullRequestRemoteMutationPreflight> = {},
): PullRequestRemoteMutationPreflight {
  return {
    viewerNodeId: "U_viewer",
    snapshot: expected,
    locked: false,
    viewerPermission: "write",
    allowedMergeMethods: ["merge", "squash"],
    viewerCanUpdate: true,
    viewerCanClose: true,
    viewerCanReopen: true,
    viewerCanMergeAsAdmin: false,
    viewerCanEnableAutoMerge: true,
    viewerCanDisableAutoMerge: true,
    autoMergeAllowed: true,
    mergeQueueRequired: false,
    viewerDidAuthor: false,
    mergeability: "mergeable",
    mergeStateStatus: "clean",
    replyThreads: [],
    ...overrides,
  };
}

function replyThread(
  overrides: Partial<PullRequestRemoteMutationPreflight["replyThreads"][number]> = {},
): PullRequestRemoteMutationPreflight["replyThreads"][number] {
  return {
    providerNodeId: "PRRT_thread",
    pullRequestProviderNodeId: "PR_node",
    isOutdated: false,
    isResolved: false,
    viewerCanReply: true,
    viewerCanResolve: true,
    viewerCanUnresolve: true,
    ...overrides,
  };
}

function commentRequest(
  overrides: Partial<PullRequestPostCommentRequest> = {},
): PullRequestPostCommentRequest {
  return {
    identity,
    idempotencyKey: "11111111-1111-4111-8111-111111111111",
    expected,
    body: "Review this boundary.",
    ...overrides,
  };
}

function reviewRequest(
  overrides: Partial<PullRequestSubmitReviewRequest> = {},
): PullRequestSubmitReviewRequest {
  return {
    identity,
    idempotencyKey: "22222222-2222-4222-8222-222222222222",
    expected,
    event: "comment",
    body: "Review summary.",
    drafts: [],
    ...overrides,
  };
}

function fakeService(options: {
  preflight?: PullRequestRemoteMutationPreflight;
  now?: () => number;
  maxEntries?: number;
  ttlMs?: number;
  viewer?: PullRequestViewerContext;
  attachments?: PullRequestAttachmentStaging;
} = {}) {
  const getViewer = vi.fn(async () => options.viewer ?? viewer);
  const preflightMutation = vi.fn(async () => options.preflight ?? preflight());
  const postComment = vi.fn(async () => ({
    providerNodeId: "IC_comment",
    url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-1",
    createdAt: "2026-07-12T12:00:00.000Z",
  }));
  const beginReview = vi.fn(async () => "PRR_pending");
  const addReviewDrafts = vi.fn(async () => undefined);
  const submitReview = vi.fn(async () => ({
    providerNodeId: "PRR_review",
    url: "https://github.com/Mzeey-Empire/mcode/pull/42#pullrequestreview-1",
    state: "commented" as const,
    submittedAt: "2026-07-12T12:00:00.000Z",
  }));
  const deletePendingReview = vi.fn(async () => undefined);
  const setReadiness = vi.fn(async (input: { readiness: "draft" | "ready" }) => input.readiness);
  const close = vi.fn(async () => "closed" as const);
  const reopen = vi.fn(async () => "open" as const);
  const setThreadResolved = vi.fn(async (input: { threadProviderNodeId: string; resolved: boolean }) => ({
    providerNodeId: input.threadProviderNodeId,
    isResolved: input.resolved,
    resolvedBy: input.resolved ? viewer.actor : null,
  }));
  const setFileViewed = vi.fn(async (_input: { path: string; viewed: boolean }) => undefined);
  const replyToThread = vi.fn(async () => ({
    providerNodeId: "PRRC_reply",
    url: "https://github.com/Mzeey-Empire/mcode/pull/42#discussion_r1",
    createdAt: "2026-07-12T12:00:00.000Z",
  }));
  const enableAutoMerge = vi.fn(async (input: { method: "merge" | "squash" | "rebase" }) => input.method);
  const disableAutoMerge = vi.fn(async () => undefined);
  const merge = vi.fn(async () => ({
    oid: "c".repeat(40),
    url: "https://github.com/Mzeey-Empire/mcode/commit/cccc",
  }));
  const requestReview = vi.fn(async () => undefined);
  const removeReviewRequest = vi.fn(async () => undefined);
  const addLabel = vi.fn(async () => undefined);
  const removeLabel = vi.fn(async () => undefined);
  const client = {
    getViewer,
    preflightMutation,
    postComment,
    beginReview,
    addReviewDrafts,
    submitReview,
    deletePendingReview,
    setReadiness,
    close,
    reopen,
    setThreadResolved,
    setFileViewed,
    replyToThread,
    enableAutoMerge,
    disableAutoMerge,
    merge,
    requestReview,
    removeReviewRequest,
    addLabel,
    removeLabel,
  } as unknown as PullRequestRemoteClient & PullRequestRemoteMutationClient;
  const invalidateAfterMutation = vi.fn();
  const readService = { invalidateAfterMutation } as unknown as PullRequestService;
  const service = new PullRequestMutationService(client, readService, {
    ...(options.now ? { now: options.now } : {}),
    ...(options.maxEntries ? { idempotencyMaxEntries: options.maxEntries } : {}),
    ...(options.ttlMs ? { idempotencyTtlMs: options.ttlMs } : {}),
    ...(options.attachments ? { attachments: options.attachments } : {}),
  });
  return {
    service,
    getViewer,
    preflightMutation,
    postComment,
    beginReview,
    addReviewDrafts,
    submitReview,
    deletePendingReview,
    setReadiness,
    close,
    reopen,
    setThreadResolved,
    setFileViewed,
    replyToThread,
    enableAutoMerge,
    disableAutoMerge,
    merge,
    requestReview,
    removeReviewRequest,
    addLabel,
    removeLabel,
    invalidateAfterMutation,
  };
}

describe("PullRequestMutationService", () => {
  it("preflights, posts once, and invalidates every read lane after success", async () => {
    const fake = fakeService();

    const result = await fake.service.postComment(commentRequest());

    expect(result).toMatchObject({ ok: true, effect: "comment" });
    expect(fake.getViewer).toHaveBeenCalledTimes(1);
    expect(fake.preflightMutation).toHaveBeenCalledWith(expect.objectContaining({
      viewer,
      identity,
      replyThreadIds: [],
    }));
    expect(fake.postComment).toHaveBeenCalledTimes(1);
    expect(fake.invalidateAfterMutation).toHaveBeenCalledWith("U_viewer", identity);
  });

  it("blocks stale snapshots before dispatch", async () => {
    const fake = fakeService({
      preflight: preflight({ snapshot: { ...expected, headOid: "d".repeat(40) } }),
    });

    const result = await fake.service.postComment(commentRequest());

    expect(result).toMatchObject({
      ok: false,
      error: { code: "conflict", conflictReason: "head_changed" },
    });
    expect(fake.postComment).not.toHaveBeenCalled();
    expect(fake.invalidateAfterMutation).not.toHaveBeenCalled();
  });

  it("shares an in-flight request and replays its success", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = fakeService();
    fake.postComment.mockImplementation(async () => {
      await gate;
      return {
        providerNodeId: "IC_comment",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-1",
        createdAt: "2026-07-12T12:00:00.000Z",
      };
    });
    const request = commentRequest();

    const first = fake.service.postComment(request);
    const second = fake.service.postComment(request);
    await vi.waitFor(() => expect(fake.postComment).toHaveBeenCalledTimes(1));
    release();

    expect(await first).toEqual(await second);
    expect(await fake.service.postComment(request)).toEqual(await first);
    expect(fake.postComment).toHaveBeenCalledTimes(1);
  });

  it("rejects a retained idempotency key with another payload", async () => {
    const fake = fakeService();
    await fake.service.postComment(commentRequest());

    const result = await fake.service.postComment(commentRequest({ body: "Different body." }));

    expect(result).toMatchObject({
      ok: false,
      error: { conflictReason: "idempotency_key_reused" },
    });
    expect(fake.postComment).toHaveBeenCalledTimes(1);
  });

  it("retains unknown outcomes but removes definite no-effect failures", async () => {
    const unknown = fakeService();
    unknown.postComment.mockRejectedValue(new GithubPullRequestMutationClientError(
      "remote_unavailable",
      "Unknown",
      "unknown",
      "other",
    ));
    const firstUnknown = await unknown.service.postComment(commentRequest());
    const secondUnknown = await unknown.service.postComment(commentRequest());
    expect(firstUnknown).toMatchObject({ error: { conflictReason: "outcome_unknown" } });
    expect(secondUnknown).toEqual(firstUnknown);
    expect(unknown.postComment).toHaveBeenCalledTimes(1);

    const definite = fakeService();
    definite.postComment
      .mockRejectedValueOnce(new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "Rejected",
        "definite",
        "other",
      ))
      .mockResolvedValueOnce({
        providerNodeId: "IC_comment",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-1",
        createdAt: "2026-07-12T12:00:00.000Z",
      });
    expect((await definite.service.postComment(commentRequest())).ok).toBe(false);
    expect((await definite.service.postComment(commentRequest())).ok).toBe(true);
    expect(definite.postComment).toHaveBeenCalledTimes(2);
  });

  it("bounds the registry when every retained slot is still running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = fakeService({ maxEntries: 1 });
    fake.postComment.mockImplementation(async () => {
      await gate;
      return {
        providerNodeId: "IC_comment",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-1",
        createdAt: "2026-07-12T12:00:00.000Z",
      };
    });
    const first = fake.service.postComment(commentRequest());
    await vi.waitFor(() => expect(fake.postComment).toHaveBeenCalledTimes(1));

    const result = await fake.service.postComment(commentRequest({
      idempotencyKey: "99999999-9999-4999-8999-999999999999",
    }));

    expect(result).toMatchObject({ ok: false, error: { code: "rate_limited" } });
    release();
    await first;
  });

  it("expires retained results and evicts the oldest settled entry first", async () => {
    let now = 0;
    const expiring = fakeService({ now: () => now, ttlMs: 10 });
    await expiring.service.postComment(commentRequest());
    now = 11;
    await expiring.service.postComment(commentRequest());
    expect(expiring.postComment).toHaveBeenCalledTimes(2);

    now = 0;
    const bounded = fakeService({ now: () => now, maxEntries: 2 });
    const first = commentRequest({
      idempotencyKey: "10000000-0000-4000-8000-000000000001",
    });
    const second = commentRequest({
      idempotencyKey: "20000000-0000-4000-8000-000000000002",
    });
    const third = commentRequest({
      idempotencyKey: "30000000-0000-4000-8000-000000000003",
    });
    await bounded.service.postComment(first);
    now = 1;
    await bounded.service.postComment(second);
    now = 2;
    await bounded.service.postComment(third);
    await bounded.service.postComment(second);
    expect(bounded.postComment).toHaveBeenCalledTimes(3);
    await bounded.service.postComment(first);
    expect(bounded.postComment).toHaveBeenCalledTimes(4);
  });

  it("submits a pending review and returns only accepted local draft IDs", async () => {
    const draft = {
      kind: "reply" as const,
      localId: "33333333-3333-4333-8333-333333333333",
      body: "Confirmed.",
      threadProviderNodeId: "PRRT_thread",
    };
    const fake = fakeService({
      preflight: preflight({
        replyThreads: [replyThread()],
      }),
    });

    const result = await fake.service.submitReview(reviewRequest({ drafts: [draft] }));

    expect(result).toMatchObject({
      ok: true,
      effect: "review",
      acceptedDraftIds: [draft.localId],
    });
    expect(fake.beginReview).toHaveBeenCalledBefore(fake.addReviewDrafts);
    expect(fake.addReviewDrafts).toHaveBeenCalledBefore(fake.submitReview);
    expect(fake.deletePendingReview).not.toHaveBeenCalled();
    expect(fake.invalidateAfterMutation).toHaveBeenCalledTimes(1);
  });

  it("deletes a pending review after definite draft failure", async () => {
    const fake = fakeService();
    fake.addReviewDrafts.mockRejectedValue(new GithubPullRequestMutationClientError(
      "invalid_input",
      "Invalid coordinate",
      "definite",
      "other",
    ));

    const result = await fake.service.submitReview(reviewRequest());

    expect(result).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(fake.deletePendingReview).toHaveBeenCalledWith(expect.objectContaining({
      pullRequestReviewId: "PRR_pending",
    }));
    expect(fake.submitReview).not.toHaveBeenCalled();
  });

  it("does not delete after an ambiguous submit", async () => {
    const fake = fakeService();
    fake.submitReview.mockRejectedValue(new GithubPullRequestMutationClientError(
      "remote_unavailable",
      "Unknown",
      "unknown",
      "other",
    ));

    const result = await fake.service.submitReview(reviewRequest());

    expect(result).toMatchObject({ error: { conflictReason: "outcome_unknown" } });
    expect(fake.deletePendingReview).not.toHaveBeenCalled();
  });

  it("deletes a pending review after a definite submit rejection", async () => {
    const fake = fakeService();
    fake.submitReview.mockRejectedValue(new GithubPullRequestMutationClientError(
      "forbidden",
      "GitHub denied the review.",
      "definite",
      "permission",
    ));

    const result = await fake.service.submitReview(reviewRequest());

    expect(result).toMatchObject({
      ok: false,
      error: { code: "conflict", conflictReason: "permission_changed" },
    });
    expect(fake.deletePendingReview).toHaveBeenCalledWith(expect.objectContaining({
      pullRequestReviewId: "PRR_pending",
    }));
  });

  it("retains an unknown outcome when pending-review cleanup is ambiguous", async () => {
    const fake = fakeService();
    fake.addReviewDrafts.mockRejectedValue(new GithubPullRequestMutationClientError(
      "invalid_input",
      "Invalid coordinate",
      "definite",
      "other",
    ));
    fake.deletePendingReview.mockRejectedValue(new GithubPullRequestMutationClientError(
      "remote_unavailable",
      "Unknown cleanup",
      "unknown",
      "other",
    ));
    const request = reviewRequest();

    const first = await fake.service.submitReview(request);
    const replay = await fake.service.submitReview(request);

    expect(first).toMatchObject({ error: { conflictReason: "outcome_unknown" } });
    expect(replay).toEqual(first);
    expect(fake.beginReview).toHaveBeenCalledTimes(1);
    expect(fake.deletePendingReview).toHaveBeenCalledTimes(1);
  });

  it("rejects outdated or unauthorized reply threads before creating a review", async () => {
    const draft = {
      kind: "reply" as const,
      localId: "33333333-3333-4333-8333-333333333333",
      body: "Confirmed.",
      threadProviderNodeId: "PRRT_thread",
    };
    const fake = fakeService({
      preflight: preflight({
        replyThreads: [replyThread({ isOutdated: true })],
      }),
    });

    const result = await fake.service.submitReview(reviewRequest({ drafts: [draft] }));

    expect(result).toMatchObject({ error: { conflictReason: "draft_outdated" } });
    expect(fake.beginReview).not.toHaveBeenCalled();
  });

  it("blocks author approval and change requests while allowing an author comment review", async () => {
    const approve = fakeService({ preflight: preflight({ viewerDidAuthor: true }) });
    expect(await approve.service.submitReview(reviewRequest({ event: "approve" })))
      .toMatchObject({ error: { conflictReason: "permission_changed" } });
    expect(approve.beginReview).not.toHaveBeenCalled();

    const changes = fakeService({ preflight: preflight({ viewerDidAuthor: true }) });
    expect(await changes.service.submitReview(reviewRequest({ event: "request_changes" })))
      .toMatchObject({ error: { conflictReason: "permission_changed" } });
    expect(changes.beginReview).not.toHaveBeenCalled();

    const comment = fakeService({ preflight: preflight({ viewerDidAuthor: true }) });
    expect(await comment.service.submitReview(reviewRequest({ event: "comment" })))
      .toMatchObject({ ok: true, effect: "review" });
    expect(comment.beginReview).toHaveBeenCalledTimes(1);
  });

  it("reports readiness and close permission changes before dispatch", async () => {
    const readiness = fakeService({ preflight: preflight({ viewerCanUpdate: false }) });
    expect(await readiness.service.setReadiness({
      identity,
      idempotencyKey: "44444444-4444-4444-8444-444444444444",
      expected,
      readiness: "draft",
    })).toMatchObject({ error: { conflictReason: "permission_changed" } });
    expect(readiness.setReadiness).not.toHaveBeenCalled();

    const close = fakeService({ preflight: preflight({ viewerCanClose: false }) });
    expect(await close.service.close({
      identity,
      idempotencyKey: "55555555-5555-4555-8555-555555555555",
      expected,
    })).toMatchObject({ error: { conflictReason: "permission_changed" } });
    expect(close.close).not.toHaveBeenCalled();
  });

  it("revalidates readiness, close, and merge policies before dispatch", async () => {
    const readiness = fakeService();
    expect(await readiness.service.setReadiness({
      identity,
      idempotencyKey: "44444444-4444-4444-8444-444444444444",
      expected,
      readiness: "draft",
    })).toMatchObject({ ok: true, readiness: "draft" });

    const close = fakeService();
    expect(await close.service.close({
      identity,
      idempotencyKey: "55555555-5555-4555-8555-555555555555",
      expected,
    })).toMatchObject({ ok: true, state: "closed" });

    const merge = fakeService();
    expect(await merge.service.merge({
      identity,
      idempotencyKey: "66666666-6666-4666-8666-666666666666",
      expected,
      method: "squash",
    })).toMatchObject({ ok: true, state: "merged" });

    const blocked = fakeService({
      preflight: preflight({ mergeability: "conflicting" }),
    });
    expect(await blocked.service.merge({
      identity,
      idempotencyKey: "77777777-7777-4777-8777-777777777777",
      expected,
      method: "merge",
    })).toMatchObject({ error: { conflictReason: "merge_blocked" } });
    expect(blocked.merge).not.toHaveBeenCalled();

    const disallowed = fakeService({
      preflight: preflight({ allowedMergeMethods: ["squash"] }),
    });
    expect(await disallowed.service.merge({
      identity,
      idempotencyKey: "88888888-8888-4888-8888-888888888888",
      expected,
      method: "rebase",
    })).toMatchObject({ error: { conflictReason: "merge_blocked" } });
    expect(disallowed.merge).not.toHaveBeenCalled();
  });

  it("allows an explicit requirements bypass only for an admin-capable viewer", async () => {
    const admin = fakeService({
      preflight: preflight({
        viewerCanMergeAsAdmin: true,
        mergeStateStatus: "blocked",
      }),
    });
    expect(await admin.service.merge({
      identity,
      idempotencyKey: "99999999-9999-4999-8999-999999999999",
      expected,
      method: "squash",
      bypassRequirements: true,
    })).toMatchObject({ ok: true, state: "merged" });
    expect(admin.merge).toHaveBeenCalledOnce();

    const contributor = fakeService({
      preflight: preflight({ mergeStateStatus: "blocked" }),
    });
    expect(await contributor.service.merge({
      identity,
      idempotencyKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expected,
      method: "squash",
      bypassRequirements: true,
    })).toMatchObject({ error: { conflictReason: "permission_changed" } });
    expect(contributor.merge).not.toHaveBeenCalled();

    const conflicting = fakeService({
      preflight: preflight({
        viewerCanMergeAsAdmin: true,
        mergeability: "conflicting",
      }),
    });
    expect(await conflicting.service.merge({
      identity,
      idempotencyKey: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      expected,
      method: "squash",
      bypassRequirements: true,
    })).toMatchObject({ error: { conflictReason: "merge_blocked" } });
    expect(conflicting.merge).not.toHaveBeenCalled();
  });

  describe("reopen", () => {
    const closed = { ...expected, state: "closed" as const };
    const reopenRequest = {
      identity,
      idempotencyKey: "77777777-7777-4777-8777-777777777777",
      expected: closed,
    };

    it("reopens a closed pull request and drops cached reads", async () => {
      const fake = fakeService({ preflight: preflight({ snapshot: closed }) });

      expect(await fake.service.reopen(reopenRequest)).toMatchObject({ ok: true, effect: "reopen", state: "open" });
      expect(fake.reopen).toHaveBeenCalledWith(expect.objectContaining({ pullRequestProviderNodeId: "PR_node" }));
      expect(fake.invalidateAfterMutation).toHaveBeenCalledWith("U_viewer", identity);
    });

    it("refuses an open or merged pull request without calling GitHub", async () => {
      for (const state of ["open", "merged"] as const) {
        const fake = fakeService({ preflight: preflight({ snapshot: { ...expected, state } }) });
        expect(await fake.service.reopen(reopenRequest)).toMatchObject({
          ok: false, error: { conflictReason: "state_changed" },
        });
        expect(fake.reopen).not.toHaveBeenCalled();
      }
    });

    it("refuses when GitHub no longer lets the viewer reopen", async () => {
      const fake = fakeService({ preflight: preflight({ snapshot: closed, viewerCanReopen: false }) });

      expect(await fake.service.reopen(reopenRequest)).toMatchObject({
        ok: false, error: { conflictReason: "permission_changed" },
      });
      expect(fake.reopen).not.toHaveBeenCalled();
    });

    it("reports a failed write as a failure and leaves the cache alone", async () => {
      const fake = fakeService({ preflight: preflight({ snapshot: closed }) });
      fake.reopen.mockRejectedValueOnce(new GithubPullRequestMutationClientError(
        "forbidden", "Not allowed.", "definite", "permission",
      ));

      expect(await fake.service.reopen(reopenRequest)).toMatchObject({ ok: false });
      expect(fake.invalidateAfterMutation).not.toHaveBeenCalled();
    });
  });

  describe("Viewed files", () => {
    const viewedRequest = (viewed: boolean) => ({
      identity,
      idempotencyKey: "77777777-7777-4777-8777-777777777777",
      expected,
      path: "src/a.ts",
      viewed,
    });

    it("marks the file on the confirmed pull request without touching read caches", async () => {
      const fake = fakeService();

      const result = await fake.service.setFileViewed(viewedRequest(true));

      expect(result).toMatchObject({ ok: true, effect: "fileViewed", path: "src/a.ts", viewed: true });
      expect(fake.setFileViewed).toHaveBeenCalledWith(expect.objectContaining({
        pullRequestProviderNodeId: "PR_node",
        path: "src/a.ts",
        viewed: true,
      }));
      expect(fake.invalidateAfterMutation).not.toHaveBeenCalled();
    });

    it("does not call GitHub when the viewer's pull request snapshot is stale", async () => {
      const fake = fakeService({ preflight: preflight({ snapshot: { ...expected, headOid: "d".repeat(40) } }) });

      expect(await fake.service.setFileViewed(viewedRequest(true))).toMatchObject({
        ok: false, error: { conflictReason: "head_changed" },
      });
      expect(fake.setFileViewed).not.toHaveBeenCalled();
    });

    it("reports a failed write as a failure, never as saved", async () => {
      const fake = fakeService();
      fake.setFileViewed.mockRejectedValueOnce(new GithubPullRequestMutationClientError(
        "forbidden", "Not allowed.", "definite", "permission",
      ));

      expect(await fake.service.setFileViewed(viewedRequest(false))).toMatchObject({ ok: false });
    });
  });

  describe("review thread tools", () => {
    const resolveRequest = (resolved: boolean) => ({
      identity,
      idempotencyKey: "88888888-8888-4888-8888-888888888888",
      expected,
      threadProviderNodeId: "PRRT_thread",
      resolved,
    });
    const replyRequest = {
      identity,
      idempotencyKey: "99999999-9999-4999-8999-999999999999",
      expected,
      threadProviderNodeId: "PRRT_thread",
      body: "Fixed in the next commit.",
    };

    it("resolves a thread, preflights it by id, and drops cached reads", async () => {
      const fake = fakeService({ preflight: preflight({ replyThreads: [replyThread()] }) });

      const result = await fake.service.setThreadResolved(resolveRequest(true));

      expect(result).toMatchObject({
        ok: true,
        effect: "threadResolution",
        thread: { providerNodeId: "PRRT_thread", isResolved: true, resolvedBy: { login: "viewer" } },
      });
      expect(fake.preflightMutation).toHaveBeenCalledWith(expect.objectContaining({
        replyThreadIds: ["PRRT_thread"],
      }));
      expect(fake.setThreadResolved).toHaveBeenCalledWith(expect.objectContaining({
        threadProviderNodeId: "PRRT_thread",
        resolved: true,
      }));
      expect(fake.invalidateAfterMutation).toHaveBeenCalledWith("U_viewer", identity);
    });

    it("unresolves a resolved thread", async () => {
      const fake = fakeService({ preflight: preflight({ replyThreads: [replyThread({ isResolved: true })] }) });

      const result = await fake.service.setThreadResolved(resolveRequest(false));

      expect(result).toMatchObject({ ok: true, thread: { isResolved: false, resolvedBy: null } });
      expect(fake.setThreadResolved).toHaveBeenCalledWith(expect.objectContaining({ resolved: false }));
    });

    it.each([
      ["resolving a resolved thread", true, replyThread({ isResolved: true }), "state_changed"],
      ["unresolving an open thread", false, replyThread({ isResolved: false }), "state_changed"],
      ["resolving without GitHub permission", true, replyThread({ viewerCanResolve: false }), "permission_changed"],
      [
        "unresolving without GitHub permission",
        false,
        replyThread({ isResolved: true, viewerCanUnresolve: false }),
        "permission_changed",
      ],
    ] as const)("refuses %s without calling GitHub", async (_name, resolved, thread, conflictReason) => {
      const fake = fakeService({ preflight: preflight({ replyThreads: [thread] }) });

      expect(await fake.service.setThreadResolved(resolveRequest(resolved))).toMatchObject({
        ok: false, error: { conflictReason },
      });
      expect(fake.setThreadResolved).not.toHaveBeenCalled();
      expect(fake.invalidateAfterMutation).not.toHaveBeenCalled();
    });

    it("refuses a thread that belongs to another pull request or is unknown", async () => {
      for (const replyThreads of [
        [replyThread({ pullRequestProviderNodeId: "PR_other" })],
        [],
      ]) {
        const fake = fakeService({ preflight: preflight({ replyThreads }) });
        expect(await fake.service.setThreadResolved(resolveRequest(true))).toMatchObject({
          ok: false, error: { conflictReason: "state_changed" },
        });
        expect(fake.setThreadResolved).not.toHaveBeenCalled();
      }
    });

    it("posts a reply to a thread at once", async () => {
      const fake = fakeService({ preflight: preflight({ replyThreads: [replyThread()] }) });

      const result = await fake.service.replyToThread(replyRequest);

      expect(result).toMatchObject({ ok: true, effect: "threadReply", comment: { providerNodeId: "PRRC_reply" } });
      expect(fake.replyToThread).toHaveBeenCalledWith(expect.objectContaining({
        threadProviderNodeId: "PRRT_thread",
        body: "Fixed in the next commit.",
      }));
      expect(fake.invalidateAfterMutation).toHaveBeenCalledTimes(1);
    });

    it("refuses a reply GitHub no longer allows, on a locked pull request, or on a foreign thread", async () => {
      const cases = [
        { replyThreads: [replyThread({ viewerCanReply: false })] },
        { replyThreads: [replyThread()], locked: true, viewerPermission: "read" as const },
        { replyThreads: [replyThread({ pullRequestProviderNodeId: "PR_other" })] },
      ];
      for (const overrides of cases) {
        const fake = fakeService({ preflight: preflight(overrides) });
        expect(await fake.service.replyToThread(replyRequest)).toMatchObject({ ok: false });
        expect(fake.replyToThread).not.toHaveBeenCalled();
      }
    });
  });

  describe("auto-merge", () => {
    const enableRequest = {
      identity,
      idempotencyKey: "88888888-8888-4888-8888-888888888888",
      expected,
      method: "squash" as const,
    };
    const disableRequest = {
      identity,
      idempotencyKey: "99999999-9999-4999-8999-999999999999",
      expected,
    };

    it("schedules at the confirmed head with the chosen method and drops cached reads", async () => {
      const fake = fakeService();

      expect(await fake.service.enableAutoMerge(enableRequest)).toMatchObject({
        ok: true, effect: "enableAutoMerge", method: "squash",
      });
      expect(fake.enableAutoMerge).toHaveBeenCalledWith(expect.objectContaining({
        pullRequestProviderNodeId: "PR_node",
        expectedHeadOid: expected.headOid,
        method: "squash",
      }));
      expect(fake.invalidateAfterMutation).toHaveBeenCalledWith("U_viewer", identity);
    });

    it("refuses a stale head, a draft, and a closed pull request without calling GitHub", async () => {
      const stale = fakeService({ preflight: preflight({ snapshot: { ...expected, headOid: "d".repeat(40) } }) });
      expect(await stale.service.enableAutoMerge(enableRequest)).toMatchObject({
        ok: false, error: { conflictReason: "head_changed" },
      });
      const draftSnapshot = { ...expected, readiness: "draft" as const };
      const draft = fakeService({ preflight: preflight({ snapshot: draftSnapshot }) });
      expect(await draft.service.enableAutoMerge({ ...enableRequest, expected: draftSnapshot })).toMatchObject({
        ok: false, error: { conflictReason: "readiness_changed" },
      });
      const closedSnapshot = { ...expected, state: "closed" as const };
      const closed = fakeService({ preflight: preflight({ snapshot: closedSnapshot }) });
      expect(await closed.service.enableAutoMerge({ ...enableRequest, expected: closedSnapshot })).toMatchObject({
        ok: false, error: { conflictReason: "state_changed" },
      });
      for (const fake of [stale, draft, closed]) expect(fake.enableAutoMerge).not.toHaveBeenCalled();
    });

    it("refuses when the viewer lost permission, the repository turned auto-merge off, the base needs a queue, or the method is off", async () => {
      const cases: Array<[Partial<PullRequestRemoteMutationPreflight>, string]> = [
        [{ viewerCanEnableAutoMerge: false }, "permission_changed"],
        [{ autoMergeAllowed: false }, "merge_blocked"],
        [{ mergeQueueRequired: true }, "merge_blocked"],
        [{ allowedMergeMethods: ["merge"] }, "merge_blocked"],
      ];
      for (const [overrides, reason] of cases) {
        const fake = fakeService({ preflight: preflight(overrides) });
        expect(await fake.service.enableAutoMerge(enableRequest)).toMatchObject({
          ok: false, error: { conflictReason: reason },
        });
        expect(fake.enableAutoMerge).not.toHaveBeenCalled();
      }
    });

    it("cancels a scheduled auto-merge only for a viewer GitHub still lets cancel it", async () => {
      const fake = fakeService();
      expect(await fake.service.disableAutoMerge(disableRequest)).toMatchObject({ ok: true, effect: "disableAutoMerge" });
      expect(fake.disableAutoMerge).toHaveBeenCalledOnce();
      expect(fake.invalidateAfterMutation).toHaveBeenCalledWith("U_viewer", identity);

      const denied = fakeService({ preflight: preflight({ viewerCanDisableAutoMerge: false }) });
      expect(await denied.service.disableAutoMerge(disableRequest)).toMatchObject({
        ok: false, error: { conflictReason: "permission_changed" },
      });
      expect(denied.disableAutoMerge).not.toHaveBeenCalled();
    });
  });

  describe("reviewers and labels", () => {
    const reviewer = {
      kind: "user" as const,
      actor: { providerNodeId: "U_ada", login: "ada", avatarUrl: null, profileUrl: null },
    };
    const team = { kind: "team" as const, providerNodeId: "T_core", organization: "acme", slug: "core" };
    const label = { providerNodeId: "LA_ui", name: "ui" };
    const reviewRequest = { identity, idempotencyKey: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", expected, reviewer };
    const addRequest = { identity, idempotencyKey: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", expected, label };
    const removeRequest = { identity, idempotencyKey: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", expected, label };

    it("requests a user or a team on the confirmed pull request and drops cached reads", async () => {
      const fake = fakeService();

      expect(await fake.service.requestReview(reviewRequest)).toMatchObject({ ok: true, effect: "requestReview", reviewer });
      expect(await fake.service.requestReview({
        ...reviewRequest, idempotencyKey: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", reviewer: team,
      })).toMatchObject({ ok: true, reviewer: team });

      expect(fake.requestReview).toHaveBeenNthCalledWith(1, expect.objectContaining({
        pullRequestProviderNodeId: "PR_node", reviewer,
      }));
      expect(fake.requestReview).toHaveBeenNthCalledWith(2, expect.objectContaining({ reviewer: team }));
      expect(fake.invalidateAfterMutation).toHaveBeenCalledTimes(2);
    });

    it("refuses a review request on a closed or merged pull request without calling GitHub", async () => {
      for (const state of ["closed", "merged"] as const) {
        const snapshot = { ...expected, state };
        const fake = fakeService({ preflight: preflight({ snapshot }) });
        expect(await fake.service.requestReview({ ...reviewRequest, expected: snapshot })).toMatchObject({
          ok: false, error: { conflictReason: "state_changed" },
        });
        expect(fake.requestReview).not.toHaveBeenCalled();
      }
    });

    it("withdraws a user or a team by the confirmed pull request's identity and drops cached reads", async () => {
      const fake = fakeService();
      const withdrawal = { ...reviewRequest, idempotencyKey: "ffffffff-ffff-4fff-8fff-ffffffffffff" };

      expect(await fake.service.removeReviewRequest(withdrawal)).toMatchObject({ ok: true, effect: "removeReviewRequest", reviewer });
      expect(await fake.service.removeReviewRequest({
        ...withdrawal, idempotencyKey: "99999999-9999-4999-8999-999999999999", reviewer: team,
      })).toMatchObject({ ok: true, reviewer: team });

      expect(fake.removeReviewRequest).toHaveBeenNthCalledWith(1, expect.objectContaining({
        identity, pullRequestProviderNodeId: "PR_node", reviewer,
      }));
      expect(fake.removeReviewRequest).toHaveBeenNthCalledWith(2, expect.objectContaining({ reviewer: team }));
      expect(fake.invalidateAfterMutation).toHaveBeenCalledTimes(2);
    });

    it("refuses a withdrawal on a closed or merged pull request without calling GitHub", async () => {
      for (const state of ["closed", "merged"] as const) {
        const snapshot = { ...expected, state };
        const fake = fakeService({ preflight: preflight({ snapshot }) });
        expect(await fake.service.removeReviewRequest({ ...reviewRequest, expected: snapshot })).toMatchObject({
          ok: false, error: { conflictReason: "state_changed" },
        });
        expect(fake.removeReviewRequest).not.toHaveBeenCalled();
      }
    });

    it("reports a refused withdrawal as a failure and an unconfirmed one as unknown, replayed without a second write", async () => {
      const fake = fakeService();
      fake.removeReviewRequest.mockRejectedValueOnce(
        new GithubPullRequestMutationClientError("forbidden", "Not allowed.", "definite", "permission"),
      );
      expect(await fake.service.removeReviewRequest(reviewRequest)).toMatchObject({ ok: false, error: { conflictReason: "permission_changed" } });
      expect(fake.invalidateAfterMutation).not.toHaveBeenCalled();

      const unknown = { ...reviewRequest, idempotencyKey: "12121212-1212-4121-8121-121212121212" };
      fake.removeReviewRequest.mockRejectedValue(new GithubPullRequestMutationClientError("remote_unavailable", "Unknown", "unknown", "other"));
      const first = await fake.service.removeReviewRequest(unknown);
      expect(first).toMatchObject({ ok: false, error: { conflictReason: "outcome_unknown" } });
      expect(await fake.service.removeReviewRequest(unknown)).toEqual(first);
      expect(fake.removeReviewRequest).toHaveBeenCalledTimes(2);
    });

    it("adds and removes a label by node id, including on a merged pull request", async () => {
      const merged = { ...expected, state: "merged" as const };
      const fake = fakeService({ preflight: preflight({ snapshot: merged }) });

      expect(await fake.service.addLabel({ ...addRequest, expected: merged })).toMatchObject({ ok: true, effect: "addLabel", label });
      expect(await fake.service.removeLabel({ ...removeRequest, expected: merged })).toMatchObject({ ok: true, effect: "removeLabel", label });

      expect(fake.addLabel).toHaveBeenCalledWith(expect.objectContaining({
        pullRequestProviderNodeId: "PR_node", labelProviderNodeId: "LA_ui",
      }));
      expect(fake.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ labelProviderNodeId: "LA_ui" }));
      expect(fake.invalidateAfterMutation).toHaveBeenCalledTimes(2);
    });

    it("refuses all three writes when the viewer has lost access to the repository", async () => {
      const fake = fakeService({ preflight: preflight({ viewerPermission: null }) });

      for (const result of [
        await fake.service.requestReview(reviewRequest),
        await fake.service.addLabel(addRequest),
        await fake.service.removeLabel(removeRequest),
      ]) {
        expect(result).toMatchObject({ ok: false, error: { conflictReason: "permission_changed" } });
      }
      expect(fake.requestReview).not.toHaveBeenCalled();
      expect(fake.addLabel).not.toHaveBeenCalled();
      expect(fake.removeLabel).not.toHaveBeenCalled();
    });

    it("blocks a write whose snapshot went stale before dispatch", async () => {
      const fake = fakeService({ preflight: preflight({ snapshot: { ...expected, headOid: "d".repeat(40) } }) });

      expect(await fake.service.addLabel(addRequest)).toMatchObject({ ok: false, error: { conflictReason: "head_changed" } });
      expect(fake.addLabel).not.toHaveBeenCalled();
    });

    it("reports a refused write as a failure, never as success, and leaves the cache alone", async () => {
      const fake = fakeService();
      const refusal = () => new GithubPullRequestMutationClientError("forbidden", "Not allowed.", "definite", "permission");
      fake.requestReview.mockRejectedValueOnce(refusal());
      fake.addLabel.mockRejectedValueOnce(refusal());
      fake.removeLabel.mockRejectedValueOnce(refusal());

      expect(await fake.service.requestReview(reviewRequest)).toMatchObject({ ok: false });
      expect(await fake.service.addLabel(addRequest)).toMatchObject({ ok: false });
      expect(await fake.service.removeLabel(removeRequest)).toMatchObject({ ok: false });
      expect(fake.invalidateAfterMutation).not.toHaveBeenCalled();
    });

    it("retains an unconfirmed write as unknown and replays it instead of writing twice", async () => {
      const fake = fakeService();
      fake.addLabel.mockRejectedValue(new GithubPullRequestMutationClientError("remote_unavailable", "Unknown", "unknown", "other"));

      const first = await fake.service.addLabel(addRequest);
      const replay = await fake.service.addLabel(addRequest);

      expect(first).toMatchObject({ ok: false, error: { conflictReason: "outcome_unknown" } });
      expect(replay).toEqual(first);
      expect(fake.addLabel).toHaveBeenCalledTimes(1);
    });
  });

  it("refuses a direct merge on a base that needs a merge queue, even for an administrator", async () => {
    const fake = fakeService({ preflight: preflight({ mergeQueueRequired: true, viewerCanMergeAsAdmin: true }) });

    expect(await fake.service.merge({
      identity,
      idempotencyKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expected,
      method: "squash",
    })).toMatchObject({ ok: false, error: { conflictReason: "merge_blocked" } });
    expect(fake.merge).not.toHaveBeenCalled();
  });

  it("invalidates exactly once for each of the five successful effects", async () => {
    const fake = fakeService();
    await fake.service.postComment(commentRequest());
    await fake.service.submitReview(reviewRequest());
    await fake.service.setReadiness({
      identity,
      idempotencyKey: "44444444-4444-4444-8444-444444444444",
      expected,
      readiness: "draft",
    });
    await fake.service.close({
      identity,
      idempotencyKey: "55555555-5555-4555-8555-555555555555",
      expected,
    });
    await fake.service.merge({
      identity,
      idempotencyKey: "66666666-6666-4666-8666-666666666666",
      expected,
      method: "squash",
    });

    expect(fake.invalidateAfterMutation).toHaveBeenCalledTimes(5);
    expect(fake.invalidateAfterMutation.mock.calls).toEqual(
      Array.from({ length: 5 }, () => ["U_viewer", identity]),
    );
  });
});

describe("PullRequestMutationService comment attachments", () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const STAGED_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const attachingViewer: PullRequestViewerContext = { ...viewer, canAttachFiles: true };
  let root: string;

  beforeEach(async () => {
    root = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mcode-mutation-staging-"));
  });

  afterEach(async () => {
    await NodeFSPromises.rm(root, { recursive: true, force: true });
  });

  async function stagedService(canAttach: boolean) {
    const attachments = new PullRequestAttachmentStaging({ root, planFor: async () => "free" });
    const fake = fakeService({ attachments, viewer: canAttach ? attachingViewer : viewer });
    const staged = await fake.service.stageAttachment(
      { uploadId: STAGED_ID, owner: "Mzeey-Empire", fileName: "before.png", sizeBytes: PNG.byteLength, index: 0, count: 1 },
      PNG,
    );
    expect(staged).toMatchObject({ ok: true, attachment: { name: "before.png" } });
    return fake;
  }

  const withFile = () => commentRequest({ attachments: [{ id: STAGED_ID }] });

  it("posts a staged file with the comment, then deletes it from the server", async () => {
    const fake = await stagedService(true);

    const result = await fake.service.postComment(withFile());

    expect(result).toMatchObject({ ok: true, effect: "comment" });
    expect(fake.postComment).toHaveBeenCalledWith(expect.objectContaining({
      pullRequest: { owner: "Mzeey-Empire", repository: "mcode", number: 42 },
      attachments: [{ path: NodePath.join(root, STAGED_ID, "before.png"), alt: "before.png" }],
    }));
    expect(await NodeFSPromises.readdir(root)).toEqual([]);
  });

  it("keeps the staged file when the post fails so a retry can send it", async () => {
    const fake = await stagedService(true);
    fake.postComment.mockRejectedValueOnce(new GithubPullRequestMutationClientError(
      "remote_unavailable",
      "Rejected",
      "definite",
      "other",
    ));

    expect(await fake.service.postComment(withFile())).toMatchObject({ ok: false });
    expect(await NodeFSPromises.readdir(root)).toEqual([STAGED_ID]);

    expect(await fake.service.postComment(withFile())).toMatchObject({ ok: true });
  });

  it("refuses files when the CLI cannot attach them, without calling GitHub", async () => {
    const fake = await stagedService(false);

    const result = await fake.service.postComment(withFile());

    expect(result).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(fake.postComment).not.toHaveBeenCalled();
  });

  it("refuses a staged id the server does not hold", async () => {
    const fake = await stagedService(true);

    const result = await fake.service.postComment(
      commentRequest({ attachments: [{ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }] }),
    );

    expect(result).toMatchObject({ ok: false, error: { code: "invalid_input", message: expect.stringContaining("no longer available") } });
    expect(fake.postComment).not.toHaveBeenCalled();
  });
});
