import { Cause, Effect, Exit, Layer, ManagedRuntime } from "effect";
import { describe, expect, it, vi } from "vitest";
import { makeBoundaryRunner, startBoundary } from "../boundary.js";

describe("abort-aware boundary", () => {
  it("interrupts running work and releases its resources before rejecting", async () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    const controller = new AbortController();
    const events: string[] = [];
    const exits: Exit.Exit<void>[] = [];
    try {
      const result = makeBoundaryRunner(runtime).runWithSignal(Effect.scoped(Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => { events.push("acquired"); }),
          () => Effect.sync(() => { events.push("released"); }),
        );
        yield* Effect.never;
      })).pipe(Effect.onExit((exit) => Effect.sync(() => { exits.push(exit); }))), controller.signal)
        .catch((error: unknown) => error);

      expect(events).toEqual(["acquired"]);
      controller.abort();
      const error = await result;
      expect(error).toBeInstanceOf(Error);
      expect(exits.map((exit) => Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))).toEqual([true]);
      expect(events).toEqual(["acquired", "released"]);
    } finally {
      await runtime.dispose();
    }
  });

  it("never starts work when the signal is already aborted", async () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    const controller = new AbortController();
    controller.abort();
    const events: string[] = [];
    try {
      const error: unknown = await makeBoundaryRunner(runtime).runWithSignal(
        Effect.sync(() => { events.push("started"); }), controller.signal,
      ).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(Error);
      expect(events).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it("returns the result and removes the abort listener after completion", async () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    let complete = (_value: number): void => undefined;
    const completion = new Promise<number>((resolve) => { complete = resolve; });
    try {
      const result = makeBoundaryRunner(runtime).runWithSignal(Effect.promise(() => completion), controller.signal);
      expect(add).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
      complete(42);
      await expect(result).resolves.toBe(42);
      expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]?.[1]);
      expect(remove).toHaveBeenCalledTimes(1);
    } finally {
      add.mockRestore();
      remove.mockRestore();
      await runtime.dispose();
    }
  });
});

describe.each(["managed", "service-free"] as const)("%s synchronous start", (kind) => {
  it("acquires immediately and releases once when stopped twice", async () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    const start = kind === "managed" ? makeBoundaryRunner(runtime).start : startBoundary;
    const events: string[] = [];
    const stop = start(Effect.scoped(Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => events.push("acquired")),
        () => Effect.sync(() => { events.push("released"); }),
      );
      yield* Effect.never;
    })));

    expect(events).toEqual(["acquired"]);
    stop();
    expect(events).toEqual(["acquired", "released"]);
    stop();
    expect(events).toEqual(["acquired", "released"]);
    await runtime.dispose();
  });

  it("does nothing when stopped after completion", async () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    const start = kind === "managed" ? makeBoundaryRunner(runtime).start : startBoundary;
    const events: string[] = [];
    const stop = start(Effect.sync(() => { events.push("completed"); }).pipe(
      Effect.ensuring(Effect.sync(() => { events.push("released"); })),
    ));

    expect(events).toEqual(["completed", "released"]);
    stop();
    stop();
    expect(events).toEqual(["completed", "released"]);
    await runtime.dispose();
  });
});
