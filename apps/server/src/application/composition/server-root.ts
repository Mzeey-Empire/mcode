import { createAgentTurnServices } from "../../features/agents/composition/agent-turn-services.js";
import { createAgentServices } from "../../features/agents/composition/agent-execution-services.js";
import { createAgentFacade } from "../../features/agents/composition/agent-runtime-services.js";
import { createAgentRuntime } from "../../features/agents/composition/agent-runtime-services.js";
import { createAgentRecoveryServices } from "../../features/agents/composition/agent-recovery.js";
import { createAgentRecap } from "../../features/agents/composition/agent-catalog-services.js";
import { createAgentPreGrants } from "../../features/agents/composition/agent-catalog-services.js";
import { sendRecoveryAttempt } from "../../features/agents/transport/turn-message-dispatch.js";
import { broadcast } from "../transport/push.js";
import { PullRequestLinkFunnel } from "../../features/pull-requests/index.js";
import { TurnAdmissionDispatchCoordinator } from "../../features/agents/turns/turn-admission-dispatch-coordinator.js";
import type { AcpLifecyclePort, ClaudeLifecyclePort, CodexLifecyclePort, CopilotLifecyclePort, OpenCodeLifecyclePort } from "@mcode/providers";
import { launchTelemetry } from "../../runtime/diagnostics/launch-telemetry.js";
import { ServerDiagnosticsEffects } from "../../runtime/diagnostics/server-diagnostics.js";
import { hostRuntime as systemHostRuntime, type HostRuntime } from "@mcode/shared/node/host-runtime";
import { CiWatcherService } from "../../features/pull-requests/status/ci-watcher.js";
import { createServerRepositories } from "./server-repositories.js";
import { createServerProjects } from "./server-projects.js";
import { createServerTerminals } from "./server-terminals.js";
import type { TerminalDataChannelConfig } from "../../features/terminal/io/terminal-io-protocol.js";
import { ThreadTitleService } from "../../features/agents/titles/thread-title-service.js";
import { createProjectActions } from "../../features/projects/composition/project-actions.js";
import { createProjectEnvironment } from "../../features/projects/composition/project-environment.js";
import { createProjectGitWorkflows } from "../../features/projects/composition/project-git-services.js";
import { createProjectWorkspaceLifecycle } from "../../features/projects/composition/project-workspace-lifecycle.js";
import { createProjectBranching } from "../../features/projects/composition/project-worktrees.js";
import { createCleanupActions } from "../../features/thread-control/composition/cleanup-actions.js";
import { createNoProjectWorkspaceCleanup } from "../../features/thread-control/composition/no-project-workspace-cleanup.js";
import { createThreadTeardown } from "../../features/thread-control/composition/thread-teardown.js";
import { createThreadCompletion } from "../../features/thread-control/composition/thread-completion.js";
import { createThreadDeletionServices } from "../../features/thread-control/composition/thread-deletion.js";
import { createThreadLifecycle } from "../../features/thread-control/composition/thread-lifecycle.js";
import { type DatabaseWriterWorker } from "../../runtime/persistence/sqlite/application-database-writer.js";
import { CanonicalAgentWriterClient } from "../../features/agents/canonical/canonical-agent-writer-client.js";
import { PtyHostCleanupLedger } from "../../features/terminal/cleanup/terminal-cleanup-ledger.js";
import { createAttachmentServices } from "../../features/attachments/composition/register-attachments.js";
import { SettingsService } from "../../features/settings/settings-service.js";
import { Effect } from "effect";
import { acquireServerDatabase } from "../bootstrap/server-services.js";
import { ExecutionMailbox } from "../../features/agents/execution/execution-mailbox.js";
import { AgentResources } from "../../features/agents/composition/agent-resources.js";
import { AgentFeatureResources } from "../../features/agents/composition/agent-feature-effects.js";
import { ProviderResources } from "../../features/providers/composition/provider-resources.js";
import { MemoryPressureService } from "../../runtime/memory/memory-pressure-service.js";
import { createCleanupWorker } from "../../features/thread-control/composition/cleanup-worker.js";
import { PtyPidRegistry } from "../../features/terminal/host/pty-pid-registry.js";
import { PtyHostSupervisor } from "../../features/terminal/host/pty-host-supervisor.js";
import { JobObject } from "../../runtime/process/containment/job-object.js";
import { WindowsProcessScopeFactory } from "../../runtime/process/containment/windows-process-scope.js";
import { ContainmentPolling, sharedContainmentPolling } from "../../runtime/process/containment/containment-polling.js";
import { ProtectedEnvStore } from "../../runtime/environment/protected-env-store.js";
import { ShellEnvResolver } from "../../runtime/environment/shell-env-resolver.js";
import { sharedProcessStartWorkerClient } from "../../runtime/process/process-start-worker-client.js";
import { EnvService } from "../../runtime/environment/env-service.js";
import { createEnvironmentService } from "../../runtime/environment/composition/environment-services.js";
import { UtilityCompletionService } from "../../shared/completion/utility-completion-service.js";
import { createUtilityCompletionService } from "../../shared/completion/composition/utility-completion-services.js";
import { RealGitExecutor } from "../../features/projects/git/execution/index.js";
import { createBrowserAutomation } from "../../features/browser-automation/composition/create-browser-automation.js";
import { createHandoffServices } from "../../features/handoff/composition/create-handoff-services.js";
import { createProviderAdapters, createProviderComposition } from "../../features/providers/composition/register-providers.js";
import { createProviderHostPorts, type HostTurnSink } from "../../features/providers/composition/provider-host-ports.js";
import { McodeMcpServer, McodeProviderPort } from "../../features/mcode-mcp/index.js";
import { SessionOccupancyRegistry } from "../../features/session-occupancy/session-occupancy-registry.js";
import { createProviderCatalogServices, createProviderRuntimeServices } from "../../features/providers/composition/register-provider-services.js";
import { GithubRemote, GithubRemoteLive, createPullRequestServices, createPullRequestWorkflowServices, createPullRequestLinkCallbacks } from "../../features/pull-requests/composition/register-pull-requests.js";
import type { PullRequestQueryScope } from "../../features/pull-requests/queries/pull-request-query-scope.js";
import type { PullRequestMutationScope } from "../../features/pull-requests/mutations/pull-request-mutation-scope.js";
import type { PullRequestWorkflowScope } from "../../features/pull-requests/pull-request-workflow-scope.js";
import { createSettingsService } from "../../features/settings/composition/register-settings.js";
import { runBoundary, type BoundaryRunner, startBoundary } from "@mcode/shared/effect";
import { createThreadControlValues, createThreadControlServices, createExternalThreadControlRuntime } from "../../features/thread-control/composition/register-thread-control.js";
import { McodeSessionAuthority } from "../../features/mcode-mcp/mcode-session-authority.js";
import { DesktopHtmlPreviewRenderer } from "../../features/mcode-mcp/toolkits/html-preview-renderer.js";
import { sendToClient } from "../transport/push.js";
import { createThreadStartupServices } from "../../features/thread-startup/composition/create-thread-startup-services.js";
import { TurnResumeScheduler } from "../../features/agents/recovery/turn-resume-scheduler.js";

const deferredSendToClient: typeof sendToClient = (...args) => sendToClient(...args);

/** Ready server instances shared by bootstrap and legacy test registrations. */
export interface ServerRoot {
  effectRunner: BoundaryRunner<never>;
  providerResources: typeof ProviderResources.Service;
  browserAutomation: ReturnType<typeof createBrowserAutomation>;
  ptyPidRegistry: PtyPidRegistry;
  jobObject: JobObject;
  protectedEnvStore: ProtectedEnvStore;
  shellEnvResolver: ShellEnvResolver;
  db: Awaited<ReturnType<typeof acquireServerDatabase>>["db"];
  databaseWriter: Awaited<ReturnType<typeof acquireServerDatabase>>["databaseWriter"];
  persistenceScope: Awaited<ReturnType<typeof acquireServerDatabase>>["persistenceScope"];
  storeId: Awaited<ReturnType<typeof acquireServerDatabase>>["storeId"];
  effectServices: Awaited<ReturnType<NonNullable<Parameters<typeof createServerRoot>[1]["resolveEffectServices"]>>> | undefined;
  executionMailbox: typeof ExecutionMailbox.Service;
  diagnostics: typeof ServerDiagnosticsEffects.Service;
  containmentPolling: ContainmentPolling;
  processScopes: WindowsProcessScopeFactory;
  environment: EnvService;
  canonicalWriter: CanonicalAgentWriterClient;
  ptyCleanupLedger: PtyHostCleanupLedger;
  repositories: ReturnType<typeof createServerRepositories>;
  threadControlValues: ReturnType<typeof createThreadControlValues>;
  authority: McodeSessionAuthority;
  htmlPreviewRenderer: DesktopHtmlPreviewRenderer;
  providerComposition: Awaited<ReturnType<typeof createProviderComposition>>;
  gitExecutor: RealGitExecutor;
  projects: ReturnType<typeof createServerProjects>;
  attachments: ReturnType<typeof createAttachmentServices>;
  agents: ReturnType<typeof createAgentServices>;
  startups: ReturnType<typeof createThreadStartupServices>;
  pullRequestServices: ReturnType<typeof createPullRequestServices>;
  handoff: ReturnType<typeof createHandoffServices>;
  threadLifecycle: ReturnType<typeof createThreadLifecycle>;
  branching: ReturnType<typeof createProjectBranching>;
  agentRecovery: ReturnType<typeof createAgentRecoveryServices>;
  resumeScheduler: TurnResumeScheduler;
  settingsService: SettingsService;
  memoryPressure: MemoryPressureService;
  terminals: ReturnType<typeof createServerTerminals>;
  projectEnvironment: ReturnType<typeof createProjectEnvironment>;
  threadTeardown: ReturnType<typeof createThreadTeardown>;
  threadCompletion: ReturnType<typeof createThreadCompletion>;
  projectActions: ReturnType<typeof createProjectActions>;
  deletion: ReturnType<typeof createThreadDeletionServices>;
  workspaceService: ReturnType<typeof createProjectWorkspaceLifecycle>;
  grants: ReturnType<typeof createAgentPreGrants>;
  providerCatalogs: ReturnType<typeof createProviderCatalogServices>;
  providerHost: ReturnType<typeof createProviderHostPorts>;
  adapters: ReturnType<typeof createProviderAdapters>;
  providerRuntime: ReturnType<typeof createProviderRuntimeServices>;
  utility: UtilityCompletionService;
  titles: ThreadTitleService;
  recap: ReturnType<typeof createAgentRecap>;
  turnServices: ReturnType<typeof createAgentTurnServices>;
  threadControl: ReturnType<typeof createThreadControlServices>;
  externalThreadControl: ReturnType<typeof createExternalThreadControlRuntime>;
  pullRequestCallbacks: ReturnType<typeof createPullRequestLinkCallbacks>;
  pullRequests: ReturnType<typeof createPullRequestWorkflowServices>;
  gitWorkflows: ReturnType<typeof createProjectGitWorkflows>;
  cleanupActions: ReturnType<typeof createCleanupActions>;
  admission: TurnAdmissionDispatchCoordinator;
  runtime: ReturnType<typeof createAgentRuntime>;
  agentFacade: ReturnType<typeof createAgentFacade>;
  providerTurns: HostTurnSink;
  sweep: ReturnType<typeof createNoProjectWorkspaceCleanup>;
  cleanupWorker: ReturnType<typeof createCleanupWorker>;
}

/** Build the server graph from ready feature instances and explicit bootstrap callbacks. */
export async function createServerRoot(mcodeDir: string, options: {
  terminalDataChannel?: TerminalDataChannelConfig;
  hostRuntime?: HostRuntime;
  database?: Awaited<ReturnType<typeof acquireServerDatabase>>;
  shellEnvResolver?: ShellEnvResolver;
  protectedEnvStore?: ProtectedEnvStore;
  createDatabaseWriterWorker?: () => DatabaseWriterWorker;
  effectRunner?: BoundaryRunner<never>;
  pullRequestRunner?: BoundaryRunner<PullRequestQueryScope | PullRequestMutationScope | PullRequestWorkflowScope>;
  executionMailbox?: typeof ExecutionMailbox.Service;
  agentResources?: typeof AgentResources.Service;
  agentFeatureResources?: typeof AgentFeatureResources.Service;
  providerResources?: typeof ProviderResources.Service;
  codexLifecycle?: CodexLifecyclePort;
  claudeLifecycle?: ClaudeLifecyclePort;
  acpLifecycle?: AcpLifecyclePort;
  copilotLifecycle?: CopilotLifecyclePort;
  opencodeLifecycle?: OpenCodeLifecyclePort;
  settingsService?: SettingsService;
  resolveEffectServices?: () => Promise<{
    codexLifecycle?: CodexLifecyclePort;
    claudeLifecycle?: ClaudeLifecyclePort;
    acpLifecycle?: AcpLifecyclePort;
    copilotLifecycle?: CopilotLifecyclePort;
    opencodeLifecycle?: OpenCodeLifecyclePort;
    settingsService: SettingsService;
    sessionOccupancy?: SessionOccupancyRegistry;
    memoryPressureService: MemoryPressureService;
    envService: EnvService;
    utilityCompletionService?: UtilityCompletionService;
    windowsProcessScopeFactory?: WindowsProcessScopeFactory;
    containmentPolling?: ContainmentPolling;
    actionPortMonitors?: import("effect").Scope.Scope;
    ptyHostSupervisors?: import("effect").Scope.Scope;
    diagnostics?: typeof ServerDiagnosticsEffects.Service;
    mcodeSessionAuthority: McodeSessionAuthority;
    htmlPreviewRenderer?: DesktopHtmlPreviewRenderer;
    githubRemote?: typeof GithubRemote.Service;
  }>;
  ptyHost?: PtyHostSupervisor;
  journalOptions?: Parameters<typeof createAgentServices>[0]["projections"]["journalOptions"];
  completionClock?: Parameters<typeof createThreadCompletion>[0]["clock"];
  cleanupHandleReleaseDelayMs?: number;
}, late: {
  mcodeServer: () => McodeMcpServer;
  ciWatcher: () => CiWatcherService;
  pullRequestLinks: () => PullRequestLinkFunnel;
  moves: () => Parameters<typeof createNoProjectWorkspaceCleanup>[0]["moves"];
}): Promise<ServerRoot> {
  const { hostRuntime, effectRunner, pullRequestRunner, providerResources, browserAutomation, ptyPidRegistry, jobObject, protectedEnvStore, shellEnvResolver } = createServerHost(mcodeDir, options);
  // Database
  const { db, databaseWriter, persistenceScope, storeId } = await (options.database ?? acquireServerDatabase(options.createDatabaseWriterWorker));
  const effectServices = await options.resolveEffectServices?.();
  const executionMailbox = options.executionMailbox ?? await effectRunner.run(Effect.provide(ExecutionMailbox, ExecutionMailbox.layer));
  const { diagnostics, containmentPolling, processScopes, environment } = createServerHostEffects({ hostRuntime, shellEnvResolver, protectedEnvStore }, effectServices);
  const canonicalWriter = new CanonicalAgentWriterClient(databaseWriter, persistenceScope);
  const ptyCleanupLedger = new PtyHostCleanupLedger(db, databaseWriter);

  const repositories = createServerRepositories({ db, writer: databaseWriter });
  const threadRepositories = repositories.threads;
  const providerRepositories = repositories.providers;

  const threadControlValues = createThreadControlValues({ database: db, writer: databaseWriter, runner: effectRunner });
  const { authority, htmlPreviewRenderer, settingsService, memoryPressure } = await createServerCoordinationInputs(options, effectServices, { db, databaseWriter });
  const serviceInputs = { ...effectServices, ...options };
  const providerComposition = await createProviderComposition(effectRunner, { ...effectServices, providerResources });
  // GitExecutor — registered before services that depend on it
  const gitExecutor = new RealGitExecutor();

  // Services (Singleton)
  const projects = createServerProjects({
    db, storeId, turnSnapshots: repositories.agents.snapshots,
    workspaces: repositories.projects.workspaces, threads: threadRepositories.threads,
    writer: databaseWriter, git: gitExecutor, host: hostRuntime, runner: effectRunner,
  });
  const attachments = createAttachmentServices();
  const agents: ReturnType<typeof createAgentServices> = createAgentServices({
    projections: {
      db, writer: databaseWriter, canonicalWriter, repositories: repositories.agents,
      runner: effectRunner, persistence: persistenceScope,
      journalOptions: options.journalOptions,
    },
    providerSessions: threadRepositories.providerSessions, mailbox: executionMailbox,
    diffs: repositories.turns.diffs, snapshots: projects.snapshots.snapshots, platform: hostRuntime.platform,
    threads: threadRepositories.threads, turns: repositories.turns,
    providers: providerResources.nativeRegistry, pins: projects.snapshots.pins,
    planning: repositories.planning, files: projects.files, occupancy: providerComposition.occupancy,
  }, options.agentResources, options.agentFeatureResources);
  const startups = createThreadStartupServices({ database: db, writer: databaseWriter, effectRunner });
  const pullRequestServices = createPullRequestServices({
    workspaces: repositories.projects.workspaces, hostRuntime,
    gitRepository: projects.git.repository, runner: pullRequestRunner,
    githubRemote: serviceInputs.githubRemote,
  });
  const handoff = createHandoffServices({
    threads: threadRepositories.threads, workspaces: repositories.projects.workspaces,
    gitRepository: projects.git.repository, gitWorktrees: projects.git.worktrees, effectRunner,
  });
  const threadLifecycle = createThreadLifecycle({
    threads: threadRepositories.threads,
    worktrees: projects.worktrees,
    attachments,
    handoff: handoff.storage,
    deletion: {
      teardownThread: (threadId) => deletion.teardownThread(threadId),
      deletePersistentData: (threadIds, remove) => deletion.deletePersistentData(threadIds, remove),
      notifyThreadsHidden: (threadIds) => deletion.notifyThreadsHidden(threadIds),
    },
    resumes: { unschedule: (threadId) => resumeScheduler.unschedule(threadId) },
  });
  const branching = createProjectBranching(
    threadRepositories.threads, repositories.agents.messages, threadLifecycle,
    projects.git.worktrees, handoff.storage, hostRuntime,
    repositories.agents.toolCalls, providerResources.nativeRegistry,
  );
  const agentRecovery = createAgentRecoveryServices({
    commands: [db, databaseWriter, persistenceScope],
    runtimePersistence: [threadRepositories.threads],
    recovery: [
      agents.projections.canonical, threadRepositories.threads, attachments, agents.projections.checkpoints,
      startups.repo, repositories.agents.messages, providerResources.nativeRegistry,
      repositories.agents.toolCalls, handoff.storage, agents.resources, effectRunner, persistenceScope,
    ],
    plannedRestart: [agents.projections.canonical, repositories.agents.messages, agents.resources, effectRunner, persistenceScope],
  });
  const resumeTasks = agents.resources.resumeScheduler(effectRunner, persistenceScope);
  const resumeScheduler = new TurnResumeScheduler(
    repositories.turns.resumes, agentRecovery.recovery,
    (command) => sendRecoveryAttempt(agentFacade, command),
    (event) => broadcast("thread.resumeScheduled", event),
    resumeTasks.clock, resumeTasks,
  );
  const terminals = createServerTerminals({
    database: db, writer: databaseWriter, settings: settingsService, hostRuntime,
    threads: threadRepositories.threads, workspaces: repositories.projects.workspaces,
    gitWorktrees: projects.git.worktrees, environment,
    pidRegistry: ptyPidRegistry, cleanupLedger: ptyCleanupLedger,
    dataChannel: options.terminalDataChannel,
    scope: serviceInputs.ptyHostSupervisors, host: options.ptyHost,
  });
  const projectEnvironment = createProjectEnvironment({
    host: hostRuntime,
    icons: { workspaces: repositories.projects.workspaces, gitExecutor },
    environment: {
      threads: threadRepositories.threads,
      runtimePhase: (threadId) => runtime.snapshot(threadId)?.phase,
      workspaces: repositories.projects.workspaces,
      terminalCommands: terminals.commands,
      projectActions: () => projectActions,
      attachmentStorage: attachments,
      threadStartups: startups.service,
      database: db,
      databaseWriter,
      configuration: repositories.projects.environmentConfiguration,
    },
  });
  const threadTeardown = createThreadTeardown({
    threads: threadRepositories.threads,
    // Agent construction reaches thread deletion; defer only this operation until its owner is ready.
    agents: { teardownSession: (threadId) => agentFacade.teardownSession(threadId) },
    terminals: terminals.backend,
    runner: effectRunner,
  });
  const threadCompletion = createThreadCompletion({
    threads: threadRepositories.threads,
    // Agent construction reaches completion; defer only the runtime read until its owner is ready.
    agents: { runtimeAccess: () => agentFacade.runtimeAccess() },
    approvals: agents.approvals,
    teardown: threadTeardown,
    reservations: threadControlValues.mutationReservations,
    settings: settingsService,
    clock: options.completionClock,
    cleanup: threadRepositories.cleanup,
    holds: threadControlValues.completionHolds,
    runner: effectRunner,
  });
  const projectActions = createProjectActions({
    runs: repositories.projects.actionRuns,
    environment: projectEnvironment.environment,
    threads: threadRepositories.threads,
    terminal: terminals.backend,
    now: projectEnvironment.now,
    createRunId: projectEnvironment.createRunId,
    monitors: serviceInputs.actionPortMonitors,
    runner: effectRunner,
  });
  const deletion = createThreadDeletionServices({
    threads: threadRepositories.threads,
    environment: projectEnvironment.environment,
    actions: projectActions,
    github: pullRequestServices.githubService,
    ci: { teardownThread: (threadId) => late.ciWatcher().teardownThread(threadId) },
    teardown: threadTeardown,
    watcher: { unwatchThreadWorktree: (threadId) => gitWorkflows.watcher.unwatchThreadWorktree(threadId) },
    resumes: { unschedule: (threadId) => resumeScheduler.unschedule(threadId) },
    startups: startups.service,
    workspaces: repositories.projects.workspaces,
    runner: effectRunner,
  });
  const workspaceService = createProjectWorkspaceLifecycle({
    workspaces: repositories.projects.workspaces,
    threads: threadRepositories.threads,
    writer: databaseWriter,
    attachments,
    deletion,
    git: gitExecutor,
    terminals: terminals.backend,
    mcodeDir,
    runner: effectRunner,
  });
  const grants = createAgentPreGrants(hostRuntime);

  const providerCatalogs = createProviderCatalogServices({
    settings: settingsService, envService: environment, jobObject, runtime: hostRuntime,
    resources: providerResources, runner: effectRunner, repositories: providerRepositories,
  });
  const browser = browserAutomation.sessionLease;
  const providerHost = createProviderHostPorts({
    resources: providerResources,
    effect: {
      runner: effectRunner,
      codexLifecycle: serviceInputs.codexLifecycle,
      claudeLifecycle: serviceInputs.claudeLifecycle,
      acpLifecycle: serviceInputs.acpLifecycle,
      copilotLifecycle: serviceInputs.copilotLifecycle,
      opencodeLifecycle: serviceInputs.opencodeLifecycle,
    },
    occupancy: providerComposition.occupancy, runtime: hostRuntime,
    envService: environment, jobObject, browser,
    mcode: new McodeProviderPort({
      authority,
      server: late.mcodeServer,
      isBrowserConfigured: () => browser.isConfigured(),
    }),
    grants, ingress: providerComposition.ingress,
    eventOwnership: agents.workers.providerEvents,
    turns: () => providerTurns,
  });
  const adapters: ReturnType<typeof createProviderAdapters> = createProviderAdapters({
    host: providerHost, settings: settingsService, skills: agents.skills.skills,
    attachments, catalog: providerCatalogs.codex,
    processScopes, resources: providerResources,
  });
  const providerRuntime = createProviderRuntimeServices({
    settings: settingsService, registry: providerResources.nativeRegistry, resources: providerResources,
    runner: effectRunner, repositories: providerRepositories, persistence: persistenceScope,
  });

  const utility = effectServices?.utilityCompletionService ?? createUtilityCompletionService({
    settings: settingsService, providers: providerResources.nativeRegistry,
    availability: providerRuntime.availability, runner: effectRunner,
  });
  const recap = createAgentRecap(utility, effectRunner);
  const titles = new ThreadTitleService(threadRepositories.threads, utility, providerResources.nativeRegistry, repositories.projects.workspaces, effectRunner);
  const turnServices = createAgentTurnServices({
    switches: [
      threadRepositories.threads, threadRepositories.providerSessions, repositories.agents.messages,
      repositories.agents.toolCalls, handoff.storage, providerResources.nativeRegistry,
      agentRecovery.recovery, databaseWriter, agents.progress, agents.resources, effectRunner, persistenceScope,
    ],
    background: [agents.projections.canonical, agents.featureEffects, effectRunner],
    creation: [
      threadRepositories.threads, () => threadLifecycle,
      {
        admitInitialAutomaticTurn: (...args) => admission.admitInitialAutomaticTurn(...args),
        createAttachedExistingWorktreeThread: (...args) => admission.createAttachedExistingWorktreeThread(...args),
      },
      projects.git.repository, repositories.projects.workspaces, startups.fetchDecisions,
      () => branching, () => agents.plans, () => startups.service,
      () => ({ links: late.pullRequestLinks(), targets: pullRequestServices.githubPullRequestClient }),
      titles,
      agents.resources, effectRunner,
    ],
  });

  // Late agent/provider callbacks run only after the graph is complete.
  const threadControl = createThreadControlServices({
    repositories: threadRepositories, values: threadControlValues,
    workspaces: repositories.projects.workspaces, worktrees: projects.worktreeRepository,
    gitWorktrees: projects.git.worktrees, gitRepository: projects.git.repository,
    projectWorktrees: projects.worktrees,
    // Thread control is built before the facade; these operations run after composition completes.
    agents: {
      sendMessage: (command) => agentFacade.sendMessage(command),
      stopSession: (threadId, stop) => agentFacade.stopSession(threadId, stop),
      runtimeAccess: () => agentFacade.runtimeAccess(),
    },
    settings: settingsService,
    providers: providerResources.nativeRegistry,
    models: providerRuntime.models,
    availability: providerRuntime.availability,
    resources: agents.features, messages: repositories.agents.messages,
    startups: startups.service, fetchDecisions: startups.fetchDecisions,
    environment: projectEnvironment.environment, canonical: agents.projections.canonical,
    resumes: repositories.turns.resumes, plannedRestart: agentRecovery.plannedRestart,
    approvals: agents.approvals,
    commands: agents.turnCommands, runner: effectRunner,
  });
  const externalThreadControl = createExternalThreadControlRuntime({ control: threadControl.control, pairings: threadControlValues.pairings });
  const pullRequestCallbacks = createPullRequestLinkCallbacks();
  const pullRequests = createPullRequestWorkflowServices({
    workspaces: repositories.projects.workspaces, threads: threadRepositories.threads,
    messages: repositories.agents.messages,
    gitComparison: projects.git.comparison, gitRepository: projects.git.repository,
    gitWorktrees: projects.git.worktrees, reviewGit: projects.git.reviews,
    reviewLinks: repositories.pullRequests.reviewLinks, queries: pullRequestServices.pullRequestService,
    github: pullRequestServices.githubPullRequestClient,
    agents: { sendMessage: (command) => agentFacade.sendMessage(command) },
    availability: providerRuntime.availability,
    utility: utility,
    settings: settingsService, startups: startups.service,
    runner: pullRequestRunner, callbacks: pullRequestCallbacks,
  });
  const gitWorkflows = createProjectGitWorkflows({
    workspaces: repositories.projects.workspaces, git: gitExecutor,
    repository: projects.git.repository, comparison: projects.git.comparison,
    mutationLock: projects.git.mutationLock, reviews: projects.git.reviews,
    reviewWorktrees: pullRequests.reviewWorktrees, threads: threadRepositories.threads,
    commitRequests: repositories.projects.commitRequests, completion: utility,
    models: providerRuntime.models,
    handoff: handoff.checkout,
    runner: effectRunner, ciWatcher: late.ciWatcher,
  });
  const cleanupActions = createCleanupActions(projectEnvironment.environment);
  const admission = new TurnAdmissionDispatchCoordinator(
    threadRepositories.threads, repositories.projects.workspaces, repositories.agents.messages,
    repositories.turns.reverts, projects.git.worktrees, attachments, providerResources.nativeRegistry,
    providerRuntime.availability, agents.projections.canonical, settingsService,
    agents.plans, agents.goals, projectEnvironment.environment, projects.files, hostRuntime.platform,
    providerRuntime.models, agents.workers.owner, resumeScheduler, turnServices.switches,
    threadControlValues.completionHolds, repositories.agents.toolCalls, agents.resources, effectRunner,
  );
  const runtime = createAgentRuntime(
    providerComposition.occupancy, agentRecovery.runtimePersistence, agents.files,
    admission,
    turnServices.creation, providerResources.nativeRegistry,
    memoryPressure, grants, authority,
    threadControlValues.mutationReservations, providerComposition.ingress, agents.featureEffects,
    agents.commands, agents.publicationRuntime, agents.publication, agents.diffs, agents.steeringRuntime,
    turnServices.switches, agents.workers, agents.evidence,
    projects.snapshots.snapshots, projects.snapshots.pins, agents.resources, effectRunner,
  );
  const agentFacade = createAgentFacade(runtime);
  const providerTurns: HostTurnSink = {
    open: (request) => runtime.openProviderTurn(request),
    settleBackgroundTool: async (settlement) => turnServices.background.settle(settlement),
    recordStoppedBackgroundCommands: (threadId, toolCallIds) => turnServices.background.recordStoppedCommands(threadId, toolCallIds),
  };
  const sweep = createNoProjectWorkspaceCleanup({
    workspaces: repositories.projects.workspaces, attachments, mcodeDir,
    moves: {
      cleanExpiredSources: (...args) => late.moves().cleanExpiredSources(...args),
      protectsFolder: (...args) => late.moves().protectsFolder(...args),
    },
  });
  const cleanupWorker = createCleanupWorker({
    jobs: threadRepositories.cleanup, threads: threadRepositories.threads, claude: adapters.claude,
    worktrees: projects.git.worktrees, policy: projects.cleanup, mutationLock: projects.git.mutationLock,
    workspaces: repositories.projects.workspaces, attachments, handoff: handoff.storage,
    deletion, actions: cleanupActions, delegatedChildren: threadLifecycle, host: hostRuntime,
    reservations: threadControlValues.mutationReservations,
    handleReleaseDelayMs: options.cleanupHandleReleaseDelayMs, sweep,
  });
  return {
    effectRunner, providerResources, browserAutomation, ptyPidRegistry, jobObject, protectedEnvStore,
    shellEnvResolver, db, databaseWriter, persistenceScope, storeId, effectServices, executionMailbox,
    diagnostics, containmentPolling, processScopes, environment, canonicalWriter, ptyCleanupLedger,
    repositories, threadControlValues, authority, htmlPreviewRenderer, providerComposition, gitExecutor,
    projects, attachments, agents, startups, pullRequestServices, handoff, threadLifecycle, branching,
    agentRecovery, resumeScheduler, settingsService, memoryPressure, terminals, projectEnvironment,
    threadTeardown, threadCompletion, projectActions, deletion, workspaceService, grants,
    providerCatalogs, providerHost, adapters, providerRuntime, utility, titles, recap, turnServices,
    threadControl, externalThreadControl, pullRequestCallbacks, pullRequests, gitWorkflows,
    cleanupActions, admission, runtime, agentFacade, providerTurns, sweep, cleanupWorker,
  };
}


function createServerHost(mcodeDir: string, options: Parameters<typeof createServerRoot>[1]) {
  const hostRuntime = options.hostRuntime ?? systemHostRuntime;
  const effectRunner = options.effectRunner ?? { run: runBoundary, start: startBoundary };
  const pullRequestRunner: NonNullable<typeof options.pullRequestRunner> = options.pullRequestRunner ?? {
    run: (task) => effectRunner.run(Effect.provide(task, GithubRemoteLive)),
    start: (task) => effectRunner.start(Effect.provide(task, GithubRemoteLive)),
  };
  const providerResources: typeof ProviderResources.Service = options.providerResources ?? ProviderResources.make();
  const browserAutomation = createBrowserAutomation();

  // PtyPidRegistry is registered before the boot-selected legacy Terminal path.
  const ptyPidRegistry = new PtyPidRegistry(mcodeDir);

  // JobObject — constructed once so all child processes share the same kernel job
  const jobObject = new JobObject(hostRuntime);

  const protectedEnvStore = options.protectedEnvStore ?? new ProtectedEnvStore();
  protectedEnvStore.protect("MCODE_CURSOR_ADMIN_API_KEY");
  const shellEnvResolver = options.shellEnvResolver ?? new ShellEnvResolver(hostRuntime, sharedProcessStartWorkerClient().run);

  return { hostRuntime, effectRunner, pullRequestRunner, providerResources, browserAutomation, ptyPidRegistry, jobObject, protectedEnvStore, shellEnvResolver };
}

function createServerHostEffects(inputs: Pick<ReturnType<typeof createServerHost>, "hostRuntime" | "shellEnvResolver" | "protectedEnvStore">, effectServices: ServerRoot["effectServices"]) {
  const { hostRuntime, shellEnvResolver, protectedEnvStore } = inputs;
  const diagnostics = effectServices?.diagnostics ?? {
    telemetry: launchTelemetry, recordExit: () => undefined,
    closeTelemetry: async () => { launchTelemetry.dispose(); },
  };
  const containmentPolling = effectServices?.containmentPolling ?? sharedContainmentPolling();
  const processScopes = effectServices?.windowsProcessScopeFactory ?? new WindowsProcessScopeFactory(hostRuntime);
  const environment = effectServices?.envService ?? createEnvironmentService({
    resolver: shellEnvResolver, protectedEnv: protectedEnvStore,
  });
  return { diagnostics, containmentPolling, processScopes, environment };
}

async function createServerCoordinationInputs(options: Parameters<typeof createServerRoot>[1], effectServices: ServerRoot["effectServices"], database: Pick<Awaited<ReturnType<typeof acquireServerDatabase>>, "db" | "databaseWriter">) {
  const { db, databaseWriter } = database;
  const authority = effectServices?.mcodeSessionAuthority ?? new McodeSessionAuthority();
  const htmlPreviewRenderer = effectServices?.htmlPreviewRenderer ?? new DesktopHtmlPreviewRenderer(deferredSendToClient);
  const settingsService = effectServices?.settingsService ?? options.settingsService ?? await createSettingsService();
  const memoryPressure = effectServices?.memoryPressureService ?? new MemoryPressureService(db, settingsService, databaseWriter);
  return { authority, htmlPreviewRenderer, settingsService, memoryPressure };
}
