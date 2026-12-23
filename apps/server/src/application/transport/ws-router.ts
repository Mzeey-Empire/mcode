/**
 * WebSocket RPC method router.
 * Parses incoming messages, validates params against WS_METHODS Zod schemas,
 * dispatches to the appropriate service, validates results, and returns responses.
 */

import type { WebSocket } from "ws";
import { listProviderRecordings, providerReplayMode, selectProviderRecording, providerApprovalDriver, selectedProviderPlayback, retireProviderReplayThreads } from "../../features/replay/provider-replay-runtime.js";
import { ProviderReplayDriver } from "../../features/replay/provider-replay-driver.js";
import { providerReplayGeneration } from "../../features/replay/provider-replay-generations.js";
import { subscribeCommittedCanonicalEvents } from "../../features/agents/canonical/committed-canonical-events.js";
import { ReplayMethods } from "@mcode/contracts/ws/methods";
import { ReplayChannels } from "@mcode/contracts/ws/channels";
import { REPLAY_WORKSPACE_ID } from "@mcode/contracts/models/replay";
import { broadcast, registerReplayChannels } from "./push.js";
import type { PullRequestLinkService } from "../../features/pull-requests/links/pull-request-link-service.js";
import type { TurnResumeScheduler } from "../../features/agents/recovery/turn-resume-scheduler.js";
import type { NativeProviderRegistry } from "../../features/providers/composition/provider-resources.js";
import * as NodeHTTP from "node:http";
import type { z } from "zod";
import { Data, Effect } from "effect";
import { runBoundary } from "@mcode/shared/effect";

import { TERMINAL_V1_METHODS, TERMINAL_RPC_MAX_BYTES } from "@mcode/contracts/ws/terminal";
import { ProviderReplayMethods, WS_METHODS, type WsMethodName } from "@mcode/contracts/ws/methods";
import { WebSocketRequestSchema, type WebSocketRequest, type WebSocketResponse } from "@mcode/contracts/ws/protocol";
import { workspaceEnvironmentValidationIssues } from "@mcode/contracts/models/workspace-environment";
import type { GitPushFailure } from "@mcode/contracts/models/git-push";
import { logger } from "@mcode/shared";
import { recordRequest } from "./request-diagnostics.js";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import type {
  ApprovalService,
  AgentService,
  CanonicalAgentBoundary,
  GoalLifecycleService,
  PlanTurnService,
  SubagentRosterService,
  TurnRecoveryService,
} from "../../features/agents/index.js";
import {
  isAgentRpcMethod,
  routeAgentRpc,
} from "../../features/agents/transport/agent-rpc.js";
import { turnRecoveryErrorCode } from "../../features/agents/recovery/turn-recovery-error.js";
import type {
  FilesystemBrowser,
  GitComparisonService,
  GitRepositoryService,
  GitWorktreeService,
  PullRequestReviewGitService,
  GitWatcherService,
  WorkspaceEnricher,
  WorkspaceService,
  WorkspaceEnvironmentService,
  ProjectActionService,
} from "../../features/projects/index.js";
import { WorkspaceEnvironmentServiceError } from "../../features/projects/environment/workspace-environment-errors.js";
import { GitPushError, type GitPushService } from "../../features/projects/git/git-push-service.js";
import type { GitCommitService } from "../../features/projects/git/commits/git-commit-service.js";
import type { CommitMessageGenerator } from "../../features/projects/git/commits/commit-message-generator.js";
import {
  isWorkspaceEnvironmentMethod,
  routeWorkspaceEnvironment,
} from "../../features/projects/environment/transport/workspace-environment-rpc.js";
import {
  isWorkspaceThreadRpcMethod,
  routeWorkspaceThreadRpc,
} from "../../features/projects/lifecycle/transport/workspace-thread-rpc.js";
import type { HandoffCheckoutService, HandoffStorage } from "../../features/handoff/index.js";
import { HandoffBudgetExhaustedError } from "../../features/handoff/v2/index.js";
import type {
  GithubService,
  PullRequestMutationService,
  PullRequestCandidateService,
  PrDraftService,
  PullRequestService,
  ReviewWorktreeService,
  CiWatcherService,
  PullRequestLinkFunnel,
} from "../../features/pull-requests/index.js";
import {
  isPullRequestRpcMethod,
  routePullRequestRpc,
} from "../../features/pull-requests/transport/pull-request-rpc.js";
import type {
  BrowserAutomationBroker,
  BrowserAutomationHostConnectionAuthorization,
} from "../../features/browser-automation/index.js";
import {
  isBrowserAutomationRpcMethod,
  routeBrowserAutomationRpc,
} from "../../features/browser-automation/transport/browser-automation-rpc.js";
import {
  isProviderRpcMethod,
  routeProviderRpc,
} from "../../features/providers/transport/providers-rpc.js";
import type {
  ExternalThreadControlMcpRuntime,
  ExternalThreadControlPairingService,
  ThreadCompletionService,
  ThreadControlService,
  ThreadDeletionTeardownService,
  ThreadService,
} from "../../features/thread-control/index.js";
import {
  isThreadControlRpcMethod,
  routeThreadControlRpc,
} from "../../features/thread-control/transport/thread-control-rpc.js";
import type { ThreadStartupService } from "../../features/thread-startup/thread-startup-service.js";
import { StartupFixServiceError, type StartupFixService } from "../../features/startup-fix/startup-fix-service.js";
import { isStartupFixRpcMethod, routeStartupFixRpc } from "../../features/startup-fix/transport/startup-fix-rpc.js";
import { ThreadStartupFetchDecisions, ThreadStartupResolveError } from "../../features/thread-startup/thread-startup-fetch-decisions.js";
import {
  isThreadStartupRpcMethod,
  routeThreadStartupRpc,
} from "../../features/thread-startup/transport/thread-startup-rpc.js";
import type { FileService } from "../../features/projects/files/file-service.js";
import { WorkspaceFileNotFoundError } from "../../features/projects/files/workspace-file-access.js";
import { isFileRpcMethod, routeFileRpc } from "../../features/projects/files/transport/file-rpc.js";
import { ProjectIconError, type ProjectIconService } from "../../features/projects/icons/project-icon-service.js";
import { isProjectIconRpcMethod, routeProjectIconRpc } from "../../features/projects/icons/transport/project-icon-rpc.js";
import { isAttachmentRpcMethod, routeAttachmentRpc } from "../../features/attachments/transport/attachment-rpc.js";
import type { AttachmentService } from "../../features/attachments/storage/attachment-service.js";
import { DraftImageMissingError } from "../../features/attachments/storage/draft-image-missing-error.js";
import { SequenceAheadError } from "../../features/thread-control/attention/sequence-ahead-error.js";
import { THREAD_SAVE_BLOCKED_CODE, isThreadSaveBlocked } from "../../features/agents/canonical/accepted-save-failure.js";
import { TurnSteerConflictError, TurnSteerMentionError, asTurnSteerError } from "../../features/agents/steering/turn-steer.js";
import { isMemoryRpcMethod, routeMemoryRpc } from "../../runtime/memory/transport/memory-rpc.js";
import { isGitRpcMethod, routeGitRpc } from "../../features/projects/git/transport/git-rpc.js";
import { isSnapshotRpcMethod, routeSnapshotRpc } from "../../features/projects/diffs/transport/snapshot-rpc.js";
import { isTurnRevertRpcMethod, routeTurnRevertRpc } from "../../features/projects/diffs/transport/turn-revert-rpc.js";
import type { TurnRevertService } from "../../features/projects/diffs/revert/turn-revert-service.js";
import { TurnRevertValidationError } from "../../features/projects/diffs/revert/turn-revert-model.js";
import { PullRequestPickError } from "../../features/agents/turns/pull-request-pick.js";
import type { TurnRevertStore } from "../../features/agents/turns/persistence/turn-revert-store.js";
import { isTurnDiffRpcMethod, routeTurnDiffRpc } from "../../features/projects/diffs/transport/turn-diff-rpc.js";
import type { TurnDiffService } from "../../features/agents/turns/turn-diff-service.js";
import type { TurnSnapshotRangeReader } from "../../features/projects/diffs/snapshots/turn-snapshot-range.js";
import type { ConfigService } from "../../features/providers/configuration/config-service.js";
import type { SkillService } from "../../features/agents/skills/catalog/skill-service.js";
import type { CodexCatalogService } from "../../features/providers/catalog/codex-catalog-service.js";
import type { DevinCatalogService } from "../../features/providers/catalog/devin-catalog-service.js";
import type { ProviderCatalogService } from "../../features/providers/catalog/provider-catalog-service.js";
import type { TerminalBackend } from "../../features/terminal/backends/terminal-backend.js";
import { TerminalBackendError } from "../../features/terminal/backends/terminal-backend.js";
import type { TerminalDiagnosticsService } from "../../features/terminal/diagnostics/terminal-diagnostics-service.js";
import type { TerminalProfileService } from "../../features/terminal/profiles/terminal-profile-service.js";
import type { WorkspaceTerminalPreferencesService } from "../../features/terminal/preferences/workspace-terminal-preferences-service.js";
import { isTerminalRpcMethod, routeTerminalRpc } from "../../features/terminal/transport/terminal-rpc.js";
import type { SettingsService } from "../../features/settings/settings-service.js";
import type { MessageRepo } from "../../features/agents/conversation/persistence/message-repo.js";
import type { ToolCallRecordRepo } from "../../features/agents/tools/persistence/tool-call-record-repo.js";
import type { NarrativeStore } from "../../features/agents/conversation/narrative/narrative-store.js";
import type { ThoughtSegmentRepo } from "../../features/agents/conversation/narrative/persistence/thought-segment-repo.js";
import type { HookExecutionRepo } from "../../features/agents/events/persistence/hook-execution-repo.js";
import type { TurnSnapshotRepo } from "../../features/agents/turns/persistence/turn-snapshot-repo.js";
import type { TaskRepo } from "../../features/agents/orchestration/persistence/task-repo.js";
import type { PlanQuestionAnswersRepo } from "../../features/agents/planning/persistence/plan-question-answers-repo.js";
import { PlanServiceError, type PlanService } from "../../features/agents/planning/plan-service.js";
import type { SnapshotService } from "../../features/projects/diffs/snapshots/snapshot-service.js";
import type { MemoryPressureService } from "../../runtime/memory/memory-pressure-service.js";
import type { ThreadRepo } from "../../features/thread-control/persistence/thread-repo.js";
import type { ThreadAttentionService } from "../../features/thread-control/attention/thread-attention-service.js";
import type { WorkspaceRepo } from "../../features/projects/persistence/workspace-repo.js";
import type { ThreadMoveService } from "../../features/thread-control/lifecycle/thread-move-service.js";
import type { ThreadMovePreflightService } from "../../features/thread-control/lifecycle/thread-move-preflight.js";
import type { WorkspaceMoveService } from "../../features/projects/lifecycle/workspace-move-service.js";
import {
  isPushSubscriptionRpcMethod,
  routePushSubscriptionRpc,
} from "./push-subscription-rpc.js";
import { isApplicationRpcMethod, routeApplicationRpc } from "./application-rpc.js";
import { isHandoffRpcMethod, routeHandoffRpc } from "../../features/handoff/transport/handoff-rpc.js";
import { isSettingsRpcMethod, routeSettingsRpc } from "../../features/settings/transport/settings-rpc.js";
import { getTransportPayloadValidator } from "./payload-validation.js";
import {
  ProviderCliMissingError,
  ProviderDisabledError,
  isProviderAvailabilityError,
} from "../../features/providers/availability/provider-availability-errors.js";
import type { ProviderAvailabilityService } from "../../features/providers/availability/provider-availability-service.js";
import type { ProviderStatusService } from "../../features/providers/status/provider-status-service.js";

import type { ModelCacheService } from "../../features/providers/models/model-cache-service.js";
import type { RecapService } from "../../features/agents/recap/recap-service.js";
import { TurnAdmissionError } from "@mcode/shared/turn-admission";
import type { TurnAdmissionFailure } from "@mcode/contracts/models/turn-admission";

type TerminalDiagnosticsMethod =
  | "terminal.diagnostics.report"
  | "terminal.diagnostics.getBundle";

class MalformedJson extends Data.TaggedError("MalformedJson")<{}> {}
class InvalidRequest extends Data.TaggedError("InvalidRequest")<{
  readonly id: string;
  readonly message: string;
}> {}
class MethodNotFound extends Data.TaggedError("MethodNotFound")<{
  readonly request: WebSocketRequest;
}> {}
class InvalidParams extends Data.TaggedError("InvalidParams")<{
  readonly id: string;
  readonly message: string;
}> {}
class WorkspaceEnvironmentInvalid extends Data.TaggedError("WorkspaceEnvironmentInvalid")<{
  readonly id: string;
  readonly issues: ReturnType<typeof workspaceEnvironmentValidationIssues>;
}> {}
class RpcHandlerFailed extends Data.TaggedError("RpcHandlerFailed")<{
  readonly cause: unknown;
}> {}

function isTerminalDiagnosticsMethod(method: string): method is TerminalDiagnosticsMethod {
  return method === "terminal.diagnostics.report" || method === "terminal.diagnostics.getBundle";
}

function routeTerminalDiagnostics(
  id: string,
  method: TerminalDiagnosticsMethod,
  params: Record<string, unknown>,
  diagnostics: TerminalDiagnosticsService,
): WebSocketResponse {
  const contract = TERMINAL_V1_METHODS[method];
  const paramsResult = contract.params.safeParse(params);
  if (!paramsResult.success) {
    return {
      id,
      error: {
        code: "INVALID_PARAMS",
        message: "Invalid Terminal diagnostics parameters",
      },
    };
  }

  try {
    const result = method === "terminal.diagnostics.report"
      ? diagnostics.report(paramsResult.data)
      : diagnostics.getBundle();
    const resultValidation = contract.result.safeParse(result);
    if (!resultValidation.success) {
      logger.error("Terminal diagnostics result failed contract", { method });
      return {
        id,
        error: {
          code: "INTERNAL_ERROR",
          message: "Terminal diagnostics result violated its contract",
        },
      };
    }
    return { id, result: resultValidation.data };
  } catch {
    logger.error("Terminal diagnostics RPC failed", { method });
    return {
      id,
      error: {
        code: "INTERNAL_ERROR",
        message: "Terminal diagnostics unavailable",
      },
    };
  }
}

/** Service dependencies for the router. */
export interface RouterDeps {
  /** Lists a thread's background commands for the thread view. */
  backgroundCommands: Pick<import("../../features/agents/background/background-command-store.js").BackgroundCommandStore, "list">;
  /** Stops one background command through its provider, or settles it cancelled when no session owns it. */
  stopBackgroundCommand(threadId: string, toolCallId: string): Promise<"stopped" | "not-running">;
  /** Immutable host facts required by provider transport routes. */
  runtime: Pick<HostRuntime, "platform">;
  /** Routes browser operations to renderer hosts when visible-browser automation is enabled. */
  browserAutomationBroker?: BrowserAutomationBroker;
  desktopHtmlPreviewRenderer?: import("../../features/mcode-mcp/toolkits/html-preview-renderer.js").DesktopHtmlPreviewRenderer;
  /** Resolves trusted browser-host identity and workspace scope from an authenticated connection. */
  resolveBrowserAutomationHostAuthorization: (
    request: NodeHTTP.IncomingMessage,
  ) => BrowserAutomationHostConnectionAuthorization | null;
  workspaceService: WorkspaceService;
  /** Owns private workspace environment document reads and revision-checked saves. */
  workspaceEnvironmentService: WorkspaceEnvironmentService;
  /** Owns configured Project Action runs and their retained terminal results. */
  projectActionService: ProjectActionService;
  threadService: ThreadService;
  agentService: AgentService;
  agentWorkload: import("../../features/agents/workload/agent-workload.js").AgentWorkload;
  /** Routes provider permission decisions through the Agents feature boundary. */
  approvalService: ApprovalService;
  /** Owns plan question submission and plan output lifecycle. */
  planTurnService: PlanTurnService;
  /** Owns thread goal commands and goal lifecycle reads. */
  goalLifecycleService: GoalLifecycleService;
  threadTitleService: import("../../features/agents/titles/thread-title-service.js").ThreadTitleService;
  /** Owns sub-agent roster and independent cancellation. */
  subagentRosterService: SubagentRosterService;
  /** Owns restart reconciliation and explicit turn recovery actions. */
  turnRecoveryService: TurnRecoveryService;
  /** Owns durable scheduled resumes and their cancellation. */
  turnResumeScheduler: TurnResumeScheduler;
  /** Owns durable approvals for protected delegated-thread mutations. */
  threadControlService: ThreadControlService;
  /** Owns server-authoritative thread startup lifecycle state. */
  threadStartupService: ThreadStartupService;
  startupFixService: StartupFixService;
  threadStartupFetchDecisions: ThreadStartupFetchDecisions;
  gitComparison: GitComparisonService;
  gitRepository: GitRepositoryService;
  gitWorktrees: GitWorktreeService;
  /** Pushes branches and commit SHAs to standard or Review task targets. */
  gitPush: GitPushService;
  /** Durable Review commits and their pushes. */
  gitCommit: GitCommitService;
  /** Writes commit messages for selected Review files. */
  commitMessages: CommitMessageGenerator;
  pullRequestReviews: PullRequestReviewGitService;
  githubService: GithubService;
  fileService: FileService;
  /** Resolves and stores project icons for the sidebar, breadcrumb and picker. */
  projectIconService: ProjectIconService;
  configService: ConfigService;
  skillService: SkillService;
  /** Owns the thread-independent Codex app-server catalog connection. */
  codexCatalogService: CodexCatalogService;
  /** Probes `devin skills list --json` for the active context. */
  devinCatalogService: DevinCatalogService;
  /** Serves persisted snapshots and coordinates background catalog reconciliation. */
  providerCatalogService: ProviderCatalogService;
  terminalService: TerminalBackend;
  /** Owns validated global and workspace Terminal profile operations. */
  terminalProfileService: TerminalProfileService;
  /** Reads explicit workspace Terminal profile overrides. */
  workspaceTerminalPreferencesService: WorkspaceTerminalPreferencesService;
  /** Collects bounded, redacted renderer diagnostics for the Terminal RPC boundary. */
  terminalDiagnosticsService: TerminalDiagnosticsService;
  messageRepo: MessageRepo;
  toolCallRecordRepo: ToolCallRecordRepo;
  thoughtSegmentRepo: ThoughtSegmentRepo;
  hookExecutionRepo: HookExecutionRepo;
  /** Single-source ordered narrative reader backing the `turn.load` RPC. */
  narrativeStore: NarrativeStore;
  /** Canonical agent-model reader used during staged compatibility projection. */
  canonicalSink: CanonicalAgentBoundary;
  canonicalProgress?: import("../../features/agents/canonical/canonical-accepted-progress.js").CanonicalAcceptedProgress;
  /** Durable Send now for running turns. */
  turnSteers?: import("../../features/agents/steering/turn-steer-service.js").TurnSteerService;
  turnSnapshotRepo: TurnSnapshotRepo;
  /** Reconciles this store's snapshot pins with its rows after expired rows are deleted. */
  sweepSnapshotPins: () => Promise<void>;
  turnDiffs: TurnDiffService;
  turnSnapshotRanges: TurnSnapshotRangeReader;
  snapshotService: SnapshotService;
  turnRevertService: TurnRevertService;
  turnRevertStore: TurnRevertStore;
  settingsService: SettingsService;
  effectRunner: import("@mcode/shared/effect").BoundaryRunner<never>;
  /** Watcher service for tracking per-workspace HEAD file changes. */
  gitWatcherService: GitWatcherService;
  /** Manages lifecycle-aware memory pressure (idle timers, SQLite cache, GC). */
  memoryPressureService: MemoryPressureService;
  taskRepo: TaskRepo;
  /** Repository for the plan-question wizard answered marker (sidecar table). */
  planQuestionAnswersRepo: PlanQuestionAnswersRepo;
  /** Repository for structured plan records. */
  planService: Pick<PlanService, "saveVersion" | "snapshot" | "implement" | "createComment" | "updateComment" | "setCommentStatus" | "deleteComment">;
  /** Registry of AI provider adapters for model discovery. */
  providerRegistry: typeof NativeProviderRegistry.Service;
  /** Effect-native provider commands served by provider transport routes. */
  nativeProviderRegistry: import("../../features/providers/transport/providers-rpc.js").ProviderRouterDeps["nativeProviderRegistry"];
  /** Tracks per-provider enabled flag and CLI verification state. */
  providerAvailability: ProviderAvailabilityService;
  /** Per-provider sign-in and rate-limit state behind the sidebar bell. */
  providerStatus: Pick<ProviderStatusService, "listStatus" | "updateCli" | "acknowledgeModels">;
  /** Stale-while-revalidate cache for provider model lists, backed by SQLite. */
  modelCacheService: ModelCacheService;
  /** Generates AI-powered PR draft titles and bodies. */
  prDraftService: PrDraftService;
  /** Reads handoff artifacts from the filesystem. */
  handoffStorage: HandoffStorage;
  handoffCheckoutService: HandoffCheckoutService;
  /** CI check watcher for adaptive polling and manual refresh. */
  ciWatcherService: CiWatcherService;
  /** Single writer of committed linked pull-request state. */
  pullRequestLinkFunnel: PullRequestLinkFunnel;
  pullRequestLinkService: PullRequestLinkService;
  /** Thread repository for resolving worktree paths in git operations. */
  threadRepo: ThreadRepo;
  threadAttentionService: ThreadAttentionService;
  /** Stages draft images for the next message. */
  attachmentService: Pick<AttachmentService, "stageDraft">;
  /** Workspace repository for resolving repo paths in git operations. */
  workspaceRepo: WorkspaceRepo;
  /** Enriches workspaces with git and thread count metadata for the project selector. */
  enricher: WorkspaceEnricher;
  /** Browses the host filesystem for the project-selector folder picker. */
  filesystemBrowser: FilesystemBrowser;
  /** Generates and persists AI-powered diff summaries for threads. */
  /** Generates stateless AI-powered thread recaps from caller-supplied messages. */
  recapService: RecapService;
  /** Stops all thread-owned work before persistent data is deleted. */
  threadDeletionTeardownService: ThreadDeletionTeardownService;
  /** Owns explicit user completion and reopen transitions. */
  threadCompletionService: ThreadCompletionService;
  threadMoveService: ThreadMoveService;
  threadMovePreflightService: ThreadMovePreflightService;
  workspaceMoveService: WorkspaceMoveService;
  /** Serves provider-neutral pull request capabilities and inbox pages. */
  pullRequestService: PullRequestService;
  /** Executes explicit GitHub pull request writes after fresh preflight. */
  pullRequestMutationService: PullRequestMutationService;
  /** Reads the reviewer and label candidates behind the pull request Summary menus. */
  pullRequestCandidateService: PullRequestCandidateService;
  /** Creates and restores local Review worktrees linked to pull requests. */
  reviewWorktreeService: ReviewWorktreeService;
  /** Durable paired external MCP authority management. */
  externalThreadControlPairingService?: ExternalThreadControlPairingService;
  /** Existing HTTP server's loopback external MCP adapter. */
  externalThreadControlMcpRuntime?: ExternalThreadControlMcpRuntime;
}

/**
 * Route an incoming WebSocket message to the appropriate service method.
 * Returns a WebSocketResponse with the result or error.
 */
export async function routeMessage(
  raw: string,
  deps: RouterDeps,
  context: { client?: WebSocket; connection?: { conn: string; client: string }; browserAutomationAuthorization?: BrowserAutomationHostConnectionAuthorization | null } = {},
): Promise<WebSocketResponse> {
  const receivedAt = Date.now();
  const program = Effect.gen(function* () {
    const request = yield* parseWebSocketRequest(raw);
    if (request.method.startsWith("replay.")) {
      if (providerReplayMode === "replay") return yield* Effect.promise(() => routeProviderTransport(request, deps));
      return { id: request.id, error: { code: "METHOD_NOT_FOUND", message: "Replay requires --replay" } };
    }
    if (request.method.startsWith("providerReplay.")) {
      return yield* Effect.promise(() => routeProviderReplayRequest(request, deps));
    }
    if (isTerminalDiagnosticsMethod(request.method)) {
      return routeTerminalDiagnostics(request.id, request.method, request.params, deps.terminalDiagnosticsService);
    }

    const methodDef = WS_METHODS()[request.method as WsMethodName];
    if (!methodDef) return yield* Effect.fail(new MethodNotFound({ request }));
    const params = yield* validateRpcParameters(request, methodDef);

    return yield* Effect.tryPromise({
      try: async (): Promise<WebSocketResponse> => {
        const replay = requestProviderGeneration(params);
        const result = await dispatch(request.method as WsMethodName, params, deps, context);
        assertTerminalRpcResponseBudget(request.method as WsMethodName, request.id, result);
        getTransportPayloadValidator().validateRpcResult(request.method, result, methodDef.result);
        if (context.connection) {
          recordRequest(request.method, params, result, {
            method: request.method, req: request.id, ...context.connection,
            receivedAt, ms: Date.now() - receivedAt, outcome: "ok",
          });
        }
        return { id: request.id, result, replay };
      },
      catch: (cause) => new RpcHandlerFailed({ cause }),
    }).pipe(Effect.catchTag("RpcHandlerFailed", (error) => Effect.sync(() => {
      const response = mapRouteError(request, error.cause);
      if (context.connection) {
        recordRequest(request.method, params, undefined, {
          method: request.method, req: request.id, ...context.connection,
          receivedAt, ms: Date.now() - receivedAt, outcome: "error", error: response.error?.code,
        });
      }
      return response;
    })));
  }).pipe(Effect.catchTags({
    MalformedJson: () => Effect.succeed<WebSocketResponse>({
      id: "unknown", error: { code: "PARSE_ERROR", message: "Invalid JSON" },
    }),
    InvalidRequest: (error) => Effect.succeed<WebSocketResponse>({
      id: error.id, error: { code: "INVALID_REQUEST", message: error.message },
    }),
    MethodNotFound: ({ request }) => Effect.succeed<WebSocketResponse>({
      id: request.id, error: { code: "METHOD_NOT_FOUND", message: `Unknown method: ${request.method}` },
    }),
    InvalidParams: (error) => Effect.succeed<WebSocketResponse>({
      id: error.id, error: { code: "INVALID_PARAMS", message: error.message },
    }),
    WorkspaceEnvironmentInvalid: (error) => {
      const unsupported = error.issues.some((issue) => issue.reason === "unsupported_version");
      return Effect.succeed<WebSocketResponse>({
        id: error.id,
        error: {
          code: unsupported ? "WORKSPACE_ENVIRONMENT_UNSUPPORTED_VERSION" : "WORKSPACE_ENVIRONMENT_VALIDATION",
          message: unsupported
            ? "Workspace environment version is not supported"
            : "Workspace environment request failed validation",
          data: { issues: error.issues },
        },
      });
    },
  }));
  // Service-free callers can use the router before a managed runtime is wired.
  return deps.effectRunner ? deps.effectRunner.run(program) : runBoundary(program);
}

let providerReplayPlaying = false;
function requestProviderGeneration(params: unknown) {
  if (!params || typeof params !== "object") return undefined;
  const id = Reflect.get(params, "threadId");
  return typeof id === "string" ? providerReplayGeneration(id) : undefined;
}
let providerDriver: ProviderReplayDriver | undefined;
let releaseReplayEvents: (() => void) | undefined;

/** Releases the replay transport at the server admission boundary. */
export function disposeProviderReplayTransport(): void {
  releaseReplayEvents?.();
  releaseReplayEvents = undefined;
  providerDriver?.dispose();
  providerDriver = undefined;
}

async function routeProviderTransport(request: WebSocketRequest, deps: RouterDeps): Promise<WebSocketResponse> {
  if (!providerDriver) {
    registerReplayChannels(ReplayChannels());
    providerDriver = new ProviderReplayDriver({
      list: listProviderRecordings,
      start: async (id, pacing, generation) => {
        const recorded = await selectProviderRecording(id, pacing, generation);
        const port = selectedProviderPlayback();
        providerApprovalDriver(async (answer) => WS_METHODS()["approval.respond"].result.parse(await routeAgentRpc("approval.respond", answer, deps)));
        const thread = WS_METHODS()["agent.createAndSend"].result.parse(await routeAgentRpc("agent.createAndSend", {
          ...recorded, workspaceId: REPLAY_WORKSPACE_ID, mode: "direct", existingWorktreePath: undefined,
        }, deps));
        return { threadId: thread.id, port };
      },
      retire: async (ids) => {
        // Teardown every child before deletion can detach an active descendant.
        for (const id of [...ids].reverse()) {
          const started = performance.now();
          await deps.agentService.teardownSession(id);
          logger.info("Provider replay seek teardown", { threadId: id, elapsedMs: performance.now() - started });
        }
        for (const id of [...ids].reverse()) await deps.threadService.delete(id, false);
        retireProviderReplayThreads(ids);
      },
      children: (id) => deps.threadRepo.listDelegatedChildren(id).map((child) => child.id),
      publish: (status) => broadcast("replay.status", status),
    });
    const driver = providerDriver;
    releaseReplayEvents = subscribeCommittedCanonicalEvents((events) => {
      for (const id of new Set(events.map((event) => event.routing.threadId))) {
        const batch = events.filter((event) => event.routing.threadId === id);
        const state = [...batch].reverse().find((event) => event.payload.type === "turn.started"
          || (event.payload.type === "publication.recorded" && event.payload.event.type === "ended"));
        const failure = batch.find((event) => event.payload.type === "turn.errored");
        driver.committed(id, batch.length, state ? state.payload.type !== "turn.started" : undefined,
          failure?.payload.type === "turn.errored" ? failure.payload.error : undefined);
      }
    }, { includeReplays: true });
  }
  try {
    switch (request.method) {
      case "replay.list":
        ReplayMethods()["replay.list"].params.parse(request.params);
        return { id: request.id, result: await providerDriver.list() };
      case "replay.status": {
        const params = ReplayMethods()["replay.status"].params.parse(request.params);
        return { id: request.id, result: providerDriver.status(params.fixtureId) };
      }
      case "replay.command": {
        const params = ReplayMethods()["replay.command"].params.parse(request.params);
        return { id: request.id, result: await providerDriver.command(params.fixtureId, params.command) };
      }
      default: return { id: request.id, error: { code: "METHOD_NOT_FOUND", message: "Unknown replay method" } };
    }
  } catch (error) { return mapRouteError(request, error); }
}

async function routeProviderReplayRequest(request: WebSocketRequest, deps: RouterDeps): Promise<WebSocketResponse> {
  if (providerReplayMode !== "replay") return { id: request.id, error: { code: "METHOD_NOT_FOUND", message: "Provider playback requires --replay" } };
  try {
    if (request.method === "providerReplay.list") {
      ProviderReplayMethods()["providerReplay.list"].params.parse(request.params);
      return { id: request.id, result: await listProviderRecordings() };
    }
    if (request.method !== "providerReplay.play") return { id: request.id, error: { code: "METHOD_NOT_FOUND", message: "Unknown provider replay method" } };
    const params = ProviderReplayMethods()["providerReplay.play"].params.parse(request.params);
    if (providerReplayPlaying) throw new Error("A provider replay play is already in progress");
    providerReplayPlaying = true;
    try {
      const recorded = await selectProviderRecording(params.id);
      providerApprovalDriver(async (answer) => WS_METHODS()["approval.respond"].result.parse(await routeAgentRpc("approval.respond", answer, deps)));
      const result = await routeAgentRpc("agent.createAndSend", {
        ...recorded, workspaceId: params.workspaceId,
        mode: "direct", existingWorktreePath: undefined,
      }, deps);
      return { id: request.id, result };
    } finally { providerReplayPlaying = false; }
  } catch (error) { return mapRouteError(request, error); }
}


function parseWebSocketRequest(raw: string) {
  return Effect.gen(function* () {
    const parsed: unknown = yield* Effect.try({
      try: () => JSON.parse(raw),
      catch: () => new MalformedJson(),
    });
    const validated = WebSocketRequestSchema().safeParse(parsed);
    if (validated.success) return validated.data;
    return yield* Effect.fail(new InvalidRequest({
      id: (parsed as { id?: string })?.id ?? "unknown",
      message: validated.error.message,
    }));
  });
}

function validateRpcParameters(
  request: WebSocketRequest,
  methodDef: ReturnType<typeof WS_METHODS>[WsMethodName],
) {
  return Effect.gen(function* () {
    const paramsResult = methodDef.params.safeParse(request.params);
    if (paramsResult.success) return paramsResult.data;
    if (isWorkspaceEnvironmentMethod(request.method)) {
      return yield* Effect.fail(new WorkspaceEnvironmentInvalid({
        id: request.id,
        issues: workspaceEnvironmentValidationIssues(paramsResult.error),
      }));
    }
    return yield* Effect.fail(new InvalidParams({ id: request.id, message: paramsResult.error.message }));
  });
}

const CODED_ROUTE_ERRORS = [
  StartupFixServiceError,
  ThreadStartupResolveError,
  WorkspaceFileNotFoundError,
  ProjectIconError,
  SequenceAheadError,
  TurnRevertValidationError,
  PullRequestPickError,
] as const;

function codedRouteErrorCode(error: unknown): string | undefined {
  for (const ErrorClass of CODED_ROUTE_ERRORS) {
    if (error instanceof ErrorClass) return error.code;
  }
  return isThreadSaveBlocked(error) ? THREAD_SAVE_BLOCKED_CODE : undefined;
}

function domainRouteError(id: string, error: unknown, message: string): WebSocketResponse | null {
  const code = turnRecoveryErrorCode(error) ?? codedRouteErrorCode(error);
  if (code) return { id, error: { code, message } };
  if (error instanceof PlanServiceError) {
    return { id, error: { code: error.code, message, data: { latestVersion: error.latestVersion } } };
  }
  if (isPlanCommentAdmissionError(error)) {
    return { id, error: { code: "plan_comment_invalid", message } };
  }
  if (error instanceof DraftImageMissingError) {
    return { id, error: { code: error.code, message, data: { stagingId: error.stagingId } } };
  }
  if (error instanceof GitPushError) {
    const failure = {
      code: error.code,
      data: { kind: error.kind, detail: error.detail },
    } satisfies GitPushFailure;
    return { id, error: { ...failure, message } };
  }
  return steerRouteError(id, error, message);
}

function turnAdmissionRouteError(id: string, error: TurnAdmissionError, message: string): WebSocketResponse {
  const failure = {
    code: "TURN_ADMISSION_REJECTED",
    data: { reason: error.reason },
  } satisfies TurnAdmissionFailure;
  return { id, error: { ...failure, message } };
}

function isPlanCommentAdmissionError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "plan_comment_invalid";
}

function steerRouteError(id: string, error: unknown, message: string): WebSocketResponse | null {
  if (error instanceof TurnSteerConflictError || error instanceof TurnSteerMentionError) {
    return { id, error: { code: error.code, message } };
  }
  const steer = asTurnSteerError(error);
  if (!steer) return null;
  return { id, error: { code: steer.code, message,
    ...(steer.code === "steer_rejected" ? { data: { detail: steer.detail ?? "" } } : {}) } };
}

/** Preserve domain failure codes in the error response sent to the requesting client. */
export function mapRouteError(request: WebSocketRequest, error: unknown): WebSocketResponse {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof HandoffBudgetExhaustedError) return { id: request.id, error: { code: error.code, message } };
  if (error instanceof TurnAdmissionError) return turnAdmissionRouteError(request.id, error, message);
  const domain = domainRouteError(request.id, error, message);
  if (domain) return domain;
  if (error instanceof TerminalBackendError) {
    return terminalRouteError(request.id, error, message);
  }
  if (isProviderAvailabilityError(error)) return providerAvailabilityRouteError(request, error, message);
  if (error instanceof WorkspaceEnvironmentServiceError) return workspaceEnvironmentRouteError(request.id, error, message);
  logger.error("RPC handler error", { method: request.method, error: message,
    ...(error instanceof Error ? { name: error.name, stack: error.stack } : {}) });
  return { id: request.id, error: { code: "INTERNAL_ERROR", message } };
}

function terminalRouteError(
  id: string,
  error: TerminalBackendError,
  message: string,
): WebSocketResponse {
  return {
    id,
    error: {
      code: error.code,
      message,
      retry: error.retry,
      correlationId: error.correlationId,
      ...(error instanceof TerminalBackendError && error.data ? { data: error.data } : {}),
    },
  };
}

function providerAvailabilityRouteError(
  request: WebSocketRequest,
  error: ProviderDisabledError | ProviderCliMissingError,
  message: string,
): WebSocketResponse {
  logger.info("Provider unavailable in RPC", { method: request.method, providerId: error.providerId, code: error.code });
  return {
    id: request.id,
    error: {
      code: error.code,
      message,
      data: error instanceof ProviderCliMissingError
        ? { providerId: error.providerId, configuredPath: error.configuredPath, resolvedPath: null }
        : { providerId: error.providerId },
    },
  };
}

function workspaceEnvironmentRouteError(
  id: string,
  error: WorkspaceEnvironmentServiceError,
  message: string,
): WebSocketResponse {
  return {
    id,
    error: {
      code: error.code,
      message,
      ...(error.issues ? { data: { issues: error.issues } } : {}),
    },
  };
}

function assertTerminalRpcResponseBudget(
  method: WsMethodName,
  requestId: string,
  result: unknown,
): void {
  if (!method.startsWith("terminal.")) return;
  const encoded = new TextEncoder().encode(JSON.stringify({ id: requestId, result }));
  if (encoded.length > TERMINAL_RPC_MAX_BYTES) {
    throw new TerminalBackendError(
      "PROTOCOL_MISMATCH",
      "RESTART",
      "Terminal response exceeds 128 KiB",
    );
  }
}

type RouteContext = {
  client?: WebSocket;
  browserAutomationAuthorization?: BrowserAutomationHostConnectionAuthorization | null;
};

type ValidatedRpcParams<Method extends WsMethodName> = z.output<
  ReturnType<typeof WS_METHODS>[Method]["params"]
>;

type RpcRouteFamily = {
  owns: (method: WsMethodName) => boolean;
  route: (
    method: WsMethodName,
    params: unknown,
    deps: RouterDeps,
    context: RouteContext,
  ) => Promise<unknown> | unknown;
};

function createRouteFamily<Method extends WsMethodName>(
  owns: (method: WsMethodName) => method is Method,
  route: (
    method: Method,
    params: ValidatedRpcParams<Method>,
    deps: RouterDeps,
    context: RouteContext,
  ) => Promise<unknown> | unknown,
): RpcRouteFamily {
  return {
    owns,
    route: (method, params, deps, context) => {
      if (!owns(method)) throw new Error(`Unsupported method: ${method}`);
      // safeParse validated these params before dispatch; the family lookup erased their method correlation.
      return route(method, params as ValidatedRpcParams<Method>, deps, context);
    },
  };
}

const ROUTE_FAMILIES = [
  createRouteFamily(isWorkspaceEnvironmentMethod, (method, params, deps) =>
    routeWorkspaceEnvironment(method, params, deps)),
  createRouteFamily(isWorkspaceThreadRpcMethod, (method, params, deps) =>
    routeWorkspaceThreadRpc(method, params, deps)),
  createRouteFamily(isTerminalRpcMethod, (method, params, deps, context) =>
    routeTerminalRpc(method, params, deps, context.client)),
  createRouteFamily(isBrowserAutomationRpcMethod, (method, params, deps, context) =>
    routeBrowserAutomationRpc(
      method,
      params,
      deps,
      context.client,
      context.browserAutomationAuthorization,
    )),
  createRouteFamily((method) => method === "visualPreview.host.register", (_method, _params, deps, context) => {
    if (!context.client || !deps.desktopHtmlPreviewRenderer) throw new Error("HTML preview host registration is unavailable.");
    deps.desktopHtmlPreviewRenderer.registerHost(context.client, context.browserAutomationAuthorization);
    return {};
  }),
  createRouteFamily((method) => method === "visualPreview.host.respond", (_method, params, deps, context) => {
    if (!context.client || !deps.desktopHtmlPreviewRenderer) throw new Error("HTML preview host response is unavailable.");
    deps.desktopHtmlPreviewRenderer.respond(context.client, params);
  }),
  createRouteFamily(isThreadControlRpcMethod, (method, params, deps) =>
    routeThreadControlRpc(method, params, deps)),
  createRouteFamily(isThreadStartupRpcMethod, (method, params, deps) =>
    routeThreadStartupRpc(method, params, deps)),
  createRouteFamily(isStartupFixRpcMethod, (method, params, deps) =>
    routeStartupFixRpc(method, params, deps)),
  createRouteFamily(isPushSubscriptionRpcMethod, (method, params, deps, context) =>
    routePushSubscriptionRpc(method, params, deps, context.client)),
  createRouteFamily(isHandoffRpcMethod, (method, params, deps) => routeHandoffRpc(method, params, deps)),
  createRouteFamily(isSettingsRpcMethod, (method, params, deps) => routeSettingsRpc(method, params, deps)),
  createRouteFamily(isProviderRpcMethod, (method, params, deps) => routeProviderRpc(method, params, deps)),
  createRouteFamily(isPullRequestRpcMethod, (method, params, deps, context) =>
    routePullRequestRpc(method, params, deps, context.client)),
  createRouteFamily(isAgentRpcMethod, (method, params, deps) => routeAgentRpc(method, params, deps)),
  createRouteFamily(isGitRpcMethod, (method, params, deps) => routeGitRpc(method, params, deps)),
  createRouteFamily(isSnapshotRpcMethod, (method, params, deps) => routeSnapshotRpc(method, params, deps)),
  createRouteFamily(isTurnRevertRpcMethod, (method, params, deps) => routeTurnRevertRpc(method, params, deps)),
  createRouteFamily(isTurnDiffRpcMethod, (method, params, deps) => routeTurnDiffRpc(method, params, deps)),
  createRouteFamily(isFileRpcMethod, (method, params, deps) => routeFileRpc(method, params, deps)),
  createRouteFamily(isProjectIconRpcMethod, (method, params, deps) => routeProjectIconRpc(method, params, deps)),
  createRouteFamily(isAttachmentRpcMethod, (method, params, deps) => routeAttachmentRpc(method, params, deps)),
  createRouteFamily(isMemoryRpcMethod, (method, params, deps) => routeMemoryRpc(method, params, deps)),
  createRouteFamily(isApplicationRpcMethod, (method) => routeApplicationRpc(method)),
] satisfies readonly RpcRouteFamily[];

/** Dispatch a validated method call to the appropriate service. */
async function dispatch(
  method: WsMethodName,
  params: unknown,
  deps: RouterDeps,
  context: { client?: WebSocket; browserAutomationAuthorization?: BrowserAutomationHostConnectionAuthorization | null },
): Promise<unknown> {
  const routeFamily = ROUTE_FAMILIES.find((family) => family.owns(method));
  if (!routeFamily) throw new Error(`Unhandled method: ${method}`);
  return routeFamily.route(method, params, deps, context);
}
