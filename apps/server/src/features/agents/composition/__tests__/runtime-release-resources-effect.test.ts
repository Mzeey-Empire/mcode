import "reflect-metadata";
import { NativeProviderRegistry } from "../../../providers/composition/provider-resources.js";
import { nativeProviderFixture } from "../../orchestration/__tests__/native-provider-fixture.js";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Database } from "bun:sqlite";
import { container } from "tsyringe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { CanonicalAgentEventEnvelopeSchema } from "@mcode/contracts/compat/agent-model";
import type { ScriptedProvider } from "../../orchestration/__tests__/scripted-provider.js";
import { setupContainer } from "../../../../application/composition/container.js";
import { MemoryPressureService } from "../../../../runtime/memory/memory-pressure-service.js";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { HandoffStorage } from "../../../handoff/persistence/handoff-storage.js";
import { SnapshotRefPins } from "../../../projects/diffs/snapshots/snapshot-ref-pins.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { notifyCommittedCanonicalEvents } from "../../canonical/committed-canonical-events.js";
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { WorkerOwnedTurnRuntime } from "../../execution/worker-owned-turn-runtime.js";
import { TurnRuntimeController } from "../../orchestration/turn-runtime-controller.js";
import { ProviderSwitchService } from "../../turns/provider-switch-service.js";
import { AgentResources } from "../agent-resources.js";

const runner = { run: runBoundary, start: startBoundary };
let directory: string | undefined;
let database: Database | undefined;

afterEach(async () => {
  if (database) {
    await container.resolve(SnapshotRefPins).drain();
    await container.resolve(WorkerOwnedTurnRuntime).close();
    await container.resolve(MemoryPressureService).dispose();
    await container.resolve(PersistenceScope).close();
    await container.resolve(ApplicationDatabaseWriter).close();
    database.close(true);
    database = undefined;
    container.reset();
  }
  if (directory) NodeFS.rmSync(directory, { recursive: true, force: true });
  directory = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture(resources: typeof AgentResources.Service) {
  container.reset();
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-runtime-release-"));
  directory = root;
  vi.stubEnv("MCODE_DB_PATH", NodePath.join(root, "app.sqlite"));
  await setupContainer(root, {
    authToken: "terminal-test-token", singleInstance: false, instanceToken: null, worktreeIdentity: null,
    hostname: "127.0.0.1", port: 0,
  }, { agentResources: resources, effectRunner: runner });
  database = container.resolve<Database>("Database");
  await container.resolve(WorkerOwnedTurnRuntime).whenReady();
  container.registerInstance(HandoffStorage, HandoffStorage.forTesting({ mcodeDirFn: () => root }));
  const stopSession = vi.fn(async (_sessionId: string): Promise<void> => {});
  const provider: ScriptedProvider = Object.assign(new NodeEvents.EventEmitter(), {
    id: "codex" as const, descriptor: { id: "codex" as const, capabilities: [] },
    supportsCompletion: false, maxInputCharactersPerTurn: 16_000,
    sendTurn: async () => {}, stopSession, shutdown: () => {}, listModels: async () => [],
  });
  container.registerInstance(NativeProviderRegistry.key, nativeProviderFixture({
    resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {},
  }));
  const workspace = await container.resolve(WorkspaceRepo).create("Release", root);
  const threads = container.resolve(ThreadRepo);
  const thread = await threads.create(workspace.id, "Release", "direct", "main", true, "codex");
  return { thread, threads, provider, stopSession, controller: container.resolve(TurnRuntimeController) };
}

function withResources(test: (resources: typeof AgentResources.Service, scope: Scope.Closeable) => Effect.Effect<void>) {
  return runBoundary(Effect.scoped(Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.buildWithScope(AgentResources.layer(null), scope);
    const resources = yield* Effect.provide(AgentResources, context);
    yield* test(resources, scope);
  })).pipe(Effect.provide(TestClock.layer())));
}

describe("runtime release owned by the agent layer", () => {
  it("abandons a hung stop at 15000 milliseconds, never 14999, and releases the next session", async () => {
    await withResources((resources) => Effect.gen(function* () {
      const { controller, thread, stopSession } = yield* Effect.promise(() => fixture(resources));
      const started = Promise.withResolvers<void>();
      stopSession.mockImplementationOnce(() => { started.resolve(); return new Promise(() => {}); });
      let released = false;
      const release = controller.teardownSession(thread.id).then(() => { released = true; });
      yield* Effect.promise(() => started.promise);
      yield* TestClock.adjust(14_999);
      expect(released).toBe(false);
      yield* TestClock.adjust(1);
      yield* Effect.promise(() => release);
      expect(released).toBe(true);
      yield* Effect.promise(() => controller.teardownSession(thread.id));
      expect(stopSession.mock.calls).toEqual([[`mcode-${thread.id}`], [`mcode-${thread.id}`]]);
    }));
  });

  it("finishes an accepted switch save when the layer closes during stop, with no later switch work", async () => {
    const saveAllowed = Promise.withResolvers<void>();
    const stopAllowed = Promise.withResolvers<void>();
    await withResources((resources, scope) => Effect.gen(function* () {
      const { controller, thread, threads, stopSession } = yield* Effect.promise(() => fixture(resources));
      const switches = container.resolve(ProviderSwitchService);
      const dispatched: string[] = [];
      switches.bindDispatch(async (command) => { dispatched.push(command.threadId); });
      const ticket = switches.open({ threadId: thread.id, content: "Switch", provider: "codex" }, "claude");
      if (!ticket) throw new Error("Expected a provider switch");
      ticket.plan = { handoff: { mode: "fresh", preamble: "", selection: { text: "", selectedSequences: [], omittedSequences: [], budgetBytes: 0 },
        coverage: { threadId: thread.id, kind: "switch", fromProvider: "claude", toProvider: "codex", fromSequence: 1, toSequence: 0 } },
        resumeSessionId: null, staleSessionId: null, dropped: [], refusal: null };
      switches.arm(ticket, { threadId: thread.id, turnId: "switch-turn", settings: { provider: "codex", model: "gpt-5.5" } });
      const saveStarted = Promise.withResolvers<void>();
      const writer = container.resolve(ApplicationDatabaseWriter);
      const execute = writer.execute.bind(writer);
      vi.spyOn(writer, "execute").mockImplementation(async (operation, input, options) => {
        if (operation.name === "thread.commitProviderSwitch") { saveStarted.resolve(); await saveAllowed.promise; }
        return execute(operation, input, options);
      });
      const event = CanonicalAgentEventEnvelopeSchema.parse({ eventId: "switch-started", routing: { threadId: thread.id,
        turnId: "switch-turn", executionId: "00000000-0000-4000-8000-000000000001" }, sourceProviderId: "codex", sourceIdentities: [],
        acceptedSequence: 1, durableRevision: 1, serverTimestamps: { acceptedAt: "2026-12-10T12:00:00.000Z" },
        payload: { type: "turn.provider-started", at: "2026-12-10T12:00:00.000Z" } });
      notifyCommittedCanonicalEvents([event]);
      const committing = ticket.armed?.committing;
      yield* Effect.promise(() => saveStarted.promise);
      const lateTicket = switches.open({ threadId: thread.id, content: "Late switch", provider: "claude" }, "codex");
      if (!lateTicket) throw new Error("Expected a pending switch");
      lateTicket.plan = ticket.plan;
      switches.arm(lateTicket, { threadId: thread.id, turnId: "late-switch-turn", settings: { provider: "claude", model: "late-model" } });
      const stopStarted = Promise.withResolvers<void>();
      stopSession.mockImplementationOnce(() => { stopStarted.resolve(); return stopAllowed.promise; });
      const stopped = controller.teardownSession(thread.id).then(() => "released", () => "interrupted");
      yield* Effect.promise(() => stopStarted.promise);
      ticket.command.onRuntimeReleased?.();
      yield* Scope.close(scope, Exit.void);
      expect(yield* Effect.promise(() => stopped)).toBe("interrupted");
      expect(threads.findById(thread.id)?.model).not.toBe("gpt-5.5");
      saveAllowed.resolve();
      yield* Effect.promise(() => Promise.resolve(committing));
      expect(threads.findById(thread.id)).toMatchObject({ provider: "codex", model: "gpt-5.5" });
      stopAllowed.resolve();
      notifyCommittedCanonicalEvents([{ ...event, eventId: "late-switch-started", routing: { ...event.routing, turnId: "late-switch-turn" } }]);
      yield* Effect.promise(() => Promise.resolve(lateTicket.armed?.committing));
      ticket.command.onRuntimeReleased?.();
      yield* TestClock.adjust(30_000);
      expect(dispatched).toEqual([]);
      expect(threads.findById(thread.id)).toMatchObject({ provider: "codex", model: "gpt-5.5" });
      expect(container.resolve(MessageRepo).listIncludingInternal(thread.id).filter((message) => message.providerSwitch != null))
        .toMatchObject([{ role: "system", providerSwitch: { fromProvider: "claude", toProvider: "codex" } }]);
    }).pipe(Effect.ensuring(Effect.sync(() => { saveAllowed.resolve(); stopAllowed.resolve(); }))));
  });

  it("preserves a failed runtime release's error and still releases the next session in order", async () => {
    await withResources((resources) => Effect.gen(function* () {
      const { controller, thread, provider } = yield* Effect.promise(() => fixture(resources));
      const failure = new Error("Provider session could not be discarded");
      const order: string[] = [];
      let attempts = 0;
      Object.assign(provider, {
        discardSession: async () => { order.push("discard"); if (++attempts === 1) throw failure; },
        waitForSessionExit: async () => { order.push("exit"); },
      });
      const failed = yield* Effect.promise(() => controller.teardownSession(thread.id).then(() => undefined, (error: unknown) => error));
      expect(failed).toBe(failure);
      expect(order).toEqual(["discard"]);
      yield* Effect.promise(() => controller.teardownSession(thread.id));
      expect(order).toEqual(["discard", "discard", "exit"]);
    }));
  });
});
