import { createMockMessage, createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import { render, act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createAgentModelState, type AgentItem, type AgentTurn } from "@mcode/contracts/compat/agent-model";
import { type Message } from "@mcode/contracts/models/message";
import { type SelectedTextComment } from "@mcode/contracts/models/selected-text-comment";
import { JUMP_TO_LATEST_CLEARANCE } from "../MessageListOverlays";

const loadOlderMessagesSpy = vi.fn();
const loadNewerMessagesSpy = vi.fn();
const loadNarrativeForMessageSpy = vi.fn();

class LayoutObserver implements ResizeObserver {
  static instances: LayoutObserver[] = [];
  readonly observed = new Set<Element>();
  constructor(private readonly callback: ResizeObserverCallback) { LayoutObserver.instances.push(this); }
  observe(element: Element): void { this.observed.add(element); }
  unobserve(element: Element): void { this.observed.delete(element); }
  disconnect(): void { this.observed.clear(); }
  static resize(element: Element, height: number): void {
    const size = [{ blockSize: height, inlineSize: 1000 }];
    const entry: ResizeObserverEntry = {
      target: element, borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size,
      contentRect: new DOMRect(0, 0, 1000, height),
    };
    for (const observer of this.instances) {
      if (observer.observed.has(element)) observer.callback([entry], observer);
    }
  }
}

// Minimal store mocks; control `loading` and `activeThreadId` between renders.
let loadingValue = false;
let activeThreadIdValue = "thread-A";
let currentThreadIdValue = "thread-A";
let messagesValue: {
  id: string;
  sequence: number;
  thread_id?: string;
  role?: "user" | "assistant";
  content?: string;
  eligible?: boolean;
}[] = [{ id: "m1", sequence: 1 }];
let hasMoreMessagesValue = false;
let hasNewerMessagesValue = false;
let runningThreadIdsValue = new Set<string>();
let recordOverridesByThread: Record<string, Record<string, unknown>> = {};
let workspaceRowsValue: { workspaces: unknown[]; threads: unknown[] } = { workspaces: [], threads: [] };
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function buildMockRecord(threadId = currentThreadIdValue) {
  return {
    canonicalAgent: {
      state: {
        threads: {},
        turns: {},
        items: {},
        collaborationActions: {},
        appliedEventIds: {},
        acceptedInputEventIds: {},
        lastAcceptedSequenceByExecution: {},
      },
      revision: { conversationRevision: 0, rosterRevision: 0 },
      recoveryRequired: false,
    },
    messages: messagesValue,
    loading: loadingValue,
    streamingPreview: "",
    streaming: "",
    toolCalls: [],
    persistedToolCallCounts: {},
    persistedFilesChanged: {},
    latestTurnWithChanges: null,
    hasMoreMessages: hasMoreMessagesValue,
    hasNewerMessages: hasNewerMessagesValue,
    isLoadingMore: false,
    isLoadingNewer: false,
    permissions: [],
    hooks: [],
    thoughtSegments: [],
    currentTurnMessageId: "",
    currentTurnResponseKey: "",
    assistantResponseKeys: {},
    narrativeByMessage: {},
    agentStartTime: undefined,
    ...recordOverridesByThread[threadId],
  };
}

function canonicalChildState(content: string, status: "Running" | "Completed") {
  const threadId = "child-thread";
  const turnId = "child-turn";
  const timestamp = "2026-09-06T00:00:00.000Z";
  const answer: Message = createMockMessage({
    id: "child-answer",
    thread_id: threadId,
    role: "assistant",
    content,
    timestamp,
    sequence: 1,
  });
  const turn: AgentTurn = {
    id: turnId,
    threadId,
    status,
    trigger: { kind: "child", sourceThreadId: "parent-thread", sourceTurnId: "parent-turn" },
    permissionMode: "full",
    approvalReviewMode: "manual",
    approvalReviewReason: "manual-requested", attemptOf: null,
    providerIdentities: [],
    startedAt: timestamp, providerStartedAt: null, ending: null,
    endedAt: status === "Completed" ? timestamp : null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const item: AgentItem = {
    id: "child-answer-item",
    threadId,
    turnId,
    kind: "message",
    providerIdentities: [],
    payload: { projection: "message", message: answer },
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const state = createAgentModelState();
  state.turns[turnId] = turn;
  state.items[item.id] = item;
  return state;
}

vi.mock("@/stores/threadStore", () => {
  const state = () => ({
    records: new Map([
      ["thread-A", buildMockRecord("thread-A")],
      ["thread-B", buildMockRecord("thread-B")],
    ]),
    currentThreadId: currentThreadIdValue,
    runningThreadIds: runningThreadIdsValue,
    pendingStopCounts: {},
    loadOlderMessages: loadOlderMessagesSpy,
    loadNewerMessages: loadNewerMessagesSpy,
    loadNarrativeForMessage: loadNarrativeForMessageSpy,
    isNarrativeLoaded: () => false,
  });
  return { useThreadStore: Object.assign(vi.fn((selector: (s: unknown) => unknown) => selector(state())), { getState: state }) };
});

vi.mock("@/stores/thread-selectors", () => ({
  useThreadRecord: vi.fn((threadId: string, selector: (r: ReturnType<typeof buildMockRecord>) => unknown) =>
    selector(buildMockRecord(threadId)),
  ),
}));

vi.mock("@/features/projects/state/workspaceStore", () => ({
  useWorkspaceStore: vi.fn((selector: (s: unknown) => unknown) =>
    selector({ activeThreadId: activeThreadIdValue, ...workspaceRowsValue }),
  ),
}));

// Stub heavy children.
vi.mock("../MessageBubble", async (importOriginal) => ({
  ...await importOriginal<typeof import("../MessageBubble")>(),
  MessageBubble: ({ message }: { message: {
    id: string;
    content: string;
    role?: "user" | "assistant";
    thread_id?: string;
    eligible?: boolean;
  } }) => (
    <div
      data-message-id={message.id}
      data-message-role={message.role ?? "assistant"}
      data-thread-id={message.thread_id ?? "thread-A"}
    >
      <div
        data-selected-text-content
        data-selected-text-eligible={message.eligible === false ? "false" : "true"}
      >
        {message.content}
      </div>
    </div>
  ),
}));
vi.mock("@/features/conversation/turn/TurnChangesBar", () => ({
  TurnChangesBar: ({ filesChanged }: { filesChanged: string[] }) => (
    <div data-testid="turn-changes-bar">{filesChanged.join(",")}</div>
  ),
}));
vi.mock("@/components/chat/HookActivitySection", () => ({ HookActivitySection: () => null }));

import { MessageList, type SelectedTextCommentSourceNavigationRequest } from "../MessageList";
import { VirtualViewport } from "@/components/ui/virtual-viewport";
import { useMessageRevealStore } from "../message-reveal-store";
import { useToastStore } from "@/stores/toastStore";
import {
  recallScrollPosition,
  recallScrollTop,
  clearScrollMemory,
} from "@/components/chat/scrollPositionMemory";

const rangeClientRectsDescriptor = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
const rangeBoundingRectDescriptor = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");

function mockSelectedTextViewport(container: HTMLElement): HTMLDivElement {
  const viewport = container.querySelector(".overflow-y-auto") as HTMLDivElement;
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1_000, 800));
  return viewport;
}

beforeEach(() => {
  LayoutObserver.instances = [];
  vi.stubGlobal("ResizeObserver", LayoutObserver);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
  loadOlderMessagesSpy.mockClear();
  loadNewerMessagesSpy.mockClear();
  loadNarrativeForMessageSpy.mockClear();
  loadingValue = false;
  activeThreadIdValue = "thread-A";
  messagesValue = [{ id: "m1", sequence: 1 }];
  hasMoreMessagesValue = false;
  hasNewerMessagesValue = false;
  currentThreadIdValue = "thread-A";
  runningThreadIdsValue = new Set();
  recordOverridesByThread = {};
  workspaceRowsValue = { workspaces: [], threads: [] };
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return Number.parseFloat(this.firstElementChild instanceof HTMLElement ? this.firstElementChild.style.height : "0") || 800;
  });
  clearScrollMemory();
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [new DOMRect(120, 160, 96, 20)],
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(120, 160, 96, 20),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.getSelection()?.removeAllRanges();
  if (rangeClientRectsDescriptor) Object.defineProperty(Range.prototype, "getClientRects", rangeClientRectsDescriptor);
  else Reflect.deleteProperty(Range.prototype, "getClientRects");
  if (rangeBoundingRectDescriptor) Object.defineProperty(Range.prototype, "getBoundingClientRect", rangeBoundingRectDescriptor);
  else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

describe("MessageList thread switch", () => {
  it("hydrates a mounted assistant from its owning thread", async () => {
    activeThreadIdValue = "thread-A";
    currentThreadIdValue = "thread-A";
    messagesValue = [{
      id: "child-answer",
      sequence: 1,
      thread_id: "thread-B",
      role: "assistant",
      content: "Child result",
    }];

    render(<MessageList displayThreadId="thread-B" />);

    await waitFor(() => {
      expect(loadNarrativeForMessageSpy).toHaveBeenCalledWith("child-answer", "thread-B");
    });
  });

  it("renders growing canonical child text in one bubble that settles in place", () => {
    const completedResponseId = "child-answer";
    const sharedResponseId = "canonical-turn-response:child-turn";
    activeThreadIdValue = "parent-thread";
    currentThreadIdValue = "parent-thread";
    messagesValue = [];
    recordOverridesByThread["child-thread"] = {
      messages: [],
      runtimePhase: "idle",
      canonicalAgent: {
        state: canonicalChildState("First chunk", "Running"),
        revision: { conversationRevision: 1, rosterRevision: 0 },
        recoveryRequired: false,
      },
    };

    const { rerender } = render(<MessageList displayThreadId="child-thread" />);
    expect(screen.getAllByText("First chunk")).toHaveLength(1);
    expect(document.querySelectorAll(`[data-message-id="${sharedResponseId}"]`)).toHaveLength(0);
    // The running answer is its response bubble from the first chunk, so completing it changes no element.
    const bubble = document.querySelector('[data-message-role="assistant"]');
    expect(document.querySelectorAll('[data-message-role="assistant"]')).toHaveLength(1);

    recordOverridesByThread["child-thread"] = {
      messages: [],
      runtimePhase: "idle",
      canonicalAgent: {
        state: canonicalChildState("First chunk, second chunk", "Running"),
        revision: { conversationRevision: 2, rosterRevision: 0 },
        recoveryRequired: false,
      },
    };
    rerender(<MessageList displayThreadId="child-thread" />);
    expect(screen.getAllByText("First chunk, second chunk")).toHaveLength(1);
    expect(document.querySelectorAll(`[data-message-id="${sharedResponseId}"]`)).toHaveLength(0);
    expect(document.querySelector('[data-message-role="assistant"]')).toBe(bubble);
    expect(document.querySelectorAll('[data-message-role="assistant"]')).toHaveLength(1);

    recordOverridesByThread["child-thread"] = {
      messages: [],
      runtimePhase: "idle",
      canonicalAgent: {
        state: canonicalChildState("First chunk, second chunk", "Completed"),
        revision: { conversationRevision: 3, rosterRevision: 0 },
        recoveryRequired: false,
      },
    };
    rerender(<MessageList displayThreadId="child-thread" />);
    expect(screen.getByText("First chunk, second chunk")).toBeInTheDocument();
    expect(document.querySelectorAll(`[data-message-id="${sharedResponseId}"]`)).toHaveLength(0);
    expect(document.querySelectorAll(`[data-message-id="${completedResponseId}"]`)).toHaveLength(1);
    expect(document.querySelector('[data-message-role="assistant"]')).toBe(bubble);
    expect(document.querySelectorAll('[data-message-role="assistant"]')).toHaveLength(1);
  });

  it("loads and scrolls a virtualized source before it reconstructs the saved range", async () => {
    messagesValue = [{ id: "m1", sequence: 2, thread_id: "thread-A", role: "assistant", content: "Current message" }];
    hasMoreMessagesValue = true;
    // A tall viewport keeps the viewport-fill effect out of this scenario.
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(5000);
    const comment: SelectedTextComment = {
      id: "11111111-1111-4111-8111-111111111111",
      displayNumber: 1,
      source: {
        threadId: "thread-A",
        messageId: "m2",
        sourceRole: "assistant",
        start: 0,
        end: 14,
        quote: "Virtual source",
      },
      note: "Saved note",
      mentions: [],
    };
    const onSelectedTextCommentSourceOpened = vi.fn();
    loadOlderMessagesSpy.mockImplementationOnce(async () => {
      messagesValue = [
        { id: "m2", sequence: 1, thread_id: "thread-A", role: "assistant", content: "Virtual source" },
        { id: "m1", sequence: 2, thread_id: "thread-A", role: "assistant", content: "Current message" },
      ];
      // More pages can remain after the target page loads. The navigation
      // effect must react to the newly resident source, not pagination state.
      hasMoreMessagesValue = true;
    });
    const request = { id: 1, comment };
    const props = {
      selectedTextCommentSourceNavigation: request,
      onSelectedTextCommentSourceOpened,
    };
    const { container, rerender } = render(<MessageList {...props} />);
    mockSelectedTextViewport(container);

    await waitFor(() => expect(loadOlderMessagesSpy).toHaveBeenCalledWith("thread-A"));
    rerender(<MessageList {...props} />);
    await waitFor(() => expect(onSelectedTextCommentSourceOpened).toHaveBeenCalledWith(request));
  });

  it("pages older history until a revealed message is resident, then consumes the reveal", async () => {
    messagesValue = [{ id: "m1", sequence: 2, thread_id: "thread-A", role: "assistant", content: "Current message" }];
    hasMoreMessagesValue = true;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(5000);
    loadOlderMessagesSpy.mockImplementation(async () => {
      messagesValue = [
        { id: "m2", sequence: 1, thread_id: "thread-A", role: "assistant", content: "Subagent reply" },
        { id: "m1", sequence: 2, thread_id: "thread-A", role: "assistant", content: "Current message" },
      ];
      return "loaded";
    });
    useMessageRevealStore.setState({ request: { threadId: "thread-A", messageId: "m2" } });
    const { rerender } = render(<MessageList />);

    await waitFor(() => expect(loadOlderMessagesSpy).toHaveBeenCalledWith("thread-A"));
    expect(useMessageRevealStore.getState().request).toEqual({ threadId: "thread-A", messageId: "m2" });
    rerender(<MessageList />);
    await waitFor(() => expect(useMessageRevealStore.getState().request).toBeNull());
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it("keeps paging toward a reveal when each page renders before its load settles", async () => {
    messagesValue = [{ id: "page-0", sequence: 100, thread_id: "thread-A", role: "assistant", content: "Page 0" }];
    hasMoreMessagesValue = true;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(5000);
    let page = 0;
    let rerenderList: (() => void) | null = null;
    // The real store publishes a page and clears its loading flag before the load promise resolves.
    loadOlderMessagesSpy.mockImplementation(async () => {
      await Promise.resolve();
      page += 1;
      messagesValue = [
        { id: `page-${page}`, sequence: 100 - page, thread_id: "thread-A", role: "assistant", content: `Page ${page}` },
        ...messagesValue,
      ];
      act(() => rerenderList?.());
      return "loaded";
    });
    useMessageRevealStore.setState({ request: { threadId: "thread-A", messageId: "page-2" } });
    const { rerender } = render(<MessageList />);
    rerenderList = () => rerender(<MessageList />);

    await waitFor(() => expect(useMessageRevealStore.getState().request).toBeNull());
    expect(loadOlderMessagesSpy).toHaveBeenCalledTimes(2);
  });

  it("keeps a reveal when another history load owns the page", async () => {
    useToastStore.setState({ toasts: [] });
    messagesValue = [{ id: "m1", sequence: 2, thread_id: "thread-A", role: "assistant", content: "Current message" }];
    hasMoreMessagesValue = true;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(5000);
    let rerenderList: (() => void) | null = null;
    loadOlderMessagesSpy.mockImplementationOnce(async () => {
      // The viewport-fill load already holds this page, and the store publishes its loading flag.
      await Promise.resolve();
      recordOverridesByThread["thread-A"] = { isLoadingMore: true };
      act(() => rerenderList?.());
      return "skipped";
    });
    useMessageRevealStore.setState({ request: { threadId: "thread-A", messageId: "m2" } });
    const { rerender } = render(<MessageList />);
    rerenderList = () => rerender(<MessageList />);
    await waitFor(() => expect(loadOlderMessagesSpy).toHaveBeenCalledWith("thread-A"));
    await act(async () => {});

    messagesValue = [
      { id: "m2", sequence: 1, thread_id: "thread-A", role: "assistant", content: "Subagent reply" },
      { id: "m1", sequence: 2, thread_id: "thread-A", role: "assistant", content: "Current message" },
    ];
    recordOverridesByThread = {};
    rerender(<MessageList />);
    await waitFor(() => expect(useMessageRevealStore.getState().request).toBeNull());
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it("stays quiet when a superseded reveal's page load fails", async () => {
    useToastStore.setState({ toasts: [] });
    messagesValue = [{ id: "m1", sequence: 2, thread_id: "thread-A", role: "assistant", content: "Current message" }];
    hasMoreMessagesValue = true;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(5000);
    let failPage: (result: "failed") => void = () => {};
    loadOlderMessagesSpy.mockImplementation(() => new Promise((resolve) => { failPage = resolve; }));
    useMessageRevealStore.setState({ request: { threadId: "thread-A", messageId: "older" } });
    render(<MessageList />);
    await waitFor(() => expect(loadOlderMessagesSpy).toHaveBeenCalledWith("thread-A"));

    act(() => useMessageRevealStore.getState().requestReveal("thread-A", "m1"));
    await waitFor(() => expect(useMessageRevealStore.getState().request).toBeNull());
    await act(async () => failPage("failed"));
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it("drops a reveal and says so once history holds no such message", async () => {
    useToastStore.setState({ toasts: [] });
    messagesValue = [{ id: "m1", sequence: 1, thread_id: "thread-A", role: "assistant", content: "Only message" }];
    useMessageRevealStore.setState({ request: { threadId: "thread-A", messageId: "gone" } });
    render(<MessageList />);

    await waitFor(() => expect(useMessageRevealStore.getState().request).toBeNull());
    expect(useToastStore.getState().toasts.map((toast) => toast.title)).toEqual(["Couldn't find that reply in the chat"]);
    expect(loadOlderMessagesSpy).not.toHaveBeenCalled();
  });

  it("stops paging for a reveal when the history window keeps reporting more", async () => {
    useToastStore.setState({ toasts: [] });
    messagesValue = [{ id: "page-0", sequence: 100, thread_id: "thread-A", role: "assistant", content: "Page 0" }];
    hasMoreMessagesValue = true;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(5000);
    let page = 0;
    loadOlderMessagesSpy.mockImplementation(async () => {
      page += 1;
      // An evicting window: each page replaces the last and still reports older history.
      messagesValue = [{ id: `page-${page}`, sequence: 100 - page, thread_id: "thread-A", role: "assistant", content: `Page ${page}` }];
      return "loaded";
    });
    useMessageRevealStore.setState({ request: { threadId: "thread-A", messageId: "gone" } });
    const { rerender } = render(<MessageList />);

    for (let attempt = 0; attempt < 30 && useMessageRevealStore.getState().request; attempt += 1) {
      await act(async () => {});
      rerender(<MessageList />);
    }

    expect(useMessageRevealStore.getState().request).toBeNull();
    expect(loadOlderMessagesSpy).toHaveBeenCalledTimes(20);
    expect(useToastStore.getState().toasts.map((toast) => toast.title)).toEqual(["Couldn't find that reply in the chat"]);
  });

  it("marks a source unavailable only after its resident message fails canonical reconstruction", async () => {
    messagesValue = [{ id: "m1", sequence: 1, thread_id: "thread-A", role: "assistant", content: "Loaded message" }];
    const comment: SelectedTextComment = {
      id: "11111111-1111-4111-8111-111111111111",
      displayNumber: 1,
      source: {
        threadId: "thread-A",
        messageId: "m1",
        sourceRole: "assistant",
        start: 0,
        end: 7,
        quote: "Missing",
      },
      note: "Saved note",
      mentions: [],
    };
    const onSelectedTextCommentSourceUnavailable = vi.fn();
    const request = { id: 2, comment };
    const { container } = render(
      <MessageList
        selectedTextCommentSourceNavigation={request}
        onSelectedTextCommentSourceUnavailable={onSelectedTextCommentSourceUnavailable}
      />,
    );
    mockSelectedTextViewport(container);

    await waitFor(() => expect(onSelectedTextCommentSourceUnavailable).toHaveBeenCalledWith(request));
    expect(loadOlderMessagesSpy).not.toHaveBeenCalled();
    expect(loadNewerMessagesSpy).not.toHaveBeenCalled();
  });

  it("marks a source unavailable after its required history page fails to load", async () => {
    messagesValue = [{ id: "m1", sequence: 2, thread_id: "thread-A", role: "assistant", content: "Current message" }];
    hasMoreMessagesValue = true;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(5000);
    loadOlderMessagesSpy.mockResolvedValueOnce("failed");
    const comment: SelectedTextComment = {
      id: "11111111-1111-4111-8111-111111111111",
      displayNumber: 1,
      source: {
        threadId: "thread-A",
        messageId: "m2",
        sourceRole: "assistant",
        start: 0,
        end: 14,
        quote: "Virtual source",
      },
      note: "Saved note",
      mentions: [],
    };
    const onSelectedTextCommentSourceUnavailable = vi.fn();
    const request = { id: 3, comment };
    const { container, rerender } = render(
      <MessageList
        selectedTextCommentSourceNavigation={request}
        onSelectedTextCommentSourceUnavailable={onSelectedTextCommentSourceUnavailable}
      />,
    );
    mockSelectedTextViewport(container);

    await waitFor(() => expect(onSelectedTextCommentSourceUnavailable).toHaveBeenCalledWith(request));
    rerender(
      <MessageList
        selectedTextCommentSourceNavigation={request}
        onSelectedTextCommentSourceUnavailable={onSelectedTextCommentSourceUnavailable}
      />,
    );
    expect(loadOlderMessagesSpy).toHaveBeenCalledOnce();
    expect(onSelectedTextCommentSourceUnavailable).toHaveBeenCalledOnce();
  });

  it("keeps the latest source request active when an earlier history request fails", async () => {
    messagesValue = [{ id: "m1", sequence: 3, thread_id: "thread-A", role: "assistant", content: "Current message" }];
    hasMoreMessagesValue = true;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(5000);
    const commentA: SelectedTextComment = {
      id: "11111111-1111-4111-8111-111111111111",
      displayNumber: 1,
      source: {
        threadId: "thread-A",
        messageId: "missing-a",
        sourceRole: "assistant",
        start: 0,
        end: 1,
        quote: "A",
      },
      note: "Saved note A",
      mentions: [],
    };
    const commentB: SelectedTextComment = {
      id: "22222222-2222-4222-8222-222222222222",
      displayNumber: 2,
      source: {
        threadId: "thread-A",
        messageId: "missing-b",
        sourceRole: "assistant",
        start: 0,
        end: 1,
        quote: "B",
      },
      note: "Saved note B",
      mentions: [],
    };
    const requestA = {
      id: 4,
      comment: commentA,
    };
    const requestB = {
      id: 5,
      comment: commentB,
    };
    let rejectA!: (reason?: unknown) => void;
    loadOlderMessagesSpy
      .mockReturnValueOnce(new Promise((_resolve, reject) => { rejectA = reject; }))
      .mockReturnValueOnce(new Promise(() => undefined));
    const onSelectedTextCommentSourceUnavailable = vi.fn();

    function NavigationHarness() {
      const [request, setRequest] = useState<SelectedTextCommentSourceNavigationRequest | undefined>(requestA);
      return (
        <>
          <button type="button" onClick={() => setRequest(requestB)}>Open B</button>
          <output data-testid="active-source-request">{request?.id}</output>
          <MessageList
            selectedTextCommentSourceNavigation={request}
            onSelectedTextCommentSourceUnavailable={(resolvedRequest) => {
              onSelectedTextCommentSourceUnavailable(resolvedRequest);
              setRequest(undefined);
            }}
          />
        </>
      );
    }

    const { container } = render(<NavigationHarness />);
    mockSelectedTextViewport(container);
    await waitFor(() => expect(loadOlderMessagesSpy).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole("button", { name: "Open B" }));
    await waitFor(() => expect(loadOlderMessagesSpy).toHaveBeenCalledTimes(2));
    await act(async () => {
      rejectA(new Error("History unavailable"));
      await Promise.resolve();
    });

    expect(onSelectedTextCommentSourceUnavailable).not.toHaveBeenCalled();
    expect(screen.getByTestId("active-source-request")).toHaveTextContent("5");
  });

  it("restores an open source editor after its source is virtualized and scrolled into view", async () => {
    messagesValue = [
      { id: "m1", sequence: 1, thread_id: "thread-A", role: "assistant", content: "Earlier message" },
      { id: "m2", sequence: 2, thread_id: "thread-A", role: "assistant", content: "Virtual source" },
    ];
    const { container } = render(
      <MessageList
        onSelectedTextComment={vi.fn()}
        selectedTextCommentEditor={{
          source: {
            threadId: "thread-A",
            messageId: "m2",
            sourceRole: "assistant",
            start: 0,
            end: 14,
            quote: "Virtual source",
          },
          note: "Unsaved edit",
          mentions: [],
          escapeWarned: false,
          outsideWarned: false,
          anchor: "source",
        }}
      />,
    );
    mockSelectedTextViewport(container);

    await waitFor(() => expect(screen.getByRole("dialog", { name: "Comment on selected text" })).toBeVisible());
  });

  it("does not offer selected-text comments without a comment handler", () => {
    messagesValue = [{
      id: "assistant-1",
      sequence: 1,
      thread_id: "thread-A",
      role: "assistant",
      content: "Select this phrase",
    }];
    const { container, getByText, queryByRole } = render(<MessageList />);
    mockSelectedTextViewport(container);
    const content = getByText("Select this phrase");
    const range = document.createRange();
    range.setStart(content.firstChild!, 0);
    range.setEnd(content.firstChild!, 6);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    fireEvent.mouseUp(content, { button: 0, clientX: 24, clientY: 24 });

    expect(queryByRole("button", { name: "Add comment" })).not.toBeInTheDocument();
  });

  it("keeps selected-text actions open through the selection click sequence", async () => {
    messagesValue = [{
      id: "assistant-1",
      sequence: 1,
      thread_id: "thread-A",
      role: "assistant",
      content: "Select this phrase",
    }];
    const onSelectedTextComment = vi.fn();
    const { container, getByRole, getByText, queryByRole } = render(
      <MessageList onSelectedTextComment={onSelectedTextComment} />,
    );
    mockSelectedTextViewport(container);
    const content = getByText("Select this phrase");
    const text = content.firstChild!;
    const selection = document.getSelection()!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 6);
    selection.removeAllRanges();
    selection.addRange(range);

    await act(async () => {
      fireEvent.mouseUp(content, { button: 0, clientX: 24, clientY: 24 });
      fireEvent.click(content, { button: 0, clientX: 24, clientY: 24 });
    });

    const addComment = getByRole("button", { name: "Add comment" });
    expect(queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
    expect(fireEvent.contextMenu(content, { button: 2, clientX: 24, clientY: 24 })).toBe(true);

    await act(async () => {
      fireEvent.click(addComment);
    });
    expect(getByRole("dialog", { name: "Comment on selected text" })).toBeInTheDocument();
    const noteInput = getByRole("textbox", { name: "Comment note" });
    await waitFor(() => {
      expect(noteInput).toHaveFocus();
    });
    expect(queryByRole("button", { name: "Add comment" })).not.toBeInTheDocument();
    expect(getByRole("button", { name: "Close comment editor" })).toBeInTheDocument();
    selection.removeAllRanges();
  });

  it("closes the selected-text editor when mounted canonical content no longer reconstructs", async () => {
    messagesValue = [{
      id: "assistant-1",
      sequence: 1,
      thread_id: "thread-A",
      role: "assistant",
      content: "Select this phrase",
    }];
    const { container, getByRole, getByText, queryByRole } = render(<MessageList onSelectedTextComment={vi.fn()} />);
    const viewport = mockSelectedTextViewport(container);
    const content = getByText("Select this phrase");
    const range = document.createRange();
    range.setStart(content.firstChild!, 0);
    range.setEnd(content.firstChild!, 6);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    await act(async () => {
      fireEvent.mouseUp(content, { button: 0, clientX: 24, clientY: 24 });
    });
    await act(async () => {
      fireEvent.click(getByRole("button", { name: "Add comment" }));
    });
    expect(getByRole("dialog", { name: "Comment on selected text" })).toBeInTheDocument();

    content.textContent = "Changed canonical content";
    await act(async () => {
      fireEvent.scroll(viewport);
    });

    await waitFor(() => {
      expect(queryByRole("dialog", { name: "Comment on selected text" })).not.toBeInTheDocument();
    });
  });

  it("repositions the selected-text action and editor as the range geometry moves", async () => {
    messagesValue = [{
      id: "assistant-1",
      sequence: 1,
      thread_id: "thread-A",
      role: "assistant",
      content: "Select this phrase",
    }];
    let selectedRangeRect = new DOMRect(120, 160, 96, 20);
    const originalGetClientRects = Range.prototype.getClientRects;
    const originalResizeObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
    const resizeObservers: ResizeObserverMock[] = [];
    class ResizeObserverMock implements ResizeObserver {
      readonly observed = new Set<Element>();

      constructor(readonly callback: ResizeObserverCallback) {
        resizeObservers.push(this);
      }

      observe(target: Element, _options?: ResizeObserverOptions) {
        this.observed.add(target);
      }

      unobserve(target: Element) {
        this.observed.delete(target);
      }

      disconnect() {
        this.observed.clear();
      }

      trigger() {
        this.callback([], this);
      }
    }
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => [selectedRangeRect],
    });
    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      value: ResizeObserverMock,
    });

    try {
      const { container, getByRole, getByText } = render(<MessageList onSelectedTextComment={vi.fn()} />);
      const viewport = mockSelectedTextViewport(container);
      const content = getByText("Select this phrase");
      const text = content.firstChild!;
      const selection = document.getSelection()!;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 6);
      selection.removeAllRanges();
      selection.addRange(range);

      await act(async () => {
        fireEvent.mouseUp(content, { button: 0, clientX: 900, clientY: 700 });
      });

      const action = getByRole("button", { name: "Add comment" });
      const actionPositioner = action.closest('[data-slot="popover-content"]')?.parentElement;
      expect(actionPositioner).toBeTruthy();
      await waitFor(() => {
        expect(actionPositioner).toHaveStyle({
          "--anchor-width": "160px",
          "--anchor-height": "40px",
        });
      });
      expect(document.querySelector('[data-slot="popover-trigger"]')).toBeNull();
      // The virtual list observes the viewport too, so pick the tracker's observer by what it watches.
      const tracksSelection = (observer: ResizeObserverMock) => observer.observed.has(viewport) && observer.observed.has(content);
      await waitFor(() => {
        expect(resizeObservers.some(tracksSelection)).toBe(true);
      });
      const viewportObserver = resizeObservers.find(tracksSelection)!;

      expect(actionPositioner).toHaveStyle({ transform: "translate(120px, 188px)" });

      selectedRangeRect = new DOMRect(120, 100, 96, 20);
      await act(async () => {
        fireEvent.scroll(viewport);
      });
      await waitFor(() => {
        expect(actionPositioner).toHaveStyle({ transform: "translate(120px, 128px)" });
      });

      selectedRangeRect = new DOMRect(120, 80, 128, 20);
      act(() => {
        viewportObserver.trigger();
      });
      await waitFor(() => {
        expect(actionPositioner).toHaveStyle({ transform: "translate(120px, 108px)" });
      });

      await act(async () => {
        fireEvent.click(action);
      });
      selection.removeAllRanges();
      const editor = getByRole("dialog", { name: "Comment on selected text" });
      const editorPositioner = editor.closest('[data-slot="popover-content"]')?.parentElement;
      vi.spyOn(editor, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 328, 46));
      const editorObserver = resizeObservers.find((observer) => observer.observed.has(editor));
      expect(editorObserver).toBeDefined();
      act(() => {
        editorObserver!.trigger();
      });
      await waitFor(() => {
        expect(editorPositioner).toHaveStyle({
          "--anchor-width": "328px",
          "--anchor-height": "46px",
        });
      });

      selectedRangeRect = new DOMRect(120, 840, 128, 20);
      await act(async () => {
        fireEvent.scroll(viewport);
      });
      await waitFor(() => {
        // The editor stays clear of the strip the transcript keeps free for the jump pill.
        expect(editorPositioner).toHaveStyle({ transform: `translate(8px, ${746 - JUMP_TO_LATEST_CLEARANCE}px)` });
      });

      selectedRangeRect = new DOMRect(160, 220, 128, 20);
      await act(async () => {
        fireEvent.scroll(viewport);
      });
      await waitFor(() => {
        expect(editorPositioner).toHaveStyle({ transform: "translate(160px, 248px)" });
      });
    } finally {
      Object.defineProperty(Range.prototype, "getClientRects", {
        configurable: true,
        value: originalGetClientRects,
      });
      if (originalResizeObserver) Object.defineProperty(globalThis, "ResizeObserver", originalResizeObserver);
      else Reflect.deleteProperty(globalThis, "ResizeObserver");
    }
  });

  it("closes a selected-text action when the rendered thread changes", async () => {
    messagesValue = [{
      id: "assistant-1",
      sequence: 1,
      thread_id: "thread-A",
      role: "assistant",
      content: "Select this phrase",
    }];
    const { container, getByRole, getByText, queryByRole, rerender } = render(
      <MessageList displayThreadId="thread-A" onSelectedTextComment={vi.fn()} />,
    );
    mockSelectedTextViewport(container);
    const content = getByText("Select this phrase");
    const selection = document.getSelection()!;
    const range = document.createRange();
    range.setStart(content.firstChild!, 0);
    range.setEnd(content.firstChild!, 6);
    selection.removeAllRanges();
    selection.addRange(range);

    fireEvent.mouseUp(content, { button: 0, clientX: 900, clientY: 700 });
    expect(getByRole("button", { name: "Add comment" })).toBeInTheDocument();

    rerender(<MessageList displayThreadId="thread-B" onSelectedTextComment={vi.fn()} />);

    await waitFor(() => {
      expect(queryByRole("button", { name: "Add comment" })).not.toBeInTheDocument();
    });
  });

  it("closes a selected-text action on a later outside press", async () => {
    messagesValue = [{
      id: "assistant-1",
      sequence: 1,
      thread_id: "thread-A",
      role: "assistant",
      content: "Select this phrase",
    }];
    vi.useFakeTimers();
    const { container, getByRole, getByText, queryByRole } = render(<MessageList onSelectedTextComment={vi.fn()} />);
    mockSelectedTextViewport(container);
    const content = getByText("Select this phrase");
    const selection = document.getSelection()!;
    const range = document.createRange();
    range.setStart(content.firstChild!, 0);
    range.setEnd(content.firstChild!, 6);
    selection.removeAllRanges();
    selection.addRange(range);

    fireEvent.mouseUp(content, { button: 0, clientX: 900, clientY: 700 });
    expect(getByRole("button", { name: "Add comment" })).toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(0));
    act(() => {
      fireEvent.pointerDown(document.body);
    });

    await vi.waitFor(() => {
      expect(queryByRole("button", { name: "Add comment" })).not.toBeInTheDocument();
    });
  });

  it("closes a selected-text action on Escape", async () => {
    messagesValue = [{
      id: "assistant-1",
      sequence: 1,
      thread_id: "thread-A",
      role: "assistant",
      content: "Select this phrase",
    }];
    const { container, getByRole, getByText, queryByRole } = render(<MessageList onSelectedTextComment={vi.fn()} />);
    mockSelectedTextViewport(container);
    const content = getByText("Select this phrase");
    const selection = document.getSelection()!;
    const range = document.createRange();
    range.setStart(content.firstChild!, 0);
    range.setEnd(content.firstChild!, 6);
    selection.removeAllRanges();
    selection.addRange(range);

    fireEvent.mouseUp(content, { button: 0, clientX: 900, clientY: 700 });
    expect(getByRole("button", { name: "Add comment" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() => {
      expect(queryByRole("button", { name: "Add comment" })).not.toBeInTheDocument();
    });
  });

  it("does not open selected-text actions for a collapsed pointer selection", () => {
    messagesValue = [{
      id: "assistant-1",
      sequence: 1,
      thread_id: "thread-A",
      role: "assistant",
      content: "Select this phrase",
    }];
    const { getByText, queryByRole } = render(<MessageList onSelectedTextComment={vi.fn()} />);
    const content = getByText("Select this phrase");
    const selection = document.getSelection()!;
    const range = document.createRange();
    range.setStart(content.firstChild!, 6);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);

    fireEvent.mouseUp(content, { button: 0, clientX: 24, clientY: 24 });

    expect(queryByRole("button", { name: "Add comment" })).not.toBeInTheDocument();
  });

  it("does not open selected-text actions after a secondary mouseup", () => {
    messagesValue = [{
      id: "assistant-1",
      sequence: 1,
      thread_id: "thread-A",
      role: "assistant",
      content: "Select this phrase",
    }];
    const { getByText, queryByRole } = render(<MessageList onSelectedTextComment={vi.fn()} />);
    const content = getByText("Select this phrase");
    const selection = document.getSelection()!;
    const range = document.createRange();
    range.setStart(content.firstChild!, 0);
    range.setEnd(content.firstChild!, 6);
    selection.removeAllRanges();
    selection.addRange(range);

    fireEvent.mouseUp(content, { button: 2, clientX: 24, clientY: 24 });

    expect(queryByRole("button", { name: "Add comment" })).not.toBeInTheDocument();
  });

  it("returns focus to Add comment when the selected-text editor closes", async () => {
    messagesValue = [{
      id: "assistant-1",
      sequence: 1,
      thread_id: "thread-A",
      role: "assistant",
      content: "Select this phrase",
    }];
    const { container, getByRole, getByText, queryByRole } = render(<MessageList onSelectedTextComment={vi.fn()} />);
    mockSelectedTextViewport(container);
    const content = getByText("Select this phrase");
    const range = document.createRange();
    range.setStart(content.firstChild!, 0);
    range.setEnd(content.firstChild!, 6);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    await act(async () => {
      fireEvent.mouseUp(content, { button: 0, clientX: 24, clientY: 24 });
    });
    const action = getByRole("button", { name: "Add comment" });
    const actionPopup = action.closest('[data-slot="popover-content"]');
    await act(async () => {
      fireEvent.click(action);
    });

    const noteInput = getByRole("textbox", { name: "Comment note" });
    expect(noteInput.closest('[data-slot="popover-content"]')).not.toBe(actionPopup);
    await waitFor(() => expect(noteInput).toHaveFocus());
    await act(async () => {
      fireEvent.keyDown(noteInput, { key: "Escape" });
    });

    await waitFor(() => {
      expect(queryByRole("dialog", { name: "Comment on selected text" })).not.toBeInTheDocument();
    });
    await waitFor(() => expect(getByRole("button", { name: "Add comment" })).toHaveFocus());
  });

  it("does not open the selected-text menu for cross-message or ineligible selections", () => {
    messagesValue = [
      {
        id: "assistant-1",
        sequence: 1,
        thread_id: "thread-A",
        role: "assistant",
        content: "First message",
      },
      {
        id: "assistant-2",
        sequence: 2,
        thread_id: "thread-A",
        role: "assistant",
        content: "Streaming message",
        eligible: false,
      },
    ];
    const { getByText, queryByRole } = render(<MessageList onSelectedTextComment={vi.fn()} />);
    const first = getByText("First message");
    const streaming = getByText("Streaming message");
    const selection = document.getSelection()!;
    const crossMessageRange = document.createRange();
    crossMessageRange.setStart(first.firstChild!, 0);
    crossMessageRange.setEnd(streaming.firstChild!, 3);
    selection.removeAllRanges();
    selection.addRange(crossMessageRange);

    fireEvent.mouseUp(first, { button: 0, clientX: 24, clientY: 24 });
    expect(queryByRole("button", { name: "Add comment" })).not.toBeInTheDocument();

    const ineligibleRange = document.createRange();
    ineligibleRange.setStart(streaming.firstChild!, 0);
    ineligibleRange.setEnd(streaming.firstChild!, 9);
    selection.removeAllRanges();
    selection.addRange(ineligibleRange);

    fireEvent.mouseUp(streaming, { button: 0, clientX: 24, clientY: 24 });
    expect(queryByRole("button", { name: "Add comment" })).not.toBeInTheDocument();
  });

  it("shows file changes from only the displayed child thread", () => {
    activeThreadIdValue = "thread-A";
    recordOverridesByThread = {
      "thread-A": {
        messages: [{ id: "parent-answer", sequence: 1, thread_id: "thread-A", role: "assistant", content: "Parent" }],
        persistedFilesChanged: { "parent-answer": ["parent-only.ts"] },
        latestTurnWithChanges: "parent-answer",
      },
      "thread-B": {
        messages: [{ id: "child-answer", sequence: 1, thread_id: "thread-B", role: "assistant", content: "Child" }],
        persistedFilesChanged: { "child-answer": ["child-only.ts"] },
        latestTurnWithChanges: "child-answer",
      },
    };

    const { getByTestId, queryByText } = render(<MessageList displayThreadId="thread-B" />);

    expect(getByTestId("turn-changes-bar")).toHaveTextContent("child-only.ts");
    expect(queryByText("parent-only.ts")).toBeNull();
  });

  it("leaves out the changes bar in a No project thread, which has no Review to open", () => {
    workspaceRowsValue = {
      workspaces: [createMockWorkspace({ id: "ws-hidden", kind: "no_project", is_git_repo: false })],
      threads: [createMockThread({ id: "thread-A", workspace_id: "ws-hidden" })],
    };
    recordOverridesByThread = {
      "thread-A": {
        messages: [{ id: "answer", sequence: 1, thread_id: "thread-A", role: "assistant", content: "Wrote it" }],
        persistedFilesChanged: { answer: ["notes.md"] },
        latestTurnWithChanges: "answer",
      },
    };

    const { queryByTestId, getByText } = render(<MessageList displayThreadId="thread-A" />);

    expect(getByText("Wrote it")).toBeInTheDocument();
    expect(queryByTestId("turn-changes-bar")).toBeNull();
  });

  it("renders leading transcript content before the queued user message", () => {
    messagesValue = [{
      id: "queued-first-turn",
      sequence: 1,
      thread_id: "thread-A",
      role: "user",
      content: "Build the feature",
    }];

    const { getByTestId } = render(
      <MessageList leadingContent={<div data-testid="automatic-setup-block">Automatic Setup</div>} />,
    );

    const setupBlock = getByTestId("automatic-setup-block");
    const queuedMessage = getByTestId("message-list").querySelector('[data-message-id="queued-first-turn"]');
    expect(queuedMessage).not.toBeNull();
    expect(setupBlock.compareDocumentPosition(queuedMessage!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  });

  it("does not pair a cached transcript with another thread's running narrative", async () => {
    activeThreadIdValue = "thread-B";
    currentThreadIdValue = "thread-A";
    runningThreadIdsValue = new Set(["thread-B"]);
    recordOverridesByThread = { "thread-B": {
      runtimePhase: "running",
      thoughtSegments: [{ text: "Thread B reasoning", startedAt: 1, endedAt: 2, isExplicitNonFinal: true }],
    } };
    messagesValue = [{
      id: "a-final",
      sequence: 1,
      thread_id: "thread-A",
      role: "assistant",
      content: "Thread A final response",
    }];
    const { queryByText, rerender } = render(<MessageList displayThreadId="thread-A" />);

    expect(queryByText("Thread A final response")).not.toBeNull();
    expect(queryByText("Thread B reasoning")).toBeNull();

    currentThreadIdValue = "thread-B";
    messagesValue = [{
      id: "b-user",
      sequence: 1,
      thread_id: "thread-B",
      role: "user",
      content: "Thread B request",
    }];
    act(() => rerender(<MessageList />));

    await waitFor(() => expect(queryByText("Thread B reasoning")).not.toBeNull());
  });

  // The heaviest case in the file (about 1.4s locally). A loaded CI runner pushed it past the 5s default, and the
  // timed-out run kept rendering into the following tests, so it carries its own bound.
  it("virtualizes expanded tool children and restores them after scrolling and thread switches", { timeout: 15_000 }, async () => {
    vi.useFakeTimers();
    messagesValue = [{ id: "answer", sequence: 1, role: "assistant", content: "Finished commands" }];
    const tools = Array.from({ length: 180 }, (_, index) => ({
      id: `command-${index}`, message_id: "answer", tool_name: "Bash",
      tool_input: JSON.stringify({ command: `echo command-${index}` }), output: "",
      is_error: false, is_complete: true, sort_order: index,
      started_at: new Date(index * 1000).toISOString(),
      completed_at: new Date(index * 1000 + 500).toISOString(),
    }));
    recordOverridesByThread["thread-A"] = { narrativeByMessage: { answer: { tools, hooks: [], thoughts: [] } } };
    const groupMessages = messagesValue;
    const { container, rerender } = render(<MessageList />);
    let viewport = screen.getByTestId("transcript-viewport");
    const visibleCommandGroup = "Ran 32 commands";
    fireEvent.click(screen.getByRole("button", { name: "Worked for 2m 59s" }));
    fireEvent.click(screen.getByRole("button", { name: visibleCommandGroup }));
    expect(container.querySelectorAll("li").length).toBeGreaterThan(0);
    expect(container.querySelectorAll("li").length).toBeLessThan(60);
    expect(screen.getByRole("button", { name: visibleCommandGroup })).toHaveAttribute("aria-expanded", "true");
    readAt(viewport, 3000);
    const capturedScrollTop = viewport.scrollTop;
    expect(screen.queryByRole("button", { name: visibleCommandGroup })).toBeNull();
    expect(container.querySelectorAll("li").length).toBeLessThan(60);
    const readingAnchor = recallScrollPosition("thread-A")?.rowAnchor;
    activeThreadIdValue = currentThreadIdValue = "thread-B";
    messagesValue = transcriptRows("thread-B");
    act(() => rerender(<MessageList />));
    activeThreadIdValue = currentThreadIdValue = "thread-A";
    messagesValue = groupMessages;
    act(() => rerender(<MessageList />));
    viewport = screen.getByTestId("transcript-viewport");
    expect(viewport.scrollTop).toBeGreaterThan(0);
    expect(viewport.scrollTop).toBeLessThanOrEqual(capturedScrollTop);
    expect(readingAnchor).toBeDefined();
    expect(recallScrollPosition("thread-A")?.rowAnchor).toBeDefined();
    expect(container.querySelectorAll("li").length).toBeGreaterThan(0);
    expect(container.querySelectorAll("li").length).toBeLessThan(60);
    readAt(viewport, 0);
    expect(screen.getByRole("button", { name: visibleCommandGroup })).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: visibleCommandGroup }));
    expect(screen.getByRole("button", { name: visibleCommandGroup })).toHaveAttribute("aria-expanded", "false");
    await act(async () => vi.advanceTimersByTimeAsync(249));
    expect(container.querySelectorAll("li").length).toBeGreaterThan(0);
    for (const child of container.querySelectorAll("li")) {
      expect(child.closest('[aria-hidden="true"][inert]')).not.toBeNull();
    }
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(container.querySelectorAll("li")).toHaveLength(0);
    expect(viewport.scrollTop).toBe(0);
  });

  function transcriptRows(threadId = "thread-A") {
    return Array.from({ length: 12 }, (_, sequence) => ({
      id: `${threadId}-${sequence}`, thread_id: threadId, sequence,
      role: "assistant" as const, content: `Message ${sequence}`,
    }));
  }

  /** Fakes animation frames only, so measurement frames run when a test advances them. */
  function fakeAnimationFrames(): void {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  }

  /** Row measurement applies one frame later to avoid ResizeObserver loops. */
  async function flushMeasurement(): Promise<void> {
    await act(() => vi.advanceTimersByTimeAsync(32));
  }

  async function measureRows(container: HTMLElement, height = 100): Promise<void> {
    act(() => {
      for (const host of container.querySelectorAll("[data-transcript-key]")) LayoutObserver.resize(host, height);
    });
    await flushMeasurement();
  }

  function readAt(viewport: HTMLElement, top: number): void {
    fireEvent.wheel(viewport, { deltaY: -100 });
    viewport.scrollTop = top;
    fireEvent.scroll(viewport);
  }

  it("pins measured content and holds a reading anchor through prepend and eviction", async () => {
    fakeAnimationFrames();
    messagesValue = transcriptRows();
    const { container, rerender } = render(<MessageList />);
    await measureRows(container);
    const viewport = screen.getByTestId("transcript-viewport");
    expect(viewport.scrollTop).toBe(400);
    readAt(viewport, 125);
    const anchor = container.querySelector('[data-message-id="thread-A-1"]');
    messagesValue = [{ id: "older", sequence: -1 }, ...messagesValue];
    act(() => rerender(<MessageList />));
    await measureRows(container);
    expect(viewport.scrollTop).toBe(225);
    expect(container.querySelector('[data-message-id="thread-A-1"]')).toBe(anchor);
    messagesValue = messagesValue.slice(1);
    act(() => rerender(<MessageList />));
    expect(viewport.scrollTop).toBe(125);
    expect(recallScrollPosition("thread-A")?.atTail).toBe(false);
  });

  it("keeps the reading position when a comment editor opens on text already on screen", async () => {
    fakeAnimationFrames();
    messagesValue = transcriptRows();
    const editor = {
      source: { threadId: "thread-A", messageId: "thread-A-5", sourceRole: "assistant" as const, start: 0, end: 7, quote: "Message" },
      note: "",
      mentions: [],
      escapeWarned: false,
      outsideWarned: false,
      anchor: "source" as const,
    };
    const { container, rerender } = render(<MessageList onSelectedTextComment={vi.fn()} />);
    await measureRows(container, 600);
    const viewport = screen.getByTestId("transcript-viewport");
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1_000, 800));
    readAt(viewport, 3_100);
    expect(container.querySelector('[data-message-id="thread-A-5"]')).not.toBeNull();

    act(() => rerender(<MessageList onSelectedTextComment={vi.fn()} selectedTextCommentEditor={editor} />));
    await measureRows(container, 600);

    expect(screen.getByRole("dialog", { name: "Comment on selected text" })).toBeVisible();
    expect(viewport.scrollTop).toBe(3_100);
  });

  it("restores a cached reading row without reusing the outgoing viewport", async () => {
    fakeAnimationFrames();
    messagesValue = transcriptRows();
    const { container, rerender } = render(<MessageList />, { wrapper: StrictMode });
    await measureRows(container);
    const outgoing = screen.getByTestId("transcript-viewport");
    readAt(outgoing, 125);
    activeThreadIdValue = currentThreadIdValue = "thread-B";
    messagesValue = transcriptRows("thread-B");
    act(() => rerender(<MessageList />));
    await measureRows(container);
    expect(screen.getByTestId("transcript-viewport")).not.toBe(outgoing);
    expect(screen.getByTestId("transcript-viewport").scrollTop).toBe(400);
    expect(container.querySelector('[data-thread-id="thread-A"]')).toBeNull();
    activeThreadIdValue = currentThreadIdValue = "thread-A";
    messagesValue = transcriptRows();
    act(() => rerender(<MessageList />));
    await measureRows(container);
    expect(screen.getByTestId("transcript-viewport").scrollTop).toBe(125);
    expect(recallScrollPosition("thread-A")?.rowAnchor).toEqual({ key: "thread-A-1", offset: 25 });
  });

  it("positions a returning thread's cached reading row with one scroll, never passing through the tail", async () => {
    fakeAnimationFrames();
    messagesValue = transcriptRows();
    const { container, rerender } = render(<MessageList />);
    await measureRows(container);
    readAt(screen.getByTestId("transcript-viewport"), 125);
    activeThreadIdValue = currentThreadIdValue = "thread-B";
    messagesValue = transcriptRows("thread-B");
    act(() => rerender(<MessageList />));
    await measureRows(container);

    const setter = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")?.set;
    if (!setter) throw new Error("Missing native scroll setter");
    const writes: number[] = [];
    vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, top: number) {
      if (this.getAttribute("data-testid") === "transcript-viewport") writes.push(top);
      setter.call(this, top);
    });
    activeThreadIdValue = currentThreadIdValue = "thread-A";
    messagesValue = transcriptRows();
    act(() => rerender(<MessageList />));

    expect(writes).toHaveLength(1);
    expect(writes[0]).toBeLessThan(400);
    await measureRows(container);
    expect(screen.getByTestId("transcript-viewport").scrollTop).toBe(125);
  });

  it("saves a message anchor only once the reader leaves the tail", async () => {
    fakeAnimationFrames();
    // jsdom has no layout, so every rendered message reports a box that crosses the viewport's top edge.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1_000, 100));
    messagesValue = transcriptRows();
    const { container } = render(<MessageList />);
    await measureRows(container);
    expect(recallScrollPosition("thread-A")).toMatchObject({ atTail: true, anchorMessageId: undefined });
    readAt(screen.getByTestId("transcript-viewport"), 125);
    expect(recallScrollPosition("thread-A")).toMatchObject({ atTail: false, anchorMessageId: expect.any(String) });
  });

  it("leaves the viewport rows alone while a reply streams, and reinstalls them when a row arrives", async () => {
    fakeAnimationFrames();
    messagesValue = transcriptRows();
    const { container, rerender } = render(<MessageList />);
    await measureRows(container);
    const installs = vi.spyOn(VirtualViewport.prototype, "setRows");
    const streamTo = (content: string) => {
      messagesValue = messagesValue.map((message, index) => index === messagesValue.length - 1 ? { ...message, content } : message);
      act(() => rerender(<MessageList />));
    };

    streamTo("Message 11, first tokens");
    streamTo("Message 11, first tokens and more");
    expect(screen.getByText("Message 11, first tokens and more")).toBeInTheDocument();
    expect(installs).not.toHaveBeenCalled();

    messagesValue = [...messagesValue, { id: "thread-A-12", sequence: 12, role: "assistant", content: "Next reply" }];
    act(() => rerender(<MessageList />));
    expect(screen.getByText("Next reply")).toBeInTheDocument();
    expect(installs).toHaveBeenCalledTimes(1);
    expect(installs.mock.calls[0][0].map((row) => row.id)).toContain("thread-A-12");
  });

  it("keeps a restored offset that exceeds the row's provisional height", async () => {
    fakeAnimationFrames();
    messagesValue = transcriptRows();
    const { container, rerender } = render(<MessageList />, { wrapper: StrictMode });
    await measureRows(container, 300);
    readAt(screen.getByTestId("transcript-viewport"), 500);
    activeThreadIdValue = currentThreadIdValue = "thread-B";
    messagesValue = transcriptRows("thread-B");
    act(() => rerender(<MessageList />));
    activeThreadIdValue = currentThreadIdValue = "thread-A";
    messagesValue = transcriptRows();
    act(() => rerender(<MessageList />));
    await measureRows(container, 300);
    expect(screen.getByTestId("transcript-viewport").scrollTop).toBe(500);
    expect(recallScrollPosition("thread-A")?.rowAnchor).toEqual({ key: "thread-A-1", offset: 200 });
  });

  it("clips the prompt for the older turn in view", async () => {
    fakeAnimationFrames();
    messagesValue = transcriptRows().map((message, index) => index === 0 || index === 6
      ? { ...message, role: "user", content: index === 0 ? "Earlier request" : "Latest request" }
      : message);
    const { container } = render(<MessageList />);
    await measureRows(container, 200);
    const viewport = screen.getByTestId("transcript-viewport");
    readAt(viewport, 400);
    expect(screen.getByTestId("sticky-user-message")).toHaveTextContent("Earlier request");
    readAt(viewport, 1210);
    expect(screen.queryByTestId("sticky-user-message")).not.toBeInTheDocument();
    readAt(viewport, 400);
    fireEvent.click(screen.getByRole("button", { name: "Jump to your message" }));
    expect(container.querySelector('[data-transcript-key="thread-A-0"] .animate-flash-highlight')).not.toBeNull();
    readAt(viewport, 1250);
    expect(screen.queryByTestId("sticky-user-message")).not.toBeInTheDocument();
    readAt(viewport, 1500);
    expect(screen.getByTestId("sticky-user-message")).toHaveTextContent("Latest request");
    readAt(viewport, 400);
    expect(screen.getByTestId("sticky-user-message")).toHaveTextContent("Earlier request");
  });

  it("lands a jumped prompt at the top of the transcript", async () => {
    fakeAnimationFrames();
    messagesValue = transcriptRows().map((message, index) => index === 0 || index === 6
      ? { ...message, role: "user", content: index === 0 ? "Earlier request" : "Latest request" }
      : message);
    const { container } = render(<MessageList />);
    await measureRows(container, 200);
    const viewport = screen.getByTestId("transcript-viewport");
    readAt(viewport, 1500);
    expect(screen.getByTestId("sticky-user-message")).toHaveTextContent("Latest request");
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    vi.spyOn(window, "matchMedia").mockReturnValue({ ...media, matches: true });
    fireEvent.click(screen.getByRole("button", { name: "Jump to your message" }));
    fireEvent.scroll(viewport);
    expect(viewport.scrollTop).toBe(1200);
    expect(screen.queryByTestId("sticky-user-message")).not.toBeInTheDocument();
  });

  it("keeps a provider continuation notice out of the pinned user prompt", async () => {
    fakeAnimationFrames();
    messagesValue = transcriptRows().map((message, index) => {
      if (index === 0) return { ...message, role: "user", content: "Inspect the fixture" };
      if (index === 6) return { ...message, role: "user", content: "Claude continued after a background task finished", systemNotice: { kind: "provider-turn", presentation: "timeline" } };
      return message;
    });
    const { container } = render(<MessageList />);
    await measureRows(container, 200);
    readAt(screen.getByTestId("transcript-viewport"), 1500);
    expect(screen.getByTestId("sticky-user-message")).toHaveTextContent("Inspect the fixture");
    expect(screen.getByTestId("sticky-user-message")).not.toHaveTextContent("Claude continued");
  });

  it("does not apply the sticky prompt inset twice on a cached restore", async () => {
    fakeAnimationFrames();
    const history = [
      { id: "prompt", thread_id: "thread-A", sequence: -1, role: "user" as const, content: "Earlier request" },
      ...transcriptRows(),
    ];
    messagesValue = history;
    const { container, rerender } = render(<MessageList />, { wrapper: StrictMode });
    await measureRows(container);
    readAt(screen.getByTestId("transcript-viewport"), 300);
    const before = recallScrollPosition("thread-A")?.rowAnchor;
    activeThreadIdValue = currentThreadIdValue = "thread-B";
    messagesValue = transcriptRows("thread-B");
    act(() => rerender(<MessageList />));
    activeThreadIdValue = currentThreadIdValue = "thread-A";
    messagesValue = history;
    act(() => rerender(<MessageList />));
    await measureRows(container);
    expect(recallScrollPosition("thread-A")?.rowAnchor).toEqual(before);
  });

  it("unmounts off-screen thoughts inside one long turn and remounts them in order", async () => {
    fakeAnimationFrames();
    messagesValue = [{ id: "answer", sequence: 1, role: "assistant", content: "Final answer" }];
    const thoughts = Array.from({ length: 200 }, (_, index) => ({
      id: `thought-${index}`, message_id: "answer", text: `History thought ${index}`,
      started_at: new Date(index * 1000).toISOString(), ended_at: new Date(index * 1000 + 500).toISOString(), sort_order: index,
    }));
    recordOverridesByThread["thread-A"] = { narrativeByMessage: { answer: { tools: [{
      id: "read", message_id: "answer", parent_tool_call_id: null, tool_name: "Read", input_summary: "", output_summary: "",
      status: "completed", started_at: new Date(200_000).toISOString(), completed_at: new Date(200_500).toISOString(), sort_order: 200,
    }], hooks: [], thoughts } } };
    const { container } = render(<MessageList />);
    await measureRows(container);
    expect(screen.queryByText(/^History thought \d+$/)).toBeNull();
    fireEvent.click(screen.getByTestId("work-fold"));
    await measureRows(container);
    const headRows = screen.getAllByText(/^History thought \d+$/).map((row) => row.textContent);
    expect(headRows.length).toBeLessThan(30);
    expect(headRows).toEqual(Array.from({ length: headRows.length }, (_, index) => `History thought ${index}`));
    expect(screen.queryByText("History thought 199")).toBeNull();
    readAt(screen.getByTestId("transcript-viewport"), 20_000);
    await measureRows(container);
    const tailRows = screen.getAllByText(/^History thought \d+$/);
    expect(tailRows.length).toBeLessThan(30);
    expect(screen.queryByText("History thought 0")).toBeNull();
    expect(screen.getByText("History thought 199")).toBeInTheDocument();
  });

  const foldRemembered = () => recallScrollPosition("thread-A")?.expandedGroups?.has("work-fold:answer") === true;

  it("opens a settling turn's fold for this visit when the reader is inside its rows", async () => {
    fakeAnimationFrames();
    const thoughts = Array.from({ length: 40 }, (_, index) => ({
      text: `Live thought ${index}`, startedAt: index * 1000, endedAt: index * 1000 + 500, isExplicitNonFinal: true,
    }));
    const prompt = { ...createMockMessage({ id: "prompt", thread_id: "thread-A", sequence: 0, content: "Request" }), role: "user" as const };
    messagesValue = [prompt];
    runningThreadIdsValue = new Set(["thread-A"]);
    const toolCalls = [{ id: "read", toolName: "Read", toolInput: {}, output: "done", isError: false, isComplete: true, startedAt: 40_000, completedAt: 40_500 }];
    recordOverridesByThread["thread-A"] = { runtimePhase: "running", thoughtSegments: thoughts, toolCalls };
    const { container, rerender } = render(<MessageList />);
    await measureRows(container);
    const viewport = screen.getByTestId("transcript-viewport");
    // Before the answer starts the work rows are inline; stay inside them while keeping the header in the virtual window.
    readAt(viewport, 300);
    const before = recallScrollPosition("thread-A")?.rowAnchor;
    expect(before?.key).toMatch(/^narrative:/);

    // The answer starting folds the work, so the fold opens for the reader who was inside it.
    messagesValue = [prompt, { ...createMockMessage({ id: "answer", thread_id: "thread-A", sequence: 1, content: "Answer" }), role: "assistant" as const }];
    recordOverridesByThread["thread-A"] = { runtimePhase: "running", currentTurnMessageId: "answer", thoughtSegments: thoughts, toolCalls };
    act(() => rerender(<MessageList />));
    await measureRows(container);
    expect(container.querySelector(`[data-transcript-key="${before?.key}"]`)).not.toBeNull();
    expect(recallScrollPosition("thread-A")?.rowAnchor).toEqual(before);

    runningThreadIdsValue = new Set();
    recordOverridesByThread["thread-A"] = { runtimePhase: "idle", currentTurnMessageId: "answer", thoughtSegments: thoughts, toolCalls };
    act(() => rerender(<MessageList />));
    await measureRows(container);

    expect(screen.getByTestId("work-fold")).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector(`[data-transcript-key="${before?.key}"]`)).not.toBeNull();
    expect(recallScrollPosition("thread-A")?.rowAnchor).toEqual(before);

    readAt(viewport, viewport.scrollTop + 10);
    expect(foldRemembered()).toBe(false);
    fireEvent.click(screen.getByTestId("work-fold"));
    expect(screen.getByTestId("work-fold")).toHaveAttribute("aria-expanded", "false");
    readAt(viewport, viewport.scrollTop + 10);
    expect(foldRemembered()).toBe(false);
    fireEvent.click(screen.getByTestId("work-fold"));
    readAt(viewport, viewport.scrollTop + 10);
    expect(foldRemembered()).toBe(true);
  });

  it("glides a new live row once and does not replay it after a virtual remount", async () => {
    fakeAnimationFrames();
    vi.spyOn(Date, "now").mockReturnValue(1000);
    messagesValue = [{ id: "prompt", sequence: 0, role: "user", content: "Request" }];
    runningThreadIdsValue = new Set(["thread-A"]);
    recordOverridesByThread["thread-A"] = { runtimePhase: "running" };
    const { container, rerender } = render(<MessageList />);
    await measureRows(container);
    expect(container.querySelector(".animate-block-glide")).toBeNull();
    messagesValue = [...messagesValue, { id: "live-row", sequence: 1, role: "assistant", content: "New answer" }];
    act(() => rerender(<MessageList />));
    await measureRows(container);
    const entered = container.querySelector(".animate-block-glide");
    expect(entered?.textContent).toContain("New answer");
    act(() => rerender(<MessageList />));
    expect(container.querySelector(".animate-block-glide")).toBe(entered);
    const live = messagesValue;
    messagesValue = live.slice(0, 1);
    act(() => rerender(<MessageList />));
    messagesValue = live;
    act(() => rerender(<MessageList />));
    await measureRows(container);
    expect(screen.getByText("New answer")).toBeInTheDocument();
    expect(container.querySelector(".animate-block-glide")).toBeNull();
  });

  it("adds live rows without glide when reduced motion is preferred", async () => {
    fakeAnimationFrames();
    vi.stubGlobal("matchMedia", (query: string): MediaQueryList => ({
      matches: query === "(prefers-reduced-motion: reduce)", media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
    }));
    messagesValue = [{ id: "prompt", sequence: 0, role: "user", content: "Request" }];
    runningThreadIdsValue = new Set(["thread-A"]);
    recordOverridesByThread["thread-A"] = { runtimePhase: "running" };
    const { container, rerender } = render(<MessageList />);
    messagesValue = [...messagesValue, { id: "live-row", sequence: 1, role: "assistant", content: "New answer" }];
    act(() => rerender(<MessageList />));
    await measureRows(container);
    expect(screen.getByText("New answer")).toBeInTheDocument();
    expect(container.querySelector(".animate-block-glide")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("holds reading posture on append until the user returns to the tail", async () => {
    fakeAnimationFrames();
    messagesValue = transcriptRows();
    const { container, rerender } = render(<MessageList />);
    await measureRows(container);
    const viewport = screen.getByTestId("transcript-viewport");
    readAt(viewport, 125);
    messagesValue = [...messagesValue, { id: "new", sequence: 12 }];
    act(() => rerender(<MessageList />));
    await measureRows(container);
    expect(viewport.scrollTop).toBe(125);
    expect(recallScrollTop("thread-A")).toBe(125);
    viewport.scrollTop = 500;
    fireEvent.scroll(viewport);
    const tail = container.querySelector('[data-transcript-key="new"]')!;
    act(() => LayoutObserver.resize(tail, 180));
    await flushMeasurement();
    expect(viewport.scrollTop).toBe(580);
  });

  it("waits for hydration and then positions the completed transcript at its measured tail", async () => {
    fakeAnimationFrames();
    loadingValue = true;
    messagesValue = [];
    const { container, rerender } = render(<MessageList />);
    expect(container.querySelector("[data-message-id]")).toBeNull();
    loadingValue = false;
    messagesValue = transcriptRows();
    act(() => rerender(<MessageList />));
    await measureRows(container);
    expect(screen.getByTestId("transcript-viewport").scrollTop).toBe(400);
    expect(container.querySelector('[data-message-id="thread-A-11"]')).not.toBeNull();
  });

  it("tops up an underfilled transcript with older history until it covers the viewport", async () => {
    fakeAnimationFrames();
    messagesValue = transcriptRows().slice(0, 8);
    hasMoreMessagesValue = true;
    loadOlderMessagesSpy.mockImplementation(async () => {
      messagesValue = [
        ...Array.from({ length: 10 }, (_, index) => ({
          id: `older-${index}`, thread_id: "thread-A", sequence: -10 + index,
          role: "assistant" as const, content: `Older ${index}`,
        })),
        ...messagesValue,
      ];
      hasMoreMessagesValue = false;
      return "loaded";
    });
    const { container, rerender } = render(<MessageList />);
    await waitFor(() => expect(loadOlderMessagesSpy).toHaveBeenCalledWith("thread-A"));
    act(() => rerender(<MessageList />));
    await measureRows(container);
    expect(loadOlderMessagesSpy).toHaveBeenCalledTimes(1);
  });

  it("tops up again after the record trims a kept transcript back to its tail", async () => {
    fakeAnimationFrames();
    const message = (sequence: number) => ({
      id: `thread-A-${sequence}`, thread_id: "thread-A", sequence,
      role: "assistant" as const, content: `Message ${sequence}`,
    });
    messagesValue = [message(10), message(11)];
    hasMoreMessagesValue = true;
    loadOlderMessagesSpy.mockImplementation(async () => {
      messagesValue = [message(messagesValue[0]!.sequence - 1), ...messagesValue];
      return "loaded";
    });
    const { container, rerender } = render(<MessageList />);
    for (let pages = 1; pages <= 3; pages += 1) {
      await waitFor(() => expect(loadOlderMessagesSpy).toHaveBeenCalledTimes(pages));
      act(() => rerender(<MessageList />));
      await measureRows(container);
    }
    expect(loadOlderMessagesSpy).toHaveBeenCalledTimes(3);

    messagesValue = messagesValue.slice(-2);
    act(() => rerender(<MessageList />));
    await measureRows(container);
    await waitFor(() => expect(loadOlderMessagesSpy).toHaveBeenCalledTimes(4));
  });

  it("keeps topping up after loads that another request already owned", async () => {
    fakeAnimationFrames();
    messagesValue = [10, 11].map((sequence) => ({
      id: `thread-A-${sequence}`, thread_id: "thread-A", sequence,
      role: "assistant" as const, content: `Message ${sequence}`,
    }));
    hasMoreMessagesValue = true;
    loadOlderMessagesSpy.mockResolvedValue("skipped");
    const { container, rerender } = render(<MessageList />);
    await measureRows(container);
    for (let skips = 1; skips <= 3; skips += 1) {
      await waitFor(() => expect(loadOlderMessagesSpy).toHaveBeenCalledTimes(skips));
      await act(async () => {});
      // The request that owned the page publishes its loading flag, then gives the page up uncommitted.
      recordOverridesByThread["thread-A"] = { isLoadingMore: true };
      act(() => rerender(<MessageList />));
      recordOverridesByThread = {};
      act(() => rerender(<MessageList />));
    }
    await waitFor(() => expect(loadOlderMessagesSpy).toHaveBeenCalledTimes(4));
  });

  it("loads older and newer history only after a gesture reaches its boundary", async () => {
    fakeAnimationFrames();
    // Tall content keeps the viewport-fill effect out and leaves room to sit
    // more than one viewport-height away from the bottom boundary.
    messagesValue = Array.from({ length: 30 }, (_, sequence) => ({
      id: `thread-A-${sequence}`, thread_id: "thread-A", sequence,
      role: "assistant" as const, content: `Message ${sequence}`,
    }));
    hasMoreMessagesValue = hasNewerMessagesValue = true;
    const { container } = render(<MessageList />);
    await measureRows(container);
    const viewport = screen.getByTestId("transcript-viewport");
    expect(loadOlderMessagesSpy).not.toHaveBeenCalled();
    expect(loadNewerMessagesSpy).not.toHaveBeenCalled();
    readAt(viewport, 100);
    expect(loadOlderMessagesSpy).toHaveBeenCalledExactlyOnceWith("thread-A");
    fireEvent.wheel(viewport, { deltaY: 100 });
    expect(loadNewerMessagesSpy).not.toHaveBeenCalled();
    viewport.scrollTop = 2100;
    fireEvent.scroll(viewport);
    expect(loadNewerMessagesSpy).toHaveBeenCalledExactlyOnceWith("thread-A");
  });
});
