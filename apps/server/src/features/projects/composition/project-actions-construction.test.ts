import { afterEach, describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { Scope } from "effect";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { createThreadPersistenceTestRuntime } from "../../thread-control/testing/thread-persistence-test-runtime.js";
import { InMemoryPtyHostAdapter } from "../../terminal/testing/in-memory-pty-host-adapter.js";
import { actionTerminalTestFixture } from "../../terminal/testing/action-terminal-test-fixture.js";
import { ProjectActionRunRepo } from "../environment/persistence/project-action-run-repo.js";
import { WorkspaceEnvironmentService } from "../environment/workspace-environment-service.js";
import { projectRootTestFixture } from "./project-root-test-support.js";
import { createProjectActions } from "./project-actions.js";

afterEach(() => vi.restoreAllMocks());

async function dependencies() {
  const persistence = createThreadPersistenceTestRuntime();
  await persistence.writer.whenReady();
  const host = new InMemoryPtyHostAdapter("1");
  const fixture = actionTerminalTestFixture(host, import.meta.dirname, {
    id: "certified:windows-powershell-7", name: "PowerShell 7", executable: "pwsh.exe",
    arguments: [], source: "certified", platform: "windows",
  });
  const environment = new WorkspaceEnvironmentService({
    mcodeDir: import.meta.dirname, platform: "windows",
    database: persistence.reader, databaseWriter: persistence.writer,
  });
  return {
    host,
    runs: new ProjectActionRunRepo(persistence.reader, persistence.writer),
    environment,
    threads: new ThreadRepo(persistence.reader, persistence.writer),
    terminal: fixture.backend,
    now: () => new Date("2026-10-10T12:00:00.000Z"),
    createRunId: () => "construction-run",
    monitors: Scope.makeUnsafe(),
    runner: { run: runBoundary, start: startBoundary },
  };
}

describe("Project Action construction", () => {
  it("retains one passive service using the supplied server runner", async () => {
    const inputs = await dependencies();
    const create = vi.spyOn(inputs.host, "create");
    const run = vi.spyOn(inputs.runner, "run");
    const start = vi.spyOn(inputs.runner, "start");
    const actions = createProjectActions(inputs);

    expect(actions.list("missing")).toEqual([]);
    expect(create).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    await expect(actions.start({ threadId: "missing", actionId: "build" })).rejects.toMatchObject({
      code: "WORKSPACE_ENVIRONMENT_NOT_FOUND",
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });

  it("supplies the owned action service to deletion", async () => {
    const { root, construction } = await projectRootTestFixture();
    expect(construction.deletion.mock.calls[0]?.[0].actions).toBe(root.projectActions);
  });

  it("constructs without reflection metadata and retains missing-slot results", async () => {
    const inputs = await dependencies();

    const actions = createProjectActions(inputs);

    expect(actions.list("missing")).toEqual([]);
    expect(actions.get({ threadId: "missing", actionId: "build" })).toBeNull();
    await expect(actions.stop({ threadId: "missing", actionId: "build" })).resolves.toBeNull();
  });
});
