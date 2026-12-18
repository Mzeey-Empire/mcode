import { describe, expect, it } from "vitest";
import { createMockSubagentRosterEntry } from "@mcode/contracts/testing";
import { groupElapsed } from "../live-duration";

const at = (second: number) => new Date(`2026-10-10T10:00:${String(second).padStart(2, "0")}.000Z`).toISOString();
const NOW = Date.parse(at(48));

describe("groupElapsed", () => {
  it("runs from the earliest start to now while any agent is live", () => {
    const entries = [
      createMockSubagentRosterEntry({ startedAt: at(20) }),
      createMockSubagentRosterEntry({ startedAt: at(0), status: "finished", endedAt: at(10) }),
    ];
    expect(groupElapsed(entries, NOW)).toBe("48s");
  });

  it("stops at the latest end once every agent has ended", () => {
    const entries = [
      createMockSubagentRosterEntry({ startedAt: at(0), status: "finished", endedAt: at(10) }),
      createMockSubagentRosterEntry({ startedAt: at(20), status: "failed", endedAt: at(45) }),
    ];
    expect(groupElapsed(entries, NOW)).toBe("45s");
  });

  it("has no honest duration without agents, or when no ended agent reports an end", () => {
    expect(groupElapsed([], NOW)).toBeNull();
    expect(groupElapsed([createMockSubagentRosterEntry({ status: "finished", endedAt: null })], NOW)).toBeNull();
  });
});
