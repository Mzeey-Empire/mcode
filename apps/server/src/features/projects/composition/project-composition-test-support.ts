import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { vi } from "vitest";
import { createServerProjects } from "../../../application/composition/server-projects.js";
import { createServerRepositories } from "../../../application/composition/server-repositories.js";
import { createThreadPersistenceTestRuntime } from "../../thread-control/testing/thread-persistence-test-runtime.js";
import { StoreIdSchema } from "../diffs/snapshots/snapshot-store-identity.js";
import { FakeGitExecutor } from "../git/execution/fake-git-executor.js";
import { createProjectEnvironment } from "./project-environment.js";

/** Real persistence and project owners with recorded Git and runner seams. */
export async function projectCompositionTestFixture() {
  const persistence = createThreadPersistenceTestRuntime();
  await persistence.writer.whenReady();
  const repositories = createServerRepositories({ db: persistence.reader, writer: persistence.writer });
  const inputs = {
    db: persistence.reader,
    writer: persistence.writer,
    storeId: StoreIdSchema.parse("e468694a-703e-49a1-96ad-2008ec8f37e9"),
    turnSnapshots: repositories.agents.snapshots,
    workspaces: repositories.projects.workspaces,
    threads: repositories.threads.threads,
    git: new FakeGitExecutor(),
    host: hostRuntime,
    runner: { run: runBoundary, start: startBoundary },
  };
  vi.spyOn(inputs.runner, "run");
  vi.spyOn(inputs.runner, "start");
  const projects = createServerProjects(inputs);
  const environment = createProjectEnvironment({
    host: inputs.host,
    icons: { workspaces: inputs.workspaces, gitExecutor: inputs.git },
    environment: {
      threads: inputs.threads, workspaces: inputs.workspaces,
      database: inputs.db, databaseWriter: inputs.writer,
      configuration: repositories.projects.environmentConfiguration,
      terminalCommands: { prepare: async () => { throw new Error("Unexpected terminal execution"); } },
    },
  });
  return { persistence, repositories, inputs, projects, environment };
}
