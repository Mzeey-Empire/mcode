import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { GitRepositoryService } from "../git/git-repository-service.js";
import { WorktreeSafetyService } from "../git/worktree-safety-service.js";
import { SandboxWorktreeCleanupPolicy } from "../worktrees/sandbox-worktree-cleanup-policy.js";

/** Build cleanup policy after the shared project Git services are ready. */
export function createProjectWorktreeCleanup(inputs: {
  safety: WorktreeSafetyService;
  repository: GitRepositoryService;
  host: HostRuntime;
}) {
  return new SandboxWorktreeCleanupPolicy(inputs.safety, inputs.repository, inputs.host);
}
