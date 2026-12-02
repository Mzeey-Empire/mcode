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
  usePullRequestCommitsStore,
} from "../pullRequestCommitsStore";

const HEAD = "a".repeat(40);

function transportFor(
  commits: PullRequestCommitTransport["commits"],
): PullRequestCommitTransport {
  return {
    commits,
    viewedFiles: vi.fn(),
    setFileViewed: vi.fn(),
  };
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

  it("remembers the picked commit per pull request and clears it back to All commits", () => {
    const store = usePullRequestCommitsStore.getState();
    store.select("pr-1", "f".repeat(40));
    expect(usePullRequestCommitsStore.getState().selected["pr-1"]).toBe("f".repeat(40));
    store.select("pr-1", null);
    expect(usePullRequestCommitsStore.getState().selected["pr-1"]).toBeNull();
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
