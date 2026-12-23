import { createMockMessage, createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import { useDevThreadTools } from "@/stores/dev-thread-tools";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockTransport } from "@/__tests__/mocks/transport";
import { describe, it, expect, beforeEach, onTestFinished, vi } from "vitest";
import type { Thread } from "@/transport/types";
import type { ReactNode } from "react";
import type { ThreadStartup } from "@mcode/contracts/thread-startup";
import type { WorkspaceEnvironmentAutomaticSetupSnapshot } from "@mcode/contracts/models/workspace-environment";
import type { ThreadForkPoint } from "../fork-point";

// Store mocks must be declared before importing the component under test.

/** Holds the store snapshot backing both the hook selector and `getState()` (real Zustand API). */
const {
  chatViewWorkspaceMockRef,
  chatViewThreadMockRef,
  chatViewConnectionStatusRef,
  chatViewGetTransportMock,
  chatViewStopAgentMock,
  chatViewThreadStoreSetStateMock,
  chatViewApplyCanonicalRecoveriesMock,
  chatViewResidencyMock,
  chatViewDisplayLeaseIdsRef,
  chatViewDisplayLeaseListeners,
  chatViewGetDraftMock,
  chatViewSetPendingPrefillMock,
  chatViewSaveDraftMock,
  chatViewRemoveDraftMock,
  chatViewForkPointRef,
} = vi.hoisted(() => {
  const chatViewDisplayLeaseIdsRef = { current: [] as readonly string[] };
  const chatViewDisplayLeaseListeners = new Set<() => void>();
  return {
    chatViewWorkspaceMockRef: { current: null as Record<string, unknown> | null },
    chatViewThreadMockRef: { current: null as Record<string, unknown> | null },
    chatViewConnectionStatusRef: { current: "connected" as "connected" | "reconnecting" | "authFailed" },
    chatViewGetTransportMock: vi.fn(),
    chatViewStopAgentMock: vi.fn(),
    chatViewThreadStoreSetStateMock: vi.fn(),
    chatViewApplyCanonicalRecoveriesMock: vi.fn(),
    chatViewDisplayLeaseIdsRef,
    chatViewDisplayLeaseListeners,
    chatViewGetDraftMock: vi.fn(),
    chatViewSetPendingPrefillMock: vi.fn(),
    chatViewSaveDraftMock: vi.fn(),
    chatViewRemoveDraftMock: vi.fn(),
    chatViewForkPointRef: { current: null as ThreadForkPoint | null },
    chatViewResidencyMock: {
      invalidateConversation: vi.fn(),
      refresh: vi.fn().mockResolvedValue(undefined),
      refreshVisibleConversation: vi.fn().mockResolvedValue(undefined),
      isDisplayConversationLeased: vi.fn((threadId: string) => chatViewDisplayLeaseIdsRef.current.includes(threadId)),
      subscribeDisplayConversations: vi.fn((listener: () => void) => {
        chatViewDisplayLeaseListeners.add(listener);
        return () => chatViewDisplayLeaseListeners.delete(listener);
      }),
      getDisplayConversationSnapshot: vi.fn(() => chatViewDisplayLeaseIdsRef.current),
      mountDisplayConversation: vi.fn((threadId: string) => {
        if (!chatViewDisplayLeaseIdsRef.current.includes(threadId)) {
          chatViewDisplayLeaseIdsRef.current = [...chatViewDisplayLeaseIdsRef.current, threadId];
          for (const listener of chatViewDisplayLeaseListeners) listener();
        }
        return Promise.resolve();
      }),
      unmountDisplayConversation: vi.fn((threadId: string) => {
        chatViewDisplayLeaseIdsRef.current = chatViewDisplayLeaseIdsRef.current.filter((id) => id !== threadId);
        for (const listener of chatViewDisplayLeaseListeners) listener();
      }),
    },
  };
});

const chatViewTransportMock = vi.mocked(mockTransport);

vi.mock("@/features/projects/state/workspaceStore", async (importOriginal) => ({
  selectNewThreadIsNoProject: (await importOriginal<typeof import("@/features/projects/state/workspaceStore")>()).selectNewThreadIsNoProject,
  useWorkspaceStore: Object.assign(
    vi.fn((selector: (s: unknown) => unknown) => {
      const snap = chatViewWorkspaceMockRef.current;
      if (!snap) {
        throw new Error("ChatView tests: set chatViewWorkspaceMockRef via setupWorkspaceMock before render");
      }
      return selector(snap);
    }),
    {
      getState: () => {
        const snap = chatViewWorkspaceMockRef.current;
        if (!snap) {
          throw new Error("ChatView tests: set chatViewWorkspaceMockRef via setupWorkspaceMock before render");
        }
        return snap;
      },
    },
  ),
}));

vi.mock("@/stores/threadStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/threadStore")>();
  const useThreadStore = Object.assign(
    vi.fn((selector: (s: unknown) => unknown) => {
      if (!chatViewThreadMockRef.current) {
        throw new Error("ChatView tests: set chatViewThreadMockRef before render");
      }
      return selector(chatViewThreadMockRef.current);
    }),
    {
      setState: chatViewThreadStoreSetStateMock,
      getState: () => chatViewThreadMockRef.current,
    },
  );
  return { ...actual, useThreadStore };
});

vi.mock("@/stores/connectionStore", () => ({
  // The move menu reads background commands, whose store subscribes to the connection.
  useConnectionStore: Object.assign(
    vi.fn((selector: (s: unknown) => unknown) => selector({ status: chatViewConnectionStatusRef.current })),
    { subscribe: vi.fn() },
  ),
}));

vi.mock("@/stores/thread-selectors", async () => {
  const { createEmptyThreadRecord } = await import("@/stores/thread-record");
  const emptyRecord = createEmptyThreadRecord();
  return {
    useActiveThreadRecord: (selector: (r: typeof emptyRecord) => unknown) =>
      selector((chatViewThreadMockRef.current?.activeRecord as typeof emptyRecord | undefined) ?? emptyRecord),
    useThreadRecord: (threadId: string, selector: (r: typeof emptyRecord) => unknown) =>
      selector((chatViewThreadMockRef.current?.records as Map<string, typeof emptyRecord> | undefined)?.get(threadId)
        ?? (chatViewThreadMockRef.current?.activeRecord as typeof emptyRecord | undefined)
        ?? emptyRecord),
    readThreadRecord: (threadId: string) =>
      (chatViewThreadMockRef.current?.records as Map<string, typeof emptyRecord> | undefined)?.get(threadId)
        ?? (chatViewThreadMockRef.current?.activeRecord as typeof emptyRecord | undefined)
        ?? emptyRecord,
  };
});

vi.mock("@/stores/composerDraftStore", () => ({
  draftHasNoSendableContent: (draft: { input: string; attachments: unknown[]; selectedTextComments?: unknown[]; selectedTextCommentEditor?: unknown }) =>
    draft.input.trim() === "" && draft.attachments.length === 0
    && (draft.selectedTextComments?.length ?? 0) === 0 && !draft.selectedTextCommentEditor,
  useComposerDraftStore: Object.assign(
    vi.fn((selector: (s: unknown) => unknown) =>
      selector({ drafts: {}, setPendingPrefill: chatViewSetPendingPrefillMock })
    ),
    { subscribe: () => () => {}, getState: () => ({
      drafts: {},
      getDraft: chatViewGetDraftMock,
      setPendingPrefill: chatViewSetPendingPrefillMock,
      saveDraft: chatViewSaveDraftMock,
      removeDraftAfterAttachmentTransfer: chatViewRemoveDraftMock,
    }) },
  ),
}));

vi.mock("@/transport", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/transport")>(),
  getTransport: chatViewGetTransportMock.mockImplementation(() => mockTransport),
}));

vi.mock("@/features/conversation/residency/conversation-residency", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/features/conversation/residency/conversation-residency")>(),
  getConversationResidency: () => chatViewResidencyMock,
  tryGetConversationResidency: () => chatViewResidencyMock,
}));

// Composer and MessageList have deep dependencies; stub them out.
vi.mock("../../composer/Composer", () => ({
  Composer: ({ startingThread, workspaceId, noProject }: { readonly startingThread?: unknown; readonly workspaceId?: string; readonly noProject?: boolean }) => (
    <button data-testid="composer" data-workspace={workspaceId ?? ""} data-no-project={String(noProject === true)} disabled={startingThread !== undefined}>Send</button>
  ),
}));

vi.mock("../MessageList", async () => {
  const { useEffect } = await import("react");
  return { MessageList: ({
    displayThreadId,
    leadingContent,
    afterFirstUserContent,
    onForkPointChange,
  }: {
    displayThreadId?: string;
    leadingContent?: ReactNode;
    afterFirstUserContent?: ReactNode;
    onForkPointChange?: (point: ThreadForkPoint) => void;
  }) => {
    useEffect(() => {
      if (chatViewForkPointRef.current) onForkPointChange?.(chatViewForkPointRef.current);
    }, [onForkPointChange]);
    return (
      <div data-testid="message-list" data-display-thread-id={displayThreadId} data-has-after-first-user-content={String(afterFirstUserContent !== undefined)}>
        {leadingContent}
        <div data-testid="queued-first-user-message">Build the feature</div>
        {afterFirstUserContent}
      </div>
    );
  } };
});

vi.mock("@/components/chat/HeaderActions", () => ({
  HeaderActions: () => <div data-testid="header-actions" />,
}));


vi.mock("@/components/chat/cli-error", () => ({
  describeCliError: () => ({ headline: "", installCommand: null, settingsHint: null }),
  isCliError: () => false,
}));

import { useWorkspaceStore, type QueuedMessageParts } from "@/features/projects/state/workspaceStore";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { shownLiveFrames } from "@/stores/thread-store/shown-live-frames";

import { useThreadStartupStore } from "@/features/thread-startup";
import { useStartupFixStore } from "@/features/thread-startup/state/startup-fix-store";
import { useToastStore } from "@/stores/toastStore";
import { useThreadDraftStore } from "@/stores/threadDraftStore";
import {
  __resetThreadSwitchTelemetryForTests,
  getThreadSwitchTelemetryCounters,
} from "@/lib/thread-switch-telemetry";
import { OVERVIEW_CANVAS_RESERVE_CSS } from "@/lib/composer-layout";
import { rightPanelActiveTab, useDiffStore } from "@/stores/diffStore";
import { ChatView } from "../ChatView";
import { emptyWorktreeListing } from "@/features/projects/state/worktree-listing";
import { transcriptShown } from "@/transport/launch-marks";
import { KEPT_ALIVE_THREAD_COUNT } from "../chat-view/useChatViewState";

/** Build a minimal Thread fixture. */
function makeThread(overrides: Partial<Thread> = {}): Thread {
  return createMockThread({
    id: "thread-1",
    workspace_id: "ws-1",
    title: "My Thread",
    status: "paused",
    mode: "direct",
    worktree_path: null,
    branch: "main",
    checkout_state: "named",
    base_branch: null,
    worktree_managed: false,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    model: null,
    provider: "claude",
    ...overrides,
  });
}

const WORKSPACE = {
  id: "ws-1",
  name: "Test Project",
  path: "/test",
  is_git_repo: false,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

/** Produces a default workspace store state with an active thread. */
function defaultWorkspaceState(overrides: Partial<{
  activeThreadId: string | null;
  threads: Thread[];
  pendingStartupByThreadId: Record<string, { startupId: string; context: "new-direct" | "new-worktree" | "new-existing-worktree" | "branch-direct" | "branch-worktree" | "branch-existing-worktree"; queuedMessage: string; queuedMessageParts?: QueuedMessageParts }>;
  updateThreadTitle: ReturnType<typeof vi.fn>;
}> = {}) {
  const thread = makeThread();
  return {
    workspaces: [WORKSPACE],
    activeWorkspaceId: "ws-1" as string | null,
    activeThreadId: overrides.activeThreadId !== undefined ? overrides.activeThreadId : thread.id,
    pendingNewThread: false,
    newThreadTarget: { kind: "project" as const },
    workspacesLoaded: true,
    pendingStartupByThreadId: overrides.pendingStartupByThreadId ?? {},
    resolvePendingStartup: vi.fn(),
    threads: overrides.threads ?? [thread],
    loadWorkspaces: vi.fn(),
    hydrateThreads: vi.fn(),
    setActiveWorkspace: vi.fn(),
    setActiveThread: vi.fn(),
    createWorkspace: vi.fn(),
    deleteWorkspace: vi.fn(),
    deleteThread: vi.fn(),
    openThreadDraft: vi.fn(),
    setPendingNewThread: vi.fn(),
    updateThreadTitle: overrides.updateThreadTitle ?? vi.fn().mockResolvedValue(undefined),
    recoverPreparingThreads: vi.fn().mockResolvedValue(undefined),
    adoptPreparingThread: vi.fn().mockResolvedValue(undefined),
    retryPreparingThread: vi.fn(),
    dismissPreparingThread: vi.fn(),
    loadWorktrees: vi.fn(),
    newThreadMode: "direct" as const,
    newThreadBranch: "main",
    newThreadBranchSource: "branch" as const,
    newThreadPullRequestNumber: undefined,
    branchRemote: null,
    startFromOrigin: false,
    selectedWorktree: null,
    worktreeListing: emptyWorktreeListing(null),
    linkChecks: {},
    error: null,
  };
}

/** Re-configure the workspace store mock with the given state. */
function setupWorkspaceMock(state: ReturnType<typeof defaultWorkspaceState>) {
  chatViewWorkspaceMockRef.current = state;
  // Cast via unknown to avoid requiring every field of WorkspaceState in the fixture.
  (useWorkspaceStore as unknown as { mockImplementation: (fn: (selector: (s: unknown) => unknown) => unknown) => void }).mockImplementation(
    (selector) => selector(state)
  );
}

/** Keep the legacy per-thread transport path covered by the existing tests. */
function disableAtomicSubscriptionTransport() {
  Object.defineProperty(chatViewTransportMock, "setThreadSubscriptions", {
    configurable: true,
    writable: true,
    value: undefined,
  });
}

/** One canonical delta recovery that always counts as newer than a fresh replica. */
function deltaRecovery(threadId: string) {
  return {
    phase: "recovery" as const, threadId,
    epoch: "runtime-1", acceptedThrough: 0, savedThrough: 0, retained: [], loss: "none" as const,
    durable: { mode: "delta" as const, threadId,
    from: { conversationRevision: 0, rosterRevision: 0 },
    through: { conversationRevision: 1, rosterRevision: 0 },
    events: [],
    },
  };
}

/** Enable the atomic transport path and return its caller-boundary spy. */
function enableAtomicSubscriptionTransport() {
  const setThreadSubscriptions = vi.fn().mockResolvedValue({
    canonicalRecoveries: [],
  });
  Object.defineProperty(chatViewTransportMock, "setThreadSubscriptions", {
    configurable: true,
    writable: true,
    value: setThreadSubscriptions,
  });
  return setThreadSubscriptions;
}

/** Simulate a residency lease transition through its external-store contract. */
async function renderChatView(): Promise<ReturnType<typeof render>> {
  const view = render(<ChatView />);
  await act(async () => {});
  return view;
}

async function settleRerender(rerender: ReturnType<typeof render>["rerender"]): Promise<void> {
  await act(async () => {
    rerender(<ChatView />);
  });
}

function setDisplayedThreadIds(threadIds: readonly string[]) {
  chatViewDisplayLeaseIdsRef.current = threadIds;
  act(() => {
    for (const listener of chatViewDisplayLeaseListeners) listener();
  });
}

/** Produces the thread-store fields consumed by ChatView. */
function defaultThreadState(overrides: Partial<{
  currentThreadId: string | null;
  runningThreadIds: Set<string>;
  activeRecord: ReturnType<typeof createEmptyThreadRecord>;
  records: Map<string, ReturnType<typeof createEmptyThreadRecord>>;
}> = {}) {
  return {
    records: overrides.records ?? new Map(),
    currentThreadId: overrides.currentThreadId ?? "thread-1",
    runningThreadIds: overrides.runningThreadIds ?? new Set<string>(),
    pendingStopCounts: {},
    activeRecord: overrides.activeRecord ?? createEmptyThreadRecord(),
    applyCanonicalReconnectRecoveries: chatViewApplyCanonicalRecoveriesMock,
    beginCanonicalRecovery: vi.fn(() => Symbol("recovery")),
    finishCanonicalRecovery: vi.fn(),
    clearMessages: vi.fn(),
    deactivateConversation: vi.fn(),
    setForkMode: vi.fn(),
    sendMessage: vi.fn(),
    stopAgent: chatViewStopAgentMock,
  };
}

describe("ChatView - Thread Title Double-Click Rename", () => {
  beforeEach(() => {
    chatViewForkPointRef.current = null;
    chatViewConnectionStatusRef.current = "connected";
    chatViewTransportMock.subscribeThread.mockResolvedValue(undefined);
    chatViewTransportMock.unsubscribeThread.mockResolvedValue(undefined);
    chatViewTransportMock.subscribeThread.mockClear();
    chatViewTransportMock.unsubscribeThread.mockClear();
    chatViewTransportMock.retryAutomaticSetup.mockReset();
    chatViewTransportMock.getThreadStartup.mockReset();
    chatViewTransportMock.listThreadStartups.mockReset();
    chatViewTransportMock.cancelThreadStartup.mockReset();
    chatViewTransportMock.getThreadStartup.mockResolvedValue(null);
    chatViewTransportMock.listThreadStartups.mockResolvedValue({ records: [] });
    chatViewStopAgentMock.mockClear();
    chatViewGetTransportMock.mockReset();
    chatViewGetTransportMock.mockReturnValue(chatViewTransportMock);
    chatViewGetDraftMock.mockReset();
    chatViewSetPendingPrefillMock.mockReset();
    chatViewSaveDraftMock.mockReset();
    chatViewRemoveDraftMock.mockReset();
    chatViewThreadStoreSetStateMock.mockClear();
    chatViewApplyCanonicalRecoveriesMock.mockClear();
    chatViewResidencyMock.invalidateConversation.mockClear();
    chatViewResidencyMock.refresh.mockClear();
    chatViewDisplayLeaseIdsRef.current = [];
    chatViewDisplayLeaseListeners.clear();
    __resetThreadSwitchTelemetryForTests();
    useThreadStartupStore.setState({ recordsByStartupId: {}, startupIdByThreadId: {} });
    disableAtomicSubscriptionTransport();
    setupWorkspaceMock(defaultWorkspaceState());
    chatViewThreadMockRef.current = defaultThreadState();
  });

  it("renders thread title as static span by default", async () => {
    await renderChatView();
    // Title text is visible
    expect(screen.getByText("My Thread")).toBeInTheDocument();
    // No input is shown
    expect(screen.queryByTestId("chat-header-title-input")).not.toBeInTheDocument();
  });

  describe("while a recording's Retry restarts it", () => {
    const tools = (restart: { prompt: string | null; promptAt?: string | null }) => new Map([["thread-1", {
      sidebarVisible: true, generation: 2, playing: false, position: 0, now: () => 0, stamp: (wallMs: number) => wallMs, reached: () => true,
      Toolbar: () => null, retryTurn: async () => {}, failure: { cause: null, retries: 1, failedAt: null }, restart: { promptAt: null, ...restart },
    }]]);
    beforeEach(() => {
      onTestFinished(() => act(() => useDevThreadTools.setState({ threads: new Map() })));
    });

    it("keeps the recording's prompt and a restarting notice where the empty transcript would be blank", async () => {
      useDevThreadTools.setState({ threads: tools({ prompt: "Write three short paragraphs" }) });

      await renderChatView();

      expect(screen.getByText("Write three short paragraphs")).toBeVisible();
      const restarting = within(screen.getByTestId("restarting-replay"));
      expect(restarting.getByRole("status")).toHaveTextContent("Restarting replay…");
      expect(restarting.getByRole("button", { name: "Retry" })).toHaveAttribute("aria-disabled", "true");
    });

    it("keeps the prompt's time line, so the prompt card does not change height when the real row returns", async () => {
      const promptAt = "2026-10-11T14:02:07.000Z";
      useDevThreadTools.setState({ threads: tools({ prompt: "Write three short paragraphs", promptAt }) });

      await renderChatView();

      const sent = new Date(promptAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      expect(within(screen.getByTestId("restarting-replay")).getByText(sent)).toBeVisible();
    });

    it("shows the notice, not the loading shell, on a replacement thread that has not hydrated yet", async () => {
      const replacement = makeThread({ id: "thread-2", title: "Thread 2" });
      setupWorkspaceMock(defaultWorkspaceState({ activeThreadId: replacement.id, threads: [replacement] }));
      chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: "thread-1" });
      useDevThreadTools.setState({ threads: new Map([["thread-2", tools({ prompt: "Write three short paragraphs" }).get("thread-1")!]]) });

      await renderChatView();

      expect(screen.queryByTestId("conversation-transition-shell")).not.toBeInTheDocument();
      expect(screen.getByTestId("restarting-replay")).toBeVisible();
      expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    });

    it("shows only the notice when the prompt was never loaded", async () => {
      useDevThreadTools.setState({ threads: tools({ prompt: null }) });

      await renderChatView();

      expect(within(screen.getByTestId("restarting-replay")).getByRole("status")).toHaveTextContent("Restarting replay…");
    });

    it("steps aside once the new run has a message to draw", async () => {
      useDevThreadTools.setState({ threads: tools({ prompt: "Write three short paragraphs" }) });
      const record = { ...createEmptyThreadRecord(), messages: [createMockMessage({ id: "m1", role: "user", thread_id: "thread-1", content: "Write three short paragraphs" })] };
      chatViewThreadMockRef.current = defaultThreadState({ activeRecord: record, records: new Map([["thread-1", record]]) });

      await renderChatView();

      expect(screen.queryByText("Restarting replay…")).toBeNull();
    });
  });

  it("keeps the fix thread parent link out of the canvas header", async () => {
    const parent = makeThread({ id: "parent", title: "Parent setup" });
    setupWorkspaceMock(defaultWorkspaceState({ threads: [makeThread(), parent] }));
    useStartupFixStore.getState().apply({
      fixId: "00000000-0000-4000-8000-0000000000f1",
      parentThreadId: parent.id,
      fixThreadId: "thread-1",
      target: { kind: "setup", actionId: "install", attemptId: "attempt-1" },
      state: "running", stopCause: null, followUp: null,
      createdAt: "2026-09-02T12:00:00.000Z", endedAt: null, revision: 1,
    });
    onTestFinished(() => useStartupFixStore.setState({ fixesById: {} }));

    await renderChatView();

    const header = screen.getByTestId("chat-header-title").closest("header")!;
    expect(header).toHaveTextContent("My Thread");
    expect(within(header).queryByTestId("startup-fix-parent")).toBeNull();
    expect(within(header).queryByRole("link", { name: "Parent setup" })).toBeNull();
  });

  it("docks the Overview beside the composer once a preparing thread's pane mounts", async () => {
    const realRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "chat-view" ? new DOMRect(0, 0, 1400, 900) : realRect.call(this);
    });
    onTestFinished(() => { vi.restoreAllMocks(); });
    const preparing = { ...makeThread(), clientPreparing: true };
    setupWorkspaceMock(defaultWorkspaceState({ threads: [preparing] }));
    const view = await renderChatView();
    setupWorkspaceMock(defaultWorkspaceState());
    await settleRerender(view.rerender);

    expect(screen.getByTestId("chat-composer-stage")).toHaveStyle({ paddingRight: OVERVIEW_CANVAS_RESERVE_CSS });
  });

  it("keeps the Overview docked and the composer beside it while a thread is preparing", async () => {
    const realRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "thread-preparing-shell" ? new DOMRect(0, 0, 1400, 900) : realRect.call(this);
    });
    onTestFinished(() => { vi.restoreAllMocks(); });
    const preparing = { ...makeThread(), clientPreparing: true };
    setupWorkspaceMock(defaultWorkspaceState({ threads: [preparing] }));

    await renderChatView();

    const shell = screen.getByTestId("thread-preparing-shell");
    expect(within(shell).getByTestId("thread-overview-card")).toHaveAttribute("data-presentation", "docked");
    expect(within(shell).getByTestId("chat-composer-stage")).toHaveStyle({ paddingRight: OVERVIEW_CANVAS_RESERVE_CSS });
  });

  it("shows the starting thread's target in the docked card without opening a picker", async () => {
    const realRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "thread-preparing-shell" ? new DOMRect(0, 0, 1400, 900) : realRect.call(this);
    });
    onTestFinished(() => { vi.restoreAllMocks(); });
    const preparing = { ...makeThread(), clientPreparing: true };
    setupWorkspaceMock({ ...defaultWorkspaceState({ threads: [preparing] }), workspaces: [{ ...WORKSPACE, is_git_repo: true }], newThreadBranch: "release/2" });
    const user = userEvent.setup();

    await renderChatView();

    const card = within(screen.getByTestId("thread-preparing-shell")).getByTestId("thread-overview-card");
    const workspaceRow = within(card).getByTestId("overview-target-workspace");
    const branchRow = within(card).getByTestId("overview-target-branch");
    expect(workspaceRow).toHaveTextContent("Local");
    expect(branchRow).toHaveTextContent("On release/2");
    await user.click(workspaceRow);
    await user.click(branchRow);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Workspace" })).not.toBeInTheDocument();
  });

  // The canvas shows the starting thread's own right panel, not the new-thread one the card came from.
  it("opens the starting thread's Environment panel from the Overview gear", async () => {
    const realRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "thread-preparing-shell" ? new DOMRect(0, 0, 1400, 900) : realRect.call(this);
    });
    onTestFinished(() => {
      vi.restoreAllMocks();
      useDiffStore.setState({ rightPanelByThread: {}, rightPanelFallbackByWorkspace: {} });
    });
    const user = userEvent.setup();
    const preparing = { ...makeThread(), clientPreparing: true };
    setupWorkspaceMock(defaultWorkspaceState({ threads: [preparing] }));
    await renderChatView();

    const card = within(screen.getByTestId("thread-preparing-shell")).getByTestId("thread-overview-card");
    await user.click(within(card).getByRole("button", { name: "Open Project settings" }));

    const panels = useDiffStore.getState();
    expect(panels.getRightPanelVisible("ws-1", "thread-1")).toBe(true);
    expect(rightPanelActiveTab(panels.getRightPanel("ws-1", "thread-1"))).toBe("environment");
    expect(panels.getRightPanelVisible("ws-1", null)).toBe(false);
  });

  it("does not dock a starting thread's Overview while that thread's right panel is open", async () => {
    const realRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "thread-preparing-shell" ? new DOMRect(0, 0, 1400, 900) : realRect.call(this);
    });
    onTestFinished(() => {
      vi.restoreAllMocks();
      useDiffStore.setState({ rightPanelByThread: {}, rightPanelFallbackByWorkspace: {} });
    });
    useDiffStore.getState().showRightPanel("ws-1", "thread-1");
    const preparing = { ...makeThread(), clientPreparing: true };
    setupWorkspaceMock(defaultWorkspaceState({ threads: [preparing] }));
    await renderChatView();

    const shell = screen.getByTestId("thread-preparing-shell");
    expect(within(shell).queryByTestId("thread-overview-card")).toBeNull();
    expect(within(shell).getByTestId("chat-composer-stage")).not.toHaveStyle({ paddingRight: OVERVIEW_CANVAS_RESERVE_CSS });
  });

  it("gives a preparing No project thread no card and no reserve until its folder exists", async () => {
    const realRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "thread-preparing-shell" ? new DOMRect(0, 0, 1400, 900) : realRect.call(this);
    });
    onTestFinished(() => { vi.restoreAllMocks(); });
    const hidden = createMockWorkspace({ id: "ws-hidden", name: "No project", kind: "no_project", is_git_repo: false });
    const preparing = { ...makeThread({ workspace_id: hidden.id }), clientPreparing: true };
    setupWorkspaceMock({ ...defaultWorkspaceState({ threads: [preparing] }), workspaces: [hidden], activeWorkspaceId: hidden.id });

    await renderChatView();

    const shell = screen.getByTestId("thread-preparing-shell");
    expect(within(shell).queryByTestId("thread-overview-card")).toBeNull();
    expect(within(shell).queryByTestId("header-overview-toggle")).toBeNull();
    expect(within(shell).getByTestId("chat-composer-stage")).not.toHaveStyle({ paddingRight: OVERVIEW_CANVAS_RESERVE_CSS });
  });

  it("keeps an empty selected thread free of starter suggestions", async () => {
    await renderChatView();

    expect(screen.getByTestId("message-list")).toBeInTheDocument();
    expect(screen.getByTestId("composer")).toBeInTheDocument();
    expect(screen.queryByText("no messages yet")).not.toBeInTheDocument();
    expect(screen.queryByText("Start agent in new worktree")).not.toBeInTheDocument();
  });

  it("keeps the preparing shell and setup recovery actions while Setup is blocked", async () => {
    const startupId = "00000000-0000-4000-8000-000000000001";
    const thread = makeThread({ mode: "worktree", worktree_managed: true });
    const automaticSetup: WorkspaceEnvironmentAutomaticSetupSnapshot = {
      gate: "blocked",
      attempt: {
        id: "attempt-1",
        state: "failed",
        reason: "setup_failed",
        failedActionId: "install",
        createdAt: "2026-09-02T12:00:00.000Z",
        startedAt: "2026-09-02T12:00:00.000Z",
        finishedAt: "2026-09-02T12:00:01.000Z",
      },
      queuedTurns: [{
        id: "submission-1",
        messageId: "message-1",
        state: "queued",
        createdAt: "2026-09-02T12:00:00.000Z",
        dispatchedAt: null,
      }],
    };
    useThreadStartupStore.getState().apply({
      startupId,
      failureSeenAt: null,
      workspaceId: thread.workspace_id,
      kind: "managed-worktree",
      state: "blocked",
      phase: "setup",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "worktree", state: "completed" },
        { phase: "setup", state: "blocked" },
        { phase: "agent", state: "pending" },
      ],
      transcript: [{ phase: "setup", content: "command not found", createdAt: "2026-09-02T12:00:01.000Z" }],
      cancellation: "none",
      revision: 3,
      threadId: thread.id,
      block: { code: "SETUP_FAILED", message: "Project setup failed", actions: ["retry", "continue"] },
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:01.000Z",
    });
    chatViewTransportMock.retryAutomaticSetup.mockResolvedValue(automaticSetup);
    chatViewTransportMock.continueAutomaticSetup.mockResolvedValue(automaticSetup);
    setupWorkspaceMock(defaultWorkspaceState({
      threads: [thread],
      pendingStartupByThreadId: {
        [thread.id]: { startupId, context: "new-worktree", queuedMessage: "Build the feature" },
      },
    }));
    chatViewThreadMockRef.current = defaultThreadState({
      activeRecord: {
        ...createEmptyThreadRecord(),
        messages: [createMockMessage({ id: "message-1", thread_id: thread.id, role: "user", content: "Build the feature" })],
      },
    });
    const user = userEvent.setup();

    await renderChatView();

    expect(screen.getByTestId("thread-preparing-shell")).toBeInTheDocument();
    expect(screen.getByTestId("composer")).toBeDisabled();
    expect(screen.getAllByTestId("startup-trail")).toHaveLength(1);
    expect(screen.queryByTestId("chat-message-stage")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Environment setup")).toBeNull();
    await user.click(await screen.findByRole("button", { name: "Retry setup" }));
    await user.click(screen.getByRole("button", { name: "Continue without setup" }));
    expect(chatViewTransportMock.retryAutomaticSetup).toHaveBeenCalledWith(thread.id);
    expect(chatViewTransportMock.continueAutomaticSetup).toHaveBeenCalledWith(thread.id);
  });

  it.each(["skipped", "completed"] as const)("keeps completed startup history only when setup was %s", async (setupState) => {
    const thread = makeThread();
    useThreadStartupStore.getState().apply({
      startupId: "00000000-0000-4000-8000-000000000003",
      failureSeenAt: null,
      workspaceId: thread.workspace_id,
      kind: "managed-worktree",
      state: "completed",
      phase: "agent",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "worktree", state: "completed", detail: { phase: "worktree", mode: "created", folderName: "mcode-3f2a", path: "/w/mcode-3f2a" } },
        { phase: "setup", state: setupState, detail: { phase: "setup", ...(setupState === "skipped" ? { skipReason: "user-skipped" } : {}) } },
        { phase: "agent", state: "completed" },
      ],
      transcript: [],
      cancellation: "none",
      revision: 1,
      threadId: thread.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    });
    setupWorkspaceMock(defaultWorkspaceState({ activeThreadId: thread.id, threads: [thread] }));
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: thread.id,
      activeRecord: { ...createEmptyThreadRecord(), messages: [createMockMessage({ thread_id: thread.id, role: "user", content: "Build the feature" })] },
    });

    await renderChatView();

    if (setupState === "skipped") {
      expect(screen.getByTestId("startup-step-setup")).toHaveTextContent(/^Skipped setup$/);
      expect(screen.getByTestId("startup-step-agent")).toHaveTextContent(/^Started thread$/);
    } else {
      expect(screen.queryByTestId("startup-trail")).toBeNull();
    }
  });

  it("names the project before the thread title in the header breadcrumb", async () => {
    await renderChatView();

    const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(breadcrumb).toHaveTextContent(/Test Project\s*\/\s*My Thread$/);
    expect(within(breadcrumb).getByTestId("chat-header-title")).toHaveTextContent("My Thread");
  });

  it("names a No project thread with plain text and the inbox mark, never a project link", async () => {
    const hidden = createMockWorkspace({ id: "ws-hidden", name: "No project", kind: "no_project", is_git_repo: false });
    const thread = makeThread({ workspace_id: hidden.id });
    setupWorkspaceMock({ ...defaultWorkspaceState({ threads: [thread], activeThreadId: thread.id }), workspaces: [hidden], activeWorkspaceId: hidden.id });

    await renderChatView();

    const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(breadcrumb).toHaveTextContent(/No project\s*\/\s*My Thread$/);
    expect(within(breadcrumb).getByTestId("no-project-mark")).toBeInTheDocument();
    expect(within(breadcrumb).queryByRole("link")).toBeNull();
    expect(within(breadcrumb).getAllByRole("button")).toEqual([within(breadcrumb).getByTestId("chat-header-title")]);
  });

  it("puts Move to project directly under Rename thread in the header menu of a No project thread", async () => {
    const hidden = createMockWorkspace({ id: "ws-hidden", name: "No project", kind: "no_project", is_git_repo: false });
    const thread = makeThread({ workspace_id: hidden.id });
    setupWorkspaceMock({ ...defaultWorkspaceState({ threads: [thread], activeThreadId: thread.id }), workspaces: [hidden], activeWorkspaceId: hidden.id });
    const user = userEvent.setup();
    await renderChatView();

    await user.click(screen.getByTestId("chat-header-title"));

    const names = within(await screen.findByRole("menu")).getAllByRole("menuitem").map((item) => item.textContent);
    expect(names[names.indexOf("Rename thread") + 1]).toBe("Move to project…");
  });

  it("enters edit mode on double click", async () => {
    const user = userEvent.setup();
    await renderChatView();

    const titleContainer = screen.getByTestId("chat-header-title");
    await user.dblClick(titleContainer);

    expect(screen.getByTestId("chat-header-title-input")).toBeInTheDocument();
  });

  it("opens the thread menu with Fork thread and the sidebar's actions on a title click", async () => {
    const user = userEvent.setup();
    await renderChatView();

    await user.click(screen.getByTestId("chat-header-title"));

    const menu = await screen.findByRole("menu");
    for (const name of ["Fork thread", "Close thread", "Rename thread", "Copy", "Project settings", "Delete"]) {
      expect(within(menu).getByRole("menuitem", { name })).toBeInTheDocument();
    }
  });

  it("renames on double-click without leaving the thread menu open", async () => {
    const user = userEvent.setup();
    await renderChatView();

    await user.dblClick(screen.getByTestId("chat-header-title"));

    expect(screen.getByTestId("chat-header-title-input")).toBeInTheDocument();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("forks the thread from the reply the transcript reports, quoting its first line", async () => {
    const answer = createMockMessage({ id: "answer", thread_id: "thread-1", role: "assistant", content: "\n  Here is the plan.\nStep one" });
    chatViewForkPointRef.current = { threadId: "thread-1", kind: "ready", message: answer };
    const threadState = defaultThreadState();
    chatViewThreadMockRef.current = threadState;
    const user = userEvent.setup();
    await renderChatView();

    await user.click(screen.getByTestId("chat-header-title"));
    await user.click(await screen.findByRole("menuitem", { name: "Fork thread" }));

    expect(threadState.setForkMode).toHaveBeenCalledWith("thread-1", { messageId: "answer", content: "Here is the plan." });
  });

  it("quotes the visible first line when the forked reply starts with a plan fence", async () => {
    const answer = createMockMessage({ id: "answer", thread_id: "thread-1", role: "assistant", content: "```mcode-plan\n# Release plan\n```\nThe plan is in the Plan tab." });
    const record = { ...createEmptyThreadRecord(), messages: [answer] };
    chatViewForkPointRef.current = { threadId: "thread-1", kind: "ready", message: answer };
    const threadState = defaultThreadState({ activeRecord: record, records: new Map([["thread-1", record]]) });
    chatViewThreadMockRef.current = threadState;
    const user = userEvent.setup();
    await renderChatView();

    await user.click(screen.getByTestId("chat-header-title"));
    await user.click(await screen.findByRole("menuitem", { name: "Fork thread" }));

    expect(threadState.setForkMode).toHaveBeenCalledWith("thread-1", { messageId: "answer", content: "The plan is in the Plan tab." });
  });

  it("disables Fork thread while the thread has no agent reply", async () => {
    chatViewForkPointRef.current = { threadId: "thread-1", kind: "no-reply" };
    const threadState = defaultThreadState();
    chatViewThreadMockRef.current = threadState;
    const user = userEvent.setup();
    await renderChatView();

    await user.click(screen.getByTestId("chat-header-title"));
    const fork = await screen.findByRole("menuitem", { name: "Fork thread" });
    expect(fork).toHaveAttribute("aria-disabled", "true");
    await user.click(fork);
    expect(threadState.setForkMode).not.toHaveBeenCalled();
  });

  it("disables Fork thread until the latest reply is loaded", async () => {
    const answer = createMockMessage({ id: "answer", thread_id: "thread-1", role: "assistant", content: "Old reply" });
    const record = { ...createEmptyThreadRecord(), messages: [answer] };
    chatViewForkPointRef.current = { threadId: "thread-1", kind: "newer-not-loaded" };
    const threadState = defaultThreadState({ activeRecord: record, records: new Map([["thread-1", record]]) });
    chatViewThreadMockRef.current = threadState;
    const user = userEvent.setup();
    await renderChatView();

    await user.click(screen.getByTestId("chat-header-title"));
    const fork = await screen.findByRole("menuitem", { name: "Fork thread" });
    expect(fork).toHaveAttribute("aria-disabled", "true");
    await user.hover(fork);
    await waitFor(() => expect(screen.getAllByText("Scroll to the latest reply to fork").some((node) => !node.hidden)).toBe(true));
    await user.click(fork);
    expect(threadState.setForkMode).not.toHaveBeenCalled();
  });

  it("focuses the title editor after Rename closes the header menu and ends rename on Escape", async () => {
    const user = userEvent.setup();
    await renderChatView();

    await user.click(screen.getByTestId("chat-header-title"));
    await user.click(await screen.findByRole("menuitem", { name: "Rename thread" }));

    const input = await screen.findByTestId("chat-header-title-input");
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    await waitFor(() => expect(input).toHaveFocus());
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("chat-header-title-input")).not.toBeInTheDocument();
    expect(screen.getByTestId("chat-header-title")).toHaveTextContent("My Thread");
  });

  it("saves new title on Enter key", async () => {
    const updateThreadTitle = vi.fn().mockResolvedValue(undefined);
    setupWorkspaceMock(defaultWorkspaceState({ updateThreadTitle }));

    const user = userEvent.setup();
    await renderChatView();

    const titleContainer = screen.getByTestId("chat-header-title");
    await user.dblClick(titleContainer);

    const input = screen.getByTestId("chat-header-title-input");
    await user.clear(input);
    await user.type(input, "Renamed Thread");
    await user.keyboard("{Enter}");

    expect(updateThreadTitle).toHaveBeenCalledWith("thread-1", "Renamed Thread");
    // After saving, the input should no longer be shown
    expect(screen.queryByTestId("chat-header-title-input")).not.toBeInTheDocument();
  });

  it("exits edit mode and reverts on Escape", async () => {
    const updateThreadTitle = vi.fn().mockResolvedValue(undefined);
    setupWorkspaceMock(defaultWorkspaceState({ updateThreadTitle }));

    const user = userEvent.setup();
    await renderChatView();

    const titleContainer = screen.getByTestId("chat-header-title");
    await user.dblClick(titleContainer);

    expect(screen.getByTestId("chat-header-title-input")).toBeInTheDocument();

    await user.keyboard("{Escape}");

    // After Escape, input is gone and title is not saved
    expect(screen.queryByTestId("chat-header-title-input")).not.toBeInTheDocument();
    expect(updateThreadTitle).not.toHaveBeenCalled();
  });

  it("closes edit mode when active thread changes", async () => {
    const user = userEvent.setup();
    const thread1 = makeThread({ id: "thread-1", title: "Thread 1" });
    const thread2 = makeThread({ id: "thread-2", title: "Thread 2" });

    const state = defaultWorkspaceState({
      activeThreadId: "thread-1",
      threads: [thread1, thread2],
    });
    setupWorkspaceMock(state);

    const { rerender } = await renderChatView();

    // Enter edit mode on thread 1
    const titleContainer = screen.getByTestId("chat-header-title");
    await user.dblClick(titleContainer);

    expect(screen.getByTestId("chat-header-title-input")).toBeInTheDocument();

    // Switch to thread 2
    const newState = defaultWorkspaceState({
      activeThreadId: "thread-2",
      threads: [thread1, thread2],
    });
    setupWorkspaceMock(newState);
    await settleRerender(rerender);

    // Edit mode should be closed
    expect(screen.queryByTestId("chat-header-title-input")).not.toBeInTheDocument();
  });

  it("shows the selected thread shell before persisted history resolves", async () => {
    const selectedThread = makeThread({ id: "thread-2", title: "Thread 2" });
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: selectedThread.id,
      threads: [selectedThread],
    }));
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: "thread-1" });

    await renderChatView();

    expect(screen.getByTestId("chat-header-title")).toHaveTextContent("Thread 2");
    expect(screen.getByTestId("conversation-transition-shell")).toHaveTextContent("Thread 2");
    expect(screen.getByTestId("conversation-transition-shell")).toHaveAttribute("data-thread-id", "thread-2");
    expect(screen.queryByTestId("conversation-loading")).not.toBeInTheDocument();
    for (const el of screen.queryAllByTestId("message-list")) expect(el).not.toBeVisible();
  });

  it("tells the launch check a reopened thread's transcript is shown only once its history loads", async () => {
    const thread = makeThread({ id: "thread-2", title: "Thread 2" });
    setupWorkspaceMock(defaultWorkspaceState({ activeThreadId: thread.id, threads: [thread] }));
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: "thread-1" });

    const { rerender } = await renderChatView();
    expect(transcriptShown(thread.id)).toBe(false);

    const record = { ...createEmptyThreadRecord(), messages: [createMockMessage({ id: "thread-2-message", thread_id: thread.id })] };
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: thread.id,
      activeRecord: record,
      records: new Map([[thread.id, record]]),
    });
    await settleRerender(rerender);

    expect(transcriptShown(thread.id)).toBe(true);
    expect(transcriptShown("thread-1")).toBe(false);
  });

  it("keeps startup progress visible while the durable thread hydrates", async () => {
    const startupThread = makeThread({ id: "thread-2", title: "Thread 2" });
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: startupThread.id,
      threads: [startupThread],
      pendingStartupByThreadId: {
        [startupThread.id]: {
          startupId: "00000000-0000-4000-8000-000000000001",
          context: "new-direct",
          queuedMessage: "Build the feature",
        },
      },
    }));
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: "thread-1" });
    chatViewTransportMock.getThreadStartup.mockResolvedValue({
      startupId: "00000000-0000-4000-8000-000000000001",
      failureSeenAt: null,
      workspaceId: startupThread.workspace_id,
      kind: "direct",
      state: "running",
      phase: "agent",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "agent", state: "running" },
      ],
      transcript: [],
      cancellation: "none",
      revision: 1,
      threadId: startupThread.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    } satisfies ThreadStartup);

    await renderChatView();

    expect(screen.getByTestId("startup-trail")).toBeInTheDocument();
    expect(screen.queryByTestId("conversation-transition-shell")).not.toBeInTheDocument();
    expect(screen.queryByTestId("message-list")).not.toBeInTheDocument();
  });

  it.each([
    { queuedMessage: "Review this spec", shown: "Review this spec" },
    { queuedMessage: "", shown: undefined },
  ])("draws the first message as the durable bubble will, text $queuedMessage", async ({ queuedMessage, shown }) => {
    const thread = { ...makeThread({ id: "thread-with-attachment", mode: "worktree", worktree_managed: true }), clientPreparing: true };
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: thread.id,
      threads: [thread],
      pendingStartupByThreadId: {
        [thread.id]: {
          startupId: "00000000-0000-4000-8000-000000000031",
          context: "new-worktree",
          queuedMessage,
          queuedMessageParts: {
            attachments: [{ id: "att-1", name: "design-notes.pdf", mimeType: "application/pdf", sizeBytes: 2_048 }],
            mentions: null,
            previewAnnotations: null,
            selectedTextComments: null,
          },
        },
      },
    }));
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: thread.id });

    await renderChatView();

    const shell = screen.getByTestId("thread-preparing-shell");
    expect(within(shell).getByText("design-notes.pdf")).toBeInTheDocument();
    const bubble = shell.querySelector<HTMLElement>(`[data-message-id="preparing-${thread.id}"]`);
    expect(bubble).not.toBeNull();
    if (shown) expect(within(bubble!).getByText(shown)).toBeInTheDocument();
    expect(within(bubble!).queryByText(thread.title)).toBeNull();
  });

  it("keeps echoing the first message when a completed startup clears its pending entry before the placeholder hands off", async () => {
    const startupId = "00000000-0000-4000-8000-000000000032";
    const placeholder = { ...makeThread({ id: "thread-early-placeholder", title: "Prepare checkout", mode: "worktree", worktree_managed: true }), clientPreparing: true };
    const persisted = { ...placeholder, id: "thread-early-persisted" };
    const other = { ...makeThread({ id: "thread-other", title: "Other thread", mode: "worktree", worktree_managed: true }), clientPreparing: true };
    act(() => useThreadStartupStore.getState().apply({
      startupId,
      failureSeenAt: null,
      workspaceId: placeholder.workspace_id,
      kind: "managed-worktree",
      state: "completed",
      phase: "agent",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "worktree", state: "completed" },
        { phase: "setup", state: "completed" },
        { phase: "agent", state: "completed" },
      ],
      transcript: [],
      cancellation: "none",
      revision: 1,
      threadId: persisted.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:01.000Z",
    }));
    const pendingStartup = {
      startupId,
      context: "new-worktree" as const,
      queuedMessage: "Review this spec",
      queuedMessageParts: {
        attachments: [{ id: "att-1", name: "design-notes.pdf", mimeType: "application/pdf", sizeBytes: 2_048 }],
        mentions: null,
        previewAnnotations: null,
        selectedTextComments: null,
      },
    };
    const showThread = (thread: typeof placeholder, pendingStartupByThreadId: Record<string, typeof pendingStartup>) => {
      setupWorkspaceMock(defaultWorkspaceState({ activeThreadId: thread.id, threads: [thread], pendingStartupByThreadId }));
      chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: thread.id });
    };
    const bubbleFor = (thread: typeof placeholder) => {
      const bubble = screen.getByTestId("thread-preparing-shell").querySelector<HTMLElement>(`[data-message-id="preparing-${thread.id}"]`);
      expect(bubble).not.toBeNull();
      return within(bubble!);
    };
    const expectEcho = (thread: typeof placeholder) => {
      expect(bubbleFor(thread).getByText("Review this spec")).toBeInTheDocument();
      expect(bubbleFor(thread).getByText("design-notes.pdf")).toBeInTheDocument();
    };

    showThread(placeholder, { [placeholder.id]: pendingStartup });
    const view = await renderChatView();
    showThread(placeholder, {});
    await settleRerender(view.rerender);
    expectEcho(placeholder);

    showThread(persisted, {});
    await settleRerender(view.rerender);
    expectEcho(persisted);

    showThread(other, {});
    await settleRerender(view.rerender);
    expect(bubbleFor(other).getByText("Other thread")).toBeInTheDocument();
    expect(bubbleFor(other).queryByText("design-notes.pdf")).toBeNull();
  });

  it("stops echoing the first message when a cancelled startup returns it to the composer", async () => {
    const startupId = "00000000-0000-4000-8000-000000000033";
    const thread = { ...makeThread({ id: "thread-cancelled-echo", title: "Prepare checkout", mode: "worktree", worktree_managed: true }), clientPreparing: true };
    act(() => useThreadStartupStore.getState().apply({
      startupId,
      failureSeenAt: null,
      workspaceId: thread.workspace_id,
      kind: "managed-worktree",
      state: "cancelled",
      phase: "setup",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "worktree", state: "completed" },
        { phase: "setup", state: "cancelled" },
        { phase: "agent", state: "pending" },
      ],
      transcript: [],
      cancellation: "none",
      revision: 1,
      threadId: thread.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:01.000Z",
    }));
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: thread.id,
      threads: [thread],
      pendingStartupByThreadId: { [thread.id]: { startupId, context: "new-worktree", queuedMessage: "Review this spec" } },
    }));
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: thread.id });
    const view = await renderChatView();

    setupWorkspaceMock(defaultWorkspaceState({ activeThreadId: thread.id, threads: [thread], pendingStartupByThreadId: {} }));
    await settleRerender(view.rerender);

    const bubble = screen.getByTestId("thread-preparing-shell").querySelector<HTMLElement>(`[data-message-id="preparing-${thread.id}"]`);
    expect(bubble).not.toBeNull();
    expect(within(bubble!).queryByText("Review this spec")).toBeNull();
    expect(within(bubble!).getByText("Prepare checkout")).toBeInTheDocument();
  });

  it("keeps the preparing shell through the optimistic-to-persisted startup handoff", async () => {
    const startupId = "00000000-0000-4000-8000-000000000024";
    const placeholder = {
      ...makeThread({ id: "thread-placeholder", title: "Prepare checkout", mode: "worktree", worktree_managed: true }),
      clientPreparing: true,
    };
    const persisted = { ...placeholder, id: "thread-persisted", clientPreparing: false };
    const pendingStartup = { startupId, context: "new-worktree" as const, queuedMessage: "Build the feature" };
    act(() => useThreadStartupStore.getState().apply({
      startupId,
      failureSeenAt: null,
      workspaceId: persisted.workspace_id,
      kind: "managed-worktree",
      state: "running",
      phase: "setup",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "worktree", state: "completed" },
        { phase: "setup", state: "running" },
        { phase: "agent", state: "pending" },
      ],
      transcript: [],
      cancellation: "none",
      revision: 1,
      threadId: persisted.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    }));
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: placeholder.id,
      threads: [placeholder],
      pendingStartupByThreadId: { [placeholder.id]: pendingStartup },
    }));
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: placeholder.id });

    const view = await renderChatView();
    const preparingShell = screen.getByTestId("thread-preparing-shell");
    expect(screen.getAllByTestId("startup-trail")).toHaveLength(1);
    await waitFor(() => expect(chatViewTransportMock.getThreadStartup).toHaveBeenCalledWith(startupId));
    const recoveryCallsBeforeAgentAdmission = {
      get: chatViewTransportMock.getThreadStartup.mock.calls.length,
      list: chatViewTransportMock.listThreadStartups.mock.calls.length,
    };

    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: persisted.id,
      threads: [persisted],
      pendingStartupByThreadId: { [persisted.id]: pendingStartup },
    }));
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: persisted.id });
    await settleRerender(view.rerender);

    expect(screen.getByTestId("thread-preparing-shell")).toBe(preparingShell);
    expect(screen.getAllByTestId("startup-trail")).toHaveLength(1);
    expect(screen.queryByTestId("chat-message-stage")).not.toBeInTheDocument();
    expect(screen.queryByTestId("conversation-transition-shell")).not.toBeInTheDocument();
    await waitFor(() => {
      expect(chatViewTransportMock.listThreadStartups.mock.calls).toHaveLength(recoveryCallsBeforeAgentAdmission.list + 1);
    });

    act(() => useThreadStartupStore.getState().apply({
      startupId,
      failureSeenAt: null,
      workspaceId: persisted.workspace_id,
      kind: "managed-worktree",
      state: "completed",
      phase: "agent",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "worktree", state: "completed" },
        { phase: "setup", state: "completed" },
        { phase: "agent", state: "completed" },
      ],
      transcript: [],
      cancellation: "none",
      revision: 2,
      threadId: persisted.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:01.000Z",
    }));
    const persistedRecord = {
      ...createEmptyThreadRecord(),
      messages: [createMockMessage({ id: "persisted-message", thread_id: persisted.id })],
    };
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: persisted.id,
      activeRecord: persistedRecord,
      records: new Map([[persisted.id, persistedRecord]]),
    });
    await settleRerender(view.rerender);

    expect(screen.getByTestId("chat-message-stage")).toBeInTheDocument();
    const visible = screen.getAllByTestId("message-list").find((el) => !el.closest(`[aria-hidden="true"]`));
    expect(visible).toBeDefined();
    expect(visible).toHaveAttribute("data-display-thread-id", persisted.id);
    expect(visible).toHaveAttribute("data-has-after-first-user-content", "false");
    expect(screen.queryByTestId("startup-trail")).not.toBeInTheDocument();
    expect(screen.queryByTestId("thread-preparing-shell")).not.toBeInTheDocument();
    expect(screen.queryByTestId("conversation-transition-shell")).not.toBeInTheDocument();
    expect(chatViewTransportMock.getThreadStartup.mock.calls).toHaveLength(recoveryCallsBeforeAgentAdmission.get + 1);
    expect(chatViewTransportMock.listThreadStartups.mock.calls).toHaveLength(recoveryCallsBeforeAgentAdmission.list + 1);
  });

  it("keeps a restored direct startup in the preparing shell", async () => {
    const startupId = "00000000-0000-4000-8000-000000000025";
    const restoredThread = makeThread({ id: "thread-restored", title: "Restored startup" });
    const runningStartup = {
      startupId,
      failureSeenAt: null,
      workspaceId: restoredThread.workspace_id,
      kind: "direct" as const,
      state: "running" as const,
      phase: "agent" as const,
      steps: [
        { phase: "thread" as const, state: "completed" as const },
        { phase: "agent" as const, state: "running" as const },
      ],
      transcript: [],
      cancellation: "none" as const,
      revision: 1,
      threadId: restoredThread.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    };
    act(() => useThreadStartupStore.getState().apply(runningStartup));
    chatViewTransportMock.cancelThreadStartup.mockResolvedValue({
      ...runningStartup,
      cancellation: "requested",
      revision: 2,
    });
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: restoredThread.id,
      threads: [restoredThread],
    }));
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: restoredThread.id });
    const user = userEvent.setup();

    await renderChatView();

    expect(screen.getByTestId("thread-preparing-shell")).toBeInTheDocument();
    expect(screen.getAllByTestId("startup-trail")).toHaveLength(1);
    expect(screen.queryByTestId("chat-message-stage")).not.toBeInTheDocument();
    expect(screen.queryByTestId("conversation-transition-shell")).not.toBeInTheDocument();
    await waitFor(() => expect(chatViewTransportMock.listThreadStartups).toHaveBeenCalledWith(restoredThread.workspace_id));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(chatViewTransportMock.cancelThreadStartup).toHaveBeenCalledWith(startupId);
  });

  it("holds the preparing shell while a restored startup lookup is unresolved", async () => {
    const startupId = "00000000-0000-4000-8000-000000000026";
    const restoredThread = makeThread({ id: "thread-restoring", title: "Restoring startup", status: "active" });
    const restoredStartup = {
      startupId,
      failureSeenAt: null,
      workspaceId: restoredThread.workspace_id,
      kind: "direct" as const,
      state: "running" as const,
      phase: "agent" as const,
      steps: [
        { phase: "thread" as const, state: "completed" as const },
        { phase: "agent" as const, state: "running" as const },
      ],
      transcript: [],
      cancellation: "none" as const,
      revision: 1,
      threadId: restoredThread.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    };
    let resolveLookup!: (value: { records: Array<typeof restoredStartup> }) => void;
    chatViewTransportMock.listThreadStartups.mockImplementation(() => new Promise((resolve) => {
      resolveLookup = resolve;
    }));
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: restoredThread.id,
      threads: [restoredThread],
      pendingStartupByThreadId: {
        [restoredThread.id]: { startupId, context: "new-direct", queuedMessage: "Build the feature" },
      },
    }));
    const activeRecord = {
      ...createEmptyThreadRecord(),
      messages: [createMockMessage({ id: "restoring-message", thread_id: restoredThread.id })],
    };
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: restoredThread.id,
      activeRecord,
      records: new Map([[restoredThread.id, activeRecord]]),
    });

    await renderChatView();

    expect(screen.getByTestId("thread-preparing-shell")).toBeInTheDocument();
    expect(screen.getAllByTestId("startup-trail")).toHaveLength(1);
    expect(screen.queryByTestId("chat-message-stage")).not.toBeInTheDocument();
    expect(screen.queryByTestId("conversation-transition-shell")).not.toBeInTheDocument();

    await act(async () => {
      resolveLookup({ records: [restoredStartup] });
    });

    expect(screen.getByTestId("thread-preparing-shell")).toBeInTheDocument();
    expect(screen.getAllByTestId("startup-trail")).toHaveLength(1);
    expect(screen.queryByTestId("chat-message-stage")).not.toBeInTheDocument();
  });

  it("keeps the authoritative cancelled startup trail when optimistic creation rejects", async () => {
    const cancelledStartupId = "00000000-0000-4000-8000-000000000021";
    const startupThread = {
      ...makeThread({ id: "thread-placeholder", title: "Cancelled setup" }),
      clientPreparing: false,
      clientError: "Error: Thread startup was cancelled",
    };
    useThreadStartupStore.getState().apply({
      startupId: cancelledStartupId,
      failureSeenAt: null,
      workspaceId: startupThread.workspace_id,
      kind: "managed-worktree",
      state: "cancelled",
      phase: "setup",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "worktree", state: "completed" },
        { phase: "setup", state: "cancelled" },
        { phase: "agent", state: "pending" },
      ],
      transcript: [],
      cancellation: "requested",
      revision: 1,
      threadId: startupThread.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    });
    const workspace = defaultWorkspaceState({
      activeThreadId: startupThread.id,
      threads: [startupThread],
      pendingStartupByThreadId: {
        [startupThread.id]: { startupId: cancelledStartupId, context: "new-worktree", queuedMessage: "Build the feature" },
      },
    });
    setupWorkspaceMock(workspace);
    const persistedRecord = {
      ...createEmptyThreadRecord(),
      messages: [createMockMessage({ id: "cancelled-message", thread_id: startupThread.id })],
    };
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: startupThread.id,
      activeRecord: persistedRecord,
      records: new Map([[startupThread.id, persistedRecord]]),
    });

    await renderChatView();

    expect(screen.getByTestId("thread-preparing-shell")).toBeInTheDocument();
    expect(screen.getByTestId("startup-step-setup")).toHaveAttribute("data-tone", "cancelled");
    expect(screen.getByTestId("startup-step-setup")).toHaveTextContent("Cancelled");
    expect(screen.getByTestId("startup-step-agent")).toHaveAttribute("data-tone", "pending");
    expect(screen.getByRole("button", { name: "Edit message" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Keep thread" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.queryByText("Error: Thread startup was cancelled")).toBeNull();
    expect(screen.queryByTestId("chat-message-stage")).not.toBeInTheDocument();

    await userEvent.setup().click(screen.getByRole("button", { name: "Keep thread" }));
    expect(workspace.adoptPreparingThread).toHaveBeenCalledWith(startupThread.id);
    await vi.waitFor(() => expect(useThreadStartupStore.getState().dismissedStartupIds.has(cancelledStartupId)).toBe(true));
  });

  it("moves the first message to a new-thread draft when a startup stops before setup begins", async () => {
    const thread = makeThread({
      id: "thread-incomplete",
      title: "Incomplete thread",
      mode: "worktree",
      worktree_managed: true,
      worktree_path: "/repo/incomplete",
    });
    useThreadStartupStore.getState().apply({
      startupId: "00000000-0000-4000-8000-000000000027",
      failureSeenAt: null,
      workspaceId: thread.workspace_id,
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
      threadId: thread.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    });
    useThreadDraftStore.setState({ drafts: {} });
    const workspace = defaultWorkspaceState({
      activeThreadId: thread.id,
      threads: [thread],
      pendingStartupByThreadId: {
        [thread.id]: { startupId: "00000000-0000-4000-8000-000000000027", context: "new-worktree", queuedMessage: "Build the feature" },
      },
    });
    setupWorkspaceMock(workspace);
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: thread.id });

    await renderChatView();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Edit message" }));

    const saved = Object.values(useThreadDraftStore.getState().drafts)[0];
    expect(saved?.draft.input).toBe("Build the feature");
    expect(workspace.deleteThread).toHaveBeenCalledWith(thread.id, true);
    expect(workspace.openThreadDraft).toHaveBeenCalledWith(thread.workspace_id, saved?.id);
  });

  it("edits the persisted first message and keeps Start from origin once the queued copy is gone", async () => {
    const thread = makeThread({ id: "thread-reloaded-cancel", title: "Build the feature", mode: "worktree", worktree_managed: true, base_branch: "main" });
    useThreadStartupStore.getState().apply({
      startupId: "00000000-0000-4000-8000-000000000028",
      failureSeenAt: null,
      workspaceId: thread.workspace_id,
      kind: "managed-worktree",
      state: "cancelled",
      phase: "setup",
      steps: [
        { phase: "fetch", state: "completed", detail: { phase: "fetch", ref: "origin/main", branch: "main" } },
        { phase: "thread", state: "completed" },
        { phase: "worktree", state: "completed" },
        { phase: "setup", state: "cancelled" },
        { phase: "agent", state: "pending" },
      ],
      transcript: [],
      cancellation: "requested",
      revision: 1,
      threadId: thread.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    });
    useThreadDraftStore.setState({ drafts: {} });
    const workspace = defaultWorkspaceState({ activeThreadId: thread.id, threads: [thread] });
    setupWorkspaceMock(workspace);
    const record = {
      ...createEmptyThreadRecord(),
      messages: [createMockMessage({ id: "first", thread_id: thread.id, role: "user", content: "Build the feature\nwith tests" })],
    };
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: thread.id, activeRecord: record, records: new Map([[thread.id, record]]) });

    await renderChatView();
    await userEvent.setup().click(screen.getByRole("button", { name: "Edit message" }));

    const saved = Object.values(useThreadDraftStore.getState().drafts)[0];
    expect(saved?.draft.input).toBe("Build the feature\nwith tests");
    expect(saved?.target).toMatchObject({ mode: "worktree", branch: "main", branchSource: "branch", startFromOrigin: true });
  });

  it("moves the full unsent draft before Edit message removes the stopped thread", async () => {
    const thread = makeThread({
      id: "thread-incomplete-rich-draft",
      mode: "worktree",
      worktree_managed: true,
      worktree_path: "/repo/incomplete-rich",
      branch: "generated-branch",
      base_branch: "feature/source",
    });
    useThreadStartupStore.getState().apply({
      startupId: "00000000-0000-4000-8000-000000000029",
      failureSeenAt: null,
      workspaceId: thread.workspace_id,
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
      threadId: thread.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    });
    const workspace = defaultWorkspaceState({ activeThreadId: thread.id, threads: [thread] });
    workspace.deleteThread.mockRejectedValueOnce(new Error("Delete failed"));
    setupWorkspaceMock(workspace);
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: thread.id });
    const draft = {
      input: "",
      attachments: [{ id: "attachment", name: "image.png", mimeType: "image/png", sizeBytes: 12, filePath: "C:/tmp/image.png", previewUrl: "blob:incomplete" }],
      mentions: [{ kind: "file", id: "mention", label: "file", range: { start: 0, end: 4 }, path: "/repo/file" }],
      selectedTextComments: [{
        id: "11111111-1111-4111-8111-111111111111",
        displayNumber: 1,
        source: { threadId: "parent", messageId: "message", sourceRole: "assistant", start: 0, end: 4, quote: "text" },
        note: "Keep this note",
        mentions: [],
      }],
      modelId: "gpt-5.5",
      provider: "codex",
      reasoning: "high",
    };
    chatViewGetDraftMock.mockReturnValue(draft);
    useThreadDraftStore.setState({ drafts: {} });
    const revokePreview = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    await renderChatView();
    const user = userEvent.setup();
    const edit = await screen.findByRole("button", { name: "Edit message" });
    await user.click(edit);
    await waitFor(() => expect(useToastStore.getState().toasts[0]).toEqual(expect.objectContaining({ title: "Could not edit the message", meta: "Delete failed" })));
    expect(useThreadDraftStore.getState().drafts).toEqual({});
    expect(chatViewSaveDraftMock).toHaveBeenCalledWith(thread.id, draft);
    expect(revokePreview).not.toHaveBeenCalled();

    await user.click(edit);

    const saved = Object.values(useThreadDraftStore.getState().drafts)[0];
    expect(saved?.draft).toEqual(draft);
    expect(saved?.target).toEqual(expect.objectContaining({ mode: "worktree", branch: "feature/source", selectedWorktree: null }));
    expect(workspace.openThreadDraft).toHaveBeenCalledWith(thread.workspace_id, saved?.id);
    expect(workspace.deleteThread).toHaveBeenCalledWith(thread.id, true);
    expect(chatViewRemoveDraftMock).toHaveBeenCalledWith(thread.id);
    expect(chatViewSetPendingPrefillMock).not.toHaveBeenCalled();
    expect(revokePreview).not.toHaveBeenCalled();
    revokePreview.mockRestore();
  });

  async function renderAgentFailedWithoutTurn(kind: "managed-worktree" | "attached-worktree") {
    const thread = makeThread({
      id: "thread-agent-failed",
      mode: "worktree",
      worktree_managed: kind === "managed-worktree",
      worktree_path: "/repo/valid-checkout",
    });
    const startup = {
      startupId: "00000000-0000-4000-8000-000000000028",
      failureSeenAt: null,
      workspaceId: thread.workspace_id,
      kind,
      state: "failed",
      phase: "agent",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "worktree", state: "completed" },
        { phase: "setup", state: "completed" },
        { phase: "agent", state: "failed" },
      ],
      transcript: [],
      cancellation: "none",
      revision: 1,
      threadId: thread.id,
      error: { code: "AGENT_START_FAILED", message: "Agent failed", retryable: true },
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    } satisfies ThreadStartup;
    useThreadStartupStore.getState().apply(startup);
    setupWorkspaceMock(defaultWorkspaceState({ activeThreadId: thread.id, threads: [thread] }));
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: thread.id });
    await renderChatView();
    expect(screen.getByTestId("startup-step-agent")).toHaveTextContent("Thread didn't start");
    expect(screen.queryByRole("button", { name: "Edit message" })).toBeNull();
    return startup;
  }

  it("resends a managed worktree's saved first message when its agent failed before any turn", async () => {
    const startup = await renderAgentFailedWithoutTurn("managed-worktree");
    chatViewTransportMock.retryThreadStartupAgent.mockResolvedValue({ ...startup, state: "running", error: undefined, revision: 2 });

    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));

    expect(chatViewTransportMock.retryThreadStartupAgent).toHaveBeenCalledExactlyOnceWith(startup.startupId);
    await vi.waitFor(() => expect(useThreadStartupStore.getState().recordsByStartupId[startup.startupId]).toMatchObject({ state: "running", revision: 2 }));
  });

  it("offers no Retry when an existing worktree's agent fails without an errored turn", async () => {
    await renderAgentFailedWithoutTurn("attached-worktree");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("keeps a recovered startup visible while the durable thread hydrates", async () => {
    const startupThread = makeThread({ id: "thread-2", title: "Thread 2" });
    useThreadStartupStore.getState().apply({
      startupId: "00000000-0000-4000-8000-000000000002",
      failureSeenAt: null,
      workspaceId: startupThread.workspace_id,
      kind: "direct",
      state: "blocked",
      phase: "agent",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "agent", state: "blocked" },
      ],
      transcript: [],
      cancellation: "none",
      revision: 1,
      threadId: startupThread.id,
      block: { code: "STARTUP_BLOCKED", message: "Startup blocked", actions: ["retry"] },
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    });
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: startupThread.id,
      threads: [startupThread],
    }));
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: "thread-1" });

    await renderChatView();

    expect(screen.getByTestId("startup-trail")).toBeInTheDocument();
    expect(screen.queryByTestId("conversation-transition-shell")).not.toBeInTheDocument();
  });

  it("keeps the preparing shell until a completed startup conversation paints", async () => {
    const startupThread = makeThread({ id: "thread-2", title: "Thread 2" });
    useThreadStartupStore.getState().apply({
      startupId: "00000000-0000-4000-8000-000000000003",
      failureSeenAt: null,
      workspaceId: startupThread.workspace_id,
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
      threadId: startupThread.id,
      createdAt: "2026-09-02T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    });
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: startupThread.id,
      threads: [startupThread],
    }));
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: "thread-1" });

    await renderChatView();

    expect(screen.getByTestId("thread-preparing-shell")).toBeInTheDocument();
    expect(screen.queryByTestId("conversation-transition-shell")).not.toBeInTheDocument();
    expect(screen.queryByTestId("startup-trail")).not.toBeInTheDocument();
  });

  it("holds the outgoing transcript while a selected cold thread hydrates", async () => {
    const thread1 = makeThread({ id: "thread-1", title: "Thread 1" });
    const thread2 = makeThread({ id: "thread-2", title: "Thread 2" });
    const outgoingRecord = {
      ...createEmptyThreadRecord(),
      messages: [createMockMessage({ id: "thread-1-message", thread_id: thread1.id })],
    };
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: thread1.id,
      threads: [thread1, thread2],
    }));
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: thread1.id,
      activeRecord: outgoingRecord,
      records: new Map([[thread1.id, outgoingRecord]]),
    });

    const { rerender } = await renderChatView();

    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: thread2.id,
      threads: [thread1, thread2],
    }));
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: thread2.id,
      activeRecord: createEmptyThreadRecord(),
      records: new Map([[thread1.id, outgoingRecord]]),
    });
    await settleRerender(rerender);

    expect(screen.getByTestId("chat-header-title")).toHaveTextContent("Thread 2");
    const held = screen.getAllByTestId("message-list")
      .find((el) => el.getAttribute("data-display-thread-id") === thread1.id);
    expect(held).toBeDefined();
    expect(held).toBeVisible();
    expect(held!.closest("[inert]")).not.toBeNull();
    expect(screen.getByTestId("conversation-hold-overlay")).toHaveTextContent("Thread 2");

    const targetRecord = {
      ...createEmptyThreadRecord(),
      messages: [createMockMessage({ id: "thread-2-message", thread_id: thread2.id })],
    };
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: thread2.id,
      activeRecord: targetRecord,
      records: new Map([[thread1.id, outgoingRecord], [thread2.id, targetRecord]]),
    });
    await settleRerender(rerender);

    expect(screen.queryByTestId("conversation-hold-overlay")).not.toBeInTheDocument();
    const visible = screen.getAllByTestId("message-list").find((el) => !el.closest(`[aria-hidden="true"]`));
    expect(visible).toBeDefined();
    expect(visible).toHaveAttribute("data-display-thread-id", thread2.id);
  });

  it("holds the outgoing transcript for an empty running target", async () => {
    const thread1 = makeThread({ id: "thread-1", title: "Thread 1" });
    const thread2 = makeThread({ id: "thread-2", title: "Thread 2", status: "active" });
    const outgoingRecord = {
      ...createEmptyThreadRecord(),
      messages: [createMockMessage({ id: "thread-1-message", thread_id: thread1.id })],
    };
    chatViewTransportMock.listThreadStartups.mockImplementation(() => new Promise(() => {}));
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: thread1.id,
      threads: [thread1, thread2],
    }));
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: thread1.id,
      activeRecord: outgoingRecord,
      records: new Map([[thread1.id, outgoingRecord]]),
    });

    const { rerender } = await renderChatView();

    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: thread2.id,
      threads: [thread1, thread2],
    }));
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: thread2.id,
      runningThreadIds: new Set([thread2.id]),
      activeRecord: createEmptyThreadRecord(),
      records: new Map([[thread1.id, outgoingRecord]]),
    });
    await settleRerender(rerender);

    const held = screen.getAllByTestId("message-list")
      .find((el) => el.getAttribute("data-display-thread-id") === thread1.id);
    expect(held).toBeDefined();
    expect(held).toBeVisible();
    expect(screen.getByTestId("conversation-hold-overlay")).toBeInTheDocument();
    expect(screen.queryByTestId("thread-preparing-shell")).not.toBeInTheDocument();
    expect(screen.queryByTestId("startup-trail")).not.toBeInTheDocument();
  });

  it("drops a stale hold when rapid switching reaches another cold thread", async () => {
    const thread1 = makeThread({ id: "thread-1", title: "Thread 1" });
    const thread2 = makeThread({ id: "thread-2", title: "Thread 2" });
    const thread3 = makeThread({ id: "thread-3", title: "Thread 3" });
    const outgoingRecord = {
      ...createEmptyThreadRecord(),
      messages: [createMockMessage({ id: "thread-1-message", thread_id: thread1.id })],
    };
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: thread1.id,
      threads: [thread1, thread2, thread3],
    }));
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: thread1.id,
      activeRecord: outgoingRecord,
      records: new Map([[thread1.id, outgoingRecord]]),
    });
    const { rerender } = await renderChatView();

    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: thread2.id,
      threads: [thread1, thread2, thread3],
    }));
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: thread2.id,
      activeRecord: createEmptyThreadRecord(),
      records: new Map([[thread1.id, outgoingRecord]]),
    });
    await settleRerender(rerender);

    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: thread3.id,
      threads: [thread1, thread2, thread3],
    }));
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: thread2.id,
      activeRecord: createEmptyThreadRecord(),
      records: new Map([[thread1.id, outgoingRecord]]),
    });
    await settleRerender(rerender);

    expect(screen.queryByTestId("conversation-hold-overlay")).not.toBeInTheDocument();
    for (const el of screen.queryAllByTestId("message-list")) expect(el).not.toBeVisible();
    expect(screen.getByTestId("conversation-transition-shell")).toHaveAttribute("data-thread-id", thread3.id);
  });

  it("renders a full-stage hydration error when no transcript is available", async () => {
    chatViewThreadMockRef.current = defaultThreadState({
      activeRecord: {
        ...createEmptyThreadRecord(),
        error: "Conversation request failed",
      },
    });

    await renderChatView();

    expect(screen.getByTestId("conversation-error")).toHaveTextContent("Conversation request failed");
    expect(screen.queryByTestId("conversation-loading")).not.toBeInTheDocument();
    for (const el of screen.queryAllByTestId("message-list")) expect(el).not.toBeVisible();
  });

  it("keeps a live turn visible when hydration fails before any messages are resident", async () => {
    chatViewThreadMockRef.current = defaultThreadState({
      runningThreadIds: new Set(["thread-1"]),
      activeRecord: {
        ...createEmptyThreadRecord(),
        error: "Conversation refresh failed",
      },
    });

    await renderChatView();

    expect(screen.getByTestId("conversation-error-banner")).toHaveTextContent("Conversation refresh failed");
    expect(screen.getByTestId("message-list")).toBeInTheDocument();
    expect(screen.queryByTestId("conversation-error")).not.toBeInTheDocument();
  });

  it("keeps resident messages visible beside a generic hydration error", async () => {
    chatViewThreadMockRef.current = defaultThreadState({
      activeRecord: {
        ...createEmptyThreadRecord(),
        messages: [createMockMessage({ id: "resident-message", thread_id: "thread-1" })],
        error: "Conversation refresh failed",
      },
    });

    await renderChatView();

    expect(screen.getByTestId("conversation-error-banner")).toHaveTextContent("Could not refresh conversation: Conversation refresh failed");
    expect(screen.getByTestId("message-list")).toBeInTheDocument();
    expect(screen.queryByTestId("conversation-error")).not.toBeInTheDocument();
  });

  it("leaves a failed turn's error to the transcript instead of a refresh banner", async () => {
    chatViewThreadMockRef.current = defaultThreadState({
      activeRecord: {
        ...createEmptyThreadRecord(),
        messages: [createMockMessage({ id: "resident-message", thread_id: "thread-1" })],
        error: "API Error: 400 unsupported model",
        errorSource: "turn",
      },
    });

    await renderChatView();

    expect(screen.queryByTestId("conversation-error-banner")).not.toBeInTheDocument();
    expect(screen.getByTestId("message-list")).toBeInTheDocument();
  });

  it("leaves a rejected send to its toast instead of a conversation banner", async () => {
    chatViewThreadMockRef.current = defaultThreadState({
      activeRecord: {
        ...createEmptyThreadRecord(),
        messages: [createMockMessage({ id: "resident-message", thread_id: "thread-1" })],
        error: "Thread thread-1 already has an active agent session",
        errorSource: "send",
      },
    });

    await renderChatView();

    expect(screen.queryByTestId("conversation-error-banner")).not.toBeInTheDocument();
    expect(screen.queryByTestId("conversation-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("message-list")).toBeInTheDocument();
  });

  it("keeps running threads subscribed while another thread is selected", async () => {
    const thread1 = makeThread({ id: "thread-1", title: "Thread 1" });
    const thread2 = makeThread({ id: "thread-2", title: "Thread 2", status: "active" });
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: thread1.id,
      threads: [thread1, thread2],
    }));
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: thread1.id,
      runningThreadIds: new Set([thread2.id]),
    });

    const { rerender } = await renderChatView();

    await waitFor(() => {
      expect(chatViewTransportMock.subscribeThread).toHaveBeenCalledWith(thread1.id);
      expect(chatViewTransportMock.subscribeThread).toHaveBeenCalledWith(thread2.id);
    });

    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: thread1.id,
      runningThreadIds: new Set(),
    });
    await settleRerender(rerender);

    await waitFor(() => {
      expect(chatViewTransportMock.unsubscribeThread).toHaveBeenCalledWith(thread2.id);
    });
    expect(chatViewTransportMock.unsubscribeThread).not.toHaveBeenCalledWith(thread1.id);
  });

  it("retries a rejected thread subscription", async () => {
    chatViewTransportMock.subscribeThread
      .mockRejectedValueOnce(new Error("temporary subscribe failure"))
      .mockResolvedValue(undefined);

    await renderChatView();

    await waitFor(() => {
      expect(chatViewTransportMock.subscribeThread).toHaveBeenCalledTimes(2);
      expect(chatViewTransportMock.subscribeThread).toHaveBeenLastCalledWith("thread-1");
    }, { timeout: 3000 });
  });

  it("stops retrying a rejected thread subscription after the retry limit", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    chatViewTransportMock.subscribeThread.mockRejectedValue(new Error("persistent subscribe failure"));

    await renderChatView();

    // Each retry timer only requests a re-render; act flushes it, and the
    // reconcile effect then issues the next subscribe.
    for (let retry = 0; retry < 4; retry += 1) {
      await act(() => vi.advanceTimersByTimeAsync(1_600));
    }
    expect(chatViewTransportMock.subscribeThread).toHaveBeenCalledTimes(5);
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(chatViewTransportMock.subscribeThread).toHaveBeenCalledTimes(5);
  });

  it("retries a rejected thread unsubscription", async () => {
    // Kept-alive transcripts stay subscribed through their display lease, so
    // thread-1 must age out of the retained set before it unsubscribes.
    const threads = Array.from({ length: KEPT_ALIVE_THREAD_COUNT + 1 }, (_, index) =>
      makeThread({ id: `thread-${index + 1}`, title: `Thread ${index + 1}` }));
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: threads[0]!.id,
      threads,
    }));

    const { rerender } = await renderChatView();
    await waitFor(() => {
      expect(chatViewTransportMock.subscribeThread).toHaveBeenCalledWith(threads[0]!.id);
    });

    chatViewTransportMock.unsubscribeThread
      .mockRejectedValueOnce(new Error("temporary unsubscribe failure"))
      .mockResolvedValue(undefined);
    for (const thread of threads.slice(1)) {
      setupWorkspaceMock(defaultWorkspaceState({ activeThreadId: thread.id, threads }));
      chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: thread.id });
      rerender(<ChatView />);
    }

    await waitFor(() => {
      expect(chatViewTransportMock.unsubscribeThread).toHaveBeenCalledTimes(2);
      expect(chatViewTransportMock.unsubscribeThread).toHaveBeenLastCalledWith(threads[0]!.id);
    }, { timeout: 3000 });
  });

  it("replaces the full active and running thread set through the atomic transport", async () => {
    const setThreadSubscriptions = enableAtomicSubscriptionTransport();
    const thread1 = makeThread({ id: "thread-1", title: "Thread 1" });
    const thread2 = makeThread({ id: "thread-2", title: "Thread 2", status: "active" });
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: thread1.id,
      threads: [thread1, thread2],
    }));
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: thread1.id,
      runningThreadIds: new Set([thread2.id]),
    });

    const { rerender } = await renderChatView();

    await waitFor(() => {
      expect(setThreadSubscriptions).toHaveBeenCalledWith({
        threadIds: ["thread-1", "thread-2"],
        revisions: {
          "thread-1": { conversationRevision: 0, rosterRevision: 0 },
          "thread-2": { conversationRevision: 0, rosterRevision: 0 },
        },
      });
    });
    expect(chatViewTransportMock.subscribeThread).not.toHaveBeenCalled();
    expect(chatViewTransportMock.unsubscribeThread).not.toHaveBeenCalled();

    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: thread1.id });
    await settleRerender(rerender);

    await waitFor(() => {
      expect(setThreadSubscriptions).toHaveBeenCalledWith({
        threadIds: ["thread-1"],
        revisions: { "thread-1": { conversationRevision: 0, rosterRevision: 0 } },
      });
    });
    expect(setThreadSubscriptions).toHaveBeenCalledTimes(2);
  });

  it("adds and removes canonical detail leases without duplicating subscriptions", async () => {
    const setThreadSubscriptions = enableAtomicSubscriptionTransport();
    const { unmount } = await renderChatView();

    await waitFor(() => {
      expect(setThreadSubscriptions).toHaveBeenLastCalledWith({
        threadIds: ["thread-1"],
        revisions: { "thread-1": { conversationRevision: 0, rosterRevision: 0 } },
      });
    });

    setDisplayedThreadIds(["canonical-child"]);
    await waitFor(() => {
      expect(setThreadSubscriptions).toHaveBeenLastCalledWith({
        threadIds: ["thread-1", "canonical-child"],
        revisions: {
          "thread-1": { conversationRevision: 0, rosterRevision: 0 },
          "canonical-child": { conversationRevision: 0, rosterRevision: 0 },
        },
      });
    });
    const afterMount = setThreadSubscriptions.mock.calls.length;

    setDisplayedThreadIds(["canonical-child"]);
    await act(async () => {});
    expect(setThreadSubscriptions).toHaveBeenCalledTimes(afterMount);

    setDisplayedThreadIds([]);
    await waitFor(() => {
      expect(setThreadSubscriptions).toHaveBeenLastCalledWith({
        threadIds: ["thread-1"],
        revisions: { "thread-1": { conversationRevision: 0, rosterRevision: 0 } },
      });
    });
    unmount();
  });

  it("prioritizes the active thread, then canonical detail leases, within the subscription bound", async () => {
    const setThreadSubscriptions = enableAtomicSubscriptionTransport();
    const activeThreadId = "thread-active";
    const displayedThreadIds = ["canonical-z", "canonical-a"];
    setDisplayedThreadIds(displayedThreadIds);
    const runningThreadIds = new Set(
      Array.from({ length: 105 }, (_, index) => `thread-${String(index).padStart(3, "0")}`),
    );
    setupWorkspaceMock(defaultWorkspaceState({ activeThreadId, threads: [] }));
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: activeThreadId,
      runningThreadIds,
    });

    await renderChatView();

    await waitFor(() => expect(setThreadSubscriptions).toHaveBeenCalledTimes(1));
    const input = setThreadSubscriptions.mock.calls[0]?.[0] as { threadIds: string[] };
    expect(input.threadIds).toHaveLength(100);
    expect(input.threadIds.slice(0, 3)).toEqual([
      activeThreadId,
      ...displayedThreadIds,
    ]);
    expect(new Set(input.threadIds).size).toBe(100);
  });

  it("sends observed revisions without reconciling unchanged records", async () => {
    const setThreadSubscriptions = enableAtomicSubscriptionTransport();
    const runningThreadIds = new Set<string>();
    const emptyRecord = createEmptyThreadRecord();
    const firstRecord = {
      ...emptyRecord,
      canonicalAgent: {
        ...emptyRecord.canonicalAgent,
        revision: { conversationRevision: 4, rosterRevision: 2 },
      },
    };
    setupWorkspaceMock(defaultWorkspaceState({ activeThreadId: "thread-1" }));
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: "thread-1",
      runningThreadIds,
      activeRecord: firstRecord,
      records: new Map([["thread-1", firstRecord]]),
    });
    const { rerender } = await renderChatView();

    await waitFor(() => {
      expect(setThreadSubscriptions).toHaveBeenCalledWith({
        threadIds: ["thread-1"],
        revisions: { "thread-1": { conversationRevision: 4, rosterRevision: 2 } },
      });
    });

    const secondRecord = { ...firstRecord };
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: "thread-1",
      runningThreadIds,
      activeRecord: secondRecord,
      records: new Map([["thread-1", secondRecord]]),
    });
    await settleRerender(rerender);

    expect(setThreadSubscriptions).toHaveBeenCalledTimes(1);
  });

  it("sends owner revisions and progress positions under the child subscription target", async () => {
    const setThreadSubscriptions = enableAtomicSubscriptionTransport();
    const emptyRecord = createEmptyThreadRecord();
    const record = { ...emptyRecord, canonicalAgent: { ...emptyRecord.canonicalAgent, ownerThreadId: "parent-thread",
      revision: { conversationRevision: 14, rosterRevision: 3 },
      progress: { epoch: "parent-epoch", acceptedThrough: 40, savedThrough: 30, retained: [] },
    } };
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: "thread-1", activeRecord: record,
      records: new Map([["thread-1", record]]) });
    await renderChatView();
    await waitFor(() => expect(setThreadSubscriptions).toHaveBeenCalledExactlyOnceWith({
      threadIds: ["thread-1"], revisions: { "thread-1": { conversationRevision: 14, rosterRevision: 3 } },
      progressCursors: { "thread-1": { epoch: "parent-epoch", sequence: 40, ownerThreadId: "parent-thread" } },
    }));
  });

  it.each([
    { shownAfter: 40, liveShown: true },
    { shownAfter: 39, liveShown: false },
  ])("tells the server about live text shown after its cursor ($shownAfter -> $liveShown)", async ({ shownAfter, liveShown }) => {
    const setThreadSubscriptions = enableAtomicSubscriptionTransport();
    onTestFinished(() => shownLiveFrames.reset());
    shownLiveFrames.remember({ phase: "live", threadId: "thread-1", epoch: "runtime-epoch", after: shownAfter, liveSequence: 1, events: [] });
    const emptyRecord = createEmptyThreadRecord();
    const record = { ...emptyRecord, canonicalAgent: { ...emptyRecord.canonicalAgent,
      revision: { conversationRevision: 14, rosterRevision: 3 },
      progress: { epoch: "runtime-epoch", acceptedThrough: 40, savedThrough: 40, retained: [] },
    } };
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: "thread-1", activeRecord: record,
      records: new Map([["thread-1", record]]) });
    await renderChatView();
    await waitFor(() => expect(setThreadSubscriptions).toHaveBeenCalledExactlyOnceWith({
      threadIds: ["thread-1"], revisions: { "thread-1": { conversationRevision: 14, rosterRevision: 3 } },
      progressCursors: { "thread-1": { epoch: "runtime-epoch", sequence: 40, ...(liveShown ? { liveShown: true } : {}) } },
    }));
  });

  it("installs a canonical reconnect snapshot before it refreshes the visible conversation", async () => {
    const record = createEmptyThreadRecord();
    const recovery = {
      phase: "recovery" as const,
      threadId: "thread-1",
      epoch: "runtime-1", acceptedThrough: 0, savedThrough: 0, retained: [], loss: "none" as const,
      durable: { mode: "snapshot" as const, threadId: "thread-1", snapshot: {
        revision: { conversationRevision: 2, rosterRevision: 0 },
        state: record.canonicalAgent.state,
      } },
    };
    const setThreadSubscriptions = vi.fn().mockResolvedValue({
      canonicalRecoveries: [recovery],
    });
    Object.defineProperty(chatViewTransportMock, "setThreadSubscriptions", {
      configurable: true,
      writable: true,
      value: setThreadSubscriptions,
    });
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: "thread-1",
      activeRecord: record,
      records: new Map([["thread-1", record]]),
    });

    await renderChatView();

    await waitFor(() => {
      expect(chatViewApplyCanonicalRecoveriesMock).toHaveBeenCalledWith([recovery]);
      expect(chatViewResidencyMock.refresh).toHaveBeenCalledWith("thread-1", expect.any(Array));
    });
    expect(chatViewApplyCanonicalRecoveriesMock.mock.invocationCallOrder[0])
      .toBeLessThan(chatViewResidencyMock.refresh.mock.invocationCallOrder[0]!);
  });

  it("does not record telemetry for an already-applied empty atomic subscription set", async () => {
    enableAtomicSubscriptionTransport();
    setupWorkspaceMock(defaultWorkspaceState({ activeThreadId: null, threads: [] }));
    chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: null });

    await renderChatView();

    expect(getThreadSwitchTelemetryCounters().subscriptionsSkipped).toBe(0);
  });

  it("keeps the active thread first while bounding running subscriptions", async () => {
    const setThreadSubscriptions = enableAtomicSubscriptionTransport();
    const activeThreadId = "thread-active";
    const runningThreadIds = new Set(
      Array.from({ length: 105 }, (_, index) => `thread-${String(index).padStart(3, "0")}`),
    );
    setupWorkspaceMock(defaultWorkspaceState({ activeThreadId, threads: [] }));
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: activeThreadId,
      runningThreadIds,
    });
    await renderChatView();

    await waitFor(() => expect(setThreadSubscriptions).toHaveBeenCalledTimes(1));
    const input = setThreadSubscriptions.mock.calls[0]?.[0] as { threadIds: string[] };
    expect(input.threadIds).toHaveLength(100);
    expect(input.threadIds[0]).toBe(activeThreadId);
  });

  it("coalesces repeated reconciliation while an atomic request is pending", async () => {
    const requestResolvers: Array<() => void> = [];
    const setThreadSubscriptions = vi.fn(() => new Promise<void>((resolve) => {
      requestResolvers.push(resolve);
    }));
    Object.defineProperty(chatViewTransportMock, "setThreadSubscriptions", {
      configurable: true,
      writable: true,
      value: setThreadSubscriptions,
    });
    const { rerender } = await renderChatView();

    await waitFor(() => {
      expect(setThreadSubscriptions).toHaveBeenCalledTimes(1);
    });

    chatViewThreadMockRef.current = defaultThreadState();
    await settleRerender(rerender);
    chatViewThreadMockRef.current = defaultThreadState();
    await settleRerender(rerender);

    expect(setThreadSubscriptions).toHaveBeenCalledTimes(1);
    requestResolvers[0]?.();
    await waitFor(() => expect(setThreadSubscriptions).toHaveBeenCalledTimes(1));
  });

  it("serializes atomic target replacements and reconciles after the prior write settles", async () => {
    const requests: Array<{
      input: { threadIds: string[] };
      resolve: () => void;
    }> = [];
    let serverThreadIds: string[] = [];
    const setThreadSubscriptions = vi.fn((input: { threadIds: string[] }) => new Promise<void>((resolve) => {
      requests.push({ input, resolve: () => {
        serverThreadIds = [...input.threadIds];
        resolve();
      } });
    }));
    Object.defineProperty(chatViewTransportMock, "setThreadSubscriptions", {
      configurable: true,
      writable: true,
      value: setThreadSubscriptions,
    });
    const { rerender } = await renderChatView();

    await waitFor(() => expect(setThreadSubscriptions).toHaveBeenCalledTimes(1));
    expect(requests[0]?.input).toEqual({
      threadIds: ["thread-1"],
      revisions: { "thread-1": { conversationRevision: 0, rosterRevision: 0 } },
    });

    setupWorkspaceMock({ ...defaultWorkspaceState(), activeThreadId: "thread-2", threads: [makeThread({ id: "thread-2" })] });
    await settleRerender(rerender);

    await act(async () => {});
    expect(setThreadSubscriptions).toHaveBeenCalledTimes(1);

    // The outgoing transcript stays subscribed through its kept-alive lease.
    requests[0]?.resolve();
    await waitFor(() => {
      for (const request of requests) request.resolve();
      expect(serverThreadIds).toEqual(["thread-2", "thread-1"]);
    });
  });

  it("clears a pending atomic set on unmount without retrying after it settles", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const requests: Array<{ resolve: () => void }> = [];
    const setThreadSubscriptions = vi.fn(() => new Promise<void>((resolve) => {
      requests.push({ resolve });
    }));
    Object.defineProperty(chatViewTransportMock, "setThreadSubscriptions", {
      configurable: true,
      writable: true,
      value: setThreadSubscriptions,
    });
    const { rerender, unmount } = await renderChatView();

    await waitFor(() => expect(setThreadSubscriptions).toHaveBeenCalledWith({
      threadIds: ["thread-1"],
      revisions: { "thread-1": { conversationRevision: 0, rosterRevision: 0 } },
    }));

    setupWorkspaceMock({ ...defaultWorkspaceState(), activeThreadId: null, threads: [] });
    await settleRerender(rerender);
    unmount();

    expect(setThreadSubscriptions).toHaveBeenCalledWith({ threadIds: [] });
    expect(setThreadSubscriptions).toHaveBeenCalledTimes(2);

    requests[0]?.resolve();
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(setThreadSubscriptions).toHaveBeenCalledTimes(2);
  });

  it("ignores stale atomic recovery responses before mutating canonical or residency state", async () => {
    const requests: Array<(result: { canonicalRecoveries: unknown[] }) => void> = [];
    const setThreadSubscriptions = vi.fn(
      () => new Promise<{ canonicalRecoveries: unknown[] }>((resolve) => {
        requests.push(resolve);
      }),
    );
    Object.defineProperty(chatViewTransportMock, "setThreadSubscriptions", {
      configurable: true,
      writable: true,
      value: setThreadSubscriptions,
    });
    const { rerender } = await renderChatView();

    await waitFor(() => expect(setThreadSubscriptions).toHaveBeenCalledTimes(1));
    chatViewConnectionStatusRef.current = "reconnecting";
    await settleRerender(rerender);
    requests[0]?.({ canonicalRecoveries: [deltaRecovery("thread-1")] });
    await act(async () => {});

    expect(chatViewThreadStoreSetStateMock).not.toHaveBeenCalled();
    expect(chatViewApplyCanonicalRecoveriesMock).not.toHaveBeenCalled();
    expect(chatViewResidencyMock.invalidateConversation).not.toHaveBeenCalled();
    expect(chatViewResidencyMock.refresh).not.toHaveBeenCalled();
  });

  it("swallows rejected atomic recovery refreshes", async () => {
    const setThreadSubscriptions = vi.fn().mockResolvedValue({
      canonicalRecoveries: [deltaRecovery("thread-1")],
    });
    Object.defineProperty(chatViewTransportMock, "setThreadSubscriptions", {
      configurable: true,
      writable: true,
      value: setThreadSubscriptions,
    });
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: "thread-1",
      runningThreadIds: new Set(["thread-1"]),
    });
    chatViewResidencyMock.refresh.mockRejectedValueOnce(new Error("refresh failed"));

    await renderChatView();

    await waitFor(() => {
      expect(chatViewResidencyMock.refresh).toHaveBeenCalledWith(
        "thread-1",
        expect.any(Array),
      );
    });
  });

  it("ignores same-epoch stale atomic recovery responses after the target changes", async () => {
    const requests: Array<(result: { canonicalRecoveries: unknown[] }) => void> = [];
    const setThreadSubscriptions = vi.fn(
      () => new Promise<{ canonicalRecoveries: unknown[] }>((resolve) => {
        requests.push(resolve);
      }),
    );
    Object.defineProperty(chatViewTransportMock, "setThreadSubscriptions", {
      configurable: true,
      writable: true,
      value: setThreadSubscriptions,
    });
    const thread1 = makeThread({ id: "thread-1", title: "Thread 1" });
    const thread2 = makeThread({ id: "thread-2", title: "Thread 2", status: "active" });
    const record = createEmptyThreadRecord();
    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: thread1.id,
      threads: [thread1, thread2],
    }));
    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: thread1.id,
      activeRecord: record,
      records: new Map([[thread1.id, record]]),
    });
    const { rerender } = await renderChatView();

    await waitFor(() => expect(setThreadSubscriptions).toHaveBeenCalledTimes(1));

    chatViewThreadMockRef.current = defaultThreadState({
      currentThreadId: thread1.id,
      runningThreadIds: new Set([thread2.id]),
      activeRecord: record,
      records: new Map([[thread1.id, record]]),
    });
    await settleRerender(rerender);
    expect(setThreadSubscriptions).toHaveBeenCalledTimes(1);

    requests[0]?.({ canonicalRecoveries: [deltaRecovery(thread1.id)] });
    await act(async () => {});

    expect(chatViewThreadStoreSetStateMock).not.toHaveBeenCalled();
    expect(chatViewApplyCanonicalRecoveriesMock).not.toHaveBeenCalled();
    expect(chatViewResidencyMock.invalidateConversation).not.toHaveBeenCalled();
    expect(chatViewResidencyMock.refresh).not.toHaveBeenCalled();
    await waitFor(() => expect(setThreadSubscriptions).toHaveBeenCalledTimes(2));

    requests[1]?.({ canonicalRecoveries: [] });
    await act(async () => {});
    expect(setThreadSubscriptions).toHaveBeenCalledTimes(2);
  });

  it("reconciles a newer atomic target after an older response and failed replacement", async () => {
    const requests: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    const setThreadSubscriptions = vi.fn(() => new Promise<void>((resolve, reject) => {
      requests.push({ resolve, reject });
    }));
    Object.defineProperty(chatViewTransportMock, "setThreadSubscriptions", {
      configurable: true,
      writable: true,
      value: setThreadSubscriptions,
    });
    const thread2 = makeThread({ id: "thread-2", title: "Thread 2", status: "active" });
    const { rerender } = await renderChatView();

    await waitFor(() => expect(setThreadSubscriptions).toHaveBeenCalledTimes(1));

    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: "thread-1",
      threads: [makeThread(), thread2],
    }));
    chatViewThreadMockRef.current = defaultThreadState({
      runningThreadIds: new Set([thread2.id]),
    });
    await settleRerender(rerender);

    expect(setThreadSubscriptions).toHaveBeenCalledTimes(1);

    requests[0]?.resolve();
    await waitFor(() => {
      expect(setThreadSubscriptions).toHaveBeenCalledTimes(2);
      expect(setThreadSubscriptions).toHaveBeenNthCalledWith(2, {
        threadIds: ["thread-1", "thread-2"],
        revisions: {
          "thread-1": { conversationRevision: 0, rosterRevision: 0 },
          "thread-2": { conversationRevision: 0, rosterRevision: 0 },
        },
      });
    });
    requests[1]?.reject(new Error("temporary atomic subscribe failure"));

    await waitFor(() => {
      expect(setThreadSubscriptions).toHaveBeenCalledTimes(3);
      expect(setThreadSubscriptions).toHaveBeenNthCalledWith(3, {
        threadIds: ["thread-1", "thread-2"],
        revisions: {
          "thread-1": { conversationRevision: 0, rosterRevision: 0 },
          "thread-2": { conversationRevision: 0, rosterRevision: 0 },
        },
      });
    }, { timeout: 3000 });
  });

  it("retries a failed atomic replacement at the caller boundary", async () => {
    const setThreadSubscriptions = enableAtomicSubscriptionTransport();
    setThreadSubscriptions
      .mockRejectedValueOnce(new Error("temporary atomic subscribe failure"))
      .mockResolvedValue(undefined);

    await renderChatView();

    await waitFor(() => {
      expect(setThreadSubscriptions).toHaveBeenCalledTimes(2);
      const expected = {
        threadIds: ["thread-1"],
        revisions: { "thread-1": { conversationRevision: 0, rosterRevision: 0 } },
      };
      expect(setThreadSubscriptions).toHaveBeenNthCalledWith(1, expected);
      expect(setThreadSubscriptions).toHaveBeenNthCalledWith(2, expected);
    }, { timeout: 3000 });
  });

  it("does not let stale atomic failures consume the current target retry budget", async () => {
    const requests: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    const setThreadSubscriptions = vi.fn(() => new Promise<void>((resolve, reject) => {
      requests.push({ resolve, reject });
    }));
    Object.defineProperty(chatViewTransportMock, "setThreadSubscriptions", {
      configurable: true,
      writable: true,
      value: setThreadSubscriptions,
    });
    const thread2 = makeThread({ id: "thread-2", title: "Thread 2", status: "active" });
    const thread3 = makeThread({ id: "thread-3", title: "Thread 3", status: "active" });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { rerender } = await renderChatView();

    await waitFor(() => expect(setThreadSubscriptions).toHaveBeenCalledTimes(1));

    setupWorkspaceMock(defaultWorkspaceState({
      activeThreadId: "thread-1",
      threads: [makeThread(), thread2, thread3],
    }));
    chatViewThreadMockRef.current = defaultThreadState({
      runningThreadIds: new Set([thread2.id]),
    });
    await settleRerender(rerender);
    expect(setThreadSubscriptions).toHaveBeenCalledTimes(1);

    chatViewThreadMockRef.current = defaultThreadState({
      runningThreadIds: new Set([thread3.id]),
    });
    await settleRerender(rerender);
    expect(setThreadSubscriptions).toHaveBeenCalledTimes(1);

    requests[0]?.reject(new Error("stale D1 failure"));
    await waitFor(() => expect(setThreadSubscriptions).toHaveBeenCalledTimes(2));
    requests[1]?.reject(new Error("stale D2 failure"));
    await waitFor(() => expect(setThreadSubscriptions).toHaveBeenCalledTimes(3));
    requests[2]?.reject(new Error("current D3 failure"));

    for (let requestIndex = 3; requestIndex < 6; requestIndex += 1) {
      await act(() => vi.advanceTimersByTimeAsync(1_600));
      expect(setThreadSubscriptions).toHaveBeenCalledTimes(requestIndex + 1);
      requests[requestIndex]?.reject(new Error(`current retry ${requestIndex - 2} failure`));
    }

    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(setThreadSubscriptions).toHaveBeenCalledTimes(6);
  });

  it("reconciles the complete atomic set after reconnecting", async () => {
    const setThreadSubscriptions = enableAtomicSubscriptionTransport();
    const { rerender } = await renderChatView();

    await waitFor(() => {
      expect(setThreadSubscriptions).toHaveBeenCalledTimes(1);
      expect(setThreadSubscriptions).toHaveBeenLastCalledWith({
        threadIds: ["thread-1"],
        revisions: { "thread-1": { conversationRevision: 0, rosterRevision: 0 } },
      });
    });

    chatViewConnectionStatusRef.current = "reconnecting";
    await settleRerender(rerender);
    expect(setThreadSubscriptions).toHaveBeenCalledTimes(1);

    chatViewConnectionStatusRef.current = "connected";
    await settleRerender(rerender);

    await waitFor(() => {
      expect(setThreadSubscriptions).toHaveBeenCalledTimes(2);
      expect(setThreadSubscriptions).toHaveBeenLastCalledWith({
        threadIds: ["thread-1"],
        revisions: { "thread-1": { conversationRevision: 0, rosterRevision: 0 } },
      });
    });
  });

  describe("new-thread canvas without a chosen project", () => {
    function setupNewThreadCanvas(overrides: Record<string, unknown>) {
      setupWorkspaceMock({ ...defaultWorkspaceState(), activeWorkspaceId: null, activeThreadId: null, threads: [], ...overrides });
      chatViewThreadMockRef.current = defaultThreadState({ currentThreadId: null });
    }

    it("starts a first run with no projects on the No project heading", async () => {
      setupNewThreadCanvas({ workspaces: [] });

      await renderChatView();

      expect(screen.getByRole("heading", { level: 1 })).toHaveAccessibleName("What should we work on?");
      expect(screen.getByTestId("new-thread-project-slot")).toHaveTextContent("No project");
    });

    it("keeps asking for a project before the workspace list has loaded", async () => {
      setupNewThreadCanvas({ workspaces: [], workspacesLoaded: false });

      await renderChatView();

      expect(screen.getByRole("heading", { level: 1 })).toHaveAccessibleName("What should we build in a project?");
    });

    it("keeps asking for a project when projects exist but none is chosen", async () => {
      setupNewThreadCanvas({ workspaces: [createMockWorkspace({ id: "ws-1" })] });

      await renderChatView();

      expect(screen.getByRole("heading", { level: 1 })).toHaveAccessibleName("What should we build in a project?");
    });

    it("keeps a hidden No project workspace out of the composer and the Overview scope after a failed send", async () => {
      const hidden = createMockWorkspace({ id: "ws-hidden", name: "No project", kind: "no_project", is_git_repo: false });
      setupNewThreadCanvas({ workspaces: [createMockWorkspace({ id: "ws-1" }), hidden], activeWorkspaceId: hidden.id });

      await renderChatView();

      expect(screen.getByRole("heading", { level: 1 })).toHaveAccessibleName("What should we work on?");
      expect(screen.getByTestId("composer")).toHaveAttribute("data-no-project", "true");
      expect(screen.getByTestId("composer")).toHaveAttribute("data-workspace", "");
    });

    it("does not treat a hidden No project row as a project when deciding it is a first run", async () => {
      setupNewThreadCanvas({ workspaces: [createMockWorkspace({ id: "ws-hidden", kind: "no_project", is_git_repo: false })] });

      await renderChatView();

      expect(screen.getByRole("heading", { level: 1 })).toHaveAccessibleName("What should we work on?");
    });

    it("offers no new thread in a project a development tool owns, such as Replays", async () => {
      const replays = createMockWorkspace({ id: "ws-replays", name: "Replays" });
      useDevThreadTools.setState({ projects: new Set([replays.id]) });
      try {
        setupNewThreadCanvas({ workspaces: [replays], activeWorkspaceId: replays.id });

        await renderChatView();

        expect(screen.getByText("No thread open")).toBeInTheDocument();
        expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
        expect(screen.queryByTestId("composer")).toBeNull();
      } finally {
        act(() => useDevThreadTools.setState({ projects: new Set() }));
      }
    });
  });

  it("does not resolve transport while unmounting without subscriptions", async () => {
    chatViewConnectionStatusRef.current = "reconnecting";
    setupWorkspaceMock({ ...defaultWorkspaceState(), activeThreadId: null, threads: [] });
    chatViewThreadMockRef.current = defaultThreadState();

    const { unmount } = await renderChatView();
    unmount();

    expect(chatViewGetTransportMock).not.toHaveBeenCalled();
  });
});
