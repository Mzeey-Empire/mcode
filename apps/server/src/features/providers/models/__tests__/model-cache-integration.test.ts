/**
 * Exercises production model-cache construction with real provider repositories.
 */

import { describe, it, expect, afterEach } from "vitest";
import { Effect } from "effect";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { createOwnedTestDatabase, type OwnedTestDatabase } from "../../../projects/testing/owned-test-database.js";
import { ModelCacheService } from "../model-cache-service.js";
import { createProviderRepositories } from "../../composition/register-provider-repositories.js";
import { createProviderRuntimeServices } from "../../composition/register-provider-services.js";
import { ProviderResources } from "../../composition/provider-resources.js";
import { SettingsService } from "../../../settings/settings-service.js";
import { nativeProviderFixture } from "../../../agents/orchestration/__tests__/native-provider-fixture.js";
import type { ScriptedProvider } from "../../../agents/orchestration/__tests__/scripted-provider.js";
import type { Database } from "bun:sqlite";
import { projectRootTestFixture } from "../../../projects/composition/project-root-test-support.js";

describe("ModelCacheService DI integration", () => {
  let db: Database | undefined;
  let owned: OwnedTestDatabase | undefined;
  let settings: SettingsService | undefined;

  afterEach(async () => {
    await settings?.dispose();
    settings = undefined;
    await owned?.close();
    db = undefined;
  });

  it("constructs a model cache that discovers and persists models through provider composition", async () => {
    owned = createOwnedTestDatabase();
    db = owned.db;
    const repositories = createProviderRepositories({ db, writer: owned.writer });
    const provider: ScriptedProvider = {
      id: "claude", descriptor: { id: "claude", capabilities: [] },
      subagentReporting: null, supportsCompletion: false, maxInputCharactersPerTurn: 16_000,
      sendTurn: async () => {}, stopSession: () => {}, shutdown: () => {}, on: () => {},
      listModels: async () => [{ id: "claude-integration", name: "Integration model" }],
    };
    const registry = nativeProviderFixture({
      resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {},
    });
    settings = new SettingsService();
    await settings.load();
    const loadedSettings = settings;

    await runBoundary(Effect.gen(function* () {
      const resources = yield* ProviderResources;
      resources.registerNative(registry.resolve("claude"));
      const { models: service } = createProviderRuntimeServices({
        settings: loadedSettings, registry: resources.nativeRegistry,
        resources, runner: { run: runBoundary, start: startBoundary }, repositories,
      });
      expect(service).toBeInstanceOf(ModelCacheService);
      yield* Effect.promise(async () => {
        expect(await service.listModels("claude")).toEqual([{ id: "claude-integration", name: "Integration model" }]);
        expect(repositories.models.get("claude")?.models).toEqual([{ id: "claude-integration", name: "Integration model" }]);
        await service.close();
      });
    }).pipe(Effect.provide(ProviderResources.layer())));
  });

  it("loads the owning repository's committed models into a production consumer", async () => {
    owned = createOwnedTestDatabase();
    db = owned.db;
    const repositories = createProviderRepositories({ db, writer: owned.writer });
    await repositories.models.upsert("claude", [{ id: "persisted-model", name: "Persisted model" }]);
    settings = new SettingsService();
    await settings.load();
    const loadedSettings = settings;
    await runBoundary(Effect.gen(function* () {
      const resources = yield* ProviderResources;
      const { models } = createProviderRuntimeServices({
        settings: loadedSettings, registry: nativeProviderFixture(),
        resources, runner: { run: runBoundary, start: startBoundary }, repositories,
      });
      expect(models.getCached("claude")).toEqual([{ id: "persisted-model", name: "Persisted model" }]);
      expect(models.getCached("codex")).toBeUndefined();
      yield* Effect.promise(() => models.close());
    }).pipe(Effect.provide(ProviderResources.layer())));
  });
  it("publishes the owning repository and model cache to the server's consumers", async () => {
    const { root, construction } = await projectRootTestFixture();
    expect(construction.providers.mock.calls[0]?.[0].repositories.models).toBe(root.repositories.providers.models);
    expect(construction.providers.mock.results[0]?.value.models).toBe(root.providerRuntime.models);
    expect(construction.control.mock.calls[0]?.[0].models).toBe(root.providerRuntime.models);
  });
});
