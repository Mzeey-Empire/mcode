import { projectCompositionTestFixture } from "./project-composition-test-support.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { createThreadPersistenceTestRuntime } from "../../thread-control/testing/thread-persistence-test-runtime.js";
import { WorkspaceRepo } from "../persistence/workspace-repo.js";
import { FakeGitExecutor } from "../git/execution/fake-git-executor.js";
import { GitWorktreeService } from "../git/git-worktree-service.js";
import { createProjectFiles } from "./project-files.js";

afterEach(() => vi.restoreAllMocks());

async function dependencies() {
  const persistence = createThreadPersistenceTestRuntime();
  await persistence.writer.whenReady();
  return {
    workspaces: new WorkspaceRepo(persistence.reader, persistence.writer),
    threads: new ThreadRepo(persistence.reader, persistence.writer),
    worktrees: { resolveWorkingDir: GitWorktreeService.prototype.resolveWorkingDir },
    git: new FakeGitExecutor(),
    host: hostRuntime,
    runner: { run: runBoundary, start: startBoundary },
  };
}

describe("project file construction", () => {
  it("retains one inert file service and lists through the injected server runner", async () => {
    const { projects, inputs } = await projectCompositionTestFixture();
    const workspace = await inputs.workspaces.create("File composition", "/fixture/project");
    const run = inputs.runner.run;
    const files = projects.files;

    expect(projects.files).toBe(files);
    expect(inputs.git.calls).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    inputs.git.setResponse(["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
      stdout: "tracked.txt\0untracked.txt\0", stderr: "",
    });
    await expect(projects.files.list(workspace.id)).resolves.toEqual({
      paths: ["tracked.txt", "untracked.txt"], truncated: false,
    });
    expect(projects.files).toBe(files);
    expect(run).toHaveBeenCalledTimes(1);
    expect(inputs.git.calls[0]?.opts?.cwd).toBe("/fixture/project");
  });

  it("constructs without metadata and rejects a missing thread before Git access", async () => {
    const inputs = await dependencies();
    const workspace = await inputs.workspaces.create("Metadata-free files", "/fixture/project");

    const files = createProjectFiles(inputs);

    expect(files.resolveWorkingDir(workspace.id)).toBe("/fixture/project");
    await expect(files.list(workspace.id, "missing-thread")).rejects.toBeInstanceOf(Error);
    expect(inputs.git.calls).toEqual([]);
  });
});
