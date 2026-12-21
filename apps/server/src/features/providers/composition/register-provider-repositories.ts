import type { Database } from "bun:sqlite";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";

import { ModelCacheRepo } from "../models/persistence/model-cache-repo.js";
import { ModelSightingsRepo } from "../status/model-sightings-repo.js";
import { ProviderCatalogSnapshotRepo } from "../catalog/persistence/provider-catalog-snapshot-repo.js";

/** Construct provider-owned repositories once with the shared database writer. */
export function createProviderRepositories(deps: { db: Database; writer: ApplicationDatabaseWriter }) {
  return {
    sightings: new ModelSightingsRepo(deps.db, deps.writer),
    models: new ModelCacheRepo(deps.db, deps.writer),
    snapshots: new ProviderCatalogSnapshotRepo(deps.db, deps.writer),
  };
}
