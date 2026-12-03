import { afterEach, describe, expect, it, vi } from "vitest";
import { LaunchController } from "../launch-controller.js";

afterEach(() => vi.useRealTimers());
describe("launch controller", () => {
  function setup(classification: "updated" | "same" | "fresh" = "updated") {
    const calls: string[] = [];
    const controller = new LaunchController({ classification, openMain: () => calls.push("main"), writeVersion: () => calls.push("version"), showCard: () => calls.push("card"), closeCard: () => calls.push("close"), publish: () => {} });
    controller.dispatch({ type: "spawned", startupId: "a" });
    return { controller, calls };
  }
  it("never flashes a card for a quick update and writes only when ready", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "applying", done: 0, total: 1 } });
    vi.advanceTimersByTime(399);
    expect(calls).toEqual([]);
    controller.dispatch({ type: "ready" });
    vi.advanceTimersByTime(1000);
    controller.dispatch({ type: "ready" });
    expect(calls).toEqual(["version", "main", "close"]);
  });
  it("shows after 400ms of work then opens main on completion", () => {
    vi.useFakeTimers();
    const { controller, calls } = setup();
    vi.advanceTimersByTime(1000);
    expect(calls).toEqual([]);
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "working", stage: "saving", done: 0, total: 2 } });
    vi.advanceTimersByTime(400);
    expect(calls).toEqual(["card"]);
    controller.dispatch({ type: "work", startupId: "a", work: { kind: "done" } });
    expect(calls).toEqual(["card", "version", "main", "close"]);
  });
  it.each(["same", "fresh"] as const)("opens %s immediately without recording success", (classification) => {
    const { calls } = setup(classification);
    expect(calls).toEqual(["main"]);
  });
});
