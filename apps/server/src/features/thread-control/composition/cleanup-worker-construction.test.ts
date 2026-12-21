import { threadControlCompositionFixture, disableReflectionMetadata, lateOwner } from "./thread-control-composition-test-support.js";
import { createCleanupWorker } from "./cleanup-worker.js";
import { createNoProjectWorkspaceCleanup } from "./no-project-workspace-cleanup.js";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CleanupWorker } from "../cleanup/cleanup-worker.js";
import { Effect } from "effect";


function buildWorker(fixture: Awaited<ReturnType<typeof threadControlCompositionFixture>>, sweep: ReturnType<typeof createNoProjectWorkspaceCleanup>, delay?: number) {
  return createCleanupWorker({
    jobs: fixture.repositories.threads.cleanup, threads: fixture.threads, claude: fixture.claude,
    worktrees: fixture.projects.git.worktrees, policy: fixture.projects.cleanup, mutationLock: fixture.projects.git.mutationLock,
    workspaces: fixture.workspaces, attachments: fixture.attachments, handoff: fixture.handoff,
    deletion: fixture.deletion, actions: fixture.cleanupActions, delegatedChildren: fixture.lifecycle,
    host: { platform: "win32", architecture: "x64", nodeAbi: "127" }, reservations: fixture.values.mutationReservations,
    handleReleaseDelayMs: delay, sweep,
  });
}

describe("cleanup worker construction", () => {
  let fixture: Awaited<ReturnType<typeof threadControlCompositionFixture>>;
  let worker: CleanupWorker | undefined;
  afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await worker?.shutdown(); worker = undefined; await fixture.close(); });

  it("waits for bootstrap owners and shares one passive worker without metadata", async () => {
    const ciNotReady = new Error("CiWatcherService");
    const ci = lateOwner<Awaited<ReturnType<typeof threadControlCompositionFixture>>["ci"]>(ciNotReady);
    const moves = lateOwner<Parameters<typeof createNoProjectWorkspaceCleanup>[0]["moves"]>("WorkspaceMoveRetention");
    const cleanExpiredSources = vi.fn(async () => {});
    const protectsFolder = vi.fn(() => false);
    const getCi = vi.fn(() => ci.get());
    const getMoves = vi.fn(() => moves.get());
    disableReflectionMetadata();
    fixture = await threadControlCompositionFixture({ ciWatcher: getCi, moves: getMoves });
    const readyCi = fixture.ci;
    worker = fixture.root.cleanupWorker;
    expect(getCi).not.toHaveBeenCalled();
    expect(getMoves).not.toHaveBeenCalled();
    const workspaceForJob = await fixture.workspaces.create("Cleanup readiness", NodePath.join(fixture.directory, "readiness"));
    const thread = await fixture.threads.create(workspaceForJob.id, "Cleanup readiness", "direct", "main");
    await fixture.repositories.threads.cleanup.insert({ thread_id: thread.id, workspace_path: workspaceForJob.path,
      worktree_path: null, branch: null });
    expect(await worker.processOneJob()).toBe(true);
    expect(fixture.repositories.threads.cleanup.count()).toBe(1);
    expect(fixture.repositories.threads.cleanup.findByThreadId(thread.id)?.attempts).toBe(1);
    expect(getCi).toHaveBeenCalledTimes(1);
    expect(fixture.threads.findById(thread.id)?.id).toBe(thread.id);
    ci.bind(readyCi);
    await expect(fixture.root.sweep.run()).rejects.toThrow(/WorkspaceMoveRetention/);
    moves.bind({ cleanExpiredSources, protectsFolder });
    const workspaces = fixture.workspaces;
    const workspace = await workspaces.create("Pending cleanup", NodePath.join(fixture.directory, "project"));
    await workspaces.softDelete(workspace.id);
    expect(fixture.construction.cleanup.mock.results[0]?.value).toBe(worker);
    expect(fixture.construction.cleanup.mock.calls[0]?.[0].sweep).toBe(fixture.root.sweep);
    expect(cleanExpiredSources).not.toHaveBeenCalled();
    expect(protectsFolder).not.toHaveBeenCalled();
    expect(workspaces.findDeleting().map(({ id }) => id)).toEqual([workspace.id]);
    await worker.reconcileOnStartup();
    expect(workspaces.findByIdIncludeDeleted(workspace.id)).toBeNull();
    // Isolate sweep readiness from the failed job's wall-clock retry deadline.
    await fixture.repositories.threads.cleanup.deleteByThreadId(thread.id);
    expect(await worker.processOneJob()).toBe(false);
    await fixture.runner.run(worker.pollEffect().pipe(Effect.orDie));
    expect(cleanExpiredSources).toHaveBeenCalledTimes(1);
    await fixture.root.deletion.teardownThread(thread.id);
    expect(readyCi.teardownThread).toHaveBeenCalledExactlyOnceWith(thread.id);
  });

  it.each([undefined, 0])("uses the inherited cleanup delay %s on first resolution through a child", async (delay) => {
    fixture = await threadControlCompositionFixture();
    const sweep = createNoProjectWorkspaceCleanup({ workspaces: fixture.workspaces, attachments: fixture.attachments,
      mcodeDir: fixture.directory, moves: { cleanExpiredSources: async () => {}, protectsFolder: () => false } });
    worker = buildWorker(fixture, sweep, delay);
    const workspace = await fixture.workspaces.create("Cleanup delay", NodePath.join(fixture.directory, "project"));
    const threads = fixture.threads;
    const thread = await threads.create(workspace.id, "Pending cleanup", "direct", "main");
    const jobs = fixture.repositories.threads.cleanup;
    await jobs.insert({ thread_id: thread.id, workspace_path: workspace.path, worktree_path: null, branch: null });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let completed = false;
    const cleanup = worker.processOneJob().then((result) => {
      completed = true;
      return result;
    });

    await vi.advanceTimersByTimeAsync(0);
    if (delay === undefined) {
      await vi.advanceTimersByTimeAsync(1_499);
      expect(completed).toBe(false);
      expect(threads.findById(thread.id)?.id).toBe(thread.id);
      expect(jobs.count()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(await cleanup).toBe(true);

    expect(threads.findById(thread.id)).toBeNull();
    expect(jobs.count()).toBe(0);
  });
});
