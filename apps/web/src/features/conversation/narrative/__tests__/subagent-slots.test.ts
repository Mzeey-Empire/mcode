import { describe, expect, it } from "vitest";
import type { SubagentRosterEntry } from "@mcode/contracts/models/subagent-roster";
import { createMockSubagentRosterEntry } from "@mcode/contracts/testing";
import { avatarsThatFit } from "../subagent-avatar-fit";
import { hiddenSummary, layoutSubagentSlots, MAX_SUBAGENT_TILES, sortByStart, type SubagentSlot } from "../subagent-slots";

function slot(id: string, second: number, overrides: Partial<SubagentRosterEntry> = {}, rosterIndex = 0): SubagentSlot {
  const entry = createMockSubagentRosterEntry({
    id, title: id, startedAt: `2026-10-10T10:00:${String(second).padStart(2, "0")}.000Z`, ...overrides,
  });
  return { key: id, view: { kind: "resolved", title: id, entry }, rosterIndex };
}

function pending(id: string): SubagentSlot {
  return { key: id, view: { kind: "pending", title: id }, rosterIndex: undefined };
}

const keys = (slots: readonly SubagentSlot[]) => slots.map((entry) => entry.key);
const many = (count: number, overrides: Record<number, Partial<SubagentRosterEntry>> = {}) =>
  Array.from({ length: count }, (_, index) => slot(`a${index + 1}`, index, overrides[index + 1]));

describe("sortByStart", () => {
  it("orders by start, then roster order, and puts an agent the roster has not reported last", () => {
    const sorted = sortByStart([pending("p1"), slot("late", 9), slot("tie-b", 3, {}, 7), slot("tie-a", 3, {}, 2), pending("p2")]);
    expect(keys(sorted)).toEqual(["tie-a", "tie-b", "late", "p1", "p2"]);
  });
});

describe("layoutSubagentSlots", () => {
  it("shows every tile up to the cap", () => {
    const { visible, hidden } = layoutSubagentSlots(many(MAX_SUBAGENT_TILES));
    expect(visible).toHaveLength(MAX_SUBAGENT_TILES);
    expect(hidden).toEqual([]);
  });

  it("holds the sixth and later tiles behind one plus tile when there are more than the cap", () => {
    const { visible, hidden } = layoutSubagentSlots(many(8));
    expect(keys(visible)).toEqual(["a1", "a2", "a3", "a4", "a5"]);
    expect(keys(hidden)).toEqual(["a6", "a7", "a8"]);
  });

  it("promotes hidden needs-you and failed agents over the latest-started ordinary tiles", () => {
    const { visible, hidden } = layoutSubagentSlots(many(8, { 7: { status: "failed" }, 8: { status: "needs-you" } }));
    expect(keys(visible)).toEqual(["a1", "a2", "a3", "a7", "a8"]);
    expect(keys(hidden)).toEqual(["a4", "a5", "a6"]);
  });

  it("does not demote a visible agent that also needs attention", () => {
    const { visible, hidden } = layoutSubagentSlots(many(7, {
      1: { status: "failed" }, 2: { status: "failed" }, 3: { status: "needs-you" }, 4: { status: "needs-you" }, 5: { status: "failed" }, 7: { status: "failed" },
    }));
    expect(keys(visible)).toEqual(["a1", "a2", "a3", "a4", "a5"]);
    expect(keys(hidden)).toEqual(["a6", "a7"]);
  });
});

describe("hiddenSummary", () => {
  it("groups the hidden statuses into working, failed, stopped and finished, and omits empty parts", () => {
    const hidden = [
      slot("a", 1, { status: "running" }), slot("b", 2, { status: "setting-up" }), slot("c", 3, { status: "needs-you" }),
      slot("d", 4, { status: "finished" }), slot("e", 5, { status: "failed" }), slot("f", 6, { status: "stopped" }),
    ];
    expect(hiddenSummary(hidden)).toBe("+3 working, 1 failed, 1 stopped, 1 finished");
    expect(hiddenSummary(hidden.slice(0, 1))).toBe("+1 working");
  });

  it("puts the plus sign on whichever part comes first", () => {
    expect(hiddenSummary([slot("a", 1, { status: "finished" }), slot("b", 2, { status: "finished" })])).toBe("+2 finished");
  });

  it("counts an agent the roster has not reported as working", () => {
    expect(hiddenSummary([pending("p"), slot("a", 1, { status: "finished" })])).toBe("+1 working, 1 finished");
  });
});

describe("avatarsThatFit", () => {
  it("draws the cap when the row is not measured, and fewer when there are fewer agents", () => {
    expect(avatarsThatFit({ total: 7, narrow: false, room: undefined })).toBe(5);
    expect(avatarsThatFit({ total: 7, narrow: true, room: undefined })).toBe(3);
    expect(avatarsThatFit({ total: 2, narrow: false, room: undefined })).toBe(2);
  });

  it("drops one avatar at a time as room shrinks, and never below one", () => {
    const counts = [400, 140, 112, 80, 30].map((room) => avatarsThatFit({ total: 7, narrow: false, room }));
    expect(counts).toEqual([5, 3, 2, 1, 1]);
  });
});
