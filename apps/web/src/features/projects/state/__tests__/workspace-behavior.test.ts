import { createMockWorkspace, createMockThread } from "@mcode/contracts/testing";
// @vitest-environment jsdom
import {
  resetThreadStoreForTests,
  getTestThreadError,
  hasTestThreadRecord,
} from "@/stores/thread-store-test-utils";
import { createEmptyThreadRecord, patchThreadRecord, type ThreadRecord } from "@/stores/thread-record";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useWorkspaceStore, __clearPendingThreadCreationsForTests } from "../workspaceStore";
import { emptyWorktreeListing, withListedWorktrees } from "../worktree-listing";
import { isThreadExecuting, scheduleDrainAfterEdit, useThreadStore } from "@/stores/threadStore";
import { useQueueStore } from "@/stores/queueStore";
import { releaseBrowserCaptureSpills } from "@/features/preview/capture/browser-capture-spill";
import { useComposerDraftStore, type ComposerDraft } from "@/stores/composerDraftStore";
import { toComposerAttachmentMetas } from "@/features/conversation/composer/draft/composer-attachment-operations";
import { useDiffStore } from "@/stores/diffStore";
import { usePreviewReferenceQueueStore } from "@/features/preview/state/previewReferenceQueueStore";
import { previewTabsScopeKey, usePreviewTabsStore } from "@/features/preview/state/previewTabsStore";
import { mockTransport } from "../../../../__tests__/mocks/transport";
import type { CreateAndSendResult, WorkspaceCreateResult } from "@mcode/contracts/ws/methods";
import type { SelectedTextComment } from "@mcode/contracts/models/selected-text-comment";
import type { ThreadStartup } from "@mcode/contracts/thread-startup";
import type { TurnRuntimeSnapshot } from "@mcode/contracts/models/turn-runtime";
import { act, renderHook } from "@testing-library/react";
import { useQueuedMessageDispatch } from "@/features/conversation/composer/queue/useQueuedMessageDispatch";
import { useThreadStartupStore } from "@/features/thread-startup";

const selectedTextComments: SelectedTextComment[] = [{
  id: "11111111-1111-4111-8111-111111111111",
  displayNumber: 1,
  source: {
    threadId: "parent-thread",
    messageId: "message-1",
    sourceRole: "assistant",
    start: 0,
    end: 5,
    quote: "focus",
  },
  note: "Explain this choice.",
  mentions: [],
}];

const pendingComposerDraft: ComposerDraft = {
  input: "Keep this request.",
  mentions: [],
  selectedTextComments,
  selectedTextCommentEditor: {
    source: selectedTextComments[0]!.source,
    note: "Keep this editor open.",
    mentions: [],
    escapeWarned: false,
    outsideWarned: false,
    anchor: "card",
  },
  attachments: [],
  modelId: "gpt-5.5",
  provider: "codex",
  reasoning: "high",
  fastMode: true,
};

function createMockCreateAndSendResult(
  overrides?: Parameters<typeof createMockThread>[0],
  runtimeSnapshot?: Partial<TurnRuntimeSnapshot>,
): CreateAndSendResult {
  const thread = createMockThread(overrides);
  return {
    ...thread,
    runtimeSnapshot: {
      threadId: thread.id,
      turnExecutionId: null,
      phase: "running",
      ...runtimeSnapshot,
    },
  };
}

function cancelledBeforeThread(startupId: string, workspaceId: string) {
  return {
    startupId,
    workspaceId,
    kind: "direct",
    state: "cancelled",
    phase: "thread",
    steps: [
      { phase: "thread", state: "cancelled" },
      { phase: "agent", state: "pending" },
    ],
    transcript: [],
    cancellation: "requested",
    revision: 1,
    createdAt: "2026-09-02T12:00:00.000Z",
    updatedAt: "2026-09-02T12:00:00.000Z",
  };
}

function expectPreparedCodexThread(
  thread: ReturnType<typeof useWorkspaceStore.getState>["threads"][number] | undefined,
) {
  expect(thread?.clientPreparing).toBe(true);
  expect(
    useWorkspaceStore.getState().pendingStartupByThreadId[thread!.id]?.queuedMessage,
  ).toBe("Hello world");
  expect(thread?.model).toBe("gpt-5.5");
  expect(thread?.provider).toBe("codex");
  expect(thread?.reasoning_level).toBe("high");
  expect(thread?.interaction_mode).toBe("plan");
  expect(thread?.permission_mode).toBe("full");
  expect(thread?.fast_mode).toBe(true);
}

function expectPreparedBranchThread(
  thread: ReturnType<typeof useWorkspaceStore.getState>["threads"][number] | undefined,
  parentId: string,
) {
  expect(thread?.clientPreparing).toBe(true);
  expect(thread?.parent_thread_id).toBe(parentId);
  expect(thread?.model).toBe("claude-opus-4-7");
  expect(thread?.provider).toBe("claude");
  expect(thread?.reasoning_level).toBe("max");
  expect(thread?.thinking).toBe(true);
}

function expectPersistedBranchSettings(
  thread: ReturnType<typeof useWorkspaceStore.getState>["threads"][number] | undefined,
) {
  expect(thread?.model).toBe("claude-opus-4-7");
  expect(thread?.reasoning_level).toBe("max");
}

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  getTransport: () => mockTransport,
}));

vi.mock("@/features/preview/capture/browser-capture-spill", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/preview/capture/browser-capture-spill")>()),
  releaseBrowserCaptureSpills: vi.fn(),
}));

function claimQueuedMessage(threadId: string, spillPath: string) {
  useQueueStore.getState().enqueue(threadId, {
    content: "queued follow-up",
    displayContent: "queued follow-up",
    attachments: [],
    model: "claude-sonnet-4-6",
    permissionMode: "full",
    browserCaptureSpillPaths: [spillPath],
  });
  return useQueueStore.getState().claimNextQueuedMessage(threadId)!;
}

function queueMessage(threadId: string) {
  expect(useQueueStore.getState().enqueue(threadId, {
    content: "queued follow-up",
    displayContent: "queued follow-up",
    attachments: [],
    model: "claude-sonnet-4-6",
    permissionMode: "full",
  })).toBe(true);
}

describe("Workspace Behavior", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    __clearPendingThreadCreationsForTests();
    useWorkspaceStore.setState({
      workspaces: [],
      activeWorkspaceId: null,
      threads: [],
      activeThreadId: null,
      loading: false,
      error: null,
    });
    usePreviewTabsStore.setState({ tabSetByScope: {}, liveChromeByScope: {}, persistentTabIdsByScope: {} });
    usePreviewReferenceQueueStore.setState({ signal: 0, queueByThread: {} });
    useComposerDraftStore.setState({ drafts: {}, pendingPrefill: null });
    useThreadStartupStore.setState({ recordsByStartupId: {}, startupIdByThreadId: {}, dismissedStartupIds: new Set() });
    useDiffStore.setState({
      rightPanelByThread: {},
      rightPanelFallbackByWorkspace: {},
    });
    useQueueStore.setState({
      queues: {},
      inFlightQueuedMessages: {},
      disposedQueuedMessages: {},
      queueGenerations: {},
      autoDrainSuppressedThreadIds: new Set<string>(),
      toast: null,
      editingThreadId: null,
    });
    vi.clearAllMocks();
  });

  it("when the user creates a workspace, it appears in the list", async () => {
    const ws = createMockWorkspace({ name: "my-project" });
    vi.mocked(mockTransport.createWorkspace).mockResolvedValue({ ok: true, workspace: ws, reused: false });

    const result = await useWorkspaceStore
      .getState()
      .createWorkspace("my-project", "/tmp/my-project");

    expect(result).toEqual({ ok: true, workspace: ws, reused: false });
    expect(useWorkspaceStore.getState().workspaces).toEqual([ws]);
  });

  it("when the user re-adds an existing project, it is deduped and moved to the front", async () => {
    const existing = createMockWorkspace({ id: "ws-existing", name: "existing" });
    const other = createMockWorkspace({ id: "ws-other", name: "other" });
    useWorkspaceStore.setState({ workspaces: [other, existing] });

    // Server is idempotent on path: re-adding returns the live workspace.
    vi.mocked(mockTransport.createWorkspace).mockResolvedValue({ ok: true, workspace: existing, reused: true });

    const result = await useWorkspaceStore
      .getState()
      .createWorkspace("existing", "/tmp/existing");

    expect(result).toEqual({ ok: true, workspace: existing, reused: true });
    const { workspaces } = useWorkspaceStore.getState();
    expect(workspaces).toEqual([existing, other]);
  });

  it("returns a rejected registration without changing the sidebar", async () => {
    const existing = createMockWorkspace({ id: "existing" });
    useWorkspaceStore.setState({ workspaces: [existing], activeWorkspaceId: existing.id });
    const rejected = { ok: false, error: { code: "path_not_found", message: "This folder doesn't exist." } } satisfies WorkspaceCreateResult;
    vi.mocked(mockTransport.createWorkspace).mockResolvedValue(rejected);

    expect(await useWorkspaceStore.getState().createWorkspace(undefined, "/missing")).toEqual(rejected);
    expect(useWorkspaceStore.getState().workspaces).toEqual([existing]);
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe("existing");
    expect(useWorkspaceStore.getState().error).toBeNull();
  });

  it("when the user deletes the active workspace, threads and selection clear", async () => {
    const ws = createMockWorkspace();
    const thread = createMockThread({ workspace_id: ws.id });

    useWorkspaceStore.setState({
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      threads: [thread],
      activeThreadId: thread.id,
    });

    await useWorkspaceStore.getState().deleteWorkspace(ws.id);

    const state = useWorkspaceStore.getState();
    expect(state.workspaces).toHaveLength(0);
    expect(state.activeWorkspaceId).toBeNull();
    expect(state.threads).toHaveLength(0);
    expect(state.activeThreadId).toBeNull();
  });

  it("does not drain while workspace deletion is awaiting the server", async () => {
    vi.useFakeTimers();
    const ws = createMockWorkspace({ id: "workspace-delete-pending" });
    const thread = createMockThread({ id: "thread-delete-pending", workspace_id: ws.id });
    useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id, threads: [thread], activeThreadId: thread.id });
    resetThreadStoreForTests({ currentThreadId: thread.id });
    queueMessage(thread.id);
    let resolveDelete!: () => void;
    (mockTransport.deleteWorkspace as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveDelete = resolve; }),
    );

    scheduleDrainAfterEdit(thread.id);
    const deleting = useWorkspaceStore.getState().deleteWorkspace(ws.id);
    await vi.advanceTimersByTimeAsync(400);

    expect(mockTransport.sendMessage).not.toHaveBeenCalled();

    resolveDelete();
    await deleting;
    vi.useRealTimers();
  });

  it("re-arms a queued drain when workspace deletion fails", async () => {
    vi.useFakeTimers();
    const ws = createMockWorkspace({ id: "workspace-delete-reject" });
    const thread = createMockThread({ id: "thread-delete-reject", workspace_id: ws.id });
    useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id, threads: [thread], activeThreadId: thread.id });
    resetThreadStoreForTests({ currentThreadId: thread.id });
    queueMessage(thread.id);
    (mockTransport.deleteWorkspace as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("delete failed"));

    await expect(useWorkspaceStore.getState().deleteWorkspace(ws.id)).rejects.toThrow("delete failed");
    await vi.advanceTimersByTimeAsync(400);

    expect(mockTransport.sendMessage).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("disposes queued leases when deleting a workspace and releases their spills only after failure settles", async () => {
    const ws = createMockWorkspace({ id: "workspace-delete-lease" });
    const thread = createMockThread({ id: "thread-delete-lease", workspace_id: ws.id });
    useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id, threads: [thread], activeThreadId: thread.id });
    const claimed = claimQueuedMessage(thread.id, "browser-capture-spill/workspace-delete.json");

    await useWorkspaceStore.getState().deleteWorkspace(ws.id);

    expect(useQueueStore.getState().queues[thread.id]).toBeUndefined();
    expect(useQueueStore.getState().inFlightQueuedMessages[thread.id]).toBeUndefined();
    expect(useQueueStore.getState().autoDrainSuppressedThreadIds.has(thread.id)).toBe(false);
    expect(useQueueStore.getState().queueGenerations[thread.id]).toBe(1);
    expect(releaseBrowserCaptureSpills).not.toHaveBeenCalled();

    useQueueStore.getState().settleQueuedDispatch(thread.id, claimed.id, false);

    expect(useQueueStore.getState().queues[thread.id]).toBeUndefined();
    expect(releaseBrowserCaptureSpills).toHaveBeenCalledWith(["browser-capture-spill/workspace-delete.json"]);
    expect(useQueueStore.getState().enqueue(thread.id, {
      content: "new queue after delete",
      displayContent: "new queue after delete",
      attachments: [],
      model: "claude-sonnet-4-6",
      permissionMode: "full",
    })).toBe(true);
    expect(useQueueStore.getState().claimNextQueuedMessage(thread.id)?.content).toBe("new queue after delete");
  });

  it("disposes queued leases when dismissing a preparing thread", () => {
    const ws = createMockWorkspace({ id: "workspace-dismiss-lease" });
    const thread = { ...createMockThread({ id: "thread-dismiss-lease", workspace_id: ws.id }), clientPreparing: true };
    useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id, threads: [thread], activeThreadId: thread.id });
    const claimed = claimQueuedMessage(thread.id, "browser-capture-spill/preparing-dismiss.json");

    useWorkspaceStore.getState().dismissPreparingThread(thread.id);

    expect(useQueueStore.getState().queues[thread.id]).toBeUndefined();
    expect(useQueueStore.getState().inFlightQueuedMessages[thread.id]).toBeUndefined();
    expect(useQueueStore.getState().autoDrainSuppressedThreadIds.has(thread.id)).toBe(false);
    expect(useQueueStore.getState().queueGenerations[thread.id]).toBe(1);
    expect(releaseBrowserCaptureSpills).not.toHaveBeenCalled();

    useQueueStore.getState().settleQueuedDispatch(thread.id, claimed.id, false);

    expect(useQueueStore.getState().queues[thread.id]).toBeUndefined();
    expect(releaseBrowserCaptureSpills).toHaveBeenCalledWith(["browser-capture-spill/preparing-dismiss.json"]);
    expect(useQueueStore.getState().enqueue(thread.id, {
      content: "new queue after dismiss",
      displayContent: "new queue after dismiss",
      attachments: [],
      model: "claude-sonnet-4-6",
      permissionMode: "full",
    })).toBe(true);
  });

  it("does not dispatch from a Send now callback captured before workspace teardown", async () => {
    const ws = createMockWorkspace({ id: "workspace-stale-continue" });
    const thread = createMockThread({ id: "thread-stale-continue", workspace_id: ws.id });
    useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id, threads: [thread], activeThreadId: thread.id });
    claimQueuedMessage(thread.id, "browser-capture-spill/stale-continue.json");
    useQueueStore.getState().settleQueuedDispatch(thread.id, useQueueStore.getState().inFlightQueuedMessages[thread.id]!.message.id, false);
    const queued = useQueueStore.getState().queues[thread.id]![0]!;
    const { result } = renderHook(() => useQueuedMessageDispatch(thread.id));
    const staleSendNow = result.current.sendNow;

    await useWorkspaceStore.getState().deleteWorkspace(ws.id);
    await act(async () => {
      await staleSendNow(queued);
    });

    expect(mockTransport.sendMessage).not.toHaveBeenCalled();
  });

  it("when the user deletes a non-active workspace, active selection is preserved", async () => {
    const wsActive = createMockWorkspace({ id: "ws-active" });
    const wsOther = createMockWorkspace({ id: "ws-other" });
    const thread = createMockThread({ workspace_id: wsActive.id });

    useWorkspaceStore.setState({
      workspaces: [wsActive, wsOther],
      activeWorkspaceId: wsActive.id,
      threads: [thread],
      activeThreadId: thread.id,
    });

    await useWorkspaceStore.getState().deleteWorkspace(wsOther.id);

    const state = useWorkspaceStore.getState();
    expect(state.workspaces).toHaveLength(1);
    expect(state.activeWorkspaceId).toBe("ws-active");
    expect(state.threads).toHaveLength(1);
    expect(state.activeThreadId).toBe(thread.id);
  });

  it("ignores an older hydration response after a newer whole-index snapshot", async () => {
    const ws1 = createMockWorkspace({ id: "ws-1" });
    const ws2 = createMockWorkspace({ id: "ws-2" });
    const threads1 = [
      createMockThread({ workspace_id: "ws-1", title: "Thread A" }),
    ];
    const threads2 = [
      createMockThread({ workspace_id: "ws-2", title: "Thread B" }),
    ];

    useWorkspaceStore.setState({ workspaces: [ws1, ws2] });

    let resolveSlowList!: (threads: typeof threads1) => void;
    (mockTransport.listAllThreads as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveSlowList = resolve;
        }),
      )
      .mockImplementationOnce(() => Promise.resolve([...threads1, ...threads2]));

    const slowLoad = useWorkspaceStore.getState().hydrateThreads();
    await useWorkspaceStore.getState().hydrateThreads();
    resolveSlowList(threads1);
    await slowLoad;

    const state = useWorkspaceStore.getState();
    expect(state.threads).toHaveLength(2);
    expect(state.threads.map((t) => t.title).sort()).toEqual(["Thread A", "Thread B"]);
  });

  it("when branchThread completes while hydrateThreads is in flight, stale listAllThreads does not drop the new branch", async () => {
    const ws = createMockWorkspace({ id: "ws-branch" });
    const parent = createMockThread({
      id: "parent-1",
      workspace_id: ws.id,
      title: "Parent",
    });
    let listResolve!: (value: typeof parent[]) => void;
    const listPromise = new Promise<typeof parent[]>((resolve) => {
      listResolve = resolve;
    });

    useWorkspaceStore.setState({
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      threads: [parent],
    });

    (mockTransport.listAllThreads as ReturnType<typeof vi.fn>).mockImplementation(() => listPromise);

    void useWorkspaceStore.getState().hydrateThreads();

    const child = createMockThread({
      id: "child-1",
      workspace_id: ws.id,
      title: "Forked",
      parent_thread_id: "parent-1",
    });
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(
      createMockCreateAndSendResult(child),
    );

    await useWorkspaceStore.getState().branchThread({
      sourceThreadId: "parent-1",
      content: "Continue",
      model: "gpt-4",
      mode: "direct",
      forkedFromMessageId: "msg-1",
    });

    expect(useWorkspaceStore.getState().threads.some((t) => t.id === "child-1")).toBe(true);

    listResolve([parent]);

    await listPromise;
    await Promise.resolve();

    expect(useWorkspaceStore.getState().threads.some((t) => t.id === "child-1")).toBe(true);
  });

  it("keeps a scheduled resume when a thread list fetched before it resolves afterwards", async () => {
    const ws = createMockWorkspace({ id: "ws-retry" });
    const thread = createMockThread({ id: "thread-retry", workspace_id: ws.id, scheduled_resume: null });
    let listResolve!: (value: typeof thread[]) => void;
    const listPromise = new Promise<typeof thread[]>((resolve) => {
      listResolve = resolve;
    });
    useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id, threads: [thread] });
    (mockTransport.listAllThreads as ReturnType<typeof vi.fn>).mockImplementation(() => listPromise);

    const loading = useWorkspaceStore.getState().hydrateThreads();
    const retry = { turnId: "turn-1", at: "2026-10-11T16:00:00.000Z" };
    useWorkspaceStore.getState().applyScheduledResume(thread.id, retry);
    listResolve([thread]);
    await loading;

    expect(useWorkspaceStore.getState().threads.find((t) => t.id === thread.id)?.scheduled_resume).toEqual(retry);
  });

  it("when createAndSendMessage completes while hydrateThreads is in flight, stale listAllThreads does not drop the new thread", async () => {
    const ws = createMockWorkspace({ id: "ws-first-msg" });
    const existing = createMockThread({
      id: "existing-1",
      workspace_id: ws.id,
      title: "Existing",
    });
    let listResolve!: (value: typeof existing[]) => void;
    const listPromise = new Promise<typeof existing[]>((resolve) => {
      listResolve = resolve;
    });

    useWorkspaceStore.setState({
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      threads: [existing],
    });

    (mockTransport.listAllThreads as ReturnType<typeof vi.fn>).mockImplementation(() => listPromise);

    void useWorkspaceStore.getState().hydrateThreads();

    const created = createMockThread({
      id: "new-first-send",
      workspace_id: ws.id,
      title: "New from first message",
    });
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(
      createMockCreateAndSendResult(created),
    );

    await useWorkspaceStore.getState().createAndSendMessage("Hello", "composer-2-fast");

    expect(useWorkspaceStore.getState().threads.some((t) => t.id === "new-first-send")).toBe(true);

    listResolve([existing]);

    await listPromise;
    await Promise.resolve();

    expect(useWorkspaceStore.getState().threads.some((t) => t.id === "new-first-send")).toBe(true);
  });

  it("keeps the pending startup identity through a thread-list refresh during startup", async () => {
    const ws = createMockWorkspace({ id: "ws-startup-refresh" });
    useWorkspaceStore.setState({
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      newThreadMode: "direct",
    });
    const created = createMockThread({
      id: "server-thread-refresh",
      workspace_id: ws.id,
      title: "Hello",
    });
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(
      createMockCreateAndSendResult(created),
    );

    await useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5");
    const before = useWorkspaceStore.getState().pendingStartupByThreadId[created.id];
    expect(before).toMatchObject({ context: "new-direct", queuedMessage: "Hello" });

    (mockTransport.listAllThreads as ReturnType<typeof vi.fn>).mockResolvedValue([created]);
    await useWorkspaceStore.getState().hydrateThreads();

    expect(useWorkspaceStore.getState().pendingStartupByThreadId[created.id]).toEqual(before);
  });

  it("keeps the durable thread running when the creation snapshot is pre-agent idle", async () => {
    const ws = createMockWorkspace({ id: "ws-idle-snapshot" });
    useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
    const created = createMockThread({ id: "server-thread-idle", workspace_id: ws.id });
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(
      createMockCreateAndSendResult(created, { phase: "idle" }),
    );

    await useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5");

    expect(useThreadStore.getState().runningThreadIds.has("server-thread-idle")).toBe(true);
  });

  it("clears the pending startup when the startup lifecycle completes", async () => {
    const ws = createMockWorkspace({ id: "ws-startup-complete" });
    useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
    const created = createMockThread({ id: "server-thread-done", workspace_id: ws.id });
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(
      createMockCreateAndSendResult(created),
    );

    await useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5");
    const pending = useWorkspaceStore.getState().pendingStartupByThreadId[created.id];
    expect(pending).toBeDefined();

    useThreadStartupStore.getState().apply({
      startupId: pending!.startupId,
      failureSeenAt: null,
      workspaceId: ws.id,
      kind: "direct",
      state: "completed",
      phase: "agent",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "agent", state: "completed" },
      ],
      transcript: [],
      cancellation: "none",
      revision: 1,
      threadId: created.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    });

    expect(useWorkspaceStore.getState().pendingStartupByThreadId[created.id]).toBeUndefined();
  });

  it("does not resurrect the pending startup when completion arrives before the creation response", async () => {
    const ws = createMockWorkspace({ id: "ws-startup-early-complete" });
    useWorkspaceStore.setState({
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      newThreadMode: "direct",
    });
    const created = createMockThread({ id: "server-thread-early", workspace_id: ws.id });
    // Dispatch paths complete startup inside createAndSend, so the terminal
    // push lands on the client before the RPC response resolves.
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockImplementation(
      async (params: { startupId: string }) => {
        useThreadStartupStore.getState().apply({
          startupId: params.startupId,
          failureSeenAt: null,
          workspaceId: ws.id,
          kind: "direct",
          state: "completed",
          phase: "agent",
          steps: [
            { phase: "thread", state: "completed" },
            { phase: "agent", state: "completed" },
          ],
          transcript: [],
          cancellation: "none",
          revision: 1,
          threadId: created.id,
          createdAt: "2026-09-02T12:00:00.000Z",
          updatedAt: "2026-09-02T12:00:00.000Z",
        });
        return createMockCreateAndSendResult(created);
      },
    );

    await useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5");

    expect(useWorkspaceStore.getState().threads.some((t) => t.id === created.id)).toBe(true);
    expect(useWorkspaceStore.getState().pendingStartupByThreadId[created.id]).toBeUndefined();
  });

  it.each(["applyThreadLifecycle", "applyThreadCreated"] as const)(
    "shows a new thread once when the server announces it through %s before the creation response",
    async (announce) => {
      const ws = createMockWorkspace({ id: `ws-early-${announce}` });
      useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id, threads: [], newThreadMode: "direct" });
      const created = createMockThread({ id: `server-thread-${announce}`, workspace_id: ws.id });
      let respond!: () => void;
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockImplementation(
        (params: { startupId: string }) => new Promise<CreateAndSendResult>((resolve) => {
          respond = () => resolve(createMockCreateAndSendResult(created));
          // The startup binds its thread, then the thread is announced, both before the response.
          useThreadStartupStore.getState().apply({
            startupId: params.startupId,
            failureSeenAt: null,
            workspaceId: ws.id,
            kind: "direct",
            state: "running",
            phase: "agent",
            steps: [{ phase: "thread", state: "completed" }, { phase: "agent", state: "running" }],
            transcript: [],
            cancellation: "none",
            revision: 1,
            threadId: created.id,
            createdAt: "2026-09-02T12:00:00.000Z",
            updatedAt: "2026-09-02T12:00:00.000Z",
          });
          useWorkspaceStore.getState()[announce](created);
        }),
      );

      // Scoped to this project: an earlier test's late refresh can add its own thread to the shared store.
      const rowIds = () => useWorkspaceStore.getState().threads.filter((thread) => thread.workspace_id === ws.id).map((thread) => thread.id);
      const send = useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5");
      await vi.waitFor(() => expect(respond).toBeTypeOf("function"));
      expect(rowIds()).toEqual([useWorkspaceStore.getState().activeThreadId]);

      respond();
      await send;
      expect(rowIds()).toEqual([created.id]);
    },
  );

  it("still adds a thread announced while another thread's creation is in flight", async () => {
    const ws = createMockWorkspace({ id: "ws-early-other" });
    useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id, threads: [], newThreadMode: "direct" });
    const other = createMockThread({ id: "thread-from-elsewhere", workspace_id: ws.id });
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise(() => {}));

    void useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5");
    await vi.waitFor(() => expect(useWorkspaceStore.getState().activeThreadId).not.toBeNull());
    useWorkspaceStore.getState().applyThreadLifecycle(other);

    expect(useWorkspaceStore.getState().threads.map((thread) => thread.id)).toContain(other.id);
  });

  it.each(["failed", "cancelled", "interrupted"] as const)(
    "clears the pending startup when the startup lifecycle ends %s",
    async (terminalState) => {
      const ws = createMockWorkspace({ id: `ws-startup-${terminalState}` });
      useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
      const created = createMockThread({ id: `server-thread-${terminalState}`, workspace_id: ws.id });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(
        createMockCreateAndSendResult(created),
      );

      await useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5");
      const pending = useWorkspaceStore.getState().pendingStartupByThreadId[created.id];
      expect(pending).toBeDefined();

      useThreadStartupStore.getState().apply({
        startupId: pending!.startupId,
        failureSeenAt: null,
        workspaceId: ws.id,
        kind: "direct",
        state: terminalState,
        phase: "agent",
        steps: [
          { phase: "thread", state: "completed" },
          { phase: "agent", state: terminalState },
        ],
        transcript: [],
        cancellation: "none",
        revision: 1,
        threadId: created.id,
        createdAt: "2026-09-02T12:00:00.000Z",
        updatedAt: "2026-09-02T12:00:00.000Z",
      });

      expect(useWorkspaceStore.getState().pendingStartupByThreadId[created.id]).toBeUndefined();
      // A pre-admission death never emits runtime events, so the optimistic
      // running mark would otherwise orphan the composer on "Stop agent".
      expect(isThreadExecuting(created.id)).toBe(false);
    },
  );

  it("keeps the running mark when startup completes, since runtime owns it", async () => {
    const ws = createMockWorkspace({ id: "ws-startup-complete-running" });
    useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
    const created = createMockThread({ id: "server-thread-running", workspace_id: ws.id });
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(
      createMockCreateAndSendResult(created),
    );

    await useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5");
    const pending = useWorkspaceStore.getState().pendingStartupByThreadId[created.id];

    useThreadStartupStore.getState().apply({
      startupId: pending!.startupId,
      failureSeenAt: null,
      workspaceId: ws.id,
      kind: "direct",
      state: "completed",
      phase: "agent",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "agent", state: "completed" },
      ],
      transcript: [],
      cancellation: "none",
      revision: 1,
      threadId: created.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    });

    expect(isThreadExecuting(created.id)).toBe(true);
  });

  it("keeps the running mark when a terminal record this client never owned applies to a live thread", async () => {
    const ws = createMockWorkspace({ id: "ws-foreign-terminal" });
    const created = createMockThread({ id: "server-thread-foreign", workspace_id: ws.id });
    useWorkspaceStore.setState({
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      threads: [created],
    });
    useThreadStore.setState((state) => ({
      runningThreadIds: new Set([...state.runningThreadIds, created.id]),
    }));

    const record = {
      startupId: "11111111-2222-4333-8444-555566667777",
      failureSeenAt: null,
      workspaceId: ws.id,
      kind: "direct" as const,
      state: "cancelled" as const,
      phase: "agent" as const,
      steps: [
        { phase: "thread" as const, state: "completed" as const },
        { phase: "agent" as const, state: "cancelled" as const },
      ],
      transcript: [],
      cancellation: "requested" as const,
      revision: 1,
      threadId: created.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    };
    useThreadStartupStore.getState().apply(record);
    // Replaying the same record (as recover() does on every lookup mount)
    // must be equally inert.
    useThreadStartupStore.getState().apply(record);

    expect(isThreadExecuting(created.id)).toBe(true);
  });

  it("keeps the running mark when a real turn was admitted while a stale pending entry lingers", async () => {
    const ws = createMockWorkspace({ id: "ws-admitted-turn" });
    useWorkspaceStore.setState({
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      newThreadMode: "direct",
    });
    const created = createMockThread({ id: "server-thread-admitted", workspace_id: ws.id });
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(
      createMockCreateAndSendResult(created),
    );

    await useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5");
    const pending = useWorkspaceStore.getState().pendingStartupByThreadId[created.id];
    expect(pending).toBeDefined();

    // A missed terminal push leaves the pending entry behind; a real admitted
    // turn meanwhile carries a turnExecutionId the optimistic mark never had.
    useThreadStore.setState((state) => ({
      records: patchThreadRecord(state.records, created.id, {
        turnExecutionId: "00000000-0000-4000-8000-0000000000aa",
        runtimePhase: "running",
      }),
    }));

    useThreadStartupStore.getState().apply({
      startupId: pending!.startupId,
      failureSeenAt: null,
      workspaceId: ws.id,
      kind: "direct",
      state: "cancelled",
      phase: "agent",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "agent", state: "cancelled" },
      ],
      transcript: [],
      cancellation: "requested",
      revision: 1,
      threadId: created.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    });

    expect(isThreadExecuting(created.id)).toBe(true);
  });

  it("clears the placeholder running mark when cancellation lands before the creation response", async () => {
    const ws = createMockWorkspace({ id: "ws-startup-early-cancel" });
    useWorkspaceStore.setState({
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      newThreadMode: "direct",
    });
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockImplementation(
      async (params: { startupId: string }) => {
        useThreadStartupStore.getState().apply({
          startupId: params.startupId,
          failureSeenAt: null,
          workspaceId: ws.id,
          kind: "direct",
          state: "cancelled",
          phase: "agent",
          steps: [
            { phase: "thread", state: "completed" },
            { phase: "agent", state: "cancelled" },
          ],
          transcript: [],
          cancellation: "requested",
          revision: 1,
          createdAt: "2026-09-02T12:00:00.000Z",
          updatedAt: "2026-09-02T12:00:00.000Z",
        });
        // The server rejects the RPC when its startup is cancelled.
        throw new Error("Startup was cancelled");
      },
    );

    await expect(
      useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5"),
    ).rejects.toThrow("cancelled");

    const placeholder = useWorkspaceStore.getState().threads.find((t) => t.clientError);
    expect(placeholder).toBeDefined();
    expect(isThreadExecuting(placeholder!.id)).toBe(false);
    expect(Object.keys(useWorkspaceStore.getState().pendingStartupByThreadId)).toHaveLength(0);
  });

  it("restores the queued message as a composer draft when startup is cancelled", async () => {
    const ws = createMockWorkspace({ id: "ws-cancelled-draft" });
    useWorkspaceStore.setState({
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      newThreadMode: "direct",
    });
    const created = createMockThread({ id: "server-thread-draft", workspace_id: ws.id });
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(
      createMockCreateAndSendResult(created, { phase: "idle" }),
    );

    await useWorkspaceStore.getState().createAndSendMessage("Hello again", "gpt-5.5");
    const pending = useWorkspaceStore.getState().pendingStartupByThreadId[created.id];
    expect(pending).toBeDefined();

    useThreadStartupStore.getState().apply({
      startupId: pending!.startupId,
      failureSeenAt: null,
      workspaceId: ws.id,
      kind: "direct",
      state: "cancelled",
      phase: "agent",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "agent", state: "cancelled" },
      ],
      transcript: [],
      cancellation: "requested",
      revision: 1,
      threadId: created.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    });

    expect(useComposerDraftStore.getState().getDraft(created.id)?.input).toBe("Hello again");
  });

  it("keeps saved cards in comment-only new and prompt-and-card branch creation transport", async () => {
    const workspace = createMockWorkspace({ id: "workspace-comments" });
    const created = createMockThread({ id: "thread-comments", workspace_id: workspace.id });
    const parent = createMockThread({ id: "parent-thread", workspace_id: workspace.id });
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(createMockCreateAndSendResult(created))
      .mockResolvedValueOnce(createMockCreateAndSendResult(created));
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      newThreadMode: "direct",
      newThreadBranch: "main",
    });

    await useWorkspaceStore.getState().createAndSendMessage(
      "",
      "composer-2-fast",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "",
      [],
      undefined,
      undefined,
      "standard",
      selectedTextComments,
      undefined,
      "automatic",
    );
    useWorkspaceStore.setState({ threads: [parent], activeThreadId: parent.id });
    await useWorkspaceStore.getState().branchThread({
      sourceThreadId: parent.id,
      content: "Continue from this point.",
      model: "composer-2-fast",
      mode: "direct",
      selectedTextComments,
    });

    const [newThreadCommand, branchCommand] = (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mock.calls;
    expect(newThreadCommand?.[0]).toEqual(expect.objectContaining({
      content: "",
      selectedTextComments,
      approvalReviewMode: "automatic",
    }));
    expect(branchCommand?.[0]).toEqual(expect.objectContaining({
      content: "Continue from this point.",
      parentThreadId: parent.id,
      selectedTextComments,
    }));
  });

  it("when first send creates a real thread, the new thread does not inherit the threadless right panel", async () => {
    const ws = createMockWorkspace({ id: "ws-first-send-panel" });
    const created = createMockThread({
      id: "created-thread",
      workspace_id: ws.id,
      title: "New Thread",
    });
    let resolveRpc!: (value: CreateAndSendResult) => void;
    const rpcPromise = new Promise<CreateAndSendResult>((resolve) => {
      resolveRpc = resolve;
    });

    useWorkspaceStore.setState({
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      threads: [],
      activeThreadId: null,
      pendingNewThread: true,
      newThreadMode: "direct",
      newThreadBranch: "main",
    });
    const diff = useDiffStore.getState();
    diff.showRightPanel(ws.id, null);
    diff.setRightPanelTab(ws.id, null, "preview");
    (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockReturnValue(rpcPromise);

    const sendOp = useWorkspaceStore.getState().createAndSendMessage("Hello", "composer-2-fast");
    await Promise.resolve();

    const placeholderId = useWorkspaceStore.getState().activeThreadId;
    expect(placeholderId).not.toBeNull();
    expect(diff.getRightPanelVisible(ws.id, placeholderId)).toBe(false);

    resolveRpc(createMockCreateAndSendResult(created));
    await sendOp;

    expect(useWorkspaceStore.getState().activeThreadId).toBe(created.id);
    expect(diff.getRightPanelVisible(ws.id, created.id)).toBe(false);
    expect(diff.getRightPanel(ws.id, null)).toMatchObject({
      visible: true,
      activeTab: "preview",
    });
  });

  it("when the user creates a thread, it appears in the list", async () => {
    const ws = createMockWorkspace();
    const thread = createMockThread({
      workspace_id: ws.id,
      title: "New Feature",
    });

    useWorkspaceStore.setState({
      workspaces: [ws],
      activeWorkspaceId: ws.id,
    });
    (
      mockTransport.createThread as ReturnType<typeof vi.fn>
    ).mockResolvedValue(thread);

    const result = await useWorkspaceStore
      .getState()
      .createThread("New Feature", "direct", "main");

    expect(result.title).toBe("New Feature");
    expect(useWorkspaceStore.getState().threads).toContainEqual(thread);
  });

  it("when creating a thread with no active workspace, it throws an error", async () => {
    useWorkspaceStore.setState({ activeWorkspaceId: null });

    await expect(
      useWorkspaceStore.getState().createThread("Test", "direct", "main"),
    ).rejects.toThrow("No active workspace");
  });

  it("when loadWorkspaces fails, the error is captured in state", async () => {
    (
      mockTransport.listWorkspaces as ReturnType<typeof vi.fn>
    ).mockRejectedValueOnce(new Error("network down"));

    await useWorkspaceStore.getState().loadWorkspaces();

    const state = useWorkspaceStore.getState();
    expect(state.error).toContain("network down");
    expect(state.loading).toBe(false);
  });

  describe("Browser profile reconciliation", () => {
    const reconcile = vi.fn(async (_workspaceIds: readonly string[]) => undefined);
    const originalBridge = Object.getOwnPropertyDescriptor(window, "desktopBridge");

    beforeEach(() => {
      reconcile.mockClear();
      Object.defineProperty(window, "desktopBridge", { configurable: true, value: { preview: { profiles: { reconcile } } } });
    });
    afterEach(() => {
      if (originalBridge) Object.defineProperty(window, "desktopBridge", originalBridge);
      else delete window.desktopBridge;
    });

    it("passes the complete successful list on every load, including reconnect and an empty list", async () => {
      const a = createMockWorkspace({ id: "11111111-1111-4111-8111-111111111111" });
      const b = createMockWorkspace({ id: "22222222-2222-4222-8222-222222222222" });
      vi.mocked(mockTransport.listWorkspaces).mockResolvedValueOnce([a, b]).mockResolvedValueOnce([b]).mockResolvedValueOnce([]);
      await useWorkspaceStore.getState().loadWorkspaces();
      await useWorkspaceStore.getState().loadWorkspaces();
      await useWorkspaceStore.getState().loadWorkspaces();
      expect(reconcile.mock.calls).toEqual([
        [["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]],
        [["22222222-2222-4222-8222-222222222222"]],
        [[]],
      ]);
    });

    it("keeps profiles when the workspace list fails", async () => {
      vi.mocked(mockTransport.listWorkspaces).mockRejectedValueOnce(new Error("disconnected"));
      await useWorkspaceStore.getState().loadWorkspaces();
      expect(reconcile).not.toHaveBeenCalled();
      expect(useWorkspaceStore.getState().loading).toBe(false);
    });

    it("loads workspace state without a desktop bridge", async () => {
      delete window.desktopBridge;
      const workspace = createMockWorkspace();
      vi.mocked(mockTransport.listWorkspaces).mockResolvedValueOnce([workspace]);
      await useWorkspaceStore.getState().loadWorkspaces();
      expect(useWorkspaceStore.getState().workspaces).toEqual([workspace]);
      expect(reconcile).not.toHaveBeenCalled();
    });
  });

  it("when deleteWorkspace RPC fails, workspace and threads remain in state", async () => {
    const ws = createMockWorkspace();
    const thread = createMockThread({ workspace_id: ws.id });

    useWorkspaceStore.setState({
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      threads: [thread],
      activeThreadId: thread.id,
    });

    (
      mockTransport.deleteWorkspace as ReturnType<typeof vi.fn>
    ).mockRejectedValueOnce(new Error("server error"));

    await expect(
      useWorkspaceStore.getState().deleteWorkspace(ws.id),
    ).rejects.toThrow("server error");

    const state = useWorkspaceStore.getState();
    expect(state.workspaces).toHaveLength(1);
    expect(state.threads).toHaveLength(1);
    expect(state.error).toContain("server error");
  });

  it("when the user deletes a thread, it is removed and active selection clears if it was active", async () => {
    const ws = createMockWorkspace();
    const thread1 = createMockThread({
      workspace_id: ws.id,
      id: "t-1",
      title: "Thread 1",
    });
    const thread2 = createMockThread({
      workspace_id: ws.id,
      id: "t-2",
      title: "Thread 2",
    });

    useWorkspaceStore.setState({
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      threads: [thread1, thread2],
      activeThreadId: "t-1",
    });

    await useWorkspaceStore.getState().deleteThread("t-1", false);

    const state = useWorkspaceStore.getState();
    expect(state.threads).toHaveLength(1);
    expect(state.threads[0].id).toBe("t-2");
    expect(state.activeThreadId).toBeNull();
  });

  describe("selected conversation reconciliation after removal", () => {
    type RemovalPath = "workspace" | "preparing" | "client-only" | "persisted";

    async function removeThread(path: RemovalPath, threadId: string, workspaceId: string): Promise<void> {
      switch (path) {
        case "workspace":
          await useWorkspaceStore.getState().deleteWorkspace(workspaceId);
          return;
        case "preparing":
          useWorkspaceStore.getState().dismissPreparingThread(threadId);
          return;
        case "client-only":
        case "persisted":
          await useWorkspaceStore.getState().deleteThread(threadId, false);
      }
    }

    it.each<RemovalPath>(["workspace", "preparing", "client-only", "persisted"])(
      "does not reload the selected conversation after removing an unrelated %s",
      async (path) => {
        const activeWorkspace = createMockWorkspace({ id: "ws-active" });
        const removedWorkspace = createMockWorkspace({ id: "ws-removed" });
        const activeThread = createMockThread({ id: "thread-active", workspace_id: activeWorkspace.id });
        const removedThread = {
          ...createMockThread({ id: "thread-removed", workspace_id: path === "workspace" ? removedWorkspace.id : activeWorkspace.id }),
          ...(path === "preparing" || path === "client-only" ? { clientPreparing: true } : {}),
        };
        useWorkspaceStore.setState({
          workspaces: path === "workspace" ? [activeWorkspace, removedWorkspace] : [activeWorkspace],
          activeWorkspaceId: activeWorkspace.id,
          threads: [activeThread, removedThread],
          activeThreadId: activeThread.id,
        });

        await removeThread(path, path === "workspace" ? activeThread.id : removedThread.id, removedWorkspace.id);

        expect(useWorkspaceStore.getState().activeThreadId).toBe(activeThread.id);
      },
    );

    it.each<RemovalPath>(["workspace", "preparing", "client-only", "persisted"])(
      "deactivates the selected conversation after removing the selected %s",
      async (path) => {
        const workspace = createMockWorkspace({ id: "ws-selected" });
        const selectedThread = {
          ...createMockThread({ id: "thread-selected", workspace_id: workspace.id }),
          ...(path === "preparing" || path === "client-only" ? { clientPreparing: true } : {}),
        };
        useWorkspaceStore.setState({
          workspaces: [workspace],
          activeWorkspaceId: workspace.id,
          threads: [selectedThread],
          activeThreadId: selectedThread.id,
        });

        await removeThread(path, selectedThread.id, workspace.id);

        expect(useWorkspaceStore.getState().activeThreadId).toBeNull();
      },
    );
  });

  // ── deleteThread → clearThreadState integration ──────────────────────

  describe("deleteThread clears threadStore per-thread state", () => {
    it("removes deleted thread from all per-thread maps in threadStore", async () => {
      const ws = createMockWorkspace();
      const thread = createMockThread({ workspace_id: ws.id, id: "t-del" });

      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
        threads: [thread],
        activeThreadId: null,
      });

      // Seed per-thread maps so we can verify they get pruned.
      resetThreadStoreForTests({
        currentThreadId: null,
        runningThreadIds: new Set(["t-del"]),
        records: new Map<string, ThreadRecord>([
          [
            "t-del",
            {
              ...createEmptyThreadRecord(),
              error: "some error",
              streaming: "some text",
              agentStartTime: Date.now(),
              runtimePhase: "running",
              turnExecutionId: "00000000-0000-4000-8000-000000000001",
            },
          ],
          ["other-thread", createEmptyThreadRecord()],
        ]),
      });
      useThreadStore.setState({
        recapByThread: {
          "t-del": {
            text: "Delete this thread",
            signature: "sig-del",
            coveredMessageId: "msg-del",
            generatedAt: "2026-06-25T10:00:00.000Z",
          },
        },
      });

      await useWorkspaceStore.getState().deleteThread("t-del", false);

      const ts = useThreadStore.getState();
      expect(ts.runningThreadIds.has("t-del")).toBe(false);
      expect(hasTestThreadRecord("t-del")).toBe(false);
      expect(ts.recapByThread["t-del"]).toBeUndefined();
    });

    it("preserves per-thread maps for other threads when deleting one", async () => {
      const ws = createMockWorkspace();
      const t1 = createMockThread({ workspace_id: ws.id, id: "t-keep" });
      const t2 = createMockThread({ workspace_id: ws.id, id: "t-del" });

      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
        threads: [t1, t2],
        activeThreadId: null,
      });

      resetThreadStoreForTests({
        currentThreadId: null,
        runningThreadIds: new Set(["t-keep", "t-del"]),
        records: new Map<string, ThreadRecord>([
          ["t-keep", {
            ...createEmptyThreadRecord(),
            error: "keep error",
            runtimePhase: "running",
            turnExecutionId: "00000000-0000-4000-8000-000000000001",
          }],
          ["t-del", {
            ...createEmptyThreadRecord(),
            error: "del error",
            runtimePhase: "running",
            turnExecutionId: "00000000-0000-4000-8000-000000000002",
          }],
        ]),
      });
      useThreadStore.setState({
        recapByThread: {
          "t-keep": {
            text: "Keep this thread",
            signature: "sig-keep",
            coveredMessageId: "msg-keep",
            generatedAt: "2026-06-25T10:00:00.000Z",
          },
          "t-del": {
            text: "Delete this thread",
            signature: "sig-del",
            coveredMessageId: "msg-del",
            generatedAt: "2026-06-25T10:01:00.000Z",
          },
        },
      });

      await useWorkspaceStore.getState().deleteThread("t-del", false);

      const ts = useThreadStore.getState();
      // Deleted thread is gone.
      expect(hasTestThreadRecord("t-del")).toBe(false);
      expect(ts.runningThreadIds.has("t-del")).toBe(false);
      expect(ts.recapByThread["t-del"]).toBeUndefined();
      // Other thread is preserved.
      expect(getTestThreadError("t-keep")).toBe("keep error");
      expect(ts.runningThreadIds.has("t-keep")).toBe(true);
      expect(ts.recapByThread["t-keep"]?.text).toBe("Keep this thread");
    });

    it("clears preview browser state and queued preview references for the deleted thread", async () => {
      const ws = createMockWorkspace();
      const thread = createMockThread({ workspace_id: ws.id, id: "t-preview" });

      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
        threads: [thread],
        activeThreadId: null,
      });
      usePreviewTabsStore.setState({
        tabSetByScope: {
          [previewTabsScopeKey(ws.id, "t-preview")]: {
            threadId: "t-preview",
            activeTabId: "tab-1",
            tabs: [{
              id: "tab-1",
              threadId: "t-preview",
              title: null,
              url: "https://example.test",
              faviconUrl: null,
              warm: true,
              active: true,
            }],
          },
        },
        liveChromeByScope: {
          [previewTabsScopeKey(ws.id, "t-preview")]: { title: "Example", url: "https://example.test", favicon: null },
        },
      });
      usePreviewReferenceQueueStore.getState().enqueuePreviewReference("t-preview", {
        id: "att-1",
        name: "capture.png",
        mimeType: "image/png",
        sizeBytes: 10,
        previewUrl: "data:image/png;base64,AA==",
        filePath: null,
      });

      await useWorkspaceStore.getState().deleteThread("t-preview", false);

      expect(usePreviewTabsStore.getState().tabSetByScope[previewTabsScopeKey(ws.id, "t-preview")]).toBeUndefined();
      expect(usePreviewTabsStore.getState().liveChromeByScope[previewTabsScopeKey(ws.id, "t-preview")]).toBeUndefined();
      expect(usePreviewReferenceQueueStore.getState().queueByThread["t-preview"]).toBeUndefined();
    });

    it("clears all per-thread maps for all threads when deleting a workspace", async () => {
      const ws = createMockWorkspace({ id: "ws-del" });
      const t1 = createMockThread({ workspace_id: "ws-del", id: "t-1" });
      const t2 = createMockThread({ workspace_id: "ws-del", id: "t-2" });

      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: "ws-del",
        threads: [t1, t2],
        activeThreadId: null,
      });

      resetThreadStoreForTests({
        currentThreadId: null,
        runningThreadIds: new Set(["t-1", "t-2"]),
        records: new Map<string, ThreadRecord>([
          ["t-1", {
            ...createEmptyThreadRecord(),
            error: "err-1",
            streaming: "text-1",
            runtimePhase: "running",
            turnExecutionId: "00000000-0000-4000-8000-000000000001",
          }],
          ["t-2", {
            ...createEmptyThreadRecord(),
            error: "err-2",
            streaming: "text-2",
            runtimePhase: "running",
            turnExecutionId: "00000000-0000-4000-8000-000000000002",
          }],
          ["other-workspace-thread", createEmptyThreadRecord()],
        ]),
      });
      useThreadStore.setState({
        recapByThread: {
          "t-1": {
            text: "Delete one",
            signature: "sig-1",
            coveredMessageId: "msg-1",
            generatedAt: "2026-06-25T10:00:00.000Z",
          },
          "t-2": {
            text: "Delete two",
            signature: "sig-2",
            coveredMessageId: "msg-2",
            generatedAt: "2026-06-25T10:01:00.000Z",
          },
          "other-workspace-thread": {
            text: "Keep other workspace",
            signature: "sig-other",
            coveredMessageId: "msg-other",
            generatedAt: "2026-06-25T10:02:00.000Z",
          },
        },
      });

      await useWorkspaceStore.getState().deleteWorkspace("ws-del");

      const ts = useThreadStore.getState();
      expect(ts.runningThreadIds.has("t-1")).toBe(false);
      expect(ts.runningThreadIds.has("t-2")).toBe(false);
      expect(hasTestThreadRecord("t-1")).toBe(false);
      expect(hasTestThreadRecord("t-2")).toBe(false);
      expect(ts.recapByThread).toEqual({
        "other-workspace-thread": {
          text: "Keep other workspace",
          signature: "sig-other",
          coveredMessageId: "msg-other",
          generatedAt: "2026-06-25T10:02:00.000Z",
        },
      });
    });
  });

  describe("optimistic thread scaffolding", () => {
    it("rekeys a confirmed creation after its response is lost and refreshes the worktree list", async () => {
      const ws = createMockWorkspace({ id: "ws-lost-response" });
      const durable = createMockThread({
        id: "durable-after-reconnect",
        workspace_id: ws.id,
        mode: "worktree",
        worktree_path: "/repo/new-worktree",
      });
      let rejectRpc!: (reason: Error) => void;
      let resolveWorktrees!: (value: Awaited<ReturnType<typeof mockTransport.listWorktrees>>) => void;
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockReturnValueOnce(
        new Promise<CreateAndSendResult>((_resolve, reject) => { rejectRpc = reject; }),
      );
      (mockTransport.listWorktrees as ReturnType<typeof vi.fn>).mockReturnValueOnce(
        new Promise((resolve) => { resolveWorktrees = resolve; }),
      );
      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
        newThreadMode: "worktree",
        newThreadBranch: "main",
        worktreeListing: emptyWorktreeListing(ws.id),
      });

      const sending = useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5");
      const placeholderId = useWorkspaceStore.getState().activeThreadId!;
      (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        startupId: placeholderId,
        workspaceId: ws.id,
        kind: "managed-worktree",
        state: "running",
        phase: "agent",
        steps: [
          { phase: "thread", state: "completed" },
          { phase: "worktree", state: "completed" },
          { phase: "setup", state: "completed" },
          { phase: "agent", state: "running" },
        ],
        transcript: [],
        cancellation: "none",
        revision: 1,
        threadId: durable.id,
        createdAt: "2026-09-02T12:00:00.000Z",
        updatedAt: "2026-09-02T12:00:00.000Z",
      });
      (mockTransport.listAllThreads as ReturnType<typeof vi.fn>).mockResolvedValueOnce([durable]);

      await useWorkspaceStore.getState().recoverPreparingThreads();
      expect(useWorkspaceStore.getState().activeThreadId).toBe(durable.id);
      expect(useWorkspaceStore.getState().threads.map((thread) => thread.id)).toEqual([durable.id]);
      expect(useWorkspaceStore.getState().pendingStartupByThreadId[durable.id]?.startupId).toBe(placeholderId);
      expect(mockTransport.listWorktrees).toHaveBeenCalledWith(ws.id);

      rejectRpc(new Error("Connection closed before reply"));
      await expect(sending).rejects.toThrow("Connection closed before reply");
      expect(useWorkspaceStore.getState().threads[0]?.clientError).toBeUndefined();
      expect(mockTransport.createAndSendMessage).toHaveBeenCalledTimes(1);

      const worktrees = [{ name: "new-worktree", path: durable.worktree_path!, branch: "main", managed: true }];
      resolveWorktrees(worktrees);
      await vi.waitFor(() => expect(useWorkspaceStore.getState().worktreeListing.worktrees).toEqual(worktrees));
    });

    it("stamps the server execution on a creation recovered before its response arrives", async () => {
      const ws = createMockWorkspace({ id: "ws-binding-race" });
      const durable = createMockThread({ id: "durable-binding-race", workspace_id: ws.id });
      const executionId = "44444444-4444-4444-8444-444444444444";
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise<CreateAndSendResult>(() => {}));
      useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });

      void useWorkspaceStore.getState().createAndSendMessage("Hello", "claude-opus-5-5");
      const placeholderId = useWorkspaceStore.getState().activeThreadId!;
      (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        startupId: placeholderId,
        workspaceId: ws.id,
        kind: "direct",
        state: "running",
        phase: "agent",
        steps: [{ phase: "thread", state: "completed" }, { phase: "agent", state: "running" }],
        transcript: [],
        cancellation: "none",
        revision: 1,
        threadId: durable.id,
        createdAt: "2026-10-06T12:00:00.000Z",
        updatedAt: "2026-10-06T12:00:00.000Z",
      });
      (mockTransport.listAllThreads as ReturnType<typeof vi.fn>).mockResolvedValueOnce([durable]);
      (mockTransport.listRunning as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        { threadId: durable.id, turnExecutionId: executionId, phase: "running" } satisfies TurnRuntimeSnapshot,
      ]);

      await useWorkspaceStore.getState().recoverPreparingThreads();

      expect(useWorkspaceStore.getState().activeThreadId).toBe(durable.id);
      const record = useThreadStore.getState().records.get(durable.id);
      expect({ phase: record?.runtimePhase, turnExecutionId: record?.turnExecutionId })
        .toEqual({ phase: "running", turnExecutionId: executionId });
    });

    it("adopts the durable thread a cancelled startup made in place of its failed placeholder", async () => {
      const ws = createMockWorkspace({ id: "ws-keep-cancelled" });
      const durable = createMockThread({ id: "durable-keep-cancelled", workspace_id: ws.id });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("Thread startup was cancelled"));
      useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });

      await expect(useWorkspaceStore.getState().createAndSendMessage("Hello", "claude-opus-5-5")).rejects.toThrow("Thread startup was cancelled");
      const placeholderId = useWorkspaceStore.getState().activeThreadId!;
      expect(useWorkspaceStore.getState().threads.find((thread) => thread.id === placeholderId)?.clientError).toBe("Error: Thread startup was cancelled");
      (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        startupId: placeholderId,
        workspaceId: ws.id,
        kind: "direct",
        state: "cancelled",
        phase: "agent",
        steps: [{ phase: "thread", state: "completed" }, { phase: "agent", state: "cancelled" }],
        transcript: [],
        cancellation: "requested",
        revision: 2,
        threadId: durable.id,
        createdAt: "2026-10-11T12:00:00.000Z",
        updatedAt: "2026-10-11T12:00:00.000Z",
      });
      (mockTransport.listAllThreads as ReturnType<typeof vi.fn>).mockResolvedValueOnce([durable]);
      (mockTransport.listRunning as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);

      await expect(useWorkspaceStore.getState().adoptPreparingThread(placeholderId)).resolves.toMatchObject({ id: durable.id });

      expect(useWorkspaceStore.getState().activeThreadId).toBe(durable.id);
      expect(useWorkspaceStore.getState().threads.map((thread) => thread.id)).toEqual([durable.id]);
    });

    it("refuses to adopt a placeholder whose startup made no thread", async () => {
      const ws = createMockWorkspace({ id: "ws-keep-unbound" });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("Thread startup was cancelled"));
      useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });

      await expect(useWorkspaceStore.getState().createAndSendMessage("Hello", "claude-opus-5-5")).rejects.toThrow();
      const placeholderId = useWorkspaceStore.getState().activeThreadId!;
      (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        startupId: placeholderId,
        workspaceId: ws.id,
        kind: "direct",
        state: "cancelled",
        phase: "thread",
        steps: [{ phase: "thread", state: "cancelled" }, { phase: "agent", state: "pending" }],
        transcript: [],
        cancellation: "requested",
        revision: 2,
        createdAt: "2026-10-11T12:00:00.000Z",
        updatedAt: "2026-10-11T12:00:00.000Z",
      });

      await expect(useWorkspaceStore.getState().adoptPreparingThread(placeholderId)).rejects.toThrow("The server has no thread for this startup yet");
      expect(useWorkspaceStore.getState().threads.map((thread) => thread.id)).toEqual([placeholderId]);
    });

    it("uses a binding push when an in-flight lookup returns an older unbound startup", async () => {
      const ws = createMockWorkspace({ id: "ws-late-binding-push" });
      const durable = createMockThread({ id: "durable-late-binding", workspace_id: ws.id });
      useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(new Error("Response lost"));
      await expect(useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5"))
        .rejects.toThrow("Response lost");
      const placeholderId = useWorkspaceStore.getState().activeThreadId!;
      let resolveLookup!: (record: ThreadStartup | null) => void;
      (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>).mockReturnValueOnce(
        new Promise<ThreadStartup | null>((resolve) => { resolveLookup = resolve; }),
      );
      (mockTransport.listAllThreads as ReturnType<typeof vi.fn>).mockResolvedValueOnce([durable]);
      const recovery = useWorkspaceStore.getState().recoverPreparingThreads();
      const startup: ThreadStartup = {
        startupId: placeholderId,
        failureSeenAt: null,
        workspaceId: ws.id,
        kind: "direct",
        state: "running",
        phase: "thread",
        steps: [{ phase: "thread", state: "running" }, { phase: "agent", state: "pending" }],
        transcript: [],
        cancellation: "none",
        revision: 1,
        createdAt: "2026-09-02T12:00:00.000Z",
        updatedAt: "2026-09-02T12:00:00.000Z",
      };
      useThreadStartupStore.getState().apply({ ...startup, threadId: durable.id, revision: 2 });
      resolveLookup(startup);
      await recovery;

      expect(useWorkspaceStore.getState().threads.map((thread) => thread.id)).toEqual([durable.id]);
      expect(useWorkspaceStore.getState().activeThreadId).toBe(durable.id);
      expect(mockTransport.listAllThreads).toHaveBeenCalledTimes(1);
      expect(mockTransport.createAndSendMessage).toHaveBeenCalledTimes(1);
    });

    it("keeps the unsent prompt when a bound startup is interrupted before agent admission", async () => {
      const ws = createMockWorkspace({ id: "ws-interrupted-before-agent" });
      const durable = createMockThread({
        id: "durable-interrupted",
        workspace_id: ws.id,
        mode: "worktree",
        worktree_path: "/repo/interrupted",
      });
      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
        newThreadMode: "worktree",
        newThreadBranch: "main",
      });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(new Error("Reply lost"));
      await expect(useWorkspaceStore.getState().createAndSendMessage("Keep the whole prompt", "gpt-5.5"))
        .rejects.toThrow("Reply lost");
      const placeholderId = useWorkspaceStore.getState().activeThreadId!;
      const parkedDraft = {
        ...pendingComposerDraft,
        input: "Keep the whole prompt",
        attachments: [{
          id: "pending-preview",
          name: "preview.png",
          mimeType: "image/png",
          sizeBytes: 12,
          filePath: "C:/tmp/preview.png",
          previewUrl: "blob:pending-preview",
        }],
      };
      useComposerDraftStore.getState().saveDraft(placeholderId, parkedDraft);
      const revokePreview = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
      (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        startupId: placeholderId,
        workspaceId: ws.id,
        kind: "managed-worktree",
        state: "interrupted",
        phase: "worktree",
        steps: [
          { phase: "thread", state: "completed" },
          { phase: "worktree", state: "interrupted" },
          { phase: "setup", state: "pending" },
          { phase: "agent", state: "pending" },
        ],
        transcript: [],
        cancellation: "none",
        revision: 1,
        threadId: durable.id,
        createdAt: "2026-09-02T12:00:00.000Z",
        updatedAt: "2026-09-02T12:00:00.000Z",
      });
      (mockTransport.listAllThreads as ReturnType<typeof vi.fn>).mockResolvedValueOnce([durable]);

      await useWorkspaceStore.getState().recoverPreparingThreads();

      expect(useWorkspaceStore.getState().activeThreadId).toBe(durable.id);
      expect(useComposerDraftStore.getState().getDraft(durable.id)).toEqual(parkedDraft);
      expect(useComposerDraftStore.getState().getDraft(placeholderId)).toBeUndefined();
      expect(revokePreview).not.toHaveBeenCalled();
      expect(mockTransport.createAndSendMessage).toHaveBeenCalledTimes(1);
      revokePreview.mockRestore();
    });

    it("finishes reconciliation when a startup binds after the reconnect lookup", async () => {
      const ws = createMockWorkspace({ id: "ws-late-binding" });
      const durable = createMockThread({ id: "durable-late-binding", workspace_id: ws.id });
      useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(new Error("Response lost"));
      await expect(useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5"))
        .rejects.toThrow("Response lost");
      const placeholderId = useWorkspaceStore.getState().activeThreadId!;
      const unbound = {
        startupId: placeholderId,
        failureSeenAt: null,
        workspaceId: ws.id,
        kind: "direct" as const,
        state: "running" as const,
        phase: "thread" as const,
        steps: [
          { phase: "thread" as const, state: "running" as const },
          { phase: "agent" as const, state: "pending" as const },
        ],
        transcript: [],
        cancellation: "none" as const,
        revision: 1,
        createdAt: "2026-09-02T12:00:00.000Z",
        updatedAt: "2026-09-02T12:00:00.000Z",
      };
      (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>).mockResolvedValueOnce(unbound);
      await useWorkspaceStore.getState().recoverPreparingThreads();
      expect(useWorkspaceStore.getState().activeThreadId).toBe(placeholderId);

      const bound = {
        ...unbound,
        phase: "agent" as const,
        steps: [
          { phase: "thread" as const, state: "completed" as const },
          { phase: "agent" as const, state: "running" as const },
        ],
        threadId: durable.id,
        revision: 2,
      };
      (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>).mockResolvedValueOnce(bound);
      (mockTransport.listAllThreads as ReturnType<typeof vi.fn>).mockResolvedValueOnce([durable]);
      useThreadStartupStore.getState().apply(bound);

      await vi.waitFor(() => expect(useWorkspaceStore.getState().activeThreadId).toBe(durable.id));
      expect(useWorkspaceStore.getState().threads.map((thread) => thread.id)).toEqual([durable.id]);
      expect(mockTransport.createAndSendMessage).toHaveBeenCalledTimes(1);
    });

    it("retries an unconfirmed creation with its original startup id", async () => {
      const ws = createMockWorkspace({ id: "ws-retry-same-startup" });
      useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(new Error("Response lost"))
        .mockResolvedValueOnce(createMockCreateAndSendResult({ id: "durable-retry", workspace_id: ws.id }));

      await expect(useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5"))
        .rejects.toThrow("Response lost");
      const placeholderId = useWorkspaceStore.getState().activeThreadId!;
      const editedDraft = { ...pendingComposerDraft, input: "Edited while disconnected" };
      useComposerDraftStore.getState().saveDraft(placeholderId, editedDraft);
      (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
      await useWorkspaceStore.getState().retryPreparingThread(placeholderId);

      const calls = (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0]?.[0].startupId).toBe(placeholderId);
      expect(calls[1]?.[0].startupId).toBe(placeholderId);
      expect(calls[1]?.[0].content).toBe("Hello");
      expect(useComposerDraftStore.getState().getDraft("durable-retry")).toEqual(editedDraft);
    });

    it("uses a new startup id only after the server confirms the original ended without a thread", async () => {
      const ws = createMockWorkspace({ id: "ws-terminal-retry" });
      useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(new Error("Cancelled"))
        .mockResolvedValueOnce(createMockCreateAndSendResult({ id: "durable-new-attempt", workspace_id: ws.id }));

      await expect(useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5"))
        .rejects.toThrow("Cancelled");
      const placeholderId = useWorkspaceStore.getState().activeThreadId!;
      (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        startupId: placeholderId,
        workspaceId: ws.id,
        kind: "direct",
        state: "cancelled",
        phase: "thread",
        steps: [
          { phase: "thread", state: "cancelled" },
          { phase: "agent", state: "pending" },
        ],
        transcript: [],
        cancellation: "requested",
        revision: 1,
        createdAt: "2026-09-02T12:00:00.000Z",
        updatedAt: "2026-09-02T12:00:00.000Z",
      });

      const firstRetry = useWorkspaceStore.getState().retryPreparingThread(placeholderId);
      const secondRetry = useWorkspaceStore.getState().retryPreparingThread(placeholderId);
      expect(secondRetry).toBe(firstRetry);
      await firstRetry;
      const calls = (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[1]?.[0].startupId).not.toBe(calls[0]?.[0].startupId);
    });

    it("does not retry while the startup lookup is uncertain", async () => {
      const ws = createMockWorkspace({ id: "ws-uncertain-retry" });
      useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(new Error("Connection lost"));
      await expect(useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5"))
        .rejects.toThrow("Connection lost");
      const placeholderId = useWorkspaceStore.getState().activeThreadId!;
      (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(new Error("Still offline"));

      await expect(useWorkspaceStore.getState().retryPreparingThread(placeholderId))
        .rejects.toThrow("Still offline");
      expect(mockTransport.createAndSendMessage).toHaveBeenCalledTimes(1);
      expect(useWorkspaceStore.getState().threads[0]?.id).toBe(placeholderId);
    });

    it("does not make a new startup for an interrupted unbound record", async () => {
      const ws = createMockWorkspace({ id: "ws-interrupted-unbound" });
      useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(new Error("Connection lost"));
      await expect(useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5"))
        .rejects.toThrow("Connection lost");
      const placeholderId = useWorkspaceStore.getState().activeThreadId!;
      (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        ...cancelledBeforeThread(placeholderId, ws.id),
        state: "interrupted",
        cancellation: "none",
        steps: [{ phase: "thread", state: "interrupted" }, { phase: "agent", state: "pending" }],
      });

      await expect(useWorkspaceStore.getState().retryPreparingThread(placeholderId))
        .rejects.toThrow("Inspect this workspace before starting again");
      expect(mockTransport.createAndSendMessage).toHaveBeenCalledTimes(1);
      expect(useWorkspaceStore.getState().threads[0]?.id).toBe(placeholderId);
    });

    it.each(["direct", "worktree"] as const)(
      "retains the pending composer draft through a cancelled new %s creation until acknowledgement",
      async (mode) => {
        const ws = createMockWorkspace({ id: `ws-retain-${mode}` });
        const cancellation = new Error("Creation cancelled before acknowledgement");
        useWorkspaceStore.setState({
          workspaces: [ws],
          activeWorkspaceId: ws.id,
          newThreadMode: mode,
          newThreadBranch: "main",
        });
        (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>)
          .mockRejectedValueOnce(cancellation)
          .mockResolvedValueOnce(createMockCreateAndSendResult({
            id: `persisted-${mode}`,
            workspace_id: ws.id,
          }));

        await expect(useWorkspaceStore.getState().createAndSendMessage(
          pendingComposerDraft.input,
          pendingComposerDraft.modelId,
          undefined,
          undefined,
          pendingComposerDraft.reasoning,
          pendingComposerDraft.provider,
          undefined,
          true,
          pendingComposerDraft.fastMode ?? undefined,
          pendingComposerDraft.input,
          pendingComposerDraft.mentions,
          undefined,
          undefined,
          undefined,
          pendingComposerDraft.selectedTextComments,
          pendingComposerDraft,
        )).rejects.toBe(cancellation);

        const placeholderId = useWorkspaceStore.getState().activeThreadId!;
        expect(useWorkspaceStore.getState().threads.find((thread) => thread.id === placeholderId))
          .toMatchObject({ clientPreparing: false, clientError: String(cancellation) });
        expect(useComposerDraftStore.getState().getDraft(placeholderId)).toEqual(pendingComposerDraft);

        const editedComment = {
          ...selectedTextComments[0]!,
          note: "Use the edited comment.",
        };
        const editedDraft = {
          ...pendingComposerDraft,
          input: "Send the edited request.",
          selectedTextComments: [editedComment],
        };
        useComposerDraftStore.getState().saveDraft(placeholderId, editedDraft);
        (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>)
          .mockResolvedValueOnce(cancelledBeforeThread(placeholderId, ws.id));

        await useWorkspaceStore.getState().retryPreparingThread(placeholderId);

        expect(useComposerDraftStore.getState().getDraft(placeholderId)).toBeUndefined();
        expect(mockTransport.createAndSendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
          content: editedDraft.input,
          displayContent: editedDraft.input,
          selectedTextComments: [editedComment],
        }));
      },
    );

    it("retains a branch composer draft through rejection until acknowledgement", async () => {
      const ws = createMockWorkspace({ id: "ws-retain-branch" });
      const parent = createMockThread({ id: "parent-retain-branch", workspace_id: ws.id });
      const rejection = new Error("Creation rejected before acknowledgement");
      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
        threads: [parent],
      });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(rejection)
        .mockResolvedValueOnce(createMockCreateAndSendResult({
          id: "persisted-branch",
          workspace_id: ws.id,
          parent_thread_id: parent.id,
        }));

      await expect(useWorkspaceStore.getState().branchThread({
        sourceThreadId: parent.id,
        content: pendingComposerDraft.input,
        displayContent: pendingComposerDraft.input,
        model: pendingComposerDraft.modelId,
        mode: "direct",
        selectedTextComments: pendingComposerDraft.selectedTextComments,
        composerDraft: pendingComposerDraft,
      })).rejects.toBe(rejection);

      const placeholderId = useWorkspaceStore.getState().activeThreadId!;
      expect(useComposerDraftStore.getState().getDraft(placeholderId)).toEqual(pendingComposerDraft);

      const commentOnlyDraft = {
        ...pendingComposerDraft,
        input: "",
        selectedTextComments: [{
          ...selectedTextComments[0]!,
          note: "Retry only this edited comment.",
        }],
      };
      useComposerDraftStore.getState().saveDraft(placeholderId, commentOnlyDraft);
      (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(cancelledBeforeThread(placeholderId, ws.id));

      await useWorkspaceStore.getState().retryPreparingThread(placeholderId);

      expect(useComposerDraftStore.getState().getDraft(placeholderId)).toBeUndefined();
      expect(mockTransport.createAndSendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
        content: "",
        displayContent: "",
        selectedTextComments: commentOnlyDraft.selectedTextComments,
      }));
    });

    it("keeps attachment preview ownership with the submitting composer after acknowledgement", async () => {
      const ws = createMockWorkspace({ id: "ws-preview-ownership" });
      const previewUrl = "blob:pending-preview";
      const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
      const draft = {
        ...pendingComposerDraft,
        attachments: [{
          id: "attachment-1",
          name: "preview.png",
          mimeType: "image/png",
          sizeBytes: 128,
          previewUrl,
          filePath: "C:/tmp/preview.png",
        }],
      };
      useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(
        createMockCreateAndSendResult({ id: "persisted-preview", workspace_id: ws.id }),
      );

      await useWorkspaceStore.getState().createAndSendMessage(
        draft.input,
        draft.modelId,
        undefined,
        toComposerAttachmentMetas(draft.attachments),
        draft.reasoning,
        draft.provider,
        undefined,
        true,
        draft.fastMode ?? undefined,
        draft.input,
        draft.mentions,
        undefined,
        undefined,
        undefined,
        draft.selectedTextComments,
        draft,
      );

      expect(revokeObjectUrl).not.toHaveBeenCalled();

      const retryPreviewUrl = "blob:retry-preview";
      const retryDraft = {
        ...draft,
        attachments: [{ ...draft.attachments[0]!, previewUrl: retryPreviewUrl }],
      };
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(new Error("Creation failed"))
        .mockResolvedValueOnce(createMockCreateAndSendResult({
          id: "persisted-retry-preview",
          workspace_id: ws.id,
        }));
      await expect(useWorkspaceStore.getState().createAndSendMessage(
        retryDraft.input,
        retryDraft.modelId,
        undefined,
        toComposerAttachmentMetas(retryDraft.attachments),
        retryDraft.reasoning,
        retryDraft.provider,
        undefined,
        true,
        retryDraft.fastMode ?? undefined,
        retryDraft.input,
        retryDraft.mentions,
        undefined,
        undefined,
        undefined,
        retryDraft.selectedTextComments,
        retryDraft,
      )).rejects.toThrow("Creation failed");

      const placeholderId = useWorkspaceStore.getState().activeThreadId!;
      (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(cancelledBeforeThread(placeholderId, ws.id));
      await useWorkspaceStore.getState().retryPreparingThread(placeholderId);

      expect(revokeObjectUrl).toHaveBeenCalledOnce();
      expect(revokeObjectUrl).toHaveBeenCalledWith(retryPreviewUrl);
      revokeObjectUrl.mockRestore();
    });

    it.each(["dismiss", "workspace-removal"] as const)(
      "releases an abandoned placeholder draft on %s",
      async (abandonment) => {
        const ws = createMockWorkspace({ id: `ws-abandon-${abandonment}` });
        const previewUrl = `blob:${abandonment}`;
        const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
        const draft = {
          ...pendingComposerDraft,
          attachments: [{
            id: `attachment-${abandonment}`,
            name: "preview.png",
            mimeType: "image/png",
            sizeBytes: 128,
            previewUrl,
            filePath: "C:/tmp/preview.png",
          }],
        };
        useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
        (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>)
          .mockRejectedValue(new Error("Creation failed"));

        await expect(useWorkspaceStore.getState().createAndSendMessage(
          draft.input,
          draft.modelId,
          undefined,
          toComposerAttachmentMetas(draft.attachments),
          draft.reasoning,
          draft.provider,
          undefined,
          true,
          draft.fastMode ?? undefined,
          draft.input,
          draft.mentions,
          undefined,
          undefined,
          undefined,
          draft.selectedTextComments,
          draft,
        )).rejects.toThrow("Creation failed");

        const placeholderId = useWorkspaceStore.getState().activeThreadId!;
        if (abandonment === "dismiss") {
          useWorkspaceStore.getState().dismissPreparingThread(placeholderId);
        } else {
          useWorkspaceStore.getState().removeWorkspaceFromState(ws.id);
        }

        expect(useComposerDraftStore.getState().getDraft(placeholderId)).toBeUndefined();
        expect(revokeObjectUrl).toHaveBeenCalledOnce();
        expect(revokeObjectUrl).toHaveBeenCalledWith(previewUrl);
        revokeObjectUrl.mockRestore();
      },
    );

    // The composer holds no copy of a placeholder's draft, so after a failed first send nothing else releases it.
    it.each(["same-startup retry", "recovery"] as const)(
      "releases a failed placeholder's kept attachments when %s makes the thread",
      async (completion) => {
        const ws = createMockWorkspace({ id: `ws-kept-${completion}` });
        const durable = createMockThread({ id: `durable-kept-${completion}`, workspace_id: ws.id });
        const previewUrl = `blob:kept-${completion}`;
        const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
        const draft = {
          ...pendingComposerDraft,
          attachments: [{
            id: `attachment-kept-${completion}`,
            name: "preview.png",
            mimeType: "image/png",
            sizeBytes: 128,
            previewUrl,
            filePath: "C:/tmp/preview.png",
          }],
        };
        useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
        (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>)
          .mockRejectedValueOnce(new Error("Response lost"))
          .mockResolvedValueOnce(createMockCreateAndSendResult({ id: durable.id, workspace_id: ws.id }));

        await expect(useWorkspaceStore.getState().createAndSendMessage(
          draft.input,
          draft.modelId,
          undefined,
          toComposerAttachmentMetas(draft.attachments),
          draft.reasoning,
          draft.provider,
          undefined,
          true,
          draft.fastMode ?? undefined,
          draft.input,
          draft.mentions,
          undefined,
          undefined,
          undefined,
          draft.selectedTextComments,
          draft,
        )).rejects.toThrow("Response lost");
        const placeholderId = useWorkspaceStore.getState().activeThreadId!;

        if (completion === "same-startup retry") {
          (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
          await useWorkspaceStore.getState().retryPreparingThread(placeholderId);
        } else {
          (mockTransport.getThreadStartup as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
            ...cancelledBeforeThread(placeholderId, ws.id),
            state: "running",
            phase: "agent",
            steps: [{ phase: "thread", state: "completed" }, { phase: "agent", state: "running" }],
            cancellation: "none",
            threadId: durable.id,
          });
          (mockTransport.listAllThreads as ReturnType<typeof vi.fn>).mockResolvedValueOnce([durable]);
          (mockTransport.listRunning as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
          await useWorkspaceStore.getState().adoptPreparingThread(placeholderId);
        }

        expect(useWorkspaceStore.getState().activeThreadId).toBe(durable.id);
        expect(useComposerDraftStore.getState().getDraft(placeholderId)).toBeUndefined();
        expect(useComposerDraftStore.getState().getDraft(durable.id)).toBeUndefined();
        expect(revokeObjectUrl).toHaveBeenCalledOnce();
        expect(revokeObjectUrl).toHaveBeenCalledWith(previewUrl);
        revokeObjectUrl.mockRestore();
      },
    );

    it("createAndSendMessage sends a base branch when attaching a detached existing worktree", async () => {
      const ws = createMockWorkspace({ id: "ws-detached-existing" });
      const created = createMockThread({
        id: "detached-thread",
        workspace_id: ws.id,
        mode: "worktree",
        branch: "main",
        checkout_state: "branchless",
        base_branch: "main",
        worktree_path: "/repo/.worktrees/branchless-existing",
        worktree_managed: false,
      });

      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
        newThreadMode: "existing-worktree",
        newThreadBranch: "main",
        selectedWorktree: {
          name: "branchless-existing",
          path: "/repo/.worktrees/branchless-existing",
          branch: "(detached)",
        },
      });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(
        createMockCreateAndSendResult(created),
      );

      await useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5");

      const command = (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(command).toEqual({
        workspaceId: ws.id,
        startupId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        content: "Hello",
        model: "gpt-5.5",
        permissionMode: undefined,
        mode: "worktree",
        branch: "main",
        worktreeBranchMode: undefined,
        existingWorktreePath: "/repo/.worktrees/branchless-existing",
        existingWorktreeBaseBranch: "main",
        attachments: undefined,
        reasoningLevel: undefined,
        provider: undefined,
        interactionMode: undefined,
        parentThreadId: undefined,
        forkedFromMessageId: undefined,
        thinking: undefined,
        fastMode: undefined,
        displayContent: undefined,
        mentions: undefined,
        previewAnnotations: undefined,
        goalObjective: undefined,
        orchestrationMode: undefined,
      });
    });

    it("createAndSendMessage rejects detached existing worktree attach without a base branch", async () => {
      const ws = createMockWorkspace({ id: "ws-detached-missing-base" });

      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
        newThreadMode: "existing-worktree",
        newThreadBranch: "",
        selectedWorktree: {
          name: "branchless-existing",
          path: "/repo/.worktrees/branchless-existing",
          branch: "(detached)",
        },
      });

      await expect(
        useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5"),
      ).rejects.toThrow("Select a base branch before attaching a detached worktree");
      expect(mockTransport.createAndSendMessage).not.toHaveBeenCalled();
    });

    it("createAndSendMessage requests a named worktree for a PR-selected branch", async () => {
      const ws = createMockWorkspace({ id: "ws-pr-branch" });
      let resolveRpc!: (value: ReturnType<typeof createMockThread>) => void;
      const rpcPromise = new Promise<ReturnType<typeof createMockThread>>((resolve) => {
        resolveRpc = resolve;
      });

      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
        newThreadMode: "worktree",
      });
      useWorkspaceStore.getState().setNewThreadBranchFromPr("contributor/pr-branch", { number: 42, repository: "acme/app" });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockReturnValue(rpcPromise);

      const done = useWorkspaceStore.getState().createAndSendMessage("Review this", "gpt-5.5");
      await Promise.resolve();

      expect(useWorkspaceStore.getState().threads[0]).toMatchObject({
        mode: "worktree",
        branch: "contributor/pr-branch",
        checkout_state: "named",
        base_branch: null,
      });

      const command = (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(command).toEqual({
        workspaceId: ws.id,
        startupId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        content: "Review this",
        model: "gpt-5.5",
        permissionMode: undefined,
        mode: "worktree",
        branch: "contributor/pr-branch",
        pullRequest: { repository: "acme/app", number: 42 },
        worktreeBranchMode: "named",
        existingWorktreePath: undefined,
        existingWorktreeBaseBranch: undefined,
        attachments: undefined,
        reasoningLevel: undefined,
        provider: undefined,
        interactionMode: undefined,
        parentThreadId: undefined,
        forkedFromMessageId: undefined,
        thinking: undefined,
        fastMode: undefined,
        displayContent: undefined,
        mentions: undefined,
        previewAnnotations: undefined,
        goalObjective: undefined,
        orchestrationMode: undefined,
      });
      expect(useWorkspaceStore.getState().newThreadBranchSource).toBe("branch");
      expect(useWorkspaceStore.getState().newThreadPullRequestNumber).toBeUndefined();

      resolveRpc(createMockCreateAndSendResult({
        id: "pr-branch-thread",
        workspace_id: ws.id,
        mode: "worktree",
        branch: "contributor/pr-branch",
        checkout_state: "named",
        base_branch: null,
      }));
      await done;
    });

    it("createAndSendMessage keeps named existing worktree attach metadata named", async () => {
      const ws = createMockWorkspace({ id: "ws-named-existing" });
      let resolveRpc!: (value: ReturnType<typeof createMockThread>) => void;
      const rpcPromise = new Promise<ReturnType<typeof createMockThread>>((resolve) => {
        resolveRpc = resolve;
      });

      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
        newThreadMode: "existing-worktree",
        newThreadBranch: "main",
        selectedWorktree: {
          name: "feature-existing",
          path: "/repo/.worktrees/feature-existing",
          branch: "feat/existing",
        },
      });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockReturnValue(rpcPromise);

      const done = useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5");
      await Promise.resolve();

      const mid = useWorkspaceStore.getState();
      expect(mid.threads[0]).toMatchObject({
        mode: "worktree",
        worktree_path: "/repo/.worktrees/feature-existing",
        branch: "feat/existing",
        checkout_state: "named",
        base_branch: null,
        worktree_managed: false,
      });

      const command = (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(command).toEqual({
        workspaceId: ws.id,
        startupId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        content: "Hello",
        model: "gpt-5.5",
        permissionMode: undefined,
        mode: "worktree",
        branch: "feat/existing",
        worktreeBranchMode: undefined,
        existingWorktreePath: "/repo/.worktrees/feature-existing",
        existingWorktreeBaseBranch: undefined,
        attachments: undefined,
        reasoningLevel: undefined,
        provider: undefined,
        interactionMode: undefined,
        parentThreadId: undefined,
        forkedFromMessageId: undefined,
        thinking: undefined,
        fastMode: undefined,
        displayContent: undefined,
        mentions: undefined,
        previewAnnotations: undefined,
        goalObjective: undefined,
        orchestrationMode: undefined,
      });

      resolveRpc(createMockCreateAndSendResult({
        id: "named-existing-thread",
        workspace_id: ws.id,
        mode: "worktree",
        branch: "feat/existing",
        worktree_path: "/repo/.worktrees/feature-existing",
        worktree_managed: false,
      }));
      await done;
    });

    it("createAndSendMessage shows a preparing placeholder before the RPC resolves", async () => {
      const ws = createMockWorkspace({ id: "ws-opt" });
      let resolveRpc!: (value: ReturnType<typeof createMockThread>) => void;
      const rpcPromise = new Promise<ReturnType<typeof createMockThread>>((resolve) => {
        resolveRpc = resolve;
      });

      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
      });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockReturnValue(rpcPromise);

      const done = useWorkspaceStore.getState().createAndSendMessage(
        "Hello world",
        "gpt-5.5",
        "full",
        undefined,
        "high",
        "codex",
        "plan",
        undefined,
        true,
      );
      await Promise.resolve();

      const mid = useWorkspaceStore.getState();
      expect(mid.activeThreadId).not.toBeNull();
      expectPreparedCodexThread(mid.threads[0]);
      expect(mid.pendingStartupByThreadId[mid.threads[0]!.id]?.startupId).toBe(mid.activeThreadId);

      const created = createMockThread({
        id: "server-thread-1",
        workspace_id: ws.id,
        title: "Hello world",
        model: null,
        provider: "claude",
        reasoning_level: null,
      });
      resolveRpc(createMockCreateAndSendResult(created));
      await done;

      const fin = useWorkspaceStore.getState();
      expect(fin.threads.some((t) => t.id === "server-thread-1")).toBe(true);
      expect(fin.activeThreadId).toBe("server-thread-1");
      expect(fin.threads[0]?.model).toBe("gpt-5.5");
      expect(fin.threads[0]?.provider).toBe("codex");
      expect(fin.threads[0]?.reasoning_level).toBe("high");
      expect(fin.pendingStartupByThreadId["server-thread-1"]?.startupId).toBe(mid.activeThreadId);
    });

    it("keeps the startup identity after an early cancellation rejects optimistic creation", async () => {
      const ws = createMockWorkspace({ id: "ws-cancelled-startup" });
      useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(new Error("Thread startup was cancelled"));

      await expect(useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5")).rejects.toThrow("Thread startup was cancelled");

      expect(useWorkspaceStore.getState().threads[0]).toMatchObject({
        clientPreparing: false,
        clientError: "Error: Thread startup was cancelled",
      });
      const cancelledId = useWorkspaceStore.getState().threads[0]!.id;
      expect(
        useWorkspaceStore.getState().pendingStartupByThreadId[cancelledId]?.startupId,
      ).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("transfers placeholder runtime identity and narrative state to the persisted first turn", async () => {
      const ws = createMockWorkspace({ id: "ws-runtime-transfer" });
      let resolveRpc!: (value: CreateAndSendResult) => void;
      const rpcPromise = new Promise<CreateAndSendResult>((resolve) => {
        resolveRpc = resolve;
      });
      useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockReturnValue(rpcPromise);

      const sendOp = useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5");
      await Promise.resolve();
      const placeholderId = useWorkspaceStore.getState().activeThreadId!;
      const toolCall = {
        id: "tool-1",
        toolName: "Read",
        input: "file.ts",
        output: "",
        isComplete: false,
      } as never;
      useThreadStore.setState((state) => ({
        records: patchThreadRecord(state.records, placeholderId, {
          runtimePhase: "running",
          turnExecutionId: null,
          currentTurnResponseKey: "response-placeholder",
          streaming: "thinking",
          thoughtSegments: [{ id: "thought-1", text: "thinking" } as never],
          toolCalls: [toolCall],
          agentStartTime: 123,
        }),
      }));

      resolveRpc(createMockCreateAndSendResult({ id: "persisted-runtime", workspace_id: ws.id, title: "Hello" }, {
        turnExecutionId: "authoritative-first-turn",
      }));
      await sendOp;

      const record = useThreadStore.getState().records.get("persisted-runtime");
      expect(useWorkspaceStore.getState().activeThreadId).toBe("persisted-runtime");
      expect(useThreadStore.getState().runningThreadIds.has("persisted-runtime")).toBe(true);
      expect(record?.runtimePhase).toBe("running");
      expect(record?.turnExecutionId).toBe("authoritative-first-turn");
      expect(record?.currentTurnResponseKey).toBe("response-placeholder");
      expect(record?.streaming).toBe("thinking");
      expect(record?.thoughtSegments).toHaveLength(1);
      expect(record?.toolCalls).toHaveLength(1);
      expect(useThreadStore.getState().records.has(placeholderId)).toBe(false);

      useThreadStore.getState().handleAgentEvent({
        type: "turnComplete",
        threadId: "persisted-runtime",
        turnExecutionId: "stale-first-turn",
      } as never);
      expect(useThreadStore.getState().runningThreadIds.has("persisted-runtime")).toBe(true);

      useThreadStore.getState().handleAgentEvent({
        type: "turnComplete",
        threadId: "persisted-runtime",
        turnExecutionId: "authoritative-first-turn",
      } as never);
      expect(useThreadStore.getState().runningThreadIds.has("persisted-runtime")).toBe(false);
      expect(useThreadStore.getState().records.get("persisted-runtime")?.runtimePhase).toBe("completed");
    });

    it("keeps newer persisted runtime identity and fields during the handoff", async () => {
      const ws = createMockWorkspace({ id: "ws-runtime-authoritative" });
      let resolveRpc!: (value: CreateAndSendResult) => void;
      const rpcPromise = new Promise<CreateAndSendResult>((resolve) => {
        resolveRpc = resolve;
      });
      useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockReturnValue(rpcPromise);

      const sendOp = useWorkspaceStore.getState().createAndSendMessage("Hello", "gpt-5.5");
      await Promise.resolve();
      const placeholderId = useWorkspaceStore.getState().activeThreadId!;
      const persistedTool = {
        id: "server-tool",
        toolName: "Read",
        input: "server.ts",
        output: "done",
        isComplete: true,
      } as never;
      useThreadStore.setState((state) => ({
        records: patchThreadRecord(
          patchThreadRecord(state.records, placeholderId, {
            runtimePhase: "running",
            turnExecutionId: "stale-placeholder-turn",
            streaming: "stale thinking",
            toolCalls: [{ id: "placeholder-tool" } as never],
          }),
          "persisted-authoritative",
          {
            runtimePhase: "finalizing",
            turnExecutionId: "authoritative-turn",
            currentTurnResponseKey: "authoritative-response",
            streaming: "authoritative response",
            toolCalls: [persistedTool],
          },
        ),
      }));

      resolveRpc(createMockCreateAndSendResult(
        { id: "persisted-authoritative", workspace_id: ws.id, title: "Hello" },
        { phase: "finalizing", turnExecutionId: "authoritative-turn" },
      ));
      await sendOp;

      const record = useThreadStore.getState().records.get("persisted-authoritative");
      expect(record?.runtimePhase).toBe("finalizing");
      expect(record?.turnExecutionId).toBe("authoritative-turn");
      expect(record?.currentTurnResponseKey).toBe("authoritative-response");
      expect(record?.streaming).toBe("authoritative response");
      expect(record?.toolCalls).toEqual([persistedTool]);
      expect(record?.toolCalls).not.toContainEqual({ id: "placeholder-tool" });
      expect(useThreadStore.getState().runningThreadIds.has("persisted-authoritative")).toBe(true);
      expect(useThreadStore.getState().records.has(placeholderId)).toBe(false);
    });

    it("branchThread placeholder preserves selected composer settings before the child exists", async () => {
      const ws = createMockWorkspace({ id: "ws-branch-placeholder" });
      const parent = createMockThread({ id: "parent-branch", workspace_id: ws.id });
      let resolveRpc!: (value: ReturnType<typeof createMockThread>) => void;
      const rpcPromise = new Promise<ReturnType<typeof createMockThread>>((resolve) => {
        resolveRpc = resolve;
      });

      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
        threads: [parent],
      });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockReturnValue(rpcPromise);

      const done = useWorkspaceStore.getState().branchThread({
        sourceThreadId: parent.id,
        content: "Branch this",
        model: "claude-opus-4-7",
        provider: "claude",
        mode: "direct",
        forkedFromMessageId: "msg-parent",
        permissionMode: "supervised",
        reasoningLevel: "max",
        interactionMode: "build",
        thinking: true,
      });
      await Promise.resolve();

      const mid = useWorkspaceStore.getState();
      expectPreparedBranchThread(mid.threads[0], parent.id);

      resolveRpc(createMockCreateAndSendResult({
        id: "child-branch",
        workspace_id: ws.id,
        parent_thread_id: parent.id,
        model: null,
        reasoning_level: null,
      }));
      await done;

      const fin = useWorkspaceStore.getState();
      expect(fin.activeThreadId).toBe("child-branch");
      expectPersistedBranchSettings(fin.threads[0]);
    });

    it("branchThread normalizes existing worktree paths before detached metadata lookup", async () => {
      const ws = createMockWorkspace({ id: "ws-branch-detached-normalized" });
      const parent = createMockThread({ id: "parent-detached-normalized", workspace_id: ws.id });
      const created = createMockThread({
        id: "branch-detached-thread",
        workspace_id: ws.id,
        mode: "worktree",
        branch: "main",
        checkout_state: "branchless",
        base_branch: "main",
        worktree_path: "C:/repo/.worktrees/branchless-existing",
        worktree_managed: false,
      });

      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
        threads: [parent],
        worktreeListing: withListedWorktrees(emptyWorktreeListing(ws.id), [{
          name: "branchless-existing",
          path: "C:/repo/.worktrees/branchless-existing",
          branch: "(detached)",
          managed: true,
        }], new Set()),
      });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(
        createMockCreateAndSendResult(created),
      );

      await useWorkspaceStore.getState().branchThread({
        sourceThreadId: parent.id,
        content: "Branch this",
        model: "gpt-5.5",
        mode: "existing-worktree",
        branch: "main",
        existingWorktreePath: "C:\\repo\\.worktrees\\branchless-existing\\",
      });

      const command = (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(command).toEqual({
        workspaceId: ws.id,
        startupId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        content: "Branch this",
        model: "gpt-5.5",
        permissionMode: undefined,
        mode: "worktree",
        branch: "main",
        worktreeBranchMode: undefined,
        existingWorktreePath: "C:\\repo\\.worktrees\\branchless-existing\\",
        existingWorktreeBaseBranch: "main",
        attachments: undefined,
        reasoningLevel: undefined,
        provider: undefined,
        interactionMode: undefined,
        parentThreadId: parent.id,
        forkedFromMessageId: undefined,
        thinking: undefined,
        fastMode: undefined,
        displayContent: undefined,
        mentions: undefined,
        previewAnnotations: undefined,
        goalObjective: undefined,
        orchestrationMode: undefined,
      });
    });

    it("branchThread rejects detached existing worktree attach without a base branch", async () => {
      const ws = createMockWorkspace({ id: "ws-branch-detached-missing-base" });
      const parent = createMockThread({ id: "parent-detached-missing-base", workspace_id: ws.id });

      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
        threads: [parent],
        worktreeListing: withListedWorktrees(emptyWorktreeListing(ws.id), [{
          name: "branchless-existing",
          path: "/repo/.worktrees/branchless-existing",
          branch: "(detached)",
          managed: true,
        }], new Set()),
      });

      await expect(
        useWorkspaceStore.getState().branchThread({
          sourceThreadId: parent.id,
          content: "Branch this",
          model: "gpt-5.5",
          mode: "existing-worktree",
          existingWorktreePath: "/repo/.worktrees/branchless-existing",
        }),
      ).rejects.toThrow("Select a base branch before attaching a detached worktree");
      expect(mockTransport.createAndSendMessage).not.toHaveBeenCalled();
    });

    it("when createAndSendMessage succeeds after the user navigates away, activeThreadId is not forced to the new thread", async () => {
      const ws = createMockWorkspace({ id: "ws-nav" });
      let resolveRpc!: (value: ReturnType<typeof createMockThread>) => void;
      const rpcPromise = new Promise<ReturnType<typeof createMockThread>>((resolve) => {
        resolveRpc = resolve;
      });

      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
      });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockReturnValue(rpcPromise);

      const done = useWorkspaceStore.getState().createAndSendMessage("Hi", "composer-2-fast");
      await Promise.resolve();
      useWorkspaceStore.getState().setActiveThread(null);

      resolveRpc(
        createMockCreateAndSendResult({ id: "server-thread-2", workspace_id: ws.id, title: "Hi" }),
      );
      await done;

      const fin = useWorkspaceStore.getState();
      expect(fin.activeThreadId).toBeNull();
      expect(fin.threads.some((t) => t.id === "server-thread-2")).toBe(true);
    });

    it("stale hydrateThreads does not drop a preparing placeholder mid-RPC", async () => {
      const ws = createMockWorkspace({ id: "ws-ph" });
      const existing = createMockThread({ id: "old-1", workspace_id: ws.id, title: "Old" });
      let listResolve!: (value: typeof existing[]) => void;
      const listPromise = new Promise<typeof existing[]>((resolve) => {
        listResolve = resolve;
      });

      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
        threads: [existing],
      });
      (mockTransport.listAllThreads as ReturnType<typeof vi.fn>).mockImplementation(() => listPromise);

      void useWorkspaceStore.getState().hydrateThreads();

      let resolveRpc!: (value: ReturnType<typeof createMockThread>) => void;
      const rpcPromise = new Promise<ReturnType<typeof createMockThread>>((resolve) => {
        resolveRpc = resolve;
      });
      (mockTransport.createAndSendMessage as ReturnType<typeof vi.fn>).mockReturnValue(rpcPromise);

      const sendOp = useWorkspaceStore.getState().createAndSendMessage("New", "composer-2-fast");
      await Promise.resolve();

      const mid = useWorkspaceStore.getState();
      const placeholderId = mid.activeThreadId;
      expect(placeholderId).not.toBeNull();
      expect(mid.threads.some((t) => t.clientPreparing)).toBe(true);

      listResolve([existing]);
      await listPromise;
      await Promise.resolve();

      expect(useWorkspaceStore.getState().threads.some((t) => t.id === placeholderId)).toBe(true);

      resolveRpc(createMockCreateAndSendResult({ id: "real-new", workspace_id: ws.id, title: "New" }));
      await sendOp;
    });

    it("hydrateThreads retains errored client placeholders for retry UI", async () => {
      const ws = createMockWorkspace({ id: "ws-err-ph" });
      const errRow = {
        ...createMockThread({
          id: "ph-err",
          workspace_id: ws.id,
          title: "Failed",
        }),
        clientPreparing: false,
        clientError: "rpc failed",
      };
      useWorkspaceStore.setState({
        workspaces: [ws],
        activeWorkspaceId: ws.id,
        threads: [errRow],
        pendingStartupByThreadId: {
          "ph-err": { startupId: "ph-err", context: "new-direct", queuedMessage: "hello" },
        },
      });
      (mockTransport.listAllThreads as ReturnType<typeof vi.fn>).mockResolvedValue([]);
      await useWorkspaceStore.getState().hydrateThreads();
      expect(useWorkspaceStore.getState().threads.some((t) => t.id === "ph-err")).toBe(true);
    });
  });
});

