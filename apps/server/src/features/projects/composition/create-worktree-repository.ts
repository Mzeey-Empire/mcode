import type { Database } from "bun:sqlite";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { WorktreeRepo } from "../persistence/worktree-repo.js";

/** Build worktree persistence at its later startup stage. */
export function createWorktreeRepository(deps: {
  readonly database: Database;
  readonly writer: ApplicationDatabaseWriter;
}): WorktreeRepo {
  return new WorktreeRepo(deps.database, deps.writer);
}
