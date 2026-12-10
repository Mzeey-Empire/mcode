import { threadControlCompositionFixture, disableReflectionMetadata } from "./thread-control-composition-test-support.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDelegationControl } from "./register-thread-control.js";

import { type InternalThreadControlAuthority } from "../authority/thread-control-service.js";

const authority: InternalThreadControlAuthority = {
  type: "internal", userId: "local-user", sourceThreadId: "source", sourceTurnId: "turn",
  sourceToolCallId: "call", sourceProviderId: "codex", permissionMode: "full",
};

describe("thread-control and delegation service graph", () => {
  let fixture: Awaited<ReturnType<typeof threadControlCompositionFixture>>;
  let services: Awaited<ReturnType<typeof threadControlCompositionFixture>>["services"];
  beforeEach(async () => {
    disableReflectionMetadata();
    fixture = await threadControlCompositionFixture();
    services = fixture.services;
  });
  afterEach(async () => { vi.restoreAllMocks(); await fixture.close(); });

  it("builds without metadata and shares its services and aliases with legacy callers", async () => {
    expect(fixture.construction.external.mock.calls[0]?.[0].control).toBe(fixture.root.threadControl.control);
    expect(services.cancellation.threadStartupService).toBe(fixture.root.startups.service);
    expect(services.cancellation.threadStartupFetchDecisions).toBe(fixture.root.startups.fetchDecisions);
    expect(fixture.construction.control.mock.calls[0]?.[0].repositories.threads).toBe(fixture.threads);
    expect(services.control.workspaceSearch(authority, { query: "no-such-composition-project", limit: 10 })).toEqual({ workspaces: [] });
    await expect(services.launch.launch(authority, { title: "Child", prompt: "Work", workspace: { type: "root" } }))
      .resolves.toMatchObject({ status: "rejected", error: { code: "not_found" } });
  });

  it("uses the published target resolver for control, delegation and launch", async () => {
    const workspace = await fixture.workspaces.create("composition-project", "composition-project");
    const coordinator = await fixture.threads.create(workspace.id, "Coordinator", "direct", "main");
    const source = { ...authority, sourceThreadId: coordinator.id };
    const selection = { providerId: "missing-provider", modelId: "missing-model" };
    const resolve = vi.spyOn(services.targets, "resolve");

    await expect(services.control.threadCreateBatch({
      type: "external", integrationId: "composition-integration", allowedWorkspaceIds: [workspace.id],
      scopes: ["threads:create"], limits: { callsPerMinute: 100, maxActiveThreads: 10 },
    }, { items: [{
      workspaceId: workspace.id, title: "Child", prompt: "Work", placement: { type: "direct" }, ...selection,
    }] })).resolves.toMatchObject({
      results: [{ index: 0, status: "rejected", error: { code: "invalid_provider" } }],
    });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenLastCalledWith({
      workspaceId: workspace.id, title: "Child", prompt: "Work", placement: { type: "direct" }, ...selection,
    });

    await expect(services.delegatedTasks.delegate(source, {
      clientRequestId: "composition-target", title: "Child", prompt: "Work", isolation: "shared", ...selection,
    })).resolves.toMatchObject({ status: "rejected", error: { code: "invalid_provider" } });
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenLastCalledWith(selection);

    await expect(services.launch.launch(source, {
      title: "Child", prompt: "Work", workspace: { type: "root" }, ...selection,
    })).resolves.toMatchObject({ status: "rejected", error: { code: "invalid_provider" } });
    expect(resolve).toHaveBeenCalledTimes(3);
    expect(resolve).toHaveBeenLastCalledWith(selection);
  });

  it("fails before binding every reverse call and dispatches to real thread control after binding", async () => {
    const late = createDelegationControl();
    expect(() => late.control.threadStop(authority, { threadId: "missing" })).toThrow();
    expect(() => late.control.publishThreadApproval("missing")).toThrow();
    expect(() => late.control.cancelDelegationApproval("missing")).toThrow();
    late.bind(services.control);
    await expect(late.control.threadStop(authority, { threadId: "missing" }))
      .resolves.toMatchObject({ status: "rejected", threadId: "missing", error: { code: "not_found" } });
    expect(() => late.control.publishThreadApproval("missing")).toThrow();
    await expect(late.control.cancelDelegationApproval("missing")).resolves.toBeUndefined();
  });

  it("binds delegation's reverse calls before publishing and cancelling a durable approval", async () => {
    const workspace = await fixture.workspaces.create("composition-project", "composition-project");
    const coordinator = await fixture.threads.create(workspace.id, "Coordinator", "direct", "main");
    const tasks = fixture.repositories.threads.delegatedTasks;
    const claim = await tasks.claim({
      coordinatorThreadId: coordinator.id, clientRequestId: "composition-request", inputFingerprint: "composition-input",
      plan: {
        workspaceId: workspace.id, title: "Child", prompt: "Work", providerId: "codex", modelId: "gpt-5",
        permissionMode: "full", coordinatorPermissionMode: "supervised",
        checkout: { kind: "new_worktree", commit: "1234567890abcdef", baseBranch: "main" },
        messageId: "00000000-0000-4000-8000-000000000001", creatorTurnId: "creator-turn",
        creatorToolCallId: "creator-call", creatorProviderId: "codex", userId: "local-user",
      },
    });
    if (claim.kind === "conflict") throw new Error("Fresh task claim conflicted");
    const taskId = claim.task.taskId;
    const requested: unknown[] = [];
    const resolved: unknown[] = [];
    fixture.approvals.start({
      publishApprovalRequest: (request) => { requested.push(request); },
      publishApprovalResolved: (result) => { resolved.push(result); },
      stopSession: async () => {},
    });
    await services.delegatedTasks.launch(taskId);
    expect(fixture.repositories.threads.approvals.status(taskId)).toBe("pending");
    expect(requested).toHaveLength(1);
    const rosterChanges: string[] = [];
    const unsubscribe = services.delegatedTasks.onRosterChanged((threadId) => { rosterChanges.push(threadId); });
    try {
      await services.control.cancelDelegationApproval(taskId);
      expect(rosterChanges).toEqual([coordinator.id]);
    } finally {
      unsubscribe();
    }
    await services.delegatedTasks.cancel({ ...authority, sourceThreadId: coordinator.id }, { taskId });
    expect(fixture.repositories.threads.approvals.status(taskId)).toBe("cancelled");
    expect(resolved).toHaveLength(1);
  });
});
