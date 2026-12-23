import { useMemo, useRef, type ReactNode } from "react";
import { isGoalStatusNotice } from "@/lib/goal-message";
import { computeLiveStreamingText } from "../narrative/build-narrative";
import { hasRunningMember, stillRunningAgentIds } from "../narrative/outlived-work";
import { measureMessageListPerformance } from "@/performance/message-list-performance";
import {
  createTranscriptItemProjector,
  isAgentDisplayActive,
  type CurrentTurnResponseIdentity,
} from "./virtual-items";
import { useOutlivedWork } from "./useOutlivedWork";
import type { MessageListData } from "./useMessageListData";
import { expandTranscriptNarrative, expandTranscriptToolGroups } from "./transcript-narrative-items";
import { useToolCallTransitions } from "./useToolCallTransitions";
import {
  type MessageListItem,
} from "./message-list-virtualization";

type MessageListItemsInput = Pick<
  MessageListData,
  | "agentDisplayState"
  | "agentStartTime"
  | "approvals"
  | "assistantResponseKeys"
  | "currentTurnMessageId"
  | "currentTurnMessageIds"
  | "currentTurnResponseKey"
  | "turnExecutionId"
  | "holdingSignals"
  | "hooks"
  | "isAgentRunning"
  | "latestTurnWithChanges"
  | "messages"
  | "persistedFilesChanged"
  | "persistedNarrativeByMessage"
  | "renderedThreadId"
  | "streamingText"
  | "responseTextIsStreaming"
  | "thoughtSegments"
  | "toolCalls"
  | "turnSummariesByMessageId"
  | "turnTimingByMessageId"
  | "turnEndingsByMessageId"
  | "fileEvidenceByExecutionId"
> & {
  /** Groups and work folds open right now. Fold children mount without an entrance animation. */
  readonly expandedFolds: ReadonlySet<string>;
  readonly expandedGroups: ReadonlySet<string>;
  readonly leadingContent?: ReactNode;
  readonly afterFirstUserContent?: ReactNode;
};

function insertAfterFirstUserMessage(
  items: MessageListItem[],
  content: ReactNode | undefined,
): MessageListItem[] {
  if (content === undefined) return items;
  const firstUserIndex = items.findIndex((item) =>
    item.type === "message" && item.message.role === "user" && !item.message.is_internal,
  );
  const startupItem: MessageListItem = {
    key: "after-first-user-content",
    type: "after-first-user-content",
    content,
  };
  if (firstUserIndex < 0) return [startupItem, ...items];
  return [
    ...items.slice(0, firstUserIndex + 1),
    startupItem,
    ...items.slice(firstUserIndex + 1),
  ];
}

function createCurrentTurn({
  renderedThreadId,
  currentTurnMessageId,
  currentTurnMessageIds,
  messages,
  currentTurnResponseKey,
  assistantResponseKeys,
  turnExecutionId,
}: Pick<
  MessageListItemsInput,
  "renderedThreadId" | "currentTurnMessageId" | "currentTurnMessageIds" | "messages" | "currentTurnResponseKey" | "assistantResponseKeys" | "turnExecutionId"
>): CurrentTurnResponseIdentity | undefined {
  if (!renderedThreadId) return undefined;
  const latestTurnMessage = [...messages].reverse().find((message) => message.role === "assistant" && currentTurnMessageIds?.includes(message.id));
  return {
    threadId: renderedThreadId,
    executionId: turnExecutionId ?? undefined,
    messageId: currentTurnMessageId || latestTurnMessage?.id,
    messageIds: currentTurnMessageIds,
    responseKey: currentTurnResponseKey || undefined,
    responseKeysByMessageId: assistantResponseKeys,
  };
}

function findLastAgentMessageBody(input: Pick<
  MessageListItemsInput,
  "renderedThreadId" | "isAgentRunning" | "messages"
>): string | undefined {
  if (!input.renderedThreadId || input.isAgentRunning) return undefined;
  return [...input.messages]
    .reverse()
    .find((message) => message.role === "assistant" && !isGoalStatusNotice(message.content))
    ?.content;
}

/** Projects stateful transcript data into virtual rows. */
export function useMessageListItems(input: MessageListItemsInput) {
  const {
    agentDisplayState,
    agentStartTime,
    approvals,
    assistantResponseKeys,
    currentTurnMessageId,
    currentTurnResponseKey,
    turnExecutionId,
    holdingSignals,
    hooks,
    isAgentRunning,
    latestTurnWithChanges,
    messages,
    persistedFilesChanged,
    persistedNarrativeByMessage,
    renderedThreadId,
    streamingText,
    responseTextIsStreaming,
    thoughtSegments,
    toolCalls,
    turnSummariesByMessageId,
    turnTimingByMessageId,
    turnEndingsByMessageId,
    fileEvidenceByExecutionId,
  } = input;
  const currentTurn = useMemo(
    () => createCurrentTurn({
      renderedThreadId,
      currentTurnMessageId,
      currentTurnMessageIds: input.currentTurnMessageIds,
      messages,
      currentTurnResponseKey,
      assistantResponseKeys,
      turnExecutionId,
    }),
    [
      assistantResponseKeys,
      currentTurnMessageId,
      input.currentTurnMessageIds,
      messages,
      currentTurnResponseKey,
      renderedThreadId,
      turnExecutionId,
    ],
  );
  // The turn runs only while its own agent does. Work that outlives the settled answer is known to the roster and the
  // command list by then, so Still running names it at once instead of the status line waiting on background work.
  const turnRunning = isAgentDisplayActive(agentDisplayState);
  // The live response row mounts with the answer's first chunk, so the work it outlived must already be gone in that render.
  const liveAnswer = useMemo(
    () => turnRunning && computeLiveStreamingText({ thoughtSegments: thoughtSegments ?? [], streamingText: streamingText ?? "", isAgentRunning: true, toolCalls }).length > 0,
    [turnRunning, thoughtSegments, streamingText, toolCalls],
  );
  const outlivedByMessageId = useOutlivedWork({
    threadId: renderedThreadId,
    liveAnswer,
    messages,
    runningTurnMessageId: isAgentDisplayActive(agentDisplayState) ? currentTurnMessageId || undefined : undefined,
    runningTurnMessageIds: isAgentDisplayActive(agentDisplayState) ? input.currentTurnMessageIds : undefined,
    persistedNarrativeByMessage,
    currentTurn: currentTurnMessageId ? { messageId: currentTurnMessageId, toolCalls } : undefined,
  });
  const stillRunningIds = useMemo(() => stillRunningAgentIds(outlivedByMessageId), [outlivedByMessageId]);
  // "Waiting on background work" names nothing, so it stands only while Still running knows no job. A subagent that
  // needs the user keeps its line: that is a request, and the group's tile may sit behind a collapsed header.
  const shownHoldingSignals = useMemo(() => {
    if (holdingSignals.descendants !== "running" || !hasRunningMember(outlivedByMessageId)) return holdingSignals;
    const { descendants: _known, ...rest } = holdingSignals;
    return rest;
  }, [holdingSignals, outlivedByMessageId]);
  const transcriptProjectorRef = useRef<ReturnType<typeof createTranscriptItemProjector> | null>(null);
  if (transcriptProjectorRef.current === null) {
    transcriptProjectorRef.current = createTranscriptItemProjector();
  }
  const virtualItems = useMemo(
    () => measureMessageListPerformance("narrativeItemProjection", () => transcriptProjectorRef.current!({
      messages,
      persistedFilesChanged,
      latestTurnWithChanges,
      currentTurn,
      persistedNarrativeByMessage,
      turnSummariesByMessageId,
      turnTimingByMessageId,
        turnEndingsByMessageId,
      fileEvidenceByExecutionId,
      outlivedByMessageId,
      toolCalls,
      agentDisplayState,
      agentStartTime,
      streamingText,
    responseTextIsStreaming,
        hooks,
      approvals,
      thoughtSegments,
      holdingSignals: shownHoldingSignals,
      committedAssistantBody: findLastAgentMessageBody({
        renderedThreadId,
        isAgentRunning,
        messages,
      }),
    })),
    [
      currentTurn,
      agentDisplayState,
      agentStartTime,
      shownHoldingSignals,
      hooks,
      approvals,
      isAgentRunning,
      latestTurnWithChanges,
      messages,
        persistedFilesChanged,
      persistedNarrativeByMessage,
      renderedThreadId,
      streamingText,
    responseTextIsStreaming,
      thoughtSegments,
      toolCalls,
      turnSummariesByMessageId,
      turnTimingByMessageId,
        turnEndingsByMessageId,
      fileEvidenceByExecutionId,
      outlivedByMessageId,
    ],
  );
  const toolTransitions = useToolCallTransitions(toolCalls);
  const narrativeItems = useMemo(
    () => expandTranscriptNarrative(virtualItems, persistedNarrativeByMessage, input.expandedFolds, currentTurn, toolTransitions),
    [virtualItems, persistedNarrativeByMessage, input.expandedFolds, currentTurn, toolTransitions],
  );
  const expandedItems = useMemo(
    () => expandTranscriptToolGroups(narrativeItems, input.expandedGroups),
    [narrativeItems, input.expandedGroups],
  );
  const items = useMemo<MessageListItem[]>(
    () => insertAfterFirstUserMessage(
      input.leadingContent === undefined
        ? expandedItems
        : [{ key: "leading-content", type: "leading-content", content: input.leadingContent }, ...expandedItems],
      input.afterFirstUserContent,
    ),
    [input.afterFirstUserContent, input.leadingContent, expandedItems],
  );
  return { items, stillRunningIds };
}
