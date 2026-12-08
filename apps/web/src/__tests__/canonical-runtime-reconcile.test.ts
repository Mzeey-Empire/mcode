// @vitest-environment jsdom
import { createMockMessage, createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import { createElement } from "react";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { createAgentModelState, reduceAgentEventBatch, type AgentItem, type CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import { type Message } from "@mcode/contracts/models/message";
import { type TurnSavingStatus } from "@mcode/contracts/models/turn-runtime";
import { isThreadExecuting, sendQueuedMessage, useThreadStore } from "@/stores/threadStore";
import { useQueueStore } from "@/stores/queueStore";
import { useToastStore } from "@/stores/toastStore";
import { sendComposerThreadMessage } from "@/features/conversation/composer/submission/composer-thread-message";
import { Composer } from "@/features/conversation/composer/Composer";
import { useRevertTurnDisabledReason } from "@/features/conversation/turn-revert/TurnRevertBarConfirm";
import { render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createDefaultComposerAgentSelection } from "@/features/conversation/composer/draft/composer-selection-state";
import { getThreadRuntimePhase, isThreadStopPending } from "@/stores/thread-lifecycle";
import {
  resetThreadStoreForTests,
  seedThreadRecord,
  readThreadField,
} from "@/stores/thread-store-test-utils";
import { clearRecordCache } from "@/features/conversation/hydration/record-cache";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useComposerDraftStore } from "@/stores/composerDraftStore";
import { mockTransport } from "./mocks/transport";
import { hydrateRunningThreadsFromServer } from "@/transport/ws-transport";

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  getTransport: () => mockTransport,
}));

const THREAD_ID = "thread-1";
const TURN_ID = "turn-1";
const EXECUTION_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_EXECUTION_ID = "00000000-0000-4000-8000-000000000099";
const NOW = "2026-08-11T12:00:00.000Z";

function envelope(
  eventId: string,
  acceptedSequence: number,
  executionId: string,
  payload: CanonicalAgentEventEnvelope["payload"],
): CanonicalAgentEventEnvelope {
  return {
    eventId,
    routing: {
      threadId: THREAD_ID,
      turnId: payload.type === "thread.recorded" ? undefined : TURN_ID,
      itemId: payload.type === "item.recorded" ? payload.item.id : undefined,
      executionId,
    },
    sourceProviderId: "codex",
    sourceIdentities: [],
    acceptedSequence,
    durableRevision: acceptedSequence,
    serverTimestamps: { acceptedAt: NOW, persistedAt: NOW },
    payload,
  };
}

function turnEvents(executionId: string, terminal?: "completed" | "interrupted"): CanonicalAgentEventEnvelope[] {
  const events: CanonicalAgentEventEnvelope[] = [
    envelope("e1", 1, executionId, {
      type: "thread.recorded",
      thread: {
        id: THREAD_ID,
        workspaceId: "workspace-1",
        rootThreadId: THREAD_ID,
        providerId: "codex",
        providerIdentities: [],
        activityState: "Active",
        conversationRevision: 1,
        rosterRevision: 0,
        createdAt: NOW,
        updatedAt: NOW,
      },
    }),
    envelope("e2", 2, executionId, {
      type: "turn.created",
      turn: {
        id: TURN_ID,
        threadId: THREAD_ID,
        status: "Pending",
        trigger: { kind: "user" },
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
    envelope("e3", 3, executionId, { type: "turn.started", startedAt: NOW }),
  ];
  if (terminal === "completed") {
    events.push(envelope("e4", 4, executionId, { type: "turn.completed", endedAt: NOW }));
  } else if (terminal === "interrupted") {
    events.push(envelope("e4", 4, executionId, { type: "turn.interrupted", endedAt: NOW, reason: "restart" }));
  }
  return events;
}

function seedRuntime(phase: "running" | "idle", turnExecutionId: string | null, running: boolean) {
  useThreadStore.setState({
    records: seedThreadRecord(THREAD_ID, { runtimePhase: phase, turnExecutionId }),
    runningThreadIds: running ? new Set([THREAD_ID]) : new Set(),
  });
}

function stopPending(): boolean {
  const state = useThreadStore.getState();
  return isThreadStopPending(THREAD_ID, state.records.get(THREAD_ID), state.pendingStopCounts[THREAD_ID] ?? 0);
}

function promptAdmission(prompt: Message): CanonicalAgentEventEnvelope[] {
  return [...turnEvents(EXECUTION_ID), envelope("user-message", 4, EXECUTION_ID, {
    type: "item.recorded", item: { id: `message:${prompt.id}`, threadId: THREAD_ID, turnId: TURN_ID,
      kind: "message", providerIdentities: [], createdAt: NOW, updatedAt: NOW,
      payload: { projection: "message", message: prompt } },
  })];
}

async function sendOptimisticPrompt(content: string): Promise<Message> {
  vi.mocked(mockTransport.sendMessage).mockResolvedValueOnce(undefined);
  expect(await useThreadStore.getState().sendMessage(THREAD_ID, content)).toEqual({ sent: true });
  const prompt = readThreadField(THREAD_ID, (record) => record.messages.at(-1));
  if (!prompt || prompt.role !== "user") throw new Error("missing optimistic prompt");
  return prompt;
}

/** Holds animation frames until the returned drain runs them, so paced canonical progress stays queued. */
function holdAnimationFrames(): () => void {
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frameId += 1;
    frames.set(frameId, callback);
    return frameId;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => { frames.delete(id); });
  return () => {
    while (frames.size > 0) {
      const next = frames.entries().next().value;
      if (!next) break;
      frames.delete(next[0]);
      next[1](performance.now());
    }
  };
}

function pendingSave(accepted: number, saved: number): TurnSavingStatus {
  return { threadId: THREAD_ID, executionId: EXECUTION_ID, mode: "saving",
    accepted: { epoch: "runtime-1", sequence: accepted }, saved: { epoch: "runtime-1", sequence: saved },
    pendingEvents: accepted - saved, pendingBytes: 128, oldestPendingAt: NOW };
}

describe("canonical runtime reconciliation", () => {
  beforeEach(() => {
    clearRecordCache();
    resetThreadStoreForTests();
    vi.clearAllMocks();
    vi.mocked(mockTransport.sendMessage).mockReset();
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it("restores a background run whose start was missed during a socket drop", async () => {
    seedRuntime("idle", null, false);
    useThreadStore.setState({ currentThreadId: "other-thread" });
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, turnEvents(EXECUTION_ID, "completed"));
    await hydrateRunningThreadsFromServer(async () => [
      { threadId: THREAD_ID, turnExecutionId: OTHER_EXECUTION_ID, phase: "running" },
    ]);
    expect(isThreadExecuting(THREAD_ID)).toBe(true);
  });

  it.each(["running", "completed"] as const)(
    "preserves a background start that overtakes a reconnect snapshot of the %s previous turn",
    async (phase) => {
      seedRuntime("idle", null, false);
      useThreadStore.setState({ currentThreadId: "other-thread" });
      useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, turnEvents(EXECUTION_ID, "completed"));
      expect(readThreadField(THREAD_ID, (record) => record.canonicalAgent.state.turns[TURN_ID]?.status)).toBe("Completed");
      let resolveSnapshot: (value: unknown) => void = () => { throw new Error("RPC not started"); };
      const hydration = hydrateRunningThreadsFromServer(() => new Promise((resolve) => { resolveSnapshot = resolve; }));
      useThreadStore.getState().handleAgentEvent({ type: "turnStarted", threadId: THREAD_ID,
        turnExecutionId: OTHER_EXECUTION_ID });
      expect(isThreadExecuting(THREAD_ID)).toBe(true);
      resolveSnapshot([{ threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, phase }]);
      await hydration;
      expect(isThreadExecuting(THREAD_ID)).toBe(true);
      expect(readThreadField(THREAD_ID, (record) => record.turnExecutionId)).toBe(OTHER_EXECUTION_ID);
    },
  );

  it("holds Stopping when its Stop snapshot overtakes canonical progress", async () => {
    seedRuntime("running", EXECUTION_ID, true);
    const events = turnEvents(EXECUTION_ID);
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, events);
    vi.mocked(mockTransport.stopAgent).mockResolvedValueOnce({ threadId: THREAD_ID, turnExecutionId: EXECUTION_ID,
      status: "cancelled", dispatchState: "dispatched",
      snapshot: { threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, phase: "cancelled" } });
    await useThreadStore.getState().stopAgent(THREAD_ID);
    expect(stopPending()).toBe(true);
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, [envelope("late-checkpoint", 4, EXECUTION_ID,
      { type: "execution.checkpoint", operationKind: "stop-requested" })]);
    expect(stopPending()).toBe(true);
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, [envelope("cancelled", 5, EXECUTION_ID,
      { type: "turn.cancelled", endedAt: NOW, reason: "Turn cancelled", stop: { by: "user" } })]);
    expect(isThreadExecuting(THREAD_ID)).toBe(false);
    expect(stopPending()).toBe(false);
  });

  it("releases the Composer gate in the same state update as canonical cancellation, before the Stop RPC returns", async () => {
    seedRuntime("running", EXECUTION_ID, true);
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, turnEvents(EXECUTION_ID));
    let finishStop: (() => void) | undefined;
    vi.mocked(mockTransport.stopAgent).mockImplementationOnce(() => new Promise((resolve) => {
      finishStop = () => resolve({ threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, status: "cancelled", dispatchState: "dispatched",
        snapshot: { threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, phase: "cancelled" } });
    }));
    const stopping = useThreadStore.getState().stopAgent(THREAD_ID);
    try {
      useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, [envelope("cancelled", 4, EXECUTION_ID,
        { type: "turn.cancelled", endedAt: NOW, reason: "Turn cancelled", stop: { by: "user" } })]);
      expect(readThreadField(THREAD_ID, (record) => getThreadRuntimePhase(THREAD_ID, record))).toBe("cancelled");
      expect(isThreadExecuting(THREAD_ID)).toBe(false);
      expect(stopPending()).toBe(false);
      useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD_ID, turnExecutionId: OTHER_EXECUTION_ID, phase: "running" });
      expect(stopPending()).toBe(false);
    } finally {
      finishStop?.();
      await stopping;
    }
    expect(readThreadField(THREAD_ID, (record) => record.turnExecutionId)).toBe(OTHER_EXECUTION_ID);
    expect(readThreadField(THREAD_ID, (record) => getThreadRuntimePhase(THREAD_ID, record))).toBe("running");
  });

  it.each(["cancelled", "interrupted"] as const)("reconciles a user stop with queued progress and a %s Ended", (outcome) => {
    seedRuntime("running", EXECUTION_ID, true);
    useThreadStore.setState({ currentThreadId: THREAD_ID });
    const drainFrames = holdAnimationFrames();
    const epoch = "user-stop";
    const events = turnEvents(EXECUTION_ID);
    let receivedThrough = 0;
    const deliver = () => {
      const fresh = events.slice(receivedThrough).map(({ durableRevision: _revision, ...event }) => ({
        ...event, progressPosition: { epoch, sequence: event.acceptedSequence },
      }));
      useThreadStore.getState().handleCanonicalProgress({ phase: "accepted", threadId: THREAD_ID,
        epoch, from: receivedThrough, through: events.length, events: fresh });
      receivedThrough = events.length;
    };
    deliver();
    let content = "";
    for (let number = 1; number <= 54; number += 1) {
      const delta = `${number}\n`;
      content += delta;
      events.push(envelope(`text-${number}`, events.length + 1, EXECUTION_ID, { type: "item.recorded", item: {
        id: `assistant-response-text:${EXECUTION_ID}`, threadId: THREAD_ID, turnId: TURN_ID, kind: "message",
        providerIdentities: [], createdAt: NOW, updatedAt: NOW,
        payload: { projection: "assistantText", content, isStreaming: true },
      } }));
      events.push(envelope(`delta-${number}`, events.length + 1, EXECUTION_ID, { type: "publication.recorded",
        publicationId: String(number), event: { type: "textDelta", threadId: THREAD_ID,
          turnExecutionId: EXECUTION_ID, delta, isFinalResponse: true } }));
      deliver();
      if (number <= 26) drainFrames();
    }
    const response = createMockMessage({ id: "stopped-answer", thread_id: THREAD_ID, role: "assistant",
      content: "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19\n20\n21\n22\n23\n24\n25\n26\n27\n28\n29\n30\n31\n32\n33\n34\n35\n36\n37\n38\n39\n40\n41\n42\n43\n44\n45\n46\n47\n48\n49\n50\n51\n52\n53\n54",
      sequence: 2, outcome: "cancelled", outcomeExecutionId: EXECUTION_ID });
    const terminalPayloads: CanonicalAgentEventEnvelope["payload"][] = [
      { type: "execution.checkpoint", operationKind: "stop-requested" },
      { type: "item.recorded", item: { id: `message:${response.id}`, threadId: THREAD_ID, turnId: TURN_ID,
        kind: "message", providerIdentities: [], createdAt: NOW, updatedAt: NOW,
        payload: { projection: "message", message: response } } },
      { type: "turn.response-bound", messageId: response.id, outcome: "cancelled", endedAt: NOW },
      { type: "turn.cancelled", endedAt: NOW, reason: "Turn cancelled", stop: { by: "user" } },
      { type: "publication.recorded", publicationId: "55", event: { type: "ended", threadId: THREAD_ID,
        turnExecutionId: EXECUTION_ID, outcome } },
    ];
    for (const payload of terminalPayloads) events.push(envelope(`stop-${events.length}`, events.length + 1, EXECUTION_ID, payload));
    deliver();
    useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, phase: "cancelled" });
    useThreadStore.getState().handleCanonicalProgress({ phase: "saved", threadId: THREAD_ID, epoch,
      through: events.length, revision: { conversationRevision: events.length, rosterRevision: 0 },
      events: events.map((event) => ({ ...event, progressPosition: { epoch, sequence: event.acceptedSequence } })) });
    useThreadStore.getState().handleTurnPersisted({ threadId: THREAD_ID, messageId: response.id,
      settledMessage: { id: response.id, sequence: 2 }, executionId: EXECUTION_ID, outcome: "cancelled",
      toolCallCount: 0 });
    drainFrames();

    const record = readThreadField(THREAD_ID, (current) => current);
    expect(record.messages.filter((message) => message.role === "assistant")).toEqual([expect.objectContaining({
      content: response.content, outcome: "cancelled", outcomeExecutionId: EXECUTION_ID,
    })]);
    expect(record.streaming).toBe("");
    expect(record.streamingPreview).toBe("");
    expect(record.responseTextIsStreaming).toBe(false);
  });

  // Canonical progress waits for a frame (a throttled timer while minimized), but turn.persisted
  // applies on arrival, so a turn's saved signal can land before the answer it saves.
  it.each([
    { first: "finished before the window opened", next: "before" },
    { first: "finished before the window opened", next: "after" },
    { first: "was saved before its answer arrived", next: "before" },
  ] as const)("keeps the first answer when it $first and the next turn's saved signal arrives $next its answer", async ({ first, next }) => {
    seedRuntime("idle", null, false);
    useThreadStore.setState({ currentThreadId: THREAD_ID });
    const drainFrames = holdAnimationFrames();
    const epoch = "runtime-1";
    const events: CanonicalAgentEventEnvelope[] = [];
    let receivedThrough = 0;
    // One frame per event, as the server streams them; a burst of frames queues behind the frame pacer.
    const deliver = () => {
      for (const { durableRevision: _revision, ...event } of events.slice(receivedThrough)) {
        useThreadStore.getState().handleCanonicalProgress({ phase: "accepted", threadId: THREAD_ID, epoch,
          from: receivedThrough, through: receivedThrough + 1,
          events: [{ ...event, progressPosition: { epoch, sequence: event.acceptedSequence } }] });
        receivedThrough += 1;
      }
    };
    const save = () => useThreadStore.getState().handleCanonicalProgress({ phase: "saved", threadId: THREAD_ID, epoch,
      through: events.length, revision: { conversationRevision: events.length, rosterRevision: 0 },
      events: events.map((event) => ({ ...event, progressPosition: { epoch, sequence: event.acceptedSequence } })) });
    const answeredTurn = async (turnId: string, executionId: string, content: string, answer: string) => {
      const prompt = await sendOptimisticPrompt(content);
      const record = (eventId: string, payload: CanonicalAgentEventEnvelope["payload"]) => {
        const event = envelope(`${turnId}:${eventId}`, events.length + 1, executionId, payload);
        events.push({ ...event, routing: { ...event.routing, turnId } });
      };
      const item = (message: Message): AgentItem => ({ id: `message:${message.id}`, threadId: THREAD_ID, turnId, kind: "message",
        providerIdentities: [], createdAt: NOW, updatedAt: NOW, payload: { projection: "message", message } });
      if (events.length === 0) events.push(...turnEvents(executionId).slice(0, 1));
      record("created", { type: "turn.created", turn: { id: turnId, threadId: THREAD_ID, status: "Pending", trigger: { kind: "user" },
        permissionMode: "full", approvalReviewMode: "manual", approvalReviewReason: "manual-requested", attemptOf: null, providerIdentities: [],
        startedAt: null, providerStartedAt: null, ending: null, endedAt: null, createdAt: NOW, updatedAt: NOW } });
      record("started", { type: "turn.started", startedAt: NOW });
      record("prompt", { type: "item.recorded", item: item(prompt) });
      for (let length = 1; length <= answer.length * 4; length += 1) {
        record(`text-${length}`, { type: "item.recorded", item: { id: `assistant-response-text:${executionId}`, threadId: THREAD_ID, turnId,
          kind: "message", providerIdentities: [], createdAt: NOW, updatedAt: NOW,
          payload: { projection: "assistantText", content: answer.repeat(4).slice(0, length), isStreaming: true } } });
      }
      const saved = createMockMessage({ id: `${turnId}:answer`, thread_id: THREAD_ID, role: "assistant", content: answer.repeat(4),
        timestamp: NOW, sequence: prompt.sequence + 1 });
      record("answer", { type: "item.recorded", item: item(saved) });
      record("bound", { type: "turn.response-bound", messageId: saved.id, outcome: "completed", endedAt: NOW });
      record("completed", { type: "turn.completed", endedAt: NOW });
      record("ended", { type: "publication.recorded", publicationId: String(events.length + 1), event: { type: "ended",
        threadId: THREAD_ID, turnExecutionId: executionId, outcome: "completed" } });
      return () => useThreadStore.getState().handleTurnPersisted({ threadId: THREAD_ID, messageId: saved.id,
        settledMessage: { id: saved.id, sequence: saved.sequence }, executionId, outcome: "completed",
        toolCallCount: 0 });
    };

    const persistFirst = await answeredTurn(TURN_ID, EXECUTION_ID, "first", "alpha");
    deliver();
    // A turn that finished before this window opened never sends this window its saved signal.
    if (first === "was saved before its answer arrived") persistFirst();
    drainFrames();
    save();

    const persistSecond = await answeredTurn("turn-2", OTHER_EXECUTION_ID, "second", "bravo");
    deliver();
    if (next === "after") drainFrames();
    persistSecond();
    drainFrames();
    save();

    expect(readThreadField(THREAD_ID, (record) => record.messages.map((message) => message.content)))
      .toEqual(["first", "alpha".repeat(4), "second", "bravo".repeat(4)]);
  });

  it("restores partial final text and a closed full answer while its native turn remains active", () => {
    const textSlot = (content: string, isStreaming: boolean) => ({ id: `assistant-response-text:${EXECUTION_ID}`,
      threadId: THREAD_ID, turnId: TURN_ID, kind: "message", providerIdentities: [], createdAt: NOW, updatedAt: NOW,
      payload: { projection: "assistantText", content, isStreaming } } satisfies import("@mcode/contracts/compat/agent-model").AgentItem);
    const prompt: Message = createMockMessage({
      id: "admitted-prompt",
      thread_id: THREAD_ID,
      role: "user",
      content: "Prompt",
      timestamp: NOW,
      sequence: 1,
    });
    const partial = [...promptAdmission(prompt), envelope("partial", 5, EXECUTION_ID, {
      type: "item.recorded", item: textSlot("Partial answer", true) })];
    const reduced = reduceAgentEventBatch(createAgentModelState(), partial);
    if (reduced.outcome !== "applied") throw new Error("Invalid partial fixture");
    seedRuntime("running", EXECUTION_ID, true);
    useThreadStore.getState().applyCanonicalReconnectRecoveries([{ mode: "snapshot", threadId: THREAD_ID,
      snapshot: { revision: { conversationRevision: 5, rosterRevision: 0 }, state: reduced.state } }]);
    expect(readThreadField(THREAD_ID, (record) => record.streaming)).toBe("Partial answer");
    expect(readThreadField(THREAD_ID, (record) => record.responseTextIsStreaming)).toBe(true);
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(true);
    const response: Message = createMockMessage({
      id: "closed-answer",
      thread_id: THREAD_ID,
      role: "assistant",
      content: "Authoritative answer",
      timestamp: NOW,
      sequence: 2,
    });
    const closed = [envelope("closed", 6, EXECUTION_ID, { type: "item.recorded", item: textSlot(response.content, false) }),
      envelope("closed-message", 7, EXECUTION_ID, { type: "item.recorded", item: { id: "message:closed-answer",
        threadId: THREAD_ID, turnId: TURN_ID, kind: "message", providerIdentities: [], createdAt: NOW, updatedAt: NOW,
        payload: { projection: "message", message: response } } })];
    const boundary = closed[0]; const message = closed[1];
    if (!boundary || !message) throw new Error("Missing closed fixture");
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, [boundary]);
    expect(readThreadField(THREAD_ID, (record) => record.streaming)).toBe(response.content);
    expect(readThreadField(THREAD_ID, (record) => record.responseTextIsStreaming)).toBe(false);
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, [message]);
    expect(readThreadField(THREAD_ID, (record) => record.streaming)).toBe("");
    expect(readThreadField(THREAD_ID, (record) => record.responseTextIsStreaming)).toBe(false);
    expect(readThreadField(THREAD_ID, (record) => record.messages)).toContainEqual(response);
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(true);
    const reopened = envelope("next-final", 8, EXECUTION_ID, { type: "item.recorded", item: textSlot("Next final item", true) });
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, [reopened]);
    expect(readThreadField(THREAD_ID, (record) => record.streaming)).toBe("Next final item");
    expect(readThreadField(THREAD_ID, (record) => record.responseTextIsStreaming)).toBe(true);
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, [envelope("done", 9, EXECUTION_ID, { type: "turn.completed", endedAt: NOW })]);
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(false);
  });

  it("clears the last discarded keyed narration from an owning snapshot without erasing unrelated tools", () => {
    const id = `assistant-text:${"a".repeat(64)}`;
    const events = [...turnEvents(EXECUTION_ID), envelope("discarded", 4, EXECUTION_ID, { type: "item.recorded", item: {
      id: `narrationSegment:${id}`, threadId: THREAD_ID, turnId: TURN_ID, kind: "reasoning", providerIdentities: [], createdAt: NOW, updatedAt: NOW,
      payload: { projection: "narrativeRecoveryDiscarded", narrative: { kind: "narrationSegment", record: {
        id, message_id: "", text: "Final", started_at: NOW, ended_at: NOW, sort_order: 0, is_final_response: 0 } } },
    } })];
    const reduced = reduceAgentEventBatch(createAgentModelState(), events);
    if (reduced.outcome !== "applied") throw new Error("Invalid discarded fixture");
    seedRuntime("running", EXECUTION_ID, true);
    useThreadStore.setState({ records: seedThreadRecord(THREAD_ID, {
      thoughtSegments: [{ id, text: "Final", startedAt: 1, endedAt: 2 }],
      toolCalls: [{ id: "unrelated-tool", toolName: "Read", toolInput: {}, output: null, isError: false, isComplete: false }],
    }) });
    useThreadStore.getState().applyCanonicalReconnectRecoveries([{ mode: "snapshot", threadId: THREAD_ID,
      snapshot: { revision: { conversationRevision: 4, rosterRevision: 0 }, state: reduced.state } }]);
    expect(readThreadField(THREAD_ID, (record) => record.thoughtSegments)).toEqual([]);
    expect(readThreadField(THREAD_ID, (record) => record.toolCalls)).toHaveLength(1);
  });

  it("clears a stale running flag when the correlated canonical turn terminates", () => {
    seedRuntime("running", EXECUTION_ID, true);

    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, turnEvents(EXECUTION_ID, "completed"));

    expect(readThreadField(THREAD_ID, (r) => r.runtimePhase)).toBe("completed");
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(false);
  });

  it("settles a recovered first turn whose terminal arrived before its stale running snapshot", () => {
    useThreadStore.setState({ records: seedThreadRecord("placeholder-1", { runtimePhase: "running", turnExecutionId: null }) });
    useThreadStore.setState({
      records: seedThreadRecord(THREAD_ID, { runtimePhase: "idle", turnExecutionId: null }),
      runningThreadIds: new Set(["placeholder-1"]),
    });
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, turnEvents(EXECUTION_ID, "completed"));

    useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, phase: "running" });
    useThreadStore.getState().transferThreadRuntime("placeholder-1", THREAD_ID);

    expect(readThreadField(THREAD_ID, (r) => r.runtimePhase)).toBe("completed");
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(false);
  });

  it("lets canonical claim and then settle a recovered first turn with no runtime snapshot", () => {
    useThreadStore.setState({
      records: seedThreadRecord("placeholder-1", { runtimePhase: "running", turnExecutionId: null }),
      runningThreadIds: new Set(["placeholder-1"]),
    });

    useThreadStore.getState().transferThreadRuntime("placeholder-1", THREAD_ID, { runtimeKnown: false });
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, turnEvents(EXECUTION_ID));
    expect(readThreadField(THREAD_ID, (r) => [r.runtimePhase, r.turnExecutionId])).toEqual(["running", EXECUTION_ID]);
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(true);

    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, [envelope("e4", 4, EXECUTION_ID, { type: "turn.completed", endedAt: NOW })]);
    expect(readThreadField(THREAD_ID, (r) => r.runtimePhase)).toBe("completed");
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(false);
  });

  it("claims an idle record when canonical reports a running turn", () => {
    seedRuntime("idle", null, false);

    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, turnEvents(EXECUTION_ID));

    expect(readThreadField(THREAD_ID, (r) => r.runtimePhase)).toBe("running");
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(true);
  });

  it("keeps the local turn clock when recovered narrative arrives for the same running turn", () => {
    const sentAt = Date.parse(NOW) - 9_000;
    const runningTool = envelope("live-tool", 4, EXECUTION_ID, { type: "item.recorded", item: { id: "toolCall:live-tool",
      threadId: THREAD_ID, turnId: TURN_ID, kind: "tool-call", providerIdentities: [], createdAt: NOW, updatedAt: NOW,
      payload: { projection: "narrativeRecovery", narrative: { kind: "toolCall", record: { id: "live-tool", message_id: "",
        parent_tool_call_id: null, tool_name: "Bash", input_summary: "bun run lint", output_summary: "", status: "running",
        started_at: NOW, completed_at: null, sort_order: 0 } } } } });
    useThreadStore.setState({
      records: seedThreadRecord(THREAD_ID, { runtimePhase: "running", turnExecutionId: EXECUTION_ID, agentStartTime: sentAt }),
      runningThreadIds: new Set([THREAD_ID]),
    });

    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, [...turnEvents(EXECUTION_ID), runningTool]);

    expect(readThreadField(THREAD_ID, (r) => r.toolCalls.map((tool) => tool.id))).toEqual(["live-tool"]);
    expect(readThreadField(THREAD_ID, (r) => r.agentStartTime)).toBe(sentAt);
  });

  it.each([
    ["has no clock yet", undefined],
    ["was clocked after the server turn started", Date.parse(NOW) + 66_000],
  ])("moves the clock forward to the server turn start when the running record %s", (_case, localStart) => {
    const runningTool = envelope("live-tool", 4, EXECUTION_ID, { type: "item.recorded", item: { id: "toolCall:live-tool",
      threadId: THREAD_ID, turnId: TURN_ID, kind: "tool-call", providerIdentities: [], createdAt: NOW, updatedAt: NOW,
      payload: { projection: "narrativeRecovery", narrative: { kind: "toolCall", record: { id: "live-tool", message_id: "",
        parent_tool_call_id: null, tool_name: "Bash", input_summary: "bun run lint", output_summary: "", status: "running",
        started_at: NOW, completed_at: null, sort_order: 0 } } } } });
    useThreadStore.setState({
      records: seedThreadRecord(THREAD_ID, { runtimePhase: "running", turnExecutionId: EXECUTION_ID, agentStartTime: localStart }),
      runningThreadIds: new Set([THREAD_ID]),
    });

    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, [...turnEvents(EXECUTION_ID), runningTool]);

    expect(readThreadField(THREAD_ID, (r) => r.agentStartTime)).toBe(Date.parse(NOW));
  });

  it("keeps the optimistic running window while no canonical turn correlates", () => {
    seedRuntime("running", null, true);

    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, turnEvents(EXECUTION_ID, "completed"));

    expect(readThreadField(THREAD_ID, (r) => r.runtimePhase)).toBe("running");
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(true);
  });

  it("correlates saved-only admission to its exact optimistic prompt without replaying effects", async () => {
    seedRuntime("idle", null, false);
    useThreadStore.setState({ currentThreadId: THREAD_ID });
    const prompt = await sendOptimisticPrompt("Measured prompt");
    const dispatch = vi.spyOn(useThreadStore.getState(), "handleAgentEvent");
    const epoch = "saved-admission";
    useThreadStore.getState().handleCanonicalProgress({ phase: "saved", threadId: THREAD_ID, epoch, through: 0,
      revision: { conversationRevision: 4, rosterRevision: 0 }, events: promptAdmission(prompt) });
    useThreadStore.getState().handleCanonicalProgress({ phase: "saved", threadId: THREAD_ID, epoch, through: 0,
      revision: { conversationRevision: 5, rosterRevision: 0 }, events: [envelope("saved-start", 5, EXECUTION_ID, {
        type: "publication.recorded", publicationId: "2", event: { type: "turnStarted", threadId: THREAD_ID, turnExecutionId: EXECUTION_ID },
      })] });
    expect(dispatch).not.toHaveBeenCalled();
    expect(readThreadField(THREAD_ID, (record) => record.turnExecutionId)).toBe(EXECUTION_ID);
    expect(readThreadField(THREAD_ID, (record) => record.optimisticUserMessageId)).toBeNull();
    const events = [
      envelope("live-tool", 6, EXECUTION_ID, { type: "publication.recorded", publicationId: "3",
        event: { type: "toolUse", threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, toolCallId: "open-tool", toolName: "Bash", toolInput: { command: "measured command" } } }),
      envelope("interrupted", 7, EXECUTION_ID, { type: "turn.interrupted", endedAt: NOW, reason: "Turn interrupted" }),
      envelope("worker-lost", 8, EXECUTION_ID, { type: "publication.recorded", publicationId: "12",
        event: { type: "ended", threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, outcome: "interrupted" } }),
    ].map(({ durableRevision: _durableRevision, ...event }, index) => ({ ...event, progressPosition: { epoch, sequence: index + 1 } }));
    useThreadStore.getState().handleCanonicalProgress({ phase: "accepted", threadId: THREAD_ID, epoch, from: 0, through: 3, events });
    expect(readThreadField(THREAD_ID, (record) => record.runtimePhase)).toBe("interrupted");
    expect(readThreadField(THREAD_ID, (record) => record.toolCalls)).toMatchObject([{ id: "open-tool", isComplete: true, isError: true }]);
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(false);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("preserves a newer optimistic prompt across an older terminal recovery with identical text", async () => {
    seedRuntime("idle", null, false);
    useThreadStore.setState({ currentThreadId: THREAD_ID });
    const olderPrompt = await sendOptimisticPrompt("Repeated prompt");
    useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD_ID, phase: "completed", turnExecutionId: EXECUTION_ID });
    const newerPrompt = await sendOptimisticPrompt("Repeated prompt");
    expect(newerPrompt.id).not.toBe(olderPrompt.id);
    useThreadStore.getState().handleAgentEvent({ type: "textDelta", threadId: THREAD_ID, delta: "Newer in flight", isFinalResponse: true });
    const response: Message = { ...olderPrompt, id: "older-response", role: "assistant", content: "Older response", sequence: 2 };
    const olderEvents = [...promptAdmission(olderPrompt), envelope("old-response", 5, EXECUTION_ID, {
      type: "item.recorded", item: { id: "old-response", threadId: THREAD_ID, turnId: TURN_ID, kind: "message", providerIdentities: [],
        payload: { projection: "message", message: response }, createdAt: NOW, updatedAt: NOW },
    }), envelope("old-interrupted", 6, EXECUTION_ID,
      { type: "turn.interrupted", endedAt: NOW, reason: "Turn interrupted" })];
    const reduced = reduceAgentEventBatch(createAgentModelState(), olderEvents);
    if (reduced.outcome === "rejected") throw new Error("invalid older admission");
    useThreadStore.getState().handleCanonicalProgress({ phase: "recovery", threadId: THREAD_ID, epoch: "older-prompt",
      acceptedThrough: 0, savedThrough: 0, retained: [], loss: "none", durable: { mode: "snapshot", threadId: THREAD_ID,
        snapshot: { revision: { conversationRevision: 6, rosterRevision: 0 }, state: reduced.state } } });
    expect(readThreadField(THREAD_ID, (record) => record.runtimePhase)).toBe("running");
    expect(readThreadField(THREAD_ID, (record) => record.turnExecutionId)).toBeNull();
    expect(readThreadField(THREAD_ID, (record) => record.optimisticUserMessageId)).toBe(newerPrompt.id);
    expect(readThreadField(THREAD_ID, (record) => record.streaming)).toBe("Newer in flight");
    expect(readThreadField(THREAD_ID, (record) => record.currentTurnMessageId)).toBe("");
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(true);
  });

  it("correlates a matching prompt when recovery already contains its terminal", async () => {
    seedRuntime("idle", null, false);
    useThreadStore.setState({ currentThreadId: THREAD_ID });
    const prompt = await sendOptimisticPrompt("Completed before recovery");
    const reduced = reduceAgentEventBatch(createAgentModelState(), [...promptAdmission(prompt),
      envelope("completed", 5, EXECUTION_ID, { type: "turn.completed", endedAt: NOW })]);
    if (reduced.outcome === "rejected") throw new Error("invalid terminal admission");
    useThreadStore.getState().handleCanonicalProgress({ phase: "recovery", threadId: THREAD_ID, epoch: "terminal-admission",
      acceptedThrough: 0, savedThrough: 0, retained: [], loss: "none", durable: { mode: "snapshot", threadId: THREAD_ID,
        snapshot: { revision: { conversationRevision: 5, rosterRevision: 0 }, state: reduced.state } } });
    expect(readThreadField(THREAD_ID, (record) => record.runtimePhase)).toBe("completed");
    expect(readThreadField(THREAD_ID, (record) => record.turnExecutionId)).toBe(EXECUTION_ID);
    expect(readThreadField(THREAD_ID, (record) => record.optimisticUserMessageId)).toBeNull();
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(false);
  });

  it("keeps a newer pending prompt when an older send fails later", async () => {
    seedRuntime("idle", null, false);
    useThreadStore.setState({ currentThreadId: THREAD_ID });
    let rejectOlder: ((reason: Error) => void) | undefined;
    vi.mocked(mockTransport.sendMessage).mockImplementationOnce(() => new Promise((_, reject) => { rejectOlder = reject; }));
    const olderSend = useThreadStore.getState().sendMessage(THREAD_ID, "Older request");
    useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD_ID, phase: "completed", turnExecutionId: EXECUTION_ID });
    const newerPrompt = await sendOptimisticPrompt("Newer request");
    const responseKey = readThreadField(THREAD_ID, (record) => record.currentTurnResponseKey);
    useThreadStore.setState({ currentThreadId: "other-thread" });
    useThreadStore.getState().handleAgentEvent({ type: "textDelta", threadId: THREAD_ID, delta: "Newer healthy progress", isFinalResponse: true });
    if (!rejectOlder) throw new Error("missing pending request");
    rejectOlder(new Error("Older request failed"));
    expect(await olderSend).toEqual({ sent: false, failureDetail: "Older request failed" });
    expect(readThreadField(THREAD_ID, (record) => record.optimisticUserMessageId)).toBe(newerPrompt.id);
    expect(readThreadField(THREAD_ID, (record) => record.runtimePhase)).toBe("running");
    expect(readThreadField(THREAD_ID, (record) => record.error)).toBeNull();
    expect(readThreadField(THREAD_ID, (record) => record.currentTurnResponseKey)).toBe(responseKey);
    useThreadStore.setState({ currentThreadId: THREAD_ID });
    useThreadStore.getState().handleAgentEvent({ type: "system", threadId: THREAD_ID, subtype: "test.flush", message: "Flush newer progress" });
    expect(readThreadField(THREAD_ID, (record) => record.streaming)).toBe("Newer healthy progress");
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(true);
  });

  it("clears its own pending prompt when the send fails before admission", async () => {
    seedRuntime("idle", null, false);
    useThreadStore.setState({ currentThreadId: THREAD_ID });
    vi.mocked(mockTransport.sendMessage).mockRejectedValueOnce(new Error("Send rejected"));
    expect(await useThreadStore.getState().sendMessage(THREAD_ID, "Rejected request")).toEqual({ sent: false, failureDetail: "Send rejected" });
    expect(readThreadField(THREAD_ID, (record) => record.optimisticUserMessageId)).toBeNull();
    expect(readThreadField(THREAD_ID, (record) => record.runtimePhase)).toBe("errored");
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(false);
  });

  describe.each([
    { case: "before admission", admitFirst: false },
    { case: "after canonical admission claimed the prompt", admitFirst: true },
  ])("a provider that fails to start, rejecting the send $case", ({ admitFirst }) => {
    const PROVIDER_FAILURE = "Codex could not start: run `codex login` first";

    function rejectSendWithProviderFailure(): void {
      vi.mocked(mockTransport.sendMessage).mockImplementationOnce(async () => {
        if (admitFirst) {
          const prompt = readThreadField(THREAD_ID, (record) => record.messages.at(-1));
          if (!prompt) throw new Error("missing optimistic prompt");
          useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, promptAdmission(prompt));
          expect(readThreadField(THREAD_ID, (record) => record.optimisticUserMessageId)).toBeNull();
        }
        throw new Error(PROVIDER_FAILURE);
      });
    }

    beforeEach(() => {
      seedRuntime("idle", null, false);
      useThreadStore.setState({ currentThreadId: THREAD_ID });
      useQueueStore.setState({ queues: {} });
      useToastStore.setState({ toasts: [] });
    });

    it("tells the Composer the provider's reason", async () => {
      rejectSendWithProviderFailure();
      await expect(sendComposerThreadMessage(THREAD_ID, {
        content: "Do the work", displayContent: "Do the work", attachments: [], mentions: [],
        selection: createDefaultComposerAgentSelection(),
      })).rejects.toThrow(PROVIDER_FAILURE);
    });

    it("shows the provider's reason for a queued send", async () => {
      rejectSendWithProviderFailure();
      useQueueStore.getState().enqueue(THREAD_ID, {
        content: "Do the work", displayContent: "Do the work", attachments: [], model: "gpt-5.5", permissionMode: "full",
      });
      await sendQueuedMessage(THREAD_ID, useQueueStore.getState().claimNextQueuedMessage(THREAD_ID)!);
      expect(useToastStore.getState().toasts[0]).toMatchObject({ title: "Could not send message", meta: PROVIDER_FAILURE });
    });
  });

  it("lets a newer turn the client did not start claim a settled record", () => {
    seedRuntime("running", EXECUTION_ID, true);
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, turnEvents(EXECUTION_ID, "completed"));
    expect(readThreadField(THREAD_ID, (r) => [r.runtimePhase, r.turnExecutionId])).toEqual(["completed", EXECUTION_ID]);

    const second = (eventId: string, sequence: number, payload: CanonicalAgentEventEnvelope["payload"]) => {
      const event = envelope(eventId, sequence, OTHER_EXECUTION_ID, payload);
      return { ...event, routing: { ...event.routing, turnId: "turn-2" } };
    };
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, [
      second("p1", 5, { type: "turn.created", turn: { id: "turn-2", threadId: THREAD_ID, status: "Pending", trigger: { kind: "user" },
        permissionMode: "full", approvalReviewMode: "manual", approvalReviewReason: "manual-requested", attemptOf: null, providerIdentities: [],
        startedAt: null, providerStartedAt: null, ending: null, endedAt: null, createdAt: NOW, updatedAt: NOW } }),
      second("p2", 6, { type: "turn.started", startedAt: NOW }),
    ]);
    expect(readThreadField(THREAD_ID, (r) => [r.runtimePhase, r.turnExecutionId])).toEqual(["running", OTHER_EXECUTION_ID]);
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(true);

    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, [second("p3", 7, { type: "turn.completed", endedAt: NOW })]);
    expect(readThreadField(THREAD_ID, (r) => r.runtimePhase)).toBe("completed");
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(false);
  });

  it.each([
    ["completes in one batch", ["p1", "p2", "p3"]],
    ["streams its start first", ["p1", "p2"]],
  ])("drops the earlier turn's live rows when a newer turn the client did not start %s", (_label, eventIds) => {
    seedRuntime("running", EXECUTION_ID, true);
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, turnEvents(EXECUTION_ID, "completed"));
    const agent = { id: "agent", toolName: "Agent", toolInput: {}, output: "done", isError: false, isComplete: true, background: true };
    useThreadStore.setState({ records: seedThreadRecord(THREAD_ID, {
      toolCalls: [agent, { ...agent, id: "step", toolName: "Bash", background: false, parentToolCallId: "agent" }],
      thoughtSegments: [{ text: "Launching", startedAt: 0, endedAt: 1 }],
    }) });

    const second = (eventId: string, sequence: number, payload: CanonicalAgentEventEnvelope["payload"]) => {
      const event = envelope(eventId, sequence, OTHER_EXECUTION_ID, payload);
      return { ...event, routing: { ...event.routing, turnId: "turn-2" } };
    };
    const wake = [
      second("p1", 5, { type: "turn.created", turn: { id: "turn-2", threadId: THREAD_ID, status: "Pending", trigger: { kind: "user" },
        permissionMode: "full", approvalReviewMode: "manual", approvalReviewReason: "manual-requested", attemptOf: null, providerIdentities: [],
        startedAt: null, providerStartedAt: null, ending: null, endedAt: null, createdAt: NOW, updatedAt: NOW } }),
      second("p2", 6, { type: "turn.started", startedAt: NOW }),
      second("p3", 7, { type: "turn.completed", endedAt: NOW }),
    ];
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, wake.filter((event) => eventIds.includes(event.eventId)));

    expect(readThreadField(THREAD_ID, (r) => [r.turnExecutionId, r.toolCalls, r.thoughtSegments])).toEqual([OTHER_EXECUTION_ID, [], []]);
  });

  // Plan Implement starts its turn on the server, so no optimistic send or turnStarted resets the
  // record. Keeping the settled answer as the current response drew the new rows above the new prompt.
  it("gives a newer live turn the client did not start its own response and clock", () => {
    vi.useFakeTimers({ now: Date.parse("2026-08-11T12:00:00.000Z"), toFake: ["Date"] });
    seedRuntime("running", EXECUTION_ID, true);
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, turnEvents(EXECUTION_ID, "completed"));
    useThreadStore.setState({ records: seedThreadRecord(THREAD_ID, {
      currentTurnMessageId: "plan-answer", currentTurnResponseKey: "plan-response", agentStartTime: Date.now(),
    }) });
    vi.setSystemTime(Date.parse("2026-08-11T12:02:00.000Z"));

    const second = (eventId: string, sequence: number, payload: CanonicalAgentEventEnvelope["payload"]) => {
      const event = envelope(eventId, sequence, OTHER_EXECUTION_ID, payload);
      return { ...event, routing: { ...event.routing, turnId: "turn-2" } };
    };
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, [
      second("p1", 5, { type: "turn.created", turn: { id: "turn-2", threadId: THREAD_ID, status: "Pending", trigger: { kind: "user" },
        permissionMode: "full", approvalReviewMode: "manual", approvalReviewReason: "manual-requested", attemptOf: null, providerIdentities: [],
        startedAt: null, providerStartedAt: null, ending: null, endedAt: null, createdAt: NOW, updatedAt: NOW } }),
      second("p2", 6, { type: "turn.started", startedAt: NOW }),
    ]);

    const record = readThreadField(THREAD_ID, (r) => r);
    expect(record.runtimePhase).toBe("running");
    expect(record.currentTurnMessageId).toBe("");
    expect(record.currentTurnResponseKey).not.toBe("plan-response");
    expect(record.agentStartTime).toBe(Date.parse("2026-08-11T12:02:00.000Z"));
  });

  it("ignores a canonical turn carrying a different execution identity", () => {
    seedRuntime("running", OTHER_EXECUTION_ID, true);

    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, turnEvents(EXECUTION_ID, "completed"));

    expect(readThreadField(THREAD_ID, (r) => r.runtimePhase)).toBe("running");
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(true);
  });

  it("maps an interrupted canonical turn to the interrupted phase", () => {
    seedRuntime("running", EXECUTION_ID, true);

    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, turnEvents(EXECUTION_ID, "interrupted"));

    expect(readThreadField(THREAD_ID, (r) => r.runtimePhase)).toBe("interrupted");
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(false);
  });

  it.each(["running", "completed"] as const)("keeps %s transcript references through sequential saved acknowledgements", (phase) => {
    seedRuntime("running", EXECUTION_ID, true);
    const response: Message = createMockMessage({
      id: "ack-response",
      thread_id: THREAD_ID,
      role: "assistant",
      content: "Accepted response",
      timestamp: NOW,
      sequence: 1,
    });
    const commonItem = { threadId: THREAD_ID, turnId: TURN_ID, providerIdentities: [], createdAt: NOW, updatedAt: NOW };
    const events = [...turnEvents(EXECUTION_ID),
      envelope("ack-tool-use", 4, EXECUTION_ID, { type: "publication.recorded", publicationId: "4", event: {
        type: "toolUse", threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, toolCallId: "ack-tool", toolName: "Read", toolInput: { path: "/accepted" },
      } }),
      envelope("ack-tool-result", 5, EXECUTION_ID, { type: "publication.recorded", publicationId: "5", event: {
        type: "toolResult", threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, toolCallId: "ack-tool", output: "Full accepted output", isError: false,
      } }),
      envelope("ack-tool-item", 6, EXECUTION_ID, { type: "item.recorded", item: { ...commonItem, id: "toolCall:ack-tool", kind: "tool-call",
        payload: { projection: "toolCall", record: { id: "ack-tool", message_id: response.id, parent_tool_call_id: null,
          tool_name: "Read", input_summary: "/accepted", output_summary: "Full accepted output", status: "completed",
          started_at: NOW, completed_at: NOW, sort_order: 0 } },
      } }),
      envelope("ack-thought-item", 7, EXECUTION_ID, { type: "item.recorded", item: { ...commonItem, id: "narrationSegment:ack-thought", kind: "reasoning",
        payload: { projection: "narrationSegment", record: { id: "ack-thought", message_id: response.id, text: "Accepted reasoning",
          started_at: NOW, ended_at: NOW, sort_order: 1, is_final_response: 0 } },
      } }),
      envelope("ack-hook-item", 8, EXECUTION_ID, { type: "item.recorded", item: { ...commonItem, id: "hook:ack-hook", kind: "system",
        payload: { projection: "hook", record: { id: "ack-hook", message_id: response.id, hook_name: "Stop", tool_name: null,
          phase: "stop", payload: "{}", duration_ms: 42, did_block: false, started_at: NOW, ended_at: NOW, sort_order: 2 } },
      } }),
      envelope("ack-message-publication", 9, EXECUTION_ID, { type: "publication.recorded", publicationId: "9", event: {
        type: "message", threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, messageId: response.id, content: response.content, tokens: null,
      } }),
      envelope("ack-message-item", 10, EXECUTION_ID, { type: "item.recorded", item: { ...commonItem, id: "message:ack-response", kind: "message",
        payload: { projection: "message", message: response },
      } }),
      ...(phase === "completed" ? [envelope("ack-terminal", 11, EXECUTION_ID, { type: "turn.completed", endedAt: NOW })] : []),
    ].map((event) => ({ ...event, progressPosition: { epoch: "runtime-1", sequence: event.acceptedSequence } }));
    useThreadStore.getState().handleCanonicalProgress({ phase: "accepted", threadId: THREAD_ID, epoch: "runtime-1", from: 0, through: events.length,
      events: events.map(({ durableRevision: _durableRevision, ...event }) => event) });
    useThreadStore.getState().setTurnSavingStatus(pendingSave(events.length, 0));
    const visible = useThreadStore.getState().records.get(THREAD_ID);
    if (!visible) throw new Error("missing accepted transcript");
    const runningThreadIds = useThreadStore.getState().runningThreadIds;
    const dispatch = vi.spyOn(useThreadStore.getState(), "handleAgentEvent");
    dispatch.mockClear();
    expect(visible.runtimePhase).toBe(phase);
    expect(visible.toolCalls).toHaveLength(1);
    expect(visible.toolCalls[0]?.output).toBe("Full accepted output");
    if (phase === "completed") {
      expect(visible.messages).toEqual([response]);
      expect(visible.thoughtSegments).toHaveLength(1);
      expect(visible.hooks).toHaveLength(1);
    }
    expect(visible.serverMessageIds[response.id]).toBeUndefined();
    for (let through = 1; through <= events.length; through += 1) {
      useThreadStore.getState().handleCanonicalProgress({ phase: "saved", threadId: THREAD_ID, epoch: "runtime-1", through,
        revision: { conversationRevision: through, rosterRevision: 0 }, events: events.slice(0, through) });
      const saved = readThreadField(THREAD_ID, (record) => record);
      expect(saved.canonicalAgent.state).toBe(visible.canonicalAgent.state);
      expect(saved.canonicalAgent.state.turns[TURN_ID]).toBe(visible.canonicalAgent.state.turns[TURN_ID]);
      expect(saved.messages).toBe(visible.messages);
      expect(saved.toolCalls).toBe(visible.toolCalls);
      expect(saved.toolCalls[0]).toBe(visible.toolCalls[0]);
      expect(saved.thoughtSegments).toBe(visible.thoughtSegments);
      expect(saved.hooks).toBe(visible.hooks);
      expect(saved.canonicalAgent.progress?.savedThrough).toBe(through);
      expect(saved.canonicalAgent.revision.conversationRevision).toBe(through);
      expect(saved.savingStatuses).toHaveLength(through === events.length ? 0 : 1);
      expect(saved.savingStatus).toBe(through === events.length ? null : visible.savingStatus);
      expect(saved.serverMessageIds[response.id]).toBe(through >= 10 ? response.id : undefined);
      expect(saved.runtimePhase).toBe(phase);
      expect(useThreadStore.getState().runningThreadIds).toBe(runningThreadIds);
    }
    expect(dispatch).not.toHaveBeenCalled();
    dispatch.mockRestore();
  });

  it("keeps a saved completion terminal when earlier accepted start and text arrive later", () => {
    seedRuntime("running", EXECUTION_ID, true);
    const prefix = turnEvents(EXECUTION_ID);
    const started = envelope("publication-start", 4, EXECUTION_ID, { type: "publication.recorded", publicationId: "4",
      event: { type: "turnStarted", threadId: THREAD_ID, turnExecutionId: EXECUTION_ID } });
    const text = envelope("publication-text", 5, EXECUTION_ID, { type: "publication.recorded", publicationId: "5",
      event: { type: "textDelta", threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, delta: "Saved completion stays complete", isFinalResponse: true } });
    const terminal = envelope("terminal", 6, EXECUTION_ID, { type: "turn.completed", endedAt: NOW });
    const all = [...prefix, started, text, terminal].map((event) => ({ ...event, progressPosition: { epoch: "runtime-1", sequence: event.acceptedSequence } }));
    const beforeSaved = readThreadField(THREAD_ID, (record) => record.canonicalAgent.state);
    useThreadStore.getState().handleCanonicalProgress({ phase: "saved", threadId: THREAD_ID, epoch: "runtime-1", through: 6,
      revision: { conversationRevision: 6, rosterRevision: 0 }, events: all });
    expect(readThreadField(THREAD_ID, (record) => record.canonicalAgent.state)).not.toBe(beforeSaved);
    expect(readThreadField(THREAD_ID, (record) => record.runtimePhase)).toBe("completed");
    const phases: string[] = [];
    const unsubscribe = useThreadStore.subscribe((state) => { phases.push(state.records.get(THREAD_ID)?.runtimePhase ?? "missing"); });
    useThreadStore.getState().handleCanonicalProgress({ phase: "accepted", threadId: THREAD_ID, epoch: "runtime-1", from: 0, through: 5,
      events: all.slice(0, 5).map(({ durableRevision: _durableRevision, ...event }) => event) });
    unsubscribe();
    expect(phases).not.toContain("running");
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(false);
    expect(readThreadField(THREAD_ID, (record) => record.messages.filter((message) => message.content === "Saved completion stays complete"))).toHaveLength(1);
    expect(readThreadField(THREAD_ID, (record) => record.streaming)).toBe("");
  });

  it("keeps a saved answer append once when the earlier accepted copy arrives later", () => {
    seedRuntime("running", EXECUTION_ID, true);
    const answerId = `assistant-response-text:${EXECUTION_ID}`;
    const answer = envelope("answer-start", 4, EXECUTION_ID, { type: "item.recorded", item: {
      id: answerId, threadId: THREAD_ID, turnId: TURN_ID, kind: "message", providerIdentities: [], createdAt: NOW, updatedAt: NOW,
      payload: { projection: "assistantText", content: "Part", isStreaming: true } } });
    const appended = envelope("answer-append", 5, EXECUTION_ID, { type: "item.content-appended", offset: 4, text: "ial", updatedAt: NOW });
    const all = [...turnEvents(EXECUTION_ID), answer, { ...appended, routing: { ...appended.routing, itemId: answerId } }]
      .map((event) => ({ ...event, progressPosition: { epoch: "runtime-1", sequence: event.acceptedSequence } }));
    useThreadStore.getState().handleCanonicalProgress({ phase: "saved", threadId: THREAD_ID, epoch: "runtime-1", through: 5,
      revision: { conversationRevision: 5, rosterRevision: 0 }, events: all });
    expect(readThreadField(THREAD_ID, (record) => record.canonicalAgent.durableState.items[answerId]?.payload.content)).toBe("Partial");

    useThreadStore.getState().handleCanonicalProgress({ phase: "accepted", threadId: THREAD_ID, epoch: "runtime-1", from: 0, through: 5,
      events: all.map(({ durableRevision: _durableRevision, ...event }) => event) });

    const record = useThreadStore.getState().records.get(THREAD_ID);
    if (!record) throw new Error("missing reconciled thread");
    expect(record.canonicalAgent.state.items[answerId]?.payload.content).toBe("Partial");
    expect(record.canonicalAgent.durableState.items[answerId]?.payload.content).toBe("Partial");
    expect(record.canonicalAgent.recoveryRequired).toBe(false);
    expect(record.canonicalAgent.progress?.acceptedThrough).toBe(5);
  });

  it("preserves newer accepted progress when a delayed recovery response has an earlier cut", () => {
    seedRuntime("running", EXECUTION_ID, true);
    useThreadStore.setState({ currentThreadId: THREAD_ID });
    const epoch = "runtime-1";
    const events = [
      ...turnEvents(EXECUTION_ID),
      envelope("publication-tool", 4, EXECUTION_ID, { type: "publication.recorded", publicationId: "4",
        event: { type: "toolUse", threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, toolCallId: "call-1", toolName: "Read", toolInput: { path: "/original" } } }),
      envelope("publication-text", 5, EXECUTION_ID, { type: "publication.recorded", publicationId: "5",
        event: { type: "textDelta", threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, delta: "Newer accepted response", isFinalResponse: true } }),
      envelope("publication-ended", 6, EXECUTION_ID, { type: "publication.recorded", publicationId: "6",
        event: { type: "ended", threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, reason: "completed", outcome: "completed" } }),
      envelope("terminal", 7, EXECUTION_ID, { type: "turn.completed", endedAt: NOW }),
    ].map((event) => ({ ...event, progressPosition: { epoch, sequence: event.acceptedSequence } }));
    const accepted = events.map(({ durableRevision: _durableRevision, ...event }) => event);
    useThreadStore.getState().handleCanonicalProgress({ phase: "saved", threadId: THREAD_ID, epoch, through: 3,
      revision: { conversationRevision: 3, rosterRevision: 0 }, events: events.slice(0, 3) });
    const dispatch = vi.spyOn(useThreadStore.getState(), "handleAgentEvent");
    useThreadStore.getState().handleCanonicalProgress({ phase: "accepted", threadId: THREAD_ID, epoch, from: 0, through: 7, events: accepted });
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(readThreadField(THREAD_ID, (record) => record.runtimePhase)).toBe("completed");

    const phases: string[] = [];
    const unsubscribe = useThreadStore.subscribe((state) => { phases.push(state.records.get(THREAD_ID)?.runtimePhase ?? "missing"); });
    useThreadStore.getState().applyCanonicalReconnectRecoveries([{ phase: "recovery", threadId: THREAD_ID, epoch,
      acceptedThrough: 4, savedThrough: 3, retained: accepted.slice(3, 4), loss: "none",
      durable: { mode: "delta", threadId: THREAD_ID, from: { conversationRevision: 3, rosterRevision: 0 },
        through: { conversationRevision: 3, rosterRevision: 0 }, events: [] } }]);
    unsubscribe();
    useThreadStore.getState().handleCanonicalProgress({ phase: "accepted", threadId: THREAD_ID, epoch, from: 0, through: 7, events: accepted });

    const record = useThreadStore.getState().records.get(THREAD_ID);
    if (!record) throw new Error("missing recovered thread");
    const progress = record.canonicalAgent.progress;
    if (!progress) throw new Error("missing recovered progress");
    expect(progress.acceptedThrough).toBe(7);
    expect(progress.retained.map((event) => event.eventId)).toEqual(accepted.slice(3).map((event) => event.eventId));
    expect(record.canonicalAgent.durableState.turns[TURN_ID]?.status).toBe("Running");
    expect(record.canonicalAgent.state.turns[TURN_ID]?.status).toBe("Completed");
    expect(record.canonicalAgent.recoveryRequired).toBe(false);
    expect(record.runtimePhase).toBe("completed");
    expect(record.turnExecutionId).toBe(EXECUTION_ID);
    expect(phases).not.toContain("running");
    expect(useThreadStore.getState().runningThreadIds.has(THREAD_ID)).toBe(false);
    expect(record.messages.filter((message) => message.content === "Newer accepted response")).toHaveLength(1);
    expect(record.toolCalls).toHaveLength(1);
    expect(dispatch).toHaveBeenCalledTimes(3);
    dispatch.mockRestore();
  });

  it("clears a completed save notice when recovery covers its missed acknowledgement", () => {
    seedRuntime("running", EXECUTION_ID, true);
    const events = turnEvents(EXECUTION_ID, "completed").map((event) => ({ ...event,
      progressPosition: { epoch: "runtime-1", sequence: event.acceptedSequence } }));
    useThreadStore.getState().handleCanonicalProgress({ phase: "accepted", threadId: THREAD_ID, epoch: "runtime-1", from: 0, through: 4,
      events: events.map(({ durableRevision: _durableRevision, ...event }) => event) });
    useThreadStore.getState().setTurnSavingStatus(pendingSave(4, 0));
    expect(readThreadField(THREAD_ID, (record) => record.savingStatuses)).toHaveLength(1);

    useThreadStore.getState().applyCanonicalReconnectRecoveries([{ phase: "recovery", threadId: THREAD_ID, epoch: "runtime-1",
      acceptedThrough: 4, savedThrough: 4, retained: [], loss: "none",
      durable: { mode: "delta", threadId: THREAD_ID, from: { conversationRevision: 0, rosterRevision: 0 },
        through: { conversationRevision: 4, rosterRevision: 0 }, events } }]);
    useThreadStore.getState().hydrateThreadRuntimes([{ threadId: THREAD_ID, phase: "completed", turnExecutionId: EXECUTION_ID,
      savingStatuses: [] }]);

    expect(readThreadField(THREAD_ID, (record) => record.savingStatuses)).toEqual([]);
    expect(readThreadField(THREAD_ID, (record) => record.savingStatus)).toBeNull();
    expect(readThreadField(THREAD_ID, (record) => record.runtimePhase)).toBe("completed");
  });

  it("clears the previous generation's saving notice after a fully saved loss-free recovery", () => {
    seedRuntime("running", EXECUTION_ID, true);
    const events = turnEvents(EXECUTION_ID, "completed").map(({ durableRevision: _durableRevision, ...event }) => ({ ...event,
      progressPosition: { epoch: "runtime-1", sequence: event.acceptedSequence } }));
    useThreadStore.getState().handleCanonicalProgress({ phase: "accepted", threadId: THREAD_ID, epoch: "runtime-1", from: 0, through: 4, events });
    useThreadStore.getState().setTurnSavingStatus(pendingSave(4, 0));
    const state = readThreadField(THREAD_ID, (record) => record.canonicalAgent.state);
    if (!state) throw new Error("missing accepted state");

    useThreadStore.getState().applyCanonicalReconnectRecoveries([{ phase: "recovery", threadId: THREAD_ID, epoch: "runtime-2",
      acceptedThrough: 0, savedThrough: 0, retained: [], loss: "none",
      durable: { mode: "snapshot", threadId: THREAD_ID, snapshot: { revision: { conversationRevision: 4, rosterRevision: 0 }, state } } }]);
    useThreadStore.getState().hydrateThreadRuntimes([{ threadId: THREAD_ID, phase: "completed", turnExecutionId: EXECUTION_ID,
      savingStatuses: [] }]);

    expect(readThreadField(THREAD_ID, (record) => record.savingStatuses)).toEqual([]);
    expect(readThreadField(THREAD_ID, (record) => record.savingStatus)).toBeNull();
    expect(readThreadField(THREAD_ID, (record) => record.canonicalAgent.progress?.epoch)).toBe("runtime-2");
    expect(readThreadField(THREAD_ID, (record) => record.canonicalAgent.lostProgress)).toBe(false);
    expect(readThreadField(THREAD_ID, (record) => record.runtimePhase)).toBe("completed");
  });

  it.each([false, true])("removes an assigned-ID response after restart only when unsaved, acknowledged=%s", (acknowledged) => {
    const savedMessage: Message = createMockMessage({
      id: "saved-message",
      thread_id: THREAD_ID,
      role: "assistant",
      content: "Already saved reply",
      timestamp: NOW,
      sequence: 1,
    });
    const response: Message = { ...savedMessage, id: "unsaved-message", content: "Accepted unsaved reply", sequence: 2 };
    resetThreadStoreForTests({ currentThreadId: THREAD_ID, records: seedThreadRecord(THREAD_ID, {
      runtimePhase: "running", turnExecutionId: EXECUTION_ID, messages: [savedMessage], serverMessageIds: { [savedMessage.id]: savedMessage.id },
    }), runningThreadIds: new Set([THREAD_ID]) });
    const events = [...turnEvents(EXECUTION_ID),
      envelope("publication-message", 4, EXECUTION_ID, { type: "publication.recorded", publicationId: "4",
        event: { type: "message", threadId: THREAD_ID, turnExecutionId: EXECUTION_ID, messageId: "unsaved-message", content: "Accepted unsaved reply", tokens: null } }),
      envelope("response-item", 5, EXECUTION_ID, { type: "item.recorded", item: { id: "response-item", threadId: THREAD_ID, turnId: TURN_ID,
        kind: "message", providerIdentities: [], createdAt: NOW, updatedAt: NOW, payload: { projection: "message", message: response } } }),
      envelope("terminal", 6, EXECUTION_ID, { type: "turn.completed", endedAt: NOW }),
    ].map((event) => ({ ...event, progressPosition: { epoch: "runtime-1", sequence: event.acceptedSequence } }));
    useThreadStore.getState().handleCanonicalProgress({ phase: "saved", threadId: THREAD_ID, epoch: "runtime-1", through: 3,
      revision: { conversationRevision: 3, rosterRevision: 0 }, events: events.slice(0, 3) });
    useThreadStore.getState().handleCanonicalProgress({ phase: "accepted", threadId: THREAD_ID, epoch: "runtime-1", from: 0, through: 6,
      events: events.map(({ durableRevision: _durableRevision, ...event }) => event) });
    expect(readThreadField(THREAD_ID, (record) => record.messages.map((message) => message.id))).toEqual(["saved-message", "unsaved-message"]);
    expect(readThreadField(THREAD_ID, (record) => record.serverMessageIds["unsaved-message"])).toBeUndefined();
    if (acknowledged) {
      useThreadStore.getState().handleCanonicalProgress({ phase: "saved", threadId: THREAD_ID, epoch: "runtime-1", through: 6,
        revision: { conversationRevision: 6, rosterRevision: 0 }, events: events.slice(3) });
      expect(readThreadField(THREAD_ID, (record) => record.serverMessageIds["unsaved-message"])).toBe("unsaved-message");
    }
    const replica = readThreadField(THREAD_ID, (record) => record.canonicalAgent);
    if (!replica) throw new Error("missing canonical replica");

    useThreadStore.getState().applyCanonicalReconnectRecoveries([{ phase: "recovery", threadId: THREAD_ID, epoch: "runtime-2",
      acceptedThrough: 0, savedThrough: 0, retained: [], loss: "runtime-restarted",
      durable: { mode: "snapshot", threadId: THREAD_ID, snapshot: { revision: replica.revision, state: replica.durableState } } }]);

    expect(readThreadField(THREAD_ID, (record) => record.messages)).toEqual(acknowledged ? [savedMessage, response] : [savedMessage]);
    expect(readThreadField(THREAD_ID, (record) => record.serverMessageIds)).toEqual({ "saved-message": "saved-message",
      ...(acknowledged ? { "unsaved-message": "unsaved-message" } : {}) });
    expect(readThreadField(THREAD_ID, (record) => record.runtimePhase)).toBe(acknowledged ? "completed" : "interrupted");
    expect(readThreadField(THREAD_ID, (record) => record.canonicalAgent.lostProgress)).toBe(true);
  });

  it("sends, not queues, a message after the canonical turn end overtakes the running set", async () => {
    const workspace = createMockWorkspace({ id: "workspace-1" });
    const thread = createMockThread({ id: THREAD_ID, workspace_id: workspace.id, provider: "codex" });
    useWorkspaceStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id, threads: [thread], activeThreadId: THREAD_ID });
    useQueueStore.setState({ queues: {}, inFlightQueuedMessages: {}, editingThreadId: null });
    seedRuntime("running", EXECUTION_ID, true);
    useThreadStore.getState().handleCanonicalAgentEvents(THREAD_ID, turnEvents(EXECUTION_ID, "completed"));
    useThreadStore.setState({ runningThreadIds: new Set([THREAD_ID]) });
    const send = vi.mocked(mockTransport.sendMessage).mockResolvedValueOnce(undefined);

    expect(isThreadExecuting(THREAD_ID)).toBe(false);
    const { result } = renderHook(() => useRevertTurnDisabledReason(THREAD_ID,
      { snapshot: undefined, listLoaded: false, allReverted: false }));
    expect(result.current).toBeNull();

    useComposerDraftStore.getState().setPendingPrefill("follow-up");
    render(createElement(Composer, { threadId: THREAD_ID, workspaceId: workspace.id }));
    const button = screen.getByRole("button", { name: "Send message" });
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.setup().click(button);
    await waitFor(() => expect({
      sent: send.mock.calls.map(([input]) => [input.threadId, input.content]),
      queued: useQueueStore.getState().queues[THREAD_ID]?.map(({ content }) => content) ?? [],
    }).toEqual({ sent: [[THREAD_ID, "follow-up"]], queued: [] }));
  });
});
