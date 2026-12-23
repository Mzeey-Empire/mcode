import { disposeProviderReplayTransport } from "../transport/ws-router.js";
import { assertProviderReplayMutable, initializeProviderReplay, flushProviderRecording, providerReplayMode, providerApprovalRequested, bindProviderReplayStartups } from "../../features/replay/provider-replay-runtime.js";
/**
 * Mcode server entry point.
 * Starts the HTTP + WebSocket server and registers graceful shutdown handlers.
 */

import { createServerRoot } from "../composition/server-root.js";
import { ProtectedEnvStore } from "../../runtime/environment/protected-env-store.js";
import { ShellEnvResolver } from "../../runtime/environment/shell-env-resolver.js";
import { acquireServerDatabase, makeServerServices, UtilityCompletionLive } from "./server-services.js";
import { GithubRemote, GithubRemoteLive } from "../../features/pull-requests/composition/register-pull-requests.js";
import { ActionPortMonitors } from "../../features/projects/environment/action-port-monitor.js";
import { PtyHostSupervisors } from "../../features/terminal/host/pty-host-supervisor.js";
import { createStartupInterval } from "./startup-interval.js";
import { UtilityCompletionEffects } from "../../shared/completion/utility-completion-service.js";
import { EnvironmentEffects } from "../../runtime/environment/env-service.js";
import { WindowsProcessScopes } from "../../runtime/process/containment/windows-process-scope.js";
import { ContainmentPollingEffects } from "../../runtime/process/containment/containment-polling.js";
import { PullRequestWatchService } from "../../features/pull-requests/status/pull-request-watch-service.js";
import { PullRequestWakeService } from "../../features/pull-requests/status/pull-request-wake-service.js";
import { PullRequestChangePublisher } from "../../features/pull-requests/status/pull-request-changes.js";
import { launchTelemetry } from "../../runtime/diagnostics/launch-telemetry.js";
import { runStartupOrExit, startupFailureTarget } from "./startup-failure.js";
import { startGitWatchersAtStartup } from "./startup-git-watchers.js";
import { publishServerEndpoint } from "./agent-runtime-contract.js";

import { createWsServer } from "../transport/ws-server.js";
import { broadcast, onSessionChange, sendToClient, sessionCount } from "../transport/push.js";
import { PortPush } from "../transport/port-push.js";
import { resolveServerBuildStage } from "../transport/application-rpc.js";
import { appDisplayName } from "@mcode/contracts/build-stage";
import { IpcPushServer, generateIpcPath } from "../transport/ipc-push-server.js";
import { logger, getMcodeDir } from "@mcode/shared";
import { makeBoundaryRunner, runBoundary } from "@mcode/shared/effect";
import { Effect, Exit, Layer, ManagedRuntime, Scope } from "effect";
import { shutdownProviderResources } from "./provider-shutdown.js";
import { SettingsEffects } from "../../features/settings/settings-service.js";
import { McodeSessionAuthorityEffects } from "../../features/mcode-mcp/mcode-session-authority.js";
import { BrowserAutomationEffects } from "../../features/browser-automation/execution/broker.js";
import { diag } from "@mcode/shared/diagnostics";
import { describeShutdownCause, disposeServerDiagnostics, installServerDiagnostics, recordServerExitError, ServerDiagnosticsEffects, setServerDiagnosticsLifecycle, setServerDiagnosticsPhaseReader } from "../../runtime/diagnostics/server-diagnostics.js";
import { setDiagnosticsExitListenerStop } from "../../runtime/diagnostics/exit-record-writer.js";
import type { ShutdownTrigger } from "../../runtime/lifecycle/shutdown-coordinator.js";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";



import { killOrphanedServer, reapOrphanedPtys } from "../../runtime/process/orphan-cleanup.js";

// Services


import { sendRecoveryAttempt } from "../../features/agents/transport/turn-message-dispatch.js";
import { isRunningRuntime } from "../../features/agents/orchestration/agent-service-helpers.js";


import { PullRequestLinkFunnel, CiWatcherService, TurnPullRequestCompletionEffect } from "../../features/pull-requests";
import { BrowserAutomationBroker, BrowserAutomationTelemetry } from "../../features/browser-automation";
import {
  BrowserToolkit,
  McodeMcpServer,
  McodeSessionAuthority,
  createThreadControlToolkit,
  createVisualsToolkit,
} from "../../features/mcode-mcp";
import { registerStartupFix } from "../../features/startup-fix/composition/register-startup-fix.js";
import { ActionStopNoteRecorder } from "../../features/projects/environment/action-stop-note-recorder.js";



import { PlanTurnService, startAgentOrchestration } from "../../features/agents";
import { AgentResources } from "../../features/agents/composition/agent-resources.js";
import { AgentFeatureResources } from "../../features/agents/composition/agent-feature-effects.js";
import { ProviderResources, type NativeProviderRegistry } from "../../features/providers/composition/provider-resources.js";
import { createProviderBackgroundTasks } from "../../features/providers/composition/provider-background-tasks.js";
import { WorkerOwnedTurnRuntime } from "../../features/agents/execution/worker-owned-turn-runtime.js";
import { ExecutionMailbox } from "../../features/agents/execution/execution-mailbox.js";

import { TurnRevertService } from "../../features/projects/diffs/revert/turn-revert-service.js";
import { turnRevertContext } from "../../features/projects/diffs/revert/turn-revert-context.js";
import { TurnRevertStore } from "../../features/agents/turns/persistence/turn-revert-store.js";





import { CoordinatorWakeService } from "../../features/thread-control/delegation/coordinator-wake-service.js";
import { wakeTargets } from "../../features/thread-control/delegation/wake-targets.js";


















import { invalidateAttentionOnSettledTurns, notifyTasksOnSettledTurns, ThreadAttentionService } from "../../features/thread-control/attention/thread-attention-service.js";
import { threadDescendantsSource } from "../../features/thread-control/attention/thread-descendants.js";

import { ThreadAutoCompleteService } from "../../features/thread-control/lifecycle/thread-auto-complete.js";


import { createPullRequestsToolkit } from "../../features/mcode-mcp/toolkits/pull-requests-toolkit.js";
import { subscribeCommittedCanonicalEvents } from "../../features/agents/canonical/committed-canonical-events.js";
import { approvalWaitingSource } from "../../features/thread-control/attention/approval-waiting-source.js";
import { planWaitingSource } from "../../features/thread-control/attention/plan-waiting-source.js";










import { BackgroundCommandStore } from "../../features/agents/background/background-command-store.js";
import { createBackgroundToolkit } from "../../features/mcode-mcp/toolkits/background-toolkit.js";
import { DesktopHtmlPreviewRenderer, HtmlPreviewEffects } from "../../features/mcode-mcp/toolkits/html-preview-renderer.js";
import { SessionOccupancyEffects } from "../../features/session-occupancy/session-occupancy-registry.js";
import { AgentWorkloadService } from "../../features/agents/workload/agent-workload.js";
import { PlanRepo } from "../../features/agents/planning/persistence/plan-repo.js";
import { PlanService, type PlanImplementRuntime } from "../../features/agents/planning/plan-service.js";
import { PlanImplementStartupObserver } from "../../features/agents/planning/plan-implement-startup-observer.js";
import { SettleActionObserver } from "../../features/projects/environment/settle-action-observer.js";


import { ThreadMoveService } from "../../features/thread-control/lifecycle/thread-move-service.js";

import { ThreadMovePreflightService } from "../../features/thread-control/lifecycle/thread-move-preflight.js";
import { WorkspaceMoveService } from "../../features/projects/lifecycle/workspace-move-service.js";
import { WorkspaceMoveStore } from "../../features/projects/persistence/workspace-move-store.js";

import { PlanFileWriter } from "../../features/agents/planning/plan-file-writer.js";


import { TurnFileEvidenceLedger } from "../../features/agents/execution/turn-file-evidence-ledger.js";
import { bindTurnFileEvidenceLedger } from "../../features/agents/execution/turn-persisted-publication.js";
import { AcpLifecycle, ClaudeLifecycle, CodexLifecycle, CopilotLifecycle, OpenCodeLifecycle, warmCodexProviderVersion } from "@mcode/providers";
import { sharedProcessStartWorkerClient } from "../../runtime/process/process-start-worker-client.js";

import { MemoryPressureEffects } from "../../runtime/memory/memory-pressure-service.js";




import { recordRateLimitEvents } from "../../features/providers/status/provider-rate-limit-store.js";
import { recheckAfterAuthFailure } from "../../features/providers/status/provider-status-service.js";



import { seedAgentRuntimeWorkspace } from "../../runtime/startup/dev-agent-seed.js";
import { ensureReplayWorkspaceInReplayMode } from "../../features/replay/replay-workspace.js";
import { WebSocket } from "ws";
import { resolveGracePeriodMs, shouldShutdownOnIdle } from "../../runtime/lifecycle/grace-period-ms.js";
import { createGraceController } from "../../runtime/lifecycle/grace-controller.js";
import {
  createShutdownCoordinator,
  EXPLICIT_SHUTDOWN_DEADLINE_MS,
  type ShutdownCoordinator,
} from "../../runtime/lifecycle/shutdown-coordinator.js";
import { releaseServer, ServerShutdownFailed } from "./server-release.js";
import { SHUTDOWN_PERSISTENCE_START_MS } from "@mcode/shared/node/shutdown-deadlines";
import { resolveWebAutomationFlag } from "../../runtime/startup/startup-policy.js";
import { listenWithPortRetry } from "../../runtime/http/http-listener.js";
import { createReliabilityHarnessAdapter } from "../../runtime/reliability-harness/control.js";
import { ApplicationDatabaseWriter } from "../../runtime/persistence/sqlite/application-database-writer.js";



function createPlanService(writer: ApplicationDatabaseWriter, runtime: WorkerOwnedTurnRuntime,
  plans: PlanRepo, turns: PlanTurnService, implement: PlanImplementRuntime,
  lifetime: ReturnType<typeof AgentFeatureResources.Service.persistence>): PlanService {
  const files = runtime.planFiles ?? new PlanFileWriter((threadId) => plans.listByThread(threadId));
  files.bindResources(lifetime.resources, lifetime.runner);
  turns.bindPlanProjection(runtime.progress, files);
  return new PlanService(writer, runtime.progress, files, implement, lifetime.resources, lifetime.runner);
}

/** Keep remote access opt-in: MCODE_HOST overrides the loopback-only default. */
function resolveListenAddress(env: NodeJS.ProcessEnv) {
  return {
    port: parseInt(env.MCODE_PORT ?? "19400", 10),
    host: env.MCODE_HOST ?? "127.0.0.1",
  };
}

/** Start the server runtime and install its shutdown handlers. */
export async function startServer(): Promise<void> {
const backpressureInterval = createStartupInterval();
let providerBackgroundTasks: ReturnType<typeof createProviderBackgroundTasks> | undefined;
const diagnosticsScope = Scope.makeUnsafe();
const earlyDiagnostics = installServerDiagnostics();
let disposeRuntime: (() => Promise<void>) | undefined;
let startupMailbox: typeof ExecutionMailbox.Service | undefined;
let startupDatabase: Awaited<ReturnType<typeof acquireServerDatabase>> | undefined;
async function closeDiagnostics(code: number): Promise<void> {
  await disposeServerDiagnostics();
  earlyDiagnostics.recordExit(code);
  await runBoundary(Scope.close(diagnosticsScope, Exit.void));
  // Startup can fail before the layer adopts the early listeners.
  launchTelemetry.dispose();
  await earlyDiagnostics.dispose();
}
let startupCleanup: Promise<void> | undefined;
// runStartupOrExit rethrows when no startup id was given, so the outer catch can reach this a second time.
function cleanupStartup(error: unknown, code: number): Promise<void> {
  return startupCleanup ??= (async () => {
    recordServerExitError(error);
    backpressureInterval.stop();
    providerBackgroundTasks?.stop();
    try { await disposeRuntime?.(); }
    finally {
      try {
        // The mailbox outlives the server runner so accepted-output shutdown can drain it first.
        // Startup failures must explicitly close its independent worker scope too.
        try { await startupMailbox?.close(); }
        finally {
          if (startupDatabase) {
            try { startupDatabase.db.close(true); }
            finally {
              try { await startupDatabase.persistenceScope.close(); }
              finally { await startupDatabase.databaseWriter.close(); }
            }
          }
        }
      } finally { await closeDiagnostics(code); }
    }
  })();
}
try {
const startupStartedAt = performance.now();
/** Records completed startup boundaries without environment values or credentials. */
function recordStartupCheckpoint(stage: string): void {
  launchTelemetry.mark(stage);
  logger.info("Server startup checkpoint completed", {
    stage, pid: process.pid, elapsedMs: Math.round(performance.now() - startupStartedAt),
  });
}
recordStartupCheckpoint("bootstrap entered");
// process.title affects `ps`/`top`/`htop` output on Unix and the console window
// title. On Windows, Task Manager pulls the display name from the binary's
// VERSIONINFO instead — that's set at packaging time by the build-server-binary
// helper, so process.title has no effect there but is harmless to set. The
// stage suffix tells a dev or nightly server from a stable one in `ps` and the
// console window title.
process.title = appDisplayName(resolveServerBuildStage()).replace(/^Mcode/, "Mcode Server");

const { port: PREFERRED_PORT, host: HOST } = resolveListenAddress(process.env);
const MAX_PORT_ATTEMPTS = 10;
/** Path to the server lock file used for service discovery across instances. */
const LOCK_FILE_PATH = NodePath.join(getMcodeDir(), "server.lock");

/**
 * Path to the clean-shutdown breadcrumb. Written at the end of shutdown() and
 * deleted on startup. Absence at startup implies the previous process died
 * without running shutdown(): the primary diagnostic for #290-class restarts.
 */
const SHUTDOWN_MARKER_PATH = NodePath.join(getMcodeDir(), ".clean-shutdown");

/**
 * Resolve the auth token with precedence:
 * 1. MCODE_AUTH_TOKEN env var (for testing / standalone override)
 * 2. ~/.mcode/auth-secret file (stable across restarts)
 * 3. Generate new UUID and persist to file
 */
function resolveAuthToken(): string {
  const fromEnv = process.env.MCODE_AUTH_TOKEN;
  if (fromEnv) return fromEnv;

  const secretPath = NodePath.join(getMcodeDir(), "auth-secret");
  if (NodeFS.existsSync(secretPath)) {
    const token = NodeFS.readFileSync(secretPath, "utf-8").trim();
    if (token) return token;
  }

  const token = NodeCrypto.randomUUID();
  NodeFS.mkdirSync(getMcodeDir(), { recursive: true });
  NodeFS.writeFileSync(secretPath, token, { mode: 0o600 });
  return token;
}

const AUTH_TOKEN = resolveAuthToken();

/** MCODE_TERMINAL_PORT pins the terminal data socket's port; by default the OS picks one. */
function resolveTerminalDataPort(env: NodeJS.ProcessEnv): number {
  const raw = env.MCODE_TERMINAL_PORT?.trim();
  if (!raw) return 0;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("MCODE_TERMINAL_PORT must be a port number from 1 to 65535");
  }
  return port;
}
launchTelemetry.mark("auth token resolved");

/**
 * Parses MCODE_SINGLE_INSTANCE once at server boot.
 *
 * This intentionally stays server-local instead of importing the script helper:
 * server defaults differ in test/production, and the Electron server bundle must
 * not depend on repo-root dev scripts.
 */
function resolveSingleInstanceFlag(env: NodeJS.ProcessEnv): boolean {
  const raw = env.MCODE_SINGLE_INSTANCE;
  if (raw !== undefined) {
    const normalized = raw.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) return true;
    if (["0", "false", "no", "off"].includes(normalized)) return false;
    throw new Error("MCODE_SINGLE_INSTANCE must be true or false when set");
  }
  return env.NODE_ENV !== "test" && env.NODE_ENV !== "production";
}

const SINGLE_INSTANCE = resolveSingleInstanceFlag(process.env);
const WEB_AUTOMATION_ENABLED = resolveWebAutomationFlag(process.env);
const INSTANCE_TOKEN = process.env.MCODE_INSTANCE_TOKEN?.trim() || null;
const WORKTREE_IDENTITY = process.env.MCODE_WORKTREE_IDENTITY?.trim() || null;

logger.info("Single-instance dev mode resolved", {
  enabled: SINGLE_INSTANCE,
  authTokenPresent: AUTH_TOKEN.length > 0,
  instanceTokenPresent: INSTANCE_TOKEN !== null,
  worktreeIdentityPresent: WORKTREE_IDENTITY !== null,
});
launchTelemetry.mark("runtime flags resolved");

function readPreviousPid(): number | undefined {
  try {
    const lock: unknown = JSON.parse(NodeFS.readFileSync(LOCK_FILE_PATH, "utf8"));
    if (lock && typeof lock === "object" && "pid" in lock && typeof lock.pid === "number") {
      return lock.pid;
    }
  } catch {
    // A torn or absent lock cannot supply a previous pid.
  }
  return undefined;
}

/** Records an unclean previous exit, then clears a clean-shutdown marker. */
function inspectCleanShutdownMarker(): { previous: "clean" | "unclean" | "first"; previousPid?: number } {
  const clean = NodeFS.existsSync(SHUTDOWN_MARKER_PATH);
  const locked = NodeFS.existsSync(LOCK_FILE_PATH);
  const previousPid = locked ? readPreviousPid() : undefined;
  if (clean) {
    NodeFS.unlinkSync(SHUTDOWN_MARKER_PATH);
  } else if (locked) {
    logger.warn(
      "Previous server process did not shut down gracefully: no clean-shutdown marker found",
      { markerPath: SHUTDOWN_MARKER_PATH },
    );
  }
  let previous: "clean" | "unclean" | "first" = "first";
  if (clean) previous = "clean";
  else if (locked) previous = "unclean";
  return { previous, ...(previousPid === undefined ? {} : { previousPid }) };
}

const previousRun = inspectCleanShutdownMarker();
recordStartupCheckpoint("configuration resolved and shutdown marker inspected");

await initializeProviderReplay();
// Build the server root (PtyPidRegistry needs the data dir path at construction time)
const browserAutomationTelemetry = new BrowserAutomationTelemetry({
  sink: (event) => logger.info("Browser automation lifecycle", event),
});
// Acquire migrations and store identity before the first run can build dependent layers.
const { root, effectRuntime, effectRunner, resources } = await runStartupOrExit(
  async () => {
    const database = await acquireServerDatabase();
    startupDatabase = database;
    const processStartClient = sharedProcessStartWorkerClient();
    const shellEnvResolver = new ShellEnvResolver(hostRuntime, processStartClient.run);
    const protectedEnvStore = new ProtectedEnvStore();
    protectedEnvStore.protect("MCODE_CURSOR_ADMIN_API_KEY");
    const effectRuntime = ManagedRuntime.make(Layer.mergeAll(
      AgentResources.layer(),
      ExecutionMailbox.layer,
      makeServerServices({
        diagnosticsScope, processStartClient,
        database: [database.db, database.databaseWriter],
        environment: [shellEnvResolver, protectedEnvStore],
        // Provider adapters are registered after these layers; resolve only when a completion is requested.
        utilityCompletion: UtilityCompletionLive(
          { resolve: (provider): ReturnType<typeof NativeProviderRegistry.Service.resolve> => resources.providerResources.nativeRegistry.resolve(provider) },
          { assertUsable: (provider) => root.providerRuntime.availability.assertUsable(provider) },
          { run: <A>(task: Effect.Effect<A>): Promise<A> => effectRunner.run(task) },
        ),
      }),
      GithubRemoteLive,
      McodeSessionAuthority.layer,
      DesktopHtmlPreviewRenderer.layer(sendToClient),
      BrowserAutomationBroker.layer({ telemetry: browserAutomationTelemetry }),
    ));
    disposeRuntime = () => effectRuntime.dispose();
    const effectRunner = makeBoundaryRunner(effectRuntime);
    startupMailbox = await effectRunner.run(ExecutionMailbox);
    const resources = {
      database,
      executionMailbox: startupMailbox,
      agentResources: await effectRunner.run(AgentResources),
      agentFeatureResources: await effectRunner.run(AgentFeatureResources),
      providerResources: await effectRunner.run(ProviderResources),
    };
    const effectServices = await effectRunner.run(Effect.all({
      codexLifecycle: CodexLifecycle,
      claudeLifecycle: ClaudeLifecycle,
      acpLifecycle: AcpLifecycle,
      copilotLifecycle: CopilotLifecycle,
      opencodeLifecycle: OpenCodeLifecycle,
      settingsService: SettingsEffects,
      sessionOccupancy: SessionOccupancyEffects,
      memoryPressureService: MemoryPressureEffects,
      envService: EnvironmentEffects,
      utilityCompletionService: UtilityCompletionEffects,
      windowsProcessScopeFactory: WindowsProcessScopes,
      containmentPolling: ContainmentPollingEffects,
      actionPortMonitors: ActionPortMonitors,
      ptyHostSupervisors: PtyHostSupervisors,
      diagnostics: ServerDiagnosticsEffects,
      mcodeSessionAuthority: McodeSessionAuthorityEffects,
      htmlPreviewRenderer: HtmlPreviewEffects,
      githubRemote: GithubRemote,
    }));
    const root = await createServerRoot(getMcodeDir(), {
      terminalDataChannel: {
      authToken: AUTH_TOKEN,
      singleInstance: SINGLE_INSTANCE,
      instanceToken: INSTANCE_TOKEN,
      worktreeIdentity: WORKTREE_IDENTITY,
      hostname: "127.0.0.1",
      port: resolveTerminalDataPort(process.env),
      },
      database, shellEnvResolver, protectedEnvStore,
      effectRunner,
      pullRequestRunner: effectRunner,
      executionMailbox: resources.executionMailbox,
      agentResources: resources.agentResources,
      agentFeatureResources: resources.agentFeatureResources,
      providerResources: resources.providerResources,
      resolveEffectServices: async () => effectServices,
    }, {
      mcodeServer: () => mcodeMcpServer,
      ciWatcher: () => ciWatcherService,
      pullRequestLinks: () => pullRequestLinkFunnel,
      moves: () => workspaceMoveService,
    });
    const browserAutomationBroker = await effectRunner.run(BrowserAutomationEffects);
    return { root, effectRuntime, effectRunner, resources: { ...resources, ...effectServices, browserAutomationBroker } };
  },
  { ...startupFailureTarget(getMcodeDir()), onFailure: cleanupStartup },
);
// Before anything spawns, so Windows puts each child in the job when it creates it.
const { codexLifecycle, claudeLifecycle, acpLifecycle, copilotLifecycle, opencodeLifecycle } = resources;
const runtimeDiagnostics = resources.diagnostics;
root.jobObject.containCurrentProcess();
recordStartupCheckpoint("server root initialized");

const browserAutomationCredentials = root.browserAutomation.credentials;
const browserAutomationSessionLease = root.browserAutomation.sessionLease;
const browserAutomationBroker = resources.browserAutomationBroker;
const desktopHtmlPreviewRenderer = resources.htmlPreviewRenderer;
const browserToolkit = new BrowserToolkit({
  effectRunner,
  lease: browserAutomationSessionLease,
  broker: browserAutomationBroker,
});
browserAutomationCredentials.onRemoved((revocation) => {
  browserToolkit.releaseCredential(revocation.credentialId);
  browserAutomationBroker.releaseProviderSession(
    revocation.providerId,
    revocation.providerSessionId,
  );
});

// Bootstrap services
const workspaceService = root.workspaceService;
const workspaceEnvironmentService = root.projectEnvironment.environment;
const projectActionService = root.projectActions;
const threadService = root.threadLifecycle;
const agentService = root.agentFacade;
const agentWorkload = new AgentWorkloadService(agentService.runtimeAccess(), root.agents.projections.canonical,
  root.agents.workers.progress);
const stopObservingAgentWorkload = agentWorkload.observeCommittedEvents();
workspaceEnvironmentService.setAutomaticSetupDispatcher({
  dispatch: (submission) => agentService.dispatchQueuedAutomaticTurn(submission),
});
  const approvalService = root.agents.approvals;
  const planTurnService = root.agents.plans;
  const goalLifecycleService = root.agents.goals;
  const subagentRosterService = root.agents.roster;
  const threadTitleService = root.titles;
  const stopObservingSubagentRosters = subagentRosterService.observeCommittedEvents();
const turnRecoveryService = root.agentRecovery.recovery;
const turnResumeScheduler = root.resumeScheduler;
const plannedRestart = root.agentRecovery.plannedRestart;
const threadControlService = root.threadControl.control;
const delegatedTaskService = root.threadControl.delegatedTasks;
const threadLaunchService = root.threadControl.launch;
const threadStartupService = root.startups.service;
bindProviderReplayStartups(threadStartupService);
const stopObservingDelegatedRosters = subagentRosterService.bindDelegatedTasks(delegatedTaskService);
subagentRosterService.bindPendingInput(approvalService, root.repositories.threads.approvals);
const stopObservingBackgroundRosters = subagentRosterService.observeWorkload(agentWorkload);
const descendantInputChanged = (threadId: string) => {
  delegatedTaskService.childChanged(threadId);
  subagentRosterService.inputChanged(threadId);
};
threadControlService.bindApprovalTargetChanged(descendantInputChanged);
const stopObservingDelegatedStartups = threadStartupService.subscribe((startup) => delegatedTaskService.taskChanged(startup.startupId));
const stopObservingDelegatedTurns = notifyTasksOnSettledTurns(delegatedTaskService, subscribeCommittedCanonicalEvents);
const threadStartupFetchDecisions = root.startups.fetchDecisions;
const startupAgentPhaseObserver = root.startups.phaseObserver;
startupAgentPhaseObserver.start();
const externalThreadControlPairingService = root.threadControlValues.pairings;
const externalThreadControlMcpRuntime = root.externalThreadControl;
const { db, databaseWriter, persistenceScope } = resources.database;
const backgroundCommands = new BackgroundCommandStore(db, databaseWriter);
const pullRequestLinkService = root.pullRequests.links;
const mcodeMcpServer = new McodeMcpServer({
  effectRunner,
  authority: resources.mcodeSessionAuthority,
  toolkits: [
    createPullRequestsToolkit({ effectRunner, authority: resources.mcodeSessionAuthority, service: () => pullRequestLinkService }),
    browserToolkit,
    createBackgroundToolkit(backgroundCommands, async (threadId) => {
      await workerOwnedTurnRuntime.progress?.waitForSaved(threadId);
    }, effectRunner),
    createVisualsToolkit({
      effectRunner,
      authority: resources.mcodeSessionAuthority,
      preview: desktopHtmlPreviewRenderer,
      visuals: {
        acceptTurnVisual: (request) => {
          const progress = workerOwnedTurnRuntime.progress;
          if (!progress) throw new Error("Visual publication is unavailable because the turn runtime is not ready.");
          return progress.acceptTurnVisual(request);
        },
      },
    }),
    createThreadControlToolkit({
      effectRunner,
      authority: resources.mcodeSessionAuthority,
      service: {
        workspaceSearch: threadControlService.workspaceSearch.bind(threadControlService),
        worktreeList: threadControlService.worktreeList.bind(threadControlService),
        threadTargetList: threadControlService.threadTargetList.bind(threadControlService),
        threadSearch: threadControlService.threadSearch.bind(threadControlService),
        threadGet: threadControlService.threadGet.bind(threadControlService),
        threadSend: threadControlService.threadSend.bind(threadControlService),
        threadStop: threadControlService.threadStop.bind(threadControlService),
        threadWait: threadControlService.threadWait.bind(threadControlService),
        delegate: delegatedTaskService.delegate.bind(delegatedTaskService),
        launch: threadLaunchService.launch.bind(threadLaunchService),
        status: delegatedTaskService.status.bind(delegatedTaskService),
        cancel: delegatedTaskService.cancel.bind(delegatedTaskService),
      },
    }),
  ],
  logger,
});
// Providers resolve the server when they attach, which happens after bootstrap finishes.
const gitComparison = root.projects.git.comparison;
const gitRepository = root.projects.git.repository;
const gitWorktrees = root.projects.git.worktrees;
const pullRequestReviews = root.projects.git.reviews;
const githubService = root.pullRequestServices.githubService;
const pullRequestService = root.pullRequestServices.pullRequestService;
const pullRequestMutationService = root.pullRequestServices.pullRequestMutationService;
const pullRequestCandidateService = root.pullRequestServices.pullRequestCandidateService;
const reviewWorktreeService = root.pullRequests.reviewWorktrees;
const fileService = root.projects.files;
const projectIconService = root.projectEnvironment.icons;
const configService = root.providerResources.configuration;
const skillService = root.agents.skills.skills;
const codexCatalogService = root.providerCatalogs.codex;
const devinCatalogService = root.providerCatalogs.devin;
const providerCatalogService = root.providerCatalogs.catalog;
const terminalService = root.terminals.backend;
const terminalProfileService = root.terminals.profiles;
const workspaceTerminalPreferencesService = root.terminals.preferences;
const terminalDiagnosticsService = root.terminals.diagnostics;
const messageRepo = root.repositories.agents.messages;
const threadRepo = root.repositories.threads.threads;
const providerRegistry = resources.providerResources.nativeRegistry;
const sessionOccupancy = resources.sessionOccupancy;
const providerEventIngress = root.providerComposition.ingress;
const workerOwnedTurnRuntime = root.agents.workers;
const snapshotRefPins = root.projects.snapshots.pins;
const agentRuntimeCommands = root.agents.commands;

/** Sweep this store's snapshot pins, leaving threads the runtime still holds to their finalizer. */
function sweepSnapshotPins(): Promise<void> {
  return snapshotRefPins.sweep({
    isThreadLive: (threadId) => agentRuntimeCommands.runtimeSnapshots()
      .some((snapshot) => snapshot.threadId === threadId && isRunningRuntime(snapshot)),
  });
}
const cursorProvider = root.adapters.cursor;
const providerAvailability = root.providerRuntime.availability;
const toolCallRecordRepo = root.repositories.agents.toolCalls;
const thoughtSegmentRepo = root.repositories.agents.thoughts;
const hookExecutionRepo = root.repositories.agents.hooks;
const narrativeStore = root.agents.projections.narrative;
const canonicalSink = root.agents.projections.canonical;
if (workerOwnedTurnRuntime.progress) {
  const progress = workerOwnedTurnRuntime.progress;
  root.agents.questions.bindAcceptedProgress(progress);
  root.agents.roster.bindAcceptedProgress(progress);
  root.threadLifecycle.bindAcceptedProgress(progress);
  root.turnServices.background.bindAcceptedProgress(progress);
  canonicalSink.bindAcceptedSynthesizedPublications((threadId, events) =>
    progress.acceptSynthesizedPublications(threadId, events));
}
const legacyConversationMigration = root.agents.projections.migration;
const turnSnapshotRepo = root.repositories.agents.snapshots;
const snapshotService = root.projects.snapshots.snapshots;
const settingsService = resources.settingsService;
diag.configure({
  dir: NodePath.join(getMcodeDir(), "diagnostics"),
  enabled: settingsService.get().diagnostics.recording,
});
diag.emit("app.run", {}, () => ({
  pid: process.pid,
  ...previousRun,
  children: root.jobObject.killsAssignedOnExit ? "job" : "none",
}));
const GRACE_PERIOD_MS = resolveGracePeriodMs(
  settingsService.get().server.gracePeriod.seconds,
  process.env.NODE_ENV === "production",
);
const gitWatcherService = root.gitWorkflows.watcher;
const skillWatcherService = root.agents.skills.watcher;
const memoryPressureService = resources.memoryPressureService;
const taskRepo = root.repositories.agents.tasks;
const planQuestionAnswersRepo = root.repositories.planning.answers;
const planRepo = root.repositories.planning.plans;
const workspaceRepo = root.repositories.projects.workspaces; // Used only for startup watcher initialization
const threadMoveService = new ThreadMoveService(threadRepo, workspaceRepo, root.threadControlValues.mutationReservations,
  gitRepository, root.branching, root.runtime, backgroundCommands, agentWorkload,
  { checkouts: gitWorktrees, startups: threadStartupService, setup: workspaceEnvironmentService });
const enricher = root.projects.support.enricher;
const filesystemBrowser = root.projects.support.browser;
const modelCacheService = root.providerRuntime.models;
const providerUsageWarmup = root.providerRuntime.warmup;
const providerStatus = root.providerRuntime.status;
providerEventIngress.observeDelivered(recordRateLimitEvents(root.providerRuntime.rateLimits));
providerEventIngress.observeDelivered(recheckAfterAuthFailure(providerStatus));
recordStartupCheckpoint("services resolved");

await seedAgentRuntimeWorkspace({
  MCODE_AGENT_RUNTIME: process.env.MCODE_AGENT_RUNTIME,
  MCODE_AGENT_FIXTURE_REPO: process.env.MCODE_AGENT_FIXTURE_REPO,
}, {
  workspaceRepo,
});
// The Replays workspace must exist before any play so the web picker has a workspace to appear in.
await ensureReplayWorkspaceInReplayMode(providerReplayMode, { workspaceRepo });

settingsService.on("change", (next) => {
  diag.configure({ enabled: next.diagnostics.recording });
});
providerBackgroundTasks = createProviderBackgroundTasks(resources.providerResources, effectRunner, {
  settings: settingsService,
  availability: providerAvailability,
  usage: providerUsageWarmup,
  status: providerStatus,
  models: modelCacheService,
  warmVersion: async (path) => {
    if (providerReplayMode === "replay") return;
    await warmCodexProviderVersion(path, sharedProcessStartWorkerClient().run);
  },
  track: (name, task) => launchTelemetry.trackLaunchTask(name, task),
  publish: (list) => broadcast("providers.availability", list),
});

const prDraftService = root.pullRequests.drafts;
const recapService = root.recap;
const handoffStorage = root.handoff.storage;
const handoffCheckoutService = root.handoff.checkout;
const fileEvidenceLedger = new TurnFileEvidenceLedger(db, databaseWriter, snapshotService, (execution) => {
  snapshotRefPins.attention?.invalidate(execution.threadId);
  snapshotRefPins.runInBackground(() => snapshotRefPins.settleExecution(execution.threadId, execution.executionId));
}, persistenceScope, root.effectRunner);
root.runtime.bindFileEvidence(fileEvidenceLedger);
bindTurnFileEvidenceLedger(fileEvidenceLedger);
const threadAttentionService = new ThreadAttentionService(db, databaseWriter,
  [approvalWaitingSource(approvalService), planWaitingSource(db, "questions"), planWaitingSource(db, "plan")],
  threadDescendantsSource(subagentRosterService, agentWorkload, backgroundCommands),
  (attention) => broadcast("thread.attention", attention));
threadRepo.attention = threadAttentionService;
workerOwnedTurnRuntime.bindPlanPhaseChanged((threadId) => threadRepo.publishPlanPhase(threadId));
turnSnapshotRepo.attention = threadAttentionService;
snapshotRefPins.attention = threadAttentionService;
invalidateAttentionOnSettledTurns(threadAttentionService, subscribeCommittedCanonicalEvents);
const stopObservingSubagentAttention = subagentRosterService.onChanged((parentId) => threadAttentionService.invalidate(parentId));
const planPersistence = resources.agentFeatureResources.persistence(persistenceScope);
const planService = createPlanService(databaseWriter, workerOwnedTurnRuntime, planRepo, planTurnService, {
  threads: threadRepo, providers: providerRegistry, commands: root.agents.turnCommands,
  startups: threadStartupService, messages: messageRepo, threadService,
  reservations: root.threadControlValues.mutationReservations,
  grants: root.grants,
  git: gitWorktrees,
}, planPersistence);
const planImplementStartupObserver = new PlanImplementStartupObserver(planService, threadStartupService,
  planPersistence.resources, planPersistence.runner);
const settleActionObserver = new SettleActionObserver({
  subscribe: subscribeCommittedCanonicalEvents,
  threads: threadRepo,
  runningThreadIds: () => agentService.runtimeAccess().activeThreadIds(),
  isWaiting: (threadId) => threadAttentionService.get(threadId)?.waiting != null,
  environment: workspaceEnvironmentService,
  actions: projectActionService,
});
const reliabilityHarness = createReliabilityHarnessAdapter(databaseWriter);

const portPush = new PortPush();
const workspaceMoveStore = new WorkspaceMoveStore(db);
const workspaceMoveService = new WorkspaceMoveService(getMcodeDir(), {
  store: workspaceMoveStore,
  writer: databaseWriter,
  workspaces: workspaceRepo,
  threads: threadRepo,
  reservations: root.threadControlValues.mutationReservations,
  runtime: root.runtime,
  terminals: terminalService,
  git: root.gitExecutor,
  backgroundCommands,
  agentWorkload,
  platform: hostRuntime.platform,
  publishProgress: (frame) => {
    broadcast("workspace.move.progress", frame);
    portPush.send("workspace.move.progress", frame);
  },
  publishConverted: async (workspace, sharers) => {
    broadcast("workspace.orderChanged", {});
    for (const { thread, marker } of sharers) {
      broadcast("thread.movedToProject", { threadId: thread.id, thread, marker });
    }
    if (workspace.is_git_repo) {
      await gitWatcherService.retryWatch(workspace.id, workspace.path).catch((error: unknown) => {
        logger.warn("Could not watch the converted project", { workspaceId: workspace.id, error: String(error) });
      });
    }
  },
});
const stopObservingBackgroundCommands = backgroundCommands.onChanged((threadId) => {
  threadAttentionService.invalidate(threadId);
  broadcast("backgroundCommand.changed", { threadId });
  portPush.send("backgroundCommand.changed", { threadId });
});
turnResumeScheduler.onChange((event) => {
  broadcast("thread.resumeScheduled", event);
  portPush.send("thread.resumeScheduled", event);
  nudgeCoordinatorForThread(event.threadId);
});

/** IPC push server for named pipe / Unix domain socket transport. */
const ipcServer = new IpcPushServer();

/** Platform-appropriate IPC path for this server process. */
const ipcPath = generateIpcPath(process.pid, getMcodeDir(), hostRuntime.platform);

ipcServer.onConnection((port) => {
  logger.info("IPC push client connected");
  portPush.attach(port);
});

// Construct CI watcher with a combined broadcast that covers both WebSocket and IPC push
const pullRequestChanges = new PullRequestChangePublisher((change) => pullRequestService.invalidateFromWatch(change), (change) => {
  broadcast("pullRequest.changed", change);
  portPush.send("pullRequest.changed", change);
});
const ciWatcherService = new CiWatcherService(githubService, (channel, data) => {
  broadcast(channel, data);
  portPush.send(channel, data);
}, ({ threadId, prNumber, state, title, url, linkVersion }) =>
  pullRequestLinkFunnel.refresh(threadId, { number: prNumber, state, title, url }, linkVersion),
  (entries, signal) => pullRequestWatchService.poll(entries, signal), (changes) => pullRequestChanges.publishSweep(changes),
  root.effectRunner);
const pullRequestLinkFunnel = new PullRequestLinkFunnel(databaseWriter, (threadId, pullRequests) => {
  broadcast("thread.pullRequests", { threadId, pullRequests });
  portPush.send("thread.pullRequests", { threadId, pullRequests });
}, (threadId, numbers) => {
  const thread = threadRepo.findById(threadId);
  const workspace = thread ? workspaceRepo.findById(thread.workspace_id) : null;
  if (!thread || !workspace || thread.user_completed_at !== null) {
    ciWatcherService.unwatch(threadId);
    return;
  }
  ciWatcherService.setWatchSet(threadId, numbers, workspace.path, thread.pull_requests);
}, root.effectRunner);
const pullRequestWatchService = new PullRequestWatchService(root.db, databaseWriter,
  root.pullRequestServices.githubPullRequestClient, pullRequestLinkFunnel, (changes) => pullRequestChanges.publishSweep(changes));
root.pullRequestCallbacks.bind(pullRequestLinkFunnel, pullRequestWatchService);
threadRepo.pullRequests = pullRequestLinkFunnel;
root.repositories.pullRequests.reviewLinks.pullRequests = pullRequestLinkFunnel;
const gitPush = root.gitWorkflows.pushes;
const gitCommit = root.gitWorkflows.commits;
const commitMessages = root.gitWorkflows.commitMessages;
const threadDeletionTeardownService = root.deletion;
const actionStopNoteRecorder = workerOwnedTurnRuntime.progress ? new ActionStopNoteRecorder({
  database: root.db,
  actions: projectActionService, startups: threadStartupService,
  messages: messageRepo, progress: workerOwnedTurnRuntime.progress,
}) : null;
const startupFix = registerStartupFix({
  database: root.db, writer: databaseWriter,
  agentService,
  runtime: root.runtime,
  environment: workspaceEnvironmentService, deletion: threadDeletionTeardownService, threads: threadService,
  owners: {
    threads: threadRepo, startups: threadStartupService, environment: workspaceEnvironmentService,
    actions: projectActionService, messages: messageRepo, canonical: canonicalSink, commands: root.agents.turnCommands,
    cancellation: { threadStartupService, threadStartupFetchDecisions, workspaceEnvironmentService, agentService },
    runtimePhase: (threadId) => agentService.runtimeAccess().runtimeSnapshots().find((snapshot) => snapshot.threadId === threadId)?.phase,
  },
  publish: (fix) => {
    broadcast("startupFix.updated", fix);
    portPush.send("startupFix.updated", fix);
  },
});
if (workerOwnedTurnRuntime.progress) {
  threadDeletionTeardownService.bindAcceptedProgress(workerOwnedTurnRuntime.progress);
}
const stopObservingWorkloadDeletions = threadDeletionTeardownService.onPersistentDataDeleted((hidden) => agentWorkload.refreshTracked(hidden));
const cleanupWorker = root.cleanupWorker;
const threadCompletionService = root.threadCompletion;
const threadAutoCompleteService = new ThreadAutoCompleteService(
  threadRepo, threadAttentionService, threadCompletionService, pullRequestLinkFunnel, settingsService,
  {
    read: async (pr, threadId) => {
      const [owner, name] = pr.repository?.split("/") ?? [];
      if (!owner || !name) throw new Error("Closed pull request has no repository");
      const target = await root.pullRequestServices.githubPullRequestClient.getExactPullRequestTarget({
        owner, name, query: String(pr.number), states: ["open", "closed", "merged"],
        signal: AbortSignal.timeout(20_000),
      });
      if (!target) throw new Error("Closed pull request could not be read");
      if (target.state !== pr.state) {
        await pullRequestLinkFunnel.refresh(threadId, { number: pr.number, state: target.state, title: pr.title, url: pr.url }, pr.linkVersion);
      }
      return target.state;
    },
  },
  effectRunner,
);
const pullRequestCompletionEffect = new TurnPullRequestCompletionEffect(
  threadRepo,
  workspaceRepo,
  githubService,
  pullRequestLinkFunnel,
);
threadCompletionService.registerResourceOwner("ci-watcher", (threadId) =>
  ciWatcherService.teardownThread(threadId),
);
// A completed thread must not reopen when a resume scheduled before completion fires.
threadCompletionService.registerResourceOwner("turn-resume", (threadId) =>
  turnResumeScheduler.unschedule(threadId),
);
threadCompletionService.registerResourceOwner("workspace-environment", async (threadId) => {
  const release = workspaceEnvironmentService.beginThreadDeletion(threadId);
  try {
    await workspaceEnvironmentService.cancelSetupForThread(threadId);
    return release;
  } catch (error) {
    release();
    throw error;
  }
});
threadCompletionService.registerResourceOwner("project-actions", async (threadId) => {
  const release = await projectActionService.beginThreadTeardown(threadId);
  try {
    await projectActionService.stopForThread(threadId);
    return release;
  } catch (error) {
    release();
    throw error;
  }
});
projectActionService.onUpdate((update) => {
  broadcast("workspace.environment.action.updated", update);
  portPush.send("workspace.environment.action.updated", update);
});
threadCompletionService.onDeadlineChanges((threads) => {
  for (const thread of threads) {
    const payload = { thread };
    broadcast("thread.lifecycleChanged", payload);
    portPush.send("thread.lifecycleChanged", payload);
  }
});
threadCompletionService.start();
threadAutoCompleteService.start();
gitWatcherService.setThreadCheckoutChangedListener((threadId) => {
  ciWatcherService.unwatch(threadId);
});

/** Reconciles incomplete turns and reports any execution interrupted at boot. */
async function recoverTurnsAtStartup(): Promise<void> {
  const startupRecovery = await turnRecoveryService.reconcileOnStartup();
  if (startupRecovery.interrupted.length > 0) {
    logger.info("Interrupted unproved executions during startup recovery", {
      count: startupRecovery.interrupted.length,
    });
  }
}

/** Stops background tool calls whose provider process ended with the previous server. */
async function settleOrphanedBackgroundToolsAtStartup(): Promise<void> {
  if (!workerOwnedTurnRuntime.progress) return;
  const settled = await root.turnServices.background
    .settleOrphansAtStartup(backgroundCommands, (threadId) => plannedRestart.hasPendingWake(threadId));
  if (settled.length > 0) logger.info("Stopped orphaned background tool calls during startup recovery", { count: settled.length });
}

/** Marks startup records interrupted because no process survives server restart. */
async function interruptThreadStartupsAtStartup(): Promise<void> {
  const interrupted = await threadStartupService.interruptNonterminalOnStartup();
  if (interrupted.length > 0) {
    logger.info("Interrupted incomplete thread startups during server startup", {
      count: interrupted.length,
    });
  }
}

providerBackgroundTasks.start();

/** Removes expired turn snapshots before accepting new work. */
async function removeExpiredSnapshots(): Promise<void> {
  const maxAge = parseInt(process.env.SNAPSHOT_MAX_AGE_DAYS ?? "30", 10);
  const removed = await turnSnapshotRepo.deleteExpired(maxAge);
  if (removed > 0) logger.info(`Cleaned up ${removed} expired turn snapshots`);
}

await removeExpiredSnapshots();
const turnRevertStore = new TurnRevertStore(db);
const turnRevertService = new TurnRevertService({
  effectRunner,
  snapshots: snapshotService, ranges: root.projects.snapshots.ranges, store: turnRevertStore,
  writer: databaseWriter, lock: root.projects.git.mutationLock, storeId: root.storeId,
  ...turnRevertContext(db, { turnSnapshotRepo, turnSnapshotRanges: root.projects.snapshots.ranges,
    snapshotService, threadService, workspaceService, gitWorktrees, sweepSnapshotPins },
  () => agentRuntimeCommands.runtimeSnapshots()),
  publish: ({ revert, receipt }) => {
    broadcast("turn.reverted", { threadId: revert.threadId, revert, receipt });
    broadcast("turn.diffChanged", { threadId: revert.threadId });
  },
});
await turnRevertService.recoverUnfinished();

/** Settles commit requests a previous process left prepared, then drops expired ones, before RPCs arrive. */
async function settleCommitRequests(): Promise<void> {
  await gitCommit.reconcileAllPrepared();
  const removed = await gitCommit.deleteExpired();
  if (removed > 0) logger.info(`Cleaned up ${removed} expired commit requests`);
}

await settleCommitRequests();

const turnSteers = root.agents.steering;
const steerRuntime = root.agents.steeringRuntime;
const coordinatorWake = new CoordinatorWakeService({
  effectRunner,
  pullRequests: new PullRequestWakeService(root.db, databaseWriter, pullRequestLinkFunnel),
  tasks: delegatedTaskService, threads: threadRepo, canonical: canonicalSink, messages: messageRepo,
  steers: root.repositories.turns.steers, steer: turnSteers, plannedRestart,
  runtime: { runningTurn: (threadId) => steerRuntime.runningTurn(threadId),
    isActive: (threadId) => agentService.runtimeAccess().activeThreadIds().includes(threadId),
    sendMessage: (command) => agentService.sendMessage(command) },
});
let coordinatorWakeReady = false;

function nudgeCoordinatorForThread(threadId: string): void {
  if (!coordinatorWakeReady) return;
  const thread = threadRepo.findById(threadId);
  if (thread) for (const target of wakeTargets(thread)) coordinatorWake.nudge(target);
}

const wakeObservationScope = Scope.makeUnsafe();
const wakeTurnBoundaries = new Set(["turn.started", "turn.completed", "turn.errored", "turn.cancelled", "turn.interrupted"]);
effectRunner.start(Effect.acquireRelease(Effect.sync(() => [
  delegatedTaskService.onRosterChanged((coordinatorId) => {
    if (coordinatorWakeReady) coordinatorWake.nudge(coordinatorId);
  }),
  pullRequestLinkFunnel.onChanged((threadId) => {
    if (coordinatorWakeReady) coordinatorWake.nudge(threadId);
  }),
  subscribeCommittedCanonicalEvents((events) => {
    for (const event of events) {
      if (wakeTurnBoundaries.has(event.payload.type)) nudgeCoordinatorForThread(event.routing.threadId);
    }
  }),
  agentService.onRuntimeReleased(nudgeCoordinatorForThread),
  // A wake held behind a pending restart continuation is delivered once that continuation starts or is dropped.
  plannedRestart.onReleased(nudgeCoordinatorForThread),
  // A failed continuation can leave no failed turn behind, so its notice refreshes attention itself.
  plannedRestart.onNoticeWritten((threadId) => threadAttentionService.invalidate(threadId)),
]), (subscriptions) => Effect.sync(() => {
  for (const unsubscribe of subscriptions) unsubscribe();
})).pipe(Scope.provide(wakeObservationScope)));

/** No steer call survives a restart, so pending steers are held as uncertain before RPCs arrive. */
async function reconcileSteers(): Promise<void> {
  const { unknown, deleted } = await turnSteers.reconcileAtStartup();
  if (unknown > 0) logger.info(`Held ${unknown} steers whose delivery is unknown`);
  if (deleted > 0) logger.info(`Cleaned up ${deleted} settled steers`);
}

await reconcileSteers();
root.attachments.removeExpiredDraftImages();

/** Starts workspace and worktree Git watchers, then repairs stale Git flags. */
async function initializeWorkspaceWatchers(): Promise<ReturnType<typeof workspaceRepo.listAll>> {
  const allWorkspaces = workspaceRepo.listAll();
  await startGitWatchersAtStartup(allWorkspaces, {
    gitWatcherService,
    listThreads: (workspaceId) => threadService.list(workspaceId),
    warn: (message, context) => logger.warn(message, context),
  });
  for (const workspace of allWorkspaces) {
    if (workspace.kind === "no_project") continue;
    if (!workspace.is_git_repo && NodeFS.existsSync(NodePath.join(workspace.path, ".git"))) {
      await workspaceRepo.setIsGitRepo(workspace.id, true);
      logger.info("Corrected stale is_git_repo=false at startup", { workspaceId: workspace.id, path: workspace.path });
    }
  }
  return allWorkspaces;
}

const allWorkspaces = await initializeWorkspaceWatchers();

// Begin watching the user's Claude skills/commands/plugins directories so the
// skill registry stays current without a server restart.
await skillWatcherService.start();
skillWatcherService.registerDebouncedInvalidateListener(() => {
  cursorProvider.onSkillRegistryDebouncedInvalidation();
});

/** Seeds CI watching from threads that still have open pull requests. */
function seedCiWatcher(allWorkspaces: ReturnType<typeof workspaceRepo.listAll>): void {
  const workspacePaths = new Map(allWorkspaces.map((ws) => [ws.id, ws.path]));
  const allThreads = threadRepo.listAll().filter((thread) => thread.user_completed_at === null);
  launchTelemetry.trackLaunchTask("CI watcher seed", ciWatcherService.seed(
    allThreads,
    workspacePaths,
    (threadId) => allThreads.find((t) => t.id === threadId)?.workspace_id ?? null,
  )).catch((err) => {
    logger.warn("CiWatcher seed failed", { error: String(err) });
  });
}

seedCiWatcher(allWorkspaces);

/** Registers provider events that persist native plan output. */
function registerProviderPlanListeners(): void {
  planTurnService.bindNativeQuestions(event => canonicalSink.recordSynthesizedPublications(event.threadId, [event]));
  for (const provider of providerRegistry.resolveAll()) {
    resources.providerResources.subscribe(effectRunner, () => provider.on("plan_captured", (data) => {
      planTurnService.handlePlanCaptured(data);
    }));
  }
}

registerProviderPlanListeners();

providerCatalogService.onChanged((change) => {
  broadcast("provider.catalogChanged", change);
  portPush.send("provider.catalogChanged", change);
});
codexCatalogService.onSkillsChanged((cwd) => {
  providerCatalogService.refreshKnownContexts("codex", cwd);
});

// Create and start HTTP + WS server
agentService.bindThreadMutationGuard(assertProviderReplayMutable);
const { httpServer, wss, stopAdmissionAndDrain, close: closeTransport } = createWsServer({
  threadAttentionService,
  backgroundCommands,
  stopBackgroundCommand: (threadId, toolCallId) => {
    const providerId = threadRepo.findById(threadId)?.provider;
    const provider = providerId && sessionOccupancy.stamp({ threadId, providerId })
      ? providerRegistry.resolveAll().find(({ id }) => id === providerId) : undefined;
    return root.turnServices.background
      .stopCommand(backgroundCommands, threadId, toolCallId, provider?.stopBackgroundTask?.bind(provider));
  },
  workerQueueDepth: () => workerOwnedTurnRuntime.scheduler.depth(),
  runtime: hostRuntime,
  workspaceService,
  workspaceEnvironmentService,
  projectActionService,
  threadService,
  agentService,
  agentWorkload,
  approvalService,
  planTurnService,
  goalLifecycleService,
  threadTitleService,
  subagentRosterService,
  turnRecoveryService,
  turnResumeScheduler,
  threadControlService,
  threadStartupService,
  threadStartupFetchDecisions,
  startupFixService: startupFix.service,
  externalThreadControlPairingService,
  externalThreadControlMcpRuntime,
  gitComparison,
  gitRepository,
  gitWorktrees,
  gitPush,
  gitCommit,
  commitMessages,
  pullRequestReviews,
  githubService,
  pullRequestService,
  pullRequestLinkFunnel,
  pullRequestLinkService,
  pullRequestMutationService,
  pullRequestCandidateService,
  reviewWorktreeService,
  fileService,
  projectIconService,
  configService,
  skillService,
  codexCatalogService,
  devinCatalogService,
  providerCatalogService,
  terminalService,
  terminalProfileService,
  workspaceTerminalPreferencesService,
  terminalDiagnosticsService,
  messageRepo,
  toolCallRecordRepo,
  thoughtSegmentRepo,
  hookExecutionRepo,
  narrativeStore,
  canonicalSink,
  canonicalProgress: workerOwnedTurnRuntime.progress,
  turnSteers,
  turnSnapshotRepo,
  sweepSnapshotPins,
  turnRevertStore,
  turnRevertService,
  turnDiffs: root.agents.diffs,
  turnSnapshotRanges: root.projects.snapshots.ranges,
  snapshotService,
  settingsService,
  effectRunner,
  gitWatcherService,
  memoryPressureService,
  taskRepo,
  planQuestionAnswersRepo,
  planService,
  providerRegistry,
  nativeProviderRegistry: providerRegistry,
  providerAvailability,
  providerStatus,
  modelCacheService,
  prDraftService,
  ciWatcherService,
  threadRepo,
  attachmentService: root.attachments,
  workspaceRepo,
  enricher,
  filesystemBrowser,
  recapService,
  handoffStorage,
  handoffCheckoutService,
  threadDeletionTeardownService,
  threadCompletionService,
  threadMoveService,
  threadMovePreflightService: new ThreadMovePreflightService(threadRepo, workspaceRepo, workspaceMoveStore),
  workspaceMoveService,
  browserAutomationBroker,
  desktopHtmlPreviewRenderer,
  mcodeMcpServer,
  reliabilityHarness,
  authToken: AUTH_TOKEN,
  singleInstance: SINGLE_INSTANCE,
  instanceToken: INSTANCE_TOKEN,
  worktreeIdentity: WORKTREE_IDENTITY,
  resolveBrowserAutomationHostAuthorization: () => ({
    desktopInstanceId: NodeCrypto.randomUUID(),
    worktreeIdentity: WORKTREE_IDENTITY ?? "shared-server",
    allowedWorkspaceIds: workspaceService.list().map((workspace) => workspace.id),
    allowWebRuntime: WEB_AUTOMATION_ENABLED,
  }),
  shutdown: requestShutdown,
});

setDiagnosticsExitListenerStop(() => {
  // One failed step must not leave the later listeners open; the final listening check decides.
  const failures: string[] = [];
  const attempt = (step: () => void) => {
    try {
      step();
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  };
  for (const client of wss.clients) attempt(() => client.terminate());
  attempt(() => httpServer.closeAllConnections());
  attempt(() => {
    if (httpServer.listening) httpServer.close();
  });
  attempt(() => ipcServer.stopForExit());
  if (httpServer.listening || ipcServer.isListening) {
    throw new Error(["Request listeners remained active at the diagnostics exit boundary", ...failures].join("; "));
  }
});

/**
 * Attempt to bind to the preferred port, incrementing on EADDRINUSE.
 * Logs the actual port so the client can discover it.
 */
function listen(port: number): void {
  listenWithPortRetry(httpServer, {
    host: HOST,
    port,
    maxAttempts: MAX_PORT_ATTEMPTS,
    onRetry: (occupiedPort, nextPort) => {
      logger.warn(`Port ${occupiedPort} in use, trying ${nextPort}`);
    },
    onFailure: (failedPort, err) => {
      logger.error(`Failed to bind to port ${failedPort}`, {
        error: String(err),
      });
      void cleanupStartup(err, 1).finally(() => process.exit(1));
    },
    onListening: (listeningPort) => {
      setServerDiagnosticsLifecycle("serving");
      launchTelemetry.listen();
      externalThreadControlMcpRuntime.setPort(listeningPort);
      logger.info(`Mcode server started on ${HOST}:${listeningPort}`);
      recordStartupCheckpoint("HTTP listener opened");
      startPlannedRestartContinuations();

      const browserMcpHost = HOST === "::1" ? "[::1]" : "127.0.0.1";
      mcodeMcpServer.setPort(listeningPort, browserMcpHost);
      browserAutomationSessionLease.configure({
        worktreeIdentity: WORKTREE_IDENTITY ?? "shared-server",
      });

      const { lockError, contractError } = publishServerEndpoint({
        lockPath: LOCK_FILE_PATH,
        contractPath: process.env.MCODE_AGENT_RUNTIME_CONTRACT,
        port: listeningPort,
        authToken: AUTH_TOKEN,
        singleInstance: SINGLE_INSTANCE,
        pid: process.pid,
        version: process.env.MCODE_VERSION ?? "0.0.0",
        ipcPath,
      });
      if (lockError === null) {
        logger.info("Server lock file written", { path: LOCK_FILE_PATH });
      } else {
        logger.warn("Failed to write server lock file", { error: lockError });
      }
      if (contractError !== null) {
        logger.warn("Failed to publish agent runtime endpoint", { error: contractError });
      }
    },
  });
}

/**
 * Continuations start once the HTTP listener has bound, because binding is the last startup step that exits the
 * process on failure. A continuation admitted and released before such an exit would be lost.
 */
function startPlannedRestartContinuations(): void {
  void launchTelemetry.trackLaunchTask("planned restart resume", plannedRestart.continueAtStartup(
    (command) => sendRecoveryAttempt(agentService, command),
  )).catch((error: unknown) => logger.error("Planned restart recovery failed", { error: String(error) }));
}

/**
 * Grace-period controller instance. Created in startServerAndSubscribe so it
 * can close over the resolved services, and disposed in shutdown so a pending
 * timer does not fire after an externally-triggered shutdown.
 */
let graceController: ReturnType<typeof createGraceController> | null = null;
let stopObservingSessions: (() => void) | null = null;

/** Start HTTP server and subscribe to session changes for grace period shutdown. */
function startServerAndSubscribe(): void {
  listen(PREFERRED_PORT);

  // Idle terminals must not retain a server after every client disconnects.
  const isBusy = () => agentWorkload.count() > 0;

  graceController = createGraceController({
    graceMs: GRACE_PERIOD_MS,
    // Agent runtimes have an owning supervisor. Browser disconnects during
    // reloads or inspection must not terminate the whole worktree runtime.
    shutdownOnIdle: shouldShutdownOnIdle(process.env),
    sessionCount,
    isBusy,
    shutdown: () => requestShutdown({ trigger: "idle" }),
    logger,
  });

  // Subscribe to session changes after the server starts so the grace period
  // only activates once the server is ready to accept connections.
  stopObservingSessions = onSessionChange((count) => {
    graceController?.handleSessionChange(count);
  });
}

// Kill any orphaned server from a previous unclean shutdown before binding
// the new IPC socket and HTTP port, so zombie SDK subprocesses are stopped
// before the new server accepts work.
killOrphanedServer({ lockFilePath: LOCK_FILE_PATH, logger, platform: hostRuntime.platform });

// Reap any PTY processes left alive from a previous crash. Runs after
// killOrphanedServer so the server process tree is clean before we inspect PTY PIDs.
const pidRegistry = root.ptyPidRegistry;
await reapOrphanedPtys(pidRegistry, logger, { platform: hostRuntime.platform });
recordStartupCheckpoint("orphan cleanup completed");

async function bootstrapServer(): Promise<void> {
  try {
    const legacyResult = await legacyConversationMigration.runToCompletion();
    if (legacyResult.migratedMessages > 0 || legacyResult.ambiguousMessages > 0) {
      logger.info("Legacy parent conversation migration completed", {
        migratedMessages: legacyResult.migratedMessages,
        ambiguousMessages: legacyResult.ambiguousMessages,
      });
    }
    await canonicalSink.materializeConversationDisplay();
    recordStartupCheckpoint("conversation display materialization completed");

    await workspaceMoveService.recoverAtStartup();
    await threadMoveService.recoverInterruptedMoves();
    await interruptThreadStartupsAtStartup();
    await projectActionService.recoverStaleRuns();
    cleanupWorker.start(process.env.MCODE_AGENT_RUNTIME === "1"
      ? process.env.MCODE_AGENT_FIXTURE_REPO?.trim()
      : undefined);
    recordStartupCheckpoint("stale startup work recovery completed");

    await workerOwnedTurnRuntime.whenReady();
    recordStartupCheckpoint("execution workers ready");

    // Provider work must start only after every client-visible history route has
    // one durable display representation.
    approvalService.start({
      stopSession: (threadId, stop) => agentService.stopSession(threadId, stop),
      publishApprovalRequest: (request) => {
        broadcast("approval.requested", request);
        threadAttentionService.invalidate(request.threadId);
        nudgeCoordinatorForThread(request.threadId);
        descendantInputChanged(request.threadId);
        portPush.send("approval.requested", request);
        providerApprovalRequested(request);
      },
      publishApprovalResolved: (payload) => {
        broadcast("approval.resolved", payload);
        threadAttentionService.invalidate(payload.threadId);
        nudgeCoordinatorForThread(payload.threadId);
        descendantInputChanged(payload.threadId);
        portPush.send("approval.resolved", payload);
      },
    }, threadControlService);
    startAgentOrchestration({
      runtime: root.agents.publicationRuntime,
      publicationRegistry: root.agents.publication,
      threadRepo,
      pullRequestCompletionEffect,
      publishThreadStatus: (status) => {
        broadcast("thread.status", status);
        portPush.send("thread.status", status);
      },
    });
    await recoverTurnsAtStartup();
    // List this stop's work before recovery can admit new turns, and save wakes before settlement erases held calls.
    await plannedRestart.load(canonicalSink.listHeldBackgroundToolCalls());
    launchTelemetry.mark("turn reconciliation");
    await fileEvidenceLedger.resolveAbandoned(undefined, "restarted");
    launchTelemetry.mark("abandoned evidence resolved");
    await planTurnService.recoverNativeQuestions();
    launchTelemetry.mark("native questions recovered");
    await planService.recoverInterrupted();
    launchTelemetry.mark("interrupted plans recovered");
    planImplementStartupObserver.start();
    settleActionObserver.start();
    recordStartupCheckpoint("turn recovery completed");
    await settleOrphanedBackgroundToolsAtStartup();
    recordStartupCheckpoint("orphaned background tools settled");
    await turnResumeScheduler.start();
    launchTelemetry.mark("resume scheduler started");
    coordinatorWakeReady = true;
    await coordinatorWake.recoverAtStartup();
    await startupFix.service.reconcileAtStartup();
    launchTelemetry.mark("coordinator wake recovered");
    // Pin settlement does git work, which must not delay startup.
    snapshotRefPins.runInBackground(() => launchTelemetry.trackLaunchTask("snapshot pin sweep", sweepSnapshotPins()));
    await threadControlService.recoverApprovals();
    recordStartupCheckpoint("approval recovery completed");
    await externalThreadControlMcpRuntime.reconcileOnStartup();
    recordStartupCheckpoint("external thread control reconciled");
    await workspaceEnvironmentService.reconcileAutomaticSetup();
    recordStartupCheckpoint("automatic workspace setup reconciled");
  } catch (err) {
    logger.error("Startup recovery failed; server startup stopped", {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  }

  try {
    await ipcServer.listen(ipcPath);
    recordStartupCheckpoint("IPC listener opened");
  } catch (err) {
    logger.error("IPC server failed to start, fell back to WebSocket-only push", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  startServerAndSubscribe();
}

await bootstrapServer();

/**
 * Gracefully shut down all services, close WebSocket connections,
 * and stop the HTTP server before exiting the process.
 * Awaits server close handshakes so in-flight connections drain cleanly.
 */
async function shutdown(): Promise<void> {
  const backgroundTools = root.turnServices.background;
  let drained: Promise<void>;
  await runBoundary(releaseServer({
    beginShutdown: async (captureCleanupFailure) => {
      setServerDiagnosticsLifecycle("shutdown");
      logger.info("Shutdown initiated");
      coordinatorWakeReady = false;
      await effectRunner.run(Scope.close(wakeObservationScope, Exit.void));
      // A provider that exits from here on was stopped by this shutdown, so its turn must resume, not count as a crash.
      agentService.beginShutdown();
      backgroundTools.beginShutdown();
      plannedRestart.beginShutdown();
      await captureCleanupFailure(() => plannedRestart.record());
      // Admission is closed, so a scheduled resume that came due now would be refused; the next start fires it.
      turnResumeScheduler.beginShutdown();
      terminalService.stopInputAdmission();
      disposeProviderReplayTransport();
      drained = stopAdmissionAndDrain();
      await coordinatorWake.dispose();

      // Disarm the grace-period controller so its timer does not fire after
      // an externally-triggered shutdown (e.g. SIGTERM).
      graceController?.dispose();
      graceController = null;
      stopObservingSessions?.();
      stopObservingSessions = null;
    },
    drainAdmittedTransport: async () => {
      await drained;
      await turnResumeScheduler.shutdown();
    },
    detachMessageTransport: () => portPush.detach(),
    closeIpcPushServer: () => ipcServer.close(),
    closeExternalThreadControl: () => externalThreadControlMcpRuntime.close(),
    closeMcodeMcpServer: async () => {
      await mcodeMcpServer.close();
      resources.mcodeSessionAuthority.shutdown();

      removeIpcSocket(ipcPath, hostRuntime.platform);
    },
    stopAgentSessions: async (captureCleanupFailure) => {
      await threadAutoCompleteService.dispose();
      await captureCleanupFailure(() => agentService.stopAll());
    },
    drainProviderCatalogs: async (captureCleanupFailure) => {
      await captureCleanupFailure(() => modelCacheService.close());
      await captureCleanupFailure(() => providerCatalogService.close());
    },
    shutdownProviders: async (captureCleanupFailure) => {
      providerBackgroundTasks?.stop();
      await shutdownProviderResources({
        providers: providerRegistry,
        runner: effectRunner,
        codexLifecycle,
        claudeLifecycle,
        acpLifecycle,
        copilotLifecycle,
        opencodeLifecycle,
        ingress: providerEventIngress,
        setPhase: (phase) => shutdownCoordinator.setPhase(phase),
        captureCleanupFailure,
      });
    },
    saveStoppedBackgroundCommands: async (captureCleanupFailure) => {
      await captureCleanupFailure(() => backgroundTools.noteStoppedCommandsAtShutdown(backgroundCommands));
      browserAutomationBroker.shutdown();
      browserAutomationSessionLease.shutdown();
    },
    // Project command sessions depend on Terminal, so they must finish first.
    shutdownProjectCommands: async (captureCleanupFailure) => {
      await captureCleanupFailure(() => settleActionObserver.stop());
      await captureCleanupFailure(() => projectActionService.dispose());
      await captureCleanupFailure(() => workspaceEnvironmentService.dispose());
    },
    shutdownTerminal: async (captureCleanupFailure) => {
      terminalService.setGracefulKill(true);
      await captureCleanupFailure(() => terminalService.shutdown());
    },
    stopWatchers: async (captureCleanupFailure) => {
      await captureCleanupFailure(() => gitWatcherService.dispose());
      await captureCleanupFailure(() => skillWatcherService.stopAll());
      await captureCleanupFailure(() => memoryPressureService.dispose());
    },
    shutdownCleanupWorker: async (captureCleanupFailure) => {
      await captureCleanupFailure(() => cleanupWorker.shutdown());
      await captureCleanupFailure(() => threadCompletionService.shutdown());
    },
    shutdownCiWatcher: async (captureCleanupFailure) => {
      await captureCleanupFailure(() => ciWatcherService.dispose());
      await captureCleanupFailure(() => pullRequestLinkFunnel.dispose());
    },
    drainSnapshotPinsAndTurnStatus: async (captureCleanupFailure) => {
      // These unbounded saves stay in the service phase so they cannot spend the accepted-output window.
      await captureCleanupFailure(() => snapshotRefPins.drain());
      await captureCleanupFailure(() => root.agents.publication.drain());
    },
    disposeRuntime: (captureCleanupFailure) => captureCleanupFailure(() => effectRuntime.dispose()),
    writeAcceptedTurnOutput: async (captureCleanupFailure, saveAttemptsUntil) => {
      backgroundTools.stopWaitingForProgress();
      await captureCleanupFailure(() => workerOwnedTurnRuntime.close({ attemptsUntil: saveAttemptsUntil }));
      logUnsavedTurnOutput("Shutdown stopped retrying before every accepted save was written");
      // After a service overrun the cancellations above can save without the service phase reaching its note.
      await captureCleanupFailure(() => backgroundTools.noteStoppedCommandsAtShutdown(backgroundCommands));
    },
    stopPostTurnObservers: async (captureCleanupFailure) => {
      // Turns are drained, so no further turn facts arrive; finish startup writes before the writer closes.
      await captureCleanupFailure(() => startupAgentPhaseObserver.stop());
      await captureCleanupFailure(() => actionStopNoteRecorder?.stop());
      await captureCleanupFailure(() => startupFix.stop());
      await captureCleanupFailure(() => planImplementStartupObserver.stop());
      stopObservingSubagentRosters();
      await captureCleanupFailure(() => subagentRosterService.release());
      stopObservingAgentWorkload();
      stopObservingWorkloadDeletions();
      stopObservingDelegatedRosters();
      stopObservingDelegatedStartups();
      stopObservingDelegatedTurns();
      await captureCleanupFailure(() => delegatedTaskService.dispose());
      stopObservingBackgroundRosters();
      stopObservingSubagentAttention();
      stopObservingBackgroundCommands();
      await captureCleanupFailure(() => threadDeletionTeardownService.stopListeners());
      await captureCleanupFailure(() => threadStartupService.stopListeners());
      fileEvidenceLedger.close();
    },
    closePersistenceScope: (captureCleanupFailure) => captureCleanupFailure(() => persistenceScope.close()),
    closeDatabaseWriter: (captureCleanupFailure) => captureCleanupFailure(() => databaseWriter.close()),
    stopTransportPush: () => {
      backpressureInterval.stop();
      closeWebSocketClients(wss.clients);
    },
    closeTransports: async (captureCleanupFailure) => {
      launchTelemetry.endNow();
      await captureCleanupFailure(closeTransport);
      await captureCleanupFailure(runtimeDiagnostics.closeTelemetry);
    },
    closeDatabase: (captureCleanupFailure) => captureCleanupFailure(() => db.close()),
  }, {
    setPhase: (phase) => shutdownCoordinator.setPhase(phase),
    getPhase: () => shutdownCoordinator.getPhase(),
    onServicesOverrun: () => logger.error("Shutdown phase overran; saving turn output before the watchdog", {
      phase: shutdownCoordinator.getPhase(), persistenceStartMs: SHUTDOWN_PERSISTENCE_START_MS,
    }),
  }).pipe(Effect.orDie));

  // 12. Write clean-shutdown breadcrumb BEFORE removing the lock file. If the
  // marker write fails, the lock file stays put so the next startup still
  // detects an unclean exit (missing marker + present lock = warn).
  try {
    shutdownCoordinator.setPhase("write clean-shutdown marker");
    NodeFS.writeFileSync(SHUTDOWN_MARKER_PATH, String(Date.now()), {
      mode: 0o600,
      encoding: "utf-8",
    });
  } catch (err) {
    logger.warn("Could not write clean-shutdown marker", {
      markerPath: SHUTDOWN_MARKER_PATH,
      error: err instanceof Error ? err.message : String(err),
      code: (err as NodeJS.ErrnoException)?.code,
    });
  }

  // 13. Remove server lock file
  shutdownCoordinator.setPhase("remove server lock");
  try {
    NodeFS.unlinkSync(LOCK_FILE_PATH);
  } catch {
    // Lock file may already be gone
  }

  shutdownCoordinator.setPhase("drain diagnostics warnings");
  await disposeServerDiagnostics();
  await flushProviderRecording();
  shutdownCoordinator.setPhase("complete shutdown");
  logger.info("Shutdown complete");
  await closeDiagnostics(0);
  process.exit(0);
}

/** Removes the Unix IPC socket after its listener is closed. */
function removeIpcSocket(path: string, platform: NodeJS.Platform): void {
  if (platform === "win32") return;
  if (platform !== "darwin" && platform !== "linux") return;
  try { NodeFS.unlinkSync(path); } catch { /* already removed */ }
}

/** Sends the normal shutdown close code to every open WebSocket client. */
function closeWebSocketClients(clients: Iterable<WebSocket>): void {
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) client.close(1001, "Server shutting down");
  }
}

/**
 * Logs how much accepted turn output is still unwritten, without its content. The user has already seen it,
 * so an exit now loses it; the count is the only record left.
 */
function logUnsavedTurnOutput(message: string): void {
  const unsaved = workerOwnedTurnRuntime.progress?.depth();
  if (!unsaved || unsaved.pending === 0) return;
  logger.error(message, { pendingSaves: unsaved.pending, pendingBytes: unsaved.pendingBytes, threads: unsaved.threads });
}

let shutdownCoordinator: ShutdownCoordinator;

shutdownCoordinator = createShutdownCoordinator({
  shutdown,
  onDeadline: (phase) => {
    logger.error("Shutdown watchdog expired", {
      deadlineMs: EXPLICIT_SHUTDOWN_DEADLINE_MS,
      phase,
    });
    logUnsavedTurnOutput("Shutdown watchdog expired before every accepted save was written");
  },
});

/** Initiate server shutdown once, regardless of which trigger won the race. */
function requestShutdown(trigger: ShutdownTrigger): void {
  shutdownCoordinator.requestShutdown(trigger)?.catch(async (err) => {
    recordServerExitError(err);
    logger.error("Shutdown error", {
      error: String(err),
      ...(err instanceof ServerShutdownFailed ? {
        phase: err.phase,
        cause: describeShutdownCause(err.cause),
      } : {}),
    });
    await closeDiagnostics(1);
    process.exit(1);
  });
}

setServerDiagnosticsPhaseReader(() => shutdownCoordinator.getPhase());

process.once("SIGTERM", () => {
  requestShutdown({ trigger: "signal", signal: "SIGTERM" });
});
process.once("SIGINT", () => {
  requestShutdown({ trigger: "signal", signal: "SIGINT" });
});
} catch (error) {
  await cleanupStartup(error, 1);
  throw error;
}
}
