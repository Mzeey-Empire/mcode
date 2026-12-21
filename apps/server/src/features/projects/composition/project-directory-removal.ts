import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { WorktreeDirectoryRemover } from "../worktrees/worktree-directory-remover.js";

/** Build the passive remover; each removal still owns its child process. */
export function createProjectDirectoryRemoval(host: Pick<HostRuntime, "platform">) {
  return new WorktreeDirectoryRemover({ platform: host.platform });
}
