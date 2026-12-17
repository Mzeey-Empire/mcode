import { create } from "zustand";
import type { Message, ToolCall, HookExecution, PermissionMode, InteractionMode, AttachmentMeta, ToolCallRecord } from "@/transport";
import { toolCallResultStatus } from "@mcode/contracts/models/tool-call-record";
import { TurnAdmissionError, turnAdmissionFailureReason } from "@mcode/shared/turn-admission";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import type { AgentModelState, AgentTurn, CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import type { CanonicalAgentProgressFrame, CanonicalAgentProgressRecovery } from "@mcode/contracts/models/canonical-agent-progress";
import type { CanonicalAgentReconnectRecovery } from "@mcode/contracts/models/canonical-agent-reconnect";
import type { ReasoningLevel } from "@mcode/contracts/models/settings";
import type { MessageMention } from "@mcode/contracts/models/mention";
import type { NarrativeDetailCursor, NarrativeEntry } from "@mcode/contracts/models/narrative-entry";
import type { OrchestrationMode } from "@mcode/contracts/models/enums";
import type { PlanQuestion, PlanAnswer } from "@mcode/contracts/models/plan-questions";
import type { GoalLookupResult } from "@mcode/contracts/models/goal";
import type { PreviewAnnotationBundle } from "@mcode/contracts/models/browser-preview";
import type { SelectedTextComment } from "@mcode/contracts/models/selected-text-comment";
import type { TurnFileEffectSummary } from "@mcode/contracts/models/file-effect";
import type { TurnFileEvidenceEvent } from "@mcode/contracts/models/turn-file-evidence";
import type { TurnRuntimeSnapshot } from "@mcode/contracts/models/turn-runtime";
import type { TurnOutcome } from "@mcode/contracts/models/turn-outcome";
import type { reduceAgentEventBatch } from "@mcode/contracts/compat/agent-model";
import type { DevinMode } from "@mcode/contracts/models/enums";
import { recoverParentNarrative, steeredUserMessages } from "./parent-narrative-recovery";
import { backgroundHeldToolIds, stepsSettledWith, type ToolCallLink } from "@/features/conversation/narrative/background-held-tools";
import { AgentEventSchema } from "@mcode/contracts/events/agent-event";
import { CANONICAL_AGENT_PROGRESS_BATCH_MAX } from "@mcode/contracts/models/canonical-agent-progress";
import { CONTEXT_COMPACTED_NOTICE, MessageSchema } from "@mcode/contracts/models/message";
import { PERMISSION_MODES, INTERACTION_MODES } from "@mcode/contracts/models/enums";
import { ProviderIdSchema } from "@mcode/contracts/models/settings";
import { isGoalOpen } from "@mcode/contracts/models/goal";
import type { ToolKind } from "@mcode/contracts/models/tool-kind";
import { CONVERSATION_HISTORY_PAGE_MAX_BYTES } from "@mcode/contracts/models/conversation-history-page";
import { isSubagentLaunch, toolKindOf } from "@mcode/contracts/compat/tool-kind";
import { mergeSubagentPresentation } from "@mcode/contracts/models/tool-call-record";
import { providerFailureOutcome } from "@mcode/contracts/models/turn-failure";
import { previewAnnotationPageSnapshotName, readPreviewAnnotationBundle } from "@mcode/contracts/models/browser-preview";
import { getTransport, RpcError } from "@/transport";
import { createSubagentLaunchPresentation } from "@/features/conversation/narrative/narrative-builder-helpers";
import { approvalSubjectLabel } from "@/features/conversation/narrative/tool-detail";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { admitQueuedDraftHold } from "@/features/conversation/composer/queue/queued-draft-holds";
import { useQueueStore, type QueuedMessage } from "./queueStore";
import { LruCache } from "@/lib/lru-cache";
import { useTaskStore, coerceTaskStatus } from "./taskStore";
import { usePlanStore } from "./planStore";
import type { TaskItem } from "./taskStore";
import { useToastStore } from "./toastStore";
import { findModelById } from "@/lib/model-registry";
import { createConversationResidency, registerConversationResidency } from "@/features/conversation/residency/conversation-residency";
import {
  clearPendingTurnPersistMessage,
  projectTurnResponse,
  queuePendingTurnPersistMessage,
  resolveTurnPersistLocalMessageId,
  transferTurnResponseMetadata,
} from "./turn-response-projection";
import { shallowEqualBy } from "@/lib/shallowEqualBy";
import {
  forgetScrollTop,
  recallScrollPosition,
} from "@/components/chat/scrollPositionMemory";
import {
  ACTIVE_CONVERSATION_MESSAGE_BYTES,
  CONVERSATION_NARRATIVE_BYTES,
  measureConversationValue,
  selectConversationNarrative,
  selectConversationWindow,
} from "@/features/conversation/hydration/conversation-memory-policy";
import {
  cacheRecord,
  getCachedRecord,
  projectConversationCacheState,
  evictCachedRecord,
  setActiveConversation,
  setConversationTransientTextBytes,
} from "@/features/conversation/hydration/record-cache";
import { isGoalControlCommand } from "@/lib/goal-command";
import { resolveGoalLookupGoal } from "@/lib/goal-lookup";
import { isGoalStatusNotice } from "@/lib/goal-message";
import {
  createThreadHydrator,
  registerThreadHydrator,
  MESSAGE_FETCH_SIZE as HYDRATOR_MESSAGE_FETCH_SIZE,
  type ThreadHydratorWriteState,
} from "@/features/conversation/hydration";
import {
  type ThreadForkMode,
  type ThreadRecord,
  type ThreadSettings,
  providerNoticeSessionId,
  getThreadRecord,
  createEmptyThreadRecord,
  patchThreadRecord,
  deleteThreadRecord,
} from "./thread-record";
import {
  applyCanonicalPushEvents,
  applyCanonicalReconnectRecovery,
  type CanonicalAgentReplica,
} from "./canonical-agent-replica";
import { applyCanonicalProgressFrame, type CanonicalProgressUpdate } from "./canonical-agent-progress";
import { CanonicalProgressBuffer } from "./canonical-progress-buffer";
import { acceptsCanonicalPublicationRoute } from "./canonical-publication-routing";
import { mergeTurnSavingStatus, reconcileSavedTurnStatuses, savingSnapshotPatch } from "./turn-saving-status";
import {
  dispatchAgentEvent,
  hasAgentEventHandler,
  prepareAgentEvent,
  type AgentEventHandlerTable,
} from "./thread-store/agent-event-preflight";
import { stableAgentEventPublications } from "./thread-store/stable-agent-event-publications";
import type { CanonicalPublicationIdentity } from "./thread-store/stable-agent-event-publications";
import { shownLiveFrames } from "./thread-store/shown-live-frames";
import { mergeFileEvidence, recordedEvidencePaths } from "./thread-store/file-evidence";
import {
  hydrateRunningThreads as hydrateRunningThreadRecords,
  transferThreadRuntime as transferOptimisticThreadRuntime,
  type RuntimeHydrationObservation,
} from "./thread-store/runtime";
import {
  resolveAgentGroupLabel,
  taskTextFromToolInput,
  updatePlanTasksFromToolInput,
} from "./thread-store/task-projection";
import { recommendedPlanAnswers } from "./thread-store/plan-questions";
import {
  appendReasoningSegment,
  appendThoughtSegment,
  closeOpenReasoningSegment,
  parseStoredAttachments,
  projectAssistantMessageBoundary,
  projectToolProgress,
} from "./thread-store/narrative-projection";
import { mergeSessionUsage } from "./provider-usage-snapshot";
import { observeQuotaUpdate } from "./providerUsageStore";

import { endedWithoutCompleting, getCanonicalRuntimePhase, getCanonicalRuntimeTurn, getThreadRuntimePhase, isThreadRuntimeActive, phaseForTurnStatus } from "./thread-lifecycle";
import { createFramePacer } from "./frame-pacer";
import { isPlannedRestartNotice } from "@mcode/shared/planned-restart";

function activeCanonicalExecutionId(turn: AgentTurn | undefined): string | undefined {
  if (!turn || (turn.status !== "Pending" && turn.status !== "Running")) return undefined;
  return turn.executionId;
}

function deriveRunningThreadIds(records: Map<string, ThreadRecord>): Set<string> {
  return new Set(
    [...records]
      .filter(([id, record]) => isThreadRuntimeActive(id, record))
      .map(([id]) => id),
  );
}

type PendingCanonicalPublication = {
  readonly event: AgentEvent;
  readonly canonical: CanonicalPublicationIdentity;
};

const CANONICAL_PUBLICATION_INLINE_MAX = 32;
const CANONICAL_PUBLICATION_BURST_WINDOW_MS = 1000;
const CANONICAL_PROGRESS_INLINE_MAX = 16;
const CANONICAL_PROGRESS_MERGE_EVENT_MAX = 64;
const canonicalPublicationPacer = createFramePacer(flushPendingCanonicalPublications);
const canonicalProgressPacer = createFramePacer(flushPendingCanonicalProgress);
let flushingCanonicalProgress = false;
const pendingCanonicalPublications: PendingCanonicalPublication[] = [];
const pendingCanonicalProgressFrames: CanonicalAgentProgressFrame[] = [];
const canonicalPublicationBurstByThread = new Map<string, { readonly startedAt: number; readonly count: number }>();
const canonicalProgressBurstByThread = new Map<string, { readonly startedAt: number; readonly count: number }>();

function flushPendingCanonicalPublications(deadline = Number.POSITIVE_INFINITY): void {
  canonicalPublicationPacer.cancel();
  while (pendingCanonicalPublications.length > 0) {
    const publication = pendingCanonicalPublications.shift();
    if (!publication) continue;
    const state = useThreadStore.getState();
    if (state.records.has(publication.event.threadId) || state.currentThreadId === publication.event.threadId) {
      state.handleAgentEvent(publication.event, publication.canonical);
    }
    if (performance.now() >= deadline) break;
  }
  if (pendingCanonicalPublications.length > 0) canonicalPublicationPacer.schedule();
}

function flushPendingCanonicalProgress(deadline = Number.POSITIVE_INFINITY): void {
  canonicalProgressPacer.cancel();
  flushingCanonicalProgress = true;
  try {
    while (pendingCanonicalProgressFrames.length > 0) {
      const frame = shiftMergedCanonicalProgressFrame();
      if (frame) useThreadStore.getState().handleCanonicalProgress(frame);
      if (performance.now() >= deadline) break;
    }
  } finally {
    flushingCanonicalProgress = false;
  }
  if (pendingCanonicalProgressFrames.length > 0) {
    canonicalProgressPacer.schedule();
    return;
  }
  canonicalProgressBurstByThread.clear();
}

function shiftMergedCanonicalProgressFrame(): CanonicalAgentProgressFrame | undefined {
  const first = pendingCanonicalProgressFrames.shift();
  if (!first || first.phase !== "accepted") return first;
  let merged = first;
  while (pendingCanonicalProgressFrames.length > 0) {
    const next = pendingCanonicalProgressFrames[0];
    if (!next || next.phase !== "accepted" || !canMergeAcceptedProgress(merged, next)) break;
    pendingCanonicalProgressFrames.shift();
    merged = { ...merged, through: next.through, events: [...merged.events, ...next.events] };
  }
  return merged;
}

function canMergeAcceptedProgress(
  left: Extract<CanonicalAgentProgressFrame, { phase: "accepted" }>,
  right: CanonicalAgentProgressFrame,
): right is Extract<CanonicalAgentProgressFrame, { phase: "accepted" }> {
  return right.phase === "accepted"
    && left.threadId === right.threadId
    && left.ownerThreadId === right.ownerThreadId
    && left.epoch === right.epoch
    && left.through === right.from
    && left.events.length + right.events.length <= Math.min(CANONICAL_AGENT_PROGRESS_BATCH_MAX, CANONICAL_PROGRESS_MERGE_EVENT_MAX);
}

function dispatchCanonicalPublicationEvent(event: AgentEvent, canonical: CanonicalPublicationIdentity, forceYield = false): void {
  const shouldYield = forceYield || pendingCanonicalPublications.length > 0 || shouldYieldCanonicalPublication(event.threadId);
  if (shouldYield && hasCanonicalToolProjection(event)) {
    stableAgentEventPublications.acceptCanonical(event, canonical);
    return;
  }
  if (!shouldYield) {
    useThreadStore.getState().handleAgentEvent(event, canonical);
    return;
  }
  pendingCanonicalPublications.push({ event, canonical });
  canonicalPublicationPacer.schedule();
}

function queueCanonicalPublicationEvent(event: AgentEvent, canonical: CanonicalPublicationIdentity): void {
  dispatchCanonicalPublicationEvent(event, canonical, true);
}

function shouldYieldCanonicalPublication(threadId: string): boolean {
  const recentCount = rememberCanonicalPublication(threadId);
  const projectedToolCount = useThreadStore.getState().records.get(threadId)?.toolCalls.length ?? 0;
  return recentCount > CANONICAL_PUBLICATION_INLINE_MAX && projectedToolCount >= CANONICAL_PUBLICATION_INLINE_MAX / 2;
}

function rememberCanonicalPublication(threadId: string): number {
  const now = Date.now();
  const current = canonicalPublicationBurstByThread.get(threadId);
  if (!current || now - current.startedAt > CANONICAL_PUBLICATION_BURST_WINDOW_MS) {
    canonicalPublicationBurstByThread.set(threadId, { startedAt: now, count: 1 });
    return 1;
  }
  const next = { startedAt: current.startedAt, count: current.count + 1 };
  canonicalPublicationBurstByThread.set(threadId, next);
  return next.count;
}

function shouldQueueCanonicalProgress(frame: CanonicalAgentProgressFrame): boolean {
  if (frame.phase !== "accepted") return false;
  if (pendingCanonicalProgressFrames.length > 0) return true;
  const recentCount = rememberCanonicalProgress(frame.threadId);
  return recentCount > CANONICAL_PROGRESS_INLINE_MAX;
}

function rememberCanonicalProgress(threadId: string): number {
  const now = Date.now();
  const current = canonicalProgressBurstByThread.get(threadId);
  if (!current || now - current.startedAt > CANONICAL_PUBLICATION_BURST_WINDOW_MS) {
    canonicalProgressBurstByThread.set(threadId, { startedAt: now, count: 1 });
    return 1;
  }
  const next = { startedAt: current.startedAt, count: current.count + 1 };
  canonicalProgressBurstByThread.set(threadId, next);
  return next.count;
}

function hasCanonicalToolProjection(event: AgentEvent): boolean {
  if (event.type !== "toolUse" && event.type !== "toolResult") return false;
  const toolCallId = event.toolCallId;
  if (!toolCallId) return false;
  const record = useThreadStore.getState().records.get(event.threadId);
  if (!record) return false;
  return Object.values(record.canonicalAgent.state.items).some((item) =>
    item.threadId === event.threadId && canonicalItemMatchesToolCall(item, toolCallId));
}

function canonicalItemMatchesToolCall(
  item: AgentModelState["items"][string],
  toolCallId: string,
): boolean {
  const payload = item.payload as Record<string, unknown>;
  const record = payload.record;
  return item.id === toolCallId
    || payload.nativeItemId === toolCallId
    || (!!record && typeof record === "object" && (record as { id?: unknown }).id === toolCallId);
}

/** True when a canonical batch mutates a parent narrative recovery item. */
function batchTouchesParentNarrative(events: Parameters<typeof reduceAgentEventBatch>[1]): boolean {
  return events.some((event) =>
    event.payload.type === "item.content-appended"
    || (event.payload.type === "item.recorded"
      && (event.payload.item.payload.projection === "narrativeRecovery"
        || event.payload.item.payload.projection === "narrativeRecoveryDiscarded"
        || event.payload.item.payload.projection === "assistantText"
        || event.payload.item.payload.projection === "message")));
}

/**
 * Canonical envelopes carrying numbered renderer-facing publications feed the shared
 * agent-event projection; the publication cursor drops duplicates across replays.
 */
function dispatchCanonicalPublications(events: Parameters<typeof reduceAgentEventBatch>[1], canonical?: { epoch: string; state: AgentModelState }): void {
  const parsedEvents: PendingCanonicalPublication[] = [];
  for (const envelope of events) {
    const event = canonicalPublicationEvent(envelope, canonical?.state);
    if (!event) continue;
    if (!canonical) {
      useThreadStore.getState().handleAgentEvent(event);
      continue;
    }
    parsedEvents.push({ event, canonical: { epoch: canonical.epoch, eventId: envelope.eventId, ownerThreadId: envelope.routing.threadId } });
  }
  dispatchParsedCanonicalPublications(parsedEvents);
}

function canonicalPublicationEvent(
  envelope: Parameters<typeof reduceAgentEventBatch>[1][number],
  state?: AgentModelState,
): AgentEvent | null {
  if (envelope.payload.type !== "publication.recorded") return null;
  const parsed = AgentEventSchema().safeParse(envelope.payload.event);
  if (!parsed.success || !acceptsCanonicalPublicationRoute(parsed.data, envelope, state)) return null;
  return { ...parsed.data, publicationId: envelope.payload.publicationId };
}

function dispatchParsedCanonicalPublications(parsedEvents: readonly PendingCanonicalPublication[]): void {
  const inline = parsedEvents.length <= CANONICAL_PUBLICATION_INLINE_MAX && pendingCanonicalPublications.length === 0;
  for (const publication of parsedEvents) {
    if (inline) dispatchCanonicalPublicationEvent(publication.event, publication.canonical);
    else queueCanonicalPublicationEvent(publication.event, publication.canonical);
  }
}

function shouldBufferCanonicalProgress(
  buffer: CanonicalProgressBuffer,
  frame: CanonicalAgentProgressFrame,
): boolean {
  return frame.phase !== "recovery" && buffer.buffer(frame);
}

function shouldDeferCanonicalProgress(frame: CanonicalAgentProgressFrame): boolean {
  if (flushingCanonicalProgress) return false;
  return frame.phase !== "accepted" && pendingCanonicalProgressFrames.length > 0 || shouldQueueCanonicalProgress(frame);
}

function queueCanonicalProgressFrame(frame: CanonicalAgentProgressFrame): void {
  pendingCanonicalProgressFrames.push(frame);
  canonicalProgressPacer.schedule();
}

function canReceiveCanonicalProgress(
  state: ThreadState,
  threadId: string,
  isDisplayConversationLeased: (threadId: string) => boolean,
): boolean {
  return state.records.has(threadId) || state.currentThreadId === threadId || isDisplayConversationLeased(threadId);
}

function flushCanonicalPublicationOrderFor(frame: CanonicalAgentProgressFrame): void {
  if (frame.phase === "recovery") {
    flushPendingCanonicalPublications();
  }
}

function preserveRunningThreadIds(previous: Set<string>, next: Set<string>): Set<string> {
  return previous.size === next.size && [...next].every((id) => previous.has(id)) ? previous : next;
}

export type { ThreadSettings } from "./thread-record";

/** In-memory Recap cache entry for one thread, reset when the app restarts. */
export interface ThreadRecapCacheEntry {
  text: string;
  signature: string;
  coveredMessageId: string;
  generatedAt: string;
  lastAutoGeneratedAt?: string;
}

/** Result of one directional history request. */
export type HistoryPageLoadResult = "loaded" | "skipped" | "failed";

/**
 * How a store send settled. A rejected send carries the server's reason itself, because the
 * thread record may already belong to the canonical turn that admitted the prompt, or to a
 * newer prompt, and then keeps no send error. `failureDetail` is null only for a resend another
 * window already sent, which is not a failure the user needs to see.
 */
export type SendMessageOutcome =
  | { sent: true }
  | { sent: false; failureDetail: string | null };

interface ThreadState {
  records: Map<string, ThreadRecord>;
  currentThreadId: string | null;
  runningThreadIds: Set<string>;
  /** Number of Stop RPCs that have started but have not settled, keyed by thread. */
  pendingStopCounts: Record<string, number>;
  /** In-memory Recap cache keyed by thread id. */
  recapByThread: Record<string, ThreadRecapCacheEntry>;
  /** Cache for tool call records to avoid re-fetching from server. */
  toolCallRecordCache: LruCache<string, ToolCallRecord[]>;
  /**
   * Transient set of assistant-message IDs whose plan-questions block was
   * JUST marked answered via the `plan.answered` push channel. Used by
   * the AnsweredSummary marker to play a one-shot echo animation. Entries
   * are removed automatically ~800ms after they are added so the pulse
   * does NOT replay when a thread reloads later.
   */
  recentlyAnsweredPlanMessageIds: Set<string>;

  /** Store tool call records in the cache. */
  cacheToolCallRecords: (key: string, records: ToolCallRecord[]) => void;
  /** Retrieve cached tool call records, or null if not cached. */
  getCachedToolCallRecords: (key: string) => ToolCallRecord[] | null;
  /** Evict the entire tool call record cache. Records are re-fetched on next expand. */
  clearToolCallRecordCache: () => void;
  /** Apply automatic pressure to conversation caches. */
  applyConversationMemoryPressure: (level: "warning" | "critical") => void;

  // Message actions
  loadOlderMessages: (threadId: string) => Promise<HistoryPageLoadResult>;
  loadNewerMessages: (threadId: string) => Promise<HistoryPageLoadResult>;
  sendMessage: (threadId: string, content: string, model?: string, permissionMode?: PermissionMode, attachments?: AttachmentMeta[], displayContent?: string, reasoningLevel?: ReasoningLevel, provider?: string, thinking?: boolean, fastMode?: boolean, replyToMessageId?: string, quotedText?: string, mentions?: MessageMention[], previewAnnotations?: PreviewAnnotationBundle, goalObjective?: string, orchestrationMode?: OrchestrationMode, selectedTextComments?: SelectedTextComment[], approvalReviewMode?: import("@mcode/contracts/models/enums").ApprovalReviewMode, devinMode?: DevinMode, messageId?: string, resendOfSteerId?: string, planCommentIds?: string[]) => Promise<SendMessageOutcome>;
  /** Remove one durably cancelled message from the resident thread transcript. */
  removePersistedMessage: (threadId: string, messageId: string) => void;
  stopAgent: (threadId: string) => Promise<void>;
  /** Apply server-authoritative assistant-text saving state for one active execution. */
  setTurnSavingStatus: (status: import("@mcode/contracts/models/turn-runtime").TurnSavingStatus) => void;
  /** Apply one authoritative runtime snapshot without replacing other running threads. */
  applyThreadRuntimeSnapshot: (snapshot: TurnRuntimeSnapshot) => void;
  /**
   * Atomically move optimistic first-turn runtime state to the persisted thread identity.
   * Pass `runtimeKnown: false` when no server runtime snapshot identifies the turn.
   */
  transferThreadRuntime: (placeholderId: string, persistedId: string, options?: { runtimeKnown: boolean }) => void;
  /** Reconcile server runtime snapshots while preserving locally advanced state. */
  hydrateRunningThreads: (ids: string[], observed?: ReadonlyMap<string, RuntimeHydrationObservation>) => void;
  /** Restore authoritative per-thread execution snapshots during reconnect. */
  hydrateThreadRuntimes: (
    snapshots: import("@mcode/contracts/models/turn-runtime").TurnRuntimeSnapshot[],
    observed?: ReadonlyMap<string, RuntimeHydrationObservation>,
  ) => void;
  addMessage: (message: Message) => void;
  clearMessages: () => void;
  /** Deactivate the selected conversation and invalidate any active hydration commit. */
  deactivateConversation: () => void;
  /** Set questions received from the model and show the wizard. */
  setPlanQuestions: (threadId: string, questions: PlanQuestion[]) => void;
  /**
   * Apply the stored question batch from a plan snapshot. `revision` is the question state the
   * snapshot was requested against; any local change since then makes the snapshot stale and it is dropped.
   * A null batch closes a dock the server no longer has pending.
   */
  reconcilePlanQuestions: (
    threadId: string,
    revision: number,
    pending: { assistantMessageId: string; questions: PlanQuestion[] } | null,
  ) => void;
  /** Record the user's answer for one question. */
  setPlanAnswer: (threadId: string, questionId: string, answer: PlanAnswer) => void;
  /** Navigate to a specific question index. */
  setActiveQuestionIndex: (threadId: string, index: number) => void;
  /** Submit all answers to the server and dismiss the wizard. */
  submitPlanAnswers: (threadId: string) => Promise<void>;
  /** Reset plan question state for a thread (called on clear/reload). */
  clearPlanQuestions: (threadId: string) => void;
  /**
   * Record that the plan-questions block on `assistantMessageId` has been
   * answered server-side, and dismiss the wizard for that thread. Wired to
   * the `plan.answered` push channel from `ws-events.ts`.
   */
  markPlanAnswered: (threadId: string, assistantMessageId: string) => void;
  /**
   * Same settle semantics as `markPlanAnswered` (adds to the answered set,
   * dismisses the wizard) but intentionally skips the
   * recentlyAnsweredPlanMessageIds add — dismiss is not submission, so the
   * AnsweredSummary echo animation must not play. Wired to the
   * `plan.dismissed` push channel.
   */
  markPlanDismissed: (threadId: string, assistantMessageId: string) => void;
  /** Add a new pending permission request for a thread. */
  /** Mark a permission request as settled with its decision. */
  handleAgentEvent: (event: AgentEvent, canonicalPublication?: CanonicalPublicationIdentity) => void;
  /** Shared web and Electron progress receiver. */
  handleCanonicalProgress: (frame: CanonicalAgentProgressFrame) => void;
  /** Fence concurrent pushes until subscription recovery is installed. */
  beginCanonicalRecovery: (threadIds: readonly string[]) => symbol;
  /** Release the recovery fence and then apply buffered pushes. */
  finishCanonicalRecovery: (token: symbol) => void;
  /** Install ordered canonical reconnect results before later push revisions. */
  applyCanonicalReconnectRecoveries: (
    recoveries: readonly (CanonicalAgentReconnectRecovery | CanonicalAgentProgressRecovery)[],
  ) => void;
  /** Apply one committed canonical push batch to its thread replica. */
  handleCanonicalAgentEvents: (
    threadId: string,
    events: readonly CanonicalAgentEventEnvelope[],
  ) => void;
  /** Refresh the provider-neutral goal lookup for a thread and update cached thread state. */
  refreshThreadGoal: (threadId: string) => Promise<GoalLookupResult>;
  /** Clear the active goal through the app RPC and update cached thread state. */
  clearThreadGoal: (threadId: string) => Promise<GoalLookupResult>;

  /** Fetch one bounded persisted-detail window for a rendered assistant message. */
  loadNarrativeForMessage: (messageId: string, threadId?: string, options?: { continue?: boolean }) => Promise<void>;
  /** Return whether a complete narrative payload has been loaded for a message. */
  isNarrativeLoaded: (threadId: string, messageId: string) => boolean;
  /** Drop the cached narrative for a message and revoke any pending detail window. */
  evictNarrativeForMessage: (messageId: string, threadId?: string) => void;

  /** Handle server-side tool call persistence confirmation. */
  handleTurnPersisted: (payload: {
    threadId: string;
    messageId: string | null;
    settledMessage: { id: string; sequence: number } | null;
    turnId?: string | null;
    executionId?: string | null;
    outcome?: TurnOutcome | null;
    toolCallCount: number;
  }) => void;
  /** Apply one execution's file evidence; a resolved execution never returns to pending. */
  handleTurnFileEvidence: (event: TurnFileEvidenceEvent) => void;
  /** Apply a monotonic live file-effect update for one thread. */
  handleFileEffectsUpdated: (
    threadId: string,
    turnId: string,
    summary: TurnFileEffectSummary,
  ) => void;
  /**
   * Append a persisted server notice, such as a revert receipt, once. Threads
   * without a loaded tail, or still loading one, are skipped, because appending
   * mid-load would make the load discard itself. Callers retry after the load.
   */
  appendServerNotice: (threadId: string, message: Message) => void;
  /** Clear the interrupt file-notice banner for one thread (user dismissed). */
  clearInterruptStopFileNotice: (threadId: string) => void;

  /** Set or clear fork mode for a thread. */
  setForkMode: (threadId: string, state: ThreadForkMode | null) => void;

  // Per-thread settings
  /** Return current settings for a thread, preferring in-memory overrides over DB-persisted values. */
  getThreadSettings: (threadId: string) => ThreadSettings;
  /** Merge partial settings and persist to server. Resolves to false if RPC fails or patch is empty. */
  setThreadSettings: (threadId: string, settings: Partial<ThreadSettings>) => Promise<boolean>;
  /** Merge partial settings that the server already persisted, without another RPC. */
  applyPersistedThreadSettings: (threadId: string, settings: Partial<ThreadSettings>) => void;
  /** Cache a successful thread Recap generation result for the current app session. */
  recordThreadRecapGeneration: (input: {
    threadId: string;
    text: string;
    signature: string;
    coveredMessageId: string;
    generatedAt: string;
    source: "manual" | "automatic";
  }) => void;
  /** Remove all per-thread state for a deleted thread. Clears visible-thread globals when the deleted thread is the current one. */
  clearThreadState: (threadId: string) => void;
  /** Batch variant of clearThreadState. Prunes all IDs in a single Zustand set() call to avoid N sequential re-renders. Used by deleteWorkspace. */
  clearThreadStateMany: (threadIds: string[]) => void;
}

/** Pending dequeue timers per thread, so duplicate turnComplete events don't double-dequeue. */
const dequeueTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Module-level detail-window bookkeeping. It stays outside Zustand because it
 * coordinates requests without changing transcript render state. Loaded detail
 * stays on the record until the narrative byte budget trims it or the thread is
 * cleared, so revisiting a turn or switching threads does not refetch it.
 */
const narrativeInflight = new Map<string, Promise<void>>();
const narrativeGeneration = new Map<string, number>();
const narrativeCursor = new Map<string, NarrativeDetailCursor>();
/** Detail windows that ended before their effective limit. */
const narrativeLoaded = new Set<string>();
const NARRATIVE_DETAIL_LIMIT = 100;

function narrativeKey(threadId: string, messageId: string): string {
  return `${threadId}\u0000${messageId}`;
}

function revokeNarrativeLoadState(key: string): void {
  narrativeGeneration.set(key, (narrativeGeneration.get(key) ?? 0) + 1);
  narrativeInflight.delete(key);
  narrativeCursor.delete(key);
  narrativeLoaded.delete(key);
}

function clearNarrativeLoadState(threadId: string): void {
  const prefix = `${threadId}\u0000`;
  const keys = new Set([
    ...narrativeLoaded,
    ...narrativeInflight.keys(),
    ...narrativeGeneration.keys(),
    ...narrativeCursor.keys(),
  ]);
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue;
    revokeNarrativeLoadState(key);
  }
}

type NarrativeBatch = NonNullable<ThreadRecord["narrativeByMessage"][string]>;

interface NarrativeLoadContext {
  cacheKey: string;
  message: Message;
  generation: number;
  detailAfter: NarrativeDetailCursor | undefined;
  /** True while the record still holds merged detail for this message. */
  hasDetail: boolean;
}

function resolveNarrativeLoadContext(
  records: Map<string, ThreadRecord>,
  threadId: string,
  messageId: string,
): NarrativeLoadContext | null {
  const current = records.get(threadId);
  if (!current) return null;
  const message = current.messages.find((candidate) => candidate.id === messageId);
  if (!message) return null;
  const cacheKey = narrativeKey(threadId, messageId);
  return {
    cacheKey,
    message,
    generation: narrativeGeneration.get(cacheKey) ?? 0,
    detailAfter: narrativeCursor.get(cacheKey),
    hasDetail: current.narrativeByMessage[messageId] != null,
  };
}

function isCurrentNarrativeGeneration(cacheKey: string, generation: number): boolean {
  return (narrativeGeneration.get(cacheKey) ?? 0) === generation;
}

function recordNarrativeWindowCursor(cacheKey: string, entries: readonly NarrativeEntry[]): void {
  if (entries.length < NARRATIVE_DETAIL_LIMIT) {
    narrativeLoaded.add(cacheKey);
    narrativeCursor.delete(cacheKey);
    return;
  }
  const last = entries.at(-1);
  if (last) narrativeCursor.set(cacheKey, narrativeEntryCursor(last));
}

function narrativeRecordWithMessage(
  records: Map<string, ThreadRecord>,
  threadId: string,
  messageId: string,
): ThreadRecord | null {
  const current = records.get(threadId);
  return current?.messages.some((message) => message.id === messageId) ? current : null;
}

function narrativeEntryId(entry: NarrativeEntry): string {
  return entry.kind === "assistantMessage" ? entry.messageId : entry.record.id;
}

function narrativeEntryCursor(entry: NarrativeEntry): NarrativeDetailCursor {
  return {
    sequence: entry.sequence,
    sortOrder: entry.sortOrder,
    kind: entry.kind,
    id: narrativeEntryId(entry),
  };
}

function mergeNarrativeEntries(
  existing: NarrativeBatch | undefined,
  entries: readonly NarrativeEntry[],
): NarrativeBatch {
  const tools = new Map(existing?.tools.map((record) => [record.id, record]));
  const thoughts = new Map(existing?.thoughts.map((record) => [record.id, record]));
  const hooks = new Map(existing?.hooks.map((record) => [record.id, record]));
  const approvals = new Map(existing?.approvals.map((record) => [record.id, record]));
  for (const entry of entries) {
    if (entry.kind === "toolCall") tools.set(entry.record.id, entry.record);
    if (entry.kind === "narrationSegment") thoughts.set(entry.record.id, entry.record);
    if (entry.kind === "hook") hooks.set(entry.record.id, entry.record);
    if (entry.kind === "approval") approvals.set(entry.record.id, entry.record);
  }
  const ordered = <T extends { id: string; sort_order: number }>(records: Iterable<T>): T[] =>
    [...records].sort((left, right) => left.sort_order - right.sort_order || left.id.localeCompare(right.id));
  return {
    tools: ordered(tools.values()),
    thoughts: ordered(thoughts.values()),
    hooks: ordered(hooks.values()),
    approvals: ordered(approvals.values()),
  };
}

function clearDequeueTimer(threadId: string) {
  const timer = dequeueTimers.get(threadId);
  if (timer) {
    clearTimeout(timer);
    dequeueTimers.delete(threadId);
  }
}

function hasPendingPlanQuestions(threadId: string): boolean {
  return getThreadRecord(useThreadStore.getState().records, threadId).planQuestionsStatus === "pending";
}

type ThreadExecutionState = Pick<ThreadState, "records" | "runningThreadIds" | "pendingStopCounts">;

/** Return true while a thread owns an active or optimistic turn. */
export function isThreadExecuting(
  threadId: string,
  threadState: ThreadExecutionState = useThreadStore.getState(),
): boolean {
  const record = threadState.records.get(threadId);
  const canonicalPhase = record ? getCanonicalRuntimePhase(threadId, record) : null;
  if (canonicalPhase !== null) return isExecutingPhase(canonicalPhase);
  if (record?.runtimePhase === "cancelled") return false;
  if ((threadState.pendingStopCounts[threadId] ?? 0) > 0) return true;
  return threadState.runningThreadIds.has(threadId)
    || isExecutingPhase(record?.runtimePhase);
}

function isExecutingPhase(phase: ThreadRecord["runtimePhase"] | undefined): boolean {
  return phase === "running" || phase === "finalizing";
}

/** Active execution and pending Stop IDs, with canonical terminal state taking precedence. */
export function getExecutingThreadIds(threadState: ThreadExecutionState): string[] {
  const candidates = new Set([...threadState.runningThreadIds, ...Object.keys(threadState.pendingStopCounts)]);
  return [...candidates].filter((threadId) => isThreadExecuting(threadId, threadState));
}

/** Whether the user has input queued on a thread: waiting, being sent, or open in the editor. */
function hasQueuedInput(threadId: string): boolean {
  const queue = useQueueStore.getState();
  return Boolean(queue.queues[threadId]?.length)
    || Boolean(queue.inFlightQueuedMessages[threadId])
    || queue.editingThreadId === threadId;
}

function canAutoDrainQueuedMessage(threadId: string): boolean {
  const threadExists = useWorkspaceStore.getState().threads.some(
    (thread) => thread.id === threadId && thread.deleted_at == null,
  );
  if (!threadExists || isThreadExecuting(threadId)) return false;
  const queueState = useQueueStore.getState();
  return !queueState.autoDrainSuppressedThreadIds.has(threadId)
    && queueState.editingThreadId !== threadId
    && !hasPendingPlanQuestions(threadId);
}

function pauseRejectedQueuedSend(threadId: string, error: unknown): void {
  if (!useQueueStore.getState().inFlightQueuedMessages[threadId]) return;
  const reason = turnAdmissionFailureReason(error);
  const pauseReasons = {
    busy: "Thread busy",
    pending_mutation: "Update in progress",
    stopped: "Turn stopped",
    unavailable: "Provider unavailable",
  };
  useQueueStore.getState().suppressAutoDrain(threadId, reason ? pauseReasons[reason] : "Could not send");
}

/** Reduces a rejected send to the message a user can act on, without the error class prefix. */
function sendFailureDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Raises the one notice a failed send shows; the transcript keeps no inline send error. */
export function showSendFailureToast(detail: string | null): void {
  useToastStore.getState().show({
    kind: "failed",
    title: "Could not send message",
    meta: detail ?? "Message dispatch failed",
  });
}

/**
 * Sends a claimed queue item and settles its lease. A resend reuses the replacement id the
 * server issued, so admission can claim the held steer it replaces. An entry holding draft
 * elements sends with its own id, the id the draft holds them under, so a later session can
 * ask the server whether it was admitted.
 */
export async function sendQueuedMessage(threadId: string, message: QueuedMessage): Promise<void> {
  const resendOfSteerId = message.steer?.state === "resend" ? message.steer.resendOfSteerId : undefined;
  const sendsWithEntryId = Boolean(resendOfSteerId) || message.holdsDraftElements === true;
  try {
    const outcome = await useThreadStore.getState().sendMessage(
      threadId,
      message.content,
      message.model || undefined,
      message.permissionMode,
      message.attachments.length > 0 ? message.attachments : undefined,
      message.displayContent,
      message.reasoningLevel,
      message.provider,
      message.thinking,
      message.fastMode,
      undefined,
      undefined,
      message.mentions,
      message.previewAnnotations,
      message.goalObjective,
      message.orchestrationMode,
      undefined,
      message.approvalReviewMode,
      message.devinMode,
      sendsWithEntryId ? message.id : undefined,
      resendOfSteerId,
    );
    if (outcome.sent) admitQueuedDraftHold(message.id);
    // A resend another window already sent has no failure detail; that outcome is not a failure.
    else if (outcome.failureDetail) showSendFailureToast(outcome.failureDetail);
    useQueueStore.getState().settleQueuedDispatch(threadId, message.id, outcome.sent);
  } catch (error) {
    pauseRejectedQueuedSend(threadId, error);
    showSendFailureToast(sendFailureDetail(error));
    useQueueStore.getState().settleQueuedDispatch(threadId, message.id, false);
  }
}

/**
 * Resume auto-drain for a thread that was paused while the user edited a
 * queued message. Schedules the same 400ms-delayed check used when a turn
 * completes. No-op when the thread is busy or the queue is empty.
 */
export function scheduleDrainAfterEdit(threadId: string): void {
  if (useQueueStore.getState().autoDrainSuppressedThreadIds.has(threadId)) return;
  if (hasPendingPlanQuestions(threadId)) return;
  clearDequeueTimer(threadId);
  const timer = setTimeout(() => {
    dequeueTimers.delete(threadId);
    if (!canAutoDrainQueuedMessage(threadId)) return;
    const next = useQueueStore.getState().claimNextQueuedMessage(threadId);
    if (next) void sendQueuedMessage(threadId, next);
  }, 400);
  dequeueTimers.set(threadId, timer);
}

/**
 * Shallow-clone a thread record's ephemeral streaming fields for a new turn.
 */
function resetTurnEphemeral(_rec: ThreadRecord): Partial<ThreadRecord> {
  return {
    streaming: "",
    streamingPreview: "",
      responseTextIsStreaming: false,
    toolCalls: [],
    thoughtSegments: [],
    hooks: [],
    approvals: [],
    currentTurnMessageId: "",
    currentTurnResponseKey: "",
    fileEffectTurnId: "",
    savingStatus: null,
  };
}

/**
 * A turn the client did not start, such as the reply Claude opens after a background task, never
 * delivers turnStarted, so nothing else clears the settled turn's live rows. That turn's fold is
 * already in `narrativeByMessage`; left here, its rows would render as the new turn's fold.
 */
function succeedingTurnReset(record: ThreadRecord, executionId: string | undefined): Partial<ThreadRecord> {
  if (!executionId || record.turnExecutionId === null || record.turnExecutionId === executionId) return {};
  return { toolCalls: [], thoughtSegments: [], hooks: [], approvals: [], turnExecutionId: executionId };
}

/**
 * A live turn the client did not start, such as Plan Implement, also needs its own response and
 * clock. Otherwise the settled turn's answer stays the current response, so the new rows render
 * above the new prompt and the timer counts from the settled turn's start.
 */
function succeedingTurnClaim(threadId: string, record: ThreadRecord, turn: AgentTurn | undefined): Partial<ThreadRecord> {
  const reset = succeedingTurnReset(record, turn?.executionId);
  if (reset.turnExecutionId === undefined || activeCanonicalExecutionId(turn) !== reset.turnExecutionId) return reset;
  return { ...reset, currentTurnMessageId: "", currentTurnResponseKey: createTurnResponseKey(threadId), agentStartTime: Date.now() };
}

function shouldFlushCanonicalText(frame: CanonicalAgentProgressFrame, state: AgentModelState): boolean {
  return frame.phase === "recovery" || Object.values(state.turns).some((turn) =>
    turn.threadId === frame.threadId && turn.status !== "Pending" && turn.status !== "Running");
}

function canonicalProgressNeedsProjection(previous: AgentModelState, update: CanonicalProgressUpdate): boolean {
  // First live effects can arrive after the same events were installed from saved history.
  return update.replica.state !== previous || update.publications.length > 0;
}

function shouldSkipNarrativeLoad(cacheKey: string, hasDetail: boolean, options?: { continue?: boolean }): boolean {
  return hasDetail && !options?.continue || narrativeLoaded.has(cacheKey) && hasDetail;
}

function discardLostProgress(record: ThreadRecord): Partial<ThreadRecord> {
  const volatileMessageIds = new Set([...record.pendingTurnPersistMessageIds, record.currentTurnMessageId]
    .filter((id) => id.length > 0 && !record.serverMessageIds[id]));
  return {
    ...resetTurnEphemeral(record), runtimePhase: "interrupted", savingStatus: null, savingStatuses: [],
    messages: record.messages.filter((message) => !volatileMessageIds.has(message.id)),
    pendingTurnPersistMessageIds: [],
  };
}

function canonicalSavedMessageIds(record: ThreadRecord): Record<string, string> {
  const ids: Record<string, string> = {};
  for (const item of Object.values(record.canonicalAgent.durableState.items)) {
    if (item.payload.projection !== "message") continue;
    const parsed = MessageSchema().safeParse(item.payload.message);
    if (parsed.success) ids[parsed.data.id] = parsed.data.id;
  }
  return ids;
}

function canonicalSavedMessagesChanged(frame: CanonicalAgentProgressFrame, previous: ThreadRecord): boolean {
  if (frame.phase === "recovery") return true;
  if (frame.phase !== "saved") return false;
  const items = previous.canonicalAgent.durableState.items;
  return frame.events.some((event) => {
    if (event.payload.type === "item.recorded") {
      return event.payload.item.payload.projection === "message"
        || items[event.payload.item.id]?.payload.projection === "message";
    }
    return event.routing.itemId !== undefined && items[event.routing.itemId]?.payload.projection === "message";
  });
}

function drainedSavingEpoch(frame: CanonicalAgentProgressFrame, previous: ThreadRecord): string | undefined {
  const previousEpoch = previous.canonicalAgent.progress?.epoch;
  // A loss-free generation replacement follows the server's durable barrier.
  return frame.phase === "recovery" && frame.loss === "none" && previousEpoch !== frame.epoch ? previousEpoch : undefined;
}

function hasDurablySettledExecution(threadId: string, record: ThreadRecord, executionId: string): boolean {
  const turn = getCanonicalRuntimeTurn(threadId, record);
  if (!turn || turn.executionId !== executionId || turn.status === "Pending" || turn.status === "Running") return false;
  const replica = record.canonicalAgent;
  const progress = replica.progress;
  return !replica.recoveryRequired && progress !== null && progress.savedThrough === progress.acceptedThrough;
}

function hasPendingConversationResults(record: ThreadRecord): boolean {
  return record.optimisticUserMessageId !== null
    || record.planQuestionsStatus === "pending"
    || record.pendingTurnPersistMessageIds.length > 0
    || record.savingStatus !== null
    || record.savingStatuses.length > 0
    || record.pendingSavingStatuses.length > 0
    || record.toolCalls.some((tool) => !tool.isComplete);
}

/**
 * Resolve the client-side message id that should receive a `turn.persisted`
 * payload. Never uses {@link ThreadRecord.currentTurnMessageId} alone because
 * auto-dequeue can advance it before the prior turn's async snapshot finishes.
 */
/**
 * Ensure the transcript contains an assistant row for persisted turn metadata.
 * Tools-only turns may materialize on the server without a client `session.message`.
 */
function ensureAssistantMessageForTurnPersist(
  rec: ThreadRecord,
  threadId: string,
  localMessageId: string,
  content = "",
): Message[] | undefined {
  if (rec.messages.some((m) => m.id === localMessageId)) {
    return undefined;
  }
  const placeholder: Message = {
    id: localMessageId,
    thread_id: threadId,
    role: "assistant",
    content,
    tool_calls: null,
    files_changed: null,
    cost_usd: null,
    tokens_used: null,
    timestamp: new Date().toISOString(),
    sequence: rec.messages.length + 1,
    attachments: null,
    model: null,
  };
  const { messages } = capMessages([...rec.messages, placeholder]);
  return messages;
}

/** Returns a React key shared by the live and just-persisted final response. */
function createTurnResponseKey(threadId: string): string {
  return `turn-response:${threadId}:${crypto.randomUUID()}`;
}

/**
 * Resolve the response key for a newly persisted assistant message and the
 * live key for any follow-up streaming in the same turn.
 *
 * A turn can persist multiple assistant messages (e.g. Codex narration
 * between tool batches plus the final response). The live key may only be
 * claimed once — handing it to a second message would give two React siblings
 * the same key — so the live key rotates after each claim, and a key already
 * claimed by another message is never reused.
 */
function claimTurnResponseKey(
  rec: ThreadRecord,
  threadId: string,
  messageId: string,
): { responseKey: string; nextLiveKey: string } {
  const existing = rec.assistantResponseKeys[messageId];
  if (existing) {
    // Redelivered message: keep its key and leave the live key untouched.
    return {
      responseKey: existing,
      nextLiveKey: rec.currentTurnResponseKey || createTurnResponseKey(threadId),
    };
  }
  const liveKey = rec.currentTurnResponseKey;
  const liveKeyClaimed =
    liveKey !== "" && Object.values(rec.assistantResponseKeys).includes(liveKey);
  const responseKey =
    liveKey && !liveKeyClaimed ? liveKey : createTurnResponseKey(threadId);
  return { responseKey, nextLiveKey: createTurnResponseKey(threadId) };
}

/**
 * Extract the harness-assigned task id from a `TaskCreate` result line such as
 * "Task #1 created successfully: ...". Returns null when no id is present.
 */
function parseHarnessTaskId(output: string): string | null {
  const match = /#(\d+)/.exec(output);
  return match ? match[1] : null;
}

/**
 * Returns how many Agent (subagent) tool calls are still in flight for status UI.
 */
export function countActiveSubagentCalls(calls: ToolCall[] | undefined): number {
  if (!calls?.length) return 0;
  let n = 0;
  for (const tc of calls) {
    if (isSubagentLaunch(tc) && !tc.isComplete) n++;
  }
  return n;
}

/** Number of messages to fetch per directional pagination request. */
export const HISTORY_PAGE_SIZE = 25;

/** Maximum messages kept in the in-memory sliding window. */
export const MESSAGE_WINDOW_SIZE = 200;

/** Initial message fetch size per thread. */
export const MESSAGE_FETCH_SIZE = HYDRATOR_MESSAGE_FETCH_SIZE;

const DEFAULT_THREAD_SETTINGS: ThreadSettings = {
  permissionMode: PERMISSION_MODES.FULL,
  interactionMode: INTERACTION_MODES.BUILD,
};

/** Maps the composer-scoped nullable fields of a workspace thread row. */
function nullableThreadFields(
  thread: ReturnType<typeof useWorkspaceStore.getState>["threads"][number],
): Pick<ThreadSettings, "thinking" | "fastMode" | "devinMode" | "defaultOpenInApp"> {
  return {
    thinking: thread.thinking ?? null,
    fastMode: thread.fast_mode ?? null,
    devinMode: thread.devin_mode ?? null,
    defaultOpenInApp: thread.default_open_in_app ?? null,
  };
}

/** Resolve thread settings from the workspace DB row (no in-memory record required). */
export function resolveWorkspaceThreadSettings(threadId: string): ThreadSettings {
  const thread = useWorkspaceStore.getState().threads.find((t) => t.id === threadId);
  if (!thread) return DEFAULT_THREAD_SETTINGS;
  return {
    permissionMode: (thread.permission_mode as PermissionMode) ?? DEFAULT_THREAD_SETTINGS.permissionMode,
    interactionMode: (thread.interaction_mode as InteractionMode) ?? DEFAULT_THREAD_SETTINGS.interactionMode,
    orchestrationMode: (thread.orchestration_mode as OrchestrationMode | null) ?? undefined,
    reasoningLevel: thread.reasoning_level !== null
      ? (thread.reasoning_level as ReasoningLevel)
      : undefined,
    ...nullableThreadFields(thread),
  };
}

/** Maximum entries in the tool call record LRU cache. */
export const TOOL_CALL_CACHE_SIZE = 200;

/**
 * Enforce the sliding window cap on a messages array.
 * Returns the trimmed array and whether messages were evicted.
 */
function steeredMessagesPatch(threadId: string, record: ThreadRecord): Partial<ThreadRecord> {
  const steered = steeredUserMessages(threadId, record.canonicalAgent.state, record);
  if (steered.length === 0) return {};
  const { messages, evicted } = capMessages([...record.messages, ...steered]);
  return { messages, ...(evicted ? { hasMoreMessages: true } : {}) };
}

function actionStopMessagesPatch(threadId: string, record: ThreadRecord): Partial<ThreadRecord> {
  const notes = new Map<string, Message>();
  for (const item of Object.values(record.canonicalAgent.state.items)) {
    if (item.threadId !== threadId || item.payload.projection !== "message") continue;
    const parsed = MessageSchema().safeParse(item.payload.message);
    if (parsed.success && parsed.data.thread_id === threadId && parsed.data.actionStop) notes.set(parsed.data.id, parsed.data);
  }
  if (notes.size === 0) return {};
  const messagesById = new Map(record.messages.map((message) => [message.id, message]));
  for (const [id, note] of notes) messagesById.set(id, note);
  const { messages, evicted } = capMessages([...messagesById.values()]);
  return { messages, ...(evicted ? { hasMoreMessages: true } : {}) };
}

function capMessages(messages: Message[]): { messages: Message[]; evicted: boolean } {
  const selected = selectConversationWindow(messages, {
    maxBytes: ACTIVE_CONVERSATION_MESSAGE_BYTES,
    maxMessages: MESSAGE_WINDOW_SIZE,
    preference: "newer",
  });
  return {
    messages: selected.messages,
    evicted: selected.evictedOlder || selected.evictedNewer,
  };
}

type ConversationPageDirection = "older" | "newer";

interface MergedConversationWindow {
  messages: Message[];
  evictedOlder: boolean;
  evictedNewer: boolean;
}

/** Merge one directional page while resident identities and sequences keep precedence. */
function mergeConversationWindow(
  threadId: string,
  residentMessages: readonly Message[],
  pageMessages: readonly Message[],
  direction: ConversationPageDirection,
): MergedConversationWindow {
  const residentIds = new Set(residentMessages.map((message) => message.id));
  const byId = new Map([...pageMessages, ...residentMessages].map((message) => [message.id, message]));
  const bySequence = new Map<number, Message>();
  for (const message of byId.values()) {
    const existing = bySequence.get(message.sequence);
    if (!existing || (residentIds.has(message.id) && !residentIds.has(existing.id))) {
      bySequence.set(message.sequence, message);
    }
  }
  const merged = [...bySequence.values()].sort((left, right) =>
    left.sequence - right.sequence || left.id.localeCompare(right.id),
  );
  return selectConversationWindow(merged, {
    anchorMessageId: recallScrollPosition(threadId)?.anchorMessageId,
    maxBytes: ACTIVE_CONVERSATION_MESSAGE_BYTES,
    maxMessages: MESSAGE_WINDOW_SIZE,
    preference: direction,
  });
}

function filterPaginationMetadata<T>(
  metadata: Record<string, T>,
  retainedMessageIds: ReadonlySet<string>,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(metadata).filter(([messageId]) => retainedMessageIds.has(messageId)),
  );
}

/** Keeps turn response keys only for assistant messages still loaded in memory. */
function pruneAssistantResponseKeys(
  responseKeys: Record<string, string>,
  messages: readonly Message[],
): Record<string, string> {
  const assistantIds = new Set(
    messages.filter((message) => message.role === "assistant").map((message) => message.id),
  );
  return Object.fromEntries(
    Object.entries(responseKeys).filter(([messageId]) => assistantIds.has(messageId)),
  );
}

/** One coalesced `session.textDelta` span for rAF flushing; preserves missing `isFinalResponse` for legacy fallback behavior. */
type PendingTextChunk = {
  delta: string;
  textItemId?: string;
  isFinalResponse?: boolean;
  /** Background deltas retain the streaming buffer but defer narrative projection until activation. */
  deferNarrative?: boolean;
  /** Present for a `reasoningDelta` span, which only ever projects into a reasoning segment. */
  reasoning?: { reasoningItemId?: string; done?: boolean };
};

const MAX_DEFERRED_NARRATIVE_EVENTS = 2048;

function projectChunkSegments(segments: ThreadRecord["thoughtSegments"], chunk: PendingTextChunk, streaming: string) {
  if (chunk.deferNarrative) return segments;
  if (chunk.reasoning) return appendReasoningSegment(segments, { delta: chunk.delta, ...chunk.reasoning });
  if (chunk.isFinalResponse) return closeOpenReasoningSegment(segments);
  // A fresh reload can restore the answer before its unclassified text tape exists.
  if (chunk.isFinalResponse === undefined && streaming.length > 0
    && !segments.some((segment) => segment.kind !== "reasoning" && segment.text.length > 0)) {
    segments = appendThoughtSegment(segments.filter((segment) => segment.kind === "reasoning"), streaming, false);
  }
  const isExplicitNonFinal = chunk.isFinalResponse === false;
  return appendThoughtSegment(segments, chunk.delta, isExplicitNonFinal, isExplicitNonFinal ? chunk.textItemId : undefined);
}

function projectDeferredDeltaSegments(
  segments: ThreadRecord["thoughtSegments"],
  event: Extract<AgentEvent, { type: "reasoningDelta" | "textDelta" }>,
) {
  if (event.type === "reasoningDelta") return appendReasoningSegment(segments, event);
  const delta = typeof event.delta === "string" ? event.delta : "";
  if (!delta) return segments;
  if (event.isFinalResponse === true) return closeOpenReasoningSegment(segments);
  return appendThoughtSegment(segments, delta, event.isFinalResponse === false, event.textItemId);
}

/** True when a span belongs only to the narrative and never to the streamed answer buffer. */
function isNarrativeOnlyChunk(chunk: PendingTextChunk): boolean {
  return chunk.reasoning !== undefined || (chunk.textItemId !== undefined && chunk.isFinalResponse === false);
}

function projectPendingTextChunks(record: ThreadRecord, chunks: readonly PendingTextChunk[], textEncoder: TextEncoder,
  previousBytes: number): { patch: Partial<ThreadRecord>; bytes: number } {
  let streaming = record.streaming;
  let responseTextIsStreaming = record.responseTextIsStreaming;
  let segments = record.thoughtSegments;
  let bytes = previousBytes;
  for (const chunk of chunks) {
    if (!chunk.delta && !chunk.reasoning) continue;
    segments = projectChunkSegments(segments, chunk, streaming);
    if (isNarrativeOnlyChunk(chunk)) continue;
    responseTextIsStreaming = chunk.isFinalResponse !== false || responseTextIsStreaming;
    streaming += chunk.delta;
    bytes += textEncoder.encode(chunk.delta).byteLength;
  }
  return { patch: { streaming, streamingPreview: streaming.slice(-200), responseTextIsStreaming,
    ...(segments !== record.thoughtSegments ? { thoughtSegments: segments } : {}) }, bytes };
}

/** Zustand store for thread-scoped messages, streaming session state, and agent event handling. */
export const useThreadStore = create<ThreadState>((zustandSet, get) => {
  const canonicalProgressBuffer = new CanonicalProgressBuffer();
  const set = ((updater: Parameters<typeof zustandSet>[0]) => zustandSet((state) => {
    const next = typeof updater === "function" ? updater(state) : updater;
    if (!next || Object.keys(next).length === 0) return next;
    const records = "records" in next && next.records ? next.records : state.records;
    const runningThreadIds = "runningThreadIds" in next
      ? next.runningThreadIds
      : records.size === 0
        ? state.runningThreadIds
        : deriveRunningThreadIds(records);
    return { ...next, runningThreadIds: preserveRunningThreadIds(state.runningThreadIds, runningThreadIds) };
  })) as typeof zustandSet;
  const textDeltaPacer = createFramePacer(() => flushPendingTextDeltas());
  const pendingTextDeltaByThread = new Map<string, PendingTextChunk[]>();
  const streamingTextByteSizes = new Map<string, number>();
  const textEncoder = new TextEncoder();
  const clearStreamingTextUsage = (threadId: string): void => {
    streamingTextByteSizes.delete(threadId);
    setConversationTransientTextBytes(threadId, 0);
  };
  const deferredNarrativeEventsByThread = new Map<
    string,
    { generation: number; events: AgentEvent[]; bytes: number }
  >();
  const deferredNarrativeGenerations = new Map<string, number>();
  const lostExecutionAwaitingEndingByThread = new Map<string, string>();
  const persistedExecutionByThread = new Map<string, string>();
  const MAX_DEFERRED_NARRATIVE_BYTES = 256 * 1024;

  /**
   * Live pieces stream like provider events; they move no saved position, so nothing is projected or reloaded.
   * A resent or older frame is dropped first, because showing it again would append its text twice.
   */
  const showLiveCanonicalProgress = (frame: Extract<CanonicalAgentProgressFrame, { phase: "live" }>, previous: CanonicalAgentReplica): void => {
    if (!shownLiveFrames.isNew(frame)) return;
    const update = applyCanonicalProgressFrame(previous, frame);
    if (update.replica !== previous) {
      set((state) => ({ records: patchThreadRecord(state.records, frame.threadId, { canonicalAgent: update.replica }) }));
    }
    if (!update.liveEvents) return;
    shownLiveFrames.remember(frame);
    for (const event of update.liveEvents) get().handleAgentEvent(event);
  };

  const getRec = (threadId: string) => getThreadRecord(get().records, threadId);

  const latestUserMessageId = (threadId: string): string | null => {
    const messages = getRec(threadId).messages;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].role === "user") return messages[index].id;
    }
    return null;
  };

  const writeGroupTasks = (threadId: string, group: string, tasks: readonly TaskItem[]): void => {
    useTaskStore.getState().setGroupTasks(threadId, group, tasks, latestUserMessageId(threadId));
  };

  const patchRec = (
    threadId: string,
    patch: Partial<ThreadRecord> | ((current: ThreadRecord) => Partial<ThreadRecord>),
  ) => {
    const delta = typeof patch === "function" ? patch(getRec(threadId)) : patch;
    if (Object.keys(delta).length === 0) return;
    set((state) => ({ records: patchThreadRecord(state.records, threadId, delta) }));
  };

  const applyGoalLookup = (threadId: string, lookup: GoalLookupResult): void => {
    const current = getRec(threadId);
    const goal = resolveGoalLookupGoal(lookup, current.goal);
    patchRec(threadId, { goal });
  };

  /**
   * Applies coalesced `session.textDelta` chunks batched on the next painted frame.
   * `isFinalResponse` spans update streaming buffers only so they stay out of thought segments.
   */
  const flushPendingTextDeltas = () => {
    textDeltaPacer.cancel();
    if (pendingTextDeltaByThread.size === 0) {
      const activeThreadId = get().currentThreadId;
      if (activeThreadId) promoteDeferredNarrativeEvents(activeThreadId);
      return;
    }
    const batch = new Map<string, PendingTextChunk[]>();
    for (const [tid, chunks] of pendingTextDeltaByThread) {
      batch.set(tid, chunks.map((c) => ({
        delta: c.delta,
        textItemId: c.textItemId,
        isFinalResponse: c.isFinalResponse,
        deferNarrative: c.deferNarrative,
        reasoning: c.reasoning,
      })));
    }
    pendingTextDeltaByThread.clear();
    const flushedTextByteSizes = new Map<string, number>();
    set((state) => {
      let records = state.records;
      for (const [tid, chunks] of batch) {
        const rec = getThreadRecord(records, tid);
        const projected = projectPendingTextChunks(rec, chunks, textEncoder,
          streamingTextByteSizes.get(tid) ?? textEncoder.encode(rec.streaming).byteLength);
        // A canonical frame can mark the turn running before turnStarted, which then returns early and mints no
        // key. Without one the answer streams under the shared pending row key and moves to a new row when saved.
        const liveKey = rec.currentTurnResponseKey ? {} : { currentTurnResponseKey: createTurnResponseKey(tid) };
        records = patchThreadRecord(records, tid, { ...projected.patch, ...liveKey });
        streamingTextByteSizes.set(tid, projected.bytes);
        flushedTextByteSizes.set(tid, projected.bytes);
      }
      return { records };
    });
    for (const [threadId, bytes] of flushedTextByteSizes) {
      setConversationTransientTextBytes(threadId, bytes);
    }

    const activeThreadId = get().currentThreadId;
    if (activeThreadId) promoteDeferredNarrativeEvents(activeThreadId);
  };

  const applyDeferredNarrativeEvent = (threadId: string, event: AgentEvent): void => {
    if (event.type === "reasoningDelta" || event.type === "textDelta") {
      set((state) => {
        const segments = getThreadRecord(state.records, threadId).thoughtSegments;
        const thoughtSegments = projectDeferredDeltaSegments(segments, event);
        return thoughtSegments === segments
          ? state
          : { records: patchThreadRecord(state.records, threadId, { thoughtSegments }) };
      });
    } else if (event.type === "assistantMessageBoundary") {
      set((state) => {
        const record = getThreadRecord(state.records, threadId);
        const thoughtSegments = projectAssistantMessageBoundary(record.thoughtSegments, event);
        return thoughtSegments
          ? { records: patchThreadRecord(state.records, threadId, { thoughtSegments }) }
          : state;
      });
    } else if (event.type === "toolProgress") {
      const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
      if (!toolCallId) return;
      const elapsedSeconds = typeof event.elapsedSeconds === "number" ? event.elapsedSeconds : 0;
      const lastActivityAt = Date.now();
      set((state) => {
        const current = getThreadRecord(state.records, threadId).toolCalls;
        const toolCalls = projectToolProgress(current, toolCallId, elapsedSeconds, lastActivityAt);
        return toolCalls
          ? { records: patchThreadRecord(state.records, threadId, { toolCalls }) }
          : state;
      });
    }
  };

  const promoteDeferredNarrativeEvents = (threadId: string): void => {
    const queued = deferredNarrativeEventsByThread.get(threadId);
    if (!queued || queued.events.length === 0) return;
    deferredNarrativeEventsByThread.delete(threadId);
    if (queued.generation !== (deferredNarrativeGenerations.get(threadId) ?? 0)) {
      if (!pendingTextDeltaByThread.has(threadId) && !get().runningThreadIds.has(threadId)) {
        deferredNarrativeGenerations.delete(threadId);
      }
      return;
    }
    for (const event of queued.events) {
      applyDeferredNarrativeEvent(threadId, event);
    }
    if (!pendingTextDeltaByThread.has(threadId) && !get().runningThreadIds.has(threadId)) {
      deferredNarrativeGenerations.delete(threadId);
    }
  };

  const deferredNarrativeEventBytes = (event: AgentEvent): number => {
    if (event.type === "textDelta" || event.type === "reasoningDelta") {
      return (typeof event.delta === "string" ? event.delta.length : 0) * 2 + 32;
    }
    if (event.type === "toolProgress") {
      const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
      const toolName = typeof event.toolName === "string" ? event.toolName : "";
      return 64 + toolCallId.length * 2 + toolName.length * 2;
    }
    if (event.type === "assistantMessageBoundary") return 48;
    return 64;
  };

  const splitDeferredNarrativeEvent = (event: AgentEvent): AgentEvent[] => {
    if (event.type !== "textDelta") return [event];
    const delta = typeof event.delta === "string" ? event.delta : "";
    const maxDeltaLength = Math.floor((MAX_DEFERRED_NARRATIVE_BYTES - 32) / 2);
    if (delta.length <= maxDeltaLength) return [event];

    const chunks: AgentEvent[] = [];
    for (let offset = 0; offset < delta.length;) {
      let end = Math.min(delta.length, offset + maxDeltaLength);
      if (end < delta.length && end > offset && /[\uD800-\uDBFF]/.test(delta[end - 1] ?? "")) {
        end -= 1;
      }
      chunks.push({ ...event, delta: delta.slice(offset, end) });
      offset = end;
    }
    return chunks;
  };

  const dropPendingTextDeltas = (threadIds: Iterable<string>) => {
    let dropped = false;
    for (const threadId of threadIds) {
      dropped = pendingTextDeltaByThread.delete(threadId) || dropped;
      dropped = deferredNarrativeEventsByThread.delete(threadId) || dropped;
      if (!pendingTextDeltaByThread.has(threadId) && !deferredNarrativeEventsByThread.has(threadId)
        && !get().runningThreadIds.has(threadId)) {
        deferredNarrativeGenerations.delete(threadId);
      }
    }
    if (dropped && pendingTextDeltaByThread.size === 0) textDeltaPacer.cancel();
  };

  const invalidateDeferredNarrativeEvents = (threadId: string): void => {
    deferredNarrativeGenerations.set(
      threadId,
      (deferredNarrativeGenerations.get(threadId) ?? 0) + 1,
    );
    dropPendingTextDeltas([threadId]);
    flushPendingTextDeltas();
  };

  const deferredNarrativeQueue = (threadId: string, generation: number) => {
    const queue = deferredNarrativeEventsByThread.get(threadId);
    return queue?.generation === generation ? queue : { generation, events: [], bytes: 0 };
  };

  const queueDeferredNarrativeChunk = (threadId: string, chunk: AgentEvent): void => {
    const generation = deferredNarrativeGenerations.get(threadId) ?? 0;
    const eventBytes = deferredNarrativeEventBytes(chunk);
    const queue = deferredNarrativeQueue(threadId, generation);
    if (queue.events.length >= MAX_DEFERRED_NARRATIVE_EVENTS || queue.bytes + eventBytes > MAX_DEFERRED_NARRATIVE_BYTES) {
      promoteDeferredNarrativeEvents(threadId);
    }
    if (eventBytes > MAX_DEFERRED_NARRATIVE_BYTES) {
      applyDeferredNarrativeEvent(threadId, chunk);
      return;
    }
    const latest = deferredNarrativeQueue(threadId, generation);
    deferredNarrativeEventsByThread.set(threadId, {
      generation,
      events: [...latest.events, chunk],
      bytes: latest.bytes + eventBytes,
    });
  };

  const queueDeferredNarrativeEvent = (threadId: string, event: AgentEvent): void => {
    for (const chunk of splitDeferredNarrativeEvent(event)) queueDeferredNarrativeChunk(threadId, chunk);
  };

  const scheduleDeferredNarrativeCleanup = (threadId: string): void => {
    queueMicrotask(() => {
      if (!get().runningThreadIds.has(threadId)
        && !pendingTextDeltaByThread.has(threadId)
        && !deferredNarrativeEventsByThread.has(threadId)) {
        deferredNarrativeGenerations.delete(threadId);
      }
    });
  };

  const messageSequenceFor = (threadId: string) =>
    getRec(threadId).messages.reduce(
      (latestSequence, message) => Math.max(latestSequence, message.sequence),
      0,
    ) + 1;

  // The hydrator and residency authorities close over each other for lease guards.
  // eslint-disable-next-line prefer-const
  let conversationResidency: ReturnType<typeof createConversationResidency>;
  const isVisibleConversation = (threadId: string): boolean =>
    conversationResidency?.isConversationVisible(threadId) ?? false;

  const threadHydrator = createThreadHydrator({
    getTransport: () => getTransport(),
    getState: () => get(),
    setState: (partial) => {
      if (typeof partial === "function") {
        set((state) => partial(state as ThreadHydratorWriteState) as Partial<ThreadState>);
      } else {
        set(partial as Partial<ThreadState>);
      }
    },
    getWorkspaceThread: (threadId) =>
      useWorkspaceStore.getState().threads.find((t) => t.id === threadId),
    flushPendingTextDeltas,
    loadNarrativeForMessage: (messageId, threadId) => get().loadNarrativeForMessage(messageId, threadId),
    reconcilePlanQuestions: (threadId, revision, pending) => get().reconcilePlanQuestions(threadId, revision, pending),
    getPlanQuestionsRevision: (threadId) => getThreadRecord(get().records, threadId).planQuestionsRevision,
    getTasksForThread: (threadId) => useTaskStore.getState().tasksByThread[threadId] ?? [],
    // Persisted tasks carry no turn link, so the latest user message is the best available source.
    setTasksForThread: (threadId, tasks) =>
      useTaskStore.getState().setTasks(threadId, tasks, latestUserMessageId(threadId)),
    addPlanForThread: (threadId, plan) => usePlanStore.getState().addPlan(threadId, plan),
    setPlanCommentsForThread: (threadId, comments) => usePlanStore.getState().setComments(threadId, comments),
    beginPendingImplementRead: (threadId) => usePlanStore.getState().beginPendingImplementRead(threadId),
    shallowEqualBy,
    coerceTaskStatus,
    getWorkspaceThreadSettings: resolveWorkspaceThreadSettings,
    isDisplayConversationVisible: isVisibleConversation,
  });
  registerThreadHydrator(threadHydrator);
  conversationResidency = createConversationResidency({
    restoreConversation: (threadId) => {
      setActiveConversation(threadId);
      return threadHydrator.hydrate(threadId, "active");
    },
    refreshConversation: (threadId) => threadHydrator.hydrate(threadId, "active", { force: true }),
    hydrateDisplayConversation: (threadId, generation) => threadHydrator.hydrateResident(threadId, {
      generation,
      isCurrent: () => conversationResidency.isDisplayLeaseCurrent(threadId, generation),
    }),
    onDisplayConversationMounted: (threadId) => promoteDeferredNarrativeEvents(threadId),
    refreshDisplayConversation: (threadId, generation) => threadHydrator.hydrateResident(threadId, {
      generation,
      force: true,
      isCurrent: () => conversationResidency.isDisplayLeaseCurrent(threadId, generation),
    }),
    releaseDisplayConversation: (threadId, generation) => threadHydrator.releaseResident(
      threadId,
      generation,
      () => conversationResidency.isDisplayLeaseCurrent(threadId, generation),
    ),
    getSelectedConversationId: () => get().currentThreadId,
    deactivateConversation: () => {
      setActiveConversation(null);
      const current = get().currentThreadId;
      if (current) invalidateDeferredNarrativeEvents(current);
      threadHydrator.deactivate();
    },
    retainInactiveConversation: (threadId, executionId) => {
      threadHydrator.retainInactiveConversation(threadId, executionId);
      persistedExecutionByThread.delete(threadId);
    },
    invalidateConversation: (threadId) => threadHydrator.invalidateConversation(threadId),
    synchronizeConversation: (threadId) => threadHydrator.synchronizeConversation(threadId),
    mergeCachedFileChanges: (threadId, filesChanged) =>
      threadHydrator.mergeCachedFileChanges(threadId, filesChanged),
    takePrefetchedHistoryPage: (identity) =>
      threadHydrator.takePrefetchedHistoryPage(identity),
    prefetchConversation: (threadId) => threadHydrator.hydrate(threadId, "background"),
  });
  registerConversationResidency(conversationResidency);

  const paginationBoundarySequence = (
    record: ThreadRecord,
    direction: "older" | "newer",
  ): number => direction === "older" ? record.oldestLoadedSequence : record.newestLoadedSequence;

  const paginationIsLoading = (
    record: ThreadRecord,
    direction: "older" | "newer",
  ): boolean => direction === "older" ? record.isLoadingMore : record.isLoadingNewer;

  const matchesPaginationFileEffectRequest = (
    threadId: string,
    record: ThreadRecord | undefined,
    identity: { direction: "older" | "newer"; boundarySequence: number; generation: number; conversationRevision: number },
    expectedRevision: number,
  ): record is ThreadRecord => {
    if (!conversationResidency.isConversationVisible(threadId) || !record) return false;
    if (paginationIsLoading(record, identity.direction)) return false;
    if (paginationBoundarySequence(record, identity.direction) !== identity.boundarySequence) return false;
    return record.loadEpoch === identity.generation && record.conversationRevision === expectedRevision;
  };

  const paginationFileEffectsPatch = (
    record: ThreadRecord,
    snapshots: Array<{ message_id: string; files_changed: string[] }>,
  ): Partial<ThreadRecord> | null => {
    const messageIds = new Set(record.messages.map((message) => message.id));
    const retained = snapshots.filter((snapshot) => messageIds.has(snapshot.message_id));
    if (retained.length === 0) return null;
    return {
      persistedFilesChanged: {
        ...record.persistedFilesChanged,
        ...Object.fromEntries(retained.map((snapshot) => [snapshot.message_id, snapshot.files_changed])),
      },
    };
  };

  const canLoadHistoryPage = (record: ThreadRecord, direction: ConversationPageDirection): boolean => {
    return direction === "older"
      ? record.hasMoreMessages && !record.isLoadingMore
      : record.hasNewerMessages && !record.isLoadingNewer;
  };

  const setHistoryPageLoading = (
    threadId: string,
    direction: ConversationPageDirection,
    loading: boolean,
  ): void => {
    patchRec(threadId, direction === "older" ? { isLoadingMore: loading } : { isLoadingNewer: loading });
  };

  const clearHistoryPageWhenCurrent = (
    threadId: string,
    direction: ConversationPageDirection,
    requestHandle: NonNullable<ReturnType<typeof conversationResidency.beginHistoryPageRequest>>,
    responseIdentity?: Parameters<typeof conversationResidency.canCommitHistoryPageRequest>[2],
  ): boolean => {
    const record = getRec(threadId);
    const currentIdentity = direction === "older"
      ? {
          threadId,
          cursor: { version: 1 as const, beforeSequence: record.oldestLoadedSequence },
          direction: "older" as const,
          generation: record.loadEpoch,
          conversationRevision: record.conversationRevision,
        }
      : {
          threadId,
          cursor: { version: 1 as const, afterSequence: record.newestLoadedSequence },
          direction: "newer" as const,
          generation: record.loadEpoch,
          conversationRevision: record.conversationRevision,
        };
    if (!conversationResidency.canCommitHistoryPageRequest(requestHandle, currentIdentity, responseIdentity)) return false;
    setHistoryPageLoading(threadId, direction, false);
    return true;
  };

  const canCommitVisibleHistoryPage = (
    threadId: string,
    direction: ConversationPageDirection,
    ownsCurrentRequest: boolean,
  ): boolean => {
    if (conversationResidency.isConversationVisible(threadId)) return ownsCurrentRequest;
    if (ownsCurrentRequest) setHistoryPageLoading(threadId, direction, false);
    return false;
  };

  const paginationFileEvidencePatch = (
    record: ThreadRecord,
    pageEvidence: readonly TurnFileEvidenceEvent[] | undefined,
    retainedMessageIds: Set<string>,
  ): Pick<ThreadRecord, "fileEvidence" | "persistedFilesChanged"> => {
    const fileEvidence = mergeFileEvidence(record.fileEvidence, pageEvidence ?? []);
    return {
      fileEvidence,
      persistedFilesChanged: filterPaginationMetadata(
        { ...recordedEvidencePaths(fileEvidence), ...record.persistedFilesChanged },
        retainedMessageIds,
      ),
    };
  };

  const hydratePaginationFileChanges = (
    threadId: string,
    pageMessageIds: ReadonlySet<string>,
    identity: {
      direction: "older" | "newer";
      boundarySequence: number;
      generation: number;
      conversationRevision: number;
    },
  ): void => {
    getTransport()
      .listSnapshots(threadId)
      .then((snapshots) => {
        const relevant = snapshots.filter(
          (snapshot) => snapshot.files_changed.length > 0
            && pageMessageIds.has(snapshot.message_id),
        );
        if (relevant.length === 0) return;

        set((state) => {
          const record = state.records.get(threadId);
          if (!matchesPaginationFileEffectRequest(threadId, record, identity, identity.conversationRevision)) return {};
          const patch = paginationFileEffectsPatch(record, relevant);
          return patch ? { records: patchThreadRecord(state.records, threadId, patch) } : {};
        });

        const current = get().records.get(threadId);
        if (!matchesPaginationFileEffectRequest(threadId, current, identity, identity.conversationRevision + 1)) return;

        const retainedMessageIds = new Set(current.messages.map((message) => message.id));
        const retained = relevant.filter((snapshot) =>
          retainedMessageIds.has(snapshot.message_id));
        conversationResidency.mergePaginationFileChanges(
          threadId,
          Object.fromEntries(retained.map((snapshot) => [
            snapshot.message_id,
            snapshot.files_changed,
          ])),
        );
      })
      .catch((error: unknown) => {
        console.warn(`[threadStore] Failed to hydrate pagination snapshots for ${threadId}:`, error);
      });
  };

  const appendMessageToThread = (threadId: string, message: Message): void => {
    patchRec(threadId, (record) => {
      const { messages, evicted } = capMessages([...record.messages, message]);
      return { messages, ...(evicted ? { hasMoreMessages: true } : {}) };
    });
  };

  const createSystemMessage = (
    threadId: string,
    content: string,
    messageId: string = crypto.randomUUID(),
    systemNotice?: Message["systemNotice"],
    visual?: Message["visual"],
    sequence: number = messageSequenceFor(threadId),
  ): Message => ({
    id: messageId,
    thread_id: threadId,
    role: "system",
    content,
    tool_calls: null,
    files_changed: null,
    cost_usd: null,
    tokens_used: null,
    timestamp: new Date().toISOString(),
    sequence,
    attachments: null,
    systemNotice,
    visual,
  });

  const appendCurrentSessionNotice = (record: ThreadRecord, next: Message): Message[] => {
    const noticeKey = next.systemNotice?.noticeKey;
    return [
      ...record.sessionNotices.filter((notice) => notice.id !== next.id
        && (noticeKey === undefined || notice.systemNotice?.noticeKey !== noticeKey)),
      next,
    ].slice(-20);
  };

  const currentNoticeSessionId = (record: ThreadRecord) =>
    record.noticeSessionId !== undefined
      ? record.noticeSessionId
      : providerNoticeSessionId(record.sessionNotices);

  const rememberCurrentSessionNotice = (threadId: string, next: Message): void => {
    const metadata = next.systemNotice;
    if (!metadata) return;
    const incomingSessionId = metadata.sessionId ?? null;
    patchRec(threadId, (record) => {
      const currentSessionId = currentNoticeSessionId(record);
      if (currentSessionId !== undefined && currentSessionId !== incomingSessionId) return {};
      return {
        noticeSessionId: incomingSessionId,
        sessionNotices: appendCurrentSessionNotice(record, next),
      };
    });
  };

  const beginCurrentNoticeSession = (threadId: string, sessionId: string | undefined): void => {
    patchRec(threadId, (record) => {
      const currentSessionId = currentNoticeSessionId(record);
      const nextSessionId = sessionId ?? null;
      if (currentSessionId === nextSessionId) {
        return { noticeSessionId: nextSessionId };
      }
      return { noticeSessionId: nextSessionId, sessionNotices: [] };
    });
  };

  const isDuplicateSystemNotice = (
    event: Extract<AgentEvent, { type: "system" }>,
    notice: string,
  ): boolean => getRec(event.threadId).messages.some((message) =>
    event.messageId
      ? message.id === event.messageId
      : event.systemNotice?.kind === "model-rerouted"
        && message.systemNotice?.kind === "model-rerouted"
        && message.content === notice,
  );

  const closeOpenThoughtSegment = (segments: ThreadRecord["thoughtSegments"], byTool = false) => {
    const last = segments.at(-1);
    if (!last || last.endedAt !== undefined) return segments;
    return [...segments.slice(0, -1), { ...last, endedAt: Date.now(), ...(byTool ? { closedByTool: true } : {}) }];
  };

  const systemNoticeFor = (subtype: string, message: string | undefined): string | null => {
    if (subtype === "session_restarted") {
      return "Session restarted. The agent no longer has context from earlier messages.";
    }
    if (subtype === "sdk_session_invalidated") {
      return "Session reset. Earlier context cleared. Send again to continue.";
    }
    return message ?? null;
  };

  const handleGoalUpdated = (event: Extract<AgentEvent, { type: "goalUpdated" }>): void => {
    patchRec(event.threadId, { goal: isGoalOpen(event.goal) ? event.goal : null });
  };

  const handleGoalCleared = (event: Extract<AgentEvent, { type: "goalCleared" }>): void => {
    patchRec(event.threadId, { goal: null });
  };

  const replaceRerouteNotice = (event: Extract<AgentEvent, { type: "system" }>, notice: string): boolean => {
    if (event.systemNotice?.kind !== "model-rerouted") return false;
    const existing = getRec(event.threadId).messages.find((message) =>
      message.systemNotice?.kind === "model-rerouted"
      && message.systemNotice.sessionId === event.systemNotice?.sessionId);
    if (!existing) return false;
    if (existing.content === notice && existing.systemNotice?.noticeKey === event.systemNotice.noticeKey) return true;
    patchRec(event.threadId, (record) => ({
      messages: record.messages.map((message) => message.id === existing.id
        ? createSystemMessage(event.threadId, notice, event.messageId ?? existing.id, event.systemNotice)
        : message),
    }));
    return true;
  };

  /** The server replaces a planned-restart notice under its key and moves it later, so the old row must go. */
  const dropReplacedRestartNotice = (threadId: string, next: Message): void => {
    if (!isPlannedRestartNotice(next)) return;
    const noticeKey = next.systemNotice?.noticeKey;
    patchRec(threadId, (record) => ({
      messages: record.messages.filter((message) => message.systemNotice?.noticeKey !== noticeKey),
    }));
  };

  const handleSystemEvent = (event: Extract<AgentEvent, { type: "system" }>): void => {
    if (event.subtype === "provider.session.started") {
      evictCachedRecord(event.threadId);
      beginCurrentNoticeSession(event.threadId, event.systemNotice?.sessionId);
      return;
    }
    const notice = systemNoticeFor(event.subtype, event.message);
    if (!notice) return;
    const created = createSystemMessage(event.threadId, notice, event.messageId, event.systemNotice, event.visual, event.sequence);
    const next = event.visualPlacement ? { ...created, visualPlacement: event.visualPlacement } : created;
    if (!event.visual) rememberCurrentSessionNotice(event.threadId, next);
    if (event.systemNotice?.scope === "session") {
      return;
    }
    if (replaceRerouteNotice(event, notice)) return;
    if (isDuplicateSystemNotice(event, notice)) return;
    dropReplacedRestartNotice(event.threadId, next);
    appendMessageToThread(event.threadId, next);
  };

  const setWorkspaceThreadActive = (threadId: string): void => {
    useWorkspaceStore.setState((workspace) => {
      const index = workspace.threads.findIndex((thread) =>
        thread.id === threadId && thread.status === "interrupted");
      if (index < 0) return workspace;
      const threads = [...workspace.threads];
      threads[index] = { ...threads[index], status: "active" as const };
      return { threads };
    });
  };

  const handleTurnStarted = (
    event: Extract<AgentEvent, { type: "turnStarted" }>,
    runtime: { incomingExecutionId: string | undefined },
  ): void => {
    const fileEffectTurnId = typeof event.fileEffectTurnId === "string" ? event.fileEffectTurnId : "";
    const record = getRec(event.threadId);
    const sameExecution = runtime.incomingExecutionId === undefined
      || record.turnExecutionId === runtime.incomingExecutionId;
    if (!sameExecution) persistedExecutionByThread.delete(event.threadId);
    if (get().runningThreadIds.has(event.threadId) && sameExecution && record.fileEffectTurnId === fileEffectTurnId) return;
    clearStreamingTextUsage(event.threadId);
    useTaskStore.getState().prepareTaskBubbleForNewTurn(event.threadId);
    patchRec(event.threadId, (current) => ({
      agentStartTime: Date.now(),
      turnExecutionId: runtime.incomingExecutionId ?? current.turnExecutionId,
      optimisticUserMessageId: null,
      runtimePhase: "running",
      fileEffectSummary: { revision: 0, fileCount: 0, additions: 0, deletions: 0, effects: [] },
      ...resetTurnEphemeral(current),
      fileEffectTurnId,
      currentTurnResponseKey: createTurnResponseKey(event.threadId),
    }));
    setWorkspaceThreadActive(event.threadId);
  };

  const assistantMessageFromEvent = (
    event: Extract<AgentEvent, { type: "message" }>,
    content: string,
    attachments: NonNullable<Message["attachments"]>,
    messageId: string | undefined,
  ): Message => ({
    id: messageId ?? crypto.randomUUID(),
    thread_id: event.threadId,
    role: "assistant",
    content,
    tool_calls: null,
    files_changed: null,
    cost_usd: null,
    tokens_used: event.tokens ?? null,
    timestamp: new Date().toISOString(),
    sequence: messageSequenceFor(event.threadId),
    attachments: attachments.length > 0 ? attachments : null,
    model: event.model ?? null,
    provider: event.provider ?? null,
  });

  const responseIdentityForMessage = (
    record: ThreadRecord,
    threadId: string,
    message: Message,
    isGoalNotice: boolean,
    replacedMessageId: string | undefined,
  ): Partial<Pick<ThreadRecord, "assistantResponseKeys" | "currentTurnMessageId" | "currentTurnResponseKey">> => {
    if (isGoalNotice) return {};
    const transferred = transferTurnResponseMetadata(record, replacedMessageId, message.id);
    const existingResponseKey = transferred.assistantResponseKeys[message.id];
    const identity = existingResponseKey
      ? { responseKey: existingResponseKey, nextLiveKey: record.currentTurnResponseKey || createTurnResponseKey(threadId) }
      : claimTurnResponseKey(record, threadId, message.id);
    return {
      currentTurnMessageId: message.id,
      currentTurnResponseKey: identity.nextLiveKey,
      assistantResponseKeys: { ...transferred.assistantResponseKeys, [message.id]: identity.responseKey },
    };
  };

  const projectAssistantMessage = (
    record: ThreadRecord,
    event: Extract<AgentEvent, { type: "message" }>,
    message: Message,
  ): Partial<ThreadRecord> => {
    const isGoalNotice = isGoalStatusNotice(message.content);
    const response = isGoalNotice
      ? { messages: [...record.messages, message] }
      : projectTurnResponse(record, message, event.messageId);
    const transferred = transferTurnResponseMetadata(record, response.replacedMessageId, message.id);
    const identity = responseIdentityForMessage(
      record,
      event.threadId,
      message,
      isGoalNotice,
      response.replacedMessageId,
    );
    const { messages, evicted } = capMessages(response.messages);
    return {
      ...identity,
      streaming: "",
      streamingPreview: "",
      responseTextIsStreaming: false,
      thoughtSegments: closeOpenThoughtSegment(record.thoughtSegments),
      messages,
      persistedToolCallCounts: transferred.persistedToolCallCounts,
      persistedFilesChanged: transferred.persistedFilesChanged,
      serverMessageIds: event.messageId && (!record.canonicalAgent.progress || canonicalSavedMessageIds(record)[message.id])
        ? { ...transferred.serverMessageIds, [message.id]: event.messageId }
        : transferred.serverMessageIds,
      narrativeByMessage: transferred.narrativeByMessage,
      latestTurnWithChanges: transferred.latestTurnWithChanges,
      pendingTurnPersistMessageIds: transferred.pendingTurnPersistMessageIds,
      assistantResponseKeys: pruneAssistantResponseKeys(
        identity.assistantResponseKeys ?? transferred.assistantResponseKeys,
        messages,
      ),
      ...(evicted ? { hasMoreMessages: true } : {}),
    };
  };

  const handleMessageEvent = (event: Extract<AgentEvent, { type: "message" }>): void => {
    clearStreamingTextUsage(event.threadId);
    const content = typeof event.content === "string" ? event.content : "";
    const attachments = parseStoredAttachments(event.attachments);
    const messageId = typeof event.messageId === "string" && event.messageId.length > 0
      ? event.messageId
      : undefined;
    if (!content && attachments.length === 0 && !messageId && !event.turnExecutionId) return;
    const normalizedEvent = messageId === event.messageId ? event : { ...event, messageId };
    const message = assistantMessageFromEvent(normalizedEvent, content, attachments, messageId);
    patchRec(event.threadId, (record) => projectAssistantMessage(record, normalizedEvent, message));
    conversationResidency.synchronizeConversation(event.threadId);
  };

  const taskGroupFor = (
    toolCalls: readonly ToolCall[],
    parentToolCallId: string | undefined,
  ): string => parentToolCallId ? resolveAgentGroupLabel(toolCalls, parentToolCallId) : "Tasks";

  const projectTodoWriteTasks = (
    threadId: string,
    toolInput: Record<string, unknown>,
    toolCalls: readonly ToolCall[],
    parentToolCallId: string | undefined,
  ): void => {
    if (!Array.isArray(toolInput.todos)) return;
    const group = taskGroupFor(toolCalls, parentToolCallId);
    const tasks = toolInput.todos.map((todo, index): TaskItem => {
      const item = todo as Record<string, unknown>;
      return {
        id: item.id != null ? String(item.id) : String(index),
        content: String(item.content ?? ""),
        status: coerceTaskStatus(item.status),
        group,
      };
    });
    writeGroupTasks(threadId, group, tasks);
  };

  const projectTaskCreate = (
    threadId: string,
    toolCallId: string,
    toolInput: Record<string, unknown>,
    toolCalls: readonly ToolCall[],
    parentToolCallId: string | undefined,
  ): void => {
    const content = taskTextFromToolInput(toolInput);
    if (!content) return;
    const group = taskGroupFor(toolCalls, parentToolCallId);
    const activeForm = typeof toolInput.activeForm === "string" && toolInput.activeForm.trim().length > 0
      ? toolInput.activeForm.trim()
      : undefined;
    const task: TaskItem = {
      id: toolCallId || String(toolInput.id ?? content),
      content,
      status: coerceTaskStatus(toolInput.status ?? "pending"),
      group,
      ...(activeForm ? { activeForm } : {}),
    };
    const existing = useTaskStore.getState().tasksByThread[threadId] ?? [];
    const groupTasks = existing.filter((item) => item.group === group && item.id !== task.id);
    writeGroupTasks(threadId, group, [...groupTasks, task]);
  };

  const taskUpdateTarget = (
    tasks: readonly TaskItem[],
    group: string,
    harnessTaskId: string,
  ): TaskItem | undefined => {
    const scoped = tasks.find((task) => task.group === group && task.harnessTaskId === harnessTaskId);
    if (scoped) return scoped;
    const matching = tasks.filter((task) => task.harnessTaskId === harnessTaskId);
    return matching.length === 1 ? matching[0] : undefined;
  };

  const nonEmptyToolInputText = (toolInput: Record<string, unknown>, key: string): string | undefined => {
    const value = toolInput[key];
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
  };

  const patchedTaskItem = (target: TaskItem, toolInput: Record<string, unknown>): TaskItem => {
    const subject = nonEmptyToolInputText(toolInput, "subject");
    const activeForm = nonEmptyToolInputText(toolInput, "activeForm");
    return {
      ...target,
      ...(toolInput.status !== undefined ? { status: coerceTaskStatus(toolInput.status) } : {}),
      ...(subject ? { content: subject } : {}),
      ...(activeForm ? { activeForm } : {}),
    };
  };

  const projectTaskUpdate = (
    threadId: string,
    toolInput: Record<string, unknown>,
    toolCalls: readonly ToolCall[],
    parentToolCallId: string | undefined,
  ): void => {
    const harnessTaskId = toolInput.taskId != null ? String(toolInput.taskId) : "";
    if (!harnessTaskId) return;
    const tasks = useTaskStore.getState().tasksByThread[threadId] ?? [];
    const target = taskUpdateTarget(tasks, taskGroupFor(toolCalls, parentToolCallId), harnessTaskId);
    if (!target) return;
    const groupTasks = tasks.filter((task) => task.group === target.group);
    if (toolInput.status === "deleted") {
      writeGroupTasks(threadId, target.group, groupTasks.filter((task) => task !== target));
      return;
    }
    const patched = patchedTaskItem(target, toolInput);
    writeGroupTasks(threadId, target.group, groupTasks.map((task) => task === target ? patched : task));
  };

  const projectTaskToolUse = (
    threadId: string,
    toolCallId: string,
    tool: { kind?: ToolKind; toolName: string },
    toolInput: Record<string, unknown>,
    toolCalls: readonly ToolCall[],
    parentToolCallId: string | undefined,
  ): void => {
    if (toolKindOf(tool) !== "task-list") return;
    switch (tool.toolName) {
      case "TodoWrite":
        projectTodoWriteTasks(threadId, toolInput, toolCalls, parentToolCallId);
        return;
      case "TaskCreate":
        projectTaskCreate(threadId, toolCallId, toolInput, toolCalls, parentToolCallId);
        return;
      case "TaskUpdate":
        projectTaskUpdate(threadId, toolInput, toolCalls, parentToolCallId);
        return;
      case "update_plan": {
        const group = taskGroupFor(toolCalls, parentToolCallId);
        const tasks = updatePlanTasksFromToolInput(toolInput).map((task) => ({ ...task, group }));
        if (tasks.length > 0) writeGroupTasks(threadId, group, tasks);
      }
    }
  };

  const shouldMergeToolUse = (existing: ToolCall, tool: { kind?: ToolKind; toolName: string }): boolean => {
    if (isSubagentLaunch(tool) && existing.toolName === tool.toolName) return true;
    return !existing.isComplete
      && (Object.keys(existing.toolInput ?? {}).length === 0 || existing.toolName !== tool.toolName);
  };

  const mergeToolUse = (
    event: Extract<AgentEvent, { type: "toolUse" }>,
    existing: ToolCall,
    toolName: string,
    toolInput: Record<string, unknown>,
  ): void => {
    const mergedInput = { ...existing.toolInput, ...toolInput };
    const presentation = event.subagentPresentation
      ?? createSubagentLaunchPresentation({ kind: event.kind, toolName }, toolInput, event.toolCallId);
    const subagentPresentation = presentation
      ? mergeSubagentPresentation(existing.subagentPresentation, presentation, event.toolCallId)
      : existing.subagentPresentation;
    const parentToolCallId = existing.parentToolCallId ?? event.parentToolCallId;
    patchRec(event.threadId, (record) => ({
      toolCalls: record.toolCalls.map((toolCall) => toolCall.id === event.toolCallId
        ? {
          ...toolCall,
          toolName,
          toolInput: mergedInput,
          subagentPresentation,
          parentToolCallId: toolCall.parentToolCallId ?? parentToolCallId,
        }
        : toolCall),
    }));
    projectTaskToolUse(event.threadId, event.toolCallId, { kind: event.kind, toolName }, mergedInput, getRec(event.threadId).toolCalls, parentToolCallId);
  };

  const toolUseStatus = (event: Extract<AgentEvent, { type: "toolUse" }>): ToolCall["status"] => event.phase ?? event.status;

  const eventTimeMs = (occurredAt: string | undefined): number | undefined => {
    const parsed = occurredAt ? Date.parse(occurredAt) : NaN;
    return Number.isFinite(parsed) ? parsed : undefined;
  };

  const newToolCall = (
    event: Extract<AgentEvent, { type: "toolUse" }>,
    toolName: string,
    toolInput: Record<string, unknown>,
  ): ToolCall => {
    const id = event.toolCallId || crypto.randomUUID();
    const eventStartedAt = eventTimeMs(event.occurredAt);
    return {
      id,
      toolName,
      ...(event.kind ? { kind: event.kind } : {}),
      ...(event.subject ? { subject: event.subject } : {}),
      toolInput,
      ...(isSubagentLaunch({ kind: event.kind, toolName }) ? { subagentPresentation: event.subagentPresentation ?? createSubagentLaunchPresentation({ kind: event.kind, toolName }, toolInput, id) } : {}),
      output: null,
      isError: false,
      isComplete: false,
      parentToolCallId: event.parentToolCallId || undefined,
      status: toolUseStatus(event) ?? "running",
      startedAt: Date.now(),
      ...(eventStartedAt !== undefined ? { eventStartedAt } : {}),
      lastActivityAt: Date.now(),
    };
  };

  /** An approved call's clock restarts when it begins running, on both the receipt and event clocks. */
  const restartedToolCall = (call: ToolCall, event: Extract<AgentEvent, { type: "toolUse" }>): ToolCall => {
    const { eventStartedAt: _waitingStart, ...rest } = call;
    const eventStartedAt = eventTimeMs(event.occurredAt);
    return { ...rest, startedAt: Date.now(), ...(eventStartedAt !== undefined ? { eventStartedAt } : {}) };
  };

  const appendToolCall = (threadId: string, toolCall: ToolCall): void => {
    patchRec(threadId, (record) => ({
      toolCalls: [...record.toolCalls, toolCall],
      thoughtSegments: closeOpenThoughtSegment(record.thoughtSegments, true),
    }));
  };

  /**
   * Codex re-sends a finished command's toolUse once its actions classify it, so the classification lands on
   * the existing row before the status and merge paths, which keep the row otherwise.
   */
  const applyToolMetadata = (event: Extract<AgentEvent, { type: "toolUse" }>, existing: ToolCall | undefined): void => {
    if (!existing) return;
    const kind = event.kind ?? existing.kind;
    const subject = event.subject ? { ...existing.subject, ...event.subject } : existing.subject;
    if (kind === existing.kind && JSON.stringify(subject) === JSON.stringify(existing.subject)) return;
    patchRec(event.threadId, (record) => ({ toolCalls: record.toolCalls.map((call) => call.id === event.toolCallId
      ? { ...call, ...(kind ? { kind } : {}), ...(subject ? { subject } : {}) }
      : call) }));
  };

  /** A status update on a call still running. It may also complete a call Claude named before its input streamed. */
  const updateRunningToolUse = (
    event: Extract<AgentEvent, { type: "toolUse" }>,
    existing: ToolCall,
    status: NonNullable<ToolCall["status"]>,
    toolName: string,
    toolInput: Record<string, unknown>,
  ): void => {
    patchRec(event.threadId, (record) => ({ toolCalls: record.toolCalls.map((call) => call.id === event.toolCallId
      ? { ...(status === "running" && call.status !== "running" ? restartedToolCall(call, event) : call), status }
      : call) }));
    if (shouldMergeToolUse(existing, { kind: event.kind, toolName })) mergeToolUse(event, existing, toolName, toolInput);
  };

  const handleToolUse = (
    event: Extract<AgentEvent, { type: "toolUse" }>,
    runtime: { isActiveThread: boolean },
  ): void => {
    if (!runtime.isActiveThread) promoteDeferredNarrativeEvents(event.threadId);
    const toolName = event.toolName || "unknown";
    const toolInput = event.toolInput ?? {};
    const existing = getRec(event.threadId).toolCalls.find((toolCall) => toolCall.id === event.toolCallId);
    const status = toolUseStatus(event);
    applyToolMetadata(event, existing);
    if (existing && status && !existing.isComplete) {
      updateRunningToolUse(event, existing, status, toolName, toolInput);
      return;
    }
    if (existing && shouldMergeToolUse(existing, { kind: event.kind, toolName })) {
      mergeToolUse(event, existing, toolName, toolInput);
      return;
    }
    if (existing) return;
    const toolCall = newToolCall(event, toolName, toolInput);
    projectTaskToolUse(event.threadId, toolCall.id, { kind: event.kind, toolName }, toolInput, getRec(event.threadId).toolCalls, event.parentToolCallId);
    appendToolCall(event.threadId, toolCall);
  };

  const toolResultInput = (value: unknown): Record<string, unknown> => {
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
  };

  const normalizedToolResult = (
    event: Extract<AgentEvent, { type: "toolResult" }>,
  ): Extract<AgentEvent, { type: "toolResult" }> => ({
    ...event,
    output: typeof event.output === "string" ? event.output : "",
    outputTruncated: event.outputTruncated === true,
    outputTotalBytes: typeof event.outputTotalBytes === "number" && Number.isFinite(event.outputTotalBytes)
      ? event.outputTotalBytes
      : undefined,
    outputArtifactPath: typeof event.outputArtifactPath === "string" && event.outputArtifactPath.length > 0
      ? event.outputArtifactPath
      : undefined,
    exitCode: typeof event.exitCode === "number" && Number.isInteger(event.exitCode)
      ? event.exitCode
      : undefined,
  });

  const recordHarnessTaskId = (
    threadId: string,
    toolCallId: string,
    output: string,
    isError: boolean,
  ): void => {
    if (isError) return;
    const call = getRec(threadId).toolCalls.find((toolCall) => toolCall.id === toolCallId);
    if (call?.toolName !== "TaskCreate") return;
    const harnessTaskId = parseHarnessTaskId(output);
    if (!harnessTaskId) return;
    const tasks = useTaskStore.getState().tasksByThread[threadId] ?? [];
    const target = tasks.find((task) => task.id === toolCallId);
    if (!target || target.harnessTaskId === harnessTaskId) return;
    writeGroupTasks(
      threadId,
      target.group,
      tasks.filter((task) => task.group === target.group)
        .map((task) => task.id === toolCallId ? { ...task, harnessTaskId } : task),
    );
  };

  const hasActiveToolChildren = (toolCalls: readonly ToolCall[], id: string): boolean => {
    return toolCalls.some((toolCall) => toolCall.parentToolCallId === id && !toolCall.isComplete);
  };

  /**
   * Measures between the provider's start and result times when both are known, as the saved
   * record does, so the live row matches a reload. Receipt times are the fallback for events
   * from older servers.
   */
  const measuredToolDurationMs = (
    toolCall: ToolCall,
    event: Extract<AgentEvent, { type: "toolResult" }>,
  ): number | undefined => {
    const eventCompletedAt = eventTimeMs(event.occurredAt);
    if (toolCall.eventStartedAt != null && eventCompletedAt !== undefined) {
      return Math.max(0, eventCompletedAt - toolCall.eventStartedAt);
    }
    return toolCall.startedAt != null ? Math.max(0, Date.now() - toolCall.startedAt) : undefined;
  };

  const completedToolCall = (
    toolCall: ToolCall,
    event: Extract<AgentEvent, { type: "toolResult" }>,
    toolInput: Record<string, unknown>,
  ): ToolCall => {
    const mergedInput = { ...toolCall.toolInput, ...toolInput };
    const durationFromInput = mergedInput.durationMs;
    const durationMs = typeof durationFromInput === "number" && Number.isFinite(durationFromInput)
      ? durationFromInput
      : measuredToolDurationMs(toolCall, event);
    return {
      ...toolCall,
      toolInput: mergedInput,
      subagentPresentation: event.subagentPresentation
        ? mergeSubagentPresentation(toolCall.subagentPresentation, event.subagentPresentation, toolCall.id)
        : toolCall.subagentPresentation,
      output: event.output,
      isError: event.isError,
      isComplete: true,
      status: event.denied ? "denied" : toolCallResultStatus(event),
      lastActivityAt: Date.now(),
      ...toolResultOptionalFields(event),
      durationMs: event.denied ? undefined : durationMs,
    };
  };

  const toolResultOptionalFields = (
    event: Extract<AgentEvent, { type: "toolResult" }>,
  ): Partial<Pick<ToolCall, "isCancelled" | "outputTruncated" | "outputTotalBytes" | "outputArtifactPath" | "exitCode">> => ({
    ...(event.cancelled ? { isCancelled: true } : {}),
    ...(event.outputTruncated ? { outputTruncated: true } : {}),
    ...(event.outputTotalBytes != null ? { outputTotalBytes: event.outputTotalBytes } : {}),
    ...(event.outputArtifactPath ? { outputArtifactPath: event.outputArtifactPath } : {}),
    ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
  });

  const completeMatchingToolCall = (
    toolCalls: ToolCall[],
    event: Extract<AgentEvent, { type: "toolResult" }>,
    toolInput: Record<string, unknown>,
  ): ToolCall[] => {
    if (toolCalls.some((toolCall) => toolCall.id === event.toolCallId)) {
      return toolCalls.map((toolCall) => toolCall.id === event.toolCallId
        ? completedToolCall(toolCall, event, toolInput)
        : toolCall);
    }
    let matched = false;
    return toolCalls.map((toolCall) => {
      // A background call settles only from a result carrying its own id.
      const canMatch = !matched
        && !toolCall.isComplete
        && !toolCall.background
        && !(isSubagentLaunch(toolCall) && hasActiveToolChildren(toolCalls, toolCall.id));
      if (!canMatch) return toolCall;
      matched = true;
      return completedToolCall(toolCall, event, toolInput);
    });
  };

  const handleToolResult = (event: Extract<AgentEvent, { type: "toolResult" }>): void => {
    const normalizedEvent = normalizedToolResult(event);
    recordHarnessTaskId(
      normalizedEvent.threadId,
      normalizedEvent.toolCallId,
      normalizedEvent.output,
      normalizedEvent.isError,
    );
    if (normalizedEvent.persistedMessageId) {
      patchRec(normalizedEvent.threadId, (record) => settleLateToolResult(record, normalizedEvent));
      return;
    }
    const toolInput = toolResultInput(normalizedEvent.toolInput);
    patchRec(normalizedEvent.threadId, (record) => ({
      toolCalls: completeMatchingToolCall(record.toolCalls, normalizedEvent, toolInput),
    }));
  };

  /**
   * A late result belongs to a background call from an earlier, finished turn. It updates only the
   * row with its exact id and the steps under it, because the first-incomplete fallback would
   * settle an unrelated live call. The steps outlived the turn with the call, and nothing else
   * reports their end.
   */
  const settleLateToolResult = (
    record: ThreadRecord,
    event: Extract<AgentEvent, { type: "toolResult" }>,
  ): Partial<ThreadRecord> => {
    const live = record.toolCalls.some((toolCall) => toolCall.id === event.toolCallId && !toolCall.isComplete);
    return {
      ...(live ? { toolCalls: settledLiveBackgroundCall(record.toolCalls, event) } : {}),
      ...settlePersistedTool(record, event),
    };
  };

  const liveToolLink = (toolCall: ToolCall): ToolCallLink => ({
    id: toolCall.id, parentId: toolCall.parentToolCallId, background: toolCall.background === true,
  });

  const settledLiveBackgroundCall = (
    toolCalls: ToolCall[],
    event: Extract<AgentEvent, { type: "toolResult" }>,
  ): ToolCall[] => {
    const steps = stepsSettledWith(toolCalls.map(liveToolLink), event.toolCallId);
    return toolCalls.map((toolCall) => {
      if (toolCall.id === event.toolCallId) return completedToolCall(toolCall, event, {});
      if (!steps.has(toolCall.id) || toolCall.isComplete) return toolCall;
      return { ...toolCall, isComplete: true, isError: toolCall.isError || event.isError,
        lastActivityAt: Date.now(), ...(event.cancelled ? { isCancelled: true } : {}) };
    });
  };

  const settlePersistedTool = (
    record: ThreadRecord,
    event: Extract<AgentEvent, { type: "toolResult" }>,
  ): Partial<ThreadRecord> => {
    const messageId = event.persistedMessageId;
    const narrative = messageId ? record.narrativeByMessage[messageId] : undefined;
    const held = narrative?.tools.find((tool) => tool.id === event.toolCallId);
    // A redelivered result finds the call already settled; an unloaded message refetches the saved outcome.
    if (!messageId || !narrative || held?.status !== "running") return {};
    const status = event.cancelled ? "cancelled" : event.isError ? "failed" : "completed";
    const completedAt = new Date().toISOString();
    const steps = stepsSettledWith(narrative.tools.map((tool) => ({
      id: tool.id, parentId: tool.parent_tool_call_id, background: tool.background === true,
    })), held.id);
    const tools = narrative.tools.map((tool): ToolCallRecord => {
      if (tool.id === held.id) return { ...tool, status, output_summary: event.output, completed_at: completedAt };
      return steps.has(tool.id) && tool.status === "running" ? { ...tool, status, completed_at: completedAt } : tool;
    });
    return { narrativeByMessage: { ...record.narrativeByMessage, [messageId]: { ...narrative, tools } } };
  };

  const handleToolBackgrounded = (event: Extract<AgentEvent, { type: "toolBackgrounded" }>): void => {
    patchRec(event.threadId, (record) => record.toolCalls.some((toolCall) => toolCall.id === event.toolCallId)
      ? { toolCalls: record.toolCalls.map((toolCall) => toolCall.id === event.toolCallId
        ? { ...toolCall, background: true }
        : toolCall) }
      : {});
  };

  const normalizedTextDelta = (value: unknown): string => typeof value === "string" ? value : "";

  const normalizedIsFinalResponse = (value: unknown): boolean | undefined => {
    return typeof value === "boolean" ? value : undefined;
  };

  const handleTextDelta = (
    event: Extract<AgentEvent, { type: "textDelta" }>,
    runtime: { isActiveThread: boolean },
  ): void => {
    const delta = normalizedTextDelta(event.delta);
    if (delta.length === 0) return;
    const isFinalResponse = normalizedIsFinalResponse(event.isFinalResponse);
    const normalizedEvent = { ...event, isFinalResponse };
    const deferNarrative = !runtime.isActiveThread;
    const chunks = pendingTextDeltaByThread.get(event.threadId) ?? [];
    const tail = chunks.at(-1);
    const sameProjection = tail
      && tail.textItemId === event.textItemId
      && tail.isFinalResponse === isFinalResponse
      && tail.deferNarrative === deferNarrative;
    const next = sameProjection
      ? [...chunks.slice(0, -1), { ...tail, delta: tail.delta + delta }]
      : [...chunks, { delta, textItemId: event.textItemId, isFinalResponse, deferNarrative }];
    pendingTextDeltaByThread.set(event.threadId, next);
    if (!runtime.isActiveThread) queueDeferredNarrativeEvent(event.threadId, normalizedEvent);
    textDeltaPacer.schedule();
  };

  /** Batches reasoning into the text queue so its order against narration and answer text holds. */
  const handleReasoningDelta = (
    event: Extract<AgentEvent, { type: "reasoningDelta" }>,
    runtime: { isActiveThread: boolean },
  ): void => {
    const delta = normalizedTextDelta(event.delta);
    if (delta.length === 0 && event.done !== true && event.reasoningItemId === undefined) return;
    if (!runtime.isActiveThread) {
      queueDeferredNarrativeEvent(event.threadId, event);
      return;
    }
    const reasoning = { reasoningItemId: event.reasoningItemId, done: event.done };
    const chunks = pendingTextDeltaByThread.get(event.threadId) ?? [];
    const tail = chunks.at(-1);
    const extendsTail = tail?.reasoning
      && tail.reasoning.done !== true
      && tail.reasoning.reasoningItemId === event.reasoningItemId;
    const next = extendsTail
      ? [...chunks.slice(0, -1), { ...tail, delta: tail.delta + delta, reasoning }]
      : [...chunks, { delta, reasoning }];
    pendingTextDeltaByThread.set(event.threadId, next);
    textDeltaPacer.schedule();
  };

  const handleAssistantMessageBoundary = (
    event: Extract<AgentEvent, { type: "assistantMessageBoundary" }>,
    runtime: { isActiveThread: boolean },
  ): void => {
    flushPendingTextDeltas();
    const isFinalResponse = event.isFinalResponse === true;
    const normalizedEvent = event.isFinalResponse === isFinalResponse
      ? event
      : { ...event, isFinalResponse };
    if (isFinalResponse) patchRec(event.threadId, {
      responseTextIsStreaming: false,
      ...(event.content !== undefined ? { streaming: event.content, streamingPreview: event.content.slice(-200) } : {}),
    });
    if (!runtime.isActiveThread) {
      queueDeferredNarrativeEvent(event.threadId, normalizedEvent);
      return;
    }
    patchRec(event.threadId, (record) => {
      const thoughtSegments = projectAssistantMessageBoundary(record.thoughtSegments, normalizedEvent);
      return thoughtSegments ? { thoughtSegments } : {};
    });
  };

  const handleToolProgress = (
    event: Extract<AgentEvent, { type: "toolProgress" }>,
    runtime: { isActiveThread: boolean },
  ): void => {
    if (!runtime.isActiveThread) {
      queueDeferredNarrativeEvent(event.threadId, event);
      return;
    }
    if (!event.toolCallId) return;
    patchRec(event.threadId, (record) => {
      const toolCalls = projectToolProgress(record.toolCalls, event.toolCallId, event.elapsedSeconds, Date.now());
      return toolCalls ? { toolCalls } : {};
    });
  };

  const handleHookStarted = (event: Extract<AgentEvent, { type: "hookStarted" }>): void => {
    const hook: HookExecution = {
      hookName: event.hookName || "unknown",
      hookType: event.hookType || "stop",
      toolName: event.toolName,
      ...(event.kind ? { kind: event.kind } : {}),
      status: "running",
      outputLines: [],
      fullOutput: [],
      startedAt: Date.now(),
    };
    patchRec(event.threadId, (record) => ({ hooks: [...record.hooks, hook] }));
  };

  const runningHookIndex = (hooks: readonly HookExecution[], hookName: string): number => {
    for (let index = hooks.length - 1; index >= 0; index -= 1) {
      if (hooks[index]?.hookName === hookName && hooks[index]?.status === "running") return index;
    }
    return -1;
  };

  const outputLinesForHook = (output: string): string[] => {
    return output.split(/\r?\n/).filter((line, index, lines) => !(index === lines.length - 1 && line === ""));
  };

  const handleHookProgress = (event: Extract<AgentEvent, { type: "hookProgress" }>): void => {
    const output = typeof event.output === "string" ? event.output : "";
    if (!event.hookName || output.length === 0) return;
    patchRec(event.threadId, (record) => {
      const index = runningHookIndex(record.hooks, event.hookName);
      const lines = outputLinesForHook(output);
      if (index < 0 || lines.length === 0) return {};
      const fullOutput = [...record.hooks[index].fullOutput, ...lines].slice(-500);
      const hooks = [...record.hooks];
      hooks[index] = { ...hooks[index], fullOutput, outputLines: fullOutput.slice(-20) };
      return { hooks };
    });
  };

  const appendPersistedHook = (
    record: ThreadRecord,
    event: Extract<AgentEvent, { type: "hookCompleted" }>,
  ): Partial<ThreadRecord> => {
    const messageId = event.persistedMessageId;
    if (!messageId) return {};
    const narrative = record.narrativeByMessage[messageId];
    if (!narrative || (event.persistedHookId && narrative.hooks.some((hook) => hook.id === event.persistedHookId))) return {};
    const sortOrder = narrative.hooks.length > 0 ? Math.max(...narrative.hooks.map((hook) => hook.sort_order)) + 1 : 1000;
    const hook = {
      id: event.persistedHookId ?? crypto.randomUUID(),
      message_id: messageId,
      hook_name: event.hookName,
      tool_name: null,
      phase: "stop" as const,
      payload: JSON.stringify({ hookType: "stop", toolName: null }),
      duration_ms: event.durationMs,
      did_block: event.didBlock,
      started_at: new Date().toISOString(),
      ended_at: new Date().toISOString(),
      sort_order: sortOrder,
    };
    return {
      narrativeByMessage: {
        ...record.narrativeByMessage,
        [messageId]: { ...narrative, hooks: [...narrative.hooks, hook] },
      },
    };
  };

  const completeVolatileHook = (
    record: ThreadRecord,
    event: Extract<AgentEvent, { type: "hookCompleted" }>,
  ): Partial<ThreadRecord> => {
    const index = runningHookIndex(record.hooks, event.hookName);
    if (index < 0) return {};
    const hooks = [...record.hooks];
    hooks[index] = { ...hooks[index], status: "completed", exitCode: event.exitCode, durationMs: event.durationMs, didBlock: event.didBlock };
    return { hooks };
  };

  const handleHookCompleted = (event: Extract<AgentEvent, { type: "hookCompleted" }>): void => {
    if (!event.hookName) return;
    patchRec(event.threadId, (record) => event.persistedMessageId
      ? appendPersistedHook(record, event)
      : completeVolatileHook(record, event));
  };

  const handleApprovalDecided = (event: Extract<AgentEvent, { type: "approvalDecided" }>): void => {
    patchRec(event.threadId, (record) => {
      // Providers may republish a decision on recovery; one request is one receipt.
      if (record.approvals.some((receipt) => receipt.requestId === event.requestId)) return {};
      const receipt = { requestId: event.requestId, subjectLabel: approvalSubjectLabel(event.kind, event.subjectLabel), outcome: event.outcome, decidedAt: Date.now() };
      return { approvals: [...record.approvals, receipt] };
    });
  };

  const terminalPhaseFor = (
    event: Extract<AgentEvent, { type: "turnComplete" | "ended" }>,
  ): ThreadRecord["runtimePhase"] | undefined => {
    if (event.type === "turnComplete" || event.outcome === "completed") return "completed";
    if (event.outcome === undefined) return undefined;
    if (event.outcome === "errored") return "errored";
    return event.outcome === "cancelled" ? "cancelled" : "interrupted";
  };

  const terminalStatusFor = (phase: ThreadRecord["runtimePhase"]): "completed" | "errored" | "interrupted" => {
    if (phase === "completed") return "completed";
    return phase === "errored" ? "errored" : "interrupted";
  };

  const TERMINAL_STOP_REASON_MESSAGES: Record<string, string> = {
    error_max_budget_usd: "Budget cap reached. Check your Claude Code settings.",
    max_turns: "Max turns reached. Check your Claude Code settings.",
    max_turn_requests: "Request limit reached. Send a message to continue.",
    max_tokens: "Output token limit reached. Send a message to continue.",
    output_truncated: "Response was cut short at the output token limit. Send a message to continue.",
    refusal: "The agent declined to continue.",
    quota_exhausted: "Usage limit reached.",
    auth_required: "Authentication required.",
    content_filter: "Response blocked by a content filter.",
    tool_rejected: "The agent stopped after a tool call was rejected.",
    interrupted: "Turn interrupted.",
    shutdown: "The agent shut down.",
    restart: "The agent restarted.",
    error: "The agent stopped with an error.",
  };

  const guardrailMessageFor = (
    event: Extract<AgentEvent, { type: "turnComplete" | "ended" }>,
  ): Message | null => {
    if (event.type !== "turnComplete") return null;
    const reason = TERMINAL_STOP_REASON_MESSAGES[event.reason];
    return reason ? createSystemMessage(event.threadId, `Agent stopped: ${reason}`) : null;
  };

  const completedToolCalls = (toolCalls: ToolCall[], phase: ThreadRecord["runtimePhase"]): ToolCall[] => {
    // A background call and the steps under it outlive the turn; the call's own late result settles them.
    const held = backgroundHeldToolIds(toolCalls.map(liveToolLink));
    return toolCalls.map((toolCall) => toolCall.isComplete || held.has(toolCall.id) ? toolCall : { ...toolCall, isComplete: true,
      isError: toolCall.isError || phase === "errored" || phase === "interrupted",
      ...(phase === "cancelled" ? { isCancelled: true } : {}),
    });
  };

  const terminalRuntimePatch = (
    record: ThreadRecord,
    phase: ThreadRecord["runtimePhase"],
  ): Partial<ThreadRecord> => ({
    streaming: "",
    streamingPreview: "",
      responseTextIsStreaming: false,
    runtimePhase: phase,
    optimisticUserMessageId: null,
    toolCalls: completedToolCalls(record.toolCalls, phase),
    thoughtSegments: closeOpenThoughtSegment(record.thoughtSegments),
    rateLimit: undefined,
  });

  const appendTerminalMessages = (
    record: ThreadRecord,
    event: Extract<AgentEvent, { type: "turnComplete" | "ended" }>,
    phase: ThreadRecord["runtimePhase"],
    guardrailMessage: Message | null,
  ): Partial<ThreadRecord> => {
    const base = terminalRuntimePatch(record, phase);
    const guardrail = guardrailMessage
      && !record.messages.some((message) => message.role === "system" && message.content.startsWith("Agent stopped:"))
      ? guardrailMessage
      : null;
    if (record.streaming.length === 0) return appendEmptyTerminalMessage(record, base, guardrail);
    const message: Message = {
      id: crypto.randomUUID(),
      thread_id: event.threadId,
      role: "assistant",
      content: record.streaming,
      tool_calls: null,
      files_changed: null,
      cost_usd: event.type === "turnComplete" ? event.costUsd : null,
      tokens_used: event.type === "turnComplete" ? event.tokensIn + event.tokensOut || null : null,
      timestamp: new Date().toISOString(),
      sequence: messageSequenceFor(event.threadId),
      attachments: null,
    };
    return appendStreamingTerminalMessage(record, base, message, guardrail, event.threadId);
  };

  const appendEmptyTerminalMessage = (
    record: ThreadRecord,
    base: Partial<ThreadRecord>,
    guardrailMessage: Message | null,
  ): Partial<ThreadRecord> => {
    const currentTurnPersist = record.currentTurnMessageId
      ? queuePendingTurnPersistMessage(record, record.currentTurnMessageId)
      : {};
    if (!guardrailMessage) return { ...base, ...currentTurnPersist };
    const { messages, evicted } = capMessages([...record.messages, guardrailMessage]);
    return { ...base, ...currentTurnPersist, messages, ...(evicted ? { hasMoreMessages: true } : {}) };
  };

  const appendStreamingTerminalMessage = (
    record: ThreadRecord,
    base: Partial<ThreadRecord>,
    message: Message,
    guardrailMessage: Message | null,
    threadId: string,
  ): Partial<ThreadRecord> => {
    const { responseKey, nextLiveKey } = claimTurnResponseKey(record, threadId, message.id);
    const { messages, evicted } = capMessages([...record.messages, message, ...(guardrailMessage ? [guardrailMessage] : [])]);
    const assistantResponseKeys = pruneAssistantResponseKeys(
      { ...record.assistantResponseKeys, [message.id]: responseKey },
      messages,
    );
    return {
      ...base,
      currentTurnMessageId: message.id,
      ...queuePendingTurnPersistMessage(record, message.id),
      currentTurnResponseKey: nextLiveKey,
      assistantResponseKeys,
      thoughtSegments: closeOpenThoughtSegment(record.thoughtSegments),
      messages,
      ...(evicted ? { hasMoreMessages: true } : {}),
    };
  };

  /**
   * A Stop response can overtake queued terminal progress, so preserve the
   * streaming buffer until canonical recovery reconciles the assistant row.
   */
  const terminalSnapshotReset = (
    record: ThreadRecord,
    snapshot: TurnRuntimeSnapshot,
  ): Partial<ThreadRecord> => {
    const base = resetTurnEphemeral(record);
    if (record.streaming.length === 0) return base;
    const outcome: TurnOutcome | undefined =
      snapshot.phase === "completed" || snapshot.phase === "cancelled"
        || snapshot.phase === "interrupted" || snapshot.phase === "errored"
        ? snapshot.phase
        : undefined;
    const message: Message = {
      id: crypto.randomUUID(),
      thread_id: snapshot.threadId,
      role: "assistant",
      content: record.streaming,
      tool_calls: null,
      files_changed: null,
      cost_usd: null,
      tokens_used: null,
      timestamp: new Date().toISOString(),
      sequence: messageSequenceFor(snapshot.threadId),
      attachments: null,
      ...(outcome !== undefined ? { outcome } : {}),
    };
    return appendStreamingTerminalMessage(record, base, message, null, snapshot.threadId);
  };

  const resolvedTurnContextWindow = (event: Extract<AgentEvent, { type: "turnComplete" }>) =>
    event.contextWindow ?? getRec(event.threadId).context?.contextWindow;

  const updateTurnContext = (event: Extract<AgentEvent, { type: "turnComplete" }>): void => {
    if (event.tokensIn <= 0 || getRec(event.threadId).isCompacting) return;
    const contextWindow = resolvedTurnContextWindow(event);
    patchRec(event.threadId, {
      context: {
        lastTokensIn: event.tokensIn,
        contextWindow,
        totalProcessedTokens: event.totalProcessedTokens,
        tokensOut: event.tokensOut,
        cacheReadTokens: event.cacheReadTokens,
        cacheWriteTokens: event.cacheWriteTokens,
        costMultiplier: event.costMultiplier,
      },
    });
  };

  const synchronizeTerminalStatus = (threadId: string, status: "completed" | "errored" | "interrupted"): void => {
    useWorkspaceStore.setState((workspace) => ({
      threads: workspace.threads.map((thread) => thread.id === threadId ? { ...thread, status } : thread),
    }));
  };

  const cleanupTerminalRuntime = (
    threadId: string,
    phase: ThreadRecord["runtimePhase"],
  ): void => {
    useApprovalStore.getState().clearThread(threadId);
    clearStreamingTextUsage(threadId);
    useTaskStore.getState().clearTaskBubbleIfAwaitingReplacement(threadId);
    synchronizeTerminalStatus(threadId, terminalStatusFor(phase));
  };

  const releaseProviderLostRuntime = (threadId: string): void => {
    // The phase goes idle with the ending still unknown, so hold the queue explicitly rather than drain on a guess.
    clearDequeueTimer(threadId);
    useQueueStore.getState().suppressAutoDrain(threadId, "Provider disconnected");
    clearStreamingTextUsage(threadId);
    patchRec(threadId, {
      agentStartTime: undefined,
      runtimePhase: "idle",
      savingStatus: null,
    });
    const executionId = getRec(threadId).turnExecutionId;
    if (executionId) lostExecutionAwaitingEndingByThread.set(threadId, executionId);
  };

  const awaitsProviderLostEnding = (
    threadId: string,
    record: ThreadRecord,
    incomingExecutionId: string | undefined,
  ): boolean => record.runtimePhase === "idle"
    && incomingExecutionId !== undefined
    && record.turnExecutionId === incomingExecutionId
    && lostExecutionAwaitingEndingByThread.get(threadId) === incomingExecutionId;

  const runtimeOwnsTerminalEvent = (
    runtime: { incomingExecutionId: string | undefined; runtimeActive: boolean; runtimeRecord: ThreadRecord },
  ): boolean => runtime.runtimeActive
    && (!runtime.incomingExecutionId || runtime.runtimeRecord.turnExecutionId === runtime.incomingExecutionId);

  const matchesPersistedCompletion = (
    event: Extract<AgentEvent, { type: "turnComplete" | "ended" }>,
    runtime: { incomingExecutionId: string | undefined; runtimeRecord: ThreadRecord },
  ): boolean => event.type === "turnComplete"
    && runtime.runtimeRecord.runtimePhase === "completed"
    && runtime.incomingExecutionId !== undefined
    && runtime.runtimeRecord.turnExecutionId === runtime.incomingExecutionId;

  const suppressGuardrailQueueDrain = (
    event: Extract<AgentEvent, { type: "turnComplete" | "ended" }>,
    runtime: { incomingExecutionId: string | undefined; runtimeRecord: ThreadRecord },
  ): Message | null => {
    if (event.type !== "turnComplete") return null;
    const guardrail = guardrailMessageFor(event);
    if (!guardrail) return null;
    if (runtime.incomingExecutionId && runtime.runtimeRecord.turnExecutionId !== runtime.incomingExecutionId) {
      return guardrail;
    }
    clearDequeueTimer(event.threadId);
    const pauseReason = TERMINAL_STOP_REASON_MESSAGES[event.reason]?.split(".")[0];
    useQueueStore.getState().suppressAutoDrain(event.threadId, pauseReason);
    return guardrail;
  };

  const schedulePersistedCompletionDrain = (
    event: Extract<AgentEvent, { type: "turnComplete" | "ended" }>,
    runtime: { incomingExecutionId: string | undefined; runtimeRecord: ThreadRecord },
    guardrail: Message | null,
  ): void => {
    if (!matchesPersistedCompletion(event, runtime) || guardrail) return;
    scheduleDrainAfterEdit(event.threadId);
  };

  const handleTerminalEvent = (
    event: Extract<AgentEvent, { type: "turnComplete" | "ended" }>,
    runtime: { incomingExecutionId: string | undefined; runtimeActive: boolean; runtimeRecord: ThreadRecord },
  ): void => {
    if (releaseProviderLostTerminal(event, runtime)) return;
    if (event.type === "ended" && event.outcome === undefined) return;
    const guardrail = suppressGuardrailQueueDrain(event, runtime);
    const settlesProviderLost = awaitsProviderLostEnding(event.threadId, runtime.runtimeRecord, runtime.incomingExecutionId);
    if (!runtimeOwnsTerminalEvent(runtime) && !settlesProviderLost) {
      schedulePersistedCompletionDrain(event, runtime, guardrail);
      return;
    }
    const phase = terminalPhaseFor(event);
    if (!phase) return;
    lostExecutionAwaitingEndingByThread.delete(event.threadId);
    patchRec(event.threadId, (record) => appendTerminalMessages(record, event, phase, guardrail));
    conversationResidency.retainInactiveConversation(event.threadId);
    if (event.type === "turnComplete") updateTurnContext(event);
    cleanupTerminalRuntime(event.threadId, phase);
    if (phase === "completed" && !guardrail) scheduleDrainAfterEdit(event.threadId);
  };

  const releaseProviderLostTerminal = (
    event: Extract<AgentEvent, { type: "turnComplete" | "ended" }>,
    runtime: { incomingExecutionId: string | undefined; runtimeActive: boolean; runtimeRecord: ThreadRecord },
  ): boolean => {
    if (event.type !== "ended" || event.outcome !== undefined || event.reason !== "provider_lost") return false;
    if (!runtimeOwnsTerminalEvent(runtime)) return true;
    releaseProviderLostRuntime(event.threadId);
    return true;
  };

  const handleQuotaUpdate = (event: Extract<AgentEvent, { type: "quotaUpdate" }>): void => {
    if (!event.providerId) return;
    patchRec(event.threadId, (record) => {
      const sessionUsageByProvider = mergeSessionUsage(record.sessionUsageByProvider, event);
      return sessionUsageByProvider === record.sessionUsageByProvider ? {} : { sessionUsageByProvider };
    });
    observeQuotaUpdate(event);
  };

  const handleContextEstimate = (event: Extract<AgentEvent, { type: "contextEstimate" }>): void => {
    if (getRec(event.threadId).isCompacting) return;
    patchRec(event.threadId, (record) => ({
      context: {
        ...record.context,
        lastTokensIn: event.tokensIn > 0 ? event.tokensIn : record.context?.lastTokensIn ?? 0,
        contextWindow: event.contextWindow ?? record.context?.contextWindow,
        totalProcessedTokens: event.totalProcessedTokens ?? record.context?.totalProcessedTokens,
      },
    }));
  };

  const handleRateLimited = (event: Extract<AgentEvent, { type: "rateLimited" }>): void => {
    patchRec(event.threadId, {
      rateLimit: event.active
        ? { retryAfterMs: event.retryAfterMs, limitType: event.limitType, utilization: event.utilization }
        : undefined,
    });
  };

  const handleApiRetry = (event: Extract<AgentEvent, { type: "apiRetry" }>): void => {
    patchRec(event.threadId, {
      apiRetry: { errorStatus: event.errorStatus },
    });
  };

  const compactedSystemMessage = (threadId: string): void => {
    if (!getRec(threadId).isCompacting) return;
    appendMessageToThread(threadId, createSystemMessage(threadId, CONTEXT_COMPACTED_NOTICE));
  };

  const handleCompacting = (event: Extract<AgentEvent, { type: "compacting" }>): void => {
    if (!event.active) compactedSystemMessage(event.threadId);
    patchRec(event.threadId, (record) => ({
      isCompacting: event.active,
      ...(event.active
        ? {
            context: {
              ...record.context,
              lastTokensIn: 0,
              contextWindow: record.context?.contextWindow,
              totalProcessedTokens: record.context?.totalProcessedTokens,
            },
          }
        : {}),
    }));
  };

  const handleModelFallback = (event: Extract<AgentEvent, { type: "modelFallback" }>): void => {
    const actual = findModelById(event.actualModel);
    const actualModel = actual?.id ?? event.actualModel;
    patchRec(event.threadId, { lastFallback: { requestedModel: event.requestedModel, actualModel } });
    if (useWorkspaceStore.getState().activeThreadId !== event.threadId) return;
    const actualLabel = actual?.label ?? actualModel;
    const requestedLabel = findModelById(event.requestedModel)?.label ?? event.requestedModel;
    useToastStore.getState().show({
      kind: "info",
      title: `Switched to ${actualLabel}`,
      meta: `${requestedLabel} was unavailable`,
    });
  };

  const handleErrorEvent = (
    event: Extract<AgentEvent, { type: "error" }>,
    runtime: { incomingExecutionId: string | undefined; runtimeActive: boolean; runtimeRecord: ThreadRecord },
  ): void => {
    if (!runtime.runtimeActive || (runtime.incomingExecutionId && runtime.runtimeRecord.turnExecutionId !== runtime.incomingExecutionId)) return;
    clearStreamingTextUsage(event.threadId);
    const outcome = providerFailureOutcome(event.failure);
    patchRec(event.threadId, () => ({
      // A usage limit is an interruption the composer tray explains, not an error to surface.
      ...(outcome === "errored" ? { error: event.error, errorSource: "turn" as const } : {}),
      runtimePhase: outcome,
      streaming: "",
      streamingPreview: "",
      responseTextIsStreaming: false,
      agentStartTime: undefined,
      currentTurnMessageId: "",
      currentTurnResponseKey: "",
      toolCalls: [],
      isCompacting: false,
      rateLimit: undefined,
      apiRetry: undefined,
    }));
    useWorkspaceStore.setState((workspace) => ({
      threads: workspace.threads.map((thread) => thread.id === event.threadId ? { ...thread, status: outcome } : thread),
    }));
  };

  const handleMcpStartupStatus = (event: Extract<AgentEvent, { type: "mcpServerStartupStatus" }>): void => {
    if (event.status !== "failed" || useWorkspaceStore.getState().activeThreadId !== event.threadId) return;
    const reason = event.error || event.failureReason || "Startup failed";
    useToastStore.getState().show({
      kind: "failed",
      title: "MCP server unavailable",
      meta: `The turn will continue without it. ${event.name}: ${reason}`,
    });
  };

  const handleStopCommandFailure = (threadId: string, executionAtStop: string | null, error: unknown): void => {
    const record = get().records.get(threadId);
    if (!record || record.turnExecutionId !== executionAtStop) return;
    // Command failure cannot undo newer lifecycle truth or become a provider error.
    patchRec(threadId, { awaitingUserStopPersist: undefined, stopRequestedExecutionId: undefined });
    const phase = getThreadRuntimePhase(threadId, record);
    const canStillStop = isExecutingPhase(phase)
      || (phase === "idle" && get().runningThreadIds.has(threadId));
    if (!canStillStop || useWorkspaceStore.getState().activeThreadId !== threadId) return;
    const reason = error instanceof Error ? error.message : String(error);
    useToastStore.getState().show({
      kind: "failed",
      title: "Couldn't stop this turn",
      meta: `Try Stop again. ${reason}`,
      dedupeKey: `stop-failure:${threadId}`,
    });
  };

  const ignoreAgentEvent = (): void => {};

  const agentEventHandlers: AgentEventHandlerTable = {
    turnStarted: handleTurnStarted,
    message: handleMessageEvent,
    generatedAttachment: ignoreAgentEvent,
    toolUse: handleToolUse,
    toolResult: handleToolResult,
    toolBackgrounded: handleToolBackgrounded,
    turnComplete: handleTerminalEvent,
    error: handleErrorEvent,
    ended: handleTerminalEvent,
    system: handleSystemEvent,
    compacting: handleCompacting,
    compactSummary: ignoreAgentEvent,
    modelFallback: handleModelFallback,
    textDelta: handleTextDelta,
    reasoningDelta: handleReasoningDelta,
    toolInputDelta: ignoreAgentEvent,
    toolProgress: handleToolProgress,
    contextEstimate: handleContextEstimate,
    quotaUpdate: handleQuotaUpdate,
    providerUnavailable: ignoreAgentEvent,
    rateLimited: handleRateLimited,
    fastModeStatus: (event) => patchRec(event.threadId, { fastStatus: event.status }),
    apiRetry: handleApiRetry,
    hookStarted: handleHookStarted,
    hookProgress: handleHookProgress,
    hookCompleted: handleHookCompleted,
    approvalDecided: handleApprovalDecided,
    assistantMessageBoundary: handleAssistantMessageBoundary,
    goalUpdated: handleGoalUpdated,
    goalCleared: handleGoalCleared,
    mcpServerStartupStatus: handleMcpStartupStatus,
  };

  const copyDefinedThreadSettings = (
    source: Partial<ThreadSettings>,
    target: Partial<ThreadSettings>,
  ): void => {
    if (source.permissionMode !== undefined) target.permissionMode = source.permissionMode;
    if (source.interactionMode !== undefined) target.interactionMode = source.interactionMode;
    if (source.orchestrationMode !== undefined) target.orchestrationMode = source.orchestrationMode;
    if (source.reasoningLevel !== undefined) target.reasoningLevel = source.reasoningLevel;
  };

  const copyNullableThreadSettings = (
    source: Partial<ThreadSettings>,
    target: Partial<ThreadSettings>,
  ): void => {
    if ("thinking" in source) target.thinking = source.thinking;
    if ("fastMode" in source) target.fastMode = source.fastMode;
    if ("devinMode" in source) target.devinMode = source.devinMode;
    if ("defaultOpenInApp" in source) target.defaultOpenInApp = source.defaultOpenInApp;
  };

  const cleanThreadSettingsPatch = (settings: Partial<ThreadSettings>): Partial<ThreadSettings> => {
    const patch: Partial<ThreadSettings> = {};
    copyDefinedThreadSettings(settings, patch);
    copyNullableThreadSettings(settings, patch);
    return patch;
  };

  const workspaceThreadCoreSettingsPatch = (
    thread: ReturnType<typeof useWorkspaceStore.getState>["threads"][number],
    patch: Partial<ThreadSettings>,
  ) => {
    if (patch.permissionMode !== undefined) thread = { ...thread, permission_mode: patch.permissionMode };
    if (patch.interactionMode !== undefined) thread = { ...thread, interaction_mode: patch.interactionMode };
    if (patch.orchestrationMode !== undefined) thread = { ...thread, orchestration_mode: patch.orchestrationMode };
    if (patch.reasoningLevel !== undefined) thread = { ...thread, reasoning_level: patch.reasoningLevel };
    return thread;
  };

  const workspaceThreadComposerSettingsPatch = (
    thread: ReturnType<typeof useWorkspaceStore.getState>["threads"][number],
    patch: Partial<ThreadSettings>,
  ) => {
    if ("thinking" in patch) thread = { ...thread, thinking: patch.thinking ?? null };
    if ("devinMode" in patch) thread = { ...thread, devin_mode: patch.devinMode ?? null };
    return thread;
  };

  const workspaceThreadOpenInSettingsPatch = (
    thread: ReturnType<typeof useWorkspaceStore.getState>["threads"][number],
    patch: Partial<ThreadSettings>,
  ) => {
    if ("fastMode" in patch) thread = { ...thread, fast_mode: patch.fastMode ?? null };
    if ("defaultOpenInApp" in patch) thread = { ...thread, default_open_in_app: patch.defaultOpenInApp ?? null };
    return thread;
  };

  const workspaceThreadSettingsPatch = (
    thread: ReturnType<typeof useWorkspaceStore.getState>["threads"][number],
    patch: Partial<ThreadSettings>,
  ) => workspaceThreadOpenInSettingsPatch(
    workspaceThreadComposerSettingsPatch(workspaceThreadCoreSettingsPatch(thread, patch), patch),
    patch,
  );

  const definedThreadSettingsPatch = (patch: Partial<ThreadSettings>) => ({
    ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
    ...(patch.interactionMode !== undefined ? { interactionMode: patch.interactionMode } : {}),
    ...(patch.orchestrationMode !== undefined ? { orchestrationMode: patch.orchestrationMode } : {}),
    ...(patch.reasoningLevel !== undefined ? { reasoningLevel: patch.reasoningLevel } : {}),
  });

  const nullableThreadSettingsPatch = (patch: Partial<ThreadSettings>) => ({
    ...("thinking" in patch ? { thinking: patch.thinking } : {}),
    ...("fastMode" in patch ? { fastMode: patch.fastMode } : {}),
    ...("devinMode" in patch ? { devinMode: patch.devinMode } : {}),
    ...("defaultOpenInApp" in patch ? { defaultOpenInApp: patch.defaultOpenInApp } : {}),
  });

  const transportThreadSettingsPatch = (patch: Partial<ThreadSettings>) => ({
    ...definedThreadSettingsPatch(patch),
    ...nullableThreadSettingsPatch(patch),
  });

  type TurnPersistedPayload = Parameters<ThreadState["handleTurnPersisted"]>[0];

  const turnPersistStopState = (record: ThreadRecord, payload: TurnPersistedPayload) => {
    if (!record.awaitingUserStopPersist) {
      return { awaitingUserStopPersist: record.awaitingUserStopPersist, interruptStopFileNotice: record.interruptStopFileNotice };
    }
    // The stop's changed files arrive later on turn.fileEvidence for this execution.
    return {
      awaitingUserStopPersist: undefined,
      awaitingStopEvidenceExecutionId: payload.executionId ?? undefined,
      interruptStopFileNotice: record.interruptStopFileNotice,
    };
  };

  const persistedTurnMessages = (
    record: ThreadRecord,
    payload: TurnPersistedPayload,
    localMessageId: string,
  ): Message[] | undefined => {
    // Persistence can arrive before terminal progress, so preserve buffered
    // text before the terminal runtime patch clears it.
    const unflushedStreaming = payload.outcome !== undefined && record.streaming.length > 0;
    const ensured = payload.toolCallCount > 0 || unflushedStreaming
      ? ensureAssistantMessageForTurnPersist(record, payload.threadId, localMessageId, unflushedStreaming ? record.streaming : "")
      : undefined;
    if (payload.outcome === undefined) return ensured;
    return (ensured ?? record.messages).map((message) => message.id === localMessageId
      ? { ...message, outcome: payload.outcome, ...(payload.executionId !== undefined ? { outcomeExecutionId: payload.executionId } : {}) }
      : message);
  };

  const evidenceFileEffects = (record: ThreadRecord, event: TurnFileEvidenceEvent): Partial<ThreadRecord> => {
    const fileEffects = event.evidence.state === "recorded" || event.evidence.state === "unavailable" ? event.evidence.fileEffects : undefined;
    if (!fileEffects || event.turnId !== record.fileEffectTurnId || fileEffects.revision < record.fileEffectSummary.revision) return {};
    return { fileEffectSummary: fileEffects };
  };

  const projectFileEvidence = (
    record: ThreadRecord,
    event: TurnFileEvidenceEvent,
    currentThreadId: string | null,
  ): Partial<ThreadRecord> | undefined => {
    const fileEvidence = mergeFileEvidence(record.fileEvidence, [event]);
    if (fileEvidence === record.fileEvidence) return undefined;
    if (event.evidence.state === "tracking") return { fileEvidence };
    const filesChanged = event.evidence.state === "recorded" ? event.evidence.filesChanged : [];
    return {
      fileEvidence,
      ...evidenceMessageFiles(record, event, filesChanged, currentThreadId === event.threadId),
      ...evidenceStopNotice(record, event, filesChanged),
      ...evidenceFileEffects(record, event),
    };
  };

  const evidenceMessageFiles = (
    record: ThreadRecord,
    event: TurnFileEvidenceEvent,
    filesChanged: string[],
    isCurrentThread: boolean,
  ): Partial<ThreadRecord> => {
    if (event.messageId === null) return {};
    const localMessageId = resolveTurnPersistLocalMessageId(record, event.messageId);
    return {
      ...(filesChanged.length > 0 ? { persistedFilesChanged: { ...record.persistedFilesChanged, [localMessageId]: filesChanged } } : {}),
      ...(isCurrentThread ? latestTurnPatch(record, localMessageId, filesChanged) : {}),
    };
  };

  // A late result for an older turn never takes the bar from a newer one, and an empty result clears only its own.
  const latestTurnPatch = (record: ThreadRecord, localMessageId: string, filesChanged: string[]): Partial<ThreadRecord> => {
    const current = record.latestTurnWithChanges;
    if (filesChanged.length === 0) return current === localMessageId ? { latestTurnWithChanges: null } : {};
    const position = (id: string) => record.messages.findIndex((message) => message.id === id);
    return current && position(current) > position(localMessageId) ? {} : { latestTurnWithChanges: localMessageId };
  };

  const evidenceStopNotice = (record: ThreadRecord, event: TurnFileEvidenceEvent, filesChanged: string[]): Partial<ThreadRecord> => {
    if (record.awaitingStopEvidenceExecutionId !== event.executionId) return {};
    return {
      awaitingStopEvidenceExecutionId: undefined,
      ...(filesChanged.length > 0 ? { interruptStopFileNotice: { paths: filesChanged } } : {}),
    };
  };

  const persistedTerminalPhase = (
    record: ThreadRecord,
    payload: TurnPersistedPayload,
  ): ThreadRecord["runtimePhase"] | undefined => {
    const settlesProviderLost = awaitsProviderLostEnding(payload.threadId, record, payload.executionId ?? undefined);
    if (payload.outcome === undefined
      || payload.executionId !== record.turnExecutionId
      || (record.runtimePhase !== "running" && record.runtimePhase !== "finalizing" && !settlesProviderLost)) return undefined;
    if (payload.outcome === "completed") return "completed";
    if (payload.outcome === "errored") return "errored";
    return payload.outcome === "cancelled" ? "cancelled" : "interrupted";
  };

  const projectPersistedTurn = (
    record: ThreadRecord,
    payload: TurnPersistedPayload,
    terminalPhase: ThreadRecord["runtimePhase"] | undefined,
  ): Partial<ThreadRecord> => {
    if (payload.messageId === null) {
      return {
        messages: record.messages.map((message) => message.id === payload.settledMessage?.id
          ? { ...message, serverSequence: payload.settledMessage.sequence }
          : message),
        ...turnPersistStopState(record, payload),
        ...(terminalPhase ? terminalRuntimePatch(record, terminalPhase) : {}),
      };
    }
    const localMessageId = resolveTurnPersistLocalMessageId(record, payload.messageId);
    const messages = persistedTurnMessages(record, payload, localMessageId);
    const stopState = turnPersistStopState(record, payload);
    return {
      messages: (messages ?? record.messages).map((message) => message.id === localMessageId && payload.settledMessage?.id === payload.messageId
        ? { ...message, serverSequence: payload.settledMessage.sequence }
        : message),
      persistedToolCallCounts: { ...record.persistedToolCallCounts, [localMessageId]: payload.toolCallCount },
      serverMessageIds: { ...record.serverMessageIds, [localMessageId]: payload.messageId },
      ...clearPendingTurnPersistMessage(record, localMessageId),
      ...stopState,
      ...(terminalPhase ? terminalRuntimePatch(record, terminalPhase) : {}),
    };
  };

  const prepareOutgoingTurn = (threadId: string, content: string) => {
    const isControlCommand = isGoalControlCommand(content);
    const runningBeforeControl = isControlCommand ? new Set(get().runningThreadIds) : undefined;
    if (!isControlCommand && get().runningThreadIds.has(threadId)) {
      throw new TurnAdmissionError("busy", `Thread ${threadId} already has an active agent session`);
    }
    if (!isControlCommand) {
      if (!hasQueuedInput(threadId)) useQueueStore.getState().resumeAutoDrain(threadId);
      invalidateDeferredNarrativeEvents(threadId);
      useTaskStore.getState().prepareTaskBubbleForNewTurn(threadId);
    }
    return { isControlCommand, runningBeforeControl };
  };

  const pageSnapshotAttachments = (previewAnnotations: PreviewAnnotationBundle | undefined) =>
    previewAnnotations
      ? readPreviewAnnotationBundle(previewAnnotations).pages.flatMap((page) =>
          page.snapshot
            ? [{
                id: page.snapshot.id,
                name: previewAnnotationPageSnapshotName(page),
                mimeType: page.snapshot.mimeType,
                sizeBytes: page.snapshot.sizeBytes,
              }]
            : [])
      : [];

  const visibleSendAttachments = (
    attachments: AttachmentMeta[] | undefined,
    previewAnnotations: PreviewAnnotationBundle | undefined,
  ) => [
    ...(attachments?.map((attachment) => ({
      id: attachment.id, name: attachment.name, mimeType: attachment.mimeType, sizeBytes: attachment.sizeBytes,
    })) ?? []),
    ...pageSnapshotAttachments(previewAnnotations),
  ];

  const optimisticUserMessage = (
    threadId: string,
    content: string,
    displayContent: string | undefined,
    attachments: AttachmentMeta[] | undefined,
    previewAnnotations: PreviewAnnotationBundle | undefined,
    mentions: MessageMention[] | undefined,
    selectedTextComments: SelectedTextComment[] | undefined,
    replyToMessageId: string | undefined,
    quotedText: string | undefined,
    messageId: string = crypto.randomUUID(),
  ): Message => {
    const visibleAttachments = visibleSendAttachments(attachments, previewAnnotations);
    return {
      id: messageId, thread_id: threadId, role: "user", content: displayContent ?? content,
      tool_calls: null, files_changed: null, cost_usd: null, tokens_used: null,
      timestamp: new Date().toISOString(), sequence: messageSequenceFor(threadId),
      attachments: visibleAttachments.length > 0 ? visibleAttachments : null,
      previewAnnotations: previewAnnotations ?? null,
      mentions: mentions && mentions.length > 0 ? mentions : null,
      selectedTextComments: selectedTextComments ?? null,
      reply_to_message_id: replyToMessageId ?? null, quoted_text: quotedText ?? null,
    };
  };

  const sendSettingsPatch = (
    current: ThreadSettings,
    reasoningLevel: ReasoningLevel | undefined,
    orchestrationMode: OrchestrationMode | undefined,
    thinking: boolean | undefined,
    fastMode: boolean | undefined,
  ): Partial<ThreadRecord> => {
    const patch: Partial<ThreadSettings> = {};
    if (reasoningLevel !== undefined) patch.reasoningLevel = reasoningLevel;
    if (orchestrationMode !== undefined) patch.orchestrationMode = orchestrationMode;
    if (thinking !== undefined) patch.thinking = thinking;
    if (fastMode !== undefined) patch.fastMode = fastMode;
    return Object.keys(patch).length > 0 ? { settings: { ...current, ...patch } } : {};
  };

  const optimisticMessageWindowPatch = (state: ThreadState, threadId: string, message: Message): Partial<ThreadRecord> => {
    if (state.currentThreadId !== threadId) return {};
    const record = getThreadRecord(state.records, threadId);
    const { messages, evicted } = capMessages([...record.messages, message]);
    return { messages, ...(evicted ? { hasMoreMessages: true } : {}) };
  };

  const applyOptimisticSend = (
    threadId: string, message: Message, isControlCommand: boolean, responseKey: string,
    reasoningLevel: ReasoningLevel | undefined, orchestrationMode: OrchestrationMode | undefined,
    thinking: boolean | undefined, fastMode: boolean | undefined,
  ): void => {
    set((state) => {
      const record = getThreadRecord(state.records, threadId);
      return {
        records: patchThreadRecord(state.records, threadId, {
          ...resetTurnEphemeral(record),
          ...sendSettingsPatch(state.getThreadSettings(threadId), reasoningLevel, orchestrationMode, thinking, fastMode),
          ...optimisticMessageWindowPatch(state, threadId, message),
          agentStartTime: Date.now(), fileEffectSummary: { revision: 0, fileCount: 0, additions: 0, deletions: 0, effects: [] },
          currentTurnResponseKey: responseKey, ...(isControlCommand ? {} : { turnExecutionId: null, optimisticUserMessageId: message.id }),
          lastFallback: undefined, rateLimit: undefined, apiRetry: undefined, error: null,
          runtimePhase: isControlCommand ? record.runtimePhase : "running",
        }),
      };
    });
  };

  const ownsOptimisticRuntime = (
    record: ThreadRecord,
    isControlCommand: boolean,
    promptDiscarded: boolean,
    responseKey: string,
    executionId: string | null,
  ): boolean => {
    if (isControlCommand || promptDiscarded) return false;
    return record.currentTurnResponseKey === responseKey
      && record.turnExecutionId === executionId
      && record.runtimePhase === "running";
  };

  const rollbackFailedSend = (
    threadId: string, error: unknown,
    isControlCommand: boolean, runningBeforeControl: Set<string> | undefined,
    responseKey: string, executionId: string | null, userMessageId: string,
    alreadySent = false,
  ): SendMessageOutcome => {
    const message = sendFailureDetail(error);
    const activeSessionConflict = !isControlCommand && turnAdmissionFailureReason(error) === "busy";
    // A resend another window already sent is a normal outcome. Its turn owns the thread now, so
    // like a session conflict the optimistic prompt is dropped and the runtime is left alone.
    const discardPrompt = activeSessionConflict || alreadySent;
    let invalidateFailedPrompt = false;
    set((state) => {
      const record = getThreadRecord(state.records, threadId);
      // RPC failures may arrive after canonical admission or a newer prompt.
      if (!isControlCommand && record.optimisticUserMessageId !== userMessageId) return {};
      invalidateFailedPrompt = !isControlCommand && !discardPrompt;
      const ownsRuntime = ownsOptimisticRuntime(record, isControlCommand, discardPrompt, responseKey, executionId);
      return {
        records: patchThreadRecord(state.records, threadId, (current) => ({
          ...(alreadySent ? {} : { error: message, errorSource: "send" as const }),
          ...(current.optimisticUserMessageId === userMessageId ? { optimisticUserMessageId: null } : {}),
          ...(discardPrompt && state.currentThreadId === threadId ? { messages: current.messages.filter((item) => item.id !== userMessageId) } : {}),
          ...(ownsRuntime ? { agentStartTime: undefined, runtimePhase: "errored" as const } : {}),
        })),
      };
    });
    if (isControlCommand && runningBeforeControl?.has(threadId) && !get().runningThreadIds.has(threadId)) {
      set((state) => ({ runningThreadIds: new Set([...state.runningThreadIds, threadId]) }));
    }
    if (invalidateFailedPrompt) invalidateDeferredNarrativeEvents(threadId);
    pauseRejectedQueuedSend(threadId, error);
    return { sent: false, failureDetail: alreadySent ? null : message };
  };

  // Canonical lifecycle owns runtime state once its turn correlates to the
  // record, so a dropped legacy terminal event cannot strand the running set
  // or the composer gate.
  const reconcileCanonicalRuntime = (
    records: Map<string, ThreadRecord>,
    runningThreadIds: Set<string>,
    threadId: string,
  ): { records: Map<string, ThreadRecord>; runningThreadIds: Set<string> } => {
    const record = getThreadRecord(records, threadId);
    const turn = getCanonicalRuntimeTurn(threadId, record);
    const phase = turn ? phaseForTurnStatus(turn.status) : record.runtimePhase;
    const running = phase === "running" || phase === "finalizing";
    let nextRecords = records;
    const patch: Partial<ThreadRecord> = {};
    if (record.runtimePhase !== phase) patch.runtimePhase = phase;
    Object.assign(patch, succeedingTurnClaim(threadId, record, turn));
    // Stamp the execution identity on live claims so later reconciles and the
    // child lifecycle gate can keep correlating this turn to the record.
    const executionId = activeCanonicalExecutionId(turn);
    if (executionId && record.turnExecutionId !== executionId) {
      patch.turnExecutionId = executionId;
      patch.optimisticUserMessageId = null;
    }
    if (Object.keys(patch).length > 0) {
      nextRecords = patchThreadRecord(records, threadId, patch);
    }
    if (runningThreadIds.has(threadId) === running) {
      return { records: nextRecords, runningThreadIds };
    }
    const nextRunning = new Set(runningThreadIds);
    if (running) nextRunning.add(threadId);
    else nextRunning.delete(threadId);
    return { records: nextRecords, runningThreadIds: nextRunning };
  };

  const terminalCanonicalProjection = (threadId: string, record: ThreadRecord): Partial<ThreadRecord> => {
    const turn = getCanonicalRuntimeTurn(threadId, record);
    if (!turn || turn.status === "Pending" || turn.status === "Running") return {};
    const executionId = turn.executionId ?? record.turnExecutionId;
    if (!executionId) return {};
    const reset = succeedingTurnReset(record, executionId);
    const current = { ...record, ...reset };
    const streaming = appendTerminalMessages(current, { type: "ended", threadId, turnExecutionId: executionId, reason: "canonical-terminal" }, phaseForTurnStatus(turn.status), null);
    return { ...reset, ...streaming, turnExecutionId: executionId, ...recoverParentNarrative(threadId, record.canonicalAgent.state, { ...current, ...streaming }) };
  };

  const canonicalProgressProjection = (frame: CanonicalAgentProgressFrame, record: ThreadRecord): Partial<ThreadRecord> => {
    if (frame.phase !== "recovery") return terminalCanonicalProjection(frame.threadId, record);
    if (frame.phase === "recovery" && frame.loss === "runtime-restarted") {
      useApprovalStore.getState().clearThread(frame.threadId);
      const cleared = discardLostProgress(record);
      return { ...cleared, ...recoverParentNarrative(frame.threadId, record.canonicalAgent.state, { ...record, ...cleared }) };
    }
    return {
      ...terminalCanonicalProjection(frame.threadId, record),
      ...recoverParentNarrative(frame.threadId, record.canonicalAgent.state, record),
    };
  };

  const retireSettledConversation = (threadId: string, executionId: string | null | undefined): void => {
    const record = get().records.get(threadId);
    if (!record || !executionId || record.turnExecutionId !== executionId) return;
    if (conversationResidency.isConversationVisible(threadId)) return;
    if (!hasDurablySettledExecution(threadId, record, executionId)) return;
    if (persistedExecutionByThread.get(threadId) !== executionId) return;
    // Background tools and a lost provider can still deliver a result after terminal progress.
    if (hasPendingConversationResults(record) || lostExecutionAwaitingEndingByThread.has(threadId)) return;
    // Queued input starts the next turn here, and sending it clears the cached copy retirement relies on.
    if (hasQueuedInput(threadId)) return;
    invalidateDeferredNarrativeEvents(threadId);
    conversationResidency.retainInactiveConversation(threadId, executionId);
  };

  return {
    records: new Map<string, ThreadRecord>(),
    currentThreadId: null,
    runningThreadIds: new Set<string>(),
    pendingStopCounts: {},
    recapByThread: {},
    toolCallRecordCache: new LruCache<string, ToolCallRecord[]>(TOOL_CALL_CACHE_SIZE),
    recentlyAnsweredPlanMessageIds: new Set<string>(),

  applyCanonicalReconnectRecoveries: (recoveries) => {
    flushPendingTextDeltas();
    for (const recovery of recoveries) {
      if ("phase" in recovery) get().handleCanonicalProgress(recovery);
    }
    set((state) => {
      let records = state.records;
      let runningThreadIds = state.runningThreadIds;
      let changed = false;
      for (const recovery of recoveries) {
        if ("phase" in recovery) continue;
        const current = getThreadRecord(records, recovery.threadId);
        const update = applyCanonicalReconnectRecovery(current.canonicalAgent, recovery);
        if (update.replica === current.canonicalAgent) continue;
        if (update.installedSnapshot) streamingTextByteSizes.delete(recovery.threadId);
        records = patchThreadRecord(records, recovery.threadId, {
          canonicalAgent: update.replica,
          ...((update.installedSnapshot
            || (recovery.mode === "delta" && batchTouchesParentNarrative(recovery.events)))
            ? recoverParentNarrative(recovery.threadId, update.replica.state, { ...current, canonicalAgent: update.replica })
            : {}),
        });
        const reconciled = reconcileCanonicalRuntime(records, runningThreadIds, recovery.threadId);
        records = reconciled.records;
        runningThreadIds = reconciled.runningThreadIds;
        changed = true;
      }
      return changed
        ? { records, ...(runningThreadIds === state.runningThreadIds ? {} : { runningThreadIds }) }
        : {};
    });
  },

  beginCanonicalRecovery: (threadIds) => canonicalProgressBuffer.begin(threadIds),

  finishCanonicalRecovery: (token) => {
    for (const pending of canonicalProgressBuffer.finish(token)) {
      if (pending.overflowed) {
        set((state) => ({ records: patchThreadRecord(state.records, pending.threadId, (record) => ({
          canonicalAgent: { ...record.canonicalAgent, recoveryRequired: true },
        })) }));
        continue;
      }
      for (const frame of pending.frames) get().handleCanonicalProgress(frame);
    }
  },

  handleCanonicalProgress: (frame) => {
    flushCanonicalPublicationOrderFor(frame);
    if (shouldBufferCanonicalProgress(canonicalProgressBuffer, frame)) return;
    if (shouldDeferCanonicalProgress(frame)) {
      queueCanonicalProgressFrame(frame);
      return;
    }
    const current = get();
    if (!canReceiveCanonicalProgress(current, frame.threadId, (threadId) => conversationResidency.isDisplayConversationLeased(threadId))) return;
    const previous = getThreadRecord(current.records, frame.threadId);
    if (frame.phase === "live") {
      showLiveCanonicalProgress(frame, previous.canonicalAgent);
      return;
    }
    const update = applyCanonicalProgressFrame(previous.canonicalAgent, frame);
    if (update.replica === previous.canonicalAgent) return;
    set((state) => ({ records: patchThreadRecord(state.records, frame.threadId, { canonicalAgent: update.replica }) }));
    if (update.outcome !== "applied") return;
    const visibleChanged = canonicalProgressNeedsProjection(previous.canonicalAgent.state, update);
    // First publication effects run in event order before terminal canonical truth clears Running.
    dispatchCanonicalPublications(update.publications, { epoch: frame.epoch, state: update.replica.state });
    if (visibleChanged && shouldFlushCanonicalText(frame, update.replica.state)) flushPendingTextDeltas();
    set((state) => {
      const record = getThreadRecord(state.records, frame.threadId);
      const narrative = visibleChanged ? canonicalProgressProjection(frame, record) : {};
      const projection = visibleChanged
        ? { ...narrative, ...actionStopMessagesPatch(frame.threadId, { ...record, ...narrative }) }
        : {};
      const projected = { ...record, ...projection };
      const records = patchThreadRecord(state.records, frame.threadId, {
        ...projection,
        ...(visibleChanged && record.messages.length > 0 ? steeredMessagesPatch(frame.threadId, projected) : {}),
        ...reconcileSavedTurnStatuses(projected, drainedSavingEpoch(frame, previous)),
        serverMessageIds: canonicalSavedMessagesChanged(frame, previous)
          ? { ...projected.serverMessageIds, ...canonicalSavedMessageIds(projected) }
          : projected.serverMessageIds,
      });
      return visibleChanged ? reconcileCanonicalRuntime(records, state.runningThreadIds, frame.threadId) : { records };
    });
    retireSettledConversation(frame.threadId, previous.turnExecutionId);
  },

  handleCanonicalAgentEvents: (threadId, events) => {
    const stateBeforePush = get();
    if (
      !stateBeforePush.records.has(threadId)
      && stateBeforePush.currentThreadId !== threadId
      && !conversationResidency.isDisplayConversationLeased(threadId)
    ) return;
    let accepted = false;
    set((state) => {
      const current = getThreadRecord(state.records, threadId);
      const update = applyCanonicalPushEvents(current.canonicalAgent, threadId, events);
      if (update.replica === current.canonicalAgent) return {};
      accepted = update.outcome === "applied";
      const records = patchThreadRecord(state.records, threadId, {
        canonicalAgent: update.replica,
        ...(batchTouchesParentNarrative(events)
          ? recoverParentNarrative(threadId, update.replica.state, { ...current, canonicalAgent: update.replica })
          : {}),
      });
      const withSteers = patchThreadRecord(records, threadId, steeredMessagesPatch(threadId, getThreadRecord(records, threadId)));
      const reconciled = reconcileCanonicalRuntime(withSteers, state.runningThreadIds, threadId);
      return {
        records: reconciled.records,
        ...(reconciled.runningThreadIds === state.runningThreadIds ? {} : { runningThreadIds: reconciled.runningThreadIds }),
      };
    });
    if (
      accepted
      && threadId !== get().currentThreadId
      && conversationResidency.isDisplayConversationLeased(threadId)
    ) {
      void conversationResidency.refreshVisibleConversation(threadId);
    }
    if (accepted) dispatchCanonicalPublications(events);
  },

  cacheToolCallRecords: (key, records) => {
    get().toolCallRecordCache.set(key, records);
  },

  getCachedToolCallRecords: (key) => {
    return get().toolCallRecordCache.get(key) ?? null;
  },

  /** Evict the entire tool call record cache. Records are re-fetched on next expand. */
  clearToolCallRecordCache: () => {
    get().toolCallRecordCache.clear();
  },

  applyConversationMemoryPressure: (level) => {
    threadHydrator.applyMemoryPressure(level);
  },

  /**
   * Fetch the next batch of older messages for scroll-up pagination.
   * Uses sequence cursor to load messages older than what is currently in memory.
   * Guards against duplicate in-flight requests and stale thread responses.
   */
  loadOlderMessages: async (threadId) => {
    const rec = getRec(threadId);
    if (!canLoadHistoryPage(rec, "older")) return "skipped";

    const requestRecord = getRec(threadId);
    const cursor = requestRecord.oldestLoadedSequence;
    const epoch = requestRecord.loadEpoch;
    const request = {
      threadId,
      cursor: { version: 1 as const, beforeSequence: cursor },
      direction: "older" as const,
      generation: epoch,
      conversationRevision: requestRecord.conversationRevision,
      limit: HISTORY_PAGE_SIZE,
      maxBytes: CONVERSATION_HISTORY_PAGE_MAX_BYTES,
    };
    const requestHandle = conversationResidency.beginHistoryPageRequest(request);
    if (!requestHandle) return "skipped";
    setHistoryPageLoading(threadId, "older", true);

    try {
      const prefetchedPage = conversationResidency.takePrefetchedHistoryPage(request);
      const {
        identity: responseIdentity,
        messages: fetchedMessages,
        hasMore,
        answeredPlanMessageIds,
        narrativeByMessage,
        turnFileEvidence,
      } = prefetchedPage
        ?? await getTransport().loadOlderConversationPage(request);
      const olderMessages = prefetchedPage ? fetchedMessages
        : fetchedMessages.map((message) => ({ ...message, serverSequence: message.sequence }));

      const currentRecord = getRec(threadId);
      const currentIdentity = {
        threadId,
        cursor: { version: 1 as const, beforeSequence: currentRecord.oldestLoadedSequence },
        direction: "older" as const,
        generation: currentRecord.loadEpoch,
        conversationRevision: currentRecord.conversationRevision,
      };
      const ownsCurrentRequest = conversationResidency.canCommitHistoryPageRequest(
        requestHandle,
        currentIdentity,
        responseIdentity,
      );
      if (!canCommitVisibleHistoryPage(threadId, "older", ownsCurrentRequest)) return "skipped";

      const newCounts: Record<string, number> = {};
      for (const msg of olderMessages) {
        if (msg.tool_call_count && msg.tool_call_count > 0) {
          newCounts[msg.id] = msg.tool_call_count;
        }
      }

      patchRec(threadId, (r) => ({
        ...(() => {
          const merged = mergeConversationWindow(threadId, r.messages, olderMessages, "older");
          const retainedMessageIds = new Set(merged.messages.map((message) => message.id));
          return {
            messages: merged.messages,
            persistedToolCallCounts: filterPaginationMetadata(
              { ...newCounts, ...r.persistedToolCallCounts },
              retainedMessageIds,
            ),
            ...paginationFileEvidencePatch(r, turnFileEvidence, retainedMessageIds),
            serverMessageIds: filterPaginationMetadata(r.serverMessageIds, retainedMessageIds),
            narrativeByMessage: selectConversationNarrative(
              filterPaginationMetadata(
                { ...narrativeByMessage, ...r.narrativeByMessage },
                retainedMessageIds,
              ),
              merged.messages,
              {
                anchorMessageId: recallScrollPosition(threadId)?.anchorMessageId,
                maxBytes: CONVERSATION_NARRATIVE_BYTES,
              },
            ),
            answeredPlanMessageIds: new Set([
              ...r.answeredPlanMessageIds,
              ...(answeredPlanMessageIds ?? []),
            ].filter((messageId) => retainedMessageIds.has(messageId))),
            assistantResponseKeys: pruneAssistantResponseKeys(
              r.assistantResponseKeys,
              merged.messages,
            ),
            latestTurnWithChanges: r.latestTurnWithChanges
              && retainedMessageIds.has(r.latestTurnWithChanges)
              ? r.latestTurnWithChanges
              : null,
            oldestLoadedSequence: merged.messages[0]?.sequence ?? cursor,
            newestLoadedSequence: merged.messages.at(-1)?.sequence ?? r.newestLoadedSequence,
            hasMoreMessages: hasMore,
            hasNewerMessages: r.hasNewerMessages || merged.evictedNewer,
            isLoadingMore: false,
          };
        })(),
      }));

      conversationResidency.synchronizeConversation(threadId);
      const committedRecord = getRec(threadId);
      hydratePaginationFileChanges(
        threadId,
        new Set(olderMessages.map((message) => message.id)),
        {
          direction: "older",
          boundarySequence: committedRecord.oldestLoadedSequence,
          generation: committedRecord.loadEpoch,
          conversationRevision: committedRecord.conversationRevision,
        },
      );
      return "loaded";
    } catch {
      clearHistoryPageWhenCurrent(threadId, "older", requestHandle);
      return "failed";
    } finally {
      conversationResidency.finishHistoryPageRequest(requestHandle);
    }
  },

  /** Fetch the next batch below the resident window after newer rows were evicted. */
  loadNewerMessages: async (threadId) => {
    const rec = getRec(threadId);
    if (!canLoadHistoryPage(rec, "newer")) return "skipped";

    const requestRecord = getRec(threadId);
    const cursor = requestRecord.newestLoadedSequence;
    const epoch = requestRecord.loadEpoch;
    const request = {
      threadId,
      cursor: { version: 1 as const, afterSequence: cursor },
      direction: "newer" as const,
      generation: epoch,
      conversationRevision: requestRecord.conversationRevision,
      limit: HISTORY_PAGE_SIZE,
      maxBytes: CONVERSATION_HISTORY_PAGE_MAX_BYTES,
    };
    const requestHandle = conversationResidency.beginHistoryPageRequest(request);
    if (!requestHandle) return "skipped";
    setHistoryPageLoading(threadId, "newer", true);

    try {
      const {
        identity: responseIdentity,
        messages: newerMessages,
        hasMore,
        answeredPlanMessageIds,
        narrativeByMessage,
        turnFileEvidence,
      } = await getTransport().loadNewerConversationPage(request);

      const currentRecord = getRec(threadId);
      const currentIdentity = {
        threadId,
        cursor: { version: 1 as const, afterSequence: currentRecord.newestLoadedSequence },
        direction: "newer" as const,
        generation: currentRecord.loadEpoch,
        conversationRevision: currentRecord.conversationRevision,
      };
      const ownsCurrentRequest = conversationResidency.canCommitHistoryPageRequest(
        requestHandle,
        currentIdentity,
        responseIdentity,
      );
      if (!canCommitVisibleHistoryPage(threadId, "newer", ownsCurrentRequest)) return "skipped";

      const newCounts: Record<string, number> = {};
      for (const message of newerMessages) {
        if (message.tool_call_count && message.tool_call_count > 0) {
          newCounts[message.id] = message.tool_call_count;
        }
      }

      patchRec(threadId, (r) => ({
        ...(() => {
          const merged = mergeConversationWindow(threadId, r.messages,
            newerMessages.map((message) => ({ ...message, serverSequence: message.sequence })), "newer");
          const retainedMessageIds = new Set(merged.messages.map((message) => message.id));
          return {
            messages: merged.messages,
            persistedToolCallCounts: filterPaginationMetadata(
              { ...newCounts, ...r.persistedToolCallCounts },
              retainedMessageIds,
            ),
            ...paginationFileEvidencePatch(r, turnFileEvidence, retainedMessageIds),
            serverMessageIds: filterPaginationMetadata(r.serverMessageIds, retainedMessageIds),
            narrativeByMessage: selectConversationNarrative(
              filterPaginationMetadata(
                { ...narrativeByMessage, ...r.narrativeByMessage },
                retainedMessageIds,
              ),
              merged.messages,
              {
                anchorMessageId: recallScrollPosition(threadId)?.anchorMessageId,
                maxBytes: CONVERSATION_NARRATIVE_BYTES,
              },
            ),
            answeredPlanMessageIds: new Set([
              ...r.answeredPlanMessageIds,
              ...(answeredPlanMessageIds ?? []),
            ].filter((messageId) => retainedMessageIds.has(messageId))),
            assistantResponseKeys: pruneAssistantResponseKeys(
              r.assistantResponseKeys,
              merged.messages,
            ),
            latestTurnWithChanges: r.latestTurnWithChanges
              && retainedMessageIds.has(r.latestTurnWithChanges)
              ? r.latestTurnWithChanges
              : null,
            oldestLoadedSequence: merged.messages[0]?.sequence ?? r.oldestLoadedSequence,
            newestLoadedSequence: merged.messages.at(-1)?.sequence ?? cursor,
            hasMoreMessages: r.hasMoreMessages || merged.evictedOlder,
            hasNewerMessages: hasMore,
            isLoadingNewer: false,
          };
        })(),
      }));

      conversationResidency.synchronizeConversation(threadId);
      const committedRecord = getRec(threadId);
      hydratePaginationFileChanges(
        threadId,
        new Set(newerMessages.map((message) => message.id)),
        {
          direction: "newer",
          boundarySequence: committedRecord.newestLoadedSequence,
          generation: committedRecord.loadEpoch,
          conversationRevision: committedRecord.conversationRevision,
        },
      );
      return "loaded";
    } catch {
      clearHistoryPageWhenCurrent(threadId, "newer", requestHandle);
      return "failed";
    } finally {
      conversationResidency.finishHistoryPageRequest(requestHandle);
    }
  },

  /**
   * Send a user message and start the agent. Optimistically appends the
   * message to local state, marks the thread as running, then dispatches
   * to the transport layer. On failure, rolls back the running state.
   */
  sendMessage: async (threadId, content, model, permissionMode, attachments, displayContent, reasoningLevel, provider, thinking, fastMode, replyToMessageId, quotedText, mentions, previewAnnotations, goalObjective, orchestrationMode, selectedTextComments, approvalReviewMode, devinMode, messageId, resendOfSteerId, planCommentIds) => {
    conversationResidency.invalidateConversation(threadId);

    const { isControlCommand, runningBeforeControl } = prepareOutgoingTurn(threadId, content);
    const optimisticTurnResponseKey = createTurnResponseKey(threadId);
    const optimisticTurnExecutionId = isControlCommand ? getRec(threadId).turnExecutionId : null;

    const userMessage = optimisticUserMessage(
      threadId, content, displayContent, attachments, previewAnnotations, mentions,
      selectedTextComments, replyToMessageId, quotedText, messageId,
    );
    applyOptimisticSend(
      threadId, userMessage, isControlCommand, optimisticTurnResponseKey,
      reasoningLevel, orchestrationMode, thinking, fastMode,
    );

    try {
      const { interactionMode } = get().getThreadSettings(threadId);
      await getTransport().sendMessage({
        threadId,
        content,
        messageId: userMessage.id,
        model,
        permissionMode,
        approvalReviewMode,
        attachments,
        displayContent,
        reasoningLevel,
        provider: provider === undefined ? undefined : ProviderIdSchema.parse(provider),
        interactionMode,
        thinking,
        fastMode,
        replyToMessageId,
        quotedText,
        mentions,
        previewAnnotations,
        goalObjective,
        orchestrationMode,
        selectedTextComments,
        devinMode,
        resendOfSteerId,
        planCommentIds,
      });
      return { sent: true };
    } catch (error) {
      // Another window already settled this resend, so the queue item is spent, not retryable.
      const alreadySent = Boolean(resendOfSteerId) && error instanceof RpcError && error.code === "steer_resend_closed";
      if (alreadySent) useQueueStore.getState().settleQueuedDispatch(threadId, userMessage.id, true);
      return rollbackFailedSend(
        threadId, error, isControlCommand, runningBeforeControl,
        optimisticTurnResponseKey, optimisticTurnExecutionId, userMessage.id, alreadySent,
      );
    }
  },

  /** Request exact active turn stop and apply authoritative runtime result. */
  stopAgent: async (threadId) => {
    clearDequeueTimer(threadId);
    // Stop holds what was queued before the click. A message sent while the turn stops is the user's
    // next instruction, so it goes out once the stop settles (see the turn-end hold below).
    if (hasQueuedInput(threadId)) useQueueStore.getState().suppressAutoDrain(threadId, "Stopped by you");
    set((state) => ({
      pendingStopCounts: {
        ...state.pendingStopCounts,
        [threadId]: (state.pendingStopCounts[threadId] ?? 0) + 1,
      },
    }));
    const beforeStop = get().records.get(threadId);
    const executionAtStop = beforeStop?.turnExecutionId ?? null;
    patchRec(threadId, { awaitingUserStopPersist: true, stopRequestedExecutionId: executionAtStop ?? undefined });
    try {
      const result = await getTransport().stopAgent(threadId);
      const currentExecutionId = get().records.get(threadId)?.turnExecutionId;
      if (currentExecutionId === executionAtStop || currentExecutionId === result.turnExecutionId) {
        patchRec(threadId, { stopRequestedExecutionId: result.turnExecutionId ?? undefined });
        get().applyThreadRuntimeSnapshot(result.snapshot);
      }
    } catch (e) {
      handleStopCommandFailure(threadId, executionAtStop, e);
    }
    finally {
      set((state) => {
        const count = state.pendingStopCounts[threadId] ?? 0;
        if (count === 0) return state;
        const pendingStopCounts = { ...state.pendingStopCounts };
        if (count === 1) delete pendingStopCounts[threadId];
        else pendingStopCounts[threadId] = count - 1;
        return { pendingStopCounts };
      });
      invalidateDeferredNarrativeEvents(threadId);
      // A drain asked for while the stop was pending saw the thread as busy and gave up.
      scheduleDrainAfterEdit(threadId);
    }
  },

  setTurnSavingStatus: (status) => {
    set((state) => ({
      records: patchThreadRecord(state.records, status.threadId, (rec) => mergeTurnSavingStatus(rec, status)),
    }));
  },

  applyThreadRuntimeSnapshot: (snapshot) => {
    const running = snapshot.phase === "running" || snapshot.phase === "finalizing";
    if (!running) flushPendingTextDeltas();
    set((state) => {
      const nextRunning = new Set(state.runningThreadIds);
      if (running) nextRunning.add(snapshot.threadId);
      else nextRunning.delete(snapshot.threadId);
      return {
        runningThreadIds: nextRunning,
        records: patchThreadRecord(state.records, snapshot.threadId, (rec) => ({
          ...(running ? {} : terminalSnapshotReset(rec, snapshot)),
          turnExecutionId: snapshot.turnExecutionId,
          runtimePhase: snapshot.phase,
          ...savingSnapshotPatch(rec, snapshot),
          awaitingUserStopPersist: undefined,
          rateLimit: undefined,
          apiRetry: undefined,
        })),
      };
    });
  },

  transferThreadRuntime: (placeholderId, persistedId, options) => {
    set((state) => {
      const runtimeKnown = options?.runtimeKnown ?? true;
      // A running mark with no execution identity can never correlate to its
      // canonical turn, so an unknown runtime starts idle for canonical to claim.
      const source = runtimeKnown || !state.records.has(placeholderId)
        ? state.records
        : patchThreadRecord(state.records, placeholderId, { runtimePhase: "idle" });
      const records = transferOptimisticThreadRuntime(
        source,
        placeholderId,
        persistedId,
        runtimeKnown && state.runningThreadIds.has(placeholderId),
        createTurnResponseKey,
      );
      if (records === source) return {};
      const nextRunning = new Set(state.runningThreadIds);
      nextRunning.delete(placeholderId);
      const persistedRecord = getThreadRecord(records, persistedId);
      if (persistedRecord.runtimePhase === "running" || persistedRecord.runtimePhase === "finalizing") {
        nextRunning.add(persistedId);
      } else {
        nextRunning.delete(persistedId);
      }
      // Canonical events may have settled this turn before the identity moved.
      return reconcileCanonicalRuntime(records, nextRunning, persistedId);
    });
  },

  hydrateRunningThreads: (ids, observed) => {
    const resetPendingIds = new Set<string>();
    set((state) => {
      const hydration = hydrateRunningThreadRecords(
        state.records,
        state.runningThreadIds,
        ids,
        observed,
        resetTurnEphemeral,
        createTurnResponseKey,
      );
      if (!hydration) return {};
      hydration.resetPendingIds.forEach((threadId) => resetPendingIds.add(threadId));
      return { records: hydration.records, runningThreadIds: hydration.runningThreadIds };
    });
    for (const threadId of resetPendingIds) {
      clearStreamingTextUsage(threadId);
      invalidateDeferredNarrativeEvents(threadId);
      // Threads that left the running set may hold queued follow-ups; drains are
      // otherwise only scheduled by turnComplete, which reconnect can miss.
      if (!get().runningThreadIds.has(threadId)) scheduleDrainAfterEdit(threadId);
    }
  },

  hydrateThreadRuntimes: (snapshots, observed) => {
    const currentRecords = get().records;
    const acceptedSnapshots = observed
      ? snapshots.filter((snapshot) => {
        const observation = observed.get(snapshot.threadId);
        if (!observation) return true;
        const currentRecord = getThreadRecord(currentRecords, snapshot.threadId);
        const advanced = currentRecord.turnExecutionId !== observation.turnExecutionId
          || currentRecord.runtimePhase !== observation.runtimePhase;
        return !advanced
          || (currentRecord.turnExecutionId === snapshot.turnExecutionId
            && currentRecord.runtimePhase === snapshot.phase);
      })
      : snapshots;
    const runningThreadIds = acceptedSnapshots
      .filter((snapshot) => snapshot.phase === "running" || snapshot.phase === "finalizing")
      .map((snapshot) => snapshot.threadId);
    get().hydrateRunningThreads(runningThreadIds, observed);
    set((state) => {
      let records = state.records;
      for (const snapshot of acceptedSnapshots) {
        const record = getThreadRecord(records, snapshot.threadId);
        records = patchThreadRecord(records, snapshot.threadId, {
          turnExecutionId: snapshot.turnExecutionId,
          runtimePhase: snapshot.phase,
          ...savingSnapshotPatch(record, snapshot),
          ...((snapshot.phase === "running" || snapshot.phase === "finalizing") && {
            agentStartTime: getThreadRecord(records, snapshot.threadId).agentStartTime ?? Date.now(),
          }),
        });
      }
      return { records };
    });
  },

  /** Append a single message to the current thread's message list. */
  addMessage: (message) => {
    const current = get().currentThreadId;
    if (!current) return;
    patchRec(current, (rec) => {
      const { messages: capped, evicted } = capMessages([...rec.messages, message]);
      return {
        messages: capped,
        ...(evicted ? { hasMoreMessages: true } : {}),
      };
    });
  },

  removePersistedMessage: (threadId, messageId) => {
    conversationResidency.invalidateConversation(threadId);
    set((state) => {
      const record = state.records.get(threadId);
      if (!record || !record.messages.some((message) => message.id === messageId)) return state;
      return {
        records: patchThreadRecord(state.records, threadId, {
          messages: record.messages.filter((message) => message.id !== messageId),
        }),
      };
    });
  },

  /**
   * Reset the active thread's message list and ephemeral streaming state.
   * Does NOT reset runningThreadIds since agents may still be executing.
   */
  clearMessages: () => {
    const current = get().currentThreadId;
    if (current) {
      invalidateDeferredNarrativeEvents(current);
      conversationResidency.invalidateConversation(current);
    }
    flushPendingTextDeltas();
    if (current) clearStreamingTextUsage(current);

    get().toolCallRecordCache.clear();
    if (current) {
      set((state) => ({
        records: patchThreadRecord(state.records, current, {
          messages: [],
          error: null,
          streaming: "",
          streamingPreview: "",
      responseTextIsStreaming: false,
          toolCalls: [],
          currentTurnMessageId: "",
          pendingTurnPersistMessageIds: [],
          currentTurnResponseKey: "",
          assistantResponseKeys: {},
          oldestLoadedSequence: 0,
          newestLoadedSequence: 0,
          hasMoreMessages: false,
          hasNewerMessages: false,
          isLoadingMore: false,
          isLoadingNewer: false,
          loadEpoch: getThreadRecord(state.records, current).loadEpoch,
          persistedToolCallCounts: {},
          persistedFilesChanged: {},
          latestTurnWithChanges: null,
          serverMessageIds: {},
          narrativeByMessage: {},
        }),
      }));
    }
  },

  deactivateConversation: () => {
    const current = get().currentThreadId;
    if (current) invalidateDeferredNarrativeEvents(current);
    threadHydrator.deactivate();
  },

  /** Return per-thread settings, preferring in-memory overrides then DB-persisted values then defaults. */
  getThreadSettings: (threadId) => {
    const stored = get().records.get(threadId);
    if (stored) return stored.settings;

    // Hydrate from the thread's DB-persisted fields
    return resolveWorkspaceThreadSettings(threadId);
  },

  /**
   * Merge partial settings into the per-thread settings record and persist to the server.
   * Returns a Promise that resolves to true on success or false if the RPC fails.
   * undefined values in `settings` mean "don't change", not "clear".
   */
  setThreadSettings: (threadId, settings) => {
    const patch = cleanThreadSettingsPatch(settings);

    if (Object.keys(patch).length === 0) return Promise.resolve(false);

    get().applyPersistedThreadSettings(threadId, patch);
    return getTransport().updateThreadSettings(threadId, transportThreadSettingsPatch(patch)).catch(() => false);
  },

  applyPersistedThreadSettings: (threadId, settings) => {
    const patch = cleanThreadSettingsPatch(settings);
    if (Object.keys(patch).length === 0) return;

    set((state) => ({
      records: patchThreadRecord(state.records, threadId, {
        settings: { ...state.getThreadSettings(threadId), ...patch },
      }),
    }));

    useWorkspaceStore.setState((state) => ({
      threads: state.threads.map((thread) => thread.id === threadId
        ? workspaceThreadSettingsPatch(thread, patch)
        : thread),
    }));
  },

  clearThreadState: (threadId) => {
    persistedExecutionByThread.delete(threadId);
    const retainedOwners = new Set([...get().records].filter(([id]) => id !== threadId)
      .flatMap(([, record]) => record.canonicalAgent.ownerThreadId ? [record.canonicalAgent.ownerThreadId] : []));
    stableAgentEventPublications.forgetThread(threadId, retainedOwners);
    shownLiveFrames.forget(threadId);
    conversationResidency.invalidateConversation(threadId);
    clearNarrativeLoadState(threadId);
    clearDequeueTimer(threadId);
    invalidateDeferredNarrativeEvents(threadId);
    forgetScrollTop(threadId);

    const isCurrentThread = get().currentThreadId === threadId;

    set((state) => {
      const recapByThread = { ...state.recapByThread };
      delete recapByThread[threadId];

      return {
        records: deleteThreadRecord(state.records, threadId),
        recapByThread,
        pendingStopCounts: Object.fromEntries(
          Object.entries(state.pendingStopCounts).filter(([id]) => id !== threadId),
        ),
        ...(isCurrentThread ? { currentThreadId: null } : {}),
      };
    });
    deferredNarrativeGenerations.delete(threadId);

    if (isCurrentThread) {
      get().toolCallRecordCache.clear();
    }
  },

  clearThreadStateMany: (threadIds) => {
    if (threadIds.length === 0) return;

    for (const threadId of threadIds) {
      conversationResidency.invalidateConversation(threadId);
      clearNarrativeLoadState(threadId);
      clearDequeueTimer(threadId);
      invalidateDeferredNarrativeEvents(threadId);
      forgetScrollTop(threadId);
    }

    const currentThreadId = get().currentThreadId;
    const deletingCurrentThread = currentThreadId !== null && threadIds.includes(currentThreadId);

    set((state) => {

      const idsToDelete = new Set(threadIds);
      let records = state.records;
      for (const threadId of threadIds) {
        records = deleteThreadRecord(records, threadId);
      }
      const recapByThread: Record<string, ThreadRecapCacheEntry> = {};
      for (const [threadId, entry] of Object.entries(state.recapByThread)) {
        if (!idsToDelete.has(threadId)) {
          recapByThread[threadId] = entry;
        }
      }

      return {
        records,
        recapByThread,
        pendingStopCounts: Object.fromEntries(
          Object.entries(state.pendingStopCounts).filter(([id]) => !idsToDelete.has(id)),
        ),
        ...(deletingCurrentThread ? { currentThreadId: null } : {}),
      };
    });
    for (const threadId of threadIds) deferredNarrativeGenerations.delete(threadId);

    if (deletingCurrentThread) {
      get().toolCallRecordCache.clear();
    }
  },



  setForkMode: (threadId, forkState) => {
    patchRec(threadId, { forkMode: forkState });
  },

  setPlanQuestions: (threadId, questions) => {
    patchRec(threadId, {
      planQuestions: questions,
      planAnswers: recommendedPlanAnswers(questions),
      activeQuestionIndex: 0,
      planQuestionsStatus: "pending",
    });
  },

  reconcilePlanQuestions: (threadId, revision, pending) => {
    const record = getThreadRecord(get().records, threadId);
    if (record.planQuestionsRevision !== revision) return;
    if (!pending) {
      if (record.planQuestionsStatus === "pending") {
        patchRec(threadId, { planQuestions: null, planAnswers: new Map(), activeQuestionIndex: 0, planQuestionsStatus: "idle" });
      }
      return;
    }
    if (record.planQuestionsStatus === "idle" && !record.answeredPlanMessageIds.has(pending.assistantMessageId)) {
      get().setPlanQuestions(threadId, pending.questions);
    }
  },

  setPlanAnswer: (threadId, questionId, answer) => {
    patchRec(threadId, (rec) => {
      const updated = new Map(rec.planAnswers);
      updated.set(questionId, answer);
      return { planAnswers: updated };
    });
  },

  setActiveQuestionIndex: (threadId, index) => {
    patchRec(threadId, { activeQuestionIndex: index });
  },

  submitPlanAnswers: async (threadId) => {
    const rec = getRec(threadId);
    const answersMap = rec.planAnswers;
    const questions = rec.planQuestions ?? [];
    const { permissionMode, reasoningLevel, thinking } = get().getThreadSettings(threadId);

    const answers: PlanAnswer[] = questions.map((q) => {
      const a = answersMap.get(q.id);
      return a ?? { questionId: q.id, selectedOptionId: null, freeText: null };
    });

    set((s) => ({
      records: patchThreadRecord(s.records, threadId, {
        planQuestionsStatus: "answered",
        agentStartTime: Date.now(),
      }),
    }));

    try {
      await getTransport().answerPlanQuestions(
        threadId,
        answers,
        permissionMode,
        reasoningLevel,
        thinking ?? undefined,
      );
    } catch (e) {
      set((s) => ({
        records: patchThreadRecord(s.records, threadId, {
          planQuestionsStatus: "pending",
          error: sendFailureDetail(e),
          errorSource: "send",
        }),
      }));
      showSendFailureToast(sendFailureDetail(e));
    }
  },

  clearPlanQuestions: (threadId) => {
    const { planQuestions, planAnswers, activeQuestionIndex, planQuestionsStatus } = getRec(threadId);
    patchRec(threadId, {
      planQuestions: null,
      planAnswers: new Map(),
      activeQuestionIndex: 0,
      planQuestionsStatus: "idle",
    });
    const dismissedRevision = getRec(threadId).planQuestionsRevision;
    void getTransport()
      .dismissPlanQuestions(threadId)
      .catch((err: unknown) => {
        // The provider is still waiting on the questions, so the dock must come back, unless a newer batch arrived
        // meanwhile, even one already answered or cleared.
        if (getRec(threadId).planQuestionsRevision === dismissedRevision) {
          patchRec(threadId, { planQuestions, planAnswers, activeQuestionIndex, planQuestionsStatus });
        }
        useToastStore.getState().show({
          kind: "failed",
          title: "Could not dismiss questions",
          meta: sendFailureDetail(err),
        });
      });
  },

  markPlanAnswered: (threadId, assistantMessageId) => {
    set((state) => {
      const rec = getThreadRecord(state.records, threadId);
      const nextSet = new Set(rec.answeredPlanMessageIds);
      nextSet.add(assistantMessageId);
      const nextRecent = new Set(state.recentlyAnsweredPlanMessageIds);
      nextRecent.add(assistantMessageId);
      return {
        records: patchThreadRecord(state.records, threadId, {
          answeredPlanMessageIds: nextSet,
          planQuestions: null,
          planAnswers: new Map(),
          activeQuestionIndex: 0,
          planQuestionsStatus: "idle",
        }),
        recentlyAnsweredPlanMessageIds: nextRecent,
      };
    });
    window.setTimeout(() => {
      set((s) => {
        if (!s.recentlyAnsweredPlanMessageIds.has(assistantMessageId)) return {};
        const next = new Set(s.recentlyAnsweredPlanMessageIds);
        next.delete(assistantMessageId);
        return { recentlyAnsweredPlanMessageIds: next };
      });
    }, 800);
  },

  markPlanDismissed: (threadId, assistantMessageId) => {
    set((state) => {
      const rec = getThreadRecord(state.records, threadId);
      const nextSet = new Set(rec.answeredPlanMessageIds);
      nextSet.add(assistantMessageId);
      return {
        records: patchThreadRecord(state.records, threadId, {
          answeredPlanMessageIds: nextSet,
          planQuestions: null,
          planAnswers: new Map(),
          activeQuestionIndex: 0,
          planQuestionsStatus: "idle",
        }),
      };
    });
  },



  refreshThreadGoal: async (threadId) => {
    const lookup = await getTransport().getThreadGoal(threadId);
    applyGoalLookup(threadId, lookup);
    return lookup;
  },

  clearThreadGoal: async (threadId) => {
    const lookup = await getTransport().clearThreadGoal(threadId);
    applyGoalLookup(threadId, lookup);
    return lookup;
  },

  loadNarrativeForMessage: async (messageId, explicitThreadId, options) => {
    const currentId = explicitThreadId ?? get().currentThreadId;
    if (!currentId) return;
    const context = resolveNarrativeLoadContext(get().records, currentId, messageId);
    if (!context) return;
    const { cacheKey, message, generation, detailAfter, hasDetail } = context;
    if (shouldSkipNarrativeLoad(cacheKey, hasDetail, options)) return;
    const existing = narrativeInflight.get(cacheKey);
    if (existing) return existing;
    const p = getTransport()
      .loadTurn(currentId, {
        limit: 1,
        before: message.sequence + 1,
        detail: {
          limit: NARRATIVE_DETAIL_LIMIT,
          ...(detailAfter ? { after: detailAfter } : {}),
        },
      })
      .then((entries) => {
        if (!isCurrentNarrativeGeneration(cacheKey, generation)) return;
        const current = narrativeRecordWithMessage(get().records, currentId, messageId);
        if (!current) return;
        const merged = mergeNarrativeEntries(current.narrativeByMessage[messageId], entries);
        if (measureConversationValue(merged) > CONVERSATION_NARRATIVE_BYTES) {
          // Keep the already-rendered window intact. The cursor stays put so a
          // later visible lease cannot silently skip detail that did not fit.
          return;
        }
        if (!isCurrentNarrativeGeneration(cacheKey, generation)) return;
        recordNarrativeWindowCursor(cacheKey, entries);
        // The detail rows cause the loader effect to run immediately. Clear
        // this completed request first so that effect can request the next
        // bounded window instead of observing a promise about to settle.
        if (narrativeInflight.get(cacheKey) === p) narrativeInflight.delete(cacheKey);
        patchRec(currentId, (r) => ({
          narrativeByMessage: selectConversationNarrative(
            { ...r.narrativeByMessage, [messageId]: merged },
            r.messages,
            {
              anchorMessageId: messageId,
              maxBytes: CONVERSATION_NARRATIVE_BYTES,
            },
          ),
        }));
      })
      .catch((err) => {
        console.warn("[narrative] turn.load failed", { messageId, err });
      })
      .finally(() => {
        if (narrativeInflight.get(cacheKey) === p) narrativeInflight.delete(cacheKey);
      });
    narrativeInflight.set(cacheKey, p);
    return p;
  },

  isNarrativeLoaded: (threadId, messageId) => narrativeLoaded.has(narrativeKey(threadId, messageId)),

  evictNarrativeForMessage: (messageId, explicitThreadId) => {
    const currentId = explicitThreadId ?? get().currentThreadId;
    if (!currentId) return;
    revokeNarrativeLoadState(narrativeKey(currentId, messageId));
    patchRec(currentId, (rec) => {
      if (!(messageId in rec.narrativeByMessage)) return {};
      const next = { ...rec.narrativeByMessage };
      delete next[messageId];
      return { narrativeByMessage: next };
    });
  },

  /**
   * Process a real-time agent event (sidecar or legacy CLI format).
   * Updates per-thread streaming text, tool calls, and running state.
   * On turn completion, commits any buffered streaming content as a
   * message and schedules tool call fade-out animations.
   */
  handleAgentEvent: (event, canonicalPublication) => {
    if (!hasAgentEventHandler(agentEventHandlers, event)) return;
    if (canonicalPublication && event.type === "turnStarted" && Object.values(getRec(event.threadId).canonicalAgent.state.turns)
      .some((turn) => turn.executionId === event.turnExecutionId && turn.status !== "Pending" && turn.status !== "Running")) return;
    const runtime = prepareAgentEvent({
      acceptPublication: (incoming) => canonicalPublication
        ? stableAgentEventPublications.acceptCanonical(incoming, canonicalPublication)
        : stableAgentEventPublications.accept(incoming, getRec(incoming.threadId).canonicalAgent.progress?.epoch),
      clearApiRetry: (id) => patchRec(id, { apiRetry: undefined }),
      clearRateLimit: (id) => patchRec(id, { rateLimit: undefined }),
      flushPendingTextDeltas,
      getCurrentThreadId: () => get().currentThreadId,
      getRecord: getRec,
      getRunningThreadIds: () => get().runningThreadIds,
      invalidateConversation: (id) => conversationResidency.invalidateConversation(id),
      invalidateDeferredNarrativeEvents,
      isDisplayConversationLeased: (id) => conversationResidency.isDisplayConversationLeased(id),
      promoteDeferredNarrativeEvents,
      scheduleDeferredNarrativeCleanup,
    }, event);
    if (!runtime) return;
    dispatchAgentEvent(agentEventHandlers, event, runtime);
  },
  appendServerNotice: (threadId, message) => {
    set((state) => {
      const rec = state.records.get(threadId);
      if (!rec || rec.loading || rec.hasNewerMessages || rec.messages.some((m) => m.id === message.id)) return state;
      const { messages, evicted } = capMessages([...rec.messages, message]);
      return {
        records: patchThreadRecord(state.records, threadId, { messages, ...(evicted ? { hasMoreMessages: true } : {}) }),
      };
    });
  },
  handleFileEffectsUpdated: (threadId, turnId, summary) => {
    set((state) => {
      const rec = getThreadRecord(state.records, threadId);
      if (rec.fileEffectTurnId !== turnId) return state;
      if (summary.revision <= rec.fileEffectSummary.revision) {
        return state;
      }
      return {
        records: patchThreadRecord(state.records, threadId, {
          fileEffectTurnId: turnId,
          fileEffectSummary: summary,
        }),
      };
    });
  },

  recordThreadRecapGeneration: ({
    threadId,
    text,
    signature,
    coveredMessageId,
    generatedAt,
    source,
  }) => {
    set((state) => {
      const previous = state.recapByThread[threadId];
      return {
        recapByThread: {
          ...state.recapByThread,
          [threadId]: {
            text,
            signature,
            coveredMessageId,
            generatedAt,
            ...(source === "automatic"
              ? { lastAutoGeneratedAt: generatedAt }
              : previous?.lastAutoGeneratedAt
                ? { lastAutoGeneratedAt: previous.lastAutoGeneratedAt }
                : {}),
          },
        },
      };
    });
  },

  clearInterruptStopFileNotice: (threadId) => {
    patchRec(threadId, { interruptStopFileNotice: undefined });
  },

  handleTurnPersisted: (payload) => {
    flushPendingTextDeltas();
    const resident = get().records.get(payload.threadId);
    const cached = getCachedRecord(payload.threadId);
    conversationResidency.invalidateConversation(payload.threadId);
    const terminalPhase = persistedTerminalPhase(getRec(payload.threadId), payload);
    if (terminalPhase) lostExecutionAwaitingEndingByThread.delete(payload.threadId);

    set((state) => {
      if (!resident && cached) {
        const empty = createEmptyThreadRecord();
        const record = {
          ...empty,
          ...cached,
          fileEffectSummary: cached.settledFileEffectSummary ?? empty.fileEffectSummary,
        };
        cacheRecord(payload.threadId, projectConversationCacheState({
          ...record,
          ...projectPersistedTurn(record, payload, undefined),
        }));
        return {};
      }
      return {
        records: patchThreadRecord(
          state.records,
          payload.threadId,
          projectPersistedTurn(
            getThreadRecord(state.records, payload.threadId),
            payload,
            terminalPhase,
          ),
        ),
      };
    });

    if (terminalPhase) cleanupTerminalRuntime(payload.threadId, terminalPhase);
    if (resident && payload.executionId && payload.executionId === resident.turnExecutionId) {
      persistedExecutionByThread.set(payload.threadId, payload.executionId);
    }
    retireSettledConversation(payload.threadId, payload.executionId);
  },

  handleTurnFileEvidence: (event) => {
    const resident = get().records.get(event.threadId);
    const cached = getCachedRecord(event.threadId);
    set((state) => {
      if (!resident && cached) {
        const empty = createEmptyThreadRecord();
        const record = { ...empty, ...cached, fileEffectSummary: cached.settledFileEffectSummary ?? empty.fileEffectSummary };
        const patch = projectFileEvidence(record, event, state.currentThreadId);
        if (patch) cacheRecord(event.threadId, projectConversationCacheState({ ...record, ...patch }));
        return {};
      }
      const patch = projectFileEvidence(getThreadRecord(state.records, event.threadId), event, state.currentThreadId);
      return patch ? { records: patchThreadRecord(state.records, event.threadId, patch) } : {};
    });

    if (event.evidence.state === "recorded" && event.evidence.filesChanged.length > 0) {
      useWorkspaceStore.setState((ws) => ({
        threads: ws.threads.map((t) =>
          t.id === event.threadId && !t.has_file_changes
            ? { ...t, has_file_changes: true }
            : t,
        ),
      }));
    }
  },
  };
});

function clearSettledStopFailures(state: ThreadState, previous: ThreadState): void {
  for (const [threadId, record] of state.records) {
    const before = previous.records.get(threadId);
    if (record !== before && (!isThreadRuntimeActive(threadId, record)
      || record.turnExecutionId !== before?.turnExecutionId)) {
      useToastStore.getState().dismissByKey(`stop-failure:${threadId}`);
    }
  }
}

/** Whether the user's own Stop, from this window, ended the thread's latest turn. */
function endedByUserStop(threadId: string, record: ThreadRecord, state: ThreadState): boolean {
  if ((state.pendingStopCounts[threadId] ?? 0) > 0) return true;
  return record.stopRequestedExecutionId !== undefined && record.stopRequestedExecutionId === record.turnExecutionId;
}

function holdQueueAfterUnfinishedTurn(threadId: string, record: ThreadRecord, state: ThreadState): void {
  clearDequeueTimer(threadId);
  // `stopAgent` already held what was queued at the click; anything left was sent while it stopped.
  if (endedByUserStop(threadId, record, state)) {
    scheduleDrainAfterEdit(threadId);
    return;
  }
  const queue = useQueueStore.getState();
  if (queue.autoDrainSuppressedThreadIds.has(threadId)) return;
  const phase = getThreadRuntimePhase(threadId, record);
  queue.suppressAutoDrain(threadId, phase === "errored" ? "Turn failed" : "Turn interrupted");
}

/**
 * Holds a thread's queued follow-ups when its latest turn ends without completing.
 * Observing the phase catches every writer that settles a turn (events, persistence, canonical
 * reconciliation, snapshots), and the hold lives in the queue store because thread records are
 * evicted when the user switches threads while the queue is not.
 */
useThreadStore.subscribe((state, previous) => {
  if (state.records === previous.records) return;
  clearSettledStopFailures(state, previous);
  const { queues, editingThreadId } = useQueueStore.getState();
  // A message open in the editor is popped from its queue but is still queued input.
  const pending = Object.keys(queues).filter((threadId) => queues[threadId]?.length || threadId === editingThreadId);
  for (const threadId of pending) {
    const record = state.records.get(threadId);
    const before = previous.records.get(threadId);
    if (!record || record === before) continue;
    const ended = endedWithoutCompleting(getThreadRuntimePhase(threadId, record));
    const wasEnded = before !== undefined && endedWithoutCompleting(getThreadRuntimePhase(threadId, before));
    if (ended && !wasEnded) holdQueueAfterUnfinishedTurn(threadId, record, state);
  }
});

import { useApprovalStore } from "./approvalStore";

/**
 * Appends a server-written notice exactly once. A load in flight may have read
 * the thread before the notice was committed, so the append waits for it to
 * settle; `appendServerNotice` skips the notice when the load already holds it.
 */
export function appendServerNoticeOnceLoaded(threadId: string, notice: Message): void {
  const isLoading = (state: ThreadState) => state.records.get(threadId)?.loading === true;
  if (!isLoading(useThreadStore.getState())) {
    useThreadStore.getState().appendServerNotice(threadId, notice);
    return;
  }
  const unsubscribe = useThreadStore.subscribe((state) => {
    if (isLoading(state)) return;
    unsubscribe();
    state.appendServerNotice(threadId, notice);
  });
}
