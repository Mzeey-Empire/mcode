import type { BoundaryRunner } from "@mcode/shared/effect";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { GitRepositoryService } from "../git/git-repository-service.js";
import { WorktreeSafetyService } from "../git/worktree-safety-service.js";
import { FilesystemBrowser } from "../lifecycle/filesystem-browser.js";
import { WorkspaceEnricher } from "../lifecycle/workspace-enricher.js";

/** Build project-selector services after persistence and Git services are ready. */
export function createProjectSupport(inputs: {
  repository: GitRepositoryService;
  safety: WorktreeSafetyService;
  threads: ThreadRepo;
  runner: BoundaryRunner<never>;
}) {
  return {
    enricher: new WorkspaceEnricher(inputs.repository, inputs.safety, inputs.threads),
    browser: new FilesystemBrowser(inputs.runner),
  };
}
