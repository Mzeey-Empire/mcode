import { describe, expect, it } from "vitest";
import { ReplayFixtureV1Schema } from "../models/replay.js";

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
  it("preserves interleaved executions and same-time event steps", () => {
    const parsed = ReplayFixtureV1Schema.parse(fixture());
    expect(parsed.events.map((event) => [event.order, event.atMs, event.envelope.routing.threadId]))
      .toEqual([[0, 0, "root"], [1, 0, "child"], [2, 10, "root"]]);
  });

  it("rejects unknown versions and unclassified fixture fields", () => {
    expect(ReplayFixtureV1Schema.safeParse({ ...fixture(), version: 2 }).success).toBe(false);
    expect(ReplayFixtureV1Schema.safeParse({ ...fixture(), extra: "unclassified" }).success).toBe(false);
  });

  it("rejects duplicate event and thread identities", () => {
    const duplicateEvent = fixture();
    duplicateEvent.events[1]!.envelope.eventId = "event-0";
    expect(ReplayFixtureV1Schema.safeParse(duplicateEvent).success).toBe(false);
    const duplicateThread = fixture();
    duplicateThread.threads[1]!.id = "root";
    expect(ReplayFixtureV1Schema.safeParse(duplicateThread).success).toBe(false);
  });

  it("rejects missing root, broken lineage and events routed outside the family", () => {
    expect(ReplayFixtureV1Schema.safeParse({ ...fixture(), rootThreadId: "absent" }).success).toBe(false);
    const brokenParent = fixture();
    brokenParent.threads[1]!.delegationCoordinatorThreadId = "absent";
    expect(ReplayFixtureV1Schema.safeParse(brokenParent).success).toBe(false);
    const brokenRouting = fixture();
    brokenRouting.events[0]!.envelope.routing.threadId = "absent";
    expect(ReplayFixtureV1Schema.safeParse(brokenRouting).success).toBe(false);
  });

  it("rejects gaps, reordered cursors, backward time and reversed execution sequence", () => {
    for (const orders of [[0, 2, 3], [1, 0, 2]]) {
      const input = fixture();
      input.events.forEach((event, index) => { event.order = orders[index]!; });
      expect(ReplayFixtureV1Schema.safeParse(input).success).toBe(false);
    }
    const backwardTime = fixture();
    backwardTime.events[0]!.atMs = 5;
    expect(ReplayFixtureV1Schema.safeParse(backwardTime).success).toBe(false);
    const backwardSequence = fixture();
    backwardSequence.events[2]!.envelope.acceptedSequence = 1;
    expect(ReplayFixtureV1Schema.safeParse(backwardSequence).success).toBe(false);
  });

  it("rejects events beyond the declared duration and invalid canonical payloads", () => {
    expect(ReplayFixtureV1Schema.safeParse({ ...fixture(), durationMs: 9 }).success).toBe(false);
    const invalidPayload = fixture();
    invalidPayload.events[0]!.envelope.payload.startedAt = "invalid";
    expect(ReplayFixtureV1Schema.safeParse(invalidPayload).success).toBe(false);
  });
});
