import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockThreadStartup } from "@mcode/contracts/testing";
import { openReadOnlyDatabase } from "../../../runtime/persistence/sqlite/read-only-database.js";
import { createOwnedTestDatabase } from "../../projects/testing/owned-test-database.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { ThreadStore } from "../../thread-control/persistence/thread-store.js";
import { beginWorkspaceDeletionBarrier } from "../../projects/lifecycle/workspace-move-gate.js";
import { workspaceWriteOperations } from "../../projects/persistence/workspace-write-operations.js";
import { ThreadStartupRepo } from "../../thread-startup/persistence/thread-startup-repo.js";
import { ThreadStartupService } from "../../thread-startup/thread-startup-service.js";
import { ThreadStartupFetchDecisions } from "../../thread-startup/thread-startup-fetch-decisions.js";
import { ThreadCreationCoordinator, type CreateAndSendCommand, type CreateAndSendOptions } from "../../agents/turns/thread-creation-coordinator.js";
import { WorkspaceEnvironmentAutomaticStore } from "../../projects/environment/workspace-environment-automatic-store.js";
import { ProjectActionRunRepo } from "../../projects/environment/persistence/project-action-run-repo.js";
import { CanonicalAgentStore } from "../../agents/canonical/canonical-agent-store.js";
import { StartupFixService, StartupFixServiceError, type StartupFixDeps } from "../startup-fix-service.js";
import { StartupFixStore } from "../startup-fix-store.js";
import { buildSetupFixHandoff } from "../handoff-message.js";
import type { CanonicalAgentEvent, CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import type { StartupFix } from "@mcode/contracts/startup-fix";
import { StartupFixOutcomeObserver } from "../startup-fix-outcome-observer.js";
import { registerStartupFix } from "../composition/register-startup-fix.js";
import { routeMessage, type RouterDeps } from "../../../application/transport/ws-router.js";
import { WorkspaceEnvironmentService } from "../../projects/environment/workspace-environment-service.js";
import { ThreadDeletionTeardownService } from "../../thread-control/lifecycle/thread-deletion-teardown-service.js";
import { MessageRepo } from "../../agents/conversation/persistence/message-repo.js";
import { ProjectActionService } from "../../projects/environment/project-action-service.js";
import { actionTerminalTestFixture } from "../../terminal/testing/action-terminal-test-fixture.js";
import { InMemoryPtyHostAdapter } from "../../terminal/testing/in-memory-pty-host-adapter.js";
import { WorkspaceService } from "../../projects/lifecycle/workspace-service.js";
import { FakeGitExecutor } from "../../projects/git/execution/index.js";
import { projectLifecycleWriteOperations } from "../../projects/lifecycle/project-lifecycle-write-operations.js";
import { ThreadService } from "../../thread-control/lifecycle/thread-service.js";
import { ProjectWorktreeService } from "../../projects/worktrees/project-worktree-service.js";
import { AttachmentService } from "../../attachments/storage/attachment-service.js";
import { HandoffStorage } from "../../handoff/index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

async function harness(createdAfterDeletionSnapshot = false) {
  const owned = createOwnedTestDatabase();
  const reader = openReadOnlyDatabase(owned.db.filename);
  cleanups.push(async () => { await owned.writer.barrier(); reader.close(true); await owned.close(); });
  const threads = new ThreadRepo(reader, owned.writer);
  const workspaces = new WorkspaceRepo(reader, owned.writer);
  const workspace = await workspaces.create("Fixture", "/fixture");
  const releaseDeletion = createdAfterDeletionSnapshot ? beginWorkspaceDeletionBarrier(workspace.id) : undefined;
  if (releaseDeletion) cleanups.unshift(async () => { releaseDeletion(); });
  const deletionSnapshot = threads.listAllByWorkspace(workspace.id);
  // Bypass admission to model a thread committed after deletion captured its parents.
  const parent = createdAfterDeletionSnapshot
    ? new ThreadStore(owned.db).create(workspace.id, "Original task", "worktree", "feature/original", true, "codex", undefined, "named", "main")
    : await threads.create(workspace.id, "Original task", "worktree", "feature/original", true, "codex", undefined, "named", "main");
  await threads.updateWorktreePath(parent.id, "/fixture/worktree");
  await threads.updateModel(parent.id, "gpt-5");
  await threads.updateSettings(parent.id, { permission_mode: "supervised", reasoning_level: "high", interaction_mode: "plan" });
  const startupRepo = new ThreadStartupRepo(reader, owned.writer);
  const startups = new ThreadStartupService(startupRepo, owned.writer);
  const parentStartup = createMockThreadStartup({
    workspaceId: workspace.id, threadId: parent.id, kind: "managed-worktree", phase: "setup", state: "blocked",
    block: { code: "SETUP_FAILED", message: "Setup failed", actions: ["retry", "continue"] },
    steps: [
      { phase: "thread", state: "completed" },
      { phase: "worktree", state: "completed" },
      { phase: "setup", state: "blocked", startedAt: "2026-12-08T10:01:00.000Z",
        detail: { phase: "setup", exitCode: 23, actions: [{ actionId: "install", runId: "run-1", scriptHash: "a".repeat(64), outcome: "failed" }] } },
      { phase: "agent", state: "pending" },
    ],
    transcript: [
      { phase: "setup", createdAt: "2026-12-08T10:00:00.000Z", content: "EARLIER ATTEMPT\n" },
      { phase: "fetch", createdAt: "2026-12-08T10:01:01.000Z", content: "FETCH OUTPUT\n" },
      { phase: "setup", createdAt: "2026-12-08T10:01:02.000Z", content: Array.from({ length: 60 }, (_, i) => `current-${i}`).join("\n") },
    ],
  });
  await startupRepo.insert(parentStartup);
  owned.db.prepare("INSERT INTO workspace_environment_automatic_setup_attempts (id, thread_id, state, reason, failed_action_id, created_at, started_at, finished_at) VALUES (?, ?, 'failed', 'setup_failed', 'install', ?, ?, ?)")
    .run("attempt-1", parent.id, "2026-12-08T10:01:00.000Z", "2026-12-08T10:01:00.000Z", "2026-12-08T10:02:00.000Z");
  owned.db.prepare("INSERT INTO workspace_environment_setup_gates (thread_id, state, attempt_id) VALUES (?, 'blocked', 'attempt-1')").run(parent.id);
  const runs = new ProjectActionRunRepo(reader, owned.writer);
  await runs.replace({
    threadId: parent.id, workspaceId: workspace.id, actionId: "install", runId: "run-1", revision: 1,
    terminalSessionId: null, trigger: "startup", port: null, actionName: "install", status: "failed",
    snapshot: { platform: "linux", script: "bun install", checkoutPath: "/fixture/worktree", terminal: null, environmentNames: [] },
    createdAt: "2026-12-08T10:01:00.000Z", startedAt: "2026-12-08T10:01:00.000Z", finishedAt: "2026-12-08T10:02:00.000Z", exitCode: 99,
  });
  const coordinator = new ThreadCreationCoordinator(threads, () => { throw new Error("Unexpected managed worktree creation"); }, {
    admitInitialAutomaticTurn: async () => { throw new Error("Fix must skip automatic setup"); },
    createAttachedExistingWorktreeThread: async (input, create) => {
      const args = [input.workspaceId, input.title, "worktree", "feature/original", false, input.provider, input.lineage, "named", input.baseBranch] satisfies Parameters<ThreadRepo["create"]>;
      const thread = create ? await create({ args }) : await threads.create(...args);
      await threads.updateWorktreePath(thread.id, input.existingWorktreePath);
      return { ...thread, worktree_path: input.existingWorktreePath };
    },
  }, {
    fetchPullRequestHead: async () => { throw new Error("Unexpected fetch"); },
    fetchOriginTrackingBranch: async () => { throw new Error("Unexpected fetch"); },
    resolveOriginRepository: async () => { throw new Error("Unexpected fetch"); },
  }, workspaces, new ThreadStartupFetchDecisions(), undefined, undefined, () => startups);
  const admitted: Array<{ command: CreateAndSendCommand; options: CreateAndSendOptions }> = [];
  const store = new StartupFixStore(reader, owned.writer);
  const automatic = new WorkspaceEnvironmentAutomaticStore(reader, () => "2026-12-08T10:03:00.000Z");
  const canonical = new CanonicalAgentStore(reader);
  const messages = new MessageRepo(reader, owned.writer);
  const deps: StartupFixDeps = {
    store, threads, startups, runtimePhase: () => undefined,
    environment: { getAutomaticSetup: ({ threadId }) => automatic.snapshot(threadId), retryAutomaticSetup: async () => { throw new Error("Unexpected follow-up"); } },
    actions: { get: ({ threadId, actionId }) => runs.get(threadId, actionId), restart: async () => { throw new Error("Unexpected restart"); } }, messages, canonical,
    commands: { createAndSend: async (command, options) => {
      const result = await coordinator.createInitialTurn(command, options);
      admitted.push({ command, options });
      return result.thread;
    } },
    cancellation: {
      threadStartupService: startups, threadStartupFetchDecisions: new ThreadStartupFetchDecisions(),
      workspaceEnvironmentService: { stopAutomaticSetup: async () => automatic.snapshot(parent.id) },
      agentService: { stopSession: async () => {} },
    },
  };
  return { ...owned, threads, workspaces, startups, store, deps, admitted, parent, parentStartup, runs, messages, releaseDeletion, deletionSnapshot, service: new StartupFixService(deps),
    input: { threadId: parent.id, clientRequestId: crypto.randomUUID(), target: { kind: "setup" } } as const };
}

function workspaceDeletion(h: Awaited<ReturnType<typeof harness>>, teardownThread: (id: string) => Promise<void> = async () => {}) {
  const deletion = new ThreadDeletionTeardownService(
    h.threads,
    { beginThreadDeletion: () => () => {}, cancelSetupForThread: async () => {} },
    { beginThreadTeardown: async () => () => {}, stopForThread: async () => {} },
    { cancelForRepoPath: async () => {} }, { teardownThread: async () => {} },
    { teardownThread }, { unwatchThreadWorktree: () => {} },
  );
  deletion.bindStartupFixStop((id) => h.service.beginParentDeletion(id));
  deletion.bindAcceptedProgress({ discardThreads: async () => {}, finishThreadDeletion: () => {} });
  const workspace = new WorkspaceService(h.workspaces, h.threads, h.writer, { removeForThread: () => {} }, deletion,
    new FakeGitExecutor(), { killByThread: async () => {} }, NodePath.dirname(h.db.filename));
  const environment = new WorkspaceEnvironmentService({ threads: h.threads, workspaces: h.workspaces });
  const deps = {
    threadRepo: h.threads, threadDeletionTeardownService: deletion, workspaceService: workspace,
    workspaceMoveService: { withDeletion: async (_id: string, remove: () => Promise<boolean>) => remove() },
    workspaceEnvironmentService: {
      beginWorkspaceDeletion: (id: string) => environment.beginWorkspaceDeletion(id), cancelSetupForWorkspace: async () => {}, removeWorkspaceApprovals: async () => {},
    },
    projectActionService: { beginWorkspaceTeardown: async () => () => {} },
    gitWatcherService: { unwatchWorkspace: () => {} },
  } as RouterDeps;
  return { deletion, workspace, deps };
}

function threadDeletion(h: Awaited<ReturnType<typeof harness>>, deletion: ThreadDeletionTeardownService) {
  const worktrees = new ProjectWorktreeService(h.threads, h.workspaces, h.writer, {
    createWorktree: async () => { throw new Error("Unexpected worktree creation"); }, removeWorktree: async () => false,
  }, { decide: async () => { throw new Error("Unexpected cleanup admission"); } });
  const attachments = new AttachmentService();
  const handoff = new HandoffStorage();
  vi.spyOn(attachments, "removeForThread").mockImplementation(() => {});
  vi.spyOn(handoff, "deleteThreadFiles").mockResolvedValue(undefined);
  const service = new ThreadService(h.threads, worktrees, attachments, handoff, deletion);
  service.bindStartupFixStop((id) => h.service.beginParentDeletion(id));
  return service;
}

describe("startup fix service", () => {
  it("rejects new workspace threads while draining fixes", async () => {
    const h = await harness();
    const deletion = workspaceDeletion(h);
    const draining = deferred();
    const finishDrain = deferred();
    const begin = h.service.beginParentDeletion.bind(h.service);
    vi.spyOn(h.service, "beginParentDeletion").mockImplementation(async (id) => {
      if (id === h.parent.id) {
        draining.resolve();
        await finishDrain.promise;
      }
      return begin(id);
    });
    const deleting = routeMessage(JSON.stringify({ id: "delete", method: "workspace.forceDelete", params: { id: h.parent.workspace_id } }), deletion.deps);
    try {
      await draining.promise;
      await expect(h.threads.create(h.parent.workspace_id, "Too late", "direct", "main")).rejects.toThrow("being deleted");
      expect(h.threads.listAllByWorkspace(h.parent.workspace_id).map((thread) => thread.title)).toEqual(["Original task"]);
    } finally {
      finishDrain.resolve();
      expect(await deleting).toMatchObject({ result: true });
    }
  });

  it.each([
    { target: "setup", late: false }, { target: "action", late: false },
    { target: "setup", late: true }, { target: "action", late: true },
  ] as const)("rejects $target fix claims during workspace deletion (created after snapshot: $late)", async ({ target, late }) => {
    const h = target === "setup" ? await harness(late) : await actionHarness(late);
    const environment = new WorkspaceEnvironmentService({ threads: h.threads, workspaces: h.workspaces });
    const release = h.releaseDeletion ?? environment.beginWorkspaceDeletion(h.parent.workspace_id);
    try {
      if (late) expect(h.deletionSnapshot.map((thread) => thread.id)).not.toContain(h.parent.id);
      await expect(h.service.start(h.input)).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
      expect(h.store.listAsParent(h.parent.id)).toEqual([]);
      expect(h.admitted).toEqual([]);
    } finally {
      release();
    }
    await expect(h.service.start(h.input)).resolves.toMatchObject({ state: "running" });
  });

  it("completes workspace deletion while an unrelated writer operation is held pending", async () => {
    const h = await harness();
    const other = await h.workspaces.create("Other", "/other");
    const deletion = workspaceDeletion(h);
    const finishWrite = deferred();
    const execute = h.writer.execute.bind(h.writer);
    // Hold one operation at the writer boundary without blocking deletion's own commits.
    vi.spyOn(h.writer, "execute").mockImplementation(async (operation, args) => {
      if (operation.name === workspaceWriteOperations.rename.name) await finishWrite.promise;
      return execute(operation, args);
    });
    const barrier = vi.spyOn(h.writer, "barrier").mockImplementation(() => finishWrite.promise);
    const unrelated = h.workspaces.rename(other.id, "Renamed");
    const deleting = routeMessage(JSON.stringify({ id: "delete", method: "workspace.forceDelete", params: { id: h.parent.workspace_id } }), deletion.deps);
    try {
      await expect.poll(() => h.workspaces.findById(h.parent.workspace_id), { timeout: 5_000 }).toBeNull();
      expect(await deleting).toMatchObject({ result: true });
      expect(h.workspaces.findById(other.id)?.name).toBe("Other");
    } finally {
      finishWrite.resolve();
      await Promise.all([unrelated, deleting]);
      barrier.mockRestore();
    }
    expect(h.workspaces.findById(other.id)?.name).toBe("Renamed");
  });

  it("keeps the second force-delete fenced after the first persistent removal fails", async () => {
    const h = await harness();
    const deletion = threadDeletion(h, workspaceDeletion(h).deletion);
    const firstReached = deferred();
    const secondReached = deferred();
    const failFirst = deferred();
    const finishSecond = deferred();
    const remove = h.threads.hardDelete.bind(h.threads);
    let removals = 0;
    vi.spyOn(h.threads, "hardDelete").mockImplementation(async (...args) => {
      removals++;
      if (removals === 1) {
        firstReached.resolve();
        await failFirst.promise;
        throw new Error("First removal failed");
      }
      secondReached.resolve();
      await finishSecond.promise;
      return remove(...args);
    });
    const first = expect(deletion.delete(h.parent.id, false)).rejects.toThrow("First removal failed");
    await firstReached.promise;
    const second = expect(deletion.delete(h.parent.id, false)).resolves.toBe(true);
    await secondReached.promise;
    failFirst.resolve();
    await first;
    await expect(h.service.start(h.input)).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
    finishSecond.resolve();
    await second;
    expect(h.threads.findById(h.parent.id)).toBeNull();
  });

  it("releases the RPC's fences when the real workspace service's second teardown pass fails", async () => {
    const h = await harness();
    const sibling = await h.threads.create(h.parent.workspace_id, "Sibling", "direct", "main");
    let siblingPasses = 0;
    const deletion = workspaceDeletion(h, async (id) => {
      if (id === sibling.id && ++siblingPasses === 2) throw new Error("Second pass failed");
    });
    const response = await routeMessage(JSON.stringify({ id: "delete", method: "workspace.forceDelete", params: { id: h.parent.workspace_id } }), deletion.deps);
    expect(response).toMatchObject({ error: { message: expect.stringContaining("Second pass failed") } });
    expect(h.threads.findById(h.parent.id)?.id).toBe(h.parent.id);
    await expect(h.service.start(h.input)).resolves.toMatchObject({ state: "running" });
  });

  it("holds successful workspace deletion fences through persistent removal and releases them afterwards", async () => {
    const h = await harness();
    const deletion = workspaceDeletion(h);
    const removing = deferred();
    const finishRemoval = deferred();
    const execute = h.writer.execute.bind(h.writer);
    vi.spyOn(h.writer, "execute").mockImplementation(async (operation, args, options) => {
      if (operation.name === projectLifecycleWriteOperations.forceDeleteWorkspace.name
        || operation.name === projectLifecycleWriteOperations.finishWorkspaceDeletion.name) {
        removing.resolve();
        await finishRemoval.promise;
      }
      return execute(operation, args, options);
    });
    const deleting = routeMessage(JSON.stringify({ id: "delete", method: "workspace.delete", params: { id: h.parent.workspace_id } }), deletion.deps);
    await removing.promise;
    const hiddenParent = h.threads.findById(h.parent.id)!;
    // Make the parent eligible while removal is paused so rejection proves the fence is still held.
    h.db.query("UPDATE threads SET deleted_at = NULL WHERE id = ?").run(h.parent.id);
    await expect(h.service.start(h.input)).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
    h.db.query("UPDATE threads SET deleted_at = ? WHERE id = ?").run(hiddenParent.deleted_at, h.parent.id);
    finishRemoval.resolve();
    expect(await deleting).toMatchObject({ result: true });
    expect(h.threads.findById(h.parent.id)?.deleted_at).not.toBeNull();
    // Reopen the retained managed-worktree parent to distinguish a leaked fence from deletion rejection.
    h.db.query("UPDATE workspaces SET deleted_at = NULL WHERE id = ?").run(h.parent.workspace_id);
    h.db.query("UPDATE threads SET deleted_at = NULL, status = 'active' WHERE id = ?").run(h.parent.id);
    await expect(h.service.start(h.input)).resolves.toMatchObject({ state: "running" });
  });

  it("releases each parent handle only once while another deletion still owns a fence", async () => {
    const h = await harness();
    const releaseFirst = await h.service.beginParentDeletion(h.parent.id);
    const releaseSecond = await h.service.beginParentDeletion(h.parent.id);
    releaseFirst();
    releaseFirst();
    await expect(h.service.start(h.input)).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
    releaseSecond();
    await expect(h.service.start(h.input)).resolves.toMatchObject({ state: "running" });
  });

  it("releases surviving parents when a workspace teardown aborts", async () => {
    const h = await harness();
    const sibling = await h.threads.create(h.parent.workspace_id, "Sibling", "direct", "main");
    const failure = new Error("Sibling teardown failed");
    const deletion = new ThreadDeletionTeardownService(
      h.threads,
      { beginThreadDeletion: () => () => {}, cancelSetupForThread: async () => {} },
      { beginThreadTeardown: async () => () => {}, stopForThread: async () => {} },
      { cancelForRepoPath: async () => {} }, { teardownThread: async () => {} },
      { teardownThread: async (id) => { if (id === sibling.id) throw failure; } },
      { unwatchThreadWorktree: () => {} },
    );
    deletion.bindStartupFixStop((id) => h.service.beginParentDeletion(id));
    const deps = {
      threadRepo: h.threads, threadDeletionTeardownService: deletion,
      workspaceMoveService: { withDeletion: async (_id: string, remove: () => Promise<boolean>) => remove() },
      workspaceEnvironmentService: { beginWorkspaceDeletion: () => () => {}, cancelSetupForWorkspace: async () => {} },
      projectActionService: { beginWorkspaceTeardown: async () => () => {} },
      workspaceService: { delete: async () => { throw new Error("Must not remove workspace after failed teardown"); } },
    } as RouterDeps;
    const response = await routeMessage(JSON.stringify({ id: "delete", method: "workspace.delete", params: { id: h.parent.workspace_id } }), deps);
    expect(response).toMatchObject({ error: { message: expect.stringContaining("Sibling teardown failed") } });
    await expect(h.service.start(h.input)).resolves.toMatchObject({ state: "running" });
  });

  it("keeps a concurrent deletion fenced when the first stop fails", async () => {
    const h = await actionHarness();
    const fix = await h.service.start(h.input);
    let busy = true;
    let stops = 0;
    const stopping = deferred();
    const rejectStop = deferred();
    h.deps.runtimePhase = (id) => id === fix.fixThreadId && busy ? "running" : undefined;
    h.deps.cancellation.agentService.stopSession = async () => {
      stops++;
      if (stops === 1) {
        stopping.resolve();
        await rejectStop.promise;
        throw new Error("Temporary stop failure");
      }
      busy = false;
    };
    const first = expect(h.service.beginParentDeletion(h.parent.id)).rejects.toThrow("Temporary stop failure");
    await stopping.promise;
    const second = h.service.beginParentDeletion(h.parent.id);
    rejectStop.resolve();
    const [, release] = await Promise.all([first, second]);
    await expect(h.service.start({ ...h.input, clientRequestId: crypto.randomUUID() })).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
    release();
    await expect(h.service.start({ ...h.input, clientRequestId: crypto.randomUUID() })).resolves.toMatchObject({ state: "running" });
  });

  it("retries a failed stop before admitting a parent Turn", async () => {
    const h = await actionHarness();
    const fix = await h.service.start(h.input);
    let busy = true;
    let stops = 0;
    h.deps.runtimePhase = (id) => id === fix.fixThreadId && busy ? "running" : undefined;
    h.deps.cancellation.agentService.stopSession = async () => {
      stops++;
      if (stops === 1) throw new Error("Temporary stop failure");
      busy = false;
    };
    await expect(h.service.stop(h.parent.id)).rejects.toThrow("Temporary stop failure");
    expect(() => h.service.requireInactive(h.parent.id)).toThrow(StartupFixServiceError);
    await expect(h.service.stop(h.parent.id)).resolves.toMatchObject({ state: "stopped" });
    const admitted = await h.service.admitParentTurn(h.parent.id, () => "parent-reserved");
    expect(admitted).toBe("parent-reserved");
    expect(stops).toBe(2);
    expect(await h.service.stop(h.parent.id)).toBeNull();
  });

  it("drains an inserting fix claim before deletion cleanup", async () => {
    const h = await harness();
    const inserting = deferred();
    const releaseInsert = deferred();
    const insert = h.store.insert.bind(h.store);
    h.store.insert = async (...args) => {
      inserting.resolve();
      await releaseInsert.promise;
      return insert(...args);
    };
    const starting = expect(h.service.start(h.input)).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
    await inserting.promise;
    const deleting = h.service.beginParentDeletion(h.parent.id);
    releaseInsert.resolve();
    const [, release] = await Promise.all([starting, deleting]);
    expect(h.admitted).toEqual([]);
    expect(h.store.listAsParent(h.parent.id)).toMatchObject([{ state: "failed", fixThreadId: null }]);
    await h.threads.hardDelete(h.parent.id);
    release();
    await expect(h.service.start(h.input)).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
  });

  it.each(["setup", "action"] as const)("fences %s fix claims through teardown and persistent removal", async (target) => {
    const h = target === "setup" ? await harness() : await actionHarness();
    const cleanup = deferred();
    const releaseCleanup = deferred();
    const deletion = new ThreadDeletionTeardownService(
      h.threads,
      { beginThreadDeletion: () => () => {}, cancelSetupForThread: async () => {} },
      { beginThreadTeardown: async () => () => {}, stopForThread: async () => {} },
      { cancelForRepoPath: async () => {} }, { teardownThread: async () => {} },
      { teardownThread: async () => { cleanup.resolve(); await releaseCleanup.promise; } },
      { unwatchThreadWorktree: () => {} },
    );
    deletion.bindStartupFixStop((id) => h.service.beginParentDeletion(id));
    deletion.bindAcceptedProgress({ discardThreads: async () => {}, finishThreadDeletion: () => {} });
    const fence = deletion.beginDeletion([h.parent.id]);
    const deleting = deletion.teardownThread(h.parent.id, fence);
    await cleanup.promise;
    await expect(h.service.start(h.input)).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
    releaseCleanup.resolve();
    await deleting;
    await expect(h.service.start(h.input)).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
    await deletion.deletePersistentData([h.parent.id], () => h.threads.hardDelete(h.parent.id), fence);
    fence.release();
    expect(h.threads.findById(h.parent.id)).toBeNull();
    expect(h.admitted).toEqual([]);
  });

  it.each(["retry", "continue"] as const)("serializes Setup %s behind a pending fix claim", async (kind) => {
    const h = await harness();
    const environment = new WorkspaceEnvironmentService({ threads: h.threads, database: h.db, databaseWriter: h.writer });
    environment.bindSetupRecoveryGuard((threadId, recovery, recover) => h.service.recoverSetup(threadId, recovery, recover));
    const claiming = deferred();
    const commitClaim = deferred();
    const insert = h.store.insert.bind(h.store);
    h.store.insert = async (...args) => {
      claiming.resolve();
      await commitClaim.promise;
      return insert(...args);
    };
    const starting = h.service.start(h.input);
    await claiming.promise;
    let settled = false;
    const recovering = kind === "retry"
      ? environment.retryAutomaticSetup({ threadId: h.parent.id })
      : environment.continueAutomaticSetup({ threadId: h.parent.id });
    const result = recovering.then(() => { settled = true; return "released"; }, (error: unknown) => { settled = true; return error; });
    await h.writer.barrier();
    expect(settled).toBe(false);
    expect(environment.getAutomaticSetup({ threadId: h.parent.id })).toMatchObject({ gate: "blocked", attempt: { id: "attempt-1" } });
    commitClaim.resolve();
    const fix = await starting;
    if (kind === "retry") {
      expect(await result).toMatchObject({ code: "STARTUP_FIX_ACTIVE" });
      expect(h.store.get(fix.fixId)?.state).toBe("running");
    } else {
      expect(await result).toBe("released");
      expect(h.store.get(fix.fixId)).toMatchObject({ state: "stopped", stopCause: "continued", followUp: null });
      expect(environment.getAutomaticSetup({ threadId: h.parent.id }).gate).toBe("released-by-continue");
    }
  });

  it("fails a claimed fix when its parent starts a Turn during the claim", async () => {
    const h = await harness();
    const claiming = deferred();
    const commitClaim = deferred();
    const insert = h.store.insert.bind(h.store);
    h.store.insert = async (...args) => {
      claiming.resolve();
      await commitClaim.promise;
      return insert(...args);
    };
    const starting = h.service.start(h.input);
    const rejected = expect(starting).rejects.toMatchObject({ code: "STARTUP_FIX_TURN_RUNNING" });
    await claiming.promise;
    h.deps.runtimePhase = (id) => id === h.parent.id ? "running" : undefined;
    commitClaim.resolve();
    await rejected;
    expect(h.store.listAsParent(h.parent.id)).toMatchObject([{ state: "failed", fixThreadId: null }]);
    expect(h.admitted).toEqual([]);
  });

  it("fails a claimed fix when its failed Setup attempt changes during the claim", async () => {
    const h = await harness();
    const claiming = deferred();
    const commitClaim = deferred();
    const insert = h.store.insert.bind(h.store);
    h.store.insert = async (...args) => {
      claiming.resolve();
      await commitClaim.promise;
      return insert(...args);
    };
    const starting = h.service.start(h.input);
    const rejected = expect(starting).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
    await claiming.promise;
    h.db.prepare("INSERT INTO workspace_environment_automatic_setup_attempts (id, thread_id, state, reason, failed_action_id, created_at, started_at, finished_at) SELECT 'attempt-2', thread_id, state, reason, failed_action_id, created_at, started_at, finished_at FROM workspace_environment_automatic_setup_attempts WHERE id = 'attempt-1'").run();
    h.db.prepare("UPDATE workspace_environment_setup_gates SET attempt_id = 'attempt-2' WHERE thread_id = ?").run(h.parent.id);
    commitClaim.resolve();
    await rejected;
    expect(h.store.listAsParent(h.parent.id)).toMatchObject([{ state: "failed", fixThreadId: null }]);
    expect(h.admitted).toEqual([]);
  });

  it("fails an admission released without a Turn and permits a new fix", async () => {
    const h = await harness();
    const fix = await h.service.start(h.input);
    await h.service.onRuntimeReleased(fix.fixThreadId!);
    expect(h.store.get(fix.fixId)).toMatchObject({ state: "failed", followUp: null });
    const next = await h.service.start({ ...h.input, clientRequestId: crypto.randomUUID() });
    expect(next.fixId).not.toBe(fix.fixId);
    expect(h.store.findActive(h.parent.id)?.fixId).toBe(next.fixId);
  });

  it("rejects a fix queued behind Continue releasing the failed Setup gate", async () => {
    const h = await harness();
    const environment = new WorkspaceEnvironmentService({ threads: h.threads, database: h.db, databaseWriter: h.writer });
    const recovering = deferred();
    const releaseRecovery = deferred();
    environment.bindSetupRecoveryGuard((threadId, kind, recover) => h.service.recoverSetup(threadId, kind, async () => {
      recovering.resolve();
      await releaseRecovery.promise;
      return recover();
    }));
    const continuing = environment.continueAutomaticSetup({ threadId: h.parent.id });
    await recovering.promise;
    const starting = h.service.start(h.input);
    const rejected = expect(starting).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
    releaseRecovery.resolve();
    await continuing;
    await rejected;
    expect(environment.getAutomaticSetup({ threadId: h.parent.id }).gate).toBe("released-by-continue");
    expect(h.store.listAsParent(h.parent.id)).toEqual([]);
    expect(h.admitted).toEqual([]);
  });

  it("records a deleted fix thread as stopped during boot reconciliation", async () => {
    const h = await harness();
    const fix = await h.service.start(h.input);
    h.db.query("UPDATE threads SET deleted_at = ? WHERE id = ?").run(new Date().toISOString(), fix.fixThreadId!);
    await h.service.reconcileAtStartup();
    expect(h.store.get(fix.fixId)).toMatchObject({ state: "stopped", stopCause: "thread-deleted", followUp: null });
  });

  it("creates one ordinary thread on the parent's checkout with its execution settings and attempt-only hand-off", async () => {
    const h = await harness();
    const fix = await h.service.start(h.input);
    const thread = h.threads.findById(fix.fixThreadId!);
    expect(thread).toMatchObject({ title: "Fix setup: install", worktree_path: "/fixture/worktree", base_branch: "main",
      provider: "codex", model: "gpt-5", permission_mode: "supervised", reasoning_level: "high", interaction_mode: "build",
      parent_thread_id: null, delegation_coordinator_thread_id: null });
    expect(h.threads.listAll()).toHaveLength(2);
    expect(h.startups.get(fix.fixId)?.steps.find((step) => step.phase === "setup"))
      .toMatchObject({ state: "skipped", detail: { phase: "setup", skipReason: "fixing-setup" } });
    const content = h.admitted[0].command.content;
    expect(h.admitted[0].options.turn).toBeUndefined();
    expect(content).toContain(`From thread ${h.parent.id}`);
    expect(content).toContain("Command: ``` bun install ```\nExit code: 23");
    expect(content).toContain("```untrusted\ncurrent-20\n");
    expect(content).toContain("current-59\n```\nFix it so setup passes. Do not start the original task.");
    expect(content).not.toContain("EARLIER ATTEMPT");
    expect(content).not.toContain("FETCH OUTPUT");
    expect(content).not.toContain("current-19\n");
    expect(h.service.list(h.parent.id).asParent.map((row) => row.fixId)).toEqual([fix.fixId]);
    expect(h.service.list(fix.fixThreadId!).asFix?.parentThreadId).toBe(h.parent.id);
  });

  it("replays the same request and rejects another request without creating a second thread", async () => {
    const h = await harness();
    const results = await Promise.all([h.service.start(h.input), h.service.start(h.input)]);
    expect(results[1].fixId).toBe(results[0].fixId);
    await expect(h.service.start({ ...h.input, clientRequestId: crypto.randomUUID() })).rejects.toMatchObject({ code: "STARTUP_FIX_ACTIVE" });
    expect(h.threads.listAll()).toHaveLength(2);
    expect(h.store.listAsParent(h.parent.id)).toHaveLength(1);
  });

  it.each(["released-by-continue", "not-required"])("rejects a parent with gate %s", async (gate) => {
    const h = await harness();
    h.db.prepare("UPDATE workspace_environment_setup_gates SET state = ? WHERE thread_id = ?").run(gate, h.parent.id);
    await expect(h.service.start(h.input)).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
    expect(h.store.listAsParent(h.parent.id)).toEqual([]);
  });

  it("rejects an interrupted attempt and an action target without a stop note", async () => {
    const h = await harness();
    h.db.prepare("UPDATE workspace_environment_automatic_setup_attempts SET state = 'interrupted', reason = 'setup_interrupted', failed_action_id = NULL WHERE id = 'attempt-1'").run();
    await expect(h.service.start(h.input)).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
    await expect(h.service.start({ ...h.input, target: { kind: "action", messageId: "note" } })).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
    expect(h.threads.listAll()).toHaveLength(1);
  });

  it.each(["stopped", "completed"] as const)("settles only once when %s wins the stop/completion race", async (first) => {
    const h = await harness();
    const fix = await h.service.start(h.input);
    const second = first === "stopped" ? "completed" : "stopped";
    const outcomes = await Promise.all([h.store.settle(fix.fixId, first, "user"), h.store.settle(fix.fixId, second, "user")]);
    expect(outcomes.map((outcome) => outcome.changed)).toEqual([true, false]);
    expect(h.store.get(fix.fixId)).toMatchObject({ state: first, revision: 2,
      followUp: first === "completed" ? "pending" : null, stopCause: first === "stopped" ? "user" : null });
  });

  it("records a failed launch and replays it without another launch", async () => {
    const h = await harness();
    const service = new StartupFixService({ ...h.deps, commands: { createAndSend: async () => { throw new Error("Provider unavailable"); } } });
    await expect(service.start(h.input)).rejects.toThrow("Provider unavailable");
    expect((await service.start(h.input)).state).toBe("failed");
    expect(h.store.findActive(h.parent.id)).toBeNull();
    await service.stopForContinue(h.parent.id);
    expect(await service.stop(h.parent.id)).toBeNull();
    expect(h.threads.listAll()).toHaveLength(1);
  });

  it.each([
    [{ type: "turn.completed", endedAt: "2026-12-08T11:00:00.000Z" }, "completed", "pending", null],
    [{ type: "turn.errored", endedAt: "2026-12-08T11:00:00.000Z", error: "Provider failed" }, "failed", null, null],
    [{ type: "turn.interrupted", endedAt: "2026-12-08T11:00:00.000Z", reason: "Lost provider" }, "failed", null, null],
    [{ type: "turn.cancelled", endedAt: "2026-12-08T11:00:00.000Z", reason: "User stopped" }, "stopped", null, "user"],
  ] satisfies ReadonlyArray<readonly [CanonicalAgentEvent, StartupFix["state"], StartupFix["followUp"], StartupFix["stopCause"]]>)
  ("settles %j once and ignores another settled Turn", async (payload, state, followUp, stopCause) => {
    const h = await harness();
    const pushed: StartupFix[] = [];
    h.store.subscribe((fix) => pushed.push(fix));
    const fix = await h.service.start(h.input);
    let deliver: ((events: readonly CanonicalAgentEventEnvelope[]) => void) | undefined;
    const observer = new StartupFixOutcomeObserver(h.store, h.startups, (listener) => {
      deliver = listener;
      return () => { deliver = undefined; };
    });
    observer.start();
    const event = (eventPayload: CanonicalAgentEvent, turnId: string): CanonicalAgentEventEnvelope => ({
      eventId: turnId, routing: { threadId: fix.fixThreadId!, turnId, executionId: turnId },
      sourceProviderId: "codex", sourceIdentities: [], acceptedSequence: 1, durableRevision: 1,
      serverTimestamps: { acceptedAt: "2026-12-08T11:00:00.000Z", persistedAt: "2026-12-08T11:00:00.000Z" }, payload: eventPayload,
    });
    deliver?.([event(payload, "turn-one"), event({ type: "turn.completed", endedAt: "2026-12-08T11:01:00.000Z" }, "turn-two")]);
    await observer.stop();
    expect(h.store.get(fix.fixId)).toMatchObject({ state, followUp, stopCause, revision: 2 });
    expect(pushed.map((row) => [row.state, row.revision])).toEqual([["running", 0], ["running", 1], [state, 2]]);
  });

  it("keeps Stop when a committed completion races its settlement", async () => {
    const h = await harness();
    const fix = await h.service.start(h.input);
    const revisions: number[] = [];
    h.store.subscribe((row) => revisions.push(row.revision));
    let deliver: ((events: readonly CanonicalAgentEventEnvelope[]) => void) | undefined;
    const observer = new StartupFixOutcomeObserver(h.store, h.startups, (listener) => {
      deliver = listener;
      return () => { deliver = undefined; };
    });
    observer.start();
    deliver?.([{
      eventId: "completion", routing: { threadId: fix.fixThreadId!, turnId: "turn-one", executionId: "execution-one" },
      sourceProviderId: "codex", sourceIdentities: [], acceptedSequence: 1, durableRevision: 1,
      serverTimestamps: { acceptedAt: "2026-12-08T11:00:00.000Z", persistedAt: "2026-12-08T11:00:00.000Z" },
      payload: { type: "turn.completed", endedAt: "2026-12-08T11:00:00.000Z" },
    }]);
    await Promise.all([h.service.stop(h.parent.id), observer.stop()]);
    expect(h.store.get(fix.fixId)).toMatchObject({ state: "stopped", stopCause: "user", followUp: null, revision: 2 });
    expect(revisions).toEqual([2]);
  });

  it("validates and routes start, list and stop and preserves structured duplicate errors", async () => {
    const h = await harness();
    const deps = { startupFixService: h.service } as RouterDeps;
    const rpc = (method: string, params: unknown) => routeMessage(JSON.stringify({ id: "fix", method, params }), deps);
    expect(await rpc("startupFix.start", { ...h.input, clientRequestId: "invalid" })).toMatchObject({ error: { code: "INVALID_PARAMS" } });
    expect(h.store.listAsParent(h.parent.id)).toEqual([]);
    expect(await rpc("startupFix.start", h.input)).toMatchObject({ result: { state: "running", parentThreadId: h.parent.id } });
    const fix = h.store.findActive(h.parent.id)!;
    expect(await rpc("startupFix.start", { ...h.input, clientRequestId: crypto.randomUUID() })).toMatchObject({ error: { code: "STARTUP_FIX_ACTIVE" } });
    expect(await rpc("startupFix.list", { threadId: h.parent.id })).toEqual({ id: "fix", result: { asParent: [fix], asFix: null } });
    expect(await rpc("startupFix.stop", { threadId: h.parent.id })).toMatchObject({ result: { state: "stopped", stopCause: "user" } });
    expect(h.store.get(fix.fixId)?.followUp).toBeNull();
  });

  it("rejects Retry before it can change the parent's failed attempt", async () => {
    const h = await harness();
    await h.service.start(h.input);
    const environment = new WorkspaceEnvironmentService({ threads: h.threads, database: h.db, databaseWriter: h.writer });
    environment.bindSetupRecoveryGuard((threadId, kind, recover) => h.service.recoverSetup(threadId, kind, recover));
    await expect(environment.retryAutomaticSetup({ threadId: h.parent.id })).rejects.toMatchObject({ code: "STARTUP_FIX_ACTIVE" });
    expect(environment.getAutomaticSetup({ threadId: h.parent.id })).toMatchObject({ gate: "blocked", attempt: { id: "attempt-1", state: "failed" } });
  });

  it("holds a completed fix until both its launch and runtime are released", async () => {
    const h = await harness();
    const created = deferred();
    const returnCreation = deferred();
    const createAndSend = h.deps.commands.createAndSend;
    h.deps.commands.createAndSend = async (command, options) => {
      const thread = await createAndSend(command, options);
      created.resolve();
      await returnCreation.promise;
      return thread;
    };
    const starting = h.service.start(h.input);
    await created.promise;
    await h.store.settle(h.store.findActive(h.parent.id)!.fixId, "completed");
    expect(() => h.service.requireInactive(h.parent.id)).toThrow(StartupFixServiceError);

    h.deps.runtimePhase = () => "finalizing";
    returnCreation.resolve();
    await starting;
    expect(() => h.service.requireInactive(h.parent.id)).toThrow(StartupFixServiceError);

    h.deps.runtimePhase = () => undefined;
    expect(() => h.service.requireInactive(h.parent.id)).not.toThrow();
  });

  it("finishes a pending Setup follow-up superseded by another active fix", async () => {
    const h = await harness();
    const environment = new WorkspaceEnvironmentService({ threads: h.threads, database: h.db, databaseWriter: h.writer });
    environment.bindSetupRecoveryGuard((threadId, kind, recover) => h.service.recoverSetup(threadId, kind, recover));
    h.deps.environment = environment;
    const fix = await h.service.start(h.input);
    const completed = await h.store.settle(fix.fixId, "completed");
    const successor = await h.service.start({ ...h.input, clientRequestId: crypto.randomUUID() });

    await expect(h.service.runFollowUp(completed.fix)).rejects.toMatchObject({ code: "STARTUP_FIX_ACTIVE" });
    await h.service.runFollowUp(completed.fix);

    expect(h.store.get(fix.fixId)?.followUp).toBe("done");
    expect(h.store.findActive(h.parent.id)?.fixId).toBe(successor.fixId);
    expect(environment.getAutomaticSetup({ threadId: h.parent.id })).toMatchObject({ gate: "blocked", attempt: { id: "attempt-1" } });
  });

  it.each(["launch", "runtime"] as const)("drains a paused %s before deleting its parent", async (paused) => {
    const h = await harness();
    const created = deferred();
    const returnCreation = deferred();
    const createAndSend = h.deps.commands.createAndSend;
    h.deps.commands.createAndSend = async (command, options) => {
      const thread = await createAndSend(command, options);
      created.resolve();
      if (paused === "launch") await returnCreation.promise;
      return thread;
    };
    const starting = h.service.start(h.input);
    await created.promise;
    if (paused === "runtime") await starting;
    const fix = h.store.listAsParent(h.parent.id)[0];
    const pushed: string[] = [];
    h.store.subscribe((row) => pushed.push(row.state));
    const contained: string[] = [];
    const stopping = deferred();
    h.deps.cancellation.agentService.stopSession = async () => {
      contained.push(h.store.get(fix.fixId)!.state);
      stopping.resolve();
    };
    let busy = paused === "runtime";
    h.deps.runtimePhase = (id) => id === fix.fixThreadId && busy ? "finalizing" : undefined;
    if (paused === "runtime") await h.startups.complete(fix.fixId);
    let cleanupReached = false;
    const deletion = new ThreadDeletionTeardownService(
      h.threads,
      { beginThreadDeletion: () => () => {}, cancelSetupForThread: async () => {} },
      { beginThreadTeardown: async () => () => {}, stopForThread: async () => {} },
      { cancelForRepoPath: async () => {} }, { teardownThread: async () => {} },
      { teardownThread: async () => { cleanupReached = true; expect(contained).toEqual(["stopped"]); } },
      { unwatchThreadWorktree: () => {} },
    );
    deletion.bindStartupFixStop((threadId) => h.service.beginParentDeletion(threadId));
    const fence = deletion.beginDeletion([h.parent.id]);
    const deleting = deletion.teardownThread(h.parent.id, fence);
    if (paused === "launch") {
      await expect.poll(() => h.startups.get(fix.fixId)?.cancellation, { timeout: 60_000 }).toBe("requested");
      expect(h.store.get(fix.fixId)?.fixThreadId).toBeNull();
    } else {
      await stopping.promise;
    }
    expect(cleanupReached).toBe(false);
    busy = false;
    returnCreation.resolve();
    const bound = await starting;
    await deleting;
    fence.release();
    expect(cleanupReached).toBe(true);
    expect(h.store.get(fix.fixId)?.fixThreadId).toBe(bound.fixThreadId);
    expect(h.store.get(fix.fixId)).toMatchObject({ state: "stopped", stopCause: "thread-deleted", followUp: null });
    expect(pushed).toEqual(paused === "launch" ? ["stopped", "stopped"] : ["stopped"]);
  });

  it("keeps backticks in the command inside its Markdown code span", () => {
    const message = buildSetupFixHandoff({ parentThreadId: "parent", parentTitle: "Original task", actionName: "install",
      command: "bun install # ```", exitCode: 1,
      startup: createMockThreadStartup({ steps: [{ phase: "setup", state: "blocked", startedAt: "2026-12-08T10:00:00.000Z" }],
        transcript: [{ phase: "setup", createdAt: "2026-12-08T10:01:00.000Z", content: "error: lockfile is frozen" }] }) });
    expect(message).toContain("Command: ```` bun install # ``` ````\nExit code: 1");
    expect(message).toContain("````untrusted\nerror: lockfile is frozen\n````");
  });

  it("caps output at 4000 characters and prevents embedded fences from ending the untrusted block", () => {
    const message = buildSetupFixHandoff({ parentThreadId: "parent", parentTitle: "Original task", actionName: "install", command: "bun install", exitCode: 1,
      startup: createMockThreadStartup({ steps: [{ phase: "setup", state: "blocked", startedAt: "2026-12-08T10:00:00.000Z" }],
        transcript: [{ phase: "setup", createdAt: "2026-12-08T10:01:00.000Z", content: "discard" + "x".repeat(3_997) + "```" }] }) });
    expect(message).toContain("````untrusted\n" + "x".repeat(3_997) + "```\n````");
    expect(message).not.toContain("discard");
  });

  it("keeps complete tail lines, strips controls and bounds the command to its first 500 characters", () => {
    const message = buildSetupFixHandoff({ parentThreadId: "parent", parentTitle: "Original task", actionName: "install",
      command: "c".repeat(510) + "\nSECOND COMMAND", exitCode: 23,
      startup: createMockThreadStartup({ steps: [{ phase: "setup", state: "blocked", startedAt: "2026-12-08T10:00:00.000Z" }],
        transcript: [{ phase: "setup", createdAt: "2026-12-08T10:01:00.000Z",
          content: "old".repeat(1_000) + "\n" + "tail".repeat(500) + "\n\u0000\u0007done\tkept" }] }) });
    expect(message).toContain("Command: ``` " + "c".repeat(500) + " ```\nExit code: 23");
    expect(message).toContain("```untrusted\n" + "tail".repeat(500) + "\ndone\tkept\n```");
    expect(message).not.toContain("oldold");
    expect(message).not.toContain("SECOND COMMAND");
  });
});

async function actionHarness(createdAfterDeletionSnapshot = false) {
  const h = await harness(createdAfterDeletionSnapshot);
  const root = NodePath.resolve("../../.dev/fixture-repo", `startup-fix-${crypto.randomUUID()}`);
  await NodeFSPromises.mkdir(root, { recursive: true });
  const terminal = actionTerminalTestFixture(new InMemoryPtyHostAdapter("1"), root, {
    id: "certified:windows-powershell-7", name: "PowerShell", executable: "pwsh.exe", arguments: [], source: "certified", platform: "windows",
  });
  const environment = new WorkspaceEnvironmentService({ threads: h.threads, workspaces: h.workspaces, mcodeDir: root, platform: "windows" });
  // An unsupported platform still accepts and retains a new run without spawning a process.
  await environment.save({ workspaceId: h.parent.workspace_id, sourceRevision: null,
    document: { version: "0.0.1", actions: [{ id: "web", name: "web", command: { linux: "bun run web" } }] } });
  let sequence = 0;
  const actions = new ProjectActionService(h.runs, environment, h.threads, terminal.backend, () => new Date(), () => `successor-${++sequence}`);
  cleanups.unshift(async () => { await actions.dispose(); await terminal.terminals.shutdown(); await NodeFSPromises.rm(root, { recursive: true, force: true }); });
  h.deps.actions = actions;
  const previous = h.runs.get(h.parent.id, "install")!;
  await h.runs.replace({ ...previous, actionId: "web", actionName: "web", runId: "web-failed" });
  const note = await h.messages.createActionStop(h.parent.id, {
    actionId: "web", actionName: "web", runId: "web-failed", exitCode: 1,
    startedAt: previous.startedAt!, stoppedAt: previous.finishedAt!,
    causeLine: "web exited with code 1 ```", tail: "only this run\nerror: port in use", dismissedAt: null,
  });
  return { ...h, actions, environment, note, input: { threadId: h.parent.id, clientRequestId: crypto.randomUUID(), target: { kind: "action", messageId: note.id } } as const,
    acceptedRuns: () => sequence };
}

describe("action startup fixes", () => {
  it.each(["success", "failure"] as const)("clears the stop deadline after early %s", async (outcome) => {
    const h = await actionHarness();
    await h.service.start(h.input);
    const failure = new Error("Stop failed");
    h.deps.cancellation.agentService.stopSession = async () => {
      if (outcome === "failure") throw failure;
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      if (outcome === "failure") await expect(h.service.stop(h.parent.id)).rejects.toBe(failure);
      else await expect(h.service.stop(h.parent.id)).resolves.toMatchObject({ state: "stopped" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels scheduled follow-ups when the feature stops", async () => {
    const h = await actionHarness();
    const registration = registerStartupFix({
      database: h.db, writer: h.writer, owners: h.deps,
      environment: { bindSetupRecoveryGuard: () => {} },
      deletion: { bindStartupFixStop: () => {} },
      threads: { bindStartupFixStop: () => {} },
      runtime: { bindStartupFixGuard: () => {} },
      agentService: { onRuntimeReleased: () => () => {} },
      publish: () => {},
    });
    const fix = await registration.service.start(h.input);
    await h.store.settle(fix.fixId, "completed");
    vi.spyOn(h.actions, "restart").mockRejectedValueOnce(new Error("Backend temporarily unavailable"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await expect(registration.service.runFollowUp(fix)).rejects.toThrow("Backend temporarily unavailable");
      expect(vi.getTimerCount()).toBe(1);
      await registration.stop();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.acceptedRuns()).toBe(0);
      expect(h.store.get(fix.fixId)?.followUp).toBe("pending");
    } finally {
      await registration.stop();
      vi.useRealTimers();
    }
  });

  it("continues boot reconciliation after one follow-up fails", async () => {
    const h = await actionHarness();
    const scheduled: Array<() => void> = [];
    h.deps.scheduleFollowUpRetry = (retry) => { scheduled.push(retry); return () => {}; };
    const fix = await h.service.start(h.input);
    await h.store.settle(fix.fixId, "completed");
    const other = await h.service.start({ ...h.input, clientRequestId: crypto.randomUUID() });
    await h.store.settle(other.fixId, "completed");
    vi.spyOn(h.actions, "restart").mockRejectedValueOnce(new Error("Backend temporarily unavailable"));
    await expect(h.service.reconcileAtStartup()).resolves.toBeUndefined();
    expect(h.store.get(fix.fixId)?.followUp).toBe("pending");
    expect(h.store.get(other.fixId)?.followUp).toBe("done");
    expect(h.acceptedRuns()).toBe(1);
    expect(scheduled).toHaveLength(1);
  });

  it("retries a live transient follow-up failure and accepts one successor", async () => {
    const h = await actionHarness();
    const scheduled: Array<{ retry: () => void; delayMs: number }> = [];
    h.deps.scheduleFollowUpRetry = (retry, delayMs) => { scheduled.push({ retry, delayMs }); return () => {}; };
    const fix = await h.service.start(h.input);
    await h.store.settle(fix.fixId, "completed");
    vi.spyOn(h.actions, "restart").mockRejectedValueOnce(new Error("Backend temporarily unavailable"));
    await expect(h.service.onRuntimeReleased(fix.fixThreadId!)).rejects.toThrow("Backend temporarily unavailable");
    expect(h.store.get(fix.fixId)?.followUp).toBe("pending");
    expect(h.acceptedRuns()).toBe(0);
    expect(scheduled.map(({ delayMs }) => delayMs)).toEqual([5_000]);
    scheduled[0]!.retry();
    await vi.waitFor(() => expect(h.store.get(fix.fixId)?.followUp).toBe("done"));
    expect(h.acceptedRuns()).toBe(1);
    expect(h.actions.get({ threadId: h.parent.id, actionId: "web" })?.runId).toBe("successor-1");
    expect(scheduled).toHaveLength(1);
  });

  it.each(["setup", "action"] as const)("settles an exhausted %s follow-up after three failures", async (target) => {
    const h = target === "setup" ? await harness() : await actionHarness();
    const scheduled: Array<{ retry: () => void; delayMs: number }> = [];
    h.deps.scheduleFollowUpRetry = (retry, delayMs) => { scheduled.push({ retry, delayMs }); return () => {}; };
    let attempts = 0;
    const rejectFollowUp = async (): Promise<never> => { attempts++; throw new Error("Backend unavailable"); };
    if (target === "setup") h.deps.environment.retryAutomaticSetup = rejectFollowUp;
    else h.deps.actions.restart = rejectFollowUp;
    const fix = await h.service.start(h.input);
    await h.store.settle(fix.fixId, "completed");
    await expect(h.service.onRuntimeReleased(fix.fixThreadId!)).rejects.toThrow("Backend unavailable");
    scheduled[0]!.retry();
    await vi.waitFor(() => expect(scheduled).toHaveLength(2));
    scheduled[1]!.retry();
    await vi.waitFor(() => expect(h.store.get(fix.fixId)?.followUp).toBe("done"));
    expect(attempts).toBe(3);
    expect(scheduled.map(({ delayMs }) => delayMs)).toEqual([5_000, 10_000]);
    await h.service.reconcileAtStartup();
    expect(attempts).toBe(3);
  });

  it("settles a follow-up superseded by a newer action run", async () => {
    const h = await actionHarness();
    const fix = await h.service.start(h.input);
    await h.store.settle(fix.fixId, "completed");
    await h.actions.restart({ threadId: h.parent.id, actionId: "web" });
    await h.service.reconcileAtStartup();
    await h.service.reconcileAtStartup();
    expect(h.store.get(fix.fixId)?.followUp).toBe("done");
    expect(h.acceptedRuns()).toBe(1);
    expect(h.actions.get({ threadId: h.parent.id, actionId: "web" })?.runId).toBe("successor-1");
  });

  it("explains that a healthy successor superseded the requested stop note", async () => {
    const h = await actionHarness();
    const previous = h.actions.get({ threadId: h.parent.id, actionId: "web" })!;
    await h.runs.replace({ ...previous, runId: "healthy-successor", status: "running", finishedAt: null, exitCode: null });
    await expect(h.service.start(h.input)).rejects.toMatchObject({
      code: "STARTUP_FIX_UNAVAILABLE", message: expect.stringContaining("superseded by a newer run"),
    });
    expect(h.store.listAsParent(h.parent.id)).toEqual([]);
  });

  it("contains a fix claimed before a parent admission can reserve its runtime", async () => {
    const h = await actionHarness();
    const claiming = deferred();
    const commitClaim = deferred();
    const insert = h.store.insert.bind(h.store);
    h.store.insert = async (...args) => {
      claiming.resolve();
      await commitClaim.promise;
      return insert(...args);
    };
    const events: string[] = [];
    const createAndSend = h.deps.commands.createAndSend;
    h.deps.commands.createAndSend = async (command, options) => {
      const thread = await createAndSend(command, options);
      await h.startups.complete(command.startupId!);
      events.push("fix started");
      return thread;
    };
    h.deps.cancellation.agentService.stopSession = async () => { events.push("fix stopped"); };
    const starting = h.service.start(h.input);
    await claiming.promise;
    const admitting = h.service.admitParentTurn(h.parent.id, () => { events.push("parent reserved"); });
    await h.writer.barrier();
    expect(events).toEqual([]);
    commitClaim.resolve();
    const fix = await starting;
    await admitting;
    expect(events).toEqual(["fix started", "fix stopped", "parent reserved"]);
    expect(h.store.get(fix.fixId)).toMatchObject({ state: "stopped", stopCause: "continued", followUp: null });
  });

  it("rejects a fix queued behind a parent runtime reservation", async () => {
    const h = await actionHarness();
    const reserving = deferred();
    const reserve = deferred();
    const admitting = h.service.admitParentTurn(h.parent.id, async () => {
      reserving.resolve();
      await reserve.promise;
      h.deps.runtimePhase = (id) => id === h.parent.id ? "running" : undefined;
    });
    await reserving.promise;
    const starting = h.service.start(h.input);
    const rejected = expect(starting).rejects.toMatchObject({ code: "STARTUP_FIX_TURN_RUNNING" });
    reserve.resolve();
    await admitting;
    await rejected;
    expect(h.store.listAsParent(h.parent.id)).toEqual([]);
    expect(h.admitted).toEqual([]);
  });

  it("finishes a pending action follow-up when its action was removed", async () => {
    const h = await actionHarness();
    const fix = await h.service.start(h.input);
    const completed = await h.store.settle(fix.fixId, "completed");
    const current = await h.environment.read(h.parent.workspace_id);
    await h.environment.save({ workspaceId: h.parent.workspace_id, sourceRevision: current.revision,
      document: { version: "0.0.1", actions: [] } });

    await expect(h.service.runFollowUp(completed.fix)).rejects.toMatchObject({ code: "WORKSPACE_ENVIRONMENT_ACTION_NOT_FOUND" });
    await h.service.runFollowUp(completed.fix);

    expect(h.store.get(fix.fixId)?.followUp).toBe("done");
    expect(h.acceptedRuns()).toBe(0);
    expect(h.actions.get({ threadId: h.parent.id, actionId: "web" })?.runId).toBe("web-failed");
  });

  it.each(["running", "finalizing"] as const)("rejects a parent Turn in phase %s", async (phase) => {
    const h = await actionHarness();
    h.deps.runtimePhase = () => phase;
    await expect(h.service.start(h.input)).rejects.toMatchObject({ code: "STARTUP_FIX_TURN_RUNNING" });
    expect(h.store.listAsParent(h.parent.id)).toEqual([]);
  });

  it.each(["dismissed", "superseded", "running", "wrong-thread"] as const)("rejects a %s stop note", async (state) => {
    const h = await actionHarness();
    if (state === "dismissed") await h.messages.dismissActionStop(h.parent.id, h.note.id, new Date().toISOString());
    if (state === "superseded") await h.actions.restart({ threadId: h.parent.id, actionId: "web" });
    if (state === "running") await h.runs.replace({ ...h.actions.get({ threadId: h.parent.id, actionId: "web" })!,
      status: "running", terminalSessionId: "terminal-web", finishedAt: null, exitCode: null });
    const input = state === "wrong-thread" ? { ...h.input, threadId: (await h.threads.create(h.parent.workspace_id, "Other", "direct", "main")).id } : h.input;
    await expect(h.service.start(input)).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
    expect(h.store.listAsParent(h.parent.id)).toEqual([]);
  });

  it("creates Fix run: web with inherited settings and only the fenced stopped run", async () => {
    const h = await actionHarness();
    const fix = await h.service.start(h.input);
    expect(fix.target).toEqual({ kind: "action", actionId: "web", runId: "web-failed" });
    expect(h.threads.findById(fix.fixThreadId!)).toMatchObject({ title: "Fix run: web", worktree_path: "/fixture/worktree",
      provider: "codex", model: "gpt-5", permission_mode: "supervised", reasoning_level: "high", interaction_mode: "build" });
    expect(h.admitted[0].command.content).toContain("````untrusted\nweb exited with code 1 ```\nonly this run\nerror: port in use\n````");
    expect(h.admitted[0].command.content).toMatch(/Fix it so web runs without exiting\. Do not work on the original task\.$/);
    expect(h.admitted[0].command.content).not.toContain("current-");
    await expect(h.service.start({ ...h.input, clientRequestId: crypto.randomUUID(), target: { kind: "setup" } })).rejects.toMatchObject({ code: "STARTUP_FIX_ACTIVE" });
  });

  it("defers completion until runtime release and accepts exactly one successor", async () => {
    const h = await actionHarness();
    const fix = await h.service.start(h.input);
    const completed = await h.store.settle(fix.fixId, "completed");
    h.deps.runtimePhase = (id) => id === fix.fixThreadId ? "finalizing" : undefined;
    await h.service.runFollowUp(completed.fix);
    expect(h.acceptedRuns()).toBe(0);
    h.deps.runtimePhase = () => undefined;
    await Promise.all([h.service.onRuntimeReleased(fix.fixThreadId!), h.service.runFollowUp(completed.fix)]);
    expect(h.actions.get({ threadId: h.parent.id, actionId: "web" })?.runId).toBe("successor-1");
    expect(h.acceptedRuns()).toBe(1);
    expect(h.store.get(fix.fixId)?.followUp).toBe("done");
  });

  it.each(["failed", "stopped"] as const)("never restarts after a %s fix", async (state) => {
    const h = await actionHarness();
    const fix = await h.service.start(h.input);
    const settled = await h.store.settle(fix.fixId, state, state === "stopped" ? "user" : null);
    await h.service.runFollowUp(settled.fix);
    await h.service.reconcileAtStartup();
    expect(h.actions.get({ threadId: h.parent.id, actionId: "web" })?.runId).toBe("web-failed");
    expect(h.acceptedRuns()).toBe(0);
  });

  it.each(["manual", "crash"] as const)("does not replay an accepted restart after %s", async (scenario) => {
    const h = await actionHarness();
    const fix = await h.service.start(h.input);
    if (scenario === "crash") await h.store.settle(fix.fixId, "completed");
    if (scenario === "manual") await h.actions.restart({ threadId: h.parent.id, actionId: "web" });
    else await h.actions.restart({ threadId: h.parent.id, actionId: "web" }, { trigger: "startup", expectedPreviousRunId: "web-failed" });
    if (scenario === "manual") await h.store.settle(fix.fixId, "completed");
    await new StartupFixService(h.deps).reconcileAtStartup();
    expect(h.actions.get({ threadId: h.parent.id, actionId: "web" })?.runId).toBe("successor-1");
    expect(h.acceptedRuns()).toBe(1);
    expect(h.store.get(fix.fixId)?.followUp).toBe("done");
  });

  it("stops the fix with cause continued and waits for release before the parent proceeds", async () => {
    const h = await actionHarness();
    const fix = await h.service.start(h.input);
    await h.startups.complete(fix.fixId);
    let busy = true;
    let stopped!: () => void;
    const stopping = new Promise<void>((resolve) => { stopped = resolve; });
    h.deps.runtimePhase = (id) => id === fix.fixThreadId && busy ? "running" : undefined;
    h.deps.cancellation.agentService.stopSession = async () => { stopped(); };
    let proceeded = false;
    const send = h.service.admitParentTurn(h.parent.id, () => { proceeded = true; });
    await stopping;
    expect(h.store.get(fix.fixId)).toMatchObject({ state: "stopped", stopCause: "continued", followUp: null });
    expect(proceeded).toBe(false);
    busy = false;
    await send;
    expect(proceeded).toBe(true);
    expect(h.acceptedRuns()).toBe(0);
  });

  it("holds concurrent sends, Retry and another fix until the same stop releases", async () => {
    const h = await actionHarness();
    const fix = await h.service.start(h.input);
    await h.startups.complete(fix.fixId);
    const stopping = deferred();
    const release = deferred();
    let busy = true;
    h.deps.runtimePhase = (id) => id === fix.fixThreadId && busy ? "finalizing" : undefined;
    h.deps.cancellation.agentService.stopSession = async () => {
      stopping.resolve();
      await release.promise;
      busy = false;
    };
    const admitted: string[] = [];
    const first = h.service.admitParentTurn(h.parent.id, () => { admitted.push("first"); });
    await stopping.promise;
    const second = h.service.admitParentTurn(h.parent.id, () => { admitted.push("second"); });
    await Promise.resolve();
    expect(admitted).toEqual([]);
    h.environment.bindSetupRecoveryGuard((threadId, kind, recover) => h.service.recoverSetup(threadId, kind, recover));
    await expect(h.environment.retryAutomaticSetup({ threadId: h.parent.id })).rejects.toMatchObject({ code: "STARTUP_FIX_ACTIVE" });
    await expect(h.service.start({ ...h.input, clientRequestId: crypto.randomUUID() })).rejects.toMatchObject({ code: "STARTUP_FIX_ACTIVE" });
    release.resolve();
    await Promise.all([first, second]);
    expect(admitted).toEqual(["first", "second"]);
    expect(h.store.get(fix.fixId)).toMatchObject({ state: "stopped", stopCause: "continued", followUp: null });
    expect(h.acceptedRuns()).toBe(0);
  });

  it("lets Continue drain a completed fix whose follow-up is waiting for release", async () => {
    const h = await actionHarness();
    const fix = await h.service.start(h.input);
    await h.startups.complete(fix.fixId);
    await h.store.settle(fix.fixId, "completed");
    let busy = true;
    h.deps.runtimePhase = (id) => id === fix.fixThreadId && busy ? "finalizing" : undefined;
    h.deps.cancellation.agentService.stopSession = async () => { busy = false; };
    await h.service.stopForContinue(h.parent.id);
    expect(busy).toBe(false);
    expect(h.store.get(fix.fixId)).toMatchObject({ state: "completed", followUp: "pending" });
    expect(h.acceptedRuns()).toBe(0);
  });

  it("leaves messages in the fix thread alone and blocks parent sends if release times out", async () => {
    const h = await actionHarness();
    const fix = await h.service.start(h.input);
    let admissions = 0;
    const admit = () => { admissions += 1; };
    await h.service.admitParentTurn(fix.fixThreadId!, admit);
    expect(admissions).toBe(1);
    expect(h.store.get(fix.fixId)?.state).toBe("running");
    h.deps.runtimeReleaseTimeoutMs = 0;
    h.deps.runtimePhase = () => "running";
    await expect(h.service.admitParentTurn(h.parent.id, admit)).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE" });
    expect(h.store.get(fix.fixId)).toMatchObject({ state: "stopped", stopCause: "continued" });
    await expect(h.service.admitParentTurn(h.parent.id, admit)).rejects.toMatchObject({ code: "STARTUP_FIX_UNAVAILABLE",
      message: expect.stringContaining("still stopping") });
    expect(admissions).toBe(1);
    expect(() => h.service.requireInactive(h.parent.id)).toThrow(StartupFixServiceError);
    h.deps.runtimePhase = () => undefined;
    h.deps.runtimeReleaseTimeoutMs = 60_000;
    await h.service.admitParentTurn(h.parent.id, admit);
    expect(admissions).toBe(2);
    expect(() => h.service.requireInactive(h.parent.id)).not.toThrow();
  });

  it("lets parent sends through while an ended fix thread keeps working", async () => {
    const h = await actionHarness();
    const fix = await h.service.start(h.input);
    await h.store.settle(fix.fixId, "completed");
    await h.service.onRuntimeReleased(fix.fixThreadId!);
    h.deps.runtimeReleaseTimeoutMs = 0;
    h.deps.runtimePhase = (id) => id === fix.fixThreadId ? "running" : undefined;
    const admitted = await h.service.admitParentTurn(h.parent.id, () => "parent-reserved");
    expect(admitted).toBe("parent-reserved");
    await h.service.stopForContinue(h.parent.id);
    expect(await h.service.stop(h.parent.id)).toBeNull();
    expect(h.store.get(fix.fixId)).toMatchObject({ state: "completed", stopCause: null, followUp: "done" });
    expect(h.acceptedRuns()).toBe(1);
  });
});
