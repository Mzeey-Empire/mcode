import "reflect-metadata";
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { createThreadPersistenceTestRuntime } from "../testing/thread-persistence-test-runtime.js";
import { ThreadRepo } from "../persistence/thread-repo.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { ThreadStartupService } from "../../thread-startup/thread-startup-service.js";
import { ThreadStartupRepo } from "../../thread-startup/persistence/thread-startup-repo.js";
import { ThreadControlApprovalRepo } from "../authority/persistence/thread-control-approval-repo.js";
import { DelegatedTaskRepo } from "./delegated-task-repo.js";
import { DelegatedTaskService } from "./delegated-task-service.js";

function unexpected(): never { throw new Error("Unexpected lifecycle operation"); }

describe("Delegated task disposal", () => {
  it("releases restart and roster observers, joins admitted launch, and refuses another launch", async () => {
    const runtime = createThreadPersistenceTestRuntime();
    const threads = new ThreadRepo(runtime.reader, runtime.writer);
    const workspaces = new WorkspaceRepo(runtime.reader, runtime.writer);
    const workspace = await workspaces.create("Delegation disposal", "/fixture");
    const coordinator = await threads.create(workspace.id, "Coordinator", "direct", "main");
    const child = await threads.create(workspace.id, "Child", "direct", "main");
    const tasks = new DelegatedTaskRepo(runtime.reader, runtime.writer);
    const claim = await tasks.claim({ coordinatorThreadId: coordinator.id, clientRequestId: "launch",
      inputFingerprint: "fingerprint", plan: { workspaceId: workspace.id, title: "Child", prompt: "Work",
        providerId: "codex", modelId: "test", permissionMode: "full", coordinatorPermissionMode: "full",
        checkout: { kind: "direct", branch: "main" }, messageId: NodeCrypto.randomUUID(), creatorTurnId: "turn",
        creatorToolCallId: "call", creatorProviderId: "codex", userId: "user" } });
    if (claim.kind === "conflict") throw new Error("Unexpected task conflict");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const listeners = new Set<(threadId: string) => void>();
    let launches = 0;
    const service = new DelegatedTaskService({
      tasks, threads, workspaces,
      startups: new ThreadStartupService(new ThreadStartupRepo(runtime.reader, runtime.writer), runtime.writer),
      approvals: new ThreadControlApprovalRepo(runtime.reader, runtime.writer),
      canonical: { loadLatestAttempt: unexpected, loadTerminalProjection: unexpected },
      resumes: { get: unexpected },
      plannedRestart: { hasPendingResume: unexpected, pendingResumeTurnIds: unexpected, cancel: unexpected,
        onReleased: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; } },
      targets: { resolve: unexpected }, git: { resolveHeadCommit: unexpected },
      control: { threadStop: unexpected, publishThreadApproval: unexpected, cancelDelegationApproval: unexpected },
      approvalService: { listPendingApprovals: unexpected },
      cancellation: { threadStartupService: { cancel: unexpected, markCancelled: unexpected },
        threadStartupFetchDecisions: { cancel: unexpected }, workspaceEnvironmentService: { stopAutomaticSetup: unexpected },
        agentService: { stopSession: unexpected } },
      commands: { createAndSend: async () => { launches += 1; await gate; return { id: child.id }; } },
    });
    const rosters: string[] = [];
    service.onRosterChanged((id) => rosters.push(id));
    const launching = service.launch(claim.task.taskId);
    expect(launches).toBe(1);
    expect(rosters).toEqual([coordinator.id]);
    let disposed = false;
    const disposing = service.dispose().then(() => { disposed = true; });
    try {
      expect(await Promise.race([disposing.then(() => "disposed"),
        new Promise<string>((resolve) => setImmediate(() => resolve("waiting")))])).toBe("waiting");
      expect(listeners.size).toBe(0);
      for (const listener of listeners) listener(child.id);
      service.taskChanged(claim.task.taskId);
      expect(rosters).toEqual([coordinator.id]);
    } finally {
      release();
      await Promise.all([launching, disposing]);
    }
    expect(disposed).toBe(true);
    await expect(service.launch(claim.task.taskId)).rejects.toBeInstanceOf(Error);
    expect(launches).toBe(1);
    expect(rosters).toEqual([coordinator.id]);
    service.onRosterChanged((id) => rosters.push(id));
    service.taskChanged(claim.task.taskId);
    expect(rosters).toEqual([coordinator.id]);
    await service.dispose();
  });
});
