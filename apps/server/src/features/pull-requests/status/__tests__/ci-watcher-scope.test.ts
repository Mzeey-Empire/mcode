import "reflect-metadata";
import * as NodeEvents from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockPullRequestObservation } from "@mcode/contracts/testing";
import { createThreadPersistenceTestRuntime } from "../../../thread-control/testing/thread-persistence-test-runtime.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { PullRequestLinkFunnel, readLinks } from "../../links/pull-request-link-funnel.js";
import { githubRemoteRunner, makeGithubRemote, runGithubRemote } from "../../github/github-direct-runner.js";
import { CiWatcherService } from "../ci-watcher.js";
import { PullRequestWatchService } from "../pull-request-watch-service.js";
import { activeWatch } from "../pull-request-watch-store.js";
import type { WatchObservation } from "../pull-request-watch-state.js";

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile }));

const watchers: CiWatcherService[] = [];
const link = { repository: "o/r", linkVersion: "generation" };
const idleGithub = {
  getPullRequestWatchSnapshots: async () => [],
  cancelForRepoPath: async () => {},
  cancelAllInFlight: async () => {},
};

beforeEach(() => { vi.useFakeTimers(); execFile.mockReset(); });
afterEach(async () => {
  for (const watcher of watchers.splice(0)) await watcher.dispose();
  vi.useRealTimers();
});

describe("CI watcher scope disposal", () => {
  it("releases active, passive and bump timers and interrupts an in-flight remote read", async () => {
    const started = Promise.withResolvers<void>();
    const interrupted = Promise.withResolvers<unknown>();
    execFile.mockImplementation(() => {
      started.resolve();
      return Object.assign(new NodeEvents.EventEmitter(), { kill: () => {} });
    });
    const remote = makeGithubRemote();
    let polls = 0;
    const watcher = new CiWatcherService({
      getPullRequestWatchSnapshots: async () => {
        polls++;
        await runGithubRemote(remote.command(["api", "graphql"], { cwd: "/fixture", timeoutMs: 20_000, maxBuffer: 4096 }))
          .catch((error: unknown) => { interrupted.resolve(error); throw error; });
        return [];
      },
      cancelForRepoPath: async (path) => { await runGithubRemote(remote.cancel(path, "win32")); },
      cancelAllInFlight: async () => { await runGithubRemote(remote.cancel(undefined, "win32")); },
    }, () => {});
    watchers.push(watcher);
    watcher.watch("active", 42, "/fixture", link, { skipInitialFetch: true });
    watcher.refresh("active", 42, link.linkVersion, { aggregate: "pending", runs: [], fetchedAt: Date.now() });
    watcher.watch("passive", 43, "/fixture", link, { skipInitialFetch: true });
    watcher.scheduleBumpAfterPush("active");
    const polling = watcher.bump("active");
    await started.promise;

    await watcher.dispose();
    await polling;
    expect(await interrupted.promise).toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(365 * 24 * 60 * 60_000);
    expect(polls).toBe(1);
    expect(watcher.checksForThread("active")).toEqual([]);
  });

  it("does not restart polling when bumped or watched after disposal", async () => {
    const snapshots = vi.fn(async () => []);
    const watcher = new CiWatcherService({ ...idleGithub, getPullRequestWatchSnapshots: snapshots }, () => {});
    watchers.push(watcher);
    watcher.watch("thread", 42, "/fixture", link, { skipInitialFetch: true });
    await watcher.dispose();

    watcher.watch("thread", 42, "/fixture", link);
    watcher.scheduleBumpAfterPush("thread");
    await watcher.bump("thread");
    await vi.advanceTimersByTimeAsync(365 * 24 * 60 * 60_000);
    expect(snapshots).toHaveBeenCalledTimes(0);
    expect(watcher.isWatching("thread")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases a stalled durable read without changing its baseline or publishing after disposal", async () => {
    const runtime = createThreadPersistenceTestRuntime();
    const workspace = await new WorkspaceRepo(runtime.reader, runtime.writer).create("Scope", "/fixture");
    const thread = await new ThreadRepo(runtime.reader, runtime.writer).create(workspace.id, "Scope", "worktree", "feature");
    const publish = vi.fn();
    const changes = vi.fn();
    const funnel = new PullRequestLinkFunnel(runtime.writer, publish, () => {});
    await funnel.link(thread.id, createMockPullRequestObservation({ number: 42, url: "https://github.com/o/r/pull/42" }), "agent");
    const linked = readLinks(runtime.reader, thread.id)[0];
    if (!linked?.linkVersion) throw new Error("Missing fixture link");
    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const remote = makeGithubRemote(undefined, { run: async () => ({ stdout: "fixture-token", stderr: "" }) },
      (_url, init) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => { released.resolve(); reject(new Error("cancelled")); }, { once: true });
        started.resolve();
      }));
    const runner = githubRemoteRunner(remote);
    const observation: WatchObservation = { state: "open", head: "a", conflicted: false, viewer: "me", checks: "pending",
      checkFingerprint: "pending", failedNames: [], remarks: [] };
    let stalled = false;
    const durable = new PullRequestWatchService(runtime.reader, runtime.writer, {
      getWatchObservation: async (_repository, _number, signal) => {
        if (stalled) await runner.run(["api", "repos/o/r"], { signal, timeoutMs: 20_000, maxBuffer: 4096 });
        return observation;
      },
    }, funnel, changes);
    await durable.watch(thread.id, { number: 42 });
    const before = activeWatch(runtime.reader, thread.id, 42);
    publish.mockClear();
    stalled = true;
    const completed = Promise.withResolvers<void>();
    const watcher = new CiWatcherService(idleGithub, () => {}, undefined, async (entries, signal) => {
      try { await durable.poll(entries, signal); } finally { completed.resolve(); }
    });
    watchers.push(watcher);
    watcher.watch(thread.id, 42, "/fixture", { repository: "o/r", linkVersion: linked.linkVersion }, { skipInitialFetch: true });
    await watcher.bump(thread.id);
    await started.promise;

    await watcher.dispose();
    await released.promise;
    await completed.promise;
    await vi.advanceTimersByTimeAsync(365 * 24 * 60 * 60_000);
    expect(activeWatch(runtime.reader, thread.id, 42)).toEqual(before);
    expect(publish).toHaveBeenCalledTimes(0);
    expect(changes).toHaveBeenCalledTimes(0);
  });
});
