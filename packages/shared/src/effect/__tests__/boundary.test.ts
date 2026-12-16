import { Effect, Layer, ManagedRuntime } from "effect";
import { describe, expect, it } from "vitest";
import { makeBoundaryRunner, startBoundary } from "../boundary.js";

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
