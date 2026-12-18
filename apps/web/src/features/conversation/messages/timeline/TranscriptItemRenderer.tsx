import { memo, useMemo, type ComponentType, type RefObject } from "react";
import { NarrativeFlow, type SubagentRosterTarget } from "@/features/conversation/narrative";
import { NarrativeIndicator } from "@/features/conversation/narrative/NarrativeIndicator";
import { StillRunning } from "@/features/conversation/narrative/StillRunning";
import { TurnChangesBar } from "../../turn/TurnChangesBar";
import { TurnMetaLine } from "../../turn/TurnMetaLine";
import { LiveWorkFold, WorkFold, workFoldLabel } from "../../turn/WorkFold";
import { NO_ATTENTION, turnAttention, type AttentionCall, type TurnAttention } from "../../turn/turn-attention";
import { rosterOf, useSubagentRosterStore } from "@/features/subagents/state/subagentRosterStore";
import { useSpanDuration } from "@/features/subagents/live-duration";
import { TurnEndNotice } from "../../turn-ending/TurnEndNotice";
import { ThreadTurnEndNotice } from "../../turn-ending/ThreadTurnEndNotice";
import { MessageBubble } from "../MessageBubble";
import { VisibleNarrativeLoader } from "../TranscriptNarrativeRow";
import type { Message } from "@/transport";
import type { AgentDisplayState, ChatVirtualItem } from "../virtual-items";

/** Props for {@link TranscriptItemRenderer}. */
export interface TranscriptItemRendererProps {
  /** The virtual transcript row to render. */
  item: ChatVirtualItem;
  /** Whether this row's disclosure is open. Only work folds read it. */
  expanded?: boolean;
  /** DOM ids of the rows a work fold opened, space separated, for the fold to group. */
  ownedRowIds?: string;
  /** Opens or closes a work fold by its row key. */
  onToggleGroup?: (key: string) => void;
  /** Manual expansion state for persisted turn-change summaries. */
  turnExpandRef?: RefObject<Map<string, boolean>>;
  /** Activates branch mode from a message. */
  onBranch?: (message: Message) => void;
  /** Opens a selected canonical child through the composition root. */
  onSubagentSelect?: (id: string, target: SubagentRosterTarget) => void;
  /** Scrolls to the referenced message. */
  onScrollToMessage?: (messageId: string) => void;
  /** Current persisted assistant message id for each displayed thread. */
  currentTurnMessageIdByThread: Record<string, string>;
  /** Thread that owns the displayed transcript. */
  threadId: string | null | undefined;
  /** Controls the parent-agent provenance label on child prompts. */
  showParentAgentProvenance: boolean;
}

type TranscriptItemComponent = ComponentType<TranscriptItemRendererProps>;

type MessageTranscriptItem = Extract<ChatVirtualItem, { type: "message" }>;

/** Whether a message row withholds its agent actions: only a row without a display state or a completed one offers them. */
export function agentActionsDisabledFor(agentDisplayState: AgentDisplayState | undefined): boolean {
  return agentDisplayState != null && agentDisplayState.phase !== "completed";
}

/** Renders a message virtual item and withholds actions while its agent response remains active. */
function MessageTranscriptItemRenderer({
  item,
  onBranch,
  onScrollToMessage,
  currentTurnMessageIdByThread,
  showParentAgentProvenance,
}: TranscriptItemRendererProps) {
  const messageItem = item as MessageTranscriptItem;
  const isJustPersisted =
    messageItem.message.role === "assistant"
    && currentTurnMessageIdByThread[messageItem.message.thread_id] === messageItem.message.id
    && messageItem.agentDisplayState?.phase !== "completed";
  const agentActionsDisabled = agentActionsDisabledFor(messageItem.agentDisplayState);
  return (
    <div className={isJustPersisted ? "agent-response-just-persisted" : ""}>
      {messageItem.message.role === "assistant" && !messageItem.message.is_internal ? (
        <VisibleNarrativeLoader threadId={messageItem.message.thread_id} messageId={messageItem.message.id} />
      ) : null}
      <MessageBubble
        message={messageItem.message}
        onBranch={agentActionsDisabled ? undefined : onBranch}
        onScrollToMessage={onScrollToMessage}
        agentDisplayState={messageItem.agentDisplayState}
        textIsStreaming={messageItem.textIsStreaming}
        turnCounts={messageItem.turnCounts}
        showParentAgentProvenance={showParentAgentProvenance}
      />
    </div>
  );
}

/** Renders the end-of-turn changes bar. */
function TurnChangesTranscriptItemRenderer({ item, threadId, turnExpandRef }: TranscriptItemRendererProps) {
  const changes = item as Extract<ChatVirtualItem, { type: "turn-changes" }>;
  return (
    <div className="my-1">
      <TurnChangesBar
        threadId={threadId}
        messageId={changes.messageId}
        filesChanged={changes.filesChanged}
        isLatestTurn={changes.isLatestTurn}
        manualExpandRef={turnExpandRef}
      />
    </div>
  );
}

/** Renders the live narrative flow. */
function NarrativeFlowTranscriptItemRenderer({ item, onSubagentSelect }: TranscriptItemRendererProps) {
  const flow = item as Extract<ChatVirtualItem, { type: "narrative-flow" }>;
  return (
    <NarrativeFlow
      toolCalls={flow.toolCalls}
      hooks={flow.hooks}
      approvals={flow.approvals}
      thoughtSegments={flow.thoughtSegments}
      streamingText={flow.streamingText}
      isAgentRunning={flow.isAgentRunning}
      startTime={flow.startTime}
      committedAssistantBody={flow.committedAssistantBody}
      onSubagentSelect={onSubagentSelect}
    />
  );
}

const NO_CALLS: readonly AttentionCall[] = [];

/**
 * A closed header counts the calls of its turn plus the subagents the roster already holds for it.
 * It reads the roster without fetching one, because a fold must not start a request for every thread.
 */
function useFoldAttention(calls: readonly AttentionCall[] | undefined, threadId: string | null | undefined, messageId: string | undefined): TurnAttention {
  const roster = useSubagentRosterStore((state) => threadId ? rosterOf(state.loads.get(threadId)) : undefined);
  return useMemo(() => {
    const subagents = messageId ? (roster?.entries ?? []).filter((entry) => entry.sourceMessageId === messageId) : [];
    return calls?.length || subagents.length ? turnAttention(calls ?? NO_CALLS, subagents) : NO_ATTENTION;
  }, [calls, roster, messageId]);
}

/**
 * The settled label of a turn, counted on the replay's clock when the thread is a replay. While the transport has
 * not reported where the turn ended, `counting` is the start to keep counting live from, so the header reads
 * "Working for" until its final "Worked for" and its text changes once.
 */
function useFoldLabel(fold: Extract<ChatVirtualItem, { type: "work-fold" }> | undefined): { label: string; counting: number | undefined } {
  const { durationMs, pending } = useSpanDuration(fold?.durationMs, fold?.startedAt, fold?.endedAt);
  return {
    label: fold ? workFoldLabel(fold.outcome, durationMs ?? null) : "",
    counting: pending ? fold?.startedAt : undefined,
  };
}

/** Keeps one header mounted as the turn's clock becomes its settled disclosure. */
function WorkFoldTranscriptItemRenderer({ item, expanded, onToggleGroup, threadId, ownedRowIds }: TranscriptItemRendererProps) {
  const fold = item.type === "work-fold" ? item : undefined;
  const attention = useFoldAttention(fold?.attentionCalls, threadId, fold?.messageId);
  const { label, counting } = useFoldLabel(fold);
  return (
    <WorkFold
      label={label}
      clock={item.type === "live-turn-header" ? { startTime: item.startTime, foldable: item.foldable === true }
        : counting !== undefined ? { startTime: counting, foldable: true } : undefined}
      expanded={expanded === true}
      onToggle={() => onToggleGroup?.(item.key)}
      attention={attention}
      turnId={fold?.messageId}
      ownedRowIds={ownedRowIds}
    />
  );
}

/** Renders the current chunk's activity and disclosure. */
function LiveWorkFoldTranscriptItemRenderer({ item, expanded, onToggleGroup }: TranscriptItemRendererProps) {
  const fold = item as Extract<ChatVirtualItem, { type: "live-work-fold" }>;
  return (
    <LiveWorkFold
      status={fold.status ?? { label: "Thinking", icon: "layers" }}
      stepCount={fold.stepCount ?? 0}
      lastStep={fold.lastStep}
      canOpen={fold.canOpen === true}
      expanded={expanded === true}
      onToggle={() => onToggleGroup?.(fold.key)}
    />
  );
}

/** Renders the time of a turn with nothing to fold above its answer. */
function TurnMetaLineTranscriptItemRenderer({ item }: TranscriptItemRendererProps) {
  const meta = item as Extract<ChatVirtualItem, { type: "turn-meta-line" }>;
  const { durationMs, pending } = useSpanDuration(meta.durationMs, meta.startedAt, meta.endedAt);
  return <TurnMetaLine durationMs={durationMs ?? undefined} outcome={meta.outcome} countingFrom={pending ? meta.startedAt : undefined} />;
}

/** Renders the work that outlived a settled answer. */
function StillRunningTranscriptItemRenderer({ item, onSubagentSelect }: TranscriptItemRendererProps) {
  const group = item as Extract<ChatVirtualItem, { type: "still-running" }>;
  return <StillRunning members={group.members} turnId={group.messageId} onSubagentSelect={onSubagentSelect} />;
}

/** Renders live narrative progress below the response. */
function NarrativeIndicatorTranscriptItemRenderer({ item }: TranscriptItemRendererProps) {
  const indicator = item as Extract<ChatVirtualItem, { type: "narrative-indicator" }>;
  return (
    <NarrativeIndicator stepCount={indicator.stepCount} status={indicator.status} />
  );
}

type TurnEndNoticeItem = Extract<ChatVirtualItem, { type: "turn-end-notice" }>;

/** Renders a settled turn's end notice with the actions this build supports. */
function TurnEndNoticeTranscriptItemRenderer({ item, threadId }: TranscriptItemRendererProps) {
  const ending = item as TurnEndNoticeItem;
  return threadId
    ? <ThreadTurnEndNotice threadId={threadId} turnId={ending.turnId} providerId={ending.providerId} notice={ending.notice} />
    : <TurnEndNotice notice={ending.notice} />;
}

const TRANSCRIPT_ITEM_COMPONENTS: Record<ChatVirtualItem["type"], TranscriptItemComponent> = {
  "live-turn-header": WorkFoldTranscriptItemRenderer,
  message: MessageTranscriptItemRenderer,
  "turn-changes": TurnChangesTranscriptItemRenderer,
  "narrative-flow": NarrativeFlowTranscriptItemRenderer,
  "work-fold": WorkFoldTranscriptItemRenderer,
  "live-work-fold": LiveWorkFoldTranscriptItemRenderer,
  "turn-meta-line": TurnMetaLineTranscriptItemRenderer,
  "still-running": StillRunningTranscriptItemRenderer,
  "narrative-indicator": NarrativeIndicatorTranscriptItemRenderer,
  "turn-end-notice": TurnEndNoticeTranscriptItemRenderer,
};

/** Compares render props that determine the selected virtual item subtree. */
function sameTranscriptItemContext(
  previous: TranscriptItemRendererProps,
  next: TranscriptItemRendererProps,
): boolean {
  return previous.turnExpandRef === next.turnExpandRef
    && previous.expanded === next.expanded
    && previous.ownedRowIds === next.ownedRowIds
    && previous.threadId === next.threadId
    && previous.showParentAgentProvenance === next.showParentAgentProvenance
    && previous.currentTurnMessageIdByThread === next.currentTurnMessageIdByThread;
}

/** Compares event handlers that may affect a virtual item subtree. */
function sameTranscriptItemHandlers(
  previous: TranscriptItemRendererProps,
  next: TranscriptItemRendererProps,
): boolean {
  return previous.onBranch === next.onBranch
    && previous.onToggleGroup === next.onToggleGroup
    && previous.onSubagentSelect === next.onSubagentSelect
    && previous.onScrollToMessage === next.onScrollToMessage;
}

/** Compares all render inputs without deep-checking an immutable virtual item. */
function sameTranscriptItemRendererProps(
  previous: TranscriptItemRendererProps,
  next: TranscriptItemRendererProps,
): boolean {
  return previous.item.key === next.item.key
    && previous.item === next.item
    && sameTranscriptItemContext(previous, next)
    && sameTranscriptItemHandlers(previous, next);
}

/** Renders one discriminated transcript item without owning transcript or viewport state. */
export const TranscriptItemRenderer = memo(function TranscriptItemRenderer({
  item,
  expanded,
  ownedRowIds,
  onToggleGroup,
  turnExpandRef,
  onBranch,
  onSubagentSelect,
  onScrollToMessage,
  currentTurnMessageIdByThread,
  threadId,
  showParentAgentProvenance,
}: TranscriptItemRendererProps) {
  const ItemComponent = TRANSCRIPT_ITEM_COMPONENTS[item.type];
  return (
    <ItemComponent
      item={item}
      expanded={expanded}
      ownedRowIds={ownedRowIds}
      onToggleGroup={onToggleGroup}
      turnExpandRef={turnExpandRef}
      onBranch={onBranch}
      onSubagentSelect={onSubagentSelect}
      onScrollToMessage={onScrollToMessage}
      currentTurnMessageIdByThread={currentTurnMessageIdByThread}
      threadId={threadId}
      showParentAgentProvenance={showParentAgentProvenance}
    />
  );
}, sameTranscriptItemRendererProps);
