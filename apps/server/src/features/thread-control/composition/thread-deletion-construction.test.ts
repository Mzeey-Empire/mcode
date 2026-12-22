import { threadControlCompositionFixture, disableReflectionMetadata, lateOwner } from "./thread-control-composition-test-support.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createThreadDeletionServices } from "./thread-deletion.js";

function buildDeletion(fixture: Awaited<ReturnType<typeof threadControlCompositionFixture>>, owners = {
  scheduler: lateOwner("Scheduler not ready", fixture.scheduler),
  ci: lateOwner("CI watcher not ready", fixture.ci),
  watcher: lateOwner("Git watcher not ready", fixture.watcher),
}) {
  return createThreadDeletionServices({ ...fixture.deletionInputs,
    resumes: { unschedule: (id) => owners.scheduler.get().unschedule(id) },
    ci: { teardownThread: (id) => owners.ci.get().teardownThread(id) },
    watcher: { unwatchThreadWorktree: (id) => owners.watcher.get().unwatchThreadWorktree(id) },
  });
}

describe("thread deletion construction", () => {
  let fixture: Awaited<ReturnType<typeof threadControlCompositionFixture>>;
  beforeEach(async () => { fixture = await threadControlCompositionFixture(); });
  afterEach(async () => { vi.restoreAllMocks(); await fixture.close(); });

  it("shares the built instance without metadata or starting thread work", async () => {
    const cancelSetup = vi.spyOn(fixture.environment.environment, "cancelSetupForThread");
    const stopActions = vi.spyOn(fixture.actions, "stopForThread");
    const unschedule = vi.spyOn(fixture.scheduler, "unschedule");
    const runner = fixture.runner;
    const run = vi.spyOn(runner, "run");
    const start = vi.spyOn(runner, "start");
    disableReflectionMetadata();

    const service = buildDeletion(fixture);
    expect(fixture.construction.workspace.mock.calls[0]?.[0].deletion).toBe(fixture.root.deletion);
    expect(fixture.construction.cleanup.mock.calls[0]?.[0].deletion).toBe(fixture.root.deletion);
    expect(cancelSetup).not.toHaveBeenCalled();
    expect(stopActions).not.toHaveBeenCalled();
    expect(unschedule).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    await service.stopListeners();
  });

  it("rejects before late owners are ready and forwards to the real scheduler and watchers afterward", async () => {
    const scheduler = fixture.scheduler;
    const unschedule = vi.spyOn(scheduler, "unschedule");
    const schedulerNotReady = new Error("Scheduler not ready");
    const watcherNotReady = new Error("CI watcher not ready");
    const gitWatcherNotReady = new Error("Git watcher not ready");
    const gitWatcher = fixture.watcher;
    const unwatchThreadWorktree = vi.spyOn(gitWatcher, "unwatchThreadWorktree");
    const owners = {
      scheduler: lateOwner<typeof fixture.scheduler>(schedulerNotReady),
      ci: lateOwner<typeof fixture.ci>(watcherNotReady),
      watcher: lateOwner<typeof fixture.watcher>(gitWatcherNotReady),
    };
    const service = buildDeletion(fixture, owners);

    await expect(service.teardownThread("missing-thread")).rejects.toBe(schedulerNotReady);
    expect(unschedule).not.toHaveBeenCalled();
    owners.scheduler.bind(scheduler);
    await expect(service.teardownThread("missing-thread")).rejects.toBe(watcherNotReady);
    const watcher = fixture.ci;
    const teardownThread = vi.spyOn(watcher, "teardownThread");
    owners.ci.bind(watcher);
    await expect(service.teardownThread("missing-thread")).rejects.toBe(gitWatcherNotReady);
    expect(unwatchThreadWorktree).not.toHaveBeenCalled();
    owners.watcher.bind(gitWatcher);
    await service.teardownThread("missing-thread");
    expect(unschedule.mock.calls).toEqual([["missing-thread"], ["missing-thread"], ["missing-thread"]]);
    expect(teardownThread.mock.calls).toEqual([["missing-thread"], ["missing-thread"]]);
    expect(unwatchThreadWorktree).toHaveBeenCalledExactlyOnceWith("missing-thread");
    await service.stopListeners();
  });
});
