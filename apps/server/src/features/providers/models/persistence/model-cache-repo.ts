import { inject, injectable } from "tsyringe";
import type { Database } from "bun:sqlite";
import type { Effect } from "effect";
import type { PersistenceFailure } from "../../../../runtime/persistence/sqlite/database-writer.js";
import { repositoryWriteEffect } from "../../../../runtime/persistence/sqlite/repository-write-effect.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { ModelCacheStore } from "./model-cache-store.js";
import { modelCacheWriteOperations } from "./model-cache-write-operations.js";
export type { CachedModelEntry } from "./model-cache-store.js";

/** Read-only queries and committed mutations for ModelCacheRepo. */
@injectable()
export class ModelCacheRepo {
  private readonly reader: ModelCacheStore;

  constructor(@inject("Database") db: Database, @inject(ApplicationDatabaseWriter) private readonly writer: ApplicationDatabaseWriter) {
    this.reader = new ModelCacheStore(db);
  }

  get(providerId: Parameters<ModelCacheStore["get"]>[0]): ReturnType<ModelCacheStore["get"]> {
    return this.reader.get(providerId);
  }

  getAll(): ReturnType<ModelCacheStore["getAll"]> {
    return this.reader.getAll();
  }

  upsert(providerId: Parameters<ModelCacheStore["upsert"]>[0], models: Parameters<ModelCacheStore["upsert"]>[1]): Promise<ReturnType<ModelCacheStore["upsert"]>> {
    return this.writer.execute(modelCacheWriteOperations.upsert, [providerId, models]);
  }

  /** Persist through the existing Promise method, including instance instrumentation. */
  upsertEffect(providerId: Parameters<ModelCacheStore["upsert"]>[0], models: Parameters<ModelCacheStore["upsert"]>[1]): Effect.Effect<void, PersistenceFailure> {
    return repositoryWriteEffect(modelCacheWriteOperations.upsert.name, () => this.upsert(providerId, models));
  }

  delete(providerId: Parameters<ModelCacheStore["delete"]>[0]): Promise<ReturnType<ModelCacheStore["delete"]>> {
    return this.writer.execute(modelCacheWriteOperations.delete, [providerId]);
  }

  /** Delete through the existing writer admission and acknowledgement path. */
  deleteEffect(providerId: Parameters<ModelCacheStore["delete"]>[0]): Effect.Effect<void, PersistenceFailure> {
    return repositoryWriteEffect(modelCacheWriteOperations.delete.name, () => this.delete(providerId));
  }
}
