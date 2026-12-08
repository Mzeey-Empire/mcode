import { CodexLifecycle, makeCodexLifecycleLayer } from "@mcode/providers";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { Effect, ManagedRuntime, Scope } from "effect";
import { expect, it } from "vitest";
import { shutdownProviderResources } from "../provider-shutdown.js";

it("closes remaining Codex session scopes before closing provider ingress", async () => {
  const runtime = ManagedRuntime.make(makeCodexLifecycleLayer());
  const runner = makeBoundaryRunner(runtime);
  const events: string[] = [];
  const lifecycle = await runner.run(CodexLifecycle);
  await lifecycle.runner.run(Effect.gen(function* () {
    const session = yield* Scope.fork(lifecycle.scope);
    yield* Scope.addFinalizer(session, Effect.sync(() => { events.push("session closed"); }));
  }));
  try {
    await shutdownProviderResources({
      providers: { shutdown: async () => { events.push("providers stopped"); } },
      codexLifecycle: lifecycle,
      ingress: { stopAdmissionAndDrain: async () => { events.push("ingress closed"); } },
      setPhase: (phase) => { events.push(phase); },
      captureCleanupFailure: (cleanup) => cleanup(),
    });
    expect(events).toEqual([
      "shutdown providers", "providers stopped", "session closed",
      "shutdown provider event workers", "ingress closed",
    ]);
    await lifecycle.close();
    expect(events.filter((event) => event === "session closed")).toHaveLength(1);
  } finally {
    await runtime.dispose();
  }
});
