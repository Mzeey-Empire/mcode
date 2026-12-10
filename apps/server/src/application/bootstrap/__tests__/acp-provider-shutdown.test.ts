import {
  AcpLifecycle, makeAcpLifecycleLayer,
  ClaudeLifecycle, makeClaudeLifecycleLayer,
  CodexLifecycle, makeCodexLifecycleLayer,
} from "@mcode/providers";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime, Scope } from "effect";
import { expect, it } from "vitest";
import { shutdownProviderResources } from "../provider-shutdown.js";

it("closes ACP after Claude and before ingress stops accepting provider output", async () => {
  const runtime = ManagedRuntime.make(Layer.mergeAll(
    makeCodexLifecycleLayer(), makeClaudeLifecycleLayer(), makeAcpLifecycleLayer(),
  ));
  const runner = makeBoundaryRunner(runtime);
  const codexLifecycle = await runner.run(CodexLifecycle);
  const claudeLifecycle = await runner.run(ClaudeLifecycle);
  const acpLifecycle = await runner.run(AcpLifecycle);
  const events: string[] = [];
  claudeLifecycle.own(async () => { events.push("Claude stopped"); });
  acpLifecycle.own(async () => { events.push("ACP stopped"); });
  await acpLifecycle.runner.run(Scope.addFinalizer(acpLifecycle.scope, Effect.sync(() => { events.push("ACP scope closed"); })));
  try {
    await shutdownProviderResources({
      providers: { shutdown: () => Effect.sync(() => { events.push("providers stopped"); }) },
      runner,
      codexLifecycle,
      claudeLifecycle,
      acpLifecycle,
      ingress: { stopAdmissionAndDrain: async () => { events.push("ingress closed"); } },
      setPhase: (phase) => { events.push(phase); },
      captureCleanupFailure: (cleanup) => cleanup(),
    });
    expect(events).toEqual([
      "shutdown providers", "providers stopped", "Claude stopped", "ACP stopped", "ACP scope closed",
      "shutdown provider event workers", "ingress closed",
    ]);
  } finally {
    await runtime.dispose();
  }
});
