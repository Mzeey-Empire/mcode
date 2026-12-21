import { Cause, Exit, Fiber } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startInterval, startTimeout } from "../boundary.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Effect timer starters", () => {
  it("fires once after the delay and completes its fiber", async () => {
    let fiber: Fiber.Fiber<unknown, unknown> | undefined;
    const events: string[] = [];
    const cancel = startTimeout(100, () => {
      fiber = Fiber.getCurrent();
      events.push("fired");
    });

    await vi.advanceTimersByTimeAsync(99);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(["fired"]);
    expect(fiber?.pollUnsafe()).toEqual(Exit.void);
    expect(vi.getTimerCount()).toBe(0);
    cancel();
    cancel();
    await vi.advanceTimersByTimeAsync(100);
    expect(events).toEqual(["fired"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels before the deadline and releases the timer exactly once", async () => {
    const events: string[] = [];
    const cancel = startTimeout(100, () => { events.push("fired"); });

    await vi.advanceTimersByTimeAsync(99);
    cancel();
    cancel();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(101);
    expect(events).toEqual([]);
  });

  it("ticks at the period and stops on cancellation", async () => {
    const events: number[] = [];
    const started = Date.now();
    const cancel = startInterval(100, () => { events.push(Date.now() - started); });

    await vi.advanceTimersByTimeAsync(99);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(201);
    expect(events).toEqual([100, 200, 300]);
    cancel();
    cancel();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(events).toEqual([100, 200, 300]);
  });

  it("keeps the cadence when callbacks consume time", async () => {
    const events: number[] = [];
    const started = Date.now();
    const cancel = startInterval(100, () => {
      events.push(Date.now() - started);
      vi.setSystemTime(Date.now() + 25);
    });

    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(events).toEqual([100]);
      await vi.advanceTimersByTimeAsync(74);
      expect(events).toEqual([100]);
      await vi.advanceTimersByTimeAsync(1);
      expect(events).toEqual([100, 200]);
    } finally {
      cancel();
    }
  });

  it.each(["timeout", "interval"] as const)("terminates a throwing %s callback with a defect", async (kind) => {
    let fiber: Fiber.Fiber<unknown, unknown> | undefined;
    const error = new Error("timer callback failed");
    const events: string[] = [];
    const start = kind === "timeout" ? startTimeout : startInterval;
    const cancel = start(100, () => {
      fiber = Fiber.getCurrent();
      events.push("fired");
      throw error;
    });

    await vi.advanceTimersByTimeAsync(100);
    const exit = fiber?.pollUnsafe();
    expect(exit && Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toBe(error);
    cancel();
    await vi.advanceTimersByTimeAsync(200);
    expect(events).toEqual(["fired"]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
