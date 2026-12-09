/**
 * Mcode server entry point.
 * Starts the HTTP + WebSocket server and registers graceful shutdown handlers.
 */

import { setupContainer } from "../composition/container.js";
import { ThreadTitleService } from "../../features/agents/titles/thread-title-service.js";
import { makeServerServices } from "./server-services.js";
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
import { publishServerEndpoint } from "./agent-runtime-contract.js";
import { AttachmentService } from "../../features/attachments/storage/attachment-service.js";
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
import { disposeServerDiagnostics, installServerDiagnostics, recordServerExitError, ServerDiagnosticsEffects, setServerDiagnosticsLifecycle, setServerDiagnosticsPhaseReader } from "../../runtime/diagnostics/server-diagnostics.js";
import type { ShutdownTrigger } from "../../runtime/lifecycle/shutdown-coordinator.js";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { GitPushService } from "../../features/projects/git/git-push-service.js";
import { GitCommitService } from "../../features/projects/git/commits/git-commit-service.js";
import { CommitMessageGenerator } from "../../features/projects/git/commits/commit-message-generator.js";
import { killOrphanedServer, reapOrphanedPtys } from "../../runtime/process/orphan-cleanup.js";
import { PtyPidRegistry } from "../../features/terminal/host/pty-pid-registry.js";

// Services
import { TurnResumeScheduler } from "../../features/agents/recovery/turn-resume-scheduler.js";
import { PlannedRestart } from "../../features/agents/recovery/planned-restart/index.js";
import { sendRecoveryAttempt } from "../../features/agents/transport/turn-message-dispatch.js";
import { isRunningRuntime } from "../../features/agents/orchestration/agent-service-helpers.js";
import {
  FilesystemBrowser,
  GitComparisonService,
  GitRepositoryService,
  GitWorktreeService,
  GitWatcherService,
  PullRequestReviewGitService,
  WorkspaceEnricher,
  WorkspaceService,
  WorkspaceEnvironmentService,
  ProjectActionService,
} from "../../features/projects";
import {
  HandoffCheckoutService,
  HandoffStorage,
} from "../../features/handoff";
import {
  GithubService,
  PullRequestLinkFunnel,
  CiWatcherService,
  PrDraftService,
  PullRequestMutationService,
  PullRequestCandidateService,
  PullRequestService,
  ReviewWorktreeService,
  TurnPullRequestCompletionEffect,
} from "../../features/pull-requests";
import {
  BrowserAutomationBroker,
  BrowserAutomationCredentialRegistry,
  BrowserAutomationSessionLease,
  BrowserAutomationTelemetry,
} from "../../features/browser-automation";
import {
  BrowserToolkit,
  McodeMcpServer,
  McodeSessionAuthority,
  createThreadControlToolkit,
  createVisualsToolkit,
} from "../../features/mcode-mcp";
import {
  ExternalThreadControlMcpRuntime,
  ExternalThreadControlPairingService,
  ThreadCompletionService,
  ThreadControlService,
  ThreadDeletionTeardownService,
  ThreadService,
} from "../../features/thread-control";
import { StartupAgentPhaseObserver, ThreadStartupService } from "../../features/thread-startup";
import { registerStartupFix } from "../../features/startup-fix/composition/register-startup-fix.js";
import { ActionStopNoteRecorder } from "../../features/projects/environment/action-stop-note-recorder.js";
import { ThreadStartupFetchDecisions } from "../../features/thread-startup/thread-startup-fetch-decisions.js";
import {
  ApprovalService,
  AgentService,
  CanonicalAgentBoundary,
  GoalLifecycleService,
  PlanTurnService,
  SubagentRosterService,
  TurnRecoveryService,
  startAgentOrchestration,
} from "../../features/agents";
import { AgentEventPublicationRegistry } from "../../features/agents/orchestration/agent-event-publication-registry.js";
import { AgentResources } from "../../features/agents/composition/agent-resources.js";
import { WorkerOwnedTurnRuntime } from "../../features/agents/execution/worker-owned-turn-runtime.js";
import { ExecutionMailbox } from "../../features/agents/execution/execution-mailbox.js";
import { SnapshotRefPins } from "../../features/projects/diffs/snapshots/snapshot-ref-pins.js";
import { TurnRevertService } from "../../features/projects/diffs/revert/turn-revert-service.js";
import { turnRevertContext } from "../../features/projects/diffs/revert/turn-revert-context.js";
import { TurnRevertStore } from "../../features/agents/turns/persistence/turn-revert-store.js";
import { RepositoryGitMutationLock } from "../../features/projects/git/repository-git-mutation-lock.js";
import { SNAPSHOT_STORE_ID, type StoreId } from "../../features/projects/diffs/snapshots/snapshot-store-identity.js";
import { AgentRuntimeCommandPort } from "../../features/agents/orchestration/agent-turn-command-port.js";
import { DelegatedTaskService } from "../../features/thread-control/delegation/delegated-task-service.js";
import { ThreadLaunchService } from "../../features/thread-control/launch/thread-launch-service.js";
import { CoordinatorWakeService } from "../../features/thread-control/delegation/coordinator-wake-service.js";
import { wakeTargets } from "../../features/thread-control/delegation/wake-targets.js";
import { TurnSteerRepo } from "../../features/agents/steering/persistence/turn-steer-repo.js";
import { TurnSteerRuntimePort } from "../../features/agents/steering/turn-steer-runtime-port.js";
import {
  AgentEventPublicationRuntimePort,
} from "../../features/agents/orchestration/agent-runtime-internal-ports.js";
import { NarrativeStore } from "../../features/agents/conversation/narrative/narrative-store.js";
import { LegacyConversationMigration } from "../../features/agents/conversation/migrations/legacy-conversation-migration.js";
import { FileService } from "../../features/projects/files/file-service.js";
import { ProjectIconService } from "../../features/projects/icons/project-icon-service.js";
import { ConfigService } from "../../features/providers/configuration/config-service.js";
import { SkillService } from "../../features/agents/skills/catalog/skill-service.js";
import { CodexCatalogService } from "../../features/providers/catalog/codex-catalog-service.js";
import { DevinCatalogService } from "../../features/providers/catalog/devin-catalog-service.js";
import { ProviderCatalogService } from "../../features/providers/catalog/provider-catalog-service.js";
import { TerminalBackend, TERMINAL_BACKEND_TOKEN } from "../../features/terminal/backends/terminal-backend.js";
import { TerminalProfileService } from "../../features/terminal/profiles/terminal-profile-service.js";
import { WorkspaceTerminalPreferencesService } from "../../features/terminal/preferences/workspace-terminal-preferences-service.js";
import { TerminalDiagnosticsService } from "../../features/terminal/diagnostics/terminal-diagnostics-service.js";
import { MessageRepo } from "../../features/agents/conversation/persistence/message-repo.js";
import { ThreadRepo } from "../../features/thread-control/persistence/thread-repo.js";
import { invalidateAttentionOnSettledTurns, notifyTasksOnSettledTurns, ThreadAttentionService } from "../../features/thread-control/attention/thread-attention-service.js";
import { threadDescendantsSource } from "../../features/thread-control/attention/thread-descendants.js";
import { ThreadControlApprovalRepo } from "../../features/thread-control/authority/persistence/thread-control-approval-repo.js";
import { ThreadAutoCompleteService } from "../../features/thread-control/lifecycle/thread-auto-complete.js";
import { GithubPullRequestClient } from "../../features/pull-requests/github/github-pull-request-client.js";
import { PullRequestLinkService } from "../../features/pull-requests/links/pull-request-link-service.js";
import { createPullRequestsToolkit } from "../../features/mcode-mcp/toolkits/pull-requests-toolkit.js";
import { subscribeCommittedCanonicalEvents } from "../../features/agents/canonical/committed-canonical-events.js";
import { approvalWaitingSource } from "../../features/thread-control/attention/approval-waiting-source.js";
import { planWaitingSource } from "../../features/thread-control/attention/plan-waiting-source.js";
import { ToolCallRecordRepo } from "../../features/agents/tools/persistence/tool-call-record-repo.js";
import { ThoughtSegmentRepo } from "../../features/agents/conversation/narrative/persistence/thought-segment-repo.js";
import { HookExecutionRepo } from "../../features/agents/events/persistence/hook-execution-repo.js";
import { TurnSnapshotRepo } from "../../features/agents/turns/persistence/turn-snapshot-repo.js";
import { TurnDiffService } from "../../features/agents/turns/turn-diff-service.js";
import { TurnSnapshotRangeReader } from "../../features/projects/diffs/snapshots/turn-snapshot-range.js";
import { TaskRepo } from "../../features/agents/orchestration/persistence/task-repo.js";
import { PlanQuestionAnswersRepo } from "../../features/agents/planning/persistence/plan-question-answers-repo.js";
import { PlanQuestionService } from "../../features/agents/planning/plan-question-service.js";
import { BackgroundToolSettlementEffect } from "../../features/agents/turns/background-tool-settlement-effect.js";
import { BackgroundCommandStore } from "../../features/agents/background/background-command-store.js";
import { createBackgroundToolkit } from "../../features/mcode-mcp/toolkits/background-toolkit.js";
import { DesktopHtmlPreviewRenderer, HtmlPreviewEffects } from "../../features/mcode-mcp/toolkits/html-preview-renderer.js";
import { SessionOccupancyEffects, SessionOccupancyRegistry } from "../../features/session-occupancy/session-occupancy-registry.js";
import { AgentWorkloadService } from "../../features/agents/workload/agent-workload.js";
import { PlanRepo } from "../../features/agents/planning/persistence/plan-repo.js";
import { PlanService, type PlanImplementRuntime } from "../../features/agents/planning/plan-service.js";
import { PlanImplementStartupObserver } from "../../features/agents/planning/plan-implement-startup-observer.js";
import { SettleActionObserver } from "../../features/projects/environment/settle-action-observer.js";
import { AGENT_TURN_COMMAND_PORT } from "../../features/agents/orchestration/agent-turn-command-port.js";
import { ThreadControlMutationReservationService } from "../../features/thread-control/authority/thread-control-mutation-reservation-service.js";
import { ThreadMoveService } from "../../features/thread-control/lifecycle/thread-move-service.js";
import { ThreadBranchingService } from "../../features/projects/worktrees/thread-branching-service.js";
import { ThreadMovePreflightService } from "../../features/thread-control/lifecycle/thread-move-preflight.js";
import { WorkspaceMoveService } from "../../features/projects/lifecycle/workspace-move-service.js";
import { WorkspaceMoveStore } from "../../features/projects/persistence/workspace-move-store.js";
import type { GitExecutor } from "../../features/projects/git/execution/index.js";
import { ScopedPreGrantService } from "../../features/agents/permissions/scoped-pre-grant.js";
import { PlanFileWriter } from "../../features/agents/planning/plan-file-writer.js";
import { SnapshotService } from "../../features/projects/diffs/snapshots/snapshot-service.js";
import { TurnRuntimeController } from "../../features/agents/orchestration/turn-runtime-controller.js";
import { TurnFileEvidenceLedger } from "../../features/agents/execution/turn-file-evidence-ledger.js";
import { bindTurnFileEvidenceLedger } from "../../features/agents/execution/turn-persisted-publication.js";
import { SettingsService } from "../../features/settings/settings-service.js";
import { AcpLifecycle, ClaudeLifecycle, CodexLifecycle, CopilotLifecycle, OpenCodeLifecycle, warmCodexProviderVersion } from "@mcode/providers";
import { sharedProcessStartWorkerClient } from "../../runtime/process/process-start-worker-client.js";
import { SkillWatcherService } from "../../features/agents/skills/catalog/skill-watcher-service.js";
import { MemoryPressureEffects, MemoryPressureService } from "../../runtime/memory/memory-pressure-service.js";
import { WorkspaceRepo } from "../../features/projects/persistence/workspace-repo.js";
import { CleanupWorker } from "../../features/thread-control/cleanup/cleanup-worker.js";
import { ProviderAvailabilityService } from "../../features/providers/availability/provider-availability-service.js";
import { ProviderUsageWarmupService } from "../../features/providers/availability/provider-usage-warmup-service.js";
import {
  ProviderRateLimitStore,
  recordRateLimitEvents,
} from "../../features/providers/status/provider-rate-limit-store.js";
import {
  ProviderStatusService,
  recheckAfterAuthFailure,
} from "../../features/providers/status/provider-status-service.js";
import { ProviderRegistry } from "../../features/providers/composition/provider-registry.js";
import { ProviderEventIngress } from "../../features/providers/composition/provider-event-ingress.js";
import type { CursorProviderBoundary } from "@mcode/providers";
import { ModelCacheService, startupModelProviderIds } from "../../features/providers/models/model-cache-service.js";
import { RecapService } from "../../features/agents/recap/recap-service.js";
import { seedAgentRuntimeWorkspace } from "../../runtime/startup/dev-agent-seed.js";
import { WebSocket } from "ws";
import { resolveGracePeriodMs, shouldShutdownOnIdle } from "../../runtime/lifecycle/grace-period-ms.js";
import { createGraceController } from "../../runtime/lifecycle/grace-controller.js";
import {
  createShutdownCoordinator,
  EXPLICIT_SHUTDOWN_DEADLINE_MS,
  type ShutdownCoordinator,
} from "../../runtime/lifecycle/shutdown-coordinator.js";
import { runShutdownPhases } from "../../runtime/lifecycle/shutdown-phases.js";
import { SHUTDOWN_PERSISTENCE_START_MS } from "@mcode/shared/node/shutdown-deadlines";
import type { Database } from "bun:sqlite";
import type { JobObject } from "../../runtime/process/containment/job-object.js";
import { resolveWebAutomationFlag } from "../../runtime/startup/startup-policy.js";
import { listenWithPortRetry } from "../../runtime/http/http-listener.js";
import { createReliabilityHarnessAdapter } from "../../runtime/reliability-harness/control.js";
import { ApplicationDatabaseWriter } from "../../runtime/persistence/sqlite/application-database-writer.js";
import { PersistenceScope } from "../../runtime/persistence/persistence-scope.js";
import { closePersistence } from "./close-persistence.js";
import { PullRequestReviewLinkRepo } from "../../features/pull-requests/reviews/persistence/pull-request-review-link-repo.js";
import { TurnSteerService } from "../../features/agents/steering/turn-steer-service.js";

function createPlanService(writer: ApplicationDatabaseWriter, runtime: WorkerOwnedTurnRuntime,
  plans: PlanRepo, turns: PlanTurnService, implement: PlanImplementRuntime): PlanService {
  const files = runtime.planFiles ?? new PlanFileWriter((threadId) => plans.listByThread(threadId));
  turns.bindPlanProjection(runtime.progress, files);
  return new PlanService(writer, runtime.progress, files, implement);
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
const providerStatusInterval = createStartupInterval();
const diagnosticsScope = Scope.makeUnsafe();
const earlyDiagnostics = installServerDiagnostics();
let disposeRuntime: (() => Promise<void>) | undefined;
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
    providerStatusInterval.stop();
    try { await disposeRuntime?.(); }
    finally { await closeDiagnostics(code); }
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
/** Background sign-in re-check cadence; the bell also refreshes when opened. */
const PROVIDER_STATUS_REFRESH_MS = 6 * 60 * 60 * 1000;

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

// Initialize DI container (PtyPidRegistry needs the data dir path at construction time)
const browserAutomationTelemetry = new BrowserAutomationTelemetry({
  sink: (event) => logger.info("Browser automation lifecycle", event),
});
const effectRuntime = ManagedRuntime.make(Layer.mergeAll(
  AgentResources.layer(),
  ExecutionMailbox.layer,
  makeServerServices({ diagnosticsScope }),
  GithubRemoteLive,
  McodeSessionAuthority.layer,
  DesktopHtmlPreviewRenderer.layer(sendToClient),
  BrowserAutomationBroker.layer({ telemetry: browserAutomationTelemetry }),
));
disposeRuntime = () => effectRuntime.dispose();
const effectRunner = makeBoundaryRunner(effectRuntime);
// Acquire the composed layer inside runStartupOrExit so layer defects are recorded like container failures.
const { container, codexLifecycle, claudeLifecycle, acpLifecycle, copilotLifecycle, opencodeLifecycle } = await runStartupOrExit(
  async () => {
    const container = await setupContainer(getMcodeDir(), {
      authToken: AUTH_TOKEN,
      singleInstance: SINGLE_INSTANCE,
      instanceToken: INSTANCE_TOKEN,
      worktreeIdentity: WORKTREE_IDENTITY,
      hostname: "127.0.0.1",
      port: resolveTerminalDataPort(process.env),
    }, {
      effectRunner,
      resolveEffectServices: () => effectRunner.run(Effect.all({
        executionMailbox: ExecutionMailbox,
        agentResources: AgentResources,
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
      })),
    });
    const { codexLifecycle, claudeLifecycle, acpLifecycle, copilotLifecycle, opencodeLifecycle } = await effectRunner.run(Effect.all({
      codexLifecycle: CodexLifecycle, claudeLifecycle: ClaudeLifecycle, acpLifecycle: AcpLifecycle,
      copilotLifecycle: CopilotLifecycle, opencodeLifecycle: OpenCodeLifecycle,
    }));
    container.registerInstance(BrowserAutomationBroker, await effectRunner.run(BrowserAutomationEffects));
    return { container, codexLifecycle, claudeLifecycle, acpLifecycle, copilotLifecycle, opencodeLifecycle };
  },
  { ...startupFailureTarget(getMcodeDir()), onFailure: cleanupStartup },
);
// Before anything spawns, so Windows puts each child in the job when it creates it.
const runtimeDiagnostics = container.resolve<typeof ServerDiagnosticsEffects.Service>(ServerDiagnosticsEffects.key);
container.resolve<JobObject>("JobObject").containCurrentProcess();
recordStartupCheckpoint("dependency container initialized");

const browserAutomationCredentials = container.resolve(BrowserAutomationCredentialRegistry);
const browserAutomationSessionLease = container.resolve(BrowserAutomationSessionLease);
const browserAutomationBroker = container.resolve(BrowserAutomationBroker);
const desktopHtmlPreviewRenderer = container.resolve(DesktopHtmlPreviewRenderer);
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

// Resolve services
const workspaceService = container.resolve(WorkspaceService);
const workspaceEnvironmentService = container.resolve(WorkspaceEnvironmentService);
const projectActionService = container.resolve(ProjectActionService);
const threadService = container.resolve(ThreadService);
const agentService = container.resolve(AgentService);
const agentWorkload = new AgentWorkloadService(agentService.runtimeAccess(), container.resolve(CanonicalAgentBoundary),
  container.resolve(WorkerOwnedTurnRuntime).progress);
container.registerInstance(AgentWorkloadService, agentWorkload);
const stopObservingAgentWorkload = agentWorkload.observeCommittedEvents();
workspaceEnvironmentService.setAutomaticSetupDispatcher({
  dispatch: (submission) => agentService.dispatchQueuedAutomaticTurn(submission),
});
  const approvalService = container.resolve(ApprovalService);
  const planTurnService = container.resolve(PlanTurnService);
  const goalLifecycleService = container.resolve(GoalLifecycleService);
  const threadTitleService = container.resolve(ThreadTitleService);
  const subagentRosterService = container.resolve(SubagentRosterService);
  const stopObservingSubagentRosters = subagentRosterService.observeCommittedEvents();
const turnRecoveryService = container.resolve(TurnRecoveryService);
const turnResumeScheduler = container.resolve(TurnResumeScheduler);
const plannedRestart = container.resolve(PlannedRestart);
const threadControlService = container.resolve(ThreadControlService);
const delegatedTaskService = container.resolve(DelegatedTaskService);
const threadLaunchService = container.resolve(ThreadLaunchService);
const threadStartupService = container.resolve(ThreadStartupService);
const stopObservingDelegatedRosters = subagentRosterService.bindDelegatedTasks(delegatedTaskService);
subagentRosterService.bindPendingInput(approvalService, container.resolve(ThreadControlApprovalRepo));
const stopObservingBackgroundRosters = subagentRosterService.observeWorkload(agentWorkload);
const descendantInputChanged = (threadId: string) => {
  delegatedTaskService.childChanged(threadId);
  subagentRosterService.inputChanged(threadId);
};
threadControlService.bindApprovalTargetChanged(descendantInputChanged);
const stopObservingDelegatedStartups = threadStartupService.subscribe((startup) => delegatedTaskService.taskChanged(startup.startupId));
const stopObservingDelegatedTurns = notifyTasksOnSettledTurns(delegatedTaskService, subscribeCommittedCanonicalEvents);
const threadStartupFetchDecisions = container.resolve(ThreadStartupFetchDecisions);
const startupAgentPhaseObserver = container.resolve(StartupAgentPhaseObserver);
startupAgentPhaseObserver.start();
const externalThreadControlPairingService = container.resolve(ExternalThreadControlPairingService);
const externalThreadControlMcpRuntime = container.resolve(ExternalThreadControlMcpRuntime);
const db = container.resolve<Database>("Database");
const databaseWriter = container.resolve(ApplicationDatabaseWriter);
const persistenceScope = container.resolve(PersistenceScope);
const backgroundCommands = new BackgroundCommandStore(db, databaseWriter);
const mcodeMcpServer = new McodeMcpServer({
  effectRunner,
  authority: container.resolve(McodeSessionAuthority),
  toolkits: [
    createPullRequestsToolkit({ effectRunner, authority: container.resolve(McodeSessionAuthority), service: () => container.resolve(PullRequestLinkService) }),
    browserToolkit,
    createBackgroundToolkit(backgroundCommands, async (threadId) => {
      await workerOwnedTurnRuntime.progress?.waitForSaved(threadId);
    }, effectRunner),
    createVisualsToolkit({
      effectRunner,
      authority: container.resolve(McodeSessionAuthority),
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
      authority: container.resolve(McodeSessionAuthority),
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
container.registerInstance(McodeMcpServer, mcodeMcpServer);
const gitComparison = container.resolve(GitComparisonService);
const gitRepository = container.resolve(GitRepositoryService);
const gitWorktrees = container.resolve(GitWorktreeService);
const pullRequestReviews = container.resolve(PullRequestReviewGitService);
const githubService = container.resolve(GithubService);
const pullRequestService = container.resolve(PullRequestService);
const pullRequestMutationService = container.resolve(PullRequestMutationService);
const pullRequestCandidateService = container.resolve(PullRequestCandidateService);
const reviewWorktreeService = container.resolve(ReviewWorktreeService);
const fileService = container.resolve(FileService);
const projectIconService = container.resolve(ProjectIconService);
const configService = container.resolve(ConfigService);
const skillService = container.resolve(SkillService);
const codexCatalogService = container.resolve(CodexCatalogService);
const devinCatalogService = container.resolve(DevinCatalogService);
const providerCatalogService = container.resolve(ProviderCatalogService);
const terminalService = container.resolve<TerminalBackend>(TERMINAL_BACKEND_TOKEN);
const terminalProfileService = container.resolve(TerminalProfileService);
const workspaceTerminalPreferencesService = container.resolve(WorkspaceTerminalPreferencesService);
const terminalDiagnosticsService = container.resolve(TerminalDiagnosticsService);
const messageRepo = container.resolve(MessageRepo);
const threadRepo = container.resolve(ThreadRepo);
const providerRegistry = container.resolve(ProviderRegistry);
const sessionOccupancy = container.resolve(SessionOccupancyRegistry);
const providerEventIngress = container.resolve(ProviderEventIngress);
const workerOwnedTurnRuntime = container.resolve(WorkerOwnedTurnRuntime);
const snapshotRefPins = container.resolve(SnapshotRefPins);
const agentRuntimeCommands = container.resolve(AgentRuntimeCommandPort);

/** Sweep this store's snapshot pins, leaving threads the runtime still holds to their finalizer. */
function sweepSnapshotPins(): Promise<void> {
  return snapshotRefPins.sweep({
    isThreadLive: (threadId) => agentRuntimeCommands.runtimeSnapshots()
      .some((snapshot) => snapshot.threadId === threadId && isRunningRuntime(snapshot)),
  });
}
const cursorProvider = container.resolve<CursorProviderBoundary>("CursorProvider");
const providerAvailability = container.resolve(ProviderAvailabilityService);
const toolCallRecordRepo = container.resolve(ToolCallRecordRepo);
const thoughtSegmentRepo = container.resolve(ThoughtSegmentRepo);
const hookExecutionRepo = container.resolve(HookExecutionRepo);
const narrativeStore = container.resolve(NarrativeStore);
const canonicalSink = container.resolve(CanonicalAgentBoundary);
if (workerOwnedTurnRuntime.progress) {
  const progress = workerOwnedTurnRuntime.progress;
  container.resolve(PlanQuestionService).bindAcceptedProgress(progress);
  container.resolve(SubagentRosterService).bindAcceptedProgress(progress);
  container.resolve(ThreadService).bindAcceptedProgress(progress);
  container.resolve(BackgroundToolSettlementEffect).bindAcceptedProgress(progress);
  canonicalSink.bindAcceptedSynthesizedPublications((threadId, events) =>
    progress.acceptSynthesizedPublications(threadId, events));
}
const legacyConversationMigration = container.resolve(LegacyConversationMigration);
const turnSnapshotRepo = container.resolve(TurnSnapshotRepo);
const snapshotService = container.resolve(SnapshotService);
const settingsService = container.resolve(SettingsService);
diag.configure({
  dir: NodePath.join(getMcodeDir(), "diagnostics"),
  enabled: settingsService.get().diagnostics.recording,
});
diag.emit("app.run", {}, () => ({
  pid: process.pid,
  ...previousRun,
  children: container.resolve<JobObject>("JobObject").killsAssignedOnExit ? "job" : "none",
}));
const GRACE_PERIOD_MS = resolveGracePeriodMs(
  settingsService.get().server.gracePeriod.seconds,
  process.env.NODE_ENV === "production",
);
const gitWatcherService = container.resolve(GitWatcherService);
const skillWatcherService = container.resolve(SkillWatcherService);
const memoryPressureService = container.resolve(MemoryPressureService);
const taskRepo = container.resolve(TaskRepo);
const planQuestionAnswersRepo = container.resolve(PlanQuestionAnswersRepo);
const planRepo = container.resolve(PlanRepo);
const workspaceRepo = container.resolve(WorkspaceRepo); // Used only for startup watcher initialization
const threadMoveService = new ThreadMoveService(threadRepo, workspaceRepo, container.resolve(ThreadControlMutationReservationService),
  gitRepository, container.resolve(ThreadBranchingService), container.resolve(TurnRuntimeController), backgroundCommands, agentWorkload,
  { checkouts: gitWorktrees, startups: threadStartupService, setup: workspaceEnvironmentService });
const enricher = container.resolve(WorkspaceEnricher);
const filesystemBrowser = container.resolve(FilesystemBrowser);
const modelCacheService = container.resolve(ModelCacheService);
const providerUsageWarmup = container.resolve(ProviderUsageWarmupService);
const providerStatus = container.resolve(ProviderStatusService);
providerEventIngress.observeDelivered(recordRateLimitEvents(container.resolve(ProviderRateLimitStore)));
providerEventIngress.observeDelivered(recheckAfterAuthFailure(providerStatus));
recordStartupCheckpoint("services resolved");

await seedAgentRuntimeWorkspace({
  MCODE_AGENT_RUNTIME: process.env.MCODE_AGENT_RUNTIME,
  MCODE_AGENT_FIXTURE_REPO: process.env.MCODE_AGENT_FIXTURE_REPO,
}, {
  workspaceRepo,
});

/** Tracks CLI path edits so model catalog caches refresh when a different binary is targeted. */
let lastCliPathsForModelCache = settingsService.get().provider.cli;
let lastProviderUsageWarmupSnapshot = JSON.stringify(settingsService.get().provider);
settingsService.on("change", (next) => {
  diag.configure({ enabled: next.diagnostics.recording });
  if (next.provider.cli.cursor !== lastCliPathsForModelCache.cursor) {
    void launchTelemetry.trackLaunchTask("model cache invalidation", modelCacheService.invalidate("cursor")).catch((error: unknown) => {
      logger.error("Failed to invalidate Cursor model cache", { error });
    });
  }
  if (next.provider.cli.copilot !== lastCliPathsForModelCache.copilot) {
    void launchTelemetry.trackLaunchTask("model cache invalidation", modelCacheService.invalidate("copilot")).catch((error: unknown) => {
      logger.error("Failed to invalidate Copilot model cache", { error });
    });
  }
  lastCliPathsForModelCache = next.provider.cli;
  // Re-warm the Codex version gate when its CLI path changes so the next
  // send is a cache hit (no blocking spawnSync on the send path).
  warmCodexVersionGate(next);
  const nextProviderUsageWarmupSnapshot = JSON.stringify(next.provider);
  if (nextProviderUsageWarmupSnapshot !== lastProviderUsageWarmupSnapshot) {
    lastProviderUsageWarmupSnapshot = nextProviderUsageWarmupSnapshot;
    void launchTelemetry.trackLaunchTask("provider usage warmup", providerUsageWarmup.warmEnabledProviders(true));
  }
});

/** CLI path most recently warmed, so unrelated settings changes do not probe again. */
let warmedCodexPath: string | null = null;

/**
 * Warms the Codex `--version` gate cache off the send path, then republishes
 * availability because the Codex `turn-steer` declaration follows that version.
 * No-op when the provider is disabled or the CLI path has not changed.
 */
function warmCodexVersionGate(s = settingsService.get()): void {
  if (!s.provider.enabled.codex) return;
  const cliPath = s.provider.cli.codex || "codex";
  if (cliPath === warmedCodexPath) return;
  warmedCodexPath = cliPath;
  void launchTelemetry.trackLaunchTask("codex version warmup", warmCodexProviderVersion(cliPath, sharedProcessStartWorkerClient().run)).then(() => {
    broadcast("providers.availability", providerAvailability.listAvailability());
  });
}

const prDraftService = container.resolve(PrDraftService);
const recapService = container.resolve(RecapService);
const handoffStorage = container.resolve(HandoffStorage);
const handoffCheckoutService = container.resolve(HandoffCheckoutService);
const fileEvidenceLedger = new TurnFileEvidenceLedger(db, databaseWriter, snapshotService, (execution) => {
  snapshotRefPins.attention?.invalidate(execution.threadId);
  snapshotRefPins.runInBackground(() => snapshotRefPins.settleExecution(execution.threadId, execution.executionId));
}, persistenceScope, container.resolve("EffectRunner"));
container.resolve(TurnRuntimeController).bindFileEvidence(fileEvidenceLedger);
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
const planService = createPlanService(databaseWriter, workerOwnedTurnRuntime, planRepo, planTurnService, {
  threads: threadRepo, providers: providerRegistry, commands: container.resolve(AGENT_TURN_COMMAND_PORT),
  startups: threadStartupService, messages: messageRepo, threadService,
  reservations: container.resolve(ThreadControlMutationReservationService),
  grants: container.resolve(ScopedPreGrantService),
  git: gitWorktrees,
});
const planImplementStartupObserver = new PlanImplementStartupObserver(planService, threadStartupService);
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
  reservations: container.resolve(ThreadControlMutationReservationService),
  runtime: container.resolve(TurnRuntimeController),
  terminals: terminalService,
  git: container.resolve<GitExecutor>("GitExecutor"),
  backgroundCommands,
  agentWorkload,
  platform: hostRuntime.platform,
  publishProgress: (frame) => {
    broadcast("workspace.move.progress", frame);
    portPush.send("workspace.move.progress", frame);
  },
  publishConverted: (workspace, sharers) => {
    broadcast("workspace.orderChanged", {});
    for (const { thread, marker } of sharers) {
      broadcast("thread.movedToProject", { threadId: thread.id, thread, marker });
    }
    if (workspace.is_git_repo) {
      void gitWatcherService.retryWatch(workspace.id, workspace.path).catch((error: unknown) => {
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
  container.resolve("EffectRunner"));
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
}, container.resolve("EffectRunner"));
container.registerInstance(PullRequestLinkFunnel, pullRequestLinkFunnel);
const pullRequestWatchService = new PullRequestWatchService(container.resolve("Database"), databaseWriter,
  container.resolve(GithubPullRequestClient), pullRequestLinkFunnel, (changes) => pullRequestChanges.publishSweep(changes));
container.registerInstance(PullRequestWatchService, pullRequestWatchService);
threadRepo.pullRequests = pullRequestLinkFunnel;
container.resolve(PullRequestReviewLinkRepo).pullRequests = pullRequestLinkFunnel;
container.registerInstance(CiWatcherService, ciWatcherService);
const gitPush = container.resolve(GitPushService);
const gitCommit = container.resolve(GitCommitService);
const commitMessages = container.resolve(CommitMessageGenerator);
const threadDeletionTeardownService = container.resolve(ThreadDeletionTeardownService);
const actionStopNoteRecorder = workerOwnedTurnRuntime.progress ? new ActionStopNoteRecorder({
  database: db,
  actions: projectActionService, startups: threadStartupService,
  messages: messageRepo, progress: workerOwnedTurnRuntime.progress,
}) : null;
const startupFix = registerStartupFix({
  database: db, writer: databaseWriter,
  agentService,
  runtime: container.resolve(TurnRuntimeController),
  environment: workspaceEnvironmentService, deletion: threadDeletionTeardownService, threads: threadService,
  owners: {
    threads: threadRepo, startups: threadStartupService, environment: workspaceEnvironmentService,
    actions: projectActionService, messages: messageRepo, canonical: canonicalSink, commands: container.resolve(AGENT_TURN_COMMAND_PORT),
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
container.registerInstance("WorkspaceMoveRetention", workspaceMoveService);
const cleanupWorker = container.resolve(CleanupWorker);
const threadCompletionService = container.resolve(ThreadCompletionService);
const threadAutoCompleteService = new ThreadAutoCompleteService(
  threadRepo, threadAttentionService, threadCompletionService, pullRequestLinkFunnel, settingsService,
  {
    read: async (pr, threadId) => {
      const [owner, name] = pr.repository?.split("/") ?? [];
      if (!owner || !name) throw new Error("Closed pull request has no repository");
      const target = await container.resolve(GithubPullRequestClient).getExactPullRequestTarget({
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
  const settled = await container.resolve(BackgroundToolSettlementEffect)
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

// Register broadcast callback so settings changes propagate to clients
providerAvailability.onChange((list) => {
  broadcast("providers.availability", list);
});
// Run startup CLI verification and emit initial availability snapshot.
// Wrapped in .then() rather than top-level await: the desktop bundle emits
// CJS via esbuild, which does not support top-level await. Fire-and-forget
// is safe here — onChange broadcasts during verify, and the final snapshot
// is broadcast after verifyAllEnabled resolves.
launchTelemetry.trackLaunchTask("provider availability", providerAvailability.verifyAllEnabled())
  .then(() => {
    broadcast("providers.availability", providerAvailability.listAvailability());
    // Warm the Codex version gate at boot so the first send never pays a
    // blocking `codex --version` spawnSync.
    warmCodexVersionGate();
    void launchTelemetry.trackLaunchTask("provider usage warmup", providerUsageWarmup.warmEnabledProviders(true));
    void launchTelemetry.trackLaunchTask("provider status", providerStatus.refresh());
    providerStatusInterval.start(() => void providerStatus.refresh(), PROVIDER_STATUS_REFRESH_MS);
    const modelProviders = startupModelProviderIds(providerAvailability.listAvailability());
    void launchTelemetry.trackLaunchTask("model cache", modelCacheService.refreshProviders(modelProviders)).catch((err: unknown) => {
      logger.warn("Model cache startup refresh failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  })
  .catch((err: unknown) => {
    logger.error("Provider availability startup verification failed", err);
  });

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
  snapshots: snapshotService, ranges: container.resolve(TurnSnapshotRangeReader), store: turnRevertStore,
  writer: databaseWriter, lock: container.resolve(RepositoryGitMutationLock), storeId: container.resolve<StoreId>(SNAPSHOT_STORE_ID),
  ...turnRevertContext(db, { turnSnapshotRepo, turnSnapshotRanges: container.resolve(TurnSnapshotRangeReader),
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

const turnSteers = container.resolve(TurnSteerService);
const steerRuntime = container.resolve(TurnSteerRuntimePort);
const coordinatorWake = new CoordinatorWakeService({
  effectRunner,
  pullRequests: new PullRequestWakeService(container.resolve("Database"), databaseWriter, pullRequestLinkFunnel),
  tasks: delegatedTaskService, threads: threadRepo, canonical: canonicalSink, messages: messageRepo,
  steers: container.resolve(TurnSteerRepo), steer: turnSteers, plannedRestart,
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
container.resolve(AttachmentService).removeExpiredDraftImages();

/** Starts workspace and worktree Git watchers, then repairs stale Git flags. */
async function initializeWorkspaceWatchers(): Promise<ReturnType<typeof workspaceRepo.listAll>> {
  const allWorkspaces = workspaceRepo.listAll();
  for (const workspace of allWorkspaces) await initializeWorkspaceWatcher(workspace);
  return allWorkspaces;
}

/** Starts watchers and repairs metadata for one persisted workspace. */
async function initializeWorkspaceWatcher(workspace: ReturnType<typeof workspaceRepo.listAll>[number]): Promise<void> {
  if (workspace.kind === "no_project") return;
  gitWatcherService.watchWorkspace(workspace.id, workspace.path);
  for (const thread of threadService.list(workspace.id)) {
    if (thread.mode === "worktree" && thread.worktree_path) {
      gitWatcherService.watchThreadWorktree(thread.id, thread.worktree_path);
    }
  }
  if (!workspace.is_git_repo && NodeFS.existsSync(NodePath.join(workspace.path, ".git"))) {
    await workspaceRepo.setIsGitRepo(workspace.id, true);
    logger.info("Corrected stale is_git_repo=false at startup", { workspaceId: workspace.id, path: workspace.path });
  }
}

const allWorkspaces = await initializeWorkspaceWatchers();

// Begin watching the user's Claude skills/commands/plugins directories so the
// skill registry stays current without a server restart.
skillWatcherService.start();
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
    provider.on("plan_captured", (data) => {
      planTurnService.handlePlanCaptured(data);
    });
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
const { httpServer, wss, stopAdmissionAndDrain, close: closeTransport } = createWsServer({
  threadAttentionService,
  backgroundCommands,
  stopBackgroundCommand: (threadId, toolCallId) => {
    const providerId = threadRepo.findById(threadId)?.provider;
    const provider = providerId && sessionOccupancy.stamp({ threadId, providerId })
      ? providerRegistry.resolveAll().find(({ id }) => id === providerId) : undefined;
    return container.resolve(BackgroundToolSettlementEffect)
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
  pullRequestLinkService: container.resolve(PullRequestLinkService),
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
  turnDiffs: container.resolve(TurnDiffService),
  turnSnapshotRanges: container.resolve(TurnSnapshotRangeReader),
  snapshotService,
  settingsService,
  effectRunner,
  gitWatcherService,
  memoryPressureService,
  taskRepo,
  planQuestionAnswersRepo,
  planService,
  providerRegistry,
  providerAvailability,
  providerStatus,
  modelCacheService,
  prDraftService,
  ciWatcherService,
  threadRepo,
  attachmentService: container.resolve(AttachmentService),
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
const pidRegistry = container.resolve<PtyPidRegistry>("PtyPidRegistry");
reapOrphanedPtys(pidRegistry, logger, { platform: hostRuntime.platform });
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
      runtime: container.resolve(AgentEventPublicationRuntimePort),
      publicationRegistry: container.resolve(AgentEventPublicationRegistry),
      threadRepo,
      pullRequestCompletionEffect,
      publishThreadStatus: (status) => {
        broadcast("thread.status", status);
        portPush.send("thread.status", status);
      },
    });
    await recoverTurnsAtStartup();
    // List this stop's work before recovery can admit new turns, and save wakes before settlement erases held calls.
    plannedRestart.load(canonicalSink.listHeldBackgroundToolCalls());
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
  let shutdownFailure: unknown = null;
  const captureCleanupFailure = async (cleanup: () => Promise<void> | void): Promise<void> => {
    try {
      await cleanup();
    } catch (error) {
      shutdownFailure ??= error;
    }
  };

  const backgroundTools = container.resolve(BackgroundToolSettlementEffect);
  await runShutdownPhases({
    stopServices: async () => {
      shutdownCoordinator.setPhase("begin shutdown");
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
      const drained = stopAdmissionAndDrain();
      await coordinatorWake.dispose();

      // Disarm the grace-period controller so its timer does not fire after
      // an externally-triggered shutdown (e.g. SIGTERM).
      graceController?.dispose();
      graceController = null;
      stopObservingSessions?.();
      stopObservingSessions = null;

      shutdownCoordinator.setPhase("drain admitted transport work");
      await drained;
      await turnResumeScheduler.shutdown();

      // 0. Close the MessagePort stream transport
      shutdownCoordinator.setPhase("detach message transport");
      portPush.detach();

      // Close IPC push server
      shutdownCoordinator.setPhase("close IPC push server");
      await ipcServer.close();

      shutdownCoordinator.setPhase("close external thread-control runtime");
      await externalThreadControlMcpRuntime.close();
      shutdownCoordinator.setPhase("close mcode MCP server");
      await mcodeMcpServer.close();
      container.resolve(McodeSessionAuthority).shutdown();

      removeIpcSocket(ipcPath, hostRuntime.platform);

      // 1. Stop all agent sessions. The provider owns the terminal outcome.
      shutdownCoordinator.setPhase("stop agent sessions");
      await threadAutoCompleteService.dispose();
      await captureCleanupFailure(() => agentService.stopAll());

      shutdownCoordinator.setPhase("drain provider catalogs");
      await captureCleanupFailure(() => modelCacheService.close());
      await captureCleanupFailure(() => providerCatalogService.close());

      // 2. Shutdown provider registry
      providerStatusInterval.stop();
      await shutdownProviderResources({
        providers: providerRegistry,
        codexLifecycle,
        claudeLifecycle,
        acpLifecycle,
        copilotLifecycle,
        opencodeLifecycle,
        ingress: providerEventIngress,
        setPhase: (phase) => shutdownCoordinator.setPhase(phase),
        captureCleanupFailure,
      });
      shutdownCoordinator.setPhase("save stopped background commands");
      await captureCleanupFailure(() => backgroundTools.noteStoppedCommandsAtShutdown(backgroundCommands));
      browserAutomationBroker.shutdown();
      browserAutomationSessionLease.shutdown();

      // 6. Contain Project command sessions before their Terminal dependency shuts down.
      shutdownCoordinator.setPhase("shutdown Project commands");
      await captureCleanupFailure(() => settleActionObserver.stop());
      await captureCleanupFailure(() => projectActionService.dispose());
      await captureCleanupFailure(() => workspaceEnvironmentService.dispose());

      // 7. Shutdown terminal service — enable graceful signal ladder for this path only
      shutdownCoordinator.setPhase("shutdown terminal service");
      terminalService.setGracefulKill(true);
      await captureCleanupFailure(() => terminalService.shutdown());

      // 8. Dispose all git HEAD file watchers
      await captureCleanupFailure(() => gitWatcherService.dispose());

      // 8a. Stop all skill / plugin directory watchers
      await captureCleanupFailure(() => skillWatcherService.stopAll());

      // 9. Dispose memory pressure timers
      await captureCleanupFailure(() => memoryPressureService.dispose());

      // 9a. Dispose cleanup worker
      shutdownCoordinator.setPhase("shutdown cleanup worker");
      await captureCleanupFailure(() => cleanupWorker.shutdown());
      await captureCleanupFailure(() => threadCompletionService.shutdown());

      // 9b. Dispose CI check watcher timers and in-flight GitHub CLI children
      shutdownCoordinator.setPhase("shutdown CI watcher");
      await captureCleanupFailure(() => ciWatcherService.dispose());
      await captureCleanupFailure(() => pullRequestLinkFunnel.dispose());

      // Snapshot pins and turn status labels wait on git and the database without a bound. They stay in this
      // phase so the phase timer, not their duration, decides when accepted saves start; a label left unwritten
      // is set by startup recovery, while unsaved text is gone.
      shutdownCoordinator.setPhase("drain snapshot pins and turn status saves");
      await captureCleanupFailure(() => snapshotRefPins.drain());
      await captureCleanupFailure(() => container.resolve(AgentEventPublicationRegistry).drain());
      shutdownCoordinator.setPhase("dispose Effect runtime");
      await captureCleanupFailure(() => effectRuntime.dispose());
    },
    persist: async (saveAttemptsUntil) => {
      shutdownCoordinator.setPhase("write accepted turn output");
      backgroundTools.stopWaitingForProgress();
      await captureCleanupFailure(() => workerOwnedTurnRuntime.close({ attemptsUntil: saveAttemptsUntil }));
      logUnsavedTurnOutput("Shutdown stopped retrying before every accepted save was written");
      // After a service overrun the cancellations above can save without the service phase reaching its note.
      await captureCleanupFailure(() => backgroundTools.noteStoppedCommandsAtShutdown(backgroundCommands));
      // Turns are drained, so no further turn facts arrive; finish startup writes before the writer closes.
      await captureCleanupFailure(() => startupAgentPhaseObserver.stop());
      await captureCleanupFailure(() => actionStopNoteRecorder?.stop());
      await captureCleanupFailure(() => startupFix.stop());
      await captureCleanupFailure(() => planImplementStartupObserver.stop());
      stopObservingSubagentRosters();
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
      await closePersistence({
        closeScope: async () => {
          shutdownCoordinator.setPhase("close persistence scope");
          await captureCleanupFailure(() => persistenceScope.close());
        },
        closeWriter: async () => {
          shutdownCoordinator.setPhase("close application database writer");
          await captureCleanupFailure(() => databaseWriter.close());
        },
      });
    },
    onServicesOverrun: () => logger.error("Shutdown phase overran; saving turn output before the watchdog", {
      phase: shutdownCoordinator.getPhase(), persistenceStartMs: SHUTDOWN_PERSISTENCE_START_MS,
    }),
  });

  // 9. Close all WebSocket clients and shut down the WS server
  backpressureInterval.stop();
  closeWebSocketClients(wss.clients);

  // 10. Await WS and HTTP server close so pending handshakes can finish
  shutdownCoordinator.setPhase("close HTTP and WebSocket servers");
  launchTelemetry.endNow();
  await captureCleanupFailure(closeTransport);
  await captureCleanupFailure(runtimeDiagnostics.closeTelemetry);

  // 11. Close database
  shutdownCoordinator.setPhase("close database");
  await captureCleanupFailure(() => db.close());

  if (shutdownFailure) throw shutdownFailure;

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
    logger.error("Shutdown error", { error: String(err) });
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
