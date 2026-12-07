import type { PullRequestStacksResult } from "@mcode/contracts/pull-requests";
import { createMockPullRequestStackMembership, createMockThreadPullRequest } from "@mcode/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PullRequestStacksTransport } from "@/transport/pull-request-stacks";
import { usePullRequestStackStore } from "../pullRequestStackStore";

const THREAD = "thread-1";
const link = (number: number, overrides = {}) =>
  createMockThreadPullRequest({ number, repository: "acme/app", ...overrides });

function answer(...numbers: number[]): PullRequestStacksResult {
  return { ok: true, stacks: [{ owner: "acme", repository: "app", stack: createMockPullRequestStackMembership(numbers) }] };
}

function transportOf(read: PullRequestStacksTransport["read"]): PullRequestStacksTransport {
  return { read };
}

describe("usePullRequestStackStore.load", () => {
  beforeEach(() => {
    usePullRequestStackStore.setState({ byThread: {}, asked: {} });
  });

  it("reads once for an unchanged set of open links and again when one merges", async () => {
    const read = vi.fn().mockResolvedValue(answer(1, 2));
    const transport = transportOf(read);
    const open = [link(1), link(2)];
    const { load } = usePullRequestStackStore.getState();

    await load(THREAD, open, transport);
    await load(THREAD, [...open], transport);
    expect(read).toHaveBeenCalledTimes(1);
    expect(usePullRequestStackStore.getState().byThread[THREAD]?.memberships.get(2)?.members).toHaveLength(2);

    await load(THREAD, [link(1, { state: "merged" }), link(2)], transport);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]?.[0].pullRequests).toEqual([{ owner: "acme", repository: "app", number: 2 }]);
  });

  it("asks nothing when no link can be asked about", async () => {
    const read = vi.fn();
    await usePullRequestStackStore.getState().load(THREAD, [link(1, { state: "merged" })], transportOf(read));

    expect(read).not.toHaveBeenCalled();
    expect(usePullRequestStackStore.getState().byThread[THREAD]?.memberships.size).toBe(0);
  });

  it("drops a late answer once every link has merged", async () => {
    let finishOlder!: (result: PullRequestStacksResult) => void;
    const read = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { finishOlder = resolve; }));
    const transport = transportOf(read);
    const { load } = usePullRequestStackStore.getState();

    const older = load(THREAD, [link(1), link(2)], transport);
    await load(THREAD, [link(1, { state: "merged" }), link(2, { state: "merged" })], transport);
    finishOlder(answer(1, 2));
    await older;

    expect(usePullRequestStackStore.getState().byThread[THREAD]?.memberships.size).toBe(0);
  });

  it("keeps what it knew when a read fails, and asks again on the next call", async () => {
    const read = vi.fn()
      .mockResolvedValueOnce(answer(1, 2))
      .mockResolvedValueOnce({ ok: false, error: { code: "remote_unavailable", message: "offline" } })
      .mockResolvedValueOnce(answer(1, 2, 3));
    const transport = transportOf(read);
    const { load } = usePullRequestStackStore.getState();
    await load(THREAD, [link(1), link(2)], transport);

    await load(THREAD, [link(1), link(2), link(3)], transport);
    expect(usePullRequestStackStore.getState().byThread[THREAD]?.memberships.get(1)?.members).toHaveLength(2);

    await load(THREAD, [link(1), link(2), link(3)], transport);
    expect(usePullRequestStackStore.getState().byThread[THREAD]?.memberships.get(1)?.members).toHaveLength(3);
  });

  it("treats a thrown read as a failed one", async () => {
    const read = vi.fn().mockRejectedValue(new Error("socket closed"));

    await expect(usePullRequestStackStore.getState().load(THREAD, [link(1)], transportOf(read))).resolves.toBeUndefined();
    expect(usePullRequestStackStore.getState().byThread[THREAD]).toBeUndefined();
  });

  it("drops the answer to an older set of links that lands after a newer one", async () => {
    let finishOlder!: (result: PullRequestStacksResult) => void;
    const read = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { finishOlder = resolve; }))
      .mockResolvedValueOnce(answer(1, 2, 3));
    const transport = transportOf(read);
    const { load } = usePullRequestStackStore.getState();

    const older = load(THREAD, [link(1), link(2)], transport);
    await load(THREAD, [link(1), link(2), link(3)], transport);
    finishOlder(answer(1, 2));
    await older;

    expect(usePullRequestStackStore.getState().byThread[THREAD]?.memberships.get(1)?.members).toHaveLength(3);
  });
});
