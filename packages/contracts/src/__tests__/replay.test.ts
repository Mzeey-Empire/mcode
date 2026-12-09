import { describe, expect, it } from "vitest";
import { ReplayFixtureV1Schema } from "../models/replay.js";
import { WS_METHODS } from "../ws/methods.js";
import { WS_CHANNELS } from "../ws/channels.js";

it("keeps replay runtime schemas out of the normal method and channel registries", () => {
  expect(Object.keys(WS_METHODS()).filter((method) => method.startsWith("replay."))).toEqual([]);
  expect(Object.keys(WS_CHANNELS).filter((channel) => channel.startsWith("replay."))).toEqual([]);
});

it("retains a replay roster notification's captured generation on the wire", () => {
  expect(WS_CHANNELS["subagents.changed"].parse({ threadId: "parent", epoch: "epoch", revision: 1,
    replay: { fixtureId: "synthetic", generation: 2 } })).toMatchObject({ replay: { fixtureId: "synthetic", generation: 2 } });
});

const replaySchema = ReplayFixtureV1Schema();

function fixture() {
  return {
    version: 1,
    id: "synthetic",
    title: "Synthetic replay",
    rootThreadId: "root",
    durationMs: 10,
    threads: [
      { id: "root", parentThreadId: null, delegationCoordinatorThreadId: null },
      { id: "child", parentThreadId: null, delegationCoordinatorThreadId: "root" },
    ],
    events: ["root", "child", "root"].map((threadId, order) => ({
      atMs: order === 2 ? 10 : 0,
      order,
      envelope: {
        eventId: `event-${order}`,
        routing: {
          threadId,
          turnId: `turn-${threadId}`,
          executionId: threadId === "root"
            ? "00000000-0000-4000-8000-000000000001"
            : "00000000-0000-4000-8000-000000000002",
        },
        sourceProviderId: "codex",
        sourceIdentities: [],
        acceptedSequence: threadId === "root" && order === 2 ? 2 : 1,
        durableRevision: order + 1,
        serverTimestamps: { acceptedAt: "2000-01-01T00:00:00.000Z" },
        payload: { type: "turn.started", startedAt: "2000-01-01T00:00:00.000Z" },
      },
    })),
  };
}

describe("replay fixture contract", () => {
  it("accepts delegated task history and rejects broken links, unknown fields and reversed changes", () => {
    const task = {
      taskId: "task", coordinatorThreadId: "root", childThreadId: "child", clientRequestId: "request",
      title: "Inspect files", prompt: "Review files", providerId: "codex", modelId: "gpt-5", reasoningLevel: "high",
      creatorTurnId: "turn-root", sourceToolCallId: "call", sourceMessageId: "message", createdAtMs: 0, endedAtMs: 10,
      stateChanges: [{ atMs: 0, state: "pending" }, { atMs: 5, state: "running" }, { atMs: 10, state: "completed" }],
    };
    const input = { ...fixture(), delegatedTasks: [task] };
    expect(replaySchema.parse(input).delegatedTasks[0]?.stateChanges.map((change) => [change.atMs, change.state]))
      .toEqual([[0, "pending"], [5, "running"], [10, "completed"]]);
    for (const invalid of [
      { ...task, childThreadId: "missing" }, { ...task, coordinatorThreadId: "missing" }, { ...task, unclassified: "private" },
      { ...task, stateChanges: [{ atMs: 10, state: "running" }, { atMs: 5, state: "completed" }] },
    ]) {
      expect(replaySchema.safeParse({ ...input, delegatedTasks: [invalid] }).success).toBe(false);
    }
  });
  it("preserves interleaved executions and same-time event steps", () => {
    const parsed = replaySchema.parse(fixture());
    expect(parsed.events.map((event) => [event.order, event.atMs, event.envelope.routing.threadId]))
      .toEqual([[0, 0, "root"], [1, 0, "child"], [2, 10, "root"]]);
  });

  it("rejects unknown versions and unclassified fixture fields", () => {
    expect(replaySchema.safeParse({ ...fixture(), version: 2 }).success).toBe(false);
    expect(replaySchema.safeParse({ ...fixture(), extra: "unclassified" }).success).toBe(false);
  });

  it("rejects duplicate event and thread identities", () => {
    const duplicateEvent = fixture();
    duplicateEvent.events[1]!.envelope.eventId = "event-0";
    expect(replaySchema.safeParse(duplicateEvent).success).toBe(false);
    const duplicateThread = fixture();
    duplicateThread.threads[1]!.id = "root";
    expect(replaySchema.safeParse(duplicateThread).success).toBe(false);
  });

  it("rejects missing root, broken lineage and events routed outside the family", () => {
    expect(replaySchema.safeParse({ ...fixture(), rootThreadId: "absent" }).success).toBe(false);
    const brokenParent = fixture();
    brokenParent.threads[1]!.delegationCoordinatorThreadId = "absent";
    expect(replaySchema.safeParse(brokenParent).success).toBe(false);
    const brokenRouting = fixture();
    brokenRouting.events[0]!.envelope.routing.threadId = "absent";
    expect(replaySchema.safeParse(brokenRouting).success).toBe(false);
  });

  it("rejects gaps, reordered cursors, backward time and reversed execution sequence", () => {
    for (const orders of [[0, 2, 3], [1, 0, 2]]) {
      const input = fixture();
      input.events.forEach((event, index) => { event.order = orders[index]!; });
      expect(replaySchema.safeParse(input).success).toBe(false);
    }
    const backwardTime = fixture();
    backwardTime.events[0]!.atMs = 5;
    expect(replaySchema.safeParse(backwardTime).success).toBe(false);
    const backwardSequence = fixture();
    backwardSequence.events[2]!.envelope.acceptedSequence = 1;
    expect(replaySchema.safeParse(backwardSequence).success).toBe(false);
  });

  describe.each(["thread.recorded", "child-thread.recorded"])("%s lineage", (kind) => {
    function recordedThread() {
      const input = fixture();
      const thread = {
        id: "child", workspaceId: "workspace", parentThreadId: "root", rootThreadId: "root",
        owningParentThreadId: "root", providerId: "codex", providerIdentities: [], activityState: "Idle",
        conversationRevision: 0, rosterRevision: 0,
        createdAt: "2000-01-01T00:00:00.000Z", updatedAt: "2000-01-01T00:00:00.000Z",
      };
      const payload = kind === "thread.recorded"
        ? { type: kind, thread }
        : { type: kind, parentThreadId: "root", childThread: thread };
      return { thread, input: { ...input, events: input.events.map((event, index) => index === 1
        ? { ...event, envelope: { ...event.envelope, payload } } : event) } };
    }

    it("accepts canonical references within the family", () => {
      expect(replaySchema.parse(recordedThread().input).events[1]?.envelope.payload.type).toBe(kind);
    });

    it.each(["id", "parentThreadId", "rootThreadId", "owningParentThreadId"])("rejects dangling %s", (field) => {
      const { input, thread } = recordedThread();
      Object.assign(thread, { [field]: "absent" });
      const result = replaySchema.safeParse(input);
      expect(result.success).toBe(false);
      if (result.success) throw new Error("Expected dangling thread reference rejection");
      expect(result.error.issues.map((issue) => issue.path)).toContainEqual([
        "events", 1, "envelope", "payload", kind === "thread.recorded" ? "thread" : "childThread", field,
      ]);
    });
  });

  it.each(["child-thread.recorded", "child-thread.bound"])("rejects a dangling canonical parent in %s", (kind) => {
    const input = fixture();
    const payload = kind === "child-thread.recorded"
      ? { type: kind, parentThreadId: "absent", childThread: {
        id: "child", workspaceId: "workspace", rootThreadId: "root", providerId: "codex", providerIdentities: [],
        activityState: "Idle", conversationRevision: 0, rosterRevision: 0,
        createdAt: "2000-01-01T00:00:00.000Z", updatedAt: "2000-01-01T00:00:00.000Z",
      } }
      : { type: kind, parentThreadId: "absent", childThreadId: "child",
        providerIdentity: { providerId: "codex", scope: "thread", provenance: "generated", value: "synthetic-child" } };
    const result = replaySchema.safeParse({ ...input, events: input.events.map((event, index) => index === 1
      ? { ...event, envelope: { ...event.envelope, payload } } : event) });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("Expected dangling parent rejection");
    expect(result.error.issues.map((issue) => issue.path)).toContainEqual([
      "events", 1, "envelope", "payload", "parentThreadId",
    ]);
  });

  it("rejects events beyond the declared duration and invalid canonical payloads", () => {
    expect(replaySchema.safeParse({ ...fixture(), durationMs: 9 }).success).toBe(false);
    const invalidPayload = fixture();
    invalidPayload.events[0]!.envelope.payload.startedAt = "invalid";
    expect(replaySchema.safeParse(invalidPayload).success).toBe(false);
  });
});
