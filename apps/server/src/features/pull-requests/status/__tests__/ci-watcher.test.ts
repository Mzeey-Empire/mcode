import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { PullRequestWatchSnapshot } from "../../github/github-service.js";
import type { ChecksStatus } from "@mcode/contracts/github";
import { createMockThread, createMockThreadPullRequest } from "@mcode/contracts/testing";

vi.mock("@mcode/shared", () => ({
  getMcodeDir: () => "/mock/mcode",
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { CiWatcherService, type PullRequestStateChange } from "../ci-watcher.js";
import type { WatchChange } from "../pull-request-changes.js";

function link(number: number) {
  return { repository: "o/r", linkVersion: `g${number}` };
}

function versioned(number: number) {
  return createMockThreadPullRequest({ number, state: "open", repository: "o/r", linkVersion: `g${number}` });
}

function makeChecks(aggregate: ChecksStatus["aggregate"]): ChecksStatus {
  return { aggregate, runs: [], fetchedAt: Date.now() };
}

describe("CiWatcherService", () => {
  it("waits sixty seconds between completed durable batches and includes passive links", async () => {
    const durable = vi.fn(async (_entries: readonly { prNumber: number }[]) => {});
    const service = new CiWatcherService(mockGithubService, () => {}, undefined, undefined, durable);
    try {
      service.watch("t", 42, "/fixture", link(42), { skipInitialFetch: true });
      service.watch("t", 43, "/fixture", link(43), { skipInitialFetch: true });
      service.refresh("t", 42, "g42", makeChecks("pending"));
      await service.bump("t");
      await vi.advanceTimersByTimeAsync(45_000);
      expect(durable).toHaveBeenCalledTimes(1);
      expect(durable.mock.calls[0]?.[0].map((entry) => entry.prNumber).sort()).toEqual([42, 43]);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(durable).toHaveBeenCalledTimes(2);
    } finally { await service.dispose(); }
  });
  it("keeps snapshots flowing while one durable batch stalls and limits watches to once a minute", async () => {
    const snapshots = vi.fn(async () => [{ threadId: "t", prNumber: 42, state: "open" as const, title: "PR", url: "https://github.com/o/r/pull/42", checks: makeChecks("pending") }]);
    let finish = () => {};
    const durable = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const service = new CiWatcherService({ getPullRequestWatchSnapshots: snapshots, cancelForRepoPath: async () => {}, cancelAllInFlight: async () => {} }, () => {}, undefined, undefined, durable);
    try {
      service.watch("t", 42, "/fixture", link(42), { skipInitialFetch: true });
      await service.bump("t");
      expect(service.checksForThread("t")[0]?.checks.aggregate).toBe("pending");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(durable).toHaveBeenCalledTimes(1);
      expect(snapshots.mock.calls.length).toBeGreaterThan(1);
      finish();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(durable).toHaveBeenCalledTimes(2);
      finish();
    } finally { await service.dispose(); }
  });
  let watcher: CiWatcherService;
  let mockGithubService: {
    readChecks: ReturnType<typeof vi.fn<() => Promise<ChecksStatus>>>;
    getPullRequestWatchSnapshots: ReturnType<typeof vi.fn<(targets: Array<{ threadId: string; prNumber: number }>) => Promise<PullRequestWatchSnapshot[]>>>;
    cancelForRepoPath: ReturnType<typeof vi.fn<(repoPath: string) => Promise<void>>>;
    cancelAllInFlight: ReturnType<typeof vi.fn<() => Promise<void>>>;
  };
  let mockBroadcast: ReturnType<typeof vi.fn<(channel: string, data: unknown) => void>>;
  let mockPullRequestStateChange: ReturnType<typeof vi.fn<(change: PullRequestStateChange) => boolean | void | Promise<boolean | void>>>;

  beforeEach(() => {
    vi.useFakeTimers();
    mockGithubService = {
      readChecks: vi.fn(),
      getPullRequestWatchSnapshots: vi.fn(),
      cancelForRepoPath: vi.fn().mockResolvedValue(undefined),
      cancelAllInFlight: vi.fn().mockResolvedValue(undefined),
    };
    // Default: return no_checks so watch() immediate fetch resolves without side effects.
    mockGithubService.readChecks.mockResolvedValue(makeChecks("no_checks"));
    mockGithubService.getPullRequestWatchSnapshots.mockImplementation(
      async (targets: Array<{ threadId: string; prNumber: number }>) => Promise.all(
        targets.map(async (target) => ({
          ...target,
          state: "open",
          title: "Feature",
          url: `https://github.com/o/r/pull/${target.prNumber}`,
          checks: await mockGithubService.readChecks(),
        })),
      ),
    );
    mockBroadcast = vi.fn<(channel: string, data: unknown) => void>();
    mockPullRequestStateChange = vi.fn<(change: PullRequestStateChange) => boolean | void | Promise<boolean | void>>();
    watcher = new CiWatcherService(
      mockGithubService,
      mockBroadcast,
      mockPullRequestStateChange,
    );
  });

  afterEach(async () => {
    await watcher.dispose();
    vi.useRealTimers();
  });

  it("keeps a replacement watch when a merged state update is in flight", async () => {
    let finishUpdate = (_current: boolean) => {};
    let startedUpdate = () => {};
    const started = new Promise<void>((resolve) => { startedUpdate = resolve; });
    mockPullRequestStateChange.mockImplementationOnce(() => {
      startedUpdate();
      return new Promise<boolean>((resolve) => { finishUpdate = resolve; });
    });
    mockGithubService.getPullRequestWatchSnapshots.mockResolvedValueOnce([{
      threadId: "t1", prNumber: 42, state: "merged", title: "Feature",
      url: "https://github.com/o/r/pull/42", checks: makeChecks("passing"),
    }]);
    watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });
    const polling = watcher.bump("t1");
    await started;
    watcher.watch("t1", 42, "/repo", { repository: "o/r", linkVersion: "replacement" }, { skipInitialFetch: true });
    finishUpdate(true);
    await polling;

    expect(watcher.getEntry("t1", 42)?.linkVersion).toBe("replacement");
    expect(watcher.getEntry("t1", 42)?.cache).toBeNull();
  });

  it("reports a merged change when the committed state update removes its watch", async () => {
    const changed = vi.fn<(changes: WatchChange[]) => void>();
    await watcher.dispose();
    watcher = new CiWatcherService(mockGithubService, mockBroadcast, mockPullRequestStateChange, undefined, undefined, changed);
    watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });
    await watcher.bump("t1");
    mockPullRequestStateChange.mockImplementationOnce(() => {
      watcher.unwatch("t1", 42);
      return true;
    });
    mockGithubService.getPullRequestWatchSnapshots.mockResolvedValueOnce([{
      threadId: "t1", prNumber: 42, state: "merged", title: "Feature",
      url: "https://github.com/o/r/pull/42", checks: makeChecks("no_checks"),
    }]);
    await watcher.bump("t1");

    expect(watcher.isWatching("t1", 42)).toBe(false);
    expect(changed.mock.calls).toEqual([[[{ repository: "o/r", number: 42, changed: ["detail", "timeline"] }]]]);
  });

  it.each([
    { label: "checks", state: "open", title: "Feature", checks: "passing", lanes: ["checks", "detail"] },
    { label: "state", state: "draft", title: "Feature", checks: "no_checks", lanes: ["detail", "timeline"] },
    { label: "title", state: "open", title: "Renamed", checks: "no_checks", lanes: ["detail", "timeline"] },
    { label: "unchanged", state: "open", title: "Feature", checks: "no_checks", lanes: [] },
  ] satisfies Array<{ label: string; state: PullRequestWatchSnapshot["state"]; title: string; checks: ChecksStatus["aggregate"]; lanes: WatchChange["changed"] }>) (
    "reports the expected lanes for a $label snapshot",
    async ({ state, title, checks, lanes }) => {
      const changed = vi.fn<(changes: WatchChange[]) => void>();
      await watcher.dispose();
      watcher = new CiWatcherService(mockGithubService, mockBroadcast, mockPullRequestStateChange, undefined, undefined, changed);
      watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });
      await watcher.bump("t1");
      mockGithubService.getPullRequestWatchSnapshots.mockResolvedValueOnce([{
        threadId: "t1", prNumber: 42, state, title,
        url: "https://github.com/o/r/pull/42", checks: makeChecks(checks),
      }]);
      await watcher.bump("t1");

      expect(changed.mock.calls).toEqual(lanes.length === 0 ? [] : [[[{ repository: "o/r", number: 42, changed: lanes }]]]);
    },
  );

  it("watch() adds entry and starts passive timer", () => {
    watcher.watch("t1", 42, "/repo", link(42));
    expect(watcher.isWatching("t1")).toBe(true);
  });

  it("unwatch() removes entry", () => {
    watcher.watch("t1", 42, "/repo", link(42));
    watcher.unwatch("t1");
    expect(watcher.isWatching("t1")).toBe(false);
  });

  it("teardownThread() removes the entry and cancels the repository's in-flight GitHub reads", async () => {
    watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });

    await watcher.teardownThread("t1");

    expect(watcher.isWatching("t1")).toBe(false);
    expect(mockGithubService.cancelForRepoPath).toHaveBeenCalledWith("/repo");
  });

  it("dispose() cancels all in-flight GitHub CLI processes", async () => {
    await watcher.dispose();

    expect(mockGithubService.cancelAllInFlight).toHaveBeenCalled();
  });

  it("unwatch() clears post-push bump timers before they fetch checks", async () => {
    watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });
    mockGithubService.readChecks.mockClear();

    watcher.scheduleBumpAfterPush("t1");
    watcher.unwatch("t1");
    await vi.advanceTimersByTimeAsync(25_000);

    expect(mockGithubService.readChecks).not.toHaveBeenCalled();
  });

  it("dispose() clears post-push bump timers before they fetch checks", async () => {
    watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });
    mockGithubService.readChecks.mockClear();

    watcher.scheduleBumpAfterPush("t1");
    await watcher.dispose();
    await vi.advanceTimersByTimeAsync(25_000);

    expect(mockGithubService.readChecks).not.toHaveBeenCalled();
  });

  it("broadcasts when check state changes on tick", async () => {
    const pending = makeChecks("pending");
    mockGithubService.readChecks.mockResolvedValue(pending);
    // skipInitialFetch so the assertion exercises the scheduled passive tick, not the eager fetch.
    watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });

    await vi.advanceTimersByTimeAsync(30_000);

    expect(mockBroadcast).toHaveBeenCalledWith("thread.checksUpdated", {
      threadId: "t1",
      prNumber: 42,
      linkVersion: "g42",
      checks: pending,
    });
  });

  it("polls two watched pull requests through one batch call", async () => {
    watcher.watch("t1", 41, "/repo", link(41), { skipInitialFetch: true });
    watcher.watch("t2", 42, "/repo", link(42), { skipInitialFetch: true });

    await vi.advanceTimersByTimeAsync(20_000);

    expect(mockGithubService.getPullRequestWatchSnapshots).toHaveBeenCalledTimes(1);
    expect(mockGithubService.getPullRequestWatchSnapshots).toHaveBeenCalledWith([
      { threadId: "t1", prNumber: 41, repoPath: "/repo", repository: "o/r" },
      { threadId: "t2", prNumber: 42, repoPath: "/repo", repository: "o/r" },
    ]);
  });

  it("polls two PRs on one thread and keeps the second watched when the first merges", async () => {
    const first = { threadId: "t1", prNumber: 41, state: "open", title: "First", url: "https://github.com/o/r/pull/41", checks: makeChecks("passing") } satisfies PullRequestWatchSnapshot;
    const second = { threadId: "t1", prNumber: 42, state: "draft", title: "Second", url: "https://github.com/o/r/pull/42", checks: makeChecks("failing") } satisfies PullRequestWatchSnapshot;
    mockGithubService.getPullRequestWatchSnapshots.mockResolvedValueOnce([first, second]);
    watcher.watch("t1", 41, "/repo", link(41), { skipInitialFetch: true });
    watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(watcher.getEntry("t1", 41)?.cache).toEqual(first.checks);
    expect(watcher.getEntry("t1", 42)?.cache).toEqual(second.checks);
    expect(mockGithubService.getPullRequestWatchSnapshots).toHaveBeenLastCalledWith([
      { threadId: "t1", prNumber: 41, repoPath: "/repo", repository: "o/r" },
      { threadId: "t1", prNumber: 42, repoPath: "/repo", repository: "o/r" },
    ]);
    const retained = watcher.getEntry("t1", 42);
    watcher.setWatchSet("t1", [41, 42], "/repo", [versioned(41), versioned(42)]);
    expect(watcher.getEntry("t1", 42)).toBe(retained);
    mockGithubService.getPullRequestWatchSnapshots.mockResolvedValueOnce([{ ...first, state: "merged" }, second]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(watcher.getEntry("t1", 41)).toBeNull();
    expect(watcher.getEntry("t1", 42)?.cache).toEqual(second.checks);
    expect(watcher.isWatching("t1", 42)).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mockGithubService.getPullRequestWatchSnapshots).toHaveBeenLastCalledWith([
      { threadId: "t1", prNumber: 42, repoPath: "/repo", repository: "o/r" },
    ]);
  });

  it("seeds repaired unresolved links along with open and draft PRs, excluding terminal links", async () => {
    await watcher.seed([createMockThread({ id: "t1", branch: "feature", pull_requests: [
      versioned(1),
      { ...versioned(2), state: "draft" },
      { ...versioned(3), state: "merged" },
      { ...versioned(4), state: "unresolved" },
    ] })], new Map([["ws", "/repo"]]), () => "ws");
    expect(watcher.getEntry("t1", 1)?.cache?.aggregate).toBe("no_checks");
    expect(watcher.getEntry("t1", 2)?.cache?.aggregate).toBe("no_checks");
    expect(watcher.getEntry("t1", 3)).toBeNull();
    expect(watcher.getEntry("t1", 4)?.snapshot?.state).toBe("open");
    expect(mockPullRequestStateChange).toHaveBeenCalledWith(expect.objectContaining({ prNumber: 4, state: "open", linkVersion: "g4" }));
  });

  it("stops polling and publishes a merged pull request state", async () => {
    mockGithubService.getPullRequestWatchSnapshots.mockResolvedValue([{
      threadId: "t1",
      prNumber: 41,
      state: "merged",
      title: "Feature",
      url: "https://github.com/o/r/pull/41",
      checks: makeChecks("passing"),
    }]);
    watcher.watch("t1", 41, "/repo", link(41), { skipInitialFetch: true });

    await vi.advanceTimersByTimeAsync(20_000);

    expect(watcher.isWatching("t1")).toBe(false);
    expect(mockPullRequestStateChange).toHaveBeenCalledWith({
      threadId: "t1",
      prNumber: 41,
      state: "merged",
      title: "Feature",
      url: "https://github.com/o/r/pull/41",
      linkVersion: "g41",
    });
  });

  it("ignores a stale snapshot after the thread is relinked", async () => {
    mockGithubService.getPullRequestWatchSnapshots.mockResolvedValue([{
      threadId: "t1",
      prNumber: 41,
      state: "merged",
      title: "Feature",
      url: "https://github.com/o/r/pull/41",
      checks: makeChecks("passing"),
    }]);
    watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });

    await vi.advanceTimersByTimeAsync(20_000);

    expect(watcher.isWatching("t1")).toBe(true);
    expect(mockPullRequestStateChange).not.toHaveBeenCalled();
  });

  it("keeps polling a terminal pull request when persisting its state fails", async () => {
    mockGithubService.getPullRequestWatchSnapshots.mockResolvedValue([{
      threadId: "t1",
      prNumber: 41,
      state: "closed",
      title: "Feature",
      url: "https://github.com/o/r/pull/41",
      checks: makeChecks("no_checks"),
    }]);
    mockPullRequestStateChange.mockImplementation(() => {
      throw new Error("database unavailable");
    });
    watcher.watch("t1", 41, "/repo", link(41), { skipInitialFetch: true });

    await vi.advanceTimersByTimeAsync(20_000);

    expect(watcher.isWatching("t1")).toBe(true);
  });

  it("retries a terminal PR after an asynchronous persistence failure", async () => {
    mockGithubService.getPullRequestWatchSnapshots.mockResolvedValue([{
      threadId: "t1", prNumber: 41, state: "merged", title: "Feature",
      url: "https://github.com/o/r/pull/41", checks: makeChecks("passing"),
    }]);
    mockPullRequestStateChange.mockImplementationOnce(async () => { throw new Error("commit failed"); });
    watcher.watch("t1", 41, "/repo", link(41), { skipInitialFetch: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(watcher.isWatching("t1", 41)).toBe(true);
    expect(watcher.getEntry("t1", 41)?.cache).toBeNull();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(watcher.isWatching("t1", 41)).toBe(false);
  });

  it("does NOT broadcast when state is unchanged", async () => {
    const passing = makeChecks("passing");
    mockGithubService.readChecks.mockResolvedValue(passing);
    watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });

    await vi.advanceTimersByTimeAsync(30_000);
    mockBroadcast.mockClear();

    // Same state on second tick — no change, no broadcast.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mockBroadcast).not.toHaveBeenCalled();
  });

  it("promotes to active set when checks are pending", async () => {
    const pending = makeChecks("pending");
    mockGithubService.readChecks.mockResolvedValue(pending);
    watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });

    // Passive tick promotes to active when aggregate is pending.
    await vi.advanceTimersByTimeAsync(30_000);

    // Active set ticks at 15s
    mockBroadcast.mockClear();
    const passing = makeChecks("passing");
    mockGithubService.readChecks.mockResolvedValue(passing);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(mockBroadcast).toHaveBeenCalledWith("thread.checksUpdated", {
      threadId: "t1",
      prNumber: 42,
      linkVersion: "g42",
      checks: passing,
    });
  });

  it("refresh() does not broadcast when state is unchanged", () => {
    const passing = makeChecks("passing");
    watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });
    // First call: cache is null → always broadcasts.
    watcher.refresh("t1", 42, "g42", passing);
    mockBroadcast.mockClear();
    // Second call with identical aggregate — no change, no broadcast.
    watcher.refresh("t1", 42, "g42", makeChecks("passing"));
    expect(mockBroadcast).not.toHaveBeenCalled();
  });

  it("refresh() broadcasts when aggregate changes", () => {
    watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });
    watcher.refresh("t1", 42, "g42", makeChecks("passing"));
    mockBroadcast.mockClear();
    const failing = makeChecks("failing");
    watcher.refresh("t1", 42, "g42", failing);
    expect(mockBroadcast).toHaveBeenCalledWith("thread.checksUpdated", {
      threadId: "t1",
      prNumber: 42,
      linkVersion: "g42",
      checks: failing,
    });
  });

  it("getEntry returns cached status", async () => {
    const passing = makeChecks("passing");
    mockGithubService.readChecks.mockResolvedValue(passing);
    watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });

    await vi.advanceTimersByTimeAsync(30_000);

    const entry = watcher.getEntry("t1", 42);
    expect(entry).not.toBeNull();
    expect(entry!.prNumber).toBe(42);
    expect(entry!.cache).toEqual(passing);
  });

  describe("getFreshCache", () => {
    it("returns null when no entry exists", () => {
      expect(watcher.getFreshCache("missing", 42, "g42", 15_000)).toBeNull();
    });

    it("returns null when entry exists but cache is null", () => {
      watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });
      expect(watcher.getFreshCache("t1", 42, "g42", 15_000)).toBeNull();
    });

    it("returns cached status when fetchedAt is within maxAgeMs", () => {
      const fresh: ChecksStatus = {
        aggregate: "passing",
        runs: [],
        fetchedAt: Date.now() - 5_000, // 5s old
      };
      watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });
      watcher.refresh("t1", 42, "g42", fresh);
      expect(watcher.getFreshCache("t1", 42, "g42", 15_000)).toEqual(fresh);
    });

    it("returns null when fetchedAt is older than maxAgeMs", () => {
      const stale: ChecksStatus = {
        aggregate: "passing",
        runs: [],
        fetchedAt: Date.now() - 20_000, // 20s old
      };
      watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });
      watcher.refresh("t1", 42, "g42", stale);
      expect(watcher.getFreshCache("t1", 42, "g42", 15_000)).toBeNull();
    });

    it("treats exact boundary (maxAgeMs) as fresh", () => {
      const boundary: ChecksStatus = {
        aggregate: "passing",
        runs: [],
        fetchedAt: Date.now() - 15_000,
      };
      watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });
      watcher.refresh("t1", 42, "g42", boundary);
      expect(watcher.getFreshCache("t1", 42, "g42", 15_000)).toEqual(boundary);
    });
  });

  it("getFreshCache does not mutate state or broadcast", async () => {
    const passing = makeChecks("passing");
    watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });
    watcher.refresh("t1", 42, "g42", passing);
    mockBroadcast.mockClear();

    // Repeated reads must not cause broadcasts or move the entry between sets.
    watcher.getFreshCache("t1", 42, "g42", 15_000);
    watcher.getFreshCache("t1", 42, "g42", 15_000);

    expect(mockBroadcast).not.toHaveBeenCalled();
    expect(watcher.isWatching("t1")).toBe(true);
  });

  describe("per-link generation fencing", () => {
    function snapshotFor(prNumber: number, checks: ChecksStatus): PullRequestWatchSnapshot {
      return { threadId: "t1", prNumber, state: "open", title: "Feature", url: `https://github.com/o/r/pull/${prNumber}`, checks };
    }

    it("publishes every link's checks stamped with the generation the entry was read for", async () => {
      const failing = makeChecks("failing");
      const passing = makeChecks("passing");
      mockGithubService.getPullRequestWatchSnapshots.mockResolvedValue([snapshotFor(41, failing), snapshotFor(42, passing)]);
      watcher.watch("t1", 41, "/repo", link(41), { skipInitialFetch: true });
      watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });

      await vi.advanceTimersByTimeAsync(20_000);

      expect(mockBroadcast).toHaveBeenCalledWith("thread.checksUpdated", { threadId: "t1", prNumber: 41, linkVersion: "g41", checks: failing });
      expect(mockBroadcast).toHaveBeenCalledWith("thread.checksUpdated", { threadId: "t1", prNumber: 42, linkVersion: "g42", checks: passing });
    });

    it("drops a read whose generation the funnel reports as replaced", async () => {
      mockGithubService.getPullRequestWatchSnapshots.mockResolvedValue([snapshotFor(41, makeChecks("failing"))]);
      mockPullRequestStateChange.mockResolvedValue(false);
      watcher.watch("t1", 41, "/repo", link(41), { skipInitialFetch: true });

      await vi.advanceTimersByTimeAsync(20_000);

      expect(mockBroadcast).not.toHaveBeenCalled();
      expect(watcher.getEntry("t1", 41)?.cache).toBeNull();
    });

    it("drops a read that was in flight when the same number was relinked under a new generation", async () => {
      let finishRead!: (snapshots: PullRequestWatchSnapshot[]) => void;
      mockGithubService.getPullRequestWatchSnapshots.mockReturnValue(new Promise((resolve) => { finishRead = resolve; }));
      watcher.watch("t1", 41, "/repo", { repository: "o/r", linkVersion: "old" }, { skipInitialFetch: true });
      await vi.advanceTimersByTimeAsync(20_000);

      watcher.setWatchSet("t1", [41], "/repo", [createMockThreadPullRequest({ number: 41, state: "open", repository: "o/r", linkVersion: "new" })]);
      mockGithubService.getPullRequestWatchSnapshots.mockResolvedValue([]);
      finishRead([snapshotFor(41, makeChecks("failing"))]);
      await vi.advanceTimersByTimeAsync(0);

      expect(mockBroadcast).not.toHaveBeenCalled();
      expect(watcher.getEntry("t1", 41)?.linkVersion).toBe("new");
      expect(watcher.getEntry("t1", 41)?.cache).toBeNull();
    });

    it("refuses checks stamped with a generation the entry no longer holds", () => {
      watcher.watch("t1", 41, "/repo", { repository: "o/r", linkVersion: "new" }, { skipInitialFetch: true });

      watcher.refresh("t1", 41, "old", makeChecks("failing"));

      expect(mockBroadcast).not.toHaveBeenCalled();
      expect(watcher.getEntry("t1", 41)?.cache).toBeNull();
    });

    it("reads nothing for a link with no generation, then reads under the generation the repair assigns", async () => {
      let repaired = false;
      const readBeforeRepair = vi.fn();
      mockGithubService.getPullRequestWatchSnapshots.mockImplementation(async () => {
        if (!repaired) readBeforeRepair();
        return [snapshotFor(41, makeChecks("passing"))];
      });
      const repairing = new CiWatcherService(mockGithubService, mockBroadcast, mockPullRequestStateChange, async (threadId) => {
        repaired = true;
        repairing.setWatchSet(threadId, [41], "/repo", [createMockThreadPullRequest({ number: 41, state: "open", repository: "o/r", linkVersion: "g41" })]);
      });
      repairing.setWatchSet("t1", [41], "/repo", [createMockThreadPullRequest({ number: 41, state: "open", repository: null, linkVersion: null })]);

      await vi.advanceTimersByTimeAsync(20_000);

      expect(readBeforeRepair).not.toHaveBeenCalled();
      expect(mockBroadcast).toHaveBeenCalledWith("thread.checksUpdated", expect.objectContaining({ prNumber: 41, linkVersion: "g41" }));
      await repairing.dispose();
    });

    it("never reads a link whose generation is still null", async () => {
      watcher.setWatchSet("t1", [41], "/repo", [createMockThreadPullRequest({ number: 41, state: "open", repository: "o/r", linkVersion: null })]);

      await vi.advanceTimersByTimeAsync(60_000);

      expect(watcher.isWatching("t1", 41)).toBe(true);
      expect(mockGithubService.getPullRequestWatchSnapshots).not.toHaveBeenCalled();
      expect(mockBroadcast).not.toHaveBeenCalled();
    });
  });

  describe("checks across a checkout change", () => {
    it("keeps a link's entry and cache when the watch set is re-applied after the thread's branch changed", async () => {
      mockGithubService.getPullRequestWatchSnapshots.mockResolvedValue([
        { threadId: "t1", prNumber: 41, state: "open", title: "Feature", url: "https://github.com/o/r/pull/41", checks: makeChecks("failing") },
      ]);
      watcher.setWatchSet("t1", [41], "/repo", [versioned(41)]);
      await vi.advanceTimersByTimeAsync(0);
      const entry = watcher.getEntry("t1", 41);
      expect(entry?.cache?.aggregate).toBe("failing");

      // The branch is no longer an input: the same links under the same generations change nothing.
      watcher.setWatchSet("t1", [41], "/repo", [versioned(41)]);

      expect(watcher.getEntry("t1", 41)).toBe(entry);
      expect(watcher.getEntry("t1", 41)?.cache?.aggregate).toBe("failing");
    });
  });

  describe("checksForThread", () => {
    it("returns the cached checks of every link, each with its generation, without a new push", async () => {
      const first = makeChecks("failing");
      const second = makeChecks("passing");
      mockGithubService.getPullRequestWatchSnapshots.mockResolvedValue([
        { threadId: "t1", prNumber: 41, state: "open", title: "A", url: "https://github.com/o/r/pull/41", checks: first },
        { threadId: "t1", prNumber: 42, state: "open", title: "B", url: "https://github.com/o/r/pull/42", checks: second },
      ]);
      watcher.watch("t1", 41, "/repo", link(41), { skipInitialFetch: true });
      watcher.watch("t1", 42, "/repo", link(42), { skipInitialFetch: true });
      watcher.watch("t2", 43, "/repo", link(43), { skipInitialFetch: true });
      await vi.advanceTimersByTimeAsync(20_000);
      mockBroadcast.mockClear();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(mockBroadcast).not.toHaveBeenCalled();

      expect(watcher.checksForThread("t1")).toEqual([
        { prNumber: 41, linkVersion: "g41", checks: first },
        { prNumber: 42, linkVersion: "g42", checks: second },
      ]);
    });
  });
});
