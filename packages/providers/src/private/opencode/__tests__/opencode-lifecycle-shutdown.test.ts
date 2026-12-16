import * as NodeEvents from "node:events";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { ManagedRuntime } from "effect";
import { expect, it } from "vitest";
import { makeOpenCodeLifecycleLayer, OpenCodeLifecycle } from "../../../opencode-lifecycle.js";
import { mockShutdownHost } from "../../__tests__/helpers/mock-shutdown-host.js";
import { createTestOpenCodeProvider } from "./test-provider.js";
import { OpenCodeServerPool } from "../opencode-server-pool.js";

it("runtime disposal shuts down the OpenCode provider's owned server", async () => {
  const runtime = ManagedRuntime.make(makeOpenCodeLifecycleLayer());
  const lifecycle = await makeBoundaryRunner(runtime).run(OpenCodeLifecycle);
  const host = mockShutdownHost(() => {});
  host.effect = { ...host.effect, opencodeLifecycle: lifecycle };
  const terminated: number[] = [];
  const closedPorts: Array<{ hostname: string; port: number }> = [];
  const child = Object.assign(new NodeEvents.EventEmitter(), { pid: 4242, kill: () => true });
  const pool = new OpenCodeServerPool({
    spawn: () => child,
    waitForHealth: async () => {},
    terminateTree: async (pid) => { terminated.push(pid); },
    waitForPortClosed: async (hostname, port) => { closedPorts.push({ hostname, port }); },
    findFreePort: async () => 4096,
    now: () => 1_000,
    env: () => ({}),
  });
  const provider = createTestOpenCodeProvider(host, {
    settings: { get: getDefaultSettings },
    processScope: { create: () => null },
  });
  provider.configureTestSeams({ pool });
  try {
    await pool.acquire({ binaryPath: "opencode", cwd: "/w/a", hostname: "127.0.0.1" });
    await runtime.dispose();
    expect(terminated).toEqual([4242]);
    expect(closedPorts).toEqual([{ hostname: "127.0.0.1", port: 4096 }]);
    expect(pool.size).toBe(0);
  } finally {
    await provider.shutdown();
    await runtime.dispose();
  }
});
