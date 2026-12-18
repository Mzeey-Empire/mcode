import { createMockMessage } from "@mcode/contracts/testing";
import { createAgentModelState, type AgentItem, type CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import { type Message } from "@mcode/contracts/models/message";
import { CanonicalAgentProgressFrameSchema } from "@mcode/contracts/models/canonical-agent-progress";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
// The thread store must load first. Every module loaded while the mock below is still importing the real transport
// receives that real transport, and the projection import reaches the store through a UI hook.
import { useThreadStore } from "./threadStore";
import { resetThreadStoreForTests } from "./thread-store-test-utils";
import { getConversationResidency } from "@/features/conversation/residency/conversation-residency";
import { projectCanonicalMessageList } from "@/features/conversation/messages/canonical-message-projection";

const loadConversationPage = vi.mocked(mockTransport.loadConversationPage);

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  getTransport: () => mockTransport,
}));

beforeEach(() => {
  vi.mocked(mockTransport.loadConversationPage).mockReset();
});

const NOW = "2026-08-14T12:00:00.000Z";

function threadRecorded(threadId: string): CanonicalAgentEventEnvelope {
  return {
    eventId: `thread-${threadId}`,
    routing: { threadId, executionId: `execution-${threadId}` },
    sourceProviderId: "codex",
    sourceIdentities: [],
    acceptedSequence: 1,
    durableRevision: 1,
    serverTimestamps: { acceptedAt: NOW, persistedAt: NOW },
    payload: {
      type: "thread.recorded",
      thread: {
        id: threadId,
        workspaceId: "workspace-1",
        rootThreadId: threadId,
        providerId: "codex",
        providerIdentities: [],
        activityState: "Active",
        conversationRevision: 1,
        rosterRevision: 0,
        createdAt: NOW,
        updatedAt: NOW,
      },
    },
  };
}

function envelope(
  threadId: string,
  eventId: string,
  acceptedSequence: number,
  durableRevision: number,
  payload: CanonicalAgentEventEnvelope["payload"],
): CanonicalAgentEventEnvelope {
  return {
    eventId,
    routing: {
      threadId,
      turnId: payload.type === "thread.recorded" ? undefined : "child-turn",
      ...(payload.type === "item.recorded" ? { itemId: payload.item.id } : {}),
      executionId: "child-execution",
    },
    sourceProviderId: "codex",
    sourceIdentities: [],
    acceptedSequence,
    durableRevision,
    serverTimestamps: { acceptedAt: NOW, persistedAt: NOW },
    payload,
  };
}

function childAnswerItem(threadId: string, id: string, content: string, sequence = 1): AgentItem {
  const answer: Message = createMockMessage({
    id: "child-answer",
    thread_id: threadId,
    role: "assistant",
    content,
    timestamp: NOW,
    sequence,
  });
  return {
    id,
    threadId,
    turnId: "child-turn",
    kind: "message",
    providerIdentities: [],
    payload: { projection: "message", message: answer },
    createdAt: NOW,
    updatedAt: NOW,
  };
}

describe("canonical agent event residency guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loadConversationPage.mockResolvedValue({ messages: [], hasMore: false, narrativeByMessage: {} });
    resetThreadStoreForTests({ currentThreadId: null, records: new Map() });
  });

  it("applies a published stop-note dismissal from an older turn without reloading", () => {
    const threadId = "parent-with-stopped-action";
    const note = createMockMessage({ id: "stop-note", thread_id: threadId, role: "system", sequence: 1,
      actionStop: { actionId: "web", actionName: "Web", runId: "stopped-run", exitCode: 1,
        startedAt: NOW, stoppedAt: NOW, causeLine: "Port occupied", tail: "Port occupied", dismissedAt: null } });
    const state = createAgentModelState();
    const recorded = threadRecorded(threadId);
    if (recorded.payload.type !== "thread.recorded") throw new Error("Missing canonical thread");
    state.threads[threadId] = recorded.payload.thread;
    const oldTurn = { id: "child-turn", threadId, executionId: "00000000-0000-4000-8000-000000000001", status: "Completed" as const,
      trigger: { kind: "user" as const }, permissionMode: "full" as const, approvalReviewMode: "manual" as const,
      approvalReviewReason: "manual-requested" as const, attemptOf: null, providerIdentities: [],
      startedAt: NOW, providerStartedAt: null, ending: null, endedAt: NOW, createdAt: NOW, updatedAt: NOW };
    state.turns[oldTurn.id] = oldTurn;
    state.turns.newer = { ...oldTurn, id: "newer", executionId: "00000000-0000-4000-8000-000000000002", status: "Running",
      endedAt: null, createdAt: "2026-08-14T12:01:00.000Z", startedAt: "2026-08-14T12:01:00.000Z" };
    useThreadStore.setState({ currentThreadId: threadId });
    useThreadStore.getState().applyCanonicalReconnectRecoveries([{
      phase: "recovery", threadId, epoch: "stop-epoch", acceptedThrough: 0, savedThrough: 0, retained: [], loss: "none",
      durable: { mode: "snapshot", threadId, snapshot: { revision: { conversationRevision: 1, rosterRevision: 0 }, state } },
    }]);
    useThreadStore.setState(({ records }) => {
      const record = records.get(threadId);
      if (!record) throw new Error("Missing parent record");
      return { records: new Map(records).set(threadId, { ...record, messages: [note] }) };
    });
    const dismissedAt = "2026-08-14T12:02:00.000Z";
    if (!note.actionStop) throw new Error("Missing stop marker");
    const dismissed = { ...note, actionStop: { ...note.actionStop, dismissedAt } };
    const event = envelope(threadId, "dismiss-stop-note", 1, 2, { type: "item.recorded", item: {
      id: "action-stop-message:stop-note", threadId, turnId: oldTurn.id, kind: "message", providerIdentities: [],
      payload: { projection: "message", message: dismissed }, createdAt: NOW, updatedAt: dismissedAt,
    } });
    const { durableRevision: _durableRevision, ...accepted } = event;
    useThreadStore.getState().handleCanonicalProgress(CanonicalAgentProgressFrameSchema().parse({ phase: "accepted", threadId, epoch: "stop-epoch", from: 0, through: 1,
      events: [{ ...accepted, routing: { ...accepted.routing, executionId: oldTurn.executionId }, progressPosition: { epoch: "stop-epoch", sequence: 1 } }] }));
    expect(useThreadStore.getState().records.get(threadId)?.canonicalAgent.recoveryRequired).toBe(false);
    expect(useThreadStore.getState().records.get(threadId)?.canonicalAgent.state.items["action-stop-message:stop-note"]?.payload.message).toEqual(dismissed);
    expect(useThreadStore.getState().records.get(threadId)?.messages).toEqual([dismissed]);
    expect(loadConversationPage).not.toHaveBeenCalled();
  });

  it("restores parent activity missed before subscription without duplicating resident rows", () => {
    const threadId = "running-parent";
    const state = createAgentModelState();
    state.turns.parent = {
      id: "parent", threadId, status: "Running", trigger: { kind: "user" },
      permissionMode: "full", approvalReviewMode: "manual", approvalReviewReason: "manual-requested", attemptOf: null,
      providerIdentities: [], startedAt: NOW, providerStartedAt: null, ending: null, endedAt: null, createdAt: NOW, updatedAt: NOW,
    };
    state.items.tool = {
      id: "tool", threadId, turnId: "parent", kind: "tool-call", providerIdentities: [], createdAt: NOW, updatedAt: NOW,
      payload: { projection: "narrativeRecovery", narrative: { kind: "toolCall", record: {
        id: "missed-read", message_id: "", parent_tool_call_id: null, tool_name: "Read", input_summary: "{}", output_summary: "recovered output",
        status: "completed", started_at: NOW, completed_at: NOW, sort_order: 1,
      } } },
    };
    state.items.thought = {
      id: "thought", threadId, turnId: "parent", kind: "reasoning", providerIdentities: [], createdAt: NOW, updatedAt: NOW,
      payload: { projection: "narrativeRecovery", narrative: { kind: "narrationSegment", record: {
        id: "missed-thought", message_id: "", text: "Before the read", started_at: NOW, ended_at: NOW, sort_order: 0,
      } } },
    };
    const recovery = { mode: "snapshot" as const, threadId, snapshot: {
      revision: { conversationRevision: 1, rosterRevision: 0 }, state,
    } };
    useThreadStore.getState().applyCanonicalReconnectRecoveries([recovery]);
    useThreadStore.getState().applyCanonicalReconnectRecoveries([recovery]);
    const record = useThreadStore.getState().records.get(threadId)!;
    expect(record.toolCalls).toMatchObject([{ id: "missed-read", output: "recovered output", isComplete: true }]);
    expect(record.thoughtSegments).toEqual([{ id: "missed-thought", text: "Before the read", startedAt: Date.parse(NOW), endedAt: Date.parse(NOW), isExplicitNonFinal: true }]);
  });

  it.each(["narrativeRecovery", "narrationSegment"])("restores a completed retained %s response exactly once without replaying live effects", (projection) => {
    const threadId = "completed-parent";
    const executionId = "00000000-0000-4000-8000-000000000001";
    resetThreadStoreForTests({ currentThreadId: threadId });
    const state = createAgentModelState();
    state.turns.parent = { id: "parent", threadId, executionId, status: "Running", trigger: { kind: "user" },
      permissionMode: "full", approvalReviewMode: "manual", approvalReviewReason: "manual-requested", attemptOf: null, providerIdentities: [],
      startedAt: NOW, providerStartedAt: null, ending: null, endedAt: null, createdAt: NOW, updatedAt: NOW };
    const tail = [
      { eventId: "retained-answer", routing: { threadId, turnId: "parent", executionId, itemId: "answer" }, sourceProviderId: "codex", sourceIdentities: [],
        acceptedSequence: 1, progressPosition: { epoch: "runtime-1", sequence: 1 }, serverTimestamps: { acceptedAt: NOW },
        payload: { type: "item.recorded" as const, item: { id: "answer", threadId, turnId: "parent", kind: "reasoning" as const,
          providerIdentities: [], createdAt: NOW, updatedAt: NOW, payload: projection === "narrativeRecovery" ? { projection, narrative: { kind: "narrationSegment", record: {
            id: "answer-text", message_id: "", text: "Recovered before saving", started_at: NOW, ended_at: NOW, sort_order: 0, is_final_response: 1,
          } } } : { projection, record: { id: "answer-text", message_id: "", text: "Recovered before saving", started_at: NOW, ended_at: NOW, sort_order: 0, is_final_response: 1 } } } } },
      { eventId: "retained-message", routing: { threadId, turnId: "parent", executionId, itemId: "answer-message" }, sourceProviderId: "codex", sourceIdentities: [],
        acceptedSequence: 2, progressPosition: { epoch: "runtime-1", sequence: 2 }, serverTimestamps: { acceptedAt: NOW },
        payload: { type: "item.recorded" as const, item: { ...childAnswerItem(threadId, "answer-message", "Recovered before saving"), turnId: "parent" } } },
      { eventId: "retained-terminal", routing: { threadId, turnId: "parent", executionId }, sourceProviderId: "codex", sourceIdentities: [],
        acceptedSequence: 3, progressPosition: { epoch: "runtime-1", sequence: 3 }, serverTimestamps: { acceptedAt: NOW },
        payload: { type: "turn.completed" as const, endedAt: NOW } },
    ];
    const recovery = { phase: "recovery" as const, threadId, epoch: "runtime-1", acceptedThrough: 3, savedThrough: 0, retained: tail, loss: "none" as const,
      durable: { mode: "snapshot" as const, threadId, snapshot: { revision: { conversationRevision: 1, rosterRevision: 0 }, state } } };
    useThreadStore.getState().applyCanonicalReconnectRecoveries([recovery]);
    useThreadStore.getState().applyCanonicalReconnectRecoveries([recovery]);
    const record = useThreadStore.getState().records.get(threadId);
    expect(record?.runtimePhase).toBe("completed");
    expect(record?.messages.filter((message) => message.content === "Recovered before saving")).toHaveLength(1);
    expect(loadConversationPage).not.toHaveBeenCalled();
  });

  it("does not append a recovered prompt after its answer while a leased transcript is unloaded", async () => {
    const threadId = "unloaded-child";
    resetThreadStoreForTests({ currentThreadId: "selected-parent" });
    const residency = getConversationResidency();
    residency.mountDisplayConversation(threadId);
    await Promise.resolve();
    const publishedSequences: number[][] = [];
    const unsubscribe = useThreadStore.subscribe((store) => {
      publishedSequences.push(store.records.get(threadId)?.messages.map((message) => message.sequence) ?? []);
    });
    try {
      expect(useThreadStore.getState().records.get(threadId)).toMatchObject({ messages: [], loading: true });
      const state = createAgentModelState();
      state.turns["child-turn"] = {
        id: "child-turn", threadId, status: "Completed", trigger: { kind: "user" },
        permissionMode: "full", approvalReviewMode: "manual", approvalReviewReason: "manual-requested", attemptOf: null,
        providerIdentities: [], startedAt: NOW, providerStartedAt: null, ending: null, endedAt: NOW, createdAt: NOW, updatedAt: NOW,
      };
      state.items.prompt = {
        id: "prompt", threadId, turnId: "child-turn", kind: "message", providerIdentities: [], createdAt: NOW, updatedAt: NOW,
        payload: { projection: "message", message: createMockMessage({
          id: "child-prompt", thread_id: threadId, role: "user", content: "Child task", sequence: 1,
        }) },
      };
      state.items.answer = childAnswerItem(threadId, "answer", "Child answer", 2);

      useThreadStore.getState().applyCanonicalReconnectRecoveries([{
        phase: "recovery", threadId, epoch: "child-epoch", acceptedThrough: 0, savedThrough: 0, retained: [], loss: "none",
        durable: { mode: "snapshot", threadId, snapshot: { revision: { conversationRevision: 1, rosterRevision: 0 }, state } },
      }]);

      expect(publishedSequences).not.toContainEqual([2, 1]);
      expect(useThreadStore.getState().records.get(threadId)?.messages.map((message) => message.sequence)).toEqual([2]);
    } finally {
      unsubscribe();
      residency.unmountDisplayConversation(threadId);
    }
  });

  it("rejects a late child push after its display lease is released", () => {
    const threadId = "child-released";
    const residency = getConversationResidency();

    residency.mountDisplayConversation(threadId);
    residency.unmountDisplayConversation(threadId);
    useThreadStore.getState().handleCanonicalAgentEvents(threadId, [threadRecorded(threadId)]);

    expect(useThreadStore.getState().records.has(threadId)).toBe(false);
  });

  it("accepts canonical events for selected and leased transcripts", () => {
    const selectedThreadId = "selected-thread";
    useThreadStore.setState({ currentThreadId: selectedThreadId });
    useThreadStore.getState().handleCanonicalAgentEvents(
      selectedThreadId,
      [threadRecorded(selectedThreadId)],
    );

    const leasedThreadId = "leased-thread";
    const residency = getConversationResidency();
    residency.mountDisplayConversation(leasedThreadId);
    useThreadStore.getState().handleCanonicalAgentEvents(
      leasedThreadId,
      [threadRecorded(leasedThreadId)],
    );

    expect(useThreadStore.getState().records.has(selectedThreadId)).toBe(true);
    expect(useThreadStore.getState().records.has(leasedThreadId)).toBe(true);
    residency.unmountDisplayConversation(leasedThreadId);
  });

  it("refreshes a leased canonical child through the resident projection path", async () => {
    const parentThreadId = "parent-thread";
    const childThreadId = "leased-child";
    useThreadStore.setState({ currentThreadId: parentThreadId });
    const residency = getConversationResidency();
    await residency.mountDisplayConversation(childThreadId);
    loadConversationPage.mockClear();

    useThreadStore.getState().handleCanonicalAgentEvents(
      childThreadId,
      [threadRecorded(childThreadId)],
    );

    await vi.waitFor(() => expect(loadConversationPage).toHaveBeenCalledWith(childThreadId, expect.any(Number)));
    residency.unmountDisplayConversation(childThreadId);
  });

  it("keeps one rendered child answer while canonical updates grow before completion", () => {
    const threadId = "child-thread";
    useThreadStore.setState({ currentThreadId: threadId });
    useThreadStore.getState().handleCanonicalAgentEvents(threadId, [
      threadRecorded(threadId),
      envelope(threadId, "turn-created", 2, 1, {
        type: "turn.created",
        turn: {
          id: "child-turn",
          threadId,
          status: "Pending",
          trigger: { kind: "child", sourceThreadId: "parent-thread", sourceTurnId: "parent-turn" },
          permissionMode: "full",
          approvalReviewMode: "manual",
          approvalReviewReason: "manual-requested", attemptOf: null,
          providerIdentities: [],
          startedAt: null, providerStartedAt: null, ending: null,
          endedAt: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
      }),
      envelope(threadId, "turn-started", 3, 1, { type: "turn.started", startedAt: NOW }),
    ]);

    useThreadStore.getState().handleCanonicalAgentEvents(threadId, [
      envelope(threadId, "child-answer-first", 4, 2, {
        type: "item.recorded",
        item: childAnswerItem(threadId, "child-answer-first", "First chunk"),
      }),
    ]);
    let projection = projectCanonicalMessageList({
      threadId,
      state: useThreadStore.getState().records.get(threadId)!.canonicalAgent.state,
      messages: [],
      toolCalls: [],
      thoughtSegments: [],
    });
    expect(useThreadStore.getState().records.get(threadId)!.canonicalAgent.recoveryRequired).toBe(false);
    expect(Object.keys(useThreadStore.getState().records.get(threadId)!.canonicalAgent.state.items)).toEqual(["child-answer-first"]);
    expect(projection?.messages.map((message) => [message.id, message.content])).toEqual([
      ["child-answer", "First chunk"],
    ]);
    expect(projection?.streamingText).toBeUndefined();

    useThreadStore.getState().handleCanonicalAgentEvents(threadId, [
      envelope(threadId, "child-answer-second", 5, 3, {
        type: "item.recorded",
        item: childAnswerItem(threadId, "child-answer-second", "First chunk, second chunk"),
      }),
    ]);
    projection = projectCanonicalMessageList({
      threadId,
      state: useThreadStore.getState().records.get(threadId)!.canonicalAgent.state,
      messages: [],
      toolCalls: [],
      thoughtSegments: [],
    });
    expect(projection?.messages.map((message) => [message.id, message.content])).toEqual([
      ["child-answer", "First chunk, second chunk"],
    ]);
    expect(projection?.streamingText).toBeUndefined();

    useThreadStore.getState().handleCanonicalAgentEvents(threadId, [
      envelope(threadId, "turn-completed", 6, 4, { type: "turn.completed", endedAt: NOW }),
    ]);
    projection = projectCanonicalMessageList({
      threadId,
      state: useThreadStore.getState().records.get(threadId)!.canonicalAgent.state,
      messages: [],
      toolCalls: [],
      thoughtSegments: [],
    });
    expect(projection?.messages.map((message) => message.content)).toEqual(["First chunk, second chunk"]);
    expect(projection?.streamingText).toBeUndefined();
  });
});
