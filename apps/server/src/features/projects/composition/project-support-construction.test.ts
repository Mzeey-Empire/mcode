import { projectCompositionTestFixture } from "./project-composition-test-support.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { createThreadPersistenceTestRuntime } from "../../thread-control/testing/thread-persistence-test-runtime.js";
import { WorkspaceRepo } from "../persistence/workspace-repo.js";
import { FakeGitExecutor } from "../git/execution/fake-git-executor.js";
import { GitRepositoryService } from "../git/git-repository-service.js";
import { WorktreeSafetyService } from "../git/worktree-safety-service.js";
import { createProjectSupport } from "./project-support.js";

afterEach(() => vi.restoreAllMocks());

async function dependencies() {
  const persistence = createThreadPersistenceTestRuntime();
  await persistence.writer.whenReady();
  const git = new FakeGitExecutor();
  const workspaces = new WorkspaceRepo(persistence.reader, persistence.writer);
  return {
    git,
    repository: new GitRepositoryService(workspaces, git),
    safety: new WorktreeSafetyService(git, hostRuntime),
    threads: new ThreadRepo(persistence.reader, persistence.writer),
    runner: { run: runBoundary, start: startBoundary },
  };
}

describe("project-selector support construction", () => {
  it("retains the constructed services and browses through the injected server runner", async () => {
    const { projects, inputs } = await projectCompositionTestFixture();
    const run = inputs.runner.run;
    const services = projects.support;

    expect(projects.support.enricher).toBe(services.enricher);
    expect(projects.support.browser).toBe(services.browser);
    expect(inputs.git.calls).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    const listing = await projects.support.browser.browse(import.meta.dirname);
    expect(listing.entries).toContainEqual({ name: "project-support.ts", isDir: false });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("enriches Git and non-Git projects without reflection metadata", async () => {
    const inputs = await dependencies();
    const services = createProjectSupport(inputs);
    inputs.git.setResponse(["rev-parse", "--abbrev-ref", "HEAD"], { stdout: "feature/selector\n", stderr: "" });
    inputs.git.setResponse(["status", "--porcelain"], { stdout: " M tracked.txt\n", stderr: "" });

    await expect(services.enricher.enrich([{ id: "project", path: "/fixture" }])).resolves.toEqual([
      { id: "project", branch: "feature/selector", isGit: true, isClean: false, threadCount: 0 },
    ]);
    inputs.git.setResponse(["rev-parse", "--abbrev-ref", "HEAD"], new Error("Not a Git repository"));
    await expect(services.enricher.enrich([{ id: "folder", path: "/folder" }])).resolves.toEqual([
      { id: "folder", branch: null, isGit: false, isClean: true, threadCount: 0 },
    ]);
  });
});
