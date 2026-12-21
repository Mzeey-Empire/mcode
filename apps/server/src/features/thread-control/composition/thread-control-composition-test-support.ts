import { afterEach, vi } from "vitest";
import { Effect } from "effect";
import { projectRootTestFixture } from "../../projects/composition/project-root-test-support.js";
import { createThreadControlServices } from "./register-thread-control.js";
import { createThreadDeletionServices } from "./thread-deletion.js";
import { CiWatcherService } from "../../pull-requests/status/ci-watcher.js";

afterEach(() => vi.unstubAllGlobals());

/** Make reflection fail even in a run without the metadata polyfill. */
export function disableReflectionMetadata() {
  const unavailable = () => { throw new Error("Metadata unavailable"); };
  vi.stubGlobal("Reflect", Object.assign(Object.create(Reflect), {
    getMetadata: unavailable, getOwnMetadata: unavailable,
  }));
}

/** Keep late-owner failure and subsequent binding explicit at the call site. */
export function lateOwner<Value>(failure: string | Error, initial?: Value) {
  let value = initial;
  return {
    get(): Value {
      if (value === undefined) throw typeof failure === "string" ? new Error(failure) : failure;
      return value;
    },
    bind(owner: Value) { value = owner; },
  };
}

type CompositionRoot = Awaited<ReturnType<typeof projectRootTestFixture>>["root"];

/** Reuse the production root with providers, processes and tool servers replaced by fakes. */
export async function threadControlCompositionFixture(
  lateOwners: Parameters<typeof projectRootTestFixture>[1] = {},
): Promise<{
  root: CompositionRoot;
  directory: string;
  threads: CompositionRoot["repositories"]["threads"]["threads"];
  workspaces: CompositionRoot["repositories"]["projects"]["workspaces"];
  deps: Parameters<typeof createThreadControlServices>[0];
  repositories: CompositionRoot["repositories"];
  projects: CompositionRoot["projects"];
  runner: CompositionRoot["effectRunner"];
  services: CompositionRoot["threadControl"];
  values: CompositionRoot["threadControlValues"];
  environment: CompositionRoot["projectEnvironment"];
  agents: CompositionRoot["agentFacade"];
  terminals: CompositionRoot["terminals"]["backend"];
  approvals: CompositionRoot["agents"]["approvals"];
  scheduler: CompositionRoot["resumeScheduler"];
  teardown: CompositionRoot["threadTeardown"];
  actions: CompositionRoot["projectActions"];
  github: CompositionRoot["pullRequestServices"]["githubService"];
  ci: CiWatcherService;
  watcher: CompositionRoot["gitWorkflows"]["watcher"];
  deletionInputs: Parameters<typeof createThreadDeletionServices>[0];
  deletion: ReturnType<typeof createThreadDeletionServices>;
  attachments: CompositionRoot["attachments"];
  handoff: CompositionRoot["handoff"]["storage"];
  lifecycle: CompositionRoot["threadLifecycle"];
  cleanupActions: CompositionRoot["cleanupActions"];
  completion: CompositionRoot["threadCompletion"];
  claude: { waitForSessionExit(): Effect.Effect<void> };
  construction: Awaited<ReturnType<typeof projectRootTestFixture>>["construction"];
  late: Awaited<ReturnType<typeof projectRootTestFixture>>["late"];
  close(): Promise<void>;
}> {
  const { root, directory, construction, late } = await projectRootTestFixture({}, lateOwners);
  const threads = root.repositories.threads.threads;
  const workspaces = root.repositories.projects.workspaces;
  const ci = new CiWatcherService(root.pullRequestServices.githubService, () => {});
  vi.spyOn(ci, "teardownThread").mockResolvedValue(undefined);
  if (!lateOwners.ciWatcher) vi.spyOn(late, "ciWatcher").mockReturnValue(ci);
  const deletionInputs = {
    threads, environment: root.projectEnvironment.environment, actions: root.projectActions,
    github: root.pullRequestServices.githubService, ci, teardown: root.threadTeardown, watcher: root.gitWorkflows.watcher,
    resumes: root.resumeScheduler, startups: root.startups.service, workspaces, runner: root.effectRunner,
  };
  const deletion = createThreadDeletionServices(deletionInputs);
  const progress = root.agents.workers.progress;
  if (!progress) throw new Error("Accepted progress unavailable during root construction");
  deletion.bindAcceptedProgress(progress);
  root.deletion.bindAcceptedProgress(progress);
  root.threadLifecycle.bindAcceptedProgress(progress);
  const deps: Parameters<typeof createThreadControlServices>[0] = {
    repositories: root.repositories.threads, values: root.threadControlValues,
    workspaces, worktrees: root.projects.worktreeRepository, gitWorktrees: root.projects.git.worktrees,
    gitRepository: root.projects.git.repository, projectWorktrees: root.projects.worktrees,
    agents: root.agentFacade, settings: root.settingsService, providers: root.providerResources.nativeRegistry,
    models: root.providerRuntime.models, availability: root.providerRuntime.availability,
    resources: root.agentFeatureResources, messages: root.repositories.agents.messages,
    startups: root.startups.service, fetchDecisions: root.startups.fetchDecisions,
    environment: root.projectEnvironment.environment, canonical: root.agents.projections.canonical,
    resumes: root.repositories.turns.resumes, plannedRestart: root.agentRecovery.plannedRestart,
    approvals: root.agents.approvals, commands: root.agents.turnCommands, runner: root.effectRunner,
  };
  return {
    root, directory, construction, late, threads, workspaces, deps, repositories: root.repositories, projects: root.projects,
    runner: root.effectRunner, services: root.threadControl, values: root.threadControlValues,
    environment: root.projectEnvironment, agents: root.agentFacade, terminals: root.terminals.backend,
    approvals: root.agents.approvals, scheduler: root.resumeScheduler, teardown: root.threadTeardown,
    actions: root.projectActions, github: root.pullRequestServices.githubService, ci, watcher: root.gitWorkflows.watcher,
    deletionInputs, deletion, attachments: root.attachments, handoff: root.handoff.storage,
    lifecycle: root.threadLifecycle, cleanupActions: root.cleanupActions, completion: root.threadCompletion,
    claude: { waitForSessionExit: () => Effect.void },
    async close() { await deletion.stopListeners(); await root.deletion.stopListeners(); await ci.dispose(); },
  };
}
