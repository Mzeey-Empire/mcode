import {
  AcpLifecycle, makeAcpLifecycleLayer,
  ClaudeLifecycle, makeClaudeLifecycleLayer,
  CodexLifecycle, makeCodexLifecycleLayer,
  CopilotLifecycle, makeCopilotLifecycleLayer,
} from "@mcode/providers";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime, Scope } from "effect";
import { expect, it } from "vitest";
import { shutdownProviderResources } from "../provider-shutdown.js";

it("joins Copilot teardown after ACP and closes its scope before ingress", async () => {
  const runtime = ManagedRuntime.make(Layer.mergeAll(
    makeCodexLifecycleLayer(), makeClaudeLifecycleLayer(), makeAcpLifecycleLayer(), makeCopilotLifecycleLayer(),
  ));
  const runner = makeBoundaryRunner(runtime);
  const codexLifecycle = await runner.run(CodexLifecycle);
  const claudeLifecycle = await runner.run(ClaudeLifecycle);
  const acpLifecycle = await runner.run(AcpLifecycle);
  const copilotLifecycle = await runner.run(CopilotLifecycle);
  const events: string[] = [];
  let release!: () => void;
  const drain = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const draining = new Promise<void>((resolve) => { started = resolve; });
  claudeLifecycle.own(async () => { events.push("Claude stopped"); });
  acpLifecycle.own(async () => { events.push("ACP stopped"); });
  copilotLifecycle.own(async () => {
    events.push("Copilot draining");
    started();
    await drain;
    events.push("Copilot stopped");
  });
  await copilotLifecycle.runner.run(Scope.addFinalizer(copilotLifecycle.scope, Effect.sync(() => { events.push("Copilot scope closed"); })));
  const shutdown = shutdownProviderResources({
    providers: { shutdown: () => Effect.sync(() => { events.push("providers stopped"); }) },
    runner,
    codexLifecycle, claudeLifecycle, acpLifecycle, copilotLifecycle,
    ingress: { stopAdmissionAndDrain: async () => { events.push("ingress closed"); } },
    setPhase: (phase) => { events.push(phase); },
    captureCleanupFailure: (cleanup) => cleanup(),
  });
  try {
    await draining;
    expect(events).toEqual(["shutdown providers", "providers stopped", "Claude stopped", "ACP stopped", "Copilot draining"]);
    release();
    await shutdown;
    expect(events).toEqual([
      "shutdown providers", "providers stopped", "Claude stopped", "ACP stopped", "Copilot draining", "Copilot stopped",
      "Copilot scope closed", "shutdown provider event workers", "ingress closed",
    ]);
    await copilotLifecycle.close();
    expect(events.filter((event) => event === "Copilot stopped")).toEqual(["Copilot stopped"]);
  } finally {
    release();
    await shutdown;
    await runtime.dispose();
  }
});

it("closes Copilot resources and drains ingress when provider teardown fails", async () => {
  const runtime = ManagedRuntime.make(Layer.mergeAll(makeCodexLifecycleLayer(), makeCopilotLifecycleLayer()));
  const runner = makeBoundaryRunner(runtime);
  const codexLifecycle = await runner.run(CodexLifecycle);
  const copilotLifecycle = await runner.run(CopilotLifecycle);
  const failure = new Error("SDK cleanup failed");
  const events: string[] = [];
  const failures: unknown[] = [];
  copilotLifecycle.own(async () => { throw failure; });
  await copilotLifecycle.runner.run(Scope.addFinalizer(copilotLifecycle.scope, Effect.sync(() => { events.push("Copilot scope closed"); })));
  try {
    await shutdownProviderResources({
      providers: { shutdown: () => Effect.void },
      runner,
      codexLifecycle, copilotLifecycle,
      ingress: { stopAdmissionAndDrain: async () => { events.push("ingress closed"); } },
      setPhase: () => {},
      captureCleanupFailure: async (cleanup) => {
        try { await cleanup(); }
        catch (error) { failures.push(error); }
      },
    });
    expect(events).toEqual(["Copilot scope closed", "ingress closed"]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toBeInstanceOf(AggregateError);
    if (failures[0] instanceof AggregateError) expect(failures[0].errors).toEqual([failure]);
  } finally {
    await expect(runtime.dispose()).rejects.toBeInstanceOf(Error);
  }
});
