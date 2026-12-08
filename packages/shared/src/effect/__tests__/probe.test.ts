import { Context, Effect, Layer, ManagedRuntime } from "effect";
import { describe, expect, it } from "vitest";
import { makeBoundaryRunner, runBoundary } from "../boundary.js";
import { EffectProbe, makeEffectProbeLayer, newProbeCounts, probeSurface, runEffectProbe } from "../probe.js";
import { runWithLayer } from "../testing.js";

describe("effect probe", () => {
  it("returns the ok string once the scoped resource has been released", async () => {
    const counts = newProbeCounts();

    const result = await runBoundary(runEffectProbe("server", makeEffectProbeLayer({ counts })));

    expect(result).toBe("effect-probe ok surface=server");
    expect(counts).toEqual({ acquired: 1, released: 1 });
  });

  it("maps ProbeUnavailable to a value instead of rejecting, and still releases", async () => {
    const counts = newProbeCounts();

    const result = await runBoundary(runEffectProbe("web", makeEffectProbeLayer({ counts, available: false })));

    expect(result).toBe("effect-probe unavailable surface=web");
    expect(counts).toEqual({ acquired: 1, released: 1 });
  });

  it("releases the resource exactly once when the program fails", async () => {
    const counts = newProbeCounts();
    const failing = probeSurface("desktop").pipe(Effect.flatMap(() => Effect.fail("boom" as const)));

    await expect(runWithLayer(failing, makeEffectProbeLayer({ counts }))).rejects.toThrow();

    expect(counts).toEqual({ acquired: 1, released: 1 });
  });

  it("releases the resource when the program dies", async () => {
    const counts = newProbeCounts();
    const dying = probeSurface("desktop").pipe(Effect.flatMap(() => Effect.die(new Error("defect"))));

    await expect(runWithLayer(dying, makeEffectProbeLayer({ counts }))).rejects.toThrow("defect");

    expect(counts).toEqual({ acquired: 1, released: 1 });
  });

  it("holds the resource while the program runs", async () => {
    const counts = newProbeCounts();

    const during = await runWithLayer(
      probeSurface("server").pipe(Effect.map(() => ({ ...counts }))),
      makeEffectProbeLayer({ counts }),
    );

    expect(during).toEqual({ acquired: 1, released: 0 });
  });
});

describe("boundary runner", () => {
  it("provides the layer's service to every effect it runs and releases on dispose", async () => {
    const counts = newProbeCounts();
    const runtime = ManagedRuntime.make(makeEffectProbeLayer({ counts }));
    const boundary = makeBoundaryRunner(runtime);

    const first = await boundary.run(probeSurface("server").pipe(Effect.orDie));
    const second = await boundary.run(
      Effect.gen(function* () {
        const probe = yield* EffectProbe;
        return yield* probe.check("again");
      }).pipe(Effect.orDie),
    );

    expect(first).toBe("effect-probe ok surface=server");
    expect(second).toBe("effect-probe ok surface=again");
    expect(counts).toEqual({ acquired: 1, released: 0 });

    await runtime.dispose();

    expect(counts).toEqual({ acquired: 1, released: 1 });
  });

  it("resolves a service-free effect through runBoundary", async () => {
    await expect(runBoundary(Effect.succeed(42))).resolves.toBe(42);
  });

  it("rejects when a defect escapes, because typed failures cannot", async () => {
    const Greeting = Context.Service<{ readonly text: string }>("test/Greeting");
    const runtime = ManagedRuntime.make(Layer.succeed(Greeting)({ text: "hi" }));
    const boundary = makeBoundaryRunner(runtime);

    await expect(boundary.run(Effect.die(new Error("defect")))).rejects.toThrow("defect");
    await runtime.dispose();
  });
});
