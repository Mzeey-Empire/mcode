import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { makeBoundaryRunner, runBoundary, startBoundary } from "@mcode/shared/effect";
import { ManagedRuntime } from "effect";
import { expect, it, vi } from "vitest";
import { AcpLifecycle, makeAcpLifecycleLayer } from "../../../acp-lifecycle.js";
import { fixtureHost } from "../../claude/__tests__/helpers/provider-fixture.js";
import { AcpSessionRuntime } from "../../protocols/acp/acp-session-runtime.js";
import { createTestDevinProvider } from "./test-provider.js";

vi.mock("which", () => ({ default: async () => "fixture-devin" }));

it("passes the ACP lifecycle runner to Devin's model probe even when transport acquisition fails", async () => {
  const runtime = ManagedRuntime.make(makeAcpLifecycleLayer());
  const lifecycle = await makeBoundaryRunner(runtime).run(AcpLifecycle);
  const fallbackRun = vi.fn(runBoundary);
  const fallbackStart = vi.fn(startBoundary);
  const host = fixtureHost({ effect: { runner: { run: fallbackRun, start: fallbackStart }, acpLifecycle: lifecycle } });
  const start = AcpSessionRuntime.start;
  const transportFailure = new Error("fixture transport unavailable");
  const startSpy = vi.spyOn(AcpSessionRuntime, "start").mockImplementation((options) => start({
    ...options,
    transportFactory: async () => { throw transportFailure; },
  }));
  const provider = createTestDevinProvider(host, { settings: { get: () => getDefaultSettings() } }, 60_000);
  try {
    const models = await provider.listModels();
    expect(models.map((model) => model.id)).toContain("swe-2");
    expect(startSpy.mock.calls).toHaveLength(1);
    expect(startSpy.mock.calls[0]?.[0].effect?.runner).toBe(lifecycle.runner);
    expect(fallbackRun).not.toHaveBeenCalled();
    expect(fallbackStart).not.toHaveBeenCalled();
  } finally {
    await runtime.dispose();
    await provider.shutdown();
    startSpy.mockRestore();
  }
});
