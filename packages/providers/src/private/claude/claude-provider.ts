import { diag } from "@mcode/shared/diagnostics";
import { renameSession } from "@anthropic-ai/claude-agent-sdk";
import { SUBAGENT_REPORTING } from "@mcode/contracts/providers/interfaces";
/**
 * Claude Agent SDK provider adapter.
 * Uses the v1 query() API with a prompt queue and native completion commands.
 * Migrated from apps/desktop/src/main/sidecar/client.ts.
 */

import * as NodeEvents from "node:events";
import { approvalReceipt } from "../../approvals/approval-receipt.js";
import type { ApprovalOutcome, ApprovalChoice } from "@mcode/contracts/models/approval";
import { approvalChoice, approvalOutcome } from "../../approval-scope.js";
import { SessionResumeUnavailableError } from "../../provider-turn-error.js";
import { claudeApprovalBody } from "./claude-approval.js";

type ClaudeApprovalDecision = "allow" | "allow-session" | "cancelled" | "auto-deny" | { denyMessage: string };
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import { captureClaudePlanFileRef, isClaudePlanFilePath, isWritableClaudePlanPath, syncClaudePlanFile } from "../../plan/claude-plan-file.js";
import { z } from "zod";
import * as NodePath from "node:path";
import { resolveClaudeExecutable, checkClaudeVersion } from "./claude-executable.js";
import { ClaudeOwnedProcess, ClaudeQueryFailed, acquireClaudeProcess, acquireClaudeQuery, type ClaudeProcessResources } from "./claude-process.js";
import { ProviderOperationFailed } from "../../provider-errors.js";
import { Cause, Data, Effect, Exit, Fiber, Result, Scope } from "effect";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import type {
  Query,
  SDKUserMessage,
  PostCompactHookInput,
  StopHookInput,
  HookInput,
  CanUseTool,
} from "@anthropic-ai/claude-agent-sdk";
import { logger } from "@mcode/shared";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import { PLAN_MAX_CONTENT_CHARS } from "@mcode/contracts/models/plan";
import { isVirtualBrowserContextAttachment } from "@mcode/contracts/models/attachment";
import { providerRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import type { TurnRequest, CompletionOptions, TurnSteerInput, TurnSteerOutcome, NativePlanFileRef } from "@mcode/contracts/providers/interfaces";
import type { NativeCompletionCapable, NativeProviderEvents } from "../../native-provider.js";
import type { ReasoningLevel } from "@mcode/contracts/models/settings";
import type { OrchestrationMode } from "@mcode/contracts/models/enums";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import type { AttachmentMeta } from "@mcode/contracts/models/attachment";
import type { GoalState, GoalLookupResult } from "@mcode/contracts/models/goal";
import type { ProviderModelInfo } from "@mcode/contracts/providers/models";
import type { ProviderBillingMode, ProviderUsageInfo, QuotaCategory } from "@mcode/contracts/providers/usage";
import type { ApprovalResponse, ApprovalRespondResult, ApprovalRequestEnvelope, ApprovalRequestBody } from "@mcode/contracts/models/approval";
import type { NativePlanFileOutcome } from "@mcode/contracts/models/plan";
import { buildReasoningOptions } from "./build-reasoning-options.js";
import { discoveredClaudeEfforts, listClaudeModels } from "./list-models.js";
import { readClaudeContextUsage } from "./context-usage.js";
import { claudeFlagSettings, changedFlagSettings, type ClaudeFlagSettings } from "./flag-settings.js";
import { readAnthropicOauthToken } from "@mcode/shared/usage";
import { createCliStatusRunner } from "../status/cli-status-runner.js";
import { describeClaudeAuth } from "../status/provider-auth-checks.js";
import { AnthropicOAuthUsageSource } from "./usage/oauth-usage-source.js";
import { AnthropicHeaderUsageSource } from "./usage/header-usage-source.js";
import { CompositeUsageSource } from "./usage/composite-usage-source.js";
import { SessionRuntime } from "../session-runtime.js";
import type { ClaudeProviderPorts, ProviderFactoryConfiguration } from "../../factory-types.js";
import { planClaudeSkillDispatch, type ClaudeSkillTarget } from "./claude-skill-dispatch.js";
import {
  buildMcodeInstructionSections,
  NO_MCODE_TOOLKITS,
  renderMcodeInstructionSections,
} from "@mcode/thread-orchestration";

import type {
  NativeBackgroundTask,
  ProtocolAdapter,
  SpawnArgs,
  SpawnResult,
} from "../session-runtime.js";
import {
  providerBrowserPermissionCapability,
  type ProviderBrowserLeaseGrant as BrowserAutomationSessionLeaseGrant,
  type ProviderBrowserLeaseRequest as BrowserAutomationSessionLeaseScope,
  type ProviderBrowserLeaseHandle as BrowserAutomationSessionLeaseStage,
} from "../../host-ports.js";
import type { ProviderBackgroundToolSettlement, ProviderHostPorts, ProviderMcodeAttachment, ProviderTurnOpening, ProviderTurnRouting } from "../../host-ports.js";
import type { ProviderIdentity } from "@mcode/contracts/compat/agent-model";
import { parseClaudeGoalCommandResult } from "./claude-goal-command-parser.js";
import {
  collectCompletionText,
} from "./claude-query-output.js";
import {
  ClaudeEventMapper,
  type ClaudeEventMapperCallbacks,
  type HeldBackgroundCall,
  type ClaudeUsageMetrics,
  type ClaudeEventEvidence,
} from "./claude-event-mapper.js";
import { summarizeClaudeStreamMessage } from "./claude-stream-trace.js";
import {
  ClaudeCanonicalEventPublisher,
  type ClaudeCanonicalEventRouting,
} from "./claude-canonical-event-publisher.js";

/**
 * The SDK puts a deny message into the tool result, which Claude treats as untrusted tool output.
 * Claude Code frames the user's rejection reason the same way so Claude follows it as the user's instruction.
 */
function userDenyNoteMessage(note: string): string {
  return `The user doesn't want to proceed with this tool use. The tool use was rejected. To tell you how to proceed, the user said:\n${note}`;
}

const claudePlanWriteSchema = z.object({ file_path: z.string() });

/** Max queued messages before push() warns and drops. */
const MAX_QUEUE_DEPTH = 20;

interface ClaudeGoalEntry {
  readonly objective: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

type ClaudeNativeGoalSupport = "unknown" | "supported" | "unsupported";

/** A failed live SDK control request, retaining its public error cause. */
export class ClaudeControlFailed extends Data.TaggedError("ClaudeControlFailed")<{
  readonly cause: unknown;
  readonly provider?: "claude";
  readonly operation?: string;
}> {}

/**
 * Per-session state owned by the {@link SessionRuntime}. Holds the live SDK
 * `query`, its prompt-queue handles, and the per-turn bookkeeping the stream
 * loop and eviction guard read. The runtime owns the pool and idle eviction.
 */
interface ClaudeSessionState {
  queryResource?: { scope: Scope.Closeable; close: () => void };
  /** Session id this state belongs to; lets adapter methods reference provider maps. */
  sessionId: string;
  /** Working directory the SDK subprocess was spawned with. */
  cwd: string;
  query: Query;
  ownedProcess?: ClaudeOwnedProcess;
  spawnRouting: ClaudeCanonicalEventRouting;
  executionRouting: ClaudeCanonicalEventRouting;
  pushMessage: (msg: SDKUserMessage, turnExecutionId?: string) => void;
  /** Queue a message that joins the running turn; see {@link QueuedRead}. */
  pushAndAwaitRead: (msg: SDKUserMessage) => QueuedRead;
  closeQueue: () => void;
  model: string;
  /**
   * Permission mode the SDK subprocess was spawned with ("full" or "supervised").
   * A full-access spawn enables later live switches back to bypassPermissions.
   */
  permissionMode: string;
  planTurn: TurnRequest["planTurn"];
  planCaptured: boolean;
  planWrites: Map<string, string>;
  planRoots: string[];
  contextProbe: number;
  flags: ClaudeFlagSettings;
  /** Session-scoped dynamic workflow orchestration state. */
  orchestrationMode: OrchestrationMode;
  /** When true, the finally block in startStreamLoop should not emit an "ended" event. */
  suppressEnded?: boolean;
  /**
   * Set when a resume of this session's transcript hit an unrecoverable API
   * state (see {@link isUnrecoverableThinkingBlockError}). A poisoned entry is
   * never reused: the next send tears it down and spawns a fresh session.
   */
  poisoned?: boolean;
  /** Tool-use IDs whose matching tool_result has not yet been received.
   *  While this set is non-empty, `isBusy` returns true so the runtime's idle
   *  eviction skips the session regardless of how long the SDK has been quiet. */
  pendingToolUses: Set<string>;
  /**
   * Background calls this SDK process still runs, keyed to the execution that
   * launched them.
   */
  backgroundTools: Map<string, HeldBackgroundCall>;
  /** Non-secret browser lease lifecycle metadata for this main session. */
  browserLease?: Pick<
    BrowserAutomationSessionLeaseGrant,
    "leaseId" | "credentialId" | "expiresAt"
  >;
  /** Workspace fixed to this SDK query at spawn. */
  workspaceId: string;
  /** Browser permission class fixed to this SDK query at spawn. */
  browserPermissionCapability: "observe" | "interact" | "privileged";
}

/** A message on the prompt queue: `read` resolves once the SDK takes it. */
export interface QueuedRead {
  readonly read: Promise<void>;
  /** Takes the message back off the queue. False when the SDK already read it. */
  readonly withdraw: () => boolean;
}

/**
 * Create an async iterable prompt queue backed by a simple push/pull bridge.
 * Messages pushed via `push()` are yielded by the iterable. Calling `close()`
 * terminates the iterator, signaling the SDK to shut down the subprocess.
 */
export function createPromptQueue(): {
  push: (msg: SDKUserMessage, turnExecutionId?: string) => void;
  pushAndAwaitRead: (msg: SDKUserMessage) => QueuedRead;
  close: () => void;
  setOnPromptConsumed: (handler: (turnExecutionId?: string) => void) => void;
  iterable: AsyncIterable<SDKUserMessage>;
} {
  const pending: Array<{ message: SDKUserMessage; turnExecutionId?: string; onRead?: () => void }> =
    [];
  let waiting: ((result: IteratorResult<SDKUserMessage>) => void) | null = null;
  let done = false;
  let onPromptConsumed: ((turnExecutionId?: string) => void) | undefined;

  const enqueue = (queued: { message: SDKUserMessage; turnExecutionId?: string; onRead?: () => void }): void => {
    if (done) {
      throw new Error(
        "Prompt queue is closed; message cannot be delivered to the SDK",
      );
    }
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      onPromptConsumed?.(queued.turnExecutionId);
      queued.onRead?.();
      resolve({ value: queued.message, done: false });
    } else {
      if (pending.length >= MAX_QUEUE_DEPTH) {
        throw new Error(
          `Prompt queue full (depth=${pending.length}), cannot enqueue message`,
        );
      }
      pending.push(queued);
    }
  };
  const push = (msg: SDKUserMessage, turnExecutionId?: string): void => {
    enqueue({ message: msg, turnExecutionId });
  };
  /** Throws when the message cannot be queued. */
  const pushAndAwaitRead = (msg: SDKUserMessage): QueuedRead => {
    let onRead!: () => void;
    const read = new Promise<void>((resolve) => { onRead = resolve; });
    const queued = { message: msg, onRead };
    enqueue(queued);
    const withdraw = (): boolean => {
      const index = pending.indexOf(queued);
      if (index < 0) return false;
      pending.splice(index, 1);
      return true;
    };
    return { read, withdraw };
  };

  const setOnPromptConsumed = (
    handler: (turnExecutionId?: string) => void,
  ): void => {
    onPromptConsumed = handler;
  };

  const close = (): void => {
    done = true;
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      resolve({
        value: undefined as unknown as SDKUserMessage,
        done: true,
      });
    }
  };

  const iterable: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<SDKUserMessage>> {
          if (pending.length > 0) {
            const queued = pending.shift()!;
            onPromptConsumed?.(queued.turnExecutionId);
            queued.onRead?.();
            return Promise.resolve({
              value: queued.message,
              done: false,
            });
          }
          if (done) {
            return Promise.resolve({
              value: undefined as unknown as SDKUserMessage,
              done: true,
            });
          }
          return new Promise((resolve) => {
            waiting = resolve;
          });
        },
      };
    },
  };

  return { push, pushAndAwaitRead, close, setOnPromptConsumed, iterable };
}

const CLAUDE_STEER_TURN_GONE: TurnSteerOutcome = {
  outcome: "rejected", reason: "turn_not_running", detail: "Claude is not running this turn.",
};
/** The SDK reads queued prompts as soon as they arrive, so a slow read means the query is stuck. */
const CLAUDE_STEER_READ_TIMEOUT_MS = 10_000;
/**
 * Results after which the CLI still answers a read steer in the same query: the segment a
 * `priority: "now"` message cut short, or one that completed before the CLI took the steer in.
 */
const CLAUDE_STEER_SEGMENT_END_REASONS: ReadonlySet<unknown> = new Set(["aborted_streaming", "aborted_tools", "completed"]);
/**
 * SDK messages that are Claude replying, the only output that may open a turn Claude starts by itself.
 * The SDK also streams status between turns, such as rate limits, auth and prompt suggestions, and
 * a turn opened for one of those never gets a result, so it stays running until the user stops it.
 */
const CLAUDE_REPLY_MESSAGE_TYPES: ReadonlySet<unknown> = new Set(["assistant", "stream_event"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SdkMessageUuid = NonNullable<SDKUserMessage["uuid"]>;

function isSdkMessageUuid(value: string): value is SdkMessageUuid {
  return UUID_PATTERN.test(value);
}

/** Why the stream cannot take a steer for this execution now, or null when it can. */
function claudeSteerRefusal(stream: ClaudeStreamLoopState, executionId: string): TurnSteerOutcome | null {
  const startedHere = stream.currentTurnExecutionId === executionId;
  if (stream.pendingPromptExecutionIds.includes(executionId) || (startedHere && stream.awaitingResume)) {
    return { outcome: "rejected", reason: "provider", detail: "Claude has not started this turn yet." };
  }
  return !startedHere || stream.endedTurnExecutionId === executionId ? CLAUDE_STEER_TURN_GONE : null;
}

const CLAUDE_STEER_UNCONFIRMED: TurnSteerOutcome = {
  outcome: "unknown", detail: "Claude read the message but the turn ended before it answered.",
};

/** Settles every steer Claude never confirmed. Each was read, so it may still have reached the model. */
function releaseUnconfirmedSteers(state: ClaudeStreamLoopState): void {
  for (const settle of state.steersAwaitingTurn.values()) settle(false);
  state.steersAwaitingTurn.clear();
}

/** Confirms the steers a frame says it answers. Older CLIs name only one, in `user_message_uuid`. */
function confirmAnsweredSteers(state: ClaudeStreamLoopState, message: Record<string, unknown>): void {
  const answered = Array.isArray(message.user_message_uuids) ? message.user_message_uuids : [message.user_message_uuid];
  for (const uuid of answered) {
    if (typeof uuid !== "string") continue;
    state.steersAwaitingTurn.get(uuid)?.(true);
    state.steersAwaitingTurn.delete(uuid);
  }
}

/**
 * Tracks steered messages through the stream and reports whether `message` is a result that ends
 * an SDK turn but not the Mcode turn. While a read steer is still unanswered at a result, the CLI
 * starts answering it right after, in the same query, so ending the Mcode turn there would orphan
 * that answer.
 */
function absorbsSteeredSegmentEnd(state: ClaudeStreamLoopState, message: Record<string, unknown>): boolean {
  if (state.steersAwaitingTurn.size === 0) return false;
  confirmAnsweredSteers(state, message);
  const absorbs = message.type === "result"
    && CLAUDE_STEER_SEGMENT_END_REASONS.has(message.terminal_reason)
    && state.steersAwaitingTurn.size > 0;
  if (absorbs) state.absorbedSteeredSegmentEnd = true;
  return absorbs;
}

/** Waits for Claude to read a queued steer, then for the frame that answers it or the turn's end. */
function awaitSteerAnswer(queued: QueuedRead, answered: Promise<boolean>): Effect.Effect<TurnSteerOutcome> {
  return Effect.gen(function* () {
    // Taken back before the SDK read it, Claude never saw it. Left queued, a later read would
    // deliver a message the user was told was refused or might resend.
    const read = yield* Effect.promise(() => queued.read).pipe(Effect.as(true),
      Effect.timeoutOrElse({ duration: CLAUDE_STEER_READ_TIMEOUT_MS, orElse: () => Effect.succeed(false) }));
    if (!read && queued.withdraw()) {
      return { outcome: "rejected", reason: "provider", detail: "Claude did not read the message in time." };
    }
    // The turn's end bounds this wait, so a read steer cannot hold the call open past it.
    return (yield* Effect.promise(() => answered)) ? { outcome: "accepted" } : CLAUDE_STEER_UNCONFIRMED;
  });
}

/**
 * True when Claude went idle after a result kept the turn open for a steer it never answered.
 * Without this the Mcode turn would run until the user stopped it.
 */
function idlesWithUnansweredSteer(state: ClaudeStreamLoopState, message: Record<string, unknown>): boolean {
  return state.absorbedSteeredSegmentEnd
    && state.steersAwaitingTurn.size > 0
    && message.type === "system"
    && message.subtype === "session_state_changed"
    && message.state === "idle";
}

const PLAN_READ_ONLY_DENIED_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "PowerShell", "Monitor", "EnterWorktree"]);
const PLAN_FILE_EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit"]);

/** Returns the denial message for a tool call a Plan turn must not run, or undefined when the call may proceed. Claude's own plan file stays writable so a Revise turn can patch it. */
async function planMutationDenial(session: Pick<ClaudeSessionState, "planRoots" | "cwd">, toolName: string, input: Record<string, unknown>): Promise<string | undefined> {
  if (!PLAN_READ_ONLY_DENIED_TOOLS.has(toolName)) return undefined;
  if (PLAN_FILE_EDIT_TOOLS.has(toolName) && typeof input.file_path === "string"
    && await isWritableClaudePlanPath(input.file_path, session.planRoots, session.cwd)) return undefined;
  return "Plan mode is read-only. Describe the change in the plan instead.";
}

type ClaudeTextContent = string | { type: "text"; text: string }[];

function toUserMessage(content: SDKUserMessage["message"]["content"], sessionId: string): SDKUserMessage {
  return {
    type: "user" as const,
    message: {
      role: "user" as const,
      content,
    },
    parent_tool_use_id: null,
    session_id: sessionId,
  };
}

/**
 * Checks whether the SDK used a different model than the one requested.
 * Returns the actual model ID if a fallback fired, or null if the requested
 * model ran as expected.
 *
 * @param modelUsage - `SDKResultSuccess.modelUsage` record (keys are model IDs)
 * @param requestedModel - the model ID that was passed to the SDK
 */
export function detectFallbackModel(
  modelUsage: Record<string, unknown>,
  requestedModel: string,
): string | null {
  const usedModels = Object.keys(modelUsage);
  // SDK resolves aliases to dated snapshot IDs (e.g. "claude-sonnet-4-6" → "claude-sonnet-4-6-20250514").
  // Only treat a key as the same model when the suffix after the hyphen is exactly 8 digits (YYYYMMDD),
  // preventing sibling families like "claude-opus-4-6-*" from matching a request for "claude-opus-4".
  const datedSnapshotSuffix = /^\d{8}$/;
  const requestedModelRan = usedModels.some(
    (m) =>
      m === requestedModel ||
      (m.startsWith(requestedModel + "-") &&
        datedSnapshotSuffix.test(m.slice(requestedModel.length + 1))),
  );
  // Only report a fallback when the requested model is completely absent from usage.
  // The SDK may report multiple models (e.g. primary + tool-routing model) in a single
  // turn; that is NOT a fallback as long as the requested model was used.
  if (requestedModelRan) return null;

  return usedModels[0] ?? null;
}

/**
 * Detects the Anthropic API 400 that bricks a resumable session: with extended
 * thinking on, `thinking`/`redacted_thinking` blocks must be replayed unmodified
 * on every subsequent request. When a stored assistant turn's thinking block is
 * altered (e.g. by SDK-side context compaction during a long tool-use run), the
 * API rejects every resume of that transcript with this message, so the thread
 * is permanently stuck until the session is abandoned.
 *
 * @param resultText - the SDK result payload's `result` string (the error text
 *   lives there, not in the `errors` array, for this class of failure)
 */
export function isUnrecoverableThinkingBlockError(
  resultText: unknown,
): boolean {
  if (typeof resultText !== "string") return false;
  return /`?(?:thinking|redacted_thinking)`?[^]*?blocks in the latest assistant message cannot be modified/.test(
    resultText,
  );
}

/** Bytes of subprocess stderr retained per session for crash diagnostics. */
const STDERR_CAPTURE_LIMIT = 8_000;

/**
 * Per-turn payload staged from `sendTurn`/`doSendMessage` to `spawn`. The
 * runtime's `acquire` only hands back state, so the prompt, resume flag, and
 * SDK options for a freshly-spawned session's first turn are carried here keyed
 * by sessionId. Mirrors the Codex provider's `pendingSpawnTurns`.
 */
interface PendingSpawnTurn {
  planTurn: TurnRequest["planTurn"];
  turnExecutionId: string;
  prompt: SDKUserMessage;
  /** Whether this spawn should resume an existing SDK session id. */
  resume: boolean;
  /** SDK session id to resume from (only consulted when `resume` is true). */
  resumeId: string;
  /** Raw uuid (threadId) used as the `sessionId` option on a fresh (non-resume) spawn. */
  uuid: string;
  /** Fully-built SDK query options sans the resume/sessionId discriminator. */
  baseOptions: ClaudeBaseOptions;
  flags: ClaudeFlagSettings;
  /** Model id the session spawns with. */
  resolvedModel: string;
  /** Orchestration mode encoded into the session's flag settings. */
  orchestrationMode: OrchestrationMode;
}

/** The one `mcode` HTTP entry for a Claude session, or none when the server did not attach. */
function claudeMcodeMcpServers(mcode: ProviderMcodeAttachment | null): Record<string, unknown> {
  if (!mcode) return {};
  return {
    [mcode.serverName]: {
      type: "http",
      url: mcode.url,
      headers: { Authorization: `Bearer ${mcode.token}` },
    },
  };
}

/** SDK query options plus the toolkits the `mcode` server was attached with, which decide the instruction grants. */
interface ClaudeBaseOptions {
  sdk: Record<string, unknown>;
  mcodeToolkits: ProviderMcodeAttachment["toolkits"];
}

interface PendingBrowserAccess {
  scope: BrowserAutomationSessionLeaseScope;
  stage?: BrowserAutomationSessionLeaseStage;
  grant?: BrowserAutomationSessionLeaseGrant;
}

interface ClaudeSendMessageParams {
  sessionId: string;
  message: string;
  cwd: string;
  model: string;
  resume: boolean;
  /** The saved session must be resumed; a failed resume ends the turn instead of starting fresh. */
  resumeRequired: boolean;
  permissionMode: string;
  planTurn?: TurnRequest["planTurn"];
  attachments?: AttachmentMeta[];
  reasoningLevel?: ReasoningLevel;
  orchestrationMode: OrchestrationMode;
  thinking?: boolean;
  fastMode?: boolean;
}

interface ClaudeTurnContext {
  params: ClaudeSendMessageParams;
  routing: ClaudeCanonicalEventRouting;
  prompt: SDKUserMessage;
  threadId: string;
  cwd: string;
  model: string;
}

interface ClaudeBrowserReuseState {
  scope: BrowserAutomationSessionLeaseScope | undefined;
  leaseExpired: boolean;
}

type ClaudeReuseOutcome = "spawn" | "handled" | "retry_fresh";
type ClaudeToolPermissionResult = Awaited<ReturnType<CanUseTool>>;

interface ClaudeResumeWaiter {
  retry: Promise<boolean> | undefined;
  own(session: ClaudeSessionState): void;
  dispose(): void;
}

type ClaudeSpawnOutcome = "ok" | "stopped" | "retry";
type ClaudeSdkQueryOptions = NonNullable<
  Parameters<typeof sdkQuery>[0]["options"]
>;

interface ClaudeSpawnBrowserAccess {
  pending: PendingBrowserAccess | undefined;
  scope: BrowserAutomationSessionLeaseScope | undefined;
  grant: BrowserAutomationSessionLeaseGrant | null;
}

interface ClaudeStreamLoopState {
  threadId: string;
  subagentApprovalOrigins: Map<string, Extract<ApprovalRequestBody["origin"], { kind: "subagent" }>>;
  currentTurnExecutionId: string;
  currentRouting: ClaudeCanonicalEventRouting;
  pendingPromptExecutionIds: string[];
  sessionInitialized: boolean;
  awaitingResume: boolean;
  resumedTurnStarted: boolean;
  suppressEnded: boolean;
  endedTurnExecutionId?: string;
  /** Opening line for the next turn Claude starts after a task notification. */
  providerTurnNotice?: string;
  /** Drops a declined self-started turn's output until its SDK result. */
  discardingProviderTurn: boolean;
  /** Settles each steer Claude has not answered yet: true once a frame names it, false when the turn ends first. */
  steersAwaitingTurn: Map<string, (answered: boolean) => void>;
  /** A result was kept from ending the turn because a steer was still unanswered. */
  absorbedSteeredSegmentEnd: boolean;
  mapper: ClaudeEventMapper;
}

/** Explains the wake without turning the subagent's report into a user prompt. */
function rememberProviderTurnNotice(state: ClaudeStreamLoopState, message: Record<string, unknown>): void {
  if (message.type !== "system" || message.subtype !== "task_notification") return;
  state.providerTurnNotice = "Claude continued after a background task finished";
}

/**
 * True for the result of a turn the CLI ran by itself without calling the model, such as recording a
 * background task the previous process left running. A resumed CLI runs that turn before the queued
 * prompt, so its result must not end the prompt's turn. A user's own result, including a local slash
 * command's, carries no origin.
 */
function isUnpromptedResultWithoutReply(message: Record<string, unknown>): boolean {
  const origin = message.origin;
  return message.type === "result"
    && message.num_turns === 0
    && typeof origin === "object" && origin !== null
    && "kind" in origin && origin.kind !== "human";
}

/** Claude SDK adapter with native dispatch, lifecycle, completion, steering, goals and approvals. */
export class ClaudeProvider
  implements
    Pick<NativeCompletionCapable<ClaudeQueryFailed>, "complete" | "on">,
    ProtocolAdapter<ClaudeSessionState>
{
  private readonly notifications = new NodeEvents.EventEmitter();

  /** Register synchronously; each handle removes exactly its own callback. */
  on<Event extends keyof NativeProviderEvents>(event: Event, handler: (payload: NativeProviderEvents[Event]) => void): () => void {
    const callback = (payload: NativeProviderEvents[Event]) => handler(payload);
    this.notifications.on(event, callback);
    return () => { this.notifications.off(event, callback); };
  }

  /** Deliver callbacks synchronously, including private SDK coordination events. */
  emit(event: string, ...args: unknown[]): boolean { return this.notifications.emit(event, ...args); }

  /** Register a single SDK coordination acknowledgement. */
  once(event: string, handler: Parameters<NodeEvents.EventEmitter["once"]>[1]): this {
    this.notifications.once(event, handler);
    return this;
  }

  /** Remove an SDK coordination acknowledgement by its callback. */
  removeListener(event: string, handler: Parameters<NodeEvents.EventEmitter["removeListener"]>[1]): this {
    this.notifications.removeListener(event, handler);
    return this;
  }

  /** Inspect live coordination listeners without starting provider work. */
  listenerCount(event: string): number { return this.notifications.listenerCount(event); }

  readonly id = "claude" as const;
  readonly subagentReporting = SUBAGENT_REPORTING.claude;
  readonly descriptor = Object.freeze({ id: "claude" as const, capabilities: [
    ...(["build", "plan", "completion", "goals", "permissions", "usage", "session-eviction", "orchestration", "browser-access", "thread-control", "turn-steer", "session-resume"] as const).map((name) => ({ name, support: "supported" as const })),
    { name: "provider-continuation" as const, support: "unsupported" as const },
    { name: "child-cancellation" as const, support: "unsupported" as const },
  ] });
  /** Claude supports one-shot text completion via sdkQuery with maxTurns: 1. */
  readonly supportsCompletion = true;
  readonly maxInputCharactersPerTurn = 180_000;

  /** Owns the session pool and idle eviction with the adapter busy guard. */
  private readonly runtime: SessionRuntime<ClaudeSessionState>;
  private readonly callbackScope = Scope.makeUnsafe();
  private readonly ioRunner: BoundaryRunner<never>;
  private get effectRunner(): BoundaryRunner<never> {
    return this.host.effect.claudeLifecycle?.runner ?? this.host.effect.runner;
  }

  /** Keeps SDK Promise bridges settled even when their owning scope interrupts them. */
  private startClaudeWait<A>(program: Effect.Effect<A>, onClose: () => A, session?: ClaudeSessionState) {
    let resolve!: (value: A) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<A>((success, failure) => { resolve = success; reject = failure; });
    const scope = session?.queryResource?.scope ?? this.callbackScope;
    const dispose = this.effectRunner.start(Effect.withFiber((fiber) => {
      Fiber.runIn(fiber, scope);
      return program;
    }).pipe(Effect.onExit((exit) => Effect.sync(() => {
      if (Exit.isSuccess(exit)) resolve(exit.value);
      else if (Cause.hasInterruptsOnly(exit.cause)) resolve(onClose());
      else reject(Cause.squash(exit.cause));
    }))));
    return { promise, dispose };
  }
  /** Per-turn payload staged for `spawn` to run a fresh session's first turn. */
  private pendingSpawnTurns = new Map<string, PendingSpawnTurn>();
  /** Browser lease staged only until a fresh normal SDK query starts. */
  private pendingBrowserAccess = new Map<string, PendingBrowserAccess>();
  private sdkSessionIds = new Map<string, string>();
  /** Latest title that `renameSession` rejected for a live session; applied when its turn ends. */
  private pendingSessionTitles = new Map<string, { title: string; dir: string; sdkSessionId: string }>();
  /** Canonical routing retained while the SDK keeps a pooled stream alive. */
  private canonicalRoutings:
    Map<string, ClaudeCanonicalEventRouting> | undefined;
  /** Serializes every live event through the mandatory canonical sink. */
  private readonly canonicalEventPublisher: ClaudeCanonicalEventPublisher;
  private readonly outputReleases = new WeakMap<Query, AbortController>();
  private readonly streamTasks = new Set<Promise<void>>();
  /** The loop state of each live SDK query, so a steer can check the turn the stream is on. */
  private readonly streamStates = new WeakMap<Query, ClaudeStreamLoopState>();
  private shuttingDown = false;
  private shutdownProgram: Effect.Effect<void, ProviderOperationFailed> | undefined;
  private canonicalTurnDeliveryFailureHandler:
    | ((routing: ClaudeCanonicalEventRouting, error: Error) => void | Promise<void>)
    | undefined;
  private readonly reportedCanonicalDeliveryFailures = new WeakSet<ClaudeCanonicalEventRouting>();
  /**
   * Tail of the most recent stderr emitted by each session's Claude Code
   * subprocess, capped at {@link STDERR_CAPTURE_LIMIT}. The SDK's process-exit
   * error carries only the exit code (no stderr), so without this a crash
   * surfaces as the opaque "process exited with code 1". Captured here and
   * attached to the Error event when the stream throws.
   */
  private recentStderr = new Map<string, string>();
  /**
   * Active goals keyed by sessionId (mcode-${threadId}). When set, the SDK
   * Stop hook installed in baseOptions blocks the agent from ending its turn
   * with a "Goal not yet met" message until the goal is cleared. Set by the
   * `/goal <condition>` chat command (intercepted in AgentService) and
   * cleared by `/goal clear`. In-memory only — does not persist across
   * server restarts.
   */
  private goalsBySession = new Map<string, ClaudeGoalEntry>();
  /** Native Claude Code `/goal` mirrors keyed by Mcode session id. */
  private nativeGoalsBySession = new Map<string, ClaudeGoalEntry>();
  /** Per-session native `/goal` capability, proven only by `system/init.slash_commands`. */
  private nativeGoalSupportBySession = new Map<
    string,
    ClaudeNativeGoalSupport
  >();
  /**
   * Session IDs for which a stop was requested before the session was created.
   * Checked by doSendMessage after session creation; if found the session is
   * torn down immediately so the agent never starts.
   */
  private pendingStops = new Set<string>();
  /**
   * SDK query handles whose stream teardown must not emit `Ended`. Populated
   * when a live session is intentionally superseded (spawn-param mismatch,
   * setModel failure) before `runtime.stop` deletes the pool entry — the
   * stream loop's finally block can then outlive the session map lookup.
   */
  private readonly suppressEndedQueries = new Set<Query>();
  /**
   * Threads whose next `SessionStart` hook should be hidden. Set when a
   * context-window or permission-mode change forces an internal session
   * recreation so the handoff stays invisible in the narrative timeline.
   */
  private readonly suppressSessionStartHooks = new Set<string>();
  /** Pending permission requests awaiting user decision, keyed by requestId. */
  private pendingPermissions = new Map<
    string,
    {
      threadId: string;
      agentID?: string;
      toolName: string;
      input: unknown;
      title?: string;
      body: ApprovalRequestBody;
      routing?: ClaudeCanonicalEventRouting;
      signal?: AbortSignal;
      unanswerable?: boolean;
      resolve: (decision: ClaudeApprovalDecision) => void;
    }
  >();
  private lastSessionCostUsd?: number;
  private lastServiceTier?: "standard" | "priority" | "batch";
  private lastNumTurns?: number;
  private lastDurationMs?: number;
  private readonly oauthUsageSource: AnthropicOAuthUsageSource;
  private readonly usageSource: CompositeUsageSource;

  constructor(
    private readonly host: ProviderHostPorts,
    private readonly configuration: ProviderFactoryConfiguration,
    private readonly claudePorts: ClaudeProviderPorts,
  ) {
    const ownIo = <A>(program: Effect.Effect<A>) => Effect.withFiber((fiber) => {
      Fiber.runIn(fiber, this.callbackScope);
      return program;
    });
    this.ioRunner = {
      run: (program) => this.effectRunner.run(ownIo(program)),
      start: (program) => this.effectRunner.start(ownIo(program)),
    };
    this.oauthUsageSource = new AnthropicOAuthUsageSource(
      () => readAnthropicOauthToken(this.requireHostRuntime().platform), "mcode", this.ioRunner,
    );
    this.usageSource = new CompositeUsageSource([this.oauthUsageSource, new AnthropicHeaderUsageSource()], this.ioRunner);
    const lifecycleScope = host.effect.claudeLifecycle?.scope;
    if (lifecycleScope) this.effectRunner.start(Scope.addFinalizer(lifecycleScope, Scope.close(this.callbackScope, Exit.void)));
    this.canonicalEventPublisher = new ClaudeCanonicalEventPublisher(this.host.events, (routing, error) => {
      this.ioRunner.start(this.reportCanonicalDeliveryFailure(routing, error));
    }, this.effectRunner);
    this.runtime = new SessionRuntime<ClaudeSessionState>(this, {
      effect: { runner: this.effectRunner },
      providerId: this.id, occupancy: host.occupancy,
      logger,
      jobObject: { isWindowsJob: false, assign: () => false, setDescription: () => undefined },
      processes: host.processes,
      envService: { getEnv: () => ({ ...host.environment.snapshot() }) },
      idleTtlMs: configuration.idleSessionTtlMs,
    });
    host.effect.claudeLifecycle?.own(() => this.effectRunner.run(Effect.result(this.shutdown())).then((result) => {
      if (Result.isFailure(result)) throw result.failure.cause;
    }));
  }

  /** Reports canonical sink failure to the owner of the exact active turn. */
  setCanonicalTurnDeliveryFailureHandler(
    handler: (routing: ClaudeCanonicalEventRouting, error: Error) => void | Promise<void>,
  ): void {
    this.canonicalTurnDeliveryFailureHandler = handler;
  }

  /** Start or continue a session by sending a message via the SDK. */
  sendTurn(req: TurnRequest<"claude">): Effect.Effect<void, ClaudeQueryFailed> {
    const program = Effect.gen({ self: this }, function* () {
      const routing = this.rememberCanonicalRouting(req);
      // Seed the resume id so doSendMessage's sdkSessionIds lookup resolves it.
      // `resumeFrom` defined ⇒ resume that SDK session; undefined ⇒ fresh.
      if (req.resumeFrom !== undefined) {
        this.sdkSessionIds.set(req.sessionId, req.resumeFrom);
      }
      const browserScope: BrowserAutomationSessionLeaseScope = {
        providerId: this.id,
        providerSessionId: req.resumeFrom ?? req.sessionId,
        mcodeSessionId: req.sessionId,
        threadId: req.threadId,
        workspaceId: req.workspaceId,
        permissionCapability: providerBrowserPermissionCapability(
          req.permissionMode,
          req.interactionMode,
        ),
      };
      const previousBrowserAccess = this.pendingBrowserAccess.get(req.sessionId);
      if (previousBrowserAccess?.stage) {
        this.host.browser.release(
          previousBrowserAccess.stage.leaseId,
        );
      }
      this.pendingBrowserAccess.set(req.sessionId, {
        scope: browserScope,
        stage: this.host.browser.stage(browserScope),
      });
      const params = {
        sessionId: req.sessionId,
        message: req.message,
        cwd: req.cwd,
        model: req.model,
        resume: req.resumeFrom !== undefined,
        resumeRequired: req.resumeRequired === true,
        permissionMode: req.permissionMode,
        planTurn: req.planTurn,
        attachments: req.attachments,
        reasoningLevel: req.reasoningLevel,
        orchestrationMode: req.orchestrationMode ?? "standard",
        thinking: req.providerOptions.thinking,
        fastMode: req.providerOptions.fastMode,
      };
      yield* this.doSendMessage(params, routing).pipe(Effect.tapError((e) => Effect.sync(() => {
        logger.error("sendTurn error", {
          sessionId: req.sessionId,
          error: String(e),
        });
      })));
    });
    const owned = program.pipe(
      Effect.onInterrupt(() => Effect.gen({ self: this }, function* () {
        // Stop also waits for an in-flight acquisition, so no query can outlive release.
        yield* Effect.promise(() => this.runtime.stop(req.sessionId));
        yield* Effect.promise(() => this.host.mcode.close(req.sessionId));
        this.pendingSpawnTurns.delete(req.sessionId);
      })),
      Effect.ensuring(Effect.sync(() => this.releasePendingBrowserAccess(req.sessionId))),
    );
    return Effect.suspend(() => {
      if (this.shuttingDown) return Effect.fail(new ClaudeQueryFailed({ cause: new Error("Claude provider is shutting down"), operation: "sendTurn" }));
      return Effect.acquireUseRelease(
        Effect.forkIn(owned, this.callbackScope, { startImmediately: true }),
        (fiber) => Fiber.join(fiber),
        (fiber) => Fiber.interrupt(fiber).pipe(Effect.map(() => undefined)),
      );
    });
  }

  private releasePendingBrowserAccess(sessionId: string): void {
    const pending = this.pendingBrowserAccess.get(sessionId);
    if (pending?.grant) this.host.browser.release(pending.grant.leaseId);
    if (pending?.stage) this.host.browser.release(pending.stage.leaseId);
    this.pendingBrowserAccess.delete(sessionId);
  }

  /**
   * One-shot text completion using the same prompt queue pattern as chat.
   * Spawns an ephemeral SDK subprocess (not persisted to disk) with tools
   * disabled and maxTurns: 1, collects the response text, then tears down.
   */
  complete(
    prompt: string,
    model: string,
    cwd: string,
    options: CompletionOptions = {},
  ): Effect.Effect<string, ClaudeQueryFailed> {
    const program = Effect.scoped(Effect.gen({ self: this }, function* () {
      const executable = yield* Effect.tryPromise({ try: () => this.resolveClaudeExecutable(), catch: (cause) => new ClaudeQueryFailed({ cause }) });
      const ownedProcess = yield* acquireClaudeProcess((resources) => this.createOwnedClaudeProcess(resources, "completion"));
      const queue = createPromptQueue();
      const ephemeralId = `complete-${crypto.randomUUID()}`;

      const { query: q } = yield* acquireClaudeQuery(() => sdkQuery({
        prompt: queue.iterable,
        options: {
          env: { ...this.host.environment.snapshot() },
          pathToClaudeCodeExecutable: executable,
          ...(executable.endsWith(".js") ? { executable: "node" as const } : {}),
          spawnClaudeCodeProcess: ownedProcess.spawn,
          cwd,
          model,
          maxTurns: 1,
          tools: [],
          systemPrompt:
            "Respond with exactly what is requested. No questions, no commentary.",
          settingSources: [],
          permissionMode: "default" as const,
          persistSession: false,
          includePartialMessages: true,
          ...buildReasoningOptions(options.reasoningLevel, model, undefined, discoveredClaudeEfforts(executable, model)),
        },
      }), queue.close);

      queue.push(toUserMessage(prompt, ephemeralId));
      // Close immediately: the message is already queued. This signals end-of-input
      // so the SDK subprocess exits after processing instead of blocking on the
      // next read from the queue (which would deadlock the for-await loop below).
      queue.close();

      return yield* collectCompletionText(q);
    }));
    // The lifecycle owns only this command, never the caller's subsequent work.
    return Effect.acquireUseRelease(
      Effect.forkIn(program, this.callbackScope, { startImmediately: true }),
      (fiber) => Fiber.join(fiber),
      (fiber) => Fiber.interrupt(fiber).pipe(Effect.map(() => undefined)),
    ).pipe(Effect.mapError((error) => new ClaudeQueryFailed({ cause: error.cause, operation: "complete" })));
  }

  private createCanUseTool(threadId: string, spawnRouting?: ClaudeCanonicalEventRouting): CanUseTool {
    return async (toolName, input, options) => {
      try {
        const planExit = await this.handleExitPlanMode(threadId, toolName, input);
        if (planExit) return planExit;
        const session = this.runtime.get(`mcode-${threadId}`);
        if (session?.planTurn) {
          const denial = await this.denyPlanMutation(session, toolName, input);
          if (denial) return denial;
          options = { ...options, suggestions: options.suggestions?.filter(suggestion => suggestion.type !== "setMode") };
        }
        const preGrant = this.consumeScopedReadGrant(threadId, toolName, input);
        if (preGrant) return preGrant;
        return await this.requestClaudeToolPermission(
          threadId,
          toolName,
          input,
          options,
          this.runtime.get(`mcode-${threadId}`)?.executionRouting ?? spawnRouting,
        );
      } catch (error) {
        logger.error("canUseTool callback threw unexpectedly", {
          toolName,
          error,
        });
        return {
          behavior: "deny" as const,
          message: "Permission check encountered an internal error",
        };
      }
    };
  }

  private async denyPlanMutation(
    session: ClaudeSessionState,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<ClaudeToolPermissionResult | undefined> {
    const message = await this.runClaudeIo(() => planMutationDenial(session, toolName, input), session);
    return message ? { behavior: "deny", message } : undefined;
  }

  private async handleExitPlanMode(
    threadId: string,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<ClaudeToolPermissionResult | undefined> {
    if (toolName !== "ExitPlanMode") return undefined;
    const session = this.runtime.get(`mcode-${threadId}`);
    if (!session || !session.planTurn) {
      return {
        behavior: "deny" as const,
        message:
          "Plan mode is not active. Continue with the user's request normally.",
      };
    }
    if (session.planTurn.kind === "questions") {
      return {
        behavior: "deny",
        message: "This Plan turn only collects questions. Reply with the questions in text; do not call ExitPlanMode.",
      };
    }
    if (session.planCaptured) return this.capturedPlanReply();
    const planMarkdown =
      typeof input.plan === "string" ? input.plan.trim() : "";
    if (planMarkdown.length > PLAN_MAX_CONTENT_CHARS) {
      logger.warn("Ignoring oversized native plan capture", { threadId, length: planMarkdown.length });
      return {
        behavior: "deny" as const,
        message: "The plan is too long for the client to capture. Shorten it and call ExitPlanMode again.",
      };
    }
    if (!planMarkdown) {
      return {
        behavior: "deny" as const,
        message: "No plan was received. Write the full plan inside the ````mcode-plan fence in your reply instead.",
      };
    }
    session.planCaptured = true;
    const nativePlanFile = await this.captureClaudePlanFile(session, input.planFilePath);
    const capture = { markdown: planMarkdown, source: "native" as const, ...(nativePlanFile && { nativePlanFile }) };
    this.canonicalEventPublisher.capturePlan(session.executionRouting, capture);
    this.emit("plan_captured", { threadId, ...capture });
    return this.capturedPlanReply();
  }

  private capturedPlanReply(): ClaudeToolPermissionResult {
    // The plan record anchors to the turn's assistant message, so ask for the short summary the chat shows.
    return {
      behavior: "deny" as const,
      message:
        "The client captured your proposed plan. Reply with a one or two sentence summary of it, then stop and wait for the user to review it.",
    };
  }

  private async captureClaudePlanFile(session: ClaudeSessionState, path: unknown): Promise<NativePlanFileRef | undefined> {
    const sessionId = this.sdkSessionIds.get(session.sessionId);
    if (typeof path !== "string" || !sessionId || session.planWrites.get(path) !== sessionId) return undefined;
    return await this.runClaudeIo(() => captureClaudePlanFileRef({ path, sessionId, roots: session.planRoots }), session);
  }

  /** Reconcile a native file from the root its captured ref names, so the proof outlives this process. */
  prepareImplement(input: { threadId: string; markdown: string; nativePlanFile: NativePlanFileRef | null }): Effect.Effect<NativePlanFileOutcome, ProviderOperationFailed> {
    return Effect.tryPromise({ try: () => syncClaudePlanFile(input),
      catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "prepareImplement" }) });
  }

  private consumeScopedReadGrant(
    threadId: string,
    toolName: string,
    input: Record<string, unknown>,
  ): ClaudeToolPermissionResult | undefined {
    if (toolName !== "Read" || typeof input.path !== "string") return undefined;
    if (
      !this.host.grants.consume({
        threadId,
        toolName: "Read",
        path: input.path,
      })
    )
      return undefined;
    logger.debug("canUseTool: auto-allowing pre-granted Read", {
      threadId,
      path: input.path,
    });
    return { behavior: "allow" as const, updatedInput: input };
  }

  private async requestClaudeToolPermission(
    threadId: string,
    toolName: string,
    input: Record<string, unknown>,
    options: Parameters<CanUseTool>[2],
    routing?: ClaudeCanonicalEventRouting,
  ): Promise<ClaudeToolPermissionResult> {
    const requestId = crypto.randomUUID();
    logger.debug("canUseTool called", { toolName, requestId, threadId });
    const decision = await this.waitForClaudePermission(
      requestId,
      threadId,
      toolName,
      input,
      options,
      routing,
    );
    logger.debug("canUseTool decision", { toolName, requestId, decision: typeof decision === "string" ? decision : "deny" });
    const result = this.toClaudePermissionResult(
      decision,
      input,
      options,
      toolName,
      requestId,
    );
    if (decision !== "cancelled") {
      this.claudeEventMapper(threadId)?.commandApprovalResolved(options.toolUseID, result.behavior === "allow");
    }
    logger.debug("canUseTool returning", {
      toolName,
      requestId,
      behavior: result?.behavior,
    });
    return result;
  }

  private async waitForClaudePermission(
    requestId: string,
    threadId: string,
    toolName: string,
    input: Record<string, unknown>,
    options: Parameters<CanUseTool>[2],
    routing?: ClaudeCanonicalEventRouting,
  ): Promise<ClaudeApprovalDecision> {
    const session = this.runtime.get(`mcode-${threadId}`);
    this.claudeEventMapper(threadId)?.commandApprovalRequested(options.toolUseID);
    return this.startClaudeWait(Effect.gen({ self: this }, function* () {
      const body = yield* Effect.tryPromise({
        try: () => claudeApprovalBody(toolName, input, options, session?.cwd),
        catch: (cause) => new ClaudeQueryFailed({ cause }),
      }).pipe(Effect.catch((error) => Effect.die(error.cause)));
      if (options.signal?.aborted) return "cancelled" as const;
      // Read the origin after the await: the stream can consume task_started while file evidence loads.
      const stream = session ? this.streamStates.get(session.query) : undefined;
      const origin = options.agentID ? stream?.subagentApprovalOrigins.get(options.agentID) : undefined;
      if (origin) body.origin = origin;
      return yield* Effect.callback<ClaudeApprovalDecision>((resume) => {
        const resolve = (decision: ClaudeApprovalDecision) => {
          options.signal?.removeEventListener("abort", abort);
          this.pendingPermissions.delete(requestId);
          resume(Effect.succeed(decision));
        };
        const abort = () => this.cancelClaudePermission(requestId, resolve);
        this.pendingPermissions.set(requestId, {
          threadId,
          agentID: options.agentID,
          toolName,
          input,
          title: options?.title,
          body,
          routing,
          signal: options?.signal,
          resolve,
        });
        options.signal?.addEventListener("abort", abort, { once: true });
        if (options.signal?.aborted) abort();
        else this.emit("approval_request", { requestId, threadId, body } satisfies ApprovalRequestEnvelope);
        return Effect.sync(() => {
          this.cancelClaudePermission(requestId, resolve);
        });
      });
    }), () => "cancelled" as const, session).promise;
  }

  private cancelClaudePermission(
    requestId: string,
    resolve: (decision: ClaudeApprovalDecision) => void,
  ): void {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending || !this.pendingPermissions.delete(requestId)) return;
    resolve("cancelled");
    this.publishApprovalDecision(requestId, pending, { status: "cancelled", reason: pending.unanswerable ? "unanswerable" : "session_stopped" });
  }

  private publishApprovalDecision(requestId: string, entry: { threadId: string; body: ApprovalRequestBody; routing?: ClaudeCanonicalEventRouting }, outcome: ApprovalOutcome): void {
    if (entry.routing) this.publishTurnEvent(entry.routing, `mcode-${entry.threadId}`, approvalReceipt({ requestId, threadId: entry.threadId, body: entry.body }, outcome));
    else logger.warn("Claude approval decided outside a routed turn; no timeline receipt", { requestId, threadId: entry.threadId });
    this.emit("approval_resolved", { requestId, threadId: entry.threadId, outcome });
  }

  private claudeEventMapper(threadId: string): ClaudeEventMapper | undefined {
    const session = this.runtime.get(`mcode-${threadId}`);
    return session ? this.streamStates.get(session.query)?.mapper : undefined;
  }

  private toClaudePermissionResult(
    decision: ClaudeApprovalDecision,
    input: Record<string, unknown>,
    options: Parameters<CanUseTool>[2],
    toolName: string,
    requestId: string,
  ): NonNullable<ClaudeToolPermissionResult> {
    if (typeof decision !== "string") return { behavior: "deny", message: decision.denyMessage };
    switch (decision) {
      case "allow":
        return { behavior: "allow" as const, updatedInput: input };
      case "allow-session":
        return {
          behavior: "allow" as const,
          updatedInput: input,
          updatedPermissions: options?.suggestions?.map((update) => ({ ...update, destination: "session" })),
        };
      case "auto-deny":
        return { behavior: "deny", message: "Mcode could not display this permission request" };
      case "cancelled":
        return {
          behavior: "deny" as const,
          message: "Session stopped by user",
        };
      default:
        logger.error("canUseTool received unexpected decision", {
          toolName,
          requestId,
          decision,
        });
        return {
          behavior: "deny" as const,
          message: "Unexpected permission decision value",
        };
    }
  }

  private prepareClaudeBrowserReuseState(
    sessionId: string,
    existing: ClaudeSessionState | undefined,
  ): ClaudeBrowserReuseState {
    const pendingBrowserAccess = this.pendingBrowserAccess.get(sessionId);
    const leaseExpired =
      existing?.browserLease !== undefined &&
      existing.browserLease.expiresAt <= Date.now();
    if (!leaseExpired || !existing?.browserLease || !pendingBrowserAccess) {
      return { scope: pendingBrowserAccess?.scope, leaseExpired };
    }
    const previousLeaseId = existing.browserLease.leaseId;
    const refreshed =
      this.host.browser.refresh(previousLeaseId);
    existing.browserLease = undefined;
    if (refreshed.ok) {
      if (pendingBrowserAccess.stage)
        this.host.browser.release(
          pendingBrowserAccess.stage.leaseId,
        );
      pendingBrowserAccess.grant = refreshed.grant;
      pendingBrowserAccess.stage = undefined;
    } else {
      this.host.browser.release(previousLeaseId);
    }
    return { scope: pendingBrowserAccess.scope, leaseExpired };
  }

  private async buildPromptText(message: string, cwd: string, session?: ClaudeSessionState): Promise<ClaudeTextContent> {
    if (!message.includes("/")) return message;

    const skills = new Map<string, ClaudeSkillTarget>();
    for (const skill of await this.runClaudeIo(() => this.claudePorts.skills.list(cwd, "claude"), session)) {
      if (!skill.path) continue;
      skills.set(skill.name, { path: skill.path, userInvocationOnly: skill.userInvocationOnly === true });
    }
    const dispatch = planClaudeSkillDispatch(message, skills);
    if (!dispatch) return message;

    const blocks: Exclude<ClaudeTextContent, string> = [];
    if (dispatch.leadingText !== undefined) blocks.push({ type: "text", text: dispatch.leadingText });
    blocks.push({ type: "text", text: dispatch.commandText });
    return blocks;
  }

  private async createClaudePrompt(
    message: string,
    attachments: AttachmentMeta[] | undefined,
    sessionId: string,
    cwd: string,
  ): Promise<SDKUserMessage> {
    const session = this.runtime.get(sessionId);
    const content = await this.buildPromptText(message, cwd, session);
    if (attachments?.length)
      return await this.runClaudeIo((signal) => this.buildMultimodalMessage(content, attachments, sessionId, signal), session);
    return toUserMessage(content, sessionId);
  }

  private createClaudeTurnContext(
    params: ClaudeSendMessageParams,
    routing: ClaudeCanonicalEventRouting,
    prompt: SDKUserMessage,
    threadId: string,
    cwd: string,
    model: string,
  ): ClaudeTurnContext {
    return { params, routing, prompt, threadId, cwd, model };
  }

  private tryReuseClaudeSession(
    context: ClaudeTurnContext,
    existing: ClaudeSessionState | undefined,
    browser: ClaudeBrowserReuseState,
  ): Effect.Effect<ClaudeReuseOutcome, ClaudeQueryFailed> {
    return Effect.gen({ self: this }, function* () {
      if (!existing) return "spawn";
      if (!this.isReusableClaudeSession(existing, context, browser)) {
        this.logClaudeSessionRecreation(context, existing);
        yield* Effect.tryPromise({ try: () => this.stopClaudeSessionForRecreation(
          context.params.sessionId,
          context.threadId,
          existing,
        ), catch: (cause) => new ClaudeQueryFailed({ cause, operation: "sendTurn" }) });
        return "spawn";
      }
      this.releasePendingBrowserStage(context.params.sessionId);
      this.runtime.recordUsage(context.params.sessionId);
      if (!(yield* Effect.tryPromise({ try: () => this.reconfigureReusableClaudeSession(context, existing),
        catch: (cause) => new ClaudeQueryFailed({ cause, operation: "sendTurn" }) }).pipe(Effect.uninterruptible)))
        return "retry_fresh";
      existing.planTurn = context.params.planTurn;
      existing.planCaptured = false;
      yield* Effect.tryPromise({ try: () => this.pushClaudeMessage(existing, context),
        catch: (cause) => new ClaudeQueryFailed({ cause, operation: "sendTurn" }) }).pipe(Effect.uninterruptible);
      this.probeContextWindow(existing);
      return "handled";
    });
  }

  private isReusableClaudeSession(
    existing: ClaudeSessionState,
    context: ClaudeTurnContext,
    browser: ClaudeBrowserReuseState,
  ): boolean {
    return (
      existing.poisoned !== true &&
      existing.permissionMode === context.params.permissionMode &&
      this.matchesClaudeBrowserScope(existing, browser)
    );
  }

  private matchesClaudeBrowserScope(
    existing: ClaudeSessionState,
    browser: ClaudeBrowserReuseState,
  ): boolean {
    if (!this.host.browser.isConfigured() || !browser.scope)
      return true;
    return (
      existing.workspaceId === browser.scope.workspaceId &&
      existing.browserPermissionCapability ===
        browser.scope.permissionCapability &&
      !browser.leaseExpired
    );
  }

  private logClaudeSessionRecreation(
    context: ClaudeTurnContext,
    existing: ClaudeSessionState,
  ): void {
    logger.info("Session spawn parameters changed, recreating session", {
      sessionId: context.params.sessionId,
      permissionMode: {
        from: existing.permissionMode,
        to: context.params.permissionMode,
      },
    });
  }

  private releasePendingBrowserStage(sessionId: string): void {
    const pendingBrowserAccess = this.pendingBrowserAccess.get(sessionId);
    if (!pendingBrowserAccess?.stage) return;
    this.host.browser.release(
      pendingBrowserAccess.stage.leaseId,
    );
    this.pendingBrowserAccess.delete(sessionId);
  }

  private async reconfigureReusableClaudeSession(
    context: ClaudeTurnContext,
    existing: ClaudeSessionState,
  ): Promise<boolean> {
    if (!(await this.applyClaudeFlagSettings(context, existing)))
      return false;
    if (!(await this.updateClaudeSessionModel(context, existing)))
      return false;
    return await this.updateClaudePermissionMode(context, existing);
  }

  private async updateClaudePermissionMode(
    context: ClaudeTurnContext,
    existing: ClaudeSessionState,
  ): Promise<boolean> {
    const mode = this.claudePermissionMode(context.params);
    if (mode === this.claudePermissionMode(existing)) return true;
    try {
      await this.runClaudeControl(existing, () => existing.query.setPermissionMode(mode));
      return true;
    } catch (error) {
      logger.error("Permission mode change failed, recreating session", {
        sessionId: context.params.sessionId,
        permissionMode: mode,
        error: sideChannelErrorMessage(error),
      });
      await this.stopClaudeSessionForRecreation(context.params.sessionId, context.threadId, existing);
      return false;
    }
  }

  private async applyClaudeFlagSettings(
    context: ClaudeTurnContext,
    existing: ClaudeSessionState,
  ): Promise<boolean> {
    const next = claudeFlagSettings(context.params);
    const changed = changedFlagSettings(existing.flags, next);
    if (!changed) return true;
    try {
      await this.runClaudeControl(existing, () => existing.query.applyFlagSettings(changed));
      existing.flags = next;
      existing.orchestrationMode = context.params.orchestrationMode;
      return true;
    } catch (error) {
      logger.error("Claude flag settings change failed, recreating session", {
        sessionId: context.params.sessionId,
        orchestrationMode: context.params.orchestrationMode,
        error: sideChannelErrorMessage(error),
      });
      await this.stopClaudeSessionForRecreation(
        context.params.sessionId,
        context.threadId,
        existing,
      );
      return false;
    }
  }

  private probeContextWindow(session: ClaudeSessionState): void {
    const ticket = ++session.contextProbe;
    this.startClaudeWait(Effect.tryPromise({ try: () => readClaudeContextUsage(session.query),
      catch: (cause) => new ClaudeQueryFailed({ cause }) }).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
      Effect.tap((usage) => Effect.sync(() => {
      if (usage && ticket === session.contextProbe)
        this.streamStates.get(session.query)?.mapper.observeContextUsage(usage);
      })), Effect.asVoid), () => undefined, session);
  }

  private async updateClaudeSessionModel(
    context: ClaudeTurnContext,
    existing: ClaudeSessionState,
  ): Promise<boolean> {
    if (existing.model === context.model) return true;
    logger.info("Model changed, calling setModel()", {
      sessionId: context.params.sessionId,
      model: context.model,
    });
    try {
      await this.runClaudeControl(existing, () => existing.query.setModel(context.model));
      existing.model = context.model;
      return true;
    } catch (error) {
      logger.error("setModel() failed, closing session for recreation", {
        sessionId: context.params.sessionId,
        error: sideChannelErrorMessage(error),
      });
      await this.stopClaudeSessionForRecreation(
        context.params.sessionId,
        context.threadId,
        existing,
      );
      return false;
    }
  }

  private async stopClaudeSessionForRecreation(
    sessionId: string,
    threadId: string,
    existing: ClaudeSessionState,
  ): Promise<void> {
    existing.suppressEnded = true;
    this.suppressEndedQueries.add(existing.query);
    this.suppressSessionStartHooks.add(threadId);
    await this.runtime.stop(sessionId);
  }

  private async pushClaudeMessage(
    existing: ClaudeSessionState,
    context: ClaudeTurnContext,
  ): Promise<void> {
    try {
      existing.pushMessage(context.prompt, context.routing.executionId);
    } catch (error) {
      await this.handleClaudePushError(context, error);
    }
  }

  private async handleClaudePushError(
    context: ClaudeTurnContext,
    error: unknown,
  ): Promise<never> {
    const errorMessage = sideChannelErrorMessage(error);
    if (errorMessage.includes("queue is closed")) {
      logger.error("Prompt queue push failed on existing session", {
        sessionId: context.params.sessionId,
        error: errorMessage,
      });
      this.publishTurnEvent(context.routing, context.params.sessionId, {
        type: AgentEventType.Error,
        threadId: context.threadId,
        error:
          "Message could not be delivered: session was shutting down. Please try again.",
        // The session is stopped below, so a retry starts a fresh one.
        failure: { kind: "retryable" },
      } satisfies AgentEvent);
      await this.runtime.stop(context.params.sessionId);
    } else {
      logger.warn("Prompt queue full on existing session", {
        sessionId: context.params.sessionId,
        error: errorMessage,
      });
      this.publishTurnEvent(context.routing, context.params.sessionId, {
        type: AgentEventType.Error,
        threadId: context.threadId,
        error: errorMessage,
        // Backpressure: the queue drains as the SDK consumes the earlier prompts.
        failure: { kind: "retryable" },
      } satisfies AgentEvent);
    }
    throw error;
  }

  private async createClaudeBaseOptions(
    context: ClaudeTurnContext,
    permissionMode: "bypassPermissions" | "default" | "plan",
  ): Promise<ClaudeBaseOptions> {
    // The session id must be the one the Browser lease was staged under, or the server lists no Browser tools.
    const mcode = await this.host.mcode.attach({ providerId: this.id, sessionId: context.params.sessionId, threadId: context.threadId, threadControl: true });
    // Resolved here, before doSendMessage's pre-spawn Stop check, so a Stop during the lookup never starts the SDK.
    const executable = await this.resolveClaudeExecutable();
    const sdk = {
      cwd: context.cwd,
      model: context.model,
      settingSources: this.host.environment.snapshot().MCODE_FIXTURE_RECORDER === "auth-only-v1" ? [] : ["user", "project", "local"],
      systemPrompt: { type: "preset", preset: "claude_code" },
      tools: { type: "preset", preset: "claude_code" },
      mcpServers: claudeMcodeMcpServers(mcode),
      disallowedTools: ["EnterPlanMode", "AskUserQuestion"],
      permissionMode,
      ...(context.params.permissionMode === "full" && { allowDangerouslySkipPermissions: true }),
      canUseTool: this.createCanUseTool(context.threadId, context.routing),
      ...buildReasoningOptions(
        context.params.reasoningLevel,
        context.model,
        context.params.thinking,
        discoveredClaudeEfforts(executable, context.model),
      ),
      includePartialMessages: true,
      hooks: this.createClaudeHooks(context),
      pathToClaudeCodeExecutable: executable,
      ...(executable.endsWith(".js") && { executable: "node" }),
    };
    return { sdk, mcodeToolkits: mcode?.toolkits ?? NO_MCODE_TOOLKITS };
  }

  private createClaudeHooks(context: ClaudeTurnContext) {
    return {
      PostCompact: [{ hooks: [this.createPostCompactHook(context)] }],
      Stop: [{ hooks: [this.createGoalStopHook(context)] }],
      // Only hooks running inside a subagent report the effort it runs at, so read it from its tool calls and its stop.
      // The plan guard runs here as well as in canUseTool because an allow rule from user or project settings approves a tool before canUseTool is asked.
      PreToolUse: [{ hooks: [this.createPlanReadOnlyHook(context), this.createSubagentEffortHook(context)] }],
      PostToolUse: [{ matcher: "Write|Edit|MultiEdit", hooks: [this.createPlanWriteHook(context)] }],
      SubagentStop: [{ hooks: [this.createSubagentEffortHook(context)] }],
    };
  }

  private createPlanReadOnlyHook(context: ClaudeTurnContext) {
    return async (input: HookInput) => {
      if (input.hook_event_name !== "PreToolUse") return {};
      const session = this.runtime.get(context.params.sessionId);
      if (!session?.planTurn || session.spawnRouting !== context.routing) return {};
      const toolInput = typeof input.tool_input === "object" && input.tool_input !== null
        ? input.tool_input as Record<string, unknown> : {};
      const reason = await this.runClaudeIo(() => planMutationDenial(session, input.tool_name, toolInput), session);
      if (!reason) return {};
      return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason } };
    };
  }

  private createPlanWriteHook(context: ClaudeTurnContext) {
    return async (input: HookInput) => {
      if (input.hook_event_name !== "PostToolUse" || !PLAN_FILE_EDIT_TOOLS.has(input.tool_name)) return {};
      const write = claudePlanWriteSchema.safeParse(input.tool_input);
      const session = this.runtime.get(context.params.sessionId);
      if (session && session.spawnRouting === context.routing && write.success
        && input.session_id === this.sdkSessionIds.get(session.sessionId)
        && isClaudePlanFilePath(write.data.file_path, session.planRoots)) {
        session.planWrites.set(write.data.file_path, input.session_id);
      }
      return {};
    };
  }

  private createSubagentEffortHook(context: ClaudeTurnContext) {
    return async (input: HookInput) => {
      const level = input.effort?.level;
      if (!input.agent_id || !level) return {};
      const session = this.runtime.get(context.params.sessionId);
      const stream = session ? this.streamStates.get(session.query) : undefined;
      const agentToolCallId = stream?.subagentApprovalOrigins.get(input.agent_id)?.parentToolCallId;
      if (agentToolCallId) stream.mapper.reportSubagentRun(agentToolCallId, { reasoningEffort: level });
      return {};
    };
  }

  private createPostCompactHook(context: ClaudeTurnContext) {
    return async (input: unknown) => {
      const { compact_summary } = input as PostCompactHookInput;
      const current = this.runtime.get(context.params.sessionId);
      if (!current || current.spawnRouting !== context.routing) return {};
      this.publishTurnEvent(current.executionRouting, context.params.sessionId, {
        type: AgentEventType.CompactSummary,
        threadId: context.threadId,
        summary: compact_summary,
      } satisfies AgentEvent);
      return {};
    };
  }

  private createGoalStopHook(context: ClaudeTurnContext) {
    return async (input: unknown) => {
      const stopInput = input as StopHookInput;
      const goal = this.goalsBySession.get(context.params.sessionId);
      if (!goal || stopInput.stop_hook_active) return {};
      return {
        decision: "block" as const,
        reason: `Goal not yet met: "${goal.objective}". Continue working until the goal is satisfied. If you have satisfied it, ask the user to clear it with "/goal clear".`,
      };
    };
  }

  private stageClaudeTurn(
    context: ClaudeTurnContext,
    baseOptions: ClaudeBaseOptions,
    resumeId: string,
    resume: boolean,
  ): void {
    this.pendingSpawnTurns.set(context.params.sessionId, {
      turnExecutionId: context.routing.executionId,
      prompt: context.prompt,
      resume,
      resumeId,
      uuid: context.threadId,
      baseOptions,
      flags: claudeFlagSettings(context.params),
      resolvedModel: context.model,
      orchestrationMode: context.params.orchestrationMode,
      planTurn: context.params.planTurn,
    });
  }

  private spawnClaudeTurn(
    context: ClaudeTurnContext,
    baseOptions: ClaudeBaseOptions,
    resumeId: string,
  ): Effect.Effect<void, ClaudeQueryFailed> {
    return Effect.gen({ self: this }, function* () {
      const first = yield* this.runClaudeSpawn(
        context,
        baseOptions,
        resumeId,
        context.params.resume,
      );
      if (first === "retry")
        yield* this.runClaudeSpawn(context, baseOptions, resumeId, false);
    });
  }

  private runClaudeSpawn(
    context: ClaudeTurnContext,
    baseOptions: ClaudeBaseOptions,
    resumeId: string,
    resume: boolean,
  ): Effect.Effect<ClaudeSpawnOutcome, ClaudeQueryFailed> {
    return Effect.acquireUseRelease(Effect.sync(() => {
      this.stageClaudeTurn(context, baseOptions, resumeId, resume);
      return this.waitForClaudeResume(context.params.sessionId, resume);
    }), (resumeWaiter) => Effect.gen({ self: this }, function* () {
      const session = yield* Effect.tryPromise({ try: (signal) => this.runtime.acquire({
        sessionId: context.params.sessionId,
        threadId: context.threadId,
        cwd: context.cwd,
        permissionMode: context.params.permissionMode,
        resumeFrom: resume ? resumeId : undefined,
        signal,
      }), catch: (cause) => new ClaudeQueryFailed({ cause, operation: "sendTurn" }) }).pipe(
        Effect.tapError(() => Effect.sync(() => { this.pendingSpawnTurns.delete(context.params.sessionId); })),
      );
      resumeWaiter.own(session);
    this.runtime.recordUsage(context.params.sessionId);
    if (yield* Effect.tryPromise({ try: () => this.stopPendingClaudeSpawn(context, resumeWaiter),
      catch: (cause) => new ClaudeQueryFailed({ cause, operation: "sendTurn" }) }).pipe(Effect.uninterruptible)) {
      return "stopped";
    }
    return yield* this.finishClaudeSpawn(context, resumeWaiter);
    }), (resumeWaiter) => Effect.sync(resumeWaiter.dispose));
  }

  private waitForClaudeResume(
    sessionId: string,
    resume: boolean,
  ): ClaudeResumeWaiter {
    if (!resume) return { retry: undefined, own: () => undefined, dispose: () => undefined };
    const failedEvent = `_resumeFailed:${sessionId}`;
    const doneEvent = `_streamDone:${sessionId}`;
    const okEvent = `_resumeOk:${sessionId}`;
    let own = (_session: ClaudeSessionState): void => {};
    const wait = this.startClaudeWait(Effect.withFiber((fiber) => {
      // Acquisition can emit resume confirmation before it returns the session.
      own = (session) => {
        if (session.queryResource) Fiber.runIn(fiber, session.queryResource.scope);
      };
      let cleanup = (): void => {};
      return Effect.callback<boolean>((resolve) => {
        const failed = () => resolve(Effect.succeed(true));
        const done = () => resolve(Effect.succeed(false));
        this.once(failedEvent, failed);
        this.once(doneEvent, done);
        this.once(okEvent, done);
        cleanup = () => {
          this.removeListener(failedEvent, failed);
          this.removeListener(doneEvent, done);
          this.removeListener(okEvent, done);
        };
      }).pipe(Effect.ensuring(Effect.sync(() => cleanup())));
    }), () => false, this.runtime.get(sessionId));
    return {
      retry: wait.promise,
      own: (session) => own(session),
      dispose: wait.dispose,
    };
  }

  private async stopPendingClaudeSpawn(
    context: ClaudeTurnContext,
    resumeWaiter: ClaudeResumeWaiter,
  ): Promise<boolean> {
    if (!this.pendingStops.delete(context.params.sessionId)) return false;
    logger.info("Pending stop consumed, tearing down new session", {
      sessionId: context.params.sessionId,
    });
    resumeWaiter.dispose();
    await this.runtime.stop(context.params.sessionId);
    this.publishTurnEvent(context.routing, context.params.sessionId, {
      type: AgentEventType.Ended,
      threadId: context.threadId,
      turnExecutionId: context.routing.executionId,
    } satisfies AgentEvent);
    return true;
  }

  private finishClaudeSpawn(
    context: ClaudeTurnContext,
    resumeWaiter: ClaudeResumeWaiter,
  ): Effect.Effect<ClaudeSpawnOutcome, ClaudeQueryFailed> {
    return Effect.gen({ self: this }, function* () {
      const retryWait = resumeWaiter.retry;
      if (!retryWait) return "ok";
      let retry: boolean;
      try {
        retry = yield* Effect.tryPromise({ try: () => retryWait, catch: (cause) => new ClaudeQueryFailed({ cause, operation: "sendTurn" }) });
      } finally {
        resumeWaiter.dispose();
      }
      if (!retry) return "ok";
      this.sdkSessionIds.delete(context.params.sessionId);
      yield* Effect.tryPromise({ try: () => this.runtime.stop(context.params.sessionId), catch: (cause) => new ClaudeQueryFailed({ cause, operation: "sendTurn" }) });
      if (context.params.resumeRequired) {
        yield* Effect.tryPromise({ try: () => this.failUnavailableClaudeResume(context), catch: (cause) => new ClaudeQueryFailed({ cause, operation: "sendTurn" }) });
        return "stopped";
      }
      logger.info("Resume failed, falling back to fresh query()", {
        sessionId: context.params.sessionId,
      });
      this.publishTurnEvent(context.routing, context.params.sessionId, {
        type: AgentEventType.System,
        threadId: context.threadId,
        subtype: "session_restarted",
      } satisfies AgentEvent);
      return "retry";
    });
  }

  /** Ends a resume-required turn whose saved conversation is gone, leaving recovery to the server. */
  private async failUnavailableClaudeResume(context: ClaudeTurnContext): Promise<void> {
    const error = new SessionResumeUnavailableError("Claude could not resume the saved conversation");
    logger.warn("Required Claude resume failed; not starting a fresh session", {
      sessionId: context.params.sessionId,
    });
    this.publishTurnEvent(context.routing, context.params.sessionId, {
      type: AgentEventType.Error,
      threadId: context.threadId,
      error: error.message,
      failure: error.failure,
    } satisfies AgentEvent);
    this.publishTurnEvent(context.routing, context.params.sessionId, {
      type: AgentEventType.Ended,
      threadId: context.threadId,
      turnExecutionId: context.routing.executionId,
    } satisfies AgentEvent);
    await this.waitForCanonicalExecution(context.routing);
  }

  private doSendMessage(
    params: ClaudeSendMessageParams,
    routing: ClaudeCanonicalEventRouting,
  ): Effect.Effect<void, ClaudeQueryFailed> {
    return Effect.gen({ self: this }, function* () {
      // Fail a send to a missing Claude Code before any session state changes.
      yield* Effect.tryPromise({ try: () => this.resolveClaudeExecutable(), catch: (cause) => new ClaudeQueryFailed({ cause, operation: "sendTurn" }) });
      const {
        sessionId,
        message,
        cwd,
        model,
        attachments,
      } = params;

      const existing = this.runtime.get(sessionId);
      const { scope: browserScope, leaseExpired: browserLeaseExpired } =
        this.prepareClaudeBrowserReuseState(sessionId, existing);
      const sdkPermissionMode = this.claudePermissionMode(params);
      const uuid = sessionId.startsWith("mcode-")
        ? sessionId.slice(6)
        : sessionId;
      const tid = uuid;
      const resolvedCwd = cwd || process.cwd();
      const resolvedModel = model || "claude-sonnet-4-6";

      const prompt = yield* Effect.tryPromise({ try: () => this.createClaudePrompt(
        message,
        attachments,
        sessionId,
        resolvedCwd,
      ), catch: (cause) => new ClaudeQueryFailed({ cause, operation: "sendTurn" }) });

      const context = this.createClaudeTurnContext(
        params,
        routing,
        prompt,
        tid,
        resolvedCwd,
        resolvedModel,
      );
      const reuseOutcome = yield* this.tryReuseClaudeSession(context, existing, {
        scope: browserScope,
        leaseExpired: browserLeaseExpired,
      });
      if (reuseOutcome === "handled") return;
      if (reuseOutcome === "retry_fresh")
        return yield* this.doSendMessage({ ...params, resume: true }, routing);

      // Retrying an old close after attach would revoke the replacement MCP credential.
      if (!existing) yield* Effect.tryPromise({ try: () => this.runtime.stop(sessionId), catch: (cause) => new ClaudeQueryFailed({ cause, operation: "sendTurn" }) });
      const resumeId = this.sdkSessionIds.get(sessionId) ?? uuid;
      const baseOptions = yield* Effect.tryPromise({ try: () => this.createClaudeBaseOptions(
        context,
        sdkPermissionMode,
      ), catch: (cause) => new ClaudeQueryFailed({ cause, operation: "sendTurn" }) }).pipe(Effect.uninterruptible);
      if (this.pendingStops.delete(sessionId)) {
        yield* Effect.tryPromise({ try: () => this.host.mcode.close(sessionId), catch: (cause) => new ClaudeQueryFailed({ cause, operation: "sendTurn" }) });
        this.publishTurnEvent(routing, sessionId, { type: AgentEventType.Ended, threadId: tid, turnExecutionId: routing.executionId });
        yield* Effect.tryPromise({ try: () => this.waitForCanonicalExecution(routing), catch: (cause) => new ClaudeQueryFailed({ cause, operation: "sendTurn" }) });
        return;
      }
      yield* this.spawnClaudeTurn(context, baseOptions, resumeId);
    });
  }

  private takePendingClaudeSpawn(sessionId: string): PendingSpawnTurn {
    const staged = this.pendingSpawnTurns.get(sessionId);
    if (!staged)
      throw new Error(
        `Claude spawn called with no staged turn for session ${sessionId}`,
      );
    this.pendingSpawnTurns.delete(sessionId);
    return staged;
  }

  private claudePermissionMode(params: Pick<ClaudeSendMessageParams, "planTurn" | "permissionMode">): "plan" | "bypassPermissions" | "default" {
    if (params.planTurn) return "plan";
    return params.permissionMode === "full" ? "bypassPermissions" : "default";
  }

  private issueClaudeBrowserGrant(sessionId: string): ClaudeSpawnBrowserAccess {
    const pending = this.pendingBrowserAccess.get(sessionId);
    const grant =
      pending?.grant ??
      (pending?.stage
        ? this.host.browser.issue(pending.stage)
        : null);
    if (pending?.grant && pending.stage)
      this.host.browser.release(pending.stage.leaseId);
    return { pending, scope: pending?.scope, grant };
  }

  private createClaudeStderrCapture(sessionId: string): (data: string) => void {
    this.recentStderr.delete(sessionId);
    return (data) => {
      const next = ((this.recentStderr.get(sessionId) ?? "") + data).slice(
        -STDERR_CAPTURE_LIMIT,
      );
      this.recentStderr.set(sessionId, next);
    };
  }

  private createClaudeSpawnOptions(
    staged: PendingSpawnTurn,
    browserGrant: BrowserAutomationSessionLeaseGrant | null,
    stderr: (data: string) => void,
  ): ClaudeSdkQueryOptions {
    const { sdk, mcodeToolkits } = staged.baseOptions;
    // The Browser toolkit is listed per session, but the lease is issued after attach and can fail.
    const instructions = renderMcodeInstructionSections(
      buildMcodeInstructionSections({
        toolkits: { ...mcodeToolkits, browser: mcodeToolkits.browser && browserGrant !== null },
      }),
    );
    const options = {
      ...sdk,
      settings: staged.flags,
      systemPrompt: {
        type: "preset" as const,
        preset: "claude_code" as const,
        append: instructions,
      },
    };
    return (
      staged.resume
        ? { ...options, resume: staged.resumeId, stderr }
        : { ...options, sessionId: staged.uuid, stderr }
    ) as ClaudeSdkQueryOptions;
  }

  private requireHostRuntime(): Pick<ProviderHostPorts, "runtime">["runtime"] {
    return this.host.runtime;
  }

  private createOwnedClaudeProcess(resources: ClaudeProcessResources, description: string, threadId?: string): ClaudeOwnedProcess {
    let tail = "";
    return new ClaudeOwnedProcess(this.host.processes, `Claude ${description}`, (chunk) => {
      tail = (tail + chunk).slice(-STDERR_CAPTURE_LIMIT);
      this.recentStderr.set(description, tail);
    }, threadId, (signal) => threadId === undefined ? Promise.resolve() : this.canonicalEventPublisher.waitForCapacity(threadId, signal), resources);
  }

  private resolveClaudeExecutable(): Promise<string> {
    return resolveClaudeExecutable(this.configuration.cliPath, this.host.environment.snapshot(), this.host.runtime.platform);
  }

  private startClaudeSdkQuery(
    sessionId: string,
    queue: ReturnType<typeof createPromptQueue>,
    options: ClaudeSdkQueryOptions,
    browser: ClaudeSpawnBrowserAccess,
  ): Query {
    try {
      return sdkQuery({ prompt: queue.iterable, options });
    } catch (error) {
      this.releaseFailedClaudeBrowserGrant(sessionId, browser);
      throw error;
    }
  }

  private releaseFailedClaudeBrowserGrant(
    sessionId: string,
    browser: ClaudeSpawnBrowserAccess,
  ): void {
    if (browser.grant)
      this.host.browser.release(browser.grant.leaseId);
    if (browser.pending?.stage)
      this.host.browser.release(browser.pending.stage.leaseId);
    this.pendingBrowserAccess.delete(sessionId);
  }

  private releaseStagedClaudeBrowserAccess(
    sessionId: string,
    browser: ClaudeSpawnBrowserAccess,
  ): void {
    if (browser.pending?.grant && browser.pending.stage) {
      this.host.browser.release(browser.pending.stage.leaseId);
    }
    this.pendingBrowserAccess.delete(sessionId);
  }

  private createClaudeSessionState(
    args: SpawnArgs,
    staged: PendingSpawnTurn,
    queue: ReturnType<typeof createPromptQueue>,
    query: Query,
    browser: ClaudeSpawnBrowserAccess,
  ): ClaudeSessionState {
    const routing = this.getCanonicalRoutings().get(staged.turnExecutionId);
    if (!routing) throw new Error("Claude spawn execution routing is missing");
    return {
      sessionId: args.sessionId,
      cwd: args.cwd,
      query,
      spawnRouting: routing,
      executionRouting: routing,
      pushMessage: queue.push,
      pushAndAwaitRead: queue.pushAndAwaitRead,
      closeQueue: queue.close,
      model: staged.resolvedModel,
      contextProbe: 0,
      flags: staged.flags,
      permissionMode: args.permissionMode,
      planTurn: staged.planTurn,
      planCaptured: false,
      planWrites: new Map(),
      // The CLI writes plans to the config home unless plansDirectory points into the project; track both roots.
      planRoots: [
        NodePath.join(args.cwd, ".claude", "plans"),
        NodePath.resolve(args.env.CLAUDE_CONFIG_DIR || NodePath.join(NodeOS.homedir(), ".claude"), "plans"),
      ],
      orchestrationMode: staged.orchestrationMode,
      pendingToolUses: new Set<string>(),
      backgroundTools: new Map<string, HeldBackgroundCall>(),
      workspaceId: browser.scope?.workspaceId ?? "unknown-workspace",
      browserPermissionCapability:
        browser.scope?.permissionCapability ?? "interact",
      ...(browser.grant && {
        browserLease: {
          leaseId: browser.grant.leaseId,
          credentialId: browser.grant.credentialId,
          expiresAt: browser.grant.expiresAt,
        },
      }),
    };
  }

  private startClaudeStagedTurn(
    sessionId: string,
    query: Query,
    staged: PendingSpawnTurn,
    queue: ReturnType<typeof createPromptQueue>,
    backgroundTools: Map<string, HeldBackgroundCall>,
    resource: NonNullable<ClaudeSessionState["queryResource"]>,
  ): void {
    const routing = this.getCanonicalRoutings().get(staged.turnExecutionId);
    if (!routing)
      throw new Error(
        `Claude canonical routing missing for execution ${staged.turnExecutionId}`,
      );
    this.startStreamLoop(
      sessionId,
      query,
      routing,
      queue.setOnPromptConsumed,
      staged.resume,
      backgroundTools,
      resource,
    );
    queue.push(staged.prompt, routing.executionId);
  }

  /** Starts one lazy SDK query with process ownership captured by its spawn callback. */
  async spawn(args: SpawnArgs): Promise<SpawnResult<ClaudeSessionState>> {
    const { sessionId, cwd } = args;
    const staged = this.takePendingClaudeSpawn(sessionId);
    const browser = this.issueClaudeBrowserGrant(sessionId);
    const options = this.createClaudeSpawnOptions(
      staged,
      browser.grant,
      this.createClaudeStderrCapture(sessionId),
    );
    const queue = createPromptQueue();
    logger.info("Starting query()", {
      sessionId,
      resume: staged.resume,
      resumeId: staged.resumeId,
      cwd,
    });
    // Without it, some startup failures end on stderr alone and reach us with no
    // startup_failure_reason to classify them by.
    options.env = { ...args.env, CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1" };
    const parentScope = this.host.effect.claudeLifecycle?.scope;
    const scope = await this.effectRunner.run(parentScope ? Scope.fork(parentScope) : Scope.make());
    let query: Query;
    let ownedProcess: ClaudeOwnedProcess;
    let queryResource: NonNullable<ClaudeSessionState["queryResource"]>;
    try {
      const result = await this.effectRunner.run(Effect.gen({ self: this }, function* () {
        const process = yield* acquireClaudeProcess((resources) => this.createOwnedClaudeProcess(resources, sessionId, args.threadId));
        options.spawnClaudeCodeProcess = process.spawn;
        const resource = yield* acquireClaudeQuery(() => this.startClaudeSdkQuery(sessionId, queue, options, browser), queue.close);
        return { resource, process };
      }).pipe(Effect.provideService(Scope.Scope, scope), Effect.result));
      if (Result.isFailure(result)) throw result.failure.cause;
      query = result.success.resource.query;
      queryResource = { scope, close: result.success.resource.close };
      ownedProcess = result.success.process;
    } catch (error) {
      await this.effectRunner.run(Scope.close(scope, Exit.void));
      await this.host.mcode.close(sessionId);
      throw error;
    }
    this.releaseStagedClaudeBrowserAccess(sessionId, browser);

    const state = this.createClaudeSessionState(
      args,
      staged,
      queue,
      query,
      browser,
    );
    state.ownedProcess = ownedProcess;
    state.queryResource = queryResource;
    this.startClaudeStagedTurn(sessionId, query, staged, queue, state.backgroundTools, queryResource);
    this.probeContextWindow(state);
    return { state, pids: [] };
  }

  /**
   * Eviction guard: a session is busy while its stream has a live turn, while a
   * tool_use awaits its result, or while a permission request is pending.
   */
  isBusy(state: ClaudeSessionState): boolean {
    if (state.pendingToolUses.size > 0) {
      logger.debug("Skipping eviction: pending tool calls", {
        sessionId: state.sessionId,
        pending: state.pendingToolUses.size,
        background: state.backgroundTools.size,
      });
      return true;
    }
    const stream = this.streamStates.get(state.query);
    if (stream && stream.endedTurnExecutionId !== stream.currentTurnExecutionId) {
      return true;
    }
    const tid = state.sessionId.startsWith("mcode-")
      ? state.sessionId.slice(6)
      : state.sessionId;
    return [...this.pendingPermissions.values()].some(
      (p) => p.threadId === tid,
    );
  }

  /** Graceful protocol interrupt: close the prompt queue so the SDK iterator ends. */
  interrupt(state: ClaudeSessionState): void {
    state.ownedProcess?.releaseOutput();
    this.outputReleases.get(state.query)?.abort();
    state.closeQueue();
  }

  /** Releases held output before teardown waits for the SDK to finish. */
  prepareClose(state: ClaudeSessionState): void {
    state.ownedProcess?.releaseOutput();
    this.outputReleases.get(state.query)?.abort();
  }

  /** Provider teardown: close the SDK query handle. */
  async close(state: ClaudeSessionState): Promise<void> {
    const results = await Promise.allSettled([
      Promise.resolve().then(() => { if (state.browserLease) this.host.browser.release(state.browserLease.leaseId); }),
      Promise.resolve().then(() => this.host.mcode.close(state.sessionId)),
      Promise.resolve().then(() => state.queryResource ? state.queryResource.close() : state.query.close()),
      Promise.resolve().then(() => state.ownedProcess?.retire()),
    ]);
    const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, "Claude session cleanup failed");
    // The stream closes its scope after draining the SDK tail and accepted saves.
    // Native teardown must start first, including when the stream itself requested retirement.
  }

  /**
   * A pooled session must be discarded before reuse when its spawn-fixed
   * parameters changed. The access setting gates bypass and browser grants; plan mode
   * switches on the live query. `doSendMessage` detects the same
   * mismatch and tears the session down explicitly (with `suppressEnded`)
   * before reaching `acquire`; this is the runtime-side backstop.
   */
  isStale(
    state: ClaudeSessionState,
    args: { cwd: string; permissionMode: string },
  ): boolean {
    return state.permissionMode !== args.permissionMode;
  }

  /** Runs the SDK transport loop while the provider owns session finalization. */
  private startStreamLoop(
    sessionId: string,
    q: Query,
    routing: ClaudeCanonicalEventRouting,
    onConsumed: (handler: (turnExecutionId?: string) => void) => void,
    isResuming: boolean,
    backgroundTools: Map<string, HeldBackgroundCall>,
    resource: NonNullable<ClaudeSessionState["queryResource"]>,
  ): void {
    const state = this.createClaudeStreamState(sessionId, routing, isResuming, backgroundTools);
    this.streamStates.set(q, state);
    onConsumed((executionId) => {
      if (executionId && executionId !== state.currentTurnExecutionId)
        state.pendingPromptExecutionIds.push(executionId);
    });
    const program = this.consumeClaudeStream(sessionId, q, state)
      .pipe(Effect.onInterrupt(() => Effect.sync(resource.close)),
        Effect.ensuring(Effect.promise(async () => {
          state.subagentApprovalOrigins.clear();
          try {
            await this.finalizeClaudeStream(sessionId, q, state);
          } finally {
            await this.canonicalEventPublisher.flushForExecution(state.currentRouting);
          }
        })),
        Effect.ensuring(Scope.close(resource.scope, Exit.void)));
    const task = this.effectRunner.run(Effect.gen(function* () {
      const fiber = yield* Effect.forkIn(program, resource.scope, { startImmediately: true });
      yield* Fiber.join(fiber).pipe(Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.failCause(cause)));
    }))
      .finally(() => { this.streamTasks.delete(task); });
    this.streamTasks.add(task);
    void task.catch((error: unknown) => {
      logger.error("Claude stream finalization failed", {
        executionId: state.currentTurnExecutionId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private createClaudeStreamState(
    sessionId: string,
    routing: ClaudeCanonicalEventRouting,
    isResuming: boolean,
    backgroundTools: Map<string, HeldBackgroundCall>,
  ): ClaudeStreamLoopState {
    const threadId = sessionId.startsWith("mcode-")
      ? sessionId.slice(6)
      : sessionId;
    const state: Omit<ClaudeStreamLoopState, "mapper"> = {
      threadId,
      subagentApprovalOrigins: new Map(),
      currentTurnExecutionId: routing.executionId,
      currentRouting: routing,
      pendingPromptExecutionIds: [],
      sessionInitialized: false,
      awaitingResume: isResuming,
      resumedTurnStarted: false,
      suppressEnded: false,
      discardingProviderTurn: false,
      steersAwaitingTurn: new Map(),
      absorbedSteeredSegmentEnd: false,
    };
    return Object.assign(state, { mapper: new ClaudeEventMapper(
      sessionId,
      threadId,
      this.createClaudeMapperCallbacks(sessionId, threadId, state),
      backgroundTools,
    ) });
  }

  private createClaudeMapperCallbacks(
    sessionId: string,
    threadId: string,
    state: Omit<ClaudeStreamLoopState, "mapper">,
  ): ClaudeEventMapperCallbacks {
    return {
      emit: (event, evidence) =>
        this.publishTurnEvent(
          state.currentRouting,
          sessionId,
          event,
          evidence,
        ),
      getSession: () => this.runtime.get(sessionId),
      captureSdkSessionId: (id) =>
        this.captureClaudeSdkSessionId(sessionId, id),
      observeNativeGoalCommands: (commands, version) =>
        this.observeNativeGoalCommands(sessionId, commands, version),
      applyNativeGoalCommandResult: (result) =>
        this.applyNativeGoalCommandResult(sessionId, result),
      invalidateSdkSession: () => this.sdkSessionIds.delete(sessionId),
      markSessionPoisoned: () => {
        const current = this.runtime.get(sessionId);
        if (current) current.poisoned = true;
      },
      updateUsage: (metrics) => this.updateClaudeUsage(metrics),
      invalidateUsage: () => this.usageSource.invalidate(),
      // Accepted result mapping drains before callback teardown can release its optional lookup.
      resolveBillingMode: () => this.resolveBillingMode(this.effectRunner),
      isSessionStartHookSuppressed: () =>
        this.suppressSessionStartHooks.has(threadId),
      clearSessionStartHookSuppression: () =>
        this.suppressSessionStartHooks.delete(threadId),
      liveExecutionId: () => state.endedTurnExecutionId === state.currentTurnExecutionId
        ? undefined : state.currentTurnExecutionId,
      settleBackgroundTool: (settlement) => this.settleEndedTurnBackgroundTool({ providerId: this.id, threadId, ...settlement }),
    };
  }

  /** The launching turn's event route is retired, so its late result goes through the host. */
  private settleEndedTurnBackgroundTool(settlement: ProviderBackgroundToolSettlement): Promise<void> {
    return this.host.turns.settleBackgroundTool(settlement).catch((error: unknown) => {
      // Startup recovery stops the call if this settlement never lands.
      logger.error("Claude background tool settlement failed", {
        executionId: settlement.executionId,
        toolCallId: settlement.toolCallId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private consumeClaudeStream(
    sessionId: string,
    q: Query,
    state: ClaudeStreamLoopState,
  ): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const release = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        (controller) => Effect.sync(() => {
          controller.abort();
          this.outputReleases.delete(q);
        }),
      );
      this.outputReleases.set(q, release);
      const iterator = q[Symbol.asyncIterator]();
      while (true) {
        const next = yield* Effect.tryPromise({ try: () => iterator.next(), catch: (cause) => new ClaudeQueryFailed({ cause }) });
        if (next.done) break;
        const current = this.runtime.get(sessionId);
        if (this.suppressEndedQueries.has(q) || this.isSupersededClaudeStream(current, q)) break;
        // A message already read owns its mapped output until its saves finish.
        const keepReading = yield* Effect.tryPromise({ try: () => this.handleClaudeStreamMessage(sessionId, state, next.value as Record<string, unknown>),
          catch: (cause) => new ClaudeQueryFailed({ cause }) }).pipe(Effect.uninterruptible);
        if (!keepReading) break;
        if (this.host.processes.acknowledgeOutput) {
          yield* Effect.promise(async () => {
            await this.host.processes.acknowledgeOutput?.(state.threadId,
              () => this.canonicalEventPublisher.flushForExecution(state.currentRouting));
          });
        }
        yield* Effect.promise(() => this.canonicalEventPublisher.waitForCapacity(state.threadId, release.signal));
      }
      yield* Effect.tryPromise({ try: async () => { await iterator.return?.(); }, catch: (cause) => new ClaudeQueryFailed({ cause }) });
    }).pipe(Effect.scoped, Effect.catch((error) => Effect.sync(() => this.publishClaudeStreamError(sessionId, q, state, error.cause))));
  }

  private async runClaudeControl<A>(state: ClaudeSessionState, request: () => Promise<A>): Promise<A> {
    const program = Effect.tryPromise({ try: request, catch: (cause) => new ClaudeControlFailed({ cause }) });
    const result = await this.effectRunner.run(Effect.gen(function* () {
      if (!state.queryResource) return yield* program.pipe(Effect.result);
      const fiber = yield* Effect.forkIn(program.pipe(Effect.result), state.queryResource.scope, { startImmediately: true });
      return yield* Fiber.join(fiber);
    }));
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  }

  /** Routes one SDK message to its turn; returns false when the stream must stop. */
  private async handleClaudeStreamMessage(
    sessionId: string,
    state: ClaudeStreamLoopState,
    message: Record<string, unknown>,
  ): Promise<boolean> {
    try {
      diag.emit("claude.stream", { th: state.threadId }, () => summarizeClaudeStreamMessage(message));
      if (!state.sessionInitialized && message.type !== "result") {
        state.sessionInitialized = true;
        this.emit(`_resumeOk:${sessionId}`);
      }
      state.mapper.captureSessionIdentity(message, state.sessionInitialized);
      this.trackClaudeApprovalTask(state, message);
      rememberProviderTurnNotice(state, message);
      state.mapper.observeBackgroundLevel(message);
      state.mapper.settleBackgroundTask(message);
      if (await this.skipUnownedClaudeOutput(sessionId, state, message)) return true;
      if (isUnpromptedResultWithoutReply(message)) return true;
      const isResumeFailure = this.isFailedClaudeResume(message, state.sessionInitialized);
      await this.startClaudeResume(sessionId, state, message, isResumeFailure);
      if (isResumeFailure) {
        this.handleFailedClaudeResume(sessionId, state);
        return false;
      }
      if (idlesWithUnansweredSteer(state, message)) {
        await this.endClaudeTurn(sessionId, state);
        return true;
      }
      if (absorbsSteeredSegmentEnd(state, message)) {
        diag.emit("claude.turn", { th: state.threadId }, () => ({
          step: "segment-absorbed",
          terminalReason: typeof message.terminal_reason === "string" ? message.terminal_reason : undefined,
          steers: [...state.steersAwaitingTurn.keys()],
        }));
        state.mapper.closeAbortedSegment(message);
        return true;
      }
      const outcome = await state.mapper.map(message);
      if (outcome !== "none") await this.endClaudeTurn(sessionId, state);
      return true;
    } finally {
      this.flushNativeBackgroundChange(state);
    }
  }

  /** Reports native work independently of turn work. */
  backgroundTasks(state: ClaudeSessionState): readonly NativeBackgroundTask[] {
    return this.streamStates.get(state.query)?.mapper.backgroundTasks() ?? [];
  }

  private flushNativeBackgroundChange(state: ClaudeStreamLoopState): void {
    state.mapper.flushBackgroundChange(() => this.host.occupancy.nativeChanged({ providerId: this.id, threadId: state.threadId }));
  }

  private trackClaudeApprovalTask(state: ClaudeStreamLoopState, message: Record<string, unknown>): void {
    if (message.type !== "system" || typeof message.task_id !== "string") return;
    if (message.subtype === "task_notification") {
      state.subagentApprovalOrigins.delete(message.task_id);
      return;
    }
    if (message.subtype !== "task_started" || message.task_type !== "local_agent") return;
    const description = typeof message.description === "string" ? message.description.trim() : "";
    const origin: Extract<ApprovalRequestBody["origin"], { kind: "subagent" }> = {
      kind: "subagent",
      label: (description || "Subagent").slice(0, 200),
      ...(typeof message.tool_use_id === "string" ? { parentToolCallId: message.tool_use_id } : {}),
    };
    state.subagentApprovalOrigins.set(message.task_id, origin);
    this.updateClaudeApprovalOrigins(state.currentRouting.threadId, message.task_id, origin);
  }

  private updateClaudeApprovalOrigins(threadId: string, agentID: string, origin: ApprovalRequestBody["origin"]): void {
    for (const [requestId, pending] of this.pendingPermissions) {
      if (pending.threadId !== threadId || pending.agentID !== agentID) continue;
      pending.body = { ...pending.body, origin };
      this.emit("approval_request", { requestId, threadId, body: pending.body } satisfies ApprovalRequestEnvelope);
    }
  }

  /**
   * Ends the execution at its SDK result. The warm session can outlive the turn
   * by many minutes, and the server only releases the thread on `ended`.
   */
  private async endClaudeTurn(sessionId: string, state: ClaudeStreamLoopState): Promise<void> {
    const threadId = sessionId.startsWith("mcode-") ? sessionId.slice(6) : sessionId;
    this.publishTurnEvent(state.currentRouting, sessionId, {
      type: AgentEventType.Ended,
      threadId,
      turnExecutionId: state.currentTurnExecutionId,
    } satisfies AgentEvent);
    state.endedTurnExecutionId = state.currentTurnExecutionId;
    releaseUnconfirmedSteers(state);
    state.absorbedSteeredSegmentEnd = false;
    await this.waitForCanonicalExecution(state.currentRouting);
    state.awaitingResume = true;
    state.resumedTurnStarted = false;
    // Not awaited: a slow disk write must not hold up the next stream message.
    void this.applyPendingSessionTitle(sessionId);
  }

  /**
   * Claude can start a turn by itself, for example after a background task
   * finishes. No execution owns that output until the host admits a turn for
   * it, so it is either routed to a newly opened turn or dropped here.
   * Returns true when the message must not reach the mapper.
   */
  private async skipUnownedClaudeOutput(
    sessionId: string,
    state: ClaudeStreamLoopState,
    message: Record<string, unknown>,
  ): Promise<boolean> {
    if (state.discardingProviderTurn && this.discardsDeclinedOutput(state, message)) return true;
    const unowned = state.endedTurnExecutionId === state.currentTurnExecutionId
      && state.pendingPromptExecutionIds.length === 0;
    if (!unowned) return false;
    if (!CLAUDE_REPLY_MESSAGE_TYPES.has(message.type)) return true;
    // A background subagent's steps are not a turn. Opening one for them would start a turn
    // nobody prompted, and a declined one discards the reply Claude starts after the task notification.
    if (state.mapper.isBackgroundTaskOutput(message)) return true;
    return !(await this.openProviderTurn(sessionId, state));
  }

  /** Drops a declined turn until its result, or until the SDK consumes the queued prompt of the user. */
  private discardsDeclinedOutput(state: ClaudeStreamLoopState, message: Record<string, unknown>): boolean {
    if (state.pendingPromptExecutionIds.length > 0 || message.type === "result") state.discardingProviderTurn = false;
    return state.pendingPromptExecutionIds.length === 0;
  }

  /** Asks the host to admit a self-started turn; returns true when the stream moved onto it. */
  private async openProviderTurn(sessionId: string, state: ClaudeStreamLoopState): Promise<boolean> {
    const threadId = sessionId.startsWith("mcode-") ? sessionId.slice(6) : sessionId;
    const notice = state.providerTurnNotice ?? "Claude continued without a prompt";
    state.providerTurnNotice = undefined;
    const opening = await this.host.turns.open({ threadId, notice })
      .catch((error: unknown): ProviderTurnOpening => {
        logger.warn("Claude self-started turn could not be opened", {
          sessionId, error: error instanceof Error ? error.message : String(error),
        });
        return { kind: "declined", reason: "unavailable" };
      });
    if (opening.kind === "declined") {
      logger.warn("Claude self-started turn declined; its output is dropped until its result", {
        sessionId, reason: opening.reason,
      });
      state.discardingProviderTurn = true;
      return false;
    }
    this.adoptProviderTurn(sessionId, state, opening.routing);
    return true;
  }

  /** Moves the stream onto a server-opened turn and announces its start. */
  private adoptProviderTurn(sessionId: string, state: ClaudeStreamLoopState, routing: ProviderTurnRouting): void {
    const adopted: ClaudeCanonicalEventRouting = { ...routing };
    this.getCanonicalRoutings().set(adopted.executionId, adopted);
    state.currentRouting = adopted;
    state.currentTurnExecutionId = adopted.executionId;
    const session = this.runtime.get(sessionId);
    if (session) session.executionRouting = adopted;
    state.awaitingResume = false;
    state.resumedTurnStarted = true;
    state.mapper.resetExecution();
    this.publishTurnEvent(adopted, sessionId, { type: AgentEventType.TurnStarted, threadId: adopted.threadId } satisfies AgentEvent);
  }

  private isFailedClaudeResume(
    message: Record<string, unknown>,
    initialized: boolean,
  ): boolean {
    return (
      !initialized &&
      message.type === "result" &&
      message.is_error === true &&
      Array.isArray(message.errors) &&
      message.errors.some(
        (error) =>
          typeof error === "string" && error.includes("No conversation found"),
      )
    );
  }

  private handleFailedClaudeResume(
    sessionId: string,
    state: ClaudeStreamLoopState,
  ): void {
    logger.warn("Resume failed: conversation not found", { sessionId });
    this.sdkSessionIds.delete(sessionId);
    this.emit(`_resumeFailed:${sessionId}`);
    state.suppressEnded = true;
  }

  private async startClaudeResume(
    sessionId: string,
    state: ClaudeStreamLoopState,
    message: Record<string, unknown>,
    isResumeFailure: boolean,
  ): Promise<void> {
    const hasQueuedPrompt = state.pendingPromptExecutionIds.length > 0;
    // A queued prompt's turn can open with system messages such as session hooks.
    if (
      !state.awaitingResume ||
      (message.type === "system" && !hasQueuedPrompt) ||
      (message.type === "result" && !hasQueuedPrompt && !isResumeFailure)
    )
      return;
    const executionId = state.pendingPromptExecutionIds.shift();
    if (executionId) {
      await this.advanceClaudeExecution(sessionId, state, executionId);
    } else if (state.resumedTurnStarted) return;
    state.resumedTurnStarted = true;
    const threadId = sessionId.startsWith("mcode-")
      ? sessionId.slice(6)
      : sessionId;
    this.publishTurnEvent(
      state.currentRouting,
      sessionId,
      { type: AgentEventType.TurnStarted, threadId } satisfies AgentEvent,
    );
  }

  private async advanceClaudeExecution(
    sessionId: string,
    state: ClaudeStreamLoopState,
    executionId: string,
  ): Promise<void> {
    state.providerTurnNotice = undefined;
    const nextRouting = this.getCanonicalRoutings().get(executionId);
    if (!nextRouting) throw new Error("Claude queued execution routing is missing");
    await this.waitForCanonicalExecution(state.currentRouting);
    state.currentRouting = nextRouting;
    const currentSession = this.runtime.get(sessionId);
    if (currentSession) currentSession.executionRouting = nextRouting;
    state.awaitingResume = false;
    state.currentTurnExecutionId = executionId;
    state.mapper.resetExecution();
  }

  private captureClaudeSdkSessionId(
    sessionId: string,
    sdkSessionId: string,
  ): boolean {
    if (sdkSessionId.trim().length === 0) return false;
    if (this.sdkSessionIds.has(sessionId)) return false;
    this.sdkSessionIds.set(sessionId, sdkSessionId);
    logger.info("Captured SDK session ID", { sessionId, sdkSessionId });
    return true;
  }

  private updateClaudeUsage(metrics: ClaudeUsageMetrics) {
    this.lastSessionCostUsd = metrics.costUsd;
    this.lastNumTurns = metrics.numTurns;
    this.lastDurationMs = metrics.durationMs;
    this.lastServiceTier = metrics.serviceTier;
    return {
      sessionCostUsd: this.lastSessionCostUsd,
      serviceTier: this.lastServiceTier,
      numTurns: this.lastNumTurns,
      durationMs: this.lastDurationMs,
    };
  }

  private publishClaudeStreamError(
    sessionId: string,
    q: Query,
    state: ClaudeStreamLoopState,
    error: unknown,
  ): void {
    const current = this.runtime.get(sessionId);
    if (this.suppressClaudeStreamError(current, q)) return;
    const message = error instanceof Error ? error.message : String(error);
    if (state.endedTurnExecutionId === state.currentTurnExecutionId) {
      // The turn already reported its outcome; the server no longer admits its events.
      logger.warn("SDK stream error after turn end", { sessionId, error: message });
      return;
    }
    const tail = this.recentStderr.get(sessionId)?.trim();
    const threadId = sessionId.startsWith("mcode-")
      ? sessionId.slice(6)
      : sessionId;
    logger.error("SDK stream error", {
      sessionId,
      error: message,
      ...(tail ? { stderr: tail } : {}),
    });
    this.publishTurnEvent(
      state.currentRouting,
      sessionId,
      {
        type: AgentEventType.Error,
        threadId,
        error: tail
          ? `${message}\n\nClaude Code stderr (tail):\n${tail}`
          : message,
        failure: state.mapper.classifyStreamFailure(error, Date.now()),
      } satisfies AgentEvent,
    );
  }

  private suppressClaudeStreamError(
    current: ClaudeSessionState | undefined,
    q: Query,
  ): boolean {
    return (
      current?.suppressEnded === true ||
      this.isSupersededClaudeStream(current, q)
    );
  }

  private isSupersededClaudeStream(
    current: ClaudeSessionState | undefined,
    q: Query,
  ): boolean {
    return current !== undefined && current.query !== q;
  }

  private async finalizeClaudeStream(
    sessionId: string,
    q: Query,
    state: ClaudeStreamLoopState,
  ): Promise<void> {
    this.recentStderr.delete(sessionId);
    // Stop, discard, shutdown and close all end the stream, and the SDK process takes its background calls with it.
    const stopped = state.mapper.settleAllBackgroundTools();
    if (stopped.commandIds.length > 0) this.host.turns.recordStoppedBackgroundCommands?.(state.threadId, stopped.commandIds);
    this.flushNativeBackgroundChange(state);
    releaseUnconfirmedSteers(state);
    const suppressedQuery = this.suppressEndedQueries.delete(q);
    const current = this.runtime.get(sessionId);
    const superseded = this.isSupersededClaudeStream(current, q);
    const threadId = sessionId.startsWith("mcode-")
      ? sessionId.slice(6)
      : sessionId;
    if (current?.query === q) {
      // Retirement outlives this stream's scope, which closes when finalization returns.
      this.ioRunner.start(Effect.tryPromise({ try: () => this.runtime.stop(sessionId),
        catch: (cause) => new ClaudeControlFailed({ cause }) }).pipe(Effect.catch((failure) => Effect.sync(() => {
        logger.error("Claude stream retirement failed", { sessionId, error: String(failure.cause) });
      }))));
      this.suppressSessionStartHooks.delete(threadId);
    }
    logger.info("Session stream ended", { sessionId });
    diag.emit("claude.turn", { th: state.threadId }, () => ({
      step: "stream-ended",
      cause: state.suppressEnded || suppressedQuery || current?.suppressEnded ? "discarded" : "ended",
    }));
    this.emit(`_streamDone:${sessionId}`);
    await Promise.all(stopped.settlements);
    if (
      !this.canEmitClaudeEnded(state, suppressedQuery, superseded, current, q)
    )
      return;
    this.publishTurnEvent(
      state.currentRouting,
      sessionId,
      {
        type: AgentEventType.Ended,
        threadId,
        turnExecutionId: state.currentTurnExecutionId,
        reason: "provider_lost",
      } satisfies AgentEvent,
    );
    await this.waitForCanonicalExecution(state.currentRouting);
  }

  private canEmitClaudeEnded(
    state: ClaudeStreamLoopState,
    suppressedQuery: boolean,
    superseded: boolean,
    current: ClaudeSessionState | undefined,
    q: Query,
  ): boolean {
    return (
      !state.suppressEnded &&
      state.endedTurnExecutionId !== state.currentTurnExecutionId &&
      !suppressedQuery &&
      !superseded &&
      !current?.suppressEnded &&
      (!current || current.query === q)
    );
  }
  private rememberCanonicalRouting(
    req: TurnRequest<"claude">,
  ): ClaudeCanonicalEventRouting {
    const routing = {
      threadId: req.threadId,
      turnId: req.turnId,
      executionId: req.turnExecutionId,
      deliveryAttempt: req.deliveryAttempt ?? 1,
    };
    this.getCanonicalRoutings().set(routing.executionId, routing);
    return routing;
  }

  private publishTurnEvent(
    routing: ClaudeCanonicalEventRouting,
    sessionId: string,
    event: AgentEvent,
    evidence?: ClaudeEventEvidence,
  ): void {
    this.drainApprovalsAtTurnEnd(routing, event);
    const runtimeEvent = providerRuntimeEvent({
      ...event,
      turnExecutionId: routing.executionId,
    });
    if (evidence) runtimeEvent.parentEvidence = evidence.parent.kind === "native"
      ? { kind: "native", identity: { providerId: this.id, scope: "parentItem", value: evidence.parent.id, provenance: "native" } }
      : evidence.parent;
    this.canonicalEventPublisher.publish(
      routing,
      runtimeEvent,
      [...this.claudeSessionIdentities(sessionId), ...(evidence?.sourceIdentities ?? [])],
      evidence?.nativeEventId,
    );
  }

  private drainApprovalsAtTurnEnd(routing: ClaudeCanonicalEventRouting, event: AgentEvent): void {
    if (event.type === "turnComplete" || event.type === "ended" || event.type === "error") {
      for (const [requestId, pending] of this.pendingPermissions) {
        if (pending.routing?.executionId !== routing.executionId) continue;
        this.pendingPermissions.delete(requestId);
        pending.resolve("cancelled");
        this.publishApprovalDecision(requestId, pending, { status: "cancelled", reason: pending.unanswerable ? "unanswerable" : "turn_ended" });
      }
    }
  }

  /** Mirror a title to the known native Claude session, loaded or not. */
  setSessionTitle(target: { sessionId: string; nativeSessionId: string | null; cwd: string }, title: string): Effect.Effect<void> {
    return Effect.promise(async () => {
    const { sessionId } = target;
    // renameSession edits the session file on disk, so an evicted or never-resumed runtime does not block it.
    const sdkSessionId = this.sdkSessionIds.get(sessionId) ?? target.nativeSessionId;
    if (!sdkSessionId) return;
    const live = this.runtime.get(sessionId);
    const dir = live?.cwd ?? target.cwd;
    try {
      await renameSession(sdkSessionId, title, { dir });
      this.pendingSessionTitles.delete(sessionId);
    } catch (error) {
      logger.warn("Claude session title update failed", { sessionId, error: String(error) });
      // The SDK writes the session file after the first turn starts, so a title generated before
      // that is rejected. Keep it and apply it when the turn ends.
      if (live) this.pendingSessionTitles.set(sessionId, { title, dir, sdkSessionId });
    }
    });
  }

  /** Retries a title the SDK rejected earlier; failure is logged, never thrown. */
  private async applyPendingSessionTitle(sessionId: string): Promise<void> {
    const pending = this.pendingSessionTitles.get(sessionId);
    if (!pending) return;
    this.pendingSessionTitles.delete(sessionId);
    try {
      await renameSession(pending.sdkSessionId, pending.title, { dir: pending.dir });
    } catch (error) {
      logger.warn("Claude session title update failed at turn end", { sessionId, error: String(error) });
    }
  }

  private claudeSessionIdentities(sessionId: string): ProviderIdentity[] {
    const nativeSessionId = this.sdkSessionIds.get(sessionId);
    if (!nativeSessionId) return [];
    return [
      {
        providerId: this.id,
        scope: "session",
        value: nativeSessionId,
        provenance: "native",
      },
    ];
  }

  private async waitForCanonicalExecution(routing: ClaudeCanonicalEventRouting): Promise<void> {
    try {
      await this.canonicalEventPublisher.waitForExecution(routing);
    } catch (error: unknown) {
      await this.ioRunner.run(this.reportCanonicalDeliveryFailure(routing, error));
    } finally {
      if (this.getCanonicalRoutings().get(routing.executionId) === routing) this.getCanonicalRoutings().delete(routing.executionId);
    }
  }

  private reportCanonicalDeliveryFailure(
    routing: ClaudeCanonicalEventRouting,
    error: unknown,
  ): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      if (this.reportedCanonicalDeliveryFailures.has(routing)) return;
      this.reportedCanonicalDeliveryFailures.add(routing);
      const deliveryError = error instanceof Error ? error : new Error(String(error));
      logger.error("Claude canonical event delivery failed", {
        executionId: routing.executionId,
        error: deliveryError.message,
      });
      yield* Effect.tryPromise({
        try: async () => { await this.canonicalTurnDeliveryFailureHandler?.(routing, deliveryError); },
        catch: (cause) => new ClaudeControlFailed({ cause }),
      }).pipe(Effect.catch(({ cause: handlerError }) => Effect.sync(() => {
        logger.error("Claude canonical failure handler failed", {
          executionId: routing.executionId,
          error: handlerError instanceof Error ? handlerError.message : String(handlerError),
        });
      })));
    });
  }

  private async runClaudeIo<A>(read: (signal: AbortSignal) => Promise<A>, session?: ClaudeSessionState): Promise<A> {
    const scope = session?.queryResource?.scope ?? this.callbackScope;
    const result = await this.effectRunner.run(Effect.withFiber((fiber) => {
      Fiber.runIn(fiber, scope);
      return Effect.tryPromise({ try: read, catch: (cause) => new ClaudeQueryFailed({ cause }) }).pipe(Effect.result);
    }));
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  }

  private getCanonicalRoutings(): Map<string, ClaudeCanonicalEventRouting> {
    this.canonicalRoutings ??= new Map<string, ClaudeCanonicalEventRouting>();
    return this.canonicalRoutings;
  }

  /** Build a multimodal SDKUserMessage from text and attachments. */
  private async buildMultimodalMessage(
    content: ClaudeTextContent,
    attachments: AttachmentMeta[],
    sessionId: string,
    signal: AbortSignal,
  ): Promise<SDKUserMessage> {
    const contentBlocks: Array<Record<string, unknown>> = [];

    for (const att of attachments) {
      if (isVirtualBrowserContextAttachment(att.mimeType)) continue;
      try {
        const data = await NodeFSPromises.readFile(att.sourcePath, { signal });

        if (att.mimeType.startsWith("image/")) {
          contentBlocks.push({
            type: "image",
            source: {
              type: "base64",
              media_type: att.mimeType,
              data: data.toString("base64"),
            },
          });
        } else if (att.mimeType === "application/pdf") {
          contentBlocks.push({
            type: "document",
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: data.toString("base64"),
            },
          });
        } else if (att.mimeType === "text/plain") {
          contentBlocks.push({
            type: "document",
            source: {
              type: "text",
              media_type: "text/plain",
              data: data.toString("utf-8"),
            },
          });
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        logger.error("Failed to read attachment", {
          id: att.id,
          path: att.sourcePath,
          error: errMsg,
        });
        contentBlocks.push({
          type: "text",
          text: `[Attachment failed to load: ${att.name} - ${errMsg}]`,
        });
      }
    }

    if (typeof content !== "string") {
      contentBlocks.push(...content);
    } else if (content.trim().length > 0) {
      contentBlocks.push({ type: "text", text: content });
    }

    return toUserMessage(contentBlocks as unknown as SDKUserMessage["message"]["content"], sessionId);
  }

  /** Return whether native Claude Code `/goal` has been proven for this session. */
  hasNativeGoalCommand(sessionId: string): boolean {
    return this.nativeGoalSupportBySession.get(sessionId) === "supported";
  }

  /** Records Claude Code slash-command availability observed from `system/init`. */
  observeNativeGoalCommands(
    sessionId: string,
    slashCommands: readonly unknown[],
    claudeCodeVersion?: unknown,
  ): void {
    const supported = slashCommands.includes("goal");
    this.nativeGoalSupportBySession.set(
      sessionId,
      supported ? "supported" : "unsupported",
    );
    logger.debug("Claude native goal support observed", {
      sessionId,
      supported,
      claudeCodeVersion,
    });
  }

  /** Mark the native `/goal` command unavailable after Claude reports it disabled. */
  private markNativeGoalUnavailable(sessionId: string): void {
    this.nativeGoalSupportBySession.set(sessionId, "unsupported");
    this.nativeGoalsBySession.delete(sessionId);
  }

  /** Install a local mirror for a native Claude Code goal command already dispatched. */
  setNativeGoalMirror(sessionId: string, condition: string): GoalState {
    const now = Date.now();
    const existing = this.nativeGoalsBySession.get(sessionId);
    const entry: ClaudeGoalEntry = {
      objective: condition,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.nativeGoalsBySession.set(sessionId, entry);
    return this.toGoalState(sessionId, entry);
  }

  /** Clear the local mirror for a native Claude Code goal command. */
  clearNativeGoalMirror(sessionId: string): boolean {
    return this.nativeGoalsBySession.delete(sessionId);
  }

  /** Apply a fail-closed native `/goal` parse result to the in-memory mirror. */
  private applyNativeGoalCommandResult(
    sessionId: string,
    result: NonNullable<ReturnType<typeof parseClaudeGoalCommandResult>>,
  ): void {
    if (result.kind === "unavailable") {
      this.markNativeGoalUnavailable(sessionId);
      this.emit(`_nativeGoalCommandResult:${sessionId}`, result);
      return;
    }
    if (result.kind === "active") {
      this.setNativeGoalMirror(sessionId, result.objective);
      this.emit(`_nativeGoalCommandResult:${sessionId}`, result);
      return;
    }
    if (result.kind === "cleared" || result.kind === "empty") {
      this.nativeGoalsBySession.delete(sessionId);
    }
    this.emit(`_nativeGoalCommandResult:${sessionId}`, result);
  }

  /** Dispatch a native `/goal` command into an idle Claude session and wait for its proven command result. */
  runNativeGoalCommand(
    sessionId: string,
    command: "/goal" | "/goal off",
    timeoutMs = 20_000,
  ): Effect.Effect<NonNullable<
    ReturnType<typeof parseClaudeGoalCommandResult>
  > | null, ProviderOperationFailed> {
    return Effect.suspend(() => {
      const entry = this.runtime.get(sessionId);
      if (
        !entry ||
        this.nativeGoalSupportBySession.get(sessionId) !== "supported" ||
        this.isBusy(entry)
      ) {
        return Effect.succeed(null);
      }

      const eventName = `_nativeGoalCommandResult:${sessionId}`;
      const current = this.runtime.get(sessionId);
      if (!current || current !== entry || this.isBusy(current)) {
        return Effect.succeed(null);
      }
      return Effect.acquireUseRelease(Effect.sync(() => this.startClaudeWait(Effect.callback<NonNullable<
        ReturnType<typeof parseClaudeGoalCommandResult>
      > | null>((resume) => {
        const onResult = (
          result: NonNullable<ReturnType<typeof parseClaudeGoalCommandResult>>,
        ) => resume(Effect.succeed(result));
        this.once(eventName, onResult);
        return Effect.sync(() => { this.removeListener(eventName, onResult); });
      }).pipe(Effect.timeoutOrElse({ duration: timeoutMs, orElse: () => Effect.succeed(null) })), () => null, entry)),
        (wait) => Effect.gen({ self: this }, function* () {
          yield* Effect.try({ try: () => entry.pushMessage(toUserMessage(command, sessionId)),
            catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "runNativeGoalCommand" }) });
          return yield* Effect.tryPromise({ try: () => wait.promise,
            catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "runNativeGoalCommand" }) });
        }), (wait) => Effect.sync(wait.dispose));
    });
  }

  /**
   * Install a Claude-wrapper goal. Claude can enforce a stop gate, but native
   * `/goal` sessions keep their own mirror and bypass this Stop hook state.
   */
  setGoal(sessionId: string, condition: string): Effect.Effect<GoalState> {
    return Effect.sync(() => {
      const now = Date.now();
      const existing = this.goalsBySession.get(sessionId);
      const entry: ClaudeGoalEntry = {
        objective: condition,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      this.goalsBySession.set(sessionId, entry);
      return this.toGoalState(sessionId, entry);
    });
  }

  /** Remove an active Claude-wrapper goal. */
  clearGoal(sessionId: string): Effect.Effect<boolean> {
    return Effect.sync(() => this.goalsBySession.delete(sessionId));
  }

  /** Return the active Claude-wrapper goal state for a session, or undefined. */
  getGoal(sessionId: string): Effect.Effect<GoalState | undefined> {
    return Effect.sync(() => {
      const entry =
        this.nativeGoalsBySession.get(sessionId) ??
        this.goalsBySession.get(sessionId);
      return entry ? this.toGoalState(sessionId, entry) : undefined;
    });
  }

  /** Return non-authoritative Claude-wrapper goal lookup metadata. */
  getGoalLookup(sessionId: string): Effect.Effect<GoalLookupResult> {
    return Effect.sync(() => {
      const nativeGoal = this.nativeGoalsBySession.get(sessionId);
      if (nativeGoal) {
        return {
          goal: this.toGoalState(sessionId, nativeGoal),
          authoritative: false,
          source: "claude-cache",
        };
      }
      const goal = this.goalsBySession.get(sessionId);
      return {
        goal: goal ? this.toGoalState(sessionId, goal) : null,
        authoritative: false,
        source: "claude-wrapper",
        ...(goal ? {} : { reason: "missing" }),
      };
    });
  }

  /** Convert internal Claude goal metadata into the provider-neutral state. */
  private toGoalState(sessionId: string, entry: ClaudeGoalEntry): GoalState {
    const now = Date.now();
    return {
      threadId: sessionId.startsWith("mcode-") ? sessionId.slice(6) : sessionId,
      objective: entry.objective,
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: Math.max(0, Math.floor((now - entry.createdAt) / 1000)),
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      providerId: "claude",
      source: "claude",
      controls: {
        canInspect: true,
        canClear: true,
      },
    };
  }

  /**
   * Add a message to the running turn. `priority: "now"` makes Claude cut the current model
   * stream or tool round short and answer the message inside the same SDK query; the cut-short
   * segment's result is absorbed by {@link absorbsSteeredSegmentEnd} so the Mcode turn goes on.
   * Accepted means Claude named the message in a frame it streamed, so the model is answering it.
   * A read message the turn ends without answering is unknown: it may have reached the model.
   */
  steerTurn(input: TurnSteerInput): Effect.Effect<TurnSteerOutcome, ProviderOperationFailed> {
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      const session = this.runtime.get(input.sessionId);
      const stream = session ? this.streamStates.get(session.query) : undefined;
      const threadId = input.sessionId.replace(/^mcode-/, "");
      const finish = (outcome: TurnSteerOutcome): TurnSteerOutcome => {
        diag.emit("claude.turn", { th: threadId }, () => ({
          step: "steer-outcome", steer: input.steerId, outcome: outcome.outcome,
        }));
        return outcome;
      };
      if (!session || !stream) return finish(CLAUDE_STEER_TURN_GONE);
      const refusal = claudeSteerRefusal(stream, input.turnExecutionId);
      if (refusal) return finish(refusal);
      const steerId = input.steerId;
      if (!isSdkMessageUuid(steerId)) return finish({ outcome: "rejected", reason: "provider", detail: "Steer id is not a UUID." });
      const content = yield* Effect.tryPromise({ try: () => this.buildPromptText(input.message, session.cwd, session),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "steerTurn" }) }).pipe(Effect.result);
      if (Result.isFailure(content)) return finish({ outcome: "rejected", reason: "provider", detail: sideChannelErrorMessage(content.failure.cause) });
      const refusalAfterSkillLookup = this.runtime.get(input.sessionId) === session
        ? claudeSteerRefusal(stream, input.turnExecutionId)
        : CLAUDE_STEER_TURN_GONE;
      if (refusalAfterSkillLookup) return finish(refusalAfterSkillLookup);
      const answer = yield* Effect.acquireRelease(Effect.sync(() => this.startClaudeWait(Effect.callback<boolean>((resume) => {
        stream.steersAwaitingTurn.set(steerId, (value) => resume(Effect.succeed(value)));
        return Effect.sync(() => { stream.steersAwaitingTurn.delete(steerId); });
      }), () => false, session)), (wait) => Effect.sync(wait.dispose));
      const enqueue = yield* Effect.try({ try: () => session.pushAndAwaitRead({ ...toUserMessage(content.success, input.sessionId), priority: "now", uuid: steerId }),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "steerTurn" }) }).pipe(Effect.result);
      if (Result.isFailure(enqueue)) return finish({ outcome: "rejected", reason: "provider", detail: sideChannelErrorMessage(enqueue.failure.cause) });
      const queued = enqueue.success;
      diag.emit("claude.turn", { th: stream.threadId }, () => ({
        step: "steer-queued", steer: steerId, openTools: [...session.pendingToolUses],
      }));
      const wait = yield* Effect.acquireRelease(Effect.sync(() => this.startClaudeWait(awaitSteerAnswer(queued, answer.promise), () => {
        queued.withdraw();
        return CLAUDE_STEER_UNCONFIRMED;
      }, session)), (wait) => Effect.sync(() => { wait.dispose(); queued.withdraw(); }));
      return finish(yield* Effect.tryPromise({ try: () => wait.promise,
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "steerTurn" }) }));
    }));
  }

  /** A pooled query can stop its own task even after the launching turn ends. */
  stopBackgroundTask(sessionId: string, taskId: string): Effect.Effect<"stopped" | "not-running", ClaudeControlFailed> {
    return Effect.gen({ self: this }, function* () {
      const state = this.runtime.get(sessionId);
      if (!state || !this.streamStates.get(state.query)?.mapper.hasHeldBackgroundTask(taskId)) return "not-running";
      const program = Effect.tryPromise({ try: () => state.query.stopTask(taskId),
        catch: (cause) => new ClaudeControlFailed({ cause, provider: this.id, operation: "stopBackgroundTask" }) });
      if (state.queryResource) {
        yield* Effect.acquireUseRelease(
          Effect.forkIn(program, state.queryResource.scope, { startImmediately: true }),
          Fiber.join, Fiber.interrupt);
      } else yield* program;
      return "stopped";
    });
  }

  /** Abort a running session, or record a pending stop if the session hasn't been created yet. */
  stopSession(sessionId: string): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      // Normalize to the raw UUID that canUseTool stores as threadId.
      const tid = sessionId.startsWith("mcode-") ? sessionId.slice(6) : sessionId;
      const entry = this.runtime.get(sessionId);
      diag.emit("claude.turn", { th: tid }, () => ({
        step: "stop-requested", hadSession: entry !== undefined, openTools: entry ? [...entry.pendingToolUses] : [],
      }));
      // Reject all pending permission requests for this session and notify frontend.
      for (const [requestId, entry] of this.pendingPermissions) {
        if (entry.threadId === tid) {
          this.pendingPermissions.delete(requestId);
          entry.resolve("cancelled");
          this.publishApprovalDecision(requestId, entry, { status: "cancelled", reason: entry.unanswerable ? "unanswerable" : "session_stopped" });
        }
      }
      this.goalsBySession.delete(sessionId);
      this.nativeGoalsBySession.delete(sessionId);
      this.pendingSessionTitles.delete(sessionId);
      if (entry) {
        yield* Effect.tryPromise({ try: () => this.runtime.stop(sessionId), catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "stopSession" }) });
      } else if (this.pendingBrowserAccess.has(sessionId) || this.pendingSpawnTurns.has(sessionId)) {
        // Session not yet created (sendMessage still in flight). Record the
        // stop so doSendMessage tears the session down immediately after
        // creation, preventing the agent from ever starting.
        this.pendingStops.add(sessionId);
        yield* Effect.tryPromise({ try: () => this.runtime.stop(sessionId), catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "stopSession" }) });
        // Auto-expire after 10s in case the send never arrives (network
        // error, client disconnect, etc.) so the set doesn't leak.
        this.startClaudeWait(Effect.sleep(10_000).pipe(Effect.ensuring(Effect.sync(() => {
          this.pendingStops.delete(sessionId);
        }))), () => undefined);
      }
    });
  }

  /**
   * Force-discard the pooled session so the next sendTurn spawns fresh. Pure
   * pool eviction via the runtime's `stop`; it
   * deliberately leaves goals and pending permissions intact, since the caller
   * retries the same turn on a new session.
   */
  discardSession(sessionId: string): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      const state = this.runtime.get(sessionId);
      if (!state) return;
      this.pendingSessionTitles.delete(sessionId);
      state.suppressEnded = true;
      this.suppressEndedQueries.add(state.query);
      yield* Effect.tryPromise({ try: () => this.runtime.stop(sessionId), catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "discardSession" }) });
    });
  }

  /**
   * Stop the session, retrying any failed retirement, and wait until the stop
   * settles or the timeout elapses. Log stop failures without rejecting.
   */
  waitForSessionExit(sessionId: string, timeoutMs = 5000): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.acquireUseRelease(Effect.sync(() => this.startClaudeWait(Effect.tryPromise({ try: () => this.runtime.stop(sessionId),
      catch: (cause) => new ClaudeControlFailed({ cause }) }).pipe(Effect.catch((error) => Effect.sync(() => {
        logger.warn("Claude waitForSessionExit stop failed", {
          sessionId,
          error: String(error.cause),
        });
      })), Effect.timeoutOrElse({ duration: timeoutMs, orElse: () => Effect.void })), () => undefined)),
      (wait) => Effect.tryPromise({ try: () => wait.promise,
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "waitForSessionExit" }) }),
      (wait) => Effect.sync(wait.dispose));
  }

  /** Reports sign-in from Anthropic credential variables or `claude auth status`. */
  describeStatus() {
    return Effect.gen({ self: this }, function* () {
      const env = yield* Effect.try({ try: () => this.host.environment.snapshot(),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "describeStatus" }) });
      const run = createCliStatusRunner({ runProcess: this.host.processes.run, platform: this.requireHostRuntime().platform, env,
        runner: this.effectRunner, scope: this.callbackScope });
      const cliPath = this.configuration.cliPath;
      const resolution = yield* Effect.tryPromise({
        try: () => this.resolveClaudeExecutable(),
        catch: (cause) => cause,
      }).pipe(Effect.result);
      if (Result.isFailure(resolution)) {
        const error = resolution.failure;
        return { auth: { state: "unknown" as const }, cli: {
          installed: null, managedBy: "user" as const, resolvedPath: null,
          npmPackage: "@anthropic-ai/claude-code",
          problem: error instanceof Error ? error.message : "Claude Code is not installed.",
        } };
      }
      const executable = resolution.success;
      const version = yield* Effect.tryPromise({ try: () => checkClaudeVersion(run, executable),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "describeStatus" }) });
      const auth = yield* Effect.tryPromise({ try: () => describeClaudeAuth(run, cliPath, env),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "describeStatus" }) });
      return {
        ...auth,
        cli: { ...version, managedBy: "user" as const, resolvedPath: executable, npmPackage: "@anthropic-ai/claude-code" },
      };
    });
  }

  /** Returns Claude plan utilization plus accumulated session stats. */
  getUsage(): Effect.Effect<ProviderUsageInfo, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      let categories: QuotaCategory[] | null = null;
      const billingMode = yield* Effect.tryPromise({ try: () => this.resolveBillingMode(),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "getUsage" }) });
      const fetched = yield* Effect.tryPromise({ try: () => this.usageSource.fetch(),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "getUsage" }) }).pipe(Effect.result);
      if (Result.isSuccess(fetched)) {
        categories = fetched.success;
      } else {
        const error = fetched.failure.cause;
        logger.warn("Failed to fetch Claude usage categories", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      const hasThreadMetrics =
        this.lastSessionCostUsd !== undefined ||
        this.lastServiceTier !== undefined ||
        this.lastNumTurns !== undefined ||
        this.lastDurationMs !== undefined;
      // A plan account always has capped quota, so a failed fetch must not read as "no capped quota".
      if (categories === null && (billingMode === "plan" || !hasThreadMetrics)) {
        return yield* Effect.fail(new ProviderOperationFailed({ cause: new Error("Claude usage source unavailable"), provider: this.id, operation: "getUsage" }));
      }
      return {
        providerId: "claude",
        quotaCategories: categories ?? [],
        billingMode,
        sessionCostUsd: this.lastSessionCostUsd,
        serviceTier: this.lastServiceTier,
        numTurns: this.lastNumTurns,
        durationMs: this.lastDurationMs,
      };
    });
  }

  /** Resolves Claude's provider-owned billing mode without exposing credentials. */
  private async resolveBillingMode(runner?: BoundaryRunner<never>): Promise<ProviderBillingMode> {
    if (await this.oauthUsageSource.isAvailable(runner)) return "plan";
    if (Number.isFinite(this.lastSessionCostUsd)) return "api_key";
    return "unknown";
  }

  /** Discover models supported by the same Claude Code executable used for sessions. */
  listModels(): Effect.Effect<ProviderModelInfo[], ProviderOperationFailed> {
    return Effect.tryPromise({ try: () => listClaudeModels(async () => ({
      pathToClaudeCodeExecutable: await this.resolveClaudeExecutable(),
      env: { ...this.host.environment.snapshot() },
    }), (resources) => this.createOwnedClaudeProcess(resources, "model discovery"), this.effectRunner),
    catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "listModels" }) });
  }

  /** Settle the live SDK callback before reporting a delivered answer. */
  resolveApproval(requestId: string, response: ApprovalResponse): Effect.Effect<ApprovalRespondResult, ProviderOperationFailed> {
    // Once the SDK receives a decision, cancellation must not skip its receipt.
    return Effect.gen({ self: this }, function* () {
      const entry = this.pendingPermissions.get(requestId);
      if (!entry) return { status: "not_pending" } satisfies ApprovalRespondResult;
      if ("autoDeny" in response) entry.unanswerable = true;
      if (entry.signal?.aborted) return { status: "failed", message: "The permission callback is closed" } satisfies ApprovalRespondResult;
      const choice = approvalChoice(entry.body, response);
      if (!choice && !("autoDeny" in response)) return { status: "failed", message: "The approval choice is unavailable" } satisfies ApprovalRespondResult;
      yield* Effect.try({ try: () => entry.resolve(this.nativeApprovalDecision(choice, response)),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "resolveApproval" }) });
      this.pendingPermissions.delete(requestId);
      yield* Effect.promise(() => Promise.resolve());
      yield* Effect.try({ try: () => this.publishApprovalDecision(requestId, entry, approvalOutcome(choice, response)),
        catch: (cause) => new ProviderOperationFailed({ cause, provider: this.id, operation: "resolveApproval" }) });
      return { status: "resolved" } satisfies ApprovalRespondResult;
    }).pipe(Effect.uninterruptible);
  }

  private nativeApprovalDecision(choice: ApprovalChoice | undefined, response: ApprovalResponse): ClaudeApprovalDecision {
    if ("autoDeny" in response) return "auto-deny";
    if (choice?.intent === "allow_once") return "allow";
    if (choice?.id === "allow-session") return "allow-session";
    return { denyMessage: response.note ? userDenyNoteMessage(response.note) : "User denied" };
  }

  /** Return stable adapter routing and the original approval body. */
  listPendingApprovals(threadId?: string): ApprovalRequestEnvelope[] {
    return [...this.pendingPermissions.entries()].flatMap(([requestId, entry]) =>
      threadId === undefined || entry.threadId === threadId
        ? [{ requestId, threadId: entry.threadId, body: entry.body }] : []);
  }

  /** Tear down all sessions and release resources. */
  shutdown(): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.suspend(() => {
      if (this.shutdownProgram) return this.shutdownProgram;
      return Effect.cached(Effect.suspend(() => {
        this.shuttingDown = true;
        return this.performShutdown();
      }).pipe(Effect.uninterruptible)).pipe(Effect.flatMap((program) => {
        this.shutdownProgram = program;
        return program;
      }));
    });
  }

  private performShutdown(): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      // Drain all pending permission requests so their promises settle. Do this
      // before the runtime stops sessions so any in-flight canUseTool awaits
      // unblock and the SDK iterators can wind down cleanly.
      for (const [requestId, entry] of this.pendingPermissions) {
        this.pendingPermissions.delete(requestId);
        entry.resolve("cancelled");
        this.publishApprovalDecision(requestId, entry, { status: "cancelled", reason: entry.unanswerable ? "unanswerable" : "session_stopped" });
      }
      const results = yield* Effect.promise(() => Promise.allSettled([this.runtime.shutdown()]));
      const callbacks = yield* Effect.exit(Scope.close(this.callbackScope, Exit.void));
      if (Exit.isFailure(callbacks)) results.push({ status: "rejected", reason: Cause.squash(callbacks.cause) });
      results.push(...yield* Effect.promise(() => Promise.allSettled(this.streamTasks)));
      results.push(...yield* Effect.promise(() => Promise.allSettled([this.canonicalEventPublisher.stopAdmissionAndDrain()])));
      this.pendingSpawnTurns.clear();
      this.pendingStops.clear();
      this.pendingBrowserAccess.clear();
      this.sdkSessionIds.clear();
      this.goalsBySession.clear();
      const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (failures.length > 0) return yield* Effect.fail(new ProviderOperationFailed({ cause: new AggregateError(failures, "Claude provider shutdown failed"), provider: this.id, operation: "shutdown" }));
      this.nativeGoalsBySession.clear();
      this.nativeGoalSupportBySession.clear();
      logger.info("ClaudeProvider shutdown complete");
    });
  }
}

function sideChannelErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
