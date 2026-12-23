import { describe, expect, it } from "vitest";
import type { ReplayStatus } from "@mcode/contracts/models/replay";
import { createReplayState, formatReplayTime } from "../replay-state";

function status(overrides: Partial<ReplayStatus> = {}): ReplayStatus {
  return {
    fixtureId: "fixture", title: "Recording", rootThreadId: "root",
    threadIds: ["root", "child"], generation: 1, cursor: 3, eventCount: 10,
    offsetMs: 1_000, durationMs: 60_000, playing: false, speed: 1,
    loop: null, error: null,
    ...overrides,
  };
}

describe("replay family state", () => {
  it("invalidates a family once per new generation and fences stale replies", () => {
    const invalidated: string[][] = [];
    const replay = createReplayState((ids) => invalidated.push(ids));
    replay.accept(status());
    replay.accept(status({ generation: 2, cursor: 0, offsetMs: 0 }));
    replay.accept(status({ generation: 2, cursor: 1 }));
    replay.accept(status({ generation: 1, cursor: 99 }));

    expect(invalidated).toEqual([["root", "child"]]);
    expect(replay.getStatus("child")?.cursor).toBe(1);
    expect(replay.acceptsGeneration({ fixtureId: "fixture", generation: 1 })).toBe(false);
    expect(replay.acceptsGeneration({ fixtureId: "fixture", generation: 2 })).toBe(true);
    expect(replay.acceptsGeneration(undefined)).toBe(true);
  });

  it("invalidates old and new members when a generation changes the family", () => {
    const invalidated: string[][] = [];
    const replay = createReplayState((ids) => invalidated.push(ids));
    replay.accept(status());
    replay.accept(status({ generation: 2, threadIds: ["root", "next-child"] }));

    expect(invalidated).toEqual([["root", "child", "next-child"]]);
    expect(replay.getStatus("child")).toBeUndefined();
    expect(replay.getStatus("next-child")?.rootThreadId).toBe("root");
  });


});

describe("replay time labels", () => {
  it.each([
    [0, "0:00"], [9_999, "0:09"], [65_000, "1:05"],
    [3_599_999, "59:59"], [3_600_000, "1:00:00"], [36_061_000, "10:01:01"],
  ])("formats %i ms as %s", (milliseconds, expected) => {
    expect(formatReplayTime(milliseconds)).toBe(expected);
  });
});
