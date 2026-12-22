import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import { type ProviderHostPorts } from "@mcode/providers";
import type { ProviderFileMutationStart, ProviderTurnDiffUpdate } from "@mcode/contracts/providers/interfaces";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { ProjectedCommittedProviderEvent } from "../../../agents/execution/execution-worker-handler.js";
import { ProviderEventIngress, type ProviderEventIngressEvent } from "../provider-event-ingress.js";
import { NativeProviderRegistry, ProviderResources } from "../provider-resources.js";
import { serverOperationTimeline } from "../../../../runtime/diagnostics/server-operation-timeline.js";

import { createAgentTestComposition, closeAgentTestComposition } from "../../../agents/__tests__/agent-composition-fixture.js";

const { createClaudeProvider } = await vi.importActual<typeof import("@mcode/providers")>("@mcode/providers");

const withProviders = (test: (resources: typeof ProviderResources.Service, runner: BoundaryRunner<never>, scope: Scope.Closeable) => Effect.Effect<void>) =>
  runBoundary(Effect.scoped(Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.build(ProviderResources.layer()).pipe(Scope.provide(scope));
    const resources = yield* Effect.provide(ProviderResources, context);
    const clockContext = yield* Effect.context();
    const runner: BoundaryRunner<never> = {
      run: (task) => runBoundary(Effect.provideContext(task, clockContext)),
      start: (task) => startBoundary(Effect.provideContext(task, clockContext)),
    };
    yield* test(resources, runner, scope);
  })).pipe(Effect.provide(TestClock.layer())));

function projected(index: number, threadId = "thread-1"): ProjectedCommittedProviderEvent {
  return {
    providerId: "claude", sourceKind: "canonical-commit", deliveryAttempt: 1,
    event: { type: "textDelta", threadId, turnExecutionId: "00000000-0000-4000-8000-000000000001", delta: String(index) },
    canonicalReceipt: {
      eventId: `${threadId}:${index}`, acceptedSequence: index, durableRevision: 1,
      serverTimestamps: { acceptedAt: "2026-08-27T12:00:00.000Z" },
    },
  };
}

function inertProvider() {
  const unavailable = () => { throw new Error("Provider construction must not perform host I/O"); };
  const host: ProviderHostPorts = {
    occupancy: { read: unavailable, openSession: unavailable, closeSession: unavailable, nativeChanged: unavailable },
    runtime: { platform: "linux", architecture: "x64", nodeAbi: "127" },
    environment: { snapshot: unavailable },
    processes: { open: unavailable, run: unavailable, attach: unavailable, terminateTree: unavailable },
    browser: { stage: unavailable, releaseSession: unavailable, isConfigured: unavailable, issue: unavailable, refresh: unavailable, release: unavailable, revokeCredential: unavailable },
    mcode: { attach: unavailable, close: unavailable },
    grants: { consume: unavailable }, events: { submit: unavailable },
    turns: { open: unavailable, settleBackgroundTool: unavailable },
    effect: { runner: { run: runBoundary, start: startBoundary } },
  };
  const provider = createClaudeProvider({ configuration: { cliPath: "claude", idleSessionTtlMs: 600_000 }, host, claude: { skills: { list: async () => [] } } });
  if (!("emit" in provider) || typeof provider.emit !== "function" || !("listenerCount" in provider) || typeof provider.listenerCount !== "function") {
    throw new Error("The Claude adapter must expose its real event source to ingress ownership tests");
  }
  return provider;
}

function ingress(resources: typeof ProviderResources.Service, runner: BoundaryRunner<never>, providers: Array<ReturnType<typeof resources.nativeRegistry.resolve>> = []) {
  const received: ProviderEventIngressEvent[] = [];
  const mutations: ProviderFileMutationStart[] = [];
  const diffs: ProviderTurnDiffUpdate[] = [];
  const service = new ProviderEventIngress(() => {}, resources, runner);
  for (const provider of providers) resources.registerNative(provider);
  service.start({ resolveAll: () => providers }, {
    handleProjectedCommitted: (event) => received.push(event),
    handleProviderFileMutation: (event) => mutations.push(event),
    handleProviderTurnDiff: (event) => diffs.push(event),
  });
  return { service, received, mutations, diffs };
}

describe("provider ingress lifetime", () => {
  it.each([
    { name: "missing executable", command: NodePath.join(process.cwd(), "missing-provider-cli"), cwd: undefined, errors: ["ENOENT"] },
    { name: "missing working directory", command: process.execPath, cwd: NodePath.join(process.cwd(), "missing-provider-cwd"), errors: ["ENOENT"] },
    { name: "successful exit", command: process.execPath, cwd: undefined, errors: [] },
  ])("releases the child scope after $name", async ({ command, cwd, errors }) => {
    await withProviders((resources, runner) => Effect.promise(async () => {
      // Inspect the owner because an open server can otherwise hide retained child finalizers.
      const owner = Reflect.get(resources, "scope") as Scope.Scope;
      expect(owner.state._tag).toBe("Empty");
      const observedErrors: string[] = [];
      const child = resources.spawnStdio(runner, {
        command, cwd, args: ["-e", "process.exit(0)"], provider: "codex", purpose: "completion",
      });
      await new Promise<void>((resolve) => {
        child.on("error", (error: NodeJS.ErrnoException) => observedErrors.push(error.code ?? "unknown"));
        child.once("close", () => resolve());
      });
      expect(observedErrors).toEqual(errors);
      expect(owner.state._tag).toBe("Empty");
    }));
  });

  it.each(["file-mutation", "turn-diff"])("retains %s callback work and preserves its failure", async (kind) => {
    let now = 250;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    serverOperationTimeline.reset();
    try {
      await withProviders((resources, runner) => Effect.sync(() => {
        let turnDiff: (event: ProviderTurnDiffUpdate) => void = () => {};
        const provider = Object.assign(inertProvider(), {
          onTurnDiff: (handler: typeof turnDiff) => { turnDiff = handler; return () => {}; },
        });
        resources.registerNative(provider);
        const failure = new Error("callback failed");
        const pause = () => { now = 750; throw failure; };
        const service = new ProviderEventIngress(() => {}, resources, runner);
        service.start({ resolveAll: () => [provider] }, {
          handleProjectedCommitted: () => {},
          handleProviderFileMutation: pause,
          handleProviderTurnDiff: pause,
        });
        const deliver = () => {
          if (kind === "file-mutation") provider.emit("file_mutation_start", {
            threadId: "10000000-0000-4000-8000-000000000001", turnExecutionId: "20000000-0000-4000-8000-000000000001", toolCallId: "tool-a", toolName: "Write", toolInput: {},
          });
          else turnDiff({ turnId: "native-turn", turnExecutionId: "20000000-0000-4000-8000-000000000001", deliveryAttempt: 1, revision: 1, state: "invalidated" });
        };
        expect(deliver).toThrow(failure);
        expect(serverOperationTimeline.consume(250, 750)).toEqual({
          status: "observed", candidates: [{ operation: "provider-callback", threadId: kind === "file-mutation" ? "10000000-0000-4000-8000-000000000001" : null,
            executionId: "20000000-0000-4000-8000-000000000001", startedAt: 250, endedAt: 750, nestingDepth: 0, overlapMs: 500 }],
          overwrittenCount: 0, omittedCount: 0, uncoveredMs: 0,
        });
        service.shutdown();
        expect(deliver).not.toThrow();
        expect(serverOperationTimeline.consume(250, 750).candidates).toEqual([]);
      }));
    } finally {
      serverOperationTimeline.reset();
      clock.mockRestore();
    }
  });

  it("removes only the subscription owned by the closing scope", async () => {
    await withProviders((resources, _runner, owner) => Effect.gen(function* () {
      const provider = inertProvider();
      if (!("emit" in provider) || typeof provider.emit !== "function") throw new Error("The Claude adapter must expose its real event source to this ownership test");
      resources.registerNative(provider);
      const registry = yield* NativeProviderRegistry.pipe(Effect.provide(NativeProviderRegistry.layer()), Effect.provideService(ProviderResources, resources));
      const first = yield* Scope.fork(owner);
      const second = yield* Scope.fork(owner);
      const firstEvents: ProviderFileMutationStart[] = [];
      const secondEvents: ProviderFileMutationStart[] = [];
      yield* registry.subscribe("claude", "file_mutation_start", (event) => firstEvents.push(event)).pipe(Scope.provide(first));
      yield* registry.subscribe("claude", "file_mutation_start", (event) => secondEvents.push(event)).pipe(Scope.provide(second));
      const event: ProviderFileMutationStart = { threadId: "thread-1", toolCallId: "tool-1", toolName: "Edit", toolInput: {} };
      provider.emit("file_mutation_start", event);
      yield* Scope.close(first, Exit.void);
      provider.emit("file_mutation_start", event);
      expect(firstEvents).toEqual([event]);
      expect(secondEvents).toEqual([event, event]);
      yield* Scope.close(second, Exit.void);
      provider.emit("file_mutation_start", event);
      expect(firstEvents).toEqual([event]);
      expect(secondEvents).toEqual([event, event]);
    }));
  });

  it("releases turn diffs and mutation subscriptions", async () => {
    await withProviders((resources, runner, scope) => Effect.gen(function* () {
      let diff: (event: ProviderTurnDiffUpdate) => void = () => {};
      const unsubscribe = vi.fn();
      const provider = Object.assign(inertProvider(), {
        onTurnDiff: (handler: typeof diff) => { diff = handler; return unsubscribe; },
      });
      const mutation = (event: ProviderFileMutationStart) => provider.emit("file_mutation_start", event);
      const { mutations, diffs } = ingress(resources, runner, [provider]);
      const mutationEvent: ProviderFileMutationStart = { threadId: "thread-1", toolCallId: "tool-1", toolName: "Edit", toolInput: {} };
      const diffEvent: ProviderTurnDiffUpdate = { turnId: "turn-1", turnExecutionId: "execution-1", deliveryAttempt: 1, revision: 1, state: "invalidated" };
      mutation(mutationEvent);
      diff(diffEvent);
      expect(mutations).toEqual([mutationEvent]);
      expect(diffs).toEqual([diffEvent]);
      yield* Scope.close(scope, Exit.void);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      mutation(mutationEvent);
      diff(diffEvent);
      expect(mutations).toEqual([mutationEvent]);
      expect(diffs).toEqual([diffEvent]);
    }));
  });

  it("detaches ingress mutation callbacks while preserving another provider listener", async () => {
    await withProviders((resources, runner, scope) => Effect.gen(function* () {
      const provider = inertProvider();
      const independent: ProviderFileMutationStart[] = [];
      const removeIndependent = provider.on("file_mutation_start", (event) => independent.push(event));
      const { mutations } = ingress(resources, runner, [provider]);
      const event: ProviderFileMutationStart = { threadId: "thread-1", toolCallId: "tool-1", toolName: "Edit", toolInput: {} };
      expect(provider.listenerCount("file_mutation_start")).toBe(2);
      provider.emit("file_mutation_start", event);
      expect(mutations).toEqual([event]);
      yield* Scope.close(scope, Exit.void);
      expect(provider.listenerCount("file_mutation_start")).toBe(1);
      provider.emit("file_mutation_start", event);
      expect(mutations).toEqual([event]);
      expect(independent).toEqual([event, event]);
      removeIndependent();
      expect(provider.listenerCount("file_mutation_start")).toBe(0);
    }));
  });

  it("delivers all accepted events in seven-thread order across the 64-event yield before disposal", async () => {
    await withProviders((resources, runner, scope) => Effect.gen(function* () {
      const { service, received } = ingress(resources, runner);
      for (let thread = 0; thread < 7; thread += 1) {
        service.acceptProjectedCommitted(Array.from({ length: 20 }, (_, index) => projected(index, String(thread))));
      }
      const stopping = service.stopAdmissionAndDrain();
      expect(() => service.acceptProjectedCommitted([projected(21)])).toThrow();
      yield* Effect.promise(() => stopping);
      yield* Scope.close(scope, Exit.void);
      expect(received.map((event) => event.canonicalReceipt.eventId)).toEqual(
        Array.from({ length: 140 }, (_, index) => `${index % 7}:${Math.floor(index / 7)}`),
      );
      expect(service.queueMetrics().pendingEvents).toBe(0);
    }));
  });

  it("cancels a pending yielded immediate and ignores its callback after release", async () => {
    const immediate = vi.spyOn(globalThis, "setImmediate");
    const clear = vi.spyOn(globalThis, "clearImmediate");
    try {
      await withProviders((resources, runner, scope) => Effect.gen(function* () {
        const { service, received } = ingress(resources, runner);
        service.acceptProjectedCommitted(Array.from({ length: 65 }, (_, index) => projected(index)));
        yield* Effect.promise(() => new Promise<void>((resolve) => queueMicrotask(resolve)));
        expect(received).toHaveLength(64);
        expect(immediate).toHaveBeenCalledTimes(1);
        const callback = immediate.mock.calls[0]?.[0];
        if (!callback) throw new Error("The fair queue must schedule a yielded drain");
        yield* Scope.close(scope, Exit.void);
        expect(clear).toHaveBeenCalledTimes(1);
        callback();
        expect(received).toHaveLength(64);
        expect(service.queueMetrics().pendingEvents).toBe(1);
        expect(() => service.acceptProjectedCommitted([projected(66)])).toThrow();
      }));
    } finally { vi.restoreAllMocks(); }
  });

  it("ignores an already queued microtask after layer release", async () => {
    await withProviders((resources, runner, scope) => Effect.gen(function* () {
      const { service, received } = ingress(resources, runner);
      service.acceptProjectedCommitted([projected(0)]);
      yield* Scope.close(scope, Exit.void);
      yield* Effect.promise(() => new Promise<void>((resolve) => queueMicrotask(resolve)));
      expect(received).toEqual([]);
    }));
  });

  it("resolves configuration, registry and externally consumed adapter aliases to the layer's instances", async () => {
    await withProviders((resources, runner) => Effect.promise(async () => {
      const scratch = NodePath.resolve(".dev");
      NodeFS.mkdirSync(scratch, { recursive: true });
      const directory = NodeFS.mkdtempSync(NodePath.join(scratch, "provider-layer-"));
      const previousPath = process.env.MCODE_DB_PATH;
      process.env.MCODE_DB_PATH = NodePath.join(directory, "mcode.db");
      const root = await createAgentTestComposition(directory, { providerResources: resources, effectRunner: runner });
      try {
        const registry = root.providerResources.nativeRegistry;
        expect(registry).toBe(resources.nativeRegistry);
        expect(root.providerResources.nativeRegistry).toBe(registry);
        expect(root.providerResources.configuration).toBe(resources.configuration);
        const providers = registry.resolveAll();
        const nativeRegistry = await runner.run(NativeProviderRegistry.pipe(Effect.provide(NativeProviderRegistry.layer()), Effect.provideService(ProviderResources, resources)));
        expect(root.providerResources.nativeRegistry).toBe(nativeRegistry);
        const nativeProviders = nativeRegistry.resolveAll();
        expect(nativeProviders.map((provider) => provider.id)).toEqual(["claude", "codex", "copilot", "cursor", "devin", "opencode"]);
        for (const provider of nativeProviders) expect(nativeRegistry.resolve(provider.id)).toBe(provider);
        expect(providers.map((provider) => provider.id)).toEqual(["claude", "codex", "copilot", "cursor", "devin", "opencode"]);
        for (const provider of providers) expect(registry.resolve(provider.id)).toBe(provider);
        for (const [provider, id] of [[root.adapters.claude, "claude"], [root.adapters.cursor, "cursor"]]) {
          expect(provider).toBe(providers.find((provider) => provider.id === id));
        }
      } finally {
        await runner.run(resources.nativeRegistry.shutdown());
        await root.providerComposition.ingress.stopAdmissionAndDrain();
        await root.threadCompletion.shutdown();
        await root.threadControl.delegatedTasks.dispose();
        await closeAgentTestComposition(root);
        root.jobObject.close();
        if (previousPath === undefined) delete process.env.MCODE_DB_PATH;
        else process.env.MCODE_DB_PATH = previousPath;
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    }));
  });
});
