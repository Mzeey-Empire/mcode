import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { SessionOccupancyEffects, SessionOccupancyLive } from "../../../features/session-occupancy/session-occupancy-registry.js";
import { createProviderComposition } from "../../../features/providers/composition/register-providers.js";
import { createProviderHostPorts } from "../../../features/providers/composition/provider-host-ports.js";

describe("runtime-owned session occupancy", () => {
  it("shares provider activity with server admission and rejects a retired session's close", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(10);
    try {
      await runBoundary(Effect.gen(function* () {
        const server = yield* SessionOccupancyEffects;
        const runner = { run: runBoundary, start: startBoundary };
        const dependencies = yield* Effect.promise(() => createProviderComposition(runner, { sessionOccupancy: server }));
        const ports = createProviderHostPorts({
          effect: { runner },
          occupancy: dependencies.occupancy,
          runtime: hostRuntime,
          mcode: { attach: async () => null, close: async () => {} },
          get envService(): never { throw new Error("Environment is unused by occupancy"); },
          get jobObject(): never { throw new Error("Processes are unused by occupancy"); },
          get browser(): never { throw new Error("Browser is unused by occupancy"); },
          get grants(): never { throw new Error("Grants are unused by occupancy"); },
          get ingress(): never { throw new Error("Ingress is unused by occupancy"); },
          turns: () => { throw new Error("Turns are unused by occupancy"); },
        });
        expect(ports.occupancy).toBe(server);
        expect(yield* SessionOccupancyEffects).toBe(server);
        const key = { providerId: "claude", threadId: "fixture-thread" };
        const oldEpoch = ports.occupancy.openSession(key);
        ports.occupancy.closeSession(key, oldEpoch);
        const replacement = ports.occupancy.openSession(key);
        clock.mockReturnValue(20);
        ports.occupancy.nativeChanged(key);
        ports.occupancy.closeSession(key, oldEpoch);
        expect(server.read(key, 20)).toEqual({ held: false, lastActivityAt: 20, lastUserTurnAt: null });
        expect(server.stamp(key)).toEqual({ at: 20, epoch: replacement });
      }).pipe(Effect.provide(SessionOccupancyLive)));
    } finally {
      clock.mockRestore();
    }
  });
});
