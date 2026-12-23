// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcceptedCanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import type { CanonicalAgentProgressFrame } from "@mcode/contracts/models/canonical-agent-progress";
import { useThreadStore } from "./threadStore";
import { getTestThreadStreaming, resetThreadStoreForTests, seedThreadRecord } from "./thread-store-test-utils";
import { clearRecordCache } from "@/features/conversation/hydration/record-cache";
import { mockTransport } from "../__tests__/mocks/transport";
import { createAgentModelState } from "@mcode/contracts/compat/agent-model";
import { applyCanonicalProgressFrame } from "./canonical-agent-progress";
import { createCanonicalAgentReplica } from "./canonical-agent-replica";

vi.mock("@/transport", async () => ({ ...(await vi.importActual("@/transport")), getTransport: () => mockTransport }));

const THREAD = "replay-progress-thread";
const EXECUTION = "00000000-0000-4000-8000-000000000001";
const EPOCH = "replay:synthetic:1";
const NOW = "2000-01-01T00:00:00.000Z";
const ITEM = `assistant-text:${"a".repeat(64)}`;
const replay = { fixtureId: "synthetic", generation: 1 };

function envelope(sequence: number, payload: AcceptedCanonicalAgentEventEnvelope["payload"]): AcceptedCanonicalAgentEventEnvelope {
  return { eventId: `event-${sequence}`, routing: { threadId: THREAD, turnId: "turn", executionId: EXECUTION, itemId: ITEM },
    sourceProviderId: "codex", sourceIdentities: [], acceptedSequence: sequence, serverTimestamps: { acceptedAt: NOW },
    progressPosition: { epoch: EPOCH, sequence }, payload };
}

function accept(events: AcceptedCanonicalAgentEventEnvelope[]): void {
  const frame: CanonicalAgentProgressFrame = { phase: "accepted", threadId: THREAD, epoch: EPOCH, replay,
    from: (events[0]?.progressPosition.sequence ?? 1) - 1, through: events.at(-1)?.progressPosition.sequence ?? 0, events };
  useThreadStore.getState().handleCanonicalProgress(frame);
}

describe("replay progress uses live turn delivery", () => {
  it.each([EPOCH, null])("installs a rebuilt replay snapshot with an earlier saved revision after epoch %s", (epoch) => {
    const state = createAgentModelState();
    state.turns.turn = { id: "turn", threadId: THREAD, status: "Running", trigger: { kind: "user" },
      permissionMode: "full", approvalReviewMode: "manual", approvalReviewReason: "fixture", attemptOf: null,
      providerIdentities: [], startedAt: NOW, providerStartedAt: null, endedAt: null, ending: null, createdAt: NOW, updatedAt: NOW };
    const current = { ...createCanonicalAgentReplica(),
      revision: { conversationRevision: 10, rosterRevision: 2 },
      progress: epoch ? { epoch, acceptedThrough: 10, savedThrough: 10, retained: [] } : null };
    const frame: CanonicalAgentProgressFrame = { phase: "recovery", threadId: THREAD, epoch: "replay:synthetic:2",
      replay: { fixtureId: "synthetic", generation: 2 }, acceptedThrough: 0, savedThrough: 0, retained: [], loss: "none",
      durable: { mode: "snapshot", threadId: THREAD, snapshot: { state, revision: { conversationRevision: 3, rosterRevision: 0 } } } };
    const update = applyCanonicalProgressFrame(current, frame);
    expect(update.outcome).toBe("applied");
    expect(update.replica.state.turns.turn?.status).toBe("Running");
    expect(update.replica.progress).toEqual({ epoch: frame.epoch, acceptedThrough: 0, savedThrough: 0, retained: [] });
    if (epoch) expect(applyCanonicalProgressFrame(update.replica, { ...frame, epoch: EPOCH, replay }).outcome).toBe("ignored");
    expect(applyCanonicalProgressFrame({ ...current, progress: update.replica.progress }, frame).outcome).toBe("ignored");
    expect(applyCanonicalProgressFrame(current, { ...frame, replay: undefined, epoch: "durable:thread" }).outcome).toBe("ignored");
  });

  beforeEach(() => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      queueMicrotask(() => callback(0));
      return 1;
    });
    clearRecordCache();
    resetThreadStoreForTests({ currentThreadId: THREAD });
    useThreadStore.setState({ records: seedThreadRecord(THREAD, { runtimePhase: "idle" }) });
  });
  afterEach(() => vi.restoreAllMocks());

  it("dispatches replay turn and tool publications and exits running on its ending", () => {
    accept([envelope(1, { type: "publication.recorded", publicationId: "1", event: {
      type: "turnStarted", threadId: THREAD, turnExecutionId: EXECUTION,
    } }), envelope(2, { type: "publication.recorded", publicationId: "2", event: {
      type: "toolUse", threadId: THREAD, turnExecutionId: EXECUTION, toolCallId: "call", toolName: "Read", toolInput: {},
    } })]);
    expect(useThreadStore.getState().records.get(THREAD)?.runtimePhase).toBe("running");
    expect(useThreadStore.getState().records.get(THREAD)?.toolCalls.map((tool) => tool.id)).toEqual(["call"]);
    accept([envelope(3, { type: "publication.recorded", publicationId: "3", event: {
      type: "ended", threadId: THREAD, turnExecutionId: EXECUTION, reason: "completed", outcome: "completed",
    } })]);
    expect(useThreadStore.getState().records.get(THREAD)?.runtimePhase).toBe("completed");
  });

  it("keeps the live suffix once when its replay text checkpoint is saved", async () => {
    accept([envelope(1, { type: "publication.recorded", publicationId: "1", event: {
      type: "turnStarted", threadId: THREAD, turnExecutionId: EXECUTION,
    } })]);
    const checkpoint = envelope(2, { type: "item.recorded", item: { id: ITEM, threadId: THREAD, turnId: "turn", kind: "message",
      providerIdentities: [], payload: { projection: "assistantText", content: "Hello", isStreaming: true }, createdAt: NOW, updatedAt: NOW } });
    useThreadStore.getState().handleCanonicalProgress({ phase: "live", threadId: THREAD, epoch: EPOCH, replay,
      after: 1, liveSequence: 1, events: [{ type: "textDelta", threadId: THREAD, turnExecutionId: EXECUTION, textItemId: ITEM, delta: "Hello", isFinalResponse: true }] });
    accept([checkpoint]);
    useThreadStore.getState().handleCanonicalProgress({ phase: "live", threadId: THREAD, epoch: EPOCH, replay,
      after: 2, liveSequence: 2, events: [{ type: "textDelta", threadId: THREAD, turnExecutionId: EXECUTION, textItemId: ITEM, delta: " world", isFinalResponse: true }] });
    useThreadStore.getState().handleCanonicalProgress({ phase: "saved", threadId: THREAD, epoch: EPOCH, replay, through: 2,
      revision: { conversationRevision: 2, rosterRevision: 0 }, events: [envelope(1, { type: "publication.recorded", publicationId: "1",
        event: { type: "turnStarted", threadId: THREAD, turnExecutionId: EXECUTION } }), checkpoint].map((event) => ({ ...event, durableRevision: event.acceptedSequence })) });
    for (let index = 0; index < 8; index++) await Promise.resolve();
    expect(getTestThreadStreaming(THREAD)).toBe("Hello world");
    expect(useThreadStore.getState().records.get(THREAD)?.canonicalAgent.recoveryRequired).toBe(false);
  });

  // The server streams every piece of an append before the accepted frame that holds the whole appended text.
  it("shows text once when its content-appended checkpoint follows the live pieces", async () => {
    const started = envelope(1, { type: "publication.recorded", publicationId: "1", event: {
      type: "turnStarted", threadId: THREAD, turnExecutionId: EXECUTION } });
    const recorded = envelope(2, { type: "item.recorded", item: { id: ITEM, threadId: THREAD, turnId: "turn", kind: "message",
      providerIdentities: [], payload: { projection: "assistantText", content: "", isStreaming: true }, createdAt: NOW, updatedAt: NOW } });
    const appended = envelope(3, { type: "item.content-appended", text: "one two", offset: 0, updatedAt: NOW });
    accept([started, recorded]);
    for (const [index, delta] of ["one ", "two"].entries()) {
      useThreadStore.getState().handleCanonicalProgress({ phase: "live", threadId: THREAD, epoch: EPOCH, replay, after: 2,
        liveSequence: index + 1, events: [{ type: "textDelta", threadId: THREAD, turnExecutionId: EXECUTION, textItemId: ITEM, delta, isFinalResponse: true }] });
    }
    for (let index = 0; index < 8; index++) await Promise.resolve();
    expect(getTestThreadStreaming(THREAD)).toBe("one two");
    accept([appended]);
    useThreadStore.getState().handleCanonicalProgress({ phase: "saved", threadId: THREAD, epoch: EPOCH, replay, through: 3,
      revision: { conversationRevision: 3, rosterRevision: 0 },
      events: [started, recorded, appended].map((event) => ({ ...event, durableRevision: event.acceptedSequence })) });
    for (let index = 0; index < 8; index++) await Promise.resolve();
    expect(getTestThreadStreaming(THREAD)).toBe("one two");
    expect(useThreadStore.getState().records.get(THREAD)?.canonicalAgent.recoveryRequired).toBe(false);
  });
});
