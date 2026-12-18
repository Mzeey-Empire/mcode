import { isSubagentLaunch } from "@mcode/contracts/compat/tool-kind";
import type { AgentTurnStatus } from "@mcode/contracts/compat/agent-model";
import type { ApprovalReceiptRecord } from "@mcode/contracts/models/approval-receipt";
import type { ProviderId } from "@mcode/contracts/providers/interfaces";
import type { TurnOutcome } from "@mcode/contracts/models/turn-outcome";
import type { TurnRuntimePhase } from "@mcode/contracts/models/turn-runtime";
import type { Message, ToolCall, HookExecution, ToolCallRecord, ThoughtSegmentRecord, HookExecutionRecord } from "@/transport/types";
import type { ApprovalReceipt, NarrativeCounts, ThoughtSegment, TurnNotice, TurnSummary, TurnTiming } from "../narrative/types";
import { buildNarrativeItems, computeLiveStreamingText } from "../narrative/build-narrative";
import { buildPersistedNarrativeItems } from "../narrative/build-persisted-narrative";
import { currentActivityHeading } from "../narrative/activity-label";
import { streamingAnswerShows } from "../narrative/streaming-blocks";
import { isTurnWorkRunning, liveToolCallView } from "../narrative/narrative-builder-helpers";
import { finishedStepLabel } from "../narrative/activity-label";
import { deriveRunStatus, descendantsRunStatus, type RunHoldingSignals, type RunStatus } from "../narrative/run-status";
import { isRoutineProviderNotice } from "../notices/provider-notices";
import { isHiddenPlanAnswer } from "@/lib/plan-fences";
import { approvalReviewNote, persistedTurnCounts, persistedTurnSpan } from "../turn/turn-summary";
import type { TurnCounts } from "../turn/TurnMetaLine";
import { attentionCallsOf, liveCallAttention, recordedCallAttention, type AttentionCall } from "../turn/turn-attention";
import { fileEvidenceNotice, sameTurnEndNotice, type TurnEndNoticeView } from "../turn-ending/turn-ending-notice";
import type { FileEvidenceByExecution } from "@/stores/thread-store/file-evidence";
import type { TurnEnding } from "../turn-ending/turn-endings-projection";
import { createTurnNoticePlacer, turnNoticeFromMessage } from "./turn-notices";
import { replyPlacesVisual } from "../html-visual/visual-marker";
import { sameStillRunningMember, type OutlivedByMessageId, type StillRunningMember } from "../narrative/outlived-work";

/**
 * A plan-questions assistant message is a COMPLETED "ask the user" turn whose
 * bubble renders as the collapsed AnsweredSummary. Answering it creates no user
 * message, so it can be the trailing stable item while the NEXT turn generates
 * the plan. It is never the live turn's own response, so the in-flight narrative
 * must append AFTER it (preserving chronological order: questions answered → new
 * turn's actions → response) rather than being split in ABOVE it. Plan capture
 * bubbles are intentionally excluded — their own turn's narrative belongs above
 * the saved Plan tab answer.
 */
function isPlanQuestionsMessage(content: string): boolean {
  return content.includes("```plan-questions");
}

const EMPTY_HOOKS: readonly HookExecution[] = [];
const EMPTY_APPROVALS: readonly ApprovalReceipt[] = [];
const EMPTY_THOUGHT_SEGMENTS: readonly ThoughtSegment[] = [];
const EMPTY_NOTICES: readonly TurnNotice[] = [];
const EMPTY_NOTICE_MESSAGES: readonly Message[] = [];
const NO_ATTENTION_CALLS: readonly AttentionCall[] = [];

/** Cached persisted narrative rows for an assistant message. */
export type PersistedNarrativeRecords = {
  tools: ToolCallRecord[];
  thoughts: ThoughtSegmentRecord[];
  hooks: HookExecutionRecord[];
  approvals: ApprovalReceiptRecord[];
} | undefined;

/** Persisted narrative cache keyed by assistant message id. */
export type PersistedNarrativeRecordsByMessage = Record<string, PersistedNarrativeRecords>;

/** State that lets the current turn's live and persisted assistant rows share one React key. */
export interface CurrentTurnResponseIdentity {
  threadId: string;
  executionId?: string;
  messageId?: string;
  /** Messages published by this canonical turn, including mid-turn saved facts. */
  messageIds?: readonly string[];
  responseKey?: string;
  responseKeysByMessageId?: Record<string, string>;
}
/** UI state for one agent response, projected from its authoritative turn lifecycle. */
export type AgentDisplayState =
  | { phase: "streaming" }
  | { phase: "finalizing" }
  | { phase: "completed" }
  | { phase: "errored"; reason?: string }
  | { phase: "cancelled" }
  | { phase: "interrupted" };

/** Maps the runtime lifecycle for the current turn into transcript display state. */
export function agentDisplayStateFromRuntimePhase(
  phase: TurnRuntimePhase,
  reason?: string | null,
): AgentDisplayState | undefined {
  switch (phase) {
    case "idle":
      return undefined;
    case "running":
      return { phase: "streaming" };
    case "finalizing":
      return { phase: "finalizing" };
    case "completed":
      return { phase: "completed" };
    case "errored":
      return reason ? { phase: "errored", reason } : { phase: "errored" };
    case "cancelled":
      return { phase: "cancelled" };
    case "interrupted":
      return { phase: "interrupted" };
  }
}

/** Maps a canonical turn status into the shared transcript display state. */
export function agentDisplayStateFromCanonicalTurnStatus(
  status: AgentTurnStatus,
): AgentDisplayState {
  switch (status) {
    case "Pending":
    case "Running":
      return { phase: "streaming" };
    case "Completed":
      return { phase: "completed" };
    case "Cancelled":
      return { phase: "cancelled" };
    case "Interrupted":
      return { phase: "interrupted" };
    case "Errored":
      return { phase: "errored" };
  }
}

/** Returns the terminal display state for one persisted agent message. */
function agentDisplayStateFromOutcome(
  outcome: TurnOutcome | null | undefined,
): AgentDisplayState {
  switch (outcome) {
    case "errored":
      return { phase: "errored" };
    case "cancelled":
      return { phase: "cancelled" };
    case "interrupted":
      return { phase: "interrupted" };
    case "completed":
    case null:
    case undefined:
      return { phase: "completed" };
  }
}

/** Whether an agent display state still owns live narrative activity. */
export function isAgentDisplayActive(
  state: AgentDisplayState | undefined,
): boolean {
  return state?.phase === "streaming" || state?.phase === "finalizing";
}

/** Inputs for projecting one transcript into stable and volatile virtual rows. */
export interface TranscriptProjectionInput {
  /** Persisted conversation messages in chronological order. */
  messages: readonly Message[];
  /** Persisted file changes keyed by assistant message id. */
  persistedFilesChanged?: Record<string, string[]>;
  /** Assistant message that owns the latest file-change disclosure. */
  latestTurnWithChanges?: string | null;
  /** Identity that keeps live and persisted assistant rows in one React slot. */
  currentTurn?: CurrentTurnResponseIdentity;
  /** Authoritative lifecycle projected into the current agent response state. */
  agentDisplayState?: AgentDisplayState;
  /** Persisted narrative records keyed by assistant message id. */
  persistedNarrativeByMessage?: PersistedNarrativeRecordsByMessage;
  /** Canonical child turn summaries keyed by assistant message id. */
  turnSummariesByMessageId?: Record<string, TurnSummary>;
  /** Server-timed turn durations keyed by assistant message id, for every canonical turn. */
  turnTimingByMessageId?: Readonly<Record<string, TurnTiming>>;
  /** Settled turn endings keyed by the message each notice follows. */
  turnEndingsByMessageId?: Readonly<Record<string, TurnEnding>>;
  /** Changed-file evidence keyed by execution id; an ended turn reads its own. */
  fileEvidenceByExecutionId?: FileEvidenceByExecution;
  /** Work each settled answer outlived, which a Still running group after that answer shows. */
  outlivedByMessageId?: OutlivedByMessageId;
  /** In-memory tool calls for the active turn. */
  toolCalls: readonly ToolCall[];
  /** Start time for active-turn timing displays. */
  agentStartTime: number | undefined;
  /** Latest streamed assistant text. */
  streamingText: string | undefined;
  /** Text openness does not describe the execution lifecycle. */
  responseTextIsStreaming?: boolean;
  /** Hook events for the active turn. */
  hooks?: readonly HookExecution[];
  /** Approvals decided during the active turn. */
  approvals?: readonly ApprovalReceipt[];
  /** Reasoning segments for the active turn. */
  thoughtSegments?: readonly ThoughtSegment[];
  /** Persisted assistant text that remains visible while volatile rows settle. */
  committedAssistantBody?: string;
  /** Stop, compaction and retry states that hold the status line regardless of narrative activity. */
  holdingSignals?: RunHoldingSignals;
}

function messageOutcome(message: Message): TurnOutcome | null | undefined {
  return (message as Message & { outcome?: TurnOutcome | null }).outcome;
}

function messageOutcomeExecutionId(message: Message): string | null | undefined {
  return (message as Message & { outcomeExecutionId?: string | null }).outcomeExecutionId;
}

/** Returns the stable final-response key for a live turn. */
export function liveFinalResponseItemKey(
  threadId: string,
  responseKey?: string,
): string {
  return responseKey || `turn-response:${threadId}:pending`;
}

/** Returns the agent message item key, preserving the current turn's live key after persistence. */
export function agentMessageItemKey(
  message: Message,
  currentTurn?: CurrentTurnResponseIdentity,
): string {
  const mappedKey = currentTurn?.responseKeysByMessageId?.[message.id];
  if (message.role === "assistant" && mappedKey) {
    return liveFinalResponseItemKey(currentTurn.threadId, mappedKey);
  }
  if (
    message.role === "assistant" &&
    currentTurn?.messageId === message.id &&
    currentTurn.responseKey
  ) {
    return liveFinalResponseItemKey(currentTurn.threadId, currentTurn.responseKey);
  }
  return message.id;
}

/**
 * Creates a transcript projector with separate stable and volatile caches.
 * Callers provide one explicit transcript state instead of coordinating three builders.
 */
export function createTranscriptItemProjector(): (input: TranscriptProjectionInput) => ChatVirtualItem[] {
  const buildVolatile = createVolatileItemsBuilder();
  const buildVirtual = createVirtualItemsBuilder();
  const placeNotices = createTurnNoticePlacer();
  let previousStableInput: StableTranscriptInput | undefined;
  let previousStableItems: ChatVirtualItem[] = [];

  return (input) => {
    const responseMessageId = input.messages.find((message) => message.role === "assistant" && isCurrentResponse(message, input))?.id;
    const isLive = isAgentDisplayActive(input.agentDisplayState);
    const notices = placeNotices(input.messages, { responseId: isLive ? responseMessageId : undefined, ownsTrailing: isLive || hasLiveNarrative(input) });
    const stableInput = {
      messages: notices.messages,
      turnNoticesByResponseId: notices.byResponseId,
      turnVisualsByResponseId: notices.visualsByResponseId,
      persistedFilesChanged: input.persistedFilesChanged,
      latestTurnWithChanges: input.latestTurnWithChanges,
      currentTurn: input.currentTurn,
      agentDisplayState: input.agentDisplayState,
      responseTextIsStreaming: input.responseTextIsStreaming,
      persistedNarrativeByMessage: input.persistedNarrativeByMessage,
      turnSummariesByMessageId: input.turnSummariesByMessageId,
      turnTimingByMessageId: input.turnTimingByMessageId,
      turnEndingsByMessageId: input.turnEndingsByMessageId,
      fileEvidenceByExecutionId: input.fileEvidenceByExecutionId,
      outlivedByMessageId: input.outlivedByMessageId,
      currentTurnLiveNarrative: settledLiveNarrative(input),
      currentTurnAttentionCalls: settledLiveAttention(input),
    };
    const stableItems = sameStableTranscriptInput(previousStableInput, stableInput)
      ? previousStableItems
      : buildStableItems(
        stableInput.messages,
        stableInput.persistedFilesChanged,
        stableInput.latestTurnWithChanges,
        stableInput.currentTurn,
        stableInput.persistedNarrativeByMessage,
        stableInput.turnSummariesByMessageId,
        stableInput.agentDisplayState,
        stableInput.responseTextIsStreaming,
        stableInput.currentTurnLiveNarrative,
        stableInput.turnEndingsByMessageId,
        stableInput.turnTimingByMessageId,
        stableInput.turnNoticesByResponseId,
        stableInput.fileEvidenceByExecutionId,
        stableInput.turnVisualsByResponseId,
        stableInput.currentTurnAttentionCalls,
        stableInput.outlivedByMessageId,
      );
    previousStableInput = stableInput;
    previousStableItems = stableItems;

    const volatileItems = buildVolatile(
      input.toolCalls,
      input.agentDisplayState,
      input.agentStartTime,
      input.streamingText,
      input.hooks,
      input.thoughtSegments,
      input.currentTurn,
      input.committedAssistantBody,
      input.responseTextIsStreaming,
      input.holdingSignals,
      input.approvals,
      notices.live,
      notices.liveVisuals,
    );
    return buildVirtual(stableItems, volatileItems, isAgentDisplayActive(input.agentDisplayState) || hasLiveNarrative(input) || notices.live.length > 0 || notices.liveVisuals.length > 0, responseMessageId);
  };
}

type StableTranscriptInput = Pick<TranscriptProjectionInput,
  "messages" | "persistedFilesChanged" | "latestTurnWithChanges" | "currentTurn" | "agentDisplayState"
  | "responseTextIsStreaming" | "persistedNarrativeByMessage" | "turnSummariesByMessageId"
  | "turnTimingByMessageId" | "turnEndingsByMessageId" | "fileEvidenceByExecutionId"
  | "outlivedByMessageId"> & {
  currentTurnLiveNarrative: SettledLiveNarrative | undefined;
  currentTurnAttentionCalls: readonly AttentionCall[] | undefined;
  turnNoticesByResponseId: Readonly<Record<string, readonly Message[]>>;
  turnVisualsByResponseId: Readonly<Record<string, readonly Message[]>>;
};

const STABLE_TRANSCRIPT_KEYS = [
  "messages", "persistedFilesChanged", "latestTurnWithChanges", "currentTurn", "agentDisplayState",
  "responseTextIsStreaming", "persistedNarrativeByMessage", "turnSummariesByMessageId", "turnTimingByMessageId",
  "turnEndingsByMessageId", "fileEvidenceByExecutionId", "currentTurnLiveNarrative", "currentTurnAttentionCalls",
  "turnNoticesByResponseId", "turnVisualsByResponseId", "outlivedByMessageId",
] as const satisfies readonly (keyof StableTranscriptInput)[];

function sameStableTranscriptInput(previous: StableTranscriptInput | undefined, current: StableTranscriptInput): boolean {
  return previous !== undefined && STABLE_TRANSCRIPT_KEYS.every((key) => previous[key] === current[key]);
}

function hasLiveNarrative(input: TranscriptProjectionInput): boolean {
  return [input.toolCalls, input.thoughtSegments ?? [], input.approvals ?? []].some((rows) => rows.length > 0);
}

/** What a settled current turn's live state can put under its fold. */
export type SettledLiveNarrative = "rows" | "thoughts" | "empty";

/**
 * Undefined when the turn still runs (it has no fold yet) or holds no live narrative, so records and the summary decide.
 * Thoughts go through the fold's own row builder, because a thought that repeats the answer renders no row.
 */
function settledLiveNarrative(input: TranscriptProjectionInput): SettledLiveNarrative | undefined {
  if (isAgentDisplayActive(input.agentDisplayState) || !hasLiveNarrative(input)) return undefined;
  if (input.toolCalls.length > 0 || (input.approvals?.length ?? 0) > 0) return "rows";
  const hasThoughtRows = buildNarrativeItems({
    toolCalls: [],
    hooks: [],
    thoughtSegments: input.thoughtSegments ?? [],
    streamingText: "",
    isAgentRunning: false,
    committedAssistantBody: input.committedAssistantBody,
  }).items.some((item) => item.type !== "hook" && item.type !== "delta");
  return hasThoughtRows ? "thoughts" : "empty";
}

const attentionByToolCalls = new WeakMap<readonly ToolCall[], readonly AttentionCall[]>();

/** Live calls that need attention, keyed by the call list so a settled turn keeps one array across projections. */
function liveAttentionCalls(toolCalls: readonly ToolCall[]): readonly AttentionCall[] {
  const known = attentionByToolCalls.get(toolCalls);
  if (known) return known;
  const calls = attentionCallsOf(toolCalls, liveCallAttention);
  const result = calls.length === 0 ? NO_ATTENTION_CALLS : calls;
  attentionByToolCalls.set(toolCalls, result);
  return result;
}

/** Undefined while the turn runs or has no live calls, so saved records decide. */
function settledLiveAttention(input: TranscriptProjectionInput): readonly AttentionCall[] | undefined {
  if (isAgentDisplayActive(input.agentDisplayState) || input.toolCalls.length === 0) return undefined;
  return liveAttentionCalls(input.toolCalls);
}

/** Represents an item rendered in the virtualized chat list: messages, tool indicators, or streaming text. */
export type ChatVirtualItem =
  | {
      key: string;
      type: "live-turn-header";
      startTime: number | undefined;
      /** Set once work has folded under this header, so it opens like the settled fold it becomes. */
      foldable?: true;
    }
  | {
      key: string;
      type: "message";
      message: Message;
      agentDisplayState?: AgentDisplayState;
      textIsStreaming?: boolean;
      /** The settled turn's step and sub-agent counts, shown in the answer's action row. Absent for a turn with no calls. */
      turnCounts?: TurnCounts;
    }
  | {
      key: string;
      type: "turn-changes";
      messageId: string;
      filesChanged: string[];
      isLatestTurn: boolean;
    }
  | {
      key: string;
      type: "narrative-flow";
      toolCalls: readonly ToolCall[];
      hooks: readonly HookExecution[];
      approvals: readonly ApprovalReceipt[];
      thoughtSegments: readonly ThoughtSegment[];
      /** Notices of the live turn, such as a context compaction, placed by time among its rows. */
      notices?: readonly TurnNotice[];
      streamingText: string;
      isAgentRunning: boolean;
      startTime: number | undefined;
      /** Last assistant bubble text when the turn finished; duplicate thoughts are hidden. */
      committedAssistantBody?: string;
    }
  | {
      key: string;
      type: "work-fold";
      /** Assistant message whose settled turn this fold summarizes. */
      messageId: string;
      /** Assistant message body, used to hide thoughts that repeat the final answer. */
      messageContent: string;
      /** How the turn ended. Missing outcomes read as completed. */
      outcome?: TurnOutcome | null;
      /** Turn wall time, or null when no boundary is known. */
      durationMs: number | null;
      /** The wall-clock bounds of `durationMs`, when known, so a replay can count it on the transport's clock. */
      startedAt?: number;
      endedAt?: number;
      /** Approval-review sentence shown as the first row inside the open fold. */
      approvalNote?: string;
      /** Notices of this turn, such as a context compaction, placed by time among the open fold's rows. */
      notices?: readonly TurnNotice[];
      /** Calls that failed or wait on the user, counted by the closed header. Omitted when there are none. */
      attentionCalls?: readonly AttentionCall[];
    }
  | {
      key: string;
      type: "live-work-fold";
      /** Live status and counts are joined when the transcript expands its work rows. */
      status?: RunStatus;
      stepCount?: number;
      /** The latest finished step, named while the model thinks again. */
      lastStep?: string;
      /** Whether the current chunk has rows to open. A row with nothing under it shows no chevron. */
      canOpen?: boolean;
      /** Epoch ms when the turn started; the header's one clock counts from it. */
      startTime: number | undefined;
    }
  | {
      key: string;
      type: "turn-meta-line";
      /** Assistant message whose turn this time line opens. */
      messageId: string;
      /** Elapsed work of the turn; absent while the current turn's time is unknown. */
      durationMs?: number;
      /** The wall-clock bounds of `durationMs`, when known, so a replay can count it on the transport's clock. */
      startedAt?: number;
      endedAt?: number;
      /** How the turn ended, for the label; absent reads as completed. */
      outcome?: TurnOutcome;
    }
  | {
      key: string;
      type: "narrative-indicator";
      /**
       * "X steps · label" status footer rendered BELOW the
       * live assistant response so the writing animation reads as the primary
       * surface and the progress meta sits underneath. Emitted only while the
       * turn is live, so the settled footer replaces it in one render.
       */
      stepCount: number;
      /** The latest finished step, named while the model thinks again. */
      lastStep?: string;
      status: RunStatus;
    }
  | {
      key: string;
      type: "still-running";
      /** The settled answer whose outlived work this group shows. */
      messageId: string;
      /** Agents and commands in the order they arrived, including a finished one for as long as its tile stays. */
      members: readonly StillRunningMember[];
    }
  | {
      key: string;
      type: "turn-end-notice";
      /** Message the notice follows: the turn's last answer, or its user message when none was written. */
      messageId: string;
      /** Latest attempt's turn id, which Retry targets. */
      turnId: string;
      /** The thread's provider, which Sign in targets; null when unknown. */
      providerId: ProviderId | null;
      notice: TurnEndNoticeView;
    };

/**
 * Build the stable segment: messages with optional turn-change summaries.
 * This only changes when messages or persistedFilesChanged change (infrequent).
 */
export function buildStableItems(
  messages: readonly Message[],
  persistedFilesChanged?: Record<string, string[]>,
  latestTurnWithChanges?: string | null,
  currentTurn?: CurrentTurnResponseIdentity,
  persistedNarrativeByMessage?: PersistedNarrativeRecordsByMessage,
  turnSummariesByMessageId?: Record<string, TurnSummary>,
  currentAgentDisplayState?: AgentDisplayState,
  responseTextIsStreaming?: boolean,
  currentTurnLiveNarrative?: SettledLiveNarrative,
  turnEndingsByMessageId?: Readonly<Record<string, TurnEnding>>,
  turnTimingByMessageId?: Readonly<Record<string, TurnTiming>>,
  turnNoticesByResponseId?: Readonly<Record<string, readonly Message[]>>,
  fileEvidenceByExecutionId?: FileEvidenceByExecution,
  turnVisualsByResponseId?: Readonly<Record<string, readonly Message[]>>,
  currentTurnAttentionCalls?: readonly AttentionCall[],
  outlivedByMessageId?: OutlivedByMessageId,
): ChatVirtualItem[] {
  return messages.flatMap((message) => isRoutineProviderNotice(message) ? [] : stableItemsForMessage(message, {
    persistedFilesChanged, latestTurnWithChanges, currentTurn, persistedNarrativeByMessage, turnSummariesByMessageId, currentAgentDisplayState, responseTextIsStreaming, currentTurnLiveNarrative, turnEndingsByMessageId, turnTimingByMessageId, turnNoticesByResponseId, fileEvidenceByExecutionId, turnVisualsByResponseId, currentTurnAttentionCalls, outlivedByMessageId,
  }));
}

interface StableItemInput {
  persistedFilesChanged?: Record<string, string[]>;
  latestTurnWithChanges?: string | null;
  currentTurn?: CurrentTurnResponseIdentity;
  persistedNarrativeByMessage?: PersistedNarrativeRecordsByMessage;
  turnSummariesByMessageId?: Record<string, TurnSummary>;
  turnTimingByMessageId?: Readonly<Record<string, TurnTiming>>;
  currentAgentDisplayState?: AgentDisplayState;
  responseTextIsStreaming?: boolean;
  /** What the settled current turn's live state can put under its fold. */
  currentTurnLiveNarrative?: SettledLiveNarrative;
  turnEndingsByMessageId?: Readonly<Record<string, TurnEnding>>;
  /** Notices taken out of the message list, keyed by the answer of the turn they happened in. */
  turnNoticesByResponseId?: Readonly<Record<string, readonly Message[]>>;
  fileEvidenceByExecutionId?: FileEvidenceByExecution;
  /** Visuals taken out of the message list, keyed by the answer of the turn that published them. */
  turnVisualsByResponseId?: Readonly<Record<string, readonly Message[]>>;
  /** Calls of the settled current turn that need attention; live calls win over saved records like the fold's rows. */
  currentTurnAttentionCalls?: readonly AttentionCall[];
  /** Work each settled answer outlived; a settled answer with some gets a Still running group after it. */
  outlivedByMessageId?: OutlivedByMessageId;
};

function isCurrentResponse(message: Message, input: Pick<StableItemInput, "currentTurn">): boolean {
  return input.currentTurn?.threadId === message.thread_id
    && (input.currentTurn.messageId === message.id
      || (input.currentTurn.executionId !== undefined
        && input.currentTurn.executionId === messageOutcomeExecutionId(message)));
}

function currentResponseState(message: Message, input: StableItemInput): AgentDisplayState | undefined {
  return isCurrentResponse(message, input) ? input.currentAgentDisplayState : undefined;
}

function belongsToCurrentTurn(message: Message, input: Pick<StableItemInput, "currentTurn">): boolean {
  const currentTurn = input.currentTurn;
  if (currentTurn?.threadId !== message.thread_id) return false;
  if (currentTurn.messageIds !== undefined) {
    return currentTurn.messageIds.includes(message.id) || currentTurn.messageId === message.id;
  }
  return isCurrentResponse(message, input);
}

function messageVirtualItem(message: Message, input: StableItemInput, turnCounts?: TurnCounts): ChatVirtualItem {
  const summary = input.turnSummariesByMessageId?.[message.id];
  const outcome = messageOutcome(message) ?? summary?.outcome;
  const display = message.role === "assistant"
    ? currentResponseState(message, input) ?? agentDisplayStateFromOutcome(outcome)
    : undefined;
  return { key: agentMessageItemKey(message, input.currentTurn), type: "message", message, ...(display ? { agentDisplayState: display, textIsStreaming: isCurrentResponse(message, input) && isAgentDisplayActive(display) ? input.responseTextIsStreaming : undefined } : {}), ...(turnCounts ? { turnCounts } : {}) };
}

const NO_COUNTS: NarrativeCounts = { steps: 0, thoughts: 0, subagents: 0 };

/** The time the saved records bound, for a turn the server gave no duration. */
function recordedTurnTiming(records: PersistedNarrativeRecords | undefined): TurnTiming {
  const span = records ? persistedTurnSpan(records) : null;
  return span ? { durationMs: span.endedAt - span.startedAt, ...span } : { durationMs: null };
}

/** Canonical summary when the turn has one, else counts and duration rebuilt from legacy records. */
function recordedTurnSummary(message: Message, input: StableItemInput): TurnSummary {
  const canonical = input.turnSummariesByMessageId?.[message.id];
  if (canonical) return canonical;
  const records = input.persistedNarrativeByMessage?.[message.id];
  // Records only span tools and thoughts, so they miss the time before the first tool and while the answer streams.
  const serverTiming = input.turnTimingByMessageId?.[message.id];
  return {
    counts: records ? persistedTurnCounts(records) : NO_COUNTS,
    ...(serverTiming && serverTiming.durationMs !== null ? serverTiming : recordedTurnTiming(records)),
  };
}

function settledTurnSummary(message: Message, input: StableItemInput): TurnSummary {
  const summary = recordedTurnSummary(message, input);
  const currentState = currentResponseState(message, input);
  const outcome = currentState
    ? terminalDisplayOutcome(currentState)
    : summary.outcome ?? messageOutcome(message);
  const outcomeExecutionId = currentState
    ? input.currentTurn?.executionId
    : summary.outcomeExecutionId ?? messageOutcomeExecutionId(message);
  return { ...summary, ...(outcome === undefined ? {} : { outcome }), ...(outcomeExecutionId === undefined ? {} : { outcomeExecutionId }) };
}

function terminalDisplayOutcome(state: AgentDisplayState): TurnOutcome | undefined {
  return state.phase === "streaming" || state.phase === "finalizing" ? undefined : state.phase;
}

/**
 * Mirrors the source the fold renders from (see `foldChildren`): live rows, else loaded records, else summary
 * counts. Live calls win because records load in bounded windows. Records still count when live state holds
 * only thoughts, because a stopped turn can retain its thoughts after its tools were saved.
 * Thoughts and reasoning keep a settled fold; hooks alone do not.
 */
function hasFoldableNarrative(message: Message, input: StableItemInput, summary: TurnSummary): boolean {
  const live = isCurrentResponse(message, input) ? input.currentTurnLiveNarrative : undefined;
  if (live === "rows" || live === "thoughts") return true;
  const records = input.persistedNarrativeByMessage?.[message.id];
  if (records) return hasFoldRows(records, message.content);
  if (live === "empty") return false;
  return summary.counts.steps > 0 || summary.counts.thoughts > 0;
}

function hasFoldRows(records: NonNullable<PersistedNarrativeRecords>, messageContent: string): boolean {
  return buildPersistedNarrativeItems({ ...records, messageContent })
    .some((item) => item.type === "tool-group" || item.type === "subagent" || item.type === "thought" || item.type === "reasoning");
}

function foldAttentionCalls(message: Message, input: StableItemInput): readonly AttentionCall[] {
  const live = isCurrentResponse(message, input) ? input.currentTurnAttentionCalls : undefined;
  if (live) return live;
  const records = input.persistedNarrativeByMessage?.[message.id];
  return records ? attentionCallsOf(records.tools, recordedCallAttention) : NO_ATTENTION_CALLS;
}

function timingBounds({ startedAt, endedAt }: TurnSummary): Pick<TurnSummary, "startedAt" | "endedAt"> {
  return startedAt === undefined || endedAt === undefined ? {} : { startedAt, endedAt };
}

function workFoldItem(message: Message, input: StableItemInput, summary: TurnSummary, notices: readonly Message[]): ChatVirtualItem | undefined {
  if (!hasFoldableNarrative(message, input, summary)) return undefined;
  const approvalNote = approvalReviewNote(summary.approvalReview);
  const attentionCalls = foldAttentionCalls(message, input);
  return {
    key: input.currentTurn?.messageIds && belongsToCurrentTurn(message, input) ? `turn-header:live-work-fold:${liveTurnPrefix(input.currentTurn)}` : `work-fold:${message.id}`,
    type: "work-fold",
    messageId: message.id,
    messageContent: message.content,
    outcome: summary.outcome,
    durationMs: summary.durationMs,
    ...timingBounds(summary),
    ...(approvalNote ? { approvalNote } : {}),
    ...(notices.length > 0 ? { notices: notices.map(turnNoticeFromMessage) } : {}),
    ...(attentionCalls.length > 0 ? { attentionCalls } : {}),
  };
}

/** The counts the answer's action row reports, or none for a turn that made no calls. */
function footerCounts(summary: TurnSummary | undefined): TurnCounts | undefined {
  if (!summary) return undefined;
  const { steps, subagents } = summary.counts;
  return steps > 0 || subagents > 0 ? { steps, subagents } : undefined;
}

/**
 * A turn with nothing to fold, such as an answer with no reasoning or narration, has no fold to carry its time,
 * so its time opens the turn in the fold's place. The current turn keeps the live header's key so the row
 * keeps its slot when the clock settles; it has no chevron because it opens nothing.
 */
function timeHeaderItem(message: Message, summary: TurnSummary, input: StableItemInput): ChatVirtualItem | undefined {
  const { durationMs } = summary;
  const current = input.currentTurn?.messageIds !== undefined && belongsToCurrentTurn(message, input);
  // The current turn's server time can land after the turn settles; its header stays meanwhile, as "Worked", so the live header never vanishes.
  if (summary.counts.steps !== 0 || (durationMs === null && !current)) return undefined;
  const key = current ? `turn-header:live-work-fold:${liveTurnPrefix(input.currentTurn)}` : `turn-meta-line:${message.id}`;
  return { key, type: "turn-meta-line", messageId: message.id, ...(durationMs === null ? {} : { durationMs }), ...timingBounds(summary), ...(summary.outcome ? { outcome: summary.outcome } : {}) };
}

/** Work that outlived a settled answer shows after it and scrolls with the chat, so it does not move while the answer streams. */
function stillRunningItem(message: Message, input: StableItemInput, settled: boolean): ChatVirtualItem | undefined {
  const members = input.outlivedByMessageId?.[message.id];
  return settled && members && members.length > 0
    ? { key: `still-running:${message.id}`, type: "still-running", messageId: message.id, members }
    : undefined;
}

function turnChangesItem(message: Message, input: StableItemInput): ChatVirtualItem | undefined {
  const files = input.persistedFilesChanged?.[message.id];
  return files && files.length > 0
    ? { key: `turn-changes-${message.id}`, type: "turn-changes", messageId: message.id, filesChanged: files, isLatestTurn: message.id === input.latestTurnWithChanges }
    : undefined;
}

function turnEndNoticeItem(message: Message, ending: TurnEnding | undefined): ChatVirtualItem | undefined {
  return ending?.view.notice
    ? { key: `turn-end-notice:${message.id}`, type: "turn-end-notice", messageId: message.id, turnId: ending.turnId, providerId: ending.providerId, notice: ending.view.notice }
    : undefined;
}

/** Shown only for an ended turn: a `tracking` row on a running turn means nothing yet. */
function fileEvidenceNoticeItem(message: Message, ending: TurnEnding | undefined, input: StableItemInput, hasChangesBar: boolean): ChatVirtualItem | undefined {
  const evidence = ending?.executionId ? input.fileEvidenceByExecutionId?.[ending.executionId] : undefined;
  const notice = evidence ? fileEvidenceNotice(evidence.evidence, hasChangesBar) : null;
  return ending && notice
    ? { key: `turn-file-evidence:${message.id}`, type: "turn-end-notice", messageId: message.id, turnId: ending.turnId, providerId: ending.providerId, notice }
    : undefined;
}

/**
 * One settled response in reading order. Every row of a turn is placed here, so no later step has to
 * move one: what opens the turn, what happened during it, the answer, then what closes it.
 */
interface TurnRows {
  /** The work fold, or the time line of a turn with nothing to fold, above everything else of the turn. */
  header?: ChatVirtualItem;
  /** Notices that happened during the turn and have no fold to sit in. */
  notices: readonly ChatVirtualItem[];
  visuals: readonly ChatVirtualItem[];
  answer: ChatVirtualItem;
  /** Still-running work, changes, end notice and file evidence; the step counts sit in the answer's action row. */
  footer: ReadonlyArray<ChatVirtualItem | undefined>;
}

function flattenTurnRows(rows: TurnRows): ChatVirtualItem[] {
  return definedItems([rows.header, ...rows.notices, ...rows.visuals, rows.answer, ...rows.footer]);
}

/** The work fold above an answer, or, when the turn has none, its notices as their own rows. */
function turnHeaderRows(message: Message, input: StableItemInput, summary: TurnSummary | undefined, ending: TurnEnding | undefined): Pick<TurnRows, "header" | "notices"> {
  const notices = input.turnNoticesByResponseId?.[message.id] ?? EMPTY_NOTICE_MESSAGES;
  // A turn the provider never started has no work to fold, whatever the records hold.
  const fold = summary && ending?.view.foldLabel !== null ? workFoldItem(message, input, summary, notices) : undefined;
  if (fold) return { header: fold, notices: [] };
  // Without a fold there are no rows for the notices to sit among.
  return { header: summary && ending?.view.foldLabel !== null ? timeHeaderItem(message, summary, input) : undefined, notices: notices.map((notice) => messageVirtualItem(notice, input)) };
}

function stableItemsForMessage(message: Message, input: StableItemInput): ChatVirtualItem[] {
  const ending = input.turnEndingsByMessageId?.[message.id];
  // A hidden plan answer still owns its turn's file evidence; only the answer row is hidden.
  if (isHiddenPlanAnswer(message)) return definedItems([fileEvidenceNoticeItem(message, ending, input, false)]);
  if (message.role !== "assistant") return definedItems([messageVirtualItem(message, input), turnEndNoticeItem(message, ending), fileEvidenceNoticeItem(message, ending, input, false)]);
  const currentTurnMember = belongsToCurrentTurn(message, input);
  const settled = !(currentTurnMember && isAgentDisplayActive(input.currentAgentDisplayState));
  const summary = headerSummary(message, input, settled);
  const changes = turnChangesItem(message, input);
  return flattenTurnRows({
    ...turnHeaderRows(message, input, summary, ending),
    visuals: (input.turnVisualsByResponseId?.[message.id] ?? EMPTY_NOTICE_MESSAGES).map((visual) => messageVirtualItem(visual, input)),
    answer: messageVirtualItem(message, input, footerCounts(summary)),
    footer: [
      stillRunningItem(message, input, settled),
      changes,
      turnEndNoticeItem(message, ending),
      fileEvidenceNoticeItem(message, ending, input, changes !== undefined),
    ],
  });
}

function headerSummary(message: Message, input: StableItemInput, settled: boolean): TurnSummary | undefined {
  if (!settled) return undefined;
  const currentTurn = input.currentTurn;
  const responseId = currentTurn?.messageId ?? currentTurn?.messageIds?.at(-1);
  if (currentTurn?.messageIds?.includes(message.id) && message.id !== responseId) return undefined;
  return settledTurnSummary(message, input);
}

function definedItems(items: ReadonlyArray<ChatVirtualItem | undefined>): ChatVirtualItem[] {
  return items.filter((item): item is ChatVirtualItem => item !== undefined);
}

/**
 * Build the volatile segment: a single narrative-flow item
 * that consolidates tool calls, hooks, thought segments, streaming text, and indicator.
 * This changes on every tool call event but doesn't depend on messages.
 */
export function buildVolatileItems(
  toolCalls: readonly ToolCall[],
  agentDisplayState: AgentDisplayState | undefined,
  agentStartTime: number | undefined,
  streamingText: string | undefined,
  hooks?: readonly HookExecution[],
  thoughtSegments?: readonly ThoughtSegment[],
  currentTurn?: CurrentTurnResponseIdentity,
  committedAssistantBody?: string,
  responseTextIsStreaming?: boolean,
  holdingSignals?: RunHoldingSignals,
  approvals?: readonly ApprovalReceipt[],
  notices?: readonly TurnNotice[],
  visuals?: readonly Message[],
): ChatVirtualItem[] {
  const isAgentRunning = isAgentDisplayActive(agentDisplayState);
  const resolvedHooks = hooks ?? EMPTY_HOOKS;
  const resolvedThoughtSegments = thoughtSegments ?? EMPTY_THOUGHT_SEGMENTS;
  const resolvedStreamingText = streamingText ?? "";
  const liveText = computeLiveStreamingText({
    thoughtSegments: resolvedThoughtSegments,
    streamingText: resolvedStreamingText,
    isAgentRunning,
    toolCalls,
  });

  return [
    liveWorkFoldItem(isAgentRunning, agentStartTime, currentTurn),
    narrativeFlowItem(toolCalls, resolvedHooks, approvals ?? EMPTY_APPROVALS, notices ?? EMPTY_NOTICES, resolvedThoughtSegments, resolvedStreamingText, liveText, isAgentRunning && !holdingSignals?.stopPending, agentStartTime, committedAssistantBody),
    ...liveVisualItems(visuals, liveText),
    liveResponseItem(liveText, currentTurn, agentDisplayState, responseTextIsStreaming),
    agentDisplayState?.phase === "cancelled" ? undefined : narrativeIndicatorItem({ toolCalls, isAgentRunning, thoughts: resolvedThoughtSegments, answering: liveAnswerShows(liveText, responseTextIsStreaming, agentDisplayState), holdingSignals }),
  ].filter((item): item is ChatVirtualItem => item !== undefined);
}

/** Key shared by a live turn's rows, so a fold's open state belongs to one turn. */
export function liveTurnPrefix(currentTurn: CurrentTurnResponseIdentity | undefined): string {
  return currentTurn?.executionId ?? currentTurn?.responseKey ?? currentTurn?.threadId ?? "__active_thread__";
}

/** The header above a running turn's rows, present from the moment the turn starts. */
function liveWorkFoldItem(isAgentRunning: boolean, startTime: number | undefined, currentTurn: CurrentTurnResponseIdentity | undefined): ChatVirtualItem | undefined {
  if (!isAgentRunning) return undefined;
  return { key: `live-work-fold:${liveTurnPrefix(currentTurn)}`, type: "live-work-fold", startTime };
}

function narrativeFlowItem(toolCalls: readonly ToolCall[], hooks: readonly HookExecution[], approvals: readonly ApprovalReceipt[], notices: readonly TurnNotice[], thoughts: readonly ThoughtSegment[], streamingText: string, liveText: string, isAgentRunning: boolean, startTime: number | undefined, committedAssistantBody: string | undefined): ChatVirtualItem | undefined {
  return isAgentRunning || [toolCalls, thoughts, approvals, notices].some((rows) => rows.length > 0) ? { key: "narrative-flow", type: "narrative-flow", toolCalls, hooks, approvals, notices, thoughtSegments: thoughts, streamingText: liveText.length > 0 ? "" : streamingText, isAgentRunning, startTime, committedAssistantBody } : undefined;
}

/**
 * Keyed by message id like the settled row, so the visual's frame survives the turn settling.
 * A visual the streamed reply already places is dropped: a reloaded visual has no saved placement,
 * and checking here keeps streamed text out of the per-message-list notice placement cache.
 */
function liveVisualItems(visuals: readonly Message[] | undefined, liveText: string): ChatVirtualItem[] {
  return (visuals ?? EMPTY_NOTICE_MESSAGES)
    .filter((visual) => !replyPlacesVisual(liveText, visual.id))
    .map((visual) => ({ key: visual.id, type: "message", message: visual }));
}

function liveResponseItem(liveText: string, currentTurn: CurrentTurnResponseIdentity | undefined, agentDisplayState: AgentDisplayState | undefined, textIsStreaming?: boolean): ChatVirtualItem | undefined {
  if (liveText.length === 0) return undefined;
  const threadId = currentTurn?.threadId ?? "__active_thread__";
  const responseKey = liveFinalResponseItemKey(threadId, currentTurn?.responseKey);
  return { key: responseKey, type: "message", message: { id: responseKey, thread_id: threadId, role: "assistant", content: liveText, tool_calls: null, files_changed: null, cost_usd: null, tokens_used: null, timestamp: new Date(0).toISOString(), sequence: Number.MAX_SAFE_INTEGER, attachments: null }, textIsStreaming, agentDisplayState: agentDisplayState?.phase === "finalizing" ? { phase: "finalizing" } : { phase: "streaming" } };
}

/**
 * Whether the live response row paints text yet. The row mounts with the first chunk so its reveal
 * starts with the text, but until a sentence commits it is empty, and the status must not say "Answering" over it.
 */
export function liveAnswerShows(liveText: string, textIsStreaming: boolean | undefined, agentDisplayState: AgentDisplayState | undefined): boolean {
  if (liveText.length === 0) return false;
  // The row renders the same text with these flags: streaming unless it is finalizing, and always still arriving.
  return streamingAnswerShows(liveText, textIsStreaming ?? agentDisplayState?.phase !== "finalizing", true);
}

interface NarrativeIndicatorInput {
  toolCalls: readonly ToolCall[];
  isAgentRunning: boolean;
  thoughts: readonly ThoughtSegment[];
  answering: boolean;
  holdingSignals: RunHoldingSignals | undefined;
}

const NO_HOLDING_SIGNALS: RunHoldingSignals = { stopPending: false, compacting: false };

function narrativeIndicatorItem({ toolCalls, isAgentRunning, thoughts, answering, holdingSignals }: NarrativeIndicatorInput): ChatVirtualItem | undefined {
  // An integration can ask for approval, and plan questions wait on the user after their turn ends; the status line still has to say the thread waits.
  const signals = holdingSignals ?? NO_HOLDING_SIGNALS;
  const ownLive = isAgentRunning || signals.waitingFor !== undefined;
  if (!ownLive) {
    // The settled footer replaces this row in the same render; a leftover item would draw an empty row.
    return signals.descendants ? descendantsOnlyIndicatorItem(signals.descendants) : undefined;
  }
  const topLevelTools = toolCalls.filter((toolCall) => toolCall.parentToolCallId == null);
  const running = topLevelTools.filter(isTurnWorkRunning);
  const status = deriveRunStatus({
    ...signals,
    activeTool: running.filter((toolCall) => !isSubagentLaunch(toolCall)).at(-1),
    activeTools: running.filter((toolCall) => !isSubagentLaunch(toolCall)),
    thoughts,
    subagentsRunning: running.some(isSubagentLaunch),
    answering,
    summaryHeading: currentActivityHeading(thoughts),
  });
  // One row format whatever the state: the label, then the count and the latest finished step. Quick tools settle between
  // the live row's frames, so a step that comes and goes from the row would make it flip between two shapes. A held
  // state (approval, retry, stop) has its own long sentence and "Answering" repeats the reply above it, so neither takes one.
  const finished = status.icon === "layers" && status.kind !== "answering"
    ? topLevelTools.filter((toolCall) => toolCall.isComplete && toolCall.status !== "denied" && !isSubagentLaunch(toolCall)).at(-1)
    : undefined;
  const lastStep = finished && finishedStepLabel(finished);
  return { key: "narrative-indicator", type: "narrative-indicator", stepCount: liveToolCallView(toolCalls).hierarchy.topLevel.length, ...(lastStep ? { lastStep } : {}), status };
}

function descendantsOnlyIndicatorItem(descendants: NonNullable<RunHoldingSignals["descendants"]>): ChatVirtualItem {
  return { key: "narrative-indicator", type: "narrative-indicator", stepCount: 0, status: descendantsRunStatus(descendants) };
}

function sameAgentDisplayState(
  left: Extract<ChatVirtualItem, { type: "message" }>["agentDisplayState"],
  right: Extract<ChatVirtualItem, { type: "message" }>["agentDisplayState"],
): boolean {
  if (left === right) return true;
  if (left?.phase !== right?.phase) return false;
  const leftReason = left?.phase === "errored" ? left.reason : undefined;
  const rightReason = right?.phase === "errored" ? right.reason : undefined;
  return leftReason === rightReason;
}

function sameMessage(left: Message, right: Message): boolean {
  return [
    left.id === right.id,
    left.thread_id === right.thread_id,
    left.role === right.role,
    left.content === right.content,
    left.tool_calls === right.tool_calls,
    left.files_changed === right.files_changed,
    left.cost_usd === right.cost_usd,
    left.tokens_used === right.tokens_used,
    left.timestamp === right.timestamp,
    left.sequence === right.sequence,
    left.attachments === right.attachments,
    left.tool_call_count === right.tool_call_count,
    left.reply_to_message_id === right.reply_to_message_id,
    left.quoted_text === right.quoted_text,
    left.model === right.model,
    left.is_internal === right.is_internal,
    left.systemNotice === right.systemNotice,
    left.actionStop === right.actionStop,
  ].every(Boolean);
}

function sameMessageVirtualItem(left: ChatVirtualItem, right: ChatVirtualItem): boolean {
  return left.type === "message" && right.type === "message" && sameMessage(left.message, right.message) && left.textIsStreaming === right.textIsStreaming && sameAgentDisplayState(left.agentDisplayState, right.agentDisplayState) && sameTurnCounts(left.turnCounts, right.turnCounts);
}

function sameTurnCounts(left: TurnCounts | undefined, right: TurnCounts | undefined): boolean {
  return left?.steps === right?.steps && left?.subagents === right?.subagents;
}

function sameTurnChangesItem(left: ChatVirtualItem, right: ChatVirtualItem): boolean {
  return left.type === "turn-changes" && right.type === "turn-changes" && [left.messageId === right.messageId, left.filesChanged === right.filesChanged, left.isLatestTurn === right.isLatestTurn].every(Boolean);
}

function sameNotices(left: readonly TurnNotice[] = EMPTY_NOTICES, right: readonly TurnNotice[] = EMPTY_NOTICES): boolean {
  return left.length === right.length && left.every((notice, index) => notice === right[index]);
}

function sameNarrativeFlowItem(left: ChatVirtualItem, right: ChatVirtualItem): boolean {
  return left.type === "narrative-flow" && right.type === "narrative-flow" && [left.toolCalls === right.toolCalls, left.hooks === right.hooks, left.approvals === right.approvals, sameNotices(left.notices, right.notices), left.thoughtSegments === right.thoughtSegments, left.streamingText === right.streamingText, left.isAgentRunning === right.isAgentRunning, left.startTime === right.startTime, left.committedAssistantBody === right.committedAssistantBody].every(Boolean);
}

function sameWorkFoldItem(left: ChatVirtualItem, right: ChatVirtualItem): boolean {
  return left.type === "work-fold" && right.type === "work-fold" && [left.messageId === right.messageId, left.messageContent === right.messageContent, left.outcome === right.outcome, left.durationMs === right.durationMs, left.startedAt === right.startedAt, left.endedAt === right.endedAt, left.approvalNote === right.approvalNote, sameNotices(left.notices, right.notices), sameAttentionCalls(left.attentionCalls, right.attentionCalls)].every(Boolean);
}

function sameAttentionCalls(left: readonly AttentionCall[] = NO_ATTENTION_CALLS, right: readonly AttentionCall[] = NO_ATTENTION_CALLS): boolean {
  return left.length === right.length && left.every((call, index) => call.id === right[index]?.id && call.failed === right[index]?.failed && call.needsYou === right[index]?.needsYou);
}

function sameLiveWorkFoldItem(left: ChatVirtualItem, right: ChatVirtualItem): boolean {
  return left.type === "live-work-fold" && right.type === "live-work-fold" && left.startTime === right.startTime;
}

function sameTurnMetaLineItem(left: ChatVirtualItem, right: ChatVirtualItem): boolean {
  return left.type === "turn-meta-line" && right.type === "turn-meta-line" && left.messageId === right.messageId && left.durationMs === right.durationMs && left.startedAt === right.startedAt && left.endedAt === right.endedAt && left.outcome === right.outcome;
}

function sameStillRunningItem(left: ChatVirtualItem, right: ChatVirtualItem): boolean {
  return left.type === "still-running" && right.type === "still-running" && left.messageId === right.messageId
    && left.members.length === right.members.length && left.members.every((member, index) => sameStillRunningMember(member, right.members[index]!));
}

function sameTurnEndNoticeItem(left: ChatVirtualItem, right: ChatVirtualItem): boolean {
  return left.type === "turn-end-notice" && right.type === "turn-end-notice" && left.turnId === right.turnId && left.providerId === right.providerId && sameTurnEndNotice(left.notice, right.notice);
}

function sameNarrativeIndicatorItem(left: ChatVirtualItem, right: ChatVirtualItem): boolean {
  return left.type === "narrative-indicator" && right.type === "narrative-indicator" && [left.status.label === right.status.label, left.status.icon === right.status.icon, left.status.kind === right.status.kind, left.status.tool?.toolName === right.status.tool?.toolName, left.stepCount === right.stepCount, left.lastStep === right.lastStep].every(Boolean);
}

const VIRTUAL_ITEM_EQUALITY: Record<ChatVirtualItem["type"], (left: ChatVirtualItem, right: ChatVirtualItem) => boolean> = {
  "live-turn-header": (left, right) => left.type === "live-turn-header" && right.type === "live-turn-header" && left.startTime === right.startTime && left.foldable === right.foldable,
  message: sameMessageVirtualItem,
  "turn-changes": sameTurnChangesItem,
  "narrative-flow": sameNarrativeFlowItem,
  "work-fold": sameWorkFoldItem,
  "live-work-fold": sameLiveWorkFoldItem,
  "turn-meta-line": sameTurnMetaLineItem,
  "still-running": sameStillRunningItem,
  "narrative-indicator": sameNarrativeIndicatorItem,
  "turn-end-notice": sameTurnEndNoticeItem,
};

function sameVirtualItem(left: ChatVirtualItem | undefined, right: ChatVirtualItem): boolean {
  return left !== undefined && left.key === right.key && left.type === right.type && VIRTUAL_ITEM_EQUALITY[right.type](left, right);
}

function reuseVirtualItems(
  previous: readonly ChatVirtualItem[],
  next: ChatVirtualItem[],
): ChatVirtualItem[] {
  if (previous.length === 0) return next;
  const previousByKey = new Map(previous.map((item) => [item.key, item]));
  let changed = previous.length !== next.length;
  const reused = next.map((item, index) => {
    const prior = previousByKey.get(item.key);
    if (sameVirtualItem(prior, item)) {
      if (previous[index]?.key !== item.key) {
        changed = true;
      }
      return prior!;
    }
    changed = true;
    return item;
  });
  if (!changed) return previous as ChatVirtualItem[];
  return reused;
}

/** Creates a volatile item builder that preserves slot object identity across unchanged inputs. */
export function createVolatileItemsBuilder(): typeof buildVolatileItems {
  let previous: readonly ChatVirtualItem[] = [];
  return (...args) => {
    const next = buildVolatileItems(...args);
    previous = reuseVirtualItems(previous, next);
    return previous as ChatVirtualItem[];
  };
}

/** Creates a virtual item splicer that returns the same array when the splice inputs are unchanged. */
export function createVirtualItemsBuilder(): typeof buildVirtualItems {
  let previousStable: readonly ChatVirtualItem[] | undefined;
  let previousVolatile: readonly ChatVirtualItem[] | undefined;
  let previousHasNarrative: boolean | undefined;
  let previousResponseMessageId: string | undefined;
  let previousResult: readonly ChatVirtualItem[] = [];
  return (stableItems, volatileItems, hasNarrative, responseMessageId) => {
    if (
      previousStable === stableItems &&
      previousVolatile === volatileItems &&
      previousHasNarrative === hasNarrative && previousResponseMessageId === responseMessageId
    ) {
      return previousResult as ChatVirtualItem[];
    }
    previousStable = stableItems;
    previousVolatile = volatileItems;
    previousHasNarrative = hasNarrative;
    previousResponseMessageId = responseMessageId;
    previousResult = reuseVirtualItems(
      previousResult,
      buildVirtualItems(stableItems, volatileItems, hasNarrative, responseMessageId),
    );
    return previousResult as ChatVirtualItem[];
  };
}

/**
 * Combine stable and volatile segments into the final virtual item array.
 * Active narrative can precede only its own persisted response.
 * A new turn without a persisted response appends after the existing conversation.
 */
export function buildVirtualItems(
  stableItems: readonly ChatVirtualItem[],
  volatileItems: readonly ChatVirtualItem[],
  hasNarrative: boolean,
  responseMessageId?: string,
): ChatVirtualItem[] {
  const deduped = dedupeVolatileItems(stableItems, volatileItems);
  if (volatileItems.length === 0 || !hasNarrative || deduped.length === 0) return [...stableItems, ...deduped];
  const assistantIndex = responseMessageId === undefined
    ? -1
    : stableItems.findIndex((item) => item.type === "message" && item.message.id === responseMessageId);
  const assistant = stableItems[assistantIndex];
  if (assistant?.type !== "message" || assistant.message.id !== responseMessageId) return [...stableItems, ...deduped];
  return spliceNarrativeItems(stableItems, deduped, assistantIndex) ?? [...stableItems, ...deduped];
}

function dedupeVolatileItems(stableItems: readonly ChatVirtualItem[], volatileItems: readonly ChatVirtualItem[]): ChatVirtualItem[] {
  const stableKeys = new Set(stableItems.map((item) => item.key));
  return volatileItems.filter((item) => item.type !== "message" || !isAgentDisplayActive(item.agentDisplayState) || !stableKeys.has(item.key));
}

/**
 * A plan-questions message takes the narrative only once its own work fold precedes it.
 * The fold exists only after that turn settles, so a later turn's narrative still appends below the questions.
 */
function isAssistantInsertionPoint(stableItems: readonly ChatVirtualItem[], index: number, replyStart: number): boolean {
  const item = stableItems[index];
  if (item?.type !== "message" || item.message.role !== "assistant") return false;
  if (!isPlanQuestionsMessage(item.message.content)) return true;
  const previous = stableItems[replyStart - 1];
  return previous?.type === "work-fold" && previous.messageId === item.message.id;
}

function isVisualItem(item: ChatVirtualItem | undefined): boolean {
  return item?.type === "message" && item.message.role === "system" && Boolean(item.message.visual);
}

/**
 * A settled answer's visuals sit between its fold and the answer. The live turn goes above them,
 * because a work fold claims its live rows only when they directly follow it.
 */
function replyStartIndex(stableItems: readonly ChatVirtualItem[], assistantIndex: number): number {
  let index = assistantIndex;
  while (isVisualItem(stableItems[index - 1])) index -= 1;
  return index;
}

function isNarrativeHeadItem(item: ChatVirtualItem): boolean {
  // A live visual belongs to the reply, so it sits above the saved answer with the rest of the live turn.
  if (item.type === "live-work-fold" || item.type === "narrative-flow" || isVisualItem(item)) return true;
  return item.type === "message" && item.message.role === "assistant" && isAgentDisplayActive(item.agentDisplayState);
}

/** Rows that close a settled response, which the live status goes below. */
function isTurnFooterItem(item: ChatVirtualItem | undefined, messageId: string): boolean {
  return (item?.type === "turn-meta-line" || item?.type === "still-running" || item?.type === "turn-changes" || item?.type === "turn-end-notice")
    && item.messageId === messageId;
}

function spliceNarrativeItems(stableItems: readonly ChatVirtualItem[], volatileItems: readonly ChatVirtualItem[], assistantIndex: number): ChatVirtualItem[] | undefined {
  const assistantItem = stableItems[assistantIndex];
  const replyStart = replyStartIndex(stableItems, assistantIndex);
  if (!assistantItem || !isAssistantInsertionPoint(stableItems, assistantIndex, replyStart)) return undefined;
  const headItems = volatileItems.filter(isNarrativeHeadItem);
  const indicatorItems = volatileItems.filter((item) => item.type === "narrative-indicator");
  const tailItems = volatileItems.filter((item) => !isNarrativeHeadItem(item) && item.type !== "narrative-indicator");
  // A status under the answer but above its meta line would sit inside the turn it reports on, above its hairline.
  let footerEnd = assistantIndex + 1;
  while (assistantItem.type === "message" && isTurnFooterItem(stableItems[footerEnd], assistantItem.message.id)) footerEnd += 1;
  return [
    ...stableItems.slice(0, replyStart),
    ...headItems,
    ...stableItems.slice(replyStart, assistantIndex),
    assistantItem,
    ...stableItems.slice(assistantIndex + 1, footerEnd),
    ...indicatorItems,
    ...stableItems.slice(footerEnd),
    ...tailItems,
  ];
}
