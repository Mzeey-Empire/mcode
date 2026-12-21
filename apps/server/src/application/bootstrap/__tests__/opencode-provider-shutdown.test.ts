import {
  CodexLifecycle, makeCodexLifecycleLayer,
  CopilotLifecycle, makeCopilotLifecycleLayer,
  OpenCodeLifecycle, makeOpenCodeLifecycleLayer,
} from "@mcode/providers";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime, Scope } from "effect";
import { expect, it } from "vitest";
import { shutdownProviderResources } from "../provider-shutdown.js";

it("joins OpenCode teardown after Copilot and closes its scope before ingress", async () => {
  const runtime = ManagedRuntime.make(Layer.mergeAll(
    makeCodexLifecycleLayer(), makeCopilotLifecycleLayer(), makeOpenCodeLifecycleLayer(),
  ));
  const runner = makeBoundaryRunner(runtime);
  const codexLifecycle = await runner.run(CodexLifecycle);
  const copilotLifecycle = await runner.run(CopilotLifecycle);
  const opencodeLifecycle = await runner.run(OpenCodeLifecycle);
  const events: string[] = [];
  let release!: () => void;
  const drain = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const draining = new Promise<void>((resolve) => { started = resolve; });
  copilotLifecycle.own(async () => { events.push("Copilot stopped"); });
  opencodeLifecycle.own(async () => {
    events.push("OpenCode draining");
    started();
    await drain;
    events.push("OpenCode stopped");
  });
  await opencodeLifecycle.runner.run(Scope.addFinalizer(opencodeLifecycle.scope, Effect.sync(() => { events.push("OpenCode scope closed"); })));
  const shutdown = shutdownProviderResources({
    providers: { shutdown: () => Effect.sync(() => { events.push("providers stopped"); }) },
    runner,
    codexLifecycle, copilotLifecycle, opencodeLifecycle,
    ingress: { stopAdmissionAndDrain: async () => { events.push("ingress closed"); } },
    setPhase: (phase) => { events.push(phase); },
    captureCleanupFailure: (cleanup) => cleanup(),
  });
  try {
    await draining;
    expect(events).toEqual(["shutdown providers", "providers stopped", "Copilot stopped", "OpenCode draining"]);
    release();
    await shutdown;
    await opencodeLifecycle.close();
    expect(events).toEqual([
      "shutdown providers", "providers stopped", "Copilot stopped", "OpenCode draining", "OpenCode stopped",
      "OpenCode scope closed", "shutdown provider event workers", "ingress closed",
    ]);
  } finally {
    release();
    await shutdown;
    await runtime.dispose();
  }
});

it("closes OpenCode resources and drains ingress when provider teardown fails", async () => {
  const runtime = ManagedRuntime.make(Layer.mergeAll(makeCodexLifecycleLayer(), makeOpenCodeLifecycleLayer()));
  const runner = makeBoundaryRunner(runtime);
  const codexLifecycle = await runner.run(CodexLifecycle);
  const opencodeLifecycle = await runner.run(OpenCodeLifecycle);
  const failure = new Error("serve cleanup failed");
  const events: string[] = [];
  const failures: unknown[] = [];
  opencodeLifecycle.own(async () => { throw failure; });
  await opencodeLifecycle.runner.run(Scope.addFinalizer(opencodeLifecycle.scope, Effect.sync(() => { events.push("OpenCode scope closed"); })));
  try {
    await shutdownProviderResources({
      providers: { shutdown: () => Effect.void },
      runner,
      codexLifecycle, opencodeLifecycle,
      ingress: { stopAdmissionAndDrain: async () => { events.push("ingress closed"); } },
      setPhase: () => {},
      captureCleanupFailure: async (cleanup) => {
        try { await cleanup(); }
        catch (error) { failures.push(error); }
      },
    });
    expect(events).toEqual(["OpenCode scope closed", "ingress closed"]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toBeInstanceOf(AggregateError);
    if (failures[0] instanceof AggregateError) expect(failures[0].errors).toEqual([failure]);
  } finally {
    await expect(runtime.dispose()).rejects.toBeInstanceOf(Error);
  }
});
