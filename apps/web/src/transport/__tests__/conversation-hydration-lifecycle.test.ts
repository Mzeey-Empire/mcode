import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdjacentPrefetchScheduler } from "@/features/conversation/hydration/adjacent-prefetch";
import { scheduleDeferredWork } from "@/features/conversation/hydration/deferred-work";
import { ConversationHydration, makeConversationHydrationLayer } from "../conversationHydrationLayer";

const releases: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(releases.splice(0).map((release) => release()));
  vi.unstubAllGlobals();
});

function pending() {
  let resolve = () => {};
  const promise = new Promise<void>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function setup() {
  const runtime: ManagedRuntime.ManagedRuntime<ConversationHydration | TestClock.TestClock, never> = ManagedRuntime.make(
    makeConversationHydrationLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }, Effect.sleep)
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<ConversationHydration | TestClock.TestClock> = makeBoundaryRunner(runtime);
  const hydration = runtime.runSync(ConversationHydration);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  releases.push(() => runtime.dispose());
  return { hydration, clock, advance: (ms: number) => runBoundary(clock.adjust(ms)), shutdown: () => runtime.dispose() };
}

function frames() {
  const callbacks: FrameRequestCallback[] = [];
  const live = new Set<number>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callbacks.push(callback);
    live.add(callbacks.length);
    return callbacks.length;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { live.delete(id); });
  return { callbacks, live };
}

describe("conversation hydration scope", () => {
  it("starts hover prefetch at 50ms and replaces a superseded hover", async () => {
    const { hydration, advance } = setup();
    const started: string[] = [];
    const hover = (id: string) => () => hydration.enqueue(id, async () => { started.push(id); });
    hydration.scheduleHover(hover("old"));
    await advance(20);
    hydration.scheduleHover(hover("current"));

    await advance(49);
    expect(started).toEqual([]);
    await advance(1);
    expect(started).toEqual(["current"]);
  });

  it("promotes interactive requests and retains FIFO within each priority", async () => {
    const { hydration, advance } = setup();
    const first = pending();
    const second = pending();
    const started: string[] = [];
    hydration.enqueue("first", () => { started.push("first"); return first.promise; });
    hydration.enqueue("second", () => { started.push("second"); return second.promise; });
    const queue = (id: string, priority: "background" | "interactive" = "background") =>
      hydration.enqueue(id, async () => { started.push(id); }, priority);
    queue("background-first");
    queue("promoted");
    queue("background-last");
    queue("interactive-first", "interactive");
    queue("promoted", "interactive");
    queue("interactive-last", "interactive");
    expect(started).toEqual(["first", "second"]);

    first.resolve();
    await advance(0);
    expect(started).toEqual([
      "first", "second", "promoted", "interactive-first", "interactive-last", "background-first", "background-last",
    ]);
    second.resolve();
    await advance(0);
    expect(hydration.isPending("second")).toBe(false);
  });

  it("cancels timers, frames and queued work on renderer shutdown and fences late completions", async () => {
    const { hydration, clock, advance, shutdown } = setup();
    const frame = frames();
    const first = pending();
    const second = pending();
    const delivered: string[] = [];
    hydration.enqueue("first", () => first.promise);
    hydration.enqueue("second", () => second.promise);
    hydration.enqueue("queued", async () => { delivered.push("queued"); });
    const adjacent = createAdjacentPrefetchScheduler({ prefetch: async (id) => { delivered.push(id); } });
    adjacent.activate("selected", [{ id: "neighbor" }, { id: "selected" }]);
    hydration.scheduleHover(() => hydration.enqueue("hover", async () => { delivered.push("hover"); }));
    const deferred = scheduleDeferredWork(() => { delivered.push("frame"); });
    const timer = scheduleDeferredWork(() => { delivered.push("timer"); }, { delayMs: 80 });
    expect(frame.live.size).toBe(1);
    expect(hydration.isPending("queued")).toBe(true);

    await shutdown();
    await shutdown();
    adjacent.cancel();
    first.resolve();
    second.resolve();
    frame.callbacks[0]?.(16);
    await advance(1000);
    hydration.enqueue("after-close", async () => { delivered.push("after-close"); });

    expect(delivered).toEqual([]);
    expect(["first", "second", "queued", "neighbor", "after-close"].map((id) => hydration.isPending(id))).toEqual([false, false, false, false, false]);
    expect(deferred.cancelled).toBe(true);
    expect(timer.cancelled).toBe(true);
    expect(frame.live.size).toBe(0);
    expect(clock.stateUnsafe().sleeps).toEqual([]);
  });

  it("opens a fresh adjacent owner after StrictMode cleanup and keeps its queue working", async () => {
    const { hydration, advance } = setup();
    const first = pending();
    const second = pending();
    const delivered: string[] = [];
    hydration.enqueue("first", () => first.promise);
    hydration.enqueue("second", () => second.promise);
    const adjacent = createAdjacentPrefetchScheduler({ prefetch: async (id) => { delivered.push(id); } });
    adjacent.activate("selected", [{ id: "old" }, { id: "selected" }]);
    adjacent.cancel();
    adjacent.cancel();
    adjacent.activate("selected", [{ id: "current" }, { id: "selected" }]);
    expect(hydration.isPending("old")).toBe(false);
    expect(hydration.isPending("current")).toBe(true);

    first.resolve();
    second.resolve();
    await advance(0);
    expect(delivered).toEqual(["current"]);
    adjacent.activate("selected", [{ id: "next" }, { id: "selected" }]);
    await advance(0);
    expect(delivered).toEqual(["current", "next"]);
  });

  it("runs deferred work by 100ms without a frame and releases the losing wait", async () => {
    const { clock, advance } = setup();
    const frame = frames();
    const delivered: string[] = [];
    const deferred = scheduleDeferredWork(() => { delivered.push("deadline"); });
    await advance(99);
    expect(delivered).toEqual([]);
    await advance(1);
    expect(delivered).toEqual(["deadline"]);
    expect(deferred.cancelled).toBe(true);
    expect(frame.live.size).toBe(0);
    frame.callbacks[0]?.(110);
    await advance(0);
    expect(delivered).toEqual(["deadline"]);
    expect(clock.stateUnsafe().sleeps).toEqual([]);
  });

  it("releases failed speculative requests without blocking queued work", async () => {
    const { hydration, advance } = setup();
    const blocked = pending();
    const delivered: string[] = [];
    hydration.enqueue("blocked", () => blocked.promise);
    hydration.enqueue("failed", () => Promise.reject(new Error("offline")));
    hydration.enqueue("queued", async () => { delivered.push("queued"); });
    await advance(0);
    expect(delivered).toEqual(["queued"]);
    expect(hydration.isPending("failed")).toBe(false);
    blocked.resolve();
    await advance(0);
  });
});
