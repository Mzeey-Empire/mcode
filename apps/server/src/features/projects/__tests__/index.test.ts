import { describe, expect, it } from "vitest";
import { projectCompositionTestFixture } from "../composition/project-composition-test-support.js";
import * as projects from "../index.js";

describe("projects feature boundary", () => {
  it("exposes only the composition-root project symbols", () => {
    expect(Object.keys(projects).sort()).toStrictEqual([
      "FilesystemBrowser",
      "GitComparisonService",
      "GitRepositoryService",
      "GitWatcherService",
      "GitWorktreeService",
      "PROJECT_ACTION_CLOCK_TOKEN",
      "PROJECT_ACTION_RUN_ID_FACTORY_TOKEN",
      "ProjectActionService",
      "ProjectWorktreeService",
      "PullRequestReviewGitError",
      "PullRequestReviewGitService",
      "RepositoryGitMutationLock",
      "SandboxWorktreeCleanupPolicy",
      "WorkspaceEnricher",
      "WorkspaceEnvironmentService",
      "WorkspaceEnvironmentServiceError",
      "WorkspaceService",
      "WorktreeDirectoryRemover",
      "WorktreeSafetyService",
    ]);
  });

  it("builds the workspace environment service from the project composition", async () => {
    const { environment, inputs } = await projectCompositionTestFixture();
    const platforms = new Map([["win32", "windows"], ["darwin", "macos"], ["linux", "linux"]]);
    expect(environment.environment.platform()).toBe(platforms.get(inputs.host.platform));
  });
});
