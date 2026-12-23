import { SUBAGENT_REPORTING } from "@mcode/contracts/providers/interfaces";
import { codexCollaborationExtension } from "@mcode/contracts/events/provider-runtime-event";
/**
 * Codex provider adapter using the persistent `codex app-server` subprocess.
 *
 * Each session owns one `CodexAppServer` process that stays alive between turns.
 * JSON-RPC 2.0 notifications are translated to `AgentEvent` objects by
 * `CodexEventMapper` and forwarded to subscribers via EventEmitter.
 *
 * Turn lifecycle:
 *   sendMessage → server.sendTurn → notifications stream in → turn.completed/failed
 */

import * as NodeEvents from "node:events";
import { Effect, Exit, Fiber, Result, Scope } from "effect";
import type { NativeApprovalReviewCapable, NativeGoalCapable, NativeProviderEvents, NativeSessionEvictable } from "../../native-provider.js";
import { ProviderOperationFailed } from "../../provider-errors.js";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { approvalReceipt } from "../../approvals/approval-receipt.js";
import type { ApprovalOutcome, ApprovalChoice } from "@mcode/contracts/models/approval";
import type { TurnFailure } from "@mcode/contracts/models/turn-failure";
import { classifyCodexLocalFailure } from "./codex-failure-classifier.js";
import * as NodeCrypto from "node:crypto";
import { logger } from "@mcode/shared";
import { buildMcodeInstructionSections, NO_MCODE_TOOLKITS, type McodeInstructionSection } from "@mcode/thread-orchestration";
import {
  providerBrowserPermissionCapability,
  type ProviderBackgroundToolSettlement,
  type ProviderBrowserCredentialMetadata,
  type ProviderBrowserLeaseGrant,
  type ProviderBrowserLeaseHandle,
  type ProviderHostPorts,
  type ProviderMcodeAttachment,
} from "../../host-ports.js";
import type { CodexProviderPorts } from "../../factory-types.js";
import { SessionRuntime } from "../session-runtime.js";
import type { ProtocolAdapter, SpawnArgs, SpawnResult } from "../session-runtime.js";
import type { ApprovalReviewSupport, TurnRequest, ProviderFileMutationStart, ProviderTurnDiffUpdate, TurnSteerInput, TurnSteerOutcome } from "@mcode/contracts/providers/interfaces";
import type { ProviderStatusFacts } from "@mcode/contracts/providers/provider-status";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import type { GoalState, GoalLookupResult } from "@mcode/contracts/models/goal";
import type { ApprovalResponse, ApprovalRespondResult, ApprovalRequestBody, ApprovalRequestEnvelope } from "@mcode/contracts/models/approval";
import type { ProviderModelInfo } from "@mcode/contracts/providers/models";
import type { ProviderUsageInfo } from "@mcode/contracts/providers/usage";
import type { ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import type { ProviderCapabilityName } from "@mcode/contracts/compat/agent-model";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import { isGoalOpen } from "@mcode/contracts/models/goal";
import { providerRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import { checkCodexVersion, currentCodexVersion, clearVersionCache } from "./codex-version.js";
import { meetsMinVersion } from "../../version-policy.js";
import { CodexPlanQuestions } from "./codex-plan-questions.js";
import type { PlanAnswer, PlanQuestionHandler } from "@mcode/contracts/models/plan-questions";
import { CodexAppServer, warmCodexAppServer } from "./codex-app-server.js";
import type { CodexApprovalRequest } from "./codex-app-server.js";
import { approvalChoice, approvalOutcome } from "../../approval-scope.js";
import { CODEX_STREAMING_DELTA_METHODS, CodexEventMapper } from "./codex-event-mapper.js";
import {
  CodexCanonicalEventPublisher,
  type CodexCanonicalEventRouting,
} from "./codex-canonical-event-publisher.js";
import {
  buildCodexInput,
  hasCodexMcodeMcp,
  isCodexCompactCommand,
  mapCodexRateLimitsToUsage,
  mergeCodexUsageInfo,
  nativeCollabSpawnThreadIds,
  nativeSubAgentThreadId,
} from "./codex-input-mapper.js";
import { diag } from "@mcode/shared/diagnostics";
import { summarizeCodexNotificationParams, summarizeAgentEventsForTrace } from "./codex-trace.js";
import type {
  AskForApproval,
  CodexNotification,
  CodexTurnInput,
  CodexTurnOptions,
  SandboxMode,
  ThreadGoal,
} from "./codex-types.js";
import {
  mapDecisionToCodexResponse,
  synthesizeCodexApprovalRequest,
  codexApprovalFileChange,
} from "./codex-permission-mapper.js";
import { CodexPromptResolutionError, parseCodexSlashInvocation } from "./codex-prompt.js";
import { createCliStatusRunner, readCliStatusVersion, resolveCliStatusBinary } from "../status/cli-status-runner.js";
import { describeCodexAuth } from "../status/provider-auth-checks.js";

export {
  hasCodexMcodeMcp,
  mapCodexRateLimitsToUsage,
  mergeCodexUsageInfo,
} from "./codex-input-mapper.js";

const USAGE_WARMUP_TIMEOUT_MS = 10_000;
const CODEX_MCP_STARTUP_TIMEOUT_MS = 10_000;
/** Child-only env var carrying the `mcode` bearer token, so the token never appears in argv or config. */
const CODEX_MCODE_TOKEN_ENV = "MCODE_MCP_TOKEN";
const STOP_SETTLE_TIMEOUT_MS = 10_000;
const BACKGROUND_STOP_SETTLE_TIMEOUT_MS = 1_000;
/** Bound on a follow-up send's wait for a user-stop drain before it respawns instead. */
const STOP_DRAIN_REUSE_TIMEOUT_MS = 3_000;
const USAGE_WARMUP_RETRY_MS = 60_000;
/** A read-only sandbox is Ask me, so only Codex's trusted commands run without asking. */
const CODEX_APPROVAL_POLICY_BY_SANDBOX: Record<SandboxMode, AskForApproval> = {
  "read-only": "untrusted",
  "workspace-write": "on-request",
  "danger-full-access": "never",
};
const CODEX_MIN_VERSION = "0.135.0";
const CODEX_BACKGROUND_TERMINALS_MIN_VERSION = "0.140.0";
/** S07-00 captured native plan items and question responses on this CLI version. */
const CODEX_NATIVE_PLAN_MIN_VERSION = "0.161.0";
/** First CLI whose app-server answers `turn/steer` with `expectedTurnId`; older ones declare `turn-steer` unsupported. */
const CODEX_TURN_STEER_MIN_VERSION = "0.99.0";
// The installed 0.153.4 app-server exposes approvalsReviewer plus the gated
// item/autoApprovalReview lifecycle used by this adapter.
const CODEX_AUTO_REVIEW_VALIDATED_VERSION = "0.153.4";
const MAX_PENDING_CHILD_EVENTS = 128;
const MAX_CHILD_EVENT_DELIVERY_KEYS = 512;

type BrowserAutomationCredentialMetadata = ProviderBrowserCredentialMetadata;
type BrowserAutomationSessionLeaseStage = ProviderBrowserLeaseHandle;
type MemoryPressureLevel = "normal" | "warning" | "critical";

/** Translate a Codex aggregate into the provider-neutral evidence states. */
export function nativeTurnDiffEvidence(patch: unknown) {
  if (typeof patch !== "string") return { state: "rejected" as const };
  if (patch.length === 0) return { state: "indeterminate-empty" as const };
  return { state: "snapshot" as const, patch, nativeFidelity: "agent" as const };
}

const CODEX_SUPPORTED_CAPABILITIES = [
  "build",
  "plan",
  "goals",
  "permissions",
  "usage",
  "session-eviction",
  "orchestration",
  "browser-access",
  "thread-control",
  "child-cancellation",
  "turn-diff",
  "approval-review",
  "session-resume",
] as const satisfies readonly ProviderCapabilityName[];

function codexDescriptor(turnSteer: "supported" | "unsupported") {
  return Object.freeze({
    id: "codex" as const,
    capabilities: [
      ...CODEX_SUPPORTED_CAPABILITIES.map((name) => ({ name, support: "supported" as const })),
      { name: "turn-steer" as const, support: turnSteer },
    ],
  });
}

const CODEX_DESCRIPTOR_WITH_STEER = codexDescriptor("supported");
const CODEX_DESCRIPTOR_WITHOUT_STEER = codexDescriptor("unsupported");

const TURN_SCOPED_EVENT_TYPES = new Set<AgentEvent["type"]>([
  "turnStarted", "message", "generatedAttachment", "toolUse", "toolResult", "toolBackgrounded",
  "turnComplete", "error", "ended", "compacting", "compactSummary",
  "modelFallback", "textDelta", "toolInputDelta", "toolProgress", "contextEstimate",
  "assistantMessageBoundary",
]);

function isTurnScopedEvent(event: AgentEvent): boolean {
  return TURN_SCOPED_EVENT_TYPES.has(event.type);
}

type CodexEndedOutcome = "completed" | "errored" | "cancelled";

type CodexCliPreflightResult =
  | { ok: true; version: string }
  | { ok: false; reason: "unavailable"; error: string }
  | { ok: false; reason: "unsupported"; version: string };

/** Returns true when two provider usage snapshots are equivalent. */
export function isSameProviderUsageInfo(a: ProviderUsageInfo, b: ProviderUsageInfo): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}


/** Internal: a newer `sendMessage` aborted this turn wait (not user-facing). */
class CodexTurnSupersededError extends Error {
  constructor() {
    super("Codex turn superseded");
    this.name = "CodexTurnSupersededError";
  }
}

type CodexMcodeStartupOutcome =
  | { status: "ready" }
  | { status: "failed"; source: "native"; error?: string }
  | { status: "timeout"; error: string }
  | { status: "cancelled" };

type CodexMcodeStartup = {
  promise: Promise<CodexMcodeStartupOutcome>;
  cancel: () => void;
};

function observeCodexMcodeStartup(server: CodexAppServer): Effect.Effect<CodexMcodeStartup, never, Scope.Scope> {
  return Effect.acquireRelease(Effect.sync(() => {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolvePromise!: (outcome: CodexMcodeStartupOutcome) => void;
  const promise = new Promise<CodexMcodeStartupOutcome>((resolve) => {
    resolvePromise = resolve;
  });
  const finish = (outcome: CodexMcodeStartupOutcome): void => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    server.off("notification", onNotification);
    resolvePromise(outcome);
  };
  const onNotification = (notification: unknown): void => {
    const outcome = codexMcodeStartupOutcome(notification);
    if (outcome) finish(outcome);
  };
  server.on("notification", onNotification);
  timer = setTimeout(
    () => finish({ status: "timeout", error: "Codex mcode MCP startup timed out" }),
    CODEX_MCP_STARTUP_TIMEOUT_MS,
  );
  return { promise, cancel: () => finish({ status: "cancelled" }) };
  }), (startup) => Effect.sync(startup.cancel));
}

function codexMcodeStartupOutcome(notification: unknown): CodexMcodeStartupOutcome | undefined {
  const value = notification as { method?: unknown; params?: Record<string, unknown> };
  if (value.method !== "mcpServer/startupStatus/updated") return undefined;
  if (value.params?.name !== "mcode") return undefined;
  const status = typeof value.params.status === "string" ? value.params.status : "";
  if (status === "ready") return { status: "ready" };
  if (status === "cancelled") return { status: "cancelled" };
  if (status !== "failed" && status !== "error") return undefined;
  return failedCodexMcodeStartup(value.params);
}

function failedCodexMcodeStartup(params: Record<string, unknown>): CodexMcodeStartupOutcome {
  const error = typeof params.error === "string" ? params.error : typeof params.failureReason === "string" ? params.failureReason : undefined;
  return error ? { status: "failed", source: "native", error } : { status: "failed", source: "native" };
}

/**
 * Per-session state owned by the {@link SessionRuntime}. Holds the live
 * app-server, its event mapper, and the turn-sequencing bookkeeping that the
 * provider's `runTurn` reads. The runtime owns eviction timing, but
 * `lastUsedAt` is retained here because `resolveApproval` stamps it so user
 * attention on a permission card counts as activity.
 */
interface CodexSessionState {
  approvalFileChanges?: Map<string, ApprovalRequestBody["subject"]>;
  /** Session id this state belongs to; lets `close`/drain reference provider-owned maps. */
  sessionId: string;
  /** Thread id derived from the session id; reused for event emission on teardown. */
  threadId: string;
  /** Working directory used for this app-server session. */
  cwd: string;
  server: CodexAppServer;
  mapper: CodexEventMapper;
  lastUsedAt: number;
  /** Sandbox mode used when this session was started; used to detect permission mode changes. */
  sandboxMode: string;
  /** Monotonic counter so overlapping `runTurn` waits ignore stale completions. */
  runTurnSeq: number;
  /** Codex `turn.id` from the latest `turn/started` for this session. */
  pendingTurnId: string | null;
  /** Execution currently awaiting or owning an authoritative native turn id. */
  currentTurnExecutionId?: string;
  /** Mcode identity retained for native diff routing after provider dispatch. */
  turnDiffRouting?: { turnId: string; turnExecutionId: string; deliveryAttempt: number };
  /** Per-native-turn revision sequence for complete diff aggregates. */
  turnDiffRevision: number;
  /** Native turn id returned by `turn/start` for the current execution. */
  currentNativeTurnId?: string;
  /** Current turn binding phase; notifications cannot invent identities while unbound. */
  turnBindingPhase: "idle" | "awaiting" | "bound";
  /** True until the current `turn/start` RPC response arrives. */
  turnStartResponsePending: boolean;
  turnStartPromise?: Promise<void>;
  /** In-flight user-stop drain; a follow-up sendTurn waits on it before reusing this session. */
  interruptDrain?: Promise<boolean>;
  /**
   * The turn whose bounded Stop or replacement interrupt wait expired. The session is discarded
   * without sending it another interrupt, and its transport closing then ends it cancelled.
   * Read only through {@link isAbandonedTurn}: the session can outlive this turn, and a later turn
   * on it must still be interrupted.
   */
  abandonedTurnExecutionId?: string;
  cancelledTurnExecutionId?: string;
  /** Native turn notification buffered until the authoritative RPC response arrives. */
  pendingTurnStartNotification?: { nativeTurnId: string; executionId: string };
  /** Immutable Mcode execution identity keyed by native Codex turn id. */
  turnExecutionIdsByNativeTurn: Map<string, string>;
  /** Immutable dispatch attempt keyed by the same authoritative native turn id. */
  turnDeliveryAttemptsByNativeTurn: Map<string, number>;
  /** Current generation execution identity keyed by authoritative child thread id. */
  nativeThreadExecutionIds: Map<string, string>;
  /** Execution currently owning the active main turn, retained through drains. */
  activeParentTurnExecutionId?: string;
  /** Execution identity waiting for the next native turn/started notification. */
  nextTurnExecutionId?: string;
  /** Bounded conflict fingerprints already logged for this session. */
  nativeExecutionConflictKeys: Set<string>;
  /** Current generation for each authoritative child thread linkage. */
  childExecutionGenerations: Map<string, { executionId: string; generation: number; deliveryAttempt?: number; activityItemId?: string }>;
  /** Monotonic child generation counter, bounded by the child map lifetime. */
  nextChildGeneration: number;
  backgroundCommands?: Map<string, CodexBackgroundCommand>;
  /** Child events awaiting an authoritative parent/child execution mapping. */
  pendingChildEvents: PendingChildEvent[];
  /** Native child event identities already emitted from this session. */
  deliveredChildEventKeys: Set<string>;
  /** Clears the in-flight `runTurn` listener when a new turn preempts it. */
  abortPendingTurnWait?: () => void;
  /** Non-secret browser credential lifecycle metadata for this main session. */
  browserCredential?: BrowserAutomationCredentialMetadata;
  browserLeaseId?: string;
  /** Workspace fixed to the provider process at spawn. */
  workspaceId: string;
  /** Browser permission class fixed to the provider process at spawn. */
  browserPermissionCapability: "observe" | "interact" | "privileged";
}

type CodexBackgroundResult = Pick<ProviderBackgroundToolSettlement, "status" | "output">;

interface CodexBackgroundCommand {
  nativeTurnId: string;
  taskId: string;
  launch: CodexCanonicalEventRouting;
  launchEnded: boolean;
  result?: CodexBackgroundResult;
  stopRequest?: Promise<boolean>;
  terminateConfirmed?: true;
  settlement: Promise<void>;
  resolveSettlement: () => void;
  delivering?: true;
}

/** One pending codex approval bridged into the Phase 1 permission flow. */
interface PendingPermissionEntry {
  routing?: CodexCanonicalEventRouting;
  unanswerable?: boolean;
  replying?: boolean;
  answerHandedOff?: true;
  /** A drain that skipped this entry mid-write; a failed write settles it with this reason. */
  deferredDrain?: "session_stopped" | "turn_ended";
  sessionId: string;
  threadId: string;
  body: ApprovalRequestBody;
  acknowledged: Promise<boolean>;
  method: string;
  params: Record<string, unknown>;
  resolve: (response: unknown) => void;
}

interface PreparedCodexTurn {
  request: TurnRequest<"codex">;
  signal: AbortSignal;
  cliPath: string;
  threadId: string;
  sandbox: SandboxMode;
  browserPermissionCapability: "observe" | "interact" | "privileged";
  input: CodexTurnInput;
  turnOptions: CodexTurnOptions;
}

interface CodexMcodeSetup {
  mcode: ProviderMcodeAttachment | null;
  setupError: string | undefined;
}

interface CodexSpawnContext {
  args: SpawnArgs;
  cliPath: string;
  sessionId: string;
  threadId: string;
  cwd: string;
  resumeFrom: string | undefined;
  sandbox: SandboxMode;
  approvalPolicy: AskForApproval;
  pendingSpawn: { input: CodexTurnInput; turnOptions: CodexTurnOptions; turnExecutionId: string; resumeRequired: boolean } | undefined;
  stagedExecutionId: string | undefined;
  browserAccess: { stage: BrowserAutomationSessionLeaseStage; workspaceId: string; permissionCapability: "observe" | "interact" | "privileged" } | undefined;
  mcode: ProviderMcodeAttachment | null;
  mcodeSetupError: string | undefined;
  closeMcode: () => Promise<void>;
  browserGrant: ProviderBrowserLeaseGrant | null;
  spawnEnv: Record<string, string>;
}

interface CodexTurnRun {
  entry: CodexSessionState;
  seq: number;
}

interface CodexTurnCompletionState {
  serverDied: boolean;
  endedOutcome: CodexEndedOutcome | undefined;
  deferredEnded: AgentEvent | undefined;
  earlyCompletionTurnId: string | undefined;
}

/** Return the generated image path from an app-server imageGeneration item. */
export function generatedImagePathFromCodexItem(item: Record<string, unknown> | undefined): string | null {
  if (!item || item.type !== "imageGeneration") return null;
  const status = typeof item.status === "string" ? item.status.toLowerCase() : "";
  if (status === "failed" || status === "error") return null;
  const savedPath = (item as { savedPath?: unknown }).savedPath;
  if (typeof savedPath !== "string") return null;
  const trimmed = savedPath.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * True when a turn lifecycle notification belongs to the app-server's main
 * thread. Sub-agent (collab receiver) threads stream their own `turn/started`
 * and `turn/completed` over the same connection, tagged with their own
 * `threadId`; letting those drive the provider's turn bookkeeping ends the
 * main turn early (UI drops the running indicator while streaming continues,
 * and the still-busy session becomes evictable). Notifications without a
 * `threadId`, or before the main thread id is known, are treated as main.
 */
function isMainThreadNotification(
  server: { threadId: string | null },
  params: Record<string, unknown> | undefined,
): boolean {
  const notifThreadId = typeof params?.threadId === "string" && params.threadId.length > 0
    ? params.threadId
    : undefined;
  return !notifThreadId || !server.threadId || notifThreadId === server.threadId;
}

interface PendingChildEvent {
  event: ProviderRuntimeEvent;
  nativeThreadId: string;
  nativeTurnId?: string;
  childGeneration?: number;
  executionIdAtBuffer?: string;
  eventKey?: string;
}

function nativeTurnIdFromParams(params: Record<string, unknown> | undefined): string | undefined {
  if (typeof params?.turnId === "string" && params.turnId.length > 0) return params.turnId;
  const turn = params?.turn;
  return isRecord(turn) && typeof turn.id === "string" && turn.id.length > 0 ? turn.id : undefined;
}

function nativeThreadIdFromParams(params: Record<string, unknown> | undefined): string | undefined {
  return typeof params?.threadId === "string" && params.threadId.length > 0
    ? params.threadId
    : undefined;
}

type NativeExecutionAssignment = "inserted" | "same" | "conflict";

function assignNativeExecution(
  map: Map<string, string>,
  key: string,
  executionId: string,
  conflictKeys?: Set<string>,
): NativeExecutionAssignment {
  const existingExecutionId = map.get(key);
  if (existingExecutionId === undefined) {
    map.set(key, executionId);
    return "inserted";
  }
  if (existingExecutionId === executionId) return "same";

  const diagnosticKey = `${key}\u0000${existingExecutionId}\u0000${executionId}`;
  if (!conflictKeys || (!conflictKeys.has(diagnosticKey) && conflictKeys.size < 64)) {
    conflictKeys?.add(diagnosticKey);
    logger.warn("Codex native execution mapping conflict", {
      key,
      existingExecutionId,
      executionId,
    });
  }
  return "conflict";
}

function pruneExecutionMap(map: Map<string, string>): void {
  while (map.size > 128) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}

function pruneChildGenerationMap(
  map: Map<string, { executionId: string; generation: number }>,
): void {
  while (map.size > 128) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}

function executionForDrain(state: CodexSessionState): string | undefined {
  return state.currentTurnExecutionId
    ?? (state.pendingTurnId && state.turnExecutionIdsByNativeTurn.get(state.pendingTurnId))
    ?? state.activeParentTurnExecutionId;
}

/** Whether a bounded interrupt wait expired on exactly this execution. */
function isAbandonedTurn(state: CodexSessionState, turnExecutionId: string | undefined): boolean {
  return turnExecutionId !== undefined && state.abandonedTurnExecutionId === turnExecutionId;
}

function bufferPendingChildEvent(
  state: CodexSessionState,
  event: ProviderRuntimeEvent,
  nativeThreadId: string,
  nativeTurnId: string | undefined,
  eventKey?: string,
): void {
  state.pendingChildEvents.push({
    event,
    nativeThreadId,
    ...(nativeTurnId ? { nativeTurnId } : {}),
    childGeneration: state.childExecutionGenerations.get(nativeThreadId)?.generation,
    executionIdAtBuffer: state.currentTurnExecutionId ?? state.activeParentTurnExecutionId,
    ...(eventKey ? { eventKey } : {}),
  });
  while (state.pendingChildEvents.length > MAX_PENDING_CHILD_EVENTS) {
    state.pendingChildEvents.shift();
  }
}

function childEventIdentity(event: ProviderRuntimeEvent): string | undefined {
  const evidence = codexCollaborationExtension(event.extension)?.child;
  if (!evidence) return undefined;
  if (evidence.nativeEventId) return evidence.nativeEventId;
  return `codex-child:${NodeCrypto.createHash("sha256").update(JSON.stringify([
    event.event.type,
    evidence.nativeThreadId,
    evidence.nativeTurnId ?? "",
    evidence.parentCollaborationItemId,
    evidence.nativeItemId ?? "",
    evidence.itemEventKey ?? "",
  ])).digest("hex")}`;
}

function withTurnExecutionId(event: ProviderRuntimeEvent, turnExecutionId: string | undefined): ProviderRuntimeEvent {
  if (!turnExecutionId) return event;
  return { ...event, event: { ...event.event, turnExecutionId } as AgentEvent };
}

function rememberChildEventKey(state: CodexSessionState, eventKey: string): void {
  state.deliveredChildEventKeys.add(eventKey);
  while (state.deliveredChildEventKeys.size > MAX_CHILD_EVENT_DELIVERY_KEYS) {
    const oldest = state.deliveredChildEventKeys.values().next().value as string | undefined;
    if (!oldest) return;
    state.deliveredChildEventKeys.delete(oldest);
  }
}

/** Codex adapter with native dispatch and teardown, retaining one app-server process per session. */
export class CodexProvider implements NativeApprovalReviewCapable<ProviderOperationFailed>, NativeGoalCapable<ProviderOperationFailed>, NativeSessionEvictable<ProviderOperationFailed>, ProtocolAdapter<CodexSessionState> {
  private readonly notifications = new NodeEvents.EventEmitter();

  /** Register synchronously; each release removes only its own callback. */
  on<Event extends keyof NativeProviderEvents>(event: Event, handler: (payload: NativeProviderEvents[Event]) => void): () => void {
    const callback = (payload: NativeProviderEvents[Event]) => handler(payload);
    this.notifications.on(event, callback);
    return () => { this.notifications.off(event, callback); };
  }

  private emit(event: string, payload: unknown): boolean {
    return this.notifications.emit(event, payload);
  }
  readonly id = "codex" as const;
  readonly subagentReporting = SUBAGENT_REPORTING.codex;
  /** `turn-steer` follows the cached CLI version, so it reads unsupported until the version check succeeds. */
  get descriptor() {
    const version = currentCodexVersion();
    return version !== null && meetsMinVersion(version, CODEX_TURN_STEER_MIN_VERSION)
      ? CODEX_DESCRIPTOR_WITH_STEER
      : CODEX_DESCRIPTOR_WITHOUT_STEER;
  }
  /** Codex CLI is an agentic tool with no one-shot text completion mode. */
  readonly supportsCompletion = false;
  readonly maxInputCharactersPerTurn = 16_000;

  getApprovalReviewSupport(input: {
    permissionMode: "full" | "supervised";
    interactionMode: "plan" | "build";
    requestedMode: "manual" | "automatic";
    model: string;
  }): Effect.Effect<ApprovalReviewSupport, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      if (input.permissionMode === "full") {
        return { status: "unavailable", supportedModes: ["manual"], reason: "full-access-bypasses-approval-review", liveChangeScope: "none" };
      }
      const version = yield* Effect.tryPromise({
        try: async () => checkCodexVersion((await this.codexPorts.settings.get()).cliPath, this.host.processes.run),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "getApprovalReviewSupport" }),
      });
      if (!version.ok) {
        return { status: "unavailable", supportedModes: ["manual"], reason: "provider-version-unavailable", liveChangeScope: "none" };
      }
      if (version.version !== CODEX_AUTO_REVIEW_VALIDATED_VERSION) {
        return { status: "unavailable", supportedModes: ["manual"], reason: "provider-version-unsupported", liveChangeScope: "none" };
      }
      return { status: "available", supportedModes: ["manual", "automatic"], reason: "experimental-api-enabled", liveChangeScope: "none" };
    });
  }

  /** Returns the live Codex model catalog in provider order. */
  listModels(): Effect.Effect<ProviderModelInfo[], ProviderOperationFailed> {
    return Effect.tryPromise({
      try: () => this.codexPorts.catalog.listModels(),
      catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "listModels" }),
    });
  }

  /** Reports sign-in from `codex login status`, which honors the same CODEX_HOME sessions use. */
  describeStatus(): Effect.Effect<ProviderStatusFacts, ProviderOperationFailed> {
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      const scope = yield* Scope.Scope;
      return yield* Effect.tryPromise({
        try: async () => {
          const { cliPath } = await this.codexPorts.settings.get();
          const run = createCliStatusRunner({ runProcess: this.host.processes.run, platform: this.host.runtime.platform, env: this.host.environment.snapshot(), runner: this.effectRunner, scope });
          return {
            ...await describeCodexAuth(run, cliPath),
            cli: {
              installed: await readCliStatusVersion(run, cliPath),
              managedBy: "user" as const,
              resolvedPath: await resolveCliStatusBinary(cliPath, this.host.environment.snapshot()),
              npmPackage: "@openai/codex",
            },
          };
        },
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "describeStatus" }),
      });
    }));
  }

  /** Refreshes the installed version after npm completes an update. */
  clearCliVersionCache(): void {
    clearVersionCache();
  }

  /** Return the latest Codex account rate-limit state pushed by the app-server. */
  getUsage(): Effect.Effect<ProviderUsageInfo, ProviderOperationFailed> {
    return this.warmUsageCache().pipe(Effect.mapError((error) => new ProviderOperationFailed({ cause: error.cause, provider: this.id, operation: "getUsage" })));
  }

  private emitRuntimeEvent(runtimeEvent: ProviderRuntimeEvent): void {
    const state = this.canonicalRoutingForExecution(runtimeEvent.event.threadId, runtimeEvent.event.turnExecutionId);
    const routing = state?.routing;
    if (routing && runtimeEvent.event.turnExecutionId === routing.executionId) {
      if (state.kind === "fenced") return;
      if (runtimeEvent.deliveryAttempt !== undefined && runtimeEvent.deliveryAttempt !== routing.deliveryAttempt) return;
      this.drainApprovalsAtTurnEnd(routing, runtimeEvent);
      this.canonicalEventPublisher.publish(routing, {
        ...runtimeEvent,
        deliveryAttempt: routing.deliveryAttempt,
      });
      // Native child evidence shares its parent's ordered stream and must not close the parent attempt.
      if (runtimeEvent.event.type === AgentEventType.Ended && codexCollaborationExtension(runtimeEvent.extension)?.child === undefined) state.kind = "fenced";
      return;
    }
    logger.debug("Codex event dropped without active turn routing", {
      threadId: runtimeEvent.event.threadId,
      event: runtimeEvent.event.type,
    });
  }

  private emitSessionRuntimeEvent(threadId: string, runtimeEvent: ProviderRuntimeEvent): void {
    const state = this.canonicalTurnRoutingsByThread.get(threadId);
    if (state?.kind !== "active") {
      logger.debug("Codex session event dropped without active turn routing", {
        threadId,
        event: runtimeEvent.event.type === AgentEventType.System ? runtimeEvent.event.subtype : runtimeEvent.event.type,
      });
      return;
    }
    this.emitRuntimeEvent({
      ...runtimeEvent,
      event: { ...runtimeEvent.event, turnExecutionId: state.routing.executionId },
    });
  }

  private readonly canonicalEventPublisher: CodexCanonicalEventPublisher;
  private readonly planQuestions = new CodexPlanQuestions();
  /**
   * Sessions whose last turn that sent a collaboration mode sent plan. It outlives session close,
   * because an idle eviction between the plan and the build must not leave the thread in plan mode.
   */
  private readonly planModeSessions = new Set<string>();
  /**
   * Sessions whose collaboration mode this process has set. Codex keeps plan mode across a thread
   * resume, so a resumed thread with no entry here may still be planning after a server restart.
   */
  private readonly collaborationModeSetSessions = new Set<string>();

  /** Native plan mode requires the durable question handler as well as a compatible CLI. */
  supportsNativePlanQuestions(): Effect.Effect<boolean, ProviderOperationFailed> {
    return Effect.tryPromise({
      try: async () => this.nativePlanQuestionsSupported((await this.codexPorts.settings.get()).cliPath),
      catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "supportsNativePlanQuestions" }),
    });
  }

  private async nativePlanQuestionsSupported(cliPath: string): Promise<boolean> {
    const version = await checkCodexVersion(cliPath, this.host.processes.run);
    return this.planQuestions.enabled && version.ok && meetsMinVersion(version.version, CODEX_NATIVE_PLAN_MIN_VERSION);
  }

  /** Install the server callbacks before any native planning turn is admitted. */
  bindPlanQuestions(handler: PlanQuestionHandler): void {
    this.planQuestions.bind(handler);
  }

  /** Resume the exact question request without dispatching another turn. */
  respondToPlanQuestions(threadId: string, requestId: string, answers: PlanAnswer[] | "dismiss"): Effect.Effect<boolean, ProviderOperationFailed> {
    return Effect.tryPromise({
      try: () => this.planQuestions.answer(threadId, requestId, answers),
      catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "respondToPlanQuestions" }),
    }).pipe(Effect.catch((error) => Effect.gen({ self: this }, function* () {
      if (!this.planQuestions.hasPending(`mcode-${threadId}`)) yield* this.stopSession(`mcode-${threadId}`);
      return yield* Effect.fail(error);
    })));
  }

  private drainApprovalsAtTurnEnd(routing: CodexCanonicalEventRouting, runtimeEvent: ProviderRuntimeEvent): void {
    // A sub-agent finishing shares the parent's routing but leaves the parent turn, and its approvals, live.
    if (codexCollaborationExtension(runtimeEvent.extension)?.child !== undefined) return;
    const { event } = runtimeEvent;
    if (event.type === "turnComplete" || event.type === "ended" || event.type === "error") {
      this.drainPending((entry) => entry.routing?.executionId === routing.executionId, "turn_ended");
    }
  }
  private readonly canonicalTurnRoutingsByThread = new Map<string, {
    kind: "active" | "fenced";
    routing: CodexCanonicalEventRouting;
  }>();
  private readonly pendingCanonicalTurnRoutingsByThread = new Map<string, {
    kind: "active" | "fenced";
    routing: CodexCanonicalEventRouting;
  }>();

  private canonicalRoutingForExecution(threadId: string, executionId: string | undefined) {
    const pending = this.pendingCanonicalTurnRoutingsByThread.get(threadId);
    return pending?.routing.executionId === executionId ? pending : this.canonicalTurnRoutingsByThread.get(threadId);
  }

  /** Report a failed canonical sink promptly for the exact turn attempt. */
  setCanonicalTurnDeliveryFailureHandler(
    handler: (routing: CodexCanonicalEventRouting, error: Error) => void | Promise<void>,
  ): void {
    this.canonicalEventPublisher.setFailureHandler(handler);
  }

  /** Reports acknowledged canonical delivery or its failure for one exact attempt. */
  waitForCanonicalTurnEvents(routing: CodexCanonicalEventRouting): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.tryPromise({
      try: () => this.canonicalEventPublisher.waitForExecution(routing),
      catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "waitForCanonicalTurnEvents" }),
    });
  }

  /** Stops admission for one exact parent attempt before draining its queued batches. */
  fenceCanonicalTurnEvents(routing: CodexCanonicalEventRouting, options?: { discardQueued?: boolean }): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.suspend(() => {
      const state = this.canonicalRoutingForExecution(routing.threadId, routing.executionId);
      if (!state || state.routing.turnId !== routing.turnId
        || state.routing.executionId !== routing.executionId
        || state.routing.deliveryAttempt !== routing.deliveryAttempt) return Effect.void;
      state.kind = "fenced";
      return Effect.tryPromise({
        try: () => options?.discardQueued
          ? this.canonicalEventPublisher.discardQueuedForExecution(routing)
          : this.canonicalEventPublisher.waitForExecution(routing),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "fenceCanonicalTurnEvents" }),
      });
    });
  }

  /** Drop the drained publisher queue while retaining a fence against late SDK events. */
  retireCanonicalTurnEvents(routing: CodexCanonicalEventRouting): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.suspend(() => {
      const state = this.canonicalRoutingForExecution(routing.threadId, routing.executionId);
      if (state?.kind !== "fenced" || state.routing.turnId !== routing.turnId
        || state.routing.executionId !== routing.executionId
        || state.routing.deliveryAttempt !== routing.deliveryAttempt) return Effect.void;
      return Effect.tryPromise({
        try: () => this.canonicalEventPublisher.retireExecution(routing),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "retireCanonicalTurnEvents" }),
      });
    });
  }

  /** Owns the session pool, idle eviction (with busy guard), and JobObject/kill. */
  private readonly runtime: SessionRuntime<CodexSessionState>;
  private sdkSessionIds = new Map<string, string>();
  private readonly pendingTurnRequests = new Map<string, { executionId: string; controller: AbortController; scope: Scope.Closeable }>();
  private readonly pendingRequestScopes = new WeakMap<AbortSignal, Scope.Closeable>();
  private liveSessionIds = new Set<string>();
  /** Pending host-side permission approvals keyed by requestId. */
  private pendingPermissions = new Map<string, PendingPermissionEntry>();
  /** When true, active mappers spool output chunks to artifacts immediately. */
  private outputTruncationMode = false;
  /** Active goal state mirrored from native Codex goal RPCs and notifications. */
  private goalsBySession = new Map<string, GoalState>();
  /** Last account rate limits pushed by the Codex app-server. */
  private usageInfo: ProviderUsageInfo = { providerId: "codex", quotaCategories: [] };
  private usageWarmup: Effect.Effect<ProviderUsageInfo, ProviderOperationFailed> | null = null;
  private lastUsageWarmupAt = 0;
  /** Goal objectives waiting for a Codex app-server thread to exist. */
  private pendingGoalObjectives = new Map<string, string>();
  /**
   * Turn input + options carried from `sendTurn` to `spawn` so a freshly
   * spawned session can run its first turn. The runtime's `acquire` only hands
   * back the state, so the per-turn payload is staged here keyed by sessionId.
   */
  private pendingSpawnTurns = new Map<
    string,
    {
      input: CodexTurnInput;
      turnOptions: CodexTurnOptions;
      turnExecutionId: string;
      turnId: string;
      deliveryAttempt: number;
      resumeRequired: boolean;
      signal: AbortSignal;
    }
  >();
  /** Guards callbacks before pool registration and after a retry replaces the app-server. */
  private activeCodexServers = new Map<string, CodexAppServer>();
  /**
   * The session each app-server was spawned for. Output a server wrote belongs to that session even
   * after it leaves the pool: teardown removes it before the pipe is read to its end, and the turn's
   * remaining output and real end still need their execution identity.
   */
  private readonly codexServerSessions = new WeakMap<CodexAppServer, CodexSessionState>();
  private readonly childMetadataFetches = new WeakMap<CodexSessionState, Map<string, { stop: () => void; done: Promise<void> }>>();
  /** Browser scope staged only until a fresh main app-server process starts. */
  private pendingBrowserAccess = new Map<string, {
    stage: BrowserAutomationSessionLeaseStage;
    workspaceId: string;
    permissionCapability: "observe" | "interact" | "privileged";
  }>();

  private readonly effectRunner: BoundaryRunner<never>;
  private readonly effectScope: Scope.Closeable;

  constructor(
    private readonly host: ProviderHostPorts,
    private readonly codexPorts: CodexProviderPorts,
    idleSessionTtlMs: number,
    private readonly stopDrainReuseTimeoutMs: number = STOP_DRAIN_REUSE_TIMEOUT_MS,
  ) {
    this.effectRunner = host.effect.codexLifecycle?.runner ?? host.effect.runner;
    this.effectScope = host.effect.codexLifecycle ? Scope.forkUnsafe(host.effect.codexLifecycle.scope) : Scope.makeUnsafe();
    this.canonicalEventPublisher = new CodexCanonicalEventPublisher(host.events, this.effectRunner);
    this.canonicalEventPublisher.setBackpressureHandler((threadId, paused) => {
      // Active servers include one still in its handshake, which the session pool does not list yet.
      for (const [sessionId, server] of this.activeCodexServers) {
        if (this.threadIdForSession(sessionId) !== threadId) continue;
        if (paused) server.pauseOutput();
        else server.resumeOutput();
      }
    });
    this.runtime = new SessionRuntime<CodexSessionState>(this, {
      effect: { runner: this.effectRunner },
      providerId: this.id, occupancy: host.occupancy,
      jobObject: {
        isWindowsJob: false,
        assign: () => false,
        setDescription: () => undefined,
      },
      envService: { getEnv: () => ({ ...this.host.environment.snapshot() }) },
      idleTtlMs: idleSessionTtlMs,
    });
    host.effect.codexLifecycle?.own(() => this.effectRunner.run(Effect.result(this.shutdown())).then((result) => {
      if (Result.isFailure(result)) throw result.failure.cause;
    }));
  }

  /**
   * Primes the provider-owned Codex usage cache from a throwaway app-server.
   * Consumers still read through getUsage(); this only fills the shared source
   * before any real Codex session emits rate-limit notifications.
   */
  warmUsageCache(force = false): Effect.Effect<ProviderUsageInfo, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      if (!force && this.usageInfo.quotaCategories.length > 0) return this.usageInfo;
      const now = Date.now();
      if (!force && now - this.lastUsageWarmupAt < USAGE_WARMUP_RETRY_MS) {
        return this.usageInfo;
      }
      if (this.usageWarmup) return yield* this.usageWarmup;

      this.lastUsageWarmupAt = now;
      const warmup = yield* Effect.cached(this.fetchUsageViaWarmup().pipe(
        Effect.onInterrupt(() => Effect.sync(() => { this.lastUsageWarmupAt = 0; })),
        Effect.ensuring(Effect.sync(() => { this.usageWarmup = null; })),
      ));
      this.usageWarmup = warmup;
      return yield* warmup;
    });
  }

  private fetchUsageViaWarmup(): Effect.Effect<ProviderUsageInfo, ProviderOperationFailed> {
    return Effect.tryPromise({
      try: async (signal) => {
        const { cliPath } = await this.codexPorts.settings.get();
        signal.throwIfAborted();
        const result = await warmCodexAppServer(cliPath, this.host.runtime.platform, this.host.processes.open,
          USAGE_WARMUP_TIMEOUT_MS, () => ({ ...this.host.environment.snapshot() }), signal);
        signal.throwIfAborted();
        if (result.rateLimitsPayload !== undefined) this.applyUsageSnapshot(result.rateLimitsPayload, undefined, "replace");
        return this.usageInfo;
      },
      catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "warmUsageCache" }),
    });
  }

  private applyUsageSnapshot(
    payload: unknown,
    threadId?: string,
    mode: "merge" | "replace" = "merge",
  ): boolean {
    const mappedUsage = mapCodexRateLimitsToUsage(payload);
    const nextUsage = mode === "replace"
      ? mappedUsage
      : mergeCodexUsageInfo(this.usageInfo, mappedUsage);
    if (isSameProviderUsageInfo(this.usageInfo, nextUsage)) return false;

    this.usageInfo = nextUsage;
    if (threadId) {
      this.emitRuntimeEvent(providerRuntimeEvent({
        type: AgentEventType.QuotaUpdate,
        threadId,
        providerId: "codex",
        categories: this.usageInfo.quotaCategories,
      } satisfies AgentEvent));
    }
    return true;
  }

  private clearUsageCache(): void {
    this.usageInfo = { providerId: "codex", quotaCategories: [] };
    this.lastUsageWarmupAt = 0;
  }

  private refreshUsageFromServer(server: CodexAppServer, threadId: string): void {
    const readRateLimits = (server as { readRateLimits?: () => Promise<unknown> }).readRateLimits;
    if (!readRateLimits) return;
    void readRateLimits.call(server)
      .then((payload) => this.applyUsageSnapshot(payload, threadId, "replace"))
      .catch((err: unknown) => {
        logger.debug("Codex account rate-limit read failed", { error: String(err) });
      });
  }

  /** Switch Codex mapper output buffering for active and future sessions. */
  setOutputTruncationMode(enabled: boolean): void {
    if (this.outputTruncationMode === enabled) return;
    this.outputTruncationMode = enabled;
    for (const state of this.runtime.states()) {
      state.mapper.setOutputTruncationMode(enabled);
    }
  }

  /** Convert an Mcode session id into the owning thread id. */
  private threadIdFromSession(sessionId: string): string {
    return sessionId.startsWith("mcode-") ? sessionId.slice(6) : sessionId;
  }

  /** Check Codex CLI availability and minimum version without applying caller policy. */
  private async checkCodexCliPreflight(cliPath: string): Promise<CodexCliPreflightResult> {
    const versionResult = await checkCodexVersion(cliPath, this.host.processes.run);
    if (!versionResult.ok) {
      return { ok: false, reason: "unavailable", error: versionResult.error };
    }
    if (!meetsMinVersion(versionResult.version, CODEX_MIN_VERSION)) {
      return { ok: false, reason: "unsupported", version: versionResult.version };
    }
    return { ok: true, version: versionResult.version };
  }

  /** Emit a failed turn's error and terminal events, optionally deferring Ended. */
  private emitTurnFailure(
    threadId: string,
    error: string,
    failure: TurnFailure,
    outcome?: CodexEndedOutcome,
    emitEnded = true,
    turnExecutionId?: string,
  ): AgentEvent | undefined {
    this.emitRuntimeEvent(providerRuntimeEvent({
      type: AgentEventType.Error,
      threadId,
      error,
      failure,
      ...(turnExecutionId ? { turnExecutionId } : {}),
    } satisfies AgentEvent));
    if (!turnExecutionId) return undefined;
    const ended = {
      type: AgentEventType.Ended,
      threadId,
      ...(outcome ? { outcome } : {}),
      turnExecutionId,
    } satisfies AgentEvent;
    if (emitEnded) this.emitRuntimeEvent(providerRuntimeEvent(ended));
    return ended;
  }

  /** Reports a local mcode MCP setup failure without changing turn lifecycle state. */
  private emitMcodeStartupFailure(
    threadId: string,
    serverThreadId: string,
    error: string,
  ): void {
    this.emitSessionRuntimeEvent(threadId, providerRuntimeEvent({
      type: AgentEventType.McpServerStartupStatus,
      threadId,
      providerId: this.id,
      serverThreadId,
      name: "mcode",
      status: "failed",
      error,
    } satisfies AgentEvent));
  }

  /** Convert a native Codex goal into Mcode's provider-neutral goal state. */
  private mapCodexGoal(sessionId: string, goal: ThreadGoal, turnId?: string | null): GoalState {
    return {
      threadId: this.threadIdFromSession(sessionId),
      objective: goal.objective,
      status: goal.status,
      tokenBudget: goal.tokenBudget,
      tokensUsed: goal.tokensUsed,
      timeUsedSeconds: goal.timeUsedSeconds,
      createdAt: goal.createdAt,
      updatedAt: goal.updatedAt,
      providerId: "codex",
      source: "codex",
      turnId: turnId ?? null,
      controls: {
        canInspect: true,
        canClear: goal.status !== "complete",
      },
    };
  }

  /** Build a provisional Codex goal state before the app-server thread exists. */
  private provisionalGoalState(sessionId: string, objective: string): GoalState {
    const now = Date.now();
    const existing = this.goalsBySession.get(sessionId);
    return {
      threadId: this.threadIdFromSession(sessionId),
      objective,
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: existing
        ? Math.max(0, Math.floor((now - existing.createdAt) / 1000))
        : 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      providerId: "codex",
      source: "codex",
      controls: {
        canInspect: true,
        canClear: true,
      },
    };
  }

  /** Mirror goal events from the mapper into the provider cache. */
  private recordGoalEvent(sessionId: string, event: AgentEvent): void {
    if (event.type === AgentEventType.GoalUpdated) {
      if (isGoalOpen(event.goal)) {
        this.goalsBySession.set(sessionId, event.goal);
      } else {
        this.goalsBySession.delete(sessionId);
        this.pendingGoalObjectives.delete(sessionId);
      }
      return;
    }
    if (event.type === AgentEventType.GoalCleared) {
      this.goalsBySession.delete(sessionId);
      this.pendingGoalObjectives.delete(sessionId);
    }
  }

  /** Emit a goal update and update the local mirror. */
  private emitGoalUpdated(sessionId: string, goal: GoalState): void {
    if (isGoalOpen(goal)) {
      this.goalsBySession.set(sessionId, goal);
    } else {
      this.goalsBySession.delete(sessionId);
    }
    this.emitRuntimeEvent(providerRuntimeEvent({
      type: AgentEventType.GoalUpdated,
      threadId: goal.threadId ?? this.threadIdFromSession(sessionId),
      goal,
    } satisfies AgentEvent));
  }

  /** Emit a goal clear and update the local mirror. */
  private emitGoalCleared(
    sessionId: string,
    reason: "cleared" | "rollback" | "completed",
  ): void {
    this.goalsBySession.delete(sessionId);
    this.pendingGoalObjectives.delete(sessionId);
    this.emitRuntimeEvent(providerRuntimeEvent({
      type: AgentEventType.GoalCleared,
      threadId: this.threadIdFromSession(sessionId),
      providerId: "codex",
      reason,
    } satisfies AgentEvent));
  }

  /** Evict idle Codex sessions while preserving admitted and active turns. */
  shedMemoryPressure(level: MemoryPressureLevel, isThreadProtected: (threadId: string) => boolean = () => false): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      const result = yield* Effect.tryPromise({
        try: () => this.runtime.evictNonBusy(`memory-pressure:${level}`, (sessionId) => isThreadProtected(this.threadIdForSession(sessionId))),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "shedMemoryPressure" }),
      });
      logger.info("Codex session pool shed memory pressure", {
        level,
        before: result.before,
        after: result.after,
        evicted: result.evicted.length,
      });
    });
  }

  /**
   * Set a native Codex thread goal. If the app-server thread has not started
   * yet, queue the objective and apply it immediately before the first turn.
   */
  setGoal(sessionId: string, condition: string): Effect.Effect<GoalState, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      this.pendingGoalObjectives.set(sessionId, condition);
      const provisional = this.provisionalGoalState(sessionId, condition);
      this.goalsBySession.set(sessionId, provisional);

      const state = this.runtime.get(sessionId);
      if (!state?.server.isAlive) {
        return provisional;
      }

      const nativeGoal = yield* Effect.tryPromise({
        try: () => state.server.setGoal(condition),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "setGoal" }),
      });
      const goal = this.mapCodexGoal(sessionId, nativeGoal);
      this.pendingGoalObjectives.delete(sessionId);
      this.goalsBySession.set(sessionId, goal);
      return goal;
    });
  }

  /** Mirror the title to a known native Codex thread. */
  setSessionTitle(target: { sessionId: string; nativeSessionId: string | null; cwd: string }, title: string): Effect.Effect<void> {
    return Effect.promise(async () => {
    const { sessionId } = target;
    // Only a live runtime delivers: thread/name/set needs a thread loaded in the app-server, so target.nativeSessionId alone is not enough.
    const state = this.runtime.get(sessionId);
    if (!state?.server.threadId) return;
    try {
      await state.server.setSessionTitle(title);
    } catch (error) {
      logger.warn("Codex session title update failed", { sessionId, error: String(error) });
    }
    });
  }

  /** Clear a native Codex thread goal or any queued objective. */
  clearGoal(sessionId: string): Effect.Effect<boolean, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      const hadPending = this.pendingGoalObjectives.delete(sessionId);
      const hadLocal = this.goalsBySession.delete(sessionId);
      const state = this.runtime.get(sessionId);
      if (!state?.server.isAlive) {
        return hadPending || hadLocal;
      }
      const cleared = yield* Effect.tryPromise({
        try: () => state.server.clearGoal(),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "clearGoal" }),
      });
      return cleared || hadPending || hadLocal;
    });
  }

  /** Read the active native Codex thread goal, falling back to queued state. */
  getGoal(sessionId: string): Effect.Effect<GoalState | undefined, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      const state = this.runtime.get(sessionId);
      if (!state?.server.isAlive) {
        const cachedGoal = this.goalsBySession.get(sessionId);
        return isGoalOpen(cachedGoal) ? cachedGoal : undefined;
      }
      const nativeGoal = yield* Effect.tryPromise({
        try: () => state.server.getGoal(),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "getGoal" }),
      });
      if (!nativeGoal) {
        this.goalsBySession.delete(sessionId);
        return undefined;
      }
      const goal = this.mapCodexGoal(sessionId, nativeGoal);
      if (!isGoalOpen(goal)) {
        this.goalsBySession.delete(sessionId);
        return undefined;
      }
      this.goalsBySession.set(sessionId, goal);
      return goal;
    });
  }

  /** Return active goal lookup metadata without spawning inactive Codex sessions. */
  getGoalLookup(sessionId: string): Effect.Effect<GoalLookupResult, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      const state = this.runtime.get(sessionId);
      if (!state?.server.isAlive) {
        const cachedGoal = this.goalsBySession.get(sessionId);
        return {
          goal: isGoalOpen(cachedGoal) ? cachedGoal : null,
          authoritative: false,
          source: "codex-cache",
          reason: "not-materialized",
        };
      }

      const nativeGoal = yield* Effect.tryPromise({
        try: () => state.server.getGoal(),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "getGoalLookup" }),
      });
      if (!nativeGoal) {
        this.goalsBySession.delete(sessionId);
        return {
          goal: null,
          authoritative: true,
          source: "codex-native",
        };
      }

      const goal = this.mapCodexGoal(sessionId, nativeGoal);
      if (!isGoalOpen(goal)) {
        this.goalsBySession.delete(sessionId);
        return {
          goal: null,
          authoritative: true,
          source: "codex-native",
          reason: "closed",
        };
      }

      this.goalsBySession.set(sessionId, goal);
      return {
        goal,
        authoritative: true,
        source: "codex-native",
      };
    });
  }

  /**
   * Starts or continues a session by sending a message to the Codex app-server.
   * For new sessions, spawns a subprocess and runs the JSON-RPC handshake first.
   * The method returns immediately; events stream via the `event` EventEmitter channel.
   */
  sendTurn(req: TurnRequest<"codex">): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.uninterruptibleMask((restore) => Effect.gen({ self: this }, function* () {
      this.supersedeWaitingCodexRequest(req);
      const scope = Scope.forkUnsafe(this.effectScope);
      const pending = yield* Effect.acquireRelease(Effect.sync(() => ({
        executionId: req.turnExecutionId, controller: new AbortController(), scope,
      })), (request) => Effect.sync(() => request.controller.abort())).pipe(Scope.provide(scope));
      this.pendingTurnRequests.set(req.sessionId, pending);
      const signal = pending.controller.signal;
      this.pendingRequestScopes.set(signal, scope);
      let dispatched = false;
      const dispatch = Effect.gen({ self: this }, function* () {
        yield* Effect.tryPromise({ try: () => this.prepareCanonicalCodexRequest(req), catch: (cause) => cause });
        yield* Effect.try({ try: () => signal.throwIfAborted(), catch: (cause) => cause });
        const turn = yield* Effect.tryPromise({ try: () => this.prepareCodexTurn(req, signal), catch: (cause) => cause });
        if (!turn) return;
        if (this.consumePendingCodexStop(turn)) return;
        const existing = yield* Effect.tryPromise({ try: () => this.reconcileCodexSession(turn), catch: (cause) => cause });
        yield* Effect.try({ try: () => signal.throwIfAborted(), catch: (cause) => cause });
        const reusable = this.isReusableCodexSession(existing, turn.sandbox);
        const canStart = yield* Effect.tryPromise({ try: () => this.canStartCodexTurn(turn, reusable), catch: (cause) => cause });
        if (!canStart) return;
        yield* Effect.try({ try: () => signal.throwIfAborted(), catch: (cause) => cause });
        this.stageCodexTurn(turn);
        const state = yield* Effect.tryPromise({ try: () => this.acquireCodexTurn(turn), catch: (cause) => cause });
        if (!state) return;
        dispatched = this.finishAcquiredCodexTurn(turn, state, existing, reusable);
      });
      yield* restore(dispatch).pipe(Effect.catch((cause) => Effect.suspend(() => {
        if (!signal.aborted) return Effect.fail(new ProviderOperationFailed({ cause, provider: this.id, operation: "sendTurn" }));
        this.releaseStagedCodexTurn(req.sessionId, signal);
        this.emitCancelledCodexRequest(req);
        return Effect.void;
      })), Effect.onInterrupt(() => Effect.sync(() => {
        pending.controller.abort();
        this.releaseStagedCodexTurn(req.sessionId, signal);
        this.emitCancelledCodexRequest(req);
      })), Effect.ensuring(Effect.sync(() => {
        if (!dispatched) this.releasePendingCodexRequest(req.sessionId, signal);
      })));
    }));
  }

  /**
   * A request that has not started its native turn yet, such as one waiting behind a stuck turn's
   * interrupt, was let go by the server when it admits the next turn. It ends cancelled now, while
   * its routing is still reachable, because the next request takes over its routing and staging.
   */
  private supersedeWaitingCodexRequest(next: TurnRequest<"codex">): void {
    const waiting = this.pendingTurnRequests.get(next.sessionId);
    if (!waiting || waiting.executionId === next.turnExecutionId) return;
    // A request whose native turn is running is the turn the next request interrupts and replaces.
    if (this.runtime.get(next.sessionId)?.currentTurnExecutionId === waiting.executionId) return;
    waiting.controller.abort();
    this.releaseStagedCodexTurn(next.sessionId, waiting.controller.signal);
    this.emitCancelledCodexRequest({ threadId: next.threadId, turnExecutionId: waiting.executionId });
  }

  private bindCanonicalCodexRequest(request: TurnRequest<"codex">): void {
    const threadId = this.threadIdForSession(request.sessionId);
    this.pendingCanonicalTurnRoutingsByThread.set(threadId, { kind: "active", routing: {
      threadId, turnId: request.turnId, executionId: request.turnExecutionId, deliveryAttempt: request.deliveryAttempt ?? 1,
    } });
  }

  private async prepareCanonicalCodexRequest(request: TurnRequest<"codex">): Promise<void> {
    this.bindCanonicalCodexRequest(request);
    const state = this.runtime.get(request.sessionId);
    if (state) state.nextTurnExecutionId = request.turnExecutionId;
    if (state && this.isBusy(state)) return;
    await this.activateCanonicalCodexRequest(request);
  }

  private async activateCanonicalCodexRequest(request: TurnRequest<"codex">): Promise<void> {
    const threadId = this.threadIdForSession(request.sessionId);
    await this.activateCodexTurnRouting(threadId, request.turnExecutionId);
  }

  private async prepareCodexTurn(request: TurnRequest<"codex">, signal: AbortSignal): Promise<PreparedCodexTurn | undefined> {
    const settings = await this.codexPorts.settings.get();
    const nativePlan = this.mayUseCollaborationMode(request) && await this.nativePlanQuestionsSupported(settings.cliPath);
    signal.throwIfAborted();
    if (request.resumeFrom !== undefined) this.sdkSessionIds.set(request.sessionId, request.resumeFrom);
    const threadId = this.threadIdForSession(request.sessionId);
    const input = await this.resolveCodexTurnInput(request, threadId);
    signal.throwIfAborted();
    if (!input) return undefined;
    return {
      request,
      signal,
      threadId,
      input,
      cliPath: settings.cliPath,
      sandbox: this.codexSandbox(request.permissionMode, request.approvalReviewMode === "automatic" ? "auto_review" : "user"),
      browserPermissionCapability: providerBrowserPermissionCapability(request.permissionMode, request.interactionMode),
      turnOptions: this.codexTurnOptions(request, nativePlan),
    };
  }

  private threadIdForSession(sessionId: string): string {
    return sessionId.startsWith("mcode-") ? sessionId.slice(6) : sessionId;
  }

  private codexSandbox(permissionMode: string, reviewer: CodexTurnOptions["approvalsReviewer"]): SandboxMode {
    if (permissionMode === "full") return "danger-full-access";
    return permissionMode === "supervised" && reviewer !== "auto_review" ? "read-only" : "workspace-write";
  }

  private async resolveCodexTurnInput(request: TurnRequest<"codex">, threadId: string): Promise<CodexTurnInput | undefined> {
    if (isCodexCompactCommand(request.message, request.attachments, request.mentions ?? [])) return { kind: "compact" };
    const skillCatalog = await this.codexSkillCatalog(request.message, request.cwd);
    try {
      return await buildCodexInput(request.message, request.attachments, skillCatalog, request.mentions ?? []);
    } catch (error) {
      if (!(error instanceof CodexPromptResolutionError)) throw error;
      logger.debug("Codex prompt expansion failed", { promptName: error.promptName, cause: error.cause instanceof Error ? error.cause.message : String(error.cause) });
      this.emitTurnFailure(threadId, error.message, { kind: "fatal" }, undefined, true, request.turnExecutionId);
      return undefined;
    }
  }

  private async codexSkillCatalog(message: string, cwd: string) {
    const nativeSkills = this.codexPorts.catalog.currentSkills(cwd);
    const invocation = parseCodexSlashInvocation(message);
    const prompts = invocation?.requestedName.startsWith("prompts:")
      ? (await this.codexPorts.catalog.refreshCustomPrompts()).prompts
      : this.codexPorts.catalog.currentPrompts();
    return [...nativeSkills, ...prompts];
  }

  /** Turn admission resolves the Fast default and omits it for models without Fast, so absent means standard. */
  private codexTurnOptions(request: TurnRequest<"codex">, nativePlan: boolean): CodexTurnOptions {
    const fastMode = request.providerOptions.fastMode === true;
    const effort = request.reasoningLevel;
    return {
      model: request.model || undefined,
      approvalsReviewer: request.approvalReviewMode === "automatic" ? "auto_review" : "user",
      ...(effort ? { effort } : {}),
      ...(fastMode ? { serviceTier: "priority" } : {}),
      ...this.codexCollaborationOptions(request, nativePlan),
    };
  }

  private recordCollaborationMode(sessionId: string, mode: "plan" | "default" | undefined): void {
    if (!mode) return;
    this.collaborationModeSetSessions.add(sessionId);
    if (mode === "plan") this.planModeSessions.add(sessionId);
    else this.planModeSessions.delete(sessionId);
  }

  /** Other turns skip the version gate, so each send still checks the CLI exactly once. */
  private mayUseCollaborationMode(request: TurnRequest<"codex">): boolean {
    return Boolean(request.planTurn)
      || this.planModeSessions.has(request.sessionId)
      || (request.resumeFrom !== undefined && !this.collaborationModeSetSessions.has(request.sessionId));
  }

  private codexCollaborationOptions(request: TurnRequest<"codex">, nativePlan: boolean): Pick<CodexTurnOptions, "collaborationMode"> {
    if (!nativePlan || !this.mayUseCollaborationMode(request)) return {};
    return {
      collaborationMode: {
        mode: request.planTurn ? "plan" : "default",
        settings: { model: request.model, reasoning_effort: request.reasoningLevel ?? null, developer_instructions: null },
      },
    };
  }

  private async reconcileCodexSession(turn: PreparedCodexTurn): Promise<CodexSessionState | undefined> {
    const existing = this.runtime.get(turn.request.sessionId);
    if (this.requiresBrowserSessionRestart(existing, turn)) {
      await this.runtime.stop(turn.request.sessionId);
      return undefined;
    }
    if (existing && existing.server.isAlive && existing.sandboxMode !== turn.sandbox) this.restartCodexSessionForSandbox(existing, turn);
    return existing;
  }

  private requiresBrowserSessionRestart(existing: CodexSessionState | undefined, turn: PreparedCodexTurn): boolean {
    return Boolean(existing && this.host.browser.isConfigured() && (existing.workspaceId !== turn.request.workspaceId || existing.browserPermissionCapability !== turn.browserPermissionCapability || (existing.browserCredential && existing.browserCredential.expiresAt <= Date.now())));
  }

  private restartCodexSessionForSandbox(existing: CodexSessionState, turn: PreparedCodexTurn): void {
    const sessionId = turn.request.sessionId;
    logger.info("Codex session restarted due to permission mode change", { sessionId, from: existing.sandboxMode, to: turn.sandbox });
    this.drainPending((entry) => entry.sessionId === sessionId);
    this.sdkSessionIds.delete(sessionId);
    void this.runtime.stop(sessionId).catch((error: unknown) => {
      logger.warn("Codex session kill on permission change failed", { error: String(error) });
    });
  }

  private isReusableCodexSession(existing: CodexSessionState | undefined, sandbox: string): existing is CodexSessionState {
    return Boolean(existing && existing.server.isAlive && existing.sandboxMode === sandbox);
  }

  private async canStartCodexTurn(turn: PreparedCodexTurn, reusable: boolean): Promise<boolean> {
    if (reusable) return true;
    const preflight = await this.checkCodexCliPreflight(turn.cliPath);
    // A Stop during the probe cancels the request; a late probe failure must not publish as a fatal error.
    turn.signal.throwIfAborted();
    if (preflight.ok) return true;
    const error = preflight.reason === "unavailable" ? preflight.error : `Codex CLI version ${preflight.version} is not supported. Minimum required: ${CODEX_MIN_VERSION}. Update with: npm install -g @openai/codex`;
    this.emitTurnFailure(turn.threadId, error, { kind: "fatal" }, undefined, true, turn.request.turnExecutionId);
    return false;
  }

  private stageCodexTurn(turn: PreparedCodexTurn): void {
    const { request } = turn;
    const sessionId = request.sessionId;
    this.pendingSpawnTurns.set(sessionId, { input: turn.input, turnOptions: turn.turnOptions, turnExecutionId: request.turnExecutionId, turnId: request.turnId, deliveryAttempt: request.deliveryAttempt ?? 1, resumeRequired: request.resumeRequired === true, signal: turn.signal });
    if (!this.host.browser.isConfigured()) return;
    const stage = this.host.browser.stage({ providerId: this.id, providerSessionId: request.resumeFrom ?? sessionId, mcodeSessionId: sessionId, threadId: request.threadId, workspaceId: request.workspaceId, permissionCapability: turn.browserPermissionCapability });
    const previous = this.pendingBrowserAccess.get(sessionId);
    if (previous) this.host.browser.release(previous.stage.leaseId);
    this.pendingBrowserAccess.set(sessionId, { stage, workspaceId: request.workspaceId, permissionCapability: turn.browserPermissionCapability });
  }

  private async retirePreviousCanonicalTurn(threadId: string): Promise<void> {
    const state = this.canonicalTurnRoutingsByThread.get(threadId);
    if (!state) return;
    this.canonicalTurnRoutingsByThread.set(threadId, { kind: "fenced", routing: state.routing });
    await this.canonicalEventPublisher.retireExecution(state.routing);
    if (this.canonicalTurnRoutingsByThread.get(threadId)?.routing === state.routing) {
      this.canonicalTurnRoutingsByThread.delete(threadId);
    }
  }

  private async acquireCodexTurn(turn: PreparedCodexTurn): Promise<CodexSessionState | undefined> {
    const { request, threadId } = turn;
    try {
      return await this.runtime.acquire({ sessionId: request.sessionId, threadId, cwd: request.cwd, permissionMode: request.permissionMode, resumeFrom: request.resumeFrom !== undefined ? this.sdkSessionIds.get(request.sessionId) : undefined, signal: turn.signal });
    } catch (error) {
      if (turn.signal.aborted) throw error;
      this.releaseStagedCodexTurn(request.sessionId, turn.signal);
      const message = error instanceof Error ? error.message : String(error);
      logger.error("CodexAppServer start failed", { sessionId: request.sessionId, error: message });
      this.emitTurnFailure(threadId, message, classifyCodexLocalFailure(error), undefined, true, request.turnExecutionId);
      return undefined;
    }
  }

  private releaseStagedCodexTurn(sessionId: string, signal?: AbortSignal): void {
    if (signal && this.pendingSpawnTurns.get(sessionId)?.signal !== signal) return;
    this.pendingSpawnTurns.delete(sessionId);
    const stagedBrowser = this.pendingBrowserAccess.get(sessionId);
    this.pendingBrowserAccess.delete(sessionId);
    if (stagedBrowser) this.host.browser.release(stagedBrowser.stage.leaseId);
  }

  private finishAcquiredCodexTurn(turn: PreparedCodexTurn, state: CodexSessionState, existing: CodexSessionState | undefined, reusable: boolean): boolean {
    const sessionId = turn.request.sessionId;
    state.mapper.setApprovalReviewVisible(
      turn.request.permissionMode !== "full" && turn.request.approvalReviewMode === "automatic",
    );
    this.runtime.recordUsage(sessionId);
    const stagedBrowser = this.pendingBrowserAccess.get(sessionId);
    this.pendingBrowserAccess.delete(sessionId);
    if (state === existing && stagedBrowser) this.host.browser.release(stagedBrowser.stage.leaseId);
    if (this.consumePendingCodexStop(turn)) return false;
    if (reusable && this.pendingSpawnTurns.delete(sessionId)) this.runReusedCodexTurn(turn, state);
    return true;
  }

  private consumePendingCodexStop(turn: PreparedCodexTurn): boolean {
    const sessionId = turn.request.sessionId;
    const state = this.runtime.get(sessionId);
    if (!turn.signal.aborted && state?.cancelledTurnExecutionId !== turn.request.turnExecutionId) return false;
    logger.info("Pending stop consumed, cancelling staged Codex turn", { sessionId });
    this.releaseStagedCodexTurn(sessionId, turn.signal);
    if (state) state.cancelledTurnExecutionId = turn.request.turnExecutionId;
    this.emitCancelledCodexRequest(turn.request);
    return true;
  }

  private emitCancelledCodexRequest(request: Pick<TurnRequest<"codex">, "threadId" | "turnExecutionId">): void {
    this.emitRuntimeEvent(providerRuntimeEvent({ type: AgentEventType.Ended, threadId: request.threadId,
      turnExecutionId: request.turnExecutionId, outcome: "cancelled" } satisfies AgentEvent));
  }

  private releasePendingCodexRequest(sessionId: string, signal: AbortSignal): void {
    const pending = this.pendingTurnRequests.get(sessionId);
    if (pending?.controller.signal === signal) this.pendingTurnRequests.delete(sessionId);
    const scope = this.pendingRequestScopes.get(signal);
    if (!scope) return;
    this.pendingRequestScopes.delete(signal);
    void this.effectRunner.run(Scope.close(scope, Exit.void));
  }

  private runReusedCodexTurn(turn: PreparedCodexTurn, state: CodexSessionState): void {
    state.lastUsedAt = Date.now();
    state.nextTurnExecutionId = turn.request.turnExecutionId;
    state.turnDiffRouting = { turnId: turn.request.turnId, turnExecutionId: turn.request.turnExecutionId, deliveryAttempt: turn.request.deliveryAttempt ?? 1 };
    state.turnDiffRevision = 0;
    void this.dispatchReusedCodexTurn(turn, state).catch((error: unknown) => {
      if (turn.signal.aborted) this.emitCancelledCodexRequest(turn.request);
      else this.emitTurnFailure(turn.threadId, error instanceof Error ? error.message : String(error), classifyCodexLocalFailure(error), "errored", true, turn.request.turnExecutionId);
      this.releaseStagedCodexTurn(turn.request.sessionId, turn.signal);
      this.releasePendingCodexRequest(turn.request.sessionId, turn.signal);
    });
  }

  /**
   * Start the turn on the warm session once the turn it replaces has ended. A user Stop's drain is
   * awaited as it is; otherwise a still-running turn is interrupted here. Either wait is bounded by
   * {@link STOP_DRAIN_REUSE_TIMEOUT_MS}. When it expires, the old turn is abandoned and the session
   * discarded without a second interrupt, and this turn respawns through the staged-turn path
   * rather than queueing `turn/start` behind an interrupt that may never produce `turn/completed`.
   * The respawn resumes the same native thread, so it waits for the old process's teardown: at once
   * if it exits on its first signal, otherwise until the kill's termination and output-drain bounds
   * expire (up to 5 s more on POSIX, 7 s on Windows), even if the process never confirms exit.
   * A failed interrupt discards the session only if the old turn is still running.
   */
  private async dispatchReusedCodexTurn(turn: PreparedCodexTurn, state: CodexSessionState): Promise<void> {
    const sessionId = turn.request.sessionId;
    if (this.consumePendingCodexStop(turn)) { this.releasePendingCodexRequest(sessionId, turn.signal); return; }
    const drain = this.codexReuseDrain(state);
    if (drain) {
      const drained = await this.waitWithDeadline(
        () => drain.then((settled) => settled ? "settled" as const : "timedOut" as const, () => "failed" as const),
        this.stopDrainReuseTimeoutMs,
        "timedOut",
      );
      if (drained === "timedOut") state.abandonedTurnExecutionId = state.currentTurnExecutionId;
      if (this.consumePendingCodexStop(turn)) { this.releasePendingCodexRequest(sessionId, turn.signal); return; }
      const pooled = this.runtime.get(sessionId);
      if (drained === "timedOut" || !this.isCurrentCodexSession(sessionId, state) || this.isBusy(state)) {
        // The drain wedged or the session was replaced mid-wait; teardown
        // failure must not lose the staged turn, so respawn regardless. Only
        // discard when the pool still holds this entry — a concurrent send may
        // have already spawned a replacement under the same sessionId.
        if (pooled === state) {
          await (async () => {
            if (this.planQuestions.hasPending(sessionId)) await this.expireNativeQuestions(sessionId);
            if (this.runtime.get(sessionId) !== undefined) await this.runtime.stop(sessionId);
          })().catch((error: unknown) => {
            logger.warn("Codex draining-session discard failed", {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
        turn.signal.throwIfAborted();
        this.stageCodexTurn(turn);
        await this.acquireCodexTurn(turn);
        return;
      }
    } else if (!this.isCurrentCodexSession(sessionId, state)) {
      // The entry was evicted between acquire and dispatch; a turn started on
      // the dead state would be silently dropped, so re-stage and respawn.
      this.stageCodexTurn(turn);
      await this.acquireCodexTurn(turn);
      return;
    }
    await this.runTurnAfterGoal(sessionId, turn.threadId, state.server, turn.input, turn.turnOptions, turn.request.turnExecutionId, turn.signal);
  }

  /**
   * Spawns a fresh Codex app-server session: version-checked CLI launch, the
   * JSON-RPC handshake, mapper + event wiring, and the first turn for the
   * staged payload. Captures the owned native PID so SessionRuntime can force
   * termination when graceful close stalls.
   */
  async spawn(args: SpawnArgs): Promise<SpawnResult<CodexSessionState>> {
    const context = await this.prepareCodexSpawn(args);
    const { mcode, threadId } = context;
    const mcodeInstructions = this.codexSpawnInstructions(context);

    const server = this.createCodexAppServer(context, mcodeInstructions);
    const mapper = this.createCodexEventMapper(threadId, context.sessionId, context.cliPath);
    this.activeCodexServers.set(context.sessionId, server);
    // The pause belongs to the thread, so a server replacing one paused mid-backlog starts paused.
    if (this.canonicalEventPublisher.isStreamPaused(threadId)) server.pauseOutput();
    const startupScope = Scope.forkUnsafe(this.effectScope);
    try {
      this.attachCodexServerEvents(context, server, mapper);
      const mcodeStartup = mcode ? await this.effectRunner.run(observeCodexMcodeStartup(server).pipe(Scope.provide(startupScope))) : undefined;
      const mcodeStartupOutcome = await this.startCodexAppServer(context, server, mcodeStartup);
      this.reportCodexMcodeSetupFailure(context, server, mcodeStartupOutcome);
      await this.verifyCodexMcodeMcpSetup(context, server, mcodeStartup, mcodeStartupOutcome);
      this.refreshUsageFromServer(server, threadId);

      this.attachCodexThreadIdentity(context, server, mapper);
      const state = this.createCodexSessionState(context, server, mapper);
      this.codexServerSessions.set(server, state);
      this.scheduleStagedCodexTurn(context, server);

      return { state, pids: server.pid === undefined ? [] : [server.pid] };
    } catch (error) {
      if (this.activeCodexServers.get(context.sessionId) === server) this.activeCodexServers.delete(context.sessionId);
      throw error;
    } finally {
      await this.effectRunner.run(Scope.close(startupScope, Exit.void));
    }
  }

  private async prepareCodexSpawn(args: SpawnArgs): Promise<CodexSpawnContext> {
    const settings = await this.codexPorts.settings.get();
    const pendingSpawn = this.pendingSpawnTurns.get(args.sessionId);
    const sandbox = this.codexSandbox(args.permissionMode, pendingSpawn?.turnOptions.approvalsReviewer);
    const browserAccess = this.pendingBrowserAccess.get(args.sessionId);
    const issuedGrant = browserAccess ? this.host.browser.issue(browserAccess.stage) : null;
    this.pendingBrowserAccess.delete(args.sessionId);
    const closeMcode = this.codexMcodeSessionCloser(args.sessionId);
    const mcodeSetup = await this.attachCodexMcode(args, closeMcode);
    const browserGrant = this.releaseUnlistedBrowserGrant(issuedGrant, mcodeSetup.mcode);
    const spawnEnv = { ...args.env };
    if (mcodeSetup.mcode) spawnEnv[CODEX_MCODE_TOKEN_ENV] = mcodeSetup.mcode.token;
    return {
      args,
      cliPath: settings.cliPath,
      sessionId: args.sessionId,
      threadId: args.threadId,
      cwd: args.cwd,
      resumeFrom: args.resumeFrom,
      sandbox,
      approvalPolicy: CODEX_APPROVAL_POLICY_BY_SANDBOX[sandbox],
      pendingSpawn,
      stagedExecutionId: pendingSpawn?.turnExecutionId,
      browserAccess,
      mcode: mcodeSetup.mcode,
      mcodeSetupError: mcodeSetup.setupError,
      closeMcode,
      browserGrant,
      spawnEnv,
    };
  }

  /**
   * `sessionId` must be the id the Browser lease was staged under, or the mcode
   * server finds no lease and lists no Browser tools. A failed attach drops both
   * toolkits rather than failing a session that can still run.
   */
  private async attachCodexMcode(
    args: SpawnArgs,
    close: () => Promise<void>,
  ): Promise<CodexMcodeSetup> {
    try {
      const mcode = await this.host.mcode.attach({ providerId: this.id, sessionId: args.sessionId, threadId: args.threadId, threadControl: true });
      if (!mcode) logger.warn("Codex mcode MCP server is unavailable; continuing without Mcode tools", { threadId: args.threadId });
      return { mcode, setupError: undefined };
    } catch (error) {
      await close();
      return { mcode: null, setupError: error instanceof Error ? error.message : String(error) };
    }
  }

  /** A Browser grant the server does not list would sit unused until it expires, so release it. */
  private releaseUnlistedBrowserGrant(
    grant: ProviderBrowserLeaseGrant | null,
    mcode: ProviderMcodeAttachment | null,
  ): ProviderBrowserLeaseGrant | null {
    if (!grant || mcode?.toolkits.browser) return grant;
    this.host.browser.release(grant.leaseId);
    return null;
  }

  private codexMcodeSessionCloser(sessionId: string): () => Promise<void> {
    let closed = false;
    return async () => {
      if (closed) return;
      closed = true;
      try {
        await this.host.mcode.close(sessionId);
      } catch (error) {
        logger.warn("Codex mcode session close failed", { sessionId, error: error instanceof Error ? error.message : String(error) });
      }
    };
  }

  private codexSpawnInstructions(context: CodexSpawnContext): readonly McodeInstructionSection[] {
    const spawnModel = context.pendingSpawn?.turnOptions.model;
    // Luna variants lack Ultra orchestration, so a nested spawn must route to the same-generation Sol.
    const nestedDelegationModel = spawnModel?.endsWith("-luna") ? spawnModel.replace(/-luna$/, "-sol") : undefined;
    return buildMcodeInstructionSections({
      toolkits: { ...(context.mcode?.toolkits ?? NO_MCODE_TOOLKITS), browser: Boolean(context.mcode?.toolkits.browser && context.browserGrant) },
      nestedDelegationModel,
    });
  }

  private createCodexAppServer(
    context: CodexSpawnContext,
    instructionSections: readonly McodeInstructionSection[],
  ): CodexAppServer {
    return new CodexAppServer({
      scope: this.host.effect.codexLifecycle?.scope,
      cliPath: context.cliPath,
      platform: this.host.runtime.platform,
      workingDirectory: context.cwd,
      model: undefined,
      sandbox: context.sandbox,
      approvalPolicy: context.approvalPolicy,
      resumeThreadId: context.resumeFrom || undefined,
      requireResume: context.pendingSpawn?.resumeRequired === true,
      instructionSections,
      questionResolved: params => this.planQuestions.resolved(context.sessionId, params),
      questionHandler: async request => {
        const state = this.runtime.get(context.sessionId);
        const nativeThreadId = state?.server.threadId;
        const nativeTurnId = state?.currentNativeTurnId;
        if (!nativeThreadId || !nativeTurnId) return request.cancel();
        await this.planQuestions.request(context.sessionId, context.threadId, nativeThreadId, nativeTurnId, request);
      },
      approvalHandler: context.approvalPolicy !== "never"
        ? (request) => this.handleApprovalRequest(context.sessionId, context.threadId, request)
        : undefined,
      processAttachment: this.host.processes,
      processLauncher: (command, args, options) => this.host.processes.spawnStdio({
        command, args, ...options, provider: "codex", purpose: "session", threadId: context.threadId,
      }),
      getSpawnEnv: () => ({ ...context.spawnEnv }),
      configOverrides: this.codexAppServerConfigOverrides(context),
    });
  }

  private codexAppServerConfigOverrides({ mcode, browserGrant }: CodexSpawnContext): string[] {
    if (!mcode) return [];
    const overrides = [
      `mcp_servers.${mcode.serverName}.url=${JSON.stringify(mcode.url)}`,
      `mcp_servers.${mcode.serverName}.bearer_token_env_var=${JSON.stringify(CODEX_MCODE_TOKEN_ENV)}`,
    ];
    // The bundled Browser plugin would duplicate the Browser toolkit the mcode server now serves.
    if (browserGrant) overrides.push('plugins."browser@openai-bundled".enabled=false');
    return overrides;
  }

  private createCodexEventMapper(threadId: string, sessionId: string, cliPath: string): CodexEventMapper {
    const version = currentCodexVersion(cliPath);
    const supportsBackgroundCommands = version !== null && meetsMinVersion(version, CODEX_BACKGROUND_TERMINALS_MIN_VERSION);
    const mapper = new CodexEventMapper(threadId, undefined, (event) => {
      const state = this.runtime.get(sessionId);
      const nativeTurnId = event.nativeTurnId;
      const bound = state?.mapper === mapper ? this.nativeTurnAttempt(state, nativeTurnId) : undefined;
      this.emit("file_mutation_start", {
        threadId: event.threadId,
        ...(bound ? { turnExecutionId: bound.executionId, deliveryAttempt: bound.deliveryAttempt } : {}),
        toolCallId: event.toolCallId,
        toolName: event.toolName, toolInput: event.toolInput,
      } satisfies ProviderFileMutationStart);
    }, supportsBackgroundCommands);
    mapper.setOutputTruncationMode(this.outputTruncationMode);
    this.emitSessionRuntimeEvent(threadId, mapper.sessionStartedEvent());
    return mapper;
  }

  private attachCodexServerEvents(context: CodexSpawnContext, server: CodexAppServer, mapper: CodexEventMapper): void {
    if (this.host.processes.acknowledgeOutput) {
      server.on("outputProcessed", () => {
        void this.host.processes.acknowledgeOutput?.(context.threadId, () => {
          const routing = this.canonicalTurnRoutingsByThread.get(context.threadId)?.routing;
          return routing ? this.canonicalEventPublisher.waitForExecution(routing) : Promise.resolve();
        })?.catch((error: unknown) => logger.error("Replay output acknowledgement failed", { error: String(error) }));
      });
    }
    server.setNotificationProjection((notification) => {
      if (!notification) {
        if (!this.routesCodexServerOutput(context.sessionId, server)) return;
        return mapper.mapNotification(undefined).then((events) => {
          if (!this.routesCodexServerOutput(context.sessionId, server)) return;
          for (const event of events) this.emitRuntimeEvent(event);
        });
      }
      return this.projectCodexServerNotification(context, server, mapper, notification);
    });
    server.on("fatal", (error: string) => {
      void this.handleCodexServerFatal(context, server, mapper, error, { kind: server.lastFatalKind }).catch((failure: unknown) => {
        logger.error("Codex fatal event handling failed", { errorType: failure instanceof Error ? failure.name : "unknown" });
      });
    });
    this.attachFatalDrain(context.sessionId, server);
    server.on("exit", () => {
      // Only evict when this server is still the pooled one — a drained
      // session's replacement may already own the sessionId.
      if (!server.isAlive && this.runtime.get(context.sessionId)?.server === server) {
        void this.runtime.stop(context.sessionId);
      }
    });
  }

  private projectCodexServerNotification(
    context: CodexSpawnContext,
    server: CodexAppServer,
    mapper: CodexEventMapper,
    notification: CodexNotification,
  ): void | Promise<void> {
    // Native lifecycle listeners must still receive this notification when optional mapping,
    // narration or an artifact write fails, so the failure stays with this one notification.
    const logFailure = (error: unknown) => {
      logger.warn("Codex notification projection failed", { sessionId: context.sessionId,
        method: notification.method, errorType: error instanceof Error ? error.name : "unknown" });
    };
    try {
      const projection = this.handleCodexServerNotification(context, server, mapper, notification);
      if (projection instanceof Promise) return projection.catch(logFailure);
    } catch (error) {
      logFailure(error);
    }
  }

  private handleCodexServerNotification(
    context: CodexSpawnContext,
    server: CodexAppServer,
    mapper: CodexEventMapper,
    notification: CodexNotification,
  ): void | Promise<void> {
    const rawNotification = notification;
    const entry = this.codexServerSessions.get(server);
    if (!this.routesCodexServerOutput(context.sessionId, server)) return;
    const mainNotification = isMainThreadNotification(server, rawNotification.params);
    const nativeThreadId = nativeThreadIdFromParams(rawNotification.params);
    const nativeTurnId = nativeTurnIdFromParams(rawNotification.params);
    if (this.completeCodexBackgroundCommand(entry, notification)) return;
    // Reject old main-turn events before they can reset the shared mapper for a new dispatch.
    // Discarding the save queue can resume the pipe with many deltas still buffered.
    if (this.rejectsCodexNotification(entry, notification, mainNotification, nativeTurnId)) return;
    this.updateApprovalFileChanges(context.sessionId, rawNotification, mainNotification);
    this.handleCodexUsageNotification(rawNotification, server, context.threadId);
    const replayThreadId = this.bindCodexTurnStarted(entry, rawNotification.method, mainNotification, nativeThreadId, nativeTurnId);
    const attemptBeforeMapping = this.codexNotificationAttempt(entry);
    const projection = this.mapCodexNotificationEvents(context.threadId, notification, mapper, rawNotification);
    const publish = (events: ProviderRuntimeEvent[]) => {
      if (!this.routesCodexServerOutput(context.sessionId, server)
        || !this.canPublishCodexNotification(entry, attemptBeforeMapping, notification, mainNotification, nativeTurnId)) return;
      this.bindReceiverThreadExecution(entry, mapper, rawNotification.method, mainNotification, nativeThreadId, nativeTurnId);
      const executionId = this.codexNotificationExecutionId(entry, mainNotification, nativeThreadId, nativeTurnId);
      this.emitCodexTurnDiff(entry, rawNotification, mainNotification, nativeTurnId, executionId);
      // Spawn context belongs to the first turn; reused sessions must own later startup diagnostics themselves.
      const startupExecutionId = rawNotification.method === "mcpServer/startupStatus/updated"
        ? entry ? this.executionForCodexMainThread(entry, true, undefined) : context.stagedExecutionId
        : undefined;
      this.deliverCodexNotificationEvents({ entry, sessionId: context.sessionId, mapper, mappedEvents: events, mainNotification, nativeThreadId, nativeTurnId, eventExecutionId: executionId, startupEventExecutionId: startupExecutionId });
      if (entry && replayThreadId) this.replayPendingChildEvents(entry, context.sessionId, replayThreadId);
      this.fetchCompletedChildMetadata(context.sessionId, context.threadId, server, mapper, rawNotification.method, nativeThreadId, executionId);
      this.handleDiscoveredCodexChildren({ entry, sessionId: context.sessionId, threadId: context.threadId, server, mapper, notification: rawNotification, nativeThreadId, nativeTurnId, eventExecutionId: executionId });
    };
    if (projection instanceof Promise) return projection.then(publish);
    publish(projection);
  }

  private rejectsCodexNotification(entry: CodexSessionState | undefined, notification: CodexNotification,
    mainNotification: boolean, nativeTurnId: string | undefined): boolean {
    return mainNotification && (!this.isCurrentCodexMainTurn(entry, nativeTurnId)
      || this.isFencedCodexDelta(entry, notification, nativeTurnId));
  }

  private codexNotificationAttempt(entry: CodexSessionState | undefined) {
    if (!entry) return undefined;
    return { executionId: entry.currentTurnExecutionId, deliveryAttempt: entry.turnDiffRouting?.deliveryAttempt };
  }

  private canPublishCodexNotification(entry: CodexSessionState | undefined,
    before: ReturnType<CodexProvider["codexNotificationAttempt"]>, notification: CodexNotification,
    mainNotification: boolean, nativeTurnId: string | undefined): boolean {
    const after = this.codexNotificationAttempt(entry);
    return before?.executionId === after?.executionId && before?.deliveryAttempt === after?.deliveryAttempt
      && !this.rejectsCodexNotification(entry, notification, mainNotification, nativeTurnId);
  }

  /**
   * A spawned server's output routes to its own session, pooled or not, until its output ends, so
   * the binding needs no removal. An artifact write can outlast kill's output drain, so projection
   * checks again before it publishes. Before the session exists, only the server still being
   * spawned for the session routes, so a failed spawn stays quiet.
   */
  private routesCodexServerOutput(sessionId: string, server: CodexAppServer): boolean {
    if (server.outputEnded) return false;
    return this.codexServerSessions.has(server) || this.activeCodexServers.get(sessionId) === server;
  }

  private isCurrentCodexMainTurn(entry: CodexSessionState | undefined, nativeTurnId: string | undefined): boolean {
    if (!entry || !nativeTurnId) return true;
    const knownExecutionId = entry.turnExecutionIdsByNativeTurn.get(nativeTurnId);
    return (!knownExecutionId || knownExecutionId === entry.currentTurnExecutionId)
      && this.matchesCurrentCodexAttempt(entry, nativeTurnId);
  }

  private isFencedCodexDelta(
    entry: CodexSessionState | undefined,
    notification: CodexNotification,
    nativeTurnId: string | undefined,
  ): boolean {
    if (!entry || !CODEX_STREAMING_DELTA_METHODS.has(notification.method)) return false;
    const executionId = this.codexNotificationExecutionId(entry, true, undefined, nativeTurnId);
    const state = this.canonicalRoutingForExecution(entry.threadId, executionId);
    return state?.kind === "fenced" && state.routing.executionId === executionId;
  }

  private matchesCurrentCodexAttempt(entry: CodexSessionState, nativeTurnId: string | undefined): boolean {
    const nativeAttempt = this.nativeTurnAttempt(entry, nativeTurnId);
    return !nativeAttempt || nativeAttempt.deliveryAttempt === entry.turnDiffRouting?.deliveryAttempt;
  }

  /** Subscribe to complete native turn diffs without routing their bytes through renderer events. */
  onTurnDiff(handler: (event: ProviderTurnDiffUpdate) => void): () => void {
    const callback = (event: ProviderTurnDiffUpdate) => handler(event);
    this.notifications.on("turn_diff", callback);
    return () => { this.notifications.off("turn_diff", callback); };
  }

  /** Push a complete native aggregate only after its Mcode execution binding is authoritative. */
  private emitCodexTurnDiff(
    entry: CodexSessionState | undefined,
    notification: { method?: string; params?: Record<string, unknown> },
    mainNotification: boolean,
    nativeTurnId: string | undefined,
    executionId: string | undefined,
  ): void {
    if (notification.method !== "turn/diff/updated" || !mainNotification || !entry?.turnDiffRouting) return;
    if (!nativeTurnId || nativeTurnId !== entry.currentNativeTurnId || executionId !== entry.turnDiffRouting.turnExecutionId) return;
    const revision = ++entry.turnDiffRevision;
    this.emit("turn_diff", {
      ...entry.turnDiffRouting,
      revision,
      ...nativeTurnDiffEvidence(notification.params?.diff),
    } satisfies ProviderTurnDiffUpdate);
  }

  private async handleCodexServerFatal(
    context: CodexSpawnContext,
    server: CodexAppServer,
    mapper: CodexEventMapper,
    error: string,
    failure: TurnFailure,
  ): Promise<void> {
    if (this.activeCodexServers.get(context.sessionId) !== server) return;
    logger.error("CodexAppServer fatal", { sessionId: context.sessionId, error, breadcrumb: server.lastTransportBreadcrumb });
    const entry = this.runtime.get(context.sessionId);
    const executionId = entry?.activeParentTurnExecutionId ?? context.stagedExecutionId;
    const emit = this.codexFatalEmitter(entry, executionId);
    const questionsExpired = this.planQuestions.hasPending(context.sessionId);
    // runtime.stop defers its work by a microtask and its interrupt reports provider_lost on a
    // dead transport, so the terminal event must be emitted before any await to win.
    const expiry = questionsExpired ? this.expireNativeQuestions(context.sessionId) : undefined;
    this.projectCodexAssistantBoundary(mapper, context.sessionId, emit);
    if (questionsExpired && entry && executionId) {
      emit({ type: AgentEventType.Ended, threadId: context.threadId, turnExecutionId: executionId, outcome: "interrupted" });
    } else {
      this.emitCodexTransportFailure(context.threadId, error, failure, executionId, emit);
    }
    if (this.runtime.get(context.sessionId)?.server === server) {
      void this.runtime.stop(context.sessionId);
    }
    await expiry;
  }

  private codexFatalEmitter(entry: CodexSessionState | undefined, executionId: string | undefined): (event: AgentEvent) => void {
    const attempt = entry ? this.nativeTurnAttempt(entry, entry.currentNativeTurnId) : undefined;
    const deliveryAttempt = attempt?.executionId === executionId ? attempt?.deliveryAttempt : undefined;
    return event => {
      const runtimeEvent = providerRuntimeEvent(executionId ? { ...event, turnExecutionId: executionId } : event);
      this.emitRuntimeEvent({ ...runtimeEvent, ...(deliveryAttempt !== undefined ? { deliveryAttempt } : {}) });
    };
  }

  private emitCodexTransportFailure(threadId: string, error: string, failure: TurnFailure, executionId: string | undefined, emit: (event: AgentEvent) => void): void {
    if (!executionId) {
      this.emitTurnFailure(threadId, error, failure, "errored", true, executionId);
      return;
    }
    emit({ type: AgentEventType.Error, threadId, error, failure });
    emit({ type: AgentEventType.Ended, threadId, turnExecutionId: executionId, outcome: "errored" });
  }

  private projectCodexAssistantBoundary(mapper: CodexEventMapper, sessionId: string, emit: (event: AgentEvent) => void): void {
    try {
      for (const event of mapper.drainPendingAssistantBoundary(false)) emit(event);
    } catch (error) {
      // Text projection is optional; terminal notification and process cleanup are independent.
      logger.warn("Codex assistant boundary projection failed", { sessionId,
        errorType: error instanceof Error ? error.name : typeof error });
    }
  }

  private async startCodexAppServer(
    context: CodexSpawnContext,
    server: CodexAppServer,
    startup: CodexMcodeStartup | undefined,
  ): Promise<CodexMcodeStartupOutcome | undefined> {
    try {
      return await this.startCodexAppServerWithMcp(server, startup);
    } catch (error) {
      if (context.browserGrant) this.host.browser.release(context.browserGrant.leaseId);
      startup?.cancel();
      await context.closeMcode();
      if (startup) await server.kill().catch(() => undefined);
      throw error;
    } finally {
      delete context.spawnEnv[CODEX_MCODE_TOKEN_ENV];
      this.pendingBrowserAccess.delete(context.sessionId);
    }
  }

  private async startCodexAppServerWithMcp(
    server: CodexAppServer,
    startup: CodexMcodeStartup | undefined,
  ): Promise<CodexMcodeStartupOutcome | undefined> {
    if (!startup) {
      await server.start();
      return undefined;
    }
    const [, outcome] = await Promise.all([server.start(), startup.promise]);
    return outcome;
  }

  private reportCodexMcodeSetupFailure(
    context: CodexSpawnContext,
    server: CodexAppServer,
    outcome: CodexMcodeStartupOutcome | undefined,
  ): void {
    if (context.mcodeSetupError) {
      this.emitMcodeStartupFailure(context.threadId, server.threadId ?? context.threadId, context.mcodeSetupError);
      return;
    }
    if (outcome?.status === "timeout") {
      this.emitMcodeStartupFailure(context.threadId, server.threadId ?? context.threadId, outcome.error);
    }
  }

  private async verifyCodexMcodeMcpSetup(
    context: CodexSpawnContext,
    server: CodexAppServer,
    startup: CodexMcodeStartup | undefined,
    outcome: CodexMcodeStartupOutcome | undefined,
  ): Promise<void> {
    if (!context.mcode || outcome?.status !== "ready") return;
    try {
      const effectiveConfig = await server.readConfig(context.cwd);
      if (!hasCodexMcodeMcp(effectiveConfig)) throw new Error("Codex app-server did not register mcode in effective configuration");
    } catch (error) {
      startup?.cancel();
      await context.closeMcode();
      this.emitMcodeStartupFailure(context.threadId, server.threadId ?? context.threadId, error instanceof Error ? error.message : String(error));
    }
  }

  private attachCodexThreadIdentity(context: CodexSpawnContext, server: CodexAppServer, mapper: CodexEventMapper): void {
    server.on("threadIdChanged", (newThreadId: string) => {
      if (this.activeCodexServers.get(context.sessionId) === server) this.recordCodexThreadIdentity(context, mapper, newThreadId);
    });
    if (server.resumeFailed) {
      logger.warn("Codex session context lost; resume failed, started fresh thread", { sessionId: context.sessionId });
      this.emitSessionRuntimeEvent(context.threadId, providerRuntimeEvent({ type: AgentEventType.System, threadId: context.threadId, subtype: "context_lost" } satisfies AgentEvent));
    }
    if (server.threadId) this.recordCodexThreadIdentity(context, mapper, server.threadId);
  }

  private recordCodexThreadIdentity(context: CodexSpawnContext, mapper: CodexEventMapper, nativeThreadId: string): void {
    mapper.setMainCodexThreadId(nativeThreadId);
    this.sdkSessionIds.set(context.sessionId, nativeThreadId);
    this.emitSessionRuntimeEvent(context.threadId, providerRuntimeEvent({ type: AgentEventType.System, threadId: context.threadId, subtype: "sdk_session_id:" + nativeThreadId } satisfies AgentEvent));
  }

  private createCodexSessionState(context: CodexSpawnContext, server: CodexAppServer, mapper: CodexEventMapper): CodexSessionState {
    const state: CodexSessionState = {
      sessionId: context.sessionId, threadId: context.threadId, cwd: context.cwd, server, mapper,
      nextTurnExecutionId: this.pendingSpawnTurns.get(context.sessionId)?.turnExecutionId,
      lastUsedAt: Date.now(), sandboxMode: context.sandbox, runTurnSeq: 0, pendingTurnId: null,
      turnBindingPhase: "idle", turnStartResponsePending: false, turnExecutionIdsByNativeTurn: new Map(), turnDeliveryAttemptsByNativeTurn: new Map(),
      nativeThreadExecutionIds: new Map(), nativeExecutionConflictKeys: new Set(), childExecutionGenerations: new Map(), turnDiffRevision: 0,
      nextChildGeneration: 0, pendingChildEvents: [], deliveredChildEventKeys: new Set(),
      workspaceId: context.browserAccess?.workspaceId ?? "unknown-workspace",
      browserPermissionCapability: context.browserAccess?.permissionCapability ?? "interact",
    };
    if (context.browserGrant) {
      state.browserCredential = { credentialId: context.browserGrant.credentialId, expiresAt: context.browserGrant.expiresAt };
      state.browserLeaseId = context.browserGrant.leaseId;
    }
    this.liveSessionIds.add(context.sessionId);
    return state;
  }

  private scheduleStagedCodexTurn(context: CodexSpawnContext, server: CodexAppServer): void {
    const staged = this.pendingSpawnTurns.get(context.sessionId);
    if (!staged || staged.signal.aborted) return;
    this.pendingSpawnTurns.delete(context.sessionId);
    const pending = this.pendingTurnRequests.get(context.sessionId);
    if (!pending || pending.controller.signal !== staged.signal) return;
    this.effectRunner.start(Effect.callback<void>((resume) => {
      const timer = setImmediate(() => {
        this.startStagedCodexTurn(context, server, staged);
        resume(Effect.void);
      });
      return Effect.sync(() => clearImmediate(timer));
    }).pipe(Effect.forkIn(pending.scope, { startImmediately: true }), Effect.flatMap(Fiber.join)));
  }

  private startStagedCodexTurn(
    context: CodexSpawnContext,
    server: CodexAppServer,
    staged: { input: CodexTurnInput; turnOptions: CodexTurnOptions; turnExecutionId: string; turnId: string; deliveryAttempt: number; signal: AbortSignal },
  ): void {
    const state = this.runtime.get(context.sessionId);
    if (!state || state.server !== server) { this.releasePendingCodexRequest(context.sessionId, staged.signal); return; }
    if (staged.signal.aborted || state.cancelledTurnExecutionId === staged.turnExecutionId) {
      this.emitRuntimeEvent(providerRuntimeEvent({ type: AgentEventType.Ended, threadId: context.threadId,
        turnExecutionId: staged.turnExecutionId, outcome: "cancelled" } satisfies AgentEvent));
      this.releasePendingCodexRequest(context.sessionId, staged.signal);
      return;
    }
    state.turnDiffRouting = { turnId: staged.turnId, turnExecutionId: staged.turnExecutionId, deliveryAttempt: staged.deliveryAttempt };
    state.turnDiffRevision = 0;
    void this.runTurnAfterGoal(context.sessionId, context.threadId, server, staged.input, staged.turnOptions, staged.turnExecutionId, staged.signal);
  }

  private handleCodexUsageNotification(
    notification: { method?: string; params?: Record<string, unknown> },
    server: CodexAppServer,
    threadId: string,
  ): void {
    if (notification.method === "account/rateLimits/updated") this.applyUsageSnapshot(notification.params, threadId);
    if (notification.method === "account/updated") {
      this.clearUsageCache();
      this.refreshUsageFromServer(server, threadId);
    }
  }

  private bindCodexTurnStarted(
    state: CodexSessionState | undefined,
    method: string | undefined,
    mainNotification: boolean,
    nativeThreadId: string | undefined,
    nativeTurnId: string | undefined,
  ): string | undefined {
    if (!state || method !== "turn/started") return undefined;
    if (mainNotification) {
      this.bindMainCodexTurnStarted(state, nativeTurnId);
      return undefined;
    }
    return this.bindChildCodexTurnStarted(state, nativeThreadId, nativeTurnId);
  }

  private bindMainCodexTurnStarted(state: CodexSessionState, nativeTurnId: string | undefined): void {
    const executionId = state.nextTurnExecutionId ?? state.currentTurnExecutionId ?? state.activeParentTurnExecutionId;
    if (executionId) state.activeParentTurnExecutionId = executionId;
    if (nativeTurnId && executionId && state.currentTurnExecutionId === executionId) {
      this.bindMainNativeTurnStart(state, nativeTurnId, executionId);
    }
    state.nextTurnExecutionId = undefined;
    void this.cancelChildMetadata(state);
    for (const generation of state.childExecutionGenerations.values()) delete generation.activityItemId;
  }

  private bindMainNativeTurnStart(state: CodexSessionState, nativeTurnId: string, executionId: string): void {
    if (state.turnStartResponsePending) {
      state.pendingTurnStartNotification = { nativeTurnId, executionId };
      return;
    }
    if (state.currentNativeTurnId === nativeTurnId) {
      state.pendingTurnId = nativeTurnId;
      state.turnBindingPhase = "bound";
      return;
    }
    if (state.turnExecutionIdsByNativeTurn.get(nativeTurnId) === executionId) {
      state.currentNativeTurnId = nativeTurnId;
      state.pendingTurnId = nativeTurnId;
      state.turnBindingPhase = "bound";
      return;
    }
    if (state.turnExecutionIdsByNativeTurn.has(nativeTurnId)) {
      assignNativeExecution(state.turnExecutionIdsByNativeTurn, nativeTurnId, executionId, state.nativeExecutionConflictKeys);
    }
  }

  private bindChildCodexTurnStarted(
    state: CodexSessionState,
    nativeThreadId: string | undefined,
    nativeTurnId: string | undefined,
  ): string | undefined {
    if (!state.activeParentTurnExecutionId) return undefined;
    const child = nativeThreadId ? state.childExecutionGenerations.get(nativeThreadId) : undefined;
    const executionId = child?.executionId;
    const replayThreadId = nativeTurnId && executionId && nativeThreadId
      ? this.bindChildNativeTurnStart(state, nativeThreadId, nativeTurnId, executionId, child.deliveryAttempt)
      : undefined;
    pruneExecutionMap(state.nativeThreadExecutionIds);
    pruneExecutionMap(state.turnExecutionIdsByNativeTurn);
    this.pruneNativeTurnAttempts(state);
    return replayThreadId;
  }

  private bindChildNativeTurnStart(state: CodexSessionState, nativeThreadId: string, nativeTurnId: string, executionId: string, deliveryAttempt?: number): string | undefined {
    const assignment = assignNativeExecution(state.turnExecutionIdsByNativeTurn, nativeTurnId, executionId, state.nativeExecutionConflictKeys);
    return assignment === "conflict" || !this.rememberNativeTurnAttempt(state, nativeTurnId, executionId, deliveryAttempt)
      ? undefined : nativeThreadId;
  }

  private mapCodexNotificationEvents(
    threadId: string,
    notification: CodexNotification,
    mapper: CodexEventMapper,
    rawNotification: { method?: string; params?: Record<string, unknown> },
  ): ProviderRuntimeEvent[] | Promise<ProviderRuntimeEvent[]> {
    const generatedImageEvents = this.mapGeneratedImageEvents(threadId, notification).map((event) => providerRuntimeEvent(event));
    const projection = mapper.mapValidatedNotification(notification);
    const complete = ({ events: mapperEvents }: { events: ProviderRuntimeEvent[] }) => {
      for (const event of mapperEvents) {
        if (event.planCapture) this.emit("plan_captured", { threadId, ...event.planCapture });
      }
      const events = [...generatedImageEvents, ...mapperEvents];
      diag.emit("codex.wire", { th: threadId }, () => {
        const method = rawNotification.method ?? "";
        return {
          method,
          raw: summarizeCodexNotificationParams(method, rawNotification.params),
          mapped: summarizeAgentEventsForTrace(events.map((event) => event.event)),
        };
      });
      return events;
    };
    return projection instanceof Promise ? projection.then(complete) : complete(projection);
  }

  private bindReceiverThreadExecution(
    state: CodexSessionState | undefined,
    mapper: CodexEventMapper,
    method: string | undefined,
    mainNotification: boolean,
    nativeThreadId: string | undefined,
    nativeTurnId: string | undefined,
  ): void {
    if (!state || !nativeThreadId || mainNotification || !mapper.hasReceiverThread(nativeThreadId) || !state.activeParentTurnExecutionId) return;
    state.nativeThreadExecutionIds.set(nativeThreadId, state.activeParentTurnExecutionId);
    if (nativeTurnId && method === "turn/started") {
      const assignment = assignNativeExecution(state.turnExecutionIdsByNativeTurn, nativeTurnId, state.activeParentTurnExecutionId, state.nativeExecutionConflictKeys);
      if (assignment !== "conflict") this.rememberNativeTurnAttempt(state, nativeTurnId, state.activeParentTurnExecutionId, state.childExecutionGenerations.get(nativeThreadId)?.deliveryAttempt);
    }
  }

  private nativeTurnAttempt(state: CodexSessionState, nativeTurnId: string | undefined): { executionId: string; deliveryAttempt: number } | undefined {
    if (!nativeTurnId || state.nativeExecutionConflictKeys.has(nativeTurnId)) return undefined;
    const executionId = state.turnExecutionIdsByNativeTurn.get(nativeTurnId);
    const deliveryAttempt = state.turnDeliveryAttemptsByNativeTurn.get(nativeTurnId);
    return executionId && deliveryAttempt !== undefined ? { executionId, deliveryAttempt } : undefined;
  }

  private rememberNativeTurnAttempt(state: CodexSessionState, nativeTurnId: string, executionId: string, deliveryAttempt: number | undefined): boolean {
    if (deliveryAttempt === undefined) return true;
    if (state.turnExecutionIdsByNativeTurn.get(nativeTurnId) !== executionId) return false;
    const existing = state.turnDeliveryAttemptsByNativeTurn.get(nativeTurnId);
    if (existing !== undefined && existing !== deliveryAttempt) return false;
    state.turnDeliveryAttemptsByNativeTurn.set(nativeTurnId, deliveryAttempt);
    return true;
  }

  private pruneNativeTurnAttempts(state: CodexSessionState): void {
    for (const nativeTurnId of state.turnDeliveryAttemptsByNativeTurn.keys()) {
      if (!state.turnExecutionIdsByNativeTurn.has(nativeTurnId)) state.turnDeliveryAttemptsByNativeTurn.delete(nativeTurnId);
    }
  }

  private codexNotificationExecutionId(
    state: CodexSessionState | undefined,
    mainNotification: boolean,
    nativeThreadId: string | undefined,
    nativeTurnId: string | undefined,
  ): string | undefined {
    if (!state) return undefined;
    return this.executionForCodexNativeTurn(state, nativeTurnId)
      ?? this.executionForCodexReceiverThread(state, mainNotification, nativeThreadId, nativeTurnId)
      ?? this.executionForCodexMainThread(state, mainNotification, nativeTurnId);
  }

  private executionForCodexNativeTurn(state: CodexSessionState, nativeTurnId: string | undefined): string | undefined {
    return nativeTurnId ? state.turnExecutionIdsByNativeTurn.get(nativeTurnId) : undefined;
  }

  private executionForCodexReceiverThread(
    state: CodexSessionState,
    mainNotification: boolean,
    nativeThreadId: string | undefined,
    nativeTurnId: string | undefined,
  ): string | undefined {
    if (nativeTurnId || mainNotification || !nativeThreadId) return undefined;
    return state.nativeThreadExecutionIds.get(nativeThreadId);
  }

  private executionForCodexMainThread(state: CodexSessionState, mainNotification: boolean, nativeTurnId: string | undefined): string | undefined {
    if (!mainNotification || !state.currentTurnExecutionId || state.turnBindingPhase === "idle") return undefined;
    if (!nativeTurnId || state.turnStartResponsePending || nativeTurnId === state.currentNativeTurnId) return state.currentTurnExecutionId;
    return undefined;
  }

  private deliverCodexNotificationEvents(args: {
    entry: CodexSessionState | undefined;
    sessionId: string;
    mapper: CodexEventMapper;
    mappedEvents: ProviderRuntimeEvent[];
    mainNotification: boolean;
    nativeThreadId: string | undefined;
    nativeTurnId: string | undefined;
    eventExecutionId: string | undefined;
    startupEventExecutionId: string | undefined;
  }): void {
    for (const event of args.mappedEvents) {
      if (args.entry && args.nativeTurnId && args.mainNotification && event.event.type === AgentEventType.ToolBackgrounded) {
        this.holdCodexBackgroundCommand(args.entry, args.nativeTurnId, args.eventExecutionId, event.event);
      }
      this.deliverCodexNotificationEvent(args, event);
    }
  }

  private holdCodexBackgroundCommand(
    state: CodexSessionState,
    nativeTurnId: string,
    executionId: string | undefined,
    event: Extract<AgentEvent, { type: "toolBackgrounded" }>,
  ): void {
    const owner = this.canonicalRoutingForExecution(state.threadId, executionId);
    if (!event.taskId || owner?.kind !== "active" || owner.routing.executionId !== executionId) return;
    let resolveSettlement!: () => void;
    const settlement = new Promise<void>((resolve) => { resolveSettlement = resolve; });
    (state.backgroundCommands ??= new Map()).set(event.toolCallId, {
      taskId: event.taskId, nativeTurnId, launch: owner.routing, launchEnded: false, settlement, resolveSettlement,
    });
  }

  private completeCodexBackgroundCommand(state: CodexSessionState | undefined, notification: CodexNotification): boolean {
    const held = this.findCodexBackgroundCompletion(state, notification);
    if (!held) return false;
    const { item, turnId, command } = held;
    if (command.nativeTurnId === turnId && (!item.processId || command.taskId === item.processId)) {
      const failed = item.status === "failed" || (item.exitCode != null && item.exitCode !== 0);
      this.settleCodexBackgroundCommand(held.state, held.toolCallId, command, {
        status: command.terminateConfirmed ? "cancelled" : failed ? "failed" : "completed", output: item.aggregatedOutput ?? "",
      });
    }
    return true;
  }

  private findCodexBackgroundCompletion(state: CodexSessionState | undefined, notification: CodexNotification) {
    if (!state?.backgroundCommands || notification.unrecognized || notification.method !== "item/completed") return undefined;
    const { item, threadId, turnId } = notification.params;
    if (threadId !== state.server.threadId || item?.type !== "commandExecution" || !item.id) return undefined;
    const command = state.backgroundCommands.get(item.id);
    return command ? { state, command, item, turnId, toolCallId: item.id } : undefined;
  }

  private settleCodexBackgroundCommand(
    state: CodexSessionState, toolCallId: string, command: CodexBackgroundCommand, result: CodexBackgroundResult,
  ): Promise<void> | undefined {
    command.result ??= result;
    if (!command.launchEnded) return undefined;
    if (!command.delivering) {
      command.delivering = true;
      void this.deliverCodexBackgroundSettlement(command, toolCallId, command.result).finally(() => {
        state.backgroundCommands?.delete(toolCallId);
        command.resolveSettlement();
      });
    }
    return command.settlement;
  }

  private async deliverCodexBackgroundSettlement(
    command: CodexBackgroundCommand, toolCallId: string, result: CodexBackgroundResult,
  ): Promise<void> {
    const { threadId, executionId } = command.launch;
    try {
      await this.waitForCanonicalTurnEvents(command.launch);
      await this.host.turns.settleBackgroundTool({ providerId: this.id, threadId, executionId, toolCallId, ...result });
    } catch (error) {
      logger.error("Codex background command settlement failed", { executionId, toolCallId,
        error: error instanceof Error ? error.message : String(error) });
    }
  }

  private deliverCodexNotificationEvent(
    args: Omit<Parameters<CodexProvider["deliverCodexNotificationEvents"]>[0], "mappedEvents">,
    event: ProviderRuntimeEvent,
  ): void {
    const boundEvent = this.withCodexDeliveryAttempt(args, event);
    const eventKey = childEventIdentity(boundEvent);
    if (this.isDuplicateCodexChildEvent(args.entry, eventKey)) return;
    if (this.shouldBufferCodexChildEvent(args, boundEvent)) {
      if (args.entry && args.nativeThreadId) bufferPendingChildEvent(args.entry, boundEvent, args.nativeThreadId, args.nativeTurnId, eventKey);
      return;
    }
    this.emitCodexNotificationEvent(args, boundEvent, eventKey);
  }

  private withCodexDeliveryAttempt(
    args: Omit<Parameters<CodexProvider["deliverCodexNotificationEvents"]>[0], "mappedEvents">,
    event: ProviderRuntimeEvent,
  ): ProviderRuntimeEvent {
    if (!args.entry) return event;
    // Replayed child events share the parent notification batch. Their own native turn is the only safe attempt source.
    const child = codexCollaborationExtension(event.extension)?.child;
    const nativeTurnId = child
      ? child.nativeTurnId
      : args.nativeTurnId;
    const bound = this.nativeTurnAttempt(args.entry, nativeTurnId);
    if (!bound || (args.eventExecutionId && bound.executionId !== args.eventExecutionId)) return event;
    return { ...event, deliveryAttempt: bound.deliveryAttempt };
  }

  private isDuplicateCodexChildEvent(state: CodexSessionState | undefined, eventKey: string | undefined): boolean {
    if (!eventKey || !state) return false;
    return state.deliveredChildEventKeys.has(eventKey) || state.pendingChildEvents.some((item) => item.eventKey === eventKey);
  }

  private shouldBufferCodexChildEvent(
    args: Omit<Parameters<CodexProvider["deliverCodexNotificationEvents"]>[0], "mappedEvents">,
    event: ProviderRuntimeEvent,
  ): boolean {
    if (this.requiresCodexChildTurnBinding(args, event)) return true;
    return !this.canEmitCodexNotificationEvent(args, event);
  }

  private requiresCodexChildTurnBinding(
    args: Omit<Parameters<CodexProvider["deliverCodexNotificationEvents"]>[0], "mappedEvents">,
    event: ProviderRuntimeEvent,
  ): boolean {
    if (!args.entry || args.mainNotification || !args.nativeThreadId) return false;
    const notice = event.event.type === AgentEventType.System && event.event.systemNotice;
    if (args.nativeTurnId && !notice) return false;
    return args.mapper.hasReceiverThread(args.nativeThreadId) && Boolean(codexCollaborationExtension(event.extension)?.child)
      && !this.matchesCodexChildTurnBinding(args.entry, args.eventExecutionId, event);
  }

  private isCurrentCodexSession(sessionId: string, state: CodexSessionState): boolean {
    return this.runtime.get(sessionId) === state && state.server.isAlive;
  }

  private matchesCodexChildTurnBinding(state: CodexSessionState, executionId: string | undefined, event: ProviderRuntimeEvent): boolean {
    const bound = this.nativeTurnAttempt(state, codexCollaborationExtension(event.extension)?.child?.nativeTurnId);
    return bound !== undefined && bound.executionId === executionId && bound.deliveryAttempt === event.deliveryAttempt;
  }

  private canEmitCodexNotificationEvent(
    args: Omit<Parameters<CodexProvider["deliverCodexNotificationEvents"]>[0], "mappedEvents">,
    event: ProviderRuntimeEvent,
  ): boolean {
    if (!args.entry || args.eventExecutionId || !isTurnScopedEvent(event.event)) return true;
    return args.mainNotification || !args.nativeThreadId;
  }

  private emitCodexNotificationEvent(
    args: Omit<Parameters<CodexProvider["deliverCodexNotificationEvents"]>[0], "mappedEvents">,
    event: ProviderRuntimeEvent,
    eventKey: string | undefined,
  ): void {
    if (event.event.type === AgentEventType.System && event.event.systemNotice && args.entry
      && args.eventExecutionId && args.eventExecutionId !== args.entry.currentTurnExecutionId) return;
    if (eventKey && args.entry) rememberChildEventKey(args.entry, eventKey);
    this.recordGoalEvent(args.sessionId, event.event);
    this.emitRuntimeEvent(withTurnExecutionId(event, args.eventExecutionId ?? args.startupEventExecutionId));
  }

  private fetchCompletedChildMetadata(
    sessionId: string,
    threadId: string,
    server: CodexAppServer,
    mapper: CodexEventMapper,
    method: string | undefined,
    nativeThreadId: string | undefined,
    turnExecutionId: string | undefined,
  ): void {
    if (!nativeThreadId || method !== "turn/completed" || !mapper.hasReceiverThread(nativeThreadId)) return;
    this.fetchChildThreadMetadata(sessionId, threadId, server, mapper, nativeThreadId, turnExecutionId, true);
  }

  private handleDiscoveredCodexChildren(args: {
    entry: CodexSessionState | undefined;
    sessionId: string;
    threadId: string;
    server: CodexAppServer;
    mapper: CodexEventMapper;
    notification: { method?: string; params?: Record<string, unknown> };
    nativeThreadId: string | undefined;
    nativeTurnId: string | undefined;
    eventExecutionId: string | undefined;
  }): void {
    const childThreadId = nativeSubAgentThreadId(args.notification);
    if (childThreadId) this.handleCodexSubAgentThread(args, childThreadId);
    for (const childThreadId of nativeCollabSpawnThreadIds(args.notification)) {
      this.fetchChildThreadMetadata(args.sessionId, args.threadId, args.server, args.mapper, childThreadId, args.eventExecutionId);
    }
  }

  private handleCodexSubAgentThread(
    args: Parameters<CodexProvider["handleDiscoveredCodexChildren"]>[0],
    childThreadId: string,
  ): void {
    const activityItemId = this.codexActivityItemId(args.notification);
    const previous = args.entry?.childExecutionGenerations.get(childThreadId);
    // Metadata can finish between duplicate starts once artifact writes yield.
    const repeated = activityItemId !== undefined && previous?.activityItemId === activityItemId
      && previous.executionId === args.eventExecutionId;
    if (this.isCurrentCodexParentNotification(args)) this.registerCodexChildGeneration(args.entry as CodexSessionState, args.sessionId, childThreadId, args.nativeTurnId, activityItemId);
    if (!repeated) this.fetchChildThreadMetadata(args.sessionId, args.threadId, args.server, args.mapper, childThreadId, args.eventExecutionId, true);
  }

  private codexActivityItemId(notification: { params?: Record<string, unknown> }): string | undefined {
    const item = notification.params?.item;
    return isRecord(item) && typeof item.id === "string" ? item.id : undefined;
  }

  private isCurrentCodexParentNotification(args: Parameters<CodexProvider["handleDiscoveredCodexChildren"]>[0]): boolean {
    const executionId = args.entry?.currentTurnExecutionId;
    if (!args.entry || !executionId || args.eventExecutionId !== executionId) return false;
    if (!this.matchesCurrentCodexAttempt(args.entry, args.nativeTurnId)) return false;
    if (args.server.threadId && args.nativeThreadId === args.server.threadId) return true;
    return Boolean(args.nativeThreadId && args.entry.nativeThreadExecutionIds.get(args.nativeThreadId) === executionId);
  }

  private registerCodexChildGeneration(state: CodexSessionState, sessionId: string, childThreadId: string, parentNativeTurnId: string | undefined, activityItemId: string | undefined): void {
    const executionId = state.currentTurnExecutionId;
    if (!executionId) return;
    state.nextChildGeneration += 1;
    const parentAttempt = this.nativeTurnAttempt(state, parentNativeTurnId);
    state.childExecutionGenerations.set(childThreadId, {
      executionId, generation: state.nextChildGeneration, activityItemId,
      ...(parentAttempt?.executionId === executionId ? { deliveryAttempt: parentAttempt.deliveryAttempt } : {}),
    });
    pruneChildGenerationMap(state.childExecutionGenerations);
    state.nativeThreadExecutionIds.set(childThreadId, executionId);
    pruneExecutionMap(state.nativeThreadExecutionIds);
    this.replayPendingChildEvents(state, sessionId, childThreadId);
  }

  /** Replays buffered child events once the parent activity links the child generation. */
  private replayPendingChildEvents(
    state: CodexSessionState,
    sessionId: string,
    childThreadId: string,
  ): void {
    const childMapping = state.childExecutionGenerations.get(childThreadId);
    const executionId = childMapping?.executionId;
    if (!executionId) return;

    const replayable = state.pendingChildEvents.filter((item) => item.nativeThreadId === childThreadId);
    state.pendingChildEvents = state.pendingChildEvents.filter((item) => item.nativeThreadId !== childThreadId);
    for (const item of replayable) this.replayPendingChildEvent(state, sessionId, item, childMapping, executionId);
  }

  private replayPendingChildEvent(
    state: CodexSessionState,
    sessionId: string,
    item: PendingChildEvent,
    childMapping: { executionId: string; generation: number },
    executionId: string,
  ): void {
    if (!this.matchesChildEventGeneration(item, childMapping, executionId)) return;
    if (item.eventKey && state.deliveredChildEventKeys.has(item.eventKey)) return;
    if (item.eventKey) rememberChildEventKey(state, item.eventKey);
    this.recordGoalEvent(sessionId, item.event.event);
    this.emitRuntimeEvent(withTurnExecutionId(item.event, executionId));
  }

  private matchesChildEventGeneration(
    item: PendingChildEvent,
    childMapping: { executionId: string; generation: number; deliveryAttempt?: number },
    executionId: string,
  ): boolean {
    if (item.event.deliveryAttempt !== undefined && childMapping.deliveryAttempt !== undefined
      && item.event.deliveryAttempt !== childMapping.deliveryAttempt) return false;
    if (item.childGeneration !== undefined) return item.childGeneration === childMapping.generation;
    return !item.executionIdAtBuffer || item.executionIdAtBuffer === executionId;
  }

  /** Fetches one native child thread's authoritative identity and model settings without affecting the parent turn. */
  private fetchChildThreadMetadata(
    sessionId: string,
    threadId: string,
    server: CodexAppServer,
    mapper: CodexEventMapper,
    childThreadId: string,
    turnExecutionId?: string,
    captureParentMessage = false,
  ): void {
    const state = this.runtime.get(sessionId);
    if (!state || state.mapper !== mapper || state.turnBindingPhase === "idle") return;
    const existing = this.childMetadataFetches.get(state);
    if (existing?.has(childThreadId)) return;
    const runTurnSeq = state.runTurnSeq;

    let finish!: () => void;
    const task = { stop: () => {}, done: new Promise<void>((resolve) => { finish = resolve; }) };
    const tasks = existing ?? new Map([[childThreadId, task]]);
    tasks.set(childThreadId, task);
    this.childMetadataFetches.set(state, tasks);
    task.stop = this.effectRunner.start(Effect.scoped(
      this.lookupChildThreadMetadata({ sessionId, threadId, server, mapper, childThreadId, turnExecutionId, captureParentMessage, runTurnSeq })
        .pipe(Effect.catch((error: unknown) => Effect.sync(() => {
          logger.debug("Codex child metadata lookup failed", {
            sessionId,
            childThreadId,
            error: error instanceof Error ? error.message : String(error),
          });
        })), Effect.ensuring(Effect.sync(() => {
          if (tasks.get(childThreadId) === task) tasks.delete(childThreadId);
          finish();
        }))),
    ));
  }

  private cancelChildMetadata(state: CodexSessionState): Promise<void> {
    const fetches = this.childMetadataFetches.get(state);
    if (!fetches) return Promise.resolve();
    const tasks = [...fetches.values()];
    this.childMetadataFetches.delete(state);
    for (const task of tasks) task.stop();
    return Promise.all(tasks.map((task) => task.done)).then(() => {});
  }

  private lookupChildThreadMetadata(args: {
    sessionId: string;
    threadId: string;
    server: CodexAppServer;
    mapper: CodexEventMapper;
    childThreadId: string;
    turnExecutionId: string | undefined;
    captureParentMessage: boolean;
    runTurnSeq: number;
  }): Effect.Effect<void, unknown> {
    const provider = this;
    return Effect.gen(function* () {
      for (const delayMs of [0, 100, 300, 1_000] as const) {
        if (delayMs > 0) yield* Effect.sleep(delayMs);
        const state = provider.activeChildMetadataState(args.sessionId, args.mapper, args.runTurnSeq);
        if (!state) return;
        const metadata = yield* Effect.promise(() => provider.readChildThreadMetadata(args.server, args.childThreadId));
        if (!metadata) continue;
        const currentState = provider.activeChildMetadataState(args.sessionId, args.mapper, args.runTurnSeq);
        if (!currentState) return;
        yield* Effect.try(() => provider.emitChildThreadMetadata(args, currentState, metadata));
        if (provider.isCompleteChildMetadata(metadata, args.captureParentMessage)) return;
      }
    });
  }

  private activeChildMetadataState(sessionId: string, mapper: CodexEventMapper, runTurnSeq: number): CodexSessionState | undefined {
    const state = this.runtime.get(sessionId);
    return state?.mapper === mapper && state.runTurnSeq === runTurnSeq ? state : undefined;
  }

  private async readChildThreadMetadata(server: CodexAppServer, childThreadId: string): Promise<Awaited<ReturnType<CodexAppServer["getChildThreadMetadata"]>> | undefined> {
    try { return await server.getChildThreadMetadata(childThreadId); }
    catch { return undefined; }
  }

  private emitChildThreadMetadata(
    args: { sessionId: string; threadId: string; mapper: CodexEventMapper; childThreadId: string; turnExecutionId: string | undefined },
    state: CodexSessionState,
    metadata: NonNullable<Awaited<ReturnType<CodexAppServer["getChildThreadMetadata"]>>>,
  ): void {
    const events = args.mapper.applyChildThreadMetadata(args.childThreadId, metadata);
    diag.emit("codex.wire", { th: args.threadId }, () => ({
      method: "child/thread-read",
      raw: summarizeCodexNotificationParams("child/thread-read", { childThreadId: args.childThreadId }),
      mapped: summarizeAgentEventsForTrace(events.map((event) => event.event)),
    }));
    const executionId = args.turnExecutionId ?? state.nativeThreadExecutionIds.get(args.childThreadId);
    for (const event of events) { this.recordGoalEvent(args.sessionId, event.event); this.emitRuntimeEvent(withTurnExecutionId(event, executionId)); }
  }

  private isCompleteChildMetadata(metadata: { identity?: string; parentMessage?: string }, captureParentMessage: boolean): boolean {
    return Boolean(metadata.identity && (!captureParentMessage || metadata.parentMessage));
  }

  /** Eviction guard: a turn is in flight while sendTurn is awaiting completion. */
  isBusy(state: CodexSessionState): boolean {
    return state.pendingTurnId != null || state.abortPendingTurnWait !== undefined;
  }

  /** Add a message to the running main turn. Refused here, before any request, when that turn is not current. */
  steerTurn(input: TurnSteerInput): Effect.Effect<TurnSteerOutcome, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      const state = this.runtime.get(input.sessionId);
      const nativeTurnId = state?.currentNativeTurnId;
      // currentNativeTurnId outlives turn/completed; the binding phase drops to idle at completion.
      if (!state || !nativeTurnId || state.turnBindingPhase !== "bound"
        || state.currentTurnExecutionId !== input.turnExecutionId
        || state.cancelledTurnExecutionId === input.turnExecutionId) {
        return { outcome: "rejected", reason: "turn_not_running", detail: "The Codex turn is not running." };
      }
      const prepared = yield* Effect.result(Effect.tryPromise({ try: async () => {
        // The same parts a new turn would send, so mentions and slash commands stay native in a steer.
        return buildCodexInput(input.message, undefined, await this.codexSkillCatalog(input.message, state.cwd),
          input.mentions ?? []);
      }, catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "steerTurn" }) }));
      if (Result.isFailure(prepared)) {
        const error = prepared.failure.cause;
        if (!(error instanceof CodexPromptResolutionError)) return yield* Effect.fail(prepared.failure);
        return { outcome: "rejected", reason: "provider", detail: error.message };
      }
      return yield* Effect.tryPromise({
        try: () => state.server.steerTurn(nativeTurnId, input.steerId, prepared.success),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "steerTurn" }),
      });
    });
  }

  /**
   * Reads the server's output freely for teardown. Otherwise an interrupt waiting behind output a
   * paused stream holds times out into a synthetic end, ahead of the real `turn/completed`.
   */
  prepareClose(state: CodexSessionState): void {
    state.server.releaseOutput();
  }

  /**
   * Graceful protocol interrupt of the in-flight turn (does not kill the process). A native turn's
   * own `turn/completed` closes its text and ends it. When that does not arrive in time the turn is
   * left open, because its output may still follow: {@link close} ends it once the output has ended.
   * A Stop before `turn/start` answers waits for that answer, so the turn it binds is the one
   * interrupted; a `turn/start` that fails ends its own turn.
   */
  async interrupt(state: CodexSessionState): Promise<void> {
    await this.cancelChildMetadata(state);
    // A bounded interrupt wait already expired on this turn, so asking again only delays the teardown.
    if (isAbandonedTurn(state, state.currentTurnExecutionId)) return;
    if (!state.currentNativeTurnId && state.turnStartResponsePending) await state.turnStartPromise;
    const nativeTurnId = state.currentNativeTurnId;
    if (nativeTurnId) await state.server.interruptTurnAndDrain(nativeTurnId);
    else await state.server.interruptTurn();
    state.pendingTurnStartNotification = undefined;
    state.turnStartResponsePending = false;
    state.turnBindingPhase = "idle";
    state.currentNativeTurnId = undefined;
    state.pendingTurnId = null;
    state.childExecutionGenerations.clear();
    state.nativeThreadExecutionIds.clear();
    state.pendingChildEvents = [];
  }

  private closeTurnAssistantText(state: CodexSessionState, turnExecutionId: string | undefined): void {
    this.projectCodexAssistantBoundary(state.mapper, state.sessionId, (event) => {
      const runtimeEvent = providerRuntimeEvent(turnExecutionId ? { ...event, turnExecutionId } : event);
      this.emitRuntimeEvent(this.withCodexTurnAttempt(state, runtimeEvent, turnExecutionId));
    });
  }

  private emitProviderLostEnd(state: CodexSessionState, turnExecutionId: string | undefined): void {
    if (!turnExecutionId) return;
    this.emitCodexTurnEvent(state, {
      type: AgentEventType.Ended,
      threadId: state.threadId,
      turnExecutionId,
      reason: "provider_lost",
    } satisfies AgentEvent, turnExecutionId);
  }

  /**
   * Provider teardown: drain pending permissions for this session as
   * cancelled (so orphaned approval cards clear), then kill the app-server.
   * Drives shutdown, eviction, and stale-discard, but not turn cancellation.
   */
  async close(state: CodexSessionState): Promise<void> {
    await this.cancelChildMetadata(state);
    if (this.activeCodexServers.get(state.sessionId) === state.server) this.activeCodexServers.delete(state.sessionId);
    await this.host.mcode.close(state.sessionId);
    this.liveSessionIds.delete(state.sessionId);
    this.drainPending((e) => e.sessionId === state.sessionId);
    if (state.browserLeaseId) this.host.browser.release(state.browserLeaseId);
    else if (state.browserCredential) this.host.browser.revokeCredential(state.browserCredential.credentialId);
    const turnInFlight = this.isBusy(state);
    try {
      // An abandoned turn already left an interrupt unanswered, and a replacement resuming this
      // native thread waits for this kill, so it skips the kill's own best-effort interrupt.
      await state.server.kill({ interruptActiveTurn: !isAbandonedTurn(state, executionForDrain(state)) });
    } finally {
      this.endTurnAfterOutput(state, turnInFlight);
      const stopped: string[] = [];
      await Promise.all([...(state.backgroundCommands ?? [])].map(([toolCallId, command]) => {
        if (!command.result && !command.terminateConfirmed) stopped.push(toolCallId);
        command.launchEnded = true;
        return this.settleCodexBackgroundCommand(state, toolCallId, command, {
          status: "cancelled", output: "Stopped because the Codex session ended.",
        });
      }));
      if (stopped.length > 0) this.host.turns.recordStoppedBackgroundCommands?.(state.threadId, stopped);
    }
  }

  /**
   * Ends what the killed server's turn left open, once its output has been read to the end. A real
   * `turn/completed` read during that drain has already ended the turn and closed its routing, so
   * the synthetic end here is dropped and the real outcome stands. A turn abandoned after its
   * interrupt wait expired ends cancelled rather than `provider_lost`.
   */
  private endTurnAfterOutput(state: CodexSessionState, turnInFlight: boolean): void {
    const turnExecutionId = executionForDrain(state);
    this.closeTurnAssistantText(state, turnExecutionId);
    if (turnInFlight && turnExecutionId && isAbandonedTurn(state, turnExecutionId)) {
      // The user replaced or stopped this turn and its interrupt wedged; the provider was not lost.
      this.emitCodexTurnEvent(state, { type: AgentEventType.Ended, threadId: state.threadId, turnExecutionId, outcome: "cancelled" }, turnExecutionId);
    } else if (turnInFlight) this.emitProviderLostEnd(state, turnExecutionId);
    state.pendingTurnStartNotification = undefined;
    state.turnStartResponsePending = false;
    state.turnBindingPhase = "idle";
    state.currentNativeTurnId = undefined;
    state.pendingTurnId = null;
    state.childExecutionGenerations.clear();
    state.nativeThreadExecutionIds.clear();
    state.pendingChildEvents = [];
    state.nativeExecutionConflictKeys.clear();
  }

  /** A pooled session must be discarded before reuse if process, cwd, or sandbox changed. */
  isStale(state: CodexSessionState, args: { cwd: string; permissionMode: string }): boolean {
    if (!state.server.isAlive) return true;
    const sandbox = this.codexSandbox(args.permissionMode, this.pendingSpawnTurns.get(state.sessionId)?.turnOptions.approvalsReviewer);
    return state.sandboxMode !== sandbox || state.cwd !== args.cwd;
  }

  /** Apply a queued native goal to the app-server before dispatching a turn. */
  private async applyPendingGoal(sessionId: string, server: CodexAppServer): Promise<void> {
    const objective = this.pendingGoalObjectives.get(sessionId);
    if (!objective) return;
    const nativeGoal = await server.setGoal(objective);
    const goal = this.mapCodexGoal(sessionId, nativeGoal);
    this.pendingGoalObjectives.delete(sessionId);
    this.emitGoalUpdated(sessionId, goal);
  }

  /** Applies any queued goal, then sends the turn. */
  private async runTurnAfterGoal(
    sessionId: string,
    threadId: string,
    server: CodexAppServer,
    input: CodexTurnInput,
    turnOptions: CodexTurnOptions | undefined,
    turnExecutionId: string,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      if (signal.aborted || this.runtime.get(sessionId)?.cancelledTurnExecutionId === turnExecutionId) return;
      try {
        await this.applyPendingGoal(sessionId, server);
      } catch (err) {
        if (signal.aborted) return;
        const error = err instanceof Error ? err.message : String(err);
        logger.error("Codex goal install failed", { sessionId, error });
        this.emitGoalCleared(sessionId, "rollback");
        this.emitTurnFailure(threadId, error, classifyCodexLocalFailure(err), "errored", true, turnExecutionId);
        return;
      }
      if (signal.aborted) return;
      if (this.runtime.get(sessionId)?.cancelledTurnExecutionId === turnExecutionId) return;
      await this.runTurn(sessionId, threadId, server, input, turnOptions, turnExecutionId, signal);
    } finally { this.releasePendingCodexRequest(sessionId, signal); }
  }

  /**
   * Sends a single turn to the app-server and waits for matching `turn/completed`.
   * Overlapping sends preempt prior waits so stale completions cannot finish
   * the wrong promise. Emits `ended` when the turn finishes for this wait only.
   */
  private async runTurn(
    sessionId: string,
    threadId: string,
    server: CodexAppServer,
    input: CodexTurnInput,
    turnOptions: CodexTurnOptions | undefined,
    turnExecutionId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const entry = this.runtime.get(sessionId);
    if (!entry) return;
    if (this.canonicalTurnRoutingsByThread.get(threadId)?.routing.executionId !== turnExecutionId) {
      await this.activateCodexTurnRouting(threadId, turnExecutionId);
    }
    if (signal.aborted || this.runtime.get(sessionId) !== entry) {
      this.emitCodexTurnEvent(entry, { type: AgentEventType.Ended, threadId, turnExecutionId, outcome: "cancelled" }, turnExecutionId);
      return;
    }
    const run = this.prepareCodexTurnRun(sessionId, turnExecutionId);
    if (!run) return;
    const completion: CodexTurnCompletionState = {
      serverDied: false,
      endedOutcome: undefined,
      deferredEnded: undefined,
      earlyCompletionTurnId: undefined,
    };
    try {
      await this.waitForCodexTurn(run, server, input, turnOptions, turnExecutionId, completion);
    } catch (error) {
      if (this.handleCodexTurnWaitError(error, run, sessionId, threadId, turnExecutionId, completion)) return;
    } finally {
      this.finalizeCodexTurnRun(run, completion, threadId, turnExecutionId);
    }
  }

  private async activateCodexTurnRouting(threadId: string, turnExecutionId: string): Promise<void> {
    const pending = this.pendingCanonicalTurnRoutingsByThread.get(threadId);
    if (!pending || pending.routing.executionId !== turnExecutionId) throw new Error("Codex turn has no pending delivery routing");
    await this.retirePreviousCanonicalTurn(threadId);
    this.canonicalTurnRoutingsByThread.set(threadId, pending);
    if (this.pendingCanonicalTurnRoutingsByThread.get(threadId) === pending) {
      this.pendingCanonicalTurnRoutingsByThread.delete(threadId);
    }
  }

  private async interruptCodexTurnForReplacement(entry: CodexSessionState, server: CodexAppServer): Promise<void> {
    if (!entry.currentNativeTurnId && entry.turnStartResponsePending) await entry.turnStartPromise;
    if (entry.currentNativeTurnId) await server.interruptTurnAndDrain(entry.currentNativeTurnId);
  }

  private codexReuseDrain(state: CodexSessionState): Promise<boolean> | undefined {
    if (state.interruptDrain) return state.interruptDrain;
    if (!this.isBusy(state)) return undefined;
    // Replacement and Stop share the same bounded wait and discard policy.
    return this.interruptCodexTurnForReplacement(state, state.server).then(() => true);
  }

  private prepareCodexTurnRun(sessionId: string, turnExecutionId: string): CodexTurnRun | undefined {
    const entry = this.runtime.get(sessionId);
    if (!entry) return undefined;
    this.emitCodexPendingAssistantBoundary(entry, turnExecutionId);
    entry.mapper.prepareForTurn({ executionId: turnExecutionId, deliveryAttempt: entry.turnDiffRouting?.deliveryAttempt ?? 0 });
    entry.currentTurnExecutionId = turnExecutionId;
    entry.currentNativeTurnId = undefined;
    entry.turnBindingPhase = "awaiting";
    entry.turnStartResponsePending = true;
    entry.pendingTurnStartNotification = undefined;
    entry.activeParentTurnExecutionId = turnExecutionId;
    entry.nextTurnExecutionId = turnExecutionId;
    entry.childExecutionGenerations.clear();
    entry.pendingChildEvents = [];
    entry.abortPendingTurnWait?.();
    entry.abortPendingTurnWait = undefined;
    void this.cancelChildMetadata(entry);
    entry.runTurnSeq += 1;
    entry.pendingTurnId = null;
    return { entry, seq: entry.runTurnSeq };
  }

  private emitCodexPendingAssistantBoundary(entry: CodexSessionState, turnExecutionId: string): void {
    this.projectCodexAssistantBoundary(entry.mapper, entry.sessionId, (event) => this.emitCodexTurnEvent(entry, event, turnExecutionId));
  }

  private emitCodexTurnEvent(entry: CodexSessionState, event: AgentEvent, turnExecutionId: string): void {
    this.emitRuntimeEvent(this.withCodexTurnAttempt(entry, providerRuntimeEvent({ ...event, turnExecutionId }), turnExecutionId));
  }

  private withCodexTurnAttempt(entry: CodexSessionState, event: ProviderRuntimeEvent, turnExecutionId: string | undefined): ProviderRuntimeEvent {
    const nativeAttempt = this.nativeTurnAttempt(entry, entry.currentNativeTurnId);
    return nativeAttempt && nativeAttempt.executionId === turnExecutionId
      ? { ...event, deliveryAttempt: nativeAttempt.deliveryAttempt } : event;
  }

  private async waitForCodexTurn(
    run: CodexTurnRun,
    server: CodexAppServer,
    input: CodexTurnInput,
    turnOptions: CodexTurnOptions | undefined,
    turnExecutionId: string,
    completion: CodexTurnCompletionState,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        server.removeListener("notification", onNotification);
        server.removeListener("fatal", onFatal);
        if (run.entry.abortPendingTurnWait === abortThis) run.entry.abortPendingTurnWait = undefined;
      };
      const abortThis = () => { cleanup(); reject(new CodexTurnSupersededError()); };
      const onNotification = (notification: unknown) => {
        if (this.handleCodexTurnCompletionNotification(notification, server, run, turnExecutionId, completion)) {
          cleanup();
          resolve();
        }
      };
      const onFatal = () => { cleanup(); completion.serverDied = true; reject(new Error("Codex app-server died during turn")); };
      run.entry.abortPendingTurnWait = abortThis;
      server.on("notification", onNotification);
      server.once("fatal", onFatal);
      run.entry.turnStartPromise = this.sendCodexTurnStart(run, server, input, turnOptions, turnExecutionId, completion, cleanup, resolve, reject);
    });
  }

  private handleCodexTurnCompletionNotification(
    notification: unknown,
    server: CodexAppServer,
    run: CodexTurnRun,
    turnExecutionId: string,
    completion: CodexTurnCompletionState,
  ): boolean {
    const rawNotification = notification as { method?: string; params?: Record<string, unknown> };
    if (rawNotification.method !== "turn/completed") return false;
    const nativeTurnId = nativeTurnIdFromParams(rawNotification.params);
    if (!this.isCodexCurrentTurnCompletion(server, run.entry, rawNotification.params, nativeTurnId, turnExecutionId)) return false;
    if (!run.entry.currentNativeTurnId && !isMainThreadNotification(server, rawNotification.params)) return false;
    const turn = rawNotification.params?.turn as { status?: string } | undefined;
    if (this.codexCompletionBeforeBinding(run.entry, nativeTurnId, turnExecutionId)) {
      completion.endedOutcome = this.codexTurnCompletionOutcome(turn?.status);
      completion.earlyCompletionTurnId = nativeTurnId;
      return false;
    }
    if (!this.isProvenCodexTurnCompletion(run.entry, nativeTurnId, turnExecutionId)) {
      this.logIgnoredCodexTurnCompletion(run, nativeTurnId);
      return false;
    }
    completion.endedOutcome = this.codexTurnCompletionOutcome(turn?.status);
    return run.seq === run.entry.runTurnSeq;
  }

  private isCodexCurrentTurnCompletion(
    server: CodexAppServer,
    entry: CodexSessionState,
    params: Record<string, unknown> | undefined,
    nativeTurnId: string | undefined,
    turnExecutionId: string,
  ): boolean {
    return this.nativeTurnBelongsToCodexExecution(entry, nativeTurnId, turnExecutionId)
      || isMainThreadNotification(server, params);
  }

  private nativeTurnBelongsToCodexExecution(entry: CodexSessionState, nativeTurnId: string | undefined, turnExecutionId: string): boolean {
    if (!nativeTurnId) return true;
    return nativeTurnId === entry.currentNativeTurnId
      || nativeTurnId === entry.pendingTurnStartNotification?.nativeTurnId
      || entry.turnExecutionIdsByNativeTurn.get(nativeTurnId) === turnExecutionId;
  }

  private codexTurnCompletionOutcome(status: string | undefined): CodexEndedOutcome {
    if (status === "failed") return "errored";
    return status === "interrupted" ? "cancelled" : "completed";
  }

  private codexCompletionBeforeBinding(entry: CodexSessionState, nativeTurnId: string | undefined, turnExecutionId: string): boolean {
    if (!entry.turnStartResponsePending || entry.currentTurnExecutionId !== turnExecutionId || !nativeTurnId) return false;
    return !entry.pendingTurnStartNotification || entry.pendingTurnStartNotification.nativeTurnId === nativeTurnId;
  }

  private isProvenCodexTurnCompletion(entry: CodexSessionState, nativeTurnId: string | undefined, turnExecutionId: string): boolean {
    return entry.currentTurnExecutionId === turnExecutionId && nativeTurnId !== undefined
      && (nativeTurnId === entry.currentNativeTurnId || (!entry.currentNativeTurnId
        && entry.turnExecutionIdsByNativeTurn.get(nativeTurnId) === turnExecutionId));
  }

  private logIgnoredCodexTurnCompletion(run: CodexTurnRun, nativeTurnId: string | undefined): void {
    logger.debug("Codex turn/completed ignored (stale or unmatched)", {
      tid: nativeTurnId,
      pending: run.entry.pendingTurnId,
      currentNativeTurnId: run.entry.currentNativeTurnId,
      currentExecutionId: run.entry.currentTurnExecutionId,
      seq: run.seq,
      liveSeq: run.entry.runTurnSeq,
    });
  }

  private async sendCodexTurnStart(
    run: CodexTurnRun,
    server: CodexAppServer,
    input: CodexTurnInput,
    turnOptions: CodexTurnOptions | undefined,
    turnExecutionId: string,
    completion: CodexTurnCompletionState,
    cleanup: () => void,
    resolve: () => void,
    reject: (error: unknown) => void,
  ): Promise<void> {
    try {
      const turnId = Array.isArray(input) ? await server.sendTurn(input, turnOptions) : await server.startCompaction();
      if (Array.isArray(input)) this.recordCollaborationMode(run.entry.sessionId, turnOptions?.collaborationMode?.mode);
      if (run.seq !== run.entry.runTurnSeq) return;
      this.reportCodexFastStatus(run, input, turnOptions, turnExecutionId);
      run.entry.turnStartResponsePending = false;
      run.entry.pendingTurnStartNotification = undefined;
      this.bindCodexTurnStartResponse(run.entry, turnId, turnExecutionId);
      if (completion.earlyCompletionTurnId === turnId) { cleanup(); resolve(); }
    } catch (error) {
      cleanup();
      reject(error);
    }
  }

  private reportCodexFastStatus(run: CodexTurnRun, input: CodexTurnInput, options: CodexTurnOptions | undefined, executionId: string): void {
    if (!Array.isArray(input) || !options?.model) return;
    this.emitCodexTurnEvent(run.entry, {
      type: AgentEventType.FastModeStatus,
      threadId: run.entry.threadId,
      status: { modelId: options.model, state: options.serviceTier === "priority" ? "on" : "off" },
    }, executionId);
  }

  private bindCodexTurnStartResponse(entry: CodexSessionState, turnId: string | null | undefined, turnExecutionId: string): void {
    if (!turnId) {
      entry.turnBindingPhase = "idle";
      throw new Error("Codex turn/start response missing turn id");
    }
    const assignment = assignNativeExecution(entry.turnExecutionIdsByNativeTurn, turnId, turnExecutionId, entry.nativeExecutionConflictKeys);
    if (assignment === "conflict") throw new Error("Codex turn/start response reused native turn id");
    const deliveryAttempt = entry.turnDiffRouting?.turnExecutionId === turnExecutionId
      ? entry.turnDiffRouting.deliveryAttempt : undefined;
    if (!this.rememberNativeTurnAttempt(entry, turnId, turnExecutionId, deliveryAttempt)) {
      throw new Error("Codex turn/start response reused native turn id across dispatch attempts");
    }
    entry.currentNativeTurnId = turnId;
    entry.pendingTurnId = turnId;
    entry.turnBindingPhase = "bound";
    pruneExecutionMap(entry.turnExecutionIdsByNativeTurn);
    this.pruneNativeTurnAttempts(entry);
  }

  private handleCodexTurnWaitError(
    error: unknown,
    run: CodexTurnRun,
    sessionId: string,
    threadId: string,
    turnExecutionId: string,
    completion: CodexTurnCompletionState,
  ): boolean {
    // Teardown owns the terminal after draining output; a rejected RPC must not overtake it.
    if (this.activeCodexServers.get(sessionId) !== run.entry.server) completion.serverDied = true;
    if (error instanceof CodexTurnSupersededError) return true;
    if (completion.serverDied || run.seq !== run.entry.runTurnSeq) return false;
    this.emitCodexPendingAssistantBoundary(run.entry, turnExecutionId);
    if (isAbandonedTurn(run.entry, turnExecutionId)) {
      // The user replaced or stopped this turn; the teardown closing its transport is not a turn failure.
      completion.endedOutcome = "cancelled";
      return false;
    }
    completion.endedOutcome = "errored";
    const message = error instanceof Error ? error.message : String(error);
    logger.error("Codex turn failed", { sessionId, error: message });
    completion.deferredEnded = this.emitTurnFailure(threadId, message, classifyCodexLocalFailure(error), completion.endedOutcome, false, turnExecutionId);
    return false;
  }

  private finalizeCodexTurnRun(
    run: CodexTurnRun,
    completion: CodexTurnCompletionState,
    threadId: string,
    turnExecutionId: string,
  ): void {
    if (run.seq === run.entry.runTurnSeq) this.clearCodexTurnRunState(run.entry);
    if (!completion.serverDied && run.seq === run.entry.runTurnSeq) {
      this.emitCodexTurnEvent(run.entry, completion.deferredEnded ?? {
        type: AgentEventType.Ended,
        threadId,
        turnExecutionId,
        ...(completion.endedOutcome ? { outcome: completion.endedOutcome } : {}),
      } satisfies AgentEvent, turnExecutionId);
      for (const [toolCallId, command] of run.entry.backgroundCommands ?? []) {
        if (command.launch.executionId !== turnExecutionId) continue;
        command.launchEnded = true;
        if (command.result) this.settleCodexBackgroundCommand(run.entry, toolCallId, command, command.result);
      }
    }
  }

  private clearCodexTurnRunState(entry: CodexSessionState): void {
    void this.cancelChildMetadata(entry);
    entry.pendingTurnId = null;
    entry.turnBindingPhase = "idle";
    entry.turnStartResponsePending = false;
    entry.pendingTurnStartNotification = undefined;
    entry.pendingChildEvents = [];
  }

  /** Persist Codex-generated image output files before the turn finalizes. */
  private mapGeneratedImageEvents(threadId: string, notification: CodexNotification): AgentEvent[] {
    if (notification.unrecognized || notification.method !== "item/completed") return [];
    const item = notification.params.item;
    if (item?.type !== "imageGeneration") return [];

    const savedPath = generatedImagePathFromCodexItem(item);
    if (!savedPath) {
      logger.debug("Codex imageGeneration completed without a savedPath", {
        threadId,
        itemId: item.id,
      });
      return [];
    }

    try {
      const attachment = this.codexPorts.attachments.persistGeneratedImageFromPath(threadId, savedPath);
      return [{
        type: AgentEventType.GeneratedAttachment,
        threadId,
        attachment,
      }];
    } catch (err) {
      logger.warn("Codex generated image could not be persisted", {
        threadId,
        itemId: item.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  /** Keep routing separate and wait for the actual JSON-RPC write acknowledgement. */
  private async handleApprovalRequest(sessionId: string, threadId: string, request: CodexApprovalRequest): Promise<unknown> {
    const requestId = NodeCrypto.randomUUID();
    const body = synthesizeCodexApprovalRequest({
      method: request.method,
      params: request.params,
      origin: this.runtime.get(sessionId)?.mapper.approvalOrigin(request.params.threadId),
    });
    if (request.method === "item/fileChange/requestApproval") {
      body.subject = this.runtime.get(sessionId)?.approvalFileChanges?.get(JSON.stringify([request.params.threadId, request.params.itemId])) ?? body.subject;
    }
    const acknowledged = new Promise<boolean>((resolve) => { request.responseWritten = resolve; });
    let resolveResponse!: (value: unknown) => void;
    const response = new Promise<unknown>((resolve) => { resolveResponse = resolve; });
    const entry: PendingPermissionEntry = {
      routing: this.canonicalTurnRoutingsByThread.get(threadId)?.routing,
      sessionId, threadId, body, acknowledged, method: request.method, params: request.params, resolve: resolveResponse,
    };
    this.pendingPermissions.set(requestId, entry);
    const publication = this.publishCommandApproval(entry);
    if (publication) await publication;
    this.emit("approval_request", { requestId, threadId, body } satisfies ApprovalRequestEnvelope);
    return response;
  }

  private publishCommandApproval(entry: PendingPermissionEntry, allowed?: boolean): void | Promise<void> {
    if (entry.method !== "item/commandExecution/requestApproval" || !entry.routing) return;
    const { itemId, threadId } = entry.params;
    if (typeof itemId !== "string" || typeof threadId !== "string") return;
    const { executionId, deliveryAttempt } = entry.routing;
    const mapper = this.activeApprovalMapper(entry.sessionId, entry.routing);
    if (!mapper) return;
    const emit = (events: ProviderRuntimeEvent[]): void => {
      for (const event of events) this.emitRuntimeEvent({ ...withTurnExecutionId(event, executionId), deliveryAttempt });
    };
    if (allowed === undefined) {
      emit(mapper.commandApprovalRequested(itemId, threadId));
      return;
    }
    return mapper.commandApprovalResolved(itemId, allowed, threadId).then(emit);
  }

  private activeApprovalMapper(sessionId: string, routing: CodexCanonicalEventRouting): CodexEventMapper | undefined {
    const owner = this.canonicalRoutingForExecution(routing.threadId, routing.executionId);
    if (owner?.routing !== routing || owner.kind !== "active") return undefined;
    return this.runtime.get(sessionId)?.mapper;
  }

  private updateApprovalFileChanges(sessionId: string, notification: CodexNotification, mainNotification: boolean): void {
    const state = this.runtime.get(sessionId);
    if (!state) return;
    const cache = state.approvalFileChanges ??= new Map();
    if (notification.method === "turn/completed" && mainNotification) { cache.clear(); return; }
    const update = codexApprovalFileChange(notification);
    if (!update) return;
    const { key, subject } = update;
    cache.set(key, subject);
    for (const [requestId, pending] of this.pendingPermissions) {
      if (pending.sessionId !== sessionId || pending.method !== "item/fileChange/requestApproval"
        || JSON.stringify([pending.params.threadId, pending.params.itemId]) !== key) continue;
      pending.body = { ...pending.body, subject };
      this.emit("approval_request", { requestId, threadId: pending.threadId, body: pending.body } satisfies ApprovalRequestEnvelope);
    }
  }

  /** Publish the approval receipt only after the native response write completes. */
  resolveApproval(requestId: string, response: ApprovalResponse): Effect.Effect<ApprovalRespondResult, ProviderOperationFailed> {
    // Once handed off, keep the write acknowledgement and pending-entry settlement together.
    return Effect.gen({ self: this }, function* () {
      const entry = this.pendingPermissions.get(requestId);
      if (!entry) return { status: "not_pending" } satisfies ApprovalRespondResult;
      if ("autoDeny" in response) entry.unanswerable = true;
      if (entry.replying) return { status: "failed", message: "An answer is already being sent" } satisfies ApprovalRespondResult;
      if (entry.answerHandedOff) return { status: "failed", message: "The answer did not reach Codex" } satisfies ApprovalRespondResult;
      const choice = approvalChoice(entry.body, response);
      const decision = this.nativeApprovalDecision(choice, response);
      if (!decision) return { status: "failed", message: "The approval choice is unavailable" } satisfies ApprovalRespondResult;
      entry.replying = true;
      this.runtime.recordUsage(entry.sessionId);
      const allowed = decision !== "deny";
      // A fast command can complete before the response write is acknowledged.
      if (allowed) {
        yield* Effect.tryPromise({
          try: async () => { await this.publishCommandApproval(entry, true); },
          catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "resolveApproval" }),
        });
      }
      entry.answerHandedOff = true;
      entry.resolve(mapDecisionToCodexResponse(entry.method, decision, entry.params));
      const acknowledged = yield* Effect.tryPromise({
        try: () => entry.acknowledged,
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "resolveApproval" }),
      });
      if (!acknowledged) {
        yield* Effect.tryPromise({
          try: () => this.restoreApprovalAfterWriteFailure(entry, allowed),
          catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "resolveApproval" }),
        });
        return { status: "failed", message: "The answer did not reach Codex" } satisfies ApprovalRespondResult;
      }
      if (!this.pendingPermissions.delete(requestId)) return { status: "not_pending" } satisfies ApprovalRespondResult;
      if (!allowed) {
        yield* Effect.tryPromise({
          try: async () => { await this.publishCommandApproval(entry, false); },
          catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "resolveApproval" }),
        });
      }
      this.publishApprovalDecision(requestId, entry, approvalOutcome(choice, response));
      return { status: "resolved" } satisfies ApprovalRespondResult;
    }).pipe(Effect.uninterruptible);
  }

  private async restoreApprovalAfterWriteFailure(entry: PendingPermissionEntry, allowed: boolean): Promise<void> {
    // Codex never got the answer, so a stop or turn end that skipped this write settles it now.
    entry.replying = false;
    if (entry.deferredDrain) this.drainPending((pending) => pending === entry, entry.deferredDrain);
    else if (allowed) await this.publishCommandApproval(entry);
  }

  private nativeApprovalDecision(choice: ApprovalChoice | undefined, response: ApprovalResponse): Parameters<typeof mapDecisionToCodexResponse>[1] | undefined {
    if ("autoDeny" in response || choice?.intent === "deny") return "deny";
    if (!choice) return undefined;
    return choice.intent === "allow_scoped" ? "allow-session" : "allow";
  }

  /** List stable routing envelopes, optionally filtered by owning thread. */
  listPendingApprovals(threadId?: string): ApprovalRequestEnvelope[] {
    return [...this.pendingPermissions.entries()].flatMap(([requestId, entry]) =>
      threadId === undefined || entry.threadId === threadId ? [{ requestId, threadId: entry.threadId, body: entry.body }] : []);
  }

  /**
   * Install a fatal listener on a CodexAppServer that drains pending permissions
   * for this session when the child process dies unexpectedly. Kept as its own
   * method so tests can invoke it against a stub EventEmitter.
   */
  private attachFatalDrain(sessionId: string, server: { on: (e: string, h: (...args: unknown[]) => void) => void }): void {
    server.on("fatal", () => {
      this.drainPending((e) => e.sessionId === sessionId);
    });
  }

  /**
   * Drain all pending permissions that match a predicate, resolving each as "cancelled".
   * Used by stopSession and shutdown to unblock any in-flight approvals so the
   * codex turn can tear down cleanly.
   */
  private drainPending(predicate: (entry: PendingPermissionEntry) => boolean, reason: "session_stopped" | "turn_ended" = "session_stopped"): void {
    for (const [requestId, entry] of Array.from(this.pendingPermissions)) {
      if (!predicate(entry)) continue;
      // An answer awaiting its write acknowledgement belongs to resolveApproval, which publishes the real outcome.
      if (entry.replying) {
        entry.deferredDrain = reason;
        continue;
      }
      this.pendingPermissions.delete(requestId);
      const response = mapDecisionToCodexResponse(entry.method, "cancelled", entry.params);
      entry.resolve(response);
      this.publishApprovalDecision(requestId, entry, { status: "cancelled", reason: entry.unanswerable ? "unanswerable" : reason });
    }
  }

  private publishApprovalDecision(requestId: string, entry: PendingPermissionEntry, outcome: ApprovalOutcome): void {
    if (entry.routing) this.canonicalEventPublisher.publish(entry.routing, providerRuntimeEvent({ ...approvalReceipt({ requestId, threadId: entry.threadId, body: entry.body }, outcome), turnExecutionId: entry.routing.executionId }));
    else logger.warn("Codex approval decided outside a routed turn; no timeline receipt", { requestId, threadId: entry.threadId });
    this.emit("approval_resolved", { requestId, threadId: entry.threadId, outcome });
  }

  /** Stops a held command owned by this live Codex session. */
  stopBackgroundTask(sessionId: string, taskId: string): Effect.Effect<"stopped" | "not-running" | "settling", ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      const state = this.runtime.get(sessionId);
      if (!state?.backgroundCommands) return "not-running";
      const entry = [...state.backgroundCommands].find(([, candidate]) => candidate.taskId === taskId);
      if (!entry) return "not-running";
      const [toolCallId, command] = entry;
      const request = this.requestCodexBackgroundStop(state, command);
      const stopRequest = command.stopRequest;
      const stopped = yield* Effect.tryPromise({
        try: () => request,
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "stopBackgroundTask" }),
      });
      const settled = yield* Effect.promise(() => command.settlement.then(() => true)).pipe(Effect.timeoutOrElse({
        duration: BACKGROUND_STOP_SETTLE_TIMEOUT_MS,
        orElse: () => Effect.succeed(false),
      }));
      if (settled) return stopped ? "stopped" : "not-running";
      if (!stopped) {
        // A negative reply can race the native result. Leave the call with the provider and let Stop retry.
        if (command.stopRequest === stopRequest) command.stopRequest = undefined;
        return "settling";
      }
      this.settleCodexBackgroundCommand(state, toolCallId, command, {
        status: "cancelled", output: "Stopped by request.",
      });
      return "stopped";
    });
  }

  private async waitWithDeadline<A>(wait: () => Promise<A>, durationMs: number, onTimeout: A): Promise<A> {
    const result = await this.effectRunner.run(Effect.result(Effect.tryPromise({
      try: wait,
      catch: (cause: unknown) => cause,
    }).pipe(Effect.timeoutOrElse({
      duration: durationMs,
      orElse: () => Effect.succeed(onTimeout),
    }))));
    if (Result.isFailure(result)) throw result.failure;
    return result.success;
  }

  private async requestCodexBackgroundStop(state: CodexSessionState, command: CodexBackgroundCommand): Promise<boolean> {
    if (!command.stopRequest && (command.result || !state.server.isAlive)) return false;
    const stop = command.stopRequest ??= Promise.resolve().then(() =>
      state.server.terminateBackgroundTerminal(command.taskId, () => { command.terminateConfirmed = true; }));
    try {
      return await stop;
    } catch (error) {
      if (state.server.isAlive && this.runtime.get(state.sessionId) === state) {
        if (command.stopRequest === stop) command.stopRequest = undefined;
        throw error;
      }
      return false;
    }
  }

  /**
   * Cancels the current turn and its approvals while retaining the app-server.
   * A stop before spawn prevents the staged turn from starting.
   */
  stopSession(sessionId: string): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      if (this.planQuestions.hasPending(sessionId)) yield* Effect.tryPromise({ try: () => this.cancelPlanQuestions(sessionId), catch: (cause) => cause });
      const pending = this.pendingTurnRequests.get(sessionId);
      pending?.controller.abort();
      if (pending) this.releaseStagedCodexTurn(sessionId, pending.controller.signal);
      const state = this.runtime.get(sessionId);
      // Approval cards must clear even if the native interrupt is slow or fails.
      this.drainPending((e) => e.sessionId === sessionId);
      if (state) {
        // The reply's text stays open until the turn's output ends. A user Stop fences the execution
        // before calling here, so nothing published after this point reaches the turn either way.
        state.cancelledTurnExecutionId = pending?.executionId ?? state.nextTurnExecutionId;
        yield* Effect.tryPromise({ try: () => this.cancelChildMetadata(state), catch: (cause) => cause });
        const drain = this.awaitStopSettled(state);
        state.interruptDrain = drain;
        const settled = yield* Effect.promise(() => drain.catch(() => false));
        if (state.interruptDrain === drain) state.interruptDrain = undefined;
        if (!settled && this.runtime.get(sessionId) === state) {
          // A wedged app-server cannot be interrupted; evict so the next turn respawns.
          // Identity check: a follow-up send may have already replaced the entry.
          logger.warn("Codex stop did not settle; discarding wedged session", { sessionId });
          yield* this.discardSession(sessionId);
        }
        this.runtime.recordUsage(sessionId);
      } else {
        this.releaseUnspawnedStop(sessionId);
      }
    }).pipe(Effect.mapError((cause) => cause instanceof ProviderOperationFailed ? cause : new ProviderOperationFailed({ cause, provider: this.id, operation: "stopSession" })), Effect.uninterruptible);
  }

  private releaseUnspawnedStop(sessionId: string): void {
    this.pendingSpawnTurns.delete(sessionId);
    const stagedBrowser = this.pendingBrowserAccess.get(sessionId);
    this.pendingBrowserAccess.delete(sessionId);
    if (stagedBrowser) this.host.browser.release(stagedBrowser.stage.leaseId);
  }

  private async cancelPlanQuestions(sessionId: string): Promise<void> {
    try {
      await this.planQuestions.drain(sessionId, "dismissed");
    } catch (error) {
      logger.warn("Codex question cancellation failed; interrupting the turn", { sessionId, error: String(error) });
    }
  }

  /**
   * Bound the turn-start and interrupt waits so a wedged app-server cannot hang
   * `stopSession` while the turn's "stopping" reservation suppresses terminals.
   */
  private async awaitStopSettled(state: CodexSessionState): Promise<boolean> {
    const attempt = (async () => {
      if (this.isBusy(state)) await this.interrupt(state);
    })();
    const timedOut = await this.waitWithDeadline(() => attempt.then(() => false), STOP_SETTLE_TIMEOUT_MS, true);
    if (!timedOut) return true;
    state.abandonedTurnExecutionId = state.currentTurnExecutionId;
    // Discard below kills the server, so a late interrupt rejection is expected.
    void attempt.catch(() => {});
    return false;
  }

  /** Interrupt one exact native child turn while retaining the parent session. */
  interruptChildTurn(
    sessionId: string,
    nativeThreadId: string,
    nativeTurnId: string,
  ): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.tryPromise({
      try: async (signal) => {
        const state = this.runtime.get(sessionId);
        if (!state) throw new Error(`Codex session is not active: ${sessionId}`);
        await state.server.interruptChildTurn(nativeThreadId, nativeTurnId, signal);
      },
      catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "interruptChildTurn" }),
    });
  }

  /**
   * Force-discard the pooled session so the next sendTurn spawns fresh. Pure
   * pool eviction via the runtime's `stop` (interrupt → close → hard kill),
   * leaving goals and pending permissions intact for the retry turn.
   */
  discardSession(sessionId: string): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      if (this.planQuestions.hasPending(sessionId)) yield* Effect.promise(() => this.expireNativeQuestions(sessionId));
      if (this.runtime.get(sessionId) === undefined) return;
      yield* Effect.tryPromise({ try: () => this.runtime.stop(sessionId), catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "discardSession" }) });
    }).pipe(Effect.uninterruptible);
  }

  /** A failed receipt write must not keep a dead session pooled or a turn open. */
  private async expireNativeQuestions(sessionId: string): Promise<void> {
    try {
      await this.planQuestions.drain(sessionId, "expired");
    } catch (error) {
      logger.warn("Codex question expiry failed", { sessionId, errorType: error instanceof Error ? error.name : "unknown" });
    }
  }

  /** Tears down all sessions, drains pending permissions, and stops the eviction timer. */
  shutdown(): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      for (const pending of this.pendingTurnRequests.values()) pending.controller.abort();
      const results: Result.Result<unknown, unknown>[] = yield* Effect.forEach([...this.liveSessionIds], (sessionId) => Effect.result(Effect.tryPromise({ try: () => this.planQuestions.drain(sessionId, "expired"), catch: (cause) => cause })), { concurrency: "unbounded" });
      // Drain everything up front: `runtime.shutdown` stops each session
      // (close drains per-session), but draining all here also clears any
      // permissions whose session never landed in the pool.
      this.drainPending(() => true);
      results.push(...yield* Effect.all([
        Effect.result(Effect.tryPromise({ try: () => this.runtime.shutdown(), catch: (cause) => cause })),
        Effect.result(Effect.tryPromise({ try: () => this.codexPorts.catalog.shutdown(), catch: (cause) => cause })),
      ], { concurrency: "unbounded" }));
      results.push(yield* Effect.result(Effect.tryPromise({ try: () => this.canonicalEventPublisher.stopAdmissionAndDrain(), catch: (cause) => cause })));
      yield* Scope.close(this.effectScope, Exit.void);
      this.pendingTurnRequests.clear();
      this.sdkSessionIds.clear();
      this.pendingSpawnTurns.clear();
      this.pendingBrowserAccess.clear();
      this.liveSessionIds.clear();
      this.activeCodexServers.clear();
      this.canonicalTurnRoutingsByThread.clear();
      this.pendingCanonicalTurnRoutingsByThread.clear();
      this.planModeSessions.clear();
      this.collaborationModeSetSessions.clear();
      const failures = results.flatMap((result) => Result.isFailure(result) ? [result.failure] : []);
      if (failures.length > 0) return yield* Effect.fail(new ProviderOperationFailed({ cause: new AggregateError(failures, "Codex provider shutdown failed"), provider: this.id, operation: "shutdown" }));
      logger.info("CodexProvider shutdown complete");
    }).pipe(Effect.uninterruptible);
  }
}
