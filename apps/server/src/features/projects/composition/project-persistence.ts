import type { Database } from "bun:sqlite";

import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { WorkspaceRepo } from "../persistence/workspace-repo.js";
import { WorkspaceStore } from "../persistence/workspace-store.js";
import { ProjectActionRunRepo } from "../environment/persistence/project-action-run-repo.js";
import { WorkspaceEnvironmentConfigurationRepo } from "../environment/persistence/workspace-environment-configuration-repo.js";
import { GitCommitRequestRepo } from "../git/commits/persistence/git-commit-request-repo.js";

/** Build project persistence after the database and its shared writer are ready. */
export function createProjectRepositories({ db, writer }: { db: Database; writer: ApplicationDatabaseWriter }) {
  const workspaceStore = new WorkspaceStore(db);
  return {
    workspaces: new WorkspaceRepo(db, writer, workspaceStore),
    workspaceStore,
    actionRuns: new ProjectActionRunRepo(db, writer),
    environmentConfiguration: new WorkspaceEnvironmentConfigurationRepo(db, writer),
    commitRequests: new GitCommitRequestRepo(db, writer),
  };
}
