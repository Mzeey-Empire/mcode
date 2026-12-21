import { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { GitWorktreeService } from "../git/git-worktree-service.js";
import { WorkspaceRepo } from "../persistence/workspace-repo.js";
import { ProjectWorktreeService } from "../worktrees/project-worktree-service.js";
import { SandboxWorktreeCleanupPolicy } from "../worktrees/sandbox-worktree-cleanup-policy.js";
import { ThreadBranchingService } from "../worktrees/thread-branching-service.js";

/** Build passive project worktree orchestration from the ready persistence and Git services. */
export function createProjectWorktrees(inputs: {
  threads: ThreadRepo;
  workspaces: WorkspaceRepo;
  writer: ApplicationDatabaseWriter;
  worktrees: Pick<GitWorktreeService, "createWorktree" | "removeWorktree">;
  cleanup: Pick<SandboxWorktreeCleanupPolicy, "decide">;
}) {
  return new ProjectWorktreeService(inputs.threads, inputs.workspaces, inputs.writer, inputs.worktrees, inputs.cleanup);
}

/** Build branching after thread lifecycle and handoff storage are available. */
export function createProjectBranching(...inputs: ConstructorParameters<typeof ThreadBranchingService>): ThreadBranchingService {
  return new ThreadBranchingService(...inputs);
}
