import type { PullRequestIdentity, PullRequestMutationExpected } from "@mcode/contracts/pull-requests";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { getPullRequestMutationLaneKey, usePullRequestMutationStore } from "../pullRequestMutationStore";

const identity: PullRequestIdentity = {
  provider: "github",
  repositoryNodeId: "R_repo",
  owner: "acme",
  repository: "app",
  number: 417,
};
const expected: PullRequestMutationExpected = {
  providerNodeId: "PR_417",
  state: "open",
  readiness: "ready",
  baseOid: "a".repeat(40),
  headOid: "b".repeat(40),
};

function readTransport(): PullRequestTransport {
  const get = vi.fn().mockResolvedValue({ ok: false });
  return {
    getCapabilities: vi.fn().mockResolvedValue({ ok: false }),
    list: vi.fn().mockResolvedValue({ ok: false, error: { code: "remote_unavailable", message: "offline" } }),
    get,
    timeline: vi.fn().mockResolvedValue({ ok: false }),
    files: vi.fn().mockResolvedValue({ ok: false }),
    patch: vi.fn().mockResolvedValue({ ok: false }),
    cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: false }),
  };
}

function transportWith(mergeStack: PullRequestMutationTransport["mergeStack"]): PullRequestMutationTransport {
  const unavailable = vi.fn().mockResolvedValue({ ok: false, error: { code: "remote_unavailable", message: "offline" } });
  return {
    postComment: unavailable, submitReview: unavailable, setReadiness: unavailable, close: unavailable,
    reopen: unavailable, setThreadResolved: unavailable, replyToThread: unavailable, merge: unavailable,
    mergeStack, enableAutoMerge: unavailable, disableAutoMerge: unavailable,
    requestReview: unavailable, removeReviewRequest: unavailable, addLabel: unavailable, removeLabel: unavailable,
  };
}

describe("pullRequestMutationStore mergeStack", () => {
  beforeEach(() => {
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {} });
  });

  it("sends the confirmed members under one key and keeps the lane on the pull request the user picked", async () => {
    const mergeStack = vi.fn().mockImplementation(async (request) => ({
      ok: true, effect: "mergeStack", idempotencyKey: request.idempotencyKey, outcome: "merged", members: request.members,
    }));
    const result = await usePullRequestMutationStore.getState().mergeStack(
      { identity, expected, method: "squash", members: [412, 415, 417], threadId: "thread-1" },
      { mutationTransport: transportWith(mergeStack), readTransport: readTransport() },
    );

    expect(result).toMatchObject({ ok: true, outcome: "merged" });
    expect(mergeStack).toHaveBeenCalledTimes(1);
    expect(mergeStack.mock.calls[0]?.[0]).toMatchObject({ members: [412, 415, 417], threadId: "thread-1", method: "squash" });
    const lane = usePullRequestMutationStore.getState().lanes[getPullRequestMutationLaneKey(identity, "mergeStack")];
    expect(lane?.status).toBe("accepted");
  });

  it("retries a failed stack merge with the same key and the same confirmed members", async () => {
    const seen: Array<{ idempotencyKey: string; members: number[] }> = [];
    const mergeStack = vi.fn().mockImplementation(async (request) => {
      seen.push(request);
      return seen.length === 1
        ? { ok: false, error: { code: "rate_limited", message: "Slow down" } }
        : { ok: true, effect: "mergeStack", idempotencyKey: request.idempotencyKey, outcome: "merged", members: request.members };
    });
    const dependencies = { mutationTransport: transportWith(mergeStack), readTransport: readTransport() };

    await usePullRequestMutationStore.getState().mergeStack({ identity, expected, method: "merge", members: [412, 417] }, dependencies);
    const retried = await usePullRequestMutationStore.getState().retry(identity, "mergeStack", dependencies);

    expect(retried?.ok).toBe(true);
    expect(seen[1]).toMatchObject({ idempotencyKey: seen[0]?.idempotencyKey, members: [412, 417] });
  });

  it("keeps the lane on the pull request being shown when the merge names a higher one", async () => {
    const top = { ...identity, number: 417 };
    const mergeStack = vi.fn().mockImplementation(async (request) => ({
      ok: true, effect: "mergeStack", idempotencyKey: request.idempotencyKey, outcome: "merged", members: request.members,
    }));

    await usePullRequestMutationStore.getState().mergeStack(
      { identity: top, expected, method: "squash", members: [412, 415, 417] },
      { mutationTransport: transportWith(mergeStack), readTransport: readTransport() },
      { ...identity, number: 412 },
    );

    const lanes = usePullRequestMutationStore.getState().lanes;
    expect(lanes[getPullRequestMutationLaneKey({ ...identity, number: 412 }, "mergeStack")]?.status).toBe("accepted");
    expect(lanes[getPullRequestMutationLaneKey(top, "mergeStack")]).toBeUndefined();
    expect(mergeStack.mock.calls[0]?.[0].identity.number).toBe(417);
  });

  it("keeps the blocking pull request on the lane when GitHub refuses the stack", async () => {
    const mergeStack = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "conflict", message: "GitHub did not merge the stack.", conflictReason: "merge_blocked" },
      blockingNumber: 415,
    });

    await usePullRequestMutationStore.getState().mergeStack(
      { identity, expected, method: "squash", members: [415, 417] },
      { mutationTransport: transportWith(mergeStack), readTransport: readTransport() },
    );

    const lane = usePullRequestMutationStore.getState().lanes[getPullRequestMutationLaneKey(identity, "mergeStack")];
    expect(lane).toMatchObject({ status: "error", result: { ok: false, blockingNumber: 415 } });
  });
});
