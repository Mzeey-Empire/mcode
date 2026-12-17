import { describe, expect, it } from "vitest";
import type { ReplayStatus } from "@mcode/contracts/models/replay";
import { ReplayClock } from "../replay-clock";

const base: ReplayStatus = {
  fixtureId: "fixture", title: "Recording", rootThreadId: "root", threadIds: ["root"],
  generation: 1, cursor: 0, eventCount: 10, offsetMs: 0, durationMs: 60_000, playing: true,
  speed: 1, loop: null, error: null,
};
const at = (offsetMs: number, extra: Partial<ReplayStatus> = {}): ReplayStatus => ({ ...base, offsetMs, ...extra });

describe("replay clock", () => {
  it("reads a stamp as the position the transport held when it was made", () => {
    const clock = new ReplayClock();
    clock.observe(at(0), 1_000);
    clock.observe(at(2_000), 3_000);
    // The transport paused here for thirty seconds of wall time, then played on.
    clock.observe(at(2_000, { playing: false }), 3_500);
    clock.observe(at(2_500), 33_000);
    expect(clock.offsetAt(3_000)).toBe(2_000);
    expect(clock.offsetAt(33_000)).toBe(2_500);
    // A label that wall time would have counted as 30s longer.
    expect(clock.now() - clock.offsetAt(3_000)).toBe(500);
  });

  it("reads a stamp from before the first status as the start of the recording", () => {
    const clock = new ReplayClock();
    clock.observe(at(0), 50_000);
    clock.observe(at(1_000), 51_000);
    expect(clock.offsetAt(7_000)).toBe(0);
  });

  it("keeps stamps made after a seek on the new position, not on the history it replaced", () => {
    const clock = new ReplayClock();
    clock.observe(at(30_000), 1_000);
    clock.observe(at(32_000), 3_000);
    clock.observe(at(10_000, { generation: 2, playing: false }), 4_000);
    expect(clock.now()).toBe(10_000);
    expect(clock.offsetAt(4_000)).toBe(10_000);
    expect(clock.offsetAt(1_000)).toBe(10_000);
  });

  it("has not reached a stamp the transport has not reported past, while it plays", () => {
    const clock = new ReplayClock();
    clock.observe(at(0), 1_000);
    clock.observe(at(2_000), 3_000);
    expect(clock.reached(3_000)).toBe(true);
    // The event came after the latest status, so its position is still the next one.
    expect(clock.reached(3_400)).toBe(false);
    clock.observe(at(3_000), 4_000);
    expect(clock.reached(3_400)).toBe(true);
    expect(clock.offsetAt(3_400)).toBe(3_000);
  });

  it("reaches every stamp once paused, because no later position will arrive", () => {
    const clock = new ReplayClock();
    clock.observe(at(2_000), 3_000);
    clock.observe(at(2_000, { playing: false }), 3_500);
    expect(clock.reached(9_000)).toBe(true);
  });

  it("never reads past the end of the recording", () => {
    const clock = new ReplayClock();
    clock.observe(at(61_000, { durationMs: 60_000 }), 1_000);
    expect(clock.now()).toBe(60_000);
  });
});
