import type { DiffStats } from "@mcode/contracts/models/diff-stats";
import { reportLaunchMark, reportLaunchResponse } from "./launch-marks";
import type { ThreadPullRequestLinkResult, ThreadPullRequestWatchResult } from "@mcode/contracts/thread-pull-request-links";
import type { FileChangedLines, FileReadResult, WorkspaceFileChanges, WorkspaceFileList } from "@mcode/contracts/models/workspace-file";
import type { ProjectIcon } from "@mcode/contracts/models/project-icon";
import type { FilesystemBrowseResult, WorkspaceCreateResult, ThreadCompletionResult, ThreadMovePreflight, ThreadMoveResult } from "@mcode/contracts/ws/methods";
import type { CreateProjectFromFolderResult, WorkspaceMoveFrame } from "@mcode/contracts/ws/workspace-move";
import type { ReviewComparisonResult, ReviewFileDiffResult, ReviewTurn } from "@mcode/contracts/models/review-comparison";
import type { TurnRevertPreview, TurnRevertResult } from "@mcode/contracts/models/turn-revert";
import type {
  McodeTransport,
  Workspace,
  WorkspaceEnrichment,
  Thread,
  BranchComparison,
  WorktreeInfo,
  AttachmentMeta,
  ProviderCatalogRequest,
  ProviderCatalogSnapshot,
  PrInfo,
  GitRefsListResult,
  PullRequestTargetsListResult,
  ToolCallRecord,
  ThoughtSegmentRecord,
  HookExecutionRecord,
  Settings,
  GitCommit,
  ProviderModelInfo,
  GitRemoteUrl,
  TerminalPreferencesResult,
  TerminalProfileList,
  TerminalWorkspacePreference,
  WorkspaceEnvironmentReadResult,
  WorkspaceEnvironmentActionRun,
} from "./types";
import { TurnRuntimeSnapshotSchema } from "@mcode/contracts/models/turn-runtime";
import { WS_CHANNELS } from "@mcode/contracts/ws/channels";
import { WS_METHODS } from "@mcode/contracts/ws/methods";
import { TerminalErrorCodeSchema } from "@mcode/contracts/models/terminal";
import type { CreateAndSendResult, SendMessageInput, CreateAndSendInput } from "@mcode/contracts/ws/methods";
import type { ThreadStartup, ThreadStartupListResult } from "@mcode/contracts/thread-startup";
import type { PullRequestCommitsRequest, PullRequestCommitsResult, PullRequestViewedFilesRequest, PullRequestViewedFilesResult, PullRequestSetFileViewedRequest, PullRequestSetFileViewedResult, PullRequestCapabilitiesRequest, PullRequestCapabilitiesResult, PullRequestListRequest, PullRequestListResult, PullRequestGetRequest, PullRequestGetResult, PullRequestTimelineRequest, PullRequestTimelineResult, PullRequestFilesRequest, PullRequestFilesResult, PullRequestPatchRequest, PullRequestPatchResult, PullRequestCancelRequest, PullRequestCancelResult, PullRequestCreateReviewTaskRequest, PullRequestCreateReviewTaskResult, PullRequestReviewLinkRequest, PullRequestReviewLinkResult, PullRequestPostCommentRequest, PullRequestPostCommentResult, PullRequestSubmitReviewRequest, PullRequestSubmitReviewResult, PullRequestSetReadinessRequest, PullRequestSetReadinessResult, PullRequestCloseRequest, PullRequestCloseResult, PullRequestReopenRequest, PullRequestReopenResult, PullRequestSetThreadResolvedRequest, PullRequestSetThreadResolvedResult, PullRequestReplyToThreadRequest, PullRequestReplyToThreadResult, PullRequestResolveRequest, PullRequestResolveResult, PullRequestMergeRequest, PullRequestMergeResult, PullRequestEnableAutoMergeRequest, PullRequestEnableAutoMergeResult, PullRequestDisableAutoMergeRequest, PullRequestDisableAutoMergeResult, PullRequestCandidatesRequest, PullRequestReviewerCandidatesResult, PullRequestLabelCandidatesResult, PullRequestRequestReviewRequest, PullRequestRequestReviewResult, PullRequestRemoveReviewRequestRequest, PullRequestRemoveReviewRequestResult, PullRequestAddLabelRequest, PullRequestAddLabelResult, PullRequestRemoveLabelRequest, PullRequestRemoveLabelResult, PullRequestMergeStackRequest, PullRequestMergeStackResult, PullRequestStacksRequest, PullRequestStacksResult, PullRequestSinceReviewRequest, PullRequestSinceReviewResult } from "@mcode/contracts/pull-requests";
import type { PullRequestStageAttachmentRequest, PullRequestStageAttachmentResult } from "@mcode/contracts/pull-request-attachments";
import type { BrowserAutomationHostRegistration, BrowserAutomationHostDispatchTarget, BrowserAutomationResponse } from "@mcode/contracts/models/browser-automation";
import type { VisualPreviewResponse } from "@mcode/contracts/ws/visual-preview";
import type { TerminalBackendCapabilities } from "@mcode/contracts/models/terminal-backend";
import type { TerminalDiagnosticsBundle } from "@mcode/contracts/models/terminal-diagnostics";
import type { TerminalCustomProfile, TerminalProfileReference } from "@mcode/contracts/models/terminal";
import type { PaginatedMessages } from "@mcode/contracts/models/message";
import type { ConversationPage } from "@mcode/contracts/models/conversation-page";
import type { ConversationNewerPage, ConversationNewerPageRequest } from "@mcode/contracts/models/conversation-newer-page";
import type { ConversationOlderPage, ConversationOlderPageRequest } from "@mcode/contracts/models/conversation-older-page";
import type { ConversationTail } from "@mcode/contracts/models/conversation-tail";
import type { SubagentRoster, SubagentDetail } from "@mcode/contracts/models/subagent-roster";
import type { CanonicalSubagentStopResult } from "@mcode/contracts/models/canonical-subagent-roster";
import type { BackgroundCommand } from "@mcode/contracts/models/tool-call-record";
import type { SetThreadSubscriptionsInput } from "@mcode/contracts/ws/methods";
import type { TurnSnapshot } from "@mcode/contracts/models/turn-snapshot";
import type { PrDraft, CreatePrResult, ThreadChecks } from "@mcode/contracts/github";
import type { ProviderUsageInfo } from "@mcode/contracts/providers/usage";
import type { ProviderAvailability } from "@mcode/contracts/providers/availability";
import type { ProviderStatus } from "@mcode/contracts/providers/provider-status";
import type { GoalLookupResult } from "@mcode/contracts/models/goal";
import { TERMINAL_DATA_TAG, decodeTerminalDataFrame } from "@mcode/contracts/ws/terminal-legacy-binary";
import { stagedSnapshotIds } from "@/lib/staged-snapshot-ids";
import { useThreadStore } from "@/stores/threadStore";
import type { ApprovalRequest } from "@mcode/contracts/models/approval";
import type { BuildStage } from "@mcode/contracts/build-stage";
import { setAttachmentTransportWsUrl } from "@/lib/attachment-url";
import { LegacyTerminalClient } from "@/features/terminal/adapters/legacy/legacy-terminal-client";
import type {
  TerminalActiveSession,
  TerminalClient,
  TerminalClientSubscription,
} from "@/features/terminal/adapters/terminal-client";
import { TerminalRpcError } from "./terminal-rpc-error";

/** Minimum reconnect delay in milliseconds. */
const MIN_RECONNECT_MS = 1000;
/** Maximum reconnect delay in milliseconds. */
const MAX_RECONNECT_MS = 30_000;
const CREATE_REPLAY_CONNECTION_TIMEOUT_MS = 120_000;
/** Number of immediate (delay=0) retries on auth failure before falling back to exponential backoff. */
const MAX_IMMEDIATE_AUTH_RETRIES = 3;
/** Deadline for model discovery requested from the visible model picker. */
const PROVIDER_MODEL_LIST_TIMEOUT_MS = 10_000;
/** Deadline for choosing the Terminal backend before Terminal UI can continue. */
const TERMINAL_CAPABILITIES_TIMEOUT_MS = 10_000;
/** Deadline for a user-requested Terminal creation. */
/**
 * Upper bound for agent.confirmMessage. The server waits for any admission of
 * the message still running, which can include worktree setup, so this is
 * long; a lost response must still end, or the draft would wait forever.
 */
const CONFIRM_MESSAGE_TIMEOUT_MS = 120_000;

const TERMINAL_CREATE_TIMEOUT_MS = 20_000;
/** Deadline for closing a Terminal returned after its create request timed out. */
const TERMINAL_LATE_CREATE_CLEANUP_TIMEOUT_MS = 10_000;
/** Maximum Terminal creates whose late responses still need exact cleanup. */
const MAX_PENDING_TERMINAL_CREATE_CLEANUPS = 8;

/** Interval between liveness checks on an open socket. */
const HEARTBEAT_INTERVAL_MS = 5_000;
/** Silence after which the socket is treated as hung; far above the 5-15 s event-loop stalls of a loaded host. */
const SERVER_SILENCE_LIMIT_MS = 60_000;
/** Time a socket gets to hear from the server after the client itself was paused (sleep, throttled tab). */
const WAKE_GRACE_MS = 15_000;
/** Deadline for `agent.send` so a composer submit cannot park forever on a dead socket. */
const SEND_MESSAGE_TIMEOUT_MS = 20_000;

/** Minimum interval between desktop ensure-server-running requests. */
const ENSURE_SERVER_THROTTLE_MS = 15_000;
/** Timestamp of the last ensure-server-running request (module-level: one server per app). */
let lastEnsureServerAt = 0;

/**
 * Ask the Electron main process to verify (and silently restart) the server.
 * Throttled so rapid reconnect attempts do not stack health checks. No-op in
 * browser builds where `desktopBridge` is absent.
 *
 * Returns whether a request was actually issued. Exported for unit testing.
 */
export function requestEnsureServerRunning(now: number = Date.now()): boolean {
  if (now - lastEnsureServerAt < ENSURE_SERVER_THROTTLE_MS) return false;
  lastEnsureServerAt = now;
  if (typeof window === "undefined") return false;
  void window.desktopBridge?.ensureServerRunning?.()?.catch(() => {
    // Best-effort: reconnect backoff continues regardless.
  });
  return true;
}

/** Reset the ensure-server throttle. Test-only. */
export function resetEnsureServerThrottleForTest(): void {
  lastEnsureServerAt = 0;
}

/** Structured error returned by an RPC method, including typed error data. */
export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly data?: Record<string, unknown>,
    readonly retry?: string,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

interface RpcErrorDetails {
  readonly code: string;
  readonly message: string;
  readonly data?: Record<string, unknown>;
  readonly retry?: string;
}

function toTransportRpcError(error: unknown): Error {
  if (isTerminalRpcError(error)) return new TerminalRpcError(error);
  const details = readRpcErrorDetails(error);
  return new RpcError(details.message, details.code, details.data, details.retry);
}

function isTerminalRpcError(error: unknown): boolean {
  return isRecord(error) && TerminalErrorCodeSchema().safeParse(error.code).success;
}

function readRpcErrorDetails(error: unknown): RpcErrorDetails {
  if (!isRecord(error)) return { code: "RPC_ERROR", message: "RPC error" };
  const code = typeof error.code === "string" ? error.code : "RPC_ERROR";
  const message = typeof error.message === "string" ? error.message : "RPC error";
  const retry = typeof error.retry === "string" ? error.retry : undefined;
  const data = isRecord(error.data) ? error.data : undefined;
  return data ? { code, message, data, retry } : { code, message, retry };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Listener = (data: unknown) => void;

/**
 * Minimal event emitter for push channel subscriptions.
 * Components subscribe via `on()` and receive server-pushed payloads.
 */
export class PushEmitter {
  private listeners = new Map<string, Set<Listener>>();

  /** Subscribe to a push channel. Returns an unsubscribe function. */
  on(channel: string, fn: Listener): () => void {
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) this.listeners.delete(channel);
    };
  }

  /** Emit a payload to all listeners on a channel. */
  emit(channel: string, data: unknown): void {
    const set = this.listeners.get(channel);
    if (set) {
      for (const fn of set) {
        try {
          fn(data);
        } catch (err) {
          console.error(`[PushEmitter] Error in listener for "${channel}":`, err);
        }
      }
    }
  }

  /** Return the set of channels that have at least one listener. */
  channels(): string[] {
    return [...this.listeners.keys()];
  }
}

/** Singleton push emitter shared between ws-transport and ws-events. */
export const pushEmitter = new PushEmitter();

/**
 * Channels suppressed from WebSocket push delivery.
 * When a MessagePort handles a channel, it adds the channel name here
 * so WebSocket push messages for that channel are silently dropped.
 */
export const suppressedPushChannels = new Set<string>();

/**
 * Last seq number seen per ptyId.
 * Updated by TerminalView on each received PTY data frame and read by the
 * reconnect handler to call terminal.reattach with the correct lastSeq.
 */
export const ptyLastSeqMap = new Map<string, number>();

/** Resolves the selected Terminal session in the currently active panel scope. */
export function resolveSelectedTerminalId(input: {
  readonly activeThreadId: string | null;
  readonly activeWorkspaceId: string | null;
  readonly activeTerminalByScope: Readonly<Record<string, string | null>>;
}): string | null {
  const scopeId = input.activeThreadId ?? input.activeWorkspaceId;
  return scopeId ? input.activeTerminalByScope[scopeId] ?? null : null;
}

/** Returns whether reconnect may reattach the selected Terminal session for replay. */
export function shouldReattachSelectedTerminal(
  session: Pick<TerminalActiveSession, "ptyId" | "state">,
  selectedTerminalId: string | null,
): boolean {
  return session.ptyId === selectedTerminalId &&
    session.state !== "pending";
}

interface PendingCall {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

interface LateResponseHandler {
  readonly onSuccess?: (result: unknown) => void;
  readonly onSettled?: () => void;
}

interface RpcOptions {
  /** Bound this request without changing the transport's default timeout. */
  readonly timeoutMs?: number;
  /** Bound only the wait before the request is sent. */
  readonly waitToSendTimeoutMs?: number;
  /** Observe a successful send without changing response handling. */
  readonly onRequestSent?: () => void;
  /** Reclaims a resource when a timed-out request eventually succeeds. */
  readonly onLateSuccess?: (result: unknown) => void;
  /** Runs request-specific cleanup after a late response settles. */
  readonly onLateSettled?: () => void;
  /** Rejects a request before it consumes transport state. */
  readonly rejectBeforeRequest?: () => Error | null;
  /** Releases request-specific state after a normal response or failure. */
  readonly onRequestSettled?: () => void;
}

/** Raised when a request for an interactive control exceeds its bounded wait. */
export class RpcTimeoutError extends Error {
  constructor(readonly method: string) {
    super("Request timed out. Try again.");
    this.name = "RpcTimeoutError";
  }
}

/** Extracts the exact Terminal ID from a late successful create response. */
export function parseLateTerminalCreateId(
  method: "terminal.create",
  result: unknown,
): string | null {
  const parsed = WS_METHODS()[method].result.safeParse(result);
  return parsed.success ? readTerminalCreateId(parsed.data, "ptyId") : null;
}

function readTerminalCreateId(value: unknown, field: "ptyId" | "sessionId"): string | null {
  if (!value || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, field)) return null;
  const id = Reflect.get(value, field);
  return typeof id === "string" ? id : null;
}

/** Describes the current state of the WebSocket connection. */
export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "authFailed";

/** Options for configuring `createWsTransport` behavior. */
export interface WsTransportOptions {
  /** Called whenever the connection status changes. */
  onStatusChange?: (status: ConnectionStatus) => void;
  /** Called between reconnect attempts to refresh the server URL. */
  discoverServerUrl?: () => Promise<string>;
}

/**
 * Reconcile runningThreadIds with the server's authoritative set on (re)connect.
 *
 * Race-safe: captures each optimistic runtime identity before the RPC and
 * applies the response only to threads that have not advanced while it was
 * in flight. Unchanged stale threads are dropped; newer push state wins.
 *
 * Exported for unit testing.
 */
export async function hydrateRunningThreadsFromServer(
  rpcCall: (method: string, params: unknown) => Promise<unknown>,
): Promise<void> {
  const beforeHydration = useThreadStore.getState();
  const observed = new Map(
    [...beforeHydration.runningThreadIds].map((threadId) => {
      const record = beforeHydration.records.get(threadId);
      return [threadId, {
        turnExecutionId: record?.turnExecutionId ?? null,
        runtimePhase: record?.runtimePhase ?? "idle",
      }] as const;
    }),
  );
  try {
    const result = await rpcCall("agent.listRunning", {});
    const snapshots = TurnRuntimeSnapshotSchema().array().parse(result);
    useThreadStore.getState().hydrateThreadRuntimes(snapshots, observed);
  } catch {
    // Best-effort; optimistic state remains if the call fails.
  }
}

/**
 * Create a WebSocket-based transport that implements `McodeTransport`.
 *
 * Every method maps to a single JSON-RPC call matching the server's
 * `WS_METHODS` names. Server push messages are forwarded to `pushEmitter`.
 *
 * Includes automatic reconnection with exponential backoff and
 * re-subscription to push channels on reconnect.
 */
export function createWsTransport(
  initialUrl: string,
  options?: WsTransportOptions,
): McodeTransport & { close(): void; waitForConnection(timeoutMs: number): Promise<void> } {
  let url = initialUrl;
  let ws: WebSocket;
  let idCounter = 0;
  let pending = new Map<string, PendingCall>();
  let lateResponseHandlers = new Map<string, LateResponseHandler>();
  let disposeDevelopmentTools: (() => void) | undefined;
  const replayClient = import.meta.env.DEV
    ? Promise.all([import("@/features/replay/replay-client"), import("@/features/replay/replay-application")])
      .then(([{ createReplayClient }, { installReplayClient }]) => {
        const client = createReplayClient((method, params) => rpc<unknown>(method, params));
        if (!closed) disposeDevelopmentTools = installReplayClient(client);
        return client;
      })
    : null;
  // Each reservation holds a terminal create until it either resolves or its
  // late response can clean up the unknown terminal. The cap bounds a stalled
  // server while allowing normal retries after one visible timeout.
  const pendingTerminalCreateCleanups = new Set<symbol>();
  const freshTurnDiffThreads = new Set<string>();
  let closed = false;
  let reconnectDelay = MIN_RECONNECT_MS;
  let hasConnected = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatGeneration = 0;
  // performance.now() timestamps: the wall clock can jump backward and would
  // silently disable the silence limit.
  let lastInboundAt = 0;
  let lastTickAt = 0;
  let probeInFlight = false;
  let probeSentAt = 0;
  // Set once a client gap has been forgiven; only real inbound traffic clears
  // it, so repeated pauses cannot keep a dead socket alive.
  let wakeGraceUsed = false;
  // Per probe, not per inbound frame: push frames must not re-arm it, or each
  // paused tick would push the same unanswered probe's deadline back again.
  let probeGraceUsed = false;
  let terminalSelectionPromise: Promise<TerminalBackendCapabilities> | null = null;
  // Track consecutive auth failures so we apply backoff after 3 immediate
  // retries, preventing a tight loop when the token is persistently wrong.
  let consecutiveAuthFailures = 0;

  async function reattachTerminalSession(
    terminalClient: TerminalClient,
    session: TerminalActiveSession,
  ): Promise<void> {
    // -1 means "I have seen nothing" — server replays everything including seq=0.
    const lastSeq = ptyLastSeqMap.get(session.ptyId) ?? -1;
    const result = await terminalClient.reattach(session.ptyId, lastSeq);
    if (result.mode === "reset") {
      ptyLastSeqMap.set(session.ptyId, result.discardThrough);
      terminalClient.notifyReconnectGap(session.ptyId);
      return;
    }
    if (result.mode === "checkpoint") {
      ptyLastSeqMap.set(session.ptyId, result.checkpointThrough);
    }
  }

  async function reattachActiveTerminals(): Promise<void> {
    await terminalSelectionPromise;
    const activePtys = await terminalClient.listActive();
    const [terminalStoreModule, workspaceStoreModule] = await Promise.all([
      import("@/features/terminal/state/terminalStore"),
      import("@/features/projects/state/workspaceStore"),
    ]);
    terminalStoreModule.useTerminalStore.getState().reconcileActiveSessions(activePtys);
    const terminalState = terminalStoreModule.useTerminalStore.getState();
    const workspaceState = workspaceStoreModule.useWorkspaceStore.getState();
    const selectedTerminalId = resolveSelectedTerminalId({
      activeThreadId: workspaceState.activeThreadId,
      activeWorkspaceId: workspaceState.activeWorkspaceId,
      activeTerminalByScope: terminalState.activeTerminalByScope,
    });
    const selectedSessions = activePtys.filter((session) =>
      shouldReattachSelectedTerminal(session, selectedTerminalId),
    );
    await Promise.allSettled(
      selectedSessions.map((session) => reattachTerminalSession(terminalClient, session)),
    );
  }

  /** Resolves when the current WebSocket connection is open. */
  let ready: Promise<void>;
  let resolveReady: () => void = () => undefined;
  let rejectReady: (err: Error) => void = () => undefined;
  let readyPending = false;

  function resetReady() {
    // A still-pending promise may have rpc() calls parked on it; replacing it
    // would strand them forever.
    if (readyPending) return;
    readyPending = true;
    ready = new Promise<void>((resolve, reject) => {
      resolveReady = () => {
        readyPending = false;
        resolve();
      };
      rejectReady = (err) => {
        readyPending = false;
        reject(err);
      };
    });
    // Rejection is consumed by rpc() awaiters; this swallows it when close()
    // settles `ready` with no one parked on it.
    ready.catch(() => {});
  }

  function emitTerminalDataFrame(view: Uint8Array): void {
    try {
      const decoded = decodeTerminalDataFrame(view);
      if (!suppressedPushChannels.has("terminal.data")) {
        pushEmitter.emit("terminal.data", decoded);
      }
    } catch (error) {
      console.warn("[ws] failed to decode terminal.data frame", error);
    }
  }

  function handleBinaryMessage(data: ArrayBuffer): void {
    const view = new Uint8Array(data);
    if (view[0] === TERMINAL_DATA_TAG) {
      emitTerminalDataFrame(view);
      return;
    }
    console.warn("[ws] unknown binary tag 0x" + view[0]?.toString(16));
  }

  function parseSocketMessage(data: string): Record<string, unknown> | null {
    try {
      return JSON.parse(data) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  function handleRpcResponse(message: Record<string, unknown>): boolean {
    const id = typeof message.id === "string" ? message.id : null;
    if (!id) return false;
    const call = pending.get(id);
    return call
      ? settlePendingRpcResponse(id, call, message)
      : settleLateRpcResponse(id, message);
  }

  function settlePendingRpcResponse(
    id: string,
    call: PendingCall,
    message: Record<string, unknown>,
  ): true {
    pending.delete(id);
    if (message.error) call.reject(toTransportRpcError(message.error));
    else {
      reportLaunchResponse(call.method);
      call.resolve(message.result);
    }
    return true;
  }

  function settleLateRpcResponse(id: string, message: Record<string, unknown>): boolean {
    const handler = lateResponseHandlers.get(id);
    if (!handler) return false;
    lateResponseHandlers.delete(id);
    try {
      if (!message.error) handler.onSuccess?.(message.result);
    } finally {
      handler.onSettled?.();
    }
    return true;
  }

  function emitPushMessage(message: Record<string, unknown>): void {
    if (message.type !== "push") return;
    const channel = message.channel as string;
    if (channel === "turn.diffChanged") {
      const parsed = WS_CHANNELS["turn.diffChanged"].safeParse(message.data);
      if (parsed.success) freshTurnDiffThreads.add(parsed.data.threadId);
    }
    if (!suppressedPushChannels.has(channel)) pushEmitter.emit(channel, message.data);
  }

  function handleSocketMessage(data: unknown): void {
    if (data instanceof ArrayBuffer) {
      handleBinaryMessage(data);
      return;
    }
    const message = parseSocketMessage(data as string);
    if (!message || handleRpcResponse(message)) return;
    emitPushMessage(message);
  }

  function rejectStaleReplayReply(responseId: unknown): void {
    if (typeof responseId !== "string") return;
    const call = pending.get(responseId);
    pending.delete(responseId);
    call?.reject(new Error("Replay generation changed"));
    lateResponseHandlers.delete(responseId);
  }

  async function handleDevelopmentMessage(data: unknown): Promise<void> {
    const client = await replayClient;
    if (!client || data instanceof ArrayBuffer) {
      handleSocketMessage(data);
      return;
    }
    if (typeof data !== "string") return;
    const message = parseSocketMessage(data);
    if (!message) return;
    if (!client.acceptsReply(message.replay)) {
      rejectStaleReplayReply(message.id);
      return;
    }
    if (message.type === "push") {
      if (!client.acceptsPush(message.channel, message.data)) return;
      if (client.handlePush(message.channel, message.data)) return;
    }
    if (!handleRpcResponse(message)) emitPushMessage(message);
  }

  function connect(targetUrl?: string) {
    freshTurnDiffThreads.clear();
    resetReady();
    ws = new WebSocket(targetUrl ?? url);
    const socket = ws;
    ws.binaryType = "arraybuffer";

    ws.onopen = () => {
      reportLaunchMark("socketOpen");
      const reconnecting = hasConnected;
      hasConnected = true;
      reconnectDelay = MIN_RECONNECT_MS;
      consecutiveAuthFailures = 0;
      setAttachmentTransportWsUrl(url);
      resolveReady();
      if (replayClient) {
        void replayClient.then((client) => client.connect()).catch(() => {
          console.warn("[replay] Could not load recordings");
        });
      }
      options?.onStatusChange?.("connected");
      startHeartbeat();
      invalidateLiveTurnDiff();
      void selectTerminalClientWithRecovery();

      // Reconcile runningThreadIds with the server's authoritative set.
      // The client-side optimistic Set is lost on reload/reconnect; this
      // restores live-session indicators for threads the server is still running.
      const hydration = hydrateRunningThreadsFromServer((method, params) => rpc(method, params as Record<string, unknown>));
      void import("@/features/thread-attention/thread-attention-store").then(({ threadAttentionStore }) => {
        const observedAttention = threadAttentionStore.getState().byThreadId;
        return rpc<import("@mcode/contracts/models/thread-attention").ThreadAttention[]>("thread.listAttention", {})
          .then((attention) => threadAttentionStore.getState().hydrate(attention, observedAttention));
      })
        .catch((error: unknown) => console.warn("[thread-attention] hydration failed", error));
      void import("@/stores/approvalStore")
        .then(({ useApprovalStore }) => rpc<ApprovalRequest[]>("approval.listPending", {})
          .then((requests) => useApprovalStore.getState().hydrate(requests)))
        .catch((error: unknown) => console.warn("[approvals] hydration failed", error));
      // A steer sent before the drop may have no answer yet, and another window may hold steers.
      void import("@/features/conversation/composer/queue/queued-steer")
        .then(({ restoreQueuedSteers }) => restoreQueuedSteers())
        .catch((error: unknown) => console.warn("[queued-steer] restore failed", error));

      // Expose a sentinel in dev/test builds so Playwright can synchronize on
      // hydration completion before injecting agent events. Without this, tests
      // that call handleAgentEvent too early see their optimistic threadIds
      // classified as "pre-hydration" state and wiped by the server's response.
      if (import.meta.env.DEV && typeof window !== "undefined") {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (window as any).__mcodeHydrationComplete = false;
        hydration.finally(() => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (window as any).__mcodeHydrationComplete = true;
        });
      }

      // Deferred import avoids a circular dependency at module evaluation time.
      import("@/features/projects/state/workspaceStore").then(({ useWorkspaceStore }) => {
        if (reconnecting) void useWorkspaceStore.getState().loadWorkspaces();
        const { hydrateThreads, refreshActiveConversation, recoverPreparingThreads } = useWorkspaceStore.getState();
        void recoverPreparingThreads();
        hydrateThreads()
          .then(() => refreshActiveConversation())
          .catch(() => {});
      });

      // Reattach active terminals after reconnect.
      // Deferred import avoids a circular dependency at module evaluation time.
      void reattachActiveTerminals().catch((error: unknown) => {
        console.warn("[terminal] Could not restore terminal records", error);
      });
    };

    ws.onmessage = (event) => {
      // Any frame proves the server is alive, so count it before parsing or
      // channel suppression can drop it. A replaced socket must not vouch for
      // its replacement.
      if (ws === socket) {
        lastInboundAt = performance.now();
        wakeGraceUsed = false;
      }
      if (replayClient) {
        void handleDevelopmentMessage(event.data).catch(() => {
          console.warn("[replay] Invalid development message");
        });
      } else {
        handleSocketMessage(event.data);
      }
    };

    ws.onclose = (event: CloseEvent) => {
      freshTurnDiffThreads.clear();
      stopHeartbeat();
      rejectPending("WebSocket disconnected");
      lateResponseHandlers = new Map();
      pendingTerminalCreateCleanups.clear();
      invalidateLiveTurnDiff();
      if (!closed) {
        // Re-arm `ready` so rpc() calls park until the reconnect opens instead
        // of sending on a dead socket.
        resetReady();
        const isAuthFailure = event.code === 4001;
        options?.onStatusChange?.(isAuthFailure ? "authFailed" : "reconnecting");
        scheduleReconnect(isAuthFailure);
      }
    };

    ws.onerror = () => {
      // onclose will fire after onerror; no extra handling needed.
    };
  }

  function rejectPending(reason: string) {
    for (const { reject } of pending.values()) {
      reject(new Error(reason));
    }
    pending = new Map();
  }

  // A paused client (sleep, throttled tab, blocked renderer) could not hear the
  // server either, so grant the server one short window to be heard. A grace is
  // spent only when it moves a deadline forward: a short pause that leaves the
  // deadline alone must not use up the grace a later long sleep needs.
  function grantWakeGrace(now: number): void {
    const graceStart = now - (SERVER_SILENCE_LIMIT_MS - WAKE_GRACE_MS);
    if (!wakeGraceUsed && graceStart > lastInboundAt) {
      wakeGraceUsed = true;
      lastInboundAt = graceStart;
    }
    // A probe sent before the pause could not be answered to a paused client.
    // Inbound frames re-arm the silence grace above, so the probe needs its own
    // flag: otherwise a throttled renderer that sees a push between every tick
    // would extend one unanswered probe forever. A grace spent late in the
    // probe's window leaves a later long sleep no grace; that costs one
    // reconnect for a server already 45 s silent, which is accepted on purpose.
    if (probeInFlight && !probeGraceUsed && graceStart > probeSentAt) {
      probeGraceUsed = true;
      probeSentAt = graceStart;
    }
  }

  // A slow server is not a dead one: a loaded host can stall its event loop for
  // seconds while push frames keep flowing. Any inbound frame proves the socket
  // carries traffic, so silence alone catches a hung server or a half-open
  // socket, which never fires `close`. Frames do not prove requests are being
  // answered, though, and many RPCs have no deadline of their own. A probe left
  // unanswered for the same limit means the request path is broken, so close
  // locally and let onclose reject pending calls and reconnect.
  function heartbeatTick(): void {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    const now = performance.now();
    const gap = now - lastTickAt;
    lastTickAt = now;
    if (gap > 2 * HEARTBEAT_INTERVAL_MS) grantWakeGrace(now);
    if (now - lastInboundAt >= SERVER_SILENCE_LIMIT_MS) {
      ws.close();
      return;
    }
    if (probeInFlight && now - probeSentAt >= SERVER_SILENCE_LIMIT_MS) {
      ws.close();
      return;
    }
    if (probeInFlight) return;
    probeInFlight = true;
    probeSentAt = now;
    probeGraceUsed = false;
    const socket = ws;
    const generation = heartbeatGeneration;
    const clearProbe = () => {
      // A settled probe from a previous connection must not free its
      // replacement's probe slot.
      if (ws !== socket || generation !== heartbeatGeneration) return;
      probeInFlight = false;
    };
    // No RPC deadline: a timeout would free the probe slot before the age check
    // above could close the socket. Closing rejects the call instead.
    void rpc<string>("app.version", {}).then(clearProbe, clearProbe);
  }

  function startHeartbeat(): void {
    stopHeartbeat();
    const now = performance.now();
    lastInboundAt = now;
    lastTickAt = now;
    heartbeatTimer = setInterval(heartbeatTick, HEARTBEAT_INTERVAL_MS);
  }

  function stopHeartbeat(): void {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    heartbeatGeneration++;
    probeInFlight = false;
    probeSentAt = 0;
    wakeGraceUsed = false;
    probeGraceUsed = false;
  }

  function invalidateLiveTurnDiff(): void {
    void Promise.all([import("@/features/projects/state/workspaceStore"), import("@/stores/diffStore")]).then(([workspace, diff]) => {
      const threadId = workspace.useWorkspaceStore.getState().activeThreadId;
      if (threadId) diff.useDiffStore.getState().bumpDiffRevision(threadId);
    });
  }

  function scheduleReconnect(immediate = false) {
    if (reconnectTimer) return;

    // Non-auth disconnects may mean the server died (e.g. killed during OS
    // sleep). Ask the desktop main process to health-check and self-heal it;
    // throttled so backoff retries do not stack requests.
    if (!immediate) {
      requestEnsureServerRunning();
    }

    // Auth failures use immediate reconnect (delay=0) for the first
    // MAX_IMMEDIATE_AUTH_RETRIES attempts, then fall back to normal backoff
    // to avoid a tight loop when the token is persistently wrong.
    const useImmediate = immediate && consecutiveAuthFailures < MAX_IMMEDIATE_AUTH_RETRIES;
    // Cap the counter so it does not grow unboundedly past the threshold.
    if (immediate && consecutiveAuthFailures < MAX_IMMEDIATE_AUTH_RETRIES) consecutiveAuthFailures++;
    const delay = useImmediate ? 0 : reconnectDelay;

    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      // Increase backoff for connectivity failures and for auth failures that
      // have exceeded the immediate-retry limit.
      if (!useImmediate) {
        reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_MS);
      }
      if (options?.discoverServerUrl) {
        try {
          const newUrl = await options.discoverServerUrl();
          url = newUrl;
        } catch {
          // Discovery failed, retry with current URL
        }
      }
      // close() cannot cancel a callback already awaiting discovery; bail so a
      // new socket (and a fresh `ready` promise) is not created after dispose.
      if (closed) return;
      connect();
    }, delay);
  }

  /** Send a JSON-RPC request and return the result. */
  function rpc<T>(
    method: string,
    params: Record<string, unknown>,
    options?: RpcOptions,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const immediateError = options?.rejectBeforeRequest?.();
      if (immediateError) {
        reject(immediateError);
        return;
      }
      let settled = false;
      let requestId: string | null = null;
      let waitToSendTimer: ReturnType<typeof setTimeout> | null = null;
      const deadline = options?.timeoutMs === undefined
        ? null
        : setTimeout(() => {
          if (settled) return;
          settled = true;
          if (requestId) pending.delete(requestId);
          if (requestId && options.onLateSuccess) {
            lateResponseHandlers.set(requestId, {
              onSuccess: options.onLateSuccess,
              onSettled: options.onLateSettled,
            });
          } else {
            options?.onRequestSettled?.();
          }
          reject(new RpcTimeoutError(method));
        }, options.timeoutMs);
      const complete = (value: unknown) => {
        if (settled) return;
        settled = true;
        if (deadline !== null) clearTimeout(deadline);
        if (waitToSendTimer !== null) clearTimeout(waitToSendTimer);
        options?.onRequestSettled?.();
        resolve(value as T);
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        if (deadline !== null) clearTimeout(deadline);
        if (waitToSendTimer !== null) clearTimeout(waitToSendTimer);
        options?.onRequestSettled?.();
        reject(error);
      };
      if (options?.waitToSendTimeoutMs !== undefined) {
        waitToSendTimer = setTimeout(() => fail(new Error("Could not reconnect to confirm thread creation")), options.waitToSendTimeoutMs);
      }

      void ready.then(
        () => {
          if (settled) return;
          // `ready` may have resolved on a socket that closed before this
          // continuation ran; send() on a dead socket is silently dropped and the
          // request would sit in `pending` forever.
          if (ws.readyState !== WebSocket.OPEN) {
            fail(new Error("WebSocket disconnected"));
            return;
          }
          requestId = `req_${++idCounter}`;
          pending.set(requestId, { method, resolve: complete, reject: fail });
          try {
            ws.send(JSON.stringify({ id: requestId, method, params }));
            if (waitToSendTimer !== null) clearTimeout(waitToSendTimer);
            options?.onRequestSent?.();
          } catch (error) {
            pending.delete(requestId);
            fail(error instanceof Error ? error : new Error("WebSocket send failed"));
          }
        },
        (error: Error) => fail(error),
      );
    });
  }

  const terminalClient = new LegacyTerminalClient(
    <T>(method: string, params: Record<string, unknown>) =>
      rpc<T>(method, params, terminalRpcOptions(method)),
  );

  function terminalRpcOptions(method: string): RpcOptions | undefined {
    if (method !== "terminal.create") {
      return undefined;
    }
    const cleanupReservation = Symbol();
    return {
      timeoutMs: TERMINAL_CREATE_TIMEOUT_MS,
      onLateSuccess: (result) => cleanupLateTerminalCreate(method, result),
      onLateSettled: () => {
        pendingTerminalCreateCleanups.delete(cleanupReservation);
      },
      rejectBeforeRequest: () => {
        if (pendingTerminalCreateCleanups.size >= MAX_PENDING_TERMINAL_CREATE_CLEANUPS) {
          return new Error("Too many terminal creations are awaiting cleanup. Try again shortly.");
        }
        pendingTerminalCreateCleanups.add(cleanupReservation);
        return null;
      },
      onRequestSettled: () => {
        pendingTerminalCreateCleanups.delete(cleanupReservation);
      },
    };
  }

  function cleanupLateTerminalCreate(method: string, result: unknown): void {
    if (method !== "terminal.create") return;
    const terminalId = parseLateTerminalCreateId(method, result);
    if (!terminalId) return;
    const reportCleanupFailure = (error: unknown) => {
      console.warn("[terminal] Could not clean up a terminal created after its request timed out", error);
    };
    void rpc<void>("terminal.kill", { ptyId: terminalId }, {
      timeoutMs: TERMINAL_LATE_CREATE_CLEANUP_TIMEOUT_MS,
    }).catch(reportCleanupFailure);
  }

  async function selectTerminalClient(): Promise<TerminalBackendCapabilities> {
    const capabilities = await rpc<TerminalBackendCapabilities>("terminal.capabilities", {}, {
      timeoutMs: TERMINAL_CAPABILITIES_TIMEOUT_MS,
    });
    return capabilities;
  }

  function selectTerminalClientWithRecovery(): Promise<TerminalBackendCapabilities> {
    const selection = selectTerminalClient();
    terminalSelectionPromise = selection;
    void selection.catch(() => {
      if (terminalSelectionPromise === selection) terminalSelectionPromise = null;
    });
    return selection;
  }

  async function terminalCapabilities(): Promise<TerminalBackendCapabilities> {
    return terminalSelectionPromise ?? selectTerminalClientWithRecovery();
  }

  async function withTerminalClient<T>(
    operation: (client: TerminalClient) => Promise<T>,
  ): Promise<T> {
    await terminalCapabilities();
    return operation(terminalClient);
  }

  /**
   * Send a binary payload via WebSocket with a JSON header for correlation.
   * 1. Sends a JSON text frame with upload metadata and request ID
   * 2. Immediately sends the binary data as a binary frame
   * 3. Server matches the binary frame to the header and responds on the same ID
   */
  async function rpcBinary<T>(
    method: string,
    meta: Record<string, unknown>,
    payload: ArrayBuffer,
  ): Promise<T> {
    await ready;
    return new Promise<T>((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) {
        reject(new Error("WebSocket disconnected"));
        return;
      }
      const id = `req_${++idCounter}`;
      pending.set(id, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      try {
        // Step 1: Send JSON header
        ws.send(JSON.stringify({ type: "binary-upload", id, method, meta }));
        // Step 2: Send binary payload
        ws.send(payload);
      } catch (err) {
        pending.delete(id);
        reject(err);
      }
    });
  }

  /**
   * Wait for the WebSocket to establish a connection, or reject if
   * the timeout elapses first.
   */
  function waitForConnection(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const displayUrl = url.split("?")[0];
        reject(new Error(`Could not connect to server at ${displayUrl}`));
      }, timeoutMs);

      ready.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  async function waitForCreateReplayConnection(deadline: number): Promise<void> {
    while (!closed) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Could not reconnect to confirm thread creation");
      await waitForConnection(remaining);
      if (ws.readyState === WebSocket.OPEN) return;
      // `ready` can still refer to the old socket before its close event runs.
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("Transport closed");
  }

  async function createAndSendWithReconnect(params: Record<string, unknown>): Promise<CreateAndSendResult> {
    let reconnectDeadline = Date.now() + CREATE_REPLAY_CONNECTION_TIMEOUT_MS;
    while (true) {
      if (ws.readyState !== WebSocket.OPEN) await waitForCreateReplayConnection(reconnectDeadline);
      const remaining = reconnectDeadline - Date.now();
      if (remaining <= 0) throw new Error("Could not reconnect to confirm thread creation");
      let requestSent = false;
      try {
        return await rpc<CreateAndSendResult>("agent.createAndSend", params, {
          waitToSendTimeoutMs: remaining,
          onRequestSent: () => { requestSent = true; },
        });
      } catch (error) {
        if (closed || !(error instanceof Error) || error instanceof RpcError || error.message !== "WebSocket disconnected") throw error;
        if (requestSent) reconnectDeadline = Date.now() + CREATE_REPLAY_CONNECTION_TIMEOUT_MS;
        await waitForCreateReplayConnection(reconnectDeadline);
      }
    }
  }

  // Kick off the first connection.
  connect();

  return {
    waitForConnection,
    registerVisualPreviewHost: () => rpc<void>("visualPreview.host.register", {}),
    respondToVisualPreview: (response: VisualPreviewResponse) => rpc<void>("visualPreview.host.respond", response),
    registerBrowserAutomationHost: (registration: BrowserAutomationHostRegistration) =>
      rpc<{ generation: number; desktopInstanceId: string }>(
        "browserAutomation.host.register",
        { registration },
      ),
    updateBrowserAutomationHostTargets: (
      hostId: string,
      generation: number,
      targets: readonly BrowserAutomationHostDispatchTarget[],
    ) => rpc<void>("browserAutomation.host.updateTargets", { hostId, generation, targets }),
    respondToBrowserAutomationRequest: (
      hostId: string,
      generation: number,
      response: BrowserAutomationResponse,
      target?: BrowserAutomationHostDispatchTarget,
    ) => rpc<void>("browserAutomation.host.respond", {
      hostId,
      generation,
      response,
      ...(target ? { target } : {}),
    }),
    heartbeatBrowserAutomationHost: (
      hostId: string,
      generation: number,
      observedAt: number,
    ) => rpc<void>("browserAutomation.host.heartbeat", { hostId, generation, observedAt }),
    cancelBrowserAutomationRequest: (
      hostId: string,
      generation: number,
      requestId: string,
      sequence: number,
      reason: "human-interrupted" | "user-stopped" | "host-shutdown",
    ) => rpc<void>("browserAutomation.host.cancel", {
      hostId,
      generation,
      requestId,
      sequence,
      reason,
    }),
    // Workspace
    listWorkspaces: () => rpc<Workspace[]>("workspace.list", {}),
    createWorkspace: (name, path) => rpc<WorkspaceCreateResult>("workspace.create", { name, path }),
    createNoProjectWorkspace: (id, nameHint) => rpc<Workspace>("workspace.createNoProject", { id, nameHint }),
    renameWorkspace: (id, name) => rpc<Workspace>("workspace.rename", { id, name }),
    resolveProjectIcons: async (workspaceIds) =>
      (await rpc<{ icons: ProjectIcon[] }>("workspace.icon.resolve", { workspaceIds })).icons,
    setProjectIcon: (workspaceId, iconPath) => rpc<ProjectIcon>("workspace.icon.set", { workspaceId, iconPath }),
    listProjectIconCandidates: (workspaceId, query, limit) =>
      rpc<{ files: string[]; total: number }>("workspace.icon.candidates", { workspaceId, query, limit }),
    readWorkspaceEnvironment: (workspaceId, threadId) =>
      rpc<WorkspaceEnvironmentReadResult>("workspace.environment.read", { workspaceId, threadId }),
    saveWorkspaceEnvironment: (workspaceId, document, sourceRevision, threadId) =>
      rpc<WorkspaceEnvironmentReadResult>("workspace.environment.save", {
        workspaceId,
        threadId,
        document,
        sourceRevision,
      }),
    setWorkspaceEnvironmentStorageMode: (workspaceId, storageMode, threadId) =>
      rpc<WorkspaceEnvironmentReadResult>("workspace.environment.storage.set", { workspaceId, storageMode, threadId }),
    approveWorkspaceEnvironmentCommand: (threadId, target, fingerprint) =>
      rpc<void>("workspace.environment.command.approve", { threadId, target, fingerprint }),
    forgetWorkspaceEnvironmentApproval: (workspaceId, actionId) =>
      rpc<void>("workspace.environment.command.forget", { workspaceId, actionId }),
    continueAutomaticSetup: (threadId) =>
      rpc<import("@mcode/contracts/models/workspace-environment").WorkspaceEnvironmentAutomaticSetupSnapshot>(
        "workspace.environment.automaticSetup.continue",
        { threadId },
      ),
    retryAutomaticSetup: (threadId) =>
      rpc<import("@mcode/contracts/models/workspace-environment").WorkspaceEnvironmentAutomaticSetupSnapshot>(
        "workspace.environment.automaticSetup.retry",
        { threadId },
      ),
    listWorkspaceActionRuns: async (threadId) =>
      (await rpc<{ runs: WorkspaceEnvironmentActionRun[] }>(
        "workspace.environment.action.list",
        { threadId },
      )).runs,
    startWorkspaceAction: (threadId, actionId, expectedRunId) =>
      rpc<WorkspaceEnvironmentActionRun>("workspace.environment.action.start", { threadId, actionId, expectedRunId }),
    stopWorkspaceAction: async (threadId, actionId) =>
      (await rpc<{ run: WorkspaceEnvironmentActionRun | null }>(
        "workspace.environment.action.stop",
        { threadId, actionId },
      )).run,
    restartWorkspaceAction: (threadId, actionId) =>
      rpc<WorkspaceEnvironmentActionRun>("workspace.environment.action.restart", { threadId, actionId }),
    getWorkspaceActionRun: async (threadId, actionId) =>
      (await rpc<{ run: WorkspaceEnvironmentActionRun | null }>(
        "workspace.environment.action.get",
        { threadId, actionId },
      )).run,
    deleteWorkspace: (id) => rpc<boolean>("workspace.delete", { id }),
    touchLastOpened: (id) => rpc<void>("workspace.touchLastOpened", { id }),
    reorderWorkspace: (id, newIndex) =>
      rpc<void>("workspace.reorder", { id, newIndex }),
    pinWorkspace: (id, pinned) => rpc<void>("workspace.pin", { id, pinned }),
    removeRecent: (id) => rpc<void>("workspace.removeRecent", { id }),
    enrichWorkspaces: (ids) =>
      rpc<{ items: WorkspaceEnrichment[] }>("workspace.enrich", { ids }),
    filesystemBrowse: (path) =>
      rpc<FilesystemBrowseResult>("filesystem.browse", { path }),

    // Thread
    createThread: (workspaceId, title, mode, branch) =>
      rpc<Thread>("thread.create", { workspaceId, title, mode, branch }),
    listAllThreads: () => rpc<Thread[]>("thread.listAll", {}),
    listRecentThreads: (limit) =>
      rpc<import("./types").RecentThread[]>("thread.recent", limit !== undefined ? { limit } : {}),
    searchThreads: (opts) =>
      rpc<{ threads: Thread[]; workspaces: { id: string; name: string; path: string }[] }>(
        "thread.search",
        {
          query: opts.query,
          filters: opts.filters,
          sort: opts.sort,
          limit: opts.limit,
        },
      ),
    deleteThread: (threadId, cleanupWorktree) =>
      rpc<boolean>("thread.delete", { threadId, cleanupWorktree }),
    completeThread: (threadId, holdMs) => rpc<ThreadCompletionResult>("thread.complete", holdMs === undefined ? { threadId } : { threadId, holdMs }),
    reopenThread: (threadId) => rpc<Thread>("thread.reopen", { threadId }),
    countBlockedThreadCleanupCandidates: () =>
      rpc<{ count: number }>("thread.cleanupBlockedCount", {}),
    retryThreadCleanup: (threadId) =>
      rpc<Thread>("thread.retryCleanup", { threadId }),
    updateThreadTitle: (threadId, title) =>
      rpc<boolean>("thread.updateTitle", { threadId, title }),
    moveThreadToProject: (input) => rpc<ThreadMoveResult>("thread.moveToProject", input),
    readThreadMovePreflight: (threadId) => rpc<ThreadMovePreflight | null>("thread.moveToProjectPreflight", { threadId }),
    createProjectFromFolder: (input) => rpc<CreateProjectFromFolderResult>("thread.createProjectFromFolder", input),
    cancelProjectMove: (input) => rpc<{ cancelled: boolean }>("thread.cancelProjectMove", input),
    readWorkspaceMoveStatus: (input) => rpc<WorkspaceMoveFrame | null>("workspace.move.status", input),
    updateThreadSettings: (threadId, settings) =>
      rpc<boolean>("thread.updateSettings", {
        threadId,
        reasoningLevel: settings.reasoningLevel,
        interactionMode: settings.interactionMode,
        orchestrationMode: settings.orchestrationMode,
        permissionMode: settings.permissionMode,
        thinking: settings.thinking,
        fastMode: settings.fastMode,
        devinMode: settings.devinMode,
        defaultOpenInApp: settings.defaultOpenInApp,
        autoCompleteOnMerge: settings.autoCompleteOnMerge,
      }),
    listAttention: () => rpc<import("@mcode/contracts/models/thread-attention").ThreadAttention[]>("thread.listAttention", {}),
    acknowledgeSeen: (threadId, throughSequence) => rpc<import("@mcode/contracts/models/thread-attention").AcknowledgeSeenResult>("thread.acknowledgeSeen", { threadId, throughSequence }),
    syncThreadPrs: () => rpc<{ checked: number }>("thread.syncPrs", {}),

    // Git
    listRefs: (params) => rpc<GitRefsListResult>("git.refs.list", params),
    listPullRequestTargets: (params) => rpc<PullRequestTargetsListResult>("github.pullRequestTargets.list", params),
    linkThreadPullRequest: (threadId, url) => rpc<ThreadPullRequestLinkResult>("thread.pullRequest.link", { threadId, url }),
    unlinkThreadPullRequest: (threadId, number) =>
      rpc<{ outcome: "wasLinked" | "notLinked" }>("thread.pullRequest.unlink", { threadId, number }),
    watchThreadPullRequest: (threadId, number) =>
      rpc<ThreadPullRequestWatchResult>("thread.pullRequest.watch", { threadId, number }),
    unwatchThreadPullRequest: (threadId, number) =>
      rpc<ThreadPullRequestWatchResult>("thread.pullRequest.unwatch", { threadId, number }),
    getCurrentBranch: (workspaceId) => rpc<string | null>("git.currentBranch", { workspaceId }),
    checkoutBranch: (workspaceId, branch) =>
      rpc<void>("git.checkout", { workspaceId, branch }),
    createBranch: (workspaceId, name, threadId) =>
      rpc<{ branch: string }>("git.createBranch", {
        workspaceId,
        name,
        ...(threadId ? { threadId } : {}),
      }),
    listWorktrees: (workspaceId) => rpc<WorktreeInfo[]>("git.listWorktrees", { workspaceId }),

    // Agent
    sendMessage: async (input: SendMessageInput) => {
      const { replyToMessageId, quotedText, ...command } = input;
      const stagedDraftImageIds = stagedSnapshotIds(input.previewAnnotations);
      try {
        await rpc<void>("agent.send", {
          ...command,
          ...(stagedDraftImageIds.length > 0 && { stagedDraftImageIds }),
          ...(replyToMessageId && { replyToMessageId }),
          ...(quotedText && { quotedText }),
        }, { timeoutMs: SEND_MESSAGE_TIMEOUT_MS });
      } catch (error) {
        if (!input.messageId || error instanceof RpcError) throw error;
        // A lost acknowledgement does not undo admission. Confirm this exact
        // prompt after reconnect rather than rolling it back or sending it twice.
        let admission: { admitted: boolean };
        try {
          admission = await rpc<{ admitted: boolean }>("agent.confirmMessage", {
            threadId: input.threadId,
            messageId: input.messageId,
          }, { timeoutMs: CONFIRM_MESSAGE_TIMEOUT_MS });
        } catch {
          throw error;
        }
        if (!admission.admitted) throw error;
      }
    },
    steerTurn: (params) => rpc<import("@mcode/contracts/models/turn-steer").TurnSteerResult>("agent.steer", params),
    listHeldSteers: () => rpc<import("@mcode/contracts/models/turn-steer").ListHeldSteersResult>("agent.listHeldSteers", {}),
    settleUnknownSteer: (params) =>
      rpc<import("@mcode/contracts/models/turn-steer").SettleUnknownSteerResult>("agent.settleUnknownSteer", params),
    retryErroredTurn: async (params) => WS_METHODS()["turn.retry"].result.parse(await rpc<unknown>("turn.retry", params)),
    scheduleTurnResume: async (params) =>
      WS_METHODS()["turn.resume.schedule"].result.parse(await rpc<unknown>("turn.resume.schedule", params)),
    unscheduleTurnResume: async (threadId) => { await rpc<unknown>("turn.resume.unschedule", { threadId }); },
    resumeInterruptedTurn: async (params) => WS_METHODS()["turn.resume"].result.parse(await rpc<unknown>("turn.resume", params)),
    getThreadStartup: (startupId) =>
      rpc<ThreadStartup | null>("thread.startup.get", { startupId }),
    listThreadStartups: (workspaceId) =>
      rpc<ThreadStartupListResult>("thread.startup.list", { workspaceId }),
    cancelThreadStartup: (startupId) =>
      rpc<ThreadStartup>("thread.startup.cancel", { startupId }),
    resolveThreadStartup: (startupId, action) =>
      rpc<ThreadStartup>("thread.startup.resolve", { startupId, action }),
    retryThreadStartupAgent: (startupId) =>
      rpc<ThreadStartup>("thread.startup.retryAgent", { startupId }),
    acknowledgeStartupFailure: (startupId, revision) =>
      rpc<ThreadStartup | null>("thread.startup.acknowledgeFailure", { startupId, revision }),
    createAndSendMessage: (input: CreateAndSendInput) => {
      return input.startupId
        ? createAndSendWithReconnect(input)
        : rpc<CreateAndSendResult>("agent.createAndSend", input);
    },
    stopAgent: (threadId) => rpc<import("@mcode/contracts/models/turn-runtime").AgentStopResult>("agent.stop", { threadId }),
    retrySave: async (threadId) => WS_METHODS()["agent.retrySave"].result.parse(await rpc<unknown>("agent.retrySave", { threadId })),
    respondToApproval: async (requestId, response) =>
      WS_METHODS()["approval.respond"].result.parse(await rpc<unknown>("approval.respond", { requestId, ...response })),
    listPendingApprovals: (threadId) =>
      rpc<ApprovalRequest[]>("approval.listPending", { threadId }),
    answerPlanQuestions: (threadId, answers, permissionMode?, reasoningLevel?, thinking?) =>
      rpc<void>("agent.answerQuestions", { threadId, answers, permissionMode, reasoningLevel, thinking }),
    dismissPlanQuestions: (threadId) =>
      rpc<void>("agent.dismissPlanQuestions", { threadId }),
    readClipboardImage: () =>
      Promise.resolve(null as AttachmentMeta | null),
    saveClipboardFile: (data, mimeType, fileName) =>
      rpcBinary<AttachmentMeta | null>("clipboard.saveFile", { mimeType, fileName }, data),
    stageDraftImage: async (threadId, attachment) =>
      WS_METHODS()["attachments.stageDraft"].result.parse(
        await rpc<unknown>("attachments.stageDraft", { threadId, attachment }),
      ),
    listRunning: () => rpc<import("@mcode/contracts/models/turn-runtime").TurnRuntimeSnapshot[]>("agent.listRunning", {}),
    subscribeThread: (threadId) => rpc<void>("push.subscribeThread", { threadId }),
    unsubscribeThread: (threadId) => rpc<void>("push.unsubscribeThread", { threadId }),
    setThreadSubscriptions: async (input: SetThreadSubscriptionsInput) => {
      const result = WS_METHODS()["push.setThreadSubscriptions"].result.parse(
        await rpc<unknown>("push.setThreadSubscriptions", input),
      );
      const client = await replayClient;
      // One subscription reply can contain several replay families, each with its own generation.
      if (client && result.canonicalRecoveries.some((recovery) => !client.acceptsReply(recovery.replay))) {
        throw new Error("Replay generation changed");
      }
      return result;
    },
    getThreadGoal: (threadId) =>
      rpc<GoalLookupResult>("thread.goal.get", { threadId }),
    clearThreadGoal: (threadId) =>
      rpc<GoalLookupResult>("thread.goal.clear", { threadId }),
    confirmMessage: (threadId, messageId) =>
      rpc<{ admitted: boolean }>("agent.confirmMessage", { threadId, messageId }, {
        timeoutMs: CONFIRM_MESSAGE_TIMEOUT_MS,
      }),

    // Messages
    getMessages: (threadId, limit, before?) =>
      rpc<PaginatedMessages>("message.list", { threadId, limit, ...(before != null ? { before } : {}) }),
    loadConversationPage: (threadId, limit, before?) =>
      rpc<ConversationPage>("conversation.page", { threadId, limit, ...(before != null ? { before } : {}) }),
    loadSubagentRoster: (owningParentThreadId) =>
      rpc<SubagentRoster>("subagent.roster", {
        owningParentThreadId,
      }),
    loadSubagentDetail: (owningParentThreadId, entryId) => rpc<SubagentDetail>("subagent.detail", { owningParentThreadId, entryId }),
    stopCanonicalSubagent: (owningParentThreadId, childThreadId) =>
      rpc<CanonicalSubagentStopResult>("agent.child.stop", {
        owningParentThreadId,
        childThreadId,
      }),
    listBackgroundCommands: (threadId) => rpc<BackgroundCommand[]>("backgroundCommand.list", { threadId }),
    stopBackgroundCommand: (threadId, toolCallId) =>
      rpc<"stopped" | "not-running">("backgroundCommand.stop", { threadId, toolCallId }),
    loadOlderConversationPage: (request: ConversationOlderPageRequest) =>
      rpc<ConversationOlderPage>("conversation.olderPage", request),
    loadNewerConversationPage: (request: ConversationNewerPageRequest) =>
      rpc<ConversationNewerPage>("conversation.newerPage", request),
    loadConversationTail: (threadId, limit) =>
      rpc<ConversationTail>("conversation.tail", { threadId, limit }),

    // Config
    discoverConfig: (workspacePath) =>
      rpc<Record<string, unknown>>("config.discover", { workspacePath }),

    // Meta
    getVersion: () => rpc<string>("app.version", {}),
    getStage: () => rpc<BuildStage>("app.stage", {}),

    // Files
    listWorkspaceFiles: (workspaceId, threadId?) =>
      rpc<WorkspaceFileList>("file.list", { workspaceId, threadId }),
    getWorkspaceFileChanges: (workspaceId, threadId?) =>
      rpc<WorkspaceFileChanges>("file.changes", { workspaceId, threadId }),
    readFileContent: (workspaceId, relativePath, threadId?, as?) =>
      rpc<FileReadResult>("file.read", { workspaceId, relativePath, threadId, as }),
    getFileChangedLines: (workspaceId, relativePath, threadId?) =>
      rpc<FileChangedLines>("file.changedLines", { workspaceId, relativePath, threadId }),
    refreshWorkspaceFiles: (workspaceId, threadId?) =>
      rpc<void>("file.refresh", { workspaceId, threadId }),

    // Open-in apps (delegated to desktopBridge; no-op over WS)
    listOpenInApps: async () => (await window.desktopBridge?.listOpenInApps()) ?? [],
    openIn: async (appId, path, line) =>
      window.desktopBridge?.openIn(appId, path, line),

    // GitHub
    getBranchPr: (branch, cwd) =>
      rpc<PrInfo | null>("github.branchPr", { branch, cwd }),
    getPullRequestCapabilities: (request: PullRequestCapabilitiesRequest) =>
      rpc<PullRequestCapabilitiesResult>("pullRequest.capabilities", request),
    listPullRequests: (request: PullRequestListRequest) =>
      rpc<PullRequestListResult>("pullRequest.list", request),
    getPullRequestResource: (request: PullRequestGetRequest) =>
      rpc<PullRequestGetResult>("pullRequest.get", request),
    getPullRequestTimeline: (request: PullRequestTimelineRequest) =>
      rpc<PullRequestTimelineResult>("pullRequest.timeline", request),
    getPullRequestFiles: (request: PullRequestFilesRequest) =>
      rpc<PullRequestFilesResult>("pullRequest.files", request),
    getPullRequestPatch: (request: PullRequestPatchRequest) =>
      rpc<PullRequestPatchResult>("pullRequest.patch", request),
    getPullRequestCommits: (request: PullRequestCommitsRequest) =>
      rpc<PullRequestCommitsResult>("pullRequest.commits", request),
    getPullRequestViewedFiles: (request: PullRequestViewedFilesRequest) =>
      rpc<PullRequestViewedFilesResult>("pullRequest.viewedFiles", request),
    getPullRequestSinceReview: (request: PullRequestSinceReviewRequest) =>
      rpc<PullRequestSinceReviewResult>("pullRequest.sinceReview", request),
    setPullRequestFileViewed: (request: PullRequestSetFileViewedRequest) =>
      rpc<PullRequestSetFileViewedResult>("pullRequest.setFileViewed", request),
    createPullRequestReviewTask: (request: PullRequestCreateReviewTaskRequest) =>
      rpc<PullRequestCreateReviewTaskResult>("pullRequest.createReviewTask", request),
    getPullRequestReviewLink: (request: PullRequestReviewLinkRequest) =>
      rpc<PullRequestReviewLinkResult>("pullRequest.reviewLink", request),
    postPullRequestComment: (request: PullRequestPostCommentRequest) =>
      rpc<PullRequestPostCommentResult>("pullRequest.postComment", request),
    stagePullRequestAttachment: (request: PullRequestStageAttachmentRequest, bytes: ArrayBuffer) =>
      rpcBinary<PullRequestStageAttachmentResult>("pullRequest.stageAttachment", request, bytes),
    submitPullRequestReview: (request: PullRequestSubmitReviewRequest) =>
      rpc<PullRequestSubmitReviewResult>("pullRequest.submitReview", request),
    setPullRequestReadiness: (request: PullRequestSetReadinessRequest) =>
      rpc<PullRequestSetReadinessResult>("pullRequest.setReadiness", request),
    closePullRequest: (request: PullRequestCloseRequest) =>
      rpc<PullRequestCloseResult>("pullRequest.close", request),
    reopenPullRequest: (request: PullRequestReopenRequest) =>
      rpc<PullRequestReopenResult>("pullRequest.reopen", request),
    setPullRequestThreadResolved: (request: PullRequestSetThreadResolvedRequest) =>
      rpc<PullRequestSetThreadResolvedResult>("pullRequest.setThreadResolved", request),
    replyToPullRequestThread: (request: PullRequestReplyToThreadRequest) =>
      rpc<PullRequestReplyToThreadResult>("pullRequest.replyToThread", request),
    resolvePullRequest: (request: PullRequestResolveRequest) =>
      rpc<PullRequestResolveResult>("pullRequest.resolve", request),
    mergePullRequest: (request: PullRequestMergeRequest) =>
      rpc<PullRequestMergeResult>("pullRequest.merge", request),
    mergePullRequestStack: (request: PullRequestMergeStackRequest) =>
      rpc<PullRequestMergeStackResult>("pullRequest.mergeStack", request),
    readPullRequestStacks: (request: PullRequestStacksRequest) =>
      rpc<PullRequestStacksResult>("pullRequest.stacks", request),
    enableAutoMergePullRequest: (request: PullRequestEnableAutoMergeRequest) =>
      rpc<PullRequestEnableAutoMergeResult>("pullRequest.enableAutoMerge", request),
    disableAutoMergePullRequest: (request: PullRequestDisableAutoMergeRequest) =>
      rpc<PullRequestDisableAutoMergeResult>("pullRequest.disableAutoMerge", request),
    requestPullRequestReview: (request: PullRequestRequestReviewRequest) =>
      rpc<PullRequestRequestReviewResult>("pullRequest.requestReview", request),
    removePullRequestReviewRequest: (request: PullRequestRemoveReviewRequestRequest) =>
      rpc<PullRequestRemoveReviewRequestResult>("pullRequest.removeReviewRequest", request),
    addPullRequestLabel: (request: PullRequestAddLabelRequest) =>
      rpc<PullRequestAddLabelResult>("pullRequest.addLabel", request),
    removePullRequestLabel: (request: PullRequestRemoveLabelRequest) =>
      rpc<PullRequestRemoveLabelResult>("pullRequest.removeLabel", request),
    getPullRequestReviewerCandidates: (request: PullRequestCandidatesRequest) =>
      rpc<PullRequestReviewerCandidatesResult>("pullRequest.reviewerCandidates", request),
    getPullRequestLabelCandidates: (request: PullRequestCandidatesRequest) =>
      rpc<PullRequestLabelCandidatesResult>("pullRequest.labelCandidates", request),
    cancelPullRequestOperation: (request: PullRequestCancelRequest) =>
      rpc<PullRequestCancelResult>("pullRequest.cancel", request),
    checkStatus: (threadId, force) =>
      rpc<ThreadChecks>("github.checkStatus", { threadId, force }),

    // Skills
    getProviderCatalog: (request: ProviderCatalogRequest) =>
      rpc<ProviderCatalogSnapshot>("provider.catalog", request),

    // Terminal (PTY)
    terminalProfileList: () => rpc<TerminalProfileList>("terminal.profile.list", {}),
    terminalProfileCreate: (input) =>
      rpc<TerminalCustomProfile>("terminal.profile.create", input),
    terminalProfileUpdate: (input) =>
      rpc<TerminalCustomProfile>("terminal.profile.update", input),
    terminalProfileDelete: (profileId) =>
      rpc<{ deleted: true }>("terminal.profile.delete", { profileId }),
    terminalProfileSetDefault: (profileId) =>
      rpc<{ defaultProfileId: TerminalProfileReference }>(
        "terminal.profile.setDefault",
        { profileId },
      ),
    terminalWorkspacePreferencesGet: (workspaceId) =>
      rpc<TerminalWorkspacePreference>("terminal.workspacePreferences.get", { workspaceId }),
    terminalWorkspacePreferencesUpdate: (workspaceId, profileId) =>
      rpc<TerminalWorkspacePreference>("terminal.workspacePreferences.update", {
        workspaceId,
        defaultProfileId: profileId,
      }),
    terminalWorkspacePreferencesReset: (workspaceId) =>
      rpc<{ reset: true }>("terminal.workspacePreferences.reset", { workspaceId }),
    terminalPreferencesReset: (workspaceId) =>
      rpc<{ reset: true }>("terminal.preferences.reset", workspaceId ? { workspaceId } : {}),
    terminalPreferencesUpdate: (input) =>
      rpc<TerminalPreferencesResult>("terminal.preferences.update", input),
    terminalCapabilities,
    terminalDiagnosticsGetBundle: () =>
      rpc<TerminalDiagnosticsBundle>("terminal.diagnostics.getBundle", {}),
    terminalCreate: (threadId, replacesSessionId) =>
      withTerminalClient((client) => client.create(threadId, replacesSessionId)),
    terminalWrite: (ptyId, data) => withTerminalClient((client) => client.write(ptyId, data)),
    terminalResize: (ptyId, cols, rows) =>
      withTerminalClient((client) => client.resize(ptyId, cols, rows)),
    terminalKill: (ptyId) => withTerminalClient((client) => client.kill(ptyId)),
    terminalPause: (ptyId) => withTerminalClient((client) => client.pause(ptyId)),
    terminalResume: (ptyId) => withTerminalClient((client) => client.resume(ptyId)),
    terminalSubscribe: (ptyId, subscription: TerminalClientSubscription) =>
      terminalClient.subscribe(ptyId, subscription),
    terminalDetachForSwitch: (ptyId, checkpoint) =>
      withTerminalClient((client) => client.detachForSwitch(ptyId, checkpoint)),
    terminalNotifyReconnectGap: (ptyId) => {
      terminalClient.notifyReconnectGap(ptyId);
    },
    terminalKillByThread: (threadId) =>
      withTerminalClient((client) => client.killByThread(threadId)),
    terminalReattach: (ptyId, lastSeq, cold) =>
      withTerminalClient((client) => client.reattach(ptyId, lastSeq, cold)),
    terminalCheckpoint: (ptyId, seq, data) =>
      withTerminalClient((client) => client.checkpoint(ptyId, seq, data)),
    terminalListActive: () =>
      withTerminalClient((client) => client.listActive()),
    terminalHasChildren: (ptyId) =>
      withTerminalClient((client) => client.hasChildren(ptyId)),
    terminalDiagnostics: () =>
      withTerminalClient((client) => client.diagnostics()),
    ptySetLastSeq: (ptyId, seq) => {
      ptyLastSeqMap.set(ptyId, seq);
    },
    ptyDeleteLastSeq: (ptyId) => { ptyLastSeqMap.delete(ptyId); },

    // Tool call records
    listToolCallRecords: (messageId) =>
      rpc<ToolCallRecord[]>("toolCallRecord.list", { messageId }),
    listToolCallRecordsByParent: (parentToolCallId) =>
      rpc<ToolCallRecord[]>("toolCallRecord.listByParent", { parentToolCallId }),
    listNarrative: (messageId) =>
      rpc<{
        tools: ToolCallRecord[];
        thoughts: ThoughtSegmentRecord[];
        hooks: HookExecutionRecord[];
        approvals: import("@mcode/contracts/models/approval-receipt").ApprovalReceiptRecord[];
      }>("narrative.list", { messageId }),
    loadTurn: (threadId, range) =>
      rpc<import("@mcode/contracts/models/narrative-entry").NarrativeEntry[]>("turn.load", {
        threadId,
        ...(range ? { range } : {}),
      }),

    // Thread tasks
    getThreadTasks: (threadId: string) =>
      rpc<Array<{ id?: string; content: string; status: "pending" | "in_progress" | "completed" | "cancelled"; activeForm?: string; group?: string }> | null>(
        "thread.getTasks", { threadId },
      ),

    getPlanSnapshot: (threadId: string) =>
      rpc<import("@mcode/contracts/models/plan").PlanSnapshot>("plan.snapshot", { threadId }),
    createPlanComment: (payload) => rpc<import("@mcode/contracts/models/plan").PlanComment>("plan.comment.create", payload),
    updatePlanComment: (payload) => rpc<import("@mcode/contracts/models/plan").PlanComment>("plan.comment.update", payload),
    setPlanCommentStatus: (payload) => rpc<import("@mcode/contracts/models/plan").PlanComment>("plan.comment.setStatus", payload),
    deletePlanComment: (payload) => rpc<void>("plan.comment.delete", payload),

    savePlanVersion: (payload) => rpc<import("@mcode/contracts/models/plan").PlanVersion>("plan.saveVersion", payload),
    implementPlan: (payload) => rpc<import("@mcode/contracts/models/plan").PlanImplementReceipt>("plan.implement", payload),

    // Snapshots
    getSnapshotDiff: (snapshotId, filePath?, maxLines?) =>
      rpc<ReviewFileDiffResult>("snapshot.getDiff", { snapshotId, filePath, maxLines }),
    getTurnDiffComparison: (threadId, messageId?, options?) =>
      rpc<ReviewComparisonResult>("turnDiff.getComparison", {
        threadId,
        includeLive: messageId ? undefined : freshTurnDiffThreads.has(threadId),
        messageId,
        ignoreWhitespace: options?.ignoreWhitespace,
      }),
    getTurnDiffFile: (threadId, comparisonId, filePath, options?) =>
      rpc<ReviewFileDiffResult>("turnDiff.getFileDiff", { threadId, comparisonId, filePath, ignoreWhitespace: options?.ignoreWhitespace }),
    getSnapshotDiffStats: (snapshotId) =>
      rpc<DiffStats[] | Exclude<ReviewComparisonResult, { status: "ready" }>>("snapshot.getDiffStats", { snapshotId }),
    cleanupSnapshots: () =>
      rpc<{ removed: number }>("snapshot.cleanup", {}),
    listSnapshots: (threadId) =>
      rpc<TurnSnapshot[]>("snapshot.listByThread", { threadId }),
    listReviewTurns: (threadId) => rpc<ReviewTurn[]>("turnDiff.listTurns", { threadId }),
    previewTurnRevert: (threadId, messageId, scope) =>
      rpc<TurnRevertPreview>("turn.revert.preview", { threadId, messageId, scope }),
    applyTurnRevert: (params) => rpc<TurnRevertResult>("turn.revert.apply", params),
    undoTurnRevert: (threadId, revertId, requestId) =>
      rpc<TurnRevertResult>("turn.revert.undo", { threadId, revertId, requestId }),
    getCumulativeDiff: (threadId, filePath?, maxLines?, afterSequence?, options?) =>
      rpc<ReviewFileDiffResult>("snapshot.getCumulativeDiff", {
        threadId, filePath, maxLines, afterSequence, ignoreWhitespace: options?.ignoreWhitespace,
      }),
    getCumulativeDiffStats: (threadId, afterSequence?, options?) =>
      rpc("snapshot.getCumulativeDiffStats", { threadId, afterSequence, ignoreWhitespace: options?.ignoreWhitespace }),
    getGitLog: (workspaceId, branch?, limit?, baseBranch?, threadId?, options?) =>
      rpc<GitCommit[]>("git.log", {
        workspaceId,
        branch,
        limit,
        baseBranch,
        threadId,
        skip: options?.skip,
        includeStats: options?.includeStats,
      }),
    getCommitDiff: (workspaceId, sha, filePath?, maxLines?, options?) =>
      rpc<string>("git.commitDiff", { workspaceId, sha, filePath, maxLines, ignoreWhitespace: options?.ignoreWhitespace }),
    getCommitFiles: (workspaceId, sha) =>
      rpc<string[]>("git.commitFiles", { workspaceId, sha }),
    getWorkingTreeDiff: (workspaceId, staged, filePath?, maxLines?, threadId?, untracked?, previousPath?, options?) =>
      rpc<string>("git.workingTreeDiff", {
        workspaceId, staged, filePath, maxLines, threadId, untracked, previousPath, ignoreWhitespace: options?.ignoreWhitespace,
      }),
    readFileAtRef: (workspaceId, ref, filePath, threadId?) =>
      rpc<string>("git.fileAtRef", { workspaceId, ref, filePath, threadId }),
    getBranchDiff: (workspaceId, base?, target?, filePath?, maxLines?, threadId?, options?) =>
      rpc<string>("git.branchDiff", {
        workspaceId, base, target, filePath, maxLines, threadId, ignoreWhitespace: options?.ignoreWhitespace,
      }),
    getBranchComparison: (workspaceId, threadId?) =>
      rpc<BranchComparison>("git.branchComparison", { workspaceId, threadId }),
    searchCommits: (params) => rpc<import("@mcode/contracts/git").GitSearchCommitsResult>("git.searchCommits", params),
    getRemoteUrl: (workspaceId, threadId?) =>
      rpc<GitRemoteUrl>("git.getRemoteUrl", { workspaceId, threadId }),
    getReviewState: (workspaceId, threadId?) =>
      rpc<import("@mcode/contracts/models/review-comparison").ReviewState>("git.reviewState", { workspaceId, threadId }),
    getReviewComparison: (params) =>
      rpc<import("@mcode/contracts/models/review-comparison").ReviewComparisonResult>("git.reviewComparison", params),

    generateCommitMessage: (params) =>
      rpc<import("@mcode/contracts/git-commit").GitGenerateCommitMessageResult>("git.generateCommitMessage", params),
    commitChanges: (params) => rpc<import("@mcode/contracts/git-commit").GitCommitResult>("git.commit", params),

    // GitHub PR (advanced)
    push: (workspaceId, branch, threadId?) =>
      rpc<{ success: boolean }>("git.push", { workspaceId, branch, threadId }),

    generatePrDraft: (workspaceId, threadId, baseBranch) =>
      rpc<PrDraft>("github.generatePrDraft", {
        workspaceId,
        threadId,
        baseBranch,
      }),

    createPr: (workspaceId, threadId, title, body, baseBranch, isDraft) =>
      rpc<CreatePrResult>("github.createPr", {
        workspaceId,
        threadId,
        title,
        body,
        baseBranch,
        isDraft,
      }),

    // Settings
    getSettings: () => rpc<Settings>("settings.get", {}),
    updateSettings: (partial) => rpc<Settings>("settings.update", partial as Record<string, unknown>),

    // Provider models
    listProviderModels: (providerId) =>
      rpc<ProviderModelInfo[]>("provider.listModels", { providerId }, {
        timeoutMs: PROVIDER_MODEL_LIST_TIMEOUT_MS,
      }),
    listProviderModes: (providerId) =>
      rpc<string[] | null>("provider.listModes", { providerId }),
    getProviderUsage: (providerId) =>
      rpc<ProviderUsageInfo>("provider.getUsage", { providerId }),
    listProviderAvailability: () =>
      rpc<ProviderAvailability[]>("providers.listAvailability", {}),
    listProviderStatus: (force) =>
      rpc<ProviderStatus[]>("providers.listStatus", { force }),
    updateProviderCli: (providerId) =>
      rpc<ProviderStatus>("providers.updateCli", { providerId }),
    acknowledgeProviderModels: (providerId) =>
      rpc<void>("providers.acknowledgeModels", { providerId }),

    generateRecap: (threadId, messages, previousRecap) =>
      rpc<{ text: string }>("recap.generate", { threadId, messages, previousRecap }),

    readLatestHandoff: (threadId: string) =>
      rpc<Awaited<ReturnType<McodeTransport["readLatestHandoff"]>>>("handoff.readLatest", { threadId }),

    // Memory pressure
    setBackground: (background) => rpc<void>("memory.setBackground", { background }),

    // Lifecycle
    close: () => {
      closed = true;
      disposeDevelopmentTools?.();
      stopHeartbeat();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      rejectReady(new Error("Transport closed"));
      rejectPending("Transport closed");
      ws.close();
    },
  };
}
