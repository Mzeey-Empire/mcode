import "reflect-metadata";
import { NativeProviderRegistry } from "../../../providers/composition/provider-resources.js";
import { nativeProviderFixture } from "../../orchestration/__tests__/native-provider-fixture.js";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Database } from "bun:sqlite";
import { container } from "tsyringe";
import { Deferred, Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { runWithLayer } from "../../../../../../../packages/shared/src/effect/testing.js";
import type { ScriptedProvider } from "../../orchestration/__tests__/scripted-provider.js";
import type { NativeCopilotProviderBoundary } from "@mcode/providers";
import { setupContainer } from "../../../../application/composition/container.js";
import { closePersistence } from "../../../../application/bootstrap/close-persistence.js";
import { MemoryPressureService } from "../../../../runtime/memory/memory-pressure-service.js";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { testModelCatalog } from "../../__tests__/provider-model-fixture.js";
import { ServerWorkTrace } from "../../diagnostics/server-work-trace.js";
import { WorkerOwnedTurnRuntime } from "../../execution/worker-owned-turn-runtime.js";
import { AgentEventPublicationRegistry } from "../../orchestration/agent-event-publication-registry.js";
import { AgentService } from "../../orchestration/agent-service.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { SnapshotRefPins } from "../../../projects/diffs/snapshots/snapshot-ref-pins.js";
import { AgentResources } from "../agent-resources.js";

const runner = { run: runBoundary, start: startBoundary };
let directory: string | undefined;
let database: Database | undefined;

async function openContainer(resources: typeof AgentResources.Service): Promise<void> {
  container.reset();
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-agent-resources-"));
  vi.stubEnv("MCODE_DB_PATH", NodePath.join(directory, "app.sqlite"));
  await setupContainer(directory, {
    authToken: "terminal-test-token", singleInstance: false, instanceToken: null, worktreeIdentity: null,
    hostname: "127.0.0.1", port: 0,
  }, { agentResources: resources });
  database = container.resolve<Database>("Database");
  await container.resolve(WorkerOwnedTurnRuntime).whenReady();
}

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
  vi.useRealTimers();
});

describe("AgentResources", () => {
  it("stops the work-trace interval on layer disposal, with no later tick", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const trace = new ServerWorkTrace(() => {});
    const tick = vi.spyOn(trace, "tick");

    await runWithLayer(Effect.sync(() => {
      trace.start();
      vi.advanceTimersByTime(60);
      expect(tick).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(1);
    }), AgentResources.layer(trace));

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(tick).toHaveBeenCalledTimes(3);
  });

  it("imports an enabled work trace without acquiring a timer", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    vi.stubEnv("MCODE_SERVER_WORK_TRACE", "1");
    vi.resetModules();

    const { serverWorkTrace } = await import("../../diagnostics/server-work-trace.js");

    expect(serverWorkTrace).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    serverWorkTrace?.stop();
  });

  it("unsubscribes the existing controller from pressure and releases its Copilot callback", async () => {
    const truncation: boolean[] = [];
    let failureHandler: Parameters<NativeCopilotProviderBoundary["setCanonicalTurnDeliveryFailureHandler"]>[0] = async () => {};
    let boundHandler: typeof failureHandler | undefined;
    const provider: ScriptedProvider = Object.assign(new NodeEvents.EventEmitter(), {
      id: "copilot" as const,
      descriptor: { id: "copilot" as const, capabilities: [] },
      supportsCompletion: false,
      maxInputCharactersPerTurn: 16_000,
      sendTurn: async () => {},
      stopSession: async () => {},
      shutdown: () => {},
      listModels: testModelCatalog.listModels,
      setOutputTruncationMode: (enabled: boolean) => { truncation.push(enabled); },
      setCanonicalTurnDeliveryFailureHandler: (handler: typeof failureHandler) => { failureHandler = handler; },
    });

    await runWithLayer(Effect.gen(function* () {
      const resources = yield* AgentResources;
      yield* Effect.promise(async () => {
        await openContainer(resources);
        container.registerInstance(NativeProviderRegistry.key, nativeProviderFixture({
          resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {},
        }));
        const memory = container.resolve(MemoryPressureService);
        memory.markActive("pressure-test");
        memory.sampleActiveMemoryForTest({ source: "process-rss", usedBytes: 10, budgetBytes: 100 });
        container.resolve(AgentService);
        const publication = container.resolve(AgentEventPublicationRegistry);
        publication.start();
        publication.start();
        boundHandler = failureHandler;
        memory.sampleActiveMemoryForTest({ source: "process-rss", usedBytes: 95, budgetBytes: 100 });
        expect(truncation).toEqual([true]);
      });
    }), AgentResources.layer(null));

    container.resolve(MemoryPressureService).sampleActiveMemoryForTest({ source: "process-rss", usedBytes: 10, budgetBytes: 100 });
    expect(truncation).toEqual([true]);
    expect(failureHandler).not.toBe(boundHandler);
    await failureHandler({ threadId: "retired", turnId: "retired", executionId: "retired", deliveryAttempt: 1 }, new Error("late delivery"));
    expect(truncation).toEqual([true]);
  });

  it("begins shutdown synchronously and preserves persistence beyond agent resource disposal", async () => {
    const order: string[] = [];
    const saveAllowed = Deferred.makeUnsafe<void>();
    let saved: Promise<void> = Promise.resolve();

    await runWithLayer(Effect.gen(function* () {
      const resources = yield* AgentResources;
      yield* Effect.promise(async () => {
        await openContainer(resources);
        const persistence = container.resolve(PersistenceScope);
        resources.bindController(() => () => {
          expect(persistence.isClosed).toBe(false);
          order.push("agent resources released");
        }, runner);
        const service = container.resolve(AgentService);
        expect(service.beginShutdown()).toBeUndefined();
        order.push("begin shutdown");
        saved = persistence.run(Effect.gen(function* () {
          yield* Deferred.await(saveAllowed);
          yield* Effect.promise(() => container.resolve(WorkspaceRepo).create("accepted save", directory!));
          order.push("saved");
        }));
      });
    }), AgentResources.layer(null));

    expect(order).toEqual(["begin shutdown", "agent resources released"]);
    await runBoundary(Deferred.succeed(saveAllowed, undefined));
    await saved;
    expect(database!.query<{ name: string }, []>("SELECT name FROM workspaces").all()).toEqual([{ name: "accepted save" }]);
    await closePersistence({
      closeScope: async () => {
        await container.resolve(PersistenceScope).close();
        order.push("persistence closed");
      },
      closeWriter: async () => {
        await container.resolve(ApplicationDatabaseWriter).close();
        order.push("writer closed");
      },
    });
    expect(order).toEqual(["begin shutdown", "agent resources released", "saved", "persistence closed", "writer closed"]);
  });
});
