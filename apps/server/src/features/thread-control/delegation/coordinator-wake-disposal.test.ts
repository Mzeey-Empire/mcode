import "reflect-metadata";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockPullRequestObservation } from "@mcode/contracts/testing";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { PullRequestLinkFunnel, readLinks } from "../../pull-requests/links/pull-request-link-funnel.js";
import { PullRequestWakeService } from "../../pull-requests/status/pull-request-wake-service.js";
import { PullRequestWatchService } from "../../pull-requests/status/pull-request-watch-service.js";
import type { WatchObservation } from "../../pull-requests/status/pull-request-watch-state.js";
import { ThreadRepo } from "../persistence/thread-repo.js";
import { createThreadPersistenceTestRuntime } from "../testing/thread-persistence-test-runtime.js";
import { CoordinatorWakeService, type CoordinatorWakeClock } from "./coordinator-wake-service.js";

const services: CoordinatorWakeService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose();
});

async function fixture(sendMessage: () => Promise<void>) {
  const runtime = createThreadPersistenceTestRuntime();
  const threads = new ThreadRepo(runtime.reader, runtime.writer);
  const workspace = await new WorkspaceRepo(runtime.reader, runtime.writer).create("Wake disposal", "/fixture");
  const thread = await threads.create(workspace.id, "Coordinator", "direct", "main");
  const funnel = new PullRequestLinkFunnel(runtime.writer, () => {}, () => {});
  const pullRequests = new PullRequestWakeService(runtime.reader, runtime.writer, funnel);
  await funnel.link(thread.id, createMockPullRequestObservation({ number: 42, url: "https://github.com/o/r/pull/42" }), "agent");
  let observation: WatchObservation = { state: "open", head: "head", conflicted: false, viewer: "me", checks: "pending",
    checkFingerprint: "pending", failedNames: [], remarks: [] };
  const watch = new PullRequestWatchService(runtime.reader, runtime.writer, { getWatchObservation: async () => observation }, funnel);
  await watch.watch(thread.id, { number: 42 });
  observation = { ...observation, checks: "failed", checkFingerprint: "failed", failedNames: ["lint"] };
  const link = readLinks(runtime.reader, thread.id)[0];
  if (!link) throw new Error("Missing PR link");
  await watch.poll([{ threadId: thread.id, prNumber: 42, repository: "o/r", linkVersion: link.linkVersion,
    repoPath: workspace.path, cache: null }]);
  const timers = new Map<number, { callback: () => Promise<void>; delay: number }>();
  let nextTimer = 0;
  const clock: CoordinatorWakeClock = {
    setTimeout: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout: (id) => { if (typeof id === "number") timers.delete(id); },
  };
  const wake = new CoordinatorWakeService({
    threads, pullRequests,
    tasks: { noticeTasks: () => [], coordinatorsWithUncoveredNotices: () => [], hasUncoveredNotices: () => false,
      claimNotices: async () => null, settleNotices: async () => {}, returnNotices: async () => {} },
    canonical: { loadLatestTurn: () => null }, messages: { findById: () => undefined }, steers: { find: () => null },
    steer: { steer: async () => { throw new Error("No running turn"); } },
    plannedRestart: { isPending: () => false },
    runtime: { runningTurn: () => null, isActive: () => false, sendMessage },
  }, clock);
  services.push(wake);
  const tick = async () => {
    const pending = [...timers.entries()];
    for (const [id, timer] of pending) { timers.delete(id); await timer.callback(); }
  };
  return { wake, thread, timers, tick, pullRequests };
}

describe("Coordinator wake disposal", () => {
  it("cancels pending delivery backoff and refuses later nudges", async () => {
    let sends = 0;
    const f = await fixture(async () => { sends += 1; throw new Error("Provider unavailable"); });
    f.wake.nudge(f.thread.id);
    await f.tick();
    await f.tick();
    expect(sends).toBe(2);
    expect([...f.timers.values()].map((timer) => timer.delay)).toEqual([2_000]);
    await f.wake.dispose();
    expect(f.timers.size).toBe(0);
    f.wake.nudge(f.thread.id);
    await f.tick();
    expect(sends).toBe(2);
    expect(f.timers.size).toBe(0);
  });

  it("waits for a running reconciliation to return its durable PR claim", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let sends = 0;
    const f = await fixture(async () => { sends += 1; await gate; });
    f.wake.nudge(f.thread.id);
    const reconciling = f.tick();
    await vi.waitFor(() => expect(sends).toBe(1));
    expect(f.pullRequests.receipts().map((receipt) => receipt.threadId)).toEqual([f.thread.id]);
    let disposed = false;
    const disposing = f.wake.dispose().then(() => { disposed = true; });
    try {
      const state = await Promise.race([
        disposing.then(() => "disposed"),
        new Promise<string>((resolve) => setImmediate(() => resolve("waiting"))),
      ]);
      expect(state).toBe("waiting");
    } finally {
      release();
      await Promise.all([reconciling, disposing]);
    }
    expect(disposed).toBe(true);
    expect(f.pullRequests.receipts()).toEqual([{ threadId: f.thread.id, wakeId: undefined }]);
    expect(f.timers.size).toBe(0);
  });
});
