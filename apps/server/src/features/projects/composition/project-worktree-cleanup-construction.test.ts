import { projectCompositionTestFixture } from "./project-composition-test-support.js";
import * as NodePath from "node:path";
import { getMcodeDir } from "@mcode/shared";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createThreadPersistenceTestRuntime } from "../../thread-control/testing/thread-persistence-test-runtime.js";
import { WorkspaceRepo } from "../persistence/workspace-repo.js";
import { FakeGitExecutor } from "../git/execution/fake-git-executor.js";
import { GitRepositoryService } from "../git/git-repository-service.js";
import { WorktreeSafetyService } from "../git/worktree-safety-service.js";
import { createProjectWorktreeCleanup } from "./project-worktree-cleanup.js";

afterEach(() => vi.restoreAllMocks());

async function dependencies() {
  const persistence = createThreadPersistenceTestRuntime();
  await persistence.writer.whenReady();
  const git = new FakeGitExecutor();
  return {
    git,
    repository: new GitRepositoryService(new WorkspaceRepo(persistence.reader, persistence.writer), git),
    safety: new WorktreeSafetyService(git, hostRuntime),
    host: hostRuntime,
  };
}

describe("project worktree cleanup construction", () => {
  it("retains the built policy without starting Git work", async () => {
    const { projects, inputs } = await projectCompositionTestFixture();
    const policy = projects.cleanup;

    expect(projects.cleanup).toBe(policy);
    expect(inputs.git.calls).toEqual([]);
  });

  it("preserves primary branches and permits missing feature checkouts without metadata", async () => {
    const inputs = await dependencies();
    inputs.git.setResponse(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { stdout: "origin/main\n", stderr: "" });
    const policy = createProjectWorktreeCleanup(inputs);
    const worktreePath = NodePath.join(getMcodeDir(), "worktrees", "missing-2847-cleanup-construction");

    await expect(policy.decide({ workspacePath: import.meta.dirname, worktreePath, branch: "main" })).resolves.toEqual({
      action: "retain", reason: "primary-branch",
    });
    await expect(policy.decide({ workspacePath: import.meta.dirname, worktreePath, branch: "feature/cleanup" })).resolves.toEqual({
      action: "remove", worktreePath: null, branch: "feature/cleanup",
    });
    await expect(policy.decide({ workspacePath: import.meta.dirname, worktreePath: import.meta.dirname, branch: "feature/cleanup" })).resolves.toEqual({
      action: "retain", reason: "outside-sandbox",
    });
  });
});
