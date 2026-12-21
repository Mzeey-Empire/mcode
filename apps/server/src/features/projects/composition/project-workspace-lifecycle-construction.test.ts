import { afterEach, describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { createThreadPersistenceTestRuntime } from "../../thread-control/testing/thread-persistence-test-runtime.js";
import { FakeGitExecutor } from "../git/execution/fake-git-executor.js";
import { WorkspaceRepo } from "../persistence/workspace-repo.js";
import { projectRootTestFixture } from "./project-root-test-support.js";
import { createProjectWorkspaceLifecycle } from "./project-workspace-lifecycle.js";
import { acquireThreadDeletionFence } from "../../thread-control/lifecycle/thread-deletion-teardown-service.js";

afterEach(() => vi.restoreAllMocks());

async function dependencies() {
  const persistence = createThreadPersistenceTestRuntime();
  await persistence.writer.whenReady();
  return {
    workspaces: new WorkspaceRepo(persistence.reader, persistence.writer),
    threads: new ThreadRepo(persistence.reader, persistence.writer),
    writer: persistence.writer,
    attachments: { removeForThread: vi.fn() },
    deletion: {
      beginDeletion: (threadIds: readonly string[]) => acquireThreadDeletionFence(threadIds),
      teardownThread: vi.fn(async () => undefined),
      notifyThreadsHidden: vi.fn(),
      deletePersistentData: async <A>(_ids: readonly string[], remove: () => Promise<A>) => remove(),
    },
    git: new FakeGitExecutor(),
    terminals: { killByThread: vi.fn(async () => undefined) },
    mcodeDir: import.meta.dirname,
    runner: { run: runBoundary, start: startBoundary },
  };
}

describe("workspace lifecycle construction", () => {
  it("retains one instance without starting terminal, teardown, Git, or runner work", async () => {
    const inputs = await dependencies();
    vi.spyOn(inputs.terminals, "killByThread");
    vi.spyOn(inputs.deletion, "teardownThread");
    vi.spyOn(inputs.attachments, "removeForThread");
    const run = vi.spyOn(inputs.runner, "run");
    const start = vi.spyOn(inputs.runner, "start");
    const service = createProjectWorkspaceLifecycle(inputs);

    expect(service.list()).toEqual([]);
    expect(inputs.git.calls).toEqual([]);
    expect(inputs.terminals.killByThread).not.toHaveBeenCalled();
    expect(inputs.deletion.teardownThread).not.toHaveBeenCalled();
    expect(inputs.attachments.removeForThread).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("shares the deletion and terminal owners with workspace lifecycle", async () => {
    const { root, construction } = await projectRootTestFixture();
    expect(construction.workspace.mock.calls[0]?.[0].deletion).toBe(root.deletion);
    expect(construction.workspace.mock.calls[0]?.[0].terminals).toBe(root.terminals.backend);
  });

  it("creates and renames through the injected runner without reflection metadata", async () => {
    const inputs = await dependencies();
    const run = vi.spyOn(inputs.runner, "run");

    const service = createProjectWorkspaceLifecycle(inputs);
    const created = await service.create("Lifecycle composition", import.meta.dirname);

    expect(created).toMatchObject({ ok: true, reused: false, workspace: { name: "Lifecycle composition" } });
    if (!created.ok) throw new Error("Expected a registered workspace");
    await service.rename(created.workspace.id, "Renamed composition");
    expect(inputs.workspaces.findById(created.workspace.id)?.name).toBe("Renamed composition");
    await expect(service.create("Rejected", "relative/path")).resolves.toMatchObject({ ok: false });
    expect(run).toHaveBeenCalledTimes(3);
  });
});
