import { createMockApproval, createMockChecksStatus, createMockLinkChecks, createMockThread, createMockThreadPullRequest, createMockWorkspace } from "@mcode/contracts/testing";
// @vitest-environment jsdom
import { selectDockApprovals, useApprovalStore } from "@/stores/approvalStore";
import { act } from "@testing-library/react";
import { mockTransport } from "@/__tests__/mocks/transport";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadStartup } from "@mcode/contracts/thread-startup";
import type { Thread } from "@/transport";

vi.mock("@/transport", () => ({
  getTransport: vi.fn(() => mockTransport),
}));

vi.mock("@/components/chat/useFileAutocomplete", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/chat/useFileAutocomplete")>()),
  clearFileListCache: vi.fn(),
}));

vi.mock("@/features/preview/navigation/open-url-in-preview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/preview/navigation/open-url-in-preview")>()),
  openActionPreview: vi.fn(async () => undefined),
}));

import { pushEmitter } from "./ws-transport";
import { openActionPreview } from "@/features/preview/navigation/open-url-in-preview";
import { startPushListeners, stopPushListeners } from "./ws-events";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useStartupFixStore } from "@/features/thread-startup";
import { useCompletionStore } from "@/features/projects/sidebar/completion-store";
import { useProviderCatalogStore } from "@/stores/providerCatalogStore";
import { useDiffStore } from "@/stores/diffStore";
import { useProjectActionStore } from "@/features/projects/environment/state/project-action-store";
import { useThreadStartupStore } from "@/features/thread-startup";
import { clearFileListCache } from "@/components/chat/useFileAutocomplete";

import { useProjectIconStore } from "@/features/projects/icons/projectIconStore";
import { resetThreadStoreForTests, getTestThreadToolCalls, readThreadField } from "@/stores/thread-store-test-utils";
import { createFileEvidenceEvent } from "@/stores/thread-store/file-evidence-test-builder";
import type { TurnFileEvidence } from "@mcode/contracts/models/turn-file-evidence";
import { createEmptyThreadRecord } from "@/stores/thread-record";

describe("workspace deletion Browser profiles", () => {
  const workspaceId = "11111111-1111-4111-8111-111111111111";
  const remove = vi.fn(async () => undefined);
  const originalBridge = Object.getOwnPropertyDescriptor(window, "desktopBridge");

  beforeEach(() => {
    remove.mockClear();
    Object.defineProperty(window, "desktopBridge", { configurable: true, value: { preview: { profiles: { remove } } } });
    useWorkspaceStore.setState({ workspaces: [createMockWorkspace({ id: workspaceId })], activeWorkspaceId: null });
    startPushListeners();
  });
  afterEach(() => {
    stopPushListeners();
    if (originalBridge) Object.defineProperty(window, "desktopBridge", originalBridge);
    else delete window.desktopBridge;
  });

  it("removes the local profile when any client deletes the workspace", () => {
    pushEmitter.emit("workspace.deleted", { workspaceId });
    expect(remove.mock.calls).toEqual([[workspaceId]]);
    expect(useWorkspaceStore.getState().workspaces).toEqual([]);
  });

  it("removes workspace state without a desktop bridge", () => {
    delete window.desktopBridge;
    pushEmitter.emit("workspace.deleted", { workspaceId });
    expect(useWorkspaceStore.getState().workspaces).toEqual([]);
    expect(remove).not.toHaveBeenCalled();
  });
});

describe("workspace.iconChanged", () => {
  beforeEach(() => {
    useProjectIconStore.setState({ iconsByWorkspaceId: {} });
    startPushListeners();
  });
  afterEach(() => stopPushListeners());

  it("replaces the cached icon when any client chooses a new one", () => {
    const icon = {
      workspaceId: "ws-1",
      source: "chosen",
      chosenMissing: false,
      path: "brand.svg",
      version: "0123456789abcdef",
      url: "/workspace-images/ws-1?path=brand.svg&use=icon&v=0123456789abcdef",
    } as const;
    pushEmitter.emit("workspace.iconChanged", { workspaceId: "ws-1", icon });
    expect(useProjectIconStore.getState().iconsByWorkspaceId).toEqual({ "ws-1": icon });
  });

  it("ignores a payload that does not match the channel schema", () => {
    pushEmitter.emit("workspace.iconChanged", { workspaceId: "ws-1", icon: { workspaceId: "ws-1", source: "remote" } });
    expect(useProjectIconStore.getState().iconsByWorkspaceId).toEqual({});
  });
});

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return createMockThread({
    id: "thread-1",
    workspace_id: "ws-1",
    title: "Thread",
    status: "active",
    mode: "worktree",
    worktree_path: "/repo-wt",
    branch: "feat/old",
    checkout_state: "named",
    base_branch: null,
    head_sha: null,
    worktree_managed: true,
    pull_requests: [createMockThreadPullRequest({ number: 10, state: "open" })],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    provider: "claude",
    user_completed_at: null,
    scheduled_deletion_at: null,
    scheduled_resume: null,
    ...overrides,
  });
}

describe("ws-events thread.lifecycleChanged", () => {
  afterEach(() => {
    stopPushListeners();
    vi.restoreAllMocks();
  });

  it("advances activity pushes without allowing an older push to regress the clock", () => {
    useWorkspaceStore.setState({ threads: [makeThread({ last_activity_at: "2026-01-01T00:00:00.000Z" })] });
    startPushListeners();
    pushEmitter.emit("thread.activity", { threadId: "thread-1", at: "2026-01-03T00:00:00.000Z" });
    pushEmitter.emit("thread.activity", { threadId: "thread-1", at: "2026-01-02T00:00:00.000Z" });
    expect(useWorkspaceStore.getState().threads[0].last_activity_at).toBe("2026-01-03T00:00:00.000Z");
  });

  it("adds an externally created thread without opening its workspace", () => {
    useWorkspaceStore.setState({ threads: [], activeWorkspaceId: null });
    startPushListeners();
    pushEmitter.emit("thread.created", { thread: makeThread({ id: "external", workspace_id: "unopened" }) });
    expect(useWorkspaceStore.getState().threads.map((thread) => [thread.id, thread.workspace_id]))
      .toEqual([["external", "unopened"]]);
  });

  it("records a worktree path saved after the thread arrived, and its later removal", () => {
    useWorkspaceStore.setState({ threads: [makeThread({ worktree_path: null }), makeThread({ id: "thread-2", worktree_path: null })] });
    startPushListeners();
    const paths = () => useWorkspaceStore.getState().threads.map((thread) => thread.worktree_path);

    pushEmitter.emit("thread.worktreeChanged", { threadId: "thread-1", worktreePath: "/repo-wt" });
    expect(paths()).toEqual(["/repo-wt", null]);

    pushEmitter.emit("thread.worktreeChanged", { threadId: "thread-1", worktreePath: null });
    pushEmitter.emit("thread.worktreeChanged", { threadId: "thread-2" });
    expect(paths()).toEqual([null, null]);
  });

  it("shows a title the server saved after the thread arrived", () => {
    useWorkspaceStore.setState({ threads: [makeThread({ title: "fix the login thing" }), makeThread({ id: "thread-2", title: "Other" })] });
    startPushListeners();

    pushEmitter.emit("thread.titleChanged", { threadId: "thread-1", title: "Keep sessions across refresh" });
    pushEmitter.emit("thread.titleChanged", { threadId: "thread-2" });

    expect(useWorkspaceStore.getState().threads.map((thread) => thread.title)).toEqual(["Keep sessions across refresh", "Other"]);
  });

  describe("a generated title pushed before this client has the thread row", () => {
    const seeded = () => makeThread({ id: "created-1", workspace_id: "ws-1", title: "Fix login", mode: "direct", worktree_path: null });
    const titles = () => useWorkspaceStore.getState().threads.map((thread) => thread.title);

    /** Starts a create the test answers by hand, so pushes can land while the response is in flight. */
    function startCreate() {
      let respond: (thread: Thread) => void = () => {};
      vi.mocked(mockTransport.createAndSendMessage).mockReturnValueOnce(new Promise((resolve) => {
        respond = (thread) => resolve({ ...thread, runtimeSnapshot: { threadId: thread.id, turnExecutionId: null, phase: "running" } });
      }));
      useWorkspaceStore.setState({ workspaces: [createMockWorkspace({ id: "ws-1" })], activeWorkspaceId: "ws-1", newThreadMode: "direct", threads: [] });
      startPushListeners();
      const created = useWorkspaceStore.getState().createAndSendMessage("Fix login", "claude-opus-5-5", undefined, undefined, undefined, "claude");
      return { created, respond };
    }

    it("keeps the pushed title when the create response carries the seed", async () => {
      const { created, respond } = startCreate();
      pushEmitter.emit("thread.titleChanged", { threadId: "created-1", title: "Preserve login after refresh" });
      respond(seeded());
      await created;
      expect(titles()).toEqual(["Preserve login after refresh"]);
    });

    it("keeps the pushed title when it lands between thread.created and the create response", async () => {
      const { created, respond } = startCreate();
      pushEmitter.emit("thread.created", { thread: seeded() });
      pushEmitter.emit("thread.titleChanged", { threadId: "created-1", title: "Preserve login after refresh" });
      respond(seeded());
      await created;
      expect(titles()).toEqual(["Preserve login after refresh"]);
    });

    it("inserts a thread.created snapshot with the title already pushed for it", () => {
      useWorkspaceStore.setState({ workspaces: [createMockWorkspace({ id: "ws-1" })], threads: [] });
      startPushListeners();
      // A separate id: the store keeps this entry because no create response consumes it.
      pushEmitter.emit("thread.titleChanged", { threadId: "created-2", title: "Preserve login after refresh" });
      pushEmitter.emit("thread.created", { thread: { ...seeded(), id: "created-2" } });
      expect(titles()).toEqual(["Preserve login after refresh"]);
    });
  });

  it("loads the workspace list once when threads arrive in a workspace this client has not heard of", async () => {
    const hidden = createMockWorkspace({ id: "ws-hidden", kind: "no_project", is_git_repo: false });
    useWorkspaceStore.setState({ threads: [], workspaces: [createMockWorkspace({ id: "ws-known" })], activeWorkspaceId: null });
    vi.mocked(mockTransport.listWorkspaces).mockClear().mockResolvedValueOnce([hidden]);
    startPushListeners();

    pushEmitter.emit("thread.created", { thread: makeThread({ id: "first", workspace_id: hidden.id }) });
    pushEmitter.emit("thread.created", { thread: makeThread({ id: "second", workspace_id: hidden.id }) });

    await vi.waitFor(() => expect(useWorkspaceStore.getState().workspaces.map((workspace) => workspace.id)).toEqual([hidden.id]));
    expect(mockTransport.listWorkspaces).toHaveBeenCalledOnce();
  });

  it("does not reload the workspace list for a thread in a workspace it already has", () => {
    useWorkspaceStore.setState({ threads: [], workspaces: [createMockWorkspace({ id: "ws-known" })], activeWorkspaceId: null });
    vi.mocked(mockTransport.listWorkspaces).mockClear();
    startPushListeners();

    pushEmitter.emit("thread.created", { thread: makeThread({ id: "external", workspace_id: "ws-known" }) });

    expect(mockTransport.listWorkspaces).not.toHaveBeenCalled();
  });

  it("applies a server-authoritative completion push", () => {
    useWorkspaceStore.setState({ threads: [makeThread()] });
    startPushListeners();

    pushEmitter.emit("thread.lifecycleChanged", {
      thread: makeThread({
        user_completed_at: "2026-08-12T08:00:00.000Z",
        scheduled_deletion_at: "2026-08-15T08:00:00.000Z",
      }),
    });

    expect(useWorkspaceStore.getState().threads).toEqual([
      expect.objectContaining({
        id: "thread-1",
        user_completed_at: "2026-08-12T08:00:00.000Z",
        scheduled_deletion_at: "2026-08-15T08:00:00.000Z",
      }),
    ]);
  });

  it.each([
    [{ completedBy: "auto" }, "thread-1"],
    [{}, null],
  ] as const)("offers the Undo line for a remote completion only when it is automatic (%o)", (marker, undoLineThreadId) => {
    useWorkspaceStore.setState({ threads: [makeThread()] });
    useCompletionStore.setState({ undoLineThreadId: null });
    startPushListeners();

    pushEmitter.emit("thread.lifecycleChanged", { thread: makeThread({ user_completed_at: "2026-08-12T08:00:00.000Z" }), ...marker });

    expect(useCompletionStore.getState().undoLineThreadId).toBe(undoLineThreadId);
  });

  it.each([
    ["an activity push", (id: string) => pushEmitter.emit("thread.activity", { threadId: id, at: "2026-01-03T00:00:00.000Z" })],
    ["a lifecycle push", (id: string) => pushEmitter.emit("thread.lifecycleChanged", { thread: makeThread({ id }) })],
  ])("clears a refused completion on %s for its thread, but keeps a retryable failure", (_push, push) => {
    useWorkspaceStore.setState({ threads: [makeThread(), makeThread({ id: "thread-2" })] });
    useCompletionStore.setState({
      entries: new Map([
        ["thread-1", { phase: "failed", failure: { kind: "refused", refusal: "running", message: "The thread is running" } }],
        ["thread-2", { phase: "failed", failure: { kind: "retryable", message: "socket closed" } }],
      ]),
    });
    startPushListeners();

    push("thread-1");
    push("thread-2");

    expect([...useCompletionStore.getState().entries.keys()]).toEqual(["thread-2"]);
  });

  it("removes a thread after an automatic deletion push", () => {
    useWorkspaceStore.setState({ threads: [makeThread(), makeThread({ id: "thread-2" })] });
    startPushListeners();

    pushEmitter.emit("thread.deleted", { threadId: "thread-1" });

    expect(useWorkspaceStore.getState().threads.map((thread) => thread.id)).toEqual(["thread-2"]);
  });
});

describe("ws-events thread.resumeScheduled", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({ threads: [makeThread({ id: "thread-1" })] });
    startPushListeners();
  });
  afterEach(() => stopPushListeners());

  const scheduledResume = () => useWorkspaceStore.getState().threads[0]?.scheduled_resume;

  it("shows a resume another client scheduled and clears it when cancelled", () => {
    pushEmitter.emit("thread.resumeScheduled", { threadId: "thread-1", resume: { turnId: "turn-7", at: "2026-10-11T14:05:00.000Z" } });
    expect(scheduledResume()).toEqual({ turnId: "turn-7", at: "2026-10-11T14:05:00.000Z" });

    pushEmitter.emit("thread.resumeScheduled", { threadId: "thread-1", resume: null });
    expect(scheduledResume()).toBeNull();
  });

  it("ignores a malformed schedule", () => {
    pushEmitter.emit("thread.resumeScheduled", { threadId: "thread-1", resume: { turnId: "turn-7", at: "soon" } });
    expect(scheduledResume()).toBeNull();
  });
});

describe("ws-events thread.status", () => {
  afterEach(() => {
    stopPushListeners();
    resetThreadStoreForTests();
  });

  it("leaves the thread array untouched for a repeated status or an unknown thread", () => {
    useWorkspaceStore.setState({ threads: [createMockThread({ id: "thread-1", status: "active" }), createMockThread({ id: "thread-2" })] });
    const before = useWorkspaceStore.getState().threads;
    startPushListeners();

    pushEmitter.emit("thread.status", { threadId: "thread-1", status: "active" });
    pushEmitter.emit("thread.status", { threadId: "missing", status: "paused" });

    expect(useWorkspaceStore.getState().threads).toBe(before);
  });

  it("replaces only the thread whose status changed", () => {
    const threads = [createMockThread({ id: "thread-1", status: "active" }), createMockThread({ id: "thread-2" })];
    useWorkspaceStore.setState({ threads });
    startPushListeners();

    pushEmitter.emit("thread.status", { threadId: "thread-1", status: "paused" });

    const next = useWorkspaceStore.getState().threads;
    expect(next[0]?.status).toBe("paused");
    expect(next[1]).toBe(threads[1]);
  });

  it("stops in-flight calls on interruption but leaves a background call for its late result", () => {
    const running = { toolInput: {}, output: null, isError: false, isComplete: false };
    resetThreadStoreForTests({
      records: new Map([["thread-1", {
        ...createEmptyThreadRecord(),
        toolCalls: [
          { ...running, id: "agent-bg", toolName: "Agent", background: true },
          { ...running, id: "read-1", toolName: "Read" },
        ],
      }]]),
    });
    startPushListeners();

    pushEmitter.emit("thread.status", { threadId: "thread-1", status: "interrupted" });

    expect(getTestThreadToolCalls("thread-1")).toEqual([
      expect.objectContaining({ id: "agent-bg", isComplete: false, output: null }),
      expect.objectContaining({ id: "read-1", isComplete: true, isError: true, output: "Cancelled" }),
    ]);
  });
});

describe("ws-events thread.startup.updated", () => {
  afterEach(() => {
    stopPushListeners();
    useThreadStartupStore.setState({ recordsByStartupId: {}, startupIdByThreadId: {} });
  });

  it("ignores an out-of-order startup revision", () => {
    const current: ThreadStartup = {
      startupId: "00000000-0000-4000-8000-000000000001",
      failureSeenAt: null,
      workspaceId: "ws-1",
      kind: "direct",
      state: "running",
      phase: "agent",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "agent", state: "running" },
      ],
      transcript: [],
      cancellation: "none",
      revision: 2,
      threadId: "00000000-0000-4000-8000-000000000002",
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:01.000Z",
    };
    startPushListeners();

    pushEmitter.emit("thread.startup.updated", current);
    pushEmitter.emit("thread.startup.updated", {
      ...current,
      revision: 1,
      state: "failed",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "agent", state: "failed" },
      ],
      error: { code: "STALE", message: "stale", retryable: true },
    });

    expect(useThreadStartupStore.getState().recordsByStartupId[current.startupId]).toMatchObject({
      revision: 2,
      state: "running",
    });
  });
});

describe("ws-events startupFix.updated", () => {
  const running = {
    fixId: "00000000-0000-4000-8000-0000000000f1",
    parentThreadId: "thread-1",
    fixThreadId: "fix-1",
    target: { kind: "setup" as const, actionId: "install", attemptId: "attempt-1" },
    state: "running" as const,
    stopCause: null,
    followUp: null,
    createdAt: "2026-09-02T12:00:00.000Z",
    endedAt: null,
    revision: 2,
  };

  afterEach(() => {
    stopPushListeners();
    useStartupFixStore.setState({ fixesById: {} });
  });

  it("ignores a lower revision that arrives after a newer one", () => {
    startPushListeners();
    pushEmitter.emit("startupFix.updated", running);
    pushEmitter.emit("startupFix.updated", { ...running, revision: 1, state: "stopped", stopCause: "user", endedAt: "2026-09-02T12:00:05.000Z" });
    expect(useStartupFixStore.getState().fixesById[running.fixId]).toMatchObject({ revision: 2, state: "running" });

    pushEmitter.emit("startupFix.updated", { ...running, revision: 3, state: "completed", endedAt: "2026-09-02T12:00:09.000Z" });
    expect(useStartupFixStore.getState().fixesById[running.fixId]).toMatchObject({ revision: 3, state: "completed" });
  });
});

describe("ws-events Project Actions", () => {
  const run = {
    threadId: "thread-1",
    workspaceId: "ws-1",
    actionId: "build",
    runId: "run-1",
    revision: 1,
    terminalSessionId: "terminal-1",
    trigger: "manual" as const,
    actionName: "Build",
    status: "completed" as const,
    snapshot: { platform: "windows" as const, script: "bun run build", checkoutPath: "C:\\repo", terminal: null, environmentNames: [] },
    createdAt: "2026-08-22T12:00:00.000Z",
    startedAt: "2026-08-22T12:00:00.000Z",
    finishedAt: "2026-08-22T12:00:01.000Z",
    exitCode: 0,
    port: null,
  };
  afterEach(() => {
    stopPushListeners();
    vi.mocked(openActionPreview).mockClear();
  });

  it("opens the requested preview once for the thread and still records the run", () => {
    useProjectActionStore.setState({ runsByThread: {} });
    startPushListeners();

    pushEmitter.emit("workspace.environment.action.updated", {
      threadId: run.threadId,
      actionId: run.actionId,
      runId: run.runId,
      run,
      openPreview: { url: "http://localhost:5173/" },
    });

    expect(vi.mocked(openActionPreview).mock.calls).toEqual([[{ threadId: "thread-1", url: "http://localhost:5173/" }]]);
    expect(useProjectActionStore.getState().runsByThread["thread-1"]?.build?.status).toBe("completed");
  });

  it("does not open a preview for a push that did not ask for one", () => {
    useProjectActionStore.setState({ runsByThread: {} });
    startPushListeners();

    pushEmitter.emit("workspace.environment.action.updated", {
      threadId: run.threadId,
      actionId: run.actionId,
      runId: run.runId,
      run,
    });

    expect(openActionPreview).not.toHaveBeenCalled();
    expect(useProjectActionStore.getState().runsByThread["thread-1"]?.build?.status).toBe("completed");
  });

  it("applies retained Action output outside Thread Overview and clears it on Thread deletion", () => {
    useProjectActionStore.setState({ runsByThread: {} });
    startPushListeners();

    pushEmitter.emit("workspace.environment.action.updated", {
      threadId: run.threadId,
      actionId: run.actionId,
      runId: run.runId,
      run,
    });
    expect(useProjectActionStore.getState().runsByThread["thread-1"]?.build?.status).toBe("completed");

    pushEmitter.emit("thread.deleted", { threadId: "thread-1" });
    expect(useProjectActionStore.getState().runsByThread["thread-1"]).toBeUndefined();
  });
});

describe("ws-events thread.checkoutChanged", () => {
  beforeEach(() => {
    stopPushListeners();
    useWorkspaceStore.setState({
      threads: [makeThread({ pull_requests: [createMockThreadPullRequest({ number: 10, linkVersion: "g1" })] })],
      prUrlsByThreadId: { "thread-1": "https://example.test/pr/10", other: "keep" },
      linkChecks: { "thread-1": { 10: createMockLinkChecks({ prNumber: 10 }) } },
    });
  });

  it("drops a malformed checkout push and a malformed checks push before touching state", () => {
    startPushListeners();
    const previous = useWorkspaceStore.getState();
    pushEmitter.emit("thread.checkoutChanged", { threadId: "thread-1", branch: "invalid" });
    pushEmitter.emit("thread.checksUpdated", { threadId: "thread-1", prNumber: 10, checks: { aggregate: "invalid" } });
    expect(useWorkspaceStore.getState().threads).toBe(previous.threads);
    expect(useWorkspaceStore.getState().linkChecks).toBe(previous.linkChecks);
  });

  it("changes a branch without touching any link's checks, and still forgets the cached PR URL", () => {
    startPushListeners();
    const before = useWorkspaceStore.getState().linkChecks;

    pushEmitter.emit("thread.checkoutChanged", {
      threadId: "thread-1",
      workspaceId: "ws-1",
      branch: "HEAD",
      checkoutState: "branchless",
      baseBranch: "feat/old",
      headSha: "3f9a1c2",
    });

    const state = useWorkspaceStore.getState();
    expect(state.threads[0]).toMatchObject({ branch: "HEAD", checkout_state: "branchless", base_branch: "feat/old", head_sha: "3f9a1c2" });
    expect(state.prUrlsByThreadId).toEqual({ other: "keep" });
    expect(state.linkChecks).toBe(before);
  });
});

describe("ws-events thread.checksUpdated", () => {
  const linkedThread = (versions: Array<[number, string]>) => makeThread({
    pull_requests: versions.map(([number, linkVersion]) => createMockThreadPullRequest({ number, linkVersion })),
  });
  const push = (linkChecks: ReturnType<typeof createMockLinkChecks>) =>
    pushEmitter.emit("thread.checksUpdated", { threadId: "thread-1", ...linkChecks });

  beforeEach(() => {
    stopPushListeners();
    useWorkspaceStore.setState({ prUrlsByThreadId: {}, linkChecks: {} });
    startPushListeners();
  });

  it("updates a PR that is not ranked first on its own line", () => {
    useWorkspaceStore.setState({ threads: [linkedThread([[10, "g1"], [20, "g2"]])] });
    push(createMockLinkChecks({ prNumber: 10, linkVersion: "g1", checks: createMockChecksStatus({ failing: 1 }, 3) }));
    push(createMockLinkChecks({ prNumber: 20, linkVersion: "g2", checks: createMockChecksStatus({ passing: 4 }, 4) }));

    const held = useWorkspaceStore.getState().linkChecks["thread-1"];
    expect(held?.[10]?.checks.aggregate).toBe("failing");
    expect(held?.[20]?.checks.aggregate).toBe("passing");
  });

  it("never paints a result read for an earlier link of the same number", () => {
    useWorkspaceStore.setState({ threads: [linkedThread([[10, "g1"]])] });
    pushEmitter.emit("thread.pullRequests", { threadId: "thread-1", pullRequests: [] });
    pushEmitter.emit("thread.pullRequests", { threadId: "thread-1", pullRequests: [
      createMockThreadPullRequest({ number: 10, linkVersion: "g2" }),
    ] });

    // The read for the unlinked PR was still in flight when the number was linked again.
    push(createMockLinkChecks({ prNumber: 10, linkVersion: "g1", checks: createMockChecksStatus({ failing: 2 }) }));

    expect(useWorkspaceStore.getState().linkChecks["thread-1"]).toBeUndefined();
  });

  it("evicts a PR's checks when it is unlinked or relinked under a new generation", () => {
    useWorkspaceStore.setState({ threads: [linkedThread([[10, "g1"], [20, "g2"]])] });
    push(createMockLinkChecks({ prNumber: 10, linkVersion: "g1" }));
    push(createMockLinkChecks({ prNumber: 20, linkVersion: "g2" }));

    pushEmitter.emit("thread.pullRequests", { threadId: "thread-1", pullRequests: [
      createMockThreadPullRequest({ number: 20, linkVersion: "g2" }),
    ] });
    expect(Object.keys(useWorkspaceStore.getState().linkChecks["thread-1"] ?? {})).toEqual(["20"]);

    pushEmitter.emit("thread.pullRequests", { threadId: "thread-1", pullRequests: [
      createMockThreadPullRequest({ number: 20, linkVersion: "g3" }),
    ] });
    expect(useWorkspaceStore.getState().linkChecks["thread-1"]).toBeUndefined();
  });

  it("keeps the newer read when an older one of the same generation arrives late", () => {
    useWorkspaceStore.setState({ threads: [linkedThread([[10, "g1"]])] });
    push(createMockLinkChecks({ prNumber: 10, checks: createMockChecksStatus({ passing: 1 }, 9) }));
    push(createMockLinkChecks({ prNumber: 10, checks: createMockChecksStatus({ failing: 1 }, 5) }));

    expect(useWorkspaceStore.getState().linkChecks["thread-1"]?.[10]?.checks.fetchedAt).toBe(9);
  });
});

describe("ws-events timer ownership", () => {
  afterEach(() => {
    stopPushListeners();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("releases pending checkout and catalog timers before removing listeners", () => {
    vi.useFakeTimers();
    const invalidate = vi.spyOn(useProviderCatalogStore.getState(), "invalidate");
    const checkoutEpoch = useDiffStore.getState().checkoutEpoch;
    startPushListeners();
    const timersBeforePushes = vi.getTimerCount();

    pushEmitter.emit("thread.checkoutChanged", {
      threadId: "thread-1",
      workspaceId: "ws-1",
      branch: "main",
      checkoutState: "named",
      baseBranch: "main",
      headSha: "3f9a1c2",
    });
    pushEmitter.emit("skills.changed", { providerIds: ["claude"] });
    expect(vi.getTimerCount()).toBe(timersBeforePushes + 2);
    stopPushListeners();

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(100);
    expect(useDiffStore.getState().checkoutEpoch).toBe(checkoutEpoch);
    expect(invalidate).not.toHaveBeenCalled();
  });
});

describe("ws-events skills.changed", () => {
  afterEach(() => {
    stopPushListeners();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("coalesces a burst of provider invalidations into one cache refresh", () => {
    vi.useFakeTimers();
    const invalidate = vi.spyOn(useProviderCatalogStore.getState(), "invalidate");
    startPushListeners();

    const change = { providerIds: ["claude", "copilot", "cursor"] as const };
    pushEmitter.emit("skills.changed", change);
    pushEmitter.emit("skills.changed", change);
    pushEmitter.emit("skills.changed", change);
    vi.advanceTimersByTime(100);

    expect(invalidate).toHaveBeenCalledOnce();
    expect(invalidate).toHaveBeenCalledWith(change.providerIds);
  });
});

describe("ws-events provider.catalogChanged", () => {
  afterEach(() => {
    stopPushListeners();
    vi.restoreAllMocks();
  });

  it("drops malformed catalog changes before store reconciliation", () => {
    const reconcile = vi.spyOn(useProviderCatalogStore.getState(), "reconcile");
    startPushListeners();

    pushEmitter.emit("provider.catalogChanged", { request: { providerId: "codex" } });

    expect(reconcile).not.toHaveBeenCalled();
  });
});

describe("ws-events approval.requested", () => {
  it.each(["approval.requested", "approval.resolved"] as const)("logs and drops malformed %s without changing state", (channel) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const request = createMockApproval({ requestId: "pending", threadId: "thread-1" });
    useApprovalStore.setState({ approvals: [{ ...request, settled: false }] });
    const before = useApprovalStore.getState();
    startPushListeners();
    expect(() => pushEmitter.emit(channel, { requestId: "pending", secret: "private" })).not.toThrow();
    expect(useApprovalStore.getState()).toBe(before);
    expect(warn.mock.calls).toEqual([[`[ws-events] dropped invalid ${channel} message`]]);
  });

  it("shows a cross-thread send approval only in the owner's dock", () => {
    const request = createMockApproval({ requestId: "approval-send", threadId: "thread-A", subject: { kind: "thread_operation", operation: "thread_send", targetThreadId: "thread-B", message: "Needs approval." } });
    useApprovalStore.setState({ approvals: [] });
    startPushListeners();
    const dockOf = (threadId: string) => selectDockApprovals(useApprovalStore.getState().approvals, threadId);
    expect(dockOf("thread-A")).toEqual([]);
    expect(dockOf("thread-B")).toEqual([]);

    act(() => pushEmitter.emit("approval.requested", request));

    expect(dockOf("thread-A").map(({ requestId, threadId, subject, settled }) => ({ requestId, threadId, subject, settled }))).toEqual([{
      requestId: "approval-send",
      threadId: "thread-A",
      subject: { kind: "thread_operation", operation: "thread_send", targetThreadId: "thread-B", message: "Needs approval." },
      settled: false,
    }]);
    expect(dockOf("thread-B")).toEqual([]);
  });

  afterEach(() => {
    stopPushListeners();
    vi.restoreAllMocks();
  });

  it("puts a pushed command approval in the dock, not the transcript", () => {
    const request = createMockApproval({ requestId: "permission-1", threadId: "thread-1" });
    useApprovalStore.setState({ approvals: [] });
    startPushListeners();

    expect(selectDockApprovals(useApprovalStore.getState().approvals, "thread-1")).toEqual([]);
    pushEmitter.emit("approval.requested", request);

    expect(selectDockApprovals(useApprovalStore.getState().approvals, "thread-1"))
      .toMatchObject([{ requestId: "permission-1", subject: { kind: "command", command: "git status" } }]);
  });
});

describe("ws-events turn file evidence", () => {
  beforeEach(() => {
    stopPushListeners();
    resetThreadStoreForTests({ currentThreadId: "thread-1" });
    useWorkspaceStore.setState({ threads: [makeThread()] });
    useDiffStore.setState({ diffRevisionByScope: {} });
    startPushListeners();
  });

  afterEach(() => stopPushListeners());

  const persisted = () => pushEmitter.emit("turn.persisted", {
    threadId: "thread-1",
    messageId: "message-1",
    settledMessage: { id: "message-1", sequence: 1 },
    toolCallCount: 0,
    executionId: "execution-1",
    outcome: "completed",
  });
  const evidence = (value: TurnFileEvidence) => pushEmitter.emit("turn.fileEvidence", createFileEvidenceEvent(value, { messageId: "message-1" }));
  const recorded: TurnFileEvidence = { state: "recorded", filesChanged: ["src/changed.ts"] };

  it("shows changed files when resolved evidence follows the pending push", () => {
    persisted();
    evidence({ state: "tracking" });
    expect(useDiffStore.getState().diffRevisionByScope["thread-1"]).toBeUndefined();
    expect(readThreadField("thread-1", (r) => r.persistedFilesChanged["message-1"])).toBeUndefined();

    evidence(recorded);

    expect(readThreadField("thread-1", (r) => r.persistedFilesChanged["message-1"])).toEqual(["src/changed.ts"]);
    expect(readThreadField("thread-1", (r) => r.latestTurnWithChanges)).toBe("message-1");
    expect(useDiffStore.getState().diffRevisionByScope["thread-1"]).toBe(1);
  });

  it("keeps resolved evidence when a duplicate turn.persisted or a stale pending push arrives", () => {
    persisted();
    evidence(recorded);

    persisted();
    evidence({ state: "tracking" });

    expect(readThreadField("thread-1", (r) => r.fileEvidence["execution-1"]?.evidence)).toEqual(recorded);
    expect(readThreadField("thread-1", (r) => r.persistedFilesChanged["message-1"])).toEqual(["src/changed.ts"]);
  });
});

describe("ws-events files.changed", () => {
  beforeEach(() => {
    useDiffStore.setState({ diffRevisionByScope: {} });
    vi.mocked(clearFileListCache).mockClear();
  });

  afterEach(() => stopPushListeners());

  it("invalidates the file autocomplete cache and bumps the diff revision for the pushed scope", () => {
    startPushListeners();

    pushEmitter.emit("files.changed", {
      workspaceId: "ws-1",
      threadId: "thread-1",
      changedPaths: ["new-folder/second.ts"],
      wholeWorkspace: false,
    });

    expect(clearFileListCache).toHaveBeenCalledWith("ws-1", "thread-1");
    expect(useDiffStore.getState().diffRevisionByScope["thread-1"]).toBe(1);
  });

  it("falls back to the workspace scope when the push carries no threadId", () => {
    startPushListeners();

    pushEmitter.emit("files.changed", {
      workspaceId: "ws-1",
      changedPaths: ["new-folder/second.ts"],
      wholeWorkspace: false,
    });

    expect(clearFileListCache).toHaveBeenCalledWith("ws-1", undefined);
    expect(useDiffStore.getState().diffRevisionByScope["ws-1"]).toBe(1);
  });
});
