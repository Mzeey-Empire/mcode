import type { BoundaryRunner } from "@mcode/shared/effect";

import { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { AttachmentService } from "../../attachments/storage/attachment-service.js";
import { type TerminalBackend } from "../../terminal/backends/terminal-backend.js";
import { ThreadDeletionTeardownService } from "../../thread-control/lifecycle/thread-deletion-teardown-service.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import type { GitExecutor } from "../git/execution/index.js";
import { WorkspaceService } from "../lifecycle/workspace-service.js";
import { WorkspaceRepo } from "../persistence/workspace-repo.js";

/** Build workspace CRUD after its terminal and thread-deletion dependencies are ready. */
export function createProjectWorkspaceLifecycle(inputs: {
  workspaces: WorkspaceRepo;
  threads: ThreadRepo;
  writer: ApplicationDatabaseWriter;
  attachments: Pick<AttachmentService, "removeForThread">;
  deletion: Pick<ThreadDeletionTeardownService, "beginDeletion" | "teardownThread" | "deletePersistentData" | "notifyThreadsHidden">;
  git: GitExecutor;
  terminals: Pick<TerminalBackend, "killByThread">;
  mcodeDir: string;
  runner: BoundaryRunner<never>;
}): WorkspaceService {
  return new WorkspaceService(
    inputs.workspaces, inputs.threads, inputs.writer, inputs.attachments, inputs.deletion,
    inputs.git, inputs.terminals, inputs.mcodeDir, inputs.runner,
  );
}
