import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterEach, vi, type MockInstance } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { createAgentTestComposition, closeAgentTestComposition } from "../../agents/__tests__/agent-composition-fixture.js";
import { FakeGitExecutor } from "../git/execution/fake-git-executor.js";
import * as serverRoot from "../../../application/composition/server-root.js";
import * as completion from "../../thread-control/composition/thread-completion.js";
import * as deletion from "../../thread-control/composition/thread-deletion.js";
import * as lifecycle from "../../thread-control/composition/thread-lifecycle.js";
import * as cleanup from "../../thread-control/composition/cleanup-worker.js";
import * as control from "../../thread-control/composition/register-thread-control.js";
import * as workspace from "./project-workspace-lifecycle.js";
import * as startups from "../../thread-startup/composition/create-thread-startup-services.js";
import * as gitWorkflows from "./project-git-services.js";
import * as terminals from "../../../application/composition/server-terminals.js";
import * as worktrees from "./project-worktrees.js";
import * as turnServices from "../../agents/composition/agent-turn-services.js";
import * as execution from "../../agents/composition/agent-execution-services.js";
import * as pullRequests from "../../pull-requests/composition/register-pull-requests.js";
import * as providers from "../../providers/composition/register-provider-services.js";
import * as environment from "./project-environment.js";

const createRoot = serverRoot.createServerRoot;
type LateOwners = Parameters<typeof createRoot>[2];
type Construction = {
  completion: MockInstance<typeof completion.createThreadCompletion>;
  deletion: MockInstance<typeof deletion.createThreadDeletionServices>;
  lifecycle: MockInstance<typeof lifecycle.createThreadLifecycle>;
  cleanup: MockInstance<typeof cleanup.createCleanupWorker>;
  control: MockInstance<typeof control.createThreadControlServices>;
  external: MockInstance<typeof control.createExternalThreadControlRuntime>;
  workspace: MockInstance<typeof workspace.createProjectWorkspaceLifecycle>;
  startups: MockInstance<typeof startups.createThreadStartupServices>;
  gitWorkflows: MockInstance<typeof gitWorkflows.createProjectGitWorkflows>;
  terminals: MockInstance<typeof terminals.createServerTerminals>;
  branching: MockInstance<typeof worktrees.createProjectBranching>;
  turns: MockInstance<typeof turnServices.createAgentTurnServices>;
  execution: MockInstance<typeof execution.createAgentServices>;
  pullRequests: MockInstance<typeof pullRequests.createPullRequestWorkflowServices>;
  providers: MockInstance<typeof providers.createProviderRuntimeServices>;
  environment: MockInstance<typeof environment.createProjectEnvironment>;
};

const fixtures: Array<{ root: Awaited<ReturnType<typeof createAgentTestComposition>>; directory: string }> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const { root, directory } of fixtures.splice(0)) {
    await root.threadCompletion.shutdown();
    await root.threadControl.delegatedTasks.dispose();
    await root.providerRuntime.models.close();
    await closeAgentTestComposition(root);
    root.jobObject.close();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
});

/** Compose the project owners with isolated persistence and recorded Git work. */
export async function projectRootTestFixture(
  options: Parameters<typeof createAgentTestComposition>[1] = {},
  lateOwners: Partial<LateOwners> = {},
): Promise<{
  root: Awaited<ReturnType<typeof createAgentTestComposition>>;
  directory: string;
  git: FakeGitExecutor;
  construction: Construction;
  late: LateOwners;
}> {
  let lateInputs: LateOwners | undefined;
  vi.spyOn(serverRoot, "createServerRoot").mockImplementation((directory, options, late) => {
    lateInputs = { ...late, ...lateOwners };
    return createRoot(directory, options, lateInputs);
  });
  // Call-through observers retain the instances delivered to independent production consumers.
  const construction = {
    completion: vi.spyOn(completion, "createThreadCompletion"),
    deletion: vi.spyOn(deletion, "createThreadDeletionServices"),
    lifecycle: vi.spyOn(lifecycle, "createThreadLifecycle"),
    cleanup: vi.spyOn(cleanup, "createCleanupWorker"),
    control: vi.spyOn(control, "createThreadControlServices"),
    external: vi.spyOn(control, "createExternalThreadControlRuntime"),
    workspace: vi.spyOn(workspace, "createProjectWorkspaceLifecycle"),
    startups: vi.spyOn(startups, "createThreadStartupServices"),
    gitWorkflows: vi.spyOn(gitWorkflows, "createProjectGitWorkflows"),
    terminals: vi.spyOn(terminals, "createServerTerminals"),
    branching: vi.spyOn(worktrees, "createProjectBranching"),
    turns: vi.spyOn(turnServices, "createAgentTurnServices"),
    execution: vi.spyOn(execution, "createAgentServices"),
    pullRequests: vi.spyOn(pullRequests, "createPullRequestWorkflowServices"),
    providers: vi.spyOn(providers, "createProviderRuntimeServices"),
    environment: vi.spyOn(environment, "createProjectEnvironment"),
  };
  NodeFS.mkdirSync(".dev", { recursive: true });
  const directory = NodeFS.mkdtempSync(NodePath.resolve(".dev", "project-root-"));
  vi.stubEnv("MCODE_DB_PATH", NodePath.join(directory, "app.sqlite"));
  const root = await createAgentTestComposition(directory, {
    effectRunner: { run: runBoundary, start: startBoundary },
    ...options,
  });
  fixtures.push({ root, directory });
  const git = new FakeGitExecutor();
  vi.spyOn(root.gitExecutor, "exec").mockImplementation((...args) => git.exec(...args));
  if (!lateInputs) throw new Error("Production root construction was not observed");
  return { root, directory, git, construction, late: lateInputs };
}
