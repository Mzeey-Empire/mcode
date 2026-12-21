import type { Database } from "bun:sqlite";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { CleanupJobRepo } from "../cleanup/persistence/cleanup-job-repo.js";
import { ThreadProviderSessionRepo } from "../persistence/thread-provider-session-repo.js";
import { ThreadRepo } from "../persistence/thread-repo.js";
import { DelegatedTaskRepo } from "../delegation/delegated-task-repo.js";
import { ThreadControlApprovalRepo } from "../authority/persistence/thread-control-approval-repo.js";
import { ThreadControlAuditRepo } from "../authority/persistence/thread-control-audit-repo.js";

/** Build thread persistence from the ready database and its shared writer. */
export function createThreadRepositories({ db, writer }: { db: Database; writer: ApplicationDatabaseWriter }) {
  return {
    threads: new ThreadRepo(db, writer),
    providerSessions: new ThreadProviderSessionRepo(db, writer),
    cleanup: new CleanupJobRepo(db, writer),
    delegatedTasks: new DelegatedTaskRepo(db, writer),
    approvals: new ThreadControlApprovalRepo(db, writer),
    audit: new ThreadControlAuditRepo(writer),
  };
}
