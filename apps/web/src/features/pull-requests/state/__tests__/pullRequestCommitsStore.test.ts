import type { PullRequestCommitsResult } from "@mcode/contracts/pull-requests";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PullRequestCommitTransport } from "@/transport/pull-request-commits";
import {
  createCommitsResult,
  createPullRequestCommit,
  FIXTURE_IDENTITY,
} from "../../__tests__/fixtures";
import {
  matchPullRequestCommits,
  PULL_REQUEST_COMMITS_MAX_LOADED,
  usePullRequestCommitsStore,
} from "../pullRequestCommitsStore";

const HEAD = "a".repeat(40);

function transportFor(
  commits: PullRequestCommitTransport["commits"],
): PullRequestCommitTransport {
  return {
    commits,
    sinceReview: vi.fn(),
    viewedFiles: vi.fn(),
    setFileViewed: vi.fn(),
  };
}

const BASELINE = { oid: "9".repeat(40), commitCount: 3, changedFiles: 2 };

function sinceTransport(sinceReview: PullRequestCommitTransport["sinceReview"]): PullRequestCommitTransport {
  return { ...transportFor(vi.fn()), sinceReview };
}

function activate(headOid = HEAD) {
  usePullRequestCommitsStore
    .getState()
    .activate({ viewerNodeId: "VIEWER_1", identity: FIXTURE_IDENTITY, headOid });
}

/** Pages of 30 newest first: page 1 holds commits 34..5, page 2 holds 4..1. */
function pagedCommits() {
  const newestFirst = Array.from({ length: 34 }, (_, i) => createPullRequestCommit(34 - i));
  return vi.fn(async (request: { cursor?: string }): Promise<PullRequestCommitsResult> =>
    request.cursor
      ? createCommitsResult(newestFirst.slice(30), null)
      : createCommitsResult(newestFirst.slice(0, 30), "cursor-2"),
  );
}

describe("pullRequestCommitsStore", () => {
  beforeEach(() => {
    usePullRequestCommitsStore.getState().reset();
  });

  it("loads a 34-commit pull request in two pages, newest first", async () => {
    const commits = pagedCommits();
    const transport = transportFor(commits);
    activate();
    await usePullRequestCommitsStore.getState().loadMore(transport);
    expect(usePullRequestCommitsStore.getState().commits).toHaveLength(30);
    expect(usePullRequestCommitsStore.getState().complete).toBe(false);
    await usePullRequestCommitsStore.getState().loadMore(transport);
    const state = usePullRequestCommitsStore.getState();
    expect(state.commits).toHaveLength(34);
    expect(state.commits[0]?.subject).toBe("Commit 34");
    expect(state.commits[33]?.subject).toBe("Commit 1");
    expect(state.complete).toBe(true);
    expect(commits).toHaveBeenCalledTimes(2);
  });

  describe("the in-memory bound", () => {
    const BOUND = PULL_REQUEST_COMMITS_MAX_LOADED;
    const newestFirst = (count: number) => Array.from({ length: count }, (_, i) => createPullRequestCommit(count - i));

    it("marks a list cut short by the bound as truncated, so a commit missing from it is not called gone", async () => {
      const transport = transportFor(vi.fn(async () => createCommitsResult(newestFirst(BOUND + 20), "more-on-github")));
      activate();
      await usePullRequestCommitsStore.getState().loadMore(transport);

      const state = usePullRequestCommitsStore.getState();
      expect(state.commits).toHaveLength(BOUND);
      expect(state).toMatchObject({ complete: true, truncated: true, nextCursor: null });
    });

    it("does not call a list truncated when it holds exactly the bound and GitHub has nothing older", async () => {
      const transport = transportFor(vi.fn(async () => createCommitsResult(newestFirst(BOUND), null)));
      activate();
      await usePullRequestCommitsStore.getState().loadMore(transport);

      expect(usePullRequestCommitsStore.getState()).toMatchObject({ complete: true, truncated: false });
    });

    it("settles a cursor GitHub repeats as a failed read that Retry can run again, never as a finished list", async () => {
      const commits = vi.fn(async (request: { cursor?: string }) =>
        createCommitsResult([createPullRequestCommit(request.cursor ? 1 : 2)], "same-cursor"),
      );
      activate();
      await usePullRequestCommitsStore.getState().loadAll(transportFor(commits));

      expect(usePullRequestCommitsStore.getState()).toMatchObject({
        status: "error",
        error: { code: "stale_cursor" },
        complete: false,
        truncated: false,
        nextCursor: "same-cursor",
        operationId: null,
      });
      expect(usePullRequestCommitsStore.getState().commits).toHaveLength(2);
      expect(commits).toHaveBeenCalledTimes(2);

      await usePullRequestCommitsStore.getState().loadMore(transportFor(commits));

      expect(commits).toHaveBeenCalledTimes(3);
      expect(usePullRequestCommitsStore.getState()).toMatchObject({ status: "error", complete: false });
    });

    it("settles a cursor that comes back after another page as the same failed read, so a picked commit stops asking", async () => {
      // Pages answer first -> A -> B -> A. The picked commit is on none of them, so the Code tab's auto-loader keeps
      // asking for the next page while one is offered and no read has failed.
      const nextAfter: Record<string, string> = { first: "A", A: "B", B: "A" };
      const commits = vi.fn(async (request: { cursor?: string }) => {
        const page = request.cursor ?? "first";
        return createCommitsResult([createPullRequestCommit(10 - commits.mock.calls.length)], nextAfter[page] ?? null);
      });
      const transport = transportFor(commits);
      activate();

      const REQUEST_CAP = 10;
      const store = usePullRequestCommitsStore;
      await store.getState().loadMore(transport);
      while (commits.mock.calls.length < REQUEST_CAP && store.getState().status !== "error" && store.getState().nextCursor) {
        await store.getState().loadMore(transport);
      }

      expect(commits).toHaveBeenCalledTimes(3);
      expect(store.getState()).toMatchObject({
        status: "error",
        error: { code: "stale_cursor" },
        complete: false,
        truncated: false,
        operationId: null,
      });
      expect(store.getState().commits).toHaveLength(3);

      await store.getState().loadMore(transport);
      expect(commits).toHaveBeenCalledTimes(4);
      expect(store.getState()).toMatchObject({ status: "error", error: { code: "stale_cursor" }, complete: false });
    });

    it("forgets the cursors it has read when the pull request's head changes", async () => {
      const commits = vi.fn(async (request: { cursor?: string; headOid: string }) =>
        createCommitsResult([createPullRequestCommit(request.cursor ? 1 : 2)], request.cursor ? null : "A", request.headOid),
      );
      const transport = transportFor(commits);
      activate();
      await usePullRequestCommitsStore.getState().loadAll(transport);
      activate("c".repeat(40));
      await usePullRequestCommitsStore.getState().loadAll(transport);

      expect(usePullRequestCommitsStore.getState()).toMatchObject({ status: "ready", complete: true, error: null });
    });
  });

  it("loadAll pulls every remaining page so a search covers the whole list", async () => {
    const commits = pagedCommits();
    activate();
    await usePullRequestCommitsStore.getState().loadAll(transportFor(commits));
    expect(usePullRequestCommitsStore.getState().commits).toHaveLength(34);
    expect(commits).toHaveBeenCalledTimes(2);
  });

  it("does not paint a page that arrives after the head changed", async () => {
    let release: (result: PullRequestCommitsResult) => void = () => undefined;
    const slow = transportFor(
      () => new Promise<PullRequestCommitsResult>((resolve) => (release = resolve)),
    );
    activate();
    const loading = usePullRequestCommitsStore.getState().loadMore(slow);
    activate("c".repeat(40));
    release(createCommitsResult([createPullRequestCommit(1)], null, HEAD));
    await loading;
    expect(usePullRequestCommitsStore.getState().commits).toEqual([]);
    expect(usePullRequestCommitsStore.getState().scope?.headOid).toBe("c".repeat(40));
  });

  it("rejects a page for a different head instead of painting it", async () => {
    activate();
    await usePullRequestCommitsStore
      .getState()
      .loadMore(
        transportFor(async () =>
          createCommitsResult([createPullRequestCommit(1)], null, "d".repeat(40)),
        ),
      );
    const state = usePullRequestCommitsStore.getState();
    expect(state.commits).toEqual([]);
    expect(state.status).toBe("error");
    expect(state.error?.code).toBe("conflict");
  });

  it("keeps the loaded commits and offers a retry after a failed page", async () => {
    const newestFirst = Array.from({ length: 31 }, (_, i) => createPullRequestCommit(31 - i));
    const commits = vi
      .fn<PullRequestCommitTransport["commits"]>()
      .mockResolvedValueOnce(createCommitsResult(newestFirst.slice(0, 30), "cursor-2"))
      .mockResolvedValueOnce({ ok: false, error: { code: "remote_unavailable", message: "down" } })
      .mockResolvedValueOnce(createCommitsResult(newestFirst.slice(30), null));
    const transport = transportFor(commits);
    activate();
    await usePullRequestCommitsStore.getState().loadMore(transport);
    await usePullRequestCommitsStore.getState().loadMore(transport);
    expect(usePullRequestCommitsStore.getState().status).toBe("error");
    expect(usePullRequestCommitsStore.getState().commits).toHaveLength(30);
    await usePullRequestCommitsStore.getState().loadMore(transport);
    expect(usePullRequestCommitsStore.getState().commits).toHaveLength(31);
    expect(usePullRequestCommitsStore.getState().status).toBe("ready");
  });

  it("remembers the picked comparison per pull request and clears it back to All commits", () => {
    const store = usePullRequestCommitsStore.getState();
    store.select("pr-1", "f".repeat(40));
    expect(usePullRequestCommitsStore.getState().selected["pr-1"]).toEqual({ kind: "commit", oid: "f".repeat(40) });
    store.selectSinceReview("pr-1");
    expect(usePullRequestCommitsStore.getState().selected["pr-1"]).toEqual({ kind: "since_review" });
    store.select("pr-1", null);
    expect(usePullRequestCommitsStore.getState().selected["pr-1"]).toBeUndefined();
  });

  describe("Since your last review", () => {
    it("offers the baseline GitHub reports for the head the list points at", async () => {
      const sinceReview = vi.fn(async () => ({ ok: true as const, headOid: HEAD, baseline: BASELINE }));
      activate();
      await usePullRequestCommitsStore.getState().loadSinceReview(sinceTransport(sinceReview));

      expect(usePullRequestCommitsStore.getState().sinceReview).toEqual({ status: "available", baseline: BASELINE });
      expect(sinceReview).toHaveBeenCalledWith(expect.objectContaining({ headOid: HEAD, identity: FIXTURE_IDENTITY }));
    });

    it("reads once per head, and again for a new head", async () => {
      const sinceReview = vi.fn<PullRequestCommitTransport["sinceReview"]>(async () => ({
        ok: true,
        headOid: HEAD,
        baseline: null,
      }));
      const transport = sinceTransport(sinceReview);
      activate();
      await usePullRequestCommitsStore.getState().loadSinceReview(transport);
      await usePullRequestCommitsStore.getState().loadSinceReview(transport);
      expect(sinceReview).toHaveBeenCalledTimes(1);

      activate("c".repeat(40));
      sinceReview.mockResolvedValueOnce({ ok: true as const, headOid: "c".repeat(40), baseline: BASELINE });
      await usePullRequestCommitsStore.getState().loadSinceReview(transport);
      expect(sinceReview).toHaveBeenCalledTimes(2);
      expect(usePullRequestCommitsStore.getState().sinceReview).toEqual({ status: "available", baseline: BASELINE });
    });

    it("never paints a baseline that arrives after the head changed", async () => {
      let release: (result: Awaited<ReturnType<PullRequestCommitTransport["sinceReview"]>>) => void = () => undefined;
      const slow = sinceTransport(() => new Promise((resolve) => (release = resolve)));
      activate();
      const loading = usePullRequestCommitsStore.getState().loadSinceReview(slow);
      activate("c".repeat(40));
      release({ ok: true, headOid: HEAD, baseline: BASELINE });
      await loading;

      expect(usePullRequestCommitsStore.getState().sinceReview).toEqual({ status: "idle" });
    });

    it.each([
      ["a failed read", async () => ({ ok: false as const, error: { code: "remote_unavailable" as const, message: "down" } }), "down"],
      ["a read for another head", async () => ({ ok: true as const, headOid: "d".repeat(40), baseline: BASELINE }), "The pull request changed while its review baseline was loading."],
      ["a transport that throws", async () => { throw new Error("socket closed"); }, "socket closed"],
    ])("reports an error, not an empty answer, after %s", async (_name, answer, message) => {
      activate();
      await usePullRequestCommitsStore.getState().loadSinceReview(sinceTransport(answer));

      expect(usePullRequestCommitsStore.getState().sinceReview).toMatchObject({ status: "error", error: { message } });
    });

    it("keeps GitHub's answer that nothing is left to review apart from a failed read", async () => {
      activate();
      await usePullRequestCommitsStore
        .getState()
        .loadSinceReview(sinceTransport(async () => ({ ok: true as const, headOid: HEAD, baseline: null })));

      expect(usePullRequestCommitsStore.getState().sinceReview).toEqual({ status: "none" });
    });

    it("reads again after a failed read, and not after an answer", async () => {
      const sinceReview = vi.fn<PullRequestCommitTransport["sinceReview"]>(async () => ({
        ok: false,
        error: { code: "remote_unavailable", message: "down" },
      }));
      const transport = sinceTransport(sinceReview);
      activate();
      await usePullRequestCommitsStore.getState().loadSinceReview(transport);
      sinceReview.mockResolvedValueOnce({ ok: true, headOid: HEAD, baseline: BASELINE });
      await usePullRequestCommitsStore.getState().loadSinceReview(transport);
      await usePullRequestCommitsStore.getState().loadSinceReview(transport);

      expect(sinceReview).toHaveBeenCalledTimes(2);
      expect(usePullRequestCommitsStore.getState().sinceReview).toEqual({ status: "available", baseline: BASELINE });
    });
  });
});

describe("matchPullRequestCommits", () => {
  const commits = [
    createPullRequestCommit(255, { subject: "Fix the Picker" }),
    createPullRequestCommit(16, { subject: "Add tree" }),
  ];

  it("matches the subject case-insensitively", () => {
    expect(matchPullRequestCommits(commits, "picker").map((c) => c.subject)).toEqual(["Fix the Picker"]);
  });

  it("matches a SHA prefix, not a SHA fragment", () => {
    const [first] = commits;
    expect(matchPullRequestCommits(commits, first.abbreviatedOid.slice(0, 4))).toHaveLength(1);
    expect(matchPullRequestCommits(commits, first.abbreviatedOid.slice(1, 5))).toHaveLength(0);
  });

  it("returns everything for a blank query and nothing when no commit matches", () => {
    expect(matchPullRequestCommits(commits, "  ")).toHaveLength(2);
    expect(matchPullRequestCommits(commits, "zzz")).toEqual([]);
  });
});
