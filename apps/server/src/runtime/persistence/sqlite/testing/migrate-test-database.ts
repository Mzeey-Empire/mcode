import type { Database } from "bun:sqlite";
import { applyPendingMigrations } from "../database.js";

/** Exercise the production statement runner, including empty marker migrations. */
export function migrate(db: { $client: Database }, options: { migrationsFolder: string }): void {
  db.$client.transaction(() => applyPendingMigrations(db.$client, options.migrationsFolder))();
}
