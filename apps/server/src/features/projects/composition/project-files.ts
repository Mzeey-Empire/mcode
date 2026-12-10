import type { BoundaryRunner } from "@mcode/shared/effect";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../persistence/workspace-repo.js";
import { GitWorktreeService } from "../git/git-worktree-service.js";
import type { GitExecutor } from "../git/execution/index.js";
import { FileService } from "../files/file-service.js";

/** Build workspace file access from the ready project services and server runner. */
export function createProjectFiles(inputs: {
  workspaces: Pick<WorkspaceRepo, "findById">;
  threads: Pick<ThreadRepo, "findById">;
  worktrees: Pick<GitWorktreeService, "resolveWorkingDir">;
  git: GitExecutor;
  host: Pick<HostRuntime, "platform">;
  runner: BoundaryRunner<never>;
}) {
  return new FileService(inputs.workspaces, inputs.threads, inputs.worktrees, inputs.git, inputs.host, inputs.runner);
}
