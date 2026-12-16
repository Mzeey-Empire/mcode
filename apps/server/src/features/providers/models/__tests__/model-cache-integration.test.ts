/**
 * Integration test: verifies ModelCacheRepo and ModelCacheService resolve
 * cleanly through the DI container when the standard registration order
 * (Database -> ModelCacheRepo -> NativeProviderRegistry -> ModelCacheService) is
 * applied. Guards against refactors that would break the wiring done in
 * setupContainer().
 */

import "reflect-metadata";
import { describe, it, expect, afterEach } from "vitest";
import { container } from "tsyringe";
import { createOwnedTestDatabase, type OwnedTestDatabase } from "../../../projects/testing/owned-test-database.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { ModelCacheRepo } from "../persistence/model-cache-repo.js";
import { ModelCacheService } from "../model-cache-service.js";
import { NativeProviderRegistry } from "../../composition/provider-resources.js";
import type { Database } from "bun:sqlite";

describe("ModelCacheService DI integration", () => {
  let db: Database | undefined;
  let owned: OwnedTestDatabase | undefined;

  afterEach(async () => {
    await owned?.close();
    db = undefined;
    container.clearInstances();
  });

  it("resolves ModelCacheService from the container", () => {
    owned = createOwnedTestDatabase();
    db = owned.db;
    container.register(ApplicationDatabaseWriter, { useValue: owned.writer });

    container.register("Database", { useValue: db });
    container.registerSingleton(ModelCacheRepo);
    container.register(NativeProviderRegistry.key, {
      useValue: {
        resolve: () => ({}) as never,
        resolveAll: () => [],
        shutdown: () => {},
      },
    });
    container.registerSingleton(ModelCacheService);

    const service = container.resolve(ModelCacheService);
    expect(service).toBeInstanceOf(ModelCacheService);
  });

  it("resolves ModelCacheRepo as a singleton", () => {
    owned = createOwnedTestDatabase();
    db = owned.db;
    container.register(ApplicationDatabaseWriter, { useValue: owned.writer });
    container.register("Database", { useValue: db });
    container.registerSingleton(ModelCacheRepo);

    const a = container.resolve(ModelCacheRepo);
    const b = container.resolve(ModelCacheRepo);
    expect(a).toBe(b);
  });
});
