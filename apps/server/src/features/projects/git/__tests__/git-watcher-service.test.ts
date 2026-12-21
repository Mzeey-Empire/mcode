import { createMockThread, createMockThreadPullRequest } from "@mcode/contracts/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "bun:sqlite";
import type * as NodeFS from "node:fs";
import * as NodeEvents from "node:events";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { runWithLayer } from "../../../../../../../packages/shared/src/effect/testing.js";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeFSPromises from "node:fs/promises";

const { watchMock, accessMock, broadcastMock } = vi.hoisted(() => ({
  watchMock: vi.fn(),
  accessMock: vi.fn<typeof NodeFSPromises.access>().mockResolvedValue(undefined),
  broadcastMock: vi.fn(),
}));

vi.mock("fs", async () => {
  const actual = await vi.importActual<typeof import("fs")>("fs");
  return {
    ...actual,
    watch: watchMock,
  };
});

vi.mock("node:fs/promises", async () => ({
  ...await vi.importActual<typeof NodeFSPromises>("node:fs/promises"),
  access: accessMock,
}));

vi.mock("../../../../application/transport/push.js", () => ({
  broadcast: broadcastMock,
}));

import { GitWatcherService } from "../git-watcher-service.js";
import { WorkspaceRepo } from "../../persistence/workspace-repo.js";
import { openReadOnlyDatabase } from "../../../../runtime/persistence/sqlite/read-only-database.js";
import { createOwnedTestDatabase, type OwnedTestDatabase } from "../../testing/owned-test-database.js";
import type { GitExecutor } from "../execution/index.js";
import { GitRepositoryService } from "../git-repository-service.js";
import type { HandoffCheckoutService } from "../../../handoff/index.js";
import { RealGitExecutor } from "../execution/real-git-executor.js";

class MockWatcher extends NodeEvents.EventEmitter {
  close = vi.fn();
}

describe("GitWatcherService", () => {
  let callbacks: Array<(eventType: string, filename: string) => void>;
  let service: GitWatcherService;
  let gitService: GitRepositoryService;
  let handoffCheckoutService: HandoffCheckoutService;
  let owned: OwnedTestDatabase;
  let reader: Database;
  let workspaceRepo: WorkspaceRepo;

  beforeAll(async () => {
    owned = createOwnedTestDatabase();
    reader = openReadOnlyDatabase(owned.db.filename);
    workspaceRepo = new WorkspaceRepo(reader, owned.writer);
  });

  afterEach(() => {
    service.dispose();
    vi.useRealTimers();
  });

  afterAll(async () => {
    reader.close(true);
    await owned.close();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    callbacks = [];
    watchMock.mockReset();
    accessMock.mockReset().mockResolvedValue(undefined);
    broadcastMock.mockReset();
    watchMock.mockImplementation((_path: string, cb: (eventType: string, filename: string) => void) => {
      callbacks.push(cb);
      return new MockWatcher() as unknown as NodeFS.FSWatcher;
    });

    const gitExecutor = {
      exec: vi.fn().mockResolvedValue({ stdout: ".git\n" }),
    } as unknown as GitExecutor;
    gitService = new GitRepositoryService(workspaceRepo, gitExecutor);
    vi.spyOn(gitService, "getCurrentBranchAt").mockResolvedValue("main");
    handoffCheckoutService = {
      syncCheckoutFromHead: vi.fn().mockResolvedValue({
        changed: true,
        thread: {
          id: "thread-1",
          workspace_id: "ws-1",
          branch: "feat/thread",
          checkout_state: "named",
          base_branch: null,
          head_sha: null,
          pull_requests: [],
        },
      }),
      backfillDetachedHeadSha: vi.fn().mockResolvedValue(null),
    } as unknown as HandoffCheckoutService;
    service = new GitWatcherService(
      workspaceRepo,
      gitExecutor,
      gitService,
      handoffCheckoutService,
    );
  });

  it("broadcasts branch.changed for workspace HEAD changes", async () => {
    await service.watchWorkspace("ws-1", "/repo");

    callbacks[0]("change", "HEAD");
    await vi.advanceTimersByTimeAsync(200);

    expect(gitService.getCurrentBranchAt).toHaveBeenCalledWith("/repo");
    expect(broadcastMock).toHaveBeenCalledWith("branch.changed", {
      workspaceId: "ws-1",
      branch: "main",
    });
  });

  it("awaits detached HEAD backfill before watcher setup completes", async () => {
    let release!: () => void;
    const pending = new Promise<null>((resolve) => { release = () => resolve(null); });
    vi.mocked(handoffCheckoutService.backfillDetachedHeadSha).mockReturnValueOnce(pending);
    let completed = false;
    const watching = service.watchThreadWorktree("thread-1", "/repo-wt").then(() => { completed = true; });
    await vi.advanceTimersByTimeAsync(0);
    const completedBeforeRelease = completed;
    release();
    await watching;
    expect(completedBeforeRelease).toBe(false);
  });

  it.each(["unwatch", "dispose"] as const)("resolves watcher setup when %s interrupts a pending backfill", async (stop) => {
    const started = Promise.withResolvers<void>();
    const backfill = Promise.withResolvers<null>();
    vi.mocked(handoffCheckoutService.backfillDetachedHeadSha).mockImplementationOnce(() => {
      started.resolve();
      return backfill.promise;
    });
    const watching = service.watchThreadWorktree("thread-1", "/repo-wt");
    const resolved = expect(watching).resolves.toBeUndefined();
    try {
      await started.promise;
      if (stop === "dispose") {
        service.dispose();
      } else {
        service.unwatchThreadWorktree("thread-1");
      }
      await resolved;
    } finally {
      backfill.resolve(null);
    }
  });

  it("waits for the HEAD probe before starting the watcher", async () => {
    let release!: () => void;
    accessMock.mockReturnValueOnce(new Promise<void>((resolve) => { release = resolve; }));
    const watching = service.watchWorkspace("ws-1", "/repo");
    await vi.advanceTimersByTimeAsync(0);
    const watchersBeforeRelease = callbacks.length;
    release();
    await watching;
    expect(watchersBeforeRelease).toBe(0);
    callbacks[0]("change", "HEAD");
    await vi.advanceTimersByTimeAsync(200);
    expect(broadcastMock).toHaveBeenCalledWith("branch.changed", { workspaceId: "ws-1", branch: "main" });
  });

  it("skips a missing HEAD without opening a watcher", async () => {
    accessMock.mockRejectedValueOnce(Object.assign(new Error("Missing HEAD"), { code: "ENOENT" }));
    await service.watchWorkspace("ws-1", "/repo");
    expect(watchMock).not.toHaveBeenCalled();
  });

  it("reports unexpected HEAD probe failures without opening a watcher", async () => {
    accessMock.mockRejectedValueOnce(Object.assign(new Error("Disk failure"), { code: "EIO" }));
    await expect(service.watchWorkspace("ws-1", "/repo")).rejects.toMatchObject({ code: "EIO" });
    expect(watchMock).not.toHaveBeenCalled();
    await service.watchWorkspace("ws-1", "/repo");
    expect(watchMock).toHaveBeenCalledTimes(1);
  });

  it("detects real commits and branch switches and skips a missing HEAD", async () => {
    vi.useRealTimers();
    const actualFS = await vi.importActual<typeof import("node:fs")>("node:fs");
    const actualPromises = await vi.importActual<typeof NodeFSPromises>("node:fs/promises");
    watchMock.mockImplementation(actualFS.watch);
    accessMock.mockImplementation(actualPromises.access);
    await actualPromises.mkdir(".dev", { recursive: true });
    const directory = await actualPromises.mkdtemp(NodePath.resolve(".dev/git-watcher-"));
    const git = (...args: string[]) => NodeChildProcess.execFileSync("git", ["-C", directory, ...args], { encoding: "utf8" });
    const executor = new RealGitExecutor();
    service.dispose();
    service = new GitWatcherService(workspaceRepo, executor, new GitRepositoryService(workspaceRepo, executor), handoffCheckoutService);
    try {
      git("init", "-b", "main");
      git("config", "user.name", "Watcher Test");
      git("config", "user.email", "watcher@example.test");
      git("config", "commit.gpgSign", "false");
      git("config", "core.hooksPath", "/dev/null");
      git("commit", "--allow-empty", "-m", "initial");
      git("switch", "--detach", "main");
      await service.watchWorkspace("ws-real", directory);
      git("commit", "--allow-empty", "-m", "next");
      await vi.waitFor(() => expect(broadcastMock).toHaveBeenCalledWith("branch.changed", { workspaceId: "ws-real", branch: "HEAD" }));
      broadcastMock.mockClear();
      git("switch", "-c", "feature");
      await vi.waitFor(() => expect(broadcastMock).toHaveBeenCalledWith("branch.changed", { workspaceId: "ws-real", branch: "feature" }));
      service.unwatchWorkspace("ws-real");
      await actualPromises.unlink(NodePath.join(directory, ".git", "HEAD"));
      watchMock.mockClear();
      await service.watchWorkspace("ws-missing", directory);
      expect(watchMock).not.toHaveBeenCalled();
    } finally {
      service.dispose();
      await actualPromises.rm(directory, { recursive: true, force: true });
    }
  });

  it("syncs and broadcasts thread.checkoutChanged for thread worktree HEAD changes", async () => {
    await service.watchThreadWorktree("thread-1", "/repo-wt");

    callbacks[0]("change", "HEAD");
    await vi.advanceTimersByTimeAsync(200);

    expect(handoffCheckoutService.syncCheckoutFromHead).toHaveBeenCalledWith("thread-1");
    expect(broadcastMock).toHaveBeenCalledWith("thread.checkoutChanged", {
      threadId: "thread-1",
      workspaceId: "ws-1",
      branch: "feat/thread",
      checkoutState: "named",
      baseBranch: null,
      headSha: null,

    });
  });

  it("broadcasts the commit hash recorded for a detached thread when watching starts", async () => {
    (handoffCheckoutService.backfillDetachedHeadSha as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      changed: true,
      thread: {
        id: "thread-1",
        workspace_id: "ws-1",
        branch: "HEAD",
        checkout_state: "branchless",
        base_branch: "main",
        head_sha: "3f9a1c2",
        pull_requests: [],
      },
    });

    await service.watchThreadWorktree("thread-1", "/repo-wt");
    await vi.advanceTimersByTimeAsync(0);

    expect(broadcastMock).toHaveBeenCalledWith("thread.checkoutChanged", {
      threadId: "thread-1",
      workspaceId: "ws-1",
      branch: "HEAD",
      checkoutState: "branchless",
      baseBranch: "main",
      headSha: "3f9a1c2",

    });
  });

  it("invokes the checkout-changed listener when sync reports a changed checkout", async () => {
    const listener = vi.fn();
    service.setThreadCheckoutChangedListener(listener);
    await service.watchThreadWorktree("thread-1", "/repo-wt");

    callbacks[0]("change", "HEAD");
    await vi.advanceTimersByTimeAsync(200);

    expect(listener).toHaveBeenCalledWith("thread-1");
  });

  it("still broadcasts checkout changes when the checkout-changed listener throws", async () => {
    service.setThreadCheckoutChangedListener(() => {
      throw new Error("listener failed");
    });
    await service.watchThreadWorktree("thread-1", "/repo-wt");

    callbacks[0]("change", "HEAD");
    await vi.advanceTimersByTimeAsync(200);

    expect(broadcastMock).toHaveBeenCalledWith("thread.checkoutChanged", {
      threadId: "thread-1",
      workspaceId: "ws-1",
      branch: "feat/thread",
      checkoutState: "named",
      baseBranch: null,
      headSha: null,

    });
  });

  it("does not invoke the checkout-changed listener when sync reports no checkout change", async () => {
    const listener = vi.fn();
    (handoffCheckoutService.syncCheckoutFromHead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      changed: false,
      thread: {
        id: "thread-1",
        workspace_id: "ws-1",
        branch: "feat/thread",
        checkout_state: "named",
        base_branch: null,
        head_sha: null,
        pull_requests: [createMockThreadPullRequest({ number: 12 })],
      },
    });
    service.setThreadCheckoutChangedListener(listener);
    await service.watchThreadWorktree("thread-1", "/repo-wt");

    callbacks[0]("change", "HEAD");
    await vi.advanceTimersByTimeAsync(200);

    expect(listener).not.toHaveBeenCalled();
  });

  it.each([
    ["unwatch", "debouncing"],
    ["dispose", "debouncing"],
    ["unwatch", "reading"],
    ["dispose", "reading"],
  ] as const)("%s closes both handles and suppresses checkout events while %s", async (stop, stage) => {
    vi.useRealTimers();
    const branch = Promise.withResolvers<string>();
    const checkout = Promise.withResolvers<Awaited<ReturnType<HandoffCheckoutService["syncCheckoutFromHead"]>>>();
    vi.mocked(gitService.getCurrentBranchAt).mockReturnValue(branch.promise);
    vi.mocked(handoffCheckoutService.syncCheckoutFromHead).mockReturnValue(checkout.promise);
    await runWithLayer(Effect.gen(function* () {
      const context = yield* Effect.context();
      const runner: BoundaryRunner<never> = {
        run: (effect) => runBoundary(Effect.provide(effect, context)),
        start: (effect) => startBoundary(Effect.provide(effect, context)),
      };
      service = new GitWatcherService(
        workspaceRepo,
        { exec: vi.fn().mockResolvedValue({ stdout: ".git\n" }) } as unknown as GitExecutor,
        gitService,
        handoffCheckoutService,
        runner,
      );
      const listener = vi.fn();
      service.setThreadCheckoutChangedListener(listener);
      yield* Effect.promise(() => service.watchWorkspace("ws-1", "/repo"));
      yield* Effect.promise(() => service.watchThreadWorktree("thread-1", "/repo-wt"));
      callbacks[0]("change", "HEAD");
      callbacks[1]("change", "HEAD");
      yield* TestClock.testClockWith((clock) => Effect.sync(() => {
        expect(clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toEqual([200, 200]);
      }));
      if (stage === "reading") {
        yield* TestClock.adjust(200);
        expect(gitService.getCurrentBranchAt).toHaveBeenCalledWith("/repo");
        expect(handoffCheckoutService.syncCheckoutFromHead).toHaveBeenCalledWith("thread-1");
      }

      if (stop === "dispose") {
        service.dispose();
      } else {
        service.unwatchWorkspace("ws-1");
        service.unwatchThreadWorktree("thread-1");
      }
      expect(watchMock).toHaveBeenCalledTimes(2);
      for (const result of watchMock.mock.results) {
        expect(result.value.close).toHaveBeenCalledTimes(1);
      }
      yield* TestClock.testClockWith((clock) => Effect.sync(() => {
        expect(clock.stateUnsafe().sleeps).toEqual([]);
      }));
      callbacks[0]("change", "HEAD");
      callbacks[1]("change", "HEAD");
      branch.resolve("main");
      checkout.resolve({
        changed: true,
        thread: createMockThread({
          id: "thread-1",
          workspace_id: "ws-1",
          branch: "feat/thread",
          checkout_state: "named",
          base_branch: null,
          head_sha: null,
          pull_requests: [],
        }),
      });
      yield* Effect.promise(() => Promise.all([branch.promise, checkout.promise]));
      yield* TestClock.adjust(201);
      expect(gitService.getCurrentBranchAt).toHaveBeenCalledTimes(stage === "reading" ? 1 : 0);
      expect(handoffCheckoutService.syncCheckoutFromHead).toHaveBeenCalledTimes(stage === "reading" ? 1 : 0);
      expect(listener).not.toHaveBeenCalled();
      expect(broadcastMock).not.toHaveBeenCalled();
    }), TestClock.layer());
  });
});
