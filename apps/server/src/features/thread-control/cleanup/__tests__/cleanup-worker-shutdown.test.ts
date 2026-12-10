import "reflect-metadata";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Cause, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { runWithLayer } from "../../../../../../../packages/shared/src/effect/testing.js";
import { createThreadPersistenceTestRuntime } from "../../testing/thread-persistence-test-runtime.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { RepositoryGitMutationLock, WorkspaceEnvironmentService } from "../../../projects/index.js";
import type { WorkspaceEnvironmentTerminalCommandExecutor } from "../../../projects/environment/workspace-environment-service.js";
import type { TerminalCommandCompletion } from "../../../terminal/commands/terminal-command-service.js";
import { ThreadRepo } from "../../persistence/thread-repo.js";
import { ThreadControlMutationReservationService } from "../../authority/thread-control-mutation-reservation-service.js";
import { CleanupJobRepo } from "../persistence/cleanup-job-repo.js";
import { CleanupActionRunner } from "../cleanup-action-runner.js";
import { CleanupWorker } from "../cleanup-worker.js";

const workers: CleanupWorker[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.shutdown()));
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

async function setup(options: {
  prepare: WorkspaceEnvironmentTerminalCommandExecutor["prepare"];
  waitForSessionExit?: () => Promise<void>;
  windows?: boolean;
}) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-worker-shutdown-"));
  roots.push(root);
  const persistence = createThreadPersistenceTestRuntime();
  const threads = new ThreadRepo(persistence.reader, persistence.writer);
  const jobs = new CleanupJobRepo(persistence.reader, persistence.writer);
  const workspaces = new WorkspaceRepo(persistence.reader, persistence.writer);
  const workspace = await workspaces.create("Cleanup shutdown", root);
  const now = new Date().toISOString();
  for (const id of ["first", "second"]) {
    persistence.database.prepare(`INSERT INTO threads (
      id, workspace_id, title, branch, mode, status, worktree_path, worktree_managed,
      user_completed_at, scheduled_deletion_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'worktree', 'active', ?, 1, ?, ?, ?, ?)`)
      .run(id, workspace.id, id, `feature/${id}`, NodePath.join(root, id), now, new Date(0).toISOString(), now, now);
  }
  const environment = new WorkspaceEnvironmentService({
    mcodeDir: root,
    platform: "linux",
    threads,
    terminalCommands: { prepare: options.prepare },
  });
  await environment.save({ workspaceId: workspace.id, sourceRevision: null, document: {
    version: "0.1.0",
    actions: ["paused", "later"].map((id) => ({ id, name: id, command: { default: id }, runOnCleanup: true })),
  } });
  const reservations = new ThreadControlMutationReservationService();
  const removeWorktree = vi.fn(async () => true);
  const teardownThread = vi.fn(async () => undefined);
  const runtime = { platform: options.windows ? "win32" : "linux", architecture: "x64", nodeAbi: "127" } satisfies ConstructorParameters<typeof RepositoryGitMutationLock>[0];
  const worker = new CleanupWorker(
    jobs, threads,
    { waitForSessionExit: () => Effect.promise(options.waitForSessionExit ?? (async () => undefined)) },
    { removeWorktree },
    {
      decide: async ({ worktreePath }: { worktreePath: string }) => ({ action: "remove", worktreePath, branch: "feature/first" }),
      resolveSandboxPath: async (path: string) => path,
      isSameSandboxPath: (left: string, right: string) => left === right,
    },
    new RepositoryGitMutationLock(runtime), workspaces,
    { removeForThread: () => undefined },
    { deleteThreadFiles: async () => undefined },
    {
      teardownThread,
      deletePersistentData: async <A>(_ids: readonly string[], remove: () => Promise<A>) => remove(),
    },
    new CleanupActionRunner(environment),
    { deleteDelegatedChildren: async () => undefined }, runtime, reservations,
  );
  workers.push(worker);
  return { worker, reservations, jobs, threads, removeWorktree, teardownThread };
}

describe("cleanup worker shutdown", { timeout: 20_000 }, () => {
  // Calling run() instead of runEffect() strands the command; releasing the job
  // before command close finishes permits concurrent mutations of its checkout.
  it("closes the command before releasing its reservation and keeps both jobs retryable", async () => {
    const started = Promise.withResolvers<void>();
    const closeStarted = Promise.withResolvers<void>();
    const allowClose = Promise.withResolvers<void>();
    const completion = Promise.withResolvers<TerminalCommandCompletion>();
    const starts: string[] = [];
    const closes: string[] = [];
    const fixture = await setup({ prepare: async ({ script }) => ({
      kind: "ready",
      command: {
        snapshot: { checkoutPath: "/checkout", terminal: { executable: "sh", arguments: [script] } },
        start: () => { starts.push(script); started.resolve(); return completion.promise; },
        close: async () => {
          closes.push(script);
          closeStarted.resolve();
          await allowClose.promise;
          completion.resolve({ kind: "exited", exitCode: 0, output: "", outputTruncated: false });
          return { kind: "contained" };
        },
        waitForRelease: async () => undefined,
      },
    }) });
    const poll = fixture.worker.poll();
    await started.promise;
    let settled = false;
    const shutdown = fixture.worker.shutdown().then(() => { settled = true; });
    await closeStarted.promise;
    expect(settled).toBe(false);
    expect(fixture.reservations.get("first")?.state).toBe("cleaning");
    // Removing the stopped-admission check starts the second job here.
    expect(await fixture.worker.processOneJob()).toBe(false);
    await fixture.worker.poll();
    allowClose.resolve();
    await shutdown;
    await poll;
    expect(starts).toEqual(["paused"]);
    expect(closes).toEqual(["paused", "later"]);
    expect(fixture.removeWorktree).toHaveBeenCalledTimes(0);
    expect(fixture.teardownThread.mock.calls).toEqual([["first"]]);
    expect(fixture.reservations.get("first")).toBeUndefined();
    expect(fixture.jobs.findDue(Date.now()).map((job) => ({ threadId: job.thread_id, attempts: job.attempts, error: job.last_error })))
      .toEqual([{ threadId: "first", attempts: 0, error: null }, { threadId: "second", attempts: 0, error: null }]);
    expect(fixture.threads.findById("first")?.id).toBe("first");
    expect(fixture.threads.findById("second")?.id).toBe("second");
  });

  // Shielding either wait from interruption makes shutdown hang without clock
  // advancement. A native timeout leaves work scheduled after shutdown.
  it.each(["session exit", "Windows handle release"])("interrupts the %s wait and cancels its clock deadline", async (wait) => {
    const entered = Promise.withResolvers<void>();
    const sessionExit = Promise.withResolvers<void>();
    const starts: string[] = [];
    const fixture = await setup({
      windows: true,
      waitForSessionExit: () => {
        entered.resolve();
        return wait === "session exit" ? sessionExit.promise : Promise.resolve();
      },
      prepare: async ({ script }) => {
        starts.push(script);
        return { kind: "ready", command: {
          snapshot: { checkoutPath: "/checkout", terminal: { executable: "sh", arguments: [script] } },
          start: async () => ({ kind: "exited", exitCode: 0, output: "", outputTruncated: false }),
          close: async () => ({ kind: "contained" }),
          waitForRelease: async () => undefined,
        } };
      },
    });
    await runWithLayer(Effect.scoped(Effect.gen(function* () {
      const poll = yield* Effect.forkScoped(fixture.worker.pollEffect());
      yield* Effect.promise(() => entered.promise);
      yield* TestClock.adjust(0);
      const clock = yield* TestClock.testClockWith(Effect.succeed);
      expect(clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toEqual([wait === "session exit" ? 5_000 : 1_500]);
      yield* Effect.promise(() => fixture.worker.shutdown());
      const exit = yield* Fiber.await(poll);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(clock.stateUnsafe().sleeps).toEqual([]);
      expect(clock.currentTimeMillisUnsafe()).toBe(0);
      sessionExit.resolve();
      yield* TestClock.adjust(10_000);
      expect(clock.stateUnsafe().sleeps).toEqual([]);
    })), TestClock.layer());
    expect(starts).toEqual([]);
    expect(fixture.removeWorktree).toHaveBeenCalledTimes(0);
    expect(fixture.reservations.get("first")).toBeUndefined();
    expect(fixture.jobs.findDue(Date.now()).map((job) => job.attempts)).toEqual([0, 0]);
  });
});
