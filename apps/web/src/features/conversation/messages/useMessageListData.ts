import { useEffect, useMemo, useRef } from "react";
import type { ToolCall } from "@/transport/types";
import { useShallow } from "zustand/shallow";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useIsNoProjectThread, useWorkspaceThread } from "@/features/projects/state/workspace-selectors";
import { useThreadStore } from "@/stores/threadStore";
import { getCanonicalLifecycleTurn, getCanonicalRuntimeTurn, getThreadRuntimePhase, isThreadStopPending } from "@/stores/thread-lifecycle";
import { getThreadRecord, useThreadRecord } from "../state";
import { isConversationVisible } from "../residency/conversation-residency";
import {
  projectCanonicalMessageList,
  type CanonicalMessageProjection,
} from "./canonical-message-projection";
import {
  agentDisplayStateFromRuntimePhase,
  isAgentDisplayActive,
  type AgentDisplayState,
} from "./virtual-items";
import type { Message } from "@/transport/types";
import { useTurnEndings } from "../turn-ending/useTurnEndings";
import { recordOpenParagraphResponses, useObserveParagraphThread } from "../narrative/paragraph-reveal";
import { openResponseKeys } from "../narrative/response-keys";
import type { ThoughtSegment, TurnTiming } from "../narrative/types";
import type { RunHoldingSignals, RunRetry } from "../narrative/run-status";
import { threadAttentionStore } from "@/features/thread-attention/thread-attention-store";

const EMPTY_TOOL_CALLS: ToolCall[] = [];
const EMPTY_TURN_MAP: Record<string, string> = {};
const EMPTY_FILES_CHANGED: Record<string, string[]> = {};
const EMPTY_TURN_TIMING: Readonly<Record<string, TurnTiming>> = {};

function resolveDisplayedThreadId(displayThreadId: string | undefined, activeThreadId: string | null | undefined) {
  return displayThreadId ?? activeThreadId;
}

function isRenderedConversationVisible(
  displayThreadId: string | undefined,
  renderedThreadId: string | null | undefined,
  activeThreadId: string | null | undefined,
) {
  return displayThreadId
    ? isConversationVisible(displayThreadId)
    : renderedThreadId === activeThreadId;
}

function preferCanonical<T>(canonicalValue: T | undefined, legacyValue: T): T {
  return canonicalValue ?? legacyValue;
}

function resolveCanonicalContent(
  projection: CanonicalMessageProjection | undefined,
  legacy: {
    messages: Message[];
    agentDisplayState: AgentDisplayState | undefined;
    agentStartTime: number | undefined;
  },
) {
  return {
    messages: preferCanonical(projection?.messages, legacy.messages),
    agentDisplayState: legacy.agentDisplayState,
    agentStartTime: legacy.agentStartTime,
  };
}

function resolveCanonicalActivity(
  projection: CanonicalMessageProjection | undefined,
  legacy: {
    toolCalls: ToolCall[];
    thoughtSegments: ThoughtSegment[];
  },
) {
  return {
    toolCalls: preferCanonical(projection?.toolCalls, legacy.toolCalls),
    thoughtSegments: preferCanonical(projection?.thoughtSegments, legacy.thoughtSegments),
    turnSummariesByMessageId: projection?.turnSummariesByMessageId,
  };
}

/**
 * The start of the turn that is running, for its "Working for" clock. The local start is the client's receive time:
 * it is reset whenever a turn is sent, so it is never older than the turn, but it restarts after a thread switch or
 * reconnect. The server's start of a canonical turn that is running is stamped later than the send (a queue, the
 * provider's startup, a replay releasing the event) and only exists once the answer streams, so taking it alone reset
 * a clock that had read seconds to "0s" at that moment. The earlier of the two is this turn's start either way.
 */
function resolveAgentStartTime(
  projection: CanonicalMessageProjection | undefined,
  ownsLifecycle: boolean,
  legacyStartTime: number | undefined,
): number | undefined {
  if (ownsLifecycle) return projection?.agentStartTime;
  const running = projection && isAgentDisplayActive(projection.agentDisplayState);
  const serverStartTime = running ? projection.agentStartTime : undefined;
  if (serverStartTime === undefined || legacyStartTime === undefined) return serverStartTime ?? legacyStartTime;
  return Math.min(serverStartTime, legacyStartTime);
}

/**
 * Each settled turn's length and wall-clock bounds. The bounds travel with the length so a replay can count it
 * on the transport's clock, because a length alone is wall time and a paused replay pulls that away from it.
 */
function canonicalTurnTiming(projection: CanonicalMessageProjection | undefined): Readonly<Record<string, TurnTiming>> {
  if (!projection) return EMPTY_TURN_TIMING;
  return Object.fromEntries(Object.entries(projection.turnSummariesByMessageId)
    .map(([messageId, { durationMs, startedAt, endedAt }]) => [messageId, { durationMs, startedAt, endedAt }]));
}

function sameTurnTiming(left: Readonly<Record<string, TurnTiming>>, right: Readonly<Record<string, TurnTiming>>): boolean {
  const ids = Object.keys(right);
  return ids.length === Object.keys(left).length && ids.every((id) => {
    const before = left[id];
    const after = right[id]!;
    return before !== undefined && before.durationMs === after.durationMs && before.startedAt === after.startedAt && before.endedAt === after.endedAt;
  });
}

/** The projection rebuilds on every canonical event; keep the map's identity so the stable transcript stays cached. */
function useStableTurnTiming(next: Readonly<Record<string, TurnTiming>>): Readonly<Record<string, TurnTiming>> {
  const previous = useRef(next);
  if (!sameTurnTiming(previous.current, next)) previous.current = next;
  return previous.current;
}

function resolveCanonicalTurnIdentity(
  projection: CanonicalMessageProjection | undefined,
  legacy: {
    messageId: string;
    responseKey: string;
    responseKeys: Record<string, string>;
  },
) {
  return {
    currentTurnMessageId: preferCanonical(projection?.currentTurnMessageId, legacy.messageId),
    currentTurnResponseKey: preferCanonical(projection?.currentTurnResponseKey, legacy.responseKey),
    assistantResponseKeys: preferCanonical(projection?.assistantResponseKeys, legacy.responseKeys),
  };
}

/** Turn-level states that hold the status line. */
function useRunHoldingSignals(threadId: string | null | undefined, awaitingApproval: boolean, awaitingNativeAnswers: boolean): RunHoldingSignals {
  const awaitingPlanAnswers = useThreadRecord(threadId, (record) => record.planQuestionsStatus === "pending");
  const awaitingAnswers = awaitingPlanAnswers || awaitingNativeAnswers;
  const planning = useWorkspaceThread(threadId, (thread) => thread?.plan_phase === "planning");
  const stopPending = useThreadStore((state) => threadId ? isThreadStopPending(threadId, state.records.get(threadId), state.pendingStopCounts[threadId] ?? 0) : false);
  const compacting = useThreadRecord(threadId, (record) => record.isCompacting);
  // Primitive selectors: an object-returning selector yields a fresh reference per store update and loops rerenders.
  const retryKind = useThreadRecord(threadId, (record): RunRetry["kind"] | undefined =>
    record.rateLimit ? "rate-limited" : record.apiRetry ? "retrying" : undefined);
  const retryErrorStatus = useThreadRecord(threadId, (record) => record.apiRetry?.errorStatus);
  const descendants = threadAttentionStore((state) => {
    const value = threadId ? state.byThreadId[threadId]?.descendants : undefined;
    return value === "none" ? undefined : value;
  });
  const waitingFor = awaitingApproval ? "approval" : awaitingAnswers ? "answers" : undefined;
  return useMemo<RunHoldingSignals>(() => {
    const retry: RunRetry | undefined =
      retryKind === "retrying" ? { kind: "retrying", errorStatus: retryErrorStatus }
        : retryKind === "rate-limited" ? { kind: "rate-limited" }
          : undefined;
    return { stopPending, compacting, retry, ...(waitingFor ? { waitingFor } : {}), ...(planning ? { planning } : {}), ...(descendants ? { descendants } : {}) };
  }, [stopPending, compacting, retryKind, retryErrorStatus, waitingFor, planning, descendants]);
}

/** Reads and normalizes the transcript data needed by the conversation viewport. */
export function useMessageListData(displayThreadId: string | undefined) {
  const activeThreadId = useWorkspaceStore((state) => state.activeThreadId);
  const renderedThreadId = resolveDisplayedThreadId(displayThreadId, activeThreadId);
  // Text rows observe their thread only once they exist, so a first answer that arrives with no row before it needs this.
  useObserveParagraphThread(renderedThreadId);
  const isRenderedVisible = isRenderedConversationVisible(
    displayThreadId,
    renderedThreadId,
    activeThreadId,
  );
  const legacyMessages = useThreadRecord(renderedThreadId, (record) => record.messages);
  const loading = useThreadRecord(renderedThreadId, (record) => record.loading);
  // Once the history is in, whatever text rows exist belongs to the thread as it opened; a response that begins after is new.
  // Read from the store at that moment so this view does not re-render for every delta.
  useEffect(() => {
    if (renderedThreadId && !loading) recordOpenParagraphResponses(renderedThreadId, openResponseKeys(useThreadStore.getState().records.get(renderedThreadId)));
  }, [renderedThreadId, loading]);
  const legacyRuntimePhase = useThreadRecord(renderedThreadId, (record) =>
    renderedThreadId ? getThreadRuntimePhase(renderedThreadId, record) : "idle");
  const canonicalLifecycleTurn = useThreadRecord(renderedThreadId, (record) =>
    renderedThreadId ? getCanonicalLifecycleTurn(renderedThreadId, record) : undefined);
  const canonicalRuntimeTurn = useThreadRecord(renderedThreadId, (record) =>
    renderedThreadId ? getCanonicalRuntimeTurn(renderedThreadId, record) : undefined);
  const turnExecutionId = useThreadRecord(renderedThreadId, (record) => record.turnExecutionId);
  const legacyAgentError = useThreadRecord(renderedThreadId, (record) => record.error);
  const legacyAgentStartTime = useThreadRecord(renderedThreadId, (record) => record.agentStartTime);
  const streamingText = useThreadRecord(renderedThreadId, (record) => record.streaming);
  const responseTextIsStreaming = useThreadRecord(renderedThreadId, (record) => record.responseTextIsStreaming);
  const legacyToolCalls = useThreadRecord(renderedThreadId, (record) => record.toolCalls);
  const legacyThoughtSegments = useThreadRecord(renderedThreadId, (record) => record.thoughtSegments);
  const canonicalAgentState = useThreadRecord(renderedThreadId, (record) => record.canonicalAgent.state);
  const canonicalProjection = useMemo(
    () => renderedThreadId
      ? projectCanonicalMessageList({
          threadId: renderedThreadId,
          state: canonicalAgentState,
          messages: legacyMessages,
          toolCalls: legacyToolCalls,
          thoughtSegments: legacyThoughtSegments,
        })
      : undefined,
    [
      canonicalAgentState,
      legacyMessages,
      legacyThoughtSegments,
      legacyToolCalls,
      renderedThreadId,
    ],
  );
  const turnEndings = useTurnEndings(renderedThreadId, canonicalAgentState);
  const legacyAgentDisplayState = useMemo(
    () => agentDisplayStateFromRuntimePhase(legacyRuntimePhase, legacyAgentError),
    [legacyAgentError, legacyRuntimePhase],
  );
  const canonicalLifecycleProjection = canonicalLifecycleTurn ? canonicalProjection : undefined;
  const visibleLegacyMessages = useMemo(
    () => withoutHiddenMessages(legacyMessages, turnEndings.hiddenMessageIds),
    [legacyMessages, turnEndings.hiddenMessageIds],
  );
  const canonicalContent = resolveCanonicalContent(canonicalLifecycleProjection, {
    messages: visibleLegacyMessages,
    agentDisplayState: legacyAgentDisplayState,
    agentStartTime: resolveAgentStartTime(canonicalProjection, canonicalLifecycleTurn !== undefined, legacyAgentStartTime),
  });
  const turnTimingByMessageId = useStableTurnTiming(canonicalTurnTiming(canonicalProjection));
  const canonicalActivity = resolveCanonicalActivity(canonicalLifecycleProjection, {
    toolCalls: legacyToolCalls ?? EMPTY_TOOL_CALLS,
    thoughtSegments: legacyThoughtSegments,
  });
  const canonicalResponseText = canonicalLifecycleProjection
    ? { streamingText: canonicalLifecycleProjection.streamingText, responseTextIsStreaming: false }
    : { streamingText: canonicalProjection?.streamingText ?? streamingText, responseTextIsStreaming };
  // A No project folder has no Review tab for the turn changes bar to open, so the bar is left out.
  const noProject = useIsNoProjectThread(renderedThreadId);
  const persistedFilesChanged = useThreadStore(
    useShallow((state) => {
      if (!renderedThreadId || noProject) return EMPTY_FILES_CHANGED;
      const record = getThreadRecord(state.records, renderedThreadId);
      if (record.messages.length === 0) return EMPTY_FILES_CHANGED;
      const filesByMessageId: Record<string, string[]> = {};
      for (const message of record.messages) {
        const files = record.persistedFilesChanged[message.id];
        if (files) filesByMessageId[message.id] = files;
      }
      return filesByMessageId;
    }),
  );
  const latestTurnWithChanges = useThreadRecord(renderedThreadId, (record) => record.latestTurnWithChanges);
  const fileEvidenceByExecutionId = useThreadRecord(renderedThreadId, (record) => record.fileEvidence);
  const hasMore = useThreadRecord(renderedThreadId, (record) => record.hasMoreMessages);
  const hasNewer = useThreadRecord(renderedThreadId, (record) => record.hasNewerMessages);
  const isLoadingMore = useThreadRecord(renderedThreadId, (record) => record.isLoadingMore);
  const isLoadingNewer = useThreadRecord(renderedThreadId, (record) => record.isLoadingNewer);
  const loadOlderMessages = useThreadStore((state) => state.loadOlderMessages);
  const loadNewerMessages = useThreadStore((state) => state.loadNewerMessages);
  const approvals = useApprovalStore((state) => state.approvals);
  const docked = useMemo(() => approvals.filter((request) => request.threadId === renderedThreadId && isDockApproval(request)), [approvals, renderedThreadId]);
  const awaitingApproval = useMemo(() => docked.some((request) => request.subject.kind !== "question"), [docked]);
  const awaitingNativeAnswers = useMemo(() => docked.some((request) => request.subject.kind === "question"), [docked]);
  const hooks = useThreadRecord(renderedThreadId, (record) => record.hooks);
  const decidedApprovals = useThreadRecord(renderedThreadId, (record) => record.approvals);
  const holdingSignals = useRunHoldingSignals(renderedThreadId, awaitingApproval, awaitingNativeAnswers);
  const persistedNarrativeByMessage = useThreadRecord(renderedThreadId, (record) => record.narrativeByMessage);
  const legacyCurrentTurnMessageId = useThreadRecord(renderedThreadId, (record) => record.currentTurnMessageId);
  const legacyCurrentTurnResponseKey = useThreadRecord(renderedThreadId, (record) => record.currentTurnResponseKey);
  const legacyAssistantResponseKeys = useThreadRecord(renderedThreadId, (record) => record.assistantResponseKeys);
  const canonicalTurnIdentity = resolveCanonicalTurnIdentity(canonicalLifecycleProjection, {
    messageId: legacyCurrentTurnMessageId,
    responseKey: legacyCurrentTurnResponseKey,
    responseKeys: legacyAssistantResponseKeys,
  });
  const currentTurnMessageIdByThread = useMemo(
    () => renderedThreadId && canonicalTurnIdentity.currentTurnMessageId
      ? { [renderedThreadId]: canonicalTurnIdentity.currentTurnMessageId }
      : EMPTY_TURN_MAP,
    [renderedThreadId, canonicalTurnIdentity.currentTurnMessageId],
  );

  return {
    activeThreadId,
    renderedThreadId,
    isRenderedVisible,
    messages: canonicalContent.messages,
    loading,
    agentDisplayState: canonicalContent.agentDisplayState,
    isAgentRunning: isAgentDisplayActive(canonicalContent.agentDisplayState),
    agentStartTime: canonicalContent.agentStartTime,
    ...canonicalResponseText,
    toolCalls: canonicalActivity.toolCalls,
    thoughtSegments: canonicalActivity.thoughtSegments,
    persistedFilesChanged,
    latestTurnWithChanges,
    hasMore,
    hasNewer,
    isLoadingMore,
    isLoadingNewer,
    loadOlderMessages,
    loadNewerMessages,
    transcriptThreadId: canonicalContent.messages[0]?.thread_id ?? null,
    hooks,
    approvals: decidedApprovals,
    holdingSignals,
    persistedNarrativeByMessage,
    currentTurnMessageId: canonicalTurnIdentity.currentTurnMessageId,
    // Parent content uses the live stream, but its recovered anchors still belong to the canonical turn.
    currentTurnMessageIds: canonicalRuntimeTurn ? canonicalProjection?.currentTurnMessageIds : undefined,
    turnExecutionId,
    currentTurnResponseKey: canonicalTurnIdentity.currentTurnResponseKey,
    assistantResponseKeys: canonicalTurnIdentity.assistantResponseKeys,
    currentTurnMessageIdByThread,
    turnSummariesByMessageId: canonicalActivity.turnSummariesByMessageId,
    turnTimingByMessageId,
    turnEndingsByMessageId: turnEndings.endingsByMessageId,
    fileEvidenceByExecutionId,
  };
}

function withoutHiddenMessages(messages: Message[], hidden: ReadonlySet<string>): Message[] {
  return hidden.size > 0 && messages.some((message) => hidden.has(message.id))
    ? messages.filter((message) => !hidden.has(message.id))
    : messages;
}

/** Normalized thread data consumed by transcript submodules. */
export type MessageListData = ReturnType<typeof useMessageListData>;
import { isDockApproval, useApprovalStore } from "@/stores/approvalStore";
