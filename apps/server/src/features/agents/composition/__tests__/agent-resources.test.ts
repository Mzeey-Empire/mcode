import { nativeProviderFixture } from "../../orchestration/__tests__/native-provider-fixture.js";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Database } from "bun:sqlite";
import { Deferred, Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { runWithLayer } from "../../../../../../../packages/shared/src/effect/testing.js";
import type { ScriptedProvider } from "../../orchestration/__tests__/scripted-provider.js";
import type { NativeCopilotProviderBoundary } from "@mcode/providers";
import { closeAgentTestComposition, closeAgentTestOwners, createAgentTestComposition } from "../../__tests__/agent-composition-fixture.js";
import { closePersistence } from "../../../../application/bootstrap/close-persistence.js";
import { testModelCatalog } from "../../__tests__/provider-model-fixture.js";
import { ServerWorkTrace } from "../../diagnostics/server-work-trace.js";
import { AgentResources } from "../agent-resources.js";

const runner = { run: runBoundary, start: startBoundary };
let directory: string | undefined;
let database: Database | undefined;
let composition: Awaited<ReturnType<typeof createAgentTestComposition>>;

async function openComposition(resources: typeof AgentResources.Service): Promise<void> {
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-agent-resources-"));
  vi.stubEnv("MCODE_DB_PATH", NodePath.join(directory, "app.sqlite"));
  composition = await createAgentTestComposition(directory, { agentResources: resources });
  database = composition.db;
  await composition.agents.workers.whenReady();
}

afterEach(async () => {
  if (database) {
    await closeAgentTestComposition(composition);
    database = undefined;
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
        await openComposition(resources);
        Object.assign(composition.providerResources.nativeRegistry, nativeProviderFixture({
          resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {},
        }));
        const memory = composition.memoryPressure;
        memory.markActive("pressure-test");
        memory.sampleActiveMemoryForTest({ source: "process-rss", usedBytes: 10, budgetBytes: 100 });
        composition.agentFacade;
        const publication = composition.agents.publication;
        publication.start();
        publication.start();
        boundHandler = failureHandler;
        memory.sampleActiveMemoryForTest({ source: "process-rss", usedBytes: 95, budgetBytes: 100 });
        expect(truncation).toEqual([true]);
      });
    }), AgentResources.layer(null));

    composition.memoryPressure.sampleActiveMemoryForTest({ source: "process-rss", usedBytes: 10, budgetBytes: 100 });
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
        await openComposition(resources);
        const persistence = composition.persistenceScope;
        resources.bindController(() => () => {
          expect(persistence.isClosed).toBe(false);
          order.push("agent resources released");
        }, runner);
        const service = composition.agentFacade;
        expect(service.beginShutdown()).toBeUndefined();
        order.push("begin shutdown");
        saved = persistence.run(Effect.gen(function* () {
          yield* Deferred.await(saveAllowed);
          yield* Effect.promise(() => composition.repositories.projects.workspaces.create("accepted save", directory!));
          order.push("saved");
        }));
      });
    }), AgentResources.layer(null));

    expect(order).toEqual(["begin shutdown", "agent resources released"]);
    await runBoundary(Deferred.succeed(saveAllowed, undefined));
    await saved;
    expect(database!.query<{ name: string }, []>("SELECT name FROM workspaces").all()).toEqual([{ name: "accepted save" }]);
    await closeAgentTestOwners(composition);
    await closePersistence({
      closeScope: async () => {
        await composition.persistenceScope.close();
        order.push("persistence closed");
      },
      closeWriter: async () => {
        await composition.databaseWriter.close();
        order.push("writer closed");
      },
    });
    expect(order).toEqual(["begin shutdown", "agent resources released", "saved", "persistence closed", "writer closed"]);
  });
});
