import { afterEach, describe, expect, it, vi } from "vitest";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { runWithLayer } from "../../../../../../../packages/shared/src/effect/testing.js";
import { ActionPortMonitor, ActionPortMonitors, ActionPortMonitorsLive } from "../action-port-monitor.js";

const candidate = { host: "127.0.0.1", port: 3000, url: "http://127.0.0.1:3000/" };

describe("Effect action port monitor ownership", () => {
  afterEach(() => vi.useRealTimers());

  it.each([false, true])("closing the owner stops %s reachability polling", async (reachable) => {
    // Existing action callers fake Node intervals; the scope owns their release while TCP deadlines use Effect's clock.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await runWithLayer(Effect.gen(function* () {
      const context = yield* Effect.context();
      const runner: BoundaryRunner<never> = {
        run: (effect) => runBoundary(Effect.provide(effect, context)),
        start: (effect) => startBoundary(Effect.provide(effect, context)),
      };
      const owner = yield* Scope.fork(yield* Effect.scope);
      const services = yield* Layer.build(ActionPortMonitorsLive).pipe(Scope.provide(owner));
      let probes = 0;
      const publications: boolean[] = [];
      const monitor = new ActionPortMonitor("run-1", () => "2026-12-09T00:00:00Z", (port) => {
        publications.push(port.reachable);
      }, {
        scope: Context.get(services, ActionPortMonitors),
        runner,
        probe: () => Effect.sync(() => { probes++; return reachable; }),
      });
      monitor.pin(candidate);
      expect(probes).toBe(1);
      vi.advanceTimersByTime(reachable ? 5_000 : 1_000);
      expect(probes).toBe(2);
      expect(vi.getTimerCount()).toBe(1);
      yield* Scope.close(owner, Exit.void);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(30_000);
      monitor.write(new TextEncoder().encode("http://localhost:4000/"));
      expect(probes).toBe(2);
      expect(publications).toEqual(reachable ? [true] : []);
    }), TestClock.layer());
  });

  it("stop interrupts an in-flight probe and removes its deadline", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await runWithLayer(Effect.gen(function* () {
      const context = yield* Effect.context();
      const runner: BoundaryRunner<never> = {
        run: (effect) => runBoundary(Effect.provide(effect, context)),
        start: (effect) => startBoundary(Effect.provide(effect, context)),
      };
      let released = 0;
      const publications: boolean[] = [];
      const monitor = new ActionPortMonitor("run-1", () => "now", (port) => publications.push(port.reachable), {
        runner,
        probe: () => Effect.sleep(500).pipe(
          Effect.as(true),
          Effect.ensuring(Effect.sync(() => { released++; })),
        ),
      });
      monitor.pin(candidate);
      monitor.stop();
      expect(released).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      yield* TestClock.testClockWith((clock) => Effect.sync(() => {
        expect(clock.stateUnsafe().sleeps).toEqual([]);
      }));
      yield* TestClock.adjust(30_000);
      expect(released).toBe(1);
      expect(publications).toEqual([]);
    }), TestClock.layer());
  });
});
