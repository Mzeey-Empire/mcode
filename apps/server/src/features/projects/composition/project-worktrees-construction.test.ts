import { projectCompositionTestFixture } from "./project-composition-test-support.js";
import * as NodePath from "node:path";
import { getMcodeDir } from "@mcode/shared";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { createThreadPersistenceTestRuntime } from "../../thread-control/testing/thread-persistence-test-runtime.js";
import { FakeGitExecutor } from "../git/execution/fake-git-executor.js";
import { WorkspaceRepo } from "../persistence/workspace-repo.js";
import { createProjectDirectoryRemoval } from "./project-directory-removal.js";
import { createProjectGitServices } from "./project-git-services.js";
import { createProjectWorktreeCleanup } from "./project-worktree-cleanup.js";
import { createProjectWorktrees } from "./project-worktrees.js";

afterEach(() => vi.restoreAllMocks());

async function dependencies() {
  const persistence = createThreadPersistenceTestRuntime();
  await persistence.writer.whenReady();
  const threads = new ThreadRepo(persistence.reader, persistence.writer);
  const workspaces = new WorkspaceRepo(persistence.reader, persistence.writer);
  const git = new FakeGitExecutor();
  const services = createProjectGitServices({
    workspaces, git, host: hostRuntime, remover: createProjectDirectoryRemoval(hostRuntime),
  });
  const cleanup = createProjectWorktreeCleanup({ ...services, host: hostRuntime });
  return { persistence, git, inputs: { threads, workspaces, writer: persistence.writer, worktrees: services.worktrees, cleanup } };
}

describe("project worktree construction", () => {
  it("retains the built instance without admitting Git or cleanup work", async () => {
    const { persistence, projects, inputs } = await projectCompositionTestFixture();
    const service = projects.worktrees;

    expect(projects.worktrees).toBe(service);
    expect(projects.worktrees).toBe(service);
    expect(inputs.git.calls).toEqual([]);
    expect(persistence.reader.prepare("SELECT thread_id FROM cleanup_jobs").all()).toEqual([]);
  });

  it("constructs without metadata and schedules only eligible checkout cleanup", async () => {
    const { persistence, git, inputs } = await dependencies();
    const workspace = await inputs.workspaces.create("Worktree composition", import.meta.dirname);
    const thread = await inputs.threads.create(workspace.id, "Feature", "worktree", "feature/construction", true);
    const worktreePath = NodePath.join(getMcodeDir(), "worktrees", `missing-${thread.id}`);
    await inputs.threads.updateWorktreePath(thread.id, worktreePath);
    git.setResponse(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { stdout: "origin/main\n", stderr: "" });

    const service = createProjectWorktrees(inputs);

    await expect(service.scheduleCleanup("missing-thread")).resolves.toBe(false);
    await expect(service.scheduleCleanup(thread.id)).resolves.toBe(true);
    expect(inputs.threads.findById(thread.id)?.status).toBe("deleted");
    expect(persistence.reader.prepare("SELECT thread_id, worktree_path FROM cleanup_jobs").all()).toEqual([
      { thread_id: thread.id, worktree_path: worktreePath },
    ]);
    await expect(service.scheduleCleanup(thread.id)).resolves.toBe(false);
  });
});
