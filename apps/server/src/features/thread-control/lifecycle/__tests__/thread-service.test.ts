import "reflect-metadata";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "bun:sqlite";
import { createThreadPersistenceTestRuntime } from "../../testing/thread-persistence-test-runtime.js";
let persistenceRuntime: ReturnType<typeof createThreadPersistenceTestRuntime>;
import { AttachmentService } from "../../../attachments/storage/attachment-service.js";
import { HandoffStorage } from "../../../handoff/index.js";
import {
  GitWorktreeService,
  ProjectWorktreeService,
  SandboxWorktreeCleanupPolicy,
} from "../../../projects/index.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { CleanupJobRepo } from "../../cleanup/persistence/cleanup-job-repo.js";
import { ThreadRepo } from "../../persistence/thread-repo.js";
import { AgentWorkloadService } from "../../../agents/workload/agent-workload.js";
import { ThreadDeletionTeardownService } from "../thread-deletion-teardown-service.js";
import { ThreadService } from "../thread-service.js";
import { effectiveAutoCompleteOnMerge } from "@mcode/contracts/models/thread";
import * as push from "../../../../application/transport/push.js";

describe("ThreadService.delete", () => {
  let database: Database;
  let threads: ThreadRepo;
  let workspaces: WorkspaceRepo;
  let cleanupJobs: CleanupJobRepo;
  let cleanupPolicy: SandboxWorktreeCleanupPolicy;
  let threadService: ThreadService;
  let teardownThread: ReturnType<typeof vi.fn>;
  let deletePersistentData: ReturnType<typeof vi.fn>;
  let hiddenStatuses: (string | undefined)[];

  beforeEach(() => {
    database = (persistenceRuntime = createThreadPersistenceTestRuntime()).database;
    threads = new ThreadRepo(persistenceRuntime.reader, persistenceRuntime.writer);
    workspaces = new WorkspaceRepo(persistenceRuntime.reader, persistenceRuntime.writer);
    cleanupJobs = new CleanupJobRepo(persistenceRuntime.reader, persistenceRuntime.writer);
    cleanupPolicy = {
      decide: vi.fn(async ({ worktreePath }) => ({
        action: "remove",
        worktreePath,
        branch: "feature/delete",
      })),
    } as unknown as SandboxWorktreeCleanupPolicy;
    const worktrees = {
      createWorktree: vi.fn(),
      removeWorktree: vi.fn().mockResolvedValue(true),
    } as unknown as GitWorktreeService;
    teardownThread = vi.fn().mockResolvedValue(undefined);
    deletePersistentData = vi.fn(async <Result>(_ids: readonly string[], remove: () => Promise<Result>): Promise<Result> => remove());
    hiddenStatuses = [];
    const notifyThreadsHidden = () => { hiddenStatuses.push(threads.findById("thread-1")?.status); };
    threadService = new ThreadService(
      threads,
      new ProjectWorktreeService(threads, workspaces, persistenceRuntime.writer, worktrees, cleanupPolicy),
      { removeForThread: vi.fn() } as unknown as AttachmentService,
      { deleteThreadFiles: vi.fn().mockResolvedValue(undefined) } as unknown as HandoffStorage,
      { teardownThread, deletePersistentData, notifyThreadsHidden, bindAcceptedProgress: vi.fn() } as unknown as ThreadDeletionTeardownService,
    );
  });

  it("persists and clears the merge override, inheriting the global preference", async () => {
    const workspace = await workspaces.create("Project", "/fixture");
    const thread = await threads.create(workspace.id, "Thread", "direct", "main");
    await threadService.updateSettings(thread.id, { auto_complete_on_merge: true });
    expect(threads.findById(thread.id)?.auto_complete_on_merge).toBe(true);
    await threadService.updateSettings(thread.id, { auto_complete_on_merge: null });
    const inherited = threads.findById(thread.id);
    expect(inherited?.auto_complete_on_merge).toBeNull();
    if (!inherited) throw new Error("Thread missing");
    expect(effectiveAutoCompleteOnMerge(inherited, false)).toBe(false);
    expect(effectiveAutoCompleteOnMerge(inherited, true)).toBe(true);
  });

  function addWorktreeThread(
    workspaceId: string,
    id: string,
    path: string,
    branch: string,
    managed = true,
  ): void {
    const now = new Date().toISOString();
    database.prepare(
      `INSERT INTO threads (
        id, workspace_id, title, branch, mode, status, worktree_path, worktree_managed,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'worktree', 'active', ?, ?, ?, ?)`,
    ).run(id, workspaceId, id, branch, path, managed ? 1 : 0, now, now);
  }

  it("queues every sandbox worktree, even when legacy metadata says it is unmanaged", async () => {
    const workspace = (await workspaces.create("Project", "/repo"));
    addWorktreeThread(
      workspace.id,
      "thread-1",
      "C:\\Users\\user\\.mcode\\worktrees\\repo\\feature",
      "feature/delete",
      false,
    );

    await threadService.delete("thread-1", true);

    expect(cleanupJobs.findByThreadId("thread-1")).toMatchObject({
      workspace_path: "/repo",
      worktree_path: "C:\\Users\\user\\.mcode\\worktrees\\repo\\feature",
      branch: "feature/delete",
    });
    expect(threads.findById("thread-1")?.status).toBe("deleted");
    // Running-agent occupancy re-reads its threads here, before cleanup removes the hidden thread.
    expect(hiddenStatuses).toEqual(["deleted"]);
    expect(deletePersistentData).not.toHaveBeenCalled();
  });

  it("stops counting a deleted worktree thread's running turn while its cleanup is still queued", async () => {
    const workspace = (await workspaces.create("Project", "/repo"));
    addWorktreeThread(workspace.id, "thread-1", "C:\\Users\\user\\.mcode\\worktrees\\repo\\feature", "feature/delete");
    const deletion = new ThreadDeletionTeardownService(
      { findById: vi.fn() },
      { beginThreadDeletion: vi.fn(), cancelSetupForThread: vi.fn() },
      { beginThreadTeardown: vi.fn(), stopForThread: vi.fn() },
      { cancelForRepoPath: vi.fn() },
      { teardownThread: vi.fn() },
      { teardownThread: vi.fn() },
      { unwatchThreadWorktree: vi.fn() },
    );
    const workload = new AgentWorkloadService(
      { activeTurnThreadIds: () => ["thread-1"] },
      { listRunningBackgroundSubagentIds: () => [], listMissingThreadIds: (ids) => ids.filter((id) => !threads.findById(id)) },
    );
    deletion.onPersistentDataDeleted((hidden) => workload.refreshTracked(hidden));
    const service = new ThreadService(
      threads,
      new ProjectWorktreeService(threads, workspaces, persistenceRuntime.writer, { createWorktree: vi.fn(), removeWorktree: vi.fn() } as unknown as GitWorktreeService, cleanupPolicy),
      { removeForThread: vi.fn() } as unknown as AttachmentService,
      { deleteThreadFiles: vi.fn() } as unknown as HandoffStorage,
      deletion,
    );
    expect(workload.count()).toBe(1);

    expect(await service.delete("thread-1", true)).toBe(true);

    expect(threads.findById("thread-1")?.status).toBe("deleted");
    expect(workload.count()).toBe(0);
  });

  it.each([
    ["outside-sandbox" as const, "C:\\source\\shared-worktree"],
    ["primary-branch" as const, "C:\\Users\\user\\.mcode\\worktrees\\repo\\main"],
  ])("keeps a %s checkout and deletes only its thread", async (reason, path) => {
    const workspace = (await workspaces.create("Project", "/repo"));
    addWorktreeThread(workspace.id, "thread-2", path, "main");
    vi.mocked(cleanupPolicy.decide).mockResolvedValue({ action: "retain", reason });

    await threadService.delete("thread-2", true);

    expect(cleanupJobs.count()).toBe(0);
    expect(threads.findById("thread-2")).toBeNull();
  });

  it("hard-deletes directly when worktree cleanup is not requested", async () => {
    const workspace = (await workspaces.create("Project", "/repo"));
    addWorktreeThread(workspace.id, "thread-3", "C:\\Users\\user\\.mcode\\worktrees\\repo\\feature", "feature/delete");

    await threadService.delete("thread-3", false);

    expect(cleanupJobs.count()).toBe(0);
    expect(threads.findById("thread-3")).toBeNull();
    expect(teardownThread.mock.calls.map(([id]) => id)).toEqual(["thread-3"]);
  });

  it("publishes deletion after removing a direct thread, without repeating it for a missing thread", async () => {
    const workspace = await workspaces.create("Project", "/repo");
    const thread = await threads.create(workspace.id, "Thread", "direct", "main");
    const published: { channel: string; data: unknown; threadPresent: boolean }[] = [];
    const broadcast = vi.spyOn(push, "broadcast").mockImplementation((channel, data) => {
      published.push({ channel, data, threadPresent: threads.findById(thread.id) !== null });
    });
    try {
      expect(await threadService.delete(thread.id, false)).toBe(true);
      expect(threads.findById(thread.id)).toBeNull();
      expect(await threadService.delete(thread.id, false)).toBe(false);
      expect(published).toEqual([
        { channel: "thread.deleted", data: { threadId: thread.id }, threadPresent: false },
      ]);
    } finally {
      broadcast.mockRestore();
    }
  });

  it("rejects provider-owned alias deletion before teardown and leaves managed child deletion available", async () => {
    const workspace = (await workspaces.create("Project", "/repo"));
    const parent = (await threads.create(workspace.id, "Parent", "direct", "main"));
    const alias = (await threads.create(workspace.id, "Alias", "direct", "main"));
    const managed = (await threads.create(workspace.id, "Managed", "direct", "main", true, "claude", { parentThreadId: parent.id, forkedFromMessageId: "origin-message" }));
    threadService.bindAcceptedProgress({
      assertThreadDeletionSupported: (threadId) => { if (threadId === alias.id) throw new Error("Provider-owned child conversations support Stop"); },
      discardThreads: async () => {}, finishThreadDeletion: () => {},
    });
    await expect(threadService.delete(alias.id, false)).rejects.toThrow("Provider-owned child");
    expect(teardownThread).not.toHaveBeenCalled();
    expect(threads.findById(alias.id)).not.toBeNull();
    expect(await threadService.delete(managed.id, false)).toBe(true);
    expect(teardownThread.mock.calls.map(([id]) => id)).toEqual([managed.id]);
    expect(deletePersistentData.mock.calls.map(([ids]) => ids)).toEqual([[managed.id]]);
    expect(threads.findById(parent.id)).not.toBeNull();
  });

  it("detaches an active handoff descendant when deleting its parent directly", async () => {
    const workspace = (await workspaces.create("Project", "/repo"));
    const parent = (await threads.create(workspace.id, "Parent", "direct", "main"));
    const descendant = (await threads.create(
      workspace.id,
      "Active handoff",
      "direct",
      "main",
      true,
      "claude",
      { parentThreadId: parent.id, forkedFromMessageId: "message-1" },
    ));

    await threadService.delete(parent.id, false);

    expect(threads.findById(parent.id)).toBeNull();
    expect(threads.findById(descendant.id)).toMatchObject({
      parent_thread_id: null,
      forked_from_message_id: null,
    });
    expect(teardownThread.mock.calls.map(([id]) => id)).toEqual([parent.id]);
  });

  it("cleans an inactive delegated child's owned worktree when deleting its coordinator", async () => {
    const workspace = await workspaces.create("Project", "/repo");
    const parent = await threads.create(workspace.id, "Coordinator", "direct", "main");
    const child = await threads.create(workspace.id, "Delegated", "worktree", "feature/delete", true, "codex", {
      delegation: { coordinatorThreadId: parent.id, creatorTurnId: "turn", creatorToolCallId: "call" },
    });
    await threads.updateWorktreePath(child.id, "C:\\Users\\user\\.mcode\\worktrees\\repo\\delegated");

    expect(await threadService.delete(parent.id, true)).toBe(true);

    expect(threads.findById(parent.id)).toBeNull();
    expect(threads.findById(child.id)?.status).toBe("deleted");
    expect(cleanupJobs.findByThreadId(child.id)?.worktree_path).toBe("C:\\Users\\user\\.mcode\\worktrees\\repo\\delegated");
  });

  it("detaches a running delegated child instead of deleting it with its coordinator", async () => {
    const workspace = await workspaces.create("Project", "/repo");
    const parent = await threads.create(workspace.id, "Coordinator", "direct", "main");
    const child = await threads.create(workspace.id, "Running", "direct", "main", true, "codex", {
      delegation: { coordinatorThreadId: parent.id, creatorTurnId: "turn", creatorToolCallId: "call" },
    });
    const now = new Date().toISOString();
    database.prepare(`INSERT INTO canonical_agent_threads
      (id, workspace_id, root_thread_id, provider_id, activity_state, created_at, updated_at)
      VALUES (?, ?, ?, 'codex', 'Active', ?, ?)`).run(child.id, workspace.id, child.id, now, now);
    database.prepare(`INSERT INTO canonical_agent_turns
      (id, thread_id, execution_id, status, trigger_json, permission_mode, created_at, updated_at)
      VALUES ('running-turn', ?, 'running-execution', 'Running', '{"kind":"user"}', 'supervised', ?, ?)`)
      .run(child.id, now, now);

    expect(await threadService.delete(parent.id, true)).toBe(true);

    expect(threads.findById(parent.id)).toBeNull();
    expect(threads.findById(child.id)).toMatchObject({ status: "active", delegation_coordinator_thread_id: null });
    expect(teardownThread.mock.calls.map(([id]) => id)).toEqual([parent.id]);
  });

  it("detaches a delegated child whose startup is running before any turn exists", async () => {
    const workspace = await workspaces.create("Project", "/repo");
    const parent = await threads.create(workspace.id, "Coordinator", "direct", "main");
    const child = await threads.create(workspace.id, "Starting", "direct", "main", true, "codex", {
      delegation: { coordinatorThreadId: parent.id, creatorTurnId: "turn", creatorToolCallId: "call" },
    });
    database.prepare(`INSERT INTO thread_startups
      (startup_id, workspace_id, kind, state, phase, steps_json, transcript_json, revision, thread_id)
      VALUES ('running-startup', ?, 'direct', 'running', 'agent', '[]', '[]', 1, ?)`)
      .run(workspace.id, child.id);

    expect(await threadService.delete(parent.id, true)).toBe(true);

    expect(threads.findById(parent.id)).toBeNull();
    expect(threads.findById(child.id)).toMatchObject({ status: "active", delegation_coordinator_thread_id: null });
    expect(threadService.list(workspace.id).map((thread) => thread.id)).toEqual([child.id]);
  });

  it("keeps an attached delegated child's shared checkout out of child cleanup", async () => {
    const workspace = await workspaces.create("Project", "/repo");
    const parent = await threads.create(workspace.id, "Coordinator", "worktree", "feature/delete");
    const child = await threads.create(workspace.id, "Attached", "worktree", "feature/delete", false, "codex", {
      delegation: { coordinatorThreadId: parent.id, creatorTurnId: "turn", creatorToolCallId: "call" },
    });
    const path = "C:\\Users\\user\\.mcode\\worktrees\\repo\\shared";
    await threads.updateWorktreePath(parent.id, path);
    await threads.updateWorktreePath(child.id, path);

    expect(await threadService.delete(parent.id, true)).toBe(true);

    expect(threads.findById(child.id)).toBeNull();
    expect(cleanupJobs.findByThreadId(child.id)).toBeNull();
    expect(cleanupJobs.findByThreadId(parent.id)?.worktree_path).toBe(path);
  });
});

describe("ThreadService.create", () => {
  it("persists the selected provider on the inserted row", async () => {
    persistenceRuntime = createThreadPersistenceTestRuntime();
    const threads = new ThreadRepo(persistenceRuntime.reader, persistenceRuntime.writer);
    const workspaces = new WorkspaceRepo(persistenceRuntime.reader, persistenceRuntime.writer);
    const service = new ThreadService(
      threads,
      {} as ProjectWorktreeService,
      {} as AttachmentService,
      {} as HandoffStorage,
      {} as ThreadDeletionTeardownService,
    );
    const workspace = (await workspaces.create("Project", "/repo"));

    const thread = await service.create(workspace.id, "Devin work", "direct", "main", { provider: "devin" });
    expect(thread.provider).toBe("devin");
    expect(threads.findById(thread.id)?.provider).toBe("devin");

    const fallback = await service.create(workspace.id, "Other", "direct", "main");
    expect(fallback.provider).toBe("claude");
  });
});
