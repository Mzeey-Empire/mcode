import { disableReflectionMetadata, lateOwner, threadControlCompositionFixture } from "./thread-control-composition-test-support.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TurnResumeScheduler } from "../../agents/recovery/turn-resume-scheduler.js";
import { AttachmentService } from "../../attachments/storage/attachment-service.js";
import { HandoffStorage } from "../../handoff/index.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { ProjectWorktreeService } from "../../projects/worktrees/project-worktree-service.js";
import { ThreadDeletionTeardownService } from "../lifecycle/thread-deletion-teardown-service.js";
import { ThreadRepo } from "../persistence/thread-repo.js";
import { createThreadPersistenceTestRuntime } from "../testing/thread-persistence-test-runtime.js";
import { createThreadLifecycle } from "./thread-lifecycle.js";

function buildLifecycle(inputs: Awaited<ReturnType<typeof dependencies>>) {
  return createThreadLifecycle({ ...inputs,
    deletion: {
      teardownThread: (id) => inputs.deletion.get().teardownThread(id),
      deletePersistentData: (ids, remove) => inputs.deletion.get().deletePersistentData(ids, remove),
      notifyThreadsHidden: (ids) => inputs.deletion.get().notifyThreadsHidden(ids),
    },
    resumes: { unschedule: (id) => inputs.scheduler.get().unschedule(id) },
  });
}

afterEach(() => vi.restoreAllMocks());

async function dependencies() {
  const persistence = createThreadPersistenceTestRuntime();
  await persistence.writer.whenReady();
  const threads = new ThreadRepo(persistence.reader, persistence.writer);
  const workspaces = new WorkspaceRepo(persistence.reader, persistence.writer);
  const workspace = await workspaces.create("Lifecycle", "/fixture/lifecycle");
  const createWorktree = vi.fn();
  const removeWorktree = vi.fn();
  const worktrees = new ProjectWorktreeService(
    threads, workspaces, persistence.writer, { createWorktree, removeWorktree },
    { decide: async ({ worktreePath }) => ({ action: "remove", worktreePath, branch: "main" }) },
  );
  const attachments = new AttachmentService();
  const handoff = new HandoffStorage();
  const removeAttachments = vi.spyOn(attachments, "removeForThread").mockImplementation(() => {});
  const removeHandoff = vi.spyOn(handoff, "deleteThreadFiles").mockResolvedValue(undefined);
  return { threads, workspace, worktrees, attachments, handoff, createWorktree, removeWorktree, removeAttachments, removeHandoff,
    deletion: lateOwner<Pick<ThreadDeletionTeardownService, "teardownThread" | "deletePersistentData" | "notifyThreadsHidden">>("Deletion not ready"),
    scheduler: lateOwner<Pick<TurnResumeScheduler, "unschedule">>("Scheduler not ready"),
  };
}

describe("thread lifecycle construction", () => {
  it("shares one metadata-free instance and leaves resource work idle until a caller deletes", async () => {
    const inputs = await dependencies();
    const { threads, workspace, createWorktree, removeWorktree, removeAttachments, removeHandoff } = inputs;
    const deletionNotReady = new Error("Deletion not ready");
    inputs.deletion = lateOwner(deletionNotReady);
    const unschedule = vi.fn(async () => {});
    inputs.scheduler.bind({ unschedule });
    disableReflectionMetadata();

    const service = buildLifecycle(inputs);
    const fixture = await threadControlCompositionFixture();
    try {
      expect(fixture.construction.cleanup.mock.calls[0]?.[0].delegatedChildren).toBe(fixture.root.threadLifecycle);
      expect(fixture.construction.lifecycle.mock.results[0]?.value).toBe(fixture.root.threadLifecycle);
    } finally { await fixture.close(); }
    expect(createWorktree).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(removeAttachments).not.toHaveBeenCalled();
    expect(removeHandoff).not.toHaveBeenCalled();
    expect(unschedule).not.toHaveBeenCalled();
    const thread = await service.create(workspace.id, "Delete", "direct", "main");
    await expect(service.delete(thread.id, false)).rejects.toBe(deletionNotReady);
    expect(threads.findById(thread.id)?.title).toBe("Delete");

    const teardownThread = vi.fn(async () => {});
    const deletion = new ThreadDeletionTeardownService(
      threads,
      { beginThreadDeletion: () => () => {}, cancelSetupForThread: async () => {} },
      { beginThreadTeardown: async () => () => {}, stopForThread: async () => {} },
      { cancelForRepoPath: async () => {} },
      { teardownThread: async () => {} },
      { teardownThread },
      { unwatchThreadWorktree: () => {} },
    );
    const discardThreads = vi.fn(async () => {});
    const finishThreadDeletion = vi.fn();
    deletion.bindAcceptedProgress({ discardThreads, finishThreadDeletion });
    inputs.deletion.bind(deletion);
    try {
      await expect(service.delete(thread.id, false)).resolves.toBe(true);
      expect(threads.findById(thread.id)).toBeNull();
      expect(teardownThread).toHaveBeenCalledExactlyOnceWith(thread.id);
      expect(discardThreads).toHaveBeenCalledExactlyOnceWith([thread.id]);
      expect(finishThreadDeletion).toHaveBeenCalledExactlyOnceWith(thread.id, true);
      expect(removeAttachments).toHaveBeenCalledExactlyOnceWith(thread.id);
      expect(removeHandoff).toHaveBeenCalledExactlyOnceWith(thread.id);
      expect(unschedule).toHaveBeenCalledExactlyOnceWith(thread.id);
    } finally {
      await deletion.stopListeners();
    }
  });

  it("rejects cleanup before the scheduler is ready and forwards hidden-thread notices after registration", async () => {
    const inputs = await dependencies();
    const { threads, workspace } = inputs;
    const schedulerNotReady = new Error("Scheduler not ready");
    inputs.scheduler = lateOwner(schedulerNotReady);
    const notifyThreadsHidden = vi.fn();
    inputs.deletion.bind({ notifyThreadsHidden, teardownThread: async () => {}, deletePersistentData: async (_ids, remove) => remove() });
    const service = buildLifecycle(inputs);
    const thread = await threads.create(workspace.id, "Cleanup", "worktree", "main");
    await threads.updateWorktreePath(thread.id, "/fixture/lifecycle/checkout");
    await expect(service.delete(thread.id, true)).rejects.toBe(schedulerNotReady);
    expect(threads.findById(thread.id)?.status).toBe(thread.status);
    expect(notifyThreadsHidden).not.toHaveBeenCalled();

    const unschedule = vi.fn(async () => {});
    inputs.scheduler.bind({ unschedule });
    await expect(service.delete(thread.id, true)).resolves.toBe(true);
    expect(threads.findById(thread.id)?.status).toBe("deleted");
    expect(notifyThreadsHidden).toHaveBeenCalledExactlyOnceWith([thread.id]);
    expect(unschedule.mock.calls).toEqual([[thread.id], [thread.id]]);
  });
});
