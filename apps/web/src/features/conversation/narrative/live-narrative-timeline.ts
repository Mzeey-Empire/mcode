import { isTaskListToolName } from "@mcode/contracts/models/task-list-tools";
import type { HookExecution, ToolCall } from "@/transport/types";
import {
  collapseSubagentCalls,
  isSubagentLifecycleCall,
  subagentLifecycleParticipants,
  type SubagentLifecycle,
} from "./subagent-lifecycle";
import {
  addStepReasoning,
  buildToolCallHierarchy,
  createPendingStep,
  createSubagentItem,
  flushStep,
  isSubagentLaunchCall,
  isTurnWorkRunning,
  type PendingStep,
} from "./narrative-builder-helpers";
import {
  filterThoughtsMatchingAssistantBody,
  isReasoningSegment,
  narrationSegments,
} from "./narrative-thought-classification";
import type { ApprovalReceipt, NarrativeItem, SubagentActivity, ThoughtSegment, TurnNotice } from "./types";

const NATIVE_AGENT_TOOL_NAME = "Agent";

/** Inputs that describe the volatile narrative state for one live turn. */
export interface LiveNarrativeInputs {
  toolCalls: readonly ToolCall[];
  hooks: readonly HookExecution[];
  /** Decided approvals for this turn; absent when the turn has none. */
  approvals?: readonly ApprovalReceipt[];
  /** Notes such as a context compaction, placed by time among this turn's rows. */
  notices?: readonly TurnNotice[];
  thoughtSegments: readonly ThoughtSegment[];
  streamingText: string;
  isAgentRunning: boolean;
  committedAssistantBody?: string;
}

/** One chronological live event before it projects into a narrative row. */
export type LiveTimelineEvent =
  | { kind: "thought"; segment: ThoughtSegment; startedAt: number }
  | { kind: "tool"; call: ToolCall; startedAt: number }
  | { kind: "subagent"; call: ToolCall; marker?: ToolCall; lifecycle: SubagentLifecycle; startedAt: number }
  | { kind: "hook"; hook: HookExecution; startedAt: number }
  | { kind: "approval"; receipt: ApprovalReceipt; startedAt: number }
  | { kind: "notice"; notice: TurnNotice; startedAt: number };

/** Normalized live state that preserves parent grouping before row projection. */
export interface LiveNarrativePreparation {
  toolCalls: readonly ToolCall[];
  topLevelCalls: readonly ToolCall[];
  childrenByParent: ReadonlyMap<string, readonly ToolCall[]>;
  thoughtSegments: readonly ThoughtSegment[];
  timeline: readonly LiveTimelineEvent[];
  hasRunningTopLevelTool: boolean;
}

/** Normalizes live events into deterministic timeline inputs and parent groups. */
export function prepareLiveNarrative(
  inputs: LiveNarrativeInputs,
): LiveNarrativePreparation {
  const toolCalls = collapseSubagentCalls(inputs.toolCalls)
    .filter((toolCall) => !isTaskListToolName(toolCall.toolName));
  const thoughtSegments = filterLiveThoughtSegments(
    inputs.thoughtSegments,
    inputs.committedAssistantBody,
  );
  const hierarchy = buildToolCallHierarchy(
    toolCalls,
    (toolCall) => toolCall.parentToolCallId,
    true,
  );
  const hasRunningTopLevelTool = hierarchy.topLevel.some(isTurnWorkRunning);
  return {
    toolCalls,
    topLevelCalls: hierarchy.topLevel,
    childrenByParent: hierarchy.childrenByParent,
    thoughtSegments,
    timeline: createLiveTimeline(
      toolCalls,
      hierarchy.topLevel,
      hierarchy.childrenByParent,
      thoughtSegments,
      inputs.hooks,
      inputs.approvals ?? [],
      inputs.notices ?? [],
    ),
    hasRunningTopLevelTool,
  };
}

/** Projects normalized live events into rows, active tools, and final-response deltas. */
export function projectLiveNarrativeItems(
  preparation: LiveNarrativePreparation,
  inputs: Pick<LiveNarrativeInputs, "hooks" | "streamingText" | "isAgentRunning">,
): NarrativeItem[] {
  if (isEmptyLiveNarrative(preparation, inputs.hooks)) {
    return projectStreamingOnlyResponse(inputs.streamingText, inputs.isAgentRunning);
  }

  const streamingSuffix = liveStreamingSuffix(
    preparation.thoughtSegments,
    inputs.streamingText,
    inputs.isAgentRunning,
    preparation.hasRunningTopLevelTool,
  );
  const { items, emittedFinalDeltaFromTape } = projectLiveTimeline(
    preparation,
    inputs.hooks,
    inputs.isAgentRunning,
    streamingSuffix,
  );
  if (shouldAppendStreamingSuffix(emittedFinalDeltaFromTape, streamingSuffix, inputs.isAgentRunning)) {
    items.push({ type: "delta", text: streamingSuffix });
  }
  return items;
}

function filterLiveThoughtSegments(
  thoughtSegments: readonly ThoughtSegment[],
  committedAssistantBody: string | undefined,
): readonly ThoughtSegment[] {
  const bodyTrimmed = (committedAssistantBody ?? "").trim();
  return bodyTrimmed.length > 0
    ? filterThoughtsMatchingAssistantBody(thoughtSegments, bodyTrimmed)
    : thoughtSegments;
}

function createLiveTimeline(
  toolCalls: readonly ToolCall[],
  topLevelCalls: readonly ToolCall[],
  childrenByParent: ReadonlyMap<string, readonly ToolCall[]>,
  thoughtSegments: readonly ThoughtSegment[],
  hooks: readonly HookExecution[],
  approvals: readonly ApprovalReceipt[],
  notices: readonly TurnNotice[],
): LiveTimelineEvent[] {
  // Receipts lead the stable sort: an equal client stamp means one arrival batch, where a decision precedes the tool it unblocked.
  const timeline = approvals.map((receipt): LiveTimelineEvent => ({ kind: "approval", receipt, startedAt: receipt.decidedAt }))
    .concat(createThoughtEvents(thoughtSegments))
    .concat(createTopLevelToolEvents(topLevelCalls))
    .concat(createSubagentEvents(toolCalls, childrenByParent))
    .concat(createHookEvents(hooks))
    .concat(notices.map((notice): LiveTimelineEvent => ({ kind: "notice", notice, startedAt: notice.at })));
  return timeline.sort((left, right) => left.startedAt - right.startedAt);
}

function createThoughtEvents(
  thoughtSegments: readonly ThoughtSegment[],
): LiveTimelineEvent[] {
  return thoughtSegments.map((segment) => ({
    kind: "thought",
    segment,
    startedAt: segment.startedAt,
  }));
}

function createTopLevelToolEvents(
  topLevelCalls: readonly ToolCall[],
): LiveTimelineEvent[] {
  return topLevelCalls.flatMap((toolCall) => {
    if (isSubagentLaunchCall(toolCall)) return [];
    return [{ kind: "tool" as const, call: toolCall, startedAt: liveEventStartedAt(toolCall) }];
  });
}

function createSubagentEvents(
  toolCalls: readonly ToolCall[],
  childrenByParent: ReadonlyMap<string, readonly ToolCall[]>,
): LiveTimelineEvent[] {
  return toolCalls.flatMap((toolCall) => {
    if (!isSubagentLaunchCall(toolCall)) return [];
    const startedAt = liveEventStartedAt(toolCall);
    const marker = latestLifecycleMarker(childrenByParent.get(toolCall.id) ?? [], startedAt);
    return [{
      kind: "subagent" as const,
      call: toolCall,
      ...(marker ? { marker } : {}),
      lifecycle: toolCall.isComplete ? "finished" : marker ? "updated" : "started",
      startedAt,
    }];
  });
}

function createHookEvents(hooks: readonly HookExecution[]): LiveTimelineEvent[] {
  return hooks.map((hook) => ({ kind: "hook", hook, startedAt: hook.startedAt }));
}

function latestLifecycleMarker(
  children: readonly ToolCall[],
  parentStartedAt: number,
): ToolCall | undefined {
  let latestMarker: ToolCall | undefined;
  for (const child of children) {
    if (!isSubagentLifecycleCall(child)) continue;
    if (!latestMarker || liveEventStartedAt(child, parentStartedAt) >= liveEventStartedAt(latestMarker, parentStartedAt)) {
      latestMarker = child;
    }
  }
  return latestMarker;
}

function liveEventStartedAt(toolCall: ToolCall, fallback = Number.MAX_SAFE_INTEGER): number {
  return toolCall.startedAt ?? fallback;
}

function isEmptyLiveNarrative(
  preparation: LiveNarrativePreparation,
  hooks: readonly HookExecution[],
): boolean {
  return preparation.thoughtSegments.length === 0
    && preparation.toolCalls.length === 0
    && preparation.timeline.length === 0
    && hooks.length === 0;
}

function projectStreamingOnlyResponse(streamingText: string, isAgentRunning: boolean): NarrativeItem[] {
  return isAgentRunning && streamingText.length > 0
    ? [{ type: "delta", text: streamingText }]
    : [];
}

function liveStreamingSuffix(
  thoughtSegments: readonly ThoughtSegment[],
  streamingText: string,
  isAgentRunning: boolean,
  hasRunningTopLevelTool: boolean,
): string {
  if (!isAgentRunning || hasRunningTopLevelTool) return "";
  const thoughtTape = narrationSegments(thoughtSegments).filter((segment) => !segment.id?.startsWith("assistant-text:"))
    .map((segment) => segment.text).join("");
  return streamingText.startsWith(thoughtTape)
    ? streamingText.slice(thoughtTape.length)
    : "";
}

function projectLiveTimeline(
  preparation: LiveNarrativePreparation,
  hooks: readonly HookExecution[],
  isAgentRunning: boolean,
  streamingSuffix: string,
): { items: NarrativeItem[]; emittedFinalDeltaFromTape: boolean } {
  const items: NarrativeItem[] = [];
  const step = createPendingStep();
  const latestThoughtStartedAt = preparation.thoughtSegments.at(-1)?.startedAt ?? -1;
  let emittedFinalDeltaFromTape = false;
  const subagentEvents = preparation.timeline.filter(
    (event): event is Extract<LiveTimelineEvent, { kind: "subagent" }> => event.kind === "subagent" && !event.call.parentToolCallId,
  );

  for (let index = 0; index < preparation.timeline.length; index += 1) {
    const event = preparation.timeline[index]!;
    if (isAlreadyGroupedSubagentEvent(event, subagentEvents[0])) continue;
    if (event.kind === "tool") {
      step.calls.push(event.call);
      continue;
    }
    if (shouldFlushStepBeforeEvent(event)) flushStep(items, step);
    switch (event.kind) {
      case "thought":
        if (projectThoughtEvent(
          items,
          step,
          event.segment,
          latestThoughtStartedAt,
          isAgentRunning,
          preparation.hasRunningTopLevelTool,
          streamingSuffix,
        )) {
          emittedFinalDeltaFromTape = true;
        }
        break;
      case "subagent": {
        const groupedEvents = collectSubagentEvents(preparation.timeline, index, event, subagentEvents);
        items.push(createSubagentItem(createLiveSubagentActivities(
          groupedEvents.events,
          preparation.childrenByParent,
          preparation.toolCalls,
          hooks,
        )));
        index = groupedEvents.lastIndex;
        break;
      }
      default:
        items.push(standaloneItem(event));
    }
  }
  flushStep(items, step);
  return { items, emittedFinalDeltaFromTape };
}

function isAlreadyGroupedSubagentEvent(
  event: LiveTimelineEvent,
  firstSubagentEvent: Extract<LiveTimelineEvent, { kind: "subagent" }> | undefined,
): boolean {
  return event.kind === "subagent" && !event.call.parentToolCallId && event !== firstSubagentEvent;
}

function shouldFlushStepBeforeEvent(event: LiveTimelineEvent): boolean {
  return event.kind !== "thought" || !isReasoningSegment(event.segment);
}

function standaloneItem(
  event: Extract<LiveTimelineEvent, { kind: "hook" | "approval" | "notice" }>,
): NarrativeItem {
  switch (event.kind) {
    case "hook": return { type: "hook", hook: event.hook };
    case "approval": return { type: "approval", receipt: event.receipt };
    case "notice": return { type: "notice", notice: event.notice };
  }
}

function projectThoughtEvent(
  items: NarrativeItem[],
  step: PendingStep,
  segment: ThoughtSegment,
  latestThoughtStartedAt: number,
  isAgentRunning: boolean,
  hasRunningTopLevelTool: boolean,
  streamingSuffix: string,
): boolean {
  if (shouldPromoteThoughtToFinalDelta(
    segment,
    latestThoughtStartedAt,
    isAgentRunning,
    hasRunningTopLevelTool,
    streamingSuffix,
  )) {
    items.push({ type: "delta", text: segment.text });
    return true;
  }
  // A segment with endedAt can no longer receive deltas — the next event
  // (tool call, message boundary, turn end) already closed it. Keeping it
  // "active" would pin a trailing table or fence on its assembling skeleton
  // forever, since closed-ness there depends on text that will never arrive.
  const isActive = isAgentRunning && segment.endedAt == null;
  if (isReasoningSegment(segment)) addStepReasoning(step, segment, isActive);
  else items.push({ type: "thought", segment, isActive });
  return false;
}

function shouldPromoteThoughtToFinalDelta(
  segment: ThoughtSegment,
  latestThoughtStartedAt: number,
  isAgentRunning: boolean,
  hasRunningTopLevelTool: boolean,
  streamingSuffix: string,
): boolean {
  if (streamingSuffix.length > 0 || segment.startedAt !== latestThoughtStartedAt) return false;
  if (segment.endedAt != null || hasRunningTopLevelTool || !isAgentRunning) return false;
  return !segment.isExplicitNonFinal && !isReasoningSegment(segment);
}

function collectSubagentEvents(
  timeline: readonly LiveTimelineEvent[],
  startIndex: number,
  firstEvent: Extract<LiveTimelineEvent, { kind: "subagent" }>,
  topLevelEvents: Extract<LiveTimelineEvent, { kind: "subagent" }>[],
): { events: Extract<LiveTimelineEvent, { kind: "subagent" }>[]; lastIndex: number } {
  if (!firstEvent.call.parentToolCallId) return { events: topLevelEvents, lastIndex: startIndex };
  const events = [firstEvent];
  let lastIndex = startIndex;
  while (lastIndex + 1 < timeline.length) {
    const nextEvent = timeline[lastIndex + 1];
    if (nextEvent?.kind !== "subagent" || nextEvent.call.parentToolCallId !== firstEvent.call.parentToolCallId) break;
    events.push(nextEvent);
    lastIndex += 1;
  }
  return { events, lastIndex };
}

function createLiveSubagentActivities(
  events: readonly Extract<LiveTimelineEvent, { kind: "subagent" }>[],
  childrenByParent: ReadonlyMap<string, readonly ToolCall[]>,
  allToolCalls: readonly ToolCall[],
  hooks: readonly HookExecution[],
): SubagentActivity[] {
  return events.map((event) => ({
    lifecycle: event.lifecycle,
    toolCall: event.call,
    participants: subagentLifecycleParticipants(event.call, event.marker, allToolCalls),
    children: (childrenByParent.get(event.call.id) ?? []).filter(
      (child) => !isSubagentLifecycleCall(child),
    ),
    hooks: hooks.filter((hook) => hook.toolName === NATIVE_AGENT_TOOL_NAME),
  }));
}

function shouldAppendStreamingSuffix(
  emittedFinalDeltaFromTape: boolean,
  streamingSuffix: string,
  isAgentRunning: boolean,
): boolean {
  return !emittedFinalDeltaFromTape && streamingSuffix.length > 0 && isAgentRunning;
}
