import type { PullRequestDetail, PullRequestIdentity, PullRequestMutationExpected, PullRequestPostCommentResult, PullRequestSubmitReviewResult } from "@mcode/contracts/pull-requests";
import {
  PULL_REQUEST_ATTACHMENT_ACCEPTED_TYPES_MESSAGE,
  PULL_REQUEST_ATTACHMENT_MAX_FILES,
} from "@mcode/contracts/pull-request-attachments";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDetailGetResult, createPullRequestDetail } from "../../__tests__/fixtures";
import type { PullRequestAttachmentTransport, PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import {
  getPullRequestMutationIdentityKey,
  getPullRequestMutationLaneKey,
  usePullRequestMutationStore,
  type PullRequestMutationLane,
} from "../pullRequestMutationStore";
import {
  getPullRequestReviewDraftSnapshotKey,
  usePullRequestReviewDraftStore,
} from "../pullRequestReviewDraftStore";
import { usePullRequestStore } from "../pullRequestStore";
import { getPullRequestDetailKey, usePullRequestDetailStore } from "../pullRequestDetailStore";
import { usePullRequestCodeStore } from "../pullRequestCodeStore";

const identity: PullRequestIdentity = {
  provider: "github",
  repositoryNodeId: "R_repo",
  owner: "Mzeey-Empire",
  repository: "mcode",
  number: 42,
};
const expected: PullRequestMutationExpected = {
  providerNodeId: "PR_42",
  state: "open",
  readiness: "ready",
  baseOid: "a".repeat(40),
  headOid: "b".repeat(40),
};

function readTransport(): PullRequestTransport {
  return {
    getCapabilities: vi.fn().mockResolvedValue({ ok: false }),
    list: vi.fn().mockResolvedValue({ ok: false, error: { code: "remote_unavailable", message: "offline" } }),
    get: vi.fn().mockResolvedValue({ ok: false }),
    timeline: vi.fn().mockResolvedValue({ ok: false }),
    files: vi.fn().mockResolvedValue({ ok: false }),
    patch: vi.fn().mockResolvedValue({ ok: false }),
    cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: false }),
  };
}

function mutationTransport(
  overrides: Partial<PullRequestMutationTransport> = {},
): PullRequestMutationTransport {
  const unavailable = vi.fn().mockResolvedValue({
    ok: false,
    error: { code: "remote_unavailable", message: "offline" },
  });
  return {
    postComment: unavailable,
    submitReview: unavailable,
    setReadiness: unavailable,
    close: unavailable,
    reopen: unavailable,
    setThreadResolved: unavailable,
    replyToThread: unavailable,
    merge: unavailable,
    enableAutoMerge: unavailable,
    disableAutoMerge: unavailable,
    requestReview: unavailable,
    removeReviewRequest: unavailable,
    addLabel: unavailable,
    removeLabel: unavailable,
    ...overrides,
  };
}

describe("pullRequestMutationStore", () => {
  beforeEach(() => {
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {} });
    usePullRequestReviewDraftStore.getState().reset();
    vi.restoreAllMocks();
  });

  it("retries the exact confirmed comment with the same idempotency key", async () => {
    const requests: Array<{ idempotencyKey: string }> = [];
    const postComment = vi.fn().mockImplementation(async (request) => {
      requests.push(request);
      if (requests.length === 1) {
        return {
          ok: false,
          error: { code: "rate_limited", message: "Slow down", retryAfterSeconds: 1 },
        } satisfies PullRequestPostCommentResult;
      }
      return {
        ok: true,
        effect: "comment",
        idempotencyKey: request.idempotencyKey,
        comment: {
          providerNodeId: "COMMENT_1",
          url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-1",
          createdAt: "2026-07-12T01:00:00.000Z",
        },
      } satisfies PullRequestPostCommentResult;
    });
    const transport = mutationTransport({ postComment });
    usePullRequestMutationStore.getState().setCommentDraft(identity, "Keep this body");

    const first = await usePullRequestMutationStore.getState().postComment(
      { identity, expected, body: "Keep this body" },
      { mutationTransport: transport, readTransport: readTransport() },
    );
    expect(first.ok).toBe(false);
    const retried = await usePullRequestMutationStore.getState().retry(
      identity,
      "comment",
      { mutationTransport: transport, readTransport: readTransport() },
    );

    expect(retried?.ok).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.idempotencyKey).toBe(requests[0]?.idempotencyKey);
    expect(usePullRequestMutationStore.getState().commentDrafts).toEqual({});
  });

  it("shares one in-flight write and cannot clear its submitting lane", async () => {
    let resolve!: (result: PullRequestPostCommentResult) => void;
    const pending = new Promise<PullRequestPostCommentResult>((done) => {
      resolve = done;
    });
    const postComment = vi.fn().mockReturnValue(pending);
    const dependencies = {
      mutationTransport: mutationTransport({ postComment }),
      readTransport: readTransport(),
    };
    const store = usePullRequestMutationStore.getState();
    const first = store.postComment({ identity, expected, body: "Once" }, dependencies);
    const second = store.postComment({ identity, expected, body: "Once" }, dependencies);

    store.clearLane(identity, "comment");
    expect(postComment).toHaveBeenCalledOnce();
    expect(
      usePullRequestMutationStore.getState().lanes[
        getPullRequestMutationLaneKey(identity, "comment")
      ]?.status,
    ).toBe("submitting");
    const request = postComment.mock.calls[0]![0];
    resolve({
      ok: true,
      effect: "comment",
      idempotencyKey: request.idempotencyKey,
      comment: {
        providerNodeId: "COMMENT_1",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-1",
        createdAt: "2026-07-12T01:00:00.000Z",
      },
    });
    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(second).resolves.toMatchObject({ ok: true });
  });

  it("retains an outcome-unknown receipt through clear and reset", async () => {
    const postComment = vi.fn().mockRejectedValue(new Error("socket leaked secret text"));
    await usePullRequestMutationStore.getState().postComment(
      { identity, expected, body: "Uncertain" },
      {
        mutationTransport: mutationTransport({ postComment }),
        readTransport: readTransport(),
      },
    );
    const laneKey = getPullRequestMutationLaneKey(identity, "comment");
    const lane = usePullRequestMutationStore.getState().lanes[laneKey]!;
    expect(lane.error).toMatchObject({
      code: "conflict",
      conflictReason: "outcome_unknown",
      message: "The remote outcome could not be confirmed.",
    });
    expect(lane.error?.message).not.toContain("secret");

    const replacementTransport = mutationTransport({
      postComment: vi.fn().mockResolvedValue({ ok: false }),
    });
    const second = await usePullRequestMutationStore.getState().postComment(
      { identity, expected, body: "Blind duplicate" },
      { mutationTransport: replacementTransport, readTransport: readTransport() },
    );
    expect(second).toEqual(lane.result);
    expect(replacementTransport.postComment).not.toHaveBeenCalled();
    expect(
      usePullRequestMutationStore.getState().lanes[laneKey]?.idempotencyKey,
    ).toBe(lane.idempotencyKey);

    usePullRequestMutationStore.getState().clearLane(identity, "comment");
    usePullRequestMutationStore.getState().reset();
    expect(usePullRequestMutationStore.getState().lanes[laneKey]).toEqual(lane);

    const merge = vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "merge",
      idempotencyKey: request.idempotencyKey,
      state: "merged",
      mergeCommit: null,
    }));
    const dependencies = {
      mutationTransport: mutationTransport({ merge }),
      readTransport: readTransport(),
    };
    const blocked = await usePullRequestMutationStore.getState().merge(
      { identity, expected, method: "squash" },
      dependencies,
    );
    expect(blocked).toEqual(lane.result);
    expect(merge).not.toHaveBeenCalled();

    const otherIdentity = {
      ...identity,
      repositoryNodeId: "R_other",
      number: 43,
    };
    await usePullRequestMutationStore.getState().merge(
      { identity: otherIdentity, expected, method: "squash" },
      dependencies,
    );
    expect(merge).toHaveBeenCalledOnce();

    await expect(
      usePullRequestMutationStore
        .getState()
        .acknowledgeOutcomeUnknownAfterRefresh(identity, () => false),
    ).resolves.toBe(false);
    expect(usePullRequestMutationStore.getState().lanes[laneKey]).toEqual(lane);
    await expect(
      usePullRequestMutationStore
        .getState()
        .acknowledgeOutcomeUnknownAfterRefresh(identity, () => {
          throw new Error("refresh failed");
        }),
    ).resolves.toBe(false);
    expect(usePullRequestMutationStore.getState().lanes[laneKey]).toEqual(lane);

    await expect(
      usePullRequestMutationStore
        .getState()
        .acknowledgeOutcomeUnknownAfterRefresh(identity, () => true),
    ).resolves.toBe(true);
    expect(usePullRequestMutationStore.getState().lanes[laneKey]).toBeUndefined();

    await usePullRequestMutationStore.getState().merge(
      { identity, expected, method: "squash" },
      dependencies,
    );
    expect(merge).toHaveBeenCalledTimes(2);
  });

  it("keeps enable and cancel auto-merge in separate lanes with the request's key", async () => {
    const enableAutoMerge = vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "enableAutoMerge",
      idempotencyKey: request.idempotencyKey,
      method: request.method,
    }));
    const disableAutoMerge = vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "disableAutoMerge",
      idempotencyKey: request.idempotencyKey,
    }));
    const dependencies = {
      mutationTransport: mutationTransport({ enableAutoMerge, disableAutoMerge }),
      readTransport: readTransport(),
    };

    const enabled = await usePullRequestMutationStore.getState().enableAutoMerge(
      { identity, expected, method: "squash" },
      dependencies,
    );
    const cancelled = await usePullRequestMutationStore.getState().disableAutoMerge(
      { identity, expected },
      dependencies,
    );

    expect(enabled).toMatchObject({ ok: true, effect: "enableAutoMerge", method: "squash" });
    expect(cancelled).toMatchObject({ ok: true, effect: "disableAutoMerge" });
    const lanes = usePullRequestMutationStore.getState().lanes;
    expect(lanes[getPullRequestMutationLaneKey(identity, "enableAutoMerge")]?.status).toBe("accepted");
    expect(lanes[getPullRequestMutationLaneKey(identity, "disableAutoMerge")]?.status).toBe("accepted");
    expect(enableAutoMerge).toHaveBeenCalledOnce();
    expect(disableAutoMerge).toHaveBeenCalledOnce();
  });

  it("does not acknowledge an unknown receipt created during a successful refresh", async () => {
    const oldKey = getPullRequestMutationLaneKey(identity, "comment");
    const newKey = getPullRequestMutationLaneKey(identity, "review");
    const unknownError = {
      code: "conflict" as const,
      conflictReason: "outcome_unknown" as const,
      message: "The remote outcome could not be confirmed.",
    };
    const oldLane: PullRequestMutationLane = {
      effect: "comment",
      status: "error",
      idempotencyKey: "old-receipt",
      request: null,
      error: unknownError,
      result: { ok: false, error: unknownError },
      draftSnapshotKey: null,
      updatedAt: 1,
    };
    usePullRequestMutationStore.setState({ lanes: { [oldKey]: oldLane } });

    await usePullRequestMutationStore
      .getState()
      .acknowledgeOutcomeUnknownAfterRefresh(identity, () => {
        const newLane: PullRequestMutationLane = {
          ...oldLane,
          effect: "review",
          idempotencyKey: "new-receipt",
          updatedAt: 2,
        };
        usePullRequestMutationStore.setState((state) => ({
          lanes: { ...state.lanes, [newKey]: newLane },
        }));
        return true;
      });

    expect(usePullRequestMutationStore.getState().lanes[oldKey]).toBeUndefined();
    expect(usePullRequestMutationStore.getState().lanes[newKey]).toMatchObject({
      idempotencyKey: "new-receipt",
      error: { conflictReason: "outcome_unknown" },
    });
  });

  it("clears only accepted review drafts and preserves an overall body edited in flight", async () => {
    const draftIdentityKey = "review:R_repo:42";
    const snapshot = {
      identityKey: draftIdentityKey,
      baseOid: expected.baseOid,
      headOid: expected.headOid,
    };
    const drafts = usePullRequestReviewDraftStore.getState();
    const first = drafts.createDraft({
      snapshot,
      kind: "inline",
      path: "src/a.ts",
      coordinate: {
        subjectType: "line",
        path: "src/a.ts",
        side: "right",
        startSide: null,
        line: 2,
        startLine: null,
        originalLine: null,
        originalStartLine: null,
        commitOid: expected.headOid,
      },
      body: "Accepted",
    });
    const second = drafts.createDraft({
      snapshot,
      kind: "reply",
      path: "src/b.ts",
      threadProviderNodeId: "THREAD_1",
      body: "Retained",
    });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    drafts.setSummaryDraft(snapshot, { event: "comment", body: "Sent body" });

    let resolve!: (result: PullRequestSubmitReviewResult) => void;
    const submitReview = vi.fn().mockImplementation(
      (request) => new Promise<PullRequestSubmitReviewResult>((done) => {
        resolve = (result) => done(result);
        expect(request.body).toBe("Sent body");
      }),
    );
    const pending = usePullRequestMutationStore.getState().submitReview(
      {
        identity,
        expected,
        event: "comment",
        body: "Sent body",
        drafts: [
          {
            kind: "inline",
            localId: first.localId,
            body: "Accepted",
            path: "src/a.ts",
            coordinate: { subjectType: "line", line: 2, side: "right" },
          },
          {
            kind: "reply",
            localId: second.localId,
            body: "Retained",
            threadProviderNodeId: "THREAD_1",
          },
        ],
      },
      getPullRequestReviewDraftSnapshotKey(snapshot),
      {
        mutationTransport: mutationTransport({ submitReview }),
        readTransport: readTransport(),
      },
    );
    usePullRequestReviewDraftStore.getState().setSummaryDraft(snapshot, {
      event: "comment",
      body: "Newer body",
    });
    const request = submitReview.mock.calls[0]![0];
    resolve({
      ok: true,
      effect: "review",
      idempotencyKey: request.idempotencyKey,
      review: {
        providerNodeId: "REVIEW_1",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#pullrequestreview-1",
        state: "commented",
        submittedAt: "2026-07-12T01:00:00.000Z",
      },
      acceptedDraftIds: [first.localId],
    });
    await pending;

    const next = usePullRequestReviewDraftStore.getState();
    expect(next.drafts[first.localId]).toBeUndefined();
    expect(next.drafts[second.localId]?.body).toBe("Retained");
    expect(next.summaryDrafts[draftIdentityKey]?.body).toBe("Newer body");
  });

  it("bounds comment drafts and mutation lanes without evicting protected receipts", async () => {
    for (let number = 1; number <= 100; number += 1) {
      expect(
        usePullRequestMutationStore.getState().setCommentDraft(
          { ...identity, number, repositoryNodeId: `R_${number}` },
          `Draft ${number}`,
        ),
      ).toBe(true);
    }
    expect(
      usePullRequestMutationStore.getState().setCommentDraft(
        { ...identity, number: 101, repositoryNodeId: "R_101" },
        "Overflow",
      ),
    ).toBe(false);

    const lanes: Record<string, PullRequestMutationLane> = {};
    for (let number = 0; number < 512; number += 1) {
      lanes[`lane-${number}`] = {
        effect: "comment",
        status: "accepted",
        idempotencyKey: crypto.randomUUID(),
        request: null,
        error: null,
        result: null,
        draftSnapshotKey: null,
        updatedAt: number,
      };
    }
    usePullRequestMutationStore.setState({ lanes });
    const postComment = vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "comment",
      idempotencyKey: request.idempotencyKey,
      comment: {
        providerNodeId: "COMMENT_BOUND",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-bound",
        createdAt: "2026-07-12T01:00:00.000Z",
      },
    }));
    await usePullRequestMutationStore.getState().postComment(
      { identity, expected, body: "Bounded" },
      {
        mutationTransport: mutationTransport({ postComment }),
        readTransport: readTransport(),
      },
    );
    expect(Object.keys(usePullRequestMutationStore.getState().lanes)).toHaveLength(512);
    expect(usePullRequestMutationStore.getState().lanes["lane-0"]).toBeUndefined();
  });

  it("invalidates inbox, detail, and Code caches only after an accepted effect", async () => {
    const inbox = vi
      .spyOn(usePullRequestStore.getState(), "invalidateAfterMutation")
      .mockResolvedValue();
    const detailCache = vi
      .spyOn(usePullRequestDetailStore.getState(), "invalidateAfterMutation")
      .mockResolvedValue();
    const code = vi
      .spyOn(usePullRequestCodeStore.getState(), "invalidateAfterMutation")
      .mockResolvedValue();
    const postComment = vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "comment",
      idempotencyKey: request.idempotencyKey,
      comment: {
        providerNodeId: "COMMENT_CACHE",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-cache",
        createdAt: "2026-07-12T01:00:00.000Z",
      },
    }));

    await usePullRequestMutationStore.getState().postComment(
      { identity, expected, body: "Refresh caches" },
      {
        mutationTransport: mutationTransport({ postComment }),
        readTransport: readTransport(),
      },
    );
    await vi.waitFor(() => expect(inbox).toHaveBeenCalledOnce());
    expect(detailCache).toHaveBeenCalledWith(identity, expect.any(Object));
    expect(code).toHaveBeenCalledWith(identity, expect.any(Object));
  });

  describe("review thread effects", () => {
    const resolved = (threadProviderNodeId: string, isResolved: boolean) => vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "threadResolution",
      idempotencyKey: request.idempotencyKey,
      thread: { providerNodeId: threadProviderNodeId, isResolved, resolvedBy: null },
    }));

    it("keeps one lane per thread so two threads can be resolved at once", async () => {
      let finishFirst!: (result: unknown) => void;
      const setThreadResolved = vi.fn()
        .mockReturnValueOnce(new Promise((done) => { finishFirst = done; }))
        .mockImplementation(async (request) => ({
          ok: true,
          effect: "threadResolution",
          idempotencyKey: request.idempotencyKey,
          thread: { providerNodeId: request.threadProviderNodeId, isResolved: true, resolvedBy: null },
        }));
      const dependencies = { mutationTransport: mutationTransport({ setThreadResolved }), readTransport: readTransport() };
      const store = usePullRequestMutationStore.getState();

      const first = store.setThreadResolved({ identity, expected, threadProviderNodeId: "PRRT_a", resolved: true }, dependencies);
      const second = await store.setThreadResolved({ identity, expected, threadProviderNodeId: "PRRT_b", resolved: true }, dependencies);

      expect(second.ok).toBe(true);
      expect(setThreadResolved).toHaveBeenCalledTimes(2);
      expect(usePullRequestMutationStore.getState().lanes[
        getPullRequestMutationLaneKey(identity, "threadResolution", "PRRT_a")
      ]?.status).toBe("submitting");
      finishFirst({ ok: true, effect: "threadResolution", idempotencyKey: "k", thread: { providerNodeId: "PRRT_a", isResolved: true, resolvedBy: null } });
      await first;
    });

    it("shares one in-flight write for the same thread", async () => {
      let finish!: (result: unknown) => void;
      const setThreadResolved = vi.fn().mockReturnValue(new Promise((done) => { finish = done; }));
      const dependencies = { mutationTransport: mutationTransport({ setThreadResolved }), readTransport: readTransport() };
      const store = usePullRequestMutationStore.getState();

      const first = store.setThreadResolved({ identity, expected, threadProviderNodeId: "PRRT_a", resolved: true }, dependencies);
      const second = store.setThreadResolved({ identity, expected, threadProviderNodeId: "PRRT_a", resolved: false }, dependencies);

      expect(setThreadResolved).toHaveBeenCalledOnce();
      finish({ ok: false, error: { code: "remote_unavailable", message: "offline" } });
      await Promise.all([first, second]);
    });

    it("retries a failed reply for its thread with the same idempotency key", async () => {
      const keys: string[] = [];
      const replyToThread = vi.fn().mockImplementation(async (request) => {
        keys.push(request.idempotencyKey);
        return keys.length === 1
          ? { ok: false, error: { code: "rate_limited", message: "Slow down", retryAfterSeconds: 1 } }
          : {
            ok: true,
            effect: "threadReply",
            idempotencyKey: request.idempotencyKey,
            comment: { providerNodeId: "PRRC_1", url: "https://github.com/Mzeey-Empire/mcode/pull/42#discussion_r1", createdAt: "2026-07-12T01:00:00.000Z" },
          };
      });
      const dependencies = { mutationTransport: mutationTransport({ replyToThread }), readTransport: readTransport() };

      await usePullRequestMutationStore.getState().replyToThread(
        { identity, expected, threadProviderNodeId: "PRRT_a", body: "On it." },
        dependencies,
      );
      const retried = await usePullRequestMutationStore.getState().retry(identity, "threadReply", dependencies, "PRRT_a");

      expect(retried?.ok).toBe(true);
      expect(keys[1]).toBe(keys[0]);
      expect(await usePullRequestMutationStore.getState().retry(identity, "threadReply", dependencies, "PRRT_other")).toBeNull();
    });

    it("shows a confirmed resolution on the loaded thread before the comments refresh lands", async () => {
      const thread = {
        kind: "review_thread" as const,
        providerNodeId: "PRRT_a",
        path: "src/a.ts",
        line: 1,
        startLine: null,
        side: "right" as const,
        startSide: null,
        originalLine: 1,
        originalStartLine: null,
        subjectType: "line" as const,
        commitOid: "b".repeat(40),
        headOid: "b".repeat(40),
        isResolved: false,
        isOutdated: false,
        createdAt: "2026-07-11T11:05:00.000Z",
        updatedAt: "2026-07-11T11:06:00.000Z",
        totalCount: 1,
        comments: [],
      };
      const reads = {
        ...readTransport(),
        get: vi.fn().mockImplementation(async (request: { resource: string }) =>
          request.resource === "comments"
            ? {
              ok: true,
              resource: "comments",
              items: [thread],
              nextCursor: null,
              snapshotVersion: "s1",
              fetchedAt: "2026-07-11T12:00:00.000Z",
              staleAt: "2026-07-11T12:00:30.000Z",
              boundedData: null,
            }
            : { ok: false, error: { code: "remote_unavailable", message: "offline" } }),
      };
      usePullRequestDetailStore.getState().open("screen", identity, reads);
      const key = getPullRequestDetailKey(identity);
      await usePullRequestDetailStore.getState().loadComments(key, { transport: reads });
      vi.spyOn(usePullRequestDetailStore.getState(), "invalidateAfterMutation").mockResolvedValue();
      vi.spyOn(usePullRequestStore.getState(), "invalidateAfterMutation").mockResolvedValue();
      vi.spyOn(usePullRequestCodeStore.getState(), "invalidateAfterMutation").mockResolvedValue();

      await usePullRequestMutationStore.getState().setThreadResolved(
        { identity, expected, threadProviderNodeId: "PRRT_a", resolved: true },
        { mutationTransport: mutationTransport({ setThreadResolved: resolved("PRRT_a", true) }), readTransport: reads },
      );

      const shown = usePullRequestDetailStore.getState().entries[key]?.comments[0];
      expect(shown).toMatchObject({ providerNodeId: "PRRT_a", isResolved: true });
    });
  });

  describe("reviewer and label effects", () => {
    const ada = { kind: "user" as const, actor: { providerNodeId: "U_ada", login: "ada", avatarUrl: null, profileUrl: null } };
    const grace = { kind: "user" as const, actor: { providerNodeId: "U_grace", login: "grace", avatarUrl: null, profileUrl: null } };
    const ui = { providerNodeId: "LA_ui", name: "ui" };
    const bug = { providerNodeId: "LA_bug", name: "bug" };
    const detailKey = getPullRequestDetailKey(identity);

    async function openDetail(overrides: Partial<PullRequestDetail> = {}) {
      const detail = createPullRequestDetail({ identity, providerNodeId: "PR_42", ...overrides });
      const reads = { ...readTransport(), get: vi.fn().mockResolvedValue(createDetailGetResult(detail)) };
      usePullRequestDetailStore.getState().open("screen", identity, reads);
      await usePullRequestDetailStore.getState().loadDetail(detailKey, reads);
      vi.spyOn(usePullRequestDetailStore.getState(), "invalidateAfterMutation").mockResolvedValue();
      vi.spyOn(usePullRequestStore.getState(), "invalidateAfterMutation").mockResolvedValue();
      vi.spyOn(usePullRequestCodeStore.getState(), "invalidateAfterMutation").mockResolvedValue();
      return reads;
    }
    const shown = () => usePullRequestDetailStore.getState().entries[detailKey]?.detail;
    const accepted = (effect: string, extra: object) => vi.fn().mockImplementation(async (request) => ({
      ok: true, effect, idempotencyKey: request.idempotencyKey, ...extra,
    }));

    beforeEach(() => {
      usePullRequestDetailStore.getState().reset(readTransport());
    });

    it("shows a confirmed review request at once, and asking someone who reviewed again resets their state", async () => {
      const reads = await openDetail({
        reviewers: [{ target: grace, state: "approved", submittedAt: "2026-07-11T12:00:00.000Z" }],
      });
      const dependencies = (requestReview: PullRequestMutationTransport["requestReview"]) =>
        ({ mutationTransport: mutationTransport({ requestReview }), readTransport: reads });

      await usePullRequestMutationStore.getState().requestReview(
        { identity, expected, reviewer: ada }, dependencies(accepted("requestReview", { reviewer: ada })),
      );
      await usePullRequestMutationStore.getState().requestReview(
        { identity, expected, reviewer: grace }, dependencies(accepted("requestReview", { reviewer: grace })),
      );

      expect(shown()?.reviewers).toEqual([
        { target: ada, state: "requested", submittedAt: null },
        { target: grace, state: "requested", submittedAt: null },
      ]);
    });

    it("leaves the reviewers alone when GitHub refuses the request", async () => {
      const reads = await openDetail();

      const result = await usePullRequestMutationStore.getState().requestReview(
        { identity, expected, reviewer: ada },
        { mutationTransport: mutationTransport(), readTransport: reads },
      );

      expect(result.ok).toBe(false);
      expect(shown()?.reviewers).toEqual([]);
      expect(usePullRequestMutationStore.getState().lanes[getPullRequestMutationLaneKey(identity, "requestReview", "U_ada")])
        .toMatchObject({ status: "error" });
    });

    it("keeps one lane per target so a second pick is not swallowed while the first is in flight", async () => {
      const reads = await openDetail();
      let finishFirst!: (result: unknown) => void;
      const requestReview = vi.fn()
        .mockReturnValueOnce(new Promise((done) => { finishFirst = done; }))
        .mockImplementation(async (request) => ({
          ok: true, effect: "requestReview", idempotencyKey: request.idempotencyKey, reviewer: request.reviewer,
        }));
      const dependencies = { mutationTransport: mutationTransport({ requestReview }), readTransport: reads };

      const first = usePullRequestMutationStore.getState().requestReview({ identity, expected, reviewer: ada }, dependencies);
      await usePullRequestMutationStore.getState().requestReview({ identity, expected, reviewer: grace }, dependencies);
      finishFirst({ ok: true, effect: "requestReview", idempotencyKey: "k", reviewer: ada });
      await first;

      expect(requestReview).toHaveBeenCalledTimes(2);
      expect(shown()?.reviewers.map((reviewer) => reviewer.state)).toEqual(["requested", "requested"]);
    });

    it("clears a confirmed withdrawal's requested mark at once and keeps a reviewer who already reviewed", async () => {
      const reads = await openDetail({
        reviewers: [
          { target: ada, state: "requested", submittedAt: null },
          { target: grace, state: "approved", submittedAt: "2026-07-11T12:00:00.000Z" },
        ],
      });
      const dependencies = (removeReviewRequest: PullRequestMutationTransport["removeReviewRequest"]) =>
        ({ mutationTransport: mutationTransport({ removeReviewRequest }), readTransport: reads });

      await usePullRequestMutationStore.getState().removeReviewRequest(
        { identity, expected, reviewer: ada }, dependencies(accepted("removeReviewRequest", { reviewer: ada })),
      );
      expect(shown()?.reviewers).toEqual([{ target: grace, state: "approved", submittedAt: "2026-07-11T12:00:00.000Z" }]);

      await usePullRequestMutationStore.getState().removeReviewRequest(
        { identity, expected, reviewer: grace }, dependencies(accepted("removeReviewRequest", { reviewer: grace })),
      );
      expect(shown()?.reviewers).toEqual([{ target: grace, state: "approved", submittedAt: "2026-07-11T12:00:00.000Z" }]);
    });

    it("leaves the reviewer requested when GitHub refuses the withdrawal, and records the failure in its own lane", async () => {
      const reads = await openDetail({ reviewers: [{ target: ada, state: "requested", submittedAt: null }] });

      const result = await usePullRequestMutationStore.getState().removeReviewRequest(
        { identity, expected, reviewer: ada },
        { mutationTransport: mutationTransport(), readTransport: reads },
      );

      expect(result.ok).toBe(false);
      expect(shown()?.reviewers).toEqual([{ target: ada, state: "requested", submittedAt: null }]);
      const lanes = usePullRequestMutationStore.getState().lanes;
      expect(lanes[getPullRequestMutationLaneKey(identity, "removeReviewRequest", "U_ada")]).toMatchObject({ status: "error" });
      expect(lanes[getPullRequestMutationLaneKey(identity, "requestReview", "U_ada")]).toBeUndefined();
    });

    it("adds and removes a label in the shown detail", async () => {
      const reads = await openDetail({ labels: [ui] });
      const dependencies = {
        mutationTransport: mutationTransport({
          addLabel: accepted("addLabel", { label: bug }),
          removeLabel: accepted("removeLabel", { label: ui }),
        }),
        readTransport: reads,
      };

      await usePullRequestMutationStore.getState().addLabel({ identity, expected, label: bug }, dependencies);
      expect(shown()?.labels).toEqual([ui, bug]);
      await usePullRequestMutationStore.getState().removeLabel({ identity, expected, label: ui }, dependencies);
      expect(shown()?.labels).toEqual([bug]);
    });

    it("does not invent a label list for a detail from a server that omits labels", async () => {
      const reads = await openDetail();
      await usePullRequestMutationStore.getState().removeLabel(
        { identity, expected, label: ui },
        { mutationTransport: mutationTransport({ removeLabel: accepted("removeLabel", { label: ui }) }), readTransport: reads },
      );

      expect(shown()?.labels).toBeUndefined();
    });

    it("retries a rate-limited label write with its original key on its own target lane", async () => {
      const reads = await openDetail({ labels: [] });
      const keys: string[] = [];
      const addLabel = vi.fn().mockImplementation(async (request) => {
        keys.push(request.idempotencyKey);
        return keys.length === 1
          ? { ok: false, error: { code: "rate_limited", message: "Slow down", retryAfterSeconds: 1 } }
          : { ok: true, effect: "addLabel", idempotencyKey: request.idempotencyKey, label: ui };
      });
      const dependencies = { mutationTransport: mutationTransport({ addLabel }), readTransport: reads };

      await usePullRequestMutationStore.getState().addLabel({ identity, expected, label: ui }, dependencies);
      const retried = await usePullRequestMutationStore.getState().retry(identity, "addLabel", dependencies, "LA_ui");

      expect(retried).toMatchObject({ ok: true, effect: "addLabel" });
      expect(keys[1]).toBe(keys[0]);
      expect(shown()?.labels).toEqual([ui]);
    });
  });
});

describe("pullRequestMutationStore comment files", () => {
  const draftKey = getPullRequestMutationIdentityKey(identity);
  const stagedIds = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];

  function accepted(request: { idempotencyKey: string }): PullRequestPostCommentResult {
    return {
      ok: true,
      effect: "comment",
      idempotencyKey: request.idempotencyKey,
      comment: {
        providerNodeId: "COMMENT_1",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-1",
        createdAt: "2026-07-12T01:00:00.000Z",
      },
    };
  }

  /** An upload transport that stages every file under the next id in `stagedIds`. */
  function stagingTransport(): PullRequestAttachmentTransport & { stage: ReturnType<typeof vi.fn> } {
    let next = 0;
    return {
      stage: vi.fn().mockImplementation(async (header: { fileName: string; sizeBytes: number }) => ({
        ok: true,
        attachment: { id: stagedIds[next++] ?? stagedIds[0]!, name: header.fileName, kind: "image", sizeBytes: header.sizeBytes },
      })),
    };
  }

  function picture(name: string): File {
    return new File(["pixels"], name, { type: "image/png" });
  }

  beforeEach(() => {
    usePullRequestMutationStore.getState().reset();
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {}, commentFiles: {} });
    vi.restoreAllMocks();
  });

  it("keeps chosen files and refuses audio with the accepted-types message", () => {
    const store = usePullRequestMutationStore.getState();

    expect(store.addCommentFiles(identity, [picture("a.png")])).toBeNull();
    expect(store.addCommentFiles(identity, [new File(["x"], "voice.mp3")])).toBe(
      PULL_REQUEST_ATTACHMENT_ACCEPTED_TYPES_MESSAGE,
    );

    expect(usePullRequestMutationStore.getState().commentFiles[draftKey]?.map((entry) => entry.file.name)).toEqual([
      "a.png",
    ]);
  });

  it("takes the valid files from a mixed choice and reports the first refusal", () => {
    const refusal = usePullRequestMutationStore
      .getState()
      .addCommentFiles(identity, [picture("a.png"), new File(["x"], "voice.mp3"), picture("b.png")]);

    expect(refusal).toBe(PULL_REQUEST_ATTACHMENT_ACCEPTED_TYPES_MESSAGE);
    expect(usePullRequestMutationStore.getState().commentFiles[draftKey]?.map((entry) => entry.file.name)).toEqual([
      "a.png",
      "b.png",
    ]);
  });

  it("stops at ten files per comment", () => {
    const store = usePullRequestMutationStore.getState();
    store.addCommentFiles(
      identity,
      Array.from({ length: PULL_REQUEST_ATTACHMENT_MAX_FILES }, (_, index) => picture(`f${index}.png`)),
    );

    const refusal = usePullRequestMutationStore.getState().addCommentFiles(identity, [picture("extra.png")]);

    expect(refusal).toContain(`${PULL_REQUEST_ATTACHMENT_MAX_FILES} files`);
    expect(usePullRequestMutationStore.getState().commentFiles[draftKey]).toHaveLength(
      PULL_REQUEST_ATTACHMENT_MAX_FILES,
    );
  });

  it("removes one chosen file and forgets the pull request once none remain", () => {
    const store = usePullRequestMutationStore.getState();
    store.addCommentFiles(identity, [picture("a.png"), picture("b.png")]);
    const [first, second] = usePullRequestMutationStore.getState().commentFiles[draftKey] ?? [];

    store.removeCommentFile(identity, first!.key);
    expect(usePullRequestMutationStore.getState().commentFiles[draftKey]?.map((entry) => entry.key)).toEqual([
      second!.key,
    ]);
    store.removeCommentFile(identity, second!.key);

    expect(usePullRequestMutationStore.getState().commentFiles).toEqual({});
  });

  it("uploads each file, then posts one comment naming the staged ids, and clears the draft and files", async () => {
    const postComment = vi.fn().mockImplementation(async (request) => accepted(request));
    const attachments = stagingTransport();
    const store = usePullRequestMutationStore.getState();
    store.setCommentDraft(identity, "See the screenshots");
    store.addCommentFiles(identity, [picture("a.png"), picture("b.png")]);

    const result = await usePullRequestMutationStore.getState().sendComment(
      { identity, expected, body: "See the screenshots" },
      { mutationTransport: mutationTransport({ postComment }), readTransport: readTransport(), attachmentTransport: attachments },
    );

    expect(result.ok).toBe(true);
    expect(attachments.stage).toHaveBeenCalledTimes(2);
    expect(postComment).toHaveBeenCalledOnce();
    expect(postComment.mock.calls[0]?.[0]).toMatchObject({
      body: "See the screenshots",
      attachments: [{ id: stagedIds[0] }, { id: stagedIds[1] }],
    });
    expect(usePullRequestMutationStore.getState().commentDrafts).toEqual({});
    expect(usePullRequestMutationStore.getState().commentFiles).toEqual({});
  });

  it("posts nothing and keeps the draft and files when an upload fails", async () => {
    const postComment = vi.fn();
    const attachments = {
      stage: vi.fn().mockResolvedValue({
        ok: false,
        error: { code: "invalid_input", message: "a.png is over the 10 MB limit for images and GIFs." },
      }),
    };
    const store = usePullRequestMutationStore.getState();
    store.setCommentDraft(identity, "See the screenshot");
    store.addCommentFiles(identity, [picture("a.png")]);

    const result = await usePullRequestMutationStore.getState().sendComment(
      { identity, expected, body: "See the screenshot" },
      { mutationTransport: mutationTransport({ postComment }), readTransport: readTransport(), attachmentTransport: attachments },
    );

    expect(result).toMatchObject({
      ok: false,
      uploadFailed: true,
      error: { message: "a.png is over the 10 MB limit for images and GIFs." },
    });
    expect(postComment).not.toHaveBeenCalled();
    expect(usePullRequestMutationStore.getState().commentDrafts[draftKey]).toBe("See the screenshot");
    expect(usePullRequestMutationStore.getState().commentFiles[draftKey]).toHaveLength(1);
    expect(usePullRequestMutationStore.getState().lanes).toEqual({});
  });

  it("keeps draft and files when the post fails, and the retry resends the same request without uploading again", async () => {
    const keys: string[] = [];
    const postComment = vi.fn().mockImplementation(async (request) => {
      keys.push(request.idempotencyKey);
      return keys.length === 1
        ? { ok: false, error: { code: "rate_limited", message: "Slow down", retryAfterSeconds: 1 } }
        : accepted(request);
    });
    const attachments = stagingTransport();
    const dependencies = {
      mutationTransport: mutationTransport({ postComment }),
      readTransport: readTransport(),
      attachmentTransport: attachments,
    };
    const store = usePullRequestMutationStore.getState();
    store.setCommentDraft(identity, "Retry me");
    store.addCommentFiles(identity, [picture("a.png")]);

    const first = await usePullRequestMutationStore.getState().sendComment(
      { identity, expected, body: "Retry me" },
      dependencies,
    );
    expect(first.ok).toBe(false);
    expect(usePullRequestMutationStore.getState().commentDrafts[draftKey]).toBe("Retry me");
    expect(usePullRequestMutationStore.getState().commentFiles[draftKey]?.[0]?.stagedId).toBe(stagedIds[0]);

    const retried = await usePullRequestMutationStore.getState().retry(identity, "comment", dependencies);

    expect(retried?.ok).toBe(true);
    expect(keys[1]).toBe(keys[0]);
    expect(attachments.stage).toHaveBeenCalledOnce();
    expect(postComment.mock.calls[1]?.[0]).toMatchObject({ attachments: [{ id: stagedIds[0] }] });
    expect(usePullRequestMutationStore.getState().commentFiles).toEqual({});
  });

  it("uploads again on the next send when the server no longer holds a staged file", async () => {
    let attempt = 0;
    const postComment = vi.fn().mockImplementation(async (request) => {
      attempt += 1;
      return attempt === 1
        ? { ok: false, error: { code: "invalid_input", message: "An attached file expired. Attach it again." } }
        : accepted(request);
    });
    const attachments = stagingTransport();
    const dependencies = {
      mutationTransport: mutationTransport({ postComment }),
      readTransport: readTransport(),
      attachmentTransport: attachments,
    };
    const store = usePullRequestMutationStore.getState();
    store.addCommentFiles(identity, [picture("a.png")]);
    await usePullRequestMutationStore.getState().sendComment({ identity, expected, body: "Look" }, dependencies);
    expect(usePullRequestMutationStore.getState().commentFiles[draftKey]?.[0]?.stagedId).toBeNull();

    const second = await usePullRequestMutationStore.getState().sendComment(
      { identity, expected, body: "Look" },
      dependencies,
    );

    expect(second.ok).toBe(true);
    expect(attachments.stage).toHaveBeenCalledTimes(2);
    expect(postComment.mock.calls[1]?.[0]).toMatchObject({ attachments: [{ id: stagedIds[1] }] });
  });

  it("keeps a file chosen while the post was in flight", async () => {
    let finishPost!: (result: PullRequestPostCommentResult) => void;
    const postComment = vi.fn().mockImplementation(
      () => new Promise<PullRequestPostCommentResult>((resolve) => { finishPost = resolve; }),
    );
    const attachments = stagingTransport();
    const store = usePullRequestMutationStore.getState();
    store.setCommentDraft(identity, "First comment");
    store.addCommentFiles(identity, [picture("sent.png")]);

    const sending = usePullRequestMutationStore.getState().sendComment(
      { identity, expected, body: "First comment" },
      { mutationTransport: mutationTransport({ postComment }), readTransport: readTransport(), attachmentTransport: attachments },
    );
    await vi.waitFor(() => expect(postComment).toHaveBeenCalledOnce());
    usePullRequestMutationStore.getState().addCommentFiles(identity, [picture("next.png")]);
    finishPost(accepted({ idempotencyKey: "k" }));
    await sending;

    const remaining = usePullRequestMutationStore.getState().commentFiles[draftKey];
    expect(remaining?.map((entry) => entry.file.name)).toEqual(["next.png"]);
  });

  it("posts a text-only comment without touching the upload channel", async () => {
    const postComment = vi.fn().mockImplementation(async (request) => accepted(request));
    const attachments = stagingTransport();

    await usePullRequestMutationStore.getState().sendComment(
      { identity, expected, body: "Just words" },
      { mutationTransport: mutationTransport({ postComment }), readTransport: readTransport(), attachmentTransport: attachments },
    );

    expect(attachments.stage).not.toHaveBeenCalled();
    expect(postComment.mock.calls[0]?.[0]).not.toHaveProperty("attachments");
  });

  it("raises a focus request each time something outside the box asks for it", () => {
    const before = usePullRequestMutationStore.getState().commentFocusRequest;

    usePullRequestMutationStore.getState().requestCommentFocus();
    usePullRequestMutationStore.getState().requestCommentFocus();

    expect(usePullRequestMutationStore.getState().commentFocusRequest).toBe(before + 2);
  });
});
