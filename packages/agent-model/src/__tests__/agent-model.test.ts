import { describe, expect, it } from "vitest";
import {
  AgentEventEnvelopeSchema,
  AgentTurnEndingSchema,
  AgentModelStateSchema,
  AgentThreadSchema,
  CanonicalAgentEventSchema,
  CollaborationActionSchema,
  ProviderIdentitySchema,
  ProviderSchema,
  createAgentModelState,
  reduceAgentEvent,
  reduceAgentEventBatch,
} from "../index.js";

const timestamps = {
  createdAt: "2026-08-09T12:00:00.000Z",
  updatedAt: "2026-08-09T12:00:00.000Z",
};
const executionId = "00000000-0000-4000-8000-000000000001";

function threadRecordedEvent(eventId: string, acceptedSequence: number) {
  return AgentEventEnvelopeSchema(CanonicalAgentEventSchema).parse({
    eventId,
    routing: { threadId: "thread-1", executionId },
    sourceProviderId: "codex",
    sourceIdentities: [],
    sourceSequence: 41,
    acceptedSequence,
    durableRevision: 3,
    providerTimestamp: "2026-08-09T11:59:59.000Z",
    serverTimestamps: {
      acceptedAt: "2026-08-09T12:00:00.000Z",
      persistedAt: "2026-08-09T12:00:00.010Z",
    },
    payload: {
      type: "thread.recorded",
      thread: {
        id: "thread-1",
        workspaceId: "workspace-1",
        rootThreadId: "thread-1",
        providerId: "codex",
        providerIdentities: [],
        activityState: "Active",
        conversationRevision: 3,
        rosterRevision: 0,
        ...timestamps,
      },
    },
  });
}

describe("canonical agent model", () => {
  it("keeps canonical IDs separate from optional provider identity", () => {
    const providerIdentity = ProviderIdentitySchema.parse({
      providerId: "codex",
      scope: "turn",
      value: "native-turn-7",
      provenance: "native",
    });

    const thread = AgentThreadSchema.parse({
      id: "thread-1",
      workspaceId: "workspace-1",
      rootThreadId: "thread-1",
      providerId: "codex",
      providerIdentities: [providerIdentity],
      activityState: "Active",
      conversationRevision: 0,
      rosterRevision: 0,
      ...timestamps,
    });

    expect(thread.id).toBe("thread-1");
    expect(thread.providerIdentities).toEqual([providerIdentity]);

    const threadWithoutNativeIdentity = AgentThreadSchema.parse({
      ...thread,
      providerIdentities: [],
    });
    expect(threadWithoutNativeIdentity.providerIdentities).toEqual([]);
  });

  it("keeps provider, accepted, durable, and transport ordering separate", () => {
    const event = threadRecordedEvent("event-1", 9);

    expect(event.sourceSequence).toBe(41);
    expect(event.acceptedSequence).toBe(9);
    expect(event.durableRevision).toBe(3);
    expect("websocketSequence" in event).toBe(false);

    const withTransportSequence = AgentEventEnvelopeSchema(CanonicalAgentEventSchema).safeParse({
      ...event,
      websocketSequence: 12,
    });
    expect(withTransportSequence.success).toBe(false);
  });

  it("rejects duplicate runtime capability declarations", () => {
    const result = ProviderSchema.safeParse({
      id: "codex",
      capabilities: [
        { name: "completion", support: "supported" },
        { name: "completion", support: "unsupported" },
      ],
    });

    expect(result.success).toBe(false);
  });

  it("models directional collaboration delivery separately from turn execution", () => {
    const action = CollaborationActionSchema.parse({
      id: "action-1",
      kind: "delegate",
      source: {
        threadId: "parent-thread",
        turnId: "parent-turn",
        itemId: "parent-item",
      },
      target: {
        threadId: "child-thread",
      },
      status: "Dispatched",
      deliveryUnknown: false,
      providerIdentities: [],
      ...timestamps,
    });

    expect(action.status).toBe("Dispatched");
    expect(action.target.turnId).toBeUndefined();

    const missingSourceItem = CollaborationActionSchema.safeParse({
      ...action,
      source: { threadId: "parent-thread", turnId: "parent-turn" },
    });
    expect(missingSourceItem.success).toBe(false);
  });

  it.each(["permission", "clarification"] as const)(
    "preserves %s routing as a directional collaboration action",
    (kind) => {
      const action = CollaborationActionSchema.parse({
        id: `action-${kind}`,
        kind,
        source: { threadId: "child-thread", turnId: "child-turn", itemId: `item-${kind}` },
        target: { threadId: "parent-thread", turnId: "parent-turn" },
        status: "Acknowledged",
        deliveryUnknown: false,
        providerIdentities: [],
        ...timestamps,
      });

      expect(action).toMatchObject({ kind, source: { threadId: "child-thread" }, target: { threadId: "parent-thread" } });
    },
  );

  it("represents each explicit turn lifecycle event", () => {
    const eventTypes = [
      { type: "turn.started", startedAt: timestamps.createdAt },
      { type: "turn.completed", endedAt: timestamps.updatedAt },
      { type: "turn.cancelled", endedAt: timestamps.updatedAt, reason: "user stop" },
      { type: "turn.interrupted", endedAt: timestamps.updatedAt, reason: "restart" },
      { type: "turn.errored", endedAt: timestamps.updatedAt, error: "provider failed" },
      {
        type: "ingest.overflow",
        endedAt: timestamps.updatedAt,
        acceptedStoppingSequence: 12,
        durableStoppingSequence: 10,
      },
      { type: "ingest.volatile-truncated", droppedEventCount: 4 },
      { type: "ingest.content-replaced", operationId: "lease:2", reason: "live publication is too large" },
    ];

    for (const event of eventTypes) {
      expect(CanonicalAgentEventSchema.safeParse(event).success).toBe(true);
    }
  });

  it("applies each event ID once", () => {
    let state = createAgentModelState();
    const history = [];
    let seed = 73;
    for (let sequence = 1; sequence <= 24; sequence += 1) {
      const event = threadRecordedEvent(`event-${sequence}`, sequence);
      const first = reduceAgentEvent(state, event);
      expect(first.outcome).toBe("applied");
      state = first.state;
      history.push(event);
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const replay = history[seed % history.length];
      if (!replay) throw new Error("missing generated replay");
      const beforeReplay = structuredClone(state);
      const duplicate = reduceAgentEvent(state, replay);
      expect(duplicate.outcome).toBe("duplicate");
      expect(duplicate.state).toBe(state);
      expect(duplicate.state).toEqual(beforeReplay);
    }
  });

  it("keeps the first confirmed terminal turn outcome", () => {
    const initialState = createAgentModelState();
    const created = AgentEventEnvelopeSchema(CanonicalAgentEventSchema).parse({
      ...threadRecordedEvent("event-1", 1),
      eventId: "event-2",
      acceptedSequence: 2,
      routing: { threadId: "thread-1", turnId: "turn-1", executionId },
      payload: {
        type: "turn.created",
        turn: {
          id: "turn-1",
          threadId: "thread-1",
          status: "Pending",
          trigger: { kind: "user" },
          permissionMode: "full",
          approvalReviewMode: "manual",
          approvalReviewReason: "manual-requested",
          providerIdentities: [],
          startedAt: null,
          endedAt: null,
          ...timestamps,
        },
      },
    });
    const terminalPayloads = (endedAt: string) => [
      { type: "turn.completed", endedAt },
      { type: "turn.errored", endedAt, error: "late provider failure",
        failure: { kind: "fatal", provider: "codex", message: "provider failed" } },
      { type: "turn.cancelled", endedAt, reason: "user stopped" },
      { type: "turn.interrupted", endedAt, reason: "limit reached", cause: "usage_limit",
        usageLimit: { resetsAt: "2026-08-09T16:00:00.000Z" } },
    ];
    let seed = 91;
    for (let history = 0; history < 16; history += 1) {
      const completed = AgentEventEnvelopeSchema(CanonicalAgentEventSchema).parse({
        ...created,
        eventId: "event-3",
        acceptedSequence: 3,
        payload: terminalPayloads("2026-08-09T12:00:01.000Z")[history % 4],
      });
      const pending = reduceAgentEvent(initialState, created);
      const terminal = reduceAgentEvent(pending.state, completed);
      expect(terminal.outcome).toBe("applied");
      const confirmedTurn = structuredClone(terminal.state.turns["turn-1"]);
      let state = terminal.state;
      for (let sequence = 4; sequence < 12; sequence += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const conflicting = AgentEventEnvelopeSchema(CanonicalAgentEventSchema).parse({
          ...completed,
          eventId: `event-${sequence}`,
          acceptedSequence: sequence,
          payload: terminalPayloads(`2026-08-09T12:00:${String(sequence).padStart(2, "0")}.000Z`)[
            sequence === 4 ? (history + 1) % 4 : seed % 4
          ],
        });
        const lateEvent = reduceAgentEvent(state, conflicting);
        expect(lateEvent.state.turns["turn-1"]).toEqual(confirmedTurn);
        expect(lateEvent.outcome).toBe("terminal-outcome-confirmed");
        state = lateEvent.state;
      }
    }
  });

  it("records the first provider frame once and ignores a later claim", () => {
    const envelope = AgentEventEnvelopeSchema(CanonicalAgentEventSchema);
    const turnRouting = { threadId: "thread-1", turnId: "turn-1", executionId };
    const created = envelope.parse({
      ...threadRecordedEvent("event-1", 1),
      eventId: "event-2",
      acceptedSequence: 2,
      routing: turnRouting,
      payload: {
        type: "turn.created",
        turn: {
          id: "turn-1", threadId: "thread-1", status: "Pending", trigger: { kind: "user" },
          permissionMode: "full", approvalReviewMode: "manual", approvalReviewReason: "manual-requested",
          providerIdentities: [], startedAt: null, endedAt: null, ...timestamps,
        },
      },
    });
    const providerStarted = (eventId: string, acceptedSequence: number, at: string) => envelope.parse({
      ...created, eventId, acceptedSequence, payload: { type: "turn.provider-started", at },
    });

    const thread = reduceAgentEvent(createAgentModelState(), threadRecordedEvent("event-1", 1));
    const pending = reduceAgentEvent(thread.state, created);
    expect(pending.state.turns["turn-1"]?.providerStartedAt).toBeNull();

    const first = reduceAgentEvent(pending.state, providerStarted("event-3", 3, "2026-08-09T12:00:01.000Z"));
    const replay = reduceAgentEvent(first.state, providerStarted("event-3", 3, "2026-08-09T12:00:01.000Z"));
    const later = reduceAgentEvent(first.state, providerStarted("event-4", 4, "2026-08-09T12:00:05.000Z"));

    expect(first.outcome).toBe("applied");
    expect(first.state.turns["turn-1"]?.providerStartedAt).toBe("2026-08-09T12:00:01.000Z");
    expect(replay.outcome).toBe("duplicate");
    expect(replay.state).toBe(first.state);
    expect(later.outcome).toBe("duplicate");
    expect(later.state.turns["turn-1"]?.providerStartedAt).toBe("2026-08-09T12:00:01.000Z");
  });

  it("reads a turn saved before provider start tracking as never started", () => {
    const savedTurn = {
      id: "turn-1", threadId: "thread-1", status: "Completed", trigger: { kind: "user" },
      permissionMode: "full", approvalReviewMode: "manual", approvalReviewReason: "manual-requested",
      providerIdentities: [], startedAt: timestamps.createdAt, endedAt: timestamps.updatedAt, ...timestamps,
    };

    const parsed = AgentModelStateSchema.parse({ ...createAgentModelState(), turns: { "turn-1": savedTurn } });

    expect(parsed.turns["turn-1"]?.providerStartedAt).toBeNull();
    expect(parsed.turns["turn-1"]?.ending).toBeNull();
  });

  it("reduces an explicit cancellation to the Cancelled terminal status", () => {
    const initialState = createAgentModelState();
    const thread = threadRecordedEvent("event-1", 1);
    const created = AgentEventEnvelopeSchema(CanonicalAgentEventSchema).parse({
      ...thread,
      eventId: "event-2",
      acceptedSequence: 2,
      routing: { threadId: "thread-1", turnId: "turn-1", executionId },
      payload: {
        type: "turn.created",
        turn: {
          id: "turn-1",
          threadId: "thread-1",
          status: "Pending",
          trigger: { kind: "user" },
          permissionMode: "full",
          approvalReviewMode: "manual",
          approvalReviewReason: "manual-requested",
          providerIdentities: [],
          startedAt: null,
          endedAt: null,
          ...timestamps,
        },
      },
    });
    const cancelled = AgentEventEnvelopeSchema(CanonicalAgentEventSchema).parse({
      ...created,
      eventId: "event-3",
      acceptedSequence: 3,
      payload: {
        type: "turn.cancelled",
        endedAt: timestamps.updatedAt,
        reason: "user stop",
      },
    });

    const result = reduceAgentEventBatch(initialState, [thread, created, cancelled]);

    expect(result.outcome).toBe("applied");
    expect(result.state.turns["turn-1"]?.status).toBe("Cancelled");
  });

  it("marks a saturated turn interrupted and its thread idle", () => {
    const initialState = createAgentModelState();
    const thread = threadRecordedEvent("event-1", 1);
    const created = AgentEventEnvelopeSchema(CanonicalAgentEventSchema).parse({
      ...thread,
      eventId: "event-2",
      acceptedSequence: 2,
      routing: { threadId: "thread-1", turnId: "turn-1", executionId },
      payload: {
        type: "turn.created",
        turn: {
          id: "turn-1",
          threadId: "thread-1",
          status: "Pending",
          trigger: { kind: "user" },
          permissionMode: "full",
          approvalReviewMode: "manual",
          approvalReviewReason: "manual-requested",
          providerIdentities: [],
          startedAt: null,
          endedAt: null,
          ...timestamps,
        },
      },
    });
    const overflow = AgentEventEnvelopeSchema(CanonicalAgentEventSchema).parse({
      ...created,
      eventId: "event-3",
      acceptedSequence: 3,
      payload: {
        type: "ingest.overflow",
        endedAt: timestamps.updatedAt,
        acceptedStoppingSequence: 2,
        durableStoppingSequence: 2,
      },
    });

    const result = reduceAgentEventBatch(initialState, [thread, created, overflow]);

    expect(result.outcome).toBe("applied");
    expect(result.state.turns["turn-1"]?.status).toBe("Interrupted");
    expect(result.state.threads["thread-1"]?.activityState).toBe("Idle");
    expect(result.state.turns["turn-1"]?.ending).toEqual({ outcome: "interrupted", cause: "saving_stopped" });
  });

  describe("turn endings", () => {
    const envelope = AgentEventEnvelopeSchema(CanonicalAgentEventSchema);
    const createdTurn = () => envelope.parse({
      ...threadRecordedEvent("event-1", 1),
      eventId: "event-2",
      acceptedSequence: 2,
      routing: { threadId: "thread-1", turnId: "turn-1", executionId },
      payload: {
        type: "turn.created",
        turn: {
          id: "turn-1", threadId: "thread-1", status: "Pending", trigger: { kind: "user" },
          permissionMode: "full", approvalReviewMode: "manual", approvalReviewReason: "manual-requested",
          providerIdentities: [], startedAt: null, endedAt: null, ...timestamps,
        },
      },
    });
    const endTurn = (payload: Record<string, unknown>) => {
      const created = createdTurn();
      const terminal = envelope.parse({ ...created, eventId: "event-3", acceptedSequence: 3, payload });
      return reduceAgentEventBatch(createAgentModelState(), [threadRecordedEvent("event-1", 1), created, terminal]);
    };

    it("replays a turn.cancelled written before stop causes as a user stop", () => {
      const result = endTurn({ type: "turn.cancelled", endedAt: timestamps.updatedAt, reason: "Turn cancelled" });

      expect(result.state.turns["turn-1"]?.ending).toEqual({ outcome: "cancelled", stop: { by: "user" } });
    });

    it("keeps a Mcode stop cause from a new turn.cancelled", () => {
      const result = endTurn({
        type: "turn.cancelled", endedAt: timestamps.updatedAt, reason: "Turn cancelled",
        stop: { by: "mcode", reason: "approval_unanswerable" },
      });

      expect(result.state.turns["turn-1"]?.ending).toEqual({
        outcome: "cancelled", stop: { by: "mcode", reason: "approval_unanswerable" },
      });
    });

    it("replays a turn.errored written before failures as fatal with its message and the turn provider", () => {
      const result = endTurn({ type: "turn.errored", endedAt: timestamps.updatedAt, error: "model not found" });

      expect(result.state.turns["turn-1"]?.ending).toEqual({
        outcome: "errored",
        failure: { kind: "fatal", provider: "codex", message: "model not found" },
      });
    });

    it("keeps a persisted failure from a new turn.errored", () => {
      const failure = {
        kind: "usage_limit", provider: "claude", message: "Usage limit reached", status: 429,
        resetsAt: "2026-08-09T16:00:00.000Z", limitType: "five_hour", retries: { made: 2, max: 10 },
      };

      const result = endTurn({ type: "turn.errored", endedAt: timestamps.updatedAt, error: "Usage limit reached", failure });

      expect(result.state.turns["turn-1"]?.ending).toEqual({ outcome: "errored", failure });
    });

    it("replays a turn.interrupted written before causes with cause unknown", () => {
      const legacy = endTurn({ type: "turn.interrupted", endedAt: timestamps.updatedAt, reason: "restart" });
      const current = endTurn({ type: "turn.interrupted", endedAt: timestamps.updatedAt, reason: "restart", cause: "app_closed" });

      expect(legacy.state.turns["turn-1"]?.ending).toEqual({ outcome: "interrupted", cause: "unknown" });
      expect(current.state.turns["turn-1"]?.ending).toEqual({ outcome: "interrupted", cause: "app_closed" });
    });

    it("keeps the usage limit on an interruption caused by one", () => {
      const usageLimit = { resetsAt: "2026-08-09T16:00:00.000Z", limitType: "five_hour" };

      const result = endTurn({ type: "turn.interrupted", endedAt: timestamps.updatedAt, reason: "limit", cause: "usage_limit", usageLimit });

      expect(result.state.turns["turn-1"]?.status).toBe("Interrupted");
      expect(result.state.turns["turn-1"]?.ending).toEqual({ outcome: "interrupted", cause: "usage_limit", usageLimit });
    });

    it("drops a usage limit attached to another interruption cause", () => {
      const result = endTurn({
        type: "turn.interrupted", endedAt: timestamps.updatedAt, reason: "closed", cause: "app_closed",
        usageLimit: { resetsAt: "2026-08-09T16:00:00.000Z" },
      });

      expect(result.state.turns["turn-1"]?.ending).toEqual({ outcome: "interrupted", cause: "app_closed" });
    });

    it("rejects an interrupted ending with unknown usage-limit fields", () => {
      const parsed = AgentTurnEndingSchema.safeParse({
        outcome: "interrupted", cause: "usage_limit", usageLimit: { resetsAt: "2026-08-09T16:00:00.000Z", retryAt: "x" },
      });

      expect(parsed.success).toBe(false);
    });

    it("leaves a completed turn without an ending", () => {
      const result = endTurn({ type: "turn.completed", endedAt: timestamps.updatedAt });

      expect(result.state.turns["turn-1"]?.status).toBe("Completed");
      expect(result.state.turns["turn-1"]?.ending).toBeNull();
    });

    it("rejects a persisted failure message over 8,000 characters", () => {
      const parsed = CanonicalAgentEventSchema.safeParse({
        type: "turn.errored", endedAt: timestamps.updatedAt, error: "x",
        failure: { kind: "fatal", provider: "codex", message: "x".repeat(8_001) },
      });

      expect(parsed.success).toBe(false);
    });
  });

  it("rejects a batch atomically when canonical routing conflicts", () => {
    const initialState = createAgentModelState();
    const valid = threadRecordedEvent("event-1", 1);
    const conflicting = AgentEventEnvelopeSchema(CanonicalAgentEventSchema).parse({
      ...valid,
      eventId: "event-2",
      acceptedSequence: 2,
      routing: { threadId: "different-thread", executionId },
    });

    const result = reduceAgentEventBatch(initialState, [valid, conflicting]);

    expect(result.outcome).toBe("rejected");
    expect(result.state).toBe(initialState);
    expect(result.state.threads).toEqual({});
  });

  it("rejects conflicting input at the same execution sequence", () => {
    const initialState = createAgentModelState();
    const first = threadRecordedEvent("event-1", 1);
    const conflicting = threadRecordedEvent("event-2", 1);

    const result = reduceAgentEventBatch(initialState, [first, conflicting]);

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("sequence-conflict");
    }
    expect(result.state).toBe(initialState);
  });

  it("rejects input that moves an execution sequence backward", () => {
    const initialState = createAgentModelState();
    const later = threadRecordedEvent("event-2", 2);
    const earlier = threadRecordedEvent("event-1", 1);

    const result = reduceAgentEventBatch(initialState, [later, earlier]);

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("sequence-conflict");
    }
    expect(result.state).toBe(initialState);
  });
});
