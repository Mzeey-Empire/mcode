import { Deferred, Effect, Exit, Result, Scope, Fiber } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { createOwnedTestDatabase, type OwnedTestDatabase } from "../../../projects/testing/owned-test-database.js";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import type { DatabaseWriteOperation } from "../../../../runtime/persistence/sqlite/database-write-operation.js";
import { ModelCacheService } from "../model-cache-service.js";
import { ModelCacheRepo } from "../persistence/model-cache-repo.js";
import { ModelSightingsRepo } from "../../status/model-sightings-repo.js";
import { runProviderWrite } from "../../composition/provider-write.js";
import { ProviderOperationFailed } from "@mcode/providers";
import { nativeProviderFixture } from "../../../agents/orchestration/__tests__/native-provider-fixture.js";
import type { ScriptedProvider } from "../../../agents/orchestration/__tests__/scripted-provider.js";

const { broadcast } = vi.hoisted(() => ({ broadcast: vi.fn() }));
vi.mock("../../../../application/transport/push.js", () => ({ broadcast }));

const models = [{ id: "new-model", name: "New model" }];
const now = "2026-01-02T00:00:00.000Z";

describe("model write persistence ownership", () => {
  let owned: OwnedTestDatabase;
  let persistence: PersistenceScope;
  let serverScope: Scope.Closeable;
  let runner: BoundaryRunner<never>;
  let repo: ModelCacheRepo;
  let sightings: ModelSightingsRepo;
  let service: ModelCacheService;
  let discover: () => Promise<typeof models>;
  let nativeDiscover: () => Effect.Effect<typeof models, ProviderOperationFailed>;
  let boundaryResults: unknown[];

  beforeEach(() => {
    owned = createOwnedTestDatabase();
    persistence = new PersistenceScope();
    serverScope = Scope.makeUnsafe();
    boundaryResults = [];
    runner = {
      run: async (task) => {
        const result = await runBoundary(Effect.flatMap(Effect.forkIn(task, serverScope, { startImmediately: true }), Fiber.join));
        boundaryResults.push(result);
        return result;
      },
      start: (task) => startBoundary(Effect.forkIn(task, serverScope, { startImmediately: true })),
    };
    repo = new ModelCacheRepo(owned.db, owned.writer);
    sightings = new ModelSightingsRepo(owned.db, owned.writer);
    discover = async () => models;
    const scripted: ScriptedProvider = {
      id: "claude", descriptor: { id: "claude", capabilities: [] },
      subagentReporting: null, supportsCompletion: false, maxInputCharactersPerTurn: 16_000,
      sendTurn: async () => {}, stopSession: () => {}, shutdown: () => {}, on: () => {},
      listModels: () => discover(),
    };
    const registry = nativeProviderFixture({
      resolve: () => scripted, resolveAll: () => [scripted], shutdown: async () => {},
    });
    const provider = registry.resolve("claude");
    nativeDiscover = provider.listModels;
    provider.listModels = () => nativeDiscover();
    service = new ModelCacheService(
      repo, { resolve: () => provider }, sightings, runner, persistence,
    );
    broadcast.mockClear();
  });

  it("retains the tagged model failure until the Promise boundary rejects with its original cause", async () => {
    const cause = new Error("Model discovery unavailable");
    const failure = new ProviderOperationFailed({ cause, provider: "claude", operation: "listModels" });
    nativeDiscover = () => Effect.fail(failure);

    await expect(service.refreshProvider("claude")).rejects.toBe(cause);

    expect(boundaryResults).toEqual([Result.fail(failure)]);
    expect(service.getCached("claude")).toBeUndefined();
    expect(repo.getAll()).toEqual([]);
  });

  it("releases a model discovery lease when the server interrupts an in-flight command", async () => {
    const entered = Deferred.makeUnsafe<void>();
    const releases: string[] = [];
    nativeDiscover = () => Effect.scoped(Effect.gen(function* () {
      yield* Effect.acquireRelease(Effect.succeed("model lease"), (lease) => Effect.sync(() => { releases.push(lease); }));
      yield* Deferred.done(entered, Effect.void);
      return yield* Effect.never;
    }));
    const pending = service.refreshProvider("claude");
    const interrupted = expect(pending).rejects.toThrow();
    await runBoundary(Deferred.await(entered));
    await runBoundary(Scope.close(serverScope, Exit.void));
    await interrupted;

    expect(releases).toEqual(["model lease"]);
    expect(service.getCached("claude")).toBeUndefined();
    expect(repo.getAll()).toEqual([]);
  });

  afterEach(async () => {
    await service.close();
    await runBoundary(Scope.close(serverScope, Exit.void));
    await persistence.close();
    vi.restoreAllMocks();
    await owned.close();
  });

  function pauseWrite(name: string) {
    const entered = Deferred.makeUnsafe<void>();
    const released = Deferred.makeUnsafe<void>();
    const execute = owned.writer.execute.bind(owned.writer);
    vi.spyOn(owned.writer, "execute").mockImplementation(async <Input, Output>(operation: DatabaseWriteOperation<Input, Output>, input: Input): Promise<Output> => {
      if (operation.name === name) {
        Deferred.doneUnsafe(entered, Effect.void);
        await runBoundary(Deferred.await(released));
      }
      return execute(operation, input);
    });
    return {
      entered: () => runBoundary(Deferred.await(entered)),
      release: () => { Deferred.doneUnsafe(released, Effect.void); },
    };
  }

  it("finishes an accepted cache save after server disposal, publishing only committed models before writer close", async () => {
    const save = pauseWrite("modelCache.upsert");
    const notifications: unknown[] = [];
    broadcast.mockImplementation(() => notifications.push(repo.get("claude")?.models));
    const refreshing = service.refreshProvider("claude");
    await save.entered();
    const closing = service.close();
    try {
      await runBoundary(Scope.close(serverScope, Exit.void));
      expect(repo.get("claude")).toBeNull();
      expect(notifications).toEqual([]);
    } finally {
      save.release();
    }
    await refreshing;
    await closing;
    await persistence.close();
    expect(repo.get("claude")?.models).toEqual(models);
    expect(notifications).toEqual([models]);
  });

  it("drains a stale discovery removed by invalidation without saving or announcing its generation", async () => {
    const discovered = Deferred.makeUnsafe<typeof models>();
    discover = () => runBoundary(Deferred.await(discovered));
    const refreshing = service.refreshProvider("claude");
    await service.invalidate("claude");
    let closed = false;
    const closing = service.close().then(() => { closed = true; });
    try {
      await Promise.resolve();
      expect(closed).toBe(false);
      await expect(service.refreshProvider("claude")).rejects.toThrow("closed");
    } finally {
      Deferred.doneUnsafe(discovered, Effect.succeed(models));
    }
    await refreshing;
    await closing;
    expect(repo.get("claude")).toBeNull();
    expect(service.getCached("claude")).toBeUndefined();
    expect(sightings.listOpen("claude")).toEqual([]);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it("retains a failed sightings write's original cause in PersistenceFailure and the Promise result", async () => {
    const cause = new Error("writer unavailable");
    const execute = owned.writer.execute.bind(owned.writer);
    vi.spyOn(owned.writer, "execute").mockImplementation(<Input, Output>(operation: DatabaseWriteOperation<Input, Output>, input: Input): Promise<Output> =>
      operation.name === "modelSightings.record" ? Promise.reject(cause) : execute(operation, input));
    const result = await runBoundary(Effect.result(sightings.recordEffect("claude", ["new-model"], now)));
    if (!Result.isFailure(result)) throw new Error("Expected a persistence failure");
    expect(result.failure._tag).toBe("PersistenceOperationError");
    expect(result.failure.operation).toBe("modelSightings.record");
    expect(result.failure.cause).toBe(cause);
    await expect(runProviderWrite(sightings.recordEffect("claude", ["new-model"], now), runner, persistence)).rejects.toBe(cause);
    await expect(service.refreshProvider("claude")).resolves.toEqual(models);
    expect(repo.get("claude")?.models).toEqual(models);
    expect(sightings.listOpen("claude")).toEqual([]);
  });

  it("keeps close pending through a sightings commit and notifies subscribers after that commit", async () => {
    await sightings.record("claude", ["old-model"], "2026-01-01T00:00:00.000Z");
    const save = pauseWrite("modelSightings.record");
    const announced: string[][] = [];
    sightings.onChange(() => announced.push(sightings.listOpen("claude").map((sighting) => sighting.modelId)));
    const refreshing = service.refreshProvider("claude");
    await save.entered();
    let closed = false;
    const closing = service.close().then(() => { closed = true; });
    try {
      await Promise.resolve();
      expect(closed).toBe(false);
      expect(announced).toEqual([]);
    } finally {
      save.release();
    }
    await refreshing;
    await closing;
    expect(announced).toEqual([["new-model"]]);
    expect(sightings.listOpen("claude").map((sighting) => sighting.modelId)).toEqual(["new-model"]);
  });
});
