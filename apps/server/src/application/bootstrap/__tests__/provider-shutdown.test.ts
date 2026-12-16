import { ClaudeLifecycle, makeClaudeLifecycleLayer, CodexLifecycle, makeCodexLifecycleLayer, ProviderOperationFailed, type DevinProviderBoundary } from "@mcode/providers";
import { makeBoundaryRunner, runBoundary } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime, Scope } from "effect";
import { expect, it } from "vitest";
import { shutdownProviderResources } from "../provider-shutdown.js";
import { ProviderResources } from "../../../features/providers/composition/provider-resources.js";
import { runShutdownPhases } from "../../../runtime/lifecycle/shutdown-phases.js";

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
      providers: { shutdown: () => Effect.sync(() => { events.push("providers stopped"); }) },
      runner,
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

it("closes remaining Codex and Claude scopes in the provider phase before closing ingress", async () => {
  const runtime = ManagedRuntime.make(Layer.mergeAll(makeCodexLifecycleLayer(), makeClaudeLifecycleLayer()));
  const runner = makeBoundaryRunner(runtime);
  const events: string[] = [];
  const lifecycle = await runner.run(CodexLifecycle);
  const claudeLifecycle = await runner.run(ClaudeLifecycle);
  claudeLifecycle.own(async () => { events.push("Claude facade stopped"); });
  await claudeLifecycle.runner.run(Scope.addFinalizer(claudeLifecycle.scope, Effect.sync(() => { events.push("Claude query closed"); })));
  await lifecycle.runner.run(Effect.gen(function* () {
    const session = yield* Scope.fork(lifecycle.scope);
    yield* Scope.addFinalizer(session, Effect.sync(() => { events.push("session closed"); }));
  }));
  try {
    await shutdownProviderResources({
      providers: { shutdown: () => Effect.sync(() => { events.push("providers stopped"); }) },
      runner,
      codexLifecycle: lifecycle,
      claudeLifecycle,
      ingress: { stopAdmissionAndDrain: async () => { events.push("ingress closed"); } },
      setPhase: (phase) => { events.push(phase); },
      captureCleanupFailure: (cleanup) => cleanup(),
    });
    expect(events).toEqual([
      "shutdown providers", "providers stopped", "session closed",
      "Claude facade stopped", "Claude query closed",
      "shutdown provider event workers", "ingress closed",
    ]);
    await lifecycle.close();
    expect(events.filter((event) => event === "session closed")).toHaveLength(1);
  } finally {
    await runtime.dispose();
  }
});

it.each([false, true])("stops every native provider once before lifecycle backstops, ingress and persistence (failure: %s)", async (failProvider) => {
  const resources = ProviderResources.make();
  const ids = ["claude", "codex", "cursor", "devin", "copilot", "opencode"] as const;
  const events: string[] = [];
  const failures: unknown[] = [];
  const providerFailure = new Error("teardown failed");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const allStarted = new Promise<void>((resolve) => { started = resolve; });
  for (const id of ids) {
    const provider: DevinProviderBoundary = {
      id, descriptor: { id, capabilities: [] }, subagentReporting: null,
      supportsCompletion: false, maxInputCharactersPerTurn: 16_000,
      sendTurn: () => Effect.void, stopSession: () => Effect.void,
      discardSession: () => Effect.void, listModels: () => Effect.succeed([]),
      on: () => () => {},
      shutdown: () => Effect.gen(function* () {
        events.push(`${id} stopping`);
        if (id === "opencode") started();
        yield* Effect.promise(() => gate);
        events.push(`${id} stopped`);
        if (failProvider && id === "codex") {
          yield* Effect.fail(new ProviderOperationFailed({ provider: id, operation: "shutdown", cause: providerFailure }));
        }
      }),
    };
    resources.registerNative(provider);
  }
  const close = (name: string) => ({ close: async () => { events.push(name); } });
  const shutdown = runShutdownPhases({
    stopServices: () => shutdownProviderResources({
      providers: resources.nativeRegistry, runner: { run: runBoundary },
      codexLifecycle: close("Codex backstop"), claudeLifecycle: close("Claude backstop"),
      acpLifecycle: close("ACP backstop"), copilotLifecycle: close("Copilot backstop"),
      opencodeLifecycle: close("OpenCode backstop"),
      ingress: { stopAdmissionAndDrain: async () => { events.push("ingress drained"); } },
      setPhase: (phase) => { events.push(phase); },
      captureCleanupFailure: async (cleanup) => {
        try { await cleanup(); }
        catch (error) { failures.push(error); }
      },
    }),
    persist: async () => { events.push("persist accepted output"); },
    onServicesOverrun: () => { events.push("services overran"); },
  });
  try {
    await allStarted;
    expect(events).toEqual(["shutdown providers", ...ids.map((id) => `${id} stopping`)]);
    release();
    await shutdown;
    expect(events.filter((event) => event.endsWith(" stopped")).sort()).toEqual(ids.map((id) => `${id} stopped`).sort());
    expect(events.filter((event) => !event.endsWith(" stopping") && !event.endsWith(" stopped"))).toEqual([
      "shutdown providers", "Codex backstop", "Claude backstop", "ACP backstop", "Copilot backstop", "OpenCode backstop",
      "shutdown provider event workers", "ingress drained", "persist accepted output",
    ]);
    expect(failures).toHaveLength(failProvider ? 1 : 0);
    if (failProvider) expect(failures[0]).toMatchObject({ name: "AggregateError", errors: [providerFailure] });
  } finally {
    release();
    await shutdown;
  }
});
