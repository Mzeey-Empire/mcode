import { describe, expect, it } from "vitest";
import { Layer, ManagedRuntime } from "effect";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { BrowserAutomationCancelledError, BrowserAutomationScheduler } from "../scheduler.js";

describe("automation scheduler interruption", () => {
  it("aborts an uncooperative running job and releases its slot for the next target", async () => {
    const scheduler = new BrowserAutomationScheduler(1, 32);
    let runningSignal: AbortSignal | undefined;
    const order: string[] = [];
    const running = scheduler.enqueue("first", (signal) => {
      runningSignal = signal;
      order.push("first");
      return new Promise<never>(() => undefined);
    });
    const next = scheduler.enqueue("second", async () => {
      order.push("second");
      return "finished";
    });
    expect(scheduler.getCounters()).toEqual({ active: 1, queued: 1, targets: 2 });
    running.cancel();
    expect(runningSignal?.aborted).toBe(true);
    await expect(running.promise).rejects.toBeInstanceOf(BrowserAutomationCancelledError);
    await expect(next.promise).resolves.toBe("finished");
    expect(order).toEqual(["first", "second"]);
    expect(scheduler.getCounters()).toEqual({ active: 0, queued: 0, targets: 0 });
  });

  it("runtime disposal cancels waiting jobs without starting them", async () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    const scheduler = new BrowserAutomationScheduler(1, 32, makeBoundaryRunner(runtime));
    const started: string[] = [];
    const running = scheduler.enqueue("first", () => {
      started.push("first");
      return new Promise<never>(() => undefined);
    });
    const waiting = scheduler.enqueue("second", async () => {
      started.push("second");
      return "unexpected";
    });
    const outcomes = Promise.allSettled([running.promise, waiting.promise]);
    await runtime.dispose();
    expect(await outcomes).toMatchObject([
      { status: "rejected", reason: { _tag: "BrowserAutomationCancelledError" } },
      { status: "rejected", reason: { _tag: "BrowserAutomationCancelledError" } },
    ]);
    expect(started).toEqual(["first"]);
    expect(scheduler.getCounters()).toEqual({ active: 0, queued: 0, targets: 0 });
  });
});
