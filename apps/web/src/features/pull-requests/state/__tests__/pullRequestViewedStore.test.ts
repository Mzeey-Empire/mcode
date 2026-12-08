import type {
  PullRequestMutationExpected,
  PullRequestSetFileViewedResult,
  PullRequestViewedFilesResult,
} from "@mcode/contracts/pull-requests";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PullRequestCommitTransport } from "@/transport/pull-request-commits";
import { FIXTURE_IDENTITY } from "../../__tests__/fixtures";
import { PULL_REQUEST_VIEWED_READ_REUSE_MS, usePullRequestViewedStore } from "../pullRequestViewedStore";

const HEAD = "a".repeat(40);
const EXPECTED: PullRequestMutationExpected = {
  providerNodeId: "pull-request-node",
  state: "open",
  readiness: "ready",
  baseOid: "b".repeat(40),
  headOid: HEAD,
};

function viewedPage(
  paths: string[],
  nextCursor: string | null = null,
  headOid = HEAD,
): PullRequestViewedFilesResult {
  return { ok: true, paths, nextCursor, headOid };
}

function saved(path: string, viewed: boolean): PullRequestSetFileViewedResult {
  return { ok: true, effect: "fileViewed", idempotencyKey: crypto.randomUUID(), path, viewed };
}

function transportFor(overrides: Partial<PullRequestCommitTransport>): PullRequestCommitTransport {
  return {
    commits: vi.fn(),
    sinceReview: vi.fn(),
    viewedFiles: vi.fn(async () => viewedPage([])),
    setFileViewed: vi.fn(async (request) => saved(request.path, request.viewed)),
    ...overrides,
  };
}

function activate(headOid = HEAD) {
  usePullRequestViewedStore
    .getState()
    .activate({ viewerNodeId: "VIEWER_1", identity: FIXTURE_IDENTITY, headOid });
}

describe("pullRequestViewedStore", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    usePullRequestViewedStore.getState().reset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("restores the marks GitHub holds after a reload, across pages", async () => {
    const viewedFiles = vi
      .fn<PullRequestCommitTransport["viewedFiles"]>()
      .mockResolvedValueOnce(viewedPage(["a.ts"], "next"))
      .mockResolvedValueOnce(viewedPage(["b.ts"]));
    activate();
    await usePullRequestViewedStore.getState().load(transportFor({ viewedFiles }));
    const state = usePullRequestViewedStore.getState();
    expect(Object.keys(state.viewed).sort()).toEqual(["a.ts", "b.ts"]);
    expect(state.loaded).toBe(true);
  });

  it("sends one read for two callers asking while the first is running, and reads again after a failure", async () => {
    let release: (result: PullRequestViewedFilesResult) => void = () => undefined;
    const viewedFiles = vi
      .fn<PullRequestCommitTransport["viewedFiles"]>()
      .mockImplementationOnce(() => new Promise<PullRequestViewedFilesResult>((resolve) => (release = resolve)))
      .mockResolvedValueOnce({ ok: false, error: { code: "remote_unavailable", message: "offline" } })
      .mockResolvedValueOnce(viewedPage(["c.ts"]));
    const transport = transportFor({ viewedFiles });
    activate();
    const { load } = usePullRequestViewedStore.getState();

    const first = load(transport);
    const second = load(transport);
    release(viewedPage(["a.ts"]));
    await Promise.all([first, second]);

    expect(viewedFiles).toHaveBeenCalledTimes(1);
    expect(Object.keys(usePullRequestViewedStore.getState().viewed)).toEqual(["a.ts"]);

    vi.setSystemTime(Date.now() + PULL_REQUEST_VIEWED_READ_REUSE_MS);
    await load(transport);
    expect(usePullRequestViewedStore.getState().readError?.message).toBe("offline");
    await load(transport);
    expect(viewedFiles).toHaveBeenCalledTimes(3);
    expect(usePullRequestViewedStore.getState().readError).toBeNull();
  });

  it("answers a caller soon after a complete read from that read, and reads again once it is old", async () => {
    const viewedFiles = vi
      .fn<PullRequestCommitTransport["viewedFiles"]>()
      .mockResolvedValueOnce(viewedPage(["a.ts"]))
      .mockResolvedValueOnce(viewedPage(["a.ts", "b.ts"]));
    const transport = transportFor({ viewedFiles });
    activate();
    const { load } = usePullRequestViewedStore.getState();

    await load(transport);
    vi.setSystemTime(Date.now() + PULL_REQUEST_VIEWED_READ_REUSE_MS - 1);
    await load(transport);
    expect(viewedFiles).toHaveBeenCalledTimes(1);
    expect(Object.keys(usePullRequestViewedStore.getState().viewed)).toEqual(["a.ts"]);

    vi.setSystemTime(Date.now() + 1);
    await load(transport);
    expect(viewedFiles).toHaveBeenCalledTimes(2);
    expect(Object.keys(usePullRequestViewedStore.getState().viewed).sort()).toEqual(["a.ts", "b.ts"]);
  });

  it("reads a new head's marks even when the last head's read just finished", async () => {
    const viewedFiles = vi
      .fn<PullRequestCommitTransport["viewedFiles"]>()
      .mockImplementation(async (request) => viewedPage([], null, request.headOid));
    const transport = transportFor({ viewedFiles });
    activate();
    await usePullRequestViewedStore.getState().load(transport);
    activate("d".repeat(40));
    await usePullRequestViewedStore.getState().load(transport);

    expect(viewedFiles).toHaveBeenCalledTimes(2);
  });

  it("reads again for a new head even while the old head's read is running, and keeps only the new head's marks", async () => {
    const NEW_HEAD = "d".repeat(40);
    let releaseOld: (result: PullRequestViewedFilesResult) => void = () => undefined;
    const viewedFiles = vi
      .fn<PullRequestCommitTransport["viewedFiles"]>()
      .mockImplementationOnce(() => new Promise<PullRequestViewedFilesResult>((resolve) => (releaseOld = resolve)))
      .mockResolvedValueOnce(viewedPage(["new-head.ts"], null, NEW_HEAD));
    const transport = transportFor({ viewedFiles });
    activate();
    const stale = usePullRequestViewedStore.getState().load(transport);
    activate(NEW_HEAD);
    await usePullRequestViewedStore.getState().load(transport);
    // The old head's answer arrives last, after the new head's marks are in; it must not add its own to them.
    releaseOld(viewedPage(["old-head.ts"], null, HEAD));
    await stale;

    expect(viewedFiles).toHaveBeenCalledTimes(2);
    expect(Object.keys(usePullRequestViewedStore.getState().viewed)).toEqual(["new-head.ts"]);
    expect(usePullRequestViewedStore.getState().loaded).toBe(true);
  });

  it("marks a file Viewed at once and keeps it after GitHub confirms", async () => {
    let release: (result: PullRequestSetFileViewedResult) => void = () => undefined;
    const setFileViewed = vi.fn(
      (_request: { path: string; viewed: boolean; expected: unknown }) =>
        new Promise<PullRequestSetFileViewedResult>((resolve) => (release = resolve)),
    );
    activate();
    const writing = usePullRequestViewedStore
      .getState()
      .setViewed({ path: "a.ts", viewed: true, expected: EXPECTED }, transportFor({ setFileViewed }));
    expect(usePullRequestViewedStore.getState().viewed["a.ts"]).toBe(true);
    expect(usePullRequestViewedStore.getState().pending["a.ts"]).toBe(true);
    release(saved("a.ts", true));
    await expect(writing).resolves.toBe(true);
    expect(usePullRequestViewedStore.getState().viewed["a.ts"]).toBe(true);
    expect(usePullRequestViewedStore.getState().pending["a.ts"]).toBeUndefined();
    expect(setFileViewed.mock.calls[0]?.[0]).toMatchObject({ path: "a.ts", viewed: true, expected: EXPECTED });
  });

  it("unchecking sends the clear to GitHub too", async () => {
    const setFileViewed = vi.fn(async (request: { path: string; viewed: boolean }) =>
      saved(request.path, request.viewed),
    );
    const transport = transportFor({ setFileViewed });
    activate();
    const { setViewed } = usePullRequestViewedStore.getState();
    await setViewed({ path: "a.ts", viewed: true, expected: EXPECTED }, transport);
    await usePullRequestViewedStore
      .getState()
      .setViewed({ path: "a.ts", viewed: false, expected: EXPECTED }, transport);
    expect(usePullRequestViewedStore.getState().viewed["a.ts"]).toBeUndefined();
    expect(setFileViewed.mock.calls.map(([request]) => request.viewed)).toEqual([true, false]);
  });

  it("rolls back and reports the error when GitHub refuses, never leaving a false saved mark", async () => {
    const setFileViewed = vi.fn(
      async (): Promise<PullRequestSetFileViewedResult> => ({
        ok: false,
        error: { code: "remote_unavailable", message: "GitHub is down" },
      }),
    );
    activate();
    const saved_ = await usePullRequestViewedStore
      .getState()
      .setViewed({ path: "a.ts", viewed: true, expected: EXPECTED }, transportFor({ setFileViewed }));
    const state = usePullRequestViewedStore.getState();
    expect(saved_).toBe(false);
    expect(state.viewed["a.ts"]).toBeUndefined();
    expect(state.writeErrors["a.ts"]?.message).toBe("GitHub is down");
    expect(state.pending["a.ts"]).toBeUndefined();
  });

  it("rolls back an uncheck that fails, so the file stays Viewed", async () => {
    const transport = transportFor({
      setFileViewed: vi
        .fn<PullRequestCommitTransport["setFileViewed"]>()
        .mockResolvedValueOnce(saved("a.ts", true))
        .mockRejectedValueOnce(new Error("socket closed")),
    });
    activate();
    await usePullRequestViewedStore
      .getState()
      .setViewed({ path: "a.ts", viewed: true, expected: EXPECTED }, transport);
    await usePullRequestViewedStore
      .getState()
      .setViewed({ path: "a.ts", viewed: false, expected: EXPECTED }, transport);
    const state = usePullRequestViewedStore.getState();
    expect(state.viewed["a.ts"]).toBe(true);
    expect(state.writeErrors["a.ts"]?.message).toBe("socket closed");
  });

  it("does not report saved when GitHub echoes a different state", async () => {
    const transport = transportFor({ setFileViewed: vi.fn(async () => saved("a.ts", false)) });
    activate();
    const ok = await usePullRequestViewedStore
      .getState()
      .setViewed({ path: "a.ts", viewed: true, expected: EXPECTED }, transport);
    expect(ok).toBe(false);
    expect(usePullRequestViewedStore.getState().viewed["a.ts"]).toBeUndefined();
  });

  it("ignores a second click on a file whose write is still in flight", async () => {
    const setFileViewed = vi.fn(() => new Promise<PullRequestSetFileViewedResult>(() => undefined));
    const transport = transportFor({ setFileViewed });
    activate();
    void usePullRequestViewedStore
      .getState()
      .setViewed({ path: "a.ts", viewed: true, expected: EXPECTED }, transport);
    await usePullRequestViewedStore
      .getState()
      .setViewed({ path: "a.ts", viewed: false, expected: EXPECTED }, transport);
    expect(setFileViewed).toHaveBeenCalledTimes(1);
    expect(usePullRequestViewedStore.getState().viewed["a.ts"]).toBe(true);
  });

  it("does not let a read that started before a write undo it", async () => {
    let releaseRead: (result: PullRequestViewedFilesResult) => void = () => undefined;
    const viewedFiles = vi.fn(
      () => new Promise<PullRequestViewedFilesResult>((resolve) => (releaseRead = resolve)),
    );
    const transport = transportFor({ viewedFiles });
    activate();
    const loading = usePullRequestViewedStore.getState().load(transport);
    await usePullRequestViewedStore
      .getState()
      .setViewed({ path: "a.ts", viewed: false, expected: EXPECTED }, transport);
    releaseRead(viewedPage(["a.ts", "b.ts"]));
    await loading;
    const state = usePullRequestViewedStore.getState();
    expect(state.viewed["a.ts"]).toBeUndefined();
    expect(state.viewed["b.ts"]).toBe(true);
  });

  it("drops a read that lands after the head changed", async () => {
    let releaseRead: (result: PullRequestViewedFilesResult) => void = () => undefined;
    const viewedFiles = vi.fn(
      () => new Promise<PullRequestViewedFilesResult>((resolve) => (releaseRead = resolve)),
    );
    activate();
    const loading = usePullRequestViewedStore.getState().load(transportFor({ viewedFiles }));
    activate("c".repeat(40));
    releaseRead(viewedPage(["a.ts"]));
    await loading;
    expect(usePullRequestViewedStore.getState().viewed).toEqual({});
  });
});
