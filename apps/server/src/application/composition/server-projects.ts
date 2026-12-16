import { createProjectDirectoryRemoval } from "../../features/projects/composition/project-directory-removal.js";
import { createProjectFiles } from "../../features/projects/composition/project-files.js";
import { createProjectGitServices } from "../../features/projects/composition/project-git-services.js";
import { createProjectWorktreeCleanup } from "../../features/projects/composition/project-worktree-cleanup.js";
import { createProjectWorktrees } from "../../features/projects/composition/project-worktrees.js";
import { createWorktreeRepository } from "../../features/projects/composition/create-worktree-repository.js";
import { createProjectSnapshots } from "../../features/projects/composition/project-snapshots.js";
import { createProjectSupport } from "../../features/projects/composition/project-support.js";

/** Builds the passive project root from ready persistence, host and Git inputs. */
export function createServerProjects(inputs: {
  db: Parameters<typeof createProjectSnapshots>[0]["db"];
  storeId: Parameters<typeof createProjectSnapshots>[0]["storeId"];
  turnSnapshots: Parameters<typeof createProjectSnapshots>[0]["turnSnapshots"];
  workspaces: Parameters<typeof createProjectGitServices>[0]["workspaces"];
  threads: Parameters<typeof createProjectWorktrees>[0]["threads"];
  writer: Parameters<typeof createProjectWorktrees>[0]["writer"];
  git: Parameters<typeof createProjectGitServices>[0]["git"];
  host: Parameters<typeof createProjectGitServices>[0]["host"];
  runner: Parameters<typeof createProjectFiles>[0]["runner"];
}) {
  const remover = createProjectDirectoryRemoval(inputs.host);
  const git = createProjectGitServices({
    workspaces: inputs.workspaces, git: inputs.git, host: inputs.host, remover,
  });
  const cleanup = createProjectWorktreeCleanup({
    safety: git.safety, repository: git.repository, host: inputs.host,
  });
  const worktrees = createProjectWorktrees({
    threads: inputs.threads, workspaces: inputs.workspaces, writer: inputs.writer,
    worktrees: git.worktrees, cleanup,
  });
  const files = createProjectFiles({
    workspaces: inputs.workspaces, threads: inputs.threads, worktrees: git.worktrees,
    git: inputs.git, host: inputs.host, runner: inputs.runner,
  });
  const worktreeRepository = createWorktreeRepository({ database: inputs.db, writer: inputs.writer });
  const snapshots = createProjectSnapshots({
    db: inputs.db, writer: inputs.writer, git: inputs.git, mutationLock: git.mutationLock,
    storeId: inputs.storeId, host: inputs.host, runner: inputs.runner, turnSnapshots: inputs.turnSnapshots,
  });
  const support = createProjectSupport({
    repository: git.repository, safety: git.safety, threads: inputs.threads, runner: inputs.runner,
  });
  return { remover, git, cleanup, worktrees, files, worktreeRepository, snapshots, support };
}
